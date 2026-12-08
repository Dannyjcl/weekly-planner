# TimeBudget

A weekly planner for college student-athletes that treats the week's **168 hours as a finite budget**. It isn't a calendar app. Fixed commitments (sleep, classes, practice, games and travel, meals, commute, work) come off the top, and what's left is **discretionary time** to allocate across studying, gym, social life, hobbies and free time.

```
fixed          = Σ fixed activities
discretionary  = 168 − fixed
allocated      = Σ flexible activities
unallocated    = discretionary − allocated      (negative ⇒ over-allocated)
```

## Features

- **Layout** – a dark glass look shared with the Semester Budget app and the daily task list. A sidebar holds the sections and a month calendar (tap any date to jump to it; a dot marks days with open tasks). On phones the sidebar becomes a floating bar at the bottom.
- **Overview** – opens on the selected day: cards for the day's focus (its first open tasks), available time, tasks due and how much of the week is planned, then the day's schedule (or a 7-day glance with the Day/Week switch), Quick Stats, Top Priorities (the day's to-do list) and Notes. Below that is the week view: the headline number is the hours still available. It also shows KPIs (total, fixed, discretionary, allocated, unallocated, over-allocated) and a breakdown bar of the 168 hours plus a second bar for how discretionary time is split. A constraint check says exactly where you're over-allocated: fixed > 168, flexible > discretionary, overlapping blocks, or a day with more than 24 h. It also has computed insights and target progress.
- **Schedule** – a **Week** view (Monday–Sunday; an agenda list on phones) and a **Day** view (one wide column, like the Overview). Both size themselves to fit your screen, with a live “now” line, and the selected day’s free time, to-do list (the same tasks as `tasks.html`) and notes in a side panel.
- **Sleep stays out of the way** – by default the grid starts at your first waking block (usually breakfast) and ends at your last one, so a full week fits on one screen. Sleep is still recorded and counted: each day shows a ☾ chip with that night's hours (tap it to edit), and **Show sleep** brings back the full 24 hours.
- **Notes** – a note per day, saved as you type and synced with your task lists. Activities have a name, category, day(s), start and end time, and a fixed/flexible classification. By default an activity uses its category's type, but you can override it per activity. Blocks can cross midnight, and overlapping blocks are flagged.
- **Budget & Targets** – categories with an optional minimum, target and maximum. Hours = calendar blocks + *unscheduled hours*, so you can budget something like "Meals 14 h" without drawing every meal.
- **Scenarios** – copies of the base week (Exam Week, Tournament Week…) that you can change without touching the base week. A side-by-side table shows the differences, and you can type new hours straight into it.
- **What-If** – deterministic questions such as "add 5 h of study" or "set work to 10 h". It shows whether the change fits, and if it doesn't, which flexible categories would have to shrink (taking from the most slack above each minimum first).
- **History** – every week you plan is stored, and you can chart trends for study, sleep, athletics, social, discretionary time and more.
- Data lives in `localStorage` and can be exported and imported as JSON. **Cloud sync:** tap *Sign in to sync* (bottom right) to mirror it to Firebase/Firestore and keep every device in sync live. The Overview also shows this month's numbers pulled from the [Semester Budget](https://dannyjcl.github.io/semester-budget/) app. The original daily task list is still at `tasks.html`.

## Google Calendar on the schedule

The Schedule tab can show your Google Calendar events as read-only teal, hatched blocks (an agenda row on phones, a count badge in the day header for all-day events). Clicking one opens that day in Google Calendar. The planner never changes your calendar, and calendar events don't count toward the 168-hour budget. Times are shown in Central time (`America/Chicago`).

### Connect with the Apps Script bridge (recommended)

A small script in your own Google account (`apps-script/Code.gs`) returns a week of events as JSON. No Google popup, no tokens that expire, works in the iPhone home-screen app.

1. Go to [script.google.com](https://script.google.com) → **New project**. Delete what's in `Code.gs` and paste in [`apps-script/Code.gs`](apps-script/Code.gs).
2. Change `KEY` to your own long random text (letters and numbers, 20+ characters). Save.
3. Optional check: pick `testWeek` in the function menu → **Run** → allow access. The log should list this week's events.
4. **Deploy → New deployment** → gear icon → **Web app**. *Execute as:* **Me**. *Who has access:* **Anyone**. **Deploy**, authorize, and copy the **Web app URL** (ends in `/exec`).
5. Planner → **Schedule** → **Connect Google Calendar** → paste the URL and the key → **Connect**.

The URL and key are saved to your account through cloud sync (your owner-only Firestore doc, never the repo), so your other signed-in devices connect too. The last weeks fetched are cached on each device, so events still show offline. Anyone with *both* the URL and the key could read your calendar, so keep the key private. To change it: edit `KEY`, then **Deploy → Manage deployments → ✏️ → New version**, and update it in the planner's Google Calendar settings.

`CALENDARS` in the script picks what's sent: `'selected'` (every calendar ticked in your Google Calendar sidebar, the default), `'primary'`, or a list of calendar IDs.

### Sending planner blocks to Google (Phase 2)

Tick **Send to Google Calendar** when you add or edit an activity. Ticked blocks for **this week and next week** are kept on a separate **TimeBudget** calendar in your Google account (the script creates it, in orange). Blocks you don't tick, like sleep, stay in the planner only. Ticked blocks show a small blue dot.

- **Automatic:** a few seconds after you add, move, edit, untick or delete a block, the planner sends that week's full list and the script makes the TimeBudget calendar match: it creates new events, updates changed ones and removes ones that are gone. The toolbar shows *↑ Sent to Google*, or the reason it couldn't (it retries every minute).
- **The planner owns these events.** If you edit one in Google Calendar, the next sync puts it back. Your other calendars are never written to, and TimeBudget events are left out when the planner reads Google, so nothing shows up twice.
- **Scenarios never sync.** Only your real (base) weeks do.
- Past weeks stay on the calendar as they were last sent.

If you set up the script before Phase 2, paste the new `apps-script/Code.gs` over the old one (keep your `KEY`), then **Deploy → Manage deployments → ✏️ → Version: New version → Deploy**. The URL stays the same. The first send asks nothing new, because the script already has calendar access. `testPush` in the editor adds and removes a test block if you want to check it.

### Older option: OAuth popup

`js/gcal.js` can also connect through Google's sign-in popup if you put a Web client ID in `js/gcal-config.js` (Calendar API enabled, yourself as a test user, `https://dannyjcl.github.io` as an authorized JavaScript origin). The token lasts about an hour and lives only in that browser tab, and popups are unreliable in the iPhone home-screen app, which is why the bridge is the default. If both are set, the bridge is used.

## Run it

It's a static site with no build step and no dependencies. Open `index.html`, or serve the folder:

```sh
npm start          # or: python3 -m http.server
```

## Tests

```sh
npm test           # node --test, no dependencies
```

`tests/gcal.test.js` checks the Google Calendar conversion (UTC and offset times to Central, midnight-crossing and all-day events, DST, skipped declined events). The tests in `tests/engine.test.js` cover the reference example (114 h fixed → 54 h discretionary, fully allocated), over-allocation, fixed commitments over 168 h, decimals, midnight crossing, overlaps, reclassifying activities as fixed or flexible, edits and deletes, invalid data, targets, scenario isolation, what-if and history.

## Structure

| File | Role |
|---|---|
| `js/engine.js` | Pure calculation engine (integer minutes internally, so decimal hours don't drift). Runs in the browser and in Node. |
| `js/app.js` | UI: state, rendering, dialogs, events |
| `css/styles.css` | Dark glass theme (design tokens, type scale), sidebar and responsive layout |
| `index.html` | App shell |
| `js/cloud-sync.js` | Shared Firebase sync module (Google sign-in, live Firestore sync, cross-app reads) |
| `js/planner-sync.js` | Planner's sync config + weekly summary published for other apps |
| `js/gcal.js` | Read-only Google Calendar: connects through the Apps Script bridge (or the OAuth popup), fetches the week, caches it, turns events into schedule blocks in Central time |
| `apps-script/Code.gs` | The Apps Script bridge you deploy in your own Google account: reads your events, and keeps the TimeBudget calendar matching your ticked blocks |
| `js/gcal-config.js` | Google Calendar settings (OAuth client ID, calendar, time zone) |
