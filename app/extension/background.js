// background.js
// フリマコピー（自作）の MV3 サービスワーカー。
// 役割は 1 つだけ: コンテンツスクリプトの代わりに画像を取得し、base64 で返す。
// v0.2.1: Mercari の CDN（static.mercdn.net）が「出品ページ等からの参照」でない取得を
// 403 で弾くため、コピー元ページ URL を Referer にして取得を試みる。
// 試行順: 1) Referer 付き 2) Referer + Cookie 付き 3) 素の fetch（他 CDN 用の保険）。
// どの試行で成功したかを attempt として返し、ページ側コンソールで分かるようにする。
"use strict";

// ArrayBuffer → base64（大きい画像でもスタック溢れしないようチャンク処理）。
function arrayBufferToBase64(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(binary);
}

async function fetchWithFallbacks(url, referrer) {
  // 画像読み込み時と同じ Accept を付ける（CDN の Vary / 判定対策）。
  const headers = { Accept: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8" };
  const attempts = [];
  if (referrer) {
    attempts.push({ headers, referrer, referrerPolicy: "unsafe-url" });
    attempts.push({ headers, referrer, referrerPolicy: "unsafe-url", credentials: "include" });
  }
  attempts.push({ headers });
  const errors = [];
  for (let i = 0; i < attempts.length; i++) {
    try {
      const res = await fetch(url, attempts[i]);
      if (!res.ok) throw new Error("HTTP " + res.status);
      return { res, attempt: i + 1 };
    } catch (e) {
      errors.push("attempt" + (i + 1) + ": " + String((e && e.message) || e));
    }
  }
  throw new Error(errors.join(" | ") || "fetch failed");
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  // 出品ページで画像の取込データが無かったときの取り直し（filler からの依頼、v0.7.13）。
  if (message && message.type === "FurimaRecaptureImages" && message.itemUrl) {
    recaptureImages(message.itemUrl).then((r) => sendResponse(r));
    return true;
  }
  if (!message || message.type !== "FurimaCopyFetchImage" || !message.url) {
    return false;
  }
  (async () => {
    imageFetchInFlight++;
    lastImageFetchAt = Date.now();
    try {
      // Referer の第一候補はメッセージで渡されたコピー元 URL、なければ送信元タブの URL。
      const referrer = message.referrer || (sender.tab && sender.tab.url) || null;
      const { res, attempt } = await fetchWithFallbacks(message.url, referrer);
      const buffer = await res.arrayBuffer();
      sendResponse({
        ok: true,
        base64: arrayBufferToBase64(buffer),
        contentType: res.headers.get("content-type") || "image/jpeg",
        attempt,
      });
    } catch (e) {
      console.warn("[FurimaCopy] image fetch failed:", message.url, e);
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    } finally {
      imageFetchInFlight--;
      lastImageFetchAt = Date.now();
    }
  })();
  return true; // 非同期で sendResponse するので true を返す
});

// ============================================================================
// リモート指令（v0.5.0）は v0.12.31 で廃止した。ポップアップ UI・指令
// ポーリング・テスト実行・executeRelist をすべて撤去し、Gist 経由の
// 再出品指令は受け付けない。remoteSleep / startKeepAlive などの共通
// ヘルパはこの下に残してある（管理プログラムのタスク実行が使う）。
// ============================================================================

function remoteSleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}


// サービスワーカーが途中で眠らないよう、実行中は定期的に API を叩く。
function startKeepAlive() {
  const t = setInterval(() => {
    try {
      chrome.runtime.getPlatformInfo(() => {});
    } catch (e) {
      /* noop */
    }
  }, 20000);
  return () => clearInterval(t);
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => {
      if (done) return;
      done = true;
      try {
        chrome.tabs.onUpdated.removeListener(listener);
      } catch (e) {
        /* noop */
      }
      resolve(ok);
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish(true);
    };
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs
      .get(tabId)
      .then((t) => {
        if (t && t.status === "complete") finish(true);
      })
      .catch(() => {});
    setTimeout(() => finish(false), timeoutMs || 45000);
  });
}

// コンテンツスクリプトの読み込み完了を待ちながらメッセージを送る。
async function sendToTabWithRetry(tabId, message, tries, intervalMs) {
  let lastErr = null;
  for (let i = 0; i < (tries || 15); i++) {
    try {
      const res = await chrome.tabs.sendMessage(tabId, message);
      if (res) return res;
    } catch (e) {
      lastErr = e;
    }
    await remoteSleep(intervalMs || 3000);
  }
  throw new Error(
    "ページ側スクリプトが応答しませんでした: " +
      String((lastErr && lastErr.message) || lastErr || "")
  );
}



// ============================================================================
// 画像の再取込（v0.7.13）
// ----------------------------------------------------------------------------
// Mercari の CDN は出品ページからの直接取得を 403 で拒むため、画像は
// コピー時に商品ページで取り込んだデータ（copyImages）から貼るのが前提。
// ところが取込データは「最後にコピーした 1 件分」しか残らず、別の商品を
// コピーした後だと対象商品分が消えていて 0 枚になる。そこで filler から
// 依頼されたら、コピー元ページを裏タブで開いて読み取り直し、取込データを
// 作り直す（リモート再出品と同じ仕組みの流用）。
// ============================================================================

let recaptureRunning = false;

async function recaptureImages(itemUrl) {
  if (recaptureRunning) return { ok: false, error: "再取込を実行中です" };
  // 管理タスク/スキャンとページ作業が競合する間は再取込しない
  // (v0.1.62)。呼び出し側 filler は取込失敗として扱い、既存の
  // 画像なし継続経路に倒れる。
  if (!acquirePageWork("recapture")) {
    return { ok: false, error: "他のページ作業が実行中のため画像の再取込を延期しました" };
  }
  recaptureRunning = true;
  const stopKeepAlive = startKeepAlive();
  try {
    const tab = await chrome.tabs.create({ url: itemUrl, active: false });
    try {
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
    } catch (e) {
      /* noop */
    }
    await waitForTabComplete(tab.id, 45000);
    await remoteSleep(2000);
    const res = await sendToTabWithRetry(
      tab.id,
      { type: "FurimaRemoteCopy" },
      20,
      3000
    );
    try {
      await chrome.tabs.remove(tab.id);
    } catch (e) {
      /* noop */
    }
    if (!res || !res.ok) {
      return { ok: false, error: "読み取り失敗: " + ((res && res.error) || "不明") };
    }
    const stored = await chrome.storage.local.get("copyImages");
    const imgs = stored.copyImages;
    const captured =
      imgs && Array.isArray(imgs.items)
        ? imgs.items.filter((x) => x && x.base64).length
        : 0;
    return { ok: true, captured, sourceUrl: imgs ? imgs.sourceUrl : null };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    stopKeepAlive();
    recaptureRunning = false;
    releasePageWork("recapture");
  }
}

// ============================================================================
// 出品管理プログラム連携（v0.9.0）
// ----------------------------------------------------------------------------
// ユーザーの PC で動く出品管理プログラム（selling-goods-manager）が
// localhost に立てる小さな HTTP サーバと通信し、「自動出品タスク」を実行する。
//   1. 1 分ごとに pending タスクを問い合わせる（設定 ON のときだけ）
//   2. タスクを claim する。type="relist" のタスクは参照商品ページを
//      開いて通常のコピーで staging し、それ以外（従来型）は商品データと
//      画像（プログラムから直接取得）を copyData / copyImages に staging する
//   3. 出品ページを開いて自動入力させ、タスクが autoSubmit のときだけ
//      filler 側が「出品する」まで押し、lastSubmitReport に結果を残す
//   4. 結果（成否・出品 URL・手動項目）をプログラムへ返す
// 自動出品（送信）を行うのは管理プログラムから来たタスクだけ。
// 通常のコピー＆入力と Gist リモート再出品は従来どおり入力止まり。
// 対応プラットフォームは Mercari と Yahoo!オークション（他は pending のまま残す）。
// ============================================================================

const MANAGER_ALARM = "fcManagerPoll";
const TODO_SCAN_ALARM = "fcMercariTodoScan";
const YAHOO_SCAN_ALARM = "fcYahooSoldScan";
const MANAGER_DEFAULTS = {
  enabled: false,
  baseUrl: "http://127.0.0.1:17342",
  token: "",
  todoScanEnabled: false,
  todoScanInterval: 5,
  todoScanUnit: "minutes",
  lastPollAt: null,
  lastStatus: "未設定",
  lastSaleScanAt: null,
  lastSaleScanStatus: "未スキャン",
  yahooScanEnabled: false,
  yahooScanInterval: 5,
  yahooScanUnit: "minutes",
  lastYahooScanAt: null,
  lastYahooScanStatus: "未スキャン",
};
const MANAGER_SELL_URLS = {
  mercari: "https://jp.mercari.com/sell/create",
  yahoo: "https://auctions.yahoo.co.jp/jp/show/submit",
};
let managerRunning = false;
let soldScanRunning = false;
let yahooScanRunning = false;
// ページを開く処理 (管理タスク / 定期スキャン / 画像再取込 /
// Yahoo 一括再出品) は同一プロファイル内で同時に走らせない
// (v0.1.62)。所有者ロックで保証する: 各入口は await より前に
// 同期的に acquirePageWork を取る (JS は単一スレッドのため
// チェックと確保の間に割込みは入らない)。タスクが成功/失敗で
// 終わるまでロックは解放されず、その間スキャンは次回へ回る
// (スキャンの売出報告は次回スキャンで再検出されるため失われ
// ない)。各 *Running フラグは自動更新の空き判定用に併せて維持
// するが、排他の権威はこのロックにある。
let pageWorkOwner = null;
function acquirePageWork(name) {
  if (pageWorkOwner) return false;
  pageWorkOwner = name;
  return true;
}
function releasePageWork(name) {
  if (pageWorkOwner === name) pageWorkOwner = null;
}
function pageWorkBusy(except) {
  return !!pageWorkOwner && pageWorkOwner !== except;
}
// 手動コピーのロック (v0.1.62): コピー開始で取得し、入力完了
// (lastFillReport) で解放する。単槽位 staging をタスクと奪い
// 合わないため。放置された場合に備え 3 分で自動解放する
// (手動自動入力の監視窓と同じ長さ)。
let manualCopyLockTimer = null;
function releaseManualCopyLock() {
  if (manualCopyLockTimer) {
    clearTimeout(manualCopyLockTimer);
    manualCopyLockTimer = null;
  }
  releasePageWork("manualCopy");
}
chrome.storage.onChanged.addListener((changes, areaName) => {
  if (areaName !== "local") return;
  if (changes.lastFillReport && pageWorkOwner === "manualCopy") {
    releaseManualCopyLock();
  }
});
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;
  if (message.type === "FurimaPageWorkAcquire") {
    const ok = acquirePageWork("manualCopy");
    if (ok) {
      if (manualCopyLockTimer) clearTimeout(manualCopyLockTimer);
      manualCopyLockTimer = setTimeout(releaseManualCopyLock, 3 * 60 * 1000);
    }
    sendResponse({ ok, owner: pageWorkOwner });
    return false;
  }
  if (message.type === "FurimaPageWorkRelease") {
    releaseManualCopyLock();
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === "FurimaPageWorkCheck") {
    sendResponse({ busy: !!pageWorkOwner, owner: pageWorkOwner });
    return false;
  }
  return false;
});
// 画像取込プロキシの活動量（自動更新の空き判定に使う、v0.12.30）
let imageFetchInFlight = 0;
let lastImageFetchAt = 0;

async function getManagerConfig() {
  const res = await chrome.storage.local.get("managerConfig");
  return Object.assign({}, MANAGER_DEFAULTS, res.managerConfig || {});
}

async function setManagerConfig(patch) {
  const cfg = Object.assign(await getManagerConfig(), patch);
  await chrome.storage.local.set({ managerConfig: cfg });
  return cfg;
}

// v0.12.0: ノード ID（Chrome プロファイル単位の恒久 ID）。
// 管理プログラムはこの ID でタスクを振り分け、名前はプログラム側でのみ登録する。
let fcNodeIdCache = null;
async function getNodeId() {
  if (fcNodeIdCache) return fcNodeIdCache;
  const res = await chrome.storage.local.get("fcNodeId");
  if (res.fcNodeId) {
    fcNodeIdCache = String(res.fcNodeId);
    return fcNodeIdCache;
  }
  const id =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : "node-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10);
  await chrome.storage.local.set({ fcNodeId: id });
  fcNodeIdCache = id;
  return id;
}

async function managerFetch(cfg, path, init) {
  const base = String(cfg.baseUrl || "").replace(/\/$/, "");
  const nodeId = await getNodeId();
  const res = await fetch(
    base + path,
    Object.assign({}, init || {}, {
      headers: Object.assign(
        { "x-fc-token": cfg.token || "", "x-fc-node": nodeId },
        (init && init.headers) || {}
      ),
    })
  );
  if (!res.ok) {
    // 呼び出し側が 409 (node-busy / concurrency-limit 等) を他の
    // エラーと区別できるよう、status とサーバの code を持たせる。
    let code = null;
    try {
      const j = await res.json();
      code = (j && j.code) || null;
    } catch (e) { /* JSON でなければ code なし */ }
    const err = new Error("manager HTTP " + res.status);
    err.status = res.status;
    err.code = code;
    throw err;
  }
  return res.json();
}

// 最小化されたウィンドウでは Chrome がページ描画を止め・タイマーを
// 絞るため、自動操作（要素の探索や表示判定）が軒並み失敗する
// （2026-11-25 ユーザー報告）。タスクやスキャンの実行前に、作業対象の
// ウィンドウが最小化されていたら通常状態へ戻す。フォーカスは奪わない。
// 戻した窓はそのまま（自動で再最小化はしない）。
async function ensureWorkWindowVisible() {
  try {
    const win = await chrome.windows.getLastFocused().catch(() => null);
    if (win && win.state === "minimized") {
      await chrome.windows.update(win.id, { state: "normal" });
      console.log("[FurimaCopy] restored minimized window", win.id);
      await remoteSleep(800);
      return true;
    }
  } catch (e) {
    console.warn("[FurimaCopy] window restore failed", e);
  }
  return false;
}

async function scanMercariSoldTodos(cfg, force) {
  if (!cfg.todoScanEnabled && !force) return { ok: true, skipped: true };
  if (soldScanRunning) return { ok: false, error: "Todo 扫描正在进行中" };
  // 管理タスク等とページ作業が競合する場合は次回へ回す。売出は
  // 次回スキャンで再検出される (管理器側も listingId で重複排除)。
  if (!acquirePageWork("soldScan")) return { ok: true, skipped: true, deferred: true };
  soldScanRunning = true;
  const stopKeepAlive = startKeepAlive();
  await ensureWorkWindowVisible();
  let todosTab = null;
  let cards = [];
  let matched = 0;
  let unmatched = 0;
  try {
    todosTab = await chrome.tabs.create({ url: "https://jp.mercari.com/todos", active: false });
    await waitForTabComplete(todosTab.id, 45000);
    await remoteSleep(3000);
    const scan = await sendToTabWithRetry(
      todosTab.id,
      { type: "FurimaScanSoldTodos" },
      10,
      2000
    );
    cards = scan && scan.cards ? scan.cards : [];

    for (const card of cards) {
      let itemId = card.itemId;
      let listingUrl = itemId ? "https://jp.mercari.com/item/" + itemId : null;

      if (!itemId && /^https:\/\/jp\.mercari\.com\/transactions?\//.test(card.url)) {
        const detailTab = await chrome.tabs.create({ url: card.url, active: false });
        try {
          await waitForTabComplete(detailTab.id, 45000);
          await remoteSleep(2500);
          const detail = await sendToTabWithRetry(
            detailTab.id,
            { type: "FurimaScanSoldTodos" },
            10,
            2000
          );
          if (detail && detail.detail) {
            itemId = detail.detail.itemId;
            listingUrl = detail.detail.url;
          }
        } finally {
          try {
            await chrome.tabs.remove(detailTab.id);
          } catch (e) {}
        }
      }

      if (!itemId) {
        unmatched += 1;
        continue;
      }
      const report = await managerFetch(cfg, "/api/sales/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          itemId,
          listingUrl,
          statusText: card.text,
          at: new Date().toISOString(),
        }),
      });
      if (report && report.matched) matched += 1;
      else unmatched += 1;
    }
    await setManagerConfig({
      lastSaleScanAt: new Date().toISOString(),
      lastSaleScanStatus:
        "発送待ち " + cards.length + "件 / 在庫連携 " + matched +
        "件 / 商品未一致 " + unmatched + "件",
    });
    return { ok: true };
  } catch (e) {
    console.warn("[FurimaCopy] sold todos scan failed", e);
    await setManagerConfig({
      lastSaleScanAt: new Date().toISOString(),
      lastSaleScanStatus: "スキャン失敗: " + String((e && e.message) || e),
    });
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (todosTab) {
      try {
        await chrome.tabs.remove(todosTab.id);
      } catch (e) {}
    }
    soldScanRunning = false;
    releasePageWork("soldScan");
    stopKeepAlive();
  }
}

// Yahoo!オークション「出品終了分（落札者あり）」をスキャンし、
// 「発送をしてください」（支払い済み・発送待ち）の商品を管理プログラムへ
// platform=yahoo で報告する。Mercari の Todo スキャンと同じ形。
async function scanYahooSold(cfg, force) {
  if (!cfg.yahooScanEnabled && !force) return { ok: true, skipped: true };
  if (yahooScanRunning) return { ok: false, error: "Yahoo 扫描正在进行中" };
  if (!acquirePageWork("yahooScan")) return { ok: true, skipped: true, deferred: true };
  yahooScanRunning = true;
  const stopKeepAlive = startKeepAlive();
  await ensureWorkWindowVisible();
  let scanTab = null;
  let found = 0;
  let matched = 0;
  let unmatched = 0;
  try {
    scanTab = await chrome.tabs.create({
      url: "https://auctions.yahoo.co.jp/my/closed?hasWinner=1",
      active: false,
    });
    await waitForTabComplete(scanTab.id, 45000);
    await remoteSleep(2500);
    const scan = await sendToTabWithRetry(
      scanTab.id,
      { type: "FurimaScanYahooSold" },
      10,
      2000
    );
    const entries = scan && scan.entries ? scan.entries : [];
    found = entries.length;
    for (const entry of entries) {
      const report = await managerFetch(cfg, "/api/sales/report", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: "yahoo",
          itemId: entry.itemId,
          listingUrl: entry.listingUrl,
          statusText: entry.statusText,
          at: new Date().toISOString(),
        }),
      });
      if (report && report.matched) matched += 1;
      else unmatched += 1;
    }
    await setManagerConfig({
      lastYahooScanAt: new Date().toISOString(),
      lastYahooScanStatus:
        "発送待ち " + found + "件 / 在庫連携 " + matched +
        "件 / 商品未一致 " + unmatched + "件",
    });
    return { ok: true };
  } catch (e) {
    console.warn("[FurimaCopy] yahoo sold scan failed", e);
    await setManagerConfig({
      lastYahooScanAt: new Date().toISOString(),
      lastYahooScanStatus: "スキャン失敗: " + String((e && e.message) || e),
    });
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    if (scanTab) {
      try {
        await chrome.tabs.remove(scanTab.id);
      } catch (e) {}
    }
    yahooScanRunning = false;
    releasePageWork("yahooScan");
    stopKeepAlive();
  }
}

// v0.12.0: タスクを「失敗」で燃やさず、キューヘ返却する（所有権ゲート用）。
async function releaseManagerTask(cfg, task, reason) {
  try {
    await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/release", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reason: reason || "not-owner" }),
    });
  } catch (e) {
    console.warn("[FurimaCopy] task release failed", e);
  }
}

// Mercari 商品ページで「自分の商品か」を判定する。
// 出品者向けコントロール（商品の編集 / 出品を一時停止 等）が見えていること
// を肯定的な証拠とし、見えなければ他人の商品として扱う（fail-closed）。
// v0.12.11: 売却済みページには編集/一時停止ボタンが存在しないため、従来の
// 判定では「自分の売れた商品」が永遠に所有権なしになっていた。売却済み
// ページでは取引当事者にしか見えない「取引画面を表示する」リンクを
// 出品者側の証拠として扱う（購入手続きボタンが無いことも確認する）。
async function probeMercariOwnership(tabId) {
  let last = { isOwner: false, sellerSignals: [], buyerSignals: [] };
  for (let i = 0; i < 5; i++) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return (
              s.display !== "none" &&
              s.visibility !== "hidden" &&
              el.getClientRects().length > 0
            );
          };
          const texts = Array.from(
            document.querySelectorAll('a, button, [role="button"]')
          )
            .filter(visible)
            .map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim())
            .filter(Boolean);
          const sellerSignals = texts.filter((t) =>
            /出品を一時停止|一時停止する|商品の編集/.test(t)
          );
          const buyerSignals = texts.filter((t) => /購入手続き|購入に進む/.test(t));
          const bodyHead = String(
            (document.body && document.body.innerText) || ""
          ).slice(0, 6000);
          const soldOut = /売り切れ/.test(bodyHead);
          const txSignals = texts.filter((t) => /取引画面を表示する/.test(t));
          const soldOwner =
            soldOut && txSignals.length > 0 && buyerSignals.length === 0;
          return {
            isOwner: sellerSignals.length > 0 || soldOwner,
            via:
              sellerSignals.length > 0
                ? "active-controls"
                : soldOwner
                  ? "sold-transaction"
                  : null,
            sellerSignals: sellerSignals.slice(0, 3),
            txSignals: txSignals.slice(0, 3),
            buyerSignals: buyerSignals.slice(0, 3),
          };
        },
      });
      if (results[0] && results[0].result) last = results[0].result;
      if (last.isOwner) return last;
    } catch (e) {
      /* ページ準備中なら少し待って再試行する */
    }
    await remoteSleep(2000);
  }
  return last;
}

