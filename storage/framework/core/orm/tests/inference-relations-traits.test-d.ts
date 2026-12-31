// eslint-disable-next-line pickier/no-import-dist
import { schema } from '../../validation/dist'
// eslint-disable-next-line pickier/no-import-dist
import { defineModel } from '../dist/define-model'

type Equal<TLeft, TRight> =
  (<T>() => T extends TLeft ? 1 : 2) extends
  (<T>() => T extends TRight ? 1 : 2)
    ? true
    : false
type Expect<T extends true> = T

const Mission = defineModel({
  name: 'Mission',
  table: 'missions',
  dashboard: { access: false, enabled: true },
  belongsTo: [
    'Farm',
    'TreatmentMap',
    { model: 'User', foreignKey: 'owner_id' },
  ],
  hasMany: { observations: 'Observation' },
  hasOne: ['Report'],
  belongsToMany: { assignees: { model: 'User' } },
  hasManyThrough: { events: { through: 'Observation', target: 'Event' } },
  hasOneThrough: { summary: { through: 'Report', target: 'Summary' } },
  attributes: {
    name: { fillable: true, validation: { rule: schema.string() } },
  },
})

const mission = Mission.find(1)

if (mission) {
  mission.assignees().syncWithoutDetaching([1, 3])
  mission.pivot('assignees').sync({ 1: {} })
  // @ts-expect-error only belongsToMany relations can write a pivot
  mission.pivot('observations')
}

const RecordRelations = defineModel({
  name: 'RecordRelations',
  table: 'record_relations',
  belongsTo: {
    farm: 'Farm',
    owner: { model: 'User', foreignKey: 'created_by' },
  },
  attributes: {
    label: { fillable: true, validation: { rule: schema.string() } },
  },
})

const TraitModel = defineModel({
  name: 'TraitModel',
  table: 'trait_models',
  primaryKey: 'record_id',
  traits: {
    useUuid: true,
    useTimestamps: true,
    useSoftDeletes: true,
    useAuth: true,
    billable: true,
  },
  attributes: {
    label: { fillable: true, validation: { rule: schema.string() } },
  },
})

const AliasTraitModel = defineModel({
  name: 'AliasTraitModel',
  table: 'alias_trait_models',
  traits: {
    timestampable: { createdAt: 'created_at', updatedAt: 'updated_at' },
    softDeletable: {},
  },
  attributes: {
    label: { fillable: true, validation: { rule: schema.string() } },
  },
})

const ExplicitTraitCollision = defineModel({
  name: 'ExplicitTraitCollision',
  table: 'explicit_trait_collisions',
  traits: { useTimestamps: true },
  attributes: {
    created_at: { type: 'date', fillable: true },
    updated_at: { type: 'date', fillable: true, nullable: true },
  },
})

const Minimal = defineModel({
  name: 'Minimal',
  table: 'minimals',
  attributes: {
    value: { fillable: true, validation: { rule: schema.string() } },
  },
})

const Polymorphic = defineModel({
  name: 'Polymorphic',
  table: 'polymorphics',
  morphOne: { heroImage: 'Image' },
  morphMany: { attachments: 'Attachment' },
  morphToMany: ['Tag'],
  morphedByMany: ['Post'],
  attributes: {
    label: { fillable: true, validation: { rule: schema.string() } },
  },
})

type MissionRow = NonNullable<Awaited<ReturnType<typeof Mission.find>>>
type FarmFk = Expect<Equal<MissionRow['farm_id'], number>>
type MultiwordFk = Expect<Equal<MissionRow['treatment_map_id'], number>>
type CustomFk = Expect<Equal<MissionRow['owner_id'], number>>

type RecordRow = NonNullable<Awaited<ReturnType<typeof RecordRelations.find>>>
type RecordFarmFk = Expect<Equal<RecordRow['farm_id'], number>>
type RecordCustomFk = Expect<Equal<RecordRow['created_by'], number>>

type TraitRow = NonNullable<Awaited<ReturnType<typeof TraitModel.find>>>
type CustomPrimaryKey = Expect<Equal<TraitRow['record_id'], number>>
type Uuid = Expect<Equal<TraitRow['uuid'], string>>
type CreatedAt = Expect<Equal<TraitRow['created_at'], string>>
type UpdatedAt = Expect<Equal<TraitRow['updated_at'], string | null>>
type DeletedAt = Expect<Equal<TraitRow['deleted_at'], string | null>>
type TwoFactorSecret = Expect<Equal<TraitRow['two_factor_secret'], string | null>>
type PublicKey = Expect<Equal<TraitRow['public_key'], string | null>>
type StripeId = Expect<Equal<TraitRow['stripe_id'], string | null>>

