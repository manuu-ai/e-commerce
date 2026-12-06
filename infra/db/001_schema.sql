-- One schema + one least-privilege role per service. No role can see another schema (no USAGE grant, search_path pinned).
-- Run only by the migration role (CI / deploy), never by the application.
DO $$ DECLARE r text; BEGIN
  FOREACH r IN ARRAY ARRAY['catalog_svc','orders_svc','payments_svc','identity_svc','email_svc','analytics_svc'] LOOP
    IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r) THEN EXECUTE format('CREATE ROLE %I LOGIN PASSWORD %L', r, 'dev_' || r); END IF;
  END LOOP;
END $$;
ALTER ROLE catalog_svc SET search_path = catalog;
ALTER ROLE orders_svc SET search_path = orders;
ALTER ROLE payments_svc SET search_path = payments;
ALTER ROLE identity_svc SET search_path = identity;
ALTER ROLE email_svc SET search_path = email;
ALTER ROLE analytics_svc SET search_path = analytics;
REVOKE ALL ON SCHEMA public FROM PUBLIC;

CREATE SCHEMA catalog AUTHORIZATION catalog_svc;
CREATE SCHEMA orders AUTHORIZATION orders_svc;
CREATE SCHEMA payments AUTHORIZATION payments_svc;
CREATE SCHEMA identity AUTHORIZATION identity_svc;
CREATE SCHEMA email AUTHORIZATION email_svc;
CREATE SCHEMA analytics AUTHORIZATION analytics_svc;

-- ===== catalog =====
SET ROLE catalog_svc;
CREATE TABLE catalog.collections (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), name text NOT NULL, slug text UNIQUE NOT NULL);
CREATE TABLE catalog.products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), collection_id uuid REFERENCES catalog.collections(id), name text NOT NULL, slug text UNIQUE NOT NULL,
  description text NOT NULL DEFAULT '', image_url text, active boolean NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE catalog.variants (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), product_id uuid NOT NULL REFERENCES catalog.products(id) ON DELETE CASCADE,
  sku text UNIQUE NOT NULL, size text NOT NULL, colour text NOT NULL, price_cents integer NOT NULL CHECK (price_cents >= 0), currency char(3) NOT NULL DEFAULT 'USD',
  UNIQUE (product_id, size, colour));
CREATE TABLE catalog.inventory (variant_id uuid PRIMARY KEY REFERENCES catalog.variants(id) ON DELETE CASCADE,
  on_hand integer NOT NULL CHECK (on_hand >= 0), reserved integer NOT NULL DEFAULT 0 CHECK (reserved >= 0), low_threshold integer NOT NULL DEFAULT 5,
  CHECK (reserved <= on_hand));
CREATE TABLE catalog.reservations (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id text NOT NULL, user_id text NOT NULL, variant_id uuid NOT NULL REFERENCES catalog.variants(id),
  qty integer NOT NULL CHECK (qty > 0), status text NOT NULL CHECK (status IN ('active','committed','released','expired','restocked')),
  expires_at timestamptz NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), UNIQUE (order_id, variant_id));
