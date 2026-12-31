import { expect, test } from 'bun:test'
import { renderStx } from './fixtures/stx-page'

const text = (html: string) => html.replace(/<(script|style)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim()

test('testimonials and pricing say nothing until a page gives them something true to say', async () => {
  expect(text(await renderStx('<Testimonials />'))).toBe('')
  expect(text(await renderStx('<Pricing />'))).toBe('')
})

test('testimonials and pricing show what they are given', async () => {
  const quotes = text(await renderStx(`<Testimonials title="Kind words" :testimonials="[[{ content: 'It works.', author: { name: 'Kim' } }]]" />`))
  expect(quotes).toBe('Kind words It works. Kim')

  const plans = await renderStx(`<Pricing :plans="[{ name: 'Team', price: '$9', href: '/buy', features: ['Five seats'] }, { name: 'Free', price: '$0', href: '/start' }]" />`)
  expect(text(plans)).toBe('Pricing Team $9 Five seats Get started Free $0 Get started')
  expect(plans).toContain('href="/buy"')
})

test('no marketing default is filler, a joke or a link that goes nowhere', async () => {
  for (const name of ['PrimaryFeatures', 'PrimaryFeatures2', 'SecondaryFeatures', 'MarketingHeader', 'MarketingHero', 'CallToAction', 'MarketingFooter', 'Faqs']) {
    const html = await renderStx(`<${name} />`)
    expect(text(html), name).not.toMatch(/lorem|the hell|won't work|tax compliance|Direct deposit/i)
    expect(html, name).not.toMatch(/href="#"|dQw4w9WgXcQ/)
  }
})

test('the header links go where they say, and can be replaced', async () => {
  const links = (html: string) => [...html.matchAll(/<a\s+href="([^"]*)"[^>]*>\s*([^<]*?)\s*<\/a>/g)].map(match => `${match[2]} ${match[1]}`)
  expect(links(await renderStx('<MarketingHeader />')).slice(0, 3)).toEqual(['Features /#features', 'Questions /#faq', 'Blog /blog'])
  expect(links(await renderStx(`<MarketingHeader :links="[{ label: 'Shop', href: '/products' }]" />`))[0]).toBe('Shop /products')
})
