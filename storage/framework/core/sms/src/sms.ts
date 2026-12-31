/**
 * SMS Facade
 *
 * Provides a unified interface for sending SMS messages across different providers.
 */

import type {
  SmsDriver,
  SmsMessage,
  SmsOptions,
  SmsProvider,
  SmsSendResult,
  SmsStatusUpdate,
  SmsVerificationDriver,
  VerificationCheckRequest,
  VerificationRequest,
  VerificationResult,
} from '@stacksjs/types'
import { isWithinSmsQuietHours } from './compliance'
import { TwilioDriver } from './drivers/twilio'
import { VonageDriver } from './drivers/vonage'
import { isMissingOptOutTable, isPhoneOptedOut } from './opt-out'

/** Common IANA timezone identifiers with literal autocomplete for quiet-hours rules. */
export type SmsTimezone =
  | 'UTC'
  | 'America/New_York'
  | 'America/Chicago'
  | 'America/Denver'
  | 'America/Los_Angeles'
  | 'America/Phoenix'
  | 'America/Toronto'
  | 'Europe/London'
  | 'Europe/Paris'
  | 'Europe/Berlin'
  | 'Asia/Tokyo'
  | 'Asia/Singapore'
  | 'Australia/Sydney'
  // eslint-disable-next-line ts/no-empty-object-type
  | (string & {})

export type SmsBlockedReason = 'opted-out' | 'quiet-hours'

export interface SmsQuietHoursConfig {
  enabled?: boolean
  startHour: number
  endHour: number
  timezone?: SmsTimezone
}

export type SmsConfigurableOptions = Partial<SmsOptions> & {
  quietHours?: SmsQuietHoursConfig
}

export interface SmsSendComplianceOptions {
  /** Explicitly bypass opt-out and quiet-hours checks (for critical OTP/2FA). */
  bypassCompliance?: boolean
  /** Override quiet hours policy for this call, or pass `false` to disable. */
  quietHours?: SmsQuietHoursConfig | false
  /** Override evaluation clock for quiet hours (defaults to `new Date()`). */
  now?: Date
  /** Optional custom opt-out check override (defaults to `isPhoneOptedOut`). */
  isOptedOut?: (phone: string) => Promise<boolean> | boolean
}

export type SmsSendInput = Omit<SmsMessage, 'to' | 'mediaUrls'> & {
  to: string | readonly string[]
  mediaUrls?: readonly string[]
  bypassCompliance?: boolean
}

export interface SmsSendOptions extends SmsSendComplianceOptions {
  provider?: SmsProvider
}

export interface SmsNumberVerification {
  valid: boolean
  carrier?: string
  type?: string
}

export interface SmsAccountBalance {
  balance: number
  currency: string
}

export interface SmsComplianceSendResult extends SmsSendResult {
  blocked?: boolean
  blockedReason?: SmsBlockedReason
}

let defaultDriver: SmsDriver | null = null
let verificationDriver: SmsVerificationDriver | null = null
let smsConfig: SmsConfigurableOptions = {}
let configuredOverrides: SmsConfigurableOptions = {}
let _configPromise: Promise<void> | null = null

/**
 * Load SMS configuration from the config system
 */
async function loadConfig(): Promise<void> {
  // The native loader owns application paths, defaults and async readiness.
  // Keep this dynamic to avoid introducing an eager configuration cycle.
  const { config, overridesReady } = await import('@stacksjs/config/runtime')
  await overridesReady
  smsConfig = { ...config.sms, ...configuredOverrides }
}

/**
 * Ensure config is loaded before operations
 */
async function ensureConfig(): Promise<void> {
  if (!_configPromise) {
    _configPromise = loadConfig().catch((error) => {
      _configPromise = null
      throw error
    })
  }

  await _configPromise
}

/** `sms.defaultCountryCode` as bare digits, `1` when it is not set. */
export async function smsDefaultCountryCode(): Promise<string> {
  await ensureConfig()
  return String(smsConfig.defaultCountryCode ?? '').replace(/\D/g, '') || '1'
}

