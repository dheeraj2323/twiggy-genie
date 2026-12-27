-- Phase 3B: Backend-issued Genie Rewards coupons and REST-only coupon checkout bindings.
-- Purely additive: all existing tables and MCP tool contracts remain unchanged.

create table reward_coupons (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  code text not null unique,
  tier_code text not null check (tier_code in ('COUPON_20', 'COUPON_50', 'COUPON_120')),
  points_spent integer not null check (points_spent > 0),
  discount_inr integer not null check (discount_inr > 0),
  min_order_inr integer not null check (min_order_inr > 0),
  status text not null check (status in ('active', 'used', 'expired')),
  used_order_id uuid unique references orders(id) on delete set null,
  issued_at timestamptz not null default now(),
  expires_at timestamptz not null,
  used_at timestamptz,
  idempotency_key text not null,
  unique (user_id, idempotency_key)
);

create index reward_coupons_user_status_idx on reward_coupons (user_id, status, expires_at);

create table confirmation_coupons (
  confirmation_id text primary key references confirmations(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  coupon_id uuid not null references reward_coupons(id),
  coupon_code text not null,
  subtotal integer not null check (subtotal > 0),
  discount_inr integer not null check (discount_inr > 0),
  final_total integer not null check (final_total > 0)
);

create table order_discounts (
  order_id uuid primary key references orders(id) on delete cascade,
  coupon_id uuid not null references reward_coupons(id),
  coupon_code text not null,
  subtotal integer not null check (subtotal > 0),
  discount_inr integer not null check (discount_inr > 0),
  final_total integer not null check (final_total > 0),
  restored_at timestamptz
);

-- Guarantees a coupon can be actively applied to at most one non-restored order at a time,
-- while preserving audit history if an order is cancelled before preparation and the coupon is restored.
create unique index order_discounts_active_coupon_idx
  on order_discounts (coupon_id)
  where restored_at is null;
