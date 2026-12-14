-- Security hardening after the pre-launch review (14 Dec 2026).
-- 1. Owner accounts: only an owner may manage admin accounts, grant can_schedule / can_see_previous, or erase a patient
--    (enforced in the crm-admin function). Start: the clinic's main admin login (info@). Other admins keep their daily work.
-- 2. Least privilege: the public (anon) key gets nothing on CRM tables; no TRUNCATE / TRIGGER / REFERENCES anywhere;
--    appointments are written only through the database functions. New tables and functions are not exposed by default.
-- 3. Timeline integrity: notes typed in the CRM always carry the real author, the current time and no system metadata.
-- 4. Previous clients' photos and follow-ups follow the same rule as their files (can_see_previous).
-- 5. Housekeeping: drop the leftover connection-test table; keep website rate-limit records 30 days only.

-- 1 ---------------------------------------------------------------------------------------------
alter table public.staff add column if not exists is_owner boolean not null default false;
update public.staff set is_owner = true where lower(email) = 'info@eliteplusclinic.com';

-- 2 ---------------------------------------------------------------------------------------------
revoke all on public.appointments, public.campaigns, public.clinic_closures, public.clinic_hours, public.clinics,
              public.lead_photos, public.campaign_report from anon;
revoke truncate, references, trigger on all tables in schema public from anon, authenticated;
revoke insert, update, delete on public.appointments from authenticated;           -- crm_log_contact / crm_appointment_update only
revoke update on public.lead_photos from authenticated;                             -- add + admin delete only
revoke insert, update, delete on public.campaign_report from authenticated;         -- read-only report view
revoke execute on function public.touch_updated_at() from public, anon, authenticated;   -- trigger functions
revoke execute on function private.leads_channel() from public, anon, authenticated;
alter default privileges in schema public revoke all on tables from anon;
alter default privileges in schema public revoke execute on functions from public, anon;

-- 3 ---------------------------------------------------------------------------------------------
-- Runs as the caller: direct inserts from the CRM arrive as role "authenticated"; database functions (security definer,
-- e.g. call outcomes, photo log) run as the owner and keep their own author / metadata.
create or replace function private.lead_events_stamp() returns trigger
language plpgsql set search_path = '' as $$
begin
  if current_user = 'authenticated' then
    new.author := auth.uid();
    new.author_name := coalesce((select coalesce(s.full_name, s.email) from public.staff s where s.user_id = auth.uid()), new.author_name);
    new.created_at := now();
    new.meta := '{}'::jsonb;
  end if;
  return new;
end $$;
revoke execute on function private.lead_events_stamp() from public, anon, authenticated;
drop trigger if exists lead_events_stamp on public.lead_events;
create trigger lead_events_stamp before insert on public.lead_events for each row execute function private.lead_events_stamp();

-- 4 ---------------------------------------------------------------------------------------------
alter policy lead_photos_staff_read on storage.objects using (
  bucket_id = 'lead-photos' and exists (select 1 from public.leads l
    where l.id::text = split_part(objects.name, '/', 1) and private.staff_can_see(l.branch)
      and (l.status <> 'cold' or private.can_see_previous())));
alter policy lead_photos_read on public.lead_photos using (
  exists (select 1 from public.leads l where l.id = lead_photos.lead_id and private.staff_can_see(l.branch)
            and (l.status <> 'cold' or private.can_see_previous())));
alter policy postop_read on public.postop_followups using (
  exists (select 1 from public.leads l where l.id = postop_followups.lead_id and private.staff_can_see(l.branch)
            and (l.status <> 'cold' or private.can_see_previous())));

-- 5 ---------------------------------------------------------------------------------------------
drop table if exists public._conn_test;
select cron.unschedule(jobid) from cron.job where jobname = 'lead-requests-retention';
select cron.schedule('lead-requests-retention', '40 1 * * *',
  $$delete from public.lead_requests where created_at < now() - interval '30 days'$$);
