-- NFR-PERF-02: the agent starts a job within 2 s. READ ONLY.
-- Both times are the database clock, so the shop computer's clock does not
-- matter. The result includes the network trip back, so it is never flattering.
-- Covers the 20 most recent agent attempts; change the limit for larger runs.
-- npx supabase db query --remote --read-only --file scripts/nfr/perf-02-agent-start.sql
with attempts as (
  select j.attempt_id, j.created_at as sent_at,
    (select min(e.created_at) from public.print_job_events e
      where e.attempt_id = j.attempt_id and e.source = 'AGENT' and e.status = 'SUBMITTING') as submitting_at
  from public.print_jobs j
  where j.execution_mode = 'AGENT'
  order by j.created_at desc
  limit 20
), timed as (
  select *, round(extract(epoch from submitting_at - sent_at)::numeric, 3) as seconds from attempts
)
select attempt_id::text, sent_at, submitting_at, seconds,
  count(*) over () as attempts,
  count(seconds) over () as measured,
  (select round(percentile_cont(0.5) within group (order by seconds)::numeric, 3) from timed) as median_seconds,
  (select round(percentile_cont(0.95) within group (order by seconds)::numeric, 3) from timed) as p95_seconds
from timed order by sent_at;
