import type { RequestInstance } from '@stacksjs/types'
import { Action } from '@stacksjs/actions/runtime'
import { MailPreference } from '@stacksjs/orm'
import { response } from '@stacksjs/router'
import { dashboardMailbox, inboxActionError } from './inbox-request'
import {
  defaultMailPreference,
  type MailPreferenceInput,
  mailPreferenceAttributes,
  normalizeStringList,
  serializeMailPreference,
} from './mail-preference'

interface PreferenceRequest { get: (key: string) => unknown }

const DENSITIES = new Set(['comfortable', 'default', 'compact'])
const THEMES = new Set(['light', 'dark', 'system'])
const LANGUAGES = new Set(['en', 'fr', 'de', 'es', 'ja'])
const REPLY_BEHAVIORS = new Set(['reply', 'replyAll'])
const AUTO_ADVANCE_OPTIONS = new Set(['newer', 'older', 'back'])
const SOUNDS = new Set(['default', 'subtle', 'none'])

function stringInput(
  request: PreferenceRequest,
  key: string,
  fields: Record<string, string>,
  fallback = '',
): string {
  const value = request.get(key)
  if (value === null || value === undefined)
    return fallback
  if (typeof value !== 'string') {
    fields[key] = 'This field must be a string.'
    return fallback
  }
  return value
}

function booleanInput(
  request: PreferenceRequest,
  key: string,
  fields: Record<string, string>,
  fallback: boolean,
): boolean {
  const value = request.get(key)
  if (value === null || value === undefined)
    return fallback
  if (typeof value !== 'boolean') {
    fields[key] = 'This field must be a boolean.'
    return fallback
  }
  return value
}

function enumInput<T extends string>(
  request: PreferenceRequest,
  key: string,
  allowed: Set<string>,
  fields: Record<string, string>,
  fallback: T,
): T {
  const value = stringInput(request, key, fields, fallback)
  if (!allowed.has(value)) {
    fields[key] = `Choose one of: ${[...allowed].join(', ')}.`
    return fallback
  }
  return value as T
}

