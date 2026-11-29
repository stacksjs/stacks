import { describe, expect, it } from 'bun:test'
import { RELEASE_BUILD_NUMBER_ENV, releaseBuildNumber } from '../src/build/ios-build-number'

describe('the build number a release hands to build:ios', () => {
  it('replaces the configured number, and only when a release allocated one', () => {
    const ios = { appName: 'Example', buildNumber: '1' }
    expect(releaseBuildNumber(ios, undefined)).toBe(ios)
    expect(releaseBuildNumber(ios, '')).toBe(ios)
    expect(releaseBuildNumber(ios, '2')).toEqual({ appName: 'Example', buildNumber: '2' })
    // The app's config object is not edited in place.
    expect(ios.buildNumber).toBe('1')
    expect(RELEASE_BUILD_NUMBER_ENV).toBe('STACKS_IOS_BUILD_NUMBER')
  })

  it('refuses anything that is not a build number', () => {
    for (const value of ['0', '02', '1.5', '-1', 'two', ' 2'])
      expect(() => releaseBuildNumber({ buildNumber: '1' }, value)).toThrow('positive integer')
  })

  it('leaves a missing ios section for the build to report', () => {
    expect(releaseBuildNumber(undefined as unknown as { buildNumber?: string }, '2')).toBeUndefined()
  })
})
