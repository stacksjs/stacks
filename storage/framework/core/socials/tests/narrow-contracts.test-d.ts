import type { ProviderConfig } from '../src/abstract'
import type { SocialProviderDescriptor } from '../src/registry'
import type { AppleIdTokenClaims, GitHubUser, ProviderInterface, SocialUser } from '../src/types'

type IsAny<T> = 0 extends (1 & T) ? true : false
type AssertTrue<T extends true> = T

// SocialUser.raw and index signatures are unknown, never any
export type _SocialUserRawNotAny = AssertTrue<IsAny<SocialUser['raw']> extends false ? true : false>
export type _GitHubUserIndexNotAny = AssertTrue<IsAny<GitHubUser[string]> extends false ? true : false>
export type _AppleClaimsIndexNotAny = AssertTrue<IsAny<AppleIdTokenClaims[string]> extends false ? true : false>

// ProviderConfig.guzzle and ProviderInterface.with carry narrow non-any value types
export type _ProviderConfigGuzzleNotAny = AssertTrue<IsAny<NonNullable<ProviderConfig['guzzle']>[string]> extends false ? true : false>
export type _ProviderWithParamNotAny = AssertTrue<IsAny<Parameters<ProviderInterface['with']>[0][string]> extends false ? true : false>

// SocialProviderDescriptor.driver uses contravariant never config instead of any
export type _DescriptorDriverParamNotAny = AssertTrue<IsAny<ConstructorParameters<SocialProviderDescriptor['driver']>[0]> extends false ? true : false>
