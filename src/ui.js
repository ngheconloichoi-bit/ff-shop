// Mobile-first light-blue SPA renderer (shoptranbinh.vn pattern adapted for Free Fire accounts)
// Skills applied: frontend-developer + frontend-security-coder
// - Light ice-blue #EEF5FB default + optional Dark Mode toggle, primary #0066FF, red Flash Sale
// - 0 external CSS/JS frameworks, external https:// image URLs (NO R2), direct SePay VietQR per order
// - No floating overlays covering content; 4-item mobile bottom nav with footer clearance
// - Client script isolated in String.raw + String.fromCharCode(10) (zero raw-newline SyntaxErrors)

import { escapeHtml } from './security.js';

const CLIENT_SCRIPT = String.raw`(function () {
  var NL = String.fromCharCode(10);
  var NL_RE = new RegExp('[\\r\\n]+');
  var state = {
    user: null,
    csrf: null,
    config: {},
    view: 'shop',
    adminTab: 'stock',
    activePriceTier: '',
    activeChip: 'all',
    pollTimer: null,
    countdownTimer: null,
    flashTimer: null,
    pendingBuyAccountId: null
  };

  function el(id) { return document.getElementById(id); }
  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
  }
  function safeHref(u) {
    var s = String(u || '').trim();
    return (s.indexOf('https://') === 0 || s.indexOf('http://') === 0) ? s : '';
  }
  function vnd(n) { return Number(n || 0).toLocaleString('vi-VN') + 'đ'; }
  function statusLabel(st) {
    if (st === 'available') return 'Còn hàng';
    if (st === 'reserved') return 'Đang giữ 10p';
    if (st === 'sold') return 'Đã bán';
    if (st === 'paid') return 'Đã thanh toán';
    if (st === 'pending') return 'Chờ chuyển khoản';
    if (st === 'expired') return 'Hết hạn';
    if (st === 'cancelled') return 'Đã huỷ';
    if (st === 'refunded') return 'Đã hoàn tiền';
    return st || '';
  }

  function applyTheme(isDark) {
    document.body.classList.toggle('dark', !!isDark);
    var btn = el('themeToggle');
    if (btn) btn.textContent = isDark ? '☀️' : '🌙';
    try { localStorage.setItem('ff_theme', isDark ? 'dark' : 'light'); } catch (e) {}
  }

  function initTheme() {
    var saved = '';
    try { saved = localStorage.getItem('ff_theme') || ''; } catch (e) {}
    applyTheme(saved === 'dark');
  }

  function toast(msg) {
    var t = el('toast');
    t.textContent = msg;
    t.style.display = 'block';
    clearTimeout(t._tm);
    t._tm = setTimeout(function () { t.style.display = 'none'; }, 3200);
  }

  function copyText(text) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () { toast('Đã sao chép!'); });
    } else {
      toast(text);
    }
  }

  async function api(path, opts) {
    opts = opts || {};
    var headers = Object.assign({}, opts.headers || {});
    if (state.csrf && opts.method && opts.method !== 'GET') {
      headers['X-CSRF-Token'] = state.csrf;
    }
    if (opts.json !== undefined) {
      headers['Content-Type'] = 'application/json';
      opts.body = JSON.stringify(opts.json);
    }
    var res = await fetch(path, {
      method: opts.method || 'GET',
      headers: headers,
      body: opts.body,
      credentials: 'same-origin'
    });
    var data = {};
    try { data = await res.json(); } catch (e) {}
    if (!res.ok) {
      throw new Error(data.error || ('HTTP ' + res.status));
    }
    return data;
  }

  function bindImageFallbacks(root) {
    if (!root) return;
    root.querySelectorAll('img[data-fb]').forEach(function (img) {
      img.addEventListener('error', function () {
        var ph = document.createElement('div');
        ph.className = 'ph';
        ph.textContent = 'Ảnh lỗi / không tải được';
        if (img.parentNode) img.parentNode.replaceChild(ph, img);
      }, { once: true });
    });
  }

  function parseExtraImageUrls(text) {
    return String(text || '')
      .split(NL_RE)
      .map(function (s) { return s.trim(); })
      .filter(Boolean);
  }

  function renderSkeletons(count) {
    var out = '';
    for (var i = 0; i < count; i++) {
      out += '<div class="skelCard">'
        + '<div class="skel" style="aspect-ratio:16/9;border-radius:0"></div>'
        + '<div style="padding:12px" class="col">'
        + '<div class="skel" style="height:15px;width:82%"></div>'
        + '<div class="row"><div class="skel" style="height:20px;width:64px"></div><div class="skel" style="height:20px;width:54px"></div></div>'
        + '<div class="row" style="justify-content:space-between;margin-top:6px"><div class="skel" style="height:22px;width:90px"></div><div class="skel" style="height:30px;width:96px"></div></div>'
        + '</div></div>';
    }
    return out;
  }

  function openModal(title, html) {
    clearOrderTimers();
    el('modalTitle').textContent = title;
    el('modalBody').innerHTML = html;
    el('modalBg').classList.add('open');
    el('modalBg').setAttribute('aria-hidden', 'false');
  }
  function closeModal() {
    clearOrderTimers();
    el('modalBg').classList.remove('open');
    el('modalBg').setAttribute('aria-hidden', 'true');
  }
  function clearOrderTimers() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
    if (state.countdownTimer) { clearInterval(state.countdownTimer); state.countdownTimer = null; }
  }

  function startFlashCountdown() {
    if (state.flashTimer) clearInterval(state.flashTimer);
    function update() {
      var now = new Date();
      var end = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59, 59, 999);
      var diff = Math.max(0, Math.floor((end.getTime() - now.getTime()) / 1000));
      var h = String(Math.floor(diff / 3600)).padStart(2, '0');
      var m = String(Math.floor((diff % 3600) / 60)).padStart(2, '0');
      var s = String(diff % 60).padStart(2, '0');
      if (el('fsH')) el('fsH').textContent = h;
      if (el('fsM')) el('fsM').textContent = m;
      if (el('fsS')) el('fsS').textContent = s;
    }
    update();
    state.flashTimer = setInterval(update, 1000);
  }

  function setView(v) {
    state.view = v;
    el('viewShop').classList.toggle('hidden', v !== 'shop');
    el('viewOrders').classList.toggle('hidden', v !== 'orders');
    el('viewAdmin').classList.toggle('hidden', v !== 'admin');
    updateMobileNavActive();
    if (v === 'shop') { loadCatalog(); loadShopMetaAndFlash(); }
    if (v === 'orders') loadMyOrders();
    if (v === 'admin') renderAdmin();
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function updateMobileNavActive() {
    if (!el('mobileNav')) return;
    el('mobileNav').querySelectorAll('[data-mnav]').forEach(function (b) {
      var k = b.getAttribute('data-mnav');
      b.classList.toggle('active', (k === 'shop' && state.view === 'shop') || (k === 'orders' && state.view === 'orders') || (k === 'account' && state.view === 'admin'));
    });
  }

  function renderNav() {
    var u = state.user;
    el('navAuth').classList.toggle('hidden', !!u);
    el('navRegister').classList.toggle('hidden', !!u);
    el('navLogout').classList.toggle('hidden', !u);
    el('navOrders').classList.toggle('hidden', !u);
    el('navAdmin').classList.toggle('hidden', !u || (u.role !== 'admin' && u.role !== 'ctv'));
    el('userLabel').classList.toggle('hidden', !u);
    if (u) el('userLabel').textContent = u.email + ' (' + u.role + ')';
    if (el('mNavAccLabel')) {
      el('mNavAccLabel').textContent = u ? (u.role === 'admin' || u.role === 'ctv' ? 'Quản trị' : 'Tài khoản') : 'Đăng nhập';
    }
  }

  function renderSupport() {
    var c = state.config || {};
    var footHtml = '';
    var zalo = safeHref(c.support_zalo);
    var fb = safeHref(c.support_facebook);
    var tg = safeHref(c.support_telegram);
    if (zalo) footHtml += '<a class="supBtn zalo" target="_blank" rel="noopener noreferrer" href="' + esc(zalo) + '">Zalo hỗ trợ</a>';
    if (fb) footHtml += '<a class="supBtn fb" target="_blank" rel="noopener noreferrer" href="' + esc(fb) + '">Facebook</a>';
    if (tg) footHtml += '<a class="supBtn tg" target="_blank" rel="noopener noreferrer" href="' + esc(tg) + '">Telegram</a>';
    el('footerSupportLinks').innerHTML = footHtml || '<span class="muted">Admin chưa gắn link Zalo / Facebook / Telegram trong Cài đặt.</span>';
    if (c.shop_name) {
      el('brandNameText').textContent = c.shop_name;
      el('footShopName').textContent = c.shop_name;
      el('footCopyName').textContent = c.shop_name;
      document.title = c.shop_name + ' - Shop Acc Free Fire Uy Tín Tự Động';
    }
    if (c.announcement) {
      el('announceBanner').textContent = c.announcement;
    }
  }

  function syncTierHighlight() {
    el('priceTiers').querySelectorAll('[data-tier]').forEach(function (card) {
      card.classList.toggle('active', card.getAttribute('data-tier') === state.activePriceTier);
    });
    el('catChips').querySelectorAll('[data-chip]').forEach(function (chip) {
      chip.classList.toggle('active', chip.getAttribute('data-chip') === state.activeChip);
    });
  }

  function resetFilters() {
    el('fQ').value = '';
    el('headerQ').value = '';
    el('fLogin').value = '';
    el('fMin').value = '';
    el('fMax').value = '';
    el('fSort').value = 'newest';
    state.activePriceTier = '';
    state.activeChip = 'all';
    syncTierHighlight();
    loadCatalog();
  }

  function applyPriceTier(tier) {
    if (state.activePriceTier === tier) {
      state.activePriceTier = '';
      el('fMin').value = '';
      el('fMax').value = '';
    } else {
      state.activePriceTier = tier;
      el('fMin').value = '';
      el('fMax').value = '';
      if (tier === 'under100') { el('fMax').value = '99999'; }
      else if (tier === '100_300') { el('fMin').value = '100000'; el('fMax').value = '299999'; }
      else if (tier === '300_500') { el('fMin').value = '300000'; el('fMax').value = '499999'; }
      else if (tier === 'over500') { el('fMin').value = '500000'; }
    }
    syncTierHighlight();
    loadCatalog();
  }

  function applyQuickChip(chip) {
    state.activeChip = chip;
    el('fLogin').value = '';
    el('fSort').value = 'newest';
    if (chip === 'all') {
      state.activePriceTier = '';
      el('fMin').value = '';
      el('fMax').value = '';
    } else if (chip === 'garena') { el('fLogin').value = 'Garena'; }
    else if (chip === 'facebook') { el('fLogin').value = 'Facebook'; }
    else if (chip === 'google') { el('fLogin').value = 'Google'; }
    else if (chip === 'vk') { el('fLogin').value = 'VK'; }
    else if (chip === 'skins') { el('fSort').value = 'skin_desc'; }
    else if (chip === 'level') { el('fSort').value = 'level_desc'; }
    syncTierHighlight();
    loadCatalog();
  }

  function buildAccountCardHtml(a, isCarousel) {
    var firstImg = (a.images && a.images[0]) || a.image_url || '';
    var img = firstImg
      ? '<img data-fb="1" referrerpolicy="no-referrer" src="' + esc(firstImg) + '" alt="' + esc(a.title) + '" loading="lazy">'
      : '<div class="ph">Chưa có ảnh</div>';
    var salePct = (a.original_price_vnd && a.original_price_vnd > a.price_vnd)
      ? Math.round((1 - a.price_vnd / a.original_price_vnd) * 100)
      : 0;
    var rightBadge = salePct >= 5
      ? '<span class="discBadge">-' + salePct + '%</span>'
      : '<span class="statusTag st-' + esc(a.status) + '">' + esc(statusLabel(a.status)) + '</span>';
    var origHtml = a.original_price_vnd
      ? '<div class="orig">' + vnd(a.original_price_vnd) + '</div>'
      : '<div class="origPlaceholder">&nbsp;</div>';
    var avail = a.status === 'available';

    return '<article class="card' + (isCarousel ? ' fsCard' : '') + '">'
      + '<div class="thumb" data-view-acc="' + esc(a.id) + '">' + img
      + '<span class="idBadge">#' + esc(a.code) + '</span>'
      + rightBadge
      + (salePct >= 5 ? '<span class="statusCorner st-' + esc(a.status) + '">' + esc(statusLabel(a.status)) + '</span>' : '')
      + '</div>'
      + '<div class="cbody">'
      + '<div class="ctitle" data-view-acc="' + esc(a.id) + '">' + esc(a.title) + '</div>'
      + '<div class="specGrid">'
      + '<span class="specChip">🔐 ' + esc(a.login_type) + '</span>'
      + '<span class="specChip">🏆 ' + esc(a.rank_name || 'Chưa rank') + '</span>'
      + '<span class="specChip">⭐ Lv ' + esc(a.level) + '</span>'
      + '<span class="specChip">🎨 ' + esc(a.skin_count) + ' skin</span>'
      + '</div>'
      + (a.gun_skins ? '<div class="specLine" title="' + esc(a.gun_skins) + '">🔫 ' + esc(a.gun_skins) + '</div>' : '')
      + (a.characters ? '<div class="specLine" title="' + esc(a.characters) + '">👤 ' + esc(a.characters) + '</div>' : '')
      + '<div class="cardFoot">'
      + '<div class="priceCol">' + origHtml + '<div class="price">' + vnd(a.price_vnd) + '</div></div>'
      + '<div class="cardBtns">'
      + '<button class="btn outline sm" data-view-acc="' + esc(a.id) + '">Chi tiết</button>'
      + '<button class="btn primary sm" data-buy-acc="' + esc(a.id) + '"' + (avail ? '' : ' disabled') + '>'
      + (avail ? 'Mua ngay' : esc(statusLabel(a.status))) + '</button>'
      + '</div></div></div></article>';
  }

  function wireAccountCardEvents(container) {
    if (!container) return;
    bindImageFallbacks(container);
    container.querySelectorAll('[data-view-acc]').forEach(function (node) {
      node.onclick = function () { openAccountDetail(node.getAttribute('data-view-acc'), false); };
    });
    container.querySelectorAll('[data-buy-acc]').forEach(function (node) {
      node.onclick = function () {
        var accId = node.getAttribute('data-buy-acc');
        if (!state.user) {
          state.pendingBuyAccountId = accId;
          openAuthModal('login');
          return;
        }
        openAccountDetail(accId, true);
      };
    });
  }

  async function loadShopMetaAndFlash() {
    try {
      var [summary, recentRes, flashRes] = await Promise.all([
        api('/api/stats/public'),
        api('/api/accounts?include_sold=1&sort=sold_desc&page_size=24'),
        api('/api/accounts?sort=newest&page_size=40')
      ]);
      if (el('metaAvail')) el('metaAvail').textContent = String(summary.available_count || 0);
      if (el('metaSold')) el('metaSold').textContent = String(summary.sold_count || 0);

      var soldList = (recentRes.items || []).filter(function (a) { return a.status === 'sold'; });
      var flashDeals = (flashRes.items || []).filter(function (a) {
        return a.status === 'available' && a.original_price_vnd && a.original_price_vnd > a.price_vnd;
      });

      // Recent Completed Sales card: real sold accounts ordered by sold_at DESC (honest naming, zero fake data)
      var topBox = el('topBuyersBody');
      if (topBox) {
        if (!soldList.length) {
          topBox.innerHTML = '<div class="topEmpty">'
            + '<b>Chưa có giao dịch hoàn tất</b>'
            + '<p>Các nick bán thành công qua SePay VietQR sẽ hiển thị minh bạch tại đây (không dùng dữ liệu ảo).</p>'
            + '</div>';
        } else {
          topBox.innerHTML = soldList.slice(0, 5).map(function (a) {
            return '<div class="topRow">'
              + '<span class="topRank">✓</span>'
              + '<div class="topInfo"><b>#' + esc(a.code) + ' • ' + esc(a.login_type) + '</b><span>' + esc(a.title) + '</span></div>'
              + '<span class="topAmt">' + vnd(a.price_vnd) + '</span></div>';
          }).join('');
        }
      }

      // Flash Sale carousel: real discounted accounts first; honest empty state if none
      var fsTrack = el('flashSaleTrack');
      if (fsTrack) {
        if (!flashDeals.length) {
          fsTrack.innerHTML = '<div class="fsEmpty">Hiện chưa có nick đang Flash Sale giảm giá. Xem toàn bộ kho nick giá tốt ở bên dưới!</div>';
        } else {
          fsTrack.innerHTML = flashDeals.slice(0, 10).map(function (a) {
            return buildAccountCardHtml(a, true);
          }).join('');
          wireAccountCardEvents(fsTrack);
        }
      }
    } catch (e) {}
  }

  async function loadCatalog() {
    var params = new URLSearchParams();
    if (el('fQ').value.trim()) params.set('q', el('fQ').value.trim());
    if (el('fLogin').value) params.set('login_type', el('fLogin').value);
    if (el('fMin').value) params.set('min_price', el('fMin').value);
    if (el('fMax').value) params.set('max_price', el('fMax').value);
    params.set('sort', el('fSort').value || 'newest');

    var grid = el('shopGrid');
    grid.innerHTML = renderSkeletons(8);
    try {
      var data = await api('/api/accounts?' + params.toString());
      var items = data.items || [];
      el('catalogSummary').textContent = items.length
        ? ('Hiển thị ' + items.length + ' / ' + (data.total || items.length) + ' nick')
        : '0 kết quả';

      if (!items.length) {
        grid.innerHTML = '<div class="emptyState">'
          + '<h3>Không tìm thấy nick phù hợp</h3>'
          + '<p>Thử đặt lại bộ lọc hoặc chọn khoảng giá khác để xem toàn bộ kho nick đang mở bán.</p>'
          + '<button class="btn primary" id="emptyResetBtn">Xem tất cả nick</button></div>';
        el('emptyResetBtn').onclick = resetFilters;
        return;
      }

      grid.innerHTML = items.map(function (a) { return buildAccountCardHtml(a, false); }).join('');
      wireAccountCardEvents(grid);
    } catch (err) {
      grid.innerHTML = '<div class="emptyState"><div class="errText">Lỗi tải kho: ' + esc(err.message) + '</div></div>';
    }
  }

  async function openAccountDetail(id, focusBuy) {
    try {
      var res = await api('/api/accounts/' + encodeURIComponent(id));
      var a = res.account;
      var imgsArr = (a.images && a.images.length) ? a.images : (a.image_url ? [a.image_url] : []);
      var mainHtml = imgsArr.length
        ? '<div class="detailMainImg" id="detailHeroWrap"><img id="detailMainPhoto" data-fb="1" referrerpolicy="no-referrer" src="' + esc(imgsArr[0]) + '" alt="' + esc(a.title) + '"></div>'
        : '';
      var thumbsHtml = imgsArr.length > 1
        ? '<div class="gallery" id="detailThumbs">' + imgsArr.map(function (u, i) {
            return '<img data-fb="1" data-idx="' + i + '" class="' + (i === 0 ? 'active' : '') + '" referrerpolicy="no-referrer" src="' + esc(u) + '" alt="thumb">';
          }).join('') + '</div>'
        : '';

      var canBuy = a.status === 'available';
      var orig = a.original_price_vnd ? ' <span class="orig">' + vnd(a.original_price_vnd) + '</span>' : '';
      var html = mainHtml + thumbsHtml
        + '<div class="box col">'
        + '<div class="row" style="justify-content:space-between">'
        + '<div class="specGrid" style="margin:0">'
        + '<span class="specChip">#' + esc(a.code) + '</span>'
        + '<span class="specChip">🔐 ' + esc(a.login_type) + '</span>'
        + '<span class="specChip">🏆 ' + esc(a.rank_name || 'Chưa rank') + '</span>'
        + '<span class="specChip">⭐ Lv ' + esc(a.level) + '</span>'
        + '<span class="specChip">🎨 ' + esc(a.skin_count) + ' skin</span></div>'
        + '<span class="statusTag st-' + esc(a.status) + '" style="position:static">' + esc(statusLabel(a.status)) + '</span></div>'
        + '<div><b>Giá bán:</b> <span class="price">' + vnd(a.price_vnd) + '</span>' + orig + '</div>'
        + (a.gun_skins ? '<div><b>Skin súng nổi bật:</b> ' + esc(a.gun_skins) + '</div>' : '')
        + (a.characters ? '<div><b>Nhân vật:</b> ' + esc(a.characters) + '</div>' : '')
        + (a.description ? '<div class="muted">' + esc(a.description) + '</div>' : '')
        + '</div>'
        + '<div class="col" style="margin-top:12px">'
        + '<div class="row"><input class="inp" id="buyCoupon" placeholder="Nhập mã giảm giá (nếu có)" style="flex:1">'
        + '<button class="btn outline" id="btnPreviewCoupon">Áp mã</button></div>'
        + '<div id="couponMsg" class="muted"></div>'
        + '<button class="btn primary" id="btnBuyNow"' + (canBuy ? '' : ' disabled') + '>'
        + (canBuy ? (state.user ? 'Thanh toán SePay VietQR & Giữ acc 10 phút' : 'Đăng nhập email để mua ngay') : 'Acc đang ' + esc(statusLabel(a.status)))
        + '</button></div>';

      openModal('#' + a.code + ' — ' + a.title, html);
      bindImageFallbacks(el('modalBody'));
      if (focusBuy && el('btnBuyNow')) el('btnBuyNow').focus();

      if (el('detailThumbs')) {
        el('detailThumbs').querySelectorAll('img[data-idx]').forEach(function (thumb) {
          thumb.onclick = function () {
            var idx = Number(thumb.getAttribute('data-idx'));
            var wrap = el('detailHeroWrap');
            if (wrap && imgsArr[idx]) {
              wrap.innerHTML = '<img id="detailMainPhoto" data-fb="1" referrerpolicy="no-referrer" src="' + esc(imgsArr[idx]) + '" alt="acc">';
              bindImageFallbacks(wrap);
            }
            el('detailThumbs').querySelectorAll('img').forEach(function (x) { x.classList.remove('active'); });
            thumb.classList.add('active');
          };
        });
      }

      el('btnPreviewCoupon').onclick = async function () {
        if (!state.user) { state.pendingBuyAccountId = a.id; openAuthModal('login'); return; }
        try {
          var p = await api('/api/coupons/preview', { method: 'POST', json: { account_id: a.id, coupon_code: el('buyCoupon').value } });
          el('couponMsg').className = p.valid ? 'okText' : 'errText';
          el('couponMsg').textContent = p.valid
            ? ('Giảm ' + vnd(p.discount_vnd) + ' -> Còn ' + vnd(p.final_amount_vnd))
            : ('Mã không hợp lệ: ' + p.reason);
        } catch (err) {
          el('couponMsg').className = 'errText';
          el('couponMsg').textContent = err.message;
        }
      };

      el('btnBuyNow').onclick = async function () {
        if (!state.user) {
          state.pendingBuyAccountId = a.id;
          openAuthModal('login');
          return;
        }
        el('btnBuyNow').disabled = true;
        try {
          var created = await api('/api/orders', {
            method: 'POST',
            json: { account_id: a.id, coupon_code: el('buyCoupon').value.trim() }
          });
          openOrderModal(created.order.id);
          loadCatalog();
          loadShopMetaAndFlash();
        } catch (err) {
          toast('Không tạo được đơn: ' + err.message);
          el('btnBuyNow').disabled = false;
        }
      };
    } catch (err) {
      toast('Lỗi: ' + err.message);
    }
  }

  async function openOrderModal(orderId) {
    try {
      var data = await api('/api/orders/' + encodeURIComponent(orderId));
      var o = data.order;
      var p = data.payment;
      var html = '<div class="col">'
        + '<div class="box"><div><b>Mã đơn:</b> <code>' + esc(o.order_code) + '</code> • <b>' + esc(statusLabel(o.status)) + '</b></div>'
        + '<div><b>Acc:</b> #' + esc(o.account_code) + ' - ' + esc(o.account_title) + '</div>'
        + '<div><b>Thanh toán:</b> <span class="price">' + vnd(o.amount_vnd) + '</span>'
        + (o.discount_vnd ? ' <span class="muted">(Đã giảm ' + vnd(o.discount_vnd) + ')</span>' : '') + '</div></div>';

      if (o.status === 'pending' && p) {
        html += '<div class="box col">'
          + '<div class="row" style="justify-content:space-between"><b>Thời gian giữ acc:</b> <span class="countdownPill" id="ordCountdown">--:--</span></div>'
          + (p.qr_url ? '<div class="qrWrap"><img src="' + esc(p.qr_url) + '" alt="VietQR"></div>' : '<div class="errText">Chưa cấu hình tài khoản ngân hàng SePay trong env.</div>')
          + '<div><b>Ngân hàng:</b> ' + esc(p.bank_code) + ' • <b>STK:</b> <code>' + esc(p.account_number) + '</code></div>'
          + (p.account_name ? '<div><b>Chủ TK:</b> ' + esc(p.account_name) + '</div>' : '')
          + '<div class="row"><b>Nội dung CK:</b> <code>' + esc(p.transfer_content) + '</code> <button class="btn outline sm" id="copyMemo">Copy</button></div>'
          + '<div class="row"><b>Số tiền chính xác:</b> <code>' + esc(p.amount_vnd) + '</code> <button class="btn outline sm" id="copyAmt">Copy</button></div>'
          + '<div class="muted">Hệ thống tự động kiểm tra SePay mỗi 4 giây và giao tài khoản ngay sau khi nhận tiền.</div>'
          + '<button class="btn danger sm" id="btnCancelOrder">Huỷ đơn &amp; nhả acc</button></div>';
      }

      if (o.status === 'paid' && o.credentials) {
        var c = o.credentials;
        html += '<div class="credBox col">'
          + '<strong>✅ GIAO ACC THÀNH CÔNG</strong>'
          + '<div class="row"><b>Loại đăng nhập:</b> ' + esc(c.login_type) + '</div>'
          + '<div class="row"><b>Tài khoản:</b> <code>' + esc(c.username) + '</code> <button class="btn outline sm" id="copyUser">Copy</button></div>'
          + '<div class="row"><b>Mật khẩu:</b> <code>' + esc(c.password) + '</code> <button class="btn outline sm" id="copyPass">Copy</button></div>'
          + (c.recovery ? '<div class="row"><b>2FA / Email khôi phục:</b> <code>' + esc(c.recovery) + '</code> <button class="btn outline sm" id="copyRec">Copy</button></div>' : '')
          + '<div class="muted">Vui lòng đăng nhập và đổi mật khẩu/email bảo mật ngay sau khi nhận acc.</div>'
          + '</div>';
      }

      if (o.status === 'paid') {
        html += '<div class="box col"><strong>Báo lỗi acc</strong>'
          + '<div class="muted">Trạng thái hiện tại: ' + esc(o.issue_status) + (o.issue_note ? ' — ' + esc(o.issue_note) : '') + '</div>'
          + '<textarea class="inp" id="issueNote" rows="2" placeholder="Mô tả lỗi đăng nhập (sai pass, khoá acc...)"></textarea>'
          + '<button class="btn outline sm" id="btnReportIssue">Gửi báo lỗi cho shop</button></div>';
      }

      html += '</div>';
      openModal('Đơn hàng ' + o.order_code, html);

      if (el('copyMemo')) el('copyMemo').onclick = function () { copyText(p.transfer_content); };
      if (el('copyAmt')) el('copyAmt').onclick = function () { copyText(String(p.amount_vnd)); };
      if (el('copyUser')) el('copyUser').onclick = function () { copyText(o.credentials.username); };
      if (el('copyPass')) el('copyPass').onclick = function () { copyText(o.credentials.password); };
      if (el('copyRec')) el('copyRec').onclick = function () { copyText(o.credentials.recovery); };

      if (el('btnCancelOrder')) {
        el('btnCancelOrder').onclick = async function () {
          try {
            await api('/api/orders/' + encodeURIComponent(o.id) + '/cancel', { method: 'POST' });
            toast('Đã huỷ đơn');
            closeModal();
            loadCatalog();
            loadShopMetaAndFlash();
            if (state.view === 'orders') loadMyOrders();
          } catch (err) { toast(err.message); }
        };
      }

      if (el('btnReportIssue')) {
        el('btnReportIssue').onclick = async function () {
          try {
            await api('/api/orders/' + encodeURIComponent(o.id) + '/issue', {
              method: 'POST',
              json: { note: el('issueNote').value }
            });
            toast('Đã gửi báo lỗi tới shop!');
            openOrderModal(o.id);
          } catch (err) { toast(err.message); }
        };
      }

      if (o.status === 'pending') {
        var tick = function () {
          var left = Math.max(0, Math.floor((o.expires_at - Date.now()) / 1000));
          var m = String(Math.floor(left / 60)).padStart(2, '0');
          var s = String(left % 60).padStart(2, '0');
          if (el('ordCountdown')) el('ordCountdown').textContent = m + ':' + s;
        };
        tick();
        state.countdownTimer = setInterval(tick, 1000);
        state.pollTimer = setInterval(async function () {
          try {
            var latest = await api('/api/orders/' + encodeURIComponent(o.id));
            if (latest.order.status !== 'pending') {
              openOrderModal(o.id);
              loadCatalog();
              loadShopMetaAndFlash();
            }
          } catch (e) {}
        }, 4000);
      }
    } catch (err) {
      toast('Lỗi mở đơn: ' + err.message);
    }
  }

  async function loadMyOrders() {
    var box = el('ordersList');
    box.innerHTML = '<div class="muted">Đang tải lịch sử đơn...</div>';
    try {
      var data = await api('/api/orders');
      if (!data.orders.length) {
        box.innerHTML = '<div class="emptyState"><h3>Bạn chưa có đơn hàng nào</h3><p>Chọn một nick Free Fire trong kho và thanh toán SePay VietQR để nhận acc tự động.</p></div>';
        return;
      }
      box.innerHTML = data.orders.map(function (o) {
        return '<div class="box row" style="justify-content:space-between">'
          + '<div><b>' + esc(o.order_code) + '</b> — #' + esc(o.account_code) + ' (' + esc(o.account_title) + ')'
          + '<div class="muted">' + vnd(o.amount_vnd) + ' • ' + esc(statusLabel(o.status))
          + (o.issue_status !== 'none' ? ' • Báo lỗi: ' + esc(o.issue_status) : '') + '</div></div>'
          + '<button class="btn primary sm" data-ord="' + esc(o.id) + '">'
          + (o.status === 'paid' ? 'Xem thông tin acc' : 'Chi tiết / QR') + '</button></div>';
      }).join('');
      box.querySelectorAll('[data-ord]').forEach(function (b) {
        b.onclick = function () { openOrderModal(b.getAttribute('data-ord')); };
      });
    } catch (err) {
      box.innerHTML = '<div class="errText">' + esc(err.message) + '</div>';
    }
  }

  function openAuthModal(mode) {
    var isReg = mode === 'register';
    var tsKey = state.config.turnstile_site_key || '';
    var html = '<div class="tabs">'
      + '<button class="tab' + (!isReg ? ' active' : '') + '" id="tabLogin">Đăng nhập</button>'
      + '<button class="tab' + (isReg ? ' active' : '') + '" id="tabReg">Đăng ký</button></div>'
      + '<form id="authForm" class="col">'
      + '<input class="inp" id="aEmail" type="email" autocomplete="email" required placeholder="Email">'
      + (isReg ? '<input class="inp" id="aName" autocomplete="name" placeholder="Tên hiển thị">' : '')
      + '<input class="inp" id="aPass" type="password" autocomplete="' + (isReg ? 'new-password' : 'current-password') + '" required minlength="8" placeholder="Mật khẩu (>= 8 ký tự)">'
      + (tsKey ? '<div id="tsWidget"></div>' : '')
      + '<div id="authErr" class="errText"></div>'
      + '<button class="btn primary" type="submit">' + (isReg ? 'Tạo tài khoản' : 'Đăng nhập') + '</button>'
      + '</form>';
    openModal(isReg ? 'Đăng ký tài khoản' : 'Đăng nhập bằng Email', html);

    var tsToken = '';
    if (tsKey && window.turnstile) {
      window.turnstile.render('#tsWidget', {
        sitekey: tsKey,
        callback: function (tok) { tsToken = tok; }
      });
    }

    el('tabLogin').onclick = function () { openAuthModal('login'); };
    el('tabReg').onclick = function () { openAuthModal('register'); };
    el('authForm').onsubmit = async function (e) {
      e.preventDefault();
      el('authErr').textContent = '';
      try {
        var payload = {
          email: el('aEmail').value.trim(),
          password: el('aPass').value,
          turnstile_token: tsToken
        };
        if (isReg) payload.display_name = el('aName').value.trim();
        var res = await api(isReg ? '/api/auth/register' : '/api/auth/login', { method: 'POST', json: payload });
        state.user = res.user;
        state.csrf = res.csrf_token;
        renderNav();
        closeModal();
        toast('Xin chào ' + state.user.email);
        if (state.pendingBuyAccountId) {
          var accId = state.pendingBuyAccountId;
          state.pendingBuyAccountId = null;
          openAccountDetail(accId, true);
        }
      } catch (err) {
        el('authErr').textContent = err.message;
      }
    };
  }

  // --- Admin & CTV Panel ---
  function renderAdmin() {
    if (!state.user || (state.user.role !== 'admin' && state.user.role !== 'ctv')) return;
    var isAdmin = state.user.role === 'admin';
    var tabs = isAdmin
      ? [
          ['stats', 'Doanh thu'],
          ['stock', 'Kho acc'],
          ['csv', 'Nhập CSV'],
          ['orders', 'Đơn hàng'],
          ['coupons', 'Mã giảm giá'],
          ['users', 'Phân quyền'],
          ['settings', 'Cài đặt']
        ]
      : [
          ['stock', 'Kho acc của tôi'],
          ['csv', 'Nhập CSV']
        ];

    if (!tabs.some(function (t) { return t[0] === state.adminTab; })) {
      state.adminTab = tabs[0][0];
    }

    el('adminTabs').innerHTML = tabs.map(function (t) {
      return '<button class="tab' + (state.adminTab === t[0] ? ' active' : '') + '" data-atab="' + t[0] + '">' + t[1] + '</button>';
    }).join('');
    el('adminTabs').querySelectorAll('[data-atab]').forEach(function (b) {
      b.onclick = function () { state.adminTab = b.getAttribute('data-atab'); renderAdmin(); };
    });

    if (state.adminTab === 'stats') loadAdminStats();
    else if (state.adminTab === 'stock') loadAdminStock();
    else if (state.adminTab === 'csv') renderAdminCsv();
    else if (state.adminTab === 'orders') loadAdminOrders();
    else if (state.adminTab === 'coupons') loadAdminCoupons();
    else if (state.adminTab === 'users') loadAdminUsers();
    else if (state.adminTab === 'settings') loadAdminSettings();
  }

  async function loadAdminStats() {
    var body = el('adminBody');
    body.innerHTML = '<div class="muted">Đang tải thống kê...</div>';
    try {
      var res = await api('/api/admin/stats');
      var s = res.stats;
      body.innerHTML = '<div class="stats">'
        + '<div class="stat"><span class="muted">Tổng doanh thu (đã TT)</span><b>' + vnd(s.total_revenue_vnd) + '</b></div>'
        + '<div class="stat"><span class="muted">Doanh thu hôm nay</span><b>' + vnd(s.today_revenue_vnd) + '</b></div>'
        + '<div class="stat"><span class="muted">Đơn đã thanh toán</span><b>' + esc(s.paid_orders) + '</b></div>'
        + '<div class="stat"><span class="muted">Đơn hoàn tiền</span><b>' + esc(s.refunded_orders || 0) + ' (' + vnd(s.refunded_vnd || 0) + ')</b></div>'
        + '<div class="stat"><span class="muted">Acc còn sẵn</span><b>' + esc(s.available_stock) + '</b></div>'
        + '<div class="stat"><span class="muted">Acc đã bán</span><b>' + esc(s.sold_stock) + '</b></div>'
        + '<div class="stat"><span class="muted">Báo lỗi đang mở</span><b>' + esc(s.open_issues) + '</b></div>'
        + '</div>';
    } catch (err) { body.innerHTML = '<div class="errText">' + esc(err.message) + '</div>'; }
  }

  async function loadAdminStock() {
    var body = el('adminBody');
    body.innerHTML = '<div class="col">'
      + '<form id="addAccForm" class="box col"><strong>Thêm acc mới (dán link ảnh https://)</strong>'
      + '<div class="row"><input class="inp" id="nTitle" placeholder="Tiêu đề acc" required style="flex:2">'
      + '<input class="inp" id="nPrice" type="number" placeholder="Giá bán VND" required style="flex:1">'
      + '<input class="inp" id="nOrigPrice" type="number" placeholder="Giá gốc (tạo Flash Sale -%)" style="flex:1"></div>'
      + '<div class="row">'
      + '<select class="inp" id="nLogin" style="flex:1"><option value="Garena">Garena</option><option value="Facebook">Facebook</option><option value="Google">Google</option><option value="VK">VK</option></select>'
      + '<input class="inp" id="nRank" placeholder="Rank" style="flex:1">'
      + '<input class="inp" id="nLevel" type="number" value="50" placeholder="Level" style="flex:1">'
      + '<input class="inp" id="nSkins" type="number" value="0" placeholder="Số skin" style="flex:1"></div>'
      + '<div class="row"><input class="inp" id="nGuns" placeholder="Skin súng nổi bật (VD: MP40 Mãng Xà)" style="flex:2">'
      + '<input class="inp" id="nChars" placeholder="Nhân vật (tuỳ chọn)" style="flex:1"></div>'
      + '<div class="row"><input class="inp" id="nUser" placeholder="Tài khoản đăng nhập" required style="flex:1">'
      + '<input class="inp" id="nPass" placeholder="Mật khẩu" required style="flex:1">'
      + '<input class="inp" id="nRec" placeholder="2FA / Email khôi phục" style="flex:1"></div>'
      + '<input class="inp" id="nImgUrl" type="url" required placeholder="Link ảnh chính https://... (bắt buộc)">'
      + '<textarea class="inp" id="nExtraImgs" rows="2" placeholder="Link ảnh phụ (tuỳ chọn, mỗi dòng 1 URL https://...)"></textarea>'
      + '<textarea class="inp" id="nDesc" rows="2" placeholder="Mô tả chi tiết"></textarea>'
      + '<button class="btn primary" type="submit">Lưu acc vào kho</button></form>'
      + '<div id="stockTbl" class="box muted">Đang tải danh sách kho...</div></div>';

    el('addAccForm').onsubmit = async function (e) {
      e.preventDefault();
      try {
        var extra = parseExtraImageUrls(el('nExtraImgs').value);
        var payload = {
          title: el('nTitle').value,
          price_vnd: Number(el('nPrice').value),
          login_type: el('nLogin').value,
          rank_name: el('nRank').value,
          level: Number(el('nLevel').value || 1),
          skin_count: Number(el('nSkins').value || 0),
          gun_skins: el('nGuns').value,
          characters: el('nChars').value,
          description: el('nDesc').value,
          image_url: el('nImgUrl').value.trim(),
          images: extra,
          credentials: {
            username: el('nUser').value,
            password: el('nPass').value,
            recovery: el('nRec').value,
            login_type: el('nLogin').value
          }
        };
        if (el('nOrigPrice').value) payload.original_price_vnd = Number(el('nOrigPrice').value);
        await api('/api/manage/accounts', { method: 'POST', json: payload });
        toast('Đã thêm acc mới!');
        loadAdminStock();
      } catch (err) { toast('Lỗi: ' + err.message); }
    };

    try {
      var list = await api('/api/manage/accounts');
      el('stockTbl').innerHTML = '<div class="tblWrap"><table><thead><tr><th>Mã</th><th>Tiêu đề</th><th>Login</th><th>Giá</th><th>Trạng thái</th><th>Thao tác</th></tr></thead><tbody>'
        + list.items.map(function (a) {
            var canEdit = state.user.role === 'admin' || a.status === 'available';
            return '<tr><td>#' + esc(a.code) + '</td><td>' + esc(a.title) + '</td><td>' + esc(a.login_type)
              + '</td><td>' + vnd(a.price_vnd) + '</td><td>' + esc(statusLabel(a.status)) + '</td><td>'
              + (canEdit ? '<button class="btn outline sm" data-edit-acc="' + esc(a.id) + '">Sửa</button>' : '-')
              + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      el('stockTbl').querySelectorAll('[data-edit-acc]').forEach(function (btn) {
        btn.onclick = function () { openEditAccountModal(btn.getAttribute('data-edit-acc')); };
      });
    } catch (err) {
      el('stockTbl').innerHTML = '<div class="errText">' + esc(err.message) + '</div>';
    }
  }

  async function openEditAccountModal(id) {
    try {
      var res = await api('/api/manage/accounts/' + encodeURIComponent(id));
      var a = res.account;
      var mainImg = (a.images && a.images[0]) || a.image_url || '';
      var otherImgs = (a.images || []).slice(1).join(NL);
      var html = '<form id="editAccForm" class="col">'
        + '<input class="inp" id="eTitle" value="' + esc(a.title) + '" required placeholder="Tiêu đề">'
        + '<div class="row"><input class="inp" id="ePrice" type="number" value="' + esc(a.price_vnd) + '" required placeholder="Giá bán VND" style="flex:1">'
        + '<input class="inp" id="eOrigPrice" type="number" value="' + esc(a.original_price_vnd || '') + '" placeholder="Giá gốc (tuỳ chọn)" style="flex:1"></div>'
        + '<input class="inp" id="eImgUrl" type="url" value="' + esc(mainImg) + '" required placeholder="Link ảnh chính https://...">'
        + '<textarea class="inp" id="eExtraImgs" rows="3" placeholder="Link ảnh phụ (mỗi dòng 1 URL https://...)">' + esc(otherImgs) + '</textarea>'
        + '<input class="inp" id="eGuns" value="' + esc(a.gun_skins || '') + '" placeholder="Skin súng nổi bật">'
        + '<textarea class="inp" id="eDesc" rows="2" placeholder="Mô tả">' + esc(a.description || '') + '</textarea>'
        + '<button class="btn primary" type="submit">Lưu thay đổi</button></form>';
      openModal('Sửa acc #' + a.code, html);
      el('editAccForm').onsubmit = async function (e) {
        e.preventDefault();
        try {
          var patch = {
            title: el('eTitle').value,
            price_vnd: Number(el('ePrice').value),
            original_price_vnd: el('eOrigPrice').value ? Number(el('eOrigPrice').value) : null,
            image_url: el('eImgUrl').value.trim(),
            images: parseExtraImageUrls(el('eExtraImgs').value),
            gun_skins: el('eGuns').value,
            description: el('eDesc').value
          };
          await api('/api/manage/accounts/' + encodeURIComponent(id), { method: 'PATCH', json: patch });
          toast('Đã cập nhật acc!');
          closeModal();
          loadAdminStock();
        } catch (err) { toast('Lỗi sửa: ' + err.message); }
      };
    } catch (err) { toast('Lỗi tải acc: ' + err.message); }
  }

  function renderAdminCsv() {
    el('adminBody').innerHTML = '<div class="box col"><strong>Nhập acc hàng loạt (CSV có cột image_url hoặc gạch đứng)</strong>'
      + '<div class="muted">Định dạng nhanh: <code>tai_khoan|mat_khau|2fa_hoac_email|Garena/FB/Google/VK|gia_vnd|tieu_de|image_url|rank|level|so_skin|skin_sung</code></div>'
      + '<div class="muted">Hoặc CSV tiêu đề: <code>username,password,recovery,login_type,price_vnd,title,image_url,rank_name,level,skin_count,gun_skins</code></div>'
      + '<textarea class="inp" id="csvInput" rows="8" placeholder="user1|pass1|rec1@mail.com|Garena|150000|Acc VIP MP40|https://i.imgur.com/demo1.png|Huyen Thoai|65|120|MP40 Mang Xa"></textarea>'
      + '<div class="row">'
      + '<input class="inp" id="csvDefPrice" type="number" placeholder="Giá mặc định (tuỳ chọn)" style="flex:1">'
      + '<input class="inp" id="csvDefImg" type="url" placeholder="Link ảnh mặc định https://... (tuỳ chọn)" style="flex:2">'
      + '<button class="btn primary" id="btnImportCsv">Import kho</button></div>'
      + '<div id="csvResult"></div></div>';

    el('btnImportCsv').onclick = async function () {
      try {
        var r = await api('/api/manage/accounts/import-csv', {
          method: 'POST',
          json: {
            csv: el('csvInput').value,
            default_price_vnd: Number(el('csvDefPrice').value || 0),
            default_image_url: el('csvDefImg').value.trim()
          }
        });
        el('csvResult').innerHTML = '<div class="okText">Đã nhập thành công: ' + r.insertedCount + ' acc.</div>'
          + (r.errors.length ? '<div class="errText">Lỗi (' + r.errors.length + '): '
            + r.errors.map(function (e) { return 'Dòng ' + e.line + ': ' + esc(e.reason); }).join(' | ') + '</div>' : '');
      } catch (err) {
        el('csvResult').innerHTML = '<div class="errText">' + esc(err.message) + '</div>';
      }
    };
  }

  async function loadAdminOrders() {
    var body = el('adminBody');
    body.innerHTML = '<div class="muted">Đang tải đơn hàng...</div>';
    try {
      var res = await api('/api/admin/orders');
      body.innerHTML = '<div class="box tblWrap"><table><thead><tr><th>Mã đơn</th><th>Khách</th><th>Acc</th><th>Tiền</th><th>Trạng thái</th><th>Báo lỗi</th><th>Thao tác</th></tr></thead><tbody>'
        + res.orders.map(function (o) {
            return '<tr><td>' + esc(o.order_code) + '</td><td>' + esc(o.buyer_email) + '</td><td>#' + esc(o.account_code)
              + '</td><td>' + vnd(o.amount_vnd) + '</td><td>' + esc(statusLabel(o.status)) + '</td><td>'
              + esc(o.issue_status) + (o.issue_note ? ': ' + esc(o.issue_note) : '') + '</td><td class="row">'
              + (o.status === 'paid' ? '<button class="btn danger sm" data-refund="' + esc(o.id) + '">Hoàn tiền</button>' : '')
              + (o.issue_status === 'reported' ? '<button class="btn outline sm" data-resolve="' + esc(o.id) + '">Đã xử lý</button>' : '')
              + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      body.querySelectorAll('[data-refund]').forEach(function (b) {
        b.onclick = async function () {
          await api('/api/admin/orders/' + encodeURIComponent(b.getAttribute('data-refund')), { method: 'PATCH', json: { status: 'refunded' } });
          toast('Đã đánh dấu hoàn tiền');
          loadAdminOrders();
        };
      });
      body.querySelectorAll('[data-resolve]').forEach(function (b) {
        b.onclick = async function () {
          await api('/api/admin/orders/' + encodeURIComponent(b.getAttribute('data-resolve')), { method: 'PATCH', json: { issue_status: 'resolved' } });
          toast('Đã cập nhật xử lý lỗi');
          loadAdminOrders();
        };
      });
    } catch (err) { body.innerHTML = '<div class="errText">' + esc(err.message) + '</div>'; }
  }

  async function loadAdminCoupons() {
    var body = el('adminBody');
    body.innerHTML = '<div class="col">'
      + '<form id="cForm" class="box row">'
      + '<input class="inp" id="cCode" placeholder="Mã (VD: GIAM20K)" required style="flex:1">'
      + '<select class="inp" id="cType" style="width:120px"><option value="fixed">Giảm tiền</option><option value="percent">Giảm %</option></select>'
      + '<input class="inp" id="cVal" type="number" placeholder="Giá trị" required style="width:120px">'
      + '<input class="inp" id="cMin" type="number" placeholder="Đơn tối thiểu" style="width:130px">'
      + '<input class="inp" id="cLim" type="number" placeholder="Lượt dùng (0=∞)" style="width:130px">'
      + '<button class="btn primary" type="submit">Tạo mã</button></form>'
      + '<div id="cList" class="box muted">Đang tải...</div></div>';

    el('cForm').onsubmit = async function (e) {
      e.preventDefault();
      try {
        await api('/api/admin/coupons', {
          method: 'POST',
          json: {
            code: el('cCode').value,
            discount_type: el('cType').value,
            discount_value: Number(el('cVal').value),
            min_order_vnd: Number(el('cMin').value || 0),
            usage_limit: Number(el('cLim').value || 0)
          }
        });
        toast('Đã tạo coupon');
        loadAdminCoupons();
      } catch (err) { toast(err.message); }
    };

    try {
      var res = await api('/api/admin/coupons');
      el('cList').innerHTML = '<div class="tblWrap"><table><thead><tr><th>Mã</th><th>Giảm</th><th>Đơn tối thiểu</th><th>Đã dùng</th><th>Trạng thái</th></tr></thead><tbody>'
        + res.coupons.map(function (c) {
            return '<tr><td><b>' + esc(c.code) + '</b></td><td>'
              + (c.discount_type === 'percent' ? esc(c.discount_value) + '%' : vnd(c.discount_value))
              + '</td><td>' + vnd(c.min_order_vnd) + '</td><td>' + esc(c.used_count) + '/' + (c.usage_limit || '∞')
              + '</td><td><button class="btn outline sm" data-ctog="' + esc(c.id) + '" data-next="' + (c.is_active ? '0' : '1') + '">'
              + (c.is_active ? 'Đang bật' : 'Đã tắt') + '</button></td></tr>';
          }).join('') + '</tbody></table></div>';
      el('cList').querySelectorAll('[data-ctog]').forEach(function (b) {
        b.onclick = async function () {
          await api('/api/admin/coupons/' + encodeURIComponent(b.getAttribute('data-ctog')), {
            method: 'PATCH',
            json: { is_active: b.getAttribute('data-next') === '1' }
          });
          loadAdminCoupons();
        };
      });
    } catch (err) { el('cList').innerHTML = '<div class="errText">' + esc(err.message) + '</div>'; }
  }

  async function loadAdminUsers() {
    var body = el('adminBody');
    body.innerHTML = '<div class="muted">Đang tải danh sách tài khoản...</div>';
    try {
      var res = await api('/api/admin/users');
      body.innerHTML = '<div class="box tblWrap"><table><thead><tr><th>Email</th><th>Tên</th><th>Quyền</th><th>Trạng thái</th></tr></thead><tbody>'
        + res.users.map(function (u) {
            return '<tr><td>' + esc(u.email) + '</td><td>' + esc(u.display_name) + '</td><td>'
              + '<select class="inp" data-urole="' + esc(u.id) + '">'
              + '<option value="customer"' + (u.role === 'customer' ? ' selected' : '') + '>customer</option>'
              + '<option value="ctv"' + (u.role === 'ctv' ? ' selected' : '') + '>ctv</option>'
              + '<option value="admin"' + (u.role === 'admin' ? ' selected' : '') + '>admin</option>'
              + '</select></td><td>' + (u.is_active ? 'Hoạt động' : 'Khoá') + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      body.querySelectorAll('[data-urole]').forEach(function (sel) {
        sel.onchange = async function () {
          try {
            await api('/api/admin/users/' + encodeURIComponent(sel.getAttribute('data-urole')), {
              method: 'PATCH',
              json: { role: sel.value }
            });
            toast('Đã cập nhật quyền');
          } catch (err) { toast(err.message); loadAdminUsers(); }
        };
      });
    } catch (err) { body.innerHTML = '<div class="errText">' + esc(err.message) + '</div>'; }
  }

  async function loadAdminSettings() {
    var body = el('adminBody');
    body.innerHTML = '<div class="muted">Đang tải...</div>';
    try {
      var res = await api('/api/admin/settings');
      var s = res.settings;
      body.innerHTML = '<form id="setForm" class="box col">'
        + '<label>Tên shop<input class="inp" id="sName" value="' + esc(s.shop_name) + '"></label>'
        + '<label>Thông báo đầu trang<input class="inp" id="sAnn" value="' + esc(s.announcement) + '"></label>'
        + '<label>Link Zalo (https://zalo.me/...)<input class="inp" id="sZalo" value="' + esc(s.support_zalo) + '"></label>'
        + '<label>Link Facebook<input class="inp" id="sFb" value="' + esc(s.support_facebook) + '"></label>'
        + '<label>Link Telegram<input class="inp" id="sTg" value="' + esc(s.support_telegram) + '"></label>'
        + '<button class="btn primary" type="submit">Lưu cài đặt</button></form>';
      el('setForm').onsubmit = async function (e) {
        e.preventDefault();
        try {
          var updated = await api('/api/admin/settings', {
            method: 'PUT',
            json: {
              shop_name: el('sName').value,
              announcement: el('sAnn').value,
              support_zalo: el('sZalo').value,
              support_facebook: el('sFb').value,
              support_telegram: el('sTg').value
            }
          });
          state.config = Object.assign(state.config, updated.settings);
          renderSupport();
          toast('Đã lưu cài đặt!');
        } catch (err) { toast(err.message); }
      };
    } catch (err) { body.innerHTML = '<div class="errText">' + esc(err.message) + '</div>'; }
  }

  // --- Wire global events ---
  el('brandBtn').onclick = function () { setView('shop'); };
  el('navShop').onclick = function () { setView('shop'); };
  el('navFlash').onclick = function () {
    if (state.view !== 'shop') setView('shop');
    var sec = el('flashSaleSection');
    if (sec) sec.scrollIntoView({ behavior: 'smooth' });
  };
  el('navOrders').onclick = function () { setView('orders'); };
  el('navAdmin').onclick = function () { setView('admin'); };
  el('backToShopBtn').onclick = function () { setView('shop'); };
  el('adminBackBtn').onclick = function () { setView('shop'); };
  el('heroOrdersBtn').onclick = function () {
    if (!state.user) openAuthModal('login');
    else setView('orders');
  };
  el('themeToggle').onclick = function () {
    applyTheme(!document.body.classList.contains('dark'));
  };
  el('navAuth').onclick = function () { openAuthModal('login'); };
  el('navRegister').onclick = function () { openAuthModal('register'); };
  el('navLogout').onclick = async function () {
    try { await api('/api/auth/logout', { method: 'POST' }); } catch (e) {}
    state.user = null;
    state.csrf = null;
    renderNav();
    setView('shop');
    toast('Đã đăng xuất');
  };
  el('headerSearchForm').onsubmit = function (e) {
    e.preventDefault();
    el('fQ').value = el('headerQ').value;
    if (state.view !== 'shop') setView('shop');
    else loadCatalog();
  };
  el('fApply').onclick = function () {
    el('headerQ').value = el('fQ').value;
    loadCatalog();
  };
  el('fReset').onclick = resetFilters;
  el('priceTiers').querySelectorAll('[data-tier]').forEach(function (card) {
    card.onclick = function () { applyPriceTier(card.getAttribute('data-tier')); };
  });
  el('catChips').querySelectorAll('[data-chip]').forEach(function (chip) {
    chip.onclick = function () { applyQuickChip(chip.getAttribute('data-chip')); };
  });
  el('footTierUnder100').onclick = function (e) { e.preventDefault(); setView('shop'); applyPriceTier('under100'); };
  el('footTierOver500').onclick = function (e) { e.preventDefault(); setView('shop'); applyPriceTier('over500'); };
  el('mobileNav').querySelectorAll('[data-mnav]').forEach(function (btn) {
    btn.onclick = function () {
      var k = btn.getAttribute('data-mnav');
      if (k === 'shop') setView('shop');
      else if (k === 'search') {
        if (state.view !== 'shop') setView('shop');
        if (el('fQ')) { el('fQ').scrollIntoView({ behavior: 'smooth', block: 'center' }); el('fQ').focus(); }
      } else if (k === 'orders') {
        if (!state.user) openAuthModal('login');
        else setView('orders');
      } else if (k === 'account') {
        if (!state.user) openAuthModal('login');
        else if (state.user.role === 'admin' || state.user.role === 'ctv') setView('admin');
        else setView('orders');
      }
    };
  });
  el('modalClose').onclick = closeModal;
  el('modalBg').onclick = function (e) { if (e.target === el('modalBg')) closeModal(); };
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeModal(); });

  async function init() {
    initTheme();
    startFlashCountdown();
    try {
      var results = await Promise.all([api('/api/config'), api('/api/auth/me')]);
      state.config = results[0];
      state.user = results[1].user;
      state.csrf = results[1].csrf_token;
      renderSupport();
      renderNav();
      loadCatalog();
      loadShopMetaAndFlash();
    } catch (err) {
      toast('Lỗi khởi tạo: ' + err.message);
    }
  }
  init();
})();`;

