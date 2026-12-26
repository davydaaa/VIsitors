'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createStore } = require('../db');
const { createCollector, nextPollTime, firstPollTime, inCollectWindow, CFG } = require('../collector');

const MIN = 60 * 1000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const T0 = Date.parse('2026-12-23T10:00:00Z');   // 12:00 за Києвом (зима, UTC+2)

test('частота опитування залежить від часу до початку', () => {
    const at = (offsetMin) => nextPollTime(T0 + offsetMin * MIN, T0) - T0;
    assert.equal(at(30), 10 * MIN);            // скоро — раз на 10 хв
    assert.equal(at(200), 30 * MIN);           // 1.5–5 год — раз на 30 хв
    assert.equal(at(600), 120 * MIN);          // 5–24 год — раз на 2 год
    assert.equal(at(30 * 60), 360 * MIN);      // 24–48 год — раз на 6 год
    assert.equal(at(3), 8 * MIN);              // не пізніше за "початок + 5 хв"
    assert.equal(nextPollTime(T0 + 60 * HOUR, T0), T0 + 12 * HOUR);   // поза горизонтом: чекаємо до T-48год
    assert.equal(firstPollTime(T0 + 60 * HOUR, T0), T0 + 12 * HOUR);
    assert.equal(firstPollTime(T0 + 1 * HOUR, T0), T0);
});

test('нічне вікно: збір з 08:00 до 00:30 за Києвом', () => {
    const kyiv = (iso) => inCollectWindow(Date.parse(iso));
    assert.equal(kyiv('2026-12-23T05:59:00Z'), false);   // 07:59
    assert.equal(kyiv('2026-12-23T06:00:00Z'), true);    // 08:00
    assert.equal(kyiv('2026-12-23T21:50:00Z'), true);    // 23:50
    assert.equal(kyiv('2026-12-23T22:20:00Z'), true);    // 00:20
    assert.equal(kyiv('2026-12-23T22:31:00Z'), false);   // 00:31
    assert.equal(kyiv('2026-12-24T01:00:00Z'), false);   // 03:00
    assert.equal(kyiv('2026-07-23T05:00:00Z'), true);    // літо (UTC+3): 08:00
    assert.equal(kyiv('2026-07-23T04:59:00Z'), false);   // 07:59
});

function setup(sessions, opts = {}) {
    const state = { now: opts.now ?? T0, calls: { catalog: 0, session: 0 }, sessions, fail: false, sold: {} };
    const api = {
        async fetchCatalog() {
            state.calls.catalog++;
            if (state.fail) throw new Error('HTTP Error: 500');
            return state.sessions.map(s => ({ id: s.id, movie: s.movie, startMs: s.startMs }));
        },
        async fetchSession(id) {
            state.calls.session++;
            if (state.fail) throw new Error('HTTP Error: 500');
            const s = state.sessions.find(x => x.id === id);
            return { hall: s.hall || 'Зал 1', dimension: '2D', duration: 120, seats: 80, sold: state.sold[id] ?? 5, booked: 1 };
        }
    };
    const store = createStore(':memory:');
    const quiet = { log() {}, warn() {}, error() {} };
    const cfg = { ...CFG, BG_GAP_MS: 0, MANUAL_GAP_MS: 0 };
    const c = createCollector({ store, api, cinemas: [{ id: '13', city: 'Львів', name: 'Leoland' }], clock: () => state.now, log: quiet, cfg });
    return { state, store, c };
}
const sess = (id, minFromT0, extra = {}) => ({ id, movie: 'Фільм ' + id, startMs: T0 + minFromT0 * MIN, ...extra });
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