// Yahoo 商品ページで「自分の商品か」を判定する（所有権確認用）。
// 出品中のオークションでは再出品ページが使えないため、商品ページ自体に
// 出品者だけが見える「オークションの編集」があるかを見る（fail-closed）。
async function probeYahooAuctionOwnership(tabId) {
  let last = { isOwner: false, sellerSignals: [] };
  for (let i = 0; i < 4; i++) {
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return (
              s.display !== "none" &&
              s.visibility !== "hidden" &&
              el.getClientRects().length > 0
            );
          };
          const texts = Array.from(
            document.querySelectorAll('a, button, [role="button"]')
          )
            .filter(visible)
            .map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim())
            .filter(Boolean);
          const sellerSignals = texts.filter((t) =>
            /オークションの編集|出品の編集|この出品を編集|取引ナビ/.test(t)
          );
          return {
            isOwner: sellerSignals.length > 0,
            sellerSignals: sellerSignals.slice(0, 3),
          };
        },
      });
      if (results[0] && results[0].result) last = results[0].result;
      if (last.isOwner) return last;
    } catch (e) {
      /* ページ準備中なら少し待って再試行する */
    }
    await remoteSleep(2000);
  }
  return last;
}

// Yahoo 再出品ページが操作可能か（＝自分の商品か）を、クリックせずに判定する。
// 決定的な結果（操作可能 / すでに再出品済み / エラー表示 / 別ページ遷移）
// 以外はページ描画待ちの可能性があるため、数回リトライする。
async function probeYahooResubmit(tabId, itemId) {
  let last = { operable: false, reason: "応答がありません" };
  for (let i = 0; i < 3; i++) {
    last = await probeYahooResubmitOnce(tabId, itemId);
    if (last.operable || last.definitive) return last;
    await remoteSleep(2000);
  }
  return last;
}

async function probeYahooResubmitOnce(tabId, itemId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [itemId],
      func: (expectedId) => {
        const url = new URL(location.href);
        if (url.origin !== "https://auctions.yahoo.co.jp") {
          return { operable: false, definitive: true, reason: "別ドメインへ遷移しました: " + url.origin };
        }
        if (!url.pathname.startsWith("/sell/jp/show/")) {
          return { operable: false, definitive: true, reason: "再出品ページではありません: " + url.pathname };
        }
        const aID = url.searchParams.get("aID");
        if (aID && aID !== expectedId) {
          return { operable: false, definitive: true, reason: "商品 ID が一致しません" };
        }
        const bodyText = String(document.body ? document.body.innerText || "" : "");
        if (/すでに再出品されています/.test(bodyText)) {
          // 所有権なしではなく「再出品の目的は達成済み」。呼び出し側で
          // 完了として扱う（所有権なしで返却するとタスクが回り続ける）。
          return { operable: false, definitive: true, alreadyRelisted: true, reason: "すでに再出品されています" };
        }
        if (/再出品できません|出品できません|存在しません|エラーが発生/.test(bodyText)) {
          return { operable: false, definitive: true, reason: "再出品できない旨の表示があります" };
        }
        const visible = (el) => {
          const s = getComputedStyle(el);
          return (
            s.display !== "none" &&
            s.visibility !== "hidden" &&
            el.getClientRects().length > 0
          );
        };
        const labels = Array.from(
          document.querySelectorAll(
            'button, input[type="submit"], input[type="button"], [role="button"]'
          )
        )
          .filter(visible)
          .map((el) =>
            String(el.innerText || el.value || "").replace(/\s+/g, " ").trim()
          )
          .filter(Boolean);
        const hasAction = labels.some((t) => /確認|出品する|再出品する/.test(t));
        return { operable: hasAction, labels: labels.slice(0, 8) };
      },
    });
    return (
      (results[0] && results[0].result) || { operable: false, reason: "応答がありません" }
    );
  } catch (e) {
    return { operable: false, reason: String((e && e.message) || e) };
  }
}

// v0.12.0: 所有権確認タスク（type=verify）。管理プログラムで手貼りした
// レコードについて、各ブラウザが「その商品は自分のものか」を実地で確かめ、
// 本人だけが /api/claims で名乗りを上げる。他人の場合は notOwner で返し、
// サーバ側で試行済みとしてこのノードには再配信されなくなる。
async function executeVerifyTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  let tabId = null;
  try {
    await setManagerConfig({
      lastStatus: "所有権確認中: " + (task.product_no || task.id),
    });
    let isOwner = false;
    let listingId = null;
    if (task.platform === "yahoo") {
      const m =
        String(task.itemUrl || "").match(/\/jp\/auction\/([a-zA-Z]?\d+)/) ||
        String(task.itemUrl || "").match(/^([a-zA-Z]?\d+)$/);
      listingId = m && m[1];
      if (!listingId) throw new Error("オークション ID を特定できませんでした");
      const tab = await chrome.tabs.create({ url: task.itemUrl, active: false });
      tabId = tab.id;
      await waitForTabComplete(tabId, 45000);
      await remoteSleep(2500);
      // 出品中オークション: 商品ページの出品者向け「オークションの編集」で判定。
      const pageProbe = await probeYahooAuctionOwnership(tabId);
      isOwner = !!pageProbe.isOwner;
      if (!isOwner) {
        // 終了済みオークション: 再出品ページが操作できれば自分のもの。
        await chrome.tabs.update(tabId, {
          url:
            "https://auctions.yahoo.co.jp/sell/jp/show/resubmit?aID=" +
            encodeURIComponent(listingId),
        });
        await waitForTabComplete(tabId, 45000);
        await remoteSleep(1800);
        const rp = await probeYahooResubmit(tabId, listingId);
        isOwner = !!(rp && rp.operable);
      }
      if (!isOwner) {
        // 最後の保険: 自分の出品中一覧に載っているか走査する。
        try {
          isOwner = await scanSellingListForItem(tabId, listingId);
        } catch (e) {
          /* 走査失敗時は未所有として扱う */
        }
      }
    } else {
      const m = String(task.itemUrl || "").match(/\/item\/(m[A-Za-z0-9]+)/);
      listingId = m && m[1];
      if (!listingId) throw new Error("商品 ID を特定できませんでした");
      const tab = await chrome.tabs.create({ url: task.itemUrl, active: false });
      tabId = tab.id;
      await waitForTabComplete(tabId, 45000);
      await remoteSleep(2500);
      const probe = await probeMercariOwnership(tabId);
      isOwner = !!probe.isOwner;
    }
    if (isOwner) {
      await managerFetch(cfg, "/api/claims", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          platform: task.platform,
          listingId,
          taskId: task.id,
        }),
      });
      await setManagerConfig({
        lastStatus: "所有権を確認しました: " + (task.product_no || listingId),
      });
    } else {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: false,
          notOwner: true,
          message: "このブラウザの商品ではありません",
        }),
      });
      await setManagerConfig({
        lastStatus: "所有権なし（確認タスク）: " + (task.product_no || listingId),
      });
    }
  } catch (e) {
    console.warn("[FurimaCopy] verify task failed", e);
    // 結果を回报しないと verify タスクが pending のまま毎分再実行
    // され続ける。失敗として確定させる (未所有の notOwner とは
    // 区別する。未所有は他ノードが引き継ぐため pending に戻る)。
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: false,
          message: "所有権確認に失敗: " + String((e && e.message) || e),
        }),
      });
    } catch (postErr) {
      console.warn("[FurimaCopy] verify failure post failed", postErr);
    }
    await setManagerConfig({
      lastStatus: "所有権確認に失敗: " + String((e && e.message) || e),
    });
  } finally {
    if (tabId) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// Yahoo!オークションの管理タスクを実行する。再出品はプラットフォーム
// 自体の再出品ページを使う（コピーはしない）: 対象の再出品ページを開き、
// バッチ再出品と同じ処理で送信まで進め、出品中一覧で確認してから
// 管理プログラムへ結果を返す。再出品は同じオークション ID のまま。
async function executeYahooManagerTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  const postResult = async (ok, listingUrl, message) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          listingUrl: listingUrl || null,
          message: message || null,
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] manager result post failed", e);
    }
    await setManagerConfig({
      lastStatus: (ok ? "完了: " : "失敗: ") + (message || task.title || task.id),
    });
  };
  let workTabId = null;
  let keepWorkTab = false;
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    await setManagerConfig({ lastStatus: "実行中: " + (task.title || task.id) });
    if (!task.autoSubmit) {
      throw new Error("自動出品が無効なタスクのため実行しませんでした");
    }
    const m =
      String(task.itemUrl || "").match(/\/jp\/auction\/([a-zA-Z]?\d+)/) ||
      String(task.itemUrl || "").match(/^([a-zA-Z]?\d+)$/);
    const itemId = m && m[1];
    if (!itemId) {
      throw new Error("タスクのオークション ID を特定できませんでした: " + (task.itemUrl || ""));
    }
    const workTab = await chrome.tabs.create({ active: true });
    workTabId = workTab.id;
    // 旧商品ページでタイトルと落札有無を取得しておく。落札者がいた
    // 終了だけが再出品で新しい ID になり、その場合は完了ページの
    // 商品ページリンクから新 ID を取る。落札者なしの終了は同一 ID で
    // 再開されるため ID の取り直し自体が不要。
    const auctionInfo = await getYahooAuctionInfo(workTabId, itemId);
    const itemTitle = auctionInfo.title;
    // v0.12.0 所有権ゲート: 再出品ページが操作できなければ他アカウントの
    // 商品とみなし、タスクを失敗にせずキューへ返却する。
    await chrome.tabs.update(workTabId, {
      url:
        "https://auctions.yahoo.co.jp/sell/jp/show/resubmit?aID=" +
        encodeURIComponent(itemId),
    });
    await waitForTabComplete(workTabId, 45000);
    await remoteSleep(1800);
    const yahooProbe = await probeYahooResubmit(workTabId, itemId);
    if (yahooProbe.alreadyRelisted) {
      // すでに再出品済み: 現在の出品は新しい ID で公開されているはず。
      // タイトルで出品中一覧を引き、現在の ID を特定して記録させる。
      // 特定できなければ旧 ID のまま完了にせず、失敗として返す。
      const liveId = await resolveYahooRelistedId(workTabId, itemId, itemTitle);
      if (liveId) {
        await postResult(
          true,
          "https://auctions.yahoo.co.jp/jp/auction/" + liveId,
          liveId !== itemId
            ? "すでに再出品済みでした（現在の出品 " + liveId + " を記録しました）"
            : "すでに再出品済みでした（このオークションは再出品されています）"
        );
      } else {
        await postResult(
          false,
          null,
          "すでに再出品済みでしたが、出品中一覧で現在の出品を特定できませんでした"
        );
      }
      return;
    }
    if (!yahooProbe.operable) {
      await releaseManagerTask(cfg, task, "not-owner");
      await setManagerConfig({
        lastStatus:
          "所有権なしのためタスクを返却しました（ヤフオク " + itemId + "）: " +
          (yahooProbe.reason || "再出品ページが操作できません"),
      });
      return;
    }
    const relistRes = await processYahooRelistItem(
      workTabId,
      {
        id: itemId,
        title: itemTitle || "",
      },
      { winnerKnown: auctionInfo.winner }
    );
    const newId = (relistRes && relistRes.listingId) || itemId;
    await postResult(
      true,
      "https://auctions.yahoo.co.jp/jp/auction/" + newId,
      newId !== itemId
        ? "ヤフオク再出品が完了しました（新 ID: " + newId + "）"
        : "ヤフオク再出品が完了しました"
    );
  } catch (e) {
    keepWorkTab = !!workTabId;
    await postResult(false, null, String((e && e.message) || e));
  } finally {
    if (workTabId && !keepWorkTab) {
      try {
        await chrome.tabs.remove(workTabId);
      } catch (e) {
        /* Tab may already be closed. */
      }
    }
    stopKeepAlive();
  }
}

// ============================================================
// 自動下架タスク（v0.12.14、Mercari は v0.12.26 で仕様変更）
// プログラムの「自動下架」スイッチが ON のレコードについて、在庫より
// 出品が多くなったときに余剰分を落とす。
//   Mercari: 出品を「一時停止」する（2026-11-22 ユーザーが仕様変更。
//            削除すると商品 ID が消え、次に売るとき辿れなくなるため。
//            停止なら ID は残り、再開もできる）。結果は paused:true で
//            返し、プログラム側は ID を保持したまま「一時停止」状態に
//            する。補充は従来どおりコピー再出品（ユーザー確定）。
//   Yahoo:   入札 0 件なら「取り消し」。入札があれば絶対に触らず、
//            hasBids で返してプログラム側で手動対応に回す。
// どちらも所有権ゲート必須・操作後の検証必須・fail-closed。
// Mercari の一時停止ボタンは編集ページ末尾にある（実ページで確認済:
// 商品ページには無い）。押した後の確認モーダルの有無は未確認のため、
// 確認ボタンが現れた場合だけ押し、成否は編集ページを開き直して
// 「再開」ボタンの出現で検証する。
// ============================================================

function delistPostResultFactory(cfg, task) {
  return async (ok, message, extra) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          listingUrl: null,
          message: message || null,
          hasBids: !!(extra && extra.hasBids),
          paused: !!(extra && extra.paused),
          closedDeleted: !!(extra && extra.closedDeleted),
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] delist result post failed", e);
    }
    await setManagerConfig({
      lastStatus: (ok ? "下架完了: " : "下架失敗: ") + (message || task.id),
    });
  };
}

async function executeMercariDelistTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  const postResult = delistPostResultFactory(cfg, task);
  let tabId = null;
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    await setManagerConfig({ lastStatus: "下架実行中: " + (task.title || task.id) });
    const itemId = (String(task.itemUrl || "").match(/(m\d+)/) || [])[1];
    if (!itemId) throw new Error("タスクの商品 ID を特定できませんでした: " + (task.itemUrl || ""));
    const tab = await chrome.tabs.create({ url: task.itemUrl, active: true });
    tabId = tab.id;
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    } catch (e) {
      /* noop */
    }
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2500);
    // 所有権ゲート（出品中ページの出品者コントロールで判定）。
    const probe = await probeMercariOwnership(tabId);
    if (!probe.isOwner) {
      await releaseManagerTask(cfg, task, "not-owner");
      await setManagerConfig({
        lastStatus: "下架をキューへ返却（所有権なし）: " + itemId,
      });
      return;
    }
    // 編集ページへ遷移する。
    const toEdit = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
          const hit = cands.find((el) =>
            /商品の編集|編集する/.test(String(el.innerText || "").replace(/\s+/g, " ").trim())
          );
          if (!hit) return false;
          hit.click();
          return true;
        },
      })
      .then((r) => !!(r[0] && r[0].result))
      .catch(() => false);
    if (!toEdit) throw new Error("編集ボタンが見つかりませんでした");
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2500);
    // 編集ページ末尾の「出品を一時停止する」を押す。既に停止中なら
    // 「出品を再開する」系のボタンに変わっているので、その場合は
    // 何もせず成功（停止済み）として返す。
    const pauseAction = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
          const texts = cands.map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim());
          const pauseHit = cands[texts.indexOf("出品を一時停止する")];
          if (pauseHit) {
            pauseHit.scrollIntoView({ block: "center" });
            pauseHit.click();
            return "clicked";
          }
          if (texts.some((t) => t.includes("再開"))) return "already";
          return "missing";
        },
      })
      .then((r) => (r[0] && r[0].result) || "missing")
      .catch(() => "missing");
    if (pauseAction === "already") {
      await postResult(true, "既に一時停止中でした: " + itemId, { paused: true });
      return;
    }
    if (pauseAction !== "clicked") throw new Error("一時停止ボタン（出品を一時停止する）が見つかりませんでした");
    await remoteSleep(1800);
    // 確認モーダルが出た場合だけ、その「一時停止する」を押す
    // （キャンセル側は絶対に押さない）。モーダルが無ければ何もしない。
    await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('button, [role="button"]')).filter(visible);
          const hit = cands.find((el) => {
            const t = String(el.innerText || "").replace(/\s+/g, " ").trim();
            return t === "一時停止する" || t === "停止する";
          });
          if (!hit) return false;
          hit.click();
          return true;
        },
      })
      .catch(() => false);
    await remoteSleep(2000);
    // 検証: 編集ページを開き直し、「再開」ボタンに変わっていて
    // 「出品を一時停止する」が消えていることを確かめる。
    await chrome.tabs.update(tabId, {
      url: "https://jp.mercari.com/sell/edit/" + encodeURIComponent(itemId),
      active: true,
    });
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2500);
    const verified = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
          const labels = cands.map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim());
          const hasResume = labels.some((t) => t.includes("再開"));
          const hasPause = labels.some((t) => t === "出品を一時停止する");
          return hasResume && !hasPause;
        },
      })
      .then((r) => !!(r[0] && r[0].result))
      .catch(() => false);
    if (!verified) throw new Error("一時停止を確認できませんでした（編集ページが停止状態になっていません）");
    await postResult(true, "出品を一時停止しました: " + itemId, { paused: true });
  } catch (e) {
    await postResult(false, String((e && e.message) || e));
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// Mercari の一時停止を解除する（再上架＝再開）。下架タスクの鏡像:
// 商品ページで所有権を確認 → 編集ページで「出品を再開する」系ボタン
// → 任意の確認モーダル → 編集ページを開き直して「出品を一時停止する」
// に戻っていることを検証する。ボタンの実文言は未確認のため、再開を
// 含むラベルを広めに拾い、検証で fail-closed にする。
async function executeMercariResumeTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  const postResult = async (ok, message) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          listingUrl: null,
          message: message || null,
          hasBids: false,
          paused: false,
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] resume result post failed", e);
    }
    await setManagerConfig({
      lastStatus: (ok ? "再上架完了: " : "再上架失敗: ") + (message || task.id),
    });
  };
  let tabId = null;
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    await setManagerConfig({ lastStatus: "再上架実行中: " + (task.title || task.id) });
    const itemId = (String(task.itemUrl || "").match(/(m\d+)/) || [])[1];
    if (!itemId) throw new Error("タスクの商品 ID を特定できませんでした: " + (task.itemUrl || ""));
    const tab = await chrome.tabs.create({ url: task.itemUrl, active: true });
    tabId = tab.id;
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    } catch (e) {
      /* noop */
    }
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2500);
    // 所有権ゲート（下架と同じ）。
    const probe = await probeMercariOwnership(tabId);
    if (!probe.isOwner) {
      await releaseManagerTask(cfg, task, "not-owner");
      await setManagerConfig({
        lastStatus: "再上架をキューへ返却（所有権なし）: " + itemId,
      });
      return;
    }
    // 編集ページへ直行する。
    await chrome.tabs.update(tabId, {
      url: "https://jp.mercari.com/sell/edit/" + encodeURIComponent(itemId),
      active: true,
    });
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2500);
    const resumeAction = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
          const texts = cands.map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim());
          if (texts.some((t) => t === "出品を一時停止する")) return "already";
          const idx = texts.findIndex((t) => t.includes("再開"));
          if (idx < 0) return "missing";
          cands[idx].scrollIntoView({ block: "center" });
          cands[idx].click();
          return "clicked";
        },
      })
      .then((r) => (r[0] && r[0].result) || "missing")
      .catch(() => "missing");
    if (resumeAction === "already") {
      await postResult(true, "既に出品中でした: " + itemId);
      return;
    }
    if (resumeAction !== "clicked") throw new Error("再開ボタンが見つかりませんでした（停止中ではない可能性）");
    await remoteSleep(1800);
    // 確認モーダルが出た場合だけ、その「再開する」を押す
    // （キャンセル側は絶対に押さない）。
    await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('button, [role="button"]')).filter(visible);
          const hit = cands.find((el) => {
            const t = String(el.innerText || "").replace(/\s+/g, " ").trim();
            return t === "再開する" || t === "出品を再開する";
          });
          if (!hit) return false;
          hit.click();
          return true;
        },
      })
      .catch(() => false);
    await remoteSleep(2000);
    // 検証: 編集ページを開き直し、「出品を一時停止する」に戻っていて
    // 「再開」ボタンが消えていることを確かめる。
    await chrome.tabs.update(tabId, {
      url: "https://jp.mercari.com/sell/edit/" + encodeURIComponent(itemId),
      active: true,
    });
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2500);
    const verified = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
          const labels = cands.map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim());
          const hasPause = labels.some((t) => t === "出品を一時停止する");
          const hasResume = labels.some((t) => t.includes("再開"));
          return hasPause && !hasResume;
        },
      })
      .then((r) => !!(r[0] && r[0].result))
      .catch(() => false);
    if (!verified) throw new Error("再開を確認できませんでした（編集ページが出品中状態になっていません）");
    await postResult(true, "出品を再開しました: " + itemId);
  } catch (e) {
    await postResult(false, String((e && e.message) || e));
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// Yahoo 商品ページから入札件数を読み取る。読めなければ null（=中止）。
async function readYahooBidCount(tabId) {
  const results = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        const scripts = Array.from(document.querySelectorAll("script"))
          .map((s) => s.textContent || "")
          .join("\n");
        let m = scripts.match(/"(?:bidCount|bids|bid_count)"\s*:\s*(\d+)/);
        if (m) return parseInt(m[1], 10);
        const text = String(document.body ? document.body.innerText || "" : "");
        m = text.match(/入札件数\s*[:：]?\s*(\d+)\s*件/);
        if (m) return parseInt(m[1], 10);
        m = text.match(/入札\s*[:：]\s*(\d+)\s*件/);
        if (m) return parseInt(m[1], 10);
        if (/入札はありません|入札履歴はありません/.test(text)) return 0;
        return null;
      },
    })
    .catch(() => null);
  const v = results && results[0] ? results[0].result : null;
  return typeof v === "number" && isFinite(v) ? v : null;
}

