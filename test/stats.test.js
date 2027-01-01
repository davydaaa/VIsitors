'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../db');
const { buildStats, buildRecords, cleanTitle, formatOf, addDays } = require('../stats');

const NOW = Date.parse('2026-12-26T12:00:00Z');
const cinemas = [{ id: '13', city: 'Львів', name: 'Leoland' }, { id: '5', city: 'Львів', name: 'Forum' }];

function seed(rows) {
    const store = createStore(':memory:');
    let n = 0;
    for (const r of rows) {
        const id = 's' + (n++);
        const startMs = Date.parse(r.start);
        store.upsertCatalog(r.cinema, [{ id, movie: r.movie, startMs, nextPoll: null }], r.start.slice(0, 10), r.start.slice(0, 10), startMs - 1000);
        store.saveCounts(id, { hall: r.hall || 'Зал 1', dimension: r.dim || '2D', duration: 120, seats: r.seats ?? null, sold: r.sold, booked: 0 }, startMs, null, true);
    }
    return store;
}
const run = (store, o) => buildStats({ store, cinemas, ids: ['13', '5'], nowMs: NOW, ...o });

test('назви: «мовою оригіналу» прибирається, формат визначається за залом', () => {
    assert.equal(cleanTitle('AVENGERS: DOOMSDAY (МОВОЮ ОРИГІНАЛУ)'), 'AVENGERS: DOOMSDAY');
    assert.equal(formatOf({ hall: 'IMAX with Laser', dimension: '3D' }), 'imax');
    assert.equal(formatOf({ hall: 'LUX 2', dimension: '2D' }), 'relux');
    assert.equal(formatOf({ hall: '4DX' }), '4dx');
    assert.equal(formatOf({ hall: 'Зал 3', dimension: '3D' }), '3d');
    assert.equal(formatOf({ hall: 'Зал 3', dimension: '2D' }), '2d');
});

test('підсумки, графік по днях і розбивки', () => {
    const store = seed([
        { cinema: '13', start: '2026-12-20T10:00:00Z', movie: 'ДЮНА', sold: 50, hall: 'LUX 1' },
        { cinema: '13', start: '2026-12-20T15:00:00Z', movie: 'ДЮНА', sold: 30, hall: 'LUX 1' },
        { cinema: '5', start: '2026-12-20T15:00:00Z', movie: 'ДЖУМАНДЖІ', sold: 20, hall: 'IMAX', dim: '3D' },
        { cinema: '13', start: '2026-12-22T15:00:00Z', movie: 'ДЮНА (МОВОЮ ОРИГІНАЛУ)', sold: 10 },
    ]);
    const r = run(store, { from: '2026-12-20', to: '2026-12-22' });
    assert.equal(r.totals.sold, 110);
    assert.equal(r.totals.sessions, 4);
    assert.deepEqual(r.byDay.map(d => d.sold), [100, 0, 10]);
    assert.equal(r.byDay[1].sessions, 0);                                 // день без сеансів — 0 сеансів (клієнт малює пропуск)
    assert.equal(r.movies[0].movie, 'ДЮНА');                              // «оригінал» зливається з тим самим фільмом
    assert.equal(r.movies[0].sold, 90);
    assert.equal(r.movies[0].share, 81.8);
    assert.deepEqual(r.cinemasBreakdown.map(c => [c.name, c.sold]), [['Leoland', 90], ['Forum', 20]]);
    assert.deepEqual(r.formats.map(f => [f.key, f.sold]), [['relux', 80], ['imax', 20], ['2d', 10]]);
    assert.equal(r.hours[12].sold, 50);                                   // година початку за Києвом: 10:00Z = 12:00
    assert.equal(r.hours[17].sold, 50 + 10);                              // 15:00Z = 17:00
    assert.equal(r.byDayCinema['13'][0].sold, 80);
    assert.equal(r.byDayCinema['5'][0].sold, 20);
});

