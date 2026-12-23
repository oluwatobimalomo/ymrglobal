-- Super-admin-only atomic seat moves between buses on the same route.
create or replace function public.move_ymr_bus_reservations(p_reservation_ids uuid[], p_destination_bus_id text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  destination public.ymr_bus_fleet%rowtype;
  source_route smallint;
  moved integer;
  available_seats smallint[];
begin
  if p_reservation_ids is null or cardinality(p_reservation_ids) < 1 or cardinality(p_reservation_ids) > 55 then
    return jsonb_build_object('ok',false,'reason','invalid_selection');
  end if;
  if (select count(distinct id) from unnest(p_reservation_ids) as selected(id)) <> cardinality(p_reservation_ids) then
    return jsonb_build_object('ok',false,'reason','invalid_selection');
  end if;
  if exists(select 1 from public.bus_seat_reservations where id=any(p_reservation_ids) group by seat_number having count(*)>1) then
    return jsonb_build_object('ok',false,'reason','seat_conflict');
  end if;
  select * into destination from public.ymr_bus_fleet where id=p_destination_bus_id for update;
  if destination.id is null then return jsonb_build_object('ok',false,'reason','bus_not_found'); end if;
  if (select count(*) from public.bus_seat_reservations where id=any(p_reservation_ids)) <> cardinality(p_reservation_ids) then
    return jsonb_build_object('ok',false,'reason','reservation_not_found');
  end if;
  select fleet.route_order into source_route
    from public.bus_seat_reservations r join public.ymr_bus_fleet fleet on fleet.id=r.bus_id
    where r.id=any(p_reservation_ids) limit 1;
  if source_route is distinct from destination.route_order
    or exists(select 1 from public.bus_seat_reservations r join public.ymr_bus_fleet fleet on fleet.id=r.bus_id
      where r.id=any(p_reservation_ids) and fleet.route_order<>destination.route_order) then
    return jsonb_build_object('ok',false,'reason','route_mismatch');
  end if;
  select array_agg(free_seat.seat_number order by free_seat.seat_number) into available_seats
  from (
    select seats.seat_number::smallint as seat_number
    from generate_series(1,55) as seats(seat_number)
    where not exists(select 1 from public.bus_seat_reservations r where r.bus_id=p_destination_bus_id and r.seat_number=seats.seat_number)
      and not exists(select 1 from public.ymr_bus_seat_holds h where h.bus_id=p_destination_bus_id and h.seat_number=seats.seat_number)
      and not exists(select 1 from public.ymr_bus_bulk_seat_holds h where h.bus_id=p_destination_bus_id and h.seat_number=seats.seat_number)
      and not exists(select 1 from public.ymr_bus_reserved_seats r where r.bus_id=p_destination_bus_id and r.seat_number=seats.seat_number)
    order by seats.seat_number
    limit cardinality(p_reservation_ids)
  ) free_seat;
  if coalesce(cardinality(available_seats),0)<cardinality(p_reservation_ids) then
    return jsonb_build_object('ok',false,'reason','not_enough_seats');
  end if;

  -- Assign distinct free seats and regenerate the displayed ticket IDs.
  with moving as (
    select id,row_number() over(order by seat_number,id)::integer as position
    from public.bus_seat_reservations where id=any(p_reservation_ids)
  ), assignments as (
    select moving.id,available_seats[moving.position] as new_seat from moving
  )
  update public.bus_seat_reservations reservation
  set bus_id=destination.id,
      seat_number=assignments.new_seat,
      route_name=route.route_name,
      bus_number=destination.bus_number,
      departure_date=route.departure_date,
      ticket_id=route.route_code || '-' || lpad(destination.bus_number::text,2,'0') || '-' || lpad(assignments.new_seat::text,2,'0')
  from assignments,public.ymr_bus_routes route
  where reservation.id=any(p_reservation_ids)
    and reservation.id=assignments.id
    and route.route_order=destination.route_order;
  get diagnostics moved=row_count;
  return jsonb_build_object('ok',true,'moved',moved);
end $$;
revoke all on function public.move_ymr_bus_reservations(uuid[],text) from public,anon,authenticated;
grant execute on function public.move_ymr_bus_reservations(uuid[],text) to service_role;

-- Change the route assignment of an empty bus. This is deliberately separate
-- from passenger moves and refuses buses with confirmed seats or active holds.
create or replace function public.reassign_empty_ymr_bus(p_bus_id text,p_destination_route_order smallint)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  source_bus public.ymr_bus_fleet%rowtype;
  source_route public.ymr_bus_routes%rowtype;
  destination_route public.ymr_bus_routes%rowtype;
  new_number smallint;
begin
  select * into source_bus from public.ymr_bus_fleet where id=p_bus_id for update;
  if source_bus.id is null then return jsonb_build_object('ok',false,'reason','bus_not_found'); end if;
  select * into source_route from public.ymr_bus_routes where route_order=source_bus.route_order for update;
  select * into destination_route from public.ymr_bus_routes where route_order=p_destination_route_order for update;
  if destination_route.route_order is null then return jsonb_build_object('ok',false,'reason','route_not_found'); end if;
  if source_bus.route_order=destination_route.route_order then return jsonb_build_object('ok',false,'reason','same_route'); end if;
  if source_bus.bus_number<>source_route.bus_count then return jsonb_build_object('ok',false,'reason','source_not_last'); end if;
  if source_route.bus_count<=1 then return jsonb_build_object('ok',false,'reason','last_route_bus'); end if;
  if exists(select 1 from public.bus_seat_reservations where bus_id=source_bus.id)
     or exists(select 1 from public.ymr_bus_seat_holds where bus_id=source_bus.id)
     or exists(select 1 from public.ymr_bus_bulk_seat_holds where bus_id=source_bus.id) then
    return jsonb_build_object('ok',false,'reason','bus_not_empty');
  end if;
  new_number:=destination_route.bus_count+1;
  if exists(select 1 from public.ymr_bus_fleet where route_order=destination_route.route_order and bus_number=new_number) then
    return jsonb_build_object('ok',false,'reason','destination_conflict');
  end if;
  update public.ymr_bus_routes set bus_count=source_route.bus_count-1 where route_order=source_route.route_order;
  update public.ymr_bus_routes set bus_count=new_number where route_order=destination_route.route_order;
  -- Keep the internal primary key stable because historical released batch
  -- records may still reference it. Route and display bus number are mutable.
  update public.ymr_bus_fleet set route_order=destination_route.route_order,bus_number=new_number where id=source_bus.id;
  return jsonb_build_object('ok',true,'bus_id',source_bus.id,'bus_number',new_number,'route_name',destination_route.route_name);
end $$;
revoke all on function public.reassign_empty_ymr_bus(text,smallint) from public,anon,authenticated;
grant execute on function public.reassign_empty_ymr_bus(text,smallint) to service_role;
