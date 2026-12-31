import type { StacksBrowserConfig } from '../types/globals'

const stacksConfig: StacksBrowserConfig = globalThis.__STACKS_CONFIG__ || {}
export const publishableKey: string = stacksConfig.FRONTEND_STRIPE_PUBLIC_KEY || ''

export interface StripeElementLike {
  mount: (domElement: string | HTMLElement) => void
  unmount?: () => void
  destroy?: () => void
}

export interface StripeElementsLike {
  create: (type: string, options?: Record<string, unknown>) => StripeElementLike
}

export interface StripeClientLike {
  elements: (options: { clientSecret: string }) => StripeElementsLike
  confirmCardSetup: (clientSecret: string, data: Record<string, unknown>) => Promise<{ setupIntent?: unknown, error?: unknown }>
  confirmCardPayment: (clientSecret: string, data: Record<string, unknown>) => Promise<{ paymentIntent?: unknown, error?: unknown }>
  createPaymentMethod: (data: Record<string, unknown>) => Promise<{ paymentMethod?: unknown, error?: unknown }>
  confirmPayment: (data: Record<string, unknown>) => Promise<{ paymentIntent?: unknown, error?: unknown }>
}

let client: StripeClientLike | null = null

// `@stripe/stripe-js` is an opt-in dependency, loaded lazily only when a
// Stripe card/payment element is actually mounted. Install it (`bun add
// @stripe/stripe-js`) when you enable Stripe payments in your config.
async function loadStripe(key: string): Promise<StripeClientLike | null> {
  let stripeJs: typeof import('@stripe/stripe-js')

  try {
    stripeJs = await import('@stripe/stripe-js')
  }
  catch {
    throw new Error(
      'Stripe is being used but the `@stripe/stripe-js` package is not installed. '
      + 'It is an opt-in dependency - run `bun add @stripe/stripe-js` to enable Stripe payments in the browser.',
    )
  }

  return await stripeJs.loadStripe(key) as unknown as StripeClientLike | null
}

function requireStripeClient(): StripeClientLike {
  if (!client)
    throw new Error('Stripe client has not been initialized. Call loadCardElement() or loadPaymentElement() first.')

  return client
}

export async function loadCardElement(clientSecret: string): Promise<StripeElementLike> {
  client = await loadStripe(publishableKey)

  const elements = requireStripeClient().elements({ clientSecret })
  const cardElement = elements.create('card')

  cardElement.mount('#card-element')

  return cardElement
}

export async function loadPaymentElement(clientSecret: string): Promise<StripeElementsLike> {
  client = await loadStripe(publishableKey)

  const elements = requireStripeClient().elements({ clientSecret })

  const paymentElement = elements.create('payment', {
    fields: { billingDetails: 'auto' },
  })

  paymentElement.mount('#payment-element')

  return elements
}

export async function confirmCardSetup(clientSecret: string, elements: StripeElementLike | StripeElementsLike): Promise<{ setupIntent: unknown, error: unknown }> {
  const data = await requireStripeClient().confirmCardSetup(clientSecret, { payment_method: { card: elements } })

  const { setupIntent, error } = data

  return { setupIntent, error }
}

export async function confirmCardPayment(clientSecret: string, elements: StripeElementLike | StripeElementsLike): Promise<{ paymentIntent: unknown, error: unknown }> {
  try {
    const data = await requireStripeClient().confirmCardPayment(clientSecret, {
      payment_method: {
        card: elements,
        billing_details: {
          name: stacksConfig.USER_NAME || '',
        },
      },
    })

    const { paymentIntent, error } = data

    return { paymentIntent, error }
  }
  catch (err) {
    console.error('Error confirming card payment:', err)
    return { paymentIntent: null, error: err }
  }
}

export async function createPaymentMethod(elements: StripeElementLike | StripeElementsLike): Promise<{ paymentMethod: unknown, error: unknown }> {
  try {
    const data = await requireStripeClient().createPaymentMethod({
      type: 'card',
      card: elements,
    })

    const { paymentMethod, error } = data

    return { paymentMethod, error }
  }
  catch (err) {
    console.error('Error creating payment method:', err)
    return { paymentMethod: null, error: err }
  }
}

export async function confirmPayment(elements: StripeElementsLike): Promise<{ paymentIntent: unknown, error: unknown }> {
  try {
    const data = await requireStripeClient().confirmPayment({
      elements,
      confirmParams: {
        return_url: `${window.location.origin}/settings/billing`,
      },
    })

    const { paymentIntent, error } = data

    return { paymentIntent, error }
  }
  catch (err) {
    console.error('Error confirming card payment:', err)
    return { paymentIntent: null, error: err }
  }
}
