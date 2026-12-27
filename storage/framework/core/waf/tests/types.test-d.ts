import type {
  WafActiveMode,
  WafHttpMethod,
  WafMode,
  WafOptions,
  WafParanoiaLevel,
  WafProtocol,
  WafRequest,
} from '../src/index'
import { DEFAULT_ALLOWED_METHODS } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Paranoia = Expect<Equal<WafParanoiaLevel, 1 | 2 | 3 | 4>>
type _Mode = Expect<Equal<WafMode, 'off' | 'detection' | 'blocking'>>
type _ActiveMode = Expect<Equal<WafActiveMode, 'detection' | 'blocking'>>
type _DefaultMethods = Expect<Equal<typeof DEFAULT_ALLOWED_METHODS, readonly WafHttpMethod[]>>

const _proto: WafProtocol = 'HTTP/2'
const _customMethod: WafHttpMethod = 'PURGE'
void _proto
void _customMethod

// Readonly arrays accepted on WafOptions
const _opts: WafOptions = {
  mode: 'blocking',
  paranoiaLevel: 2,
  rules: ['crs-setup.conf', 'rules/REQUEST-942.conf'] as const,
  bypassPaths: ['/health'] as const,
  allowedMethods: ['GET', 'POST', 'PATCH'] as const,
}
void _opts

const _req: WafRequest = {
  method: 'POST',
  uri: '/api/items',
  protocol: 'HTTP/1.1',
  headers: [['content-type', 'application/json']],
  clientAddress: '127.0.0.1',
  clientPort: 50000,
  serverAddress: '127.0.0.1',
  serverPort: 3000,
}
void _req

// @ts-expect-error paranoia level must be 1..4
const _badParanoia: WafParanoiaLevel = 5
void _badParanoia

type _All = [_Paranoia, _Mode, _ActiveMode, _DefaultMethods]
export type { _All }
