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

  var STATUS_TEXT = { upcoming: '距離開放', open: '受理中', full: '已滿額', closed: '已截止' };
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
  var homeGroups = [], homeBusy = false, homePoll = 0;
  function statusLabel(g) {
    return g.status === 'upcoming' ? '距離開放 ' + countdownParts(Math.max(0, g.openAt - serverNow())).text : (STATUS_TEXT[g.status] || '已截止');
  }
  var homeMode = 'loading';
  function renderHomeStatus() {
    var el = $('#h-status');
    if (!el) return;
    var g = homeGroups.find(function(g){return g.status === 'open';}) || homeGroups.find(function(g){return g.status === 'upcoming';});
    if (homeMode === 'active' && g) {
      el.textContent = statusLabel(g);
      el.dataset.status = g.status;
    } else {
      el.textContent = ({full:'已滿額',empty:'暫無委託',error:'載入失敗',loading:'載入中…'})[homeMode] || '暫無委託';
      el.dataset.status = homeMode;
    }
  }
  function updateHomeClock() {
    renderHomeStatus();
    homeGroups.forEach(function(g) {
      var el = document.getElementById('home-status-' + g.id);
      if (el) el.textContent = statusLabel(g);
    });
    if (!document.hidden && !homeBusy && Date.now() - homePoll >= (homeGroups.some(function(g){return g.status === 'upcoming' && g.openAt <= serverNow();}) ? 1000 : 15000)) loadHome();
  }
  function setHomeView(mode) {
    homeMode = mode;
    renderHomeStatus();
    var guide = $('#home-guide');
    var frame = $('#guide-content iframe');
    guide.hidden = mode !== 'active';
    $('#home-full').hidden = mode !== 'full';
    $('#home-empty').hidden = mode !== 'empty';
    $('#home-error').hidden = mode !== 'error';
    if (mode === 'active') {
      if (!frame.hasAttribute('src')) frame.setAttribute('src', frame.dataset.src);
    } else {
      frame.removeAttribute('src');
      $('#guide-agree').checked = false;
    }
    show('home');
  }
  function loadHome() {
    if (homeBusy) return;
    homeBusy = true;
    var t0 = Date.now();
    svc.list().then(function (res) {
      if (!res.ok) { homeGroups = []; setHomeView('error'); return; }
      if (Number.isFinite(res.serverNow)) state.offset = res.serverNow - Math.round((t0 + Date.now()) / 2);
      homeGroups = res.groups || [];
      $('#home-list').innerHTML = homeGroups.map(function (g) {
        var enabled = g.status === 'upcoming' || g.status === 'open';
        var start = enabled ? '<a class="home-item commission-entry" href="' + esc(withMock('?g=' + encodeURIComponent(g.id))) + '" data-g="' + esc(g.id) + '">' : '<div class="home-item commission-entry unavailable" aria-disabled="true">';
        return start + '<span class="entry-copy"><b>' + (enabled ? '前往填寫表單' : '本期委託已滿額') + '</b><span class="entry-status" id="home-status-' + esc(g.id) + '" data-status="' + esc(g.status) + '">' + esc(statusLabel(g)) + '</span></span><span aria-hidden="true">' + (enabled ? '→' : '🔒') + '</span>' + (enabled ? '</a>' : '</div>');
      }).join('');
      var active = homeGroups.some(function(g) { return g.status === 'upcoming' || g.status === 'open'; });
      var full = homeGroups.length > 0 && homeGroups.every(function(g) { return g.status === 'full'; });
      setHomeView(active ? 'active' : full ? 'full' : 'empty');
    }).catch(function(e){ console.warn('[GBF] home refresh failed', e); homeGroups = []; setHomeView('error'); }).finally(function(){homeBusy=false;homePoll=Date.now();});
  }

  /* ---------- 團頁 ---------- */
  function loadGroup() {
    state.refreshing = true;
    var resultAtStart = state.resultAll && !$('#result').hidden;
    var t0 = Date.now();
    return svc.group(gid).then(function (res) {
      state.refreshing = false;
      if (!res.ok) {
        if (!$('#result').hidden) { $('#result-home').hidden = true; return; }
        if (res.reason === 'not_found') { show('notfound'); return; }
        console.warn('[GBF] group load fail', res);
        if (!state.group) { $('#loading').textContent = '載入失敗，請重新整理'; }
        return;
      }
      state.offset = res.serverNow - Math.round((t0 + Date.now()) / 2);
      state.group = res.group;
      var wasOut = {}; (state.items || []).forEach(function (i) { wasOut[i.code] = i.remaining <= 0; });
      state.items = res.items;
      if (resultAtStart) updateResultAvailability(res);
      if (state.items.length !== 1) { show('loading'); $('#loading').textContent = '委託品項設定異常，請聯絡糸結作坊。'; state.group = null; return; }
      res.items.forEach(function (i) { var o = i.remaining <= 0; if (wasOut[i.code] !== undefined && wasOut[i.code] !== o) console.log('[GBF] item %s soldout=%s remaining=%s', i.code, o, i.remaining); });
      state.lastPoll = Date.now();
      console.log('[GBF] status=%s offset=%sms items=%s', res.group.status, state.offset,
        res.items.map(function (i) { return i.code + ':' + i.taken + '/' + i.quota; }).join(','));
      render();
      show('group');
    }).catch(function(e) {
      state.refreshing = false;
      if (!$('#result').hidden) $('#result-home').hidden = true;
      else if (!state.group) $('#loading').textContent = '載入失敗，請重新整理';
      console.warn('[GBF] group refresh failed', e);
    });
  }

  function render() {
    var g = state.group;
    document.title = g.title + '｜瓦娃委託';
    $('#g-cap').textContent = '每人可委託複數，資料務必清楚羅列。\n合併填單不代表安排於同一工期製作。 正取委託將依實際製作情況安排於當期或下一工期；未正取者不保留名額。';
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
    var total = Number(it.quota) || 0;
    var remaining = Number(it.remaining);
    if (!Number.isFinite(remaining)) remaining = total - (Number(it.taken) || 0);
    var pct = total > 0 ? Math.max(0, Math.min(100, remaining / total * 100)) : 0;
    var level = pct === 0 ? 'empty' : pct <= 25 ? 'low' : pct <= 50 ? 'medium' : 'enough';
    var status = {empty:'已額滿',low:'即將額滿',medium:'名額有限',enough:'名額充足'}[level];
    $('#quota-list').innerHTML = '<div class="quota quota-' + level + '"><div class="quota-main"><div class="quota-top"><span class="quota-name">委託額度</span><span class="quota-status">' + status + '</span></div><div class="bar" aria-hidden="true"><span style="width:' + pct + '%"></span></div></div></div>';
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
      warn.textContent = soldOut && q > 0 ? '本期委託名額已滿' : '本期委託名額已滿';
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
    lock.textContent = s === 'upcoming' ? '開放前 10 分內請刷新頁面，倒數結束約 5 秒內自動開放，無需重整。' : s === 'full' ? '本次委託已滿額，感謝支持！' : '本次委託已關閉';
  }

  /* 每秒：倒數、到點重抓、開放期間定時更新名額 */
  function tick() {
    var g = state.group;
    if (!g) return;
    var statusEl = $('#g-status');
    statusEl.textContent = statusLabel(g);
    statusEl.dataset.status = g.status;
    if (g.status === 'upcoming') {
      var left = g.openAt - serverNow();
     if (left <= 0) {
  // 倒數到 0：先依校正後的伺服器時間立即開放前端
  g.status = 'open';

  console.log('[GBF] countdown reached 0, opening locally');

  // 立即解除表單鎖定
  renderLock();

  // 立即更新上方狀態
  statusEl.textContent = statusLabel(g);
  statusEl.dataset.status = 'open';

  // 同時背景向 Apps Script 重新確認最新狀態與名額
  if (!state.refreshing && Date.now() >= state.retryAt) {
    state.retryAt = Date.now() + 1000;
    loadGroup();
  }

  return;
}
    } else if (g.status === 'open' || g.status === 'full') {
      if (g.closeAt && serverNow() > g.closeAt && !state.refreshing && Date.now() >= state.retryAt) {
        state.retryAt = Date.now() + 3000;
        loadGroup();
      } else if (!document.hidden && !state.refreshing && !state.submitting && Date.now() - state.lastPoll >= 15000) {
        loadGroup();
      }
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
      btn.disabled = false; btn.textContent = '正取者將於一週內收到私噗，感謝委託！';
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
        if (res.reason === 'full') {
          showResult({ result: RESULT.none, requested: order.items.reduce(function(n, item) { return n + Number(item.qty || 0); }, 0), accepted: 0 });
          clearClientId(localStorage, gid);
        }
        loadGroup(); return;
      }
      if (res.reason === 'not_found') { show('notfound'); return; }
      $('#submit-err').textContent = '目前人多或連線不穩，請重試原單（不會重複下單）';
      $('#retry-btn').hidden = false;
      renderLock();
    });
    renderLock();
  }

  // Only a fresh server response may enable another submission.
  function updateResultAvailability(res) {
    if ($('#result').hidden || !state.resultAll) return;
    var items = res && res.items;
    var valid = res && res.ok && res.group && Array.isArray(items) && items.length === 1;
    var remaining = valid ? Number(items[0].remaining) : NaN;
    var full = valid && (res.group.status === 'full' || (Number.isFinite(remaining) && remaining <= 0));
    $('#result-home').hidden = !(valid && res.group.status === 'open' && remaining > 0);
    $('#r-full').hidden = !full;
  }

  function showResult(r) {
    var cls = r.result === RESULT.all ? 'ok' : r.result === RESULT.part ? 'part' : 'none';
    var box = $('#result');
    box.className = 'card result ' + cls;
    var icons = {
      ok: '<circle cx="40" cy="40" r="30" fill="#F0F3EB" stroke="#8B9B7A" stroke-width="2.5"/><path d="M25 40 L35 50 L55 29" stroke="#8B9B7A" stroke-width="4" stroke-linecap="round" stroke-linejoin="round" fill="none"/>',
      part: '<path d="M35 12 Q40 4 45 12 L70 58 Q75 68 64 68 H16 Q5 68 10 58 Z" fill="#F8F0E2" stroke="#C1A071" stroke-width="2.5"/><path d="M40 28 V43" stroke="#C1A071" stroke-width="3.5" stroke-linecap="round"/><circle cx="40" cy="54" r="2" fill="#C1A071"/>',
      none: '<circle cx="40" cy="38" r="29" fill="#F5F0EB" stroke="#AA9786" stroke-width="2.5"/><circle cx="29" cy="33" r="2.5" fill="#AA9786"/><circle cx="51" cy="33" r="2.5" fill="#AA9786"/><path d="M34 48 Q40 42 46 48" fill="none" stroke="#AA9786" stroke-width="2.5" stroke-linecap="round"/><path d="M55 37 Q47 48 51 52 Q55 56 59 52 Q63 48 55 37" fill="#B8CCD2"/>'
    };
    $('#r-icon').innerHTML = '<svg viewBox="0 0 80 80" xmlns="http://www.w3.org/2000/svg">' + icons[cls] + '</svg>';
    $('#r-title').textContent = cls === 'ok' ? '全數正取' : cls === 'part' ? '部分正取' : '未取得名額';
    var o = state.sentOrder || {};
    var rows = [];
    if (r.orderId) rows.push(['委託編號', r.orderId]);
    rows.push(['委託人', o.nickname || '']);
    $('#r-list').innerHTML = rows.map(function(x) { return '<dt>' + esc(x[0]) + '</dt><dd>' + esc(x[1]) + '</dd>'; }).join('');
    var requested = Number(r.requested), accepted = Number(r.accepted);
    $('#r-requested').textContent = requested + ' 隻';
    $('#r-accepted').textContent = accepted + ' 隻';
    $('#r-rejected').textContent = Math.max(0, requested - accepted) + ' 隻';
    $('#r-note').textContent = cls === 'none' ? '很遺憾，本次未取得委託名額，請留意下次開放公告。' : '將於一週內發送私噗，確認報價及製作工期。';
    $('#r-extra').hidden = cls !== 'part';
    $('#r-save').hidden = cls === 'none';
    $('#result-home').href = withMock('?g=' + encodeURIComponent(gid));
    $('#result-home').hidden = true;
    $('#r-full').hidden = true;
    state.resultAll = cls === 'ok' && requested > 0 && accepted === requested;
    $('#order-form').hidden = true;
    $('#quota-card').hidden = true;
    box.hidden = false;
    renderLock();
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
    box.focus({ preventScroll: true });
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
      loadHome();
      setInterval(updateHomeClock, 1000);
      document.addEventListener('visibilitychange', function(){ if (!document.hidden) loadHome(); });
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

/* V6.3: independent homepage gallery */
(function(){
  var root=document.getElementById('dollCarousel'); if(!root)return;
  var track=root.querySelector('.carousel-track'), slides=Array.from(root.querySelectorAll('.carousel-slide')), dots=root.querySelector('.carousel-dots'), index=0, start=null;
  if(!slides.length)return;
  var buttons=slides.map(function(_,i){var b=document.createElement('button');b.type='button';b.className='carousel-dot';b.setAttribute('aria-label','第 '+(i+1)+' 張');b.addEventListener('click',function(){go(i);});dots.appendChild(b);return b;});
  function go(i){index=(i+slides.length)%slides.length;track.style.transform='translateX(-'+index*100+'%)';root.querySelector('.current').textContent=index+1;buttons.forEach(function(b,j){b.classList.toggle('active',j===index);b.setAttribute('aria-current',j===index?'true':'false');});}
  root.querySelector('.total').textContent=slides.length;
  root.querySelector('.prev').addEventListener('click',function(){go(index-1);});root.querySelector('.next').addEventListener('click',function(){go(index+1);});
  var viewport=root.querySelector('.carousel-viewport');viewport.addEventListener('touchstart',function(e){start=e.changedTouches[0];},{passive:true});viewport.addEventListener('touchend',function(e){if(!start)return;var end=e.changedTouches[0],dx=end.clientX-start.clientX,dy=end.clientY-start.clientY;start=null;if(Math.abs(dx)>50&&Math.abs(dx)>Math.abs(dy))go(index+(dx<0?1:-1));},{passive:true});go(0);
})();
/* ==========================================
   表單滾動進度｜連續圓點縮放
========================================== */

(function () {

  function initScrollProgress() {

    var form = document.getElementById('order-form');
    var group = document.getElementById('group');
    var status = document.getElementById('g-status');

    if (!form || !group || !status) return;

    /* 圓點數量 */
    var count = 17;

    var rail = document.createElement('div');
    rail.id = 'form-scroll-progress';
    rail.hidden = true;
    rail.setAttribute('aria-hidden', 'true');

    var dots = [];

    for (var i = 0; i < count; i++) {
      var dot = document.createElement('span');
      dot.className = 'progress-dot';
      rail.appendChild(dot);
      dots.push(dot);
    }

    document.body.appendChild(rail);

    var pending = false;

    function update() {

      pending = false;

      var rect = form.getBoundingClientRect();

      /* 僅於正式受理及表單可見時顯示 */
var visible =
  !group.hidden &&
  !form.hidden &&
  window.innerWidth > 768;

      rail.hidden = !visible;

      if (!visible) return;

       /* 限制進度線於表單卡片的可見範圍 */
var safeTop = Math.max(24, rect.top + 24);

var safeBottom = Math.min(
  window.innerHeight - 24,
  rect.bottom - 24
);

var availableHeight = safeBottom - safeTop;

/* 可見空間不足時暫時隱藏 */
if (availableHeight < 180) {
  rail.hidden = true;
  return;
}

var railHeight = Math.min(
  480,
  window.innerHeight * 0.65,
  availableHeight
);

rail.style.height = railHeight + 'px';

rail.style.top =
  (safeTop + safeBottom) / 2 + 'px';

      /* 路標與表單右側邊緣的距離 */
      var edgeOffset = 14;

      rail.style.right =
        Math.max(
          4,
          window.innerWidth - rect.right + edgeOffset
        ) + 'px';

      /* 計算目前滾動進度 */
      var distance = Math.max(
        1,
        rect.height - window.innerHeight
      );

      var progress = Math.max(
        0,
        Math.min(1, -rect.top / distance)
      );

      var position = progress * (count - 1);

      dots.forEach(function (dot, index) {

        var d = Math.abs(index - position);

        /* 放大幅度 */
        var scale =
  1 + 1.5 * Math.exp(-Math.pow(d / 1.35, 2));

        /* 顏色深淺 */
        var opacity =
  0.6 + 0.4 * Math.exp(-Math.pow(d / 2, 2));

        dot.style.transform = 'scale(' + scale + ')';
        dot.style.opacity = opacity;

      });
    }

    function scheduleUpdate() {
      if (pending) return;
      pending = true;
      requestAnimationFrame(update);
    }

    window.addEventListener(
      'scroll',
      scheduleUpdate,
      { passive: true }
    );

    window.addEventListener('resize', scheduleUpdate);

    /* 偵測委託狀態及表單顯示狀態 */
    var observer = new MutationObserver(scheduleUpdate);

    observer.observe(status, {
      attributes: true,
      attributeFilter: ['data-status']
    });

    observer.observe(group, {
      attributes: true,
      attributeFilter: ['hidden']
    });

    observer.observe(form, {
      attributes: true,
      attributeFilter: ['hidden']
    });

    scheduleUpdate();
  }

  if (document.readyState === 'loading') {
    document.addEventListener(
      'DOMContentLoaded',
      initScrollProgress
    );
  } else {
    initScrollProgress();
  }

})();
