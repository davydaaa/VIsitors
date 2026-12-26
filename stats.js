'use strict';
// Розрахунок статистики продажів із бази: по днях, фільмах, кінотеатрах, форматах і годинах.
// «Продано» = кількість проданих квитків на сеанси цього дня (останній відомий знімок сеансу).

const OV_RE = /\s*\(?\s*мовою\s+оригіналу\s*\)?\s*$/i;
const cleanTitle = (name) => String(name || '').replace(OV_RE, '').trim();
const isOriginal = (name) => OV_RE.test(String(name || ''));

const FORMATS = [
    { key: '2d', label: '2D' },
    { key: '3d', label: '3D' },
    { key: 'imax', label: 'IMAX' },
    { key: '4dx', label: '4DX' },
    { key: 'relux', label: "RE'LUX" }
];
const FORMAT_KEYS = FORMATS.map(f => f.key);

// Формат сеансу: за назвою залу (IMAX / 4DX / LUX), інакше за 2D/3D
function formatOf(row) {
    const hall = row.hall || '';
    if (/IMAX/i.test(hall)) return 'imax';
    if (/4DX/i.test(hall)) return '4dx';
    if (/LUX/i.test(hall)) return 'relux';
    if (/3D/i.test(row.dimension || '')) return '3d';
    return '2d';
}

const hourFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', hourCycle: 'h23' });
const kyivHour = (ms) => Number(hourFmt.format(new Date(ms)));

const DAY_MS = 86400000;
const toDay = (ms) => new Date(ms).toISOString().slice(0, 10);
const dayMs = (day) => Date.parse(day + 'T00:00:00Z');
const addDays = (day, n) => toDay(dayMs(day) + n * DAY_MS);
function enumerateDays(from, to) {
    const out = [];
    for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
    return out;
}

function makeFilter({ movie, format, ov }) {
    return (r) => {
        if (movie && cleanTitle(r.movie) !== movie) return false;
        if (format && formatOf(r) !== format) return false;
        if (ov && !isOriginal(r.movie)) return false;
        return true;
    };
}

// cinemas: [{ id, city, name }], store: див. db.js
function buildStats({ store, cinemas, from, to, ids, movie = '', format = '', ov = false, nowMs = Date.now() }) {
    const pass = makeFilter({ movie, format, ov });
    const nameOf = Object.fromEntries(cinemas.map(c => [c.id, c.name]));
    const days = enumerateDays(from, to);
    const rows = store.statsRows(from, to, ids).filter(pass);

    const byDay = new Map(days.map(d => [d, { sold: 0, sessions: 0 }]));
    const byDayCinema = new Map(ids.map(id => [id, new Map(days.map(d => [d, { sold: 0, sessions: 0 }]))]));
    const movies = new Map(), cin = new Map(), fmt = new Map();
    const hours = new Array(24).fill(0);
    let sold = 0, sessions = 0;

    for (const r of rows) {
        const add = (m, key) => {
            const o = m.get(key) || { sold: 0, sessions: 0 };
            o.sold += r.sold; o.sessions += 1; m.set(key, o);
        };
        const d = byDay.get(r.day); if (!d) continue;
        d.sold += r.sold; d.sessions += 1;
        const dc = byDayCinema.get(r.cinema)?.get(r.day); if (dc) { dc.sold += r.sold; dc.sessions += 1; }
        add(movies, cleanTitle(r.movie));
        add(cin, r.cinema);
        add(fmt, formatOf(r));
        hours[kyivHour(r.start_ms)] += r.sold;
        sold += r.sold; sessions += 1;
    }

    const share = (v) => (sold > 0 ? Math.round((v / sold) * 1000) / 10 : 0);
    const list = (m, extra) => [...m.entries()]
        .map(([key, v]) => ({ ...extra(key), sold: v.sold, sessions: v.sessions, share: share(v.sold) }))
        .sort((a, b) => b.sold - a.sold);

    // Порівняння з попереднім періодом такої ж довжини. Поточний (незавершений) день не враховуємо,
    // інакше зранку «падіння» було б завжди.
    const today = toDay(nowMs);
    const basisTo = to >= today ? addDays(today, -1) : to;
    let delta = null;
    if (basisTo >= from) {
        const basisDays = enumerateDays(from, basisTo);
        const cur = basisDays.reduce((s, d) => s + byDay.get(d).sold, 0);
        const m = basisDays.length;
        const prevRows = store.statsRows(addDays(from, -m), addDays(from, -1), ids).filter(pass);
        const prev = prevRows.reduce((s, r) => s + r.sold, 0);
        if (prevRows.length > 0 && prev > 0) {
            delta = { pct: Math.round(((cur - prev) / prev) * 1000) / 10, days: m, withoutToday: to >= today };
        }
    }

    const cov = store.coverage();
    return {
        from, to, days, today,
        cinemas: ids,
        totals: { sold, sessions, avg: sessions ? Math.round((sold / sessions) * 10) / 10 : 0, delta },
        byDay: days.map(d => ({ day: d, ...byDay.get(d) })),
        byDayCinema: Object.fromEntries(ids.map(id => [id, days.map(d => ({ day: d, ...byDayCinema.get(id).get(d) }))])),
        movies: list(movies, (k) => ({ movie: k })).slice(0, 60),
        moviesTotal: movies.size,
        cinemasBreakdown: list(cin, (k) => ({ id: k, name: nameOf[k] || k })),
        formats: FORMATS.map(f => ({ key: f.key, label: f.label, sold: fmt.get(f.key)?.sold || 0, sessions: fmt.get(f.key)?.sessions || 0, share: share(fmt.get(f.key)?.sold || 0) }))
            .filter(f => f.sessions > 0).sort((a, b) => b.sold - a.sold),
        hours: hours.map((v, h) => ({ hour: h, sold: v })),
        coverage: { firstDay: cov.firstDay, lastDay: cov.lastDay, includesToday: to >= today }
    };
}

module.exports = { buildStats, cleanTitle, isOriginal, formatOf, FORMATS, FORMAT_KEYS, addDays, enumerateDays, toDay };
