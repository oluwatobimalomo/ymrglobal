-- Paid YMR bus reservations: seat holds, one-time payments and 60-seat capacity.
-- Run in the Supabase SQL editor before enabling checkout.
alter table public.bus_seat_reservations drop constraint if exists bus_seat_reservations_seat_number_check;
alter table public.bus_seat_reservations add constraint bus_seat_reservations_seat_number_check check (seat_number between 1 and 60);
alter table public.bus_seat_reservations add column if not exists payment_reference text;
alter table public.bus_seat_reservations add column if not exists payment_status text not null default 'success';
-- Disable the legacy anonymous insert path; reservations now enter only after verified payment.
revoke insert on table public.bus_seat_reservations from public, anon, authenticated;
revoke insert (bus_id, seat_number, full_name, phone_number, email) on table public.bus_seat_reservations from anon;
drop policy if exists "Public can submit bus seat reservations" on public.bus_seat_reservations;
create unique index if not exists bus_seat_reservations_payment_reference_unique on public.bus_seat_reservations(payment_reference) where payment_reference is not null;

create table if not exists public.ymr_bus_seat_holds (
  reference text primary key,
  bus_id text not null references public.ymr_bus_fleet(id),
  seat_number smallint not null check (seat_number between 1 and 60),
  full_name text not null,
  phone_number text not null,
  email text not null,
  amount_kobo integer not null,
  authorization_url text,
  expires_at timestamptz not null default now() + interval '15 minutes',
  created_at timestamptz not null default now(),
  unique(bus_id, seat_number)
);
alter table public.ymr_bus_seat_holds add column if not exists authorization_url text;
create unique index if not exists ymr_bus_seat_holds_unique_email on public.ymr_bus_seat_holds(lower(btrim(email)));
create unique index if not exists ymr_bus_seat_holds_unique_phone on public.ymr_bus_seat_holds(regexp_replace(phone_number,'[^0-9]','','g'));
alter table public.ymr_bus_seat_holds enable row level security;
revoke all on public.ymr_bus_seat_holds from public, anon, authenticated;

