import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const ROOT = join(import.meta.dir, '../..')
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')

describe('Phase 4c-1: mutation double-submit guards, busy close locks, and URL encoding', () => {
  it('KanbanBoardDashboard and KanbanCardDialog guard composer/comment/label submits and lock modal close while busy', () => {
    const board = read('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardDashboard.stx')
    expect(board).toContain('const creatingCard = state(false)')
    expect(board).toContain('const creatingColumn = state(false)')
    expect(board).toContain('if (creatingCard())')
    expect(board).toContain('if (creatingColumn())')
    expect(board).toContain('if (created)\n        closeCardComposer()')
    expect(board).toContain('if (created)\n        closeColumnComposer()')

    const dialog = read('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanCardDialog.stx')
    expect(dialog).toContain('const submittingComment = state(false)')
    expect(dialog).toContain('const creatingLabel = state(false)')
    expect(dialog).toContain('savingCommentId() === null && !submittingComment() && !creatingLabel()')
  })

  it('Teams dashboards guard all mutations, ConfirmDialog close, and encode URL params', () => {
    const people = read('storage/framework/defaults/resources/components/Dashboard/Teams/TeamPeopleDashboard.stx')
    expect(people).toContain('if (isInviting())')
    expect(people).toContain('if (busyMemberId() !== null)')
    expect(people).toContain('if (busyInvitationId() !== null)')
    expect(people).toContain("busyMemberId() === null && (memberToRemove.set(null), removeError.set(''))")
    expect(people).toContain("busyInvitationId() === null && (invitationToRevoke.set(null), revokeError.set(''))")
    expect(people).not.toMatch(/\$\{teamId\(\)\}/)
    expect(people).not.toMatch(/\$\{member\.id\}/)
    expect(people).not.toMatch(/\$\{invitation\.id\}/)

    const invite = read('storage/framework/defaults/resources/components/Dashboard/Teams/TeamInvitationDashboard.stx')
    expect(invite).toContain('if (isAccepting() || isSwitching())')
  })

  it('Permissions, ActivityLog, EventAnalytics, Queue, and Jobs guard concurrent mutations and close actions', () => {
    const perms = read('storage/framework/defaults/resources/components/Dashboard/Management/PermissionsDashboard.stx')
    expect(perms).toContain('if (submittingRole()) return')
    expect(perms).toContain('if (submittingPerm()) return')
    expect(perms).toContain('if (!user || savingUserRoles()) return')
    expect(perms).toContain('if (savingUserRoles()) return')
    expect(perms).toContain('if (!role || savingRolePerms()) return')
    expect(perms).toContain('if (savingRolePerms()) return')
    expect(perms).toContain(':error="deleteError()"')

    const activity = read('storage/framework/defaults/resources/components/Dashboard/Data/ActivityLog.stx')
    expect(activity).toContain('if (!row || working())')
    expect(activity).toContain('@close="!working() && confirmingDelete.set(null)"')

    expect(read('storage/framework/defaults/resources/components/Dashboard/Analytics/EventAnalytics.stx')).toContain('if (isRecording())')
    expect(read('storage/framework/defaults/resources/components/Dashboard/Queue/QueueDashboard.stx')).toContain('if (isRetrying())')

    for (const file of [
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Jobs/JobHistory.stx',
    ]) {
      const src = read(file)
      expect(src).toContain('const retryingJobId = state<string | null>(null)')
      expect(src).toContain('if (!jobId || retryingJobId() !== null)')
      expect(src).toContain('finally {\n    retryingJobId.set(null)')
    }
  })

  it('Content dashboards and all 7 editor dialogs guard against double submits and encode IDs', () => {
    for (const file of [
      'storage/framework/defaults/resources/components/Dashboard/Content/PagesDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/PostsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/ContentTaxonomyDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/AuthorsDashboard.stx',
    ]) {
      const src = read(file)
      expect(src).toContain('if (saving())')
      expect(src).toContain('|| deleting()')
      expect(src).toContain('encodeURIComponent(String(')
    }

    const comments = read('storage/framework/defaults/resources/components/Dashboard/Content/CommentsDashboard.stx')
    expect(comments).toContain('if (updatingId())')
    expect(comments).toContain('if (!comment || deleting())')
    expect(comments).toContain('encodeURIComponent(String(comment.id))')

    const files = read('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx')
    expect(files).toContain('if (creatingFolder())')
    expect(files).toContain('if (!files.length || uploading())')
    expect(files).toContain('if (!item || deleting())')

    for (const dialog of [
      'storage/framework/defaults/resources/components/Dashboard/Content/PageEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/PostEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/AuthorEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/TaxonomyEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/SeoEditorDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/CreateFolderDialog.stx',
      'storage/framework/defaults/resources/components/Dashboard/Content/FileUploadDialog.stx',
    ]) {
      expect(read(dialog)).toContain('busy()')
    }
  })

  it('dashboard client functions URL-encode dynamic path and query parameters', () => {
    expect(read('storage/framework/defaults/functions/inbox.ts')).toContain('encodeURIComponent(String(range))')
    expect(read('storage/framework/defaults/functions/monitoring/errors.ts')).toContain('encodeURIComponent(String(id))')
    expect(read('storage/framework/defaults/functions/notifications/deliveries.ts')).toContain('encodeURIComponent(String(delivery.id))')
  })
})