// Yahoo 下架の後始末 (So 分支専用、2026-12-06 ユーザー確定): 取消しが
// 確認できたら、出品終了分（落札者なし）一覧からそのオークションの行
// だけを削除する。残っていると未落札一括再出品で在庫 0 の商品まで
// 蘇ってしまうため (So の手作業の自動化)。
//  - 対象行以外は絶対に触らない: 「ページ内すべてを選択」は押さない、
//    チェックは対象行の 1 件だけ。
//  - 一覧で見つからなければリロードして再探し (最大 3 回)、それでも
//    なければ失敗として返す (ユーザーの指定ルール)。
//  - 戻り値で成否を返し、下架自体の成否とは分けて扱う (削除に失敗
//    しても下架は成功として報告し、文言で警告する)。
async function deleteYahooClosedEntry(tabId, itemId) {
  const closedUrl = "https://auctions.yahoo.co.jp/my/closed?hasWinner=0";
  const findInPage = async () => {
    const r = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: (id) => {
          const list = document.getElementById("itm") || document;
          for (const link of list.querySelectorAll('a[href*="/sell/jp/show/resubmit"]')) {
            let u;
            try {
              u = new URL(link.href, location.href);
            } catch (e) {
              continue;
            }
            if (u.searchParams.get("aID") === id) return true;
          }
          return false;
        },
        args: [itemId],
      })
      .catch(() => null);
    return !!(r && r[0] && r[0].result);
  };
  await chrome.tabs.update(tabId, { url: closedUrl, active: true });
  await waitForTabComplete(tabId, 45000);
  await remoteSleep(1800);
  let found = await findInPage();
  for (let reload = 0; !found && reload < 3; reload++) {
    await chrome.tabs.reload(tabId);
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(1500);
    found = await findInPage();
  }
  if (!found) {
    return { ok: false, reason: "終了分一覧で見つかりませんでした（更新3回）" };
  }
  // 対象行だけチェック → 一括削除ボタンが有効になるまで待って押す。
  const acted = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: async (id) => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const list = document.getElementById("itm") || document;
        let row = null;
        for (const link of list.querySelectorAll('a[href*="/sell/jp/show/resubmit"]')) {
          let u;
          try {
            u = new URL(link.href, location.href);
          } catch (e) {
            continue;
          }
          if (u.searchParams.get("aID") === id) {
            row = link.closest("li, tr, [role='row']") || link.parentElement;
            break;
          }
        }
        if (!row) return "norow";
        const box = row.querySelector('input[type="checkbox"]');
        if (!box) return "nocheckbox";
        if (!box.checked) {
          box.click();
          if (!box.checked) {
            const lab =
              box.closest("label") ||
              (box.id ? document.querySelector('label[for="' + box.id + '"]') : null);
            if (lab) lab.click();
          }
        }
        if (!box.checked) return "unchecked";
        for (let i = 0; i < 10; i++) {
          const btns = Array.from(
            document.querySelectorAll('button, input[type="button"], input[type="submit"]')
          );
          const btn = btns.find(
            (el) =>
              String(el.innerText || el.value || "").replace(/\s+/g, " ").trim() ===
              "選択した項目を削除"
          );
          if (btn && !btn.disabled && btn.getAttribute("aria-disabled") !== "true") {
            btn.click();
            return "clicked";
          }
          await sleep(400);
        }
        return "nodeletebtn";
      },
      args: [itemId],
    })
    .then((r) => (r[0] && r[0].result) || "error")
    .catch(() => "error");
  if (acted !== "clicked") {
    const reasons = {
      norow: "対象の行が見つかりませんでした",
      nocheckbox: "行のチェックボックスが見つかりませんでした",
      unchecked: "チェックを入れられませんでした",
      nodeletebtn: "「選択した項目を削除」ボタンが有効になりませんでした",
      error: "削除操作に失敗しました",
    };
    return { ok: false, reason: reasons[acted] || reasons.error };
  }
  // 実ページ確認 (2026-12-06、ユーザーの実演で確定): 事前の確認
  // ダイアログは無い。削除ボタンを押すと即削除され、完了モーダル
  // 「選択した項目を削除しました」が出る (OK で閉じる)。このモーダル
  // の出現が削除受理の合図 — Yahoo 自身が「反映に時間がかかることが
  // あります」と案内するため、一覧への即時反映は保証されず、再読込
  // チェックを主判定には使わない (ユーザーの指定でもある)。
  const completed = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: async () => {
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        const visible = (el) => {
          const st = getComputedStyle(el);
          return st.display !== "none" && st.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        for (let i = 0; i < 15; i++) {
          const head = Array.from(document.querySelectorAll("h2")).find(
            (el) =>
              visible(el) &&
              String(el.textContent || "").replace(/\s+/g, " ").trim() ===
                "選択した項目を削除しました"
          );
          if (head) {
            const dlg = head.closest("dialog, [role='dialog']") || document;
            const ok = Array.from(dlg.querySelectorAll("button")).find(
              (el) =>
                visible(el) &&
                String(el.innerText || "").replace(/\s+/g, " ").trim() === "OK"
            );
            if (ok) ok.click();
            return true;
          }
          await sleep(400);
        }
        return false;
      },
    })
    .then((r) => !!(r[0] && r[0].result))
    .catch(() => false);
  if (completed) return { ok: true };
  // 完了モーダルが出なかった場合の予備判定: 一覧を開き直して対象 ID
  // が消えているかで判断する。
  await remoteSleep(1200);
  await chrome.tabs.reload(tabId);
  await waitForTabComplete(tabId, 45000);
  await remoteSleep(1500);
  if (await findInPage()) {
    return {
      ok: false,
      reason: "削除を確認できませんでした（完了モーダルも出ず、一覧にも残っています）",
    };
  }
  return { ok: true };
}

// 終了分（落札者なし）一覧に itemId が現れるまでポーリングする。
// 取消しの成否の正面の証拠はこちらの出現であり、出品中一覧の
// 残存表示は当てにしない (2026-12-06 の誤報の教訓)。
async function waitForYahooClosedEntry(tabId, itemId, timeoutMs) {
  const closedUrl = "https://auctions.yahoo.co.jp/my/closed?hasWinner=0";
  const findInPage = async () => {
    const r = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: (id) => {
          const list = document.getElementById("itm") || document;
          for (const link of list.querySelectorAll('a[href*="/sell/jp/show/resubmit"]')) {
            let u;
            try {
              u = new URL(link.href, location.href);
            } catch (e) {
              continue;
            }
            if (u.searchParams.get("aID") === id) return true;
          }
          return false;
        },
        args: [itemId],
      })
      .catch(() => null);
    return !!(r && r[0] && r[0].result);
  };
  await chrome.tabs.update(tabId, { url: closedUrl, active: true });
  await waitForTabComplete(tabId, 45000);
  await remoteSleep(1500);
  const deadline = Date.now() + (timeoutMs || 60000);
  for (;;) {
    if (await findInPage()) return true;
    if (Date.now() >= deadline) return false;
    await chrome.tabs.reload(tabId);
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(1500);
  }
}

async function executeYahooDelistTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  const postResult = delistPostResultFactory(cfg, task);
  let tabId = null;
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    await setManagerConfig({ lastStatus: "下架実行中: " + (task.title || task.id) });
    const m =
      String(task.itemUrl || "").match(/\/jp\/auction\/([a-zA-Z]?\d+)/) ||
      String(task.itemUrl || "").match(/^([a-zA-Z]?\d+)$/);
    const itemId = m && m[1];
    if (!itemId) throw new Error("タスクのオークション ID を特定できませんでした: " + (task.itemUrl || ""));
    const tab = await chrome.tabs.create({ url: "about:blank", active: true });
    tabId = tab.id;
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    } catch (e) {
      /* noop */
    }
    // 自己回復: 既に終了分（落札者なし）に載っていれば取消しは成立
    // 済みなので、取消し導線には入らず終了分の削除だけ行って成功に
    // する (前回実行で取消しは成立したのに検証で失敗した場合の回収)。
    // 別ノード (別アカウント) の終了分に同じ ID は存在しないため、
    // 所有権ゲートより前に置いても誤爆しない。
    const alreadyClosed = await waitForYahooClosedEntry(tabId, itemId, 20000);
    if (alreadyClosed) {
      const del = await deleteYahooClosedEntry(tabId, itemId).catch((e) => ({
        ok: false,
        reason: String((e && e.message) || e),
      }));
      if (del.ok) {
        await postResult(true, "既に取消し済みでした: " + itemId + "（終了分から削除済み）", {
          closedDeleted: true,
        });
      } else {
        await postResult(
          true,
          "既に取消し済みでした: " + itemId + "（終了分の削除に失敗: " + del.reason + "）"
        );
      }
      return;
    }
    await chrome.tabs.update(tabId, { url: task.itemUrl, active: true });
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(2000);
    // 所有権ゲート: 商品ページの出品者信号 → 出品中一覧の在席確認。
    const probe = await probeYahooAuctionOwnership(tabId);
    if (!probe.isOwner) {
      const inList = await scanSellingListForItem(tabId, itemId);
      if (!inList) {
        await releaseManagerTask(cfg, task, "not-owner");
        await setManagerConfig({
          lastStatus: "下架をキューへ返却（所有権なし）: " + itemId,
        });
        return;
      }
      await chrome.tabs.update(tabId, { url: task.itemUrl, active: true });
      await waitForTabComplete(tabId, 45000);
      await remoteSleep(1500);
    }
    // 入札チェック: 1件でもあれば絶対に触らない。読めなくても触らない。
    const bids = await readYahooBidCount(tabId);
    if (bids === null) {
      throw new Error("入札件数を確認できなかったため、取消しを中止しました");
    }
    if (bids > 0) {
      await postResult(
        false,
        "入札が " + bids + " 件あるため自動取消しを中止しました（手動対応に回します）",
        { hasBids: true }
      );
      return;
    }
    // 取消し導線: 商品ページ上の「取り消し」系コントロールを探す。
    const cancelClicked = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
          const hit = cands.find((el) => {
            const t = String(el.innerText || "").replace(/\s+/g, " ").trim();
            return /出品の取り消し|出品を取り消す|この出品を取り消す|オークションの取り消し/.test(t);
          });
          if (!hit) return false;
          hit.click();
          return true;
        },
      })
      .then((r) => !!(r[0] && r[0].result))
      .catch(() => false);
    if (!cancelClicked) {
      throw new Error("取り消しボタンが見つかりませんでした（導線は実機確認で詰めます）");
    }
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(1800);
    // 確認モーダル（実機 2026-11-23、ユーザー提示）: 「オークションの
    // 取り消し」モーダルでは「オプション利用料等の説明を確認した」に
    // チェックを入れるまで「出品を取り消す」が無効（グレー）のまま。
    // 旧実装は無効なボタンを押して成功扱いにし、検証で失敗していた
    // （＝マネージャ側の「取消しを確認できませんでした」の正体）。
    // チェック → 有効化を待って押す、の順。キャンセル系は絶対に押さない。
    const feeState = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const labels = Array.from(document.querySelectorAll("label")).filter(visible);
          const lab = labels.find((el) =>
            String(el.innerText || "").includes("オプション利用料等の説明を確認した")
          );
          let box = null;
          if (lab) {
            box = lab.querySelector('input[type="checkbox"]');
            if (!box && lab.htmlFor) box = document.getElementById(lab.htmlFor);
          }
          if (!box) {
            box =
              Array.from(document.querySelectorAll('input[type="checkbox"]'))
                .filter(visible)
                .find((el) => {
                  const row = el.closest("label, div, p, li");
                  return (
                    row &&
                    String(row.innerText || "").includes("オプション利用料等の説明を確認した")
                  );
                }) || null;
          }
          if (!box) return "notfound";
          if (!box.checked) {
            box.click();
            if (!box.checked && lab) lab.click();
          }
          return box.checked ? "checked" : "unchecked";
        },
      })
      .then((r) => (r[0] && r[0].result) || "notfound")
      .catch(() => "notfound");
    if (feeState === "unchecked") {
      throw new Error("オプション利用料の確認チェックを入れられませんでした");
    }
    // 「出品を取り消す」が有効になるまで待って押す（最大 ~6 秒ポーリング）。
    let confirmed = false;
    for (let attempt = 0; attempt < 8 && !confirmed; attempt++) {
      confirmed = await chrome.scripting
        .executeScript({
          target: { tabId },
          func: () => {
            const visible = (el) => {
              const s = getComputedStyle(el);
              return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
            };
            const cands = Array.from(
              document.querySelectorAll('button, a, [role="button"], input[type="submit"]')
            ).filter(visible);
            const hit = cands.find((el) => {
              const t = String(el.innerText || el.value || "").replace(/\s+/g, " ").trim();
              if (/キャンセル|やめる|戻る|取り消さない/.test(t)) return false;
              return /^(取り消しする|出品を取り消す|取り消す|この出品を取り消す)$/.test(t);
            });
            if (!hit) return false;
            if (hit.disabled || hit.getAttribute("aria-disabled") === "true") return false;
            hit.click();
            return true;
          },
        })
        .then((r) => !!(r[0] && r[0].result))
        .catch(() => false);
      if (!confirmed) await remoteSleep(800);
    }
    if (!confirmed) throw new Error("取り消しの確認ボタンが見つからないか、有効になりませんでした");
    await remoteSleep(2500);
    // 検証は出品中一覧ではなく終了分（落札者なし）で行う。取消しが
    // 成立すれば必ず終了分に現れるのが正面の証拠で、出品中一覧は
    // 反映が遅れて残って見えることがある (2026-12-06 実測: A110 の
    // o1252099813 で 2 回とも取消し自体は成功していたのに、出品中
    // 一覧の残存表示で失敗と誤報した。ユーザーの指摘どおり)。
    // 最大 ~90 秒ポーリングして待つ。
    const appeared = await waitForYahooClosedEntry(tabId, itemId, 90000);
    if (!appeared) {
      // 終了分に現れなければ手動確認に回す。出品中一覧へは戻らない
      // (2026-12-06 ユーザー指示: 件数が多いと全ページ走査に時間が
      // かかりすぎる。取消しの成否は終了分だけで判定する)。
      throw new Error("取消しを確認できませんでした（終了分一覧に現れませんでした。手動で確認してください）");
    }
    // 後始末: 終了分（落札者なし）一覧からこの行を削除する。失敗しても
    // 下架自体は成功として報告し、文言で警告する (手動削除に回す)。
    const del = await deleteYahooClosedEntry(tabId, itemId).catch((e) => ({
      ok: false,
      reason: String((e && e.message) || e),
    }));
    if (del.ok) {
      await postResult(true, "出品を取り消しました: " + itemId + "（終了分から削除済み）", {
        closedDeleted: true,
      });
    } else {
      await postResult(
        true,
        "出品を取り消しました: " + itemId + "（終了分の削除に失敗: " + del.reason + "）"
      );
    }
  } catch (e) {
    await postResult(false, String((e && e.message) || e));
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// ---- 同梱拡張の自動更新（v0.12.30） --------------------------------------
// 管理プログラム（v0.2.18+）は同梱した拡張を実フォルダへ配置し、ポーリング
// 応答の extVersion で「配置済みの版」を知らせる。自版より新しく、かつ
// タスク実行・リモート指令・再出品・スキャン・画像取込のどれも動いて
// いないときだけ chrome.runtime.reload() で読み直す（開いている出品
// フォームのタブは従来どおりページ更新まで旧スクリプトのまま）。
// 読み直しても版が上がらない場合に備え、同一版への試行は 10 分間隔で
// 最大 3 回まで（chrome.storage.local に記録し、SW 再起動をまたぐ）。
function compareVersions(a, b) {
  const pa = String(a || "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

const EXT_UPDATE_KEY = "fcExtAutoUpdate";

async function maybeAutoUpdateExtension(serverVersion) {
  try {
    if (!serverVersion) return;
    // ポップアップで「配置済みの版」を表示できるよう、最後に見た版を残す。
    await chrome.storage.local.set({ fcMgrExtVersion: serverVersion });
    const own = chrome.runtime.getManifest().version;
    if (compareVersions(serverVersion, own) <= 0) return;
    if (
      pageWorkOwner ||
      managerRunning ||
      yahooRelistRun ||
      soldScanRunning ||
      yahooScanRunning ||
      imageFetchInFlight > 0 ||
      Date.now() - lastImageFetchAt < 60 * 1000
    ) {
      return; // 仕事中は読み直さない。次回ポーリングで再挑戦する
    }
    const res = await chrome.storage.local.get(EXT_UPDATE_KEY);
    const st = res[EXT_UPDATE_KEY] || {};
    const now = Date.now();
    const sameTarget = st.target === serverVersion;
    if (sameTarget) {
      if ((st.attempts || 0) >= 3) return;
      if (now - (st.lastAt || 0) < 10 * 60 * 1000) return;
    }
    await chrome.storage.local.set({
      [EXT_UPDATE_KEY]: {
        target: serverVersion,
        attempts: sameTarget ? (st.attempts || 0) + 1 : 1,
        lastAt: now,
      },
    });
    await setManagerConfig({
      lastStatus: "拡張を自動更新します: v" + own + " → v" + serverVersion,
    });
    console.log("[FurimaCopy] auto-updating extension", own, "->", serverVersion);
    chrome.runtime.reload();
  } catch (e) {
    console.warn("[FurimaCopy] auto-update check failed", e);
  }
}

// 実行中タスクの永続印 (v0.1.62)。service worker が再起動しても
// 「自分が実行中だったタスク」を思い出せるように storage に残す。
const FC_RUNNING_TASK_KEY = "fcRunningTask";

async function setRunningTaskMark(task) {
  try {
    await chrome.storage.local.set({
      [FC_RUNNING_TASK_KEY]: {
        taskId: task.id,
        type: task.type,
        platform: task.platform,
        startedAt: Date.now(),
      },
    });
  } catch (e) { /* noop */ }
}

async function clearRunningTaskMark(taskId) {
  try {
    const st = await chrome.storage.local.get(FC_RUNNING_TASK_KEY);
    const mark = st[FC_RUNNING_TASK_KEY];
    if (mark && mark.taskId === taskId) {
      await chrome.storage.local.remove(FC_RUNNING_TASK_KEY);
    }
  } catch (e) { /* noop */ }
}

async function postTaskFailure(cfg, task, message) {
  try {
    await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ok: false, listingUrl: null, message }),
    });
  } catch (e) {
    console.warn("[FurimaCopy] task failure post failed", e);
  }
}

async function dispatchManagerTask(cfg, task) {
  if (task.type === "verify") await executeVerifyTask(cfg, task);
  else if (task.type === "healthscan") await executeHealthScanTask(cfg, task);
  else if (task.type === "codescan") await executeCodeScanTask(cfg, task);
  else if (task.type === "price") await executePriceTask(cfg, task);
  else if (task.type === "resume") await executeMercariResumeTask(cfg, task);
  else if (task.type === "delist" && task.platform === "yahoo")
    await executeYahooDelistTask(cfg, task);
  else if (task.type === "delist") await executeMercariDelistTask(cfg, task);
  // 別アカウントへのコピー出品 (copyMode) は Yahoo でも再出品
  // (システムの再出品) ではなくコピー経路で実行する。再出品は
  // 元アカウントの終了オークションを操作するので、他アカウント
  // のブラウザでは所有権なしで必ず失敗する。
  else if (task.platform === "yahoo" && task.type === "relist" && task.copyMode)
    await executeManagerTask(cfg, task);
  else if (task.platform === "yahoo") await executeYahooManagerTask(cfg, task);
  else await executeManagerTask(cfg, task);
}

// service worker 再起動後の接管 (v0.1.62)。管理器側で自分名義の
// running タスクが残っていたら、新規 claim より先に片付ける:
// - relist/listing (コピー経路): 提交フローは内容スクリプト側で
//   続いているため、レポート待ちを再開する。
// - Yahoo システム再出品: 再出品ページの probe が自己回復する
//   (済んでいれば成功として拾い、未実施ならそのまま実行する)。
// - price/delist/resume/scan: 実行文脈は SW 自身にあったため
//   再開不能。失敗として返し、再実行に回す (いずれも再実行安全)。
// - ローカルに実行印が無い running (storage 消失等): 状態を
//   信頼できないため失敗として清場する。
async function takeoverRunningTask(cfg) {
  let runningData;
  try {
    runningData = await managerFetch(cfg, "/api/tasks?status=running");
  } catch (e) {
    return false;
  }
  const myId = await getNodeId();
  const mine = (runningData.tasks || []).filter(
    (t) => (t.claimedBy || null) === (myId || null)
  );
  let mark = null;
  try {
    const st = await chrome.storage.local.get(FC_RUNNING_TASK_KEY);
    mark = st[FC_RUNNING_TASK_KEY] || null;
  } catch (e) { /* noop */ }
  if (!mine.length) {
    if (mark) await clearRunningTaskMark(mark.taskId);
    return false;
  }
  // ページ作業ロックは呼び出し側 pollManagerTasks が保持している。
  await ensureWorkWindowVisible();
  try {
    for (const task of mine) {
      const isMarked = !!(mark && mark.taskId === task.id);
      if (!isMarked) {
        // claim 直後 (マーク書込み直後) の競合で誤殺しないよう、
        // claim から 60 秒以内の未マークは次回ポーリングへ回す。
        const claimedMs = Date.parse(task.claimedAt || "");
        if (claimedMs && Date.now() - claimedMs < 60 * 1000) continue;
        await postTaskFailure(
          cfg,
          task,
          "拡張の再起動により実行状態を引き継げなかったため失敗にしました。再実行してください。"
        );
        continue;
      }
      const startedAt =
        Number(mark.startedAt) || Date.parse(task.claimedAt || "") || Date.now();
      if (task.type === "relist" || task.type === "listing") {
        if (task.platform === "yahoo" && task.type === "relist" && !task.copyMode) {
          await executeYahooManagerTask(cfg, task);
        } else {
          await resumeManagerTaskOutcome(cfg, task, startedAt);
        }
      } else {
        await postTaskFailure(
          cfg,
          task,
          "拡張の再起動により中断しました。再実行してください。"
        );
      }
      await clearRunningTaskMark(task.id);
    }
  } catch (e) {
    console.warn("[FurimaCopy] takeover failed", e);
  }
  return true;
}

