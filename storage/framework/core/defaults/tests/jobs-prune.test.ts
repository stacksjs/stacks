import { expect, test } from 'bun:test'
import PruneModelsJob from '../../../defaults/app/Jobs/PruneModelsJob'

test('model pruning rejects invalid retention before registering destructive work', () => {
  for (const olderThanDays of [-1, Number.NaN, Infinity, null as unknown as number])
    expect(() => PruneModelsJob.register('fixtures', { olderThanDays })).toThrow('olderThanDays')
})
