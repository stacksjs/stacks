import { describe, expect, it } from 'bun:test'
import { scrubValue } from '../src/scrub'

describe('secrets inside a logged string', () => {
  it.each([
    ['connect redis://:hunter2@cache:6379 failed', 'connect redis://:[REDACTED]@cache:6379 failed'],
    ['connect postgres://app:hunter2@db/app failed', 'connect postgres://app:[REDACTED]@db/app failed'],
    ['body {"email":"a@b.co","password":"hunter2"}', 'body {"email":"a@b.co","password":"[REDACTED]"}'],
    ['{"password": "with \\"quotes\\" inside", "id": 7}', '{"password": "[REDACTED]", "id": 7}'],
    [String.raw`{"body":"{\"api_key\":\"abc\",\"id\":7}"}`, String.raw`{"body":"{\"api_key\":\"[REDACTED]\",\"id\":7}"}`],
    ['{"tokens":["abc","def"],"n":1}', '{"tokens":"[REDACTED]","n":1}'],
    ['DB_PASSWORD=hunter2 DB_HOST=localhost', 'DB_PASSWORD=[REDACTED] DB_HOST=localhost'],
    ['password = \'open sesame\' host = \'db\'', 'password = \'[REDACTED]\' host = \'db\''],
    ['x-api-key: abc-123\naccept: text/html', 'x-api-key: [REDACTED]\naccept: text/html'],
    ['Cookie: session=abc; theme=dark\nHost: app.test', 'Cookie: [REDACTED]\nHost: app.test'],
    ['Authorization: Bearer abc.def', 'Authorization: Bearer [REDACTED]'],
    ['Authorization: hunter2', 'Authorization: [REDACTED]'],
    ['options { token: \'abc\', retries: 3 }', 'options { token: \'[REDACTED]\', retries: 3 }'],
    ['the key sk-ant-api03-AbCdEfGhIjKlMnOp was refused', 'the key [REDACTED] was refused'],
    [`charge with sk_${'live'}_AbCdEfGhIjKlMnOp`, 'charge with [REDACTED]'],
  ])('redacts %s', (input, expected) => {
    expect(scrubValue(input)).toBe(expected)
  })

  it.each([
    'Invalid token: jwt malformed',
    'Invalid password: must be at least 8 characters',
    'if (token == null) throw',
    'used total_tokens=1200 and "input_tokens": 900',
    'at handler (/app/src/token.ts:12:5)',
    'GET http://localhost:3000/items?page=2 at 12:30:05',
  ])('leaves %s alone', (input) => {
    expect(scrubValue(input)).toBe(input)
  })

  it('redacts plural keys, but not a count of them', () => {
    expect(scrubValue({ passwords: ['a'], apiKeys: { main: 'b' }, tokens: 'abc', total_tokens: 1200, usage: { inputTokens: 3 } }))
      .toEqual({ passwords: '[REDACTED]', apiKeys: '[REDACTED]', tokens: '[REDACTED]', total_tokens: 1200, usage: { inputTokens: 3 } } as never)
  })

  it('stays fast on long text without secrets', () => {
    const text = `${'a'.repeat(200_000)} ${'x:y=z '.repeat(20_000)} "${'q'.repeat(100_000)}`
    const started = performance.now()
    scrubValue(text)
    expect(performance.now() - started).toBeLessThan(1000)
  })
})
