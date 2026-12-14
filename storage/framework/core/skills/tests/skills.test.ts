import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

describe('skills module exports', () => {
  test('listSkills is exported and is a function', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.listSkills).toBe('function')
  })

  test('getSkill is exported and is a function', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.getSkill).toBe('function')
  })

  test('validateSkill is exported and is a function', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.validateSkill).toBe('function')
  })

  test('loadSkillMetadata is exported and is a function', async () => {
    const mod = await import('../src/index')
    expect(typeof mod.loadSkillMetadata).toBe('function')
  })
})

describe('listSkills', () => {
  test('returns an array', async () => {
    const { listSkills } = await import('../src/index')
    const result = listSkills()
    expect(Array.isArray(result)).toBe(true)
  })

  test('returns the skills bundled with the framework', async () => {
    const { listSkills } = await import('../src/index')
    const skills = listSkills()

    expect(skills.length).toBeGreaterThan(0)
    expect(skills.every(name => typeof name === 'string')).toBe(true)
    expect(skills).toContain('stacks-orm')
    expect(skills).toContain('stacks-humanizer')
    expect(skills).toContain('stacks-unslop')
  })

  test('returns names sorted and free of duplicates', async () => {
    const { listSkills } = await import('../src/index')
    const skills = listSkills()

    expect(skills).toEqual([...skills].sort())
    expect(new Set(skills).size).toBe(skills.length)
  })
})

describe('skill sources', () => {
  test('bundled skills ship from storage/framework/defaults/ai/skills', async () => {
    const { bundledSkillsPath } = await import('../src/index')
    expect(bundledSkillsPath()).toEndWith('/storage/framework/defaults/ai/skills')
  })

  test('project skills are read from app/Skills', async () => {
    const { projectSkillsPath } = await import('../src/index')
    expect(projectSkillsPath()).toEndWith('/app/Skills')
  })

  test('resolveSkillPath points at the owning package for a core package skill and defaults for a framework skill', async () => {
    const { bundledSkillsPath, resolveSkillPath } = await import('../src/index')
    expect(resolveSkillPath('stacks-orm')).toEndWith('/storage/framework/core/orm/skills/stacks-orm')
    expect(resolveSkillPath('stacks-native')).toBe(`${bundledSkillsPath()}/stacks-native`)
  })

  test('resolveSkillPath returns null for an unknown skill', async () => {
    const { resolveSkillPath } = await import('../src/index')
    expect(resolveSkillPath('definitely-not-a-skill')).toBeNull()
  })
})

describe('getSkill', () => {
  test('returns null for nonexistent skill', async () => {
    const { getSkill } = await import('../src/index')
    const result = getSkill('nonexistent-skill-that-does-not-exist')
    expect(result).toBeNull()
  })

  test('returns skill object for existing skill', async () => {
    const { listSkills, getSkill } = await import('../src/index')
    const skills = listSkills()
    if (skills.length > 0) {
      const skill = getSkill(skills[0]!)
      expect(skill).not.toBeNull()
      expect(skill!.metadata).toBeDefined()
      expect(skill!.instructions).toBeDefined()
      expect(skill!.path).toBeDefined()
      expect(typeof skill!.path).toBe('string')
    }
  })
})

