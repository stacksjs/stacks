/**
 * A release archive never packs itself.
 *
 * ReviewOS keeps each job's temp folder inside the checkout, so `deploy` wrote
 * the archive into the folder it was packing. GNU tar then read its own
 * half-written archive and stopped the deploy with "file changed as we read
 * it". bsdtar (macOS) notices and skips the file, so the tests also check what
 * was packed.
 */
import { afterEach, describe, expect, it } from 'bun:test'
import { randomBytes } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { archiveFolderExclude, packReleaseArchive } from '../src/release-archive'

const folders: string[] = []
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true })
})

function scratch(): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), 'release-archive-')))
  folders.push(folder)
  return folder
}

/** A site with enough incompressible data that the archive grows while tar reads. */
function site(): string {
  const root = join(scratch(), 'site')
  mkdirSync(join(root, 'app'), { recursive: true })
  writeFileSync(join(root, 'app/Routes.ts'), 'export default {}')
  for (let i = 0; i < 8; i++)
    writeFileSync(join(root, `app/data-${i}`), randomBytes(1024 * 1024))
  return root
}

function pack(root: string, archivePath: string, excludes: string[] = []): string[] {
  mkdirSync(dirname(archivePath), { recursive: true })
  packReleaseArchive({ root, archivePath, excludes })
  const listed = Bun.spawnSync(['tar', 'tzf', archivePath])
  expect(listed.exitCode).toBe(0)
  return listed.stdout.toString().split('\n').filter(Boolean)
}

describe('packReleaseArchive', () => {
  it('leaves out its own folder when the archive is written inside the root', () => {
    const root = site()
    writeFileSync(join(root, 'kept'), 'kept')
    const files = pack(root, join(root, 'scratch/t/app-release-x/app.tar.gz'))

    expect(files).toContain('./app/Routes.ts')
    expect(files).toContain('./app/data-7')
    expect(files).toContain('./kept')
    expect(files.filter(file => file.includes('app-release-x'))).toEqual([])
  })

  it('does so when the root or the temp folder is reached through a symlink', () => {
    const root = site()
    const link = join(scratch(), 'link')
    symlinkSync(root, link)

    expect(pack(root, join(link, 't/release-a/app.tar.gz')).filter(file => file.includes('release-a'))).toEqual([])
    expect(pack(link, join(root, 't/release-b/app.tar.gz')).filter(file => file.includes('release-b'))).toEqual([])
  })

  it('reads a folder name with glob characters as a name', () => {
    const root = site()
    mkdirSync(join(root, 't/release-1'), { recursive: true })
    writeFileSync(join(root, 't/release-1/kept'), 'kept')
    const files = pack(root, join(root, 't/release-[1]/app.tar.gz'))

    expect(files).toContain('./t/release-1/kept')
    expect(files.filter(file => file.includes('app.tar.gz'))).toEqual([])
  })

  it('never ships the ReviewOS runner\'s folder, wherever the archive is written', () => {
    const root = site()

    for (const folder of ['.reviewos-runner', 'packages/web/.reviewos-runner']) {
      mkdirSync(join(root, folder), { recursive: true })
      writeFileSync(join(root, folder, 'env'), 'runner only')
    }

    for (const archive of [join(root, '.reviewos-runner/t/release/app.tar.gz'), join(scratch(), 'app.tar.gz')])
      expect(pack(root, archive).filter(file => file.includes('.reviewos-runner'))).toEqual([])
  })

  it('applies the site\'s excludes at the top level and nested', () => {
    const root = site()

    for (const folder of ['node_modules', 'packages/web/node_modules']) {
      mkdirSync(join(root, folder), { recursive: true })
      writeFileSync(join(root, folder, 'dep'), '')
    }

    expect(pack(root, join(scratch(), 'app.tar.gz'), ['node_modules']).filter(file => file.includes('node_modules'))).toEqual([])
  })

  it('says why packing failed', () => {
    const folder = scratch()
    mkdirSync(join(folder, 'root'))
    expect(() => packReleaseArchive({ root: join(folder, 'root'), archivePath: folder, excludes: [] })).toThrow('tar packaging failed')
  })
})

describe('archiveFolderExclude', () => {
  it('is nothing for an archive outside the root', () => {
    const root = site()
    const beside = `${root}-other`
    mkdirSync(beside)
    expect(archiveFolderExclude(root, join(beside, 'app.tar.gz'))).toBeUndefined()
    expect(archiveFolderExclude(join(root, 'app'), join(root, 'app.tar.gz'))).toBeUndefined()
  })
})

it('is how `buddy deploy` packs every release', () => {
  const source = readFileSync(join(import.meta.dir, '../src/commands/deploy.ts'), 'utf-8')
  expect(source).toContain('packReleaseArchive({ root, archivePath: tarballPath,')
  expect(source).not.toContain('\'czf\'')
})
