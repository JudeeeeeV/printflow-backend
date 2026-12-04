begin;
set local lock_timeout = '3s';

-- Some installations applied the original table outside migration history.
create table if not exists public.admin_audit_events (
  id uuid primary key default gen_random_uuid(),
  actor_id uuid references public.admins(id) on delete set null,
  action text not null check (char_length(action) between 1 and 160),
  target_type text,
  target_id text,
  outcome text not null check (outcome in ('SUCCESS', 'FAILURE')),
  request_id text not null,
  source_ip text,
  created_at timestamptz not null default now()
);
create index if not exists admin_audit_events_actor_created_idx
  on public.admin_audit_events(actor_id, created_at desc);
alter table public.admin_audit_events add column if not exists failure_code text;
alter table public.admin_audit_events enable row level security;
revoke all on table public.admin_audit_events from public, anon, authenticated;
revoke update, delete, truncate on table public.admin_audit_events from service_role;
grant select, insert on table public.admin_audit_events to service_role;

create function public.record_admin_audit(
  p_audit jsonb, p_action text, p_target_type text, p_target_id uuid,
  p_outcome text, p_failure_code text default null
) returns void
language plpgsql security invoker set search_path = ''
as $$
begin
  insert into public.admin_audit_events
    (actor_id, action, target_type, target_id, outcome, request_id, source_ip, failure_code)
  values (
    (p_audit->>'actorId')::uuid, p_action, p_target_type, p_target_id::text,
    p_outcome, p_audit->>'requestId', p_audit->>'sourceIp', p_failure_code
  );
exception when others then
  raise exception 'Administrator audit write failed' using errcode = 'PFA01';
end;
$$;

create function public.begin_audited_admin_login(
  p_challenge_hash text, p_setup boolean, p_expires_at timestamptz,
  p_encrypted_seed text, p_audit jsonb
) returns void
language plpgsql security invoker set search_path = ''
as $$
declare
  actor uuid := (p_audit->>'actorId')::uuid;
begin
  if p_setup then
    update public.admins
      set two_factor_secret = null, two_factor_secret_encrypted = p_encrypted_seed
      where id = actor and is_2fa_enabled = false;
    if not found then
      raise exception 'Administrator enrollment changed' using errcode = '40001';
    end if;
  end if;
  insert into public.admin_login_challenges(admin_id, token_id_hash, setup, expires_at)
    values (actor, p_challenge_hash, p_setup, p_expires_at);
  perform public.record_admin_audit(p_audit, 'ADMIN_PASSWORD_CHECK', 'admin', actor, 'SUCCESS');
end;
$$;

create function public.complete_audited_admin_2fa(
  p_challenge_hash text, p_totp_step bigint, p_setup boolean,
  p_expected_secret text, p_encrypted_secret text, p_session_hash text,
  p_session_expires_at timestamptz, p_audit jsonb
) returns boolean
language plpgsql security invoker set search_path = ''
as $$
declare
  actor uuid := (p_audit->>'actorId')::uuid;
begin
  if public.complete_admin_2fa(actor, p_challenge_hash, p_totp_step,
    p_setup, p_expected_secret, p_encrypted_secret, p_session_hash, p_session_expires_at) is distinct from true then
    return false;
  end if;
  perform public.record_admin_audit(
    p_audit,
    case when p_setup then 'ADMIN_2FA_ENROLL' else 'ADMIN_2FA_VERIFY' end,
    'admin', actor, 'SUCCESS'
  );
  return true;
end;
$$;

create function public.revoke_audited_admin_session(p_session_hash text, p_audit jsonb)
returns boolean language plpgsql security invoker set search_path = ''
as $$
declare
  actor uuid := (p_audit->>'actorId')::uuid;
begin
  update public.admin_sessions set revoked_at = now()
    where admin_id = actor and token_id_hash = p_session_hash and revoked_at is null;
  if not found then return false; end if;
  perform public.record_admin_audit(p_audit, 'ADMIN_SIGN_OUT', 'admin', actor, 'SUCCESS');
  return true;
