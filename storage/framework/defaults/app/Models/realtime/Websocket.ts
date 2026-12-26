import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { InferredEnumValidator, StringValidatorType, UnixValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Websocket',
  table: 'websockets',
  primaryKey: 'id',
  autoIncrement: true,

  // An infrastructure table: rows are written by the system, not on behalf of a
  // caller, so no row has a per-caller owner to scope by. Writes are gated by
  // `middleware` instead. Declared rather than left silent (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useTimestamps: true,
    useSeeder: {
      count: 20,
    },
    useApi: {
      uri: 'websockets',
      routes: ['index', 'store', 'show'],
      // An operations log, about everyone: no caller has rows of their own in it.
      middleware: ['auth', 'role:admin'],
    },
    observe: true,
  },

  attributes: {
    type: {
      required: true,
      order: 1,
      fillable: true,
      validation: {
        rule: schema.enum(['disconnection', 'error', 'success']) as InferredEnumValidator<'disconnection' | 'error' | 'success'>,
        message: {
          enum: 'Type must be one of: disconnection, error, success',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['success', 'success', 'success', 'disconnection', 'error']),
    },

    socket: {
      required: true,
      order: 2,
      fillable: true,
      validation: {
        rule: schema.string().min(1).max(255) as StringValidatorType,
        message: {
          min: 'Socket identifier must be provided',
          max: 'Socket identifier must not exceed 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.string.alphanumeric(20),
    },

    details: {
      required: true,
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().min(1).max(1000) as StringValidatorType,
        message: {
          min: 'Details must be provided',
          max: 'Details must not exceed 1000 characters',
        },
      },
      factory: (faker: Faker): string => faker.lorem.sentence(),
    },

    time: {
      required: true,
      order: 4,
      fillable: true,
      validation: {
        // A Unix timestamp in milliseconds, so a bigint column: `number()`
        // generated a 32-bit integer that Date.now() overflows on PostgreSQL
        // and MySQL (stacksjs/stacks#2996).
        rule: schema.unix() as UnixValidatorType,
        message: {
          unix: 'Time must be a valid timestamp',
        },
      },
      factory: (faker: Faker): number => faker.date.recent().getTime(),
    },
  },
} as const

const WebsocketModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default WebsocketModel
