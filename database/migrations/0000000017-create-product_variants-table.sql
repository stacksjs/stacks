-- qb:generated
CREATE TABLE IF NOT EXISTS "product_variants" (
  "id" INTEGER PRIMARY KEY AUTOINCREMENT,
  "variant" TEXT,
  "type" TEXT,
  "description" TEXT,
  "options" TEXT,
  "status" TEXT CHECK ("status" IN ('active', 'inactive', 'draft')),
  "product_id" INTEGER,
  "created_at" TEXT not null default CURRENT_TIMESTAMP,
  "updated_at" TEXT
);