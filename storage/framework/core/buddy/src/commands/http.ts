import type { CLI } from '@stacksjs/types'
import process from 'node:process'
import { log } from '@stacksjs/cli'
import { ExitCode } from '@stacksjs/types'

interface HttpOptions {
  verbose?: boolean
}

export function http(buddy: CLI): void {
  const descriptions = {
    http: 'Send an HTTP request to a domain',
    project: 'Target a specific project',
    verbose: 'Enable verbose output',
  }

  buddy
    .command('http [domain]', descriptions.http)
    .option('-p, --project [project]', descriptions.project, { default: false })
    .option('-v, --verbose', descriptions.verbose, { default: false })
    .action(async (domain: string | undefined, options: HttpOptions) => {
      log.debug('Running `buddy http [domain]` ...', options)

      const [{ config, overridesReady }, { HttxClient }] = await Promise.all([
        import('@stacksjs/config'),
        import('@stacksjs/httx'),
      ])
      await overridesReady.catch(() => {})
      const url = domain || config.app.url
      if (!url)
        throw new Error('No domain configured. Pass a domain or set config.app.url.')

      const client = new HttxClient({ verbose: options.verbose })

      log.info(`GET ${url}`)

      const result = await client.request(url.startsWith('http') ? url : `https://${url}`, {
        method: 'GET',
      })

      result.match({
        ok: (response) => {
          // Sync callback that exits: the async logger cannot flush first.
          console.log(`${response.status} ${response.statusText} (${response.timings.duration.toFixed(0)}ms)`)
          console.log(typeof response.data === 'string' ? response.data : JSON.stringify(response.data, null, 2))
          process.exit(ExitCode.Success)
        },
        err: (error) => {
          console.error(`Request failed: ${error.message}`)
          process.exit(ExitCode.FatalError)
        },
      })
    })
}
