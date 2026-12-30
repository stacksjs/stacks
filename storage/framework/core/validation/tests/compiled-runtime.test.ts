import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

for (const layout of ['src', 'dist']) {
  test(`compiled ${layout} validation carries its message provider without node_modules`, async () => {
    if (layout === 'dist') {
      const child = Bun.spawn([process.execPath, 'run', 'build'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' })
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(status, `${stdout}\n${stderr}`).toBe(0)
    }
    const fixture = mkdtempSync(join(tmpdir(), 'stacks-compiled-validation-'))
    const entry = join(fixture, 'entry.ts')
    const binary = join(fixture, process.platform === 'win32' ? 'validation.exe' : 'validation')
    writeFileSync(entry, `import { schema } from ${JSON.stringify(join(import.meta.dir, '..', layout, layout === 'src' ? 'runtime.ts' : 'runtime.js'))}\nimport { validateRule } from ${JSON.stringify(join(import.meta.dir, '..', layout, layout === 'src' ? 'messages.ts' : 'messages.js'))}\nconst result = validateRule(schema.string().max(2), 'oversized fixture')\nif (result.valid) throw new Error('Invalid input was accepted')\nconsole.log('compiled validation verified')\n`)
    try {
      const build = Bun.spawn([process.execPath, 'build', entry, '--compile', '--minify', '--no-compile-autoload-bunfig', '--no-compile-autoload-dotenv', '--outfile', binary], { cwd: fixture, stdout: 'pipe', stderr: 'pipe' })
      const [built, buildOut, buildErr] = await Promise.all([build.exited, new Response(build.stdout).text(), new Response(build.stderr).text()])
      expect(built, `${buildOut}\n${buildErr}`).toBe(0)
      const run = Bun.spawn([binary], { cwd: fixture, stdout: 'pipe', stderr: 'pipe' })
      const [status, stdout, stderr] = await Promise.all([run.exited, new Response(run.stdout).text(), new Response(run.stderr).text()])
      expect(status, `${stdout}\n${stderr}`).toBe(0)
      expect(stdout).toContain('compiled validation verified')
    }
    finally { rmSync(fixture, { recursive: true }) }
  }, 30000)

  test(`browser-target ESM bundle of ${layout} validation resolves without CJS require (#3778)`, async () => {
    if (layout === 'dist') {
      const child = Bun.spawn([process.execPath, 'run', 'build'], { cwd: join(import.meta.dir, '..'), stdout: 'pipe', stderr: 'pipe' })
      const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
      expect(status, `${stdout}\n${stderr}`).toBe(0)
    }
    const fixture = mkdtempSync(join(tmpdir(), 'stacks-browser-validation-'))
    const entry = join(fixture, 'entry.ts')
    const bundlePath = join(fixture, 'bundle.mjs')
    const runtimeEntry = join(import.meta.dir, '..', layout, layout === 'src' ? 'runtime.ts' : 'runtime.js')
    const messagesEntry = join(import.meta.dir, '..', layout, layout === 'src' ? 'messages.ts' : 'messages.js')
    writeFileSync(entry, [
      `import { schema, MessageProvider, getCustomMessages, setCustomMessages } from ${JSON.stringify(runtimeEntry)}`,
      `import { validateRule, fieldErrorMessages } from ${JSON.stringify(messagesEntry)}`,
      `export function runProbe() {`,
      `  const rule = schema.string().max(2)`,
      `  const res = validateRule(rule, 'oversized')`,
      `  const errs = Array.isArray(res.errors) ? res.errors : Object.values(res.errors).flat()`,
      `  const defaultMapped = fieldErrorMessages(rule, 'oversized', errs, { max: 'Too long' }, 'title')`,
      `  const prev = getCustomMessages()`,
      `  try {`,
      `    setCustomMessages(new MessageProvider({ max: 'Upstream limit {max}' }))`,
      `    const res2 = validateRule(rule, 'oversized')`,
      `    const errs2 = Array.isArray(res2.errors) ? res2.errors : Object.values(res2.errors).flat()`,
      `    const customMapped = fieldErrorMessages(rule, 'oversized', errs2, { max: 'Matched custom provider' }, 'title')`,
      `    return { valid: res.valid, defaultMapped, customMapped }`,
      `  } finally { setCustomMessages(prev) }`,
      `}`,
    ].join('\n'))
    try {
      const result = await Bun.build({
        entrypoints: [entry],
        target: 'browser',
        format: 'esm',
        minify: true,
        write: false,
        // Match desktop/home-app browser-target bundlers: shim Node builtins
        // (without enabling the `bun` export condition) so `@stacksjs/ts-validation`
        // must resolve purely through ESM `import` rather than CJS `require`.
        plugins: [{
          name: 'browser-node-builtin-shims',
          setup(build) {
            build.onResolve({ filter: /^(?:node:)?(?:fs|fs\/promises|os|path|process|buffer|crypto|stream|stream\/promises|zlib)$/ }, args => ({
              path: args.path,
              namespace: 'builtin-shim',
            }))
            build.onLoad({ filter: /.*/, namespace: 'builtin-shim' }, (args) => {
              if (args.path === 'path' || args.path === 'node:path') {
                return {
                  contents: 'const join = (...a) => a.filter(Boolean).join("/"); module.exports = { join, resolve: join, dirname: p => p, basename: p => p, extname: () => "", relative: () => "", isAbsolute: () => true, sep: "/" };',
                  loader: 'js',
                }
              }
              if (args.path === 'process' || args.path === 'node:process') {
                return {
                  contents: 'module.exports = { cwd: () => "/app", env: {}, platform: "browser", versions: {} };',
                  loader: 'js',
                }
              }
              return {
                contents: 'module.exports = new Proxy({}, { get: (_t, k) => k === "__esModule" ? false : () => undefined });',
                loader: 'js',
              }
            })
          },
        }],
      })
      expect(result.success, result.logs.map(l => l.message).join('\n')).toBe(true)
      const output = await result.outputs[0]!.text()
      expect(output).not.toMatch(/require\s*\(\s*["']@stacksjs\/ts-validation["']\s*\)/)
      writeFileSync(bundlePath, output)
      const mod = await import(bundlePath) as { runProbe: () => { valid: boolean, defaultMapped: string[], customMapped: string[] } }
      expect(mod.runProbe()).toEqual({
        valid: false,
        defaultMapped: ['Too long'],
        customMapped: ['Matched custom provider'],
      })

      // messages itself must bundle for browser ESM with zero externals.
      const pureMessages = await Bun.build({
        entrypoints: [messagesEntry],
        target: 'browser',
        format: 'esm',
        minify: true,
        write: false,
      })
      expect(pureMessages.success, pureMessages.logs.map(l => l.message).join('\n')).toBe(true)
      expect(await pureMessages.outputs[0]!.text()).not.toContain('require(')
    }
    finally { rmSync(fixture, { recursive: true }) }
  }, 30000)
}

test('standalone messages.ts resolves rule names without importing schema.ts', () => {
  const probe = Bun.spawnSync([
    process.execPath,
    '-e',
    `
      import { fieldErrorMessages, validateRule } from ${JSON.stringify(join(import.meta.dir, '../src/messages.ts'))}
      const rule = {
        name: 'string',
        isRequired: true,
        fieldName: 'name',
        getRules: () => [{ name: 'min', message: 'Must be at least {min} characters', params: { min: 3 } }],
        validate: (v) => v === ''
          ? { valid: false, errors: [{ message: 'This field is required' }] }
          : { valid: false, errors: [{ message: 'Must be at least 3 characters' }] },
      }
      const r1 = validateRule(rule, '')
      const m1 = fieldErrorMessages(rule, '', r1.errors, { required: 'Name is needed', min: 'Too short' }, 'name')
      const r2 = validateRule(rule, 'ab')
      const m2 = fieldErrorMessages(rule, 'ab', r2.errors, { required: 'Name is needed', min: 'Too short' }, 'name')
      console.log(JSON.stringify({ m1, m2 }))
    `,
  ], { stdout: 'pipe', stderr: 'pipe' })
  expect(probe.exitCode, probe.stderr.toString()).toBe(0)
  expect(JSON.parse(probe.stdout.toString().trim())).toEqual({
    m1: ['Name is needed'],
    m2: ['Too short'],
  })
})
