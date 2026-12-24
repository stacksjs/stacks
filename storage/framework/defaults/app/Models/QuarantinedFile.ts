import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { NumberValidatorType, StringValidatorType, TimestampValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

/**
 * Metadata for an upload refused and placed on the private quarantine disk.
 *
 * The raw bytes live under their SHA-256 digest with no original extension on
 * the private `quarantine` disk (`config/malware.ts`), while this table powers
 * dashboard review, filtering, restore/delete auditing, and retention pruning.
 * See Guardian P8.08 (stacksjs/stacks#3330).
 */
const definition = {
  name: 'QuarantinedFile',
  table: 'quarantined_files',
  primaryKey: 'id',
  autoIncrement: true,

  // quarantine_id is unique through its attribute below, which names the index
  // quarantined_files_quarantine_id_unique. Declaring it here as well made the
  // plan create that index twice, which MySQL refuses.
  indexes: [
    { name: 'quarantined_files_sha256_index', columns: ['sha256'] },
    { name: 'quarantined_files_surface_status_index', columns: ['surface', 'status'] },
    { name: 'quarantined_files_quarantined_at_index', columns: ['quarantined_at'] },
  ],

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSeeder: { count: 0 },
  },

  attributes: {
    quarantineId: {
      order: 1,
      required: true,
      unique: true,
      fillable: true,
      validation: { rule: schema.string().required().max(128) as StringValidatorType },
      factory: (faker: Faker): string => `20261130000000-${faker.string.alphanumeric(8)}`,
    },

    originalDisk: {
      order: 2,
      fillable: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
      factory: (): string => 'local',
    },

    originalPath: {
      order: 3,
      fillable: true,
      validation: { rule: schema.string().max(1024) as StringValidatorType },
      factory: (faker: Faker): string => `uploads/${faker.system.fileName()}`,
    },

    originalName: {
      order: 4,
      fillable: true,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (faker: Faker): string => faker.system.fileName(),
    },

    quarantineDisk: {
      order: 5,
      required: true,
      fillable: true,
      default: 'quarantine',
      validation: { rule: schema.string().required().max(64) as StringValidatorType },
      factory: (): string => 'quarantine',
    },

    storageKey: {
      order: 6,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(512) as StringValidatorType },
      factory: (faker: Faker): string => `2026-11-30/${faker.string.hexadecimal({ length: 64, prefix: '' })}.quarantined`,
    },

    size: {
      order: 7,
      required: true,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().required().min(0) as NumberValidatorType },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 1_000_000 }),
    },

    sha256: {
      order: 8,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(64) as StringValidatorType },
      factory: (faker: Faker): string => faker.string.hexadecimal({ length: 64, prefix: '' }),
    },

    signature: {
      order: 9,
      fillable: true,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (): string => 'Eicar-Test-Signature',
    },

    verdict: {
      order: 10,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(32) as StringValidatorType },
      factory: (): string => 'infected',
    },

    driver: {
      order: 11,
      required: true,
      fillable: true,
      validation: { rule: schema.string().required().max(64) as StringValidatorType },
      factory: (): string => 'eicar',
    },

    surface: {
      order: 12,
      fillable: true,
      validation: { rule: schema.string().max(64) as StringValidatorType },
      factory: (): string => 'storage',
    },

    uploader: {
      order: 13,
      fillable: true,
      validation: { rule: schema.string().max(255) as StringValidatorType },
      factory: (faker: Faker): string => faker.internet.email(),
    },

    status: {
      order: 14,
      required: true,
      fillable: true,
      default: 'quarantined',
      validation: { rule: schema.string().required().max(32) as StringValidatorType },
      factory: (): string => 'quarantined',
    },

    quarantinedAt: {
      order: 15,
      required: true,
      fillable: true,
      validation: { rule: schema.timestamp().required() as TimestampValidatorType },
      factory: (): string => new Date().toISOString(),
    },

    restoredAt: {
      order: 16,
      fillable: true,
      validation: { rule: schema.timestamp() as TimestampValidatorType },
      factory: (): null => null,
    },
  },
} as const

const QuarantinedFileModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default QuarantinedFileModel
