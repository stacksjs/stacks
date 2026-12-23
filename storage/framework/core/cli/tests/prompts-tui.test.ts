import { afterEach, describe, expect, it } from 'bun:test'
import {
  confirm,
  confirmOrNull,
  form,
  FORM_BACK,
  formatTable,
  mockPrompts,
  multisearch,
  multiselect,
  password,
  pause,
  progress,
  prompts,
  restorePrompts,
  search,
  select,
  suggest,
  table,
  text,
  textarea,
} from '../src/index'
import { green } from '../src/utils'

afterEach(() => {
  restorePrompts()
})

describe('mockPrompts & validation', () => {
  it('re-prompts text when validate returns an error string and succeeds on valid input', async () => {
    mockPrompts(['', 'a', 'valid-name'])
    const attempts: string[] = []

    const answer = await text({
      message: 'Project name?',
      validate: (val) => {
        attempts.push(val)
        if (!val) return 'Name is required'
        if (val.length < 3) return 'Must be at least 3 characters'
        return true
      },
    })

    expect(answer).toBe('valid-name')
    expect(attempts).toEqual(['', 'a', 'valid-name'])
  })

  it('throws cleanly if mocked responses are exhausted during validation retry', async () => {
    mockPrompts(['bad'])

    await expect(
      text({
        message: 'Email?',
        validate: val => val.includes('@') || 'Must be an email',
      }),
    ).rejects.toThrow('Must be an email')
  })

  it('validates password and retries on invalid responses', async () => {
    mockPrompts(['123', 'super-secret-99'])

    const secret = await password({
      message: 'Enter password:',
      validate: val => val.length >= 8 || 'Password must be at least 8 characters',
    })

    expect(secret).toBe('super-secret-99')
  })

  it('supports confirm and confirmOrNull with mocked responses', async () => {
    mockPrompts([true, 'no', null, 'yes'])

    expect(await confirm('Continue?')).toBe(true)
    expect(await confirm({ message: 'Delete?', initial: true })).toBe(false)
    expect(await confirmOrNull('Destructive action?')).toBeNull()
    expect(await confirmOrNull('Confirm again?')).toBe(true)
  })

  it('supports select with value, label, or 1-based index and validation', async () => {
    mockPrompts(['bad-driver', 'postgres', 'SQLite', 1])

    const validated = await select({
      message: 'Database driver?',
      choices: [
        { value: 'sqlite', label: 'SQLite' },
        { value: 'postgres', label: 'PostgreSQL' },
        { value: 'bad-driver', label: 'Legacy' },
      ],
      validate: val => val !== 'bad-driver' || 'Legacy driver is deprecated',
    })
    expect(validated).toBe('postgres')

    const byLabel = await select({
      message: 'Pick again',
      choices: [
        { value: 'sqlite', label: 'SQLite' },
        { value: 'mysql', label: 'MySQL' },
      ],
    })
    expect(byLabel).toBe('sqlite')

    const byIndex = await select({
      message: 'Pick by index',
      options: { first: 'First', second: 'Second' },
    })
    expect(byIndex).toBe('first')
  })

  it('supports multiselect with required and validate', async () => {
    mockPrompts([[], ['a'], ['a', 'b']])

    const result = await multiselect({
      message: 'Select features',
      choices: [
        { value: 'a', label: 'Auth' },
        { value: 'b', label: 'Billing' },
        { value: 'c', label: 'CMS' },
      ],
      required: 'Pick at least one',
      validate: vals => vals.length >= 2 || 'Pick at least two',
    })

    expect(result).toEqual(['a', 'b'])
  })
})

describe('new Laravel Prompts widgets', () => {
  it('supports search with async options provider and validation', async () => {
    const models = [
      { value: 'User', label: 'User Model' },
      { value: 'Order', label: 'Order Model' },
      { value: 'Post', label: 'Post Model' },
    ]
    mockPrompts(['Order', 'User'])

    const picked = await search({
      message: 'Find model',
      placeholder: 'Search models...',
      options: async (query) => {
        const q = query.toLowerCase()
        return models.filter(m => m.label.toLowerCase().includes(q) || m.value.toLowerCase().includes(q))
      },
      validate: val => val !== 'Order' || 'Order is locked',
    })

    expect(picked).toBe('User')
  })

  it('supports multisearch with required and validation', async () => {
    mockPrompts([[], ['ts', 'bun']])

    const tags = await multisearch({
      message: 'Select tags',
      options: query => [
        { value: 'ts', label: 'TypeScript' },
        { value: 'bun', label: 'Bun' },
        { value: 'sql', label: 'SQLite' },
      ].filter(c => c.label.toLowerCase().includes(query.toLowerCase())),
      required: true,
    })

    expect(tags).toEqual(['ts', 'bun'])
  })

  it('supports suggest with static and dynamic options plus validation', async () => {
    mockPrompts(['x', 'postgres'])

    const value = await suggest({
      message: 'Driver',
      options: ['sqlite', 'postgres', 'mysql'],
      placeholder: 'sqlite',
      validate: val => val.length > 2 || 'Too short',
    })

    expect(value).toBe('postgres')
  })

  it('supports textarea with multi-line values and validation', async () => {
    mockPrompts(['short', 'line 1\nline 2\nline 3'])

    const bio = await textarea({
      message: 'Description',
      rows: 4,
      validate: val => val.includes('\n') || 'Provide at least two lines',
    })

    expect(bio).toBe('line 1\nline 2\nline 3')
  })

  it('supports pause without hanging in mocked or non-interactive mode', async () => {
    mockPrompts([''])
    await expect(pause('Press ENTER to continue...')).resolves.toBeUndefined()
    restorePrompts()
    const prevCI = process.env.CI
    process.env.CI = '1'
    try {
      await expect(pause()).resolves.toBeUndefined()
    }
    finally {
      if (prevCI === undefined)
        delete process.env.CI
      else
        process.env.CI = prevCI
    }
  })
})