type AliasRow = NonNullable<Awaited<ReturnType<typeof AliasTraitModel.find>>>
type AliasCreatedAt = Expect<Equal<AliasRow['created_at'], string>>
type AliasUpdatedAt = Expect<Equal<AliasRow['updated_at'], string | null>>
type AliasDeletedAt = Expect<Equal<AliasRow['deleted_at'], string | null>>

type CollisionRow = NonNullable<Awaited<ReturnType<typeof ExplicitTraitCollision.find>>>
type ExplicitCreatedAtWins = Expect<Equal<CollisionRow['created_at'], Date>>
type ExplicitUpdatedAtWins = Expect<Equal<CollisionRow['updated_at'], Date | null>>

Mission.where('farm_id', 1)
Mission.where('treatment_map_id', 2)
Mission.where('owner_id', 3)
RecordRelations.where('created_by', 4)
TraitModel.where('record_id', 1)
TraitModel.where('uuid', 'uuid')
TraitModel.whereNull('deleted_at')
AliasTraitModel.whereNotNull('created_at')

Mission.with(
  'farm',
  'treatmentmap',
  'user',
  'observations',
  'report',
  'assignees',
  'events',
  'summary',
)
Mission.with('observations.author')
Mission.with(['farm', 'observations.author'])
Mission.with({ observations: q => q.limit(5) })
Mission.with('farm', { 'observations.author': q => q.orderByDesc('created_at') })

Polymorphic.with('heroImage', 'attachments', 'tag', 'post')

// @ts-expect-error belongsTo foreign keys are numeric
Mission.where('owner_id', '3')
// @ts-expect-error a custom primary key replaces id in the column union
TraitModel.where('id', 1)
// @ts-expect-error no undeclared relation names
Mission.with('comments')
// @ts-expect-error undeclared nested relation roots are rejected
Mission.with('comments.author')
// @ts-expect-error undeclared constrained relation keys are rejected
Mission.with({ comments: q => q.limit(5) })
// @ts-expect-error array relation names are lowercased
Mission.with('Farm')
// @ts-expect-error models without UUID traits do not expose uuid
Minimal.where('uuid', 'uuid')
// @ts-expect-error models without timestamp traits do not expose created_at
Minimal.where('created_at', 'now')
// @ts-expect-error models without soft deletes do not expose deleted_at
Minimal.whereNull('deleted_at')
// @ts-expect-error polymorphic relation names are derived from declarations
Polymorphic.with('image')

async function polymorphicCardinalityContracts(): Promise<void> {
  const model = await Polymorphic.with('heroImage', 'attachments', 'tag', 'post').firstOrFail()

  const heroImage = model.getRelation('heroImage')

  if (heroImage) {
    // @ts-expect-error morphOne is to-one
    heroImage.length
  }

  const attachments = model.getRelation('attachments')

  if (attachments) {
    const count: number = attachments.length
    void count
  }

  const tags = model.getRelation('tag')

  if (tags) {
    const count: number = tags.length
    void count
  }

  const posts = model.getRelation('post')

  if (posts) {
    const count: number = posts.length
    void count
  }
}

async function relationCardinalityContracts(): Promise<void> {
  const mission = await Mission.with(
    'farm',
    'observations',
    'report',
    'assignees',
    'events',
    'summary',
  ).firstOrFail()

  const farm = mission.getRelation('farm')

  if (farm) {
    // @ts-expect-error belongsTo is to-one
    farm.length
  }

  const observations = mission.getRelation('observations')

  if (observations) {
    const count: number = observations.length
    void count
  }

  const report = mission.getRelation('report')

  if (report) {
    // @ts-expect-error hasOne is to-one
    report.length
  }

  const assignees = mission.getRelation('assignees')

  if (assignees) {
    const count: number = assignees.length
    void count
  }

  const events = mission.getRelation('events')

  if (events) {
    const count: number = events.length
    void count
  }

  const summary = mission.getRelation('summary')

  if (summary) {
    // @ts-expect-error hasOneThrough is to-one
    summary.length
  }

  // @ts-expect-error only declared relations can be accessed
  mission.getRelation('missing')
}

void (0 as unknown as FarmFk)
void (0 as unknown as MultiwordFk)
void (0 as unknown as CustomFk)
void (0 as unknown as RecordFarmFk)
void (0 as unknown as RecordCustomFk)
void (0 as unknown as CustomPrimaryKey)
void (0 as unknown as Uuid)
void (0 as unknown as CreatedAt)
void (0 as unknown as UpdatedAt)
void (0 as unknown as DeletedAt)
void (0 as unknown as TwoFactorSecret)
void (0 as unknown as PublicKey)
void (0 as unknown as StripeId)
void (0 as unknown as AliasCreatedAt)
void (0 as unknown as AliasUpdatedAt)
void (0 as unknown as AliasDeletedAt)
void (0 as unknown as ExplicitCreatedAtWins)
void (0 as unknown as ExplicitUpdatedAtWins)
void relationCardinalityContracts
void polymorphicCardinalityContracts

