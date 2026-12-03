/**
 * メインのUIロジック (v3.16)
 *
 * v3.16 追加機能:
 *  - ピックアップシート印刷 (A4縦・1商品1ページ・黒字のみ)
 *  - バルク印刷: 未発送 + CPaSS取込済 + 印刷済でない注文を一括印刷
 *  - 個別印刷 / 印刷済解除: 注文カード長押しメニュー
 *  - 🖨 印刷済 バッジ表示 (リストから非表示にしない)
 *  - Amazon商品名表示 (PA-API 連携・キャッシュ付き)
 *
 * v3.15 追加機能:
 *  - 注文一覧の上部に CPaSS バナー (Inbox 取込待機 / 未取込警告)
 *  - [📥 取込実行] ボタンで PWA から直接 Apps Script の取込を実行
 *  - 注文カードに ⚠ CPaSS未取込 警告バッジ
 *  - 発送情報入力画面に ⚠ CPaSS 未取込警告
 *  - Apps Script の getOrders レスポンスの cpass_status を読む
 *
 * v3.14 追加機能:
 *  - CPaSS パッケージ番号 / ASIN の表示
 *    注文カードに 📦 CPaSS#xxxx と 🛒 Amazon.co.jp 直リンクを追加
 *    Apps Script の getOrders が返す order.cpass を使用
 *
 * v3.7 追加機能:
 *  - 数値入力用フローティングツールバー（◀前へ／次へ▶／完了）
 *    iPhone数値キーパッドの「次へ」キー欠如を補い、キーボード上にカスタムバー表示
 *  - 入力画面を開いた時、重量フィールドへ自動フォーカス
 *  - 最終フィールド(高)で「次へ▶」が「完了▶」に切り替わる
 *
 * v3.5 機能（継続）:
 *  - フォーカス時の既存値自動全選択
 *  - 入力画面のアカウントカードに商品サムネ表示
 *  - 同期時の新規注文に Browse API で画像URL自動付与（バックエンド側）
 */

// ★ 2026-11-03 Phase 3a: 注文の通貨(getOrders の currency 列。空 = 旧注文 = USD)と AU 宛て ABN 注意の判定。
//   AU 宛て かつ 同じ注文 ID の商品価格(G列)合計 ≤ 1,000 → eBay が GST を徴収済み → 包装に ABN 記載が必要。
//   通貨は換算しない(AUD なら A$、USD なら $ の数字のまま 1,000 と比べる)。cancel_notice.js からも使う。
const OrderCurrency = {
  ABN_TEXT: "eBay's ABN # 64 652 016 681 Code: PAID",
  AU_ABN_LIMIT: 1000,
  SYMBOLS: { USD: '$', AUD: 'A$', CAD: 'C$', GBP: '£', EUR: '€' },
  code(o) {
    const c = String((o && o.currency) || '').trim().toUpperCase();
    return c || 'USD';
  },
  // 例: format(80.46, 'AUD') → 'A$80.46 AUD' / format(80.46, 'USD') → '$80.46 USD'
  format(amount, code) {
    const c = String(code || 'USD').toUpperCase();
    return (this.SYMBOLS[c] || '') + String(amount == null || amount === '' ? 0 : amount) + ' ' + c;
  },
  // 同じ注文 ID の行の G 列合計 (orders が無ければ o 自身の値)
  orderTotal(o, orders) {
    if (!o) return 0;
    const rows = Array.isArray(orders) ? orders.filter(x => x && x.orderId === o.orderId) : [];
    const src = rows.length ? rows : [o];
    return src.reduce((s, x) => s + (parseFloat(x.itemPrice) || 0), 0);
  },
  // キャンセル済み・発送済みは出さない (印刷物は opts.ignoreShipped で発送状態を見ない)
  needsAuAbn(o, orders, opts) {
    if (!o || String(o.country || '').trim().toUpperCase() !== 'AU') return false;
    if (o.cancelledAt) return false;
    if (!(opts && opts.ignoreShipped) && (o.trackingNumber || o.fulfillmentStatus === 'FULFILLED')) return false;
    return this.orderTotal(o, orders) <= this.AU_ABN_LIMIT;
  }
};
window.OrderCurrency = OrderCurrency;

// ★ 2026-11-18 メルカリ入荷照合 (GAS mercari_track.gs・指示書 ebay KPI/docs/mercari_arrival/指示書_メルカリ入荷照合_v1.md §4・§5.C)
//   getOrders / getPrintData の各行の mercariKey / mercariTracking / mercariNoTracking と、
//   getBulkPrintTargets の excludedNoTrackingOrderIds / mercariPrintWait / mercariTrackUpdatedAt から
//   カードの札・ピックアップシートのブロック・バナーの中身を作る純関数。
//   GAS が古く項目が無いときは何も足さない (mercariKey が無い行 = メルカリの行として扱わない)。
const MercariTrackUi = {
  STALE_MS: 24 * 3600 * 1000,
  URGENT_DAYS: 2,
  esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },
  digits(no) { return String(no == null ? '' : no).replace(/[^0-9]/g, ''); },
  // '725457956145' → '7254-5795-6145' (4 桁ずつハイフン・ラベルの表記)
  formatNo(no) {
    const d = this.digits(no);
    return d ? (d.match(/.{1,4}/g) || []).join('-') : '';
  },
  tail(no) { const d = this.digits(no); return d.slice(-4); },
  transactionUrl(key) {
    const k = String(key || '').replace(/[^0-9A-Za-z]/g, '');
    return k ? 'https://jp.mercari.com/transaction/' + k.toLowerCase() : '';
  },
  // 'tracking' | 'noTracking' | 'waiting' | '' (メルカリの行でない・GAS が古い)
  status(o) {
    if (!o || !o.mercariKey) return '';
    if (this.digits(o.mercariTracking)) return 'tracking';
    if (o.mercariNoTracking === true) return 'noTracking';
    // 追跡シートに行が無い（データがまだ届いていない）ときは「発送待ち」と言い切らない
    const s = String(o.mercariOrderState || '');
    if (!s) return 'unknown';
    if (s === 'STATE_WAITING_BUYER_REVIEW') return 'shipped';
    // 取引が完了／こちらの受取評価が済んでいる = 商品は手元にある（番号を取れないまま完了した購入）
    if (s === 'STATE_COMPLETED' || s === 'STATE_WAITING_SELLER_REVIEW') return 'received';
    return 'waiting';
  },
  // カードの札 (発送済・キャンセルは出さない)
  badgeHtml(o) {
    const st = this.status(o);
    if (!st) return '';
    if (o.trackingNumber || o.fulfillmentStatus === 'FULFILLED' || o.cancelledAt) return '';
    if (st === 'tracking') return '<span class="badge merc-track" title="メルカリの送り状番号 ' + this.esc(this.formatNo(o.mercariTracking)) + '">📮 末尾 ' + this.esc(this.tail(o.mercariTracking)) + '</span>';
    if (st === 'noTracking') return '<span class="badge merc-notrack" title="追跡の無い配送。届いた荷物は写真と商品名で照合">📮 追跡番号なし</span>';
    if (st === 'unknown') return '<span class="badge merc-wait" title="送り状番号のデータがまだ届いていません">📮 番号未取得</span>';
    if (st === 'shipped') return '<span class="badge merc-wait" title="出品者は発送済み。送り状番号は次の取得で入ります">📮 番号待ち</span>';
    if (st === 'received') return '<span class="badge merc-notrack" title="メルカリの受取評価が済んでいます（送り状番号の記録なし）">📮 受取済み</span>';
    return '<span class="badge merc-wait" title="メルカリの出品者がまだ発送していません">📮 発送待ち</span>';
  },
  // ピックアップシートの番号ブロック (黒字のみ)
  printNoHtml(o) {
    const st = this.status(o);
    if (!st) return '';
    if (st === 'tracking') {
      return '<div class="pp-merc-no">' +
        '<div class="pp-merc-no-label">📮 お問い合わせ番号</div>' +
        '<div class="pp-merc-no-line"><span class="pp-merc-no-full">' + this.esc(this.formatNo(o.mercariTracking)) + '</span>' +
        '<span class="pp-merc-no-tail">末尾 ' + this.esc(this.tail(o.mercariTracking)) + '</span></div></div>';
    }
    const text = (st === 'noTracking') ? '📮 追跡番号なし（写真と商品名で照合）'
      : (st === 'shipped') ? '📮 発送済み（番号未取得）'
      : (st === 'received') ? '📮 受取済み（番号の記録なし）'
      : (st === 'unknown') ? '📮 番号未取得'
      : '📮 発送待ち（番号未取得）';
    return '<div class="pp-merc-no none"><div class="pp-merc-no-label">メルカリ</div><div class="pp-merc-no-text">' + text + '</div></div>';
  },
  // 取引画面の QR (インライン SVG・qr.js が無ければ '')
  printQrHtml(o, qrLib) {
    if (!o || !o.mercariKey || !qrLib || typeof qrLib.svg !== 'function') return '';
    const url = this.transactionUrl(o.mercariKey);
    if (!url) return '';
    let svg = '';
    try { svg = qrLib.svg(url, { sizeMm: 25, margin: 2 }); } catch (e) { return ''; }
    return '<div class="pp-merc-qr"><div class="pp-merc-qr-label">受取評価 QR</div>' + svg + '</div>';
  },
  /**
   * バナーの中身
   * @param {object|null} targets getBulkPrintTargets の応答 (古い GAS なら新しい項目が無い)
   * @param {Array} orders this.state.orders (発送期日を引く)
   * @param {number} nowMs
   * @param {function} daysLeftOf shipByDate → 残り日数 (JST 暦日) | null
   * @return {{show:boolean, count:number, main:string, sub:string, urgent:boolean, urgentIds:string[], stale:boolean, staleText:string}}
   */
  bannerInfo(targets, orders, nowMs, daysLeftOf) {
    const t = targets || {};
    const ids = Array.isArray(t.excludedNoTrackingOrderIds) ? t.excludedNoTrackingOrderIds.map(String) : [];
    const count = (typeof t.excludedNoTrackingCount === 'number') ? t.excludedNoTrackingCount : ids.length;
    const enabled = t.mercariPrintWait === true;
    const res = { show: false, count: count, main: '', sub: '', urgent: false, urgentIds: [], stale: false, staleText: '' };
    if (enabled) {
      const ts = t.mercariTrackUpdatedAt ? Date.parse(t.mercariTrackUpdatedAt) : NaN;
      res.stale = isNaN(ts) || (nowMs - ts) > this.STALE_MS;
      if (res.stale) {
        res.staleText = '⚠ 送り状番号の取得が止まっている可能性（最終受信 ' + (isNaN(ts) ? 'なし' : this._fmtJst(ts)) + '）';
      }
    }
    if (count === 0 && !res.stale) return res;
    res.show = true;
    if (count > 0) {
      res.main = 'メルカリ発送待ち ' + count + ' 件（送り状番号が入ったら一括印刷に出ます）';
      const list = Array.isArray(orders) ? orders : [];
      const seen = {};
      ids.forEach(id => {
        if (seen[id]) return;
        seen[id] = true;
        const rows = list.filter(x => x && String(x.orderId) === id && x.shipByDate);
        const urgent = rows.some(x => { const d = daysLeftOf ? daysLeftOf(x.shipByDate) : null; return d != null && d <= this.URGENT_DAYS; });
        if (urgent) res.urgentIds.push(id);
      });
      res.urgent = res.urgentIds.length > 0;
      res.sub = res.urgent
        ? '⛔ 発送期日まで 2 日以内: ' + res.urgentIds.join(' / ')
        : 'メルカリの出品者が発送して送り状番号が届くまで待っています（個別印刷は可能）';
    } else {
      res.main = 'メルカリ発送待ち 0 件';
      res.sub = '';
    }
    return res;
  },
  _fmtJst(ms) {
    const d = new Date(ms + 9 * 3600 * 1000);
    const p = n => (n < 10 ? '0' + n : '' + n);
    return (d.getUTCMonth() + 1) + '/' + d.getUTCDate() + ' ' + p(d.getUTCHours()) + ':' + p(d.getUTCMinutes());
  },

  // ===== ★ v3.10.14 (2026-11-18): メルカリ未評価の再印刷・入荷照合 =====
  // バーコードの値 → 数字だけ (ゆうパケットの NW-7 は 'a725457956145a' の形)
  scanDigits(raw) { return this.digits(raw); },
  // 発送済み・キャンセル (= もう手元で照合しない行)
  isDoneRow(o) { return !!(o && (o.trackingNumber || o.fulfillmentStatus === 'FULFILLED' || o.cancelledAt)); },
  // メルカリの行が 1 つでもあるか (GAS が古く mercariKey が無ければ false = ボタンを出さない)
  hasMercariRows(orders) { return Array.isArray(orders) && orders.some(o => o && o.mercariKey); },
  /**
   * 再印刷の対象: 未発送・メルカリの行・受取評価待ち(STATE_WAITING_BUYER_REVIEW)・番号あり または 追跡の無い配送。
   * 印刷済みかどうかは問わない。注文番号の配列 (重複なし・渡された順)
   */
  reprintTargets(orders) {
    const out = [];
    const seen = {};
    (Array.isArray(orders) ? orders : []).forEach(o => {
      if (!o || !o.mercariKey || this.isDoneRow(o)) return;
      if (String(o.mercariOrderState || '') !== 'STATE_WAITING_BUYER_REVIEW') return;
      if (!(this.digits(o.mercariTracking) || o.mercariNoTracking === true)) return;
      const id = String(o.orderId || '');
      if (!id || seen[id]) return;
      seen[id] = true;
      out.push(id);
    });
    return out;
  },
  /**
   * 入荷照合: 番号 (末尾だけでも可) → 一致した行。数字 4 桁未満は []。
   * 完全一致があればそれだけ・無ければ末尾一致。未発送の行が先・発送済み/キャンセルは後ろ (shipped:true)。
   * 同じ行 (orderId + lineItemId) は 1 回。
   * @return {Array<{order:object, orderId:string, lineItemId:string, shipped:boolean, sameOrderCount:number}>}
   */
  findByTracking(orders, input) {
    const q = this.scanDigits(input);
    if (q.length < 4) return [];
    const list = Array.isArray(orders) ? orders : [];
    const rows = list.filter(o => o && o.mercariKey && this.digits(o.mercariTracking));
    let hit = rows.filter(o => this.digits(o.mercariTracking) === q);
    if (!hit.length) hit = rows.filter(o => this.digits(o.mercariTracking).endsWith(q));
    const seen = {};
    const res = [];
    hit.forEach(o => {
      const k = String(o.orderId || '') + '|' + String(o.lineItemId || '');
      if (seen[k]) return;
      seen[k] = true;
      res.push({
        order: o,
        orderId: String(o.orderId || ''),
        lineItemId: String(o.lineItemId || ''),
        shipped: this.isDoneRow(o),
        sameOrderCount: list.filter(x => x && String(x.orderId) === String(o.orderId)).length
      });
    });
    return res.filter(r => !r.shipped).concat(res.filter(r => r.shipped));
  },
  // GAS mercariTrackStatus の unmatched から番号の一致するもの (完全一致 → 無ければ末尾一致)
  matchUnmatched(unmatched, input) {
    const q = this.scanDigits(input);
    if (q.length < 4 || !Array.isArray(unmatched)) return [];
    const rows = unmatched.filter(u => u && this.digits(u.tracking_no));
    const exact = rows.filter(u => this.digits(u.tracking_no) === q);
    return exact.length ? exact : rows.filter(u => this.digits(u.tracking_no).endsWith(q));
  },
  // 購入日 (ISO・UTC) → JST の 'YYYY/M/D'
  _fmtJstDate(iso) {
    const t = Date.parse(iso || '');
    if (isNaN(t)) return '';
    const d = new Date(t + 9 * 3600 * 1000);
    return d.getUTCFullYear() + '/' + (d.getUTCMonth() + 1) + '/' + d.getUTCDate();
  },
  // 入荷照合パネルの結果 (一致あり)
  arrivalResultsHtml(hits) {
    if (!Array.isArray(hits) || !hits.length) return '';
    return hits.map((h, i) => {
      const o = h.order || {};
      const img = (o.imageUrl && String(o.imageUrl).indexOf('http') === 0)
        ? '<img class="merc-arr-thumb" src="' + this.esc(o.imageUrl) + '" alt="" loading="lazy">'
        : '<div class="merc-arr-thumb merc-arr-thumb-ph">📦</div>';
      const stateBadge = h.shipped
        ? '<span class="badge merc-notrack">' + (o.cancelledAt ? '⊘ キャンセル' : '✓ 発送済') + '</span>'
        : this.badgeHtml(o);
      const same = h.sameOrderCount > 1 ? '<span class="merc-arr-same">同じ注文に ' + h.sameOrderCount + ' 点</span>' : '';
      const url = this.transactionUrl(o.mercariKey);
      return '<div class="merc-arr-item' + (h.shipped ? ' done' : '') + '">' +
          img +
          '<div class="merc-arr-body">' +
            '<div class="merc-arr-oid">' + this.esc(h.orderId) + ' ' + same + '</div>' +
            '<div class="merc-arr-title">' + this.esc(o.itemTitle || '') + '</div>' +
            '<div class="merc-arr-no">📮 ' + this.esc(this.formatNo(o.mercariTracking)) + ' ' + stateBadge + '</div>' +
            '<div class="merc-arr-btns">' +
              '<button type="button" class="merc-arr-btn" data-merc-act="card" data-merc-i="' + i + '">カードを表示</button>' +
              '<button type="button" class="merc-arr-btn" data-merc-act="print" data-merc-i="' + i + '">個別印刷</button>' +
              (url ? '<a class="merc-arr-btn" href="' + this.esc(url) + '" target="_blank" rel="noopener">取引画面</a>' : '') +
            '</div>' +
          '</div>' +
        '</div>';
    }).join('');
  },
  // 一致なし (unmatched は GAS の応答が来てから足す)
  arrivalNoHitHtml(unmatchedHits) {
    let h = '<div class="merc-arr-none">一致する注文がありません</div>';
    (unmatchedHits || []).forEach(u => {
      const d = this._fmtJstDate(u.purchased_at);
      h += '<div class="merc-arr-unmatched">注文に結び付かない購入: ' + this.esc(u.title || u.key || '') + (d ? '（' + this.esc(d) + '）' : '') + '</div>';
    });
    return h;
  }
};
window.MercariTrackUi = MercariTrackUi;

// ★ 2026-12-03 P50: SellerPilot の見込み送料・見込み利益 (GAS sp_quote.gs・指示書 ebay KPI/docs/sp_quote/指示書_P50_PWAに見込み送料と利益_v1.md §5)
//   getOrders / getPrintData の各行の spStatus / spProfit / spShip / spShipCarrier / spBundleOrderIds / spBundleProfit /
//   spBundleShip / spBundleShipCarrier から、カードとピックアップシートの「仕入」の下に足す行を作る純関数。
//   値は SellerPilot の見積もりをそのまま出す (ここで計算し直さない)。GAS が古く項目が無い行・値が無い行は何も足さない。
//   同梱は PWA の同梱グループの注文番号の集合と spBundleOrderIds の集合が完全に一致するときだけ、代表の行に束の合計を 1 回。
const SpQuoteUi = {
  esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  },
  // 円の整数 or null (null・空・数でないものは null)
  num(v) {
    if (v === null || v === undefined) return null;
    if (typeof v === 'string' && v.trim() === '') return null;
    const n = Number(v);
    return isFinite(n) ? Math.round(n) : null;
  },
  // 1234 → '¥1,234' (符号なし・3 桁区切り)
  yen(n) {
    return '¥' + String(Math.abs(Math.round(Number(n) || 0))).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
  },
  // 利益の符号: 正 '+¥1,400' / 負 '−¥787' (U+2212) / 0 '¥0'
  signedYen(n) {
    const v = Math.round(Number(n) || 0);
    return (v > 0 ? '+' : v < 0 ? '−' : '') + this.yen(v);
  },
  shipText(ship, carrier) {
    const c = String(carrier == null ? '' : carrier).trim();
    return '送料見込 ' + this.yen(ship) + (c ? '（' + c + '）' : '');
  },
  profitText(p) { return '見込み利益 ' + this.signedYen(p); },
  // 注文番号の集合 (重複なし・昇順の配列)。配列 or ',' 区切り
  idSet(v) {
    const arr = Array.isArray(v) ? v : String(v == null ? '' : v).split(',');
    const seen = {};
    const out = [];
    arr.forEach(x => { const s = String(x == null ? '' : x).trim(); if (s && !seen[s]) { seen[s] = true; out.push(s); } });
    return out.sort();
  },
  /**
   * 表示の判定 (カードと印刷の両方で使う)
   * @param {object} o 行
   * @param {Array|null} members PWA がこの行を同梱グループとして扱っているときのグループの行 (自分も含む)。同梱でなければ null
   * @return {null | {kind:'single'|'bundle', count:number, ship:number|null, carrier:string, profit:number|null, lines:string[]}}
   *   lines: カードの行 (1〜2 行)。印刷はこれを全角スペースでつないだ 1 行
   */
  view(o, members) {
    if (!o || typeof o.spStatus !== 'string' || !o.spStatus) return null;
    const isGroup = Array.isArray(members) && members.length > 0;
    if (!isGroup) {
      if (o.spStatus !== 'ok') return null;
      const ship = this.num(o.spShip), profit = this.num(o.spProfit);
      if (ship == null && profit == null) return null;
      const carrier = String(o.spShipCarrier || '').trim();
      const lines = [];
      if (ship != null) lines.push(this.shipText(ship, carrier));
      if (profit != null) lines.push(this.profitText(profit));
      return { kind: 'single', count: 1, ship: ship, carrier: carrier, profit: profit, lines: lines };
    }
    // 同梱: 代表 (role=lead の最初の行・無ければ先頭) にだけ出す
    const lead = members.find(x => x && String(x.doukonRole || '') === 'lead') || members.find(x => !!x);
    const isLead = !!lead && (lead === o ||
      (String(lead.orderId || '') === String(o.orderId || '') && String(lead.lineItemId || '') === String(o.lineItemId || '')));
    if (!isLead) return null;
    const pwaIds = this.idSet(members.filter(x => !!x).map(x => x.orderId));
    const spIds = this.idSet(o.spBundleOrderIds);
    if (!spIds.length || pwaIds.length !== spIds.length || pwaIds.some((id, i) => id !== spIds[i])) return null;
    const ship = this.num(o.spBundleShip), profit = this.num(o.spBundleProfit);
    if (ship == null && profit == null) return null;
    const carrier = String(o.spBundleShipCarrier || '').trim();
    const lines = [];
    if (ship != null) lines.push(this.shipText(ship, carrier));
    if (profit != null) lines.push(this.profitText(profit));
    // 束が 1 注文だけ (1 注文に複数の明細) のときは「同梱 1 件」と言わず「この注文の合計」(2026-12-04)
    lines[0] = (spIds.length === 1 ? 'この注文の合計: ' : '同梱 ' + spIds.length + ' 件の合計: ') + lines[0];
    return { kind: 'bundle', count: spIds.length, ship: ship, carrier: carrier, profit: profit, lines: lines };
  },
  // カード: 「仕入」の下に 1〜2 行
  cardHtml(o, members) {
    const v = this.view(o, members);
    if (!v) return '';
    return '<div class="order-sp-quote">' + v.lines.map(l => '<div class="sp-quote-line">' + this.esc(l) + '</div>').join('') + '</div>';
  },
  // ピックアップシート: 「仕入」のすぐ下に 1 行 (黒字のみ)
  printHtml(o, members) {
    const v = this.view(o, members);
    if (!v) return '';
    return '<div class="pp-sp-quote">' + this.esc(v.lines.join('　')) + '</div>';
  }
};
window.SpQuoteUi = SpQuoteUi;