test('фільтри: кінотеатри, фільм, формат, лише мовою оригіналу', () => {
    const store = seed([
        { cinema: '13', start: '2026-12-20T10:00:00Z', movie: 'ДЮНА', sold: 50, hall: 'LUX 1' },
        { cinema: '5', start: '2026-12-20T15:00:00Z', movie: 'ДЖУМАНДЖІ', sold: 20, hall: 'IMAX' },
        { cinema: '13', start: '2026-12-21T15:00:00Z', movie: 'ДЮНА (МОВОЮ ОРИГІНАЛУ)', sold: 7 },
    ]);
    const base = { from: '2026-12-20', to: '2026-12-21' };
    assert.equal(run(store, { ...base, ids: ['5'] }).totals.sold, 20);
    assert.equal(run(store, { ...base, movie: 'ДЮНА' }).totals.sold, 57);
    assert.equal(run(store, { ...base, format: 'imax' }).totals.sold, 20);
    assert.equal(run(store, { ...base, ov: true }).totals.sold, 7);
});

test('порівняння з попереднім періодом не враховує незавершений сьогоднішній день', () => {
    const rows = [];
    for (let i = 1; i <= 3; i++) rows.push({ cinema: '13', start: `2026-12-${String(19 + i).padStart(2, '0')}T10:00:00Z`, movie: 'А', sold: 100 });  // 20–22: по 100
    for (let i = 1; i <= 3; i++) rows.push({ cinema: '13', start: `2026-12-${String(22 + i).padStart(2, '0')}T10:00:00Z`, movie: 'А', sold: 150 }); // 23–25: по 150
    rows.push({ cinema: '13', start: '2026-12-26T10:00:00Z', movie: 'А', sold: 10 });                                                  // сьогодні — ще триває
    const store = seed(rows);
    const r = run(store, { from: '2026-12-23', to: '2026-12-26' });
    assert.equal(r.totals.sold, 460);
    assert.deepEqual(r.totals.delta, { pct: 50, days: 3, withoutToday: true });          // 450 проти 300, без сьогодні

    const only = run(store, { from: '2026-12-26', to: '2026-12-26' });
    assert.equal(only.totals.delta, null);                                              // лише сьогодні — порівнювати нема з чим

    const none = run(store, { from: '2026-12-20', to: '2026-12-22' });
    assert.equal(none.totals.delta, null);                                              // перед цим періодом даних немає
});

test('порожня база: нулі й без помилок', () => {
    const r = run(createStore(':memory:'), { from: '2026-12-20', to: '2026-12-26' });
    assert.equal(r.totals.sold, 0);
    assert.equal(r.byDay.length, 7);
    assert.equal(r.coverage.firstDay, null);
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
});

test('заповненість: продано / місця; сеанси зі старих даних беруть місткість залу', () => {
    const store = seed([
        { cinema: '13', start: '2026-12-20T10:00:00Z', movie: 'А', sold: 50, hall: 'Зал 1', seats: 100 },
        { cinema: '13', start: '2026-12-20T15:00:00Z', movie: 'А', sold: 30, hall: 'Зал 1' },          // місць не збережено → 100 із залу
        { cinema: '5', start: '2026-12-20T15:00:00Z', movie: 'Б', sold: 40, hall: 'Невідомий' },        // місткість невідома → не враховується
    ]);
    const r = run(store, { from: '2026-12-20', to: '2026-12-20' });
    assert.equal(r.totals.fill, 40);                                                                    // (50+30) / 200
    assert.equal(r.totals.sold, 120);
    assert.equal(r.byDay[0].fill, 40);
    assert.equal(r.movies.find(m => m.movie === 'Б').fill, null);
    assert.equal(run(createStore(':memory:'), { from: '2026-12-20', to: '2026-12-20' }).totals.fill, null);
});

test('фільтр по фільму: повертає список сеансів (за кількістю проданих), без фільтра — null', () => {
    const store = seed([
        { cinema: '13', start: '2026-12-20T10:00:00Z', movie: 'А', sold: 50, hall: 'Зал 1', seats: 100 },
        { cinema: '5', start: '2026-12-21T10:00:00Z', movie: 'А (МОВОЮ ОРИГІНАЛУ)', sold: 10, hall: 'Зал 2', seats: 40 },
        { cinema: '5', start: '2026-12-21T12:00:00Z', movie: 'Б', sold: 7, hall: 'Зал 2', seats: 40 },
    ]);
    const r = run(store, { from: '2026-12-20', to: '2026-12-21', movie: 'А' });
    assert.equal(r.sessionList.length, 2);
    assert.equal(r.sessionList[0].cinema, '13');
    assert.equal(r.sessionList[0].seats, 100);
    assert.equal(r.sessionList[1].ov, true);
    assert.equal(r.sessionList[1].fill, 25);
    assert.equal(run(store, { from: '2026-12-20', to: '2026-12-21' }).sessionList, null);
});

