import process from 'node:process'

/**
 * Hosts where plain HTTP and an ungated dashboard are a development reality
 * rather than a misconfiguration.
 */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.toLowerCase()
  return host === 'localhost'
    || host.endsWith('.localhost')
    || host === '127.0.0.1'
    || host === '::1'
    || host === '[::1]'
}

/**
 * Whether a URL or bare host (`stacks.localhost`, `localhost:3000`,
 * `http://127.0.0.1/app`) points at a loopback host. Only the parsed host
 * decides, so a public domain that merely contains the word
 * (`mylocalhostapp.com`) is not loopback. Unparseable input is not loopback.
 */
export function isLoopbackUrl(value: string): boolean {
  const text = value.trim()
  if (!text)
    return false

  try {
    return isLoopbackHost(new URL(text.includes('://') ? text : `https://${text}`).hostname)
  }
  catch {
    return false
  }
}

/**
 * Whether this deployment is demonstrably local, decided from what the app
 * IS rather than what its environment is called.
 *
 * The environment name cannot carry this decision on its own: `.env.example`
 * ships `APP_ENV=development`, so an app whose env file descends from it -
 * which is every app that never edited that line - claims to be development
 * on the public internet. `@stacksjs/auth`'s cookie policy hit this exact
 * shape in stacksjs/stacks#2275 and moved to the URL for the same reason.
 *
 * - an explicit deployment name (`production`, `prod`, `staging`) is never
 *   local, whatever the URL says
 * - otherwise a configured `APP_URL` decides, by whether its host is
 *   loopback. A scheme-less value (`stacks.localhost`, which `buddy dev`
 *   writes) is still parsed for its host.
 * - with no URL at all, only the unambiguous names opt out. `development`
 *   is deliberately absent: it is the one that ships in a template.
 */
export function isLocalDeployment(): boolean {
  const appEnv = (process.env.APP_ENV ?? '').trim().toLowerCase()
  const nodeEnv = (process.env.NODE_ENV ?? '').trim().toLowerCase()
  // Trim before falling back so an empty APP_ENV="" cannot mask NODE_ENV=production.
  const name = appEnv || nodeEnv
  if (name === 'production' || name === 'prod' || name === 'staging' || name === 'stage')
    return false

  const url = (process.env.APP_URL ?? '').trim()
  // Unparseable: fall through to the name check rather than guessing.
  if (url && URL.canParse(url.includes('://') ? url : `https://${url}`))
    return isLoopbackUrl(url)

  return name === '' || name === 'local' || name === 'dev' || name === 'test' || name === 'testing'
}
