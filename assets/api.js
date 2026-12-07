/* 後端呼叫。網址帶 ?mock=1 用瀏覽器內的假後端（判定規則同 rules.js）；
   ?mock=slow 送出延遲 3 秒（訂單先記下、回應才慢，模擬逾時）；&skew=毫秒 模擬手機時間比伺服器快；
   &confirm=1 讓 demo 團開啟送出前確認。
   ⚠️ 假後端的回傳格式（pub()、送單回應）必須跟 gas/Code.gs 的 publicGroup_、postLocked_ 一致。 */
var api = (function () {
  var params = new URLSearchParams(location.search);
  var mock = params.get('mock');
  var skew = Number(params.get('skew')) || 0;

  function call(url, opts) {
    return fetch(url, opts).then(function (r) { return r.json(); })
      .catch(function (e) { console.error('[GBF] network', e); return { ok: false, reason: 'network' }; });
  }

  var realApi = {
    list: function () { return call(API_URL + '?action=list'); },
    group: function (g) { return call(API_URL + '?action=group&g=' + encodeURIComponent(g)); },
    submit: function (order) {
      // text/plain 避免 CORS 預檢（Apps Script 不處理 OPTIONS）
      return call(API_URL, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: JSON.stringify(order) });
    }
  };

  /* ---------- 假後端 ---------- */
  var KEY = 'gbf-mock';
  var IMG = 'data:image/svg+xml;utf8,' + encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#f6e8e8"/>' +
    '<circle cx="200" cy="190" r="110" fill="#fff"/><text x="200" y="230" font-size="120" text-anchor="middle">🐰</text></svg>');
  function serverNow() { return Date.now() - skew; }
  function db() {
    var d;
    try { d = JSON.parse(localStorage.getItem(KEY)); } catch (e) { d = null; }
    if (!d) d = { orderRows: [], detailRows: [], soonAt: serverNow() + 5000 };
    return d;
  }
  function save(d) { try { localStorage.setItem(KEY, JSON.stringify(d)); } catch (e) {} }
  function groups(d) {
    return [
      { id: 'demo', title: '吉伊卡哇 一番賞（示範）', subtitle: 'ICHIBAN KUJI', icon: '🐹', openAt: new Date(serverNow() - 3600e3), closeAt: null,
        cap: 3, checkText: '是，我是第一次跟團', checkRequired: false, note: '付款方式於結單後私訊通知\n面交地點：台北車站', visible: true, confirm: params.get('confirm') === '1' },
      { id: 'soon', title: '受注預購（即將開放）', subtitle: 'PRE-ORDER', icon: '📦', openAt: new Date(d.soonAt), closeAt: null,
        cap: 0, checkText: '我已閱讀注意事項並同意', checkRequired: true, note: '', visible: true, confirm: false }
    ];
  }
  var ITEMS = [
    { group: 'demo', code: 'A', icon: '🎀', name: 'A賞 大娃娃', quota: 2, price: 350, image: '', maxPerOrder: 0, category: '預購商品' },
    { group: 'demo', code: 'B', icon: '🍙', name: 'B賞 吊飾', quota: 10, price: 350, image: '', maxPerOrder: 2, category: '現貨商品' },
    { group: 'demo', code: 'C', icon: '🐰', name: 'C賞 隨機小物', quota: 20, price: null, image: IMG, maxPerOrder: 0, category: '現貨商品' },
    { group: 'soon', code: 'P', icon: '📦', name: '預購 抱枕', quota: 999, price: 680, image: '', maxPerOrder: 0 }
  ];
  function pub(g, d) {
    var items = ITEMS.filter(function (it) { return it.group === g.id; });
    var usage = itemUsage(g.id, items, d.orderRows, d.detailRows);
    var left = 0; Object.keys(usage).forEach(function (k) { left += usage[k].remaining; });
    return {
      id: g.id, title: g.title, subtitle: g.subtitle, icon: g.icon, status: groupStatus(g, new Date(serverNow()), left),
      openAt: g.openAt.getTime(), closeAt: g.closeAt ? g.closeAt.getTime() : null, cap: g.cap,
      checkText: g.checkText, checkRequired: g.checkRequired, note: g.note, confirm: g.confirm,
      items: items.map(function (it) {
        return { code: it.code, icon: it.icon, name: it.name, quota: it.quota, price: it.price, image: it.image,
          maxPerOrder: it.maxPerOrder, category: it.category, taken: usage[it.code].taken, remaining: usage[it.code].remaining };
      })
    };
  }
  function later(v, ms) { return new Promise(function (r) { setTimeout(function () { r(v); }, ms); }); }

  var mockApi = {
    list: function () {
      var d = db(); save(d);
      var list = groups(d).map(function (g) { return pub(g, d); });
      return later({ ok: true, serverNow: serverNow(), groups: list }, 200);
    },
    group: function (id) {
      var d = db(); save(d);
      var g = groups(d).filter(function (x) { return x.id === id; })[0];
      if (!g) return later({ ok: false, reason: 'not_found' }, 200);
      var p = pub(g, d);
      return later({ ok: true, serverNow: serverNow(), group: p, items: p.items }, 200);
    },
    submit: function (order) {
      var d = db();
      var g = groups(d).filter(function (x) { return x.id === order.g; })[0];
      if (!g) return later({ ok: false, reason: 'not_found' }, 300);
      var items = ITEMS.filter(function (it) { return it.group === g.id; });
      var ci = ORDER_COLS.indexOf('clientId');
      var dup = d.orderRows.filter(function (r) { return r[ci] === order.clientId; })[0];
      var delay = mock === 'slow' ? 3000 : 400;
      if (dup) {
        var id0 = dup[0], s = summarizeOrder(id0, d.detailRows, items);
        console.log('[GBF mock] duplicate client=%s → %s', order.clientId, id0);
        return later({ ok: true, duplicate: true, orderId: id0, lines: s.lines, requested: s.requested, accepted: s.accepted,
          result: s.result, amount: s.amount, createdAt: dup[2] }, delay);
      }
      var p = pub(g, d);
      if (p.status === 'upcoming') return later({ ok: false, reason: 'not_open', serverNow: serverNow() }, 300);
      if (p.status === 'closed') return later({ ok: false, reason: 'closed', serverNow: serverNow() }, 300);
      var v = validateOrder(order, g, items);
      if (!v.ok) return later({ ok: false, reason: 'invalid', errors: v.errors }, 300);
      var alloc = allocate(order, g, items, d.orderRows, d.detailRows);
      var now = new Date(serverNow());
      var id = makeOrderId(g.id, now, Math.random().toString(36).slice(2, 6).padEnd(4, '0'));
      var rows = orderToRows(order, g, items, alloc, { orderId: id, createdAt: now.getTime() });
      d.orderRows.push(rows.orderRow);
      rows.detailRows.forEach(function (r) { d.detailRows.push(r); });
      save(d); // 先記下，回應才延遲：模擬「伺服器收到了但回應沒回來」
      console.log('[GBF mock] order %s req=%s acc=%s result=%s', id, alloc.requested, alloc.accepted, alloc.result);
      return later({ ok: true, duplicate: false, orderId: id, lines: alloc.lines, requested: alloc.requested, accepted: alloc.accepted,
        result: alloc.result, amount: amountOf(alloc.lines, items), createdAt: now.getTime() }, delay);
    }
  };

  return { mock: !!mock, api: mock ? mockApi : realApi };
})();
