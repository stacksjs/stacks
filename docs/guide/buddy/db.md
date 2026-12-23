---
title: Database Backups
description: "Dump the application database, encrypt it, copy it offsite, and prove it restores. Covers buddy db:backup, db:backups, db:restore, db:restore-test and db:backup-key, plus the dump the deploy takes before every migration."
---

# Database Backups

`buddy deploy` runs `migrate` against production on every release. These commands are what you go back to when a migration does something nobody meant, or when the server itself is gone.

```bash
./buddy db:backup         # take a dump now
./buddy db:backups        # list the dumps you have
./buddy db:restore        # put the newest one back
./buddy db:restore-test   # restore the newest one into a scratch database and check it
./buddy db:backup-key     # make a key that encrypts every dump
```

## The dump the deploy takes for you

You do not have to wire this up. When a site's `preStart` runs `migrate`, the deploy inserts a dump immediately before it:

```ts
// config/cloud.ts - what you write
preStart: [
  'bun install',
  'bun --conditions development storage/framework/core/buddy/src/cli.ts migrate',
]
```

```bash
# what runs on the box
bun install
bun … cli.ts db:backup --before-migrations --out /var/www/<slug>-shared/backups
bun … cli.ts migrate
```

Only the site that runs `migrate` gets the dump, because that is the one that owns the database. The destination sits beside the database itself, outside every release tree, so the release pruner cannot delete your backup along with the release that took it.

If the dump fails, the deploy stops before migrating. That is deliberate: the alternative is changing the schema of a database you have no copy of.

A first deploy has no database yet. `--before-migrations` makes that case succeed quietly instead of failing the release.

The deploy also sets `DB_BACKUP_DIR` to that directory on every site it starts, unless the site sets its own. So the dumps the scheduler takes, and `db:backups`, `db:restore` or `db:restore-test` run on the server, all use the same directory, and none of them keeps a dump inside a release.

## Taking one yourself

```bash
./buddy db:backup
./buddy db:backup --out /mnt/backups --retain 30
./buddy db:backup --destination disk://backups/daily
```

