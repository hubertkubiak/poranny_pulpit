import express from 'express';

const PORT = Number(process.env.PORT ?? 3000);
const DEFAULT_LOCATION = { lat: 52.23, lon: 21.01, place: 'Warszawa' };
const CURRENCIES = ['EUR', 'USD', 'CHF', 'GBP'];
// Max entries in the per-coordinate caches (weather and place names).
const COORDS_CACHE_LIMIT = 100;
// The place name is optional: past this time the weather goes out with `place: null`.
const PLACE_TIMEOUT_MS = 2000;
const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

// The shell has no remotes hardcoded: it reads this manifest at startup.
// Removing an entry here (and restarting the API) removes a widget without rebuilding the shell.
// Locally the remotes run on localhost; in production their URLs come from env vars (render.yaml).
export const FEDERATION_MANIFEST = {
  'mfe-weather': `${process.env.MFE_WEATHER_URL ?? 'http://localhost:4201'}/remoteEntry.json`,
  'mfe-rates': `${process.env.MFE_RATES_URL ?? 'http://localhost:4202'}/remoteEntry.json`,
  'mfe-dog': `${process.env.MFE_DOG_URL ?? 'http://localhost:4203'}/remoteEntry.json`,
};

// Origins allowed to call the API: the shell and the remotes (each also runs standalone).
// ALLOWED_ORIGINS is a comma-separated list; without it only the local dev servers are allowed.
const ALLOWED_ORIGINS = new Set(
  (process.env.ALLOWED_ORIGINS ??
    'http://localhost:4200,http://localhost:4201,http://localhost:4202,http://localhost:4203')
    .split(',')
    .map((origin) => origin.trim()),
);

const USER_AGENT = `poranny-pulpit/1.0 (kontakt: ${process.env.NOMINATIM_CONTACT ?? 'brak'})`;

const DOG_CAPTIONS = [
  'Dzisiejszy patron spokojnych poranków',
  'Oficjalny degustator pierwszej kawy',
  'Dyżurny od dobrego humoru',
  'Główny specjalista ds. drzemek',
  'Kierownik działu merdania',
  'Ambasador niespiesznych spacerów',
  'Strażnik ciepłego koca',
  'Rzecznik prasowy śniadania',
  'Konsultant ds. przytulania',
  'Mistrz porannego przeciągania się',
];

// WMO weather interpretation codes -> Polish description.
const WMO_DESCRIPTIONS = {
  0: 'Bezchmurnie',
  1: 'Przeważnie słonecznie',
  2: 'Częściowe zachmurzenie',
  3: 'Pochmurno',
  45: 'Mgła',
  48: 'Mgła osadzająca szadź',
  51: 'Lekka mżawka',
  53: 'Mżawka',
  55: 'Gęsta mżawka',
  56: 'Marznąca mżawka',
  57: 'Gęsta marznąca mżawka',
  61: 'Słaby deszcz',
  63: 'Deszcz',
  65: 'Ulewny deszcz',
  66: 'Marznący deszcz',
  67: 'Silny marznący deszcz',
  71: 'Słabe opady śniegu',
  73: 'Opady śniegu',
  75: 'Intensywne opady śniegu',
  77: 'Ziarnisty śnieg',
  80: 'Przelotny deszcz',
  81: 'Przelotne opady deszczu',
  82: 'Gwałtowne ulewy',
  85: 'Przelotny śnieg',
  86: 'Intensywny przelotny śnieg',
  95: 'Burza',
  96: 'Burza z gradem',
  99: 'Silna burza z gradem',
};

// ---------- pure helpers ----------

export function roundCoord(value) {
  return Math.round(value * 100) / 100;
}

export function parseCoords(query) {
  const lat = toNumber(query.lat);
  const lon = toNumber(query.lon);
  const valid = lat !== null && lon !== null && Math.abs(lat) <= 90 && Math.abs(lon) <= 180;
  if (!valid) return { ...DEFAULT_LOCATION, isDefault: true };
  return { lat: roundCoord(lat), lon: roundCoord(lon), isDefault: false };
}

