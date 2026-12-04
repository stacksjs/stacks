---
title: Backups
description: What SOC 2 and HIPAA ask of database backups, and how a Stacks app meets it - encrypted dumps, an offsite copy, a daily schedule, and a monthly restore test with a dated receipt.
---
# Backups

SOC 2 and HIPAA both ask the same three things of backups: that they exist, that they would survive losing the system they came from, and that someone has shown they restore. HIPAA adds that the data in them is protected like the data in the database. Under a [compliance profile](/compliance/profile), a Stacks app does all of it with one key and one destination:

```bash
./buddy db:backup-key | ./buddy env:set DB_BACKUP_KEY --stdin --file .env.production
```

```ts
// config/database.ts
backups: {
  destination: env.DB_BACKUP_DESTINATION || 'disk://backups',
},
```

Deploy, and the server takes an encrypted dump every night, copies it offsite, and restores the newest one into a scratch database on the first of every month to check it.

The commands themselves are covered in [Database Backups](/guide/buddy/db). This page is about what they give an audit.

## What the standards ask

| Requirement | SOC 2 | HIPAA | What does it in Stacks |
| --- | --- | --- | --- |
| Backups are taken | A1.2 | 164.308(a)(7)(ii)(A), data backup plan | `buddy db:backup` every day at 02:30 |
| Backups survive losing the system | A1.2 | 164.308(a)(7)(ii)(A) | each dump copied to `backups.destination` |
| Recovery is tested | A1.3 | 164.308(a)(7)(ii)(D), testing and revision | `buddy db:restore-test` on the first of every month |
| Backups are encrypted at rest and in transit | CC6.1, CC6.7 | 164.312(a)(2)(iv), 164.312(e)(2)(ii) | every dump encrypted with the backup key before it is written |

## What the profile turns on

The `soc2` and `hipaa` profiles set the same four switches. Each is a setting under `backups` in `config/database.ts`, and an app that sets one itself keeps its own value, `false` included.

| Setting | Under a profile | Without a profile |
| --- | --- | --- |
| `encrypt` | `db:backup` fails without a backup key, rather than write a plaintext dump. | A key encrypts dumps when one is set. Without one, dumps are plaintext. |
| `requireDestination` | In production (`APP_ENV=production`), `db:backup` fails without an offsite destination. | A destination is used when one is set. |
| `schedule` | A backup every day at 02:30, where the app is deployed. | No scheduled backup. |
| `restoreTest` | A restore test on the first of every month at 05:00, where the app is deployed. | No scheduled test. |

"Where the app is deployed" means an `APP_ENV` other than `local`, `dev`, `development`, `test` or `testing`. A developer's machine runs the scheduler under `buddy dev` and does not need a nightly dump of its database.

`buddy deploy` holds a release to the same rules before it uploads anything. A release with no backup key, a key that does not parse, or, in production, no destination is refused with the reason, rather than failing at its pre-migration dump on the server.

## Setting it up

1. **Make a backup key**, and put it in the production env:

   ```bash
   ./buddy db:backup-key | ./buddy env:set DB_BACKUP_KEY --stdin --file .env.production
   ```

   Keep a copy of the key outside the server and the backups, such as in a password manager that more than one person can open. Without the key, every dump is unreadable, to an attacker and to you.

2. **Set a destination.** `disk://backups` uses the encrypted, versioned `backups` bucket the scaffolded `config/cloud.ts` provisions. Any disk from `config/filesystems.ts` or an `s3://bucket/prefix` works too. Give the bucket versioning, or object lock, so a deleted or overwritten dump can be recovered, and a lifecycle rule for how long dumps are kept there.

3. **Let the database user create a database.** The restore test restores into a scratch database beside the live one and drops it afterwards. On Postgres the user needs `CREATEDB`; on MySQL, the right to create and drop the scratch database. To use a name other than `<database>_restore_test`, set `backups.restoreTestDatabase`.

4. **Deploy.** The deploy starts the scheduler on the server, which takes the first scheduled backup that night.

Then run the first restore test yourself, rather than wait for the first of the month:

```bash
./buddy db:backup && ./buddy db:restore-test
```

## The evidence

Each of these is a file an auditor can read, and each is copied to the destination beside the dumps:

- **A manifest beside every dump**: the database, when the dump was taken, its size, its SHA-256, the id of the key that encrypted it, and the rows of every table.
- **A receipt for every restore test**, in `receipts/`, named for when it ran: which dump was restored, whether its checksum matched, each table's rows in the backup and after the restore, and what failed, if anything. A failed test writes a receipt too, and exits 1, so the scheduler records a failed job.

`buddy compliance:check` reads them:

```text
  pass    backups            Database backups are copied offsite [A1.2]
  pass    backup-encryption  Database dumps are encrypted before they are written [CC6.1, CC6.7]
  pass    backup-recent      A database backup was taken in the last day [A1.2]
  pass    restore-test       A backup was restored and checked in the last month [A1.3]
```

`backup-recent` passes when the newest manifest is under 26 hours old, so a dump that took longer one night still passes. `restore-test` passes when the newest receipt passed and is under 32 days old. Both are left for a person to confirm, rather than failed, where the backups directory holds no manifest or no receipt, as on a laptop. Run the check on the server that keeps the backups to get the answer from the files:

```bash
./buddy compliance:check --json > compliance-2026-09.json
```

See [Compliance Check](/guide/buddy/compliance) for every check.

## What a restore test proves

A passing receipt shows that the newest dump on the server:

- is the file that was written, byte for byte, by its checksum;
- decrypts with the key you have, every frame authenticated;
- loads into the database engine without an error;
- holds as many rows in every table as the database had when the dump was taken.

It does not compare the values in those rows, and it restores the copy on the server rather than the one at the destination. To test the offsite copy, download a dump and its manifest from the destination into an empty directory and point the test at it:

```bash
./buddy db:restore-test --out /tmp/offsite-drill
```

Do that as part of a recovery drill, at least once a year.

## What is still yours

The backups are evidence of a control. The standards also ask for things only your team can write or do:

- **Recovery objectives.** How much data you can lose (a day, with a nightly backup) and how long a restore may take. Each restore-test receipt records how long the test took, in `seconds`, which is a floor for a real restore.
- **A disaster recovery plan** (HIPAA 164.308(a)(7)(ii)(B)): who restores, from where, onto what, and how you reach them.
- **The key's custody.** Who holds a copy, and what happens when one of them leaves. Replacing the key does not re-encrypt old dumps, so keep the old key until those have aged out.
- **The destination's account.** Who can delete from the bucket, whether it is in another region or another account, and how long it keeps a dump.

## See also

- [Database Backups](/guide/buddy/db) - every command and setting
- [Compliance Profile](/compliance/profile) - what else a profile turns on
- [Compliance Check](/guide/buddy/compliance) - the report an auditor reads
