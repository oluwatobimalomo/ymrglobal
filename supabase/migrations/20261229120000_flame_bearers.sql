create table if not exists public.flame_bearers (
  id uuid primary key default gen_random_uuid(),
  full_name text not null check (length(btrim(full_name)) between 1 and 100),
  email text not null check (length(btrim(email)) <= 200),
  phone text not null check (length(btrim(phone)) between 5 and 30),
  whatsapp text not null check (length(btrim(whatsapp)) between 5 and 30),
  plans text[] not null check (cardinality(plans) > 0),
  other_plan text,
  created_at timestamptz not null default now()
);
alter table public.flame_bearers enable row level security;
revoke all on public.flame_bearers from public, anon, authenticated;
