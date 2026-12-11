// Verification panel: independent Claude reviewers check every deal that
// passes BagSpec's math before it can be shown as WATCH or BUY.
//
// Each reviewer answers one narrow question, sees the listing photos where
// they matter, and can veto on its own:
//   identity - is this the complete device the title names (not cords, a
//              shell, one earbud, a box)?
//   price    - do the comparables match, and what does it really sell for?
//              (verifyDealWithClaude in claude.js)
//   fault    - given the price, description and photos, what is most likely
//              wrong and what will the repair really cost? (not for flips)
//   scam     - fake, stolen, bait or not as described?
//
// Safety rule, as in claude.js: nothing here throws. A reviewer that fails
// is "failed", and a panel with a failure can never approve a BUY.
import { CLAUDE_MODEL, estimateCostUsd, verifyDealWithClaude } from "./claude.js";

export const PANEL_MODEL = CLAUDE_MODEL;
// A veto this confident drops the deal to PASS; a weaker one only blocks BUY.
export const PANEL_VETO_CONFIDENCE = 60;
export const PANEL_MAX_PHOTOS = 4;
const MAX_DESCRIPTION_CHARS = 2500;

const VOTE_PROPERTIES = {
  verdict: { type: "string", enum: ["approve", "veto"] },
  confidence: { type: "integer" },
  reason: { type: "string" },
};

const SHARED_RULES = `You are one reviewer on a panel that checks used-electronics deals for a reseller in Rexburg, Idaho, who buys on eBay or locally on Facebook Marketplace and fixes or resells the items. A wrong approval costs them real money; a missed deal costs nothing. Other reviewers check the other questions, so judge only yours. Use only what is in the listing and photos; never invent facts. confidence is 0-100 that your verdict is right. Write reason in one or two plain sentences.`;

export const IDENTITY_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ...VOTE_PROPERTIES,
    whatIsForSale: { type: "string" },
    completeDevice: { type: "boolean" },
    missingMajorParts: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "confidence", "reason", "whatIsForSale", "completeDevice", "missingMajorParts"],
};

const IDENTITY_PROMPT = `${SHARED_RULES}

Your question: is the thing for sale the complete device the title names, so it can be priced against working units of that device?

Veto when the listing is only accessories, cords, a manual, a box, a case, a charger, a battery, a lens cap or strap; an empty chassis, shell, housing, board or screen; a single earbud, one side, one Joy-Con or a remote; a lens without the camera or a camera body sold as a kit; a photo of the item; or anything where a part that makes up much of the value is missing and not reflected in the title (for example a laptop with no screen, a console with no motherboard, a camera with no lens mount). A missing drive, RAM, battery or charger is normal for repair listings and is not a reason to veto. Look at the photos: they often show what is really included.

When bagspecPricedItAs is given, BagSpec priced the listing as that model. Veto when the title, description and photos do not support that exact model and generation (for example a model the seller only mentions, or an older version).

whatIsForSale: a few words for what the buyer actually receives.`;

export const FAULT_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ...VOTE_PROPERTIES,
    likelyFault: { type: "string" },
    worstLikelyFault: { type: "string" },
    realisticRepairCost: { type: "number" },
    repairSuccessProbability: { type: "integer" },
    needsSoldering: { type: "boolean" },
  },
  required: ["verdict", "confidence", "reason", "likelyFault", "worstLikelyFault",
    "realisticRepairCost", "repairSuccessProbability", "needsSoldering"],
};

const FAULT_PROMPT = `${SHARED_RULES}

Your question: what is most likely wrong with this item, and can a beginner with basic tools (screwdrivers, spudgers, thermal paste, no soldering) fix it for the cost BagSpec assumed?

Be skeptical. Sellers who know the fault often leave it out. A "for parts" listing with no stated fault, "untested", or "powers on" with nothing else, priced at a small fraction of a working unit, usually has a serious fault (for cameras: shutter, lens error, sensor or board; for laptops: board or no power; for consoles: disc drive, overheating or board). Look at the photos for cracks, error messages, missing screws, corrosion, bent pins and damaged lenses. A damaged lens on a compact camera usually means a new lens unit, which often costs more than the camera is worth.

realisticRepairCost: US dollars for parts and supplies for the fault you think is most likely (not the best case). repairSuccessProbability: 0-100 for this beginner. Veto when the likely repair needs soldering or board work, when your repair cost leaves no room for profit, or when success is under 50%.`;

