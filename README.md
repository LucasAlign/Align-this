# Align-this

Lucas Align's outreach workspace for U.S. foster care and adoption organizations. Track nonprofits, churches, and agencies from first contact through partnership.

## Run locally

With Node.js 24 or newer, run:

```sh
node --env-file-if-exists=.env server/index.js
```

Open http://127.0.0.1:3000. The app creates its database at `data/align.sqlite` and starts with an empty directory. No package installation is required. Back up the SQLite database using SQLite's backup tools if the app is running.

## Run on Replit

1. In Replit, choose **Create App → Import from GitHub** and select this repository. Don't use the Replit Agent; the included `.replit` file configures everything.
2. Under **Tools → Secrets**, add `ALIGN_USER` and `ALIGN_PASSWORD`. Replit binds the server to `0.0.0.0`, and the server won't start there without a login.
3. Press **Run**. The preview pane opens on port 3000 and shows a sign-in page. Sign in with those values. The Replit console logs the expected username at startup and logs each failed sign-in. If you change the secrets, press **Stop** and then **Run**.

`.replit` installs Node.js 24 through Nix and sets `ALIGN_FRAME_ANCESTORS` so Replit's preview pane can frame the app. Elsewhere, the app still refuses to be framed by default.

## Apps

Align-this tracks marketing outreach for several apps: Steward, Wraparound, and SBRA collab to start. Pick an app in the top bar to see only the organizations you're marketing it to. Use **+** to add another app, and **⋯** (Manage apps) to rename or delete apps. Deleting an app needs you to type its name. It removes the app's statuses and entries, and deletes organizations that were only in that app, along with their contacts. At least one app must remain.

- Each organization is stored once, with its details and staff contacts shared across apps.
- Each app has its own status and partner history for the organization, plus its own interactions, tasks, notes, and signups. The map, follow-ups, signups, and reports show the selected app.
- Adding an organization that already exists in another app adds it to the selected app instead of duplicating it. An organization's profile shows every app it's in. It also lets you add the organization to the selected app or remove it from that app. Removing it from its last app deletes it.
- Each app has its own **focus** options, set with **⋯ → Focus**. Each organization has a separate focus value in each app, shown in that app's directory, filters, and profile. Wraparound starts with Foster care, Adoption, and Both. Other apps start with no options, which hides the field until you add some.
- Organizations and entries created before apps existed were moved to Wraparound, along with their focus.

## Likelihood score

Each organization gets a 1–10 score in each app (10 = most likely to take it up). The directory sorts by it, and a profile shows how it was earned:

- **Fit (4):** the organization's type is one the app targets (2), it has a focus from the app's list (1), and its name or details mention one of the app's discovery keywords (1).
- **Reachability (3):** it has a staff contact (1), an email or phone (1), and a website (1).
- **Momentum (3):** it has an interaction in the last 90 days (1), an open follow-up task (1), and the status Potential (1).

Partners score 10, and **Unable to sign** is capped at 2. Use **Adjust score** on a profile to set a score by hand with a reason (shown with \*), and **Use calculated score** to undo it. Set each app's target types with **⋯ → Scoring**.

