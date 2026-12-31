/**
 * Homegrown structured menu text parser for rapid merchant onboarding.
 *
 * Converts pasted menu text, OCR output, or plain-text menu lists into
 * normalized categories, dishes, minor-unit prices, descriptions, dietary
 * tags, and allergen hints with zero external dependencies.
 */

export interface ParsedMenuItem {
  name: string
  description: string
  priceCents: number
  dietaryTags: string[]
  allergens: string[]
}

export interface ParsedMenuSection {
  name: string
  items: ParsedMenuItem[]
}

export interface ParsedMenuDocument {
  sections: ParsedMenuSection[]
  totalItems: number
  warnings: string[]
}

const DIETARY_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:vg|vegan)\b/i, 'vegan'],
  [/\b(?:v|veg|vegetarian)\b/i, 'vegetarian'],
  [/\b(?:gf|gluten[- ]?free)\b/i, 'gluten-free'],
  [/\b(?:df|dairy[- ]?free)\b/i, 'dairy-free'],
  [/\b(?:nf|nut[- ]?free)\b/i, 'nut-free'],
  [/\bhalal\b/i, 'halal'],
  [/\bkosher\b/i, 'kosher'],
  [/\bspicy\b/i, 'spicy'],
]

const ALLERGEN_PATTERNS: Array<[RegExp, string]> = [
  [/\b(?:peanut|peanuts|almond|walnut|cashew|pistachio|pecan|hazelnut|tree nut|nuts)\b/i, 'Nuts'],
  [/\b(?:milk|cheese|cream|butter|yogurt|whey|parmesan|mozzarella|dairy)\b/i, 'Dairy'],
  [/\b(?:wheat|flour|bread|pasta|noodle|brioche|focaccia|barley|gluten)\b/i, 'Gluten'],
  [/\b(?:soy|tofu|edamame|miso|tamari)\b/i, 'Soy'],
  [/\b(?:egg|eggs|aioli|mayonnaise|mayo|brioche)\b/i, 'Eggs'],
  [/\b(?:shrimp|prawn|crab|lobster|oyster|mussel|clam|scallop|shellfish)\b/i, 'Shellfish'],
  [/\b(?:salmon|tuna|anchovy|cod|halibut|fish|sardine)\b/i, 'Fish'],
  [/\b(?:sesame|tahini)\b/i, 'Sesame'],
]

const PRICE_PATTERN = /(?:([$€£])\s*(\d{1,4}(?:[.,]\d{2})?)|(\d{1,4}(?:[.,]\d{2})?)\s*([$€£])|(?:\s+|[-–—.])(\d{1,3}[.,]\d{2}))\s*$/

function parsePriceToCents(raw: string): number | null {
  const normalized = raw.replace(',', '.')
  const num = Number.parseFloat(normalized)
  if (!Number.isFinite(num) || num <= 0 || num > 10_000)
    return null

  return Math.round(num * 100)
}

function extractTags(text: string): { cleaned: string, dietaryTags: string[] } {
  const tags = new Set<string>()
  let cleaned = text

  // Match parenthetical or bracketed dietary codes like "(V, GF)" or "[Vegan]"
  cleaned = cleaned.replace(/[([]([^)\]]{1,40})[)\]]/g, (full, inner: string) => {
    let matchedAny = false

    for (const [pattern, tag] of DIETARY_PATTERNS) {
      if (pattern.test(inner)) {
        tags.add(tag)
        matchedAny = true
      }
    }

    return matchedAny ? '' : full
  })

  for (const [pattern, tag] of DIETARY_PATTERNS) {
    if (tag !== 'vegetarian' && pattern.test(text))
      tags.add(tag)
  }

  return { cleaned: cleaned.replace(/\s+/g, ' ').trim(), dietaryTags: [...tags] }
}

function inferAllergens(name: string, description: string, dietaryTags: string[]): string[] {
  const combined = `${name} ${description}`
  const found = new Set<string>()

  for (const [pattern, allergen] of ALLERGEN_PATTERNS) {
    if (pattern.test(combined))
      found.add(allergen)
  }

  if (dietaryTags.includes('gluten-free'))
    found.delete('Gluten')
  if (dietaryTags.includes('dairy-free') || dietaryTags.includes('vegan'))
    found.delete('Dairy')

  if (dietaryTags.includes('vegan')) {
    found.delete('Eggs')
    found.delete('Fish')
    found.delete('Shellfish')
  }

  if (dietaryTags.includes('nut-free'))
    found.delete('Nuts')
  return [...found]
}

