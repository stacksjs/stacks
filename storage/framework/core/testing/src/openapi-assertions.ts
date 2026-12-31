import { deepEqual } from './assertable-json'

export interface OpenApiSchema {
  [key: string]: unknown
  $ref?: string
  type?: string | string[]
  nullable?: boolean
  enum?: unknown[]
  const?: unknown
  properties?: Record<string, OpenApiSchema>
  required?: string[]
  additionalProperties?: boolean | OpenApiSchema
  items?: OpenApiSchema
  minItems?: number
  maxItems?: number
  minimum?: number
  maximum?: number
  exclusiveMinimum?: number | boolean
  exclusiveMaximum?: number | boolean
  minLength?: number
  maxLength?: number
  pattern?: string
  format?: string
  anyOf?: OpenApiSchema[]
  oneOf?: OpenApiSchema[]
  allOf?: OpenApiSchema[]
}

export interface OpenApiMediaLike {
  schema?: OpenApiSchema
}

export interface OpenApiResponseLike {
  $ref?: string
  description?: string
  content?: Record<string, OpenApiMediaLike>
}

export interface OpenApiOperationLike {
  operationId?: string
  summary?: string
  responses?: Record<string, OpenApiResponseLike>
}

export interface OpenApiPathItemLike {
  [method: string]: OpenApiOperationLike | unknown
}

export interface OpenApiSpecLike {
  openapi?: string
  paths?: Record<string, OpenApiPathItemLike>
  components?: {
    schemas?: Record<string, OpenApiSchema>
    responses?: Record<string, OpenApiResponseLike>
    [section: string]: unknown
  }
}

export interface OpenApiValidationError {
  path: string
  message: string
  expected?: string
  actual?: string
}

export interface OpenApiValidationResult {
  valid: boolean
  errors: OpenApiValidationError[]
}

export interface AssertMatchesOpenApiInput {
  method: string
  path: string
  status: number
  body?: unknown
  contentType?: string
}

function resolveRef(
  ref: string,
  rootSpec: OpenApiSpecLike | undefined,
): Record<string, unknown> | undefined {
  if (!rootSpec || !ref.startsWith('#/')) return undefined

  const parts = ref.slice(2)
    .split('/')
    .map((part) => {
      let decoded = part

      try {
        decoded = decodeURIComponent(part)
      }
      catch {
        // Invalid percent-encoding: fall back to raw segment so lookup fails cleanly.
      }

      return decoded.replace(/~1/g, '/').replace(/~0/g, '~')
    })

  let current: unknown = rootSpec

  for (const part of parts) {
    if (!current || typeof current !== 'object' || !Object.hasOwn(current, part)) {
      return undefined
    }

    current = (current as Record<string, unknown>)[part]
  }

  return current && typeof current === 'object' ? (current as Record<string, unknown>) : undefined
}

function describeRuntimeType(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'

  return typeof value
}

function matchesSingleType(value: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case 'null':
      return value === null
    case 'boolean':
      return typeof value === 'boolean'
    case 'string':
      return typeof value === 'string'
    case 'number':
      return typeof value === 'number' && Number.isFinite(value)
    case 'integer':
      return typeof value === 'number' && Number.isInteger(value)
    case 'array':
      return Array.isArray(value)
    case 'object':
      return value !== null && typeof value === 'object' && !Array.isArray(value)
    default:
      return true
  }
}

