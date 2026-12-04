import { expect, test } from 'bun:test'
import { resolveQueueDriver } from '../src/driver'

test('production queues cannot silently become inline work', () => {
  expect(resolveQueueDriver('', 'production')).toBe('database')
  expect(resolveQueueDriver('', 'test')).toBe('sync')
  expect(resolveQueueDriver('redis', 'production')).toBe('redis')
  expect(resolveQueueDriver('sqs', 'production')).toBe('sqs')
  expect(resolveQueueDriver('memory', 'development')).toBe('memory')
  expect(resolveQueueDriver('sqs', 'development')).toBe('sqs')
  expect(() => resolveQueueDriver('sync', 'production')).toThrow('durable')
  expect(() => resolveQueueDriver('memory', 'production')).toThrow('durable')
  expect(() => resolveQueueDriver('beanstalkd', 'development')).toThrow('not implemented')
  expect(() => resolveQueueDriver('typo', 'development')).toThrow('Unknown QUEUE_DRIVER')
})
