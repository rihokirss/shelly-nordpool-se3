import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { addDay, localQuarters, requiredDates, encodeDay, validCompact,
  fetchMarketDate, updateFeed } from "../scripts/update-se3-feed.mjs";
import { verifyPublicDay, verifyFeed } from "../scripts/verify-se3-feed.mjs";

const silent = () => {};
const now = new Date("2026-12-03T08:00:00+02:00");

function entries(key) {
  return localQuarters(key).map((start, index) => ({
    deliveryStart: new Date(start).toISOString(),
    deliveryEnd: new Date(start + 900000).toISOString(),
    entryPerArea: { SE3: index % 2 ? -index / 100 : index / 100 }
  }));
}

function compact(key) { return encodeDay(key, [entries(key)]); }

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "se3-feed-test-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return directory;
}

test("publisher prepares tomorrow from 14:00 local in both winter and summer", () => {
  assert.deepEqual(requiredDates(new Date("2026-12-03T11:59:59Z")), ["20261203"]);
  assert.deepEqual(requiredDates(new Date("2026-12-03T12:00:00Z")), ["20261203", "20261204"]);
  assert.deepEqual(requiredDates(new Date("2026-08-12T10:59:59Z")), ["20260812"]);
  assert.deepEqual(requiredDates(new Date("2026-08-12T11:00:00Z")), ["20260812", "20260813"]);
});

test("compact files preserve normal, spring and autumn absolute quarters", () => {
  for (const [key, count] of [["20261203", 96], ["20260329", 92], ["20261025", 100]]) {
    const body = compact(key);
    assert.equal(JSON.parse(body).n, count);
    assert.equal(JSON.parse(body).c.length, count * 8);
    assert.equal(validCompact(body, key), true);
    assert.equal(validCompact(body, addDay(key, 1)), false);
  }
  assert.throws(() => localQuarters("../../secret"), /Invalid target/);
  assert.throws(() => localQuarters("20260230"), /Invalid local date/);
});

test("publisher joins Stockholm market dates into an exact Aland local day", () => {
  const all = entries("20261203");
  const body = encodeDay("20261203", [all.slice(0, 4), all.slice(4)]);
  assert.equal(validCompact(body, "20261203"), true);
  assert.equal(new Date(localQuarters("20261203")[0]).toISOString(), "2026-12-02T22:00:00.000Z");
});

test("incomplete, duplicated, nonnumeric or missing SE3 slots are rejected", () => {
  const all = entries("20261203");
  assert.throws(() => encodeDay("20261203", [all.slice(1)]), /expected 96/);
  assert.throws(() => encodeDay("20261203", [[all[0], ...all.slice(0, -1)]]), /duplicate/);
  for (const price of [null, "10", NaN, Infinity, undefined]) {
    const broken = entries("20261203");
    broken[0].entryPerArea.SE3 = price;
    assert.throws(() => encodeDay("20261203", [broken]), /invalid/);
  }
  assert.equal(validCompact("not JSON", "20261203"), false);
  assert.equal(validCompact({ ...JSON.parse(compact("20261203")), c: "a".repeat(768) }, "20261203"), false);
});

test("complete existing today and tomorrow cause zero Nord Pool requests", async (t) => {
  const directory = await temporary(t);
  for (const key of ["20261203", "20261204"]) {
    await fs.writeFile(path.join(directory, `${key}.json`), compact(key));
  }
  const result = await updateFeed(directory, {
    now: new Date("2026-12-03T16:00:00+02:00"),
    marketLoader: () => { throw new Error("must not fetch existing days"); }, log: silent
  });
  assert.equal(result.changed, false);
});

test("missing today is rebuilt and a shared market date is fetched only once", async (t) => {
  const directory = await temporary(t);
  const calls = [];
  const result = await updateFeed(directory, {
    now, targets: ["20261203", "20261204"], log: silent,
    marketLoader: async (key) => {
      calls.push(key);
      return key === "20261202" ? [] : entries(key);
    }
  });
  assert.deepEqual(result.updated, ["20261203", "20261204"]);
  assert.deepEqual(calls, ["20261202", "20261203", "20261204"]);
  assert.equal(validCompact(await fs.readFile(path.join(directory, "20261203.json"), "utf8"), "20261203"), true);
});

