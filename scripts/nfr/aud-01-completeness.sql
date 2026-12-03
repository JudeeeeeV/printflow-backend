-- NFR-AUD-01: every order decision is recorded with who made it and when.
-- READ ONLY. Every row must show violations = 0.
-- npx supabase db query --remote --read-only --file scripts/nfr/aud-01-completeness.sql
--
-- "Every non-draft order has a decision" is not the right test: a new order has
-- no decision until someone makes one. What must hold is that no order has been
-- decided without a record, and that every decision by a person names them.
-- SYSTEM (expiry) and MIGRATION rows have no person by design.
select 'Decided orders without a decision record' as check_name, count(*) as violations
from public.orders o
where (o.state::text not in ('DRAFT', 'OPEN_INQUIRY')
    or o.acceptance_status <> 'PENDING'
    or o.payment_status not in ('UNPAID', 'DUE_AT_PICKUP'))
  and o.state::text <> 'DRAFT'
  and not exists (select 1 from public.order_decisions d where d.order_id = o.id)
union all
select 'Decisions by a person without a user', count(*)
from public.order_decisions where actor_role not in ('SYSTEM', 'MIGRATION') and actor_id is null
union all
select 'Decisions without a time', count(*) from public.order_decisions where created_at is null
union all
select 'Operator print events without a user', count(*)
from public.print_job_events where source = 'OPERATOR' and actor_id is null
union all
select 'Agent print events without a device', count(*)
from public.print_job_events where source = 'AGENT' and device_id is null
union all
select 'Print attempts without an event', count(*)
from public.print_jobs j
where not exists (select 1 from public.print_job_events e where e.attempt_id = j.attempt_id)
union all
select 'Audit tables where UPDATE or DELETE is not blocked', 2 - count(*)
from pg_trigger t
where not t.tgisinternal and t.tgenabled <> 'D'
  and t.tgname in ('order_decisions_append_only', 'print_job_events_append_only')
  -- tgtype bits: 1 = row, 2 = before, 8 = delete, 16 = update
  and (t.tgtype & 27) = 27;
