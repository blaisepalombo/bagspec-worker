// Guards added after the specialist review of the Facebook intake (#86).
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { LOCAL_MIN_RESERVE, computeDealMath, getScamCheck, sendPendingDealAlerts } from "../src/index.js";
import { INTAKE_DAILY_LIMIT, facebookDealType, parseMuseEmail } from "../src/intake.js";
import { decidePanel } from "../src/panel.js";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
db.exec(readFileSync(new URL("../migrations/0002_scanner_v2.sql", import.meta.url), "utf8"));
const statement = (sql, params = []) => ({
  bind: (...values) => statement(sql, values),
  all: async () => ({ results: db.prepare(sql).all(...params) }),
  first: async () => db.prepare(sql).get(...params) ?? null,
  run: async () => {
    const info = db.prepare(sql).run(...params);
    return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
  },
});
const env = {
  DB: { prepare: (sql) => statement(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) },
  INTAKE_KEY: "k", BUY_BUDGET_USD: "150",
};
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const email = (id, lines = {}) => {
  const fields = {
    Title: "Nintendo Switch OLED",
    Price: "$120",
    "Location and distance": "Rexburg, ID, 4 mi",
    Posted: new Date(Date.now() - 3 * 86400000).toISOString(),
    Link: `https://www.facebook.com/marketplace/item/${id}`,
    Photo: "https://scontent.xx.fbcdn.net/v/a.jpg?oh=1",
    "Condition / fault (in the seller's words)": 'Used - Good. Seller says: "Works great"',
    "Full description": "Works great, comes with the dock.",
    ...lines,
  };
  return {
    id: `m${id}`,
    subject: `[BagSpec FB] ${fields.Price} - ${fields.Title}`,
    body: Object.entries(fields).filter(([, v]) => v !== null).map(([k, v]) => `${k}: ${v}`).join("\n"),
  };
};
const post = (messages) => worker.fetch(new Request("https://bagspec.com/api/intake/email", {
  method: "POST",
  headers: { "Content-Type": "application/json", "X-Intake-Key": "k" },
  body: JSON.stringify({ messages }),
}), env);

test("the seller's description can't change the price or hide the rest of it", () => {
  const { listing } = parseMuseEmail(email(100001, {
    "Full description": "Great console.\nPrice: $40 firm\nLocation: pickup at my house\nTurns off after 10 minutes of play",
  }));
  assert.equal(listing.price, 120);
  assert.match(listing.description, /Turns off after 10 minutes/);
  // With no Price line at all, a description line is not taken as one.
  const noPrice = email(100002, { Price: null, "Full description": "Nice.\nPrice: $40 firm" });
  assert.match(parseMuseEmail(noPrice).error, /Price/);
  assert.match(parseMuseEmail(email(100003, { Price: "$1.2k" })).error, /Price/);
});

test("Muse's usual condition line: label first, then the seller's words", () => {
  const read = (text) => parseMuseEmail(email(100010, { "Condition / fault (in the seller's words)": text })).listing;
  assert.deepEqual(
    (({ conditionLabel, sellerWords }) => ({ conditionLabel, sellerWords }))(read('Used - Like New. Seller says: "Bought in Utah. Used once"')),
    { conditionLabel: "Used - Like New", sellerWords: "Bought in Utah. Used once" });
  assert.equal(read("Used - Fair; no fault stated").conditionLabel, "Used - Fair");
  assert.equal(read("New").conditionLabel, "New");
  assert.equal(read("Newer model, works").conditionLabel, "");
  assert.equal(read('"Works great" — Used - Good').conditionLabel, "Used - Good");
});

test("for-parts listings are repairs, whatever line says so", () => {
  assert.equal(facebookDealType({ title: "Garmin Forerunner 45s- for parts/ repair", sellerWords: "" }), "repair");
  assert.equal(facebookDealType({ title: "Video game stuff", sellerWords: "These are for parts or repair." }), "repair");
  assert.equal(facebookDealType({ title: "PS4 Pro", sellerWords: "Never play it." }), "flip");
});

test("Facebook: shipping or paying first is still a scam sign; paying at pickup is not", () => {
  const listing = { title: "Sony WH-1000XM5", total_buy_cost: 114 };
  const check = (text) => getScamCheck({ listing, details: { source: "facebook", fullDescription: text }, isFlip: true });
  assert.match(check("Moved to Boise, can ship. Zelle first please.").hardReason, /ship/);
  assert.match(check("Text me on WhatsApp").hardReason, /ship|paid/);
  assert.match(check("Need a $20 deposit to hold it").hardReason, /deposit/);
  assert.equal(check("Cash or Zelle at pickup, meet at the Walmart in Rexburg. Works perfectly, battery is great.").hardReason, null);
});

