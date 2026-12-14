---
name: stacks-skills
description: Use for discovering, validating, overriding, or distributing agent skills. Covers @stacksjs/skills, app/Skills/, and buddy setup:ai.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# Native skill discovery

```ts
import { getSkill, listSkills, loadSkillMetadata, resolveSkillPath, validateSkill } from '@stacksjs/skills'

const names = listSkills()
const skill = getSkill('stacks-orm')
const check = validateSkill('stacks-orm') // { valid, errors }
```

`listSkills` returns sorted unique names. `resolveSkillPath` and `getSkill` resolve
`app/Skills` before `storage/framework/defaults/ai/skills`. A same-name app skill
shadows the framework definition; it is not a second copy in the result.

`getSkill` returns metadata, instructions, source path and supporting directory
entries. `validateSkill` checks name/description requirements, name spelling,
lengths and folder-name agreement. It is not a full YAML parser or a semantic
proof that every referenced API exists. Use `loadSkillMetadata` for discovery
without inventing a separate registry of names.

`buddy setup:ai` materializes the merged set for the selected agent, using
per-skill symlinks or copies. Preserve shared references inside skill directories
so copy mode still works. Do not overwrite authored `AGENTS.md` or a real `CLAUDE.md`
merely to refresh generated files. Future app installs receive bundled skills
through `@stacksjs/defaults` and managed scaffold sync.

## Gotchas

- `resolveSkillPath` rejects path traversal (`../`), absolute paths, path separators, and null bytes; always pass bare skill directory names.
- Every bundled skill must also ship a valid `agents/openai.yaml` with `allow_implicit_invocation: false` whenever `disable-model-invocation: true` is set, stay <= 500 lines, and contain zero em-dashes or en-dashes.
- Every bundled skill needs a matching `docs/skills/<section>/<slug>.md` page and sidebar entry (`skills-docs-contract.test.ts`).
- Read `stacks-writing-for-agents` before authoring instructions, and run `buddy docs:native-skills --check` after adding a core package.

Source: `core/skills/src/skills.ts` and `core/buddy/src/commands/setup-ai.ts`.
Evidence: `skills.test.ts`, `setup-ai.test.ts` and the docs/distribution contracts.
