import type {
  ComplianceCspMode,
  ComplianceDatabaseDriver,
  ComplianceInputs,
} from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Csp = Expect<Equal<ComplianceCspMode, 'off' | 'report-only' | 'enforced'>>
type _InputCsp = Expect<Equal<ComplianceInputs['headers']['csp'], ComplianceCspMode>>
type _InputDb = Expect<Equal<ComplianceInputs['database']['driver'], ComplianceDatabaseDriver>>

const _dbKnown: ComplianceDatabaseDriver = 'postgres'
const _dbCustom: ComplianceDatabaseDriver = 'cockroachdb'
void _dbKnown
void _dbCustom

const _mfaRoles: ComplianceInputs['auth']['mfaRequired'] = { roles: ['admin', 'owner'] as const }
void _mfaRoles

type _All = [_Csp, _InputCsp, _InputDb]
export type { _All }
