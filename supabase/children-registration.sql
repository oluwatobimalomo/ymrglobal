-- Run once in the Supabase SQL Editor to enable the City Takers Kids form.
-- Public submissions are insert-only; Secretariat members can read responses.

create table if not exists public.children_registrations (
  id uuid primary key default gen_random_uuid(),
  child_name text not null,
  parent_contact text not null,
  parent_email text not null,
  age smallint not null,
  date_of_birth date not null,
  denomination text not null,
  denomination_other text,
  meal_allergies text,
  bible_quiz_interest text not null,
  created_at timestamptz not null default now(),
  constraint children_registration_name_length check (length(btrim(child_name)) between 1 and 120),
  constraint children_registration_contact_length check (length(btrim(parent_contact)) between 5 and 40),
  constraint children_registration_email_length check (length(btrim(parent_email)) <= 200),
  constraint children_registration_email_format check (btrim(parent_email) ~* '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  constraint children_registration_age_valid check (age between 0 and 17),
  constraint children_registration_denomination_valid check (denomination in ('RCCG', 'Others')),
  constraint children_registration_other_required check (
    (denomination = 'RCCG' and denomination_other is null)
    or (denomination = 'Others' and length(btrim(coalesce(denomination_other, ''))) between 1 and 120)
  ),
  constraint children_registration_allergies_length check (meal_allergies is null or length(btrim(meal_allergies)) <= 1000),
  constraint children_registration_quiz_valid check (bible_quiz_interest in ('Yes', 'No'))
);

alter table public.children_registrations enable row level security;
revoke all on table public.children_registrations from public, anon, authenticated;
grant usage on schema public to anon;
grant insert (child_name, parent_contact, parent_email, age, date_of_birth, denomination, denomination_other, meal_allergies, bible_quiz_interest)
  on table public.children_registrations to anon;

drop policy if exists "Public can submit children registrations" on public.children_registrations;
create policy "Public can submit children registrations"
  on public.children_registrations for insert to anon with check (true);

grant usage on schema public to authenticated;
grant select on table public.children_registrations to authenticated;
drop policy if exists "Secretariat can read children registrations" on public.children_registrations;
create policy "Secretariat can read children registrations"
  on public.children_registrations for select to authenticated
  using (exists (
    select 1 from public.team_access
    where team_access.user_id = (select auth.uid()) and team_access.team = 'secretariat'
  ));
drop policy if exists "Restrict children registrations to Secretariat" on public.children_registrations;
create policy "Restrict children registrations to Secretariat"
  on public.children_registrations as restrictive for select to authenticated
  using (exists (
    select 1 from public.team_access
    where team_access.user_id = (select auth.uid()) and team_access.team = 'secretariat'
  ));

comment on table public.children_registrations is
  'YMR City Takers Kids registrations. Public API access is insert-only; Secretariat has read access.';