describe('table, formatTable, and progress', () => {
  it('formatTable renders Unicode and ASCII bordered tables with ANSI stripping', () => {
    const unicode = formatTable(
      ['Name', 'Status'],
      [
        ['Database', green('ok')],
        ['Cache', 'warning'],
      ],
    )
    expect(unicode).toContain('┌')
    expect(formatTable(['Name', 'Role'], [['Ada', 'admin'], ['Grace', '']], { border: 'compact' })).toBe('Name  Role\nAda  admin\nGrace')
    expect(unicode).toContain('│ Name')
    expect(unicode).toContain('Database')
    expect(unicode).toContain('└')

    const ascii = formatTable(['Col A', 'Col B'], [['1', '2']], { border: 'ascii', align: ['left', 'right'] })
    expect(ascii).toContain('+-------+-------+')
    expect(ascii).toContain('| Col A | Col B |')
    expect(ascii).toContain('| 1     |     2 |')
  })

  it('table(headers, rows, options) returns formatted table without printing when print:false', () => {
    const rendered = table(['Key', 'Value'], [['Env', 'production']], { print: false, border: 'ascii' })
    expect(rendered).toContain('| Env | production |')
  })

  it('progress supports Laravel Prompts { label, steps, render } API', () => {
    const snapshots: string[] = []
    const bar = progress({
      label: 'Migrating',
      steps: 4,
      render: (state) => {
        const line = `${state.label}: ${state.current}/${state.total} (${state.percentage}%)`
        snapshots.push(line)
        return line
      },
    })

    bar.start()
    expect(bar.value).toBe(0)
    expect(bar.total).toBe(4)

    bar.advance()
    expect(bar.value).toBe(1)

    bar.label('Seeding')
    expect(bar.currentLabel).toBe('Seeding')

    bar.advance(2)
    expect(bar.value).toBe(3)

    bar.finish()
    expect(bar.value).toBe(4)
    expect(snapshots[0]).toBe('Migrating: 0/4 (0%)')
    expect(snapshots.at(-1)).toBe('Seeding: 4/4 (100%)')
  })
})

describe('form() multi-step fluent prompt builder', () => {
  it('collects keyed responses across steps and skips false conditionals', async () => {
    mockPrompts(['MyApp', 'secret123', false, 'sqlite', ['auth', 'cache']])

    const result = await form()
      .text({ message: 'App name' }, 'name')
      .password({ message: 'Admin password' }, 'password')
      .confirm({ message: 'Use custom host?' }, 'useCustomHost')
      .text({ message: 'Custom host' }, 'host', { when: r => r.useCustomHost === true })
      .select({
        message: 'DB',
        choices: [
          { value: 'sqlite', label: 'SQLite' },
          { value: 'postgres', label: 'Postgres' },
        ],
      }, 'database')
      .multiselect({
        message: 'Features',
        choices: [
          { value: 'auth', label: 'Auth' },
          { value: 'cache', label: 'Cache' },
        ],
      }, 'features')
      .add(r => `${r.name}:${r.database}`, 'summary')
      .submit()

    expect(result).toEqual({
      name: 'MyApp',
      password: 'secret123',
      useCustomHost: false,
      database: 'sqlite',
      features: ['auth', 'cache'],
      summary: 'MyApp:sqlite',
    })
    expect('host' in result).toBe(false)
  })

  it('supports step rollback via control.back() and re-evaluates conditionals', async () => {
    mockPrompts(['FirstAttempt', 'SecondAttempt'])
    let confirmVisits = 0

    const result = await form()
      .text({ message: 'Name' }, 'name')
      .add(async (responses, { back }) => {
        confirmVisits += 1
        if (confirmVisits === 1)
          return back()
        return `confirmed:${responses.name}`
      }, 'confirmation')
      .submit()

    expect(confirmVisits).toBe(2)
    expect(result).toEqual({
      name: 'SecondAttempt',
      confirmation: 'confirmed:SecondAttempt',
    })
  })

  it('supports FORM_BACK sentinel return directly', async () => {
    mockPrompts(['v1', 'v2'])
    let revertedOnce = false

    const result = await form()
      .text({ message: 'Tag' }, 'tag')
      .add((r) => {
        if (!revertedOnce) {
          revertedOnce = true
          return FORM_BACK
        }
        return r.tag.toUpperCase()
      }, 'upper')
      .submit()

    expect(result).toEqual({ tag: 'v2', upper: 'V2' })
  })

  it('exposes all new helpers on the prompts namespace object', () => {
    expect(typeof prompts.search).toBe('function')
    expect(typeof prompts.multisearch).toBe('function')
    expect(typeof prompts.suggest).toBe('function')
    expect(typeof prompts.textarea).toBe('function')
    expect(typeof prompts.progress).toBe('function')
    expect(typeof prompts.table).toBe('function')
    expect(typeof prompts.formatTable).toBe('function')
    expect(typeof prompts.pause).toBe('function')
    expect(typeof prompts.form).toBe('function')
    expect(typeof prompts.mockPrompts).toBe('function')
    expect(typeof prompts.restorePrompts).toBe('function')
  })
})
