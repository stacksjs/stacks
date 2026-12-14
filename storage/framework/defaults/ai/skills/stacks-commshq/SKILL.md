---
name: stacks-commshq
description: Use for transactional/audience email via CommsHQ or Stacks Mail Server - CommsHqDriver, StacksMailDriver, DKIM, buddy hq:connect commshq. Covers config/email.ts.
disable-model-invocation: true
license: MIT
compatibility: Bun >= 1.3.0, TypeScript
allowed-tools: Read Edit Write Bash Grep Glob
---

# CommsHQ and Stacks Mail Integration

CommsHQ (`https://commshq.org`) is Stacks' native transactional email, audience contacts, and sending-domain service. For self-hosted deployments running `github.com/stacksjs/mail` directly, `@stacksjs/email` also ships the `stacks-mail` (`mail`) driver using the exact same `/api/v1/send` JSON contract.

## Quick Setup (CommsHQ)

1. Ensure `config/services.ts` defines `commshq`:

```ts
commshq: {
  url: env.COMMSHQ_URL || 'https://commshq.org',
  key: env.COMMSHQ_KEY || undefined,
  readKey: env.COMMSHQ_READ_KEY || undefined,
},
```

2. Connect the app and automatically provision sending-domain DNS records:

```bash
./buddy hq:connect commshq
./buddy hq:status
```

When `COMMSHQ_KEY` is present in `production` or `staging` (and `MAIL_MAILER` is not explicitly overridden), `resolveDefaultMailDriver()` automatically routes `mail.send()` through `CommsHqDriver`. In local development, mail stays on the local/log driver so a developer machine never sends real emails by accident.

`hq:connect` writes the keys to `.env`, which a deploy never reads. Add `--env production` so they are also written to `.env.production` (encrypted when that file encrypts its values), or the deployed app has no `COMMSHQ_KEY` and keeps its previous mail driver:

```bash
./buddy hq:connect commshq --env production
```

3. Automatic Domain Verification:
`buddy hq:connect commshq` and `buddy deploy` invoke `commshq-domain.ts`, which registers the domain of `MAIL_FROM_ADDRESS` (or `APP_URL`) with CommsHQ, additively publishes ownership and DKIM TXT records through the project's DNS provider, and triggers verification. Until verified, CommsHQ sends under its verified fallback address with `Reply-To` pointing to the app.

## Self-Hosted Stacks Mail Server (`stacks-mail` / `mail` driver)

When running your own Zig mail server (`github.com/stacksjs/mail`, e.g. `mail.stacksjs.com`), configure:

```env
MAIL_MAILER=stacks-mail
STACKS_MAIL_API_URL=https://mail.stacksjs.com
STACKS_MAIL_API_KEY=<bearer-api-key>
STACKS_MAIL_TENANT=tipami
```

`StacksMailDriver` posts to `POST /api/v1/send` with `Authorization: Bearer <key>` and `Idempotency-Key` headers, and falls back to authenticated SMTP (`MAIL_HOST`, `MAIL_PORT`, `MAIL_USERNAME`, `MAIL_PASSWORD`) if `STACKS_MAIL_API_URL` is unset.

## Environment Variables

| Variable | Purpose | Scope |
| --- | --- | --- |
| `COMMSHQ_URL` | Service origin (defaults to `https://commshq.org`) | Server |
| `COMMSHQ_KEY` | Transactional send and domain management key | Server secret |
| `COMMSHQ_READ_KEY` | Read key for usage and status | Server-only secret |
| `STACKS_MAIL_API_URL` | Self-hosted Stacks Mail Server HTTP base URL | Server |
| `STACKS_MAIL_API_KEY` | Bearer key for `/api/v1/send` on self-hosted mail server | Server secret |

## Service Endpoints (`commshq.org`)

- `POST /api/cli/connect` and `GET /api/cli/connect/{code}`: CLI approval handshake.
- `GET /api/v1/usage`: Monthly email send allowance (`Authorization: Bearer <COMMSHQ_READ_KEY>`).
- `POST /api/v1/send`: Send one transactional email (`Authorization: Bearer <COMMSHQ_KEY>`).
- `POST /api/v1/app/contacts`: Add or update an audience contact.
- `POST /api/v1/app/signup-form`: Provision or read the app's hosted signup form.
- `POST /api/v1/sending-domain` and `POST /api/v1/sending-domain/verify`: Register and verify sending domain DKIM records.

## Gotchas

- `COMMSHQ_KEY`, `COMMSHQ_READ_KEY`, and `STACKS_MAIL_API_KEY` are server-only secrets; never pass them to browser code.
- Sending domain DNS/DKIM verification must pass before live transactional delivery succeeds; verify with `buddy mail:status` / `POST /api/v1/sending-domain/verify`.
- Self-hosted `github.com/stacksjs/mail` uses the exact same `/api/v1/send` JSON contract via the `stacks-mail` (`mail`) driver in `@stacksjs/email`.