async function pollManagerTasks(why) {
  // ページ作業ロックを await より前に同期的に取る。同ノードで
  // タスクが 2 件並走したり、タスク実行中にスキャンがページを
  // 開いたりしないための要。ロックはタスクが成功/失敗で終わる
  // まで解放されない。取れなければ (スキャン中等) 今輪は休む。
  if (!acquirePageWork("manager")) return;
  managerRunning = true;
  let extVersion = null;
  try {
    const cfg = await getManagerConfig();
    if (!cfg.enabled) return;
    // 再起動後に残った自分の running タスクを先に片付ける。
    await takeoverRunningTask(cfg);
    let data;
    try {
      data = await managerFetch(cfg, "/api/tasks?status=pending");
      const patch = { lastPollAt: new Date().toISOString() };
      if (data.node) {
        patch.nodeId = data.node.id || null;
        patch.nodeName = data.node.name || null;
      }
      await setManagerConfig(patch);
    } catch (e) {
      await setManagerConfig({
        lastStatus: "接続できません（プログラム未起動？）",
      });
      return;
    }
    extVersion = data.extVersion || null;
    const task = (data.tasks || []).find(
      (t) => t.platform === "mercari" || t.platform === "yahoo"
    );
    if (!task) {
      await setManagerConfig({ lastStatus: "待機中（タスクなし） " + (why || "") });
      return;
    }
    // claim はここで集中処理する (v0.1.62)。各 execute* 内で claim
    // すると、409 (ノード忙碌/同時実行上限) が例外経路で「失敗」と
    // して回报され、実行前のタスクを誤殺する。409 は静かに次回へ。
    // 実行中マークは claim の前に書く: claim 後に書くと、その隙に
    // SW が再起動した場合「running なのにマークなし」となり、
    // 接管が実行中タスクを誤って失敗にしかねない。claim 失敗時は
    // マークを取り消す。
    if (task.type !== "verify") {
      await setRunningTaskMark(task);
      try {
        await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/claim", {
          method: "POST",
        });
      } catch (e) {
        await clearRunningTaskMark(task.id);
        if (e && e.status === 409) {
          await setManagerConfig({ lastStatus: "待機中（他タスク実行中） " + (why || "") });
          return;
        }
        console.warn("[FurimaCopy] claim failed", e);
        return;
      }
    }
    await ensureWorkWindowVisible();
    try {
      await dispatchManagerTask(cfg, task);
    } catch (e) {
      console.warn("[FurimaCopy] manager task failed", e);
    } finally {
      if (task.type !== "verify") await clearRunningTaskMark(task.id);
    }
  } finally {
    managerRunning = false;
    releasePageWork("manager");
    // 自動更新の判定はロック解放後に行う (実行中は読み直さない)。
    // finally 内で呼ぶこと: タスクなし・接続失敗・claim 失敗の早期
    // return でも必ず通る。関数末尾に置くと空き輪詢では到達せず、
    // 拡張が永遠に自更新しなかった (2027-01-02)。
    if (extVersion) await maybeAutoUpdateExtension(extVersion);
  }
}

function makeManagerTaskPostResult(cfg, task) {
  return async (ok, listingUrl, message, actualPrice) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          listingUrl: listingUrl || null,
          message: message || null,
          // 検証済み実価格 (v0.1.62)。Mercari のみ送る (Yahoo は
          // 開始価格/即決価格の意味が未定のため本輪では送らない)。
          actualPrice:
            actualPrice != null &&
            Number.isFinite(Number(actualPrice)) &&
            Number(actualPrice) > 0
              ? Math.round(Number(actualPrice))
              : null,
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] manager result post failed", e);
    }
    await setManagerConfig({
      lastStatus:
        (ok ? "完了: " : "失敗: ") + (message || task.title || task.id),
    });
  };
}

// 入力レポート →（autoSubmit 時）送信レポートを待ち、判定して回报
// する。通常実行と service worker 再起動後の接管で共用する。
// レポートは taskId 一致のものだけを本タスクの結果として受ける
// (Yahoo も v0.1.62 から taskId 必須。手動入力のレポートは
// taskId を持たないため混ざらない)。
async function awaitManagerTaskOutcome(cfg, task, startedAt, postResult, actualPriceHint) {
  const windowMs = (task.platform === "yahoo" ? 8 : 4) * 60 * 1000;
  const deadline = startedAt + windowMs;
  let fillReport = null;
  let submitReport = null;
  while (true) {
    const st = await chrome.storage.local.get([
      "lastFillReport",
      "lastSubmitReport",
    ]);
    if (
      st.lastFillReport &&
      st.lastFillReport.at > startedAt &&
      st.lastFillReport.taskId === task.id
    ) {
      fillReport = st.lastFillReport;
    }
    if (
      st.lastSubmitReport &&
      st.lastSubmitReport.at > startedAt &&
      st.lastSubmitReport.taskId === task.id
    ) {
      submitReport = st.lastSubmitReport;
      break;
    }
    if (fillReport && !task.autoSubmit) break;
    if (Date.now() >= deadline) break;
    await remoteSleep(2000);
  }

  const manualSummary = fillReport
    ? (fillReport.lines || [])
        .filter((l) => l.status !== "ok" && !(l.label || "").includes("送信前確認"))
        .map((l) => l.label + (l.note ? ": " + l.note : ""))
        .join(" / ")
    : "";

  if (task.autoSubmit) {
    if (!submitReport) {
      await postResult(false, null, "出品結果を確認できませんでした（タイムアウト）");
      return { ok: false };
    }
    await postResult(
      !!submitReport.ok,
      submitReport.listingUrl || null,
      [
        submitReport.message || (submitReport.ok ? "出品しました" : "出品失敗"),
        manualSummary ? "要確認: " + manualSummary : "",
      ]
        .filter(Boolean)
        .join(" "),
      submitReport.ok ? actualPriceHint : null
    );
    return { ok: !!submitReport.ok };
  }
  if (!fillReport) {
    await postResult(false, null, "入力結果を確認できませんでした（タイムアウト）");
    return { ok: false };
  }
  await postResult(
    true,
    null,
    "入力完了（自動出品 OFF）" + (manualSummary ? " 手動項目: " + manualSummary : ""),
    actualPriceHint
  );
  return { ok: true };
}

// 再起動接管: コピー経路タスクの結果待ちを再開する。
async function resumeManagerTaskOutcome(cfg, task, startedAt) {
  const stopKeepAlive = startKeepAlive();
  try {
    const postResult = makeManagerTaskPostResult(cfg, task);
    let actualPriceHint = null;
    if (task.platform === "mercari") {
      if (task.type === "listing" && task.price != null && Number(task.price) > 0) {
        actualPriceHint = Math.round(Number(task.price));
      } else {
        try {
          const st = await chrome.storage.local.get("copyData");
          const cd = st.copyData;
          if (
            cd &&
            cd.managerTask &&
            cd.managerTask.id === task.id &&
            cd.price != null &&
            Number(cd.price) > 0
          ) {
            actualPriceHint = Math.round(Number(cd.price));
          }
        } catch (e) { /* noop */ }
      }
    }
    await setManagerConfig({
      lastStatus: "実行中（再開）: " + (task.title || task.id),
    });
    await awaitManagerTaskOutcome(cfg, task, startedAt, postResult, actualPriceHint);
  } finally {
    stopKeepAlive();
  }
}

async function executeManagerTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  const startedAt = Date.now();
  const base = String(cfg.baseUrl || "").replace(/\/$/, "");
  const postResult = makeManagerTaskPostResult(cfg, task);
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。

    let expectedSourceItemId = null;
    let copiedPrice = null;
    if (task.type === "relist") {
      // ---- 再出品タスク: 参照商品ページを開き、通常のコピーで staging ----
      // タイトル・説明・価格・画像はすべて参照商品からコピーする
      // （管理プログラムのローカル画像は使わない）。
      const isYahoo = task.platform === "yahoo";
      const idRe = isYahoo ? /\/auction\/([a-zA-Z]?\d+)/ : /\/item\/(m[A-Za-z0-9]+)/;
      const urlRe = isYahoo
        ? /^https:\/\/auctions\.yahoo\.co\.jp\/jp\/auction\/[a-zA-Z]?\d+/
        : /^https:\/\/jp\.mercari\.com\/item\/[A-Za-z0-9]+/;
      if (!urlRe.test(task.itemUrl || "")) {
        throw new Error("参照商品の URL が不正です: " + (task.itemUrl || ""));
      }
      const itemTab = await chrome.tabs.create({
        url: task.itemUrl,
        active: true,
      });
      try {
        await chrome.tabs.update(itemTab.id, { autoDiscardable: false });
      } catch (e) {
        /* noop */
      }
      await waitForTabComplete(itemTab.id, 45000);
      await remoteSleep(3000); // SPA の描画待ち
      // v0.12.0 所有権ゲート: 出品者向けコントロールが見えなければ
      // 他アカウントの商品とみなし、タスクを失敗にせずキューへ返却する。
      // ただし別アカウントへのコピー出品 (copyMode) では参照元は
      // 他アカウントの公開商品が正解なので、ゲートを掛けない
      // (掛けると永遠にキューへ返却されて失敗する)。
      if (!isYahoo && !task.copyMode) {
        const ownProbe = await probeMercariOwnership(itemTab.id);
        if (!ownProbe.isOwner) {
          try {
            await chrome.tabs.remove(itemTab.id);
          } catch (e) {
            /* noop */
          }
          await releaseManagerTask(cfg, task, "not-owner");
          await setManagerConfig({
            lastStatus:
              "所有権なしのためタスクを返却しました（メルカリ " +
              (task.product_no || task.id) +
              "）",
          });
          return;
        }
      }
      const copyRes = await sendToTabWithRetry(
        itemTab.id,
        { type: "FurimaRemoteCopy" },
        20,
        3000
      );
      if (!copyRes || !copyRes.ok) {
        throw new Error(
          "参照商品の読み取り失敗: " +
            ((copyRes && copyRes.error) || "不明なエラー")
        );
      }
      // コピー元商品ページの実価格。Mercari の成功時に actualPrice
      // として管理器へ返し、記録価格を実価格で上書きさせる。
      copiedPrice =
        copyRes.summary && copyRes.summary.price != null
          ? Number(copyRes.summary.price)
          : null;
      const expectedSourceId = String(task.itemUrl || "").match(idRe) || [];
      expectedSourceItemId = expectedSourceId[1] || null;
      let copiedSourceId = null;
      let sourceMismatch = !expectedSourceId[1];
      if (!isYahoo) {
        copiedSourceId =
          copyRes.summary &&
          String(copyRes.summary.sourceUrl || "").match(idRe);
        sourceMismatch =
          sourceMismatch || !copiedSourceId || copiedSourceId[1] !== expectedSourceId[1];
      }
      try {
        await chrome.tabs.remove(itemTab.id);
      } catch (e) {
        /* noop */
      }
      if (sourceMismatch) {
        throw new Error(
          "参照商品 ID が一致しません（指定: " +
            (expectedSourceId[1] || "不明") +
            "、読み取り: " +
            ((copiedSourceId && copiedSourceId[1]) || "不明") +
            "）。出品を中止しました。"
        );
      }
      // 管理プログラムの商品番号を管理Noとして付け、タスク由来である
      // ことを copyData に印す（filler の表示と送信ガードが参照する）。
      const st = await chrome.storage.local.get("copyData");
      const cd = st.copyData || {};
      if (isYahoo) {
        // Yahoo のリモートコピーは summary に URL を含まないので、
        // 保存された copyData の sourceUrl で参照元を検証する。
        const copiedId = String(cd.sourceUrl || "").match(idRe);
        if (!copiedId || copiedId[1] !== expectedSourceItemId) {
          throw new Error(
            "参照商品 ID が一致しません（指定: " +
              (expectedSourceItemId || "不明") +
              "、読み取り: " +
              ((copiedId && copiedId[1]) || "不明") +
              "）。出品を中止しました。"
          );
        }
      }
      cd.inventoryCode = task.product_no || null;
      cd.managerTask = {
        id: task.id,
        autoSubmit: !!task.autoSubmit,
        sourceItemId: expectedSourceItemId,
        productNo: task.product_no || null,
      };
      await chrome.storage.local.set({ copyData: cd });
    } else {
    // ---- staging: copyData / copyImages を通常のコピーと同じ形で作る ----
    const sourceUrl = "manager://task/" + task.id;
    const imageUrls = (task.images || []).map(
      (p) => base + "/api/image?path=" + encodeURIComponent(p)
    );
    await chrome.storage.local.set({
      copyData: {
        source: task.platform,
        sourceUrl,
        title: task.title || null,
        description: task.description || null,
        price: task.price != null ? task.price : null,
        imageUrls,
        conditionText: task.conditionText || null,
        categoryText: task.categoryText || null,
        shippingText: task.shippingText || null,
        inventoryCode: task.product_no || null,
        managerTask: {
          id: task.id,
          autoSubmit: !!task.autoSubmit,
          sourceItemId: null,
          productNo: task.product_no || null,
        },
        copiedAt: new Date().toISOString(),
      },
    });
    const items = [];
    for (const u of imageUrls) {
      try {
        const r = await fetch(u, {
          headers: { "x-fc-token": cfg.token || "", "x-fc-node": await getNodeId() },
        });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const buf = await r.arrayBuffer();
        items.push({
          key: u,
          base64: arrayBufferToBase64(buf),
          type: r.headers.get("content-type") || "image/jpeg",
          via: "manager",
          capturedUrl: u,
        });
      } catch (e) {
        items.push({ key: u, base64: null, type: null, via: null, capturedUrl: null });
      }
    }
    await chrome.storage.local.set({
      copyImages: { sourceUrl, at: new Date().toISOString(), items },
    });
    }

    // ---- 出品ページを開いて自動入力（タスク指定時は出品まで） ----
    const managerFillRequest = {
      managerTaskId: task.id,
      autoSubmit: !!task.autoSubmit,
      productNo: task.product_no || null,
      sourceItemId: expectedSourceItemId,
    };
    // Mercari/Yahoo ともタブ宛メッセージで直接指示する (v0.1.62)。
    // 旧来の Yahoo 向け storage 放送 (autoFillRequest) は、残留した
    // 出品ページが他タスクの要求を横取りする競合面があったため廃止。
    // 手動コピーの autoFillRequest (managerTaskId なし) は従来通り
    // lib/fill.js の watcher が処理する。
    const directDispatch = task.platform === "mercari" || task.platform === "yahoo";
    if (!directDispatch) {
      await chrome.storage.local.set({
        autoFillRequest: {
          target: task.platform,
          at: Date.now(),
          status: "ready",
          ...managerFillRequest,
        },
      });
    }
    const tab = await chrome.tabs.create({
      url: MANAGER_SELL_URLS[task.platform],
      active: true,
    });
    try {
      await chrome.tabs.update(tab.id, { autoDiscardable: false });
    } catch (e) {
      /* noop */
    }
    if (directDispatch) {
      const platformLabel = task.platform === "yahoo" ? "Yahoo" : "Mercari";
      const loaded = await waitForTabComplete(tab.id, 45000);
      if (!loaded) throw new Error(platformLabel + " 出品ページの読み込みがタイムアウトしました");
      const fillRes = await sendToTabWithRetry(
        tab.id,
        { type: "FurimaManagerAutoFill", request: managerFillRequest },
        15,
        1000
      );
      if (!fillRes || !fillRes.ok) {
        throw new Error(
          platformLabel + " 出品ページの自動入力を開始できませんでした: " +
            ((fillRes && fillRes.error) || "不明なエラー")
        );
      }
    }

    // ---- 結果待ち: 入力レポート →（autoSubmit 時）送信レポート ----
    // Yahoo のコピー出品はカテゴリ往復 + 送信確認で時間がかかる。
    const actualPriceHint =
      task.platform === "mercari"
        ? task.type === "relist"
          ? copiedPrice != null && Number.isFinite(copiedPrice) && copiedPrice > 0
            ? Math.round(copiedPrice)
            : null
          : task.price != null && Number(task.price) > 0
            ? Math.round(Number(task.price))
            : null
        : null;
    const outcome = await awaitManagerTaskOutcome(
      cfg,
      task,
      startedAt,
      postResult,
      actualPriceHint
    );
    // 自動出品まで成功したタブは閉じる (残留ページが次タスクの
    // 邪魔をしないため)。失敗時と入力止まり (autoSubmit OFF) は
    // 人が確認・送信できるようページを残す。
    if (outcome.ok && task.autoSubmit) {
      try {
        await chrome.tabs.remove(tab.id);
      } catch (e) { /* noop */ }
    }
  } catch (e) {
    await postResult(false, null, String((e && e.message) || e));
  } finally {
    stopKeepAlive();
    // 自タスク宛の未消費 autoFillRequest だけを消す (後から手動で
    // 開いた出品ページで誤発火させないため)。手動コピーの要求
    // (managerTaskId なし) は消さない。
    try {
      const st = await chrome.storage.local.get("autoFillRequest");
      const r = st.autoFillRequest;
      if (r && r.managerTaskId === task.id) {
        await chrome.storage.local.remove("autoFillRequest");
      }
    } catch (e) {
      /* noop */
    }
  }
}

chrome.alarms.create(MANAGER_ALARM, { periodInMinutes: 1 });
function todoScanPeriodInMinutes(config) {
  const interval = Number(config.todoScanInterval);
  const unit = config.todoScanUnit;
  if (!Number.isInteger(interval) || interval < 1) {
    throw new Error("Todo 扫描间隔必须是正整数");
  }
  if (unit === "minutes" && interval <= 1440) return interval;
  if (unit === "hours" && interval <= 24) return interval * 60;
  throw new Error("Todo 扫描间隔无效：分钟最多 1440，小时最多 24");
}

async function updateTodoScanAlarm(config) {
  if (!config.todoScanEnabled) {
    await chrome.alarms.clear(TODO_SCAN_ALARM);
    return;
  }
  chrome.alarms.create(TODO_SCAN_ALARM, {
    periodInMinutes: todoScanPeriodInMinutes(config),
  });
}

function restoreTodoScanAlarm() {
  getManagerConfig()
    .then(updateTodoScanAlarm)
    .catch((error) => console.error("[FurimaCopy] failed to restore Todo scan schedule", error));
}

function yahooScanPeriodInMinutes(config) {
  const interval = Number(config.yahooScanInterval);
  const unit = config.yahooScanUnit;
  if (!Number.isInteger(interval) || interval < 1) {
    throw new Error("Yahoo 扫描间隔必须是正整数");
  }
  if (unit === "minutes" && interval <= 1440) return interval;
  if (unit === "hours" && interval <= 24) return interval * 60;
  throw new Error("Yahoo 扫描间隔无效：分钟最多 1440，小时最多 24");
}

async function updateYahooScanAlarm(config) {
  if (!config.yahooScanEnabled) {
    await chrome.alarms.clear(YAHOO_SCAN_ALARM);
    return;
  }
  chrome.alarms.create(YAHOO_SCAN_ALARM, {
    periodInMinutes: yahooScanPeriodInMinutes(config),
  });
}

function restoreYahooScanAlarm() {
  getManagerConfig()
    .then(updateYahooScanAlarm)
    .catch((error) => console.error("[FurimaCopy] failed to restore Yahoo scan schedule", error));
}

chrome.runtime.onInstalled.addListener(() => {
  chrome.alarms.create(MANAGER_ALARM, { periodInMinutes: 1 });
  // リモート指令の廃止に伴う後片付け（v0.12.31）: 旧アラームと設定を消す。
  chrome.alarms.clear("fcRemotePoll");
  chrome.storage.local.remove(["remoteConfig", "lastRemoteResult"]);
  restoreTodoScanAlarm();
  restoreYahooScanAlarm();
});
chrome.runtime.onStartup.addListener(() => {
  chrome.alarms.create(MANAGER_ALARM, { periodInMinutes: 1 });
  restoreTodoScanAlarm();
  restoreYahooScanAlarm();
  pollManagerTasks("startup");
});
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === MANAGER_ALARM) pollManagerTasks("alarm");
  if (alarm.name === TODO_SCAN_ALARM) {
    getManagerConfig()
      .then((config) => scanMercariSoldTodos(config))
      .catch((error) => console.error("[FurimaCopy] scheduled Todo scan failed", error));
  }
  if (alarm.name === YAHOO_SCAN_ALARM) {
    getManagerConfig()
      .then((config) => scanYahooSold(config))
      .catch((error) => console.error("[FurimaCopy] scheduled Yahoo scan failed", error));
  }
});
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg && msg.type === "FurimaManagerSaveConfig") {
    (async () => {
      const interval = Number(msg.todoScanInterval);
      const unit = msg.todoScanUnit;
      const todoScanEnabled = !!msg.todoScanEnabled;
      todoScanPeriodInMinutes({
        todoScanInterval: interval,
        todoScanUnit: unit,
      });
      const yahooInterval = Number(msg.yahooScanInterval);
      const yahooUnit = msg.yahooScanUnit;
      const yahooScanEnabled = !!msg.yahooScanEnabled;
      yahooScanPeriodInMinutes({
        yahooScanInterval: yahooInterval,
        yahooScanUnit: yahooUnit,
      });
      const config = await setManagerConfig({
        enabled: !!msg.enabled,
        baseUrl: String(msg.baseUrl || "").trim() || "http://127.0.0.1:17342",
        token: String(msg.token || "").trim(),
        todoScanEnabled,
        todoScanInterval: interval,
        todoScanUnit: unit,
        yahooScanEnabled,
        yahooScanInterval: yahooInterval,
        yahooScanUnit: yahooUnit,
      });
      await updateTodoScanAlarm(config);
      await updateYahooScanAlarm(config);
      sendResponse({ ok: true });
    })().catch((error) => {
      sendResponse({ ok: false, error: String((error && error.message) || error) });
    });
    return true;
  }
  if (msg && msg.type === "FurimaYahooScanNow") {
    getManagerConfig()
      .then((config) => scanYahooSold(config, true))
      .then(sendResponse)
      .catch((error) => sendResponse({
        ok: false,
        error: String((error && error.message) || error),
      }));
    return true;
  }
  if (msg && msg.type === "FurimaTodoScanNow") {
    getManagerConfig()
      .then((config) => scanMercariSoldTodos(config, true))
      .then(sendResponse)
      .catch((error) => sendResponse({
        ok: false,
        error: String((error && error.message) || error),
      }));
    return true;
  }
  if (msg && msg.type === "FurimaManagerPollNow") {
    pollManagerTasks("manual").then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});

