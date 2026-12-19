/**
 * `provisionSite` - creating a site and seeding what it serves.
 *
 * The property worth defending is idempotency: this runs from a button people
 * double-click, from a seeder that re-runs, and from retried requests. A
 * second pass must not produce a second site, a duplicate page tree, or
 * overwrite a page somebody has edited since.
 */

import { beforeEach, describe, expect, it } from 'bun:test'
import { db } from '@stacksjs/database'
import { provisionSite } from '../src/provision'
import { databaseSiteStore, resolveSiteByHost, sitesOptions } from '../src/resolver'
import { refreshDatabase } from './setup'

const SUBDOMAIN = 'provision-test'

// `refreshDatabase` also re-pins the database config, which the old
// subdomain-scoped cleanup did not: `bun test` runs the directory in one
// process, so a sibling file can otherwise win the connection between tests.
beforeEach(refreshDatabase)

const pages = [
  { title: 'Home', slug: '/', blocks: [{ type: 'rich-text', props: { html: '<p>Welcome.</p>' } }] },
  { title: 'About', slug: 'about', blocks: [{ type: 'rich-text', props: { html: '<p>About us.</p>' } }] },
]

describe('provisionSite', () => {
  it('creates a site with its settings and seeds the pages', async () => {
    const result = await provisionSite({
      name: 'Provision Test',
      subdomain: SUBDOMAIN,
      timezone: 'America/New_York',
      settings: { theme: { primaryColor: '#2b5c8a' } },
      pages,
    })

    expect(result.created).toBe(true)
    expect(result.pagesCreated).toEqual(['/', '/about'])

    const site = await db.selectFrom('sites').selectAll().where('id', '=', result.siteId).executeTakeFirst() as any
    expect(site.subdomain).toBe(SUBDOMAIN)
    const settings = typeof site.settings === 'string' ? JSON.parse(site.settings) : site.settings
    expect(settings.theme.primaryColor).toBe('#2b5c8a')
  })

  it('refreshes rather than duplicating on a second pass', async () => {
    const first = await provisionSite({ name: 'Provision Test', subdomain: SUBDOMAIN, pages })
    const second = await provisionSite({
      name: 'Provision Test',
      subdomain: SUBDOMAIN,
      settings: { theme: { primaryColor: '#111111' } },
      pages,
    })

    expect(second.created).toBe(false)
    expect(second.siteId).toBe(first.siteId)
    expect(second.pagesCreated).toEqual([])
    expect(second.pagesKept).toEqual(['/', '/about'])

    const sites = await db.selectFrom('sites').select(['id']).where('subdomain', '=', SUBDOMAIN).execute()
    expect(sites).toHaveLength(1)

    // The theme follows the tenant's current branding...
    const site = await db.selectFrom('sites').selectAll().where('id', '=', first.siteId).executeTakeFirst() as any
    const settings = typeof site.settings === 'string' ? JSON.parse(site.settings) : site.settings
    expect(settings.theme.primaryColor).toBe('#111111')
  })

  it('leaves an edited page alone', async () => {
    const first = await provisionSite({ name: 'Provision Test', subdomain: SUBDOMAIN, pages })

    const edited = 'Someone rewrote this page.'
    await db
      .updateTable('pages')
      .set({ blocks: JSON.stringify([{ type: 'rich-text', props: { html: `<p>${edited}</p>` } }]) })
      .where('site_id', '=', first.siteId)
      .where('path', '=', '/about')
      .execute()

    await provisionSite({ name: 'Provision Test', subdomain: SUBDOMAIN, pages })

    const page = await db
      .selectFrom('pages')
      .select(['blocks'])
      .where('site_id', '=', first.siteId)
      .where('path', '=', '/about')
      .executeTakeFirst() as any

    expect(String(page.blocks)).toContain(edited)
  })

  it('adds only the pages that are missing', async () => {
    const first = await provisionSite({ name: 'Provision Test', subdomain: SUBDOMAIN, pages })

    const second = await provisionSite({
      name: 'Provision Test',
      subdomain: SUBDOMAIN,
      siteId: first.siteId,
      pages: [...pages, { title: 'Contact', slug: 'contact' }],
    })

    expect(second.pagesCreated).toEqual(['/contact'])
    expect(second.pagesKept).toEqual(['/', '/about'])
  })

  it('creates a bare site when the caller seeds no pages', async () => {
    const result = await provisionSite({ name: 'Provision Test', subdomain: SUBDOMAIN })

    expect(result.created).toBe(true)
    expect(result.pagesCreated).toEqual([])

    const rows = await db.selectFrom('pages').select(['id']).where('site_id', '=', result.siteId).execute()
    expect(rows).toHaveLength(0)
  })

  it('stores team_id, merges existing settings without clobbering, and normalizes leading/double slashes in page paths', async () => {
    const first = await provisionSite({
      name: 'Owned Site',
      subdomain: SUBDOMAIN,
      teamId: 42,
      settings: {
        analyticsId: 'G-KEEPME',
        theme: { primaryColor: '#2b5c8a', font: 'Inter' },
      },
      pages: [
        { title: 'Home', slug: '///' },
        { title: 'About', slug: '/about' },
        { title: 'Team', slug: '//team//leaders/' },
      ],
    })

    expect(first.pagesCreated).toEqual(['/', '/about', '/teamleaders'])

    const createdRow = await db.selectFrom('sites').selectAll().where('id', '=', first.siteId).executeTakeFirst() as any
    expect(Number(createdRow.team_id)).toBe(42)

    // Refresh with partial settings + updated teamId: existing settings must merge, NOT clobber!
    const second = await provisionSite({
      name: 'Owned Site',
      subdomain: SUBDOMAIN,
      teamId: 99,
      settings: {
        theme: { primaryColor: '#000000' },
      },
      pages: [
        { title: 'About', slug: 'about' },
      ],
    })
    expect(second.created).toBe(false)
    expect(second.pagesCreated).toEqual([])
    expect(second.pagesKept).toEqual(['/about'])

    const updatedRow = await db.selectFrom('sites').selectAll().where('id', '=', first.siteId).executeTakeFirst() as any
    expect(Number(updatedRow.team_id)).toBe(99)
    const settings = typeof updatedRow.settings === 'string' ? JSON.parse(updatedRow.settings) : updatedRow.settings
    expect(settings).toEqual({
      analyticsId: 'G-KEEPME',
      theme: { primaryColor: '#000000', font: 'Inter' },
    })

    // Refresh with no settings at all must keep existing settings intact
    await provisionSite({ name: 'Owned Site', subdomain: SUBDOMAIN })
    const keptRow = await db.selectFrom('sites').selectAll().where('id', '=', first.siteId).executeTakeFirst() as any
    const keptSettings = typeof keptRow.settings === 'string' ? JSON.parse(keptRow.settings) : keptRow.settings
    expect(keptSettings.analyticsId).toBe('G-KEEPME')
  })

  it('normalizes mixed-case and padded subdomains so lookups match on case-sensitive databases', async () => {
    const first = await provisionSite({ name: 'Mixed Case Site', subdomain: `  ${SUBDOMAIN.toUpperCase()}  ` })
    expect(first.created).toBe(true)
    expect(first.subdomain).toBe(SUBDOMAIN)

    const second = await provisionSite({ name: 'Mixed Case Site', subdomain: SUBDOMAIN })
    expect(second.created).toBe(false)
    expect(second.siteId).toBe(first.siteId)
    expect(second.subdomain).toBe(SUBDOMAIN)
  })

  it('rolls back the site and earlier starter pages when a later page fails', async () => {
    await expect(provisionSite({
      name: 'Incomplete',
      subdomain: SUBDOMAIN,
      pages: [...pages, { title: 'Invalid', slug: 'invalid', blocks: [{ type: 'missing-block' }] }],
    })).rejects.toThrow('Invalid page blocks')
    expect(await db.selectFrom('sites').select(['id']).execute()).toEqual([])
    expect(await db.selectFrom('pages').select(['id']).execute()).toEqual([])
  })

  it.each(['default', 'wrapped'])('does not cache a site across rollback with the %s store', async (kind) => {
    const store = kind === 'wrapped' ? { ...databaseSiteStore } : undefined
    const options = { ...sitesOptions(), enabled: true, baseDomain: 'example.test', cacheTtlSeconds: 60 }
    const lookup = () => resolveSiteByHost('rollback.example.test', store, options)
    await expect(db.transaction(async () => {
      await provisionSite({ name: 'Rollback', subdomain: 'rollback' })
      expect((await lookup())?.name).toBe('Rollback')
      throw new Error('cancel')
    })).rejects.toThrow('cancel')
    expect(await lookup()).toBeNull()
  })

  it('recognizes equivalent CMS slugs on a retry and reports the saved paths', async () => {
    const seed = {
      name: 'Equivalent',
      subdomain: SUBDOMAIN,
      pages: [{ title: 'Visit', slug: 'Visit Us!' }, { title: 'Team', slug: 'team/leaders' }],
    }
    const first = await provisionSite(seed)
    const retry = await provisionSite(seed)
    expect(retry.pagesCreated).toEqual([])
    expect(retry.pagesKept).toEqual(['/visit-us', '/teamleaders'])
    expect(first.pagesCreated).toEqual(retry.pagesKept)
    expect(await db.selectFrom('pages').select(['id']).execute()).toHaveLength(2)
  })

  it('seeds a child even when a top-level page shares its slug and keeps it on retry', async () => {
    const seed = { name: 'Tree', subdomain: SUBDOMAIN }
    const { siteId } = await provisionSite({ ...seed, pages: [...pages, { title: 'Team', slug: 'team' }] })
    const parent = await db.selectFrom('pages').select('id').where('site_id', '=', siteId).where('path', '=', '/about').executeTakeFirst()
    const child = { title: 'Our team', slug: 'team', parentId: Number(parent?.id) }
    expect((await provisionSite({ ...seed, pages: [child] })).pagesCreated).toEqual(['/about/team'])
    expect((await provisionSite({ ...seed, pages: [child] })).pagesKept).toEqual(['/about/team'])
  })

  it('rejects a slug that collapses to nothing even if the homepage exists', async () => {
    const seed = { name: 'Home', subdomain: SUBDOMAIN }
    await provisionSite({ ...seed, pages })
    await expect(provisionSite({ ...seed, pages: [{ title: 'Invalid', slug: '!!!' }] })).rejects.toThrow('Slug resolves to an empty string')
  })

  it('does not create an unrelated site when a refresh references a missing id', async () => {
    await expect(provisionSite({ name: 'Missing', subdomain: SUBDOMAIN, siteId: 12345 })).rejects.toThrow('Site 12345 not found')
    expect(await db.selectFrom('sites').select(['id']).execute()).toEqual([])
  })

  it('always resolves settings as a record even when a stored blob is valid non-object JSON', async () => {
    const { siteId } = await provisionSite({ name: 'Legacy', subdomain: SUBDOMAIN })
    const options = { ...sitesOptions(), enabled: true, baseDomain: 'example.test', cacheTtlSeconds: 0 }
    for (const settings of ['null', '42', '["theme"]']) {
      await db.updateTable('sites').set({ settings }).where('id', '=', siteId).execute()
      const resolved = await resolveSiteByHost(`${SUBDOMAIN}.example.test`, undefined, options)
      expect(resolved?.settings).toEqual({})
    }
  })
})
