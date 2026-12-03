/**
 * CS 开工必看交接板 — Google Apps Script backend.
 *
 * Deploy:
 * 1. Create a Google Sheet (or open an existing one).
 * 2. Extensions → Apps Script, paste this file, save.
 * 3. Deploy → New deployment → Web app.
 *    Execute as: Me
 *    Who has access: Anyone
 * 4. Copy the URL ending in /exec.
 * 5. Paste it into handover.html DEFAULT_API_URL, or bind it in 主管模式.
 * 6. Change the pin in the settings sheet (default 8888) to your own 4 digits.
 *
 * The web app is readable by anyone with the URL. The PIN only guards writes
 * for reminders, notices, pin, resolve of admin items, and delete.
 *
 * POST must use Content-Type: text/plain;charset=utf-8 so browsers skip CORS preflight.
 */
var HEADERS = ["id", "created_at", "type", "site", "shift", "author", "content", "pinned", "status", "read_by", "resolved_by", "link", "image_url"];
var DEFAULT_STAFF = ["Alex", "Sam", "Jamie"];
var DEFAULT_SITES = ["Site A", "Site B", "Site C"];
var DEFAULT_PIN = "8888";

function doGet() {
  try {
    return respond_(snapshot_());
  } catch (err) {
    return respond_({ ok: false, error: "读取失败" });
  }
}

function doPost(e) {
  var body = {};
  try {
    body = JSON.parse((e && e.postData && e.postData.contents) || "{}");
  } catch (err) {
    return respond_({ ok: false, error: "无效请求" });
  }
  if (!body || !body.action) return respond_({ ok: false, error: "无效请求" });
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(8000)) return respond_({ ok: false, error: "系统繁忙，请再试一次" });
  try {
    return respond_(handle_(body));
  } catch (err) {
    return respond_({ ok: false, error: "操作失败" });
  } finally {
    lock.releaseLock();
  }
}

function debugSnapshot() {
  Logger.log(JSON.stringify(snapshot_()));
}

function handle_(body) {
  var action = String(body.action || "");
  if (action === "verify_pin") {
    return pinOk_(body.pin) ? { ok: true } : { ok: false, error: "PIN 不正确" };
  }
  if (action === "add_item") return addItem_(body);
  if (action === "toggle_read") return toggleRead_(body);
  if (action === "toggle_resolve") return toggleResolve_(body);
  if (action === "toggle_pin") return togglePin_(body);
  if (action === "delete_item") return deleteItem_(body);
  return { ok: false, error: "未知操作" };
}

function addItem_(body) {
  var type = String(body.type || "");
  if (type !== "reminder" && type !== "notice" && type !== "handover") {
    return { ok: false, error: "类型不正确" };
  }
  if (type !== "handover" && !pinOk_(body.pin)) return { ok: false, error: "需要主管 PIN" };
  var content = String(body.content || "").trim();
  if (!content) return { ok: false, error: "请填写内容" };
  if (content.length > 1000) return { ok: false, error: "内容太长" };
  var settings = currentSettings_();
  var site = String(body.site || "").trim();
  if (site === "全部" || site === "全部站点" || site === "全站点") site = "ALL";
  if (site && site !== "ALL" && settings.sites.indexOf(site) < 0) return { ok: false, error: "站点不正确" };
  var shift = "";
  var author = String(body.author || "").trim();
  if (type === "handover") {
    if (!site || site === "ALL") return { ok: false, error: "请选择站点" };
    shift = String(body.shift || "");
    if (shift !== "早班" && shift !== "晚班") return { ok: false, error: "班次不正确" };
    if (!author || settings.staff.indexOf(author) < 0) return { ok: false, error: "请选择客服" };
  } else if (!author) {
    author = "主管";
  }
  if (author.length > 40) return { ok: false, error: "名字不正确" };
  var link = "";
  var imageUrl = "";
  if (type === "handover") {
    link = cleanLink_(body.link);
    if (body.link && String(body.link).trim() && !link) return { ok: false, error: "链接不正确" };
    if (body.image_base64) {
      imageUrl = storeImage_(body);
      if (!imageUrl) return { ok: false, error: "图片没有保存" };
    }
  }
  var items = readItems_();
  if (items.length >= 500) return { ok: false, error: "条目过多，请先清理归档" };
  var created = {
    id: "h_" + new Date().getTime().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
    created_at: new Date().toISOString(),
    type: type,
    site: site,
    shift: shift,
    author: author,
    content: content,
    pinned: type === "reminder" ? true : type === "notice" ? asBool_(body.pinned) : false,
    status: "open",
    read_by: settings.staff.indexOf(author) >= 0 ? [author] : [],
    resolved_by: "",
    link: link || "",
    image_url: imageUrl || ""
  };
  items.push(created);
  writeItems_(items);
  var snap = snapshot_();
  snap.item = null;
  for (var i = 0; i < snap.items.length; i++) {
    if (snap.items[i].id === created.id) snap.item = snap.items[i];
  }
  return snap;
}

