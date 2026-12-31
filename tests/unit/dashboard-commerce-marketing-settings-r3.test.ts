import { describe, expect, it } from 'bun:test'
import { readdirSync } from 'node:fs'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'

const DASHBOARD = join(import.meta.dir, '../../storage/framework/defaults/resources/components/Dashboard')
const read = (rel: string) => dashboardSource(join(DASHBOARD, rel), 'utf8')

function walkStx(dir: string): string[] {
  const out: string[] = []

  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory())
      out.push(...walkStx(full))
    else if (entry.name.endsWith('.stx'))
      out.push(full)
  }

  return out
}

describe('Round 3 Phase 6a: Commerce, Delivery, Marketing & Settings polish', () => {
  it('forwards combobox ARIA attributes in UI/Input and wires keyboard combobox in CommerceProductPicker', () => {
    const input = read('UI/Input.stx')
    expect(input).toContain("useReactiveProp('role'")
    expect(input).toContain("useReactiveProp('ariaExpanded'")
    expect(input).toContain("useReactiveProp('ariaControls'")
    expect(input).toContain("useReactiveProp('ariaAutocomplete'")
    expect(input).toContain("useReactiveProp('ariaActiveDescendant'")
    expect(input).toContain(':aria-activedescendant="liveAriaActiveDescendant() || null"')

    const picker = read('Commerce/CommerceProductPicker.stx')
    expect(picker).toContain("useRef<HTMLElement>('pickerRoot')")
    expect(picker).toContain("useId('commerce-product-picker')")
    expect(picker).not.toContain('Math.random()')
    expect(picker).toContain("event.key === 'ArrowDown'")
    expect(picker).toContain("event.key === 'ArrowUp'")
    expect(picker).toContain("event.key === 'Enter'")
    expect(picker).toContain(':ariaActiveDescendant="activeOptionId()"')
    expect(picker).toContain(':aria-selected=')
    expect(picker).toContain('role="alert"')
    // No nested button inside role="option"
    expect(picker).not.toMatch(/role="option"[\s\S]*?<button/)
  })

  it('passes :framed="false" on all 7 Delivery tables and hardens TabNavigation & DeliveryOverviewDashboard', () => {
    const tables = [
      'Commerce/Delivery/CouriersTable.stx',
      'Commerce/Delivery/DeliveryRoutesTable.stx',
      'Commerce/Delivery/DigitalDeliveryTable.stx',
      'Commerce/Delivery/LicenseKeysTable.stx',
      'Commerce/Delivery/ShippingMethodsTable.stx',
      'Commerce/Delivery/ShippingRatesTable.stx',
      'Commerce/Delivery/ShippingZonesTable.stx',
    ]
    for (const file of tables)
      expect(read(file), file).toContain(':framed="false"')

    const tabNav = read('Commerce/Delivery/TabNavigation.stx')
    expect(tabNav).toContain('data-stx-link')
    expect(tabNav).not.toContain("aria-current=\"{{ tab.value === modelValue ? 'page' : 'false' }}\"")
    expect(tabNav).toContain('@if(tab.value === modelValue)aria-current="page"@endif')
    expect(tabNav).toContain('function handleSelectChange')

    const overview = read('Commerce/Delivery/DeliveryOverviewDashboard.stx')
    const links = overview.match(/<a\b[^>]*href="\/commerce\/delivery\/[^"]+"[^>]*>/g) || []
    expect(links.length).toBe(4)
    for (const link of links)
      expect(link).toContain('data-stx-link')
  })

  it('validates PaymentRefundDialog, DeliveryRouteDialog, CommercePosCheckoutDialog, and CommerceProductDetailDashboard', () => {
    const refund = read('Commerce/PaymentRefundDialog.stx')
    expect(refund).toContain('function amountError()')
    expect(refund).toContain(':error="amountError()"')
    expect(refund).toContain(':disabled="busy()"')
    expect(refund).toContain('role="alert"')

    const payments = read('Commerce/CommercePaymentsDashboard.stx')
    expect(payments).toContain('const refundError = state')
    expect(payments).toContain(':error="refundError()"')

    const posCheckout = read('Commerce/CommercePosCheckoutDialog.stx')
    expect(posCheckout).toContain('<div :if="error()" role="alert"')
    expect((posCheckout.match(/:disabled="busy\(\)"/g) || []).length).toBeGreaterThanOrEqual(5)

    const routeDialog = read('Commerce/Delivery/DeliveryRouteDialog.stx')
    expect(routeDialog).toContain('Number.isFinite(parsedLastActive)')
    expect(routeDialog).toContain('<div :if="error()" role="alert"')

    const productDetail = read('Commerce/CommerceProductDetailDashboard.stx')
    expect(productDetail).toContain('const deleteError = state')
    expect(productDetail).toContain(':error="deleteError()"')
    expect(productDetail).toContain('role="alert"')
    expect(productDetail).toContain('>Retry</Button>')

    const productDelete = read('Commerce/CommerceProductDeleteDialog.stx')
    expect(productDelete).toContain("useReactiveProp('error'")
    expect(productDelete).toContain(':error="error()"')

    const charts = read('Commerce/CommerceOverviewCharts.stx')
    expect((charts.match(/role="img"/g) || []).length).toBe(2)
    expect((charts.match(/<SkeletonChart\b/g) || []).length).toBe(2)
  })

  it('marks decorative icons aria-hidden across all active Commerce & Delivery components', () => {
    const files = walkStx(join(DASHBOARD, 'Commerce')).filter(f => !f.endsWith('DeliveryPagination.stx'))
    const unhidden: string[] = []

    for (const file of files) {
      const source = dashboardSource(file, 'utf8')
      const matches = source.match(/<(?:span|div|i)\b[^>]*i-hugeicons-[^>]*>/g) || []

      for (const tag of matches) {
        if (!tag.includes('aria-hidden') && !tag.includes('aria-label') && !tag.includes('role='))
          unhidden.push(`${file.split('Commerce/')[1]}: ${tag}`)
      }
    }

    expect(unhidden).toEqual([])
  })

  it('fixes timezone/budget handling and mutation safety in Marketing components', () => {
    const campaign = read('Marketing/CampaignDialog.stx')
    expect(campaign).toContain('parseDashboardDate')
    expect(campaign).toContain('getTimezoneOffset()')
    expect(campaign).toContain('toISOString()')
    expect(campaign).toContain('current?.budget !== null && current?.budget !== undefined')
    expect(campaign).toContain('if (busy() || !canSubmit())')

    const social = read('Marketing/SocialPostsDashboard.stx')
    expect(social).toContain('parseDashboardDate')
    expect(social).toContain('if (saving())')
    expect(social).toContain('if (!current || deleting())')
    expect(social).toContain('encodeURIComponent(String(current.id))')
    expect(social).toContain('<ErrorBanner')
    expect(social).toContain('<div :if="summary().failed > 0" role="alert"')

    const lists = read('Marketing/MarketingListsDashboard.stx')
    expect(lists).toContain('if (saving())')
    expect(lists).toContain('if (!current || deleting())')
    expect(lists).toContain('encodeURIComponent(String(current.id))')
    expect(lists).toContain('<ErrorBanner')

    const listDialog = read('Marketing/MarketingListDialog.stx')
    expect(listDialog).toContain('if (busy() || !name().trim() || !slug().trim())')

    const listsTable = read('Marketing/MarketingListsTable.stx')
    expect(listsTable).toContain('role="img" tabindex="0" aria-label="Stored counters differ from membership rows"')
  })

  it('hardens Settings dashboards (SoftwareUpdate, MailSettings, SettingsCodeEditor)', () => {
    const updates = read('Settings/SoftwareUpdateDashboard.stx')
    expect(updates).toContain(':error="updateDialogError()"')
    expect(updates).toContain(':error="restartDialogError()"')
    expect(updates).toContain('if (requestingRestart())')
    expect(updates).toContain('@close="closeRestartDialog()"')

    const mail = read('Settings/MailSettingsDashboard.stx')
    expect(mail).toContain('<ErrorBanner')
    expect((mail.match(/:disabled="isBusy\(\)"/g) || []).length).toBeGreaterThanOrEqual(15)
    expect(mail).toContain(':disabled="isBusy() || clearSmtpPassword()"')
    expect(mail).toContain(':disabled="isBusy() || clearSesSecretAccessKey()"')
    expect(mail).toContain(':disabled="isBusy() || clearSendgridApiKey()"')
    expect(mail).toContain(':disabled="isBusy() || clearMailgunApiKey()"')
    expect(mail).toContain(':disabled="isBusy() || clearMailtrapToken()"')

    const editor = read('Settings/SettingsCodeEditor.stx')
    expect(editor).toContain("if (!event.shiftKey && key === 's' && !readonly() && !loading())")
  })
})
