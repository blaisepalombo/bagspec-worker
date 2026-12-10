import { test } from "node:test";
import assert from "node:assert/strict";
import {
  adjustProfit,
  askReviewer,
  decidePanel,
  IDENTITY_SCHEMA,
  photoUrls,
  runVerificationPanel,
} from "../src/panel.js";
import { getAccessoryRejectReason, selectComparables, titleHasModel } from "../src/index.js";

const thresholds = { watchProfit: 25, watchRoi: 25, buyProfit: 50, buyRoi: 40 };
// A $40 camera BagSpec values at $300 on eBay with $25 of parts.
const math = { ebayResale: 300, ebayProfit: 160, localProfit: 140, localResaleRate: 0.8, partsCost: 25, investment: 90 };

const vote = (reviewer, verdict, confidence = 90, extra = {}) =>
  ({ reviewer, status: "done", verdict, confidence, reason: `${reviewer} says ${verdict}`, ...extra });
const priceOk = (extra = {}) =>
  vote("price", "approve", 90, { realisticResale: 300, approvedForBuy: true, ...extra });

test("every reviewer approving with realistic numbers is a BUY", () => {
  const result = decidePanel([vote("identity", "approve"), priceOk(), vote("scam", "approve"),
    vote("fault", "approve", 85, { realisticRepairCost: 25, repairSuccessProbability: 80 })], math, thresholds);
  assert.equal(result.decision, "buy");
  assert.deepEqual(result.reasons, []);
});

test("one confident veto drops the deal to PASS", () => {
  // The Nikon S9900 "cords & manual only" listing.
  const result = decidePanel([vote("identity", "veto", 95), priceOk(), vote("scam", "approve")], math, thresholds);
  assert.equal(result.decision, "pass");
  assert.match(result.reasons[0], /^identity:/);
});

test("a weak veto only blocks BUY", () => {
  const result = decidePanel([vote("identity", "approve"), priceOk(), vote("scam", "veto", 40)], math, thresholds);
  assert.equal(result.decision, "watch");
  assert.ok(result.reasons.some((reason) => /scam has doubts/.test(reason)));
});

test("a failed reviewer can never allow a BUY", () => {
  const failed = { reviewer: "scam", status: "failed", verdict: "veto", confidence: 0, reason: "scam check failed: 500" };
  const result = decidePanel([vote("identity", "approve"), priceOk(), failed], math, thresholds);
  assert.equal(result.decision, "watch");
  assert.ok(result.reasons.includes("scam check failed: 500"));
});

test("the panel's realistic resale and repair cost can sink the profit", () => {
  // The Fujifilm T200 was valued at $396 from X-T200 listings; a real one
  // sells for about $90, and its damaged lens needs a $60 lens unit.
  const adjusted = adjustProfit(math, { realisticResale: 90, realisticRepairCost: 60 });
  assert.ok(adjusted.profit < 0, `profit ${adjusted.profit}`);
  const result = decidePanel([vote("identity", "approve"), priceOk({ realisticResale: 90 }), vote("scam", "approve"),
    vote("fault", "approve", 70, { realisticRepairCost: 60, repairSuccessProbability: 60 })], math, thresholds);
  assert.equal(result.decision, "pass");
  assert.match(result.reasons[0], /under the \$25 WATCH bar/);
});

test("a higher resale or cheaper repair never raises the profit", () => {
  assert.deepEqual(adjustProfit(math, { realisticResale: 500, realisticRepairCost: 5 }), adjustProfit(math));
});

test("photos are deduplicated, capped and shrunk to 500px", () => {
  const urls = photoUrls({ imageUrls: [
    "https://i.ebayimg.com/images/g/a/s-l1600.jpg", "https://i.ebayimg.com/images/g/a/s-l1600.jpg",
    "https://i.ebayimg.com/images/g/b/s-l1600.png", "http://insecure.example/x.jpg",
    "https://i.ebayimg.com/images/g/c/s-l225.jpg", "https://i.ebayimg.com/images/g/d/s-l1600.jpg",
    "https://i.ebayimg.com/images/g/e/s-l1600.jpg",
  ] });
  assert.deepEqual(urls, [
    "https://i.ebayimg.com/images/g/a/s-l500.jpg", "https://i.ebayimg.com/images/g/b/s-l500.png",
    "https://i.ebayimg.com/images/g/c/s-l500.jpg", "https://i.ebayimg.com/images/g/d/s-l500.jpg",
  ]);
  assert.deepEqual(photoUrls({}, "https://i.ebayimg.com/images/g/z/s-l140.jpg"), ["https://i.ebayimg.com/images/g/z/s-l500.jpg"]);
  assert.deepEqual(photoUrls({}, null), []);
});

