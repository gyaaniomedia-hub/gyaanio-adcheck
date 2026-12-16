-- Lead Cost Benchmark: one row per comparison (benchmark edge function), plus Dubai seed rows.
-- Only the edge functions (service role) read or write this table.
create table if not exists public.benchmark_entries (
  id bigint generated always as identity primary key,
  created_at timestamptz not null default now(),
  source text not null default 'user',     -- user | gyaanio (anonymised Gyaanio managed campaigns)
  who text not null,                       -- one advertiser: ip:<hash>, acct:<uuid>, or gyaanio:<client code>
  ip_hash text,
  account_id uuid,                         -- AdCheck Pro account, for the progress chart
  share boolean not null default true,     -- visitor agreed to add this result, anonymously, to the Dubai benchmark
  excluded boolean not null default false, -- set true by hand to drop an obviously wrong entry from peer groups
  platform text not null check (platform in ('google', 'meta')),
  segment text not null check (segment in ('offplan', 'ready', 'luxury', 'rental')),
  objective text,
  area text,
  month date not null,
  spend numeric not null,
  leads int not null,
  qualified int,
  cpl numeric,                             -- AED per lead, null when there were no leads
  verdict text,
  bench_cpl numeric,
  bench_kind text                          -- dubai | reference
);
create index if not exists benchmark_entries_peer on public.benchmark_entries (platform, month desc) where share and not excluded;
create index if not exists benchmark_entries_ip_time on public.benchmark_entries (ip_hash, created_at desc);
create index if not exists benchmark_entries_time on public.benchmark_entries (created_at desc);
create index if not exists benchmark_entries_account on public.benchmark_entries (account_id, month);
alter table public.benchmark_entries enable row level security;

comment on table public.benchmark_entries is 'Lead Cost Benchmark (benchmark edge function): visitor comparisons and anonymised Gyaanio seed campaigns. A Dubai peer group shows only with 10+ different advertisers.';
