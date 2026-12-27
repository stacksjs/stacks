import type { EmailSDK } from '../src/sdk/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _TemplateData = Expect<Equal<Parameters<EmailSDK['sendTemplate']>[0]['data'], Record<string, unknown>>>
type _EmailMetadata = Expect<Equal<NonNullable<Awaited<ReturnType<EmailSDK['getEmail']>>>['metadata'], Record<string, unknown>>>

type _All = [_TemplateData, _EmailMetadata]
export type { _All }
