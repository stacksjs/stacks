---
title: Publish Packages
description: "Publish functions and components from your Stacks application as npm packages: declare them, build and check them, then release them."
---
# Publish

One Stacks application can publish any number of npm packages from its `resources/` folder. You declare them in `config/library.ts`, and Buddy builds, checks and publishes them.

`buddy publish` is not part of this. It copies a framework default, such as a model or a view, into your app so you can change it.

## Declare the Packages

Each entry takes a slice of `resources/functions` or `resources/components` by glob, and becomes a package with its own name, manifest and version:

```ts
// config/library.ts
import { defineLibrary } from '@stacksjs/config'

export default defineLibrary({
  name: 'my-library',
  author: 'Your Name',
  repository: 'you/my-library',
  license: 'MIT',
  releaseable: true,

  packages: [
    {
      name: 'my-library-fx',
      kind: 'functions',
      description: 'The functions.',
      include: ['*.ts'],
    },
    {
      name: 'my-library-elements',
      kind: 'web-components',
      description: 'The components, for any framework.',
      prefix: 'my',
      include: ['*.stx'],
    },
  ],
})
```

`kind` is `functions`, `components` (stx components) or `web-components` (custom elements for any framework). There is no hand-written `package.json` per package: the build writes the manifest, the ES modules and the type declarations.

See what each package resolved to before you build:

```bash
buddy libs
```

## Build and Check

```bash
buddy build:libs
buddy test
buddy lint

# Everything publishing would do, without uploading
buddy libs:publish --dry-run
```

## Release

```bash
# Preview the version, the checks and the publisher
buddy release --dry-run --bump patch

# 1.0.0 -> 1.0.1. Also minor, major and prerelease versions
buddy release --bump patch
```

`buddy release` writes the changelog, commits, tags and pushes. The release workflow then publishes the exact packages your CI built and tested, and creates the GitHub release once the registry serves them. New apps come with both workflows.

A prerelease goes under its own npm tag, which you name in `config/library.ts`:

```ts
export default {
  // ...
  release: { distTag: 'beta' },
}
```

[Publishing libraries](/guide/libraries/publish) covers the workflow, its token and the checks it can run.

## Publish by Hand

To publish from your machine instead:

```bash
npm login
buddy build:libs
buddy libs:publish

# Under another tag than latest
buddy libs:publish --tag beta
```

## Changelog

```bash
buddy changelog

# Print it without writing the file
buddy changelog --dry-run
```

It is made from your commit messages, so write [conventional commits](https://www.conventionalcommits.org): `feat:`, `fix:`, `docs:`.
