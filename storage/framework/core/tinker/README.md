# Stacks Tinker

A TypeScript prompt with your app already loaded: models, config, jobs and the framework's helpers.

Part of [Stacks](https://stacksjs.com). Every Stacks app already has it; to use it on its own:

```bash
bun add @stacksjs/tinker
```

## Usage

```bash
buddy tinker
```

```ts
import { createTinkerSession } from '@stacksjs/tinker'

const session = await createTinkerSession({ boot: true })
await session.evaluate('const count = User.count()')
const run = await session.evaluate('count')
session.dispose()

console.log(run.ok ? run.value : 'it failed')
```

Until `dispose()` the session captures everything printed, so print after it.

Pass `{ sandbox: true }` to undo everything a snippet writes to the database, or
`{ readOnly: true }` to refuse writes.

## Learn more

- [Guide](https://stacksjs.com/docs/skills/toolchain/tinker)
- [Releases](https://github.com/stacksjs/stacks/releases)

## License

The MIT License. See [LICENSE](https://github.com/stacksjs/stacks/blob/main/LICENSE.md).
