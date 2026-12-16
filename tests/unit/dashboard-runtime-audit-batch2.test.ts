import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { processDirectives } from '@stacksjs/stx'
import { isCraftCliShim, resolveDashboardCraftExecutable } from '../../storage/framework/core/actions/src/dev/dashboard-native'
import { pruneCsslessRenderCacheEntries } from '../../storage/framework/core/actions/src/dev/dashboard-utils'
import { isUnprovisionedInboxError } from '../../storage/framework/defaults/app/Actions/Dashboard/Email/inbox-request'

const ROOT = resolve(import.meta.dir, '../..')

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf8')
}

describe('Dashboard Runtime & STX Audit: Batch 2 Fixes', () => {
  const tempDirs: string[] = []

  afterEach(async () => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!
      await rm(dir, { recursive: true, force: true })
    }
  })

  describe('P0-2: Dashboard render cache CSS guard and cold-start pre-warm', () => {
    it('prunes poisoned full-document cache entries lacking data-css="generated" while keeping healthy entries', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stacks-render-cache-'))
      tempDirs.push(dir)

      const poisonedPath = join(dir, 'poisoned.json')
      const healthyLinkPath = join(dir, 'healthy-link.json')
      const healthyStylePath = join(dir, 'healthy-style.json')
      const plainFragmentPath = join(dir, 'fragment.json')

      await writeFile(poisonedPath, JSON.stringify({
        key: 'index.stx',
        html: '<!doctype html><html><head><link rel="stylesheet" href="/__deps/dashboard-theme.css"></head><body class="min-h-screen"><main class="flex">Hi</main></body></html>',
      }))
      await writeFile(healthyLinkPath, JSON.stringify({
        key: 'models.stx',
        html: '<!doctype html><html><head><link data-css="generated" rel="stylesheet" href="/_stx/css.1234567890abcdef.css"></head><body class="min-h-screen"></body></html>',
      }))
      await writeFile(healthyStylePath, JSON.stringify({
        key: 'login.stx',
        html: '<!doctype html><html><head><style data-css="generated">.flex{display:flex}</style></head><body class="flex"></body></html>',
      }))
      await writeFile(plainFragmentPath, JSON.stringify({
        key: 'plain.json',
        html: '<div class="flex">fragment only</div>',
      }))

      const pruned = pruneCsslessRenderCacheEntries(dir)
      expect(pruned).toBe(1)
      expect(await Bun.file(poisonedPath).exists()).toBe(false)
      expect(await Bun.file(healthyLinkPath).exists()).toBe(true)
      expect(await Bun.file(healthyStylePath).exists()).toBe(true)
      expect(await Bun.file(plainFragmentPath).exists()).toBe(true)
    })

    it('pre-warms STX CSS engine via exported generateCss and prunes poisoned render cache entries before serve() starts', async () => {
      const devDashboardSrc = readRepoFile('storage/framework/core/actions/src/dev/dashboard.ts')
      expect(devDashboardSrc).toContain('pruneCsslessRenderCacheEntries(')
      expect(devDashboardSrc).toContain('generateCss?.(')

      const stx = await import('@stacksjs/stx')
      expect(typeof stx.generateCss).toBe('function')
    })
  })

  describe('P1-6: SettingsDashboard client directives inside :for', () => {
    it('does not leak Blade @if/@else/@endif directives into compiled SettingsDashboard markup', async () => {
      const filePath = resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard/Settings/SettingsDashboard.stx')
      const compiled = await processDirectives(
        readFileSync(filePath, 'utf8'),
        { __filename: 'SettingsDashboard.stx' },
        filePath,
        {
          root: ROOT,
          componentsDir: resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard'),
          additionalComponentsDirs: [resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard/UI')],
          buildMode: 'serve',
        },
        new Set(),
      )
      const markup = compiled
        .replace(/<!--[\s\S]*?-->/g, '')
        .replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
      expect(markup.match(/@(?:if|elseif|else|endif|foreach|endforeach)\b/)).toBeNull()
    })
  })

  describe('P1-7: Real duplicate IDs and audit.ts accuracy', () => {
    it('uses unique useId() in AssignmentDrawer instead of hardcoded id="assignment-guard"', () => {
      const drawerSrc = readRepoFile('storage/framework/defaults/resources/components/Dashboard/Management/AssignmentDrawer.stx')
      expect(drawerSrc).toContain("useId('assignment-guard')")
      expect(drawerSrc).not.toContain('id="assignment-guard"')
    })

    it('matches only standalone HTML id attributes, checks generated CSS, and probes valid dynamic sections in audit.ts', () => {
      const auditSrc = readRepoFile('storage/framework/defaults/ai/skills/stacks-dashboard/scripts/audit.ts')
      expect(auditSrc).toContain('/(?:^|\\s)id="([^"]+)"/g')
      expect(auditSrc).not.toContain('/\\bid="([^"]+)"/g')
      expect(auditSrc).toContain('full-page-missing-css')
      expect(auditSrc).toContain("'/sections/[section]': 'app'")
      expect(auditSrc).toContain("'/settings/config/[section]': 'data'")
    })
  })

  describe('P1-8: ModelFieldInputs <Toggle> reactive prop delivery', () => {
    it('compiles <Toggle> directly under :if inside :for so STX emits <template :if> and parent bindings', async () => {
      const filePath = resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard/Models/ModelFieldInputs.stx')
      const compiled = await processDirectives(
        readFileSync(filePath, 'utf8'),
        { __filename: 'ModelFieldInputs.stx' },
        filePath,
        {
          root: ROOT,
          componentsDir: resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard'),
          additionalComponentsDirs: [resolve(ROOT, 'storage/framework/defaults/resources/components/Dashboard/UI')],
          buildMode: 'serve',
        },
        new Set(),
      )
      const toggleScopeIdx = compiled.indexOf('stx_toggle_')
      expect(toggleScopeIdx).toBeGreaterThan(-1)
      const snippet = compiled.slice(Math.max(0, toggleScopeIdx - 420), toggleScopeIdx + 80)
      expect(snippet).toContain('<template :if="field.type === \'boolean\'"')
      expect(snippet).toContain('data-stx-parent-bindings="name checked label description error disabled"')

      const toggleSrc = readRepoFile('storage/framework/defaults/resources/components/Dashboard/UI/Toggle.stx')
      expect(toggleSrc).toContain("useReactiveProp('class', '')")
    })
  })

  describe('P1-9: GlobalSearch effect safety and Escape handling', () => {
    it('removes redundant <template :if="resultGroups().length > 0"> around :for and closes on Escape', () => {
      const searchSrc = readRepoFile('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
      expect(searchSrc).not.toContain('<template :if="resultGroups().length > 0">')
      expect(searchSrc).toContain("event.key === 'Escape'")
      expect(searchSrc).toContain('request.signal.aborted')
    })
  })

  describe('P1-10: Optional tables, unprovisioned S3 inbox, and Craft CLI shim detection', () => {
    it('skips JS Craft CLI shims on PATH while allowing native binaries and test shell stubs', async () => {
      const dir = await mkdtemp(join(tmpdir(), 'stacks-craft-shim-'))
      tempDirs.push(dir)

      const jsCliShim = join(dir, 'craft-cli')
      await writeFile(jsCliShim, '#!/usr/bin/env bun\nimport { CLI } from "@stacksjs/clapp"\nimport { CRAFT_CLI_SPAWN_MARKER } from "../src/binary-resolver"\n')
      await chmod(jsCliShim, 0o700)

      const shellStub = join(dir, 'craft-stub')
      await writeFile(shellStub, '#!/bin/sh\necho ok\n')
      await chmod(shellStub, 0o700)

      expect(isCraftCliShim(jsCliShim)).toBe(true)
      expect(isCraftCliShim(shellStub)).toBe(false)

      expect(resolveDashboardCraftExecutable(() => 'craft', {
        disabled: false,
        findOnPath: () => jsCliShim,
      })).toBeUndefined()

      expect(resolveDashboardCraftExecutable(() => 'craft', {
        disabled: false,
        findOnPath: () => shellStub,
      })).toBe(shellStub)
    })

    it('recognizes unprovisioned S3 email buckets without masking operational storage failures', () => {
      const noBucket = Object.assign(new Error('AWS Error [NoSuchBucket]: The specified bucket does not exist'), { code: 'NoSuchBucket' })
      expect(isUnprovisionedInboxError(noBucket)).toBe(true)
      expect(isUnprovisionedInboxError(new Error('Storage unavailable.'))).toBe(false)
    })

    it('guards Queue Batch actions and model-related against unmigrated tables', () => {
      for (const file of [
        'storage/framework/defaults/app/Actions/Dashboard/Queue/BatchIndexAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Queue/BatchShowAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Queue/BatchCancelAction.ts',
      ]) {
        const src = readRepoFile(file)
        expect(src).toContain("tableExists('job_batches')")
        expect(src).toContain("'redis'")
      }

      const relatedSrc = readRepoFile('storage/framework/defaults/app/Actions/Dashboard/Models/model-related.ts')
      expect(relatedSrc).toContain('tableExists(relatedTable)')

      const activitySrc = readRepoFile('storage/framework/defaults/app/Actions/Dashboard/Email/InboxActivityAction.ts')
      expect(activitySrc).toContain("tableExists('notification_deliveries')")
      expect(activitySrc).toContain('isUnprovisionedInboxError')
    })
  })
})
