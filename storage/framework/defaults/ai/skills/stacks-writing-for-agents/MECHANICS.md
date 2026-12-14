# Skill mechanics in Stacks

The skill-specific branch of [SKILL.md](SKILL.md): what changes when the
document is a `SKILL.md`. Everything else about writing it is the universal
reference next door.

## Where a skill lives

`@stacksjs/skills` resolves a skill name in strict precedence order (first hit
wins, zero duplicates):

1. `app/Skills/<name>/SKILL.md` - the project's own skills and overrides
2. `storage/framework/core/<pkg>/skills/<name>/SKILL.md` - core package skills in workspace / vendored checkouts
3. `node_modules/@stacksjs/<pkg>/skills/<name>/SKILL.md` - installed `@stacksjs/*` package skills
4. `storage/framework/defaults/ai/skills/<name>/SKILL.md` - framework skills (workflows, craft, marketing, design) plus fallback copies mirrored into `@stacksjs/defaults` at build time for optional packages not in `node_modules`

First hit wins, which is the same app-overrides-defaults model as
`app/Actions/` and `app/Models/`. To shadow any skill, create a directory with
**the same name** under `app/Skills/`. To add a new one, pick a name no bundled
or package skill uses.

In the Stacks framework repository, each publishable core package owns its own
skill under `storage/framework/core/<pkg>/skills/<name>/` and ships `"skills"`
in its `package.json` `files` array. Never commit a duplicate copy in
`storage/framework/defaults/ai/skills/`.

`buddy setup:ai <agent>` materializes the deduplicated merged set into whatever
directory the agent reads (`.claude/skills` for Claude Code; `.agents/skills`
for OpenAI Codex, Antigravity, and Gemini CLI), symlinking by default so an
upgrade keeps them in sync, or copying with `--copy` when you want to edit them
per project. The generated directories are gitignored. Only `AGENTS.md` is
committed, because which agent you use is a personal choice.

Nothing writes into `storage/framework/defaults/ai/skills` or package `skills/`
directories in an app. A project skill goes in `app/Skills/`. Edit framework or
core package skills only when working on the framework itself.

## Frontmatter

```yaml
---
name: stacks-cache
description: Use when implementing caching in Stacks - memory cache, Redis cache, cache-aside (getOrSet), TTL management, or cache stats. Covers @stacksjs/cache and config/cache.ts.
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---
```

`validateSkill()` in `@stacksjs/skills` enforces four rules, and
`storage/framework/core/skills/tests/skills.test.ts` runs it over every bundled
skill, so a broken one fails the suite:

- `name` is required, 1 to 64 characters, lowercase letters, numbers and hyphens
  only.
- `name` must equal the directory name.
- `description` is required and at most 1024 characters.

Two more rules the validator does not catch but the parsers do:

- **Keep `: ` out of unquoted descriptions.** Strict YAML parsers (used by
  Codex, Claude Code, Antigravity, and `validateSkill()`) reject a bare `: `
  inside an unquoted YAML scalar. Use a hyphen or a comma, or quote the value.
- **Keep descriptions within the prompt budget.** Claude Code, Codex, and
  Antigravity inject every model-invoked skill's `name` and `description` on
  every turn and cap or truncate listings past their metadata budget (~1-2% of
  context, ~16,000 chars). Keep each model-invoked description concise (target
  110-165 chars, hard cap 220 chars) so the full model-invoked pack stays under
  16,000 chars.
- **Keep `SKILL.md` under 500 lines.** Push large catalogs, method tables, and
  optional deep guides into `references/*.md` (with a top Table of Contents)
  linked from `SKILL.md` so Tier-3 disclosure loads them on demand.
- **Scope `allowed-tools` and add `argument-hint`.** Non-code skills (brainstorming,
  grilling, review plans, image-only specs) declare read-only `allowed-tools`,
  and slash-invoked workflows carry `argument-hint` for autocomplete clarity.
