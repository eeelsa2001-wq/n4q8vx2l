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
 * 7. Optional: add settings key admin_list, a comma-separated supervisor list.
 *    When the key is missing it defaults to 1.2. Every name shares that pin.
 *    Example: 1.2,SS,KK
 *
 * The web app is readable by anyone with the URL. The PIN, or a Telegram
 * account bound to any name in admin_list, guards reminders, notices, pin,
 * delete, and edits. A bound CS account can only act as that person.
 * Supervisors are not part of the staff auto-archive set.
 *
 * POST must use Content-Type: text/plain;charset=utf-8 so browsers skip CORS preflight.
 *
 * Reads: ScriptCache serves the last snapshot. getSettingsMap_ is memoized for the
 * request, then ScriptCache, then the sheet. Edits write one row with a single setValues.
 */
var HEADERS = ["id", "created_at", "type", "site", "shift", "author", "content", "pinned", "status", "read_by", "resolved_by", "link", "image_url", "assignee"];
var DEFAULT_STAFF = ["Alex", "Sam", "Jamie"];
var DEFAULT_SITES = ["Site A", "Site B", "Site C"];
var DEFAULT_ADMINS = ["1.2"];
var DEFAULT_PIN = "8888";
var SNAPSHOT_CACHE_KEY = "handover_snapshot_v2";
var SETTINGS_CACHE_KEY = "handover_settings_v2";
var CACHE_SECONDS = 180;
var settingsMapMemo_ = null;
var itemRows_ = {};

