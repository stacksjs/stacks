/**
 * A locale as `Intl` spells it. `pt_BR` is a name the translator accepts, and
 * the one many translation folders use; `Intl` throws a RangeError on it.
 */
export function intlLocale(locale: string): string {
  return locale.replace(/_/g, '-')
}
