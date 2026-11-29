const express = require('express');
const cors = require('cors');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const API_CATALOG_URL = "https://api-mobile.planetakino.ua/graphql/movieCatalogQuery";
const API_SESSION_URL = "https://api-mobile.planetakino.ua/graphql/sessionById";
// ВСІ кінотеатри Планети Кіно (список з planetakino.ua/cinemas).
// id   — число з gid://cinema/<id>. Якщо id: null — кінотеатр показується в списку, але недоступний,
//        поки ви не впишете код (знайти його можна через /api/discover, див. нижче).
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

const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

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

const serverSessionCache = {};

async function getTicketsReport(targetDate, clientCachedSessions, cinemaCode) {
    const cinemaId = toCinemaGid(cinemaCode);
    const startTime = `${targetDate}T00:00:00.000Z`;
    const endTime = `${targetDate}T23:59:59.000Z`;

    const scheduleResult = await fetchGraphQL(API_CATALOG_URL, scheduleQuery, {
        cinemaId, offlineStartAtOrAfter: startTime, offlineStartAtOrBefore: endTime
    });

    // Кеш окремо для кожного кінотеатру, щоб сеанси різних кінотеатрів не змішувались
    const cacheKey = `${cinemaCode}_${targetDate}`;
    if (!serverSessionCache[cacheKey]) {
        serverSessionCache[cacheKey] = new Map();
    }
    const sessionMap = serverSessionCache[cacheKey];

    for (let session of sessionMap.values()) {
        session.isFresh = false;
    }

    if (clientCachedSessions && Array.isArray(clientCachedSessions)) {
        clientCachedSessions.forEach(cs => {
            if (!sessionMap.has(cs.id)) {
                sessionMap.set(cs.id, { id: cs.id, movieName: cs.movieName, time: cs.time, hall: cs.hall, isFresh: false });
            }
        });
    }

    if (scheduleResult.data?.fullMovies?.nodes) {
        scheduleResult.data.fullMovies.nodes.forEach(movie => {
            if (movie.offlineRental?.sessions) {
                movie.offlineRental.sessions.forEach(session => {
                    const time = new Date(session.startSessionAt).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });
                    
                    if (sessionMap.has(session.id)) {
                        const existingSession = sessionMap.get(session.id);
                        existingSession.isFresh = true;
                        existingSession.time = time;
                        existingSession.movieName = movie.name;
                    } else {
                        sessionMap.set(session.id, { id: session.id, movieName: movie.name, time: time, isFresh: true });
                    }
                });
            }
        });
    }

    const kyivNow = new Date(new Date().toLocaleString("en-US", {timeZone: "Europe/Kyiv"}));
    const [year, month, day] = targetDate.split('-').map(Number);

    for (let [id, session] of sessionMap.entries()) {
        if (!session.isFresh) {
            const [h, m] = session.time.split(':').map(Number);
            const sessionDate = new Date(year, month - 1, day, h, m, 0);

            if (sessionDate > kyivNow) {
                sessionMap.delete(id);
            }
        }
    }

    let allSessions = Array.from(sessionMap.values());
    allSessions.sort((a, b) => a.time.localeCompare(b.time));

    let totalSold = 0;
    const chronological = [];
    const groupedByHall = {};

    const chunkSize = 10;
    for (let i = 0; i < allSessions.length; i += chunkSize) {
        const chunk = allSessions.slice(i, i + chunkSize);
        
        const promises = chunk.map(async (session) => {
            try {
                const seatsResult = await fetchSessionData(session.id);
                return { session, seatsResult };
            } catch (error) {
                console.error(`Помилка для сеансу ${session.id}:`, error.message);
                return { session, seatsResult: null }; 
            }
        });

        const results = await Promise.all(promises);

        for (const { session, seatsResult } of results) {
            if (!seatsResult) continue;

            const hallName = seatsResult.data?.sessionById?.cinemaHall?.name || session.hall || "Невідомо";
            sessionMap.set(session.id, { ...sessionMap.get(session.id), hall: hallName });

            const rows = seatsResult.data?.sessionById?.cinemaHall?.rows || [];
            
            let soldForSession = 0;
            let bookedForSession = 0; // Змінна для підрахунку броні
            
            rows.forEach(row => {
                row.seats.forEach(seat => { 
                    if (seat.state === 'SOLD') {
                        soldForSession++;
                    } else if (seat.state === 'BOOKED' || seat.state === 'RESERVED') {
                        bookedForSession++;
                    }
                });
            });

            // Тривалість береться з API (endSessionAt - startSessionAt); якщо API не віддав — клієнт використає запасні значення
            const info = seatsResult.data?.sessionById;
            let apiDuration = null;
            if (info?.startSessionAt && info?.endSessionAt) {
                const minutes = Math.round((new Date(info.endSessionAt) - new Date(info.startSessionAt)) / 60000);
                if (Number.isFinite(minutes) && minutes > 0 && minutes < 600) apiDuration = minutes;
            }

            // Відправляємо booked окремим параметром
            const sessionData = { 
                id: session.id, 
                time: session.time, 
                movieName: session.movieName, 
                sold: soldForSession, 
                booked: bookedForSession, 
                hall: hallName, 
                dimension: info?.dimensionType || null, 
                apiDuration, 
                isFresh: session.isFresh 
            };
            
            chronological.push(sessionData);
            
            if (!groupedByHall[hallName]) groupedByHall[hallName] = [];
            groupedByHall[hallName].push(sessionData);
            
            totalSold += soldForSession;
        }

        if (i + chunkSize < allSessions.length) {
            await delay(300);
        }
    }

    return { date: targetDate, cinema: cinemaCode, total: totalSold, chronological, grouped: groupedByHall };
}

