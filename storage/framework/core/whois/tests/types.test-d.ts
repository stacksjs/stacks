import type { WhoIsEncoding, WhoIsOptions, WhoIsParseTemplate } from '../src/index'
import { batchWhois } from '../src/index'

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
void _batch

type _All = [_EncodingOpt]
export type { _All }
