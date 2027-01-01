const express = require('express');
const cors = require('cors');
const path = require('path');
const { createStore } = require('./db');
const { createCollector } = require('./collector');
const { buildStats, buildRecords, FORMAT_KEYS, addDays, toDay } = require('./stats');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const API_CATALOG_URL = "https://api-mobile.planetakino.ua/graphql/movieCatalogQuery";
const API_SESSION_URL = "https://api-mobile.planetakino.ua/graphql/sessionById";
// ВСІ кінотеатри Планети Кіно (список з planetakino.ua/cinemas).
// id   — число з gid://cinema/<id>. Якщо id: null — кінотеатр показується в списку, але недоступний,
//        поки ви не впишете код.
// slug — адреса сторінки (наприклад /forum).
// Dream Yellow і City Center Котовський мають зали "Зал 1-5" (коди 9 і 15, ще не зіставлені), Суми зараз закриті.
const CINEMAS = [
    // Київ
    { id: "2",  city: "Київ",   name: "Блокбастер",          slug: "kyiv-blockbuster" },
    { id: "15", city: "Київ",   name: "Dream Yellow",        slug: "kyiv-dream-yellow" },
    { id: "1",  city: "Київ",   name: "River Mall",          slug: "kyiv-river-mall" },
    // Львів
    { id: "5",  city: "Львів",  name: "Forum Lviv",          slug: "forum" },
    { id: "6",  city: "Львів",  name: "King Cross Leopolis", slug: "king-cross" },
    { id: "13", city: "Львів",  name: "Leoland (RELUX)",     slug: "relux" },
    // Дніпро
    { id: "11", city: "Дніпро", name: "Appolo",              slug: "dnipro-appolo" },
    // Одеса
    { id: "9", city: "Одеса",  name: "City Center Котовський", slug: "odesa-kotovskyi" },
    { id: "8",  city: "Одеса",  name: "City Center Таїрова",    slug: "odesa-tairova" },
    // Суми
    //{ id: null, city: "Суми",   name: "Мануфактура",         slug: "sumy-manufaktura" },
    // Харків
    { id: "10", city: "Харків", name: "Французький Бульвар", slug: "kharkiv-french-boulevard" }
];
const DEFAULT_CINEMA = "13";

// Порядок міст у випадному списку. Кінотеатри всередині міста йдуть у тому порядку, як записані в CINEMAS вище.
// Міста, яких тут немає, потрапляють в кінець списку.
const CITY_ORDER = ["Київ", "Львів", "Дніпро", "Одеса", "Харків"];
const cityRank = (city) => {
    const i = CITY_ORDER.indexOf(city);
    return i === -1 ? CITY_ORDER.length : i;
};

const ACTIVE_CINEMAS = CINEMAS.filter(c => c.id);
const CINEMA_BY_ID = Object.fromEntries(ACTIVE_CINEMAS.map(c => [c.id, c]));

// gid://cinema/5 -> Z2lkOi8vY2luZW1hLzU=  (звичайний base64, "=" на місці — як у гілках forum/king-cross)
const toCinemaGid = (code) => Buffer.from(`gid://cinema/${code}`).toString('base64');

function resolveCinema(raw) {
    const code = String(raw ?? DEFAULT_CINEMA);
    return CINEMA_BY_ID[code] ? code : null;
}

const headers = {
    "accept": "application/json",
    "content-type": "application/json",
    "pk-app-type": "web",
    "pk-app-version": "1.29.0",
    "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/150.0.0.0 Safari/537.36"
};

const scheduleQuery = `
query movieCatalogQuery($cinemaId: String!, $offlineStartAtOrAfter: String, $offlineStartAtOrBefore: String) {
  fullMovies: moviesV2(cinemaId: $cinemaId, offlineStartAtOrAfter: $offlineStartAtOrAfter, offlineStartAtOrBefore: $offlineStartAtOrBefore, first: 100) {
    nodes { name, offlineRental(cinemaId: $cinemaId) { sessions { id, startSessionAt } } }
  }
}`;

