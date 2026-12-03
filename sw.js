/**
 * Service Worker - 静的ファイルのオフラインキャッシュ
 * v3-10-20: 1 注文に複数の明細がある束の見込みの見出しを「同梱 1 件の合計」→「この注文の合計」に (app.js)
 * v3-10-19: ★ P50: 注文カードとピックアップシートの「仕入」の下に SellerPilot の見込み送料・見込み利益 (GAS sp_quote.gs の sp* を表示するだけ・app.js, style.css)
 * v3-10-10: ★ Economy の注文で ePacketライトが最小サイズ未満で外れたとき「あと何cmで使える・測り直すといくら安い」ヒントを提案結果の上に表示 /
 *            Economy の注文では DHL/FedEx をゴールドにせず、DHL/FedEx のカードを押したら差額つきの確認ポップアップ (calculator.js 純関数追加・app.js, style.css)
 * v3-10-7: ★ 同梱グループ分割: 長押しメニューから注文を同梱から外す / 分割を元に戻す (app.js, api.js, index.html・GAS doukon.gs)
 * v3-10-1: ★ キャンセル行の Zonos 表示抑止: cancelledAt ありの注文に「🆕 Zonos未」バッジ・「📦 Zonosへ送信」ボタンを出さず、
 *           Zonos未送信フィルタからも除外 (zonos.js, app.js)
 * v3-9-0: ★ EU関税コスト v2 の内訳表示: eu_fee_model=v2 のとき候補カードの関税行に「EU関税 €3×n + 手数料 €2×n（+OC手数料2.1%）= ¥x」と
 *           申告行数 n を表示・n≥2 は同梱まとめの節約額を一言 (app.js)。計算は S1 実装(未デプロイ分を同梱)・既定 v1 (calculator.js)
 * v3-8-2: ★ eBay追跡番号の一括登録: 差出後に「📤eBay登録」→受領証枚数と照合して一括POST (zonos_api.js + GAS)
 * v3-8-1: ★ ラベル発送日の印字位置修正: 署名左横→欄見出しと署名の間(上段)へ。署名左寄り個体での重なり解消 (zonos_api.js)
 * v3-8-0: ★ Zonos APIラベル発行: Zonos送信画面に「⚡APIでラベル発行」— 関税計算→Declaration ID→
 *           ラベルPDF(署名+発送日印字)→シート書込みまで自動 (zonos_api.js 新規 + GAS zonos_api.gs)。
 *           差出票はラベル発行済み(追跡あり・未FULFILLED)も対象に (sashidashi.js v1.2)
 * v3-7-0: ★ 料金後納郵便物差出票の出力: 確定済ePacketライトを重量帯×料金で集計し正式様式をA4印刷 (sashidashi.js 新規)
 * v3-6-1: ★ FedEx混雑時割増金(2026-09-21改定・国別kg単価×請求重量・最低37円) + NSSDS(非標準+770円) +
 *           燃料割増金の自動加算(FedEx=公表週率/DHL=公表×0.75・週次キャッシュ) + 米国MPF(2.69USD) +
 *           特別取扱料金の重複加算修正(寸法+重量→高い方1つ) + 特別取扱(寸法)の最低請求重量18kg (calculator.js)
 * v3-5-2: ★ DE二重管理解消: EcoのDE料金参照を料金_Eco_EUのDE列に一本化(料金_Eco_DEは凍結・フォールバック用) (calculator.js)
 * v3-5-1: ★ アプリ設定対応: 為替レートをマスタ「アプリ設定」シートから取得(フォールバック150円) (calculator.js)
 * v3-5-0: ★ SpeedPAK Economy EU27対応: EU26カ国の料金参照(料金_Eco_EU)+ DE/AU/EUの寸法・重量制限を2026-07-30版に更新 (calculator.js)
 * v3-4-1: ★ 同期エラーバナー: アカウント別の注文同期失敗(eBay認証切れ等)をPWAに警告表示(沈黙させない)
 * v3-3-2: ★ Non-Dangerous欄はASCIIのみ(Zonosが日本語を除去)→ NDGは「(CPaSS番号) no battery, no glue」。日本語はPWA表示専用。「Others」選択ヒント追加
 * v3-3-1: ★ Zonos修正: PCで画像をDL(Web Share回避) / 日本語訳はAmazon商品名から取得
 * v3-3-0: ★ Zonos PC受け渡し: web版を開く / 申告価格=Amazon仕入値(JPY) / Non-Dangerous Goods Reason(CPaSS番号+注記+日本語) / Made in=Japan / Description 30字メーター / 画像DL
 * v3-2-5: ★ Amazon仕入値: 設定画面に手動取得ボタン+メタ表示 / 自動19:00追加(7:00+19:00)
 * v3-2-2: ★ 「キャンセル済を隠す」で通知印刷済(対応完了)のキャンセルも隠す
 * v3-2-1: ★ 仕入値未取得の注文を一括印刷から除外(個別印刷は可)+ 仕入値未取得バナー
 * v3-18-15-z21: ★ 手動「キャンセル済にする/解除」長押しアクション (app.js 更新)
 * v3-18-15-z20: Phase B 発送済(FULFILLED)/キャンセル済 表示 + 手動「発送済にする」
 * v3-18-15-z19: 注文取得リカバリ機能 + ヘッダー縦積み是正
 */
