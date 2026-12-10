import { test } from "node:test";
import assert from "node:assert/strict";
import worker, { isTrustedWrite, timingSafeEqualText } from "../src/index.js";

const env = { BAGSPEC_ADMIN_KEY: "secret" };
const login = { Authorization: "Basic " + btoa("bagspec:secret") };
const json = { "Content-Type": "application/json" };
const call = (path, init = {}) => worker.fetch(new Request("https://bagspec.com" + path, init), env);

test("admin actions no longer run from a link", async () => {
  for (const path of ["/cycle", "/scan", "/setup-v2", "/enrich", "/analyze", "/test-discord", "/recheck-deals", "/prefilter"]) {
    const response = await call(path, { headers: login });
    assert.equal(response.status, 405, path);
    assert.equal(response.headers.get("Allow"), "POST");
  }
});

test("a cross-site form can't trigger an admin action or an API write", async () => {
  // HTML forms can only send these content types without a CORS preflight.
  for (const type of ["application/x-www-form-urlencoded", "multipart/form-data; boundary=x", "text/plain"]) {
    assert.equal((await call("/cycle", { method: "POST", headers: { ...login, "Content-Type": type } })).status, 403, type);
    assert.equal((await call("/api/devices", { method: "POST", headers: { ...login, "Content-Type": type }, body: "{}" })).status, 403, type);
    assert.equal((await call("/api/inventory/1/delete", { method: "POST", headers: { ...login, "Content-Type": type } })).status, 403, type);
    assert.equal((await call("/api/ebay/disconnect", { method: "POST", headers: { ...login, "Content-Type": type } })).status, 403, type);
  }
  const crossSite = { ...login, ...json, "Sec-Fetch-Site": "cross-site" };
  assert.equal((await call("/recheck-deals", { method: "POST", headers: crossSite })).status, 403);
  assert.equal((await call("/api/devices/abc", { method: "DELETE", headers: crossSite })).status, 403);
});

test("signed-out JSON requests still need the login", async () => {
  assert.equal((await call("/cycle", { method: "POST", headers: json })).status, 401);
  assert.equal((await call("/api/devices", { method: "POST", headers: json, body: "{}" })).status, 401);
});

test("eBay's account-deletion notifications are still acknowledged", async () => {
  assert.equal((await call("/ebay-notifications", { method: "POST", body: "{}" })).status, 204);
});

test("trusted writes: JSON from BagSpec itself or the iPhone app", () => {
  const request = (headers) => new Request("https://bagspec.com/x", { method: "POST", headers });
  assert.equal(isTrustedWrite(request({ ...json, "Sec-Fetch-Site": "same-origin" })), true, "dashboard");
  assert.equal(isTrustedWrite(request(json)), true, "iPhone app sends no fetch metadata");
  assert.equal(isTrustedWrite(request({ ...json, "Sec-Fetch-Site": "none" })), true, "typed by the owner");
  assert.equal(isTrustedWrite(request({ ...json, "Sec-Fetch-Site": "same-site" })), false);
  assert.equal(isTrustedWrite(request({ "Content-Type": "text/plain" })), false);
  assert.equal(isTrustedWrite(request({})), false);
});

test("password comparison", () => {
  assert.equal(timingSafeEqualText("secret", "secret"), true);
  assert.equal(timingSafeEqualText("secret", "secreT"), false);
  assert.equal(timingSafeEqualText("secret", "secret!"), false);
  assert.equal(timingSafeEqualText("", "secret"), false);
});

test("another site can't restart the eBay connection", async () => {
  const cross = await call("/ebay/connect", { headers: { ...login, "Sec-Fetch-Site": "cross-site" } });
  assert.equal(cross.status, 403);
  const signedOut = await call("/ebay/connect", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.equal(signedOut.status, 401, "the dashboard link still reaches the login check");
});