// Yahoo! オークション「落札者なし」一覧を全ページ確認し、順番に再出品する。
const YAHOO_RELIST_STATE_KEY = "yahooRelistState";
const YAHOO_RELIST_MAX_ITEMS = 1000;
let yahooRelistRun = null;

function isYahooClosedNoWinnerUrl(value) {
  try {
    const url = new URL(value);
    return (
      url.origin === "https://auctions.yahoo.co.jp" &&
      url.pathname === "/my/closed" &&
      url.searchParams.get("hasWinner") === "0"
    );
  } catch (e) {
    return false;
  }
}

async function scanYahooClosedPage(tabId) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const currentUrl = new URL(location.href);
      if (
        currentUrl.origin !== "https://auctions.yahoo.co.jp" ||
        currentUrl.pathname !== "/my/closed" ||
        currentUrl.searchParams.get("hasWinner") !== "0"
      ) {
        return { ok: false, error: "対象ページが「落札者なし」ではありません" };
      }
      const list = document.getElementById("itm") || document;
      const items = [];
      const seen = new Set();
      for (const link of list.querySelectorAll('a[href*="/sell/jp/show/resubmit"]')) {
        let url;
        try {
          url = new URL(link.href, location.href);
        } catch (e) {
          return { ok: false, error: "再出品リンクの URL を解析できませんでした" };
        }
        const id = url.searchParams.get("aID") || "";
        if (
          url.origin !== "https://auctions.yahoo.co.jp" ||
          url.pathname !== "/sell/jp/show/resubmit"
        ) {
          return { ok: false, error: "商品一覧に想定外の再出品リンクが含まれています" };
        }
        if (!/^[A-Za-z0-9]+$/.test(id)) {
          return { ok: false, error: "再出品リンクに有効な商品 ID がありません" };
        }
        if (seen.has(id)) continue;
        seen.add(id);
        const row = link.closest("tr, [role='row'], li") || link.parentElement;
        items.push({
          id,
          title: (row && row.textContent ? row.textContent : link.textContent || "")
            .replace(/\s+/g, " ")
            .trim()
            .slice(0, 120),
        });
      }

      const links = Array.from(document.querySelectorAll("a[href]"));
      const isClosedListPageLink = (link) => {
        try {
          const url = new URL(link.href, location.href);
          return (
            url.origin === currentUrl.origin &&
            url.pathname === currentUrl.pathname &&
            url.searchParams.get("hasWinner") === "0" &&
            url.href !== currentUrl.href
          );
        } catch (e) {
          return false;
        }
      };
      const findPageLink = (pattern) => links.find((link) => {
        if (!isClosedListPageLink(link)) return false;
        const label = [
          link.innerText,
          link.getAttribute("aria-label"),
          link.getAttribute("title"),
        ]
          .filter(Boolean)
          .join(" ")
          .replace(/\s+/g, " ")
          .trim();
        return pattern.test(label);
      });
      const findRelPageLink = (rel) =>
        links.find(
          (link) =>
            isClosedListPageLink(link) && link.rel.split(/\s+/).includes(rel)
        );
      const parsePageUrl = (link) => {
        if (!link) return null;
        const parsedNext = new URL(link.href, location.href);
        if (
          parsedNext.origin === currentUrl.origin &&
          parsedNext.pathname === currentUrl.pathname &&
          parsedNext.searchParams.get("hasWinner") === "0" &&
          parsedNext.href !== currentUrl.href
        ) {
          return parsedNext.href;
        }
        return null;
      };
      const nextUrl = parsePageUrl(
        findRelPageLink("next") ||
          findPageLink(/^(次へ|次のページ|次ページ|次の\d+件|›|»|>)(?:\s|[（(]|$)/)
      );
      const previousUrl = parsePageUrl(
        findRelPageLink("prev") ||
          findPageLink(/^(前へ|前のページ|前ページ|前の\d+件|‹|«|<)(?:\s|[（(]|$)/)
      );
      return { ok: true, items, nextUrl, previousUrl };
    },
  });
  const scan = results[0] && results[0].result;
  if (!scan || !scan.ok) {
    throw new Error((scan && scan.error) || "商品一覧を読み取れませんでした");
  }
  return scan;
}

async function scanYahooClosedTab(tabId) {
  const sourceTab = await chrome.tabs.get(tabId);
  if (!isYahooClosedNoWinnerUrl(sourceTab.url || "")) {
    throw new Error("「落札者なし」（hasWinner=0）の出品終了分ページを開いてください");
  }
  const scanTab = await chrome.tabs.create({ url: sourceTab.url, active: false });
  const items = [];
  const seenItems = new Set();
  const seenPages = new Set();
  const pagesBackToFirst = [];
  const addItems = (page) => {
    for (const item of page.items) {
      if (seenItems.has(item.id)) continue;
      seenItems.add(item.id);
      items.push(item);
      if (items.length > YAHOO_RELIST_MAX_ITEMS) {
        throw new Error("対象が多すぎます。表示件数を減らしてから実行してください");
      }
    }
  };
  try {
    if (!(await waitForTabComplete(scanTab.id, 45000))) {
      throw new Error("商品一覧ページの読み込みがタイムアウトしました");
    }

    const backwardPages = new Set();
    for (let pageNumber = 0; pageNumber < 100; pageNumber++) {
      const currentTab = await chrome.tabs.get(scanTab.id);
      const currentUrl = currentTab.url || "";
      if (backwardPages.has(currentUrl)) {
        throw new Error("商品一覧の前ページ移動でループを検出しました");
      }
      backwardPages.add(currentUrl);
      const page = await scanYahooClosedPage(scanTab.id);
      pagesBackToFirst.push(page);
      if (!page.previousUrl) break;
      await chrome.tabs.update(scanTab.id, { url: page.previousUrl });
      if (!(await waitForTabComplete(scanTab.id, 45000))) {
        throw new Error("前の商品一覧ページの読み込みがタイムアウトしました");
      }
      await remoteSleep(500);
      if (pageNumber === 99) {
        throw new Error("商品一覧のページ数が上限を超えました");
      }
    }
    backwardPages.forEach((url) => seenPages.add(url));

    for (let index = pagesBackToFirst.length - 1; index >= 0; index--) {
      addItems(pagesBackToFirst[index]);
    }

    let nextUrl = pagesBackToFirst[0] && pagesBackToFirst[0].nextUrl;
    for (let pageNumber = 0; nextUrl; pageNumber++) {
      if (pageNumber >= 100 || seenPages.size >= 100) {
        throw new Error("商品一覧のページ数が上限を超えました");
      }
      await chrome.tabs.update(scanTab.id, { url: nextUrl });
      if (!(await waitForTabComplete(scanTab.id, 45000))) {
        throw new Error("次の商品一覧ページの読み込みがタイムアウトしました");
      }
      await remoteSleep(700);
      const currentTab = await chrome.tabs.get(scanTab.id);
      const currentUrl = currentTab.url || "";
      if (seenPages.has(currentUrl)) {
        throw new Error("商品一覧のページ移動でループを検出しました");
      }
      seenPages.add(currentUrl);

      const page = await scanYahooClosedPage(scanTab.id);
      addItems(page);
      nextUrl = page.nextUrl;
    }
    return items;
  } finally {
    try {
      await chrome.tabs.remove(scanTab.id);
    } catch (e) {
      /* Scan tab may already be closed. */
    }
  }
}

async function setYahooRelistState(state) {
  const saved = Object.assign({}, state, { updatedAt: new Date().toISOString() });
  await chrome.storage.local.set({ [YAHOO_RELIST_STATE_KEY]: saved });
  return saved;
}

function sameYahooRelistIds(left, right) {
  return (
    Array.isArray(left) &&
    Array.isArray(right) &&
    left.length === right.length &&
    left.every((id, index) => id === right[index])
  );
}

async function inspectAndAdvanceYahooRelist(
  tabId,
  expectedId,
  reviewClicks,
  finalSubmitAlreadyClicked
) {
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    args: [expectedId, reviewClicks, finalSubmitAlreadyClicked],
    func: (itemId, priorReviewClicks, didFinalSubmit) => {
      const url = new URL(location.href);
      if (url.origin !== "https://auctions.yahoo.co.jp") {
        return { status: "error", error: "Yahoo! オークション以外のページへ移動しました" };
      }
      const auctionPath = url.pathname.match(/^\/jp\/auction\/([a-zA-Z]?\d+)$/);
      if (auctionPath && auctionPath[1] !== itemId) {
        // 送信後に新しい商品ページへ着地した場合は、それが新しい ID。
        return { status: "success", listingId: auctionPath[1] };
      }
      const isPreviewPage = url.pathname === "/sell/jp/show/preview";
      const visibleText = (el) => {
        if (!el || !el.getClientRects().length) return "";
        const text =
          el.tagName === "INPUT"
            ? el.value || el.getAttribute("aria-label") || ""
            : el.innerText || el.getAttribute("aria-label") || el.value || "";
        return String(text)
          .replace(/\s+/g, " ")
          .trim();
      };
      const notices = Array.from(
        document.querySelectorAll('h1, h2, [role="alert"], [role="status"], [class*="success"], [class*="complete"]')
      ).map(visibleText).filter(Boolean);
      // 完了ページ（/sell/jp/config/submit）には「このオークションの
      // 商品ページを見る」リンクがあり、href に新しい出品 ID が入って
      // いる（2026-12-02 実機確認。以前「リンクは無い」と書いたのは誤り）。
      // まずそのリンクから新 ID を取る。出品中一覧の走査はしない
      // （ユーザー指定 2026-12-02）。
      const extractCompletionListingId = () => {
        const anchors = Array.from(document.querySelectorAll('a[href*="/jp/auction/"]'));
        let fallback = null;
        for (const a of anchors) {
          const m = String(a.getAttribute("href") || "").match(/\/jp\/auction\/([a-zA-Z]?\d+)/);
          if (!m || m[1] === itemId) continue;
          const t = String(a.innerText || "").replace(/\s+/g, " ").trim();
          if (t.includes("商品ページを見る")) return m[1];
          if (!fallback) fallback = m[1];
        }
        return fallback;
      };
      if (
        notices.some((text) =>
          /再出品が完了しました|再出品しました|出品が完了しました|出品しました|出品完了/.test(text)
        )
      ) {
        const cid = extractCompletionListingId();
        if (cid) return { status: "success", listingId: cid };
        return { status: "success" };
      }
      // 完了ページではタイトルも拾う（結果メッセージ用）。
      const extractCompletionTitle = () => {
        const marker = "出品手続きが完了しました";
        if (!String(document.body ? document.body.innerText || "" : "").includes(marker)) return null;
        const boxes = Array.from(document.querySelectorAll("div, section, td, p"))
          .filter((el) => el.innerText && el.innerText.includes(marker))
          .sort((a, b) => a.innerText.length - b.innerText.length);
        if (!boxes.length) return null;
        const lines = boxes[0].innerText
          .split("\n")
          .map((s) => s.replace(/\s+/g, " ").trim())
          .filter((l) => l && !l.includes(marker) && !/ご利用ありがとうございました/.test(l) && l.length >= 8);
        lines.sort((a, b) => b.length - a.length);
        return lines[0] || null;
      };
      const completionTitle = extractCompletionTitle();
      if (completionTitle) {
        const cid = extractCompletionListingId();
        if (cid) return { status: "success", listingId: cid, completionTitle };
        return { status: "verify", completionTitle };
      }
      if (!url.pathname.startsWith("/sell/jp/show/")) {
        // 送信クリック後は /sell/jp/config/submit のような完了側のページへ
        // 遷移して終わることがある。成否は出品中一覧で確かめる。
        if (didFinalSubmit) return { status: "verify" };
        return {
          status: "error",
          error: "再出品後の完了を確認できないページへ移動しました: " + url.pathname,
        };
      }
      const pageItemId = url.searchParams.get("aID");
      if (pageItemId && pageItemId !== itemId) {
        return { status: "error", error: "再出品ページの商品 ID が一致しません" };
      }
      if (didFinalSubmit) return { status: "pending" };

      const finalLabels = new Set([
        "出品する",
        "再出品する",
        "この内容で再出品する",
        "この内容で出品する",
        "出品を確定する",
        "上記のガイドライン、規約、情報提供等に同意して出品する",
        "上記のガイドライン、規約、情報提供等に同意して 出品する",
        "ガイドラインと上記規約等に同意して 出品する",
        "ガイドラインと上記規約等に同意して出品する",
      ]);
      const reviewLabels = new Set([
        "確認する",
        "入力内容を確認する",
        "確認画面へ",
        "出品する",
        "再出品する",
      ]);
      // 確認ページの最終ボタンは文言のバリエーションがある（実例:
      // 「ガイドラインと上記規約等に同意して 出品する」）。ガイドライン
      // 同意に触れていて「出品する」で終わるラベルも最終送信とみなす。
      const isFinalLabel = (label) =>
        finalLabels.has(label) ||
        (label.includes("ガイドライン") && label.endsWith("出品する"));
      const scope =
        document.querySelector("main") ||
        document.querySelector('[role="main"]') ||
        document.body;
      if (!scope) {
        return { status: "pending" };
      }
      const listControls = (root) =>
        Array.from(
          root.querySelectorAll('button, input[type="submit"], input[type="button"], [role="button"]')
        )
          .filter((el) => {
            const style = getComputedStyle(el);
            return style.display !== "none" && style.visibility !== "hidden" && el.getClientRects().length > 0;
          })
          .map((el) => ({ el, label: visibleText(el) }));
      const pickMatches = (labeled) =>
        labeled.filter(({ label }) =>
          isPreviewPage ? isFinalLabel(label) : reviewLabels.has(label)
        );
      let labeledControls = listControls(scope);
      let matches = pickMatches(labeledControls);
      if (!matches.length && document.body && scope !== document.body) {
        // main スコープの外にボタンがあるページバリエーション向けの保険。
        const bodyControls = listControls(document.body);
        const bodyMatches = pickMatches(bodyControls);
        if (bodyMatches.length) {
          labeledControls = bodyControls;
          matches = bodyMatches;
        }
      }
      const previousClick =
        window.__fcYahooRelistClickedFor === itemId
          ? window.__fcYahooRelistClickedKind
          : null;
      if (previousClick === "submit") return { status: "pending" };
      if (
        previousClick === "review" &&
        !matches.some(({ label }) => isPreviewPage && isFinalLabel(label))
      ) {
        return { status: "pending" };
      }
      if (matches.length !== 1) {
        return {
          status: "error",
          error: matches.length
            ? "出品操作ボタンを一意に特定できませんでした"
            : "安全に押せる再出品ボタンが見つかりませんでした（可见操作：" +
              labeledControls.map(({ label }) => label).filter(Boolean).slice(0, 8).join(" / ") +
              "）",
        };
      }
      const match = matches[0];
      const kind = isPreviewPage ? "submit" : "review";
      if (kind === "review" && priorReviewClicks >= 3) {
        return { status: "error", error: "確認ページが多すぎるため停止しました" };
      }
      // 終了日は最遅にする（コピー入力側と同じ仕様、ユーザーの指定
      // 2026-11-26）。確認へ進む直前（フォームページ）でのみ操作し、
      // 時刻（ClosingTime）は変更しない。控件が無ければ何もしない。
      if (!isPreviewPage) {
        try {
          const dateSel = document.querySelector('select[name="ClosingYMD"]');
          if (dateSel && dateSel.options.length) {
            let latest = null;
            for (const o of dateSel.options) {
              if (o.value && (!latest || o.value > latest.value)) latest = o;
            }
            if (latest && dateSel.value !== latest.value) {
              const setter = Object.getOwnPropertyDescriptor(
                window.HTMLSelectElement.prototype,
                "value"
              ).set;
              setter.call(dateSel, latest.value);
              dateSel.dispatchEvent(new Event("input", { bubbles: true }));
              dateSel.dispatchEvent(new Event("change", { bubbles: true }));
            }
          }
        } catch (e) { /* 日付に触れなくても再出品は続行する */ }
      }
      window.__fcYahooRelistClickedFor = itemId;
      window.__fcYahooRelistClickedKind = kind;
      match.el.click();
      return { status: "clicked", kind, label: match.label };
    },
  });
  return results[0] && results[0].result;
}

// 出品中一覧を全ページ走査し、対象の商品 ID が載っているか返す。
// 所有権確認用（特定 ID の存在確認）。再出品の成否確認には使わない:
// Yahoo の再出品は新しい ID で公開されるため、旧 ID は一覧に現れない。
async function scanSellingListForItem(tabId, itemId) {
  await chrome.tabs.update(tabId, {
    url: "https://auctions.yahoo.co.jp/my/selling",
    active: true,
  });
  if (!(await waitForTabComplete(tabId, 45000))) return false;
  await remoteSleep(1200);
  for (let page = 0; page < 10; page++) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      args: [itemId],
      func: (targetId) => {
        const links = Array.from(document.querySelectorAll("a[href]"));
        const found = links.some((a) => {
          try {
            return new URL(a.href, location.href).pathname === "/jp/auction/" + targetId;
          } catch (e) {
            return false;
          }
        });
        let nextUrl = null;
        if (!found) {
          for (const a of links) {
            const label = (a.innerText || a.getAttribute("aria-label") || "")
              .replace(/\s+/g, " ")
              .trim();
            try {
              const u = new URL(a.href, location.href);
              if (
                u.pathname === "/my/selling" &&
                u.href !== location.href &&
                /^(次へ|次のページ|›|»)/.test(label)
              ) {
                nextUrl = u.href;
                break;
              }
            } catch (e) {
              /* 解析できないリンクは無視する */
            }
          }
        }
        return { found, nextUrl };
      },
    });
    const r = results[0] && results[0].result;
    if (!r) return false;
    if (r.found) return true;
    if (!r.nextUrl) return false;
    await chrome.tabs.update(tabId, { url: r.nextUrl, active: true });
    if (!(await waitForTabComplete(tabId, 45000))) return false;
    await remoteSleep(800);
  }
  return false;
}

// 出品中一覧を全ページ走査し、{id, title} の一覧を返す。
// 出品中一覧は「残り時間の長い順」（s1=end_time&o1=d）で開く:
// 出品したばかりの商品は残り時間が最長なので先頭ページに来る
// （ユーザー指定 2026-11-26）。stopWhen(entries) が true を返したら
// そのページで走査を打ち切る（同一 ID の早期発見用）。
const YAHOO_SELLING_SORTED_URL =
  "https://auctions.yahoo.co.jp/my/selling?s1=end_time&o1=d";

async function scanSellingListEntries(tabId, stopWhen) {
  await chrome.tabs.update(tabId, {
    url: YAHOO_SELLING_SORTED_URL,
    active: true,
  });
  if (!(await waitForTabComplete(tabId, 45000))) return null;
  await remoteSleep(1200);
  const byId = new Map();
  for (let page = 0; page < 10; page++) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const links = Array.from(document.querySelectorAll("a[href]"));
        const entries = [];
        const rowPriceOf = (a) => {
          let row = a.closest("tr") || a.closest("li");
          if (!row) {
            let el = a;
            for (let i = 0; i < 6 && el; i++) {
              el = el.parentElement;
              if (!el) break;
              const t = String(el.innerText || "");
              if (/(\u00a5|\uffe5|\u5186)/.test(t) && t.length <= 400) { row = el; break; }
            }
          }
          if (!row) return null;
          const t = String(row.innerText || row.textContent || "");
          const m = t.match(/(?:\u00a5|\uffe5)\s*([\d,]+)/) || t.match(/([\d,]+)\s*\u5186/);
          if (!m) return null;
          const n = Number(m[1].replace(/,/g, ""));
          return Number.isFinite(n) && n > 0 ? n : null;
        };
        let nextUrl = null;
        for (const a of links) {
          try {
            const u = new URL(a.href, location.href);
            const m = u.pathname.match(/^\/jp\/auction\/([a-zA-Z]?\d+)$/);
            if (m) {
              entries.push({
                id: m[1],
                title: String(a.innerText || "").replace(/\s+/g, " ").trim(),
                price: typeof rowPriceOf === "function" ? rowPriceOf(a) : null,
              });
            }
          } catch (e) {
            /* 解析できないリンクは無視する */
          }
        }
        for (const a of links) {
          const label = (a.innerText || a.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim();
          try {
            const u = new URL(a.href, location.href);
            if (
              u.pathname === "/my/selling" &&
              u.href !== location.href &&
              /^(次へ|次のページ|›|»)/.test(label)
            ) {
              nextUrl = u.href;
              break;
            }
          } catch (e) {
            /* 解析できないリンクは無視する */
          }
        }
        return { entries, nextUrl };
      },
    });
    const r = results[0] && results[0].result;
    if (!r) return null;
    for (const e of r.entries) {
      const prev = byId.get(e.id);
      if (!prev || (e.title && e.title.length > (prev.title || "").length)) {
        byId.set(e.id, !e.price && prev && prev.price ? { ...e, price: prev.price } : e);
      } else if (!prev.price && e.price) {
        prev.price = e.price;
      }
    }
    if (stopWhen && stopWhen(Array.from(byId.values()))) break;
    if (!r.nextUrl) break;
    await chrome.tabs.update(tabId, { url: r.nextUrl, active: true });
    if (!(await waitForTabComplete(tabId, 45000))) break;
    await remoteSleep(800);
  }
  return Array.from(byId.values());
}

