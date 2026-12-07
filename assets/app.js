/* 頁面渲染與互動。依賴 config.js、rules.js、cart.js、api.js（皆為全域，載入順序見 index.html）。

   畫面（show() 切換）：loading → home（沒有 ?g=，團列表）／group（?g=團號）／notfound／nobackend（沒填 API_URL）

   團頁流程：
     loadGroup() 向後台取團與品項 → render()
     tick() 每秒執行：
       upcoming：大字倒數；倒數到 0 再問後台一次（後台說還沒開就 1 秒後再問）
       open/full：每 15 秒重抓名額（分頁在背景時暫停）；過了截止時間就重抓
     按送出 onSubmit()：前端先驗證 → group.confirm 為真時開確認視窗 openConfirm()，否則直接 send()
     send()：送單 → 成功 showResult() 顯示結果卡並清掉 clientId；失敗依 reason 顯示訊息

   state 欄位：
     group / items   後台最新的團與品項（items 含 taken、remaining）
     offset          伺服器時間 − 手機時間（毫秒），倒數一律用 serverNow()
     cart            { 品項代碼: 數量 }
     submitting      送出中（鎖住表單、不輪詢）
     refreshing      正在 loadGroup()，避免重複呼叫
     retryAt         下次允許重抓的時間；lastPoll 上次抓的時間
     built           下單區 DOM 已建立（之後只更新狀態，不重建，避免清掉買家輸入）
     pending         確認視窗中等待確認的訂單（確認後設 null，連點只送一次）
     sentOrder       最後送出的訂單，結果卡顯示暱稱、帳號用

   額滿、＋停用、剩餘名額都只是給買家看的；真正判定在後台 allocate()。log 一律 [GBF] 開頭。 */
