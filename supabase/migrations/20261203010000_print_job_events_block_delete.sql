-- NFR-AUD-01: print events must be append-only. The original trigger refused
-- UPDATE but not DELETE, and service_role holds the DELETE privilege.
-- Safe to run more than once. Existing rows are not changed.
begin;

alter table public.print_job_events enable row level security;
revoke all on table public.print_job_events from public, anon, authenticated;
revoke update, delete, truncate on table public.print_job_events from service_role;

-- The trigger also covers the table owner and deletes that cascade from
-- print_jobs, so removing an attempt cannot remove its history.
drop trigger if exists print_job_events_append_only on public.print_job_events;
create trigger print_job_events_append_only
before update or delete on public.print_job_events
for each row execute function public.print_job_events_append_only();

commit;
