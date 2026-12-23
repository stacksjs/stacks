import { describe, expect, it } from 'bun:test'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AGENTS_BYTE_LIMIT, agentsFingerprint, APP_PUBLISH_RULE, extendAgentsHistory, FRAMEWORK_PUBLISH_RULE, isShippedAgentsGuidance } from '../src/agents-guidance'
import { refreshAgentsGuidance } from '../src/commands/setup-ai'

const root = new URL('../../../../../', import.meta.url).pathname
const defaults = join(root, 'storage/framework/defaults/ai')
const history = readFileSync(join(defaults, 'agents-md-history.txt'), 'utf8')
const starter = readFileSync(join(defaults, 'AGENTS.md'), 'utf8')
const framework = readFileSync(join(root, 'AGENTS.md'), 'utf8')

describe('recognizing AGENTS.md the framework shipped', () => {
  it('records the current file and the app starter', () => {
    expect(isShippedAgentsGuidance(starter, history)).toBe(true)
    expect(isShippedAgentsGuidance(framework, history)).toBe(true)
  })

  it('sees through what buddy new and the counts changed', () => {
    const scaffolded = framework.replace(FRAMEWORK_PUBLISH_RULE, APP_PUBLISH_RULE)
    expect(scaffolded).not.toBe(framework)
    expect(agentsFingerprint(scaffolded)).toBe(agentsFingerprint(framework))
    expect(agentsFingerprint(starter.replaceAll('\n', '\r\n'))).toBe(agentsFingerprint(starter))
    expect(agentsFingerprint('119 built-in models\n')).toBe(agentsFingerprint('97 built-in models\n'))
  })

  it('takes any authored change, a deletion included, as an edit', () => {
    const lines = starter.split('\n')
    const rule = lines.findIndex(line => line.startsWith('- **Money'))
    expect(rule).toBeGreaterThan(0)
    expect(isShippedAgentsGuidance(`${starter}\n- Our own rule.\n`, history)).toBe(false)
    expect(isShippedAgentsGuidance(lines.toSpliced(rule, 1).join('\n'), history)).toBe(false)
    expect(isShippedAgentsGuidance(starter.replace('never floats', 'floats'), history)).toBe(false)
  })

  it('appends only versions the history lacks', () => {
    expect(extendAgentsHistory(history, [starter, framework])).toBeNull()
    const next = extendAgentsHistory(history, [starter, '# Next version\n'])!
    expect(next.startsWith(history.trimEnd())).toBe(true)
    expect(isShippedAgentsGuidance('# Next version\n', next)).toBe(true)
  })
})

describe('refreshing an app\'s AGENTS.md', () => {
  function inApp(agents: string, run: (file: string, app: string) => void): void {
    const app = mkdtempSync(join(tmpdir(), 'stacks-agents-refresh-'))

    try {
      writeFileSync(join(app, 'AGENTS.md'), agents)
      writeFileSync(join(app, 'package.json'), '{ "name": "some-app" }')
      run(join(app, 'AGENTS.md'), app)
    }
    finally {
      rmSync(app, { recursive: true, force: true })
    }
  }

  it('replaces an unedited old copy once', () => {
    inApp(framework.replace(FRAMEWORK_PUBLISH_RULE, APP_PUBLISH_RULE), (file) => {
      expect(refreshAgentsGuidance(file, defaults)).toBe(true)
      expect(readFileSync(file, 'utf8')).toBe(starter)
      expect(refreshAgentsGuidance(file, defaults)).toBe(false)
    })
  })

  it('leaves an edited file alone', () => {
    const edited = `${framework}\n## Our rules\n\n- Keep these.\n`
    inApp(edited, (file) => {
      expect(refreshAgentsGuidance(file, defaults)).toBe(false)
      expect(readFileSync(file, 'utf8')).toBe(edited)
    })
  })

  it('refreshes an app that vendors the core, never the framework repository', () => {
    inApp(framework, (file, app) => {
      mkdirSync(join(app, 'storage/framework/core/buddy'), { recursive: true })
      writeFileSync(join(app, 'package.json'), '{ "name": "stacks" }')
      expect(refreshAgentsGuidance(file, defaults)).toBe(false)
      writeFileSync(join(app, 'package.json'), '{ "name": "some-app" }')
      expect(refreshAgentsGuidance(file, defaults)).toBe(true)
    })
  })
})

describe('the size of what every session loads', () => {
  it('keeps the starter small and the framework file whole in Codex', () => {
    expect(Buffer.byteLength(starter)).toBeLessThan(8 * 1024)
    expect(Buffer.byteLength(framework)).toBeLessThan(AGENTS_BYTE_LIMIT * 0.6)
  })
})
