-- Save Paystack's authorization URL so users can return to a pending checkout.
-- Safe to run more than once. Existing pending checkouts have no URL to backfill.
alter table public.ymr_bus_seat_holds
  add column if not exists authorization_url text;

alter table public.ymr_bus_reservation_batches
  add column if not exists authorization_url text;
