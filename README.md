# Travel Planner

A three-column trip planner — trips on the left, a month calendar in the
middle, finances on the right — with per-trip Stay / Transport / Activities
booking details. Multiple people can plan the same trip together: sign up,
invite teammates by link, and everyone sees the same trips, bookings and
costs.

Implemented from a [Claude Design](https://claude.ai/design) HTML/CSS/JS
prototype; this is the real, database-backed version of that design.

## Stack

- **Next.js 15** (App Router, TypeScript, Server Actions)
- **PostgreSQL** via **Prisma**
- **Auth.js (NextAuth v5)** — email/password accounts, JWT sessions
- **Tailwind CSS**

## Features

- Month calendar with multi-day trip bars (lane-packed so overlapping trips
  never collide), holiday/note markers, and a responsive layout that
  collapses the side panels into icon rails at medium widths and a
  Trips/Calendar/Finances tab bar on mobile.
- Click a trip (from the list, the calendar, or a rail icon) to open a
  detail drawer with **Stay**, **Transport**, and **Activities** sections.
  Each entry is a name + booking link + cost, plus any number of attached
  PDFs (tickets, confirmations, receipts); once name, link and cost are
  filled in, the item is automatically marked **Scheduled**.
- **Finances** panel: every booking across all stops, grouped into Stay,
  Transport and Activities with per-category totals and share of the trip
  budget. **Add expense** creates a booking on any stop (with PDFs); clicking
  a line opens it in that stop's drawer for editing.
- **Teams**: every account gets its own trip workspace. Click **+ Invite
  teammate** to generate a shareable join link — anyone who opens it (after
  signing in or creating an account) joins that workspace and sees the same
  trips and bookings. Switch between workspaces from the dropdown above the
  trip list if you belong to more than one.
- New accounts start with a demo itinerary (Barcelona → Copenhagen) seeded
  in, so the planner isn't empty on first login.
- **Calendar sync**: an ICS subscribe link or a connected Google Calendar,
  either way showing only generic "Busy" blocks for your own plans — never
  the plan's name or location — so a calendar a coworker can see never
  reveals what you're actually doing.

## Planning with an AI assistant

The planner is also an MCP server, so Claude, ChatGPT or any other app that
supports MCP connectors can read and plan trips. In the app, open Trip settings
and copy the address under AI assistants (`https://<your domain>/mcp`), add it
as a custom connector in the AI app, and sign in with your planner account when
it asks. The assistant then reaches every trip you're part of, and you can
disconnect it from the same place.

It can list trips, add and change stops, and add, change, move and delete
plans, through the same checks the app uses. It can also add, change and delete
a plan's expenses and say who paid each one, which Finances splits from. It
can't delete stops or touch attachments, invites or settings.

It can also look up a real place with `check_place` (hours, whether it's open
right now, phone number, rating, and a hint on how to book it), so it's
checking an actual fact rather than a guess before it holds a table or
recommends somewhere. That needs each trip's own Google Places API key, set
in Trip settings under Place lookups; there's no shared default, so
check_place says so plainly until a trip has added one. It never books
anything itself or sees a card number: for something free to reserve, like
most restaurant tables, it's told to go ahead and hold it once it's confirmed
available, and to stop and tell you instead the moment money would be
involved.

Sign in works the way the MCP authorization spec describes, which is what
these apps implement: the app finds the server from
`/.well-known/oauth-protected-resource`, registers itself at
`/api/oauth/register`, sends you to `/oauth/authorize` to approve it, and swaps
the code for tokens at `/api/oauth/token` using PKCE. Only hashes of the
tokens are stored. The code is in `src/app/mcp/route.ts` and `src/lib/oauth.ts`.

## Syncing with your calendar

Also under Trip settings, Calendar sync covers every trip you're part of
and offers two ways to keep an outside calendar aware of your busy time —
deliberately blind to what you're actually doing. A synced event only ever
says "Busy": never the plan's title, its location, or anything else, so a
work calendar a teammate can see tells them you're away and nothing more.

- **Subscribe link** — a private ICS address you add once to Google, Apple
  or Outlook Calendar as a subscribed calendar. No sign-in, refreshes on its
  own schedule, and regenerating it from the app revokes the old one.
- **Google Calendar** — connects with OAuth and pushes the same blocks as
  real events into a dedicated secondary calendar it creates for this, never
  your primary one, so disconnecting deletes that calendar outright. Needs
  `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` set on the deployment (see
  `.env.example`); without them, Connect says so rather than failing oddly.

Either way, only your own plans count: an activity once you've tapped
Going, transport unconditionally (there's no sign-up for it — a flight is
something the whole group is on). The code is in `src/lib/calendarSync.ts`
and `src/lib/googleCalendar.ts`.

## Local development

Requirements: Node 20+, a PostgreSQL database.

```bash
npm install
cp .env.example .env   # fill in DATABASE_URL and NEXTAUTH_SECRET
npx prisma migrate dev
npm run dev
```

Generate a secret for `NEXTAUTH_SECRET` with `openssl rand -base64 32`.

Open [http://localhost:3000](http://localhost:3000), create an account, and
you'll land on the planner with the demo trip already loaded.

## Deploying (e.g. to Vercel)

1. Provision a Postgres database (Vercel Postgres, Neon, and Supabase all
   work) and set `DATABASE_URL` in your deployment's environment variables.
2. Set `NEXTAUTH_SECRET` (a random 32+ byte string) and `NEXTAUTH_URL` (your
   deployed URL, e.g. `https://your-app.vercel.app`).
3. Run `npx prisma migrate deploy` against the production database once
   (either locally with `DATABASE_URL` pointed at prod, or as a build/release
   step) to create the schema.
4. Deploy — `npm run build` runs `prisma generate` automatically via the
   `postinstall` script.
5. Optional, recommended: create a **Blob** store in the Vercel project
   (Storage → Blob, free on Hobby) and connect it. That adds
   `BLOB_READ_WRITE_TOKEN`, and new PDF uploads go to Blob instead of
   Postgres. Choose a **private** store; if you create a public one, also set
   `BLOB_ACCESS=public`. Existing PDFs keep working either way, since every
   file is served through the signed-in `/api/attachments/[id]` route.

## Project structure

```
prisma/schema.prisma       Data model: User, Team, Membership, Invite, Trip, TripItem, Attachment
src/lib/                   Auth config, Prisma client, calendar/date logic, team helpers
src/actions/                Server Actions (mutations): auth, team, trips (incl. attachments)
src/components/Planner.tsx  Client-side app shell: layout mode, calendar state, drawer state
src/components/planner/     Left/right panels & rails, calendar grid, trip drawer, mobile tabs
src/app/                    Routes: /, /login, /signup, /invite/[token]
```

## Known limitations

- Invites don't send email — copy the generated link and share it yourself.
- No real-time sync between teammates; the UI refreshes after each of your
  own actions, but you won't see someone else's edit until you reload.
- `npm audit` currently reports a handful of advisories in transitive
  dependencies (mainly inside `next`'s own optional image-optimization and
  build tooling, and the legacy ESLint 8 toolchain). None are exploitable
  through this app's own code paths, but review them before using this in
  production and upgrade when fixes land.
- The connected Google Calendar updates when you have the app open (and
  it's been a few minutes since the last sync), or right away with Sync
  now — there's no background job pushing changes the moment they happen.
  The ICS feed has no such gap: it's computed fresh on every fetch.
- A pushed Google event uses one fixed timezone, read from your browser the
  moment you connect, because the app doesn't track a timezone per stop
  either (plan times are destination wall-clock, deliberately not
  converted). The ICS feed sidesteps this with a floating time instead,
  which is right for the one case that matters most — your own device,
  wherever you actually are.
