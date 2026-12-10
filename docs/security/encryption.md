---
title: Encryption
description: What a Stacks app encrypts, with which keys - the app key, encrypted model attributes and env files, database backups, TLS to the browser and the database, and storage in the cloud.
---
# Encryption

A Stacks app encrypts data in three places: values it stores, files it writes, and connections it makes. This page says which key protects each, and what you have to switch on.

| What | How | Key |
| --- | --- | --- |
| Values your code encrypts | `encrypt()` and `decrypt()` | the app key |
| Model attributes marked `encrypted` | on write and on read, by the model | the app key |
| Two-factor secrets | sealed before they are stored | the app key |
| Secrets in env files | `buddy env:set`, `buddy env:encrypt` | the env keypair |
| Database backups | every dump, before it is written | the backup key |
| Passwords, tokens and API keys | hashed, not encrypted | none: a hash cannot be reversed |
| Pages and API responses | TLS, with `Strict-Transport-Security` | your certificate |
| The database connection | TLS, when `DB_SSL` is on, and to any other host under a compliance profile where the app is deployed | the database's certificate |
| Buckets and disks in AWS | encrypted by the deploy | keys AWS manages, or a KMS key of yours for a bucket |

## The app key

`APP_KEY` is the key behind everything the app itself encrypts. Generate it once for each environment:

```bash
./buddy key:generate
```

It writes 32 random bytes to `.env` as `APP_KEY=base64:...`. `buddy compliance:check` fails its `app-key` check when the key is missing, a placeholder or too short, and never prints it.

Keep the key out of git and out of logs. Whoever holds it can read every encrypted value and forge the links the app signs with it, such as the link that confirms a change of email address.

## Encrypting values

```ts
import { decrypt, encrypt } from '@stacksjs/security'

const stored = await encrypt('4111 1111 1111 1111')
const plain = await decrypt(stored)
```

- The cipher is AES-256-GCM, so a value that was changed after it was encrypted fails to decrypt instead of decrypting to something else.
- Every value gets its own random salt and nonce. Encrypting the same text twice gives two different results.
- The encryption key is derived from the app key with HKDF-SHA-256. An `APP_KEY` that is a passphrase rather than a generated key is stretched with PBKDF2-SHA-256 at 600,000 iterations instead.

### Replacing the app key

`decrypt()` tries the current key first and then each previous one:

```bash
APP_KEY=base64:the-new-key
APP_PREVIOUS_KEYS=base64:the-old-key,base64:the-one-before
```

So values encrypted under an old key keep decrypting, and `needsReencryption(value)` says which ones to encrypt again under the new key. `previousKeys` in `config/app.ts` is read when the variable is not set.

The keyring also covers encrypted model attributes and sealed values such as TOTP secrets. `buddy key:rotate` replaces the key and retains the old one in the selected env file. Restart the application and workers with the new keys, then run `buddy key:reencrypt --dry-run` and `buddy key:reencrypt` with the target database configured. The command authenticates and rewrites old-key ciphertext in declared encrypted model attributes, sealed TOTP secrets, and outbound webhook secrets. It reports unreadable or concurrently changed values without overwriting them. Running it again leaves values that already use the active key untouched.

Keep previous keys until the verification run reports no remaining values and other consumers have drained or been migrated. Encrypted queue jobs and application-managed settings or stores may contain old ciphertext outside those database fields. Older backups also retain the keys needed to read their data.

## Encrypted model attributes

Mark an attribute, and the model encrypts it on every write and decrypts it on every read:

```ts
// app/Models/Patient.ts
import { defineModel } from '@stacksjs/orm'

export default defineModel({
  name: 'Patient',
  table: 'patients',
  attributes: {
    name: { fillable: true },
    diagnosis: { fillable: true, encrypted: true },
  },
})
```

The column holds `enc:` followed by the nonce, the tag and the ciphertext, so a database dump shows at a glance which values are protected. The cipher is AES-256-GCM with a fresh nonce on each write.

Two limits to know before you rely on it:

- **An encrypted column cannot be searched or filtered.** The same text encrypts differently every time, so `where('diagnosis', ...)` matches nothing, and the generated API's `?search=` skips these columns.
- **Only text is encrypted.** A number or a boolean in an `encrypted` attribute is stored as it is.

A write refuses to store the value in plaintext when no app key is set.

### When a value does not decrypt

A value fails to decrypt when no app key is set, when the key is not the one it was encrypted with, or when the stored value was changed. The failure is written to the log and handed to the error reporter as an `EncryptedAttributeError`. Its message names the model and the attribute, never the value. However many rows fail, the reporter hears about each attribute at most once a minute.

