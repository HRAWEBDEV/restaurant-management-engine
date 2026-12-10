# Phase 7 — Staff & Labor: the people on the clock

A guided tour of the planned Phase 7 data model, written for a programmer who
does not know restaurant management. Each table gets: what it is for, what
every field is for, and an example.

> **Status: planned, not yet built.** This explains the *design* captured in
> `docs/plan/07-staff-labor.md`. Field details below are the design intent,
> not reviewed migration SQL yet.

**The restaurant problem it solves:** the people running the floor are often
not platform users. A line cook, a weekend host, a busser — they don't have
(or need) email/password logins; they need to **clock in with a PIN** on the
shared POS terminal by the kitchen door. This phase models: staff profiles
per location, a time clock, schedules, what labor *costs*, and who the tips
belong to. It also closes the attribution loop: Phase 4's orders carry a
server, and this phase explains who that server is.

Restaurant vocabulary you'll need: **clock in/out** (start/stop paid time;
the time clock is legally required payroll data), **break** (unpaid rest
segments deducted from hours), **tip pool** (tips go into a shared pot split
by rule — by hours worked, by role points, or equally), **tip-out** (the
share each person gets), **schedule/shift** (published rota: who works when,
possibly assigned to a floor section), **labor %** (labor cost as a
percentage of sales — the number owners manage; ~30% is the rule of thumb),
**business day** (Phase 0's boundary setting decides which "day" a 11pm–3am
shift belongs to).

## The one design idea: two populations

Platform *users* (logins, memberships, permissions — the tenancy model) and
POS *staff* (PIN-authenticated workers) are deliberately different
populations. A staff profile **may** link to a user (`userId` nullable) but
doesn't have to — and `job_title` ("Head Chef") is descriptive only:
authorization *never* reads it. Permissions stay in membership tables;
the PIN identifies *which worker is standing at this terminal*, not what
they're allowed to configure.

---

## 1. `staff_profiles` — the workers of one location

**What it is:** One row per person who works here: Dana the server, Ryo the
line cook. Workspace-local — the same human can be staff at two locations.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `userId` (text FK, nullable, `set null`) | Optional link to a platform login — a manager probably has one; a busser doesn't. **Unique `(workspace, user_id)` where not null.** `set null` because deleting the login shouldn't delete the worker's payroll history |
| `displayName` | "Dana" — what appears on the schedule and clock screen |
| `pinHash` | The 4–6 digit clock PIN, **hashed server-side** (same hashing discipline as auth passwords — never plaintext, never returned) |
| `jobTitle` | "Head Chef" — descriptive only; never read for authorization |
| `hourlyRate` (int minor units) | Pay rate — labor cost math multiplies this by worked minutes |
| `isActive` | Deactivate instead of delete (history: past shifts, payouts) |
| timestamps | trackChanges |

**Example:** `{ displayName: "Dana", userId: <user 88>, pinHash: "$2b$...", jobTitle: "Server", hourlyRate: 1500, isActive: true }`

## 2. `time_clock_entries` — paid time, append-style

**What it is:** One row per work session: clock in at 16:00, take a break,
clock out at 23:00. The payroll data and the denominator of hours-based tip
pools.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `staffProfileId` (FK) | Who worked |
| `clockInAt` (timestamptz) | Shift start |
| `clockOutAt` (nullable) | Null = **still clocked in** — exactly one open entry per profile (overlap refusal, 409) |
| `breaks` (jsonb) | `[{ start, end }]` segments — unpaid rest subtracted from worked minutes. JSONB because breaks are a simple list riding the entry, not a join table worth its own maintenance |
| `source` enum `pin \| api` | How it was recorded: PIN at the terminal, or a manager/API adjustment |
| `note` | "covered Alex's double" |

**Correction rule:** mistakes are fixed by **manager-only adjustment rows**
(append pattern, like the stock ledger) — originals are kept. Payroll auditors
want to see the mistake *and* the fix.

**Example:** `{ staffProfileId: <Dana>, clockInAt: 16:02, clockOutAt: 23:00, breaks: [{ start: "18:30", end: "19:00" }], source: "pin" }` -> worked 6h28m.

## 3. `scheduled_shifts` — the rota

