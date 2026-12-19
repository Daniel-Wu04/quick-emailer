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

## 2026-12-18

### D16. The list is asked through a database function, by the server and by the row rules

D2 has the server check the list on every call. The server does this by
calling a small database function that answers one question: is the
person making this call on the list? The function is called with that
person's own sign-in token, so it can only ever answer about them. When
the answer is no, the server replies 403.

The same function is added to the row rules of the two history tables.
The pages save history rows straight to the database, without passing
through the server, so a check in the server alone would not cover them.
With the rule in the database, a person taken off the list can no longer
read or add history rows, even while still signed in.

Turned down:

- Giving the server Supabase's secret key so it can read the list table
  itself. That key skips the row rules on every table; a leak would
  expose everyone's history, and it would be one more secret to keep.
- Checking in the server only, and leaving the history tables as they
  are until saving moves to the server (D7, step 5).

Cost: one more request to the database on every server call, and a third
migration file.

### D17. People sign in with an address and a password; the owner creates each account

This replaces the sign-in part of D2. "Continue with Google" is no longer
the way in. A person signs in with an email address and a password, and
connects Gmail afterwards, inside the app (D18). There is still no
sign-up page: the owner creates each account himself and passes on the
address and a starting password.

Why: with Google as the way in, anyone who pressed the button was sent to
Google and then turned away, which looked broken. Now the page shows a
sign-in form and the demo (D3), and there is nothing for a stranger to be
rejected from. It also fits D4: the app is for a few named people.

What stays from D2: the list, the check when a user record is created,
and the check on every call (D16). They are the second lock if public
sign-up is ever switched on by mistake.

Turned down:

- Keeping Google sign-in and adding an "invite-only" message.
- A sign-up page for listed addresses. It needs a confirmation email, and
  Supabase's own sender only delivers to the project team's addresses, so
  it would need a separate mail service. Leaving the confirmation out is
  not safe: anyone who knew a listed address could sign up as that person.
- Open sign-up with the list only on sending: unlisted people would hold
  accounts, which D2 set out to prevent.

