-- Temporary conversational hard dietary restrictions scoped to the active cart (never mutates profiles.diet).
alter table carts add column diet_restrictions text[] not null default '{}';
