/**
 * BagSpec Gmail intake (Google Apps Script).
 *
 * Runs in your own Google account. Every 10 minutes it finds new
 * "[BagSpec FB]" emails from Muse (they show up as Sent mail, because Muse
 * sends them from your address) and sends them to BagSpec, which analyzes
 * each listing like an eBay deal and alerts you on BUY or WATCH.
 * In Gmail, sent emails get the label "BagSpec done"; emails BagSpec could
 * not read get "BagSpec couldn't read" (usually Muse changed its format).
 *
 * Before you start: BagSpec must already be deployed with the intake, and
 * Muse must be emailing you with the subject "[BagSpec FB] $<price> - <title>"
 * and the labelled lines (Title:, Price:, Link:, Photo: ...).
 *
 * Setup (one time, about 5 minutes):
 *   1. Go to script.google.com > New project. Delete what's in Code.gs and
 *      paste this whole file. Click Save.
 *   2. Click the gear (Project Settings) > scroll to Script Properties >
 *      Add script property. Property: BAGSPEC_INTAKE_KEY. Value: the intake
 *      key (the same text saved in Cloudflare as INTAKE_KEY). Save.
 *   3. Back in the editor (the <> icon), pick "setup" in the dropdown next to
 *      Run, then click Run. Approve Gmail access. Google warns "Google hasn't
 *      verified this app" because it is your own script: click Advanced >
 *      Go to (project name) > Allow.
 *   4. The log at the bottom should say "BagSpec intake is on". If it shows an
 *      error instead, the message says what to fix.
 * To turn it off, pick "stop" in the dropdown and click Run.
 */

const BAGSPEC_URL = "https://bagspec.com/api/intake/email";
const SUBJECT_TAG = "[BagSpec FB]";
const DONE_LABEL = "BagSpec done";
const UNREADABLE_LABEL = "BagSpec couldn't read";
const SEARCH = 'subject:"' + SUBJECT_TAG + '" from:me newer_than:3d';
// Each email is remembered by its message id (not by Gmail thread, since
// Gmail can group emails with similar subjects into one thread).
const SENT_IDS = "sentMessageIds";
const KEEP_DAYS = 5;

function setup() {
  // An empty batch with the right key is answered "400 Send 1-25 messages".
  const check = post_([]);
  if (check.code !== 400) {
    throw new Error(
      check.code === 401 ? "BagSpec says the key is wrong. Check BAGSPEC_INTAKE_KEY."
        : check.code === 503 ? "BagSpec has no INTAKE_KEY set yet."
          : "BagSpec isn't ready (answered " + check.code + "). Is the intake deployed?"
    );
  }
  stop();
  ScriptApp.newTrigger("sendNewListings").timeBased().everyMinutes(10).create();
  sendNewListings();
  Logger.log("BagSpec intake is on. It checks Gmail every 10 minutes.");
}

function stop() {
  ScriptApp.getProjectTriggers()
    .filter(function (t) { return t.getHandlerFunction() === "sendNewListings"; })
    .forEach(function (t) { ScriptApp.deleteTrigger(t); });
}

function sendNewListings() {
  const props = PropertiesService.getScriptProperties();
  const sent = JSON.parse(props.getProperty(SENT_IDS) || "{}");
  const now = Date.now();
  Object.keys(sent).forEach(function (id) {
    if (now - sent[id] > KEEP_DAYS * 86400000) delete sent[id];
  });

  const byId = {};
  const messages = [];
  GmailApp.search(SEARCH, 0, 50).forEach(function (thread) {
    thread.getMessages().forEach(function (message) {
      const id = message.getId();
      if (sent[id] || message.getSubject().indexOf(SUBJECT_TAG) === -1) return;
      byId[id] = message;
      messages.push({ id: id, subject: message.getSubject(), body: message.getPlainBody().slice(0, 20000) });
    });
  });
  if (!messages.length) return;

  const done = GmailApp.getUserLabelByName(DONE_LABEL) || GmailApp.createLabel(DONE_LABEL);
  const unreadable = GmailApp.getUserLabelByName(UNREADABLE_LABEL) || GmailApp.createLabel(UNREADABLE_LABEL);
  for (let start = 0; start < messages.length; start += 25) {
    const result = post_(messages.slice(start, start + 25));
    if (result.code !== 200) {
      // Not marked as sent, so the next run tries again (a repeat is
      // harmless: BagSpec ignores listings it already has).
      props.setProperty(SENT_IDS, JSON.stringify(sent));
      throw new Error("BagSpec answered " + result.code + ": " + result.text.slice(0, 300));
    }
    JSON.parse(result.text).results.forEach(function (r) {
      const message = byId[r.id];
      if (!message) return;
      sent[r.id] = now;
      message.getThread().addLabel(r.status === "skipped" ? unreadable : done);
      if (r.status === "skipped") Logger.log("Couldn't read \"" + message.getSubject() + "\": " + r.reason);
    });
    Logger.log(result.text.slice(0, 2000));
  }
  props.setProperty(SENT_IDS, JSON.stringify(sent));
}

function post_(messages) {
  const key = PropertiesService.getScriptProperties().getProperty("BAGSPEC_INTAKE_KEY");
  if (!key) throw new Error("Add BAGSPEC_INTAKE_KEY in Project Settings > Script Properties");
  const response = UrlFetchApp.fetch(BAGSPEC_URL, {
    method: "post",
    contentType: "application/json",
    headers: { "X-Intake-Key": key },
    payload: JSON.stringify({ messages: messages }),
    muteHttpExceptions: true,
  });
  return { code: response.getResponseCode(), text: response.getContentText() };
}
