---
title: Test Command
description: "The buddy test command runs your test suite, including unit tests, feature tests, and type checking, powered by Bun's built-in test runner."
---
# Test Command

The `buddy test` command runs your test suite, including unit tests, feature tests, and type checking, powered by Bun's built-in test runner.

## Basic Usage

```bash
# Run all tests
buddy test

# Run specific test type
buddy test:unit
buddy test:feature
```

## Command Syntax

```bash
buddy test [...paths] [options]
buddy test:unit [options]
buddy test:feature [options]
buddy test:ui [options]
buddy test:types [options]
buddy test:page-audit --url <urls> [options]
```

### Options

| Option | Description |
|--------|-------------|
| `-f, --feature` | Run feature tests |
| `-u, --unit` | Run unit tests |
| `--coverage` | Collect code coverage report |
| `-p, --project [project]` | Target a specific project |
| `--verbose` | Enable verbose output |

## Available Test Commands

### All Tests

Run the complete test suite:

```bash
buddy test
```

### Unit Tests

Run only unit tests:

```bash
buddy test:unit
```

### Feature Tests

Run only feature/integration tests:

```bash
buddy test:feature
```

### UI Tests

Run the component and DOM test suites:

```bash
buddy test:ui
```

### Type Checking

Run TypeScript type checking:

```bash
buddy test:types
# or
buddy typecheck
```

### Page Audit

Load pages in headless Chrome, one after another, and report for each the API
requests it made more than once, the same-origin requests that failed, and the
console errors it raised:

```bash
buddy test:page-audit --url /,/dashboard,/pricing --base http://localhost:3000
buddy test:page-audit --url http://localhost:3000/m --mobile --json > page-audit.json
```

| Option | Description |
|--------|-------------|
| `--url <urls>` | Pages to audit, comma-separated; paths resolve against `--base` |
| `--base [base]` | Origin for paths (default `http://localhost:3000`) |
| `--quiet-ms [ms]` | How long the network must stay quiet before a page counts as loaded (default 1000) |
| `--timeout [ms]` | Give up waiting for a page to settle after this long (default 15000) |
| `--mobile` | Audit at a 390px phone viewport |
| `--json` | Print the reports as JSON |
| `--lighthouse` | Run standard Lighthouse audits and save reports |
| `--device` | Select mobile, desktop or both Lighthouse profiles |
| `--basic-auth` | Read `STACKS_AUDIT_USERNAME` and `STACKS_AUDIT_PASSWORD` for the origin in `--base` |

