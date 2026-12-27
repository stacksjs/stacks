import type { CdnPurgeProviders } from '../src/cdn-purge'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// CdnPurgeProviders.resolveCloudflareCdnPlan accepts unknown config, never any
type PlanFn = NonNullable<CdnPurgeProviders['resolveCloudflareCdnPlan']>
export type _ResolvePlanConfigNotAny = AssertTrue<IsAny<Parameters<PlanFn>[0]> extends false ? true : false>
