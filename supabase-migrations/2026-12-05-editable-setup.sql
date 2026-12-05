-- Editable services, add-ons and staff (Admin → Setup)
-- Run once in Supabase → SQL Editor.

-- The menu (treatments, prices, add-ons, staff names/titles). Everyone can read it,
-- because the booking page needs it; only Vihara admins can change it.
create table if not exists catalogue_overrides (
  id          text primary key default 'main',
  data        jsonb not null,
  updated_at  timestamptz not null default now()
);
alter table catalogue_overrides enable row level security;
drop policy if exists "Anyone can read the menu" on catalogue_overrides;
create policy "Anyone can read the menu" on catalogue_overrides for select to anon, authenticated using (true);
drop policy if exists "Vihara admin full access" on catalogue_overrides;
create policy "Vihara admin full access" on catalogue_overrides for all to authenticated
  using (public.is_vihara_admin()) with check (public.is_vihara_admin());

-- Staff contact details and notes. Private: only Vihara admins can see or change them.
create table if not exists staff_details (
  staff_id    text primary key,
  phone       text,
  email       text,
  notes       text,
  updated_at  timestamptz not null default now()
);
alter table staff_details enable row level security;
drop policy if exists "Vihara admin full access" on staff_details;
create policy "Vihara admin full access" on staff_details for all to authenticated
  using (public.is_vihara_admin()) with check (public.is_vihara_admin());