// 出品中一覧の全ページ走査（完全性つき）。scanSellingListEntries と
// 同じ歩き方だが、ページ上限に達して次ページが残っていた場合は
// complete=false を返す。绑定体检は「完全な一覧で見当たらない」
// ことをもって初めてレコードの死を疑うため、この区別が要る。
async function scanSellingListEntriesEx(tabId) {
  await chrome.tabs.update(tabId, {
    url: YAHOO_SELLING_SORTED_URL,
    active: true,
  });
  if (!(await waitForTabComplete(tabId, 45000))) return null;
  await remoteSleep(1200);
  const byId = new Map();
  let complete = false;
  // 上限 40 ページ (50 件/ページで 2000 件)。旧上限 10 ページでは
  // 500 件超のアカウントが不完全スキャンになった (2027-01-02 So 報告)。
  for (let page = 0; page < 40; page++) {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const links = Array.from(document.querySelectorAll("a[href]"));
        const entries = [];
        const rowPriceOf = (a) => {
          let row = a.closest("tr") || a.closest("li");
          if (!row) {
            let el = a;
            for (let i = 0; i < 6 && el; i++) {
              el = el.parentElement;
              if (!el) break;
              const t = String(el.innerText || "");
              if (/(\u00a5|\uffe5|\u5186)/.test(t) && t.length <= 400) { row = el; break; }
            }
          }
          if (!row) return null;
          const t = String(row.innerText || row.textContent || "");
          const m = t.match(/(?:\u00a5|\uffe5)\s*([\d,]+)/) || t.match(/([\d,]+)\s*\u5186/);
          if (!m) return null;
          const n = Number(m[1].replace(/,/g, ""));
          return Number.isFinite(n) && n > 0 ? n : null;
        };
        let nextUrl = null;
        for (const a of links) {
          try {
            const u = new URL(a.href, location.href);
            const m = u.pathname.match(/^\/jp\/auction\/([a-zA-Z]?\d+)$/);
            if (m) {
              entries.push({
                id: m[1],
                title: String(a.innerText || "").replace(/\s+/g, " ").trim(),
                price: typeof rowPriceOf === "function" ? rowPriceOf(a) : null,
              });
            }
          } catch (e) {
            /* 解析できないリンクは無視する */
          }
        }
        for (const a of links) {
          const label = (a.innerText || a.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim();
          try {
            const u = new URL(a.href, location.href);
            if (
              u.pathname === "/my/selling" &&
              u.href !== location.href &&
              /^(次へ|次のページ|›|»)/.test(label)
            ) {
              nextUrl = u.href;
              break;
            }
          } catch (e) {
            /* 解析できないリンクは無視する */
          }
        }
        return { entries, nextUrl };
      },
    });
    const r = results[0] && results[0].result;
    if (!r) return null;
    for (const e of r.entries) {
      const prev = byId.get(e.id);
      if (!prev || (e.title && e.title.length > (prev.title || "").length)) {
        byId.set(e.id, !e.price && prev && prev.price ? { ...e, price: prev.price } : e);
      } else if (!prev.price && e.price) {
        prev.price = e.price;
      }
    }
    if (!r.nextUrl) {
      complete = true;
      break;
    }
    if (page === 39) break; // 上限到達・次ページあり = 不完全
    await chrome.tabs.update(tabId, { url: r.nextUrl, active: true });
    if (!(await waitForTabComplete(tabId, 45000))) break;
    await remoteSleep(800);
  }
  return { entries: Array.from(byId.values()), complete };
}

// Mercari の出品中一覧（マイページ）をスクロールしながら全件集める。
// 初回表示は 50 件で、「もっと見る」ボタンで追加読み込みする
// (2026-12-06 実ページで確認)。総数表示「○○件」と突合して完全性を
// 判定する。0 件のときは「本当に 0 件」か「ページを読めていない」か
// 区別できないため complete=false に倒す（誤って全レコードを死扱い
// しないための安全弁）。
// 2027-01-02 So 報告: 586 件のアカウントで 0 件（anchors=83）。
// ページ殻だけ読めて商品リスト未描画のまま諦めていたため、商品
// リンクか総数が出るまで待つ・ボタン候補を diag に残す・クリック後に
// 件数が増えたか検証する、の 3 点を強化した。
async function scanMercariLiveListings(tabId) {
  const byId = new Map();
  let stableRounds = 0;
  let complete = false;
  let pageTotal = null;
  let diag = null;
  let clicks = 0;
  let noGrowthClicks = 0;
  let sizeAtLastClick = -1;
  let waitRounds = 0;
  for (let round = 0; round < 80; round++) {
    const results = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const out = [];
          const anchors = document.querySelectorAll("a[href]");
          for (const a of anchors) {
            let u;
            try {
              u = new URL(a.href, location.href);
            } catch (e) {
              continue;
            }
            const m = u.pathname.match(/^\/(?:item|items)\/(m[A-Za-z0-9]+)$/);
            if (!m) continue;
            const img = a.querySelector("img");
            const title = String(
              a.getAttribute("aria-label") || a.innerText || (img && img.alt) || ""
            )
              .replace(/\s+/g, " ")
              .trim();
            out.push({ id: m[1], title });
          }
          // 総数は data-testid="total-item-count" の「○○件」
          // （2027-01-02 So の実ページで確認）。本文の最初の「○○件」
          // 一致だと、総数より前に出る別の件数を拾って 50 件で
          // 「完全」と誤判定した実績がある（591 件が 50 件で終了）。
          // testid が無い場合は本文上部（先頭 3000 文字）の
          // 「○○件」の最大値を総数とみなす。
          let total = null;
          const tc = document.querySelector(
            "[data-testid='total-item-count']"
          );
          const tcm =
            tc && String(tc.innerText || "").match(/(\d[\d,]*)\s*件/);
          if (tcm) total = parseInt(tcm[1].replace(/,/g, ""), 10);
          if (total == null) {
            const head = ((document.body && document.body.innerText) || "")
              .slice(0, 3000);
            for (const m of head.matchAll(/(\d[\d,]*)\s*件/g)) {
              const v = parseInt(m[1].replace(/,/g, ""), 10);
              if (total == null || v > total) total = v;
            }
          }
          // 診断用: 見えているボタン文言の候補（もっと見る系が
          // 見つからないとき、実際に何と書いてあるか後から分かる）。
          const buttons = [];
          for (const el of document.querySelectorAll(
            "button, a, [role='button']"
          )) {
            const st = getComputedStyle(el);
            if (
              st.display === "none" ||
              st.visibility === "hidden" ||
              !el.getClientRects().length
            )
              continue;
            const t = String(el.innerText || "")
              .replace(/\s+/g, " ")
              .trim();
            if (t && t.length <= 20 && !buttons.includes(t)) buttons.push(t);
            if (buttons.length >= 12) break;
          }
          window.scrollTo(0, document.body.scrollHeight);
          return {
            items: out,
            total,
            href: location.href,
            title: document.title,
            anchors: anchors.length,
            buttons,
          };
        },
      })
      .catch(() => null);
    const data = results && results[0] && results[0].result;
    if (!data) return null;
    diag = {
      href: data.href,
      title: data.title,
      anchors: data.anchors,
      buttons: data.buttons || [],
    };
    if (typeof data.total === "number" && data.total > 0) {
      pageTotal = data.total;
    }
    const before = byId.size;
    for (const e of data.items || []) {
      const prev = byId.get(e.id);
      if (!prev || (e.title && e.title.length > (prev.title || "").length)) {
        byId.set(e.id, e);
      }
    }
    if (pageTotal != null && byId.size >= pageTotal) {
      complete = true;
      break;
    }
    // 商品リスト未描画（0 件かつ総数も読めない）間は諦めずに待つ。
    // 最大 ~20 秒。総数 0 件表示のアカウントは total が読めないため
    // この待ちを経て不完全のまま終わる（従来通り安全側）。
    if (byId.size === 0 && pageTotal == null && waitRounds < 20) {
      waitRounds += 1;
      await remoteSleep(1000);
      continue;
    }
    // クリック後に件数が増えたか検証する。増えなければボタンが
    // 効いていないので、3 回まで再試行して打ち切る。
    if (sizeAtLastClick >= 0) {
      if (byId.size > sizeAtLastClick) {
        noGrowthClicks = 0;
      } else {
        noGrowthClicks += 1;
        if (noGrowthClicks >= 3) break;
      }
      sizeAtLastClick = -1;
    }
    // 「もっと見る」ボタン: スクロールでは次が自動で読まれず初回表示の
    // 50 件で止まる。総数に届いていない間はボタンを押してから
    // 次ラウンドで読み直す。文言は前方一致で広めに拾うが、並び替えの
    // 「もっと見る順」等のチップは除外する。
    if (pageTotal == null || byId.size < pageTotal) {
      const clicked = await chrome.scripting
        .executeScript({
          target: { tabId },
          func: () => {
            // 実ページ確認済み（2027-01-02）: もっと見るボタンは
            // data-location="listed_item_list:listings"。属性で引ければ
            // それを優先し、文言一致はフォールバック。
            const byLoc = document.querySelector(
              "button[data-location='listed_item_list:listings']"
            );
            if (byLoc && !byLoc.disabled && byLoc.getClientRects().length) {
              byLoc.scrollIntoView({ block: "center" });
              byLoc.click();
              return true;
            }
            const btns = Array.from(
              document.querySelectorAll("button, a, [role='button']")
            );
            const hit = btns.find((el) => {
              const st = getComputedStyle(el);
              if (
                st.display === "none" ||
                st.visibility === "hidden" ||
                !el.getClientRects().length
              )
                return false;
              const t = String(el.innerText || "")
                .replace(/\s+/g, " ")
                .trim();
              if (!t || t.includes("順")) return false;
              return /^(もっと見る|さらに表示|もっと表示|次を表示)/.test(t);
            });
            if (!hit || hit.disabled) return false;
            hit.scrollIntoView({ block: "center" });
            hit.click();
            return true;
          },
        })
        .then((r) => !!(r[0] && r[0].result))
        .catch(() => false);
      if (clicked) {
        clicks += 1;
        sizeAtLastClick = byId.size;
        stableRounds = 0;
        await remoteSleep(1600);
        continue;
      }
    }
    if (byId.size === before) {
      stableRounds += 1;
      if (stableRounds >= 2) {
        // 総数が読めたのに届いていない場合は不完全のままにする。
        // 総数が読めなくても初回表示の 50 件以上で止まっている場合は
        // 続きがある可能性を否定できないため不完全側に倒す
        // （2027-01-02: 591 件が 50 件・完全扱いで終わった）。
        complete = byId.size > 0 && byId.size < 50 && pageTotal == null;
        break;
      }
    } else {
      stableRounds = 0;
    }
    await remoteSleep(1100);
  }
  if (diag) {
    diag.pageTotal = pageTotal;
    diag.clicks = clicks;
    diag.collected = byId.size;
  }
  return { entries: Array.from(byId.values()), complete, pageTotal, diag };
}

// 绑定体检タスク: このブラウザ（ノード）の在售リストを列挙して
// 管理プログラムへ返す。対照と異常判定は管理プログラム側で行う。
// ここでは「見えたものを正直に返す」だけ: 取り切れなかった場合は
// complete=false を付け、失敗は失敗として報告する。
async function executeHealthScanTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  let tabId = null;
  const postResult = async (ok, message, scan) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          message: message || null,
          scan: scan || null,
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] health scan result post failed", e);
    }
  };
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    await setManagerConfig({
      lastStatus: "绑定体检スキャン中: " + (task.platform || ""),
    });
    let scan = null;
    if (task.platform === "yahoo") {
      const tab = await chrome.tabs.create({
        url: "https://auctions.yahoo.co.jp/my/selling",
        active: false,
      });
      tabId = tab.id;
      try {
        await chrome.tabs.update(tabId, { autoDiscardable: false });
      } catch (e) {
        /* noop */
      }
      await waitForTabComplete(tabId, 45000);
      scan = await scanSellingListEntriesEx(tabId);
    } else {
      // バックグラウンドタブでは一覧が描画されず 0 件になった実績がある
      // （2026-11-25）ため、Mercari のスキャンだけ前面タブで開く。
      const tab = await chrome.tabs.create({
        url: "https://jp.mercari.com/mypage/listings",
        active: true,
      });
      tabId = tab.id;
      try {
        await chrome.tabs.update(tabId, { autoDiscardable: false });
      } catch (e) {
        /* noop */
      }
      await waitForTabComplete(tabId, 45000);
      await remoteSleep(2500);
      scan = await scanMercariLiveListings(tabId);
    }
    if (!scan) throw new Error("出品中一覧を取得できませんでした");
    await postResult(
      true,
      "在售 " +
        scan.entries.length +
        " 件" +
        (scan.complete ? "" : "（不完全なスキャン）") +
        (!scan.complete && scan.diag
          ? " diag: " +
            scan.diag.title +
            " / anchors=" +
            scan.diag.anchors +
            (scan.diag.pageTotal != null
              ? " / total=" + scan.diag.pageTotal
              : "") +
            (scan.diag.clicks != null ? " / clicks=" + scan.diag.clicks : "") +
            (scan.diag.buttons && scan.diag.buttons.length
              ? " / buttons=[" + scan.diag.buttons.join(", ") + "]"
              : "") +
            " / " +
            scan.diag.href
          : ""),
      { complete: scan.complete, items: scan.entries }
    );
    await setManagerConfig({
      lastStatus:
        "绑定体检完了: " + (task.platform || "") + " 在售 " + scan.entries.length + " 件",
    });
  } catch (e) {
    await postResult(false, String((e && e.message) || e));
    await setManagerConfig({
      lastStatus: "绑定体检に失敗: " + String((e && e.message) || e),
    });
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// 扫描编号タスク: 未绑定の出品ページを 1 つのタブで順に開き、商品説明の
// テキストを集めて管理プログラムへ返す。「商品番号:XXX」の抽出は
// 管理プログラム側で行う (ルールを直すのに拡張の再配布が要らない)。
async function executeCodeScanTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  let tabId = null;
  const postResult = async (ok, message, codeScan) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          message: message || null,
          codeScan: codeScan || null,
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] code scan result post failed", e);
    }
  };
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    const items = Array.isArray(task.items) ? task.items.slice(0, 50) : [];
    await setManagerConfig({ lastStatus: "扫描编号中: " + items.length + " 件" });
    const tab = await chrome.tabs.create({ url: "about:blank", active: false });
    tabId = tab.id;
    try {
      await chrome.tabs.update(tabId, { autoDiscardable: false });
    } catch (e) {
      /* noop */
    }
    const results = [];
    for (const item of items) {
      const one = { listingId: item.listingId, texts: [], condition: null };
      try {
        await chrome.tabs.update(tabId, { url: item.url });
        await waitForTabComplete(tabId, 30000);
        await remoteSleep(task.platform === "mercari" ? 1800 : 1200);
        let got = await readDescriptionTexts(tabId);
        if (!got.texts.length) {
          await remoteSleep(1500);
          got = await readDescriptionTexts(tabId);
        }
        one.texts = got.texts;
        one.condition = got.condition;
        one.price = got.price != null ? got.price : null;
        one.diag = got.diag || null;
      } catch (e) {
        one.error = String((e && e.message) || e);
      }
      results.push(one);
      await remoteSleep(400);
    }
    const got = results.filter((r) => (r.texts || []).length > 0).length;
    await postResult(
      true,
      "已读 " + results.length + " 件 (取到说明 " + got + " 件)",
      { results }
    );
    await setManagerConfig({ lastStatus: "扫描编号完了: " + results.length + " 件" });
  } catch (e) {
    await postResult(false, String((e && e.message) || e));
    await setManagerConfig({
      lastStatus: "扫描编号失败: " + String((e && e.message) || e),
    });
  } finally {
    if (tabId != null) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// 商品ページの説明テキスト候補と、ページ表示の商品状態を集める。
// Mercari は data-testid、Yahoo は状態 JSON の descriptionHtml が全文
// (表示ブロックは要約で切れることがある)、保険に表示ブロックと
// JSON-LD も拾う。商品状態はバインド時の参考表示用 (自動では選ばない)。
async function readDescriptionTexts(tabId) {
  const results = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        const texts = [];
        const push = (t) => {
          if (t && String(t).trim().length > 0) texts.push(String(t).slice(0, 9000));
        };
        const mDesc = document.querySelector('[data-testid="description"]');
        if (mDesc) push(mDesc.innerText || mDesc.textContent);
        try {
          const m = document.documentElement.innerHTML.match(
            /"descriptionHtml"\s*:\s*"((?:[^"\\]|\\.)*)"/
          );
          if (m) {
            const div = document.createElement("div");
            div.innerHTML = JSON.parse('"' + m[1] + '"');
            push(div.innerText || div.textContent);
          }
        } catch (e) {}
        const yDesc = document.querySelector(
          '#description, [class*="ProductExplanation"]'
        );
        if (yDesc) push(yDesc.innerText || yDesc.textContent);
        try {
          for (const s of document.querySelectorAll(
            'script[type="application/ld+json"]'
          )) {
            const j = JSON.parse(s.textContent);
            if (j && typeof j.description === "string") push(j.description);
          }
        } catch (e) {}
        let condition = null;
        const diag = { desc: texts.length, cond: "none", condLine: "", price: "none", nd: false, cands: 0 };
        try {
          const labels = ["商品の状態", "状態"];
          const els = Array.from(
            document.querySelectorAll("dt, th, span, div, p, li")
          );
          for (const label of labels) {
            const hit = els.find(
              (el) => (el.textContent || "").trim() === label && el.children.length === 0
            );
            if (!hit) continue;
            const sib = hit.nextElementSibling;
            if (sib && (sib.textContent || "").trim()) {
              condition = sib.textContent.replace(/\s+/g, " ").trim().slice(0, 120);
              diag.cond = "element";
              break;
            }
            const row = hit.closest("li, tr, div");
            if (row) {
              const t = row.textContent.replace(label, "").replace(/\s+/g, " ").trim();
              if (t && t.length <= 120) {
                condition = t;
                diag.cond = "row";
                break;
              }
            }
          }
        } catch (e) {}
        if (!condition) {
          try {
            // Mercari の現行レイアウト (2026-12-02 実機確認): 「商品の状態」は
            // h3 見出しで、値は要素ではなく直後のテキスト行にあるため、
            // 上の要素ベースの探索では拾えない。本文テキストを次の
            // 見出しラベルまでの区間で切り、最初の行を値とする。
            // ページ内に同名の文言が複数ある (バナー等) ため、全出現を
            // 走査し、既知の状態ラベルで始まる行が取れた箇所を優先する。
            const bodyText = String((document.body && document.body.innerText) || "");
            const KNOWN = [
              "新品、未使用", "未使用に近い", "目立った傷や汚れなし",
              "やや傷や汚れあり", "傷や汚れあり", "全体的に状態が悪い",
              "未使用", "新品",
            ];
            let idx = 0;
            let fallbackLine = "";
            while (true) {
              const at = bodyText.indexOf("商品の状態", idx);
              if (at < 0) break;
              const rest = bodyText.slice(at + "商品の状態".length);
              const stopAt = rest.search(
                /配送料の負担|配送の方法|発送元の地域|発送までの日数|カテゴリー|商品の説明/
              );
              const seg = stopAt >= 0 ? rest.slice(0, stopAt) : rest.slice(0, 200);
              const line =
                seg
                  .split(/\n/)
                  .map((s) => s.trim())
                  .filter(Boolean)[0] || "";
              if (!fallbackLine && line) fallbackLine = line;
              const known = KNOWN.find((k) => line === k || line.startsWith(k));
              if (known) {
                condition = known;
                diag.cond = "slice";
                diag.condLine = line.slice(0, 60);
                break;
              }
              idx = at + "商品の状態".length;
            }
            if (!condition && fallbackLine && fallbackLine.length <= 60) {
              condition = fallbackLine;
              diag.cond = "slice-raw";
              diag.condLine = fallbackLine.slice(0, 60);
            }
          } catch (e) {}
        }
        // 価格: バインド時にレコードへ保存するため、商品ページの
        // 現在価格も一緒に拾う (読めなければ null)。
        let price = null;
        try {
          // readers/mercari.js (コピーの実績経路) と同じ採点方式で商品
          // オブジェクトを選ぶ。price は数値とは限らず文字列のことが
          // あるため、数値必須にすると候補がゼロになる (実障害)。
          const nd = document.getElementById("__NEXT_DATA__");
          diag.nd = !!nd;
          if (nd && nd.textContent) {
            const json = JSON.parse(nd.textContent);
            const idm = location.pathname.match(/\/item\/([A-Za-z0-9]+)/);
            const wantId = idm && idm[1];
            let best = null;
            let bestScore = -1;
            let candCount = 0;
            const seen = new Set();
            const walk = (node, depth) => {
              if (!node || typeof node !== "object" || depth > 14 || seen.has(node)) return;
              seen.add(node);
              if (!Array.isArray(node)) {
                let score = 0;
                if (wantId && node.id != null && String(node.id) === wantId) score += 100;
                if (typeof node.name === "string" && node.name.trim()) score += 2;
                if (typeof node.price === "number" && node.price > 0) score += 2;
                else if (typeof node.price === "string" && /\d/.test(node.price)) score += 2;
                if (typeof node.description === "string" && node.description) score += 1;
                if (Array.isArray(node.photos) && node.photos.length) score += 2;
                if (Array.isArray(node.thumbnails) && node.thumbnails.length) score += 1;
                if (score >= 5) {
                  candCount += 1;
                  if (score > bestScore) {
                    best = node;
                    bestScore = score;
                  }
                }
              }
              Object.values(node).forEach((v) => walk(v, depth + 1));
            };
            walk(json, 0);
            diag.cands = candCount;
            if (best && best.price != null) {
              const n =
                typeof best.price === "number"
                  ? best.price
                  : Number(String(best.price).replace(/[^\d]/g, ""));
              if (Number.isFinite(n) && n > 0) {
                price = n;
                diag.price = "nextdata";
              }
            }
          }
        } catch (e) {}
        if (price == null) {
          try {
            for (const s of document.querySelectorAll(
              'script[type="application/ld+json"]'
            )) {
              const j = JSON.parse(s.textContent);
              const offers = Array.isArray(j.offers) ? j.offers[0] : j.offers;
              if (offers && offers.price != null) {
                price = Number(offers.price);
                diag.price = "jsonld";
                break;
              }
            }
          } catch (e) {}
        }
        if (price == null) {
          const parseAmt = (t) => {
            const n = Number(String(t || "").replace(/[^\d]/g, ""));
            return Number.isFinite(n) && n > 0 ? n : null;
          };
          const pEl = document.querySelector('[data-testid="price"]');
          if (pEl) {
            price = parseAmt(pEl.textContent);
            if (price != null) diag.price = "testid";
          }
          if (price == null) {
            // readers/mercari.js の DOM 経路と同じクラス名探索。
            const cEl = document.querySelector(
              '[class*="itemPrice"], [class*="Price"]'
            );
            if (cEl) {
              price = parseAmt(cEl.textContent);
              if (price != null) diag.price = "domclass";
            }
          }
          if (price == null) {
            const els = Array.from(
              document.querySelectorAll("dt, th, span, div, p, li")
            );
            const hit = els.find(
              (el) =>
                /^(現在価格|即決価格|価格)$/.test((el.textContent || "").trim()) &&
                el.children.length === 0
            );
            if (hit) {
              const row = hit.closest("li, tr, div, dl") || hit.parentElement;
              if (row) {
                price = parseAmt(row.textContent.replace(/入札|送料|税/g, ""));
                if (price != null) diag.price = "label";
              }
            }
          }
          if (price == null) {
            // 「¥8,200」だけを持つ末端要素 (商品ページの主価格表示)。
            const leaves = Array.from(
              document.querySelectorAll("span, p, div, strong")
            );
            const hit = leaves.find(
              (el) => {
                if (el.children.length !== 0) return false;
                const t = String(el.textContent || "").trim();
                // 「¥8,200」単体、または「¥8,200（税込）…」と連結した表示。
                return /^¥[\d,]+$/.test(t) || (/^¥[\d,]+/.test(t) && t.length <= 16);
              }
            );
            if (hit) {
              price = parseAmt(hit.textContent);
              if (price != null) diag.price = "leaf";
            }
          }
          if (price == null) {
            // Yahoo の価格表示は「1,600円」形式 (¥ 記号なし・円サフィックス、
            // 「即決 1,600円（税0円）」のように末端要素が金額を持つ)。
            const hit = leaves.find(
              (el) => {
                if (el.children.length !== 0) return false;
                const t = String(el.textContent || "").trim();
                return /^[\d,]+円$/.test(t) || (/^[\d,]+円/.test(t) && t.length <= 16);
              }
            );
            if (hit) {
              price = parseAmt(hit.textContent);
              if (price != null) diag.price = "leafyen";
            }
          }
        }
        return { texts, condition, price, diag };
      },
    })
    .catch(() => null);
  const data = results && results[0] && results[0].result;
  if (data && Array.isArray(data.texts)) {
    return {
      texts: data.texts,
      condition: data.condition || null,
      price: data.price != null && Number(data.price) > 0 ? Number(data.price) : null,
      diag: data.diag || null,
    };
  }
  return { texts: [], condition: null, price: null, diag: null };
}

