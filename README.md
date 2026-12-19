# Quick Emailer

Send a personalized plain-text email to a list of people from your own Gmail
address. You upload a CSV, write one message with placeholders such as
`{name}`, preview it for each person, and send.

It runs at [emailer.danielwu.me](https://emailer.danielwu.me). It is a private
tool for a few named people, so there is no sign-up. Anyone can open the demo,
which uses sample data and sends nothing.

## How it works

One Cloudflare Worker serves the React pages and answers the calls they make
under `/api`.

1. A person signs in with an email address and a password. Supabase checks the
   password, and the owner creates each account.
2. They connect Gmail once. Google gives the Worker a send-only permission,
   which it keeps encrypted in its own database and renews by itself.
3. On every call, the Worker checks who is calling and whether that person is
   still on the list of allowed people.

| Path | What it holds |
| --- | --- |
| `src/web` | The pages (React) |
| `src/worker` | The server: sign-in check, Connect Gmail, sending |
| `d1/migrations` | Tables of the Worker's own database (Cloudflare D1) |
| `supabase/migrations` | The allowed people and the email history (Supabase) |
| `public` | The site's icon and security headers |
| `test` | Tests for the server |
| `docs/DECISIONS.md` | What was decided, and why |

Three things are left from the prototype and are not used to run the app:
`backend` (the old Python server, kept until its email history routes are
moved), `run.sh` (it started that server and no longer works), and `PRD.md`
(the plan written for the prototype).

## Set up

You need Node 22.12 or newer, pnpm, a Supabase project and a Google Cloud
project.

### 1. Install

```bash
pnpm install
```

### 2. Supabase

1. Apply the files in `supabase/migrations`, in the order of their names.
   Supabase explains how in
   [Database Migrations](https://supabase.com/docs/guides/deployment/database-migrations).
2. Set the "Before User Created" hook to the function
   `public.hook_only_listed_emails`. See
   [Before User Created Hook](https://supabase.com/docs/guides/auth/auth-hooks/before-user-created-hook).
3. Allow sign-in with email and password, and switch public sign-up off.
4. Put each person on the list, in lower case, and then create their account
   in the dashboard:

   ```sql
   insert into public.allowed_emails (email) values ('person@example.com');
   ```

### 3. Google

1. Enable the Gmail API.
2. Set up the consent screen with the permissions `openid`, `email` and
   `https://www.googleapis.com/auth/gmail.send`.
3. Create an OAuth client of the type "Web application" with this redirect
   address, exactly as written:

   ```text
   http://localhost:5173/api/google/callback
   ```

While the Google app is in "testing", only the test users you add can connect,
and each has to connect again after seven days.

### 4. Settings

```bash
cp .env.example .env.local
cp .dev.vars.example .dev.vars
```

- `.env.local` is for the pages. Its two values end up in the browser, so they
  must be safe for anyone to see.
- `.dev.vars` is for the server. It holds the Google client secret and
  `GMAIL_STORE_KEY`, the key that encrypts the stored Gmail permissions.

Git ignores both files. Set `GMAIL_STORE_KEY` once and keep it: if it changes,
everyone has to connect Gmail again.

### 5. Run

```bash
pnpm exec wrangler d1 migrations apply quick-emailer --local
pnpm dev
```

Open `http://localhost:5173`. Use `localhost` and not `127.0.0.1`, because
Google only returns to the address registered above.

## Check a change

```bash
pnpm typecheck
pnpm lint
pnpm test
pnpm build
```

The tests cover the server. They fake Supabase and Google, so they need no
settings and send no email. After changing a setting or `wrangler.jsonc`, run
`pnpm types` to bring `worker-configuration.d.ts` up to date.

## Change a database

- **The Worker's database:** add a numbered file to `d1/migrations`, then run
  the `--local` command above. The live database is updated when you deploy.
- **Supabase:** add a file to `supabase/migrations` and apply it. Its name must
  match the version the project records, so the folder always shows what is in
  the database (D11 in `docs/DECISIONS.md`).

Never edit a migration that has been applied. Add a new one.

## Deploy

```bash
pnpm exec wrangler d1 migrations apply quick-emailer --remote
pnpm build
pnpm exec wrangler deploy
```

The build puts the values from `.env.local` into the pages, so check that they
belong to the live Supabase project.

The first time, also set each name from `.dev.vars.example` on the live Worker
with `pnpm exec wrangler secret put <NAME>`, and add
`https://<your address>/api/google/callback` to the Google client's redirect
addresses.

To run your own copy, change the address and `database_id` in `wrangler.jsonc`,
and the Supabase address in `public/_headers`. If that last one does not match,
the browser blocks sign-in.

## Server addresses

Every address except `health` and `callback` needs the header
`Authorization: Bearer <Supabase access token>`.

| Address | What it does |
| --- | --- |
| `GET /api/health` | Says the server is up |
| `POST /api/google/connect` | Starts connecting Gmail |
| `GET /api/google/callback` | Where Google sends the person back |
| `GET /api/google/status` | Says whether Gmail is connected, and which address |
| `POST /api/google/disconnect` | Ends the connection and withdraws it at Google |
| `POST /api/gmail/messages` | Sends one email |

## Not finished yet

- **Sending needs the tab open.** The browser sends one email at a time, so
  closing the tab stops the rest.
- **"Schedule for later", the Dashboard and Email history are hidden.** Nothing
  sends a scheduled email yet, and the history routes have not moved to the
  Worker. Sent emails are already being saved to the history.

The order of what comes next is in `docs/DECISIONS.md` (D22).

## Credits

The original prototype was built together with Ryan Zhou.
