import type { QueueConnectionName } from '@stacksjs/queue'
import { Bus, job } from '@stacksjs/queue'

export function validConnections(): void {
  const conn: QueueConnectionName = 'redis'
  void conn
  job('SendWelcomeEmail').onConnection('sync')
  job('SendWelcomeEmail').onConnection('database')
  job('SendWelcomeEmail').onConnection('redis')
  job('SendWelcomeEmail').onConnection('sqs')
  job('SendWelcomeEmail').onConnection('memory')
  Bus.chain([job('SendWelcomeEmail')]).onConnection('redis')
}

export function invalidConnections(): void {
  // @ts-expect-error typo'd queue connection rejected at compile time
  job('SendWelcomeEmail').onConnection('redsi')

  // @ts-expect-error unknown queue connection rejected on Bus.chain
  Bus.chain([job('SendWelcomeEmail')]).onConnection('kafka')
}