function toggleRead_(body) {
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  var staff = String(body.staff || "").trim();
  if (!staff || staff.length > 40 || /[,，]/.test(staff)) return { ok: false, error: "缺少名字" };
  var at = item.read_by.indexOf(staff);
  if (at >= 0) item.read_by.splice(at, 1);
  else item.read_by.push(staff);
  writeItems_(items);
  return snapshot_();
}

function toggleResolve_(body) {
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  var admin = pinOk_(body.pin);
  var staff = String(body.staff || "").trim();
  if (item.type !== "handover" && !admin) return { ok: false, error: "只有主管可以处理" };
  if (item.type === "handover" && !admin && !staff) return { ok: false, error: "请先选择你的名字" };
  if (item.status === "resolved") {
    item.status = "open";
    item.resolved_by = "";
  } else {
    item.status = "resolved";
    item.resolved_by = staff || "主管";
    if (staff && !/[,，]/.test(staff) && item.read_by.indexOf(staff) < 0) item.read_by.push(staff);
  }
  writeItems_(items);
  return snapshot_();
}

function togglePin_(body) {
  if (!pinOk_(body.pin)) return { ok: false, error: "需要主管 PIN" };
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  item.pinned = !item.pinned;
  writeItems_(items);
  return snapshot_();
}

function deleteItem_(body) {
  if (!pinOk_(body.pin)) return { ok: false, error: "需要主管 PIN" };
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  writeItems_(items.filter(function (row) { return row.id !== item.id; }));
  return snapshot_();
}

function pinOk_(pin) {
  var given = String(pin == null ? "" : pin).trim();
  if (!/^\d{4}$/.test(given)) return false;
  return given === String(currentSettings_().pin).trim();
}

function snapshot_() {
  var settings = currentSettings_();
  return {
    ok: true,
    settings: {
      staff: settings.staff,
      sites: settings.sites,
      spreadsheetUrl: spreadsheet_().getUrl()
    },
    items: readItems_()
  };
}

function currentSettings_() {
  var map = readSettingsMap_();
  return {
    pin: String(map.pin || DEFAULT_PIN).trim() || DEFAULT_PIN,
    staff: splitList_(map.staff, DEFAULT_STAFF),
    sites: splitList_(map.sites, DEFAULT_SITES)
  };
}

function readSettingsMap_() {
  var sheet = settingsSheet_();
  var values = sheet.getDataRange().getValues();
  var map = {};
  for (var i = 1; i < values.length; i++) {
    var key = String(values[i][0] || "").trim();
    if (key) map[key] = values[i][1];
  }
  var defaults = { pin: DEFAULT_PIN, staff: DEFAULT_STAFF.join(", "), sites: DEFAULT_SITES.join(", ") };
  var missing = false;
  Object.keys(defaults).forEach(function (key) {
    if (map[key] == null || String(map[key]).trim() === "") {
      map[key] = defaults[key];
      missing = true;
    }
  });
  if (missing) writeSettingsMap_(sheet, map);
  return map;
}

function writeSettingsMap_(sheet, map) {
  var keys = ["pin", "staff", "sites"];
  var rows = [["key", "value"]];
  keys.forEach(function (key) { rows.push([key, map[key] == null ? "" : String(map[key])]); });
  sheet.getRange(1, 1, rows.length, 2).setValues(rows);
  if (sheet.getLastRow() > rows.length) sheet.deleteRows(rows.length + 1, sheet.getLastRow() - rows.length);
}

function settingsSheet_() {
  var ss = spreadsheet_();
  var sheet = ss.getSheetByName("settings");
  if (!sheet) {
    sheet = ss.insertSheet("settings");
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(1, 120);
    sheet.setColumnWidth(2, 360);
  }
  return sheet;
}

