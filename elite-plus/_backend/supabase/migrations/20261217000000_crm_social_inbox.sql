-- Social inbox: Facebook Messenger, Instagram Direct and WhatsApp conversations inside the CRM.
-- Incoming messages arrive through the signed Meta webhook (edge function meta-leads, service role);
-- replies leave only through the inbox-send edge function (staff session + team + 24-hour window checks).
-- Staff read what their team may see (same rule as client files); nobody writes these tables directly.

create table if not exists public.conversations (
  id               uuid primary key default gen_random_uuid(),
  channel          text not null check (channel in ('messenger', 'instagram', 'whatsapp')),
  account_id       text not null check (char_length(account_id) <= 64),          -- Page id / Instagram account id / WhatsApp phone_number_id
  external_user_id text not null check (char_length(external_user_id) <= 64),    -- PSID / IGSID / WhatsApp wa_id
  name             text check (name is null or char_length(name) <= 120),
  username         text check (username is null or char_length(username) <= 120),
  phone            text check (phone is null or phone ~ '^\+[1-9][0-9]{7,14}$'),
  lead_id          uuid references public.leads(id) on delete set null,
  branch           text not null default 'egypt' check (branch in ('egypt', 'turkey', 'unsure')),
  assigned_to      uuid references public.staff(user_id) on delete set null,
  status           text not null default 'open' check (status in ('open', 'closed')),
  last_message_at  timestamptz not null default now(),
  last_inbound_at  timestamptz,                                                    -- start of the 24-hour reply window
  last_preview     text check (last_preview is null or char_length(last_preview) <= 200),
  last_direction   text check (last_direction in ('in', 'out')),
  unread           int not null default 0 check (unread >= 0),
  created_at       timestamptz not null default now(),
  unique (channel, account_id, external_user_id)
);
create index if not exists conversations_recent_idx on public.conversations (last_message_at desc);
create index if not exists conversations_lead_idx on public.conversations (lead_id);

create table if not exists public.messages (
  id              uuid primary key default gen_random_uuid(),
  conversation_id uuid not null references public.conversations(id) on delete cascade,
  external_id     text unique check (external_id is null or char_length(external_id) <= 200),
  direction       text not null check (direction in ('in', 'out')),
  kind            text not null default 'text' check (kind in ('text', 'image', 'audio', 'video', 'file', 'sticker', 'location', 'other')),
  body            text check (body is null or char_length(body) <= 4096),
  media_path      text check (media_path is null or char_length(media_path) <= 300),
  media_mime      text check (media_mime is null or char_length(media_mime) <= 100),
  status          text not null default 'received' check (status in ('received', 'sending', 'sent', 'delivered', 'read', 'failed')),
  error           text check (error is null or char_length(error) <= 300),
  sent_by         uuid references public.staff(user_id) on delete set null,
  sent_name       text check (sent_name is null or char_length(sent_name) <= 120),
  created_at      timestamptz not null default now()
);
create index if not exists messages_conv_idx on public.messages (conversation_id, created_at);
create index if not exists messages_sender_idx on public.messages (sent_by, created_at) where sent_by is not null;

-- Who may see a conversation: active staff of its team, except the doctor-only account type.
create or replace function private.inbox_can_see(b text) returns boolean
language sql stable security definer set search_path = '' as $$
  select private.staff_can_see(b) and not private.is_doctor();
$$;
revoke all on function private.inbox_can_see(text) from public, anon;
grant execute on function private.inbox_can_see(text) to authenticated;

alter table public.conversations enable row level security;
alter table public.messages enable row level security;
revoke all on public.conversations, public.messages from anon, authenticated;
grant select on public.conversations, public.messages to authenticated;
drop policy if exists conversations_read on public.conversations;
create policy conversations_read on public.conversations for select to authenticated using (private.inbox_can_see(branch));
drop policy if exists messages_read on public.messages;
create policy messages_read on public.messages for select to authenticated
  using (exists (select 1 from public.conversations c where c.id = messages.conversation_id and private.inbox_can_see(c.branch)));

