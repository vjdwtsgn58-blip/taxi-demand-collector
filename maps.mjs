import { createServer } from 'node:http';
import { chromium } from 'playwright';
import { timingSafeEqual } from 'node:crypto';
import { readFile, rename, writeFile } from 'node:fs/promises';

const token = process.env.MAPS_COLLECTOR_TOKEN;
if (!token) throw new Error('Set MAPS_COLLECTOR_TOKEN');
let browserPromise;
async function getBrowser() {
  if (!browserPromise) {
    const pending = chromium.launch();
    browserPromise = pending;
    try {
      const browser = await pending;
      browser.once('disconnected', () => {
        if (browserPromise === pending) browserPromise = undefined;
      });
    } catch (error) {
      if (browserPromise === pending) browserPromise = undefined;
      throw error;
    }
  }
  const pending = browserPromise;
  if (!pending) throw new Error('Maps browser disconnected during launch');
  const browser = await pending;
  if (!browser.isConnected()) {
    if (browserPromise === pending) browserPromise = undefined;
    throw new Error('Maps browser disconnected; next scheduled attempt will relaunch');
  }
  return browser;
}
const origin = [56.834107, 60.522501];
const destination = [56.837238, 60.597888];
const interval = 30_000;
const snapshotPath = process.env.MAPS_SNAPSHOT_PATH ?? './maps-snapshot.json';
let latest;
let interactiveQuote = false;
let refreshing = false;
let retryAt = 0;
let consecutiveLimits = 0;

function applyRateLimit(header) {
  const now = Date.now();
  const advertised = /^\d+$/.test(header ?? '') ? Number(header) * 1000 : Date.parse(header) - now;
  const fallback = Math.min(60 * 60_000, 5 * 60_000 * 2 ** Math.min(consecutiveLimits++, 4));
  retryAt = Math.max(retryAt, now + Math.max(fallback, advertised || 0));
}
try {
  const saved = JSON.parse(await readFile(snapshotPath, 'utf8'));
  if (Number.isFinite(saved.price) && saved.price > 0 && Number.isFinite(saved.at)) latest = saved;
} catch (error) {
  if (error.code !== 'ENOENT') console.error('Unable to load snapshot:', error.message);
}

async function quote(lat, lon, target) {
  let page;
  try {
    const route = new URL('https://yandex.ru/maps/54/yekaterinburg/');
    route.search = new URLSearchParams({
      mode:'routes', rtt:'taxi', rtext:`${lat},${lon}~${target.join(",")}`
    });
    const browser = await getBrowser();
    page = await browser.newPage({locale:'ru-RU'});
    const navigation = await page.goto(route.href, {waitUntil:'domcontentloaded', timeout:15000});
    if (navigation?.status() === 429) applyRateLimit(await navigation.headerValue('retry-after'));
    if (navigation && !navigation.ok()) throw new Error('Maps HTTP ' + navigation.status());
    const amount = page.getByText(/^\s*[~≈]\s*[\d\s]+₽\s*$/u);
    await amount.first().waitFor({timeout:15000});
    const amounts = await amount.allTextContents();
    if (amounts.length !== 1) throw new Error('Карты не показали однозначную цену');
    const price = Number(amounts[0].replace(/[^0-9]/g,''));
    if (!Number.isInteger(price) || price < 1 || price > 100000) throw new Error('Некорректная цена из Карт');
    consecutiveLimits = 0;
    return {price, tariff:null, at:Date.now()/1000};
  } catch (error) {
    if (page) {
      const title = await page.title().catch(() => '');
      const path = (() => { try { return new URL(page.url()).pathname; } catch { return ''; } })();
      console.error('Maps quote missing', {title, path});
    }
    throw error;
  } finally {
    try {
      await page?.close();
    } catch (cleanupError) {
      console.warn('Maps page cleanup failed:', cleanupError.message);
    }
  }
}

async function refresh() {
  const started = Date.now();
  try {
    if (started < retryAt || interactiveQuote) return;
    refreshing = true;
    const sample = await quote(...origin, destination);
    await writeFile(snapshotPath + '.tmp', JSON.stringify(sample), {mode:0o600});
    await rename(snapshotPath + '.tmp', snapshotPath);
    latest = sample;
  } catch (error) {
    console.error('Maps sample failed:', error.message);
  } finally {
    refreshing = false;
    setTimeout(refresh, Math.max(0, started + interval - Date.now(), retryAt - Date.now()));
  }
}

createServer(async (request, response) => {
  function send(status, payload) {
    response.writeHead(status, {'Content-Type':'application/json', 'Cache-Control':'no-store'});
    response.end(JSON.stringify(payload));
  }
  const supplied = Buffer.from(request.headers.authorization ?? '');
  const expected = Buffer.from('Bearer ' + token);
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) return send(401, {});
  const url = new URL(request.url, 'http://localhost');
  if (request.method !== 'GET' || url.pathname !== '/quote') return send(404, {});
  const lat = Number(url.searchParams.get('lat')), lon = Number(url.searchParams.get('lon'));
  if (!(lat >= 56.5 && lat <= 57.15 && lon >= 60.1 && lon <= 61.1)) return send(400, {});
  if (Math.abs(lat - origin[0]) < 0.00001 && Math.abs(lon - origin[1]) < 0.00001) {
    return latest ? send(200, latest) : send(503, {error:'Ожидаем первый замер'});
  }
  if (Date.now() < retryAt) {
    response.setHeader('Retry-After', String(Math.ceil((retryAt - Date.now()) / 1000)));
    return send(503, {error:'Яндекс Карты временно ограничили запросы'});
  }
  if (interactiveQuote || refreshing) return send(429, {});
  interactiveQuote = true;
  try {
    send(200, await quote(lat, lon, Math.abs(lat-destination[0])+Math.abs(lon-destination[1]) < .005 ? origin : destination));
  } catch (error) {
    console.error('Interactive Maps sample failed:', error.message);
    send(502, {error:'Яндекс Карты не вернули цену'});
  } finally {
    interactiveQuote = false;
  }
}).listen(Number(process.env.PORT ?? 8090), process.env.HOST ?? '0.0.0.0');

void refresh();
