// Self-adjusting sold-price estimate.
//
// eBay does not give BagSpec sold prices, so a model without a sold-price
// reference is valued from what working ones ask: the cheaper quarter of
// asking prices (the lower quartile) times a "sold rate". The rate used to
// be a fixed 72% for every category. Now, each time BagSpec analyzes a
// model that does have a real sold price, it records sold / asking for that
// category, and unreferenced models use the recent median.
//
// Measured on Dec 10, 2026: clean matches came out near 85% (Switch Lite
// 0.82-0.86, PS4 Slim 0.85, Sony XM5 0.98, T480 0.85, EliteBook 840 0.70).

export const DEFAULT_SOLD_RATE = 0.72;
// Never trust a measured rate outside these bounds: below, the comparables
// were the wrong (nicer) items; above, asking prices would be taken at face
// value.
// Low is the safe direction: a category whose own evidence says items sell
// at half of asking is valued that way (matches the sample filter below).
export const SOLD_RATE_MIN = 0.4;
// A guess must stay below a hand-checked sold price, which is valued at up
// to 0.9 of the lower quartile; 0.8 keeps a penalty for being an estimate.
export const SOLD_RATE_MAX = 0.8;
// A sample outside this range means the comparables were the wrong items
// (a $180 "PS5" lower quartile against a $430 sold price), not a real ratio.
const SAMPLE_MIN_RATIO = 0.4;
const SAMPLE_MAX_RATIO = 0.95;
const CATEGORY_MIN_SAMPLES = 8;
const CATEGORY_MIN_MODELS = 4;
const OVERALL_MIN_MODELS = 5;
export const SOLD_RATE_SAMPLE_DAYS = 60;
const CACHE_MS = 60 * 60 * 1000;
const BACKFILL_EVENT = "sold-rate-backfill-v1";

// Hand-checked sold-price tables only. Sold-quantity evidence is itself
// derived from asking prices, so it cannot calibrate them.
export function isCalibrationReference(reference) {
  return Boolean(reference) &&
    !/sold quantities/i.test(String(reference.source || "")) &&
    Number(reference.resale ?? reference.typicalSoldPrice) > 0;
}

export function lowerQuartileOf(prices) {
  const sorted = (prices || []).map(Number).filter((p) => p > 0).sort((a, b) => a - b);
  if (!sorted.length) return 0;
  return sorted[Math.floor((sorted.length - 1) * 0.25)];
}

// One sample, or null when it can't be trusted.
export function makeSoldRateSample({ category, model, soldPrice, askingLowerQuartile, comparableCount, lowConfidence }) {
  const sold = Number(soldPrice);
  const ask = Number(askingLowerQuartile);
  if (!category || !model || !(sold > 0) || !(ask > 0)) return null;
  if (lowConfidence || Number(comparableCount) < 5) return null;
  const ratio = Math.round((sold / ask) * 1000) / 1000;
  if (ratio < SAMPLE_MIN_RATIO || ratio > SAMPLE_MAX_RATIO) return null;
  return { category, model, soldPrice: sold, askingLowerQuartile: ask, ratio };
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (!sorted.length) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clampRate(value) {
  return Math.round(Math.min(SOLD_RATE_MAX, Math.max(SOLD_RATE_MIN, value)) * 1000) / 1000;
}

// rows: [{ category, model, ratio }] -> rates per category and overall.
// Each model's own median counts once, so a model seen every day can't
// outvote the rest, and one noisy day can't swing a model.
export function computeSoldRates(rows) {
  const byCategory = {};
  for (const row of rows || []) {
    const ratio = Number(row.ratio);
    if (!(ratio > 0)) continue;
    const key = String(row.category || "").toLowerCase();
    const model = String(row.model || "").toLowerCase();
    const group = (byCategory[key] ||= { samples: 0, models: new Map() });
    group.samples += 1;
    if (!group.models.has(model)) group.models.set(model, []);
    group.models.get(model).push(ratio);
  }
  const categories = {};
  const allModelRates = [];
  for (const [key, group] of Object.entries(byCategory)) {
    const modelRates = [...group.models.values()].map(median);
    allModelRates.push(...modelRates);
    if (group.samples >= CATEGORY_MIN_SAMPLES && modelRates.length >= CATEGORY_MIN_MODELS) {
      categories[key] = { rate: clampRate(median(modelRates)), samples: group.samples, models: modelRates.length };
    }
  }
  const overall = allModelRates.length >= OVERALL_MIN_MODELS
    ? { rate: clampRate(median(allModelRates)), models: allModelRates.length }
    : null;
  return { categories, overall };
}

// The rate to use for one listing, and why. A category with no evidence of
// its own can only be made stricter by other categories, never looser:
// the models with sold prices are the popular, easy-to-price ones, and a
// long-tail camera sells further below its asking prices.
export function chooseSoldRate(rates, category) {
  const key = String(category || "").toLowerCase();
  const own = rates?.categories?.[key];
  if (own) return { rate: own.rate, basis: "category", samples: own.samples };
  if (rates?.overall && rates.overall.rate < DEFAULT_SOLD_RATE) {
    return { rate: rates.overall.rate, basis: "all categories", samples: rates.overall.models };
  }
  return { rate: DEFAULT_SOLD_RATE, basis: "default", samples: 0 };
}

export async function ensureSoldRateTable(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS sold_rate_samples (
      category TEXT NOT NULL,
      model TEXT NOT NULL,
      sample_day TEXT NOT NULL,
      sold_price REAL NOT NULL,
      asking_lq REAL NOT NULL,
      ratio REAL NOT NULL,
      PRIMARY KEY (category, model, sample_day)
    )
  `).run();
}

// One sample per model per day, so a model seen 30 times a day can't
// outvote the rest.
export async function recordSoldRateSample(env, sample, day = new Date().toISOString().slice(0, 10)) {
  if (!sample) return;
  await env.DB.prepare(
    `INSERT OR REPLACE INTO sold_rate_samples
       (category, model, sample_day, sold_price, asking_lq, ratio)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).bind(sample.category, sample.model, day, sample.soldPrice, sample.askingLowerQuartile, sample.ratio).run();
  cachedRates = null;
}

