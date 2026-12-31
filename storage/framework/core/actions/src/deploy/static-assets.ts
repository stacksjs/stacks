/**
 * A name that changes with its content: `chunk-4f4k9shk.js`, `css.c1b7f7b1.css`.
 *
 * A hash of letters alone is not recognised. It cannot be told from a word, and
 * the cost of missing one is a revalidation; the cost of a wrong match is a
 * visitor who keeps the old file for a year.
 */
export function hasContentHash(key: string): boolean {
  const name = key.slice(key.lastIndexOf('/') + 1)
  const hash = /[.-]([\da-f]{8,64})(?:\.min)?\.[\da-z]+$/i.exec(name)?.[1]
    ?? /[.-]([\da-z]{8})\.(?:m?js|css)(?:\.map)?$/i.exec(name)?.[1]
  return !!hash && /\d/.test(hash) && /[a-z]/i.test(hash)
}

/**
 * How long a browser may keep a file of a static site.
 *
 * Everything but the index page went out as `immutable` for a year. Browsers
 * do not ask again for those, and a CloudFront invalidation does not reach
 * them, so a new favicon, stylesheet or `about.html` never arrived.
 */
export function staticCacheControl(key: string): string {
  if (/\.html?$/i.test(key))
    return 'no-cache, no-store, must-revalidate'

  return hasContentHash(key) ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate'
}