function reply(object) {
  return { stop_reason: "end_turn", content: [{ type: "text", text: JSON.stringify(object) }], usage: { input_tokens: 1000, output_tokens: 200 } };
}

test("a reviewer whose photos cannot be fetched is retried without them", async () => {
  const calls = [];
  const client = { messages: { create: async (request) => {
    calls.push(request);
    if (request.messages[0].content.some((part) => part.type === "image")) {
      throw Object.assign(new Error("could not fetch image"), { status: 400 });
    }
    return reply({ verdict: "approve", confidence: 80, reason: "Complete camera.", whatIsForSale: "camera",
      completeDevice: true, missingMajorParts: [] });
  } } };
  const result = await askReviewer(client, { name: "identity", system: "x", schema: IDENTITY_SCHEMA,
    payload: {}, photos: ["https://i.ebayimg.com/a.jpg"] });
  assert.equal(calls.length, 2);
  assert.equal(result.status, "done");
  assert.equal(result.photosUsed, false);
});

test("an invalid answer is a failed reviewer, never an approval", async () => {
  const client = { messages: { create: async () => reply({ verdict: "approve" }) } };
  const result = await askReviewer(client, { name: "identity", system: "x", schema: IDENTITY_SCHEMA, payload: {} });
  assert.equal(result.status, "failed");
  assert.equal(result.verdict, "veto");
});

// A fake Claude that answers each reviewer by its prompt.
function fakePanelClient(answers) {
  const seen = [];
  return {
    seen,
    messages: { create: async (request) => {
      const system = request.system;
      const name = /Final BUY|check used-electronics deals for a student/.test(system) ? "price"
        : /complete device the title names/.test(system) ? "identity"
          : /most likely wrong/.test(system) ? "fault" : "scam";
      seen.push(name);
      return reply(answers[name]);
    } },
  };
}

const goodAnswers = {
  identity: { verdict: "approve", confidence: 90, reason: "A complete Nikon D750 body.", whatIsForSale: "camera body", completeDevice: true, missingMajorParts: [] },
  scam: { verdict: "approve", confidence: 85, reason: "Real photos, established seller.", redFlags: [] },
  fault: { verdict: "approve", confidence: 80, reason: "Only the battery is missing.", likelyFault: "no battery", worstLikelyFault: "shutter", realisticRepairCost: 25, repairSuccessProbability: 80, needsSoldering: false },
  price: { verdict: "buy", listingMatchesComps: true, matchingCompIndexes: [0, 1, 2], estimatedResale: 300, estimatedProfitAfterFees: 150, confidence: 90, authenticityRedFlags: [], mismatchReasons: [], reason: "Matches." },
};
const context = {
  listing: { title: "Nikon D750 body", dealType: "repair", category: "Cameras", details: {} },
  comparables: [{ title: "Nikon D750", total: 420 }, { title: "Nikon D750 body", total: 430 }, { title: "Nikon D750 DSLR", total: 440 }],
  photos: ["https://i.ebayimg.com/images/g/a/s-l500.jpg"], purchaseCost: 40, partsCost: 25, ebayResale: 300, estimatedProfit: 150,
};

test("the full panel runs four reviewers on a repair and three on a flip", async () => {
  const repair = fakePanelClient(goodAnswers);
  const result = await runVerificationPanel(repair, context, math, thresholds);
  assert.deepEqual([...repair.seen].sort(), ["fault", "identity", "price", "scam"]);
  assert.equal(result.decision, "buy");
  assert.ok(result.costUsd > 0);
  assert.ok(result.votes.every((v) => !("usage" in v)), "token counts are not stored with the deal");

  const flip = fakePanelClient(goodAnswers);
  await runVerificationPanel(flip, context, math, thresholds, { isFlip: true });
  assert.deepEqual([...flip.seen].sort(), ["identity", "price", "scam"]);
});