describe('Phase 4c-2: Commerce and Delivery mutation guards and URL encoding', () => {
  it('all Commerce and Delivery dashboards guard concurrent saves/deletes/patches and URL-encode dynamic IDs', () => {
    const base = 'storage/framework/defaults/resources/components/Dashboard/Commerce'
    const saveDeleteDashboards = [
      'CommerceCategoriesDashboard.stx',
      'CommerceCouponsDashboard.stx',
      'CommerceCustomersDashboard.stx',
      'CommerceDiscountsDashboard.stx',
      'CommerceGiftCardsDashboard.stx',
      'CommerceManufacturersDashboard.stx',
      'CommerceOrdersDashboard.stx',
      'CommerceProductsDashboard.stx',
      'CommerceReviewsDashboard.stx',
      'CommerceTaxesDashboard.stx',
      'CommerceUnitsDashboard.stx',
      'CommerceUpsellsDashboard.stx',
      'CommerceVariantsDashboard.stx',
      'PrintDevicesDashboard.stx',
      'ProductWaitlistDashboard.stx',
      'RestaurantWaitlistDashboard.stx',
      'Delivery/CouriersDashboard.stx',
      'Delivery/DeliveryRoutesDashboard.stx',
      'Delivery/DigitalDeliveriesDashboard.stx',
      'Delivery/LicenseKeysDashboard.stx',
      'Delivery/ShippingMethodsDashboard.stx',
      'Delivery/ShippingRatesDashboard.stx',
      'Delivery/ShippingZonesDashboard.stx',
    ]
    for (const file of saveDeleteDashboards) {
      const src = read(`${base}/${file}`)
      expect(src).toMatch(/if \((?:!review \|\| )?(?:saving|isSaving)\(\)\)/)
      expect(src).toMatch(/\|\| (?:deleting|isDeleting|deleteBusy)\(\)\)/)
      expect(src).toContain('encodeURIComponent(String(')
      expect(src).not.toMatch(/\/api\/dashboard\/commerce\/[^`]*\$\{(?:current|review|record|payment)\.id\}/)
    }

    expect(read(`${base}/PrintLogsDashboard.stx`)).toContain('if (!record || deleting())')
    expect(read(`${base}/PrintLogsDashboard.stx`)).toContain('encodeURIComponent(String(record.id))')
    expect(read(`${base}/CommerceReviewsDashboard.stx`)).toContain('if (busyId())')
    expect(read(`${base}/RestaurantWaitlistDashboard.stx`)).toContain('if (busyId())')
    expect(read(`${base}/CommercePaymentsDashboard.stx`)).toContain('encodeURIComponent(String(payment.id))')
    expect(read(`${base}/CommercePosDashboard.stx`)).toContain('?ids=${encodeURIComponent(ids.join(\',\'))}')
  })

  it('all 11 Commerce and Delivery dialogs guard submit() with busy()', () => {
    const base = 'storage/framework/defaults/resources/components/Dashboard/Commerce'
    const dialogs = [
      'CommerceCategoryDialog.stx',
      'CommerceCustomerDialog.stx',
      'CommerceDiscountDialog.stx',
      'CommerceManufacturerDialog.stx',
      'CommerceProductDialog.stx',
      'CommerceReviewEditDialog.stx',
      'CommerceTaxDialog.stx',
      'PrintDeviceDialog.stx',
      'Delivery/CourierDialog.stx',
      'Delivery/DigitalDeliveryDialog.stx',
      'Delivery/ShippingZoneDialog.stx',
    ]
    for (const file of dialogs) {
      const src = read(`${base}/${file}`)
      expect(src).toMatch(/function submit\(\): void \{\s*if \(busy\(\)/)
    }
  })
})