function toNumber(value) {
  if (typeof value !== 'string' || value.trim() === '') return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

export function describeWeather(code) {
  return WMO_DESCRIPTIONS[code] ?? 'Brak opisu';
}

export function normalizeWeather(raw) {
  const currentHour = raw.current.time.slice(0, 13); // "2026-10-31T08"
  const start = Math.max(
    0,
    raw.hourly.time.findIndex((time) => time.slice(0, 13) >= currentHour),
  );
  return {
    temperature: Math.round(raw.current.temperature_2m),
    feelsLike: Math.round(raw.current.apparent_temperature),
    description: describeWeather(raw.current.weather_code),
    min: Math.round(raw.daily.temperature_2m_min[0]),
    max: Math.round(raw.daily.temperature_2m_max[0]),
    hourly: raw.hourly.time.slice(start, start + 12).map((time, i) => ({
      time: time.slice(11, 16),
      temperature: raw.hourly.temperature_2m[start + i],
    })),
  };
}

export function pickPlace(raw) {
  const address = raw?.address ?? {};
  return address.city ?? address.town ?? address.village ?? address.municipality ?? null;
}

export function normalizeCurrency(raw) {
  const history = raw.rates.map((rate) => rate.mid);
  const last = raw.rates.at(-1);
  const previous = raw.rates.at(-2) ?? last;
  const change = last.mid - previous.mid;
  return {
    code: raw.code,
    name: raw.currency,
    rate: last.mid,
    date: last.effectiveDate,
    change: Number(change.toFixed(4)),
    changePercent: Number(((change / previous.mid) * 100).toFixed(2)),
    history,
  };
}

export function breedFromUrl(url) {
  const slug = new URL(url).pathname.split('/')[2] ?? '';
  const [main, sub] = slug.split('-');
  const name = capitalize(main ?? '');
  return sub ? `${name} (${sub})` : name;
}

function capitalize(text) {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

// "Today" means today in Poland, whatever timezone the server runs in.
const TIME_ZONE = 'Europe/Warsaw';
const isoDateFormat = new Intl.DateTimeFormat('en-CA', { timeZone: TIME_ZONE });
const partsFormat = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  hourCycle: 'h23',
  year: 'numeric',
  month: 'numeric',
  day: 'numeric',
  hour: 'numeric',
  minute: 'numeric',
  second: 'numeric',
});

// Offset of Warsaw time from UTC at the given instant, in ms (+1 h in winter, +2 h in summer).
function zoneOffset(timestamp) {
  const p = Object.fromEntries(partsFormat.formatToParts(timestamp).map(({ type, value }) => [type, +value]));
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(timestamp / 1000) * 1000;
}

// "YYYY-MM-DD" in Warsaw.
export function isoDate(now = new Date()) {
  return isoDateFormat.format(now);
}

// Timestamp of the next midnight in Warsaw.
export function endOfDay(now = new Date()) {
  const [year, month, day] = isoDate(now).split('-').map(Number);
  const midnightAsUtc = Date.UTC(year, month - 1, day + 1);
  return midnightAsUtc - zoneOffset(midnightAsUtc - zoneOffset(midnightAsUtc));
}

// NBP publishes table A on business days around noon. Until today's quote is in,
// re-check every hour; once it is, keep it until midnight.
export function ratesExpiry(rates, now = new Date()) {
  return rates.date === isoDate(now) ? endOfDay(now) : now.getTime() + HOUR;
}

// ---------- cache ----------

// Tiny in-memory cache: Map of { data, expiresAt }, the oldest entry is evicted past the limit.
// `ttl` is either milliseconds or a function (data) => expiresAt timestamp.
// When the upstream API fails, stale data is better than nothing.
// Concurrent misses for the same key share one in-flight load instead of each hitting upstream.
const inFlight = new WeakMap();

export async function cached(store, key, ttl, load, limit = Infinity) {
  const hit = store.get(key);
  if (hit && hit.expiresAt > Date.now()) return hit.data;
  if (!inFlight.has(store)) inFlight.set(store, new Map());
  const pending = inFlight.get(store);
  if (!pending.has(key)) {
    pending.set(key, refresh(store, key, ttl, load, limit).finally(() => pending.delete(key)));
  }
  try {
    return await pending.get(key);
  } catch (err) {
    if (hit) return hit.data;
    throw err;
  }
}

async function refresh(store, key, ttl, load, limit) {
  const data = await load();
  store.delete(key);
  store.set(key, { data, expiresAt: typeof ttl === 'function' ? ttl(data) : Date.now() + ttl });
  if (store.size > limit) store.delete(store.keys().next().value);
  return data;
}

