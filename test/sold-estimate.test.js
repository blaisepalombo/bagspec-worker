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
  getTitleComparisonQuery,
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
    ["Switch Lite", 0.74], ["Switch Lite", 0.76], ["PS4 Slim", 0.75], ["PS4 Slim", 0.77],
    ["Xbox One S", 0.7], ["Xbox One S", 0.72], ["Switch OLED", 0.78], ["Switch OLED", 0.8],
  ].map(([model, ratio]) => ({ category: "Game Consoles", model, ratio }));
  // Per-model medians 0.75, 0.76, 0.71, 0.79 -> median 0.755.
  assert.deepEqual(chooseSoldRate(computeSoldRates(rows), "game consoles"),
    { rate: 0.755, basis: "category", samples: 8 });
});

test("one model seen many times counts once", () => {
  const rows = [
    ...Array.from({ length: 10 }, () => ({ category: "Headphones", model: "XM5", ratio: 0.95 })),
    { category: "Headphones", model: "QC45", ratio: 0.7 },
    { category: "Headphones", model: "AirPods Max", ratio: 0.7 },
    { category: "Headphones", model: "Beats Studio", ratio: 0.7 },
  ];
  assert.equal(computeSoldRates(rows).categories.headphones.rate, 0.7);
});

test("a category without its own evidence is never valued above the default", () => {
  // Real case (Dec 10): 12 samples from laptops, consoles and headphones
  // pooled to 0.833 and raised every camera's resale by about 16%.
  const rows = [["A", 0.86], ["B", 0.84], ["C", 0.85], ["D", 0.83], ["E", 0.8]]
    .map(([model, ratio]) => ({ category: "Game Consoles", model, ratio }));
  assert.deepEqual(chooseSoldRate(computeSoldRates(rows), "Cameras"),
    { rate: DEFAULT_SOLD_RATE, basis: "default", samples: 0 });
  const strict = [["A", 0.66], ["B", 0.68], ["C", 0.67], ["D", 0.7], ["E", 0.69]]
    .map(([model, ratio]) => ({ category: "Business Laptops", model, ratio }));
  assert.deepEqual(chooseSoldRate(computeSoldRates(strict), "Cameras"),
    { rate: 0.68, basis: "all categories", samples: 5 });
});

test("measured rates stay within safe bounds", () => {
  const high = Array.from({ length: 8 }, (_, i) => ({ category: "Cameras", model: `m${i}`, ratio: 0.95 }));
  assert.equal(chooseSoldRate(computeSoldRates(high), "Cameras").rate, 0.8);
  const low = Array.from({ length: 8 }, (_, i) => ({ category: "Cameras", model: `m${i}`, ratio: 0.45 }));
  assert.equal(chooseSoldRate(computeSoldRates(low), "Cameras").rate, 0.45, "strong evidence of low sales is believed");
});

test("samples from wrong comparables or thin data are not recorded", () => {
  const base = { category: "Game Consoles", model: "PlayStation 5", comparableCount: 20, lowConfidence: false };
  // A $430 PS5 against a $180 lower quartile means the comps were wrong.
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 430, askingLowerQuartile: 180 }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 100, askingLowerQuartile: 300 }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 95, askingLowerQuartile: 110, comparableCount: 4 }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 95, askingLowerQuartile: 110, lowConfidence: true }), null);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 95, askingLowerQuartile: 110 }).ratio, 0.864);
  assert.equal(makeSoldRateSample({ ...base, soldPrice: 108, askingLowerQuartile: 110 }), null, "over 0.95");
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
  for (const [model, ratio] of [["B", 0.7], ["C", 0.72], ["D", 0.74], ["E", 0.76], ["F", 0.78], ["G", 0.62], ["H", 0.64]]) {
    await recordSoldRateSample(env, sample(model, ratio), day);
  }
  const rates = await loadSoldRates(env);
  // A's second sample replaced its first: 8 rows, one per model.
  assert.deepEqual(rates.categories.cameras, { rate: 0.73, samples: 8, models: 8 });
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

