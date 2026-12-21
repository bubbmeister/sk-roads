
import { chromium } from 'playwright';
import {
  readFileSync,
  writeFileSync,
  mkdirSync,
  existsSync,
} from 'node:fs';
import { dirname } from 'node:path';

const PAGE_URL = 'https://hotline.gov.sk.ca/roadconditions';
const OUT_FILE = 'docs/sk-roads.json';
const SEGMENTS_FILE = 'docs/segments.json';
const CAMERAS_FILE = 'docs/sk-cameras.json';
const CAMERAS_RAW_FILE = 'docs/sk-cameras-raw.json';

const USER_AGENT = 'RoadCon/1.0 (personal project)';
const LABELS = [
  'Area',
  'Roadway',
  'Location',
  'Primary Condition',
  'Secondary Conditions',
  'Visibility',
  'Last Updated',
];

const FIELDS = [
  'area',
  'roadway',
  'location',
  'primaryCondition',
  'secondaryConditions',
  'visibility',
  'lastUpdated',
];

// Accepts one proxy per line or comma-separated.
// Supports host:port, http://host:port, and authenticated proxy URLs.
function getProxies() {
  const raw = process.env.PROXY_LIST || '';

  return [...new Set(
    raw.split(/[\n,]+/)
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => {
        const url = new URL(
          value.includes('://') ? value : `http://${value}`
        );

        if (!url.hostname || !url.port) {
          throw new Error('Invalid proxy entry. Each proxy needs a host and port.');
        }

        return {
          server: `${url.protocol}//${url.hostname}:${url.port}`,
          username: url.username
            ? decodeURIComponent(url.username)
            : undefined,
          password: url.password
            ? decodeURIComponent(url.password)
            : undefined,
        };
      })
  )];
}

// Randomize order so different proxies are tried on different runs.
function shuffled(items) {
  const result = [...items];

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

async function scrapeWithProxy(proxy) {
  const browser = await chromium.launch({
    ...(proxy ? { proxy } : {}),
  });

  try {
    const context = await browser.newContext({
      userAgent: USER_AGENT,
      viewport: { width: 1920, height: 1080 },
    });

    const page = await context.newPage();

    const response = await page.goto(PAGE_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 45_000,
    });

    if (!response || response.status() >= 400) {
      const status = response?.status() ?? 'no response';
      throw new Error(
        `HTTP ${status}. Stopping without trying another proxy.`
      );
    }

    const title = (await page.title()).toLowerCase();

    if (/just a moment|captcha|access denied|attention required|blocked/.test(title)) {
      throw new Error(
        `Challenge or access restriction detected ("${title}"). Stopping.`
      );
    }

    await page.waitForSelector('table tbody tr td', {
      state: 'attached',
      timeout: 30_000,
    });

    const lengthSelect = await page.$(
      'select[name$="_length"], .dt-length select, .dataTables_length select'
    );

    if (lengthSelect) {
      const values = await lengthSelect.$$eval(
        'option',
        (opts) => opts.map((o) => o.value)
      );

      const best = values.includes('-1')
        ? '-1'
        : [...values].sort((a, b) => Number(b) - Number(a))[0];

      await lengthSelect
        .selectOption(best, { timeout: 5_000 })
        .catch(() => console.log('Page-length control unavailable.'));

      await page.waitForTimeout(500);
    }

    const rawRows = [];
    let lastFingerprint = '';

    for (let i = 0; i < 200; i++) {
      const pageRows = await page.$$eval(
        'table tbody tr',
        (trs) => trs.map((tr) =>
          [...tr.querySelectorAll('td')].map((td) =>
            td.textContent.trim().replace(/\s+/g, ' ')
          )
        )
      );

      const fingerprint = JSON.stringify(pageRows[0] ?? []);

      if (fingerprint === lastFingerprint) break;

      lastFingerprint = fingerprint;
      rawRows.push(...pageRows);

      const next = page.locator([
        '.paginate_button.next:not(.disabled):visible',
        'button.dt-paging-button.next:not(.disabled):not([disabled]):visible',
        'li.next:not(.disabled) > a:visible',
        '[aria-label="Next"]:not(.disabled):not([disabled]):visible',
        '[aria-label="Next page"]:not(.disabled):not([disabled]):visible',
      ].join(', ')).first();

      if ((await next.count()) === 0) break;

      try {
        await next.click({ timeout: 5_000 });
      } catch {
        break;
      }

      await page.waitForFunction(
        (prev) => {
          const tr = document.querySelector('table tbody tr');
          if (!tr) return false;

          const cells = [...tr.querySelectorAll('td')].map((td) =>
            td.textContent.trim().replace(/\s+/g, ' ')
          );

          return JSON.stringify(cells) !== prev;
        },
        fingerprint,
        { timeout: 15_000 }
      ).catch(() => {});

      await page.waitForTimeout(300);
    }

    const tableInfo = await page
      .$eval('.dataTables_info, .dt-info', (el) => el.textContent.trim())
      .catch(() => 'not found');

    console.log(`Table info: ${tableInfo}`);
    console.log(`Collected ${rawRows.length} raw table rows.`);

    const expected = Number(
      (/of\s+([\d,]+)\s+entries/i.exec(tableInfo) ?? [])[1]
        ?.replace(/,/g, '')
    );

    if (expected && rawRows.length < expected) {
      throw new Error(
        `Only collected ${rawRows.length} of ${expected} rows. Keeping previous file.`
      );
    }

    const seen = new Set();
    const items = [];

    for (const allCells of rawRows) {
      if (allCells.length < FIELDS.length) continue;

      const cells = allCells
        .slice(-FIELDS.length)
        .map((value, idx) =>
          value.startsWith(LABELS[idx])
            ? value.slice(LABELS[idx].length).trim()
            : value
        );

      if (cells.every((value) => value === '')) continue;

      const key = cells.join('|');
      if (seen.has(key)) continue;

      seen.add(key);
      items.push(
        Object.fromEntries(FIELDS.map((field, idx) => [field, cells[idx]]))
      );
    }

    if (items.length === 0) {
      throw new Error('Parsed zero rows. Keeping previous file.');
    }

    return items;
  } finally {
    await browser.close();
  }
}

