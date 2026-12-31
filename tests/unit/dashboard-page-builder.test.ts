import { describe, expect, it } from 'bun:test'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { dashboardSource } from './dashboard-source'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  compilePageBuilderToStx,
  defaultBlockProps,
  deleteProjectViewDocument,
  normalizeBuilderDocument,
  PAGE_BUILDER_BLOCK_TYPES,
  parsePageBuilderFromStx,
  readProjectViewFile,
  safeBuilderUrl,
  saveProjectViewDocument,
  scanProjectResources,
  synthesizeBlueprintPage,
  validateRelativeViewPath,
  viewPathToRoutePath,
} from '../../storage/framework/defaults/app/Actions/Dashboard/Library/page-builder'
import PageBuilderDeleteAction from '../../storage/framework/defaults/app/Actions/Dashboard/Library/PageBuilderDeleteAction'
import PageBuilderGenerateAction from '../../storage/framework/defaults/app/Actions/Dashboard/Library/PageBuilderGenerateAction'
import PageBuilderIndexAction from '../../storage/framework/defaults/app/Actions/Dashboard/Library/PageBuilderIndexAction'
import PageBuilderSaveAction from '../../storage/framework/defaults/app/Actions/Dashboard/Library/PageBuilderSaveAction'
import {
  AI_PROMPT_PRESETS,
  buildStarterTemplate,
  cloneBuilderDocument,
  compileClientStxPreview,
  createBuilderHistory,
  createClientBlock,
  fontStyleFor,
  insertBuilderBlockAfter,
  isEditableKeyboardTarget,
  palettePresetFor,
  pushBuilderHistory,
  redoBuilderHistory,
  reorderBuilderBlocks,
  undoBuilderHistory,
} from '../../storage/framework/defaults/functions/dashboard-page-builder'
import { buildWebSidebarSections } from '../../storage/framework/defaults/resources/functions/dashboard/sidebar'
import { resolveDashboardApiAccessGroup } from '../../storage/framework/defaults/routes/dashboard-api'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => dashboardSource(resolve(ROOT, rel), 'utf8')

function mockRequest(params: Record<string, unknown> = {}): any {
  return {
    get: (key: string, fallback?: unknown) => (key in params ? params[key] : fallback),
    user: async () => ({ id: 1, email: 'admin@example.com' }),
  }
}

