import { describe, expect, it } from 'bun:test'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { applyModelFilters } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-filters'
import { hasRelations } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-relations'
import { parseRowId, parseRowKey, prepareModelFields } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/model-write'
import { searchColumnsFor } from '../../storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction'
import { modelDraftIsNew, modelDraftPut, modelDraftRemove, modelDraftValues, modelRelatedSaveChanges } from '../../storage/framework/defaults/functions/dashboard-model-drafts'
import { modelFormattedValue } from '../../storage/framework/defaults/functions/dashboard-model-format'
import { modelFieldInputValue, modelFieldPayloadValue, modelRecordListLabel } from '../../storage/framework/defaults/functions/dashboard-model-record'

const ROOT = resolve(import.meta.dir, '../..')
const read = (rel: string): string => readFileSync(resolve(ROOT, rel), 'utf8')

describe('Round 4 Phase 2a: Generic model CRUD, relations, filters, Postgres & N+1', () => {
  it('strictly parses positive integer row IDs without parseInt truncation (#13)', () => {
    expect(parseRowId('42')).toBe(42)
    expect(parseRowId(7)).toBe(7)
    expect(parseRowId('123abc')).toBeNull()
    expect(parseRowId('0')).toBeNull()
    expect(parseRowId('-5')).toBeNull()
    expect(parseRowId('00123')).toBeNull()
    expect(parseRowId('999999999999999999999')).toBeNull()
  })

  it('supports string/UUID primary keys and rejects non-numeric integer PKs via parseRowKey (#14)', () => {
    const intModel = { primaryKey: 'id', autoIncrement: true }
    const uuidModel = { primaryKey: 'id', autoIncrement: false }
    expect(parseRowKey(intModel, '42')).toBe(42)
    expect(parseRowKey(intModel, 'not-an-id')).toBeNull()
    expect(parseRowKey(uuidModel, '550e8400-e29b-41d4-a716-446655440000')).toBe('550e8400-e29b-41d4-a716-446655440000')
    expect(parseRowKey(uuidModel, '')).toBeNull()
  })

  it('validates booleans strictly, validates JSON syntax, and preserves NOT NULL empty strings on PATCH (#16)', () => {
    const Model = {
      attributes: {
        active: { fillable: true, validation: { rule: { name: 'boolean', isRequired: true } } },
        meta: { fillable: true, validation: { rule: { name: 'json' } } },
        note: { fillable: true, nullable: false, default: '', validation: { rule: { name: 'string' } } },
        tag: { fillable: true, nullable: true, default: 'default-tag', validation: { rule: { name: 'string' } } },
      },
    }

    const badBool = prepareModelFields(Model, { active: 'maybe' })
    expect(badBool.errors.active).toBeDefined()

    const missingBool = prepareModelFields(Model, { active: '' })
    expect(missingBool.errors.active).toBeDefined()

    const badJson = prepareModelFields(Model, { active: true, meta: '{not-valid-json' })
    expect(badJson.errors.meta).toBeDefined()

    const goodCreate = prepareModelFields(Model, { active: 'false', meta: '{"ok":1}', tag: null })
    expect(goodCreate.errors).toEqual({})
    expect(goodCreate.data.active).toBe(false)
    expect(goodCreate.data.tag).toBeNull()

    const patchNotNull = prepareModelFields(Model, { note: '' }, true)
    expect(patchNotNull.errors).toEqual({})
    expect(patchNotNull.data.note).toBe('')
  })

  it('does not misclassify persisted rows starting with "new-" as new drafts (#17) and keeps leading-zero string keys (#18)', () => {
    const panel = {
      kind: 'many' as const,
      model: 'City',
      slug: 'city',
      title: 'Cities',
      label: 'City',
      foreignKey: 'country_id',
      field: 'countryId',
      total: 2,
      columns: [],
      rows: [{ id: 'new-york', name: 'New York' }, { id: '00123', name: 'Zip' }],
      canCreate: true,
      canUpdate: true,
      canDestroy: true,
      fields: [{ name: 'name', label: 'Name', type: 'text' as const, required: true, defaultValue: '', options: [] }],
      values: { 'new-york': { name: 'New York' }, '00123': { name: 'Zip' } },
    }
    const drafts = {}
    expect(modelDraftIsNew('new-york', panel, drafts)).toBe(false)
    expect(modelDraftValues(panel, drafts, 'new-york')).toEqual({ name: 'New York' })

    const edited = modelDraftPut(drafts, panel, 'new-york', { name: 'NYC' })
    expect(edited.city?.edited['new-york']).toEqual({ name: 'NYC' })
    expect(edited.city?.added).toEqual([])

    const editedZip = modelDraftPut(edited, panel, '00123', { name: 'Zip 2' })
    const removed = modelDraftRemove(editedZip, panel, 'new-york')
    expect(removed.city?.removed).toEqual(['new-york'])

    const changes = modelRelatedSaveChanges([panel], removed)
    expect(changes[0]?.update[0]?.id).toBe('00123')
    expect(changes[0]?.destroy).toEqual(['new-york'])

    expect(modelFieldPayloadValue({ name: 'codeId', label: 'Code', type: 'relation', required: false, defaultValue: null, options: [] }, '00123')).toBe('00123')
    expect(modelFieldPayloadValue({ name: 'teamId', label: 'Team', type: 'relation', required: false, defaultValue: null, options: [] }, '42')).toBe(42)
  })

  it('validates typed exact-match filters and keeps string *_id columns searchable (#20)', () => {
    const fakeQuery = {
      clauses: [] as unknown[],
      where(...args: unknown[]) {
        this.clauses.push(args)
        return this
      },
      whereIn() {
        return this
      },
    }

    const numBad = applyModelFilters(fakeQuery, { amount: 'abc' }, [{ name: 'amount', label: 'Amount', kind: 'number' }])
    expect(numBad.error).toContain('number')

    const dateBad = applyModelFilters(fakeQuery, { due: '2026-02-31' }, [{ name: 'due', label: 'Due', kind: 'date' }])
    expect(dateBad.error).toContain('2026-01-31')

    const stringIdModel = {
      primaryKey: 'id',
      autoIncrement: false,
      attributes: {
        id: { validation: { rule: { name: 'uuid' } } },
        externalId: { validation: { rule: { name: 'string' } } },
        teamId: { validation: { rule: { name: 'number' } } },
      },
    }
    const searchable = searchColumnsFor(['id', 'external_id', 'team_id'], { id: 'abc', external_id: 'ext-1', team_id: '5' }, stringIdModel)
    expect(searchable).toEqual(['id', 'external_id'])
  })

  it('allows relative upload paths in linkTarget (#22), handles pre-1970 ms dates (#24), acronym slugs & duplicate-target relations (#25), and safe URI decoding (#37)', () => {
    expect(modelFormattedValue('/storage/uploads/invoice.pdf', { format: 'link' })).toEqual({
      kind: 'link',
      text: '/storage/uploads/invoice.pdf',
      href: '/storage/uploads/invoice.pdf',
    })
    expect(modelFormattedValue('javascript:alert(1)', { format: 'link' })).toEqual({
      kind: 'text',
      text: 'javascript:alert(1)',
    })

    // Pre-1970 negative millisecond timestamp must not be multiplied by 1000
    const dtField = { name: 'bornAt', label: 'Born At', type: 'datetime' as const, required: false, defaultValue: null, options: [] }
    const formatted = modelFieldInputValue(dtField, -86_400_000)
    expect(String(formatted).startsWith('1969-12-3')).toBe(true)

    const rels = hasRelations({
      hasMany: [
        { model: 'Message', foreignKey: 'sender_id' },
        { model: 'Message', foreignKey: 'recipient_id' },
      ],
    })
    expect(rels.length).toBe(2)
    expect(rels.map(r => r.foreignKey)).toEqual(['sender_id', 'recipient_id'])

    expect(modelRecordListLabel(null, '/models/team/%E0%A4%A')).toBe('Team %E0%A4%A')
  })

  it('wires Postgres asText, ModelOptions empty ids, ModelSaveAction snake_case & relatedPanelMeta, parallel relatedPanels, and frontend fixes (#15, #19, #21, #26, #30, #31)', () => {
    const show = read('storage/framework/defaults/app/Actions/Dashboard/Models/ModelShowAction.ts')
    const exp = read('storage/framework/defaults/app/Actions/Dashboard/Models/ModelExportAction.ts')
    const opts = read('storage/framework/defaults/app/Actions/Dashboard/Models/ModelOptionsAction.ts')
    const save = read('storage/framework/defaults/app/Actions/Dashboard/Models/ModelSaveAction.ts')
    const rowWrites = read('storage/framework/defaults/app/Actions/Dashboard/Models/model-row-writes.ts')
    const related = read('storage/framework/defaults/app/Actions/Dashboard/Models/model-related.ts')
    const nav = read('storage/framework/defaults/views/dashboard/composables/useNavigation.ts')
    const recordsUi = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRecordsDashboard.stx')
    const picker = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRelationPicker.stx')
    const panelsUi = read('storage/framework/defaults/resources/components/Dashboard/Models/ModelRelatedPanels.stx')
    const recordFn = read('storage/framework/defaults/functions/dashboard-model-record.ts')

    expect(show).toContain('parseRowKey(Model, record)')
    expect(show).toContain('CAST(${column} AS TEXT)')
    expect(show).toContain('if (!record)')
    expect(exp).toContain('CAST(${column} AS TEXT)')
    expect(opts).toContain('if (hasIdsParam && ids.length === 0)')
    expect(opts).toContain('/^[1-9]\\d{0,15}$/')
    expect(save).toContain('snakeCaseField(field.name)')
    expect(save).toContain('relatedPanelMeta(')
    expect(rowWrites).toContain('Primary key cannot be changed.')
    expect(related).toContain('Promise.all(relations.map(')
    expect(nav).toContain('decodeURIComponent(raw)')
    expect(recordsUi).toContain('parseDashboardDate(value)')
    expect(recordsUi).toContain('result.done - (result.anonymized ?? 0)')
    expect(picker).toContain('if (mine !== described)')
    expect(panelsUi).toContain('Boolean(current.panel.anonymize)')
    expect(recordFn).toContain('?per_page=1')
    expect(recordFn).not.toContain('?perPage=1')
  })
})
