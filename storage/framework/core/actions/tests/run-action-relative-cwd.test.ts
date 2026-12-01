import { afterEach, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, relative, resolve } from 'node:path'
import process from 'node:process'
import { Action } from '@stacksjs/enums'
import { runAction } from '../src/helpers/utils'

describe('runAction relative cwd identity (#3290)', () => {
  const dirs: string[] = []

  afterEach(() => {
    while (dirs.length > 0)
      rmSync(dirs.pop()!, { recursive: true, force: true })
  })

  test('normalizes a relative cwd with spaces once without mutating caller options', async () => {
    const base = mkdtempSync(join(tmpdir(), 'stacks-3290-'))
    dirs.push(base)

    const projectDir = join(base, 'relative project with spaces')
    const stubBin = join(base, 'stub-bin')
    const logPath = join(base, 'invocations.log')
    mkdirSync(projectDir, { recursive: true })
    mkdirSync(stubBin, { recursive: true })

    // Task-owned bun stub: runs real bun for the action script itself, and
    // intercepts `bun update` spawned by the dependency upgrade stage.
    const realBun = process.execPath
    const bunStub = join(stubBin, 'bun')
    writeFileSync(
      bunStub,
      `#!/bin/sh
if [ "$1" = "update" ]; then
  printf '%s|%s\\n' "$PWD" "$*" >> ${JSON.stringify(logPath)}
  exit 0
fi
exec ${JSON.stringify(realBun)} "$@"
`,
      'utf-8',
    )
    chmodSync(bunStub, 0o755)

    // 1. Absolute control
    const absOptions = {
      cwd: projectDir,
      silent: true,
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` },
    }
    const absResult = await runAction(Action.UpgradeDeps, absOptions)
    expect(absResult.isOk).toBe(true)
    expect(absOptions.cwd).toBe(projectDir)

    // 2. Relative cwd containing spaces — must resolve once, run in projectDir,
    //    and leave caller's options.cwd unmutated.
    const relCwd = relative(process.cwd(), projectDir)
    expect(relCwd.startsWith('/')).toBe(false)
    const relOptions = {
      cwd: relCwd,
      silent: true,
      env: { ...process.env, PATH: `${stubBin}:${process.env.PATH ?? ''}` },
    }
    const relResult = await runAction(Action.UpgradeDeps, relOptions)
    expect(relResult.isOk).toBe(true)
    expect(relOptions.cwd).toBe(relCwd)

    const lines = readFileSync(logPath, 'utf-8').trim().split('\n')
    expect(lines).toHaveLength(2)
    const resolvedProject = resolve(projectDir)
    for (const line of lines) {
      const [seenCwd, seenArgs] = line.split('|')
      expect(seenArgs).toBe('update')
      // Resolve symlinks (macOS /var -> /private/var) on both sides
      expect(seenCwd?.replace(/^\/private/, '')).toBe(resolvedProject.replace(/^\/private/, ''))
    }
  }, 30000)
})
