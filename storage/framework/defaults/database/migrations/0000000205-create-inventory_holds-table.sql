-- qb:generated
-- Checkout inventory stock-hold reservations for `@stacksjs/commerce`.
CREATE TABLE IF NOT EXISTS inventory_holds (
  id VARCHAR(64) PRIMARY KEY,
  cart_id VARCHAR(128) NOT NULL,
  product_id INTEGER NOT NULL,
  quantity INTEGER NOT NULL,
  status VARCHAR(32) NOT NULL DEFAULT 'active',
  expires_at BIGINT NOT NULL,
  created_at BIGINT NOT NULL,
  updated_at BIGINT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_inventory_holds_product_status_expires ON inventory_holds(product_id, status, expires_at);
CREATE INDEX IF NOT EXISTS idx_inventory_holds_cart_id ON inventory_holds(cart_id);
