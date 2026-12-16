-- =====================================================================
-- Email tracking: carry over chosen Req #s (not just the whole day).
-- Run after 15. Safe to run again.
-- Staff tick Req #s on To work or Pending and press "Carry over"; they
-- move to the Carried over tab, where a TAT is typed in. The audit trail
-- records it like an end-of-day carry-over.
-- =====================================================================

create or replace function public.email_carry(p_ids bigint[]) returns int
language plpgsql security definer set search_path = '' as $$
declare v_n int;
begin
  if not public.is_staff() then raise exception 'Not authorised' using errcode = '42501'; end if;
  update public.email_items set carried_at = now(), carried_by = public.email_actor()
   where id = any(p_ids) and status = 'open' and carried_at is null;
  get diagnostics v_n = row_count;
  return v_n;
end $$;

revoke execute on function public.email_carry(bigint[]) from public, anon;
grant execute on function public.email_carry(bigint[]) to authenticated;

select 'email carry selected installed' as result;