const DisabledSoftDelete = defineModel({
  name: 'DisabledSoftDelete',
  table: 'disabled_soft_deletes',
  traits: { useSoftDeletes: false, softDeletable: false },
  attributes: { label: { type: 'string', fillable: true } },
})
const ObjectSoftDelete = defineModel({
  name: 'ObjectSoftDelete',
  table: 'object_soft_deletes',
  traits: { useSoftDeletes: { cascade: [] } },
  attributes: { label: { type: 'string', fillable: true } },
})
const FallbackSoftDeleteAlias = defineModel({
  name: 'FallbackSoftDeleteAlias',
  table: 'fallback_soft_delete_aliases',
  traits: { useSoftDeletes: false, softDeletable: true },
  attributes: { label: { type: 'string', fillable: true } },
})

function softDeleteStaticContracts() {
  const ordinaryPurge = Minimal.forceDelete(1)
  const deleted: Promise<boolean> = TraitModel.softDelete(1)
  const restored: Promise<boolean> = TraitModel.restore('1')
  const purged: Promise<boolean> = TraitModel.forceDelete(1)
  const objectRestored: Promise<boolean> = ObjectSoftDelete.restore(1)
  const aliasRestored: Promise<boolean> = AliasTraitModel.restore(1)
  const fallbackRestored: Promise<boolean> = FallbackSoftDeleteAlias.restore(1)
  // @ts-expect-error static restore accepts an ID, not a row object
  TraitModel.restore({ id: 1 })
  // @ts-expect-error static force-delete requires an ID
  TraitModel.forceDelete()
  // @ts-expect-error a disabled trait supplies no restore static
  DisabledSoftDelete.restore(1)
  // @ts-expect-error a model without the trait supplies no restore static
  Minimal.restore(1)
  void [ordinaryPurge, deleted, restored, purged, objectRestored, aliasRestored, fallbackRestored]
}

void softDeleteStaticContracts

type RestoreReturnIsBoolean = Expect<Equal<ReturnType<typeof TraitModel.restore>, Promise<boolean>>>
type RestoreIdIsScalar = Expect<Equal<Parameters<typeof TraitModel.restore>[0], number | string>>
type AliasRestoreReturnIsBoolean = Expect<Equal<ReturnType<typeof AliasTraitModel.restore>, Promise<boolean>>>
void (0 as unknown as RestoreReturnIsBoolean)
void (0 as unknown as RestoreIdIsScalar)
void (0 as unknown as AliasRestoreReturnIsBoolean)

