import type { Faker, StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { slug } from '@stacksjs/strings'
import { schema } from '@stacksjs/validation/runtime'

const definition = {
  name: 'Category',
  table: 'categories',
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
      displayable: ['id', 'name', 'description', 'isActive', 'parentCategoryId', 'displayOrder'],
      searchable: ['name', 'description'],
      sortable: ['displayOrder', 'createdAt', 'updatedAt'],
      filterable: ['parentCategoryId', 'isActive'],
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
      uri: 'product-categories',
    },

    observe: true,
  },

  hasMany: ['Product'],

  // No `belongsToMany.posts` here. Post categories live in the CMS pivot
  // `categorizable_models`, whose `category_id` holds `categorizables` ids, so
  // the inverse belongs on Categorizable. Declaring it on this model made the
  // generator emit `category_id REFERENCES "categories"`, which rejected every
  // CMS category link once foreign keys were enforced (stacksjs/stacks#2593).

  attributes: {
    name: {
      order: 1,
      fillable: true,
      validation: {
        rule: schema.string().required().max(50) as StringValidatorType,
        message: {
          max: 'Name must have a maximum of 50 characters',
        },
      },
      factory: (faker: Faker): string => faker.commerce.department(),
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

    slug: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string().required() as StringValidatorType,
      },
      factory: (faker: Faker): string => slug(faker.commerce.department()),
    },

    imageUrl: {
      order: 3,
      fillable: true,
      validation: {
        rule: schema.string() as StringValidatorType,
      },
      factory: (faker: Faker): string => faker.image.url(),
    },

    isActive: {
      order: 4,
      fillable: true,
      validation: {
        rule: schema.boolean() as BooleanValidatorType,
      },
      factory: (): boolean => true,
    },

    parentCategoryId: {
      order: 5,
      fillable: true,
      validation: {
        // Another category's id, so a number like the id it points at. As a
        // string it was a text column, and joining it to categories.id failed
        // on PostgreSQL with "text = bigint" (stacksjs/stacks#3002).
        rule: schema.number() as NumberValidatorType,
      },
      factory: (): null => null, // Most categories won't have a parent
    },

    displayOrder: {
      order: 6,
      fillable: true,
      validation: {
        rule: schema.number().required() as NumberValidatorType,
      },
      factory: (faker: Faker): number => faker.number.int({ min: 1, max: 100 }),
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

const CategoryModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CategoryModel
