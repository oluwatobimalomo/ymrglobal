-- YMR 2026 transport update: 17 routes, 37 buses, 55 seats per bus.
-- Run in Supabase SQL Editor after reviewing the preflight result below.
-- This script stops without changing data if any existing reservation belongs
-- to a bus that is being removed from the published fleet.

do $$
declare
  affected text;
begin
  with new_fleet(route_order, bus_count) as (
    values
      (1, 2), (2, 3), (3, 1), (4, 3), (5, 3), (6, 2), (7, 2), (8, 1),
      (9, 1), (10, 1), (11, 1), (12, 2), (13, 2), (15, 5), (16, 1), (17, 1), (18, 6)
  )
  ), affected_buses as (
    select r.route_order, r.route_name, f.bus_number, count(res.id) as reservation_count
    from public.ymr_bus_fleet f
    join public.ymr_bus_routes r using (route_order)
    left join public.bus_seat_reservations res on res.bus_id = f.id
    left join new_fleet nf on nf.route_order = f.route_order
    where nf.route_order is null or f.bus_number > nf.bus_count
    group by r.route_order, r.route_name, f.bus_number
    having count(res.id) > 0
  )
  select string_agg(format('%s Bus %s (%s existing seat%s)', route_name, bus_number, reservation_count, case when reservation_count = 1 then '' else 's' end), '; ' order by route_order, bus_number)
  into affected
  from affected_buses;

  if affected is not null then
    raise exception 'Route update stopped to protect existing reservations on buses being removed: %. Decide how to handle these bookings before running this migration again.', affected;
  end if;
end $$;

-- Keep existing route order and codes, so retained bus IDs and ticket IDs stay stable.
update public.ymr_bus_routes as route
set route_name = changes.route_name,
    departure_date = date '2026-12-27',
    bus_count = changes.bus_count
from (values
  (1, 'Ilaro', 2),
  (2, 'Sango Ota', 3),
  (3, 'Ogbomoso/Oyo', 1),
  (4, 'Osogbo', 3),
  (5, 'Ile-Ife', 3),
  (6, 'Ilesha', 2),
  (7, 'Akure', 2),
  (8, 'Ore', 1),
  (9, 'Ilaje', 1),
  (10, 'Ondo Town/Ile-Oluji', 1),
  (11, 'Akoko/Owo', 1),
  (12, 'Ado-Ekiti', 2),
  (13, 'Ilorin', 2),
  (15, 'Abeokuta', 5),
  (16, 'Ijebu Ode', 1),
  (17, 'Ago-Iwoye', 1),
  (18, 'Ibadan', 6)
) as changes(route_order, route_name, bus_count)
where route.route_order = changes.route_order;

delete from public.ymr_bus_fleet where route_order = 14;

delete from public.ymr_bus_fleet fleet
where not exists (
  select 1
  from public.ymr_bus_routes route
  where route.route_order = fleet.route_order
    and fleet.bus_number <= route.bus_count
);

-- No Benin Republic route is in the current approved bus list.
delete from public.ymr_bus_routes route
where route.route_order = 14;

-- Update the read-only reservation summary fields for retained bookings.
update public.bus_seat_reservations reservation
set route_name = route.route_name,
    departure_date = route.departure_date
from public.ymr_bus_fleet fleet
join public.ymr_bus_routes route using (route_order)
where reservation.bus_id = fleet.id;

alter table public.bus_seat_reservations
  drop constraint if exists bus_seat_reservations_seat_number_check;
alter table public.bus_seat_reservations
  add constraint bus_seat_reservations_seat_number_check check (seat_number between 1 and 55);

-- Check the new live fleet totals after execution.
select
  count(*) as route_count,
  sum(bus_count) as bus_count,
  min(departure_date) as first_departure,
  max(departure_date) as last_departure
from public.ymr_bus_routes;