Steward (Christian men's ministries), Wraparound (churches and nonprofits building care communities around foster and adoptive families), and SBRA collab (small businesses, and the chambers and groups that serve them) start with focus options, discovery searches, and target types that fit them. An app's own settings are kept if you've already changed them.

## Outreach

- Use the directory to add organizations, search and filter, or import and export CSVs. CSV import adds organizations to the selected app and accepts up to 1,000 records with columns `name,type,scope,state` plus optional fields such as `focus,city,website,status,summary` (focus must be one of the selected app's options). Optional `contactName,contactRole,contactEmail,contactPhone` columns add a staff contact, and `task` adds an open follow-up task in the selected app. Import is all-or-nothing.
- Use an organization profile to manage contacts, notes, interactions, signups, and assigned tasks. Interaction notes can suggest a follow-up for the user to review.
- Move an organization to **Partnering** to see it on the map. The map celebrates with fireworks over its state, the next time the map is on screen if you made the change from a profile. Imports that add more than three partners at once are not celebrated, and fireworks are skipped when the system asks for reduced motion. Click a state to filter the directory. Map history uses the last recorded status and state for each day.
- Use Follow-ups for open and overdue tasks, Signups for intake follow-up, and Reports for state totals and CSV export. Add signups from an organization profile.

## Discovery

Discovery finds organizations for each app separately. Open **Discovery** with an app selected, or use **Discovery** in Manage apps, to set that app's search topics (up to 4) and the words a result must mention (leave blank to keep every result). Wraparound starts with the original foster care and adoption searches. Other apps start empty and are skipped until they have topics.

Copy `.env.example` to `.env` and set `BRAVE_SEARCH_API_KEY` to enable web search. Keep the server running with a persistent database volume. Discovery runs once per Eastern calendar day per app, after 6 a.m. by default. Use `DISCOVERY_HOUR` to change the hour. Each run searches every topic in five states, rotating through all 50 states over ten days, so each app uses one Brave Search API request per topic per state. The run history for each app shows completion or failure. A run interrupted by a server restart can be reclaimed after 20 minutes.

With `DISCOVERY_SOURCE=swan`, apps that have the Pennsylvania SWAN directory turned on (Wraparound by default) read that directory, one county per run, instead of searching the web.

Results are deduplicated by website domain within each app and saved with source links and discovery dates. An organization another app already has can still be suggested. Review the suggested name, location, type, and focus before approval. Approval adds the organization to that app as **Unreached**, reusing the existing record if another app already has it.

## Team

`ALIGN_USER` is the workspace owner. Signed in as the owner, open **Team** in the top bar and click **Invite people**. Enter one person per line (`James, james@example.com`). Each person gets a one-time link, valid for 7 days, where they choose a password of at least 10 characters. **Email invite** opens your email app with the message ready to send, or **Copy link** to send it another way. They then sign in with their email and password.

- Team members can see and change everything in every app. Only the owner can invite or remove people.
- If someone loses their link or forgets their password, click **New invite link** or **Password reset link** next to their name and send them the new link. Setting a new password signs them out on their other devices.
- **Remove** signs the person out and stops them signing in. Their work stays.
- Invite and password reset links use the address you're browsing from. Set `ALIGN_PUBLIC_URL` (for example `https://align.example.com`) to use a fixed address instead.
- On Replit, make invite and reset links on the published site. The workspace preview has its own database, so it won't make them: a link made there would never work on the published site.
- Ten failed sign-ins for one email or from one address in 15 minutes blocks further tries for a while.

## Storage

Without `DATABASE_URL`, the workspace is a SQLite file (`data/align.sqlite`, or `ALIGN_DATABASE`). With `DATABASE_URL`, it lives in PostgreSQL:

- At startup the server loads every row from PostgreSQL. If PostgreSQL is empty and the SQLite file exists, the file is copied in once; the file is not used after that.
- The server works on an in-memory copy and saves each request's changes to PostgreSQL before answering it. Background work, such as discovery, is saved within a few seconds. If PostgreSQL can't be reached, changes are queued and retried, and the console says so.
- A published Replit app (`REPLIT_DEPLOYMENT` set) refuses to start without `DATABASE_URL`, because its files, including a SQLite file, are reset on every restart. The startup log says how many organizations it loaded.
- The owner can download everything except accounts as one JSON file: **Team → Download backup** (`GET /api/backup`).
- Several servers can share one database. Each save bumps a change counter per table, and before each request a server checks the counters (one small query) and reloads only the tables another server changed.

## Shared deployment

Configure `ALIGN_USER` and `ALIGN_PASSWORD` (browsers get a sign-in page; scripts can use HTTP Basic auth). The owner signs in with these; everyone else signs in with their own invited account (see Team). Use PostgreSQL (`DATABASE_URL`) or put `ALIGN_DATABASE` on a persistent volume, set `HOST` as required, and serve it over HTTPS.

On Replit: add a PostgreSQL database from the **Database** tool, then publish with **Autoscale** or **Reserved VM**. Autoscale can run several copies at once; they share the PostgreSQL database, and before each request a copy picks up whatever the others saved. Don't publish on Autoscale without `DATABASE_URL`: each copy would keep its own SQLite file and lose it when it restarts. Use `npm install` as the build command and `npm start` as the run command. The published app gets its own production database, separate from the workspace's; on its first start it copies `data/align.sqlite` if that file was published with the app. After publishing, everyone should use the published address, and invite links should be created from it.

## Verification and source

Run `node --test server/workflows.test.js`. The organization status labels and interaction follow-up heuristics derive from [Engage](https://github.com/LucasAlign/church-engagement/tree/2d4790c142ef28c8983bc23aed0131ae90b6357a). The map uses Census-derived Albers state boundaries from [US Atlas 3.0.1](https://github.com/topojson/us-atlas/tree/v3.0.1).
