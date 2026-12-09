-- AdCheck usage log, rate limiting and leads. Only the edge functions (service role) read or write these.
create table if not exists public.adcheck_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  ip_hash text not null,
  kind text not null default 'single',          -- single | audit | blocked
  has_image boolean not null default false,
  language text,
  verdict text,
  score int,
  fails int,
  offplan boolean,
  source text,                                    -- text | url | image
  ms int,
  error text
);
create index if not exists adcheck_events_ip_time on public.adcheck_events (ip_hash, created_at desc);
create index if not exists adcheck_events_time on public.adcheck_events (created_at desc);
alter table public.adcheck_events enable row level security;

create table if not exists public.adcheck_leads (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  ip_hash text not null,
  name text not null,
  email text not null,
  whatsapp text,
  brokerage text,
  page text,
  context jsonb,
  utm jsonb,
  crm_status text
);
create index if not exists adcheck_leads_time on public.adcheck_leads (created_at desc);
alter table public.adcheck_leads enable row level security;

comment on table public.adcheck_events is 'AdCheck: one row per check request (adcheck edge function). Used for usage stats and rate limits. No ad text stored.';
comment on table public.adcheck_leads is 'AdCheck: people who unlocked a PDF report (adcheck-lead edge function). Forwarded to the CRM intake when ADCHECK_CRM_INTAKE_URL is set.';
