import type { CronExpression, CronNickname, CronTimezone, ParseCronOptions } from '../src'
import { parse, parseCron } from '../src'

type Expect<T extends true> = T
type Equal<X, Y> = (<T>() => T extends X ? 1 : 2) extends (<T>() => T extends Y ? 1 : 2) ? true : false

type _Nick = Expect<Equal<CronNickname, '@yearly' | '@annually' | '@monthly' | '@weekly' | '@daily' | '@midnight' | '@hourly'>>

const expr1: CronExpression = '@daily'
const expr2: CronExpression = '*/15 * * * *'
const tz: CronTimezone = 'America/Los_Angeles'
const opts: ParseCronOptions = { tz }

const next1: Date | null = parse(expr1, new Date(), opts)
const next2: Date | null = parseCron(expr2, Date.now(), { tz: 'UTC' })

const _all: [_Nick] = [true]
void [next1, next2, _all]
