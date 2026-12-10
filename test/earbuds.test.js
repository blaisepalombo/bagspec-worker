// Earbuds (AirPods, Beats, Galaxy Buds, Sony, Bose) as a priced category.
import { test } from "node:test";
import assert from "node:assert/strict";
import {
  categoryForSearchResult,
  classifyTitle,
  getAirPodsVariant,
  getCategoryBuyBlock,
  getEarbudVariant,
  getScamCheck,
  getTooCheapReason,
  guessListingCategory,
  selectComparables,
} from "../src/index.js";

function ebayItem(title, price, extra = {}) {
  return {
    itemId: `v1|${title}|0`,
    title,
    condition: "Used",
    buyingOptions: ["FIXED_PRICE"],
    price: { value: String(price) },
    shippingOptions: [{ shippingCost: { value: "0.00" } }],
    ...extra,
  };
}

test("eBay earbud results from the Headphones search are saved as Earbuds", () => {
  for (const title of [
    "Apple AirPods Pro 2nd Gen Earbuds with Charging Case FOR PARTS",
    "Apple AirPods (1st Generation) with Charging Case and Original Box",
    "AirPods 4th gen ANC with case *FOR PARTS/NOT WORKING*",
    "Beats Studio Buds True Wireless Noise Cancelling Earbuds",
    "Samsung Galaxy Buds2 Pro SM-R510 Graphite",
    "Sony WF-1000XM4 Wireless Noise Canceling Earbuds",
    "Bose QuietComfort Earbuds II Black",
    "Powerbeats Pro Totally Wireless Earphones",
  ]) {
    assert.equal(categoryForSearchResult("Headphones", title), "Earbuds", title);
  }
  // Over-ear headphones, AirPods Max, and unbranded earbuds stay put.
  assert.equal(categoryForSearchResult("Headphones", "Apple AirPods Max Space Gray"), "Headphones");
  assert.equal(categoryForSearchResult("Headphones", "Sony WH-1000XM4 Headphones"), "Headphones");
  assert.equal(categoryForSearchResult("Headphones", "Wireless Earbuds Bluetooth 5.3 Headphones"), "Headphones");
  // Other searches are never moved.
  assert.equal(categoryForSearchResult("Cameras", "AirPods Pro 2"), "Cameras");
});

test("Facebook titles: earbuds before headphones, AirPods Max stays headphones", () => {
  assert.equal(guessListingCategory("AirPods Pro 2"), "Earbuds");
  assert.equal(guessListingCategory("Air Pods 3rd gen"), "Earbuds");
  assert.equal(guessListingCategory("Beats Studio Buds"), "Earbuds");
  assert.equal(guessListingCategory("Bose QuietComfort Ultra Earbuds"), "Earbuds");
  assert.equal(guessListingCategory("Apple AirPods Max"), "Headphones");
  assert.equal(guessListingCategory("Beats Studio3 headphones"), "Headphones");
});

test("AirPods generation is read from the title or the model number", () => {
  const cases = {
    "Apple AirPods Pro 2nd Generation with MagSafe Case": "pro-2",
    "AirPods Pro (2nd Gen) USB-C": "pro-2",
    "AirPods Pro 2": "pro-2",
    "AirPods Pro Gen 2": "pro-2",
    "Apple AirPods Pro II": "pro-2",
    "Apple AirPods Pro 1st Generation A2084 with Wireless Charging Case": "pro-1",
    "Apple AirPods Pro A2083 A2084 MagSafe": "pro-1",
    "Apple AirPods Pro 3 with MagSafe USB-C Charging Case": "pro-3",
    "Apple AirPods (3rd generation)": "base-3",
    "Apple AirPods with Charging Case (2nd Generation)": "base-2",
    "Apple 2nd Generation AirPods": "base-2",
    "Apple AirPods A2031 A2032": "base-2",
    "AirPods 4 with Active Noise Cancellation": "base-4-anc",
    "AirPods 4th gen ANC with case": "base-4-anc",
    "AirPods 4 without ANC": "base-4",
    "AirPods 4": "base-4",
    "Apple AirPods Pro": "pro-?",
    "Apple AirPods with Charging Case": "base-?",
    "Apple AirPods Max": "max",
    "Sony WF-1000XM4": null,
  };
  for (const [title, variant] of Object.entries(cases)) {
    assert.equal(getAirPodsVariant(title), variant, title);
  }
});

