---
title: Application Types
description: "Stacks enables you to build multiple types of applications from a single codebase: web apps, desktop apps, mobile apps, and CLI tools. Share code between p..."
---
# Apps

Stacks enables you to build multiple types of applications from a single codebase: web apps, desktop apps, mobile apps, and CLI tools. Share code between platforms while optimizing for each target.

## Overview

One Stacks codebase targets five application surfaces — plus CLIs and reusable libraries — with matching development and production commands for every target:

| Surface | Dev command | Production build | Config |
|---------|-------------|------------------|--------|
| **Web** | `buddy dev` | `buddy build` | `config/app.ts` |
| **Desktop** (macOS, Windows, Linux) | `buddy dev:desktop` | `buddy build:desktop` | `config/desktop.ts` |
| **System tray** (menu bar / taskbar) | `buddy dev:tray` | `buddy build:tray` | `config/desktop.ts` |
| **iOS** | `buddy dev:ios` | `buddy build:ios` | `config/mobile.ts` |
| **Android** | `buddy dev:android` | `buddy build:android` | `config/mobile.ts` |

## Web Applications

Stacks serves server-rendered STX views with fine-grained hydration, hot module replacement, and an integrated API server:

```bash
# Create a new project
panx buddy new my-app

# Development server (frontend, API, docs, and dashboard)
buddy dev

# Build for production
buddy build
```

### Configuration

```typescript
// config/app.ts
import type { AppConfig } from '@stacksjs/types'

export default {
  name: 'My App',
  url: 'my-app.localhost',
  env: 'local',
  debug: true,
  appPath: '/app',
  devLaunch: 'browser', // or 'native' to open in Craft on `buddy dev`
} satisfies AppConfig
```

## Desktop Applications

### Craft Integration

