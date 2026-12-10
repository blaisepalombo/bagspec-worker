import { test } from "node:test";
import assert from "node:assert/strict";
import {
  computeDealMath,
  getAuctionMaxBid,
  getDecisionThresholds,
  solveMaxBid,
} from "../src/index.js";

const TAX = 1.06;
const camera = {
  ebayResale: 220,
  localResaleRate: 0.8,
  partsCost: 0,
  successProbability: 70,
  outboundShipping: 15,
  packingCost: 5,
  inboundShipping: 10,
  budget: 150,
  category: "Cameras",
};

function clearsOwnBar(bid, deal = camera) {
  const allIn = Math.round((bid + deal.inboundShipping) * TAX * 100) / 100;
  const math = computeDealMath({ ...deal, purchaseCost: allIn });
  const bar = getDecisionThresholds(deal.category, deal.budget, allIn);
  return math.estimatedProfit >= bar.buyProfit && math.roiPercent >= bar.buyRoi;
}

test("the deal math matches the analysis formulas", () => {
  const math = computeDealMath({ ...camera, purchaseCost: 50 });
  assert.equal(math.ebayFee, 30.32, "13.6% + $0.40");
  assert.equal(math.riskReserve, 5.25, "30% failure x $50 x 0.35");
  assert.equal(math.ebayProfit, 114.43);
  assert.equal(math.localProfit, 115.75);
  assert.equal(math.recommendedChannel, "Local", "eBay must beat local by more than $10");
  assert.equal(math.roiPercent, 192.92, "$115.75 on $60 invested");
});

test("the max bid clears the BUY bar at its own cost, and one dollar more does not", () => {
  const bid = solveMaxBid(camera);
  assert.ok(clearsOwnBar(bid), `bid ${bid} must clear its own bar`);
  assert.ok(!clearsOwnBar(bid + 1), `bid ${bid + 1} must not`);
});

test("sizing at today's cheap bid overshot; the solver does not", () => {
  // Real case (Dec 1 audit): a $30 camera bid was sized with the cheap-item
  // bar ($25 profit, 50% return) and a $5 reserve, though the max bid
  // itself costs over $75, where the bar is $50 profit.
  const deal = { ...camera, ebayResale: 175 };
  const atToday = computeDealMath({ ...deal, purchaseCost: (30 + deal.inboundShipping) * TAX });
  const cheapBar = getDecisionThresholds(deal.category, deal.budget, 40 * TAX);
  const old = getAuctionMaxBid({
    netForBuyAndProfit: atToday.localResale - deal.partsCost - atToday.riskReserve - 5,
    otherInvestment: deal.partsCost + deal.packingCost + 5,
    buyProfit: cheapBar.buyProfit,
    buyRoi: cheapBar.buyRoi,
    inboundShipping: deal.inboundShipping,
    budget: deal.budget,
  });
  assert.ok(!clearsOwnBar(old, deal), `old max bid $${old} fails the bar at its own cost`);
  const solved = solveMaxBid(deal);
  assert.ok(solved < old, `solved $${solved} is lower than old $${old}`);
  assert.ok(clearsOwnBar(solved, deal));
});

test("no bid works when even $0 can't make the bar", () => {
  assert.equal(solveMaxBid({ ...camera, ebayResale: 40 }), 0);
});

test("the max bid never exceeds the budget", () => {
  const bid = solveMaxBid({ ...camera, ebayResale: 2000 });
  assert.ok((bid + camera.inboundShipping) * TAX <= camera.budget);
  assert.ok((bid + 1 + camera.inboundShipping) * TAX > camera.budget);
});
