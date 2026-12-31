import type { CLI } from '@stacksjs/types'

/**
 * Lazy Command Registry
 *
 * This module provides lazy loading for Buddy commands to optimize cold start performance.
 * Commands are only loaded when actually needed, reducing initial bundle size and startup time.
 */

interface CommandLoader {
  path: string
  load: () => Promise<Record<string, unknown>>
  exportName: string
}

export async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timeoutId: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timeoutId = setTimeout(() => reject(new Error('timeout')), ms)
  })

  try {
    return await Promise.race([work, deadline])
  }
  finally {
    if (timeoutId !== undefined)
      clearTimeout(timeoutId)
  }
}

// Map of command names to their lazy loaders
const commandRegistry: Record<string, CommandLoader> = {
  'about': { path: './commands/about.ts', load: () => import('./commands/about.ts'), exportName: 'about' },
  'add': { path: './commands/add.ts', load: () => import('./commands/add.ts'), exportName: 'add' },
  'ai:access': { path: './commands/ai-access.ts', load: () => import('./commands/ai-access.ts'), exportName: 'aiAccess' },
  'ai:context': { path: './commands/ai-context.ts', load: () => import('./commands/ai-context.ts'), exportName: 'aiContext' },
  'auth': { path: './commands/auth.ts', load: () => import('./commands/auth.ts'), exportName: 'auth' },
  // First-party API keys live with the rest of auth (stacksjs/stacks#3555).
  'make:api-key': { path: './commands/auth.ts', load: () => import('./commands/auth.ts'), exportName: 'auth' },
  'cdn:purge': { path: './commands/cdn.ts', load: () => import('./commands/cdn.ts'), exportName: 'cdn' },
  'webhooks:prune': { path: './commands/webhooks.ts', load: () => import('./commands/webhooks.ts'), exportName: 'webhooks' },
  'api-key:revoke': { path: './commands/auth.ts', load: () => import('./commands/auth.ts'), exportName: 'auth' },
  'bench': { path: './commands/bench.ts', load: () => import('./commands/bench.ts'), exportName: 'bench' },
  'build': { path: './commands/build.ts', load: () => import('./commands/build.ts'), exportName: 'build' },
  'prod': { path: './commands/build.ts', load: () => import('./commands/build.ts'), exportName: 'build' },
  'cache:clear': { path: './commands/cache.ts', load: () => import('./commands/cache.ts'), exportName: 'cacheCommands' },
  'cache:forget': { path: './commands/cache.ts', load: () => import('./commands/cache.ts'), exportName: 'cacheCommands' },
  'cache:prune': { path: './commands/cache.ts', load: () => import('./commands/cache.ts'), exportName: 'cacheCommands' },
  'images:generate': { path: './commands/generate.ts', load: () => import('./commands/generate.ts'), exportName: 'generate' },
  'generate:routes': { path: './commands/generate.ts', load: () => import('./commands/generate.ts'), exportName: 'generate' },
  'generate:docker': { path: './commands/generate.ts', load: () => import('./commands/generate.ts'), exportName: 'generate' },
  'cd': { path: './commands/cd.ts', load: () => import('./commands/cd.ts'), exportName: 'cd' },
  // Machine-level: buddy in the background, and a project's admin panel from anywhere.
  'daemon': { path: './commands/daemon.ts', load: () => import('./commands/daemon.ts'), exportName: 'daemon' },
  'admin': { path: './commands/dashboard.ts', load: () => import('./commands/dashboard.ts'), exportName: 'dashboard' },
  'admin:setup': { path: './commands/dashboard.ts', load: () => import('./commands/dashboard.ts'), exportName: 'dashboard' },
  'dashboard': { path: './commands/dashboard.ts', load: () => import('./commands/dashboard.ts'), exportName: 'dashboard' },
  'dashboard:setup': { path: './commands/dashboard.ts', load: () => import('./commands/dashboard.ts'), exportName: 'dashboard' },
  'changelog': { path: './commands/changelog.ts', load: () => import('./commands/changelog.ts'), exportName: 'changelog' },
  'clean': { path: './commands/clean.ts', load: () => import('./commands/clean.ts'), exportName: 'clean' },
  'cloud': { path: './commands/cloud.ts', load: () => import('./commands/cloud.ts'), exportName: 'cloud' },
  'commit': { path: './commands/commit.ts', load: () => import('./commands/commit.ts'), exportName: 'commit' },
  'completion': { path: './commands/completion.ts', load: () => import('./commands/completion.ts'), exportName: 'completion' },
  'config:cache': { path: './commands/config-cli.ts', load: () => import('./commands/config-cli.ts'), exportName: 'configCli' },
  'config:clear': { path: './commands/config-cli.ts', load: () => import('./commands/config-cli.ts'), exportName: 'configCli' },
  'config:show': { path: './commands/config-cli.ts', load: () => import('./commands/config-cli.ts'), exportName: 'configCli' },
  'config:migrate': { path: './commands/config-migrate.ts', load: () => import('./commands/config-migrate.ts'), exportName: 'configMigrate' },
  'configure': { path: './commands/configure.ts', load: () => import('./commands/configure.ts'), exportName: 'configure' },
  'create': { path: './commands/create.ts', load: () => import('./commands/create.ts'), exportName: 'create' },
  // create.ts registers the command as `new [name]`.
  'new': { path: './commands/create.ts', load: () => import('./commands/create.ts'), exportName: 'create' },
  'deploy': { path: './commands/deploy-cli.ts', load: () => import('./commands/deploy-cli.ts'), exportName: 'deploy' },
  'deploy:rollback': { path: './commands/deploy-cli.ts', load: () => import('./commands/deploy-cli.ts'), exportName: 'deploy' },
  'dev': { path: './commands/dev.ts', load: () => import('./commands/dev.ts'), exportName: 'dev' },
  'desktop:apple': { path: './commands/desktop-apple.ts', load: () => import('./commands/desktop-apple.ts'), exportName: 'desktopApple' },
  'desktop:keygen': { path: './commands/desktop-release.ts', load: () => import('./commands/desktop-release.ts'), exportName: 'desktopRelease' },
  'desktop:verify': { path: './commands/desktop-release.ts', load: () => import('./commands/desktop-release.ts'), exportName: 'desktopRelease' },
  'release:desktop': { path: './commands/desktop-release.ts', load: () => import('./commands/desktop-release.ts'), exportName: 'desktopRelease' },
  'desktop:probe': { path: './commands/desktop-probe.ts', load: () => import('./commands/desktop-probe.ts'), exportName: 'desktopProbe' },
  'integrations:probe': { path: './commands/integrations-probe.ts', load: () => import('./commands/integrations-probe.ts'), exportName: 'integrationsProbe' },
  'dns': { path: './commands/dns.ts', load: () => import('./commands/dns.ts'), exportName: 'dns' },
  'dns:pull': { path: './commands/dns.ts', load: () => import('./commands/dns.ts'), exportName: 'dns' },
  'dns:diff': { path: './commands/dns.ts', load: () => import('./commands/dns.ts'), exportName: 'dns' },
  'dns:sync': { path: './commands/dns.ts', load: () => import('./commands/dns.ts'), exportName: 'dns' },
  'doctor': { path: './commands/doctor.ts', load: () => import('./commands/doctor.ts'), exportName: 'doctor' },
  'domains': { path: './commands/domains.ts', load: () => import('./commands/domains.ts'), exportName: 'domains' },
  'email': { path: './commands/email.ts', load: () => import('./commands/email.ts'), exportName: 'email' },
  'env': { path: './commands/env.ts', load: () => import('./commands/env.ts'), exportName: 'env' },
  'env:diff': { path: './commands/env.ts', load: () => import('./commands/env.ts'), exportName: 'env' },
  'event:list': { path: './commands/events.ts', load: () => import('./commands/events.ts'), exportName: 'events' },
  'ops:fim-audit': { path: './commands/ops-security.ts', load: () => import('./commands/ops-security.ts'), exportName: 'opsSecurity' },
  'ops:sbom-export': { path: './commands/ops-security.ts', load: () => import('./commands/ops-security.ts'), exportName: 'opsSecurity' },
  'ops:deps-audit': { path: './commands/ops-security.ts', load: () => import('./commands/ops-security.ts'), exportName: 'opsSecurity' },
  'ops:sunset-audit': { path: './commands/ops-security.ts', load: () => import('./commands/ops-security.ts'), exportName: 'opsSecurity' },
  'extension:init': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  'extension:build': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  'extension:package': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  'extension:publish': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  'extension:status': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  'extension:previews': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  'extension:safari': { path: './commands/extension.ts', load: () => import('./commands/extension.ts'), exportName: 'extension' },
  // Feature flag kill-switch commands
  'feature:kill': { path: './commands/feature-flags.ts', load: () => import('./commands/feature-flags.ts'), exportName: 'featureFlagCommands' },
  'feature:unkill': { path: './commands/feature-flags.ts', load: () => import('./commands/feature-flags.ts'), exportName: 'featureFlagCommands' },
  // Feature install / uninstall — single file registers all pairs.
  'features': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'forms:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'forms:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'admin:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'admin:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'dashboard:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'dashboard:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'commerce:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'commerce:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  // Catalog import from Shopify / WooCommerce (stacksjs/stacks#1319, #1320).
  'commerce:import': { path: './commands/commerce-import.ts', load: () => import('./commands/commerce-import.ts'), exportName: 'commerceImport' },
  'cms:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'cms:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'marketing:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'marketing:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'monitoring:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'monitoring:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'realtime:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'realtime:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'queue:install': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'queue:uninstall': { path: './commands/features.ts', load: () => import('./commands/features.ts'), exportName: 'features' },
  'db:backup': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  // db.ts also registers the list and restore halves, the restore test, the backup key and the inspection commands.
  'db:backups': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:restore': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:backup-key': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:restore-test': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:verify-backup': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:show': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:table': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:monitor': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'db:wipe': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  'schema:dump': { path: './commands/db.ts', load: () => import('./commands/db.ts'), exportName: 'db' },
  // migrate/fresh/seed aliases under the db: prefix
  'db:migrate': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'db:fresh': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'db:seed': { path: './commands/seed.ts', load: () => import('./commands/seed.ts'), exportName: 'seed' },

  // The uploaded-files half of backups (stacksjs/stacks#269); `db:*` above is
  // the data half. Deliberately separate artifacts: a dump and the uploads it
  // references are restored independently.
  'storage:backup': { path: './commands/storage-backup.ts', load: () => import('./commands/storage-backup.ts'), exportName: 'storageBackup' },
  'storage:backups': { path: './commands/storage-backup.ts', load: () => import('./commands/storage-backup.ts'), exportName: 'storageBackup' },
  'storage:restore': { path: './commands/storage-backup.ts', load: () => import('./commands/storage-backup.ts'), exportName: 'storageBackup' },
  'storage:link': { path: './commands/storage-backup.ts', load: () => import('./commands/storage-backup.ts'), exportName: 'storageBackup' },
  // Revocable links an external reviewer files feedback through, without an
  // account (stacksjs/stacks#2872).
  'feedback:invite': { path: './commands/feedback.ts', load: () => import('./commands/feedback.ts'), exportName: 'feedback' },
  'feedback:tokens': { path: './commands/feedback.ts', load: () => import('./commands/feedback.ts'), exportName: 'feedback' },
  'feedback:revoke': { path: './commands/feedback.ts', load: () => import('./commands/feedback.ts'), exportName: 'feedback' },
  // Social identities and the one consent flow that cannot be prepared in
  // `.env` (stacksjs/stacks#2873).
  'socials:identities': { path: './commands/socials.ts', load: () => import('./commands/socials.ts'), exportName: 'socials' },
  'socials:authorize': { path: './commands/socials.ts', load: () => import('./commands/socials.ts'), exportName: 'socials' },
  'fresh': { path: './commands/fresh.ts', load: () => import('./commands/fresh.ts'), exportName: 'fresh' },
  'generate': { path: './commands/generate.ts', load: () => import('./commands/generate.ts'), exportName: 'generate' },
  // Data-subject requests and the processing register (stacksjs/stacks#365).
  'gdpr:export': { path: './commands/gdpr.ts', load: () => import('./commands/gdpr.ts'), exportName: 'gdpr' },
  'gdpr:erase': { path: './commands/gdpr.ts', load: () => import('./commands/gdpr.ts'), exportName: 'gdpr' },
  'gdpr:prune': { path: './commands/gdpr.ts', load: () => import('./commands/gdpr.ts'), exportName: 'gdpr' },
  'gdpr:register': { path: './commands/gdpr.ts', load: () => import('./commands/gdpr.ts'), exportName: 'gdpr' },
  'health': { path: './commands/health.ts', load: () => import('./commands/health.ts'), exportName: 'health' },
  'protect': { path: './commands/protect.ts', load: () => import('./commands/protect.ts'), exportName: 'protect' },
  'protect:link': { path: './commands/protect.ts', load: () => import('./commands/protect.ts'), exportName: 'protect' },
  'hq:connect': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'support:install': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'support:doctor': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'support:import': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'support:sync-docs': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'support:verify': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'hq:status': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'hq:sync': { path: './commands/hq.ts', load: () => import('./commands/hq.ts'), exportName: 'hq' },
  'http': { path: './commands/http.ts', load: () => import('./commands/http.ts'), exportName: 'http' },
  'install': { path: './commands/install.ts', load: () => import('./commands/install.ts'), exportName: 'install' },
  'key': { path: './commands/key.ts', load: () => import('./commands/key.ts'), exportName: 'key' },
  'lang:check': { path: './commands/lang.ts', load: () => import('./commands/lang.ts'), exportName: 'lang' },
  'lang:publish': { path: './commands/lang.ts', load: () => import('./commands/lang.ts'), exportName: 'lang' },
  'license': { path: './commands/license.ts', load: () => import('./commands/license.ts'), exportName: 'license' },
  'license:keygen': { path: './commands/license.ts', load: () => import('./commands/license.ts'), exportName: 'license' },
  'lint': { path: './commands/lint.ts', load: () => import('./commands/lint.ts'), exportName: 'lint' },
  // lint.ts also registers the `format` pair (pickier formatter).
  'format': { path: './commands/lint.ts', load: () => import('./commands/lint.ts'), exportName: 'lint' },
  'format:check': { path: './commands/lint.ts', load: () => import('./commands/lint.ts'), exportName: 'lint' },
  'libs': { path: './commands/libs.ts', load: () => import('./commands/libs.ts'), exportName: 'libs' },
  'libraries': { path: './commands/libs.ts', load: () => import('./commands/libs.ts'), exportName: 'libs' },
  'list': { path: './commands/list.ts', load: () => import('./commands/list.ts'), exportName: 'list' },
  'mail': { path: './commands/mail.ts', load: () => import('./commands/mail.ts'), exportName: 'mailCommands' },
  'mail:preview': { path: './commands/mail.ts', load: () => import('./commands/mail.ts'), exportName: 'mailCommands' },
  'maintenance': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  'down': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  'up': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  'status': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  // maintenance.ts also registers the coming-soon pair and `launch`.
  'coming-soon': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  'coming-soon:status': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  'launch': { path: './commands/maintenance.ts', load: () => import('./commands/maintenance.ts'), exportName: 'maintenance' },
  'make': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:event': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:listener': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:seeder': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:test': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:controller': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:observer': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:rule': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:validator': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:channel': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:exception': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:enum': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'make:cast': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  // make.ts also registers `scaffold:crud`.
  'scaffold:crud': { path: './commands/make.ts', load: () => import('./commands/make.ts'), exportName: 'make' },
  'marketplace:search': { path: './commands/marketplace.ts', load: () => import('./commands/marketplace.ts'), exportName: 'marketplace' },
  'marketplace:install': { path: './commands/marketplace.ts', load: () => import('./commands/marketplace.ts'), exportName: 'marketplace' },
  'marketplace:verify-license': { path: './commands/marketplace.ts', load: () => import('./commands/marketplace.ts'), exportName: 'marketplace' },
  'mcp': { path: './commands/mcp.ts', load: () => import('./commands/mcp.ts'), exportName: 'mcp' },
  'migrate': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:fresh': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:verify-models': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:rollback': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:refresh': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:reset': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:switch': { path: './commands/migrate.ts', load: () => import('./commands/migrate.ts'), exportName: 'migrate' },
  'migrate:project': { path: './commands/migrate-project.ts', load: () => import('./commands/migrate-project.ts'), exportName: 'migrateProject' },
  'model:show': { path: './commands/model.ts', load: () => import('./commands/model.ts'), exportName: 'model' },
  'model:prune': { path: './commands/model.ts', load: () => import('./commands/model.ts'), exportName: 'model' },
  'optimize': { path: './commands/optimize.ts', load: () => import('./commands/optimize.ts'), exportName: 'optimize' },
  'optimize:clear': { path: './commands/optimize.ts', load: () => import('./commands/optimize.ts'), exportName: 'optimize' },
  'outdated': { path: './commands/outdated.ts', load: () => import('./commands/outdated.ts'), exportName: 'outdated' },
  'package': { path: './commands/package.ts', load: () => import('./commands/package.ts'), exportName: 'packageCommands' },
  'phone': { path: './commands/phone.ts', load: () => import('./commands/phone.ts'), exportName: 'phone' },
  'ports': { path: './commands/ports.ts', load: () => import('./commands/ports.ts'), exportName: 'ports' },
  'access:review': { path: './commands/access-review.ts', load: () => import('./commands/access-review.ts'), exportName: 'accessReviewCommand' },
  'audit-log:verify': { path: './commands/audit-log.ts', load: () => import('./commands/audit-log.ts'), exportName: 'auditLog' },
  'audit-log:export': { path: './commands/audit-log.ts', load: () => import('./commands/audit-log.ts'), exportName: 'auditLog' },
  'audit-log:prune': { path: './commands/audit-log.ts', load: () => import('./commands/audit-log.ts'), exportName: 'auditLog' },
  'compliance:check': { path: './commands/compliance.ts', load: () => import('./commands/compliance.ts'), exportName: 'compliance' },
  'security:scan': { path: './commands/security.ts', load: () => import('./commands/security.ts'), exportName: 'security' },
  'security:audit': { path: './commands/security.ts', load: () => import('./commands/security.ts'), exportName: 'security' },
  'audit': { path: './commands/security.ts', load: () => import('./commands/security.ts'), exportName: 'security' },
  'server:flash': { path: './commands/server.ts', load: () => import('./commands/server.ts'), exportName: 'server' },
  'server:first-boot': { path: './commands/server.ts', load: () => import('./commands/server.ts'), exportName: 'server' },
  'server:doctor': { path: './commands/server.ts', load: () => import('./commands/server.ts'), exportName: 'server' },
  'server:setup': { path: './commands/server.ts', load: () => import('./commands/server.ts'), exportName: 'server' },
  'server:trust': { path: './commands/server.ts', load: () => import('./commands/server.ts'), exportName: 'server' },
  'link:core': { path: './commands/link.ts', load: () => import('./commands/link.ts'), exportName: 'link' },
  'comments:list': { path: './commands/comments.ts', load: () => import('./commands/comments.ts'), exportName: 'commentsCommands' },
  'comments:approve': { path: './commands/comments.ts', load: () => import('./commands/comments.ts'), exportName: 'commentsCommands' },
  'comments:reject': { path: './commands/comments.ts', load: () => import('./commands/comments.ts'), exportName: 'commentsCommands' },
  'comments:delete': { path: './commands/comments.ts', load: () => import('./commands/comments.ts'), exportName: 'commentsCommands' },
  'user:add': { path: './commands/user.ts', load: () => import('./commands/user.ts'), exportName: 'user' },
  'user:list': { path: './commands/user.ts', load: () => import('./commands/user.ts'), exportName: 'user' },
  'user:disable': { path: './commands/user.ts', load: () => import('./commands/user.ts'), exportName: 'user' },
  'user:enable': { path: './commands/user.ts', load: () => import('./commands/user.ts'), exportName: 'user' },
  'user:audit': { path: './commands/user.ts', load: () => import('./commands/user.ts'), exportName: 'user' },
  'unlink:core': { path: './commands/link.ts', load: () => import('./commands/link.ts'), exportName: 'link' },
  'prepublish': { path: './commands/prepublish.ts', load: () => import('./commands/prepublish.ts'), exportName: 'prepublish' },
  'projects': { path: './commands/projects.ts', load: () => import('./commands/projects.ts'), exportName: 'projects' },
  'tray': { path: './commands/tray.ts', load: () => import('./commands/tray.ts'), exportName: 'tray' },
  'publish': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:model': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:controller': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:middleware': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:action': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:component': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:view': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:core': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'core:status': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'publish:defaults': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  // publish.ts registers every unpublish:* command.
  'unpublish': { path: './commands/publish.ts', load: () => import('./commands/publish.ts'), exportName: 'publish' },
  'queue': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'queue:forget': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'queue:prune-failed': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'queue:restart': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'queue:prune-batches': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'queue:batches': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'queue:batch-cancel': { path: './commands/queue.ts', load: () => import('./commands/queue.ts'), exportName: 'queue' },
  'release': { path: './commands/release.ts', load: () => import('./commands/release.ts'), exportName: 'release' },
  'route': { path: './commands/route.ts', load: () => import('./commands/route.ts'), exportName: 'route' },
  'route:cache': { path: './commands/route.ts', load: () => import('./commands/route.ts'), exportName: 'route' },
  'route:clear': { path: './commands/route.ts', load: () => import('./commands/route.ts'), exportName: 'route' },
  'saas': { path: './commands/saas.ts', load: () => import('./commands/saas.ts'), exportName: 'saas' },
  // saas.ts registers the command as `stripe:setup`.
  'stripe:setup': { path: './commands/saas.ts', load: () => import('./commands/saas.ts'), exportName: 'saas' },
  'schedule': { path: './commands/schedule.ts', load: () => import('./commands/schedule.ts'), exportName: 'schedule' },
  'schedule:test': { path: './commands/schedule.ts', load: () => import('./commands/schedule.ts'), exportName: 'schedule' },
  'schedule:interrupt': { path: './commands/schedule.ts', load: () => import('./commands/schedule.ts'), exportName: 'schedule' },
  'search': { path: './commands/search.ts', load: () => import('./commands/search.ts'), exportName: 'search' },
  // search.ts also registers the `search-engine` pair.
  'search-engine:update': { path: './commands/search.ts', load: () => import('./commands/search.ts'), exportName: 'search' },
  'search-engine:settings': { path: './commands/search.ts', load: () => import('./commands/search.ts'), exportName: 'search' },
  'screenshot': { path: './commands/screenshot.ts', load: () => import('./commands/screenshot.ts'), exportName: 'screenshot' },
  'seed': { path: './commands/seed.ts', load: () => import('./commands/seed.ts'), exportName: 'seed' },
  // `seed:roles` alias also lazy-loads commands/seed.ts (which registers
  // both `seed` and `seed:roles` subcommands when its exported `seed()`
  // function runs). Single export, two callable commands.
  'seed:roles': { path: './commands/seed.ts', load: () => import('./commands/seed.ts'), exportName: 'seed' },
  'roles:seed': { path: './commands/seed.ts', load: () => import('./commands/seed.ts'), exportName: 'seed' },
  'seed:admins': { path: './commands/seed.ts', load: () => import('./commands/seed.ts'), exportName: 'seed' },
  'admins:seed': { path: './commands/seed.ts', load: () => import('./commands/seed.ts'), exportName: 'seed' },
  'preview': { path: './commands/serve.ts', load: () => import('./commands/serve.ts'), exportName: 'preview' },
  'serve': { path: './commands/serve.ts', load: () => import('./commands/serve.ts'), exportName: 'serve' },
  'serve:api': { path: './commands/serve.ts', load: () => import('./commands/serve.ts'), exportName: 'serveApi' },
  'workflow:setup': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:step': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:check-credentials': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:release-state': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:runs': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:show': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:run': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'workflow:artifacts': { path: './commands/workflow.ts', load: () => import('./commands/workflow.ts'), exportName: 'workflow' },
  'setup': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'ensure': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  // setup.ts registers the whole `setup:*` family.
  'setup:ai': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'setup:ssl': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'setup:ios': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'setup:react': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'setup:svelte': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'setup:oh-my-zsh': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'upgrade:oh-my-zsh': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'ssl:setup': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'ai:setup': { path: './commands/setup.ts', load: () => import('./commands/setup.ts'), exportName: 'setup' },
  'share': { path: './commands/share.ts', load: () => import('./commands/share.ts'), exportName: 'share' },
  // simulator.ts registers both, and neither is useful without the other.
  'simulator:doctor': { path: './commands/simulator.ts', load: () => import('./commands/simulator.ts'), exportName: 'simulator' },
  'simulator:open': { path: './commands/simulator.ts', load: () => import('./commands/simulator.ts'), exportName: 'simulator' },
  'stack': { path: './commands/stacks.ts', load: () => import('./commands/stacks.ts'), exportName: 'stacks' },
  'stub:publish': { path: './commands/stubs.ts', load: () => import('./commands/stubs.ts'), exportName: 'stubs' },
  'sms': { path: './commands/sms.ts', load: () => import('./commands/sms.ts'), exportName: 'sms' },
  'telemetry': { path: './commands/telemetry.ts', load: () => import('./commands/telemetry.ts'), exportName: 'telemetryCommand' },
  'telemetry:status': { path: './commands/telemetry.ts', load: () => import('./commands/telemetry.ts'), exportName: 'telemetryCommand' },
  'test': { path: './commands/test.ts', load: () => import('./commands/test.ts'), exportName: 'test' },
  'tinker': { path: './commands/tinker.ts', load: () => import('./commands/tinker.ts'), exportName: 'tinker' },
  'types': { path: './commands/types.ts', load: () => import('./commands/types.ts'), exportName: 'types' },
  'typecheck': { path: './commands/test.ts', load: () => import('./commands/test.ts'), exportName: 'test' },
  'undeploy': { path: './commands/cloud.ts', load: () => import('./commands/cloud.ts'), exportName: 'cloud' }, // Alias for cloud:remove
  'upgrade': { path: './commands/upgrade.ts', load: () => import('./commands/upgrade.ts'), exportName: 'upgrade' },
  'update': { path: './commands/upgrade.ts', load: () => import('./commands/upgrade.ts'), exportName: 'upgrade' },
  'version': { path: './commands/version.ts', load: () => import('./commands/version.ts'), exportName: 'version' },

  // Docs freshness (framework-repo tooling; registrar in commands/docs.ts,
  // tooling under commands/docs/).
  'docs:screenshots': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:stories': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:style-guide': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:buddy': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:native-skills': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:artifacts': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:agent-counts': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:capabilities': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:desktop-matrix': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:snippets': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
  'docs:links': { path: './commands/docs.ts', load: () => import('./commands/docs.ts'), exportName: 'docs' },
}

