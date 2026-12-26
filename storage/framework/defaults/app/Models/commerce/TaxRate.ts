import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, DoubleValidatorType, InferredEnumValidator, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'TaxRate',
  table: 'tax_rates',
  primaryKey: 'id',
  autoIncrement: true,

  // A reference table: no row here has a per-caller owner, so there is nothing
  // to scope by and writes are an administrative concern gated by `middleware`.
  // Declared rather than left silent so `security.api.rowScoping: 'deny'` can
  // tell "considered" from "nobody thought about it" (stacksjs/stacks#2375).
  ownership: false,

  traits: {
    useUuid: true,
    useTimestamps: true,
    useSearch: {
      displayable: ['id', 'name', 'rate', 'type', 'country', 'region', 'status', 'isDefault'],
      searchable: ['name', 'country', 'region'],
      sortable: ['name', 'rate', 'status', 'createdAt', 'updatedAt'],
      filterable: ['status', 'isDefault'],
    },

    useSeeder: {
      count: 5,
    },

    useApi: {
      // Public catalog: anyone may browse, and only an admin may write. The
      // rows belong to the store, so `auth` alone let any signed-in customer
      // change them. Reads are declared because the trait defaults both sides
      // to `auth` (stacksjs/stacks#2224).
      middleware: { read: [], write: ['auth', 'role:admin'] },
      uri: 'tax-rates',
    },

    observe: true,
  },

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
        message: {
          max: 'Name must have a maximum of 255 characters',
        },
      },
      factory: (faker: Faker): string => faker.commerce.productName(),
    },

    /** Percent. A `double`: a `number` rule is an integer column, and 9.5 was charged as 10 on Postgres and MySQL. */
    rate: {
      order: 2,
      fillable: true,
      validation: {
        rule: schema.double().required().min(0).max(100) as DoubleValidatorType,
        message: {
          min: 'Rate must be greater than or equal to 0',
          max: 'Rate must be less than or equal to 100',
        },
      },
      factory: (faker: Faker): number => faker.number.float({ min: 0, max: 25, fractionDigits: 2 }),
    },

    type: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Type must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['VAT', 'GST', 'Sales Tax', 'Customs Duty']),
    },

    country: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Country must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.location.country(),
    },

    region: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.enum(['North America', 'South America', 'Europe', 'Asia', 'Africa', 'Oceania', 'Antarctica']) as InferredEnumValidator<'North America' | 'South America' | 'Europe' | 'Asia' | 'Africa' | 'Oceania' | 'Antarctica'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['North America', 'South America', 'Europe', 'Asia', 'Africa', 'Oceania', 'Antarctica']),
    },

    status: {
      default: 'active',
      order: 6,
      fillable: true,
      validation: {
        rule: schema.enum(['active', 'inactive']) as InferredEnumValidator<'active' | 'inactive'>,
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['active', 'inactive']),
    },

    isDefault: {
      default: false,
      order: 7,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (): boolean => false,
    },

    /**
     * A stable name for this component, for code to reference.
     *
     * `name` is what an operator reads and edits in the dashboard, so it is
     * the wrong thing for an application to branch on — renaming "State sales
     * tax" to "Sales tax (CA)" should not change what gets charged. A code is
     * the identifier that survives the rename.
     *
     * Free-form on purpose. What counts as a component differs by
     * jurisdiction: `vat`, `gst`, `excise`, `city`, `eco-fee`.
     */
    code: {
      order: 8,
      fillable: true,
      default: '',
      validation: {
        rule: schema.string().max(64) as StringValidatorType,
        message: {
          max: 'Code must have a maximum of 64 characters',
        },
      },
      factory: (faker: Faker): string => faker.helpers.arrayElement(['vat', 'gst', 'sales', 'excise', 'city']),
    },

    /**
     * Whether a qualifying exemption removes this component.
     *
     * Most places tax in parts, and an exemption usually lifts some of them
     * and not others: groceries escape VAT but not a deposit levy, and a
     * Californian medical cannabis patient is exempt from sales tax while
     * still paying excise and the city's business tax. Modelling tax as one
     * blended number cannot say that, so an app either over-charges the
     * exempt customer or under-collects tax it owes.
     *
     * What *qualifies* is the application's business — a card, a resale
     * certificate, a charity registration. This only records that the
     * component is the kind that can be lifted.
     */
    exemptible: {
      order: 9,
      fillable: true,
      default: false,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (): boolean => false,
    },
  },

  dashboard: {
    highlight: true,
  },
} as const

const TaxRateModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default TaxRateModel