/**
 * Configure the SMS system
 */
export function configure(config: SmsConfigurableOptions): void {
  configuredOverrides = { ...configuredOverrides, ...config }
  smsConfig = { ...smsConfig, ...config }
  defaultDriver = null
  verificationDriver = null
}

/**
 * Get the default SMS driver based on configuration
 */
export function getDriver(provider?: SmsProvider): SmsDriver {
  const targetProvider = provider || smsConfig.provider || 'twilio'

  switch (targetProvider) {
    case 'twilio': {
      const twilioConfig = smsConfig.drivers?.twilio
      if (!twilioConfig?.accountSid || !twilioConfig?.authToken) {
        throw new Error('Twilio configuration is incomplete. Please provide accountSid and authToken.')
      }
      return new TwilioDriver({
        ...twilioConfig,
        from: twilioConfig.from || smsConfig.from,
      }, twilioConfig.verifyServiceSid)
    }

    case 'vonage': {
      const vonageConfig = smsConfig.drivers?.vonage
      if (!vonageConfig?.apiKey || !vonageConfig?.apiSecret) {
        throw new Error('Vonage configuration is incomplete. Please provide apiKey and apiSecret.')
      }
      return new VonageDriver({
        ...vonageConfig,
        from: vonageConfig.from || smsConfig.from,
      })
    }

    default:
      throw new Error(`Unsupported SMS provider: ${targetProvider}`)
  }
}

/**
 * Get the verification driver
 */
export function getVerificationDriver(provider?: SmsProvider): SmsVerificationDriver {
  const driver = getDriver(provider)

  if (!('startVerification' in driver)) {
    throw new Error(`Provider does not support verification: ${provider || smsConfig.provider}`)
  }

  return driver as unknown as SmsVerificationDriver
}

/**
 * Get or create the default driver
 */
function getDefaultDriver(): SmsDriver {
  if (!defaultDriver) {
    defaultDriver = getDriver()
  }

  return defaultDriver
}

/**
 * Get or create the verification driver
 */
function getDefaultVerificationDriver(): SmsVerificationDriver {
  if (!verificationDriver) {
    verificationDriver = getVerificationDriver()
  }

  return verificationDriver
}

// =============================================================================
// SMS Functions
// =============================================================================

async function checkPhoneOptedOut(
  phone: string,
  customCheck?: (phone: string) => Promise<boolean> | boolean,
): Promise<boolean> {
  if (customCheck)
    return Boolean(await customCheck(phone))

  try {
    return await isPhoneOptedOut(phone)
  }
  catch (error) {
    // No table and no database mean nothing records opt-outs here. Any other
    // failure leaves the question open, and a text to someone who replied STOP
    // is the wrong way to be wrong: the send fails instead.
    const message = error instanceof Error ? error.message : String(error)
    if (isMissingOptOutTable(error) || /unable to open database|database (?:is )?not configured/i.test(message))
      return false

    throw error
  }
}

// Capture the destination before awaiting configuration or opt-out checks.
// The provider must receive the very same numbers we checked.
function snapshotMessage(message: SmsSendInput): SmsMessage & { bypassCompliance?: boolean } {
  const { to, mediaUrls, ...rest } = message
  return {
    ...rest,
    to: typeof to === 'string' ? to : [...to],
    ...(mediaUrls ? { mediaUrls: [...mediaUrls] } : {}),
  }
}

