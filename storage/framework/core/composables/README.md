# Stacks Composables

Reactive helpers for browser state: storage, dark mode, network, timers, events, queries and forms, built on stx signals.

Part of [Stacks](https://stacksjs.com). Every Stacks app already has it; to use it on its own:

```bash
bun add @stacksjs/composables
```

## Usage

```ts
import { useLocalStorage, useOnline, useToggle } from '@stacksjs/composables'

const [open, toggle] = useToggle(false)
toggle()
open.value // true

const theme = useLocalStorage('theme', 'light')
const online = useOnline()
```

Many of these names need no import in an stx template. Those are signals you
call, `online()`, and not all take the same arguments, so check the guide before
you move code between a template and a module.

## Learn more

- [Guide](https://stacksjs.com/docs/skills/frontend/composables)
- [Releases](https://github.com/stacksjs/stacks/releases)

## License

The MIT License. See [LICENSE](https://github.com/stacksjs/stacks/blob/main/LICENSE.md).