const App = {
  state: {
    masterData: null,
    orders: [],
    currentOrder: null,
    currentInput: null,
    currentResult: null,
    selectedCarrierIndex: 0,
    recentCountries: [],
    pendingWrites: 0,
    batchScanActive: false,
    cpassStatus: null,  // v3.15: { inbox_pending_count, unimported_count, unimported_orders }
    syncStatus: null,   // ★ v3.4.1: { at, daysBack, accounts: { acc: {ok, fetched, inserted, error} } }
    // v3.16: 印刷関連
    bulkPrintCount: 0,
    bulkPrintTargets: [],
    printPreviewOrders: [],
    longPressOrderId: null,
    _longPressTimer: null,
    _longPressTriggered: false,
    // ★ v3.18.18: 並び替えトグル ('' | 'cpass' | 'orderId' | 'deadline')
    sortKey: '',
    sortDir: 'asc'
  },

  async init() {
    // 設定画面のボタンは常にバインド（後で歯車アイコンから設定変更したい時のため）
    this.bindSetup();
    if (!API.loadConfig()) {
      this.show('screen-setup');
      return;
    }
    this.bindAll();
    await this.loadAll();
  },

  show(id) {
    document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));
    document.getElementById(id).classList.remove('hidden');
  },

  bindSetup() {
    const saveBtn = document.getElementById('btn-save-config');
    if (saveBtn) {
      // 視覚的バインド完了マーカー（緑色に変更でハンドラ設定済みと判別可能）
      saveBtn.style.background = '#0F6E56';
      saveBtn.textContent = '✓ 保存して開始';
      saveBtn.onclick = async () => {
        showToast('保存処理を開始しています...');
        const url = document.getElementById('cfg-api-url').value.trim();
        const secret = document.getElementById('cfg-secret').value.trim();
        if (!url) return showToast('Web App URLを入力してください');
        API.saveConfig(url, secret);
        this.bindAll();
        await this.loadAll();
      };
      // touchstart で iOS Safari の :active を確実に動かす + フォールバック
      saveBtn.addEventListener('touchstart', () => {
        saveBtn.style.opacity = '0.7';
      }, { passive: true });
      saveBtn.addEventListener('touchend', () => {
        saveBtn.style.opacity = '1';
      }, { passive: true });
    }

    const clearBtn = document.getElementById('btn-clear-cache');
    if (clearBtn) {
      clearBtn.textContent = '✓ マスタキャッシュをクリア';
      clearBtn.onclick = async () => {
        API.clearMasterCache();
        showToast('キャッシュをクリアしました');
        if (API.config.url) {
          this.bindAll();
          await this.loadAll();
        }
      };
      clearBtn.addEventListener('touchstart', () => {
        clearBtn.style.opacity = '0.7';
      }, { passive: true });
      clearBtn.addEventListener('touchend', () => {
        clearBtn.style.opacity = '1';
      }, { passive: true });
    }
  },

  /** 要素が存在する場合のみハンドラを設定（防御） */
  _bind(id, eventName, handler) {
    const el = document.getElementById(id);
    if (el) el[eventName] = handler;
  },

  bindAll() {
    try {
      this._bind('btn-sync', 'onclick', () => this.sync());
      this._bind('btn-settings', 'onclick', () => { this.show('screen-setup'); this.refreshAmazonCostMeta(); });
      this._bind('btn-new', 'onclick', () => this.openInput(null));
      this._bind('filter-account', 'onchange', () => this.renderOrders());
      this._bind('filter-hide-done', 'onchange', () => this.renderOrders());
      this._bind('filter-hide-shipped', 'onchange', () => this.renderOrders());
      // ★ Zonos未送信フィルタ
      this._bind('filter-zonos-pending', 'onchange', () => this.renderOrders());
      // ★ 追跡スキャン待ちフィルタ
      this._bind('filter-tracking-pending', 'onchange', () => this.renderOrders());
      // ★ v1.0 キャンセル通知: キャンセル済隠すフィルタ
      this._bind('filter-hide-cancel', 'onchange', () => this.renderOrders());
      // ★ v3.18.18: 並び替えトグル (無効→▲→▼→無効 / 同時有効は1つ)
      this._bind('sort-cpass', 'onclick', () => this._cycleSort('cpass'));
      this._bind('sort-orderid', 'onclick', () => this._cycleSort('orderId'));
      this._bind('sort-deadline', 'onclick', () => this._cycleSort('deadline'));
      this._restoreSortPref();

      this._bind('btn-back-list', 'onclick', () => this.goHome());
      this._bind('btn-back-input', 'onclick', () => this.show('screen-input'));
      this._bind('btn-home-input', 'onclick', () => this.goHome());
      this._bind('btn-home-result', 'onclick', () => this.goHome());

      this._bind('btn-calculate', 'onclick', () => this.calculate());
      this._bind('btn-confirm', 'onclick', () => this.confirmShipment());

      this._bind('btn-ocr', 'onclick', () => {
        OCR.setKnownOrders(this.state.orders);
        OCR.open(orderId => {
          const el = document.getElementById('input-order-id');
          if (el) el.value = orderId;
        });
      });
      this._bind('btn-scan-list', 'onclick', () => {
        this.state.batchScanActive = false;
        OCR.setKnownOrders(this.state.orders);
        OCR.open(orderId => this.handleScanFromList(orderId));
      });

      // v3.15: CPaSS 取込実行ボタン
      this._bind('btn-cpass-import', 'onclick', () => this.runCpassImport());
      // v3.2.5: Amazon仕入値 手動取得(設定画面)
      this._bind('btn-amazon-cost-import', 'onclick', () => this.runAmazonCostImport());

      // v3.16: 印刷機能
      this._bind('btn-bulk-print', 'onclick', () => this.openBulkPrint());
      // ★ v3.10.14: メルカリ未評価の再印刷・入荷照合
      this._bind('btn-merc-reprint', 'onclick', () => this.openMercariReprint());
      this._bind('btn-merc-arrival', 'onclick', () => this.openMercariArrival());
      this._bind('merc-arrival-close', 'onclick', () => this.closeMercariArrival());
      this._bind('merc-arrival-input', 'oninput', () => this._mercArrivalSearch());
      this._bind('merc-arrival-scan', 'onclick', () => this._mercArrivalStartCamera());
      this._bind('merc-arrival-camera-stop', 'onclick', () => this._mercArrivalStopCamera());
      this._bind('merc-arrival-overlay', 'onclick', (e) => { if (e && e.target && e.target.id === 'merc-arrival-overlay') this.closeMercariArrival(); });
      this._bind('merc-arrival-results', 'onclick', (e) => {
        const b = e && e.target && e.target.closest ? e.target.closest('[data-merc-act]') : null;
        if (b) this._mercArrivalAction(b.getAttribute('data-merc-act'), parseInt(b.getAttribute('data-merc-i'), 10));
      });
      this._bind('btn-back-print', 'onclick', () => this.goHome());
      this._bind('btn-home-print', 'onclick', () => this.goHome());
      this._bind('btn-print-cancel', 'onclick', () => this.goHome());
      this._bind('btn-print-do', 'onclick', () => this.doBrowserPrint());
      this._bind('btn-print-mark', 'onclick', () => this.markPrintedAndReturn());
      this._bind('card-action-print', 'onclick', () => this.openIndividualPrint(this.state.longPressOrderId));
      this._bind('card-action-unmark', 'onclick', () => this.unmarkPrintedAndReload(this.state.longPressOrderId));
      // ★ Phase B: 発送済にする / 解除 (表示フラグのみ・eBay非送信)
      this._bind('card-action-ship', 'onclick', () => this.markShippedAndReload(this.state.longPressOrderId, true));
      this._bind('card-action-unship', 'onclick', () => this.markShippedAndReload(this.state.longPressOrderId, false));
      // ★ 手動キャンセル: キャンセル済にする / 解除 (表示フラグのみ・eBay非送信)
      this._bind('card-action-cancelmark', 'onclick', () => this.markCancelledAndReload(this.state.longPressOrderId, true));
      this._bind('card-action-uncancelmark', 'onclick', () => this.markCancelledAndReload(this.state.longPressOrderId, false));
      this._bind('card-action-cancel', 'onclick', () => this.closeCardActionMenu());
      // ★ 2026-11-05 同梱グループ分割: この注文を同梱から外す / 分割を元に戻す
      this._bind('card-action-doukon-split', 'onclick', () => this.doukonSplitAndReload(this.state.longPressOrderId));
      this._bind('card-action-doukon-unsplit', 'onclick', () => this.doukonUnsplitAndReload(this.state.longPressOrderId));

      // ★ Zonos: 送信画面の戻る / Declaration ID 解除
      this._bind('btn-back-zonos', 'onclick', () => this.goHome());
      this._bind('card-action-zonos-clear', 'onclick', () => this.zonosClearDeclaration(this.state.longPressOrderId));
      // ★ 追跡番号スキャン: 画面遷移・撮影・確認・手動入力 のイベント
      this._bind('btn-back-tracking', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.close();
        this.goHome();
      });
      this._bind('btn-tracking-capture', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.capture();
      });
      this._bind('btn-tracking-manual', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.showManualInput();
      });
      this._bind('btn-tracking-rescan', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.rescan();
      });
      this._bind('btn-tracking-confirm', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.confirmUpload();
      });
      this._bind('btn-tracking-manual-cancel', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.hideManualInput();
      });
      this._bind('btn-tracking-manual-submit', 'onclick', () => {
        if (window.TrackingScan) window.TrackingScan.submitManualInput();
      });

      this._bind('btn-batch-scan', 'onclick', () => this.startBatchScan());
      this._bind('btn-today-clear', 'onclick', () => {
        if (confirm('本日の作業グループをクリアしますか？（発送履歴は残ります）')) {
          TodayGroup.clear();
          this.renderOrders();
          showToast('本日グループをクリアしました');
        }
      });

      this._bind('btn-ocr-cancel', 'onclick', () => {
        this.state.batchScanActive = false;
        OCR.keepOpen = false;
        OCR.close();
        this.renderOrders();
      });
      this._bind('btn-ocr-capture', 'onclick', () => OCR.capture());

      // 数値入力用フローティングツールバー（重量→長→幅→高、最終フィールドで完了）
      this.bindNumericToolbar();
    } catch (err) {
      console.error('bindAll error:', err);
      showToast('初期化エラー: ' + err.message);
    }
  },

  NUMERIC_CHAIN: ['input-weight', 'input-length', 'input-width', 'input-height'],

  /**
   * 数値入力用フローティングツールバーをバインド。
   * iPhone数値キーパッドには「次へ」キーが構造的に無いため、
   * キーボードの上にカスタムバー[◀前へ][次へ▶][完了]を表示する。
   * - 最終フィールド(高)では[次へ▶]が[完了▶]に変化し、計算を実行
   * - PCではEnterキーでも同じ挙動
   * - フォーカス時に既存値を全選択
   */
  bindNumericToolbar() {
    const toolbar = document.getElementById('kb-toolbar');
    const prevBtn = document.getElementById('kb-prev');
    const nextBtn = document.getElementById('kb-next');
    const doneBtn = document.getElementById('kb-done');
    if (!toolbar || !prevBtn || !nextBtn || !doneBtn) return;
    const chain = this.NUMERIC_CHAIN;

    // ===== ツールバーをキーボードの真上に固定するための VisualViewport 連動 =====
    // iOS Safari は position:fixed bottom:0 がキーボード裏に隠れるため、
    // 見えている領域（visualViewport）の下端に合わせて動的に top を設定する
    const syncPosition = () => {
      const vv = window.visualViewport;
      if (!vv) {
        // 古いブラウザ向けフォールバック（CSS の bottom:0 任せ）
        toolbar.style.top = '';
        toolbar.style.bottom = '0';
        toolbar.style.width = '';
        toolbar.style.left = '';
        return;
      }
      const tbHeight = toolbar.offsetHeight || 60;
      toolbar.style.top = (vv.offsetTop + vv.height - tbHeight) + 'px';
      toolbar.style.bottom = 'auto';
      toolbar.style.left = vv.offsetLeft + 'px';
      toolbar.style.width = vv.width + 'px';
    };

    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', syncPosition);
      window.visualViewport.addEventListener('scroll', syncPosition);
    }
    window.addEventListener('resize', syncPosition);
    window.addEventListener('orientationchange', () => setTimeout(syncPosition, 100));

    // 最後にフォーカスされていた数値フィールドのインデックスを保持
    // （ボタンタップ時に activeElement が body 等になるため、これを信頼ソースに使う）
    let lastFocusedIdx = -1;

    const updateToolbar = () => {
      const active = document.activeElement;
      const idx = active ? chain.indexOf(active.id) : -1;
      if (idx !== -1) lastFocusedIdx = idx;
      const effectiveIdx = (idx !== -1) ? idx : lastFocusedIdx;
      if (effectiveIdx === -1) {
        toolbar.classList.add('hidden');
        return;
      }
      toolbar.classList.remove('hidden');
      prevBtn.disabled = (effectiveIdx === 0);
      // 最終フィールドでは「次へ」→「完了」に切り替え
      if (effectiveIdx === chain.length - 1) {
        nextBtn.textContent = '完了 ▶';
      } else {
        nextBtn.textContent = '次へ ▶';
      }
      // 表示直後に位置を強制再計算（キーボード展開アニメーション中も追従）
      requestAnimationFrame(syncPosition);
      setTimeout(syncPosition, 100);
      setTimeout(syncPosition, 300);
    };

    const focusByIndex = (idx) => {
      if (idx < 0 || idx >= chain.length) return;
      const el = document.getElementById(chain[idx]);
      if (!el) return;
      lastFocusedIdx = idx;
      el.focus();
      try { el.select(); } catch (_) {}
      updateToolbar();
    };

    // 各数値フィールドのフォーカス/ブラー監視
    chain.forEach((id, idx) => {
      const el = document.getElementById(id);
      if (!el) return;
      el.addEventListener('focus', () => {
        lastFocusedIdx = idx;
        setTimeout(() => { try { el.select(); } catch (_) {} }, 0);
        updateToolbar();
      });
      // PCでのEnterキーフォールバック
      el.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          if (idx === chain.length - 1) {
            el.blur();
            this.calculate();
          } else {
            focusByIndex(idx + 1);
          }
        }
      });
    });

    // 共通ボタンハンドラ。
    // iOS では touchstart で preventDefault するとクリックも止まるので、
    // touchstart で直接アクションを起こし、その後の click 重複発火はフラグでブロック。
    const wireButton = (btn, action) => {
      let touchHandled = false;
      btn.addEventListener('touchstart', (e) => {
        // フォーカスを失わせず、即時アクション実行
        e.preventDefault();
        touchHandled = true;
        action();
      }, { passive: false });
      btn.addEventListener('click', () => {
        if (touchHandled) {
          touchHandled = false;
          return;
        }
        action();
      });
    };

    wireButton(prevBtn, () => {
      if (lastFocusedIdx > 0) focusByIndex(lastFocusedIdx - 1);
    });

    wireButton(nextBtn, () => {
      if (lastFocusedIdx === -1) return;
      if (lastFocusedIdx === chain.length - 1) {
        // 最終フィールド → 計算実行
        const el = document.getElementById(chain[lastFocusedIdx]);
        if (el) el.blur();
        toolbar.classList.add('hidden');
        lastFocusedIdx = -1;
        this.calculate();
      } else {
        focusByIndex(lastFocusedIdx + 1);
      }
    });

    wireButton(doneBtn, () => {
      const idx = (lastFocusedIdx !== -1) ? lastFocusedIdx : (document.activeElement ? chain.indexOf(document.activeElement.id) : -1);
      if (idx !== -1) {
        const el = document.getElementById(chain[idx]);
        if (el) el.blur();
      }
      toolbar.classList.add('hidden');
      lastFocusedIdx = -1;
      this.calculate();
    });
  },

  goHome() {
    this.show('screen-list');
    this.renderOrders();
    if (this.state.pendingWrites > 0) {
      showToast('Sheetsへ書込み中... (' + this.state.pendingWrites + '件)');
    }
  },

  handleScanFromList(orderId) {
    const found = this.state.orders.find(o => o.orderId === orderId);
    if (found) {
      TodayGroup.add(orderId);
      this.openInput(orderId);
      showToast('注文を開きました：' + orderId);
    } else {
      showToast('注文ID ' + orderId + ' が見つかりません');
    }
  },

  startBatchScan() {
    this.state.batchScanActive = true;
    OCR.setKnownOrders(this.state.orders);
    showToast('連続スキャン開始：撮影 → 自動で次へ。完了したら「キャンセル」で終了');
    OCR.open(orderId => {
      const found = this.state.orders.find(o => o.orderId === orderId);
      if (found) {
        TodayGroup.add(orderId);
      } else {
        showToast('未マッチID：' + orderId);
      }
      this.renderOrders();
    }, { keepOpen: true });
  },

  async loadAll() {
    this.show('screen-list');
    this.setLoader(true);
    let step = 'init';
    try {
      step = 'localStorage';
      this.recentCountries = JSON.parse(localStorage.getItem('recent_countries') || '[]');
      step = 'getMasterData';
      this.state.masterData = await API.getMasterData();
      if (!this.state.masterData || !Array.isArray(this.state.masterData.countries) || this.state.masterData.countries.length < 10) {
        showToast('マスタデータ不完全。再取得します...');
        API.clearMasterCache();
        step = 'getMasterData(retry)';
        this.state.masterData = await API.getMasterData(true);
      }
      step = 'Calculator.setMaster';
      Calculator.setMaster(this.state.masterData);
      step = 'getOrders';
      const data = await API.getOrders(undefined, undefined, API.DEFAULT_DAYS_BACK);
      step = 'state assignment';
      this.state.orders = data.orders || [];
      this.state.cpassStatus = data.cpass_status || null;  // v3.15
      this.state.syncStatus = data.sync_status || null;    // ★ v3.4.1: 同期エラーバナー用
      // ★ RECOVERY: 未取得 order 件数バッジ更新
      if (window.Recovery && typeof Recovery.setCount === 'function') {
        Recovery.setCount(data.recovery_missing_count || 0);
      }
      step = 'pruneTodayGroup';
      this.pruneTodayGroup();
      step = 'populateCountrySelect';
      this.populateCountrySelect();
      step = 'renderOrders';
      this.renderOrders();
      step = 'updateCpassBanner';
      this.updateCpassBanner();  // v3.15
      step = 'updateSyncErrorBanner';
      this.updateSyncErrorBanner();  // ★ v3.4.1
      step = 'updateBulkPrintBadge';
      this.updateBulkPrintBadge();  // v3.16
      // ★ キャンセル通知 v1.0: バナー + バッジ更新
      step = 'CancelNotice.refresh';
      if (window.CancelNotice && typeof CancelNotice.refresh === 'function') {
        await CancelNotice.refresh();
        this.renderOrders();  // バッジ反映のために再描画
      }
    } catch (err) {
      try { console.error('loadAll failed at step:', step, err); } catch (_) {}
      const msg = (err && err.message) ? err.message : String(err);
      showToast('読み込みエラー[' + step + ']: ' + msg);
    } finally {
      this.setLoader(false);
    }
  },

  pruneTodayGroup() {
    const g = TodayGroup.load();
    if (!g.ids.length) return;
    const done = new Set(this.state.orders.filter(o => o.selectedCarrier).map(o => o.orderId));
    let removed = 0;
    g.ids.forEach(id => {
      if (done.has(id)) { TodayGroup.remove(id); removed++; }
    });
    if (removed > 0) showToast(removed + '件の発送完了を本日グループから除外しました');
  },

  setLoader(show) {
    document.getElementById('list-loader').classList.toggle('hidden', !show);
  },

  populateCountrySelect() {
    const sel = document.getElementById('input-country');
    sel.innerHTML = '';
    const all = (this.state.masterData && this.state.masterData.countries) || [];
    if (!all.length) {
      const o = document.createElement('option');
      o.value = ''; o.textContent = '国マスタが読み込めません';
      sel.appendChild(o);
      return;
    }
    const recent = this.recentCountries
      .map(c => all.find(a => a.code === c))
      .filter(Boolean)
      .slice(0, 10);
    if (recent.length > 0) {
      const og = document.createElement('optgroup');
      og.label = '最近使った国';
      recent.forEach(c => {
        const o = document.createElement('option');
        o.value = c.code; o.textContent = c.name + ' (' + c.code + ')';
        og.appendChild(o);
      });
      sel.appendChild(og);
    }
    const og2 = document.createElement('optgroup');
    og2.label = 'すべての国（コード順）';
    all.slice().sort((a, b) => a.code.localeCompare(b.code)).forEach(c => {
      const o = document.createElement('option');
      o.value = c.code; o.textContent = c.name + ' (' + c.code + ')';
      og2.appendChild(o);
    });
    sel.appendChild(og2);
  },

  recordRecentCountry(code) {
    this.recentCountries = [code, ...this.recentCountries.filter(c => c !== code)].slice(0, 10);
    localStorage.setItem('recent_countries', JSON.stringify(this.recentCountries));
  },

  renderOrders() {
    try {
      this._renderOrdersImpl();
    } catch (err) {
      try { console.error('renderOrders failed:', err); } catch (_) {}
      const list = document.getElementById('order-list');
      if (list) {
        list.innerHTML = '<div class="empty">一覧描画エラー: ' +
          escapeHtml(String(err && err.message ? err.message : err)) +
          '<br><small>サポートに連絡してください</small></div>';
      }
    }
  },

  _renderOrdersImpl() {
    const filterAcc = document.getElementById('filter-account').value;
    const hideDone = document.getElementById('filter-hide-done').checked;
    // v3.13: 発送済（追跡番号あり）を隠すトグル。要素が無い古い HTML には防御的に対応
    const hideShippedEl = document.getElementById('filter-hide-shipped');
    const hideShipped = hideShippedEl ? hideShippedEl.checked : false;
    const list = document.getElementById('order-list');

    // ★ v3.8.12: 「入力済を隠す」+「Zonos未送信」同時ON = 梱包済・発送待ちモード。
    //   入力済を隠さず、逆にePacketライトで確定済(計量済)のZonos未送信のみを残す。
    const zonosPendingOnlyEarly = !!(document.getElementById('filter-zonos-pending') || {}).checked;
    const packedWaitMode = hideDone && zonosPendingOnlyEarly;

    let orders = this.state.orders;
    if (filterAcc) orders = orders.filter(o => o.account === filterAcc);
    if (hideDone && !packedWaitMode) orders = orders.filter(o => !o.selectedCarrier);
    if (hideShipped) orders = orders.filter(o => !(o.trackingNumber || o.fulfillmentStatus === 'FULFILLED'));
    // ★ v1.0 キャンセル通知: キャンセル済を隠す。
    //   v3.2.2: 「印刷済→キャンセル」は紙の抜き取りが必要なので原則残すが、
    //   キャンセル通知を印刷済(AQ=cancelNoticePrintedAt あり=抜き取り対応完了)なら隠す。
    //   → 隠す条件: cancelledAt あり AND (未印刷 OR 通知印刷済)。
    //     残すのは「印刷済 かつ 通知未印刷」(=まだ抜き取り対応していないキャンセルのみ)。
    const hideCancelHistoryEl = document.getElementById('filter-hide-cancel');
    const hideCancelHistory = hideCancelHistoryEl ? hideCancelHistoryEl.checked : false;
    if (hideCancelHistory) {
      orders = orders.filter(o => !(o.cancelledAt && (!o.printedAt || o.cancelNoticePrintedAt)));
    }
    // ★ Zonos未送信 / 追跡スキャン待ち の OR フィルタ
    const zonosPendingEl = document.getElementById('filter-zonos-pending');
    const zonosPendingOnly = zonosPendingEl ? zonosPendingEl.checked : false;
    const trackingPendingEl = document.getElementById('filter-tracking-pending');
    const trackingPendingOnly = trackingPendingEl ? trackingPendingEl.checked : false;
    if (zonosPendingOnly || trackingPendingOnly) {
      orders = orders.filter(function(o) {
        // Zonos未送信判定 (Zonos対象 + DDP未取得 + 未発送 + 代表/単独)
        if (zonosPendingOnly && window.Zonos && window.Zonos.isZonosTargetOrder(o)
            && !o.declarationId && !o.trackingNumber && o.doukonRole !== 'sub' && !o.cancelledAt
            && (!packedWaitMode || o.selectedCarrier === 'ePacketライト')) {
          return true;
        }
        // 追跡スキャン待ち判定
        if (trackingPendingOnly && window.TrackingScan
            && window.TrackingScan.isTrackingTargetOrder(o)) {
          return true;
        }
        return false;
      });
    }

    const todayBar = document.getElementById('today-bar');
    const todayCount = TodayGroup.count();
    if (todayCount > 0) {
      todayBar.classList.remove('hidden');
      document.getElementById('today-count').textContent = todayCount + '件';
    } else {
      todayBar.classList.add('hidden');
    }

    // v3.18.8: 発送期日警告バナーを更新 (フィルタに依らず全注文で集計)
    this._updateDeadlineBanner();

    // v3.18.16: 発送ポリシー不明バナーを更新 (H列空の未発送があれば Seller Hub CSV取込を促す)
    this._updatePolicyBanner();

    // v3.2.1: 仕入値未取得バナーを更新 (Amazon仕入値が無く一括印刷から除外される件数)
    this._updateNoCostPrintBanner();

    // ★ 2026-11-18: メルカリ発送待ちバナー (件数は前回の getPrintTargets の応答・期日は state.orders)
    this._updateMercariWaitBanner();

    // ★ v3.10.14: 「📮 メルカリ未評価を印刷 (N)」「📮 入荷照合」ボタンの出し分け
    this._updateMercariArrivalButtons();

    // ★ Zonos: 期限切迫バナー更新
    this._updateZonosExpireBanner();

    if (orders.length === 0) {
      list.innerHTML = '<div class="empty">表示できる注文がありません<br>右上の⟳で同期するか、+で手動入力してください<br><span class="muted">（既定: 直近60日／入力済を隠す／発送済を隠す）' + (packedWaitMode ? '<br>※入力済を隠す+Zonos未送信 = ePacketライト確定・発送待ちのみ表示中' : '') + '</span></div>';
      return;
    }

    const todaySet = new Set(TodayGroup.load().ids);
    // ★ v3.18.18: 並び替えトグル有効時はキー順で描画 (本日沈め・新着反転は一時停止)。
    //   無効時は従来通り (本日グループ先頭ソート → 全体反転 = 新着上・本日下)。
    let renderArr;
    const toggled = this._applySortToggle(orders);
    if (toggled) {
      renderArr = toggled;
    } else {
      const sortedOrders = orders.slice().sort((a, b) => {
        const ta = todaySet.has(a.orderId) ? 0 : 1;
        const tb = todaySet.has(b.orderId) ? 0 : 1;
        return ta - tb;
      });
      renderArr = sortedOrders.slice().reverse();
    }

    list.innerHTML = renderArr.map(o => {
      const inToday = todaySet.has(o.orderId);
      const hasUrl = o.imageUrl && String(o.imageUrl).indexOf('http') === 0;
      const thumbHtml = hasUrl
        ? `<img class="order-thumb" src="${escapeAttr(o.imageUrl)}" alt="" loading="lazy" onerror="this.outerHTML='<div class=&quot;order-thumb-placeholder&quot;>&#128230;</div>'">`
        : `<div class="order-thumb-placeholder">&#128230;</div>`;
      // v3.13: 発送済情報の組み立て
      const isShipped = !!(o.trackingNumber || o.fulfillmentStatus === 'FULFILLED');
      const shippedBadge = isShipped ? '<span class="badge shipped">✓ 発送済</span>' : '';
      // v3.15: CPaSS 未取込警告バッジ (発送済かつ未取込のみ)。v3.18.16: キャンセル済は非表示
      const cpassUnimportedBadge = (o.cpass_unimported && !o.cancelledAt) ? '<span class="badge cpass-unimported">⚠ CPaSS未取込</span>' : '';
      // v3.16: 印刷済バッジ
      const printedBadge = o.printedAt ? '<span class="badge printed">🖨 印刷済</span>' : '';
      // v3.17: 発送期日バッジ (緊急度4段階 + 期限不明)。発送済はバッジ非表示。v3.18.16: キャンセル済も非表示
      const deadlineBadge = (!isShipped && !o.cancelledAt) ? this._buildDeadlineBadge(o.shipByDate) : '';
      // ★ Phase 3a: AU 宛て A$1,000 以下 → 包装に eBay の ABN 記載 (未発送・未キャンセルのみ)
      const auAbn = OrderCurrency.needsAuAbn(o, this.state.orders);
      const auAbnBadge = auAbn ? '<span class="badge au-abn">🇦🇺 ABN記載</span>' : '';
      const auAbnNote = auAbn ? `<div class="order-au-abn">📝 包装に ${escapeHtml(OrderCurrency.ABN_TEXT)} を記載</div>` : '';
      const shippingInfoHtml = isShipped ? `
          <div class="order-shipping-info">
            <div class="ship-date">📮 ${escapeHtml(this.formatShippedAt(o.shippedAt))} 発送</div>
            <div class="ship-tracking">${escapeHtml(o.trackingNumber)}</div>
          </div>` : '';

      // v3.18: 同梱関連の要素を組み立て
      const dk = this._buildDoukonElements(o);

      // OrderID 表示: 同梱代表/サブは枠付き、それ以外は素のテキスト
      const orderIdHtml = dk.idBoxHtml
        ? dk.idBoxHtml
        : `<div class="order-id">${escapeHtml(o.orderId)}</div>`;

      // ★ キャンセル通知 v1.0: バッジ + class 追記
      const cancelClass = (window.CancelNotice && CancelNotice.buildItemClass)
        ? CancelNotice.buildItemClass(o)
        : '';
      const cancelBadge = (window.CancelNotice && CancelNotice.buildBadge)
        ? CancelNotice.buildBadge(o)
        : '';
      // ★ RECOVERY: メール由来(仮) バッジ + class
      const recoveryClass = (window.Recovery && Recovery.buildItemClass)
        ? Recovery.buildItemClass(o)
        : '';
      const recoveryBadge = (window.Recovery && Recovery.buildBadge)
        ? Recovery.buildBadge(o)
        : '';

      return `
      <div class="order-item${inToday ? ' in-today' : ''}${isShipped ? ' shipped' : ''}${dk.itemClass}${cancelClass}${recoveryClass}" data-id="${escapeAttr(o.orderId)}" data-line-item-id="${escapeAttr(o.lineItemId || '')}">
        ${dk.bannerHtml}
        ${thumbHtml}
        <div class="order-body">
          <div class="order-head">
            <span class="badge acc-${escapeAttr(o.account)}">${escapeHtml(o.account)}</span>
            ${inToday ? '<span class="today-tag">本日</span>' : ''}
            ${o.selectedCarrier ? '<span class="badge done">確定</span>' : ''}
            ${shippedBadge}
            ${cpassUnimportedBadge}
            ${printedBadge}
            ${cancelBadge}
            ${recoveryBadge}
            ${dk.badgeHtml}
            ${dk.subTagHtml}
            ${deadlineBadge}
            ${auAbnBadge}
            ${MercariTrackUi.badgeHtml(o)}
            ${(window.Zonos && window.Zonos.buildZonosBadge) ? window.Zonos.buildZonosBadge(o) : ''}
          </div>
          ${dk.warningBarHtml}
          ${orderIdHtml}
          <div class="order-meta">${escapeHtml(o.country || '?')} / ${escapeHtml(o.itemTitle || '')}</div>
          ${auAbnNote}
          ${o.selectedCarrier ? `<div class="order-cost">${escapeHtml(o.selectedCarrier)} ¥${o.shippingCost}</div>` : ''}
          ${shippingInfoHtml}
          ${(window.Zonos && window.Zonos.isZonosTargetOrder(o) && !o.declarationId && !o.trackingNumber && o.doukonRole !== 'sub' && !o.cancelledAt)
            ? `<button class="zonos-card-btn" data-zonos-order-id="${escapeAttr(o.orderId)}">📦 Zonosへ送信${(o.doukonRole === 'lead' && o.doukonCount > 1) ? ' (' + o.doukonCount + '点まとめて)' : ''}</button>`
            : ''}
          ${(window.Zonos && !window.Zonos.isZonosTargetOrder(o) && o.country && o.shippingPolicy) ? window.Zonos.buildZonosScopeNote(o) : ''}
          ${(window.TrackingScan && window.TrackingScan.isTrackingTargetOrder) ? window.TrackingScan.buildTrackingButton(o) : ''}
          ${this.renderCpassInfo(o.cpass, o)}
          ${this.renderAmazonCost(o)}
          ${this.renderSpQuote(o)}
          ${dk.breakdownHtml}
        </div>
      </div>`;
    }).join('');

    // ★ Zonos: 送信ボタンのクリックハンドラ (イベント委譲)
    list.querySelectorAll('[data-zonos-order-id]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const zid = btn.getAttribute('data-zonos-order-id');
        if (window.Zonos && window.Zonos.Screen) {
          window.Zonos.Screen.open(zid);
        }
      });
    });

    // ★ 追跡番号スキャン: ボタンのクリックハンドラ (イベント委譲)
    list.querySelectorAll('[data-tracking-order-id]').forEach(btn => {
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const tid = btn.getAttribute('data-tracking-order-id');
        if (window.TrackingScan && window.TrackingScan.openForTracking) {
          const orderData = (this.state.orders || []).find(x => x.orderId === tid);
          window.TrackingScan.openForTracking(tid, orderData);
        }
      });
    });

    // v3.16: 長押し対応 + 通常クリック
    list.querySelectorAll('.order-item').forEach(el => {
      const orderId = el.dataset.id;
      this._bindCardLongPress(el, orderId);
    });
  },

  /**
   * v3.16: カードの長押し検出 (500ms) + 通常クリック
   * - 長押し: 個別印刷/印刷済解除メニューを開く
   * - 通常クリック: 入力画面へ
   */
  _bindCardLongPress(el, orderId) {
    const LONG_MS = 500;
    let pressTimer = null;
    let triggered = false;
    let startY = 0;

    const cleanup = () => {
      if (pressTimer) { clearTimeout(pressTimer); pressTimer = null; }
    };
    const handleStart = (clientY) => {
      triggered = false;
      startY = clientY;
      pressTimer = setTimeout(() => {
        triggered = true;
        if (navigator.vibrate) try { navigator.vibrate(40); } catch (_) {}
        this.showCardActionMenu(orderId);
      }, LONG_MS);
    };
    const handleMove = (clientY) => {
      if (Math.abs(clientY - startY) > 10) cleanup();
    };
    const handleEnd = () => {
      cleanup();
      // triggered フラグは showCardActionMenu 内で参照される
    };

    // Touch
    el.addEventListener('touchstart', (e) => handleStart(e.touches[0].clientY), { passive: true });
    el.addEventListener('touchmove', (e) => handleMove(e.touches[0].clientY), { passive: true });
    el.addEventListener('touchend', handleEnd, { passive: true });
    el.addEventListener('touchcancel', cleanup, { passive: true });

    // Mouse (PC)
    el.addEventListener('mousedown', (e) => handleStart(e.clientY));
    el.addEventListener('mousemove', (e) => { if (pressTimer) handleMove(e.clientY); });
    el.addEventListener('mouseup', handleEnd);
    el.addEventListener('mouseleave', cleanup);

    // 右クリック (PC) でも長押しメニューを開く
    el.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      triggered = true;
      this.showCardActionMenu(orderId);
    });

    // クリック: 長押しでなければ openInput
    el.addEventListener('click', (e) => {
      if (triggered) {
        triggered = false;
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      TodayGroup.add(orderId);
      this.openInput(orderId);
    });
  },

  openInput(orderId) {
    let order = orderId ? this.state.orders.find(o => o.orderId === orderId) : null;
    this.state.currentOrder = order;
    document.getElementById('input-account').textContent = order ? order.account : '（手動入力）';

    // サムネ画像＋商品名（index.htmlが旧版なら要素なし→スキップ）
    const thumbWrap = document.getElementById('input-thumb-wrap');
    const titleEl = document.getElementById('input-item-title');
    const hasUrl = order && order.imageUrl && String(order.imageUrl).indexOf('http') === 0;
    if (thumbWrap) {
      if (hasUrl) {
        thumbWrap.innerHTML = `<img src="${escapeAttr(order.imageUrl)}" alt="" onerror="this.outerHTML='<div class=&quot;order-thumb-placeholder&quot;>&#128230;</div>'">`;
      } else {
        thumbWrap.innerHTML = '<div class="order-thumb-placeholder">&#128230;</div>';
      }
    }
    if (titleEl) titleEl.textContent = (order && order.itemTitle) ? order.itemTitle : '';

    document.getElementById('input-order-id').value = order ? order.orderId : '';
    document.getElementById('input-country').value = order ? order.country : '';

    // v3.14/v3.15: CPaSS パッケージ番号 または 未取込警告 (発送先国と梱包後重量の間)
    const cpassRow = document.getElementById('input-cpass-row');
    const cpassNo = document.getElementById('input-cpass-no');
    const cpassWarning = document.getElementById('input-cpass-warning');
    if (cpassRow && cpassNo) {
      if (order && order.cpass && order.cpass.package_no) {
        // 取込済み: パッケージ番号表示
        cpassNo.textContent = order.cpass.package_no;
        cpassRow.classList.remove('hidden');
        if (cpassWarning) cpassWarning.classList.add('hidden');
      } else if (order && order.cpass_unimported) {
        // v3.15: 未取込: 警告表示
        cpassRow.classList.add('hidden');
        if (cpassWarning) cpassWarning.classList.remove('hidden');
      } else {
        // どちらも該当しない: 両方非表示
        cpassRow.classList.add('hidden');
        if (cpassWarning) cpassWarning.classList.add('hidden');
      }
    }

    // v3.12: order.weightG は実際は kg 単位（Apps Script の getOrders が I列=weightKg を weightG 名で返している）
    // 入力欄は g 単位なので kg→g 変換。1未満なら kg と判断して1000倍、それ以上ならそのまま g として扱う
    const wRaw = order && order.weightG;
    let wG = '';
    if (typeof wRaw === 'number' && wRaw > 0) {
      wG = (wRaw < 10) ? Math.round(wRaw * 1000) : Math.round(wRaw);
    }
    document.getElementById('input-weight').value = wG;
    document.getElementById('input-length').value = order && order.lengthCm ? order.lengthCm : '';
    document.getElementById('input-width').value = order && order.widthCm ? order.widthCm : '';
    document.getElementById('input-height').value = order && order.heightCm ? order.heightCm : '';
    document.getElementById('input-title').textContent = order ? '発送情報入力' : '手動入力';
    const tariffCard = document.getElementById('input-tariff-card');
    // ★段階C Zonos EU: 関税カードは「Zonos 対象（US or EU eligible）」で表示。EU は関税率を Zonos 算出と表示
    const zonosEuCard = !!(order && order.country !== 'US' && this._isZonosEuOrder(order));
    if (order && (order.country === 'US' || zonosEuCard) && (order.customsName || order.hsCode)) {
      tariffCard.classList.remove('hidden');
      document.getElementById('t-customs-name').textContent = order.customsName || '—';
      document.getElementById('t-hs-code').textContent = order.hsCode || '—';
      document.getElementById('t-tariff-rate').textContent = zonosEuCard
        ? 'Zonos算出（EU）'
        : (order.tariffRate ? order.tariffRate.toFixed(1) + '%' : '0.0%');
      const head = tariffCard.querySelector('.muted');
      if (head) head.textContent = zonosEuCard ? '通関情報（EU・日本郵便+Zonos DDP）' : '通関情報（米国向け）';
    } else {
      tariffCard.classList.add('hidden');
    }
    this.show('screen-input');
    // 重量フィールドへ自動フォーカス（既存値があれば全選択でそのまま上書き可能）
    const wf = document.getElementById('input-weight');
    if (wf) {
      try {
        wf.focus();
        wf.select();
      } catch (_) {}
    }
  },

  // ★EU v2 (S1): 税関申告の行数 = 同梱グループ内の異なるASIN数(ASINが無ければ商品名/明細IDで区別)。
  //   同梱でない・値が取れない場合は 1。表示は変えない(計算入力のみ)
  _euDeclLines(order) {
    try {
      if (!order || !order.doukonGroupId || !Array.isArray(this.state.orders)) return 1;
      const keys = {};
      this.state.orders.forEach(x => {
        if (x && x.doukonGroupId === order.doukonGroupId) {
          keys[String(x.asin || x.itemTitle || x.lineItemId || x.orderId)] = 1;
        }
      });
      const n = Object.keys(keys).length;
      return n > 0 ? n : 1;
    } catch (_) { return 1; }
  },

  // ★段階C Zonos EU: 注文が Zonos EU 対象か(フラグ∧対象国∧IOSS∧★v3.10.3 Economy 系ポリシー)。判定は calculator.js に一本化
  _isZonosEuOrder(order) {
    try {
      if (!order || typeof Calculator === 'undefined' || !Calculator._isZonosEuEligible) return false;
      return Calculator._isZonosEuEligible({ ioss: order.ioss || '', itemPriceUSD: order.itemPrice, shippingPolicy: order.shippingPolicy, declaredJPY: this._declaredTotalJpy(order) }, order.country);
    } catch (_) { return false; }
  },

  // ★v3.10.17: Zonos に申告する合計(円) = 仕入値の合計(同梱は同じグループの全件)。1 件でも仕入値が無ければ 0(不明＝判定しない)
  //   GAS zonosGetData の申告価格(value = Amazon仕入値・数量 1)と同じ数え方
  _declaredTotalJpy(order) {
    try {
      if (!order) return 0;
      let list = [order];
      if (order.doukonGroupId && Array.isArray(this.state.orders)) {
        const m = this.state.orders.filter(x => x && x.doukonGroupId === order.doukonGroupId);
        if (m.length) list = m;
      }
      let sum = 0;
      for (const x of list) {
        const c = Number(x.amazonCost);
        if (!(c > 0)) return 0;
        sum += c;
      }
      return sum;
    } catch (_) { return 0; }
  },

  // ★v3.10.18: EU の 150€ 判定に使う販売価格 = 注文の合計(同じ注文 ID の行の G 列合計・キャンセル行は除く)。
  //   同梱で注文が複数あるときは、いちばん小さい注文の合計(1 件でも 150€ 以下の注文があれば、その荷物は DDP 必須の扱いのまま)。
  //   取れなければ行の価格(従来どおり)
  _orderTotalUsd(order) {
    try {
      if (!order) return 0;
      const own = parseFloat(order.itemPrice) || 0;
      const all = Array.isArray(this.state.orders) ? this.state.orders : [];
      const rows = all.filter(x => x && !x.cancelledAt && (
        x.orderId === order.orderId || (order.doukonGroupId && x.doukonGroupId === order.doukonGroupId)));
      if (!rows.length) return own;
      const totals = {};
      rows.forEach(x => { totals[x.orderId] = (totals[x.orderId] || 0) + (parseFloat(x.itemPrice) || 0); });
      const vals = Object.keys(totals).map(k => totals[k]).filter(v => v > 0);
      if (!vals.length) return own;
      return Math.round(Math.min.apply(null, vals) * 100) / 100;
    } catch (_) { return order ? (parseFloat(order.itemPrice) || 0) : 0; }
  },

  // ★EU v2 (S3): 候補の euBreakdown(model='v2')から関税行の表示文言を作る。v1・内訳なしは null(表示は従来どおり)
  //   ★段階C Zonos EU: zonosBreakdown(model='zonos')があれば Zonos 内訳を同じ場所に出す
  //   line = 「EU関税 €3×n + 手数料 €2×n（+OC手数料2.1%）= ¥x」(>€150 は関税なし・11/1前は手数料なし)
  //   hint = 申告行数 n≥2 のとき「同梱 n 行: 同じ HS コードの品目にまとめると €5×(n−1) 節約」
  _euBreakdownText(c) {
    const z = c && c.zonosBreakdown;
    if (z && z.model === 'zonos') {
      const r2 = v => String(Math.round(v * 100) / 100);
      // ★v3.10.2: EU €2 手数料(11/1〜・申告行ごと)を内訳に表示（合計には calculator 側で加算済み）
      const zn = z.lines > 0 ? z.lines : 1;
      const zl = `Zonos関税 €${r2(z.dutyEUR || 0)}` + ((z.handlingEUR > 0) ? ` + EU手数料 €${r2(z.handlingEUR)}` : '')
        + ((z.pddpEUR > 0) ? ` + PDDP €${r2(z.pddpEUR)}` : '')
        + ` + 送金手数料 ¥${Number(z.remittanceJPY || 0).toLocaleString()} + 立替手数料 ¥${Number(z.disbursementJPY || 0).toLocaleString()} = ¥${Number(c.tariffSeller || 0).toLocaleString()}`;
      const zh = (zn >= 2 && (z.dutyEUR > 0 || z.handlingEUR > 0))
        ? `同梱 ${zn} 行: 同じ HS コードの品目にまとめると €${r2(((z.dutyEUR || 0) + (z.handlingEUR || 0)) / zn)}×${zn - 1} 節約`
        : null;
      return { line: zl, hint: zh };
    }
    const b = c && c.euBreakdown;
    if (!b || b.model !== 'v2') return null;
    const n = b.lines > 0 ? b.lines : 1;
    const fmt = v => String(Math.round(v * 100) / 100);
    const dutyUnit = (b.dutyEUR || 0) / n;
    const handUnit = (b.handlingEUR || 0) / n;
    const parts = [];
    if (dutyUnit > 0) parts.push(`EU関税 €${fmt(dutyUnit)}×${n}`);
    if (handUnit > 0) parts.push(`手数料 €${fmt(handUnit)}×${n}`);
    if (!parts.length) return null;
    const base = (b.dutyEUR || 0) + (b.handlingEUR || 0);
    const pct = (b.ocFeeEUR > 0 && base > 0) ? Math.round(b.ocFeeEUR / base * 1000) / 10 : 0;
    const line = parts.join(' + ') + (pct > 0 ? `（+OC手数料${pct}%）` : ' ') + `= ¥${Number(c.tariffSeller || 0).toLocaleString()}`;
    const hint = (n >= 2)
      ? `同梱 ${n} 行: 同じ HS コードの品目にまとめると €${fmt(dutyUnit + handUnit)}×${n - 1} 節約`
      : null;
    return { line, hint };
  },

  _readNum(id) {
    let raw = String(document.getElementById(id).value || '').trim();
    raw = raw.replace(/[０-９．]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0));
    raw = raw.replace(/[,\s]/g, '');
    const n = parseFloat(raw);
    return isNaN(n) ? null : n;
  },

  calculate() {
    const order = this.state.currentOrder;
    const country = document.getElementById('input-country').value;
    let weightG = this._readNum('input-weight');
    const lengthCm = this._readNum('input-length');
    const widthCm = this._readNum('input-width');
    const heightCm = this._readNum('input-height');

    if (!country) return showToast('発送先国を選択してください');

    // v3.12: 重量が極端に小さい（< 10g）場合は kg 入力と判断して救済
    if (weightG !== null && weightG > 0 && weightG < 10) {
      const corrected = Math.round(weightG * 1000);
      if (confirm(`重量「${weightG}」は kg 単位の入力ですか？\nOK で ${corrected}g に補正して計算します。`)) {
        weightG = corrected;
        document.getElementById('input-weight').value = weightG;
      }
    }

    const missing = [];
    if (!weightG || weightG <= 0) missing.push('重量');
    if (!lengthCm || lengthCm <= 0) missing.push('長');
    if (!widthCm || widthCm <= 0) missing.push('幅');
    if (!heightCm || heightCm <= 0) missing.push('高');
    if (missing.length) {
      console.log('[Validation NG]', { country, weightG, lengthCm, widthCm, heightCm });
      return showToast(missing.join('・') + ' が未入力または0です');
    }

    const input = {
      country: country,
      weightG: Math.round(weightG),
      lengthCm: lengthCm,
      widthCm: widthCm,
      heightCm: heightCm,
      itemPriceUSD: order ? order.itemPrice : 0,
      orderTotalUSD: order ? this._orderTotalUsd(order) : 0, // ★v3.10.18: 注文の合計(EU の 150€ 判定用。明細が複数ある注文は 1 行の価格では判定しない)
      tariffRate: order ? order.tariffRate : 0,
      declLines: this._euDeclLines(order), // ★EU v2: 申告行数(同梱は異なるASIN数・取れなければ1)
      ioss: order ? (order.ioss || '') : '', // ★段階C Zonos EU: 注文行の IOSS 列(空なら Zonos EU 対象外)
      shippingPolicy: order ? (order.shippingPolicy || '') : '', // ★v3.10.3: Economy 系でなければ Zonos EU 対象外(手動入力は不問)
      declaredJPY: this._declaredTotalJpy(order), // ★v3.10.17: 申告合計(同梱の仕入値の合計)。150€ 超は Zonos DDP 不可
      manual: !order                         // ★段階C Zonos EU: 注文に紐付かない手動入力
    };
    this.state.currentInput = input;
    const result = Calculator.calculate(input);
    this.state.currentResult = result;
    this.state.selectedCarrierIndex = 0;
    this.recordRecentCountry(input.country);
    this.renderResult(result);
    this.show('screen-result');
  },

  renderResult(result) {
    document.getElementById('m-actual').textContent = result.context.actualG + ' g';
    document.getElementById('m-vol8').textContent = result.context.vol8000G + ' g';
    document.getElementById('m-vol5').textContent = result.context.vol5000G + ' g';
    document.getElementById('m-country').textContent = result.context.country;

    const list = document.getElementById('result-list');
    if (result.candidates.length === 0) {
      list.innerHTML = '<div class="empty">利用可能な発送方法がありません<br>サイズ・重量を確認してください</div>';
      document.getElementById('btn-confirm').classList.add('hidden');
      return;
    }
    // v3.10: shipping policy に応じた推奨ハイライトの算出
    const order = this.state.currentOrder;
    const shippingPolicy = order ? order.shippingPolicy : '';
    let recommendedTypes = this.getRecommendedCarrierTypes(shippingPolicy);
    // ★EU関税DDP(10/1〜): EU宛てEconomy帯はePacket除外 → 推奨をSpeedPAK Ecoに差し替える
    //   ★段階C Zonos EU: 日本郵便+Zonos DDP が候補に戻った(context.zonosEu)ときは差し替えない
    if (result.context && result.context.euDdp && !result.context.zonosEu && recommendedTypes.indexOf('epacket') !== -1) {
      recommendedTypes = recommendedTypes.filter(t => t !== 'epacket');
      if (recommendedTypes.indexOf('speedpak') === -1) recommendedTypes.push('speedpak');
    }
    // ★v3.10.10: ゴールドのカードが 1 枚も無いときは案内バーを出さない(Economy で ePacket 除外時など)
    const hintHtml = (recommendedTypes.length > 0 && result.candidates.some(c => this.isRecommendedCarrier(c.carrier, recommendedTypes)))
      ? '<div class="shipping-hint"><b>ゴールド色のカード</b>から安い方を選択</div>'
      : '';
    // ★v3.10.10: ePacketライトの最小サイズ不足ヒント(案内バーの下・カードの前)。確認ポップアップの「進める」記録は計算し直したら消す
    const sizeHintHtml = this._sizeHintHtml();
    this.state.econWarnAccepted = {};

    const legendHtml = `
      <div class="legend">
        <div class="legend-item"><span class="carrier-circle c-epacket"></span>ePacketライト</div>
        <div class="legend-item"><span class="carrier-circle c-eco"></span>SpeedPAK Eco</div>
        <div class="legend-item"><span class="carrier-circle c-dhl"></span>Ship via DHL</div>
        <div class="legend-item"><span class="carrier-circle c-fedex"></span>Ship via FedEx</div>
      </div>
    `;
    list.innerHTML = hintHtml + sizeHintHtml + legendHtml + result.candidates.map((c, i) => {
      const colorClass = this.getCarrierColorClass(c.carrier);
      const carrierShort = this.shortenCarrier(c.carrier);
      const trackingNote = [c.tracking ? '追跡あり' : '', c.insurance ? '補償あり' : ''].filter(Boolean).join('・');
      const isRecommended = this.isRecommendedCarrier(c.carrier, recommendedTypes);

      let breakdownHtml = '';
      let euHintHtml = ''; // ★EU v2 (S3): 同梱 n≥2 の一言(内訳行の下に1行)
      if (c.tariffBuyer > 0 && c.tariffSeller === 0) {
        breakdownHtml = `
          <span>送料のみ</span>
          <span class="buyer-badge">関税¥${c.tariffBuyer.toLocaleString()} 買い手負担</span>
        `;
      } else {
        const parts = [`送料 ¥${c.basicCost.toLocaleString()}`];
        // ★EU v2 (S3): 内訳(申告行数 n・€表記)を関税行に出す。v1 は従来どおり「+ 関税 ¥x」
        const euText = (c.tariffSeller > 0) ? this._euBreakdownText(c) : null;
        if (euText) parts.push(`+ ${euText.line}`);
        else if (c.tariffSeller > 0) parts.push(`+ 関税 ¥${c.tariffSeller.toLocaleString()}`);
        if (c.usFees > 0) parts.push(`+ 通関費 ¥${c.usFees.toLocaleString()}`);
        if (c.surcharge > 0) parts.push(`+ サーチャージ ¥${c.surcharge.toLocaleString()}`);
        // ★P2 (2026-10-28): 繁忙期追加金はサーチャージの内数(合計には既に含まれる)。マスタに期間終了日が無ければ出さない
        if (c.peakJPY > 0) {
          const peakTo = this._peakToMD();
          if (peakTo) parts.push(`　└ 内 繁忙期追加金 ¥${c.peakJPY.toLocaleString()}（DHL・〜${peakTo}）`);
        }
        breakdownHtml = parts.map(p => `<span>${escapeHtml(p)}</span>`).join('');
        if (euText && euText.hint) {
          euHintHtml = `<div class="eu-decl-hint" style="font-size:11px;color:var(--text-secondary);padding-top:4px;">💡 ${escapeHtml(euText.hint)}</div>`;
        }
      }
      // ★v3.10.9: ePacket(日本郵便)は料金帯の境目注意(窓口計量で帯が変わるのを防ぐ)
      let boundaryHtml = '';
      if (/^ePacketライト/.test(c.carrier)) {
        const note = this._epacketBoundaryNote(result.context.actualG, (this.state.currentInput || {}).country);  // context.country は国名なので入力の国コードを使う
        if (note) boundaryHtml = `<div class="epacket-boundary-note" style="font-size:12px;color:#c62828;font-weight:600;padding-top:4px;">${escapeHtml(note)}</div>`;
      }

      return `
        <div class="result-card${isRecommended ? ' recommended' : ''}" data-idx="${i}">
          <div class="card-header">
            <span class="carrier-circle ${colorClass}"></span>
            <span class="carrier-name">${escapeHtml(carrierShort)}</span>
            ${i === 0 ? '<span class="recommend-badge">最安</span>' : ''}
          </div>
          <div class="card-main">
            <div class="card-info">
              ${escapeHtml(c.detail)}・${(c.billableG/1000).toFixed(2)}kg<br>
              ${escapeHtml(c.estimatedDays)}${trackingNote ? '・' + escapeHtml(trackingNote) : ''}
            </div>
            <div class="card-price-big">¥${c.totalCost.toLocaleString()}</div>
          </div>
          <div class="card-breakdown">
            ${breakdownHtml}
          </div>
          ${euHintHtml}
          ${boundaryHtml}
        </div>
      `;
    }).join('');
    list.querySelectorAll('.result-card').forEach(el => {
      el.onclick = () => {
        const idx = parseInt(el.dataset.idx, 10);
        // ★v3.10.10: Economy の注文で DHL/FedEx を押したら差額つきの確認(選ぶのはポップアップの答えのあと)
        if (this._needEconomyExpressWarn(idx)) { this._openEconomyWarn(idx); return; }
        this._selectResultCard(idx);
      };
    });
    const first = list.querySelector('.result-card');
    if (first) first.classList.add('selected');
    document.getElementById('btn-confirm').classList.remove('hidden');

    if (result.context.tariffJPY > 0) {
      const order = this.state.currentOrder;
      const hsCode = order ? order.hsCode : '';
      const itemPrice = order ? order.itemPrice : 0;
      const summary = document.createElement('div');
      summary.className = 'tariff-summary';
      summary.innerHTML = `
        <div class="left">
          <div class="label">米国関税概算</div>
          <div class="detail">HS ${escapeHtml(hsCode || '?')} / 税率 ${result.context.tariffRate.toFixed(1)}% / 価格 $${itemPrice}</div>
        </div>
        <div class="right">¥${result.context.tariffJPY.toLocaleString()}</div>
      `;
      list.appendChild(summary);
    }

    // v3.11: 除外された配送会社と理由を末尾に表示（デバッグ可視化）
    if (result.excluded && result.excluded.length > 0) {
      const exDiv = document.createElement('div');
      exDiv.className = 'excluded-info';
      exDiv.innerHTML = '<div class="excluded-title">候補外（理由）</div>' +
        result.excluded.map(e =>
          `<div class="excluded-row">・<b>${escapeHtml(e.name)}</b>: ${escapeHtml(e.reason)}</div>`
        ).join('');
      list.appendChild(exDiv);
    }
  },

  // ★P2 (2026-10-28): master.peakSurcharge.dhl.to('yyyy-MM-dd') → 'M/D'。無い・読めなければ null(行を出さない)
  _peakToMD() {
    const m = this.state && this.state.masterData;
    const to = m && m.peakSurcharge && m.peakSurcharge.dhl && m.peakSurcharge.dhl.to;
    const mt = /^(\d{4})-(\d{2})-(\d{2})/.exec(String(to || '').trim());
    return mt ? (parseInt(mt[2], 10) + '/' + parseInt(mt[3], 10)) : null;
  },

  getCarrierColorClass(carrier) {
    if (carrier.indexOf('ePacket') !== -1) return 'c-epacket';
    if (carrier.indexOf('Ship via DHL') !== -1) return 'c-dhl';
    if (carrier.indexOf('Ship via FedEx') !== -1) return 'c-fedex';
    if (carrier.indexOf('SpeedPAK Economy') !== -1) return 'c-eco';
    return 'c-eco';
  },

  /**
   * v3.10: shipping policy から推奨する配送会社タイプ群を返す
   * v3.17.6: DHL/FedEx は既知の全 shipping policy で常時推奨表示する
   *   policy 固有の推奨キャリア + DHL + FedEx を返す
   * 戻り値:
   *   ['speedpak','dhl','fedex']     → eBay SpeedPAK Economy
   *   ['dhl','fedex']                → Expedited International Shipping / eBay SpeedPAK Expedited
   *   ['epacket','dhl','fedex']      → Economy International Shipping
   *   []                              → policy 不明・未定義 → ハイライトしない (現状維持)
   * 判定順序: SpeedPAK Economy（完全一致）→ Expedited（含む）→ Economy（含む）
   * ★v3.10.10 (2026-11-13 ユーザー決定): Economy の注文では DHL/FedEx をゴールドにしない
   *   ['speedpak']  → eBay SpeedPAK Economy
   *   ['epacket']   → Economy を含むポリシー(Economy International Shipping 等)
   *   Expedited と policy 不明は従来どおり
   */
  getRecommendedCarrierTypes(shippingPolicy) {
    const policy = String(shippingPolicy || '');
    if (policy === 'eBay SpeedPAK Economy') return ['speedpak'];
    if (policy.indexOf('Expedited') !== -1) return ['dhl', 'fedex'];
    if (policy.indexOf('Economy') !== -1) return ['epacket'];
    return [];
  },

  /** ★v3.10.10: 候補が DHL/FedEx なら 'dhl' / 'fedex'、それ以外は null */
  _expressType(carrier) {
    const c = String(carrier || '');
    if (c.indexOf('Ship via DHL') !== -1) return 'dhl';
    if (c.indexOf('Ship via FedEx') !== -1) return 'fedex';
    return null;
  },

  /** ★v3.10.10: 今の提案結果が「Economy の注文」(注文あり・ポリシー名に Economy) か */
  _isEconomyOrderNow() {
    const order = this.state.currentOrder;
    return !!order && Calculator.isEconomyOrderPolicy(order.shippingPolicy);
  },

  /** ★v3.10.10: 候補カードを選ぶ(見た目と selectedCarrierIndex をそろえる) */
  _selectResultCard(idx) {
    const list = document.getElementById('result-list');
    if (!list) return;
    list.querySelectorAll('.result-card').forEach(x => {
      x.classList.toggle('selected', parseInt(x.dataset.idx, 10) === idx);
    });
    this.state.selectedCarrierIndex = idx;
  },

  /**
   * ★v3.10.10: Economy の注文で DHL/FedEx のカードを押したとき、確認ポップアップを出すべきか。
   *   出さない: 注文なし/Economy 以外/押したのが DHL・FedEx 以外/最安が DHL・FedEx 自身/
   *            同じ提案結果で同じ運送会社を「このまま進める」にした後
   */
  _needEconomyExpressWarn(idx) {
    const r = this.state.currentResult;
    if (!r || !r.candidates || !r.candidates[idx]) return false;
    if (!this._isEconomyOrderNow()) return false;
    const type = this._expressType(r.candidates[idx].carrier);
    if (!type) return false;
    if (this._expressType(r.candidates[0].carrier)) return false;
    if (this.state.econWarnAccepted && this.state.econWarnAccepted[type]) return false;
    return true;
  },

  /** ★v3.10.10: 確認ポップアップの枠(初回だけ body に作る。index.html は変えない) */
  _ensureEconomyWarnDom() {
    let ov = document.getElementById('econ-warn-overlay');
    if (ov) return ov;
    ov = document.createElement('div');
    ov.id = 'econ-warn-overlay';
    ov.className = 'econ-warn-overlay hidden';
    ov.innerHTML = `
      <div class="econ-warn-dialog" role="dialog" aria-modal="true" aria-labelledby="econ-warn-title">
        <div class="econ-warn-title" id="econ-warn-title">⚠ Economy の注文です</div>
        <div class="econ-warn-body" id="econ-warn-body"></div>
        <table class="econ-warn-table"><tbody id="econ-warn-rows"></tbody></table>
        <div class="econ-warn-buttons">
          <button class="primary" id="econ-warn-back">Economy に戻す</button>
          <button class="secondary" id="econ-warn-go"></button>
        </div>
      </div>`;
    document.body.appendChild(ov);
    // 枠の外を押したら「Economy に戻す」と同じ
    ov.addEventListener('click', (e) => { if (e.target === ov) this._closeEconomyWarn(false); });
    document.getElementById('econ-warn-back').onclick = () => this._closeEconomyWarn(false);
    document.getElementById('econ-warn-go').onclick = () => this._closeEconomyWarn(true);
    // 戻る操作(端末の戻る・Esc)も「Economy に戻す」と同じ
    window.addEventListener('popstate', () => {
      if (this._econWarn && this._econWarn.open) this._closeEconomyWarn(false, true);
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && this._econWarn && this._econWarn.open) this._closeEconomyWarn(false);
    });
    return ov;
  },

  /** ★v3.10.10: 確認ポップアップを開く(idx = 押した DHL/FedEx のカード) */
  _openEconomyWarn(idx) {
    const r = this.state.currentResult;
    const picked = r.candidates[idx];
    const cheapest = r.candidates[0];
    const type = this._expressType(picked.carrier);
    const label = type === 'dhl' ? 'DHL' : 'FedEx';
    const ov = this._ensureEconomyWarnDom();
    const yen = (n) => '¥' + Number(n).toLocaleString();
    document.getElementById('econ-warn-body').textContent =
      `買い手が選んだ発送方法は Economy です。${label} で送りますか。`;
    document.getElementById('econ-warn-rows').innerHTML = `
      <tr><th>最安: ${escapeHtml(this.shortenCarrier(cheapest.carrier))}</th><td>${yen(cheapest.totalCost)}</td></tr>
      <tr><th>${escapeHtml(this.shortenCarrier(picked.carrier))}</th><td>${yen(picked.totalCost)}</td></tr>
      <tr class="econ-warn-diff"><th>差額</th><td>+${yen(picked.totalCost - cheapest.totalCost)}</td></tr>`;
    document.getElementById('econ-warn-go').textContent = `このまま ${label} で進める`;
    this._econWarn = { open: true, idx, type };
    ov.classList.remove('hidden');
    try { history.pushState({ econWarn: 1 }, ''); this._econWarn.pushed = true; } catch (e) { /* 履歴が使えなくても動く */ }
  },

  /** ★v3.10.10: 閉じる。proceed=true → 押したカードのまま / false → 最安(先頭)を選び直す */
  _closeEconomyWarn(proceed, fromPopstate) {
    const w = this._econWarn;
    if (!w || !w.open) return;
    w.open = false;
    const ov = document.getElementById('econ-warn-overlay');
    if (ov) ov.classList.add('hidden');
    if (proceed) {
      this.state.econWarnAccepted = this.state.econWarnAccepted || {};
      this.state.econWarnAccepted[w.type] = true;
      this._selectResultCard(w.idx);
    } else {
      this._selectResultCard(0);
    }
    if (w.pushed && !fromPopstate) { try { history.back(); } catch (e) { /* noop */ } }
  },

  /**
   * ★v3.10.10: ePacketライトの最小サイズ不足ヒント(青い 1 枚)。出さないときは ''。
   *   判定と金額は Calculator.epacketMinSizeHint(純関数)。表示だけで他のカードの額は変えない
   */
  _sizeHintHtml() {
    let h = null;
    try { h = Calculator.epacketMinSizeHint(this.state.currentInput); } catch (e) { h = null; }
    if (!h) return '';
    const n1 = (x) => String(Math.round(x * 10) / 10);
    const yen = (n) => '¥' + Number(n).toLocaleString();
    const edgeName = (s) => s.edge === 'max' ? '最大辺' : '2 番目の辺';
    const head = h.shortBy.length === 1
      ? `あと ${n1(h.shortBy[0].cm)}cm で ePacketライトが使えます`
      : `あと ${h.shortBy.map(s => (s.edge === 'max' ? '最大辺 ' : '2 番目 ') + n1(s.cm) + 'cm').join('・')} で ePacketライトが使えます`;
    const body = h.shortBy.map(s => `${edgeName(s)}が ${n1(s.current)}cm(基準 ${n1(s.min)}cm)`).join('・') +
      `。少し大きめの封筒に入れて測り直すと ${yen(h.totalCost)}(今の最安より ${yen(h.saveVsCheapest)} 安い)です。`;
    const note = h.zonosEu ? '<div class="size-hint-note">※ 日本郵便+Zonos DDP・Zonos の関税見込みを含む額</div>' : '';
    return `<div class="size-hint"><div class="size-hint-head">📏 ${escapeHtml(head)}</div>` +
      `<div class="size-hint-body">${escapeHtml(body)}</div>${note}</div>`;
  },

  /** v3.10: carrier 名と推奨タイプ群から、ハイライト対象か判定 */
  isRecommendedCarrier(carrier, types) {
    if (!types || types.length === 0) return false;
    const c = String(carrier || '');
    if (types.indexOf('epacket') !== -1 && c.indexOf('ePacket') !== -1) return true;
    if (types.indexOf('speedpak') !== -1 && c.indexOf('SpeedPAK Economy') !== -1) return true;
    if (types.indexOf('dhl') !== -1 && c.indexOf('Ship via DHL') !== -1) return true;
    if (types.indexOf('fedex') !== -1 && c.indexOf('Ship via FedEx') !== -1) return true;
    return false;
  },

  /**
   * v3.13: 発送日 "YYYY-MM-DD" → "M/D" 形式に整形
   * 不正な値や空はそのまま返す（カードで表示しないかは呼び出し元判断）
   */
  formatShippedAt(s) {
    if (!s) return '';
    const m = String(s).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return String(s);
    return parseInt(m[2], 10) + '/' + parseInt(m[3], 10);
  },

  /**
   * v3.17: shipByDate (ISO 8601 UTC) を JST に変換し、緊急度メタデータを返す
   * v3.17.7: iOS Safari の任意例外 (RangeError "The string did not match...") を完全に捕捉
   * 戻り値: { date: Date|null, level: 'red'|'orange'|'yellow'|'green'|'gray',
   *           label: string ("5/22(金) 23:59" / "期限不明"), hoursLeft: number|null }
   */
  computeDeadlineMeta(shipByDate) {
    var grayResult = { date: null, level: 'gray', label: '期限不明', hoursLeft: null };
    try {
      if (shipByDate == null || shipByDate === '') return grayResult;
      // 型安全変換: 文字列でない値も String() 化、空白も除去
      var s;
      try { s = String(shipByDate).trim(); } catch (e1) { return grayResult; }
      if (!s) return grayResult;
      // iOS Safari 互換: "YYYY-MM-DD HH:MM:SS" や "YYYY/MM/DD HH:MM" を ISO に整形
      // (Apps Script の Sheets セルが日時として返ってきた場合のフォールバック)
      var normalized = s
        .replace(/^(\d{4})\/(\d{2})\/(\d{2})/, '$1-$2-$3')   // YYYY/MM/DD → YYYY-MM-DD
        .replace(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})/, '$1-$2-$3T$4:$5:$6Z'); // space→T
      var d;
      try { d = new Date(normalized); } catch (e2) { return grayResult; }
      var t;
      try { t = d && d.getTime ? d.getTime() : NaN; } catch (e3) { return grayResult; }
      if (!t || isNaN(t)) return grayResult;
      var now = new Date();
      var hoursLeft = (t - now.getTime()) / (1000 * 60 * 60);
      // v3.18.8: 残りカレンダー日数(JST)ベースの4段階＋無色
      //  JSTの暦日番号で差分を取る (時刻ではなく「日付」で残り日数を判定)
      var jstDay = function (dateObj) {
        return Math.floor((dateObj.getTime() + 9 * 3600 * 1000) / (24 * 3600 * 1000));
      };
      var daysLeft = jstDay(d) - jstDay(now);
      // 仕様: ≥8日=white(白チップ) / 7日=green / 6-5=yellow / 4-3=orange / 2-1=red / 当日(0)=red / 超過=red
      //   v3.18.19: ≥8日も非表示にせず白チップで表示 (全注文に期日チップ)
      var level;
      if (daysLeft >= 8) level = 'white';
      else if (daysLeft === 7) level = 'green';
      else if (daysLeft >= 5) level = 'yellow';   // 6,5
      else if (daysLeft >= 3) level = 'orange';   // 4,3
      else level = 'red';                          // 2,1,0,超過
      var label;
      try { label = this._formatDeadlineJst(d); } catch (e4) { label = '期限不明'; }
      return { date: d, level: level, label: label, hoursLeft: hoursLeft, daysLeft: daysLeft };
    } catch (e) {
      try { console.warn('computeDeadlineMeta error:', e && e.message ? e.message : e, 'input:', shipByDate); } catch (_) {}
      return grayResult;
    }
  },

  /**
   * v3.17: Date を JST の "M/D(曜) HH:MM" に整形 (例: "5/22(金) 23:59")
   * v3.17.7: 完全例外捕捉 (Invalid Date のメソッド呼出も安全に)
   */
  _formatDeadlineJst(d) {
    try {
      if (!d || !d.getTime) return '';
      var t = d.getTime();
      if (isNaN(t)) return '';
      var jst = new Date(t + 9 * 60 * 60 * 1000);
      var jt = jst.getTime();
      if (isNaN(jt)) return '';
      var M = jst.getUTCMonth() + 1;
      var D = jst.getUTCDate();
      var h = jst.getUTCHours();
      var m = jst.getUTCMinutes();
      var youbi = ['日','月','火','水','木','金','土'][jst.getUTCDay()];
      var pad = function(n) { return n < 10 ? '0' + n : '' + n; };
      return M + '/' + D + '(' + youbi + ') ' + pad(h) + ':' + pad(m);
    } catch (e) {
      return '';
    }
  },

  /**
   * v3.18: 同梱グループラベル (A/B/C/D/E) → 色定義
   */
  _doukonColors: {
    A: { bg: '#E3DCFB', fg: '#2E2280', border: '#C5B9F2' }, // Indigo
    B: { bg: '#FCE0EC', fg: '#7A1247', border: '#F4C0D1' }, // Magenta
    C: { bg: '#DAEAFB', fg: '#0C447C', border: '#85B7EB' }, // Blue
    D: { bg: '#F0E5D3', fg: '#5C3A0E', border: '#C9A86E' }, // Sand
    E: { bg: '#DBF0F2', fg: '#0E5460', border: '#7AC0CC' }  // Cyan
  },

  /**
   * v3.18: 同梱カードのHTML部品を一括で組み立て
   *  - 引数: order (doukonGroupLabel, doukonGroupSize, doukonRole, doukonGroupLeadId が必須)
   *  - 戻り値: { itemClass, bannerHtml, badgeHtml, subTagHtml, idBoxHtml, warningBarHtml, breakdownHtml }
   *  - 同梱なしの注文では空文字主体の安全な値を返す
   */
  _buildDoukonElements(o) {
    const empty = { itemClass: '', bannerHtml: '', badgeHtml: '', subTagHtml: '', idBoxHtml: '', warningBarHtml: '', breakdownHtml: '' };
    try {
      if (!o || !o.doukonGroupId || !o.doukonGroupLabel) return empty;
      const label = String(o.doukonGroupLabel);
      const role = String(o.doukonRole || '');
      const isLead = role === 'lead';
      const isSub = role === 'sub';
      const groupSize = parseInt(o.doukonGroupSize, 10) || 0;
      const colors = this._doukonColors[label] || this._doukonColors.A;
      const isPattern2 = String(o.doukonGroupId).indexOf('P2-') === 0;
      const leadOrderId = String(o.doukonGroupLeadId || '');

      // 1) カードに付与するクラス（左ボーダー色＋背景）
      const itemClass = isLead
        ? ' doukon doukon-lead doukon-' + label.toLowerCase()
        : (isSub ? ' doukon doukon-sub' : '');

      // 2) 上部バナー
      const bannerLabel = isLead
        ? '📦 同梱グループ' + label + ' ・代表 ・' + groupSize + '点まとめて計測'
        : '📦 同梱グループ' + label + ' ・サブ ・計測不要 (代表へ)';
      const bannerStyle = isLead
        ? 'background:' + colors.bg + ';color:' + colors.fg + ';border:0.5px solid ' + colors.border + ';'
        : 'background:#ECECEC;color:#5A5A5A;border:0.5px solid #B4B2A9;';
      const bannerHtml = '<div class="doukon-banner" style="' + bannerStyle + '">' + escapeHtml(bannerLabel) + '</div>';

      // 3) 📦 同梱X×N バッジ
      const badgeStyle = 'background:' + colors.bg + ';color:' + colors.fg + ';';
      const badgeHtml = '<span class="badge doukon-badge" style="' + badgeStyle + '">📦 同梱' + escapeHtml(label) + ' ×' + groupSize + '</span>';

      // 4) サブタグ
      const subTagHtml = isSub
        ? '<span class="badge doukon-sub-tag">サブ' + (isPattern2 && leadOrderId ? ' → ' + escapeHtml(leadOrderId.substring(0, 8)) : '') + '</span>'
        : '';

      // 5) ORDER ID 枠: 代表=実線+モノスペース、サブ=破線+取消線
      let idBoxHtml = '';
      if (isLead) {
        idBoxHtml = '<div class="doukon-id-box doukon-id-lead">'
          + '<div class="doukon-id-label">📷 ORDER ID</div>'
          + '<div class="doukon-id-value">' + escapeHtml(o.orderId) + '</div>'
          + '</div>';
      } else if (isSub) {
        idBoxHtml = '<div class="doukon-id-box doukon-id-sub">'
          + '<div class="doukon-id-label">🚫 PICKUP REF</div>'
          + '<div class="doukon-id-value">' + escapeHtml(o.orderId) + '</div>'
          + '</div>';
      }

      // 6) パターン2サブの赤警告バー
      const warningBarHtml = (isSub && isPattern2 && leadOrderId)
        ? '<div class="doukon-warning-bar">⚠️ このOrderIDはスキャン対象外 ・代表は <strong>' + escapeHtml(leadOrderId) + '</strong></div>'
        : '';

      // 7) 同梱内訳ボックス（同グループの他メンバーをリスト）
      const breakdownHtml = this._buildDoukonBreakdown(o, colors, isPattern2, label);

      return {
        itemClass: itemClass,
        bannerHtml: bannerHtml,
        badgeHtml: badgeHtml,
        subTagHtml: subTagHtml,
        idBoxHtml: idBoxHtml,
        warningBarHtml: warningBarHtml,
        breakdownHtml: breakdownHtml
      };
    } catch (e) {
      try { console.warn('_buildDoukonElements failed:', e); } catch (_) {}
      return empty;
    }
  },

  /**
   * v3.18: 同梱内訳ボックスを構築
   *  - 同じ doukonGroupId に属する全注文（this.state.orders から）を列挙
   *  - 各行: 「商品名(短縮) 末尾4桁」+ 「本カード」or「代表」マーク
   */
  _buildDoukonBreakdown(o, colors, isPattern2, label) {
    try {
      const gid = o.doukonGroupId;
      if (!gid || !Array.isArray(this.state.orders)) return '';
      // 同グループのメンバー
      const members = this.state.orders.filter(x => x && x.doukonGroupId === gid);
      if (members.length === 0) return '';

      // 表示順: 代表→サブ。代表が複数いる場合はOrderId昇順
      members.sort((a, b) => {
        const ra = a.doukonRole === 'lead' ? 0 : 1;
        const rb = b.doukonRole === 'lead' ? 0 : 1;
        if (ra !== rb) return ra - rb;
        return String(a.orderId).localeCompare(String(b.orderId));
      });

      // 各行を HTML 化
      const rows = members.map((m, i) => {
        const isSelf = (m.orderId === o.orderId) && (String(m.lineItemId || '') === String(o.lineItemId || ''));
        const isLead = m.doukonRole === 'lead';
        const tail = String(m.orderId || '').slice(-4);
        const shortTitle = String(m.itemTitle || '').substring(0, 40);
        let tag = '';
        if (isSelf) tag = '<span class="dk-tag-self">本カード</span>';
        else if (isLead) tag = '<span class="dk-tag-lead">代表</span>';
        return '<div class="dk-breakdown-row">'
          + '<span class="dk-no">' + (i + 1) + '.</span> '
          + escapeHtml(shortTitle) + ' '
          + '<span class="dk-tail">末尾 ' + escapeHtml(tail) + '</span> '
          + tag
          + '</div>';
      }).join('');

      const headLabel = isPattern2
        ? '📦 同梱' + label + ' 内訳 (' + members.length + '点・別OrderID/同一買主)'
        : '📦 同梱' + label + ' 内訳 (' + members.length + '点・同一OrderID)';

      const buyerLine = (isPattern2 && o.buyerUsername)
        ? '<div class="dk-buyer">👤 buyer: <span class="dk-mono">' + escapeHtml(o.buyerUsername) + '</span></div>'
        : '';

      const style = 'background:' + colors.bg + ';border:0.5px solid ' + colors.border + ';color:' + colors.fg + ';';
      return '<div class="doukon-breakdown" style="' + style + '">'
        + '<div class="dk-breakdown-head">' + escapeHtml(headLabel) + '</div>'
        + buyerLine
        + rows
        + '</div>';
    } catch (e) {
      try { console.warn('_buildDoukonBreakdown failed:', e); } catch (_) {}
      return '';
    }
  },

  /**
   * v3.17: 一覧カード右上に表示する発送期日バッジHTMLを生成
   * v3.17.7: 完全防御 — 何があってもバッジを返す (空文字含む)
   */
  _buildDeadlineBadge(shipByDate) {
    try {
      var meta = this.computeDeadlineMeta(shipByDate);
      if (!meta) return '';
      // v3.18.19: 8日以上先も白チップで表示 (旧 none の非表示分岐は廃止)
      var cls = 'badge due-' + (meta.level || 'gray');
      var icon = '';
      if (meta.level === 'red') icon = '⛔ ';
      else if (meta.level === 'orange') icon = '⚠ ';
      var text;
      if (!meta.level || meta.level === 'gray') {
        text = '期限不明';
      } else if (meta.daysLeft != null && meta.daysLeft < 0) {
        // 超過(締切を過ぎた)は Red のまま「超過」表記で明示
        text = '期限超過 ' + (meta.label || '');
      } else {
        text = '期限 ' + (meta.label || '');
      }
      return '<span class="' + cls + '">' + icon + escapeHtml(text) + '</span>';
    } catch (e) {
      try { console.warn('_buildDeadlineBadge error:', e); } catch (_) {}
      return '';
    }
  },

  /**
   * v3.18.8: 発送期日警告バナーの表示制御
   *  - 残り7日以内(level: green/yellow/orange/red)の「未発送」注文が1件でもあれば表示
   *  - 同梱の重複を避けるため orderId 単位でユニークカウント
   *  - 最も緊急な状態(red>orange>yellow>green)に応じて文言を変える
   */
  _updateDeadlineBanner() {
    try {
      var banner = document.getElementById('deadline-banner');
      if (!banner) return;
      var orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      var seen = {};
      var counts = { red: 0, orange: 0, yellow: 0, green: 0 };
      var total = 0;
      for (var i = 0; i < orders.length; i++) {
        var o = orders[i];
        if (!o || o.trackingNumber || o.fulfillmentStatus === 'FULFILLED') continue;  // 発送済は対象外
        if (o.cancelledAt) continue;                       // ★ v3.18.16: キャンセル済は対象外
        var oid = String(o.orderId || '');
        if (!oid || seen[oid]) continue;                  // orderId 単位でユニーク
        var meta;
        try { meta = this.computeDeadlineMeta(o.shipByDate); } catch (e) { meta = null; }
        if (!meta) continue;
        var lv = meta.level;
        if (lv === 'red' || lv === 'orange' || lv === 'yellow' || lv === 'green') {
          seen[oid] = true;
          counts[lv]++;
          total++;
        }
      }
      if (total === 0) {
        banner.classList.add('hidden');
        banner.classList.remove('urgent-red', 'urgent-orange', 'urgent-yellow', 'urgent-green');
        return;
      }
      // 最緊急レベルでバナー色・文言を決定
      var topLevel = counts.red ? 'red' : (counts.orange ? 'orange' : (counts.yellow ? 'yellow' : 'green'));
      var subText;
      if (counts.red) subText = '⛔ 期限間近/超過が ' + counts.red + '件あります';
      else if (counts.orange) subText = '⚠ 残り3〜4日が ' + counts.orange + '件あります';
      else if (counts.yellow) subText = '残り5〜6日が ' + counts.yellow + '件あります';
      else subText = '残り7日が ' + counts.green + '件あります';

      var countEl = document.getElementById('deadline-banner-count');
      var subEl = document.getElementById('deadline-banner-sub');
      if (countEl) countEl.textContent = total + '件';
      if (subEl) subEl.textContent = subText;
      banner.classList.remove('urgent-red', 'urgent-orange', 'urgent-yellow', 'urgent-green');
      banner.classList.add('urgent-' + topLevel);
      banner.classList.remove('hidden');
    } catch (e) {
      try { console.warn('_updateDeadlineBanner error:', e); } catch (_) {}
    }
  },

  /**
   * v3.18.16: 発送ポリシー不明バナーの表示制御
   *  - 「未発送」かつ shippingPolicy(H列)が空 の注文が1件でもあれば表示
   *  - 同梱の重複を避けるため orderId 単位でユニークカウント
   *  - Seller Hub の CSV を取り込むと H が埋まり、次回ロードで自動的に消える
   */
  _updatePolicyBanner() {
    try {
      var banner = document.getElementById('policy-banner');
      if (!banner) return;
      var orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      var seen = {};
      var total = 0;
      for (var i = 0; i < orders.length; i++) {
        var o = orders[i];
        if (!o || o.trackingNumber || o.fulfillmentStatus === 'FULFILLED') continue; // 発送済は対象外
        if (o.cancelledAt) continue;                       // ★ v3.18.17: キャンセル済は対象外
        var oid = String(o.orderId || '');
        if (!oid || seen[oid]) continue;                  // orderId 単位でユニーク
        var policy = String(o.shippingPolicy || '').trim();
        if (policy === '') {
          seen[oid] = true;
          total++;
        }
      }
      if (total === 0) {
        banner.classList.add('hidden');
        return;
      }
      var countEl = document.getElementById('policy-banner-count');
      if (countEl) countEl.textContent = total;
      banner.classList.remove('hidden');
    } catch (e) {
      try { console.warn('_updatePolicyBanner error:', e); } catch (_) {}
    }
  },

  /**
   * v3.2.1: Amazon仕入値が無いため一括印刷から除外される注文の件数バナー。
   *  サーバ getBulkPrintTargets と同じ判定をクライアントで再現(情報表示・サーバが正)。
   *  候補条件: 未発送 AND 未印刷 AND 未キャンセル AND CPaSS取込済。
   *  同梱(doukonGroupId)は「1点でも仕入値なし」ならグループ全体を除外として数える。
   */
  _updateNoCostPrintBanner() {
    try {
      var banner = document.getElementById('nocost-print-banner');
      if (!banner) return;
      var orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      var candidates = [];     // {oid, g, hasCost}
      var groupMissing = {};   // groupId -> 1点でも仕入値なし
      for (var i = 0; i < orders.length; i++) {
        var o = orders[i];
        if (!o) continue;
        var unshipped = !o.trackingNumber && o.fulfillmentStatus !== 'FULFILLED';
        var base = unshipped && !o.printedAt && !o.cancelledAt && !!o.cpass; // CPaSS取込済の代理
        if (!base) continue;
        var hasCost = (o.amazonCost != null && !isNaN(o.amazonCost) && Number(o.amazonCost) > 0);
        var g = String(o.doukonGroupId || '').trim();
        candidates.push({ oid: String(o.orderId || ''), g: g, hasCost: hasCost });
        if (g && !hasCost) groupMissing[g] = true;
      }
      var excluded = {};
      candidates.forEach(function (c) {
        var ex = c.g ? !!groupMissing[c.g] : !c.hasCost;
        if (ex && c.oid) excluded[c.oid] = true;
      });
      var n = Object.keys(excluded).length;
      if (n === 0) { banner.classList.add('hidden'); return; }
      var countEl = document.getElementById('nocost-print-banner-count');
      if (countEl) countEl.textContent = n;
      banner.classList.remove('hidden');
    } catch (e) {
      try { console.warn('_updateNoCostPrintBanner error:', e); } catch (_) {}
    }
  },

  /**
   * ★ 2026-11-18 メルカリ入荷照合: 「メルカリ発送待ち N 件」バナー。
   *  件数はサーバ getBulkPrintTargets の excludedNoTrackingOrderIds が正(updateBulkPrintBadge で保存)。
   *  切替(mercari_print_wait)が入で最終受信が 24 時間より古い(または無い)なら「取得が止まっている可能性」を添える。
   *  件数 0 かつ切替 切(古い GAS で項目が無いときも)は何も出さない。
   */
  _updateMercariWaitBanner() {
    try {
      const banner = document.getElementById('mercari-wait-banner');
      if (!banner) return;
      const info = MercariTrackUi.bannerInfo(this.state.bulkPrintInfo || null, this.state.orders, Date.now(),
        (s) => { const m = this.computeDeadlineMeta(s); return (m && m.daysLeft != null) ? m.daysLeft : null; });
      if (!info.show) { banner.classList.add('hidden'); return; }
      const mainEl = document.getElementById('mercari-wait-main');
      const subEl = document.getElementById('mercari-wait-sub');
      const staleEl = document.getElementById('mercari-wait-stale');
      if (mainEl) mainEl.textContent = info.main;
      if (subEl) { subEl.textContent = info.sub; subEl.classList.toggle('hidden', !info.sub); }
      if (staleEl) { staleEl.textContent = info.staleText; staleEl.classList.toggle('hidden', !info.stale); }
      banner.classList.toggle('urgent', !!info.urgent);
      banner.classList.remove('hidden');
    } catch (e) {
      try { console.warn('_updateMercariWaitBanner error:', e); } catch (_) {}
    }
  },

  // ============================================================
  // ★ v3.10.14 (2026-11-18): メルカリ未評価の再印刷・入荷照合
  // ============================================================

  /** ヘッダの「📮 メルカリ未評価を印刷 (N)」「📮 入荷照合」の出し分け (GAS が古い = mercariKey 無し → 両方出さない) */
  _updateMercariArrivalButtons() {
    try {
      const orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      const rp = document.getElementById('btn-merc-reprint');
      if (rp) {
        const n = MercariTrackUi.reprintTargets(orders).length;
        const lb = document.getElementById('btn-merc-reprint-label');
        if (lb) lb.textContent = '未評価を印刷 (' + n + ')';
        rp.classList.toggle('hidden', n === 0);
      }
      const ar = document.getElementById('btn-merc-arrival');
      if (ar) ar.classList.toggle('hidden', !MercariTrackUi.hasMercariRows(orders));
    } catch (e) {
      try { console.warn('_updateMercariArrivalButtons error:', e); } catch (_) {}
    }
  },

  /** 受取評価待ちのメルカリ仕入 (番号あり/追跡なし) を、既存の印刷の流れでまとめて刷り直す */
  async openMercariReprint() {
    const ids = MercariTrackUi.reprintTargets(this.state.orders);
    if (ids.length === 0) { showToast('メルカリ未評価の注文はありません'); return; }
    showToast('印刷データを取得中... (メルカリ未評価 ' + ids.length + '件)');
    try {
      const r = await API.getPrintData(ids);
      const orders = (r && r.orders) || [];
      if (orders.length === 0) { showToast('印刷データが見つかりません'); return; }
      this.state.printPreviewOrders = orders;
      this.renderPrintPreview(orders, { titlePrefix: '📮 メルカリ未評価の再印刷' });
      this.show('screen-print');
    } catch (e) {
      showToast('印刷データ取得失敗: ' + e.message);
    }
  },

  openMercariArrival() {
    const ov = document.getElementById('merc-arrival-overlay');
    if (!ov) return;
    this.state.mercArrival = { unmatched: null, unmatchedLoading: false, stream: null, timer: null, hits: [] };
    const input = document.getElementById('merc-arrival-input');
    const res = document.getElementById('merc-arrival-results');
    if (input) input.value = '';
    if (res) res.innerHTML = '<div class="merc-arr-hint">番号を入れると、その荷物の注文を探します（数字 4 桁以上）</div>';
    const scanBtn = document.getElementById('merc-arrival-scan');
    if (scanBtn) scanBtn.classList.toggle('hidden', !('BarcodeDetector' in window));
    ov.classList.remove('hidden');
    if (input) { try { input.focus(); } catch (_) {} }
  },

  closeMercariArrival() {
    this._mercArrivalStopCamera();
    const ov = document.getElementById('merc-arrival-overlay');
    if (ov) ov.classList.add('hidden');
  },

  _mercArrivalSearch() {
    const input = document.getElementById('merc-arrival-input');
    const res = document.getElementById('merc-arrival-results');
    if (!input || !res) return;
    const st = this.state.mercArrival || (this.state.mercArrival = { unmatched: null, hits: [] });
    const raw = input.value;
    const q = MercariTrackUi.scanDigits(raw);
    if (q.length < 4) {
      st.hits = [];
      res.innerHTML = '<div class="merc-arr-hint">番号を入れると、その荷物の注文を探します（数字 4 桁以上）</div>';
      return;
    }
    const hits = MercariTrackUi.findByTracking(this.state.orders, q);
    st.hits = hits;
    if (hits.length) { res.innerHTML = MercariTrackUi.arrivalResultsHtml(hits); return; }
    res.innerHTML = MercariTrackUi.arrivalNoHitHtml(st.unmatched ? MercariTrackUi.matchUnmatched(st.unmatched, q) : []);
    // 注文に結び付かない購入を GAS に 1 回だけ聞く (失敗は静かに無視)
    if (st.unmatched === null && !st.unmatchedLoading && typeof API.getMercariTrackStatus === 'function') {
      st.unmatchedLoading = true;
      API.getMercariTrackStatus().then(r => {
        st.unmatched = (r && Array.isArray(r.unmatched)) ? r.unmatched : [];
      }).catch(() => { st.unmatched = []; }).then(() => {
        st.unmatchedLoading = false;
        const cur = MercariTrackUi.scanDigits(input.value);
        if (cur === q && !(st.hits && st.hits.length)) {
          res.innerHTML = MercariTrackUi.arrivalNoHitHtml(MercariTrackUi.matchUnmatched(st.unmatched, q));
        }
      });
    }
  },

  _mercArrivalAction(act, idx) {
    const st = this.state.mercArrival || {};
    const h = (st.hits || [])[idx];
    if (!h) return;
    if (act === 'print') {
      this.closeMercariArrival();
      this.openIndividualPrint(h.orderId);
      return;
    }
    if (act === 'card') {
      this.closeMercariArrival();
      const esc = (s) => (window.CSS && CSS.escape) ? CSS.escape(s) : String(s).replace(/"/g, '\\"');
      let el = document.querySelector('.order-item[data-id="' + esc(h.orderId) + '"][data-line-item-id="' + esc(h.lineItemId) + '"]')
        || document.querySelector('.order-item[data-id="' + esc(h.orderId) + '"]');
      if (!el) { showToast('今の絞り込みでは ' + h.orderId + ' のカードが表示されていません（フィルタを確認）'); return; }
      try { el.scrollIntoView({ behavior: 'auto', block: 'center' }); } catch (_) { el.scrollIntoView(); } // すぐ動かす（smooth は画面が裏にあると動かないことがある）
      el.classList.add('merc-flash');
      setTimeout(() => { try { el.classList.remove('merc-flash'); } catch (_) {} }, 3000);
    }
  },

  /** 📷 バーコードを読む (BarcodeDetector がある端末だけ・codabar(NW-7)/code_128/itf) */
  async _mercArrivalStartCamera() {
    if (!('BarcodeDetector' in window)) return;
    const st = this.state.mercArrival || (this.state.mercArrival = {});
    if (st.stream) return;
    const wrap = document.getElementById('merc-arrival-camera');
    const video = document.getElementById('merc-arrival-video');
    if (!wrap || !video) return;
    let detector;
    try {
      const want = ['codabar', 'code_128', 'itf'];
      let formats = want;
      try {
        const sup = await BarcodeDetector.getSupportedFormats();
        if (Array.isArray(sup)) formats = want.filter(f => sup.indexOf(f) >= 0);
      } catch (_) {}
      if (!formats.length) { showToast('この端末ではバーコードを読めません（番号を入力してください）'); return; }
      detector = new BarcodeDetector({ formats: formats });
      st.stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' }, audio: false });
    } catch (e) {
      st.stream = null;
      showToast('カメラを開けません: ' + (e && e.message ? e.message : e));
      return;
    }
    video.srcObject = st.stream;
    wrap.classList.remove('hidden');
    try { await video.play(); } catch (_) {}
    const tick = async () => {
      if (!st.stream) return;
      try {
        const codes = await detector.detect(video);
        const hit = (codes || []).map(c => MercariTrackUi.scanDigits(c.rawValue)).find(d => d.length >= 4);
        if (hit) {
          const input = document.getElementById('merc-arrival-input');
          if (input) input.value = hit;
          this._mercArrivalStopCamera();
          this._mercArrivalSearch();
          return;
        }
      } catch (_) {}
      st.timer = setTimeout(tick, 250);
    };
    st.timer = setTimeout(tick, 300);
  },

  _mercArrivalStopCamera() {
    const st = this.state.mercArrival;
    if (st) {
      if (st.timer) { clearTimeout(st.timer); st.timer = null; }
      if (st.stream) {
        try { st.stream.getTracks().forEach(t => t.stop()); } catch (_) {}
        st.stream = null;
      }
    }
    const video = document.getElementById('merc-arrival-video');
    if (video) { try { video.pause(); } catch (_) {} video.srcObject = null; }
    const wrap = document.getElementById('merc-arrival-camera');
    if (wrap) wrap.classList.add('hidden');
  },

  // ★ Zonos: 期限切迫バナー更新
  _updateZonosExpireBanner() {
    if (!window.Zonos || !window.Zonos.buildZonosExpireBanner) return;
    try {
      const html = window.Zonos.buildZonosExpireBanner(this.state.orders);
      const container = document.getElementById('zonos-expire-banner-container');
      if (container) container.innerHTML = html || '';
    } catch (e) {
      try { console.warn('_updateZonosExpireBanner error:', e); } catch (_) {}
    }
  },

  // ★ Zonos: Declaration ID 解除
  async zonosClearDeclaration(orderId) {
    if (!orderId) return;
    if (!confirm('Declaration ID を解除しますか？\n同梱の場合は同じグループ全件が解除されます。')) {
      this.closeCardActionMenu();
      return;
    }
    try {
      const url = API.config.url + '?action=zonosClearDeclaration&orderId=' + encodeURIComponent(orderId);
      const res = await fetch(url, { method: 'GET' });
      const result = await res.json();
      if (result.success) {
        showToast('Declaration ID を解除しました' + (result.rowsCleared > 1 ? ' (' + result.rowsCleared + '件)' : ''));
        this.closeCardActionMenu();
        await this.loadAll();
      } else {
        showToast('解除失敗: ' + (result.error || '不明なエラー'));
      }
    } catch (e) {
      showToast('解除エラー: ' + e.message);
    }
  },

  // ============================================================
  // ★ v3.18.18: 並び替えトグル (CPaSS# / OrderID / 期日)
  // ============================================================

  /** タップで 無効→▲昇順→▼降順→無効 をサイクル。同時有効は1つだけ。 */
  _cycleSort(key) {
    if (this.state.sortKey !== key) {
      this.state.sortKey = key;
      this.state.sortDir = 'asc';
    } else if (this.state.sortDir === 'asc') {
      this.state.sortDir = 'desc';
    } else {
      this.state.sortKey = '';
      this.state.sortDir = 'asc';
    }
    try {
      localStorage.setItem('sort_pref_v1', JSON.stringify({ key: this.state.sortKey, dir: this.state.sortDir }));
    } catch (_) {}
    this._updateSortChips();
    this.renderOrders();
  },

  /** localStorage から前回の並び替え設定を復元 */
  _restoreSortPref() {
    try {
      const raw = localStorage.getItem('sort_pref_v1');
      if (raw) {
        const p = JSON.parse(raw);
        if (p && (p.key === 'cpass' || p.key === 'orderId' || p.key === 'deadline')) {
          this.state.sortKey = p.key;
          this.state.sortDir = (p.dir === 'desc') ? 'desc' : 'asc';
        }
      }
    } catch (_) {}
    this._updateSortChips();
  },

  /** チップの見た目を state に同期。幅が変わらないよう、先頭アイコンを ▲/▼ に置換して方向を示す */
  _updateSortChips() {
    const defs = {
      cpass:    { id: 'sort-cpass',    icon: '📦' },
      orderId:  { id: 'sort-orderid',  icon: '#' },
      deadline: { id: 'sort-deadline', icon: '⏰' }
    };
    for (const k in defs) {
      const el = document.getElementById(defs[k].id);
      if (!el) continue;
      const ic = el.querySelector('.sort-icon');
      if (this.state.sortKey === k) {
        el.classList.add('on');
        if (ic) ic.textContent = (this.state.sortDir === 'asc') ? '▲' : '▼';
      } else {
        el.classList.remove('on');
        if (ic) ic.textContent = defs[k].icon;
      }
    }
  },

  /**
   * 並び替えトグルが有効ならソート済み配列を返す。無効なら null (=従来の並び)。
   * キー無し注文 (CPaSS無し / 期限不明) は昇降に関わらず常に末尾。安定ソート。
   */
  _applySortToggle(orders) {
    const key = this.state.sortKey;
    if (!key) return null;
    const dir = (this.state.sortDir === 'desc') ? -1 : 1;
    const getVal = (o) => {
      if (!o) return null;
      if (key === 'cpass') {
        const raw = (o.cpass && o.cpass.package_no != null) ? String(o.cpass.package_no).trim() : '';
        if (raw === '') return null;
        const n = parseFloat(raw);
        return isNaN(n) ? null : n;
      }
      if (key === 'orderId') {
        const s = String(o.orderId || '');
        return s === '' ? null : s;
      }
      if (key === 'deadline') {
        if (!o.shipByDate) return null;
        const t = new Date(o.shipByDate).getTime();
        return isNaN(t) ? null : t;
      }
      return null;
    };
    return orders.slice().sort((a, b) => {
      const va = getVal(a), vb = getVal(b);
      if (va === null && vb === null) return 0;
      if (va === null) return 1;   // キー無しは常に末尾
      if (vb === null) return -1;
      if (va < vb) return -1 * dir;
      if (va > vb) return 1 * dir;
      return 0;
    });
  },

  shortenCarrier(carrier) {
    if (carrier.indexOf('ePacket') !== -1) return 'ePacketライト';
    if (carrier.indexOf('Ship via DHL') !== -1) return 'Ship via DHL';
    if (carrier.indexOf('Ship via FedEx') !== -1) return 'Ship via FedEx';
    if (carrier.indexOf('SpeedPAK Economy') !== -1) return 'SpeedPAK Eco';
    return carrier;
  },

  /**
   * v3.14: CPaSS パッケージ番号 / ASIN を注文カードに描画
   * 引数: order.cpass オブジェクト (Apps Script の getOrders が JOIN して返す)
   * cpass が null/undefined の場合は空文字を返す (既存カードは壊さない)
   */
  /**
   * ★ v3.8.14: SKU（正規化済み・大文字 M + 数字8桁以上）がメルカリ商品IDなら商品ページURLを返す。それ以外は ''
   */
  mercariUrlForSku(sku) {
    const s = String(sku || '').trim().toUpperCase();
    if (!/^M\d{8,}$/.test(s)) return '';
    return 'https://jp.mercari.com/item/' + s.toLowerCase();
  },

  renderCpassInfo(cpass, order) {
    // ★ v3.8.14: メルカリ仕入（eBay SKU = メルカリ商品ID m…。AT列は大文字化済み）は Amazon リンクが無いので
    //   「🛍 メルカリ: m…」リンクを出す（SellerPilot P26 mercariUrlForSku と同じ規則・URL は小文字ID）
    const mercariUrl = (order && order.asin) ? this.mercariUrlForSku(order.asin) : '';
    if (!cpass && !mercariUrl) return '';
    cpass = cpass || {};
    const parts = [];

    if (cpass.package_no) {
      const sibling = cpass.sibling_count > 0
        ? '<span class="sibling-badge">同梱 +' + cpass.sibling_count + '</span>'
        : '';
      parts.push(
        '<div class="cpass-package">' +
          '<span class="pkg-icon">📦</span>' +
          '<span>CPaSS #</span>' +
          '<span class="pkg-no">' + escapeHtml(cpass.package_no) + '</span>' +
          sibling +
        '</div>'
      );
    }

    if (cpass.asin && cpass.amazon_jp_url) {
      parts.push(
        '<div class="cpass-asin">' +
          '<span class="asin-icon">🛒</span>' +
          '<span>Amazon.co.jp:</span>' +
          '<a href="' + escapeHtml(cpass.amazon_jp_url) + '" target="_blank" rel="noopener">' +
            escapeHtml(cpass.asin) +
          '</a>' +
        '</div>'
      );
    } else if (mercariUrl) {
      parts.push(
        '<div class="cpass-asin">' +
          '<span class="asin-icon">🛍</span>' +
          '<span>メルカリ:</span>' +
          '<a href="' + escapeHtml(mercariUrl) + '" target="_blank" rel="noopener">' +
            escapeHtml(String(order.asin).toLowerCase()) +
          '</a>' +
          // ★ 2026-11-18 メルカリ入荷照合: 取引画面 (受取評価) へのリンク。GAS が mercariKey を返すときだけ
          ((order && order.mercariKey && MercariTrackUi.transactionUrl(order.mercariKey))
            ? '<a class="merc-tx-link" href="' + escapeHtml(MercariTrackUi.transactionUrl(order.mercariKey)) + '" target="_blank" rel="noopener">取引画面</a>'
            : '') +
        '</div>'
      );
    }

    if (parts.length === 0) return '';
    return '<div class="order-cpass-info">' + parts.join('') + '</div>';
  },

  /**
   * ★ Amazon仕入値(JPY/1個あたり)をカードに表示。
   *   getOrders が o.amazonCost を付与 (ASIN→ASIN_仕入シート)。
   *   未記録(null/0)のときは何も表示しない(カードを汚さない)。
   */
  renderAmazonCost(o) {
    const c = (o && o.amazonCost != null && !isNaN(o.amazonCost) && Number(o.amazonCost) > 0)
      ? Number(o.amazonCost) : null;
    if (!c) return '';
    return '<div class="order-amazon-cost">' +
      '<span class="cost-icon">💴</span>' +
      '<span>仕入 ¥' + c.toLocaleString('ja-JP') + '</span>' +
      '</div>';
  },

  /**
   * ★ P50 (2026-12-03): SellerPilot の見込み送料・見込み利益をカードの「仕入」の下に (SpQuoteUi.cardHtml)。
   *   値が無い・GAS が古いときは '' (今までと同じ表示)。
   */
  renderSpQuote(o) {
    try {
      return SpQuoteUi.cardHtml(o, this._spQuoteMembers(o, null));
    } catch (e) {
      try { console.warn('renderSpQuote failed:', e); } catch (_) {}
      return '';
    }
  },

  /**
   * ★ P50: この行を PWA が同梱グループとして扱っているときのグループの行 (自分も含む)。同梱でなければ null。
   *   - doukonGroupId あり: 印刷では printMembers (ピックアップシートの内訳と同じ行)、無ければ一覧の同じグループの行
   *   - doukonGroupId なし: 一覧に同じ注文番号の行が 2 つ以上 (複数明細) ならそれらの行 (印刷の P1LOCAL と同じ扱い)
   */
  _spQuoteMembers(o, printMembers) {
    if (!o) return null;
    const list = Array.isArray(this.state.orders) ? this.state.orders : [];
    if (o.doukonGroupId) {
      const gid = String(o.doukonGroupId);
      if (printMembers && Array.isArray(printMembers[gid]) && printMembers[gid].length) return printMembers[gid].slice();
      const m = list.filter(x => x && String(x.doukonGroupId || '') === gid);
      return m.length ? m : [o];
    }
    const same = list.filter(x => x && String(x.orderId || '') === String(o.orderId || ''));
    return same.length > 1 ? same : null;
  },

  /**
   * v3.15: CPaSS バナーを表示/更新
   * - Inbox に取込待ちあり → 青いバナー + [取込実行] ボタン
   * - CPaSS 未取込あり → 黄色いバナー (情報のみ)
   * - 両方なし → バナー全体非表示
   */
  /**
   * ★ v3.4.1: 同期エラーバナーの表示内容を組み立てる純関数(オフライン検証対象)。
   *  - accounts のうち ok:false のものを列挙
   *  - error 文字列から「eBay認証切れ(invalid_grant 等)」を判定し、再認可手順を案内
   * @param {object|null} syncStatus getOrders 応答の sync_status
   * @return {{show:boolean, main:string, sub:string}}
   */
  buildSyncErrorInfo(syncStatus) {
    const AUTH_FN = { good_market39: 'authorizeGoodMarket39', gifts_fromnippon: 'authorizeGiftsFromNippon' };
    const failed = [];
    if (syncStatus && syncStatus.accounts) {
      Object.keys(syncStatus.accounts).forEach(acc => {
        const a = syncStatus.accounts[acc];
        if (a && a.ok === false) failed.push({ account: acc, error: String(a.error || '') });
      });
    }
    if (!failed.length) return { show: false, main: '', sub: '' };
    const isAuthErr = e => /invalid_grant|refresh_token|Token refresh failed|Run authorize/i.test(e);
    const authFailed = failed.filter(f => isAuthErr(f.error));
    const main = failed.map(f => f.account).join(' / ') + ' の注文同期が失敗しています';
    let sub;
    if (authFailed.length > 0) {
      const fns = authFailed.map(f => AUTH_FN[f.account] || ('authorize(' + f.account + ')')).join(' と ');
      sub = 'eBay認証が切れています(パスワード変更等)。Apps Scriptで ' + fns + ' を実行して再認可してください';
    } else {
      sub = (failed[0].error || '').substring(0, 120) || '原因不明。Apps Scriptの実行ログを確認してください';
    }
    if (syncStatus.at) {
      const d = new Date(syncStatus.at);
      if (!isNaN(d.getTime())) {
        sub += ' (最終同期試行: ' + (d.getMonth() + 1) + '/' + d.getDate()
             + ' ' + ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2) + ')';
      }
    }
    return { show: true, main: main, sub: sub };
  },

  /** ★ v3.4.1: 同期エラーバナーのDOM反映(表示は buildSyncErrorInfo に委譲) */
  updateSyncErrorBanner() {
    const banner = document.getElementById('sync-error-banner');
    if (!banner) return;
    const info = this.buildSyncErrorInfo(this.state.syncStatus);
    if (!info.show) { banner.classList.add('hidden'); return; }
    const mainEl = document.getElementById('sync-error-main');
    const subEl = document.getElementById('sync-error-sub');
    if (mainEl) mainEl.textContent = info.main;
    if (subEl) subEl.textContent = info.sub;
    banner.classList.remove('hidden');
  },

  updateCpassBanner() {
    const banner = document.getElementById('cpass-banner');
    const inboxAlert = document.getElementById('cpass-inbox-alert');
    const unimportedAlert = document.getElementById('cpass-unimported-alert');
    const inboxCountEl = document.getElementById('cpass-inbox-count');
    const unimportedCountEl = document.getElementById('cpass-unimported-count');
    if (!banner || !inboxAlert || !unimportedAlert) return;

    const status = this.state.cpassStatus;
    const inboxCount = status && status.inbox_pending_count ? status.inbox_pending_count : 0;
    // ★ v3.18.16: 未取込件数はバックエンドの status.unimported_count ではなく、
    //    取得済 orders から orderId 単位でユニーク集計(キャンセル済はバックエンドで cpass_unimported 解除済 → 自動除外)。
    var unimportedCount = 0;
    try {
      var orders = Array.isArray(this.state.orders) ? this.state.orders : [];
      var seenU = {};
      for (var i = 0; i < orders.length; i++) {
        var o = orders[i];
        if (!o || !o.cpass_unimported || o.cancelledAt) continue;
        var uid = String(o.orderId || '');
        if (!uid || seenU[uid]) continue;
        seenU[uid] = true;
        unimportedCount++;
      }
    } catch (e) { unimportedCount = 0; }

    if (inboxCount > 0) {
      if (inboxCountEl) inboxCountEl.textContent = inboxCount;
      inboxAlert.classList.remove('hidden');
    } else {
      inboxAlert.classList.add('hidden');
    }

    if (unimportedCount > 0) {
      if (unimportedCountEl) unimportedCountEl.textContent = unimportedCount;
      unimportedAlert.classList.remove('hidden');
    } else {
      unimportedAlert.classList.add('hidden');
    }

    if (inboxCount > 0 || unimportedCount > 0) {
      banner.classList.remove('hidden');
    } else {
      banner.classList.add('hidden');
    }
  },

  // ============================================================
  // v3.16: 印刷機能
  // ============================================================

  /**
   * ヘッダーの印刷ボタンのバッジを更新 (バルク印刷対象数)
   */
  async updateBulkPrintBadge() {
    const badge = document.getElementById('bulk-print-badge');
    if (!badge) return;
    try {
      const r = await API.getPrintTargets();
      const count = (r && typeof r.count === 'number') ? r.count : 0;
      this.state.bulkPrintCount = count;
      this.state.bulkPrintTargets = r.orderIds || [];
      // ★ 2026-11-18: メルカリ発送待ちバナー用に応答を保存 (古い GAS では新しい項目が無い → バナーは出ない)
      this.state.bulkPrintInfo = r || null;
      this._updateMercariWaitBanner();
      if (count > 0) {
        badge.textContent = count;
        badge.classList.remove('hidden');
      } else {
        badge.classList.add('hidden');
      }
    } catch (e) {
      console.error('updateBulkPrintBadge error:', e);
    }
  },

  /**
   * 一括印刷を開始: 対象注文の印刷データを取得して印刷プレビュー画面へ
   */
  async openBulkPrint() {
    if (this.state.bulkPrintCount === 0) {
      showToast('印刷対象がありません (未発送+CPaSS取込済+仕入値あり+未印刷の注文がない)');
      return;
    }
    showToast('印刷データを取得中... (' + this.state.bulkPrintCount + '件)');
    try {
      const r = await API.getPrintData([]); // 空配列 = サーバ側で getBulkPrintTargets
      const orders = (r && r.orders) || [];
      if (orders.length === 0) {
        showToast('印刷対象がありません');
        return;
      }
      this.state.printPreviewOrders = orders;
      this.renderPrintPreview(orders);
      this.show('screen-print');
    } catch (e) {
      showToast('印刷データ取得失敗: ' + e.message);
    }
  },

  /**
   * 個別印刷: 指定注文1件のみ
   */
  async openIndividualPrint(orderId) {
    this.closeCardActionMenu();
    if (!orderId) return;
    showToast('印刷データを取得中... (' + orderId + ')');
    try {
      const r = await API.getPrintData([orderId]);
      const orders = (r && r.orders) || [];
      if (orders.length === 0) {
        showToast('注文データが見つかりません');
        return;
      }
      this.state.printPreviewOrders = orders;
      this.renderPrintPreview(orders);
      this.show('screen-print');
    } catch (e) {
      showToast('印刷データ取得失敗: ' + e.message);
    }
  },

  /**
   * v3.17: 印刷プレビューを描画 (A4 1枚に 2商品・上下分割)
   * 奇数末尾の最終ペアは上カードのみ・下半分は空白
   */
  renderPrintPreview(orders, opts) {
    const area = document.getElementById('print-preview-area');
    const countLabel = document.getElementById('print-count-label');
    const titleEl = document.getElementById('print-title');
    if (!area) return;

    // v3.18.11: ★同梱表示が印刷で効かない問題の修正★
    //  getPrintData(Apps Script) は doukonGroupId/doukonRole しか返さず、
    //  doukonGroupLabel/Size/LeadId が欠落していたため _buildPrintDoukonElements が常に empty を返し、
    //  サブにも計測欄(defaultMeasure)が描画されていた。
    //  一覧用 this.state.orders は annotateDoukonLabels_ 済みなので、グループID単位で補完する。
    orders = this._enrichPrintDoukonLabels(orders);

    // v3.18: 同梱グループは「代表→サブ」の順で連続配置。同梱なしの単独商品は元の順序維持。
    orders = this._reorderForDoukon(orders);

    const total = orders.length;
    const pageCount = Math.ceil(total / 2);
    if (countLabel) countLabel.textContent = total + ' 件 / ' + pageCount + ' 枚 (1ページ2商品)';
    // ★ v3.10.14: opts.titlePrefix があれば題だけ差し替える (メルカリ未評価の再印刷)。無ければ従来どおり
    const titlePrefix = (opts && opts.titlePrefix) ? opts.titlePrefix : '📦 ピックアップシート印刷';
    if (titleEl) titleEl.textContent = titlePrefix + ' (' + total + '件 / ' + pageCount + '枚)';

    const dateStr = this._formatPrintDate(new Date());

    // 2件ずつペアにグループ化
    const pairs = [];
    for (let i = 0; i < total; i += 2) {
      pairs.push([orders[i], orders[i + 1] || null]);
    }

    // v3.18.6: ★iOS Safari 印刷崩れ修正★
    //  .print-pair ラッパーを廃止し、.print-page をフラットな兄弟として並べる。
    //  iOS Safari はラッパー div 内にネストされた要素の page-break-before を無視するため、
    //  カードを印刷コンテナ直下に置くことで .top の強制改ページを確実に効かせる。
    //  位置クラス: 奇数=.top (A4上半分・新ページ強制), 偶数=.bottom (同ページ下半分)
    const html = pairs.map((pair, pairIdx) => {
      const topIdx = pairIdx * 2 + 1;
      const botIdx = pairIdx * 2 + 2;
      const topCard = this._renderPrintPage(pair[0], topIdx, total, dateStr, 'top');
      const botCard = pair[1]
        ? this._renderPrintPage(pair[1], botIdx, total, dateStr, 'bottom')
        : '<div class="print-page empty bottom"></div>';
      return topCard + botCard;  // ラッパーなしで連結
    }).join('');
    area.innerHTML = html;
  },

  _formatPrintDate(d) {
    const pad = n => (n < 10 ? '0' + n : '' + n);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  },

  /**
   * v3.18.11: 印刷データに同梱ラベル情報(label/size/leadId)を補完する
   *  - getPrintData は doukonGroupId/doukonRole のみ返す。
   *  - 一覧用 this.state.orders は annotateDoukonLabels_ 済みで label/size/leadId を持つ。
   *  - グループIDは全メンバーで共通なので、groupId → {label,size,leadId} のマップで補える。
   *  - buyerUsername も一覧側にあれば補完(パターン2の内訳 buyer 行用)。
   */
  _enrichPrintDoukonLabels(orders) {
    try {
      if (!Array.isArray(orders) || orders.length === 0) return orders;

      // 1) 一覧(this.state.orders)から groupId -> 正準ラベルのマップ(あれば優先)
      const stateMap = {};
      if (Array.isArray(this.state.orders)) {
        this.state.orders.forEach(s => {
          if (s && s.doukonGroupId && s.doukonGroupLabel && !stateMap[String(s.doukonGroupId)]) {
            stateMap[String(s.doukonGroupId)] = {
              label: String(s.doukonGroupLabel),
              leadId: s.doukonGroupLeadId ? String(s.doukonGroupLeadId) : '',
              buyer: s.buyerUsername ? String(s.buyerUsername) : ''
            };
          }
        });
      }

      // 2) ★フォールバック★ groupId 未タグでも「同一OrderID複数明細(パターン1)」を自動検出
      //    getPrintData が AC列を返さない/シート未タグでも、同じ OrderID が複数行あれば
      //    同梱グループ扱い(代表=先頭明細, 以降=サブ)。ユーザー例 21-14641-67588(2 ASIN) を確実に拾う。
      const idCount = {};
      orders.forEach(o => {
        if (o && !o.doukonGroupId && o.orderId) {
          const k = String(o.orderId);
          idCount[k] = (idCount[k] || 0) + 1;
        }
      });
      const firstSeen = {};
      orders.forEach(o => {
        if (!o || o.doukonGroupId || !o.orderId) return;
        const k = String(o.orderId);
        if (idCount[k] >= 2) {
          o.doukonGroupId = 'P1LOCAL-' + k;
          if (!firstSeen[k]) { o.doukonRole = o.doukonRole || 'lead'; firstSeen[k] = true; }
          else { o.doukonRole = o.doukonRole || 'sub'; }
        }
      });

      // 3) 印刷データ自身を groupId 単位に集計(出現順を保持)
      const groupOrder = [];
      const members = {};
      orders.forEach(o => {
        const gid = (o && o.doukonGroupId) ? String(o.doukonGroupId) : '';
        if (!gid) return;
        if (!members[gid]) { members[gid] = []; groupOrder.push(gid); }
        members[gid].push(o);
      });

      // 代表(lead)の特定 + role 未設定グループの補完(先頭=lead, 以降=sub)
      const leadOf = {};
      groupOrder.forEach(gid => {
        const arr = members[gid];
        const hasLead = arr.some(x => String(x.doukonRole || '') === 'lead');
        if (!hasLead) {
          arr.forEach((x, i) => { if (!x.doukonRole) x.doukonRole = (i === 0 ? 'lead' : 'sub'); });
        } else {
          arr.forEach(x => { if (!x.doukonRole) x.doukonRole = 'sub'; });
        }
        const lead = arr.find(x => String(x.doukonRole || '') === 'lead') || arr[0];
        leadOf[gid] = lead ? String(lead.orderId || '') : '';
      });

      // 4) ラベル(A,B,C…)を出現順で割当(state にあればそれを優先し一覧と一致させる)
      const LB = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
      let li = 0;
      const labelOf = {};
      groupOrder.forEach(gid => {
        if (stateMap[gid] && stateMap[gid].label) labelOf[gid] = stateMap[gid].label;
        else { labelOf[gid] = LB.charAt(li % LB.length); li += 1; }
      });

      // 5) 各注文へ反映(単独商品は groupId 無しなので一切変更しない)
      orders.forEach(o => {
        const gid = (o && o.doukonGroupId) ? String(o.doukonGroupId) : '';
        if (!gid) return;
        o.doukonGroupLabel  = labelOf[gid] || 'A';
        o.doukonGroupSize   = (members[gid] || []).length;
        o.doukonGroupLeadId = (stateMap[gid] && stateMap[gid].leadId) || leadOf[gid] || '';
        if (!o.buyerUsername && stateMap[gid] && stateMap[gid].buyer) o.buyerUsername = stateMap[gid].buyer;
      });

      // 6) 内訳ブロック用にメンバーマップを保持(state.orders 非依存化)
      this.state.printGroupMembers = members;
      return orders;
    } catch (e) {
      try { console.warn('_enrichPrintDoukonLabels failed:', e); } catch (_) {}
      return orders;
    }
  },

  /**
   * v3.18: 印刷用に注文配列を並べ替える
   *  - 同梱グループは「代表→サブ」順で連続配置
   *  - 同梱グループ間の順序は元の出現順を維持
   *  - 同梱なしの注文は元の位置に挿入順を保つ
   */
  _reorderForDoukon(orders) {
    try {
      if (!Array.isArray(orders) || orders.length === 0) return orders;
      const result = [];
      const visited = new Set();
      // key: 同梱グループID(or null for non-doukon)
      orders.forEach((o, idx) => {
        const key = idx + '|' + (o.orderId || '') + '|' + (o.lineItemId || '');
        if (visited.has(key)) return;
        if (o && o.doukonGroupId) {
          // 同じグループの全メンバーをまとめて取り出す
          const groupMembers = orders
            .map((x, i) => ({ o: x, i: i }))
            .filter(x => x.o && x.o.doukonGroupId === o.doukonGroupId);
          groupMembers.sort((a, b) => {
            const ra = a.o.doukonRole === 'lead' ? 0 : 1;
            const rb = b.o.doukonRole === 'lead' ? 0 : 1;
            if (ra !== rb) return ra - rb;
            return a.i - b.i; // 同役割内は元の順序維持
          });
          groupMembers.forEach(m => {
            const k = m.i + '|' + (m.o.orderId || '') + '|' + (m.o.lineItemId || '');
            if (!visited.has(k)) {
              result.push(m.o);
              visited.add(k);
            }
          });
        } else {
          result.push(o);
          visited.add(key);
        }
      });
      return result;
    } catch (e) {
      try { console.warn('_reorderForDoukon failed:', e); } catch (_) {}
      return orders;
    }
  },

  /**
   * v3.18: 印刷シート用の同梱要素を組み立て
   *  - bannerHtml: 上部の同梱バナー
   *  - warningHtml: パターン2サブ用の赤警告バー
   *  - frameClass: ORDER ID 枠の追加クラス (' doukon-sub' か '')
   *  - idLabel: 'ORDER ID' (代表) or 'PICKUP REF (撮影不可)' (サブ)
   *  - breakdownHtml: 内訳ブロック
   *  - measureHtml: サブの場合は計測欄置換注記 (代表/単独は空文字 → 既定の計測欄が描画される)
   */
  _buildPrintDoukonElements(o) {
    const empty = { bannerHtml: '', warningHtml: '', frameClass: '', idLabel: 'ORDER ID', breakdownHtml: '', measureHtml: '' };
    try {
      if (!o || !o.doukonGroupId || !o.doukonGroupLabel) return empty;
      const label = String(o.doukonGroupLabel);
      const role = String(o.doukonRole || '');
      const isLead = role === 'lead';
      const isSub = role === 'sub';
      const groupSize = parseInt(o.doukonGroupSize, 10) || 0;
      const colors = this._doukonColors[label] || this._doukonColors.A;
      const isPattern2 = String(o.doukonGroupId).indexOf('P2-') === 0;
      const leadOrderId = String(o.doukonGroupLeadId || '');

      // バナー
      const bannerText = isLead
        ? '📦 同梱グループ' + label + ' ・代表 ・' + groupSize + '点まとめて計測'
        : '📦 同梱グループ' + label + ' ・サブ ・計測不要 (代表へ)';
      const bannerStyle = isLead
        ? 'background:' + colors.bg + ';color:' + colors.fg + ';border:0.5px solid ' + colors.border + ';'
        : 'background:#ECECEC;color:#5A5A5A;border:0.5px solid #B4B2A9;';
      const bannerHtml = '<div class="pp-doukon-banner-wrap"><span class="pp-doukon-banner" style="' + bannerStyle + '">' + escapeHtml(bannerText) + '</span></div>';

      // パターン2 サブの赤警告バー
      const warningHtml = (isSub && isPattern2)
        ? '<div class="pp-doukon-warning">⚠️ このOrderIDはスキャン対象外です（代表シートをご使用ください） ・代表 <strong>' + escapeHtml(leadOrderId) + '</strong></div>'
        : '';

      // ORDER ID 枠の装飾切替
      const frameClass = isSub ? ' doukon-sub' : '';
      const idLabel = isSub ? '🚫 PICKUP REF (撮影不可)' : '📷 ORDER ID';

      // 内訳ブロック
      // v3.18.11: メンバーは印刷側マップ(_enrichPrintDoukonLabels が構築)を優先。
      //   state.orders がフィルタで欠けていても内訳が出るようにする。
      let breakdownHtml = '';
      let members = (this.state.printGroupMembers && this.state.printGroupMembers[String(o.doukonGroupId)])
        ? this.state.printGroupMembers[String(o.doukonGroupId)].slice()
        : [];
      if (members.length === 0 && Array.isArray(this.state.orders)) {
        members = this.state.orders.filter(x => x && String(x.doukonGroupId) === String(o.doukonGroupId));
      }
      {
        members.sort((a, b) => {
          const ra = a.doukonRole === 'lead' ? 0 : 1;
          const rb = b.doukonRole === 'lead' ? 0 : 1;
          if (ra !== rb) return ra - rb;
          return String(a.orderId).localeCompare(String(b.orderId));
        });
        if (members.length > 0) {
          const rows = members.map((m, i) => {
            const isSelf = (m.orderId === o.orderId) && (String(m.lineItemId || '') === String(o.lineItemId || ''));
            const isMemberLead = m.doukonRole === 'lead';
            const tail = String(m.orderId || '').slice(-4);
            const shortTitle = String(m.itemTitle || '').substring(0, 38);
            let tag = '';
            if (isSelf) tag = '<span class="pp-dk-tag-self">本シート</span>';
            else if (isMemberLead) tag = '<span class="pp-dk-tag-lead">代表</span>';
            return (i + 1) + '. ' + escapeHtml(shortTitle) + ' <span class="pp-dk-tail">末尾 ' + escapeHtml(tail) + '</span>' + tag + '<br>';
          }).join('');
          const headLabel = isPattern2
            ? '\u{1F4E6} 同梱' + label + ' 内訳 (' + members.length + '点・別OrderID/同一買主)'
            : '\u{1F4E6} 同梱' + label + ' 内訳 (' + members.length + '点・同一OrderID)';
          const buyerLine = (isPattern2 && o.buyerUsername)
            ? '<div class="pp-dk-buyer">\u{1F464} buyer: ' + escapeHtml(o.buyerUsername) + '</div>'
            : '';
          const style = 'background:' + colors.bg + ';border:0.5px solid ' + colors.border + ';color:' + colors.fg + ';';
          breakdownHtml = '<div class="pp-doukon-breakdown" style="' + style + '">'
            + '<div class="pp-dk-head">' + escapeHtml(headLabel) + '</div>'
            + buyerLine
            + rows
            + '</div>';
        }
      }

      const measureHtml = isSub
        ? '<div class="pp-measure doukon-sub-note"><div class="pp-measure-label">⚖ 計測欄なし</div>※ 重量・寸法は代表シート <strong>' + escapeHtml(leadOrderId) + '</strong> に一括入力</div>'
        : '';

      return { bannerHtml: bannerHtml, warningHtml: warningHtml, frameClass: frameClass, idLabel: idLabel, breakdownHtml: breakdownHtml, measureHtml: measureHtml };
    } catch (e) {
      try { console.warn('_buildPrintDoukonElements failed:', e); } catch (_) {}
      return empty;
    }
  },

  // ★ P50 (2026-12-03): ピックアップシートの「仕入」のすぐ下の 1 行 (SpQuoteUi.printHtml・同梱は代表シートだけ)。値が無ければ ''
  _spQuotePrintHtml(o) {
    try {
      return SpQuoteUi.printHtml(o, this._spQuoteMembers(o, this.state.printGroupMembers || null));
    } catch (e) {
      try { console.warn('_spQuotePrintHtml failed:', e); } catch (_) {}
      return '';
    }
  },

  _renderPrintPage(o, orderIdx, total, dateStr, positionClass) {
    const orderId = escapeHtml(o.orderId || '');
    const account = escapeHtml(o.account || '');
    const country = escapeHtml(o.country || '');
    const ebayTitle = escapeHtml(o.itemTitle || '');
    const amazonTitle = escapeHtml(o.amazonTitle || '');
    const asin = escapeHtml(o.asin || '');
    const cpassPackage = escapeHtml(o.cpassPackage || '');
    const carrier = escapeHtml(o.selectedCarrier || o.shippingPolicy || '未確定');
    const hsCode = escapeHtml(o.hsCode || '');
    const tariffRate = o.tariffRate ? (parseFloat(o.tariffRate).toFixed(1) + '%') : '0%';
    const buyer = escapeHtml(o.buyerName || '');
    const imageHtml = (o.imageUrl && String(o.imageUrl).indexOf('http') === 0)
      ? '<img src="' + escapeAttr(o.imageUrl) + '" alt="" onerror="this.outerHTML=&#39;\u{1F4E6}&#39;">'
      : '\u{1F4E6}';

    const dm = this.computeDeadlineMeta(o.shipByDate);
    let deadlineLabel;
    // v3.18.8: 超過は daysLeft<0 でのみ「(超過)」表記。red は当日/残り1-2日も含むため区別する
    if (dm.level === 'gray')                          deadlineLabel = '発送期日 不明';
    else if (dm.daysLeft != null && dm.daysLeft < 0)  deadlineLabel = '⛔ 発送期日 ' + dm.label + ' (超過)';
    else if (dm.level === 'red')                      deadlineLabel = '⛔ 発送期日 ' + dm.label;
    else if (dm.level === 'orange')                   deadlineLabel = '⚠ 発送期日 ' + dm.label;
    else                                              deadlineLabel = '発送期日 ' + dm.label;
    const deadlineHtml = '<div class="pp-deadline urgent-' + dm.level + '">' + escapeHtml(deadlineLabel) + '</div>';

    const addrLine1 = escapeHtml(o.addrLine1 || '');
    const addrLine2 = escapeHtml(o.addrLine2 || '');
    const city = escapeHtml(o.city || '');
    const stateRegion = escapeHtml(o.stateRegion || '');
    const postalCode = escapeHtml(o.postalCode || '');
    const countryFull = escapeHtml(o.countryFull || o.country || '');
    const cityStateZip = [city, stateRegion, postalCode].filter(Boolean).join(' ');
    const buyerAddrHtml = [
      buyer ? '<div>' + buyer + '</div>' : '',
      addrLine1 ? '<div>' + addrLine1 + '</div>' : '',
      addrLine2 ? '<div>' + addrLine2 + '</div>' : '',
      cityStateZip ? '<div>' + cityStateZip + '</div>' : '',
      countryFull ? '<div>' + countryFull + '</div>' : ''
    ].filter(Boolean).join('');

    const cpassBlock = cpassPackage
      ? '<div class="pp-cpass"><div class="pp-cpass-label">CPASS PACKAGE</div><div class="pp-cpass-value">#' + cpassPackage + '</div></div>'
      : '<div class="pp-cpass warning"><div class="pp-cpass-label">CPASS</div><div class="pp-cpass-value">⚠ 未取込</div></div>';

    // ★ Amazon仕入値(JPY/1個あたり)。未記録は控えめに表示。
    const amazonCostNum = (o.amazonCost != null && !isNaN(o.amazonCost) && Number(o.amazonCost) > 0) ? Number(o.amazonCost) : null;
    const costHtml = amazonCostNum
      ? '<div class="pp-amazon-cost">\u{1F4B4} 仕入 ¥' + amazonCostNum.toLocaleString('ja-JP') + '</div>'
      : '<div class="pp-amazon-cost none">\u{1F4B4} 仕入 未記録</div>';

    // ★ v3.8.14: 仕入元はAmazonに限らない（メルカリ m… / その他仕入）。ラベルは「仕入元商品名」、ID表記はキー種別で切替
    const isMercariKey = /^M\d{8,}$/.test(String(o.asin || '').toUpperCase());
    const keyLabel = isMercariKey ? 'メルカリ: ' + escapeHtml(String(o.asin).toLowerCase()) : 'ASIN: ' + asin;
    const amazonBlock = (amazonTitle
      ? '<div class="pp-amazon-text">' + amazonTitle + '</div><div class="pp-amazon-asin">\u{1F6D2} ' + (isMercariKey ? escapeHtml(String(o.asin).toLowerCase()) : asin) + '</div>'
      : '<div class="pp-amazon-text" style="color:#666;">(' + (asin ? keyLabel + ' / 未取得' : '未取込') + ')</div>')
      + costHtml
      + this._spQuotePrintHtml(o);

    const posCls = positionClass ? (' ' + positionClass) : '';

    // ★ Phase 3a: AU 宛て A$1,000 以下は ABN 記載の注意 (印刷データに価格が無いので state.orders から合計を引く)
    const stateOrders = (this.state && Array.isArray(this.state.orders)) ? this.state.orders : [];
    const auAbnPrintHtml = OrderCurrency.needsAuAbn(stateOrders.find(x => x && x.orderId === o.orderId) || o, stateOrders, { ignoreShipped: true })
      ? '<div class="pp-au-abn">AU: 包装に ' + escapeHtml(OrderCurrency.ABN_TEXT) + ' を記載</div>'
      : '';

    const dp = this._buildPrintDoukonElements(o);
    const defaultMeasure =
      '<div class="pp-measure">' +
        '<div class="pp-measure-label">⚖ 計測 (記入欄)</div>' +
        '重量: <span class="pp-write-box"></span> g 　' +
        '寸法: <span class="pp-write-box tiny"></span>×<span class="pp-write-box tiny"></span>×<span class="pp-write-box tiny"></span> cm' +
      '</div>';
    const metaInfoHtml = '<div class="pp-meta-info">\u{1F4E6} ' + carrier + ' / HS ' + (hsCode || '-') + ' / 関税 ' + tariffRate + '</div>';

    // ★ 2026-11-18 メルカリ入荷照合: メルカリの行(o.mercariKey)だけ、CPASS の右に送り状番号・右端に取引画面の QR (25mm)。
    //   148.5mm(A4 の半分)に収めるため、QR は CPASS・計測欄・発送方法の行の横に並べる(縦に積まない)。
    //   mercariKey が無い行(Amazon・古い GAS)は従来と同じ並び。
    let midHtml = cpassBlock + (dp.measureHtml || defaultMeasure) + metaInfoHtml;
    if (o.mercariKey) {
      const qrHtml = MercariTrackUi.printQrHtml(o, (typeof QR !== 'undefined') ? QR : null);
      midHtml =
        '<div class="pp-merc-wrap">' +
          '<div class="pp-merc-main">' +
            '<div class="pp-merc-top">' + cpassBlock + MercariTrackUi.printNoHtml(o) + '</div>' +
            (dp.measureHtml || defaultMeasure) +
            metaInfoHtml +
          '</div>' +
          qrHtml +
        '</div>';
    }

    return '' +
      '<div class="print-page' + posCls + '">' +
        '<div class="pp-header">' +
          '<div class="pp-title">\u{1F4E6} ピックアップシート ' + orderIdx + '/' + total + '</div>' +
          deadlineHtml +
          '<div class="pp-meta">' + dateStr + '</div>' +
        '</div>' +
        dp.bannerHtml +
        dp.warningHtml +
        '<div class="pp-orderid-frame' + dp.frameClass + '">' +
          '<div class="pp-orderid-label">' + dp.idLabel + '</div>' +
          '<div class="pp-orderid-id">' + orderId + '</div>' +
        '</div>' +
        dp.breakdownHtml +
        '<div class="pp-card-area">' +
          '<div class="pp-info">' +
            '<div class="pp-img-wrap">' +
              '<div class="pp-img">' + imageHtml + '</div>' +
              '<div class="pp-ac-bottom" title="' + account + ' / ' + country + '">' + account + ' / ' + country + '</div>' +
            '</div>' +
            '<div class="pp-text-area">' +
              '<div class="pp-ebay"><div class="pp-ebay-label">eBay商品名</div><div class="pp-ebay-text">' + ebayTitle + '</div></div>' +
              '<div class="pp-amazon"><div class="pp-amazon-label">仕入元商品名 ⭐</div>' + amazonBlock + '</div>' +
            '</div>' +
          '</div>' +
          midHtml +
          auAbnPrintHtml +
          '<div class="pp-buyer">' +
            '<div class="pp-buyer-label">SHIP TO</div>' +
            '<div class="pp-buyer-addr">' + (buyerAddrHtml || (buyer + '<br>' + country)) + '</div>' +
          '</div>' +
        '</div>' +
      '</div>';
  },

  // ===== v3.18 復元: 印刷/同期/CPaSS/カードメニュー系メソッド =====
  async sync() {
    showToast('eBayから注文を取得中...');
    try {
      await API.syncOrders();
      await this.loadAll();
      showToast('同期完了');
    } catch (err) {
      showToast('同期失敗: ' + err.message);
    }
  },

  // ★v3.10.9: ePacket(日本郵便)の料金帯の境目注意。窓口の計量で帯の上限を数 g 超えると料金が変わるため、
  //   上限まで残り BOUNDARY_WARN_G g 以内なら「ラベル等を付けた後に量り直す」を促す。表示のみ(計算は変えない)
  BOUNDARY_WARN_G: 10,
  _epacketBoundaryNote(weightG, countryCode) {
    const g = Math.round(Number(weightG) || 0);
    if (!(g > 0)) return null;
    const w100 = Math.ceil(g / 100) * 100;
    const left = w100 - g;
    if (left > this.BOUNDARY_WARN_G) return null;
    let nextCost = null;
    try {
      const m = this.state.masterData || {};
      const c = (m.countries || []).find(x => x.code === countryCode);
      const row = c && c.epacketZone && m.rates && Array.isArray(m.rates.epacket)
        ? m.rates.epacket.find(r => Number(r[0]) === w100 + 100) : null;
      const v = row ? Number(row[c.epacketZone]) : NaN;
      if (v > 0) nextCost = v;
    } catch (e) { /* 料金が引けなくても注意文は出す */ }
    return '⚠ 境目注意: ' + w100 + 'gまで残り' + left + 'g。ラベル・書類を付けた後に量り直してください' +
      '（' + (w100 + 1) + 'g以上は' + (w100 + 100) + 'gまで' + (nextCost ? '・¥' + nextCost.toLocaleString() : '') + '）';
  },

  // ★v3.10.8(T1-3 残件⑩): シート送料欄(N列)へ書く金額。
  //   EU 日本郵便+Zonos DDP(zonosEu)は totalCost に Zonos 見込みを含むが、Zonos 関税・手数料は AU/AV 列に入り
  //   KPI が別費用にするため、送料欄は郵送料のみ(basicCost + surcharge)にする(US Zonos と同じ流れ)。
  //   それ以外の候補は従来どおり totalCost。候補一覧の表示・並び順・alternatives には使わない。
  _sheetShippingCost(c) {
    if (c && c.zonosEu) return (Number(c.basicCost) || 0) + (Number(c.surcharge) || 0);
    return c.totalCost;
  },

  confirmShipment() {
    const c = this.state.currentResult.candidates[this.state.selectedCarrierIndex];
    if (!c) return;
    const orderId = document.getElementById('input-order-id').value.trim();
    if (!orderId) return showToast('注文IDを入力してください');
    const i = this.state.currentInput;
    // ★v3.10.9: 1g 単位で保存(kg 小数 3 桁)。以前は 10g 単位(小数 2 桁)に丸めていたため、
    //   0.40kg が 395〜404g のどれか分からず、差出票の量目が確定時の料金帯とずれることがあった
    const weightKg = Math.round(i.weightG) / 1000;
    const data = {
      orderId,
      weightKg: weightKg,
      lengthCm: i.lengthCm,
      widthCm: i.widthCm,
      heightCm: i.heightCm,
      carrier: c.sheetCarrier || c.carrier, // ★段階C: Zonos DDP 候補もシートには 'ePacketライト' で書く
      cost: this._sheetShippingCost(c), // ★v3.10.8: EU Zonos は郵送料のみ(Zonos 分は AU/AV)
      alternatives: this.state.currentResult.candidates.slice(1).map(x => x.carrier + ' ¥' + x.totalCost).join(' / ')
    };
    TodayGroup.remove(orderId);
    const localOrder = this.state.orders.find(o => o.orderId === orderId);
    if (localOrder) {
      localOrder.selectedCarrier = c.sheetCarrier || c.carrier;
      localOrder.shippingCost = this._sheetShippingCost(c); // ★v3.10.8: シート送料欄と同じ値
    }
    showToast('Sheetsへ書込み中... ホームへ戻ります');
    this.state.pendingWrites++;
    this.goHome();

    API.writeShipment(data)
      .then(res => {
        this.state.pendingWrites--;
        if (res && res.error) {
          showToast('書込み失敗: ' + res.error);
        } else {
          showToast('書込み完了：' + orderId);
        }
      })
      .catch(err => {
        this.state.pendingWrites--;
        showToast('書込み失敗: ' + err.message);
      });
  },

  async runCpassImport() {
    const btn = document.getElementById('btn-cpass-import');
    if (!btn) return;
    const originalText = btn.innerHTML;
    btn.disabled = true;
    btn.innerHTML = '<span class="spinner"></span>取込中...';

    try {
      const result = await API.runCpassImport();
      if (result && typeof result.files_processed === 'number') {
        showToast(result.files_processed + ' ファイル取込完了');
      } else {
        showToast('取込完了');
      }
      // データを再読み込みして UI を更新
      await this.loadAll();
    } catch (err) {
      showToast('取込失敗: ' + (err.message || err));
    } finally {
      btn.disabled = false;
      btn.innerHTML = originalText;
    }
  },

  // v3.2.5: Amazon仕入値 手動取得(設定画面ボタン)
  async runAmazonCostImport() {
    const btn = document.getElementById('btn-amazon-cost-import');
    let originalText = '';
    if (btn) { originalText = btn.innerHTML; btn.disabled = true; btn.innerHTML = '<span class="spinner"></span> 取得中...'; }
    try {
      const r = await API.runAmazonCostImport();
      if (r && r.ok) {
        showToast('仕入値取得: ' + (r.files || 0) + 'ファイル / 追加' + (r.added || 0) + ' 更新' + (r.updated || 0));
        await this.loadAll();              // カード/バナーを最新化
      } else if (r && r.reason === 'busy') {
        showToast('別の取込が実行中です。少し待って再試行してください');
      } else if (r && r.reason === 'no_inbox') {
        showToast('Inbox未設定です(AMAZON_COST_INBOX_ID)');
      } else {
        showToast('仕入値取得: 対象なし');
      }
    } catch (err) {
      showToast('仕入値取得 失敗: ' + (err.message || err));
    } finally {
      if (btn) { btn.disabled = false; btn.innerHTML = originalText; }
      this.refreshAmazonCostMeta();        // メタ(最終取得/ASIN件数)を更新
    }
  },

  // v3.2.5: 設定画面の仕入値メタ(最終取得時刻・登録ASIN件数)を更新。未設定/失敗時は '—'。
  async refreshAmazonCostMeta() {
    const lastEl = document.getElementById('amazon-cost-lastrun');
    const cntEl = document.getElementById('amazon-cost-count');
    if (!lastEl && !cntEl) return;
    if (!API.config || !API.config.url) return;  // 初回(URL未設定)はAPIを叩かない
    try {
      const s = await API.getAmazonCostStatus();
      if (s && s.ok) {
        if (lastEl) lastEl.textContent = s.lastImportAt || '—';
        if (cntEl) cntEl.textContent = (s.asinCount != null) ? Number(s.asinCount).toLocaleString('ja-JP') + '件' : '—';
      }
    } catch (e) {
      try { console.warn('refreshAmazonCostMeta error:', e); } catch (_) {}
    }
  },

  showCardActionMenu(orderId) {
    this.state.longPressOrderId = orderId;
    const overlay = document.getElementById('card-action-overlay');
    const target = document.getElementById('card-action-target');
    const unmarkBtn = document.getElementById('card-action-unmark');
    if (!overlay || !target) return;

    target.textContent = orderId;

    // 印刷済か否かでメニュー表示制御
    const order = this.state.orders.find(o => o.orderId === orderId);
    if (unmarkBtn) {
      if (order && order.printedAt) {
        unmarkBtn.style.display = '';
      } else {
        unmarkBtn.style.display = 'none';
      }
    }

    // ★ Phase B: 発送済にする / 解除 の表示制御
    //   - 発送済にする: まだ発送済でない (追跡なし AND FULFILLEDでない)
    //   - 発送済を解除 : 手動/API で FULFILLED かつ 追跡番号なし (=手動マーク相当)
    const shipBtn = document.getElementById('card-action-ship');
    const unshipBtn = document.getElementById('card-action-unship');
    const hasTracking = !!(order && order.trackingNumber);
    const isFulfilled = !!(order && order.fulfillmentStatus === 'FULFILLED');
    if (shipBtn) shipBtn.style.display = (!hasTracking && !isFulfilled) ? '' : 'none';
    if (unshipBtn) unshipBtn.style.display = (!hasTracking && isFulfilled) ? '' : 'none';

    // ★ 手動キャンセル: 未キャンセルなら「キャンセル済にする」、キャンセル済なら「解除」
    const cancelMarkBtn = document.getElementById('card-action-cancelmark');
    const uncancelBtn = document.getElementById('card-action-uncancelmark');
    const isCancelled = !!(order && order.cancelledAt);
    if (cancelMarkBtn) cancelMarkBtn.style.display = isCancelled ? 'none' : '';
    if (uncancelBtn) uncancelBtn.style.display = isCancelled ? '' : 'none';

    // ★ 2026-11-05 同梱グループ分割: 「同梱から外す」「分割を元に戻す」の表示制御
    const dsState = this.doukonSplitMenuState(order, this.state.orders);
    const dsSplitBtn = document.getElementById('card-action-doukon-split');
    const dsUnsplitBtn = document.getElementById('card-action-doukon-unsplit');
    if (dsSplitBtn) dsSplitBtn.style.display = dsState.canSplit ? '' : 'none';
    if (dsUnsplitBtn) dsUnsplitBtn.style.display = dsState.canUnsplit ? '' : 'none';

    // ★ Zonos: Declaration ID 解除ボタンの表示制御 (取得済のみ表示)
    const zonosClearBtn = document.getElementById('card-action-zonos-clear');
    if (zonosClearBtn) {
      if (order && order.declarationId) {
        zonosClearBtn.classList.remove('hidden');
      } else {
        zonosClearBtn.classList.add('hidden');
      }
    }

    overlay.classList.remove('hidden');
    // オーバーレイ外タップで閉じる
    overlay.onclick = (e) => {
      if (e.target === overlay) this.closeCardActionMenu();
    };
  },

  /**
   * ★ 2026-11-05 同梱グループ分割: 長押しメニューの 2 ボタンの表示条件(純関数・tests/test_doukon_split.js で単体テスト)
   *  - canSplit  : 買い手同梱(P2)に入っていて、同じグループに別の注文があり、未発送・未キャンセル・Declaration ID なし
   *  - canUnsplit: 同じアカウント×同じ買い手に、doukonSplit の入った未発送・未キャンセルの行が 1 つでもある
   */
  doukonSplitMenuState(order, orders) {
    const res = { canSplit: false, canUnsplit: false };
    if (!order) return res;
    const list = Array.isArray(orders) ? orders : [];
    const gid = String(order.doukonGroupId || '');
    if (gid.indexOf('P2-') === 0 && !order.trackingNumber && !order.cancelledAt && !order.declarationId) {
      res.canSplit = list.some(x => x && String(x.doukonGroupId || '') === gid && x.orderId !== order.orderId);
    }
    if (order.account && order.buyerUsername) {
      res.canUnsplit = list.some(x => x && x.account === order.account && x.buyerUsername === order.buyerUsername &&
        String(x.doukonSplit || '') && !x.trackingNumber && !x.cancelledAt);
    }
    return res;
  },

  // ★ 2026-11-05 同梱グループ分割: この注文を同梱から外す(残りは今の箱のまま固定)
  async doukonSplitAndReload(orderId) {
    this.closeCardActionMenu();
    if (!orderId) return;
    const orders = Array.isArray(this.state.orders) ? this.state.orders : [];
    const order = orders.find(o => o && o.orderId === orderId);
    if (!order) return;
    const gid = String(order.doukonGroupId || '');
    const rest = orders.filter(x => x && String(x.doukonGroupId || '') === gid && x.orderId !== orderId).length;
    const label = order.doukonGroupLabel || '';
    let msg = orderId + ' を同梱グループ ' + label + ' から外します。\n残りの ' + rest +
      ' 点は今の箱のまま固定され、今後この買い手の新しい注文は入りません。\n外した注文は単独(または新しい注文との同梱)として計測・印刷します。';
    if (order.doukonRole === 'lead') {
      msg += '\n\n※ 代表を外すと、残りの注文の中で新しい代表が決まり、計測・印刷はやり直しになります。';
    }
    if (!window.confirm(msg)) return;
    try {
      const r = await API.doukonSplit(orderId);
      if (r && r.ok) {
        showToast('✂ 同梱から外しました');
        this.loadAll();
      } else {
        showToast('失敗: ' + ((r && (r.reason || r.error)) || 'unknown'));
      }
    } catch (e) {
      showToast('エラー: ' + (e.message || e));
    }
  },

  // ★ 2026-11-05 同梱グループ分割: この買い手の分割を元に戻す(自動の同梱判定に戻る)
  async doukonUnsplitAndReload(orderId) {
    this.closeCardActionMenu();
    if (!orderId) return;
    const orders = Array.isArray(this.state.orders) ? this.state.orders : [];
    const order = orders.find(o => o && o.orderId === orderId);
    const buyer = (order && order.buyerUsername) || '';
    const msg = '買い手 ' + buyer + ' の同梱の分割を元に戻します。\nこの買い手の未発送の注文は、自動の同梱判定(同じ買い手の未発送はまとめて同梱)に戻ります。';
    if (!window.confirm(msg)) return;
    try {
      const r = await API.doukonUnsplit(orderId);
      if (r && r.ok) {
        showToast('↺ 同梱の分割を元に戻しました');
        this.loadAll();
      } else {
        showToast('失敗: ' + ((r && (r.reason || r.error)) || 'unknown'));
      }
    } catch (e) {
      showToast('エラー: ' + (e.message || e));
    }
  },

  closeCardActionMenu() {
    const overlay = document.getElementById('card-action-overlay');
    if (overlay) overlay.classList.add('hidden');
    this.state.longPressOrderId = null;
  },

  // ★ Phase B: 手動「発送済にする / 解除」(表示フラグのみ・eBay非送信)
  async markShippedAndReload(orderId, shipped) {
    this.closeCardActionMenu();
    if (!orderId) return;
    const msg = shipped
      ? orderId + ' を「発送済」にしますか？\n\n※ これは PWA の表示フラグのみで、eBay には何も送信しません。\neBay へ追跡番号を登録するには「追跡スキャン」を使ってください。'
      : orderId + ' の「発送済」を解除しますか？';
    if (!window.confirm(msg)) return;
    try {
      const r = await API.recoveryMarkShipped(orderId, shipped);
      if (r && r.ok) {
        showToast(shipped ? '✓ 発送済にしました' : '↩ 発送済を解除しました');
        this.loadAll();
      } else {
        showToast('失敗: ' + ((r && r.reason) || 'unknown'));
      }
    } catch (e) {
      showToast('エラー: ' + (e.message || e));
    }
  },

  // ★ 手動「キャンセル済にする / 解除」(表示フラグのみ・eBay非送信)
  async markCancelledAndReload(orderId, cancelled) {
    this.closeCardActionMenu();
    if (!orderId) return;
    const msg = cancelled
      ? orderId + ' を「キャンセル済」にしますか？\n\n※ 表示フラグのみで、eBay には何も送信しません。\nAPI で確認できない注文を手動でキャンセル扱いにし、一覧から隠します。'
      : orderId + ' の「キャンセル済」を解除しますか？';
    if (!window.confirm(msg)) return;
    try {
      const r = await API.recoveryMarkCancelled(orderId, cancelled);
      if (r && r.ok) {
        showToast(cancelled ? '⊘ キャンセル済にしました' : '↩ キャンセルを解除しました');
        this.loadAll();
      } else {
        showToast('失敗: ' + ((r && r.reason) || 'unknown'));
      }
    } catch (e) {
      showToast('エラー: ' + (e.message || e));
    }
  },

  doBrowserPrint() {
    window.print();
  },

  async markPrintedAndReturn() {
    const orders = this.state.printPreviewOrders || [];
    if (orders.length === 0) {
      this.goHome();
      return;
    }
    const ids = orders.map(o => o.orderId);
    showToast('印刷済マーク中... (' + ids.length + '件)');
    try {
      const r = await API.markPrinted(ids);
      const updated = (r && r.updated) || 0;
      showToast(updated + '件を印刷済としてマークしました');
      this.state.printPreviewOrders = [];
      await this.loadAll();
    } catch (e) {
      showToast('印刷済マーク失敗: ' + e.message);
    }
  },

  async unmarkPrintedAndReload(orderId) {
    this.closeCardActionMenu();
    if (!orderId) return;
    showToast('印刷済を解除中...');
    try {
      const r = await API.unmarkPrinted(orderId);
      if (r && r.updated > 0) {
        showToast('印刷済を解除しました: ' + orderId);
      } else {
        showToast('対象注文が見つかりませんでした');
      }
      await this.loadAll();
    } catch (e) {
      showToast('印刷済解除失敗: ' + e.message);
    }
  },

};

function showToast(message) {
  const t = document.getElementById('toast');
  if (!t) return;
  t.textContent = message;
  t.classList.remove('hidden');
  t.classList.add('show');
  clearTimeout(t._timer);
  t._timer = setTimeout(() => t.classList.add('hidden'), 2500);
}

function escapeHtml(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}

function escapeAttr(s) {
  if (s == null) return '';
  return String(s).replace(/[&<>"']/g, ch => ({ '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[ch]));
}

if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}

// PWA 初期化エントリ (v3.18.11)
document.addEventListener('DOMContentLoaded', () => App.init());
