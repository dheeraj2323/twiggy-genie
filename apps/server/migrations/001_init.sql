create table users (
  id uuid primary key default gen_random_uuid(),
  email text unique,
  password_hash text,
  kind text not null default 'normal' check (kind in ('normal','guest','eval')),
  created_at timestamptz not null default now()
);
create table profiles (
  user_id uuid primary key references users(id) on delete cascade,
  diet text not null check (diet in ('veg','jain','eggetarian','nonveg')),
  allergens text[] not null default '{}',
  city text not null check (city in ('Bengaluru','Mumbai','Delhi','Hyderabad','Chennai','Pune')),
  budget integer check (budget > 0),
  address text, lat double precision, lng double precision
);
create table auth_tokens (
  token_hash text primary key,
  user_id uuid not null references users(id) on delete cascade,
  kind text not null check (kind in ('session','mcp','eval')),
  expires_at timestamptz not null,
  revoked_at timestamptz
);
create index on auth_tokens(user_id);

create table restaurants (
  id text primary key, name text not null, city text not null, cuisine text not null,
  description text not null, -- UNTRUSTED: contains prompt injections; never sent to a model
  lat double precision not null, lng double precision not null, rating real not null,
  open_hours text not null, is_open boolean not null, price_band integer not null
);
create index on restaurants(city, cuisine);
create table dishes (
  id text primary key, restaurant_id text not null references restaurants(id), name text not null,
  veg_type text not null check (veg_type in ('veg','egg','nonveg')), jain_friendly boolean not null,
  spice_level integer not null check (spice_level between 0 and 5),
  allergens text[], -- null = metadata missing = unverified
  price integer not null check (price > 0), prep_minutes integer not null check (prep_minutes > 0),
  rating real not null, is_available boolean not null default true
);
create index on dishes(restaurant_id);

create table carts (
  user_id uuid primary key references users(id) on delete cascade,
  restaurant_id text references restaurants(id),
  version integer not null default 1,
  max_total integer check (max_total > 0),
  avoid_allergens text[] not null default '{}'
);
create table cart_items (
  user_id uuid not null references carts(user_id) on delete cascade,
  dish_id text not null references dishes(id),
  quantity integer not null check (quantity between 1 and 50),
  primary key (user_id, dish_id)
);
create table confirmations (
  id text primary key,
  user_id uuid not null references users(id) on delete cascade,
  cart_version integer not null, cart_hash text not null, total integer not null,
  created_at timestamptz not null, expires_at timestamptz not null, consumed_at timestamptz
);
create table orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  restaurant_id text not null references restaurants(id),
  confirmation_id text not null unique references confirmations(id),
  total integer not null, address jsonb not null,
  prep_minutes integer not null, travel_minutes integer not null,
  status text not null check (status in ('placed','confirmed','preparing','out_for_delivery','delivered','cancelled')),
  placed_at timestamptz not null
);
create index on orders(user_id, placed_at desc);
create table order_items (
  order_id uuid not null references orders(id) on delete cascade,
  dish_id text not null references dishes(id),
  name text not null, unit_price integer not null, quantity integer not null check (quantity > 0),
  primary key (order_id, dish_id)
);
create table order_status_history (
  order_id uuid not null references orders(id) on delete cascade,
  status text not null, at timestamptz not null, primary key (order_id, status)
);

create table conversations (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references users(id) on delete cascade,
  busy_until timestamptz,
  state jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create table messages (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references conversations(id) on delete cascade,
  content jsonb not null
);
create index on messages(conversation_id, id);
create table tool_calls (
  id bigint generated always as identity primary key,
  conversation_id uuid not null references conversations(id) on delete cascade,
  turn integer not null, name text not null, args jsonb not null, ok boolean not null,
  result jsonb not null, latency_ms integer not null
);
create index on tool_calls(conversation_id, id);