// Try another proxy only for connection-level failures.
// HTTP errors and website access restrictions stop immediately.
async function scrape() {
  const proxies = shuffled(getProxies());

  if (proxies.length === 0) {
    console.log('No proxy list configured. Using direct connection.');
    return scrapeWithProxy(null);
  }

  console.log(`Testing ${proxies.length} configured proxy endpoint(s).`);

  let lastError;

  for (let i = 0; i < proxies.length; i++) {
    try {
      console.log(`Trying proxy ${i + 1} of ${proxies.length}.`);
      return await scrapeWithProxy(proxies[i]);
    } catch (err) {
      lastError = err;

      const message = String(err.message || err);

      if (/HTTP \d+|Challenge or access restriction/.test(message)) {
        throw err;
      }

      console.log(`Proxy ${i + 1} failed to connect.`);
    }
  }

  throw new Error(
    `All configured proxies failed. Last error: ${lastError?.message}`
  );
}

function attachPolylines(items) {
  let segments = {};

  try {
    segments = JSON.parse(
      readFileSync(SEGMENTS_FILE, 'utf8')
    ).segments ?? {};
  } catch {}

  return items.map((item) => {
    const seg = segments[`${item.roadway}|${item.location}`];

    return {
      ...item,
      encodedPolyline: seg?.encodedPolyline ?? null,
      polylineStatus: seg?.status ?? 'missing',
      ...(seg?.extraPolylines
        ? { extraPolylines: seg.extraPolylines }
        : {}),
      ...(seg?.wtaId ? { wtaId: seg.wtaId } : {}),
    };
  });
}

function readCameras() {
  try {
    if (existsSync(CAMERAS_FILE)) {
      const parsed = JSON.parse(readFileSync(CAMERAS_FILE, 'utf8'));
      if (Array.isArray(parsed.cameras) && parsed.cameras.length) {
        return parsed.cameras.map(({ id, lat, lng, road, loc, v }) => ({
          id, lat, lng, road, loc, v,
        }));
      }
    }
  } catch { /* fall through to raw file */ }
  try {
    if (!existsSync(CAMERAS_RAW_FILE)) return [];
    const raw = JSON.parse(readFileSync(CAMERAS_RAW_FILE, 'utf8'));
    const rows = raw?.page?.rows ?? [];
    return rows.map((row) => {
      const id = String(row?.attrs?.['data-id'] ?? '').trim();
      const fsAttr = (row?.dataAttrs ?? []).find((d) => d && ('data-fs-title' in d || 'data-fs-desc' in d)) ?? {};
      const road = String(fsAttr['data-fs-title'] ?? '').trim();
      const loc = String(fsAttr['data-fs-desc'] ?? '').trim();
      const v = String(row?.images?.[0]?.src ?? '').trim();
      return { id, lat: null, lng: null, road, loc, v };
    }).filter((c) => c.id || c.road);
  } catch {
    return [];
  }
}

function readPreviousPayload() {
  if (!existsSync(OUT_FILE)) return null;

  try {
    return JSON.parse(readFileSync(OUT_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function buildAppPayload(items, generated) {
  const conditions = [];
  const unmapped = [];

  for (const item of items) {
    if (!item.encodedPolyline) {
      unmapped.push({ area: item.area || '', roadway: item.roadway, location: item.location });
      continue;
    }

    const entry = {
      source: 'sk',
      id: String(item.wtaId ?? ''),
      roadway: item.roadway,
      location: item.location,
      condition: item.primaryCondition,
      polyline: [
        item.encodedPolyline,
        ...(item.extraPolylines ?? []),
      ],
    };

    if (item.secondaryConditions) {
      entry.secondary = item.secondaryConditions;
    }

    if (item.visibility) entry.visibility = item.visibility;
    if (item.lastUpdated) entry.updatedText = item.lastUpdated;

    conditions.push(entry);
  }

  return {
    ok: true,
    source: 'sk',
    credit: 'Saskatchewan Highway Hotline',
    sourceUrl: PAGE_URL,
    generated,
    counts: {
      conditions: conditions.length,
      events: 0,
      amber: 0,
      red: 0,
    },
    conditions,
    unmapped,
    events: [],
    cameras: readCameras(),
  };
}

async function main() {
  try {
    const items = attachPolylines(await scrape());
    const payload = buildAppPayload(items, '');
    const previous = readPreviousPayload();

    if (
      previous &&
      JSON.stringify(previous.conditions) === JSON.stringify(payload.conditions) &&
      JSON.stringify(previous.cameras ?? []) === JSON.stringify(payload.cameras)
    ) {
      console.log(
        `No change (${payload.conditions.length} map rows). ${OUT_FILE} left as is.`
      );
    } else {
      payload.generated = new Date().toISOString();

      mkdirSync(dirname(OUT_FILE), { recursive: true });
      writeFileSync(OUT_FILE, JSON.stringify(payload));

      console.log(
        `Wrote ${payload.conditions.length} map rows and ${payload.cameras.length} cameras to ${OUT_FILE}.`
      );

      const undrawn = items.length - payload.conditions.length;

      if (undrawn > 0) {
        console.log(`${undrawn} rows have no road line and are not drawn.`);
      }
    }
  } catch (err) {
    console.error(`Scrape failed: ${err.message}`);
    process.exitCode = 1;
  }
}

main();
