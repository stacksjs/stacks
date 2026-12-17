import { describe, expect, it } from 'bun:test'
import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { resolveDashboardApiAccessGroup } from '../../storage/framework/defaults/routes/dashboard-api'
import { buildStarterTemplate, compileClientStxPreview } from '../../storage/framework/defaults/functions/dashboard-page-builder'

const ROOT = resolve(import.meta.dir, '../..')

function read(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), 'utf8')
}

describe('MediaHQ Admin Panel Asset Manager & Page Builder Integration', () => {
  it('mounts guarded /files/inspect and /files/transform routes under the CMS dashboard group', () => {
    const routes = read('storage/framework/defaults/routes/dashboard-api.ts')
    expect(routes).toContain("guard(route.get('/files/inspect', 'Actions/Dashboard/Content/FileInspectAction'))")
    expect(routes).toContain("guard(route.post('/files/transform', 'Actions/Dashboard/Content/FileTransformAction').rateLimit(20, 'minute'))")
    expect(resolveDashboardApiAccessGroup('/api/dashboard/files/inspect')).toBe('/cms')
    expect(resolveDashboardApiAccessGroup('/api/dashboard/files/transform')).toBe('/cms')

    expect(existsSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Content/FileInspectAction.ts'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Content/FileTransformAction.ts'))).toBe(true)
    expect(existsSync(resolve(ROOT, 'storage/framework/defaults/app/Actions/Dashboard/Content/file-transform.ts'))).toBe(true)
  })

  it('wires MediaHQ studio filters, favorites, tags, and inspector actions in FileManagerDashboard & FileDetailsDrawer', () => {
    const studio = read('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx')
    expect(studio).toContain('MediaHQ')
    expect(studio).toContain('mediaFilter')
    expect(studio).toContain('tagFilter')
    expect(studio).toContain('searchScope')
    expect(studio).toContain("'/api/dashboard/files/favorite'")
    expect(studio).toContain('@updated="handleAssetUpdated"')
    expect(studio).toContain('@delete="handleDeleteFromDrawer"')

    const inspector = read('storage/framework/defaults/resources/components/Dashboard/Content/FileDetailsDrawer.stx')
    expect(inspector).toContain('/api/dashboard/files/inspect')
    expect(inspector).toContain('/api/dashboard/files/transform')
    expect(inspector).toContain('/api/dashboard/files/favorite')
    expect(inspector).toContain('/api/dashboard/files/tags')
    expect(inspector).toContain('/api/dashboard/files/visibility')
    expect(inspector).toContain('/api/dashboard/files/duplicates')
    expect(inspector).toContain('/api/dashboard/files/reprocess')
    expect(inspector).toContain('Image Transform Studio')
    expect(inspector).toContain('AI Auto-Tag')
    expect(inspector).toContain('safeHttpUrl')
    expect(inspector).not.toMatch(/<button\b/)
    expect(inspector).not.toMatch(/<select\b/)
    const inspectorTemplate = inspector.slice(inspector.indexOf('</script>'))
    expect(inspectorTemplate).not.toContain('!.')
  })

  it('exposes MediaHQ at /library/media (and /content/files when CMS is enabled), in sidebar, section landing, and Spotlight search', () => {
    const libraryView = read('storage/framework/defaults/views/dashboard/library/media/index.stx')
    expect(libraryView).toContain("@title('Dashboard - MediaHQ')")
    expect(libraryView).toContain('<FileManagerDashboard />')

    const contentView = read('storage/framework/defaults/views/dashboard/content/files/index.stx')
    expect(contentView).toContain("@title('Dashboard - MediaHQ')")

    const sidebar = read('storage/framework/defaults/resources/functions/dashboard/sidebar.ts')
    expect(sidebar).toContain("{ to: '/library/media', icon: 'media', text: 'MediaHQ' }")
    expect(sidebar).toContain("{ to: '/content/files', icon: 'files', text: 'MediaHQ' }")

    const landing = read('storage/framework/defaults/resources/functions/dashboard/section-landing.ts')
    expect(landing).toContain("'/library/media'")

    const spotlight = read('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    expect(spotlight).toContain("id: 'page-mediahq'")
    expect(spotlight).toContain("id: 'action-mediahq-upload'")
    expect(spotlight).toContain("href: '/library/media'")
  })

  it('provides reusable MediaPickerModal and integrates it into Visual Page Builder with safe image rendering', () => {
    const picker = read('storage/framework/defaults/resources/components/Dashboard/Content/MediaPickerModal.stx')
    expect(picker).toContain('/api/dashboard/files?disk=')
    expect(picker).toContain('/api/dashboard/files/uploads')
    expect(picker).toContain('<Modal')
    expect(picker).toContain('<SearchFilter')
    expect(picker).toContain('<Select')
    expect(picker).not.toMatch(/<select\b/)
    expect(picker).not.toMatch(/<input[^>]*type="search"/)
    expect(picker).not.toMatch(/<button\b/)

    const builder = read('storage/framework/defaults/resources/components/Dashboard/Library/PageBuilderDashboard.stx')
    expect(builder).toContain('<MediaPickerModal')
    expect(builder).toContain('Browse MediaHQ')
    expect(builder).toContain('safeCanvasImageUrl')

    // Client STX preview compiles Hero and Content Split images safely
    const doc = buildStarterTemplate('landing')
    const hero = doc.blocks.find(b => b.type === 'hero')
    expect(hero).toBeTruthy()
    if (hero)
      hero.props.imageUrl = '/photos/hero-1600w.webp'
    const stx = compileClientStxPreview(doc)
    expect(stx).toContain('src="/photos/hero-1600w.webp"')
  })
})
