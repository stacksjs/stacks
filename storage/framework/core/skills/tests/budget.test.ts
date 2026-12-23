import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

/**
 * What skills cost an agent before it has done anything.
 *
 * Harnesses put every model-invoked description in the prompt of every
 * session, and cap the total: Claude Code stops near 30,000 characters and
 * drops the rest silently, the developer's other skills included. Sessions
 * measured in Stacks apps sat about 400 characters under that cap. An
 * entrypoint is then loaded whole each time its skill fires.
 */
const framework = resolve(import.meta.dir, '../../..')

interface Skill { name: string, description: string, invoked: boolean, text: string }

function read(directory: string): Skill[] {
  return readdirSync(directory, { withFileTypes: true }).filter(entry => entry.isDirectory() && entry.name.startsWith('stacks-')).map((entry) => {
    const text = readFileSync(join(directory, entry.name, 'SKILL.md'), 'utf8')
    const frontmatter = text.split('---')[1]!
    return {
      name: entry.name,
      description: frontmatter.match(/^description: (.*)$/m)?.[1] ?? '',
      invoked: !frontmatter.includes('disable-model-invocation: true'),
      text,
    }
  })
}

const packages = readdirSync(join(framework, 'core'), { withFileTypes: true })
  .filter(entry => entry.isDirectory() && entry.name !== 'defaults')
  .map(entry => join(framework, 'core', entry.name, 'skills'))
  .filter(directory => existsSync(directory))
const skills = [join(framework, 'defaults/ai/skills'), ...packages].flatMap(read)
const invoked = skills.filter(skill => skill.invoked)

describe('skill context budget', () => {
  test('the always-loaded listing leaves room for the developer\'s own skills', () => {
    expect(skills.length).toBeGreaterThan(200)
    // Each line of a listing is "- name: description".
    const listing = invoked.reduce((sum, skill) => sum + skill.name.length + skill.description.length + 5, 0)
    expect(listing).toBeLessThan(14_000)
  })

  test('each always-loaded description is one short pointer', () => {
    expect(invoked.filter(skill => skill.description.length === 0 || skill.description.length > 140).map(skill => skill.name)).toEqual([])
  })

  test('no description repeats the package its name already gives', () => {
    const repeats = skills.filter(skill => skill.description.includes(`Covers @stacksjs/${skill.name.slice('stacks-'.length)}.`))
    expect(repeats.map(skill => skill.name)).toEqual([])
  })

  test('an entrypoint is short enough to load whole', () => {
    // Move detail into references/, which the entrypoint says when to open.
    // The ceiling is stacks-technical-diagrams, a pinned port kept as upstream wrote it.
    const large = skills.filter(skill => Buffer.byteLength(skill.text) > 26 * 1024)
    expect(large.map(skill => `${skill.name}: ${Buffer.byteLength(skill.text)}`)).toEqual([])
  })

  test('every core package skill entrypoint stays under 12 KB', () => {
    const coreSkills = packages.flatMap(read)
    const large = coreSkills.filter(skill => Buffer.byteLength(skill.text) > 12 * 1024)
    expect(large.map(skill => `${skill.name}: ${Buffer.byteLength(skill.text)}`)).toEqual([])
  })
})
