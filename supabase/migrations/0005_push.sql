-- Push notifications: phones that asked to hear about new Bible versions and features, and what was sent.
--
-- Only the service role touches these tables (the `push` function and scripts/announce.ts): RLS is on and
-- there are no policies. A phone is stored without its owner's account, so a token says nothing about who
-- it belongs to; turning notifications off in the app deletes the row, and with it everything we know.

create table if not exists public.announcements (
  id         bigint      generated always as identity primary key,
  title      text        not null,
  body       text        not null,
  data       jsonb       not null default '{}',
  -- Phones it was handed over for, and how many of them Apple confirmed (announce.ts --check).
  accepted   integer     not null default 0,
  delivered  integer     not null default 0,
  sent_at    timestamptz not null default now(),
  -- The same announcement is one row: running it again only reaches phones an interrupted run missed.
  unique (title, body)
);

create table if not exists public.push_tokens (
  token       text        primary key check (token ~ '^Expo(nent)?PushToken\[[A-Za-z0-9_-]{10,64}\]$'),
  app_version text,
  -- Set by hand for our own phones: `announce.ts --test` sends to these only.
  is_test     boolean     not null default false,
  -- The last announcement handed over for this phone, and Expo's receipt number until it has been checked.
  announced   bigint      references public.announcements (id) on delete set null,
  ticket      text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table public.push_tokens enable row level security;
alter table public.announcements enable row level security;
revoke all on public.push_tokens, public.announcements from public, anon, authenticated;
-- Since October 30, 2026 Supabase no longer gives new tables to the service role by itself.
grant select, insert, update, delete on public.push_tokens, public.announcements to service_role;
