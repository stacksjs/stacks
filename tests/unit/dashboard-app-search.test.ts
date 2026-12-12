import { expect, test } from 'bun:test'
import { applicationSearchPages } from '../../storage/framework/defaults/functions/search'

const item = { id: 'orders', label: 'Bestellungen', href: '/orders?section=open', icon: 'orders', iconColor: 'blue' }
const sections = [
  { id: 'system', label: 'System', items: [item] },
  {
    id: 'app-nav-0',
    label: 'Marktplatz',
    items: [
      { ...item, href: undefined, roles: ['operator'], children: [
        item,
        { ...item, href: '/orders?section=closed', roles: ['manager'] },
      ] },
      { ...item, href: '//example.org' },
      { ...item, href: 'https://example.org' },
    ],
  },
]

test('application search keeps localized sidebar destinations and respects every role gate', () => {
  expect(applicationSearchPages(sections, [])).toEqual([])
  expect(applicationSearchPages(sections, ['manager'])).toEqual([])
  expect(applicationSearchPages(sections, ['operator'])).toMatchObject([
    { title: 'Bestellungen', subtitle: 'Marktplatz', href: '/orders?section=open' },
  ])
  const pages = applicationSearchPages(sections, ['manager', 'operator'])
  expect(pages.map(page => page.href)).toEqual(['/orders?section=open', '/orders?section=closed'])
  expect(new Set(pages.map(page => page.id)).size).toBe(2)
})