test("other earbud models: tier words and generations must match", () => {
  assert.equal(getEarbudVariant("Samsung Galaxy Buds2"), getEarbudVariant("Galaxy Buds 2 Graphite"));
  assert.notEqual(getEarbudVariant("Samsung Galaxy Buds2"), getEarbudVariant("Samsung Galaxy Buds2 Pro"));
  assert.notEqual(getEarbudVariant("Galaxy Buds"), getEarbudVariant("Galaxy Buds+"));
  assert.notEqual(getEarbudVariant("Powerbeats Pro"), getEarbudVariant("Powerbeats Pro 2"));
  assert.notEqual(getEarbudVariant("Bose QuietComfort Earbuds"), getEarbudVariant("Bose QuietComfort Ultra Earbuds"));
  assert.notEqual(getEarbudVariant("Bose QuietComfort Earbuds"), getEarbudVariant("Bose QuietComfort Earbuds II"));
});

test("earbud titles: the full set passes; cases, single buds and fakes don't", () => {
  const verdict = (title) => classifyTitle(title, 60, "Earbuds", 60, "flip");
  for (const title of [
    "Apple AirPods Pro 2nd Gen Earbuds with Charging Case FOR PARTS",
    "Apple AirPods (1st Generation) with Charging Case and Original Box",
    "AirPods 4th gen ANC with case",
    "Apple AirPods Pro 1st Generation A2084 with Wireless Charging Case",
    "Samsung Galaxy Buds2 Pro SM-R510 Graphite",
    "Sony WF-1000XM4 Wireless Noise Canceling Earbuds",
    "Beats By Dre Studio Buds True Wireless Bluetooth Earbuds - White",
    "Apple AirPods Pro (2nd Gen, USB-C) [Defective ANC Right - Case & Left Work]",
    // No generation: priced as the 1st (see the comparables test).
    "Apple AirPods Pro White Wireless Bluetooth In-Ear Earbuds w/ Charging Case",
  ]) {
    assert.equal(verdict(title).status, "candidate", `${title}: ${verdict(title).reasoning}`);
  }
  const rejected = {
    "Apple AirPods Pro Charging Case Only": /Accessories only|case alone/,
    "Genuine Apple AirPods Pro 2 MagSafe Charging Case A2700": /case alone/,
    "Apple AirPods 3rd Generation, Case + One Airpod -- FOR PARTS": /case alone|Missing/,
    "Left AirPod Pro 2nd Generation Replacement": /single earbud/,
    "AirPods Pro 2 missing right earbud": /single earbud|Missing/,
    "AirPods Pro 2 1:1 Replica": /Look-alike/,
    "Silicone Case Cover for AirPods Pro 2": /accessory|case alone|Made for AirPods/,
    "Beats Powerbeats Fit Wireless Earbuds RIGHT EAR ONLY - Jet Black FOR REPAIR": /single earbud/,
    "Apple AirPods Pro Charging Case (NO EARBUDS)": /Missing/,
    "Wireless Earbuds Bluetooth 5.3": /complete Earbuds/,
  };
  for (const [title, reason] of Object.entries(rejected)) {
    const result = verdict(title);
    assert.equal(result.status, "rejected", title);
    assert.match(result.reasoning, reason, title);
  }
});

test("AirPods comparables are the same generation, never Max, cases or single buds", () => {
  const items = [
    ebayItem("Apple AirPods Pro 2nd Generation with MagSafe Charging Case", 120),
    ebayItem("Apple AirPods Pro 2 MagSafe Charging Case USB-C White Earbuds", 125),
    ebayItem("AirPods Pro (2nd Gen) Wireless Earbuds", 115),
    ebayItem("Apple AirPods Pro (1st Generation) with MagSafe Charging Case", 70),
    ebayItem("Apple AirPods Pro Wireless Earbuds", 90),
    ebayItem("Apple AirPods Max Space Gray", 260),
    ebayItem("Apple AirPods Pro 3 with Charging Case", 190),
    ebayItem("Genuine Apple AirPods Pro 2 MagSafe Charging Case A2700", 45),
    ebayItem("Right AirPod Pro 2nd Generation Replacement", 40),
    ebayItem("AirPods Pro 2nd Generation Earbuds with case", 118),
  ];
  const result = selectComparables(items, {
    originalWords: "Apple AirPods Pro 2nd Generation".split(" "),
    category: "Earbuds",
    listingTitle: "Apple AirPods Pro 2nd Gen Earbuds with Charging Case FOR PARTS",
  });
  const titles = result.comparables.map((comp) => comp.title).sort();
  assert.deepEqual(titles, [
    "AirPods Pro (2nd Gen) Wireless Earbuds",
    "AirPods Pro 2nd Generation Earbuds with case",
    "Apple AirPods Pro 2 MagSafe Charging Case USB-C White Earbuds",
    "Apple AirPods Pro 2nd Generation with MagSafe Charging Case",
  ]);
  assert.deepEqual(result.prices, [115, 118, 120, 125]);
});