const seatsQuery = `
query sessionById($id: ID!) {
  sessionById(id: $id) { dimensionType, startSessionAt, endSessionAt, cinemaHall { name, rows { seats { state } } } }
}`;

// Запасний запит без dimensionType: якщо API раптом не прийме нове поле, підрахунок квитків не зламається
const seatsQueryBasic = `
query sessionById($id: ID!) {
  sessionById(id: $id) { cinemaHall { name, rows { seats { state } } } }
}`;


async function fetchGraphQL(url, query, variables) {
    const response = await fetch(url, {
        method: "POST", headers, body: JSON.stringify({ query, variables })
    });
    if (!response.ok) throw new Error(`HTTP Error: ${response.status}`);
    return response.json();
}

// Дані сеансу (зал, місця, 2D/3D). Якщо розширений запит не спрацював — пробуємо базовий.
async function fetchSessionData(id) {
    const r = await fetchGraphQL(API_SESSION_URL, seatsQuery, { id });
    if (r.data?.sessionById) return r;
    return fetchGraphQL(API_SESSION_URL, seatsQueryBasic, { id });
}

// ===== Адаптер до API Планети Кіно (для збирача) =====

// Список сеансів кінотеатру за діапазон днів (UTC-дати, як і раніше): [{ id, movie, startMs }]
async function fetchCatalog(cinemaCode, fromDay, toDay) {
    const r = await fetchGraphQL(API_CATALOG_URL, scheduleQuery, {
        cinemaId: toCinemaGid(cinemaCode),
        offlineStartAtOrAfter: `${fromDay}T00:00:00.000Z`,
        offlineStartAtOrBefore: `${toDay}T23:59:59.000Z`
    });
    const nodes = r.data?.fullMovies?.nodes;
    if (!Array.isArray(nodes)) throw new Error('Каталог: неочікувана відповідь API');
    const items = [];
    nodes.forEach(movie => (movie.offlineRental?.sessions || []).forEach(sess => {
        const startMs = new Date(sess.startSessionAt).getTime();
        if (sess.id && Number.isFinite(startMs)) items.push({ id: sess.id, movie: movie.name, startMs });
    }));
    return items;
}

// Зал, 2D/3D, тривалість та кількість проданих/заброньованих місць одного сеансу (або null, якщо API не віддав)
async function fetchSessionCounts(id) {
    const r = await fetchSessionData(id);
    const info = r.data?.sessionById;
    const rows = info?.cinemaHall?.rows;
    if (!info || !Array.isArray(rows)) return null;

    let sold = 0, booked = 0, seats = 0;
    rows.forEach(row => (row.seats || []).forEach(seat => {
        seats++;
        if (seat.state === 'SOLD') sold++;
        else if (seat.state === 'BOOKED' || seat.state === 'RESERVED') booked++;
    }));

    // Тривалість береться з API (endSessionAt - startSessionAt)
    let duration = null;
    if (info.startSessionAt && info.endSessionAt) {
        const minutes = Math.round((new Date(info.endSessionAt) - new Date(info.startSessionAt)) / 60000);
        if (Number.isFinite(minutes) && minutes > 0 && minutes < 600) duration = minutes;
    }
    return { hall: info.cinemaHall?.name || null, dimension: info.dimensionType || null, duration, seats, sold, booked };
}

// ===== База даних і збирач =====
// На Render диск змонтовано в /var/data (змінна середовища DATA_DIR). Локально — папка ./data.
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const store = createStore(path.join(DATA_DIR, 'visitors.db'));
const collector = createCollector({ store, api: { fetchCatalog, fetchSession: fetchSessionCounts }, cinemas: ACTIVE_CINEMAS });

const isValidDate = (d) => typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d);

app.get('/api/cinemas', (req, res) => {
    res.json({
        default: DEFAULT_CINEMA,
        cinemas: [...CINEMAS]
            .sort((a, b) => cityRank(a.city) - cityRank(b.city)) // сортування стабільне: порядок у місті зберігається
            .map(({ id, city, name, slug }) => ({ id, city, name, slug }))
    });
});

