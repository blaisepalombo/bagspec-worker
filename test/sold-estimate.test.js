import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  DEFAULT_SOLD_RATE,
  backfillSoldRateSamples,
  chooseSoldRate,
  computeSoldRates,
  ensureSoldRateTable,
  isCalibrationReference,
  loadSoldRates,
  makeSoldRateSample,
  recordSoldRateSample,
  resetSoldRateCache,
} from "../src/sold-rate.js";
import {
  getComparisonQueryMismatch,
  getGenerations,
  hasExtrasListingLacks,
  isOtherGeneration,
  selectComparables,
} from "../src/index.js";

function fakeD1(db) {
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => {
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return { prepare: (sql) => statement(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
}

function ebayItem(title, price) {
  return {
    itemId: `v1|${title}|0`,
    title,
    condition: "Used",
    buyingOptions: ["FIXED_PRICE"],
    price: { value: String(price) },
    shippingOptions: [{ shippingCost: { value: "0.00" } }],
  };
}

// ---- Sold rate ----

test("with no samples, the old 72% rate is used", () => {
  assert.deepEqual(chooseSoldRate(computeSoldRates([]), "Game Consoles"),
    { rate: DEFAULT_SOLD_RATE, basis: "default", samples: 0 });
});

test("a category with enough samples from enough models uses its own median", () => {
  const rows = [
    { category: "Game Consoles", model: "Switch Lite", ratio: 0.82 },
    { category: "Game Consoles", model: "Switch Lite", ratio: 0.86 },
    { category: "Game Consoles", model: "PS4 Slim", ratio: 0.85 },
    { category: "Game Consoles", model: "Xbox One S", ratio: 0.8 },
    { category: "Game Consoles", model: "PS4 Slim", ratio: 0.84 },
  ];
  assert.deepEqual(chooseSoldRate(computeSoldRates(rows), "game consoles"),
    { rate: 0.84, basis: "category", samples: 5 });
});

test("a thin category falls back to the all-category median", () => {
  const rows = [
    ...[0.85, 0.86, 0.84, 0.85, 0.83].map((ratio, i) => ({ category: "Business Laptops", model: `T${i}`, ratio })),
    { category: "Headphones", model: "XM5", ratio: 0.98 },
    { category: "Headphones", model: "XM5", ratio: 0.97 },
    { category: "Headphones", model: "QC45", ratio: 0.9 },
  ];
  const choice = chooseSoldRate(computeSoldRates(rows), "Headphones");
  assert.equal(choice.basis, "all categories");
  assert.equal(choice.rate, 0.855);
});

test("measured rates stay within safe bounds", () => {
  const high = Array.from({ length: 8 }, (_, i) => ({ category: "Cameras", model: `m${i}`, ratio: 1.0 }));
  assert.equal(chooseSoldRate(computeSoldRates(high), "Cameras").rate, 0.9);
  const low = Array.from({ length: 8 }, (_, i) => ({ category: "Cameras", model: `m${i}`, ratio: 0.45 }));
  assert.equal(chooseSoldRate(computeSoldRates(low), "Cameras").rate, 0.65);
});

test("samples from wrong comparables or thin data are not recorded", () => {
  const base = { category: "Game Consoles", model: "PlayStation 5", comparableCount: 20, lowConfidence: false };
  // A $430 PS5 against a $180 lower quartile means the comps were wrong.
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 430, askingLowerQuartile: 180 }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 100, askingLowerQuartile: 300 }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 95, askingLowerQuartile: 110, comparableCount: 4 }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 95, askingLowerQuartile: 110, lowConfidence: true }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 95, askingLowerQuartile: 110 }).ratio, 0.864);
});

test("only hand-checked sold prices calibrate the rate", () => {
  assert.equal(isCalibrationReference({ resale: 95, source: "eBay sold listings (used, working)" }), true);
  assert.equal(isCalibrationReference({ typicalSoldPrice: 130, source: "BagSpec sold-price table" }), true);
  assert.equal(isCalibrationReference({ resale: 95, source: "eBay sold quantities on comparable listings" }), false);
  assert.equal(isCalibrationReference(null), false);
});