test('збирач: каталог, опитування, фінальний знімок, історія лише при змінах', async () => {
    const { state, store, c } = setup([sess('a', 30), sess('b', 600)]);
    await c.tick();
    assert.equal(state.calls.catalog, 1);
    assert.equal(state.calls.session, 2);                       // обидва сеанси опитані вперше
    const rowA = () => store.sessionsForDay('13', day(T0 + 30 * MIN)).find(r => r.id === 'a');
    assert.equal(rowA().sold, 5);
    assert.equal(rowA().next_poll_ms, T0 + 10 * MIN);           // до початку < 90 хв → кожні 10 хв

    state.now = T0 + 11 * MIN; await c.tick();                  // a знову (b ще не час)
    assert.equal(state.calls.session, 3);
    const snaps = () => store.status().totals.snapshots;
    assert.equal(snaps(), 2);                                   // число не змінилось → нового знімка немає

    state.sold.a = 9; state.now = T0 + 22 * MIN; await c.tick();
    assert.equal(snaps(), 3);                                   // змінилось → знімок

    state.now = T0 + 36 * MIN; await c.tick();                  // start+5хв → фінальний
    assert.equal(rowA().final, 1);
    assert.equal(rowA().next_poll_ms, null);
    const before = state.calls.session;
    state.now = T0 + 50 * MIN; await c.tick();
    assert.equal(state.calls.session, before);                  // фінальні більше не опитуються
});

test('вночі збирач нічого не робить', async () => {
    const { state, c } = setup([sess('a', 30)], { now: Date.parse('2026-12-23T23:30:00Z') });   // 01:30
    await c.tick();
    assert.equal(state.calls.catalog + state.calls.session, 0);
});

test('сеанс далі ніж за 48 год чекає, поки потрапить у горизонт', async () => {
    const { state, store, c } = setup([sess('far', 60 * 60)]);   // через 60 годин
    await c.tick();
    assert.equal(state.calls.session, 0);
    state.now = T0 + 12 * HOUR + MIN; await c.tick();         // 00:01 за Києвом — ще в робочому вікні
    assert.equal(state.calls.session, 1);
    assert.equal(store.sessionsForDay('13', day(T0 + 60 * HOUR))[0].sold, 5);
});

test('звіт для сайту читається з бази без запитів до API; «Оновити» обмежено раз на хвилину', async () => {
    const { state, c } = setup([sess('a', 30), sess('b', 90)]);
    await c.tick();
    const d = day(T0 + 30 * MIN);
    const calls = () => state.calls.catalog + state.calls.session;
    const base = calls();

    const r1 = await c.getReport('13', d);
    assert.equal(r1.chronological.length, 2);
    assert.equal(r1.total, 10);
    assert.equal(calls(), base);                                // читання — нуль запитів до API

    state.sold.a = 20;
    const r2 = await c.getReport('13', d, { force: true });
    assert.equal(r2.throttled, false);
    assert.equal(r2.chronological.find(s => s.id === 'a').sold, 20);   // свіжі дані одразу
    const afterForce = calls();
    assert.ok(afterForce > base);

    const r3 = await c.getReport('13', d, { force: true });     // одразу ще раз
    assert.equal(r3.throttled, true);
    assert.equal(calls(), afterForce);                          // нових запитів немає

    state.now += 61 * 1000;
    const r4 = await c.getReport('13', d, { force: true });
    assert.equal(r4.throttled, false);
});

test('однакові одночасні запити на оновлення об\'єднуються в один', async () => {
    const { state, c } = setup([sess('a', 30), sess('b', 90), sess('c', 120)]);
    await c.tick();
    const d = day(T0 + 30 * MIN);
    const before = state.calls.session;
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => c.getReport('13', d, { force: true })));
    assert.equal(state.calls.session - before, 3);              // 3 сеанси опитано один раз, а не 15
    assert.equal(results.length, 5);
});

test('день без даних добирається з API один раз, а не при кожному візиті', async () => {
    const { state, c } = setup([sess('tomorrow', 26 * 60)]);
    const d = day(T0 + 26 * HOUR);
    const r = await c.getReport('13', d);
    assert.equal(r.chronological.length, 1);
    const calls = state.calls.catalog + state.calls.session;
    await c.getReport('13', d);
    await c.getReport('13', d);
    assert.equal(state.calls.catalog + state.calls.session, calls);

    const empty = await c.getReport('13', '2031-01-01');       // порожній день: одна спроба, далі — пауза 10 хв
    assert.equal(empty.chronological.length, 0);
    const c1 = state.calls.catalog;
    await c.getReport('13', '2031-01-01');
    assert.equal(state.calls.catalog, c1);
});