// Дані беруться з бази. Якщо для дати ще нічого немає — одноразово добираються з API.
// force: true — кнопка «Оновити»: примусово оновити цей кінотеатр на цю дату (не частіше ніж раз на хвилину).
async function ticketsHandler(req, res, params) {
    try {
        const date = params.date;
        if (!isValidDate(date)) return res.status(400).json({ error: "Вкажіть дату у форматі РРРР-ММ-ДД" });
        const cinemaCode = resolveCinema(params.cinema);
        if (!cinemaCode) return res.status(400).json({ error: "Невідомий кінотеатр" });

        const force = params.force === true || params.force === 'true' || params.force === '1';
        res.json(await collector.getReport(cinemaCode, date, { force }));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Помилка при зборі даних" });
    }
}
app.post('/api/tickets', (req, res) => ticketsHandler(req, res, req.body || {}));
app.get('/api/tickets', (req, res) => ticketsHandler(req, res, req.query));

// Спільні фільтри статистики й рекордів: кінотеатри, фільм, формат, мова оригіналу
function statsFilters(q) {
    const wanted = String(q.cinemas || '').split(',').map(x => x.trim()).filter(Boolean);
    let ids = [...new Set(wanted)].filter(id => CINEMA_BY_ID[id]);
    if (!ids.length) ids = ACTIVE_CINEMAS.map(c => c.id);
    return {
        ids,
        movie: typeof q.movie === 'string' ? q.movie.slice(0, 200) : '',
        format: FORMAT_KEYS.includes(q.format) ? q.format : '',
        ov: q.ov === '1' || q.ov === 'true'
    };
}

// Статистика: ?from=РРРР-ММ-ДД&to=РРРР-ММ-ДД&cinemas=13,5&movie=Назва&format=imax&ov=1
app.get('/api/stats', (req, res) => {
    try {
        const q = req.query;
        const today = toDay(Date.now());
        let to = isValidDate(q.to) ? q.to : today;
        let from = isValidDate(q.from) ? q.from : addDays(to, -6);
        if (from > to) [from, to] = [to, from];
        if (addDays(from, 366) < to) from = addDays(to, -366);

        res.json(buildStats({
            store, cinemas: ACTIVE_CINEMAS, from, to, ...statsFilters(q),
            cmp: isValidDate(q.cmp) && q.cmp < from ? q.cmp : ''
        }));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Помилка при розрахунку статистики" });
    }
});

// Рекорди: ?cinemas=13,5&movie=Назва&format=imax&ov=1 (запитується, лише коли блок «Рекорди» розгорнуто)
app.get('/api/records', (req, res) => {
    try {
        res.json(buildRecords({ store, cinemas: ACTIVE_CINEMAS, ...statsFilters(req.query) }));
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Помилка при розрахунку рекордів" });
    }
});

// Сторінка статистики та бібліотека графіків (береться з node_modules, версія зафіксована в package-lock.json)
app.get('/stats', (req, res) => res.sendFile(path.join(__dirname, 'public', 'stats.html')));
app.get('/vendor/chart.umd.js', (req, res) =>
    res.sendFile(path.join(__dirname, 'node_modules', 'chart.js', 'dist', 'chart.umd.js'), { maxAge: '7d' }));

// Стан збирача: коли востаннє оновлювались дані по кожному кінотеатру, чи були помилки, розмір бази
app.get('/api/status', (req, res) => res.json(collector.status()));

// Окремі адреси для кожного кінотеатру: /relux, /forum, /king-cross
ACTIVE_CINEMAS.forEach(({ slug }) => {
    app.get('/' + slug, (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'index.html'));
    });
});

const PORT = process.env.PORT || 3000;
const server = app.listen(PORT, () => {
    console.log(`Сервер працює: http://localhost:${PORT}  (база: ${store.file})`);
    if (process.env.DISABLE_COLLECTOR !== '1') collector.start();   // DISABLE_COLLECTOR=1 — для локальної перевірки без запитів до API
});

// Render надсилає SIGTERM під час деплою — закриваємо базу охайно
function shutdown() {
    collector.stop();
    server.close(() => { store.close(); process.exit(0); });
    setTimeout(() => { store.close(); process.exit(0); }, 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