create or replace function public.hold_ymr_bus_seat(p_bus_id text,p_seat_number smallint,p_full_name text,p_phone_number text,p_email text,p_reference text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare route public.ymr_bus_routes%rowtype; bus public.ymr_bus_fleet%rowtype; fare integer; normalized_phone text; conflict_constraint text;
begin
  -- Do not delete expired holds blindly: a Paystack checkout may still complete.
  -- The Edge Function releases a hold only after Paystack reports a terminal status.
  normalized_phone := regexp_replace(p_phone_number,'[^0-9]','','g');
  if exists(select 1 from public.bus_seat_reservations where lower(btrim(email))=lower(btrim(p_email)) or regexp_replace(phone_number,'[^0-9]','','g')=normalized_phone) then return jsonb_build_object('ok',false,'reason','duplicate'); end if;
  select * into bus from public.ymr_bus_fleet where id=p_bus_id for update;
  select * into route from public.ymr_bus_routes where route_order=bus.route_order;
  if bus.id is null or p_seat_number not between 1 and 60 then return jsonb_build_object('ok',false,'reason','unavailable'); end if;
  if exists(select 1 from public.bus_seat_reservations where bus_id=p_bus_id and seat_number=p_seat_number) then return jsonb_build_object('ok',false,'reason','unavailable'); end if;
  fare := case route.route_order when 16 then 300000 when 15 then 400000 when 1 then 400000 when 17 then 400000 when 18 then 400000 else 500000 end;
  insert into public.ymr_bus_seat_holds(reference,bus_id,seat_number,full_name,phone_number,email,amount_kobo)
  values(p_reference,p_bus_id,p_seat_number,btrim(p_full_name),btrim(p_phone_number),lower(btrim(p_email)),fare);
  return jsonb_build_object('ok',true,'email',lower(btrim(p_email)),'amount_kobo',fare,'ticket_id',route.route_code||'-'||lpad(bus.bus_number::text,2,'0')||'-'||lpad(p_seat_number::text,2,'0'));
exception when unique_violation then
  get stacked diagnostics conflict_constraint = constraint_name;
  if conflict_constraint in ('ymr_bus_seat_holds_unique_email','ymr_bus_seat_holds_unique_phone') then
    return jsonb_build_object('ok',false,'reason','pending');
  end if;
  return jsonb_build_object('ok',false,'reason','unavailable');
end $$;

create or replace function public.release_ymr_bus_hold(p_reference text)
returns void language sql security definer set search_path = '' as $$ delete from public.ymr_bus_seat_holds where reference=p_reference $$;

create or replace function public.confirm_ymr_bus_payment(p_reference text,p_amount_kobo integer,p_currency text)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare hold public.ymr_bus_seat_holds%rowtype; reservation public.bus_seat_reservations%rowtype; conflict_constraint text;
begin
  select * into hold from public.ymr_bus_seat_holds where reference=p_reference for update;
  if hold.reference is null then
    select * into reservation from public.bus_seat_reservations where payment_reference=p_reference;
    if reservation.id is not null then return jsonb_build_object('ok',true,'full_name',reservation.full_name,'route_name',reservation.route_name,'bus_number',reservation.bus_number,'seat_number',reservation.seat_number,'ticket_id',reservation.ticket_id,'departure_date',reservation.departure_date); end if;
    return jsonb_build_object('ok',false,'reason','hold_missing');
  end if;
  -- If a successful payment arrives after the hold timer, keep the seat when its
  -- hold row still exists. Expired holds are cleaned by the Edge Function only
  -- after Paystack has been checked for a completed payment.
  if hold.amount_kobo<>p_amount_kobo then return jsonb_build_object('ok',false,'reason','amount_mismatch'); end if;
  if upper(p_currency)<>'NGN' then return jsonb_build_object('ok',false,'reason','currency_mismatch'); end if;
  insert into public.bus_seat_reservations(bus_id,seat_number,full_name,phone_number,email,payment_reference,payment_status)
  values(hold.bus_id,hold.seat_number,hold.full_name,hold.phone_number,hold.email,p_reference,'success') returning * into reservation;
  delete from public.ymr_bus_seat_holds where reference=p_reference;
  return jsonb_build_object('ok',true,'full_name',reservation.full_name,'route_name',reservation.route_name,'bus_number',reservation.bus_number,'seat_number',reservation.seat_number,'ticket_id',reservation.ticket_id,'departure_date',reservation.departure_date);
exception when unique_violation then
  get stacked diagnostics conflict_constraint = constraint_name;
  if conflict_constraint = 'bus_seat_reservations_unique_seat' then
    return jsonb_build_object('ok',false,'reason','seat_taken');
  elsif conflict_constraint = 'bus_seat_reservations_unique_email' then
    return jsonb_build_object('ok',false,'reason','email_taken');
  elsif conflict_constraint = 'bus_seat_reservations_unique_phone' then
    return jsonb_build_object('ok',false,'reason','phone_taken');
  end if;
  return jsonb_build_object('ok',false,'reason','seat_or_contact_conflict','constraint',conflict_constraint);
end $$;

create or replace view public.ymr_bus_seat_availability with (security_barrier=true) as
 select bus_id,seat_number from public.bus_seat_reservations
 union
 select bus_id,seat_number from public.ymr_bus_seat_holds;
revoke all on public.ymr_bus_seat_availability from public, authenticated;
grant select on public.ymr_bus_seat_availability to anon;
revoke all on function public.hold_ymr_bus_seat(text,smallint,text,text,text,text) from public, anon, authenticated;
revoke all on function public.release_ymr_bus_hold(text) from public, anon, authenticated;
revoke all on function public.confirm_ymr_bus_payment(text,integer,text) from public, anon, authenticated;
grant execute on function public.hold_ymr_bus_seat(text,smallint,text,text,text,text) to service_role;
grant execute on function public.release_ymr_bus_hold(text) to service_role;
grant execute on function public.confirm_ymr_bus_payment(text,integer,text) to service_role;

-- Capacity and current fares. Route IDs/codes stay stable for ticket numbering.
update public.ymr_bus_routes set bus_count=case route_order when 1 then 2 when 2 then 3 when 3 then 1 when 4 then 3 when 5 then 3 when 6 then 2 when 7 then 2 when 8 then 1 when 9 then 1 when 10 then 1 when 11 then 1 when 12 then 2 when 13 then 2 when 15 then 5 when 16 then 1 when 17 then 1 when 18 then 6 else bus_count end,
 route_name=case route_order when 9 then 'Ilaje/Okitipupa' when 15 then 'Abeokuta' when 16 then 'Ijebu Ode' when 12 then 'Ado-Ekiti' else route_name end
where route_order<>14;
