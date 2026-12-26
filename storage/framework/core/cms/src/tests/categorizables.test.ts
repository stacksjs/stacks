import { beforeEach, describe, expect, it } from 'bun:test'
import { refreshDatabase } from './setup'
import { destroy } from '../categorizables/destroy'
import { firstOrCreate } from '../categorizables/fetch'
import { store } from '../categorizables/store'
import { update } from '../categorizables/update'

beforeEach(async () => {
  await refreshDatabase()
})

describe('Category Module', () => {
  describe('store', () => {
    it('should create multiple categories for the same post', async () => {
      const firstCategory = await store({
        name: 'Technology',
        description: 'Technology related content',
        categorizable_type: 'posts',
        is_active: true,
      })

      const secondCategory = await store({
        name: 'Programming',
        description: 'Programming related content',
        categorizable_type: 'posts',
        is_active: true,
      })

      expect(firstCategory).toBeDefined()
      expect(secondCategory).toBeDefined()
      expect(firstCategory?.categorizable_type).toBe(secondCategory?.categorizable_type)
    })

    it('gives every category a slug, one with only an emoji for a name too', async () => {
      const party = await store({ name: '🎉', categorizable_type: 'posts' })
      const rocket = await store({ name: '🚀', categorizable_type: 'posts' })
      const found = await firstOrCreate('🌱', 'posts')
      const renamed = await update({ id: rocket!.id as number, name: '🛸' })

      const slugs = [party!.slug, rocket!.slug, found.slug, renamed.slug]
      expect(slugs.every(Boolean)).toBe(true)
      expect(new Set(slugs).size).toBe(4)
    })

    it('answers with the category it created, dated like any other row', async () => {
      const created = await firstOrCreate('Gardening', 'posts')
      expect(created).toMatchObject({ name: 'Gardening', slug: 'gardening', categorizable_type: 'posts' })
      expect(String(created.created_at)).toMatch(/^\d{4}-\d{2}-\d{2}/)
      expect((await firstOrCreate('Gardening', 'posts')).id).toBe(created.id)
    })

    it('should throw an error when trying to create a category with invalid data', async () => {
      const categoryData = {
        name: '', // Empty name should fail
        description: '',
        categorizable_type: '',
        is_active: false,
      }

      try {
        await store(categoryData)
        expect(true).toBe(false) // This line should not be reached
      }
      catch (error) {
        expect(error).toBeDefined()
        expect(error instanceof Error).toBe(true)
      }
    })
  })

  describe('destroy', () => {
    it('should throw an error when trying to delete a non-existent category', async () => {
      const nonExistentId = 99999999

      try {
        await destroy(nonExistentId)
        expect(true).toBe(false) // This line should not be reached
      }
      catch (error) {
        expect(error).toBeDefined()
        expect(error instanceof Error).toBe(true)
        expect((error as Error).message).toContain(`Category with ID ${nonExistentId} not found`)
      }
    })
  })
})

it('can delete an inactive category by id', async () => {
  const category = await store({ name: 'Retired', categorizable_type: 'posts', is_active: false })
  expect(await destroy(Number(category.id))).toBe(true)
  await expect(destroy(Number(category.id))).rejects.toThrow(/not found/)
})
