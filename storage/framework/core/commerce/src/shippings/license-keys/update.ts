import type { LicenseKey, ModelRow, UpdateModelData } from '@stacksjs/orm'
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../../utils/model-row'
// Import dependencies
import { formatDate } from '@stacksjs/orm'
import { licenseKeyWriteData } from '../write-data'
import { LicenseKeyInputError, validateLicenseKeyWrite } from './validate-write'

type LicenseKeyJsonResponse = ModelRow<typeof LicenseKey>
type LicenseKeyUpdate = UpdateModelData<typeof LicenseKey>

/**
 * Update a license key
 *
 * @param id The ID of the license key
 * @param data The license key data to update
 * @returns The updated license key record
 */
export async function update(id: number, data: LicenseKeyUpdate): Promise<LicenseKeyJsonResponse | undefined> {
  try {
    if (!id)
      throw new Error('License key ID is required for update')

    const current = await db
      .selectFrom('license_keys')
      .where('id', '=', id)
      .selectAll()
      .executeTakeFirst()
    if (!current)
      return undefined

    const input = licenseKeyWriteData(data as Record<string, unknown>)
    const validated = await validateLicenseKeyWrite(input, current as Record<string, unknown>)

    const result = await db
      .updateTable('license_keys')
      .set({
        ...validated,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      return undefined

    return asModelRow<LicenseKeyJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof LicenseKeyInputError)
      throw error

    if (error instanceof Error) {
      if (error.message.includes('UNIQUE constraint failed: license_keys.key'))
        throw new LicenseKeyInputError('A license key with this value already exists.')

      throw new TypeError(`Failed to update license key: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update a license key's status
 *
 * @param id The ID of the license key
 * @param status The new status
 * @returns The updated license key with the new status
 */
export async function updateStatus(
  id: number,
  status: string | string[],
): Promise<LicenseKeyJsonResponse> {
  try {
    const result = await db
      .updateTable('license_keys')
      .set({
        status: status as never,
        updated_at: formatDate(new Date()),
      })
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update license key status')

    return asModelRow<LicenseKeyJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update license key status: ${error.message}`)
    }

    throw error
  }
}

/**
 * Update expiration information for a license key
 *
 * @param id The ID of the license key
 * @param expiryDate The updated expiry date
 * @returns The updated license key
 */
export async function updateExpiration(
  id: number,
  expiryDate?: string | Date,
): Promise<LicenseKeyJsonResponse> {
  try {
    const updateData: {
      updated_at: string
      expiry_date?: string | Date
    } = {
      updated_at: formatDate(new Date()),
    }

    if (expiryDate !== undefined)
      updateData.expiry_date = expiryDate

    const result = await db
      .updateTable('license_keys')
      .set(updateData)
      .where('id', '=', id)
      .returningAll()
      .executeTakeFirst()

    if (!result)
      throw new Error('Failed to update expiration information')

    return asModelRow<LicenseKeyJsonResponse>(result)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to update expiration information: ${error.message}`)
    }

    throw error
  }
}