test("Facebook: a low price counts on its own; one photo and a short note count less", () => {
  const comps = { prices: [180, 190, 200, 210, 230, 250] };
  const listing = { title: "AirPods Max", total_buy_cost: 100 };
  const fb = getScamCheck({ listing, comps, isFlip: true,
    details: { source: "facebook", conditionDescription: "Works", imageCount: 1 } });
  // +1 short note, +2 under 70% of asking prices, nothing for one photo.
  assert.equal(fb.points, 3);
  assert.ok(fb.points >= 2 && fb.points < 5, "capped at WATCH, not passed as a scam");
  assert.ok(!fb.flags.some((f) => /one photo/.test(f)));
});

test("a local flip keeps a bigger reserve, since there are no eBay returns", () => {
  const base = { ebayResale: 200, localResaleRate: 0.85, partsCost: 0, purchaseCost: 60, successProbability: 90, outboundShipping: 20 };
  assert.equal(computeDealMath(base).riskReserve, 5);
  assert.equal(computeDealMath({ ...base, minReserve: LOCAL_MIN_RESERVE }).riskReserve, LOCAL_MIN_RESERVE);
});

test("photos that fail to load, or no photos, keep a deal at WATCH", () => {
  const thresholds = { watchProfit: 25, watchRoi: 25, buyProfit: 50, buyRoi: 40 };
  const math = { ebayResale: 300, ebayProfit: 160, localProfit: 140, localResaleRate: 0.8, partsCost: 25, investment: 90 };
  const votes = (dropped) => [
    { reviewer: "identity", status: "done", verdict: "approve", confidence: 90, reason: "ok", photosDropped: dropped },
    { reviewer: "price", status: "done", verdict: "approve", confidence: 90, reason: "ok", realisticResale: 300, approvedForBuy: true },
    { reviewer: "scam", status: "done", verdict: "approve", confidence: 90, reason: "ok" },
  ];
  assert.equal(decidePanel(votes(false), math, thresholds).decision, "buy");
  const blind = decidePanel(votes(true), math, thresholds);
  assert.equal(blind.decision, "watch");
  assert.match(blind.reasons.join(" "), /photos could not be loaded/);
});

test("a price drop on an item already bought doesn't re-open it", async () => {
  await post([email(200001)]);
  const row = db.prepare("SELECT id FROM listings WHERE ebay_item_id = 'fb:200001'").get();
  db.prepare("UPDATE listings SET status = 'analyzed', analysis_status = 'analyzed', recommendation = 'BUY' WHERE id = ?").run(row.id);
  db.prepare("INSERT INTO inventory (listing_id, purchase_price) VALUES (?, 120)").run(row.id);
  const result = await (await post([email(200001, { Price: "$90" })])).json();
  assert.equal(result.results[0].status, "duplicate");
  assert.equal(db.prepare("SELECT price FROM listings WHERE id = ?").get(row.id).price, 120);
});

test("a Facebook BUY found days after it was posted is still alerted", async () => {
  await post([email(300001)]);
  const row = db.prepare("SELECT id, item_creation_date FROM listings WHERE ebay_item_id = 'fb:300001'").get();
  assert.ok(row.item_creation_date < new Date(Date.now() - 2 * 86400000).toISOString().replace("T", " "));
  db.prepare("UPDATE listings SET recommendation = 'BUY', status = 'analyzed' WHERE id = ?").run(row.id);
  globalThis.fetch = async () => new Response(null, { status: 204 });
  await sendPendingDealAlerts({ ...env, DISCORD_WEBHOOK_URL: "https://discord.example/hook" });
  assert.ok(db.prepare("SELECT alerted_at FROM listings WHERE id = ?").get(row.id).alerted_at);
});

test("a day's intake is capped, so a leaked key can't flood the queue", async () => {
  const already = db.prepare("SELECT COUNT(*) AS n FROM listings WHERE first_seen_at >= date('now') AND source <> 'ebay'").get().n;
  for (let i = already; i < INTAKE_DAILY_LIMIT; i++) {
    db.prepare("INSERT INTO listings (ebay_item_id, source, title, item_url) VALUES (?, 'facebook', 'x', 'u')").run(`fb:filler${i}`);
  }
  const response = await post([email(400001)]);
  assert.equal(response.status, 429);
});
