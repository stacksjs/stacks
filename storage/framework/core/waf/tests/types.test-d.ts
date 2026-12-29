import type {
  WafActiveMode,
  WafDecision,
  WafHttpMethod,
  WafLibraryFileName,
  WafMode,
  WafOptions,
  WafParanoiaLevel,
  WafProtocol,
  WafRequest,
} from '../src/index'
import { DEFAULT_ALLOWED_METHODS, findWafLibrary, libraryFileName } from '../src/index'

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
  headers: [['content-type', 'application/json']] as const,
  clientAddress: '127.0.0.1',
  clientPort: 50000,
  serverAddress: '127.0.0.1',
  serverPort: 3000,
}
void _req

// WafDecision discriminates on matched and enforced
export function checkDecisionNarrowing(decision: WafDecision): void {
  if (!decision.matched) {
    type _UnmatchedEnforced = Expect<Equal<typeof decision.enforced, false>>
    type _UnmatchedRule = Expect<Equal<typeof decision.ruleId, undefined>>
    const _u: [_UnmatchedEnforced, _UnmatchedRule] = [true, true]
    void _u
  }

  if (decision.enforced) {
    type _EnforcedMatched = Expect<Equal<typeof decision.matched, true>>
    const _e: _EnforcedMatched = true
    void _e
  }

  if (decision.bodyTruncated) {
    type _Orig = Expect<Equal<typeof decision.originalBodyBytes, number>>
    type _Inspected = Expect<Equal<typeof decision.inspectedBodyBytes, number>>
    const _t: [_Orig, _Inspected] = [true, true]
    void _t
  }
  else {
    type _NoOrig = Expect<Equal<typeof decision.originalBodyBytes, undefined>>
    const _nt: _NoOrig = true
    void _nt
  }
}

const _macLib = libraryFileName('darwin')
const _winLib = libraryFileName('win32')
const _anyLib = libraryFileName()
const _find = () => findWafLibrary(undefined, { ZIG_WAF_LIBRARY: '/tmp/libzig-waf.dylib' } as const)
void [_macLib, _winLib, _anyLib, _find]

// @ts-expect-error paranoia level must be 1..4
const _badParanoia: WafParanoiaLevel = 5
void _badParanoia

type _All = [
  _Paranoia,
  _Mode,
  _ActiveMode,
  _DefaultMethods,
  Expect<Equal<typeof _macLib, 'libzig-waf.dylib'>>,
  Expect<Equal<typeof _winLib, 'zig-waf.dll'>>,
  Expect<Equal<typeof _anyLib, WafLibraryFileName>>,
]
export type { _All }
