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
// Прокатний тиждень: четвер — середа
const rentalStart = (day) => addDays(day, -((new Date(dayMs(day)).getUTCDay() - 4 + 7) % 7));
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
function buildStats({ store, cinemas, from, to, ids, movie = '', format = '', ov = false, cmp = '', nowMs = Date.now() }) {
    const pass = makeFilter({ movie, format, ov });
    const nameOf = Object.fromEntries(cinemas.map(c => [c.id, c.name]));
    const days = enumerateDays(from, to);
    const rows = store.statsRows(from, to, ids).filter(pass);

    const blank = () => ({ sold: 0, sessions: 0, seats: 0, soldSeated: 0 });
    const byDay = new Map(days.map(d => [d, blank()]));
    const byDayCinema = new Map(ids.map(id => [id, new Map(days.map(d => [d, blank()]))]));
    const movies = new Map(), cin = new Map(), fmt = new Map(), halls = new Map();
    const hours = Array.from({ length: 24 }, blank);
    const capOf = store.hallCapacity();
    // Заповненість = продано / усі місця, але лише по сеансах, де місткість відома
    const addTo = (o, r, cap) => {
        o.sold += r.sold; o.sessions += 1;
        if (cap > 0) { o.seats += cap; o.soldSeated += Math.min(r.sold, cap); }
    };
    const fillOf = (o) => (o.seats > 0 ? Math.round((o.soldSeated / o.seats) * 1000) / 10 : null);
    const total = blank();

    const sessionList = [];
    for (const r of rows) {
        const cap = r.seats || capOf.get(r.cinema + '|' + r.hall) || 0;
        const add = (m, key) => {
            const o = m.get(key) || blank();
            addTo(o, r, cap); m.set(key, o);
        };
        const d = byDay.get(r.day); if (!d) continue;
        addTo(d, r, cap);
        const dc = byDayCinema.get(r.cinema)?.get(r.day); if (dc) addTo(dc, r, cap);
        add(movies, cleanTitle(r.movie));
        add(cin, r.cinema);
        add(fmt, formatOf(r));
        if (ids.length === 1) add(halls, r.hall || 'Невідомо');
        addTo(hours[kyivHour(r.start_ms)], r, cap);
        addTo(total, r, cap);
        if (movie) {
            sessionList.push({
                startMs: r.start_ms, cinema: r.cinema, cinemaName: nameOf[r.cinema] || r.cinema, hall: r.hall || '',
                format: formatOf(r), ov: isOriginal(r.movie), sold: r.sold, seats: cap || null,
                fill: cap > 0 ? Math.round((Math.min(r.sold, cap) / cap) * 1000) / 10 : null
            });
        }
    }
    const sold = total.sold, sessions = total.sessions;

    const share = (v) => (sold > 0 ? Math.round((v / sold) * 1000) / 10 : 0);
    const list = (m, extra) => [...m.entries()]
        .map(([key, v]) => ({ ...extra(key), sold: v.sold, sessions: v.sessions, share: share(v.sold), fill: fillOf(v) }))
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
        // cmp — початок періоду для порівняння (для прокатного тижня: той самий тиждень раніше); інакше — попередній період такої ж довжини
        const pFrom = cmp || addDays(from, -m);
        const prevRows = store.statsRows(pFrom, addDays(pFrom, m - 1), ids).filter(pass);
        const prev = prevRows.reduce((s, r) => s + r.sold, 0);
        if (prevRows.length > 0 && prev > 0) {
            delta = { pct: Math.round(((cur - prev) / prev) * 1000) / 10, days: m, withoutToday: to >= today };
        }
    }

    const cov = store.coverage();
    const pub = (o) => ({ sold: o.sold, sessions: o.sessions, fill: fillOf(o) });
    return {
        from, to, days, today,
        cinemas: ids,
        totals: { sold, sessions, avg: sessions ? Math.round((sold / sessions) * 10) / 10 : 0, fill: fillOf(total), delta },
        byDay: days.map(d => ({ day: d, ...pub(byDay.get(d)) })),
        byDayCinema: Object.fromEntries(ids.map(id => [id, days.map(d => ({ day: d, ...pub(byDayCinema.get(id).get(d)) }))])),
        movies: list(movies, (k) => ({ movie: k })).slice(0, 60),
        moviesTotal: movies.size,
        sessionList: movie ? sessionList.sort((a, b) => b.sold - a.sold || b.startMs - a.startMs).slice(0, 500) : null,
        cinemasBreakdown: list(cin, (k) => ({ id: k, name: nameOf[k] || k })),
        formats: FORMATS.map(f => ({ key: f.key, label: f.label, sold: fmt.get(f.key)?.sold || 0, sessions: fmt.get(f.key)?.sessions || 0, share: share(fmt.get(f.key)?.sold || 0), fill: fmt.has(f.key) ? fillOf(fmt.get(f.key)) : null }))
            .filter(f => f.sessions > 0).sort((a, b) => b.sold - a.sold),
        // зали — лише для одного кінотеатру (у різних кінотеатрах назви залів повторюються)
        halls: ids.length === 1 ? list(halls, (k) => ({ hall: k, seats: capOf.get(ids[0] + '|' + k) || null })) : null,
        hours: hours.map((v, h) => ({ hour: h, sold: v.sold, sessions: v.sessions, fill: fillOf(v) })),
        coverage: { firstDay: cov.firstDay, lastDay: cov.lastDay, includesToday: to >= today }
    };
}

// Рекорди за весь час, що є в базі (не залежать від вибраного періоду, але враховують кінотеатри й фільтри)
function buildRecords({ store, cinemas, ids, movie = '', format = '', ov = false, nowMs = Date.now() }) {
    const nameOf = Object.fromEntries(cinemas.map(c => [c.id, c.name]));
    const first = store.coverage().firstDay;
    const today = toDay(nowMs);
    const rows = first ? store.statsRows(first, today, ids).filter(makeFilter({ movie, format, ov })) : [];
    const days = new Map(), weeks = new Map(), films = new Map(), cinDays = new Map();
    const add = (m, key, r, extra) => {
        let o = m.get(key);
        if (!o) m.set(key, o = { ...extra, sold: 0, sessions: 0 });
        o.sold += r.sold; o.sessions += 1;
    };
    for (const r of rows) {
        const week = rentalStart(r.day), film = cleanTitle(r.movie);
        add(days, r.day, r, { day: r.day });
        add(weeks, week, r, { from: week, to: addDays(week, 6) });
        add(films, film, r, { movie: film });
        add(cinDays, r.cinema + '|' + r.day, r, { cinema: r.cinema, name: nameOf[r.cinema] || r.cinema, day: r.day });
    }
    const best = (m) => {
        let top = null;
        for (const o of m.values()) if (o.sold > 0 && (!top || o.sold > top.sold)) top = o;
        return top;
    };
    return {
        day: best(days),
        cinemaDay: ids.length > 1 ? best(cinDays) : null,      // для одного кінотеатру збігався б із найкращим днем
        week: best(weeks),
        movie: movie ? null : best(films)
    };
}

module.exports = { buildStats, buildRecords, rentalStart, cleanTitle, isOriginal, formatOf, FORMATS, FORMAT_KEYS, addDays, enumerateDays, toDay };
