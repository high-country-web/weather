async function json(endpoint, params) {
  const url = new URL(endpoint);
  url.search = new URLSearchParams(params);
  const response = await fetch(url, { signal: AbortSignal.timeout(8500), redirect: 'error' });
  if (!response.ok) throw new Error('Weather request failed');
  return response.json();
}

// Legacy clients consume parallel arrays, including nulls for expired periods.
function columns(rows) {
  if (!rows.length) return {};
  return Object.fromEntries(
    Object.keys(rows[0]).map((key) => [key, rows.map((row) => row[key] ?? null)]),
  );
}

async function search(query) {
  const [name, ...regions] = query.split(',').map((s) => s.trim());
  if (name.length < 2) return { location: { latitude: [] } };
  const { results = [] } = await json('https://geocoding-api.open-meteo.com/v1/search', {
    name,
    count: 50,
    language: 'en',
  });
  const locations = results
    .filter((r) => r.feature_code?.startsWith('PPL'))
    .map((r) => ({
      city: r.name,
      displayName: r.name,
      latitude: r.latitude,
      longitude: r.longitude,
      adminDistrict: r.admin1,
      country: r.country,
      ianaTimeZone: r.timezone,
      adminDistrictCode: r.country_code === 'US' ? states.get(r.admin1) : undefined,
      countryCode: r.country_code,
    }))
    .filter((r) =>
      regions.every((region) =>
        [r.adminDistrict, r.adminDistrictCode, r.country, r.countryCode].some(
          (value) => value?.toLowerCase() === region.toLowerCase(),
        ),
      ),
    );
  return { location: { latitude: [], ...columns(locations.slice(0, 12)) } };
}

const states = new Map(
  'Alabama|Alaska|Arizona|Arkansas|California|Colorado|Connecticut|Delaware|District of Columbia|Florida|Georgia|Hawaii|Idaho|Illinois|Indiana|Iowa|Kansas|Kentucky|Louisiana|Maine|Maryland|Massachusetts|Michigan|Minnesota|Mississippi|Missouri|Montana|Nebraska|Nevada|New Hampshire|New Jersey|New Mexico|New York|North Carolina|North Dakota|Ohio|Oklahoma|Oregon|Pennsylvania|Rhode Island|South Carolina|South Dakota|Tennessee|Texas|Utah|Vermont|Virginia|Washington|West Virginia|Wisconsin|Wyoming'
    .split('|')
    .map((state, i) => [
      state,
      'AL AK AZ AR CA CO CT DE DC FL GA HI ID IL IN IA KS KY LA ME MD MA MI MN MS MO MT NE NV NH NJ NM NY NC ND OH OK OR PA RI SC SD TN TX UT VT VA WA WV WI WY'.split(
        ' ',
      )[i],
    ]),
);

// Translate WMO weather codes to the artwork and narration IDs in the players.
function condition(code, day) {
  const [iconCode, wxPhraseLong] = (() => {
    if (code === 0) return day ? [32, 'Sunny'] : [31, 'Clear'];
    if (code === 1) return day ? [34, 'Mostly Sunny'] : [33, 'Mostly Clear'];
    if (code === 2) return [day ? 30 : 29, 'Partly Cloudy'];
    if (code === 3) return [26, 'Cloudy'];
    if (code === 45 || code === 48) return [20, 'Fog'];
    if (code === 56 || code === 57) return [8, 'Freezing Drizzle'];
    if (code === 66 || code === 67) return [10, 'Freezing Rain'];
    if (code >= 51 && code <= 55) return [9, 'Drizzle'];
    if (code >= 61 && code <= 65) return [12, 'Rain'];
    if (code >= 71 && code <= 77) return [16, 'Snow'];
    if (code >= 80 && code <= 82) return [11, 'Showers'];
    if (code === 85 || code === 86) return [14, 'Snow Showers'];
    if (code >= 95) return [4, 'Thunderstorms'];
    throw new Error('Missing weather code');
  })();
  return { iconCode, iconCodeExtend: iconCode * 100, wxPhraseLong };
}

const weekday = (time) =>
  new Date(time.slice(0, 10) + 'T12:00Z').toLocaleDateString('en-US', {
    weekday: 'long',
    timeZone: 'UTC',
  });
