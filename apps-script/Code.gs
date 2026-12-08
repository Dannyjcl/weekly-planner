/**
 * TimeBudget ⇄ Google Calendar bridge
 *
 * Runs inside YOUR Google account at script.google.com. The planner never sees
 * a Google password or token; it only knows this script's web-app URL and the key.
 *
 *   Read  (GET):  hands the planner one week of your events as JSON.
 *   Write (POST): keeps a separate "TimeBudget" calendar in step with the planner
 *                 blocks you ticked "Send to Google Calendar". The planner sends
 *                 the full list for a week; this script creates, updates and
 *                 deletes events on that calendar to match. Your other calendars
 *                 are never written to.
 *
 * Setup (once):
 *   1. script.google.com → New project → paste this whole file over Code.gs.
 *   2. Change KEY below to your own long random text (letters and numbers only, 20+ characters).
 *   3. Deploy → New deployment → type "Web app".
 *        Execute as: Me    ·    Who has access: Anyone
 *   4. Authorize (Advanced → Go to project → Allow). Copy the Web app URL (ends in /exec).
 *   5. Planner → Schedule → "Connect Google Calendar" → paste the URL and the key.
 *
 * Changing this file later: Deploy → Manage deployments → ✏️ → Version: New version → Deploy.
 * The URL stays the same.
 */

// ⚠️ Change this. Anyone with the URL AND this key can read your calendar.
const KEY = 'CHANGE-ME-to-a-long-random-key';

// Which calendars to send:
//   'selected' → every calendar ticked in your Google Calendar sidebar (default)
//   'primary'  → only your main calendar
//   or a list of calendar IDs, e.g. ['primary', 'abc123@group.calendar.google.com']
const CALENDARS = 'selected';

// Name of the calendar planner blocks are written to (created on first use).
const PLANNER_CALENDAR = 'TimeBudget';

function doGet(e) {
  const p = (e && e.parameter) || {};
  if (KEY.indexOf('CHANGE-ME') === 0) return out({ error: 'setup', message: 'Set your own KEY in the script, then deploy a new version.' });
  if (p.key !== KEY) return out({ error: 'key', message: 'The key does not match the script.' });

  const from = new Date(Number(p.from));
  const to = new Date(Number(p.to));
  if (isNaN(from) || isNaN(to) || to <= from || to - from > 15 * 864e5) {
    return out({ error: 'range', message: 'Bad date range.' });
  }
  const tz = p.tz || Session.getScriptTimeZone();

  const items = [];
  const own = plannerCalendarId();                 // never send planner blocks back to the planner
  pickCalendars().filter(function (cal) { return cal.getId() !== own; }).forEach(function (cal) {
    const calId = cal.getId();
    cal.getEvents(from, to).forEach(function (ev) {
      items.push(toItem(ev, calId, cal.getName(), tz));
    });
  });
  return out({ items: items, at: new Date().toISOString() });
}

/**
 * Write: make the TimeBudget calendar match the planner for one week.
 * Body (sent as text/plain to avoid a CORS preflight):
 *   { key, action: 'push', week: 'YYYY-MM-DD', from, to,
 *     events: [{ key, title, start, end, desc }] }   // start/end in ms
 * Events are matched by a private tag (tb = "<week>|<activity id>"), so the
 * planner doesn't need to remember Google's event IDs.
 */
function doPost(e) {
  let req;
  try { req = JSON.parse(e.postData.contents); } catch (err) { return out({ error: 'bad', message: 'Bad request.' }); }
  if (KEY.indexOf('CHANGE-ME') === 0) return out({ error: 'setup', message: 'Set your own KEY in the script, then deploy a new version.' });
  if (!req || req.key !== KEY) return out({ error: 'key', message: 'The key does not match the script.' });
  if (req.action !== 'push' || !/^\d{4}-\d{2}-\d{2}$/.test(String(req.week))) return out({ error: 'bad', message: 'Bad request.' });
  const from = Number(req.from), to = Number(req.to);
  if (!(to > from) || to - from > 8 * 864e5) return out({ error: 'range', message: 'Bad date range.' });

  const want = {};
  (Array.isArray(req.events) ? req.events : []).slice(0, 400).forEach(function (ev) {
    if (!ev || typeof ev.key !== 'string' || ev.key.indexOf(req.week + '|') !== 0) return;
    const s = Number(ev.start), t = Number(ev.end);
    if (!(t > s) || t - s > 864e5) return;
    want[ev.key] = { title: String(ev.title || 'Planner block').slice(0, 200), start: s, end: t, desc: String(ev.desc || '').slice(0, 1000) };
  });

  const lock = LockService.getScriptLock();       // two devices syncing at once must not double-create
  lock.waitLock(25000);
  try {
    const cal = plannerCalendar();
    let created = 0, updated = 0, deleted = 0;
    const seen = {};
    // Look a week either side too, so an event dragged elsewhere in Google is still found.
    cal.getEvents(new Date(from - 7 * 864e5), new Date(to + 7 * 864e5)).forEach(function (ev) {
      const k = ev.getTag('tb');
      if (!k || k.indexOf(req.week + '|') !== 0) return;      // another week's block, or one you made by hand
      const w = want[k];
      if (!w || seen[k]) { ev.deleteEvent(); deleted++; return; }
      seen[k] = true;
      let changed = false;
      if (ev.getTitle() !== w.title) { ev.setTitle(w.title); changed = true; }
      if (ev.getStartTime().getTime() !== w.start || ev.getEndTime().getTime() !== w.end) { ev.setTime(new Date(w.start), new Date(w.end)); changed = true; }
      if (ev.getDescription() !== w.desc) { ev.setDescription(w.desc); changed = true; }
      if (changed) updated++;
    });
    Object.keys(want).forEach(function (k) {
      if (seen[k]) return;
      const w = want[k];
      cal.createEvent(w.title, new Date(w.start), new Date(w.end), { description: w.desc }).setTag('tb', k);
      created++;
    });
    return out({ ok: true, created: created, updated: updated, deleted: deleted });
  } finally {
    lock.releaseLock();
  }
}

