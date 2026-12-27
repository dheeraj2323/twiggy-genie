-- Phase 2: Multiple saved diet profiles and single-active-profile Diet Mode settings.
-- Purely additive: all 14 existing tables remain unchanged.

create table diet_profiles (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  name text not null check (char_length(trim(name)) between 1 and 80),
  profile_type text not null check (profile_type in ('fat_loss', 'muscle_building', 'weight_gain', 'custom')),
  daily_calorie_target integer check (daily_calorie_target is null or (daily_calorie_target between 800 and 10000)),
  daily_protein_target integer check (daily_protein_target is null or (daily_protein_target between 10 and 400)),
  meal_budget integer check (meal_budget is null or (meal_budget > 0 and meal_budget <= 1000000)),
  diet_preference text not null default 'any' check (diet_preference in ('any', 'veg', 'nonveg', 'jain')),
  preferred_meal_types text[] not null default '{}',
  meal_timing text not null default 'any_time' check (meal_timing in ('breakfast', 'lunch', 'pre_workout', 'post_workout', 'dinner', 'any_time')),
  weekly_schedule jsonb not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (id, user_id)
);

create index diet_profiles_user_idx on diet_profiles(user_id, created_at);

create table user_diet_settings (
  user_id uuid primary key references users(id) on delete cascade,
  diet_mode_enabled boolean not null default false,
  active_profile_id uuid,
  updated_at timestamptz not null default now(),
  foreign key (active_profile_id, user_id) references diet_profiles(id, user_id) deferrable initially deferred
);
