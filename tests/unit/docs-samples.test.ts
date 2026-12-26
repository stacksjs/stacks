/**
 * The guides once told readers to run `buddy publish --tag beta` and
 * `buddy test --fresh-db`, and to call methods the queue and storage packages
 * have never had. Prose cannot be compiled, but the samples can be compared
 * with what exists: every command with the registry `buddy list` prints, and
 * every sample of the two guides that drifted furthest with the types.
 */
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { loadBuddyInventory } from '../../storage/framework/core/buddy/src/commands/docs/buddy-commands'
import { generatedTsconfig } from '../../storage/framework/core/buddy/src/commands/docs/snippets'

const root = resolve(import.meta.dir, '../..')

/** Read before a command is chosen, so the registry does not list them. */
const GLOBAL_FLAGS = ['help', 'h', 'version', 'v', 'project', 'verbose', 'quiet', 'env', 'yes', 'no-interaction']

/** Commands a guide has the reader write, and those only a native project has. */
const ELSEWHERE = new Set(['greet', 'send-emails', 'copy', 'database:migrate', 'db:m', 'package'])

interface Sample { file: string, line: number, language: string, text: string }

function samples(file: string): Sample[] {
  const source = readFileSync(resolve(root, file), 'utf8')
  return [...source.matchAll(/^```(\w*)[^\n]*\n([\s\S]*?)^```/gm)].map(match => ({
    file,
    line: source.slice(0, match.index).split('\n').length + 1,
    language: match[1]!,
    text: match[2]!,
  }))
}

describe('buddy commands in the docs', () => {
  it('exist, with the flags the docs give them', () => {
    const commands = new Map<string, Set<string>>()
    for (const command of loadBuddyInventory().commands) {
      const flags = new Set(command.options.flatMap(option => option.flags))
      for (const name of [command.name.split(' ')[0]!, ...command.aliases])
        commands.set(name, flags)
    }

    const wrong: string[] = []
    for (const file of new Bun.Glob('docs/**/*.md').scanSync(root)) {
      if (file === 'docs/guide/buddy/commands.md')
        continue

      for (const sample of samples(file).filter(({ language }) => ['bash', 'sh', 'shell', 'zsh'].includes(language))) {
        sample.text.split('\n').forEach((text, index) => {
          for (const part of text.replace(/(^|\s)#.*$/, '').split(/\|\|?|&&|;/)) {
            const call = part.trim().match(/^(?:\.\/)?(?:buddy|bud) +([a-z][\w:-]*)(?=\s|$)(.*)$/)
            if (!call || ELSEWHERE.has(call[1]!))
              continue

            const where = `${file}:${sample.line + index} ${part.trim()}`
            const flags = commands.get(call[1]!)
            if (!flags) {
              wrong.push(where)
              continue
            }
            // Answered by the native project's own entry script, not the registry.
            if (call[2]!.includes('--site'))
              continue
            for (const [, flag] of call[2]!.split(' -- ')[0]!.matchAll(/\s--?([a-z][\w-]*)/gi)) {
              const known = [flag!, flag!.replace(/^no-/, ''), `no-${flag}`]
              if (!known.some(name => flags.has(name) || GLOBAL_FLAGS.includes(name)))
                wrong.push(`${where} (no --${flag})`)
            }
          }
        })
      }
    }

    expect(wrong).toEqual([])
  }, 60_000)
})

describe('queue and storage samples', () => {
  const directory = resolve(root, 'storage/framework/runtime/docs-samples')
  beforeAll(() => mkdirSync(directory, { recursive: true }))
  afterAll(() => rmSync(directory, { recursive: true, force: true }))

  it('only use what the packages have', () => {
    const files = new Map<string, Sample>()
    for (const guide of ['docs/packages/queue.md', 'docs/basics/jobs.md', 'docs/packages/storage.md', 'docs/bootcamp/how-to/publish.md']) {
      for (const sample of samples(guide).filter(({ language }) => ['ts', 'typescript'].includes(language))) {
        const name = `s${files.size}`
        files.set(name, sample)
        writeFileSync(resolve(directory, `${name}.ts`), `${sample.text}\nexport {}\n`)
      }
    }
    writeFileSync(resolve(directory, 'tsconfig.json'), JSON.stringify(generatedTsconfig()))

    const { stdout, stderr } = Bun.spawnSync([process.execPath, 'x', '--bun', 'tsc', '--noEmit', '-p', directory], { cwd: root, stdout: 'pipe', stderr: 'pipe' })
    const output = `${stdout}${stderr}`

    /*
     * A sample leaves out what the reader brings: their own functions, values
     * and job files (2304, 2307, 2552, 18004), and so the types those would
     * give a callback (7006). Everything else is a sample that would not run.
     */
    const theirs = new Set(['TS2304', 'TS2307', 'TS2552', 'TS18004', 'TS7006'])
    const wrong = [...output.matchAll(/docs-samples\/(s\d+)\.ts\((\d+),\d+\): error (TS\d+): (.*)/g)]
      .filter(([, , , code]) => !theirs.has(code!))
      .map(([, name, line, code, message]) => {
        const sample = files.get(name!)!
        return `${sample.file}:${sample.line + Number(line) - 1} ${code} ${message}`
      })

    expect(wrong).toEqual([])
    // Placeholders are always there, so silence means the compiler never ran.
    expect(output).toContain('docs-samples/')
  }, 300_000)
})
