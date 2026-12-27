-- Phase 3A: Genie Rewards meal logs, backend-controlled points ledger, and streak milestones.
-- Purely additive: all existing tables remain unchanged.

create table meal_logs (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  source text not null check (source in ('twiggy_order', 'external_self_reported')),
  order_id uuid unique references orders(id) on delete set null,
  diet_profile_id uuid references diet_profiles(id) on delete set null,
  meal_date date not null,
  meal_slot text not null check (meal_slot in ('breakfast', 'lunch', 'pre_workout', 'post_workout', 'dinner', 'snack', 'other')),
  title text not null check (char_length(trim(title)) between 1 and 140),
  veg_type text check (veg_type in ('veg', 'egg', 'nonveg')),
  jain_friendly boolean,
  total_price integer check (total_price is null or total_price >= 0),
  matched_preferences boolean not null,
  match_summary text not null,
  verification_level text not null check (verification_level in ('catalog_verified_diet', 'self_reported')),
  points_awarded integer not null default 0 check (points_awarded >= 0),
  idempotency_key text,
  created_at timestamptz not null default now()
);

-- Database-level guarantee: at most ONE meal per calendar day earns the daily consistency reward.
create unique index meal_logs_one_daily_reward_idx
  on meal_logs (user_id, meal_date)
  where points_awarded > 0;

create unique index meal_logs_idempotency_idx
  on meal_logs (user_id, idempotency_key)
  where idempotency_key is not null;

create index meal_logs_user_date_idx
  on meal_logs (user_id, meal_date desc, created_at desc);

create table reward_ledger (
  id bigint generated always as identity primary key,
  user_id uuid not null references users(id) on delete cascade,
  event_type text not null check (event_type in ('meal_match', 'streak_milestone', 'coupon_redeem')),
  points_delta integer not null,
  balance_after integer not null check (balance_after >= 0),
  reference_id text not null,
  idempotency_key text not null,
  note text not null,
  created_at timestamptz not null default now(),
  unique (user_id, idempotency_key)
);

create index reward_ledger_user_idx on reward_ledger (user_id, id desc);

create table reward_milestones (
  user_id uuid not null references users(id) on delete cascade,
  milestone_code text not null check (milestone_code in ('streak_3', 'streak_7', 'streak_14', 'streak_30')),
  streak_days integer not null check (streak_days > 0),
  points_awarded integer not null check (points_awarded > 0),
  achieved_at timestamptz not null default now(),
  primary key (user_id, milestone_code)
);
