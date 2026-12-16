-- AI Visibility Check: usage log, rate limiting and leads. Only the edge functions (service role) read or write these.
create table if not exists public.aivis_events (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  ip_hash text not null,
  brand text,                -- company or project checked (business name, used for sales follow up)
  kind text,                 -- developer | project | brokerage | agency | business
  focus text,
  website text,              -- domain only
  engines text[],
  score int,
  mentioned int,
  answers int,
  ms int,
  engine_errors text[],
  error text
);
create index if not exists aivis_events_ip_time on public.aivis_events (ip_hash, created_at desc);
create index if not exists aivis_events_time on public.aivis_events (created_at desc);
alter table public.aivis_events enable row level security;

create table if not exists public.aivis_leads (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  ip_hash text not null,
  name text not null,
  email text not null,
  whatsapp text,
  company text,
  brand text,
  context jsonb,
  utm jsonb,
  crm_status text
);
create index if not exists aivis_leads_time on public.aivis_leads (created_at desc);
alter table public.aivis_leads enable row level security;

comment on table public.aivis_events is 'AI Visibility Check: one row per check (aivis edge function). Usage stats and rate limits.';
comment on table public.aivis_leads is 'AI Visibility Check: people who unlocked the full report (aivis-lead edge function). Forwarded to the CRM intake when AIVIS_CRM_INTAKE_URL is set.';
