-- Stops people guessing gift card codes on the booking page.
-- Run once in Supabase → SQL Editor.
create table if not exists gift_card_attempts (
  id    bigint generated always as identity primary key,
  ip    text not null,
  at    timestamptz not null default now()
);
create index if not exists gift_card_attempts_ip_at on gift_card_attempts (ip, at);
-- Only the server uses this table (no public or staff access needed)
alter table gift_card_attempts enable row level security;