function readItems_() {
  var sheet = itemsSheet_();
  var values = sheet.getDataRange().getValues();
  if (!values || values.length < 2) return [];
  var header = values[0].map(function (cell) { return String(cell || "").trim(); });
  var idx = {};
  HEADERS.forEach(function (key) { idx[key] = header.indexOf(key); });
  if (idx.id < 0) return [];
  var items = [];
  for (var r = 1; r < values.length; r++) {
    var row = values[r];
    var id = String(row[idx.id] || "").trim();
    if (!id) continue;
    var created = idx.created_at < 0 ? "" : row[idx.created_at];
    items.push({
      id: id,
      created_at: created instanceof Date ? created.toISOString() : String(created || ""),
      type: cell_(row, idx.type),
      site: cell_(row, idx.site),
      shift: cell_(row, idx.shift),
      author: cell_(row, idx.author),
      content: cell_(row, idx.content),
      pinned: idx.pinned >= 0 && asBool_(row[idx.pinned]),
      status: cell_(row, idx.status) === "resolved" ? "resolved" : "open",
      read_by: cell_(row, idx.read_by).split(/[,，]/).map(function (name) { return name.trim(); }).filter(Boolean),
      resolved_by: cell_(row, idx.resolved_by),
      link: cell_(row, idx.link),
      image_url: cell_(row, idx.image_url)
    });
  }
  return items;
}

function writeItems_(items) {
  var sheet = itemsSheet_();
  var width = HEADERS.length;
  var rows = items.map(function (item) {
    return [
      String(item.id || ""),
      String(item.created_at || ""),
      String(item.type || ""),
      safeText_(item.site),
      safeText_(item.shift),
      safeText_(item.author),
      safeText_(item.content),
      item.pinned ? "true" : "false",
      item.status === "resolved" ? "resolved" : "open",
      (item.read_by || []).join(","),
      safeText_(item.resolved_by || ""),
      safeText_(item.link || ""),
      safeText_(item.image_url || "")
    ];
  });
  sheet.getRange(1, 1, 1, width).setValues([HEADERS]).setFontWeight("bold");
  if (rows.length) {
    var range = sheet.getRange(2, 1, rows.length, width);
    range.setNumberFormat("@");
    range.setValues(rows);
  }
  var last = sheet.getLastRow();
  var keep = rows.length + 1;
  if (last > keep) sheet.deleteRows(keep + 1, last - keep);
}

function itemsSheet_() {
  var ss = spreadsheet_();
  var sheet = ss.getSheetByName("items");
  if (!sheet) {
    sheet = ss.insertSheet("items");
    sheet.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight("bold");
    sheet.setFrozenRows(1);
    sheet.setColumnWidth(7, 420);
  }
  return sheet;
}

function spreadsheet_() {
  var props = PropertiesService.getScriptProperties();
  var id = props.getProperty("SPREADSHEET_ID");
  if (id) {
    try { return SpreadsheetApp.openById(id); }
    catch (err) { props.deleteProperty("SPREADSHEET_ID"); }
  }
  var active = SpreadsheetApp.getActive();
  if (active) return active;
  var created = SpreadsheetApp.create("CS 开工交接板");
  props.setProperty("SPREADSHEET_ID", created.getId());
  return created;
}

function find_(items, id) {
  var key = String(id || "");
  for (var i = 0; i < items.length; i++) if (items[i].id === key) return items[i];
  return null;
}

function cell_(row, index) {
  if (index < 0) return "";
  var value = row[index];
  if (value instanceof Date) return value.toISOString();
  return String(value == null ? "" : value).trim();
}

function splitList_(value, fallback) {
  var list = String(value || "").split(/[,，]/).map(function (part) { return part.trim(); }).filter(Boolean);
  return list.length ? list : fallback.slice();
}

function asBool_(value) {
  return value === true || String(value).toLowerCase() === "true" || value === 1 || value === "1";
}

function cleanLink_(value) {
  var text = String(value || "").trim();
  if (!text) return "";
  if (/^t\.me\//i.test(text)) text = "https://" + text;
  if (!/^https?:\/\//i.test(text)) return "";
  if (text.length > 500) return "";
  return text;
}

function storeImage_(body) {
  var base64 = String(body.image_base64 || "").replace(/\s/g, "");
  var marker = base64.indexOf("base64,");
  if (marker >= 0) base64 = base64.slice(marker + 7);
  if (!base64 || base64.length > 600000) return "";
  var mime = String(body.image_mime || "image/jpeg");
  if (mime !== "image/jpeg" && mime !== "image/png" && mime !== "image/webp") mime = "image/jpeg";
  var name = String(body.image_name || "handover.jpg").replace(/[^\w.\-]+/g, "_").slice(0, 80) || "handover.jpg";
  try {
    var bytes = Utilities.base64Decode(base64);
    var blob = Utilities.newBlob(bytes, mime, name);
    var file = DriveApp.createFile(blob);
    try { file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW); } catch (err) {}
    return "https://lh3.googleusercontent.com/d/" + file.getId();
  } catch (err) {
    return "";
  }
}

function safeText_(value) {
  var text = String(value == null ? "" : value);
  if (/^[=+\-@]/.test(text)) return "'" + text;
  return text;
}

function respond_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
