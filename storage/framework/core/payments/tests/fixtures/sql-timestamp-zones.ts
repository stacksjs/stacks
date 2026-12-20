/**
 * Reads the stored UTC literal `2026-12-25 10:00:00` through each payments
 * path that parses one, and prints what it got. Run in a chosen TZ by
 * `sql-timestamp-zones.test.ts`.
 */
import { renderInvoiceHtml } from '../../src/billable/invoice-pdf'
import { trialEndsAt } from '../../src/billable/trials'
import { calculatePeriodHours, currentBillingPeriod } from '../../src/metered-billing'

const now = new Date('2026-12-25T20:00:00.000Z')
console.log(JSON.stringify({
  trialEndsAt: trialEndsAt({ trial_ends_at: '2026-12-25 10:00:00' })?.toISOString(),
  periodHours: calculatePeriodHours('2026-12-25 10:00:00', currentBillingPeriod(now), { now }),
  // 23:30 UTC is still the 25th; read as local time east of UTC it is the 26th.
  invoiceDated25th: renderInvoiceHtml({ id: 'in_1', date: '2026-12-25 23:30:00', currency: 'usd', items: [] }, { vendor: 'Acme' }).includes('2026-12-25'),
}))