end;
$$;

create function public.review_audited_shop_application(
  p_shop_id uuid, p_permit text, p_status text, p_reason text, p_audit jsonb
) returns boolean language plpgsql security invoker set search_path = ''
as $$
begin
  if public.review_shop_application(p_shop_id, p_permit, p_status, p_reason) is distinct from true then
    return false;
  end if;
  perform public.record_admin_audit(p_audit,
    case when p_status = 'VERIFIED' then 'ADMIN_SHOP_APPROVE' else 'ADMIN_SHOP_REJECT' end,
    'shop', p_shop_id, 'SUCCESS'
  );
  return true;
end;
$$;

create function public.apply_audited_admin_order_decision(
  p_order uuid, p_action text, p_data jsonb, p_audit jsonb
) returns jsonb language plpgsql security invoker set search_path = ''
as $$
declare
  result jsonb;
begin
  if p_action is null or p_action not in ('ADMIN_VERIFY', 'ADMIN_REJECT') then
    raise exception 'Invalid administrator dispute decision' using errcode = '22023';
  end if;
  result := public.apply_order_decision(p_order, (p_audit->>'actorId')::uuid, 'ADMIN', p_action, p_data);
  perform public.record_admin_audit(p_audit,
    case when p_action = 'ADMIN_VERIFY' then 'ADMIN_DISPUTE_APPROVE' else 'ADMIN_DISPUTE_UPHOLD' end,
    'order', p_order, 'SUCCESS'
  );
  return result;
end;
$$;

create function public.create_audited_admin(p_email text, p_password_hash text, p_audit jsonb)
returns void language plpgsql security invoker set search_path = ''
as $$
declare
  admin_id uuid;
begin
  insert into public.admins (email, password_hash, is_2fa_enabled)
    values (p_email, p_password_hash, false) returning id into admin_id;
  perform public.record_admin_audit(p_audit, 'ADMIN_CREATE', 'admin', admin_id, 'SUCCESS');
end;
$$;

create function public.revoke_audited_admin_device(p_device_id uuid, p_audit jsonb)
returns boolean language plpgsql security invoker set search_path = ''
as $$
begin
  delete from public.daemon_devices where id = p_device_id;
  if not found then return false; end if;
  perform public.record_admin_audit(p_audit, 'ADMIN_DEVICE_REVOKE', 'daemon_device', p_device_id, 'SUCCESS');
  return true;
end;
$$;

revoke all on function
  public.record_admin_audit(jsonb, text, text, uuid, text, text),
  public.begin_audited_admin_login(text, boolean, timestamptz, text, jsonb),
  public.complete_audited_admin_2fa(text, bigint, boolean, text, text, text, timestamptz, jsonb),
  public.revoke_audited_admin_session(text, jsonb),
  public.review_audited_shop_application(uuid, text, text, text, jsonb),
  public.apply_audited_admin_order_decision(uuid, text, jsonb, jsonb),
  public.create_audited_admin(text, text, jsonb),
  public.revoke_audited_admin_device(uuid, jsonb)
from public, anon, authenticated;

grant execute on function
  public.record_admin_audit(jsonb, text, text, uuid, text, text),
  public.begin_audited_admin_login(text, boolean, timestamptz, text, jsonb),
  public.complete_audited_admin_2fa(text, bigint, boolean, text, text, text, timestamptz, jsonb),
  public.revoke_audited_admin_session(text, jsonb),
  public.review_audited_shop_application(uuid, text, text, text, jsonb),
  public.apply_audited_admin_order_decision(uuid, text, jsonb, jsonb),
  public.create_audited_admin(text, text, jsonb),
  public.revoke_audited_admin_device(uuid, jsonb)
to service_role;

notify pgrst, 'reload schema';
commit;
