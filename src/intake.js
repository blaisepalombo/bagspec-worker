// Listings from outside eBay, delivered as emails. Muse (Meta's agent)
// emails each new Facebook Marketplace listing to the owner; a Google Apps
// Script in the owner's account (scripts/gmail-intake.gs) posts those
// emails to POST /intake/email. This file only reads the emails; index.js
// stores and analyzes the listings with the same rules as eBay ones.

export const FACEBOOK_SUBJECT = "[BagSpec FB]";
// Muse searches within 40 miles of Rexburg; a missing distance counts as
// the far edge so the trip is never undercounted.
export const DEFAULT_PICKUP_MILES = 40;
// Round trip, gas and wear for a small car.
export const PICKUP_COST_PER_MILE = 0.3;
export const MIN_PICKUP_COST = 3;
export const MAX_INTAKE_MESSAGES = 25;

// The labelled lines Muse writes. "Why it matched" is Muse's own opinion
// and is deliberately not read, so it cannot sway the price check.
const LINE_LABELS = [
  ["title", /^title$/],
  ["price", /^price$/],
  ["location", /^location(?: and distance)?$/],
  ["posted", /^posted$/],
  ["link", /^link$/],
  ["itemId", /^item id$/],
  ["photo", /^photos?$/],
  ["morePhotos", /^more photos$/],
  ["condition", /^condition(?:\s*\/\s*fault)?(?:\s*\(in the seller's words\))?$/],
  ["description", /^full description$/],
  ["why", /^why it matched$/],
];

function labelOf(line) {
  const match = line.match(/^([A-Za-z][A-Za-z /()']{1,60}?):\s?(.*)$/);
  if (!match) return null;
  const name = match[1].trim().toLowerCase();
  const found = LINE_LABELS.find(([, pattern]) => pattern.test(name));
  return found ? { key: found[0], value: match[2] } : null;
}

export function pickupTripCost(miles) {
  const distance = Number.isFinite(miles) && miles >= 0 ? miles : DEFAULT_PICKUP_MILES;
  return Math.round(Math.max(MIN_PICKUP_COST, distance * 2 * PICKUP_COST_PER_MILE) * 100) / 100;
}

function parsePrice(text) {
  const value = String(text || "").trim();
  if (/^free\b/i.test(value)) return 0;
  const match = value.replace(/,/g, "").match(/\$?\s*(\d+(?:\.\d{1,2})?)/);
  return match ? Number(match[1]) : null;
}

function httpsUrls(text) {
  return String(text || "").split(/\s+/)
    .map((part) => part.replace(/^[<(]+|[>),.]+$/g, ""))
    .filter((part) => /^https:\/\/[^\s]+$/i.test(part));
}

// A Facebook photo link, not the listing page (the first Muse test sent
// page links, which show reviewers nothing).
function isImageUrl(url) {
  try {
    const { hostname, pathname } = new URL(url);
    return /(?:^|\.)fbcdn\.net$/i.test(hostname) || /\.(?:jpe?g|png|webp)$/i.test(pathname);
  } catch {
    return false;
  }
}

// Search results give a square crop of the middle of the photo
// ("stp=c236.0.403.403a"), which can cut off damage at the edges.
export function isCroppedThumbnail(url) {
  try {
    return /(?:^|_)c\d+\.\d+\.\d+\.\d+a(?:_|$)/.test(new URL(url).searchParams.get("stp") || "");
  } catch {
    return false;
  }
}

function toIsoDate(text) {
  const value = String(text || "").trim();
  if (!value) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// Reads one Muse email. Returns { listing } or { error }.
export function parseMuseEmail({ subject = "", body = "" } = {}) {
  if (!String(subject).includes(FACEBOOK_SUBJECT)) {
    return { error: "Not a BagSpec FB email" };
  }
  const fields = {};
  let current = null;
  for (const rawLine of String(body).replace(/\r\n?/g, "\n").split("\n")) {
    const line = rawLine.trimEnd();
    const labelled = labelOf(line.trim());
    if (labelled && !(labelled.key in fields)) {
      current = labelled.key;
      fields[current] = labelled.value.trim();
    } else if (current === "description" || current === "condition") {
      // Descriptions run over several lines.
      fields[current] += `\n${line}`;
    } else if (current === "morePhotos" || current === "photo") {
      fields[current] += ` ${line}`;
    }
  }

  const title = String(fields.title || "").trim().slice(0, 200);
  if (!title) return { error: "Missing Title line" };

  const link = httpsUrls(fields.link)[0] || "";
  const linkId = link.match(/^https:\/\/(?:www\.|m\.)?facebook\.com\/marketplace\/item\/(\d{5,25})\b/i)?.[1];
  const statedId = String(fields.itemId || "").match(/\d{5,25}/)?.[0];
  if (!linkId) return { error: "Link is not a Facebook Marketplace item link" };
  if (statedId && statedId !== linkId) return { error: "Item ID does not match the link" };

  const price = parsePrice(fields.price);
  if (price === null) return { error: "Missing or unreadable Price line" };

  const location = String(fields.location || "").trim();
  const milesMatch = location.match(/(\d+(?:\.\d+)?)\s*(?:mi|miles?)\b/i);
  const distanceMiles = milesMatch ? Number(milesMatch[1]) : null;

  const photos = [...new Set([...httpsUrls(fields.photo), ...httpsUrls(fields.morePhotos)])]
    .filter(isImageUrl)
    .slice(0, 6);

  // "\"Works great, no charger\" — Used - Good": the quote is the seller's
  // words, the part after the dash is Marketplace's condition label.
  const conditionText = String(fields.condition || "").trim();
  const dash = conditionText.match(/^(.*?)\s+[—–-]\s+((?:new|used|refurbished|for parts)[^\n]*)$/is);
  const sellerWords = (dash ? dash[1] : conditionText).replace(/^["“]|["”]$/g, "").trim();
  const conditionLabel = dash ? dash[2].trim() : "";

  return {
    listing: {
      itemId: linkId,
      title,
      price,
      url: `https://www.facebook.com/marketplace/item/${linkId}`,
      location: location.replace(/,?\s*\d+(?:\.\d+)?\s*(?:mi|miles?)\b.*$/i, "").trim() || null,
      distanceMiles,
      postedAt: toIsoDate(fields.posted),
      photos,
      croppedPhotos: photos.length > 0 && photos.every(isCroppedThumbnail),
      sellerWords: sellerWords.slice(0, 2000),
      conditionLabel: conditionLabel.slice(0, 60),
      description: String(fields.description || "").trim().slice(0, 12000),
    },
  };
}

// "For parts" listings are repairs; everything else starts as a working
// flip, and the analysis moves it to a repair if the seller names a fault.
export function facebookDealType(listing) {
  return /\bfor parts\b/i.test(listing.conditionLabel || "") ? "repair" : "flip";
}

// The saved-details shape the analysis reads for eBay listings, so the
// same checks run on Facebook ones.
export function facebookSavedDetails(listing) {
  const tripCost = pickupTripCost(listing.distanceMiles);
  return {
    source: "facebook",
    shortDescription: listing.sellerWords,
    conditionDescription: listing.sellerWords,
    fullDescription: listing.description,
    itemSpecifics: {},
    buyingOptions: ["FIXED_PRICE"],
    // The pickup trip stands in for shipping, so the alert step's shipping
    // check sees the same cost the analysis used.
    shippingDetails: [{ type: "PICKUP_TRIP", cost: tripCost, currency: "USD" }],
    pickup: {
      location: listing.location,
      distanceMiles: listing.distanceMiles,
      tripCost,
    },
    returnsAccepted: null,
    seller: null,
    imageCount: listing.photos.length,
    imageUrls: listing.photos,
    croppedPhotos: listing.croppedPhotos,
  };
}
