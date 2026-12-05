-- End of day balancing (EFTPOS, cash, bank transfers)
-- Run once in Supabase → SQL Editor.

-- Which location took each payment (so each location's till can be balanced)
alter table payments add column if not exists location_id uuid;

-- One saved end-of-day count per location per day
create table if not exists day_closes (
  id           uuid primary key default gen_random_uuid(),
  close_date   date not null,
  location_id  uuid not null,
  expected     jsonb not null default '{}'::jsonb,   -- what the system recorded, by payment method
  counted      jsonb not null default '{}'::jsonb,   -- what staff counted / the EFTPOS machine printed
  cash_float   numeric(8,2),
  notes        text,
  closed_by    text,
  created_at   timestamptz not null default now(),
  unique (close_date, location_id)
);
alter table day_closes enable row level security;
drop policy if exists "Vihara admin full access" on day_closes;
create policy "Vihara admin full access" on day_closes for all to authenticated
  using (public.is_vihara_admin()) with check (public.is_vihara_admin());
