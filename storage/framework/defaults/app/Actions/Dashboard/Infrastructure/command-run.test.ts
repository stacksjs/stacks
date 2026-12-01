import { afterAll, describe, expect, test } from 'bun:test'
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CommandArgumentsError, runProjectCommand, splitCommandArguments } from './command-run'

/**
 * Running an app command from the dashboard's Commands page.
 *
 * What was typed after the command name becomes argv without a shell, so
 * quotes group words and nothing typed is interpreted. The command runs as
 * `./buddy <name> ...args` in the project, with no input, a deadline and a
 * cap on the output it returns.
 */
const scratch = mkdtempSync(join(tmpdir(), 'stacks-command-run-'))

/** A project whose `buddy` reports what it was given and does what it is told. */
function project(script: string): string {
  const root = mkdtempSync(join(scratch, 'project-'))
  mkdirSync(join(root, 'app/Commands'), { recursive: true })
  writeFileSync(join(root, 'buddy'), `#!/bin/sh\n${script}\n`)
  chmodSync(join(root, 'buddy'), 0o755)
  return root
}

afterAll(() => rmSync(scratch, { recursive: true, force: true }))

describe('the arguments typed for a command', () => {
  test('split on spaces, with quotes grouping words', () => {
    expect(splitCommandArguments('')).toEqual([])
    expect(splitCommandArguments('  --two   -t ')).toEqual(['--two', '-t'])
    expect(splitCommandArguments('--name "Ada Lovelace" --note \'it\'"s fine"')).toEqual(['--name', 'Ada Lovelace', '--note', 'its fine'])
    expect(splitCommandArguments('a\\ b "say \\"hi\\""')).toEqual(['a b', 'say "hi"'])
    expect(splitCommandArguments('--empty ""')).toEqual(['--empty', ''])
  })

  test('are words, never shell syntax', () => {
    expect(splitCommandArguments('$(rm -rf ~) `id` ; | & > out')).toEqual(['$(rm', '-rf', '~)', '`id`', ';', '|', '&', '>', 'out'])
  })

  test('an unclosed quote, a line break or a very long line is refused', () => {
    expect(() => splitCommandArguments('--name "Ada')).toThrow(CommandArgumentsError)
    expect(() => splitCommandArguments('--name "Ada')).toThrow(/Close the double quote/)
    expect(() => splitCommandArguments('one\ntwo')).toThrow(/one line/)
    expect(() => splitCommandArguments('x'.repeat(2001))).toThrow(/2000 characters/)
  })
})

describe('running a command', () => {
  test('runs ./buddy with the command and its arguments as separate words, in the project', async () => {
    const root = project('printf "%s|" "$@"; echo; pwd; echo warning >&2; exit 3')
    const result = await runProjectCommand(root, 'inspire', ['--two', 'Ada Lovelace', '$(id)'])
    expect(result.stdout.split('\n')[0]).toBe('inspire|--two|Ada Lovelace|$(id)|')
    expect(result.stdout).toContain(root.split('/').pop()!)
    expect(result.stderr.trim()).toBe('warning')
    expect(result).toMatchObject({ command: 'inspire', args: ['--two', 'Ada Lovelace', '$(id)'], exitCode: 3, timedOut: false, truncated: false })
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
  })

  test('gets no input, so a prompt ends instead of waiting', async () => {
    const root = project('read answer; echo "read:[$answer] status:$?"')
    const result = await runProjectCommand(root, 'ask', [])
    expect(result.stdout.trim()).toBe('read:[] status:1')
  })

  test('is stopped at its deadline', async () => {
    const root = project('echo started; sleep 30; echo finished')
    // Long enough for a busy machine to start the shell and print, far short of its 30 s sleep.
    const result = await runProjectCommand(root, 'slow', [], { timeoutMs: 1500 })
    expect(result.timedOut).toBe(true)
    expect(result.exitCode).toBeNull()
    expect(result.stdout, JSON.stringify(result)).toContain('started')
    expect(result.stdout).not.toContain('finished')
    expect(result.durationMs).toBeLessThan(6000)
  })

  test('returns at most the output limit, and says it cut it', async () => {
    const root = project('i=0; while [ $i -lt 2000 ]; do echo "line $i"; i=$((i+1)); done')
    const result = await runProjectCommand(root, 'noisy', [], { outputLimit: 1000 })
    expect(result.truncated).toBe(true)
    expect(result.stdout.length).toBeLessThanOrEqual(1000)
    expect(result.exitCode).toBe(0)
  })

  test('terminal colour codes are taken out of the output', async () => {
    const root = project('printf "\\033[32mgreen\\033[0m plain\\n"')
    const result = await runProjectCommand(root, 'colour', [])
    expect(result.stdout.trim()).toBe('green plain')
  })
})
