-- Slice 2: Stripe auto-provisioning. A paid checkout creates a tenant; its first API key is
-- sealed in key_claims until the buyer picks it up once from the checkout success page.
alter table tenants
  add column plan text check (plan in ('starter', 'pro', 'business')),
  add column billing_status text not null default 'manual'
    check (billing_status in ('manual', 'active', 'refunded', 'canceled')),
  add column billing_email text,
  add column stripe_customer_id text unique,
  add column stripe_subscription_id text unique,
  add column stripe_checkout_hash text unique, -- sha256 of the checkout session id, never the id itself
  add column paid_at timestamptz,
  add column refunded_at timestamptz;

create table key_claims (
  checkout_hash text primary key,
  tenant_id uuid not null references tenants(id) on delete cascade,
  sealed text,                 -- AES-256-GCM of the plaintext key; the AES key derives from the session id
  expires_at timestamptz not null,
  claimed_at timestamptz
);
