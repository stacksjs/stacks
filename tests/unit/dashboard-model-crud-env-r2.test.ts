import { describe, expect, it } from 'bun:test'
import { dashboardSource } from './dashboard-source'
import { join } from 'node:path'
import {
  countEnvironmentVariables,
  formatEnvironmentContent,
  hasEnvironmentVariable,
  parseEnvironmentEntries,
  serializeEnvironmentValue,
} from '../../storage/framework/defaults/resources/functions/dashboard/environment-value'
import {
  modelFieldPayloadValue,
  modelRecordBackHref,
  modelRecordListLabel,
} from '../../storage/framework/defaults/functions/dashboard-model-record'
import { modelListAddress } from '../../storage/framework/defaults/functions/dashboard-model-filters'
import {
  hasUnsavedProjectConfig,
  setUnsavedSettingsPane,
} from '../../storage/framework/defaults/views/dashboard/composables/useProjectConfigEditor'

const ROOT = join(import.meta.dir, '../..')

function readDefault(relPath: string): string {
  return dashboardSource(join(ROOT, 'storage/framework/defaults', relPath), 'utf8')
}

describe('Phase 5a: .env multiline parser & formatter', () => {
  it('parses multiline quoted values, export prefixes, and ignores comments', () => {
    const env = [
      '# Database config',
      'APP_NAME="My App"',
      'export JWT_PRIVATE_KEY="-----BEGIN KEY-----',
      'LINE_WITH=EQUALS',
      '-----END KEY-----"',
      '',
      'PORT=3000',
    ].join('\n')

    const entries = parseEnvironmentEntries(env)
    expect(entries.map(entry => entry.key)).toEqual(['APP_NAME', 'JWT_PRIVATE_KEY', 'PORT'])
    expect(countEnvironmentVariables(env)).toBe(3)
    expect(hasEnvironmentVariable(env, 'JWT_PRIVATE_KEY')).toBe(true)
    expect(hasEnvironmentVariable(env, 'LINE_WITH')).toBe(false)
    expect(hasEnvironmentVariable(env, 'PORT')).toBe(true)
  })

  it('preserves multiline quoted values verbatim during formatting and escapes CR in serializer', () => {
    const env = [
      '  APP_NAME =  Stacks  ',
      '',
      '',
      '',
      'PEM_KEY="-----BEGIN-----',
      '  keep = indentation  ',
      '-----END-----"',
    ].join('\n')

    const formatted = formatEnvironmentContent(env)
    expect(formatted).toContain('APP_NAME=Stacks')
    expect(formatted).toContain('PEM_KEY="-----BEGIN-----\n  keep = indentation  \n-----END-----"')
    expect(formatted).not.toContain('\n\n\n')
    expect(formatted.endsWith('\n')).toBe(true)

    expect(serializeEnvironmentValue('line1\r\nline2')).toBe('"line1\\r\\nline2"')
  })

  it('tracks dirty non-config settings panes in hasUnsavedProjectConfig()', () => {
    setUnsavedSettingsPane('test-env-pane', false)
    expect(hasUnsavedProjectConfig()).toBe(false)
    setUnsavedSettingsPane('test-env-pane', true)
    expect(hasUnsavedProjectConfig()).toBe(true)
    setUnsavedSettingsPane('test-env-pane', false)
    expect(hasUnsavedProjectConfig()).toBe(false)
  })
})

describe('Phase 5a: Model record helpers', () => {
  it('coerces numeric field values to finite numbers and empties to null', () => {
    const field = { name: 'price', label: 'Price', type: 'number' as const, required: false }
    expect(modelFieldPayloadValue(field, '19.95')).toBe(19.95)
    expect(modelFieldPayloadValue(field, '0')).toBe(0)
    expect(modelFieldPayloadValue(field, '-4.5')).toBe(-4.5)
    expect(modelFieldPayloadValue(field, '   ')).toBeNull()
    expect(modelFieldPayloadValue(field, '')).toBeNull()
  })

  it('preserves safe query strings in modelRecordBackHref and blocks open redirects', () => {
    expect(modelRecordBackHref('users', '/models/users?q=alice&page=2&sort=name&dir=asc'))
      .toBe('/models/users?q=alice&page=2&sort=name&dir=asc')
    expect(modelRecordBackHref('users', '//evil.example/phish')).toBe('/models/users')
    expect(modelRecordBackHref('users', 'https://evil.example/users')).toBe('/models/users')
    expect(modelRecordBackHref('users', '/models/users?a=1\r\nInjected: true')).toBe('/models/users')
    expect(modelRecordBackHref('users', '/models/users?a=1#frag')).toBe('/models/users')
  })

  it('formats non-numeric/UUID IDs and strips queries in modelRecordListLabel', () => {
    expect(modelRecordListLabel(null, '/models/teams/usr_9f8a7b?from=%2Fdata%2Fteams')).toBe('Teams usr_9f8a7b')
    expect(modelRecordListLabel(null, '/data/users?q=ava&page=2')).toBe('Users')
    expect(modelRecordListLabel({ tableName: 'orders' }, '/models/orders/create')).toBe('Orders')
  })

  it('includes page, sort, and dir in modelListAddress when provided', () => {
    expect(modelListAddress('/models/users', 'ava', {}, { page: 2, sort: 'email', dir: 'asc' }))
      .toBe('/models/users?q=ava&page=2&sort=email&dir=asc')
    expect(modelListAddress('/models/users', '', {}, { page: 1 })).toBe('/models/users')
  })
})