test("a fake flagged by the scam reviewer is passed", async () => {
  const client = fakePanelClient({ ...goodAnswers, scam: { verdict: "veto", confidence: 90, reason: "AirPods Max at $63 is a third of genuine prices.", redFlags: ["price"] } });
  const result = await runVerificationPanel(client, context, math, thresholds, { isFlip: true });
  assert.equal(result.decision, "pass");
  assert.match(result.reasons[0], /^scam:/);
});

test("the price reviewer vetoes when realistic profit is under the WATCH bar", async () => {
  const client = fakePanelClient({ ...goodAnswers, price: { ...goodAnswers.price, verdict: "pass", estimatedResale: 120, estimatedProfitAfterFees: 10 } });
  const result = await runVerificationPanel(client, context, math, thresholds);
  assert.equal(result.decision, "pass");
  assert.match(result.reasons[0], /^price:/);
});

// Deterministic fixes found in the Nov 2026 WATCH list.
test("accessory-only and single-earbud listings are rejected before analysis", () => {
  assert.ok(getAccessoryRejectReason("Nikon COOLPIX S9900 Compact Digital Camera cords & manual only"));
  assert.ok(getAccessoryRejectReason("Apple AirPods Pro charging case only"));
  assert.ok(getAccessoryRejectReason("Bose QuietComfort Ultra Wireless RIGHT Side EARBUD-Black (Tip Broken)"));
  assert.ok(getAccessoryRejectReason("Sony WF-1000XM4 left earbud only"));
  assert.equal(getAccessoryRejectReason("Nikon D750 Digital Camera Body With Strap"), null);
  assert.equal(getAccessoryRejectReason("Sony WH-1000XM4 headphones with case and cable"), null);
  assert.equal(getAccessoryRejectReason("Canon EOS Rebel SL1 Body-3 Batteries-Charger -MemoryCard"), null);
});

test("a one-letter prefix is a different model, a series prefix is not", () => {
  assert.equal(titleHasModel("Fujifilm X-T200 Mirrorless Camera 24MP", "t200"), false);
  assert.equal(titleHasModel("Fujifilm XT200 Mirrorless Camera", "t200"), false);
  assert.equal(titleHasModel("Fujifilm FinePix T200 14MP", "t200"), true);
  assert.equal(titleHasModel("Sony Cyber-shot DSC-W220 12.1MP", "w220"), true);
  assert.equal(titleHasModel("Nikon Coolpix P90 12.1MP", "p90"), true);
  assert.equal(titleHasModel("Nikon Coolpix P900", "p90"), false);
});

test("refurbished, open-box and sealed units are not comparables", () => {
  const item = (title, price, condition = "Used") => ({
    itemId: `v1|${title}|0`, title, condition, buyingOptions: ["FIXED_PRICE"],
    price: { value: String(price) }, shippingOptions: [{ shippingCost: { value: "0.00" } }],
  });
  const result = selectComparables([
    item("HP EliteBook 850 G5 i5-8350U 8GB 256GB", 180),
    item("HP EliteBook 850 G5 i5-8350U 16GB", 195),
    item("HP EliteBook 850 G5 Laptop i5", 205),
    item("HP EliteBook 850 G5 i5-8350U 8GB", 609, "Excellent - Refurbished"),
    item("HP EliteBook 850 G5 Refurbished i5", 620),
    item("HP EliteBook 850 G5 i5 Open Box", 640, "Open box"),
  ], { originalWords: ["HP", "EliteBook", "850", "G5"], category: "Business laptops", minimumPrice: 50 });
  assert.deepEqual(result.prices, [180, 195, 205]);
});

test("each channel's profit is judged on its own investment", () => {
  // eBay's profit over the cheaper local investment let a deal under the
  // 50% bar say BUY (Dec 10 review: $76.49 on $157 is 48.7%, not 51%).
  const channels = { ebayResale: 278, ebayProfit: 76.49, localProfit: 71.1, localResaleRate: 0.8,
    partsCost: 20, investment: 150, ebayInvestment: 157, localInvestment: 150 };
  assert.deepEqual(adjustProfit(channels), { profit: 76.49, roiPercent: 48.72 });
  const local = { ...channels, ebayProfit: 60 };
  assert.deepEqual(adjustProfit(local), { profit: 71.1, roiPercent: 47.4 });
});
