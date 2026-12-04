# Model Seeding and Built-in Model Categories

Disclosed reference for `stacks-models`. Return to [SKILL.md](../SKILL.md) for the core workflow and rules.

## Contents

- Seeding
- Built-in models by category

## Seeding

Seed data is declared on the model, through the `useSeeder` trait plus the
per-attribute `factory` functions:

```ts
traits: {
  useSeeder: {
    count: 20,
    // Optional: pin specific rows over the generated ones. Keys use the
    // model's camelCase attribute names.
    fixtures: [
      { name: 'Flagship Widget', status: 'published' },
    ],
  },
},
```

A factory receives `faker`, the attributes generated above it, and a context
whose `pick(model, column = 'id')` resolves to a value from a row that already
exists. Use it for a column whose valid values another row decides, such as a
polymorphic `subject_id`, which `belongsTo` cannot express because its foreign
key would forbid most of the values. List every model a factory picks from in
`useSeeder.after` so it seeds first:

```ts
traits: { useSeeder: { count: 30, after: ['Issue', 'PullRequest'] } },
attributes: {
  subjectType: { required: true, factory: faker => faker.helpers.arrayElement(['Issue', 'PullRequest']) },
  subjectId: { required: true, factory: (faker, { subjectType }, { pick }) => pick(subjectType) },
},
```

