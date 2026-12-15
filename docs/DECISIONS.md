# Decisions

The calls that shape the rebuild, in the order they were made. Each one
says what was chosen, why, and what was turned down. A decision is changed
by adding a new entry that names the one it replaces, never by editing it.

## 2026-12-15

### D1. The app lives at its own address

`emailer.danielwu.me`, a subdomain, so the tool can go online without
waiting for the rest of the site. Turned down: `mail.`, which by convention
names a domain's own mail server.

### D2. Only listed people get in

There is no sign-up page. "Continue with Google" is the only way in, and
only Google addresses on a list are accepted.

The list is one table in the database. Supabase refuses to save a user
record for an address that is not in it (its "before user created" hook),
and the server checks the same table on every call. One list, trusted by
both, edited as rows with nothing to redeploy.

Turned down: a list in the server's settings. The database could not see
it, so an unlisted person would still get a user record and could still
store rows.

### D3. The sample-data demo stays open

Anyone who opens the page can click through the steps with made-up
recipients. The demo makes no server call and sends nothing. Sending,
history and real uploads stay behind the list.

### D4. Built for a few named people

The owner and a small number of people he adds. This keeps the app under
the limits in D5 without a review by Google.

### D5. The Google app runs "in production", without Google's review

Sending through Gmail needs the `gmail.send` permission, which Google
treats as sensitive.

- In "testing" mode a person's permission expires seven days after they
  grant it, so everyone would reconnect weekly and an email scheduled more
  than a week ahead would fail.
- "In production" without review has no seven-day expiry. It is capped at
  100 people over the app's lifetime, which D4 stays far below.
- Google's review lifts the cap. It can be requested later without
  rebuilding anything.

Sources: Google's pages on
[app audience](https://support.google.com/cloud/answer/15549945),
[OAuth app states](https://developers.google.com/identity/protocols/oauth2/production-readiness/overview)
and [Gmail scopes](https://developers.google.com/workspace/gmail/api/auth/scopes).

### D6. One Cloudflare Worker serves the pages and the server calls

Supabase stays for sign-in and for the history tables. The prototype's
Python server is rewritten in TypeScript, because a Worker runs that.

Why: the domain's DNS is already on Cloudflare, a timed job and a queue
are available on the same platform for scheduled and background sends,
and there is one thing to deploy.

Turned down:

- Keeping the Python server on Google Cloud Run: no rewrite, but three
  platforms to deploy and debug (pages host, Cloud Run with a scheduler
  and task queue, Supabase).
- Running everything inside Supabase: also a rewrite, with limits that
  were not yet read.

### D7. What the rebuild covers, and in what order

1. Move the prototype onto a Worker with no change in behaviour.
2. Add the list from D2.
3. Put it online at the address from D1.
4. Keep people connected to Gmail. Today the access drops after about an
   hour because nothing stores the permission that renews it.
5. Send from the server. Today the browser tab sends one email at a time,
   so closing the tab stops the send.
6. Make "Schedule for later" real. Today it saves the email and nothing
   ever sends it.
7. Simplify the screens.

The first three steps leave a working, gated tool online before any
behaviour changes.

### D8. Small commits, each reviewed before the next

Every piece of a step is one commit on `main` with a message that says
what changed and why. The owner reads the commit and confirms it before
the next piece is started. Commits written with the help of an AI
assistant say so in a `Co-Authored-By` line.

### D9. A fresh history

This repository starts from the prototype's files as its first commit.
The prototype was built together with Ryan Zhou.

### D10. Tools for the move

- `pnpm` for packages.
- React stays; the pages are moved, not rewritten.
- [Hono](https://hono.dev) for the server's routes.
- The Worker's generated types file (`worker-configuration.d.ts`) is
  committed, so a fresh checkout type-checks without an extra step. It is
  never edited by hand.