// 改价タスク: 在售出品の価格を変更する。
// Mercari: 編集ページの価格欄 → 「変更する」→ 商品ページの JSON-LD で検証。
// Yahoo: 商品ページの編集導線 → 開始価格/即決価格を両方新価格に →
// 商品ページで検証。入札がある場合はプラットフォーム側で変更不可の
// ため、触らずに失敗として返す (fail-closed)。
async function executePriceTask(cfg, task) {
  const stopKeepAlive = startKeepAlive();
  let tabId = null;
  const postResult = async (ok, message, actualPrice) => {
    try {
      await managerFetch(cfg, "/api/tasks/" + encodeURIComponent(task.id) + "/result", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ok: !!ok,
          message: message || null,
          // 検証済み実価格 (Mercari のみ。Yahoo は本輪では送らない)。
          actualPrice:
            actualPrice != null &&
            Number.isFinite(Number(actualPrice)) &&
            Number(actualPrice) > 0
              ? Math.round(Number(actualPrice))
              : null,
        }),
      });
    } catch (e) {
      console.warn("[FurimaCopy] price result post failed", e);
    }
  };
  try {
    // claim は pollManagerTasks 側で集中処理済み (v0.1.62)。
    const price = Number(task.newPrice);
    if (!Number.isFinite(price) || price <= 0) throw new Error("改价任务没有有效的新价格");
    await setManagerConfig({ lastStatus: "改价中: ¥" + price + " " + (task.itemUrl || "") });
    if (task.platform === "yahoo") {
      tabId = await runYahooPriceChange(cfg, task, price, postResult);
      if (tabId === -1) return; // 结果已在内部回报 (入札あり等)
    } else {
      const res = await runMercariPriceChange(task, price);
      tabId = res.tabId;
      await postResult(
        true,
        "价格已改成 ¥" + price.toLocaleString("ja-JP"),
        res.actualPrice
      );
    }
    await setManagerConfig({ lastStatus: "改价完了: ¥" + price });
  } catch (e) {
    await postResult(false, String((e && e.message) || e));
    await setManagerConfig({ lastStatus: "改价失败: " + String((e && e.message) || e) });
  } finally {
    if (tabId != null && tabId !== -1) {
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
    }
    stopKeepAlive();
  }
}

// Mercari 改价 (v0.1.62 で轮询化)。編集ページは SPA で価格欄の
// 描画が遅れることがあるため、固定待ち+単次查找をやめ、
// - 価格欄: 最大 20 秒轮询 (複数選択子、可见・有効なもの)
// - 同价短路: 現在値が目標と一致したら提交せず検証へ直行
//   (同价重跑で假报错を残さない)
// - 「変更する」: 最大 10 秒轮询して有効化を待つ
// - 提交後検証: 商品ページ実価格が目標に一致するまで最大 20 秒
//   轮询 (旧価格を読んでも即死させない)。読み取り順は表示価格
//   → meta → __NEXT_DATA__ (2026-12-18 に Mercari が撤去済み、
//   復活時の保険として最後に残す)
// - 失敗時はページ診断 (入力欄一覧・ボタン文案・URL) を报错に載せる
async function runMercariPriceChange(task, price) {
  const m = String(task.itemUrl || "").match(/\/item\/(m\d+)/);
  const itemId = m && m[1];
  if (!itemId) throw new Error("タスクの商品 ID を特定できませんでした: " + (task.itemUrl || ""));
  const tab = await chrome.tabs.create({
    url: "https://jp.mercari.com/sell/edit/" + encodeURIComponent(itemId),
    active: true,
  });
  const tabId = tab.id;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch (e) {}
  await waitForTabComplete(tabId, 45000);

  const exec = async (func, args) =>
    await chrome.scripting
      .executeScript({ target: { tabId }, func, args: args || [] })
      .then((r) => (r[0] ? r[0].result : null))
      .catch(() => null);

  const probePriceInput = () =>
    exec(() => {
      const visible = (el) => {
        const s = getComputedStyle(el);
        return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
      };
      const usable = (el) => el && visible(el) && !el.disabled && !el.readOnly;
      const byPrimary = document.querySelector('input[name="price"]');
      let input = usable(byPrimary) ? byPrimary : null;
      let via = input ? "name=price" : null;
      if (!input) {
        const inputs = Array.from(document.querySelectorAll("input")).filter(usable);
        input =
          inputs.find((i) => (i.placeholder || "").includes("価格")) ||
          inputs.find((i) => /price/i.test(i.name || "") || /price/i.test(i.id || "")) ||
          inputs.find((i) => {
            if ((i.getAttribute("inputmode") || "") !== "numeric") return false;
            let node = i;
            for (let d = 0; d < 5 && node; d++) {
              node = node.parentElement;
              if (node && (node.innerText || "").includes("販売価格")) return true;
            }
            return false;
          }) ||
          null;
        if (input) via = "fallback";
      }
      const diag = {
        url: location.href,
        title: document.title,
        inputs: Array.from(document.querySelectorAll("input"))
          .slice(0, 30)
          .map((i) => ({
            name: i.name || "",
            id: i.id || "",
            type: i.type || "",
            ph: i.placeholder || "",
            im: i.getAttribute("inputmode") || "",
            vis: visible(i),
            dis: !!i.disabled,
            ro: !!i.readOnly,
            val: String(i.value || "").slice(0, 20),
          })),
        buttons: Array.from(document.querySelectorAll("button"))
          .filter(visible)
          .map((b) => String(b.innerText || "").replace(/\s+/g, " ").trim())
          .filter(Boolean)
          .slice(0, 20),
      };
      return {
        found: !!input,
        via,
        value: input ? String(input.value || "") : null,
        diag,
      };
    });

  const digits = (v) => Number(String(v == null ? "" : v).replace(/[^\d]/g, ""));
  const diagText = (d, waitedSec) => {
    if (!d) return " (診断取得失敗)";
    const ins = (d.inputs || [])
      .map(
        (i) =>
          "name=" + i.name + "/id=" + i.id + "/type=" + i.type + "/ph=" + i.ph +
          "/im=" + i.im + "/vis=" + (i.vis ? 1 : 0) + "/dis=" + (i.dis ? 1 : 0) +
          "/ro=" + (i.ro ? 1 : 0) + "/val=" + i.val
      )
      .join("; ");
    return (
      " [診断 " + waitedSec + "s url=" + d.url + " title=" + d.title +
      " inputs: " + ins + " buttons: " + (d.buttons || []).join(" / ") + "]"
    );
  };

  // 価格欄の出現待ち (最大 20 秒)。
  let probe = null;
  const probeStart = Date.now();
  while (Date.now() - probeStart < 20000) {
    probe = await probePriceInput();
    if (probe && probe.found) break;
    await remoteSleep(500);
  }
  if (!probe || !probe.found) {
    throw new Error(
      "編集ページで価格欄が見つかりませんでした" +
        diagText(probe && probe.diag, Math.round((Date.now() - probeStart) / 1000))
    );
  }

  const currentPrice = digits(probe.value);
  if (currentPrice !== price) {
    // 価格を設定し、読み戻しで確認する (最大 3 回試行)。
    let setOk = false;
    let lastValue = probe.value;
    for (let attempt = 0; attempt < 3 && !setOk; attempt++) {
      const setRes = await exec((newPrice) => {
        const visible = (el) => {
          const s = getComputedStyle(el);
          return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        const usable = (el) => el && visible(el) && !el.disabled && !el.readOnly;
        const byPrimary = document.querySelector('input[name="price"]');
        let input = usable(byPrimary) ? byPrimary : null;
        if (!input) {
          const inputs = Array.from(document.querySelectorAll("input")).filter(usable);
          input =
            inputs.find((i) => (i.placeholder || "").includes("価格")) ||
            inputs.find((i) => /price/i.test(i.name || "") || /price/i.test(i.id || "")) ||
            inputs.find((i) => {
              if ((i.getAttribute("inputmode") || "") !== "numeric") return false;
              let node = i;
              for (let d = 0; d < 5 && node; d++) {
                node = node.parentElement;
                if (node && (node.innerText || "").includes("販売価格")) return true;
              }
              return false;
            }) ||
            null;
        }
        if (!input) return { found: false, value: null };
        const setter = Object.getOwnPropertyDescriptor(
          window.HTMLInputElement.prototype,
          "value"
        ).set;
        setter.call(input, String(newPrice));
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        input.dispatchEvent(new Event("blur", { bubbles: true }));
        return { found: true, value: input.value };
      }, [price]);
      if (setRes && setRes.found) {
        lastValue = setRes.value;
        if (digits(setRes.value) === price) setOk = true;
      }
      if (!setOk) await remoteSleep(800);
    }
    if (!setOk) {
      throw new Error("価格欄への入力を確認できませんでした: " + lastValue);
    }

    // 「変更する」の有効化待ち (最大 10 秒)。
    let clicked = false;
    const clickStart = Date.now();
    while (Date.now() - clickStart < 10000) {
      clicked = !!(await exec(() => {
        const visible = (el) => {
          const s = getComputedStyle(el);
          return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        const btns = Array.from(document.querySelectorAll("button")).filter(visible);
        const hit = btns.find(
          (b) => String(b.innerText || "").replace(/\s+/g, " ").trim() === "変更する"
        );
        if (!hit || hit.disabled) return false;
        hit.click();
        return true;
      }));
      if (clicked) break;
      await remoteSleep(500);
    }
    if (!clicked) {
      const d = await probePriceInput();
      throw new Error(
        "「変更する」ボタンが見つかりませんでした" +
          diagText(d && d.diag, Math.round((Date.now() - clickStart) / 1000))
      );
    }
    await waitForTabComplete(tabId, 45000).catch(() => {});
    await remoteSleep(1500);
  }

  // 検証: 商品ページの現在価格が新価格と一致するまで轮询する。
  await chrome.tabs.update(tabId, { url: "https://jp.mercari.com/item/" + itemId, active: true });
  await waitForTabComplete(tabId, 45000);
  const readActual = () =>
    exec((wantId) => {
      const priceEl = document.querySelector('[data-testid="price"]');
      if (priceEl) {
        const n = Number(String(priceEl.textContent || "").replace(/[^\d]/g, ""));
        if (Number.isFinite(n) && n > 0) return n;
      }
      const meta =
        document.querySelector('meta[property="product:price:amount"]') ||
        document.querySelector('meta[property="og:price:amount"]');
      if (meta) {
        const n = Number(String(meta.getAttribute("content") || "").replace(/[^\d]/g, ""));
        if (Number.isFinite(n) && n > 0) return n;
      }
      try {
        const el = document.getElementById("__NEXT_DATA__");
        if (el && el.textContent) {
          const json = JSON.parse(el.textContent);
          const cands = [];
          let nodes = 0;
          const walk = (node, depth) => {
            if (!node || typeof node !== "object" || depth > 12 || nodes > 6000) return;
            nodes += 1;
            if (!Array.isArray(node)) {
              if (
                typeof node.price === "number" && node.price > 0 &&
                typeof node.name === "string" && node.id != null
              ) {
                cands.push({ id: String(node.id), price: node.price });
              }
            }
            for (const k of Object.keys(node)) walk(node[k], depth + 1);
          };
          walk(json, 0);
          const mine = cands.find((c) => c.id === wantId);
          if (mine) return mine.price;
          if (cands.length === 1) return cands[0].price;
        }
      } catch (e) {}
      return null;
    }, [itemId]);
  let actual = null;
  const verifyStart = Date.now();
  while (Date.now() - verifyStart < 20000) {
    actual = await readActual();
    if (actual === price) break;
    await remoteSleep(2000);
  }
  if (actual !== price) {
    throw new Error("改价後の価格を確認できませんでした (商品ページ: " + actual + ")");
  }
  return { tabId, actualPrice: price };
}

async function runYahooPriceChange(cfg, task, price, postResult) {
  const m =
    String(task.itemUrl || "").match(/\/jp\/auction\/([a-zA-Z]?\d+)/) ||
    String(task.itemUrl || "").match(/^([a-zA-Z]?\d+)$/);
  const itemId = m && m[1];
  if (!itemId) throw new Error("タスクのオークション ID を特定できませんでした: " + (task.itemUrl || ""));
  const tab = await chrome.tabs.create({ url: task.itemUrl, active: true });
  const tabId = tab.id;
  try {
    await chrome.tabs.update(tabId, { autoDiscardable: false });
  } catch (e) {}
  await waitForTabComplete(tabId, 45000);
  await remoteSleep(2000);
  const probe = await probeYahooAuctionOwnership(tabId);
  if (!probe.isOwner) {
    const inList = await scanSellingListForItem(tabId, itemId);
    if (!inList) {
      await releaseManagerTask(cfg, task, "not-owner");
      await setManagerConfig({ lastStatus: "改价をキューへ返却 (所有権なし): " + itemId });
      try {
        await chrome.tabs.remove(tabId);
      } catch (e) {}
      return -1;
    }
    await chrome.tabs.update(tabId, { url: task.itemUrl, active: true });
    await waitForTabComplete(tabId, 45000);
    await remoteSleep(1500);
  }
  const bids = await readYahooBidCount(tabId);
  if (bids === null) throw new Error("入札件数を確認できなかったため、改价を中止しました");
  if (bids > 0) {
    await postResult(false, "已有 " + bids + " 件入札, 雅虎不允许改价, 请手动处理");
    try {
      await chrome.tabs.remove(tabId);
    } catch (e) {}
    return -1;
  }
  // 編集導線: 商品ページの編集リンクを踏む。実際のラベルは
  // 「オークションの編集」 (下架の「オークションの取り消し」と同系)。
  // 初版は「出品を編集」系だけ探して実機で空振りした (2026-12-02)。
  // 見つからない場合はページ上のリンク/ボタン文言を診断として
  // エラーに含め、次回は実物に合わせて直せるようにする。
  const editRes = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        const visible = (el) => {
          const s = getComputedStyle(el);
          return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        const cands = Array.from(document.querySelectorAll('a, button, [role="button"]')).filter(visible);
        const hit = cands.find((el) => {
          const t = String(el.innerText || "").replace(/\s+/g, " ").trim();
          return /オークションの編集|出品を編集|この出品を編集|出品の編集/.test(t);
        });
        if (hit) {
          hit.click();
          return { clicked: true, diag: "" };
        }
        const texts = cands
          .map((el) => String(el.innerText || "").replace(/\s+/g, " ").trim())
          .filter(Boolean);
        return { clicked: false, diag: texts.slice(0, 40).join(" | ").slice(0, 600) };
      },
    })
    .then((r) => (r[0] && r[0].result) || { clicked: false, diag: "" })
    .catch(() => ({ clicked: false, diag: "" }));
  if (!editRes.clicked) {
    throw new Error(
      "商品ページで編集リンクが見つかりませんでした。ページ上のリンク: " +
        (editRes.diag || "(なし)")
    );
  }
  await waitForTabComplete(tabId, 45000).catch(() => {});
  await remoteSleep(2000);
  // 価格欄: 実機の編集画面 (updateauction) を確認したところ (2026-12-02)、
  // 「開始価格」「即決価格」の欄は無く、価格欄は現在価格ラベルの
  // input[name="BidOrBuyPrice"] 一つだけだった。まずそれを探し、
  // 無い場合だけ行ラベル方式 (開始価格/即決価格) にフォールバックする。
  // どちらも無ければ input 名一覧を診断としてエラーに含める。
  const setRes = await chrome.scripting
    .executeScript({
      target: { tabId },
      args: [price],
      func: (newPrice) => {
        const visible = (el) => {
          const s = getComputedStyle(el);
          return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
        };
        const setVal = (input) => {
          const setter = Object.getOwnPropertyDescriptor(
            window.HTMLInputElement.prototype,
            "value"
          ).set;
          setter.call(input, String(newPrice));
          input.dispatchEvent(new Event("input", { bubbles: true }));
          input.dispatchEvent(new Event("change", { bubbles: true }));
          input.dispatchEvent(new Event("blur", { bubbles: true }));
        };
        const main = document.querySelector('input[name="BidOrBuyPrice"]');
        if (main && visible(main)) {
          if (main.disabled || main.readOnly) return { found: true, disabled: true };
          setVal(main);
          return { found: true, disabled: false, via: "BidOrBuyPrice", startValue: main.value, buyoutSet: false };
        }
        const rows = Array.from(document.querySelectorAll("tr, li, div, section"));
        const findByLabel = (label) => {
          for (const row of rows) {
            const t = String(row.innerText || "").replace(/\s+/g, " ").trim();
            if (!t.includes(label) || t.length > 220) continue;
            const input = Array.from(row.querySelectorAll('input[type="text"], input[type="number"], input:not([type])')).find(visible);
            if (input) return input;
          }
          return null;
        };
        const start = findByLabel("開始価格");
        if (start) {
          if (start.disabled || start.readOnly) return { found: true, disabled: true };
          setVal(start);
          const buyout = findByLabel("即決価格");
          let buyoutSet = false;
          if (buyout && !buyout.disabled && !buyout.readOnly) {
            setVal(buyout);
            buyoutSet = true;
          }
          return {
            found: true,
            disabled: false,
            via: "label",
            startValue: start.value,
            buyoutSet,
          };
        }
        const names = Array.from(document.querySelectorAll("input"))
          .filter(visible)
          .map((i) => i.name || i.id || i.type)
          .filter(Boolean);
        return { found: false, diag: names.slice(0, 40).join(" | ").slice(0, 600) };
      },
    })
    .then((r) => r[0] && r[0].result)
    .catch(() => null);
  if (!setRes || !setRes.found) {
    throw new Error(
      "編集ページで価格欄が見つかりませんでした。ページ上の入力欄: " +
        ((setRes && setRes.diag) || "(なし)")
    );
  }
  if (setRes.disabled) throw new Error("価格欄が編集できませんでした (入札ありの可能性)");
  if (Number(String(setRes.startValue).replace(/[^\d]/g, "")) !== price) {
    throw new Error("価格への入力を確認できませんでした: " + setRes.startValue);
  }
  // 送信: 実機 DOM (2026-12-02、ユーザーが DevTools で確認) —
  // 編集画面の主ボタンは <input type="button" class="Button Button--proceed"
  // value="確認する"> (type=submit ではない)。確認画面 (show/preview) の
  // 確定は <input type="button" class="btnEditSubmit js-btnEditSubmit"
  // value="ガイドラインに同意して 更新する">。完了画面 (config/submit) は
  // 「以下の商品の更新が完了いたしました。」と表示する。
  const clickNamedButton = async (labels) => {
    return await chrome.scripting
      .executeScript({
        target: { tabId },
        args: [labels],
        func: (wanted) => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const btns = Array.from(
            document.querySelectorAll('button, input[type="submit"], input[type="button"], a')
          ).filter(visible);
          const hit = btns.find((b) => {
            const t = String(b.innerText || b.value || "").replace(/\s+/g, " ").trim();
            return wanted.includes(t);
          });
          if (!hit || hit.disabled) return "";
          const t = String(hit.innerText || hit.value || "").replace(/\s+/g, " ").trim();
          hit.click();
          return t;
        },
      })
      .then((r) => (r[0] && r[0].result) || "")
      .catch(() => "");
  };
  const clickConfirmSubmit = async () => {
    return await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const byClass = document.querySelector(".js-btnEditSubmit, .btnEditSubmit");
          if (byClass && visible(byClass) && !byClass.disabled) {
            byClass.click();
            return String(byClass.value || byClass.innerText || "btnEditSubmit");
          }
          const btns = Array.from(
            document.querySelectorAll('button, input[type="submit"], input[type="button"], a')
          ).filter(visible);
          const hit = btns.find((b) => {
            const t = String(b.innerText || b.value || "").replace(/\s+/g, " ").trim();
            return (
              t === "更新する" || t === "変更する" || t === "出品する" ||
              t === "変更を確定する" ||
              (t.includes("ガイドラインに同意して") && /(更新する|変更する)/.test(t))
            );
          });
          if (!hit || hit.disabled) return "";
          const t = String(hit.innerText || hit.value || "").replace(/\s+/g, " ").trim();
          hit.click();
          return t;
        },
      })
      .then((r) => (r[0] && r[0].result) || "")
      .catch(() => "");
  };
  const pageState = async () =>
    await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const bodyText = String((document.body && document.body.innerText) || "");
          const done = /更新が完了|変更が完了|編集が完了|完了いたしました|完了しました/.test(bodyText);
          const visible = (el) => {
            const s = getComputedStyle(el);
            return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
          };
          const texts = Array.from(document.querySelectorAll('button, input[type="submit"], input[type="button"], a'))
            .filter(visible)
            .map((b) => String(b.innerText || b.value || "").replace(/\s+/g, " ").trim())
            .filter(Boolean);
          return { done, texts: texts.slice(0, 40) };
        },
      })
      .then((r) => (r[0] && r[0].result) || { done: false, texts: [] })
      .catch(() => ({ done: false, texts: [] }));
  const firstClicked = await clickNamedButton(["確認する", "変更する", "出品する", "更新する", "変更を確認する"]);
  if (!firstClicked) throw new Error("編集ページで送信ボタン (確認する等) が見つかりませんでした");
  await waitForTabComplete(tabId, 45000).catch(() => {});
  await remoteSleep(2000);
  let st = await pageState();
  if (!st.done) {
    const second = await clickConfirmSubmit();
    if (second) {
      await waitForTabComplete(tabId, 45000).catch(() => {});
      await remoteSleep(1500);
      for (let i = 0; i < 10; i++) {
        st = await pageState();
        if (st.done) break;
        await remoteSleep(1500);
      }
    }
  }
  // 検証: 商品ページの現在価格 (入札 0 件なら開始価格) が新価格と一致。
  // JSON-LD で読めなければ編集ページの価格欄の値で確かめる。
  // 完了表示が確認できていて価格が読み取れない場合は「更新完了の
  // 検出」をもって成功とする (別の価格が読めた場合だけ失敗にする)。
  await chrome.tabs.update(tabId, { url: task.itemUrl, active: true });
  await waitForTabComplete(tabId, 45000);
  await remoteSleep(2000);
  let actual = await chrome.scripting
    .executeScript({
      target: { tabId },
      func: () => {
        try {
          for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
            const j = JSON.parse(s.textContent);
            const offers = Array.isArray(j.offers) ? j.offers[0] : j.offers;
            if (offers && offers.price != null) return Number(offers.price);
          }
        } catch (e) {}
        return null;
      },
    })
    .then((r) => (r[0] ? r[0].result : null))
    .catch(() => null);
  if (actual !== price) {
    await chrome.tabs.update(tabId, {
      url: "https://auctions.yahoo.co.jp/sell/jp/show/updateauction?aID=" + encodeURIComponent(itemId),
      active: true,
    });
    await waitForTabComplete(tabId, 45000).catch(() => {});
    await remoteSleep(1500);
    const fieldVal = await chrome.scripting
      .executeScript({
        target: { tabId },
        func: () => {
          const input = document.querySelector('input[name="BidOrBuyPrice"]');
          return input ? input.value : null;
        },
      })
      .then((r) => (r[0] ? r[0].result : null))
      .catch(() => null);
    if (fieldVal != null && Number(String(fieldVal).replace(/[^\d]/g, "")) === price) {
      actual = price;
    }
  }
  if (actual !== price && !(st.done && actual == null)) {
    throw new Error(
      "改价後の価格を確認できませんでした (商品ページ: " + actual + " / 完了表示: " +
        (st.done ? "あり" : "なし") + ")"
    );
  }
  await postResult(true, "价格已改成 ¥" + price.toLocaleString("ja-JP"));
  return tabId;
}

