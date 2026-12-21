-- Coordinator bulk bookings. Apply after bus-payments.sql.
-- Each checkout holds and confirms every selected seat as one transaction.

create table if not exists public.ymr_bus_reservation_batches (
  reference text primary key,
  bus_id text not null references public.ymr_bus_fleet(id),
  coordinator_phone text not null,
  coordinator_email text not null,
  seat_numbers smallint[] not null check (cardinality(seat_numbers) between 1 and 55),
  amount_kobo integer not null check (amount_kobo > 0),
  authorization_url text,
  status text not null default 'pending' check (status in ('pending','success','released')),
  created_at timestamptz not null default now(),
  confirmed_at timestamptz
);
alter table public.ymr_bus_reservation_batches enable row level security;
revoke all on public.ymr_bus_reservation_batches from public, anon, authenticated;
alter table public.ymr_bus_reservation_batches add column if not exists authorization_url text;
alter table public.ymr_bus_reservation_batches add column if not exists coordinator_name text;
alter table public.ymr_bus_reservation_batches add column if not exists group_ticket_id text;

create or replace function public.generate_ymr_bus_group_ticket_id(p_bus_id text)
returns text language sql volatile security definer set search_path = '' as $$
  select 'YMR-BUS-' || case when route.route_order=18 then 'IBD' else route.route_code end || '-' || lpad(fleet.bus_number::text,2,'0') || '-' || token.value
  from public.ymr_bus_fleet fleet
  join public.ymr_bus_routes route using(route_order)
  cross join lateral (select string_agg(substr('ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789',floor(random()*36)::integer+1,1),'') as value from generate_series(1,5)) token
  where fleet.id=p_bus_id
$$;

-- Safety net for any older hold RPC definition that inserts a batch without
-- explicitly setting its ticket ID. The ID is generated before NOT NULL checks.
create or replace function public.assign_ymr_bus_group_ticket_id()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  if new.group_ticket_id is null then
    new.group_ticket_id := public.generate_ymr_bus_group_ticket_id(new.bus_id);
  end if;
  return new;
end $$;
drop trigger if exists ymr_bus_assign_group_ticket_id on public.ymr_bus_reservation_batches;
create trigger ymr_bus_assign_group_ticket_id
before insert on public.ymr_bus_reservation_batches
for each row execute function public.assign_ymr_bus_group_ticket_id();
revoke all on function public.assign_ymr_bus_group_ticket_id() from public,anon,authenticated;

update public.ymr_bus_reservation_batches
set group_ticket_id=public.generate_ymr_bus_group_ticket_id(bus_id)
where group_ticket_id is null;
alter table public.ymr_bus_reservation_batches alter column group_ticket_id set not null;
create unique index if not exists ymr_bus_reservation_batches_group_ticket_unique
  on public.ymr_bus_reservation_batches(group_ticket_id);
revoke all on function public.generate_ymr_bus_group_ticket_id(text) from public,anon,authenticated;
grant execute on function public.generate_ymr_bus_group_ticket_id(text) to service_role;
create unique index if not exists ymr_bus_batches_pending_email_unique
  on public.ymr_bus_reservation_batches(lower(btrim(coordinator_email))) where status='pending';
create unique index if not exists ymr_bus_batches_pending_phone_unique
  on public.ymr_bus_reservation_batches(regexp_replace(coordinator_phone,'[^0-9]','','g')) where status='pending';

create table if not exists public.ymr_bus_bulk_seat_holds (
  reference text not null references public.ymr_bus_reservation_batches(reference) on delete cascade,
  bus_id text not null references public.ymr_bus_fleet(id),
  seat_number smallint not null check (seat_number between 1 and 55),
  created_at timestamptz not null default now(),
  primary key (reference, seat_number),
  unique (bus_id, seat_number)
);
alter table public.ymr_bus_bulk_seat_holds enable row level security;
revoke all on public.ymr_bus_bulk_seat_holds from public, anon, authenticated;

alter table public.bus_seat_reservations add column if not exists reservation_group_reference text references public.ymr_bus_reservation_batches(reference);
drop index if exists public.bus_seat_reservations_payment_reference_unique;
create unique index if not exists bus_seat_reservations_payment_reference_seat_unique
  on public.bus_seat_reservations(payment_reference, seat_number) where payment_reference is not null;
drop index if exists public.bus_seat_reservations_unique_email;
drop index if exists public.bus_seat_reservations_unique_phone;
create unique index if not exists bus_seat_reservations_unique_email
  on public.bus_seat_reservations(lower(btrim(email))) where reservation_group_reference is null;
