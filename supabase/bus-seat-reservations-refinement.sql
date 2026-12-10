-- Run after bus-seat-reservations.sql on an existing YMR database.
-- Keeps bus UUIDs and existing reservations; changes display numbers to route-local values.

alter table public.ymr_bus_routes add column if not exists route_code text;
update public.ymr_bus_routes set route_code = case route_order
  when 1 then 'ILA' when 2 then 'SGO' when 3 then 'OYO' when 4 then 'OSE'
  when 5 then 'IFE' when 6 then 'ILS' when 7 then 'AKR' when 8 then 'ORE'
  when 9 then 'IOK' when 10 then 'OND' when 11 then 'AOW' when 12 then 'EKT'
  when 13 then 'ILO' when 14 then 'BEN' when 15 then 'ABK' when 16 then 'IJO'
  when 17 then 'AGI' when 18 then 'IBA' else route_code end;
alter table public.ymr_bus_routes alter column route_code set not null;
create unique index if not exists ymr_bus_routes_route_code_unique on public.ymr_bus_routes (route_code);

do $$
declare constraint_name text;
begin
  for constraint_name in
    select conname from pg_constraint
    where conrelid = 'public.ymr_bus_fleet'::regclass
      and contype = 'u'
      and pg_get_constraintdef(oid) = 'UNIQUE (bus_number)'
  loop
    execute format('alter table public.ymr_bus_fleet drop constraint %I', constraint_name);
  end loop;
end $$;
create unique index if not exists ymr_bus_fleet_route_bus_number_unique
  on public.ymr_bus_fleet (route_order, bus_number);

with numbered_buses as (
  select id, row_number() over (partition by route_order order by bus_number, id)::smallint as new_bus_number
  from public.ymr_bus_fleet
)
update public.ymr_bus_fleet as fleet
set bus_number = numbered_buses.new_bus_number
from numbered_buses
where fleet.id = numbered_buses.id
  and fleet.bus_number <> numbered_buses.new_bus_number;

alter table public.bus_seat_reservations add column if not exists ticket_id text;
update public.bus_seat_reservations as reservation
set route_name = route.route_name,
    bus_number = fleet.bus_number,
    departure_date = route.departure_date,
    ticket_id = route.route_code || '-' || lpad(fleet.bus_number::text, 2, '0') || '-' || lpad(reservation.seat_number::text, 2, '0')
from public.ymr_bus_fleet as fleet
join public.ymr_bus_routes as route using (route_order)
where reservation.bus_id = fleet.id
  and reservation.ticket_id is null;
create unique index if not exists bus_seat_reservations_unique_ticket_id
  on public.bus_seat_reservations (ticket_id);
alter table public.bus_seat_reservations alter column ticket_id set not null;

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

comment on column public.bus_seat_reservations.ticket_id is
  'Unique passenger ticket: route code, route-local bus number, and seat number.';
