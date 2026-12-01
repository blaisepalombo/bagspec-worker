import { test } from "node:test";
import assert from "node:assert/strict";
import {
  getCategoryRejectReason,
  getUnverifiedConsoleReason,
  isHeadphoneAccessoryTitle,
} from "../src/index.js";

// Real listings the filter audit (Dec 1, 2026) found thrown away.

test("complete headphones that need ear pads or come with a case are kept", () => {
  for (const title of [
    "Bose Noise Cancelling Headphones 700 Black Needs Earpads - Tested",
    "Beats Studio 3 Wireless Needs ear pads",
    "Bose QC35 II Wireless Noise Cancelling w/ Carrying Case",
  ]) {
    assert.equal(isHeadphoneAccessoryTitle(title), false, title);
    assert.equal(getCategoryRejectReason(title.replace(/^Beats Studio 3/, "Beats Studio 3 headphones"), "Headphones"), null, title);
  }
});

test("headphone parts and accessories are still rejected", () => {
  for (const title of [
    "Replacement Ear Pads for Sony WH-1000XM4",
    "Bose QuietComfort 45 carrying case only",
    "Headphones ear cushions only black",
  ]) {
    assert.equal(isHeadphoneAccessoryTitle(title), true, title);
  }
});

test("consumer and gaming laptop families count as laptops", () => {
  for (const title of [
    "Acer Aspire 5 A515-54 i5-10210U Boots To Bios No SSD",
    "HP PAVILION GAMING 15 i5-9300H GTX 1650 NO HDD/RAM",
    "Dell Inspiron 15 5000 i7 For Parts",
    "Lenovo Legion 5 Ryzen 7 RTX 3060 no power",
  ]) {
    assert.equal(getCategoryRejectReason(title, "Business Laptops"), null, title);
  }
  assert.match(getCategoryRejectReason("Logitech wireless keyboard and mouse", "Business Laptops"), /does not look like/);
});

const consoleCheck = (title, description = "") => getUnverifiedConsoleReason(
  { category: "Game Consoles", title, condition: "For parts or not working" },
  { fullDescription: description },
);

test("a console that powers on but will not read discs is a disc-drive repair", () => {
  assert.equal(consoleCheck("Nintendo GameCube DOL-001 Console Powers On - Does Not Read"), null);
  assert.equal(consoleCheck("Sony PS2 Slim SCPH-90001 TESTED - Powers on won't read ps2 or ps1 disc"), null);
});

test("consoles without proof of power, or with worse faults, are still rejected", () => {
  assert.match(consoleCheck("Sony PS2 Fat for parts"), /no clear seller proof of booting/);
  assert.match(consoleCheck("Xbox 360 for parts", "Powers on but does not power on reliably, won't turn on most days"), /no clear seller proof/);
  assert.match(consoleCheck("PS3 Slim for parts powers on then YLOD", "Powers on, yellow light of death"), /fault beyond a missing drive/);
});

// Cases the correctness review found on the first draft.
test("headphone parts named 'for ... headphones' are still accessories", () => {
  for (const title of [
    "Carrying Case for Sony WH-1000XM4 Headphones",
    "Replacement Ear Pads for Bose QC35 headphones",
    "Earpads Cushions for Bose QuietComfort 35 II Headphones",
    "Hard Carrying Case for Bose Headphones",
  ]) {
    assert.equal(isHeadphoneAccessoryTitle(title), true, title);
  }
});

test("the disc-drive exception needs real power and a picture", () => {
  for (const description of [
    "Powers on? No. Won't read discs.",
    "powers on but no video, won't read discs",
    "Turns on then no picture. not loading games",
    "power light turns on, no video, disc not read",
    "powers on. no reading. also hdmi port broken",
    "Powers on - no. Does not read",
  ]) {
    assert.match(consoleCheck("Sony PS2 for parts", description), /no clear seller proof/, description);
  }
});

test("desktops, printers and handhelds are not laptops", () => {
  for (const title of ["HP Envy 6055 All-in-One Printer", "Dell Precision 3630 Tower", "HP Omen 25L Desktop",
    "Acer Aspire TC desktop", "Asus ROG Ally Z1", "Lenovo Legion Go handheld"]) {
    assert.ok(getCategoryRejectReason(title, "Business Laptops"), title);
  }
  assert.equal(getCategoryRejectReason("Samsung Galaxy Book2 Pro 360 i7 for parts", "Business Laptops"), null);
});

// Cases the deal-impact review found.
test("old consumer laptops and bare laptop parts are rejected", () => {
  for (const title of [
    "HP Pavilion ZD7260US Intel Pentium 4 No RAM",
    "HP Pavilion AMD Turion X2 No RAM No HDD",
    "Dell Inspiron 15 5000 Intel Core i5 4th Gen. No HDD",
    "Lenovo Legion 5 Bottom Case Cover",
    "ASUS ROG Strix G15 Motherboard i7-10750H",
  ]) {
    assert.ok(getCategoryRejectReason(title, "Business Laptops"), title);
  }
  for (const title of [
    "Lenovo ThinkPad X1 Carbon 6th Gen i7-8650U No SSD",
    "Dell XPS 13 9360 i5-7200U no HD",
    "HP Pavilion x360 14 i5-8250U needs battery",
    "Acer Aspire 5 laptop cracked screen and bottom case",
  ]) {
    assert.equal(getCategoryRejectReason(title, "Business Laptops"), null, title);
  }
});

test("blue light, red ring and rest mode consoles are hard faults", () => {
  assert.match(consoleCheck("PS4 Pro For Parts Powers On Blue Light Of Death Not Loading"), /fault beyond/);
  assert.match(consoleCheck("PS5 Disc for parts Powers on Does Not Read Discs Rest Mode Error"), /fault beyond/);
  assert.match(consoleCheck("Xbox 360 for parts powers on red ring"), /fault beyond/);
});
