/**
 * The build number a release allocated, handed to `build:ios`.
 *
 * `buddy release:ios` with `ios.testFlightDelivery: 'upload'` numbers the build
 * itself: one above everything App Store Connect and the release tags have
 * used. The app's config cannot know that number (it is the same file for
 * every build), and the dev-shell pins an app's config may read
 * (`IOS_BUILD_NUMBER`) are withheld from a release on purpose. So the release
 * names the number here, in a variable no config reads, and the build puts it
 * where `ios.buildNumber` would have gone.
 */

export const RELEASE_BUILD_NUMBER_ENV = 'STACKS_IOS_BUILD_NUMBER'

/** `ios` with the allocated build number in place of the configured one; `ios` itself when none was allocated. */
export function releaseBuildNumber<T extends { buildNumber?: string }>(ios: T, allocated: string | undefined): T {
  // A missing `ios` section stays missing, for the build's own check to name.
  if (!ios || allocated === undefined || allocated === '')
    return ios
  if (!/^[1-9]\d*$/.test(allocated))
    throw new Error(`${RELEASE_BUILD_NUMBER_ENV} must be a positive integer, not ${JSON.stringify(allocated)}`)
  return { ...ios, buildNumber: allocated }
}
