/*
 * Google Calendar → Schedule tab (read-only).
 *
 * Shows events from your Google Calendar as read-only blocks on the planner's
 * schedule, so anything added to Google Calendar (by you or by an assistant)
 * also appears here. The planner never writes to Google Calendar.
 *
 * Two ways to connect; the bridge wins when both are set:
 *
 * 1. Apps Script bridge (default, works on phones)
 *   - apps-script/Code.gs runs in your own Google account and returns a week of
 *     events as JSON. The planner stores its web-app URL + key under
 *     'gcal:bridge', which cloud-sync mirrors to your owner-only Firestore doc,
 *     so you connect once and every signed-in device has it.
 *   - No Google popup and no tokens that expire. The last weeks fetched are
 *     cached on the device ('gcal:cache') so they still show offline.
 *
 * 2. OAuth popup (older option, needs a client ID in js/gcal-config.js)
 *   - Google Identity Services (GIS) asks you, in a Google popup, to let this
 *     site *view* your calendar events (scope: calendar.events.readonly).
 *   - Google returns a short-lived access token (about 1 hour). It is kept only
 *     in this browser tab (sessionStorage), never in Firestore, localStorage
 *     sync or the code. When it expires, one tap on "Load Google Calendar"
 *     gets a new one (no consent screen after the first time).
 *   - "Disconnect" revokes the token with Google and forgets this device.
 *
 * Pure helpers (time-zone maths, turning API events into per-day pieces) are
 * exported for Node tests; the browser part only runs when `window` exists.
 */
