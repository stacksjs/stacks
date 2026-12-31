import type { StacksModelDefinition } from './define-model'
import { snakeCase } from '@stacksjs/strings'

type ModelAttributes = { attributes?: Readonly<Record<string, unknown>> }

export function sensitiveAttributes(model: ModelAttributes | undefined): string[] {
  const attributes = model?.attributes
  if (!attributes)
    return []

  return Object.entries(attributes)
    .filter(([, attribute]) => (attribute as { sensitive?: boolean } | undefined)?.sensitive === true)
    .map(([name]) => name)
}

export function sensitiveColumn(model: ModelAttributes | undefined, column: string): string | undefined {
  return sensitiveAttributes(model).find(name => snakeCase(name) === snakeCase(column))
}

/** Normalize once before the definition reaches the ORM, generators, and registry. */
export function withSensitiveAttributes<T extends StacksModelDefinition>(model: T): T {
  const fields = sensitiveAttributes(model)
  if (!fields.length)
    return model

  const attributes = { ...model.attributes }

  for (const name of fields) {
    const attribute = attributes[name]!
    if (attribute.default != null)
      throw new TypeError(`[orm] Sensitive attribute '${model.name}.${name}' cannot declare a database default.`)

    if (attribute.personal && typeof attribute.personal === 'object'
      && attribute.personal.anonymize != null && typeof attribute.personal.anonymize !== 'string')
      throw new TypeError(`[orm] Sensitive attribute '${model.name}.${name}' requires a string or null anonymization value.`)

    attributes[name] = {
      ...attribute,
      type: 'text',
      encrypted: true,
      hidden: true,
      personal: typeof attribute.personal === 'object' ? attribute.personal : true,
    }
  }

  return { ...model, attributes }
}
