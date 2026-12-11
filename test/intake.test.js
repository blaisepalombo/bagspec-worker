import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { getScamCheck, guessListingCategory, sendPendingDealAlerts } from "../src/index.js";
import {
  facebookDealType,
  isCroppedThumbnail,
  parseMuseEmail,
  pickupTripCost,
} from "../src/intake.js";

const db = new DatabaseSync(":memory:");
db.exec(readFileSync(new URL("../migrations/0001_initial.sql", import.meta.url), "utf8"));
db.exec(readFileSync(new URL("../migrations/0002_scanner_v2.sql", import.meta.url), "utf8"));

function fakeD1() {
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => {
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    },
  });
  return { prepare: (sql) => statement(sql), batch: async (list) => Promise.all(list.map((s) => s.run())) };
}

const env = { DB: fakeD1(), INTAKE_KEY: "intake-test-key", BUY_BUDGET_USD: "150" };
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const PHOTO = "https://scontent-ord5-1.xx.fbcdn.net/v/t39.84726-6/933448040_n.jpg?stp=c236.0.403.403a_dst-jpg_p843x403_tt6&oh=00_abc&oe=6B20CB88";
const FULL_PHOTO = "https://scontent-ord5-1.xx.fbcdn.net/v/t39.84726-6/111_n.jpg?stp=dst-jpg_s960x960_tt6&oh=00_def&oe=6B20CB88";

// The real email Muse sent on Dec 10, 2026 (old format, one photo).
const portalEmail = {
  id: "m1",
  subject: "[BagSpec FB] $75 - PlayStation portal",
  body: [
    "Title: PlayStation portal",
    "Price: $75",
    "Location and distance: Idaho Falls, ID, 26 mi",
    "Posted: 2026-12-10T09:23:07-08:00",
    "Link: https://www.facebook.com/marketplace/item/1468329758794347",
    `Photo: ${PHOTO}`,
    "Condition / fault (in the seller's words): \"It works great just don't have a charger to go with it\" — Used - Good",
    "Full description: Never really got into playing on this thing",
    "It works great just don't have a charger to go with it",
    "Why it matched: PlayStation Portal, $75 — working resale is ~$130-170, clear margin",
  ].join("\n"),
};

const newFormat = (overrides = {}) => ({
  id: "m2",
  subject: "[BagSpec FB] $60 - Nintendo switch lite",
  body: [
    "Title: Nintendo switch lite",
    "Price: 60",
    "Location and distance: Rexburg, ID, 3 mi",
    "Posted: 2026-12-10T08:00:00-07:00",
    "Link: https://www.facebook.com/marketplace/item/2222333344445555",
    "Item ID: 2222333344445555",
    `Photo: ${FULL_PHOTO}`,
    "More photos: https://scontent-ord5-1.xx.fbcdn.net/v/a.jpg?oh=1 https://scontent-ord5-1.xx.fbcdn.net/v/b.jpg?oh=2",
    "Condition / fault (in the seller's words): \"Left stick drifts a little\" — Used - Fair",
    "Full description: Works but the left stick drifts.",
    "Why it matched: Switch Lite, $60, BUY NOW this is a sure thing",
  ].join("\n"),
  ...overrides,
});

const post = (body, key = env.INTAKE_KEY, headers = {}) => worker.fetch(new Request("https://bagspec.com/api/intake/email", {
  method: "POST",
  headers: { "Content-Type": "application/json", ...(key ? { "X-Intake-Key": key } : {}), ...headers },
  body: JSON.stringify(body),
}), env);

test("reads Muse's real email, including a description over several lines", () => {
  const { listing, error } = parseMuseEmail(portalEmail);
  assert.equal(error, undefined);
  assert.equal(listing.itemId, "1468329758794347");
  assert.equal(listing.title, "PlayStation portal");
  assert.equal(listing.price, 75);
  assert.equal(listing.location, "Idaho Falls, ID");
  assert.equal(listing.distanceMiles, 26);
  assert.equal(listing.postedAt, "2026-12-10T17:23:07.000Z");
  assert.equal(listing.url, "https://www.facebook.com/marketplace/item/1468329758794347");
  assert.deepEqual(listing.photos, [PHOTO]);
  assert.equal(listing.croppedPhotos, true);
  assert.equal(listing.sellerWords, "It works great just don't have a charger to go with it");
  assert.equal(listing.conditionLabel, "Used - Good");
  assert.match(listing.description, /Never really got into.*\nIt works great/s);
  // Muse's own opinion is never read.
  assert.doesNotMatch(JSON.stringify(listing), /clear margin/);
});