test('скасований майбутній сеанс зникає, а порожня відповідь каталогу не стирає розклад', async () => {
    const list = [1, 2, 3, 4, 5, 6, 7, 8].map(i => sess('s' + i, 100 + i * 10));   // усі ще попереду
    const { state, store, c } = setup(list);
    await c.tick();
    const d = day(T0 + 180 * MIN);
    assert.equal(store.countForDay('13', d), 8);

    state.sessions = list.filter(s => s.id !== 's3');
    state.now = T0 + 20 * MIN; await c.tick();
    assert.equal(store.countForDay('13', d), 8);                // каталог оновлюється раз на 30 хв — ще рано
    state.now = T0 + 31 * MIN; await c.tick();
    assert.equal(store.countForDay('13', d), 7);                // s3 скасовано

    state.sessions = [];
    state.now += 31 * MIN; await c.tick();
    assert.equal(store.countForDay('13', d), 7);                // порожня відповідь — підозріло, нічого не видаляємо
});

test('після серії помилок збирач робить паузу, а не засипає API запитами', async () => {
    const { state, c } = setup([sess('a', 30)]);
    state.fail = true;
    for (let i = 0; i < 8; i++) { state.now += 6 * MIN; await c.tick(); }
    assert.equal(state.calls.catalog, 8);
    assert.ok(c.status().pausedUntil, 'після 8 помилок підряд має бути пауза');

    state.now += 6 * MIN; await c.tick();                       // ще пауза (10 хв)
    assert.equal(state.calls.catalog, 8);

    state.fail = false;
    state.now += 6 * MIN; await c.tick();                       // пауза скінчилась — працюємо далі
    assert.equal(state.calls.catalog, 9);
    assert.equal(c.status().pausedUntil, null);
});

test('історія старша за 90 днів видаляється', async () => {
    const { state, store, c } = setup([sess('old', -91 * 24 * 60), sess('new', 30)]);
    store.upsertCatalog('13', [{ id: 'old', movie: 'Старий', startMs: T0 - 91 * DAY, nextPoll: null }], day(T0 - 91 * DAY), day(T0 - 91 * DAY), T0 - 91 * DAY);
    store.saveCounts('old', { sold: 3, booked: 0 }, T0 - 91 * DAY, null, true);
    state.sessions = [sess('new', 30)];
    await c.tick();
    assert.equal(store.countForDay('13', day(T0 - 91 * DAY)), 0);
    assert.equal(store.status().totals.snapshots, 1);           // знімок старого сеансу теж видалено (лишився лише новий)
});

test('isFresh: минулі сеанси не «актуальні» (режим «Від поточного часу» їх ховає)', async () => {
    const { state, c } = setup([sess('ranok', -600), sess('щойно', -4), sess('давно', -11), sess('скоро', 30), sess('ввечері', 300)]);
    state.sold = {};
    await c.getReport('13', day(T0));                           // добір даних за день
    const r = await c.getReport('13', day(T0));
    const fresh = Object.fromEntries(r.chronological.map(s => [s.id, s.isFresh]));
    assert.deepEqual(fresh, { ranok: false, щойно: true, давно: false, скоро: true, ввечері: true });
});

test('місткість залу: для старих сеансів без seats добирається одним запитом на зал', async () => {
    const { store, state, c } = setup([sess('x', 30)]);
    // «старий» фінальний сеанс без місць (як у базі до оновлення) — збирач його вже не опитує
    store.upsertCatalog('13', [{ id: 'old1', movie: 'А', startMs: T0 - 5 * HOUR, nextPoll: null }], day(T0), day(T0), T0 - 6 * HOUR);
    store.saveCounts('old1', { hall: 'Зал 1', sold: 9, booked: 0 }, T0 - 4 * HOUR, null, true);
    state.sessions.push(sess('old1', -300, { hall: 'Зал 1' }));
    assert.equal(store.hallCapacity().size, 0);
    await c.tick();
    assert.equal(store.hallCapacity().get('13|Зал 1'), 80);
    const before = state.calls.session;
    await c.tick();
    assert.equal(state.calls.session, before);                      // зал уже відомий — зайвих запитів нема
});