test('cmp: порівняння з вказаним періодом (прокатний тиждень до попереднього тижня)', () => {
    const store = seed([
        { cinema: '13', start: '2026-12-10T10:00:00Z', movie: 'А', sold: 100, hall: 'Зал 1', seats: 200 },   // чт минулого тижня
        { cinema: '13', start: '2026-12-13T10:00:00Z', movie: 'А', sold: 900, hall: 'Зал 1', seats: 200 },   // нд (не береться)
        { cinema: '13', start: '2026-12-17T10:00:00Z', movie: 'А', sold: 150, hall: 'Зал 1', seats: 200 },   // чт цього тижня
    ]);
    const now = Date.parse('2026-12-18T12:00:00Z');
    const r = buildStats({ store, cinemas: [{ id: '13', name: 'X', city: 'Y' }], from: '2026-12-17', to: '2026-12-18', ids: ['13'], cmp: '2026-12-10', nowMs: now });
    assert.equal(r.totals.delta.pct, 50);                                                                      // 150 проти 100 (чт минулого тижня)
});

test('зали: лише для одного кінотеатру, з місткістю і заповненістю', () => {
    const store = seed([
        { cinema: '5', movie: 'А', start: '2026-12-20T10:00:00Z', hall: 'Зал 1', sold: 50, seats: 100 },
        { cinema: '5', movie: 'Б', start: '2026-12-21T10:00:00Z', hall: 'Зал 1', sold: 30, seats: 100 },
        { cinema: '5', movie: 'А', start: '2026-12-22T10:00:00Z', hall: '4DX', sold: 90, seats: 90 },
        { cinema: '13', movie: 'А', start: '2026-12-22T10:00:00Z', hall: 'Зал 1', sold: 500, seats: 500 }
    ]);
    const o = { from: '2026-12-20', to: '2026-12-25' };
    assert.equal(run(store, o).halls, null);
    const halls = run(store, { ...o, ids: ['5'] }).halls;
    assert.deepEqual(halls.map(h => [h.hall, h.seats, h.sold, h.sessions, h.fill]), [['4DX', 90, 90, 1, 100], ['Зал 1', 100, 80, 2, 40]]);
});

test('рекорди: день, кінотеатр за день, прокатний тиждень, фільм; майбутні дні не враховуються', () => {
    const store = seed([
        { cinema: '5', movie: 'А', start: '2026-12-16T10:00:00Z', sold: 120 },                       // ср — попередній прокатний тиждень
        { cinema: '5', movie: 'Б', start: '2026-12-17T10:00:00Z', sold: 100 },                       // чт — новий тиждень
        { cinema: '13', movie: 'Б', start: '2026-12-17T10:00:00Z', sold: 90 },
        { cinema: '13', movie: 'А (мовою оригіналу)', start: '2026-12-23T10:00:00Z', sold: 80 },     // ср — той самий тиждень
        { cinema: '5', movie: 'В', start: '2026-12-27T10:00:00Z', sold: 999 }                        // завтра
    ]);
    const rec = (o) => buildRecords({ store, cinemas, ids: ['13', '5'], nowMs: NOW, ...o });
    const all = rec();
    assert.deepEqual([all.day.day, all.day.sold, all.day.sessions], ['2026-12-17', 190, 2]);
    assert.deepEqual([all.cinemaDay.name, all.cinemaDay.day, all.cinemaDay.sold], ['Forum', '2026-12-16', 120]);
    assert.deepEqual([all.week.from, all.week.to, all.week.sold], ['2026-12-17', '2026-12-23', 270]);
    assert.deepEqual([all.movie.movie, all.movie.sold], ['А', 200]);                                 // разом з версією мовою оригіналу

    const one = rec({ ids: ['5'] });
    assert.equal(one.cinemaDay, null);
    assert.deepEqual([one.day.day, one.day.sold], ['2026-12-16', 120]);

    assert.deepEqual(rec({ movie: 'Б' }), all);                                                      // фільтр за фільмом не впливає

    assert.deepEqual(buildRecords({ store: createStore(':memory:'), cinemas, ids: ['5'], nowMs: NOW }), { day: null, cinemaDay: null, week: null, movie: null });
});
