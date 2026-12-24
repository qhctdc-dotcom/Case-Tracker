-- =====================================================================
-- Email tracking: more than one TAT for a Req #.
-- Run after 15 and 16. Safe to run again.
--
--  * A carried-over Req # can have several TATs (different tests due at
--    different times). They are kept in the new "tats" column, soonest
--    first: [{ "at": due time, "done_at": when ticked, "done_by": who }].
--  * Each TAT can be ticked as worked on its own. The Req # itself is
--    still finished with "Worked", as before.
--  * tat_at stays, and always holds the TAT that counts now: the soonest
--    one not yet ticked (or the last one, when all are ticked). Sorting,
--    overdue and delay reasons keep working from it.
--  * Setting, ticking and unticking TATs are recorded in the Audit trail.
-- =====================================================================

alter table public.email_items add column if not exists tats jsonb not null default '[]'::jsonb;

-- ---------- Keep tats and tat_at in step ----------
-- Named to run after email_items_reset_carry (triggers run in name order).
create or replace function public.email_items_tats_sync() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if new.tats is distinct from old.tats then
    select coalesce(min((e->>'at')::timestamptz) filter (where e->>'done_at' is null), max((e->>'at')::timestamptz))
      into new.tat_at
      from jsonb_array_elements(new.tats) e;
  elsif new.tat_at is distinct from old.tat_at then
    -- tat_at changed on its own (moved back, back in the report, or the older single-TAT function)
    new.tats := case when new.tat_at is null then '[]'::jsonb
                     else jsonb_build_array(jsonb_build_object('at', new.tat_at, 'done_at', null, 'done_by', null)) end;
  end if;
  return new;
end $$;
drop trigger if exists email_items_tats_sync on public.email_items;
create trigger email_items_tats_sync before update on public.email_items
for each row execute function public.email_items_tats_sync();

-- ---------- Set the TATs for one or more Req #s (an empty list removes them) ----------
-- A TAT that is kept (same due time) keeps its tick.
create or replace function public.email_set_tats(p_ids bigint[], p_tats timestamptz[]) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  if coalesce(cardinality(p_tats), 0) > 12 then raise exception 'At most 12 TATs for one Req #'; end if;
  update public.email_items i set
     tats = coalesce((
       select jsonb_agg(jsonb_build_object('at', t.at, 'done_at', d.e->'done_at', 'done_by', d.e->'done_by') order by t.at)
         from (select distinct x as at from unnest(p_tats) x where x is not null) t
         left join lateral (select e from jsonb_array_elements(i.tats) e where (e->>'at')::timestamptz = t.at limit 1) d on true
     ), '[]'::jsonb),
     tat_set_by = public.email_actor(), tat_set_at = now()
   where i.id = any(p_ids) and i.status = 'open' and i.carried_at is not null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------- Tick (or untick) one TAT of a Req # as worked ----------
create or replace function public.email_tat_done(p_id bigint, p_tat timestamptz, p_done boolean) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  update public.email_items i set
     tats = (select jsonb_agg(
               case when (e->>'at')::timestamptz = p_tat
                    then jsonb_build_object('at', e->'at',
                           'done_at', case when p_done then now() end,
                           'done_by', case when p_done then public.email_actor() end)
                    else e end
               order by (e->>'at')::timestamptz)
               from jsonb_array_elements(i.tats) e)
   where i.id = p_id and i.status = 'open' and i.carried_at is not null
     and exists (select 1 from jsonb_array_elements(i.tats) e
                  where (e->>'at')::timestamptz = p_tat and (e->>'done_at' is not null) <> coalesce(p_done, false));
  get diagnostics v_n = row_count;
  return v_n;
end $$;

-- ---------- Audit: several TATs, and ticking one ----------
create or replace function public.email_items_audit() returns trigger
language plpgsql security definer set search_path = '' as $$
declare v_action text; v_details jsonb; v_new timestamptz[]; v_old timestamptz[]; v_part timestamptz; v_done boolean;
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
  elsif new.tats is distinct from old.tats and new.carried_at is not null then
    v_new := array(select (e->>'at')::timestamptz from jsonb_array_elements(new.tats) e order by 1);
    v_old := array(select (e->>'at')::timestamptz from jsonb_array_elements(old.tats) e order by 1);
    if v_new is distinct from v_old then
      v_action := 'TAT set';
      v_details := jsonb_build_object('tat', new.tat_at, 'was', old.tat_at, 'tats', to_jsonb(v_new), 'was_tats', to_jsonb(v_old));
    else
      select (n->>'at')::timestamptz, n->>'done_at' is not null into v_part, v_done
        from jsonb_array_elements(new.tats) n
        join jsonb_array_elements(old.tats) o on (o->>'at')::timestamptz = (n->>'at')::timestamptz
       where (n->>'done_at' is null) <> (o->>'done_at' is null)
       limit 1;
      if v_part is null then return null; end if;
      v_action := case when v_done then 'TAT worked' else 'TAT worked undone' end;
      v_details := jsonb_build_object('tat', v_part, 'late', v_done and now() > v_part);
    end if;
  elsif new.status = 'worked' and old.status = 'open' then
    v_action := 'Marked worked';
    if new.tat_at is not null then
      -- Late if any TAT was passed before it was ticked (or, if never ticked, before the Req # was worked)
      v_details := jsonb_build_object('tat', new.tat_at, 'count', jsonb_array_length(new.tats),
        'late', exists (select 1 from jsonb_array_elements(new.tats) e
                         where coalesce((e->>'done_at')::timestamptz, new.worked_at) > (e->>'at')::timestamptz));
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

-- ---------- TATs already set: copy each into the new list (not written to the Audit trail) ----------
do $$ begin
  perform set_config('pat.email_undo', 'multi-tat', true);
  update public.email_items
     set tats = jsonb_build_array(jsonb_build_object('at', tat_at, 'done_at', null, 'done_by', null))
   where tat_at is not null and tats = '[]'::jsonb;
  perform set_config('pat.email_undo', '', true);
end $$;

-- ---------- Permissions ----------
revoke execute on function public.email_items_audit(), public.email_items_tats_sync() from public, anon, authenticated;
do $$ declare f text; begin
  foreach f in array array['public.email_set_tats(bigint[], timestamptz[])', 'public.email_tat_done(bigint, timestamptz, boolean)'] loop
    execute format('revoke execute on function %s from public, anon', f);
    execute format('grant execute on function %s to authenticated', f);
  end loop;
end $$;

select 'email multiple TATs installed' as result;