function validateInternal(
  value: unknown,
  rawSchema: OpenApiSchema,
  rootSpec: OpenApiSpecLike | undefined,
  path: string,
  visitedRefs: ReadonlySet<string>,
  depth = 0,
): OpenApiValidationError[] {
  if (!rawSchema || typeof rawSchema !== 'object' || depth > 64) return []

  // Resolve `$ref` chains (also supports OpenAPI 3.1 sibling keywords alongside `$ref`)
  let schema = rawSchema
  let nextVisited = visitedRefs

  while (typeof schema.$ref === 'string') {
    const ref = schema.$ref
    if (nextVisited.has(ref)) return []

    const resolved = resolveRef(ref, rootSpec)
    if (!resolved) {
      return [{ path, message: `Unresolved OpenAPI $ref "${ref}"` }]
    }

    const updatedVisited = new Set(nextVisited)
    updatedVisited.add(ref)
    nextVisited = updatedVisited
    const siblings: Record<string, unknown> = {}

    for (const [key, val] of Object.entries(schema)) {
      if (key !== '$ref') siblings[key] = val
    }
    // OpenAPI 3.1 applies sibling constraints in addition to the referenced schema.
    // Keep the existing nullable extension on the referenced type.
    const target = siblings.nullable === true ? { ...resolved, nullable: true } : resolved
    delete siblings.nullable
    schema = Object.keys(siblings).length > 0
      ? { allOf: [target, siblings] }
      : target
  }

  const errors: OpenApiValidationError[] = []

  // Determine allowed types (handles both OpenAPI 3.0 `nullable: true` and 3.1 `type: ['string', 'null']`)
  const allowedTypes: string[] = []

  if (typeof schema.type === 'string') {
    allowedTypes.push(schema.type)

    if (schema.nullable === true && !allowedTypes.includes('null')) {
      allowedTypes.push('null')
    }
  }
  else if (Array.isArray(schema.type)) {
    for (const entry of schema.type) {
      if (typeof entry === 'string' && !allowedTypes.includes(entry)) {
        allowedTypes.push(entry)
      }
    }

    if (schema.nullable === true && !allowedTypes.includes('null')) {
      allowedTypes.push('null')
    }
  }

  // Type check
  if (allowedTypes.length > 0) {
    const typeMatched = allowedTypes.some(t => matchesSingleType(value, t))

    if (!typeMatched) {
      errors.push({
        path,
        message: `Expected type ${allowedTypes.join(' | ')}, got ${describeRuntimeType(value)} (${JSON.stringify(value)})`,
        expected: allowedTypes.join(' | '),
        actual: describeRuntimeType(value),
      })
      // Once type itself is wrong, skip type-specific constraints to avoid noisy cascading errors.
      return errors
    }
  }

  // `const` check
  if (Object.hasOwn(schema, 'const') && !deepEqual(value, schema.const)) {
    errors.push({
      path,
      message: `Expected constant value ${JSON.stringify(schema.const)}, got ${JSON.stringify(value)}`,
      expected: JSON.stringify(schema.const),
      actual: JSON.stringify(value),
    })
  }

  // `enum` check
  if (Array.isArray(schema.enum)) {
    const matched = schema.enum.some(allowed => deepEqual(value, allowed))

    if (!matched) {
      errors.push({
        path,
        message: `Expected one of [${schema.enum.map(v => JSON.stringify(v)).join(', ')}], got ${JSON.stringify(value)}`,
        expected: schema.enum.map(v => JSON.stringify(v)).join(' | '),
        actual: JSON.stringify(value),
      })
    }
  }

  // Null values that passed type/enum checks do not undergo object/array/string/number bounds.
  if (value !== null) {
    // String constraints
    if (typeof value === 'string') {
      if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
        errors.push({
          path,
          message: `String length ${value.length} is less than minLength ${schema.minLength}`,
          expected: `length >= ${schema.minLength}`,
          actual: String(value.length),
        })
      }

      if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
        errors.push({
          path,
          message: `String length ${value.length} exceeds maxLength ${schema.maxLength}`,
          expected: `length <= ${schema.maxLength}`,
          actual: String(value.length),
        })
      }

      if (typeof schema.pattern === 'string') {
        try {
          const regex = new RegExp(schema.pattern)

          if (!regex.test(value)) {
            errors.push({
              path,
              message: `String ${JSON.stringify(value)} does not match pattern /${schema.pattern}/`,
              expected: `/${schema.pattern}/`,
              actual: JSON.stringify(value),
            })
          }
        }
        catch {
          // Ignore malformed regex patterns in external specs.
        }
      }
    }

    // Number constraints
    if (typeof value === 'number') {
      if (typeof schema.minimum === 'number') {
        const failed = schema.exclusiveMinimum === true ? value <= schema.minimum : value < schema.minimum

        if (failed) {
          errors.push({
            path,
            message: `Value ${value} is less than ${schema.exclusiveMinimum === true ? 'exclusive ' : ''}minimum ${schema.minimum}`,
            expected: `${schema.exclusiveMinimum === true ? '>' : '>='} ${schema.minimum}`,
            actual: String(value),
          })
        }
      }

      if (typeof schema.exclusiveMinimum === 'number' && value <= schema.exclusiveMinimum) {
        errors.push({
          path,
          message: `Value ${value} must be greater than exclusiveMinimum ${schema.exclusiveMinimum}`,
          expected: `> ${schema.exclusiveMinimum}`,
          actual: String(value),
        })
      }

      if (typeof schema.maximum === 'number') {
        const failed = schema.exclusiveMaximum === true ? value >= schema.maximum : value > schema.maximum

        if (failed) {
          errors.push({
            path,
            message: `Value ${value} exceeds ${schema.exclusiveMaximum === true ? 'exclusive ' : ''}maximum ${schema.maximum}`,
            expected: `${schema.exclusiveMaximum === true ? '<' : '<='} ${schema.maximum}`,
            actual: String(value),
          })
        }
      }

      if (typeof schema.exclusiveMaximum === 'number' && value >= schema.exclusiveMaximum) {
        errors.push({
          path,
          message: `Value ${value} must be less than exclusiveMaximum ${schema.exclusiveMaximum}`,
          expected: `< ${schema.exclusiveMaximum}`,
          actual: String(value),
        })
      }
    }

    // Array constraints
    if (Array.isArray(value)) {
      if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
        errors.push({
          path,
          message: `Array length ${value.length} is less than minItems ${schema.minItems}`,
          expected: `items >= ${schema.minItems}`,
          actual: String(value.length),
        })
      }

      if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
        errors.push({
          path,
          message: `Array length ${value.length} exceeds maxItems ${schema.maxItems}`,
          expected: `items <= ${schema.maxItems}`,
          actual: String(value.length),
        })
      }

      if (schema.items && typeof schema.items === 'object') {
        for (let i = 0; i < value.length; i++) {
          errors.push(...validateInternal(value[i], schema.items, rootSpec, `${path}[${i}]`, new Set(), depth + 1))
        }
      }
    }

    // Object constraints
    if (typeof value === 'object' && !Array.isArray(value)) {
      const record = value as Record<string, unknown>

      if (Array.isArray(schema.required)) {
        for (const reqKey of schema.required) {
          if (!Object.hasOwn(record, reqKey) || record[reqKey] === undefined) {
            errors.push({
              path: `${path}.${reqKey}`,
              message: `Missing required property "${reqKey}"`,
              expected: 'present',
              actual: 'undefined',
            })
          }
        }
      }

      const props = schema.properties ?? {}

      for (const [propKey, propSchema] of Object.entries(props)) {
        if (Object.hasOwn(record, propKey) && record[propKey] !== undefined) {
          errors.push(...validateInternal(record[propKey], propSchema, rootSpec, `${path}.${propKey}`, new Set(), depth + 1))
        }
      }

      if (schema.additionalProperties !== undefined) {
        for (const key of Object.keys(record)) {
          if (Object.hasOwn(props, key)) continue

          if (schema.additionalProperties === false) {
            errors.push({
              path: `${path}.${key}`,
              message: `Unexpected additional property "${key}" (additionalProperties: false)`,
            })
          }
          else if (typeof schema.additionalProperties === 'object') {
            errors.push(
              ...validateInternal(record[key], schema.additionalProperties, rootSpec, `${path}.${key}`, new Set(), depth + 1),
            )
          }
        }
      }
    }
  }

  // Composition: `allOf`
  if (Array.isArray(schema.allOf)) {
    for (const sub of schema.allOf) {
      errors.push(...validateInternal(value, sub, rootSpec, path, nextVisited, depth))
    }
  }

  // Composition: `anyOf`
  if (Array.isArray(schema.anyOf) && schema.anyOf.length > 0) {
    const branchErrors = schema.anyOf.map(sub => validateInternal(value, sub, rootSpec, path, nextVisited, depth))
    const anyPassed = branchErrors.some(errs => errs.length === 0)

    if (!anyPassed) {
      errors.push({
        path,
        message: `Value did not match any schema in anyOf (${schema.anyOf.length} branches failed)`,
      })
    }
  }

  // Composition: `oneOf`
  if (Array.isArray(schema.oneOf) && schema.oneOf.length > 0) {
    const passedCount = schema.oneOf.filter(sub => validateInternal(value, sub, rootSpec, path, nextVisited, depth).length === 0).length

    if (passedCount !== 1) {
      errors.push({
        path,
        message: passedCount === 0
          ? `Value did not match any schema in oneOf (${schema.oneOf.length} branches)`
          : `Value matched ${passedCount} schemas in oneOf, expected exactly 1`,
      })
    }
  }

  return errors
}

