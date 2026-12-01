import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * The deploy stack module carried an instance-size and a disk-type mapper that
 * nothing called (stacksjs/stacks#3580). They suggested size shorthands were
 * translated on the AWS path when they were not; ts-cloud owns that mapping.
 */
test('the deploy stack module carries no unused AWS size or disk mappers', () => {
  const source = readFileSync(join(import.meta.dir, '../src/deploy/stack.ts'), 'utf8')
  expect(source).not.toContain('mapSizeToAwsInstanceType')
  expect(source).not.toContain('mapDiskTypeToAwsVolumeType')
})
