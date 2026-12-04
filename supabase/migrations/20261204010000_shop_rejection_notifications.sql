begin;

alter table public.shops add column verification_rejection_reason text;

create schema if not exists printflow_private;
revoke all on schema printflow_private from public, anon, authenticated;

create table printflow_private.shop_rejection_emails (
  id uuid primary key default gen_random_uuid(),
  shop_id uuid not null references public.shops(id) on delete cascade,
  shop_name text not null,
  reason text not null,
  state text not null default 'pending' check (state in ('pending', 'sending', 'sent', 'failed')),
  attempts integer not null default 0,
  available_at timestamptz not null default now(),
  claim_token uuid,
  finished_at timestamptz
);
alter table printflow_private.shop_rejection_emails enable row level security;
revoke all on table printflow_private.shop_rejection_emails from public, anon, authenticated;
create index shop_rejection_emails_ready
  on printflow_private.shop_rejection_emails (available_at, id)
  where state in ('pending', 'sending');

create function public.review_shop_application(
  p_shop_id uuid, p_permit text, p_status text, p_reason text
) returns boolean
language plpgsql security definer set search_path = ''
as $$
declare
  shop_name text;
begin
  if p_status = 'VERIFIED' then
    update public.shops
    set verification_status = 'VERIFIED', verification_rejection_reason = null
    where id = p_shop_id and verification_status = 'PENDING_REVIEW'
      and business_permit_url is not distinct from p_permit;
    return found;
  end if;

  if p_status is distinct from 'REJECTED' or p_reason is null
    or p_reason !~ '[^[:space:]]' or char_length(p_reason) > 1000 then
    raise exception 'Invalid shop review decision' using errcode = '22023';
  end if;

  update public.shops
  set verification_status = 'REJECTED', verification_rejection_reason = p_reason
  where id = p_shop_id and verification_status = 'PENDING_REVIEW'
    and business_permit_url is not distinct from p_permit
  returning name into shop_name;
  if not found then return false; end if;

  insert into printflow_private.shop_rejection_emails (shop_id, shop_name, reason)
    values (p_shop_id, shop_name, p_reason);
  return true;
end;
$$;

create function public.claim_shop_rejection_email()
returns table (id uuid, shop_id uuid, shop_name text, reason text, claim_token uuid)
language plpgsql security definer set search_path = ''
as $$
begin
  -- A worker that crashes during its final attempt cannot leave a job leased forever.
  update printflow_private.shop_rejection_emails q
    set state = 'failed', claim_token = null, finished_at = now()
    where q.state = 'sending' and q.attempts = 5 and q.available_at <= now();

  return query
    update printflow_private.shop_rejection_emails q
    set state = 'sending', attempts = q.attempts + 1,
        available_at = now() + interval '5 minutes', claim_token = gen_random_uuid()
    where q.id = (
      select next.id from printflow_private.shop_rejection_emails next
      where next.state in ('pending', 'sending') and next.available_at <= now()
        and next.attempts < 5
      order by next.available_at, next.id
      limit 1 for update skip locked
    )
    returning q.id, q.shop_id, q.shop_name, q.reason, q.claim_token;
end;
$$;

create function public.finish_shop_rejection_email(p_id uuid, p_claim_token uuid, p_outcome text)
returns text language plpgsql security definer set search_path = ''
as $$
declare
  result text;
begin
  if p_outcome is null or p_outcome not in ('sent', 'retry', 'failed') then
    raise exception 'Invalid email outcome' using errcode = '22023';
  end if;

  update printflow_private.shop_rejection_emails q
  set state = case
      when p_outcome = 'sent' then 'sent'
      when p_outcome = 'failed' or q.attempts >= 5 then 'failed'
      else 'pending'
    end,
    available_at = now() + make_interval(mins => (1 << q.attempts)),
    claim_token = null,
    finished_at = case when p_outcome <> 'retry' or q.attempts >= 5 then now() end
  where q.id = p_id and q.state = 'sending' and q.claim_token = p_claim_token
  returning q.state into result;

  return result;
end;
$$;

revoke all on function public.review_shop_application(uuid, text, text, text),
  public.claim_shop_rejection_email(), public.finish_shop_rejection_email(uuid, uuid, text)
  from public, anon, authenticated;
grant execute on function public.review_shop_application(uuid, text, text, text),
  public.claim_shop_rejection_email(), public.finish_shop_rejection_email(uuid, uuid, text)
  to service_role;

commit;
