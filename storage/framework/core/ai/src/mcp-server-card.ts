/**
 * MCP Server Card generator (`/.well-known/mcp-server-card` and `/mcp/server-card`)
 * conforming to `https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json`.
 */

export interface McpServerCardOptions {
  /** Reverse-DNS identifier, e.g. `org.commshq/commshq`. */
  name: string
  version: string
  title: string
  description: string
  websiteUrl: string
  /** Streamable HTTP endpoint URL, e.g. `https://commshq.org/mcp`. */
  endpointUrl: string
  apiKeyDescription?: string
  supportedProtocolVersions?: readonly string[]
}

export function buildMcpServerCard(options: McpServerCardOptions): Record<string, unknown> {
  return {
    $schema: 'https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json',
    name: options.name,
    version: options.version,
    title: options.title,
    description: options.description,
    websiteUrl: options.websiteUrl,
    remotes: [
      {
        type: 'streamable-http',
        url: options.endpointUrl,
        headers: [
          {
            name: 'Authorization',
            description: options.apiKeyDescription || 'API key as a Bearer token. The same key works for the REST API.',
            isRequired: true,
            isSecret: true,
            value: 'Bearer {api_key}',
            variables: {
              api_key: {
                description: 'API key created in the dashboard.',
                isRequired: true,
                isSecret: true,
              },
            },
          },
        ],
        supportedProtocolVersions: options.supportedProtocolVersions ?? [
          '2026-07-28',
          '2025-11-25',
          '2025-06-18',
          '2025-03-26',
          '2024-11-05',
        ],
      },
    ],
  }
}

const DEFAULT_SECRET_KEY_RE = /^(?:secret|secret_key|webhook_secret|signing_secret|dkim_private_key|private_key|password|smtp_password|encrypted_secret)$/i

/**
 * Recursively strip secret fields from MCP tool JSON payloads so webhook
 * secrets, DKIM private keys, and SMTP passwords never enter an agent's context.
 */
export function redactMcpSecrets<T>(value: T, allowKeys: ReadonlySet<string> = new Set()): T {
  if (Array.isArray(value)) {
    return value.map(item => redactMcpSecrets(item, allowKeys)) as unknown as T
  }

  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}

    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (DEFAULT_SECRET_KEY_RE.test(k) && !allowKeys.has(k)) {
        continue
      }

      out[k] = redactMcpSecrets(v, allowKeys)
    }

    return out as T
  }

  return value
}
