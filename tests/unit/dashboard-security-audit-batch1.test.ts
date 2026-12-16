import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { StorageManager } from '@stacksjs/storage'
import {
  getDashboardFileSnapshot,
  isReservedQuarantineDisk,
  requireDashboardFileDiskAccess,
  setDashboardFileVisibility,
} from '../../storage/framework/defaults/app/Actions/Dashboard/Content/file-manager'
import { createMemoryMetadataStore } from '../../storage/framework/defaults/app/Actions/Dashboard/Content/file-metadata'
import CreateDeploymentRollback from '../../storage/framework/defaults/app/Actions/Dashboard/Deployments/CreateDeploymentRollback'
import PreviewDeploymentRollback from '../../storage/framework/defaults/app/Actions/Dashboard/Deployments/PreviewDeploymentRollback'
import JobRetryAction from '../../storage/framework/defaults/app/Actions/Dashboard/Jobs/JobRetryAction'
import { requirePrivilegedModelWriteAccess } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-row-writes'
import QueueRetryFailedAction from '../../storage/framework/defaults/app/Actions/Dashboard/Queue/QueueRetryFailedAction'
import QueryController from '../../storage/framework/defaults/app/Controllers/QueryController'
import { applicationSearchPages } from '../../storage/framework/defaults/functions/search'
import { canAccessDashboardModel } from '../../storage/framework/defaults/resources/functions/dashboard/model-access'
import { resolveDashboardApiAccessGroup } from '../../storage/framework/defaults/routes/dashboard-api'

const ROOT = resolve(import.meta.dir, '../..')

function readRepoFile(relativePath: string): string {
  return readFileSync(resolve(ROOT, relativePath), 'utf8')
}

function makeHostedRequest(user: Record<string, unknown> | null = null, params: Record<string, string> = {}) {
  return {
    all: () => ({}),
    get: () => undefined,
    getParam: (key: string) => params[key],
    getParamAsInt: (key: string) => Number(params[key]),
    user: async () => user,
  } as any
}