test("a first-gen AirPods Pro is not priced from second-gen listings", () => {
  const items = [
    ebayItem("Apple AirPods Pro 2nd Generation with MagSafe Charging Case", 120),
    ebayItem("AirPods Pro 2 Earbuds", 115),
    ebayItem("Apple AirPods Pro 2nd Gen Earbuds", 118),
    ebayItem("Apple AirPods Pro 1st Generation Earbuds with Charging Case", 60),
    ebayItem("AirPods Pro (1st Gen) A2084 Earbuds", 65),
    ebayItem("Apple AirPods Pro 1st Gen with MagSafe Charging Case", 70),
  ];
  const result = selectComparables(items, {
    originalWords: "Apple AirPods Pro".split(" "),
    category: "Earbuds",
    listingTitle: "Apple AirPods Pro 1st Generation A2084 with Wireless Charging Case",
  });
  assert.deepEqual(result.prices, [60, 65, 70]);
});

test("AirPods Pro without a generation is priced from 1st-gen listings only", () => {
  const items = [
    ebayItem("Apple AirPods Pro 2nd Generation with MagSafe Charging Case", 120),
    ebayItem("Apple AirPods Pro Wireless Earbuds", 95),
    ebayItem("Apple AirPods Pro White In-Ear Earbuds", 100),
    ebayItem("Apple AirPods Pro 1st Generation Earbuds with Charging Case", 60),
    ebayItem("AirPods Pro (1st Gen) A2084 Earbuds", 65),
    ebayItem("Apple AirPods Pro 1st Gen with MagSafe Charging Case", 70),
  ];
  const result = selectComparables(items, {
    originalWords: "Apple AirPods Pro".split(" "),
    category: "Earbuds",
    listingTitle: "Apple AirPods Pro White Wireless Bluetooth In-Ear Earbuds w/ Charging Case",
  });
  assert.deepEqual(result.prices, [60, 65, 70]);
});

test("earbuds can never be BUY; other categories are unaffected", () => {
  assert.match(getCategoryBuyBlock("Earbuds"), /often fake/);
  assert.equal(getCategoryBuyBlock("Headphones"), null);
  assert.equal(getCategoryBuyBlock("Cameras"), null);
});

test("a $70 AirPods Pro 2 is too cheap to be real; the usual 50% bar elsewhere", () => {
  // Working AirPods Pro 2 ask from $115.
  const comps = { prices: [115, 118, 120, 125, 130, 135] };
  assert.match(getTooCheapReason(70, comps, 0.6), /under 60% of what working ones ask/);
  assert.equal(getTooCheapReason(75, comps, 0.6), null);
  assert.equal(getTooCheapReason(70, comps), null);
  assert.match(getTooCheapReason(50, comps), /under half/);
});

test("a low earbud price is a warning sign on eBay even from a trusted seller", () => {
  const comps = { prices: [115, 118, 120, 125, 130, 135] };
  const details = {
    fullDescription: "Used AirPods Pro 2, work great, battery holds a charge, cleaned and reset.",
    seller: { feedbackScore: 900, feedbackPercentage: 99.8 },
    returnsAccepted: true,
    imageCount: 6,
  };
  const earbuds = getScamCheck({
    listing: { title: "AirPods Pro 2nd Gen", total_buy_cost: 76, category: "Earbuds" },
    details, comps, isFlip: true,
  });
  assert.ok(earbuds.flags.some((flag) => /priced at 64%/.test(flag)), earbuds.flags.join());
  const headphones = getScamCheck({
    listing: { title: "Sony WH-1000XM4", total_buy_cost: 76, category: "Headphones" },
    details, comps, isFlip: true,
  });
  assert.deepEqual(headphones.flags, []);
});

test("owner-facing notes: what to check, and a bare AirPods Pro priced as 1st gen", async () => {
  const { dealNotification } = await import("../src/push.js");
  const { getUnsaidGenerationNote } = await import("../src/index.js");
  const watch = { id: 1, title: "AirPods Pro 2", recommendation: "WATCH", deal_type: "flip", price: 70, total_buy_cost: 74, estimated_profit: 30 };
  assert.match(dealNotification({ ...watch, category: "Earbuds" }).message.body, /fakes are common: check the serial/);
  assert.match(dealNotification({ ...watch, category: "Headphones" }).message.body, /check it before buying/);
  assert.match(getCategoryBuyBlock("Earbuds"), /checkcoverage\.apple\.com/);
  assert.match(getUnsaidGenerationNote("Apple AirPods Pro", "Earbuds"), /priced as the 1st/);
  assert.equal(getUnsaidGenerationNote("Apple AirPods Pro 2", "Earbuds"), "");
  assert.equal(getUnsaidGenerationNote("Sony WH-1000XM4", "Headphones"), "");
  assert.match(classifyTitle("Silicone Case Cover for AirPods Pro 2", 20, "Earbuds", 20, "flip").reasoning, /accessory|case alone|Made for AirPods/);
  assert.match(classifyTitle("Clear Case for AirPods Pro 2 Earbuds", 20, "Earbuds", 20, "flip").reasoning, /Made for AirPods/);
});

