import type { CLI, CliOptions } from '@stacksjs/types'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { bold, dim, green, intro, log, onUnknownSubcommand } from '@stacksjs/cli'

interface TelemetryState {
  enabled: boolean
  updatedAt?: string
  lastSent: string | null
}

function telemetryConfigPath(): string {
  return process.env.STACKS_TELEMETRY_CONFIG || join(homedir(), '.stacks', 'telemetry.json')
}

function readTelemetryState(): TelemetryState {
  const path = telemetryConfigPath()
  if (!existsSync(path))
    return { enabled: false, lastSent: null }

  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<TelemetryState>
    return {
      enabled: parsed.enabled === true,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : undefined,
      lastSent: typeof parsed.lastSent === 'string' ? parsed.lastSent : null,
    }
  }
  catch {
    return { enabled: false, lastSent: null }
  }
}

function writeTelemetryState(enabled: boolean): void {
  const path = telemetryConfigPath()
  const existing = readTelemetryState()
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify({
    enabled,
    updatedAt: new Date().toISOString(),
    lastSent: existing.lastSent,
  }, null, 2)}\n`, 'utf8')
}

export const telemetry = {
  async enable() {
    writeTelemetryState(true)
  },
  async disable() {
    writeTelemetryState(false)
  },
  async status() {
    const state = readTelemetryState()
    const doNotTrack = Boolean(process.env.DO_NOT_TRACK && process.env.DO_NOT_TRACK !== '0' && process.env.DO_NOT_TRACK !== 'false')
    return {
      enabled: state.enabled && !doNotTrack,
      configuredEnabled: state.enabled,
      doNotTrack,
      eventsQueued: 0,
      lastSent: state.lastSent,
    }
  },
}

/**
 * The flags `buddy telemetry` declares. Its own, rather than the shared
 * `CliOptions`, which carries only what every command has.
 */
interface TelemetryOptions extends CliOptions {
  /** `--enable` */
  enable?: boolean
  /** `--disable` */
  disable?: boolean
  /** `--status` */
  status?: boolean
}

export function telemetryCommand(buddy: CLI): void {
  buddy
    .command('telemetry', 'Manage telemetry settings')
    .option('--enable', 'Enable telemetry')
    .option('--disable', 'Disable telemetry')
    .option('--status', 'Show telemetry status')
    .example('buddy telemetry --status')
    .example('buddy telemetry --enable')
    .example('buddy telemetry --disable')
    .action(async (options: TelemetryOptions) => {
      log.debug('Running `buddy telemetry` ...', options)
      await intro('buddy telemetry')

      try {
        // Handle enable
        if ((options).enable) {
          await telemetry.enable()
          log.success('Telemetry enabled')
          log.info('')
          log.info(dim('Anonymous usage statistics will be collected'))
          log.info(dim('to help improve Buddy CLI.'))
          log.info('')
          log.info(dim('You can disable telemetry anytime with:'))
          log.info(dim('  buddy telemetry --disable'))
          log.info('')
          await log.flush()
          return
        }

        // Handle disable
        if ((options).disable) {
          await telemetry.disable()
          log.success('Telemetry disabled')
          log.info('')
          log.info(dim('No usage statistics will be collected.'))
          log.info('')
          await log.flush()
          return
        }

        // Handle status (default action)
        const status = await telemetry.status()

        log.info('')
        log.info(green(bold('Telemetry Status')))
        log.info(dim('─'.repeat(50)))
        log.info('')

        log.info(bold('Configuration:'))
        log.info(`  Enabled:         ${dim(status.enabled ? 'Yes' : 'No')}`)
        log.info(`  DO_NOT_TRACK:    ${dim(status.doNotTrack ? 'Yes (respected)' : 'No')}`)
        log.info(`  Events queued:   ${dim(status.eventsQueued)}`)
        if (status.lastSent) {
          const lastSent = new Date(status.lastSent)
          log.info(`  Last sent:       ${dim(lastSent.toLocaleString())}`)
        }
        else {
          log.info(`  Last sent:       ${dim('Never')}`)
        }
        log.info('')

        log.info(bold('Privacy:'))
        log.info(`  ${dim('• Opt-in only (disabled by default)')}`)
        log.info(`  ${dim('• No personal information collected')}`)
        log.info(`  ${dim('• Anonymous user IDs only')}`)
        log.info(`  ${dim('• Respects DO_NOT_TRACK environment variable')}`)
        log.info('')

        if (!status.enabled) {
          log.info(dim('To enable telemetry: buddy telemetry --enable'))
          log.info('')
        }
        else {
          log.info(dim('To disable telemetry: buddy telemetry --disable'))
          log.info('')
        }
      }
      catch (error) {
        await log.error('Failed to manage telemetry:', error)
        process.exit(1)
      }
    })

  onUnknownSubcommand(buddy, "telemetry")
}