// Nominatim policy: max 1 request per second. Every call waits for the previous one + 1 s.
let nominatimQueue = Promise.resolve();
export function throttle(task, gapMs = 1000) {
  const run = nominatimQueue.then(task);
  nominatimQueue = run.catch(() => {}).then(() => new Promise((r) => setTimeout(r, gapMs)));
  return run;
}

// Rejects if `promise` does not settle within `ms`. The original promise keeps running,
// so a slow Nominatim lookup still lands in the cache for the next request.
export function withTimeout(promise, ms) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`timeout after ${ms} ms`)), ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

async function fetchJson(url, headers = {}) {
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error(`${response.status} ${url.split('?')[0]}`);
  return response.json();
}

// ---------- data sources ----------

const weatherCache = new Map();
const placeCache = new Map();
const ratesCache = new Map();
const dogCache = new Map();

function loadWeather({ lat, lon }) {
  const url =
    `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}` +
    '&current=temperature_2m,apparent_temperature,weather_code' +
    '&hourly=temperature_2m&daily=temperature_2m_min,temperature_2m_max' +
    '&forecast_days=2&timezone=auto';
  return cached(weatherCache, `${lat},${lon}`, 15 * MINUTE, async () =>
    normalizeWeather(await fetchJson(url)), COORDS_CACHE_LIMIT);
}

function loadPlace({ lat, lon, isDefault }) {
  if (isDefault) return Promise.resolve(DEFAULT_LOCATION.place);
  const url =
    `https://nominatim.openstreetmap.org/reverse?lat=${lat}&lon=${lon}` +
    '&format=jsonv2&zoom=10&accept-language=pl';
  return cached(placeCache, `${lat},${lon}`, 7 * DAY, async () =>
    pickPlace(await throttle(() => fetchJson(url, { 'User-Agent': USER_AGENT }))), COORDS_CACHE_LIMIT);
}

function loadRates() {
  return cached(ratesCache, 'rates', (rates) => ratesExpiry(rates), async () => {
    const currencies = await Promise.all(
      CURRENCIES.map(async (code) =>
        normalizeCurrency(
          await fetchJson(`https://api.nbp.pl/api/exchangerates/rates/a/${code}/last/10/?format=json`),
        ),
      ),
    );
    return { date: currencies[0].date, currencies };
  });
}

function loadDog() {
  return cached(dogCache, 'dog', () => endOfDay(), async () => {
    const raw = await fetchJson('https://dog.ceo/api/breeds/image/random');
    return {
      imageUrl: raw.message,
      breed: breedFromUrl(raw.message),
      caption: DOG_CAPTIONS[Math.floor(Math.random() * DOG_CAPTIONS.length)],
    };
  });
}

// ---------- HTTP ----------

export const app = express();

app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
  }
  next();
});

app.get('/api/federation-manifest', (req, res) => {
  res.json(FEDERATION_MANIFEST);
});

app.get('/api/weather', async (req, res) => {
  const coords = parseCoords(req.query);
  const [weather, place] = await Promise.allSettled([
    loadWeather(coords),
    withTimeout(loadPlace(coords), PLACE_TIMEOUT_MS),
  ]);
  if (weather.status === 'rejected') {
    // fetchJson strips the query string from errors, so coordinates never reach the logs.
    console.error('weather:', weather.reason.message);
    return res.status(502).json({ error: 'Nie udało się pobrać pogody' });
  }
  res.json({
    place: place.status === 'fulfilled' ? place.value : null,
    defaultLocation: coords.isDefault,
    ...weather.value,
  });
});

app.get('/api/rates', async (req, res) => {
  try {
    res.json(await loadRates());
  } catch (err) {
    console.error('rates:', err.message);
    res.status(502).json({ error: 'Nie udało się pobrać kursów walut' });
  }
});

app.get('/api/dog', async (req, res) => {
  try {
    res.json(await loadDog());
  } catch (err) {
    console.error('dog:', err.message);
    res.status(502).json({ error: 'Nie udało się pobrać psa dnia' });
  }
});

if (import.meta.main) {
  if (!process.env.NOMINATIM_CONTACT) {
    console.warn('Brak NOMINATIM_CONTACT w api/.env, Nominatim może odrzucać zapytania (403).');
  }
  app.listen(PORT, () => console.log(`API: http://localhost:${PORT}`));
}
