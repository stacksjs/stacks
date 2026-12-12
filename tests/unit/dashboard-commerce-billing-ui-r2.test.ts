import { afterEach, describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

const ROOT = resolve(import.meta.dir, '../..')
const COMP_DIR = join(ROOT, 'storage/framework/defaults/resources/components/Dashboard')

const originalFetch = globalThis.fetch

describe('Phase 4a financial safety, currency parity, UTC dates & billing UI', () => {
  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('fetchBillingOverview handles numeric IDs and non-finite timestamps without throwing', async () => {
    globalThis.fetch = (async () => new Response(JSON.stringify({
      subscription: {
        id: 101,
        plan: 'pro',
        status: 'active',
        unit_price: 2900,
        ends_at: Number.NaN,
      },
      defaultPaymentMethod: {
        id: 55,
        brand: 'visa',
        last4: '4242',
      },
      paymentMethods: [
        { id: 55, brand: 'visa', last4: '4242', exp_month: 12, exp_year: 2029 },
      ],
      transactions: [
        { id: 9001, name: 'Pro Plan', description: 'Monthly', amount: 2900, currency: 'EUR', type: 'charge', provider_id: 'ch_1' },
      ],
      unavailable: [],
    }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })) as typeof fetch

    const { fetchBillingOverview } = await import('../../storage/framework/defaults/functions/billing/dashboard')
    const overview = await fetchBillingOverview()
    expect(overview.subscription?.id).toBe('101')
    expect(overview.subscription?.periodEnd).toBe('')
    expect(overview.paymentMethods[0]?.id).toBe('55')
    expect(overview.paymentMethods[0]?.isDefault).toBe(true)
    expect(overview.transactions[0]?.id).toBe('9001')
    expect(overview.transactions[0]?.currency).toBe('EUR')
  })

  it('financial dialogs and dashboards enforce double-submit guards and lock modals while busy', () => {
    const checks: Array<[string, string[]]> = [
      ['Commerce/PaymentRefundDialog.stx', ['if (busy() || !valid())', ':closable="!busy()"']],
      ['Commerce/CommercePaymentsDashboard.stx', ['if (!payment || refunding())', '<ErrorBanner']],
      ['Commerce/CommercePosCheckoutDialog.stx', ['if (busy())', 'searchCustomersSoon.cancel()', 'onDestroy']],
      ['Commerce/CommercePosDashboard.stx', ['if (checkoutBusy() || cartLines().length === 0)', '<ErrorBanner']],
      ['Marketing/CampaignDeliveryDialog.stx', ['if (busy())', 'parseDashboardDate(', ':closable="!busy()"']],
      ['Marketing/CampaignsDashboard.stx', ['if (saving())', 'if (!current || deliveryBusy())', '<ErrorBanner']],
      ['Commerce/CommerceGiftCardDialog.stx', ['if (busy() || !valid())', 'parseDashboardDate(', ':closable="!busy()"', "mode() === 'edit' ? null : undefined"]],
      ['Commerce/CommerceOrderDialog.stx', ['if (busy() || !valid())', 'parseDashboardDate(', ':closable="!busy()"', '/^[A-Z]{3}$/']],
      ['Commerce/CommerceCouponDialog.stx', ['if (busy() || !valid())', ':closable="!busy()"', "mode() === 'edit' ? null : undefined"]],
      ['Commerce/CommerceUpsellDialog.stx', ['if (busy() || !valid())', ':closable="!busy()"', "mode() === 'edit' ? null : undefined"]],
      ['Marketing/SocialPostDialog.stx', ['parseDashboardDate(', 'serializeUtcTimestamp(', ':closable="!busy()"']],
      ['Commerce/Delivery/DeliveryRouteDialog.stx', ['parseDashboardDate(', 'if (busy())', ':closable="!busy()"']],
      ['Marketing/AbandonedCartsDashboard.stx', ['parseDashboardDate(', ':for="campaign in campaigns()"', '<ErrorBanner']],
      ['Marketing/CampaignsTable.stx', ['replaceAll(\'-\', \' \')', 'Number.isNaN(date.getTime())', "label: 'Cancel delivery'"]],
      ['Billing/BillingTransactionHistory.stx', ['formatCurrency(', "sortKey: 'amount'"]],
    ]

    for (const [rel, needles] of checks) {
      const source = readFileSync(join(COMP_DIR, rel), 'utf8')
      for (const needle of needles)
        expect(source).toContain(needle)
    }
  })

  it('shipping dialogs, tables, and dashboards respect dynamic defaultCurrency without hardcoded $0.00', () => {
    const rateDash = readFileSync(join(COMP_DIR, 'Commerce/Delivery/ShippingRatesDashboard.stx'), 'utf8')
    expect(rateDash).not.toContain("'$0.00'")
    expect(rateDash).toContain('formatCurrency(0, currency)')
    expect(rateDash).toContain(':default-currency="defaultCurrency()"')

    const methodDialog = readFileSync(join(COMP_DIR, 'Commerce/Delivery/ShippingMethodDialog.stx'), 'utf8')
    expect(methodDialog).toContain('moneyInputStep(defaultCurrency())')
    expect(methodDialog).toContain(':closable="!busy()"')

    const rateDialog = readFileSync(join(COMP_DIR, 'Commerce/Delivery/ShippingRateDialog.stx'), 'utf8')
    expect(rateDialog).toContain('moneyInputStep(defaultCurrency())')
    expect(rateDialog).toContain(':closable="!busy()"')
  })

  it('picker dialogs clean up timers, KanbanCardDialog unwraps closable signals, and all busy Commerce/Marketing modals lock while busy', () => {
    const picker = readFileSync(join(COMP_DIR, 'Commerce/CommerceProductPicker.stx'), 'utf8')
    expect(picker).toContain('useClickOutside(')
    expect(picker).toContain('onDestroy(')
    expect(picker).toContain('role="combobox"')

    const kanbanDialog = readFileSync(join(COMP_DIR, 'Kanban/KanbanCardDialog.stx'), 'utf8')
    expect(kanbanDialog).toContain(':closable="!deleting() && editingCommentId() === null && savingCommentId() === null && !submittingComment() && !creatingLabel()"')
    expect(kanbanDialog).toContain('stopAssigneeSearch()')

    const deliveryPagination = readFileSync(join(COMP_DIR, 'Commerce/Delivery/DeliveryPagination.stx'), 'utf8')
    expect(deliveryPagination).toContain('Math.max(1, Math.ceil(')
    expect(deliveryPagination).toContain(':for="page in displayedPages()"')

    const taxesTable = readFileSync(join(COMP_DIR, 'Commerce/CommerceTaxesTable.stx'), 'utf8')
    expect(taxesTable).toContain("sortKey: 'rate'")
    expect(taxesTable).toContain(':page-reset-key="pageResetKey()"')

    const productDetail = readFileSync(join(COMP_DIR, 'Commerce/CommerceProductDetailDashboard.stx'), 'utf8')
    expect(productDetail).toContain('encodeURIComponent(id)')

    const busyDialogs = [
      'Commerce/CommerceCategoryDialog.stx',
      'Commerce/CommerceCustomerDialog.stx',
      'Commerce/CommerceDiscountDialog.stx',
      'Commerce/CommerceManufacturerDialog.stx',
      'Commerce/CommerceProductDialog.stx',
      'Commerce/CommerceReviewEditDialog.stx',
      'Commerce/CommerceTaxDialog.stx',
      'Commerce/CommerceUnitDialog.stx',
      'Commerce/CommerceVariantDialog.stx',
      'Commerce/Delivery/CourierDialog.stx',
      'Commerce/Delivery/DigitalDeliveryDialog.stx',
      'Commerce/Delivery/LicenseKeyDialog.stx',
      'Commerce/Delivery/ShippingZoneDialog.stx',
      'Commerce/PrintDeviceDialog.stx',
      'Marketing/CampaignDialog.stx',
      'Marketing/MarketingListDialog.stx',
      'Marketing/RecoveryCampaignDialog.stx',
    ]
    for (const rel of busyDialogs) {
      const source = readFileSync(join(COMP_DIR, rel), 'utf8')
      expect(source).toContain(':closable="!busy()"')
    }
  })
})