export function renderAppHtml(settings = {}, env = {}) {
  const shopName = escapeHtml(settings.shop_name || env.SHOP_NAME || 'FF Zone Shop');
  const turnstileSiteKey = String(env.TURNSTILE_SITE_KEY || '').trim();
  const turnstileScript = turnstileSiteKey
    ? '<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>'
    : '';

  return `<!doctype html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${shopName} - Shop Acc Free Fire Uy Tín Tự Động</title>
${turnstileScript}
<style>
:root{
  --bg:#EEF5FB;--surf:#FFFFFF;--surf2:#F4F8FD;--chipBg:#EAF2FC;--chipText:#1E3A5F;
  --line:#DCE7F5;--text:#0F172A;--muted:#526480;--dim:#7B8DA6;
  --blue:#0066FF;--blueHover:#0052CC;--red:#E11D48;--pinkBg:#FFF0F3;--pinkLine:#FECDD3;
  --ok:#16A34A;--warn:#D97706;--shadow:0 6px 20px rgba(15,23,42,.06);--r:16px;
}
body.dark{
  --bg:#0B1220;--surf:#111B2E;--surf2:#172540;--chipBg:#1C2D4F;--chipText:#CBD5E1;
  --line:rgba(148,163,184,.18);--text:#F8FAFC;--muted:#94A3B8;--dim:#64748B;
  --blue:#2563EB;--blueHover:#1D4ED8;--red:#F43F5E;--pinkBg:rgba(244,63,94,.12);--pinkLine:rgba(244,63,94,.35);
  --shadow:0 10px 26px rgba(0,0,0,.38);
}
*{box-sizing:border-box}
html{scroll-behavior:smooth}
body{
  margin:0;min-height:100vh;display:flex;flex-direction:column;
  font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;
  background:var(--bg);color:var(--text);line-height:1.45;transition:background .18s,color .18s;
}
a{color:var(--blue);text-decoration:none}
button,input,select,textarea{font:inherit;color:inherit}
code{background:var(--surf2);border:1px solid var(--line);padding:2px 6px;border-radius:6px;font-size:12.5px}

/* Sticky White Header */
header{
  position:sticky;top:0;z-index:30;
  background:var(--surf);border-bottom:1px solid var(--line);
  box-shadow:0 2px 12px rgba(15,23,42,.05);
}
.nav{
  max-width:1240px;margin:0 auto;padding:10px 14px;
  display:flex;align-items:center;gap:10px;flex-wrap:wrap;
}
.brand{
  display:flex;align-items:center;gap:8px;cursor:pointer;
  font-weight:900;font-size:18px;color:var(--text);white-space:nowrap;
}
.brandMark{
  width:34px;height:34px;border-radius:10px;display:inline-flex;align-items:center;justify-content:center;
  background:linear-gradient(135deg,#0066FF,#0EA5E9);box-shadow:0 4px 12px rgba(0,102,255,.32);
}
.brandTag{
  font-size:10.5px;font-weight:800;padding:2px 8px;border-radius:99px;
  background:rgba(0,102,255,.12);color:var(--blue);
}
.menuLinks{display:flex;align-items:center;gap:4px}
.menuBtn{
  border:0;background:transparent;color:var(--muted);padding:7px 10px;border-radius:99px;
  cursor:pointer;font-weight:700;font-size:13.5px;
}
.menuBtn:hover{background:var(--surf2);color:var(--blue)}
.navSearch{
  flex:1 1 190px;max-width:300px;display:flex;align-items:center;gap:6px;
  background:var(--surf2);border:1px solid var(--line);border-radius:99px;padding:3px 5px 3px 13px;
}
.navSearch:focus-within{border-color:var(--blue)}
.navSearch input{flex:1;min-width:0;border:0;background:transparent;outline:none;font-size:13.5px}
.navSearch button{
  border:0;background:var(--blue);color:#fff;font-weight:700;font-size:12px;
  padding:6px 12px;border-radius:99px;cursor:pointer;
}
.navActions{display:flex;align-items:center;gap:7px;margin-left:auto;flex-wrap:wrap}
.iconBtn{
  width:34px;height:34px;border-radius:99px;border:1px solid var(--line);
  background:var(--surf2);cursor:pointer;display:inline-flex;align-items:center;justify-content:center;font-size:15px;
}
.iconBtn:hover{border-color:var(--blue)}
.userPill{
  font-size:12px;color:var(--chipText);background:var(--chipBg);
  padding:5px 10px;border-radius:99px;max-width:190px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;
}

/* Buttons & Inputs */
.btn{
  border:1px solid var(--line);background:var(--surf);color:var(--text);
  padding:8px 14px;border-radius:99px;cursor:pointer;font-weight:700;font-size:13.5px;
  transition:all .15s ease;
}
.btn:hover{border-color:var(--blue);color:var(--blue)}
.btn.primary{background:var(--blue);border-color:var(--blue);color:#fff;box-shadow:0 4px 14px rgba(0,102,255,.25)}
.btn.primary:hover{background:var(--blueHover);color:#fff;transform:translateY(-1px)}
.btn.outline{background:transparent;border-color:var(--blue);color:var(--blue)}
.btn.outline:hover{background:rgba(0,102,255,.08)}
.btn.danger{background:rgba(225,29,72,.12);border-color:rgba(225,29,72,.45);color:var(--red)}
.btn.sm{padding:6px 11px;font-size:12.5px}
.btn:disabled{opacity:.48;cursor:not-allowed;transform:none}
.inp{
  width:100%;background:var(--surf);border:1px solid var(--line);border-radius:10px;
  padding:9px 11px;color:var(--text);font-size:13.5px;outline:none;transition:border-color .15s;
}
.inp:focus{border-color:var(--blue)}

.wrap{max-width:1240px;width:100%;margin:0 auto;padding:16px 14px 48px;flex:1}

/* Hero: Banner Left + TOP NAP / GIAO DICH Card Right */
.heroGrid{display:grid;grid-template-columns:minmax(0,1.75fr) minmax(290px,1fr);gap:14px;margin-bottom:14px}
@media(max-width:900px){.heroGrid{grid-template-columns:1fr}}
.heroBanner{
  position:relative;overflow:hidden;border-radius:18px;padding:24px 22px;color:#fff;
  background:linear-gradient(135deg,#0043C2 0%,#0066FF 52%,#0EA5E9 100%);
  box-shadow:0 12px 28px rgba(0,102,255,.22);display:flex;flex-direction:column;justify-content:space-between;
}
.heroBanner::after{
  content:"";position:absolute;right:-60px;top:-60px;width:240px;height:240px;border-radius:50%;
  background:rgba(255,255,255,.12);pointer-events:none;
}
.heroTag{
  display:inline-flex;align-items:center;gap:6px;width:fit-content;font-size:11.5px;font-weight:800;
  background:rgba(255,255,255,.18);padding:4px 11px;border-radius:99px;margin-bottom:10px;
}
.heroBanner h1{margin:0 0 8px;font-size:clamp(22px,3.2vw,30px);font-weight:900;line-height:1.2}
.heroBanner p{margin:0 0 16px;font-size:14px;color:rgba(255,255,255,.92);max-width:560px}
.heroBadges{display:flex;gap:8px;flex-wrap:wrap;margin-bottom:16px}
.heroBadges span{
  font-size:12px;font-weight:700;background:rgba(15,23,42,.22);padding:5px 10px;border-radius:99px;
}
.heroCtas{display:flex;gap:10px;flex-wrap:wrap}
.btnWhite{
  background:#fff;color:#0052CC;border:0;padding:9px 18px;border-radius:99px;
  font-weight:800;font-size:13.5px;cursor:pointer;
}
.btnWhite:hover{background:#F0F7FF}
.btnGlass{
  background:rgba(255,255,255,.16);color:#fff;border:1px solid rgba(255,255,255,.38);
  padding:9px 16px;border-radius:99px;font-weight:700;font-size:13.5px;cursor:pointer;
}

.topCard{
  background:var(--surf);border:1px solid var(--line);border-radius:18px;padding:15px;
  box-shadow:var(--shadow);display:flex;flex-direction:column;
}
.topHead{
  display:flex;align-items:center;justify-content:space-between;gap:8px;
  padding-bottom:10px;margin-bottom:10px;border-bottom:1px solid var(--line);
}
.topHead strong{font-size:14.5px;font-weight:900;color:var(--red)}
.topHead span{font-size:11.5px;font-weight:700;background:var(--chipBg);color:var(--blue);padding:3px 9px;border-radius:99px}
.topList{display:flex;flex-direction:column;gap:8px;flex:1}
.topRow{
  display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:12px;background:var(--surf2);
}
.topRank{font-size:16px;font-weight:900;width:26px;text-align:center;flex-shrink:0}
.topInfo{min-width:0;flex:1}
.topInfo b{display:block;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.topInfo span{display:block;font-size:11.5px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.topAmt{font-weight:900;font-size:13px;color:var(--blue);white-space:nowrap}
.topEmpty{
  margin:auto 0;text-align:center;padding:18px 12px;border-radius:12px;
  background:var(--surf2);border:1px dashed var(--line);
}
.topEmpty b{display:block;font-size:13.5px;margin-bottom:4px}
.topEmpty p{margin:0;font-size:12px;color:var(--muted)}

/* Meta Cards: Available / Sold / VietQR / 10m Lock */
.metaGrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:16px}
@media(max-width:760px){.metaGrid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.metaCard{
  background:var(--surf);border:1px solid var(--line);border-radius:14px;padding:12px 14px;
  box-shadow:var(--shadow);display:flex;align-items:center;gap:11px;
}
.metaIco{
  width:38px;height:38px;border-radius:11px;flex-shrink:0;display:flex;align-items:center;justify-content:center;
  background:var(--chipBg);font-size:18px;
}
.metaCard b{display:block;font-size:18px;font-weight:900;color:var(--blue);line-height:1.15}
.metaCard span{display:block;font-size:12px;color:var(--muted)}

/* FLASH SALE Pale Pink Section */
.flashSec{
  background:var(--pinkBg);border:1px solid var(--pinkLine);border-radius:18px;
  padding:15px;margin-bottom:18px;
}
.flashHead{
  display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;margin-bottom:12px;
}
.flashTitle{display:flex;align-items:center;gap:9px;font-size:17px;font-weight:900;color:var(--red)}
.fsClock{display:inline-flex;align-items:center;gap:4px;font-size:12.5px;font-weight:800;color:var(--red)}
.fsBox{background:var(--red);color:#fff;padding:3px 7px;border-radius:7px;min-width:28px;text-align:center}
.flashTrack{
  display:flex;gap:12px;overflow-x:auto;padding-bottom:6px;scroll-snap-type:x mandatory;scrollbar-width:thin;
}
.fsCard{flex:0 0 265px;scroll-snap-align:start}
.fsEmpty{
  width:100%;padding:16px;border-radius:12px;background:var(--surf);border:1px dashed var(--pinkLine);
  font-size:13px;color:var(--muted);text-align:center;
}

/* Price Category Cards + Filter Bar */
.secTitle{display:flex;justify-content:space-between;align-items:center;margin:0 0 11px;gap:10px;flex-wrap:wrap}
.secTitle h2{margin:0;font-size:18px;font-weight:900}
.tierGrid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px;margin-bottom:12px}
@media(max-width:760px){.tierGrid{grid-template-columns:repeat(2,minmax(0,1fr))}}
.tierCard{
  text-align:left;cursor:pointer;padding:13px 14px;border-radius:14px;
  background:var(--surf);border:1.5px solid var(--line);box-shadow:var(--shadow);transition:all .15s;
}
.tierCard:hover{border-color:var(--blue);transform:translateY(-2px)}
.tierCard.active{border-color:var(--blue);background:var(--chipBg);box-shadow:0 6px 18px rgba(0,102,255,.15)}
.tierTag{
  display:inline-block;font-size:10.5px;font-weight:800;padding:2px 8px;border-radius:99px;
  background:rgba(0,102,255,.12);color:var(--blue);margin-bottom:5px;
}
.tierTitle{display:block;font-size:15px;font-weight:900;color:var(--text)}
.tierSub{display:block;font-size:12px;color:var(--muted)}

.chips{display:flex;gap:7px;overflow-x:auto;padding:2px 0 10px;scrollbar-width:thin}
.chip{
  flex-shrink:0;border:1px solid var(--line);background:var(--surf);color:var(--muted);
  padding:6px 13px;border-radius:99px;cursor:pointer;font-size:12.5px;font-weight:700;
}
.chip:hover{border-color:var(--blue);color:var(--blue)}
.chip.active{background:var(--blue);border-color:var(--blue);color:#fff}

.filters{
  display:grid;grid-template-columns:minmax(170px,1.5fr) repeat(4,minmax(115px,1fr)) auto auto;
  gap:8px;background:var(--surf);border:1px solid var(--line);padding:12px;border-radius:14px;
  box-shadow:var(--shadow);margin-bottom:16px;
}
@media(max-width:920px){
  .filters{grid-template-columns:repeat(2,minmax(0,1fr))}
  .filters .fWide{grid-column:1 / -1}
}

/* White Rounded 16px Account Cards */
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(258px,1fr));gap:14px}
@media(max-width:540px){.grid{grid-template-columns:1fr}}
.card{
  background:var(--surf);border:1px solid var(--line);border-radius:16px;overflow:hidden;
  box-shadow:var(--shadow);display:flex;flex-direction:column;
  transition:transform .18s ease,box-shadow .18s ease,border-color .18s ease;
}
.card:hover{transform:translateY(-4px);border-color:var(--blue);box-shadow:0 14px 28px rgba(0,102,255,.14)}
.thumb{aspect-ratio:16/9;background:#0F172A;position:relative;overflow:hidden;cursor:pointer}
.thumb img{width:100%;height:100%;object-fit:cover;display:block;transition:transform .3s ease}
.card:hover .thumb img{transform:scale(1.05)}
.thumb .ph{height:100%;display:flex;align-items:center;justify-content:center;color:#94A3B8;font-size:12.5px}
.idBadge{
  position:absolute;top:9px;left:9px;z-index:2;
  background:rgba(15,23,42,.82);color:#fff;padding:3px 9px;border-radius:99px;font-size:11px;font-weight:800;
}
.discBadge{
  position:absolute;top:9px;right:9px;z-index:2;
  background:var(--red);color:#fff;padding:3px 9px;border-radius:99px;font-size:11.5px;font-weight:900;
  box-shadow:0 4px 10px rgba(225,29,72,.38);
}
.statusTag,.statusCorner{
  position:absolute;z-index:2;padding:3px 9px;border-radius:99px;font-size:11px;font-weight:800;
  background:rgba(255,255,255,.94);
}
.statusTag{top:9px;right:9px}
.statusCorner{bottom:9px;left:9px}
.st-available{color:#15803D}
.st-reserved{color:#B45309}
.st-sold{color:#BE123C}
.cbody{padding:12px 13px 13px;display:flex;flex-direction:column;gap:8px;flex:1}
.ctitle{
  font-weight:800;font-size:14.5px;color:var(--text);cursor:pointer;line-height:1.35;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;
}
.specGrid{display:flex;flex-wrap:wrap;gap:5px}
.specChip{
  font-size:11.5px;font-weight:700;padding:3px 8px;border-radius:8px;
  background:var(--chipBg);color:var(--chipText);
}
.specLine{font-size:12px;color:var(--muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.cardFoot{
  margin-top:auto;padding-top:10px;border-top:1px solid var(--line);
  display:flex;align-items:flex-end;justify-content:space-between;gap:8px;flex-wrap:wrap;
}
.priceCol{display:flex;flex-direction:column}
.orig{font-size:12px;color:var(--dim);text-decoration:line-through;line-height:1.2}
.origPlaceholder{font-size:12px;line-height:1.2}
.price{font-size:18px;font-weight:900;color:var(--blue);line-height:1.15}
.cardBtns{display:flex;gap:6px}

/* Skeleton & Empty States */
@keyframes shimmer{0%{background-position:-200% 0}100%{background-position:200% 0}}
.skel{
  background:linear-gradient(90deg,var(--surf2) 25%,var(--line) 50%,var(--surf2) 75%);
  background-size:200% 100%;animation:shimmer 1.3s infinite linear;border-radius:8px;
}
.skelCard{border-radius:16px;overflow:hidden;background:var(--surf);border:1px solid var(--line)}
.emptyState{
  grid-column:1 / -1;text-align:center;padding:36px 18px;border-radius:16px;
  background:var(--surf);border:1px dashed var(--line);
}
.emptyState h3{margin:0 0 6px;font-size:16.5px}
.emptyState p{margin:0 0 14px;color:var(--muted);font-size:13.5px}

/* Modals */
.modalBg{
  position:fixed;inset:0;background:rgba(15,23,42,.66);backdrop-filter:blur(4px);
  display:none;align-items:center;justify-content:center;padding:14px;z-index:70;overflow-y:auto;
}
.modalBg.open{display:flex}
.modal{
  background:var(--surf);border:1px solid var(--line);border-radius:18px;
  width:100%;max-width:660px;max-height:92vh;overflow-y:auto;padding:18px;
  box-shadow:0 24px 60px rgba(15,23,42,.35);
}
.mhead{
  display:flex;align-items:center;justify-content:space-between;gap:10px;
  border-bottom:1px solid var(--line);padding-bottom:11px;margin-bottom:13px;
}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.col{display:flex;flex-direction:column;gap:9px}
.box{background:var(--surf2);border:1px solid var(--line);border-radius:12px;padding:12px}
.detailMainImg{
  width:100%;aspect-ratio:16/9;border-radius:12px;overflow:hidden;background:#0F172A;
  border:1px solid var(--line);margin-bottom:8px;
}
.detailMainImg img{width:100%;height:100%;object-fit:contain;display:block}
.detailMainImg .ph{height:100%;display:flex;align-items:center;justify-content:center;color:#94A3B8}
.gallery{display:flex;gap:8px;overflow-x:auto;padding-bottom:6px;margin-bottom:10px}
.gallery img{
  height:66px;width:104px;object-fit:cover;border-radius:8px;
  border:2px solid var(--line);flex-shrink:0;cursor:pointer;opacity:.78;
}
.gallery img.active,.gallery img:hover{border-color:var(--blue);opacity:1}
.qrWrap{text-align:center;padding:12px;background:#fff;border-radius:12px;border:1px solid var(--line);max-width:255px;margin:10px auto}
.qrWrap img{max-width:100%;display:block;margin:0 auto}
.credBox{background:rgba(22,163,74,.1);border:1.5px solid var(--ok);border-radius:12px;padding:13px}
.countdownPill{
  display:inline-block;padding:3px 10px;border-radius:99px;font-weight:900;
  background:rgba(217,119,6,.14);color:var(--warn);
}

/* Admin & Tables */
.tabs{display:flex;gap:7px;flex-wrap:wrap;margin-bottom:13px}
.tab{
  padding:8px 14px;border-radius:99px;border:1px solid var(--line);
  background:var(--surf);cursor:pointer;font-size:13px;font-weight:700;color:var(--muted);
}
.tab.active{background:var(--blue);color:#fff;border-color:var(--blue)}
.tblWrap{overflow-x:auto}
table{width:100%;border-collapse:collapse;font-size:13px}
th,td{border-bottom:1px solid var(--line);padding:9px 7px;text-align:left;vertical-align:top}
th{color:var(--muted);font-weight:700;font-size:11.5px;text-transform:uppercase}
.stats{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:10px;margin-bottom:14px}
.stat{background:var(--surf);border:1px solid var(--line);border-radius:14px;padding:13px;box-shadow:var(--shadow)}
.stat b{font-size:20px;display:block;margin-top:4px;color:var(--blue)}

/* 4-Column Footer */
footer{margin-top:auto;background:var(--surf);border-top:1px solid var(--line)}
.footIn{max-width:1240px;margin:0 auto;padding:24px 14px;display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:18px}
@media(max-width:860px){.footIn{grid-template-columns:repeat(2,minmax(0,1fr))}}
@media(max-width:520px){.footIn{grid-template-columns:1fr}}
.footCol h4{margin:0 0 8px;font-size:14px;font-weight:800}
.footCol p,.footCol li{margin:0 0 6px;font-size:13px;color:var(--muted)}
.footCol ul{list-style:none;padding:0;margin:0}
.footLinks{display:flex;gap:8px;flex-wrap:wrap;margin-top:6px}
.supBtn{padding:7px 13px;border-radius:99px;font-weight:700;font-size:12.5px;color:#fff;display:inline-block}
.supBtn.zalo{background:#0068FF}.supBtn.fb{background:#1877F2}.supBtn.tg{background:#229ED9}
.footBottom{border-top:1px solid var(--line);text-align:center;padding:12px 14px;font-size:12px;color:var(--dim)}

/* Mobile Bottom Nav (4 items, mobile only, zero overlap via footer padding) */
.mobileNav{
  display:none;position:fixed;left:0;right:0;bottom:0;z-index:40;
  background:var(--surf);border-top:1px solid var(--line);
  box-shadow:0 -4px 16px rgba(15,23,42,.08);
  grid-template-columns:repeat(4,1fr);padding:6px 4px;
}
.mobileNav button{
  border:0;background:transparent;color:var(--muted);padding:4px 2px;cursor:pointer;
  display:flex;flex-direction:column;align-items:center;gap:2px;font-size:11px;font-weight:700;
}
.mobileNav button.active{color:var(--blue)}
.mobileNav .mIco{font-size:17px;line-height:1}

.toast{
  position:fixed;top:70px;right:14px;background:var(--text);color:var(--surf);
  padding:10px 16px;border-radius:12px;z-index:90;display:none;font-size:13px;font-weight:700;
  box-shadow:0 10px 24px rgba(15,23,42,.25);
}
.muted{color:var(--muted);font-size:13px}
.errText{color:var(--red);font-size:13px}
.okText{color:var(--ok);font-size:13px}
.hidden{display:none!important}
@media(max-width:768px){
  .menuLinks{display:none}
  .navSearch{order:3;flex:1 1 100%;max-width:none}
  .mobileNav{display:grid}
  footer{padding-bottom:62px}
}
</style>
</head>
<body>
<header>
  <nav class="nav" aria-label="Điều hướng chính">
    <div class="brand" id="brandBtn" role="button" tabindex="0">
      <span class="brandMark" aria-hidden="true">
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none"><path d="M13 2L4 14h6l-1 8 9-12h-6l1-8z" fill="#fff"/></svg>
      </span>
      <span id="brandNameText">${shopName}</span>
      <span class="brandTag">FF</span>
    </div>
    <div class="menuLinks">
      <button class="menuBtn" id="navShop">Kho Acc</button>
      <button class="menuBtn" id="navFlash">Flash Sale</button>
      <button class="menuBtn hidden" id="navOrders">Đơn của tôi</button>
      <button class="menuBtn hidden" id="navAdmin">Quản trị</button>
    </div>
    <form class="navSearch" id="headerSearchForm" role="search">
      <input id="headerQ" aria-label="Tìm nick Free Fire" placeholder="Tìm mã nick, skin súng...">
      <button type="submit">Tìm</button>
    </form>
    <div class="navActions">
      <button class="iconBtn" id="themeToggle" type="button" title="Đổi giao diện Sáng / Tối" aria-label="Đổi giao diện Sáng Tối">🌙</button>
      <span class="userPill hidden" id="userLabel"></span>
      <button class="btn outline sm" id="navAuth">Đăng nhập</button>
      <button class="btn primary sm" id="navRegister">Đăng ký</button>
      <button class="btn sm hidden" id="navLogout">Thoát</button>
    </div>
  </nav>
</header>

<main class="wrap">
  <section id="viewShop">
    <div class="heroGrid">
      <div class="heroBanner">
        <div>
          <span class="heroTag">⚡ GIAO ACC FREE FIRE TỰ ĐỘNG 24/7</span>
          <h1>Shop Nick Free Fire Ảnh Thật • Quét VietQR Nhận Ngay</h1>
          <p id="announceBanner">Thanh toán SePay VietQR trực tiếp theo từng đơn — không cần nạp ví trước, giữ nick 10 phút chống trùng và bàn giao tài khoản tự động.</p>
          <div class="heroBadges">
            <span>✓ Giao tự động 5s</span>
            <span>✓ SePay VietQR 0đ phí</span>
            <span>✓ Báo lỗi sai pass nhanh</span>
          </div>
        </div>
        <div class="heroCtas">
          <a class="btnWhite" href="#catalogAnchor">Xem Kho Nick Ngay</a>
          <button class="btnGlass" id="heroOrdersBtn" type="button">Lịch Sử Mua Hàng</button>
        </div>
      </div>

      <aside class="topCard" aria-label="Giao dịch hoàn tất gần đây">
        <div class="topHead">
          <strong>🧾 GIAO DỊCH MỚI NHẤT</strong>
          <span>Dữ liệu thật</span>
        </div>
        <div class="topList" id="topBuyersBody">
          <div class="topEmpty"><b>Đang tải dữ liệu...</b></div>
        </div>
      </aside>
    </div>

    <div class="metaGrid">
      <div class="metaCard"><div class="metaIco">📦</div><div><b id="metaAvail">--</b><span>Nick đang có sẵn</span></div></div>
      <div class="metaCard"><div class="metaIco">✅</div><div><b id="metaSold">--</b><span>Nick đã bán</span></div></div>
      <div class="metaCard"><div class="metaIco">🏦</div><div><b>VietQR</b><span>Thanh toán trực tiếp</span></div></div>
      <div class="metaCard"><div class="metaIco">🔒</div><div><b>10 Phút</b><span>Giữ acc chống trùng</span></div></div>
    </div>

    <section class="flashSec" id="flashSaleSection" aria-label="Flash Sale giảm giá">
      <div class="flashHead">
        <div class="flashTitle">🔥 FLASH SALE HÔM NAY</div>
        <div class="fsClock">Kết thúc sau <span class="fsBox" id="fsH">00</span>:<span class="fsBox" id="fsM">00</span>:<span class="fsBox" id="fsS">00</span></div>
      </div>
      <div class="flashTrack" id="flashSaleTrack">
        <div class="fsEmpty">Đang tải ưu đãi Flash Sale...</div>
      </div>
    </section>

    <div id="catalogAnchor"></div>
    <div class="secTitle"><h2>Chọn Theo Khoảng Giá</h2><span class="muted">Bấm vào mục để lọc nhanh</span></div>
    <div class="tierGrid" id="priceTiers">
      <button type="button" class="tierCard" data-tier="under100">
        <span class="tierTag">GIÁ RẺ</span>
        <span class="tierTitle">Dưới 100K</span>
        <span class="tierSub">Nick học sinh, chơi ngay</span>
      </button>
      <button type="button" class="tierCard" data-tier="100_300">
        <span class="tierTag">PHỔ BIẾN</span>
        <span class="tierTitle">100K – 300K</span>
        <span class="tierSub">Nhiều skin súng, rank đẹp</span>
      </button>
      <button type="button" class="tierCard" data-tier="300_500">
        <span class="tierTag">VIP</span>
        <span class="tierTitle">300K – 500K</span>
        <span class="tierSub">Súng nâng cấp, tủ đồ chất</span>
      </button>
      <button type="button" class="tierCard" data-tier="over500">
        <span class="tierTag">SIÊU VIP</span>
        <span class="tierTitle">Trên 500K</span>
        <span class="tierSub">Acc cổ, full đồ hiếm</span>
      </button>
    </div>

    <div class="chips" id="catChips">
      <button class="chip active" data-chip="all">Tất cả</button>
      <button class="chip" data-chip="garena">Garena</button>
      <button class="chip" data-chip="facebook">Facebook</button>
      <button class="chip" data-chip="google">Google</button>
      <button class="chip" data-chip="vk">VK</button>
      <button class="chip" data-chip="skins">Nhiều Skin</button>
      <button class="chip" data-chip="level">Level Cao</button>
    </div>

    <div class="filters">
      <input class="inp fWide" id="fQ" placeholder="Tìm mã nick, skin súng, nhân vật...">
      <select class="inp" id="fLogin" aria-label="Loại đăng nhập">
        <option value="">Tất cả login</option>
        <option value="Garena">Garena</option>
        <option value="Facebook">Facebook</option>
        <option value="Google">Google</option>
        <option value="VK">VK</option>
      </select>
      <input class="inp" id="fMin" type="number" placeholder="Giá từ (VND)">
      <input class="inp" id="fMax" type="number" placeholder="Giá đến (VND)">
      <select class="inp" id="fSort" aria-label="Sắp xếp">
        <option value="newest">Mới nhất</option>
        <option value="price_asc">Giá tăng dần</option>
        <option value="price_desc">Giá giảm dần</option>
        <option value="level_desc">Level cao</option>
        <option value="skin_desc">Nhiều skin</option>
      </select>
      <button class="btn primary" id="fApply">Lọc nick</button>
      <button class="btn" id="fReset" type="button">Đặt lại</button>
    </div>

    <div class="secTitle">
      <h2>Kho Nick Free Fire Tự Chọn</h2>
      <span class="muted" id="catalogSummary"></span>
    </div>
    <div id="shopGrid" class="grid"></div>
  </section>

  <section id="viewOrders" class="hidden">
    <div class="secTitle">
      <h2>Lịch Sử Đơn Hàng Của Tôi</h2>
      <button class="btn sm" id="backToShopBtn">← Quay lại kho nick</button>
    </div>
    <div id="ordersList" class="col"></div>
  </section>

  <section id="viewAdmin" class="hidden">
    <div class="secTitle">
      <h2>Bảng Điều Khiển Quản Trị</h2>
      <button class="btn sm" id="adminBackBtn">← Xem cửa hàng</button>
    </div>
    <div class="tabs" id="adminTabs"></div>
    <div id="adminBody"></div>
  </section>
</main>

<footer>
  <div class="footIn">
    <div class="footCol">
      <h4 id="footShopName">${shopName}</h4>
      <p>Hệ thống bán nick Free Fire ảnh thật, mã số minh bạch, thanh toán SePay VietQR trực tiếp theo đơn và giao tự động 24/7.</p>
    </div>
    <div class="footCol">
      <h4>Danh Mục Nhanh</h4>
      <ul>
        <li><a href="#flashSaleSection">Flash Sale hôm nay</a></li>
        <li><a href="#catalogAnchor" id="footTierUnder100">Nick Free Fire dưới 100K</a></li>
        <li><a href="#catalogAnchor" id="footTierOver500">Nick Free Fire VIP trên 500K</a></li>
      </ul>
    </div>
    <div class="footCol">
      <h4>Hướng Dẫn An Toàn</h4>
      <ul>
        <li>• Xem kho acc miễn phí, đăng nhập email để giữ acc 10 phút.</li>
        <li>• Chuyển khoản đúng số tiền &amp; nội dung mã đơn trên VietQR.</li>
        <li>• Đổi mật khẩu &amp; kiểm tra email khôi phục ngay sau khi nhận nick.</li>
      </ul>
    </div>
    <div class="footCol">
      <h4>Hỗ Trợ Khách Hàng</h4>
      <div class="footLinks" id="footerSupportLinks"><span class="muted">Đang tải kênh hỗ trợ...</span></div>
    </div>
  </div>
  <div class="footBottom">&copy; 2026 <span id="footCopyName">${shopName}</span> — Thanh toán SePay VietQR trực tiếp.</div>
</footer>

<nav class="mobileNav" id="mobileNav" aria-label="Điều hướng di động">
  <button type="button" class="active" data-mnav="shop"><span class="mIco">🏠</span><span>Trang chủ</span></button>
  <button type="button" data-mnav="search"><span class="mIco">🔍</span><span>Tìm kiếm</span></button>
  <button type="button" data-mnav="orders"><span class="mIco">🧾</span><span>Đơn hàng</span></button>
  <button type="button" data-mnav="account"><span class="mIco">👤</span><span id="mNavAccLabel">Đăng nhập</span></button>
</nav>

<div class="modalBg" id="modalBg" role="dialog" aria-modal="true" aria-hidden="true">
  <div class="modal">
    <div class="mhead">
      <strong id="modalTitle">Chi tiết</strong>
      <button class="btn sm" id="modalClose">Đóng</button>
    </div>
    <div id="modalBody"></div>
  </div>
</div>

<div class="toast" id="toast" role="status" aria-live="polite"></div>

<script>
${CLIENT_SCRIPT}
</script>
</body>
</html>`;
}
