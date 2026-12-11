import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CONFIGURABLE_SPEC_RANGE,
  getCheaperPriceCluster,
  getPriceClusterBuyBlock,
  getPriceClusterNote,
  getScamCheck,
  getScamReferenceLowerQuartile,
  getTooCheapReason,
  isPricierVariant,
  selectComparables,
} from "../src/index.js";

function ebayItem(title, price, extra = {}) {
  return {
    itemId: `v1|${title}|${price}`,
    title,
    condition: "Used",
    buyingOptions: ["FIXED_PRICE"],
    price: { value: String(price) },
    shippingOptions: [{ shippingCost: { value: "0.00" } }],
    ...extra,
  };
}

const titles = (result) => result.comparables.map((comp) => comp.title);
const sorted = (totals) => totals.map((total) => ({ total }));

test("configurable refurbisher listings do not price a used ThinkPad T580", () => {
  // Production, Nov 30 and Dec 11: a $172 and a $332 T580 were valued at
  // $611 from these $804-$976 listings (comparableSample of #1673320).
  const refurbished = [
    ["Lenovo ThinkPad T580 15.6\" FHD i7-8650U W10 Pro 8-32GB RAM 128GB-2TB SSD", 803.99],
    ["Lenovo ThinkPad T580 15.6\" FHD i7-8650U W10 Pro 8-32GB RAM 256GB-2TB SSD", 821.99],
    ["Lenovo ThinkPad T580 15.6\" FHD i7-8650U W10 Pro 16-32GB RAM 128GB-2TB SSD", 848.99],
    ["Lenovo ThinkPad T580 15.6\" FHD i7-8650U W11 Pro 16-32GB RAM 128GB-2TB SSD", 848.99],
    ["Lenovo ThinkPad T580 15.6\" FHD i7-8650U W10 Pro 8-32GB RAM 512GB-2TB SSD", 876.99],
  ];
  const used = [
    ["Lenovo ThinkPad T580 15.6\" i7-8650U 8GB 256GB SSD Win 11 Laptop", 219],
    ["Lenovo ThinkPad T580 i7-8550U 8GB 512GB SSD FHD Windows 11 Pro", 249],
    ["Lenovo ThinkPad T580 Laptop i7 8th Gen 8GB RAM 256GB SSD", 235],
  ];
  const items = [...refurbished, ...used].map(([title, price]) => ebayItem(title, price));
  const result = selectComparables(items, {
    originalWords: "Lenovo Thinkpad T580 Intel Core i7 8th Gen 8GB RAM".split(" "),
    category: "Business Laptops",
    listingTitle: "Lenovo Thinkpad T580 Intel Core i7 8th Gen 8GB RAM No Drive/OS Laptop",
  });
  assert.deepEqual(titles(result).sort(), used.map(([title]) => title).sort());
  assert.equal(result.lowerQuartile, 219);
});

test("the spec-range check leaves single configurations alone", () => {
  for (const title of [
    "Lenovo ThinkPad T580 15.6\" FHD i7-8650U W10 Pro 8-32GB RAM 128GB-2TB SSD",
    "Lenovo ThinkPad T15 G1 16-inch 2020 i7 10th Gen W11 16-32GB RAM 256GB-2TB SSD",
    "Dell Latitude 5490 i5 up to 32GB RAM Win 11",
  ]) assert.ok(CONFIGURABLE_SPEC_RANGE.test(title), title);
  // Real titles from the Dec 10 comparables.
  for (const title of [
    "Lenovo ThinkPad P53s Used 15\" P520 (i7-8665U-16GB-256GB NVMe)",
    "Dell Latitude 5420 - 14\" 1920x1080 - i5-1145G7 - 4GB - 256GB SSD - Win 11 Pro",
    "14\" HP ProBook 640 G4 Laptop i5-8350U 1.70GHz 16GB DDR4 RAM 128GB SSD Win 11 Pro",
    "Dell Precision 5560 | i7-11850H | 16GB RAM 1TB NVMe | A2000 | POOR BATT COS BLEM",
    "Sony Alpha a6000 24.3MP Wi-Fi Black w/ 16-50mm OSS Lens",
    "Lenovo ThinkPad X1 Carbon i7 16GB-512GB SSD",
  ]) assert.ok(!CONFIGURABLE_SPEC_RANGE.test(title), title);
});

