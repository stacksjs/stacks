import type { QueueConnectionName } from '@stacksjs/queue'
import { Bus, job } from '@stacksjs/queue'

export function validConnections(): void {
  const conn: QueueConnectionName = 'redis'
  void conn
  job('SendWelcomeEmail', { email: 'user@example.com' }).onConnection('sync')
  job('SendWelcomeEmail', { email: 'user@example.com' }).onConnection('database')
  job('SendWelcomeEmail', { email: 'user@example.com' }).onConnection('redis')
  job('SendWelcomeEmail', { email: 'user@example.com' }).onConnection('sqs')
  job('SendWelcomeEmail', { email: 'user@example.com' }).onConnection('memory')
  job('Inspire').onConnection('sync')
  Bus.chain([job('SendWelcomeEmail', { email: 'user@example.com' })]).onConnection('redis')
}

export function invalidConnections(): void {
  // @ts-expect-error typo'd queue connection rejected at compile time
  job('SendWelcomeEmail', { email: 'user@example.com' }).onConnection('redsi')

  // @ts-expect-error unknown queue connection rejected on Bus.chain
  Bus.chain([job('SendWelcomeEmail', { email: 'user@example.com' })]).onConnection('kafka')
}
