/**
 * TimeBudget ⇄ Google Calendar bridge (Phase 1: read only)
 *
 * Runs inside YOUR Google account at script.google.com and hands the planner
 * the events for one week as JSON. The planner never sees a Google password
 * or token; it only knows this script's web-app URL and the key below.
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
  pickCalendars().forEach(function (cal) {
    const calId = cal.getId();
    cal.getEvents(from, to).forEach(function (ev) {
      items.push(toItem(ev, calId, cal.getName(), tz));
    });
  });
  return out({ items: items, at: new Date().toISOString() });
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

// Run this from the editor (▶ Run → testWeek) to check it works before deploying.
function testWeek() {
  const now = Date.now();
  const res = doGet({ parameter: { key: KEY, from: String(now), to: String(now + 7 * 864e5) } });
  Logger.log(res.getContent());
}