const CACHE_NAME = 'ebay-ship-v3-10-20'; // v3.10.20: 1 注文の束の見出しを「この注文の合計」に (app.js) // v3.10.19: P50 — 注文カードとピックアップシートの「仕入」の下に SellerPilot の見込み送料・見込み利益(同梱は代表に束の合計を 1 回・値が無ければ従来どおり) (app.js, style.css・GAS sp_quote.gs)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-18'; // v3.10.18: EU の 150€ 判定を 1 行の価格ではなく注文の合計で行う(明細が複数ある 150€ 超の注文で ePacketライト(DDU)が候補から外れ、SpeedPAK の関税見積が高く出ていた) (calculator.js, app.js)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-17'; // v3.10.17: 同梱の申告合計(仕入値の合計)が 150€ を超える EU 宛ては日本郵便+Zonos DDP を候補から外し「【150€超】」を表示 (calculator.js, app.js)。GAS zonos_api.gs は発行前に見積で確認
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-16'; // v3.10.16: 日本郵便+Zonos DDP の対象から DK・EE・FI を休止(Zonos 側が 11/21 に DDP 受付停止)。候補外(理由)に「【Zonos休止中】」を表示 (calculator.js, zonos.js・GAS zonos_integration.gs)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-15'; // v3.10.15: 日本郵便+Zonos DDP の対象国にベルギー(BE)を追加(12か国。Zonos が 11/21 に BE の DDP 可を確認) (calculator.js, zonos.js・GAS zonos_integration.gs)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-14'; // v3.10.14: メルカリの入荷照合(届いた荷物のお問い合わせ番号・末尾4桁/バーコード→注文。ヘッダ「📮 入荷照合」)と、受取評価待ちのメルカリ仕入を番号と QR 入りのシートで刷り直す「📮 メルカリ未評価を印刷 (N)」(app.js, style.css, index.html)。GAS は変更なし・mercariKey が無ければ表示は従来どおり
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-13'; // v3.10.13: メルカリ入荷照合の札に「メルカリ 受取済み」を追加（受取評価まで済んだ購入・番号の記録なし）(app.js)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-12'; // v3.10.12: メルカリ入荷照合 — メルカリ仕入の行のカードに札(メルカリ 発送待ち/📮 末尾 xxxx/📮 追跡番号なし)と「取引画面」リンク、ピックアップシートにお問い合わせ番号(4-4-4・末尾4桁大)と取引画面の QR(自前 qr.js・28mm)、「メルカリ発送待ち N 件」バナー (app.js, style.css, index.html, qr.js 新規・GAS mercari_track.gs)。GAS が古く項目が無ければ表示は従来どおり
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-11'; // v3.10.11: 差出票の印刷済みマーク(AX)が一度も記録されていなかった不具合を修正 — window.API が常に undefined で送信していなかった(sashidashi.js v1.8・失敗はトースト表示)。キャンセル通知・注文取得リカバリの操作後に一覧を描き直す処理も同じ原因で動いていなかったので修正 (cancel_notice.js, recovery.js)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-10'; // v3.10.10: ePacketライトのサイズ不足ヒント(Economy の注文・実額)・Economy の注文で DHL/FedEx のゴールドを外し、押したら差額つき確認ポップアップ (calculator.js は純関数の追加のみ・app.js, style.css)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-9'; // v3.10.9: 差出票の再発防止 — 同じ追跡番号の行は1個に統合・一個の料金は料金表で検算し違えば料金表の額で記載＋⚠ ・境目(上限まで10g以内)の量り直し注意を確定画面と差出票の選択画面に表示・重量を1g単位(kg小数3桁)で保存 (sashidashi.js v1.7, app.js)。印刷する差出票の様式は変更なし
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-8'; // v3.10.8: EU 日本郵便+Zonos DDP の確定時、シート送料欄を郵送料のみに(Zonos 分は AU/AV 列・KPI 二重計上の是正) (app.js)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-7'; // v3.10.7: 同梱グループ分割 — 長押しメニューに「✂ この注文を同梱から外す」「↺ 同梱の分割を元に戻す」(app.js, api.js, index.html)
// (旧) const CACHE_NAME = 'ebay-ship-v3-10-6'; // v3.10.6: AU 宛て A$1,000 以下に eBay ABN 記載の注意(注文カード・ピックアップシート)・キャンセル通知の VALUE を通貨列で A$ … AUD 表示 (app.js, cancel_notice.js, style.css)
// 前版: v3.10.5: 続報5 — DE 宛ては 11/1 以降 日本郵便(ePacketライト)を全価格帯で候補外 (calculator.js) / v3.10.4: DHL 繁忙期追加金(マスタ peakSurcharge・国別円/kg×0.5kg 切り上げ・燃料の基礎に含む)を送料に加算・内訳に「└ 内 繁忙期追加金」 (calculator.js, app.js)
// 前版: v3.10.3: Zonos EU 対象判定に Economy 系ポリシー条件を追加(US と同じ判定・Expedited の EU 注文は対象外・手動入力は不問) (calculator.js, zonos.js, app.js)
// 前版: v3.10.2:Zonos EU モデルを 10/27 Zonos 回答+実測に合わせる: ≤€150 は €3×申告行数・€2×申告行数を eu_handling_start 以降に加算・送金手数料 266 (calculator.js)
// 前版: v3.10.1 キャンセル行の Zonos 表示抑止: cancelledAt ありの注文に Zonos未バッジ・送信ボタンを出さず Zonos未送信フィルタからも除外 (zonos.js, app.js)
// 前版: v3.10.0 日本郵便+Zonos の EU 対応(段階C・アプリ設定 zonos_eu_enabled・既定無効): IOSS 付き EU11か国で ePacketライト（Zonos DDP）を候補に戻す (calculator.js, zonos.js, app.js)
// 前々版: v3.9.0 EU関税コスト v2(€3×n+€2×n+OC2.1%)の内訳表示・申告行数n (app.js) / S1 v2計算(calculator.js・既定v1)

