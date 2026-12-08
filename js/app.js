/*
 * TimeBudget UI. All time math lives in engine.js (global `TB`); this file
 * only reads/writes state, renders views and wires events.
 */
(function () {
    'use strict';

    const STORE_KEY = 'timebudget:v1';
    const UI_KEY = 'timebudget:ui';
    // Schedule sizing: hour rows stretch to fill the screen, within these bounds.
    const HOUR_MIN_PX = 34;
    const HOUR_MAX_PX = 72;
    // With sleep hidden, the grid runs from the first waking block to the last one.
    // These are the fallbacks for a day (or week) with nothing scheduled.
    const DEFAULT_WAKE_HOUR = 7;
    const DEFAULT_BED_HOUR = 23;
    const MIN_AWAKE_HOURS = 10;    // never shrink the grid below this many hours
    let hourPx = 44;               // current row height, recomputed on every schedule render
    let calRange = { start: 0, end: 24 * 60 };
    let calDefaultScroll = 0;
    let calResetScroll = false;
    let calTop = null;             // page offset of the calendar from the last render
    const MONTH_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
    const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const PRESETS = ['Normal Week', 'Exam Week', 'Game Week', 'Tournament Week', 'Internship Week'];
    const AGG_SERIES = {
        discretionary: { name: 'Discretionary', color: '#7FB2FF' },
        allocated: { name: 'Allocated', color: '#c3c9d2' },
        athletics: { name: 'Athletics', color: '#ff7a45' },
    };

    const $ = sel => document.querySelector(sel);
    const H = TB.fmtHours;

    /* ── State ─────────────────────────────────────────────── */

    let state;
    const todayIdx = (new Date().getDay() + 6) % 7;
    const ui = {
        week: TB.weekKey(new Date()),
        plan: 'base',
        tab: 'overview',
        agendaDay: todayIdx,
        compareId: null,
        whatif: null,
        series: ['study', 'sleep', 'athletics', 'social', 'discretionary'],
        view: 'week',              // schedule view: 'week' (7 columns) or 'day' (one column)
        showSleep: false,          // false: the grid starts at the first waking block; sleep shows as a ☾ chip
        miniMonth: null,           // month shown in the sidebar calendar (null = follow the selected day)
    };

    function loadState() {
        let raw = null;
        try { raw = JSON.parse(localStorage.getItem(STORE_KEY)); } catch (e) { raw = null; }
        if (!raw) {
            // First run: seed the current week with the reference demo week.
            const categories = TB.defaultCategories();
            state = { version: 1, categories, weeks: { [ui.week]: TB.demoPlan() }, scenarios: [], meta: { demoNotice: true } };
            save();
            return;
        }
        state = TB.sanitizeState(raw);
        state.meta = { demoNotice: !!(raw.meta && raw.meta.demoNotice) };
        try {
            const u = JSON.parse(localStorage.getItem(UI_KEY)) || {};
            if (typeof u.tab === 'string') ui.tab = u.tab;
            if (Array.isArray(u.series)) ui.series = u.series.filter(s => typeof s === 'string');
            if (u.view === 'day' || u.view === 'week') ui.view = u.view;
            if (typeof u.showSleep === 'boolean') ui.showSleep = u.showSleep;
            else if (u.calRange === 'full') ui.showSleep = true;   // old "24 h" setting
        } catch (e) { /* ignore */ }
    }

    function save() {
        try {
            localStorage.setItem(STORE_KEY, JSON.stringify(state));
            localStorage.setItem(UI_KEY, JSON.stringify({ tab: ui.tab, series: ui.series, view: ui.view, showSleep: ui.showSleep }));
            if (window.CloudSync) window.CloudSync.save();
        } catch (e) {
            toast('Could not save — browser storage is unavailable or full.');
            return;
        }
        pushToGoogle();
    }

    /** Phase 2: send ticked blocks for this week and next (base weeks only, never scenarios). */
    function pushToGoogle(now) {
        if (!window.GCal || !window.GCal.queuePush) return;
        const thisWeek = TB.weekKey(new Date());
        const nextWeek = window.GCal.addDays(thisWeek, 7);
        window.GCal.queuePush({ [thisWeek]: state.weeks[thisWeek] || null, [nextWeek]: state.weeks[nextWeek] || null }, state.categories, now);
    }

    function commit() {
        save();
        render();
    }

    /* ── Accessors ─────────────────────────────────────────── */

    const cat = id => state.categories.find(c => c.id === id);
    const scenario = () => (ui.plan === 'base' ? null : state.scenarios.find(s => s.id === ui.plan) || null);
    const basePlan = () => state.weeks[ui.week] || null;
    const activePlan = () => (scenario() ? scenario().plan : basePlan());

    function editablePlan() {
        const s = scenario();
        if (s) return s.plan;
        if (!state.weeks[ui.week]) state.weeks[ui.week] = TB.emptyPlan();
        return state.weeks[ui.week];
    }

    const budget = plan => TB.computeBudget(plan || TB.emptyPlan(), state.categories);

    function findActivity(id) {
        const p = activePlan();
        return p ? p.activities.find(a => a.id === id) : null;
    }

    /** Latest stored non-empty week before `key`. */
    function previousWeekWithData(key) {
        return Object.keys(state.weeks).filter(k => k < key && budget(state.weeks[k]).used > 0).sort().pop() || null;
    }

    /* ── Formatting ────────────────────────────────────────── */

    function esc(s) {
        return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    }

    function signed(n) {
        const r = TB.round2(n);
        if (r === 0) return '±0';
        return (r > 0 ? '+' : '−') + H(Math.abs(r));
    }

    function deltaClass(n) {
        const r = TB.round2(n);
        return r > 0 ? 'delta-up' : r < 0 ? 'delta-down' : 'delta-zero';
    }

    function fmtDate(d) { return MON[d.getMonth()] + ' ' + d.getDate(); }

    function weekTitle(key) {
        const cur = TB.weekKey(new Date());
        if (key === cur) return 'This Week';
        if (key === TB.shiftWeek(cur, -1)) return 'Last Week';
        if (key === TB.shiftWeek(cur, 1)) return 'Next Week';
        return 'Week of ' + fmtDate(TB.parseWeekKey(key));
    }

    function weekRange(key) {
        const s = TB.parseWeekKey(key);
        const e = new Date(s);
        e.setDate(e.getDate() + 6);
        return (fmtDate(s) + ' – ' + fmtDate(e)).toUpperCase();
    }

    function dayDate(i) {
        const d = TB.parseWeekKey(ui.week);
        d.setDate(d.getDate() + i);
        return d;
    }

    /* ── Daily tasks (same storage as tasks.html: planner-YYYY-MM-DD → [{ text, done }]) ── */

    function taskKey(i) {
        const d = dayDate(i);
        return 'planner-' + d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function loadTasks(i) {
        try {
            const t = JSON.parse(localStorage.getItem(taskKey(i)));
            return Array.isArray(t) ? t : [];
        } catch (e) { return []; }
    }

    function saveTasks(i, tasks) {
        try {
            localStorage.setItem(taskKey(i), JSON.stringify(tasks));
            if (window.CloudSync) window.CloudSync.save();
        } catch (e) {
            toast('Could not save — browser storage is unavailable or full.');
        }
    }

    /* ── Daily notes (planner-note-YYYY-MM-DD → text; synced with the "planner-" prefix) ── */

    function ymd(d) {
        return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }

    function noteKey(i) { return 'planner-note-' + ymd(dayDate(i)); }

    function loadNote(i) {
        try { return localStorage.getItem(noteKey(i)) || ''; } catch (e) { return ''; }
    }

    function saveNote(i, text) {
        try {
            if (text.trim()) localStorage.setItem(noteKey(i), text);
            else localStorage.removeItem(noteKey(i));
            if (window.CloudSync) window.CloudSync.save();
        } catch (e) {
            toast('Could not save — browser storage is unavailable or full.');
        }
    }

    /* ── Sleep ─────────────────────────────────────────────── */

    function isSleep(a) {
        const c = cat(a.categoryId);
        return a.categoryId === 'sleep' || !!(c && /sleep/i.test(c.name));
    }

    /** Sleep that starts on each day (the night of day i), in minutes, plus the first such block. */
    function sleepByDay(plan) {
        const out = [0, 1, 2, 3, 4, 5, 6].map(() => ({ min: 0, first: null }));
        (plan ? plan.activities : []).forEach(a => {
            if (!isSleep(a)) return;
            out[a.day].min += TB.durationMin(a.start, a.end);
            if (!out[a.day].first || a.start > out[a.day].first.start) out[a.day].first = a;
        });
        return out;
    }

    /** "7:30 AM" / "11 PM" style clock for the redesigned schedule. */
    function fmt12(min, short) {
        const m = ((min % TB.DAY_MIN) + TB.DAY_MIN) % TB.DAY_MIN;
        const h = Math.floor(m / 60);
        const mm = m % 60;
        const h12 = h % 12 === 0 ? 12 : h % 12;
        const ap = h < 12 ? 'AM' : 'PM';
        if (short && mm === 0) return h12 + ' ' + ap;
        return h12 + ':' + String(mm).padStart(2, '0') + ' ' + ap;
    }

    function range12(start, end) {
        const s = fmt12(start), e = fmt12(end === TB.DAY_MIN ? 0 : end);
        // "8:00 – 9:15 AM" when both ends share AM/PM
        return s.slice(-2) === e.slice(-2) ? s.slice(0, -3) + ' – ' + e : s + ' – ' + e;
    }

    /** Compact clock for narrow week columns: "7a", "9:30a", "12p". */
    function clockShort(min, suffix) {
        const m = ((min % TB.DAY_MIN) + TB.DAY_MIN) % TB.DAY_MIN;
        const h = Math.floor(m / 60), mm = m % 60;
        return (h % 12 === 0 ? 12 : h % 12) + (mm ? ':' + String(mm).padStart(2, '0') : '') + (suffix ? (h < 12 ? 'a' : 'p') : '');
    }

    function rangeShort(start, end) {
        const e = end === TB.DAY_MIN ? 0 : end;
        const same = (start % TB.DAY_MIN < 720) === (e % TB.DAY_MIN < 720);
        return clockShort(start, !same) + '–' + clockShort(e, true);
    }

    function timeRange(a) {
        return TB.formatTime(a.start) + '–' + TB.formatTime(a.end);
    }

    function typeOf(a) {
        const c = cat(a.categoryId);
        return c ? TB.effectiveType(a, c) : 'flexible';
    }

    function statusLabel(c) {
        if (c.status === 'none') return 'No target';
        if (c.status === 'below') return 'Below';
        if (c.status === 'above') return 'Above';
        return c.target !== null ? 'On target' : 'Met';
    }

    function limitText(c) {
        const parts = [];
        if (c.min !== null) parts.push('min ' + H(c.min));
        if (c.target !== null) parts.push('target ' + H(c.target));
        if (c.max !== null) parts.push('max ' + H(c.max));
        return parts.join(' · ');
    }

    /* ── Render root ───────────────────────────────────────── */

    function render() {
        if (ui.plan !== 'base' && !scenario()) ui.plan = 'base';

        // Preserve focus/caret across full re-renders (live inputs).
        const act = document.activeElement;
        const fk = act && act.dataset ? act.dataset.fk : null;
        const caret = fk && typeof act.selectionStart === 'number' ? [act.selectionStart, act.selectionEnd] : null;
        const typing = fk && (act.tagName === 'INPUT' || act.tagName === 'TEXTAREA');
        const typed = typing ? act.value : null;   // keep partial input like "1." and notes mid-edit
        const typedBorder = typing ? act.style.borderColor : '';
        const scroller = $('.cal-scroll');
        const calScroll = scroller ? scroller.scrollTop : null;

        renderHeader();
        renderBanner();
        document.querySelectorAll('.tab').forEach(t => t.classList.toggle('active', t.dataset.tab === ui.tab));
        // Schedule on laptops/monitors locks the page height (css). Must not be data-tab: that marks the tab buttons.
        document.documentElement.dataset.page = ui.tab;
        document.querySelectorAll('.view').forEach(v => {
            const on = v.id === 'view-' + ui.tab;
            v.classList.toggle('active', on);
            if (!on) v.innerHTML = '';   // hidden views keep no stale inputs (ids like #task-new stay unique)
        });
        const views = { overview: renderOverview, schedule: renderSchedule, budget: renderBudget, scenarios: renderScenarios, whatif: renderWhatIf, history: renderHistory };
        (views[ui.tab] || renderOverview)();

        if (fk) {
            const el = document.querySelector(`[data-fk="${CSS.escape(fk)}"]`);
            if (el) {
                if (typed !== null) { el.value = typed; el.style.borderColor = typedBorder; }
                el.focus();
                if (caret) try { el.setSelectionRange(caret[0], caret[1]); } catch (e) { /* not a text input */ }
            }
        }
        const sc = $('.cal-scroll');
        if (sc) sc.scrollTop = calScroll !== null && !calResetScroll ? calScroll : calDefaultScroll;
        calResetScroll = false;
    }

    function renderHeader() {
        const d = dayDate(ui.agendaDay);
        $('#day-title').textContent = TB.DAYS[ui.agendaDay] + ', ' + MON[d.getMonth()] + ' ' + d.getDate();
        $('#week-title').textContent = weekTitle(ui.week);
        const s = TB.parseWeekKey(ui.week);
        const e = new Date(s);
        e.setDate(e.getDate() + 6);
        $('#week-range').textContent = fmtDate(s) + ' – ' + fmtDate(e);
        $('#btn-today').classList.toggle('hidden', ui.week === TB.weekKey(new Date()) && ui.agendaDay === todayIdx);
        const sel = $('#plan-select');
        sel.innerHTML = '<option value="base">Base week</option>' +
            (state.scenarios.length ? '<optgroup label="Scenarios">' + state.scenarios.map(s => `<option value="${esc(s.id)}">◆ ${esc(s.name)}</option>`).join('') + '</optgroup>' : '') +
            '<option value="__new">+ New scenario…</option>';
        sel.value = ui.plan;
        sel.classList.toggle('is-scenario', ui.plan !== 'base');
        renderMiniCal();
    }

    /** Sidebar month calendar: Monday-first like the planner's weeks. Click a date to jump to it. */
    function renderMiniCal() {
        const el = $('#mini-cal');
        if (!el) return;
        const sel = dayDate(ui.agendaDay);
        const m = ui.miniMonth || new Date(sel.getFullYear(), sel.getMonth(), 1);
        const first = new Date(m.getFullYear(), m.getMonth(), 1);
        const start = new Date(first);
        start.setDate(1 - (first.getDay() + 6) % 7);
        const today = ymd(new Date());
        const selKey = ymd(sel);
        const weekStart = TB.parseWeekKey(ui.week);
        const weekEnd = new Date(weekStart);
        weekEnd.setDate(weekEnd.getDate() + 7);
        let cells = '';
        for (let i = 0; i < 42; i++) {
            const d = new Date(start);
            d.setDate(start.getDate() + i);
            if (i === 35 && d.getMonth() !== m.getMonth()) break;   // drop an all-next-month last row
            const k = ymd(d);
            let open = 0;
            try { const t = JSON.parse(localStorage.getItem('planner-' + k)); if (Array.isArray(t)) open = t.filter(x => !x.done).length; } catch (e) { /* ignore */ }
            const cls = ['mc-day',
                d.getMonth() !== m.getMonth() ? 'out' : '',
                k === today ? 'today' : '',
                k === selKey ? 'sel' : '',
                d >= weekStart && d < weekEnd ? 'wk' : '',
                open ? 'has' : ''].filter(Boolean).join(' ');
            cells += `<button type="button" class="${cls}" data-action="pick-date" data-date="${k}" aria-label="${TB.DAYS[(d.getDay() + 6) % 7]} ${MON[d.getMonth()]} ${d.getDate()}${open ? `, ${open} open task${open !== 1 ? 's' : ''}` : ''}"${k === selKey ? ' aria-current="date"' : ''}>${d.getDate()}</button>`;
        }
        el.innerHTML = `<div class="mc-hd"><b>${MON[m.getMonth()]} ${m.getFullYear()}</b>
                <span><button type="button" class="mc-nav" data-action="mini-month" data-step="-1" aria-label="Previous month">‹</button><button type="button" class="mc-nav" data-action="mini-month" data-step="1" aria-label="Next month">›</button></span></div>
            <div class="mc-grid">${['M', 'T', 'W', 'T', 'F', 'S', 'S'].map(x => `<span class="mc-dow">${x}</span>`).join('')}${cells}</div>`;
    }

    function renderBanner() {
        const s = scenario();
        let html = '';
        if (s) {
            html = `<div class="banner scenario"><span>◆ <b>SCENARIO: ${esc(s.name)}</b> — a hypothetical copy. Edits here never change your base week (compared against ${esc(weekTitle(ui.week).toLowerCase())}).</span>
                <span class="spacer"></span>
                <button class="btn sm" data-action="goto-compare" data-id="${esc(s.id)}">Compare</button>
                <button class="btn sm" data-action="exit-scenario">Back to base week</button></div>`;
        } else if (!basePlan()) {
            const prev = previousWeekWithData(ui.week);
            html = `<div class="banner info"><span><b>No plan for ${esc(weekTitle(ui.week).toLowerCase())} yet.</b> All 168 h are unallocated.</span><span class="spacer"></span>
                ${prev ? `<button class="btn sm primary" data-action="copy-week" data-from="${prev}">Copy week of ${esc(fmtDate(TB.parseWeekKey(prev)))}</button>` : ''}
                <button class="btn sm" data-action="start-empty">Start empty</button></div>`;
        } else if (state.meta.demoNotice) {
            html = `<div class="banner info"><span>Demo week loaded — it reproduces the reference example (114 h fixed, 54 h discretionary, fully allocated). Edit it or clear it to start fresh.</span><span class="spacer"></span>
                <button class="btn sm" data-action="clear-week">Clear this week</button>
                <button class="btn sm ghost" data-action="dismiss-demo">Dismiss</button></div>`;
        }
        $('#banner').innerHTML = html;
    }

    /* ── Overview ──────────────────────────────────────────── */

    function renderOverview() {
        const plan = activePlan();
        const B = budget(plan);
        const s = scenario();
        const base = s ? budget(basePlan()) : null;
        $('#view-overview').innerHTML = `
            ${todayHtml(plan, B)}
            <h2 class="section-h">This week’s 168 hours</h2>
            <div class="grid overview-grid">
                <div class="col">
                    <div class="panel">${heroHtml(B, base)}</div>
                    ${kpisHtml(B, base)}
                    <div class="panel">
                        <div class="panel-hd"><span class="panel-title">Where the 168 hours go</span><span class="panel-note">Hover a segment for detail</span></div>
                        ${weekBarHtml(B)}
                        ${discBarHtml(B)}
                    </div>
                    <div class="panel">
                        <div class="panel-hd"><span class="panel-title">Calendar load by day</span><span class="panel-note">${unscheduledTotal(B) ? H(unscheduledTotal(B)) + ' h budgeted without a time slot' : 'Scheduled blocks only'}</span></div>
                        ${dayLoadHtml(B)}
                    </div>
                </div>
                <div class="col">
                    ${problemsHtml(B)}
                    <div class="panel insights">
                        <div class="panel-hd"><span class="panel-title">Allocation insights</span></div>
                        <ul>${TB.insights(B).map(i => `<li class="insight ${i.tone}"><span class="ic">${{ info: 'i', good: '✓', warn: '!', bad: '▲' }[i.tone]}</span><span>${esc(i.text)}</span></li>`).join('')}</ul>
                    </div>
                    ${targetsHtml(B)}
                </div>
            </div>`;
    }

    /* Day-focused top of the Overview: stat cards, the day's schedule (Day/Week), quick stats, priorities, notes. */
    function todayHtml(plan, B) {
        const d = ui.agendaDay;
        const acts = plan ? plan.activities : [];
        const sleep = sleepByDay(plan);
        const all = pieces(plan);
        const dayPieces = all.filter(p => p.day === d).sort((p, q) => p.start - q.start || q.end - p.end);
        const sleepToday = dayPieces.filter(p => isSleep(p.a)).reduce((t, p) => t + p.end - p.start, 0);
        const awakeMin = TB.DAY_MIN - sleepToday;
        const open = TB.dayOpenTime(acts, d);
        const tasks = loadTasks(d);
        const openTasks = tasks.filter(t => !t.done);
        const isToday = ui.week === TB.weekKey(new Date()) && d === todayIdx;
        const dayWord = isToday ? 'Today' : TB.DAYS[d];
        const planned = B.discretionary > 0 ? Math.min(100, Math.round(B.allocated / B.discretionary * 100)) : 0;
        const hm = min => { const h = Math.floor(min / 60), m = Math.round(min % 60); return m ? `${h}h ${m}m` : `${h}h`; };
        const focus = openTasks.length
            ? openTasks.slice(0, 2).map(t => esc(t.text)).join(' + ')
            : tasks.length ? 'All done ✓' : 'Nothing on the list';

        const cards = `<div class="stat-cards">
            <div class="stat-card"><span class="sc-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1.5" fill="currentColor"/></svg></span>
                <div class="sc-body"><span class="sc-k">${dayWord}’s Focus</span><b class="sc-focus">${focus}</b></div></div>
            <div class="stat-card"><span class="sc-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg></span>
                <div class="sc-body"><span class="sc-k">Available Time</span><b class="sc-v">${hm(open.freeMin)} <small>of ${hm(awakeMin)} awake</small></b>
                <div class="sc-bar"><i style="width:${awakeMin ? Math.min(100, open.freeMin / awakeMin * 100) : 0}%"></i></div></div></div>
            <button class="stat-card" type="button" data-tab-go="schedule"><span class="sc-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="3.5" width="17" height="17" rx="4"/><path d="m8 12 3 3 5-6"/></svg></span>
                <div class="sc-body"><span class="sc-k">Tasks Due</span><b class="sc-v">${openTasks.length}${tasks.length ? ` <small>of ${tasks.length}</small>` : ''}</b></div><span class="sc-go" aria-hidden="true">›</span></button>
            <div class="stat-card"><span class="sc-ic"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" aria-hidden="true"><path d="M6 20v-7M12 20V5M18 20v-10"/></svg></span>
                <div class="sc-body"><span class="sc-k">Week Planned</span><b class="sc-v">${planned}%</b>
                <div class="sc-bar"><i style="width:${planned}%"></i></div></div></div>
        </div>`;

        // The day's blocks as a list (sleep collapsed into wake / bedtime rows), or a 7-day summary.
        let sched;
        if (ui.view === 'day') {
            const wake = dayPieces.find(p => isSleep(p.a) && p.start === 0);
            const bed = dayPieces.filter(p => isSleep(p.a) && p.end === TB.DAY_MIN).pop();
            const awake = dayPieces.filter(p => !isSleep(p.a));
            const row = p => {
                const c = cat(p.a.categoryId);
                const now = isToday && (() => { const n = new Date(); const m = n.getHours() * 60 + n.getMinutes(); return m >= p.start && m < p.end; })();
                return `<div class="tl-row"><span class="tl-t">${fmt12(p.start, true)}</span>
                    <button type="button" class="tl-card${now ? ' now' : ''}" style="--c:${c.color}" data-action="edit-act" data-id="${esc(p.a.id)}">
                        <span class="tl-main"><b>${p.cont ? '↪ ' : ''}${esc(p.a.name)}</b><span>${esc(c.name)}${now ? ' · now' : ''}</span></span>
                        <span class="tl-time">${range12(p.start, p.end)}</span></button></div>`;
            };
            const sleepRow = (p, label) => p ? `<div class="tl-row tl-sleep"><span class="tl-t">${fmt12(label === 'wake' ? p.end : p.start, true)}</span>
                <button type="button" class="tl-card sleep" data-action="edit-act" data-id="${esc(p.a.id)}"><span class="tl-main"><b>☾ ${label === 'wake' ? 'Wake up' : 'Bedtime'}</b><span>${label === 'wake' ? `Slept until ${fmt12(p.end)}` : `${H(sleep[d].min / 60)} h of sleep planned`}</span></span></button></div>` : '';
            sched = `<div class="timeline">${sleepRow(wake, 'wake')}${awake.length ? awake.map(row).join('') : `<div class="empty"><b>Nothing scheduled on ${TB.DAYS[d]}</b>Tap + to block out time.</div>`}${sleepRow(bed, 'bed')}</div>`;
        } else {
            sched = `<div class="wk-list">${[0, 1, 2, 3, 4, 5, 6].map(i => {
                const op = TB.dayOpenTime(acts, i);
                const t = loadTasks(i).filter(x => !x.done).length;
                const today = ui.week === TB.weekKey(new Date()) && i === todayIdx;
                const firsts = all.filter(p => p.day === i && !isSleep(p.a) && !p.cont).sort((p, q) => p.start - q.start).slice(0, 3);
                return `<button type="button" class="wk-row${i === d ? ' sel' : ''}${today ? ' today' : ''}" data-action="agenda-day" data-day="${i}">
                    <span class="wk-d"><b>${TB.DAYS_SHORT[i]}</b><span>${dayDate(i).getDate()}</span></span>
                    <span class="wk-blocks">${firsts.length ? firsts.map(p => `<i style="--c:${cat(p.a.categoryId).color}">${esc(p.a.name)}</i>`).join('') : '<em>Open day</em>'}</span>
                    <span class="wk-meta"><b>${H(op.free)}h</b> free${sleep[i].min ? ` · ☾ ${H(sleep[i].min / 60)}h` : ''}${t ? ` · ${t} task${t !== 1 ? 's' : ''}` : ''}</span></button>`;
            }).join('')}</div>`;
        }

        // Quick stats: ring = share of discretionary time planned; rows = up to three categories with targets.
        const tc = B.categories.filter(c => (c.target !== null || c.min !== null) && c.id !== 'sleep')
            .sort((p, q) => (p.type === 'flexible' ? 0 : 1) - (q.type === 'flexible' ? 0 : 1) || (q.hours || 0) - (p.hours || 0)).slice(0, 3);
        const R = 42, C = 2 * Math.PI * R;
        const ring = `<svg class="ring" viewBox="0 0 100 100" aria-hidden="true"><defs><linearGradient id="ring-g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#A9D3FF"/><stop offset="1" stop-color="#3B82F6"/></linearGradient></defs>
            <circle cx="50" cy="50" r="${R}" class="ring-bg"/><circle cx="50" cy="50" r="${R}" class="ring-fg" stroke-dasharray="${(C * planned / 100).toFixed(1)} ${C.toFixed(1)}" transform="rotate(-90 50 50)"/></svg>`;
        const quick = `<section class="panel rail-panel quick">
            <div class="panel-hd"><span class="panel-title"><span class="pt-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M6 20v-7M12 20V5M18 20v-10"/></svg></span>Quick Stats</span></div>
            <div class="quick-body">
                <div class="ring-wrap">${ring}<b class="ring-v">${planned}%</b><span class="ring-k">Week planned</span></div>
                <ul class="quick-list">${tc.length ? tc.map(c => {
                    const goal = c.target !== null ? c.target : c.min;
                    return `<li><i class="sw" style="background:${c.color}"></i><span class="q-n">${esc(c.name)}</span><span class="num">${H(c.hours)}h / ${H(goal)}h</span></li>`;
                }).join('') : '<li class="muted">Set targets in Budget &amp; Targets to track them here.</li>'}</ul>
            </div>
        </section>`;

        return `<div class="today-grid">
            ${cards}
            <section class="panel day-sched">
                <div class="panel-hd"><span class="panel-title"><span class="pt-ic sun" aria-hidden="true">☀</span>${ui.view === 'day' ? `${dayWord}’s Schedule` : 'This Week at a Glance'}</span>${viewToggleHtml('overview')}</div>
                ${sched}
                <button class="btn sm ghost day-sched-go" data-tab-go="schedule">Open full schedule →</button>
            </section>
            <div class="today-rail">
                ${quick}
                ${dayTasksHtml('Top Priorities')}
                ${notesHtml()}
            </div>
        </div>`;
    }

    function unscheduledTotal(B) {
        return B.categories.reduce((t, c) => t + c.adjust, 0);
    }

    function heroHtml(B, base) {
        const cls = B.state === 'over' ? 'over' : B.state === 'full' ? 'full' : '';
        const label = B.state === 'over' ? 'Hours over-allocated' : 'Hours available';
        const value = B.state === 'over' ? '−' + H(B.overallocated) : H(B.unallocated);
        const pill = { under: 'Room to spare', full: 'Fully allocated', over: 'Over-allocated' }[B.state];
        const pillIc = { under: '●', full: '■', over: '▲' }[B.state];
        return `<div class="hero">
            <div>
                <div class="hero-num ${cls}">${value}</div>
                <div class="hero-label">${label}</div>
                <div class="hero-sub">of <span class="num">${H(B.discretionary)}</span> h discretionary · <span class="num">${H(B.fixed)}</span> h fixed · <span class="num">168</span> h week</div>
                ${base ? `<div class="hero-delta ${deltaClass(B.balance - base.balance)}">${signed(B.balance - base.balance)} h vs base week</div>` : ''}
            </div>
            <span class="status-pill ${B.state}">${pillIc} ${pill}</span>
        </div>`;
    }

    function kpisHtml(B, base) {
        const k = (label, v, extra, key, alert) => {
            const d = base && key ? `<span class="${deltaClass(B[key] - base[key])}">${signed(B[key] - base[key])} vs base</span>` : `<span class="op">${extra}</span>`;
            return `<div class="kpi${alert ? ' alert' : ''}"><div class="k">${label}</div><div class="v">${v}<small>h</small></div><div class="d">${d}</div></div>`;
        };
        return `<div class="kpis">
            ${k('Total', 168, 'fixed budget', null)}
            ${k('Fixed', H(B.fixed), 'commitments', 'fixed')}
            ${k('Discretionary', H(B.discretionary), '= 168 − ' + H(B.fixed), 'discretionary', B.discretionary < 0)}
            ${k('Allocated', H(B.allocated), B.pctAllocated !== null ? Math.round(B.pctAllocated * 100) + '% of discr.' : '—', 'allocated')}
            ${k('Unallocated', H(B.unallocated), '= ' + H(B.discretionary) + ' − ' + H(B.allocated), 'unallocated')}
            ${k('Over-allocated', H(B.overallocated), B.overallocated > 0 ? 'exceeds 168 h' : 'none', 'overallocated', B.overallocated > 0)}
        </div>`;
    }

    function seg(pct, color, label, tip, cls) {
        // Full label on wide segments, just the hours on medium ones, nothing on slivers.
        const text = pct >= 13 ? label : pct >= 4 ? label.split(' ').pop() : '';
        return `<div class="seg ${cls || ''}" style="flex:0 0 calc(${pct}% - 2px);${color ? 'background:' + color : ''}" data-tip="${esc(tip)}">${text ? `<span class="seg-label">${esc(text)}</span>` : ''}</div>`;
    }

    function legendItem(sw, name, hours) {
        return `<div class="legend-item">${sw}<span class="name">${esc(name)}</span><span class="num">${H(hours)}</span></div>`;
    }

    function weekBarHtml(B) {
        const scale = Math.max(168, B.fixed + Math.max(0, B.discretionary));
        const fixedCats = B.categories.filter(c => c.fixedMin > 0);
        let segs = fixedCats.map(c => seg(c.fixedHours / scale * 100, c.color, `${c.name} ${H(c.fixedHours)}`, `${c.name} · ${H(c.fixedHours)} h fixed · ${Math.round(c.fixedHours / 168 * 100)}% of week`)).join('');
        if (B.discretionary > 0) {
            segs += seg(B.discretionary / scale * 100, null, `Discretionary ${H(B.discretionary)}`, `Discretionary · ${H(B.discretionary)} h = 168 − ${H(B.fixed)} fixed`, 'group-disc');
        }
        const over = scale > 168 ? `<div class="seg overflow" style="position:absolute;left:${168 / scale * 100}%;right:0;top:0;bottom:0" data-tip="Fixed commitments exceed the week by ${H(B.fixed - 168)} h"></div>` : '';
        const limit = scale > 168 ? `<div class="bar-limit" style="left:${168 / scale * 100}%" data-label="168 h"></div>` : '';
        return `<div class="alloc">
            <div class="alloc-hd"><b>Week · 168 h</b><span class="num">${B.fixedExceedsWeek ? H(B.fixed) + ' fixed — ' + H(B.fixed - 168) + ' over the │ 168 h limit' : H(B.fixed) + ' fixed + ' + H(B.discretionary) + ' discretionary'}</span></div>
            <div class="bar">${segs}${over}${limit}</div>
            <div class="bar-scale"><span>0</span><span>${H(scale / 2)}</span><span>${H(scale)} h</span></div>
            <div class="legend">${fixedCats.map(c => legendItem(`<span class="sw" style="background:${c.color}"></span>`, c.name, c.fixedHours)).join('')}
                ${legendItem('<span class="sw disc"></span>', 'Discretionary', B.discretionary)}</div>
        </div>`;
    }

    function discBarHtml(B) {
        const disc = Math.max(0, B.discretionary);
        const scale = Math.max(disc, B.allocated) || 1;
        const flexCats = B.categories.filter(c => c.flexibleMin > 0);
        let segs = flexCats.map(c => seg(c.flexibleHours / scale * 100, c.color, `${c.name} ${H(c.flexibleHours)}`,
            `${c.name} · ${H(c.flexibleHours)} h · ${disc > 0 ? Math.round(c.flexibleHours / disc * 100) + '% of discretionary' : 'no discretionary time'}`)).join('');
        if (B.unallocated > 0) segs += seg(B.unallocated / scale * 100, null, `Unallocated ${H(B.unallocated)}`, `Unallocated · ${H(B.unallocated)} h still free to budget`, 'unalloc');
        const overlay = B.overallocated > 0 && B.allocated > 0
            ? `<div class="seg overflow" style="position:absolute;left:${disc / scale * 100}%;right:0;top:0;bottom:0" data-tip="Over-allocated · ${H(B.overallocated)} h beyond the ${H(disc)} h available"><span class="seg-label">${(B.overallocated / scale) >= 0.07 ? 'OVER ' + H(B.overallocated) : ''}</span></div>
               <div class="bar-limit" style="left:${disc / scale * 100}%" data-label="${H(disc)} h"></div>`
            : '';
        const empty = !flexCats.length && B.unallocated <= 0 && !overlay ? '<div class="muted" style="font-size:12px;padding:6px">No discretionary time available.</div>' : '';
        return `<div class="alloc">
            <div class="alloc-hd"><b>Discretionary · ${H(B.discretionary)} h</b><span class="num">${H(B.allocated)} allocated · ${B.state === 'over' ? H(B.overallocated) + ' over the │ ' + H(disc) + ' h limit' : H(B.unallocated) + ' free'}</span></div>
            <div class="bar">${segs}${overlay}${empty}</div>
            <div class="bar-scale"><span>0</span><span>${H(scale / 2)}</span><span>${H(scale)} h</span></div>
            <div class="legend">${flexCats.map(c => legendItem(`<span class="sw" style="background:${c.color}"></span>`, c.name, c.flexibleHours)).join('')}
                ${B.unallocated > 0 ? legendItem('<span class="sw unalloc"></span>', 'Unallocated', B.unallocated) : ''}
                ${B.overallocated > 0 ? legendItem('<span class="sw overflow"></span>', 'Over-allocated', B.overallocated) : ''}</div>
        </div>`;
    }

    function dayLoadHtml(B) {
        return `<div class="dayload">${B.byDay.map((h, i) => {
            const over = h > 24;
            const pct = Math.min(100, h / 24 * 100);
            return `<div class="dcol" data-tip="${TB.DAYS[i]} · ${H(h)} h scheduled of 24">
                <span class="dv ${over ? 'delta-down' : ''}">${H(h)}</span>
                <div class="dbar${over ? ' over' : ''}" style="height:100%"><div class="dfill" style="height:${pct}%;${over ? 'background:var(--bad)' : ''}"></div></div>
                <span class="dl">${TB.DAYS_SHORT[i]}</span></div>`;
        }).join('')}</div>`;
    }

    function problemsHtml(B) {
        if (!B.problems.length) return '';
        const clashes = B.overlaps.slice(0, 8).map(o =>
            `<button data-action="edit-act" data-id="${esc(o.aId)}">${TB.DAYS_SHORT[o.day]} ${TB.formatTime(o.start)}–${TB.formatTime(o.end)} · ${esc(o.aName)} ↔ ${esc(o.bName)} (${H(o.minutes / 60)} h)</button>`).join('');
        return `<div class="panel problems">
            <div class="panel-hd"><span class="panel-title">▲ Constraint check</span></div>
            <ul>${B.problems.map(p => `<li>${esc(p)}</li>`).join('')}</ul>
            ${clashes ? `<div class="clash-list"><span class="muted">Overlaps (click to edit):</span>${clashes}${B.overlaps.length > 8 ? `<span class="faint">+${B.overlaps.length - 8} more</span>` : ''}</div>` : ''}
        </div>`;
    }

    function targetsHtml(B) {
        const withT = B.categories.filter(c => c.status !== 'none');
        const without = B.categories.length - withT.length;
        const rows = withT.map(c => {
            const goal = c.target !== null ? c.target : c.min !== null ? c.min : c.max;
            const scale = Math.max(c.hours, goal || 0, c.max || 0) * 1.15 || 1;
            let val = `${H(c.hours)} / ${H(goal)}`;
            if (c.min !== null && c.max !== null && c.target === null) val = `${H(c.hours)} · ${H(c.min)}–${H(c.max)}`;
            return `<div class="target-row" data-tip="${esc(c.name)} · ${H(c.hours)} h · ${esc(limitText(c))}">
                <div class="nm"><span class="sw" style="background:${c.color}"></span><span>${esc(c.name)}</span><span class="chip ${c.status}">${statusLabel(c)}</span></div>
                <div class="val">${val} h</div>
                <div class="target-track"><div class="target-fill" style="width:${c.hours / scale * 100}%;background:${c.color}"></div>
                    ${goal !== null ? `<div class="target-mark" style="left:${goal / scale * 100}%"></div>` : ''}
                    ${c.max !== null && c.max !== goal ? `<div class="target-mark" style="left:${c.max / scale * 100}%;opacity:.5"></div>` : ''}</div>
            </div>`;
        }).join('');
        return `<div class="panel">
            <div class="panel-hd"><span class="panel-title">Targets</span><button class="btn sm ghost" data-tab-go="budget">Edit targets</button></div>
            ${rows ? `<div class="targets">${rows}</div>` : '<div class="muted" style="font-size:13px">No targets set yet.</div>'}
            ${without ? `<div class="panel-note" style="margin-top:12px">${without} categor${without === 1 ? 'y has' : 'ies have'} no target — that's fine; targets are optional.</div>` : ''}
        </div>`;
    }

    /* ── Schedule ──────────────────────────────────────────── */

    /** Split activities into per-day visual pieces (midnight-crossing blocks become two). */
    function pieces(plan) {
        const out = [];
        (plan ? plan.activities : []).forEach(a => {
            TB.segments(a).forEach(([s, e]) => {
                let t = s;
                while (t < e) {
                    const d = Math.floor(t / TB.DAY_MIN);
                    const end = Math.min(e, (d + 1) * TB.DAY_MIN);
                    out.push({ a, day: d, start: t - d * TB.DAY_MIN, end: end - d * TB.DAY_MIN, cont: t !== a.day * TB.DAY_MIN + a.start });
                    t = end;
                }
            });
        });
        return out;
    }

    /** Side-by-side lanes for overlapping pieces within a day. */
    function layoutLanes(list) {
        list.sort((x, y) => x.start - y.start || y.end - x.end);
        let cluster = [];
        let lanes = [];
        let clusterEnd = -1;
        const flush = () => { cluster.forEach(p => { p.lanes = lanes.length; }); cluster = []; lanes = []; };
        list.forEach(p => {
            if (p.start >= clusterEnd) { flush(); clusterEnd = -1; }
            let lane = lanes.findIndex(end => end <= p.start);
            if (lane === -1) { lane = lanes.length; lanes.push(p.end); } else lanes[lane] = p.end;
            p.lane = lane;
            cluster.push(p);
            clusterEnd = Math.max(clusterEnd, p.end);
        });
        flush();
        return list;
    }

    /**
     * Visible time window and row height so the schedule fits the screen.
     * With sleep hidden (the default) the grid runs from the first waking block of the shown
     * day(s) — usually breakfast — to the last one, so a week of 16 waking hours fits on one
     * screen. Sleep is still recorded; it shows as a ☾ chip and comes back with "Show sleep".
     */
    function calendarGeometry(all, days) {
        let start = 0;
        let end = TB.DAY_MIN;
        if (!ui.showSleep) {
            const awake = all.filter(p => days.includes(p.day) && !(p.a && isSleep(p.a)));
            // A late night that runs past midnight shouldn't drag the next day's start back to 00:00.
            const starts = awake.filter(p => !p.cont).map(p => p.start);
            const ends = awake.filter(p => !p.cont || p.end > 4 * 60).map(p => p.end);
            start = starts.length ? Math.floor(Math.min(...starts) / 60) * 60 : DEFAULT_WAKE_HOUR * 60;
            end = ends.length ? Math.ceil(Math.max(...ends) / 60) * 60 : DEFAULT_BED_HOUR * 60;
            if (end <= start) end = DEFAULT_BED_HOUR * 60;
            if (end - start < MIN_AWAKE_HOURS * 60) {
                end = Math.min(TB.DAY_MIN, start + MIN_AWAKE_HOURS * 60);
                start = Math.max(0, end - MIN_AWAKE_HOURS * 60);
            }
        }
        // Phones keep a floating nav bar at the bottom; leave room for it.
        const reserve = window.innerWidth <= 760 ? 104 : fixedSchedule() ? 14 : 20;
        const belowToolbar = calTop !== null ? window.innerHeight - calTop - reserve : 0;
        const height = fixedSchedule() && calTop !== null ? Math.max(300, belowToolbar)
            : belowToolbar >= 480 ? belowToolbar : Math.max(440, window.innerHeight - reserve - 24);
        const headH = 54;
        const px = Math.min(HOUR_MAX_PX, Math.max(HOUR_MIN_PX, (height - headH) / ((end - start) / 60)));
        return { start, end, height, px: Math.floor(px) };
    }

    /** Laptop/monitor Schedule layout: page locked to the window, calendar and side panel scroll on their own. */
    function fixedSchedule() {
        return window.innerWidth >= 1100 && window.innerHeight >= 520;
    }

    function blockTier(h, wide) {
        if (wide) return h < 18 ? 'xs' : h < 46 ? 'sm' : h < 64 ? 'md' : 'lg';   // Day view: full-width cards
        if (h < 18) return 'xs';   // colour sliver only; details in tooltip / screen reader label
        if (h < 34) return 'sm';   // one line: name + start time
        if (h < 58) return 'md';   // name / time · duration
        return 'lg';               // name (up to 2 lines) / time / category
    }

    function viewToggleHtml(where) {
        return `<div class="seg-switch" role="group" aria-label="Schedule view">
            <button type="button" class="${ui.view === 'day' ? 'on' : ''}" data-action="sched-view" data-view="day" data-where="${where}" aria-pressed="${ui.view === 'day'}">Day</button>
            <button type="button" class="${ui.view === 'week' ? 'on' : ''}" data-action="sched-view" data-view="week" data-where="${where}" aria-pressed="${ui.view === 'week'}">Week</button>
        </div>`;
    }

    function renderSchedule() {
        const plan = activePlan();
        const B = budget(plan);
        const clashIds = new Set(B.overlaps.flatMap(o => [o.aId, o.bId]));
        const all = pieces(plan);
        // Read-only Google Calendar events for this week (empty until connected).
        const gWeek = window.GCal ? window.GCal.forWeek(ui.week) : null;
        const gPieces = gWeek ? gWeek.timed.map(g => ({ g, day: g.day, start: g.start, end: g.end, cont: g.cont })) : [];
        const gAllDay = gWeek ? gWeek.allDay : [[], [], [], [], [], [], []];
        const byDay = [0, 1, 2, 3, 4, 5, 6].map(d => layoutLanes(all.filter(p => p.day === d).concat(gPieces.filter(p => p.day === d))));
        const todayKey = TB.weekKey(new Date());
        const isThisWeek = ui.week === todayKey;
        const scheduled = B.categories.reduce((t, c) => t + c.scheduled, 0);
        const isDay = ui.view === 'day';
        const days = isDay ? [ui.agendaDay] : [0, 1, 2, 3, 4, 5, 6];
        const sleep = sleepByDay(plan);

        const geo = calendarGeometry(all.concat(gPieces), days);
        hourPx = geo.px;
        calRange = { start: geo.start, end: geo.end };
        const firstHour = geo.start / 60;
        const hours = (geo.end - geo.start) / 60;
        const y = m => (m - geo.start) / 60 * hourPx;
        calDefaultScroll = ui.showSleep ? Math.max(0, y(Math.max(geo.start, 7 * 60)) - 8) : 0;

        const blockHtml = p => {
            if (p.g) return gcalBlockHtml(p, geo, y);
            const s = Math.max(p.start, geo.start);
            const e = Math.min(p.end, geo.end);
            if (e <= s) return '';
            const c = cat(p.a.categoryId);
            const top = y(s) + 1;
            const height = Math.max(y(e) - y(s) - 2, 6);
            const tier = blockTier(height, isDay);
            const w = 100 / p.lanes;
            const dur = TB.durationMin(p.a.start, p.a.end) / 60;
            const flex = typeOf(p.a) === 'flexible';
            const clash = clashIds.has(p.a.id);
            const carried = p.cont || p.start < geo.start;
            const toG = p.a.google && !scenario();
            const tip = `${p.a.name} · ${c.name} · ${flex ? 'flexible' : 'fixed'}\n${TB.DAYS_SHORT[p.a.day]} ${timeRange(p.a)} · ${H(dur)} h${clash ? ' · overlaps another block' : ''}${toG ? ' · sent to Google Calendar' : ''}`;
            const name = `${toG ? '<span class="to-g" aria-hidden="true"></span>' : ''}${clash ? '<span class="warn-ic" aria-hidden="true">⚠</span>' : ''}${carried ? '<span class="cont" aria-hidden="true">↪</span>' : ''}${esc(p.a.name)}`;
            let body;
            if (isDay) {
                // Wide single-day card: name + category on the left, time on the right.
                body = tier === 'xs' ? ''
                    : `<span class="bn">${name}</span>${tier === 'sm' ? '' : `<span class="bc">${esc(c.name)} · ${H(dur)} h</span>`}<span class="bt">${range12(p.a.start, p.a.end)}</span>`;
            } else {
                body = tier === 'xs' ? ''
                    : tier === 'sm' ? `<span class="bn">${name}</span><span class="bt">${clockShort(p.a.start, true)}</span>`
                    : `<span class="bn">${name}</span><span class="bt">${rangeShort(p.a.start, p.a.end)} · ${H(dur)}h</span>${tier === 'lg' ? `<span class="bc">${esc(c.name)}</span>` : ''}`;
            }
            return `<button type="button" class="block t-${tier}${flex ? ' flex' : ''}${clash ? ' clash' : ''}${isSleep(p.a) ? ' sleep' : ''}" data-action="edit-act" data-id="${esc(p.a.id)}" data-tip="${esc(tip)}" aria-label="${esc(tip.replace('\n', ', '))}"
                style="--c:${c.color};top:${top}px;height:${height}px;left:calc(${p.lane * w}% + 3px);width:calc(${w}% - 6px)">${body}</button>`;
        };

        const now = new Date();
        const nowMin = now.getHours() * 60 + now.getMinutes();
        const nowLine = isThisWeek && nowMin >= geo.start && nowMin <= geo.end
            ? `<div class="now-line" data-now style="top:${y(nowMin)}px" aria-hidden="true"></div>` : '';

        // Open daily tasks per day, shown in the calendar header on wide screens.
        const left = [0, 1, 2, 3, 4, 5, 6].map(i => loadTasks(i).filter(t => !t.done).length);
        const sleepChip = i => !ui.showSleep && sleep[i].min
            ? `<span class="slp" role="button" tabindex="0" data-action="edit-act" data-id="${esc(sleep[i].first.id)}" data-tip="${esc(`Sleep · ${TB.DAYS[i]} night\n${timeRange(sleep[i].first)} · ${H(sleep[i].min / 60)} h (hidden from the grid; tap to edit)`)}">☾ ${H(sleep[i].min / 60)}h</span>` : '';

        const headCell = i => {
            const over = B.byDay[i] > 24;
            const today = isThisWeek && i === todayIdx;
            if (isDay) {
                return `<div class="day-head${today ? ' today' : ''}">
                    <button type="button" class="dh-nav" data-action="day-step" data-step="-1" aria-label="Previous day">‹</button>
                    <span class="dh-main"><b>${TB.DAYS[i]} <span class="dnum">${fmtDate(dayDate(i))}</span></b>
                        <span class="dh${over ? ' over' : ''}">${H(B.byDay[i])} h booked${left[i] ? ` · ${left[i]} task${left[i] !== 1 ? 's' : ''} left` : ''}${gAllDay[i].length ? ` · ${gAllDay[i].map(a => esc(a.title)).join(', ')}` : ''}</span></span>
                    ${sleepChip(i)}
                    <button type="button" class="dh-nav" data-action="day-step" data-step="1" aria-label="Next day">›</button>
                </div>`;
            }
            const cls = [today ? 'today' : '', i === ui.agendaDay ? 'selected' : ''].join(' ');
            return `<div class="${cls}" role="button" tabindex="0" data-action="agenda-day" data-day="${i}" title="Select ${TB.DAYS[i]}"><b>${TB.DAYS_SHORT[i]} <span class="dnum">${dayDate(i).getDate()}</span></b><span class="dh${over ? ' over' : ''}">${H(B.byDay[i])} h${left[i] ? `<i class="dtask" title="${left[i]} task${left[i] !== 1 ? 's' : ''} left">${left[i]}</i>` : ''}${gAllDay[i].length ? `<i class="gday" data-tip="${esc('All day (Google Calendar)\n' + gAllDay[i].map(a => a.title).join('\n'))}" aria-label="${esc(gAllDay[i].length + ' all-day Google Calendar event' + (gAllDay[i].length !== 1 ? 's' : '') + ': ' + gAllDay[i].map(a => a.title).join(', '))}">${gAllDay[i].length}</i>` : ''}</span>${sleepChip(i)}</div>`;
        };

        const calendar = `<div class="calendar${isDay ? ' is-day' : ''}" style="--hour:${hourPx}px;--cal-h:${geo.height}px;--cols:${days.length}">
            <div class="cal-scroll">
                <div class="cal-head"><div class="cal-corner">${ui.showSleep ? '' : '<span title="Sleep is hidden; the grid starts at your first block">☾</span>'}</div>${days.map(headCell).join('')}</div>
                <div class="cal-body">
                    <div class="cal-hours" aria-hidden="true">${Array.from({ length: hours }, (_, h) => `<div><span>${fmt12((firstHour + h) * 60, true)}</span></div>`).join('')}</div>
                    ${days.map(i => `<div class="cal-day${isThisWeek && i === todayIdx ? ' today' : ''}" data-day="${i}" style="height:${hours * hourPx}px">${byDay[i].map(blockHtml).join('')}${isThisWeek && i === todayIdx ? nowLine : ''}</div>`).join('')}
                </div>
            </div>
        </div>`;

        const dayList = byDay[ui.agendaDay];
        const agenda = `<div class="agenda">
            <div class="day-pills">${TB.DAYS_SHORT.map((d, i) => `<button class="day-pill${i === ui.agendaDay ? ' active' : ''}${B.byDay[i] > 24 ? ' over' : ''}" data-action="agenda-day" data-day="${i}"><b>${d}</b><span>${dayDate(i).getDate()}</span></button>`).join('')}</div>
            <div class="agenda-list">${gAllDay[ui.agendaDay].map(a => gcalAllDayHtml(a)).join('')}${dayList.length ? dayList.slice().sort((p, q) => p.start - q.start || q.end - p.end).map(p => {
                if (p.g) return gcalAgendaHtml(p);
                const c = cat(p.a.categoryId);
                const flex = typeOf(p.a) === 'flexible';
                return `<button class="agenda-item${clashIds.has(p.a.id) ? ' clash' : ''}${isSleep(p.a) ? ' sleep' : ''}" style="--c:${c.color}" data-action="edit-act" data-id="${esc(p.a.id)}">
                    <span class="t">${p.cont ? '↪ ' : ''}${fmt12(p.start)}</span>
                    <span style="min-width:0"><span class="n" style="display:block">${clashIds.has(p.a.id) ? '⚠ ' : ''}${esc(p.a.name)}</span><span class="c">${esc(c.name)} · ${range12(p.start, p.end)}</span></span>
                    <span class="h">${H(TB.durationMin(p.a.start, p.a.end) / 60)}h</span></button>`;
            }).join('') : gAllDay[ui.agendaDay].length ? '' : `<div class="empty"><b>Nothing scheduled on ${TB.DAYS[ui.agendaDay]}</b>Tap + to block out time.</div>`}</div>
        </div>`;

        const unsched = B.categories.filter(c => c.adjustMin !== 0);
        $('#view-schedule').innerHTML = `
            <div class="sched-toolbar">
                ${viewToggleHtml('schedule')}
                <button type="button" class="pill-toggle${ui.showSleep ? ' on' : ''}" data-action="toggle-sleep" aria-pressed="${ui.showSleep}" title="${ui.showSleep ? 'Hide the overnight hours again' : 'Show the full 24 hours, sleep included'}">☾ ${ui.showSleep ? 'Hide sleep' : 'Show sleep'}</button>
                ${gcalBarHtml()}
                <span class="spacer"></span>
                <span class="muted num sched-count">${B.activityCount} blocks · ${H(scheduled)} h scheduled</span>
            </div>
            ${B.problems.length ? `<div class="banner bad">▲ ${esc(B.problems[0])}${B.problems.length > 1 ? ` <button class="btn sm" data-tab-go="overview">See all ${B.problems.length}</button>` : ''}</div>` : ''}
            <div class="sched-layout" style="--cal-h:${geo.height}px">
                <div class="sched-main view-${ui.view}">${calendar}${agenda}</div>
                <aside class="sched-rail">
                    ${dayFreeHtml(plan, unsched)}
                    ${dayTasksHtml('Tasks')}
                    ${notesHtml()}
                    <div class="panel rail-panel">
                        <div class="panel-title">Key</div>
                        <div class="key"><span><i class="k-fixed"></i>Fixed</span><span><i class="k-flex"></i>Flexible</span><span><i class="k-clash"></i>Overlap</span><span><b class="k-sym">↪</b>Continues from earlier</span><span><b class="k-sym">☾</b>Sleep (hidden)</span>${window.GCal && window.GCal.configured ? '<span><i class="k-gcal"></i>Google Calendar (read-only)</span>' : ''}</div>
                        <p class="help">Click an empty slot to add an activity there. Click a day name to select it; switch to Day for a closer look.</p>
                    </div>
                    <div class="unsched-note">${unsched.length
                        ? `Also budgeted without a time slot: ${unsched.map(c => `<b>${esc(c.name)} ${signed(c.adjust)} h</b>`).join(' · ')}. <button class="btn sm ghost" data-tab-go="budget">Edit in Budget</button>`
                        : 'Tip: categories you don’t want to schedule block-by-block (meals, commute) can be budgeted as unscheduled hours in Budget & Targets.'}</div>
                </aside>
            </div>`;

        // Second pass: if banners/toolbar moved the calendar, re-fit once to the real space.
        const calEl = $('.calendar');
        if (calEl && calEl.offsetParent) {
            const t = Math.round(calEl.getBoundingClientRect().top + window.scrollY);
            if (t !== calTop) { calTop = t; renderSchedule(); }
        }
    }

    /* ── Google Calendar (read-only, see js/gcal.js) ─────────── */

    function gcalTip(g) {
        return `${g.title} · Google Calendar\n${TB.DAYS_SHORT[g.day]} ${g.label} · ${H(g.minutes / 60)} h${g.location ? '\n' + g.location : ''}`;
    }

    /** A Google event on the week grid: not editable here; opens the event in Google Calendar. */
    function gcalBlockHtml(p, geo, y) {
        const g = p.g;
        const s = Math.max(p.start, geo.start);
        const e = Math.min(p.end, geo.end);
        if (e <= s) return '';
        const top = y(s) + 1;
        const height = Math.max(y(e) - y(s) - 2, 6);
        const tier = blockTier(height);
        const w = 100 / p.lanes;
        const tip = gcalTip(g);
        const carried = p.cont || p.start < geo.start;
        const name = `${carried ? '<span class="cont" aria-hidden="true">↪</span>' : ''}${esc(g.title)}`;
        const body = tier === 'xs' ? ''
            : tier === 'sm' ? `<span class="bn">${name}</span><span class="bt">${g.label.slice(0, 5)}</span>`
            : `<span class="bn">${name}</span><span class="bt">${g.label} · ${H(g.minutes / 60)}h</span>${tier === 'lg' ? '<span class="bc">Google Calendar</span>' : ''}`;
        const attrs = `class="block gcal t-${tier}" data-tip="${esc(tip)}" aria-label="${esc(tip.replace(/\n/g, ', '))}"
            style="--c:var(--gcal);top:${top}px;height:${height}px;left:calc(${p.lane * w}% + 2px);width:calc(${w}% - 4px)"`;
        return g.link ? `<a ${attrs} href="${esc(g.link)}" target="_blank" rel="noopener noreferrer">${body}</a>` : `<div ${attrs}>${body}</div>`;
    }

    function gcalAgendaHtml(p) {
        const g = p.g;
        const inner = `<span class="t">${p.cont ? '↪ ' : ''}${TB.formatTime(p.start)}–${p.end === TB.DAY_MIN ? '24:00' : TB.formatTime(p.end)}</span>
            <span style="min-width:0"><span class="n" style="display:block">${esc(g.title)}</span><span class="c">Google Calendar${g.location ? ' · ' + esc(g.location) : ''}</span></span>
            <span class="h">${H(g.minutes / 60)}h</span>`;
        return g.link
            ? `<a class="agenda-item gcal" style="--c:var(--gcal)" href="${esc(g.link)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
            : `<div class="agenda-item gcal" style="--c:var(--gcal)">${inner}</div>`;
    }

    function gcalAllDayHtml(a) {
        const inner = `<span class="t">All day</span><span style="min-width:0"><span class="n" style="display:block">${esc(a.title)}</span><span class="c">Google Calendar</span></span><span></span>`;
        return a.link
            ? `<a class="agenda-item gcal" style="--c:var(--gcal)" href="${esc(a.link)}" target="_blank" rel="noopener noreferrer">${inner}</a>`
            : `<div class="agenda-item gcal" style="--c:var(--gcal)">${inner}</div>`;
    }

    /** Phase 2 status: blocks being sent to / sent to Google. */
    function pushChip(p) {
        if (!p || p.state === 'idle') return '';
        if (p.state === 'sending') return '<span class="gc-chip push">↑ Sending to Google…</span>';
        if (p.state === 'error') return `<span class="gc-chip err push" title="${esc(p.message)}">↑ ${esc(p.message)}</span>`;
        return `<span class="gc-chip push" title="Your ticked blocks for this week and next are on the TimeBudget calendar">↑ Sent to Google</span>`;
    }

    /** Toolbar control: connect / reload / status (see js/gcal.js for the two ways to connect). */
    function gcalBarHtml() {
        if (!window.GCal) return '';
        const st = window.GCal.status(ui.week);
        const msg = st.message ? `<span class="gc-msg">${esc(st.message)}</span>` : '';
        const ago = t => { const m = Math.round((Date.now() - t) / 60000); return m < 60 ? `${Math.max(1, m)} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`; };
        switch (st.state) {
            case 'setup': return `<span class="gc-bar"><button class="btn sm" data-action="gcal-setup"><i class="gc-dot"></i>Connect Google Calendar</button></span>`;
            case 'connect': return `<span class="gc-bar"><button class="btn sm" data-action="gcal-connect"><i class="gc-dot"></i>Show Google Calendar</button>${msg}</span>`;
            case 'reload': return `<span class="gc-bar"><button class="btn sm" data-action="gcal-connect"><i class="gc-dot"></i>Load Google Calendar</button>${msg}</span>`;
            case 'busy': return `<span class="gc-bar"><span class="gc-chip"><i class="gc-dot"></i>Waiting for Google…</span></span>`;
            case 'loading': return `<span class="gc-bar"><span class="gc-chip"><i class="gc-dot"></i>Loading calendar…</span></span>`;
            case 'error': return `<span class="gc-bar"><span class="gc-chip err"><i class="gc-dot"></i>${esc(st.message)}</span><button class="btn sm ghost" data-action="gcal-refresh">Retry</button>${st.mode === 'bridge' ? '<button class="btn sm ghost" data-action="gcal-setup">Settings</button>' : ''}</span>`;
            case 'ok': if (st.mode === 'bridge') return `<span class="gc-bar"><span class="gc-chip${st.offline ? ' off' : ''}" ${st.offline ? `title="Couldn’t reach Google; showing the copy saved ${ago(st.offline)}"` : ''}><i class="gc-dot"></i>Google Calendar · ${st.count} event${st.count !== 1 ? 's' : ''}${st.offline ? ` · offline, saved ${ago(st.offline)}` : ''}</span><button class="btn sm ghost" data-action="gcal-refresh" title="Reload events" aria-label="Reload Google Calendar events">↻</button>${pushChip(st.push)}<button class="btn sm ghost" data-action="gcal-setup" title="Google Calendar connection">Settings</button></span>`;
                return `<span class="gc-bar"><span class="gc-chip"><i class="gc-dot"></i>Google Calendar · ${st.count} event${st.count !== 1 ? 's' : ''}</span><button class="btn sm ghost" data-action="gcal-refresh" title="Reload events" aria-label="Reload Google Calendar events">↻</button><button class="btn sm ghost" data-action="gcal-disconnect" title="Stop showing Google Calendar on this device">Disconnect</button></span>`;
            default: return '';
        }
    }

    /** Green summary of open (unbooked) calendar time for the selected day. */
    function dayFreeHtml(plan, unsched) {
        const d = ui.agendaDay;
        const acts = plan ? plan.activities : [];
        const open = TB.dayOpenTime(acts, d);
        const clock = m => (m === TB.DAY_MIN ? '24:00' : TB.formatTime(m));
        const windows = open.windows.filter(w => w.minutes >= 15);
        const strip = open.windows.map(w =>
            `<i style="left:${w.start / TB.DAY_MIN * 100}%;width:${w.minutes / TB.DAY_MIN * 100}%" data-tip="Open · ${clock(w.start)}–${clock(w.end)} · ${H(w.minutes / 60)} h"></i>`).join('');
        const prev = (d + 6) % 7;
        const next = (d + 1) % 7;
        return `<section class="dayfree${open.freeMin === 0 ? ' none' : ''}" aria-live="polite">
            <div class="df-top">
                <button class="btn sm ghost" data-action="day-step" data-step="-1" aria-label="Previous day">‹ ${TB.DAYS_SHORT[prev]}</button>
                <span class="df-label">Free time · ${TB.DAYS[d]} ${fmtDate(dayDate(d))}</span>
                <button class="btn sm ghost" data-action="day-step" data-step="1" aria-label="Next day">${TB.DAYS_SHORT[next]} ›</button>
            </div>
            <div class="df-main"><span class="df-num">${H(open.free)}</span><span class="df-unit">${open.free === 1 ? 'hour' : 'hours'} open</span></div>
            <div class="df-strip" aria-hidden="true">${strip}</div>
            <div class="df-scale"><span>12a</span><span>6a</span><span>12p</span><span>6p</span><span>12a</span></div>
            ${windows.length ? `<div class="df-windows">${windows.map(w => `<span data-tip="Open · ${clock(w.start)}–${clock(w.end)}">${rangeShort(w.start, w.end)} · ${H(w.minutes / 60)}h</span>`).join('')}</div>` : ''}
        </section>`;
    }

    /** The selected day's to-do list (tasks.html data): Top Priorities on the Overview, beside the calendar on Schedule. */
    function dayTasksHtml(title) {
        const d = ui.agendaDay;
        const tasks = loadTasks(d);
        const left = tasks.filter(t => !t.done).length;
        const status = !tasks.length ? '' : left ? `${left} left` : 'Done ✓';
        return `<section class="panel rail-panel day-tasks" aria-label="Tasks for ${TB.DAYS[d]}">
            <div class="panel-hd"><span class="panel-title"><span class="pt-ic star" aria-hidden="true">★</span>${esc(title)} · ${TB.DAYS_SHORT[d]} ${fmtDate(dayDate(d))}</span>${status ? `<span class="dt-status${left ? '' : ' done'}">${status}</span>` : ''}</div>
            ${tasks.length ? `<ul class="dt-list">${tasks.map((t, i) => `<li class="dt-item${t.done ? ' done' : ''}">
                <input type="checkbox" class="dt-cb" data-action="toggle-task" data-i="${i}"${t.done ? ' checked' : ''} aria-label="Done: ${esc(t.text)}">
                <span class="dt-text">${esc(t.text)}</span>
                <button type="button" class="dt-del" data-action="remove-task" data-i="${i}" aria-label="Remove ${esc(t.text)}" title="Remove task">✕</button>
            </li>`).join('')}</ul>` : `<p class="dt-empty">Nothing on the list for ${TB.DAYS[d]} yet.</p>`}
            <div class="dt-add">
                <input type="text" id="task-new" data-fk="task-new" placeholder="Add a task for ${TB.DAYS_SHORT[d]}…" autocomplete="off" maxlength="200">
                <button type="button" class="btn sm" data-action="add-task">+ Add</button>
            </div>
            <a class="dt-link" href="tasks.html">Full task list →</a>
        </section>`;
    }

    /** Free-form notes for the selected day. Saved as you type; synced like the task lists. */
    function notesHtml() {
        const d = ui.agendaDay;
        const text = loadNote(d);
        return `<section class="panel rail-panel notes" aria-label="Notes for ${TB.DAYS[d]}">
            <div class="panel-hd"><span class="panel-title"><span class="pt-ic" aria-hidden="true"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5M9 13h6M9 17h4"/></svg></span>Notes · ${TB.DAYS_SHORT[d]} ${fmtDate(dayDate(d))}</span><span class="note-state" id="note-state">${text ? 'Saved' : ''}</span></div>
            <textarea class="note-text" id="note-text" data-fk="note-${d}" data-input="note" rows="4" maxlength="4000" placeholder="Add a note for ${TB.DAYS[d]}…">${esc(text)}</textarea>
        </section>`;
    }

    /* ── Budget & targets ──────────────────────────────────── */

    function renderBudget() {
        const B = budget(activePlan());
        const groups = [['fixed', 'Fixed commitments'], ['flexible', 'Flexible / discretionary']];
        const plan = activePlan();
        const adjInput = c => {
            const raw = plan && plan.adjust[c.id];
            return `<input class="input sm num" inputmode="decimal" data-input="adjust" data-cat="${esc(c.id)}" data-fk="adj-${esc(c.id)}" value="${raw ? H(raw) : ''}" placeholder="0" aria-label="Unscheduled hours for ${esc(c.name)}">`;
        };
        const rows = groups.map(([type, label]) => {
            const cs = B.categories.filter(c => c.type === type);
            const total = cs.reduce((t, c) => t + c.hours, 0);
            return `<tr class="group"><td colspan="9">${label}</td></tr>` + cs.map(c => `
                <tr>
                    <td><div class="cat-name"><span class="sw" style="background:${c.color}"></span>${esc(c.name)}${c.athletic ? ' <span class="faint" title="Counts toward athletics">⚑</span>' : ''}</div></td>
                    <td class="r num">${H(c.scheduled)}</td>
                    <td class="r">${adjInput(c)}</td>
                    <td class="r num"><b>${H(c.hours)}</b>${c.fixedMin && c.flexibleMin ? `<div class="faint" style="font-size:10.5px">${H(c.fixedHours)} fx / ${H(c.flexibleHours)} flex</div>` : ''}</td>
                    <td class="r num">${c.min !== null ? H(c.min) : '<span class="faint">—</span>'}</td>
                    <td class="r num">${c.target !== null ? H(c.target) : '<span class="faint">—</span>'}</td>
                    <td class="r num">${c.max !== null ? H(c.max) : '<span class="faint">—</span>'}</td>
                    <td><span class="chip ${c.status}">${statusLabel(c)}</span>${c.toGoal > 0 ? ` <span class="faint num" style="font-size:11px">+${H(c.toGoal)}</span>` : ''}</td>
                    <td class="r"><button class="btn sm ghost" data-action="edit-cat" data-id="${esc(c.id)}">Edit</button></td>
                </tr>`).join('') + `<tr class="total"><td>Total ${type}</td><td></td><td></td><td class="r num">${H(total)}</td><td colspan="5"></td></tr>`;
        }).join('');

        const cards = groups.map(([type, label]) => `<div class="panel-title" style="margin:8px 0 2px">${label}</div>` + B.categories.filter(c => c.type === type).map(c => `
            <div class="bcard">
                <div class="bcard-top"><span class="sw" style="background:${c.color}"></span><span class="n">${esc(c.name)}</span><span class="chip ${c.status}">${statusLabel(c)}</span><span class="h">${H(c.hours)}h</span></div>
                <div class="bcard-meta">
                    <label class="field"><span>Unscheduled ±h</span>${adjInput(c).replace(`data-fk="adj-`, `data-fk="adjm-`)}</label>
                    <div style="font-size:12px" class="muted">${H(c.scheduled)} h on calendar${limitText(c) ? '<br>' + esc(limitText(c)) : ''}</div>
                </div>
                <div style="margin-top:8px;text-align:right"><button class="btn sm" data-action="edit-cat" data-id="${esc(c.id)}">Edit category</button></div>
            </div>`).join('')).join('');

        $('#view-budget').innerHTML = `
            <div class="panel">
                <div class="panel-hd">
                    <div><div class="panel-title">Budget &amp; targets</div>
                    <div class="panel-note" style="margin-top:4px">Total = calendar blocks + unscheduled hours. Negative unscheduled hours trim a category (handy in scenarios). Targets are optional and informational.</div></div>
                    <button class="btn primary" data-action="new-cat">+ Add category</button>
                </div>
                <div class="table-wrap budget-table"><table class="data">
                    <thead><tr><th>Category</th><th class="r">Scheduled</th><th class="r">Unscheduled ±</th><th class="r">Total h</th><th class="r">Min</th><th class="r">Target</th><th class="r">Max</th><th>Status</th><th></th></tr></thead>
                    <tbody>${rows}</tbody>
                </table></div>
                <div class="budget-cards">${cards}</div>
                <div class="table-wrap" style="margin-top:18px"><table class="data">
                    <tbody>
                        <tr><td>Total weekly hours</td><td class="r num">168</td></tr>
                        <tr><td>Fixed commitments</td><td class="r num">${H(B.fixed)}</td></tr>
                        <tr><td>Discretionary <span class="faint">= 168 − fixed</span></td><td class="r num">${H(B.discretionary)}</td></tr>
                        <tr><td>Allocated discretionary</td><td class="r num">${H(B.allocated)}</td></tr>
                        <tr class="total${B.state === 'over' ? ' alert' : ''}"><td>${B.state === 'over' ? 'Over-allocated' : 'Unallocated'} <span class="faint">= discretionary − allocated</span></td><td class="r num">${B.state === 'over' ? '−' + H(B.overallocated) : H(B.unallocated)}</td></tr>
                    </tbody>
                </table></div>
            </div>`;
    }

    /* ── Scenarios ─────────────────────────────────────────── */

    function renderScenarios() {
        const baseB = budget(basePlan());
        if (!ui.compareId || !state.scenarios.some(s => s.id === ui.compareId)) {
            ui.compareId = scenario() ? scenario().id : (state.scenarios[0] ? state.scenarios[0].id : null);
        }
        const list = state.scenarios.map(s => {
            const b = budget(s.plan);
            const active = ui.plan === s.id;
            return `<div class="scen-card${active ? ' active' : ''}">
                <div class="top"><b>◆ ${esc(s.name)}</b><span class="status-pill ${b.state}" style="font-size:11px">${b.state === 'over' ? '−' + H(b.overallocated) + ' h over' : H(b.unallocated) + ' h free'}</span></div>
                <div class="muted num" style="font-size:12px">Fixed ${H(b.fixed)} · Discr. ${H(b.discretionary)} · Alloc. ${H(b.allocated)} <span class="${deltaClass(b.balance - baseB.balance)}">(${signed(b.balance - baseB.balance)} vs base)</span></div>
                <div class="actions">
                    ${active ? '<button class="btn sm" data-action="exit-scenario">Close</button>' : `<button class="btn sm" data-action="open-scenario" data-id="${esc(s.id)}">Open &amp; edit</button>`}
                    <button class="btn sm" data-action="compare" data-id="${esc(s.id)}">Compare</button>
                    <button class="btn sm ghost" data-action="rename-scenario" data-id="${esc(s.id)}">Rename</button>
                    <button class="btn sm ghost" data-action="apply-scenario" data-id="${esc(s.id)}">Apply to week</button>
                    <button class="btn sm ghost danger" data-action="delete-scenario" data-id="${esc(s.id)}">Delete</button>
                </div>
            </div>`;
        }).join('');

        $('#view-scenarios').innerHTML = `
            <div class="grid scen-grid">
                <div class="col">
                    <div class="panel">
                        <div class="panel-hd"><span class="panel-title">New scenario</span></div>
                        <p class="panel-note" style="margin-bottom:12px">A scenario starts as a copy of ${esc(weekTitle(ui.week).toLowerCase())}'s base plan. Changing it never touches the base week.</p>
                        <div class="new-scen"><input class="input" id="scen-name" placeholder="Scenario name" maxlength="40" data-fk="scen-name"><button class="btn primary" data-action="create-scenario">Create</button></div>
                        <div class="presets">${PRESETS.map(p => `<button class="preset" data-action="create-scenario" data-name="${esc(p)}">${esc(p)}</button>`).join('')}</div>
                    </div>
                    <div class="panel">
                        <div class="panel-hd"><span class="panel-title">Your scenarios</span><span class="panel-note">${state.scenarios.length}</span></div>
                        ${list ? `<div class="scen-list">${list}</div>` : '<div class="empty"><b>No scenarios yet</b>Create an Exam Week or Tournament Week to test a different allocation.</div>'}
                    </div>
                </div>
                <div class="col">${compareHtml(baseB)}</div>
            </div>`;
    }

    function compareHtml(baseB) {
        const s = state.scenarios.find(x => x.id === ui.compareId);
        if (!s) return '<div class="panel"><div class="panel-hd"><span class="panel-title">Base vs scenario</span></div><div class="empty"><b>Nothing to compare yet</b>Create a scenario to see it side by side with your base week.</div></div>';
        const sb = budget(s.plan);
        const cmp = TB.compareBudgets(baseB, sb);
        const maxAbs = Math.max(1, ...cmp.rows.map(r => Math.abs(r.delta)));
        const row = r => {
            const w = Math.abs(r.delta) / maxAbs * 50;
            return `<tr>
                <td><div class="cat-name"><span class="sw" style="background:${r.color}"></span>${esc(r.name)}</div></td>
                <td class="r num">${H(r.base)}</td>
                <td class="r"><input class="input sm num" inputmode="decimal" data-input="scen-hours" data-scen="${esc(s.id)}" data-cat="${esc(r.id)}" data-fk="sh-${esc(r.id)}" value="${H(r.scenario)}" aria-label="${esc(r.name)} hours in ${esc(s.name)}"></td>
                <td class="r num ${deltaClass(r.delta)}">${signed(r.delta)}</td>
                <td class="hide-sm"><div class="delta-bar">${r.delta ? `<i class="${r.delta > 0 ? 'pos' : 'neg'}" style="width:${w}%"></i>` : ''}</div></td>
            </tr>`;
        };
        const trow = (label, k, neg) => {
            const t = cmp.totals[k];
            const f = v => neg && v < 0 ? '−' + H(-v) : H(v);
            return `<tr class="total"><td>${label}</td><td class="r num">${f(t.base)}</td><td class="r num">${f(t.scenario)}</td><td class="r num ${deltaClass(t.delta)}">${signed(t.delta)}</td><td class="hide-sm"></td></tr>`;
        };
        const byType = type => cmp.rows.filter(r => r.type === type && (r.base || r.scenario));
        return `<div class="panel">
            <div class="panel-hd">
                <span class="panel-title">Base vs scenario</span>
                <select class="select" style="width:auto" data-input="compare-select" aria-label="Scenario to compare">${state.scenarios.map(x => `<option value="${esc(x.id)}"${x.id === s.id ? ' selected' : ''}>${esc(x.name)}</option>`).join('')}</select>
            </div>
            <div class="ba">
                <div class="kpi"><div class="k">Base available</div><div class="v ${baseB.state === 'over' ? 'delta-down' : ''}">${baseB.state === 'over' ? '−' + H(baseB.overallocated) : H(baseB.unallocated)}<small>h</small></div></div>
                <div class="kpi"><div class="k">${esc(s.name)}</div><div class="v" style="color:${sb.state === 'over' ? 'var(--bad)' : 'var(--good)'}">${sb.state === 'over' ? '−' + H(sb.overallocated) : H(sb.unallocated)}<small>h</small></div></div>
                <div class="kpi"><div class="k">Δ Fixed</div><div class="v ${deltaClass(cmp.totals.fixed.delta)}">${signed(cmp.totals.fixed.delta)}</div></div>
                <div class="kpi"><div class="k">Δ Allocated</div><div class="v ${deltaClass(cmp.totals.allocated.delta)}">${signed(cmp.totals.allocated.delta)}</div></div>
            </div>
            ${sb.problems.length ? `<div class="banner" style="border-color:rgba(255,92,92,.45);background:var(--bad-bg);color:#ffc2c2">▲ ${esc(sb.problems[0])}</div>` : ''}
            <p class="panel-note" style="margin-bottom:8px">Type new hours in the scenario column to see the allocation change instantly. Hours you type are stored as unscheduled adjustments in the scenario only.</p>
            <div class="table-wrap"><table class="data">
                <thead><tr><th>Category</th><th class="r">Base</th><th class="r">${esc(s.name)}</th><th class="r">Δ h</th><th class="hide-sm"></th></tr></thead>
                <tbody>
                    <tr class="group"><td colspan="5">Fixed</td></tr>${byType('fixed').map(row).join('')}
                    <tr class="group"><td colspan="5">Flexible</td></tr>${byType('flexible').map(row).join('')}
                    ${trow('Fixed total', 'fixed')}
                    ${trow('Discretionary (168 − fixed)', 'discretionary', true)}
                    ${trow('Allocated', 'allocated')}
                    ${trow('Available (− = over)', 'balance', true)}
                </tbody>
            </table></div>
            <div class="panel-note" style="margin-top:10px">Categories with 0 h in both plans are hidden. Open the scenario to add them.</div>
        </div>`;
    }

    /** Set a category's total hours inside a plan by adjusting its unscheduled hours. */
    function setCategoryTotal(plan, catId, hours) {
        const b = budget(plan);
        const c = b.categories.find(x => x.id === catId);
        if (!c) return;
        const scheduledPart = c.hours - c.adjust;                  // calendar-driven hours
        const nextAdj = TB.round2(hours - scheduledPart);
        if (nextAdj === 0) delete plan.adjust[catId];
        else plan.adjust[catId] = nextAdj;
    }

    function createScenario(name, plan) {
        name = (name || '').trim().slice(0, 40);
        if (!name) { toast('Give the scenario a name.'); return; }
        let final = name;
        let n = 2;
        while (state.scenarios.some(s => s.name.toLowerCase() === final.toLowerCase())) final = `${name} (${n++})`;
        const s = { id: TB.uid('scn'), name: final, plan: TB.sanitizePlan(TB.clone(plan || basePlan() || TB.emptyPlan()), state.categories), createdAt: new Date().toISOString() };
        state.scenarios.push(s);
        ui.compareId = s.id;
        return s;
    }

    /* ── What-if ───────────────────────────────────────────── */

    function defaultWhatIf() {
        const study = cat('study') || state.categories.find(c => c.type === 'flexible') || state.categories[0];
        return study ? [{ categoryId: study.id, op: 'add', hours: 5 }] : [];
    }

    function validWhatIf() {
        return ui.whatif.filter(w => {
            const n = Number(w.hours);
            return String(w.hours).trim() !== '' && Number.isFinite(n) && n >= 0 && n <= 168;
        });
    }

    function renderWhatIf() {
        if (!ui.whatif) ui.whatif = defaultWhatIf();
        ui.whatif = ui.whatif.filter(w => cat(w.categoryId));
        const plan = activePlan() || TB.emptyPlan();
        const valid = validWhatIf();
        const r = TB.whatIf(plan, state.categories, valid);
        const catOptions = sel => ['fixed', 'flexible'].map(t => `<optgroup label="${t === 'fixed' ? 'Fixed' : 'Flexible'}">${state.categories.filter(c => c.type === t).map(c => `<option value="${esc(c.id)}"${c.id === sel ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('');

        const rows = ui.whatif.map((w, i) => `<div class="wi-row">
            <span>What if I</span>
            <select class="select" data-input="wi-op" data-i="${i}" aria-label="Operation">${[['add', 'add'], ['remove', 'remove'], ['set', 'set total to']].map(([v, l]) => `<option value="${v}"${w.op === v ? ' selected' : ''}>${l}</option>`).join('')}</select>
            <input class="input num" inputmode="decimal" data-input="wi-hours" data-i="${i}" data-fk="wi-h-${i}" value="${esc(w.hours)}" aria-label="Hours">
            <span>hours of</span>
            <select class="select" data-input="wi-cat" data-i="${i}" aria-label="Category">${catOptions(w.categoryId)}</select>
            ${ui.whatif.length > 1 ? `<button class="btn sm ghost rm" data-action="wi-remove" data-i="${i}" aria-label="Remove change">✕</button>` : ''}
        </div>`).join('');

        const presets = [
            ['study', 'add', 5, 'Add 5 h of studying'],
            ['practice', 'add', 4, 'Practice +4 h'],
            ['work', 'set', 10, 'Work 10 h this week'],
            ['social', 'remove', 3, 'Cut social by 3 h'],
        ].filter(p => cat(p[0]));

        const a = r.after;
        const b = r.before;
        let verdict;
        if (!valid.length) {
            verdict = '<div class="verdict ok"><h3>Pick a change</h3><p>Enter hours between 0 and 168.</p></div>';
        } else if (r.fits) {
            const net = r.netChange;
            verdict = `<div class="verdict ok"><h3>✓ It fits — ${H(a.unallocated)} h still unallocated</h3>
                <p>${net > 0 ? `This uses ${H(net)} h more of your week${r.absorbedByUnallocated > 0 ? `, absorbed by unallocated time (${H(b.unallocated)} → ${H(a.unallocated)} h)` : ''}. No other category has to change.`
                    : net < 0 ? `This frees ${H(-net)} h (${b.state === 'over' ? 'reduces the over-allocation' : 'unallocated ' + H(b.unallocated) + ' → ' + H(a.unallocated) + ' h'}).` : 'No net change in used time.'}</p></div>`;
        } else {
            verdict = `<div class="verdict no"><h3>▲ Doesn't fit — over by ${H(a.overallocated)} h</h3>
                <p>After this change, fixed ${H(a.fixed)} h + flexible ${H(a.allocated)} h = ${H(a.used)} h, but a week has 168 h.
                ${r.cuts.length ? ' To make room, these flexible categories would have to shrink (largest slack above its minimum first):' : ''}</p>
                ${r.cuts.length ? `<ul class="cuts">${r.cuts.map(c => {
                    const cc = cat(c.id);
                    return `<li><span class="sw" style="background:${cc.color}"></span>${esc(c.name)}${c.breaksMinimum ? ' <span class="chip below">below minimum</span>' : ''}<span class="num">${H(c.from)} → ${H(c.from - c.hours)} h (−${H(c.hours)})</span></li>`;
                }).join('')}</ul>` : ''}
                ${r.unresolved > 0 ? `<p style="margin-top:10px"><b>Even cutting every flexible hour leaves ${H(r.unresolved)} h over</b> — a fixed commitment has to change.</p>` : ''}
            </div>`;
        }

        const kpi = (label, from, to, neg) => {
            const f = v => (neg && v < 0 ? '−' + H(-v) : H(v));
            return `<div class="kpi"><div class="k">${label}</div><div class="v">${f(to)}<small>h</small></div><div class="d"><span class="faint">${f(from)} →</span> <span class="${deltaClass(to - from)}">${signed(to - from)}</span></div></div>`;
        };
        const changed = r.comparison.rows.filter(x => x.delta !== 0);

        $('#view-whatif').innerHTML = `
            <div class="grid wi-grid">
                <div class="col">
                    <div class="panel">
                        <div class="panel-hd"><span class="panel-title">Ask what-if</span><span class="panel-note">Runs on: ${scenario() ? '◆ ' + esc(scenario().name) : 'base week'}</span></div>
                        ${rows}
                        <div class="wi-actions">
                            <button class="btn sm" data-action="wi-add">+ Another change</button>
                            <button class="btn sm ghost" data-action="wi-reset">Reset</button>
                            <span style="flex:1"></span>
                            <button class="btn sm primary" data-action="wi-save" ${valid.length ? '' : 'disabled'}>Save as scenario</button>
                        </div>
                        <div class="panel-title" style="margin:18px 0 8px">Quick questions</div>
                        <div class="presets">${presets.map(p => `<button class="preset" data-action="wi-preset" data-cat="${p[0]}" data-op="${p[1]}" data-hours="${p[2]}">${esc(p[3])}</button>`).join('')}</div>
                        <p class="panel-note" style="margin-top:16px">Deterministic: the change is applied to a copy of the plan and the 168-hour model is recomputed. Nothing is saved unless you click “Save as scenario”.</p>
                    </div>
                </div>
                <div class="col">
                    <div class="panel">
                        ${verdict}
                        <div class="ba">
                            ${kpi('Fixed', b.fixed, a.fixed)}
                            ${kpi('Discretionary', b.discretionary, a.discretionary, true)}
                            ${kpi('Allocated', b.allocated, a.allocated)}
                            ${kpi('Available', b.balance, a.balance, true)}
                        </div>
                        ${changed.length ? `<div class="table-wrap"><table class="data"><thead><tr><th>Changed category</th><th class="r">Now</th><th class="r">After</th><th class="r">Δ</th></tr></thead><tbody>
                            ${changed.map(x => `<tr><td><div class="cat-name"><span class="sw" style="background:${x.color}"></span>${esc(x.name)}</div></td><td class="r num">${H(x.base)}</td><td class="r num">${H(x.scenario)}</td><td class="r num ${deltaClass(x.delta)}">${signed(x.delta)}</td></tr>`).join('')}
                        </tbody></table></div>` : ''}
                    </div>
                </div>
            </div>`;
    }

    /* ── History ───────────────────────────────────────────── */

    function seriesDef(id) {
        if (AGG_SERIES[id]) return Object.assign({ id }, AGG_SERIES[id]);
        const c = cat(id);
        return c ? { id, name: c.name, color: c.color } : null;
    }

    function seriesValue(row, id) {
        if (id === 'discretionary' || id === 'allocated' || id === 'athletics') return row[id];
        return row.byCat[id] || 0;
    }

    function renderHistory() {
        const rows = TB.history(state.weeks, state.categories);
        ui.series = ui.series.filter(id => seriesDef(id));
        const allSeries = ['discretionary', 'allocated', 'athletics', ...state.categories.map(c => c.id)];
        const chips = allSeries.map(id => {
            const d = seriesDef(id);
            const on = ui.series.includes(id);
            return `<button class="series-chip${on ? ' on' : ''}" data-action="toggle-series" data-id="${esc(id)}" aria-pressed="${on}"><span class="sw" style="background:${d.color}"></span>${esc(d.name)}</button>`;
        }).join('');

        const table = rows.length ? `<div class="table-wrap"><table class="data">
            <thead><tr><th>Week of</th><th class="r">Fixed</th><th class="r">Discr.</th><th class="r">Alloc.</th><th class="r">Avail.</th><th class="r">Athletics</th>${['study', 'sleep', 'social'].filter(cat).map(id => `<th class="r">${esc(cat(id).name)}</th>`).join('')}<th></th></tr></thead>
            <tbody>${rows.slice().reverse().map(r => `<tr${r.week === ui.week ? ' style="background:var(--panel-2)"' : ''}>
                <td class="num">${fmtDate(TB.parseWeekKey(r.week))}</td>
                <td class="r num">${H(r.fixed)}</td><td class="r num">${H(r.discretionary)}</td><td class="r num">${H(r.allocated)}</td>
                <td class="r num ${r.balance < 0 ? 'delta-down' : ''}">${r.balance < 0 ? '−' + H(-r.balance) : H(r.balance)}</td>
                <td class="r num">${H(r.athletics)}</td>
                ${['study', 'sleep', 'social'].filter(cat).map(id => `<td class="r num">${H(r.byCat[id] || 0)}</td>`).join('')}
                <td class="r"><button class="btn sm ghost" data-action="goto-week" data-week="${r.week}">Open</button></td>
            </tr>`).join('')}</tbody></table></div>` : '';

        $('#view-history').innerHTML = `
            <div class="panel">
                <div class="panel-hd"><span class="panel-title">Hours per week over time</span><span class="panel-note">${rows.length} week${rows.length === 1 ? '' : 's'} with data · base weeks only</span></div>
                <div class="series-chips">${chips}</div>
                ${rows.length >= 2 ? `<div class="chart" id="hist-chart">${chartSvg(rows)}</div>` : `<div class="empty"><b>History builds as you plan more weeks</b>Each week you plan is stored automatically. Use → to move to next week and copy this week as a starting point.
                    <div class="actions"><button class="btn sm" data-action="sample-history">Load sample history (6 past weeks)</button></div></div>`}
            </div>
            ${table ? `<div class="panel" style="margin-top:16px"><div class="panel-hd"><span class="panel-title">Weekly allocations</span></div>${table}</div>` : ''}`;
        const chart = $('#hist-chart');
        if (chart) wireChart(chart, rows);
    }

    function niceMax(v) {
        if (v <= 0) return 10;
        const step = v > 80 ? 20 : v > 40 ? 10 : 5;
        return Math.ceil(v / step) * step;
    }

    function chartSvg(rows) {
        const W = 860;
        const HGT = 300;
        const m = { l: 36, r: 110, t: 12, b: 26 };
        const series = ui.series.map(seriesDef).filter(Boolean);
        const maxV = niceMax(Math.max(1, ...rows.flatMap(r => series.map(s => seriesValue(r, s.id)))));
        const x = i => m.l + (rows.length === 1 ? 0 : i / (rows.length - 1)) * (W - m.l - m.r);
        const y = v => m.t + (1 - v / maxV) * (HGT - m.t - m.b);
        const ticks = 5;
        let g = '';
        for (let i = 0; i <= ticks; i++) {
            const v = maxV / ticks * i;
            g += `<line class="gridline" x1="${m.l}" x2="${W - m.r}" y1="${y(v)}" y2="${y(v)}"/><text class="axis-label" x="${m.l - 6}" y="${y(v) + 3}" text-anchor="end">${H(v)}</text>`;
        }
        const every = Math.ceil(rows.length / 8);
        rows.forEach((r, i) => {
            if (i % every === 0 || i === rows.length - 1) g += `<text class="axis-label" x="${x(i)}" y="${HGT - 6}" text-anchor="middle">${fmtDate(TB.parseWeekKey(r.week))}</text>`;
        });
        // End labels, nudged apart so they don't collide.
        const ends = series.map(s => ({ s, y: y(seriesValue(rows[rows.length - 1], s.id)) })).sort((p, q) => p.y - q.y);
        for (let i = 1; i < ends.length; i++) if (ends[i].y - ends[i - 1].y < 13) ends[i].y = ends[i - 1].y + 13;
        const lines = series.map(s => {
            const pts = rows.map((r, i) => `${x(i)},${y(seriesValue(r, s.id))}`).join(' ');
            const dots = rows.length <= 16 ? rows.map((r, i) => `<circle class="dot" cx="${x(i)}" cy="${y(seriesValue(r, s.id))}" r="4" fill="${s.color}"/>`).join('') : '';
            return `<polyline class="series" points="${pts}" stroke="${s.color}"/>${dots}`;
        }).join('');
        const labels = ends.map(e => `<text class="endlabel" x="${W - m.r + 10}" y="${e.y + 3}">${esc(e.s.name)} ${H(seriesValue(rows[rows.length - 1], e.s.id))}</text>`).join('');
        return `<svg viewBox="0 0 ${W} ${HGT}" role="img" aria-label="Line chart of weekly hours by series">${g}${lines}${labels}
            <line class="crosshair hidden" id="hist-cross" x1="0" x2="0" y1="${m.t}" y2="${HGT - m.b}"/>
            <rect id="hist-hit" x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${HGT - m.t - m.b}" fill="transparent"/></svg>`;
    }

    function wireChart(el, rows) {
        const svg = el.querySelector('svg');
        const hit = el.querySelector('#hist-hit');
        const cross = el.querySelector('#hist-cross');
        const W = 860;
        const mL = 36;
        const mR = 110;
        const move = ev => {
            const rect = svg.getBoundingClientRect();
            const vx = (ev.clientX - rect.left) / rect.width * W;
            const i = Math.max(0, Math.min(rows.length - 1, Math.round((vx - mL) / (W - mL - mR) * (rows.length - 1))));
            const cx = mL + (rows.length === 1 ? 0 : i / (rows.length - 1)) * (W - mL - mR);
            cross.setAttribute('x1', cx);
            cross.setAttribute('x2', cx);
            cross.classList.remove('hidden');
            const r = rows[i];
            const lines = ui.series.map(seriesDef).filter(Boolean).map(s => `<div style="display:flex;gap:8px;align-items:center"><span class="sw" style="background:${s.color}"></span><span style="flex:1">${esc(s.name)}</span><span class="num">${H(seriesValue(r, s.id))} h</span></div>`).join('');
            showTip(`<b>Week of ${fmtDate(TB.parseWeekKey(r.week))}</b>${lines}`, ev.clientX, ev.clientY, true);
        };
        hit.addEventListener('mousemove', move);
        hit.addEventListener('mouseleave', () => { cross.classList.add('hidden'); hideTip(); });
        hit.addEventListener('touchstart', e => move(e.touches[0]), { passive: true });
    }

    /** Deterministic sample history so trends are visible on first use. */
    function loadSampleHistory() {
        const offsets = [
            { study: -4, social: 2, free: 2 }, { study: 2, social: -2, practice: 2, free: -2 },
            { study: -2, sleep: -3, free: 5 }, { study: 7, social: -4, practice: -2, free: -1 },
            { study: 0, games: 6, social: -3, free: -3 }, { study: 3, sleep: -2, free: -1 },
        ];
        let added = 0;
        offsets.forEach((off, i) => {
            const key = TB.shiftWeek(ui.week, -(6 - i));
            if (state.weeks[key] && budget(state.weeks[key]).used > 0) return;
            const p = TB.sanitizePlan(TB.demoPlan(), state.categories);
            Object.entries(off).forEach(([id, d]) => { if (cat(id)) p.adjust[id] = TB.round2((p.adjust[id] || 0) + d); });
            state.weeks[key] = p;
            added++;
        });
        toast(added ? `Added ${added} sample week${added === 1 ? '' : 's'}.` : 'Past weeks already have data.');
    }

    /* ── Activity dialog ───────────────────────────────────── */

    function categorySelect(selected, name) {
        return `<select class="select" name="${name}">${['fixed', 'flexible'].map(t => `<optgroup label="${t === 'fixed' ? 'Fixed commitments' : 'Flexible'}">${state.categories.filter(c => c.type === t).map(c => `<option value="${esc(c.id)}"${c.id === selected ? ' selected' : ''}>${esc(c.name)}</option>`).join('')}</optgroup>`).join('')}</select>`;
    }

    function openActivityDialog(existing, preset) {
        if (!state.categories.length) { toast('Create a category first.'); return; }
        const a = existing || Object.assign({ name: '', categoryId: state.categories[0].id, day: ui.agendaDay, start: 9 * 60, end: 10 * 60, classification: 'inherit' }, preset || {});
        const names = [...new Set((activePlan() ? activePlan().activities : []).map(x => x.name))];
        const dlg = $('#dlg');
        dlg.innerHTML = `<form method="dialog" id="act-form" novalidate>
            <div class="dlg-hd"><h2>${existing ? 'Edit activity' : 'New activity'}${scenario() ? ` <span style="color:var(--scen);font-size:12px">◆ ${esc(scenario().name)}</span>` : ''}</h2><button type="button" class="btn ghost icon" data-close aria-label="Close">✕</button></div>
            <div class="dlg-body">
                <label class="field"><span>Activity name</span><input class="input" name="name" list="act-names" maxlength="60" value="${esc(a.name)}" placeholder="e.g. Team practice" autocomplete="off"></label>
                <datalist id="act-names">${names.map(n => `<option value="${esc(n)}">`).join('')}</datalist>
                <div class="row2">
                    <label class="field"><span>Category</span>${categorySelect(a.categoryId, 'categoryId')}</label>
                    <label class="field"><span>Counts as</span><select class="select" name="classification"></select></label>
                </div>
                ${existing ? `<label class="field"><span>Day</span><select class="select" name="day">${TB.DAYS.map((d, i) => `<option value="${i}"${i === a.day ? ' selected' : ''}>${d}</option>`).join('')}</select></label>`
                    : `<div class="field"><span>Days (pick one or more)</span><div class="days-pick">${TB.DAYS_SHORT.map((d, i) => `<label><input type="checkbox" name="days" value="${i}"${i === a.day ? ' checked' : ''}><span>${d}</span></label>`).join('')}</div></div>`}
                <div class="row2">
                    <label class="field"><span>Start</span><input class="input" type="time" name="start" step="300" value="${TB.formatTime(a.start)}" required></label>
                    <label class="field"><span>End</span><input class="input" type="time" name="end" step="300" value="${TB.formatTime(a.end)}" required></label>
                </div>
                ${window.GCal && window.GCal.bridge() && !scenario() ? `<label class="check-row"><input type="checkbox" name="google"${a.google ? ' checked' : ''}><span>Send to Google Calendar<small>Adds it to your TimeBudget calendar in Google and keeps it updated</small></span></label>` : ''}
                <div class="preview" id="act-preview"></div>
                <div class="errors hidden" id="act-errors"></div>
            </div>
            <div class="dlg-ft">
                ${existing ? '<button type="button" class="btn danger" data-dlg="delete">Delete</button><button type="button" class="btn" data-dlg="duplicate">Duplicate</button>' : ''}
                <span class="spacer"></span>
                <button type="button" class="btn ghost" data-close>Cancel</button>
                <button type="submit" class="btn primary">${existing ? 'Save' : 'Add'}</button>
            </div>
        </form>`;
        const form = $('#act-form');

        const syncClass = () => {
            const c = cat(form.categoryId.value);
            const cur = form.classification.value || a.classification;
            form.classification.innerHTML = `<option value="inherit">Category default (${c.type})</option><option value="fixed">Fixed</option><option value="flexible">Flexible</option>`;
            form.classification.value = cur;
        };

        const readDraft = () => {
            const days = existing ? [Number(form.day.value)] : [...form.querySelectorAll('input[name=days]:checked')].map(i => Number(i.value));
            const c = cat(form.categoryId.value);
            const name = form.name.value.trim() || (c ? c.name : '');
            return days.map((day, i) => ({
                id: existing && i === 0 ? existing.id : TB.uid('act'),
                name, categoryId: form.categoryId.value, day,
                start: TB.parseTime(form.start.value), end: TB.parseTime(form.end.value),
                classification: form.classification.value,
                ...((form.google ? form.google.checked : a.google) ? { google: true } : {}),
            }));
        };

        const errorsFor = drafts => {
            const errs = [];
            if (!drafts.length) errs.push('Pick at least one day.');
            drafts.slice(0, 1).forEach(d => TB.validateActivity(d, state.categories).forEach(e => errs.push(e)));
            return [...new Set(errs)];
        };

        const update = () => {
            const drafts = readDraft();
            const errs = errorsFor(drafts);
            const pv = $('#act-preview');
            if (errs.length) { pv.innerHTML = '<span class="muted">Enter a valid time range to see the impact.</span>'; return; }
            const d0 = drafts[0];
            const dur = TB.durationMin(d0.start, d0.end) / 60;
            const plan = TB.clone(activePlan() || TB.emptyPlan());
            if (existing) plan.activities = plan.activities.filter(x => x.id !== existing.id);
            const before = budget(plan);
            plan.activities.push(...drafts);
            const after = budget(plan);
            const ids = new Set(drafts.map(x => x.id));
            const clashes = after.overlaps.filter(o => ids.has(o.aId) !== ids.has(o.bId));
            const type = TB.effectiveType(d0, cat(d0.categoryId));
            pv.innerHTML = `<span class="num">${H(dur)} h</span> ${drafts.length > 1 ? `× ${drafts.length} days = <span class="num">${H(dur * drafts.length)} h</span>` : ''} · ${type}${d0.end <= d0.start ? ' · <span style="color:var(--accent)">crosses midnight</span>' : ''}<br>
                Available after this: <span class="num" style="color:${after.state === 'over' ? 'var(--bad)' : 'var(--good)'}">${after.state === 'over' ? '−' + H(after.overallocated) + ' h (over-allocated)' : H(after.unallocated) + ' h'}</span> <span class="faint">(now ${before.state === 'over' ? '−' + H(before.overallocated) : H(before.unallocated)} h)</span>
                ${clashes.length ? `<span class="warn">⚠ Overlaps ${clashes.slice(0, 3).map(o => `${esc(ids.has(o.aId) ? o.bName : o.aName)} (${TB.DAYS_SHORT[o.day]} ${TB.formatTime(o.start)}–${TB.formatTime(o.end)})`).join(', ')}${clashes.length > 3 ? '…' : ''} — overlapping time is counted twice.</span>` : ''}`;
        };

        syncClass();
        form.classification.value = a.classification;
        form.addEventListener('input', update);
        form.categoryId.addEventListener('change', () => { syncClass(); update(); });
        form.addEventListener('submit', e => {
            e.preventDefault();
            const drafts = readDraft();
            const errs = errorsFor(drafts);
            const box = $('#act-errors');
            if (errs.length) { box.innerHTML = errs.map(esc).join('<br>'); box.classList.remove('hidden'); return; }
            const plan = editablePlan();
            if (existing) {
                const idx = plan.activities.findIndex(x => x.id === existing.id);
                if (idx >= 0) plan.activities[idx] = drafts[0];
            } else {
                plan.activities.push(...drafts);
            }
            closeDialog();
            commit();
        });
        dlg.querySelectorAll('[data-dlg]').forEach(b => b.addEventListener('click', () => {
            const plan = editablePlan();
            if (b.dataset.dlg === 'delete') {
                plan.activities = plan.activities.filter(x => x.id !== existing.id);
                closeDialog();
                commit();
                toast(`Deleted “${existing.name}”.`);
            } else if (b.dataset.dlg === 'duplicate') {
                closeDialog();
                openActivityDialog(null, { name: existing.name, categoryId: existing.categoryId, day: (existing.day + 1) % 7, start: existing.start, end: existing.end, classification: existing.classification, google: !!existing.google });
            }
        }));
        update();
        showDialog();
        if (!existing) form.name.focus();
    }

    /* ── Category dialog ───────────────────────────────────── */

    function usageCount(catId) {
        let n = 0;
        Object.values(state.weeks).forEach(p => { n += p.activities.filter(a => a.categoryId === catId).length + (p.adjust[catId] ? 1 : 0); });
        state.scenarios.forEach(s => { n += s.plan.activities.filter(a => a.categoryId === catId).length + (s.plan.adjust[catId] ? 1 : 0); });
        return n;
    }

    function openCategoryDialog(existing) {
        const palette = ['#3987e5', '#d95926', '#199e70', '#c98500', '#d55181', '#9085e9', '#e66767', '#2fb3c9', '#8fbf3f'];
        const c = existing || { id: TB.uid('cat'), name: '', type: 'flexible', color: palette[state.categories.length % palette.length], min: null, target: null, max: null, athletic: false };
        const v = x => (x === null || x === undefined ? '' : H(x));
        const dlg = $('#dlg');
        dlg.innerHTML = `<form method="dialog" id="cat-form" novalidate>
            <div class="dlg-hd"><h2>${existing ? 'Edit category' : 'New category'}</h2><button type="button" class="btn ghost icon" data-close aria-label="Close">✕</button></div>
            <div class="dlg-body">
                <div class="row2" style="grid-template-columns:1fr auto">
                    <label class="field"><span>Name</span><input class="input" name="name" maxlength="40" value="${esc(c.name)}" autocomplete="off"></label>
                    <label class="field"><span>Color</span><input class="input" type="color" name="color" value="${c.color}" style="width:56px;padding:3px;height:38px"></label>
                </div>
                <div class="field"><span>Type</span><div class="seg-toggle">
                    <label><input type="radio" name="type" value="fixed"${c.type === 'fixed' ? ' checked' : ''}><span>Fixed commitment</span></label>
                    <label><input type="radio" name="type" value="flexible"${c.type === 'flexible' ? ' checked' : ''}><span>Flexible / discretionary</span></label>
                </div><span class="help" style="text-transform:none;letter-spacing:0;font-weight:400">Fixed time is subtracted from 168 to get discretionary hours. Individual activities can override this.</span></div>
                <div class="row3">
                    <label class="field"><span>Minimum h</span><input class="input num" inputmode="decimal" name="min" value="${v(c.min)}" placeholder="—"></label>
                    <label class="field"><span>Target h</span><input class="input num" inputmode="decimal" name="target" value="${v(c.target)}" placeholder="—"></label>
                    <label class="field"><span>Maximum h</span><input class="input num" inputmode="decimal" name="max" value="${v(c.max)}" placeholder="—"></label>
                </div>
                <span class="help">All limits are optional weekly hours (decimals allowed, e.g. 7.5).</span>
                <label class="check"><input type="checkbox" name="athletic"${c.athletic ? ' checked' : ''}> Counts toward athletic hours (History)</label>
                <div class="errors hidden" id="cat-errors"></div>
            </div>
            <div class="dlg-ft">
                ${existing ? '<button type="button" class="btn danger" data-dlg="delete">Delete</button>' : ''}
                <span class="spacer"></span>
                <button type="button" class="btn ghost" data-close>Cancel</button>
                <button type="submit" class="btn primary">${existing ? 'Save' : 'Add category'}</button>
            </div>
        </form>`;
        const form = $('#cat-form');
        const num = s => (s.trim() === '' ? null : Number(s.trim()));
        form.addEventListener('submit', e => {
            e.preventDefault();
            const draft = {
                id: c.id, name: form.name.value.trim(), type: form.type.value, color: form.color.value,
                min: num(form.min.value), target: num(form.target.value), max: num(form.max.value), athletic: form.athletic.checked,
            };
            const errs = TB.validateCategory(draft, state.categories);
            ['min', 'target', 'max'].forEach(k => { if (draft[k] !== null && Number.isNaN(draft[k])) errs.push(`${k} must be a number.`); });
            if (errs.length) { const box = $('#cat-errors'); box.innerHTML = [...new Set(errs)].map(esc).join('<br>'); box.classList.remove('hidden'); return; }
            const clean = TB.sanitizeCategory(draft);
            const idx = state.categories.findIndex(x => x.id === c.id);
            if (idx >= 0) state.categories[idx] = clean; else state.categories.push(clean);
            closeDialog();
            commit();
        });
        const del = dlg.querySelector('[data-dlg=delete]');
        if (del) del.addEventListener('click', () => {
            const n = usageCount(c.id);
            if (!confirm(`Delete “${c.name}”?${n ? `\n\nThis also removes ${n} activit${n === 1 ? 'y/budget entry' : 'ies/budget entries'} using it across all weeks and scenarios.` : ''}`)) return;
            const strip = p => { p.activities = p.activities.filter(a => a.categoryId !== c.id); delete p.adjust[c.id]; };
            Object.values(state.weeks).forEach(strip);
            state.scenarios.forEach(s => strip(s.plan));
            state.categories = state.categories.filter(x => x.id !== c.id);
            closeDialog();
            commit();
        });
        showDialog();
        if (!existing) form.name.focus();
    }

    /* ── Google Calendar connection dialog (Apps Script bridge) ── */

    function openGcalDialog() {
        if (!window.GCal) return;
        const current = window.GCal.bridge();
        const dlg = $('#dlg');
        dlg.innerHTML = `<form method="dialog" id="gcal-form" novalidate>
            <div class="dlg-hd"><h2>Google Calendar</h2><button type="button" class="btn ghost icon" data-close aria-label="Close">✕</button></div>
            <div class="dlg-body">
                <p class="help">Shows your Google Calendar events on the schedule, read only. Paste the <b>Web app URL</b> and the <b>key</b> from your TimeBudget Apps Script (setup steps are in <a href="https://github.com/Dannyjcl/weekly-planner/blob/main/apps-script/Code.gs" target="_blank" rel="noopener noreferrer">apps-script/Code.gs</a>). It’s saved to your account, so your other devices connect too.</p>
                <label class="field"><span>Web app URL</span><input class="input" name="url" inputmode="url" autocomplete="off" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec" value="${esc(current ? current.url : '')}"></label>
                <label class="field"><span>Key</span><input class="input" name="key" type="password" autocomplete="off" spellcheck="false" placeholder="${current ? 'Saved. Paste again only to change it' : 'The KEY you set in the script'}"></label>
                <p class="gc-msg" id="gcal-err" role="alert"></p>
            </div>
            <div class="dlg-ft">
                ${current ? '<button type="button" class="btn ghost" data-dlg="gcal-off">Disconnect</button>' : ''}
                <span class="spacer"></span>
                <button type="button" class="btn ghost" data-close>Cancel</button>
                <button type="submit" class="btn primary">${current ? 'Save' : 'Connect'}</button>
            </div>
        </form>`;
        const form = $('#gcal-form');
        const err = $('#gcal-err');
        form.addEventListener('submit', async e => {
            e.preventDefault();
            const btn = form.querySelector('[type=submit]');
            const key = form.key.value.trim() || (current ? null : '');
            if (current && key === null && form.url.value.trim() === current.url) { closeDialog(); return; }
            if (key === null) { err.textContent = 'Paste the key too when you change the URL.'; return; }
            btn.disabled = true; btn.textContent = 'Checking…'; err.textContent = '';
            const msg = await window.GCal.setBridge(form.url.value, key);
            btn.disabled = false; btn.textContent = current ? 'Save' : 'Connect';
            if (msg) { err.textContent = msg; return; }
            closeDialog();
            toast('Google Calendar connected.');
            pushToGoogle(true);
        });
        const off = form.querySelector('[data-dlg="gcal-off"]');
        if (off) off.addEventListener('click', () => {
            if (!confirm('Stop showing Google Calendar on all your devices?\n\nYour calendar isn’t changed, and you can paste the URL and key again any time.')) return;
            window.GCal.clearBridge();
            closeDialog();
            toast('Google Calendar disconnected.');
        });
        showDialog();
        (current ? form.key : form.url).focus();
    }

    /* ── Dialog, tooltip, toast ────────────────────────────── */

    function showDialog() {
        const dlg = $('#dlg');
        dlg.querySelectorAll('[data-close]').forEach(b => b.addEventListener('click', closeDialog));
        if (!dlg.open) dlg.showModal();
    }

    function closeDialog() {
        const dlg = $('#dlg');
        if (dlg.open) dlg.close();
    }

    function showTip(html, x, y, isHtml) {
        const tip = $('#tooltip');
        if (isHtml) tip.innerHTML = html;
        else tip.innerHTML = esc(html).replace(/\n/g, '<br>').replace(/^([^·<]+)·/, '<b>$1</b>');
        tip.classList.remove('hidden');
        const r = tip.getBoundingClientRect();
        let left = x + 14;
        let top = y + 14;
        if (left + r.width > window.innerWidth - 8) left = x - r.width - 14;
        if (top + r.height > window.innerHeight - 8) top = y - r.height - 14;
        tip.style.left = Math.max(8, left) + 'px';
        tip.style.top = Math.max(8, top) + 'px';
    }

    function hideTip() { $('#tooltip').classList.add('hidden'); }

    let toastTimer;
    function toast(msg) {
        let el = $('.toast');
        if (!el) { el = document.createElement('div'); el.className = 'toast'; el.setAttribute('role', 'status'); document.body.appendChild(el); }
        el.textContent = msg;
        clearTimeout(toastTimer);
        toastTimer = setTimeout(() => el.remove(), 2600);
    }

    /* ── Events ────────────────────────────────────────────── */

    function parseHours(str) {
        const s = String(str).trim();
        if (s === '' || s === '-' || s === '.' || s === '-.') return { empty: true };
        if (!/^-?\d*\.?\d+$|^-?\d+\.$/.test(s)) return { invalid: true };
        return { value: Number(s) };
    }

    const actions = {
        'week-prev': () => { ui.week = TB.shiftWeek(ui.week, -1); ui.miniMonth = null; render(); },
        'week-next': () => { ui.week = TB.shiftWeek(ui.week, 1); ui.miniMonth = null; render(); },
        'week-today': () => { ui.week = TB.weekKey(new Date()); ui.agendaDay = todayIdx; ui.miniMonth = null; render(); },
        'day-step': el => {
            let d = ui.agendaDay + Number(el.dataset.step);
            if (d < 0) { ui.week = TB.shiftWeek(ui.week, -1); d = 6; }
            else if (d > 6) { ui.week = TB.shiftWeek(ui.week, 1); d = 0; }
            ui.agendaDay = d; ui.miniMonth = null; render();
        },
        'pick-date': el => {
            const [yy, mm, dd] = el.dataset.date.split('-').map(Number);
            const d = new Date(yy, mm - 1, dd);
            ui.week = TB.weekKey(d);
            ui.agendaDay = (d.getDay() + 6) % 7;
            ui.miniMonth = null;
            if (ui.tab !== 'overview' && ui.tab !== 'schedule') { ui.tab = 'schedule'; save(); }
            render();
        },
        'mini-month': el => {
            const sel = dayDate(ui.agendaDay);
            const m = ui.miniMonth || new Date(sel.getFullYear(), sel.getMonth(), 1);
            ui.miniMonth = new Date(m.getFullYear(), m.getMonth() + Number(el.dataset.step), 1);
            renderMiniCal();
        },
        'sched-view': el => { ui.view = el.dataset.view === 'day' ? 'day' : 'week'; calResetScroll = true; save(); render(); },
        'toggle-sleep': () => { ui.showSleep = !ui.showSleep; calResetScroll = true; save(); render(); },
        'goto-week': el => { ui.week = el.dataset.week; ui.plan = 'base'; ui.tab = 'overview'; render(); },
        'copy-week': el => { state.weeks[ui.week] = TB.clone(state.weeks[el.dataset.from]); commit(); toast('Copied. Adjust anything that changes this week.'); },
        'start-empty': () => { state.weeks[ui.week] = TB.emptyPlan(); commit(); },
        'clear-week': () => {
            if (!confirm('Clear every activity and unscheduled hour from this week?')) return;
            state.weeks[ui.week] = TB.emptyPlan(); state.meta.demoNotice = false; commit();
        },
        'dismiss-demo': () => { state.meta.demoNotice = false; commit(); },
        'exit-scenario': () => { ui.plan = 'base'; render(); },
        'open-scenario': el => { ui.plan = el.dataset.id; ui.tab = 'overview'; render(); },
        'goto-compare': el => { ui.compareId = el.dataset.id; ui.tab = 'scenarios'; render(); },
        'compare': el => { ui.compareId = el.dataset.id; render(); },
        'create-scenario': el => {
            const name = el.dataset.name || ($('#scen-name') ? $('#scen-name').value : '');
            const s = createScenario(name);
            if (s) { commit(); toast(`Created “${s.name}” from ${weekTitle(ui.week).toLowerCase()}. Edit hours in the table or open it.`); }
        },
        'rename-scenario': el => {
            const s = state.scenarios.find(x => x.id === el.dataset.id);
            const name = prompt('Rename scenario', s.name);
            if (name && name.trim()) { s.name = name.trim().slice(0, 40); commit(); }
        },
        'apply-scenario': el => {
            const s = state.scenarios.find(x => x.id === el.dataset.id);
            if (!confirm(`Replace ${weekTitle(ui.week).toLowerCase()}'s base plan with “${s.name}”? The scenario is kept.`)) return;
            state.weeks[ui.week] = TB.clone(s.plan); commit(); toast('Base week updated from scenario.');
        },
        'delete-scenario': el => {
            const s = state.scenarios.find(x => x.id === el.dataset.id);
            if (!confirm(`Delete scenario “${s.name}”? Your base week is not affected.`)) return;
            state.scenarios = state.scenarios.filter(x => x.id !== s.id);
            if (ui.plan === s.id) ui.plan = 'base';
            commit();
        },
        'new-act': () => openActivityDialog(null),
        'edit-act': el => { const a = findActivity(el.dataset.id); if (a) openActivityDialog(a); },
        'agenda-day': el => { ui.agendaDay = Number(el.dataset.day); ui.miniMonth = null; render(); },
        'gcal-connect': () => { if (window.GCal) window.GCal.connect(); },
        'gcal-setup': () => openGcalDialog(),
        'gcal-refresh': () => { if (window.GCal) window.GCal.refresh(ui.week); },
        'gcal-disconnect': () => { if (window.GCal) window.GCal.disconnect(); },
        'add-task': () => {
            const inp = $('#task-new');
            const text = inp ? inp.value.trim() : '';
            if (!text) { if (inp) inp.focus(); return; }
            const tasks = loadTasks(ui.agendaDay);
            tasks.push({ text, done: false });
            inp.value = '';
            saveTasks(ui.agendaDay, tasks);
            render();
        },
        'toggle-task': el => {
            const tasks = loadTasks(ui.agendaDay);
            const t = tasks[Number(el.dataset.i)];
            if (!t) return;
            t.done = !t.done;
            saveTasks(ui.agendaDay, tasks);
            render();
        },
        'remove-task': el => {
            const tasks = loadTasks(ui.agendaDay);
            tasks.splice(Number(el.dataset.i), 1);
            saveTasks(ui.agendaDay, tasks);
            render();
        },
        'new-cat': () => openCategoryDialog(null),
        'edit-cat': el => openCategoryDialog(cat(el.dataset.id)),
        'wi-add': () => { const f = state.categories.find(c => c.type === 'flexible') || state.categories[0]; ui.whatif.push({ categoryId: f.id, op: 'add', hours: 1 }); render(); },
        'wi-remove': el => { ui.whatif.splice(Number(el.dataset.i), 1); render(); },
        'wi-reset': () => { ui.whatif = defaultWhatIf(); render(); },
        'wi-preset': el => { ui.whatif = [{ categoryId: el.dataset.cat, op: el.dataset.op, hours: Number(el.dataset.hours) }]; render(); },
        'wi-save': () => {
            const valid = validWhatIf();
            const r = TB.whatIf(activePlan() || TB.emptyPlan(), state.categories, valid);
            const label = valid.map(w => `${w.op === 'set' ? '=' : w.op === 'add' ? '+' : '−'}${H(Number(w.hours))} ${cat(w.categoryId).name}`).join(', ');
            const s = createScenario('What-if: ' + label, r.plan);
            if (s) { commit(); toast(`Saved as scenario “${s.name}”.`); }
        },
        'toggle-series': el => {
            const id = el.dataset.id;
            ui.series = ui.series.includes(id) ? ui.series.filter(x => x !== id) : [...ui.series, id];
            save(); render();
        },
        'sample-history': () => { loadSampleHistory(); commit(); },
        'export': () => {
            const blob = new Blob([JSON.stringify(state, null, 2)], { type: 'application/json' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `timebudget-${TB.weekKey(new Date())}.json`;
            a.click();
            setTimeout(() => URL.revokeObjectURL(a.href), 1000);
        },
        'import': () => $('#import-file').click(),
        'reset': () => {
            const choice = prompt('Type DEMO to restore the demo week, or ERASE to delete all TimeBudget data in this browser.');
            if (!choice) return;
            if (choice.trim().toUpperCase() === 'ERASE') {
                state = { version: 1, categories: TB.defaultCategories(), weeks: {}, scenarios: [], meta: { demoNotice: false } };
            } else if (choice.trim().toUpperCase() === 'DEMO') {
                state = { version: 1, categories: TB.defaultCategories(), weeks: { [TB.weekKey(new Date())]: TB.demoPlan() }, scenarios: [], meta: { demoNotice: true } };
                ui.week = TB.weekKey(new Date());
            } else return;
            ui.plan = 'base'; ui.whatif = null;
            commit();
        },
    };

    function bind() {
        document.addEventListener('click', e => {
            const tab = e.target.closest('button[data-tab]');
            if (tab) { ui.tab = tab.dataset.tab; save(); render(); window.scrollTo(0, 0); return; }
            const go = e.target.closest('[data-tab-go]');
            if (go) { ui.tab = go.dataset.tabGo; save(); render(); window.scrollTo(0, 0); return; }
            const el = e.target.closest('[data-action]');
            if (el && actions[el.dataset.action] && !el.disabled) { actions[el.dataset.action](el); return; }
            if (e.target.closest('.gcal')) return;      // Google event: read-only (its link opens Google Calendar)
            const day = e.target.closest('.cal-day');
            if (day) {
                const y = e.clientY - day.getBoundingClientRect().top;
                const start = Math.min(23 * 60, Math.max(0, calRange.start + Math.floor(y / hourPx * 2) * 30));
                openActivityDialog(null, { day: Number(day.dataset.day), start, end: start + 60 });
            }
        });

        $('#plan-select').addEventListener('change', e => {
            if (e.target.value === '__new') { ui.tab = 'scenarios'; e.target.value = ui.plan; render(); const n = $('#scen-name'); if (n) n.focus(); return; }
            ui.plan = e.target.value;
            render();
        });

        document.addEventListener('input', e => {
            const el = e.target;
            const kind = el.dataset && el.dataset.input;
            if (!kind) return;
            if (kind === 'adjust' || kind === 'scen-hours') {
                const p = parseHours(el.value);
                el.style.borderColor = p.invalid ? 'var(--bad)' : '';
                if (p.invalid) return;
                if (kind === 'adjust') {
                    const v = p.empty ? 0 : p.value;
                    if (Math.abs(v) > 168) { el.style.borderColor = 'var(--bad)'; return; }
                    const plan = editablePlan();
                    if (TB.round2(v) === 0) delete plan.adjust[el.dataset.cat]; else plan.adjust[el.dataset.cat] = TB.round2(v);
                } else {
                    if (p.empty) return;
                    if (p.value < 0 || p.value > 168) { el.style.borderColor = 'var(--bad)'; return; }
                    const s = state.scenarios.find(x => x.id === el.dataset.scen);
                    if (s) setCategoryTotal(s.plan, el.dataset.cat, p.value);
                }
                commit();
            } else if (kind === 'note') {
                // Notes save as you type, without a re-render (keeps the caret where it is).
                saveNote(ui.agendaDay, el.value);
                const st = $('#note-state');
                if (st) st.textContent = el.value.trim() ? 'Saved' : '';
            } else if (kind === 'wi-hours') {
                ui.whatif[Number(el.dataset.i)].hours = el.value.trim();
                const n = Number(el.value);
                el.style.borderColor = el.value.trim() === '' || !Number.isFinite(n) || n < 0 || n > 168 ? 'var(--bad)' : '';
                render();
            }
        });

        document.addEventListener('change', e => {
            const el = e.target;
            const kind = el.dataset && el.dataset.input;
            if (kind === 'wi-op') { ui.whatif[Number(el.dataset.i)].op = el.value; render(); }
            else if (kind === 'wi-cat') { ui.whatif[Number(el.dataset.i)].categoryId = el.value; render(); }
            else if (kind === 'compare-select') { ui.compareId = el.value; render(); }
        });

        document.addEventListener('keydown', e => {
            if (e.key === 'Enter' && e.target.id === 'scen-name') actions['create-scenario'](e.target);
            if (e.key === 'Enter' && e.target.id === 'task-new') actions['add-task'](e.target);
            if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[role=button][data-action]')) {
                e.preventDefault();
                actions[e.target.dataset.action](e.target);
            }
        });

        $('#import-file').addEventListener('change', e => {
            const file = e.target.files[0];
            if (!file) return;
            const reader = new FileReader();
            reader.onload = () => {
                try {
                    const raw = JSON.parse(reader.result);
                    const clean = TB.sanitizeState(raw);
                    if (!clean.categories.length) throw new Error('no categories');
                    if (!confirm(`Import ${clean.categories.length} categories, ${Object.keys(clean.weeks).length} weeks and ${clean.scenarios.length} scenarios? This replaces your current data.`)) return;
                    state = Object.assign(clean, { meta: { demoNotice: false } });
                    ui.plan = 'base';
                    commit();
                    toast('Imported.');
                } catch (err) {
                    toast('That file is not a valid TimeBudget export.');
                }
                e.target.value = '';
            };
            reader.readAsText(file);
        });

        // Hover tooltips for any element carrying data-tip.
        document.addEventListener('mouseover', e => {
            const t = e.target.closest('[data-tip]');
            if (t) showTip(t.dataset.tip, e.clientX, e.clientY);
        });
        document.addEventListener('mousemove', e => {
            const t = e.target.closest('[data-tip]');
            if (t) showTip(t.dataset.tip, e.clientX, e.clientY);
        });
        document.addEventListener('mouseout', e => {
            if (e.target.closest('[data-tip]') && !(e.relatedTarget && e.relatedTarget.closest && e.relatedTarget.closest('[data-tip]'))) hideTip();
        });
        window.addEventListener('scroll', hideTip, { passive: true });

        // Schedule on a laptop/monitor: the page doesn't scroll, so a wheel/trackpad scroll anywhere outside the
        // side panel (header, toolbar, banners) moves the calendar. No more hunting for the right spot.
        window.addEventListener('wheel', e => {
            if (ui.tab !== 'schedule' || !fixedSchedule() || e.ctrlKey) return;
            if (e.target.closest('.sched-rail, .cal-scroll, .sidebar, dialog, select, textarea')) return;
            const sc = $('.cal-scroll');
            if (!sc || sc.scrollHeight <= sc.clientHeight) return;
            sc.scrollTop += e.deltaMode === 1 ? e.deltaY * 32 : e.deltaY;
            e.preventDefault();
        }, { passive: false });

        // Re-fit the calendar to the window; keep the "now" line moving.
        let resizeTimer = null;
        window.addEventListener('resize', () => {
            clearTimeout(resizeTimer);
            resizeTimer = setTimeout(() => { if (ui.tab === 'schedule') { calTop = null; render(); } }, 150);
        });
        setInterval(() => {
            const line = $('[data-now]');
            if (!line) return;
            const d = new Date();
            line.style.top = ((d.getHours() * 60 + d.getMinutes() - calRange.start) / 60 * hourPx) + 'px';
        }, 60000);

        // Keep "today" fresh if the tab stays open across midnight/weeks.
        window.addEventListener('storage', ev => {
            if (ev.key === STORE_KEY) { loadState(); render(); }
            else if (ev.key && ev.key.startsWith('planner-') && (ui.tab === 'schedule' || ui.tab === 'overview')) render();   // tasks/notes edited in another tab
        });
    }

    /* ── Cloud sync hooks (used by js/planner-sync.js) ──────── */

    // Another device changed the data: reload state and redraw.
    window.plannerReload = () => { loadState(); render(); pushToGoogle(); };

    // Google Calendar events arrived (or connection changed): redraw the schedule.
    if (window.GCal) window.GCal.onChange(() => { if (ui.tab === 'schedule') render(); });

    loadState();
    bind();
    render();
    pushToGoogle();
})();
