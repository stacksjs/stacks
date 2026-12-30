import { describe, expect, test } from 'bun:test'
import { isFullyCapturedPayment, paymentInstrumentFingerprint } from '../src/payment-intent'

describe('payment intent checks', () => {
  const charge = {
    livemode: false, disputed: false, amount_refunded: 0, amount_captured: 1250,
    currency: 'usd', payment_intent: 'pi_share', refunded: false, paid: true, captured: true,
  }
  const intent = {
    id: 'pi_share', amount: 1250, currency: 'usd', status: 'succeeded' as const,
    livemode: false, amount_received: 1250, latest_charge: charge,
  }

  test('requires an expanded, intact charge for the same intent and mode', () => {
    expect(isFullyCapturedPayment(intent, false)).toBe(true)
    expect(isFullyCapturedPayment(intent, true)).toBe(false)
    expect(isFullyCapturedPayment({ ...intent, latest_charge: { ...charge, payment_intent: { id: intent.id } } }, false)).toBe(true)

    for (const patch of [
      { latest_charge: null }, { latest_charge: 'ch_missing' }, { status: 'processing' as const }, { livemode: true },
      { amount_received: 1000 }, { amount: 0, amount_received: 0, latest_charge: { ...charge, amount_captured: 0 } },
    ])
      expect(isFullyCapturedPayment({ ...intent, ...patch }, false)).toBe(false)

    for (const patch of [
      { amount_refunded: 1 }, { amount_captured: 1 }, { disputed: true }, { livemode: true },
      { paid: false }, { captured: false }, { refunded: true }, { currency: 'eur' },
      { payment_intent: 'pi_wrong' }, { payment_intent: { id: 'pi_wrong' } }, { payment_intent: null },
    ])
      expect(isFullyCapturedPayment({ ...intent, latest_charge: { ...charge, ...patch } }, false)).toBe(false)
  })
})

test('reads a card or SEPA fingerprint only from an expanded method', () => {
  expect(paymentInstrumentFingerprint({ payment_method: { card: { fingerprint: 'fp_card' } } })).toBe('fp_card')
  expect(paymentInstrumentFingerprint({ payment_method: { sepa_debit: { fingerprint: 'fp_iban' } } })).toBe('fp_iban')
  expect(paymentInstrumentFingerprint({ payment_method: { card: { fingerprint: '  ' } } })).toBeNull()
  expect(paymentInstrumentFingerprint({ payment_method: { card: { fingerprint: null } } })).toBeNull()
  expect(paymentInstrumentFingerprint({ payment_method: 'pm_123' })).toBeNull()
  expect(paymentInstrumentFingerprint({})).toBeNull()
})