test("reads the new format: item ID, more photos, a bare price", () => {
  const { listing } = parseMuseEmail(newFormat());
  assert.equal(listing.price, 60);
  assert.equal(listing.photos.length, 3);
  assert.equal(listing.croppedPhotos, false);
  assert.doesNotMatch(JSON.stringify(listing), /sure thing/);
});

test("rejects emails that are not Marketplace listings", () => {
  assert.match(parseMuseEmail({ subject: "Hello", body: "Title: x" }).error, /Not a BagSpec FB/);
  assert.match(parseMuseEmail(newFormat({ body: newFormat().body.replace(/Link: .*/, "Link: https://evil.example/marketplace/item/123456") })).error, /not a Facebook Marketplace/);
  assert.match(parseMuseEmail(newFormat({ body: newFormat().body.replace("Item ID: 2222333344445555", "Item ID: 9999999") })).error, /does not match/);
  assert.match(parseMuseEmail(newFormat({ body: newFormat().body.replace("Price: 60", "Price: ask") })).error, /Price/);
  // A listing page link on the Photo line is not a photo.
  const pageLink = parseMuseEmail(newFormat({ body: newFormat().body.replace(/Photo: .*/, "Photo: https://www.facebook.com/marketplace/item/2222333344445555").replace(/More photos: .*/, "More photos:") }));
  assert.deepEqual(pageLink.listing.photos, []);
});

test("pickup trip: round trip at 30 cents a mile, the far edge when unknown", () => {
  assert.equal(pickupTripCost(26), 15.6);
  assert.equal(pickupTripCost(3), 3);
  assert.equal(pickupTripCost(null), 24);
  assert.equal(isCroppedThumbnail(PHOTO), true);
  assert.equal(isCroppedThumbnail(FULL_PHOTO), false);
});

test("category from the title; unknown kinds are not guessed", () => {
  assert.equal(guessListingCategory("PlayStation portal"), "Game Consoles");
  assert.equal(guessListingCategory("Nintendo switch lite"), "Game Consoles");
  assert.equal(guessListingCategory("Sony Noise Canceling Headphones"), "Headphones");
  assert.equal(guessListingCategory("Turtle Beach Xbox headset"), "Headphones");
  assert.equal(guessListingCategory("Logitech G29 wheel and pedals"), null);
  assert.equal(guessListingCategory("Apple AirPods Pro 3"), "Earbuds");
  assert.equal(guessListingCategory("Apple AirPods Max"), "Headphones");
  assert.equal(guessListingCategory("Wireless earbuds bluetooth 5.3"), null);
  assert.equal(facebookDealType({ conditionLabel: "Used - For parts" }), "repair");
  assert.equal(facebookDealType({ conditionLabel: "Used - Good" }), "flip");
});

