import type { CdnPurgeRequest } from '@stacksjs/cloud'

/**
 * Arguments of `buddy cdn:purge`, parsed apart from the action so the rules
 * are testable without a CDN. Each of `--url`, `--tag` and `--prefix` takes a
 * comma-separated list and may be repeated; `--all` purges everything and
 * cannot be combined with the others.
 */
export function parseCdnPurgeArgs(args: readonly string[]): CdnPurgeRequest {
  const values = (name: string): string[] => {
    const found: string[] = []

    for (let index = 0; index < args.length; index++) {
      const argument = args[index]!
      let value: string | undefined
      if (argument.startsWith(`--${name}=`))
        value = argument.slice(name.length + 3)
      else if (argument === `--${name}` && args[index + 1] && !args[index + 1]!.startsWith('-'))
        value = args[++index]
      if (value)
        found.push(...value.split(',').map(item => item.trim()).filter(Boolean))
    }

    return found
  }
  const everything = args.some(argument => argument === '--all' || argument === '--all=true')
  const request: CdnPurgeRequest = { urls: values('url'), tags: values('tag'), prefixes: values('prefix') }
  const named = request.urls!.length + request.tags!.length + request.prefixes!.length
  if (everything && named > 0)
    throw new Error('`--all` purges everything; leave out --url, --tag and --prefix with it.')
  if (everything)
    return { everything: true }
  if (named === 0)
    throw new Error('Name what to purge: --url <url>, --tag <tag>, --prefix <path>, or --all.')

  for (const url of request.urls!) {
    if (!/^https?:\/\//.test(url))
      throw new Error(`--url takes full URLs (https://...): ${url}`)
  }

  return request
}
