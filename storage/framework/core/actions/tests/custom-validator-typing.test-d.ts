/**
 * Compile-time type checks for custom `app/Validators/*` references in
 * `Action.validations`, `InferValidations`, `request.getValidated()`, and
 * `defineValidators()`.
 *
 * Checked by `bun run typecheck:types` under `storage/framework/core/actions`.
 */

import type { ValidatorName } from '@stacksjs/types'
import { Action } from '@stacksjs/actions'
import { defineValidator, defineValidators, schema } from '@stacksjs/validation'

// ── Registry augmentation is populated ────────────────────────────────────

declare const arbitraryString: string

// @ts-expect-error - StacksValidatorTypeRegistry is augmented; raw `string` is too wide.
export const validatorRegistryPopulated: ValidatorName = arbitraryString

export const builtInValidatorName: ValidatorName = 'UniqueEmail'
export const builtInAliasName: ValidatorName = 'unique-email'
export const builtInDomainNames: ValidatorName[] = [
  'Slug',
  'slug',
  'SafeUrl',
  'safe-url',
  'Timezone',
  'timezone',
  'CurrencyCode',
  'currency-code',
  'Uuid',
  'uuid',
  'MinorUnits',
  'minor-units',
  'E164Phone',
  'e164-phone',
  'Domain',
  'domain',
  'IpAddress',
  'ip-address',
  'IsoDate',
  'iso-date',
  'HexColor',
  'hex-color',
  'Handle',
  'handle',
]

export const validAliases = defineValidators({
  'my-unique': 'Unique',
  'my-exists': 'Exists',
  'my-email': 'UniqueEmail',
  'my-slug': 'Slug',
  'my-url': 'SafeUrl',
  'my-tz': 'Timezone',
  'my-currency': 'CurrencyCode',
  'my-uuid': 'Uuid',
  'my-cents': 'MinorUnits',
  'my-phone': 'E164Phone',
  'my-domain': 'Domain',
  'my-ip': 'IpAddress',
  'my-date': 'IsoDate',
  'my-color': 'HexColor',
  'my-handle': 'Handle',
})

export const invalidAliases = defineValidators({
  // @ts-expect-error - 'DoesNotExist' is not a registered validator class name.
  bad: 'DoesNotExist',
})

// ── HTTP Action with named, parameterized, combined, and inline validators ─

const inlineScoreValidator = defineValidator({
  name: 'EvenScore',
  rule: s => s.number().required(),
  validate: value => value % 2 === 0,
})

const registerAction = new Action({
  name: 'RegisterUser',
  method: 'POST',
  validations: {
    email: 'UniqueEmail',
    backupEmail: 'unique-email',
    customMsgEmail: { rule: 'UniqueEmail', message: 'Enter a valid email' },
    customMsgScore: { rule: inlineScoreValidator, message: 'Must be even' },
    customMsgTeam: { rule: ['Exists', 'teams', 'id'] as const, message: 'Team missing' },
    slug: 'Unique:publications,slug',
    urlSlug: 'slug',
    website: 'safe-url:https,public',
    timezone: 'Timezone',
    currency: 'currency-code:USD,EUR',
    externalId: 'Uuid:4',
    amountCents: 'minor-units:positive',
    phone: 'e164-phone:1,44',
    domain: 'domain:public',
    ipAddress: 'ip-address:v4,public',
    launchDate: 'iso-date:future',
    brandColor: 'hex-color:6',
    profileHandle: 'handle:3,24',
    teamId: ['Exists', 'teams', 'id'] as const,
    handle: {
      rule: schema.string().min(3).required(),
      validator: 'Unique:users,handle',
    },
    score: inlineScoreValidator,
  },
  async handle(request) {
    const email: string = request.get('email')
    const backupEmail: string = request.get('backupEmail')
    const customMsgEmail: string = request.get('customMsgEmail')
    const customMsgScore: number = request.get('customMsgScore')
    const customMsgTeam: string | number | undefined = request.get('customMsgTeam')
    const slug: string | undefined = request.get('slug')
    const urlSlug: string = request.get('urlSlug')
    const website: string = request.get('website')
    const timezone: string = request.get('timezone')
    const currency: string = request.get('currency')
    const externalId: string = request.get('externalId')
    const amountCents: number = request.get('amountCents')
    const phone: string = request.get('phone')
    const domain: string = request.get('domain')
    const ipAddress: string = request.get('ipAddress')
    const launchDate: string = request.get('launchDate')
    const brandColor: string = request.get('brandColor')
    const profileHandle: string = request.get('profileHandle')
    const teamId: string | number | undefined = request.get('teamId')
    const handle: string = request.get('handle')
    const score: number = request.get('score')

    const validated = request.getValidated()
    const vEmail: string = validated.email
    const vScore: number = validated.score
    const vSlug: string | undefined = validated.slug

    return { email, backupEmail, customMsgEmail, customMsgScore, customMsgTeam, slug, urlSlug, website, timezone, currency, externalId, amountCents, phone, domain, ipAddress, launchDate, brandColor, profileHandle, teamId, handle, score, vEmail, vScore, vSlug }
  },
})

export const typedHttpAction = registerAction

// ── Event-invoked Action preserves payload inference from custom validators ─

const eventAction = new Action({
  name: 'InviteUserEvent',
  invocation: 'event',
  validations: {
    email: 'UniqueEmail',
    slug: 'Unique:invites,slug',
  },
  async handle(payload) {
    const email: string = payload.email
    const slug: string | undefined = payload.slug
    return { email, slug }
  },
})

export async function eventPayloadChecked(): Promise<void> {
  await eventAction.handle({ email: 'a@b.com' })
  await eventAction.handle({ email: 'a@b.com', slug: 'welcome' })

  // @ts-expect-error - `email` is required by UniqueEmail's schema rule.
  await eventAction.handle({})

  // @ts-expect-error - `email` is typed as `string`, not `number`.
  await eventAction.handle({ email: 123 })
}

// ── Unknown validator names fail typechecking ─────────────────────────────

void new Action({
  name: 'InvalidValidatorName',
  method: 'POST',
  validations: {
    // @ts-expect-error - 'NonExistentValidator' is not registered in app/Validators/ or defaults.
    email: 'NonExistentValidator',
  },
  async handle() {
    return { ok: true }
  },
})
