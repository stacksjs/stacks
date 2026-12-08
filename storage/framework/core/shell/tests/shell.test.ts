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

  it('_buddy_get_command_list extracts command names cleanly using [[:space:]]', async () => {
    const { chmodSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { join } = await import('node:path')

    // The list is read from the project's own launcher, so the fixture is a
    // launcher, in a directory of its own: a `buddy` function defined here
    // would be ignored and the repository's real CLI would answer instead.
    // What it prints is what `buddy list` prints: a coloured title, group
    // headings (one of them lowercase, like a command), indented padded names
    // with a description, and a total.
    const esc = '\x1B'
    const green = (text: string): string => `${esc}[32m${text}${esc}[39m`
    const dim = (text: string): string => `${esc}[2m${text}${esc}[22m`
    const bold = (text: string): string => `${esc}[1m${text}${esc}[22m`
    const listOutput = [
      '',
      bold(green('Available Commands:')),
      '',
      bold('Development:'),
      `  ${green('build'.padEnd(22))} ${dim('')}`,
      `  ${green('dev'.padEnd(22))} ${dim('Start dev server')}`,
      '',
      bold('make:'),
      `  ${green('make:model'.padEnd(22))} ${dim('Create a model')}`,
      `  ${green('make:queue-table'.padEnd(22))} ${dim('Create the queue table')}`,
      '',
      dim('Total: 4 commands'),
      '',
    ].join('\n')

    const projectDir = mkdtempSync(join(tmpdir(), 'stacks-shell-list-'))
    const buddyBin = join(projectDir, 'buddy')
    writeFileSync(buddyBin, `#!/bin/sh\n[ "$1" = list ] || exit 1\ncat <<'EOF'\n${listOutput}\nEOF\n`)
    chmodSync(buddyBin, 0o755)

    try {
      const res = Bun.spawnSync(
        ['zsh', '-f', '-c', `cd ${JSON.stringify(projectDir)} && source ${JSON.stringify(pluginPath)} && _buddy_get_command_list`],
        { stdout: 'pipe', stderr: 'pipe' },
      )
      expect(res.exitCode, res.stderr.toString()).toBe(0)
      expect(res.stdout.toString().trim().split('\n')).toEqual(['build', 'dev', 'make:model', 'make:queue-table'])
    }
    finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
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
    writeFileSync(buddyBin, `#!/bin/sh\nsleep 1\ntouch ${JSON.stringify(join(projectDir, 'app', 'NewModel.ts'))} ${JSON.stringify(join(projectDir, 'tests', 'NewModel.test.ts'))}\n`)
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
      // The editor here reads only "$1", as a wrapper script would: each new
      // file is its own call, and nothing but a path is ever handed over.
      expect(opened.map(p => p.split('/').pop()).sort()).toEqual(['NewModel.test.ts', 'NewModel.ts'])
    }
    finally {
      rmSync(projectDir, { recursive: true, force: true })
    }
  })
})
