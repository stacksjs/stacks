import { formatCurrency } from '@stacksjs/commerce/money'
import { config } from '@stacksjs/config'
import { escapeHtml, mail, safe, template } from '@stacksjs/email'

export interface OrderConfirmationItem {
  name: string
  qty: number
  /** Integer minor units of the order's currency. */
  lineTotal: number
}

export interface OrderConfirmationOptions {
  to: string
  orderId: number | string
  customerName?: string
  items: OrderConfirmationItem[]
  /** The amounts below are integer minor units of this currency (1999 is $19.99). */
  currency?: string
  subtotal: number
  /** Taken off the subtotal by discounts; the row is left out when 0. */
  discount?: number
  /** What the discount was ("BUY 4, GET 4 FREE"). */
  discountTitle?: string
  shipping: number
  total: number
  shippingAddress?: string
  /** Absolute URL the receipt CTA should link to (e.g. `/orders/123?key=...`). */
  orderUrl: string
}

/**
 * Send the post-checkout receipt email.
 *
 * Uses `resources/emails/order-confirmation.stx` for the layout. The
 * template renders the items table, totals, and a "View your order"
 * CTA back to the storefront. Failures bubble up as rejected
 * promises — the calling action should `.catch()` so a mailer
 * outage doesn't fail the order.
 */
export async function sendOrderConfirmation(options: OrderConfirmationOptions): Promise<void> {
  const appName = config.app.name || 'Stacks'
  const fromAddress = config.email.from?.address || 'hello@stacksjs.com'

  const currency = options.currency || 'USD'

  const { html, text } = await template('order-confirmation', {
    variables: {
      orderId: options.orderId,
      orderUrl: options.orderUrl,
      customerName: options.customerName || 'there',
      // A template variable is a scalar - an array would be interpolated as
      // "[object Object],[object Object]". The rows are rendered here and
      // marked safe, with every value the customer supplied escaped first.
      itemRows: safe(renderItemRows(options.items, currency)),
      subtotal: options.subtotal,
      shipping: options.shipping,
      total: options.total,
      // Formatted here, through @stacksjs/commerce/money, so the template
      // never has to know the amounts are minor units or which currency.
      subtotalLabel: formatCurrency(options.subtotal, currency),
      shippingLabel: formatCurrency(options.shipping, currency),
      discountLabel: options.discount ? `-${formatCurrency(options.discount, currency)}` : '',
      discountTitle: options.discountTitle || '',
      totalLabel: formatCurrency(options.total, currency),
      shippingAddress: options.shippingAddress || '',
      appName,
    },
    subject: `Your ${appName} order #${options.orderId} is confirmed`,
  })

  await mail.sendOrFail({
    to: [options.to],
    from: { name: appName, address: fromAddress },
    subject: `Your ${appName} order #${options.orderId} is confirmed`,
    html,
    text,
  })
}

function escapeTemplateHtml(value: string): string {
  return escapeHtml(value)
    .replace(/\{\{/g, '&#123;&#123;')
    .replace(/\}\}/g, '&#125;&#125;')
}

function renderItemRows(items: OrderConfirmationItem[], currency: string): string {
  return items
    .map(item => `<tr>
      <td style="padding: 12px 0; color: #d4d4d4; font-size: 15px;">${escapeTemplateHtml(item.name)} &times; ${Number(item.qty) || 0}</td>
      <td style="padding: 12px 0; color: #ececec; font-size: 15px; text-align: right;">${escapeTemplateHtml(formatCurrency(Number(item.lineTotal) || 0, currency))}</td>
    </tr>`)
    .join('\n')
}

export default sendOrderConfirmation
