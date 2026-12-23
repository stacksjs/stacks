# Stacks Skills

Finds, reads and checks the agent skills of a Stacks app: its own, those of its packages, and the framework's.

Part of [Stacks](https://stacksjs.com). Every Stacks app already has it; to use it on its own:

```bash
bun add @stacksjs/skills
```

## Usage

```ts
import { getSkill, listSkills, validateSkill } from '@stacksjs/skills'

listSkills() // every skill name, sorted
getSkill('stacks-orm') // its metadata, instructions and files
validateSkill('stacks-orm') // { valid, errors }
```

A skill in `app/Skills/<name>/SKILL.md` wins over a package's skill of the same
name. `buddy setup:ai` hands the merged set to your coding agent.

## Learn more

- [Guide](https://stacksjs.com/docs/skills/platform/skills)
- [Releases](https://github.com/stacksjs/stacks/releases)

## License

The MIT License. See [LICENSE](https://github.com/stacksjs/stacks/blob/main/LICENSE.md).
