const test = require('node:test');
const assert = require('node:assert/strict');
const weather = require('./weather-provider');
const key = 'fake-contributor-credential';
const run = (path, warn = () => {}) => weather(new URL(path, 'http://localhost'), key, warn);
const now = Math.floor(Date.now() / 1000);
const date = '2026-01-01';
const times = Array.from({ length: 192 }, (_, i) =>
  new Date(Date.UTC(2026, 0, 1, i)).toISOString().slice(0, 16),
);
const series = (value) => times.map(() => value);
function model() {
  return Response.json({
    current: {
      time: times[0],
      temperature_2m: 50,
      pressure_msl: 1010,
      weather_code: 3,
      wind_speed_10m: 3,
      wind_direction_10m: 90,
    },
    utc_offset_seconds: 0,
    hourly: {
      time: times,
      weather_code: series(3),
      temperature_2m: series(50),
      wind_speed_10m: series(3),
      wind_direction_10m: series(90),
      precipitation_probability: series(0),
      apparent_temperature: series(49),
      pressure_msl: series(1010),
      is_day: series(1),
    },
    daily: {
      time: times.filter((_, i) => i % 24 === 0).map((t) => t.slice(0, 10)),
      sunrise: [],
      sunset: [],
      temperature_2m_max: series(60).slice(0, 8),
      temperature_2m_min: series(40).slice(0, 8),
      weather_code: series(3).slice(0, 8),
    },
  });
}
test('selected coordinates drive station and forecast, sharing the model across players', async (t) => {
  const stations = [],
    coords = [];
  let count = 0;
  t.mock.method(global, 'fetch', async (url) => {
    if (url.host === 'api.open-meteo.com') {
      count++;
      return model();
    }
    if (url.searchParams.get('geocode')) coords.push(url.searchParams.get('geocode'));
    if (url.pathname.endsWith('/near'))
      return Response.json({
        location: {
          stationId: ['failed', 'old', 'valid'],
          qcStatus: [0, 1, 1],
          distanceKm: [1, 2, 3],
        },
      });
    if (url.pathname.endsWith('/current')) {
      const id = url.searchParams.get('stationId');
      stations.push(id);
      return Response.json({
        observations: [
          { epoch: id === 'old' ? now - 7200 : now, imperial: { temp: 72 }, humidity: 45 },
        ],
      });
    }
    return Response.json({
      validTimeLocal: [date + 'T07:00'],
      temperatureMax: [77],
      daypart: [{ temperature: [77, 42], narrative: ['Warm', 'Cool'] }],
    });
  });
  const [current, daily, hourly] = await Promise.all(
    ['observations/current', 'forecast/daily/7day', 'forecast/hourly/2day'].map((p) =>
      run('/v3/wx/' + p + '?geocode=40,-74'),
    ),
  );
  assert.deepEqual(coords, ['40,-74', '40,-74']);
  assert.deepEqual(stations, ['old', 'valid']);
  assert.equal(count, 1);
  assert.equal(current.temperature, 72);
  assert.equal(current.wxPhraseLong, 'Cloudy');
  assert.equal(daily.daypart[0].narrative[0], 'Warm');
  assert.equal(daily.temperatureMax[0], 77);
  assert.equal(daily.temperatureMax[7], 60);
  assert.equal(hourly.temperature.length, 48);
});
test('provider failure falls back without logging credentials', async (t) => {
  const warnings = [];
  t.mock.method(global, 'fetch', async (url) =>
    url.host === 'api.weather.com' ? new Response(key, { status: 403 }) : model(),
  );
  const result = await run('/v3/wx/observations/current?geocode=35,-82', (msg) =>
    warnings.push(msg),
  );
  assert.equal(result.temperature, 50);
  assert.equal(warnings.length, 1);
  assert.ok(!JSON.stringify([result, warnings]).includes(key));
});
test('search prefers contributor results and rejects echoed credentials', async (t) => {
  t.mock.method(global, 'fetch', async (url) => {
    if (url.host !== 'api.weather.com')
      return Response.json({
        results: [{ name: 'Boone', feature_code: 'PPL', latitude: 36, longitude: -81 }],
      });
    const city = url.searchParams.get('query');
    return Response.json({
      location: {
        latitude: [1],
        longitude: [2],
        city: [city],
        extra: city === 'Boone' ? key : 'ignored',
      },
    });
  });
  assert.deepEqual((await run('/v3/location/search?query=Paris')).location.city, ['Paris']);
  assert.deepEqual((await run('/v3/location/search?query=Boone')).location.latitude, [36]);
});
