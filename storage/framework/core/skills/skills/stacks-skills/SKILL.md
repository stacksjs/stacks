---
name: stacks-skills
description: Use for discovering, validating, overriding, or distributing agent skills. Covers @stacksjs/skills, app/Skills/, and buddy setup:ai.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native skill discovery

```ts
import { getSkill, listSkills, loadSkillMetadata, packageSkillPaths, resolveSkillPath, skillSources, validateSkill } from '@stacksjs/skills'

const names = listSkills()
const skill = getSkill('stacks-orm')
const check = validateSkill('stacks-orm') // { valid, errors }
```

`listSkills` returns sorted unique names. `resolveSkillPath`, `getSkill`, and
`skillSources` resolve in strict precedence order (first hit wins, zero
duplicates):

1. `app/Skills/<name>/SKILL.md` - project skills and overrides
2. `storage/framework/core/<pkg>/skills/<name>/SKILL.md` - workspace / vendored core package skills
3. `node_modules/@stacksjs/<pkg>/skills/<name>/SKILL.md` - installed `@stacksjs/*` package skills
4. `storage/framework/defaults/ai/skills/<name>/SKILL.md` - framework skills and fallback copies mirrored into `@stacksjs/defaults` for optional packages absent from `node_modules`

Every publishable core package ships its canonical `skills/` directory in its
release (`"files"` in `package.json`), while `@stacksjs/defaults`'s build
mirrors core package skills at publish time without duplicating them in git.
Standalone consumers of `@stacksjs/orm` get its skill directly from
`node_modules/@stacksjs/orm/skills/stacks-orm/SKILL.md`; full Stacks apps get
the exact installed version when present and fall back to `@stacksjs/defaults`
when an optional package is omitted.

`getSkill` returns metadata, instructions, source path and supporting directory
entries. `validateSkill` checks name/description requirements, name spelling,
lengths and folder-name agreement. It is not a full YAML parser or a semantic
proof that every referenced API exists. Use `loadSkillMetadata` for discovery
without inventing a separate registry of names.

`buddy setup:ai` materializes the deduplicated merged set for the selected
agent, using one symlink or copy per unique skill from the winning source.
Preserve shared references inside skill directories so copy mode and standalone
package installs both work. Do not overwrite authored `AGENTS.md` or a real
`CLAUDE.md` merely to refresh generated files.

## Gotchas

- `resolveSkillPath` rejects path traversal (`../`), absolute paths, path separators, and null bytes; always pass bare skill directory names.
- Never duplicate a skill directory in both `storage/framework/core/<pkg>/skills/` and `storage/framework/defaults/ai/skills/` in git; `skills.test.ts` fails on any duplicate.
- Keep cross-skill references as skill names (`stacks-routes`) rather than `../stacks-routes/SKILL.md` inside core package skills so standalone `node_modules/@stacksjs/<pkg>/skills/` installs have zero broken links.
- Every bundled skill must also ship a valid `agents/openai.yaml` with `allow_implicit_invocation: false` whenever `disable-model-invocation: true` is set, stay <= 500 lines, and contain zero em-dashes or en-dashes.
- Every bundled skill needs a matching `docs/skills/<section>/<slug>.md` page and sidebar entry (`skills-docs-contract.test.ts`).
- Read `stacks-writing-for-agents` before authoring instructions, and run `buddy docs:native-skills --check` after adding a core package.

Source: `core/skills/src/skills.ts` and `core/buddy/src/commands/setup-ai.ts`.
Evidence: `skills.test.ts`, `setup-ai.test.ts` and the docs/distribution contracts.