-- Live updates in the CRM (Supabase Realtime applies the same row-level security).
do $$ begin
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'conversations') then
    alter publication supabase_realtime add table public.conversations;
  end if;
  if not exists (select 1 from pg_publication_tables where pubname = 'supabase_realtime' and tablename = 'messages') then
    alter publication supabase_realtime add table public.messages;
  end if;
end $$;

-- Private media: patient photos / voice notes (copied from Meta, whose links expire) and staff attachments.
-- Paths: <conversation_id>/<file>. Staff read what their team may see; staff upload only under <conversation_id>/out/.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('inbox-media', 'inbox-media', false, 16777216,
        array['image/jpeg', 'image/png', 'image/webp', 'image/gif', 'audio/ogg', 'audio/mpeg', 'audio/mp4', 'audio/aac', 'audio/amr',
              'video/mp4', 'video/3gpp', 'application/pdf'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit, allowed_mime_types = excluded.allowed_mime_types;
drop policy if exists inbox_media_read on storage.objects;
create policy inbox_media_read on storage.objects for select to authenticated using (
  bucket_id = 'inbox-media' and exists (select 1 from public.conversations c
    where c.id::text = split_part(objects.name, '/', 1) and private.inbox_can_see(c.branch)));
drop policy if exists inbox_media_upload on storage.objects;
create policy inbox_media_upload on storage.objects for insert to authenticated with check (
  bucket_id = 'inbox-media' and split_part(name, '/', 2) = 'out' and exists (select 1 from public.conversations c
    where c.id::text = split_part(objects.name, '/', 1) and private.inbox_can_see(c.branch)));

-- Staff actions (all re-check the team rule).
create or replace function public.crm_inbox_read(p_conversation uuid) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.conversations c set unread = 0 where c.id = p_conversation and private.inbox_can_see(c.branch);
end $$;

create or replace function public.crm_inbox_assign(p_conversation uuid, p_user uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.conversations;
begin
  select * into c from public.conversations where id = p_conversation for update;
  if not found or not private.inbox_can_see(c.branch) then raise exception 'NOT_FOUND'; end if;
  if p_user is not null and not exists (select 1 from public.staff s where s.user_id = p_user and s.active and s.role <> 'doctor'
       and (s.role = 'admin' or s.branch = c.branch)) then raise exception 'BAD_ASSIGNEE'; end if;
  update public.conversations set assigned_to = p_user where id = c.id;
end $$;

create or replace function public.crm_inbox_status(p_conversation uuid, p_status text) returns void
language plpgsql security definer set search_path = '' as $$
begin
  if p_status not in ('open', 'closed') then raise exception 'BAD_STATUS'; end if;
  update public.conversations c set status = p_status where c.id = p_conversation and private.inbox_can_see(c.branch);
  if not found then raise exception 'NOT_FOUND'; end if;
end $$;

-- Link a conversation to a client file (the lead must be visible to the caller); writes a timeline line.
create or replace function public.crm_inbox_link(p_conversation uuid, p_lead uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare c public.conversations; l public.leads; me public.staff;
begin
  select * into me from public.staff where user_id = auth.uid() and active and role <> 'doctor';
  if not found then raise exception 'FORBIDDEN'; end if;
  select * into c from public.conversations where id = p_conversation for update;
  if not found or not private.inbox_can_see(c.branch) then raise exception 'NOT_FOUND'; end if;
  select * into l from public.leads where id = p_lead;
  if not found or not private.staff_can_see(l.branch) then raise exception 'NOT_FOUND'; end if;
  update public.conversations set lead_id = l.id where id = c.id;
  insert into public.lead_events (lead_id, author, author_name, kind, body, meta)
  values (l.id, me.user_id, coalesce(me.full_name, me.email), 'system', c.channel,
          jsonb_build_object('action', 'chat_link', 'channel', c.channel, 'conversation_id', c.id));
end $$;

revoke all on function public.crm_inbox_read(uuid), public.crm_inbox_assign(uuid, uuid), public.crm_inbox_status(uuid, text),
  public.crm_inbox_link(uuid, uuid) from public, anon;
grant execute on function public.crm_inbox_read(uuid), public.crm_inbox_assign(uuid, uuid), public.crm_inbox_status(uuid, text),
  public.crm_inbox_link(uuid, uuid) to authenticated;
