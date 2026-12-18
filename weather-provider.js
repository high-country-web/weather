const { forecast, search, readings } = require('./open-meteo');
const cache = new Map();

// All players share one forecast per location, including concurrent startup requests.
async function cached(key, load) {
  const prior = cache.get(key);
  if (prior?.expires > Date.now()) return prior.request;
  if (cache.size >= 200) cache.delete(cache.keys().next().value);
  const request = load();
  cache.set(key, { request, expires: Date.now() + 600000 });
  try {
    const result = await request;
    if (result === null && cache.get(key)?.request === request)
      cache.get(key).expires = Date.now() + 60000;
    return result;
  } catch (err) {
    if (cache.get(key)?.request === request) cache.delete(key);
    throw err;
  }
}

module.exports = async function weather(url, key, warn) {
  const path = url.pathname;
  if (path === '/v3/location/search') {
    const query = url.searchParams.get('query').trim();
    if (key) {
      const result = await primary(
        'search:' + query,
        async () => {
          const { location } = await request(
            '/v3/location/search',
            { query, locationType: 'city', language: 'en-US' },
            key,
          );
          if (
            !location?.latitude?.length ||
            !location.longitude?.length ||
            !(location.city || location.displayName)
          )
            throw new Error();
          return {
            location: Object.fromEntries(
              [
                'latitude',
                'longitude',
                'city',
                'displayName',
                'adminDistrict',
                'adminDistrictCode',
                'country',
                'ianaTimeZone',
              ].map((field) => [field, location[field]]),
            ),
          };
        },
        warn,
      );
      if (result) return result;
    }
    return cached('open-search:' + query, () => search(query));
  }
  if (path === '/v3/alerts/headlines') return { alerts: [] };
  if (path.includes('/almanac/') || path.includes('v3-wx-almanac')) return {};
  const type = path.includes('/forecast/daily/')
    ? 'daily'
    : path.includes('/forecast/hourly/')
      ? 'hourly'
      : path === '/v3/wx/observations/current'
        ? 'current'
        : null;
  if (!type) return null;
  const coords = url.searchParams.get('geocode') || '36.2168,-81.6746';
  const model = cached(coords, () => forecast(coords));
  if (!key || type === 'hourly') return (await model)[type];
  const loader = type === 'current' ? station : dailyForecast;
  const [base, wu] = await Promise.all([
    model.catch(() => null),
    primary(type + ':' + coords, () => loader(coords, key), warn),
  ]);
  if (!wu && !base) throw new Error('No weather available');
  if (!wu) return base[type];
  if (type === 'current') return mergeStation(base?.current, wu);
  if (!base) {
    if (path.endsWith('/7day')) throw new Error('Extended forecast unavailable');
    return wu;
  }
  return mergeDays(base.daily, wu);
};

// Contributor keys cover nearby stations and five-day forecasts. Never forward
// client parameters verbatim, provider errors or credentials to the browser.
async function request(path, params, key) {
  const url = new URL(path, 'https://api.weather.com');
  url.search = new URLSearchParams({ ...params, format: 'json', apiKey: key });
  const res = await fetch(url, { signal: AbortSignal.timeout(3500), redirect: 'error' });
  if (!res.ok || res.status === 204) throw new Error('Unavailable');
  const data = await res.json();
  const serialized = JSON.stringify(data);
  if (serialized.includes(key) || serialized.includes(encodeURIComponent(key)))
    throw new Error('Unsafe response');
  return data;
}

function primary(id, load, warn) {
  return cached('wu:' + id, async () => {
    try {
      return await load();
    } catch {
      warn('Weather Underground ' + id.split(':')[0] + ' unavailable, using Open-Meteo');
      return null;
    }
  });
}

function fresh(epoch) {
  const age = Date.now() / 1000 - epoch;
  return age >= -300 && age <= 1800;
}

async function station(geocode, key) {
  const { location } = await request('/v3/location/near', { geocode, product: 'pws' }, key);
  const candidates = location.stationId
    .map((id, i) => ({
      id,
      distance: location.distanceKm?.[i],
      qc: location.qcStatus?.[i],
      time: location.updateTimeUtc?.[i],
    }))
    .filter(
      (s) =>
        s.id &&
        Number(s.qc) !== 0 &&
        (s.time == null || fresh(s.time)) &&
        (s.distance == null || s.distance <= 30),
    )
    .sort((a, b) => a.distance - b.distance);
  for (const { id } of candidates.slice(0, 2)) {
    const { observations } = await request(
      '/v2/pws/observations/current',
      { stationId: id, units: 'e' },
      key,
    );
    const obs = observations?.[0];
    if (
      obs &&
      fresh(obs.epoch) &&
      Number(obs.qcStatus) !== 0 &&
      Number.isFinite(obs.imperial?.temp)
    )
      return obs;
  }
  throw new Error('No recent observations');
}

function mergeStation(base, obs) {
  const m = obs.imperial;
  const apparent = m.temp >= 80 ? m.heatIndex : m.temp <= 50 ? m.windChill : m.temp;
  const values = readings(m.temp, apparent, m.windSpeed ?? base?.windSpeed, obs.winddir);
  if (obs.winddir == null) values.windDirectionCardinal = base?.windDirectionCardinal ?? '';
  return {
    ...base,
    ...values,
    validTimeUtc: obs.epoch,
    pressureAltimeter: m.pressure ?? base?.pressureAltimeter,
    temperatureDewPoint: m.dewpt ?? base?.temperatureDewPoint,
    relativeHumidity: obs.humidity ?? base?.relativeHumidity,
    windGust: m.windGust ?? base?.windGust,
    wxPhraseLong: base?.wxPhraseLong ?? 'Unavailable',
    iconCode: base?.iconCode ?? 44,
    iconCodeExtend: base?.iconCodeExtend ?? 4400,
  };
}

async function dailyForecast(geocode, key) {
  const data = await request(
    '/v3/wx/forecast/daily/5day',
    { geocode, units: 'e', language: 'en-US' },
    key,
  );
  if (
    !data.validTimeLocal?.length ||
    !data.daypart?.[0]?.temperature?.length ||
    !data.daypart[0].narrative?.length
  )
    throw new Error('Incomplete forecast');
  return data;
}

// Align by local date so a midnight refresh cannot shift forecasts one day.
function mergeDays(model, wu) {
  const result = structuredClone(model);
  for (const [i, date] of model.validTimeLocal.entries()) {
    const j = wu.validTimeLocal.findIndex((value) => value?.slice(0, 10) === date.slice(0, 10));
    if (j < 0) continue;
    for (const field of Object.keys(model)) {
      if (field !== 'daypart' && wu[field]?.[j] != null) result[field][i] = wu[field][j];
    }
    const parts = wu.daypart[0];
    for (const night of [0, 1]) {
      const src = j * 2 + night;
      const dest = i * 2 + night;
      for (const [field, values] of Object.entries(result.daypart[0])) {
        if (dest === 0 && parts.daypartName?.[0] === null && j === 0) values[0] = null;
        else if (parts[field]?.[src] != null) values[dest] = parts[field][src];
      }
    }
  }
  return result;
}
