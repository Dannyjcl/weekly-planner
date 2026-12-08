'use strict';

// Google Calendar → schedule conversion (pure part of js/gcal.js; no network).
const test = require('node:test');
const assert = require('node:assert/strict');
const G = require('../js/gcal.js');

const TZ = 'America/Chicago';
const WEEK = '2026-11-16';                 // Monday Nov 16 2026 (Central = UTC-6)

const timed = (id, start, end, extra) => Object.assign({ id, summary: id, start: { dateTime: start }, end: { dateTime: end } }, extra || {});

test('uses the read-only events scope', () => {
    assert.equal(G.SCOPE, 'https://www.googleapis.com/auth/calendar.events.readonly');
});

test('Chicago midnight is 06:00 UTC in winter and 05:00 UTC in summer', () => {
    assert.equal(new Date(G.zonedMidnight(2026, 11, 19, TZ)).toISOString(), '2026-11-19T06:00:00.000Z');
    assert.equal(new Date(G.zonedMidnight(2026, 7, 1, TZ)).toISOString(), '2026-07-01T05:00:00.000Z');
});

test('a UTC event lands on the right Central day and time', () => {
    // 15:00Z Thursday = 09:00 Central Thursday
    const w = G.toWeek([timed('Interview', '2026-11-19T15:00:00Z', '2026-11-19T16:30:00Z')], WEEK, TZ);
    assert.equal(w.timed.length, 1);
    const p = w.timed[0];
    assert.equal(p.day, 3);
    assert.equal(p.start, 9 * 60);
    assert.equal(p.end, 10 * 60 + 30);
    assert.equal(p.label, '09:00–10:30');
    assert.equal(p.minutes, 90);
    assert.equal(p.cont, false);
});

test('an event late on Monday evening in Central is not pushed to Tuesday', () => {
    // 03:30Z Tuesday = 21:30 Central Monday
    const w = G.toWeek([timed('Study', '2026-11-17T03:30:00Z', '2026-11-17T04:30:00Z')], WEEK, TZ);
    assert.equal(w.timed[0].day, 0);
    assert.equal(w.timed[0].start, 21 * 60 + 30);
});

test('offset datetimes from Google are honoured', () => {
    const w = G.toWeek([timed('Practice', '2026-11-18T15:00:00-06:00', '2026-11-18T17:00:00-06:00')], WEEK, TZ);
    assert.deepEqual([w.timed[0].day, w.timed[0].start, w.timed[0].end], [2, 15 * 60, 17 * 60]);
});

test('events crossing midnight are split into two pieces', () => {
    const w = G.toWeek([timed('Bus trip', '2026-11-20T22:00:00-06:00', '2026-11-21T02:00:00-06:00')], WEEK, TZ);
    assert.equal(w.timed.length, 2);
    assert.deepEqual(w.timed.map(p => [p.day, p.start, p.end, p.cont]), [[4, 22 * 60, 1440, false], [5, 0, 120, true]]);
});

test('events outside the week are dropped, partial overlaps are clipped', () => {
    const w = G.toWeek([
        timed('Last week', '2026-11-15T10:00:00-06:00', '2026-11-15T11:00:00-06:00'),
        timed('Into Monday', '2026-11-15T23:00:00-06:00', '2026-11-16T01:00:00-06:00'),
        timed('Next week', '2026-11-23T10:00:00-06:00', '2026-11-23T11:00:00-06:00'),
    ], WEEK, TZ);
    assert.equal(w.timed.length, 1);
    assert.deepEqual([w.timed[0].day, w.timed[0].start, w.timed[0].end, w.timed[0].cont], [0, 0, 60, true]);
});

test('all-day events go to each day they cover (end date exclusive)', () => {
    const w = G.toWeek([{ id: 'trip', summary: 'Away game', start: { date: '2026-11-20' }, end: { date: '2026-11-22' } }], WEEK, TZ);
    assert.equal(w.timed.length, 0);
    assert.deepEqual(w.allDay.map(d => d.length), [0, 0, 0, 0, 1, 1, 0]);
});

test('cancelled and declined events are skipped; missing titles get a placeholder', () => {
    const w = G.toWeek([
        timed('gone', '2026-11-19T15:00:00Z', '2026-11-19T16:00:00Z', { status: 'cancelled' }),
        timed('nope', '2026-11-19T15:00:00Z', '2026-11-19T16:00:00Z', { attendees: [{ self: true, responseStatus: 'declined' }] }),
        { id: 'x', start: { dateTime: '2026-11-19T17:00:00Z' }, end: { dateTime: '2026-11-19T18:00:00Z' } },
    ], WEEK, TZ);
    assert.equal(w.timed.length, 1);
    assert.equal(w.timed[0].title, '(No title)');
});

test('only Google Calendar links are kept', () => {
    const w = G.toWeek([
        timed('a', '2026-11-19T15:00:00Z', '2026-11-19T16:00:00Z', { htmlLink: 'https://www.google.com/calendar/event?eid=abc' }),
        timed('b', '2026-11-19T17:00:00Z', '2026-11-19T18:00:00Z', { htmlLink: 'javascript:alert(1)' }),
    ], WEEK, TZ);
    assert.equal(w.timed[0].link, 'https://www.google.com/calendar/event?eid=abc');
    assert.equal(w.timed[1].link, '');
});

test('fall-back DST day: wall-clock times stay right', () => {
    // Nov 1 2026 is the DST change; week of Oct 26. 3 PM CST = 21:00Z
    const w = G.toWeek([timed('Game', '2026-11-01T21:00:00Z', '2026-11-01T23:00:00Z')], '2026-10-26', TZ);
    assert.deepEqual([w.timed[0].day, w.timed[0].start, w.timed[0].end], [6, 15 * 60, 17 * 60]);
});

