/* 團購搶單表單共用規則：網頁、Apps Script（貼成 rules.gs）、Node 測試共用。
   只用 var / function；不使用 module 語法，Node 端靠檔尾的 module.exports。
   改這個檔之後，團主要把整份重新貼到 Apps Script 的 rules.gs 並重新部署（見 AGENTS.md）。 */

/* 試算表欄位，順序＝試算表的欄順序（程式用 indexOf 取第幾欄）。
   ⚠️ 新欄位只能加在陣列最後面，不能插中間、改名或調順序，否則團主現有的試算表會整排錯位。
   tests/rules.test.js 的「欄位只能往後加」測試會檢查。 */

var GROUP_COLS = ['團號', '標題', '副標', '圖示', '開放時間', '截止時間', '每人上限', '勾選題', '勾選必填', '說明', '顯示', '送出前確認'];
var ITEM_COLS = ['團號', '品項代碼', '圖示', '名稱', '名額', '單價', '圖片', '每單上限', '分類'];
var ORDER_COLS = ['訂單編號', '團號', '送出時間', '暱稱', '社群帳號', '帳號鍵', '勾選題', '申請明細', '正取明細',
  '申請數', '正取數', '金額', '結果', '狀態', '團主備註', 'clientId', '原始資料', '委託角色類型', '其他角色類型', '設定圖連結', '眉毛＋瞳色繡線＋頭髮理想色截圖連結', '是否要腮紅、掛繩', '髮片偏好', '五官風格偏好', '是否要拍縫製途中照', '備註區', '門市名稱＋店號', '收件人本名', '手機號碼'];
var DETAIL_COLS = ['訂單編號', '團號', '品項代碼', '品項名稱', '申請數', '正取數'];

var RESULT = { all: '正取', part: '部分正取', none: '未錄取' };
var CANCELLED = '取消';
var MAX_QTY = 99; // 每單上限空白時，單一品項的數量上限

