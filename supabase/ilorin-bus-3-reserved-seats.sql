-- Lock 30 randomly selected available seats on Ilorin Bus 3 for YMR.
begin;

create table if not exists public.ymr_bus_reserved_seats (
  bus_id text not null references public.ymr_bus_fleet(id) on update cascade on delete cascade,
  seat_number smallint not null check (seat_number between 1 and 55),
  label text not null default 'R',
  primary key (bus_id, seat_number)
);
alter table public.ymr_bus_reserved_seats enable row level security;
revoke all on public.ymr_bus_reserved_seats from public, anon, authenticated;
grant select on public.ymr_bus_reserved_seats to anon;
drop policy if exists "Public can view reserved bus seats" on public.ymr_bus_reserved_seats;
create policy "Public can view reserved bus seats" on public.ymr_bus_reserved_seats
  for select to anon using (true);

do $$
declare
  target_bus text;
  selected_seats smallint[];
begin
  select f.id into target_bus
  from public.ymr_bus_fleet f join public.ymr_bus_routes r using(route_order)
  where lower(r.route_name)='ilorin' and f.bus_number=3;
  if target_bus is null then raise exception 'Ilorin Bus 3 was not found in the current fleet.'; end if;
  -- Re-running the script replaces this bus's previous YMR lock allocation.
  delete from public.ymr_bus_reserved_seats where bus_id=target_bus;

  select array_agg(available.seat_number::smallint)
    into selected_seats
  from (
    select seats.seat_number
    from generate_series(1,55) as seats(seat_number)
    where not exists(select 1 from public.bus_seat_reservations r where r.bus_id=target_bus and r.seat_number=seats.seat_number)
      and not exists(select 1 from public.ymr_bus_seat_holds h where h.bus_id=target_bus and h.seat_number=seats.seat_number)
      and not exists(select 1 from public.ymr_bus_bulk_seat_holds h where h.bus_id=target_bus and h.seat_number=seats.seat_number)
    order by random()
    limit 30
  ) as available;

  if coalesce(cardinality(selected_seats),0) <> 30 then
    raise exception 'Ilorin Bus 3 has fewer than 30 available seats. No seats were locked.';
  end if;

  insert into public.ymr_bus_reserved_seats(bus_id,seat_number,label)
  select target_bus,seat,'R' from unnest(selected_seats) as selected(seat);
end $$;

-- Include reserved seats in public availability so they cannot be selected.
create or replace view public.ymr_bus_seat_availability with (security_barrier=true) as
  select bus_id,seat_number,null::text as reservation_label from public.bus_seat_reservations
  union select bus_id,seat_number,null::text from public.ymr_bus_seat_holds
  union select bus_id,seat_number,null::text from public.ymr_bus_bulk_seat_holds
  union select bus_id,seat_number,label from public.ymr_bus_reserved_seats;
revoke all on public.ymr_bus_seat_availability from public,authenticated;
grant select on public.ymr_bus_seat_availability to anon;

-- Backstop direct Edge Function calls and concurrent bulk submissions.
create or replace function public.reject_ymr_reserved_bus_seat()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if exists(select 1 from public.ymr_bus_reserved_seats s where s.bus_id=new.bus_id and s.seat_number=new.seat_number) then
    raise exception using errcode='23505',message='This seat is reserved by YMR.';
  end if;
  return new;
end $$;
drop trigger if exists reject_ymr_reserved_individual_seat on public.ymr_bus_seat_holds;
create trigger reject_ymr_reserved_individual_seat before insert on public.ymr_bus_seat_holds
for each row execute function public.reject_ymr_reserved_bus_seat();
drop trigger if exists reject_ymr_reserved_bulk_seat on public.ymr_bus_bulk_seat_holds;
create trigger reject_ymr_reserved_bulk_seat before insert on public.ymr_bus_bulk_seat_holds
for each row execute function public.reject_ymr_reserved_bus_seat();
revoke all on function public.reject_ymr_reserved_bus_seat() from public,anon,authenticated;

commit;
