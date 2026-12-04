// Every flag `buddy new --help` lists does something.
//
// The command declared ten options its action never read (`--ui`,
// `--components`, `--web-components`, `--views`, `--functions`, `--api`,
// `--database`, `--cache`, `--email`, `--project`): leftovers of an interactive
// questionnaire that was never built. `buddy new --no-database` was accepted
// and scaffolded a database anyway, found scaffolding cursio.

import { describe, expect, test } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { cli } from '@stacksjs/cli'
import { create, generatePantryDeps, resolveNewProjectTarget } from '../src/commands/create'
import { getCommandsToLoad } from '../src/lazy-commands'

const CREATE_COMMAND = join(import.meta.dir, '../src/commands/create.ts')
const RUN_COMMAND = join(import.meta.dir, '../../cli/src/run.ts')

/**
 * Options the action does not name itself but hands on, with the file that
 * reads them. The action spreads its options into `runCommand`.
 */
const READ_BY_A_CALLEE: Record<string, { file: string, read: string }> = {
  verbose: { file: RUN_COMMAND, read: 'options?.verbose' },
}

function declaredOptions(): string[] {
  const buddy = cli('buddy')
  create(buddy)
  const command = buddy.commands.find(command => command.name === 'new')
  if (!command)
    throw new Error('buddy new is not registered')

  // The long spelling, camel-cased the way the parser hands it to the action,
  // with the `no-` of a negated flag dropped.
  return command.options.map((option: { names: string[] }) => {
    const long = option.names.reduce((a, b) => (b.length > a.length ? b : a))
    return long.replace(/^no-/, '').replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())
  })
}

describe('buddy new options', () => {
  const source = readFileSync(CREATE_COMMAND, 'utf8')
  const options = declaredOptions()

  test('the command declares options at all', () => {
    expect(options).toContain('minimal')
    expect(options).toContain('provision')
  })

  test('each one is read by the action or a function it calls', () => {
    const unread = options.filter((name) => {
      if (new RegExp(`\\boptions\\.${name}\\b`).test(source))
        return false

      const callee = READ_BY_A_CALLEE[name]
      return !callee || !readFileSync(callee.file, 'utf8').includes(callee.read)
    })

    expect(unread).toEqual([])
  })

  test('the hand-on list names only options that are declared', () => {
    expect(Object.keys(READ_BY_A_CALLEE).filter(name => !options.includes(name))).toEqual([])
  })

  test('resolving target without a name defaults cleanly to cwd instead of crashing on boolean false', () => {
    expect(resolveNewProjectTarget(undefined, undefined, '/tmp/work')).toEqual({
      name: undefined,
      path: resolve('/tmp/work', '.'),
    })
    expect(resolveNewProjectTarget(undefined, false, '/tmp/work')).toEqual({
      name: undefined,
      path: resolve('/tmp/work', '.'),
    })
    expect(resolveNewProjectTarget('my-app', undefined, '/tmp/work')).toEqual({
      name: 'my-app',
      path: resolve('/tmp/work', 'my-app'),
    })
    expect(resolveNewProjectTarget(undefined, 'flag-app', '/tmp/work')).toEqual({
      name: 'flag-app',
      path: resolve('/tmp/work', 'flag-app'),
    })
  })

  test('generatePantryDeps writes deps.yaml and removes legacy deps.yml without deleting the generated file', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'buddy-new-deps-'))
    try {
      mkdirSync(join(cwd, 'config'))
      writeFileSync(join(cwd, 'deps.yml'), 'dependencies:\n  bun: 1.0.0\n')
      writeFileSync(join(cwd, 'config/deps.ts'), `export const config = { dependencies: { bun: '1.4.4' } }\n`)
      await generatePantryDeps(cwd)
      expect(existsSync(join(cwd, 'deps.yaml'))).toBe(true)
      expect(existsSync(join(cwd, 'deps.yml'))).toBe(false)
      expect(readFileSync(join(cwd, 'deps.yaml'), 'utf8')).toContain('bun: 1.4.4')
    }
    finally {
      rmSync(cwd, { recursive: true, force: true })
    }
  })

  test('lazy loader routes upgrade:oh-my-zsh and treats only -V/--version as version flags', () => {
    expect(getCommandsToLoad(['upgrade:oh-my-zsh'])).toEqual(['upgrade:oh-my-zsh'])
    expect(getCommandsToLoad(['-V'])).toEqual(['version'])
    expect(getCommandsToLoad(['--version'])).toEqual(['version'])
    expect(getCommandsToLoad(['-v'])).not.toEqual(['version'])
    expect(getCommandsToLoad(['update'])).toEqual(['update'])
    expect(getCommandsToLoad(['typecheck'])).toEqual(['typecheck'])
  })
})
