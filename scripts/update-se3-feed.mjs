import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

const API = "https://dataportal-api.nordpoolgroup.com/api/DayAheadPrices";
const ZONE = "Europe/Helsinki";
const formatter = new Intl.DateTimeFormat("en-CA", {
  timeZone: ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", hourCycle: "h23"
});

function parts(date) {
  const result = {};
  for (const item of formatter.formatToParts(date)) {
    if (item.type !== "literal") result[item.type] = item.value;
  }
  return result;
}

export function dateKey(date) {
  const value = parts(date);
  return value.year + value.month + value.day;
}

function dateText(key) {
  return `${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)}`;
}

export function addDay(key, amount) {
  const midday = Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1,
    Number(key.slice(6, 8)), 12);
  return dateKey(new Date(midday + amount * 86400000));
}

// Enumerate absolute quarters to avoid depending on the runner's timezone or DST.
export function localQuarters(key) {
  if (!/^\d{8}$/.test(key)) throw new Error(`Invalid target date: ${key}`);
  const midnight = Date.UTC(Number(key.slice(0, 4)), Number(key.slice(4, 6)) - 1,
    Number(key.slice(6, 8)));
  const slots = [];
  for (let time = midnight - 4 * 3600000; time < midnight + 26 * 3600000; time += 900000) {
    if (dateKey(new Date(time)) === key) slots.push(time);
  }
  if (![92, 96, 100].includes(slots.length)) throw new Error(`Invalid local date: ${key}`);
  return slots;
}

export function requiredDates(now = new Date()) {
  const today = dateKey(now);
  // The publisher starts earlier than the Shelly's unchanged 20:00 fetch setting.
  return Number(parts(now).hour) >= 14 ? [today, addDay(today, 1)] : [today];
}

export function validCompact(body, key) {
  try {
    const data = typeof body === "string" ? JSON.parse(body) : body;
    return data?.v === 1 && data.d === key && data.n === localQuarters(key).length &&
      typeof data.c === "string" && data.c.length === data.n * 8 && /^[0-9]+$/.test(data.c);
  } catch {
    return false;
  }
}

function priceCode(price) {
  const value = Math.round(price * 1000) + 50000000;
  if (!Number.isFinite(price) || value < 0 || value > 99999999) {
    throw new Error(`Price outside supported range: ${price}`);
  }
  return String(value).padStart(8, "0");
}

export function encodeDay(key, responses) {
  const expected = localQuarters(key);
  const slots = responses.flat().map((entry) => ({
    start: new Date(entry.deliveryStart).getTime(),
    end: new Date(entry.deliveryEnd).getTime(),
    price: entry.entryPerArea?.SE3
  })).filter((entry) => Number.isFinite(entry.start) && dateKey(new Date(entry.start)) === key);
  slots.sort((left, right) => left.start - right.start);

  if (slots.length !== expected.length) {
    throw new Error(`${key}: expected ${expected.length} slots, got ${slots.length}`);
  }
  for (let index = 0; index < slots.length; index++) {
    const slot = slots[index];
    if (slot.start !== expected[index] || slot.end - slot.start !== 900000 ||
        !Number.isFinite(slot.price)) throw new Error(`${key}: invalid or duplicate slot ${index}`);
  }
  return JSON.stringify({ v: 1, d: key, n: slots.length,
    c: slots.map((slot) => priceCode(slot.price)).join("") });
}

export async function fetchMarketDate(key, {
  fetchImpl = fetch, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), attempts = 4
} = {}) {
  const url = `${API}?currency=EUR&market=DayAhead&deliveryArea=SE3&date=${dateText(key)}`;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      const response = await fetchImpl(url, {
        headers: { "User-Agent": "shelly-nordpool-se3-feed/2" },
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error(`Nord Pool ${response.status} for ${key}`);
      const data = await response.json();
      if (!Array.isArray(data.multiAreaEntries)) throw new Error(`No entries for ${key}`);
      return data.multiAreaEntries;
    } catch (error) {
      if (attempt === attempts) throw error;
      console.warn(`Nord Pool ${key}: attempt ${attempt} failed (${error.message}); retrying`);
      await sleep(2000 * attempt);
    }
  }
}

export async function updateFeed(output, {
  now = new Date(), targets = requiredDates(now), retentionDays = 30,
  marketLoader = fetchMarketDate, log = console.log, warn = console.warn
} = {}) {
  const today = dateKey(now);
  const updated = [];
  const unavailable = [];
  const deleted = [];
  const responses = new Map();
  if (!Number.isInteger(retentionDays) || retentionDays < 1) throw new Error("Invalid retention days");
  await fs.mkdir(output, { recursive: true });

  function load(key) {
    if (!responses.has(key)) responses.set(key, marketLoader(key));
    return responses.get(key);
  }

  for (const target of targets) {
    localQuarters(target); // Also rejects invalid or unsafe filenames.
    const filename = path.join(output, `${target}.json`);
    let existing;
    try { existing = await fs.readFile(filename, "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (validCompact(existing, target)) {
      log(`${target}: complete file already exists; Nord Pool will not be queried`);
      continue;
    }
    try {
      const body = encodeDay(target, await Promise.all([load(addDay(target, -1)), load(target)]));
      await fs.writeFile(filename, body + "\n", "utf8");
      updated.push(target);
      log(`${target}: ${JSON.parse(body).n} slots, ${Buffer.byteLength(body)} bytes`);
    } catch (error) {
      if (target === today) throw error;
      unavailable.push(target);
      warn(`${target}: not published yet (${error.message}); retained existing files`);
    }
  }

  const cutoff = addDay(today, -(retentionDays - 1));
  for (const filename of await fs.readdir(output)) {
    if (/^\d{8}\.json$/.test(filename) && filename.slice(0, 8) < cutoff) {
      await fs.unlink(path.join(output, filename));
      deleted.push(filename);
      log(`Removed expired price file ${filename}`);
    }
  }
  return { changed: updated.length > 0 || deleted.length > 0, updated, unavailable, deleted };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const targets = process.argv.slice(3);
  const result = await updateFeed(process.argv[2] || "feed/se3", {
    ...(targets.length ? { targets } : {}),
    retentionDays: Number(process.env.RETENTION_DAYS || 30)
  });
  if (process.env.GITHUB_OUTPUT) {
    await fs.appendFile(process.env.GITHUB_OUTPUT, `changed=${result.changed}\n`);
  }
  if (process.env.GITHUB_STEP_SUMMARY) {
    await fs.appendFile(process.env.GITHUB_STEP_SUMMARY,
      `## SE3 feed\nUpdated: ${result.updated.join(", ") || "none"}\n\n` +
      `Not available yet: ${result.unavailable.join(", ") || "none"}\n\n` +
      `Expired files removed: ${result.deleted.length}\n`);
  }
}
