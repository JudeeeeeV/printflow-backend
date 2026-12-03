-- NFR-PRIV-01: documents and receipts of closed orders are deleted after the
-- retention period. The order record, decisions and print history stay.
-- Safe to run more than once. Deletes nothing by itself: the backend calls it.
begin;

set local lock_timeout = '3s';

create table if not exists public.order_file_deletions (
  order_id uuid primary key references public.orders(id) on delete cascade,
  deleted_at timestamptz not null default now(),
  closed_at timestamptz not null,
  retention_days integer not null check (retention_days >= 1),
  file_count integer not null check (file_count >= 0)
);
alter table public.order_file_deletions enable row level security;
revoke all on table public.order_file_deletions from public, anon, authenticated;
grant select on table public.order_file_deletions to service_role;

-- Closed orders past the period. The clock starts at the last recorded activity,
-- so a refund recorded later keeps its receipt for a full period afterwards.
-- Orders with money still to settle keep their evidence.
create or replace function public.orders_past_file_retention(p_days integer)
returns table (order_id uuid, closed_at timestamptz)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if p_days is null or p_days < 1 then
    raise exception 'The retention period must be at least one day' using errcode = '22023';
  end if;
  return query
  select o.id, activity.closed_at
  from public.orders o
  cross join lateral (
    select coalesce(greatest(o.handed_over_at,
      (select max(d.created_at) from public.order_decisions d where d.order_id = o.id)),
      o.updated_at) as closed_at
  ) activity
  where o.state::text in ('COMPLETED', 'CANCELLED', 'REJECTED', 'EXPIRED')
    and o.payment_status not in ('DISPUTED', 'REFUND_DUE', 'PENDING_VERIFICATION', 'REVIEW_REQUIRED')
    and activity.closed_at < now() - make_interval(days => p_days)
    and not exists (select 1 from public.order_file_deletions f where f.order_id = o.id);
end $$;

-- Every place a stored file of an order is recorded. Some installations also have
-- order_revisions and assets.source_path, which no migration here creates.
create or replace function public.order_stored_files()
returns table (order_id uuid, bucket text, path text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return query
    select a.order_id, 'assets'::text, a.file_url::text from public.assets a
    union select a.order_id, 'assets', to_jsonb(a)->>'source_path' from public.assets a
    union select r.order_id, 'receipts', r.receipt_url::text from public.payment_receipts r
    union select j.order_id, 'assets', j.printable_path from public.print_jobs j;
  if to_regclass('public.order_revisions') is not null then
    return query execute
      'select v.order_id, ''assets''::text, f.path from public.order_revisions v
       cross join lateral (values (v.printable_path), (v.source_path)) f(path)';
  end if;
end $$;

-- Every stored file of those orders, oldest first. An order without files is
-- returned with no path so it can be marked as done.
create or replace function public.list_expired_order_files(p_days integer, p_orders integer default 25)
returns table (order_id uuid, bucket text, path text)
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  return query
  with due as (
    select r.order_id from public.orders_past_file_retention(p_days) r
    order by r.closed_at, r.order_id limit least(greatest(p_orders, 1), 100)
  ), files as (
    select distinct s.order_id, s.bucket, s.path from public.order_stored_files() s
    where nullif(trim(s.path), '') is not null
  )
  select d.order_id, f.bucket, f.path
  from due d
  left join files f on f.order_id = d.order_id
    -- A file another live order still points at is not deleted.
    and not exists (
      select 1 from files other
      where other.bucket = f.bucket and other.path = f.path and other.order_id <> d.order_id
        and not exists (select 1 from due x where x.order_id = other.order_id)
        and not exists (select 1 from public.order_file_deletions x where x.order_id = other.order_id)
    );
end $$;

-- Called after storage confirms the deletion. Checks again that the order is due.
create or replace function public.record_order_files_deleted(p_order uuid, p_days integer, p_files integer)
returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  closed timestamptz;
begin
  perform 1 from public.orders where id = p_order for update;
  select r.closed_at into closed from public.orders_past_file_retention(p_days) r where r.order_id = p_order;
  if closed is null then return false; end if;
  update public.assets set file_url = '' where order_id = p_order;
  update public.payment_receipts set receipt_url = '' where order_id = p_order;
  insert into public.order_file_deletions(order_id, closed_at, retention_days, file_count)
  values (p_order, closed, p_days, p_files);
  return true;
end $$;

revoke all on function public.orders_past_file_retention(integer) from public, anon, authenticated;
revoke all on function public.order_stored_files() from public, anon, authenticated;
revoke all on function public.list_expired_order_files(integer, integer) from public, anon, authenticated;
revoke all on function public.record_order_files_deleted(uuid, integer, integer) from public, anon, authenticated;
grant execute on function public.list_expired_order_files(integer, integer) to service_role;
grant execute on function public.record_order_files_deleted(uuid, integer, integer) to service_role;

commit;
