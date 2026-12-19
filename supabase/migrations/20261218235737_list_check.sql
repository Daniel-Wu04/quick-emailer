-- Checks the list on every use, not only when an account is made (D16).
-- Adds a function that answers whether the caller's own sign-in address is on the list. The Worker asks it
-- on every call, and the row rules on the two history tables ask it too, so an address taken off the list
-- loses its saved history and its access at once, even while still signed in.
-- Also rewords the refusal of the "before user created" hook, which still spoke of a Google account.

-- Answers true when the caller's sign-in address is on the list. The address comes from the caller's own
-- sign-in token, trimmed and put in lower case the same way the list stores addresses; a token without an
-- address answers false. It runs with its owner's rights, because signed-in users have no right to read the
-- list themselves, and it tells a caller nothing but their own yes or no.
create function public.is_listed()
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1
    from public.allowed_emails
    where email = lower(btrim(coalesce((select auth.jwt()) ->> 'email', '')))
      and email <> ''
  );
$$;

-- Only signed-in users may ask. The right is taken from public, the group every role belongs to, and from
-- visitors who are not signed in.
revoke execute on function public.is_listed() from public, anon;
grant execute on function public.is_listed() to authenticated;

-- The eight row rules keep "the row is yours" and gain "and you are on the list".
alter policy "Users can read their own campaigns" on public.email_campaigns
  using ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can create their own campaigns" on public.email_campaigns
  with check ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can update their own campaigns" on public.email_campaigns
  using ((select auth.uid()) = user_id and (select public.is_listed()))
  with check ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can delete their own campaigns" on public.email_campaigns
  using ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can read their own recipients" on public.email_recipients
  using ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can create their own recipients" on public.email_recipients
  with check ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can update their own recipients" on public.email_recipients
  using ((select auth.uid()) = user_id and (select public.is_listed()))
  with check ((select auth.uid()) = user_id and (select public.is_listed()));

alter policy "Users can delete their own recipients" on public.email_recipients
  using ((select auth.uid()) = user_id and (select public.is_listed()));

-- The same hook as before with its refusal reworded: sign-in is by address and password now (D17).
-- Replacing a function keeps who may call it, so the rights set when it was created still hold.
create or replace function public.hook_only_listed_emails(event jsonb)
returns jsonb
language plpgsql
stable
set search_path = ''
as $$
declare
  candidate text := lower(btrim(coalesce(event->'user'->>'email', '')));
begin
  if candidate <> '' and exists (
    select 1 from public.allowed_emails where email = candidate
  ) then
    return '{}'::jsonb;
  end if;
  return jsonb_build_object(
    'error', jsonb_build_object(
      'http_code', 403,
      'message', 'This address is not on the list for Quick Emailer.'
    )
  );
end;
$$;
