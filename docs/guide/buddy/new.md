---
title: New Command
description: Create a Stacks application or adopt an existing native app.
---

# New Command

`buddy new my-app --minimal` creates a package-managed Stacks application.

## Choosing the cloud provider

`--provider` decides which deploy target the scaffolded `config/cloud.ts` is written for:

```bash
buddy new my-app --provider hetzner  # a Hetzner Cloud server (the default)
buddy new my-app --provider aws      # one EC2 instance in server mode, deployed over SSM
buddy new my-app --provider ssh      # a Linux host you already own
```

Without the flag an interactive shell asks; a non-interactive one (CI, scripts) gets `hetzner`,
the same output as before the option existed. Every provider shares the project, environments and
sites sections; they differ in where the box comes from. For `aws` the scaffold also replaces the
SSH host notes in `.env.example` with the AWS credential keys, and the deploy workflow stops
requiring `DEPLOY_SSH_KEY`, because the deploy reaches the instance over SSM with the keys from the
encrypted `.env.production`. Preview any provider's deploy plan before applying with `./buddy deploy --plan`.

## Offline native apps

```sh
buddy new my-desktop-app --native
cd my-desktop-app
./buddy dev
./buddy build
./buddy package
./buddy upgrade
```

The native profile creates `src/app.stx`, `craft.config.ts`, and a project-local Buddy entry
script (providing `./buddy package` for native projects alongside `./buddy dev` and `./buddy build`). It installs stx, desktop APIs, and Buddy without adding web routes,
a server launcher, database configuration, or framework defaults. The packaged
app contains Craft and compiled assets; Bun and Buddy are development tools.
Install the Craft runtime through Pantry, or set `CRAFT_BIN` to a source build.

To integrate an existing native app in place:

```sh
buddy new . --native --adopt
```

Adoption requires `package.json` and `craft.config.ts`. It retains the app's
source, identity, dependency ranges, and existing scripts. Plain `new` refuses
occupied directories. Set scripts to `./buddy dev`, `./buddy build`, and
`./buddy package` to use the shared native build pipeline.

`craft.config.ts` exports the stx native build configuration. Paths resolve
relative to the app. A status-item app with a live UI sets `trayPopover: true`;
`menubarOnly: true` creates a status item without a page. Native upgrades update
the declared packages through Bun; `--dry-run` previews without writing.

## A website alongside a native app

Native projects can keep their marketing pages under `resources/` and use the
same stx compiler, components and ts-css configuration as the desktop UI.
Declare the website directory in `stx.config.ts`:

```ts
export default {
  root: 'resources',
  pagesDir: 'views/site',
  componentsDir: 'components',
  css: { config: 'config/css.ts' },
}
```

Create `resources/views/site/index.stx`, place public images in `public/`, then run:

```sh
./buddy dev --site --port 3000
./buddy build --site
```

The development server binds to loopback and includes stx hot reload. Website
builds go to `dist/site`, so cleaning their output preserves signed desktop
artifacts. Plain `buddy dev`, `buddy build` and `buddy package` continue to use
the desktop entry in `craft.config.ts`. The website does not start the desktop
backend or require the Craft toolchain.