What the read does next depends on the [compliance profile](/compliance/profile):

| | No profile | `soc2` or `hipaa` |
| --- | --- | --- |
| A model read | returns the row, with the value as `null` | throws the `EncryptedAttributeError` |
| The generated API | answers with the value as `null` | answers 500 |

`throwOnDecryptFailure` in `config/database.ts` overrides the profile, either way:

```ts
// config/database.ts
encryptedAttributes: {
  throwOnDecryptFailure: true,
},
```

Reading a value as `null` does not change what is stored. Saving the model writes only the attributes that changed, so the value stays as it was, and reads again once the right key is back. Writing `null` to the attribute on purpose still clears it.

`EncryptedAttributeError` is exported by `@stacksjs/orm`. Its `reason` is `no-key`, `wrong-key` or `malformed`, and `wrong-key` also covers a value changed after it was encrypted, since the cipher cannot tell the two apart.

### Sensitive model attributes

Use `sensitive: true` for regulated text such as a clinical note:

```ts
attributes: {
  clinicalNote: {
    sensitive: true,
    fillable: true,
    validation: { rule: schema.string() },
  },
},
```

The model stores the field as encrypted text, omits it from default JSON and generated API responses, treats it as `personal` for GDPR, and excludes its name from framework search projections. The logger registers the field name for redaction, including camelCase and snake_case spellings. With the `hipaa` profile, generated API and dashboard model reads record the actor and record IDs in the audit chain. `buddy compliance:check` lists each sensitive field and these controls.

To expose a field through generated index or show routes, name it in `traits.useApi.sensitiveFields`. An authenticated client then selects it with `?fields=clinicalNote` under the route's existing middleware and row policies. Use a field-specific policy or a dedicated authorized action when access should be narrower than ordinary model reads. In custom server code, `record.makeVisible('clinicalNote').toJSON()` explicitly includes a field after authorization.

Sensitive fields take strings or null, and they cannot declare a plaintext database default. When classifying an existing column, migrate it to text and backfill existing plaintext with the ORM's `encryptRow()` helper. Rebuild any existing search index from the new projection and dispose of old index copies according to your retention policy. Apply the same policy to earlier database dumps and log files.

Use `encryptRow()` for direct query-builder writes. Keep regulated values out of raw SQL expressions, app-authored search projections, and arbitrary log messages. The framework can redact a registered field name in structured data, while an app that changes the name or interpolates the value into a message owns that redaction.

## Env files

A deployed environment's secrets live in its env file, encrypted, so the file can be committed and reviewed like code:

```bash
./buddy env:set PAYMENT_SECRET --stdin --file .env.production   # encrypts the value it reads
./buddy env:encrypt --file .env.production                      # encrypts every plaintext value in the file
./buddy env:rotate --file .env.production                       # a new keypair, and the file encrypted again under it
```

- Each value is encrypted to the environment's public key with X25519, HKDF-SHA-256 and AES-256-GCM, and reads `encrypted:v2:...` in the file.
- The public key is in the env file itself. Anyone with the repository can add a secret, and nobody can read one without the private key.
- The private key is in `.env.keys`, which `.gitignore` excludes, or in the environment as `DOTENV_PRIVATE_KEY_PRODUCTION` for CI and the server.
- `.env`, `.env.local` and `.env.keys` are never committed. `.env.production` and `.env.staging` are, once their secrets are encrypted.

`buddy compliance:check` fails its `env-encrypted` check when a committed env file holds a secret in plaintext, and `buddy security:scan` flags a committed `.env` or key file.

## Passwords, tokens and keys

These are hashed, which is stronger than encryption for a value that only needs to be compared: there is no key that turns the stored value back into the original.