// Commands that are commonly used together (for batch loading optimization)
const commandGroups: Record<'minimal' | 'development' | 'database' | 'scaffolding' | 'deployment' | 'info', string[]> = {
  'minimal': ['version', 'help'],
  'development': ['dev', 'build', 'test', 'lint'],
  'database': ['migrate', 'seed', 'fresh'],
  'scaffolding': ['make', 'generate'],
  'deployment': ['deploy', 'release', 'cloud', 'server'],
  'info': ['about', 'doctor', 'list'],
}

// Per-CLI-instance set of loader keys we've already invoked. Prevents
// double-registration when the same module is referenced under multiple aliases
// (e.g. `down`/`up`/`status`/`maintenance`) or when cli.ts loads a module
// directly (setup, key) before delegating the rest to the registry.
const loadedRegistrars = new WeakMap<CLI, Set<string>>()

function loaderKey(loader: CommandLoader): string {
  return `${loader.path}#${loader.exportName}`
}

/** Mark a registrar as already invoked for this CLI so loadCommand skips it. */
export function markLoaded(buddy: CLI, commandName: string): void {
  const loader = commandRegistry[commandName]
  if (!loader)
    return

  let set = loadedRegistrars.get(buddy)

  if (!set) {
    set = new Set()
    loadedRegistrars.set(buddy, set)
  }

  set.add(loaderKey(loader))
}

