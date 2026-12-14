import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import process from 'node:process'
import { frameworkPath, join } from '@stacksjs/path'
import { AI_PROVIDERS, ignoreGeneratedPath, isAiProvider, materialize, setupAiProvider } from '../src/commands/setup-ai'
import { commandInventoryEntry } from '../src/commands/list'
import { setup } from '../src/commands/setup'
import { shouldSkipAppKeyCheck } from '../src/project-setup'

/**
 * `buddy setup:ai` materializes the templates in
 * `storage/framework/defaults/ai` into whatever files the chosen agent reads.
 *
 * The behaviour worth pinning here is the contract, not the filesystem work:
 * the command is registered, every provider is reachable, and the templates the
 * command copies from actually exist. The destructive paths (overwriting a
 * project's AGENTS.md) are covered by keeping `--force` away from it, which the
 * provider table below documents.
 */

function registeredCommands(): ReturnType<typeof commandInventoryEntry>[] {
  const commands: any[] = []
  const buddy: any = {
    command(name: string, description: string) {
      const command = {
        name,
        description,
        options: [] as any[],
        aliasNames: [] as string[],
        args: [] as any[],
        rawName: name,
        alias(value: string) {
          this.aliasNames.push(value)
          return this
        },
        option(flags: string, description: string, config?: any) {
          this.options.push({ rawName: flags, description, config, name: flags })
          return this
        },
        action(handler: (...args: any[]) => unknown) {
          ;(this as any).handler = handler
          return this
        },
        example() {
          return this
        },
      }
      commands.push(command)
      return command
    },
    on() {},
  }

  setup(buddy)

  return commands
}

describe('setup:ai command registration', () => {
  it('registers setup:ai alongside the rest of the setup family', () => {
    const names = registeredCommands().map(command => (command as any).name)

    expect(names).toContain('setup:ai [provider]')
    expect(names).toContain('setup:ssl')
    expect(names).toContain('setup:oh-my-zsh')
  })

  it('accepts --copy and --force', () => {
    const command = registeredCommands().find(entry => (entry as any).name.startsWith('setup:ai')) as any
    const flags = command.options.map((option: any) => option.rawName)

    expect(flags).toContain('--copy')
    expect(flags).toContain('--force')
  })

  it('does not require an application key', () => {
    expect(shouldSkipAppKeyCheck('setup:ai')).toBeTrue()
  })
})

