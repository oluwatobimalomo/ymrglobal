-- Bring the live testimony inbox in line with the public submission form.
alter table public.testimony_submissions
  add column if not exists gender text,
  add column if not exists email text,
  add column if not exists phone text,
  add column if not exists mode_of_participation text,
  add column if not exists location text;

-- Public form submissions remain insert-only. Status is assigned by the table default.
revoke all on table public.testimony_submissions from public, anon, authenticated;
grant usage on schema public to anon;
grant insert (name, gender, email, phone, mode_of_participation, location, category, testimony)
  on table public.testimony_submissions to anon;

drop policy if exists "Public can submit testimonies for review" on public.testimony_submissions;
create policy "Public can submit testimonies for review"
  on public.testimony_submissions
  for insert
  to anon
  with check (status = 'pending');