A pick that cannot be satisfied (no rows yet, or the model seeds later and is
missing from `after`) fails that model with the fix in its message, and so does
a factory that leaves a required column `null`. Neither invents a value
(#2951).

`buddy seed` walks every model carrying the trait and fills its table from the
attribute factories. Model fixture data needs no separate seeder or registration.
Idempotent application bootstrap work can live in `database/seeders` as a
default-exported class extending `Seeder` from `@stacksjs/database`. Buddy runs
those application seeders after the model factories.

```bash
buddy seed                       # every model with a useSeeder trait
buddy seed --fresh               # truncate each table first
buddy seed --only Product,Review # just these models
buddy seed --except User         # everything but these
buddy seed --include-defaults    # framework built-ins too
```

A model with no `useSeeder` trait is never seeded. Auth and OAuth models are
skipped on a non-fresh database so re-seeding cannot invalidate live sessions -
pass `--allow-protected` to override. A `belongsTo` to `User`, `Team` or `Customer` is
filled only from accounts the same run seeded (never a pre-existing, possibly real one);
`--attach-accounts` lifts that on a scratch database. Composite `unique: true` indexes are
honoured: fewer rows are seeded rather than a duplicate combination.

## Built-in models by category

The ones below are worth knowing by name. They are a selection, not the set:
`storage/framework/defaults/app/Models/` holds 117, and that directory is the
authority. This section said "All 62 built-in models by category" while
listing fewer than that against 102 on disk, so an agent reading to the end
had no way to tell it was short.

No count of what this section itself lists, deliberately - that number is
maintained by hand, drifts the moment anyone adds a bullet, and is the same
habit that produced the "All 62". The total above is pinned by
`buddy docs:agent-counts`.

Run `rg --files storage/framework/defaults/app/Models app/Models` for definitions
and inspect the model registry for the runtime selection. `buddy list` lists
commands, not a project's resolved models.

### Users & Auth
- **User** - name, email, password | traits: useAuth(passkey), useUuid, useTimestamps, useSocials(github) | hasOne: Subscriber, Driver, Author | hasMany: PersonalAccessToken, Customer
- **Author** - name, email | belongsTo: User | hasMany: Post
- **Customer** - name, email, phone, totalSpent, lastOrder, status, avatar | belongsTo: User | hasMany: Order, GiftCard, Review, Payment
- **Driver** - name, phone, vehicleNumber, license, status | belongsTo: User | hasMany: DeliveryRoute
- **Subscriber** - email, status, source | belongsTo: User | hasMany: SubscriberEmail

### Content
- **Post** - title, content, poster, excerpt, views, publishedAt, status, isFeatured | belongsTo: Author | traits: categorizable, taggable, commentable | seeder: 20
- **Page** - similar to Post with taggable, categorizable
- **Comment** - author info, approval, content fields
- **Tag** - name(unique), slug(unique), description, postCount, color | seeder: 15
- **Category** - name, description, slug, imageUrl, isActive, parentCategoryId, displayOrder | hasMany: Product | seeder: 10

### Commerce (20+ models)
- **Product** - name(max100), description, price(min1), imageUrl, isAvailable, inventoryCount, preparationTime, allergens(JSON), nutritionalInfo(JSON) | belongsTo: Category, Manufacturer | hasMany: Review, ProductUnit, ProductVariant, LicenseKey, WaitlistProduct, Coupon | seeder: 10, dashboard: highlighted
- **ProductVariant** - variant, type, options, status, sku (unique per product), price / compareAtPrice (minor units, null price inherits the product's), inventoryCount (null = untracked) | belongsTo: Product | seeder: 50
- **ProductUnit** - unit-specific pricing
- **Cart** - status(active|abandoned|converted|expired), totalItems, subtotal, taxAmount, discountAmount, total, expiresAt, currency(USD), notes | hasMany: CartItem | belongsTo: Customer, Coupon
- **CartItem** - quantity(min1), unitPrice, totalPrice, taxRate, taxAmount, discountPercentage, productName, productSku | belongsTo: Cart
- **Order** - status, totalAmount, taxAmount, discountAmount, deliveryFee, tipAmount, orderType(DINE_IN|TAKEOUT|DELIVERY), deliveryAddress, specialInstructions | hasMany: OrderItem, Payment | belongsTo: Customer, Coupon | observe: true | seeder: 20
- **OrderItem** - quantity(min1), price(min0), specialInstructions | belongsTo: Order, Product
- **Coupon** - code(unique), discountType(fixed_amount|percentage), discountValue, minOrderAmount, usageLimit, usageCount, startDate, endDate | seeder: 15
- **GiftCard** - code(unique), initialBalance, currentBalance, currency, status, recipientEmail, isDigital, isReloadable, expiryDate | seeder: 20
- **Manufacturer** - manufacturer info
- **Review** - rating(1-5), title, content(max2000), isVerifiedPurchase, isApproved, isFeatured, helpfulVotes, unhelpfulVotes | belongsTo: Product, Customer | seeder: 50

### Shipping & Delivery
- **ShippingMethod**, **ShippingRate** (weightFrom, weightTo, rate), **ShippingZone**
- **DeliveryRoute** - driver, vehicle, stops, totalDistance | belongsTo: Driver
- **DigitalDelivery** - name, downloadLimit, expiryDays, automaticDelivery
- **LicenseKey** - key(XXXX-XXXX-XXXX-XXXX-XXXX), template, expiryDate, status

### Payments & Financial
- **Payment** - amount, method(creditCard|debitCard|paypal|...), status(pending|completed|failed|refunded), currency, transactionId(unique) | belongsTo: Order, Customer | seeder: 50
- **PaymentMethod**, **PaymentProduct**, **PaymentTransaction**
- **Subscription** - type, providerId, providerStatus, unitPrice
- **Transaction** - standard transaction tracking
- **TaxRate** - name, rate(0-100), type(VAT|GST|Sales Tax|Customs Duty), country, region, isDefault

### Engagement & Marketing
- **Notification** - type, channel, recipient, subject, body, status(pending|sent|delivered|failed|read) | belongsTo: User | seeder: 30
- **Campaign** - name, type(email|sms|push|social|multi-channel), status, audienceSize, openRate, clickRate, budget | seeder: 10
- **Activity** - type, description, subjectType, subjectId, causer, properties(JSON), ipAddress | belongsTo: User | seeder: 50
- **EmailList**, **SocialPost**, **LoyaltyPoint** (walletId, points, source, expiryDate), **LoyaltyReward**

### System
- **Job** - queue, payload, attempts, available_at, reserved_at | seeder: 15
- **FailedJob** - failed background jobs
- **Error** - type, message, stack, status, additionalInfo | seeder: 10
- **Log** - application logs
- **Request** - method, path, statusCode, durationMs, ipAddress, memoryUsage, userAgent, errorMessage | seeder: 50
- **Websocket** - connection tracking
- **PrintDevice** - name, location, terminal, lastPing, printCount, isActive
- **WaitlistProduct**, **WaitlistRestaurant** - waitlist tracking
- **Receipt** - receipt records