// stacksjs/stacks#3669: every query chain and static read/write on a
// belongsToMany model returns the same pivot-augmented record type as find().
function belongsToManyRecordConsistency(): void {
  type Build = NonNullable<ReturnType<typeof Mission.find>>

  function fromWhereIn(): Build | null {
    return Mission.whereIn('name', ['alpha', 'beta']).orderBy('id', 'desc').first() ?? null
  }

  function fromWhereTwoArg(): Build | null {
    return Mission.where('owner_id', 1).first() ?? null
  }

  function fromWhereThreeArg(): Build | null {
    return Mission.where('id', '>', 5).where('name', 'in', ['alpha', 'beta']).firstOrFail()
  }

  function fromOrderByGet(): Build[] {
    return Mission.orderBy('id', 'desc').get()
  }

  function fromDynamicWhere(): Build | null {
    return Mission.whereName('alpha').last() ?? null
  }

  function fromWhereGroupAndWhen(): Build | null {
    return Mission.query()
      .whereGroup(q => q.where('owner_id', 1))
      .when(true, q => q.limit(1))
      .sole()
  }

  function fromWithAndSelect(): void {
    const withRel: Build = Mission.with('assignees').firstOrFail()
    withRel.assignees().syncWithoutDetaching([1])
    withRel.pivot('assignees').detach([1])

    const selected = Mission.select('id', 'name').first()

    if (selected) {
      const selectedName: string = selected.name
      selected.assignees().attach([2])
      selected.pivot('assignees').toggle([2])
      void selectedName
    }
  }

  function fromOtherStatics(): void {
    const many: Build[] = Mission.findMany([1, 2])
    const last: Build | undefined = Mission.last()
    const created: Build = Mission.firstOrCreate({ name: 'a' })
    const upserted: Build = Mission.updateOrCreate({ name: 'a' }, { name: 'b' })
    const updated: Build | undefined = Mission.update(1, { name: 'c' })
    const forceUpdated: Build | undefined = Mission.forceUpdate(1, { name: 'd' })
    const forceCreated: Build = Mission.forceCreate({ name: 'e' })
    const page: Build[] = Mission.paginate().data
    const simplePage: Build[] = Mission.simplePaginate().data
    const cursorPage: Build[] = Mission.cursorPaginate().data
    const chainedPage: Build[] = Mission.where('owner_id', 1).paginate().data
    const chainedSimple: Build[] = Mission.where('owner_id', 1).simplePaginate().data
    const chainedCursor: Build[] = Mission.where('owner_id', 1).cursorPaginate().data
    void [many, last, created, upserted, updated, forceUpdated, forceCreated, page, simplePage, cursorPage, chainedPage, chainedSimple, chainedCursor]
  }

  // Overloads and column narrowing must stay intact on belongsToMany models.
  // @ts-expect-error three-arg static where rejects wrong value type
  Mission.where('id', '>', '5')
  // @ts-expect-error chained whereIn rejects wrong value type
  Mission.where('owner_id', 1).whereIn('owner_id', ['3'])
  // @ts-expect-error non-belongsToMany relation rejected on chained record
  Mission.where('owner_id', 1).first()?.pivot('observations')

  // Exact equality (not just one-way assignability) between find() and chains.
  const chainedFirst = Mission.whereIn('name', ['alpha', 'beta'] as const).orderBy('id', 'desc').first()
  const chainedGet = Mission.orderBy('id', 'desc').get()
  type ChainFirstMatchesFind = Expect<Equal<NonNullable<typeof chainedFirst>, Build>>
  type ChainGetMatchesFind = Expect<Equal<(typeof chainedGet)[number], Build>>
  type LastMatchesFind = Expect<Equal<NonNullable<ReturnType<typeof Mission.last>>, Build>>
  type FindManyMatchesFind = Expect<Equal<ReturnType<typeof Mission.findMany>[number], Build>>
  type PaginateMatchesFind = Expect<Equal<ReturnType<typeof Mission.paginate>['data'][number], Build>>
  type SimplePaginateMatchesFind = Expect<Equal<ReturnType<typeof Mission.simplePaginate>['data'][number], Build>>
  type CursorPaginateMatchesFind = Expect<Equal<ReturnType<typeof Mission.cursorPaginate>['data'][number], Build>>
  void (0 as unknown as ChainFirstMatchesFind)
  void (0 as unknown as ChainGetMatchesFind)
  void (0 as unknown as LastMatchesFind)
  void (0 as unknown as FindManyMatchesFind)
  void (0 as unknown as PaginateMatchesFind)
  void (0 as unknown as SimplePaginateMatchesFind)
  void (0 as unknown as CursorPaginateMatchesFind)

  // Models without belongsToMany must not gain a pivot accessor.
  const plain = Minimal.where('value', 'x').first()

  if (plain) {
    // @ts-expect-error Minimal has no belongsToMany relation
    plain.pivot
  }

  void [fromWhereIn, fromWhereTwoArg, fromWhereThreeArg, fromOrderByGet, fromDynamicWhere, fromWhereGroupAndWhen, fromWithAndSelect, fromOtherStatics]
}

void belongsToManyRecordConsistency

const ArrayPivotAsyncModel = defineModel({
  name: 'ArrayPivotAsyncModel',
  table: 'array_pivot_async_models',
  belongsToMany: ['Tag'],
  traits: { useSoftDeletes: true },
  attributes: {
    title: { fillable: true, validation: { rule: schema.string() } },
  },
})

async function arrayPivotAsyncConsistency(): Promise<void> {
  type Row = NonNullable<ReturnType<typeof ArrayPivotAsyncModel.find>>
  const fromChain = ArrayPivotAsyncModel.whereIn('title', ['a', 'b']).first()
  const created = await ArrayPivotAsyncModel.create({ title: 'a' })
  const updated = await ArrayPivotAsyncModel.update(1, { title: 'b' })
  type ChainEqualsFind = Expect<Equal<NonNullable<typeof fromChain>, Row>>
  type CreateEqualsFind = Expect<Equal<typeof created, Row>>
  type UpdateEqualsFind = Expect<Equal<NonNullable<typeof updated>, Row>>
  void (0 as unknown as ChainEqualsFind)
  void (0 as unknown as CreateEqualsFind)
  void (0 as unknown as UpdateEqualsFind)
  created.tag().sync([1])
  fromChain?.pivot('tag').attach([2])
}

void arrayPivotAsyncConsistency
