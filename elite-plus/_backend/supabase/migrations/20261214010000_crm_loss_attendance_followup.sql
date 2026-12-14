-- Elite+ CRM: loss requests decided by the doctor, attendance after appointments, 6-month post-operation follow-up.
--
-- 1. Sales cannot close a lead. "Lost" from sales = a loss request (reason + comment) → Telegram to the doctor →
--    the doctor (can_schedule) confirms (lead goes straight to Previous clients) or keeps it open (back to sales with a note).
-- 2. After each appointment sales marks "showed up" (completed) or "no-show". A no-show flags the lead until sales logs a
--    call with the reason (or reschedules from the doctor's schedule).
-- 3. A completed operation opens 4 follow-up checkpoints: 1 week, 1 month, 3 months, 6 months.

alter table public.leads add column if not exists loss_status text check (loss_status is null or loss_status in ('pending', 'kept'));
alter table public.leads add column if not exists loss_reason text check (loss_reason is null or char_length(loss_reason) <= 60);
alter table public.leads add column if not exists loss_comment text check (loss_comment is null or char_length(loss_comment) <= 4000);
alter table public.leads add column if not exists loss_requested_at timestamptz;
alter table public.leads add column if not exists loss_requested_by uuid;
alter table public.leads add column if not exists loss_decided_at timestamptz;
alter table public.leads add column if not exists loss_decided_by uuid;
alter table public.leads add column if not exists loss_note text check (loss_note is null or char_length(loss_note) <= 2000);
alter table public.leads add column if not exists noshow_at timestamptz;

-- ---------------------------------------------------------------- 1. loss requests
create or replace function public.crm_loss_request(p_lead uuid, p_reason text, p_comment text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if l.status in ('cold', 'lost', 'spam') then raise exception 'LEAD_CLOSED'; end if;
  if l.loss_status = 'pending' then raise exception 'LOSS_PENDING'; end if;
  if char_length(coalesce(btrim(p_reason), '')) < 2 then raise exception 'LOST_REASON_REQUIRED'; end if;
  if char_length(coalesce(btrim(p_comment), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  update public.leads set loss_status = 'pending', loss_reason = btrim(p_reason), loss_comment = btrim(p_comment),
         loss_requested_at = now(), loss_requested_by = me.user_id, loss_decided_at = null, loss_decided_by = null, loss_note = null,
         first_response_at = coalesce(first_response_at, now()), last_contact_at = now(), contact_attempts = contact_attempts + 1,
         next_follow_up = null, noshow_at = null, assigned_to = coalesce(assigned_to, me.user_id::text)
   where id = l.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'call', btrim(p_comment),
          jsonb_build_object('outcome', 'lost_request', 'from', l.status, 'to', l.status, 'lost_reason', btrim(p_reason)));
  begin
    perform net.http_post(
      url := 'https://wrkotkzgdzlpbbsgcoug.supabase.co/functions/v1/crm-daily',
      headers := jsonb_build_object('Content-Type', 'application/json',
        'x-cron-secret', (select decrypted_secret from vault.decrypted_secrets where name = 'crm_cron_secret')),
      body := jsonb_build_object('action', 'loss_alert', 'lead_id', l.id));
  exception when others then null;
  end;
  return jsonb_build_object('ok', true);
end $$;

create or replace function public.crm_loss_decide(p_lead uuid, p_decision text, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me public.staff; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active and can_schedule;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into l from public.leads where id = p_lead for update;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if l.loss_status is distinct from 'pending' then raise exception 'NOT_PENDING'; end if;
  if p_decision is null or p_decision not in ('confirm', 'keep') then raise exception 'BAD_DECISION'; end if;
  if char_length(coalesce(btrim(p_note), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  if p_decision = 'confirm' then
    update public.leads set status = 'cold', cold_at = now(), lost_reason = l.loss_reason, loss_status = null,
           loss_decided_at = now(), loss_decided_by = me.user_id, loss_note = btrim(p_note), next_follow_up = null, noshow_at = null
     where id = l.id;
    update public.appointments set status = 'cancelled' where lead_id = l.id and status in ('scheduled', 'confirmed');
  else
    update public.leads set loss_status = 'kept', loss_decided_at = now(), loss_decided_by = me.user_id, loss_note = btrim(p_note),
           next_follow_up = now()
     where id = l.id;
  end if;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', btrim(p_note),
          jsonb_build_object('action', 'loss_decision', 'decision', p_decision, 'lost_reason', l.loss_reason));
  return jsonb_build_object('ok', true, 'decision', p_decision);
end $$;

-- Calls: "lost" directly only for the doctor (moves to Previous clients); any call clears a no-show flag and a kept-loss note.
do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_log_contact(uuid,text,text,timestamptz,timestamptz,int,text,text,numeric,text)'::regprocedure);
  if position($a$    v_status := 'lost';$a$ in d) = 0
     or position($a$    next_follow_up    = case when v_status in ('lost') then null else p_follow_up end,$a$ in d) = 0
     or position($a$    lost_reason       = case when v_status = 'lost' then btrim(p_lost_reason) else null end,$a$ in d) = 0 then
    raise exception 'crm_log_contact pattern missing';
  end if;
  d := replace(d, $a$    v_status := 'lost';$a$, $a$    if not me.can_schedule then raise exception 'LOSS_NEEDS_DOCTOR'; end if;
    v_status := 'cold';$a$);
  d := replace(d, $a$    next_follow_up    = case when v_status in ('lost') then null else p_follow_up end,$a$,
                  $a$    next_follow_up    = case when v_status in ('lost', 'cold') then null else p_follow_up end,
    cold_at           = case when v_status = 'cold' then now() else cold_at end,
    noshow_at         = null,
    loss_status       = case when loss_status = 'kept' then null else loss_status end,$a$);
  d := replace(d, $a$    lost_reason       = case when v_status = 'lost' then btrim(p_lost_reason) else null end,$a$,
                  $a$    lost_reason       = case when v_status in ('lost', 'cold') then btrim(p_lost_reason) else null end,$a$);
  execute d;
end $$;

-- ---------------------------------------------------------------- 2 + 3. attendance and post-operation follow-up
create table if not exists public.postop_followups (
  id             uuid primary key default gen_random_uuid(),
  lead_id        uuid not null references public.leads(id) on delete cascade,
  appointment_id uuid references public.appointments(id) on delete set null,
  op_date        date not null,
  checkpoint     text not null check (checkpoint in ('1w', '1m', '3m', '6m')),
  due_on         date not null,
  done_at        timestamptz,
  done_by        uuid,
  done_name      text,
  note           text check (note is null or char_length(note) <= 2000),
  unique (appointment_id, checkpoint)
);
create index if not exists postop_due_idx on public.postop_followups (due_on) where done_at is null;
alter table public.postop_followups enable row level security;
revoke all on public.postop_followups from anon, authenticated;
grant select on public.postop_followups to authenticated;
drop policy if exists postop_read on public.postop_followups;
create policy postop_read on public.postop_followups for select to authenticated
  using (exists (select 1 from public.leads l where l.id = postop_followups.lead_id and private.staff_can_see(l.branch)));

create or replace function public.crm_followup_done(p_id uuid, p_note text) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare me public.staff; f public.postop_followups; l public.leads;
begin
  select * into me from public.staff where user_id = auth.uid() and active;
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into f from public.postop_followups where id = p_id for update;
  if not found then raise exception 'NOT_FOUND'; end if;
  select * into l from public.leads where id = f.lead_id;
  if not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  if char_length(coalesce(btrim(p_note), '')) < 3 then raise exception 'COMMENT_REQUIRED'; end if;
  update public.postop_followups set done_at = now(), done_by = me.user_id, done_name = coalesce(me.full_name, me.email), note = btrim(p_note)
   where id = f.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (f.lead_id, me.user_id, coalesce(me.full_name, me.email), case when me.can_schedule then 'medical' else 'note' end, btrim(p_note),
          jsonb_build_object('action', 'postop', 'checkpoint', f.checkpoint));
  return jsonb_build_object('ok', true);
end $$;

do $$ declare d text; begin
  d := pg_get_functiondef('public.crm_appointment_update(uuid,text,text,timestamptz,int,numeric,text)'::regprocedure);
  if position($a$    update public.appointments set starts_at = v_s, ends_at = v_e, block_id = v_block, status = 'scheduled' where id = a.id;$a$ in d) = 0
     or position($a$    update public.appointments set status = v_new where id = a.id;$a$ in d) = 0 then
    raise exception 'crm_appointment_update pattern missing';
  end if;
  d := replace(d, $a$    update public.appointments set starts_at = v_s, ends_at = v_e, block_id = v_block, status = 'scheduled' where id = a.id;$a$,
                  $a$    update public.appointments set starts_at = v_s, ends_at = v_e, block_id = v_block, status = 'scheduled' where id = a.id;
    update public.leads set noshow_at = null where id = a.lead_id;$a$);
  d := replace(d, $a$    update public.appointments set status = v_new where id = a.id;$a$,
                  $a$    if v_new in ('completed', 'no_show') and a.starts_at > now() then raise exception 'NOT_YET'; end if;
    update public.appointments set status = v_new where id = a.id;
    if v_new = 'no_show' then update public.leads set noshow_at = now() where id = a.lead_id; end if;
    if v_new = 'completed' and a.kind = 'operation' then
      insert into public.postop_followups (lead_id, appointment_id, op_date, checkpoint, due_on)
      select a.lead_id, a.id, (a.starts_at at time zone c.timezone)::date, x.cp, ((a.starts_at at time zone c.timezone)::date + x.off)::date
        from public.clinics c, (values ('1w', interval '7 days'), ('1m', interval '1 month'), ('3m', interval '3 months'), ('6m', interval '6 months')) x(cp, off)
       where c.branch = a.branch
      on conflict do nothing;
    end if;$a$);
  execute d;
end $$;

revoke all on function public.crm_loss_request(uuid, text, text), public.crm_loss_decide(uuid, text, text), public.crm_followup_done(uuid, text) from public, anon;
grant execute on function public.crm_loss_request(uuid, text, text), public.crm_loss_decide(uuid, text, text), public.crm_followup_done(uuid, text) to authenticated;