function soldRateDb() {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
  db.exec("CREATE TABLE system_events (event_key TEXT PRIMARY KEY, created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
  return { db, env: { DB: fakeD1(db) } };
}

test("one sample per model per day, and the cache refreshes on a new sample", async () => {
  const { env } = soldRateDb();
  await ensureSoldRateTable(env);
  resetSoldRateCache();
  const day = new Date().toISOString().slice(0, 10);
  const sample = (model, ratio) => ({ category: "Cameras", model, soldPrice: ratio * 100, askingLowerQuartile: 100, ratio });
  await recordSoldRateSample(env, sample("A", 0.8), day);
  await recordSoldRateSample(env, sample("A", 0.9), day);
  for (const [model, ratio] of [["B", 0.82], ["C", 0.84], ["D", 0.86], ["E", 0.88]]) {
    await recordSoldRateSample(env, sample(model, ratio), day);
  }
  const rates = await loadSoldRates(env);
  assert.deepEqual(rates.categories.cameras, { rate: 0.86, samples: 5 });
});

test("the backfill seeds samples once from past analyses", async () => {
  const { db, env } = soldRateDb();
  await ensureSoldRateTable(env);
  const reasoning = (ref, prices, count = 8) => JSON.stringify({
    modelSoldReference: ref, comparableCount: count, comparableLowConfidence: false, comparablePrices: prices,
  });
  const insert = db.prepare(`INSERT INTO listings (ebay_item_id, title, item_url, category, analysis_status, first_seen_at, reasoning)
    VALUES (?, ?, 'u', ?, 'complete', datetime('now', '-2 days'), ?)`);
  insert.run("1", "Switch Lite", "Game Consoles", reasoning(
    { model: "Nintendo Switch Lite", typicalSoldPrice: 95, source: "eBay sold listings (used, working)" },
    [99, 110, 112, 115, 120, 125, 130, 140]));
  insert.run("2", "PS5", "Game Consoles", reasoning(
    { model: "PlayStation 5", typicalSoldPrice: 430, source: "eBay sold listings (used, working)" },
    [150, 180, 190, 200, 210, 220, 230, 240]));
  insert.run("3", "Thing", "Cameras", reasoning(
    { model: "q", typicalSoldPrice: 90, source: "eBay sold quantities on comparable listings" },
    [100, 110, 112, 115, 120, 125, 130, 140]));
  assert.equal(await backfillSoldRateSamples(env), 1, "only the clean Switch Lite sample");
  const rows = db.prepare("SELECT model, ratio FROM sold_rate_samples").all();
  assert.deepEqual(rows.map((r) => ({ ...r })), [{ model: "Nintendo Switch Lite", ratio: 0.864 }]);
  assert.equal(await backfillSoldRateSamples(env), 0, "runs once");
});

// ---- Comparables (#66) ----

test("an AI query about another brand or model is caught", () => {
  // Real case: a $12 Coolpix S3000 was priced from Canon G12s at $561.
  assert.match(getComparisonQueryMismatch(
    "Mint Nikon COOLPIX S3000 Digital Camera 12.0MP 4x Light Green Untested",
    "Canon PowerShot G12 compact camera"), /canon/);
  assert.match(getComparisonQueryMismatch(
    "Canon PowerShot G9 Digital Camera 12.1MP 6x Zoom Untested",
    "Canon PowerShot G12 compact camera"), /g12/);
  for (const [title, query] of [
    ["Sony Alpha A6300 Camera Body 4K Video Black FOR PARTS", "Sony Alpha A6300 mirrorless camera body"],
    ["2017 Macbook Air Model A1534 For Parts/Repair", "Apple MacBook Air 13 2017 A1534 working"],
    ["Broken Olympus E-M1 16.3MP Micro Four Thirds", "Olympus OM-D E-M1 mirrorless camera body"],
    ["Microsoft Xbox Series S 1883 All-Digital 512GB Console Only", "Xbox Series S 512GB All-Digital Console"],
    ["Lenovo ThinkPad T480 i5 8GB no power", "ThinkPad T480 laptop"],
    ["Panasonic Lumix Point And Shoot Camera", "Panasonic Lumix point and shoot camera"],
  ]) {
    assert.equal(getComparisonQueryMismatch(title, query), null, title);
  }
});

test("Roman-numeral generations are different models", () => {
  assert.deepEqual([...getGenerations("Ricoh GR IIIx Digital Camera")], [["gr", "iii"]]);
  assert.equal(getGenerations("Hawaii trip camera Mark II").size, 0);
  assert.equal(isOtherGeneration("Ricoh GR III Digital Camera 24MP", "Ricoh GR Digital compact camera"), true);
  assert.equal(isOtherGeneration("Ricoh GR Digital III 10MP", "Ricoh GR Digital compact camera"), true);
  assert.equal(isOtherGeneration("Ricoh GR Digital 8.1MP compact", "Ricoh GR Digital compact camera"), false);
  assert.equal(isOtherGeneration("Sony A7 III body", "Sony A7 II body"), true);
  assert.equal(isOtherGeneration("Sony Alpha A7 II Mirrorless", "Sony A7 II body"), false);
  assert.equal(isOtherGeneration("Sony A7III Full Frame", "Sony A7 III body"), false);
  assert.equal(isOtherGeneration("Sony RX100VII compact", "Sony Cyber-shot RX100 camera"), true);
});

test("comparables with extras the listing lacks are skipped", () => {
  const body = "Nikon D610 24.3MP DSLR Body For Parts";
  assert.equal(hasExtrasListingLacks("Nikon D610 with 24-85mm Lens", body), true);
  assert.equal(hasExtrasListingLacks("Nikon D610 Kit w/ Bag", body), true);
  assert.equal(hasExtrasListingLacks("Nikon D610 Body Only 24.3MP", body), false);
  assert.equal(hasExtrasListingLacks("Nikon D610 with 24-85mm Lens", "Nikon D610 + 24-85mm lens broken"), false);
  assert.equal(hasExtrasListingLacks("PS4 Slim 1TB Bundle 2 controllers + 5 games", "PS4 Slim 1TB no power"), true);
  assert.equal(hasExtrasListingLacks("PS4 Slim 1TB with controller", "PS4 Slim 1TB no power"), false);
  assert.equal(hasExtrasListingLacks("Switch Lite complete in box", "Switch Lite drift"), true);
});

test("selectComparables prices a plain body from plain bodies", () => {
  const items = [
    ebayItem("Nikon D610 24.3MP DSLR Body", 420),
    ebayItem("Nikon D610 DSLR Camera Body Only", 440),
    ebayItem("Nikon D610 Digital Camera Body Black", 450),
    ebayItem("Nikon D610 with 24-85mm VR Lens Kit", 650),
    ebayItem("Nikon D610 Bundle w/ Lens, Bag, Box", 700),
    ebayItem("Nikon D610 Body in Original Box", 520),
  ];
  const result = selectComparables(items, {
    originalWords: "Nikon D610 DSLR body".split(" "),
    category: "Cameras",
    listingTitle: "*For Parts/Repairs* Nikon D610 24.3 MP Digital Camera - Black",
  });
  assert.deepEqual(result.prices, [420, 440, 450]);
  assert.equal(result.lowerQuartile, 420);
});
