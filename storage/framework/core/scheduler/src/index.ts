// export { Schedule } from './schedule'

/**
 * Augmentation target: the jobs an application can schedule via `schedule.job()`.
 *
 * Declared in the package entry so `declare module '@stacksjs/scheduler'`
 * merges directly into `SchedulableJobName` and `SchedulableJobPayload`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface SchedulableJobs {}

/**
 * Augmentation target: the actions an application can schedule via `schedule.action()`.
 *
 * Declared in the package entry so `declare module '@stacksjs/scheduler'`
 * merges directly into `SchedulableActionName`.
 */
// eslint-disable-next-line ts/no-empty-object-type -- augmentation target; empty by design
export interface SchedulableActions {}

export * from './interrupt'
export * from './keep-alive'
export * from './observability'
export * from './run'
export * from './schedule'
export * from './types'

// export default Schedule
