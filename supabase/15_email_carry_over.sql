-- =====================================================================
-- Email tracking: end-of-day carry-over with a TAT for each Req #.
-- Run after 09, 11 and 14. Safe to run again.
--
--  * "Close the day" moves every Req # still not worked (To work and
--    Pending) to the Carried over tab.
--  * Staff type in a TAT (due date and time) for each one, or for a
--    selected group at once. The Carried over tab shows time left / overdue.
--  * A Req # leaves Carried over when it is marked worked, or when it is
--    no longer in a full Meditech report (cleared), as before.
--  * Carrying over, moving back and setting a TAT are recorded in the
--    Audit trail.
-- =====================================================================

alter table public.email_items add column if not exists carried_at  timestamptz;
alter table public.email_items add column if not exists carried_by  text;
alter table public.email_items add column if not exists tat_at      timestamptz;
alter table public.email_items add column if not exists tat_set_by  text;
alter table public.email_items add column if not exists tat_set_at  timestamptz;
create index if not exists email_items_carried_idx on public.email_items(carried_at) where carried_at is not null;

-- ---------- Close the day: carry over everything not yet worked ----------
create or replace function public.email_close_day() returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  update public.email_items set carried_at = now(), carried_by = public.email_actor()
   where status = 'open' and carried_at is null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------- Set (or clear) the TAT for one or more Req #s ----------
create or replace function public.email_set_tat(p_ids bigint[], p_tat timestamptz) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  update public.email_items set tat_at = p_tat, tat_set_by = public.email_actor(), tat_set_at = now()
   where id = any(p_ids) and status = 'open' and carried_at is not null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------- Move back to To work / Pending (carried over by mistake) ----------
create or replace function public.email_uncarry(p_ids bigint[]) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  update public.email_items set carried_at = null, carried_by = null, tat_at = null, tat_set_by = null, tat_set_at = null
   where id = any(p_ids) and status = 'open' and carried_at is not null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------- A Req # that left the report and comes back unworked starts fresh ----------
create or replace function public.email_items_reset_carry() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if old.status = 'cleared' and new.status = 'open' then
    new.carried_at := null; new.carried_by := null; new.tat_at := null; new.tat_set_by := null; new.tat_set_at := null;
  end if;
  return new;
end $$;
drop trigger if exists email_items_reset_carry on public.email_items;
create trigger email_items_reset_carry before update on public.email_items
for each row execute function public.email_items_reset_carry();

-- ---------- Audit: add carry-over and TAT actions ----------
create or replace function public.email_items_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_action text; v_details jsonb;
begin
  if coalesce(current_setting('pat.email_undo', true), '') <> '' then return null; end if;

  if tg_op = 'INSERT' then
    v_action := 'Added from report';
  elsif new.times_skipped > old.times_skipped then
    v_action := 'Already worked: skipped';
    v_details := jsonb_build_object('times_skipped', new.times_skipped, 'worked_by', new.worked_by, 'worked_at', new.worked_at);
  elsif old.carried_at is null and new.carried_at is not null then
    v_action := 'Carried over (end of day)';
  elsif old.carried_at is not null and new.carried_at is null and new.status = 'open' and old.status = 'open' then
    v_action := 'Moved back from Carried over';
  elsif new.tat_at is distinct from old.tat_at and new.carried_at is not null then
    v_action := 'TAT set';
    v_details := jsonb_build_object('tat', new.tat_at, 'was', old.tat_at);
  elsif new.status = 'worked' and old.status = 'open' then
    v_action := 'Marked worked';
    if new.tat_at is not null then
      v_details := jsonb_build_object('tat', new.tat_at, 'late', new.worked_at > new.tat_at);
    end if;
  elsif new.status = 'open' and old.status = 'worked' then
    v_action := 'Worked undone';
  elsif new.duplicate_flag and new.times_flagged > old.times_flagged then
    v_action := 'Flagged for duplicate removal';
    v_details := jsonb_build_object('times_flagged', new.times_flagged);
  elsif new.status = 'removed' and old.status <> 'removed' then
    v_action := 'Marked removed in Meditech';
  elsif old.status = 'removed' and new.status = 'worked' then
    v_action := 'Removal undone';
  elsif new.status = 'cleared' and old.status <> 'cleared' then
    v_action := 'Cleared (no longer in report)';
    v_details := jsonb_build_object('was', old.status);
  elsif old.status = 'cleared' and new.status = 'open' then
    v_action := 'Back in report';
  else
    return null;
  end if;

  insert into public.email_audit(actor, action, r_number, batch_id, details)
  values (public.email_actor(), v_action, new.r_number,
          case when tg_op = 'INSERT' or v_action in ('Flagged for duplicate removal','Back in report','Already worked: skipped')
               then new.last_batch_id end,
          v_details);
  return null;
end $$;

-- ---------- Permissions ----------
revoke execute on function public.email_items_audit(), public.email_items_reset_carry() from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['public.email_close_day()', 'public.email_set_tat(bigint[], timestamptz)', 'public.email_uncarry(bigint[])'] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

select 'email carry-over installed' as result;