test("one generation spelled several ways is the same generation", () => {
  for (const title of ["Sony a7 Mark III body", "Sony A7M3 Full Frame", "Sony A7 III", "Sony A7III"]) {
    assert.equal(isOtherGeneration(title, "sony a7 iii"), false, title);
    assert.equal(isOtherGeneration(title, "sony a7 mark iii"), false, title);
  }
  assert.equal(isOtherGeneration("Canon G7 X Mark II", "canon g7x ii"), false);
  assert.equal(isOtherGeneration("Canon PowerShot G7 X Digital Camera Mark II", "Canon G7 X Mark II compact camera"), false);
  assert.equal(isOtherGeneration("Pentax K-3 III body", "Pentax K3 III"), false);
  assert.equal(isOtherGeneration("Sony A7 II body", "sony a7 iii"), true);
  assert.equal(isOtherGeneration("Sony RX100 III", "Sony RX100 M3"), false);
  assert.equal(isOtherGeneration("Sony RX100 compact", "Sony RX100 M3"), true);
  assert.equal(isOtherGeneration("Sony A7 III", "Sony A7 M3 body"), false);
  assert.equal(isOtherGeneration("Nikon Z 6II body", "Nikon Z6 II"), false);
  assert.equal(isOtherGeneration("Apple MacBook Air M2 13in", "MacBook Air M2"), false);
  assert.equal(isOtherGeneration("Grand Theft Auto IV Xbox 360", "Xbox 360 console"), false);
});

test("the title fallback drops seller noise and needs a model number", () => {
  assert.equal(getTitleComparisonQuery("AS IS - Sony WH-1000XM4 Headphones Broken Hinge"), "- Sony WH-1000XM4 Headphones Hinge");
  assert.equal(getTitleComparisonQuery("*FOR PARTS* Nikon Coolpix S3000 12MP"), "Nikon Coolpix S3000 12MP");
  assert.equal(getTitleComparisonQuery("Nikon digital camera for parts"), null);
  assert.equal(getTitleComparisonQuery("Lenovo Yoga laptop Win11 i7"), null);
  assert.equal(getTitleComparisonQuery("ASUS TUF Gaming laptop GTX1650 i5"), null);
  assert.equal(getTitleComparisonQuery("HP 2-in-1 laptop touchscreen"), null);
  assert.ok(getTitleComparisonQuery("Sony RX100 III camera"), "RX100 is a camera model, not an AMD GPU");
});

test("kit and box edge cases", () => {
  const body = "Nikon D3500 DSLR body only";
  assert.equal(hasExtrasListingLacks("Nikon D3500 18-55", body, "Cameras"), true);
  assert.equal(hasExtrasListingLacks("Asus Vivobook 15 X515 16-512", "Asus Vivobook 15 X515", "Laptops"), false);
  assert.equal(hasExtrasListingLacks("Nikon D3500 with 18-55mm VR Lens Kit", "Nikon D3500 body (no 18-55 lens)", "Cameras"), true, "body-only listing skips kit comps");
  assert.equal(hasExtrasListingLacks("Nikon D3500 with 18-55mm VR Lens Kit", "Nikon D3500 body, kit lens not included", "Cameras"), true);
  assert.equal(hasExtrasListingLacks("Nikon D3500 w/ 18-55 VR", body), true);
  assert.equal(hasExtrasListingLacks("HP Pavilion 15-1234 laptop", "HP Pavilion laptop"), false);
  assert.equal(hasExtrasListingLacks("Bose SoundLink Flex Speaker - cleaning kit", "Bose SoundLink Flex"), false);
  assert.equal(hasExtrasListingLacks("Switch Lite not in box", "Switch Lite drift"), false);
  assert.equal(hasExtrasListingLacks("Switch Lite in box", "Switch Lite, no box"), true);
});
