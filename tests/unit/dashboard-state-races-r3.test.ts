import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => dashboardSource(join(ROOT, rel), 'utf8')

describe('Phase 4b: store races, cross-record corruption, debounce cleanup, and loadSeq guards', () => {
  it('kanbanStore guards openCard patches/rollbacks by cardId, splits createError, adds boardsRequest, and encodes IDs', () => {
    const src = read('storage/framework/defaults/views/dashboard/stores/kanban.ts')
    expect(src).toContain('const createError = state<string | null>(null)')
    expect(src).toContain('let boardsRequest = 0')
    expect(src).toContain('req !== boardsRequest')
    expect(src).toContain('function patchCard(cardId: number, partial: Partial<CardDetail>)')
    expect(src).toContain('if (oc && oc.id === cardId)')
    expect(src).toContain('if (openCard()?.id === snapshot.id)')
    expect(src).toContain('createError.set(e instanceof Error ? e.message : String(e))')
    expect(src).toContain('/api/dashboard/kanban/boards/${encodeURIComponent(String(id))}')
    expect(src).toContain('/api/dashboard/kanban/cards/${encodeURIComponent(String(cardId))}/labels')
    expect(src).toContain('/api/dashboard/kanban/comments/${encodeURIComponent(String(commentId))}')
    expect(src).not.toContain('function patchOpenCard(')

    const boardsDash = read('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardsDashboard.stx')
    expect(boardsDash).toContain('kanban.createError()')
    expect(boardsDash).toContain('if (submitting())')
    expect(boardsDash).toContain(':closable="!submitting()"')
    expect(boardsDash).toContain('onMount(() => {\n    void kanban.loadBoards()')
  })

  it('rbacStore guards load() with loadSeq and invalidates userRoles/rolePermissions caches on refresh', () => {
    const src = read('storage/framework/defaults/views/dashboard/stores/rbac.ts')
    expect(src).toContain('let loadSeq = 0')
    expect(src).toContain('req !== loadSeq')
    expect(src).toContain('userRoles.set({})')
    expect(src).toContain('rolePermissions.set({})')
  })

  it('useServerList handlePopState clears pending search timer and restores headerSort from URL', () => {
    const src = read('storage/framework/defaults/functions/dashboard-list.ts')
    expect(src).toContain('if (timer) {\n      clearTimeout(timer)\n      timer = null\n    }')
    expect(src).toContain('nextSort && nextDirection && allowedSortValues.has(nextSort)')
    expect(src).toContain('headerSort.set(')
  })

  it('LogsDashboard cancels pending search debounce in resetFilters', () => {
    const src = read('storage/framework/defaults/resources/components/Dashboard/Infrastructure/LogsDashboard.stx')
    expect(src).toContain('function resetFilters(): void {\n  scheduleSearch.cancel()')
  })

  it('InboxSettingsDashboard splits saveError/isSaving from loadError/isLoading so retry does not wipe edits', () => {
    const src = read('storage/framework/defaults/resources/components/Dashboard/Email/InboxSettingsDashboard.stx')
    expect(src).toContain('const isSaving = state(false)')
    expect(src).toContain('const saveError = state(\'\')')
    expect(src).toContain('if (!loadedPreference() || isSaving() || isLoading())')
    expect(src).toContain('<ErrorBanner :message="saveError()" :loading="isSaving()" @retry="saveSettings" />')
  })

  it('Monitoring, Email, Webhooks, SEO, and Commerce guard against cross-record and stale async responses', () => {
    const errors = read('storage/framework/defaults/resources/components/Dashboard/Monitoring/ErrorDashboard.stx')
    expect(errors).toContain('const mutating = state(false)')
    expect(errors).toContain('e && e.type === error.type && e.message === error.message')
    expect(errors).toContain(':closable="!deleting()"')

    const inbox = read('storage/framework/defaults/resources/components/Dashboard/Email/InboxDashboard.stx')
    expect(inbox).toContain('let loadSeq = 0')
    expect(inbox).toContain('selectedEmailId() === email.id')
    const deletion = inbox.slice(inbox.indexOf('async function confirmDelete'), inbox.indexOf('onMount(() =>'))
    expect(deletion).toContain('mailbox() === originalMailbox')
    expect(deletion).toMatch(/loadSeq\+\+\s+isLoading.set\(false\)/)
    expect(deletion).toMatch(/if \(selectedEmailId\(\) === email.id\)\s+closeEmail\(\)/)

    const captured = read('storage/framework/defaults/resources/components/Dashboard/Email/CapturedMailDashboard.stx')
    expect(captured).toContain('let listVersion = 0')
    expect(captured).toContain('if (version !== listVersion)')

    const webhooks = read('storage/framework/defaults/resources/components/Dashboard/Webhooks/WebhooksDashboard.stx')
    expect(webhooks).toContain('if (deliveriesEndpoint()?.id !== endpoint.id) {\n    deliveries.set([])')
    expect(webhooks).toContain(':loading="busyId() === deliveriesEndpoint()?.id" :disabled="busyId() !== \'\'"')

    const seo = read('storage/framework/defaults/resources/components/Dashboard/Content/SeoDashboard.stx')
    expect(seo).toContain('let loadSeq = 0')
    expect(seo).toContain('if (!mounted || req !== loadSeq)')

    const upsell = read('storage/framework/defaults/resources/components/Dashboard/Commerce/CommerceUpsellDetailsDialog.stx')
    expect(upsell).toContain('/api/dashboard/commerce/upsells/${encodeURIComponent(String(id))}')
    expect(upsell).toContain('catch (error) {\n    if (loadedFor === id)')
    expect(upsell).toContain('finally {\n    if (loadedFor === id)')
    expect(upsell).toContain('<ErrorBanner :message="responsesError()"')

    const productDetail = read('storage/framework/defaults/resources/components/Dashboard/Commerce/CommerceProductDetailDashboard.stx')
    expect(productDetail).toContain('let loadSeq = 0')
    expect(productDetail).toContain('effect(() => {\n  const nextId = productId()')
  })

  it('all 13 read loaders guard against overlapping out-of-order responses with monotonic loadSeq', () => {
    const files = [
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/CloudDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/ServersDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/ServerlessDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/MailboxesDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Infrastructure/ServerDetailsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/App/SourceInventory.stx',
      'storage/framework/defaults/resources/components/Dashboard/App/RequestsOverview.stx',
      'storage/framework/defaults/resources/components/Dashboard/Queue/QueueDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/AuthorsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/ContentTaxonomyDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Teams/TeamPeopleDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Data/ActivityLog.stx',
    ]

    for (const file of files) {
      const src = read(file)
      expect(src).toContain('let loadSeq = 0')
      expect(src).toContain('if (req !== loadSeq)')
      expect(src).toContain('if (req === loadSeq)')
    }
  })
})
