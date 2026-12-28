import { confirmCardSetup, confirmPayment, loadCardElement, loadPaymentElement } from '@stacksjs/browser/utils/billable'
import { computed } from '@stacksjs/stx'
import { usePaymentStore } from '../../stores/payment'

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
]

export function useBillable() {
  // Imported modules own their dependencies. STX browser auto-imports are
  // injected into the template script entry, not into every module the entry
  // bundles.
  const paymentStore = usePaymentStore()

  function convertUnixTimestampToDate(timestamp: number): string {
    if (!Number.isFinite(timestamp))
      return ''

    const date = new Date(timestamp * 1000)
    if (Number.isNaN(date.getTime()))
      return ''

    const day = date.getDate()
    const month = MONTH_NAMES[date.getMonth()]
    const year = date.getFullYear()

    return `${month} ${day}, ${year}`
  }

  function formatTimestampDate(timestamp: string): string {
    if (!timestamp)
      return ''

    const date = new Date(timestamp)
    if (Number.isNaN(date.getTime()))
      return ''

    const day = date.getDate()
    const month = MONTH_NAMES[date.getMonth()]
    const year = date.getFullYear()

    return `${month} ${day}, ${year}`
  }

  async function loadCardForm(clientSecret: string): Promise<boolean> {
    const isCreated = await loadCardElement(clientSecret)

    return isCreated
  }

  async function loadPaymentForm(clientSecret: string): Promise<boolean> {
    const isCreated = await loadPaymentElement(clientSecret)

    return isCreated
  }

  async function handleAddPaymentMethod(clientSecret: string, elements: Parameters<typeof confirmCardSetup>[1]) {
    try {
      const { error, setupIntent } = await confirmCardSetup(clientSecret, elements)

      if (error) {
        console.error(error.message)
      }
      else {
        await paymentStore.storePaymentMethod(setupIntent.payment_method)

        if (!paymentStore.hasPaymentMethods) {
          await paymentStore.setUserDefaultPaymentMethod(setupIntent.payment_method)
        }
      }
    }
    catch (err) {
      console.error('Error processing payment:', err)
      // Handle any unexpected errors
    }
  }

  async function handlePayment(elements: Parameters<typeof confirmPayment>[0]) {
    try {
      await confirmPayment(elements)
    }
    catch (err) {
      console.error('Error processing payment:', err)
      // Handle any unexpected errors
    }
  }

  function isEmpty(object: unknown): boolean {
    return !object // Checks for null or undefined
      || (typeof object === 'object'
        && Object.keys(object).length === 0)
  }

  const updatingPlanState = computed(() => {
    return !isEmpty(paymentStore.getCurrentPlan) && paymentStore.getPlanState
  })

  const showCurrentPlan = computed(() => {
    return !isEmpty(paymentStore.getCurrentPlan) && !paymentStore.getPlanState
  })

  const showPlans = computed(() => {
    return isEmpty(paymentStore.getCurrentPlan)
  })

  function editPlan() {
    paymentStore.openPlans()
  }

  function cancelEditPlan() {
    paymentStore.closePlans()
  }

  return {
    loadCardForm,
    loadPaymentForm,
    handleAddPaymentMethod,
    handlePayment,
    isEmpty,
    convertUnixTimestampToDate,
    formatTimestampDate,
    editPlan,
    updatingPlanState,
    showCurrentPlan,
    cancelEditPlan,
    showPlans,
  }
}