function normalizeListingTitle(s) {
  return String(s || "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[…\.]+$/, "");
}

// 再出品で公開された現在の出品 ID を特定する（ユーザー指定の手順
// 2026-11-26）: 一覧は残り時間の長い順で開き、出品したばかりの商品が
// 来るはずの 1 ページ目を最大 3 回まで再読み込みして探す。それでも
// 見つからなければ 2 ページ目以降を最大 10 ページまでめくり、
// それでも見つからなければ null（呼び出し側でエラーにする）。
// 旧 ID が見つかればその時点で確定。新 ID はタイトルが一意に一致する
// 出品とみなす（同名出品の取り違えを避けるため、全ページ見てから判定）。
async function resolveYahooRelistedId(tabId, oldId, title) {
  const byId = new Map();
  const merge = (entries) => {
    for (const e of entries) {
      const prev = byId.get(e.id);
      if (!prev || (e.title && e.title.length > (prev.title || "").length)) {
        byId.set(e.id, e);
      }
    }
  };
  const extractPage = async () => {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const links = Array.from(document.querySelectorAll("a[href]"));
        const entries = [];
        const rowPriceOf = (a) => {
          let row = a.closest("tr") || a.closest("li");
          if (!row) {
            let el = a;
            for (let i = 0; i < 6 && el; i++) {
              el = el.parentElement;
              if (!el) break;
              const t = String(el.innerText || "");
              if (/(\u00a5|\uffe5|\u5186)/.test(t) && t.length <= 400) { row = el; break; }
            }
          }
          if (!row) return null;
          const t = String(row.innerText || row.textContent || "");
          const m = t.match(/(?:\u00a5|\uffe5)\s*([\d,]+)/) || t.match(/([\d,]+)\s*\u5186/);
          if (!m) return null;
          const n = Number(m[1].replace(/,/g, ""));
          return Number.isFinite(n) && n > 0 ? n : null;
        };
        let nextUrl = null;
        for (const a of links) {
          try {
            const u = new URL(a.href, location.href);
            const m = u.pathname.match(/^\/jp\/auction\/([a-zA-Z]?\d+)$/);
            if (m) {
              entries.push({
                id: m[1],
                title: String(a.innerText || "").replace(/\s+/g, " ").trim(),
                price: typeof rowPriceOf === "function" ? rowPriceOf(a) : null,
              });
            }
          } catch (e) {
            /* 解析できないリンクは無視する */
          }
        }
        for (const a of links) {
          const label = (a.innerText || a.getAttribute("aria-label") || "")
            .replace(/\s+/g, " ")
            .trim();
          try {
            const u = new URL(a.href, location.href);
            if (
              u.pathname === "/my/selling" &&
              u.href !== location.href &&
              /^(次へ|次のページ|›|»)/.test(label)
            ) {
              nextUrl = u.href;
              break;
            }
          } catch (e) {
            /* 解析できないリンクは無視する */
          }
        }
        return { entries, nextUrl };
      },
    });
    const r = results[0] && results[0].result;
    return r || null;
  };

  // フェーズ1: 1 ページ目を最大 3 回（初回 + 再読み込み 2 回）探す。
  await chrome.tabs.update(tabId, {
    url: YAHOO_SELLING_SORTED_URL,
    active: true,
  });
  if (!(await waitForTabComplete(tabId, 45000))) return null;
  await remoteSleep(1200);
  let nextUrl = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    if (attempt > 0) {
      await remoteSleep(5000);
      try {
        await chrome.tabs.reload(tabId);
      } catch (e) {
        /* 再読み込みに失敗したらそのまま読み直す */
      }
      if (!(await waitForTabComplete(tabId, 45000))) return null;
      await remoteSleep(800);
    }
    const r = await extractPage();
    if (!r) return null;
    merge(r.entries);
    nextUrl = r.nextUrl;
    if (byId.has(oldId)) return oldId;
  }
  // フェーズ2: 2 ページ目以降を最大 10 ページ目までめくる。
  for (let page = 1; page < 10 && nextUrl; page++) {
    await chrome.tabs.update(tabId, { url: nextUrl, active: true });
    if (!(await waitForTabComplete(tabId, 45000))) break;
    await remoteSleep(800);
    const r = await extractPage();
    if (!r) break;
    merge(r.entries);
    nextUrl = r.nextUrl;
    if (byId.has(oldId)) return oldId;
  }
  if (title) {
    const target = normalizeListingTitle(title);
    if (target) {
      // 再出品のタイトルは元の出品と同一になる（途中で編集されない）ため、
      // 完全一致だけで特定する。前方一致のような曖昧マッチは、タイトルが
      // 前方一致になる別出品（例:「AY342 …」と「AY342 …（電球色）
      // 2個セット」）まで候補に数えてしまい、一意に決められず失敗する
      // （2026-11-27 の事故）。ユーザー指定で曖昧マッチは使わない。
      const exact = Array.from(byId.values()).filter(
        (e) => e.id !== oldId && normalizeListingTitle(e.title) === target
      );
      if (exact.length === 1) return exact[0].id;
    }
  }
  return null;
}

// 終了したオークションの商品ページからタイトルを取得する（再出品後の
// 新 ID 特定に使う）。取得できなければ空文字。
// 終了したオークションの商品ページからタイトルと「落札者がいたか」を
// 取得する。落札の判定材料: 落札者/落札価格の表示がある、または入札件数
// が 1 件以上なら落札者あり。入札 0 件で落札表示が無ければ落札者なし。
// どちらとも取れなければ winner=null（呼び出し側は一覧確認にフォール
// バックする）。落札者なしの再出品は同一 ID で再開されるため、完了
// ページ到達だけで成功とできる（ユーザー指定 2026-11-26）。
async function getYahooAuctionInfo(tabId, itemId) {
  await chrome.tabs.update(tabId, {
    url: "https://auctions.yahoo.co.jp/jp/auction/" + encodeURIComponent(itemId),
    active: true,
  });
  if (!(await waitForTabComplete(tabId, 45000))) return { title: "", winner: null };
  await remoteSleep(1500);
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const h1 = document.querySelector("h1");
        let t = h1 ? String(h1.innerText || "").replace(/\s+/g, " ").trim() : "";
        if (!t) {
          const og = document.querySelector('meta[property="og:title"]');
          t = og ? String(og.getAttribute("content") || "").trim() : "";
        }
        if (!t) {
          t = String(document.title || "")
            .replace(/\s*-\s*Yahoo!オークション.*$/, "")
            .trim();
        }
        const body = String(
          document.body ? document.body.innerText || "" : ""
        );
        const bidMatch = body.match(/入札件数\s*[:：]?\s*(\d+)\s*件/);
        const bids = bidMatch ? parseInt(bidMatch[1], 10) : null;
        const hasWinnerMark = /落札者\s*[:：]|落札価格\s*[:：]/.test(body);
        let winner = null;
        if (hasWinnerMark || (bids !== null && bids > 0)) winner = true;
        else if (bids === 0) winner = false;
        return { title: t, winner };
      },
    });
    const r = results[0] && results[0].result;
    return r && typeof r === "object"
      ? { title: r.title || "", winner: r.winner }
      : { title: "", winner: null };
  } catch (e) {
    return { title: "", winner: null };
  }
}

async function getYahooAuctionTitle(tabId, itemId) {
  const info = await getYahooAuctionInfo(tabId, itemId);
  return info.title;
}

async function processYahooRelistItem(tabId, item, opts) {
  // opts.skipListVerify: 落札者なし一括再出品専用（ユーザー指定 2026-11-26）。
  // 無落札の再出品は同一 ID で再開されることが実地検証済みで、完了ページ
  // （出品手続きが完了しました）自体が Yahoo の受付確認になるため、
  // 出品中一覧の走査確認を省略し、同じ ID のまま成功として返す。
  // 管理タスク経由（落札あり→新 ID）では、完了ページの
  // 「このオークションの商品ページを見る」リンクから新 ID を取る
  // （ユーザー指定 2026-12-02: 出品中一覧は引かない）。
  const skipListVerify = !!(opts && opts.skipListVerify);
  const url =
    "https://auctions.yahoo.co.jp/sell/jp/show/resubmit?aID=" +
    encodeURIComponent(item.id);
  await chrome.tabs.update(tabId, { url, active: true });
  // 前の商品の完了ページが残ったまま判定すると、未処理の商品を成功と
  // 誤判定したり商品 ID 不一致で止まったりするため、この商品の
  // 再出品 URL に実際に遷移したことを確認してから進む。
  let onTargetPage = false;
  for (let i = 0; i < 40; i++) {
    try {
      const t = await chrome.tabs.get(tabId);
      const u = new URL(t.url || "");
      if (
        u.origin === "https://auctions.yahoo.co.jp" &&
        u.pathname === "/sell/jp/show/resubmit" &&
        u.searchParams.get("aID") === item.id
      ) {
        onTargetPage = true;
        break;
      }
    } catch (e) {
      /* タブ取得に失敗したら次のポーリングで再確認する */
    }
    await remoteSleep(500);
  }
  if (!onTargetPage) {
    throw new Error(
      "再出品ページへの移動を確認できませんでした（商品 ID: " + item.id + "）"
    );
  }
  if (!(await waitForTabComplete(tabId, 45000))) {
    throw new Error("再出品フォームの読み込みがタイムアウトしました");
  }
  await remoteSleep(1800);

  let finalSubmitClicked = false;
  let reviewClicks = 0;
  let verifyAttempts = 0;
  let lastCompletionTitle = "";
  for (let attempt = 0; attempt < 30; attempt++) {
    const page = await inspectAndAdvanceYahooRelist(
      tabId,
      item.id,
      reviewClicks,
      finalSubmitClicked
    );
    if (!page) throw new Error("再出品ページから応答がありませんでした");
    if (page.completionTitle) lastCompletionTitle = page.completionTitle;
    if (page.status === "success" && page.listingId) {
      return { success: true, listingId: page.listingId };
    }
    if (page.status === "success" || page.status === "verify") {
      if (skipListVerify || (opts && opts.winnerKnown === false)) {
        // 落札者なし再出品: 完了ページ到達 = 成功。同一 ID で再開される
        // ため出品中一覧の確認はしない（ユーザー指定 2026-11-26）。
        return { success: true, listingId: item.id };
      }
      // 落札あり再出品は新しい ID で公開される。新 ID は完了ページの
      // 「このオークションの商品ページを見る」リンクから取る
      // （inspect 側で抽出済みなら success + listingId で既に返っている）。
      // リンクの描画が遅れることがあるため数回だけ再確認し、それでも
      // 取れなければ、出品中一覧は引かずに失敗として返す
      // （ユーザー指定 2026-12-02: 一覧走査はしない）。
      verifyAttempts++;
      if (verifyAttempts <= 8) {
        await remoteSleep(1500);
        continue;
      }
      throw new Error(
        "再出品は完了しましたが、完了ページで新しい出品 ID を確認できませんでした。重複送信を避けるため処理を停止しました"
      );
    }
    if (page.status === "error") {
      // 描画直後でボタンがまだ無い等の一過性エラーは、数回だけ待って再試行する。
      if (attempt < 4 && /見つかりませんでした/.test(page.error || "")) {
        await remoteSleep(2000);
        continue;
      }
      throw new Error(page.error || "再出品ページを確認できませんでした");
    }
    if (page.status === "clicked") {
      if (page.kind === "submit") finalSubmitClicked = true;
      else reviewClicks++;
      await waitForTabComplete(tabId, 30000);
      await remoteSleep(1200);
      continue;
    }
    await remoteSleep(1200);
  }
  throw new Error(
    finalSubmitClicked
      ? "送信後の完了表示を確認できませんでした。重複送信を避けるため処理を停止しました"
      : "再出品の完了を確認できず、処理を停止しました"
  );
}

async function runYahooRelist(tabId, requestedIds, run) {
  const stopKeepAlive = startKeepAlive();
  let workTabId = null;
  let keepWorkTab = false;
  let items = [];
  let completed = 0;
  try {
    items = await scanYahooClosedTab(tabId);
    const liveIds = items.map((item) => item.id);
    if (!sameYahooRelistIds(liveIds, requestedIds)) {
      throw new Error("確認後に対象ページの商品が変わりました。もう一度対象を確認してください");
    }
    if (!items.length) throw new Error("現在ページに再出品できる商品がありません");

    await setYahooRelistState({
      status: "running",
      total: items.length,
      completed: 0,
      currentId: null,
      message: "開始準備中",
    });
    const workTab = await chrome.tabs.create({ active: true });
    workTabId = workTab.id;

    for (let index = 0; index < items.length; index++) {
      if (run.stopRequested) break;
      const item = items[index];
      run.currentId = item.id;
      await setYahooRelistState({
        status: "running",
        total: items.length,
        completed,
        currentId: item.id,
        message: "処理中 " + (index + 1) + "/" + items.length + "：" + item.title,
      });
      await processYahooRelistItem(workTabId, item, { skipListVerify: true });
      completed++;
      run.currentId = null;
      await setYahooRelistState({
        status: "running",
        total: items.length,
        completed,
        currentId: item.id,
        message: "再出品を確認しました " + completed + "/" + items.length,
      });
    }

    const stopped = run.stopRequested || completed < items.length;
    await setYahooRelistState({
      status: stopped ? "stopped" : "completed",
      total: items.length,
      completed,
      currentId: run.currentId || null,
      message: stopped
        ? "停止しました（再出品済み " + completed + "/" + items.length + " 件）"
        : "現在ページの未落札商品をすべて再出品しました",
    });
  } catch (e) {
    keepWorkTab = !!workTabId;
    await setYahooRelistState({
      status: "error",
      total: items.length,
      completed,
      currentId: run.currentId || null,
      message: String((e && e.message) || e),
    });
  } finally {
    if (workTabId && !keepWorkTab) {
      try {
        await chrome.tabs.remove(workTabId);
      } catch (e) {
        /* Tab may already be closed. */
      }
    }
    if (yahooRelistRun === run) yahooRelistRun = null;
    releasePageWork("yahooRelist");
    stopKeepAlive();
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== "string" || !msg.type.startsWith("FurimaYahooRelist")) {
    return false;
  }

  if (msg.type === "FurimaYahooRelistPreview") {
    const tabId = sender.tab && sender.tab.id;
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: false, error: "Yahoo! オークションのタブから実行してください" });
      return false;
    }
    // タスク/スキャン実行中はページスキャンをしない (v0.1.62)。
    // プレビュー中もロックを取り、途中でタスクが割り込まない。
    if (!acquirePageWork("yahooRelist")) {
      sendResponse({ ok: false, error: "管理タスクまたはスキャンが実行中です。完了後に実行してください" });
      return false;
    }
    scanYahooClosedTab(tabId)
      .then((items) => sendResponse({ ok: true, items }))
      .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }))
      .finally(() => releasePageWork("yahooRelist"));
    return true;
  }

  if (msg.type === "FurimaYahooRelistStart") {
    if (yahooRelistRun) {
      sendResponse({ ok: false, error: "Yahoo! 再出品を実行中です" });
      return false;
    }
    if (!Array.isArray(msg.ids) || !msg.ids.length) {
      sendResponse({ ok: false, error: "再出品対象がありません" });
      return false;
    }
    const tabId = sender.tab && sender.tab.id;
    if (!Number.isInteger(tabId)) {
      sendResponse({ ok: false, error: "Yahoo! オークションの対象ページから実行してください" });
      return false;
    }
    // 管理タスク/スキャンと同時にページ作業をしない (v0.1.62)。
    // ロックは同期的に取り、run の終了で解放する。
    if (!acquirePageWork("yahooRelist")) {
      sendResponse({ ok: false, error: "管理タスクまたはスキャンが実行中です。完了後に実行してください" });
      return false;
    }
    const run = { stopRequested: false };
    yahooRelistRun = run;
    runYahooRelist(tabId, msg.ids, run).catch(async (e) => {
      await setYahooRelistState({
        status: "error",
        total: msg.ids.length,
        completed: 0,
        currentId: null,
        message: String((e && e.message) || e),
      });
      if (yahooRelistRun === run) yahooRelistRun = null;
      releasePageWork("yahooRelist");
    });
    sendResponse({ ok: true });
    return false;
  }

  if (msg.type === "FurimaYahooRelistStop") {
    if (!yahooRelistRun) {
      sendResponse({ ok: false, error: "実行中の Yahoo! 再出品はありません" });
      return false;
    }
    yahooRelistRun.stopRequested = true;
    sendResponse({ ok: true });
    return false;
  }

  return false;
});
