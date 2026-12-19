import { describe, expect, it } from 'bun:test'
import { runCommand, runCommandSync, runProcess } from '../src'

/**
 * `exec` set stdout to whatever stdin was whenever stdin was set, and
 * `runCommand` always sets stdin. So asking for `stdout: 'pipe'` was ignored,
 * `runProcess` - which asks through `stdio` - never piped either, and callers
 * that needed a command's output went around both with `Bun.spawn`.
 */
async function output(stream: unknown): Promise<string> {
  return (await new Response(stream as ReadableStream).text()).trim()
}

describe('exec streams', () => {
  it('pipes stdout when runCommand asks for it', async () => {
    const result = await runCommand(['bun', '-e', 'console.log("piped")'], { stdout: 'pipe' } as any)

    expect(result.isOk).toBe(true)
    expect(await output(result.isOk && result.value.stdout)).toBe('piped')
  })

  it('pipes stdout and stderr through runProcess', async () => {
    const result = await runProcess(['bun', '-e', 'console.log("out"); console.error("err")'])

    expect(result.isOk).toBe(true)
    if (result.isOk) {
      expect(await output(result.value.stdout)).toBe('out')
      expect(await output(result.value.stderr)).toBe('err')
    }
  })

  it('keeps stdout piped independently of a piped stdin', async () => {
    const result = await runCommand(['bun', '-e', 'process.stdin.on("data", d => process.stdout.write(String(d).toUpperCase()))'], {
      stdin: 'pipe',
      input: 'hello',
      stdout: 'pipe',
    } as any)

    expect(result.isOk).toBe(true)
    expect(await output(result.isOk && result.value.stdout)).toBe('HELLO')
  })
})

const readStdin = [process.execPath, '--no-env-file', '-e', 'console.log(JSON.stringify(await Bun.stdin.text()))']

it('honors stdin from the stdio tuple when running a command', async () => {
  const result = await runCommand(readStdin, { stdio: ['pipe', 'pipe', 'pipe'], input: 'payload', timeoutMs: 1000 })
  if (result.isErr)
    throw result.error
  expect(await output(result.value.stdout)).toBe('"payload"')
})

it('sends EOF to stdin readers when the caller supplies no pipe input', async () => {
  const result = await runProcess(readStdin, { stdin: 'pipe', timeoutMs: 500 })
  if (result.isErr)
    throw result.error
  expect(await output(result.value.stdout)).toBe('""')
})

it('passes bytes from input to synchronous commands', async () => {
  const text = await runCommandSync(readStdin, {
    stdin: 'pipe',
    input: new TextEncoder().encode('sync input'),
    timeoutMs: 1000,
    throwOnError: true,
  })
  expect(text.trim()).toBe('"sync input"')
})
