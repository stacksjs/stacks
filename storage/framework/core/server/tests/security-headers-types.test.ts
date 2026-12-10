import type { ServerConfig, ServerSecurityOptions } from '@stacksjs/types'
import type { PageCspOption, ViewSecurityOptions } from '../src/security-headers'
import { describe, expect, it } from 'bun:test'
import { resolveViewSecurityRules } from '../src/security-headers'

/**
 * Keeps `ServerSecurityOptions` in `@stacksjs/types` aligned with
 * `ViewSecurityOptions` (`PageCspOption`) in `@stacksjs/server`, so any option
 * the views server accepts also typechecks under `satisfies ServerConfig`.
 *
 * `bun test` runs the runtime checks below; `bun run typecheck:type-tests`
 * compiles this file with `tsc` (`*-types.test.ts`) to enforce the type
 * assertions and `@ts-expect-error` checks.
 */
type AssertAssignable<To, From extends To> = [To, From] extends [unknown, unknown] ? true : never
type ObjectBranch<T> = Extract<T, Record<string, unknown>>
type AssertExactKeys<A, B> = keyof A extends keyof B ? (keyof B extends keyof A ? true : never) : never

describe('ServerSecurityOptions and ViewSecurityOptions parity', () => {
  it('accepts stampHtmlNonces on ServerConfig security.csp and resolves it', () => {
    const enabled = {
      security: {
        csp: {
          stampHtmlNonces: true,
        },
      },
    } satisfies ServerConfig

    const detailed = {
      security: {
        embeddable: ['/embed/'],
        csp: {
          reportOnly: true,
          stampHtmlNonces: false,
          directives: { 'connect-src': ['\'self\'', 'https://api.example.com'] },
          reportUri: '/csp-report',
        },
      },
    } satisfies ServerConfig

    // @ts-expect-error stampHtmlNonces must be a boolean
    const invalidStamp = { security: { csp: { stampHtmlNonces: 'yes' } } } satisfies ServerConfig
    void invalidStamp

    const serverToView: AssertAssignable<ViewSecurityOptions, ServerSecurityOptions> = true
    const viewToServer: AssertAssignable<ServerSecurityOptions, ViewSecurityOptions> = true
    const serverCspToPageCsp: AssertAssignable<PageCspOption, NonNullable<ServerSecurityOptions['csp']>> = true
    const pageCspToServerCsp: AssertAssignable<NonNullable<ServerSecurityOptions['csp']>, PageCspOption> = true
    const securityKeysMatch: AssertExactKeys<ViewSecurityOptions, ServerSecurityOptions> = true
    const cspKeysMatch: AssertExactKeys<ObjectBranch<PageCspOption>, ObjectBranch<NonNullable<ServerSecurityOptions['csp']>>> = true

    expect([serverToView, viewToServer, serverCspToPageCsp, pageCspToServerCsp, securityKeysMatch, cspKeysMatch]).toEqual([true, true, true, true, true, true])
    expect(resolveViewSecurityRules(enabled.security, undefined).csp?.stampHtmlNonces).toBe(true)
    expect(resolveViewSecurityRules(detailed.security, undefined).csp).toEqual({
      reportOnly: true,
      directives: { 'connect-src': ['\'self\'', 'https://api.example.com'] },
      reportUri: '/csp-report',
      stampHtmlNonces: false,
    })
  })
})
