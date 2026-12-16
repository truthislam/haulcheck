-- =====================================================================
-- Supabase-only setup (storage + cron). Run in the SQL editor AFTER
-- db/schema.sql, db/rls.sql, db/ratecon.sql, db/app.sql, db/books.sql (in that order).
-- Not covered by the PGlite tests (needs the storage / cron / net / vault schemas).
-- =====================================================================

-- ---------- storage: private bucket, path = '<org_id>/...'
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('documents', 'documents', false, 31457280,
        array['application/pdf','image/jpeg','image/png','image/heic',
              'text/csv','application/csv','text/plain','application/vnd.ms-excel'])
on conflict (id) do nothing;
-- a bucket made before CSV statements existed keeps its old list, so set it again
-- (application/vnd.ms-excel is what Windows browsers call a .csv file)
update storage.buckets
   set allowed_mime_types = array['application/pdf','image/jpeg','image/png','image/heic',
                                  'text/csv','application/csv','text/plain','application/vnd.ms-excel']
 where id = 'documents';

-- first path segment as org id; null if it isn't a uuid (so a bad path never raises)
create or replace function public.storage_org(p_name text) returns uuid
language sql immutable set search_path = '' as $$
  select case when split_part(p_name, '/', 1) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then split_part(p_name, '/', 1)::uuid end
$$;

drop policy if exists docs_staff_read   on storage.objects;
drop policy if exists docs_staff_insert on storage.objects;
drop policy if exists docs_staff_delete on storage.objects;

create policy docs_staff_read on storage.objects for select to authenticated
  using (bucket_id = 'documents'
         and public.has_role(public.storage_org(name), 'owner','admin','dispatcher','accountant','maintenance'));
create policy docs_staff_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'documents'
              and public.has_role(public.storage_org(name), 'owner','admin','dispatcher','accountant','maintenance'));
create policy docs_staff_delete on storage.objects for delete to authenticated
  using (bucket_id = 'documents' and public.has_role(public.storage_org(name), 'owner','admin'));
-- ---------- driver app uploads (module 10): '<org_id>/loads/<load_id>/<file>', only on a load they drive
create or replace function public.storage_load(p_name text) returns uuid
language sql immutable set search_path = '' as $$
  select case when split_part(p_name, '/', 2) = 'loads'
               and split_part(p_name, '/', 3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
              then split_part(p_name, '/', 3)::uuid end
$$;
drop policy if exists docs_driver_insert on storage.objects;
drop policy if exists docs_driver_read   on storage.objects;
create policy docs_driver_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'documents' and public.has_role(public.storage_org(name), 'driver')
              and public.driver_on_load(public.storage_load(name)));
create policy docs_driver_read on storage.objects for select to authenticated
  using (bucket_id = 'documents' and public.has_role(public.storage_org(name), 'driver')
         and public.driver_on_load(public.storage_load(name)));

-- ---------- cron: poke the extraction worker every minute, only when there is work
-- One-time: store secrets in Vault (Dashboard > Project Settings > Vault, or):
--   select vault.create_secret('https://<project-ref>.supabase.co', 'project_url');
--   select vault.create_secret('<service role key>', 'service_role_key');
-- If you use the new sb_secret_ API keys (not a JWT), deploy the function with --no-verify-jwt;
-- the function checks the Authorization header itself.
create extension if not exists pg_cron;
create extension if not exists pg_net;

select cron.unschedule('extract-ratecon') where exists (select 1 from cron.job where jobname = 'extract-ratecon');
select cron.schedule('extract-ratecon', '* * * * *', $cron$
  select net.http_post(
    url     := (select decrypted_secret from vault.decrypted_secrets where name = 'project_url')
               || '/functions/v1/extract-ratecon',
    headers := jsonb_build_object(
                 'Content-Type', 'application/json',
                 'Authorization', 'Bearer ' || (select decrypted_secret from vault.decrypted_secrets
                                                 where name = 'service_role_key')),
    body    := '{}'::jsonb,
    timeout_milliseconds := 150000)
  where exists (select 1 from public.document_extractions
                 where attempts < 3
                   and (status = 'queued'
                        or (status = 'processing' and started_at < now() - interval '10 minutes')));
$cron$);
