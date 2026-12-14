// SPDX-FileCopyrightText: 2026 Groundvolume contributors
// SPDX-License-Identifier: Apache-2.0
//
// Groundvolume for Google Sheets. Pulls your own search data, quick wins and suggestions into a sheet using a read-only
// data key. Nothing is written back to Groundvolume or to your sites, and nothing costs money.
//
// Setup: Extensions > Apps Script, paste this file, save, reload the sheet, then Groundvolume > Set up.
// The key is kept in this script's private properties, not in a cell.


function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu("Groundvolume")
    .addItem("Set up (server and key)", "gvSetup")
    .addSeparator()
    .addItem("Pull quick wins", "gvPullQuickWins")
    .addItem("Pull suggestions", "gvPullSuggestions")
    .addItem("Pull top queries", "gvPullQueries")
    .addToUi();
}

function gvSetup() {
  var ui = SpreadsheetApp.getUi();
  var props = PropertiesService.getUserProperties();
  var server = ui.prompt("Groundvolume server", "Address of YOUR OWN Groundvolume server, for example https://groundvolume.example.com", ui.ButtonSet.OK_CANCEL);
  if (server.getSelectedButton() !== ui.Button.OK) return;
  var key = ui.prompt("Data key", "Paste a data key (gvk_...). Create one in the dashboard under AI connect. It is stored privately for you.", ui.ButtonSet.OK_CANCEL);
  if (key.getSelectedButton() !== ui.Button.OK) return;
  var address = server.getResponseText().trim().replace(/\/+$/, "");
  if (!/^https:\/\//.test(address)) {
    ui.alert("Enter the https:// address of your own Groundvolume server.");
    return;
  }
  props.setProperty("GV_SERVER", address);
  props.setProperty("GV_KEY", key.getResponseText().trim());
  var sites = gvJson_("/v1/sites").sites;
  if (!sites.length) {
    ui.alert("Connected, but this key can see no sites yet.");
    return;
  }
  props.setProperty("GV_SITE", String(sites[0].id));
  ui.alert("Connected. Using site " + sites[0].site + " (id " + sites[0].id + "). To use another, run Pull and enter its id when asked.");
}

function gvSiteId_() {
  var ui = SpreadsheetApp.getUi();
  var saved = PropertiesService.getUserProperties().getProperty("GV_SITE") || "";
  var r = ui.prompt("Which site?", "Site id (from /v1/sites). Blank uses " + (saved || "the first site") + ".", ui.ButtonSet.OK_CANCEL);
  if (r.getSelectedButton() !== ui.Button.OK) return null;
  var id = r.getResponseText().trim() || saved;
  if (!/^\d+$/.test(id)) throw new Error("Run Groundvolume > Set up first, or enter a numeric site id.");
  return id;
}

function gvFetch_(path) {
  var props = PropertiesService.getUserProperties();
  var server = props.getProperty("GV_SERVER");
  var key = props.getProperty("GV_KEY");
  if (!server || !key) throw new Error("Run Groundvolume > Set up first.");
  var res = UrlFetchApp.fetch(server + path, { headers: { Authorization: "Bearer " + key }, muteHttpExceptions: true });
  var code = res.getResponseCode();
  if (code === 429) throw new Error("Rate limited. Wait a minute and try again.");
  if (code >= 400) {
    var msg = "HTTP " + code;
    try { msg = JSON.parse(res.getContentText()).message || msg; } catch (e) { /* not JSON */ }
    throw new Error(msg);
  }
  return res.getContentText();
}

function gvJson_(path) {
  return JSON.parse(gvFetch_(path));
}

// Writes a CSV the server produced into a sheet of the given name, replacing what was there. Formula-like cells arrive
// already prefixed by the server, so they stay text.
function gvWriteCsv_(sheetName, path) {
  var rows = Utilities.parseCsv(gvFetch_(path));
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sheet = ss.getSheetByName(sheetName) || ss.insertSheet(sheetName);
  sheet.clear();
  if (rows.length) {
    sheet.getRange(1, 1, rows.length, rows[0].length).setNumberFormat("@").setValues(rows);
    sheet.getRange(1, 1, 1, rows[0].length).setFontWeight("bold");
    sheet.setFrozenRows(1);
  }
  SpreadsheetApp.getActiveSpreadsheet().toast((rows.length - 1) + " rows pulled", "Groundvolume");
}

function gvPullQuickWins() {
  var id = gvSiteId_();
  if (id) gvWriteCsv_("Groundvolume quick wins", "/v1/sites/" + id + "/quick-wins?format=csv&limit=200");
}

function gvPullSuggestions() {
  var id = gvSiteId_();
  if (id) gvWriteCsv_("Groundvolume suggestions", "/v1/sites/" + id + "/suggestions?format=csv");
}

function gvPullQueries() {
  var id = gvSiteId_();
  if (id) gvWriteCsv_("Groundvolume queries", "/v1/sites/" + id + "/queries?format=csv&limit=500&min_impressions=10");
}