test("review fixes: Pro2, product lines, generations", () => {
  assert.equal(getAirPodsVariant("AirPods Pro2"), "pro-2");
  assert.equal(getAirPodsVariant("Apple AirPods Pro2 USB-C"), "pro-2");
  assert.equal(getAirPodsVariant("Apple AirPods 3 Pro"), "pro-?");
  // Plain AirPods 2 is never priced from Pro 2 listings.
  const items = [
    ebayItem("Apple AirPods Pro2 White Earbuds", 110),
    ebayItem("Apple AirPods Pro2 USB-C", 120),
    ebayItem("Apple AirPods 2nd Gen Earbuds", 45),
    ebayItem("Apple AirPods (2nd Generation) Earbuds with case", 48),
    ebayItem("AirPods 2nd generation earbuds", 50),
  ];
  const result = selectComparables(items, {
    originalWords: "Apple AirPods 2nd Generation".split(" "),
    category: "Earbuds",
    listingTitle: "Apple AirPods 2nd Generation with Charging Case",
  });
  assert.deepEqual(result.prices, [45, 48, 50]);
  const differ = [
    ["Beats Powerbeats Pro", "Beats Fit Pro"],
    ["Samsung Galaxy Buds Pro", "Google Pixel Buds Pro"],
    ["Sony LinkBuds", "Sony LinkBuds S"],
    ["Bose QuietComfort Ultra Earbuds", "Bose QuietComfort Ultra Earbuds (2nd Gen)"],
    ["Google Pixel Buds Pro", "Google Pixel Buds Pro 2"],
    ["Sony WF-1000XM4", "Sony WF-1000XM5"],
  ];
  for (const [a, b] of differ) assert.notEqual(getEarbudVariant(a), getEarbudVariant(b), `${a} vs ${b}`);
  assert.equal(getEarbudVariant("Bose QuietComfort Earbuds II"), getEarbudVariant("Bose QC Earbuds 2nd Gen"));
});

test("review fixes: routing of look-alike brands and over-ear Jabra", () => {
  assert.equal(categoryForSearchResult("Headphones", "iHome Sport Earbuds"), "Headphones");
  assert.equal(categoryForSearchResult("Headphones", "Bose Sport Earbuds Black"), "Earbuds");
  assert.equal(categoryForSearchResult("Headphones", "Jabra Elite 85h Headphones"), "Headphones");
  assert.equal(categoryForSearchResult("Headphones", "Jabra Elite 75t Earbuds"), "Earbuds");
  assert.equal(categoryForSearchResult("Headphones", "Bose Quiet Comfort Ear Buds"), "Earbuds");
  assert.equal(categoryForSearchResult("Headphones", "Power beats pro"), "Earbuds");
});

test("review fixes: sets with one bad bud pass; single buds and lone cases don't", () => {
  const verdict = (title) => classifyTitle(title, 40, "Earbuds", 40, "repair");
  for (const title of [
    "Apple AirPods Pro 2 - One AirPod Not Charging",
    "Apple AirPods Pro 2nd Gen one earbud not working",
    "Apple AirPods (1st Gen) White Bluetooth Wireless In-Ear w/Charging Case",
    "Apple AirPods 2nd Gen A2031 A2032 A1602 Case + Box Tested Works Weak Battery",
    "Powerbeats Pro (case, buds, cable)",
    "Apple AirPods Pro 2 with copy of receipt",
    "Apple AirPods Pro 2 extra ear tips included",
    "Apple AirPods 4 ANC - Protective Case Included",
  ]) {
    assert.equal(verdict(title).status, "candidate", `${title}: ${verdict(title).reasoning}`);
  }
  for (const title of [
    "Apple AirPods Pro Single In-Ear Earbud White A2084",
    "RIGHT Apple AirPods Single Bluetooth Wireless In-Ear Earbud",
    "Apple AirPods Pro Left Single White In-Ear Bluetooth Earbud w/ Mic A3047",
    "DEFECTIVE Apple Airpod (3rd Generation) Right Side Ear-Bud",
    "2 Right Apple AirPods 4s",
    "No right Apple AirPods Pro 2nd gen MagSafe Charging Case",
    "Apple AirPods Pro 2nd gen Wireless/Bluetooth Earbud Charging Case, White",
  ]) {
    assert.equal(verdict(title).status, "rejected", title);
  }
});

test("broken earbuds: only a reset or a missing cable is a repair", async () => {
  const { getEarbudRepairRejectReason } = await import("../src/index.js");
  assert.equal(getEarbudRepairRejectReason("software"), null);
  assert.equal(getEarbudRepairRejectReason("charger"), null);
  for (const fault of ["battery", "other", "needs_soldering", undefined]) {
    assert.match(getEarbudRepairRejectReason(fault), /replacement bud/);
  }
});
