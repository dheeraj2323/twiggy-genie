-- Additive migration for Group Ordering via secure shareable invite links.
-- Preserves all existing tables, single-user carts, orders, confirmations, and MCP contracts.

create table group_orders (
  id uuid primary key default gen_random_uuid(),
  host_user_id uuid not null references users(id) on delete cascade,
  restaurant_id text not null references restaurants(id),
  status text not null default 'OPEN' check (status in ('OPEN','LOCKED','PREVIEWED','PLACED','CANCELLED','EXPIRED')),
  group_budget integer check (group_budget > 0),
  currency text not null default 'INR',
  revision integer not null default 1,
  invite_token_hash text not null unique,
  invite_expires_at timestamptz not null,
  order_id uuid references orders(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  locked_at timestamptz,
  expires_at timestamptz not null
);

create index idx_group_orders_host on group_orders(host_user_id, created_at desc);
create index idx_group_orders_order on group_orders(order_id) where order_id is not null;

create table group_order_members (
  id uuid primary key default gen_random_uuid(),
  group_order_id uuid not null references group_orders(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null check (role in ('HOST','MEMBER')),
  status text not null default 'ACTIVE' check (status in ('ACTIVE','LEFT','REMOVED')),
  display_label text not null,
  joined_at timestamptz not null default now(),
  left_at timestamptz,
  unique (group_order_id, user_id)
);

create index idx_group_members_user on group_order_members(user_id, status);

create table group_order_items (
  id uuid primary key default gen_random_uuid(),
  group_order_id uuid not null references group_orders(id) on delete cascade,
  member_user_id uuid not null references users(id) on delete cascade,
  dish_id text not null references dishes(id),
  quantity integer not null check (quantity between 1 and 50),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (group_order_id, member_user_id, dish_id)
);

create index idx_group_items_group on group_order_items(group_order_id, member_user_id);

create table group_order_confirmations (
  confirmation_id text primary key references confirmations(id) on delete cascade,
  group_order_id uuid not null references group_orders(id) on delete cascade,
  host_user_id uuid not null references users(id) on delete cascade,
  group_revision integer not null,
  group_hash text not null,
  total integer not null,
  created_at timestamptz not null default now()
);

create index idx_group_confirmations_group on group_order_confirmations(group_order_id);
