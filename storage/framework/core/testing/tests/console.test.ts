/**
 * Running a buddy command in a test (stacksjs/stacks#2581).
 *
 * The argument splitting and the builder are unit-tested; actually spawning
 * `./buddy` is not. A buddy command writes `storage/framework/runtime` and
 * `storage/cloud` on startup, and a test in this repository that spawned one
 * broke five consecutive CI runs by racing another package's fixtures
 * (stacksjs/stacks#2576). The helper exists so an APPLICATION can test its own
 * commands; the framework's suite has no business running them.
 */

import { describe, expect, it } from 'bun:test'
import { command, pendingCommand, splitCommand, testCommand } from '../src/console'

describe('splitCommand', () => {
  it('splits on whitespace', () => {
    expect(splitCommand('make:model Post --migration')).toEqual(['make:model', 'Post', '--migration'])
  })

  it('keeps a quoted argument together', () => {
    // Without this, anything taking a message is silently several arguments.
    expect(splitCommand('commit -m "two words"')).toEqual(['commit', '-m', 'two words'])
    expect(splitCommand("commit -m 'two words'")).toEqual(['commit', '-m', 'two words'])
  })

  it('keeps an empty quoted argument, which is not nothing', () => {
    expect(splitCommand('greet ""')).toEqual(['greet', ''])
  })

  it('honours an escape', () => {
    expect(splitCommand('greet two\\ words')).toEqual(['greet', 'two words'])
  })

  it('collapses runs of whitespace', () => {
    expect(splitCommand('  greet   John  ')).toEqual(['greet', 'John'])
  })

  it('refuses an unterminated quote rather than guessing', () => {
    expect(() => splitCommand('commit -m "unfinished')).toThrow(/Unterminated/)
  })

  it('answers empty for an empty string', () => {
    expect(splitCommand('   ')).toEqual([])
  })
})

describe('command', () => {
  it('is lazy, so the chain applies before anything runs', () => {
    // A promise would start on construction and the `withEnv` below would
    // arrive too late to matter. Nothing here spawns.
    const builder = command('greet').withEnv({ APP_ENV: 'testing' }).withInput(['yes'])
    expect(typeof builder.then).toBe('function')
  })

  it('returns itself from every chained call', () => {
    const builder = command('greet')
    expect(builder.withEnv({ A: '1' })).toBe(builder)
    expect(builder.withInput(['y'])).toBe(builder)
    expect(builder.withCwd('/tmp')).toBe(builder)
    expect(builder.withTimeout(1000)).toBe(builder)
  })

  it('rejects a timeout that is not a positive number', () => {
    // Zero or negative would kill the process before it started, reporting a
    // timeout for a command that never ran.
    expect(() => command('greet').withTimeout(0)).toThrow(TypeError)
    expect(() => command('greet').withTimeout(-1)).toThrow(TypeError)
    expect(() => command('greet').withTimeout(Number.NaN)).toThrow(TypeError)
  })

  it('accepts argv directly, for an argument with spaces in it', () => {
    // The string form has to be split; the array form does not, which is the
    // escape hatch when quoting would get fiddly.
    const builder = command(['commit', '-m', 'two words'])
    expect(typeof builder.then).toBe('function')
  })

  it('refuses to run nothing', async () => {
    // `expect().rejects` wants a real Promise and the builder is a thenable,
    // so this awaits it rather than handing the builder over.
    await expect((async () => await command('   '))()).rejects.toThrow(/needs something to run/)
  })
})

describe('interactive PendingCommand & testCommand', () => {
  it('supports questions, confirmations, choices, output, tables, and exit codes in-process', async () => {
    const result = await testCommand(async (io) => {
      const name = await io.ask('What is your name?')
      const proceed = await io.confirm('Create account?')
      const role = await io.choice('Select role', ['admin', 'editor', 'viewer'])
      if (!proceed)
        return 1
      io.info(`Created ${name} with role ${role}`)
      io.table(['Name', 'Role'], [[name, role]])
      return 0
    })
      .expectsQuestion('What is your name?', 'Ada')
      .expectsConfirmation('Create account?', 'yes')
      .expectsChoice('Select role', 'admin', ['admin', 'editor', 'viewer'])
      .expectsOutput('Created Ada with role admin')
      .expectsOutputToContain('Ada')
      .doesntExpectOutput('Failed')
      .doesntExpectOutputToContain('Exception')
      .expectsTable(['Name', 'Role'], [['Ada', 'admin']])
      .assertExitCode(0)
      .assertSuccessful()

    expect(result.exitCode).toBe(0)
    expect(result.stdout).toContain('Created Ada with role admin')
  })

  it('supports boolean confirmations and assertFailed()', async () => {
    await testCommand(async (io) => {
      const confirmed = await io.confirm('Delete database?')
      if (!confirmed) {
        io.error('Aborted by user')
        return 2
      }
      return 0
    })
      .expectsConfirmation('Delete database?', false)
      .expectsOutput('Aborted by user')
      .assertExitCode(2)
      .assertFailed()
  })

  it('fails loudly when prompt expectations or output/table/exit assertions are violated', async () => {
    // Unasked expected question
    await expect(
      testCommand(async (io) => {
        io.info('done')
      })
        .expectsQuestion('Never asked?', 'x')
        .run(),
    ).rejects.toThrow(/without asking expected prompt/)

    // Wrong question text
    await expect(
      testCommand(async (io) => {
        await io.ask('Actual question?')
      })
        .expectsQuestion('Different question?', 'x')
        .run(),
    ).rejects.toThrow(/Expected question prompt/)

    // Wrong choice list
    await expect(
      testCommand(async (io) => {
        await io.choice('Pick one', ['a', 'b'])
      })
        .expectsChoice('Pick one', 'a', ['a', 'b', 'c'])
        .run(),
    ).rejects.toThrow(/Expected choices/)

    // Missing expected output
    await expect(
      testCommand(async (io) => {
        io.info('Hello World')
      })
        .expectsOutput('Hello')
        .run(),
    ).rejects.toThrow(/Expected output line/)

    // Forbidden output present
    await expect(
      testCommand(async (io) => {
        io.info('Fatal error occurred')
      })
        .doesntExpectOutputToContain('Fatal error')
        .run(),
    ).rejects.toThrow(/Did not expect output to contain/)

    // Exit code mismatch
    await expect(
      testCommand(async () => 1)
        .assertSuccessful()
        .run(),
    ).rejects.toThrow(/Expected command to succeed/)

    // Table mismatch
    await expect(
      testCommand(async (io) => {
        io.table(['ColA', 'ColB'], [['1', '2']])
      })
        .expectsTable(['ColA', 'ColB'], [['1', '999']])
        .run(),
    ).rejects.toThrow(/Expected table cell/)
  })

  it('supports real subprocess execution with interactive stdin prompts and output assertions', async () => {
    const script = [
      'process.stdout.write("Enter code?\\n");',
      'const input = await new Response(Bun.stdin.stream()).text();',
      'const line = input.trim();',
      'console.log("Got: " + line);',
      'console.log("| Key | Value |");',
      'console.log("| code | " + line + " |");',
    ].join(' ')

    const res = await pendingCommand(['-e', script])
      .withExecutable('bun')
      .expectsQuestion('Enter code?', 'XYZ-99')
      .expectsOutput('Got: XYZ-99')
      .expectsOutputToContain('XYZ-99')
      .doesntExpectOutputToContain('ERROR')
      .expectsTable(['Key', 'Value'], [['code', 'XYZ-99']])
      .assertSuccessful()

    expect(res.exitCode).toBe(0)
    expect(res.timedOut).toBe(false)
  })
})
