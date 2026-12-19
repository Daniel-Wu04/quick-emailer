-- Adds the list of people allowed into Quick Emailer, and a function that checks it.
-- Only a Google address on the list may get a user record: the function is written for Supabase
-- Auth's "before user created" hook, and it refuses any address that is not on the list.
-- The addresses themselves are added as rows in the database, never in this file.

-- One row per allowed address. Addresses are stored trimmed and in lower case: the check refuses
-- an empty address, spaces at either end, and capital letters.
create table public.allowed_emails (
  email text primary key,
  note text,
  added_at timestamptz not null default now(),
  constraint allowed_emails_email_lowercase check (email <> '' and email = lower(btrim(email)))
);

-- Visitors and signed-in users cannot reach the table through the public API: their roles (anon,
-- authenticated) lose every right on it, and with row-level security on, a read must also pass a
-- policy. The only role given both is supabase_auth_admin, the role Supabase's sign-in service uses.
alter table public.allowed_emails enable row level security;

revoke all on table public.allowed_emails from anon, authenticated;
grant select on table public.allowed_emails to supabase_auth_admin;

create policy "Supabase Auth can read the list"
on public.allowed_emails
for select
to supabase_auth_admin
using (true);

-- Receives, as `event`, the user Supabase Auth is about to save. Returning an empty object lets the
-- record be saved; returning an `error` object refuses it with status 403 and the message below.
-- The address is trimmed and put in lower case before it is looked up, and a missing one is refused.
create function public.hook_only_listed_emails(event jsonb)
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
      'message', 'This Google account is not on the list for Quick Emailer.'
    )
  );
end;
$$;

-- Only supabase_auth_admin, the sign-in service, is given the right to call the function (and to
-- use the schema it lives in); that right is taken from anon, authenticated and public, the group
-- every role belongs to.
grant usage on schema public to supabase_auth_admin;
grant execute on function public.hook_only_listed_emails(jsonb) to supabase_auth_admin;
revoke execute on function public.hook_only_listed_emails(jsonb) from authenticated, anon, public;