function doGet() {
  try {
    var cached = cacheGet_(SNAPSHOT_CACHE_KEY);
    if (cached && cached.ok && cached.settings && cached.items) return respond_(cached);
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
  if (action === "edit_item") return editItem_(body);
  if (action === "toggle_read") return toggleRead_(body);
  if (action === "toggle_resolve") return toggleResolve_(body);
  if (action === "toggle_pin") return togglePin_(body);
  if (action === "delete_item") return deleteItem_(body);
  if (action === "bind_tg") return bindTg_(body);
  if (action === "unbind_tg") return unbindTg_(body);
  return { ok: false, error: "未知操作" };
}

function addItem_(body) {
  var type = String(body.type || "");
  if (type !== "reminder" && type !== "notice" && type !== "handover") {
    return { ok: false, error: "类型不正确" };
  }
  if (type !== "handover" && !adminOk_(body)) return { ok: false, error: "需要主管 PIN" };
  var content = String(body.content || "").trim();
  if (!content) return { ok: false, error: "请填写内容" };
  if (content.length > 1000) return { ok: false, error: "内容太长" };
  var settings = currentSettings_();
  var site = canonicalSite_(body.site);
  if (site && site !== "ALL" && settings.sites.indexOf(site) < 0) return { ok: false, error: "站点不正确" };
  var author = String(body.author || "").trim();
  var assignee = "";
  if (type === "handover") {
    if (!author) return { ok: false, error: "请先选择你的名字" };
    var handoverAdmin = canonicalAdmin_(author, settings);
    if (handoverAdmin) author = handoverAdmin;
    else if (settings.staff.indexOf(author) < 0) return { ok: false, error: "请选择客服" };
    if (!identityOk_(body, author)) return { ok: false, error: "身份不匹配" };
    assignee = cleanAssignee_(body.assignee, author, settings.staff);
    if (assignee === null) return { ok: false, error: "交接对象不正确" };
  } else {
    author = adminActor_(body, author);
  }
  if (author.length > 40) return { ok: false, error: "名字不正确" };
  var link = cleanLink_(body.link);
  if (body.link && String(body.link).trim() && !link) return { ok: false, error: "链接不正确" };
  var imageUrl = "";
  if (body.image_base64) {
    imageUrl = storeImage_(body);
    if (!imageUrl) return { ok: false, error: "图片没有保存" };
  }
  var items = readItems_();
  if (items.length >= 500) return { ok: false, error: "条目过多，请先清理归档" };
  var created = {
    id: "h_" + new Date().getTime().toString(36) + Math.floor(Math.random() * 1e6).toString(36),
    created_at: new Date().toISOString(),
    type: type,
    site: site,
    shift: "",
    author: author,
    assignee: assignee || "",
    content: content,
    pinned: type === "reminder" ? true : type === "notice" ? asBool_(body.pinned) : false,
    status: "open",
    read_by: settings.staff.indexOf(author) >= 0 ? [author] : [],
    resolved_by: "",
    link: link || "",
    image_url: imageUrl || ""
  };
  appendItem_(created);
  return { ok: true, item: created };
}

function editItem_(body) {
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  var settings = currentSettings_();
  if (item.type === "handover") {
    if (!sameAuthor_(body.staff, item.author)) return { ok: false, error: "只有作者可以编辑" };
    if (!identityOk_(body, body.staff)) return { ok: false, error: "身份不匹配" };
  } else if (item.type === "reminder" || item.type === "notice") {
    if (!adminOk_(body)) return { ok: false, error: "需要主管 PIN" };
  } else return { ok: false, error: "类型不正确" };
  var content = String(body.content || "").trim();
  if (!content) return { ok: false, error: "请填写内容" };
  if (content.length > 1000) return { ok: false, error: "内容太长" };
  var site = canonicalSite_(body.site);
  if (site && site !== "ALL" && settings.sites.indexOf(site) < 0) return { ok: false, error: "站点不正确" };
  var assignee = "";
  if (item.type === "handover") {
    assignee = cleanAssignee_(body.assignee, item.author, settings.staff);
    if (assignee === null) return { ok: false, error: "交接对象不正确" };
  }
  var link = cleanLink_(body.link);
  if (body.link && String(body.link).trim() && !link) return { ok: false, error: "链接不正确" };
  var imageUrl = String(body.image_url || "").trim();
  if (body.image_base64 && String(body.image_base64).replace(/\s/g, "")) {
    imageUrl = storeImage_(body);
    if (!imageUrl) return { ok: false, error: "图片没有保存" };
  } else if (imageUrl && !/^https?:\/\//i.test(imageUrl)) {
    return { ok: false, error: "图片不正确" };
  }
  item.site = site;
  item.shift = "";
  item.assignee = item.type === "handover" ? (assignee || "") : "";
  item.content = content;
  item.link = link || "";
  item.image_url = imageUrl || "";
  item.pinned = asBool_(body.pinned);
  return saveItem_(items, item);
}

function readByHas_(item, name) {
  var list = item.read_by || [];
  for (var i = 0; i < list.length; i++) if (sameAuthor_(list[i], name)) return true;
  return false;
}

function allStaffRead_(item) {
  var staffList = archiveStaff_(currentSettings_());
  if (!staffList.length) return false;
  for (var i = 0; i < staffList.length; i++) if (!readByHas_(item, staffList[i])) return false;
  return true;
}

function autoArchiveOnRead_(item, staff, added) {
  if (!added || item.status === "resolved") return;
  var assigned = item.type === "handover" && String(item.assignee || "").trim();
  if (assigned) {
    if (!sameAuthor_(staff, item.assignee)) return;
  } else if (!allStaffRead_(item)) return;
  item.status = "resolved";
  item.resolved_by = staff;
  item.pinned = false;
}

function toggleRead_(body) {
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  var staff = String(body.staff || "").trim();
  if (!staff || staff.length > 40 || /[,，]/.test(staff)) return { ok: false, error: "缺少名字" };
  if (!identityOk_(body, staff)) return { ok: false, error: "只能标记自己的已读" };
  if (item.type === "handover" && item.assignee && !sameAuthor_(staff, item.assignee)) return { ok: false, error: "这条只需要交接对象已读" };
  var at = -1;
  for (var i = 0; i < item.read_by.length; i++) if (sameAuthor_(item.read_by[i], staff)) at = i;
  var added = at < 0;
  if (at >= 0) item.read_by.splice(at, 1);
  else item.read_by.push(staff);
  autoArchiveOnRead_(item, staff, added);
  return saveItem_(items, item);
}

function toggleResolve_(body) {
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  var admin = adminOk_(body);
  var rawStaff = String(body.staff || "").trim();
  var staff = adminActor_(body, rawStaff);
  if (!identityOk_(body, staff)) return { ok: false, error: "身份不匹配" };
  if (item.type !== "handover" && !admin) return { ok: false, error: "只有主管可以处理" };
  if (item.type === "handover" && !admin && !rawStaff) return { ok: false, error: "请先选择你的名字" };
  if (item.type === "handover" && item.assignee && !admin && !sameAuthor_(rawStaff, item.assignee)) {
    var seen = false;
    for (var r = 0; r < item.read_by.length; r++) if (sameAuthor_(item.read_by[r], item.assignee)) seen = true;
    if (!seen) return { ok: false, error: "等交接对象看过再归档" };
  }
  if (item.status === "resolved") {
    item.status = "open";
    item.resolved_by = "";
  } else {
    item.status = "resolved";
    item.resolved_by = staff || "主管";
    if (staff && !/[,，]/.test(staff) && item.read_by.indexOf(staff) < 0) item.read_by.push(staff);
  }
  return saveItem_(items, item);
}

function togglePin_(body) {
  if (!adminOk_(body)) return { ok: false, error: "需要主管 PIN" };
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  item.pinned = !item.pinned;
  return saveItem_(items, item);
}

function deleteItem_(body) {
  if (!adminOk_(body)) return { ok: false, error: "需要主管 PIN" };
  var items = readItems_();
  var item = find_(items, body.id);
  if (!item) return { ok: false, error: "找不到这条" };
  if (!deleteItemRow_(item.id)) writeItems_(items.filter(function (row) { return row.id !== item.id; }));
  return { ok: true };
}

function pinOk_(pin) {
  var given = String(pin == null ? "" : pin).trim();
  if (!/^\d{4}$/.test(given)) return false;
  return given === String(currentSettings_().pin).trim();
}

function boundName_(body) {
  var tgId = String(body && body.tg_id || "").trim();
  if (!tgId) return "";
  var bindings = currentSettings_().tg_bindings || {};
  return String(bindings[tgId] || "").trim();
}

function adminList_(settings) {
  var list = (settings || currentSettings_()).admins;
  if (!list || !list.length) return DEFAULT_ADMINS.slice();
  return list;
}

function canonicalAdmin_(name, settings) {
  var list = adminList_(settings);
  var key = String(name || "").trim().toLowerCase();
  if (!key) return "";
  for (var i = 0; i < list.length; i++) {
    if (String(list[i] || "").trim().toLowerCase() === key) return String(list[i]).trim();
  }
  return "";
}

function isAdminName_(name, settings) {
  return canonicalAdmin_(name, settings) !== "";
}

function adminActor_(body, given) {
  var settings = currentSettings_();
  var boundAdmin = canonicalAdmin_(boundName_(body), settings);
  var raw = String(given || "").trim();
  var givenAdmin = canonicalAdmin_(raw, settings);
  if (boundAdmin && (!raw || givenAdmin)) return boundAdmin;
  if (givenAdmin) return givenAdmin;
  if (!raw) {
    var list = adminList_(settings);
    return list.length ? list[0] : DEFAULT_ADMINS[0];
  }
  return raw;
}

function archiveStaff_(settings) {
  var source = settings || currentSettings_();
  var staff = source.staff || [];
  var out = [];
  for (var i = 0; i < staff.length; i++) {
    if (!isAdminName_(staff[i], source)) out.push(staff[i]);
  }
  return out;
}

function adminOk_(body) {
  if (pinOk_(body && body.pin)) return true;
  return isAdminName_(boundName_(body));
}

function sameAuthor_(a, b) {
  var left = String(a || "").trim().toLowerCase();
  var right = String(b || "").trim().toLowerCase();
  return left !== "" && left === right;
}

function identityOk_(body, staff) {
  var bound = boundName_(body);
  if (!bound || isAdminName_(bound)) return true;
  return sameAuthor_(bound, staff);
}

function canonicalSite_(raw) {
  var site = String(raw || "").trim();
  if (!site || site.toUpperCase() === "ALL" || site === "全部" || site === "全部站点" || site === "全站点") return "ALL";
  return site;
}

function cleanAssignee_(value, author, staff) {
  var name = String(value || "").trim();
  if (!name || name === "全部") return "";
  if (staff.indexOf(name) < 0 || sameAuthor_(name, author)) return null;
  return name;
}

function parseBindings_(value) {
  if (!value) return {};
  try {
    var parsed = typeof value === "object" ? value : JSON.parse(String(value));
    if (!parsed || typeof parsed !== "object") return {};
    var out = {};
    Object.keys(parsed).forEach(function (key) {
      var id = String(key || "").trim();
      var name = String(parsed[key] || "").trim();
      if (id && name && id.length <= 40 && name.length <= 40) out[id] = name;
    });
    return out;
  } catch (err) {
    return {};
  }
}

function bindTg_(body) {
  var tgId = String(body.tg_id || "").trim();
  if (!tgId || tgId.length > 40) return { ok: false, error: "缺少 Telegram 身份" };
  var staff = String(body.staff || "").trim();
  var settings = currentSettings_();
  var adminName = canonicalAdmin_(staff, settings);
  if (adminName) {
    if (!pinOk_(body.pin)) return { ok: false, error: "PIN 不正确" };
    staff = adminName;
  } else if (settings.staff.indexOf(staff) < 0) {
    return { ok: false, error: "请选择客服" };
  }
  var bindings = settings.tg_bindings;
  if (bindings[tgId] && !sameAuthor_(bindings[tgId], staff)) return { ok: false, error: "这个 Telegram 已绑定" };
  bindings[tgId] = staff;
  saveBindings_(bindings);
  return snapshot_();
}

function unbindTg_(body) {
  if (!adminOk_(body)) return { ok: false, error: "需要主管 PIN" };
  var target = String(body.target_tg_id || "").trim();
  if (!target) return { ok: false, error: "缺少要解绑的账号" };
  var bindings = currentSettings_().tg_bindings;
  delete bindings[target];
  saveBindings_(bindings);
  return snapshot_();
}

function saveBindings_(bindings) {
  var sheet = settingsSheet_();
  var map = getSettingsMap_();
  map.tg_bindings = JSON.stringify(bindings || {});
  writeSettingsMap_(sheet, map);
}

function snapshot_() {
  var settings = currentSettings_();
  var snap = {
    ok: true,
    settings: {
      staff: settings.staff,
      sites: settings.sites,
      admins: settings.admins,
      spreadsheetUrl: spreadsheet_().getUrl(),
      tg_bindings: settings.tg_bindings || {}
    },
    items: readItems_()
  };
  cachePut_(SNAPSHOT_CACHE_KEY, snap);
  return snap;
}

function currentSettings_() {
  var map = getSettingsMap_();
  return {
    pin: String(map.pin || DEFAULT_PIN).trim() || DEFAULT_PIN,
    staff: splitList_(map.staff, DEFAULT_STAFF),
    sites: splitList_(map.sites, DEFAULT_SITES),
    admins: splitList_(map.admin_list, DEFAULT_ADMINS),
    tg_bindings: parseBindings_(map.tg_bindings)
  };
}

function getSettingsMap_() {
  if (settingsMapMemo_) return settingsMapMemo_;
  var cached = cacheGet_(SETTINGS_CACHE_KEY);
  if (cached && cached.pin != null && cached.staff != null && cached.sites != null) {
    settingsMapMemo_ = cached;
    return settingsMapMemo_;
  }
  settingsMapMemo_ = loadSettingsFromSheet_(settingsSheet_());
  cachePut_(SETTINGS_CACHE_KEY, settingsMapMemo_);
  return settingsMapMemo_;
}

function loadSettingsFromSheet_(sheet) {
  var values = sheet.getDataRange().getValues();
  var map = {};
  for (var i = 1; i < values.length; i++) {
    var key = String(values[i][0] || "").trim();
    if (key) map[key] = values[i][1];
  }
  var defaults = { pin: DEFAULT_PIN, staff: DEFAULT_STAFF.join(", "), sites: DEFAULT_SITES.join(", "), admin_list: DEFAULT_ADMINS.join(",") };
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
  if (map.admin_list == null || String(map.admin_list).trim() === "") map.admin_list = DEFAULT_ADMINS.join(",");
  var keys = ["pin", "staff", "sites", "admin_list", "tg_bindings"];
  var rows = [["key", "value"]];
  keys.forEach(function (key) { rows.push([key, map[key] == null ? "" : String(map[key])]); });
  sheet.getRange(1, 1, rows.length, 2).setValues(rows);
  if (sheet.getLastRow() > rows.length) sheet.deleteRows(rows.length + 1, sheet.getLastRow() - rows.length);
  settingsMapMemo_ = map;
  cachePut_(SETTINGS_CACHE_KEY, map);
  clearSnapshotCache_();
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
  itemRows_ = {};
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
    itemRows_[id] = r + 1;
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
      image_url: cell_(row, idx.image_url),
      assignee: cell_(row, idx.assignee)
    });
  }
  return items;
}

