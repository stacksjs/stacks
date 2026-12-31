import type { ModelRow, ShippingZone } from '@stacksjs/orm'

type ShippingZoneJsonResponse = ModelRow<typeof ShippingZone>
import { db } from '@stacksjs/database/runtime'
import { asModelRow, asModelRows } from '../../utils/model-row'

/**
 * Fetch all shipping zones
 */
export async function fetchAll(): Promise<ShippingZoneJsonResponse[]> {
  return asModelRows<ShippingZoneJsonResponse>(await db.selectFrom('shipping_zones').selectAll().execute())
}

/**
 * Fetch a shipping zone by ID
 */
export async function fetchById(id: number): Promise<ShippingZoneJsonResponse | undefined> {
  const row = await db
    .selectFrom('shipping_zones')
    .where('id', '=', id)
    .selectAll()
    .executeTakeFirst()

  return asModelRow<ShippingZoneJsonResponse>(row, true)
}

/**
 * Format shipping zone options for dropdown menus or selectors
 *
 * @returns Array of formatted shipping zone options with id, name, and status
 */
export async function formatZoneOptions(): Promise<{ id: number, name: string, status: string | string[], countries: string | undefined }[]> {
  try {
    return await db
      .selectFrom('shipping_zones')
      .select(['id', 'name', 'status', 'countries'])
      .orderBy('name')
      .execute()
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to format shipping zone options: ${error.message}`)
    }

    throw error
  }
}

/**
 * Get active shipping zones
 *
 * @returns List of active shipping zones
 */
export async function getActiveShippingZones(): Promise<ShippingZoneJsonResponse[]> {
  try {
    const activeZones = await db
      .selectFrom('shipping_zones')
      .selectAll()
      .where('status', '=', 'active')
      .orderBy('name')
      .execute()

    return asModelRows<ShippingZoneJsonResponse>(activeZones)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to get active shipping zones: ${error.message}`)
    }

    throw error
  }
}

/**
 * Get shipping zones by country code
 *
 * @param countryCode ISO country code
 * @returns List of shipping zones covering the specified country
 */
function zoneCoversCountry(countriesField: unknown, countryCode: string): boolean {
  if (!countriesField) return false

  const target = countryCode.trim().toUpperCase()
  if (!target) return false

  const raw = String(countriesField).trim()
  if (!raw) return false

  if (raw.startsWith('[')) {
    try {
      const parsed = JSON.parse(raw)
      if (Array.isArray(parsed))
        return parsed.some(entry => String(entry).trim().toUpperCase() === target)
    }
    catch {
      // Fall through to delimiter split
    }
  }

  return raw
    .split(/[\s,;|]+/)
    .map(token => token.replace(/^["']+|["']+$/g, '').trim().toUpperCase())
    .some(token => token === target)
}

export async function getZonesByCountry(countryCode: string): Promise<ShippingZoneJsonResponse[]> {
  const normalized = countryCode?.trim()
  if (!normalized || /[%_]/.test(normalized))
    return []

  try {
    // Load active zones and verify exact case-insensitive country token match
    // so PostgreSQL case-sensitive LIKE and substring collisions ('US' vs 'AUS') never occur.
    const zones = await db
      .selectFrom('shipping_zones')
      .selectAll()
      .where('status', '=', 'active')
      .orderBy('name')
      .execute() as Array<Record<string, unknown>>

    const matched = zones.filter(zone => zoneCoversCountry(zone.countries, normalized))
    return asModelRows<ShippingZoneJsonResponse>(matched)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to get shipping zones by country: ${error.message}`)
    }

    throw error
  }
}
