import type { MarketplaceItemKind, MarketplaceSearchQuery } from '@stacksjs/registry'
import { Action } from '@stacksjs/actions/runtime'
import { response } from '@stacksjs/router'
import { dashboardOperationalError, requireDashboardAdmin } from '../dashboard-response'
import { searchDashboardMarketplace } from './marketplace-service'

const ALLOWED_KINDS = new Set<MarketplaceItemKind>(['library', 'component', 'function', 'plugin', 'app', 'stack'])
const ALLOWED_PRICING = new Set(['free', 'paid', 'one-time', 'subscription'] as const)
const ALLOWED_SORTS = new Set(['name', 'newest', 'price-asc', 'price-desc'] as const)

export default new Action({
  name: 'MarketplaceIndex',
  description: 'List and search Stacks Marketplace listings for the admin dashboard storefront',
  method: 'GET',
  async handle(request) {
    const denied = await requireDashboardAdmin(request)
    if (denied)
      return denied

    try {
      const url = new URL(request.url, 'http://localhost')
      const text = url.searchParams.get('q')?.trim() || undefined
      const rawKind = url.searchParams.get('kind')?.trim() || undefined
      const rawPricing = url.searchParams.get('pricing')?.trim() || undefined
      const tag = url.searchParams.get('tag')?.trim() || undefined
      const rawSort = url.searchParams.get('sort')?.trim() || undefined
      const verifiedOnly = url.searchParams.get('verified') === 'true'

      const query: MarketplaceSearchQuery = {
        ...(text ? { text } : {}),
        ...(rawKind && ALLOWED_KINDS.has(rawKind as MarketplaceItemKind) ? { kind: rawKind as MarketplaceItemKind } : {}),
        ...(rawPricing && ALLOWED_PRICING.has(rawPricing as 'free' | 'paid' | 'one-time' | 'subscription')
          ? { pricing: rawPricing as 'free' | 'paid' | 'one-time' | 'subscription' }
          : {}),
        ...(tag ? { tag } : {}),
        ...(verifiedOnly ? { verifiedOnly: true } : {}),
        ...(rawSort && ALLOWED_SORTS.has(rawSort as 'name' | 'newest' | 'price-asc' | 'price-desc')
          ? { sort: rawSort as 'name' | 'newest' | 'price-asc' | 'price-desc' }
          : {}),
      }

      const data = searchDashboardMarketplace(query)
      return response.json(data)
    }
    catch (error) {
      return dashboardOperationalError(error, 'Failed to load marketplace catalog.', 'MarketplaceIndex')
    }
  },
})
