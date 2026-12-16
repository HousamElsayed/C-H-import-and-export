-- Server-side helpers for the social inbox (called only by the edge functions with the service role).
-- inbox_ingest: one webhook event → conversation + message, atomically and idempotently (Meta retries deliveries).
-- A first WhatsApp message from an unknown number creates a lead (source whatsapp) and links it; a known number links.

create or replace function public.inbox_ingest(p jsonb) returns jsonb
language plpgsql security definer set search_path = '' as $$
declare
  v_type text := p ->> 'type'; v_ch text := p ->> 'channel';
  v_conv public.conversations; v_new boolean := false; v_msg uuid; v_inserted boolean := false;
  v_phone text; v_lead uuid; v_name text; v_at timestamptz := coalesce((p ->> 'at')::timestamptz, now());
  v_preview text := left(coalesce(p ->> 'preview', ''), 200);
begin
  if v_type not in ('message', 'echo') or v_ch not in ('messenger', 'instagram', 'whatsapp') then raise exception 'BAD_EVENT'; end if;
  if v_at > now() + interval '5 minutes' then v_at := now(); end if;

  insert into public.conversations (channel, account_id, external_user_id, name, phone, last_message_at)
  values (v_ch, p ->> 'account_id', p ->> 'external_user_id', nullif(left(p ->> 'name', 120), ''),
          case when v_ch = 'whatsapp' and (p ->> 'external_user_id') ~ '^[1-9][0-9]{7,14}$' then '+' || (p ->> 'external_user_id') end, v_at)
  on conflict (channel, account_id, external_user_id) do nothing
  returning * into v_conv;
  v_new := found;
  if not v_new then
    select * into v_conv from public.conversations
     where channel = v_ch and account_id = p ->> 'account_id' and external_user_id = p ->> 'external_user_id' for update;
    if v_conv.name is null and nullif(p ->> 'name', '') is not null then
      update public.conversations set name = left(p ->> 'name', 120) where id = v_conv.id;
    end if;
  end if;

  if v_type = 'message' then
    insert into public.messages (conversation_id, external_id, direction, kind, body, media_mime, status, created_at)
    values (v_conv.id, p ->> 'external_id', 'in', coalesce(p ->> 'kind', 'text'), nullif(left(p ->> 'text', 4096), ''),
            nullif(p ->> 'mime', ''), 'received', v_at)
    on conflict (external_id) do nothing returning id into v_msg;
    v_inserted := v_msg is not null;
    if v_inserted then
      update public.conversations set last_message_at = greatest(last_message_at, v_at), last_inbound_at = greatest(coalesce(last_inbound_at, v_at), v_at),
             last_preview = v_preview, last_direction = 'in', unread = unread + 1, status = 'open'
       where id = v_conv.id;
    end if;

    -- WhatsApp: every sender becomes (or is linked to) a client file.
    if v_ch = 'whatsapp' and v_inserted and v_conv.lead_id is null then
      v_phone := '+' || (p ->> 'external_user_id');
      if v_phone ~ '^\+[1-9][0-9]{7,14}$' then
        select id into v_lead from public.leads where phone = v_phone order by created_at desc limit 1;
        if v_lead is null then
          v_name := coalesce(nullif(btrim(left(p ->> 'name', 120)), ''), 'WhatsApp ' || v_phone);
          if char_length(v_name) < 2 then v_name := 'WhatsApp ' || v_phone; end if;
          v_lead := gen_random_uuid();
          insert into public.leads (id, status, lang, name, country, phone, branch, source, attribution)
          values (v_lead, 'new', 'ar', v_name,
                  case when v_phone like '+20%' then 'EG' when v_phone like '+90%' then 'TR' when v_phone like '+966%' then 'SA'
                       when v_phone like '+971%' then 'AE' when v_phone like '+965%' then 'KW' when v_phone like '+974%' then 'QA' else 'EG' end,
                  v_phone, 'egypt', 'whatsapp', jsonb_build_object('utm_source', 'whatsapp', 'utm_medium', 'chat'));
          insert into public.lead_events (lead_id, author_name, kind, body, meta)
          values (v_lead, 'WhatsApp', 'system', 'whatsapp', jsonb_build_object('action', 'chat_new', 'channel', 'whatsapp', 'conversation_id', v_conv.id));
        end if;
        update public.conversations set lead_id = v_lead where id = v_conv.id;
      end if;
    end if;

  else  -- echo: a reply sent from our CRM (already stored), from Meta Business Suite, or from the WhatsApp Business app
    if exists (select 1 from public.messages where external_id = p ->> 'external_id') then
      return jsonb_build_object('conversation_id', v_conv.id, 'inserted', false, 'new_conversation', v_new);
    end if;
    update public.messages m set external_id = p ->> 'external_id'
     where m.id = (select x.id from public.messages x
                    where x.conversation_id = v_conv.id and x.direction = 'out' and x.external_id is null
                      and x.status in ('sending', 'sent') and x.created_at > now() - interval '10 minutes'
                      and coalesce(x.body, '') = coalesce(left(p ->> 'text', 4096), '')
                    order by x.created_at limit 1)
    returning m.id into v_msg;
    if v_msg is null then
      insert into public.messages (conversation_id, external_id, direction, kind, body, status, sent_name, created_at)
      values (v_conv.id, p ->> 'external_id', 'out', coalesce(p ->> 'kind', 'text'), nullif(left(p ->> 'text', 4096), ''), 'sent',
              case v_ch when 'whatsapp' then 'WhatsApp Business app' else 'Meta Business Suite' end, v_at)
      on conflict (external_id) do nothing returning id into v_msg;
      v_inserted := v_msg is not null;
      if v_inserted then
        update public.conversations set last_message_at = greatest(last_message_at, v_at), last_preview = v_preview,
               last_direction = 'out', unread = 0 where id = v_conv.id;
      end if;
    end if;
  end if;
  return jsonb_build_object('conversation_id', v_conv.id, 'message_id', v_msg, 'inserted', v_inserted, 'new_conversation', v_new);