describe('Dashboard Security Audit: Batch 1 Hardening', () => {
  const prevAppEnv = process.env.APP_ENV
  const prevAppUrl = process.env.APP_URL

  afterEach(() => {
    if (prevAppEnv === undefined)
      delete process.env.APP_ENV
    else
      process.env.APP_ENV = prevAppEnv

    if (prevAppUrl === undefined)
      delete process.env.APP_URL
    else
      process.env.APP_URL = prevAppUrl
  })

  describe('P2-3: canAccessDashboardModel fail-closed empty roles', () => {
    it('denies access when dashboard.roles is an explicit empty array in hosted mode', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      expect(await canAccessDashboardModel({ dashboard: { roles: [] } })).toBe(false)
    })

    it('denies access when dashboard.roles contains only blank strings in hosted mode', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      expect(await canAccessDashboardModel({ dashboard: { roles: ['  ', ''] } })).toBe(false)
    })

    it('still allows access when dashboard.roles is omitted and denies unauthenticated viewers when roles are required', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      expect(await canAccessDashboardModel({})).toBe(true)
      expect(await canAccessDashboardModel({ dashboard: {} })).toBe(true)
      expect(await canAccessDashboardModel({ dashboard: { roles: ['editor'] } })).toBe(false)
    })
  })

  describe('P0-1: privileged model writes & fail-closed custom action role checks', () => {
    it('blocks unauthenticated hosted writes to User and TeamMember while leaving non-privileged models to route rules', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      const req = makeHostedRequest(null)
      const userDenied = await requirePrivilegedModelWriteAccess({
        modelName: 'User',
        Model: { table: 'users' },
      } as any, req)
      expect(userDenied).not.toBeNull()
      expect(userDenied?.status).toBe(401)

      const teamMemberDenied = await requirePrivilegedModelWriteAccess({
        modelName: 'TeamMember',
        Model: { table: 'team_members' },
      } as any, req)
      expect(teamMemberDenied).not.toBeNull()
      expect(teamMemberDenied?.status).toBe(401)

      const postAllowed = await requirePrivilegedModelWriteAccess({
        modelName: 'Post',
        Model: { table: 'posts' },
      } as any, req)
      expect(postAllowed).toBeNull()
    })

    it('wires requirePrivilegedModelWriteAccess into all model write actions and fails closed on ModelActionRunAction role errors', () => {
      for (const file of [
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelStoreAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelUpdateAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelDestroyAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelSaveAction.ts',
      ]) {
        expect(readRepoFile(file)).toContain('requirePrivilegedModelWriteAccess')
      }

      const runActionSrc = readRepoFile('storage/framework/defaults/app/Actions/Dashboard/Models/ModelActionRunAction.ts')
      expect(runActionSrc).not.toContain('.catch(() => false)')
      expect(runActionSrc).toContain('ModelActionRunAction.roles')
    })
  })

  describe('P1-1 & P1-3: File Manager disk isolation and public visibility XSS guard', () => {
    let root = ''
    let manager: StorageManager
    let store = createMemoryMetadataStore()

    beforeEach(async () => {
      store = createMemoryMetadataStore()
      root = await mkdtemp(join(tmpdir(), 'stacks-batch1-files-'))
      await mkdir(join(root, 'public'), { recursive: true })
      await mkdir(join(root, 'private'), { recursive: true })
      await mkdir(join(root, 'quarantine'), { recursive: true })

      manager = new StorageManager().init({
        default: 'public',
        disks: {
          public: {
            driver: 'local',
            root: join(root, 'public'),
            url: '/storage',
            visibility: 'public',
          },
          local: {
            driver: 'local',
            root: join(root, 'private'),
            visibility: 'private',
          },
          quarantine: {
            driver: 'local',
            root: join(root, 'quarantine'),
            visibility: 'private',
          },
        },
      })
    })

    afterEach(async () => {
      manager.reset()
      await rm(root, { force: true, recursive: true })
    })

    it('excludes quarantine disks unconditionally and hides private disks from non-admin snapshots', async () => {
      expect(isReservedQuarantineDisk('quarantine')).toBe(true)
      expect(isReservedQuarantineDisk('public')).toBe(false)

      const adminSnapshot = await getDashboardFileSnapshot({ allowPrivateDisks: true }, manager, store)
      expect(adminSnapshot.disks.map(d => d.name)).toContain('public')
      expect(adminSnapshot.disks.map(d => d.name)).toContain('local')
      expect(adminSnapshot.disks.map(d => d.name)).not.toContain('quarantine')

      const delegatedSnapshot = await getDashboardFileSnapshot({ allowPrivateDisks: false }, manager, store)
      expect(delegatedSnapshot.disks.map(d => d.name)).toEqual(['public'])

      await expect(getDashboardFileSnapshot({ disk: 'quarantine' }, manager, store)).rejects.toThrow(/quarantine/i)
    })

    it('gates quarantine and private disks via requireDashboardFileDiskAccess', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      const req = makeHostedRequest(null)
      const quarantineDenied = await requireDashboardFileDiskAccess(req, 'quarantine', manager)
      expect(quarantineDenied?.status).toBe(403)

      const privateDenied = await requireDashboardFileDiskAccess(req, 'local', manager)
      expect(privateDenied?.status).toBe(401)

      const publicAllowed = await requireDashboardFileDiskAccess(req, 'public', manager)
      expect(publicAllowed).toBeNull()
    })

    it('blocks promoting active HTML or SVG payloads disguised as text to public visibility', async () => {
      const localDisk = manager.disk('local')
      await localDisk.write('disguised.txt', '<!doctype html><html><script>alert(1)</script></html>')
      await localDisk.write('folder/nested.txt', '<svg onload="alert(1)"></svg>')
      await localDisk.write('benign.txt', 'Just plain notes for release notes.')

      await expect(
        setDashboardFileVisibility({ disk: 'local', path: 'disguised.txt', visibility: 'public' }, manager, store),
      ).rejects.toThrow(/active web content/i)

      await expect(
        setDashboardFileVisibility({ disk: 'local', path: 'folder', visibility: 'public' }, manager, store),
      ).rejects.toThrow(/active web content/i)

      const promoted = await setDashboardFileVisibility({ disk: 'local', path: 'benign.txt', visibility: 'public' }, manager, store)
      expect(promoted.visibility).toBe('public')
    })

    it('enforces requireDashboardFileDiskAccess across all 10 File Manager actions', () => {
      const actions = [
        'FileIndexAction.ts',
        'FileDestroyAction.ts',
        'FileDirectoryStoreAction.ts',
        'FileDuplicateAction.ts',
        'FileFavoriteAction.ts',
        'FileRenameAction.ts',
        'FileReprocessAction.ts',
        'FileTagsAction.ts',
        'FileUploadAction.ts',
        'FileVisibilityAction.ts',
      ]
      for (const action of actions) {
        const src = readRepoFile(`storage/framework/defaults/app/Actions/Dashboard/Content/${action}`)
        expect(src).toContain('requireDashboardFileDiskAccess')
      }
    })
  })

  describe('P1-2 & P2-4: Deployment rollback and queue/job retry admin hardening', () => {
    it('keeps /api/dashboard/deployments/rollback strictly admin-only', () => {
      expect(resolveDashboardApiAccessGroup('/api/dashboard/deployments/rollback')).toBeUndefined()
      expect(resolveDashboardApiAccessGroup('/api/dashboard/deployments/rollback/preview')).toBeUndefined()
      expect(resolveDashboardApiAccessGroup('/api/dashboard/deployments/script')).toBeUndefined()
      expect(resolveDashboardApiAccessGroup('/api/dashboard/deployments')).toBe('/deployments')
    })

    it('enforces requireDashboardAdmin in rollback and retry actions on hosted deployments', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      const req = makeHostedRequest(null, { id: '42' })
      expect(((await CreateDeploymentRollback.handle(req)) as Response).status).toBe(401)
      expect(((await PreviewDeploymentRollback.handle(req)) as Response).status).toBe(401)
      expect(((await QueueRetryFailedAction.handle(req)) as Response).status).toBe(401)
      expect(((await JobRetryAction.handle(req)) as Response).status).toBe(401)

      const createSrc = readRepoFile('storage/framework/defaults/app/Actions/Dashboard/Deployments/CreateDeploymentRollback.ts')
      expect(createSrc).toContain('dashboardOperationalError')
      expect(createSrc).not.toContain('throw error')
    })
  })

  describe('P1-4: Payment SetupIntent POST route and method alignment', () => {
    it('uses POST for /create-setup-intent/{id} in routes and payment store', () => {
      const routesSrc = readRepoFile('storage/framework/defaults/routes/dashboard.ts')
      expect(routesSrc).toContain("route.post('/create-setup-intent/{id}', 'Actions/Payment/CreateSetupIntentAction')")
      expect(routesSrc).not.toContain("route.get('/create-setup-intent/{id}'")

      const paymentStoreSrc = readRepoFile('storage/framework/defaults/stores/payment.ts')
      const idx = paymentStoreSrc.indexOf('async function fetchSetupIntent')
      expect(idx).toBeGreaterThan(-1)
      const slice = paymentStoreSrc.slice(idx, idx + 300)
      expect(slice).toContain("method: 'POST'")
      expect(slice).not.toContain("method: 'GET'")

      expect(readRepoFile('storage/framework/defaults/app/Actions/Payment/DeleteDefaultPaymentAction.ts')).toContain("method: 'DELETE'")
      expect(readRepoFile('storage/framework/defaults/app/Actions/Payment/UpdateDefaultPaymentMethodAction.ts')).toContain("method: 'PUT'")
    })
  })

  describe('P1-5: Local-viewer navigation gated on server-confirmed localDev', () => {
    it('exports localDev and isLocalViewer from authStore and wires all shell components to isLocalViewer()', () => {
      const authSrc = readRepoFile('storage/framework/defaults/views/dashboard/stores/auth.ts')
      expect(authSrc).toContain('const isLocalViewer = derived(() => loaded() && unauthenticated() && localDev())')
      expect(authSrc).toContain('localDev,')
      expect(authSrc).toContain('isLocalViewer,')

      for (const file of [
        'storage/framework/defaults/views/dashboard/layouts/default.stx',
        'storage/framework/defaults/resources/components/Dashboard/DashboardSectionSidebar.stx',
        'storage/framework/defaults/resources/components/Dashboard/DashboardSectionLanding.stx',
        'storage/framework/defaults/resources/components/Dashboard/UI/DashboardNavigationCards.stx',
        'storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx',
      ]) {
        expect(readRepoFile(file)).toContain('isLocalViewer()')
      }
    })

    it('lets local dev GlobalSearch resolve role-gated app pages while keeping hosted unauthenticated callers empty', () => {
      const sections = [
        {
          id: 'app-nav-0',
          label: 'Operations',
          items: [{ id: 'ops', label: 'Ops', href: '/ops', icon: 'i-ops', iconColor: 'blue', roles: ['operator'] }],
        },
      ]
      expect(applicationSearchPages(sections as any, [], false)).toEqual([])
      expect(applicationSearchPages(sections as any, [], true).map(p => p.href)).toEqual(['/ops'])
    })
  })

  describe('P2-1 & P2-2: Legacy QueryController hardening and model read-audit coverage', () => {
    it('omits bindings, sanitizes errors, and enforces admin on HTTP pruneQueryLogs', async () => {
      process.env.APP_ENV = 'production'
      process.env.APP_URL = 'https://prod.example.com'

      const controller = new QueryController()
      const denied = await controller.pruneQueryLogs(makeHostedRequest(null))
      expect(denied).toBeInstanceOf(Response)
      expect((denied as Response).status).toBe(401)

      const qcSrc = readRepoFile('storage/framework/defaults/app/Controllers/QueryController.ts')
      expect(qcSrc).toContain('.select([...dashboardQueryColumns])')
      expect(qcSrc).not.toContain('.selectAll()')
      expect(qcSrc).not.toContain('bindings:')
      expect(qcSrc).not.toContain('${err.message}')
      expect(qcSrc).not.toContain('${error.message}')
    })

    it('records model read audits with fail-closed 503 in ModelExportAction, ModelOptionsAction, and ModelRelatedAction', () => {
      for (const file of [
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelExportAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelOptionsAction.ts',
        'storage/framework/defaults/app/Actions/Dashboard/Models/ModelRelatedAction.ts',
      ]) {
        const src = readRepoFile(file)
        expect(src).toContain('auditsModelReads')
        expect(src).toContain('recordModelRead')
        expect(src).toContain('Cache-Control')
      }
    })
  })
})
