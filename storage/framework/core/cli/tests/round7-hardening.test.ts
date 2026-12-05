import { afterEach, describe, expect, it, spyOn } from 'bun:test'
import { installPackage, installStack } from '../src/actions/install'
import { execSync, parseCommandArgs } from '../src/exec'

afterEach(() => {
  // Ensure spies are restored per-test via finally blocks
})

describe('Round 7 — CLI argv quote parsing & install flag injection protection', () => {
  it('parses double-quoted, single-quoted, escaped, and adjacent arguments while stripping quotes', () => {
    expect(parseCommandArgs('git commit -m "hello world"')).toEqual(['git', 'commit', '-m', 'hello world'])
    expect(parseCommandArgs('git commit -m \'hello world\'')).toEqual(['git', 'commit', '-m', 'hello world'])
    expect(parseCommandArgs('echo "it\'s fine" \'say "hi"\'')).toEqual(['echo', 'it\'s fine', 'say "hi"'])
    expect(parseCommandArgs('cmd --title="a b" --note=\'c d\'')).toEqual(['cmd', '--title=a b', '--note=c d'])
    expect(parseCommandArgs('echo "" \'\'')).toEqual(['echo', '', ''])
    expect(parseCommandArgs('bun -e "console.log(\\"ok\\")"')).toEqual(['bun', '-e', 'console.log("ok")'])
    expect(parseCommandArgs('   ')).toBeNull()
    expect(parseCommandArgs('echo "unterminated')).toBeNull()
    expect(parseCommandArgs('echo \'unterminated')).toBeNull()
  })

  it('passes quote-stripped arguments to child processes in execSync', async () => {
    const out = await execSync(`${process.execPath} -e 'console.log(process.argv.slice(1).join("|"))' "hello world" 'single quoted'`, {
      stdout: 'pipe',
      stderr: 'pipe',
      throwOnError: true,
    })
    expect(out.trim()).toBe('hello world|single quoted')
  })

  it('rejects leading-dash flag injection and invalid package names in installPackage/installStack, and inserts --', async () => {
    for (const badPkg of ['--registry=https://evil.test', '-g', '--preinstall=x', '../secret', 'pkg; rm -rf /', 'pkg name', '', ' pkg']) {
      await expect(installPackage(badPkg)).rejects.toThrow(TypeError)
    }
    for (const badStack of ['--evil', '../escape', 'a/b', 'bad name', '']) {
      await expect(installStack(badStack)).rejects.toThrow(TypeError)
    }

    const spawned: string[][] = []
    const spawnSpy = spyOn(Bun, 'spawn').mockImplementation(((cmd: string[]) => {
      spawned.push(cmd)
      return { exited: Promise.resolve(0) } as unknown as ReturnType<typeof Bun.spawn>
    }) as typeof Bun.spawn)

    try {
      await installPackage('@stacksjs/utils@^1.0.0', { dev: true, packageManager: 'bun' })
      await installStack('router', { packageManager: 'npm' })

      expect(spawned).toEqual([
        ['bun', 'add', '-D', '--', '@stacksjs/utils@^1.0.0'],
        ['npm', 'install', '--', '@stacksjs/router'],
      ])
    }
    finally {
      spawnSpy.mockRestore()
    }
  })
})
