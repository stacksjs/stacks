import { defineValidators } from '@stacksjs/validation'

/**
 * Default validator aliases.
 *
 * An application's `app/Validators.ts` merges over this map (matching
 * `app/Middleware.ts`), so custom aliases can be added or overridden without
 * losing the built-in names.
 */
export default defineValidators({
  'unique': 'Unique',
  'exists': 'Exists',
  'unique-email': 'UniqueEmail',
  'slug': 'Slug',
  'safe-url': 'SafeUrl',
  'timezone': 'Timezone',
  'currency-code': 'CurrencyCode',
  'uuid': 'Uuid',
  'minor-units': 'MinorUnits',
  'e164-phone': 'E164Phone',
  'domain': 'Domain',
  'ip-address': 'IpAddress',
  'iso-date': 'IsoDate',
  'hex-color': 'HexColor',
  'handle': 'Handle',
})
