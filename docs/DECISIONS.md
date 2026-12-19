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

## 2026-12-17

### D11. One hosted Supabase project, changed only through migration files

The app uses one Supabase project on the Free plan. Its tables are created
only by the files in `supabase/migrations`. A file is applied through the
AI assistant's Supabase connector, which records it in the project under
a time stamp of its own; the file is then renamed to that time stamp.

Why: the project and the folder then list the same names, so "what is in
the database" is answered by reading the folder. The first two files were
checked this way: the text the project recorded is identical to the text
of the files.

Turned down: pushing the files with Supabase's command-line tool. It
keeps a file's original name, but it needs a separate sign-in on every
machine, and the connector was already signed in. The two methods keep
the same record, so the tool can take over later without redoing anything.

What the Free plan costs: a project with little database activity over a
week is paused after a warning email, and can be restored for 90 days.
Two active projects are allowed per account. Pausing matters once emails
are scheduled ahead (D7, step 6) and is looked at then.

Sources: Supabase's pages on
[project pausing](https://supabase.com/docs/guides/platform/free-project-pausing)
and [billing](https://supabase.com/docs/guides/platform/billing-faq).

### D12. The addresses on the list live only in the database

D2's list is a table, `allowed_emails`. The migration creates the table
and the check that reads it; the addresses themselves are added as rows
and never appear in this repository.

Why: the repository is public and the list names real people. It is also
what D2 asked for: adding or removing a person is a row, with nothing to
commit or deploy.

The check runs only when a user record is about to be created. Removing a
row does not sign out someone who already has a record, which is why D2
also has the server check the table on every call.

### D13. A Google Cloud project of its own

"Continue with Google" uses a sign-in client in a new Google Cloud
project made for Quick Emailer, not the one the prototype used.

What that brings: the 100-person cap from D5 is counted per Google
project for its whole lifetime, so this one starts at zero, and nothing
is shared with the prototype.

What it costs: the setup is done again from the start (the Gmail API
switched on, the sign-in screen filled in, the send-mail permission
added, the app set to "in production"). No charge: the Gmail API's
standard tier is free.

Turned down: adding a second client to the prototype's project, which
would have been one form.

Sources: Google's pages on
[app audience](https://support.google.com/cloud/answer/15549945) and
[Gmail API quota](https://developers.google.com/workspace/gmail/api/reference/quota).

### D14. The Google app is published when the site goes online

D5 stands, but its switch is flipped later. Until the app is online the
Google app stays in "testing", with the people who need it added as test
users.

Why: Google keeps "Publish app" greyed out until the app has a home page
address and a privacy policy address, and its help page says both are
required for an external app in production. Neither exists before the
site is online. Nothing is lost meanwhile: the seven-day expiry of
"testing" only matters once the app can keep someone connected for
longer than an hour (D7, step 4).

What this adds to D7, step 3: a line on the home page saying what the app
does, a short privacy page linked from it, `danielwu.me` entered as the
authorized domain, and then "Publish app".

Turned down: putting the app online first, with its history screen not
yet moved, only to unlock the button.

Source: Google's page on
[app branding](https://support.google.com/cloud/answer/15549049).

### D15. Recipients come from Google Drive, after the app is online

Today the recipient list is a CSV file: downloaded as a template in step
one, uploaded again in step two. It will instead live in Google Drive:
the app creates the template as a Google Sheet in the person's Drive and
opens it, and a sheet is later picked from Drive inside the app. The CSV
upload stays as a fallback.

Why: the person is already signed in with Google and sends through
Gmail, so keeping the list in the same account makes one system instead
of a detour through the Downloads folder.

The app asks only for the Drive permission that covers files it created
or the person picked, never the whole Drive. Broader Drive permissions
would need a paid security review by Google. This classification is to
be confirmed on Google's page before the build.

Order: after D7's step 3. The privacy page written for step 3 already
says what the app does with Drive, so it is not rewritten later. The
design of the two buttons is settled in its own round before any build.
