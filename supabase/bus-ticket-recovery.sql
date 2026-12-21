-- Short-lived, one-use email codes for passenger ticket recovery.
create table if not exists public.ymr_bus_ticket_recovery_codes (
  id uuid primary key,
  email text not null,
  phone_number text not null check (phone_number ~ '^[0-9]{7,15}$'),
  code_hash text not null check (length(code_hash) = 64),
  purpose text not null default 'ticket' check (purpose in ('ticket','manifest')),
  attempts smallint not null default 0 check (attempts between 0 and 5),
  created_at timestamptz not null default now(),
  expires_at timestamptz not null,
  consumed_at timestamptz
);

alter table public.ymr_bus_ticket_recovery_codes
  add column if not exists purpose text not null default 'ticket';

alter table public.ymr_bus_reservation_batches
  add column if not exists coordinator_name text;

create index if not exists ymr_bus_ticket_recovery_email_recent_idx
  on public.ymr_bus_ticket_recovery_codes (purpose, email, created_at desc);

alter table public.ymr_bus_ticket_recovery_codes enable row level security;
revoke all on public.ymr_bus_ticket_recovery_codes from public, anon, authenticated;
grant all on public.ymr_bus_ticket_recovery_codes to service_role;

-- Remove expired/used challenges after the retention window.
delete from public.ymr_bus_ticket_recovery_codes
where expires_at < now() - interval '1 day'
   or consumed_at < now() - interval '1 day';