export const SCAM_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    ...VOTE_PROPERTIES,
    redFlags: { type: "array", items: { type: "string" } },
  },
  required: ["verdict", "confidence", "reason", "redFlags"],
};

const SCAM_PROMPT = `${SHARED_RULES}

Your question: is this listing likely fake, a replica, stolen, bait, or not as described?

Signs: a price far below what genuine units sell for (the comparables' prices are given), especially for often-faked items (AirPods, Beats, Bose, Sony headphones, Apple products, branded chargers); stock or catalog photos instead of the real item; photos that do not match the title; "replica", "1:1", "AAA", "one of one", "read description" with nothing to read; a description that only repeats the title; a new seller with no feedback; no returns together with other signs; on eBay listings, asking to pay or talk outside eBay (on Facebook Marketplace, cash or Venmo at pickup and messaging the seller are normal); locked devices (iCloud, activation, BIOS, account locks). Private sellers who simply take no returns are normal on their own.

Earbuds (AirPods, Beats, Galaxy Buds, Sony, Bose) are the most-faked electronics, and a fake looks, pairs and plays like the real thing. For earbuds, veto when the price is under about 60% of the comparables without a clear, believable reason (a missing case; a "needs reset" or missing cable is not one), when several "new" or "sealed" units are offered, when the photos are only stock images or the sealed box, or when the photos show fake signs you can see, such as blurry or misaligned printing, or a charging port that does not match the generation named in the title.`;

