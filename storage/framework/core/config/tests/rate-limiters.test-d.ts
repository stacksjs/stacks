/**
 * A named limiter in `config/security.ts` may render its own 429 with
 * `refusal` (the Throttle middleware calls it). The config type has to admit
 * it, or an app using it fails to typecheck while the runtime supports it.
 */
import type { SecurityConfig } from '@stacksjs/types'

export const security: SecurityConfig = {
  rateLimiters: {
    v1: {
      key: request => `key:${request._apiKey?.id ?? 'none'}`,
      limit: { max: 10, per: 'second' },
      refusal: ({ retryAfter, limit, headers }) =>
        new Response(JSON.stringify({ code: 'rate_limited', limit, retryAfter }), { status: 429, headers }),
    },
    async: {
      limit: { max: 1, per: 'minute' },
      refusal: async ({ retryAfter }) => new Response(String(retryAfter), { status: 429 }),
    },
  },
}

export const notAResponse: SecurityConfig = {
  rateLimiters: {
    // @ts-expect-error a refusal must answer with a Response
    bad: { limit: { max: 1, per: 'second' }, refusal: () => 'too many' },
  },
}