end $$;

-- Delivery / read / failure receipts: never move a message backwards; "failed" always wins.
create or replace function public.inbox_status(p_external_id text, p_status text, p_error text default null) returns void
language plpgsql security definer set search_path = '' as $$
declare rank_new int := case p_status when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 when 'failed' then 9 else -1 end;
begin
  if rank_new < 0 then return; end if;
  update public.messages set status = p_status, error = case when p_status = 'failed' then left(p_error, 300) else error end
   where external_id = p_external_id and direction = 'out'
     and (p_status = 'failed' or rank_new > case status when 'sending' then 0 when 'sent' then 1 when 'delivered' then 2 when 'read' then 3 else 9 end);
end $$;

-- Messenger / Instagram "read" receipts: everything we sent up to that moment is read.
create or replace function public.inbox_read_upto(p_channel text, p_account text, p_user text, p_at timestamptz) returns void
language plpgsql security definer set search_path = '' as $$
begin
  update public.messages m set status = 'read'
    from public.conversations c
   where c.id = m.conversation_id and c.channel = p_channel and c.account_id = p_account and c.external_user_id = p_user
     and m.direction = 'out' and m.status in ('sent', 'delivered') and m.created_at <= p_at + interval '2 seconds';
end $$;

create or replace function public.inbox_set_media(p_message uuid, p_path text, p_mime text) returns void
language sql security definer set search_path = '' as $$
  update public.messages set media_path = left(p_path, 300), media_mime = left(p_mime, 100) where id = p_message;
$$;

-- After a reply leaves through inbox-send.
create or replace function public.inbox_after_send(p_conversation uuid, p_preview text) returns void
language sql security definer set search_path = '' as $$
  update public.conversations set last_message_at = now(), last_preview = left(p_preview, 200), last_direction = 'out', unread = 0
   where id = p_conversation;
$$;

revoke all on function public.inbox_ingest(jsonb), public.inbox_status(text, text, text), public.inbox_read_upto(text, text, text, timestamptz),
  public.inbox_set_media(uuid, text, text), public.inbox_after_send(uuid, text) from public, anon, authenticated;
grant execute on function public.inbox_ingest(jsonb), public.inbox_status(text, text, text), public.inbox_read_upto(text, text, text, timestamptz),
  public.inbox_set_media(uuid, text, text), public.inbox_after_send(uuid, text) to service_role;
