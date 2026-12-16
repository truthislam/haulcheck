-- =====================================================================
-- App RPCs used by the web client — run AFTER ratecon.sql.
--   create_organization(name)  : first-run onboarding; caller becomes owner
--   queue_ratecon(...)         : after a PDF is uploaded to storage, record
--                                the document + queue its extraction (deduped by sha256)
-- =====================================================================

create or replace function create_organization(p_name text, p_timezone text default 'America/Chicago')
returns uuid
language plpgsql security definer set search_path = public as $$
declare v_org uuid;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  if coalesce(trim(p_name), '') = '' then raise exception 'company name required'; end if;
  if exists (select 1 from members where user_id = auth.uid() and archived_at is null) then
    raise exception 'already a member of an organization';
  end if;
  insert into organizations (name, timezone, trial_ends_at)
  values (trim(p_name), coalesce(p_timezone, 'America/Chicago'), now() + interval '14 days')
  returning id into v_org;
  insert into members (org_id, user_id, role, joined_at) values (v_org, auth.uid(), 'owner', now());
  insert into charge_types (org_id, code, name, sort_order) values
    (v_org, 'DETENTION', 'Detention', 10), (v_org, 'LUMPER', 'Lumper', 20),
    (v_org, 'LAYOVER', 'Layover', 30), (v_org, 'STOP_OFF', 'Stop-off', 40),
    (v_org, 'TONU', 'Truck ordered not used', 50), (v_org, 'OTHER', 'Other', 90);
  return v_org;
end $$;

-- Storage path convention: '<org_id>/ratecons/<uuid>.pdf' (storage policies key off the first segment).
create or replace function queue_ratecon(
  p_org uuid, p_storage_path text, p_file_name text, p_mime text, p_size bigint, p_sha256 text)
returns uuid  -- extraction id (existing one if the same file was already uploaded)
language plpgsql security definer set search_path = public as $$
declare v_doc uuid; v_ex uuid; v_member uuid;
begin
  if not has_role(p_org, 'owner', 'admin', 'dispatcher') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if split_part(p_storage_path, '/', 1) <> p_org::text then
    raise exception 'storage path must start with org id';
  end if;
  if p_sha256 is not null then
    select d.id into v_doc from documents d where d.org_id = p_org and d.sha256 = p_sha256;
    if v_doc is not null then
      select id into v_ex from document_extractions
       where document_id = v_doc order by created_at desc limit 1;
      if v_ex is not null then return v_ex; end if;
    end if;
  end if;
  select id into v_member from members
   where org_id = p_org and user_id = auth.uid() and archived_at is null;
  if v_doc is null then
    insert into documents (org_id, type, storage_path, file_name, mime_type, size_bytes, sha256,
                           visible_to_driver, source, uploaded_by)
    values (p_org, 'rate_con', p_storage_path, p_file_name, p_mime, p_size, p_sha256, false, 'upload', v_member)
    returning id into v_doc;
  end if;
  insert into document_extractions (org_id, document_id) values (p_org, v_doc) returning id into v_ex;
  return v_ex;
end $$;