let cachedRates = null;

export function resetSoldRateCache() {
  cachedRates = null;
}

export async function loadSoldRates(env, now = Date.now()) {
  if (cachedRates && cachedRates.expiresAt > now) return cachedRates.rates;
  const { results } = await env.DB.prepare(
    `SELECT category, model, ratio FROM sold_rate_samples
      WHERE sample_day >= date('now', ?)`
  ).bind(`-${SOLD_RATE_SAMPLE_DAYS} days`).all();
  const rates = computeSoldRates(results || []);
  cachedRates = { rates, expiresAt: now + CACHE_MS };
  return rates;
}

// Once: seed samples from the last 30 days of analyses that had a sold
// reference, so the rate is useful on day one instead of weeks later.
export async function backfillSoldRateSamples(env) {
  const done = await env.DB.prepare(
    "SELECT 1 FROM system_events WHERE event_key = ?"
  ).bind(BACKFILL_EVENT).first();
  if (done) return 0;
  // Marked before running: a failure partway must not rerun this ~22k-row
  // read on every five-minute cycle. Samples then accrue normally.
  await env.DB.prepare(
    "INSERT OR IGNORE INTO system_events (event_key) VALUES (?)"
  ).bind(BACKFILL_EVENT).run();
  const { results } = await env.DB.prepare(
    `SELECT category,
            json_extract(reasoning, '$.modelSoldReference') AS ref,
            json_extract(reasoning, '$.comparableCount') AS n,
            json_extract(reasoning, '$.comparableLowConfidence') AS low,
            json_extract(reasoning, '$.comparablePrices') AS prices,
            substr(first_seen_at, 1, 10) AS day
       FROM listings
      WHERE analysis_status = 'complete'
        AND first_seen_at >= date('now', '-30 days')
        AND json_extract(reasoning, '$.modelSoldReference') IS NOT NULL`
  ).all();
  let saved = 0;
  for (const row of results || []) {
    let reference;
    let prices;
    try {
      reference = JSON.parse(row.ref);
      prices = JSON.parse(row.prices || "[]");
    } catch {
      continue;
    }
    if (!isCalibrationReference(reference)) continue;
    // Only the 10 cheapest prices are stored, so the lower quartile is
    // known only when it falls within them.
    const count = Number(row.n);
    const index = Math.floor((count - 1) * 0.25);
    if (!(count >= 5) || index >= prices.length) continue;
    const sample = makeSoldRateSample({
      category: row.category,
      model: reference.model,
      soldPrice: reference.typicalSoldPrice ?? reference.resale,
      askingLowerQuartile: [...prices].sort((a, b) => a - b)[index],
      comparableCount: count,
      lowConfidence: Number(row.low) === 1,
    });
    if (!sample) continue;
    await recordSoldRateSample(env, sample, row.day);
    saved += 1;
  }
  return saved;
}