| Option | What it does |
| --- | --- |
| `--out <dir>` | Where to write. Without it, `DB_BACKUP_DIR`, then `backups.dir` in `config/database.ts`, then `storage/backups/database`. `db:backups`, `db:restore` and `db:restore-test` read the same directory and take the same flag. |
| `--retain <n>` | How many dumps to keep, oldest pruned first. Without it, `DB_BACKUP_RETAIN`, then `backups.retain` in `config/database.ts`, then 7. |
| `--timeout <seconds>` | Stop a dump that runs longer than this and fail the backup. Without it, `DB_BACKUP_TIMEOUT`, then `backups.timeout` in `config/database.ts`, then 3600. |
| `--destination <uri>` | Copy the dump offsite too. Without it, `DB_BACKUP_DESTINATION`, then `backups.destination`. See [Copying dumps offsite](#copying-dumps-offsite). |
| `--before-migrations` | Deploy mode: succeed quietly when there is no database yet. |
| `--verbose` | Print the dump command being run. |

Dumps are named so that sorting them by name sorts them by time: `2026-08-13T09-00-00-000.postgres.sql.gz`. An encrypted dump adds `.enc`.

Postgres and MySQL dumps are gzipped as they are written, which usually makes them five to ten times smaller. Retention keeps several of them beside the live database, so the difference is real disk. A dump is written under a `.partial` name and only takes its real name once the tool exits cleanly, so a dump that fails halfway is never mistaken for the newest one. Dumps taken before compression (`.sql`) still count toward retention and still restore.

SQLite dumps are not compressed: unencrypted, they stay a database file you can open directly.

A Postgres or MySQL dump has a deadline, one hour unless you set another. A deploy waits on its pre-migration dump, so a dump that stalls is stopped and the deploy fails with a message saying so, instead of waiting until CI gives up. Raise it for a database that needs longer with `--timeout`, `DB_BACKUP_TIMEOUT` or `backups.timeout`, in seconds.

The dump tool is piped to `gzip` by `bash` where both are installed, and compressed in process where they are not. Either way memory stays flat however large the database is.

The deploy's own pre-migration dump passes no `--retain`, so set `DB_BACKUP_RETAIN` or `backups.retain` to change how many it keeps:

```ts
// config/database.ts
backups: {
  destination: env.DB_BACKUP_DESTINATION || '',
  retain: 3,
},
```

### The manifest beside each dump

Every dump gets a manifest with the same name plus `.json`. It records which database the dump is of, when it was taken, its size and SHA-256, the backup key it was encrypted with, and how many rows each table holds:

```json
{
  "version": 1,
  "file": "2026-08-13T09-00-00-000.postgres.sql.gz.enc",
  "engine": "postgres",
  "database": "app",
  "createdAt": "2026-08-13T09:00:00.000Z",
  "bytes": 48213,
  "sha256": "5be0c2...",
  "encrypted": true,
  "keyId": "42e18bdbc32c5565",
  "tables": { "public.orders": 8811, "public.users": 1204 }
}
```

The real file holds the full 64-character checksum. A Postgres or MySQL dump is counted by reading it back after it is written: decrypted, inflated and parsed. A dump that does not read back fails the backup there and then, not on the day you need it. `db:restore-test` checks a restore against these counts.

## Who can read a dump

A dump is the whole database in one file, on a disk the app may share with other sites. Every dump is written readable and writable by the user that took it and by nobody else (`-rw-------`), whether or not it is encrypted, on SQLite, Postgres and MySQL alike. Its manifest and the restore-test receipts are written the same way, and so is the scratch copy a SQLite restore test makes.

A backups directory that `db:backup` creates is private to that user as well (`drwx------`). One that already exists keeps the permissions you gave it. Dumps taken by an older version that other users could read are closed by the next `db:backup`, which says how many it changed.

## Encrypting dumps

A dump is the whole database in one file. With a backup key, every dump is encrypted on the machine that takes it, before anything is written to disk, so the copy in the backups directory and the copy offsite are both unreadable without the key.

```bash
./buddy db:backup-key | ./buddy env:set DB_BACKUP_KEY --stdin --file .env.production
```

`db:backup-key` prints a new key, `base64:` and 32 random bytes, on standard output and nothing else, so it pipes into `env:set`. `DB_BACKUP_KEY` is read first, then `backups.key` in `config/database.ts`.

**Keep a copy of the key somewhere other than the backups and the server**, such as a password manager. A dump cannot be restored without the key it was made with, and a key that lives only on the server is lost with it.

- Dumps are encrypted with AES-256-GCM, in frames of up to 64 KiB that are each authenticated. A dump that was cut short, reordered or changed by one bit fails to decrypt, rather than restoring something else.
- The manifest and `db:backup` show the key's id, which is not the key. A restore with another key names both ids instead of reporting a corrupt file.
- `db:restore` and `db:restore-test` decrypt with the same `DB_BACKUP_KEY`. Dumps taken before you set a key still restore without one.
- After you replace the key, older dumps still need the old one. Keep it until they have aged out of retention, here and offsite.

`backups.encrypt: true` makes a missing key an error instead of a plaintext dump. A [compliance profile](#under-a-compliance-profile) turns it on.

## Copying dumps offsite

Every dump is written first to the same disk as the database it came from. That survives a bad migration. It does not survive losing the instance. A destination is where each dump is copied once it exists:

```ts
// config/database.ts
backups: {
  destination: env.DB_BACKUP_DESTINATION || 'disk://backups',
},
```

| Form | Where the dump goes |
| --- | --- |
| `disk://name/prefix` | A disk from `config/filesystems.ts`, by name. The scaffolded `config/cloud.ts` provisions an encrypted, versioned `backups` bucket, so `disk://backups` usually needs no new secrets. |
| `s3://bucket/prefix` | The bucket you name, and no other. It is reached with the region, endpoint and credentials of `s3` in `config/filesystems.ts`; that disk's own bucket and key prefix are not used, so the app needs no `AWS_S3_BUCKET` for this. For a bucket in another region than `s3`, name it under `disks` and use `disk://name`. With no credentials configured, the ambient ones are used, such as an EC2 instance profile. |

A local path is not accepted. `--out` already writes locally, and a second directory on the same machine is still one disk failure from nothing.

Each dump's manifest is copied after the dump, so the destination never holds a manifest without its dump. Restore-test receipts are copied there too, under `receipts/`. To restore from the offsite copy, download the dump into the backups directory and pass its name to `db:restore`, or pass its absolute path.

Without a destination, `db:backup` says so on every run, and `buddy doctor` keeps warning while the database is on the compute instance:

```
⚠ Database backups   postgres is provisioned on the compute instance …
                     The dumps `buddy deploy` takes before each migration land
                     on that same disk: they survive a bad migration, not the
                     loss of the instance.
```

`backups.requireDestination: true` makes a production backup (`APP_ENV=production`) with no destination an error. A compliance profile turns it on.

## Restoring

```bash
./buddy db:restore                                   # the newest dump
./buddy db:restore 2026-08-13T09-00-00-000.sqlite.sqlite
./buddy db:restore --force                           # no prompt
```

Without `--force` you are asked to confirm, and a non-interactive shell counts as "no" rather than as "yes".

For SQLite the database being replaced is moved aside as `<name>.replaced-<timestamp>` rather than overwritten, so restoring the wrong dump is itself recoverable.

An encrypted dump needs `DB_BACKUP_KEY` set to the key it was made with.

A backup nobody has ever restored is a hypothesis. `db:restore-test` restores one without touching the live database.

## Testing a restore

```bash
./buddy db:restore-test
./buddy db:restore-test --json   # print the receipt
```

```text
Restore test passed: 2026-08-13T09-00-00-000.postgres.sql.gz.enc restored into app_restore_test, 2 tables and 10015 rows as recorded, in 3.2s.
Receipt: /var/www/<slug>-shared/backups/receipts/2026-09-01T05-00-00-000.json, copied to s3://acme-backups/receipts/2026-09-01T05-00-00-000.json
```

1. It takes the newest dump in the backups directory that has a manifest.
2. It checks the dump's SHA-256 against the manifest, so a dump changed after it was written fails here.
3. It restores the dump into a scratch database. For Postgres and MySQL that is `<database>_restore_test`, or the name in `backups.restoreTestDatabase`. SQLite restores into a file of that name in the backups directory.
4. It counts the rows of every table and compares them with the counts in the manifest.
5. It drops the scratch database, whether or not the test passed.
6. It writes a receipt to `receipts/` in the backups directory, named for when the test ran, and copies it to the destination.

The live database is never restored into: a scratch name equal to it is refused. On Postgres and MySQL, the app's database user needs the right to create and drop a database (`CREATEDB` on Postgres). On Postgres the scratch database is created and dropped over a connection to the live one, so the user needs no access to any other database.

The command exits 1 when the test fails or cannot run, so a scheduled test that fails is a failed job. A test that ran writes its receipt either way:

```json
{
  "version": 1,
  "testedAt": "2026-09-01T05:00:00.000Z",
  "passed": false,
  "file": "2026-08-31T02-30-00-000.postgres.sql.gz.enc",
  "createdAt": "2026-08-31T02:30:00.000Z",
  "engine": "postgres",
  "database": "app",
  "scratch": "app_restore_test",
  "checksum": true,
  "encrypted": true,
  "keyId": "42e18bdbc32c5565",
  "tables": {
    "public.orders": { "backup": 8811, "restored": 8810 },
    "public.users": { "backup": 1204, "restored": 1204 }
  },
  "problems": ["public.orders: 8811 rows in the backup, 8810 after the restore."],
  "seconds": 3.4
}
```

A passing test shows that the dump decrypts, loads into the engine, and holds as many rows in each table as the database did when the dump was taken. It does not compare the values in those rows, and it restores the copy on the server, not the one at the destination.

## On a schedule

```ts
// config/database.ts
backups: {
  schedule: true,     // db:backup every day at 02:30
  restoreTest: true,  // db:restore-test on the first of every month at 05:00
},
```

The scheduler runs them as `buddy db:backup` and `buddy db:restore-test`, so a scheduled dump is exactly the one you would take by hand: encrypted, with its manifest, and copied offsite. If `app/Scheduler.ts` already runs either command, yours keeps its own timing and nothing is added.

`buddy deploy` starts the scheduler on the server when either setting is on, even if `app/Scheduler.ts` schedules nothing itself.

## Under a compliance profile

The `soc2` and `hipaa` [compliance profiles](/compliance/profile) turn on all four settings:

| Setting | With it on |
| --- | --- |
| `backups.encrypt` | `db:backup` fails without a backup key, rather than write a plaintext dump. |
| `backups.requireDestination` | In production, `db:backup` fails without a destination, rather than keep the dump only on the instance. |
| `backups.schedule` | A backup every day. |
| `backups.restoreTest` | A restore test every month. |

A setting in `config/database.ts` wins over the profile, `false` included. The profile schedules backups only where the app is deployed: not where `APP_ENV` is `local`, `dev`, `development`, `test` or `testing`, or unset, so `buddy dev` on a laptop does not back up every night. Setting `schedule` or `restoreTest` to `true` yourself applies everywhere.

`buddy deploy` checks these settings against the release's own environment before it uploads anything. A release with no backup key, a key that does not parse, or, in production, no destination is refused, instead of failing at its pre-migration dump on the server.

`buddy compliance:check` reports the backup key, the newest dump and the newest restore test. See [Backups](/compliance/backups) for what each gives an auditor.

## What gets dumped

| Engine | Tool | Notes |
| --- | --- | --- |
| SQLite | built in | `VACUUM INTO`, not a file copy - a copy can miss writes that are still only in the WAL. |
| Postgres | `pg_dump` | `--no-owner --no-acl`, so the dump restores onto a fresh box. |
| MySQL / MariaDB | `mysqldump` | `--single-transaction`, so InnoDB tables are consistent with each other. |
| Vitess | none | A logical dump through a vtgate does not restore a sharded keyspace. Snapshot at the storage layer instead. |
| DynamoDB | none | Not a database on your disk. |

Connections are made as your **application's** database user, for the one database it owns. No superuser is involved. Passwords are passed through the environment, never on the command line, so they do not appear in `ps`.

## See also

- [Backups](/compliance/backups) - what these commands give a SOC 2 or HIPAA audit
- [Migrate](/guide/buddy/migrate) - the command these dumps run ahead of
- [Deploy](/guide/buddy/deploy) - where the automatic dump is inserted
- [Command Reference](/guide/buddy/commands) - every flag, generated from the registry