function plannerCalendar() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty('plannerCalendarId');
  let cal = id && CalendarApp.getCalendarById(id);
  if (!cal) {
    cal = CalendarApp.getOwnedCalendarsByName(PLANNER_CALENDAR)[0] ||
          CalendarApp.createCalendar(PLANNER_CALENDAR, { color: CalendarApp.Color.ORANGE, summary: 'Blocks sent from the TimeBudget planner. Edit them in the planner; changes made here are replaced on the next sync.' });
    props.setProperty('plannerCalendarId', cal.getId());
  }
  return cal;
}

function plannerCalendarId() {
  const id = PropertiesService.getScriptProperties().getProperty('plannerCalendarId');
  if (id) return id;
  const found = CalendarApp.getOwnedCalendarsByName(PLANNER_CALENDAR)[0];
  return found ? found.getId() : '';
}

function pickCalendars() {
  if (CALENDARS === 'primary') return [CalendarApp.getDefaultCalendar()];
  if (CALENDARS === 'selected') {
    return CalendarApp.getAllCalendars().filter(function (c) { return c.isSelected() && !c.isHidden(); });
  }
  return CALENDARS.map(function (id) {
    return id === 'primary' ? CalendarApp.getDefaultCalendar() : CalendarApp.getCalendarById(id);
  }).filter(Boolean);
}

// Same shape as the Google Calendar API, so the planner handles both the same way.
function toItem(ev, calId, calName, tz) {
  const day = function (d) { return Utilities.formatDate(d, tz, 'yyyy-MM-dd'); };
  const startDay = day(ev.isAllDayEvent() ? ev.getAllDayStartDate() : ev.getStartTime());
  const item = {
    id: calId + '/' + ev.getId() + '/' + ev.getStartTime().getTime(),
    status: 'confirmed',
    summary: ev.getTitle(),
    location: ev.getLocation(),
    calendar: calName,
    htmlLink: 'https://www.google.com/calendar/r/day/' + startDay.replace(/-/g, '/'),
  };
  if (ev.isAllDayEvent()) {
    item.start = { date: startDay };
    let endDay = day(ev.getAllDayEndDate());                  // exclusive, like the API
    if (endDay <= startDay) endDay = day(new Date(ev.getAllDayStartDate().getTime() + 36 * 3600e3));
    item.end = { date: endDay };
  } else {
    item.start = { dateTime: ev.getStartTime().toISOString() };
    item.end = { dateTime: ev.getEndTime().toISOString() };
  }
  const mine = ev.getMyStatus();
  if (mine === CalendarApp.GuestStatus.NO) item.attendees = [{ self: true, responseStatus: 'declined' }];
  return item;
}

function out(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

// Run these from the editor (▶ Run) to check things before deploying.
function testPush() {                              // creates, then removes, one test block
  const week = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), 'yyyy-MM-dd');
  const start = Date.now() + 3600e3;
  const send = function (events) {
    return doPost({ postData: { contents: JSON.stringify({ key: KEY, action: 'push', week: week, from: start - 864e5, to: start + 864e5, events: events }) } }).getContent();
  };
  Logger.log(send([{ key: week + '|test', title: 'TimeBudget test block', start: start, end: start + 1800e3, desc: 'test' }]));
  Logger.log(send([]));
}

function testWeek() {
  const now = Date.now();
  const res = doGet({ parameter: { key: KEY, from: String(now), to: String(now + 7 * 864e5) } });
  Logger.log(res.getContent());
}
