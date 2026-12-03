import fs from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { dateKey, requiredDates, validCompact } from "./update-se3-feed.mjs";

const BASE = "https://raw.githubusercontent.com/rihokirss/shelly-nordpool-se3/prices/se3/";

export async function verifyPublicDay(key, expected, {
  fetchImpl = fetch, attempts = 8,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)), log = console.log
} = {}) {
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      // Do not add a cache-buster: verify the exact URL deployed Shellys request.
      const response = await fetchImpl(`${BASE}${key}.json`, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) throw new Error(`Public feed HTTP ${response.status}`);
      const body = await response.text();
      if (!validCompact(body, key) || body.trim() !== expected.trim()) {
        throw new Error("Public feed is invalid or does not match the published snapshot");
      }
      log(`${key}: public URL verified (${Buffer.byteLength(body)} bytes)`);
      return;
    } catch (error) {
      if (attempt === attempts) throw new Error(`${key}: ${error.message}`);
      log(`${key}: public URL not ready (${error.message}); retry ${attempt}/${attempts}`);
      // Raw GitHub/CDN can temporarily cache a previous 404 after publication.
      await sleep(45000);
    }
  }
}

export async function verifyFeed(directory, { now = new Date(), ...options } = {}) {
  const today = dateKey(now);
  for (const key of requiredDates(now)) {
    let expected;
    try { expected = await fs.readFile(path.join(directory, `${key}.json`), "utf8"); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
    if (!validCompact(expected, key)) {
      const localHour = Number(new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/Helsinki", hour: "2-digit", hourCycle: "h23"
      }).format(now));
      if (key === today || localHour >= 20) throw new Error(`${key}: required local price file missing`);
      continue; // Tomorrow may legitimately be unpublished during the afternoon.
    }
    await verifyPublicDay(key, expected, options);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await verifyFeed(process.argv[2] || "feed/se3");
}
