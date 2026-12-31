import { describe, expect, test } from 'bun:test'
import { existsSync, readdirSync } from 'node:fs'
import { dashboardSource } from './dashboard-source'
import { join, resolve } from 'node:path'

function dashboardTemplates(directory: string): string[] {
  const files: string[] = []

  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    if (entry.isDirectory())
      files.push(...dashboardTemplates(path))
    else if (path.endsWith('.stx'))
      files.push(path)
  }

  return files
}

describe('dashboard button contract', () => {
  test('documents the canonical dashboard action contract', () => {
    // The contract lives in the skill's components reference, which SKILL.md links.
    const entry = dashboardSource(
      resolve('storage/framework/defaults/ai/skills/stacks-dashboard/SKILL.md'),
      'utf8',
    )
    expect(entry).toContain('(references/components-and-actions.md)')
    const skill = dashboardSource(
      resolve('storage/framework/defaults/ai/skills/stacks-dashboard/references/components-and-actions.md'),
      'utf8',
    )

    expect(skill).toContain('Use `Dashboard/UI/Button.stx` for every dashboard action.')
    expect(skill).toContain('`bg-gradient-to-b from-blue-500 to-blue-600`')
    expect(skill).toContain('Use `tag="a"` whenever `href` is reactive')
    expect(skill).toContain('Prefer component events and named slots')
  })

  test('uses one canonical reusable button component', () => {
    const button = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx'),
      'utf8',
    )

    expect(existsSync(resolve('storage/framework/defaults/resources/components/Button.stx'))).toBe(false)
    expect(existsSync(resolve('storage/framework/defaults/resources/components/Buttons/BaseButton.stx'))).toBe(false)
    // The variant colours live in functions/dashboard-button.ts, shared by
    // the server render and the live `:variant` toggles (stacksjs/stacks#3180).
    const variants = dashboardSource(resolve('storage/framework/defaults/functions/dashboard-button.ts'), 'utf8')
    expect(variants).toContain('bg-gradient-to-b from-blue-500 to-blue-600')
    expect(button).toContain("import { buttonVariantClasses } from '../../../../functions/dashboard-button'")
    expect(button).toContain("variant?: 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger' | 'success' | 'warning'")
    expect(button).toContain("tag?: 'button' | 'a'")
    expect(button).toContain('class?: string')
    expect(button).toContain("class: customClass = ''")
    expect(button).toContain('customClass,')
    expect(button).toContain("const liveDownload = useReactiveProp('download', '')")
    expect(button).toContain("const liveType = useReactiveProp('type', 'button')")
    expect(button).toContain("const liveForm = useReactiveProp('form', '')")
    expect(button.match(/:form="liveForm\(\) \|\| undefined"/g)).toHaveLength(2)
    expect(button).not.toContain('dataAction')
    expect(button).not.toContain('dataCloseModal')
    expect(button).not.toContain('dataEmailId')
    expect(button).not.toContain('dataErrorMessage')
    expect(button).not.toContain('dataErrorType')
    expect(button).not.toContain('dataMethodId')
    expect(button).toContain("const livePressed = useReactiveProp('pressed', false)")
    expect(button).toContain("interaction?: 'action' | 'toggle'")
    expect(button).toContain("@if(interaction === 'toggle')")
    expect(button).toContain("interaction === 'toggle'")
    expect(button).toContain('].filter(Boolean).join')
    expect(button).toContain(':aria-pressed="String(livePressed())"')

    const pressedStateFiles = [
      'storage/framework/defaults/resources/components/Dashboard/UI/Button.stx',
      'storage/framework/defaults/resources/components/Dashboard/Queries/QueryDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Email/InboxDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Email/EmailActivityDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Settings/DashboardSidebarStylePicker.stx',
      'storage/framework/defaults/resources/components/Dashboard/Settings/DashboardThemePicker.stx',
      'storage/framework/defaults/resources/components/Dashboard/Ci/CiDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardsDashboard.stx',
      'storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanCardDialog.stx',
    ]

    for (const file of pressedStateFiles) {
      const source = dashboardSource(resolve(file), 'utf8')
      const pressedExpressions = [...source.matchAll(/:aria-pressed="([^"]+)"/g)].map(match => match[1])

      expect(pressedExpressions.length).toBeGreaterThan(0)
      expect(pressedExpressions.every(expression => expression.startsWith('String('))).toBe(true)
    }
  })

  test('keeps the Deployment primary style exclusive to the canonical component', () => {
    const buttonPath = resolve('storage/framework/defaults/resources/components/Dashboard/UI/Button.stx')
    const files = [
      ...dashboardTemplates(resolve('storage/framework/defaults/resources/components/Dashboard')),
      ...dashboardTemplates(resolve('storage/framework/defaults/views/dashboard')),
    ]

    for (const file of files) {
      if (file === buttonPath)
        continue

      const source = dashboardSource(file, 'utf8')
      expect(source).not.toContain('bg-gradient-to-b from-blue-500 to-blue-600')
    }
  })

  test('keeps native dashboard buttons limited to semantic state controls', () => {
    const files = [
      ...dashboardTemplates(resolve('storage/framework/defaults/resources/components/Dashboard')),
      ...dashboardTemplates(resolve('storage/framework/defaults/views/dashboard')),
    ]
    const allowedStyledControls = [
      'aria-label="Close window"',
      '@click="requestSelectFile(file.name)"',
    ]

    for (const file of files) {
      if (file.endsWith('/UI/Button.stx'))
        continue

      const source = dashboardSource(file, 'utf8')
      const nativeButtons = [...source.matchAll(/<button\b[\s\S]*?>/g)].map(match => match[0])
      const locallyStyledActions = nativeButtons.filter(button =>
        /(?:bg-gradient|(?:bg|from|to)-(?:blue|red|green|orange)-(?:4|5|6|7)00)/.test(button),
      )

      expect(locallyStyledActions.every(button =>
        allowedStyledControls.some(marker => button.includes(marker)),
      )).toBe(true)
    }
  })

  test('keeps fixed dialogs inside the shared dashboard modal layer', () => {
    const files = [
      ...dashboardTemplates(resolve('storage/framework/defaults/resources/components/Dashboard')),
      ...dashboardTemplates(resolve('storage/framework/defaults/views/dashboard')),
    ]
    const missing: string[] = []

    for (const file of files) {
      const source = dashboardSource(file, 'utf8')
      const fixedLayers = [...source.matchAll(/<div\b[\s\S]*?>/g)]
        .map(match => match[0])
        .filter(element =>
          /\bfixed inset-(?:0|y-0)\b/.test(element)
          && /(?::if=|x-show=|role="(?:alert)?dialog")/.test(element)
          && !element.includes('dashboard-mobile-sidebar-open'),
        )

      if (fixedLayers.some(element => !element.includes('dashboard-modal-layer')))
        missing.push(file)
    }

    expect(missing).toEqual([])
  })

  test('routes primary commerce actions through the canonical component', () => {
    const files = [
      'CommerceProductsDashboard.stx',
      'CommerceProductDialog.stx',
      'CommerceProductDeleteDialog.stx',
      'CommerceProductDetailDashboard.stx',
      'CommerceCustomersDashboard.stx',
      'CommerceCustomerDialog.stx',
      'CommerceCustomerDeleteDialog.stx',
      'CommerceCustomerDetailsDialog.stx',
      'CommerceOrdersDashboard.stx',
      'CommerceOrderDialog.stx',
      'CommerceOrderDeleteDialog.stx',
      'CommerceOrderDetailsDialog.stx',
      'CommerceCouponsDashboard.stx',
      'CommerceCouponDialog.stx',
      'CommerceCouponDeleteDialog.stx',
      'CommerceCouponDetailsDialog.stx',
      'CommerceGiftCardsDashboard.stx',
      'CommerceGiftCardDialog.stx',
      'CommerceGiftCardDeleteDialog.stx',
      'CommerceGiftCardDetailsDialog.stx',
      'CommerceCategoriesTable.stx',
      'CommerceManufacturersTable.stx',
      'CommerceUnitsTable.stx',
      'CommerceTaxesTable.stx',
      'CommerceVariantsTable.stx',
      'CommerceReviewsTable.stx',
      'CommerceProductsTable.stx',
      'CommerceCustomersTable.stx',
      'CommerceOrdersTable.stx',
      'CommerceCouponsTable.stx',
      'CommerceGiftCardsTable.stx',
      'CommercePaymentsTable.stx',
      'PrintDevicesTable.stx',
      'PrintLogsTable.stx',
      'ProductWaitlistTable.stx',
      'CommerceOverviewDashboard.stx',
      'CommercePosDashboard.stx',
      'CommercePosCatalog.stx',
      'CommercePosCart.stx',
      'CommercePosCheckoutDialog.stx',
      'CommercePosReceiptDialog.stx',
      'PaymentDetailsDialog.stx',
      'PaymentRefundDialog.stx',
      'Delivery/DeliveryOverviewDashboard.stx',
      'Delivery/ShippingMethodsDashboard.stx',
      'Delivery/CouriersDashboard.stx',
      'Delivery/DeliveryRoutesDashboard.stx',
      'Delivery/LicenseKeysDashboard.stx',
      'Delivery/ShippingZonesDashboard.stx',
      'Delivery/DigitalDeliveriesDashboard.stx',
      'Delivery/ShippingRatesDashboard.stx',
      'Delivery/DigitalDeliveryTable.stx',
      'Delivery/DeliveryRoutesTable.stx',
      'Delivery/LicenseKeysTable.stx',
      'Delivery/ShippingMethodsTable.stx',
      'Delivery/CouriersTable.stx',
      'Delivery/ShippingZonesTable.stx',
      'Delivery/ShippingRatesTable.stx',
      'Delivery/DeliveryPagination.stx',
    ]

    for (const file of files) {
      const source = dashboardSource(
        resolve('storage/framework/defaults/resources/components/Dashboard/Commerce', file),
        'utf8',
      )
      const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

      // `<Table` counts: a component that declares its row actions through
      // `UI/Table`'s `rowActions` prop has no controls of its own, and Table
      // renders those through `<Button>`. Table is itself held to this
      // contract, in the shared-controls list below - its sort headers, column
      // menu and pagination were four raw `<button>` elements until
      // stacksjs/stacks#2926. See also stacksjs/stacks#2924.
      expect(source).toMatch(/<(?:Button|ConfirmDialog|Table)\b/)
      expect(nativeButtons.every(button => button.includes('absolute inset-0 bg-black/45'))).toBe(true)
    }
  })

  test('routes shared dashboard controls through the canonical component', () => {
    const files = [
      'UI/Pagination.stx',
      'UI/Table.stx',
      'Models/ModelRecordCreate.stx',
      'UI/Modal.stx',
      'UI/Drawer.stx',
      'UI/ConfirmDialog.stx',
      'UI/EmptyState.stx',
      'Auth/ForgotPassword.stx',
      'Modals/BaseModal.stx',
      'Modals/Popups/Alert.stx',
      'Modals/Popups/Toast.stx',
      'Modals/ToastWrapper.stx',
      'Marketing/SocialPostsTable.stx',
      'Marketing/CampaignsTable.stx',
      'Marketing/MarketingListsTable.stx',
      'Marketing/MarketingListsDashboard.stx',
      'Marketing/CampaignsDashboard.stx',
      'Marketing/SocialPostsDashboard.stx',
      'Content/PostsDashboard.stx',
      'Content/PostEditorDialog.stx',
      'Content/PagesDashboard.stx',
      'Content/PageEditorDialog.stx',
      'Content/AuthorsDashboard.stx',
      'Content/AuthorEditorDialog.stx',
      'Content/ContentTaxonomyDashboard.stx',
      'Content/TaxonomyEditorDialog.stx',
      'Content/BlogDashboard.stx',
      'Content/BlogPostEditorDialog.stx',
      'Content/CommentsDashboard.stx',
      'Content/ContentDashboard.stx',
      'Content/SeoEditorDialog.stx',
      'Content/FileDetailsDrawer.stx',
      'Content/CreateFolderDialog.stx',
      'Content/FileUploadDialog.stx',
      'Notifications/NotificationDeliveryTable.stx',
      'Notifications/NotificationDeliveryDialog.stx',
      'Notifications/NotificationDeliveryHistory.stx',
      'Notifications/NotificationDeliveries.stx',
      'Notifications/NotificationDeliveryOverview.stx',
      'Billing/BillingSettings.stx',
      'Auth/AccessTokens.stx',
      'Auth/AccessTokenCreateDialog.stx',
      'Infrastructure/DnsRecordDialog.stx',
      'Infrastructure/LogDetailsDialog.stx',
      'Infrastructure/MailboxDetailsDialog.stx',
      'Infrastructure/CloudDetailsDialog.stx',
      'Infrastructure/HealthDashboard.stx',
      'Infrastructure/DnsDashboard.stx',
      'Infrastructure/CloudDashboard.stx',
      'Infrastructure/ServerlessDashboard.stx',
      'Infrastructure/InsightsDashboard.stx',
      'Infrastructure/ServerDetailsDashboard.stx',
      'Infrastructure/LogsDashboard.stx',
      'App/RequestsOverview.stx',
      'App/RequestDetailsDialog.stx',
      'App/SourceInventory.stx',
      'Realtime/RealtimeDashboard.stx',
      'Ci/CiRunHistoryDrawer.stx',
      'Queue/QueueDashboard.stx',
      'Jobs/JobTable.stx',
      'Jobs/JobDashboard.stx',
      'Jobs/JobHistory.stx',
      'Library/ComponentsDashboard.stx',
      'Library/DependenciesDashboard.stx',
      'Library/FunctionsDashboard.stx',
      'Library/SourceScaffoldDialog.stx',
      'Library/PackagesDashboard.stx',
      'Analytics/AnalyticsPageHeader.stx',
      'Analytics/AnalyticsHub.stx',
      'Analytics/EventAnalytics.stx',
      'Buddy/BuddyAssistant.stx',
      'Models/ModelsOverview.stx',
      'Management/AssignmentDrawer.stx',
      'Data/ActivityLog.stx',
      'Releases/ReleaseDashboard.stx',
      'Teams/TeamPeopleDashboard.stx',
    ]

    for (const file of files) {
      const source = dashboardSource(
        resolve('storage/framework/defaults/resources/components/Dashboard', file),
        'utf8',
      )
      const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

      // `<Table` counts too: a table that declares its row actions through
      // UI/Table renders them as Buttons there. AnalyticsPageHeader owns Refresh.
      expect(source).toMatch(/<(?:Button|Modal|Drawer|Table|AnalyticsPageHeader)\b/)
      const handRolled = nativeButtons.filter(button => !button.includes('inset-0'))
      // One disclosure is not an action: a run in the CI history is a row of
      // badge, name, commit and timings that opens its jobs. It was a `<div>`
      // with a click handler, which no keyboard reached; it is a real button
      // now, with the shared focus ring, and says whether it is open.
      if (file === 'Ci/CiRunHistoryDrawer.stx') {
        expect(handRolled).toHaveLength(1)
        expect(handRolled[0]).toContain('type="button"')
        expect(handRolled[0]).toContain(':aria-expanded="String(expandedRunId() === run.id)"')
        expect(handRolled[0]).toContain('@click="ci.toggleRunJobs(run.id)"')
        expect(handRolled[0]).toContain('focus-visible:ring-2 focus-visible:ring-blue-500/40 focus:outline-none')
        // What the drawer does (retry a failed load) still goes through Button.
        expect(source).toContain('<Button variant="secondary" size="xs" :loading="loading()" @click="retryDrilldown()">Retry</Button>')
        continue
      }

      expect(handRolled, `${file} hand-rolls a button`).toEqual([])
    }
  })

  test('routes content view actions through the canonical component', () => {
    const blog = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/BlogDashboard.stx'),
      'utf8',
    )
    const seo = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/SeoDashboard.stx'),
      'utf8',
    )

    for (const source of [blog, seo]) {
      // `<Table` counts, same as in the commerce list above: a component that
      // declares its row actions through `UI/Table`'s `rowActions` prop has no
      // controls of its own, and Table renders those through `<Button>`.
      // `SeoDashboard` has no `<Button>` of its own since stacksjs/stacks#2925.
      expect(source).toMatch(/<(?:Button|Table)\b/)
      expect(source).not.toMatch(/<button\b/)
    }
  })

  test('keeps permission navigation semantic while sharing its actions', () => {
    const source = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Management/PermissionsDashboard.stx'),
      'utf8',
    )
    const drawer = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Management/AssignmentDrawer.stx'),
      'utf8',
    )
    const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])
    const semanticControls = [
      "tabClass('roles')",
      "tabClass('permissions')",
      "tabClass('users')",
      "tabClass('matrix')",
      '@click="selectRole(role)"',
    ]

    expect(source).toContain('<AssignmentDrawer')
    expect(source).not.toContain('fixed inset-0')
    expect(drawer).toContain('<Drawer')
    expect(drawer).toContain('<Button')
    expect(nativeButtons.every(button => semanticControls.some(marker => button.includes(marker)))).toBe(true)
  })

  test('keeps appearance selectors native while sharing shell actions', () => {
    const appearance = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Settings/AppearanceSettingsDashboard.stx'),
      'utf8',
    )
    const appearanceView = dashboardSource(
      resolve('storage/framework/defaults/views/dashboard/settings/appearance.stx'),
      'utf8',
    )
    const layout = dashboardSource(
      resolve('storage/framework/defaults/views/dashboard/layouts/default.stx'),
      'utf8',
    )
    const sidebarStyle = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Settings/DashboardSidebarStylePicker.stx'),
      'utf8',
    )
    const appearanceButtons = [...sidebarStyle.matchAll(/<button\s+:for=.+?class="([^"]+)"/gs)].map(match => match[1])

    expect(appearance).toContain('<Button variant="secondary" size="sm" @click="resetAll()">')
    expect(appearance).toContain('<DashboardSidebarStylePicker />')
    expect(appearanceButtons).toHaveLength(1)
    expect(appearanceButtons.every(button => button.includes('appearance-option'))).toBe(true)
    expect(appearanceView).toContain('<AppearanceSettingsDashboard />')
    expect(appearanceView).not.toContain('<script')
    expect(layout).toContain('<Button variant="ghost" size="xs" iconOnly ariaLabel="Dismiss notification"')
    expect(layout).not.toMatch(/<button\b/)
  })

  test('keeps CI tabs and filters semantic while sharing drawer actions', () => {
    const source = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Ci/CiDashboard.stx'),
      'utf8',
    )
    const drawer = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Ci/CiRunHistoryDrawer.stx'),
      'utf8',
    )
    const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

    expect(source).toContain('<CiRunHistoryDrawer')
    expect(source).not.toContain('fixed inset-0')
    expect(drawer).toContain('<Drawer')
    expect(source).toContain(':aria-selected="String(activeTab() === org)"')
    expect(nativeButtons.every(button => button.includes('tabClass(') || button.includes('filterClass('))).toBe(true)
    // Opening a repository's runs is an action, so it is the shared Button and
    // not a tab or a filter styled by hand.
    expect(source).toContain('<Button variant="secondary" size="xs" class="shrink-0" :ariaLabel="\'Inspect CI runs for \' + repo.name" @click="ci.openDrilldown(repo)">Runs</Button>')
  })

  test('keeps model sorting semantic while sharing record actions', () => {
    const source = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordsDashboard.stx'),
      'utf8',
    )
    const editor = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordEdit.stx'),
      'utf8',
    )
    const actions = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordActions.stx'),
      'utf8',
    )
    const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

    expect((source.match(/<Button/g) || []).length).toBeGreaterThanOrEqual(7)
    expect(source).toContain('<ModelRecordActions')
    // View, edit and delete, the eye offered on every row, and one more
    // drawn per action the model lists under `dashboard.actions`.
    expect((actions.match(/<Button/g) || []).length).toBe(4)
    // Editing is a page of the record's own, not a dialog over the table.
    expect(source).not.toContain('<EditRecordModal')
    expect(editor).not.toContain('<Modal')
    expect(editor).toContain('<Button type="submit" variant="primary"')
    expect(source).toContain('interaction="toggle"')
    expect(source).toContain('@click="goToPage(page() + 1)"')
    expect(source).toContain('@click="goToPage(lastPage())"')
    expect(nativeButtons.every(button => button.includes('headerClass(column)'))).toBe(true)
  })

  test('keeps Kanban selection and card navigation semantic while sharing actions', () => {
    const index = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardsDashboard.stx'),
      'utf8',
    )
    const detail = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanBoardDashboard.stx'),
      'utf8',
    )
    const cardDialog = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Kanban/KanbanCardDialog.stx'),
      'utf8',
    )
    const indexButtons = [...index.matchAll(/<button\b[^>]*>/g)].map(match => match[0])
    const detailSource = `${detail}\n${cardDialog}`
    const detailButtons = [...detailSource.matchAll(/<button\b[^>]*>/g)].map(match => match[0])
    // The dialog reads its labels and assignees through the cardLabels() /
    // cardAssignees() derived signals rather than reaching into openCard()
    // twice. What this test guards is unchanged: every native button in the
    // dialog still carries the aria that makes it a real control.
    const semanticDetailControls = [
      ':aria-label="\'Open \' + card.title"',
      ':aria-pressed="String(cardLabels().some',
      ':aria-label="\'Use \' + color + \' label color\'"',
      ':aria-pressed="String(cardAssignees().some',
    ]

    expect((index.match(/<Button/g) || []).length).toBeGreaterThanOrEqual(4)
    expect((detailSource.match(/<Button/g) || []).length).toBeGreaterThanOrEqual(17)
    expect(indexButtons.every(button => button.includes('colorButtonClass(c)'))).toBe(true)
    expect(detailButtons.every(button => semanticDetailControls.some(marker => button.includes(marker)))).toBe(true)
  })

  test('keeps file navigation semantic while sharing all file actions', () => {
    const source = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/FileManagerDashboard.stx'),
      'utf8',
    )
    const details = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/FileDetailsDrawer.stx'),
      'utf8',
    )
    const folder = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/CreateFolderDialog.stx'),
      'utf8',
    )
    const upload = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/FileUploadDialog.stx'),
      'utf8',
    )
    const storagePanel = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Content/FileStoragePanel.stx'),
      'utf8',
    )
    const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g), ...storagePanel.matchAll(/<button\b[^>]*>/g)].map(match => match[0])
    const semanticNavigation = [
      'navRowClass',
      'aria-label="Grid view"',
      'aria-label="List view"',
      ':aria-current',
      'class="flex items-center max-w-md',
    ]

    expect((source.match(/<Button/g) || []).length).toBeGreaterThanOrEqual(6)
    expect(source).toContain('<FileDetailsDrawer')
    expect(source).toContain('<CreateFolderDialog')
    expect(source).toContain('<FileUploadDialog')
    expect(source).toContain('<ConfirmDialog')
    expect(source).not.toContain('fixed inset-0')
    expect(source).not.toContain('fixed inset-y-0')
    expect(storagePanel).not.toContain('fixed inset')
    expect(source).toMatch(/<Drawer :isOpen="storageDrawerOpen\(\)"[^>]*>\s*<FileStoragePanel /)
    expect(storagePanel).toContain('<Button :disabled="busy()" fullWidth @click="emit(\'upload\')">')
    expect(details).toContain('<Drawer')
    expect(details).toContain('<Button :if="safeFileUrl()" tag="a" :href="safeFileUrl()"')
    expect(folder).toContain('<Modal')
    expect(upload).toContain('<Modal')
    expect(source).not.toMatch(/<a\b[^>]*bg-blue-/)
    expect(nativeButtons.every(button => semanticNavigation.some(marker => button.includes(marker)))).toBe(true)
  })

  test('keeps infrastructure inspector cards semantic while sharing their actions', () => {
    const dashboardFiles = [
      'ServersDashboard.stx',
      'MailboxesDashboard.stx',
    ]

    for (const file of dashboardFiles) {
      const source = dashboardSource(
        resolve('storage/framework/defaults/resources/components/Dashboard/Infrastructure', file),
        'utf8',
      )
      const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

      expect(source).toContain('<Button')
      expect(source).not.toMatch(/<StxLink\b[^>]*bg-blue-/)

      if (file === 'ServersDashboard.stx') {
        const inspector = dashboardSource(
          resolve('storage/framework/defaults/resources/components/Dashboard/Infrastructure/ServerInspectorDialog.stx'),
          'utf8',
        )
        expect(source).toContain('<ServerInspectorDialog')
        expect(source).not.toContain('fixed inset-0')
        expect(inspector).toContain('<Modal')
        expect(inspector).toContain('<Button tag="a" :href="detailsPath()"')
      }

      expect(nativeButtons.every(button => button.includes(':for=') && button.includes('@click="inspect'))).toBe(true)
    }

    const resourceCard = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Infrastructure/CloudResourceButton.stx'),
      'utf8',
    )
    const resourceButtons = [...resourceCard.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

    expect(resourceButtons).toHaveLength(1)
    expect(resourceButtons[0]).toContain(':aria-label=')
    expect(resourceButtons[0]).toContain('@click="inspect"')
  })

  test('keeps error sorting and row navigation semantic while sharing row actions', () => {
    const source = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Monitoring/ErrorTable.stx'),
      'utf8',
    )
    // On UI/Table: sorting is Table's own header buttons and the row actions,
    // details included, are declared and rendered as Buttons there, so the
    // component has no native button left to keep semantic.
    expect(source).toMatch(/<Table(?=[\s/>])/)
    expect(source).not.toMatch(/<button\b/)
    for (const action of ['view', 'resolve', 'ignore', 'unresolve', 'delete'])
      expect(source).toContain(`action: '${action}'`)
    expect(source).toContain("emit(payload.action === 'view' ? 'row-click' : payload.action, payload.row)")
  })

  test('keeps email navigation semantic while sharing compose and message actions', () => {
    const actionFiles = [
      'InboxComposer.stx',
      'InboxMessageDetail.stx',
      'EmailSettingsList.stx',
    ]

    for (const file of actionFiles) {
      const source = dashboardSource(
        resolve('storage/framework/defaults/resources/components/Dashboard/Email', file),
        'utf8',
      )

      expect(source).toContain('<Button')
      expect(source).not.toMatch(/<button\b/)
    }

    const semanticFiles = [
      ['InboxDashboard.stx', [':aria-pressed']],
      ['EmailSidebar.stx', ["emit('update:active-folder'", "emit('category'"]],
      ['InboxMessageList.stx', ["emit('select', email)"]],
      ['EmailActivityDashboard.stx', ['changeTimeRange(']],
      ['EmailSettingsNavigation.stx', ["emit('select', section.id)"]],
    ] as const

    for (const [file, markers] of semanticFiles) {
      const source = dashboardSource(
        resolve('storage/framework/defaults/resources/components/Dashboard/Email', file),
        'utf8',
      )
      const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

      expect(nativeButtons.every(button => markers.some(marker => button.includes(marker)))).toBe(true)
    }

    const settingsView = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Email/InboxSettingsDashboard.stx'),
      'utf8',
    )

    expect(settingsView).toContain('<Button')
    expect(settingsView).toContain('<Toggle v-model:checked="vacationEnabled"')
    expect(settingsView).not.toMatch(/<button\b/)
    expect(settingsView).not.toMatch(/class="[^"]*{{/)

  })

  test('keeps query ranges semantic while sharing query actions', () => {
    const source = dashboardSource(
      resolve('storage/framework/defaults/resources/components/Dashboard/Queries/QueryDashboard.stx'),
      'utf8',
    )
    const nativeButtons = [...source.matchAll(/<button\b[^>]*>/g)].map(match => match[0])

    expect(source).toContain('<Button')
    expect(nativeButtons).toHaveLength(3)
    expect(nativeButtons.every(button => button.includes(':aria-pressed'))).toBe(true)
  })
})