/**
 * Validate a runtime value against an OpenAPI 3.0 or 3.1 schema object,
 * resolving local `$ref` pointers and returning path-specific errors.
 */
export function validateAgainstOpenApiSchema(
  value: unknown,
  schema: OpenApiSchema,
  rootSpec?: OpenApiSpecLike,
  path: string = '$',
): OpenApiValidationResult {
  const errors = validateInternal(value, schema, rootSpec, path, new Set())
  return {
    valid: errors.length === 0,
    errors,
  }
}

function normalizeRoutePath(rawPath: string): string {
  const noQuery = rawPath.split(/[?#]/)[0] ?? rawPath
  const trimmed = noQuery.trim()
  if (!trimmed || trimmed === '/') return '/'

  const withLead = trimmed.startsWith('/') ? trimmed : `/${trimmed}`
  return withLead.length > 1 ? withLead.replace(/\/+$/, '') : withLead
}

function matchPathTemplate(
  paths: Record<string, OpenApiPathItemLike>,
  actualPath: string,
): { template: string, item: OpenApiPathItemLike } | null {
  const normalizedActual = normalizeRoutePath(actualPath)

  // Prefer exact literal match first
  for (const [template, item] of Object.entries(paths)) {
    if (normalizeRoutePath(template) === normalizedActual) {
      return { template, item }
    }
  }

  const actualSegments = normalizedActual.split('/').filter(Boolean)
  let bestMatch: { template: string, item: OpenApiPathItemLike, literalScore: number } | null = null

  for (const [template, item] of Object.entries(paths)) {
    const normalizedTemplate = normalizeRoutePath(template)
    const templateSegments = normalizedTemplate.split('/').filter(Boolean)
    if (templateSegments.length !== actualSegments.length) continue

    let matched = true
    let literalScore = 0

    for (let i = 0; i < templateSegments.length; i++) {
      const tplSeg = templateSegments[i]!
      const actSeg = actualSegments[i]!

      if (/^\{[^/]+\}$/.test(tplSeg)) {
        if (!actSeg) {
          matched = false
          break
        }
      }
      else if (tplSeg === actSeg) {
        literalScore++
      }
      else {
        matched = false
        break
      }
    }

    if (matched && (!bestMatch || literalScore > bestMatch.literalScore)) {
      bestMatch = { template, item, literalScore }
    }
  }

  return bestMatch ? { template: bestMatch.template, item: bestMatch.item } : null
}

function normalizeMediaType(raw: string): string {
  return raw.split(';')[0]!.trim().toLowerCase()
}

function matchContentEntry(
  content: Record<string, OpenApiMediaLike>,
  rawContentType: string | undefined,
): { mediaType: string, media: OpenApiMediaLike } | null {
  const target = rawContentType ? normalizeMediaType(rawContentType) : 'application/json'
  const entries = Object.entries(content)

  // Exact match
  for (const [key, media] of entries) {
    if (normalizeMediaType(key) === target) return { mediaType: key, media }
  }

  // Type wildcard match (e.g. `application/*` or `*/*`)
  const [targetType] = target.split('/')
  let fallback = null
  for (const [key, media] of entries) {
    const normalized = normalizeMediaType(key)
    if (targetType && normalized === `${targetType}/*`) {
      return { mediaType: key, media }
    }

    if (normalized === '*/*') fallback = { mediaType: key, media }
  }

  return fallback
}

/**
 * Assert that an HTTP response (status, content-type, and body) conforms to
 * the declared operation and response schema in an OpenAPI 3.0 or 3.1 spec.
 */
export function assertMatchesOpenApi(spec: OpenApiSpecLike, input: AssertMatchesOpenApiInput): void {
  const paths = spec.paths ?? {}
  const matchedPath = matchPathTemplate(paths, input.path)
  if (!matchedPath) {
    throw new Error(
      `OpenAPI conformance failed: path "${input.path}" does not match any path declared in spec. `
      + `Declared paths: [${Object.keys(paths).join(', ')}]`,
    )
  }

  const method = input.method.toLowerCase()
  const operation = matchedPath.item[method] as OpenApiOperationLike | undefined

  if (!operation || typeof operation !== 'object') {
    const declaredMethods = Object.keys(matchedPath.item).filter(k =>
      ['get', 'post', 'put', 'patch', 'delete', 'head', 'options', 'trace'].includes(k.toLowerCase()),
    )
    throw new Error(
      `OpenAPI conformance failed: method ${input.method.toUpperCase()} is not declared for "${matchedPath.template}". `
      + `Declared methods: [${declaredMethods.map(m => m.toUpperCase()).join(', ')}]`,
    )
  }

  const responses = operation.responses ?? {}
  const statusKey = String(input.status)
  const wildcardKey = `${Math.floor(input.status / 100)}XX`
  let responseSpec = responses[statusKey]
    ?? responses[wildcardKey]
    ?? responses[wildcardKey.toLowerCase()]
    ?? responses.default

  if (!responseSpec) {
    throw new Error(
      `OpenAPI conformance failed: ${input.method.toUpperCase()} ${matchedPath.template} returned undeclared status ${input.status}. `
      + `Declared statuses: [${Object.keys(responses).join(', ')}]`,
    )
  }

  const visitedResponses = new Set<string>()

  while (responseSpec.$ref) {
    if (visitedResponses.has(responseSpec.$ref)) {
      throw new Error(`OpenAPI conformance failed: cyclic response $ref "${responseSpec.$ref}"`)
    }

    visitedResponses.add(responseSpec.$ref)
    const resolved = resolveRef(responseSpec.$ref, spec)
    if (!resolved) {
      throw new Error(`OpenAPI conformance failed: unresolved response $ref "${responseSpec.$ref}"`)
    }

    responseSpec = resolved as OpenApiResponseLike
  }

  if (!responseSpec.content || Object.keys(responseSpec.content).length === 0) {
    return
  }

  const matchedMedia = matchContentEntry(responseSpec.content, input.contentType)
  if (!matchedMedia) {
    throw new Error(
      `OpenAPI conformance failed: ${input.method.toUpperCase()} ${matchedPath.template} (${input.status}) `
      + `returned content-type "${input.contentType ?? 'application/json'}", expected one of [${Object.keys(responseSpec.content).join(', ')}].`,
    )
  }

  if (!matchedMedia.media.schema) {
    return
  }

  const validation = validateAgainstOpenApiSchema(input.body, matchedMedia.media.schema, spec, '$')

  if (!validation.valid) {
    const details = validation.errors
      .map(err => `  - ${err.path}: ${err.message}`)
      .join('\n')
    throw new Error(
      `OpenAPI conformance failed for ${input.method.toUpperCase()} ${matchedPath.template} (${input.status} ${matchedMedia.mediaType}):\n${details}`,
    )
  }
}