async function evaluateCompliance(
  message: SmsMessage & { bypassCompliance?: boolean },
  options: SmsSendComplianceOptions,
  provider: SmsProvider,
): Promise<{ allowed: true, message: SmsMessage } | { allowed: false, result: SmsComplianceSendResult }> {
  const bypass = Boolean(options.bypassCompliance || message.bypassCompliance)
  if (bypass)
    return { allowed: true, message }

  const recipients = Array.isArray(message.to) ? message.to : [message.to]
  const firstRecipient = recipients[0] ?? ''

  // 1. Quiet hours enforcement
  const quietHours = options.quietHours === false
    ? undefined
    : (options.quietHours ?? smsConfig.quietHours)
  if (quietHours && quietHours.enabled !== false) {
    const now = options.now ?? new Date()

    if (isWithinSmsQuietHours(now, quietHours)) {
      return {
        allowed: false,
        result: {
          success: false,
          to: firstRecipient,
          provider,
          status: 'blocked',
          blocked: true,
          blockedReason: 'quiet-hours',
          error: `SMS suppressed during quiet hours (${quietHours.startHour}:00-${quietHours.endHour}:00 ${quietHours.timezone ?? 'UTC'})`,
        },
      }
    }
  }

  // 2. Opt-out enforcement
  const allowedRecipients: string[] = []
  for (const recipient of recipients) {
    const optedOut = await checkPhoneOptedOut(recipient, options.isOptedOut)
    if (!optedOut)
      allowedRecipients.push(recipient)
  }

  if (allowedRecipients.length === 0) {
    return {
      allowed: false,
      result: {
        success: false,
        to: firstRecipient,
        provider,
        status: 'blocked',
        blocked: true,
        blockedReason: 'opted-out',
        error: `SMS suppressed: recipient ${firstRecipient} has opted out`,
      },
    }
  }

  if (Array.isArray(message.to) && allowedRecipients.length !== recipients.length)
    return { allowed: true, message: { ...message, to: allowedRecipients } }

  return { allowed: true, message }
}

/**
 * Send an SMS message (enforces opt-out & quiet hours unless `bypassCompliance: true` is passed)
 */
export async function send(
  message: SmsSendInput,
  options: SmsSendOptions = {},
): Promise<SmsComplianceSendResult> {
  const snapshot = snapshotMessage(message)
  await ensureConfig()
  const provider = options.provider || smsConfig.provider || 'twilio'
  const check = await evaluateCompliance(snapshot, options, provider)
  if (!check.allowed)
    return check.result

  const driver = options.provider ? getDriver(provider) : getDefaultDriver()
  return driver.send(check.message)
}

/**
 * Send an SMS message (alias)
 */
export const sendSms: typeof send = send

/**
 * Send multiple SMS messages (enforces opt-out & quiet hours per recipient unless `bypassCompliance: true`)
 */
export async function sendBulk(
  messages: readonly SmsSendInput[],
  options: SmsSendComplianceOptions = {},
): Promise<SmsComplianceSendResult[]> {
  const snapshots = messages.map(snapshotMessage)
  await ensureConfig()
  const provider = smsConfig.provider || 'twilio'
  const results: SmsComplianceSendResult[] = Array.from({ length: snapshots.length })
  const pending: Array<{ index: number, message: SmsMessage }> = []

  for (let i = 0; i < snapshots.length; i++) {
    const item = snapshots[i]!
    const check = await evaluateCompliance(item, options, provider)
    if (!check.allowed)
      results[i] = check.result
    else
      pending.push({ index: i, message: check.message })
  }

  if (pending.length === 0)
    return results

  const driver = getDefaultDriver()
  const rawConcurrency = smsConfig.bulk?.concurrency ?? 10
  const concurrency = Number.isFinite(rawConcurrency) ? Math.max(1, Math.floor(rawConcurrency)) : 10
  const delayMs = Math.max(0, Math.floor(smsConfig.bulk?.delayMs ?? 0))

  for (let offset = 0; offset < pending.length; offset += concurrency) {
    const batch = pending.slice(offset, offset + concurrency)
    const batchResults = await driver.sendBulk(batch.map(entry => entry.message))
    for (let j = 0; j < batch.length; j++)
      results[batch[j]!.index] = batchResults[j]!
    if (delayMs > 0 && offset + concurrency < pending.length)
      await new Promise(resolve => setTimeout(resolve, delayMs))
  }

  return results
}

/**
 * Get message status
 */
export async function getStatus(messageId: string): Promise<SmsStatusUpdate | null> {
  await ensureConfig()
  const driver = getDefaultDriver()
  if (driver.getStatus) {
    return driver.getStatus(messageId)
  }

  return null
}

