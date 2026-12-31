import type { ModelRow, NewModelData, PrintDevice } from '@stacksjs/orm'

type PrintDeviceJsonResponse = ModelRow<typeof PrintDevice>
type NewPrintDevice = NewModelData<typeof PrintDevice>
import { randomUUIDv7 } from 'bun'
import { db } from '@stacksjs/database/runtime'
import { asModelRow } from '../utils/model-row'

/**
 * Create a new print device
 *
 * @param data Print device data to store
 * @returns The newly created print device record
 */
export async function store(data: NewPrintDevice): Promise<PrintDeviceJsonResponse | undefined> {
  try {
    const uuid = randomUUIDv7()
    const deviceData = {
      last_ping: 0,
      print_count: 0,
      ...data,
      uuid,
    }

    await db
      .insertInto('print_devices')
      .values(deviceData as NewPrintDevice)
      .executeTakeFirst()

    const printDevice = await db
      .selectFrom('print_devices')
      .where('uuid', '=', uuid)
      .selectAll()
      .executeTakeFirst()

    return asModelRow<PrintDeviceJsonResponse>(printDevice, true)
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to create print device: ${error.message}`)
    }

    throw error
  }
}

/**
 * Create multiple print devices at once
 *
 * @param data Array of print device data to store
 * @returns Number of print devices created
 */
export async function bulkStore(data: NewPrintDevice[]): Promise<number> {
  if (!data.length)
    return 0

  let createdCount = 0

  try {
    for (const device of data) {
      const deviceData = {
        last_ping: 0,
        print_count: 0,
        ...device,
        uuid: randomUUIDv7(),
      }

      await db
        .insertInto('print_devices')
        .values(deviceData as NewPrintDevice)
        .execute()

      createdCount++
    }

    return createdCount
  }
  catch (error) {
    if (error instanceof Error) {
      throw new TypeError(`Failed to create print devices in bulk: ${error.message}`)
    }

    throw error
  }
}
