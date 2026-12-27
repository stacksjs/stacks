/**
 * Type-level assertions for the options a command handler receives.
 *
 * These never run: `bun run typecheck` failing is the assertion.
 */
import type { CommandOptionKey, InferCommandArgs, InferCommandOptions } from '@stacksjs/types'
import { defineCommand } from '../src/commands'
import { form, multiselect, search, select } from '../src/prompts'

type Expect<T extends true> = T
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends (<T>() => T extends B ? 1 : 2) ? true : false

// Flag -> property name.
export type _Key1 = Expect<Equal<CommandOptionKey<'--dry-run'>, 'dryRun'>>
export type _Key2 = Expect<Equal<CommandOptionKey<'--project <id>'>, 'project'>>
export type _Key3 = Expect<Equal<CommandOptionKey<'--two, -t'>, 'two'>>
export type _Key4 = Expect<Equal<CommandOptionKey<'-t, --two'>, 'two'>>
export type _Key5 = Expect<Equal<CommandOptionKey<'--no-cache'>, 'cache'>>

// Flag -> value type.
type Options = InferCommandOptions<{
  '--dry-run': { description: 'x', default: false }
  '--project <id>': 'Restrict to one project'
  '--times <n>': { description: 'x', default: 1, type: [NumberConstructor] }
  '--tag [name]': 'Optional value'
  '--file <paths...>': 'Variadic'
  '--verbose, -v': { default: false }
}>

export type _Value1 = Expect<Equal<Options['dryRun'], boolean>>
export type _Value2 = Expect<Equal<Options['project'], string | undefined>>
export type _Value3 = Expect<Equal<Options['times'], number>>
export type _Value4 = Expect<Equal<Options['tag'], string | true | undefined>>
export type _Value5 = Expect<Equal<Options['file'], string[] | undefined>>
export type _Value6 = Expect<Equal<Options['verbose'], boolean>>

// The declarative form infers the handler's options from the flags above it.
export const declarative = defineCommand({
  name: 'archive:run <project>',
  description: 'Export aged log partitions',
  options: {
    '--dry-run': { description: 'Change nothing', default: false },
    '--day <YYYY-MM-DD>': 'Restrict the run to one UTC day',
  },
  handle(options, project) {
    const dryRun: boolean = options.dryRun
    const day: string | undefined = options.day
    const name: string = project

    return [dryRun, day, name]
  },
})

// The imperative form types the CLI it hands you.
export const imperative = defineCommand((cli) => {
  cli.command('inspire', 'Inspire yourself').alias('insp').action(() => {})
})

// Positional argument inference from command signatures.
export type _ArgsNone = Expect<Equal<InferCommandArgs<'archive:run'>, []>>
export type _ArgsReqOpt = Expect<Equal<InferCommandArgs<'deploy <env> [tag]'>, [string, string | undefined]>>
export type _ArgsVariadic = Expect<Equal<InferCommandArgs<'copy <...files>'>, [string[]]>>

export const positionalTyped = defineCommand({
  name: 'deploy <env> [tag]',
  handle(_options, env, tag) {
    const e: string = env
    const t: string | undefined = tag
    // @ts-expect-error env is string, not number
    const bad: number = env
    return [e, t, bad]
  },
})

export async function typedPromptForm(): Promise<void> {
  const answers = await form()
    .text('Project name', 'name')
    .confirm('Use TypeScript?', 'ts')
    .select({ message: 'Database', choices: ['mysql', 'sqlite', 'postgres'], default: 'sqlite' }, 'db')
    .multiselect({ message: 'Features', options: { auth: 'Auth', billing: 'Billing' } }, 'features')
    .add((responses, { back }) => (responses.name ? responses.name.toUpperCase() : back()), 'upper')
    .submit()

  const name: string = answers.name
  const ts: boolean = answers.ts
  const db: 'mysql' | 'sqlite' | 'postgres' = answers.db
  const features: Array<'auth' | 'billing'> = answers.features
  const upper: string = answers.upper
  // @ts-expect-error typos on accumulated form responses are caught
  const missing = answers.nonexistent
  void [name, ts, db, features, upper, missing]

  const picked = await select({
    message: 'Pick driver',
    options: { redis: 'Redis', memory: 'Memory' },
    default: 'redis',
  })
  const pickedExact: 'redis' | 'memory' = picked
  // @ts-expect-error default must be one of the declared choices
  await select({ message: 'Bad default', choices: ['a', 'b'], default: 'c' })

  const port = await select({
    message: 'Port',
    choices: [{ value: 3000, label: '3000' }, { value: 8080, label: '8080' }],
  })
  const portExact: 3000 | 8080 = port

  const multi = await multiselect({ message: 'Pick', choices: ['x', 'y'] })
  const multiExact: Array<'x' | 'y'> = multi

  const found = await search({
    message: 'Find',
    options: () => [{ value: 1, label: 'One' }, { value: 2, label: 'Two' }],
  })
  const foundExact: 1 | 2 = found

  void [pickedExact, portExact, multiExact, foundExact]
}