/**
 * Verify a phone number format and carrier
 */
export async function verifyNumber(phoneNumber: string): Promise<SmsNumberVerification> {
  await ensureConfig()
  const driver = getDefaultDriver()
  if (driver.verify) {
    return driver.verify(phoneNumber)
  }

  return { valid: true }
}

/**
 * Get account balance
 */
export async function getBalance(): Promise<SmsAccountBalance | null> {
  await ensureConfig()
  const driver = getDefaultDriver()
  if (driver.getBalance) {
    return driver.getBalance()
  }

  return null
}

// =============================================================================
// Verification (OTP/2FA) Functions
// =============================================================================

/**
 * Start a phone verification (send OTP)
 */
export async function startVerification(request: VerificationRequest): Promise<VerificationResult> {
  await ensureConfig()
  const driver = getDefaultVerificationDriver()
  return driver.startVerification(request)
}

/**
 * Check a verification code
 */
export async function checkVerification(request: VerificationCheckRequest): Promise<VerificationResult> {
  await ensureConfig()
  const driver = getDefaultVerificationDriver()
  return driver.checkVerification(request)
}

/**
 * Cancel a pending verification
 */
export async function cancelVerification(verificationId: string): Promise<boolean> {
  await ensureConfig()
  const driver = getDefaultVerificationDriver()
  if (driver.cancelVerification) {
    return driver.cancelVerification(verificationId)
  }

  return false
}

// =============================================================================
// SMS Builder (Fluent API)
// =============================================================================

export class SmsBuilder {
  private message: Partial<SmsSendInput> = {}
  private provider?: SmsProvider
  private complianceOptions: SmsSendComplianceOptions = {}

  /**
   * Set the recipient(s)
   */
  to(phoneNumber: string | readonly string[]): this {
    this.message.to = Array.isArray(phoneNumber) ? [...phoneNumber] : phoneNumber as string
    return this
  }

  /**
   * Set the message body
   */
  body(text: string): this {
    this.message.body = text
    return this
  }

  /**
   * Alias for body()
   */
  text(text: string): this {
    return this.body(text)
  }

  /**
   * Set the sender ID or phone number
   */
  from(sender: string): this {
    this.message.from = sender
    return this
  }

  /**
   * Add media URLs (MMS)
   */
  media(urls: string | readonly string[]): this {
    this.message.mediaUrls = Array.isArray(urls) ? [...urls] : [urls as string]
    return this
  }

  /**
   * Set status callback URL
   */
  callback(url: string): this {
    this.message.statusCallback = url
    return this
  }

  /**
   * Use a specific provider
   */
  via(provider: SmsProvider): this {
    this.provider = provider
    return this
  }

  /**
   * Bypass opt-out and quiet-hours compliance checks (e.g. critical OTP/2FA).
   */
  bypassCompliance(bypass = true): this {
    this.complianceOptions.bypassCompliance = bypass
    return this
  }

  /**
   * Send the message
   */
  async send(options: SmsSendComplianceOptions = {}): Promise<SmsComplianceSendResult> {
    const message = { ...this.message }
    const optionsForSend = { ...this.complianceOptions, ...options, provider: this.provider }
    if (message.to && message.body)
      return send({ ...message, to: message.to, body: message.body }, optionsForSend)

    await ensureConfig()
    const provider = optionsForSend.provider || smsConfig.provider || 'twilio'

    if (!message.to) {
      return {
        success: false,
        to: '',
        error: 'Recipient is required',
        provider,
      }
    }

    return {
      success: false,
      to: Array.isArray(message.to) ? message.to[0] ?? '' : message.to,
      error: 'Message body is required',
      provider,
    }
  }
}

/**
 * Create a new SMS builder
 */
export function sms(): SmsBuilder {
  return new SmsBuilder()
}

// =============================================================================
// Template Functions
// =============================================================================

/**
 * Send an SMS using a template
 */
