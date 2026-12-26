'use strict';
// Збирач даних: сам, у фоні, опитує кінотеатри й складає кількість квитків у базу.
// Також обслуговує кнопку «Оновити» (примусове оновлення одного кінотеатру на одну дату).

const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const CFG = {
    TICK_MS: 30 * 1000,               // як часто збирач перевіряє, чи є що опитувати
    CATALOG_EVERY_MS: 30 * MIN,       // як часто оновлювати список сеансів кінотеатру
    CATALOG_RETRY_MS: 5 * MIN,        // повтор після помилки каталогу
    HORIZON_MS: 48 * HOUR,            // сеанси далі ніж за 48 год не опитуємо
    FINAL_AFTER_MS: 5 * MIN,          // останній знімок — через 5 хв після початку сеансу
    FRESH_GRACE_MS: 10 * MIN,         // скільки сеанс ще вважається «актуальним» після початку (режим «Від поточного часу»)
    GIVE_UP_AFTER_MS: 12 * HOUR,      // давні сеанси без даних більше не чіпаємо
    MAX_FAILS: 6,                     // після стількох помилок підряд сеанс залишаємо в спокої
    RETENTION_DAYS: 90,               // скільки днів зберігати історію (≈ 25 МБ на 90 днів)
    BG_GAP_MS: 450,                   // мін. пауза між фоновими запитами (до ~2 запитів/с)
    MANUAL_GAP_MS: 120,               // мін. пауза між запитами при ручному оновленні
    MANUAL_CONCURRENCY: 4,
    MANUAL_COOLDOWN_MS: 60 * 1000,    // той самий кінотеатр+дату вручну не частіше ніж раз на хвилину
    EMPTY_DAY_COOLDOWN_MS: 10 * MIN,  // порожній день повторно перевіряємо не частіше ніж раз на 10 хв
    MANUAL_BUDGET_PER_MIN: 12,        // загальний ліміт ручних оновлень на хвилину
    MAX_PER_TICK: 60,
    PAUSE_AFTER_ERRORS: 8,            // стільки мережевих помилок підряд — пауза
    PAUSE_MS: 10 * MIN,
    WINDOW_FROM_MIN: 8 * 60,          // збираємо з 08:00 ...
    WINDOW_TO_MIN: 30                 // ... до 00:30 за київським часом, вночі пауза
};

const kyivFmt = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const hhmmFmt = new Intl.DateTimeFormat('uk-UA', { timeZone: 'Europe/Kyiv', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

function kyivMinutes(ms) {
    const p = Object.fromEntries(kyivFmt.formatToParts(new Date(ms)).map(x => [x.type, x.value]));
    return Number(p.hour) * 60 + Number(p.minute);
}
const hhmm = (ms) => hhmmFmt.format(new Date(ms));

function inCollectWindow(ms, cfg = CFG) {
    const m = kyivMinutes(ms);
    return m >= cfg.WINDOW_FROM_MIN || m <= cfg.WINDOW_TO_MIN;
}

// Коли опитати сеанс наступного разу. Чим ближче початок — тим частіше.
function nextPollTime(startMs, nowMs, cfg = CFG) {
    const mins = (startMs - nowMs) / MIN;
    if (startMs - nowMs > cfg.HORIZON_MS) return startMs - cfg.HORIZON_MS;   // чекаємо, поки сеанс потрапить у горизонт
    const interval = mins > 24 * 60 ? 360 : mins > 300 ? 120 : mins > 90 ? 30 : 10;
    return Math.min(nowMs + interval * MIN, startMs + cfg.FINAL_AFTER_MS);
}

// Перше опитування нового сеансу: одразу (якщо він у горизонті) або коли потрапить у горизонт
const firstPollTime = (startMs, nowMs, cfg = CFG) => Math.max(nowMs, startMs - cfg.HORIZON_MS);

function createGate() {                       // рівномірно розставляє старти запитів
    let nextAt = 0;
    let chain = Promise.resolve();
    return (gapMs) => {
        const ticket = chain.then(async () => {
            const wait = Math.max(0, nextAt - Date.now());
            if (wait) await new Promise(r => setTimeout(r, wait));
            nextAt = Date.now() + gapMs;
        });
        chain = ticket.catch(() => {});
        return ticket;
    };
}

async function pool(items, concurrency, worker) {
    let i = 0;
    const runners = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
        while (i < items.length) { const item = items[i++]; await worker(item); }
    });
    await Promise.all(runners);
}

