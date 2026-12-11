import {
  countEbayCall,
  fetchEbayRateLimits,
  flushEbayCallCounts,
  getEbayUsage,
  getCycleCallBudget,
  pendingEbayCallTotal,
  splitBatchCalls,
  FALLBACK_BATCH_SIZES,
  usageWarning,
} from "./ebay-usage.js";
import { renderDashboard } from "./dashboard.js";
import { OFFER_FLOOR_SHARE, offerRange } from "./offers.js";
import { ensureInventoryTable, handleInventoryRequest } from "./inventory.js";
import {
  finishEbayConnect,
  handleEbayAccountRequest,
  maybeSyncEbayPurchases,
  startEbayConnect,
} from "./ebay-account.js";
import { maybePruneOldData } from "./maintenance.js";
import { photoUrls, runVerificationPanel } from "./panel.js";
import {
  INTAKE_DAILY_LIMIT,
  MAX_INTAKE_MESSAGES,
  PICKUP_CHECKLIST,
  facebookDealType,
  localPickupOf,
  facebookSavedDetails,
  parseMuseEmail,
} from "./intake.js";
import {
  backfillSoldRateSamples,
  chooseSoldRate,
  ensureSoldRateTable,
  isCalibrationReference,
  loadSoldRates,
  makeSoldRateSample,
  recordSoldRateSample,
} from "./sold-rate.js";
import { dealNotification, handleDeviceRequest, notifyDevices, pushConfigured, sendWatchAlerts } from "./push.js";
import {
  CLAUDE_MODEL,
  CLAUDE_SCREEN_MODEL,
  createClaudeClient,
  estimateCostUsd,
  screenRepairWithClaude,
} from "./claude.js";

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // eBay account-deletion verification
    if (request.method === "GET") {
      const challengeCode = url.searchParams.get("challenge_code");

      if (challengeCode) {
        const endpoint = `${url.origin}${url.pathname}`;
        const input =
          challengeCode + env.EBAY_VERIFICATION_TOKEN + endpoint;

        const digest = await crypto.subtle.digest(
          "SHA-256",
          new TextEncoder().encode(input)
        );

        const challengeResponse = Array.from(new Uint8Array(digest))
          .map((byte) => byte.toString(16).padStart(2, "0"))
          .join("");

        return Response.json({ challengeResponse });
      }
    }

    // Actions that change data must come from the dashboard or the app,
    // not from a link or form on another site that rides the saved login.
    if (ADMIN_ACTION_PATHS.has(url.pathname)) {
      if (request.method !== "POST") {
        return new Response(
          "Use POST with Content-Type: application/json (admin actions no longer run from a link).",
          { status: 405, headers: { Allow: "POST" } }
        );
      }
      if (!isTrustedWrite(request)) {
        return new Response("Cross-site request blocked", { status: 403 });
      }
    }
    if (url.pathname.startsWith("/api/") && request.method !== "GET" &&
        request.method !== "HEAD" && !isTrustedWrite(request)) {
      return new Response("Cross-site request blocked", { status: 403 });
    }

    // "My flips" tracker. Checked before the eBay catch-all below, which
    // answers every other POST. Always needs the admin login.
    if (url.pathname === "/api/inventory" || url.pathname.startsWith("/api/inventory/")) {
      if (!isAuthorized(request, env)) {
        // The dashboard asks quietly so visitors who are not signed in get
        // a "Sign in" link instead of a password pop-up.
        const quiet = request.headers.get("X-BagSpec-Quiet") === "1";
        return new Response("BagSpec login required", {
          status: 401,
          headers: quiet ? {} : { "WWW-Authenticate": 'Basic realm="BagSpec Admin"' },
        });
      }
      return handleInventoryRequest(request, env, url);
    }

    // iPhone app push registrations and test notifications. Owner only.
    if (url.pathname === "/api/devices" || url.pathname.startsWith("/api/devices/")) {
      if (!isAuthorized(request, env)) {
        return new Response("BagSpec login required", { status: 401 });
      }
      return handleDeviceRequest(request, env, url);
    }

    // Connected eBay account: status, sync, and imported purchases. Owner only.
    if (url.pathname.startsWith("/api/ebay/")) {
      if (!isAuthorized(request, env)) {
        const quiet = request.headers.get("X-BagSpec-Quiet") === "1";
        return new Response("BagSpec login required", {
          status: 401,
          headers: quiet ? {} : { "WWW-Authenticate": 'Basic realm="BagSpec Admin"' },
        });
      }
      if (request.method === "GET" && url.pathname === "/api/ebay/rate-limits") {
        try {
          return Response.json(await getEbayUsage(env, await getEbayToken(env)));
        } catch (error) {
          return Response.json({ error: "eBay usage check failed", details: error.message }, { status: 502 });
        }
      }
      return handleEbayAccountRequest(request, env, url);
    }

    // Listings from other marketplaces, posted by the owner's Gmail script
    // (scripts/gmail-intake.gs) with its own key, not the dashboard login.
    if (url.pathname === "/api/intake/email") {
      if (request.method !== "POST") {
        return new Response("Use POST", { status: 405, headers: { Allow: "POST" } });
      }
      if (!env.INTAKE_KEY) {
        return Response.json({ error: "Intake is not set up (INTAKE_KEY secret missing)" }, { status: 503 });
      }
      if (!timingSafeEqualText(request.headers.get("X-Intake-Key") || "", env.INTAKE_KEY)) {
        return Response.json({ error: "Wrong intake key" }, { status: 401 });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return Response.json({ error: "Body must be JSON" }, { status: 400 });
      }
      const messages = Array.isArray(body?.messages) ? body.messages : [];
      if (!messages.length || messages.length > MAX_INTAKE_MESSAGES) {
        return Response.json({ error: `Send 1-${MAX_INTAKE_MESSAGES} messages` }, { status: 400 });
      }
      try {
        await ensureRuntimeTables(env);
        // Muse sends 3-6 a day. A cap keeps a leaked key from flooding the
        // analysis queue and spending the eBay and Claude budgets.
        const today = await env.DB.prepare(`
          SELECT COUNT(*) AS n FROM listings
          WHERE first_seen_at >= date('now') AND source <> 'ebay'
        `).first();
        if (Number(today?.n || 0) >= INTAKE_DAILY_LIMIT) {
          return Response.json({ error: `Daily limit of ${INTAKE_DAILY_LIMIT} listings reached; try again tomorrow` }, { status: 429 });
        }
        return Response.json(await storeIntakeEmails(env, messages));
      } catch (error) {
        console.error("Intake failed", error);
        return Response.json({ error: "Intake failed" }, { status: 500 });
      }
    }

    // eBay sign-in. Starting needs the owner login; eBay redirects back to
    // the callback, which is checked with the one-time state value instead.
    if (request.method === "GET" && url.pathname === "/ebay/connect") {
      // Starting a connection resets the pending one, so another site
      // must not be able to send the owner here. The dashboard's link
      // sends "same-origin" and a typed URL sends "none".
      const site = request.headers.get("Sec-Fetch-Site");
      if (site === "cross-site" || site === "same-site") {
        return new Response("Open eBay connect from the BagSpec dashboard", { status: 403 });
      }
      if (!isAuthorized(request, env)) {
        return new Response("BagSpec login required", {
          status: 401,
          headers: { "WWW-Authenticate": 'Basic realm="BagSpec Admin"' },
        });
      }
      try {
        return await startEbayConnect(env);
      } catch (error) {
        return new Response(String(error.message || error), { status: 500 });
      }
    }
    if (request.method === "GET" && url.pathname === "/ebay/callback") {
      try {
        return await finishEbayConnect(env, url);
      } catch (error) {
        console.error("eBay connect failed", error);
        return Response.redirect(`${url.origin}/dashboard?ebay=failed#flips`, 302);
      }
    }

    // Acknowledge eBay deletion notifications
    if (request.method === "POST" && !ADMIN_ACTION_PATHS.has(url.pathname)) {
      return new Response(null, { status: 204 });
    }

    if (url.hostname === "bagspec.com" && url.pathname === "/") {
      return Response.redirect(url.origin + "/dashboard", 302);
    }

    if (url.pathname === "/") {
      return Response.json({
        status: "BagSpec is running",
        version: "2.0",
        scanner: "automatic",
        database: "connected",
      });
    }

    // Public demo for signed-out visitors: deals at least a day old, without
    // eBay links, so people can see BagSpec work but can't buy a live deal.
    if (url.pathname === "/demo/deals" && request.method === "GET") {
      return demoDealsResponse(env);
    }

    const authorized = isAuthorized(request, env);
    // Everything past here needs the owner login. Only the dashboard page
    // and the demo deals load signed out.
    if (!(url.pathname === "/dashboard" && request.method === "GET") && !authorized) {
      // The dashboard asks quietly, so a signed-out visitor sees its sign-in
      // screen instead of a password pop-up.
      const quiet = request.headers.get("X-BagSpec-Quiet") === "1";
      return new Response("BagSpec login required", {
        status: 401,
        headers: quiet ? {} : { "WWW-Authenticate": 'Basic realm="BagSpec Admin"' },
      });
    }

    // Signing in here lets the dashboard load the private "My flips" data.
    if (url.pathname === "/login") {
      return Response.redirect(url.origin + "/dashboard", 302);
    }

    if (url.pathname === "/dashboard") {
      return new Response(renderDashboard(getBuyBudget(env), getSpendLimit(env)), {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "X-Content-Type-Options": "nosniff",
          "Content-Security-Policy": "default-src 'self'; img-src 'self' https://i.ebayimg.com data:; style-src 'unsafe-inline'; script-src 'unsafe-inline' https://static.cloudflareinsights.com; connect-src 'self' https://cloudflareinsights.com; base-uri 'none'; frame-ancestors 'none'",
        },
      });
    }

    if (url.pathname === "/setup-v2") {
      try {
        return Response.json(await setupScannerV2(env));
      } catch (error) {
        return Response.json(
          { error: "V2 setup failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/scan") {
      try {
        return Response.json(await scanListings(env));
      } catch (error) {
        return Response.json(
          { error: "Scan failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/cycle") {
      try {
        return Response.json(await runAutomatedCycle(env));
      } catch (error) {
        return Response.json(
          { error: "Cycle failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/prefilter") {
      try {
        return Response.json(await prefilterExisting(env));
      } catch (error) {
        return Response.json(
          { error: "Prefilter failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/enrich") {
      try {
        return Response.json(await enrichCandidates(env, 10));
      } catch (error) {
        return Response.json(
          { error: "Enrichment failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/analyze") {
      try {
        return Response.json(await analyzeNextCandidate(env));
      } catch (error) {
        await handleAnalysisError(env, error);
        return Response.json(
          { error: "Analysis failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/test-discord") {
      try {
        return Response.json(await sendDiscordTest(env));
      } catch (error) {
        return Response.json(
          { error: "Discord test failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/recheck-deals") {
      try {
        // Re-judges recent live deals (default 30 days) with today's rules.
        // They are marked RECHECK so the analysis queue takes them even
        // though they are older than its freshness window; REVIEW deals
        // older than that were never picked up and vanished.
        const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 30, 1), 90);
        const result = await env.DB.prepare(`
          UPDATE listings
          SET
            status = 'candidate',
            analysis_status = 'details_ready',
            recommendation = 'RECHECK',
            alerted_at = NULL
          WHERE recommendation IN ('BUY', 'WATCH')
            AND first_seen_at >= datetime('now', ?)
            AND (item_end_date IS NULL OR julianday(item_end_date) > julianday('now'))
        `).bind(`-${days} days`).run();

        return Response.json({
          status: "Recent deals queued for recheck",
          days,
          queued: Number(result.meta?.changes || 0),
          next: "The scan cycle rechecks them over the next few runs",
        });
      } catch (error) {
        return Response.json(
          { error: "Deal recheck failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/stats") {
      const stats = await env.DB.prepare(`
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'candidate' THEN 1 ELSE 0 END) AS candidates,
          SUM(CASE WHEN status = 'rejected' THEN 1 ELSE 0 END) AS rejected,
          SUM(CASE WHEN analysis_status = 'pending' THEN 1 ELSE 0 END) AS pending
        FROM listings
      `).first();

      return Response.json(stats);
    }

    if (url.pathname === "/diagnostics") {
      try {
        return Response.json(await getDiagnostics(env));
      } catch (error) {
        return Response.json(
          { error: "Diagnostics failed", details: error.message },
          { status: 500 }
        );
      }
    }

    if (url.pathname === "/candidates") {
      const { results } = await env.DB.prepare(`
        SELECT
          id,
          title,
          item_url,
          image_url,
          category,
          price,
          shipping_cost,
          estimated_tax,
          total_buy_cost,
          deal_score,
          recommendation,
          reasoning,
          first_seen_at
        FROM listings
        WHERE status = 'candidate'
        ORDER BY deal_score DESC, first_seen_at DESC
        LIMIT 100
      `).all();

      return Response.json({
        count: results.length,
        candidates: results,
      });
    }

    if (url.pathname === "/deals") {
      // Every BUY and WATCH stays in the history, newest first, 100 per page.
      // Pass ?before=<id> (the previous page's nextBefore) for older deals.
      const before = Number(url.searchParams.get("before")) || null;
      return savedJsonResponse("deals-admin", !before, async () => {
      await ensureRuntimeTables(env);
      await ensureInventoryTable(env);
      const { results } = await env.DB.prepare(`
        SELECT
          id,
          title,
          item_url,
          image_url,
          category,
          price,
          shipping_cost,
          estimated_tax,
          item_end_date,
          (SELECT MAX(i.id) FROM inventory i WHERE i.listing_id = listings.id) AS inventory_id,
          total_buy_cost,
          likely_issue,
          estimated_parts_cost,
          estimated_resale_local,
          estimated_resale_ebay,
          estimated_profit,
          roi_percent,
          repair_risk,
          deal_score,
          suggested_offer,
          offer_needed,
          recommended_channel,
          recommendation,
          reasoning,
          deal_type,
          first_seen_at
        FROM listings
        WHERE recommendation IN ('BUY', 'WATCH')
          AND (? IS NULL OR id < ?)
        ORDER BY id DESC
        LIMIT ?
      `).bind(before, before, DEALS_PAGE_SIZE + 1).all();

      const page = results.slice(0, DEALS_PAGE_SIZE);
      return {
        count: page.length,
        nextBefore: results.length > DEALS_PAGE_SIZE ? page[page.length - 1].id : null,
        deals: page,
      };
      });
    }

    if (url.pathname === "/listings") {
      return savedJsonResponse("listings-admin", true, async () => {
      await ensureRuntimeTables(env);
      const { results } = await env.DB.prepare(`
        SELECT
          id,
          title,
          item_url,
          image_url,
          condition,
          category,
          price,
          shipping_cost,
          estimated_tax,
          total_buy_cost,
          deal_score,
          status,
          analysis_status,
          recommendation,
          reasoning,
          deal_type,
          first_seen_at
        FROM listings
        ORDER BY first_seen_at DESC
        LIMIT 100
      `).all();

      return {
        count: results.length,
        listings: results,
      };
      });
    }

    return Response.json({ error: "Page not found" }, { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(runAutomatedCycle(env));
    ctx.waitUntil(maybeSyncEbayPurchases(env).catch((error) => {
      console.error("eBay purchase sync failed", error);
    }));
  },
};

const DEALS_PAGE_SIZE = 100;

// Public demo: how old a deal must be, how many to show, and how long one
// answer is reused so visitors don't each read D1.
export const DEMO_DEAL_MIN_AGE = "-1 day";
export const DEMO_DEAL_LIMIT = 30;
const DEMO_CACHE_SECONDS = 600;

// Only analysis fields: no eBay link, no "My flips" link, nothing private.
export async function loadDemoDeals(env) {
  await ensureRuntimeTables(env);
  const { results } = await env.DB.prepare(`
    SELECT
      id,
      title,
      image_url,
      category,
      price,
      total_buy_cost,
      likely_issue,
      estimated_parts_cost,
      estimated_resale_local,
      estimated_profit,
      roi_percent,
      repair_risk,
      deal_score,
      suggested_offer,
      offer_needed,
      recommended_channel,
      recommendation,
      reasoning,
      deal_type,
      first_seen_at
    FROM listings
    WHERE recommendation IN ('BUY', 'WATCH')
      AND first_seen_at < datetime('now', ?)
    ORDER BY id DESC
    LIMIT ?
  `).bind(DEMO_DEAL_MIN_AGE, DEMO_DEAL_LIMIT).all();

  const { results: cycles } = await env.DB.prepare(
    "SELECT status, started_at, completed_at FROM cycle_runs WHERE status = 'completed' ORDER BY id DESC LIMIT 1",
  ).all();

  return { demo: true, count: results.length, deals: results, lastCycle: cycles[0] || null };
}

async function demoDealsResponse(env) {
  const cache = globalThis.caches?.default;
  const key = new Request("https://bagspec.com/__demo/deals");
  const cached = cache ? await cache.match(key).catch(() => null) : null;
  if (cached) return cached;

  let body;
  try {
    body = await loadDemoDeals(env);
  } catch (error) {
    console.error("Demo deals failed", error);
    return Response.json({ demo: true, count: 0, deals: [], error: "unavailable" }, { status: 503 });
  }
  const response = Response.json(body, {
    headers: { "Cache-Control": `public, max-age=${DEMO_CACHE_SECONDS}` },
  });
  if (cache) await cache.put(key, response.clone()).catch(() => {});
  return response;
}

// Keep the last good dashboard response in Cloudflare's cache so the page
// still shows saved deals when D1 is unavailable (for example after the
// free daily read limit is reached). The cache key is never served directly.
async function savedJsonResponse(name, saveCopy, load) {
  const key = new Request(`https://bagspec.com/__saved/${name}`);
  try {
    const body = { ...(await load()), savedAt: new Date().toISOString() };
    if (saveCopy) {
      try {
        await caches.default.put(key, new Response(JSON.stringify(body), {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "max-age=1209600",
          },
        }));
      } catch (error) {
        console.error("Could not save dashboard copy", error);
      }
    }
    return Response.json(body);
  } catch (error) {
    const saved = saveCopy ? await caches.default.match(key).catch(() => null) : null;
    if (saved) {
      return Response.json({
        ...(await saved.json()),
        stale: true,
        staleReason: String(error.message || error).slice(0, 200),
      });
    }
    return Response.json(
      { error: "Data unavailable", details: String(error.message || error).slice(0, 300) },
      { status: 503 }
    );
  }
}

// Routes that change data or spend eBay and Claude calls. POST only.
const ADMIN_ACTION_PATHS = new Set([
  "/setup-v2", "/scan", "/cycle", "/prefilter", "/enrich", "/analyze",
  "/test-discord", "/recheck-deals",
]);

// A write the browser could only have sent from BagSpec itself (or the
// app): a JSON body, which a form on another site cannot send without a
// CORS preflight BagSpec never approves, and no cross-site fetch metadata.
export function isTrustedWrite(request) {
  const site = request.headers.get("Sec-Fetch-Site");
  if (site && site !== "same-origin" && site !== "none") return false;
  const type = (request.headers.get("Content-Type") || "").toLowerCase();
  return type.startsWith("application/json");
}

// Compares in time that doesn't depend on where the strings differ.
export function timingSafeEqualText(a, b) {
  const left = new TextEncoder().encode(String(a ?? ""));
  const right = new TextEncoder().encode(String(b ?? ""));
  let difference = left.length ^ right.length;
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    difference |= (left[i] ?? 0) ^ (right[i] ?? 0);
  }
  return difference === 0;
}

function isAuthorized(request, env) {
  const authorization = request.headers.get("Authorization") || "";

  if (!authorization.startsWith("Basic ")) {
    return false;
  }

  try {
    const decoded = atob(authorization.slice(6));
    const separator = decoded.indexOf(":");

    if (separator === -1) {
      return false;
    }

    const username = decoded.slice(0, separator);
    const password = decoded.slice(separator + 1);

    if (!env.BAGSPEC_ADMIN_KEY) return false;
    const userOk = timingSafeEqualText(username, "bagspec");
    const passwordOk = timingSafeEqualText(password, env.BAGSPEC_ADMIN_KEY);
    return userOk && passwordOk;
  } catch {
    return false;
  }
}

// Categories are chosen for resale demand in Rexburg, Idaho (BYU-Idaho):
// students turn over every semester and buy laptops, consoles, graphing
// calculators, headphones, speakers, and apartment projectors locally.
// localResaleRate is the share of the eBay comparable price a working unit
// typically brings on local marketplaces; eBay remains the fallback channel.
// flipMaxPrice caps the working-item (no repair) search for each category.
// scanEveryMinutes matches search frequency to how often new listings
// appear: a category with a few fresh listings per 12 hours loses nothing
// when searched every half hour, and the saved calls go to enrichment.
const LAPTOP_FAMILY_WORDS =
  "laptop|notebook|thinkpad|latitude|inspiron|vostro|precision|xps|alienware|elitebook|probook|zbook|pavilion|envy|spectre|omen|victus|macbook|ideapad|yoga|legion|aspire|swift|nitro|predator|vivobook|zenbook|rog|tuf|zephyrus|galaxy book\\d?|surface";
const LAPTOP_TITLE = new RegExp(`\\b(${LAPTOP_FAMILY_WORDS})\\b`, "i");
// Name-brand true wireless earbuds only: unbranded "wireless earbuds" have
// no reliable price. AirPods Max are over-ear and stay in Headphones.
const EARBUDS_TITLE =
  /\b(?:air\s?pods?\b(?!\s*max\b)|power\s?beats|(?:studio|solo)\s+buds|beats\b.{0,20}\bfit\s+pro\b|galaxy\s+buds|pixel\s+buds|linkbuds|wf-?\s?1000\s?xm\d\b|(?:quiet\s?comfort|qc)\s+(?:ultra\s+)?(?:noise\s+cancel+ing\s+)?ear\s?buds?\b|bose\s+sport\s+earbuds?\b|jabra\s+elite\b(?!\s*\d+h\b)|momentum\s+true\s+wireless\b)/i;

const CATEGORY_PROFILES = {
  "Business Laptops": {
    ebayCategoryId: "175672",
    minimumComparablePrice: 80,
    outboundShipping: 18,
    localResaleRate: 0.9,
    flipMaxPrice: 400,
    // Under the $50 budget almost no laptop is worth fixing, so search less.
    scanEveryMinutes: 15,
    // Consumer and gaming families count too: "Acer Aspire 5 ... No SSD"
    // and "HP Pavilion Gaming i5-9300H" were rejected as not laptops.
    // Chromebooks stay out (low resale).
    requiredTitle: LAPTOP_TITLE,
  },
  "Game Consoles": {
    ebayCategoryId: "139971",
    // Working Nintendo DS-family handhelds sell from about $45.
    minimumComparablePrice: 45,
    outboundShipping: 20,
    localResaleRate: 0.9,
    flipMaxPrice: 350,
    scanEveryMinutes: 5,
    requiredTitle:
      /\b(console|playstation|ps[2-5]|xbox|nintendo|switch|steam deck|game boy|psp|genesis|[23]ds(?:\s?xl)?|dsi|ds lite)\b/i,
  },
  "Graphing Calculators": {
    ebayCategoryId: "9972",
    minimumComparablePrice: 35,
    outboundShipping: 8,
    localResaleRate: 0.95,
    flipMaxPrice: 70,
    scanEveryMinutes: 15,
    requiredTitle:
      /\b(ti-?\s?8[349]|ti-?\s?nspire|graphing calculator|fx-?9750|fx-?cg50)\b/i,
  },
  Headphones: {
    ebayCategoryId: "112529",
    minimumComparablePrice: 50,
    outboundShipping: 10,
    localResaleRate: 0.85,
    flipMaxPrice: 200,
    // 3,200 searches in two weeks found no WATCH; every 30 minutes still
    // sees every new broken pair (0.36 new per call at 10 minutes).
    scanEveryMinutes: 30,
    requiredTitle:
      /\b(headphones?|headset|wh-?1000xm\d|quietcomfort|qc\s?(?:35|45|ultra)|airpods max|beats (?:studio|solo))\b/i,
  },
  // Not searched on its own: eBay files earbuds under Headphones, so the
  // Headphones search already returns them (510 in Nov 26 - Dec 10, 2026,
  // all passed as "not a complete Headphones device") and they are moved
  // here when saved. Facebook listings arrive by title.
  Earbuds: {
    ebayCategoryId: "112529",
    // Working AirPods 2nd gen and Galaxy Buds ask from about $30.
    minimumComparablePrice: 25,
    outboundShipping: 6,
    localResaleRate: 0.8,
    flipMaxPrice: 150,
    scanEveryMinutes: 30,
    requiredTitle: EARBUDS_TITLE,
    // Earbuds are the most-faked electronics, and a fake looks, pairs and
    // plays like the real thing. Fakes ask 30-60% of genuine prices.
    tooCheapRatio: 0.6,
    lowPriceIsSuspect: true,
    buyBlockedReason:
      "earbuds are often fake, so check in person first. Pair them to your phone; for AirPods, find the serial in Settings > Bluetooth > (i), check it at checkcoverage.apple.com and confirm it is the generation in the title; other brands must show up in the maker's app (Galaxy Wearable, Sony Headphones Connect, Bose). Play audio in both buds and look for blurry printing on the case",
  },
  "Premium Audio": {
    ebayCategoryId: "111694",
    minimumComparablePrice: 55,
    outboundShipping: 18,
    localResaleRate: 0.85,
    flipMaxPrice: 200,
    scanEveryMinutes: 30,
    requiredTitle:
      /\b(speaker|soundbar|boombox|sonos|soundlink|charge|flip|xtreme)\b/i,
  },
  Projectors: {
    ebayCategoryId: "22610",
    minimumComparablePrice: 70,
    outboundShipping: 24,
    localResaleRate: 0.8,
    flipMaxPrice: 200,
    scanEveryMinutes: 60,
    requiredTitle: /\bprojector\b/i,
  },
  Cameras: {
    ebayCategoryId: "31388",
    minimumComparablePrice: 80,
    outboundShipping: 15,
    localResaleRate: 0.8,
    flipMaxPrice: 400,
    // Broken cameras showed the most $25+ profits under $50.
    scanEveryMinutes: 5,
    // Many camera titles name only the model, e.g. "Canon EOS Rebel T7 Body".
    requiredTitle:
      /\b(camera|dslr|mirrorless|eos|rebel|alpha|a[679]\d{3}|a7[crs]?|nikon\s+(?:d\d{2,4}|z\s?\d{1,2})|x-?[ths]\d{1,2}|lumix)\b/i,
  },
};

const V2_SEARCHES = [
  [101, "Business Laptops", "laptop", "175672", 300],
  [103, "Game Consoles", "console", "139971", 250],
  [108, "Headphones", "headphones", "112529", 200],
  [105, "Premium Audio", "speaker", "111694", 180],
  [104, "Projectors", "projector", "22610", 180],
  [109, "Cameras", "camera", "31388", 300],
];

// Run /setup-v2 after changing V2_SEARCHES so the searches table matches.
// Rotate model-specific terms across scans to reach items whose titles omit
// generic words such as "console" or "speaker".
//
// Terms are chosen from scan_search_stats (new listings per eBay call,
// Oct 20 - Nov 14, 2026). Working-item searches keep only the 15 cheapest
// fresh results, so model terms there find 1-5 new listings per call. Terms
// that found under ~0.25 per call (switch lite, nintendo 3ds, sonos,
// soundbar, benq projector) are dropped.
const SEARCH_TERMS = {
  "Business Laptops": ["laptop", "macbook", "thinkpad", "surface laptop"],
  "Game Consoles": ["console", "nintendo switch", "nintendo ds", "game boy", "psp"],
  Headphones: ["headphones", "sony wh-1000xm", "bose quietcomfort", "airpods max"],
  "Premium Audio": ["speaker", "soundlink"],
  Projectors: ["projector", "epson projector"],
  Cameras: ["camera", "canon eos", "sony alpha", "nikon camera", "fujifilm camera"],
};
// Broken-item searches see every for-parts listing within 200 results, so
// the broad term already catches nearly everything: model terms found
// 0.02-0.17 new listings per call there, against 3-4 for the broad term.
// Only terms finding about 0.3 or more per call are kept, so the broad term
// runs far more often.
// Under $50 the consoles that fit are mostly Nintendo handhelds, whose
// hinge, shell, screen and stick repairs need no soldering.
const REPAIR_SEARCH_TERMS = {
  "Business Laptops": ["laptop", "thinkpad"],
  "Game Consoles": ["console", "nintendo ds", "game boy"],
  Headphones: ["headphones"],
  "Premium Audio": ["speaker"],
  Projectors: ["projector"],
  // "nikon camera" found 0.15 new listings per call that "camera" (same
  // eBay category) had not, so it is dropped.
  Cameras: ["camera"],
};
// Whole-category auction searches for these categories found 0.14-0.2 new
// listings per call, so they run on one turn in three.
const AUCTION_EVERY_TURNS = {
  "Premium Audio": 3,
  Projectors: 3,
};
// Selling locally avoids shipping, packing, and return risk, so prefer the
// local channel unless eBay nets meaningfully more.
const LOCAL_PREFERENCE_DOLLARS = 10;
// Working-item flips must be described as working; any stated fault or
// uncertainty belongs in the repair pipeline instead.
const FLIP_LISTINGS_PER_SEARCH = 15;
const FLIP_FAULT_PATTERN =
  /\b(?:for parts|parts only|not working|broken|cracked|damaged|untested|not tested|unable to test|as[- ]is|read description|no power|won't|doesn't work|does not work|doesn't hold|does not hold|bad battery|faulty|defective|locked|issues?|problems?)\b/;
// Descriptions often carry boilerplate such as "sold as is" or "not
// responsible for shipping damage", so they are checked for clear faults only.
const FLIP_DESCRIPTION_FAULT_PATTERN =
  /\b(?:for parts|not working|broken|cracked|dead pixels?|lines on (?:the )?screen|won't (?:turn on|power|charge|hold|connect|read)|doesn't (?:work|turn on|power|charge|hold|connect|read)|does not (?:work|turn on|power|charge|hold|connect|read)|not (?:charging|holding (?:a )?charge)|faulty|defective|stick drift|drifts?|untested|not tested|(?:issue|problem)s? with)\b/;

// Phrases that deny a fault ("no known issues") must not count as one.
function flipFaultFound(text, pattern = FLIP_FAULT_PATTERN) {
  const cleaned = String(text || "").toLowerCase().replace(/[\u2018\u2019]/g, "'")
    .replace(/\b(?:no|zero|without(?: any)?|not any|free of)\s+(?:known\s+|major\s+|any\s+)?(?:issues?|problems?)\b/g, " ");
  return pattern.test(cleaned);
}
const FRESH_LISTING_HOURS = 12;
// Auctions: broken-item auctions ending 10 minutes to 12 hours from now, the
// whole eBay category at once. A 3-hour window with one search term found
// nothing: few broken auctions under $50 end in any given 3 hours, and a
// max bid can be placed any time before the end.
const AUCTION_WINDOW_HOURS = 12;
const AUCTION_MIN_MINUTES_LEFT = 10;
// Laptop auction searches hit 40 regularly (76 results a call); camera ones
// return the whole window (about 33), so a higher cap loses nothing.
const AUCTION_LISTINGS_PER_SEARCH = 80;
// Best Offer: fixed-price listings that accept offers may ask up to 1.4x the
// budget, since the seller may take less. They are judged at the most BagSpec
// would offer, and can only be a BUY when that offer is at least 75% of the
// asking price (sellers rarely accept much lower). Searched every other cycle
// to keep Browse API calls down.
const BEST_OFFER_BUDGET_MULTIPLIER = 1.4;
const BEST_OFFER_MIN_SHARE_OF_ASKING = OFFER_FLOOR_SHARE;
// Every cycle since Dec 2026: Best Offer searches find 2.5-6.6 new listings
// per call (camera, headphones), and the calls the flip searches used are free.
const BEST_OFFER_SEARCH_EVERY_CYCLES = 1;
export const FLIP_SEARCH_EVERY_CYCLES = 3;
// Working-item flip searches are off. Nov 17 - Dec 1 2026 they used about a
// third of all eBay calls (about 1,670 a day) for 0 WATCH: BagSpec sees a
// working Buy It Now listing about 3.5 hours after it is posted, when the
// underpriced ones are long sold, and at the "too cheap to be real" floor
// the profit math cannot reach WATCH anyway. Set to true to bring them back.
export const FLIP_SEARCHES_ENABLED = false;
// Categories no longer searched. Their saved listings and history stay.
// The owner wants desirable electronics, and calculators found 1 listing
// with $25+ estimated profit in 1,104 analyzed (average resale $29).
export const RETIRED_CATEGORIES = new Set(["Graphing Calculators"]);
// Daily cap on Claude BUY checks (about 1-3 cents each with claude-sonnet-5-5).
// Override with the CLAUDE_DAILY_CALL_LIMIT variable.
// Verification panels a day (each is 3-4 Sonnet calls, about 4-5 cents).
const DAILY_VERIFICATION_LIMIT = 30;
const DEFAULT_CLAUDE_MONTHLY_BUDGET_USD = 10;
// Most the owner will spend on one item, all-in (price + shipping + tax).
// Override with BUY_BUDGET_USD.
const DEFAULT_BUY_BUDGET_USD = 50;
const SALES_TAX_RATE = 0.06;
// The BUY bar for a stretch buy (over the usual budget): the owner's rule,
// Dec 2026, "go more than $150 if there's a good profit".
const STRETCH_THRESHOLDS = Object.freeze({
  buyProfit: 75, buyRoi: 40, watchProfit: 50, watchRoi: 30, targetProfit: 75,
});
// Smallest risk reserve on a local pickup (no eBay buyer protection).
export const LOCAL_MIN_RESERVE = 12;
// Without a sold-price reference, a BUY needs at least this many matching
// comparables and Claude's approval.
const CLAUDE_MIN_COMPS_WITHOUT_SOLD_REFERENCE = 8;
// Working flips priced under this share of the comparables' lower quartile
// are treated as likely fakes or scams.
const TOO_CHEAP_RATIO = 0.5;

// Typical working, console-only sold prices: the median of the last 90 days
// of non-bundle eBay sales tracked by PriceCharting, rounded. More specific models come
// first because the first match wins. Models whose variants sell for very
// different amounts (Switch with/without Joy-Con, Steam Deck LCD/OLED) are
// left out and fall back to the comparable search.
const MODEL_RESALE_CHECKED = "2026-10-17";
const MODEL_RESALE = [
  { model: "Xbox Series X", resale: 500, sales: 12,
    pattern: /\bxbox\s+(?:one\s+)?series\s*x\b/, exclude: /\bdigital\b/ },
  { model: "Xbox Series S", resale: 300, sales: 11,
    pattern: /\bxbox\s+(?:one\s+)?series\s*s\b/ },
  { model: "Xbox One X", resale: 140, sales: 16,
    pattern: /\bxbox\s+one\s*x\b/ },
  // Lower of the 1TB ($112, 18 sales) and 500GB ($99, 14 sales) medians.
  { model: "Xbox One S", resale: 99, sales: 14,
    pattern: /\bxbox\s+one\s*s\b/, exclude: /\b(?:all[- ])?digital\b/ },
  { model: "Xbox One", resale: 100, sales: 15,
    pattern: /\bxbox\s+one\b/, exclude: /\b(?:all[- ])?digital\b/ },
  { model: "PlayStation 5 Digital", resale: 420, sales: 17,
    pattern: /\b(?:ps5|playstation\s*5)\b[\s\S]*\bdigital\b|\bdigital\b[\s\S]*\b(?:ps5|playstation\s*5)\b/,
    exclude: /\bpro\b/ },
  { model: "PlayStation 5", resale: 430, sales: 20,
    pattern: /\b(?:ps5|playstation\s*5)\b/,
    exclude: /\bpro\b/ },
  { model: "PlayStation 4 Pro", resale: 140, sales: 17,
    pattern: /\b(?:ps4|playstation\s*4)\s*pro\b/ },
  { model: "PlayStation 4 Slim", resale: 102, sales: 13,
    pattern: /\b(?:ps4|playstation\s*4)\b[\s\S]*\bslim\b/ },
  { model: "PlayStation 4", resale: 90, sales: 9,
    pattern: /\b(?:ps4|playstation\s*4)\b/ },
  // Lower of the gray ($95, 19 sales) and turquoise ($106, 16 sales) medians.
  { model: "Nintendo Switch Lite", resale: 95, sales: 19,
    pattern: /\bswitch\s+lite\b/ },
].map((entry) => ({ category: "Game Consoles", ...entry })).concat([
  // pcprice.watch eBay sold medians (June and October 2026): T480 EUR 175,
  // T470 EUR 140; one US i5/8GB/256GB T480 sold for $149.99 in August 2026.
  // Rounded down toward the US sale for working i5 units.
  { model: "ThinkPad T480", resale: 160, pattern: /\bt480\b/ },
  { model: "ThinkPad T470", resale: 130, pattern: /\bt470\b/ },
].map((entry) => ({ category: "Business Laptops", ...entry }))).concat(
  // eBay sold listings checked on 2026-11-13: used, working units only (parts,
  // broken, bundles, lots and accessories removed), and "best offer
  // accepted" sales left out because eBay hides what they really sold for.
  // The median is used, or the lower quartile when prices spread widely
  // (upper quartile over 1.6x the lower), rounded down to $5. These are the
  // models BagSpec analyzes most that had no sold reference, so they could
  // never reach BUY. `sales` is how many sales the figure came from.
  [
    { model: "Sony WH-1000XM5", resale: 110, sales: 80, pattern: /\bwh-?1000\s*xm5\b/ },
    { model: "Sony WH-1000XM4", resale: 105, sales: 46, pattern: /\bwh-?1000\s*xm4\b/ },
    { model: "Sony WH-1000XM3", resale: 50, sales: 76, pattern: /\bwh-?1000\s*xm3\b/ },
    { model: "Apple AirPods Max", resale: 120, sales: 59, pattern: /\bairpods\s+max\b/ },
    { model: "Bose QuietComfort Ultra headphones", resale: 150, sales: 57,
      pattern: /\b(?:qc|quiet\s*comfort)\s*ultra\b/, exclude: /\b(?:ear)?buds\b/ },
    { model: "Bose QuietComfort 45", resale: 85, sales: 81, pattern: /\b(?:qc|quiet\s*comfort)\s*45\b/ },
    { model: "Bose QuietComfort 35", resale: 65, sales: 66, pattern: /\b(?:qc|quiet\s*comfort)\s*35\b/ },
    { model: "Beats Studio3", resale: 55, sales: 68, pattern: /\bbeats\b[\s\S]*\bstudio\s*3\b/ },
    { model: "Beats Solo3", resale: 30, sales: 78, pattern: /\bbeats\b[\s\S]*\bsolo\s*3\b/ },
  ].map((entry) => ({ category: "Headphones", checked: "2026-11-13", ...entry })),
  [
    { model: "Bose SoundLink Flex", resale: 65, sales: 92, pattern: /\bsoundlink\s+flex\b/ },
    { model: "Bose SoundLink Mini", resale: 55, sales: 88, pattern: /\bsoundlink\s+mini\b/ },
    { model: "Bose SoundLink Color", resale: 40, sales: 93, pattern: /\bsoundlink\s+colou?r\b/ },
    { model: "JBL Charge 5", resale: 70, sales: 75, pattern: /\bjbl\b[\s\S]*\bcharge\s*5\b/ },
  ].map((entry) => ({ category: "Premium Audio", checked: "2026-11-13", ...entry })),
  [
    { model: "PlayStation 3", resale: 80, sales: 72, pattern: /\b(?:ps3|playstation\s*3)\b/ },
    { model: "Xbox 360", resale: 50, sales: 55, pattern: /\bxbox\s*360\b/ },
    { model: "Nintendo Wii", resale: 25, sales: 46, pattern: /\bwii\b/, exclude: /\bwii\s*u\b/ },
  ].map((entry) => ({ category: "Game Consoles", checked: "2026-11-13", ...entry })),
  [
    { model: "Dell Latitude 5420", resale: 190, sales: 47, pattern: /\blatitude\s*5420\b/, exclude: /\brugged\b/ },
    { model: "Dell Latitude 5400", resale: 65, sales: 61, pattern: /\blatitude\s*5400\b/, exclude: /\brugged\b/ },
    { model: "HP EliteBook 850 G5", resale: 145, sales: 62, pattern: /\b850\s*g5\b/ },
    { model: "HP EliteBook 840 G5", resale: 140, sales: 74, pattern: /\b840\s*g5\b/ },
  ].map((entry) => ({ category: "Business Laptops", checked: "2026-11-13", ...entry })),
).map((entry) => ({ source: entry.checked ? "eBay sold listings (used, working)" : undefined, ...entry }));

// Without a sold reference, resale comes from active asking prices, which
// run above what items sell for. The lower quartile of asking prices is
// multiplied by a sold rate that adjusts itself per category from models
// that do have a sold price (see sold-rate.js).

// Sold-quantity evidence (see getSoldEvidence). Sellers with many sales are
// mostly refurbishers whose units carry a warranty, so their prices run
// above a typical used sale and are discounted.
const SOLD_EVIDENCE_DAILY_LOOKUPS = 150;
const SOLD_EVIDENCE_LISTINGS_PER_MODEL = 8;
const SOLD_EVIDENCE_MIN_SALES = 5;
// Sales from at least this many different sellers; one seller's listing
// alone set the 2DS XL and Master System at $315.
const SOLD_EVIDENCE_MIN_SELLERS = 3;
const SOLD_EVIDENCE_RATE = 0.9;

// Conservative parts-and-supplies costs by repair type. The AI only names
// the repair type; it never sets the price. A repair type missing here, or
// not named in the listing itself, can reach WATCH but never BUY.
const REPAIR_PARTS_CHECKED = "2026-10-20";
const REPAIR_PARTS = {
  missing_storage: { default: 25 },
  missing_ram: { default: 20 },
  missing_storage_and_ram: { default: 45 },
  battery: { "Business Laptops": 45, MacBook: 85, "Game Consoles": 25,
    "Graphing Calculators": 15, Headphones: 20, "Premium Audio": 25, Cameras: 30 },
  charger: { "Business Laptops": 20, MacBook: 35, default: 15 },
  software: { default: 0 },
  fan_or_thermal: { default: 20 },
  keyboard: { "Business Laptops": 35, MacBook: 150 },
  screen: { "Business Laptops": 75, MacBook: 300, Cameras: 60, "Game Consoles": 25 },
  hinge: { "Business Laptops": 30, "Game Consoles": 15 },
  joycon_drift: { "Game Consoles": 12 },
  disc_drive: { "Game Consoles": 35 },
  lamp: { Projectors: 60 },
  earpads: { Headphones: 15 },
};

// The listing itself must state the fault, in the same clause as the part,
// not merely mention the part ("comes with battery" is not a battery fault). This keeps the AI from
// inventing a cheap diagnosis such as a "TPM failure" or a battery swap for
// an unexplained fault.
const FAULT_WORDS =
  "bad|dead|broken|cracked|damaged|failed|failing|faulty|swollen|bulging|weak|worn|torn|peeling|missing|needs?|replace\\w*|won't|doesn't|does not|don't|do not|will not|not working|not charging|no longer|stuck|sticky|loose|lines?|flicker\\w*|stopped";
function statedFault(part) {
  return new RegExp(
    `\\b(?:${FAULT_WORDS})\\b[^.!?,;\\n]{0,30}\\b(?:${part})|\\b(?:${part})\\b[^.!?,;\\n]{0,30}\\b(?:${FAULT_WORDS})\\b`
  );
}
const REPAIR_EVIDENCE = {
  missing_storage: /\b(?:no|missing|without)\s+(?:ssd|hdd|hard\s*drive|storage|drive)\b/,
  missing_ram: /\b(?:no|missing|without)\s+(?:ram|memory)\b/,
  missing_storage_and_ram: /\b(?:no|missing|without)\s+(?:ram|memory)\b[\s\S]*\b(?:ssd|hdd|hard\s*drive|storage|drive)\b|\b(?:no|missing|without)\s+(?:ssd|hdd|hard\s*drive|storage|drive)\b[\s\S]*\b(?:ram|memory)\b/,
  // Includes "no battery": an item untested only because none came with it.
  battery: new RegExp(statedFault("batter(?:y|ies)").source +
    "|\\b(?:no|without)\\s+(?:\\w+\\s+)?batter(?:y|ies)\\b"),
  charger: /\b(?:no|missing|without)\s+(?:charger|power\s+(?:adapter|cord|supply)|ac\s+adapter|adapter|charging\s+cable)\b/,
  software: /\b(?:no\s+os|needs?\s+(?:os|windows|reinstall)|boots?\s+to\s+bios|password|reinstall)\b/,
  fan_or_thermal: /\b(?:overheat\w*|thermal\s+shut\w*)\b|\bfan\s+(?:error|noise|noisy|loud|grind\w*|rattl\w*|not\s+spinning|failure|issue)|\b(?:loud|noisy|bad|dead|broken|faulty)\s+fan\b/,
  keyboard: statedFault("keyboard|keys"),
  screen: statedFault("screen|lcd|display|panel"),
  hinge: statedFault("hinges?"),
  joycon_drift: /\bdrift\w*\b/,
  disc_drive: statedFault("(?:disc|disk|optical)\\s+drive|discs?"),
  lamp: statedFault("lamp|bulb"),
  earpads: statedFault("ear\\s?pads?|ear\\s?cushions?|cushions?"),
};

function isMacBook(title) {
  return /\bmacbook\b/i.test(String(title || ""));
}

// Returns the reference parts cost, or null when the repair is unknown for
// this item or the listing does not state the fault.
export function getRepairPartsCost(faultType, listing, evidence) {
  const prices = REPAIR_PARTS[faultType];
  if (!prices || !REPAIR_EVIDENCE[faultType]?.test(evidence)) return null;
  const key = isMacBook(listing.title) && prices.MacBook !== undefined
    ? "MacBook"
    : listing.category;
  return prices[key] ?? prices.default ?? null;
}

// Titles that name an accessory, a fake or a different product than the
// model they mention: "PlayStation Portal for PS5", "Disc Drive for PS5
// Slim", "Xbox One Kinect", "Bose QC45 charging cable", "Switch Lite shell
// replacement", "HP ZBook 15 G5", "WH-1000XM5 replica". Each was priced as
// the device it names. Only phrases that mean the listing IS the part:
// repair titles such as "T480 shell cracked", "PS5 disc drive not working"
// or "PS4 Pro no power cord" keep their reference.
export const WRONG_ITEM_FOR_REFERENCE =
  /\b(?:portal|remote player|kinect|(?:disc )?drive (?:for|only)|replacement (?:disc )?drive|(?:charging |charger |usb[- ]?c? |power |aux |audio )?(?:cables?|cords?) (?:for|only)|(?:charging|charger|usb[- ]?c?|aux|audio) cables?$|(?:shells?|housing) (?:replacement|kit|only|for)|replacement (?:shells?|housing|kit)|replica|fake|clone|dupe|1:1|zbook|probook)\b/;

export function matchModelResale(title, category) {
  const text = String(title || "").toLowerCase();
  // "Xbox One S with cables and controller" lists extras, so only the part
  // before "with" is checked.
  if (WRONG_ITEM_FOR_REFERENCE.test(stripIncludedExtras(text))) return null;
  return MODEL_RESALE.find((entry) =>
    entry.category === category &&
    entry.pattern.test(text) &&
    !(entry.exclude && entry.exclude.test(text))
  ) || null;
}

// Highest all-in purchase cost that could still reach WATCH with free parts
// and no risk reserve, using the same fees, shipping, and thresholds as the
// full analysis. Anything above it cannot qualify, so it skips the AI call.
function maxViableBuyCost(resale, category) {
  const { watchProfit, watchRoi } = getDecisionThresholds(category);
  const roi = watchRoi / 100;
  const packingCost = 5;
  const outboundShipping = getOutboundShippingEstimate(category);

  const ebayNet = resale - (resale * 0.136 + 0.4) - outboundShipping - packingCost;
  const ebayMax = Math.min(
    ebayNet - watchProfit,
    (ebayNet - roi * (packingCost + outboundShipping)) / (1 + roi)
  );

  const localNet = resale * getLocalResaleRate(category) - 5;
  const localMax = Math.min(
    localNet - watchProfit,
    (localNet - roi * (packingCost + 5)) / (1 + roi)
  );

  return roundMoney(Math.max(ebayMax, localMax, 0));
}

function getModelPriceRejectReason(title, category, buyCost) {
  const entry = matchModelResale(title, category);
  if (!entry) return null;

  const ceiling = maxViableBuyCost(entry.resale, category);
  if (Number(buyCost) <= ceiling) return null;

  return `${entry.model} typically sells for about $${entry.resale} working; ` +
    `buy cost $${Number(buyCost).toFixed(2)} is above the $${ceiling.toFixed(2)} ` +
    "ceiling where even a free repair could reach WATCH";
}

export { REPAIR_SEARCH_TERMS, SEARCH_TERMS };

// The searches table may still hold retired categories until /setup-v2 is
// run again, so they are dropped here.
export function activeSearches(searches) {
  return (searches || []).filter((search) =>
    !RETIRED_CATEGORIES.has(search.profile_key || search.category || search.name));
}

// The auction search for this cycle, rotating through categories, or null
// when it is a low-yield category's skipped turn.
export function pickAuctionSearch(searches, scanSlot) {
  if (!searches.length) return null;
  const search = searches[(scanSlot + 3) % searches.length];
  const turn = Math.floor((scanSlot + 3) / searches.length);
  const every = AUCTION_EVERY_TURNS[search.profile_key || search.category || search.name] || 1;
  return turn % every === 0 ? search : null;
}

// The working-item flip search for this cycle (every third cycle, rotating
// through categories and their terms), or null.
export function pickFlipSearch(searches, scanSlot) {
  if (!searches.length || scanSlot % FLIP_SEARCH_EVERY_CYCLES !== 0) return null;
  const flipTurn = Math.floor(scanSlot / FLIP_SEARCH_EVERY_CYCLES);
  const search = searches[flipTurn % searches.length];
  return { search, query: getSearchTerm(search, Math.floor(flipTurn / searches.length)) };
}

export function getSearchTerm(search, scanSlot, termLists = SEARCH_TERMS) {
  const category = search.profile_key || search.category || search.name;
  const terms = termLists[category];
  return terms ? terms[scanSlot % terms.length] : search.query;
}

function getSellerEvidence(listing, details = {}) {
  return [listing.title, listing.condition, details.shortDescription,
    details.conditionDescription, details.fullDescription]
    .filter(Boolean).join(" ").replace(/<[^>]*>/g, " ")
    .replace(/&(?:nbsp|amp|quot|#39);/gi, " ").toLowerCase();
}

function ebayBuyerContext(env) {
  const zip = String(env.BUYER_ZIP || "83440");
  if (!/^\d{5}$/.test(zip)) throw new Error("BUYER_ZIP must be a five-digit US ZIP code");
  return "contextualLocation=" + encodeURIComponent("country=US,zip=" + zip);
}
function quotedShipping(options) {
  const costs = (options || []).filter(o => o.shippingCostType !== "LOCAL_PICKUP")
    .map(o => o.shippingCost?.value).filter(v => v !== undefined && v !== null)
    .map(Number).filter(v => Number.isFinite(v) && v >= 0);
  return costs.length ? Math.min(...costs) : null;
}
function savedShippingQuote(details) {
  const costs = (details.shippingDetails || []).filter(o => o.type !== "LOCAL_PICKUP")
    .map(o => o.cost).filter(v => v !== undefined && v !== null)
    .map(Number).filter(v => Number.isFinite(v) && v >= 0);
  return costs.length ? Math.min(...costs) : null;
}

export function isHandheldTitle(title) {
  return /\b(?:[23]ds|dsi|ds\s?lite|nintendo\s+ds|switch\s+lite|game\s?boy|psp|ps\s?vita)\b/i
    .test(String(title || ""));
}

// The simple, no-solder handheld faults named in the listing, if any.
export function getStatedHandheldFault(text) {
  const value = String(text || "").toLowerCase();
  const faults = {
    hinge: REPAIR_EVIDENCE.hinge,
    screen: REPAIR_EVIDENCE.screen,
    battery: REPAIR_EVIDENCE.battery,
    joycon_drift: REPAIR_EVIDENCE.joycon_drift,
    shell: statedFault("shell|housing|case|buttons?|shoulder|trigger"),
  };
  return Object.keys(faults).find((key) => faults[key].test(value)) || null;
}

export function getUnverifiedConsoleReason(listing, details = {}) {
  if (listing.category !== "Game Consoles") return null;
  const text = getSellerEvidence(listing, details);
  const forParts = /\b(?:for parts|parts or repair|not working|read description|as[- ]is)\b/.test(text) ||
    /\bparts\b/i.test(listing.condition || "");
  if (!forParts) return null;
  if (/\b(?:ylod|r\s?lod|blod|yellow light of death|red light of death|blue light of death|red ring|rest mode error|overheats?|shuts? off|turns? off|freezes?)\b/.test(text))
    return "Seller reports a console fault beyond a missing drive";
  const negative = /\b(?:not tested|untested|unable to test)\b/.test(text) || /\b(?:does not|doesn't|will not|won't|cannot|can't|fails to|no)\s+(?:fully\s+)?(?:boot|power|turn on|start|work)\b/.test(text);
  // Broken Nintendo handhelds are usually listed "for parts" for a cracked
  // hinge, shell, screen, battery or stick, without saying they boot. That
  // rule rejected ~390 consoles a week, so a handheld with a stated, simple
  // fault passes as long as the seller doesn't say it won't power on.
  if (isHandheldTitle(listing.title) && !negative && getStatedHandheldFault(text)) return null;
  // "Powers On - Does Not Read" names the fault: a disc drive, a priced
  // repair. Rejecting these lost GameCubes and PS2s at $60-70.
  // A power light is not proof, nor is "powers on? no"; no video or a bad
  // HDMI port is a board fault, not the drive.
  const powersOn = /(?<!light\s)\b(?:powers?|turns?) on\b(?!\s*(?:\?|:|-?\s*no\b))/.test(text);
  const displayFault = /\bno (?:video|picture|display|signal|image|output)\b|\bblack screen\b|\bhdmi\b/.test(text);
  if (!negative && powersOn && !displayFault &&
      /\b(?:does not|doesn't|won't|will not|not|no|cannot|can't)\s+(?:read|reading|load|loading)\s*(?:dis[ck]s?|games?|ps[12] (?:or ps[12] )?dis[ck]s?)?\b|\bdis[ck] (?:drive|reader|tray) (?:not working|broken|bad|issue|doesn't work)\b/.test(text)) {
    return null;
  }
  const boots = /\b(?:boots? (?:to|into) (?:the )?(?:menu|dashboard|xmb|recovery|system software)|powers? on (?:to|and) |turns? on (?:to|and) |tested (?:and )?working|plays? (?:ps[123] )?games?|displays? (?:the )?(?:menu|dashboard|install screen))\b/.test(text);
  if (!boots || negative)
    return "For-parts console has no clear seller proof of booting; missing storage may not be the only fault";
  return null;
}

export function getSellerRejectReason(listing, details = {}) {
  const text = getSellerEvidence(listing, details);
  if (/\b(?:liquid damage|water damage|corrosion|burnt board|burned board|icloud locked|activation locked|mdm locked|bios password|computrace)\b/.test(text))
    return "Seller reports liquid/board damage or a device lock";
  // Handheld screens are clip-in ribbon swaps, so only other devices are
  // rejected for display damage.
  if (!isHandheldTitle(listing.title) &&
      /\b(?:(?:damaged|broken|cracked|shattered|nonworking)\s+(?:lcd|screen|display|panel)|(?:lcd|screen|display|panel)\s+(?:is\s+)?(?:damaged|broken|cracked|shattered|nonworking))\b/.test(text))
    return "Seller reports display damage; simple-parts repair estimate is unreliable";
  if (/\b(?:does not|doesn't|will not|won't|cannot|can't|unable to|fails to)\s+(?:boot|power on|turn on)|\bno power\b|\bdead motherboard\b/.test(text))
    return "Seller reports no boot/power; the fault is unverified";
  if (listing.category === "Business Laptops" &&
      /\b(?:thinkpad\s+[rtx]6[01]|core\s*2\s*duo|pentium\s*[34]|celeron\s*m)\b/.test(text))
    return "Vintage laptop has insufficient resale room for this repair workflow";
  if (listing.category === "Business Laptops") return getOldLaptopReason(listing, details);
  return null;
}

// Laptops released before 2017 (pre-7th-generation Intel) or with
// low-end processors rarely sell for enough to cover a repair. Item
// specifics catch the many titles that omit the processor or year.
function getOldLaptopReason(listing, details = {}) {
  const specifics = details.itemSpecifics || {};
  const cpu = String(specifics.Processor || "").toLowerCase().trim();
  const title = String(listing.title || "").toLowerCase();
  const text = title + " " + cpu;
  const releaseYear = Number(specifics["Release Year"]);

  if (/^(?:not included|no|none|n\/a|missing)$/.test(cpu))
    return "Processor or logic board is not included";
  if (/\b(?:celeron|pentium|atom|turion|athlon|sempron|core\s*2|core duo|amd a\d{1,2}|windows\s+(?:xp|vista|7|8))\b/.test(text))
    return "Low-end or obsolete platform has too little resale value";
  const generation = cpu.match(/\b(\d{1,2})(?:st|nd|rd|th)\s+gen\b/);
  if ((generation && Number(generation[1]) < 7) ||
      /\bi[357][- ]?[2-6]\d{3}[a-z]{0,2}\b/.test(text))
    return "Pre-7th-generation Intel laptop is below the target value floor";
  if ((Number.isFinite(releaseYear) && releaseYear > 1990 && releaseYear < 2017) ||
      /\b(?:200\d|201[0-6])\b/.test(title))
    return "Laptop released before 2017 is below the target value floor";
  if (/\b(?:latitude\s+(?:rugged\s+)?[57]4[01]4|latitude\s+e\d{4}|thinkpad\s+[tlxw][2-5][0-6]0[sp]?|elitebook\s+\d{3,4}[a-z]?\s+g[1-3]|elitebook\s+\d{4}[pw]|probook\s+\d{3}\s+g[1-3]|compaq|a1(?:181|278|286|297|342|369|370|398|465|466|502))\b/.test(title))
    return "Laptop model predates 2017 and is below the target value floor";
  return null;
}

export function getBuyBudget(env = {}) {
  const value = Number(String(env.BUY_BUDGET_USD ?? "").trim() || NaN);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_BUY_BUDGET_USD;
}

// Most BagSpec will ever suggest spending, all-in. Items between the usual
// budget and this stretch limit need a bigger profit (STRETCH_THRESHOLDS).
// Set with BUY_STRETCH_USD; without it the usual budget is the limit.
export function getSpendLimit(env = {}) {
  const budget = getBuyBudget(env);
  const stretch = Number(String(env.BUY_STRETCH_USD ?? "").trim() || NaN);
  return Number.isFinite(stretch) && stretch > budget ? stretch : budget;
}

// True when an all-in cost is over the usual budget (a stretch buy).
export function isStretchCost(cost, env = {}) {
  return Number(cost) > getBuyBudget(env);
}

// Highest item price (before shipping) that can still fit the budget.
export function getMaxItemPrice(env = {}) {
  return Math.floor(getSpendLimit(env) / (1 + SALES_TAX_RATE));
}

// Most a Best Offer listing may cost all-in at its asking price.
export function getBestOfferCeiling(env = {}) {
  // With a stretch limit, an asking price whose opening offer (85%) is
  // already over the limit can never work, so the ceiling stops there.
  const limit = getSpendLimit(env);
  const budget = getBuyBudget(env);
  const ceiling = limit > budget
    ? Math.max(budget * BEST_OFFER_BUDGET_MULTIPLIER, limit / BEST_OFFER_MIN_SHARE_OF_ASKING)
    : budget * BEST_OFFER_BUDGET_MULTIPLIER;
  return Math.round(ceiling * 100) / 100;
}

export function acceptsOffers(buyingOptions) {
  return Array.isArray(buyingOptions) && buyingOptions.includes("BEST_OFFER");
}

// A cost is affordable when it fits the budget, or when the listing takes
// offers and asks no more than the Best Offer ceiling.
export function isAffordable(cost, env = {}, offers = false) {
  return cost <= getSpendLimit(env) || (offers && cost <= getBestOfferCeiling(env));
}

// An offer deal needs the seller to accept less than the asking price.
export function isOfferDeal(cost, env = {}, offers = false) {
  return offers && cost > getBuyBudget(env) && cost <= getBestOfferCeiling(env);
}

// The most to offer is the highest price that still makes the BUY profit and
// return within budget (the same math as an auction's max bid). It is only
// realistic when it is a fair share of the asking price.
export function getBestOfferPlan({ maxOffer, askingPrice }) {
  const minRealistic = Math.ceil(Number(askingPrice || 0) * BEST_OFFER_MIN_SHARE_OF_ASKING);
  return { maxOffer, minRealistic, realistic: maxOffer >= minRealistic && maxOffer > 0 };
}

function overBudgetClassification(cost, budget) {
  return {
    status: "rejected",
    analysisStatus: "filtered",
    score: 0,
    recommendation: "PASS",
    reasoning: `Over budget: about $${Number(cost).toFixed(2)} all-in, the most BagSpec will suggest is $${budget}`,
  };
}

// eBay filter dates use whole seconds: 2026-11-10T20:00:00Z.
export function toEbayDate(ms) {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

// SQLite-style UTC timestamp; falls back to now for a missing date.
function toSqlDate(value) {
  const parsed = Date.parse(value || "");
  return new Date(Number.isFinite(parsed) ? parsed : Date.now())
    .toISOString().replace("T", " ").slice(0, 19);
}

export function isAuctionInWindow(endDate, now = Date.now()) {
  const endsAt = Date.parse(endDate || "");
  return Number.isFinite(endsAt) &&
    endsAt >= now + AUCTION_MIN_MINUTES_LEFT * 60000 &&
    endsAt <= now + AUCTION_WINDOW_HOURS * 3600000;
}

// Highest bid (before shipping and tax) that still earns buyProfit at a
// buyRoi% return and keeps the all-in cost within budget.
export function getAuctionMaxBid({
  netForBuyAndProfit, otherInvestment, buyProfit, buyRoi, inboundShipping, budget,
}) {
  const roi = buyRoi / 100;
  const maxAllIn = Math.min(
    netForBuyAndProfit - buyProfit,
    (netForBuyAndProfit - roi * otherInvestment) / (1 + roi),
    budget
  );
  return Math.max(0, Math.floor(maxAllIn / (1 + SALES_TAX_RATE) - inboundShipping));
}

// The deal's money math at one all-in purchase cost. Used for the listing's
// own price and, by solveMaxBid, for every candidate bid or offer.
export function computeDealMath({
  ebayResale, localResaleRate, partsCost, purchaseCost, successProbability,
  outboundShipping, packingCost = 5, minReserve = 5,
}) {
  const localResale = roundMoney(ebayResale * localResaleRate);
  const ebayFee = roundMoney(ebayResale * 0.136 + 0.4);
  const riskReserve = roundMoney(Math.min(50, Math.max(minReserve,
    ((100 - successProbability) / 100) * purchaseCost * 0.35)));
  const ebayProfit = roundMoney(ebayResale - ebayFee - outboundShipping - packingCost -
    purchaseCost - partsCost - riskReserve);
  const localProfit = roundMoney(localResale - purchaseCost - partsCost - riskReserve - 5);
  const recommendedChannel = ebayProfit > localProfit + LOCAL_PREFERENCE_DOLLARS ? "eBay" : "Local";
  const estimatedProfit = recommendedChannel === "eBay" ? ebayProfit : localProfit;
  const investment = purchaseCost + partsCost + packingCost +
    (recommendedChannel === "eBay" ? outboundShipping : 5);
  const roiPercent = investment > 0 ? roundMoney((estimatedProfit / investment) * 100) : 0;
  return {
    localResale, ebayFee, riskReserve, ebayProfit, localProfit,
    recommendedChannel, estimatedProfit, investment, roiPercent,
  };
}

// Highest whole-dollar bid (or Best Offer) whose all-in cost still clears
// the BUY profit and return. Each candidate is judged with the thresholds
// and risk reserve of its own cost: sizing at today's $30 bid used the
// cheap-item bar, so a $87 max bid ($103 all-in) fell short of the bar it
// was meant to protect.
export function solveMaxBid({ inboundShipping = 0, budget, category, buyBudget = budget, ...math }) {
  const shipping = Number(inboundShipping) || 0;
  for (let bid = Math.floor(budget / (1 + SALES_TAX_RATE) - shipping); bid >= 0; bid -= 1) {
    const allIn = roundMoney((bid + shipping) * (1 + SALES_TAX_RATE));
    if (allIn > budget) continue;
    const deal = computeDealMath({ ...math, purchaseCost: allIn });
    const bar = getDecisionThresholds(category, buyBudget, allIn);
    if (deal.estimatedProfit >= bar.buyProfit && deal.roiPercent >= bar.buyRoi) return bid;
  }
  return 0;
}

// Current price of a search result: the current bid for auctions.
export function getListedPrice(item) {
  const value = Number(item?.currentBidPrice?.value ?? item?.price?.value ?? 0);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function getCategoryProfile(category) {
  return CATEGORY_PROFILES[category] || null;
}

function getLocalResaleRate(category) {
  return getCategoryProfile(category)?.localResaleRate ?? 0.85;
}

export function getDecisionThresholds(category, buyBudget = DEFAULT_BUY_BUDGET_USD, purchaseCost = null) {
  // Over the usual budget (up to the stretch limit), tying up more money
  // needs a bigger profit: at least the stretch bar and never less than the
  // category's usual bar, so a $151 item is never easier than a $149 one.
  if (purchaseCost !== null && Number(purchaseCost) > buyBudget) {
    const usual = getDecisionThresholds(category, buyBudget, buyBudget);
    return Object.fromEntries(Object.entries(STRETCH_THRESHOLDS)
      .map(([key, value]) => [key, Math.max(value, usual[key])]));
  }
  // A buy of $75 or less, where a $40-50 profit is rare: $25 profit at a
  // 50%+ return is still worth the work. This follows the item's own cost,
  // so raising the budget does not raise the bar for cheap items.
  if (buyBudget <= 75 || (purchaseCost !== null && Number(purchaseCost) <= 75)) {
    return {
      buyProfit: 25,
      buyRoi: 50,
      watchProfit: 15,
      watchRoi: 35,
      targetProfit: 25,
    };
  }

  const smallerItemCategories = new Set([
    "Game Consoles",
    "Headphones",
    "Earbuds",
    "Premium Audio",
  ]);

  // Calculators sell for well under $100, so smaller profits still pay.
  if (category === "Graphing Calculators") {
    return {
      buyProfit: 25,
      buyRoi: 50,
      watchProfit: 15,
      watchRoi: 35,
      targetProfit: 25,
    };
  }

  if (smallerItemCategories.has(category)) {
    return {
      buyProfit: 40,
      buyRoi: 45,
      watchProfit: 25,
      watchRoi: 30,
      targetProfit: 40,
    };
  }

  return {
    buyProfit: 50,
    buyRoi: 50,
    watchProfit: 30,
    watchRoi: 30,
    targetProfit: 50,
  };
}

async function setupScannerV2(env) {
  const { results: columns } = await env.DB.prepare(
    "PRAGMA table_info(searches)"
  ).all();
  const columnNames = new Set(columns.map((column) => column.name));

  if (!columnNames.has("category_id")) {
    await env.DB.prepare(
      "ALTER TABLE searches ADD COLUMN category_id TEXT"
    ).run();
  }

  if (!columnNames.has("profile_key")) {
    await env.DB.prepare(
      "ALTER TABLE searches ADD COLUMN profile_key TEXT"
    ).run();
  }

  // Searches are configuration, not listing history. Replace the old set so
  // databases with a UNIQUE(query) constraint cannot conflict with V2.
  await env.DB.prepare("DELETE FROM searches").run();

  const statements = V2_SEARCHES.map(
    ([id, category, query, categoryId, maxPrice]) =>
      env.DB.prepare(`
        INSERT INTO searches (
          id, name, query, max_price, enabled,
          category_id, profile_key
        )
        VALUES (?, ?, ?, ?, 1, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          query = excluded.query,
          max_price = excluded.max_price,
          enabled = 1,
          category_id = excluded.category_id,
          profile_key = excluded.profile_key
      `).bind(
        id,
        category,
        query,
        maxPrice,
        categoryId,
        category
      )
  );

  await env.DB.batch(statements);

  const retired = await env.DB.prepare(`
    UPDATE listings
    SET
      status = 'rejected',
      analysis_status = 'filtered',
      recommendation = 'PASS',
      reasoning = 'Retired from the active queue by the Scanner V2 category upgrade'
    WHERE
      status = 'candidate'
      AND analysis_status IN ('awaiting_details', 'details_ready')
      AND category NOT IN (
        'Business Laptops',
        'Game Consoles',
        'Graphing Calculators',
        'Headphones',
        'Earbuds',
        'Premium Audio',
        'Projectors',
        'Cameras'
      )
  `).run();

  return {
    status: "BagSpec Scanner V2 configured",
    existingListingsPreserved: true,
    oldQueueItemsRetired: Number(retired.meta?.changes || 0),
    enabledSearches: V2_SEARCHES.map(
      ([, category, query, categoryId, maxPrice]) => ({
        category,
        query,
        ebayCategoryId: categoryId,
        maxPrice,
      })
    ),
    next: "POST /scan with Content-Type: application/json to run the first targeted scan",
  };
}

export function getAccessoryRejectReason(title) {
  const text = String(title || "").toLowerCase();

  const accessoryRules = [
    {
      pattern:
        /\b(?:replacement\s+)?(?:laptop|notebook|chromebook)\s+battery(?:\s+pack)?\b/,
      reason: "Replacement battery rather than a complete device",
    },
    {
      pattern:
        /\b(?:li-ion|lithium[- ]ion)\s+(?:laptop\s+)?battery(?:\s+pack)?\b/,
      reason: "Battery pack rather than a complete device",
    },
    {
      pattern: /\bbattery\s+pack\b/,
      reason: "Battery pack rather than a complete device",
    },
    {
      pattern:
        /\b(?:lcd|led)\s+(?:screen|display)\s+(?:for|compatible with)\b/,
      reason: "Replacement display rather than a complete device",
    },
    {
      pattern:
        /\b(?:charger|power adapter|ac adapter)\s+(?:for|compatible with)\b/,
      reason: "Power accessory rather than a complete device",
    },
    {
      pattern:
        /\b(?:hard drive hdd|hdd hard drive|memory ram|ram memory|base cover|display assembly|replacement lcd)\b/,
      reason: "Replacement component rather than a complete device",
    },
    {
      pattern:
        /\b(?:printer|labelwriter(?:\s+[\w-]+)?)\s+(?:replacement\s+)?parts?\s*[-:]\s*\S/i,
      reason: "Printer part rather than a complete label printer",
    },
    {
      pattern:
        /\b(?:front trim|top lid|printer lid|printhead|print head|platen roller)\s+(?:for|compatible with)\s+.*\b(?:printer|labelwriter)\b/i,
      reason: "Printer component rather than a complete device",
    },
    {
      pattern:
        /^\s*(?:memory|ram|hdd|ssd|hard drive|lcd|screen)\b.*\b(?:for|compatible with)\b/,
      reason: "Replacement component rather than a complete device",
    },
    {
      // "HP EliteBook 840 G11 Chassis" is an empty shell, not a laptop.
      pattern:
        /\b(?:chassis|housing|palm ?rest|logic board|motherboard|mainboard)(?:\s+only)?\s*$/,
      reason: "Empty chassis or board rather than a complete device",
    },
    {
      // "Nikon COOLPIX S9900 ... cords & manual only" has no camera.
      pattern:
        /\b(?:cords?|cables?|manuals?|chargers?|batter(?:y|ies)|box|case|strap|lens caps?|accessories|paperwork)\b(?:\s*(?:,|&|and|\+|\/)\s*(?:cords?|cables?|manuals?|chargers?|batter(?:y|ies)|box|case|strap|lens caps?|accessories|paperwork))*\s+only\b/,
      reason: "Accessories only, not the device",
    },
    {
      // One earbud or one side is worth a fraction of the set it is priced against.
      pattern:
        /\b(?:(?:left|right|l|r)(?:\s+side)?\s+(?:earbud|ear ?bud|airpod|earphone|ear piece|earpiece|bud|joy-?con)s?|(?:earbud|airpod|joy-?con)\s+(?:left|right)(?:\s+side)?(?:\s+only)?|single\s+(?:earbud|airpod|bud|joy-?con)|replacement\s+(?:earbud|airpod|bud))\b/,
      reason: "A single earbud or side, not the complete set",
    },
  ];

  for (const rule of accessoryRules) {
    if (rule.pattern.test(text)) {
      return rule.reason;
    }
  }

  return null;
}

const HEADPHONE_PART =
  /\b(?:replacement\s+)?(?:ear\s?pads?|ear\s?cushions?|headband (?:cover|cushion)|carrying case)\b/i;
export function isHeadphoneAccessoryTitle(title) {
  const text = String(title || "").toLowerCase();
  // "Needs earpads" names a repair, not what is for sale.
  const withoutRepairs = text.replace(/\b(?:needs?|requires?|missing|no|worn|torn|peeling|cracked)\s+(?:new\s+)?(?:ear\s?pads?|ear\s?cushions?|headband(?: cushion| cover)?)\b/g, " ");
  const device = stripIncludedExtras(withoutRepairs);
  if (!HEADPHONE_PART.test(device)) return false;
  // "Ear Pads for Bose QC35 Headphones": the part comes before "for".
  const forAt = device.search(/\b(?:for|compatible with|fits)\b/);
  if (forAt > 0 && HEADPHONE_PART.test(device.slice(0, forAt))) return true;
  return /\bonly\b/.test(device) || !/\b(?:headphones?|headset)\b/.test(device);
}

export function getCategoryRejectReason(title, category) {
  const text = String(title || "").toLowerCase();
  const profile = getCategoryProfile(category);

  if (profile?.requiredTitle && !profile.requiredTitle.test(text)) {
    return `Title does not look like a complete ${category} device`;
  }

  const categoryRules = {
    "Business Laptops": [
      {
        pattern:
          /\b(core 2 duo|core duo|intel atom|windows xp|windows vista)\b/i,
        reason: "Laptop platform is too old for the target resale market",
      },
      {
        pattern: /\b(?:i[357])[- ]?[1-6]\d{3}[a-z]{0,2}\b/i,
        reason: "Pre-7th-generation Intel laptop is below the target value floor",
      },
      {
        // Consumer families brought in 2005-2014 machines: "HP Pavilion
        // ZD7260US Pentium 4", "Pavilion AMD Turion X2", "Inspiron i5 4th Gen".
        // ("X1 Carbon 6th Gen" names the model generation, so a bare
        // "6th gen" is not enough.)
        pattern: /\b(?:pentium|celeron|turion|centrino|athlon|amd vision|a[4-9]-\d{4}[a-z]?|pavilion dv\d)\b|\bi[357]\s+[1-6](?:st|nd|rd|th)\s+gen|\b[1-6](?:st|nd|rd|th)\s+gen(?:eration)?\s+(?:intel|core)\b/i,
        reason: "Laptop platform is too old for the target resale market",
      },
      {
        // "Lenovo Legion 5 Bottom Case Cover", "ASUS ROG Strix G15 Motherboard".
        test: (text) =>
          /\b(?:motherboard|mainboard|logic board|palm ?rest|bottom (?:case|cover)|base cover|lcd (?:back )?cover|back cover|hinge cover|top cover|keyboard (?:only|replacement)|screen assembly)\b/.test(text) &&
          !/\b(?:laptop|notebook|no (?:ssd|hdd|ram|storage|hard drive)|boots?|powers? on|bios|cracked screen)\b/.test(text),
        reason: "Laptop part rather than a complete laptop",
      },
      {
        // The wider family list ("precision", "omen", "envy", "legion")
        // also names desktops, printers and handhelds.
        pattern: /\b(?:desktop|tower|all[- ]in[- ]one|aio|printer|sff|small form factor|mini pc|rog ally|legion go|steam deck)\b/i,
        reason: "Not a laptop (desktop, printer or handheld)",
      },
    ],
    "Game Consoles": [
      {
        pattern:
          /\b(controller|gamepad|joy-?con|dock|power supply|ac adapter|hdmi cable|disc|game|memory card)\s+only\b/i,
        reason: "Console accessory rather than a complete console",
      },
      {
        // "Elite Series 2 Controller for Xbox Series X" was priced against
        // Xbox Series X consoles and showed a fake $170 profit.
        test: isControllerOnlyTitle,
        reason: "Controller rather than a complete console",
      },
    ],
    Projectors: [
      {
        pattern:
          /\b(lamp|bulb|remote|mount|color wheel|dmd chip|projector screen)\s+only\b/i,
        reason: "Projector part or accessory rather than a complete projector",
      },
    ],
    "Premium Audio": [
      {
        pattern:
          /\b(driver|woofer|tweeter|grille|remote|stand|charging cradle)\s+only\b/i,
        reason: "Audio component or accessory rather than a complete device",
      },
    ],
    "Graphing Calculators": [
      {
        pattern:
          /\b(slide cover|case|cover|charging cable|cable|battery|manual)\s+only\b/i,
        reason: "Calculator accessory rather than a complete calculator",
      },
      {
        pattern: /\b(?:teacher pack|classroom (?:set|pack))\b/i,
        reason: "Classroom bundle rather than a single calculator",
      },
    ],
    Headphones: [
      {
        // "Bose Headphones 700 ... Needs Earpads" and "QC35 II w/ Carrying
        // Case" are complete headphones; "Ear Pads for WH-1000XM4" is not.
        test: isHeadphoneAccessoryTitle,
        reason: "Headphone part or accessory rather than complete headphones",
      },
      {
        pattern: /\b(?:left|right)\s+(?:side|ear|cup)\s+only\b/i,
        reason: "Single earcup rather than complete headphones",
      },
    ],
    Earbuds: [
      {
        test: (text) => getEarbudsRejectReason(text) !== null,
        reason: (text) => getEarbudsRejectReason(text),
      },
    ],
    Cameras: [
      {
        pattern:
          /\b(lens|battery grip|grip|strap|bag|case|charger|body cap|lens cap)\s+only\b/i,
        reason: "Camera accessory rather than a complete camera",
      },
      {
        pattern: /\bcamera\s+(?:bag|strap|case|backpack|cage|rig)\b/i,
        reason: "Camera accessory rather than a complete camera",
      },
      {
        pattern: /\b(?:disposable|instant|film|trail|security|dash|web)\s?cam(?:era)?\b/i,
        reason: "Camera type outside the target resale market",
      },
    ],
  };

  for (const rule of categoryRules[category] || []) {
    if (rule.test ? rule.test(text) : rule.pattern.test(text)) {
      return typeof rule.reason === "function" ? rule.reason(text) : rule.reason;
    }
  }

  return null;
}

// screeningCost is the lowest cost the listing can really have; it differs
// from totalBuyCost when the search result had no shipping quote.
export function classifyTitle(
  title,
  totalBuyCost,
  category,
  screeningCost = totalBuyCost,
  dealType = "repair"
) {
  const text = title.toLowerCase();
  const accessoryReason = getAccessoryRejectReason(title);

  if (accessoryReason) {
    return {
      status: "rejected",
      analysisStatus: "filtered",
      score: 0,
      recommendation: "PASS",
      reasoning: accessoryReason,
    };
  }

  const categoryReason = getCategoryRejectReason(title, category);

  if (categoryReason) {
    return {
      status: "rejected",
      analysisStatus: "filtered",
      score: 0,
      recommendation: "PASS",
      reasoning: categoryReason,
    };
  }

  const rejectionRules = [
    {
      pattern: /\b(empty box|box only|packaging only)\b/,
      reason: "Packaging only",
    },
    {
      pattern: /\b(no pcb|without pcb|missing pcb)\b/,
      reason: "Main circuit board is missing",
    },
    {
      pattern: /\b(housing|heatsink|shell|chassis)\s+only\b/,
      reason: "Only an enclosure or cooling component",
    },
    {
      pattern: /\b(screen|display|motherboard|logic board)\s+only\b/,
      reason: "Individual component rather than a complete device",
    },
    {
      pattern: /\b(lot of|parts lot|bulk lot)\b/,
      reason: "Bulk parts lot",
    },
    {
      pattern:
        /\b(icloud locked|activation locked|mdm locked|bios password|computrace)\b/,
      reason: "Device is locked or ownership status is risky",
    },
    {
      pattern:
        /\b(liquid damage|water damage|corrosion|burnt board|burned board)\b/,
      reason: "High-risk board damage",
    },
    {
      pattern:
        /\b(remote control|charger|power adapter|cable|mount|stand)\s+only\b/,
      reason: "Accessory only",
    },
    {
      pattern: /\b(for display only|dummy unit)\b/,
      reason: "Nonfunctional display unit",
    },
  ];

  for (const rule of rejectionRules) {
    if (rule.pattern.test(text)) {
      return {
        status: "rejected",
        analysisStatus: "filtered",
        score: 0,
        recommendation: "PASS",
        reasoning: rule.reason,
      };
    }
  }

  const priceReason = getModelPriceRejectReason(title, category, screeningCost);

  if (priceReason) {
    return {
      status: "rejected",
      analysisStatus: "filtered",
      score: 0,
      recommendation: "PASS",
      reasoning: priceReason,
    };
  }

  if (dealType === "flip") {
    // A "Used" listing that states a fault ("battery doesn't hold a
    // charge", "broken hinge") is a repair candidate, not a flip. Rejecting
    // it lost it entirely, since the repair search only looks at "For parts
    // or not working". The repair rules and AI analysis decide from here.
    if (flipFaultFound(text)) {
      return {
        ...classifyTitle(title, totalBuyCost, category, screeningCost, "repair"),
        dealType: "repair",
      };
    }

    return {
      status: "candidate",
      analysisStatus: "awaiting_details",
      // Below repair candidates, so flips never crowd repairs out of the
      // enrichment and analysis queues.
      score: 25,
      recommendation: "REVIEW",
      reasoning: "Working item to resell without repair",
    };
  }

  let score = 30;
  const positiveSignals = [];

  const repairSignals = [
    {
      pattern: /\bbattery\b/,
      label: "Possible battery replacement",
    },
    {
      pattern: /\bboot(?:s|ing)? to bios\b/,
      label: "Boots to BIOS",
    },
    {
      pattern: /\b(no|missing)\s+(hdd|ssd|hard drive|storage)\b/,
      label: "Missing replaceable storage",
    },
    {
      pattern: /\bno ram\b/,
      label: "Missing replaceable RAM",
    },
    {
      pattern: /\bno os\b/,
      label: "May only need an operating system",
    },
    {
      pattern: /\b(cracked|damaged|broken)\s+(screen|display)\b/,
      label: "Identified screen issue",
    },
    {
      pattern: /\bhinge\b/,
      label: "Identified hinge issue",
    },
    {
      pattern: /\b(fan|pump)\s+(issue|issues|problem|problems)\b/,
      label: "Identified cooling issue",
    },
    {
      pattern: /\boverheat|overheating\b/,
      label: "Possible cooling repair",
    },
    {
      pattern: /\b(power jack|charging port|charge port)\b/,
      label: "Identified power connector issue",
    },
    {
      pattern: /\b(won't charge|not charging)\b/,
      label: "Possible battery or charging repair",
    },
    {
      pattern: /\b(disc drive|optical drive|won't read|not reading discs?)\b/,
      label: "Identified disc-drive issue",
    },
    {
      pattern: /\b(lamp|bulb|color wheel)\b/,
      label: "Identified projector service item",
    },
    {
      pattern: /\b(feed|feeding|paper jam|label jam|roller|sensor)\b/,
      label: "Identified printer feed issue",
    },
  ];

  for (const signal of repairSignals) {
    if (signal.pattern.test(text)) {
      score += 8;
      positiveSignals.push(signal.label);
    }
  }

  if (
    category === "Business Laptops" ||
    category === "Game Consoles" ||
    category === "Graphing Calculators"
  ) {
    score += 10;
  } else if (
    category === "Headphones" ||
    category === "Earbuds" ||
    category === "Projectors" ||
    category === "Cameras"
  ) {
    score += 8;
  } else if (category === "Premium Audio") {
    score += 5;
  }

  if (totalBuyCost <= 50) {
    score += 12;
  } else if (totalBuyCost <= 100) {
    score += 6;
  }

  if (/\b(?:untested|not tested|unable to test)\b/.test(text)) {
    score -= 25;
  }
  if (/\b(?:as-is|as is)\b/.test(text)) {
    score -= 8;
  }
  if (/\b(?:no power|won't power on|doesn't power on|dead)\b/.test(text)) {
    score -= 30;
  }

  score = Math.max(5, Math.min(95, score));

  return {
    status: "candidate",
    analysisStatus: "awaiting_details",
    score,
    recommendation: "REVIEW",
    reasoning:
      positiveSignals.length > 0
        ? positiveSignals.join("; ")
        : "Complete device that requires more listing details",
  };
}

// Application tokens last about two hours; reuse one across the cycle's
// scan, enrichment, and comparable calls instead of requesting a new one
// for each.
let cachedEbayToken = null;

async function getEbayToken(env) {
  if (cachedEbayToken && cachedEbayToken.expiresAt > Date.now()) {
    return cachedEbayToken.value;
  }

  const response = await fetch(
    "https://api.ebay.com/identity/v1/oauth2/token",
    {
      method: "POST",
      headers: {
        Authorization:
          "Basic " +
          btoa(`${env.EBAY_CLIENT_ID}:${env.EBAY_CLIENT_SECRET}`),
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        scope: "https://api.ebay.com/oauth/api_scope",
      }),
    }
  );

  if (!response.ok) {
    throw new Error(
      `eBay token error ${response.status}: ${await response.text()}`
    );
  }

  const data = await response.json();
  const lifetimeSeconds = Number(data.expires_in) || 7200;
  cachedEbayToken = {
    value: data.access_token,
    expiresAt: Date.now() + (lifetimeSeconds - 300) * 1000,
  };

  return data.access_token;
}

async function scanListings(env) {
  let runId;

  try {
    await ensureRuntimeTables(env);
    const runResult = await env.DB.prepare(`
      INSERT INTO scan_runs (status)
      VALUES ('running')
    `).run();

    runId = runResult.meta.last_row_id;

    const { results: allSearches } = await env.DB.prepare(`
      SELECT *
      FROM searches
      WHERE enabled = 1
      ORDER BY id
    `).all();
    const searches = activeSearches(allSearches);

    const accessToken = await getEbayToken(env);

    let listingsFound = 0;
    let newListings = 0;
    let olderOrUndatedIgnored = 0;

    const scanSlot = Math.floor(Date.now() / (5 * 60 * 1000));
    const scanEvery = (search) => Math.max(1, Math.round(
      (getCategoryProfile(search.profile_key || search.category || search.name)
        ?.scanEveryMinutes || 5) / 5));
    const isDue = (search) =>
      (scanSlot + Number(search.id || 0)) % scanEvery(search) === 0;
    // Count only this search's own runs so every term gets its turn even
    // when the cadence and the number of terms share a factor.
    const searchTasks = searches.filter(isDue).map((search) => ({
      search,
      query: getSearchTerm(search, Math.floor(scanSlot / scanEvery(search)), REPAIR_SEARCH_TERMS),
      dealType: "repair",
    }));
    // One additional rotating niche query per cycle increases coverage
    // without doubling Browse API usage.
    const rotatingSearches = searches.filter((search) => {
      const category = search.profile_key || search.category || search.name;
      return (REPAIR_SEARCH_TERMS[category] || []).length > 1 &&
        (getCategoryProfile(category)?.scanEveryMinutes || 5) <= 10;
    });
    if (rotatingSearches.length) {
      const search = rotatingSearches[scanSlot % rotatingSearches.length];
      const ownSlot = Math.floor(scanSlot / scanEvery(search));
      const query = getSearchTerm(search, ownSlot + 1, REPAIR_SEARCH_TERMS);
      if (query !== getSearchTerm(search, ownSlot, REPAIR_SEARCH_TERMS)) {
        searchTasks.push({ search, query, dealType: "repair" });
      }
    }
    // A working-item flip search every third cycle, rotating through
    // categories. Working items are priced at market (in Nov 2026 flips
    // averaged $93 all-in against $87 asked for comparables), so they almost
    // never clear fees; the saved calls go to repairs.
    if (searches.length) {
      const flip = FLIP_SEARCHES_ENABLED ? pickFlipSearch(searches, scanSlot) : null;
      if (flip) searchTasks.push({ ...flip, dealType: "flip" });
      // One broken-item auction search per cycle for auctions ending soon,
      // where cheap deals happen. Offset so it rotates apart from flips.
      // Low-yield categories take only some of their turns.
      const auctionSearch = pickAuctionSearch(searches, scanSlot);
      if (auctionSearch) {
        searchTasks.push({
          search: auctionSearch,
          query: getSearchTerm(auctionSearch, Math.floor(scanSlot / searches.length) + 1),
          dealType: "auction",
        });
      }
      // Every other cycle, one Best Offer search for listings just over
      // budget whose sellers may accept less.
      if (scanSlot % BEST_OFFER_SEARCH_EVERY_CYCLES === 0) {
        const offerSearch = searches[(Math.floor(scanSlot / BEST_OFFER_SEARCH_EVERY_CYCLES) + 5) % searches.length];
        searchTasks.push({
          search: offerSearch,
          query: getSearchTerm(offerSearch, Math.floor(scanSlot / searches.length) + 2),
          dealType: "best_offer",
        });
      }
    }
    for (const { search, query, dealType } of searchTasks) {
      const ebayUrl = new URL(
        "https://api.ebay.com/buy/browse/v1/item_summary/search"
      );

      // Auction searches cover the whole category, so they need no keywords.
      if (!(dealType === "auction" && search.category_id)) {
        ebayUrl.searchParams.set("q", query);
      }
      ebayUrl.searchParams.set("limit", "200");
      ebayUrl.searchParams.set("sort", dealType === "auction" ? "endingSoonest" : "newlyListed");

      if (search.category_id) {
        ebayUrl.searchParams.set(
          "category_ids",
          search.category_id
        );
      }

      // Flips use fixed-price listings only: an auction's current bid is not
      // the price the item will sell for. The price floor keeps accessories
      // from filling the cheapest-first flip slots.
      const profileKey = search.profile_key || search.category || search.name;
      // Only ask eBay for items the owner can afford, so scanning and AI
      // effort is not spent on $300 laptops.
      const maxItemPrice = getMaxItemPrice(env);
      const flipMaxPrice = Math.min(
        getCategoryProfile(profileKey)?.flipMaxPrice || search.max_price,
        maxItemPrice
      );
      const flipMinPrice = Math.min(
        getCategoryProfile(profileKey)?.minimumComparablePrice || 0,
        Math.floor(maxItemPrice * 0.3)
      );
      const repairMaxPrice = Math.min(search.max_price, maxItemPrice);
      // Best Offer covers only the band above the normal searches' ceiling.
      const offerMaxPrice = Math.floor(getBestOfferCeiling(env) / (1 + SALES_TAX_RATE));
      ebayUrl.searchParams.set(
        "filter",
        dealType === "best_offer"
          ? `conditionIds:{3000|7000},buyingOptions:{BEST_OFFER},itemLocationCountry:US,price:[${Math.floor(getBuyBudget(env) / (1 + SALES_TAX_RATE)) + 1}..${offerMaxPrice}],priceCurrency:USD`
          : dealType === "flip"
          ? `conditionIds:{3000},buyingOptions:{FIXED_PRICE},itemLocationCountry:US,price:[${flipMinPrice}..${flipMaxPrice}],priceCurrency:USD`
          : dealType === "auction"
            ? `conditionIds:{7000},buyingOptions:{AUCTION},itemLocationCountry:US,price:[..${repairMaxPrice}],priceCurrency:USD,itemEndDate:[${toEbayDate(Date.now() + AUCTION_MIN_MINUTES_LEFT * 60000)}..${toEbayDate(Date.now() + AUCTION_WINDOW_HOURS * 3600000)}]`
            : `conditionIds:{7000},itemLocationCountry:US,price:[..${repairMaxPrice}],priceCurrency:USD`
      );

      countEbayCall("search");
      const response = await fetch(ebayUrl, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
          "X-EBAY-C-ENDUSERCTX": ebayBuyerContext(env),
        },
      });

      if (!response.ok) {
        const message = `eBay search error ${response.status}: ${await response.text()}`;
        // The auction search is extra; its failure must not stop the scan.
        if (dealType === "auction") {
          console.error("Auction search failed", message.slice(0, 500));
          continue;
        }
        throw new Error(message);
      }

      const data = await response.json();
      const items = data.itemSummaries || [];

      listingsFound += items.length;
      const searchResultCount = Number(data.total) || 0;
      const searchSaturated = items.length >= 200;

      const recentItems = dealType === "auction"
        ? items.filter((item) => isAuctionInWindow(item.itemEndDate)).slice(0, AUCTION_LISTINGS_PER_SEARCH)
        : items.filter((item) => {
        const postedAt = Date.parse(item.itemCreationDate || "");
        const isRecent = Number.isFinite(postedAt) &&
          postedAt <= Date.now() && postedAt >= Date.now() - FRESH_LISTING_HOURS * 60 * 60 * 1000;
        if (!isRecent) olderOrUndatedIgnored += 1;
        return isRecent && (dealType !== "best_offer" || acceptsOffers(item.buyingOptions));
      });
      // Popular flip searches return hundreds of fresh working listings.
      // Only the cheapest few can be underpriced, and storing the rest would
      // flood the enrichment queue and D1's daily write allowance.
      if (dealType === "flip" || dealType === "best_offer") {
        recentItems.sort((a, b) =>
          Number(a.price?.value || 0) - Number(b.price?.value || 0));
        recentItems.splice(FLIP_LISTINGS_PER_SEARCH);
      }

      // Most results were already saved by an earlier scan. D1 counts an
      // INSERT OR IGNORE that skips a row as a row written, which used about
      // 15,000-20,000 of the free 100,000 daily writes, so look the ids up
      // first (one indexed read each) and insert only unseen listings.
      const unseenItems = await filterUnseenItems(env, recentItems);
      let newForSearch = 0;
      if (unseenItems.length > 0) {
        const statements = unseenItems.map((item) => {
          // Auctions report their price as the current bid, not as price.
          const price = getListedPrice(item);

          // Initial estimate only; enrichment must confirm the shipping quote.
          const shippingQuote = quotedShipping(item.shippingOptions);
          const shipping = shippingQuote ?? 30;

          const estimatedTax =
            Math.round((price + shipping) * 0.06 * 100) / 100;

          const totalBuyCost =
            Math.round(
              (price + shipping + estimatedTax) * 100
            ) / 100;

          const screeningCost = shippingQuote === null ? price * 1.06 : totalBuyCost;
          const offers = acceptsOffers(item.buyingOptions);
          // A Best Offer result is a repair when it is sold for parts, and a
          // flip otherwise. Over-budget offer listings are screened at the
          // budget, the most BagSpec would pay after the offer.
          const itemDealType = dealType === "best_offer"
            ? (String(item.conditionId) === "7000" ? "repair" : "flip")
            : dealType;
          const budget = getSpendLimit(env);
          const itemCategory = categoryForSearchResult(
            search.profile_key || search.category || search.name, item.title);
          const classification = !isAffordable(screeningCost, env, offers)
            ? overBudgetClassification(screeningCost, budget)
            : classifyTitle(
                item.title || "",
                isOfferDeal(screeningCost, env, offers) ? Math.min(totalBuyCost, budget) : totalBuyCost,
                itemCategory,
                Math.min(screeningCost, budget),
                itemDealType
              );

          return env.DB.prepare(`
            INSERT OR IGNORE INTO listings (
              ebay_item_id,
              title,
              item_url,
              image_url,
              condition,
              category,
              price,
              shipping_cost,
              estimated_tax,
              total_buy_cost,
              item_end_date,
              item_creation_date,
              status,
              analysis_status,
              deal_score,
              recommendation,
              reasoning,
              deal_type,
              seller
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).bind(
            item.itemId,
            item.title || "Untitled eBay listing",
            item.itemWebUrl || "",
            item.image?.imageUrl || null,
            item.condition || "Unknown",
            itemCategory,
            price,
            shipping,
            estimatedTax,
            totalBuyCost,
            item.itemEndDate || null,
            toSqlDate(item.itemCreationDate),
            classification.status,
            classification.analysisStatus,
            classification.score,
            classification.recommendation,
            classification.reasoning,
            classification.dealType || itemDealType,
            item.seller?.username || null
          );
        });

        const writeResults = await env.DB.batch(statements);

        newForSearch = writeResults.reduce(
          (total, result) =>
            total + Number(result.meta?.changes || 0),
          0
        );
        newListings += newForSearch;
      }

      await env.DB.prepare(`
        INSERT INTO scan_search_stats (
          scan_run_id, category, query, result_count, reported_total,
          fresh_count, new_count, saturated
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).bind(
        runId, search.profile_key || search.category || search.name,
        dealType === "repair"
          ? query
          : dealType === "auction" && search.category_id
            ? "auction: whole category"
            : `${dealType}: ${query}`,
        items.length, searchResultCount, recentItems.length,
        newForSearch, searchSaturated ? 1 : 0
      ).run();

      await env.DB.prepare(`
        UPDATE searches
        SET last_scanned_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(search.id).run();
    }

    await env.DB.prepare(`
      UPDATE scan_runs
      SET
        completed_at = CURRENT_TIMESTAMP,
        listings_found = ?,
        new_listings = ?,
        status = 'completed'
      WHERE id = ?
    `).bind(listingsFound, newListings, runId).run();

    return {
      status: "Scan completed",
      searchesRun: searchTasks.length,
      listingsFound,
      newListings,
      duplicatesIgnored: listingsFound - newListings - olderOrUndatedIgnored,
      olderOrUndatedIgnored,
      saturatedSearches: (await env.DB.prepare(`SELECT COUNT(*) AS count FROM scan_search_stats WHERE scan_run_id = ? AND saturated = 1`).bind(runId).first())?.count || 0,
    };
  } catch (error) {
    if (runId) {
      try {
        const { results: columns } = await env.DB.prepare(
          "PRAGMA table_info(scan_runs)"
        ).all();
        const names = new Set(columns.map((column) => column.name));
        const errorColumn = names.has("error")
          ? "error"
          : names.has("error_message")
            ? "error_message"
            : null;

        if (errorColumn) {
          await env.DB.prepare(`
            UPDATE scan_runs
            SET completed_at = CURRENT_TIMESTAMP,
                status = 'failed',
                ${errorColumn} = ?
            WHERE id = ?
          `).bind(String(error.message || error).slice(0, 1000), runId).run();
        } else {
          await env.DB.prepare(`
            UPDATE scan_runs
            SET completed_at = CURRENT_TIMESTAMP, status = 'failed'
            WHERE id = ?
          `).bind(runId).run();
        }
      } catch (logError) {
        console.error("Could not record scan failure", logError);
      }
    }

    throw error;
  }
}

async function prefilterExisting(env) {
  const { results: listings } = await env.DB.prepare(`
    SELECT id, title, total_buy_cost, category
    FROM listings
    WHERE analysis_status = 'pending'
    ORDER BY id
    LIMIT 500
  `).all();

  let candidates = 0;
  let rejected = 0;
  const statements = [];

  for (const listing of listings) {
    const classification = classifyTitle(
      listing.title,
      listing.total_buy_cost,
      listing.category
    );

    if (classification.status === "candidate") {
      candidates += 1;
    } else {
      rejected += 1;
    }

    statements.push(
      env.DB.prepare(`
        UPDATE listings
        SET
          status = ?,
          analysis_status = ?,
          deal_score = ?,
          recommendation = ?,
          reasoning = ?
        WHERE id = ?
      `).bind(
        classification.status,
        classification.analysisStatus,
        classification.score,
        classification.recommendation,
        classification.reasoning,
        listing.id
      )
    );
  }

  for (let index = 0; index < statements.length; index += 50) {
    await env.DB.batch(statements.slice(index, index + 50));
  }

  const remaining = await env.DB.prepare(`
    SELECT COUNT(*) AS count
    FROM listings
    WHERE analysis_status = 'pending'
  `).first();

  return {
    status: "Prefilter completed",
    processed: listings.length,
    candidates,
    rejected,
    remainingPending: remaining.count,
  };
}

// Queue queries can't use the creation-date index once live auctions are
// OR'd in, so every waiting row is read on each pass. Move rows that have
// aged out of the 12-hour window (except auctions still running) out of
// the queue so those reads stay proportional to live work.
async function filterUnseenItems(env, items) {
  const ids = [...new Set(items.map((item) => item.itemId).filter(Boolean))];
  const known = new Set();
  // D1 allows at most 100 bound parameters per query.
  for (let start = 0; start < ids.length; start += 90) {
    const chunk = ids.slice(start, start + 90);
    const { results } = await env.DB.prepare(
      `SELECT ebay_item_id FROM listings WHERE ebay_item_id IN (${chunk.map(() => "?").join(", ")})`
    ).bind(...chunk).all();
    for (const row of results) known.add(row.ebay_item_id);
  }
  return items.filter((item) => item.itemId && !known.has(item.itemId));
}

// A listing stays in the queue until the later of 12 hours after eBay listed
// it and 4 hours after BagSpec found it. Expiring 12 hours after listing
// alone gave late-found listings (often flips, found 7-10 hours after
// listing) only 2-5 hours, and about 70 a day expired without a verdict.
export const LISTING_FRESH_HOURS = 12;
export const MIN_QUEUE_HOURS = 4;
// When the listing leaves the queue, as a julianday.
const QUEUE_DEADLINE_SQL = `MAX(
  COALESCE(julianday(item_creation_date), julianday(first_seen_at)) + ${LISTING_FRESH_HOURS} / 24.0,
  julianday(first_seen_at) + ${MIN_QUEUE_HOURS} / 24.0
)`;
// Still in the queue `margin` from now (an SQLite modifier such as
// '+30 minutes'). Written as two plain comparisons so the queue index on
// item_creation_date still helps.
function stillQueuedSql(margin = "+0 minutes") {
  return `(
    item_creation_date >= datetime('now', '-${LISTING_FRESH_HOURS} hours', '${margin}')
    OR first_seen_at >= datetime('now', '-${MIN_QUEUE_HOURS} hours', '${margin}')
    OR (deal_type = 'auction' AND julianday(item_end_date) > julianday('now', '+5 minutes'))
  )`;
}
// Ranking for the enrichment and analysis queues. Listings within 3 hours
// of leaving the queue jump ahead (earliest deadline first), so the working
// flips (score 25, below repairs at 30-60) are analyzed before they expire
// instead of waiting behind every newer repair.
const QUEUE_RANK_SQL = `
  deal_score + CASE
    WHEN deal_type = 'auction' THEN 30
    WHEN item_creation_date >= datetime('now', '-1 hour') THEN 20
    ELSE 8
  END + CASE
    WHEN deal_type != 'auction' AND ${QUEUE_DEADLINE_SQL} < julianday('now', '+3 hours') THEN 40
    ELSE 0
  END DESC,
  ${QUEUE_DEADLINE_SQL} ASC`;

export async function expireStaleCandidates(env) {
  const result = await env.DB.prepare(`
    UPDATE listings
    SET status = 'expired'
    WHERE status = 'candidate'
      AND analysis_status IN ('awaiting_details', 'details_ready')
      AND item_creation_date < datetime('now', '-${LISTING_FRESH_HOURS} hours')
      AND first_seen_at < datetime('now', '-${MIN_QUEUE_HOURS} hours')
      -- Deals queued by /recheck-deals are old on purpose.
      AND recommendation IS NOT 'RECHECK'
      AND NOT (
        deal_type = 'auction'
        AND COALESCE(julianday(item_end_date), 0) > julianday('now', '+5 minutes')
      )
  `).run();
  return Number(result.meta?.changes || 0);
}

async function runAutomatedCycle(env) {
  await ensureRuntimeTables(env);
  try {
    await expireStaleCandidates(env);
  } catch (error) {
    console.error("Could not expire stale candidates", error);
  }
  const run = await env.DB.prepare(`
    INSERT INTO cycle_runs (status) VALUES ('running')
  `).run();
  const cycleId = run.meta.last_row_id;
  const result = {};

  // Batch sizes follow the eBay calls left today (see getCycleCallBudget):
  // the scan comes off this cycle's share and enrichment and analysis split
  // the rest. Near the limit, the cycle pauses everything that calls eBay.
  let budget = null;
  try {
    budget = await getCycleCallBudget(env, () => getEbayToken(env));
  } catch (error) {
    console.error("Could not size this cycle's batches", error);
  }
  const callsBeforeScan = pendingEbayCallTotal();
  let batchSizes = FALLBACK_BATCH_SIZES;
  const ebayPaused = { status: "paused: eBay calls for today are nearly used up" };

  const stages = [
    ["scan", async () => {
      if (budget?.paused) return ebayPaused;
      try {
        return await scanListings(env);
      } finally {
        // Sized even when the scan fails part-way, from the calls it did make.
        if (budget) {
          const scanCalls = pendingEbayCallTotal() - callsBeforeScan;
          batchSizes = splitBatchCalls(budget.perCycle - scanCalls);
          result.batchPlan = {
            source: budget.source,
            used: budget.used,
            limit: budget.limit,
            cyclesLeft: budget.cyclesLeft,
            share: Math.round(budget.perCycle * 10) / 10,
            scanCalls,
            ...batchSizes,
          };
        }
      }
    }],
    ["enrichment", () => budget?.paused ? ebayPaused : enrichCandidates(env, batchSizes.enrichment)],
    ["analysis", () => budget?.paused ? ebayPaused : analyzeCandidateBatch(env, batchSizes.analysis)],
    ["alerts", () => sendPendingDealAlerts(env, 5)],
    ["watchAlerts", () => sendWatchAlerts(env, 5)],
    ["digest", () => sendDailyWatchDigest(env)],
  ];

  for (const [stage, execute] of stages) {
    try {
      result[stage] = await execute();
      if (stage === 'analysis' && result[stage].completed > 0) {
        result.recovery = await requeueInvalidScreenings(env);
      }
    } catch (error) {
      result[stage] = {
        status: `${stage} failed`,
        details: String(error.message || error).slice(0, 500),
      };
      if (stage === "analysis") {
        await handleAnalysisError(env, error);
      }
    }
  }

  // Daily clean-up of old listing text and logs (keeps D1 under 500 MB).
  try {
    const pruned = await maybePruneOldData(env);
    if (pruned) result.maintenance = pruned;
  } catch (error) {
    console.error("Database clean-up failed", error);
  }

  // Save this run's eBay call counts (one small write per kind).
  let ebayCalls = 0;
  try {
    ebayCalls = await flushEbayCallCounts(env);
  } catch (error) {
    console.error("Could not save eBay call counts", error);
  }

  const errors = Object.entries(result)
    .filter(([, value]) =>
      /failed/i.test(value.status || "") ||
      Number(value.failed || 0) > 0
    )
    .map(([stage, value]) =>
      `${stage}: ${value.details || value.results?.find((item) => item.status === "Analysis failed")?.details || value.status}`
    );

  await env.DB.prepare(`
    UPDATE cycle_runs
    SET completed_at = CURRENT_TIMESTAMP,
        status = ?,
        summary = ?,
        error = ?
    WHERE id = ?
  `).bind(
    errors.length ? "partial_failure" : "completed",
    JSON.stringify({
      newListings: result.scan?.newListings || 0,
      enriched: result.enrichment?.enriched || 0,
      analyzed: result.analysis?.completed || 0,
      filtered: result.analysis?.filtered || 0,
      alerted: result.alerts?.sent || 0,
      ebayCalls,
      // How this cycle was sized, e.g. "ebay 2850/5000, 5/4" or "paused".
      batch: budget?.paused ? "paused" : result.batchPlan
        ? `${result.batchPlan.source} ${result.batchPlan.used}/${result.batchPlan.limit}, ${result.batchPlan.enrichment}/${result.batchPlan.analysis}`
        : "fixed 7/6",
    }),
    errors.join(" | ").slice(0, 1000) || null,
    cycleId
  ).run();

  return result;
}

const NOTHING_TO_ANALYZE = "No enriched candidates are waiting for analysis";

// Runs up to `limit` analyses. First one listing per category so no
// category starves, then fills the rest of the batch with the best listings
// left from any category. Stopping after one per category left cameras and
// consoles, most of the queue, to expire unanalyzed (110-420 listings a day).
//
// Rule rejections ("Listing rejected before analysis") make no outside calls,
// so they don't count toward `limit`; in busy hours they used up about a
// third of the slots. `maxAttempts` caps the total so a long run of
// rejections still ends the batch.
export const REJECTED_BEFORE_ANALYSIS = "Listing rejected before analysis";
export const MAX_ANALYSIS_ATTEMPTS = 25;

export async function runBalancedBatch(limit, analyzeNext, onError = () => {}, maxAttempts = MAX_ANALYSIS_ATTEMPTS) {
  const results = [];
  const usedCategories = [];
  let oneEach = true;
  let counted = 0;

  while (counted < limit && results.length < maxAttempts) {
    let result;
    try {
      result = await analyzeNext(oneEach ? usedCategories : []);
    } catch (error) {
      await onError(error);
      results.push({ status: "Analysis failed", details: error.message });
      break;
    }

    if (result.status === NOTHING_TO_ANALYZE) {
      if (oneEach && usedCategories.length > 0) {
        oneEach = false;
        continue;
      }
      break;
    }

    results.push(result);
    // A rejected listing doesn't use up its category's turn either.
    if (result.status === REJECTED_BEFORE_ANALYSIS) continue;
    counted += 1;
    if (result.listing?.category) usedCategories.push(result.listing.category);
  }
  return results;
}

async function analyzeCandidateBatch(env, limit = 3) {
  const safeLimit = Math.min(
    Math.max(Number(limit) || 3, 1),
    8
  );
  const queue = await loadAnalysisQueue(env);
  try {
    await backfillSoldRateSamples(env);
  } catch (error) {
    console.error("Sold-rate backfill failed", error);
  }
  const results = await runBalancedBatch(
    safeLimit,
    (excludedCategories) => analyzeNextCandidate(env, excludedCategories, queue),
    (error) => handleAnalysisError(env, error)
  );

  return {
    status: "Analysis batch completed",
    attempted: results.length,
    completed: results.filter(
      (result) => result.status === "Analysis completed"
    ).length,
    filtered: results.filter(
      (result) => result.status === REJECTED_BEFORE_ANALYSIS
    ).length,
    failed: results.filter(
      (result) => result.status === "Analysis failed"
    ).length,
    results,
  };
}

// Schema checks only need to succeed once per isolate. Repeating them on
// every stage of every five-minute cycle adds avoidable D1 work.
let runtimeTablesReady = null;

function ensureRuntimeTables(env) {
  if (!runtimeTablesReady) {
    runtimeTablesReady = createRuntimeTables(env).catch((error) => {
      runtimeTablesReady = null;
      throw error;
    });
  }
  return runtimeTablesReady;
}

async function createRuntimeTables(env) {
  const { results: listingColumns } = await env.DB.prepare(
    "PRAGMA table_info(listings)"
  ).all();
  if (!listingColumns.some((column) => column.name === "item_creation_date")) {
    await env.DB.prepare(
      "ALTER TABLE listings ADD COLUMN item_creation_date TEXT"
    ).run();
  }
  if (!listingColumns.some((column) => column.name === "seller")) {
    await env.DB.prepare("ALTER TABLE listings ADD COLUMN seller TEXT").run();
  }
  if (!listingColumns.some((column) => column.name === "deal_type")) {
    await env.DB.prepare(
      "ALTER TABLE listings ADD COLUMN deal_type TEXT NOT NULL DEFAULT 'repair'"
    ).run();
  }
  // Where the listing came from: 'ebay', or 'facebook' for Marketplace
  // listings emailed in by Muse (see src/intake.js).
  if (!listingColumns.some((column) => column.name === "source")) {
    await env.DB.prepare(
      "ALTER TABLE listings ADD COLUMN source TEXT NOT NULL DEFAULT 'ebay'"
    ).run();
  }
  // 1 when a deal depends on the seller accepting a Best Offer.
  if (!listingColumns.some((column) => column.name === "offer_needed")) {
    await env.DB.prepare(
      "ALTER TABLE listings ADD COLUMN offer_needed INTEGER NOT NULL DEFAULT 0"
    ).run();
  }
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS ai_usage (
      usage_day TEXT PRIMARY KEY,
      screening_calls INTEGER NOT NULL DEFAULT 0,
      verification_calls INTEGER NOT NULL DEFAULT 0
    )
  `).run();

  // Estimated Claude spend per day, in millionths of a dollar.
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS claude_spend (
      usage_day TEXT PRIMARY KEY,
      micro_usd INTEGER NOT NULL DEFAULT 0,
      calls INTEGER NOT NULL DEFAULT 0
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS sold_evidence (
      evidence_key TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      query TEXT NOT NULL,
      sold_price REAL,
      sales_count INTEGER NOT NULL,
      listing_count INTEGER NOT NULL,
      checked_at TEXT NOT NULL
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS ebay_usage (
      usage_day TEXT PRIMARY KEY,
      sold_lookups INTEGER NOT NULL DEFAULT 0
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS system_events (
      event_key TEXT PRIMARY KEY,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS scan_search_stats (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scan_run_id INTEGER NOT NULL,
      category TEXT NOT NULL,
      query TEXT NOT NULL,
      result_count INTEGER NOT NULL,
      reported_total INTEGER NOT NULL,
      fresh_count INTEGER NOT NULL,
      new_count INTEGER NOT NULL,
      saturated INTEGER NOT NULL,
      scanned_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS cycle_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
      completed_at TEXT,
      status TEXT NOT NULL,
      summary TEXT,
      error TEXT
    )
  `).run();

  await ensureSoldRateTable(env);

  // Without these, each queue, alert, and dashboard query reads the whole
  // listings table, which exhausts D1's free daily row-read allowance.
  await env.DB.batch(LISTING_INDEXES.map((sql) => env.DB.prepare(sql)));
}

const LISTING_INDEXES = [
  `CREATE INDEX IF NOT EXISTS idx_listings_title
    ON listings (title)`,
  `CREATE INDEX IF NOT EXISTS idx_listings_queue
    ON listings (status, analysis_status, item_creation_date)`,
  `CREATE INDEX IF NOT EXISTS idx_listings_recommendation
    ON listings (recommendation, alerted_at, item_creation_date)`,
  `CREATE INDEX IF NOT EXISTS idx_listings_analysis_status
    ON listings (analysis_status, first_seen_at)`,
  `CREATE INDEX IF NOT EXISTS idx_listings_first_seen
    ON listings (first_seen_at)`,
  `CREATE INDEX IF NOT EXISTS idx_scan_search_stats_run
    ON scan_search_stats (scan_run_id)`,
  `CREATE INDEX IF NOT EXISTS idx_scan_search_stats_scanned
    ON scan_search_stats (scanned_at)`,
];

async function requeueInvalidScreenings(env) {
  const eventKey = 'invalid-screenings-recovered-v1';
  const existing = await env.DB.prepare(`
    SELECT event_key FROM system_events WHERE event_key = ?
  `).bind(eventKey).first();
  if (existing) return { queued: 0, alreadyRecovered: true };

  const result = await env.DB.prepare(`
    UPDATE listings
    SET status = 'candidate',
        analysis_status = 'details_ready',
        recommendation = 'REVIEW',
        reasoning = NULL,
        deal_score = 25
    WHERE id IN (
      SELECT id FROM (
        SELECT id,
          ROW_NUMBER() OVER (
            PARTITION BY category ORDER BY first_seen_at DESC
          ) AS category_rank
        FROM listings
        WHERE analysis_status = 'complete'
          AND recommendation = 'PASS'
          AND first_seen_at >= datetime('now', '-24 hours')
          AND COALESCE(json_extract(reasoning, '$.comparisonSearchQuery'), '') = ''
          AND COALESCE(json_extract(reasoning, '$.repairSuccessProbability'), 0) = 0
          AND COALESCE(json_extract(reasoning, '$.estimatedPartsCost'), 0) = 0
      ) WHERE category_rank <= 8 LIMIT 48
    )
  `).run();

  await env.DB.prepare(`
    INSERT INTO system_events (event_key) VALUES (?)
  `).bind(eventKey).run();

  return { queued: Number(result.meta?.changes || 0) };
}

// Queue counts for the Operations tab: listings waiting for analysis now,
// plus BUY/WATCH history. Both halves use an index; counting the whole
// listings table instead read 30,000-130,000 rows on every dashboard load,
// which alone could use up D1's free 5M daily row reads. Expired candidates
// keep analysis_status = 'details_ready', so status must be checked too.
const DASHBOARD_QUEUE_SQL = `
  SELECT category, analysis_status, recommendation, COUNT(*) AS count
  FROM listings
  WHERE status = 'candidate' AND analysis_status = 'details_ready'
  GROUP BY category, analysis_status, recommendation
  UNION ALL
  SELECT category, analysis_status, recommendation, COUNT(*) AS count
  FROM listings
  WHERE recommendation IN ('BUY', 'WATCH')
  GROUP BY category, analysis_status, recommendation
  ORDER BY 1, 2, 3
`;
async function getDiagnostics(env) {
  await ensureRuntimeTables(env);
  const [recentScans, recentCycles, queue, recentDecisions, aiUsage,
    passReasons, nearMisses, validScreens, searchCoverage, queueAge] =
    await Promise.all([
      env.DB.prepare(`
        SELECT *
        FROM scan_runs ORDER BY id DESC LIMIT 12
      `).all(),
      env.DB.prepare(`
        SELECT started_at, completed_at, status, summary, error
        FROM cycle_runs ORDER BY id DESC LIMIT 12
      `).all(),
      env.DB.prepare(DASHBOARD_QUEUE_SQL).all(),
      env.DB.prepare(`
        SELECT category, recommendation, COUNT(*) AS count
        FROM listings
        WHERE analysis_status = 'complete'
          AND first_seen_at >= datetime('now', '-24 hours')
        GROUP BY category, recommendation
      `).all(),
      env.DB.prepare(`
        SELECT usage_day, screening_calls, verification_calls
        FROM ai_usage ORDER BY usage_day DESC LIMIT 3
      `).all(),
      env.DB.prepare(`
        SELECT category,
          CASE
            WHEN COALESCE(json_extract(reasoning, '$.rejectReason'), '') <> ''
              THEN 'AI rejected repair'
            WHEN COALESCE(json_extract(reasoning, '$.comparableCount'), 0) < 3
              THEN 'Too few working comparables'
            WHEN json_extract(reasoning, '$.comparableLowConfidence') = 1
              THEN 'Uncertain comparable prices'
            WHEN COALESCE(json_extract(reasoning, '$.estimatedProfit'), 0) <
              CASE WHEN category = 'Graphing Calculators' THEN 25
                WHEN category IN ('Game Consoles', 'Headphones', 'Earbuds', 'Premium Audio')
                THEN 40 ELSE 50 END
              THEN 'Profit below BUY minimum'
            WHEN COALESCE(json_extract(reasoning, '$.roiPercent'), 0) <
              CASE WHEN category IN ('Game Consoles', 'Headphones', 'Earbuds', 'Premium Audio')
                THEN 45 ELSE 50 END
              THEN 'ROI below BUY minimum'
            WHEN COALESCE(json_extract(reasoning, '$.repairSuccessProbability'), 0) < 70
              THEN 'Repair probability below BUY minimum'
            WHEN COALESCE(json_extract(reasoning, '$.repairRisk'), 10) > 6
              THEN 'Repair risk above BUY maximum'
            ELSE 'Other decision gate'
          END AS reason,
          COUNT(*) AS count
        FROM listings
        WHERE analysis_status = 'complete'
          AND recommendation = 'PASS'
          AND first_seen_at >= datetime('now', '-24 hours')
        GROUP BY category, reason
        ORDER BY count DESC
      `).all(),
      env.DB.prepare(`
        SELECT title, category, total_buy_cost, estimated_profit,
               roi_percent, repair_risk,
               json_extract(reasoning, '$.comparableCount') AS comparable_count,
               json_extract(reasoning, '$.comparisonSearchQuery') AS comparison_query,
               json_extract(reasoning, '$.estimatedPartsCost') AS parts_cost,
               json_extract(reasoning, '$.repairSuccessProbability') AS success_probability,
               json_extract(reasoning, '$.rejectReason') AS reject_reason
        FROM listings
        WHERE analysis_status = 'complete'
          AND recommendation = 'PASS'
          AND first_seen_at >= datetime('now', '-24 hours')
        ORDER BY estimated_profit DESC, roi_percent DESC
        LIMIT 10
      `).all(),
      env.DB.prepare(`
        SELECT title, category, recommendation, total_buy_cost,
               estimated_profit, repair_risk,
               json_extract(reasoning, '$.comparisonSearchQuery') AS comparison_query,
               json_extract(reasoning, '$.searchQueriesTried') AS search_queries_tried,
               json_extract(reasoning, '$.comparableCount') AS comparable_count,
               json_extract(reasoning, '$.estimatedPartsCost') AS parts_cost,
               json_extract(reasoning, '$.repairSuccessProbability') AS success_probability
        FROM listings
        -- "+" keeps SQLite walking newest ids first and stopping after 8
        -- matches; the analysis_status index made it read ~40,000 rows.
        WHERE +analysis_status = 'complete'
          AND COALESCE(json_extract(reasoning, '$.comparisonSearchQuery'), '') <> ''
        ORDER BY id DESC LIMIT 8
      `).all(),
      env.DB.prepare(`
        SELECT category, query, COUNT(*) AS runs,
          SUM(result_count) AS results_returned,
          SUM(fresh_count) AS fresh_results,
          SUM(new_count) AS new_listings,
          SUM(saturated) AS saturated_runs,
          MAX(scanned_at) AS last_scanned_at
        FROM scan_search_stats
        WHERE scanned_at >= datetime('now', '-24 hours')
        GROUP BY category, query ORDER BY category, query
      `).all(),
      env.DB.prepare(`
        SELECT category, analysis_status, COUNT(*) AS count
        FROM listings
        WHERE status = 'expired'
          AND analysis_status IN ('awaiting_details', 'details_ready')
          AND item_creation_date >= datetime('now', '-24 hours')
        GROUP BY category, analysis_status
      `).all(),
    ]);

  return {
    generatedAt: new Date().toISOString(),
    timeZone: "UTC",
    recentScans: recentScans.results.map((scan) => ({
      started_at: scan.started_at,
      completed_at: scan.completed_at,
      status: scan.status,
      listings_found: scan.listings_found,
      new_listings: scan.new_listings,
      error: scan.error ?? scan.error_message ?? null,
    })),
    recentCycles: recentCycles.results,
    queue: queue.results,
    decisionsFromListingsFirstSeenInLast24Hours:
      recentDecisions.results,
    aiUsage: aiUsage.results,
    searchCoverageLast24Hours: searchCoverage.results,
    olderQueuedCandidates: queueAge.results,
    verificationLimitPerDay: getClaudeDailyLimit(env),
    claudeCheckConfigured: Boolean(env.ANTHROPIC_API_KEY),
    claudeBudget: await getClaudeBudgetStatus(env),
    buyBudget: getBuyBudget(env),
    spendLimit: getSpendLimit(env),
    passReasonsLast24Hours: passReasons.results,
    closestPassesLast24Hours: nearMisses.results,
    recentScreeningsWithRealQueries: validScreens.results,
    lastDatabaseCleanup: await env.DB.prepare(
      "SELECT value FROM maintenance_state WHERE key = 'last_prune_result'"
    ).first().then((row) => (row ? JSON.parse(row.value) : null), () => null),
  };
}

async function recordAiUsage(env, column) {
  const allowedColumns = new Set([
    "screening_calls",
    "verification_calls",
  ]);

  if (!allowedColumns.has(column)) {
    return;
  }

  await ensureRuntimeTables(env);
  await env.DB.prepare(`
    INSERT INTO ai_usage (usage_day, ${column})
    VALUES (date('now'), 1)
    ON CONFLICT(usage_day) DO UPDATE SET
      ${column} = ${column} + 1
  `).run();
}

async function getVerificationCallsToday(env) {
  await ensureRuntimeTables(env);
  const row = await env.DB.prepare(`
    SELECT verification_calls
    FROM ai_usage
    WHERE usage_day = date('now')
  `).first();

  return Number(row?.verification_calls || 0);
}

function isAiQuotaError(error) {
  const message = String(error?.message || error || "").toLowerCase();

  return (
    message.includes("4006") ||
    message.includes("daily free allocation") ||
    message.includes("used up your daily")
  );
}

async function handleAnalysisError(env, error) {
  if (!isAiQuotaError(error) || !env.DISCORD_WEBHOOK_URL) {
    return;
  }

  await ensureRuntimeTables(env);
  const eventKey = `ai-quota-${new Date().toISOString().slice(0, 10)}`;
  const existing = await env.DB.prepare(`
    SELECT event_key FROM system_events WHERE event_key = ?
  `).bind(eventKey).first();

  if (existing) {
    return;
  }

  try {
    await postDiscordWebhook(env, {
      content: "⚠️ **BagSpec AI quota paused analysis**",
      embeds: [
        {
          title: "Listings are still being collected",
          description:
            "The free Workers AI allowance is exhausted for today. New eBay listings remain safely queued and analysis will resume after the daily reset.",
          color: 0xf1c40f,
        },
      ],
    });

    await env.DB.prepare(`
      INSERT OR IGNORE INTO system_events (event_key) VALUES (?)
    `).bind(eventKey).run();
  } catch {
    // A failed operational alert must never stop the scanner.
  }
}

function truncateDiscord(value, maximum = 1024) {
  const text = String(value ?? "");

  if (text.length <= maximum) {
    return text;
  }

  return `${text.slice(0, maximum - 1)}…`;
}

async function postDiscordWebhook(env, payload) {
  if (!env.DISCORD_WEBHOOK_URL) {
    throw new Error(
      "DISCORD_WEBHOOK_URL has not been added as a Cloudflare secret"
    );
  }

  const response = await fetch(env.DISCORD_WEBHOOK_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      ...payload,
      allowed_mentions: { parse: [] },
    }),
  });

  if (!response.ok) {
    throw new Error(
      `Discord returned ${response.status}: ${(
        await response.text()
      ).slice(0, 300)}`
    );
  }
}

async function sendDiscordTest(env) {
  await postDiscordWebhook(env, {
    content: "✅ BagSpec Discord alerts are connected.",
    embeds: [
      {
        title: "Test alert successful",
        description:
          "BagSpec will post a message here when it finds a qualified BUY deal.",
        color: 0x2ecc71,
      },
    ],
  });

  return {
    status: "Discord test sent",
  };
}

export function buildDiscordDealPayload(listing) {
  let financials = {};

  try {
    financials = JSON.parse(listing.reasoning || "{}");
  } catch {
    financials = {};
  }

  const successProbability = Number(
    financials.repairSuccessProbability || 0
  );
  const redFlags = Array.isArray(financials.redFlags)
    ? financials.redFlags
    : [];
  const explanation =
    financials.explanation ||
    `Likely repair: ${listing.likely_issue || "Unknown"}`;

  const embed = {
    title: truncateDiscord(listing.title, 256),
    url: listing.item_url,
    description: truncateDiscord(explanation, 1000),
    color: 0x2ecc71,
    fields: [
      {
        name: "Buy cost",
        value: `$${Number(listing.total_buy_cost || 0).toFixed(2)}`,
        inline: true,
      },
      listing.deal_type === "auction"
        ? {
            name: "Bid up to",
            value: `$${Number(listing.suggested_offer || 0).toFixed(2)} (current $${Number(listing.price || 0).toFixed(2)})`,
            inline: true,
          }
        : Number(listing.offer_needed) === 1
        ? {
            name: "Offer",
            value: `${offerRange(listing.price, listing.suggested_offer, 2)} (asks $${Number(listing.price || 0).toFixed(2)})`,
            inline: true,
          }
        : {
            name: "Suggested offer",
            value: `$${Number(listing.suggested_offer || 0).toFixed(2)}`,
            inline: true,
          },
      {
        name: "Projected profit",
        value: `$${Number(listing.estimated_profit || 0).toFixed(2)}`,
        inline: true,
      },
      {
        name: financials.modelSoldReference
          ? "Resale (capped at sold price)"
          : "Resale (asking-price estimate)",
        value:
          `eBay $${Number(listing.estimated_resale_ebay || 0).toFixed(2)}\n` +
          `Local $${Number(listing.estimated_resale_local || 0).toFixed(2)}`,
        inline: true,
      },
      listing.deal_type === "flip"
        ? {
            name: "Deal type",
            value: "Working flip\nNo repair planned",
            inline: true,
          }
        : {
            name: "Repair",
            value:
              `${truncateDiscord(listing.likely_issue || "Unknown", 150)}\n` +
              `Parts: $${Number(listing.estimated_parts_cost || 0).toFixed(2)}`,
            inline: true,
          },
      {
        name: "Risk",
        value:
          `${Number(listing.repair_risk || 0)}/10 risk\n` +
          `${successProbability}% success`,
        inline: true,
      },
      {
        name: "Recommendation",
        value:
          `BUY • Score ${Number(listing.deal_score || 0)}/100 • ` +
          `${listing.recommended_channel || "Best available channel"}`,
        inline: false,
      },
    ],
    footer: {
      text: "BagSpec • Verify condition and recent sold prices before purchasing",
    },
  };

  const endsAt = Date.parse(listing.item_end_date || "");
  if (listing.deal_type === "auction" && Number.isFinite(endsAt)) {
    // Discord shows this as "in 42 minutes" in the reader's own time zone.
    embed.fields.unshift({
      name: "Auction ends",
      value: `<t:${Math.floor(endsAt / 1000)}:R>`,
      inline: true,
    });
  }

  if (financials.stretchBuy) {
    embed.fields.unshift({
      name: "Stretch buy",
      value: `Up to $${Number(financials.stretchBuy.spend).toFixed(2)} all-in, over your usual $${Number(financials.stretchBuy.usualBudget).toFixed(2)}`,
      inline: false,
    });
  }

  const pickup = localPickupOf(listing);
  if (pickup) {
    embed.fields.unshift({
      name: "Facebook local pickup",
      value: [pickup.location, pickup.distanceMiles !== null ? `${pickup.distanceMiles} mi` : "distance unknown"]
        .filter(Boolean).join(", ") + ` (trip $${pickup.tripCost.toFixed(2)} counted)`,
      inline: false,
    });
    embed.footer.text = `BagSpec • ${PICKUP_CHECKLIST}`;
  }

  if (redFlags.length > 0) {
    embed.fields.push({
      name: "Red flags",
      value: truncateDiscord(redFlags.join(" • "), 1000),
      inline: false,
    });
  }

  if (listing.image_url) {
    embed.thumbnail = { url: listing.image_url };
  }

  return {
    content: listing.deal_type === "auction"
      ? `⏰ **BagSpec auction deal**: bid up to $${Number(listing.suggested_offer || 0).toFixed(2)}`
      : Number(listing.offer_needed) === 1
        ? `🤝 **BagSpec Best Offer deal**: offer ${offerRange(listing.price, listing.suggested_offer, 2)}`
        : "🔥 **BagSpec found a BUY deal**",
    embeds: [embed],
  };
}

// Once a day, after 7pm Idaho time, Discord gets the best near-deals of the
// last 24 hours. BUYs are rare, so this shows what is out there.
const DIGEST_TIME_ZONE = "America/Boise";
const DIGEST_LOCAL_HOUR = 19;
const DIGEST_SIZE = 5;

export function getLocalDigestClock(now = new Date(), timeZone = DIGEST_TIME_ZONE) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat("en-CA", {
      timeZone, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", hourCycle: "h23",
    }).formatToParts(now).map((part) => [part.type, part.value])
  );
  return { date: `${parts.year}-${parts.month}-${parts.day}`, hour: Number(parts.hour) };
}

export function buildWatchDigestPayload(rows, localDate, usageNote = null) {
  const warning = usageNote ? `\n⚠️ ${usageNote} Scanning stops for the day if it runs out.` : "";
  if (!rows.length) {
    return {
      content: `📋 **BagSpec daily digest (${localDate})**: no near-deals in the last 24 hours. Still scanning.` + warning,
    };
  }
  const lines = rows.map((row, index) => {
    const kind = row.deal_type === "auction"
      ? `auction, bid up to $${Number(row.suggested_offer || 0).toFixed(0)}`
      : Number(row.offer_needed) === 1
        ? `${row.deal_type === "flip" ? "working flip" : "repair"}, offer ${offerRange(row.price, row.suggested_offer)} (asks $${Number(row.price || 0).toFixed(0)})`
        : row.deal_type === "flip" ? "working flip" : "repair";
    return `**${index + 1}. [${truncateDiscord(row.title, 90)}](${row.item_url})**\n` +
      `$${Number(row.total_buy_cost || 0).toFixed(2)} all-in • ` +
      `est. profit $${Number(row.estimated_profit || 0).toFixed(2)} ` +
      `(${Number(row.roi_percent || 0).toFixed(0)}%) • ${row.category} • ${kind}` +
      (row.recommendation === "BUY" ? " • **BUY**" : "");
  });
  return {
    content: `📋 **BagSpec daily digest (${localDate})**: top near-deals from the last 24 hours` + warning,
    embeds: [{
      description: truncateDiscord(lines.join("\n\n"), 4000),
      color: 0xf1c40f,
      footer: { text: "WATCH means close but not proven. Check sold prices before buying." },
    }],
  };
}

export async function sendDailyWatchDigest(env, now = new Date()) {
  if (!env.DISCORD_WEBHOOK_URL && !pushConfigured(env)) {
    return { status: "No alert channel configured", sent: 0 };
  }
  const clock = getLocalDigestClock(now);
  if (clock.hour < DIGEST_LOCAL_HOUR) return { status: "Not digest time yet", sent: 0 };

  await ensureRuntimeTables(env);
  const eventKey = `watch-digest-${clock.date}`;
  const existing = await env.DB.prepare(
    "SELECT event_key FROM system_events WHERE event_key = ?"
  ).bind(eventKey).first();
  if (existing) return { status: "Digest already sent today", sent: 0 };

  const { results: rows } = await env.DB.prepare(`
    SELECT id, title, item_url, category, deal_type, recommendation, total_buy_cost,
      estimated_profit, roi_percent, suggested_offer, offer_needed, price
    FROM listings
    WHERE recommendation IN ('WATCH', 'BUY')
      AND analysis_status = 'complete'
      AND first_seen_at >= datetime('now', '-24 hours')
      AND (item_end_date IS NULL OR julianday(item_end_date) > julianday('now'))
    ORDER BY estimated_profit DESC
    LIMIT ?
  `).bind(DIGEST_SIZE).all();

  // A warning line when eBay usage is high, so it shows before eBay starts
  // refusing calls. A failed check never blocks the digest.
  let usageNote = null;
  try {
    const usage = await fetchEbayRateLimits(await getEbayToken(env), { fresh: true });
    usageNote = usage.available ? usageWarning(usage.main) : null;
  } catch (error) {
    console.error("eBay usage check for the digest failed", error);
  }
  if (env.DISCORD_WEBHOOK_URL) {
    await postDiscordWebhook(env, buildWatchDigestPayload(rows, clock.date, usageNote));
  }
  // Phones that turned the digest on get a one-line summary; tapping it
  // opens the best deal.
  let push = null;
  if (pushConfigured(env) && rows.length) {
    const best = rows[0];
    push = await notifyDevices(env, "digest", {
      title: `Today's top ${rows.length} near-deal${rows.length === 1 ? "" : "s"}`,
      body: `Best: ${String(best.title || "").slice(0, 70)} · est. $${Number(best.estimated_profit || 0).toFixed(2)} profit`,
      data: { dealId: best.id, url: best.item_url || null },
    }).catch((error) => {
      console.error("Digest push failed", error);
      return null;
    });
  }
  await env.DB.prepare(
    "INSERT OR IGNORE INTO system_events (event_key) VALUES (?)"
  ).bind(eventKey).run();
  return { status: "Digest sent", sent: 1, items: rows.length, pushed: push?.sent ?? 0 };
}

export async function sendPendingDealAlerts(env, limit = 3) {
  if (!env.DISCORD_WEBHOOK_URL && !pushConfigured(env)) {
    return {
      status: "No alert channel configured (Discord or iPhone push)",
      sent: 0,
    };
  }

  const safeLimit = Math.min(Math.max(Number(limit) || 3, 1), 10);
  // Use the same freshness window as enrichment and analysis; a shorter one
  // silently dropped BUYs analyzed late in the window. Skip ended listings.
  const { results: listings } = await env.DB.prepare(`
    SELECT *
    FROM listings
    WHERE
      recommendation = 'BUY'
      AND alerted_at IS NULL
      AND (item_creation_date >= datetime('now', ?) OR deal_type = 'auction'
        -- Muse can find a Facebook listing days after it was posted, and a
        -- price drop re-queues an old one; first seen is when BagSpec got it.
        OR (source = 'facebook' AND first_seen_at >= datetime('now', ?)))
      AND (item_end_date IS NULL OR julianday(item_end_date) > julianday('now'))
    ORDER BY item_creation_date DESC, deal_score DESC
    LIMIT ?
  `).bind(`-${FRESH_LISTING_HOURS} hours`, `-${FRESH_LISTING_HOURS} hours`, safeLimit).all();

  const sent = [];
  const failed = [];

  for (const listing of listings) {
    try {
      let details = {};
      try {
        details = JSON.parse(listing.description || "{}");
      } catch {
        details = { shortDescription: listing.description || "" };
      }
      const accessoryReason = getAccessoryRejectReason(listing.title) ||
        getCategoryRejectReason(listing.title, listing.category);
      const shippingQuote = savedShippingQuote(details);
      const rejectReason = accessoryReason || (shippingQuote === null ||
        Math.abs(shippingQuote - Number(listing.shipping_cost)) > 0.01
        ? "Shipping quote unavailable or changed since analysis; buy cost must be recalculated"
        : getSellerRejectReason(listing, details) ||
          getUnverifiedConsoleReason(listing, details));
      if (rejectReason) {
        await env.DB.prepare(`
          UPDATE listings SET status = 'rejected', analysis_status = 'filtered',
            deal_score = 0, recommendation = 'PASS', reasoning = ? WHERE id = ?
        `).bind(rejectReason, listing.id).run();
        continue;
      }
      // Discord and the iPhone app are independent: a deal counts as alerted
      // once either one delivers it, so one channel failing never repeats
      // the alert on the other every five minutes.
      const channels = [];
      const problems = [];
      if (env.DISCORD_WEBHOOK_URL) {
        try {
          await postDiscordWebhook(env, buildDiscordDealPayload(listing));
          channels.push("discord");
        } catch (error) {
          problems.push(`Discord: ${error.message}`);
        }
      }
      if (pushConfigured(env)) {
        const { kind, message } = dealNotification(listing);
        const push = await notifyDevices(env, kind, message).catch((error) => {
          problems.push(`Push: ${error.message}`);
          return { sent: 0 };
        });
        if (push.sent > 0) channels.push("push");
        else if (push.failed > 0) problems.push("Push: no device accepted the alert");
      }
      // Retry next cycle only when a channel actually failed; a phone that
      // has this kind of alert turned off is not a failure.
      if (!channels.length && problems.length) {
        throw new Error(problems.join("; "));
      }

      await env.DB.prepare(`
        UPDATE listings
        SET alerted_at = CURRENT_TIMESTAMP
        WHERE id = ? AND alerted_at IS NULL
      `).bind(listing.id).run();

      sent.push({ id: listing.id, title: listing.title, channels });
    } catch (error) {
      failed.push({
        id: listing.id,
        title: listing.title,
        error: error.message,
      });
    }
  }

  return {
    status: "Deal alert check completed",
    sent: sent.length,
    failed: failed.length,
    sentItems: sent,
    failedItems: failed,
  };
}

async function enrichCandidates(env, limit = 10) {
  const safeLimit = Math.min(
    Math.max(Number(limit) || 10, 1),
    20
  );

  const { results: rankedListings } = await env.DB.prepare(`
    SELECT id, ebay_item_id, title, category, deal_score, first_seen_at, item_creation_date
    FROM listings
    WHERE
      status = 'candidate'
      AND analysis_status = 'awaiting_details'
      AND ${stillQueuedSql('+30 minutes')}
      AND price * ? <= ?
    ORDER BY ${QUEUE_RANK_SQL}
    LIMIT 180
  `).bind(1 + SALES_TAX_RATE, getBestOfferCeiling(env)).all();

  const listings = selectCategoryBalancedListings(
    rankedListings,
    safeLimit
  );

  if (listings.length === 0) {
    return {
      status: "Enrichment completed",
      attempted: 0,
      enriched: 0,
      failed: 0,
      message: "No candidates are waiting for details",
    };
  }

  const accessToken = await getEbayToken(env);

  const outcomes = await Promise.all(
    listings.map(async (listing) => {
      try {
        const itemUrl =
          "https://api.ebay.com/buy/browse/v1/item/" +
          encodeURIComponent(listing.ebay_item_id);

        countEbayCall("item");
        const response = await fetch(itemUrl, {
          headers: {
            Authorization: `Bearer ${accessToken}`,
            "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
            "X-EBAY-C-ENDUSERCTX": ebayBuyerContext(env),
          },
        });

        if (!response.ok) {
          const responseText = await response.text();

          throw new Error(
            `eBay returned ${response.status}: ${responseText.slice(0, 250)}`
          );
        }

        const item = await response.json();

        const itemSpecifics = {};

        for (const aspect of item.localizedAspects || []) {
          if (aspect.name && aspect.value) {
            itemSpecifics[aspect.name] = aspect.value;
          }
        }

        const shippingDetails = (item.shippingOptions || []).map(
          (option) => ({
            type: option.shippingCostType || null,
            cost: option.shippingCost?.value ?? null,
            currency: option.shippingCost?.currency || "USD",
            minDeliveryDate: option.minEstimatedDeliveryDate || null,
            maxDeliveryDate: option.maxEstimatedDeliveryDate || null,
          })
        );

        const savedDetails = {
          shortDescription: item.shortDescription || "",
          conditionDescription: item.conditionDescription || "",
          fullDescription: String(item.description || "").slice(0, 12000),
          itemSpecifics,
          buyingOptions: item.buyingOptions || [],
          bidCount: item.bidCount ?? null,
          itemEndDate: item.itemEndDate || null,
          shippingDetails,
          returnsAccepted:
            item.returnTerms?.returnsAccepted ?? null,
          returnPeriod: item.returnTerms?.returnPeriod || null,
          returnShippingCostPayer:
            item.returnTerms?.returnShippingCostPayer || null,
          // For the scam checks.
          seller: item.seller
            ? {
                feedbackScore: item.seller.feedbackScore ?? null,
                feedbackPercentage: item.seller.feedbackPercentage ?? null,
                accountType: item.seller.sellerAccountType || null,
              }
            : null,
          imageCount: (item.image?.imageUrl ? 1 : 0) + (item.additionalImages || []).length,
          // The verification panel looks at the first few photos.
          imageUrls: [item.image?.imageUrl, ...(item.additionalImages || []).map((image) => image?.imageUrl)]
            .filter(Boolean).slice(0, 6),
        };

        return {
          ok: true,
          id: listing.id,
          title: listing.title,
          condition: item.condition || "",
          description: JSON.stringify(savedDetails),
          shipping: quotedShipping(item.shippingOptions),
          acceptsOffers: acceptsOffers(item.buyingOptions),
          // For an auction, the current bid is what it costs right now.
          price: Number(item.currentBidPrice?.value ?? item.price?.value),
        };
      } catch (error) {
        return {
          ok: false,
          id: listing.id,
          title: listing.title,
          error: error.message.slice(0, 300),
        };
      }
    })
  );

  const updates = outcomes.map((outcome) => {
    if (outcome.ok) {
      if (outcome.shipping === null || !Number.isFinite(outcome.price) || outcome.price <= 0) {
        return env.DB.prepare(`
          UPDATE listings SET description = ?, status = 'rejected',
            analysis_status = 'filtered', recommendation = 'PASS',
            deal_score = 0,
            reasoning = 'Destination-specific shipping or price unavailable; cannot verify buy cost'
          WHERE id = ?
        `).bind(outcome.description, outcome.id);
      }
      const tax = Math.round((outcome.price + outcome.shipping) * 0.06 * 100) / 100;
      const buyCost = Math.round((outcome.price + outcome.shipping + tax) * 100) / 100;
      if (!isAffordable(buyCost, env, outcome.acceptsOffers)) {
        const over = overBudgetClassification(buyCost, getSpendLimit(env));
        return env.DB.prepare(`
          UPDATE listings SET description = ?, price = ?, shipping_cost = ?,
            estimated_tax = ?, total_buy_cost = ?, status = ?, analysis_status = ?,
            deal_score = 0, recommendation = ?, reasoning = ?
          WHERE id = ?
        `).bind(outcome.description, outcome.price, outcome.shipping, tax, buyCost,
          over.status, over.analysisStatus, over.recommendation, over.reasoning, outcome.id);
      }
      return env.DB.prepare(`
        UPDATE listings SET description = ?, price = ?, shipping_cost = ?,
          estimated_tax = ?, total_buy_cost = ?,
          condition = CASE WHEN ? = '' THEN condition ELSE ? END,
          analysis_status = 'details_ready', last_seen_at = CURRENT_TIMESTAMP
        WHERE id = ?
      `).bind(outcome.description, outcome.price, outcome.shipping, tax,
        buyCost, outcome.condition, outcome.condition, outcome.id);
    }

    return env.DB.prepare(`
      UPDATE listings
      SET
        analysis_status = 'detail_failed',
        reasoning = reasoning || '; Detail request failed'
      WHERE id = ?
    `).bind(outcome.id);
    });

    if (updates.length > 0) {
      await env.DB.batch(updates);
    }

    const enriched = outcomes.filter(
      (outcome) => outcome.ok
    ).length;

    const failedItems = outcomes
      .filter((outcome) => !outcome.ok)
      .map((outcome) => ({
        title: outcome.title,
        error: outcome.error,
      }));

    const remaining = await env.DB.prepare(`
      SELECT COUNT(*) AS count
      FROM listings
      WHERE
        status = 'candidate'
        AND analysis_status = 'awaiting_details'
        AND ${stillQueuedSql('+30 minutes')}
    `).first();

    return {
      status: "Enrichment completed",
      attempted: outcomes.length,
      enriched,
      failed: failedItems.length,
      remainingAwaitingDetails: remaining.count,
      failedItems,
    };
  }

function selectCategoryBalancedListings(listings, limit) {
  const selected = [];
  const selectedIds = new Set();
  // Earbuds have no search of their own but get a turn in the queue.
  const categoryOrder = V2_SEARCHES.map(([, category]) => category).concat("Earbuds");
  const offset = Math.floor(Date.now() / 300000) % categoryOrder.length;
  const rotated = categoryOrder.slice(offset).concat(categoryOrder.slice(0, offset));

  for (const category of rotated) {
    const listing = listings.find((candidate) => candidate.category === category);
    if (listing && !selectedIds.has(listing.id)) {
      selected.push(listing);
      selectedIds.add(listing.id);
    }
    if (selected.length >= limit) return selected;
  }

  for (const listing of listings) {
    if (!selectedIds.has(listing.id)) {
      selected.push(listing);
      selectedIds.add(listing.id);
    }

    if (selected.length >= limit) {
      break;
    }
  }

  return selected;
}

// Ranked queue of enriched listings waiting for analysis: ids and categories
// only. A batch reads it once and then loads each chosen listing by id;
// reading every waiting row in full for each of the ~7 picks per cycle cost
// ~100,000 row reads a day and moved ~2.5 KB of description per row.
// Facebook titles come without an eBay category. The first profile whose
// title words match wins; laptops and projectors first because their words
// are the most specific, headphones before consoles so "Xbox headset" is
// priced as a headset (a wrong guess prices it low, never high).
// Earbuds come before headphones: "Beats Studio Buds" and "QuietComfort
// Earbuds" also match headphone words.
const INTAKE_CATEGORY_ORDER = [
  "Business Laptops", "Projectors", "Earbuds", "Headphones", "Game Consoles", "Cameras", "Premium Audio",
];

export function guessListingCategory(title) {
  const text = String(title || "");
  return INTAKE_CATEGORY_ORDER.find((category) =>
    !RETIRED_CATEGORIES.has(category) && CATEGORY_PROFILES[category]?.requiredTitle?.test(text)
  ) || null;
}

// Earbud repairs BagSpec can price: a reset or re-pair ("software") or a
// missing cable ("charger"). Anything else needs a replacement bud or
// soldering.
export function getEarbudRepairRejectReason(faultType) {
  if (faultType === "software" || faultType === "charger") return null;
  return "Earbud fault needs a replacement bud or battery soldering (only a reset or a missing cable is a repair BagSpec prices)";
}

// Why a category can never be BUY (at most WATCH), or null.
export function getCategoryBuyBlock(category) {
  return getCategoryProfile(category)?.buyBlockedReason || null;
}

// eBay files earbuds under Headphones, so the Headphones search returns
// them; they are saved and priced as Earbuds.
export function categoryForSearchResult(searchCategory, title) {
  if (searchCategory === "Headphones" && EARBUDS_TITLE.test(String(title || ""))) {
    return "Earbuds";
  }
  return searchCategory;
}

// AirPods generations sell for very different amounts (2nd gen about $40,
// Pro 2 about $110, and an unsaid "AirPods Pro" can be either), so a
// comparable must be the same one. Model numbers are on the buds.
const AIRPODS_MODEL_NUMBERS = {
  a1523: "base-1", a1722: "base-1", a2031: "base-2", a2032: "base-2",
  a2564: "base-3", a2565: "base-3", a2083: "pro-1", a2084: "pro-1",
  a2698: "pro-2", a2699: "pro-2", a3047: "pro-2", a3048: "pro-2",
};
const GENERATION_WORDS = {
  first: "1", second: "2", third: "3", fourth: "4", i: "1", ii: "2", iii: "3", iv: "4",
};

// "pro-2", "base-4-anc", "max", "pro-?" when the generation is not said,
// or null when the title is not AirPods.
export function getAirPodsVariant(title) {
  const text = String(title || "").toLowerCase().replace(/\bair\s?pods?\b/g, "airpods")
    .replace(/\bpro(\d)\b/g, "pro $1");
  const at = text.search(/\bairpods\b/);
  if (at < 0) return null;
  if (/\bairpods\s*max\b/.test(text)) return "max";
  // "AirPods 3 Pro" could be either; priced as the cheapest Pro.
  if (/\bairpods\s+\d\s+pro\b/.test(text)) return "pro-?";
  const line = /\bairpods\s+pro\b/.test(text) ? "pro" : "base";
  const number = "(\\d|first|second|third|fourth|iv|iii|ii|i)(?:st|nd|rd|th)?";
  const afterName = text.slice(at).match(new RegExp(
    `^airpods(?:\\s+pro)?\\s*[([]?\\s*(?:gen(?:eration)?\\s*)?${number}\\b(?!\\s*(?:pack|pcs|pairs?|x\\b))`));
  const anywhere = text.match(new RegExp(`\\b${number}\\s*gen(?:eration)?\\b|\\bgen(?:eration)?\\s*(\\d)\\b`));
  const modelNumber = (text.match(/\ba\d{4}\b/g) || [])
    .map((model) => AIRPODS_MODEL_NUMBERS[model]).find(Boolean);
  const raw = afterName?.[1] || anywhere?.[1] || anywhere?.[2] || null;
  let generation = raw ? GENERATION_WORDS[raw] || raw : null;
  if (!generation && modelNumber?.startsWith(`${line}-`)) generation = modelNumber.split("-")[1];
  if (!generation) return `${line}-?`;
  const anc = line === "base" && generation === "4" &&
    /\b(?:anc|active noise|noise[- ]cancel+(?:ing|ation))\b/.test(text) &&
    !/\b(?:without|no|non)[- ](?:anc|active noise|noise)\b/.test(text);
  return `${line}-${generation}${anc ? "-anc" : ""}`;
}

// Added to the explanation so a low resale on a bare "AirPods Pro"
// makes sense; empty for everything else.
export function getUnsaidGenerationNote(title, category) {
  if (category !== "Earbuds" || !getAirPodsVariant(title)?.endsWith("-?")) return "";
  return " The title doesn't say which AirPods generation, so it is priced as the 1st (the cheapest); a newer one is worth more.";
}

// Product lines, most specific first ("Pixel Buds" before any "Buds").
const EARBUD_FAMILIES = [
  ["beats-fit-pro", /\bfit\s+pro\b/],
  ["powerbeats", /\bpower\s?beats\b/],
  ["beats-studio-buds", /\bstudio\s+buds\b/],
  ["beats-solo-buds", /\bsolo\s+buds\b/],
  ["pixel-buds", /\bpixel\s+buds/],
  ["sony-linkbuds", /\blinkbuds/],
  ["sony-wf", /\bwf-?\s?1000\s?xm\d/],
  ["galaxy-buds", /\bgalaxy\s+buds|\bbuds\d?\b/],
  ["bose-qc-earbuds", /\b(?:quiet\s?comfort|qc)\b/],
  ["bose-sport-earbuds", /\bsport\s+earbuds\b/],
  ["jabra-elite", /\bjabra\s+elite\b/],
  ["sennheiser-momentum", /\bmomentum\b/],
];

// Product line, tier words and generation, so "Galaxy Buds2" is not
// priced from "Buds2 Pro", "Powerbeats Pro" from "Pro 2" or "Beats Fit
// Pro", "QC Earbuds" from "Ultra" or "(2nd Gen)".
export function getEarbudVariant(title) {
  const airpods = getAirPodsVariant(title);
  if (airpods) return `airpods:${airpods}`;
  const text = String(title || "").toLowerCase()
    .replace(/\bbuds\s*\+/g, "buds plus").replace(/\bbuds\s+(\d)\b/g, "buds$1");
  const family = EARBUD_FAMILIES.find(([, pattern]) => pattern.test(text))?.[0] || "other";
  const sonyModel = text.match(/\bwf-?\s?1000\s?xm(\d)/)?.[1] || "";
  const linkbudsLine = text.match(/\blinkbuds\s+(s|fit|open)\b/)?.[1] || "";
  const jabraModel = text.match(/\bjabra\s+elite\s+(\d+\w*)/)?.[1] || "";
  const tiers = ["pro", "plus", "live", "fe", "ultra", "sport", "active"]
    .filter((word) => new RegExp(`\\b${word}\\b`).test(text));
  const ROMAN = { ii: "2", iii: "3", iv: "4" };
  const rawGeneration = text.match(/\bbuds(\d)/)?.[1] ||
    text.match(/\bpro\s?(\d)\b/)?.[1] ||
    text.match(/\b(\d)(?:st|nd|rd|th)?\s*gen(?:eration)?\b/)?.[1] ||
    text.match(/\bgen(?:eration)?\s*(\d)\b/)?.[1] ||
    ROMAN[text.match(/\b(ii|iii|iv)\b/)?.[1]] ||
    text.match(/\bmomentum\s+true\s+wireless\s+(\d)\b/)?.[1] || "";
  const generation = rawGeneration === "1" ? "" : rawGeneration;
  return [family, sonyModel, linkbudsLine, jabraModel, tiers.join("+"), generation].join("|");
}

// The earbuds are not all there, or it is the case or an accessory alone.
export function getEarbudsRejectReason(title) {
  // "w/Charging Case" names the case as included, like "w/ Charging Case".
  const text = String(title || "").toLowerCase().replace(/\bw\/(?=\S)/g, "w/ ");
  if (/\b(?:replica|clone|1:1|knock[- ]?off|dupe|tws|similar to)\b|\bcopy\b(?!\s+of\b)|\bstyle\s+(?:wireless\s+)?earbuds\b/.test(text)) {
    return "Look-alike, not genuine earbuds";
  }
  if (/\b(?:for|fits)\s+(?:apple\s+)?air\s?pods\b/.test(text)) {
    return "Made for AirPods (an accessory), not AirPods";
  }
  // A set with one bad bud ("One AirPod Not Charging") is a repair, not a
  // single bud; "Right Earbud Only", "Left Single", "2 Right AirPods" are.
  if (/\b(?:left|right|l|r)\s+(?:(?:ear|side|bud|earbud|ear-bud|air\s?pod)\s+)?only\b|\bonly\s+(?:the\s+)?(?:left|right)\b|\b(?:left|right)\s+single\b|\bsingle\s+(?:[\w/-]+\s+){0,3}(?:air\s?pods?|earbuds?|ear-?buds?|buds?)\b|\b(?:left|right)\s+side\s+ear-?bud\b|^\s*\d+\s+(?:left|right)\b/.test(text)) {
    return "A single earbud or side, not the complete set";
  }
  if (/\b(?:no|missing|without)\s+(?:(?:one|left|right|both|the)\s+)?(?:earbuds?|air\s?pods?|buds?)\b|\bno\s+(?:left|right)\b|(?:\+|\band\b|\bwith\b|\bw\/)\s*(?:one|1)\s+(?:air\s?pod|earbud|bud)\b|\b(?:one|1)\s+(?:air\s?pod|earbud|bud)\s+only\b|\b(?:earbuds?|air\s?pods?|buds?)\s+(?:missing|not included)\b/.test(text)) {
    return "Missing one or both earbuds";
  }
  // Extras the seller says are included are not what is for sale.
  const device = stripIncludedExtras(text)
    .replace(/(?:\b[\w-]+\s+){1,3}(?:included|incl\.?)(?=\s|$)/g, " ");
  if (/\b(?:silicone|skin|ear\s?tips?|ear\s?hooks?|wing\s?tips?|lanyard|strap|keychain|cover|protective)\b/.test(device)) {
    return "Earbud accessory rather than the earbuds";
  }
  // "AirPods Pro Charging Case A2190" or "Earbud Charging Case" is the
  // case alone; a set says "earbuds", "buds", "with case" or a bud model.
  const budModel = (text.match(/\ba\d{4}\b/g) || []).some((model) => AIRPODS_MODEL_NUMBERS[model]);
  if (/\bearbud\s+(?:[\w-]+\s+)?charging\s+case\b/.test(device) ||
      (/\bcase\b/.test(device) && !budModel &&
        !/\b(?:earbuds|ear\s?buds|buds|earphones|headphones|both|pair|set|complete|and)\b|&/.test(text))) {
    return "Charging case alone, not the earbuds";
  }
  return null;
}

// Stores listings emailed in from other marketplaces (Facebook Marketplace
// through Muse today). They skip the eBay item lookup: the email already
// has the description and photos, so they go straight to the analysis
// queue and get the same screen, comparables, math and panel as eBay ones.
// Pickup listings have no shipping or sales tax; the round trip is the
// inbound cost.
export async function storeIntakeEmails(env, messages) {
  const results = [];
  for (const message of messages) {
    const id = String(message?.id || "").slice(0, 100) || null;
    const parsed = parseMuseEmail({
      subject: String(message?.subject || "").slice(0, 500),
      body: String(message?.body || "").slice(0, 20000),
    });
    if (parsed.error) {
      results.push({ id, status: "skipped", reason: parsed.error });
      continue;
    }
    const listing = parsed.listing;
    const details = facebookSavedDetails(listing);
    const tripCost = details.pickup.tripCost;
    const totalBuyCost = Math.round((listing.price + tripCost) * 100) / 100;
    const category = guessListingCategory(listing.title);
    const dealType = facebookDealType(listing);
    const budget = getSpendLimit(env);

    let classification;
    if (!category) {
      classification = {
        status: "rejected", analysisStatus: "filtered", score: 0, recommendation: "PASS",
        reasoning: "Not a kind of item BagSpec prices yet (laptops, consoles, headphones, earbuds from Apple, Beats, Samsung, Google, Sony, Bose, Jabra or Sennheiser, speakers, projectors, cameras)",
      };
    } else if (listing.price <= 0) {
      classification = {
        status: "rejected", analysisStatus: "filtered", score: 0, recommendation: "PASS",
        reasoning: "Free listing; not analyzed (BagSpec needs a price to judge it)",
      };
    } else if (!isAffordable(totalBuyCost, env, false)) {
      classification = overBudgetClassification(totalBuyCost, budget);
    } else {
      classification = classifyTitle(listing.title, totalBuyCost, category, totalBuyCost, dealType);
    }
    // No eBay lookup to wait for.
    const analysisStatus = classification.status === "candidate"
      ? "details_ready"
      : classification.analysisStatus;

    const key = `fb:${listing.itemId}`;
    // A price change re-queues the listing; the same email twice does nothing.
    const write = await env.DB.prepare(`
      INSERT INTO listings (
        ebay_item_id, source, title, description, item_url, image_url, condition,
        category, price, shipping_cost, estimated_tax, total_buy_cost,
        item_creation_date, status, analysis_status, deal_score,
        recommendation, reasoning, deal_type, seller
      )
      VALUES (?, 'facebook', ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
      ON CONFLICT(ebay_item_id) DO UPDATE SET
        title = excluded.title, description = excluded.description,
        image_url = excluded.image_url, condition = excluded.condition,
        category = excluded.category, price = excluded.price,
        shipping_cost = excluded.shipping_cost, total_buy_cost = excluded.total_buy_cost,
        status = excluded.status, analysis_status = excluded.analysis_status,
        deal_score = excluded.deal_score, recommendation = excluded.recommendation,
        reasoning = excluded.reasoning, deal_type = excluded.deal_type,
        first_seen_at = CURRENT_TIMESTAMP, last_seen_at = CURRENT_TIMESTAMP,
        alerted_at = NULL
      WHERE listings.price <> excluded.price
        -- Already bought: a new price changes nothing.
        AND listings.id NOT IN (SELECT listing_id FROM inventory WHERE listing_id IS NOT NULL)
    `).bind(
      key,
      listing.title,
      JSON.stringify(details),
      listing.url,
      listing.photos[0] || null,
      listing.conditionLabel || "Unknown",
      category || "Other",
      listing.price,
      tripCost,
      totalBuyCost,
      toSqlDate(listing.postedAt),
      classification.status,
      analysisStatus,
      classification.score,
      classification.recommendation,
      classification.reasoning,
      classification.dealType || dealType
    ).run();

    const changed = Number(write.meta?.changes || 0) > 0;
    results.push({
      id,
      status: changed ? (analysisStatus === "details_ready" ? "queued" : "filtered") : "duplicate",
      itemId: listing.itemId,
      title: listing.title,
      ...(changed && analysisStatus !== "details_ready" ? { reason: classification.reasoning } : {}),
    });
  }
  return {
    received: messages.length,
    queued: results.filter((r) => r.status === "queued").length,
    results,
  };
}

export async function loadAnalysisQueue(env) {
  const { results } = await env.DB.prepare(`
    SELECT id, category
    FROM listings
    WHERE
      status = 'candidate'
      AND analysis_status = 'details_ready'
      AND (${stillQueuedSql()} OR recommendation = 'RECHECK')
    ORDER BY ${QUEUE_RANK_SQL}
    LIMIT 180
  `).all();
  return results;
}

// Takes the next listing from the queue (best first, rotating through
// categories), skipping excluded categories unless nothing else is left.
export function takeFromAnalysisQueue(queue, excludedCategories = []) {
  const allowed = queue.filter((item) => !excludedCategories.includes(item.category));
  const pick = selectCategoryBalancedListings(allowed.length ? allowed : queue, 1)[0];
  if (pick) queue.splice(queue.indexOf(pick), 1);
  return pick || null;
}

async function analyzeNextCandidate(env, excludedCategories = [], queue = null) {
  const exclusions = Array.isArray(excludedCategories)
    ? excludedCategories.filter(Boolean)
    : [];
  const waiting = queue || await loadAnalysisQueue(env);

  // Load the chosen listing in full. Skip any that changed since the queue
  // was read (for example expired by another run).
  let listing = null;
  while (!listing) {
    const pick = takeFromAnalysisQueue(waiting, exclusions);
    if (!pick) break;
    listing = await env.DB.prepare(`
      SELECT * FROM listings
      WHERE id = ? AND status = 'candidate' AND analysis_status = 'details_ready'
    `).bind(pick.id).first();
  }

  if (!listing) {
    return {
      status: "No enriched candidates are waiting for analysis",
    };
  }

  const accessoryReason =
    (RETIRED_CATEGORIES.has(listing.category) ? `${listing.category} are no longer scanned` : null) ||
    getAccessoryRejectReason(listing.title) ||
    getCategoryRejectReason(listing.title, listing.category);

  if (accessoryReason) {
    await env.DB.prepare(`
      UPDATE listings
      SET
        status = 'rejected',
        analysis_status = 'filtered',
        deal_score = 0,
        recommendation = 'PASS',
        reasoning = ?
      WHERE id = ?
    `).bind(accessoryReason, listing.id).run();

    return {
      status: "Listing rejected before analysis",
      listing: {
        title: listing.title,
        link: listing.item_url,
        category: listing.category,
      },
      reason: accessoryReason,
    };
  }

  let savedDetails = {};

  try {
    savedDetails = JSON.parse(listing.description || "{}");
  } catch {
    savedDetails = {
      shortDescription: listing.description || "",
    };
  }

  // A Best Offer listing over budget is judged as if bought for the full
  // budget; the offer to make comes from the max-offer math further down.
  const offerDeal = listing.deal_type !== "auction" &&
    isOfferDeal(Number(listing.total_buy_cost), env, acceptsOffers(savedDetails.buyingOptions));
  // Judged at the least a seller usually accepts (85% of asking), never
  // under the usual budget and never over the spend limit.
  const purchaseCost = offerDeal
    ? Math.min(getSpendLimit(env), Math.max(getBuyBudget(env),
      roundMoney(Number(listing.total_buy_cost) * OFFER_FLOOR_SHARE)))
    : listing.total_buy_cost;

  const sellerRejectReason = getSellerRejectReason(listing, savedDetails) ||
    getUnverifiedConsoleReason(listing, savedDetails);
  if (sellerRejectReason) {
    await env.DB.prepare(`
      UPDATE listings SET status = 'rejected', analysis_status = 'filtered',
        deal_score = 0, recommendation = 'PASS', reasoning = ? WHERE id = ?
    `).bind(sellerRejectReason, listing.id).run();
    return {
      status: "Listing rejected before analysis",
      listing: { title: listing.title, link: listing.item_url, category: listing.category },
      reason: sellerRejectReason,
    };
  }

  const laptopModel = getVerifiedLaptopModel(listing, savedDetails);
  if (isLaptopCategory(listing.category) && !laptopModel) {
    const reason = "Exact laptop model is not stated by the seller; resale comparables cannot be trusted";
    await env.DB.prepare(`
      UPDATE listings SET status = 'rejected', analysis_status = 'filtered',
        deal_score = 0, recommendation = 'PASS', reasoning = ? WHERE id = ?
    `).bind(reason, listing.id).run();
    return {
      status: "Listing rejected before analysis",
      listing: { title: listing.title, link: listing.item_url, category: listing.category },
      reason,
    };
  }

  // A seller relisting the same item at the same or a higher price means it
  // did not sell there, so it is not underpriced. Matching the seller keeps
  // different sellers' identical generic titles apart.
  const relisted = listing.seller && await env.DB.prepare(`
    SELECT 1 FROM listings
    WHERE title = ? AND seller = ? AND id <> ? AND price <= ?
      AND first_seen_at <= datetime(?, '-3 days')
    LIMIT 1
  `).bind(listing.title, listing.seller, listing.id, listing.price, listing.first_seen_at).first();
  // The same seller listing the same title again (or several units at once)
  // showed up as two WATCH deals; one is enough.
  const duplicate = !relisted && listing.seller && await env.DB.prepare(`
    SELECT 1 FROM listings
    WHERE title = ? AND seller = ? AND id <> ?
      AND recommendation IN ('BUY', 'WATCH')
      AND first_seen_at >= datetime(?, '-14 days')
    LIMIT 1
  `).bind(listing.title, listing.seller, listing.id, listing.first_seen_at).first();
  if (duplicate) {
    const reason = "Same seller and title as a deal already shown";
    await env.DB.prepare(`
      UPDATE listings SET status = 'rejected', analysis_status = 'filtered',
        deal_score = 0, recommendation = 'PASS', reasoning = ? WHERE id = ?
    `).bind(reason, listing.id).run();
    return {
      status: "Listing rejected before analysis",
      listing: { title: listing.title, link: listing.item_url, category: listing.category },
      reason,
    };
  }
  if (relisted) {
    const reason = "Relisted at the same or a lower earlier price; it has not sold";
    await env.DB.prepare(`
      UPDATE listings SET status = 'rejected', analysis_status = 'filtered',
        deal_score = 0, recommendation = 'PASS', reasoning = ? WHERE id = ?
    `).bind(reason, listing.id).run();
    return {
      status: "Listing rejected before analysis",
      listing: { title: listing.title, link: listing.item_url, category: listing.category },
      reason,
    };
  }

  // Recheck against the verified, destination-specific buy cost from
  // enrichment before spending an AI call.
  const priceReason =
    (listing.total_buy_cost > getSpendLimit(env) && !offerDeal
      ? overBudgetClassification(listing.total_buy_cost, getSpendLimit(env)).reasoning
      : null) ||
    getModelPriceRejectReason(listing.title, listing.category, purchaseCost);
  if (priceReason) {
    await env.DB.prepare(`
      UPDATE listings SET status = 'rejected', analysis_status = 'filtered',
        deal_score = 0, recommendation = 'PASS', reasoning = ? WHERE id = ?
    `).bind(priceReason, listing.id).run();
    return {
      status: "Listing rejected before analysis",
      listing: { title: listing.title, link: listing.item_url, category: listing.category },
      reason: priceReason,
    };
  }

  let isFlip = listing.deal_type === "flip";
  const flipEvidence = [listing.title, savedDetails.conditionDescription]
    .filter(Boolean).join(" ");
  const flipDescription = [savedDetails.shortDescription, savedDetails.fullDescription]
    .filter(Boolean).join(" ").replace(/<[^>]*>/g, " ");
  if (isFlip && (flipFaultFound(flipEvidence) ||
      flipFaultFound(flipDescription, FLIP_DESCRIPTION_FAULT_PATTERN))) {
    // The seller's notes reveal a fault, so analyze it as a repair (with a
    // repair estimate and risk) instead of throwing it away.
    await env.DB.prepare(
      "UPDATE listings SET deal_type = 'repair' WHERE id = ?"
    ).bind(listing.id).run();
    listing.deal_type = "repair";
    isFlip = false;
  }

  const listingData = {
    title: listing.title,
    dealType: listing.deal_type === "auction" ? "auction" : isFlip ? "flip" : "repair",
    category: listing.category,
    condition: listing.condition,
    price: listing.price,
    inboundShipping: listing.shipping_cost,
    estimatedTax: listing.estimated_tax,
    totalPurchaseCost: purchaseCost,
    ...(offerDeal ? { askingTotal: listing.total_buy_cost, bestOffer: true } : {}),
    details: savedDetails,
  };

  // Working flips need no repair diagnosis, so they skip the AI screening.
  const analysis = isFlip
    ? getFlipAnalysis(listing, savedDetails)
    : await screenRepairWithAi(env, listing, listingData, savedDetails);

  let comps = {
    count: 0,
    prices: [],
    conservativeResale: 0,
    lowConfidence: true,
  };

  if (laptopModel && !normalizeModelText(analysis.comparisonSearchQuery).includes(laptopModel)) {
    analysis.reject = true;
    analysis.rejectReason = "AI comparison query omitted the seller-stated laptop model";
  }

  // An AI query about a different brand or model prices the wrong item;
  // the listing's own title is the safer query.
  const queryMismatch = !analysis.reject && !isFlip &&
    getComparisonQueryMismatch(listing.title, analysis.comparisonSearchQuery);
  if (queryMismatch) {
    analysis.comparisonQueryMismatch = queryMismatch;
    const titleQuery = getTitleComparisonQuery(listing.title);
    if (titleQuery) {
      analysis.comparisonSearchQuery = titleQuery;
    } else {
      // Without a model number, "Nikon digital camera" would be priced
      // from any Nikon.
      analysis.reject = true;
      analysis.rejectReason = `Can't tell which model this is (${queryMismatch})`;
    }
  }

  if (!analysis.reject && analysis.comparisonSearchQuery) {
    comps = await findWorkingComparables(
      env,
      analysis.comparisonSearchQuery,
      listing.category,
      laptopModel,
      listing.ebay_item_id,
      listing.title
    );
  }

  // A working item listed at under half of what genuine ones ask is far
  // more often fake, stolen, or not as described than a real bargain. The
  // only BUY BagSpec ever made was "AirPods Max ... one of one" at $64 when
  // working pairs ask $135+.
  // Broken earbuds: a dead bud or battery needs a replacement bud (often
  // fake itself) or soldering, so only a reset or a missing cable is a
  // repair, and those units are judged like working ones: a fake "for
  // parts" pair is as cheap as a real one.
  const earbudRepair = !isFlip && listing.category === "Earbuds";
  const earbudRepairReason = earbudRepair ? getEarbudRepairRejectReason(analysis.faultType) : null;
  if (earbudRepairReason && !analysis.reject) {
    analysis.reject = true;
    analysis.rejectReason = earbudRepairReason;
  }
  const judgeAsWorking = isFlip || earbudRepair;
  const tooCheapReason = judgeAsWorking
    ? getTooCheapReason(listing.total_buy_cost, comps,
      getCategoryProfile(listing.category)?.tooCheapRatio)
    : null;
  if (tooCheapReason && !analysis.reject) {
    analysis.reject = true;
    analysis.rejectReason = tooCheapReason;
  }

  const scamCheck = getScamCheck({ listing, details: savedDetails, comps, isFlip: judgeAsWorking });
  if (!analysis.reject && scamCheck.hardReason) {
    analysis.reject = true;
    analysis.rejectReason = scamCheck.hardReason;
  } else if (!analysis.reject && scamCheck.points >= SCAM_PASS_POINTS) {
    analysis.reject = true;
    analysis.rejectReason = `Likely scam or not as described: ${scamCheck.flags.join(", ")}`;
  }
  // Claude's BUY check sees the same warning signs.
  if (scamCheck.flags.length) listingData.scamFlags = scamCheck.flags;

  const repairEvidence = getSellerEvidence(listing, savedDetails);
  const referencePartsCost = isFlip
    ? 0
    : getRepairPartsCost(analysis.faultType, listing, repairEvidence);
  let partsCost = roundMoney(
    Math.max(
      Number(analysis.partsCostLow) || 0,
      Number(analysis.partsCostHigh) || 0,
      referencePartsCost || 0
    )
  );

  const repairRisk = clamp(
    Number(analysis.repairRisk) || 10,
    1,
    10
  );

  const successProbability = clamp(
    Number(analysis.repairSuccessProbability) || 0,
    0,
    100
  );

  // Asking prices run well above what items actually sell for, so a known
  // model's resale never exceeds its typical sold price, and other models
  // are discounted.
  let modelResale = matchModelResale(listing.title, listing.category);
  // Sold evidence can only lower the resale estimate, and the lookups are
  // capped daily, so spend them only on listings that could still reach
  // BUY: a confirmed repair type, and a cost that clears the WATCH bar at
  // the asking-price estimate.
  // A set priced from a cheaper cluster after it was too spread out is
  // never a BUY (getPriceClusterBuyBlock), so it spends no lookups.
  const couldReachBuy = (isFlip || referencePartsCost !== null) &&
    !comps.priceCluster?.rescuedLowConfidence &&
    purchaseCost + partsCost <=
      maxViableBuyCost(comps.conservativeResale, listing.category);
  if (!modelResale && !analysis.reject && comps.count >= 3 && !comps.lowConfidence &&
      couldReachBuy) {
    try {
      modelResale = await getSoldEvidence(env, listing.category, comps);
    } catch (error) {
      console.error("Sold evidence lookup failed", error);
    }
  }
  // Units sell for less than working ones ask, so a "sold price" above the
  // comparables' lower quartile is wrong data (a refurbisher's listing, the
  // wrong model). It must never unlock BUY: the only BUY BagSpec ever made
  // was a $64 "AirPods Max" unlocked by a $234 sold price when working pairs
  // asked from $200.
  const referenceRejected = getReferenceRejectReason(modelResale, comps);
  if (referenceRejected) modelResale = null;
  const askingLowerQuartile = comps.lowerQuartile || comps.conservativeResale / 0.9;
  // A hand-checked sold price next to clean comparables teaches the rate
  // used for models without one.
  // Not from a cheaper price cluster: that lower quartile is picked to be
  // low, and would teach a rate that inflates every other model.
  if (!referenceRejected && !comps.priceCluster && isCalibrationReference(modelResale)) {
    try {
      await recordSoldRateSample(env, makeSoldRateSample({
        category: listing.category,
        model: modelResale.model,
        soldPrice: modelResale.resale,
        askingLowerQuartile,
        comparableCount: comps.count,
        lowConfidence: comps.lowConfidence,
      }));
    } catch (error) {
      console.error("Sold-rate sample failed", error);
    }
  }
  let soldRate = null;
  if (!modelResale) {
    try {
      soldRate = chooseSoldRate(await loadSoldRates(env), listing.category);
    } catch (error) {
      console.error("Sold-rate lookup failed", error);
      soldRate = chooseSoldRate(null, listing.category);
    }
  }
  let ebayResale = roundMoney(
    modelResale
      ? Math.min(comps.conservativeResale, modelResale.resale)
      : comps.conservativeResale > 0 ? askingLowerQuartile * soldRate.rate : 0
  );

  const buyBlockedBy = [];
  if (!modelResale) buyBlockedBy.push("no sold-price reference for this model");
  if (referencePartsCost === null)
    buyBlockedBy.push("repair type is unconfirmed or has no parts-price reference");
  if (scamCheck.points >= SCAM_BLOCK_POINTS)
    buyBlockedBy.push(`scam warning signs: ${scamCheck.flags.join(", ")}`);
  const categoryBuyBlock = getCategoryBuyBlock(listing.category);
  if (categoryBuyBlock) buyBlockedBy.push(categoryBuyBlock);
  const priceClusterBuyBlock = getPriceClusterBuyBlock(comps);
  if (priceClusterBuyBlock) buyBlockedBy.push(priceClusterBuyBlock);
  let localResale = roundMoney(
    ebayResale * getLocalResaleRate(listing.category)
  );

  const outboundShipping = getOutboundShippingEstimate(
    listing.category
  );

  const packingCost = 5;
  // A local buy has no eBay Money Back Guarantee: a hidden fault found
  // after pickup (drift, a worn battery, a lock) is the buyer's loss.
  // Paid in cash with no returns, so the cover grows with the price.
  const minReserve = savedDetails.source === "facebook"
    ? Math.max(LOCAL_MIN_RESERVE, roundMoney(Number(purchaseCost) * 0.08))
    : 5;
  let ebayFee = roundMoney(ebayResale * 0.136 + 0.4);

  let riskReserve = roundMoney(
    Math.min(
      50,
      Math.max(
        minReserve,
        ((100 - successProbability) / 100) *
          purchaseCost *
          0.35
      )
    )
  );

  let ebayProfit = roundMoney(
    ebayResale -
      ebayFee -
      outboundShipping -
      packingCost -
      purchaseCost -
      partsCost -
      riskReserve
  );

  let localProfit = roundMoney(
    localResale -
      purchaseCost -
      partsCost -
      riskReserve -
      5
  );

  let recommendedChannel =
    ebayProfit > localProfit + LOCAL_PREFERENCE_DOLLARS ? "eBay" : "Local";

  let estimatedProfit =
    recommendedChannel === "eBay" ? ebayProfit : localProfit;
  const thresholds = getDecisionThresholds(listing.category, getBuyBudget(env), purchaseCost);

  let investment =
    purchaseCost +
    partsCost +
    packingCost +
    (recommendedChannel === "eBay" ? outboundShipping : 5);

  let roiPercent =
    investment > 0
      ? roundMoney((estimatedProfit / investment) * 100)
      : 0;

  let recommendation = "PASS";
  let newStatus = "rejected";
  let verification = null;

  const meetsBuyMath =
    !analysis.reject &&
    !comps.lowConfidence &&
    comps.count >= 3 &&
    estimatedProfit >= thresholds.buyProfit &&
    roiPercent >= thresholds.buyRoi &&
    successProbability >= 70 &&
    repairRisk <= 6;
  // Most models have no sold-price reference, which kept almost every good
  // deal at WATCH. With many matching comparables (already discounted by
  // the sold rate, which is at most 0.72 unless the category has its own
  // evidence, and never above 0.8), Claude's match check may stand in.
  const onlyMissingSoldReference =
    buyBlockedBy.length === 1 &&
    !modelResale &&
    referencePartsCost !== null &&
    comps.count >= CLAUDE_MIN_COMPS_WITHOUT_SOLD_REFERENCE;

  // An auction's price is today's bid and will rise. The max bid is the
  // highest bid that still makes the BUY profit and return within budget.
  // A Best Offer listing over budget uses the same math for its max offer.
  const isAuction = listing.deal_type === "auction";
  // Spending past the usual budget doubles the loss when the estimate is
  // wrong (asking-price clusters like the T580 from $800+ listings), so a
  // stretch needs a sold-price reference and a likely repair. Without them,
  // bids and offers stay within the usual budget.
  const stretchAllowed = Boolean(modelResale) && successProbability >= 80;
  const maxBidFor = (resale, parts) => solveMaxBid({
    ebayResale: resale,
    localResaleRate: getLocalResaleRate(listing.category),
    partsCost: parts,
    successProbability,
    outboundShipping,
    packingCost,
    inboundShipping: Number(listing.shipping_cost || 0),
    budget: stretchAllowed ? getSpendLimit(env) : getBuyBudget(env),
    buyBudget: getBuyBudget(env),
    category: listing.category,
  });
  let auctionMaxBid = isAuction || offerDeal ? maxBidFor(ebayResale, partsCost) : null;
  let auctionHasRoom = !isAuction || auctionMaxBid >= Number(listing.price || 0) + 1;
  let offerPlan = offerDeal
    ? getBestOfferPlan({ maxOffer: auctionMaxBid, askingPrice: listing.price })
    : null;
  const offerHasRoom = !offerDeal || offerPlan.realistic;

  const stretchBlocked = !stretchAllowed &&
    isStretchCost(isAuction || offerDeal ? 0 : listing.total_buy_cost, env);
  if (stretchBlocked) {
    buyBlockedBy.push("stretch buy (over the usual budget) needs a sold-price reference and 80%+ repair success");
  }
  if (meetsBuyMath && auctionHasRoom && offerHasRoom && !stretchBlocked &&
      (buyBlockedBy.length === 0 || onlyMissingSoldReference)) {
    recommendation = "BUY";
    newStatus = "qualified";
  } else if (
    !analysis.reject &&
    !comps.lowConfidence &&
    comps.count >= 3 &&
    offerHasRoom &&
    // An auction already bid past the most it is worth is not a deal.
    auctionHasRoom &&
    estimatedProfit >= thresholds.watchProfit &&
    roiPercent >= thresholds.watchRoi &&
    successProbability >= 60
  ) {
    recommendation = "WATCH";
    newStatus = "analyzed";
  }

  // Nothing reaches WATCH or BUY without the verification panel. The
  // math is the first gate; the panel is the second, and it can only lower
  // a decision, never raise it.
  let panel = null;
  if (recommendation === "BUY" || recommendation === "WATCH") {
    panel = await verifyWithPanel(env, {
      listing: listingData,
      photos: photoUrls(savedDetails, listing.image_url),
      comparables: (comps.comparables || []).slice(0, 10),
      pricedAs: analysis.comparisonSearchQuery,
      likelyIssue: analysis.likelyIssue,
      faultType: analysis.faultType,
      ebayResale,
      localResale,
      localResaleRate: getLocalResaleRate(listing.category),
      outboundShipping,
      purchaseCost,
      partsCost,
      riskReserve,
      recommendedChannel,
      estimatedProfit,
      soldPriceReference: modelResale
        ? { price: modelResale.resale, source: modelResale.source || "BagSpec sold-price table" }
        : null,
      auction: isAuction
        ? {
            currentBid: Number(listing.price || 0),
            maxBid: auctionMaxBid,
            bidCount: savedDetails.bidCount ?? null,
            endsAt: listing.item_end_date,
          }
        : null,
      bestOffer: offerDeal
        ? { askingPrice: Number(listing.price || 0), maxOffer: auctionMaxBid }
        : null,
    }, {
      ebayResale,
      ebayProfit,
      localProfit,
      localResaleRate: getLocalResaleRate(listing.category),
      partsCost,
      investment,
      ebayInvestment: purchaseCost + partsCost + packingCost + outboundShipping,
      localInvestment: purchaseCost + partsCost + packingCost + 5,
    }, thresholds, isFlip);

    if (panel.decision === "pass") {
      recommendation = "PASS";
      newStatus = "rejected";
    } else if (panel.decision !== "buy") {
      recommendation = "WATCH";
      newStatus = "analyzed";
    }

    // Show the panel's realistic numbers, not the first estimate.
    const priceVote = panel.votes.find((vote) => vote.reviewer === "price" && vote.status === "done");
    const faultVote = panel.votes.find((vote) => vote.reviewer === "fault" && vote.status === "done");
    if (priceVote && priceVote.realisticResale < ebayResale) {
      ebayResale = roundMoney(priceVote.realisticResale);
      localResale = roundMoney(ebayResale * getLocalResaleRate(listing.category));
    }
    if (faultVote && faultVote.realisticRepairCost > partsCost) {
      partsCost = roundMoney(faultVote.realisticRepairCost);
    }
    // Every stored number follows the panel's realistic resale and repair
    // cost, so the breakdown, max bid and offer agree with each other.
    const adjusted = computeDealMath({
      ebayResale,
      localResaleRate: getLocalResaleRate(listing.category),
      partsCost,
      purchaseCost,
      successProbability,
      outboundShipping,
      packingCost,
      minReserve,
    });
    ({ ebayFee, riskReserve, ebayProfit, localProfit, recommendedChannel, investment } = adjusted);
    // The panel only lowers resale or raises repair cost, so this is never
    // above the first estimate.
    estimatedProfit = adjusted.estimatedProfit;
    roiPercent = adjusted.roiPercent;
    const panelReasons = [...panel.reasons];
    // The label must match the stored numbers.
    if (recommendation === "BUY" &&
        (estimatedProfit < thresholds.buyProfit || roiPercent < thresholds.buyRoi)) {
      recommendation = "WATCH";
      newStatus = "analyzed";
      panelReasons.push(`at the panel's numbers profit is $${estimatedProfit.toFixed(2)} at ${roiPercent}%, under the BUY bar`);
    }
    if (recommendation === "WATCH" &&
        (estimatedProfit < thresholds.watchProfit || roiPercent < thresholds.watchRoi)) {
      recommendation = "PASS";
      newStatus = "rejected";
      panelReasons.push(`at the panel's numbers profit is $${estimatedProfit.toFixed(2)} at ${roiPercent}%, under the WATCH bar`);
    }
    if (auctionMaxBid !== null) {
      auctionMaxBid = Math.min(auctionMaxBid, maxBidFor(ebayResale, partsCost));
      auctionHasRoom = !isAuction || auctionMaxBid >= Number(listing.price || 0) + 1;
      if (offerDeal) offerPlan = getBestOfferPlan({ maxOffer: auctionMaxBid, askingPrice: listing.price });
      // At the panel's numbers the auction may already be bid past what
      // it is worth, or the offer may fall under what sellers accept.
      if (recommendation !== "PASS" && (!auctionHasRoom || (offerDeal && !offerPlan.realistic))) {
        recommendation = "PASS";
        newStatus = "rejected";
        panelReasons.push(isAuction
          ? `at the panel's numbers the most to bid is $${auctionMaxBid}, at or under the current bid`
          : `at the panel's numbers the most to offer is $${auctionMaxBid}, under ${Math.round(BEST_OFFER_MIN_SHARE_OF_ASKING * 100)}% of the asking price`);
      }
    }
    verification = {
      reason: panelReasons.length
        ? `Panel ${recommendation}: ${panelReasons.join("; ")}`
        : "Panel approved: every reviewer agreed.",
    };
  }

  const targetProfit = thresholds.targetProfit;

  const availableAllIn =
    recommendedChannel === "eBay"
      ? ebayResale -
        ebayFee -
        outboundShipping -
        packingCost -
        partsCost -
        riskReserve -
        targetProfit
      : localResale -
        partsCost -
        riskReserve -
        5 -
        targetProfit;

  // All-in = (price + shipping) x 1.06, so price = all-in / 1.06 - shipping.
  const calculatedOffer = roundMoney(
    Math.max(
      0,
      availableAllIn / (1 + SALES_TAX_RATE) - listing.shipping_cost
    )
  );

  // An in-budget listing already works at its price. If it takes offers,
  // suggest one between the polite floor and the price; otherwise the price.
  const askingPrice = Number(listing.price || 0);
  const inBudgetOffer = acceptsOffers(savedDetails.buyingOptions)
    ? roundMoney(Math.min(askingPrice, Math.max(calculatedOffer, Math.ceil(askingPrice * BEST_OFFER_MIN_SHARE_OF_ASKING))))
    : askingPrice;

  // For an auction the "offer" is the most to bid; for an over-budget Best
  // Offer listing it is the most to offer.
  const suggestedOffer =
    recommendation === "PASS"
      ? 0
      : isAuction || offerDeal
        ? auctionMaxBid
        : inBudgetOffer;

  const profitScore = clamp(
    (Math.max(estimatedProfit, 0) / 100) * 35,
    0,
    35
  );

  const roiScore = clamp(
    (Math.max(roiPercent, 0) / 100) * 25,
    0,
    25
  );

  const successScore = successProbability * 0.3;
  const riskPenalty = repairRisk * 2;

  const dealScore = Math.round(
    clamp(
      profitScore +
        roiScore +
        successScore +
        (comps.count >= 5 ? 10 : 0) -
        riskPenalty,
      0,
      100
    )
  );

  const finalExplanation =
    comps.count < 3
      ? `${recommendation}: BagSpec found only ${comps.count} valid working comparable listing${comps.count === 1 ? "" : "s"}, so there is not enough reliable market data to estimate resale value. The likely issue is ${analysis.likelyIssue}. Repair difficulty is ${analysis.repairDifficulty}/10, risk is ${repairRisk}/10, and estimated repair success is ${successProbability}%. Estimated parts cost is $${partsCost.toFixed(2)}. This deal is being passed because the resale value cannot be verified and the repair risk is too high.`
      : comps.lowConfidence
        ? `${recommendation}: BagSpec found ${comps.count} possible comparables, but their prices vary too widely to establish a reliable value for this exact configuration. The likely issue is ${analysis.likelyIssue}. Repair difficulty is ${analysis.repairDifficulty}/10, risk is ${repairRisk}/10, and estimated repair success is ${successProbability}%. Estimated parts cost is $${partsCost.toFixed(2)}. This deal is being passed until the exact configuration can be valued confidently.`
      : isFlip
        ? `${recommendation}: Working resale flip with no planned repair. BagSpec found ${comps.count} valid working comparables and estimated resale at $${ebayResale.toFixed(2)} on eBay or $${localResale.toFixed(2)} locally, producing an estimated ${recommendedChannel} profit of $${estimatedProfit.toFixed(2)} and an ROI of ${roiPercent.toFixed(1)}%.`
      : `${recommendation}: The likely issue is ${analysis.likelyIssue}. Repair difficulty is ${analysis.repairDifficulty}/10, risk is ${repairRisk}/10, and estimated repair success is ${successProbability}%. BagSpec found ${comps.count} valid working comparables and estimated resale at $${ebayResale.toFixed(2)} on eBay or $${localResale.toFixed(2)} locally. Estimated parts cost is $${partsCost.toFixed(2)}, producing an estimated ${recommendedChannel} profit of $${estimatedProfit.toFixed(2)} and an ROI of ${roiPercent.toFixed(1)}%.`;

  const claudeNote = verification ? ` ${verification.reason}` : "";
  const offerNote = !offerDeal
    ? ""
    : offerPlan.realistic && recommendation !== "PASS"
      ? ` Asks $${Number(listing.price || 0).toFixed(2)} with Best Offer: offer ${offerRange(listing.price, auctionMaxBid, 2)}. Profit assumes the seller accepts up to $${auctionMaxBid.toFixed(2)}.`
      : !offerPlan.realistic
        ? ` Asks $${Number(listing.price || 0).toFixed(2)} with Best Offer, but it only works at $${Math.max(0, auctionMaxBid).toFixed(2)} or less, under ${Math.round(BEST_OFFER_MIN_SHARE_OF_ASKING * 100)}% of the asking price. eBay sellers usually decline offers that low.`
        : "";
  const explanationWithLimits = (
    (recommendation === "WATCH" && buyBlockedBy.length
      ? `${finalExplanation} Not eligible for BUY: ${buyBlockedBy.join("; ")}.${claudeNote}`
      : analysis.reject && analysis.rejectReason && recommendation === "PASS"
        ? `${finalExplanation} Rejected: ${analysis.rejectReason}.`
        : finalExplanation + claudeNote)
  ) + offerNote + getUnsaidGenerationNote(listing.title, listing.category) +
    (comps.count >= 3 && !comps.lowConfidence ? getPriceClusterNote(comps) : "");

  // The most BagSpec suggests spending: the max bid or offer, or the price.
  const plannedSpend = (isAuction || offerDeal) && Number(auctionMaxBid) > 0
    ? roundMoney((Number(auctionMaxBid) + Number(listing.shipping_cost || 0)) * (1 + SALES_TAX_RATE))
    : Number(listing.total_buy_cost || purchaseCost);
  const financialBreakdown = {
    dealType: listing.deal_type === "auction" ? "auction" : isFlip ? "flip" : "repair",
    // Over the usual budget: shown on alerts so it is always the owner's call.
    stretchBuy: isStretchCost(plannedSpend, env)
      ? { usualBudget: getBuyBudget(env), spend: plannedSpend }
      : null,
    auctionMaxBid,
    auctionEndsAt: isAuction ? listing.item_end_date : null,
    faultType: analysis.faultType,
    referencePartsCost,
    partsReferenceChecked: REPAIR_PARTS_CHECKED,
    buyBlockedBy,
    scamFlags: scamCheck.flags,
    comparisonSearchQuery: analysis.comparisonSearchQuery,
    comparisonQueryMismatch: analysis.comparisonQueryMismatch || null,
    searchQueriesTried: comps.searchQueriesTried || [],
    comparableCount: comps.count,
    comparableLowConfidence: comps.lowConfidence,
    comparablePriceSpread: comps.priceSpread || 0,
    comparablePrices: comps.prices.slice(0, 10),
    // Set when the comparables split and the cheaper group set the price.
    comparablePriceCluster: comps.priceCluster || null,
    // The cheapest matches, so a wrong comparable set can be diagnosed.
    comparableSample: (comps.comparables || []).slice(0, 5).map((item) => ({
      title: String(item.title || "").slice(0, 80),
      total: item.total,
    })),
    soldRate,
    purchaseCost,
    askingCost: listing.total_buy_cost,
    offerDeal,
    estimatedPartsCost: partsCost,
    riskReserve,
    modelSoldReference: modelResale
      ? {
          model: modelResale.model,
          typicalSoldPrice: modelResale.resale,
          checked: modelResale.checked || MODEL_RESALE_CHECKED,
          source: modelResale.source || "BagSpec sold-price table",
          sales: modelResale.sales ?? null,
        }
      : null,
    ebayResale,
    localResale,
    ebayFee,
    outboundShipping,
    packingCost,
    ebayProfit,
    localProfit,
    recommendedChannel,
    estimatedProfit,
    roiPercent,
    suggestedOffer,
    repairDifficulty: analysis.repairDifficulty,
    repairRisk,
    repairSuccessProbability: successProbability,
    redFlags: analysis.redFlags,
    finalVerification: verification,
    referenceRejected,
    panel: panel
      ? { decision: panel.decision, reasons: panel.reasons, votes: panel.votes, costUsd: roundMoney(panel.costUsd || 0) }
      : null,
    explanation: explanationWithLimits,
    rejectReason: analysis.rejectReason,
  };

  await env.DB.prepare(`
    UPDATE listings
    SET
      likely_issue = ?,
      estimated_parts_cost = ?,
      estimated_resale_local = ?,
      estimated_resale_ebay = ?,
      estimated_profit = ?,
      roi_percent = ?,
      repair_risk = ?,
      deal_score = ?,
      suggested_offer = ?,
      offer_needed = ?,
      recommended_channel = ?,
      recommendation = ?,
      reasoning = ?,
      status = ?,
      analysis_status = 'complete'
    WHERE id = ?
  `).bind(
    analysis.likelyIssue,
    partsCost,
    localResale,
    ebayResale,
    estimatedProfit,
    roiPercent,
    repairRisk,
    dealScore,
    suggestedOffer,
    offerDeal ? 1 : 0,
    recommendedChannel,
    recommendation,
    JSON.stringify(financialBreakdown),
    newStatus,
    listing.id
  ).run();

  return {
    status: "Analysis completed",
    listing: {
      title: listing.title,
      link: listing.item_url,
      category: listing.category,
      totalPurchaseCost: listing.total_buy_cost,
    },
    repair: {
      likelyIssue: analysis.likelyIssue,
      difficulty: analysis.repairDifficulty,
      risk: repairRisk,
      successProbability,
      estimatedPartsCost: partsCost,
    },
    resale: {
      comparisonSearchQuery: analysis.comparisonSearchQuery,
      searchQueriesTried: comps.searchQueriesTried || [],
      comparableCount: comps.count,
      lowConfidence: comps.lowConfidence,
      priceSpread: comps.priceSpread || 0,
      ebay: ebayResale,
      local: localResale,
      comparableSamples: (comps.comparables || [])
        .slice(0, 5)
        .map((item) => ({
          title: item.title,
          total: item.total,
        })),
    },
    decision: {
      recommendation,
      dealScore,
      recommendedChannel,
      estimatedProfit,
      roiPercent,
      suggestedOffer,
      finalVerification: verification,
      panel: panel ? { decision: panel.decision, reasons: panel.reasons } : null,
    },
    redFlags: analysis.redFlags,
    explanation: explanationWithLimits,
  };
}

// Runs the verification panel within the Claude budget and daily cap. When
// it cannot run, the deal is "unverified": at most WATCH, flagged as such.
async function verifyWithPanel(env, context, math, thresholds, isFlip) {
  const unverified = (reason) => ({ decision: "unverified", reasons: [reason], votes: [], costUsd: 0 });
  const client = createClaudeClient(env);
  if (!client) return unverified("Not verified: ANTHROPIC_API_KEY is not set");
  try {
    if (await getVerificationCallsToday(env) >= getClaudeDailyLimit(env)) {
      return unverified("Not verified: the daily verification limit is reached");
    }
    const budget = await getClaudeBudgetStatus(env);
    if (budget.monthRemaining <= 0) {
      return unverified(`Not verified: the monthly Claude budget of $${budget.monthlyBudget} is used up`);
    }
    // Counted before the calls so failed panels still count toward the cap.
    await recordAiUsage(env, "verification_calls");
    const panel = await runVerificationPanel(client, context, math, thresholds, { isFlip });
    await recordClaudeSpend(env, panel.costUsd);
    return panel;
  } catch (error) {
    return unverified(`Not verified: ${String(error?.message || error).slice(0, 180)}`);
  }
}

// Monthly Claude budget (default $10, the most the owner wants to spend).
// Screening may use at most 1/30 of it per day so one busy day cannot eat the
// month; BUY checks only need money left in the month.
function getClaudeMonthlyBudget(env) {
  const value = Number(String(env.CLAUDE_MONTHLY_BUDGET_USD ?? "").trim() || NaN);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_CLAUDE_MONTHLY_BUDGET_USD;
}

export function summarizeClaudeBudget(monthlyBudget, monthSpent, todaySpent) {
  const dailyScreeningAllowance = monthlyBudget / 30;
  return {
    monthlyBudget,
    monthSpent: roundMoney(monthSpent),
    todaySpent: roundMoney(todaySpent),
    monthRemaining: monthlyBudget - monthSpent,
    screeningAllowed:
      monthSpent < monthlyBudget && todaySpent < dailyScreeningAllowance,
  };
}

async function getClaudeBudgetStatus(env) {
  await ensureRuntimeTables(env);
  const row = await env.DB.prepare(`
    SELECT
      COALESCE(SUM(micro_usd), 0) AS month_micro,
      COALESCE(SUM(CASE WHEN usage_day = date('now') THEN micro_usd END), 0) AS today_micro
    FROM claude_spend
    WHERE usage_day >= date('now', 'start of month')
  `).first();
  return summarizeClaudeBudget(
    getClaudeMonthlyBudget(env),
    Number(row?.month_micro || 0) / 1_000_000,
    Number(row?.today_micro || 0) / 1_000_000
  );
}

async function recordClaudeSpend(env, costUsd) {
  const micro = Math.ceil(Math.max(0, Number(costUsd) || 0) * 1_000_000);
  await ensureRuntimeTables(env);
  await env.DB.prepare(`
    INSERT INTO claude_spend (usage_day, micro_usd, calls) VALUES (date('now'), ?, 1)
    ON CONFLICT(usage_day) DO UPDATE SET
      micro_usd = micro_usd + excluded.micro_usd, calls = calls + 1
  `).bind(micro).run();
}

function getClaudeDailyLimit(env) {
  const raw = String(env.CLAUDE_DAILY_CALL_LIMIT ?? "").trim();
  const limit = Number(raw);
  return raw && Number.isInteger(limit) && limit >= 0 ? limit : DAILY_VERIFICATION_LIMIT;
}

// Scam checks for deals. In production the flips that reached WATCH or BUY
// included five $50-80 "AirPods Max" with no returns and a description
// that only repeated the title (two sellers listed theirs twice), and a
// camera mainboard listed as a working camera. Signals come from data the
// item lookup already returns, so the checks make no extra eBay calls.
export const SCAM_BLOCK_POINTS = 2; // at most WATCH, with the reasons shown
export const SCAM_PASS_POINTS = 5;  // passed as a likely scam

// Asking to pay or talk outside eBay removes eBay's buyer protection.
const OFF_EBAY_PAYMENT =
  /\b(?:zelle|venmo|cash\s?app|western union|money\s?gram|wire transfer|gift cards?|whats\s?app|telegram|paypal\s+(?:friends|f\s?&\s?f|family))\b/;
// On Facebook, cash, Venmo or Zelle at pickup is normal. These are not:
// payments that can't be reversed, moving the chat off Facebook, or a
// seller who wants to ship or be paid before you see the item.
const LOCAL_SCAM_PAYMENT =
  /\b(?:cash\s?app|western union|money\s?gram|wire transfer|gift cards?|whats\s?app|telegram|paypal\s+(?:friends|f\s?&\s?f|family))\b/;
const SHIPS_OR_PREPAY =
  /\b(?:can ship|will ship|i(?:'ll| will)? ship|shipping only|ship (?:it )?to you|deposit|pay (?:first|upfront|up front|before)|payment (?:first|upfront|up front|before)|hold it for)\b/;
// A working-item listing that is really a box, a picture or a part.
const NOT_THE_DEVICE =
  // ("motherboard" alone is not enough: "laptop with new motherboard".)
  /\b(?:box only|empty box|box and manual only|replica|dummy|picture of|photo of|image of|replacement parts?|(?:main\s?board|motherboard|logic board|pcb)\s+(?:only|replacement))\b/;
const STOCK_PHOTO =
  /\b(?:stock (?:photo|image|picture)s?|(?:photos?|pictures?|images?) (?:are |is )?(?:for|just for) (?:reference|illustration)|not (?:the )?actual (?:item|photos?|pictures?|images?)|generic (?:photo|image|picture)s?)\b/;
const CONTACT_DETAILS =
  /[\w.+-]+@[\w-]+\.[a-z]{2,}|\(?\b\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}\b/i;

const plainText = (value) => String(value || "")
  .replace(/<style[\s\S]*?<\/style>|<script[\s\S]*?<\/script>/gi, " ")
  .replace(/<[^>]*>/g, " ")
  .replace(/&(?:nbsp|amp|quot|#39);/gi, " ")
  .replace(/\s+/g, " ")
  .trim()
  .toLowerCase();

export function getScamCheck({ listing, details = {}, comps = null, isFlip = false }) {
  const title = plainText(listing.title);
  const description = plainText([details.shortDescription, details.conditionDescription,
    details.fullDescription].filter(Boolean).join(" "));

  // Cash, Venmo and texting the seller are how Facebook Marketplace works;
  // the buyer meets the seller and tests the item before paying.
  const local = details.source === "facebook";
  if (local && (LOCAL_SCAM_PAYMENT.test(description) || SHIPS_OR_PREPAY.test(description))) {
    return { hardReason: "Seller wants to ship, take a deposit, or be paid in a way that can't be reversed; a local deal only works when you see it and pay at pickup", points: 0, flags: [] };
  }
  if (!local && OFF_EBAY_PAYMENT.test(description)) {
    return { hardReason: "Seller mentions paying or talking outside eBay, which removes buyer protection", points: 0, flags: [] };
  }
  if (!isFlip) return { hardReason: null, points: 0, flags: [] };
  if (NOT_THE_DEVICE.test(title)) {
    return { hardReason: "Listing is for a box, picture or part, not a working device", points: 0, flags: [] };
  }

  const flags = [];
  let points = 0;
  const flag = (weight, text) => { points += weight; flags.push(text); };

  const seller = details.seller || {};
  const feedbackScore = seller.feedbackScore === null || seller.feedbackScore === undefined
    ? null : Number(seller.feedbackScore);
  const feedbackPercentage = seller.feedbackPercentage === null || seller.feedbackPercentage === undefined
    ? null : Number(seller.feedbackPercentage);
  if (feedbackScore !== null && feedbackScore < 10) {
    flag(2, `new seller (${feedbackScore} feedback)`);
  } else if (feedbackPercentage !== null && feedbackPercentage < 97) {
    flag(1, `seller feedback is ${feedbackPercentage}%`);
  }

  // Nothing written beyond the title (often pasted as both the summary and
  // the description).
  const descriptionWords = (title ? description.split(title).join(" ") : description)
    .replace(/[^a-z0-9]+/g, " ").trim();
  if (descriptionWords.length < 30) flag(local ? 1 : 2, "the description only repeats the title");

  // Muse often sends one photo of a Facebook listing.
  if (!local && Number.isFinite(details.imageCount) && details.imageCount <= 1) flag(1, "only one photo");
  if (STOCK_PHOTO.test(description)) flag(2, "the seller says the photos are not of the actual item");
  if (!local && CONTACT_DETAILS.test(description)) flag(1, "the description lists a phone number or email");
  const trustProblem = flags.length > 0;

  // Private sellers often take no returns, so alone it is only a small sign.
  if (details.returnsAccepted === false) flag(1, "no returns");

  // Asking prices run high, so real deals are often 25-50% of them too: a
  // low price counts only alongside a trust problem above.
  const prices = comps?.prices || [];
  // Facebook has no seller feedback, so a low price counts on its own
  // there: at most WATCH, so it is checked before buying.
  // Often-faked items (earbuds) count a low price on its own everywhere.
  const fakeProne = Boolean(getCategoryProfile(listing.category)?.lowPriceIsSuspect);
  if ((trustProblem || local || fakeProne) && prices.length >= 3) {
    const lowerQuartile = getScamReferenceLowerQuartile(comps);
    const share = Number(listing.total_buy_cost) / lowerQuartile;
    if (lowerQuartile > 0 && share < 0.7) {
      flag(2, `priced at ${Math.round(share * 100)}% of what working ones ask`);
    }
  }
  return { hardReason: null, points, flags };
}

// A working flip asking under half of the comparables lower quartile (a
// larger share for often-faked categories).
export function getTooCheapReason(buyCost, comps, ratio = TOO_CHEAP_RATIO) {
  const lowerQuartile = getScamReferenceLowerQuartile(comps);
  if (!(lowerQuartile > 0)) return null;
  const share = Number(ratio) > 0 ? Number(ratio) : TOO_CHEAP_RATIO;
  if (!(lowerQuartile > 0) || Number(buyCost) >= lowerQuartile * share) return null;
  const portion = share === 0.5 ? "half" : `${Math.round(share * 100)}%`;
  return `Price $${Number(buyCost).toFixed(2)} is under ${portion} of what working ones ask ($${lowerQuartile.toFixed(2)}+); likely fake, scam, or not as described`;
}

async function screenRepairWithAi(env, listing, listingData, savedDetails) {
  // Claude Haiku first; the free Workers AI model is the fallback when there
  // is no key, the budget is used up, or Claude fails.
  const client = createClaudeClient(env);
  if (client) {
    try {
      const budget = await getClaudeBudgetStatus(env);
      if (budget.screeningAllowed) {
        const result = await screenRepairWithClaude(client, listingData);
        await recordClaudeSpend(env, result.costUsd);
        await recordAiUsage(env, "screening_calls");
        // The owner cannot solder, so those repairs are passed outright.
        if (result.analysis.faultType === "needs_soldering") {
          result.analysis.reject = true;
          result.analysis.rejectReason =
            result.analysis.rejectReason || "Repair needs soldering";
        }
        const analysis = applyDeterministicRepairRules(
          normalizeRepairAnalysis(validateRepairAnalysis(result.analysis)),
          listing,
          savedDetails
        );
        analysis.screenedBy = CLAUDE_SCREEN_MODEL;
        return analysis;
      }
    } catch (error) {
      console.error("Claude screening failed; using Workers AI", error);
    }
  }

  const aiResult = await env.AI.run(
    "@cf/ibm-granite/granite-4.0-h-micro",
    {
      messages: [
        {
          role: "system",
          content: `
You are a conservative electronics repair screener.

Evaluate damaged or nonworking electronics for a DIY repair flipper.
Never invent facts that are not in the listing.
Treat liquid damage, device locks, missing motherboards, severe corrosion,
and unknown board-level failures as high risk.
Simple replaceable components such as batteries, RAM, storage drives,
fans, power supplies, lamps, and external adapters are preferable.

Parts estimates must include likely replacement parts and small supplies.
The comparison search query must identify the exact configuration, not merely
the broad model family. Include the brand, model number, and any known year,
generation, processor tier, RAM, or storage capacity needed to avoid mixing
materially different versions. Use 3 to 10 words. Do not include condition or
marketplace words such as used, broken, parts, repair, working, or eBay.

repairDifficulty and repairRisk must be numbers from 1 to 10. Do not add
words or explanations to either number. For example, use 5, not "Moderate",
and use 8, not "8 - high risk".
Repair success probability must be an integer percentage from 0 to 100.
For example, 80 means an 80 percent probability, not 0.80.

Use these approximate repair-success ranges:
- Missing RAM, SSD, battery, charger, lamp, fan, or another easily
  replaceable part: 70 to 90
- A clearly identified minor repair: 65 to 85
- Powers on but is otherwise untested: 50 to 70
- No power with an unknown cause: 20 to 45
- Liquid damage, corrosion, device locks, or suspected board failure: 5 to 25

Only use 0 when the item is effectively irreparable or is missing a critical
motherboard or main assembly. Do not assume a motherboard failure merely
because RAM, storage, a battery, or a charger is missing. Do not include an
expensive speculative motherboard unless the listing provides evidence that
the motherboard failed.

The explanation must discuss only the actual item, likely repair, evidence,
repair difficulty, and uncertainty. Do not estimate resale value or profit.
Never explain how the comparison query was constructed or refer to these
instructions.

faultType names the repair and must be exactly one of: missing_storage,
missing_ram, missing_storage_and_ram, battery, charger, software,
fan_or_thermal, keyboard, screen, hinge, joycon_drift, disc_drive,
lamp, earpads, other. Use other when the listing does not plainly state the
fault, or when it states more than one unrelated fault.

Return only one valid JSON object with these keys:
itemName, comparisonSearchQuery, likelyIssue, faultType, repairDifficulty,
repairRisk, repairSuccessProbability, partsCostLow, partsCostHigh, laborHours,
redFlags, reject, rejectReason, explanation. Do not use Markdown.
          `.trim(),
        },
        {
          role: "user",
          content:
            "Analyze this listing:\n" +
            JSON.stringify(listingData).slice(0, 7000),
        },
      ],
      temperature: 0.1,
      max_tokens: 650,
    }
  );

  await recordAiUsage(env, "screening_calls");

  let analysis;
  try {
    analysis = applyDeterministicRepairRules(
      normalizeRepairAnalysis(validateRepairAnalysis(parseAiResponse(aiResult))),
      listing,
      savedDetails
    );
  } catch (error) {
    await env.DB.prepare(`
      UPDATE listings
      SET analysis_status = 'needs_review',
          reasoning = ?
      WHERE id = ?
    `).bind(JSON.stringify({
      error: 'AI screening response could not be trusted',
      details: String(error.message || error).slice(0, 800),
    }), listing.id).run();
    throw error;
  }

  return analysis;
}

function getFlipAnalysis(listing, savedDetails = {}) {
  // Facebook titles are often just "Sony Noise Canceling Headphones", with
  // the model only in the seller's words; searching the bare title priced a
  // $65 WH-XB910N from $20 Sony headphones.
  const descriptionQuery = savedDetails?.source === "facebook"
    ? getDescriptionModelQuery(listing.title, savedDetails.fullDescription)
    : null;
  return {
    itemName: listing.title,
    comparisonSearchQuery: String(descriptionQuery || listing.title || "")
      .trim().split(/\s+/).slice(0, 10).join(" "),
    likelyIssue: "None: listed as working (resale flip)",
    faultType: "none",
    repairDifficulty: 1,
    repairRisk: 2,
    repairSuccessProbability: 90,
    partsCostLow: 0,
    partsCostHigh: 0,
    laborHours: 0,
    redFlags: [],
    reject: false,
    rejectReason: "",
    explanation: "Listed as used and working; resell without repair.",
  };
}

function parseAiResponse(result) {
  let value = result?.response ?? result;

  if (value?.choices?.[0]?.message?.content !== undefined) {
    value = value.choices[0].message.content;
  }

  if (typeof value === "object" && value !== null) {
    return value;
  }

  if (typeof value !== "string") {
    throw new Error("AI returned an unsupported response");
  }

  value = value
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```$/i, "")
    .trim();

  const objectStart = value.indexOf("{");
  const objectEnd = value.lastIndexOf("}");

  if (objectStart >= 0 && objectEnd > objectStart) {
    value = value.slice(objectStart, objectEnd + 1);
  }

  return JSON.parse(value);
}

function validateRepairAnalysis(value) {
  const validNumber = (key) =>
    value?.[key] !== null && value?.[key] !== undefined &&
    value?.[key] !== '' && Number.isFinite(Number(value[key]));
  const validText = (key) =>
    typeof value?.[key] === 'string' && value[key].trim().length > 0;
  const valid = value && typeof value === 'object' &&
    !Array.isArray(value) &&
    typeof value.reject === 'boolean' &&
    (value.reject === true
      ? validText('rejectReason')
      : validText('comparisonSearchQuery') && validText('likelyIssue') &&
        Number.isFinite(parseRepairScore(value.repairDifficulty)) &&
        Number.isFinite(parseRepairScore(value.repairRisk)) &&
        validNumber('repairSuccessProbability') &&
        validNumber('partsCostHigh') &&
        parseRepairScore(value.repairDifficulty) >= 1 &&
        parseRepairScore(value.repairDifficulty) <= 10 &&
        parseRepairScore(value.repairRisk) >= 1 &&
        parseRepairScore(value.repairRisk) <= 10 &&
        Number(value.repairSuccessProbability) >= 0 &&
        Number(value.repairSuccessProbability) <= 100 &&
        Number(value.partsCostHigh) >= 0);

  if (!valid) {
    const shape = value && typeof value === 'object'
      ? Object.keys(value).slice(0, 18).join(',')
      : typeof value;
    const preview = JSON.stringify(value).slice(0, 350);
    throw new Error(
      `Invalid AI screening response; keys: ${shape}; sample: ${preview}`
    );
  }
  return value;
}

function parseRepairScore(value) {
  const labels = {
    easy: 2,
    low: 2,
    simple: 2,
    moderate: 5,
    medium: 5,
    difficult: 8,
    hard: 8,
    high: 8,
    severe: 10,
  };
  const label = String(value ?? '').trim().toLowerCase();
  if (Object.hasOwn(labels, label)) return labels[label];
  if (!label) return NaN;
  const riskWarning = /\b(liquid|water damage|corrosion|locked|board failure|high risk|severe)\b/.test(label);
  const leadingLabel = label.match(/^(easy|low|simple|moderate|medium|difficult|hard|high|severe)\b/);
  if (leadingLabel) {
    return riskWarning ? Math.max(8, labels[leadingLabel[1]]) : labels[leadingLabel[1]];
  }
  const leadingNumber = label.match(/^(\d+(?:\.\d+)?)\s*(?:%|\b|\s*-)/);
  if (!leadingNumber) return NaN;
  const numeric = Number(leadingNumber[1]);
  if (!Number.isFinite(numeric) || numeric < 1) return NaN;
  const score = numeric <= 10 ? numeric :
    numeric <= 100 ? Math.ceil(numeric / 10) : NaN;
  if (riskWarning) return Math.max(8, score);
  return score;
}

function normalizeRepairAnalysis(value) {
  const analysis = value && typeof value === "object" ? value : {};

  return {
    itemName: String(analysis.itemName || "Unknown item"),
    comparisonSearchQuery: String(
      analysis.comparisonSearchQuery || analysis.itemName || ""
    )
      .trim()
      .split(/\s+/)
      .slice(0, 10)
      .join(" "),
    likelyIssue: String(analysis.likelyIssue || "Unknown fault"),
    faultType: Object.hasOwn(REPAIR_PARTS, String(analysis.faultType || "").trim().toLowerCase())
      ? String(analysis.faultType).trim().toLowerCase()
      : "other",
    repairDifficulty: Math.round(
      clamp(parseRepairScore(analysis.repairDifficulty), 1, 10)
    ),
    repairRisk: Math.round(
      clamp(parseRepairScore(analysis.repairRisk), 1, 10)
    ),
    repairSuccessProbability: Math.round(
      clamp(Number(analysis.repairSuccessProbability) || 0, 0, 100)
    ),
    partsCostLow: Math.max(Number(analysis.partsCostLow) || 0, 0),
    partsCostHigh: Math.max(Number(analysis.partsCostHigh) || 0, 0),
    laborHours: Math.max(Number(analysis.laborHours) || 0, 0),
    redFlags: Array.isArray(analysis.redFlags)
      ? analysis.redFlags.map(String).slice(0, 10)
      : [],
    reject: analysis.reject === true,
    rejectReason: String(analysis.rejectReason || ""),
    explanation: String(analysis.explanation || ""),
  };
}

function isLaptopCategory(category) {
  return category === "Business Laptops" || category === "Laptops";
}

function normalizeModelText(value) {
  return String(value || "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function getVerifiedLaptopModel(listing, savedDetails) {
  if (!isLaptopCategory(listing.category)) return null;
  const aspects = savedDetails.itemSpecifics || {};
  const sellerModel = Object.entries(aspects).find(([key]) => key.toLowerCase() === "model")?.[1];
  const family = /\b(?:latitude|inspiron|precision|vostro|xps|alienware|thinkpad|ideapad|yoga|elitebook|probook|zbook|envy|spectre|pavilion|macbook|aspire|swift|nitro|zenbook|vivobook|surface)\b/i;
  for (const source of [listing.title, sellerModel]) {
    const text = String(source || "");
    const match = family.exec(text);
    if (!match) continue;
    const context = text.slice(match.index + match[0].length, match.index + match[0].length + 32);
    const tokens = context.match(/\b(?:[a-z]{1,4}\d{2,5}[a-z0-9-]*|\d{3,5}[a-z0-9-]*)\b/gi) || [];
    const valid = tokens.filter((token) =>
      !/^20\d{2}$/.test(token) &&
      !/^x360$/i.test(token) &&
      !/^(?:i[3579]|m[1357]|ryzen\d?|xeon)\d*[a-z0-9-]*$/i.test(token) &&
      !/^\d+(?:gb|tb|mhz|ghz|wh)$/i.test(token) &&
      !/^win\d+$/i.test(token)
    );
    if (valid.length) return normalizeModelText(valid[0]);
  }
  return null;
}

function applyDeterministicRepairRules(
  analysis,
  listing,
  savedDetails
) {
  const evidence = [
    listing.title,
    listing.condition,
    savedDetails.shortDescription,
    savedDetails.conditionDescription,
    savedDetails.fullDescription,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  const bootsToBios = /\bboot(?:s|ed|ing)?\s+to\s+bios\b/.test(
    evidence
  );
  const missingStorage =
    /\b(?:no|missing|without)\s+(?:ssd|hdd|hard drive|storage)\b/.test(
      evidence
    );
  const additionalMissingParts =
    /\b(?:no|missing|without)\s+(?:ram|memory|battery|charger|adapter)\b/.test(
      evidence
    );
  const seriousDamage =
    /\b(?:liquid damage|water damage|corrosion|activation locked|icloud locked|mdm locked|no power|motherboard|logic board|broken screen|damaged screen|broken hinge)\b/.test(
      evidence
    );
  const untested = /\b(?:untested|not tested|unable to test|as[- ]is)\b/.test(evidence);
  const missingPower = /\b(?:no charger|charger not included|no charging cord|no power cord|no (?:ac |power )?adapter|adapter not included)\b/.test(evidence);
  const demonstratedPower = /\b(?:boots? to bios|tested working|powers? on|turns? on)\b/.test(evidence);

  const likelyIssue = String(analysis.likelyIssue || "").toLowerCase();
  const simpleReplaceableIssue =
    /\b(?:battery|ram|memory|ssd|hdd|hard drive|storage|charger|adapter|fan|lamp)\b/.test(
      likelyIssue
    );

  if (
    bootsToBios &&
    missingStorage &&
    !additionalMissingParts &&
    !seriousDamage && (!untested || demonstratedPower)
  ) {
    analysis.likelyIssue = "Missing SSD; system reaches BIOS";
    analysis.faultType = "missing_storage";
    analysis.repairDifficulty = Math.min(
      Number(analysis.repairDifficulty) || 3,
      3
    );
    analysis.repairRisk = Math.min(
      Number(analysis.repairRisk) || 3,
      3
    );
    analysis.repairSuccessProbability = Math.max(
      Number(analysis.repairSuccessProbability) || 0,
      80
    );
    analysis.partsCostLow = Math.min(
      Number(analysis.partsCostLow) || 35,
      35
    );
    analysis.partsCostHigh = Math.min(
      Number(analysis.partsCostHigh) || 60,
      60
    );
  }

  // Keep the model's risk score internally consistent. A straightforward,
  // replaceable-part repair cannot reasonably be both high probability and
  // maximum risk unless the listing contains separate serious-damage evidence.
  if (simpleReplaceableIssue && !seriousDamage && (!untested || demonstratedPower)) {
    const successProbability = Number(
      analysis.repairSuccessProbability
    ) || 0;

    if (successProbability >= 75) {
      analysis.repairRisk = Math.min(
        Number(analysis.repairRisk) || 4,
        4
      );
    } else if (successProbability >= 60) {
      analysis.repairRisk = Math.min(
        Number(analysis.repairRisk) || 6,
        6
      );
    }
  }

  if (untested && !demonstratedPower) {
    analysis.repairRisk = Math.max(Number(analysis.repairRisk) || 0, missingPower ? 8 : 7);
    analysis.repairSuccessProbability = Math.min(Number(analysis.repairSuccessProbability) || 0, missingPower ? 40 : 55);
    if (/\bbattery\b/i.test(analysis.likelyIssue || "")) {
      analysis.likelyIssue = "Untested device; battery failure not confirmed";
    }
    analysis.redFlags = [...new Set([...(analysis.redFlags || []), "Untested; no proof of power", ...(missingPower ? ["Power adapter missing"] : [])])];
  }

  if (listing.category === "Projectors") {
    const noLight = /\b(?:did not produce any light|no light|no light output|lamp (?:does not|doesn't|won't) (?:light|turn on))\b/.test(evidence);
    const powerLite118 = /\bpowerlite[\s-]*118\b/.test(evidence);
    const suspectedLamp = /\b(?:lamp|bulb)\b/.test(evidence + " " + likelyIssue);

    if (powerLite118 && suspectedLamp) {
      // Verified against Epson's ELPLP97 price on 2026-10-01.
      analysis.partsCostHigh = Math.max(Number(analysis.partsCostHigh) || 0, 76);
    }

    if (noLight) {
      // Powering on does not prove the lamp is the only failed component.
      analysis.repairRisk = Math.max(Number(analysis.repairRisk) || 0, 7);
      analysis.repairSuccessProbability = Math.min(Number(analysis.repairSuccessProbability) || 0, 55);
      analysis.redFlags = [...new Set([...(analysis.redFlags || []), "No light output; cause unconfirmed"])];
    }
  }

  return analysis;
}

export async function findWorkingComparables(
  env,
  searchQuery,
  category = "",
  requiredModel = null,
  excludedItemId = null,
  listingTitle = ""
) {
  const accessToken = await getEbayToken(env);
  const categoryProfile = getCategoryProfile(category);

  const originalWords = cleanComparableWords(searchQuery);
  const query = buildComparableSearchQuery(originalWords, category);
  const searchQueries = [query];
  const minimumComparablePrice = getMinimumComparablePrice(category);
  const select = (items) => selectComparables(items, {
    originalWords,
    category,
    requiredModel,
    excludedItemId,
    searchQueries,
    listingTitle,
  });

  // The search floor is a little under the real one so a cheap item whose
  // shipping lifts it over the floor still counts.
  const first = await searchComparableListings(
    accessToken, query, categoryProfile, minimumComparablePrice * 0.85);
  const result = select(first.items);

  // Popular models (TI-83, TI-84) have thousands of listings, so the 200
  // cheapest were all just under the real floor and every one was thrown
  // out: 0 comparables for the commonest, best-selling models. When the
  // page was full and too little survived, search again from the real floor.
  let items = first.items;
  let best = result;
  let activeQuery = query;
  if (result.count < 3 && first.total > first.items.length) {
    const second = await searchComparableListings(
      accessToken, query, categoryProfile, minimumComparablePrice);
    items = second.items;
    best = { ...select(second.items), searchRetriedAtFloor: true };
  }
  // Too few: try once more with just the brand and model (or the first
  // words when there is no model number). "Too few comparables" was the
  // top reason working flips got no verdict, often from long titles such
  // as "Razer Barracuda X Wired Headset USB" that few listings repeat.
  // Matching still uses the full title, so the model number still has to
  // match.
  if (best.count < 3) {
    const broader = buildBroaderComparableQuery(originalWords, category);
    if (!broader || searchQueries.includes(broader)) return best;
    searchQueries.push(broader);
    const retry = await searchComparableListings(
      accessToken, broader, categoryProfile, minimumComparablePrice * 0.85);
    const retried = select(retry.items);
    if (retried.count <= best.count) return { ...best, searchQueriesTried: searchQueries };
    items = retry.items;
    activeQuery = broader;
    best = { ...retried, searchRetriedBroader: true };
    if (best.count < 3) return best;
  }

  // The category floor keeps straps and chargers out, but it also drops
  // every real listing of a model that normally sells under it, leaving
  // only overpriced asks: a $48 Nikon P90 was priced at $295. Look at the
  // same model just under the floor; if it sells there at least as often,
  // price it from both, so cheap models are priced as cheap models.
  const lowFloor = Math.max(10, minimumComparablePrice * 0.3);
  const below = await searchComparableListings(
    accessToken, activeQuery, categoryProfile, lowFloor, minimumComparablePrice);
  const belowFloor = selectComparables(below.items, {
    originalWords, category, requiredModel, excludedItemId, searchQueries, minimumPrice: lowFloor, listingTitle,
  });
  if (belowFloor.count >= 3 && belowFloor.count >= best.count) {
    return {
      ...selectComparables([...below.items, ...items], {
        originalWords, category, requiredModel, excludedItemId, searchQueries, minimumPrice: lowFloor, listingTitle,
      }),
      belowFloorMarket: true,
      ...(best.searchRetriedAtFloor ? { searchRetriedAtFloor: true } : {}),
    };
  }
  return best;
}

// One eBay search for working listings, cheapest first, priced at or above
// priceFloor and, when given, under priceCeiling (eBay filters on item price
// without shipping).
async function searchComparableListings(accessToken, query, categoryProfile, priceFloor, priceCeiling = null) {
  {
    const searchUrl = new URL(
      "https://api.ebay.com/buy/browse/v1/item_summary/search"
    );

    searchUrl.searchParams.set("q", query);
    // 200 is the most one call returns. With 100, popular models such as
    // the TI-84 filled the whole page with sub-$35 cases and parts listings
    // and BagSpec reported 0 comparables.
    searchUrl.searchParams.set("limit", "200");
    searchUrl.searchParams.set("sort", "price");

    if (categoryProfile?.ebayCategoryId) {
      searchUrl.searchParams.set(
        "category_ids",
        categoryProfile.ebayCategoryId
      );
    }

    searchUrl.searchParams.set(
      "filter",
      // Sorting by price would otherwise fill the results with accessories
      // and parts priced below any complete working unit. selectComparables
      // applies the exact floor to price plus shipping afterwards.
      `conditions:{USED},itemLocationCountry:US,price:[${Math.floor(priceFloor)}..${priceCeiling ? Math.ceil(priceCeiling) : ""}],priceCurrency:USD`
    );

    countEbayCall("comparables");
    const response = await fetch(searchUrl, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
      },
    });

    if (!response.ok) {
      throw new Error(
        `Comparable search failed ${response.status}: ${await response.text()}`
      );
    }

    const data = await response.json();
    const seenItemIds = new Set();
    const items = [];

    for (const item of data.itemSummaries || []) {
      const itemId = item.itemId || item.itemWebUrl || item.title;

      if (!seenItemIds.has(itemId)) {
        seenItemIds.add(itemId);
        items.push(item);
      }
    }
    return { items, total: Number(data.total) || items.length };
  }
}

// True when the title contains the model number (normalized: letters and
// digits only) as a whole number: "p90" must not match "Coolpix P900" or
// "P950", different cameras at several times the price. A digit that
// directly continues the number means a different model; a space or hyphen
// ends it ("P90 12.1MP" is a P90). Letters may follow ("T480s", "XM4").
export function titleHasModel(title, modelToken) {
  const token = String(modelToken || "").toLowerCase();
  if (!token) return false;
  let chars = "";
  const gapBefore = [];
  const hyphenBefore = [];
  let gap = true;
  let hyphen = false;
  for (const ch of String(title || "").toLowerCase()) {
    if (/[a-z0-9]/.test(ch)) {
      chars += ch;
      gapBefore.push(gap);
      hyphenBefore.push(hyphen);
      gap = false;
      hyphen = false;
    } else {
      gap = true;
      hyphen = ch === "-";
    }
  }
  gapBefore.push(true);
  let from = 0;
  for (;;) {
    const at = chars.indexOf(token, from);
    if (at === -1) return false;
    const end = at + token.length;
    const joinsBefore = at > 0 && !gapBefore[at] && /\d/.test(chars[at - 1]) && /\d/.test(token[0]);
    const joinsAfter = end < chars.length && !gapBefore[end] && /\d/.test(chars[end]) && /\d/.test(token.at(-1));
    // A one-letter prefix makes a different model: "X-T200" (a $600
    // mirrorless) is not a FinePix "T200". Longer prefixes such as "DSC-"
    // in "DSC-W220" are the same model's series name.
    const letterPrefix = at > 0 && /[a-z]/.test(token[0]) && /[a-z]/.test(chars[at - 1]) &&
      gapBefore[at - 1] && (!gapBefore[at] || hyphenBefore[at]);
    if (!joinsBefore && !joinsAfter && !letterPrefix) return true;
    from = at + 1;
  }
}

const NICER_THAN_USED_TITLE =
  /\b(?:refurbished|refurb|renewed|remanufactured|open box|brand new|new in box|new sealed|factory sealed|sealed|nib|bnib|mint in box)\b/i;

// Extras that make a listing worth more than a plain used unit. A
// comparable with one is skipped unless the listing has it too: a camera
// body is not priced from "with 18-55mm lens" kits, a console alone not
// from bundles with games and boxes.
const COMPARABLE_EXTRAS = [
  /\bbundles?\b/i,
  // "Cleaning kit" or "repair kit" is not a lens kit; "18-55" is a lens
  // range with or without "mm" ("Nikon D3500 18-55").
  /(?<!(?:cleaning|repair|tool|screwdriver|maintenance)\s)\bkit\b|\b\d{2,3}\s?-\s?\d{2,3}(?:\s?mm\b|(?=\s(?:lens|vr|is|stm|dc|af|f\/?\d|kit|zoom)\b))|\b(?:with|w\/|\+)\s+(?:\S+\s+){0,3}lens(?:es)?\b/i,
  /\b(?:in|with|w\/)\s+(?:the\s+)?(?:original\s+|orig\s+)?box\b|\bcomplete in box\b|\bcib\b|\boriginal box\b|\bboxed\b/i,
  /\b\d+\s+games\b|\bgames included\b|\b(?:with|w\/|\+)\s+(?:\S+\s+){0,2}games\b/i,
  /\b(?:2|3|4|two|three|four)\s+controllers\b/i,
];

// "No box", "not in box" and "without box" say the extra is missing.
// Also "no 18-55 lens", "without kit lens", "kit lens not included".
const NEGATED_EXTRA =
  /\b(?:no|not\s+in|without|w\/o|missing)\s+(?:\S+\s+){0,2}(?:box|lens|games?|controllers?|bundle|kit)\b|\b(?:(?:kit|the|original|zoom)\s+)?(?:box|lens|games?|controllers?|bundle|kit)\s+(?:not\s+included|missing|sold\s+separately)\b/gi;
// A bare range at the end of a camera title is a kit lens ("D3500 18-55");
// on a laptop it is memory or storage ("16-512").
const CAMERA_END_LENS = /\b\d{2,3}\s?-\s?\d{2,3}\s*(?:$|[,/|&+])/;

export function hasExtrasListingLacks(comparableTitle, listingTitle, category = "") {
  if (!listingTitle) return false;
  const comparable = String(comparableTitle || "").replace(NEGATED_EXTRA, " ");
  const listing = String(listingTitle || "").replace(NEGATED_EXTRA, " ");
  const patterns = /camera/i.test(category) ? [...COMPARABLE_EXTRAS, CAMERA_END_LENS] : COMPARABLE_EXTRAS;
  return patterns.some((pattern) =>
    pattern.test(comparable) && !pattern.test(listing));
}

// "GR III", "A7 II", "RX100 VII": a Roman numeral after a model word is a
// different generation at a different price. Returns word -> numeral.
// A space or hyphen before the numeral, or none after a digit ("A7III",
// "X100VI"); a bare word ending in "ii" ("Hawaii") is not a generation.
const GENERATION_PATTERN = /\b([a-z0-9]+[\s-]|[a-z0-9]*\d)(ii|iii|iv|vi|vii)x?\b/gi;

const ARABIC_TO_ROMAN = { 2: "ii", 3: "iii", 4: "iv", 6: "vi", 7: "vii" };

// One spelling per generation: "A7 Mark III", "A7M3" and "A7 III" all read
// as "a7 iii"; "K-3" as "k3"; "G7 X" as "g7x".
function normalizeGenerationText(text) {
  return String(text || "").toLowerCase()
    .replace(/\b([a-z]+)-(\d)/g, "$1$2")
    .replace(/\b([a-z]\d+)\s+x\b/g, "$1x")
    // Only after a model word with a digit; elsewhere getMarkVariant decides.
    .replace(/\b([a-z0-9]*\d[a-z0-9]*)\s+(?:mark|mk)\.?\s*(ii|iii|iv|vi|vii|[2-7])\b/g,
      (_, model, n) => `${model} ${ARABIC_TO_ROMAN[n] || n}`)
    .replace(/\b([a-z]+\d+)\s?m([2-7])\b/g, (_, model, n) => `${model} ${ARABIC_TO_ROMAN[n] || n}`)
    // "Z 6II", "Z 7 II": join a lone letter to its number before a numeral.
    .replace(/\b([a-z])\s(\d{1,2})(?=\s?(?:ii|iii|iv|vi|vii)\b)/g, "$1$2");
}

export function getGenerations(text) {
  const generations = new Map();
  for (const match of normalizeGenerationText(text).matchAll(GENERATION_PATTERN)) {
    const word = match[1].replace(/[^a-z0-9]/g, "");
    if (word && word !== "mark" && word !== "mk") generations.set(word, match[2]);
  }
  return generations;
}

// True when the comparable is another generation of the queried model:
// a query word followed by a numeral must match, and a query word without
// one must not gain one ("Ricoh GR Digital" is not a $900 "GR III").
export function isOtherGeneration(comparableTitle, queryText) {
  const query = getGenerations(queryText);
  const comparable = getGenerations(comparableTitle);
  const queryWords = new Set(normalizeGenerationText(queryText)
    .split(/[^a-z0-9]+/).filter(Boolean));
  for (const [word, numeral] of comparable) {
    if (!queryWords.has(word)) continue;
    if (query.get(word) !== numeral) return true;
  }
  const ROMAN_VALUE = { ii: 2, iii: 3, iv: 4, vi: 6, vii: 7 };
  for (const [word, numeral] of query) {
    if (comparable.get(word) === numeral) continue;
    // "G7 X Digital Camera Mark II": the mark is away from the model word.
    if (!comparable.has(word) && getMarkVariant(comparableTitle) === ROMAN_VALUE[numeral]) continue;
    return true;
  }
  return false;
}

// Refurbishers list one machine in many configurations ("8-32GB RAM
// 128GB-2TB SSD") at retail prices: a $172 ThinkPad T580 was priced from
// $804-$976 listings like these and called "too cheap to be real". A used
// unit sells for far less, so they are not comparables.
export const CONFIGURABLE_SPEC_RANGE =
  // RAM ranges are written without spaces ("8-32GB"); "PS4 - 500GB" is a
  // model and its storage, not a range.
  /\b(?:4|8|12|16|24|32)-(?:16|24|32|40|48|64)\s?gb\b|\b(?:64|120|128|240|250|256|480|500|512)\s?gb(?:-|\s+to\s+)[1-8]\s?tb\b|\bup\s+to\s+\d+\s?gb\s+(?:of\s+)?(?:ram|memory|ddr\d?)\b/i;

// Pricier versions sold under the same name: "G7 X" (a $500 2014 camera)
// is not the 2006 "G7", a "New 3DS XL" is not a "3DS". A comparable that
// is one of these and the listing does not say so is a nicer item.
const PRICIER_CONSOLE_VARIANTS = [
  // Only the 3DS: every 2DS XL is a "New" one, often listed without it.
  { family: /\b3ds\b/i, variant: /\bnew\s+(?:nintendo\s+)?3ds\b/i },
  { family: /\b[23]ds\b/i, variant: /\b[23]ds\s+(?:xl|ll)\b/i },
  { family: /\bgame\s*boy\b|\bgba\b/i, variant: /\b(?:advance\s+sp|gba\s+sp|game\s*boy\s+micro|ags-\d{3}|oxy-\d{3})\b/i },
  { family: /\bswitch\b/i, variant: /(?<!\b(?:not|non|no)[\s-])\boled\b|\bheg-\d{3}\b/i },
  { family: /\b(?:ps[45]|playstation\s*[45])\b/i, variant: /\b(?:ps[45]|playstation\s*[45])\s+pro\b(?!\s+controller)/i },
];

export function isPricierVariant(comparableTitle, listingText, category = "") {
  const comparable = String(comparableTitle || "");
  const listing = String(listingText || "");
  // "G7 X", "G9X", "G1 X": the listing's model word plus a lone X.
  const listingWords = new Set(normalizeGenerationText(listing).split(/[^a-z0-9]+/).filter(Boolean));
  for (const word of normalizeGenerationText(comparable).split(/[^a-z0-9]+/)) {
    const match = word.match(/^([a-z]\d{1,3})x$/);
    if (match && listingWords.has(match[1]) && !listingWords.has(word)) return true;
  }
  if (String(category).toLowerCase() !== "game consoles") return false;
  return PRICIER_CONSOLE_VARIANTS.some(({ family, variant }) =>
    family.test(listing) && variant.test(comparable) && !variant.test(listing));
}

// Brands, keyed by the words that name them.
const BRAND_BY_WORD = {
  canon: "canon", nikon: "nikon", sony: "sony", playstation: "sony",
  fujifilm: "fujifilm", fuji: "fujifilm", olympus: "olympus", panasonic: "panasonic",
  lumix: "panasonic", ricoh: "ricoh", pentax: "ricoh", leica: "leica", kodak: "kodak",
  gopro: "gopro", dji: "dji", lenovo: "lenovo", thinkpad: "lenovo", dell: "dell",
  latitude: "dell", hp: "hp", elitebook: "hp", apple: "apple", macbook: "apple",
  airpods: "apple", ipad: "apple", microsoft: "microsoft", xbox: "microsoft",
  surface: "microsoft", asus: "asus", acer: "acer", samsung: "samsung",
  nintendo: "nintendo", switch: "nintendo", sega: "sega", bose: "bose",
  beats: "apple", sennheiser: "sennheiser", jbl: "jbl", sonos: "sonos",
  garmin: "garmin", razer: "razer", msi: "msi", toshiba: "toshiba",
  epson: "epson", benq: "benq", optoma: "optoma",
};

function brandsIn(text) {
  const brands = new Set();
  for (const word of String(text || "").toLowerCase().split(/[^a-z0-9]+/)) {
    if (BRAND_BY_WORD[word]) brands.add(BRAND_BY_WORD[word]);
  }
  return brands;
}

function modelTokensIn(text) {
  return String(text || "").toLowerCase().split(/\s+/)
    .map((word) => word.replace(/[^a-z0-9]/g, ""))
    .filter((word) =>
      word.length >= 2 && /\d/.test(word) && /[a-z]/.test(word) &&
      !/^\d+(?:gb|tb|mp|mm|x|k|p|hz|in|inch|th|nd|rd|st|w)$/.test(word) &&
      !/^(?:i[3579]|m[1-4]|gen\d+|ddr\d|usb\d?|hdmi\d?)\w*$/.test(word) &&
      // Specs, not models: Win11, GTX1650, RTX3060, RX580, 2-in-1.
      !/^(?:win\d+|gtx\d+|rtx\d+|rx[4-7]\d{2,3}|\d+in\d)$/.test(word) &&
      !isSpecToken(word));
}

// Seller words that say nothing about which item it is.
const TITLE_SELLER_NOISE =
  /\b(?:as[- ]is|for parts(?:\s*(?:\/|or|&)\s*repairs?)?|parts\s*(?:\/|or|&)\s*repairs?|parts only|for repair|please read|read description|read desc|read|untested|not tested|broken|not working|damaged?|mint|nice|great|excellent|rare|look|wow)\b/gi;

// The listing's own title as a comparison query, or null when it has no
// model number to search for.
export function getTitleComparisonQuery(title) {
  const query = String(title || "").replace(/[*!]+/g, " ").replace(TITLE_SELLER_NOISE, " ")
    .replace(/\s+/g, " ").trim();
  return modelTokensIn(query).length ? query : null;
}

// Words that put a model number on some other item: "works with PS5",
// "case for WH-1000XM4", "better than the QC45".
const OTHER_ITEM_BEFORE_MODEL =
  /^(?:for|with|fits?|compatible|like|than|vs|versus|unlike|not|upgraded?|replaced|replacement|instead|from|previous|older|newer|replace|similar|same|compared|got|on|use|used)$/;

// A model number followed by one of these names a part or accessory.
const ACCESSORY_AFTER_MODEL = /^(?:controller|remote|battery|charger|case|cable|adapter|dock|pads?|strap|lens)$/i;

// A comparison query for a listing whose title names no model, built from
// the one model number the seller's description names ("Sony WH-XB910N ANC
// headphones, includes ..."). Null when the title already has a model, the
// description has none, or it names more than one and none stands out.
export function getDescriptionModelQuery(title, description) {
  const listingTitle = String(title || "").replace(/\s+/g, " ").trim();
  if (!listingTitle || modelTokensIn(listingTitle).length) return null;
  // AirPods are matched by generation; their model numbers (A2698) name
  // single buds and cases, so they would only thin the comparables.
  if (getAirPodsVariant(listingTitle) !== null) return null;
  const words = String(description || "").replace(/<[^>]*>/g, " ")
    .slice(0, 1500).split(/\s+/)
    .map((word) => word.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""))
    .filter(Boolean);
  const titleBrands = brandsIn(listingTitle);
  const candidates = new Map();
  words.forEach((word, index) => {
    const token = modelTokensIn(word)[0];
    if (!token || token !== word.toLowerCase().replace(/[^a-z0-9]/g, "")) return;
    const before = words.slice(Math.max(0, index - 2), index)
      .map((w) => w.toLowerCase());
    if (before.some((w) => OTHER_ITEM_BEFORE_MODEL.test(w))) return;
    const brandBefore = index > 0 ? [...brandsIn(words[index - 1])][0] || null : null;
    // A model under another brand is a different item.
    if (brandBefore && titleBrands.size && !titleBrands.has(brandBefore)) return;
    if (ACCESSORY_AFTER_MODEL.test(words[index + 1] || "")) return;
    // "B&O A1" under a Bose title: a brand BagSpec doesn't list.
    const wordBefore = words[index - 1] || "";
    if (wordBefore.includes("&") && !listingTitle.toLowerCase().includes(wordBefore.toLowerCase())) return;
    // Only a model the seller names as one counts: "Sony WH-XB910N" or
    // "Model # WH-XB910N", not "my son got the XM5".
    const labelled = before.some((w) => /^(?:model|#|no)$/.test(w));
    if (!brandBefore && !labelled) return;
    const seen = candidates.get(token);
    // Keep the words that make it a different product: "5D Mark II",
    // "S21 Ultra".
    const variant = [];
    for (let next = index + 1; next < words.length && variant.length < 2; next++) {
      const w = words[next];
      if (MODEL_VARIANT_WORD.test(w) || /^(?:mark|mk)$/i.test(w) ||
          (/^(?:mark|mk)$/i.test(words[next - 1]) && /^(?:i{1,3}|iv|v|vi{1,3}|[1-9])$/i.test(w))) {
        variant.push(w);
      } else break;
    }
    candidates.set(token, {
      raw: seen?.raw || [word.replace(/(\d)s$/i, "$1"), ...variant].join(" "),
      brandWord: seen?.brandWord || (brandBefore ? words[index - 1] : null),
    });
  });
  let picks = [...candidates.values()];
  if (picks.length > 1) picks = picks.filter((pick) => pick.brandWord);
  if (picks.length !== 1) return null;
  const [{ raw, brandWord }] = picks;
  const titleWords = listingTitle.split(" ");
  const brandIndex = titleWords.findIndex((word) => brandsIn(word).size);
  // Brand first, then model: the broader retry keeps "brand model".
  if (brandIndex >= 0) titleWords.splice(brandIndex + 1, 0, raw);
  else titleWords.unshift(...(brandWord ? [brandWord, raw] : [raw]));
  return titleWords.join(" ");
}

// Why the AI's comparison query is about a different item than the
// listing, or null. A $12 Coolpix S3000 was priced from "Canon PowerShot
// G12" listings at $561.
export function getComparisonQueryMismatch(title, query) {
  const titleBrands = brandsIn(title);
  const queryBrands = brandsIn(query);
  if (titleBrands.size && queryBrands.size &&
      ![...queryBrands].some((brand) => titleBrands.has(brand))) {
    return `comparison query names ${[...queryBrands].join("/")}, listing is ${[...titleBrands].join("/")}`;
  }
  const queryModels = modelTokensIn(query);
  const titleModels = modelTokensIn(title);
  if (queryModels.length && titleModels.length &&
      !queryModels.some((token) => titleHasModel(title, token))) {
    return `comparison query model ${queryModels[0]} is not in the listing title`;
  }
  return null;
}

// Pure matching step: decides which eBay results are the same working
// device as the listing and turns their prices into a resale estimate.
// minimumPrice defaults to the category's floor; the below-floor check in
// findWorkingComparables passes a lower one.
export function selectComparables(itemSummaries, {
  originalWords,
  category = "",
  requiredModel = null,
  excludedItemId = null,
  searchQueries = [],
  minimumPrice = null,
  listingTitle = "",
}) {
  const categoryProfile = getCategoryProfile(category);
  const minimumComparablePrice = minimumPrice ?? getMinimumComparablePrice(category);

  const normalize = (value) =>
    String(value || "")
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");

  // Validate against the original configuration, even though the eBay
  // search itself uses fewer words to retrieve enough whole devices.
  const matchingQuery = originalWords.join(" ");

  const queryWords = matchingQuery
    .toLowerCase()
    .split(/\s+/)
    .map(normalize)
    .filter(Boolean);

  // Model numbers such as 15m-eu0013dx, 7510, SCPH-30001, etc.
  const modelTokens = queryWords
    .filter(
      (word) =>
        word.length >= 3 &&
        /\d/.test(word) &&
        !/^20\d{2}$/.test(word) &&
        !/^\d+(?:gb|tb|inch|in)$/.test(word) &&
        !isSpecToken(word) &&
        !/^(?:i[3579]|m[1357]|ryzen\d?|xeon)\d*[a-z0-9]*$/.test(word)
    )
    .sort((a, b) => {
      const aMixed = /[a-z]/.test(a) && /\d/.test(a) ? 1 : 0;
      const bMixed = /[a-z]/.test(b) && /\d/.test(b) ? 1 : 0;

      return bMixed - aMixed || b.length - a.length;
    });

  // Short model names such as "5D", "G7", or "T7" are the model when no
  // longer model number exists; without this, "Canon EOS 5D" matched any
  // two of "canon", "eos", "digital", "camera" and priced every Canon DSLR.
  const shortModelToken = queryWords.find((word) =>
    /^(?:[a-z]\d{1,2}[a-z]?|\d[a-z])$/.test(word) &&
    !/^(?:i[3579]|m[1-4])$/.test(word)
  ) || null;

  // AirPods are matched by generation below ("2nd gen" = "Pro 2"), and
  // their model numbers name single buds and cases, not the set.
  const airpodsListing = category === "Earbuds" &&
    getAirPodsVariant(listingTitle || matchingQuery) !== null;
  const strongestModelToken = airpodsListing ? null : modelTokens[0] || shortModelToken;
  const queryMark = getMarkVariant(matchingQuery);
  const configurationTokens = queryWords.filter(
    (word) =>
      word !== strongestModelToken &&
      ((String(category).toLowerCase() !== 'game consoles' && /^20\d{2}$/.test(word)) ||
        /^\d+(?:gb|tb)$/.test(word) ||
        /^(?:i[3579]|m[1357]|ryzen\d?|xeon)\d*[a-z0-9]*$/.test(word))
  );

  const ignoredWords = new Set([
    "the",
    "and",
    "with",
    "used",
    "working",
    "laptop",
    "computer",
    "console",
    "speaker",
    "projector",
    "printer",
    "label",
    "mini",
    "graphics",
    "card",
  ]);

  const productTokens = queryWords.filter(
    (word) =>
      word.length >= 3 &&
      !ignoredWords.has(word) &&
      !/^(?:parts|repair|broken|notworking|ntscuc)$/.test(word)
  );

  const excludedTitlePattern =
    /\b(for parts|parts only|not working|broken|repair|untested|as[- ]is|no power|does not power|doesn't power|read description|read desc|salvage|defective|damaged|lot of|bulk lot)\b/i;

  const incompletePattern =
    /\b(no ram|no memory|no ssd|no hard drive|no hdd|no battery|no charger|no adapter|missing ram|missing memory|missing ssd|missing hard drive|missing battery|missing charger)\b/i;

  const accessoryPattern =
    /\b(charger|power adapter|ac adapter|battery only|screen only|lcd screen|display assembly|digitizer|keyboard|palmrest|touchpad|trackpad|motherboard|mainboard|logic board|hinge|bezel|base cover|bottom cover|top cover|housing|shell|case|sleeve|skin|cable|heatsink|cooling fan|replacement part|manual|dock|docking station|empty box|box only|webcam|wifi card|wireless card|optical drive|dvd drive|dc jack|power jack|usb board|daughterboard|rubber foot|rubber feet|screw set|screws|keycap|key cap|drive caddy|hdd caddy|ssd caddy|bracket|antenna|speaker set|internal speakers|hard drive hdd|hdd hard drive|memory ram|ram memory|ram ddr|replacement lcd)\b/i;

  const componentForDevicePattern =
    /\b(?:memory|ram|hdd|ssd|hard drive|lcd|screen|display|battery|keyboard|charger|adapter)\b.{0,70}\b(?:for|compatible with)\b/i;

  const categoryPatterns = {
    laptops: /\b(laptop|notebook|2-in-1|ultrabook|chromebook|pc)\b/i,
    "business laptops": new RegExp(`\\b(${LAPTOP_FAMILY_WORDS}|2-in-1|ultrabook)\\b`, "i"),
    "mini pcs":
      /\b(mini\s*pc|mini computer|nuc|optiplex micro|prodesk mini|elitedesk mini|thinkcentre tiny)\b/i,
    "game consoles": /\b(console|system|playstation|xbox|nintendo|switch|game boy|psp|genesis)\b/i,
    projectors: /\b(projector)\b/i,
    speakers: /\b(speaker|soundbar|boombox)\b/i,
    "premium audio":
      /\b(speaker|soundbar|boombox|sonos|soundlink|charge|flip|xtreme)\b/i,
    "label printers":
      /\b(label printer|thermal printer|label maker|labelwriter|zebra|rollo)\b/i,
    "graphics cards": /\b(graphics card|video card|gpu|geforce|radeon)\b/i,
  };

  const requiredCategoryPattern =
    categoryPatterns[String(category).toLowerCase()] ||
    categoryProfile?.requiredTitle || null;

  // Earbud comparables must be the same model and generation as the
  // listing (the listing's own title when there is one).
  const isEarbuds = category === "Earbuds";
  // "AirPods Pro" without a generation is priced as the 1st, the cheapest:
  // only comparables that say 1st generation count, so a newer one sold
  // under a bare name can only be underpriced.
  const listingEarbudVariant = isEarbuds
    ? getEarbudVariant(listingTitle && EARBUDS_TITLE.test(listingTitle) ? listingTitle : matchingQuery)
      .replace(/^(airpods:(?:pro|base))-\?$/, "$1-1")
    : null;

  const comparableItems = itemSummaries
    .filter((item) => {
      const title = String(item.title || "");
      const normalizedTitle = normalize(title);
      // A working flip must not be priced against its own listing.
      if (excludedItemId && item.itemId === excludedItemId) return false;
      if (requiredModel && !normalizedTitle.includes(requiredModel)) return false;
      const condition = String(item.condition || "").toLowerCase();
      const buyingOptions = item.buyingOptions || [];

      // Refurbished, open-box and sealed units ask far more than the used
      // one the owner will resell (an "EliteBook 850 G5" priced at $609+
      // from refurbished listings), so they are not comparables.
      const isWorkingCondition =
        !condition.includes("parts") &&
        !condition.includes("not working") &&
        !/refurbished|renewed|open box|^new\b/.test(condition) &&
        !NICER_THAN_USED_TITLE.test(title);

      const isFixedPrice =
        buyingOptions.includes("FIXED_PRICE") ||
        buyingOptions.includes("BEST_OFFER");

      // "Laptop w/ Charger" or "Camera with Case" is a complete device that
      // lists its extras, not an accessory. Checking the raw title threw out
      // most ordinary listings and left only odd, high-priced ones as comps.
      // A full earbud set lists its charging case: "AirPods Pro 2 MagSafe
      // Charging Case". Case-only and single-bud listings are dropped below.
      const deviceTitle = isEarbuds
        ? stripIncludedExtras(title).replace(/\b(?:(?:magsafe|wireless|lightning|usb-?c)\s+)*charging\s+case\b/gi, " ")
        : stripIncludedExtras(title);
      if (isEarbuds && (getAccessoryRejectReason(title) || getEarbudsRejectReason(title) ||
          getEarbudVariant(title) !== listingEarbudVariant)) {
        return false;
      }
      const hasBadTitle =
        excludedTitlePattern.test(title) ||
        incompletePattern.test(title) ||
        accessoryPattern.test(deviceTitle) ||
        componentForDevicePattern.test(deviceTitle) ||
        (String(category).toLowerCase() === "game consoles" &&
          isControllerOnlyTitle(title));

      if (
        !isWorkingCondition ||
        !isFixedPrice ||
        hasBadTitle
      ) {
        return false;
      }

      // "Mark I", "Mark II" and "Mark III" are different cameras at very
      // different prices. A query without a mark is the original model.
      const titleMark = getMarkVariant(title);
      if (titleMark !== null && titleMark !== (queryMark ?? 1)) return false;
      if (queryMark !== null && queryMark > 1 && titleMark !== queryMark) return false;
      if (isOtherGeneration(title, matchingQuery)) return false;
      if (isPricierVariant(title, `${matchingQuery} ${listingTitle}`, category)) return false;
      if (CONFIGURABLE_SPEC_RANGE.test(title)) return false;
      if (hasExtrasListingLacks(title, listingTitle, category)) return false;

      if (
        requiredCategoryPattern &&
        !requiredCategoryPattern.test(title) &&
        !(
          strongestModelToken &&
          titleHasModel(title, strongestModelToken)
        )
      ) {
        return false;
      }

      // Require the strongest exact model number when available.
      if (
        strongestModelToken &&
        !titleHasModel(title, strongestModelToken)
      ) {
        return false;
      }

      if (configurationTokens.length > 0) {
        const configurationMatches = configurationTokens.filter(
          (token) => normalizedTitle.includes(token)
        );
        const requiredConfigurationMatches = Math.min(
          2,
          configurationTokens.length
        );

        if (
          configurationMatches.length < requiredConfigurationMatches
        ) {
          return false;
        }
      }

      // Apple M1/M2 models can share a chassis and year with Intel models.
      // Keep the chip generation as a required match when specified.
      const appleChip = queryWords.find((word) => /^m[1-4]$/.test(word));
      if (appleChip && !normalizedTitle.includes(appleChip)) return false;

      // If there is no usable model number, require at least
      // two meaningful product-name matches.
      if (!strongestModelToken && productTokens.length) {
        const matchingTokens = productTokens.filter((token) =>
          normalizedTitle.includes(token)
        );

        const requiredMatches = Math.min(
          2,
          productTokens.length
        );

        if (matchingTokens.length < requiredMatches) {
          return false;
        }
      }

      return true;
    })
    .map((item) => {
      const price = Number(item.price?.value || 0);

      const shippingValues = (item.shippingOptions || [])
        .map((option) =>
          Number(option.shippingCost?.value || 0)
        )
        .filter(Number.isFinite);

      const shipping = shippingValues.length
        ? Math.min(...shippingValues)
        : 0;

      return {
        itemId: item.itemId || null,
        title: item.title,
        price: roundMoney(price),
        shipping: roundMoney(shipping),
        total: roundMoney(price + shipping),
        link: item.itemWebUrl || "",
      };
    })
    .filter(
      (item) =>
        Number.isFinite(item.total) &&
        item.total >= minimumComparablePrice
    )
    .sort((a, b) => a.total - b.total);

  // Today's pricing over every comparable. It stays the reference for the
  // scam checks, so picking a cheaper cluster never makes a fake look real.
  const market = summarizeComparablePrices(comparableItems);
  let chosen = market;
  let priceCluster = null;

  // Comparables often split into two groups: used units and refurbished or
  // nicer ones (a ThinkPad T580 at $250 used and $800+ refurbished). The
  // median trim below then throws out the used group when it is the
  // smaller one. Price from the cheaper group when it is big enough, but
  // only when that lowers the estimate or the whole set was too spread
  // out to price (then BUY is blocked, see getPriceClusterBuyBlock).
  // When the listing is the nicer version ("G7 X", "New 3DS XL"), the
  // cheaper group can be the older model: keep today's pricing then.
  const listingText = `${matchingQuery} ${listingTitle}`;
  const cheaper = getCheaperPriceCluster(comparableItems);
  const cheaperIsOlderModel = Boolean(cheaper) && cheaper.items.some((item) =>
    isPricierVariant(listingText, item.title, category));
  if (cheaper && !cheaperIsOlderModel) {
    const clustered = summarizeComparablePrices(cheaper.items);
    const marketUnpriceable = market.prices.length < 3 || market.lowConfidence;
    if (clustered.prices.length >= 3 && !clustered.lowConfidence &&
        (marketUnpriceable || clustered.lowerQuartile < market.lowerQuartile)) {
      chosen = clustered;
      priceCluster = {
        // The group as priced (after its own outlier trim), so the note
        // matches the comparable count in the explanation.
        cheaperCount: clustered.prices.length,
        cheaperHigh: clustered.prices.at(-1),
        pricierCount: comparableItems.length - cheaper.items.length,
        pricierLow: comparableItems[cheaper.items.length].total,
        marketLowerQuartile: market.lowerQuartile || null,
        rescuedLowConfidence: marketUnpriceable,
      };
    }
  }

  const { cleanedItems, prices, lowerQuartile, priceSpread, lowConfidence } = chosen;

  if (prices.length < 3) {
    return {
      count: prices.length,
      prices,
      comparables: cleanedItems.slice(0, 10),
      searchQueriesTried: searchQueries,
      conservativeResale: 0,
      lowConfidence: true,
      priceSpread: 0,
    };
  }

  return {
    // A cheaper group trimmed around its own median can keep a cheap
    // listing the full set dropped; it must not count past the full set
    // toward the 8-comparable BUY gate.
    count: priceCluster && !priceCluster.rescuedLowConfidence
      ? Math.min(prices.length, market.prices.length)
      : prices.length,
    prices,
    comparables: cleanedItems.slice(0, 10),
    searchQueriesTried: searchQueries,
    lowConfidence,
    priceSpread,
    lowerQuartile,
    // The lower quartile over every comparable, before a cluster was picked.
    marketLowerQuartile: market.lowerQuartile || null,
    priceCluster,
    conservativeResale: lowConfidence
      ? 0
      : roundMoney(lowerQuartile * 0.9),
    salesSample: pickSpread(cleanedItems, SOLD_EVIDENCE_LISTINGS_PER_MODEL),
  };
}

// The trimmed prices, quartiles and spread of comparables sorted by total.
function summarizeComparablePrices(sortedItems) {
  // Remove extreme low and high prices after filtering.
  let cleanedItems = sortedItems;
  if (sortedItems.length >= 5) {
    const median = sortedItems[Math.floor(sortedItems.length / 2)].total;
    cleanedItems = sortedItems.filter(
      (item) => item.total >= median * 0.5 && item.total <= median * 1.75
    );
  }
  const prices = cleanedItems.map((item) => item.total);
  if (prices.length < 3) {
    return { cleanedItems, prices, lowerQuartile: 0, priceSpread: 0, lowConfidence: true };
  }
  const lowerQuartile = prices[Math.floor((prices.length - 1) * 0.25)];
  const upperQuartile = prices[Math.floor((prices.length - 1) * 0.75)];
  const priceSpread = lowerQuartile > 0 ? roundMoney(upperQuartile / lowerQuartile) : 99;
  return { cleanedItems, prices, lowerQuartile, priceSpread, lowConfidence: priceSpread > 1.65 };
}

// A jump this large between neighbouring prices splits two groups.
export const PRICE_CLUSTER_GAP = 1.6;
const PRICE_CLUSTER_MIN_ITEMS = 3;
// The cheaper group must be at least this share of all comparables, so
// three stray cheap listings under 100 real ones cannot price an item.
const PRICE_CLUSTER_MIN_SHARE = 0.25;

// The cheapest group of comparables (sorted by total) when there is a
// clear jump above it and it is big enough to price from, or null.
export function getCheaperPriceCluster(sortedItems) {
  const items = sortedItems || [];
  for (let i = 1; i < items.length; i++) {
    if (!(items[i - 1].total > 0)) continue;
    if (items[i].total / items[i - 1].total < PRICE_CLUSTER_GAP) continue;
    // Too small: keep looking, so one stray cheap listing under the used
    // group does not hand the price back to the pricier group.
    if (i < PRICE_CLUSTER_MIN_ITEMS || i < items.length * PRICE_CLUSTER_MIN_SHARE) continue;
    return { items: items.slice(0, i) };
  }
  return null;
}

// Priced from the cheaper of two groups when the whole set was too spread
// out to price: fine for WATCH, but a person checks it before buying.
export function getPriceClusterBuyBlock(comps) {
  const cluster = comps?.priceCluster;
  if (!cluster?.rescuedLowConfidence) return null;
  return `asking prices split into two groups (${describePriceGroups(cluster)}); priced from the cheaper group, so confirm this unit matches those before buying`;
}

// "4 up to $260, 6 from $810".
function describePriceGroups(cluster) {
  return `${cluster.cheaperCount} up to $${Math.round(cluster.cheaperHigh)}, ${cluster.pricierCount} from $${Math.round(cluster.pricierLow)}`;
}

// "Comparables split ..." for the explanation, or "".
export function getPriceClusterNote(comps) {
  const cluster = comps?.priceCluster;
  // A rescued set says this in its BUY block already.
  if (!cluster || cluster.rescuedLowConfidence) return "";
  return ` Comparables split into two price groups (${describePriceGroups(cluster)}); priced from the cheaper group. The pricier ones are often refurbished, higher-spec or a newer version; if this one matches them, it is worth more.`;
}

// The lower quartile scam checks compare a price against: never below the
// one over every comparable, so a cheaper cluster does not hide a fake.
export function getScamReferenceLowerQuartile(comps) {
  const prices = comps?.prices || [];
  if (prices.length < 3) return 0;
  const lowerQuartile = prices[Math.floor((prices.length - 1) * 0.25)];
  return Math.max(lowerQuartile, Number(comps?.marketLowerQuartile) || 0);
}

// Spec numbers such as 20.1MP, 18-55mm, 60Hz, 4K or 1080p are shared by
// many models, so they must never be treated as the model number.
function isSpecToken(word) {
  return /^\d+(?:mp|mm|hz|ghz|mhz|w|mah|fps|k|p|nm|x)$/.test(word);
}

// Returns 1-5 for "Mark I" .. "Mark V" (also "Mk II"), or null.
export function getMarkVariant(text) {
  const match = String(text || "").toLowerCase()
    .match(/\b(?:mark|mk)\.?\s*(iv|v|iii|ii|i|[1-5])\b/);
  if (!match) return null;
  const roman = { i: 1, ii: 2, iii: 3, iv: 4, v: 5 };
  return roman[match[1]] ?? Number(match[1]);
}

// Drops the "with charger and case" tail and common laptop features so
// the accessory check only sees what the item is.
export function stripIncludedExtras(title) {
  return String(title || "")
    .replace(/\s(?:with|w\/|includes?|including|incl\.?|comes with|plus|\+)\s.*$/i, "")
    .replace(/\b(?:backlit|backlight|illuminated)\s+keyboard\b|\bwebcam\b|\btouchpad\b|\btrackpad\b/gi, " ");
}

// A controller or Joy-Con listing is not a console and must not price one.
export function isControllerOnlyTitle(title) {
  const text = String(title || "").toLowerCase();
  // Words that only a console listing uses, e.g. "Switch V2", "HAC-001".
  if (/\b(?:console|system|bundle|oled|lite|v[12]|unit|tablet|ha[cd]-?\d+|\d+\s?(?:gb|tb))\b/.test(text)) return false;
  // "& Violet Edition Joy-Cons" is a name, so only "with", "w/", "+" and
  // "includes" mean the controller comes with something else.
  if (/(?:\bwith|\bw\/|\+|\bincludes?)\s+(?:\S+\s+){0,6}(?:controllers?|gamepads?|joy[- ]?cons?)\b/.test(text)) return false;
  return /\b(?:controllers?|gamepads?|joy[- ]?cons?)\b/.test(text);
}

function getMinimumComparablePrice(category) {
  const categoryProfile = getCategoryProfile(category);
  const minimumComparablePrices = {
    laptops: 35,
    "business laptops": 80,
    "mini pcs": 70,
    "game consoles": 60,
    projectors: 20,
    "premium audio": 55,
    "label printers": 65,
    speakers: 15,
    "graphics cards": 20,
  };

  const minimumComparablePrice =
    categoryProfile?.minimumComparablePrice ||
    minimumComparablePrices[String(category).toLowerCase()] ||
    15;
  return minimumComparablePrice;
}


function pickSpread(items, count) {
  if (items.length <= count) return items.slice();
  return Array.from({ length: count }, (_, index) =>
    items[Math.floor((index * (items.length - 1)) / (count - 1))]);
}

// Multi-quantity fixed-price listings report how many units sold at their
// price, which is real sales evidence available through the Browse API.
// Results are cached per comparison query so each model costs only a few
// item lookups every two weeks.
async function getSoldEvidence(env, category, comps) {
  const query = String(comps.searchQueriesTried?.[0] || "").toLowerCase();
  const sample = (comps.salesSample || []).filter((item) => item.itemId);
  if (!query || !sample.length) return null;
  // "v2": rows saved before the seller rules below (2DS XL at $315 from one
  // refurbisher listing) are not reused.
  const evidenceKey = `v2|${category}|${query}`;

  const cached = await env.DB.prepare(`
    SELECT sold_price, sales_count, listing_count, checked_at
    FROM sold_evidence
    WHERE evidence_key = ?
      AND checked_at >= datetime('now',
        CASE WHEN sold_price IS NULL THEN '-7 days' ELSE '-14 days' END)
  `).bind(evidenceKey).first();
  if (cached) return soldEvidenceReference(query, cached);

  const usage = await env.DB.prepare(`
    SELECT sold_lookups FROM ebay_usage WHERE usage_day = date('now')
  `).first();
  if (Number(usage?.sold_lookups || 0) + sample.length > SOLD_EVIDENCE_DAILY_LOOKUPS) {
    return null;
  }

  await env.DB.prepare(`
    INSERT INTO ebay_usage (usage_day, sold_lookups) VALUES (date('now'), ?)
    ON CONFLICT(usage_day) DO UPDATE SET sold_lookups = sold_lookups + excluded.sold_lookups
  `).bind(sample.length).run();

  const accessToken = await getEbayToken(env);
  const sales = (await Promise.all(sample.map(async (item) => {
    countEbayCall("sold");
    const response = await fetch(
      "https://api.ebay.com/buy/browse/v1/item/" + encodeURIComponent(item.itemId),
      {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "X-EBAY-C-MARKETPLACE-ID": "EBAY_US",
          "X-EBAY-C-ENDUSERCTX": ebayBuyerContext(env),
        },
      }
    );
    if (!response.ok) return null;
    const details = await response.json();
    const sold = Math.max(0, ...(details.estimatedAvailabilities || [])
      .map((availability) => Number(availability.estimatedSoldQuantity) || 0));
    // Refurbished or new units sell above the used one the owner resells.
    if (/refurbished|renewed|open box|^new\b/i.test(String(details.condition || ""))) return null;
    // A listing with many units sold is a reseller's stock, often sold at
    // older prices, so it counts as one sale.
    // A sale with no known seller can't count toward the 3-seller rule.
    const seller = details.seller?.username;
    return sold > 0 && seller
      ? { total: item.total, sold: sold > 3 ? 1 : sold, seller }
      : null;
  }))).filter(Boolean).sort((a, b) => a.total - b.total);

  const { soldPrice, salesCount } = summarizeSoldEvidence(sales);

  await env.DB.prepare(`
    INSERT INTO sold_evidence (evidence_key, category, query, sold_price,
      sales_count, listing_count, checked_at)
    VALUES (?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(evidence_key) DO UPDATE SET
      sold_price = excluded.sold_price, sales_count = excluded.sales_count,
      listing_count = excluded.listing_count, checked_at = excluded.checked_at
  `).bind(evidenceKey, category, query, soldPrice, salesCount, sales.length).run();

  return soldEvidenceReference(query, {
    sold_price: soldPrice, sales_count: salesCount, listing_count: sales.length,
    checked_at: new Date().toISOString().slice(0, 10),
  });
}

// sales: [{ total, sold, seller }] for comparables with units sold. Returns
// the sold price (null when the evidence is too thin) and the sale count.
export function summarizeSoldEvidence(sales) {
  const sorted = [...sales].sort((a, b) => a.total - b.total);
  const salesCount = sorted.reduce((sum, sale) => sum + sale.sold, 0);
  const sellers = new Set(sorted.map((sale) => sale.seller)).size;
  let soldPrice = null;
  if (salesCount >= SOLD_EVIDENCE_MIN_SALES && sellers >= SOLD_EVIDENCE_MIN_SELLERS) {
    // Sales-weighted lower quartile of the prices units actually sold at.
    let cumulative = 0;
    const lowerQuartile = sorted.find((sale) =>
      (cumulative += sale.sold) >= salesCount * 0.25).total;
    soldPrice = roundMoney(lowerQuartile * SOLD_EVIDENCE_RATE);
  }
  return { soldPrice, salesCount, sellers };
}

export function getReferenceRejectReason(reference, comps) {
  const prices = comps?.prices || [];
  if (!reference || prices.length < 3) return null;
  const lowerQuartile = prices[Math.floor((prices.length - 1) * 0.25)];
  if (lowerQuartile > 0 && Number(reference.resale) > lowerQuartile) {
    return `sold price $${Number(reference.resale).toFixed(2)} is above what working ones ask ($${lowerQuartile.toFixed(2)}+), so it was ignored`;
  }
  return null;
}

function soldEvidenceReference(query, row) {
  if (row.sold_price === null || row.sold_price === undefined) return null;
  return {
    model: query,
    resale: Number(row.sold_price),
    sales: Number(row.sales_count),
    listings: Number(row.listing_count),
    checked: String(row.checked_at).slice(0, 10),
    source: "eBay sold quantities on comparable listings",
  };
}

// Words right after a model number that make it a different, differently
// priced product: TI-84 Plus CE vs TI-84 Plus, 3DS XL vs 3DS, Switch Lite.
const MODEL_VARIANT_WORD = /^(?:plus|\+|ce|se|xl|ll|lite|pro|max|mini|ultra)$/i;

// Seller titles carry words that no other listing repeats, and eBay treats
// parentheses as an OR group: "📷Fujifilm FinePix XP70", "Nintendo DS Lite
// Noble Pink Japan", "Nintendo DS Lite Handheld System (USG-JPN-1)". Removes
// emoji and symbols, colors, regions, filler, and bracketed seller codes,
// while keeping a model number inside brackets ("(WH-1000XM4)").
const COMPARABLE_NOISE_WORD = new RegExp("^(?:" + [
  // Colors and finishes
  "black|white|silver|gold|gray|grey|pink|red|blue|green|purple|yellow|orange|rose|navy|teal|charcoal|graphite|midnight|noble|matte|glossy",
  // Regions
  "japan|japanese|jpn|jp|usa|us|uk|eu|euro|european|import|imported|region|pal|ntsc(?:[-/]?[a-z/]*)?",
  // Filler
  // ("series", "edition", "system" and "original" stay: Xbox Series X,
  // PS5 Digital Edition, Nintendo Entertainment System, Original Xbox.)
  "with|w|and|tested|works|working|work|great|good|excellent|nice|clean|condition|handheld|version|bundle|only|wired|wireless|usb|free|shipping|fast|oem|genuine|authentic",
].join("|") + ")$", "i");
// A bracketed seller code or note to drop whole: a region, a long digit run
// (stock numbers like EPJ033664; model codes such as SCPH-30001 are
// shorter), or a condition note.
const BRACKETED_NOISE = /(?:jpn|japan|usa|\bus\b|\buk\b|\beu\b|\d{6,}|tested|works|read|see|please|\bnew\b|\bused\b)/i;

export function cleanComparableWords(text) {
  const withoutNoisyBrackets = String(text || "")
    .replace(/[([{]([^)\]}]*)[)\]}]/g, (match, inner) =>
      BRACKETED_NOISE.test(inner) ? " " : ` ${inner} `);
  const cleaned = withoutNoisyBrackets
    // Keep letters, digits and the joiners model names use (TI-84, 3DS+, 1.4).
    .replace(/[^\p{L}\p{N}\s\-+.']/gu, " ")
    .split(/\s+/)
    .map((word) => word.replace(/^[-.']+|[-.']+$/g, ""))
    .filter((word) => word && !COMPARABLE_NOISE_WORD.test(word));
  return cleaned.length ? cleaned : String(text || "").trim().split(/\s+/).filter(Boolean);
}

// Words that describe the kind of product, not which product it is.
const GENERIC_PRODUCT_WORD =
  /^(?:headset|headphones?|earbuds|speaker|camera|digital|console|laptop|calculator|graphing|projector|portable|bluetooth|waterproof)$/i;

// The broader second try: the brand and the model with its variant words
// ("Nintendo 3DS XL", "Fujifilm S2980"). Without a model number, only the
// generic words are dropped ("Razer Barracuda X Headset" -> "Razer
// Barracuda X"); cutting to the first words would turn "Xbox Series X"
// into "Xbox Series" and price it from the cheaper Series S.
export function buildBroaderComparableQuery(words, category) {
  const query = buildComparableSearchQuery(words, category);
  const queryWords = query.split(/\s+/).filter(Boolean);
  const modelIndex = queryWords.findIndex((word, index) =>
    index >= 1 && /[a-z]/i.test(word) && /\d/.test(word) &&
    !/^(?:i[3579]|m[1357]|ryzen\d?|xeon)\d*/i.test(word) && !/^\d+(?:gb|tb)/i.test(word));
  const broader = modelIndex >= 1
    ? [queryWords[0], ...queryWords.slice(modelIndex)].join(" ")
    : queryWords.filter((word) => !GENERIC_PRODUCT_WORD.test(word)).join(" ");
  return broader && broader !== query ? broader : null;
}

export function buildComparableSearchQuery(words, category) {
  const clean = words.filter((word) =>
    !/^(?:parts?|repair|broken|working|used|notebook|black|white|silver|gold|ntsc[-/]?[a-z/]*|\d+(?:-inch|inch|in))$/i.test(word)
  );
  const isGameConsole = String(category).toLowerCase() === 'game consoles';
  const modelIndex = clean.findIndex((word, index) =>
    index >= 1 &&
    ((/[a-z]/i.test(word) && /\d/.test(word) &&
      !/^(?:i[3579]|m[1357]|ryzen\d?|xeon)\d*/i.test(word) &&
      !/^\d+(?:gb|tb)/i.test(word)) ||
      (!isGameConsole && index >= 2 && /^\d{4,5}$/.test(word) &&
        !/^20\d{2}$/.test(word)))
  );
  let modelEnd = modelIndex + 1;
  while (modelIndex >= 0 && modelEnd < clean.length && modelEnd - modelIndex <= 2 &&
    MODEL_VARIANT_WORD.test(clean[modelEnd])) {
    modelEnd += 1;
  }
  const width = modelIndex >= 0
    ? Math.min(modelEnd, 7)
    : isGameConsole ? 4 : 5;
  return clean.slice(0, width).join(' ') || words.slice(0, 4).join(' ');
}

function getOutboundShippingEstimate(category) {
  const profile = getCategoryProfile(category);

  if (profile) {
    return profile.outboundShipping;
  }

  const estimates = {
    Laptops: 18,
    "Game Consoles": 20,
    Projectors: 24,
    Speakers: 22,
    "Graphics Cards": 10,
  };

  return estimates[category] || 20;
}

function roundMoney(value) {
  return Math.round((Number(value) || 0) * 100) / 100;
}

function clamp(value, minimum, maximum) {
  return Math.min(Math.max(value, minimum), maximum);
}
