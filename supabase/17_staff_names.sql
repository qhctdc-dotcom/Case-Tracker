-- =====================================================================
-- Samples: show the courier's full name instead of the start of their
-- email. Run after 16. Safe to run again.
-- Lab staff can only read their own row of the staff table, so this
-- function hands back just the email and name of everyone on the Staff
-- list (no roles, nothing else). Wall display accounts can call it too,
-- so the TV shows the same names. Until it has been run, the Samples
-- screens and the wall display keep showing the start of the email.
-- =====================================================================

create or replace function public.staff_names() returns table (email text, name text)
language plpgsql stable security definer set search_path = '' as $$
begin
  if not (public.is_staff() or public.is_display()) then raise exception 'Not authorised' using errcode = '42501'; end if;
  return query
    select s.email, trim(s.display_name)
      from public.staff s
     where nullif(trim(s.display_name), '') is not null;
end $$;

revoke execute on function public.staff_names() from public, anon;
grant execute on function public.staff_names() to authenticated;

select 'staff names installed' as result;
