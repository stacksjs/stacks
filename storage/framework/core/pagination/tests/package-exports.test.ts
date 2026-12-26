import { expect, test } from 'bun:test'
import { copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// `@stacksjs/router` loads this package with `require`. A browser-target bundle
// (a desktop app on the Home runtime) matches neither `bun` nor `import` then,
// so without a `default` condition the whole bundle fails to resolve.
test('the package resolves through require in a browser-target bundle', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stacks-pagination-exports-'))
  try {
    const installed = join(root, 'node_modules/@stacksjs/pagination')
    await mkdir(join(installed, 'dist'), { recursive: true })
    await copyFile(join(import.meta.dir, '../package.json'), join(installed, 'package.json'))
    await writeFile(join(installed, 'dist/index.js'), 'export const marker = "resolved"')
    await writeFile(join(root, 'entry.js'), 'console.log(require("@stacksjs/pagination").marker)')

    const built = await Bun.build({ entrypoints: [join(root, 'entry.js')], target: 'browser' })
    expect(built.success).toBe(true)
    expect(await built.outputs[0]!.text()).toContain('resolved')
  }
  finally { await rm(root, { recursive: true, force: true }) }
})
