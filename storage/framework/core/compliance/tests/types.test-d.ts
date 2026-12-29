import type {
  ComplianceCspMode,
  ComplianceDatabaseDriver,
  ComplianceExitCode,
  ComplianceInputs,
  EvidenceContext,
  EvidenceFile,
  EvidenceItem,
  EvidenceStatus,
} from '../src/index'
import { evidenceFile } from '../src/index'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Csp = Expect<Equal<ComplianceCspMode, 'off' | 'report-only' | 'enforced'>>
type _InputCsp = Expect<Equal<ComplianceInputs['headers']['csp'], ComplianceCspMode>>
type _InputDb = Expect<Equal<ComplianceInputs['database']['driver'], ComplianceDatabaseDriver>>
type _ExitCode = Expect<Equal<ComplianceExitCode, 0 | 1>>
type _EvidenceStatus = Expect<Equal<EvidenceStatus, 'collected' | 'unavailable'>>
type _EvidenceFileName = Expect<Equal<EvidenceItem['file'], `${string}.json`>>

const _dbKnown: ComplianceDatabaseDriver = 'postgres'
const _dbCustom: ComplianceDatabaseDriver = 'cockroachdb'
void _dbKnown
void _dbCustom

const _mfaRoles: ComplianceInputs['auth']['mfaRequired'] = { roles: ['admin', 'owner'] as const }
void _mfaRoles

export function checkEvidenceDiscrimination(
  file: EvidenceFile<{ count: number }>,
  item: EvidenceItem,
  ctx: EvidenceContext,
): void {
  if (file.status === 'collected') {
    type _Data = Expect<Equal<typeof file.data, { count: number }>>
    type _Reason = Expect<Equal<typeof file.reason, undefined>>
    const _ok: [_Data, _Reason] = [true, true]
    void _ok
  }
  else {
    type _NullData = Expect<Equal<typeof file.data, null>>
    type _StrReason = Expect<Equal<typeof file.reason, string>>
    const _err: [_NullData, _StrReason] = [true, true]
    void _err
  }

  const missing = evidenceFile(item, ctx, { reason: 'database offline' })
  type _MissingStatus = Expect<Equal<typeof missing.status, 'unavailable'>>
  type _MissingReason = Expect<Equal<typeof missing.reason, string>>
  const _m: [_MissingStatus, _MissingReason] = [true, true]
  void _m
}

type _All = [_Csp, _InputCsp, _InputDb, _ExitCode, _EvidenceStatus, _EvidenceFileName]
export type { _All }