(function () {
  var $ = function (s, root) { return (root || document).querySelector(s); };
  var $$ = function (s, root) { return Array.prototype.slice.call((root || document).querySelectorAll(s)); };
  var params = new URLSearchParams(location.search);
  var svc = api.api;
  var gid = (params.get('g') || '').trim();

  var STATUS_TEXT = { upcoming: '即將開放', open: '開放中', full: '已額滿', closed: '已截止' };
  var ERR_TEXT = {
    nickname: '請填寫暱稱', account: '請填寫社群帳號', items_empty: '請至少選擇一項商品',
    check: '請勾選這一項', qty: '數量超過每單上限', unknown: '品項已不存在，請重新整理'
  };

  var state = { group: null, items: [], offset: 0, cart: {}, submitting: false, refreshing: false, retryAt: 0, lastPoll: 0, built: false };

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function show(id) {
    ['loading', 'home', 'group', 'notfound', 'nobackend'].forEach(function (x) { $('#' + x).hidden = x !== id; });
  }
  function serverNow() { return Date.now() + state.offset; }
  function fmtTime(ms) {
    return new Date(ms).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
  }
  function fmtShort(ms) {
    return new Date(ms).toLocaleString('zh-TW', { timeZone: 'Asia/Taipei', hour12: false, month: 'numeric', day: 'numeric', weekday: 'short', hour: '2-digit', minute: '2-digit' });
  }
  function withMock(url) {
    var m = params.get('mock'), sk = params.get('skew');
    return url + (m ? (url.indexOf('?') < 0 ? '?' : '&') + 'mock=' + encodeURIComponent(m) : '') + (sk ? '&skew=' + encodeURIComponent(sk) : '');
  }
  function uuid() {
    return (window.crypto && crypto.randomUUID) ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2);
  }
  function thumbHtml(it) {
    return it.image
      ? '<button type="button" class="thumb" data-zoom="' + esc(it.image) + '" data-alt="' + esc(it.name) + '" style="background:center/cover no-repeat url(&quot;' + esc(it.image) + '&quot;)" aria-label="放大看 ' + esc(it.name) + '"></button>'
      : '<span class="thumb-emoji" aria-hidden="true">' + esc(it.icon || '🎁') + '</span>';
  }
  /* 縮圖＋「額滿」標籤（額滿時由 .full / .soldout 顯示） */
  function thumbBox(it) { return '<span class="thumb-wrap">' + thumbHtml(it) + '<span class="soldout-tag" aria-hidden="true">額滿</span></span>'; }
  function priceText(it) { return it.price == null ? '' : ' <span class="price">$' + esc(it.price) + '</span>'; }
  /* 品項依「分類」分段；整團都沒填分類時不顯示段落標題 */
  function sectioned(itemHtml) {
    var secs = sectionsOf(state.items);
    var titled = secs.some(function (x) { return x.category; });
    return secs.map(function (x) {
      return (titled ? '<h3 class="sec-title">' + esc(x.category || '其他') + '</h3>' : '') + x.items.map(itemHtml).join('');
    }).join('');
  }

  /* ---------- 首頁 ---------- */
  function loadHome() {
    svc.list().then(function (res) {
      if (!res.ok) { console.warn('[GBF] list fail', res); $('#home-empty').hidden = false; show('home'); return; }
      var groups = res.groups || [];
      $('#home-list').innerHTML = groups.map(function (g) {
        var when = g.status === 'upcoming' ? fmtShort(g.openAt) + ' 開放' : (g.closeAt ? fmtShort(g.closeAt) + ' 截止' : '');
        return '<a class="home-item" href="' + esc(withMock('?g=' + encodeURIComponent(g.id))) + '" data-g="' + esc(g.id) + '">' +
          '<span class="hero-icon">' + esc('🧸') + '</span><span><b>' + esc("前往填寫表單") + '</b>' +
          '<span class="badge">' + esc(STATUS_TEXT[g.status] || '') + '</span> <span class="muted small">' + esc(when) + '</span></span></a>';
      }).join('');
      $('#home-empty').hidden = groups.length > 0;
      console.log('[GBF] home groups=%s', groups.map(function (g) { return g.id + ':' + g.status; }).join(','));
      show('home');
    });
  }

  /* ---------- 團頁 ---------- */
  function loadGroup() {
    state.refreshing = true;
    var t0 = Date.now();
    return svc.group(gid).then(function (res) {
      state.refreshing = false;
      if (!res.ok) {
        if (res.reason === 'not_found') { show('notfound'); return; }
        console.warn('[GBF] group load fail', res);
        if (!state.group) { $('#loading').textContent = '載入失敗，請重新整理'; }
        return;
      }
      state.offset = res.serverNow - Math.round((t0 + Date.now()) / 2);
      state.group = res.group;
      var wasOut = {}; (state.items || []).forEach(function (i) { wasOut[i.code] = i.remaining <= 0; });
      state.items = res.items;
      if (state.items.length !== 1) { show('loading'); $('#loading').textContent = '委託品項設定異常，請聯絡糸結作坊。'; state.group = null; return; }
      res.items.forEach(function (i) { var o = i.remaining <= 0; if (wasOut[i.code] !== undefined && wasOut[i.code] !== o) console.log('[GBF] item %s soldout=%s remaining=%s', i.code, o, i.remaining); });
      state.lastPoll = Date.now();
      console.log('[GBF] status=%s offset=%sms items=%s', res.group.status, state.offset,
        res.items.map(function (i) { return i.code + ':' + i.taken + '/' + i.quota; }).join(','));
      render();
      show('group');
    });
  }

  function render() {
    var g = state.group;
    document.title = g.title + '｜瓦娃委託';
    $('#g-icon').textContent = '🧸';
    $('#g-title').textContent = '瓦娃委託填單處';
    $('#g-subtitle').textContent = g.subtitle || '';
    $('#g-subtitle').hidden = !g.subtitle;
    $('#g-badge').textContent = STATUS_TEXT[g.status] || '';
    $('#g-cap').textContent = '不限制每人委託隻數，只要求設定資料清楚。';
    $('#g-note').textContent = g.note || '';
    $('#g-note').hidden = !g.note;
    renderQuota();
    if (!state.built) buildCart();
    renderCart();
    renderLock();
    tick();
  }

  function renderQuota() {
    var it = state.items[0];
    if (!it) { $('#quota-list').textContent = '尚未設定名額'; return; }
    var pct = it.quota > 0 ? Math.min(100, Math.round(it.taken / it.quota * 100)) : 0;
    $('#quota-list').innerHTML = '<div class="quota"><span class="thumb-emoji">🧸</span><div class="quota-main"><div class="quota-top"><span class="quota-name">尚可委託的瓦娃隻數</span></div><div class="bar" aria-hidden="true"><span style="width:' + pct + '%"></span></div><div class="quota-left">剩餘 ' + it.remaining + ' 隻</div></div></div>';
  }

  function buildCart() {
    state.built = true;
    var it = state.items[0];
    $('#cart-list').innerHTML = '<div class="cart-item" data-code="' + esc(it.code) + '"><div class="cart-info"><b>本次委託隻數 *</b><span class="cart-warn" hidden>已額滿</span><p class="err" data-err="qty_' + esc(it.code) + '"></p></div><div class="stepper"><button type="button" data-step="-1" aria-label="減少隻數">－</button><output aria-live="polite">0</output><button type="button" data-step="1" aria-label="增加隻數">＋</button></div></div>';
    $('#check-wrap').hidden = true;
  }

  function itemOf(code) { return state.items.filter(function (i) { return i.code === code; })[0]; }

  function renderCart() {
    $$('.cart-item').forEach(function (el) {
      var it = itemOf(el.dataset.code);
      if (!it) return;
      var q = state.cart[it.code] || 0;
      el.querySelector('output').textContent = q;
      el.querySelector('[data-step="-1"]').disabled = q <= 0;
      var soldOut = it.remaining <= 0;
      // 額滿停用 ＋；額滿前已選的數量保留，可用 － 移除（送出時伺服器仍依名額判定）
      el.querySelector('[data-step="1"]').disabled = soldOut || (it.maxPerOrder > 0 ? q >= it.maxPerOrder : q >= CART_MAX_QTY);
      el.classList.toggle('soldout', soldOut);
      var warn = el.querySelector('.cart-warn');
      warn.hidden = !soldOut;
      warn.textContent = soldOut && q > 0 ? '額滿，已額滿：送出將不會正取，請按 － 移除' : '額滿，已額滿';
    });
    var t = cartTotals(state.cart, state.items);
    $('#totals').innerHTML = '合計 <b>' + t.count + '</b> 個' + (t.amount != null && t.count > 0 ? '，預估 <b>$' + t.amount + '</b>' : '');
  }

  function renderLock() {
    var s = state.group.status;
    var open = s === 'open';
    $('#order-fields').hidden = s === 'full';
    $('#order-fields').disabled = !open || state.submitting;
    $('#cart-list').parentElement.hidden = s === 'full' || !$('#result').hidden;
    $$('#cart-list button').forEach(function(b){if(!open || state.submitting || !$('#result').hidden) b.disabled=true;});
    var lock = $('#form-lock');
    lock.hidden = open;
    lock.textContent = s === 'upcoming' ? '還沒開放，倒數結束後就可以填寫 ⏳' : s === 'full' ? '本次委託名額已滿，感謝支持！' : '本次委託已關閉';
  }

  /* 每秒：倒數、到點重抓、開放期間定時更新名額 */
  function tick() {
    var g = state.group;
    if (!g) return;
    var big = $('#g-big'), sub = $('#g-sub');
    big.classList.toggle('open', g.status === 'open');
    if (g.status === 'upcoming') {
      var left = g.openAt - serverNow();
      big.textContent = countdownParts(left).text;
      sub.textContent = '距離開放還有（' + fmtShort(g.openAt) + ' 開放，台灣時間）';
      if (left <= 0 && !state.refreshing && Date.now() >= state.retryAt) {
        console.log('[GBF] countdown reached 0, confirming with server');
        state.retryAt = Date.now() + 1000; // 伺服器仍說未開放時，1 秒後再問（搶單時每秒都重要）
        loadGroup();
      }
    } else if (g.status === 'open' || g.status === 'full') {
      big.textContent = g.status === 'full' ? 'FULL' : 'OPEN';
      sub.textContent = g.status === 'full' ? '本次委託名額已滿' : g.closeAt ? fmtShort(g.closeAt) + ' 截止（台灣時間）' : '登記開放中';
      if (g.closeAt && serverNow() > g.closeAt && !state.refreshing && Date.now() >= state.retryAt) {
        state.retryAt = Date.now() + 3000;
        loadGroup();
      } else if (!document.hidden && !state.refreshing && !state.submitting && Date.now() - state.lastPoll >= 15000) {
        loadGroup();
      }
    } else {
      big.textContent = 'CLOSED';
      sub.textContent = '本團已截止';
    }
  }

  /* ---------- 送出 ---------- */
  function clearErrors() {
    $$('[data-err]').forEach(function (el) { el.textContent = ''; var f = el.closest('.field'); if (f) f.classList.remove('has-err'); });
    $('#submit-err').textContent = '';
  }
  function showErrors(codes) {
    clearErrors();
    var first = null;
    codes.forEach(function (c) {
      if (!/^[A-Za-z0-9_-]+$/.test(c)) return;
      var el = $('[data-err="' + c + '"]');
      var key = c.replace(/_.*$/, '');
      if (!el) { $('#submit-err').textContent = ERR_TEXT[key] || ERR_TEXT[c] || '請檢查填寫內容'; return; }
      el.textContent = ERR_TEXT[c] || ERR_TEXT[key] || '請確認此欄已正確填寫';
      var f = el.closest('.field'); if (f) f.classList.add('has-err');
      if (!first) first = el;
    });
    if (first) { var input = first.closest('.field') && first.closest('.field').querySelector('input'); (input || first).scrollIntoView({ behavior: 'smooth', block: 'center' }); if (input) input.focus({ preventScroll: true }); }
  }

  function buildOrder() {
    var items = {};
    Object.keys(state.cart).forEach(function (k) { if (state.cart[k] > 0) items[k] = state.cart[k]; });
    return {
      g: gid, clientId: clientIdFor(localStorage, gid, uuid),
      nickname: $('#f-nick').value.trim(), account: $('#f-account').value.trim(),
      check: sessionStorage.getItem('itosubi-guide:'+gid) === 'yes', items: items, extra: {role: (($('input[name="role"]:checked') || {}).value || ''),roleOther: $('#f-roleOther').value.trim(),setting: $('#f-setting').value.trim(),blush: (($('input[name="blush"]:checked') || {}).value || ''),hair: (($('input[name="hair"]:checked') || {}).value || ''),face: (($('input[name="face"]:checked') || {}).value || ''),photo: (($('input[name="photo"]:checked') || {}).value || ''),remark: $('#f-remark').value.trim(),store: $('#f-store').value.trim(),recipient: $('#f-recipient').value.trim(),phone: $('#f-phone').value.trim()}
    };
  }

  function onSubmit(e) {
    e.preventDefault();
    if (state.submitting || state.group.status !== 'open') return;
    var order = buildOrder();
    var v = validateOrder(order, state.group, state.items);
    if (!v.ok) { console.log('[GBF] validate fail', v.errors); showErrors(v.errors); return; }
    clearErrors();
    // 委託採直接送出，避免確認視窗延誤搶單。
    send(order);
  }

  /* 送出前確認：列出品項、分類小計、預估總金額；按「確認送出」才真的送 */
  function money(v) { return v == null ? '—' : '$' + v; }
  function openConfirm(order) {
    var sum = orderSummary(order.items, state.items);
    var titled = sum.sections.some(function (x) { return x.category; });
    var html = '<dl class="r-list"><dt>暱稱</dt><dd>' + esc(order.nickname) + '</dd><dt>社群帳號</dt><dd>' + esc(order.account) + '</dd></dl>';
    sum.sections.forEach(function (sec) {
      if (titled) html += '<h3 class="sec-title">' + esc(sec.category || '其他') + '</h3>';
      html += '<table class="r-lines"><tr><th>品項</th><th>單價</th><th>數量</th><th>小計</th></tr>' + sec.lines.map(function (l) {
        return '<tr><td>' + esc(l.name) + '</td><td>' + money(l.price) + '</td><td>' + l.qty + '</td><td>' + money(l.subtotal) + '</td></tr>';
      }).join('') + (titled && sum.sections.length > 1 ? '<tr class="sub"><td colspan="3">' + esc(sec.category || '其他') + ' 小計</td><td>' + money(sec.subtotal) + '</td></tr>' : '') + '</table>';
    });
    html += '<p class="c-total">共 <b>' + sum.count + '</b> 個' + (sum.amount != null ? '，預估總金額 <b>$' + sum.amount + '</b>' : '') + '</p>';
    $('#confirm-body').innerHTML = html;
    state.pending = order;
    console.log('[GBF] confirm open client=%s count=%s amount=%s', order.clientId, sum.count, sum.amount);
    var d = $('#confirm');
    if (d.showModal) d.showModal(); else d.setAttribute('open', '');
  }
  function closeConfirm() { var d = $('#confirm'); if (d.open) { if (d.close) d.close(); else d.removeAttribute('open'); } }

  function send(order) {
    $('#retry-btn').hidden = true;
    state.sentOrder = order; // 結果卡顯示暱稱、帳號用
    state.submitting = true;
    var btn = $('#submit-btn');
    btn.disabled = true; btn.textContent = '送出中…';
    console.log('[GBF] submit client=%s items=%s', order.clientId, JSON.stringify(order.items));
    svc.submit(order).then(function (res) {
      state.submitting = false;
      btn.disabled = false; btn.textContent = '提交後一週內會發送私噗，感謝委託！';
      if (res.ok) {
        console.log('[GBF] submit ok id=%s req=%s acc=%s result=%s dup=%s', res.orderId, res.requested, res.accepted, res.result, res.duplicate);
        showResult(res);
        clearClientId(localStorage, gid); // 看到結果後才換新單號
        loadGroup();
        return;
      }
      console.warn('[GBF] submit fail reason=%s errors=%s', res.reason, res.errors);
      if (res.reason === 'invalid') { showErrors(res.errors || []); return; }
      if (res.reason === 'not_open' || res.reason === 'closed' || res.reason === 'full') {
        $('#submit-err').textContent = res.reason === 'not_open' ? '還沒到開放時間喔，請等倒數結束' : res.reason === 'full' ? '本次名額已滿，未取得委託名額。' : '本次委託已關閉';
        if(res.reason === 'full') { $('#order-form').hidden=true; $('#result').hidden=false; $('#r-title').textContent='本次名額已滿'; $('#r-list').innerHTML=''; $('#r-lines').innerHTML=''; $('#r-note').textContent='本次未取得委託名額。'; $('#again-btn').hidden=true; }
        loadGroup(); return;
      }
      if (res.reason === 'not_found') { show('notfound'); return; }
      $('#submit-err').textContent = '目前人多或連線不穩，請重試原單（不會重複下單）';
      $('#retry-btn').hidden = false;
      renderLock();
    });
    renderLock();
  }

  function showResult(r) {
    var cls = r.result === RESULT.all ? 'ok' : r.result === RESULT.part ? 'part' : 'none';
    var box = $('#result');
    box.className = 'card result ' + cls;
    $('#r-title').textContent = r.result === RESULT.all ? '🧵 委託登記成功（全數正取）' : r.result === RESULT.part ? '🧵 委託登記成功（部分正取）' : '登記完成（未錄取）';
    var o = state.sentOrder || {};
    var rows = [['訂單編號', r.orderId], ['暱稱', o.nickname || ''], ['社群帳號', o.account || ''],
      ['申請數量', r.requested + ' 隻'], ['正取數量', r.accepted + ' 隻'],
      ['未接受數量', (r.requested - r.accepted) + ' 隻'], ['狀態', r.result], ['送出時間', fmtTime(r.createdAt)]];
    $('#r-list').innerHTML = rows.map(function (x) { return '<dt>' + esc(x[0]) + '</dt><dd>' + esc(x[1]) + '</dd>'; }).join('');
    // 訂單明細：依分類分段，小計只算正取
    var secs = resultSections(r.lines, state.items);
    var titled = secs.some(function (x) { return x.category; });
    var html = '<tr><th>品項</th><th>單價</th><th>申請</th><th>正取</th><th>小計</th></tr>';
    secs.forEach(function (sec) {
      if (titled) html += '<tr class="sec-row"><td colspan="5">【' + esc(sec.category || '其他') + '】</td></tr>';
      html += sec.lines.map(function (l) {
        return '<tr' + (l.accepted < l.requested ? ' class="short"' : '') + '><td>' + esc(l.name) + '</td><td>' + money(l.price) + '</td><td>' +
          l.requested + '</td><td>' + l.accepted + '</td><td>' + money(l.subtotal) + '</td></tr>';
      }).join('');
    });
    var hasAmount = r.amount !== '' && r.amount != null;
    if (hasAmount) html += '<tr class="total"><td colspan="4">正取金額合計</td><td>$' + esc(r.amount) + '</td></tr>';
    $('#r-lines').innerHTML = '';
    $('#r-note').textContent = r.result === RESULT.part ? '超出本期名額的部分將另行私噗確認後續工期。' : '將於一週內發送私噗，確認委託內容及報價。';
    $('#again-btn').hidden = false;
    console.log('[GBF] result card id=%s sections=%s amount=%s', r.orderId, secs.map(function (x) { return x.category + ':' + x.lines.length; }).join(','), hasAmount ? r.amount : '-');
    $('#order-form').hidden = true;
    box.hidden = false;
    renderLock();
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    box.focus({ preventScroll: true });
  }

  function again() {
    state.cart = {};
    $('#order-form').reset();
    $('#field-roleOther').hidden = true;
    $('#f-check').checked = true;
    clearErrors();
    renderCart();
    $('#result').hidden = true;
    renderLock();
    $('#order-form').hidden = false;
    $('#order-form').scrollIntoView({ behavior: 'smooth', block: 'start' });
    console.log('[GBF] new order (client id reset)');
  }

  /* ---------- 事件 ---------- */
  function bind() {
    $('#retry-btn').addEventListener('click',function(){if(!state.submitting && state.sentOrder) send(state.sentOrder);});
    $('#field-roleOther').hidden = true;
    $$('input[name=role]').forEach(function(el){el.addEventListener('change',function(){ $('#field-roleOther').hidden = el.value !== '其他'; });});
    $('#cart-list').addEventListener('click', function (e) {
      var b = e.target.closest('[data-step]');
      if (!b || !state.group || state.group.status !== 'open' || state.submitting || !$('#result').hidden) return;
      var code = b.closest('.cart-item').dataset.code;
      state.cart = setQty(state.cart, code, (state.cart[code] || 0) + Number(b.dataset.step), itemOf(code));
      var err = $('[data-err="qty_' + code + '"]'); if (err) err.textContent = '';
      $('[data-err="items_empty"]').textContent = '';
      renderCart();
    });
    $('#f-nick').addEventListener('input', function () { $('[data-err="nickname"]').textContent = ''; });
    $('#f-account').addEventListener('input', function () { $('[data-err="account"]').textContent = ''; });
    $('#f-check').addEventListener('change', function () { $('[data-err="check"]').textContent = ''; });
    $('#order-form').addEventListener('submit', onSubmit);
    $('#again-btn').addEventListener('click', again);
    document.addEventListener('click', function (e) {
      var t = e.target.closest('[data-zoom]');
      if (!t) return;
      var d = $('#zoom');
      $('#zoom-img').src = t.dataset.zoom;
      $('#zoom-img').alt = t.dataset.alt || '';
      if (d.showModal) d.showModal(); else d.setAttribute('open', '');
    });
    $('#zoom-close').addEventListener('click', function () { $('#zoom').close(); });
    $('#confirm-ok').addEventListener('click', function () {
      var o = state.pending;
      state.pending = null; // 連點只送一次
      closeConfirm();
      if (o && !state.submitting) { console.log('[GBF] confirm ok client=%s', o.clientId); send(o); }
    });
    $('#confirm-back').addEventListener('click', function () { state.pending = null; closeConfirm(); console.log('[GBF] confirm back'); });
    $('#confirm').addEventListener('close', function () { state.pending = null; });
    $('#zoom').addEventListener('click', function (e) { if (e.target === this) this.close(); });
    document.addEventListener('visibilitychange', function () { if (!document.hidden && state.group) tick(); });
  }

  function init() {
    if(api.mock){var notice=document.createElement('p');notice.className='note center';notice.textContent='測試模式：資料僅存於此瀏覽器，請勿填真實個資。';document.querySelector('main').prepend(notice);}
    if (!api.mock && !(typeof API_URL !== 'undefined' && API_URL)) { show('nobackend'); return; }
    $('#home-link').href = withMock('./');
    if (!gid || sessionStorage.getItem('itosubi-guide:'+gid) !== 'yes') {
      $('#guide-alt').addEventListener('click', function(){var frame=$('#guide-content iframe'); var alt='https://helpless-stingray.super.site/'; frame.src=frame.src===alt?'https://educated-circle-3af.notion.site/ebd//3b7561329ebb807db4b9ef7188a344dd':alt; $('#guide-agree').checked=false;});
      loadHome();
      $('#home-list').addEventListener('click', function(e) {
        var a=e.target.closest('[data-g]'); if(!a)return;
        if (!$('#guide-agree').checked) { e.preventDefault(); alert('請先閱讀並勾選同意委託說明。'); return; }
        sessionStorage.setItem('itosubi-guide:'+a.dataset.g,'yes');
      });
      return;
    }
    bind();
    loadGroup();
    setInterval(tick, 1000);
  }

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init); else init();
})();
