import type { Model, ModelElement, RelationConfig } from '@stacksjs/types'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractDate,
  extractFields,
  fetchOtherModelRelations,
  formatDate,
  getFillableAttributes,
  getGuardedAttributes,
  getHiddenAttributes,
  getModelName,
  getPivotTableName,
  getPivotTables,
  getRelationCount,
  getRelationType,
  getTableName,
  hasRelations,
  mapEntity,
  toTimestamp,
} from '../src/index'

describe('model-meta deep edge cases', () => {
  it('derives model names, table names, and sorted pivot table names deterministically', () => {
    expect(getModelName({ name: 'BlogPost' } as Model, '/app/Models/Ignored.ts')).toBe('BlogPost')
    expect(getModelName({} as Model, '/app/Models/OrderItem.ts')).toBe('OrderItem')
    expect(getTableName({ name: 'User', table: 'custom_users' } as Model, '/app/Models/User.ts')).toBe('custom_users')
    expect(getTableName({ name: 'OrderItem' } as Model, '/app/Models/OrderItem.ts')).toBe('order_items')
    expect(getPivotTableName('tags', 'posts')).toBe('posts_tags')
    expect(getPivotTableName('posts', 'tags')).toBe('posts_tags')
    expect(hasRelations({ hasMany: ['Post'] }, 'hasMany')).toBe(true)
    expect(hasRelations({ hasMany: ['Post'] }, 'belongsTo')).toBe(false)
  })

  it('classifies relation types and counts including through and morph precedence', () => {
    expect(getRelationType('hasOneThrough')).toBe('throughType')
    expect(getRelationType('hasManyThrough')).toBe('throughType')
    expect(getRelationType('belongsTo')).toBe('belongsType')
    expect(getRelationType('belongsToMany')).toBe('belongsType')
    expect(getRelationType('hasOne')).toBe('hasType')
    expect(getRelationType('hasMany')).toBe('hasType')
    expect(getRelationType('morphOne')).toBe('morphType')
    expect(getRelationType('morphToMany')).toBe('morphType')
    expect(getRelationType('unknown')).toBe('')

    expect(getRelationCount('hasOne')).toBe('one')
    expect(getRelationCount('hasMany')).toBe('many')
    expect(getRelationCount('belongsToMany')).toBe('many')
    expect(getRelationCount('belongsTo')).toBe('')
  })

  it('computes hidden, guarded, and fillable attributes without leaking disabled traits', () => {
    expect(getHiddenAttributes(undefined)).toEqual([])
    expect(getGuardedAttributes({} as Model)).toEqual([])
    expect(getFillableAttributes({} as Model, [])).toEqual([])

    const attrs = {
      firstName: { fillable: true, hidden: false, guarded: false },
      passwordHash: { fillable: false, hidden: true, guarded: true },
      internalNotes: { guarded: true },
    } as unknown as Model['attributes']

    expect(getHiddenAttributes(attrs)).toEqual(['passwordHash'])
    expect(getGuardedAttributes({ attributes: attrs } as Model)).toEqual(['password_hash', 'internal_notes'])

    // Regression: billable: false (or non-boolean truthy object) must NOT add stripe_id
    const nonBillable = getFillableAttributes(
      { attributes: attrs, traits: { billable: false, useUuid: false } } as unknown as Model,
      [],
    )
    expect(nonBillable).toEqual(['first_name'])

    const objectBillable = getFillableAttributes(
      { attributes: attrs, traits: { billable: { enabled: false } } } as unknown as Model,
      [],
    )
    expect(objectBillable).toEqual(['first_name'])

    const fullTraits = getFillableAttributes(
      {
        attributes: attrs,
        traits: { billable: true, useUuid: true, useAuth: { usePasskey: true } },
      } as unknown as Model,
      [{ foreignKey: 'team_id' } as RelationConfig, { foreignKey: '' } as RelationConfig],
    )
    expect(fullTraits).toEqual(['first_name', 'stripe_id', 'uuid', 'two_factor_secret', 'public_key', 'team_id'])
  })

  it('extractFields handles missing files and attributes without validation rules cleanly', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'stacks-model-meta-'))
    try {
      const modelFile = join(dir, 'Sample.ts')
      writeFileSync(modelFile, [
        'export default {',
        '  attributes: {',
        '    title: {',
        '      validation: {',
        '        rule: schema.string().min(1),',
        '      },',
        '    },',
        '    count: {',
        '      validation: {',
        '        rule: schema.integer(),',
        '      },',
        '    },',
        '  },',
        '}',
      ].join('\n'))
      const model = {
        name: 'Sample',
        attributes: {
          title: { fillable: true, unique: true, default: 'Untitled', validation: { rule: { isRequired: true } } },
          count: { hidden: true, default: 0 },
          active: { default: false },
          empty: undefined,
        },
      } as unknown as Model

      const fields = await extractFields(model, modelFile)
      expect(fields).toHaveLength(4)
      expect(fields[0]?.field).toBe('title')
      expect(fields[0]?.default).toBe('Untitled')
      expect(fields[0]?.required).toBe(true)
      expect(fields[0]?.unique).toBe(true)
      expect(fields[0]?.fieldArray?.entity).toBe('string')
      expect(fields[1]?.field).toBe('count')
      expect(fields[1]?.default).toBe(0)
      expect(fields[1]?.required).toBe(false)
      expect(fields[1]?.hidden).toBe(true)
      expect(fields[1]?.fieldArray?.entity).toBe('integer')
      expect(fields[2]?.field).toBe('active')
      expect(fields[2]?.default).toBe(false)
      expect(fields[3]?.field).toBe('empty')
      expect(fields[3]?.default).toBeNull()
      expect(fields[3]?.required).toBe(false)

      const missingFileFields = await extractFields(model, join(dir, 'does-not-exist.ts'))
      expect(missingFileFields).toHaveLength(4)
      expect(missingFileFields[0]?.fieldArray).toBeNull()
    }
    finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('maps entities and formats dates while rejecting invalid dates', () => {
    const asElem = (entity?: string) => ({ fieldArray: entity ? { entity, charValue: null } : null }) as unknown as ModelElement
    expect(mapEntity(asElem('enum'))).toBe('string | string[]')
    expect(mapEntity(asElem('date'))).toBe('Date | string')
    expect(mapEntity(asElem('timestamp'))).toBe('Date | string')
    expect(mapEntity(asElem('datetime'))).toBe('Date | string')
    for (const numType of ['float', 'double', 'decimal', 'integer', 'bigint'])
      expect(mapEntity(asElem(numType))).toBe('number')
    expect(mapEntity(asElem('string'))).toBe('string')
    expect(mapEntity(asElem(undefined))).toBeUndefined()

    const dt = new Date('2026-04-15T09:08:07.123Z')
    expect(formatDate(dt)).toBe('2026-04-15 09:08:07')
    expect(formatDate(dt.getTime())).toBe('2026-04-15 09:08:07')
    expect(formatDate('2026-04-15T09:08:07.000Z')).toBe('2026-04-15 09:08:07')
    expect(extractDate(dt)).toBe('2026-04-15')
    expect(toTimestamp(dt)).toBe(dt.getTime())
    expect(() => formatDate('not-a-date')).toThrow(/Invalid date value/)
    expect(() => formatDate(Number.NaN)).toThrow(/Invalid date value/)
  })

  it('getPivotTables avoids user_undefined, defaults primaryKey to id, and respects relation primaryKey', async () => {
    const pivots = await getPivotTables(
      {
        name: 'Post',
        table: 'posts' as any,
        belongsToMany: [
          'Tag',
          { model: '' as any },
        ],
      } as unknown as Model,
      '/app/Models/Post.ts',
    )

    expect(pivots).toHaveLength(1)
    expect(pivots[0]?.table).toBe('posts_tags')
    expect(pivots[0]?.firstForeignKey).toBe('post_id')
    expect(pivots[0]?.secondForeignKey).toBe('tag_id')
    expect(pivots[0]?.firstForeignKey).not.toContain('undefined')
    expect(pivots[0]?.secondForeignKey).not.toContain('undefined')

    const customPkPivots = await getPivotTables(
      {
        name: 'Post',
        table: 'posts' as any,
        primaryKey: 'post_uuid',
        belongsToMany: {
          tags: {
            model: 'Tag',
          },
        },
      } as unknown as Model,
      '/app/Models/Post.ts',
    )

    expect(customPkPivots).toHaveLength(1)
    expect(customPkPivots[0]?.firstForeignKey).toBe('post_post_uuid')
    // Tag uses default 'id' rather than inheriting Post's custom primaryKey
    expect(customPkPivots[0]?.secondForeignKey).toBe('tag_id')
  })

  it('fetchOtherModelRelations unwraps default exports and returns all matching relations', async () => {
    const relations = await fetchOtherModelRelations('User')
    expect(Array.isArray(relations)).toBe(true)
    expect(relations.length).toBeGreaterThan(0)
    for (const rel of relations) {
      expect(rel.model).toBe('User')
      expect(rel.relationModel).not.toBe('User')
    }
  })
})

it('extractFields gives explicit required flags precedence over validator defaults', async () => {
  const fields = await extractFields({
    attributes: {
      title: { required: true },
      subtitle: { required: false, validation: { rule: { isRequired: true } } },
      optional: { nullable: true, required: true },
      mandatory: { nullable: false },
    },
  } as unknown as Model, join(import.meta.dir, 'absent.ts'))
  expect(fields.map(field => field.required)).toEqual([true, false, false, true])
})

it('keeps trait and relationship columns on models without an attributes block', () => {
  expect(getFillableAttributes(
    { name: 'Assignment', traits: { useUuid: true } } as Model,
    [{ foreignKey: 'team_id' } as RelationConfig],
  )).toEqual(['uuid', 'team_id'])
})
