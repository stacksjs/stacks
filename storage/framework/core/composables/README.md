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

## Polling a live screen

Use `usePoll` for an STX module with reactive polling state. Plain TypeScript
and native screens can import the same scheduler without loading STX.

```ts
import { createPoller } from '@stacksjs/composables/polling'

const poller = createPoller({
  intervalMs: 8000,
  async run(signal) {
    const response = await fetch('/api/status', { signal, cache: 'no-store' })
    if (!response.ok)
      return false
    const status = await response.json()
    if (!signal.aborted)
      renderStatus(status)
  },
})

poller.start()
await poller.poke()
```

`start()` schedules the first interval. `poke()` reads now or queues one refresh
behind an active read. Use `poke({ join: true })` to await the active read alone,
or `poke({ supersede: true })` after a write to abort the stale read. A failure
(returning false or throwing) doubles the wait up to `maxIntervalMs`. Jitter
spreads simultaneous requests. Hidden tabs wait until visible unless a slower
`hiddenIntervalMs` is set. Call `pause()` to drop scheduled and queued work,
`start()` to resume, and `stop()` to abort and detach on teardown.

## Learn more

- [Guide](https://stacksjs.com/docs/skills/frontend/composables)
- [Releases](https://github.com/stacksjs/stacks/releases)

## License

The MIT License. See [LICENSE](https://github.com/stacksjs/stacks/blob/main/LICENSE.md).
