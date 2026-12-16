-- AdCheck Pro: accounts, email code sign in, sessions, usage metering and billing events.
-- New tables only. Nothing here touches the CRM tables or the existing adcheck_* / aivis_* tables.
-- Row level security is on with no policies, so only the edge functions (service role) can read or write.

create table if not exists public.pro_accounts (
  id uuid primary key default gen_random_uuid(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  email text not null unique check (email = lower(email)),
  name text,
  company text,
  whatsapp text,
  plan text not null default 'free' check (plan in ('free', 'pro', 'brokerage', 'developer')),
  plan_status text not null default 'none',          -- none | active | trialing | past_due | canceled
  plan_interval text,                                 -- month | year | null for manual grants
  plan_period_start timestamptz,                      -- monthly allowances reset every 30 days from here
  plan_expires_at timestamptz,                        -- end of the paid period (Stripe current_period_end, or manual grant end)
  provider text,                                      -- stripe | manual
  stripe_customer_id text unique,
  stripe_subscription_id text,
  cancel_at_period_end boolean not null default false,
  seats int not null default 1,
  founding boolean not null default false,
  team_id uuid references public.pro_accounts(id) on delete set null,  -- set for brokerage team members: the owner's account
  last_login_at timestamptz,
  note text
);
create index if not exists pro_accounts_team on public.pro_accounts (team_id);
alter table public.pro_accounts enable row level security;

create table if not exists public.pro_login_codes (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  email text not null,
  code_hash text not null,
  ip_hash text not null,
  expires_at timestamptz not null,
  attempts int not null default 0,
  used_at timestamptz
);
create index if not exists pro_login_codes_email on public.pro_login_codes (email, created_at desc);
create index if not exists pro_login_codes_ip on public.pro_login_codes (ip_hash, created_at desc);
alter table public.pro_login_codes enable row level security;

create table if not exists public.pro_sessions (
  token_hash text primary key,
  account_id uuid not null references public.pro_accounts(id) on delete cascade,
  created_at timestamptz not null default now(),
  expires_at timestamptz not null
);
create index if not exists pro_sessions_account on public.pro_sessions (account_id);
alter table public.pro_sessions enable row level security;

create table if not exists public.pro_usage (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  account_id uuid not null references public.pro_accounts(id) on delete cascade,  -- the plan owner whose allowance is used
  member_id uuid references public.pro_accounts(id) on delete set null,           -- who ran it
  tool text not null check (tool in ('check', 'listing', 'aivis'))
);
create index if not exists pro_usage_account_tool_time on public.pro_usage (account_id, tool, created_at desc);
alter table public.pro_usage enable row level security;

create table if not exists public.pro_billing_events (
  id text primary key,                                -- Stripe event id, or manual-<uuid>
  created_at timestamptz not null default now(),
  provider text not null,                             -- stripe | manual
  type text not null,
  account_id uuid references public.pro_accounts(id) on delete set null,
  summary jsonb
);
alter table public.pro_billing_events enable row level security;

comment on table public.pro_accounts is 'AdCheck Pro accounts (pro-auth, pro-billing, stripe-webhook edge functions). One row per email. Team members point to the owner with team_id.';
comment on table public.pro_login_codes is 'AdCheck Pro: 6 digit sign in codes, stored hashed, valid 10 minutes.';
comment on table public.pro_sessions is 'AdCheck Pro: signed in browsers. Token stored hashed, valid 60 days.';
comment on table public.pro_usage is 'AdCheck Pro: one row per paid use of a tool, for monthly allowances.';
comment on table public.pro_billing_events is 'AdCheck Pro: processed Stripe webhook events (idempotency) and manual grants.';
