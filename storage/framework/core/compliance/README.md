# Stacks Compliance

Checks what a SOC 2 or HIPAA auditor would flag in an app, from the app's own settings, and collects the evidence an audit asks for.

Part of [Stacks](https://stacksjs.com). Every Stacks app already has it; to use it on its own:

```bash
bun add @stacksjs/compliance
```

## Usage

```bash
buddy compliance:check                  # against the profile in config/compliance.ts
buddy compliance:check --profile hipaa  # against a standard you have not adopted yet
buddy compliance:evidence               # write the evidence to storage/compliance/evidence/
```

Each check passes, fails or needs a person to look (`manual`), and names the
criteria it supports. The command exits with `1` when a check fails, so it can
gate a deploy. Run it with `NODE_ENV=production` to check production settings.

A passing check is not a certification.

## Learn more

- [Guide](https://stacksjs.com/docs/skills/backend/compliance)
- [Releases](https://github.com/stacksjs/stacks/releases)

## License

The MIT License. See [LICENSE](https://github.com/stacksjs/stacks/blob/main/LICENSE.md).