/**
 * Load a specific command lazily
 */
export async function loadCommand(commandName: string, buddy: CLI, required = false): Promise<boolean> {
  const loader = commandRegistry[commandName]

  if (!loader) {
    // Don't warn for unknown commands - they may be dynamically loaded later
    return false
  }

  let set = loadedRegistrars.get(buddy)

  if (!set) {
    set = new Set()
    loadedRegistrars.set(buddy, set)
  }

  const key = loaderKey(loader)
  if (set.has(key))
    return true

  set.add(key)

  try {
    const module = await loader.load()
    const commandFunction = module[loader.exportName]

    if (typeof commandFunction !== 'function')
      throw new Error(`The ${loader.exportName} registrar is missing from ${loader.path}.`)

    commandFunction(buddy)
    return true
  }
  catch (error) {
    set.delete(key)
    if (required)
      throw new Error(`Could not load built-in command "${commandName}": ${error instanceof Error ? error.message : String(error)}`, { cause: error })

    return false
  }
}

/**
 * Bound optional catalogue discovery. An explicitly requested registrar must
 * finish loading before parsing, including on a slow first start.
 *
 * Many registry entries point at the same module (e.g. `down`, `up`, `status`,
 * `maintenance` all share `./commands/maintenance.ts`, and `cloud:*` aliases
 * share `./commands/cloud.ts`). Calling each registrar more than once would
 * register the same sub-commands multiple times, which is what produces
 * duplicate rows in `buddy list`. Dedupe by loader identity so each module's
 * registrar runs at most once per CLI instance.
 */
