/** Shared projection and write-protection boundary for sensitive model columns. */
export const SENSITIVE_MODEL_COLUMNS: ReadonlySet<string> = new Set([
  'password',
  'password_hash',
  'remember_token',
  'api_token',
  'access_token',
  'refresh_token',
  'secret',
  'two_factor_secret',
  'two_factor_recovery_codes',
  'recovery_codes',
  'private_key',
  'client_secret',
  'webhook_secret',
])

export function hiddenModelColumns(Model: { readonly attributes?: Readonly<Record<string, { readonly hidden?: boolean } | undefined>> } | null | undefined): Set<string> {
  const hidden = new Set(SENSITIVE_MODEL_COLUMNS)

  for (const [name, definition] of Object.entries(Model?.attributes ?? {})) {
    if (definition?.hidden)
      hidden.add(name.replace(/([a-z\d])([A-Z])/g, '$1_$2').toLowerCase())
  }

  return hidden
}