export function photoUrls(details = {}, fallbackImageUrl = null) {
  const urls = Array.isArray(details.imageUrls) && details.imageUrls.length
    ? details.imageUrls
    : [fallbackImageUrl];
  return [...new Set(urls.filter((url) => typeof url === "string" && /^https:\/\//.test(url)))]
    .slice(0, PANEL_MAX_PHOTOS)
    // eBay serves the same photo at several sizes; 500px keeps tokens low.
    .map((url) => url.replace(/\/s-l\d+\.(jpg|jpeg|png|webp)/i, "/s-l500.$1"));
}

function describe(context) {
  const listing = context.listing || {};
  const details = listing.details || {};
  const description = [details.shortDescription, details.conditionDescription, details.fullDescription]
    .filter(Boolean).join("\n").replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  return {
    title: listing.title,
    dealType: listing.dealType,
    category: listing.category,
    condition: listing.condition,
    price: listing.price,
    totalBuyCost: context.purchaseCost,
    itemSpecifics: details.itemSpecifics || {},
    marketplace: details.source === "facebook"
      ? `Facebook Marketplace, local pickup${details.pickup?.distanceMiles != null ? ` ${details.pickup.distanceMiles} mi away` : ""}; BagSpec assumes the buyer meets the seller, tests it and pays at pickup (veto if the listing says it ships or wants payment first)${details.croppedPhotos ? "; photos are square crops of the middle and may hide the edges" : ""}`
      : "eBay",
    returnsAccepted: details.returnsAccepted ?? null,
    seller: details.seller || null,
    photoCount: details.imageCount ?? null,
    bagspecWarningSigns: listing.scamFlags || [],
    description: description.slice(0, MAX_DESCRIPTION_CHARS),
  };
}

function textOf(message) {
  return (message?.content || [])
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("");
}

function validateVote(value, schema) {
  if (!value || typeof value !== "object") throw new Error("vote is not an object");
  for (const key of schema.required) {
    if (!(key in value)) throw new Error(`vote is missing ${key}`);
  }
  if (value.verdict !== "approve" && value.verdict !== "veto") throw new Error("verdict must be approve or veto");
  if (!Number.isInteger(value.confidence) || value.confidence < 0 || value.confidence > 100) {
    throw new Error("confidence must be an integer from 0 to 100");
  }
  if (typeof value.reason !== "string" || !value.reason.trim()) throw new Error("reason is empty");
  for (const [key, spec] of Object.entries(schema.properties)) {
    if (spec.type === "number" && !(typeof value[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0)) {
      throw new Error(`${key} must be a non-negative number`);
    }
  }
  return value;
}

// One reviewer call. Photos are sent as URLs; if Anthropic cannot fetch
// them (400), the reviewer is retried once without photos.
export async function askReviewer(client, { name, system, schema, payload, photos = [] }) {
  const usage = { input: 0, output: 0 };
  const call = async (withPhotos) => {
    const content = [
      ...(withPhotos ? photos.map((url) => ({ type: "image", source: { type: "url", url } })) : []),
      { type: "text", text: JSON.stringify(payload) },
    ];
    const message = await client.messages.create({
      model: PANEL_MODEL,
      max_tokens: 1500,
      system,
      output_config: { effort: "low", format: { type: "json_schema", schema } },
      messages: [{ role: "user", content }],
    });
    usage.input += Number(message?.usage?.input_tokens || 0);
    usage.output += Number(message?.usage?.output_tokens || 0);
    return message;
  };

  let photosUsed = photos.length > 0;
  try {
    let message;
    try {
      message = await call(photosUsed);
    } catch (error) {
      if (!photosUsed || error?.status !== 400) throw error;
      photosUsed = false;
      message = await call(false);
    }
    if (message?.stop_reason !== "end_turn") {
      throw new Error(`did not finish (${message?.stop_reason || "no response"})`);
    }
    const vote = validateVote(JSON.parse(textOf(message)), schema);
    // Photos were sent but could not be loaded (an expired Facebook
    // photo link, or a host that refuses the fetch).
    const photosDropped = photos.length > 0 && !photosUsed;
    return { reviewer: name, status: "done", photosUsed, photosDropped, ...vote, usage };
  } catch (error) {
    return {
      reviewer: name,
      status: "failed",
      verdict: "veto",
      confidence: 0,
      reason: `${name} check failed: ${String(error?.message || error).slice(0, 160)}`,
      photosUsed,
      usage,
    };
  }
}

// The price reviewer reuses the BUY check: it already matches comparables
// and recomputes profit after fees.
async function askPriceReviewer(client, context, thresholds) {
  const verdict = await verifyDealWithClaude(client, context, { minimumProfit: thresholds.buyProfit });
  const failed = verdict.failed !== false;
  const tooLittle = !failed && verdict.estimatedProfitAfterFees < thresholds.watchProfit;
  const vetoed = failed || verdict.clearMismatch || tooLittle;
  return {
    reviewer: "price",
    status: failed ? "failed" : "done",
    verdict: vetoed ? "veto" : "approve",
    // A clear mismatch or too-small profit is a confident veto.
    confidence: failed ? 0 : verdict.confidence,
    reason: verdict.reason,
    realisticResale: failed ? null : verdict.estimatedResale,
    profitAfterFees: failed ? null : verdict.estimatedProfitAfterFees,
    matchingCompCount: verdict.matchingCompCount,
    approvedForBuy: verdict.approved,
    redFlags: verdict.redFlags,
    usage: verdict.usage || { input: 0, output: 0 },
  };
}

// Re-run BagSpec's profit with the panel's resale and repair numbers. Lower
// resale loses the eBay fee share or the local rate; a dearer repair costs
// the difference.
export function adjustProfit(math, { realisticResale = null, realisticRepairCost = null } = {}) {
  const resaleDrop = realisticResale === null ? 0 : Math.max(0, math.ebayResale - realisticResale);
  const repairRise = realisticRepairCost === null ? 0 : Math.max(0, realisticRepairCost - math.partsCost);
  const ebayProfit = math.ebayProfit - resaleDrop * (1 - 0.136) - repairRise;
  const localProfit = math.localProfit - resaleDrop * math.localResaleRate - repairRise;
  // Each channel's profit is judged on its own investment: eBay's includes
  // outbound shipping, so its profit over the cheaper local investment
  // overstated the return and let a deal under the bar say BUY.
  const useEbay = ebayProfit >= localProfit;
  const profit = Math.round((useEbay ? ebayProfit : localProfit) * 100) / 100;
  const investment = (useEbay
    ? math.ebayInvestment ?? math.investment
    : math.localInvestment ?? math.investment) + repairRise;
  return {
    profit,
    roiPercent: investment > 0 ? Math.round((profit / investment) * 10000) / 100 : 0,
  };
}

// Combine the votes into one decision:
//   "pass"  - a confident veto, or realistic profit under the WATCH bar
//   "watch" - no confident veto, but something stops BUY
//   "buy"   - every reviewer approved and the realistic numbers clear BUY
export function decidePanel(votes, math, thresholds) {
  const done = votes.filter((vote) => vote.status === "done");
  const failed = votes.filter((vote) => vote.status !== "done");
  const confidentVetoes = done.filter((vote) => vote.verdict === "veto" && vote.confidence >= PANEL_VETO_CONFIDENCE);
  const doubts = done.filter((vote) => vote.verdict === "veto" && vote.confidence < PANEL_VETO_CONFIDENCE);
  const price = votes.find((vote) => vote.reviewer === "price");
  const fault = votes.find((vote) => vote.reviewer === "fault");
  const adjusted = adjustProfit(math, {
    realisticResale: price?.status === "done" ? price.realisticResale : null,
    realisticRepairCost: fault?.status === "done" ? fault.realisticRepairCost : null,
  });

  const reasons = confidentVetoes.map((vote) => `${vote.reviewer}: ${vote.reason}`);
  if (!reasons.length && adjusted.profit < thresholds.watchProfit) {
    reasons.push(`realistic profit is $${adjusted.profit.toFixed(2)}, under the $${thresholds.watchProfit} WATCH bar`);
  }
  if (reasons.length) return { decision: "pass", reasons, adjusted, failed: failed.length };

  const buyBlockers = [
    ...failed.map((vote) => vote.reason),
    ...doubts.map((vote) => `${vote.reviewer} has doubts: ${vote.reason}`),
  ];
  if (price?.status === "done" && !price.approvedForBuy) buyBlockers.push("price check did not approve a BUY");
  // A reviewer that judged from the text alone has not seen the item.
  const blind = done.filter((vote) => vote.photosDropped).map((vote) => vote.reviewer);
  if (blind.length) buyBlockers.push(`photos could not be loaded, so ${blind.join(" and ")} judged from the text only`);
  if (adjusted.profit < thresholds.buyProfit || adjusted.roiPercent < thresholds.buyRoi) {
    buyBlockers.push(`realistic profit $${adjusted.profit.toFixed(2)} (${adjusted.roiPercent}% return) is under the BUY bar`);
  }
  if (fault?.status === "done" && fault.repairSuccessProbability < 70) {
    buyBlockers.push(`repair success is only ${fault.repairSuccessProbability}%`);
  }
  return {
    decision: buyBlockers.length ? "watch" : "buy",
    reasons: buyBlockers,
    adjusted,
    failed: failed.length,
  };
}

// context: the same object the BUY check takes, plus photos.
// math: { ebayResale, ebayProfit, localProfit, localResaleRate, partsCost,
//   investment, ebayInvestment, localInvestment }.
export async function runVerificationPanel(client, context, math, thresholds, { isFlip = false } = {}) {
  const listing = describe(context);
  const photos = context.photos || [];
  const comparablePrices = (context.comparables || []).map((comp) => comp.total).slice(0, 10);

  const asks = [
    askReviewer(client, {
      name: "identity", system: IDENTITY_PROMPT, schema: IDENTITY_SCHEMA, photos,
      payload: { listing, ...(context.pricedAs ? { bagspecPricedItAs: context.pricedAs } : {}) },
    }),
    askPriceReviewer(client, context, thresholds),
    askReviewer(client, {
      name: "scam", system: SCAM_PROMPT, schema: SCAM_SCHEMA, photos,
      payload: { listing, workingComparablePrices: comparablePrices },
    }),
  ];
  if (!isFlip) {
    asks.push(askReviewer(client, {
      name: "fault", system: FAULT_PROMPT, schema: FAULT_SCHEMA, photos,
      payload: {
        listing,
        bagspecAssumed: {
          likelyIssue: context.likelyIssue || null,
          faultType: context.faultType || null,
          partsCost: context.partsCost,
          workingResale: context.ebayResale,
          estimatedProfit: context.estimatedProfit,
        },
      },
    }));
  }

  const votes = await Promise.all(asks);
  const costUsd = votes.reduce((sum, vote) => sum + estimateCostUsd(PANEL_MODEL, vote.usage), 0);
  const result = decidePanel(votes, math, thresholds);
  // Nobody has seen the item (Muse sent no photo link).
  if (!photos.length && result.decision === "buy") {
    result.decision = "watch";
    result.reasons = [...result.reasons, "no photos of the item to check"];
  }
  return {
    ...result,
    costUsd,
    votes: votes.map(({ usage, ...vote }) => vote),
  };
}

// A short line per reviewer for the dashboard and the deal notes.
export function summarizeVotes(votes = []) {
  return votes.map((vote) => {
    const mark = vote.status !== "done" ? "failed" : vote.verdict === "approve" ? "ok" : "veto";
    return `${vote.reviewer} ${mark}: ${vote.reason}`;
  });
}
