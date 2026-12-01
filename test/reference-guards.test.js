import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getReferenceRejectReason,
  matchModelResale,
  summarizeSoldEvidence,
} from "../src/index.js";

// The only BUY BagSpec ever made: a $64 "AirPods Max ... one of one",
// unlocked by a $233.99 sold price when working pairs asked from $200.
test("a sold price above what working units ask is ignored", () => {
  const comps = { prices: [150, 200, 205, 210, 220, 230, 240, 260] };
  assert.match(getReferenceRejectReason({ resale: 233.99 }, comps), /above what working ones ask/);
  assert.equal(getReferenceRejectReason({ resale: 180 }, comps), null);
  assert.equal(getReferenceRejectReason(null, comps), null);
  assert.equal(getReferenceRejectReason({ resale: 999 }, { prices: [100, 120] }), null, "too few comps to judge");
});

test("one refurbisher's listing cannot set a sold price", () => {
  // The 2DS XL "sold" at $315 from a single multi-unit listing.
  assert.equal(summarizeSoldEvidence([{ total: 350, sold: 1, seller: "refurbco" }]).soldPrice, null);
  // Five sales, but all from two sellers.
  assert.equal(summarizeSoldEvidence([
    { total: 100, sold: 3, seller: "a" }, { total: 110, sold: 2, seller: "b" },
  ]).soldPrice, null);
});

test("sales from several sellers give a sales-weighted lower quartile", () => {
  const result = summarizeSoldEvidence([
    { total: 140, sold: 1, seller: "c" }, { total: 100, sold: 2, seller: "a" },
    { total: 120, sold: 1, seller: "b" }, { total: 130, sold: 1, seller: "d" },
  ]);
  assert.equal(result.salesCount, 5);
  assert.equal(result.sellers, 4);
  assert.equal(result.soldPrice, 90, "lower quartile $100 x 0.9");
});

test("accessories, fakes and other products don't get a device's price", () => {
  for (const [title, category] of [
    ["PlayStation Portal Remote Player for PS5", "Game Consoles"],
    ["Disc Drive for PS5 Slim", "Game Consoles"],
    ["Xbox Series X Digital Edition 1TB", "Game Consoles"],
    ["Xbox One S All Digital Edition", "Game Consoles"],
    ["Xbox One Kinect Sensor Bar", "Game Consoles"],
    ["Bose QC45 charging cable", "Headphones"],
    ["Nintendo Switch Lite shell replacement", "Game Consoles"],
    ["HP ZBook 15 G5 i7-8850H", "Business Laptops"],
    ["Sony WH-1000XM5 Replica headphones", "Headphones"],
  ]) {
    assert.equal(matchModelResale(title, category), null, title);
  }
});

test("ordinary listings still match their model", () => {
  for (const [title, category, model] of [
    ["Xbox One S 1TB with cables and controller", "Game Consoles", "Xbox One S"],
    ["Xbox One 500GB Console", "Game Consoles", "Xbox One"],
    ["Sony WH-1000XM4 Wireless Headphones Black", "Headphones", "Sony WH-1000XM4"],
    ["Nintendo Switch Lite Turquoise for parts", "Game Consoles", "Nintendo Switch Lite"],
    ["PlayStation 5 Disc Console", "Game Consoles", "PlayStation 5"],
    // Repair titles the review found losing their reference on the first draft.
    ["ThinkPad T480 shell cracked", "Business Laptops", "ThinkPad T480"],
    ["HP EliteBook 840 G5 cracked housing", "Business Laptops", "HP EliteBook 840 G5"],
    ["PS5 disc drive not working", "Game Consoles", "PlayStation 5"],
    ["PS4 Pro no power cord", "Game Consoles", "PlayStation 4 Pro"],
    ["Xbox One X 1TB replacement controller included", "Game Consoles", "Xbox One X"],
    ["Sony WH-1000XM4 replacement ear pads", "Headphones", "Sony WH-1000XM4"],
    ["Bose QuietComfort 45 headphones AAA condition", "Headphones", "Bose QuietComfort 45"],
  ]) {
    assert.equal(matchModelResale(title, category)?.model, model, title);
  }
});