describe('Dashboard Visual Page Builder, AI Synthesis & ./resources Sync', () => {
  it('validates and normalizes relative ./resources/views paths strictly', () => {
    expect(validateRelativeViewPath('pricing')).toEqual({ viewPath: 'pricing.stx', routePath: '/pricing' })
    expect(validateRelativeViewPath('resources/views/marketing/launch.stx')).toEqual({
      viewPath: 'marketing/launch.stx',
      routePath: '/marketing/launch',
    })
    expect(validateRelativeViewPath('./index.stx')).toEqual({ viewPath: 'index.stx', routePath: '/' })
    expect(validateRelativeViewPath('docs/index')).toEqual({ viewPath: 'docs/index.stx', routePath: '/docs' })
    expect(validateRelativeViewPath('_builder-audit-scratch.stx')).toEqual({
      viewPath: '_builder-audit-scratch.stx',
      routePath: '/_builder-audit-scratch',
    })
    expect(viewPathToRoutePath('index.stx')).toBe('/')

    expect('error' in validateRelativeViewPath('')).toBe(true)
    expect('error' in validateRelativeViewPath('../secret.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('marketing/../../etc/passwd')).toBe(true)
    expect('error' in validateRelativeViewPath('bad\0file.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('.hidden.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('-leading-hyphen.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('a/b/c/d/e.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('layouts/default.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('partials/header.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('components/Card.stx')).toBe(true)
    expect('error' in validateRelativeViewPath('dashboard/overview.stx')).toBe(true)
  })

  it('neutralizes unsafe URLs and HTML payloads while round-tripping all 12 block types losslessly', () => {
    expect(safeBuilderUrl('#pricing')).toBe('#pricing')
    expect(safeBuilderUrl('/docs/start')).toBe('/docs/start')
    expect(safeBuilderUrl('https://stacksjs.com')).toBe('https://stacksjs.com')
    expect(safeBuilderUrl('mailto:hello@stacksjs.com')).toBe('mailto:hello@stacksjs.com')
    expect(safeBuilderUrl('javascript:alert(1)')).toBe('#')
    expect(safeBuilderUrl('//evil.example/phish')).toBe('#')
    expect(safeBuilderUrl('/\\evil.example')).toBe('#')

    const allBlocks = PAGE_BUILDER_BLOCK_TYPES.map((type, idx) => ({
      id: `blk_${idx + 1}`,
      type,
      props: type === 'hero'
        ? {
            ...defaultBlockProps('hero', 'Velocity'),
            heading: 'Ship <script>alert("xss")</script> & break --}} markers safely',
            primaryHref: 'javascript:alert(1)',
          }
        : type === 'custom-component'
          ? {
              componentName: 'ContextMenu',
              componentPath: 'resources/components/ContextMenu.stx',
              sectionHeading: 'Interactive Menu',
              propsJson: '{"title":"Menu <1>","count":3,"open":true}',
            }
          : defaultBlockProps(type, 'Velocity'),
    }))

    const doc = normalizeBuilderDocument({
      title: 'Velocity Cloud',
      description: 'Edge developer platform',
      viewPath: 'velocity.stx',
      palette: 'ocean',
      fontPair: 'mono',
      blocks: allBlocks,
    })

    const stx = compilePageBuilderToStx(doc)
    expect(stx.startsWith('{{-- @stacks-page-builder ')).toBe(true)
    expect(stx).not.toContain('<script>alert("xss")</script>')
    expect(stx).toContain('&lt;script&gt;alert(&quot;xss&quot;)&lt;/script&gt;')
    expect(stx).not.toContain('javascript:alert(1)')
    expect(stx).toContain('<ContextMenu title="Menu &lt;1&gt;" :count="3" :open="true" />')

    const parsed = parsePageBuilderFromStx(stx, 'velocity.stx')
    expect(parsed.managed).toBe(true)
    expect(parsed.document?.title).toBe('Velocity Cloud')
    expect(parsed.document?.palette).toBe('ocean')
    expect(parsed.document?.fontPair).toBe('mono')
    expect(parsed.document?.blocks.length).toBe(12)
    expect(parsed.document?.blocks[1]?.props.heading).toBe('Ship <script>alert("xss")</script> & break --}} markers safely')

    // Hand-authored .stx views are never treated as Page Builder-managed
    const handAuthored = parsePageBuilderFromStx('<main><h1>Hand-authored STX</h1></main>', 'index.stx')
    expect(handAuthored.managed).toBe(false)

    // Client preview compiler mirrors STX escaping and URL neutralization
    const starter = buildStarterTemplate('saas')
    starter.blocks[1]!.props.primaryHref = 'javascript:void(0)'
    const previewStx = compileClientStxPreview(starter)
    expect(previewStx.startsWith('{{-- @stacks-page-builder ')).toBe(true)
    expect(previewStx).not.toContain('javascript:void(0)')
  })

  it('scans ./resources, writes and deletes managed views, protects hand-authored .stx templates, and rejects symlinks', () => {
    const scratch = mkdtempSync(join(tmpdir(), 'stacks-page-builder-'))
    const outside = mkdtempSync(join(tmpdir(), 'stacks-page-builder-outside-'))

    try {
      const viewsDir = join(scratch, 'resources/views')
      const compsDir = join(scratch, 'resources/components')
      const layoutsDir = join(scratch, 'resources/layouts')
      const partialsDir = join(scratch, 'resources/partials')
      mkdirSync(viewsDir, { recursive: true })
      mkdirSync(compsDir, { recursive: true })
      mkdirSync(layoutsDir, { recursive: true })
      mkdirSync(partialsDir, { recursive: true })

      writeFileSync(join(viewsDir, 'index.stx'), '<main><h1>Hand-authored Home</h1></main>\n')
      writeFileSync(join(compsDir, 'PricingCard.stx'), '<div>Card</div>\n')
      writeFileSync(join(layoutsDir, 'main.stx'), '<slot />\n')
      writeFileSync(join(partialsDir, 'header.stx'), '<header />\n')

      // Symlinked .stx inside resources/views must be ignored by scanner and rejected by read/write/delete
      writeFileSync(join(outside, 'secret.stx'), '<p>outside</p>\n')
      symlinkSync(join(outside, 'secret.stx'), join(viewsDir, 'linked.stx'))

      const inventory = scanProjectResources(scratch)
      expect(inventory.views.map(v => v.viewPath)).toEqual(['index.stx'])
      expect(inventory.views[0]?.managed).toBe(false)
      expect(inventory.components[0]?.tagName).toBe('PricingCard')
      expect(inventory.layouts.length).toBe(1)
      expect(inventory.partials.length).toBe(1)

      // Symlink read/save/delete must be rejected with 422
      const symRead = readProjectViewFile(scratch, 'linked.stx')
      expect('error' in symRead && symRead.status).toBe(422)

      const symSave = saveProjectViewDocument(scratch, normalizeBuilderDocument({ title: 'Bad', viewPath: 'linked.stx' }))
      expect('error' in symSave && symSave.status).toBe(422)

      // Saving over hand-authored index.stx without overwrite confirmation returns 409
      const handOverlap = saveProjectViewDocument(scratch, normalizeBuilderDocument({ title: 'Home', viewPath: 'index.stx' }))
      expect('error' in handOverlap).toBe(true)

      if ('error' in handOverlap) {
        expect(handOverlap.status).toBe(409)
        expect(handOverlap.requiresOverwriteConfirmation).toBe(true)
      }

      // Deleting hand-authored index.stx is always refused with 403
      const handDelete = deleteProjectViewDocument(scratch, 'index.stx')
      expect('error' in handDelete && handDelete.status).toBe(403)
      expect(existsSync(join(viewsDir, 'index.stx'))).toBe(true)

      // Creating a managed visual page in a nested directory succeeds and round-trips
      const created = saveProjectViewDocument(
        scratch,
        normalizeBuilderDocument({ title: 'Launch', viewPath: 'marketing/launch.stx', palette: 'forest' }),
      )
      expect('savedPath' in created).toBe(true)

      if ('savedPath' in created) {
        expect(created.savedPath).toBe('resources/views/marketing/launch.stx')
        expect(created.routePath).toBe('/marketing/launch')
        expect(created.bytes).toBeGreaterThan(200)
      }

      const loadedManaged = readProjectViewFile(scratch, 'marketing/launch.stx')
      expect('managed' in loadedManaged && loadedManaged.managed).toBe(true)

      if ('managed' in loadedManaged) {
        expect(loadedManaged.document?.palette).toBe('forest')
      }

      // Deleting the managed visual page removes it cleanly
      const deleted = deleteProjectViewDocument(scratch, 'marketing/launch.stx')
      expect(deleted).toEqual({ deletedPath: 'resources/views/marketing/launch.stx' })
      expect(existsSync(join(viewsDir, 'marketing/launch.stx'))).toBe(false)
    }
    finally {
      rmSync(scratch, { recursive: true, force: true })
      rmSync(outside, { recursive: true, force: true })
    }
  })

  it('synthesizes clean editorial copy and executes full HTTP Action round-trip cleanly', async () => {
    const blueprint = synthesizeBlueprintPage({
      prompt: 'Create a developer cloud platform landing page for Velocity Cloud with pricing and FAQ',
      pageType: 'landing',
      viewPath: '_builder-unit-scratch.stx',
    })
    expect(blueprint.viewPath).toBe('_builder-unit-scratch.stx')
    expect(blueprint.palette).toBe('ocean')
    expect(blueprint.fontPair).toBe('mono')
    expect(blueprint.blocks.some(b => b.type === 'pricing')).toBe(true)
    expect(blueprint.blocks.some(b => b.type === 'faq')).toBe(true)
    const heroHeading = String(blueprint.blocks.find(b => b.type === 'hero')?.props.heading || '')
    expect(heroHeading).toContain('Velocity Cloud')
    expect(heroHeading).not.toContain('Create a developer cloud platform')

    // 1. Index Action
    const indexRes = await PageBuilderIndexAction.handle(mockRequest())
    expect(indexRes.status).toBe(200)
    expect(indexRes.headers.get('Cache-Control')).toBe('private, no-store')
    const indexBody = await indexRes.json() as any
    expect(typeof indexBody.canWriteFiles).toBe('boolean')
    expect(Array.isArray(indexBody.resources.views)).toBe(true)
    expect(Array.isArray(indexBody.resources.components)).toBe(true)
    expect(indexBody.starter.stxSource.startsWith('{{-- @stacks-page-builder ')).toBe(true)

    // Invalid path query returns 422
    const badPathRes = await PageBuilderIndexAction.handle(mockRequest({ path: '../secret.stx' }))
    expect(badPathRes.status).toBe(422)

    // 2. Generate Action validation + blueprint synthesis
    const shortRes = await PageBuilderGenerateAction.handle(mockRequest({ prompt: 'hi' }))
    expect(shortRes.status).toBe(422)

    const invalidTargetRes = await PageBuilderGenerateAction.handle(mockRequest({
      prompt: 'Create a SaaS landing page for PulseCloud',
      viewPath: '../bad.stx',
    }))
    expect(invalidTargetRes.status).toBe(422)

    const genRes = await PageBuilderGenerateAction.handle(mockRequest({
      prompt: 'Create a developer cloud platform landing page for Velocity Cloud with pricing and FAQ',
      palette: 'ocean',
      viewPath: '_builder-unit-scratch.stx',
    }))
    expect(genRes.status).toBe(200)
    const genBody = await genRes.json() as any
    expect(genBody.document.viewPath).toBe('_builder-unit-scratch.stx')
    expect(genBody.document.palette).toBe('ocean')
    expect(typeof genBody.stxSource).toBe('string')

    // 3. Save, inspect, and delete scratch managed file (guaranteed cleanup in finally)
    const scratchFile = resolve(ROOT, 'resources/views/_builder-unit-scratch.stx')

    try {
      const saveRes = await PageBuilderSaveAction.handle(mockRequest({
        document: genBody.document,
        overwrite: false,
      }))
      expect(saveRes.status).toBe(200)
      const saveBody = await saveRes.json() as any
      expect(saveBody.savedPath).toBe('resources/views/_builder-unit-scratch.stx')
      expect(existsSync(scratchFile)).toBe(true)

      const reopenRes = await PageBuilderIndexAction.handle(mockRequest({ path: '_builder-unit-scratch.stx' }))
      expect(reopenRes.status).toBe(200)
      const reopenBody = await reopenRes.json() as any
      expect(reopenBody.activeView.managed).toBe(true)
      expect(reopenBody.activeView.document.palette).toBe('ocean')

      const delRes = await PageBuilderDeleteAction.handle(mockRequest({ viewPath: '_builder-unit-scratch.stx' }))
      expect(delRes.status).toBe(200)
      expect(existsSync(scratchFile)).toBe(false)
    }
    finally {
      if (existsSync(scratchFile))
        rmSync(scratchFile, { force: true })
    }
  })

  it('wires /library/page-builder into guarded admin-only routes, sidebar, section landing, Spotlight, CMS Pages, and STX conventions', () => {
    expect(existsSync(resolve(ROOT, 'storage/framework/defaults/views/dashboard/library/page-builder/index.stx'))).toBe(true)

    const component = read('storage/framework/defaults/resources/components/Dashboard/Library/PageBuilderDashboard.stx')
    expect(component).toContain("dashboardApi<PageBuilderIndexPayload>(`/api/dashboard/page-builder${qs}`)")
    expect(component).toContain("'/api/dashboard/page-builder/generate'")
    expect(component).toContain("'/api/dashboard/page-builder/save'")
    expect(component).not.toMatch(/(?<![.\w])fetch\s*\(/)
    expect(component).not.toMatch(/(?<![.\w])(?:document|window)\./)

    const apiRoutes = read('storage/framework/defaults/routes/dashboard-api.ts')
    expect(apiRoutes).toContain("route.get('/page-builder', 'Actions/Dashboard/Library/PageBuilderIndexAction').cache({ private: true, noStore: true })")
    expect(apiRoutes).toContain("route.post('/page-builder/generate', 'Actions/Dashboard/Library/PageBuilderGenerateAction').rateLimit(20, 'minute')")
    expect(apiRoutes).toContain("route.post('/page-builder/save', 'Actions/Dashboard/Library/PageBuilderSaveAction').rateLimit(30, 'minute')")
    expect(apiRoutes).toContain("route.delete('/page-builder', 'Actions/Dashboard/Library/PageBuilderDeleteAction').rateLimit(20, 'minute')")

    // Page Builder endpoints touch ./resources/*.stx files, so they must remain strictly admin-only
    expect(resolveDashboardApiAccessGroup('/api/dashboard/page-builder')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/page-builder/generate')).toBeUndefined()
    expect(resolveDashboardApiAccessGroup('/api/dashboard/page-builder/save')).toBeUndefined()

    const sections = buildWebSidebarSections()
    const library = sections.find(section => section.id === 'library')
    expect(library).toBeDefined()
    expect(library?.items[0]?.href).toBe('/library/page-builder')
    expect(library?.items[0]?.label).toBe('Page Builder')

    const landing = read('storage/framework/defaults/resources/functions/dashboard/section-landing.ts')
    expect(landing).toContain("'/library/page-builder'")

    const spotlight = read('storage/framework/defaults/resources/components/Dashboard/GlobalSearch.stx')
    expect(spotlight).toContain("'/library/page-builder'")
    expect(spotlight).toContain("id: 'page-builder'")
    expect(spotlight).toContain("id: 'action-ai-page-builder'")

    const cmsPages = read('storage/framework/defaults/resources/components/Dashboard/Content/PagesDashboard.stx')
    expect(cmsPages).toContain('href="/library/page-builder"')
  })

  it('enforces Light/Dark contrast, side-by-side Split View, read-only inspector guard, typography, Sunset opacity, and plural AI blueprint sections', () => {
    // 1. Plural keywords ("metrics", "testimonials") in Climate & Health preset synthesize stats + content-split + testimonials
    const climatePreset = AI_PROMPT_PRESETS.find(p => p.label === 'Climate & Health Brand')
    expect(climatePreset).toBeDefined()
    const synthesized = synthesizeBlueprintPage({
      prompt: climatePreset!.prompt,
      pageType: climatePreset!.pageType,
      palette: climatePreset!.palette,
    })
    const synthesizedTypes = synthesized.blocks.map(b => b.type)
    expect(synthesizedTypes).toContain('stats')
    expect(synthesizedTypes).toContain('content-split')
    expect(synthesizedTypes).toContain('testimonials')

    // 2. Opaque Sunset surface & explicit CSS font-family strings
    expect(palettePresetFor('sunset').page).toContain('bg-amber-50 ')
    expect(palettePresetFor('sunset').page).not.toContain('bg-amber-50/')
    expect(fontStyleFor('serif')).toContain('Georgia')
    expect(fontStyleFor('mono')).toContain('ui-monospace')
    expect(fontStyleFor('modern')).toContain('ui-sans-serif')

    // 3. Client STX preview emits custom-component sectionHeading
    const customDoc = buildStarterTemplate('saas')
    customDoc.blocks.push({
      id: 'blk_custom_1',
      type: 'custom-component',
      props: { componentName: 'ContextMenu', componentPath: 'resources/components/ContextMenu.stx', sectionHeading: 'Live Menu Demo', propsJson: '{}' },
    })
    expect(compileClientStxPreview(customDoc)).toContain('Live Menu Demo')

    // 4. PageBuilderDashboard UI invariants from live browser audit
    const component = read('storage/framework/defaults/resources/components/Dashboard/Library/PageBuilderDashboard.stx')
    const template = component.slice(component.indexOf('</script>'))
    expect(template).not.toContain('!.')
    expect(template).not.toContain(' as ClientBuilder')
    // Never combine interaction="toggle" with :variant="... ? 'primary' : ..." (causes dark-on-dark in Light Mode)
    expect(template).not.toMatch(/interaction="toggle"[^>]*:variant="[^"]*'primary'/)
    // Side-by-side Split View grid, sticky rails, read-only inspector guard, and complete Inspector fields
    expect(component).toContain('lg:grid-cols-2')
    expect(template).toContain('Read-Only STX Template')
    expect(template).toContain(':disabled="isReadOnlyInspect()"')
    expect(template).toContain(':style="activeFontStyle()"')
    expect(template).toContain('block.props.sectionHeading')
    expect(template).toContain('aria-label="Nav link label"')
    expect(template).toContain('aria-label="Author role"')
    expect(template).toContain('Highlight as Popular tier')
    expect(template).toContain('aria-label="Remove FAQ item"')
    expect(template).toContain('aria-label="Footer link label"')

    // 5. Pressed toggle button contrast & reactive size sizing (prevents dark-blue-on-purple & jagged heights)
    const themeCss = read('storage/framework/defaults/styles/dashboard-theme.css')
    expect(themeCss).toContain('[data-dashboard-button="primary"][aria-pressed="true"]')
    expect(themeCss).toContain(':is([data-dashboard-button="ghost"], [data-dashboard-button="secondary"], [data-dashboard-button="outline"])[aria-pressed="true"]')
    expect(themeCss).toContain('color: var(--dashboard-accent-text, #fff)')
    expect(themeCss).toContain('background: var(--dashboard-accent-fill, #1268eb)')

    const buttonSrc = read('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx')
    expect(buttonSrc).toContain("interaction === 'toggle' && variant !== 'primary'")
    expect(buttonSrc).toContain("const liveSize = useReactiveProp('size', 'md')")
    expect(template).toContain('<Button size="xs" variant="secondary" @click="downloadStxFile()">Download .stx</Button>')

    const { buttonStateToggles } = require('../../storage/framework/defaults/functions/dashboard-button')
    const xsToggles = buttonStateToggles('secondary', 'xs', false, '')
    expect(xsToggles['h-6']).toBe(true)
    expect(xsToggles['h-8']).toBe(false)
    const mdToggles = buttonStateToggles('secondary', 'md', false, '')
    expect(mdToggles['h-8']).toBe(true)
    expect(mdToggles['h-6']).toBe(false)
  })

  it('manages deep-cloned undo/redo history, drag reordering, insert-after placement, and keyboard focus guards', () => {
    const v1 = buildStarterTemplate('saas')
    v1.title = 'Version One'
    const v2 = cloneBuilderDocument(v1)
    v2.title = 'Version Two'
    const v3 = cloneBuilderDocument(v1)
    v3.title = 'Version Three'

    // History push, trimming, undo, redo, and invalidation of redo stack on new edit
    let hist = createBuilderHistory()
    expect(undoBuilderHistory(hist, v1).document).toBeNull()
    expect(redoBuilderHistory(hist, v1).document).toBeNull()

    hist = pushBuilderHistory(hist, v1, 2)
    hist = pushBuilderHistory(hist, v2, 2)
    expect(hist.past).toHaveLength(2)
    // Mutating source v1 after pushing must not mutate stored snapshot
    v1.title = 'Mutated After Push'
    expect(hist.past[0]?.title).toBe('Version One')

    // Exceeding limit trims oldest snapshot
    const v4 = cloneBuilderDocument(v3)
    v4.title = 'Version Four'
    hist = pushBuilderHistory(hist, v3, 2)
    expect(hist.past.map(d => d.title)).toEqual(['Version Two', 'Version Three'])

    // Undo restores v3 and places v4 into future
    const undone = undoBuilderHistory(hist, v4, 2)
    expect(undone.document?.title).toBe('Version Three')
    expect(undone.history.past.map(d => d.title)).toEqual(['Version Two'])
    expect(undone.history.future.map(d => d.title)).toEqual(['Version Four'])

    // Redo restores v4 and pushes v3 back into past
    const redone = redoBuilderHistory(undone.history, undone.document!, 2)
    expect(redone.document?.title).toBe('Version Four')
    expect(redone.history.past.map(d => d.title)).toEqual(['Version Two', 'Version Three'])
    expect(redone.history.future).toHaveLength(0)

    // Pushing after undo clears future stack
    const branched = pushBuilderHistory(undone.history, undone.document!, 2)
    expect(branched.future).toHaveLength(0)

    // Drag reordering blocks without mutating input array
    const blocks = buildStarterTemplate('saas').blocks
    const firstId = blocks[0]!.id
    const thirdId = blocks[2]!.id
    const movedDown = reorderBuilderBlocks(blocks, firstId, thirdId)
    expect(movedDown[2]?.id).toBe(firstId)
    expect(blocks[0]?.id).toBe(firstId)
    const movedUp = reorderBuilderBlocks(movedDown, thirdId, firstId)
    expect(movedUp.map(b => b.id)).toHaveLength(blocks.length)
    expect(reorderBuilderBlocks(blocks, firstId, firstId).map(b => b.id)).toEqual(blocks.map(b => b.id))
    expect(reorderBuilderBlocks(blocks, 'missing', firstId).map(b => b.id)).toEqual(blocks.map(b => b.id))

    // Insert block after a chosen section or before footer by default
    const cta = createClientBlock('cta', 'Test Brand')
    const insertedAfterFirst = insertBuilderBlockAfter(blocks, firstId, cta)
    expect(insertedAfterFirst[1]?.id).toBe(cta.id)

    const insertedDefault = insertBuilderBlockAfter(blocks, null, cta)
    expect(insertedDefault[insertedDefault.length - 1]?.type).toBe('footer')
    expect(insertedDefault[insertedDefault.length - 2]?.id).toBe(cta.id)

    const footer = createClientBlock('footer', 'Test Brand')
    const insertedFooter = insertBuilderBlockAfter(blocks, null, footer)
    expect(insertedFooter[insertedFooter.length - 1]?.id).toBe(footer.id)

    // Keyboard shortcut guard skips editable targets and allows canvas/buttons
    expect(isEditableKeyboardTarget({ tagName: 'INPUT' } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'textarea' } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'SELECT' } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: true } as unknown as EventTarget)).toBe(true)
    expect(isEditableKeyboardTarget({ tagName: 'DIV', isContentEditable: false } as unknown as EventTarget)).toBe(false)
    expect(isEditableKeyboardTarget({ tagName: 'BUTTON' } as unknown as EventTarget)).toBe(false)
    expect(isEditableKeyboardTarget(null)).toBe(false)

    // Studio UI contracts for v2 capabilities & polish fixes
    const component = read('storage/framework/defaults/resources/components/Dashboard/Library/PageBuilderDashboard.stx')
    const template = component.slice(component.indexOf('</script>'))
    expect(component).toContain("useEventListener('keydown', handleStudioKeydown)")
    expect(component).toContain("useEventListener('beforeunload',")
    expect(component).not.toMatch(/(?<![.\w])(?:document|window)\./)
    expect(template).toContain('ariaLabel="Undo last change"')
    expect(template).toContain('ariaLabel="Redo change"')
    expect(template).toContain('draggable="true"')
    expect(template).toContain('@dragstart.stop="handleOutlineDragStart(block.id, $event)"')
    expect(template).toContain('@drop.prevent.stop="handleOutlineDrop(block.id)"')
    expect(template).toContain('data-canvas-block-toolbar')
    expect(template).toContain('aria-label="Insert section below"')
    expect(template).toContain('sm:grid-cols-2 lg:grid-cols-4')
    expect(template).toContain('aria-label="Open live route in a new tab"')
    expect(template).toContain('<Button size="xs" variant="secondary" @click="sourceWrap.set(!sourceWrap())">')
    expect(template).not.toContain('<Button size="md" variant="secondary" @click="sourceWrap.set(!sourceWrap())">')
  })
})