Stacks uses the first-party [Craft](https://github.com/home-lang/craft) runtime for native desktop apps on macOS, Windows, and Linux. Craft hosts your STX views in a native window — or draws native AppKit screens on macOS — while sharing the same routes, actions, authentication, and TypeScript types.

```bash
# Development mode (hot reload in a native Craft window)
buddy dev:desktop

# Production builds
buddy build:desktop                     # build for this machine
buddy build:desktop --target all        # cross-compile macOS, Windows, and Linux agents
buddy build:dmg                         # package as a macOS .app inside a .dmg
buddy release:desktop                   # sign, notarize, and publish with signed auto-updates
```

### A native Mac app with its own API

A local-first app (a browser, an inbox, a notes app) can run its API inside the app instead of on a server. Its screens are STX drawn by Craft's AppKit host, with no web view, and its routes run on `127.0.0.1` in the same app:

```bash
buddy new my-browser --desktop      # add --minimal for the bare skeleton
cd my-browser
buddy dev:desktop                   # build the screens, start the agent, open the window
buddy build:desktop                 # a signed .app in storage/framework/desktop/macos
```

That writes `config/desktop.ts` with `macos.agent: true`, one screen in `resources/native/Main.stx`, and the agent's own routes in `app/Desktop/Agent.ts`. The agent also serves everything in `routes/`, and only the app's own window can call it: it hands that window an `HttpOnly` session cookie at `/native/session`, new on every launch, and refuses any request without it or with a `Host` header that is not its own. `macos.webkit`, `macos.defaultBrowser`, `macos.permissions` and `macos.dockMenu` cover what a browser needs; see [Desktop](/packages/desktop) and the `stacks-desktop` skill for each.

### Desktop Configuration

```typescript
// config/desktop.ts
import type { DesktopConfig } from '@stacksjs/types'

export default {
  webview: {
    appName: 'My App',
    appId: 'com.mycompany.myapp',
    window: { width: 1280, height: 800 },
    agent: { entry: 'app/Desktop/Agent.ts', views: 'resources/desktop' },
    updates: {
      feedUrl: 'https://example.com/api/updates',
      publicKeys: { main: 'ed25519-public:...' },
    },
  },
} satisfies DesktopConfig
```

### System Tray & Menu Bar Apps

Build a menu-bar or taskbar utility from the same STX views with dedicated dev and build commands:

```bash
# Start the system tray dev server in a Craft popover window
buddy dev:tray

# Build a menu-bar / system tray bundle (hides dock icon)
buddy build:tray
```

Native macOS AppKit apps can also configure `macos.menuBarOnly`, `macos.statusItems`, and `macos.globalShortcuts` in `config/desktop.ts` for native status items, popovers, and system-wide shortcuts.

### Native APIs

Craft exposes native APIs through its typed bridge (`useCraft()`, `useWindowControls()`, `useAppControls()`). Put bridge access in a TypeScript function or composable and call that function from STX. The bridge covers windows, files, notifications, clipboard, processes, shortcuts, tray menus, and signed updates.

## Mobile Applications

Stacks builds native iOS and Android apps from the same STX views and TypeScript types with Craft. Develop live in the iOS Simulator or Android Emulator, then generate signed Xcode and Gradle builds from `config/mobile.ts`:

```bash
# Development with live reload
buddy dev:ios
buddy dev:android
buddy dev:mobile

# Production builds
buddy build:ios
buddy build:android
buddy build:mobile
```

See [Mobile Apps](/guide/mobile) for `config/mobile.ts`, native components, and the `@stacksjs/mobile` runtime API.

## CLI Applications

### Creating CLI Tools

```bash
# Create CLI app
panx buddy new my-cli

# List and run custom commands in app/Commands/
buddy list

# Build standalone CLI binary
buddy build:cli
```

### CLI Configuration

```typescript
// config/cli.ts
import type { CliConfig } from '@stacksjs/types'

export default {
  name: 'my-cli',
  command: 'my-cli',
  description: 'My CLI tool',
  default: 'help',
} satisfies CliConfig
```

### Command Implementation

Commands live in `app/Commands/` and need no registration - every `.ts` file
there is a command. `defineCommand()` infers the handler's `options` from the
flags it declares, so there is no options interface to keep in sync:

```typescript
// app/Commands/Init.ts
import { defineCommand, log } from '@stacksjs/cli'

export default defineCommand({
  name: 'init',
  description: 'Initialize a new project',

  options: {
    '-t, --template <template>': { description: 'Project template', default: 'default' },
    '-f, --force': { description: 'Overwrite existing files', default: false },
  },

  async handle(options) {
    log.info(`Creating project with template: ${options.template}`)

    if (options.force)
      log.warn('Force mode enabled - will overwrite existing files')

    await copyTemplate(options.template)

    log.success('Project created successfully!')
  },
})

async function copyTemplate(template: string): Promise<void> {
  // Template copying logic
}
```

### Interactive Prompts

```typescript
import { prompts } from '@stacksjs/cli'

// One call per question, awaited in order. There is no array form.
const name = await prompts.text('Project name:')

const template = await prompts.select({
  message: 'Choose a template:',
  choices: [
    { label: 'Default', value: 'default' },
    { label: 'Minimal', value: 'minimal' },
    { label: 'Full', value: 'full' },
  ],
})

const typescript = await prompts.confirm({
  message: 'Use TypeScript?',
  initial: true,
})
```

## Code Sharing

### Shared Components

```typescript
// resources/components/Button.stx
<script>
const { variant = 'primary', loading = false } = defineProps<{
  variant?: 'primary' | 'secondary'
  loading?: boolean
}>()
</script>

<button type="button" :disabled="loading" :data-variant="variant">
  <slot />
</button>
```

### Platform-Specific Code

```typescript
// resources/functions/storage.ts
export async function saveDesktopData(path: string, data: unknown): Promise<void> {
  const { writeTextFile } = await import('craft-native/api/fs')
  await writeTextFile(path, JSON.stringify(data))
}
```

### Conditional Imports

```typescript
// Use dynamic imports for platform-specific modules
const storage = await import(
  isDesktop()
    ? './storage/desktop'
    : isMobile()
      ? './storage/mobile'
      : './storage/web'
)
```

## Build & Deploy

### Building All Platforms

```bash
# Build the platforms you ship
buddy build:frontend
buddy build:desktop
buddy build:cli
```

### Distribution

```bash
# Web - Deploy to cloud
buddy deploy

# Desktop - Create the production build
buddy build:desktop

# CLI - Build it, then publish the package with your registry's client
buddy build:cli
```

## Best Practices

1. **Share code wisely** - Extract truly reusable logic
2. **Platform detection** - Use platform checks for specific features
3. **Progressive enhancement** - Start with web, add native features
4. **Test on all platforms** - Ensure consistency
5. **Optimize bundles** - Tree-shake platform-specific code

## Related

- [Components](/basics/components) - Building components
- [Configuration](/guide/config) - App configuration
- [Cloud Deployment](/guide/cloud) - Deploying apps
- [CLI Commands](/basics/commands) - Building CLI tools
