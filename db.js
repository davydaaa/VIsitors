'use strict';
// Сховище на SQLite: сеанси + історія знімків кількості квитків.
// Файл бази лежить на диску Render (див. DATA_DIR у server.js).
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

function createStore(file) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new Database(file);
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');

    db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
        id           TEXT PRIMARY KEY,
        cinema       TEXT NOT NULL,
        day          TEXT NOT NULL,      -- UTC-дата початку (так само, як у запиті до API)
        start_ms     INTEGER NOT NULL,
        movie        TEXT NOT NULL,
        hall         TEXT,
        dimension    TEXT,
        duration     INTEGER,
        sold         INTEGER,
        booked       INTEGER,
        updated_ms   INTEGER,            -- коли востаннє успішно отримали місця
        next_poll_ms INTEGER,            -- коли збирач має опитати знову (NULL = більше не треба)
        final        INTEGER NOT NULL DEFAULT 0,
        fails        INTEGER NOT NULL DEFAULT 0,
        seen_ms      INTEGER NOT NULL    -- коли востаннє бачили в каталозі
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_cinema_day ON sessions(cinema, day);
    CREATE INDEX IF NOT EXISTS idx_sessions_due ON sessions(final, next_poll_ms);
    CREATE INDEX IF NOT EXISTS idx_sessions_start ON sessions(start_ms);

    CREATE TABLE IF NOT EXISTS snapshots (
        session_id TEXT NOT NULL,
        ts_ms      INTEGER NOT NULL,
        sold       INTEGER NOT NULL,
        booked     INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_snapshots_session ON snapshots(session_id, ts_ms);

    CREATE TABLE IF NOT EXISTS cinema_status (
        cinema          TEXT PRIMARY KEY,
        next_catalog_ms INTEGER NOT NULL DEFAULT 0,
        last_ok_ms      INTEGER,
        last_error_ms   INTEGER,
        last_error      TEXT
    );

    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    `);

    // Міграція: загальна кількість місць у залі сеансу (для заповненості)
    if (!db.prepare(`PRAGMA table_info(sessions)`).all().some(c => c.name === 'seats')) {
        db.exec(`ALTER TABLE sessions ADD COLUMN seats INTEGER`);
    }

    const q = {
        upsert: db.prepare(`
            INSERT INTO sessions (id, cinema, day, start_ms, movie, seen_ms, next_poll_ms)
            VALUES (@id, @cinema, @day, @start_ms, @movie, @seen_ms, @next_poll_ms)
            ON CONFLICT(id) DO UPDATE SET movie = excluded.movie, start_ms = excluded.start_ms,
                                          day = excluded.day, seen_ms = excluded.seen_ms`),
        staleFuture: db.prepare(`SELECT id FROM sessions WHERE cinema = ? AND day BETWEEN ? AND ?
                                 AND start_ms > ? AND seen_ms < ?`),
        countFuture: db.prepare(`SELECT COUNT(*) n FROM sessions WHERE cinema = ? AND day BETWEEN ? AND ? AND start_ms > ?`),
        delSnap: db.prepare(`DELETE FROM snapshots WHERE session_id = ?`),
        delSession: db.prepare(`DELETE FROM sessions WHERE id = ?`),
        due: db.prepare(`SELECT * FROM sessions WHERE final = 0 AND next_poll_ms IS NOT NULL AND next_poll_ms <= ?
                         ORDER BY next_poll_ms LIMIT ?`),
        dueCount: db.prepare(`SELECT COUNT(*) n FROM sessions WHERE final = 0 AND next_poll_ms IS NOT NULL AND next_poll_ms <= ?`),
        prev: db.prepare(`SELECT sold, booked FROM sessions WHERE id = ?`),
        saveCounts: db.prepare(`UPDATE sessions SET hall = COALESCE(@hall, hall), dimension = COALESCE(@dimension, dimension),
                                duration = COALESCE(@duration, duration), seats = COALESCE(@seats, seats), sold = @sold, booked = @booked,
                                updated_ms = @ts, next_poll_ms = @next, final = @final, fails = 0 WHERE id = @id`),
        snap: db.prepare(`INSERT INTO snapshots (session_id, ts_ms, sold, booked) VALUES (?, ?, ?, ?)`),
        fail: db.prepare(`UPDATE sessions SET fails = fails + 1, next_poll_ms = @next, final = @final WHERE id = @id`),
        finish: db.prepare(`UPDATE sessions SET next_poll_ms = NULL, final = 1 WHERE id = ?`),
        forDay: db.prepare(`SELECT * FROM sessions WHERE cinema = ? AND day = ? ORDER BY start_ms, id`),
        countDay: db.prepare(`SELECT COUNT(*) n FROM sessions WHERE cinema = ? AND day = ?`),
        unpolled: db.prepare(`SELECT * FROM sessions WHERE cinema = ? AND day = ? AND updated_ms IS NULL AND fails < 6 ORDER BY start_ms`),
        pollable: db.prepare(`SELECT * FROM sessions WHERE cinema = ? AND day = ? AND (final = 0 OR updated_ms IS NULL) ORDER BY start_ms`),
        getCinemaStatus: db.prepare(`SELECT * FROM cinema_status WHERE cinema = ?`),
        setCatalogOk: db.prepare(`INSERT INTO cinema_status (cinema, next_catalog_ms, last_ok_ms) VALUES (@cinema, @next, @ts)
                                  ON CONFLICT(cinema) DO UPDATE SET next_catalog_ms = @next, last_ok_ms = @ts`),
        setCatalogErr: db.prepare(`INSERT INTO cinema_status (cinema, next_catalog_ms, last_error_ms, last_error) VALUES (@cinema, @next, @ts, @err)
                                   ON CONFLICT(cinema) DO UPDATE SET next_catalog_ms = @next, last_error_ms = @ts, last_error = @err`),
        perCinema: db.prepare(`SELECT cinema, COUNT(*) sessions, MAX(updated_ms) last_poll_ms,
                               SUM(CASE WHEN final = 0 THEN 1 ELSE 0 END) active FROM sessions GROUP BY cinema`),
        allCinemaStatus: db.prepare(`SELECT * FROM cinema_status`),
        totals: db.prepare(`SELECT (SELECT COUNT(*) FROM sessions) sessions, (SELECT COUNT(*) FROM snapshots) snapshots`),
        getMeta: db.prepare(`SELECT value FROM meta WHERE key = ?`),
        setMeta: db.prepare(`INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`),
        oldSnap: db.prepare(`DELETE FROM snapshots WHERE session_id IN (SELECT id FROM sessions WHERE start_ms < ?)`),
        oldSessions: db.prepare(`DELETE FROM sessions WHERE start_ms < ?`)
    };

    return {
        file,

        // items: [{ id, movie, startMs, nextPoll }]
        upsertCatalog(cinema, items, fromDay, toDay, nowMs) {
            let removed = 0, suspicious = false;
            db.transaction(() => {
                for (const it of items) {
                    q.upsert.run({
                        id: it.id, cinema, day: new Date(it.startMs).toISOString().slice(0, 10),
                        start_ms: it.startMs, movie: it.movie, seen_ms: nowMs, next_poll_ms: it.nextPoll
                    });
                }
                // Скасовані майбутні сеанси прибираємо, але не вірити порожній відповіді, якщо раніше сеанси були
                if (items.length === 0 && q.countFuture.get(cinema, fromDay, toDay, nowMs).n >= 5) {
                    suspicious = true;
                    return;
                }
                for (const { id } of q.staleFuture.all(cinema, fromDay, toDay, nowMs, nowMs)) {
                    q.delSnap.run(id);
                    q.delSession.run(id);
                    removed++;
                }
            })();
            return { removed, suspicious };
        },

        dueSessions: (nowMs, limit) => q.due.all(nowMs, limit),
        dueCount: (nowMs) => q.dueCount.get(nowMs).n,

        // Зберігає кількість квитків; у історію (snapshots) пише лише коли число змінилось
        saveCounts(id, data, ts, nextPollMs, isFinal) {
            db.transaction(() => {
                const prev = q.prev.get(id);
                q.saveCounts.run({
                    id, hall: data.hall ?? null, dimension: data.dimension ?? null, duration: data.duration ?? null, seats: data.seats ?? null,
                    sold: data.sold, booked: data.booked, ts, next: nextPollMs, final: isFinal ? 1 : 0
                });
                if (!prev || prev.sold == null || prev.sold !== data.sold || prev.booked !== data.booked) {
                    q.snap.run(id, ts, data.sold, data.booked);
                }
            })();
        },

        markFail(id, nextPollMs, giveUp) { q.fail.run({ id, next: giveUp ? null : nextPollMs, final: giveUp ? 1 : 0 }); },
        finish(id) { q.finish.run(id); },

        sessionsForDay: (cinema, day) => q.forDay.all(cinema, day),
        countForDay: (cinema, day) => q.countDay.get(cinema, day).n,
        unpolledForDay: (cinema, day) => q.unpolled.all(cinema, day),
        pollableForDay: (cinema, day) => q.pollable.all(cinema, day),

        cinemaStatus: (cinema) => q.getCinemaStatus.get(cinema),
        setCatalogOk: (cinema, ts, nextMs) => q.setCatalogOk.run({ cinema, ts, next: nextMs }),
        setCatalogError: (cinema, ts, nextMs, err) => q.setCatalogErr.run({ cinema, ts, next: nextMs, err: String(err).slice(0, 300) }),

        status() {
            return {
                totals: q.totals.get(),
                perCinema: q.perCinema.all(),
                cinemaStatus: q.allCinemaStatus.all()
            };
        },

        // Продані квитки по сеансах за діапазон днів (UTC-дати) для статистики
        statsRows(fromDay, toDay, cinemaIds) {
            if (!cinemaIds.length) return [];
            const marks = cinemaIds.map(() => '?').join(',');
            return db.prepare(`SELECT cinema, day, start_ms, movie, hall, dimension, sold, seats FROM sessions
                               WHERE day BETWEEN ? AND ? AND cinema IN (${marks}) AND updated_ms IS NOT NULL AND sold IS NOT NULL`)
                .all(fromDay, toDay, ...cinemaIds);
        },
        // Місткість залів: найбільша кількість місць, яку бачили для пари «кінотеатр + зал».
        // Потрібна, щоб порахувати заповненість і для сеансів, зібраних до появи колонки seats.
        // По одному (найсвіжішому) сеансу для кожного залу, місткість якого ще невідома
        hallsMissingSeats() {
            return db.prepare(`SELECT s.id, s.cinema, s.hall FROM sessions s
                               JOIN (SELECT cinema, hall, MAX(start_ms) m FROM sessions WHERE hall IS NOT NULL GROUP BY cinema, hall) l
                                 ON l.cinema = s.cinema AND l.hall = s.hall AND l.m = s.start_ms
                               WHERE NOT EXISTS (SELECT 1 FROM sessions x WHERE x.cinema = s.cinema AND x.hall = s.hall AND x.seats IS NOT NULL)`).all();
        },
        setSeats: (id, seats) => db.prepare(`UPDATE sessions SET seats = ? WHERE id = ?`).run(seats, id),
        hallCapacity() {
            const m = new Map();
            for (const r of db.prepare(`SELECT cinema, hall, MAX(seats) seats FROM sessions
                                        WHERE seats IS NOT NULL AND hall IS NOT NULL GROUP BY cinema, hall`).all()) {
                m.set(r.cinema + '|' + r.hall, r.seats);
            }
            return m;
        },
        coverage() {
            const r = db.prepare(`SELECT MIN(day) firstDay, MAX(day) lastDay FROM sessions WHERE updated_ms IS NOT NULL`).get();
            return { firstDay: r.firstDay || null, lastDay: r.lastDay || null };
        },

        getMeta: (key) => q.getMeta.get(key)?.value ?? null,
        setMeta: (key, value) => q.setMeta.run(key, String(value)),

        // Видаляє все, що почалось раніше за cutoffMs
        cleanup(cutoffMs) {
            return db.transaction(() => {
                q.oldSnap.run(cutoffMs);
                return q.oldSessions.run(cutoffMs).changes;
            })();
        },

        sizeBytes() {
            if (file === ':memory:') return 0;
            let size = 0;
            for (const f of [file, file + '-wal']) { try { size += fs.statSync(f).size; } catch (e) {} }
            return size;
        },

        close() { try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (e) {} db.close(); }
    };
}

module.exports = { createStore };
