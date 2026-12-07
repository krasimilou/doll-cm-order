/* 前端純函式：購物車、防重送 clientId、倒數格式。瀏覽器全域使用；Node 測試靠檔尾 module.exports。 */

var CART_MAX_QTY = 99;

function setQty(cart, code, qty, item) {
  var max = item && item.maxPerOrder > 0 ? item.maxPerOrder : CART_MAX_QTY;
  var q = Math.floor(Number(qty) || 0);
  var out = {};
  for (var k in cart) if (Object.prototype.hasOwnProperty.call(cart, k)) out[k] = cart[k];
  out[code] = Math.max(0, Math.min(max, q));
  return out;
}

function cartTotals(cart, items) {
  var count = 0, amount = 0, priced = true;
  (items || []).forEach(function (it) {
    var q = Number(cart[it.code]) || 0;
    if (q <= 0) return;
    count += q;
    if (it.price == null) priced = false; else amount += it.price * q;
  });
  return { count: count, amount: priced ? amount : null };
}

/* clientId 依團號存在 storage；只有在看到結果後才清掉，讓「逾時→重新整理→再送」仍是同一張單 */
var clientIdMemory_ = {};
function clientIdFor(store, g, gen) {
  var key = 'gbf-client-' + g;
  try {
    var v = store.getItem(key);
    if (v) return v;
    v = gen();
    store.setItem(key, v);
    return v;
  } catch (e) {
    if (!clientIdMemory_[key]) clientIdMemory_[key] = gen();
    return clientIdMemory_[key];
  }
}

function clearClientId(store, g) {
  var key = 'gbf-client-' + g;
  delete clientIdMemory_[key];
  try { store.removeItem(key); } catch (e) { /* storage 不可用時只清記憶體 */ }
}

function pad2c_(n) { return (n < 10 ? '0' : '') + n; }

/* 剩餘毫秒 → 倒數文字；無條件進位到秒，避免還沒到就顯示 00:00:00 */
function countdownParts(ms) {
  var total = Math.max(0, Math.ceil(Number(ms) / 1000) || 0);
  var d = Math.floor(total / 86400), h = Math.floor(total % 86400 / 3600), m = Math.floor(total % 3600 / 60), s = total % 60;
  var hms = pad2c_(h) + ':' + pad2c_(m) + ':' + pad2c_(s);
  return { d: d, h: h, m: m, s: s, text: d > 0 ? d + ' 天 ' + hms : hms };
}

/* 依「分類」分段：分類依第一次出現的順序，同分類的品項放在一起。沒有任何分類時只有一段（標題空白） */
function sectionsOf(items) {
  var order = [], map = {};
  (items || []).forEach(function (it) {
    var key = 'k' + (it.category || '');
    if (!map[key]) { map[key] = { category: it.category || '', items: [] }; order.push(key); }
    map[key].items.push(it);
  });
  return order.map(function (k) { return map[k]; });
}

/* 送出前確認用：只列有選的品項，分段小計＋總計；任一品項沒有單價時，對應的小計／總計為 null */
function orderSummary(cart, items) {
  var count = 0, amount = 0;
  var sections = [];
  sectionsOf(items).forEach(function (sec) {
    var lines = [], sub = 0;
    sec.items.forEach(function (it) {
      var q = Number(cart[it.code]) || 0;
      if (q <= 0) return;
      var st = it.price == null ? null : it.price * q;
      lines.push({ code: it.code, name: it.name, price: it.price, qty: q, subtotal: st });
      count += q;
      sub = (sub == null || st == null) ? null : sub + st;
      amount = (amount == null || st == null) ? null : amount + st;
    });
    if (lines.length) sections.push({ category: sec.category, lines: lines, subtotal: sub });
  });
  return { sections: sections, count: count, amount: amount };
}

/* 結果卡用：伺服器回傳的 lines（申請／正取）配上品項的單價與分類。小計＝單價×正取；
   品項已不在清單（團主刪掉）時排在最後、沒有單價 */
function resultSections(lines, items) {
  var byCode = {};
  (lines || []).forEach(function (l) { byCode[l.code] = l; });
  var known = (items || []).filter(function (it) { return byCode[it.code]; });
  var sections = sectionsOf(known).map(function (sec) {
    return { category: sec.category, lines: sec.items.map(function (it) {
      var l = byCode[it.code];
      delete byCode[it.code];
      return { code: it.code, name: it.name || l.name, price: it.price, requested: l.requested, accepted: l.accepted,
        subtotal: it.price == null ? null : it.price * l.accepted };
    }) };
  });
  var rest = (lines || []).filter(function (l) { return byCode[l.code]; }).map(function (l) {
    return { code: l.code, name: l.name || l.code, price: null, requested: l.requested, accepted: l.accepted, subtotal: null };
  });
  if (rest.length) sections.push({ category: sections.length && sections[0].category ? '其他' : '', lines: rest });
  return sections;
}

if (typeof module !== 'undefined') module.exports = {
  setQty: setQty, cartTotals: cartTotals, clientIdFor: clientIdFor, clearClientId: clearClientId, countdownParts: countdownParts,
  sectionsOf: sectionsOf, orderSummary: orderSummary, resultSections: resultSections
};
