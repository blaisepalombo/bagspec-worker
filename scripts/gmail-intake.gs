/**
 * BagSpec Gmail intake (Google Apps Script).
 *
 * Runs in the owner's own Google account. Every 10 minutes it finds new
 * "[BagSpec FB]" emails from Muse (they show up as Sent mail, because Muse
 * sends them from the owner's address), posts them to BagSpec, and labels
 * them "BagSpec done" so each one is sent once.
 *
 * Setup (one time):
 *   1. script.google.com > New project. Paste this file in place of Code.gs.
 *   2. Project Settings (gear) > Script Properties > add:
 *        BAGSPEC_INTAKE_KEY = the intake key (same value as the Worker's
 *                             INTAKE_KEY secret)
 *   3. Select the function "setup" in the toolbar and click Run. Approve
 *      the Gmail permission (Google shows "unverified app" because this is
 *      your own script: Advanced > Go to project).
 *   setup() checks the key with BagSpec, then turns on the 10-minute timer.
 *   To stop it, run "stop".
 */

const BAGSPEC_URL = "https://bagspec.com/api/intake/email";
const DONE_LABEL = "BagSpec done";
// Only the owner's own Muse emails, from the last 3 days, not yet sent.
const SEARCH = 'subject:"[BagSpec FB]" from:me newer_than:3d -label:"' + DONE_LABEL + '"';
const BATCH = 20;

function setup() {
  const check = post_([]);
  if (check.code === 401 || check.code === 503) {
    throw new Error("BagSpec refused the key: " + check.text);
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
  const label = GmailApp.getUserLabelByName(DONE_LABEL) || GmailApp.createLabel(DONE_LABEL);
  const threads = GmailApp.search(SEARCH, 0, BATCH);
  if (!threads.length) return;

  const messages = [];
  threads.forEach(function (thread) {
    thread.getMessages().forEach(function (message) {
      if (message.getSubject().indexOf("[BagSpec FB]") === -1) return;
      messages.push({
        id: message.getId(),
        subject: message.getSubject(),
        body: message.getPlainBody().slice(0, 20000),
      });
    });
  });
  if (!messages.length) return;

  for (let start = 0; start < messages.length; start += 25) {
    const result = post_(messages.slice(start, start + 25));
    if (result.code !== 200) {
      // Leave them unlabelled so the next run tries again (a repeat is
      // harmless: BagSpec ignores listings it already has).
      throw new Error("BagSpec answered " + result.code + ": " + result.text.slice(0, 300));
    }
    Logger.log(result.text.slice(0, 2000));
  }
  threads.forEach(function (thread) { thread.addLabel(label); });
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
