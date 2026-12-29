import type {
  RdapLookupOptions,
  SocksCommand,
  SocksProxyType,
  TcpWhoisOptions,
  WhoIsDefaultParsedData,
  WhoIsEncoding,
  WhoIsOptions,
  WhoIsParseTemplate,
  WhoIsRawResponse,
  WhoIsResponse,
  WhoIsServerTld,
  WhoIsTargetOptions,
} from '../src/index'
import { batchWhois, lookup, rdapLookup, whois } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _EncodingOpt = Expect<Equal<WhoIsOptions['encoding'], WhoIsEncoding | null | undefined>>

const _enc: WhoIsEncoding = 'utf-8'
const _customEnc: WhoIsEncoding = 'iso-8859-1'
void _enc
void _customEnc

const _tpl: WhoIsParseTemplate = {
  'Domain Name': '',
  'Domain Status': [] as const,
}

const _opts: WhoIsOptions = {
  encoding: 'utf8',
  parseData: _tpl,
}

const _domains = ['stacksjs.com', 'example.com'] as const
const _batch = () => batchWhois(_domains, true, 2, true, _opts)
const _rawWhois = () => whois('example.com', false)
const _rawRdap = () => rdapLookup('example.com', { parse: false })
const _customLookup = () => lookup('example.com', { parseData: { 'Domain Name': '', 'Registrar': '' } })
const _defaultLookup = () => lookup('example.com')
const _customBatch = () => batchWhois(_domains, true, 2, true, { parseData: { Registrar: '' } })
const _rawBatch = () => batchWhois(_domains, false, 1, false)
void [_batch, _rawWhois, _rawRdap, _customLookup, _defaultLookup, _customBatch, _rawBatch]

const _tld: WhoIsServerTld = 'com'
declare const _targetOpts: WhoIsTargetOptions
declare const _tcpOpts: TcpWhoisOptions
declare const _rdapOpts: RdapLookupOptions
void [_tld, _targetOpts, _tcpOpts, _rdapOpts]

type _All = [
  _EncodingOpt,
  Expect<Equal<Awaited<ReturnType<typeof _rawWhois>>, WhoIsRawResponse>>,
  Expect<Equal<Awaited<ReturnType<typeof _rawRdap>>, WhoIsRawResponse>>,
  Expect<Equal<Awaited<ReturnType<typeof _customLookup>>, WhoIsResponse<{ 'Domain Name': string, 'Registrar': string }>>>,
  Expect<Equal<Awaited<ReturnType<typeof _defaultLookup>>, WhoIsResponse<WhoIsDefaultParsedData>>>,
  Expect<Equal<Awaited<ReturnType<typeof _customBatch>>, WhoIsResponse<{ Registrar: string }>[]>>,
  Expect<Equal<Awaited<ReturnType<typeof _rawBatch>>, WhoIsRawResponse[]>>,
  Expect<Equal<SocksCommand, 'connect' | 'bind' | 'associate'>>,
  Expect<Equal<SocksProxyType, 4 | 5>>,
]
export type { _All }
