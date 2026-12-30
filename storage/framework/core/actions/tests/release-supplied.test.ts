import { describe, expect, it } from 'bun:test'
import { suppliedBehind } from '../src/release-supplied'

const latest = (version?: string) => async () => version

describe('packages a Stacks release supplies to apps', () => {
  it('reports one whose newest release is above the minimum Stacks asks for', async () => {
    // 0.17.15 satisfies the range, and an app locked to 0.17.14 still keeps it.
    expect(await suppliedBehind({ '@stacksjs/ts-cloud': '^0.17.14' }, latest('0.17.15')))
      .toEqual([{ name: '@stacksjs/ts-cloud', declared: '^0.17.14', latest: '0.17.15' }])
  })

  it('says nothing when it is current, undeclared, or npm cannot answer', async () => {
    expect(await suppliedBehind({ '@stacksjs/ts-cloud': '^0.17.15' }, latest('0.17.15'))).toEqual([])
    expect(await suppliedBehind({}, latest('0.17.15'))).toEqual([])
    expect(await suppliedBehind({ '@stacksjs/ts-cloud': '^0.17.14' }, latest(undefined))).toEqual([])
  })
})
