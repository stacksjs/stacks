import { describe, expect, it } from 'bun:test'
import { parseMakeApiKeyArgs, parseRevokeApiKeyArgs } from '../src/auth/api-key-options'

const now = new Date('2026-12-03T00:00:00Z')

describe('buddy make:api-key arguments', () => {
  it('reads an owner, a name and the defaults', () => {
    expect(parseMakeApiKeyArgs(['--owner', 'Team:7', '--name', 'Production server'], now)).toEqual({
      owner: { type: 'Team', id: '7' },
      name: 'Production server',
      kind: 'secret',
      scopes: ['*'],
      allowedOrigins: [],
      allowedIps: [],
      expiresAt: null,
    })
  })

  it('reads lists, the kind and an expiry in days or as a date', () => {
    const parsed = parseMakeApiKeyArgs(['--owner=Project:abc-1', '-n', 'Site', '-k', 'publishable', '--origins', 'https://a.example, https://*.b.example', '--scopes', 'geocode.read,usage.read', '--ips', '10.0.0.0/8', '--expires', '30'], now)
    expect(parsed.owner).toEqual({ type: 'Project', id: 'abc-1' })
    expect(parsed.kind).toBe('publishable')
    expect(parsed.allowedOrigins).toEqual(['https://a.example', 'https://*.b.example'])
    expect(parsed.scopes).toEqual(['geocode.read', 'usage.read'])
    expect(parsed.allowedIps).toEqual(['10.0.0.0/8'])
    expect(parsed.expiresAt?.toISOString()).toBe('2027-01-02T00:00:00.000Z')
    expect(parseMakeApiKeyArgs(['--owner', 'Team:7', '--name', 'x', '--expires', '2027-06-01'], now).expiresAt?.toISOString()).toBe('2027-06-01T00:00:00.000Z')
  })

  it('refuses what createApiKey would store wrong or reject later', () => {
    expect(() => parseMakeApiKeyArgs(['--name', 'x'], now)).toThrow('Type:id')
    expect(() => parseMakeApiKeyArgs(['--owner', '7', '--name', 'x'], now)).toThrow('Type:id')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:7'], now)).toThrow('--name is required')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:7', '--name', 'x', '--kind', 'admin'], now)).toThrow('secret or publishable')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:7', '--name', 'x', '--kind', 'publishable'], now)).toThrow('--origins')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:7', '--name', 'x', '--expires', 'soon'], now)).toThrow('number of days or a date')
    expect(() => parseMakeApiKeyArgs(['--owner', 'Team:7', '--name', 'x', '--expires', '2020-01-01'], now)).toThrow('in the past')
  })
})

describe('buddy api-key:revoke arguments', () => {
  it('takes the id positionally or as --id', () => {
    expect(parseRevokeApiKeyArgs(['12'])).toBe(12)
    expect(parseRevokeApiKeyArgs(['--id', '5', '--verbose'])).toBe(5)
  })

  it('refuses a missing or non-numeric id', () => {
    expect(() => parseRevokeApiKeyArgs([])).toThrow('numeric id')
    expect(() => parseRevokeApiKeyArgs(['--id', 'abc'])).toThrow('numeric id')
    expect(() => parseRevokeApiKeyArgs(['--id', '0'])).toThrow('numeric id')
  })
})
