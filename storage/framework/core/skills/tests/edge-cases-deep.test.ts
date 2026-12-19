import { afterEach, describe, expect, test } from 'bun:test'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { getSkill, listSkills, loadSkillMetadata, packageSkillPaths, resolveSkillPath, validateSkill } from '../src/index'

const tempDirs: string[] = []

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stacks-skills-deep-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('@stacksjs/skills deep edge cases', () => {
  test('ignores entries where SKILL.md is a directory instead of crashing with EISDIR', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'fake-skill/SKILL.md'), { recursive: true })

    expect(listSkills([root])).toEqual([])
    expect(resolveSkillPath('fake-skill', [root])).toBeNull()
    expect(getSkill('fake-skill', [root])).toBeNull()
    expect(validateSkill('fake-skill', [root]).valid).toBe(false)
  })

  test('strips UTF-8 BOM and parses empty frontmatter without losing body', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'bom-skill'), { recursive: true })
    writeFileSync(
      join(root, 'bom-skill/SKILL.md'),
      '\uFEFF---\nname: bom-skill\ndescription: Handles UTF-8 BOM\n---\n# Body\n',
    )

    mkdirSync(join(root, 'empty-fm'), { recursive: true })
    writeFileSync(join(root, 'empty-fm/SKILL.md'), '---\n---\nJust instructions\n')

    const bom = getSkill('bom-skill', [root])
    expect(bom?.metadata.name).toBe('bom-skill')
    expect(bom?.instructions).toBe('# Body\n')
    expect(validateSkill('bom-skill', [root])).toEqual({ valid: true, errors: [] })

    const emptyFm = getSkill('empty-fm', [root])
    expect(emptyFm?.instructions).toBe('Just instructions\n')
    const emptyVal = validateSkill('empty-fm', [root])
    expect(emptyVal.valid).toBe(false)
    expect(emptyVal.errors).toContain('Missing required field: name')
    expect(emptyVal.errors).toContain('Missing required field: description')
  })

  test('rejects non-string YAML frontmatter fields (number, boolean, array, object) and scalar frontmatter', () => {
    const root = makeTempDir()
    mkdirSync(join(root, '123'), { recursive: true })
    writeFileSync(join(root, '123/SKILL.md'), '---\nname: 123\ndescription: true\n---\nBody\n')

    const numericVal = validateSkill('123', [root])
    expect(numericVal.valid).toBe(false)
    expect(numericVal.errors).toContain('Missing required field: name')
    expect(numericVal.errors).toContain('Missing required field: description')

    mkdirSync(join(root, 'array-desc'), { recursive: true })
    writeFileSync(join(root, 'array-desc/SKILL.md'), '---\nname: array-desc\ndescription:\n  - one\n  - two\n---\nBody\n')
    const arrVal = validateSkill('array-desc', [root])
    expect(arrVal.valid).toBe(false)
    expect(arrVal.errors).toContain('Missing required field: description')

    mkdirSync(join(root, 'scalar-fm'), { recursive: true })
    writeFileSync(join(root, 'scalar-fm/SKILL.md'), '---\njust a scalar string\n---\nBody\n')
    const scalarVal = validateSkill('scalar-fm', [root])
    expect(scalarVal.valid).toBe(false)
    expect(scalarVal.errors.some(e => e.includes('Invalid YAML frontmatter'))).toBe(true)
  })

  test('prevents prototype pollution in fallback frontmatter parser when YAML is malformed', () => {
    const root = makeTempDir()
    mkdirSync(join(root, 'bad-yaml'), { recursive: true })
    writeFileSync(
      join(root, 'bad-yaml/SKILL.md'),
      '---\nname: bad-yaml\ndescription: [unclosed\n__proto__: polluted\nconstructor: evil\n---\nBody\n',
    )

    const meta = loadSkillMetadata('bad-yaml', [root])
    expect(meta).not.toBeNull()
    expect(({} as Record<string, unknown>).polluted).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(meta, '__proto__')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(meta, 'constructor')).toBe(false)

    const val = validateSkill('bad-yaml', [root])
    expect(val.valid).toBe(false)
    expect(val.errors.some(e => e.includes('Invalid YAML frontmatter'))).toBe(true)
  })

  test('validates name length, character rules, mismatch, and description length boundaries', () => {
    const root = makeTempDir()
    const longName = 'a'.repeat(65)
    mkdirSync(join(root, longName), { recursive: true })
    writeFileSync(join(root, longName, 'SKILL.md'), `---\nname: ${longName}\ndescription: ${'x'.repeat(1025)}\n---\n`)
    const longVal = validateSkill(longName, [root])
    expect(longVal.valid).toBe(false)
    expect(longVal.errors).toContain('Name must be 1-64 characters')
    expect(longVal.errors).toContain('Description must be 1-1024 characters')

    mkdirSync(join(root, 'dir-a'), { recursive: true })
    writeFileSync(join(root, 'dir-a/SKILL.md'), '---\nname: Bad_Name-\ndescription: Ok\n---\n')
    const badVal = validateSkill('dir-a', [root])
    expect(badVal.valid).toBe(false)
    expect(badVal.errors).toContain('Name must be lowercase letters, numbers, and hyphens only')
    expect(badVal.errors).toContain('Name "Bad_Name-" must match directory name "dir-a"')
  })

  test('project source shadows later sources and lists scripts/references/assets safely', () => {
    const root = makeTempDir()
    const first = join(root, 'first')
    const second = join(root, 'second')
    mkdirSync(join(first, 'shared/scripts'), { recursive: true })
    mkdirSync(join(second, 'shared'), { recursive: true })
    writeFileSync(join(first, 'shared/SKILL.md'), '---\nname: shared\ndescription: From first\n---\nFirst body\n')
    writeFileSync(join(first, 'shared/scripts/run.sh'), '#!/bin/sh\n')
    // Non-directory "references" file should return [] rather than throw ENOTDIR
    writeFileSync(join(first, 'shared/references'), 'not a directory')
    writeFileSync(join(second, 'shared/SKILL.md'), '---\nname: shared\ndescription: From second\n---\nSecond body\n')

    expect(listSkills([first, second])).toEqual(['shared'])
    const skill = getSkill('shared', [first, second])
    expect(skill?.metadata.description).toBe('From first')
    expect(skill?.scripts).toEqual(['run.sh'])
    expect(skill?.references).toEqual([])
    expect(skill?.assets).toEqual([])
  })
})

test('listing skips a source that is a file and continues to fallback skills', () => {
  const root = makeTempDir()
  const file = join(root, 'invalid')
  writeFileSync(file, 'not a directory')
  mkdirSync(join(root, 'working'))
  writeFileSync(join(root, 'working/SKILL.md'), 'fixture')
  expect(listSkills([file, root])).toEqual(['working'])
})

test('package aliases within a workspace share one skill tree', () => {
  const root = makeTempDir()
  const core = join(root, 'storage/framework/core')
  const skills = join(core, 'alpha/skills')
  mkdirSync(skills, { recursive: true })
  symlinkSync(join(core, 'alpha'), join(core, 'beta'), 'junction')
  expect(packageSkillPaths(root)).toEqual([skills])
})