app.get('/api/cinemas', (req, res) => {
    res.json({
        default: DEFAULT_CINEMA,
        cinemas: [...CINEMAS]
            .sort((a, b) => cityRank(a.city) - cityRank(b.city)) // сортування стабільне: порядок у місті зберігається
            .map(({ id, city, name, slug }) => ({ id, city, name, slug }))
    });
});

app.post('/api/tickets', async (req, res) => {
    try {
        const { date, cachedSessions } = req.body;
        if (!date) return res.status(400).json({ error: "Вкажіть дату" });
        const cinemaCode = resolveCinema(req.body.cinema);
        if (!cinemaCode) return res.status(400).json({ error: "Невідомий кінотеатр" });

        const data = await getTicketsReport(date, cachedSessions, cinemaCode);
        res.json(data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Помилка при зборі даних" });
    }
});

app.get('/api/tickets', async (req, res) => {
    try {
        const date = req.query.date;
        if (!date) return res.status(400).json({ error: "Вкажіть дату" });
        const cinemaCode = resolveCinema(req.query.cinema);
        if (!cinemaCode) return res.status(400).json({ error: "Невідомий кінотеатр" });

        const data = await getTicketsReport(date, [], cinemaCode);
        res.json(data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Помилка при зборі даних" });
    }
});

// Допоміжний інструмент для пошуку кодів кінотеатрів.
// Відкрийте /api/discover у браузері (до 2-3 хвилин), скопіюйте весь JSON і надішліть розробнику.
// Для кожного коду 1..60, що має сеанси, показує: зали (з вибірки сеансів за весь тиждень),
// кількість сеансів і перші сеанси завтрашнього дня (час + фільм) — за ними код зіставляється
// з розкладом на planetakino.ua. Також пробує прочитати схему API (introspection),
// щоб знайти поле з назвою кінотеатру. Результат кешується на годину.
let discoverCache = null;
app.get('/api/discover', async (req, res) => {
    try {
        if (discoverCache && Date.now() - discoverCache.at < 3600 * 1000) return res.json(discoverCache.data);

        const kyivDate = (d) => d.toLocaleDateString('en-CA', { timeZone: 'Europe/Kyiv' });
        const fromD = kyivDate(new Date());
        const toD = kyivDate(new Date(Date.now() + 7 * 86400000));
        const tomorrow = kyivDate(new Date(Date.now() + 86400000));
        const hhmm = (iso) => new Date(iso).toLocaleTimeString('uk-UA', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Kyiv' });

        // 1) схема API: які поля є в типах, де може бути назва кінотеатру
        let schema;
        try {
            const r = await fetchGraphQL(API_CATALOG_URL,
                `{ queryFields: __schema { queryType { fields { name } } }
                   hall: __type(name: "CinemaHall") { fields { name } }
                   session: __type(name: "Session") { fields { name } }
                   cinema: __type(name: "Cinema") { fields { name } } }`, {});
            const names = (t) => (t?.fields || []).map(f => f.name);
            schema = r.errors ? { error: r.errors.map(e => e.message).slice(0, 3) } : {
                queryFields: names(r.data?.queryFields?.queryType ? { fields: r.data.queryFields.queryType.fields } : null),
                CinemaHall: names(r.data?.hall), Session: names(r.data?.session), Cinema: names(r.data?.cinema)
            };
        } catch (e) { schema = { error: String(e.message || e) }; }

        // 2) перебір кодів
        const found = [];
        for (let code = 1; code <= 60; code++) {
            try {
                const r = await fetchGraphQL(API_CATALOG_URL, scheduleQuery, {
                    cinemaId: toCinemaGid(code),
                    offlineStartAtOrAfter: `${fromD}T00:00:00.000Z`,
                    offlineStartAtOrBefore: `${toD}T23:59:59.000Z`
                });
                const sessions = [];
                (r.data?.fullMovies?.nodes || []).forEach(m =>
                    (m.offlineRental?.sessions || []).forEach(x =>
                        sessions.push({ id: x.id, movie: m.name, start: x.startSessionAt })));
                if (!sessions.length) continue;
                sessions.sort((x, y) => x.start.localeCompare(y.start));

                // зали: рівномірна вибірка до 40 сеансів за весь тиждень
                const step = Math.max(1, Math.floor(sessions.length / 40));
                const halls = new Set();
                for (let i = 0; i < sessions.length && halls.size < 30; i += step) {
                    try {
                        const sr = await fetchSessionData(sessions[i].id);
                        const n = sr.data?.sessionById?.cinemaHall?.name;
                        if (n) halls.add(n);
                    } catch (e) {}
                    await delay(120);
                }

                const tmr = sessions
                    .filter(x => kyivDate(new Date(x.start)) === tomorrow)
                    .slice(0, 8)
                    .map(x => `${hhmm(x.start)} ${x.movie}`);
                const known = CINEMA_BY_ID[String(code)];
                found.push({
                    code: String(code),
                    sessionsPerWeek: sessions.length,
                    halls: [...halls].sort((a, b) => a.localeCompare(b, 'uk', { numeric: true })),
                    tomorrowFirstSessions: tmr,
                    alreadyConfigured: known ? `${known.city} — ${known.name}` : null
                });
            } catch (e) {}
            await delay(150);
        }
        discoverCache = { at: Date.now(), data: { checked: "1..60", date: fromD, schema, found } };
        res.json(discoverCache.data);
    } catch (error) {
        console.error(error);
        res.status(500).json({ error: "Помилка пошуку кодів" });
    }
});

// Окремі адреси для кожного кінотеатру: /relux, /forum, /king-cross
ACTIVE_CINEMAS.forEach(({ slug }) => {
    app.get('/' + slug, (req, res) => {
        res.sendFile(path.join(__dirname, 'public', 'index.html'));
    });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Сервер працює: http://localhost:${PORT}`));