/* ---------- 小工具 ---------- */
function str_(v) { return v == null ? '' : String(v).trim(); }
function plain_(v) { return str_(v).replace(/^'/, ''); }
function num_(v) { var n = Number(plain_(v)); return isFinite(n) ? n : 0; }
function isYes_(v) { return plain_(v) === '是'; }

/* 寫進試算表的使用者文字：避免開頭 0 被吃掉、避免 = + - @ 開頭被當公式。讀回時不含 ' */
function cellText_(v) {
  var s = str_(v);
  if (/^[=+\-@]/.test(s) || /^\d[\d\s\-()]*$/.test(s)) return "'" + s;
  return s;
}

/* 暱稱、帳號一律存成文字：試算表會把 3/4 變日期、1e5 變數字，讀回就對不上 */
function textCell_(v) {
  var s = str_(v);
  return s ? "'" + s : '';
}

function toDate_(v) {
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  var s = str_(v);
  if (!s) return null;
  var d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

function pad2_(n) { return (n < 10 ? '0' : '') + n; }

/* ---------- 解析設定 ---------- */
function parseGroups(rows) {
  var c = function (k) { return GROUP_COLS.indexOf(k); };
  var out = [];
  (rows || []).forEach(function (r) {
    var id = plain_(r[c('團號')]);
    if (!id) return;
    out.push({
      id: id, title: plain_(r[c('標題')]), subtitle: plain_(r[c('副標')]), icon: plain_(r[c('圖示')]),
      openAt: toDate_(r[c('開放時間')]), closeAt: toDate_(r[c('截止時間')]),
      cap: Math.max(0, Math.floor(num_(r[c('每人上限')]))),
      checkText: plain_(r[c('勾選題')]), checkRequired: isYes_(r[c('勾選必填')]),
      note: plain_(r[c('說明')]), visible: isYes_(r[c('顯示')]),
      confirm: isYes_(r[c('送出前確認')])
    });
  });
  return out;
}

function parseItems(rows) {
  var c = function (k) { return ITEM_COLS.indexOf(k); };
  var out = [], seen = {};
  (rows || []).forEach(function (r) {
    var group = plain_(r[c('團號')]), code = plain_(r[c('品項代碼')]);
    if (!group || !code) return;
    if (seen[group + '\u0000' + code]) { // 同團重複代碼只取第一列，避免重複判定而超賣
      if (typeof console !== 'undefined') console.warn('[GBF] warn duplicate item code group=' + group + ' code=' + code + '（只採用第一列）');
      return;
    }
    seen[group + '\u0000' + code] = true;
    var price = plain_(r[c('單價')]);
    out.push({
      group: group, code: code, icon: plain_(r[c('圖示')]), name: plain_(r[c('名稱')]),
      quota: Math.max(0, Math.floor(num_(r[c('名額')]))),
      price: price === '' ? null : num_(price),
      image: driveImageUrl(r[c('圖片')]),
      maxPerOrder: Math.max(0, Math.floor(num_(r[c('每單上限')]))),
      category: plain_(r[c('分類')])
    });
  });
  return out;
}

/* ---------- 正規化 ---------- */
function normalizeAccount(s) {
  var v = str_(s).toLowerCase();
  v = v.replace(/^@/, '');
  v = v.replace(/^https?:\/\//, '');
  v = v.replace(/^(www\.|m\.)/, '');
  v = v.replace(/[?#].*$/, '');
  v = v.replace(/\/+$/, '');
  return v;
}

function driveImageUrl(url) {
  var u = str_(url);
  if (!u) return '';
  var m = u.match(/drive\.google\.com\/file\/d\/([\w-]+)/) || u.match(/drive\.google\.com\/(?:open|uc)\?(?:.*&)?id=([\w-]+)/);
  return m ? 'https://drive.google.com/thumbnail?id=' + m[1] + '&sz=w800' : u;
}

/* ---------- 狀態 ---------- */
function groupStatus(group, now, remainingTotal) {
  var t = now.getTime();
  if (!group.openAt) return 'closed';
  if (t < group.openAt.getTime()) return 'upcoming';
  if (group.closeAt && t > group.closeAt.getTime()) return 'closed';
  if (remainingTotal <= 0) return 'full';
  return 'open';
}

/* ---------- 名額計算 ---------- */
function cancelledSet_(orderRows) {
  var set = {};
  var ic = ORDER_COLS.indexOf('訂單編號'), sc = ORDER_COLS.indexOf('狀態');
  (orderRows || []).forEach(function (r) { if (plain_(r[sc]) === CANCELLED) set[plain_(r[ic])] = true; });
  return set;
}

function activeDetails_(groupId, orderRows, detailRows) {
  var cancelled = cancelledSet_(orderRows);
  var io = DETAIL_COLS.indexOf('訂單編號'), ig = DETAIL_COLS.indexOf('團號');
  return (detailRows || []).filter(function (d) {
    return plain_(d[ig]) === groupId && !cancelled[plain_(d[io])];
  });
}

function itemUsage(groupId, items, orderRows, detailRows) {
  var usage = {};
  var groupItems = (items || []).filter(function (it) { return it.group === groupId; });
  groupItems.forEach(function (it) { usage[it.code] = { taken: 0, remaining: 0, over: 0 }; });
  var icode = DETAIL_COLS.indexOf('品項代碼'), iacc = DETAIL_COLS.indexOf('正取數');
  activeDetails_(groupId, orderRows, detailRows).forEach(function (d) {
    var u = usage[plain_(d[icode])];
    if (u) u.taken += num_(d[iacc]);
  });
  groupItems.forEach(function (it) {
    var u = usage[it.code];
    u.remaining = Math.max(0, it.quota - u.taken);
    u.over = Math.max(0, u.taken - it.quota);
  });
  return usage;
}

/* ---------- 驗證 ---------- */
function validateOrder(order, group, groupItems) {
  var errors = [];
  order = order || {};
  var extra = order.extra || {};
  if (order.check !== true) errors.push("check");
  if (!/^https?:\/\/(?:www\.)?plurk\.com\/[A-Za-z0-9_]+\/?(?:[?#].*)?$/i.test(str_(order.account))) errors.push("account");
  if (!["版權角", "原創角", "夢向OC", "其他"].includes(extra.role)) errors.push("role");
  if (extra.role === "其他" && !str_(extra.roleOther)) errors.push("roleOther");
  if (!/^https?:\/\/[^\s]+$/i.test(str_(extra.setting))) errors.push("setting");
  if (!/^https?:\/\/[^\s]+$/i.test(str_(extra.colors))) errors.push("colors");
  if (!["⭕腮紅 ⭕掛繩", "⭕腮紅 ❌掛繩", "❌腮紅 ⭕掛繩", "❌腮紅 ❌掛繩"].includes(extra.blush)) errors.push("blush");
  if (!["多層次", "單片", "單片假髮縫"].includes(extra.hair)) errors.push("hair");
  if (!["簡單臉", "其他臉"].includes(extra.face)) errors.push("face");
  if (!["⭕想看", "❌不用"].includes(extra.photo)) errors.push("photo");
  if (!str_(extra.store)) errors.push("store");
  if (!str_(extra.recipient)) errors.push("recipient");
  if (!str_(extra.phone)) errors.push("phone");
  if (!/^[0-9+() .-]{6,30}$/.test(str_(extra.phone))) errors.push("phone");
  if (JSON.stringify(extra).length > 20000) errors.push("extra");
  if (!str_(order.nickname)) errors.push('nickname');
  if (!str_(order.account)) errors.push('account');
  var items = order.items && typeof order.items === 'object' ? order.items : {};
  var byCode = {};
  (groupItems || []).forEach(function (it) { byCode[it.code] = it; });
  var total = 0;
  Object.keys(items).forEach(function (code) {
    var it = byCode[code];
    if (!it) { errors.push('unknown_' + code); return; }
    var q = Number(items[code]);
    var max = it.maxPerOrder > 0 ? it.maxPerOrder : MAX_QTY;
    if (!(Math.floor(q) === q && q >= 0 && q <= max)) { errors.push('qty_' + code); return; }
    total += q;
  });
  if (total === 0 && !errors.some(function (e) { return /^(qty|unknown)_/.test(e); })) errors.push('items_empty');
  if (group && group.checkRequired && !order.check) errors.push('check');
  return { ok: errors.length === 0, errors: errors };
}

/* ---------- 判定 ---------- */
function resultOf(requested, accepted) {
  if (accepted >= requested && requested > 0) return RESULT.all;
  if (accepted <= 0) return RESULT.none;
  return RESULT.part;
}

function personTaken_(groupId, accountKey, orderRows, detailRows) {
  var keyCol = ORDER_COLS.indexOf('帳號鍵'), idCol = ORDER_COLS.indexOf('訂單編號'), gCol = ORDER_COLS.indexOf('團號');
  var mine = {};
  (orderRows || []).forEach(function (r) {
    if (plain_(r[gCol]) === groupId && plain_(r[keyCol]) === accountKey) mine[plain_(r[idCol])] = true;
  });
  var io = DETAIL_COLS.indexOf('訂單編號'), iacc = DETAIL_COLS.indexOf('正取數');
  var sum = 0;
  activeDetails_(groupId, orderRows, detailRows).forEach(function (d) { if (mine[plain_(d[io])]) sum += num_(d[iacc]); });
  return sum;
}

/* 正取判定。必須在後台的鎖內呼叫（Code.gs postLocked_），orderRows/detailRows 要是鎖內剛讀的最新資料。
   依「品項」表順序逐項處理：正取數 = min(申請數, 該品項剩餘名額, 這個人剩餘的每人上限)。
   所以品項順序會影響每人上限先分給哪一項。每單上限不在這裡處理（validateOrder 已擋成 invalid）。 */
function allocate(order, group, groupItems, orderRows, detailRows) {
  var usage = itemUsage(group.id, groupItems, orderRows, detailRows);
  var personLeft = group.cap > 0
    ? Math.max(0, group.cap - personTaken_(group.id, normalizeAccount(order.account), orderRows, detailRows))
    : Infinity;
  var lines = [], requested = 0, accepted = 0;
  groupItems.forEach(function (it) {
    if (it.group !== group.id) return;
    var q = Number((order.items || {})[it.code]) || 0;
    if (q <= 0) return;
    var u = usage[it.code];
    var acc = Math.max(0, Math.min(q, u.remaining, personLeft));
    u.remaining -= acc;
    personLeft -= acc;
    lines.push({ code: it.code, name: it.name, requested: q, accepted: acc });
    requested += q;
    accepted += acc;
  });
  return { lines: lines, requested: requested, accepted: accepted, result: resultOf(requested, accepted) };
}

function amountOf(lines, groupItems) {
  var byCode = {};
  (groupItems || []).forEach(function (it) { byCode[it.code] = it; });
  var sum = 0;
  for (var i = 0; i < lines.length; i++) {
    var l = lines[i];
    if (!(l.accepted > 0)) continue;
    var it = byCode[l.code];
    if (!it || it.price == null) return '';
    sum += it.price * l.accepted;
  }
  return sum;
}

/* 時間以台北 (+8) 計算，不依賴執行環境時區 */
function makeOrderId(groupId, date, rand4) {
  var t = new Date(date.getTime() + 8 * 3600 * 1000);
  var ymd = String(t.getUTCFullYear()).slice(2) + pad2_(t.getUTCMonth() + 1) + pad2_(t.getUTCDate());
  var hms = pad2_(t.getUTCHours()) + pad2_(t.getUTCMinutes()) + pad2_(t.getUTCSeconds());
  return str_(groupId).toUpperCase() + '-' + ymd + '-' + hms + '-' + str_(rand4).toUpperCase();
}

function linesText(lines, field) {
  var parts = [];
  (lines || []).forEach(function (l) { if (l[field] > 0) parts.push(l.code + '×' + l[field]); });
  return parts.length ? parts.join('、') : '—';
}

/* ---------- 轉成試算表列 ---------- */
function orderToRows(order, group, groupItems, alloc, meta) {
  var byCol = {
    '訂單編號': meta.orderId, '團號': group.id, '送出時間': meta.createdAt,
    '暱稱': textCell_(order.nickname), '社群帳號': textCell_(order.account), '帳號鍵': textCell_(normalizeAccount(order.account)),
    '勾選題': order.check ? '是' : '',
    '申請明細': linesText(alloc.lines, 'requested'), '正取明細': linesText(alloc.lines, 'accepted'),
    '申請數': alloc.requested, '正取數': alloc.accepted, '金額': amountOf(alloc.lines, groupItems),
    '結果': alloc.result, '狀態': '', '團主備註': '', 'clientId': str_(order.clientId), '原始資料': JSON.stringify(order)
  };
  byCol["委託角色類型"] = textCell_((order.extra || {}).role);
  byCol["其他角色類型"] = textCell_((order.extra || {}).roleOther);
  byCol["設定圖連結"] = textCell_((order.extra || {}).setting);
  byCol["眉毛＋瞳色繡線＋頭髮理想色截圖連結"] = textCell_((order.extra || {}).colors);
  byCol["是否要腮紅、掛繩"] = textCell_((order.extra || {}).blush);
  byCol["髮片偏好"] = textCell_((order.extra || {}).hair);
  byCol["五官風格偏好"] = textCell_((order.extra || {}).face);
  byCol["是否要拍縫製途中照"] = textCell_((order.extra || {}).photo);
  byCol["備註區"] = textCell_((order.extra || {}).remark);
  byCol["門市名稱＋店號"] = textCell_((order.extra || {}).store);
  byCol["收件人本名"] = textCell_((order.extra || {}).recipient);
  byCol["手機號碼"] = textCell_((order.extra || {}).phone);
  var detailRows = alloc.lines.map(function (l) {
    var d = { '訂單編號': meta.orderId, '團號': group.id, '品項代碼': l.code, '品項名稱': l.name, '申請數': l.requested, '正取數': l.accepted };
    return DETAIL_COLS.map(function (k) { return d[k]; });
  });
  return { orderRow: ORDER_COLS.map(function (k) { return byCol[k]; }), detailRows: detailRows };
}

/* 由明細重算一張訂單的摘要（團主手改明細後、或重送時回傳原結果） */
function summarizeOrder(orderId, detailRows, groupItems) {
  var c = function (k) { return DETAIL_COLS.indexOf(k); };
  var lines = [];
  (detailRows || []).forEach(function (d) {
    if (plain_(d[c('訂單編號')]) !== orderId) return;
    lines.push({ code: plain_(d[c('品項代碼')]), name: plain_(d[c('品項名稱')]), requested: num_(d[c('申請數')]), accepted: num_(d[c('正取數')]) });
  });
  var requested = 0, accepted = 0;
  lines.forEach(function (l) { requested += l.requested; accepted += l.accepted; });
  return {
    requestedText: linesText(lines, 'requested'), acceptedText: linesText(lines, 'accepted'),
    requested: requested, accepted: accepted, amount: amountOf(lines, groupItems),
    result: resultOf(requested, accepted), lines: lines
  };
}

/* ---------- 統計 ---------- */
function buildStats(groups, items, orderRows, detailRows) {
  var out = [];
  var cancelled = cancelledSet_(orderRows);
  var gCol = ORDER_COLS.indexOf('團號'), idCol = ORDER_COLS.indexOf('訂單編號');
  (groups || []).forEach(function (g, gi) {
    if (gi > 0) out.push(['', '', '', '', '']);
    var groupItems = (items || []).filter(function (it) { return it.group === g.id; });
    var usage = itemUsage(g.id, groupItems, orderRows, detailRows);
    out.push(['【' + g.title + '】(' + g.id + ')', '名額', '已正取', '剩餘', '超出名額']);
    var amount = 0;
    groupItems.forEach(function (it) {
      var u = usage[it.code];
      out.push([it.code + ' ' + it.name, it.quota, u.taken, u.remaining, u.over > 0 ? u.over : '']);
      if (it.price != null) amount += it.price * u.taken;
    });
    var count = (orderRows || []).filter(function (r) {
      return plain_(r[gCol]) === g.id && !cancelled[plain_(r[idCol])];
    }).length;
    out.push(['訂單數', count, '', '', '']);
    out.push(['正取金額合計', amount, '', '', '']);
  });
  return out;
}

if (typeof module !== 'undefined') module.exports = {
  GROUP_COLS: GROUP_COLS, ITEM_COLS: ITEM_COLS, ORDER_COLS: ORDER_COLS, DETAIL_COLS: DETAIL_COLS,
  RESULT: RESULT, CANCELLED: CANCELLED, MAX_QTY: MAX_QTY,
  parseGroups: parseGroups, parseItems: parseItems, normalizeAccount: normalizeAccount, driveImageUrl: driveImageUrl,
  groupStatus: groupStatus, itemUsage: itemUsage, validateOrder: validateOrder, allocate: allocate,
  resultOf: resultOf, amountOf: amountOf, makeOrderId: makeOrderId, linesText: linesText,
  orderToRows: orderToRows, summarizeOrder: summarizeOrder, buildStats: buildStats, cellText_: cellText_
};