export async function loadCommands(commandNames: string[], buddy: CLI, requiredCommand?: string): Promise<void> {
  const seen = new Set<string>()
  const unique: string[] = []

  for (const name of commandNames) {
    const loader = commandRegistry[name]
    const key = loader ? `${loader.path}#${loader.exportName}` : `name:${name}`
    if (seen.has(key))
      continue

    seen.add(key)
    unique.push(name)
  }

  await Promise.all(unique.map(async (name) => {
    if (name === requiredCommand) {
      await loadCommand(name, buddy, true)
      return
    }

    try {
      await withTimeout(loadCommand(name, buddy), 5000)
    }
    catch {
      // Command timed out or failed, continue
    }
  }))
}

/**
 * Load a group of related commands
 */
export async function loadCommandGroup(groupName: keyof typeof commandGroups, buddy: CLI): Promise<void> {
  const commands = commandGroups[groupName]

  if (commands) {
    await loadCommands(commands, buddy)
  }
}

/**
 * Load all commands (for interactive mode or list command)
 */
export async function loadAllCommands(buddy: CLI): Promise<void> {
  const allCommands = Object.keys(commandRegistry)
  await loadCommands(allCommands, buddy)
}

/**
 * Get command names for autocomplete/suggestions
 * (without actually loading the commands)
 */
