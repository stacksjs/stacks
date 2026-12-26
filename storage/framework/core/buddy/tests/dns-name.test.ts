import { expect, test } from 'bun:test'
import { bareDnsName } from '../src/commands/dns'

test('a domain argument and APP_URL both come down to a bare name', () => {
  expect(bareDnsName('https://app.example.com/path?x=1')).toBe('app.example.com')
  expect(bareDnsName('app.example.com:3000')).toBe('app.example.com')
  expect(bareDnsName(' example.com ')).toBe('example.com')
  // A reverse lookup names an address, whose colons are not a port.
  expect(bareDnsName('2001:db8::1')).toBe('2001:db8::1')
  expect(bareDnsName('')).toBe('')
})