function createCollector({ store, api, cinemas, clock = () => Date.now(), log = console, cfg = CFG }) {
    const gate = createGate();
    let busy = false;
    let timer = null;
    let netErrors = 0;
    let pausedUntil = 0;
    let lastTickMs = 0;
    const lastAttempt = new Map();       // `${cinema}_${day}` -> час останньої спроби оновлення
    const inflight = new Map();          // `${cinema}_${day}` -> Promise
    const manualLog = [];                // часи ручних оновлень (для загального ліміту)

    function netOk() { netErrors = 0; }
    function netFail(err, what) {
        netErrors++;
        log.error(`[збирач] помилка (${what}): ${err.message || err}`);
        if (netErrors >= cfg.PAUSE_AFTER_ERRORS) {
            pausedUntil = clock() + cfg.PAUSE_MS;
            netErrors = 0;
            log.error(`[збирач] забагато помилок підряд — пауза ${cfg.PAUSE_MS / MIN} хв`);
        }
    }

    // ---- каталог: список сеансів кінотеатру на діапазон днів (UTC-дати) ----
    async function refreshCatalog(cinema, fromDay, toDay, gap) {
        await gate(gap);
        const nowMs = clock();
        let items;
        try {
            items = await api.fetchCatalog(cinema, fromDay, toDay);
            netOk();
        } catch (e) {
            netFail(e, `каталог ${cinema}`);
            store.setCatalogError(cinema, nowMs, nowMs + cfg.CATALOG_RETRY_MS, e.message || e);
            throw e;
        }
        const prepared = items.map(it => ({ ...it, nextPoll: firstPollTime(it.startMs, nowMs, cfg) }));
        const res = store.upsertCatalog(cinema, prepared, fromDay, toDay, nowMs);
        if (res.suspicious) log.warn(`[збирач] ${cinema}: порожня відповідь каталогу, старі сеанси не видаляю`);
        store.setCatalogOk(cinema, nowMs, nowMs + cfg.CATALOG_EVERY_MS);
        return prepared.length;
    }

    function catalogRangeNow() {
        const now = clock();
        return {
            from: new Date(now - 6 * HOUR).toISOString().slice(0, 10),
            to: new Date(now + 24 * HOUR).toISOString().slice(0, 10)
        };
    }

    // ---- опитування одного сеансу ----
    async function pollSession(row, gap) {
        await gate(gap);
        let data;
        try {
            data = await api.fetchSession(row.id);
            netOk();
        } catch (e) {
            netFail(e, `сеанс ${row.id.slice(-8)}`);
            store.markFail(row.id, clock() + 10 * MIN, row.fails + 1 >= cfg.MAX_FAILS);
            return false;
        }
        if (!data) {                                    // API не віддало місця для цього сеансу
            store.markFail(row.id, clock() + 10 * MIN, row.fails + 1 >= cfg.MAX_FAILS);
            return false;
        }
        const now = clock();
        const done = now >= row.start_ms + cfg.FINAL_AFTER_MS;
        store.saveCounts(row.id, data, now, done ? null : nextPollTime(row.start_ms, now, cfg), done);
        return true;
    }

    // ---- місткість залів: по одному запиту на зал, поки вона невідома (для заповненості) ----
    const seatsTried = new Map();
    async function backfillSeats() {
        for (const h of store.hallsMissingSeats()) {
            const key = h.cinema + '|' + h.hall;
            if (clock() - (seatsTried.get(key) || 0) < 6 * HOUR) continue;
            if (clock() < pausedUntil || !inCollectWindow(clock(), cfg)) return;
            seatsTried.set(key, clock());
            await gate(cfg.BG_GAP_MS);
            try {
                const data = await api.fetchSession(h.id);
                netOk();
                if (data && data.seats > 0) store.setSeats(h.id, data.seats);
            } catch (e) {
                netFail(e, `місця ${h.id.slice(-8)}`);
            }
        }
    }

    // ---- фоновий цикл ----
    async function tick() {
        if (busy) return;
        busy = true;
        try {
            lastTickMs = clock();
            cleanupIfNeeded();
            if (clock() < pausedUntil || !inCollectWindow(clock(), cfg)) return;

            for (const c of cinemas) {
                const st = store.cinemaStatus(c.id);
                if (!st || clock() >= st.next_catalog_ms) {
                    const { from, to } = catalogRangeNow();
                    try { await refreshCatalog(c.id, from, to, cfg.BG_GAP_MS); } catch (e) { /* записано в статус */ }
                    if (clock() < pausedUntil) return;
                }
            }

            for (const row of store.dueSessions(clock(), cfg.MAX_PER_TICK)) {
                if (clock() < pausedUntil || !inCollectWindow(clock(), cfg)) break;
                if (clock() > row.start_ms + cfg.GIVE_UP_AFTER_MS) { store.finish(row.id); continue; }
                await pollSession(row, cfg.BG_GAP_MS);
            }
            await backfillSeats();
        } catch (e) {
            log.error('[збирач] збій циклу:', e);
        } finally {
            busy = false;
        }
    }

    function cleanupIfNeeded() {
        const last = Number(store.getMeta('last_cleanup_ms') || 0);
        if (clock() - last < 20 * HOUR) return;
        const removed = store.cleanup(clock() - cfg.RETENTION_DAYS * 24 * HOUR);
        store.setMeta('last_cleanup_ms', clock());
        if (removed) log.log(`[збирач] очищення: видалено ${removed} сеансів старших за ${cfg.RETENTION_DAYS} днів`);
    }

    // ---- звіт для сайту: читає з бази; за потреби спершу оновлює потрібні сеанси ----
    async function ensureFresh(cinema, day, force) {
        const key = `${cinema}_${day}`;
        const now = clock();
        const hasRows = store.countForDay(cinema, day) > 0;
        const unpolled = store.unpolledForDay(cinema, day);

        if (!force && hasRows && unpolled.length === 0) return { throttled: false };     // звичайне читання: лише база

        const since = now - (lastAttempt.get(key) || 0);
        if (force) {
            if (since < cfg.MANUAL_COOLDOWN_MS) return { throttled: true };
            while (manualLog.length && now - manualLog[0] > MIN) manualLog.shift();
            if (manualLog.length >= cfg.MANUAL_BUDGET_PER_MIN) return { throttled: true };
            manualLog.push(now);
        } else if (since < (hasRows ? cfg.MANUAL_COOLDOWN_MS : cfg.EMPTY_DAY_COOLDOWN_MS)) {
            return { throttled: false };
        }
        lastAttempt.set(key, now);

        const pastDay = day < new Date(now).toISOString().slice(0, 10);
        if (!hasRows || (force && !pastDay)) {
            try { await refreshCatalog(cinema, day, day, cfg.MANUAL_GAP_MS); }
            catch (e) { return { throttled: false, error: 'Не вдалося отримати список сеансів' }; }
        }
        const targets = (force ? store.pollableForDay(cinema, day) : store.unpolledForDay(cinema, day)).slice(0, 80);
        await pool(targets, cfg.MANUAL_CONCURRENCY, (row) => pollSession(row, cfg.MANUAL_GAP_MS));
        return { throttled: false };
    }

    function buildReport(cinema, day) {
        const chronological = [];
        const grouped = {};
        let total = 0, updatedAt = 0;
        const nowMs = clock();
        for (const r of store.sessionsForDay(cinema, day)) {
            if (r.updated_ms == null) continue;                  // дані ще не отримані — не показуємо хибні нулі
            const hall = r.hall || 'Невідомо';
            const s = {
                id: r.id, time: hhmm(r.start_ms), movieName: r.movie, sold: r.sold, booked: r.booked,
                hall, dimension: r.dimension, apiDuration: r.duration,
                // «актуальний» = ще не почався або почався щойно; за цим режим «Від поточного часу» ховає минулі сеанси
                isFresh: nowMs <= r.start_ms + cfg.FRESH_GRACE_MS
            };
            chronological.push(s);
            (grouped[hall] ||= []).push(s);
            total += r.sold;
            if (r.updated_ms > updatedAt) updatedAt = r.updated_ms;
        }
        return { date: day, cinema, total, chronological, grouped, updatedAt: updatedAt || null };
    }

    async function getReport(cinema, day, { force = false } = {}) {
        const key = `${cinema}_${day}`;
        let info;
        if (inflight.has(key)) {
            info = await inflight.get(key);                      // кілька однакових запитів чекають на один
        } else {
            const p = ensureFresh(cinema, day, force).finally(() => inflight.delete(key));
            inflight.set(key, p);
            info = await p;
        }
        return { ...buildReport(cinema, day), throttled: !!info.throttled, warning: info.error || null };
    }

    function status() {
        const now = clock();
        const st = store.status();
        const byId = Object.fromEntries(st.cinemaStatus.map(s => [s.cinema, s]));
        const counts = Object.fromEntries(st.perCinema.map(s => [s.cinema, s]));
        return {
            now: new Date(now).toISOString(),
            collecting: inCollectWindow(now, cfg) && now >= pausedUntil,
            window: 'з 08:00 до 00:30 за київським часом',
            pausedUntil: now < pausedUntil ? new Date(pausedUntil).toISOString() : null,
            lastTick: lastTickMs ? new Date(lastTickMs).toISOString() : null,
            dueNow: store.dueCount(now),
            dbSizeMB: Math.round(store.sizeBytes() / 1024 / 1024 * 100) / 100,
            totals: st.totals,
            cinemas: cinemas.map(c => {
                const s = byId[c.id] || {}, n = counts[c.id] || {};
                const iso = (ms) => (ms ? new Date(ms).toISOString() : null);
                return {
                    id: c.id, name: `${c.city}, ${c.name}`,
                    sessionsInDb: n.sessions || 0, activeSessions: n.active || 0,
                    lastPollAt: iso(n.last_poll_ms), lastCatalogOkAt: iso(s.last_ok_ms),
                    lastError: s.last_error ? { at: iso(s.last_error_ms), message: s.last_error } : null
                };
            })
        };
    }

    function start() {
        cleanupIfNeeded();
        timer = setInterval(tick, cfg.TICK_MS);
        setTimeout(tick, 3000);
        log.log('[збирач] запущено');
    }
    function stop() { if (timer) clearInterval(timer); timer = null; }

    return { start, stop, tick, getReport, status };
}

module.exports = { createCollector, nextPollTime, firstPollTime, inCollectWindow, kyivMinutes, CFG };
