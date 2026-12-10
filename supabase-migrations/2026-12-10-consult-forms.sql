-- Consultation forms
-- Run once in Supabase → SQL Editor.

-- Every booking gets its own secret link for its consultation form
alter table appointments add column if not exists consult_token text default replace(gen_random_uuid()::text, '-', '');
update appointments set consult_token = replace(gen_random_uuid()::text, '-', '') where consult_token is null;
create unique index if not exists appointments_consult_token_key on appointments (consult_token);

-- Clients' answers. Private health information: only Vihara admins can read them.
-- (Clients submit through the booking site's server, never directly.)
create table if not exists consult_responses (
  id              uuid primary key default gen_random_uuid(),
  appointment_id  uuid not null unique references appointments(id) on delete cascade,
  client_id       uuid references clients(id) on delete set null,
  form_key        text not null,
  answers         jsonb not null,
  submitted_at    timestamptz not null default now()
);
alter table consult_responses enable row level security;
drop policy if exists "Vihara admin full access" on consult_responses;
create policy "Vihara admin full access" on consult_responses for all to authenticated
  using (public.is_vihara_admin()) with check (public.is_vihara_admin());
