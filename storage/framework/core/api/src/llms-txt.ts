import type { OpenApiDocument } from './generate-types.js'

/**
 * Generates an `llms.txt` discovery index directly from site metadata and an
 * OpenAPI 3.x document so AI coding agents always see up-to-date endpoints.
 */

export interface LlmsTxtLink {
  title: string
  url: string
  description?: string
}

export interface LlmsTxtSection {
  heading: string
  links: readonly LlmsTxtLink[]
}

export interface LlmsTxtConfig {
  title: string
  summary: string
  baseUrl?: string
  sections?: readonly LlmsTxtSection[]
}

const HTTP_METHODS = ['get', 'post', 'put', 'patch', 'delete', 'head', 'options'] as const

export function generateLlmsTxt(config: LlmsTxtConfig, openApiSpec?: OpenApiDocument): string {
  const clean = (s: string): string => s.replace(/[\r\n]+/g, ' ').trim()
  const base = (config.baseUrl ?? '').replace(/\/+$/, '')
  const lines: string[] = [
    `# ${clean(config.title)}`,
    '',
    `> ${clean(config.summary)}`,
    '',
  ]

  for (const section of config.sections ?? []) {
    lines.push(`## ${clean(section.heading)}`)

    for (const link of section.links) {
      const fullUrl = /^https?:\/\//i.test(link.url) ? link.url : `${base}${link.url.startsWith('/') ? link.url : `/${link.url}`}`
      const desc = link.description ? `: ${clean(link.description)}` : ''
      lines.push(`- [${clean(link.title)}](${fullUrl})${desc}`)
    }

    lines.push('')
  }

  if (openApiSpec?.paths) {
    const endpoints: string[] = []

    for (const [pathKey, item] of Object.entries(openApiSpec.paths)) {
      if (!item || typeof item !== 'object')
        continue

      for (const method of HTTP_METHODS) {
        const op = (item as Record<string, { summary?: string, description?: string } | undefined>)[method]
        if (!op)
          continue

        const summary = op.summary ?? op.description ?? ''
        const fullUrl = base ? `${base}${pathKey}` : pathKey
        endpoints.push(`- \`${method.toUpperCase()} ${pathKey}\` (${fullUrl})${summary ? `: ${clean(summary)}` : ''}`)
      }
    }

    if (endpoints.length > 0) {
      lines.push('## API Endpoints')
      lines.push(...endpoints)
      lines.push('')
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}