export async function sendTemplate(
  to: string | readonly string[],
  templateName: string,
  variables: Readonly<Record<string, string>> = {},
): Promise<SmsComplianceSendResult> {
  await ensureConfig()

  const template = smsConfig.templates?.find(t => t.name === templateName)

  if (!template) {
    return {
      success: false,
      to: typeof to === 'string' ? to : (to[0] ?? ''),
      error: `Template not found: ${templateName}`,
      provider: smsConfig.provider || 'twilio',
    }
  }

  let body = template.body

  for (const [key, value] of Object.entries(variables)) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    body = body.replace(new RegExp(`\\{${escapedKey}\\}`, 'g'), () => value)
  }

  return send({ to, body })
}

// =============================================================================
// Phone Number Utilities
// =============================================================================

/**
 * Format a phone number to E.164 format
 */
export function formatE164(phoneNumber: string, defaultCountryCode?: string): `+${string}` {
  let cleaned = phoneNumber.replace(/[\s\-().]/g, '')

  if (cleaned.startsWith('+')) {
    return cleaned as `+${string}`
  }

  const countryCode = String(defaultCountryCode || smsConfig.defaultCountryCode || '1').replace(/^\+/, '')
  if (!/^[1-9]\d{0,3}$/.test(countryCode))
    throw new Error('Default SMS country code must be a numeric dialing prefix, such as 1 for the US.')

  if (cleaned.startsWith('00')) {
    cleaned = `+${cleaned.slice(2)}`
  }
  // A number already dialled with the default code (`1 555 123 4567`) used to
  // get it twice (+115551234567), and a national trunk `0` (`07911 123456`
  // in the UK) was kept after the code. Italy is the exception: its numbers
  // keep the leading 0 after +39.
  else if (countryCode === '1' && /^1\d{10}$/.test(cleaned)) {
    cleaned = `+${cleaned}`
  }
  else {
    const local = countryCode !== '39' && /^0\d{6,}$/.test(cleaned) ? cleaned.slice(1) : cleaned
    cleaned = `+${countryCode}${local}`
  }

  return cleaned as `+${string}`
}

/**
 * Check if a phone number appears valid
 */
export function isValidPhoneNumber(phoneNumber: string): boolean {
  const e164Regex = /^\+[1-9]\d{6,14}$/
  const formatted = formatE164(phoneNumber)
  return e164Regex.test(formatted)
}

// =============================================================================
// Initialization
// =============================================================================

/**
 * Initialize the SMS system (loads config)
 */
export async function init(): Promise<void> {
  await loadConfig()
}

/**
 * Check if SMS is enabled in config
 */
export function isEnabled(): boolean {
  return smsConfig.enabled === true
}

/**
 * Get the current SMS configuration
 */
export function getConfig(): Partial<SmsOptions> {
  return { ...smsConfig }
}

// =============================================================================
// SMS Facade Object
// =============================================================================

export const SMS: {
  init: typeof init
  configure: typeof configure
  isEnabled: typeof isEnabled
  getConfig: typeof getConfig
  send: typeof send
  sendSms: typeof sendSms
  sendBulk: typeof sendBulk
  sendTemplate: typeof sendTemplate
  getStatus: typeof getStatus
  getBalance: typeof getBalance
  verifyNumber: typeof verifyNumber
  startVerification: typeof startVerification
  checkVerification: typeof checkVerification
  cancelVerification: typeof cancelVerification
  formatE164: typeof formatE164
  isValidPhoneNumber: typeof isValidPhoneNumber
  sms: typeof sms
  getDriver: typeof getDriver
  getVerificationDriver: typeof getVerificationDriver
} = {
  // Initialization
  init,
  configure,
  isEnabled,
  getConfig,

  // Core sending
  send,
  sendSms,
  sendBulk,
  sendTemplate,

  // Status & Info
  getStatus,
  getBalance,
  verifyNumber,

  // OTP/2FA Verification
  startVerification,
  checkVerification,
  cancelVerification,

  // Utilities
  formatE164,
  isValidPhoneNumber,

  // Builder & Drivers
  sms,
  getDriver,
  getVerificationDriver,
}

export default SMS
