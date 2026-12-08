import { describe, expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import {
  DashboardFileError,
  duplicateDashboardFile,
  normalizeDashboardFilePath,
  renameDashboardFile,
  setDashboardFileVisibility,
  uploadDashboardFiles,
} from '../../storage/framework/defaults/app/Actions/Dashboard/Content/file-manager'
import { HQ_MAX_RESPONSE_BYTES, HqReadError, hqRead } from '../../storage/framework/defaults/app/Actions/Dashboard/hq-read'

function fakeManager(options: { disk?: string, visibility?: 'public' | 'private', existing?: Set<string> } = {}) {
  const diskName = options.disk ?? 'media'
  const existing = options.existing ?? new Set<string>()
  const adapter = {
    fileExists: async (p: string) => existing.has(p),
    directoryExists: async () => false,
    moveFile: async (from: string, to: string) => {
      existing.delete(from)
      existing.add(to)
    },
    copyFile: async (_from: string, to: string) => {
      existing.add(to)
    },
    changeVisibility: async () => {},
    deleteFile: async (p: string) => {
      existing.delete(p)
    },
    deleteDirectory: async () => {},
    list: async function* () {},
  }
  return {
    getConfiguredDisks: () => [diskName],
    getDiskConfig: () => ({ visibility: options.visibility ?? 'public' }),
    disk: () => adapter,
    put: async (file: { name?: string }) => ({ path: String(file.name || 'file.txt'), url: '/file.txt', size: 12 }),
  } as any
}

describe('Round 2 security & operations hardening', () => {
  test('normalizeDashboardFilePath rejects hidden dotfiles and internal .variants segments', () => {
    for (const bad of ['.env', '.htaccess', '.variants/a/preview.png', 'uploads/.secret', 'a/..']) {
      expect(() => normalizeDashboardFilePath(bad)).toThrow(DashboardFileError)
    }
    expect(normalizeDashboardFilePath('uploads/photo.png')).toBe('uploads/photo.png')
  })

  test('file-manager blocks active web files on upload, rename, duplicate, and public visibility', async () => {
    const publicMedia = fakeManager({ disk: 'media', visibility: 'public', existing: new Set(['notes.txt']) })

    await expect(
      uploadDashboardFiles({ disk: 'media', files: [{ name: 'xss.html ', mimeType: 'text/plain' } as any] }, publicMedia),
    ).rejects.toThrow(/Active web files/)

    await expect(
      renameDashboardFile({ disk: 'media', path: 'notes.txt', name: 'xss.svg' }, publicMedia),
    ).rejects.toThrow(/Active web files/)

    await expect(
      duplicateDashboardFile({ disk: 'media', path: 'notes.txt', name: 'payload.html' }, publicMedia),
    ).rejects.toThrow(/Active web files/)

    const privateDisk = fakeManager({ disk: 'private', visibility: 'private', existing: new Set(['report.html']) })
    await expect(
      setDashboardFileVisibility({ disk: 'private', path: 'report.html', visibility: 'public' }, privateDisk),
    ).rejects.toThrow(/Active web files/)
  })

  test('hqRead refuses redirects, non-HTTPS non-loopback URLs, and oversized payloads', async () => {
    await expect(
      hqRead({ baseUrl: 'http://logs.example.test/api', token: 'tok' }, '/logs', undefined, fetch),
    ).rejects.toThrow(/HTTPS/)

    const redirectFetch = (async (_url: string | URL, init?: RequestInit) => {
      expect(init?.redirect).toBe('manual')
      return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest' } })
    }) as unknown as typeof fetch

    await expect(
      hqRead({ baseUrl: 'https://logs.example.test/api', token: 'tok' }, '/logs', undefined, redirectFetch),
    ).rejects.toThrow(/redirect/i)

    const oversizedFetch = (async () => new Response('{}', {
      status: 200,
      headers: { 'content-type': 'application/json', 'content-length': String(HQ_MAX_RESPONSE_BYTES + 1) },
    })) as unknown as typeof fetch

    await expect(
      hqRead({ baseUrl: 'https://logs.example.test/api', token: 'tok' }, '/logs', undefined, oversizedFetch),
    ).rejects.toBeInstanceOf(HqReadError)
  })

  test('audit chain verification fails closed, restores enforce recentAuth, and high-cost routes carry rate limits', () => {
    const audit = readFileSync(resolve('storage/framework/defaults/app/Actions/Dashboard/Operations/AppAuditIndexAction.ts'), 'utf8')
    expect(audit).toContain('return { healthy: false, chains: [] }')
    expect(audit).not.toContain('({ healthy: true, chains: [] })')

    const restore = readFileSync(resolve('storage/framework/defaults/app/Actions/Dashboard/Operations/RecoveryRestoreAction.ts'), 'utf8')
    expect(restore).toContain('Recent authentication (within 15 minutes) is required')
    expect(restore).not.toContain('Boolean(input.confirm && input.downtimeAcknowledged === true)')

    const approval = readFileSync(resolve('storage/framework/defaults/app/Actions/Dashboard/Operations/ChangeApprovalAction.ts'), 'utf8')
    expect(approval).toContain('requireDashboardAdmin(request)')
    expect(approval).toContain('cannot be approved by the same operator')

    const deploy = readFileSync(resolve('storage/framework/defaults/app/Actions/Dashboard/Deployments/CreateDeployment.ts'), 'utf8')
    expect(deploy).toContain('deploymentStarting')
    expect(deploy).toContain('killProcessGroup')
    expect(deploy).toContain('[dashboard/deployments] deployment started')

    const routes = readFileSync(resolve('storage/framework/defaults/routes/dashboard-api.ts'), 'utf8')
    expect(routes).toContain("'/deployments', 'Actions/Dashboard/Deployments/CreateDeployment').rateLimit(")
    expect(routes).toContain("'/remote/run', 'Actions/Dashboard/Remote/RemoteCommandRunAction').rateLimit(")
    expect(routes).toContain("'/users/invitations', 'Actions/Dashboard/Users/UserInviteAction').rateLimit(")
    expect(routes).toContain("'/files/uploads', 'Actions/Dashboard/Content/FileUploadAction').rateLimit(")
  })
})
