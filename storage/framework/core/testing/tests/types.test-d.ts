import type { LighthouseReportInput } from '../src/lighthouse'
import { assertEventListening } from '../src/index'
import { lighthouseScores } from '../src/lighthouse'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

// lighthouseScores accepts structured LighthouseReportInput without any
const report: LighthouseReportInput = {
  categories: {
    performance: { score: 0.95 },
    accessibility: { score: 1 },
    'best-practices': { score: 0.9 },
    seo: { score: 1 },
  },
}
const scores = () => lighthouseScores(report)
void scores

// assertEventListening accepts strictly typed listener functions without any
const typedHandler = (payload: { id: number }) => payload.id
const checkListener = () => assertEventListening('user:registered', typedHandler)
void checkListener

type _ReportParam = Expect<Equal<Parameters<typeof lighthouseScores>[0], LighthouseReportInput>>
type _All = [_ReportParam]
export type { _All }
