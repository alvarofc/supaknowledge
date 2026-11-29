-- Supaknowledge: let the caller ask whether they are a demo visitor.
--
-- Studio's Ask page spends the deployment's model budget, so it refuses demo visitors (unless KF_ASK_ANONYMOUS=true).
-- An anonymous session carries `is_anonymous` in its JWT, but a visitor who converted the anonymous account into a
-- permanent one does not; private.is_demo_visitor() still knows them through private.demo_visitors, which the Data
-- API cannot reach. This exposes that answer, for the caller only.
--
-- Idempotent.

create or replace function public.am_demo_visitor() returns boolean
language sql stable security definer set search_path = '' as $$
  select (select auth.uid()) is not null and private.is_demo_visitor();
$$;
revoke execute on function public.am_demo_visitor() from public, anon;
grant execute on function public.am_demo_visitor() to authenticated;