export function inputFromRequest(
  request: PreferenceRequest,
  mailbox: string,
  current: MailPreferenceInput = defaultMailPreference(mailbox),
): { fields: Record<string, string>, input: MailPreferenceInput } {
  const fields: Record<string, string> = {}
  const accountName = stringInput(request, 'accountName', fields, current.accountName).trim()
  const signature = stringInput(request, 'signature', fields, current.signature)
  const vacationSubject = stringInput(request, 'vacationSubject', fields, current.vacationSubject)
  const vacationMessage = stringInput(request, 'vacationMessage', fields, current.vacationMessage)

  if (!accountName)
    fields.accountName = 'Account name is required.'
  else if (accountName.length > 255)
    fields.accountName = 'Account name must be 255 characters or fewer.'
  if (signature.length > 20_000)
    fields.signature = 'Signature must be 20,000 characters or fewer.'
  if (vacationSubject.length > 255)
    fields.vacationSubject = 'Vacation subject must be 255 characters or fewer.'
  if (vacationMessage.length > 20_000)
    fields.vacationMessage = 'Vacation message must be 20,000 characters or fewer.'

  const listInput = (key: 'filters' | 'blockedSenders' | 'labels'): string => {
    const value = stringInput(request, key, fields, current[key])
    try {
      return normalizeStringList(value, key)
    }
    catch (error) {
      fields[key] = error instanceof Error ? error.message : `${key} is invalid.`
      return '[]'
    }
  }

  const vacationStartDate = stringInput(request, 'vacationStartDate', fields, current.vacationStartDate)
  const vacationEndDate = stringInput(request, 'vacationEndDate', fields, current.vacationEndDate)
  const validIsoDay = (value: string): boolean => {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value)
    if (!match)
      return false
    const date = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])))
    return date.getUTCFullYear() === Number(match[1])
      && date.getUTCMonth() === Number(match[2]) - 1
      && date.getUTCDate() === Number(match[3])
  }
  if (vacationStartDate && !validIsoDay(vacationStartDate))
    fields.vacationStartDate = 'Vacation start date must be a valid YYYY-MM-DD date.'
  if (vacationEndDate && !validIsoDay(vacationEndDate))
    fields.vacationEndDate = 'Vacation end date must be a valid YYYY-MM-DD date.'
  if (vacationStartDate && vacationEndDate && validIsoDay(vacationStartDate) && validIsoDay(vacationEndDate) && vacationEndDate < vacationStartDate)
    fields.vacationEndDate = 'Vacation end date must be on or after the start date.'

  return {
    fields,
    input: {
      mailbox,
      accountName,
      signature,
      displayDensity: enumInput(request, 'displayDensity', DENSITIES, fields, current.displayDensity),
      theme: enumInput(request, 'theme', THEMES, fields, current.theme),
      language: enumInput(request, 'language', LANGUAGES, fields, current.language),
      defaultReplyBehavior: enumInput(request, 'defaultReplyBehavior', REPLY_BEHAVIORS, fields, current.defaultReplyBehavior),
      sendAndArchive: booleanInput(request, 'sendAndArchive', fields, current.sendAndArchive),
      autoAdvance: enumInput(request, 'autoAdvance', AUTO_ADVANCE_OPTIONS, fields, current.autoAdvance),
      desktopNotifications: booleanInput(request, 'desktopNotifications', fields, current.desktopNotifications),
      notificationSound: enumInput(request, 'notificationSound', SOUNDS, fields, current.notificationSound),
      notificationPreview: booleanInput(request, 'notificationPreview', fields, current.notificationPreview),
      filters: listInput('filters'),
      blockedSenders: listInput('blockedSenders'),
      labels: listInput('labels'),
      loadRemoteImages: booleanInput(request, 'loadRemoteImages', fields, current.loadRemoteImages),
      showExternalContent: booleanInput(request, 'showExternalContent', fields, current.showExternalContent),
      vacationEnabled: booleanInput(request, 'vacationEnabled', fields, current.vacationEnabled),
      vacationStartDate,
      vacationEndDate,
      vacationSubject,
      vacationMessage,
    },
  }
}

export default new Action({
  name: 'InboxPreferenceUpdateAction',
  description: 'Creates or updates settings for the configured dashboard mailbox.',
  method: 'PUT',
  apiResponse: true,

  async handle(request: RequestInstance) {
    let mailbox: string
    try {
      mailbox = dashboardMailbox(request)
    }
    catch (error) {
      return inboxActionError(error, 'Mail settings could not be updated.')
    }

    try {
      const record = await MailPreference.where('mailbox', '=', mailbox).first()
      const { fields, input } = inputFromRequest(request, mailbox, serializeMailPreference(record, mailbox))
      if (Object.keys(fields).length)
        return response.json({ message: 'The mail settings are invalid.', fields }, 422)

      const attributes = mailPreferenceAttributes(input)
      if (record) {
        await record.update(attributes)
      }
      else {
        try {
          await MailPreference.create(attributes)
        }
        catch {
          const raced = await MailPreference.where('mailbox', '=', mailbox).first()
          if (!raced)
            throw new Error('Mail preferences could not be created.')
          const merged = inputFromRequest(request, mailbox, serializeMailPreference(raced, mailbox))
          if (Object.keys(merged.fields).length)
            return response.json({ message: 'The mail settings are invalid.', fields: merged.fields }, 422)
          await raced.update(mailPreferenceAttributes(merged.input))
        }
      }

      return response.json({
        success: true,
        preference: serializeMailPreference(
          await MailPreference.where('mailbox', '=', mailbox).first(),
          mailbox,
        ),
      })
    }
    catch (error) {
      return inboxActionError(error, 'Mail settings could not be updated.')
    }
  },
})
