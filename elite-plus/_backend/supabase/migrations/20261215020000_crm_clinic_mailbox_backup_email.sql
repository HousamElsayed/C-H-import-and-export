-- Clinic mailboxes are the logins (habiba@eliteplusclinic.com …, hosted on Zoho). A personal email is kept only as a
-- verified BACKUP for password recovery ("send the link to my backup email").
--   staff.personal_email_at  = the login (clinic) mailbox was proven with a one-time link (crm_email_verified)
--   staff.backup_email(_at)  = personal backup address, verified with a 6-digit code sent by the crm-admin function
-- One-time codes live in staff_codes: no API grants at all (service role only), so nobody can read a hash.

alter table public.staff
  add column if not exists backup_email text check (backup_email is null or char_length(backup_email) <= 254),
  add column if not exists backup_email_at timestamptz,
  add column if not exists recover_sent_at timestamptz;

create table if not exists public.staff_codes (
  user_id    uuid primary key references public.staff(user_id) on delete cascade,
  code_hash  text not null,
  expires_at timestamptz not null,
  tries      int not null default 0,
  sent_count int not null default 1,
  window_at  timestamptz not null default now()
);
alter table public.staff_codes enable row level security;
revoke all on public.staff_codes from anon, authenticated;

-- Staff directory: admins also see each person's backup email and whether it is verified.
drop function if exists public.crm_staff_directory();
create function public.crm_staff_directory()
returns table (user_id uuid, full_name text, email text, role text, branch text, active boolean, can_schedule boolean,
               email_verified boolean, can_see_previous boolean, backup_email text, backup_verified boolean)
language sql stable security definer set search_path = '' as $$
  select s.user_id, s.full_name, case when private.is_admin() then s.email end, s.role, s.branch, s.active,
         s.can_schedule, s.personal_email_at is not null, s.can_see_previous,
         case when private.is_admin() then s.backup_email end, s.backup_email_at is not null
    from public.staff s where private.is_staff() order by s.full_name nulls last;
$$;
revoke all on function public.crm_staff_directory() from public, anon;
grant execute on function public.crm_staff_directory() to authenticated;
