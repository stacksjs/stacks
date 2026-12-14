# TLS to the database server

`resolveDatabaseTls({ driver, host })` in
`storage/framework/core/database/src/tls.ts` decides TLS for every connection
to MySQL, Postgres, SingleStore or Vitess: the app's own, its read replicas,
the migration runner, the connection `ensure-database.ts` opens to create the
database, and the dump tools of `buddy db:backup` (see
[Database backups](BACKUPS.md)).
`DB_SSL` of `'true'` or `'1'` turns it on. Under a compliance profile where the
app is deployed (`deployedComplianceProfile()` from `@stacksjs/config`), a
server on another host gets TLS with `DB_SSL` unset, and any other `DB_SSL` is
a `refusal` while `ssl` stays `true`, so no path falls back to plaintext.
`assertDatabaseTls()` throws the refusal at the first query; `buddy serve` and
the server image call `assertDatabaseTlsAtBoot()`, which waits for the app's
config, before they listen. Loopback hosts and Unix sockets are never asked
for TLS by the profile. TLS here encrypts without checking the server's
certificate (#3616).
