import test from "node:test";
import assert from "node:assert/strict";
import { getDescriptionModelQuery, selectComparables, cleanComparableWords } from "../src/index.js";

test("a vague Facebook title takes the model number from the description", () => {
  assert.equal(
    getDescriptionModelQuery(
      "Sony Noise Canceling Headphones",
      "Sony WH-XB910N ANC headphones, includes all original accessories, 3.5 mm aux cable, USB C charging cable, and the official hardshell case. $65 OBO"
    ),
    "Sony WH-XB910N Noise Canceling Headphones"
  );
});

test("a title that already names a model is left alone", () => {
  assert.equal(getDescriptionModelQuery("Sony WH-1000XM4 headphones", "Sony WH-1000XM5 case"), null);
});

test("no model in the description gives no query", () => {
  assert.equal(getDescriptionModelQuery("Bose headphones", "Work great, 3.5mm cable, 20 hours battery, USB-C"), null);
  assert.equal(getDescriptionModelQuery("Bose headphones", ""), null);
});

test("models of other items are ignored", () => {
  assert.equal(getDescriptionModelQuery("Sony headphones", "Great for gaming, works with PS5 and Xbox"), null);
  assert.equal(getDescriptionModelQuery("Sony headphones", "Sounds better than Bose QC45"), null);
  assert.equal(getDescriptionModelQuery("Sony headphones", "Comes with a case for WH-1000XM4"), null);
});

test("a model under a different brand is ignored", () => {
  assert.equal(getDescriptionModelQuery("Sony headphones", "Bought these after my Bose QC35 broke"), null);
});

test("several models: only the one next to a brand counts", () => {
  assert.equal(
    getDescriptionModelQuery("Headphones", "Sony WH-1000XM4. Tested with an iPhone and a Pixel 7a, also an LG C1 tv"),
    "Sony WH-1000XM4 Headphones"
  );
  assert.equal(getDescriptionModelQuery("Headphones", "Maybe WH1000XM4 or WH1000XM3, not sure"), null);
});

test("a model the seller only mentions is not the item", () => {
  assert.equal(getDescriptionModelQuery("Sony Headphones", "Similar to the WH-1000XM5, great sound"), null);
  assert.equal(getDescriptionModelQuery("Sony Headphones", "My son got the XM5 so selling these"), null);
  assert.equal(getDescriptionModelQuery("Gaming Headset", "Works on PS5 and PC"), null);
  assert.equal(getDescriptionModelQuery("DJI Drone", "Mavic Air 2 with DJI RC-N1 controller"), null);
});

test("AirPods titles keep generation matching", () => {
  assert.equal(getDescriptionModelQuery("AirPods Pro", "Apple A2698 2nd gen, works great"), null);
});

test("words that make it a different product are kept", () => {
  assert.equal(getDescriptionModelQuery("Canon Camera", "Canon 5D Mark II body, shutter count 20k"), "Canon 5D Mark II Camera");
  assert.equal(getDescriptionModelQuery("Samsung Phone", "Samsung S21 Ultra 128GB unlocked"), "Samsung S21 Ultra Phone");
});

test("a model under a brand BagSpec doesn't list is ignored", () => {
  assert.equal(getDescriptionModelQuery("Bose Speaker", "B&O A1 speaker, works"), null);
});

test("the same model written twice is still one model", () => {
  assert.equal(
    getDescriptionModelQuery("Bose headphones", "Bose QC45. QC45 works perfectly"),
    "Bose QC45 headphones"
  );
});

test("the description model filters out cheap different-model comparables", () => {
  const query = "Sony WH-XB910N Noise Canceling Headphones";
  const item = (title, price) => ({
    itemId: title, title, condition: "Used", buyingOptions: ["FIXED_PRICE"],
    price: { value: String(price) }, shippingOptions: [{ shippingCost: { value: "0" } }],
  });
  const result = selectComparables([
    item("Sony WH-CH510 Wireless On-Ear Bluetooth Headphones - Black", 21.89),
    item("Sony MDR-ZX110 ZX Series Stereo Wired On-Ear Headphones", 21.99),
    item("Sony WH-XB910N Extra Bass Noise Canceling Headphones Black", 70),
    item("Sony WHXB910N Wireless Headphones Blue", 75),
    item("Sony WH-XB910N Bluetooth Headphones", 68),
  ], { originalWords: cleanComparableWords(query), category: "Headphones", listingTitle: "Sony Noise Canceling Headphones" });
  assert.equal(result.count, 3);
  assert.ok(result.prices.every((price) => price >= 60), JSON.stringify(result.prices));
});