CREATE INDEX ON catalog.reservations (status, expires_at);
CREATE TABLE catalog.outbox (id bigserial PRIMARY KEY, event_id uuid UNIQUE NOT NULL, topic text NOT NULL, key text NOT NULL, body text NOT NULL, published_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE catalog.processed_events (event_id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
RESET ROLE;

-- ===== orders =====
SET ROLE orders_svc;
CREATE TABLE orders.orders (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), user_id text NOT NULL, email text NOT NULL,
  status text NOT NULL CHECK (status IN ('PENDING','PAID','PROCESSING','SHIPPED','DELIVERED','CANCELLED','REFUND_REQUESTED','REFUNDED')),
  subtotal_cents integer NOT NULL, discount_cents integer NOT NULL DEFAULT 0, total_cents integer NOT NULL CHECK (total_cents >= 0), currency char(3) NOT NULL,
  coupon_code text, payment_id text, address jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX ON orders.orders (user_id, created_at DESC);
CREATE INDEX ON orders.orders (status, created_at);
CREATE TABLE orders.order_items (order_id uuid NOT NULL REFERENCES orders.orders(id), variant_id text NOT NULL, product_name text NOT NULL, sku text NOT NULL,
  qty integer NOT NULL CHECK (qty > 0), unit_price_cents integer NOT NULL, PRIMARY KEY (order_id, variant_id));
CREATE TABLE orders.order_events (id bigserial PRIMARY KEY, order_id uuid NOT NULL REFERENCES orders.orders(id), from_status text, to_status text NOT NULL, reason text, actor text, source_event_id text, at timestamptz NOT NULL DEFAULT now());
CREATE TABLE orders.coupons (code text PRIMARY KEY, percent_off integer NOT NULL CHECK (percent_off BETWEEN 1 AND 100), expires_at timestamptz, max_uses integer NOT NULL CHECK (max_uses > 0), used integer NOT NULL DEFAULT 0 CHECK (used >= 0));
CREATE TABLE orders.coupon_redemptions (code text NOT NULL, order_id uuid NOT NULL UNIQUE, PRIMARY KEY (code, order_id));
CREATE TABLE orders.idempotency_keys (key text NOT NULL, user_id text NOT NULL, scope text NOT NULL, body_hash text NOT NULL, response jsonb, created_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (scope, user_id, key));
CREATE TABLE orders.quarantine (id bigserial PRIMARY KEY, event_id text, order_id text, reason text NOT NULL, event jsonb, at timestamptz NOT NULL DEFAULT now());
CREATE TABLE orders.outbox (id bigserial PRIMARY KEY, event_id uuid UNIQUE NOT NULL, topic text NOT NULL, key text NOT NULL, body text NOT NULL, published_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE orders.processed_events (event_id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
RESET ROLE;

-- ===== payments =====
SET ROLE payments_svc;
CREATE TABLE payments.payments (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), order_id text NOT NULL, user_id text NOT NULL, provider text NOT NULL, provider_ref text UNIQUE,
  amount_cents integer NOT NULL CHECK (amount_cents >= 0), currency char(3) NOT NULL,
  status text NOT NULL CHECK (status IN ('requires_payment','captured','failed','canceled','mismatch')),
  captured_cents integer NOT NULL DEFAULT 0, refunded_cents integer NOT NULL DEFAULT 0, idempotency_key text UNIQUE NOT NULL, body_hash text NOT NULL, client_secret text,
  created_at timestamptz NOT NULL DEFAULT now(), CHECK (refunded_cents <= captured_cents));
CREATE INDEX ON payments.payments (order_id);
CREATE TABLE payments.refunds (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), payment_id uuid NOT NULL REFERENCES payments.payments(id), amount_cents integer NOT NULL CHECK (amount_cents > 0),
  status text NOT NULL CHECK (status IN ('pending','succeeded','failed')), idempotency_key text UNIQUE NOT NULL, body_hash text NOT NULL, restock boolean NOT NULL DEFAULT true, provider_ref text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE payments.webhook_events (provider_event_id text PRIMARY KEY, provider text NOT NULL, type text NOT NULL, raw text NOT NULL, outcome text, received_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE payments.reconcile_reports (id bigserial PRIMARY KEY, ran_at timestamptz NOT NULL DEFAULT now(), checked integer NOT NULL, mismatches jsonb NOT NULL);
CREATE TABLE payments.outbox (id bigserial PRIMARY KEY, event_id uuid UNIQUE NOT NULL, topic text NOT NULL, key text NOT NULL, body text NOT NULL, published_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE payments.processed_events (event_id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
RESET ROLE;

-- ===== identity =====
SET ROLE identity_svc;
CREATE TABLE identity.users (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), email text UNIQUE NOT NULL, password_hash text NOT NULL, role text NOT NULL DEFAULT 'customer' CHECK (role IN ('customer','admin')),
  mfa_secret text, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE identity.refresh_tokens (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), family_id uuid NOT NULL, user_id uuid NOT NULL REFERENCES identity.users(id), token_hash text UNIQUE NOT NULL,
  used boolean NOT NULL DEFAULT false, revoked boolean NOT NULL DEFAULT false, expires_at timestamptz NOT NULL, mfa boolean NOT NULL DEFAULT false);
CREATE TABLE identity.login_attempts (key text PRIMARY KEY, failures integer NOT NULL DEFAULT 0, locked_until timestamptz);
CREATE TABLE identity.audit_log (id bigserial PRIMARY KEY, actor text NOT NULL, action text NOT NULL, target text, meta jsonb, correlation_id text, at timestamptz NOT NULL DEFAULT now());
RESET ROLE;

-- ===== email =====
SET ROLE email_svc;
CREATE TABLE email.order_contacts (order_id text PRIMARY KEY, email text NOT NULL, user_id text);
CREATE TABLE email.sent_emails (id bigserial PRIMARY KEY, order_id text NOT NULL, template text NOT NULL, to_email text NOT NULL, source_event_id uuid NOT NULL, sent_at timestamptz NOT NULL DEFAULT now(), UNIQUE (source_event_id, template));
CREATE TABLE email.outbox (id bigserial PRIMARY KEY, event_id uuid UNIQUE NOT NULL, topic text NOT NULL, key text NOT NULL, body text NOT NULL, published_at timestamptz, created_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE email.processed_events (event_id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
RESET ROLE;

-- ===== analytics =====
SET ROLE analytics_svc;
CREATE TABLE analytics.events (event_id uuid NOT NULL, topic text NOT NULL, order_id text NOT NULL, occurred_at timestamptz NOT NULL, payload jsonb NOT NULL, correlation_id text NOT NULL,
  PRIMARY KEY (event_id, occurred_at)) PARTITION BY RANGE (occurred_at);
CREATE TABLE analytics.events_default PARTITION OF analytics.events DEFAULT;
CREATE TABLE analytics.daily_rollups (day date NOT NULL, metric text NOT NULL, dim text NOT NULL DEFAULT '', value bigint NOT NULL DEFAULT 0, PRIMARY KEY (day, metric, dim));
CREATE TABLE analytics.processed_events (event_id uuid PRIMARY KEY, at timestamptz NOT NULL DEFAULT now());
RESET ROLE;
