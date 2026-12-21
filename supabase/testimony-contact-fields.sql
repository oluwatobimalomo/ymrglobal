-- Add contact and participation details for new testimony submissions.
-- Existing submissions remain unchanged; columns are nullable for legacy rows.
alter table public.testimony_submissions
  add column if not exists gender text,
  add column if not exists email text,
  add column if not exists phone text,
  add column if not exists mode_of_participation text,
  add column if not exists location text;

alter table public.testimony_submissions
  drop constraint if exists testimony_submissions_gender_valid,
  drop constraint if exists testimony_submissions_mode_valid;

alter table public.testimony_submissions
  add constraint testimony_submissions_gender_valid
    check (gender is null or gender in ('Female','Male','Prefer not to say')),
  add constraint testimony_submissions_mode_valid
    check (mode_of_participation is null or mode_of_participation in ('Physical','Online'));