describe('validateSkill', () => {
  test('returns errors for nonexistent skill', async () => {
    const { validateSkill } = await import('../src/index')
    const result = validateSkill('nonexistent-skill-xyz')
    expect(result.valid).toBe(false)
    expect(result.errors.length).toBeGreaterThan(0)
    expect(result.errors[0]).toContain('not found')
  })

  test('returns valid:boolean and errors:string[]', async () => {
    const { validateSkill } = await import('../src/index')
    const result = validateSkill('test')
    expect(typeof result.valid).toBe('boolean')
    expect(Array.isArray(result.errors)).toBe(true)
  })

  test('every bundled skill passes validation', async () => {
    const { listSkills, skillSources, validateSkill } = await import('../src/index')
    const sources = skillSources()
    const failures = listSkills(sources)
      .map(name => ({ name, ...validateSkill(name, sources) }))
      .filter(result => !result.valid)

    expect(failures.map(f => `${f.name}: ${f.errors.join('; ')}`)).toEqual([])
  })

  test('every bundled skill markdown file stays free of em-dashes and en-dashes', async () => {
    const { listSkills, resolveSkillPath, skillSources } = await import('../src/index')
    const sources = skillSources()
    const offenders: string[] = []

    const walk = (dir: string, skillName: string, base: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) {
          walk(full, skillName, base)
        }
        else if (entry.endsWith('.md') && entry !== 'NOTICE.md' && entry !== 'THIRD_PARTY_NOTICES.md') {
          if (/[\u2014\u2013]/.test(readFileSync(full, 'utf8')))
            offenders.push(`${skillName}/${full.slice(base.length + 1)}`)
        }
      }
    }

    for (const name of listSkills(sources)) {
      const dir = resolveSkillPath(name, sources)
      if (dir)
        walk(dir, name, dir)
    }

    expect(offenders).toEqual([])
  })

  test('every bundled skill ships valid Codex agents/openai.yaml with invocation parity', async () => {
    const { listSkills, resolveSkillPath, skillSources } = await import('../src/index')
    const sources = skillSources()
    const missing: string[] = []

    for (const name of listSkills(sources)) {
      const dir = resolveSkillPath(name, sources)
      if (!dir) {
        missing.push(`${name}: unresolved skill directory`)
        continue
      }
      const content = readFileSync(join(dir, 'SKILL.md'), 'utf8')
      const fm = content.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? ''
      const userOnly = /^disable-model-invocation:\s*true\s*$/m.test(fm)

      const openaiPath = join(dir, 'agents/openai.yaml')
      if (!existsSync(openaiPath)) {
        missing.push(`${name}: missing agents/openai.yaml`)
        continue
      }
      const yaml = readFileSync(openaiPath, 'utf8')
      let parsedYaml: { interface?: { display_name?: string, short_description?: string }, policy?: { allow_implicit_invocation?: boolean } }
      try {
        parsedYaml = Bun.YAML.parse(yaml) as typeof parsedYaml
      }
      catch (err) {
        missing.push(`${name}: invalid agents/openai.yaml (${err instanceof Error ? err.message : String(err)})`)
        continue
      }
      if (userOnly && parsedYaml?.policy?.allow_implicit_invocation !== false)
        missing.push(`${name}: agents/openai.yaml must set allow_implicit_invocation: false`)
      const displayName = parsedYaml?.interface?.display_name ?? ''
      const shortDesc = parsedYaml?.interface?.short_description ?? ''
      if (!displayName.trim())
        missing.push(`${name}: agents/openai.yaml missing interface.display_name`)
      if (!shortDesc.trim() || shortDesc.length > 120 || shortDesc.endsWith('...') || /^[a-z]/.test(shortDesc))
        missing.push(`${name}: agents/openai.yaml short_description must be capitalized, <= 120 chars, and not truncated`)
    }

    expect(missing).toEqual([])
  })

  test('every bundled SKILL.md declares license, compatibility, and allowed-tools', async () => {
    const { listSkills, resolveSkillPath, skillSources } = await import('../src/index')
    const sources = skillSources()
    const missing: string[] = []

    for (const name of listSkills(sources)) {
      const dir = resolveSkillPath(name, sources)
      if (!dir)
        continue
      const content = readFileSync(join(dir, 'SKILL.md'), 'utf8')
      const fm = content.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? ''
      for (const field of ['license', 'compatibility', 'allowed-tools']) {
        if (!new RegExp(`^${field}:\\s*\\S`, 'm').test(fm))
          missing.push(`${name}: missing ${field}`)
      }
    }

    expect(missing).toEqual([])
  })

  test('every bundled SKILL.md stays within the 500-line progressive disclosure ceiling', async () => {
    const { listSkills, resolveSkillPath, skillSources } = await import('../src/index')
    const sources = skillSources()
    const oversized = listSkills(sources)
      .map((name) => {
        const dir = resolveSkillPath(name, sources)
        return { name, lines: dir ? readFileSync(join(dir, 'SKILL.md'), 'utf8').split('\n').length : 0 }
      })
      .filter(entry => entry.lines > 500)

    expect(oversized).toEqual([])
  })

  test('model-invoked skill descriptions stay within cross-agent prompt budget', async () => {
    const { listSkills, loadSkillMetadata, resolveSkillPath, skillSources } = await import('../src/index')
    const sources = skillSources()
    const oversized: string[] = []
    let totalDescChars = 0

    for (const name of listSkills(sources)) {
      const dir = resolveSkillPath(name, sources)
      if (!dir)
        continue
      const content = readFileSync(join(dir, 'SKILL.md'), 'utf8')
      const fm = content.match(/^---\n([\s\S]*?)\n---\n/)?.[1] ?? ''
      if (/^disable-model-invocation:\s*true\s*$/m.test(fm))
        continue

      const meta = loadSkillMetadata(name, sources)
      const desc = meta?.description ?? ''
      totalDescChars += desc.length
      if (desc.length > 220)
        oversized.push(`${name}: ${desc.length} chars (max 220)`)
    }

    expect(oversized).toEqual([])
    expect(totalDescChars).toBeLessThanOrEqual(16_000)
  })

  test('local relative markdown links across all bundled skill files resolve', async () => {
    const { listSkills, resolveSkillPath, skillSources } = await import('../src/index')
    const sources = skillSources()
    const broken: string[] = []

    const walk = (dir: string, skillName: string, base: string): void => {
      for (const entry of readdirSync(dir)) {
        const full = join(dir, entry)
        if (statSync(full).isDirectory()) {
          walk(full, skillName, base)
        }
        else if (entry.endsWith('.md')) {
          const stripped = readFileSync(full, 'utf8')
            .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[^\n]*$/gm, '')
            .replace(/`[^`\n]+`/g, '')

          for (const [, target] of stripped.matchAll(/\]\(([^)]+)\)/g)) {
            if (!target || /^(https?:|mailto:|#|data:|\/)|[<>$]/.test(target))
              continue
            const clean = target.split('#')[0]?.split(' ')[0] ?? ''
            if (!clean)
              continue
            if (!existsSync(resolve(dirname(full), clean)))
              broken.push(`${skillName}/${full.slice(base.length + 1)} -> ${target}`)
          }
        }
      }
    }

    for (const name of listSkills(sources)) {
      const dir = resolveSkillPath(name, sources)
      if (dir)
        walk(dir, name, dir)
    }

    expect(broken).toEqual([])
  })

  test('every publishable core package ships its own skill in release files with zero git duplication', async () => {
    const { bundledSkillsPath } = await import('../src/index')
    const defaultsDir = bundledSkillsPath()
    const coreDir = resolve(defaultsDir, '../../../core')
    const defaultSkillNames = new Set(
      readdirSync(defaultsDir).filter(entry => existsSync(join(defaultsDir, entry, 'SKILL.md'))),
    )

    const missing: string[] = []
    const duplicates: string[] = []

    for (const slug of readdirSync(coreDir).sort()) {
      const manifestPath = join(coreDir, slug, 'package.json')
      if (!existsSync(manifestPath))
        continue

      const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        name?: string
        private?: boolean
        files?: string[]
      }
      if (manifest.private || slug === 'defaults')
        continue

      const pkgSkillsDir = join(coreDir, slug, 'skills')
      const skillEntries = existsSync(pkgSkillsDir)
        ? readdirSync(pkgSkillsDir).filter(entry => existsSync(join(pkgSkillsDir, entry, 'SKILL.md')))
        : []

      if (skillEntries.length === 0)
        missing.push(`${manifest.name ?? slug}: missing skills/<name>/SKILL.md`)

      if (!Array.isArray(manifest.files) || !manifest.files.includes('skills'))
        missing.push(`${manifest.name ?? slug}: package.json files must include "skills"`)

      for (const skill of skillEntries) {
        if (!existsSync(join(pkgSkillsDir, skill, 'agents/openai.yaml')))
          missing.push(`${manifest.name ?? slug}: missing skills/${skill}/agents/openai.yaml`)
        if (defaultSkillNames.has(skill))
          duplicates.push(`${skill} exists in both core/${slug}/skills and defaults/ai/skills`)
      }
    }

    expect(missing).toEqual([])
    expect(duplicates).toEqual([])
  })
})

describe('loadSkillMetadata', () => {
  test('returns null for nonexistent skill', async () => {
    const { loadSkillMetadata } = await import('../src/index')
    const result = loadSkillMetadata('nonexistent-skill-xyz')
    expect(result).toBeNull()
  })
})

describe('skills types', () => {
  test('Skill type can be referenced from module', async () => {
    const mod = await import('../src/index')
    // The module exports type-only things like Skill, SkillMetadata, SkillManifest
    // Verify the module is importable (types are compile-time only)
    expect(mod).toBeDefined()
  })
})

describe('security, CRLF frontmatter, and broken symlink handling', () => {
  test('prevents path traversal, absolute paths, and null bytes in resolveSkillPath and getSkill', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { getSkill, resolveSkillPath, validateSkill } = await import('../src/index')

    const root = mkdtempSync(join(tmpdir(), 'stacks-skills-sec-'))
    const sourceDir = join(root, 'skills')
    const outsideSkill = join(root, 'outside-skill')
    mkdirSync(sourceDir, { recursive: true })
    mkdirSync(outsideSkill, { recursive: true })
    writeFileSync(join(outsideSkill, 'SKILL.md'), '---\nname: outside-skill\ndescription: Outside\n---\nSecret\n')

    try {
      expect(resolveSkillPath('../outside-skill', [sourceDir])).toBeNull()
      expect(resolveSkillPath('../../outside-skill', [sourceDir])).toBeNull()
      expect(resolveSkillPath(outsideSkill, [sourceDir])).toBeNull()
      expect(resolveSkillPath('valid\0name', [sourceDir])).toBeNull()
      expect(resolveSkillPath('.', [sourceDir])).toBeNull()
      expect(resolveSkillPath('..', [sourceDir])).toBeNull()
      expect(resolveSkillPath('sub/nested', [sourceDir])).toBeNull()
      expect(resolveSkillPath('..\\outside-skill', [sourceDir])).toBeNull()
      expect(getSkill('../outside-skill', [sourceDir])).toBeNull()
      expect(validateSkill('../outside-skill', [sourceDir]).valid).toBe(false)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('normalizes CRLF line endings before parsing frontmatter', async () => {
    const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { getSkill, loadSkillMetadata, validateSkill } = await import('../src/index')

    const root = mkdtempSync(join(tmpdir(), 'stacks-skills-crlf-'))
    const skillDir = join(root, 'crlf-skill')
    mkdirSync(skillDir, { recursive: true })
    writeFileSync(
      join(skillDir, 'SKILL.md'),
      '---\r\nname: crlf-skill\r\ndescription: Skill with Windows CRLF frontmatter\r\n---\r\n# Instructions\r\nLine two\r\n',
    )

    try {
      const skill = getSkill('crlf-skill', [root])
      expect(skill).not.toBeNull()
      expect(skill!.metadata.name).toBe('crlf-skill')
      expect(skill!.metadata.description).toBe('Skill with Windows CRLF frontmatter')
      expect(skill!.instructions).toBe('# Instructions\nLine two\n')
      expect(loadSkillMetadata('crlf-skill', [root])?.name).toBe('crlf-skill')
      expect(validateSkill('crlf-skill', [root])).toEqual({ valid: true, errors: [] })
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('listSkills skips broken symlinks instead of throwing ENOENT', async () => {
    const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { listSkills } = await import('../src/index')

    const root = mkdtempSync(join(tmpdir(), 'stacks-skills-symlink-'))
    const goodSkill = join(root, 'good-skill')
    mkdirSync(goodSkill, { recursive: true })
    writeFileSync(join(goodSkill, 'SKILL.md'), '---\nname: good-skill\ndescription: Valid\n---\nBody\n')
    symlinkSync(join(root, 'does-not-exist-target'), join(root, 'broken-skill'))

    try {
      const skills = listSkills([root])
      expect(skills).toEqual(['good-skill'])
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })

  test('resolves app > workspace core > node_modules/@stacksjs/* > defaults with zero duplicates', async () => {
    const { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } = await import('node:fs')
    const { tmpdir } = await import('node:os')
    const { getSkill, listSkills, packageSkillPaths, resolveSkillPath, skillSources } = await import('../src/index')

    const root = mkdtempSync(join(tmpdir(), 'stacks-skills-precedence-'))
    const writeSkill = (rel: string, name: string, sourceLabel: string): void => {
      const dir = join(root, rel, name)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: From ${sourceLabel}\n---\n# ${sourceLabel}\n`)
    }

    try {
      // Fallback-only skill (package not installed in node_modules)
      writeSkill('storage/framework/defaults/ai/skills', 'stacks-commerce', 'defaults-fallback')
      // Installed package skill + defaults fallback (installed package must win)
      writeSkill('storage/framework/defaults/ai/skills', 'stacks-orm', 'defaults-fallback')
      writeSkill('node_modules/@stacksjs/orm/skills', 'stacks-orm', 'node-modules-package')
      // Workspace core skill + workspace symlink in node_modules (core wins, symlink deduplicated)
      writeSkill('storage/framework/core/queue/skills', 'stacks-queue', 'workspace-core')
      mkdirSync(join(root, 'node_modules/@stacksjs'), { recursive: true })
      symlinkSync(join(root, 'storage/framework/core/queue'), join(root, 'node_modules/@stacksjs/queue'))
      // App override shadows every lower source
      writeSkill('storage/framework/defaults/ai/skills', 'stacks-cache', 'defaults-fallback')
      writeSkill('node_modules/@stacksjs/cache/skills', 'stacks-cache', 'node-modules-package')
      writeSkill('app/Skills', 'stacks-cache', 'app-override')

      const sources = skillSources(root)
      expect(listSkills(sources)).toEqual(['stacks-cache', 'stacks-commerce', 'stacks-orm', 'stacks-queue'])
      expect(getSkill('stacks-cache', sources)?.metadata.description).toBe('From app-override')
      expect(getSkill('stacks-orm', sources)?.metadata.description).toBe('From node-modules-package')
      expect(getSkill('stacks-queue', sources)?.metadata.description).toBe('From workspace-core')
      expect(getSkill('stacks-commerce', sources)?.metadata.description).toBe('From defaults-fallback')
      expect(resolveSkillPath('stacks-orm', sources)).toBe(join(root, 'node_modules/@stacksjs/orm/skills/stacks-orm'))
      expect(resolveSkillPath('stacks-queue', sources)).toBe(join(root, 'storage/framework/core/queue/skills/stacks-queue'))
      // Workspace symlink for queue must be deduplicated out of packageSkillPaths
      expect(packageSkillPaths(root).filter(dir => dir.includes('queue'))).toHaveLength(1)
    }
    finally {
      rmSync(root, { recursive: true, force: true })
    }
  })
})