- Passwords: bcrypt, or argon2id. See [Authentication](/security/authentication#passwords).
- Access tokens, refresh tokens, API keys, magic links and recovery codes: SHA-256 of a long random value.

## In transit

### To the browser

Pages send `Strict-Transport-Security: max-age=31536000; includeSubDomains` whenever `APP_URL` is HTTPS on a public host, so a browser that has visited once refuses plain HTTP for a year. They also send `X-Content-Type-Options`, `X-Frame-Options`, `Referrer-Policy`, `Cross-Origin-Opener-Policy` and `Permissions-Policy`.

A page's Content-Security-Policy is set in `config/server.ts`:

```ts
// config/server.ts
security: {
  csp: 'report-only', // or true, once the reports are quiet
},
```

Without a [compliance profile](/compliance/profile) there is none until you set it. Under a profile, a page gets the default policy report-only when `csp` is unset: the browser reports what the policy would block, and blocks nothing. The profile does not enforce it for you, because an enforced policy stops stx pages that compile their bindings in the browser; see [Security headers on pages](/guide/config#security-headers-on-pages) for what to check before `csp: true`. `csp: false` sends no policy.

A page under a policy, report-only included, is sent `Cache-Control: private, no-store`: the policy carries a nonce made for that one response, which no cache may hand to anyone else.

JSON responses carry `Content-Security-Policy: default-src 'none'; frame-ancestors 'none'` under a profile. A browser never runs JSON, so the strictest policy breaks nothing, and a response opened as a page can load nothing and cannot be framed. `STACKS_CSP`, or `STACKS_CSP_REPORT_ONLY`, puts your own policy on every API response instead.

`STACKS_SECURITY_HEADERS_DISABLE=true` turns these headers off, for an app behind a proxy that sets its own. Under a profile it is ignored [wherever the app is deployed](/compliance/profile#where-the-app-is-deployed), and the app logs that it ignored it: the headers are part of what the profile promises.

The auth cookie is `Secure` on any HTTPS or public `APP_URL`, so it is never sent over plain HTTP. On AWS, the load balancer redirects port 80 to HTTPS.

`buddy compliance:check` reports on these as `hsts` and `security-headers`, and [`buddy compliance:evidence`](/compliance/evidence) records what the live URL answers: its TLS version, cipher, certificate and headers.

### To the database

SQLite is a file on the same machine, and a database server on the same host is reached without leaving it. A Postgres or MySQL server on another host needs TLS switched on:

```bash
DB_SSL=true
```

Under a compliance profile, TLS to a database on another host is on [wherever the app is deployed](/compliance/profile#where-the-app-is-deployed), with `DB_SSL` unset. A `DB_SSL` that would turn it off there, such as `false` or `0`, is refused rather than quietly overruled: the app stops at boot and says why.

```text
[database] DB_SSL=false turns TLS off for the postgres connection to db.internal, and the HIPAA compliance profile requires TLS to a database on another host wherever the app is deployed (APP_ENV=production). Remove DB_SSL, or set it to true.
```

The rule covers every connection the app opens to the server: its own, its read replicas, the migration runner's, the one that creates the database, and the dump and restore tools behind `buddy db:backup`, `buddy db:restore` and `buddy db:restore-test`. A server on the same host (`127.0.0.1`, `localhost`, `::1` or a Unix socket) is never asked for TLS by the profile, and on a developer's machine nothing changes, so a local database container without TLS keeps working.

TLS here encrypts the connection. The server's certificate is not yet checked against a certificate authority, which Postgres calls `sslmode=require`.

`buddy compliance:check` reports this as `database-tls`, and fails both a remote database without TLS and a `DB_SSL` the profile refuses.

For Redis, set `tls: true` on the connection in `config/cache.ts`.

### To storage

Every bucket a deploy creates on AWS refuses a request made without TLS. See [Infrastructure](/compliance/infrastructure#buckets-refuse-plain-http).

## At rest in the cloud

- **Buckets** are encrypted with SSE-S3, or under a KMS key of yours with `encryption: 'kms'`.
- **A server's disk** is encrypted unless its `disk` setting in `config/cloud.ts` says `encrypted: false`, and a scaffolded config says `encrypted: true`. The setting is applied when the server is created, so a server that already runs keeps the disk it has. An app whose database runs on the server relies on this for the database files.
- **Database backups** are encrypted by the app before they leave the server, so the copy at the destination is unreadable without the backup key whatever the bucket's settings are. See [Backups](/compliance/backups).

See [Infrastructure](/compliance/infrastructure#encryption-at-rest-and-buckets-that-are-kept) for the bucket settings and their limits.

## What an audit asks

| Requirement | SOC 2 | HIPAA | What does it in Stacks |
| --- | --- | --- | --- |
| Data is encrypted at rest | CC6.1 | 164.312(a)(2)(iv) | encrypted attributes, encrypted backups, encrypted buckets and disks |
| Secrets are not stored in plaintext | CC6.1 | 164.312(a)(2)(iv) | encrypted env files, hashed passwords and tokens |
| Data is encrypted in transit | CC6.7 | 164.312(e)(1), 164.312(e)(2)(ii) | HSTS, TLS to the database (`DB_SSL`, or the profile), buckets that refuse plain HTTP |
| Data cannot be changed without it showing | CC6.6 | 164.312(c)(1) | authenticated encryption, whose failures are reported, and the security headers |

Neither standard names an algorithm, and HIPAA marks both of its encryption rules as addressable: see [HIPAA](/compliance/hipaa#required-and-addressable). Nothing here decides which columns hold health data. That is your call, one model at a time ([#3613](https://github.com/stacksjs/stacks/issues/3613)).