(function (root, factory) {
    const api = factory(typeof window !== 'undefined' ? window : null);
    if (typeof module === 'object' && module.exports) module.exports = api;
    else root.GCal = api;
})(typeof self !== 'undefined' ? self : this, function (win) {
    'use strict';

    const DAY_MIN = 24 * 60;
    const SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
    const API = 'https://www.googleapis.com/calendar/v3/calendars/';
    const GIS_SRC = 'https://accounts.google.com/gsi/client';
    const CONNECTED_KEY = 'gcal:connected';   // localStorage, this device only (not a cloud-synced key)
    const TOKEN_KEY = 'gcal:token';           // sessionStorage, this tab only
    const STALE_MS = 5 * 60 * 1000;           // re-fetch a week after 5 minutes
    const BRIDGE_KEY = 'gcal:bridge';         // localStorage, synced by cloud-sync: { url, key }
    const CACHE_KEY = 'gcal:cache';           // localStorage, this device only: { weekKey: { items, at } }
    const CACHE_WEEKS = 8;
    const PUSHED_KEY = 'gcal:pushed';         // localStorage, this device only: { weekKey: hash of what was last sent }
    const PUSH_DELAY = 2500;                  // wait for edits to settle before sending

    /* ── Pure helpers ──────────────────────────────────────── */

    const fmtCache = {};
    function partsIn(ms, tz) {
        const f = fmtCache[tz] || (fmtCache[tz] = new Intl.DateTimeFormat('en-US', {
            timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
        }));
        const p = {};
        f.formatToParts(new Date(ms)).forEach(x => { p[x.type] = x.value; });
        return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour % 24, mi: +p.minute };
    }

    /** UTC ms of 00:00 on the calendar date y-m-d in time zone tz (DST-safe). */
    function zonedMidnight(y, m, d, tz) {
        const guess = Date.UTC(y, m - 1, d);
        const offsetAt = t => {
            const p = partsIn(t, tz);
            return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - t;
        };
        const first = guess - offsetAt(guess);
        return guess - offsetAt(first);
    }

    /** UTC ms of wall-clock time `min` minutes after midnight on y-m-d in tz (DST-safe). */
    function zonedTime(y, m, d, min, tz) {
        const guess = Date.UTC(y, m - 1, d, 0, min);
        const offsetAt = t => {
            const p = partsIn(t, tz);
            return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - t;
        };
        const first = guess - offsetAt(guess);
        return guess - offsetAt(first);
    }

    /** 'YYYY-MM-DD' + n days. */
    function addDays(ymd, n) {
        const [y, m, d] = ymd.split('-').map(Number);
        const t = new Date(Date.UTC(y, m - 1, d + n));
        return t.getUTCFullYear() + '-' + String(t.getUTCMonth() + 1).padStart(2, '0') + '-' + String(t.getUTCDate()).padStart(2, '0');
    }

    /** Midnights (UTC ms) for the 7 days of the week starting Monday weekKey, plus the next Monday. */
    function weekBounds(weekKey, tz) {
        return [0, 1, 2, 3, 4, 5, 6, 7].map(i => {
            const [y, m, d] = addDays(weekKey, i).split('-').map(Number);
            return zonedMidnight(y, m, d, tz);
        });
    }

    function clock(min) {
        return String(Math.floor(min / 60) % 24).padStart(2, '0') + ':' + String(min % 60).padStart(2, '0');
    }

    function safeLink(url) {
        return typeof url === 'string' && /^https:\/\/(www\.)?google\.com\/calendar\//.test(url) ? url : '';
    }

    /**
     * Turn Calendar API events into what the schedule draws.
     *   timed:  [{ id, title, day, start, end, cont, label, minutes, link, location }]
     *           start/end are wall-clock minutes in tz on that day (end ≤ 1440);
     *           events crossing midnight are split, later parts have cont: true.
     *   allDay: 7 arrays of { id, title, link }
     * Cancelled events and events you declined are skipped.
     */
    function toWeek(items, weekKey, tz) {
        const bounds = weekBounds(weekKey, tz);
        const timed = [];
        const allDay = [[], [], [], [], [], [], []];
        const dates = [0, 1, 2, 3, 4, 5, 6].map(i => addDays(weekKey, i));
        (items || []).forEach(ev => {
            if (!ev || ev.status === 'cancelled' || !ev.start || !ev.end) return;
            const me = (ev.attendees || []).find(a => a && a.self);
            if (me && me.responseStatus === 'declined') return;
            const title = (ev.summary && String(ev.summary).trim()) || '(No title)';
            const link = safeLink(ev.htmlLink);
            const id = String(ev.id || title);
            if (ev.start.date) {
                const from = ev.start.date;
                const to = ev.end.date || addDays(from, 1);    // end date is exclusive
                dates.forEach((ds, i) => { if (ds >= from && ds < to) allDay[i].push({ id, title, link }); });
                return;
            }
            const s = Date.parse(ev.start.dateTime);
            const e = Date.parse(ev.end.dateTime);
            if (!Number.isFinite(s) || !Number.isFinite(e) || e <= s) return;
            const sp = partsIn(s, tz);
            const ep = partsIn(e, tz);
            const label = clock(sp.h * 60 + sp.mi) + '–' + clock(ep.h * 60 + ep.mi);
            const minutes = Math.round((e - s) / 60000);
            for (let i = 0; i < 7; i++) {
                const d0 = bounds[i];
                const d1 = bounds[i + 1];
                if (e <= d0 || s >= d1) continue;
                const a = Math.max(s, d0);
                const pa = partsIn(a, tz);
                const start = a === d0 ? 0 : pa.h * 60 + pa.mi;
                let end;
                if (e >= d1) end = DAY_MIN;
                else { const pb = partsIn(e, tz); end = pb.h * 60 + pb.mi; }
                if (end <= start) end = Math.min(DAY_MIN, start + 1);
                timed.push({ id, title, day: i, start, end, cont: s < d0, label, minutes, link, location: ev.location ? String(ev.location) : '' });
            }
        });
        return { timed, allDay };
    }

    /**
     * Phase 2: the Google events one week's plan should have on the TimeBudget calendar.
     * Only blocks ticked "Send to Google Calendar" (activity.google === true).
     * key = "<weekKey>|<activity id>" is how the script recognises its own events.
     * A block that ends at or before its start crosses midnight into the next day.
     */
    function planEvents(plan, weekKey, tz, categories) {
        const names = {};
        (categories || []).forEach(c => { names[c.id] = c.name; });
        return ((plan && plan.activities) || []).filter(a => a && a.google === true).map(a => {
            const [y, m, d] = addDays(weekKey, a.day).split('-').map(Number);
            const [y2, m2, d2] = addDays(weekKey, a.end <= a.start ? a.day + 1 : a.day).split('-').map(Number);
            const cat = names[a.categoryId];
            return {
                key: weekKey + '|' + a.id,
                title: a.name,
                start: zonedTime(y, m, d, a.start, tz),
                end: zonedTime(y2, m2, d2, a.end, tz),
                desc: (cat ? cat + ' · ' : '') + 'Sent from TimeBudget. Edit it in the planner; changes made here are replaced on the next sync.',
            };
        }).sort((p, q) => p.start - q.start || (p.key < q.key ? -1 : 1));
    }

    /** Is this an Apps Script web-app URL (…/macros/s/<id>/exec)? */
    function bridgeUrlOk(url) {
        return /^https:\/\/script\.google\.com\/(a\/macros\/[\w.-]+|macros)\/s\/[\w-]{20,}\/exec$/.test(String(url || '').trim());
    }

    const pure = { SCOPE, BRIDGE_KEY, zonedMidnight, zonedTime, weekBounds, addDays, toWeek, partsIn, bridgeUrlOk, planEvents };
    if (!win) return pure;

    /* ── Browser part ──────────────────────────────────────── */

    const cfg = Object.assign({ clientId: '', calendarId: 'primary', timeZone: 'America/Chicago' }, win.GCAL_CONFIG || {});
    const configured = /\.apps\.googleusercontent\.com$/.test(String(cfg.clientId || '').trim());
    const listeners = new Set();
    const weeks = {};                 // weekKey -> { data, at, loading, error }
    let tokenClient = null;
    let gisPromise = null;
    let error = '';                   // last connection-level error
    let busy = false;                 // waiting for the Google popup

    const lsGet = k => { try { return win.localStorage.getItem(k); } catch (e) { return null; } };
    const lsSet = (k, v) => { try { if (v === null) win.localStorage.removeItem(k); else win.localStorage.setItem(k, v); } catch (e) { /* ignore */ } };

    // Read fresh each time: another device may have connected or disconnected (cloud-sync).
    function getBridge() {
        try {
            const b = JSON.parse(lsGet(BRIDGE_KEY));
            if (b && bridgeUrlOk(b.url) && typeof b.key === 'string' && b.key) return b;
        } catch (e) { /* ignore */ }
        return null;
    }
    let lastBridge = '';
    function bridgeChanged() {           // drop fetched weeks when the bridge was swapped elsewhere
        const now = lsGet(BRIDGE_KEY) || '';
        if (now !== lastBridge) { lastBridge = now; Object.keys(weeks).forEach(k => delete weeks[k]); }
    }
    function readCache() { try { return JSON.parse(lsGet(CACHE_KEY)) || {}; } catch (e) { return {}; } }
    function writeCache(weekKey, items) {
        const c = readCache();
        c[weekKey] = { items, at: Date.now() };
        Object.keys(c).sort((a, b) => c[b].at - c[a].at).slice(CACHE_WEEKS).forEach(k => delete c[k]);
        lsSet(CACHE_KEY, JSON.stringify(c));
    }
    function saveSynced() { if (win.CloudSync && win.CloudSync.save) { try { win.CloudSync.save(); } catch (e) { /* ignore */ } } }

    /** Save the Apps Script URL + key (synced to your other devices). Returns '' or an error message. */
    async function setBridge(url, key) {
        url = String(url || '').trim(); key = String(key || '').trim();
        if (!bridgeUrlOk(url)) return 'That isn’t an Apps Script web-app URL. It should start with https://script.google.com/ and end in /exec.';
        if (!key) return 'Paste the key you set in the script.';
        // Try it before saving, so a typo shows up here and not as an empty calendar.
        let body;
        try {
            const res = await win.fetch(url + '?' + new URLSearchParams({ key, from: String(Date.now()), to: String(Date.now() + 864e5), tz: cfg.timeZone }));
            body = await res.json();
        } catch (e) {
            return 'Couldn’t reach the script. Check the deployment is set to “Who has access: Anyone”, then try again.';
        }
        if (body && body.error) return body.message || 'The script returned an error.';
        if (!body || !Array.isArray(body.items)) return 'The script answered, but not with calendar events. Is it the TimeBudget script?';
        lsSet(BRIDGE_KEY, JSON.stringify({ url, key }));
        bridgeChanged();
        error = '';
        saveSynced();
        emit();
        return '';
    }

    function clearBridge() {
        lsSet(BRIDGE_KEY, null);
        lsSet(CACHE_KEY, null);
        lsSet(PUSHED_KEY, null);
        pushAgain = null; clearTimeout(pushTimer); push.state = 'idle';
        bridgeChanged();
        saveSynced();
        emit();
    }

    async function fetchWeekBridge(weekKey, b) {
        const w = weeks[weekKey] || (weeks[weekKey] = {});
        w.loading = true; w.error = ''; w.offline = false;
        const bounds = weekBounds(weekKey, cfg.timeZone);
        try {
            const res = await win.fetch(b.url + '?' + new URLSearchParams({ key: b.key, from: String(bounds[0]), to: String(bounds[7]), tz: cfg.timeZone }));
            const body = await res.json();
            if (body && body.error) throw Object.assign(new Error(body.message || 'The calendar script returned an error.'), { fatal: true });
            if (!body || !Array.isArray(body.items)) throw new Error('Unexpected answer from the calendar script.');
            w.data = toWeek(body.items, weekKey, cfg.timeZone);
            writeCache(weekKey, body.items);
        } catch (e) {
            const cached = !e.fatal && readCache()[weekKey];
            if (cached) { w.data = toWeek(cached.items, weekKey, cfg.timeZone); w.offline = cached.at; }
            else w.error = e && e.message && e.fatal ? e.message : 'Couldn’t reach Google Calendar. Check your connection.';
        }
        w.at = Date.now();
        w.loading = false;
        emit();
    }

    function getToken() {
        try {
            const t = JSON.parse(win.sessionStorage.getItem(TOKEN_KEY));
            if (t && t.token && t.exp > Date.now() + 30000) return t.token;
        } catch (e) { /* ignore */ }
        return null;
    }
    function setToken(token, seconds) {
        try {
            if (!token) win.sessionStorage.removeItem(TOKEN_KEY);
            else win.sessionStorage.setItem(TOKEN_KEY, JSON.stringify({ token, exp: Date.now() + (Number(seconds) || 3600) * 1000 }));
        } catch (e) { /* ignore */ }
    }

    function emit() { listeners.forEach(fn => { try { fn(); } catch (e) { console.error(e); } }); }

    function loadGis() {
        if (win.google && win.google.accounts && win.google.accounts.oauth2) return Promise.resolve();
        if (gisPromise) return gisPromise;
        gisPromise = new Promise((resolve, reject) => {
            const s = win.document.createElement('script');
            s.src = GIS_SRC; s.async = true; s.defer = true;
            s.onload = () => resolve();
            s.onerror = () => { gisPromise = null; reject(new Error('Could not load Google sign-in.')); };
            win.document.head.appendChild(s);
        });
        return gisPromise;
    }

    function ensureClient() {
        if (tokenClient) return tokenClient;
        tokenClient = win.google.accounts.oauth2.initTokenClient({
            client_id: cfg.clientId.trim(),
            scope: SCOPE,
            callback: resp => {
                busy = false;
                if (!resp || resp.error || !resp.access_token) {
                    error = resp && resp.error === 'access_denied' ? 'Calendar access was not allowed.' : 'Google sign-in did not finish.';
                    emit();
                    return;
                }
                if (win.google.accounts.oauth2.hasGrantedAllScopes && !win.google.accounts.oauth2.hasGrantedAllScopes(resp, SCOPE)) {
                    error = 'Tick the box to let the planner see your calendar events, then try again.';
                    emit();
                    return;
                }
                error = '';
                setToken(resp.access_token, resp.expires_in);
                lsSet(CONNECTED_KEY, '1');
                Object.keys(weeks).forEach(k => delete weeks[k]);
                emit();
            },
            error_callback: err => {
                busy = false;
                error = err && err.type === 'popup_failed_to_open' ? 'Your browser blocked the Google popup. Allow popups for this site and try again.' : '';
                emit();
            },
        });
        return tokenClient;
    }

    /** Must run from a tap/click (Google opens a popup). */
    function connect() {
        if (!configured) return;
        const go = () => {
            busy = true; error = ''; emit();
            ensureClient().requestAccessToken({ prompt: lsGet(CONNECTED_KEY) ? '' : 'consent' });
        };
        if (win.google && win.google.accounts && win.google.accounts.oauth2) go();
        else loadGis().then(go, e => { error = e.message; emit(); });
    }

    function disconnect() {
        const t = getToken();
        if (t && win.google && win.google.accounts && win.google.accounts.oauth2) {
            try { win.google.accounts.oauth2.revoke(t, () => {}); } catch (e) { /* ignore */ }
        }
        setToken(null);
        lsSet(CONNECTED_KEY, null);
        Object.keys(weeks).forEach(k => delete weeks[k]);
        error = '';
        emit();
    }

    async function fetchWeek(weekKey) {
        const token = getToken();
        if (!token) return;
        const w = weeks[weekKey] || (weeks[weekKey] = {});
        w.loading = true; w.error = '';
        const bounds = weekBounds(weekKey, cfg.timeZone);
        const items = [];
        try {
            let page = '';
            for (let n = 0; n < 5; n++) {
                const q = new URLSearchParams({
                    singleEvents: 'true', orderBy: 'startTime', maxResults: '250', timeZone: cfg.timeZone,
                    timeMin: new Date(bounds[0]).toISOString(), timeMax: new Date(bounds[7]).toISOString(),
                    fields: 'nextPageToken,items(id,status,summary,location,htmlLink,start,end,attendees(self,responseStatus))',
                });
                if (page) q.set('pageToken', page);
                const res = await win.fetch(API + encodeURIComponent(cfg.calendarId || 'primary') + '/events?' + q, {
                    headers: { Authorization: 'Bearer ' + token },
                });
                if (res.status === 401) {          // token expired or revoked: one tap reconnects
                    setToken(null);
                    delete weeks[weekKey];
                    emit();
                    return;
                }
                if (!res.ok) throw new Error(res.status === 403 ? 'Google refused the request (is the Calendar API enabled?)' : 'Google Calendar error ' + res.status);
                const body = await res.json();
                items.push(...(body.items || []));
                page = body.nextPageToken || '';
                if (!page) break;
            }
            w.data = toWeek(items, weekKey, cfg.timeZone);
            w.at = Date.now();
        } catch (e) {
            w.error = e && e.message ? e.message : 'Could not load Google Calendar.';
            w.at = Date.now();
        }
        w.loading = false;
        emit();
    }

    /* ── Phase 2: send ticked planner blocks to the TimeBudget calendar ── */

    const push = { state: 'idle', at: 0, message: '' };   // idle | sending | ok | error
    let pushTimer = null;
    let pushRunning = false;
    let pushAgain = null;

    function hashOf(events) {
        const str = JSON.stringify(events);
        let h = 5381;
        for (let i = 0; i < str.length; i++) h = ((h * 33) ^ str.charCodeAt(i)) >>> 0;
        return h.toString(36) + ':' + events.length;
    }
    function readPushed() { try { return JSON.parse(lsGet(PUSHED_KEY)) || {}; } catch (e) { return {}; } }

    /**
     * Queue a sync. `weeksToPlans` is { weekKey: plan|null } (base weeks only, never
     * scenarios). Only weeks whose ticked blocks changed since the last send go out.
     */
    function queuePush(weeksToPlans, categories, now) {
        if (!getBridge()) return;
        pushAgain = { weeksToPlans, categories, force: !!now };
        clearTimeout(pushTimer);
        pushTimer = setTimeout(runPush, now ? 0 : PUSH_DELAY);
    }

    async function runPush() {
        if (pushRunning || !pushAgain) return;
        const b = getBridge();
        if (!b) { pushAgain = null; return; }
        const job = pushAgain; pushAgain = null;
        const pushed = readPushed();
        const todo = Object.keys(job.weeksToPlans).map(wk => {
            const events = planEvents(job.weeksToPlans[wk], wk, cfg.timeZone, job.categories);
            return { wk, events, hash: hashOf(events) };
        }).filter(w => job.force || pushed[w.wk] !== w.hash);
        if (!todo.length) return;
        pushRunning = true;
        push.state = 'sending'; emit();
        try {
            for (const w of todo) {
                const bounds = weekBounds(w.wk, cfg.timeZone);
                let body;
                try {
                    const res = await win.fetch(b.url, {
                        method: 'POST',
                        headers: { 'Content-Type': 'text/plain;charset=utf-8' },      // "simple" request: no CORS preflight
                        body: JSON.stringify({ key: b.key, action: 'push', week: w.wk, from: bounds[0], to: bounds[7], events: w.events }),
                    });
                    const text = await res.text();
                    try { body = JSON.parse(text); } catch (e) {
                        throw Object.assign(new Error(/doPost/.test(text)
                            ? 'Update the Apps Script to the new version (Deploy → Manage deployments → ✏️ → New version).'
                            : 'Unexpected answer from the calendar script.'), { fatal: true });
                    }
                } catch (e) {
                    if (e.fatal) throw e;
                    throw new Error('Couldn’t reach Google to send your blocks. It will retry.');
                }
                if (!body || body.error) throw new Error((body && body.message) || 'The calendar script returned an error.');
                const p = readPushed();
                p[w.wk] = w.hash;
                Object.keys(p).sort().slice(0, -6).forEach(k => delete p[k]);
                lsSet(PUSHED_KEY, JSON.stringify(p));
            }
            push.state = 'ok'; push.at = Date.now(); push.message = '';
        } catch (e) {
            push.state = 'error'; push.message = e.message;
            if (!pushAgain) pushAgain = Object.assign({}, job, { force: false });   // retry the same weeks
            clearTimeout(pushTimer);
            pushTimer = setTimeout(runPush, 60000);
        }
        pushRunning = false;
        emit();
        if (pushAgain && push.state === 'ok') runPush();
    }

    /** Events for a week if we have them; starts a fetch when needed. */
    function forWeek(weekKey) {
        bridgeChanged();
        const b = getBridge();
        if (!b && (!configured || !getToken())) return null;
        let w = weeks[weekKey];
        if (!w && b) {                   // show the cached copy straight away while it refreshes
            const cached = readCache()[weekKey];
            if (cached) w = weeks[weekKey] = { data: toWeek(cached.items, weekKey, cfg.timeZone), at: 0 };
        }
        if (!w || (!w.loading && Date.now() - (w.at || 0) > STALE_MS)) {
            if (b) fetchWeekBridge(weekKey, b); else fetchWeek(weekKey);
            w = weeks[weekKey];
        }
        return w && w.data ? w.data : null;
    }

    function refresh(weekKey) {
        if (weeks[weekKey] && weeks[weekKey].loading) return;
        if (getBridge()) { weeks[weekKey] = Object.assign(weeks[weekKey] || {}, { at: 0 }); forWeek(weekKey); emit(); return; }
        delete weeks[weekKey];
        forWeek(weekKey);
        emit();
    }

    /**
     * What the toolbar should show:
     *   setup     nothing connected yet: offer "Connect Google Calendar" (Apps Script bridge)
     *   connect   never connected on this device
     *   reload    connected before, token expired: one tap to reload
     *   busy      waiting for Google
     *   loading   fetching this week
     *   ok        events loaded ({ count })
     *   error     last attempt failed ({ message })
     */
    function status(weekKey) {
        bridgeChanged();
        if (getBridge()) {
            const w = weeks[weekKey];
            if (w && w.error && !w.data) return { state: 'error', message: w.error, mode: 'bridge' };
            if (!w || !w.data) return { state: 'loading', mode: 'bridge' };
            return { state: w.loading ? 'loading' : 'ok', count: countOf(w.data), offline: w.offline || 0, mode: 'bridge', push: Object.assign({}, push) };
        }
        if (!configured) return { state: 'setup' };
        if (busy) return { state: 'busy' };
        if (!getToken()) return { state: lsGet(CONNECTED_KEY) ? 'reload' : 'connect', message: error };
        const w = weeks[weekKey];
        if (w && w.error) return { state: 'error', message: w.error };
        if (!w || !w.data) return { state: 'loading' };
        return { state: w.loading ? 'loading' : 'ok', count: countOf(w.data) };
    }
    function countOf(data) {
        return data.timed.filter(p => !p.cont).length + new Set([].concat(...data.allDay).map(a => a.id)).size;
    }

    // Preload Google's script so the first tap can open the popup straight away.
    if (configured) loadGis().catch(() => {});

    const api = Object.assign({}, pure, {
        timeZone: cfg.timeZone,
        connect, disconnect, refresh, forWeek, status, setBridge, clearBridge, queuePush,
        bridge: () => { const b = getBridge(); return b ? { url: b.url } : null; },   // never hands out the key
        onChange: fn => { listeners.add(fn); return () => listeners.delete(fn); },
    });
    // True when either connection is set up (shows the calendar key in the legend).
    Object.defineProperty(api, 'configured', { enumerable: true, get: () => configured || !!getBridge() });
    return api;
});
