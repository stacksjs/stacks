import type { StacksModelStatic } from '@stacksjs/orm'
import type { BooleanValidatorType, NumberValidatorType, StringValidatorType } from '@stacksjs/validation/runtime'
import { defineModel } from '@stacksjs/orm'
import { schema } from '@stacksjs/validation/runtime'

// The CMS catalogue already exists in categorizables. Commerce's Category
// model owns a different table and its IDs cannot be used by this pivot.
const definition = {
  name: 'Categorizable',
  table: 'categorizables',
  primaryKey: 'id',
  autoIncrement: true,
  ownership: false,
  traits: { useTimestamps: true },
  indexes: [
    // Scoped by owner (UNSCOPED_OWNER_ID = 0 for CMS catalogue rows), matching
    // traitTableIndexSql() so multiple owners can share a category slug while
    // catalogue rows stay unique per model type.
    { name: 'categorizables_owner_slug_unique', columns: ['categorizable_type', 'categorizable_id', 'slug'], unique: true },
  ],
  // The inverse of Post.belongsToMany.categories, mirroring Tag.belongsToMany.posts.
  // It lives here because this model owns the ids `category_id` stores, and the
  // declaring model's table is what the generator references for `foreignKey`.
  belongsToMany: {
    posts: {
      model: 'Post',
      table: 'categorizable_models',
      foreignKey: 'category_id',
      relatedKey: 'categorizable_id',
      pivot: {
        columns: {
          categorizable_type: { default: 'posts' },
        },
        timestamps: true,
        uniques: [['category_id', 'categorizable_id', 'categorizable_type']],
      },
    },
  },
  attributes: {
    name: {
      required: true,
      fillable: true,
      validation: { rule: schema.string() as StringValidatorType },
    },
    slug: {
      required: true,
      fillable: true,
      validation: { rule: schema.string() as StringValidatorType },
    },
    description: {
      required: false,
      nullable: true,
      fillable: true,
      type: 'text',
      validation: { rule: schema.string() as StringValidatorType },
    },
    isActive: {
      required: true,
      fillable: true,
      default: true,
      validation: { rule: schema.boolean() as BooleanValidatorType },
    },
    categorizableId: {
      // Runtime trait-table setup adds this column to older catalogues.
      // Zero denotes a catalogue entry with no individual owner.
      type: 'integer',
      required: true,
      fillable: true,
      default: 0,
      validation: { rule: schema.number().integer().min(0) as NumberValidatorType },
    },
    categorizableType: {
      required: true,
      fillable: true,
      validation: { rule: schema.string() as StringValidatorType },
    },
  },
} as const

const CategorizableModel: StacksModelStatic<typeof definition> = defineModel(definition)

export default CategorizableModel