- **Keep the em-dash out of everything.** The project-wide rule in `AGENTS.md`
  applies to skills as much as to UI copy.

Optional fields `SkillMetadata` understands, beyond the five above:
`disable-model-invocation`, `user-invocable`, `argument-hint`, `context: fork`,
`agent`, `model`, `effort`, and a free-form `metadata` map.

## Cross-agent invocation parity (Claude, Codex, Antigravity)

- **Claude Code** reads `.claude/skills/<name>/SKILL.md` and honors
  `disable-model-invocation: true` in frontmatter.
- **OpenAI Codex** reads `.agents/skills/<name>/SKILL.md`, ignores
  `disable-model-invocation`, and reads `agents/openai.yaml` beside `SKILL.md`
  for `policy: allow_implicit_invocation: false`. Every user-invoked bundled
  skill ships both so Codex and Claude enforce the same manual-only policy.
- **Antigravity** and **Gemini CLI** read `.agents/skills/<name>/SKILL.md` and
  load names and descriptions via progressive disclosure.

## Supporting files

`getSkill()` reports three well-known subdirectories beside `SKILL.md`:

- `scripts/` - runnable helpers the skill invokes (`stacks-browse` and
  `stacks-wizard` both ship one)
- `references/` - disclosed reference the body points at
- `assets/` - templates, images, fixtures

A sibling `.md` file with no directory works too, and is the lightest form of
progressive disclosure: `stacks-technical-diagrams` keeps 36 of them.

## Invocation

Two choices, trading the two loads:

- A **model-invoked** skill keeps its `description`, so the agent can fire it on
  its own and other skills can reach it. The description is the skill's top-level
  context pointer, forced to stay loaded at all times: permanent context load in
  exchange for discoverability. A model-invoked skill whose content is all
  reference is also the one home for shared reference, because another skill can
  invoke it. Mechanics: omit `disable-model-invocation` and write a model-facing
  description carrying the trigger branches. This is the default for the bundled
  set, and the right choice for every subsystem reference.
- A **user-invoked** skill strips the description from the agent's reach: only
  the human typing its name can invoke it, and no other skill can. Zero context
  load, but it spends cognitive load, because you are the index that must
  remember it exists. Mechanics: set `disable-model-invocation: true`, and the
  `description` becomes human-facing, a one-line summary with the trigger list
  stripped. `stacks-flow` and `stacks-handoff` are the two bundled examples.

Pick model-invocation only when the agent must reach the skill on its own, or
another skill must. If it only ever fires by hand, make it user-invoked and pay
no context load.

Shared reference that two user-invoked skills both need can live in neither:
with no descriptions, neither can fire the other. Push it to a plain file
outside the skill system, or to a model-invoked reference skill both can reach.

## Splitting by invocation

The invocation cut, as opposed to the sequence cut in [SKILL.md](SKILL.md):
split off a model-invoked skill when you have a distinct leading word that
should trigger it on its own (a trigger word you actually type), or when another
skill must reach it. `stacks-grilling` exists as its own skill for exactly that
reason: `stacks-office-hours`, `stacks-plan-review` and `stacks-redesign` all
call it. You pay context load for the new always-loaded description, so that
independent reach has to be worth it.

## Router skills

When user-invoked skills multiply past what you can remember, that piled-up
cognitive load is cured by a **router skill**: one user-invoked skill that names
the others and when to reach for each, so the human has one skill to remember
instead of many. `stacks-flow` is it. A router can only hint, never fire:
user-invoked skills have no description, so nothing but the human can reach them.

## Registering a project skill

Nothing to register. `listSkills()` reads the directories, so a new
`app/Skills/<name>/SKILL.md` is live the moment it exists. Re-run
`buddy setup:ai <agent>` to link it into your agent's directory, and add a row to
the feature-to-skill table in `AGENTS.md` so a human can find it too.