Source: Supabase's page on
[custom SMTP](https://supabase.com/docs/guides/auth/auth-smtp).

### D18. Gmail is connected once, and the server keeps the connection

This moves D7's step 4 ahead of going online. A signed-in person clicks
"Connect Gmail" one time. The server itself sends them to Google, receives
the long-lived permission Google gives back, and stores it. From then on
the server renews access by itself; the person does not connect again.

Why: Google's access lasts about an hour, and nothing kept the permission
that renews it, so people had to reconnect every hour. Renewing needs the
Google app's own secret, which can never be put in a browser, so the
connection has to be run by the server.

What follows from it: Supabase's Google sign-in is switched off, so no one
reaches Google through the app without an account.

Limits: while the Google app is in "testing" the permission still ends
after seven days (D5); it becomes lasting when the app is published (D14).
Google can also end it, for example when the person removes the app's
access; they then connect once more.

Turned down: attaching the Google account through Supabase's identity
linking. Smaller to build, but marked beta, still dropping every hour,
and replaced as soon as step 4 was built.

Where the permission is stored and how it is protected is settled in D19.

Sources: Supabase's page on
[identity linking](https://supabase.com/docs/guides/auth/auth-identity-linking);
Google's pages on
[OAuth for web server apps](https://developers.google.com/identity/protocols/oauth2/web-server)
and [when a refresh token stops working](https://developers.google.com/identity/protocols/oauth2).

### D19. The Gmail permission is stored on Cloudflare, where only the server can read it

The long-lived permission from D18 is kept in a store attached to the
Worker. That store has no public address: only the Worker's code can
read it. The permission is saved encrypted, with a key that exists only
as one of the Worker's secrets.

Why: it is the most sensitive thing the app holds. Whoever has it,
together with the Google app's secret, can send mail as that person. It
is also readable when no person is present, which sending in the
background and scheduled sending (D7, steps 5 and 6) will need, so it is
not moved later.

What it costs: data now lives in two places. Deleting an account in
Supabase does not remove the stored permission, so taking a person off
the app has one more step: their permission is removed and withdrawn at
Google.

Turned down:

- A Supabase table reached through a database function called with the
  person's own sign-in token. One home for all data, but it only works
  while the person is signed in.
- A Supabase table read with Supabase's secret key, turned down for the
  same reason as in D16.

### D20. Scheduling and attachments are built before the site goes online

This changes the order in D7. Sending from the server (step 5) and a real
"Schedule for later" (step 6) move ahead of going online (step 3), and
attaching files to an email is added as a new step.

The order is now:

1. Sign in with an address and a password (D17).
2. Connect Gmail once (D18, D19, D21).
3. A live send through the app, run on the owner's laptop, to the owner's
   own addresses only.
4. The list check on every call (D16).
5. Send from the server, so a send no longer needs the browser tab.
6. "Schedule for later" sends at the chosen time.
7. Attach files to an email.
8. Online at the address from D1, with the Google app published (D14).

Why: the owner wants the site to launch complete, and scheduling and
attachments both lean on the stored Gmail permission, which is built
anyway in step 2.

What it costs: the site goes online later, by about four more pieces.

Scheduling is ours to build. Google's send call takes only the message;
its pages list no way to ask for a later delivery. Attachments need no new
Google permission: the send-only permission already asked for covers them.

Sources: Google's pages on
[sending a message](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages/send),
the [message fields](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages)
and [uploads](https://developers.google.com/workspace/gmail/api/guides/uploads).

### D21. The Gmail permission is kept in a Cloudflare database, and any approved Gmail account can be connected

The store from D19 is D1, Cloudflare's SQL database, with one row for each
person.

Why: a change is seen at once, so disconnecting stops sending
immediately. The same database can later hold the scheduled sends, which
the server has to read when nobody is signed in.

Turned down: Cloudflare's key-value store. Less to set up, but a change
can take a minute or more to be seen everywhere, and scheduling would
still need a database.

Where it shows: the Account page has a Gmail panel to connect and
disconnect. When Gmail is not connected, the last step of writing an
email shows a notice with the same button instead of letting a send fail.

Which mailbox: a person may connect any Gmail account they approve at
Google; it does not have to be the address they sign in with. The app
shows the connected address as "From". The server also asks Google for
that address, since the send-only permission by itself does not reveal
it.

What it costs: a one-time step when going online, creating the database
on Cloudflare and applying its migration.

The key that seals the stored permissions is set once and kept. If it is
ever changed or lost, the stored permissions can no longer be opened:
each person's is removed at their next send and they connect Gmail again.
Their earlier approval stays listed at Google until they remove it there.

Sources: Cloudflare's pages on
[how KV works](https://developers.cloudflare.com/kv/concepts/how-kv-works/)
and [D1 local development](https://developers.cloudflare.com/d1/best-practices/local-development/);
Google's pages on
[OpenID Connect](https://developers.google.com/identity/openid-connect/openid-connect)
and [reading a Gmail profile](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users/getProfile).

### D22. The site goes online now, and scheduling and attachments follow

This replaces the order in D20. The site goes online at the address from D1
first, with sending now as its one way to send. After that, in this order:
sending from the server, a real "Schedule for later", and attachments.

Hidden until they work: "Schedule for later", which saves a record that
nothing sends yet, and the Dashboard and Email history screens, whose
server part has not moved to the Worker yet. Sends are still saved to the
history while its screens are hidden.

Why: the tool can be used right away, and scheduling runs on Cloudflare's
timer, which is better tested where it will really run.

What this changes in D14: it turned down going online before the history
screen had moved. The site now does that, with the screen hidden. D14
otherwise stands: the Google app is published once the home page line and
the privacy page are there. Until then people are added as test users, and
each has to connect Gmail again every seven days.

What it costs: each later piece needs its own deploy.

Scheduling stays in the plan. Cloudflare can run the Worker every minute on
a timer, and its free plan allows this. The free plan also allows only 50
outside requests in each run, so a long list is sent over several minutes.

Sources: Cloudflare's pages on
[cron triggers](https://developers.cloudflare.com/workers/configuration/cron-triggers/),
[limits](https://developers.cloudflare.com/workers/platform/limits/) and
[custom domains](https://developers.cloudflare.com/workers/configuration/routing/custom-domains/).