**What it is:** Planned work: "Dana, Friday 16:00–23:00, Main Hall section".
The published schedule staff see; *not* payroll data (the time clock is).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `staffProfileId` (FK) | Who is scheduled |
| `sectionId` (nullable FK, Phase 3) | Floor assignment for that shift — "Dana runs the Patio tonight" |
| `startsAt` / `endsAt` | The planned bounds |
| `publishedAt` (nullable) | Null = draft rota; publishing stamps it (an event tells staff the schedule is live) |
| `note` | "closing shift" |
| timestamps | trackChanges |

**Example:** `{ staffProfileId: <Dana>, sectionId: <Patio>, startsAt: "Fri 16:00", endsAt: "Fri 23:00", publishedAt: "Wed 12:00" }`

## 4. `tip_pools` — the shared pot

**What it is:** Tips collected over a period, to be split by rule. Created
after the fact ("pool Friday's tips"), closed once — closing computes
everyone's share and is **immutable history** (no reopening).

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `workspaceId` | Tenancy |
| `businessDate` (date) | Which business day (Phase 0 boundary/timezone) the pool covers |
| `period` enum `shift \| day \| week` | Scope of collection |
| `rule` enum `hours \| points \| equal` | Distribution: by hours worked (time clock is the source), by declared points (servers 2x, bussers 1x), or split equally |
| `totalAmount` (int minor units) | The pot — captured from Phase 6's `payments.tipAmount` over the period |
| `status` enum `open \| closed` | Open while collecting; close computes shares |
| `closedAt` (nullable) | When it closed — the immutability stamp |
| timestamps | trackChanges |

**Example:** `{ businessDate: "2026-12-11", period: "day", rule: "hours", totalAmount: 31000, status: "open" }` — $310 in tips for Friday.

## 5. `tip_pool_shares` — who gets what

**What it is:** The computed payout per staff member inside a pool.

| Field | Purpose |
| --- | --- |
| `id` | PK |
| `tipPoolId` (FK, cascade) | Parent pool |
| `staffProfileId` (FK) | Who is owed |
| `points` (numeric, nullable) | Under the `points` rule, their declared weight |
| `payoutAmount` (int minor units) | Their share — computed at close (rule applied over the pool's members and hours) |
| `paidAt` (nullable) | When they actually got the money; payout marks it. Until then the share is "due", not "paid" |

**Example:** under `hours`, Dana worked 6.5h of the team's 26h -> `payoutAmount = 31000 × 6.5/26 = 7750`, `paidAt` stamped Saturday.

---

## How it all snaps together

Friday, five staff, one pool:

```
Ryo (cook,  $20/hr) PINs in 15:00, out 23:00, no break      -> 8h   -> $160.00 labor
Dana (server, $15/hr) PINs in 16:02, out 23:00, 30m break   -> 6h28m -> $ 96.99 labor
... 3 more staff                                              -> labor day total: $735
Labor % = 73500 / 41200 net sales = 17.8%  (healthy; 30% is the alarm line)

Phase 6 charged $402.00 in tips across Friday's payments -> pool created (day, hours rule)
close: total 40200 -> shares = 40200 x each staff's hours / total team hours
payout: staff paid Saturday, paidAt stamped; pool closed, immutable
Orders placed by Dana tonight had server_user_id = Dana (Phase 4 set it from
her session) -> sales-by-server and her pool membership line up.
```

Design decisions worth remembering:

1. **PIN auth is not session auth.** PIN endpoints require an authenticated
   device (a logged-in terminal account) *plus* the profile PIN — the PIN
   picks which worker is standing there; it never grants permissions. That's
   why `job_title` is decoration and authorization stays in the membership
   tables.
2. **Corrections append; originals survive.** Time-clock fixes are
   adjustment rows by managers, mirroring the stock-movement pattern —
   payroll data must be auditable, not convenient.
3. **Attribution flows from the session, never the body.** Phase 4 stamps
   `server_user_id` from who was logged in; this phase makes that name
   meaningful. No "I'll just say it was Dana" client-side.
4. **Tip pools close once.** The shares are frozen at close (`paidAt` tracks
   cash handout separately) — a reopened pool is an accounting fiction this
   model refuses to support.
