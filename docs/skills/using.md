---
title: Using skills
description: "Wire the bundled skills into Claude Code, Codex, Cursor, Copilot or Gemini with buddy setup:ai, and override any of them per project."
---
# Using skills

## Wire them up

```bash
buddy setup:ai              # pick an agent interactively
buddy setup:ai claude       # or name it
```

The framework keeps its agent material in `storage/framework/defaults/ai`.
Nothing there is read at runtime. `setup:ai` materializes it into the files and
directories your agent actually looks for:

| Agent | Reads |
|---|---|
| Claude Code | `AGENTS.md`, `CLAUDE.md`, `.claude/skills`, `.claude/launch.json` |
| OpenAI Codex CLI | `AGENTS.md`, `.agents/skills` (plus `agents/openai.yaml` per skill) |
| Antigravity | `AGENTS.md`, `.agents/skills` |
| Cursor | `AGENTS.md`, `.cursor/rules` |
| GitHub Copilot | `AGENTS.md`, `.github/copilot-instructions.md` |
| Gemini CLI | `AGENTS.md`, `GEMINI.md`, `.agents/skills` |

### Symlink or copy

Skills are symlinked by default, so upgrading the framework upgrades the skills
with it. Pass `--copy` when you would rather own the files and edit them per
project:

```bash
buddy setup:ai claude --copy
```

Existing files are never clobbered. A hand-edited `CLAUDE.md` or a customized
skill directory is left alone unless you pass `--force`. Symlinks are the
exception: those are refreshed on every run, so a rename or an upgrade
re-points them. So is an `AGENTS.md` that is still word for word a version
Stacks shipped, since it would otherwise describe the framework of the day the
app was created.

### What gets committed

Only `AGENTS.md`. It is shared guidance every agent reads, so it belongs in
review. `.agents/skills/`, `.claude/`, `.codex/`, `.cursor/`, `.gemini/` and
`.github/copilot-instructions.md` are gitignored and regenerated on demand,
because which agent a developer uses is their own choice.

An app created before `.agents/skills` existed has no rule for it. `buddy
setup:ai` adds `/.agents/skills` to such a `.gitignore`, and leaves alone one
that already names the directory.

## How a skill fires

Most skills are **model-invoked**. They carry a concise `description` written
for the agent, and the agent reads it every turn and reaches for the skill when
the task matches. You do not have to name them. Descriptions stay tight so the
full pack fits cleanly inside Claude Code's, Codex's, and Antigravity's
metadata budgets without silent truncation.

User-invoked skills set `disable-model-invocation: true` in `SKILL.md` and
`allow_implicit_invocation: false` in `agents/openai.yaml` (so Codex honors the
same boundary). They spend zero always-loaded context and only fire when you
call them directly or when a router skill such as `stacks-marketing` or
`stacks-flow` points the agent at them.

Either kind can be called by name:

```
/stacks-orm
/stacks-review
/stacks-flow
```

## Override one for your project

`@stacksjs/skills` resolves a skill name in strict precedence order (first hit wins, zero duplicates):

1. `app/Skills/<name>/SKILL.md` - project skills and overrides
2. `storage/framework/core/<pkg>/skills/<name>/SKILL.md` - workspace / vendored core package skills
3. `node_modules/@stacksjs/<pkg>/skills/<name>/SKILL.md` - installed `@stacksjs/*` package skills
4. `storage/framework/defaults/ai/skills/<name>/SKILL.md` - framework skills and fallback copies mirrored into `@stacksjs/defaults` for optional packages absent from `node_modules`

First hit wins, the same app-overrides-defaults model as `app/Actions/` and
`app/Models/`. So to change what an agent reads about, say, authentication in
your project, create `app/Skills/stacks-auth/SKILL.md` and it shadows the
package and bundled copies everywhere, including in the directory `setup:ai` links.

```bash
mkdir -p app/Skills/stacks-auth
cp storage/framework/core/auth/skills/stacks-auth/SKILL.md app/Skills/stacks-auth/
# edit it, then
buddy setup:ai claude
```

Nothing writes into the bundled directory. Edit that one only when you are
working on the framework itself.

## Read them programmatically

```typescript
import { getSkill, listSkills, resolveSkillPath, validateSkill } from '@stacksjs/skills'

listSkills()                       // every skill name, sorted, project ones shadowing bundled
getSkill('stacks-orm')             // metadata, instructions, path, scripts, references, assets
resolveSkillPath('stacks-orm')     // the directory that won, or null
validateSkill('stacks-orm')        // { valid, errors } against the frontmatter rules
```

`listSkills()` reads directories, so a new `app/Skills/<name>/SKILL.md` is live
the moment it exists. There is nothing to register.

## Next

- [Flows](/skills/flows): the routes the craft skills form, from idea to shipped.
- [Writing your own](/skills/writing): frontmatter, invocation, and the rules
  that make a skill fire when it should.
