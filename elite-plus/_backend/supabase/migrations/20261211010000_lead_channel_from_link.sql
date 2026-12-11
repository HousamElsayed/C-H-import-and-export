-- Elite+ CRM: the automatic replies on WhatsApp / Instagram / Facebook send the assessment link tagged
--   ?utm_source=whatsapp|instagram|facebook&utm_medium=chat
-- A form submitted from such a link is filed under that channel instead of "website" (the form still records consent).
create or replace function private.leads_channel() returns trigger
language plpgsql set search_path = '' as $$
begin
  if new.source = 'web' and lower(coalesce(new.attribution ->> 'utm_medium', '')) = 'chat'
     and lower(coalesce(new.attribution ->> 'utm_source', '')) in ('whatsapp', 'instagram', 'facebook') then
    new.source := lower(new.attribution ->> 'utm_source');
  end if;
  return new;
end $$;
drop trigger if exists leads_channel on public.leads;
create trigger leads_channel before insert or update of source, attribution on public.leads
  for each row execute function private.leads_channel();
