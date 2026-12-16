-- Privacy retention (UAE PDPL, agreed 16 Dec 2026, see privacy.html section 4):
--   hashed IP addresses: 90 days; report and lead requests: 24 months.
-- Runs every day at 02:15 UTC with pg_cron. Run by hand with: select public.privacy_retention();
create extension if not exists pg_cron;

create or replace function public.privacy_retention() returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  ip_cut timestamptz := now() - interval '90 days';
  lead_cut timestamptz := now() - interval '24 months';
  r jsonb := '{}'::jsonb;
  n int;
begin
  update adcheck_events set ip_hash = 'expired' where created_at < ip_cut and ip_hash <> 'expired'; get diagnostics n = row_count; r := r || jsonb_build_object('adcheck_events_ip', n);
  update aivis_events   set ip_hash = 'expired' where created_at < ip_cut and ip_hash <> 'expired'; get diagnostics n = row_count; r := r || jsonb_build_object('aivis_events_ip', n);
  update adcheck_leads  set ip_hash = 'expired' where created_at < ip_cut and ip_hash <> 'expired'; get diagnostics n = row_count; r := r || jsonb_build_object('adcheck_leads_ip', n);
  update aivis_leads    set ip_hash = 'expired' where created_at < ip_cut and ip_hash <> 'expired'; get diagnostics n = row_count; r := r || jsonb_build_object('aivis_leads_ip', n);
  -- Benchmark: drop the IP link. Each old visitor entry becomes its own anonymous advertiser.
  update benchmark_entries set ip_hash = null, who = 'old:' || id where created_at < ip_cut and (ip_hash is not null or who like 'ip:%'); get diagnostics n = row_count; r := r || jsonb_build_object('benchmark_ip', n);
  delete from pro_login_codes where created_at < ip_cut; get diagnostics n = row_count; r := r || jsonb_build_object('login_codes', n);
  delete from pro_sessions where expires_at < ip_cut; get diagnostics n = row_count; r := r || jsonb_build_object('sessions', n);
  -- Leads: 24 months after the last request from the same email.
  delete from adcheck_leads l where l.created_at < lead_cut and not exists (select 1 from adcheck_leads x where x.email = l.email and x.created_at >= lead_cut); get diagnostics n = row_count; r := r || jsonb_build_object('adcheck_leads', n);
  delete from aivis_leads l where l.created_at < lead_cut and not exists (select 1 from aivis_leads x where x.email = l.email and x.created_at >= lead_cut); get diagnostics n = row_count; r := r || jsonb_build_object('aivis_leads', n);
  return r;
end $$;
revoke all on function public.privacy_retention() from public, anon, authenticated;

select cron.unschedule('privacy-retention') where exists (select 1 from cron.job where jobname = 'privacy-retention');
select cron.schedule('privacy-retention', '15 2 * * *', 'select public.privacy_retention()');
