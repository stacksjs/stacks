import { describe, expect, it } from 'bun:test'

describe('Shell Module', () => {
  it('should export the $ function from bun', async () => {
    const shellModule = await import('../src/index')
    expect(shellModule.$).toBeDefined()
  })

  it('should have $ as a function/callable', async () => {
    // eslint-disable-next-line pickier/no-unused-vars
    const { $ } = await import('../src/index')
    expect(typeof $).toBe('function')
  })

  it('should execute a basic command via $', async () => {
    // eslint-disable-next-line pickier/no-unused-vars
    const { $ } = await import('../src/index')
    const result = await $`echo hello`.quiet()
    expect(result.text().trim()).toBe('hello')
  })

  it('should capture exit code from successful command', async () => {
    // eslint-disable-next-line pickier/no-unused-vars
    const { $ } = await import('../src/index')
    const result = await $`true`.quiet()
    expect(result.exitCode).toBe(0)
  })

  it('should capture stdout from command execution', async () => {
    // eslint-disable-next-line pickier/no-unused-vars
    const { $ } = await import('../src/index')
    const result = await $`printf "test output"`.quiet()
    expect(result.text()).toBe('test output')
  })
})

describe('buddy.plugin.zsh', () => {
  const pluginPath = `${import.meta.dir}/../src/buddy.plugin.zsh`

  it('has valid zsh syntax and avoids broken sed and GNU-only find flags', async () => {
    const { readFileSync } = await import('node:fs')
    const source = readFileSync(pluginPath, 'utf-8')
    expect(source).not.toContain('-newermt')
    expect(source).not.toContain('[[ :space: ]]')
    expect(source).toContain('[[:space:]]')
    expect(source).toContain('-newer')

    const syntax = Bun.spawnSync(['zsh', '-n', pluginPath], { stdout: 'pipe', stderr: 'pipe' })
    expect(syntax.exitCode, syntax.stderr.toString()).toBe(0)
  })

  it('_buddy_get_command_list extracts command names cleanly using [[:space:]]', () => {
    const script = [
      `source ${JSON.stringify(pluginPath)}`,
      'buddy() { printf "dev   Start dev server\\nmake:model\\tCreate a model\\nbuild\\n"; }',
      '_buddy_get_command_list',
    ].join('\n')

    const res = Bun.spawnSync(['zsh', '-f', '-c', script], { stdout: 'pipe', stderr: 'pipe' })
    expect(res.exitCode, res.stderr.toString()).toBe(0)
    expect(res.stdout.toString().trim().split('\n')).toEqual(['dev', 'make:model', 'build'])
  })

  it('does not shadow an installed stx binary on PATH, and defines fallback when absent', async () => {
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const binWithStx = mkdtempSync(join(tmpdir(), 'stacks-shell-stx-'))
    const binWithoutStx = mkdtempSync(join(tmpdir(), 'stacks-shell-nostx-'))
    const stxBin = join(binWithStx, 'stx')
    writeFileSync(stxBin, '#!/bin/sh\necho "real-stx-cli"\n')
    chmodSync(stxBin, 0o755)

    try {
      // When real stx exists on PATH, sourcing plugin must not define a shadowing stx() function
      const withStx = Bun.spawnSync(
        ['zsh', '-f', '-c', `export PATH=${JSON.stringify(`${binWithStx}:/usr/bin:/bin`)}; source ${JSON.stringify(pluginPath)}; stx`],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      expect(withStx.exitCode, withStx.stderr.toString()).toBe(0)
      expect(withStx.stdout.toString().trim()).toBe('real-stx-cli')

      // When stx is not on PATH, fallback function delegates to buddy
      const withoutStx = Bun.spawnSync(
        ['zsh', '-f', '-c', `export PATH=${JSON.stringify(`${binWithoutStx}:/usr/bin:/bin`)}; source ${JSON.stringify(pluginPath)}; buddy() { echo "buddy:$*"; }; stx version`],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      expect(withoutStx.exitCode, withoutStx.stderr.toString()).toBe(0)
      expect(withoutStx.stdout.toString().trim()).toBe('buddy:version')
    }
    finally {
      rmSync(binWithStx, { recursive: true, force: true })
      rmSync(binWithoutStx, { recursive: true, force: true })
    }
  })

  it('opens newly created files after buddy make:* using portable find -newer', async () => {
    const { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    const projectDir = mkdtempSync(join(tmpdir(), 'stacks-shell-make-'))
    mkdirSync(join(projectDir, 'app'), { recursive: true })
    mkdirSync(join(projectDir, 'tests'), { recursive: true })
    const logFile = join(projectDir, 'opened.log')
    const editorScript = join(projectDir, 'fake-editor.sh')
    const buddyBin = join(projectDir, 'buddy')

    writeFileSync(join(projectDir, 'app', 'OldModel.ts'), '// old\n')
    writeFileSync(editorScript, `#!/bin/sh\necho "$1" >> ${JSON.stringify(logFile)}\n`)
    chmodSync(editorScript, 0o755)
    writeFileSync(buddyBin, `#!/bin/sh\nsleep 1\ntouch ${JSON.stringify(join(projectDir, 'app', 'NewModel.ts'))}\n`)
    chmodSync(buddyBin, 0o755)

    try {
      const res = Bun.spawnSync(
        ['zsh', '-f', '-c', `cd ${JSON.stringify(projectDir)} && source ${JSON.stringify(pluginPath)} && BUDDY_OPEN_ON_MAKE_EDITOR=${JSON.stringify(editorScript)} buddy make:model NewModel`],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      expect(res.exitCode, res.stderr.toString()).toBe(0)
      const opened = readFileSync(logFile, 'utf-8').trim().split('\n')
      expect(opened.some(p => p.endsWith('NewModel.ts'))).toBe(true)
      expect(opened.some(p => p.endsWith('OldModel.ts'))).toBe(false)
    }
    finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})