test("an existing invalid today file is repaired instead of silently skipped", async (t) => {
  const directory = await temporary(t);
  await fs.writeFile(path.join(directory, "20261203.json"), '{"v":1}');
  const result = await updateFeed(directory, {
    now, log: silent, marketLoader: async (key) => key === "20261203" ? entries(key) : []
  });
  assert.deepEqual(result.updated, ["20261203"]);
});

test("tomorrow not published preserves today and pruning still runs", async (t) => {
  const directory = await temporary(t);
  const body = compact("20261203");
  await fs.writeFile(path.join(directory, "20261203.json"), body);
  await fs.writeFile(path.join(directory, "20261103.json"), compact("20261103"));
  await fs.writeFile(path.join(directory, "20261104.json"), compact("20261104"));
  const result = await updateFeed(directory, {
    now: new Date("2026-12-03T16:00:00+02:00"),
    marketLoader: async () => [], log: silent, warn: silent
  });
  assert.deepEqual(result.unavailable, ["20261204"]);
  assert.deepEqual(result.deleted, ["20261103.json"]);
  assert.equal(await fs.readFile(path.join(directory, "20261203.json"), "utf8"), body);
  assert.deepEqual((await fs.readdir(directory)).sort(), ["20261104.json", "20261203.json"]);
});

test("missing current-day prices make the generator fail", async (t) => {
  const directory = await temporary(t);
  await assert.rejects(updateFeed(directory, {
    now, marketLoader: async () => [], log: silent
  }), /expected 96/);
  assert.deepEqual(await fs.readdir(directory), []);
});

test("temporary HTTP and JSON failures retry, repeated failure is surfaced", async () => {
  let calls = 0;
  const waits = [];
  const result = await fetchMarketDate("20261203", {
    fetchImpl: async () => {
      calls++;
      if (calls === 1) return { ok: false, status: 503 };
      if (calls === 2) return { ok: true, json: async () => { throw new Error("invalid JSON"); } };
      return { ok: true, json: async () => ({ multiAreaEntries: entries("20261203") }) };
    },
    sleep: async (ms) => waits.push(ms)
  });
  assert.equal(result.length, 96);
  assert.equal(calls, 3);
  assert.deepEqual(waits, [2000, 4000]);
  let failures = 0;
  await assert.rejects(fetchMarketDate("20261203", {
    attempts: 2, sleep: async () => {},
    fetchImpl: async () => { failures++; throw new Error("offline"); }
  }), /offline/);
  assert.equal(failures, 2);
});

test("public verifier retries cached 404 and tests the unchanged deployed URL", async () => {
  let calls = 0;
  const body = compact("20261203");
  await verifyPublicDay("20261203", body, {
    sleep: async () => {}, log: silent,
    fetchImpl: async (url) => {
      assert.equal(url, "https://raw.githubusercontent.com/rihokirss/shelly-nordpool-se3/prices/se3/20261203.json");
      return ++calls === 1 ? { ok: false, status: 404 } : { ok: true, text: async () => body + "\n" };
    }
  });
  assert.equal(calls, 2);
  await assert.rejects(verifyPublicDay("20261203", body, {
    attempts: 1, fetchImpl: async () => ({ ok: true, text: async () => compact("20261204") })
  }), /invalid or does not match/);
});

test("a green job requires a public today and requires tomorrow from 20:00", async (t) => {
  const directory = await temporary(t);
  const body = compact("20261203");
  await fs.writeFile(path.join(directory, "20261203.json"), body);
  const opts = { attempts: 1, log: silent,
    fetchImpl: async () => ({ ok: true, text: async () => body }) };
  await verifyFeed(directory, { ...opts, now: new Date("2026-12-03T14:30:00+02:00") });
  await assert.rejects(verifyFeed(directory, {
    ...opts, now: new Date("2026-12-03T20:00:00+02:00")
  }), /20261204: required local price file missing/);
});
