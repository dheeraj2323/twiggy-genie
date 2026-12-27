-- A delivery-time limit the user stated, enforced like max_total.
alter table carts add column max_eta_minutes integer check (max_eta_minutes > 0);