test("an original Canon G7 is not priced from G7 X listings", () => {
  // Production, Dec 10 (#1672672): a $82 2006 G7 was valued at $575, two
  // of its five cheapest comparables being the 2014 G7 X.
  const items = [
    ebayItem("Canon Powershot G7 ", 530),
    ebayItem("Canon PowerShot G7 X 20.2MP Compact Camera 4.2x f/1.8 Wi-Fi Black", 530),
    ebayItem("Canon PowerShot G7 Compact Digital Camera, 10.0MP, 6x Zoom, Black, USB", 639),
    ebayItem("Canon PowerShot G7 X Compact Camera Black 4.2x f/1.8-2.8", 650),
    ebayItem("Canon PowerShot G7X Digital Camera Black", 600),
  ];
  const result = selectComparables(items, {
    originalWords: "Canon PowerShot G7 digital camera".split(" "),
    category: "Cameras",
    listingTitle: "Canon PowerShot G7 Digital Camera {10MP} w/o Battery & Charger [parts] #029",
  });
  assert.deepEqual(titles(result), [
    "Canon Powershot G7 ",
    "Canon PowerShot G7 Compact Digital Camera, 10.0MP, 6x Zoom, Black, USB",
  ]);
  // A G7 X listing still matches G7 X comparables.
  assert.equal(isPricierVariant("Canon PowerShot G7X Digital Camera", "Canon PowerShot G7 X 20.2MP"), false);
  assert.equal(isPricierVariant("Canon PowerShot G9 X Mark II", "Canon PowerShot G9 12.1MP"), true);
  // ATH-M50x is its own model word, not "M50" plus X.
  assert.equal(isPricierVariant("Audio-Technica ATH-M50x Headphones", "Audio-Technica ATH-M50x"), false);
});

test("consoles are not priced from their pricier versions", () => {
  const check = (comparable, listing) => isPricierVariant(comparable, listing, "Game Consoles");
  // Real Dec 10 comparables.
  assert.equal(check("Nintendo New 3DS Handheld System | Black | Screen Issue",
    "Nintendo 3DS Handheld Console Blue/Black TESTED WORKING"), true);
  assert.equal(check("Nintendo 3DS XL Red Handheld System", "Nintendo 3DS Flame Red Tested"), true);
  assert.equal(check("Nintendo Classic NES Limited Edition Game Boy Advance SP AGS-001 New Battery",
    "Nintendo Game Boy Advance Console Handheld Clear Glacier Parts Repair"), true);
  assert.equal(check("Nintendo Switch OLED Model White Console", "Nintendo Switch 32GB Gray Console"), true);
  assert.equal(check("Sony PS5 Pro Console 2TB", "Sony PS5 Disc Console"), true);
  // The same version, or a cheaper one, still counts.
  assert.equal(check("Nintendo New 3DS XL Black", "New Nintendo 3DS XL Galaxy"), false);
  assert.equal(check("Nintendo 2DS Launch Edition 4GB White & Red Handheld System",
    "New Nintendo 2DS XL Handheld System - Black/Blue JAN-001"), false);
  assert.equal(check("Nintendo Game Boy Advance SP AGS-101", "Game Boy Advance SP Silver"), false);
  assert.equal(check("Nintendo Switch OLED White", "Nintendo Switch OLED Model"), false);
  // Only consoles: "Pro" and "XL" mean other things elsewhere.
  assert.equal(isPricierVariant("Sony PS5 Pro Console", "Sony PS5 Disc Console", "Cameras"), false);
});