const STATIC_FILES = [
  './',
  './index.html',
  './style.css',
  './zonos.css',
  './tracking_scan.css',
  './cancel_notice.css',
  './recovery.css',
  './app.js',
  './api.js',
  './calculator.js',
  './ocr.js',
  './zonos.js',
  './zonos_api.js',
  './tracking_scan.js',
  './cancel_notice.js',
  './recovery.js',
  './sashidashi.js',
  './qr.js',
  './manifest.webmanifest'
];

self.addEventListener('install', e => {
  self.skipWaiting();
  e.waitUntil(caches.open(CACHE_NAME).then(c => c.addAll(STATIC_FILES)));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys().then(keys =>
      Promise.all(keys.filter(k => k !== CACHE_NAME).map(k => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (url.hostname.indexOf('ebay') !== -1 || url.hostname.indexOf('ebaystatic') !== -1) return;
  if (url.hostname.includes('script.google.com') ||
      url.hostname.includes('script.googleusercontent.com') ||
      url.hostname.includes('googleapis.com') ||
      url.hostname.includes('keepa.com')) return;
  if (url.hostname.includes('cdnjs.cloudflare.com')) {
    e.respondWith(
      fetch(e.request).catch(() =>
        caches.match(e.request).then(r => r || new Response('', { status: 503, statusText: 'Offline' }))
      )
    );
    return;
  }
  e.respondWith(
    caches.match(e.request).then(r =>
      r || fetch(e.request).catch(() => new Response('', { status: 503, statusText: 'Offline' }))
    )
  );
});