test("the intake needs its own key and JSON", async () => {
  assert.equal((await post({ messages: [portalEmail] }, null)).status, 401);
  assert.equal((await post({ messages: [portalEmail] }, "wrong")).status, 401);
  assert.equal((await post({ messages: [portalEmail] }, env.INTAKE_KEY, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post({ messages: [] })).status, 400);
  const notSetUp = await worker.fetch(new Request("https://bagspec.com/api/intake/email", {
    method: "POST", headers: { "Content-Type": "application/json", "X-Intake-Key": "" }, body: "{}",
  }), { ...env, INTAKE_KEY: "" });
  assert.equal(notSetUp.status, 503);
  assert.equal((await worker.fetch(new Request("https://bagspec.com/api/intake/email"), env)).status, 405);
});

test("stores a pickup listing ready for analysis, once", async () => {
  const response = await post({ messages: [portalEmail, { id: "junk", subject: "Lunch?", body: "hi" }] });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.equal(result.queued, 1);
  assert.equal(result.results[1].status, "skipped");

  const row = db.prepare("SELECT * FROM listings WHERE ebay_item_id = 'fb:1468329758794347'").get();
  assert.equal(row.source, "facebook");
  assert.equal(row.category, "Game Consoles");
  assert.equal(row.status, "candidate");
  assert.equal(row.analysis_status, "details_ready", "no eBay lookup to wait for");
  assert.equal(row.deal_type, "flip");
  assert.equal(row.price, 75);
  assert.equal(row.shipping_cost, 15.6, "the pickup trip stands in for shipping");
  assert.equal(row.estimated_tax, 0, "private sale, no sales tax");
  assert.equal(row.total_buy_cost, 90.6);
  assert.equal(row.item_creation_date, "2026-12-10 17:23:07");
  assert.equal(row.image_url, PHOTO);
  const details = JSON.parse(row.description);
  assert.equal(details.source, "facebook");
  assert.deepEqual(details.imageUrls, [PHOTO]);
  assert.equal(details.pickup.tripCost, 15.6);

  // The Gmail script may send the same email again.
  const again = await (await post({ messages: [portalEmail] })).json();
  assert.equal(again.results[0].status, "duplicate");
  assert.equal(db.prepare("SELECT count(*) n FROM listings WHERE ebay_item_id = 'fb:1468329758794347'").get().n, 1);
});

test("a price change re-queues the listing", async () => {
  db.prepare("UPDATE listings SET status = 'analyzed', analysis_status = 'analyzed', recommendation = 'PASS' WHERE ebay_item_id = 'fb:1468329758794347'").run();
  const cheaper = { ...portalEmail, body: portalEmail.body.replace("Price: $75", "Price: $60") };
  const result = await (await post({ messages: [cheaper] })).json();
  assert.equal(result.results[0].status, "queued");
  const row = db.prepare("SELECT price, total_buy_cost, status, analysis_status FROM listings WHERE ebay_item_id = 'fb:1468329758794347'").get();
  assert.deepEqual({ ...row }, { price: 60, total_buy_cost: 75.6, status: "candidate", analysis_status: "details_ready" });
});

test("items BagSpec doesn't price, and over-budget ones, are stored as passes", async () => {
  const wheel = newFormat({ id: "w", subject: "[BagSpec FB] $50 - Logitech G29 wheel and pedals", body: newFormat().body
    .replace("Title: Nintendo switch lite", "Title: Logitech G29 wheel and pedals")
    .replace(/2222333344445555/g, "3333444455556666") });
  const pricey = newFormat({ id: "p", body: newFormat().body.replace("Price: 60", "Price: 400").replace(/2222333344445555/g, "4444555566667777") });
  const result = await (await post({ messages: [wheel, pricey] })).json();
  assert.deepEqual(result.results.map((r) => r.status), ["filtered", "filtered"]);
  assert.match(result.results[0].reason, /Not a kind of item/);
  const row = db.prepare("SELECT recommendation, source FROM listings WHERE ebay_item_id = 'fb:4444555566667777'").get();
  assert.equal(row.recommendation, "PASS");
  assert.equal(row.source, "facebook");
});

test("cash or Venmo at pickup is not a scam sign on Facebook, but still is on eBay", () => {
  const listing = { title: "Nintendo switch lite", total_buy_cost: 63 };
  const text = { fullDescription: "Cash or venmo only, text me at 208-555-1234 to meet up. Works fine, a few scratches on the back." };
  assert.equal(getScamCheck({ listing, details: { ...text, source: "facebook" }, isFlip: true }).hardReason, null);
  assert.equal(getScamCheck({ listing, details: { ...text, source: "facebook" }, isFlip: true }).flags.some((f) => /phone/.test(f)), false);
  assert.match(getScamCheck({ listing, details: text, isFlip: true }).hardReason, /outside eBay/);
});

test("a Facebook BUY passes the alert step's buy-cost check", async () => {
  const id = db.prepare("SELECT id FROM listings WHERE ebay_item_id = 'fb:1468329758794347'").get().id;
  db.prepare("UPDATE listings SET recommendation = 'BUY', status = 'analyzed', item_creation_date = datetime('now', '-1 hour'), alerted_at = NULL WHERE id = ?").run(id);
  const posted = [];
  globalThis.fetch = async (url, init) => { posted.push({ url: String(url), body: init?.body }); return new Response(null, { status: 204 }); };
  const result = await sendPendingDealAlerts({ ...env, DISCORD_WEBHOOK_URL: "https://discord.example/hook" });
  const row = db.prepare("SELECT recommendation, reasoning, alerted_at FROM listings WHERE id = ?").get(id);
  assert.equal(row.recommendation, "BUY", row.reasoning);
  assert.ok(row.alerted_at, JSON.stringify(result));
  assert.match(posted[0].body, /facebook\.com\/marketplace\/item\/1468329758794347/);
});
