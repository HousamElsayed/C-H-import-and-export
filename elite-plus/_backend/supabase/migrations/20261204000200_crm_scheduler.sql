-- Scheduler for the CRM: daily schedule to the admin's Telegram at 05:00 UTC (08:00 Istanbul) and a 1-hour SLA
-- check every 10 minutes. Secrets are generated inside the database (Vault) and never leave it: the cron job
-- reads them from Vault, and the edge functions verify a presented value through crm_secret_ok() (service role only).
create extension if not exists pg_net with schema extensions;
create extension if not exists pg_cron;

do $$
begin
  if not exists (select 1 from vault.secrets where name = 'crm_cron_secret') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'crm_cron_secret',
                                'pg_cron -> crm-daily shared secret');
  end if;
  if not exists (select 1 from vault.secrets where name = 'crm_bootstrap_token') then
    perform vault.create_secret(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'crm_bootstrap_token',
                                'one-time first-admin bootstrap for crm-admin (only works while no admin exists)');
  end if;
end $$;

create or replace function public.crm_secret_ok(p_name text, p_value text) returns boolean
language sql stable security definer set search_path = '' as $$
  select p_name in ('crm_cron_secret', 'crm_bootstrap_token')
     and char_length(coalesce(p_value, '')) >= 24
     and exists (select 1 from vault.decrypted_secrets s where s.name = p_name and s.decrypted_secret = p_value);
$$;
revoke all on function public.crm_secret_ok(text, text) from public, anon, authenticated;
grant execute on function public.crm_secret_ok(text, text) to service_role;

select cron.unschedule(jobid) from cron.job where jobname in ('crm-daily-schedule', 'crm-sla-check');
select cron.schedule('crm-daily-schedule', '0 5 * * *', $job$
  select net.http_post(
    url := 'https://wrkotkzgdzlpbbsgcoug.supabase.co/functions/v1/crm-daily',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'crm_cron_secret')),
    body := '{"action":"daily"}'::jsonb);
$job$);
select cron.schedule('crm-sla-check', '*/10 * * * *', $job$
  select net.http_post(
    url := 'https://wrkotkzgdzlpbbsgcoug.supabase.co/functions/v1/crm-daily',
    headers := jsonb_build_object('Content-Type', 'application/json',
      'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'crm_cron_secret')),
    body := '{"action":"sla"}'::jsonb);
$job$);
