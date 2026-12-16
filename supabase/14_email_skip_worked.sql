-- =====================================================================
-- Email tracking: already-worked requisitions are skipped automatically.
-- Run after 09 and 11. Safe to run again.
--
-- When a Meditech import contains a Req # that has already been worked
-- (including one that was worked, left the report and has now come back),
-- it is no longer flagged for duplicate removal and never goes back on
-- To work. It stays on the Worked tab, the import counts it as
-- "already worked, skipped", and the Audit tab records it each time.
--
-- Req #s still waiting to be worked are kept once, as before: they are
-- never listed twice and move from To work to Pending on the next day.
--
-- Requisitions flagged before this change stay on the Flagged tab until
-- someone marks them removed in Meditech.
-- =====================================================================

alter table public.email_items add column if not exists times_skipped   int not null default 0;
alter table public.email_items add column if not exists last_skipped_at timestamptz;

-- ---------- Apply an upload ----------
-- p_rows: [{r_number, acc_number, collection, entered}]
create or replace function public.email_apply_upload(p_file_name text, p_source text, p_run_date text, p_mode text, p_rows jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(coalesce(auth.jwt()->>'email',''));
  v_batch bigint; v_row jsonb; v_item public.email_items; v_r text; v_acc text;
  v_new int := 0; v_carried int := 0; v_skipped int := 0; v_reopened int := 0; v_cleared int := 0;
  v_stats jsonb;
begin
  if not public.is_staff() then raise exception 'Only lab staff can upload reports' using errcode = '42501'; end if;
  if p_mode not in ('full','partial') then raise exception 'Invalid mode'; end if;
  if jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then raise exception 'The report has no EMAIL rows'; end if;
  perform pg_advisory_xact_lock(hashtext('pat_email_upload'));

  insert into public.email_batches(file_name, source, run_date, mode, uploaded_by, row_count)
  values (p_file_name, p_source, p_run_date, p_mode, v_email, jsonb_array_length(p_rows)) returning id into v_batch;

  for v_row in select * from jsonb_array_elements(p_rows) loop
    v_r := regexp_replace(coalesce(v_row->>'r_number',''), '[^0-9]', '', 'g');
    continue when length(v_r) < 6;
    v_acc := nullif(v_row->>'acc_number','');

    -- Matched on Req # only (Acc # is not unique, so it is stored but never matched on)
    select * into v_item from public.email_items where r_number = v_r for update;

    -- Same requisition printed twice in this report: count it once
    if v_item.id is not null and v_item.last_batch_id = v_batch then v_item := null; continue; end if;

    if v_item.id is null then
      insert into public.email_items(r_number, acc_number, collection, entered, status, first_batch_id, last_batch_id)
      values (v_r, v_acc, v_row->>'collection', v_row->>'entered', 'open', v_batch, v_batch) returning * into v_item;
      insert into public.email_batch_changes(batch_id, item_id, prev) values (v_batch, v_item.id, null);
      v_new := v_new + 1;
    else
      insert into public.email_batch_changes(batch_id, item_id, prev) values (v_batch, v_item.id, to_jsonb(v_item));
      if v_item.status = 'open' then
        -- Still waiting to be worked: keep the one entry (To work today, Pending after that)
        update public.email_items set last_batch_id = v_batch,
          acc_number = coalesce(v_acc, acc_number), collection = coalesce(v_row->>'collection', collection), entered = coalesce(v_row->>'entered', entered)
        where id = v_item.id;
        v_carried := v_carried + 1;
      elsif v_item.status in ('worked','removed') or v_item.worked_at is not null then
        -- Already worked (even if it had left the report since): skip it automatically.
        -- It stays worked and is not flagged; last_batch_id keeps a full report from clearing it.
        update public.email_items set last_batch_id = v_batch,
          status = case when status = 'cleared' then (case when removed_at is not null then 'removed' else 'worked' end) else status end,
          cleared_at = null,
          times_skipped = times_skipped + 1, last_skipped_at = now()
        where id = v_item.id;
        v_skipped := v_skipped + 1;
      else
        -- Cleared without ever being worked, now back in the report: to work again
        update public.email_items set last_batch_id = v_batch, status = 'open', duplicate_flag = false, cleared_at = null,
          worked_by = null, worked_at = null, removed_by = null, removed_at = null,
          acc_number = coalesce(v_acc, acc_number), collection = v_row->>'collection', entered = v_row->>'entered'
        where id = v_item.id;
        v_reopened := v_reopened + 1;
      end if;
    end if;
    v_item := null;
  end loop;

  -- Full report: anything not in it has left Meditech
  if p_mode = 'full' then
    insert into public.email_batch_changes(batch_id, item_id, prev)
    select v_batch, i.id, to_jsonb(i) from public.email_items i
     where i.status <> 'cleared' and i.last_batch_id is distinct from v_batch;
    update public.email_items set status = 'cleared', duplicate_flag = false, cleared_at = now()
     where status <> 'cleared' and last_batch_id is distinct from v_batch;
    get diagnostics v_cleared = row_count;
  end if;

  v_stats := jsonb_build_object('new', v_new, 'carried_over', v_carried, 'already_worked', v_skipped, 'flagged', 0,
                                'back_again', v_reopened, 'cleared', v_cleared);
  update public.email_batches set stats = v_stats where id = v_batch;
  return v_stats || jsonb_build_object('batch_id', v_batch);
end $$;

-- ---------- Undo the latest upload (also restores the skip counters) ----------
create or replace function public.email_undo_upload()
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_email text := lower(coalesce(auth.jwt()->>'email','')); v_b public.email_batches;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  perform pg_advisory_xact_lock(hashtext('pat_email_upload'));
  select * into v_b from public.email_batches where undone_at is null order by id desc limit 1;
  if not found then raise exception 'There is no upload to undo'; end if;

  perform set_config('pat.email_undo', v_b.id::text, true);
  delete from public.email_items i using public.email_batch_changes c
   where c.batch_id = v_b.id and c.prev is null and i.id = c.item_id;
  update public.email_items i set
    r_number = c.prev->>'r_number', acc_number = c.prev->>'acc_number', collection = c.prev->>'collection', entered = c.prev->>'entered',
    status = c.prev->>'status', duplicate_flag = (c.prev->>'duplicate_flag')::boolean, times_flagged = (c.prev->>'times_flagged')::int,
    first_batch_id = (c.prev->>'first_batch_id')::bigint, last_batch_id = (c.prev->>'last_batch_id')::bigint,
    worked_by = c.prev->>'worked_by', worked_at = (c.prev->>'worked_at')::timestamptz, flagged_at = (c.prev->>'flagged_at')::timestamptz,
    removed_by = c.prev->>'removed_by', removed_at = (c.prev->>'removed_at')::timestamptz, cleared_at = (c.prev->>'cleared_at')::timestamptz,
    times_skipped = coalesce((c.prev->>'times_skipped')::int, 0), last_skipped_at = (c.prev->>'last_skipped_at')::timestamptz
  from public.email_batch_changes c
  where c.batch_id = v_b.id and c.prev is not null and i.id = c.item_id;
  perform set_config('pat.email_undo', '', true);

  update public.email_batches set undone_at = now(), undone_by = v_email where id = v_b.id;
  return jsonb_build_object('undone_batch', v_b.id, 'uploaded_at', v_b.uploaded_at);
end $$;
revoke execute on function public.email_undo_upload() from public, anon;
grant execute on function public.email_undo_upload() to authenticated;

-- ---------- Audit: record each automatic skip ----------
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
  elsif new.status = 'worked' and old.status = 'open' then
    v_action := 'Marked worked';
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
revoke execute on function public.email_items_audit() from public, anon, authenticated;

select 'email skip-worked installed' as result;