test('recognises Apps Script web-app URLs only', () => {
    assert.equal(G.bridgeUrlOk('https://script.google.com/macros/s/AKfycbx1234567890abcdefghijKLMNOP/exec'), true);
    assert.equal(G.bridgeUrlOk('https://script.google.com/a/macros/millsaps.edu/s/AKfycbx1234567890abcdefghij/exec'), true);
    assert.equal(G.bridgeUrlOk('  https://script.google.com/macros/s/AKfycbx1234567890abcdefghijKLMNOP/exec  '), true);
    assert.equal(G.bridgeUrlOk('https://script.google.com/macros/s/AKfycbx1234567890abcdefghijKLMNOP/dev'), false);
    assert.equal(G.bridgeUrlOk('http://script.google.com/macros/s/AKfycbx1234567890abcdefghijKLMNOP/exec'), false);
    assert.equal(G.bridgeUrlOk('https://evil.example/macros/s/AKfycbx1234567890abcdefghijKLMNOP/exec'), false);
    assert.equal(G.bridgeUrlOk(''), false);
});

test('bridge items (same shape as the API, with a day-view link) convert like API events', () => {
    const items = [
        { id: 'cal/a/1', status: 'confirmed', summary: 'Econometrics', htmlLink: 'https://www.google.com/calendar/r/day/2026/11/17',
          start: { dateTime: '2026-11-17T16:00:00.000Z' }, end: { dateTime: '2026-11-17T17:15:00.000Z' } },
        { id: 'cal/b/2', status: 'confirmed', summary: 'Finals week', start: { date: '2026-11-18' }, end: { date: '2026-11-20' } },
        { id: 'cal/c/3', status: 'confirmed', summary: 'Declined', start: { dateTime: '2026-11-17T18:00:00Z' }, end: { dateTime: '2026-11-17T19:00:00Z' },
          attendees: [{ self: true, responseStatus: 'declined' }] },
    ];
    const w = G.toWeek(items, WEEK, TZ);
    assert.equal(w.timed.length, 1);
    assert.equal(w.timed[0].day, 1);
    assert.equal(w.timed[0].start, 10 * 60);
    assert.equal(w.timed[0].link, 'https://www.google.com/calendar/r/day/2026/11/17');
    assert.deepEqual(w.allDay.map(d => d.length), [0, 0, 1, 1, 0, 0, 0]);
});

/* ── Phase 2: planner blocks → Google events ── */

const act = (id, day, start, end, extra) => Object.assign({ id, name: id, categoryId: 'study', day, start, end, classification: 'inherit' }, extra || {});
const CATS = [{ id: 'study', name: 'Study' }];

test('only blocks ticked "Send to Google Calendar" become events', () => {
    const plan = { activities: [act('a', 0, 9 * 60, 10 * 60, { google: true }), act('sleep', 0, 23 * 60, 7 * 60)], adjust: {} };
    const ev = G.planEvents(plan, WEEK, TZ, CATS);
    assert.equal(ev.length, 1);
    assert.equal(ev[0].key, WEEK + '|a');
    assert.equal(ev[0].title, 'a');
    assert.match(ev[0].desc, /^Study · /);
});

test('block times convert to exact Central wall-clock times', () => {
    // Tuesday Nov 17 2026 14:00–15:30 Central = 20:00–21:30 UTC
    const ev = G.planEvents({ activities: [act('a', 1, 14 * 60, 15 * 60 + 30, { google: true })] }, WEEK, TZ, CATS)[0];
    assert.equal(new Date(ev.start).toISOString(), '2026-11-17T20:00:00.000Z');
    assert.equal(new Date(ev.end).toISOString(), '2026-11-17T21:30:00.000Z');
});

test('a block crossing midnight ends on the next day (and Sunday rolls into Monday)', () => {
    const ev = G.planEvents({ activities: [act('late', 6, 22 * 60, 1 * 60, { google: true })] }, WEEK, TZ, CATS)[0];
    assert.equal(new Date(ev.start).toISOString(), '2026-11-23T04:00:00.000Z');   // Sun 22:00 CST
    assert.equal(new Date(ev.end).toISOString(), '2026-11-23T07:00:00.000Z');     // Mon 01:00 CST
});

test('times stay right on DST change days', () => {
    // Sunday Mar 8 2026 is the spring-forward day; week starts Mon Mar 2. 09:00 CDT = 14:00 UTC
    const ev = G.planEvents({ activities: [act('a', 6, 9 * 60, 10 * 60, { google: true })] }, '2026-03-02', TZ, CATS)[0];
    assert.equal(new Date(ev.start).toISOString(), '2026-03-08T14:00:00.000Z');
    // Sunday Nov 1 2026 fall-back; week starts Mon Oct 26. 09:00 CST = 15:00 UTC
    const ev2 = G.planEvents({ activities: [act('b', 6, 9 * 60, 10 * 60, { google: true })] }, '2026-10-26', TZ, CATS)[0];
    assert.equal(new Date(ev2.start).toISOString(), '2026-11-01T15:00:00.000Z');
});

test('an empty or missing plan sends an empty list (so the script clears that week)', () => {
    assert.deepEqual(G.planEvents(null, WEEK, TZ, CATS), []);
    assert.deepEqual(G.planEvents({ activities: [] }, WEEK, TZ, CATS), []);
});
