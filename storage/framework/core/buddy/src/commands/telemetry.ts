import type { CLI, CliOptions } from '@stacksjs/types'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import process from 'node:process'
import { bold, dim, green, intro, log, onUnknownSubcommand } from '@stacksjs/cli'

export interface TelemetryState {
  enabled: boolean
  updatedAt?: string
  lastSent: string | null
}

export interface TelemetryStatusReport {
  enabled: boolean
  configuredEnabled: boolean
  doNotTrack: boolean
  configPath: string
  eventsQueued: number
  updatedAt?: string
  lastSent: string | null
}

export function telemetryConfigPath(overridePath?: string): string {
  return overridePath || process.env.STACKS_TELEMETRY_CONFIG || join(homedir(), '.stacks', 'telemetry.json')
}

function isDoNotTrackSet(): boolean {
  return Boolean(process.env.DO_NOT_TRACK && process.env.DO_NOT_TRACK !== '0' && process.env.DO_NOT_TRACK !== 'false')
}

export function readTelemetryState(overridePath?: string): TelemetryState {
  const path = telemetryConfigPath(overridePath)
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

export function setTelemetryEnabled(enabled: boolean, overridePath?: string): TelemetryState {
  const path = telemetryConfigPath(overridePath)
  const existing = readTelemetryState(path)
  const next: TelemetryState = {
    enabled,
    updatedAt: new Date().toISOString(),
    lastSent: existing.lastSent,
  }
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

export function isTelemetryEnabled(overridePath?: string): boolean {
  if (isDoNotTrackSet())
    return false

  return readTelemetryState(overridePath).enabled
}

export const telemetry = {
  async enable(overridePath?: string): Promise<TelemetryState> {
    return setTelemetryEnabled(true, overridePath)
  },
  async disable(overridePath?: string): Promise<TelemetryState> {
    return setTelemetryEnabled(false, overridePath)
  },
  async status(overridePath?: string): Promise<TelemetryStatusReport> {
    const configPath = telemetryConfigPath(overridePath)
    const state = readTelemetryState(configPath)
    const doNotTrack = isDoNotTrackSet()
    return {
      enabled: state.enabled && !doNotTrack,
      configuredEnabled: state.enabled,
      doNotTrack,
      configPath,
      eventsQueued: 0,
      updatedAt: state.updatedAt,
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
  /** `--json` */
  json?: boolean
}

async function printTelemetryStatus(asJson = false): Promise<void> {
  const status = await telemetry.status()

  if (asJson) {
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`)
    return
  }

  log.info('')
  log.info(green(bold('Telemetry Status')))
  log.info(dim('─'.repeat(50)))
  log.info('')

  log.info(bold('Configuration:'))
  log.info(`  Enabled:         ${dim(status.enabled ? 'Yes' : 'No')}`)
  log.info(`  DO_NOT_TRACK:    ${dim(status.doNotTrack ? 'Yes (respected)' : 'No')}`)
  log.info(`  Config file:     ${dim(status.configPath)}`)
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

  await log.flush()
}

export function telemetryCommand(buddy: CLI): void {
  buddy
    .command('telemetry', 'Manage telemetry settings')
    .option('--enable', 'Enable telemetry')
    .option('--disable', 'Disable telemetry')
    .option('--status', 'Show telemetry status')
    .option('--json', 'Output telemetry status as JSON', { default: false })
    .example('buddy telemetry --status')
    .example('buddy telemetry --enable')
    .example('buddy telemetry --disable')
    .action(async (options: TelemetryOptions) => {
      log.debug('Running `buddy telemetry` ...', options)
      if (!options.json)
        await intro('buddy telemetry')

      try {
        if (options.enable) {
          await telemetry.enable()

          if (options.json) {
            await printTelemetryStatus(true)
            return
          }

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

        if (options.disable) {
          await telemetry.disable()

          if (options.json) {
            await printTelemetryStatus(true)
            return
          }

          log.success('Telemetry disabled')
          log.info('')
          log.info(dim('No usage statistics will be collected.'))
          log.info('')
          await log.flush()
          return
        }

        // Default or explicit `--status` shows persisted telemetry state
        if (options.status || true) {
          await printTelemetryStatus(Boolean(options.json))
        }
      }
      catch (error) {
        await log.error('Failed to manage telemetry:', error)
        process.exit(1)
      }
    })

  buddy
    .command('telemetry:status', 'Show persisted telemetry preference and privacy status')
    .option('--json', 'Output telemetry status as JSON', { default: false })
    .example('buddy telemetry:status')
    .example('buddy telemetry:status --json')
    .action(async (options: { json?: boolean }) => {
      try {
        if (!options.json)
          await intro('buddy telemetry:status')
        await printTelemetryStatus(Boolean(options.json))
      }
      catch (error) {
        await log.error('Failed to read telemetry status:', error)
        process.exit(1)
      }
    })

  onUnknownSubcommand(buddy, 'telemetry')
}
