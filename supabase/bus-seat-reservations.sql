-- YMR 2026 free mission-bus seat reservation.
-- Run once in Supabase SQL Editor. Public users may read fleet/seat availability and
-- submit a reservation; only Secretariat members may read reservation details.

create table if not exists public.ymr_bus_routes (
  route_order smallint primary key,
  route_name text not null unique,
  route_code text not null unique,
  departure_date date not null,
  bus_count smallint not null check (bus_count > 0)
);

insert into public.ymr_bus_routes (route_order, route_name, route_code, departure_date, bus_count) values
  (1, 'Ilaro', 'ILA', '2026-12-26', 4),
  (2, 'Sango Ota', 'SGO', '2026-12-26', 3),
  (3, 'Ogbomoso / Oyo', 'OYO', '2026-12-26', 2),
  (4, 'Osogbo / Ede', 'OSE', '2026-12-26', 5),
  (5, 'Ile-Ife', 'IFE', '2026-12-26', 3),
  (6, 'Ilesha', 'ILS', '2026-12-26', 2),
  (7, 'Akure', 'AKR', '2026-12-26', 4),
  (8, 'Ore', 'ORE', '2026-12-26', 1),
  (9, 'Ilaje / Okitipupa', 'IOK', '2026-12-26', 2),
  (10, 'Ondo Town / Ile Oluji', 'OND', '2026-12-26', 1),
  (11, 'Akoko / Owo', 'AOW', '2026-12-26', 1),
  (12, 'Ekiti', 'EKT', '2026-12-26', 5),
  (13, 'Ilorin', 'ILO', '2026-12-26', 4),
  (14, 'Benin Republic', 'BEN', '2026-12-26', 1),
  (15, 'Abeokuta', 'ABK', '2026-12-27', 5),
  (16, 'Ijebu-Ode', 'IJO', '2026-12-27', 1),
  (17, 'Ago-Iwoye', 'AGI', '2026-12-27', 1),
  (18, 'Ibadan', 'IBA', '2026-12-27', 6)
on conflict (route_order) do update set
  route_name = excluded.route_name,
  route_code = excluded.route_code,
  departure_date = excluded.departure_date,
  bus_count = excluded.bus_count;

create table if not exists public.ymr_bus_fleet (
  id text primary key,
  route_order smallint not null references public.ymr_bus_routes(route_order),
  bus_number smallint not null check (bus_number between 1 and 99),
  constraint ymr_bus_fleet_route_bus_unique unique (route_order, bus_number),
  constraint ymr_bus_fleet_route_id_unique unique (route_order, id)
);

with route_ranges as (
  select route_order, bus_count
  from public.ymr_bus_routes
), fleet_rows as (
  select route_order, generate_series(1, bus_count) as bus_number
  from route_ranges
)
insert into public.ymr_bus_fleet (id, route_order, bus_number)
select 'ymr-route-' || lpad(route_order::text, 2, '0') || '-bus-' || lpad(bus_number::text, 2, '0'), route_order, bus_number
from fleet_rows
on conflict (id) do update set route_order = excluded.route_order, bus_number = excluded.bus_number;

create table if not exists public.bus_seat_reservations (
  id uuid primary key default gen_random_uuid(),
  bus_id text not null references public.ymr_bus_fleet(id),
  route_name text not null,
  ticket_id text not null unique,
  bus_number smallint not null,
  departure_date date not null,
  seat_number smallint not null check (seat_number between 1 and 50),
  full_name text not null check (length(btrim(full_name)) between 1 and 120),
  phone_number text not null check (length(btrim(phone_number)) between 5 and 40 and length(regexp_replace(phone_number, '[^0-9]', '', 'g')) between 7 and 15),
  email text not null check (length(btrim(email)) between 3 and 200 and btrim(email) ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  created_at timestamptz not null default now()
);

create unique index if not exists bus_seat_reservations_unique_seat
  on public.bus_seat_reservations (bus_id, seat_number);
create unique index if not exists bus_seat_reservations_unique_email
  on public.bus_seat_reservations (lower(btrim(email)));
create unique index if not exists bus_seat_reservations_unique_phone
  on public.bus_seat_reservations (regexp_replace(phone_number, '[^0-9]', '', 'g'));

create or replace function public.set_bus_reservation_fleet_details()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_route_code text;
begin
  select route.route_name, route.route_code, fleet.bus_number, route.departure_date
    into new.route_name, v_route_code, new.bus_number, new.departure_date
  from public.ymr_bus_fleet as fleet
  join public.ymr_bus_routes as route using (route_order)
  where fleet.id = new.bus_id;
  if new.route_name is null then
    raise exception 'Unknown mission bus';
  end if;
  new.ticket_id := v_route_code || '-' || lpad(new.bus_number::text, 2, '0') || '-' || lpad(new.seat_number::text, 2, '0');
  return new;
end;
$$;

drop trigger if exists set_bus_reservation_fleet_details on public.bus_seat_reservations;
create trigger set_bus_reservation_fleet_details
before insert on public.bus_seat_reservations
for each row execute function public.set_bus_reservation_fleet_details();

alter table public.ymr_bus_routes enable row level security;
alter table public.ymr_bus_fleet enable row level security;
alter table public.bus_seat_reservations enable row level security;

revoke all on table public.ymr_bus_routes, public.ymr_bus_fleet, public.bus_seat_reservations from public, anon, authenticated;
grant usage on schema public to anon, authenticated;
grant select on table public.ymr_bus_routes, public.ymr_bus_fleet to anon, authenticated;
grant select on table public.bus_seat_reservations to authenticated;
grant insert (bus_id, seat_number, full_name, phone_number, email)
  on table public.bus_seat_reservations to anon;

drop policy if exists "Public can view YMR bus routes" on public.ymr_bus_routes;
create policy "Public can view YMR bus routes" on public.ymr_bus_routes for select to anon, authenticated using (true);
drop policy if exists "Public can view YMR bus fleet" on public.ymr_bus_fleet;
create policy "Public can view YMR bus fleet" on public.ymr_bus_fleet for select to anon, authenticated using (true);
drop policy if exists "Public can submit bus seat reservations" on public.bus_seat_reservations;
create policy "Public can submit bus seat reservations" on public.bus_seat_reservations for insert to anon with check (true);
drop policy if exists "Secretariat can read bus seat reservations" on public.bus_seat_reservations;
create policy "Secretariat can read bus seat reservations" on public.bus_seat_reservations for select to authenticated
  using (exists (select 1 from public.team_access where team_access.user_id = (select auth.uid()) and team_access.team = 'secretariat'));
drop policy if exists "Restrict bus reservation reads to Secretariat" on public.bus_seat_reservations;
create policy "Restrict bus reservation reads to Secretariat" on public.bus_seat_reservations as restrictive for select to authenticated
  using (exists (select 1 from public.team_access where team_access.user_id = (select auth.uid()) and team_access.team = 'secretariat'));

create or replace view public.ymr_bus_seat_availability with (security_barrier = true) as
  select bus_id, seat_number from public.bus_seat_reservations;
revoke all on table public.ymr_bus_seat_availability from public, authenticated;
grant select on table public.ymr_bus_seat_availability to anon;

comment on table public.bus_seat_reservations is
  'YMR mission bus seat reservations. Public can submit only; contact details are visible to Secretariat only.';
comment on view public.ymr_bus_seat_availability is
  'Public seat occupancy only. Does not expose reservation contact details.';
