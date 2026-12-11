import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  getBuyBudget,
  getSpendLimit,
  isStretchCost,
  getMaxItemPrice,
  getBestOfferCeiling,
  isAffordable,
  isOfferDeal,
  getDecisionThresholds,
  solveMaxBid,
  computeDealMath,
  buildDiscordDealPayload,
} from "../src/index.js";
import { dealNotification } from "../src/push.js";
import { renderDashboard } from "../src/dashboard.js";

const env = { BUY_BUDGET_USD: "150", BUY_STRETCH_USD: "300" };

test("production config stretches to $300", () => {
  assert.match(readFileSync(new URL("../wrangler.jsonc", import.meta.url), "utf8"), /"BUY_STRETCH_USD":\s*"300"/);
});

test("without a stretch setting nothing changes", () => {
  const plain = { BUY_BUDGET_USD: "150" };
  assert.equal(getSpendLimit(plain), 150);
  assert.equal(getSpendLimit({ BUY_BUDGET_USD: "150", BUY_STRETCH_USD: "100" }), 150, "a stretch below the budget is ignored");
  assert.equal(getSpendLimit({ BUY_BUDGET_USD: "150", BUY_STRETCH_USD: "abc" }), 150);
  assert.equal(isAffordable(151, plain), false);
});

test("the stretch limit widens what is affordable and searched", () => {
  assert.equal(getBuyBudget(env), 150);
  assert.equal(getSpendLimit(env), 300);
  assert.equal(getMaxItemPrice(env), 283);
  assert.equal(getBestOfferCeiling(env), 352.94, "an 85% opening offer must fit the $300 limit");
  assert.equal(getBestOfferCeiling({ BUY_BUDGET_USD: "150" }), 210, "unchanged without a stretch");
  assert.equal(isAffordable(240, env), true);
  assert.equal(isAffordable(301, env), false);
  assert.equal(isOfferDeal(240, env, true), true, "over the usual budget, an offer can bring it down");
  assert.equal(isOfferDeal(140, env, true), false);
  assert.equal(isOfferDeal(350, env, true), true);
  assert.equal(isStretchCost(150, env), false);
  assert.equal(isStretchCost(150.01, env), true);
});

test("a stretch buy needs $75 profit and never an easier return than the usual bar", () => {
  const expected = {
    "Business Laptops": [75, 50], Cameras: [75, 50], Headphones: [75, 45], "Game Consoles": [75, 45], Earbuds: [75, 45],
  };
  for (const [category, [profit, roi]] of Object.entries(expected)) {
    const bar = getDecisionThresholds(category, 150, 200);
    assert.deepEqual([bar.buyProfit, bar.buyRoi, bar.watchProfit], [profit, roi, 50], category);
    const usual = getDecisionThresholds(category, 150, 149);
    for (const key of ["buyProfit", "buyRoi", "watchProfit", "watchRoi"]) {
      assert.ok(bar[key] >= usual[key], `${category} ${key}: $151 is never easier than $149`);
    }
  }
  assert.equal(getDecisionThresholds("Cameras", 150, 150).buyProfit, 50, "at the budget, the usual bar");
  assert.equal(getDecisionThresholds("Cameras", 150, 60).buyProfit, 25, "cheap items keep their bar");
  assert.equal(getDecisionThresholds("Cameras", 50, 280).buyProfit, 75, "a small or missing budget still gets the stretch bar");
  assert.equal(getDecisionThresholds("Cameras", 50, 40).buyProfit, 25);
});

test("max bids above the budget must clear the stretch bar", () => {
  const math = {
    ebayResale: 420, localResaleRate: 0.85, partsCost: 0, successProbability: 90,
    outboundShipping: 15, packingCost: 5,
  };
  const bid = solveMaxBid({ ...math, inboundShipping: 0, budget: 300, buyBudget: 150, category: "Cameras" });
  const allIn = Math.round(bid * 1.06 * 100) / 100;
  assert.ok(allIn <= 300);
  const deal = computeDealMath({ ...math, purchaseCost: allIn });
  const bar = getDecisionThresholds("Cameras", 150, allIn);
  assert.ok(deal.estimatedProfit >= bar.buyProfit && deal.roiPercent >= bar.buyRoi, JSON.stringify({ bid, deal, bar }));
  if (allIn > 150) assert.equal(bar.buyProfit, 75);
  const capped = solveMaxBid({ ...math, inboundShipping: 0, budget: 150, buyBudget: 150, category: "Cameras" });
  assert.ok(capped * 1.06 <= 150, "without a stretch the bid stays in the usual budget");
});

test("stretch buys are labelled on alerts and the dashboard", () => {
  const listing = {
    id: 1, title: "Canon EOS R", recommendation: "BUY", deal_type: "flip", price: 220,
    total_buy_cost: 233.2, estimated_profit: 90, item_url: "https://www.ebay.com/itm/1",
    reasoning: JSON.stringify({ stretchBuy: { usualBudget: 150, spend: 233.2 } }),
  };
  assert.match(dealNotification(listing).message.body, /stretch buy: up to \$233\.20 all-in \(usual \$150\.00\)/);
  assert.doesNotMatch(dealNotification({ ...listing, reasoning: "{}" }).message.body, /stretch/);
  const embed = buildDiscordDealPayload(listing).embeds[0];
  assert.ok(embed.fields.some((field) => field.name === "Stretch buy" && /\$233\.20/.test(field.value)));
  const page = renderDashboard(150, 300);
  assert.match(page, /is a stretch buy and needs at least \$75 profit/);
  assert.match(page, /function stretchTag/);
  assert.doesNotMatch(renderDashboard(150), /is a stretch buy/);
});
