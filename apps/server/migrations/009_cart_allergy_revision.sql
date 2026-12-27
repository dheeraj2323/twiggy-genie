-- Monotonic revision counter for cart-level allergy and unresolved-allergy declarations.
-- Increments on every fresh explicit allergy/unresolved declaration so delayed or
-- cross-conversation clarifications can only resolve the exact observed allergy revision.
alter table carts add column allergy_revision integer not null default 0;