test("the cheaper price cluster prices the item when the comparables split", () => {
  // Production, Dec 6 (#1665504): Rebel T6 bodies at $165-185, then
  // $317-340 listings. The whole set was too spread out to price.
  const items = [165, 175, 185, 316.95, 339.95, 339.95].map((price, i) =>
    ebayItem(`Canon EOS Rebel T6 18.0MP Digital SLR Camera Body ${i}`, price));
  const result = selectComparables(items, {
    originalWords: "Canon EOS Rebel T6 DSLR body".split(" "),
    category: "Cameras",
  });
  assert.deepEqual(result.prices, [165, 175, 185]);
  assert.equal(result.lowConfidence, false);
  assert.equal(result.conservativeResale, 148.5);
  assert.equal(result.priceCluster.rescuedLowConfidence, true);
  assert.equal(result.priceCluster.pricierCount, 3);
  assert.equal(result.marketLowerQuartile, 175);
  assert.equal(getPriceClusterBuyBlock(result),
    "asking prices split into two groups (3 up to $185, 3 from $317); priced from the cheaper group, so confirm this unit matches those before buying");
  assert.equal(getPriceClusterNote(result), "", "said once, in the BUY block");
  assert.match(getPriceClusterNote({ priceCluster: { ...result.priceCluster, rescuedLowConfidence: false } }),
    /^ Comparables split into two price groups \(3 up to \$185, 3 from \$317\); priced from the cheaper group\. The pricier ones/);
});

test("a cluster lowers the estimate but never raises it", () => {
  // Production, Dec 1 (#1652532): PSPs at $96-117, then $190-245.
  const items = [96, 96, 100, 117.38, 117.38, 117.38, 117.38, 189.99, 200, 245].map((price, i) =>
    ebayItem(`Sony PSP 3001 Handheld Console Black ${i}`, price));
  const result = selectComparables(items, {
    originalWords: "Sony PSP 3001 handheld console".split(" "),
    category: "Game Consoles",
  });
  assert.equal(result.lowerQuartile, 96);
  assert.equal(result.marketLowerQuartile, 100);
  assert.equal(getPriceClusterBuyBlock(result), null, "a priceable set that only got cheaper keeps BUY open");

  // Random sets: the picked lower quartile is never above the full set's.
  let seed = 7;
  const random = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let run = 0; run < 500; run++) {
    const prices = Array.from({ length: 3 + Math.floor(random() * 15) }, () =>
      Math.round((80 + random() * (random() < 0.5 ? 60 : 600)) * 100) / 100);
    const set = selectComparables(prices.map((price, i) =>
      ebayItem(`Sony PSP 3001 Handheld Console ${i}`, price)), {
      originalWords: "Sony PSP 3001 handheld console".split(" "),
      category: "Game Consoles",
    });
    if (!set.priceCluster || set.priceCluster.rescuedLowConfidence) continue;
    assert.ok(set.lowerQuartile < set.marketLowerQuartile, JSON.stringify(prices));
  }
});

test("small or stray cheap groups do not set the price", () => {
  // One cheap listing under a tight group: not a cluster.
  assert.equal(getCheaperPriceCluster(sorted([45, 80, 80, 90, 91.35, 91.35])), null);
  // Two cheap ones: still too few (Nintendo DSi, Dec 1).
  assert.equal(getCheaperPriceCluster(sorted([52, 57.49, 95.68, 125])), null);
  // Three stray cheap listings under 20 real ones: under a quarter.
  const many = [25, 26, 27, ...Array.from({ length: 20 }, (_, i) => 60 + i)];
  assert.equal(getCheaperPriceCluster(sorted(many)), null);
  // No jump at all.
  assert.equal(getCheaperPriceCluster(sorted([100, 120, 140, 160, 190])), null);
  assert.deepEqual(getCheaperPriceCluster(sorted([82, 94.98, 100, 160.94, 199, 231])).items.length, 3);
});

test("scam checks keep comparing against every comparable", () => {
  const comps = { prices: [165, 175, 185], marketLowerQuartile: 300 };
  assert.equal(getScamReferenceLowerQuartile(comps), 300);
  assert.match(getTooCheapReason(120, comps), /under half of what working ones ask \(\$300\.00\+\)/);
  assert.equal(getTooCheapReason(120, { prices: [165, 175, 185] }), null);
  assert.equal(getScamReferenceLowerQuartile({ prices: [1, 2] , marketLowerQuartile: 300 }), 0, "needs 3+ comps");
  const scam = getScamCheck({
    listing: { title: "Canon EOS Rebel T6", category: "Cameras", total_buy_cost: 150, source: "ebay" },
    details: { returnsAccepted: false, seller: { feedbackScore: 2 }, fullDescription: "Canon EOS Rebel T6 body, works." },
    comps,
    isFlip: true,
  });
  assert.ok(scam.flags.some((flag) => /priced at 50% of what working ones ask/.test(flag)), JSON.stringify(scam.flags));
});