function looksLikeSectionHeader(line: string): boolean {
  if (line.length < 2 || line.length > 50)
    return false
  if (PRICE_PATTERN.test(line))
    return false
  if (/^#{1,3}\s+/.test(line))
    return true
  if (/:$/.test(line) && line.split(/\s+/).length <= 5)
    return true
  if (line === line.toUpperCase() && /[A-Z]/.test(line) && line.split(/\s+/).length <= 5)
    return true

  return false
}

/**
 * Parse raw pasted or OCR-scanned menu text into structured sections and items.
 */
export function parseRawMenuText(rawText: string, defaultSection = 'Menu'): ParsedMenuDocument {
  const lines = rawText.replace(/\r\n?/g, '\n').split('\n').map(line => line.trim())
  const sections: ParsedMenuSection[] = []
  const warnings: string[] = []
  let currentSection: ParsedMenuSection | null = null
  let lastItem: ParsedMenuItem | null = null

  const ensureSection = (name: string): ParsedMenuSection => {
    const cleanName = name.replace(/^#{1,3}\s+/, '').replace(/:$/, '').trim() || defaultSection
    const existing = sections.find(s => s.name.toLowerCase() === cleanName.toLowerCase())
    if (existing)
      return existing

    const created: ParsedMenuSection = { name: cleanName, items: [] }
    sections.push(created)
    return created
  }

  for (const line of lines) {
    if (!line) {
      lastItem = null
      continue
    }

    if (looksLikeSectionHeader(line)) {
      currentSection = ensureSection(line)
      lastItem = null
      continue
    }

    const match = PRICE_PATTERN.exec(line)

    if (match) {
      const priceText = match[2] ?? match[3] ?? match[5] ?? ''
      const priceCents = parsePriceToCents(priceText)

      if (priceCents === null) {
        warnings.push(`Skipped unrecognized price on line: "${line}"`)
        continue
      }

      const beforePrice = line.slice(0, match.index).replace(/[\s.\-–—:]+$/, '').trim()

      if (!beforePrice) {
        warnings.push(`Skipped nameless item on line: "${line}"`)
        continue
      }

      const [rawName, ...rest] = beforePrice.split(/\s+(?:[-–—|])\s+/)
      const inlineDescription = rest.join(' - ').trim()
      const { cleaned: name, dietaryTags } = extractTags(rawName ?? beforePrice)
      const descTags = inlineDescription ? extractTags(inlineDescription) : { cleaned: '', dietaryTags: [] }
      const mergedTags = [...new Set([...dietaryTags, ...descTags.dietaryTags])]
      const allergens = inferAllergens(name, descTags.cleaned, mergedTags)

      const section = currentSection ?? ensureSection(defaultSection)
      const item: ParsedMenuItem = {
        name: name.slice(0, 100),
        description: descTags.cleaned.slice(0, 400),
        priceCents,
        dietaryTags: mergedTags,
        allergens,
      }
      section.items.push(item)
      lastItem = item
      continue
    }

    // Continuation line directly below a priced dish becomes its description.
    if (lastItem) {
      const extra = extractTags(line)
      lastItem.description = [lastItem.description, extra.cleaned].filter(Boolean).join(' ').slice(0, 400)
      lastItem.dietaryTags = [...new Set([...lastItem.dietaryTags, ...extra.dietaryTags])]
      lastItem.allergens = inferAllergens(lastItem.name, lastItem.description, lastItem.dietaryTags)
      continue
    }

    // Otherwise treat short standalone heading as a new section.
    if (line.length <= 45 && line.split(/\s+/).length <= 5) {
      currentSection = ensureSection(line)
    }
    else {
      warnings.push(`Ignored unpriced line: "${line.slice(0, 60)}"`)
    }
  }

  const nonEmpty = sections.filter(section => section.items.length > 0)
  const totalItems = nonEmpty.reduce((sum, section) => sum + section.items.length, 0)

  return { sections: nonEmpty, totalItems, warnings }
}