export function getCommandNames(): string[] {
  return Object.keys(commandRegistry)
}

/**
 * Determine which commands to load based on CLI arguments.
 *
 * Help / no-command paths must load the full registry so the rendered help
 * lists every command. Pure version flags only need `version`. A specific
 * command (with or without `--help`) only needs that command's loader.
 */
export function getCommandsToLoad(args: string[]): string[] {
  const requestedCommand = args[0]
  const isVersionFlag = requestedCommand === '--version' || requestedCommand === '-V'
  const isHelpFlag = requestedCommand === '--help' || requestedCommand === '-h'
  const isHelpWord = requestedCommand === 'help'

  if (isVersionFlag)
    return ['version']

  // No command, or help requested without a target command — load everything
  // so help output reflects the full surface.
  if (!requestedCommand || isHelpFlag || isHelpWord)
    return Object.keys(commandRegistry)

  // Extract base command (before ':')
  const baseCommand = requestedCommand.split(':')[0]!

  // Special case: 'list' and 'completion' need every registered command
  if (baseCommand === 'list' || baseCommand === 'completion') {
    return [baseCommand, ...Object.keys(commandRegistry).filter(k => k !== baseCommand)]
  }

  // Check the exact full command name first. Colon commands can live in a
  // different module than their base command (e.g. `queue:install` is
  // registered by features.ts while `queue` loads queue.ts, and
  // `migrate:project` lives in migrate-project.ts), so the full name must
  // win over the base-name fallback below.
  if (commandRegistry[requestedCommand]) {
    return [requestedCommand]
  }

  // Fall back to the base command's module for namespaced commands like
  // 'make:model' whose subcommands are all registered by make.ts.
  if (commandRegistry[baseCommand]) {
    return [baseCommand]
  }

  // Unknown command — load full surface so the user sees every option in the
  // "did you mean?" / help fallback.
  return Object.keys(commandRegistry)
}
