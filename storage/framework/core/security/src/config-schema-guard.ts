/**
 * Fail-Closed Security Configuration Schema Guard.
 *
 * Validates critical runtime environment and config keys at startup (required
 * presence, minimum secret length, HTTPS-only URLs, forbidden dev placeholders,
 * and allowed enum values) before the server accepts traffic.
 */

export interface ConfigFieldRule {
  key: string
  required?: boolean
  minLength?: number
  requireHttps?: boolean
  forbiddenValues?: readonly string[]
  allowedValues?: readonly string[]
}

export interface ConfigSchemaViolation {
  key: string
  rule: string
  message: string
}

export interface ConfigSchemaResult {
  valid: boolean
  checkedKeys: number
  violations: ConfigSchemaViolation[]
}

export function verifyConfigSchema(
  env: Record<string, string | undefined>,
  rules: readonly ConfigFieldRule[],
): ConfigSchemaResult {
  const violations: ConfigSchemaViolation[] = []

  for (const rule of rules) {
    const raw = env[rule.key]
    const value = raw !== undefined ? raw.trim() : ''

    if (rule.required && !value) {
      violations.push({ key: rule.key, rule: 'required', message: `Required config "${rule.key}" is missing or empty` })
      continue
    }

    if (!value) continue

    if (rule.minLength !== undefined && value.length < rule.minLength) {
      violations.push({
        key: rule.key,
        rule: 'minLength',
        message: `Config "${rule.key}" length (${value.length}) is below minimum ${rule.minLength}`,
      })
    }

    if (rule.requireHttps) {
      try {
        const parsed = new URL(value)

        if (parsed.protocol !== 'https:') {
          violations.push({ key: rule.key, rule: 'requireHttps', message: `Config "${rule.key}" must use https://` })
        }
        else if (parsed.username || parsed.password) {
          violations.push({ key: rule.key, rule: 'requireHttps', message: `Config "${rule.key}" must not embed credentials in URL` })
        }
      }
      catch {
        violations.push({ key: rule.key, rule: 'requireHttps', message: `Config "${rule.key}" is not a valid HTTPS URL` })
      }
    }

    if (rule.forbiddenValues && rule.forbiddenValues.some(f => f.trim().toLowerCase() === value.toLowerCase())) {
      violations.push({
        key: rule.key,
        rule: 'forbiddenValues',
        message: `Config "${rule.key}" uses a forbidden insecure placeholder value`,
      })
    }

    if (rule.allowedValues && !rule.allowedValues.includes(value)) {
      violations.push({
        key: rule.key,
        rule: 'allowedValues',
        message: `Config "${rule.key}" is not in allowed set [${rule.allowedValues.join(', ')}]`,
      })
    }
  }

  return {
    valid: violations.length === 0,
    checkedKeys: rules.length,
    violations,
  }
}