test("analysis wiring: BUY block, explanation note, no rate learning from a cluster", () => {
  const source = readFileSync(new URL("../src/index.js", import.meta.url), "utf8");
  assert.match(source, /if \(!referenceRejected && !comps\.priceCluster && isCalibrationReference\(modelResale\)\)/);
  assert.match(source, /const priceClusterBuyBlock = getPriceClusterBuyBlock\(comps\);\s+if \(priceClusterBuyBlock\) buyBlockedBy\.push\(priceClusterBuyBlock\);/);
  assert.match(source, /comparablePriceCluster: comps\.priceCluster \|\| null/);
  assert.match(source, /getPriceClusterNote\(comps\)/);
});

test("review fixes: model-then-storage titles are not spec ranges", () => {
  for (const title of [
    "Sony PlayStation 4 - 500GB Jet Black Console",
    "Sony PlayStation 5 - 825GB Disc Edition",
    "Microsoft Surface Pro 7 - 128GB i5 8GB",
    "Microsoft Surface Laptop 3 - 256GB",
    "ThinkPad T480 i5 16GB 512GB - 1TB HDD",
  ]) assert.ok(!CONFIGURABLE_SPEC_RANGE.test(title), title);
  assert.ok(CONFIGURABLE_SPEC_RANGE.test("ThinkPad T480 i5 8-32GB RAM 256GB to 2TB SSD"));
});

test("review fixes: console variant false positives", () => {
  const check = (comparable, listing) => isPricierVariant(comparable, listing, "Game Consoles");
  assert.equal(check("Nintendo Switch V2 Console - Not OLED - Gray", "Nintendo Switch 32GB Gray Console"), false);
  assert.equal(check("New Nintendo 2DS XL Black Turquoise", "Nintendo 2DS XL Purple"), false);
  assert.equal(check("Sony PS4 Slim 1TB with PS4 Pro controller", "Sony PS4 Slim 500GB"), false);
});

test("review fixes: one stray cheap listing does not hide the used group", () => {
  const prices = [150, 250, 260, 270, 280, 700, 720, 750, 780, 800];
  assert.equal(getCheaperPriceCluster(sorted(prices)).items.length, 5);
});

test("review fixes: the cheaper group never counts more comparables than the full set", () => {
  // Money-math reviewer's case: the full-set trim drops $78 (7 left), the
  // cheaper group kept it (8), opening the 8-comparable BUY path.
  const prices = [78, 105, 116, 117, 133, 151, 191, 195, 353, 376, 387, 508];
  const result = selectComparables(prices.map((price, i) =>
    ebayItem(`Nintendo Switch Lite HDH-001 Console Gray ${i}`, price)), {
    originalWords: "Nintendo Switch Lite HDH-001 console".split(" "),
    category: "Game Consoles",
  });
  assert.ok(result.priceCluster);
  assert.ok(result.count <= 7, `count ${result.count}`);
});

test("review fixes: a nicer-version listing is not priced from the older model's group", () => {
  // Product reviewer's cases: today's math is kept.
  const g7x = [
    ...[95, 100, 110, 120].map((p, i) => ebayItem(`Canon PowerShot G7 10MP Digital Camera ${i}`, p)),
    ...[260, 270, 280, 290, 299].map((p, i) => ebayItem(`Canon PowerShot G7 X 20.2MP Camera ${i}`, p)),
  ];
  const camera = selectComparables(g7x, {
    originalWords: "Canon PowerShot G7 X 20.2MP".split(" "),
    category: "Cameras",
    listingTitle: "Canon PowerShot G7 X 20.2MP lens error",
  });
  assert.equal(camera.priceCluster, null);
  const xl = [
    ...[105, 110, 115, 120, 129].map((p, i) => ebayItem(`Nintendo 3DS XL Red Console ${i}`, p)),
    ...[210, 220, 230, 240, 250, 260, 270, 280, 285, 290, 295, 295].map((p, i) =>
      ebayItem(`New Nintendo 3DS XL Black Console ${i}`, p)),
  ];
  const console3ds = selectComparables(xl, {
    originalWords: "New Nintendo 3DS XL console".split(" "),
    category: "Game Consoles",
    listingTitle: "New Nintendo 3DS XL broken hinge",
  });
  assert.equal(console3ds.priceCluster, null);
});