const round = Math.round;
function readings(temp, apparent, speed, degrees) {
  const temperature = round(temp);
  const feels = round(apparent ?? temp);
  return {
    temperature,
    temperatureFeelsLike: feels,
    temperatureHeatIndex: temperature >= 80 ? feels : temperature,
    temperatureWindChill: temperature <= 50 ? feels : temperature,
    windSpeed: round(speed),
    windDirectionCardinal: 'N NNE NE ENE E ESE SE SSE S SSW SW WSW W WNW NW NNW'.split(' ')[
      round(degrees / 22.5) % 16
    ],
  };
}

async function forecast(geocode) {
  const [latitude, longitude] = geocode.split(',');
  const fields =
    'temperature_2m,apparent_temperature,weather_code,is_day,wind_speed_10m,wind_direction_10m';
  const {
    current: c,
    hourly: h,
    daily: d,
    utc_offset_seconds: offset,
  } = await json('https://api.open-meteo.com/v1/forecast', {
    latitude,
    longitude,
    timezone: 'auto',
    temperature_unit: 'fahrenheit',
    wind_speed_unit: 'mph',
    forecast_days: 8,
    current: fields + ',relative_humidity_2m,dew_point_2m,pressure_msl,wind_gusts_10m,visibility',
    hourly: fields + ',precipitation_probability,pressure_msl',
    daily: 'temperature_2m_max,temperature_2m_min,sunrise,sunset,weather_code',
  });
  if (!Number.isFinite(c.temperature_2m) || !Number.isFinite(c.pressure_msl))
    throw new Error('Missing conditions');
  const start = h.time.findIndex((time) => time >= c.time);
  const change = c.pressure_msl - h.pressure_msl[Math.max(0, start - 3)];
  const current = {
    ...condition(c.weather_code, c.is_day),
    ...readings(c.temperature_2m, c.apparent_temperature, c.wind_speed_10m, c.wind_direction_10m),
    validTimeUtc: Date.parse(c.time + 'Z') / 1000 - offset,
    validTimeLocal: c.time,
    pressureAltimeter: c.pressure_msl / 33.8639,
    pressureTendencyTrend: change > 0.5 ? 'Rising' : change < -0.5 ? 'Falling' : 'Steady',
    pressureTendencyCode: change > 0.5 ? 1 : change < -0.5 ? 2 : 0,
    relativeHumidity: round(c.relative_humidity_2m),
    temperatureDewPoint: round(c.dew_point_2m),
    windGust: round(c.wind_gusts_10m),
    visibility: round(c.visibility / 1609.344),
    sunriseTimeLocal: d.sunrise[0],
    sunsetTimeLocal: d.sunset[0],
  };
  const hourly = columns(
    h.time.slice(start, start + 48).map((time, j) => {
      const i = start + j;
      return {
        validTimeLocal: time,
        dayOfWeek: weekday(time),
        precipChance: h.precipitation_probability[i],
        ...condition(h.weather_code[i], h.is_day[i]),
        ...readings(
          h.temperature_2m[i],
          h.apparent_temperature[i],
          h.wind_speed_10m[i],
          h.wind_direction_10m[i],
        ),
      };
    }),
  );
  const daily = {
    dayOfWeek: d.time.map(weekday),
    temperatureMax: d.temperature_2m_max.map(round),
    temperatureMin: d.temperature_2m_min.map(round),
    sunriseTimeLocal: d.sunrise,
    sunsetTimeLocal: d.sunset,
    validTimeLocal: d.time.map((date) => date + 'T07:00'),
  };
  const periods = d.time.flatMap((date, i) =>
    [true, false].map((day) => {
      const hour = i * 24 + (day ? 14 : 22);
      const weather = condition(h.weather_code[hour] ?? d.weather_code[i], day);
      const temperature = day ? daily.temperatureMax[i] : daily.temperatureMin[i];
      const windSpeed = round(h.wind_speed_10m[hour]);
      const daypartName =
        i === 0 ? (day ? 'Today' : 'Tonight') : daily.dayOfWeek[i] + (day ? '' : ' night');
      return {
        ...weather,
        temperature,
        windSpeed,
        daypartName,
        dayOrNight: day ? 'D' : 'N',
        qualifierCode: null,
        narrative:
          weather.wxPhraseLong +
          '. ' +
          (day ? 'High' : 'Low') +
          ' near ' +
          temperature +
          'F. Winds around ' +
          windSpeed +
          ' mph.',
      };
    }),
  );
  const parts = columns(periods);
  if (Number(c.time.slice(11, 13)) >= 18)
    for (const values of Object.values(parts)) values[0] = null;
  daily.daypart = [parts];
  return { current, hourly, daily };
}

module.exports = { forecast, search, readings };
