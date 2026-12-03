-- Apply before deploying the API. Activate enforcement after both clients are updated.
begin;
create schema if not exists printflow_private;
create table printflow_private.password_rollout (
  singleton boolean primary key check (singleton), enforce boolean not null default false
);
insert into printflow_private.password_rollout values (true, false);
create table printflow_private.legacy_passwords (
  uid uuid primary key references auth.users(id) on delete cascade, fingerprint bytea not null
);
insert into printflow_private.legacy_passwords
select id, sha256(convert_to(encrypted_password,'UTF8')) from auth.users where coalesce(encrypted_password,'') <> '';
create table printflow_private.managed_passwords (
  uid uuid primary key references auth.users(id) on delete cascade, descriptor text not null
);
create table printflow_private.signup_tickets (
  ticket uuid primary key, email text not null, descriptor text not null, expires_at timestamptz not null
);
create table printflow_private.approved_sessions (
  sid uuid primary key references auth.sessions(id) on delete cascade, uid uuid not null references auth.users(id) on delete cascade
);
revoke all on printflow_private.password_rollout, printflow_private.signup_tickets, printflow_private.approved_sessions, printflow_private.legacy_passwords, printflow_private.managed_passwords from public, anon, authenticated;

create function public.pf_prepare_signup(login_email text, ticket uuid, descriptor text)
returns void language plpgsql security definer set search_path = '' as $$
begin
  delete from printflow_private.signup_tickets where expires_at < now();
  insert into printflow_private.signup_tickets values (ticket, lower(login_email), descriptor, now() + interval '2 minutes');
end $$;

create function printflow_private.check_signup() returns trigger
language plpgsql security definer set search_path = '' as $$
declare descriptor text;
begin
  if tg_op = 'UPDATE' and new.raw_user_meta_data->>'pf_ticket' is null then return new; end if;
  if new.raw_user_meta_data->>'pf_ticket' is not null then
    delete from printflow_private.signup_tickets t where t.ticket = (new.raw_user_meta_data->>'pf_ticket')::uuid
      and t.email = lower(new.email) and t.expires_at > now() returning t.descriptor into descriptor;
    if descriptor is null then raise exception 'Registration ticket expired'; end if;
    new.raw_user_meta_data := new.raw_user_meta_data - 'pf_ticket';
    new.raw_app_meta_data := coalesce(new.raw_app_meta_data,'{}'::jsonb) || jsonb_build_object('pf_credential',descriptor);
  elsif coalesce(new.raw_app_meta_data->>'provider','email') <> 'azure'
    and (select enforce from printflow_private.password_rollout) then
    raise exception 'Register through PrintFlow';
  end if;
  return new;
end $$;
create trigger pf_signup before insert or update of raw_user_meta_data on auth.users
for each row execute function printflow_private.check_signup();

-- Admin password replacement can update the hash and metadata in separate statements
-- of one GoTrue transaction. Check the final descriptor at commit.
create function printflow_private.check_password_write() returns trigger
language plpgsql security definer set search_path = '' as $$
declare descriptor text;
begin
  if coalesce(new.encrypted_password,'') = '' then return null; end if;
  select u.raw_app_meta_data->>'pf_credential' into descriptor from auth.users u where u.id=new.id;
  if descriptor is null and not (select enforce from printflow_private.password_rollout) then
    insert into printflow_private.legacy_passwords values(new.id,sha256(convert_to(new.encrypted_password,'UTF8')))
      on conflict(uid) do update set fingerprint=excluded.fingerprint;
  elsif descriptor is not null then
    insert into printflow_private.managed_passwords as previous values(new.id,descriptor)
      on conflict(uid) do update set descriptor=excluded.descriptor where previous.descriptor <> excluded.descriptor;
    if not found then raise exception 'Change your password through PrintFlow'; end if;
    delete from printflow_private.legacy_passwords where uid=new.id;
  elsif tg_op='UPDATE' then
    raise exception 'Change your password through PrintFlow';
  end if;
  return null;
end $$;
create constraint trigger pf_password_changed after update on auth.users deferrable initially deferred
for each row when (old.encrypted_password is distinct from new.encrypted_password)
execute function printflow_private.check_password_write();
create constraint trigger pf_password_created after insert on auth.users deferrable initially deferred
for each row execute function printflow_private.check_password_write();

create function public.pf_password_descriptor(login_email text) returns text
language sql stable security definer set search_path = '' as $$
 select coalesce(m.descriptor,
   case when l.fingerprint = sha256(convert_to(u.encrypted_password,'UTF8')) then 'legacy' end)
 from auth.users u left join printflow_private.managed_passwords m on m.uid=u.id left join printflow_private.legacy_passwords l on l.uid=u.id
 where lower(u.email)=lower(login_email) and u.deleted_at is null
$$;

create function public.pf_session_access(sid uuid, uid uuid, operation text) returns boolean
language plpgsql security definer set search_path = '' as $$
begin
  if operation='approve' then
    insert into printflow_private.approved_sessions
      select s.id,s.user_id from auth.sessions s where s.id=$1 and s.user_id=$2
      on conflict do nothing;
  elsif operation='revoke' then
    delete from printflow_private.approved_sessions a where a.sid=$1 and a.uid=$2;
    return true;
  elsif operation<>'check' then return false;
  elsif not (select enforce from printflow_private.password_rollout) then return true;
  end if;
  return exists(select 1 from printflow_private.approved_sessions a where a.sid=$1 and a.uid=$2);
end $$;

create function printflow_private.current_session_allowed() returns boolean
language sql stable security definer set search_path = '' as $$
 select not (select enforce from printflow_private.password_rollout)
 or exists (select 1 from printflow_private.approved_sessions a
   where a.uid=auth.uid() and a.sid=(auth.jwt()->>'session_id')::uuid)
$$;
revoke all on function public.pf_prepare_signup(text,uuid,text), public.pf_password_descriptor(text),
 public.pf_session_access(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.pf_prepare_signup(text,uuid,text), public.pf_password_descriptor(text),
 public.pf_session_access(uuid,uuid,text) to service_role;
revoke all on function printflow_private.current_session_allowed() from public;
grant execute on function printflow_private.current_session_allowed() to authenticated;

-- Existing grants and permissive policies still decide which records are accessible.
do $$
declare target regclass;
begin
  for target in select c.oid::regclass from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where c.relkind in ('r','p') and (n.nspname='public' or (n.nspname='storage' and c.relname='objects'))
      and c.relrowsecurity
  loop
    execute format('create policy pf_session_required on %s as restrictive for all to authenticated
      using ((select printflow_private.current_session_allowed())) with check ((select printflow_private.current_session_allowed()))',target);
  end loop;
end $$;
commit;