describe('AI providers', () => {
  it('covers the agents Stacks supports', () => {
    expect(AI_PROVIDERS.map(provider => provider.id)).toEqual([
      'claude',
      'codex',
      'antigravity',
      'cursor',
      'copilot',
      'gemini',
    ])
  })

  it('has every provider read AGENTS.md, the one shared file', () => {
    for (const provider of AI_PROVIDERS)
      expect(provider.reads).toContain('AGENTS.md')
  })

  it('recognises known provider ids and rejects anything else', () => {
    expect(isAiProvider('claude')).toBeTrue()
    expect(isAiProvider('codex')).toBeTrue()
    expect(isAiProvider('antigravity')).toBeTrue()
    expect(isAiProvider('gemini')).toBeTrue()
    expect(isAiProvider('Claude')).toBeFalse()
    expect(isAiProvider('copilot-chat')).toBeFalse()
    expect(isAiProvider('')).toBeFalse()
  })

  it('installs .agents/skills for codex, antigravity, and gemini', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-agents-skills-'))
    const previousCwd = process.cwd()
    const defaults = frameworkPath('defaults/ai')

    try {
      cpSync(defaults, join(scratch, 'storage/framework/defaults/ai'), { recursive: true })
      process.chdir(scratch)

      for (const provider of ['codex', 'antigravity', 'gemini'] as const) {
        setupAiProvider(provider)
        expect(existsSync(join(scratch, '.agents/skills/stacks-native/SKILL.md'))).toBeTrue()
        expect(existsSync(join(scratch, '.agents/skills/stacks-flow/agents/openai.yaml'))).toBeTrue()
      }
      expect(existsSync(join(scratch, 'GEMINI.md'))).toBeTrue()
    }
    finally {
      process.chdir(previousCwd)
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

describe('AI defaults', () => {
  it('ships the templates setup:ai copies from', () => {
    const defaults = frameworkPath('defaults/ai')

    expect(existsSync(join(defaults, 'AGENTS.md'))).toBeTrue()
    expect(existsSync(join(defaults, 'README.md'))).toBeTrue()
    expect(existsSync(join(defaults, 'claude/launch.json'))).toBeTrue()
    expect(existsSync(join(defaults, 'skills'))).toBeTrue()
  })

  it('ships the cursor rules the cursor provider links to', () => {
    expect(existsSync(frameworkPath('defaults/ide/cursor/rules'))).toBeTrue()
  })
})

describe('bundled prose skills in a fresh app', () => {
  const defaults = frameworkPath('defaults/ai')
  const resources = [
    'stacks-auto-imports/SKILL.md',
    'stacks-native/SKILL.md',
    'stacks-native/CATALOG.md',
    'stacks-native/CAPABILITIES.md',
    'stacks-native/RECIPES.md',
    'stacks-models/references/model-capabilities.md',
    'stacks-migrations/SKILL.md',
    'stacks-humanizer/SKILL.md',
    'stacks-humanizer/references/patterns.md',
    'stacks-humanizer/LICENSE',
    'stacks-humanizer/NOTICE.md',
    'stacks-unslop/SKILL.md',
    'stacks-unslop/references/core-contract.md',
    'stacks-unslop/references/patterns.md',
    'stacks-unslop/references/voice.md',
    'stacks-unslop/references/presets.md',
    'stacks-unslop/NOTICE.md',
    'stacks-marketing/SKILL.md',
    'stacks-marketing/CATALOG.md',
    'stacks-marketing/WORKFLOW.md',
    'stacks-marketing-analytics/PLAYBOOK.md',
    'stacks-marketing-ad-creative/assets/creative-review-template.html',
    'stacks-marketing-council/references/advisors/seth-godin.md',
    'stacks-implement-spec/PLAYBOOK.md',
    'stacks-to-tickets/PLAYBOOK.md',
    'stacks-flow/ENGINEERING.md',
    'stacks-flow/upstream-skills.json',
  ]

  it('setup:ai refreshes the runtime reference while preserving authored agent instructions', async () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-runtime-skill-'))
    const previousCwd = process.cwd()
    const command = registeredCommands().find(entry => (entry as any).name.startsWith('setup:ai')) as any
    try {
      cpSync(defaults, join(scratch, 'storage/framework/defaults/ai'), { recursive: true })
      mkdirSync(join(scratch, 'resources/functions'), { recursive: true })
      const helper = join(scratch, 'resources/functions/project.ts')
      writeFileSync(helper, 'export function firstProjectHelper() {}\n')
      const authored = '# Project rules\n\nKeep our instructions.\n'
      writeFileSync(join(scratch, 'AGENTS.md'), authored)
      process.chdir(scratch)

      await command.handler('claude', { copy: true })
      const reference = join(scratch, 'storage/framework/auto-imports/RUNTIME.md')
      expect(readFileSync(reference, 'utf8')).toContain('`firstProjectHelper`')
      const copiedSkill = readFileSync(join(scratch, '.claude/skills/stacks-auto-imports/SKILL.md'), 'utf8')
      expect(copiedSkill).toContain('storage/framework/auto-imports/RUNTIME.md')

      writeFileSync(helper, 'export function secondProjectHelper() {}\n')
      await command.handler('claude', { copy: true })
      expect(readFileSync(reference, 'utf8')).toContain('`secondProjectHelper`')
      expect(readFileSync(reference, 'utf8')).not.toContain('`firstProjectHelper`')
      expect(readFileSync(join(scratch, 'AGENTS.md'), 'utf8')).toBe(authored)
      expect(readFileSync(join(scratch, '.claude/skills/stacks-auto-imports/SKILL.md'), 'utf8')).toBe(copiedSkill)
    }
    finally {
      process.chdir(previousCwd)
      rmSync(scratch, { recursive: true, force: true })
    }
  }, 30_000)

  it.each([false, true])('installs complete skill directories with copy=%s', (copy) => {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-prose-skills-'))
    const previousCwd = process.cwd()

    try {
      cpSync(defaults, join(scratch, 'storage/framework/defaults/ai'), { recursive: true })
      process.chdir(scratch)
      setupAiProvider('claude', { copy })

      const agents = readFileSync(join(scratch, 'AGENTS.md'), 'utf8')
      for (const name of ['stacks-humanizer', 'stacks-unslop']) {
        expect(agents).toContain(`\`${name}\``)
        expect(lstatSync(join(scratch, '.claude/skills', name)).isSymbolicLink()).toBe(!copy)
      }

      for (const resource of resources) {
        expect(readFileSync(join(scratch, '.claude/skills', resource), 'utf8'))
          .toBe(readFileSync(join(defaults, 'skills', resource), 'utf8'))
      }
      expect(readFileSync(join(scratch, '.claude/skills/stacks-implement-spec/../stacks-flow/ENGINEERING.md'), 'utf8'))
        .toContain('tracer bullet')
      expect(readFileSync(join(scratch, '.claude/skills/stacks-marketing-analytics/../stacks-marketing/WORKFLOW.md'), 'utf8'))
        .toContain('stacks-analytics')
    }
    finally {
      process.chdir(previousCwd)
      rmSync(scratch, { recursive: true, force: true })
    }
  })

  it('prefers installed node_modules/@stacksjs/*/skills over defaults fallback with zero duplicates', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-pkg-skills-'))
    const previousCwd = process.cwd()

    try {
      mkdirSync(join(scratch, 'storage/framework/defaults/ai/skills/stacks-orm'), { recursive: true })
      mkdirSync(join(scratch, 'node_modules/@stacksjs/orm/skills/stacks-orm'), { recursive: true })
      writeFileSync(join(scratch, 'storage/framework/defaults/ai/AGENTS.md'), '# AGENTS\n')
      writeFileSync(join(scratch, 'storage/framework/defaults/ai/skills/stacks-orm/SKILL.md'), '---\nname: stacks-orm\ndescription: Fallback copy\n---\nFallback\n')
      writeFileSync(join(scratch, 'node_modules/@stacksjs/orm/skills/stacks-orm/SKILL.md'), '---\nname: stacks-orm\ndescription: Installed package copy\n---\nInstalled\n')

      process.chdir(scratch)
      setupAiProvider('codex')

      const target = join(scratch, '.agents/skills/stacks-orm/SKILL.md')
      expect(readFileSync(target, 'utf8')).toContain('Installed package copy')
      expect(readlinkSync(join(scratch, '.agents/skills/stacks-orm'))).toContain('node_modules/@stacksjs/orm/skills/stacks-orm')
    }
    finally {
      process.chdir(previousCwd)
      rmSync(scratch, { recursive: true, force: true })
    }
  })
})

/**
 * `buddy upgrade` runs the AI setup with `--force` so the generated per-agent
 * files get refreshed. A project that had written its own CLAUDE.md instead of
 * AGENTS.md lost the entire file to a symlink in that step, and the upgrade's
 * own output said "AGENTS.md (already present, left alone)" while it happened.
 *
 * The rule these pin: a symlink is ours to re-point, a real file is the
 * developer's, and no flag changes that for CLAUDE.md.
 */
describe('materialize: what --force is allowed to replace', () => {
  const scratch = join(tmpdir(), `stacks-setup-ai-${process.pid}-${Math.trunc(performance.now())}`)

  beforeEach(() => {
    rmSync(scratch, { recursive: true, force: true })
    mkdirSync(scratch, { recursive: true })
    writeFileSync(join(scratch, 'AGENTS.md'), '# AGENTS\n')
  })

  afterEach(() => {
    rmSync(scratch, { recursive: true, force: true })
  })

  it('creates the link when nothing is there', () => {
    const claude = join(scratch, 'CLAUDE.md')
    expect(materialize(join(scratch, 'AGENTS.md'), claude, { copy: false })).toBe(true)
    expect(lstatSync(claude).isSymbolicLink()).toBe(true)
  })

  it('re-points an existing symlink without --force', () => {
    const claude = join(scratch, 'CLAUDE.md')
    symlinkSync('OLD-TARGET.md', claude)

    expect(materialize(join(scratch, 'AGENTS.md'), claude, { copy: false })).toBe(true)
    expect(readlinkSync(claude)).toBe('AGENTS.md')
  })

  it('leaves a real file alone when force is off', () => {
    const claude = join(scratch, 'CLAUDE.md')
    const authored = '# Claude Code Guidelines\n\nProject rules nobody wants deleted.\n'
    writeFileSync(claude, authored)

    expect(materialize(join(scratch, 'AGENTS.md'), claude, { copy: false })).toBe(false)
    expect(lstatSync(claude).isSymbolicLink()).toBe(false)
    expect(readFileSync(claude, 'utf-8')).toBe(authored)
  })

  // The regression itself: `buddy upgrade` passes --force, and the claude
  // branch has to drop it before touching CLAUDE.md. Run the real provider
  // setup against a throwaway project rather than re-asserting materialize's
  // own semantics, which are correct — --force is meant to replace the skills
  // directory and the per-agent rule files; it was never meant to reach this.
  it('setupAiProvider(claude, --force) does not replace an authored CLAUDE.md', () => {
    const previousCwd = process.cwd()
    const authored = '# Claude Code Guidelines\n\nProject rules nobody wants deleted.\n'
    writeFileSync(join(scratch, 'CLAUDE.md'), authored)

    // The templates the claude branch copies, so the run reaches the end
    // instead of stopping at the first missing file and passing by accident.
    const templates = join(scratch, 'storage/framework/defaults/ai')
    mkdirSync(join(templates, 'claude'), { recursive: true })
    writeFileSync(join(templates, 'AGENTS.md'), '# AGENTS template\n')
    writeFileSync(join(templates, 'claude/launch.json'), '{}\n')

    try {
      process.chdir(scratch)
      setupAiProvider('claude', { force: true })
    }
    finally {
      process.chdir(previousCwd)
    }

    const claude = join(scratch, 'CLAUDE.md')
    expect(lstatSync(claude).isSymbolicLink()).toBe(false)
    expect(readFileSync(claude, 'utf-8')).toBe(authored)
  })

  // Same regression, second file: every `buddy upgrade` reset a project's
  // .claude/launch.json to the template's one `frontend` server.
  function runClaudeSetup(options: { force?: boolean }): void {
    const previousCwd = process.cwd()
    const templates = join(scratch, 'storage/framework/defaults/ai')
    mkdirSync(join(templates, 'claude'), { recursive: true })
    writeFileSync(join(templates, 'AGENTS.md'), '# AGENTS template\n')
    writeFileSync(join(templates, 'claude/launch.json'), '{ "configurations": [{ "name": "frontend" }] }\n')
    try {
      process.chdir(scratch)
      setupAiProvider('claude', options)
    }
    finally {
      process.chdir(previousCwd)
    }
  }

  it('setupAiProvider(claude, --force) keeps the project\'s own .claude/launch.json', () => {
    const own = '{ "configurations": [{ "name": "frontend" }, { "name": "dev", "port": 3010 }, { "name": "site" }] }\n'
    mkdirSync(join(scratch, '.claude'), { recursive: true })
    writeFileSync(join(scratch, '.claude/launch.json'), own)

    runClaudeSetup({ force: true })

    expect(readFileSync(join(scratch, '.claude/launch.json'), 'utf-8')).toBe(own)
  })

  it('still seeds .claude/launch.json from the template when there is none', () => {
    runClaudeSetup({ force: true })

    expect(readFileSync(join(scratch, '.claude/launch.json'), 'utf-8')).toContain('"frontend"')
  })
})

/**
 * `buddy upgrade` always refreshes `.agents/skills`. An app's `.gitignore` is
 * written when the app is created and never synced, so one older than that
 * directory ignores the other agent files and not this one, and every upgrade
 * left more than two hundred untracked skill links in `git status`.
 */
describe('setup:ai keeps .agents/skills out of an existing app\'s .gitignore', () => {
  // What `buddy new` wrote before `.agents/skills` existed.
  const older = ['/node_modules', '', '# AI coding-agent setup', '/.claude', '/.codex', '/.gemini', '/CLAUDE.md', '/GEMINI.md', '', '/dist', ''].join('\n')

  it('adds the rule ahead of the agent entries already there', () => {
    expect(ignoreGeneratedPath(older, '.agents/skills')).toBe(
      ['/node_modules', '', '# AI coding-agent setup', '/.agents/skills', '/.claude', '/.codex', '/.gemini', '/CLAUDE.md', '/GEMINI.md', '', '/dist', ''].join('\n'),
    )
  })

  it('adds it once: the result needs nothing more', () => {
    const once = ignoreGeneratedPath(older, '.agents/skills')!
    expect(ignoreGeneratedPath(once, '.agents/skills')).toBeNull()
    expect(once.match(/\.agents\/skills/g)).toHaveLength(1)
  })

  it.each([
    ['the framework\'s own spelling', '/.agents/skills'],
    ['an unanchored rule', '.agents/skills'],
    ['a trailing slash', '/.agents/skills/'],
    ['the directory\'s contents', '.agents/skills/*'],
    ['the directory above it', '.agents/'],
    ['a team that commits its skills', '!/.agents/skills'],
  ])('leaves a file alone that already has %s', (_label, rule) => {
    expect(ignoreGeneratedPath(`/.claude\n${rule}\n/.codex\n`, '.agents/skills')).toBeNull()
  })

  it('is not fooled by a comment or a longer name', () => {
    const text = '# /.agents/skills is generated\n/.agents/skills-archive\n/.claude\n'
    expect(ignoreGeneratedPath(text, '.agents/skills')).toBe('# /.agents/skills is generated\n/.agents/skills-archive\n/.agents/skills\n/.claude\n')
  })

  it('spells the rule the way its neighbours are spelled', () => {
    expect(ignoreGeneratedPath('node_modules\n.claude\nCLAUDE.md\n', '.agents/skills')).toBe('node_modules\n.agents/skills\n.claude\nCLAUDE.md\n')
  })

  it('goes under its own comment at the end of a file with no agent entries', () => {
    expect(ignoreGeneratedPath('/node_modules\n/dist', '.agents/skills')).toBe('/node_modules\n/dist\n\n# Agent skills generated by `buddy setup:ai`.\n/.agents/skills\n')
    expect(ignoreGeneratedPath('', '.agents/skills')).toBe('# Agent skills generated by `buddy setup:ai`.\n/.agents/skills\n')
  })

  it('keeps CRLF line endings', () => {
    expect(ignoreGeneratedPath('/dist\r\n/.claude\r\n', '.agents/skills')).toBe('/dist\r\n/.agents/skills\r\n/.claude\r\n')
    expect(ignoreGeneratedPath('/dist\r\n', '.agents/skills')).toBe('/dist\r\n\r\n# Agent skills generated by `buddy setup:ai`.\r\n/.agents/skills\r\n')
  })

  describe('through the command', () => {
    const scratch = join(tmpdir(), `stacks-setup-ai-ignore-${process.pid}-${Math.trunc(performance.now())}`)
    const gitignore = join(scratch, '.gitignore')

    beforeEach(() => {
      rmSync(scratch, { recursive: true, force: true })
      mkdirSync(join(scratch, 'storage/framework/defaults/ai'), { recursive: true })
      writeFileSync(join(scratch, 'storage/framework/defaults/ai/AGENTS.md'), '# AGENTS template\n')
    })

    afterEach(() => {
      rmSync(scratch, { recursive: true, force: true })
    })

    // What `buddy upgrade` runs for every app: `setup:ai codex --force`.
    function refresh(provider: 'codex' | 'antigravity' | 'gemini' | 'claude' = 'codex'): ReturnType<typeof setupAiProvider> {
      const previousCwd = process.cwd()
      try {
        process.chdir(scratch)
        return setupAiProvider(provider, { force: true })
      }
      finally {
        process.chdir(previousCwd)
      }
    }

    it('ignores the directory it just wrote, and says so', () => {
      writeFileSync(gitignore, older)

      const result = refresh()

      expect(existsSync(join(scratch, '.agents/skills'))).toBeTrue()
      expect(readFileSync(gitignore, 'utf8')).toBe(ignoreGeneratedPath(older, '.agents/skills')!)
      expect(result.created).toContain('.gitignore (now ignores .agents/skills)')
    })

    it('does not add it again on the next upgrade', () => {
      writeFileSync(gitignore, older)
      refresh()
      const afterFirst = readFileSync(gitignore, 'utf8')

      const second = refresh('gemini')

      expect(readFileSync(gitignore, 'utf8')).toBe(afterFirst)
      expect(second.created.filter(entry => entry.startsWith('.gitignore'))).toEqual([])
    })

    it('does not rewrite a .gitignore that already has it', () => {
      const current = '/node_modules\n/.agents/skills\n/.claude\n'
      writeFileSync(gitignore, current)
      const written = lstatSync(gitignore).mtimeMs

      const result = refresh('antigravity')

      expect(readFileSync(gitignore, 'utf8')).toBe(current)
      expect(lstatSync(gitignore).mtimeMs).toBe(written)
      expect(result.created.filter(entry => entry.startsWith('.gitignore'))).toEqual([])
    })

    it('does not give a project a .gitignore it never had', () => {
      refresh()

      expect(existsSync(join(scratch, '.agents/skills'))).toBeTrue()
      expect(existsSync(gitignore)).toBeFalse()
    })

    it('leaves .gitignore alone for an agent that does not use .agents/skills', () => {
      mkdirSync(join(scratch, 'storage/framework/defaults/ai/claude'), { recursive: true })
      writeFileSync(join(scratch, 'storage/framework/defaults/ai/claude/launch.json'), '{}\n')
      writeFileSync(gitignore, older)

      refresh('claude')

      expect(readFileSync(gitignore, 'utf8')).toBe(older)
    })
  })
})