describe('Phase 5a: Model CRUD and Environment UI contracts', () => {
  it('EnvironmentDashboard avoids Cmd+N hijack, uses multiline helpers, and exposes backup copy', () => {
    const src = readDefault('resources/components/Dashboard/Environment/EnvironmentDashboard.stx')
    expect(src).toContain('countEnvironmentVariables')
    expect(src).toContain('formatEnvironmentContent')
    expect(src).toContain('hasEnvironmentVariable')
    expect(src).toContain('setUnsavedSettingsPane')
    expect(src).toContain('Alt + Shift + N')
    expect(src).not.toContain('Cmd/Ctrl + N')
    expect(src).toContain('<CopyButton :value="backupContent()"')
    expect(src).toContain('autofocus required')
  })

  it('ModelFieldInputs propagates field.disabled to all inputs and supports decimal number step', () => {
    const src = readDefault('resources/components/Dashboard/Models/ModelFieldInputs.stx')
    const disabledBindings = src.match(/:disabled="disabled\(\) \|\| field\.disabled === true"/g) ?? []
    expect(disabledBindings.length).toBe(7)
    expect(src).toContain(':step="field.type === \'number\' ? \'any\' : \'\'"')
  })

  it('ModelActionForm forwards slug and ModelRecordActions respects primaryKey', () => {
    const actionForm = readDefault('resources/components/Dashboard/Models/ModelActionForm.stx')
    expect(actionForm).toContain("useReactiveProp('slug', '')")
    expect(actionForm).toContain(':slug="slug()"')

    const recordActions = readDefault('resources/components/Dashboard/Models/ModelRecordActions.stx')
    expect(recordActions).toContain("useReactiveProp('primaryKey', 'id')")
    expect(recordActions).toContain('recordId()')
    expect(recordActions).toContain('motion-safe:animate-spin')
  })

  it('ModelRecordCreate and ModelRecordEdit have dirty guards, try/finally, and un-kept row protection', () => {
    const createSrc = readDefault('resources/components/Dashboard/Models/ModelRecordCreate.stx')
    expect(createSrc).toContain("useEventListener('beforeunload'")
    expect(createSrc).toContain('confirmingLeave')
    expect(createSrc).toContain('<ConfirmDialog')

    const editSrc = readDefault('resources/components/Dashboard/Models/ModelRecordEdit.stx')
    expect(editSrc).toContain("useEventListener('beforeunload'")
    expect(editSrc).toContain('confirmingLeave')
    expect(editSrc).toContain('un-kept related row open')
    expect(editSrc).toContain('editablePanels().length > 0')
    expect(editSrc).toContain('relatedError')
    expect(editSrc).toContain('finally {\n    saving.set(false)\n  }')
  })

  it('ModelRecordDetail, ModelRelatedPanels, and ModelRecordsDashboard harden async lifecycles and UX', () => {
    const detailSrc = readDefault('resources/components/Dashboard/Models/ModelRecordDetail.stx')
    expect(detailSrc).toContain(':slug="slug()"')
    expect(detailSrc).toContain('<CopyButton :value="detail.value"')
    expect(detailSrc).toContain('markImageFailed')
    expect(detailSrc).toContain('relatedError')
    expect(detailSrc).toContain("finally {\n    running.set('')\n  }")

    const panelsSrc = readDefault('resources/components/Dashboard/Models/ModelRelatedPanels.stx')
    expect(panelsSrc).toContain('from() || undefined')
    expect(panelsSrc).toContain('finally {\n    saving.set(false)\n  }')

    const listSrc = readDefault('resources/components/Dashboard/Models/ModelRecordsDashboard.stx')
    expect(listSrc).toContain('const seq = ++loadSeq')
    expect(listSrc).toContain('input.indeterminate = someSelected()')
    expect(listSrc).toContain(':primaryKey="primaryKey()"')
    expect(listSrc).toContain(':slug="slug()"')
    expect(listSrc).toContain('Clear filters')
    expect(listSrc).toContain('finally {\n    runningAction.set(null)\n  }')
    expect(listSrc).toContain('finally {\n    bulkProgress.set(null)\n  }')
  })
})
