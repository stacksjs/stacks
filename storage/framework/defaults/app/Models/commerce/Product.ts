import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { slug } from '@stacksjs/strings'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Product',
  table: 'products',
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
      displayable: ['id', 'name', 'description', 'price', 'categoryId', 'isAvailable', 'inventoryCount'],
      searchable: ['name', 'description', 'categoryId'],
      sortable: ['price', 'createdAt', 'updatedAt', 'inventoryCount', 'preparationTime'],
      filterable: ['categoryId', 'isAvailable', 'allergens'],
    },

    useSeeder: {
      count: 10,
    },

    useApi: {
      // Public catalog: anyone may browse, and only an admin may write. The
      // rows belong to the store, so `auth` alone let any signed-in customer
      // change them. Reads are declared because the trait defaults both sides
      // to `auth` (stacksjs/stacks#2224).
      middleware: { read: [], write: ['auth', 'role:admin'] },
      uri: 'products',
    },

    observe: true,
  },

  belongsTo: ['Category', 'Manufacturer'],

  hasMany: ['Review', 'ProductUnit', 'ProductVariant', 'LicenseKey', 'WaitlistProduct', 'Coupon'],

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(100) as StringValidatorType,
        message: {
          max: 'Name must have a maximum of 100 characters',
        },
      },
      factory: (faker: Faker): string => faker.commerce.productName(),
    },

    // The storefront's address for a product: /products/{slug}, and what a
    // cart line keeps in product_sku (stacksjs/stacks#3005).
    slug: {
      order: 1,
      unique: true,
      fillable: true,
      validation: {
        rule: schema.string().required().max(255) as StringValidatorType,
      },
      factory: (_faker: Faker, attributes: Readonly<Record<string, unknown>>): string => slug(String(attributes.name)),
    },

    description: {
      order: 2,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.commerce.productDescription(),
    },

    price: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
        message: {
          min: 'Price must be at least 1',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 100, max: 10000 }),
    },

    imageUrl: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
        message: {
          string: 'Image URL must be a string',
        },
      },
      factory: (faker: Faker): string => faker.image.url(),
    },

    isAvailable: {
      order: 5,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (): boolean => true,
    },

    inventoryCount: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().min(0) as NumberValidatorType,
        message: {
          min: 'Inventory count must be at least 0',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 0, max: 100 }),
    },

    preparationTime: {
      order: 8,
      fillable: true,
      validation: {
        rule: schema.number().required().min(1) as NumberValidatorType,
        message: {
          min: 'Preparation time must be at least 1 minute',
        },
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 60 }),
    },

    allergens: {
      order: 9,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => {
        const possibleAllergens = ['Gluten', 'Dairy', 'Nuts', 'Soy', 'Eggs', 'Fish', 'Shellfish']
        const count = faker.number.int({ min: 0, max: 3 })
        const allergens = faker.helpers.arrayElements(possibleAllergens, count)
        return JSON.stringify(allergens)
      },
    },

    nutritionalInfo: {
      order: 10,
      fillable: true,
      type: 'text',
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => {
        return JSON.stringify({
          calories: faker.number.int({ min: 50, max: 800 }),
          fat: faker.number.float({ min: 0, max: 50 }),
          protein: faker.number.float({ min: 0, max: 30 }),
          carbs: faker.number.float({ min: 0, max: 100 }),
        })
      },
    },
  },

  dashboard: {
    highlight: true,
    // An address that leads to a picture: shown as one.
    fields: {
      imageUrl: { format: 'image' },
    },
  },
} as const

const ProductModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default ProductModel