It exits 1 when any page has a duplicate, a failure or an error, or never
settles. An API request is a same-origin path under `/api/` (event streams
excluded). Duplicates are counted per page load, so a page that sends you on
(`/today` to `/home`) may ask for the same thing once in each; the line shows
where it landed (`/today -> /home: ...`). It drives the installed Chrome or Chromium, or `CHROME_PATH`; on
macOS it runs a private clone the Chrome updater leaves alone (see
[Browser testing](/packages/testing#browser-testing)). To sign in first or audit
from a test, call `auditPage()` from `@stacksjs/testing/browser`.

For a Basic-auth protected preview, set the two credential variables in your
shell or CI secret store and pass `--basic-auth`. Use an HTTPS or loopback
origin in `--base`. Buddy answers the selected origin's browser challenge and
reuses that isolated Chrome session for Lighthouse. The saved summary includes
category scores and the timing of each scored performance metric.
For a performance miss, the terminal line names the metric that cost the
most points under Lighthouse's weights. The summary retains that metric and
its measured value. It also records the observed Largest Contentful Paint trace
timings for the first byte, resource discovery, download and render when
available. When LCP costs the most points, Buddy prints the slowest trace phase
alongside the scored metric.
When Chrome cannot collect a profile, Buddy records the error, continues
through the remaining profiles and exits with failure.

## Examples

### Run All Tests

```bash
buddy test
```

Output:

```
buddy test

Running tests...

 PASS  tests/unit/utils.test.ts
 PASS  tests/unit/helpers.test.ts
 PASS  tests/feature/auth.test.ts

Tests: 3 passed, 3 total
Time:  2.34s

Finished running tests

Completed in 2.45s
```

### Run Unit Tests Only

```bash
buddy test:unit
```

### Run Feature Tests Only

```bash
buddy test:feature
```

### Run Both Specific Types

```bash
buddy test --unit --feature
```

### Type Check

```bash
buddy test:types
```

Output:

```
buddy test:types

Running typecheck...

No type errors found

Finished running typecheck

Completed in 4.56s
```

## Test File Structure

Stacks follows a conventional test structure:

```
tests/
├── unit/
│   ├── utils.test.ts
│   ├── helpers.test.ts
│   └── components/
│       └── Button.test.ts
├── feature/
│   ├── auth.test.ts
│   ├── api.test.ts
│   └── user-flow.test.ts
└── setup.ts
```

## Writing Tests

### Unit Test Example

```typescript
// tests/unit/utils.test.ts
import { describe, expect, it } from 'bun:test'
import { formatCurrency } from '@/utils'

describe('formatCurrency', () => {
  it('formats USD correctly', () => {
    expect(formatCurrency(1234.56, 'USD')).toBe('$1,234.56')
  })

  it('handles zero', () => {
    expect(formatCurrency(0, 'USD')).toBe('$0.00')
  })

  it('handles negative numbers', () => {
    expect(formatCurrency(-100, 'USD')).toBe('-$100.00')
  })
})
```

### Feature Test Example

```typescript
// tests/feature/auth.test.ts
import { describe, expect, it } from 'bun:test'
import { featureTest } from '@stacksjs/testing'

describe('Authentication', () => {
  const client = featureTest()

  it('can login with valid credentials', async () => {
    const response = await client.post('/api/auth/login', {
      email: 'user@example.com',
      password: 'password',
    })

    expect(response.status).toBe(200)
    expect(await response.json()).toHaveProperty('token')
  })

  it('rejects invalid credentials', async () => {
    const response = await client.post('/api/auth/login', {
      email: 'user@example.com',
      password: 'wrong',
    })

    expect(response.status).toBe(401)
  })
})
```

### Component Test Example

```typescript
// tests/unit/components/Button.test.ts
import { describe, expect, it } from 'bun:test'
import { mount } from '@stacksjs/stx/testing'

describe('Button Component', () => {
  it('renders correctly', async () => {
    const wrapper = await mount('<button>{{ label }}</button>', {
      props: { label: 'Click me' },
    })

    expect(wrapper.text()).toContain('Click me')
  })

  it('triggers click event', async () => {
    const wrapper = await mount('<button type="button">Submit</button>')
    await wrapper.trigger('click')

    expect(wrapper.html()).toContain('Submit')
  })
})
```

## Test Configuration

Tests are configured in `bunfig.toml`, not a `config/` file:

```toml
[test]
# The env layer decrypts .env the same way it does in production, so the suite
# exercises the real boot path instead of a test-only shortcut.
preload = [
  "./storage/framework/core/env/plugin.ts",
  "./tests/setup.ts",
]
coverage = false
```

`tests/setup.ts` is where you put anything every test needs - database
bootstrapping, global fixtures, cleanup hooks. Everything else (timeouts,
coverage thresholds, reporters) is a Bun test option; see `bun test --help`.

## Test Setup

Create a setup file for global test configuration:

```typescript
// tests/setup.ts
import { beforeAll, beforeEach } from 'bun:test'
import { refreshDatabase, setupDatabase } from '@stacksjs/testing/database'

// Creates the test database (MySQL) or migrates it (PostgreSQL), once.
beforeAll(async () => {
  await setupDatabase()
})

// Truncates every table, so each test starts from a known empty state.
beforeEach(async () => {
  await refreshDatabase()
})
```

There is no teardown counterpart: the test database is left in place for the
next run, which is what makes `setupDatabase()` cheap after the first call. For
a suite that would rather roll each test back than truncate between them, use
`useTransaction()` instead of `refreshDatabase()` - see
[Database Testing](/testing/database).

## CI/CD Integration

### GitHub Actions

```yaml
# .github/workflows/test.yml
name: Tests

on: [push, pull_request]

jobs:
  test:
    runs-on: ubuntu-latest
    steps:

      - uses: actions/checkout@v4
      - uses: oven-sh/setup-bun@v2

      - name: Install dependencies
        run: bun install --frozen-lockfile

      - name: Run tests
        run: ./buddy test

      - name: Type check
        run: ./buddy test:types
```

## Troubleshooting

### Tests Not Found

```
Error: No tests found
```

**Solutions**:

1. Ensure test files match pattern: `*.test.ts` or `*.spec.ts`
2. Check test directory structure
3. Verify file paths in configuration

### Test Timeout

```
Error: Test timed out
```

**Solutions**:

1. Increase timeout in test or configuration
2. Check for hanging promises
3. Ensure async operations complete

```typescript
it('long running test', async () => {
  // Set timeout for this test
}, 30000)
```

### Type Errors

```
Error: TypeScript errors found
```

**Solution**: Fix type errors or update types:

```bash
# See detailed errors
buddy test:types --verbose

# Generate missing types
buddy generate:types
```

### Database Issues

```
Error: Database connection failed
```

**Solutions**:

1. Ensure test database is configured
2. Run migrations: `APP_ENV=testing buddy migrate`
3. Check database credentials

## Best Practices

### Test Naming

Use descriptive test names:

```typescript
// Good
it('returns error when email is invalid', () => {})

// Bad
it('test email', () => {})
```

### Test Isolation

Each test should be independent:

```typescript
beforeEach(() => {
  // Reset state before each test
})
```

### Mock External Services

```typescript
import { mock } from 'bun:test'

const mockFetch = mock(async () => ({
  ok: true,
  json: async () => ({ data: 'mocked' }),
}))

global.fetch = mockFetch
```

### Test Organization

Group related tests:

```typescript
describe('User Service', () => {
  describe('create', () => {
    it('creates user with valid data', () => {})
    it('validates required fields', () => {})
  })

  describe('update', () => {
    it('updates user data', () => {})
    it('rejects unauthorized updates', () => {})
  })
})
```

## Related Commands

- [buddy lint](/guide/buddy/lint) - Lint code
- [buddy build](/guide/buddy/build) - Build project
- [buddy dev](/guide/buddy/dev) - Development server
