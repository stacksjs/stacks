import type { GiftCards } from '../../types/defaults'
import { createCommerceResource } from './commerce-resource'

const resource = createCommerceResource<GiftCards>({
  endpoint: '/commerce/gift-cards',
  storageKey: 'giftCards',
  singular: 'gift card',
  plural: 'gift cards',
})

export function useGiftCards() {
  return {
    giftCards: resource.items,
    fetchGiftCards: resource.fetchAll,
    createGiftCard: resource.create,
    updateGiftCard: resource.update,
    deleteGiftCard: resource.remove,
  }
}