create unique index if not exists bus_seat_reservations_unique_phone
  on public.bus_seat_reservations(regexp_replace(phone_number,'[^0-9]','','g')) where reservation_group_reference is null;

-- Keep single-seat checkouts from racing against seats held by a bulk checkout.
create or replace function public.hold_ymr_bus_seat(p_bus_id text,p_seat_number smallint,p_full_name text,p_phone_number text,p_email text,p_reference text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare route public.ymr_bus_routes%rowtype; bus public.ymr_bus_fleet%rowtype; fare integer; normalized_phone text; conflict_constraint text;
begin
  normalized_phone := regexp_replace(p_phone_number,'[^0-9]','','g');
  if exists(select 1 from public.bus_seat_reservations where reservation_group_reference is null and (lower(btrim(email))=lower(btrim(p_email)) or regexp_replace(phone_number,'[^0-9]','','g')=normalized_phone)) then return jsonb_build_object('ok',false,'reason','duplicate'); end if;
  if exists(select 1 from public.ymr_bus_reservation_batches where status='pending' and (lower(btrim(coordinator_email))=lower(btrim(p_email)) or regexp_replace(coordinator_phone,'[^0-9]','','g')=normalized_phone)) then return jsonb_build_object('ok',false,'reason','pending'); end if;
  select * into bus from public.ymr_bus_fleet where id=p_bus_id for update;
  select * into route from public.ymr_bus_routes where route_order=bus.route_order;
  if bus.id is null or p_seat_number not between 1 and 55 then return jsonb_build_object('ok',false,'reason','unavailable'); end if;
  if exists(select 1 from public.bus_seat_reservations where bus_id=p_bus_id and seat_number=p_seat_number)
     or exists(select 1 from public.ymr_bus_bulk_seat_holds where bus_id=p_bus_id and seat_number=p_seat_number) then return jsonb_build_object('ok',false,'reason','unavailable'); end if;
  fare := case route.route_order when 16 then 300000 when 15 then 400000 when 1 then 400000 when 17 then 400000 when 18 then 400000 else 500000 end;
  insert into public.ymr_bus_seat_holds(reference,bus_id,seat_number,full_name,phone_number,email,amount_kobo)
  values(p_reference,p_bus_id,p_seat_number,btrim(p_full_name),btrim(p_phone_number),lower(btrim(p_email)),fare);
  return jsonb_build_object('ok',true,'email',lower(btrim(p_email)),'amount_kobo',fare,'ticket_id',route.route_code||'-'||lpad(bus.bus_number::text,2,'0')||'-'||lpad(p_seat_number::text,2,'0'));
exception when unique_violation then
  get stacked diagnostics conflict_constraint = constraint_name;
  if conflict_constraint in ('ymr_bus_seat_holds_unique_email','ymr_bus_seat_holds_unique_phone') then return jsonb_build_object('ok',false,'reason','pending'); end if;
  return jsonb_build_object('ok',false,'reason','unavailable');
end $$;

create or replace function public.hold_ymr_bus_seats_bulk(
  p_bus_id text, p_seat_numbers smallint[], p_phone_number text, p_email text, p_reference text
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  route public.ymr_bus_routes%rowtype;
  bus public.ymr_bus_fleet%rowtype;
  fare integer;
  seats smallint[];
  normalized_phone text;
  conflict_constraint text;
  group_ticket_id text;
begin
  if p_seat_numbers is null or cardinality(p_seat_numbers) < 1 or cardinality(p_seat_numbers) > 55
     or exists(select 1 from unnest(p_seat_numbers) as requested(seat) where seat not between 1 and 55)
     or (select count(distinct seat) from unnest(p_seat_numbers) as requested(seat)) <> cardinality(p_seat_numbers) then
    return jsonb_build_object('ok',false,'reason','invalid_seats');
  end if;
  select array_agg(seat order by seat) into seats from unnest(p_seat_numbers) as requested(seat);
  normalized_phone := regexp_replace(p_phone_number,'[^0-9]','','g');
  if exists(select 1 from public.bus_seat_reservations r where r.reservation_group_reference is null and
      (lower(btrim(r.email))=lower(btrim(p_email)) or regexp_replace(r.phone_number,'[^0-9]','','g')=normalized_phone)) then
    return jsonb_build_object('ok',false,'reason','duplicate');
  end if;
  if exists(select 1 from public.ymr_bus_seat_holds h where lower(btrim(h.email))=lower(btrim(p_email)) or regexp_replace(h.phone_number,'[^0-9]','','g')=normalized_phone) then
    return jsonb_build_object('ok',false,'reason','pending');
  end if;
  if exists(select 1 from public.ymr_bus_reservation_batches b where b.status='pending' and
      (lower(btrim(b.coordinator_email))=lower(btrim(p_email)) or regexp_replace(b.coordinator_phone,'[^0-9]','','g')=normalized_phone)) then
    return jsonb_build_object('ok',false,'reason','pending');
  end if;
  select * into bus from public.ymr_bus_fleet where id=p_bus_id for update;
  select * into route from public.ymr_bus_routes where route_order=bus.route_order;
  if bus.id is null then return jsonb_build_object('ok',false,'reason','unavailable'); end if;
  if exists(
    select 1 from unnest(seats) as requested(seat)
    where exists(select 1 from public.bus_seat_reservations r where r.bus_id=p_bus_id and r.seat_number=seat)
       or exists(select 1 from public.ymr_bus_seat_holds h where h.bus_id=p_bus_id and h.seat_number=seat)
       or exists(select 1 from public.ymr_bus_bulk_seat_holds h where h.bus_id=p_bus_id and h.seat_number=seat)
  ) then return jsonb_build_object('ok',false,'reason','unavailable'); end if;
  fare := case route.route_order when 16 then 300000 when 15 then 400000 when 1 then 400000 when 17 then 400000 when 18 then 400000 else 500000 end;
  group_ticket_id := public.generate_ymr_bus_group_ticket_id(p_bus_id);
  insert into public.ymr_bus_reservation_batches(reference,bus_id,coordinator_phone,coordinator_email,seat_numbers,amount_kobo,group_ticket_id)
  values(p_reference,p_bus_id,btrim(p_phone_number),lower(btrim(p_email)),seats,fare*cardinality(seats),group_ticket_id);
  insert into public.ymr_bus_bulk_seat_holds(reference,bus_id,seat_number)
  select p_reference,p_bus_id,seat from unnest(seats) as requested(seat);
  return jsonb_build_object('ok',true,'email',lower(btrim(p_email)),'amount_kobo',fare*cardinality(seats),'seat_numbers',to_jsonb(seats),'route_name',route.route_name,'bus_number',bus.bus_number,'booking_reference',group_ticket_id);
exception when unique_violation then
  get stacked diagnostics conflict_constraint = constraint_name;
  return jsonb_build_object('ok',false,'reason',case when conflict_constraint='ymr_bus_bulk_seat_holds_bus_id_seat_number_key' then 'unavailable' else 'pending' end);
end $$;

create or replace function public.release_ymr_bus_hold(p_reference text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from public.ymr_bus_seat_holds where reference=p_reference;
  delete from public.ymr_bus_bulk_seat_holds where reference=p_reference;
  update public.ymr_bus_reservation_batches set status='released' where reference=p_reference and status='pending';
end $$;

create or replace function public.confirm_ymr_bus_payment(p_reference text,p_amount_kobo integer,p_currency text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  batch public.ymr_bus_reservation_batches%rowtype;
  hold public.ymr_bus_seat_holds%rowtype;
  reservation public.bus_seat_reservations%rowtype;
  seat smallint;
  manifest jsonb;
  conflict_constraint text;
begin
  select * into batch from public.ymr_bus_reservation_batches where reference=p_reference for update;
  if batch.reference is not null then
    if batch.status='success' then
      select jsonb_agg(jsonb_build_object('seat_number',r.seat_number,'ticket_id',r.ticket_id) order by r.seat_number)
        into manifest from public.bus_seat_reservations r where r.reservation_group_reference=p_reference;
      select * into reservation from public.bus_seat_reservations where reservation_group_reference=p_reference order by seat_number limit 1;
      return jsonb_build_object('ok',true,'kind','bulk','full_name','Bulk Reservation','route_name',reservation.route_name,
        'bus_number',reservation.bus_number,'departure_date',reservation.departure_date,'booking_reference',batch.group_ticket_id,
        'total_seats',cardinality(batch.seat_numbers),'seats',coalesce(manifest,'[]'::jsonb),'amount_kobo',batch.amount_kobo);
    end if;
    if batch.status<>'pending' then return jsonb_build_object('ok',false,'reason','hold_missing'); end if;
    if batch.amount_kobo<>p_amount_kobo then return jsonb_build_object('ok',false,'reason','amount_mismatch'); end if;
    if upper(p_currency)<>'NGN' then return jsonb_build_object('ok',false,'reason','currency_mismatch'); end if;
    if (select count(*) from public.ymr_bus_bulk_seat_holds where reference=p_reference)<>cardinality(batch.seat_numbers) then
      return jsonb_build_object('ok',false,'reason','hold_missing');
    end if;
    foreach seat in array batch.seat_numbers loop
      insert into public.bus_seat_reservations(bus_id,seat_number,full_name,phone_number,email,payment_reference,payment_status,reservation_group_reference)
      values(batch.bus_id,seat,'Bulk Reservation',batch.coordinator_phone,batch.coordinator_email,p_reference,'success',p_reference)
      returning * into reservation;
    end loop;
    update public.ymr_bus_reservation_batches set status='success',confirmed_at=now() where reference=p_reference;
    delete from public.ymr_bus_bulk_seat_holds where reference=p_reference;
    select jsonb_agg(jsonb_build_object('seat_number',r.seat_number,'ticket_id',r.ticket_id) order by r.seat_number)
      into manifest from public.bus_seat_reservations r where r.reservation_group_reference=p_reference;
    return jsonb_build_object('ok',true,'kind','bulk','full_name','Bulk Reservation','route_name',reservation.route_name,
      'bus_number',reservation.bus_number,'departure_date',reservation.departure_date,'booking_reference',batch.group_ticket_id,
      'total_seats',cardinality(batch.seat_numbers),'seats',coalesce(manifest,'[]'::jsonb),'amount_kobo',batch.amount_kobo);
  end if;

  select * into hold from public.ymr_bus_seat_holds where reference=p_reference for update;
  if hold.reference is null then
    select * into reservation from public.bus_seat_reservations where payment_reference=p_reference limit 1;
    if reservation.id is not null then return jsonb_build_object('ok',true,'kind','single','full_name',reservation.full_name,'route_name',reservation.route_name,'bus_number',reservation.bus_number,'seat_number',reservation.seat_number,'ticket_id',reservation.ticket_id,'departure_date',reservation.departure_date); end if;
    return jsonb_build_object('ok',false,'reason','hold_missing');
  end if;
  if hold.amount_kobo<>p_amount_kobo then return jsonb_build_object('ok',false,'reason','amount_mismatch'); end if;
  if upper(p_currency)<>'NGN' then return jsonb_build_object('ok',false,'reason','currency_mismatch'); end if;
  insert into public.bus_seat_reservations(bus_id,seat_number,full_name,phone_number,email,payment_reference,payment_status)
  values(hold.bus_id,hold.seat_number,hold.full_name,hold.phone_number,hold.email,p_reference,'success') returning * into reservation;
  delete from public.ymr_bus_seat_holds where reference=p_reference;
  return jsonb_build_object('ok',true,'kind','single','full_name',reservation.full_name,'route_name',reservation.route_name,'bus_number',reservation.bus_number,'seat_number',reservation.seat_number,'ticket_id',reservation.ticket_id,'departure_date',reservation.departure_date);
exception when unique_violation then
  get stacked diagnostics conflict_constraint = constraint_name;
  if conflict_constraint = 'bus_seat_reservations_unique_seat' then return jsonb_build_object('ok',false,'reason','seat_taken'); end if;
  if conflict_constraint = 'bus_seat_reservations_unique_email' then return jsonb_build_object('ok',false,'reason','email_taken'); end if;
  if conflict_constraint = 'bus_seat_reservations_unique_phone' then return jsonb_build_object('ok',false,'reason','phone_taken'); end if;
  return jsonb_build_object('ok',false,'reason','seat_or_contact_conflict','constraint',conflict_constraint);
end $$;

create or replace view public.ymr_bus_seat_availability with (security_barrier=true) as
  select bus_id,seat_number from public.bus_seat_reservations
  union select bus_id,seat_number from public.ymr_bus_seat_holds
  union select bus_id,seat_number from public.ymr_bus_bulk_seat_holds;
revoke all on public.ymr_bus_seat_availability from public, authenticated;
grant select on public.ymr_bus_seat_availability to anon;

revoke all on function public.hold_ymr_bus_seats_bulk(text,smallint[],text,text,text) from public,anon,authenticated;
grant execute on function public.hold_ymr_bus_seats_bulk(text,smallint[],text,text,text) to service_role;
revoke all on function public.hold_ymr_bus_seat(text,smallint,text,text,text,text) from public,anon,authenticated;
grant execute on function public.hold_ymr_bus_seat(text,smallint,text,text,text,text) to service_role;
revoke all on function public.release_ymr_bus_hold(text) from public,anon,authenticated;
grant execute on function public.release_ymr_bus_hold(text) to service_role;
revoke all on function public.confirm_ymr_bus_payment(text,integer,text) from public,anon,authenticated;
grant execute on function public.confirm_ymr_bus_payment(text,integer,text) to service_role;
