import { expect, test } from 'bun:test'
import { requestPathname } from '../src/http-middleware'

test('the pathname works for native requests and partial request records', () => {
  expect(requestPathname(new Request('https://example.test/a%2Fb?private=1#frag'))).toBe('/a%2Fb')
  expect(requestPathname({ url: 'account/orders?debug=1' })).toBe('/account/orders')
  expect(requestPathname({})).toBeUndefined()
  expect(requestPathname({ url: 'http://[' })).toBeUndefined()
})
