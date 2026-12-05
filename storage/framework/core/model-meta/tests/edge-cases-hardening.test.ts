import type { Model, RelationConfig } from '@stacksjs/types'
import { describe, expect, it } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  extractDate,
  extractFields,
  formatDate,
  getFillableAttributes,
  getGuardedAttributes,
  getHiddenAttributes,
  getModelName,
  getPivotTableName,
  getPivotTables,
  getRelations,
  getTableName,
  hasRelations,
  modelTableName,
  toTimestamp,
} from '../src/index'

describe('@stacksjs/model-meta round-2 hardening edge cases', () => {
  describe('hasRelations prototype safety', () => {
    it('does not treat Object.prototype keys as declared relations', () => {
      const plain = { hasMany: ['Post'] }
      expect(hasRelations(plain, 'hasMany')).toBe(true)
      expect(hasRelations(plain, 'toString')).toBe(false)
      expect(hasRelations(plain, 'constructor')).toBe(false)
      expect(hasRelations(plain, '__proto__')).toBe(false)
      expect(hasRelations(plain, 'valueOf')).toBe(false)
      expect(hasRelations(plain, 'hasOwnProperty')).toBe(false)
      expect(hasRelations(null as unknown as object, 'hasMany')).toBe(false)
    })
  })

  describe('getFillableAttributes trait combinations & null-safety', () => {
    it('handles useAuth: null without throwing, supports authenticatable alias, and deduplicates columns', () => {
      const attrs = {
        uuid: { fillable: true },
        email: { fillable: true },
        teamId: { fillable: true },
        secret: { fillable: false, guarded: true, hidden: true },
      } as unknown as Model['attributes']

      const withNullAuth = getFillableAttributes(
        {
          attributes: attrs,
          traits: { useAuth: null, useUuid: true },
        } as unknown as Model,
        [{ foreignKey: 'team_id' } as RelationConfig, { foreignKey: 'org_id' } as RelationConfig],
      )
      expect(withNullAuth).toEqual(['uuid', 'email', 'team_id', 'org_id'])

      const withAuthenticatable = getFillableAttributes(
        {
          attributes: attrs,
          traits: { authenticatable: { usePasskey: true }, billable: true },
        } as unknown as Model,
        [],
      )
      expect(withAuthenticatable).toEqual([
        'uuid',
        'email',
        'team_id',
        'stripe_id',
        'two_factor_secret',
        'public_key',
      ])

      // Non-boolean truthy useUuid must not leak uuid
      const truthyNonBoolUuid = getFillableAttributes(
        {
          attributes: { name: { fillable: true } } as unknown as Model['attributes'],
          traits: { useUuid: 'false' as unknown as boolean },
        } as unknown as Model,
        [],
      )
      expect(truthyNonBoolUuid).toEqual(['name'])
    })

    it('handles undefined/null entries inside attributes safely', () => {
      const attrs = {
        okField: { fillable: true, hidden: false, guarded: false },
        brokenNull: null,
        brokenUndef: undefined,
      } as unknown as Model['attributes']

      expect(getHiddenAttributes(attrs)).toEqual([])
      expect(getGuardedAttributes({ attributes: attrs } as Model)).toEqual([])
      expect(getFillableAttributes({ attributes: attrs } as Model, [])).toEqual(['ok_field'])
    })
  })

  describe('getRelations polymorphic, through, and belongsToMany fidelity', () => {
    it('preserves pivotForeign on string belongsToMany and pivotKey on custom secondForeignKey', async () => {
      const strResult = await getRelations(
        {
          name: 'Post',
          table: 'posts' as any,
          belongsToMany: ['Tag'],
        } as unknown as Model,
        'Post',
      )
      expect(strResult).toHaveLength(1)
      expect(strResult[0]?.foreignKey).toBe('post_id')
      expect(strResult[0]?.pivotForeign).toBe('post_id')
      expect(strResult[0]?.modelKey).toBe('tag_id')
      expect(strResult[0]?.pivotKey).toBe('tag_id')

      const customResult = await getRelations(
        {
          name: 'Post',
          table: 'posts' as any,
          belongsToMany: {
            labels: {
              model: 'Tag',
              table: 'post_labels',
              foreignKey: 'article_id',
              relatedKey: 'label_id',
            },
          },
        } as unknown as Model,
        'Post',
      )
      expect(customResult).toHaveLength(1)
      expect(customResult[0]?.foreignKey).toBe('article_id')
      expect(customResult[0]?.pivotForeign).toBe('article_id')
      expect(customResult[0]?.modelKey).toBe('label_id')
      expect(customResult[0]?.pivotKey).toBe('label_id')
      expect(customResult[0]?.pivotTable).toBe('post_labels')
    })

    it('supports record-form and custom foreignKey on hasManyThrough / hasOneThrough without crashing', async () => {
      const recordThrough = await getRelations(
        {
          name: 'User',
          table: 'users' as any,
          hasManyThrough: {
            comments: {
              through: 'Post',
              target: 'Comment',
              foreignKey: 'author_id',
              throughForeignKey: 'article_id',
            },
          },
        } as unknown as Model,
        'User',
      )
      expect(recordThrough).toHaveLength(1)
      expect(recordThrough[0]?.relationship).toBe('hasManyThrough')
      expect(recordThrough[0]?.model).toBe('Comment')
      expect(recordThrough[0]?.throughModel).toBe('Post')
      expect(recordThrough[0]?.relationName).toBe('comments')
      expect(recordThrough[0]?.foreignKey).toBe('author_id')
      expect(recordThrough[0]?.pivotForeign).toBe('author_id')
      expect(recordThrough[0]?.throughForeignKey).toBe('article_id')

      const singleObjThrough = await getRelations(
        {
          name: 'User',
          table: 'users' as any,
          hasOneThrough: {
            model: 'Comment',
            through: 'Post',
            foreignKey: 'owner_id',
            relationName: 'latestComment',
          },
        } as unknown as Model,
        'User',
      )
      expect(singleObjThrough).toHaveLength(1)
      expect(singleObjThrough[0]?.relationship).toBe('hasOneThrough')
      expect(singleObjThrough[0]?.foreignKey).toBe('owner_id')
      expect(singleObjThrough[0]?.relationName).toBe('latestComment')
    })

    it('supports string and boolean morphTo declarations and record-form morphOne/morphMany', async () => {
      const strMorphTo = await getRelations(
        { name: 'Comment', table: 'comments' as any, morphTo: 'commentable' } as unknown as Model,
        'Comment',
      )
      expect(strMorphTo).toHaveLength(1)
      expect(strMorphTo[0]?.relationName).toBe('commentable')
      expect(strMorphTo[0]?.foreignKey).toBe('commentable_id')
      expect(strMorphTo[0]?.modelKey).toBe('commentable_type')

      const boolMorphTo = await getRelations(
        { name: 'Note', table: 'notes' as any, morphTo: true } as unknown as Model,
        'Note',
      )
      expect(boolMorphTo).toHaveLength(1)
      expect(boolMorphTo[0]?.relationName).toBe('noteable')
      expect(boolMorphTo[0]?.foreignKey).toBe('noteable_id')
      expect(boolMorphTo[0]?.modelKey).toBe('noteable_type')

      const morphManyRecord = await getRelations(
        {
          name: 'Post',
          table: 'posts' as any,
          morphMany: {
            commentable: { model: 'Comment', id: 'target_id', type: 'target_type' },
          },
        } as unknown as Model,
        'Post',
      )
      expect(morphManyRecord).toHaveLength(1)
      expect(morphManyRecord[0]?.relationship).toBe('morphMany')
      expect(morphManyRecord[0]?.relationName).toBe('commentable')
      expect(morphManyRecord[0]?.foreignKey).toBe('target_id')
      expect(morphManyRecord[0]?.modelKey).toBe('target_type')
    })
  })

  describe('extractFields and parseRule alignment & edge syntax', () => {
    it('aligns validation rules to the right attribute even when earlier attributes have no rule', async () => {
      const dir = mkdtempSync(join(tmpdir(), 'stacks-model-meta-hardening-'))
      try {
        const modelFile = join(dir, 'Article.ts')
        writeFileSync(modelFile, [
          'export default {',
          '  name: \'Article\',',
          '  attributes: {',
          '    flag: {',
          '      default: false,',
          '    },',
          '    version: {',
          '      validation: {',
          '        rule:   schema.enum([\'v1.0\', \'v2.0\']), // inline comment',
          '      },',
          '    },',
          '    score: {',
          '      validation: {',
          '        rule: schema.number().min(0.5);',
          '      },',
          '    },',
          '    \'kebab-key\': {',
          '      validation: {',
          '        rule: schema.string().max(64),',
          '      },',
          '    },',
          '  },',
          '}',
        ].join('\n'))

        const model = {
          name: 'Article',
          attributes: {
            flag: { default: false },
            version: { fillable: true },
            score: { default: 0 },
            'kebab-key': { fillable: true },
          },
        } as unknown as Model

        const fields = await extractFields(model, modelFile)
        expect(fields).toHaveLength(4)
        expect(fields[0]?.field).toBe('flag')
        expect(fields[0]?.fieldArray).toBeNull()

        expect(fields[1]?.field).toBe('version')
        expect(fields[1]?.fieldArray?.entity).toBe('enum')
        expect(fields[1]?.fieldArray?.charValue).toBe('[\'v1.0\', \'v2.0\']')

        expect(fields[2]?.field).toBe('score')
        expect(fields[2]?.fieldArray?.entity).toBe('number')
        expect(fields[2]?.fieldArray?.charValue).toBeNull()

        expect(fields[3]?.field).toBe('kebab-key')
        expect(fields[3]?.fieldArray?.entity).toBe('string')
      }
      finally {
        rmSync(dir, { recursive: true, force: true })
      }
    })
  })

  describe('date helpers and naming edge cases', () => {
    it('rejects null, undefined, non-Date objects, and invalid Date in formatDate, extractDate, and toTimestamp', () => {
      for (const bad of [null, undefined, {}, new Date('invalid')]) {
        expect(() => formatDate(bad as unknown as Date)).toThrow(/Invalid date value/)
        expect(() => extractDate(bad as unknown as Date)).toThrow(/Invalid date value/)
        expect(() => toTimestamp(bad as unknown as Date)).toThrow(/Invalid date value/)
      }
    })

    it('handles empty/missing model names and custom pivot tables gracefully', async () => {
      expect(await modelTableName({ name: '' } as Model)).toBe('')
      expect(await modelTableName({ name: 'Category' } as Model)).toBe('categories')
      expect(getModelName({ name: '' } as Model, '/nested/dir/UserProfile.ts')).toBe('UserProfile')
      expect(getTableName({ name: '' } as Model, '/nested/dir/UserProfile.ts')).toBe('user_profiles')
      expect(getPivotTableName('a', 'a')).toBe('a_a')

      const pivots = await getPivotTables(
        {
          name: 'Post',
          table: 'posts' as any,
          belongsToMany: [{ model: 'Tag', pivotTable: 'custom_join', firstForeignKey: 'p_id', secondForeignKey: 't_id' }],
        } as unknown as Model,
        '/app/Models/Post.ts',
      )
      expect(pivots).toEqual([{ table: 'custom_join', firstForeignKey: 'p_id', secondForeignKey: 't_id' }])
    })
  })
})
