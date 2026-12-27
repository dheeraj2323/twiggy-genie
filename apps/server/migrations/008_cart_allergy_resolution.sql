-- Persists unresolved allergy uncertainty at the active cart level so checkout is blocked
-- across all conversations, REST, MCP, and coupon pathways until explicitly clarified.
alter table carts add column allergy_unresolved boolean not null default false;
