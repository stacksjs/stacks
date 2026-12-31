export interface ErrorSolutionLink {
  label: string
  url: string
}

export interface ErrorSolution {
  title: string
  description: string
  links?: readonly ErrorSolutionLink[]
  command?: string
}

export type ErrorSolutionMatcher = (error: Error) => ErrorSolution | readonly ErrorSolution[] | null | undefined

export type ErrorSolutionDisposer = () => void

const customSolutionMatchers: ErrorSolutionMatcher[] = []

const BUILTIN_SOLUTION_MATCHERS: readonly ErrorSolutionMatcher[] = [
  // Missing or invalid APP_KEY
  (error) => {
    const text = `${error.name} ${error.message}`
    if (!/\bAPP_KEY\b/i.test(text))
      return null

    return {
      title: 'Generate an application encryption key',
      description: 'Your APP_KEY environment variable is missing, empty, or too short. Generate a fresh key so encryption, sessions, and signed URLs work properly.',
      command: './buddy key:generate',
      links: [
        { label: 'Security & Encryption Docs', url: 'https://stacksjs.com/docs/security' },
      ],
    }
  },

  // Missing SQLite / Postgres / MySQL table (migrations not run)
  (error) => {
    const text = `${error.name} ${error.message}`
    const match = text.match(/no such table:\s*([\w.-]+)/i)
      ?? text.match(/relation\s+"([^"]+)"\s+does not exist/i)
      ?? text.match(/Table\s+'([^']+)'\s+doesn't exist/i)
    if (!match)
      return null

    const tableName = match[1]
    return {
      title: tableName
        ? `Table "${tableName}" does not exist — run database migrations`
        : 'Database table missing — run migrations',
      description: 'The database schema is missing a required table. Run pending migrations to sync your database with your Stacks models.',
      command: './buddy migrate',
      links: [
        { label: 'Database Migrations Docs', url: 'https://stacksjs.com/docs/migrations' },
      ],
    }
  },

  // Port already in use (EADDRINUSE)
  (error) => {
    const code = (error as Error & { code?: unknown }).code
    const text = `${code ?? ''} ${error.message}`
    if (!/EADDRINUSE|address already in use|port.*already in use/i.test(text))
      return null

    const portMatch = text.match(/:(\d{2,5})\b/) ?? text.match(/port\s+(\d{2,5})\b/i)
    const port = portMatch?.[1] ?? '3000'
    return {
      title: `Port ${port} is already in use`,
      description: `Another process is currently listening on port ${port}. Stop the conflicting process or start Stacks on a different port by setting PORT in your .env file.`,
      command: `lsof -i :${port}`,
      links: [
        { label: 'Development Server Docs', url: 'https://stacksjs.com/docs/server' },
      ],
    }
  },

  // Missing .env file
  (error) => {
    const text = `${error.name} ${error.message}`
    if (!/\.env\b/i.test(text))
      return null
    if (!/ENOENT|no such file|not found|missing|cannot find/i.test(text))
      return null

    return {
      title: 'Missing .env configuration file',
      description: 'No .env file was found in the project root. Copy the example environment file and generate an application key.',
      command: 'cp .env.example .env && ./buddy key:generate',
      links: [
        { label: 'Environment Configuration Docs', url: 'https://stacksjs.com/docs/env' },
      ],
    }
  },
]

/**
 * Register a custom error solution matcher for the Ignition dev error page.
 * Returns a disposer function that removes the matcher.
 */
export function registerErrorSolution(matcher: ErrorSolutionMatcher): ErrorSolutionDisposer {
  customSolutionMatchers.push(matcher)
  return () => {
    const idx = customSolutionMatchers.indexOf(matcher)
    if (idx !== -1)
      customSolutionMatchers.splice(idx, 1)
  }
}

/**
 * Remove all user-registered custom solution matchers (primarily for tests).
 */
export function clearCustomErrorSolutions(): void {
  customSolutionMatchers.length = 0
}

/**
 * Resolve all matching solutions for an error (custom matchers first, then built-ins).
 */
export function resolveErrorSolutions(error: Error): ErrorSolution[] {
  const solutions: ErrorSolution[] = []
  const seenTitles = new Set<string>()

  const append = (result: ErrorSolution | readonly ErrorSolution[] | null | undefined) => {
    if (!result) return

    const list: readonly ErrorSolution[] = Array.isArray(result) ? result : [result]

    for (const item of list) {
      if (item && item.title && !seenTitles.has(item.title)) {
        seenTitles.add(item.title)
        solutions.push(item)
      }
    }
  }

  for (const matcher of customSolutionMatchers) {
    try {
      append(matcher(error))
    }
    catch {
      // A broken solution matcher must never break error rendering.
    }
  }

  for (const matcher of BUILTIN_SOLUTION_MATCHERS) {
    try {
      append(matcher(error))
    }
    catch {
      // Built-in matchers are isolated too.
    }
  }

  return solutions
}