function itemToRow_(item) {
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
    safeText_(item.image_url || ""),
    safeText_(item.assignee || "")
  ];
}

function saveItem_(items, item) {
  if (!updateItemRow_(item)) writeItems_(items);
  return { ok: true, item: item };
}

function updateItemRow_(item) {
  var sheet = itemsSheet_();
  var row = itemRows_[String(item.id || "")];
  if (!row) row = findItemRow_(sheet, item.id);
  if (!row || row < 2) return false;
  sheet.getRange(row, 1, 1, HEADERS.length).setValues([itemToRow_(item)]);
  clearSnapshotCache_();
  return true;
}

function appendItem_(item) {
  var sheet = itemsSheet_();
  var row = Math.max(sheet.getLastRow(), 1) + 1;
  var range = sheet.getRange(row, 1, 1, HEADERS.length);
  range.setNumberFormat("@");
  range.setValues([itemToRow_(item)]);
  clearSnapshotCache_();
}

function deleteItemRow_(id) {
  var sheet = itemsSheet_();
  var row = itemRows_[String(id || "")];
  if (!row) row = findItemRow_(sheet, id);
  if (!row || row < 2) return false;
  sheet.deleteRow(row);
  itemRows_ = {};
  clearSnapshotCache_();
  return true;
}

function findItemRow_(sheet, id) {
  var key = String(id || "");
  if (!key) return 0;
  var values = sheet.getDataRange().getValues();
  if (!values || !values.length) return 0;
  var header = values[0].map(function (cell) { return String(cell || "").trim(); });
  var col = header.indexOf("id");
  if (col < 0) col = 0;
  for (var r = 1; r < values.length; r++) {
    if (String(values[r][col] || "").trim() === key) return r + 1;
  }
  return 0;
}

function writeItems_(items) {
  itemRows_ = {};
  var sheet = itemsSheet_();
  var width = HEADERS.length;
  var rows = items.map(itemToRow_);
  sheet.getRange(1, 1, 1, width).setValues([HEADERS]).setFontWeight("bold");
  if (rows.length) {
    var range = sheet.getRange(2, 1, rows.length, width);
    range.setNumberFormat("@");
    range.setValues(rows);
  }
  var last = sheet.getLastRow();
  var keep = rows.length + 1;
  if (last > keep) sheet.deleteRows(keep + 1, last - keep);
  clearSnapshotCache_();
}

function cacheGet_(key) {
  try {
    var raw = CacheService.getScriptCache().get(key);
    if (!raw) return null;
    return JSON.parse(raw);
  } catch (err) {
    return null;
  }
}

function cachePut_(key, value) {
  try {
    var raw = JSON.stringify(value);
    if (!raw || raw.length > 90000) return;
    CacheService.getScriptCache().put(key, raw, CACHE_SECONDS);
  } catch (err) {}
}

function clearSnapshotCache_() {
  try { CacheService.getScriptCache().remove(SNAPSHOT_CACHE_KEY); } catch (err) {}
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
