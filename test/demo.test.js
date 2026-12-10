import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker, { DEMO_DEAL_LIMIT } from "../src/index.js";
import { renderDashboard } from "../src/dashboard.js";

// Minimal D1 stand-in backed by node:sqlite.
function fakeD1(db) {
  const statement = (sql, params = []) => ({
    bind: (...values) => statement(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...params) }),
    first: async () => db.prepare(sql).get(...params) ?? null,
    run: async () => {
      const info = db.prepare(sql).run(...params);
      return { meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) } };
    },
  });
  return { prepare: (sql) => statement(sql), batch: async (s) => Promise.all(s.map((x) => x.run())) };
}

function seededEnv() {
  const db = new DatabaseSync(":memory:");
  for (const file of ["0001_initial.sql", "0002_scanner_v2.sql"]) {
    db.exec(readFileSync(new URL("../migrations/" + file, import.meta.url), "utf8"));
  }
  // Columns the Worker adds at runtime (ensureRuntimeTables runs once per module).
  for (const column of ["item_creation_date TEXT", "seller TEXT", "deal_type TEXT NOT NULL DEFAULT 'repair'", "offer_needed INTEGER NOT NULL DEFAULT 0"]) {
    try { db.exec("ALTER TABLE listings ADD COLUMN " + column); } catch { /* already there */ }
  }
  db.exec(`CREATE TABLE IF NOT EXISTS cycle_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, started_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    completed_at TEXT, status TEXT NOT NULL, summary TEXT, error TEXT)`);
  db.exec("INSERT INTO cycle_runs (status, completed_at, summary) VALUES ('completed', CURRENT_TIMESTAMP, 'private summary')");
  const insert = db.prepare(`INSERT INTO listings (ebay_item_id, title, item_url, recommendation, first_seen_at)
    VALUES (?, ?, 'https://www.ebay.com/itm/123', ?, datetime('now', ?))`);
  insert.run("old-watch", "Old WATCH deal", "WATCH", "-3 days");
  insert.run("old-buy", "Old BUY deal", "BUY", "-2 days");
  insert.run("fresh-buy", "Fresh BUY deal", "BUY", "-2 hours");
  insert.run("old-pass", "Old PASS listing", "PASS", "-5 days");
  return { DB: fakeD1(db), BAGSPEC_ADMIN_KEY: "admin-key" };
}

const get = (env, path) => worker.fetch(new Request("https://bagspec.com" + path), env);

test("the demo shows only BUY and WATCH deals at least a day old, signed out", async () => {
  delete globalThis.caches;
  const response = await get(seededEnv(), "/demo/deals");
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.demo, true);
  assert.deepEqual(body.deals.map((d) => d.title).sort(), ["Old BUY deal", "Old WATCH deal"]);
  assert.equal(body.lastCycle.status, "completed");
});

test("the demo never sends eBay links, item ids, the flip tracker or cycle notes", async () => {
  delete globalThis.caches;
  const response = await get(seededEnv(), "/demo/deals");
  assert.equal(response.status, 200);
  const text = await response.text();
  assert.match(text, /Old BUY deal/);
  assert.doesNotMatch(text, /ebay\.com\/itm/);
  assert.doesNotMatch(text, /item_url|ebay_item_id|inventory_id/);
  assert.doesNotMatch(text, /private summary/);
});

test("the demo is capped and reused from the cache", async () => {
  const store = new Map();
  let reads = 0;
  globalThis.caches = {
    default: {
      put: async (req, res) => { store.set(req.url, await res.text()); },
      match: async (req) => (store.has(req.url) ? new Response(store.get(req.url)) : undefined),
    },
  };
  const env = seededEnv();
  const prepare = env.DB.prepare;
  env.DB.prepare = (sql) => { reads += 1; return prepare(sql); };
  assert.equal((await get(env, "/demo/deals")).status, 200);
  const afterFirst = reads;
  await get(env, "/demo/deals");
  assert.equal(reads, afterFirst, "second visitor is served from the cache");
  assert.ok(DEMO_DEAL_LIMIT <= 50);
  delete globalThis.caches;
});

test("private routes still need the owner login", async () => {
  const env = seededEnv();
  for (const path of ["/deals", "/listings", "/diagnostics", "/api/inventory"]) {
    assert.equal((await get(env, path)).status, 401, path);
  }
});

test("the dashboard has a demo mode that hides private tabs and eBay links", () => {
  const html = renderDashboard(150);
  assert.match(html, /id="demo-note"/);
  assert.match(html, /main\.demo #tab-flips/);
  assert.match(html, /\/demo\/deals/);
  assert.match(html, /Listing link hidden in the demo/);
  const script = html.slice(html.indexOf("<script>") + 8, html.lastIndexOf("</script>"));
  assert.doesNotThrow(() => new Function(script), "dashboard script parses");
});
