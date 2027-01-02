'use strict'

import { app, protocol, BrowserWindow, ipcMain,shell ,dialog,desktopCapturer, net, Menu, clipboard, Tray, nativeImage  } from 'electron'
import  fs   from 'fs'
import { exec  } from 'child_process'
import { pathToFileURL } from 'url'
import { pipeline } from 'stream/promises'
import { autoUpdater } from 'electron-updater'

// createProtocol の自前実装（旧 vue-cli-plugin-electron-builder/lib の置き換え）。
// 新しい Electron では registerFileProtocol が廃止されたため protocol.handle を使う。
// app:// へのリクエストを、アプリのフォルダ（__dirname）内のファイルで返す。
function createProtocol(scheme) {
  protocol.handle(scheme, (request) => {
    let filePath = '/index.html'
    try {
      const u = new URL(request.url)
      if (u.pathname && u.pathname !== '/') filePath = decodeURIComponent(u.pathname)
    } catch (e) {}
    return net.fetch(pathToFileURL(path.join(__dirname, filePath)).href)
  })
}
import axios from 'axios';
import path from 'path';
import os from 'os';
import puppeteer from 'puppeteer-core';
import crypto from 'crypto';
import { createManagerServer } from './manager-server';
import { createInventoryV2, conditionStockTotal, parseListingId } from './inventory-v2';
import { productImagePathFromRequest } from './utils/product-image'
const { prepareUserDataDirectory } = require('./utils/user-data')
const { createDatastores } = require('./main/datastores')
const { createRelistTasks } = require('./main/relist-tasks')
const { createDelist } = require('./main/delist')
const { registerInventoryIpc } = require('./main/ipc-inventory')
const { registerHealthIpc, applyHealthScanResult, applyCodeScanResult } = require('./main/ipc-health')
const { createSoDoc, registerSoIpc } = require('./main/so-doc')
const { createSoDelist } = require('./main/so-delist')
const { registerTaskIpc } = require('./main/ipc-tasks')
const { syncExtensionBundle, readVersion } = require('./main/extension-sync')


const isDevelopment = process.env.NODE_ENV !== 'production'
let db = null
let getAll = null
let tasksDb = null
let userDataDir = ''

function getChromiumExecutablePath() {
  const chromiumRelativePath = path.join(
    'app',
    '.local-chromium',
    'win64-1045629',
    'chrome-win',
    'chrome.exe'
  )
  const candidates = [
    path.join(path.dirname(app.getPath('exe')), chromiumRelativePath),
    path.join(app.getAppPath(), chromiumRelativePath),
    path.resolve(chromiumRelativePath),
  ]
  const executablePath = candidates.find((candidate) => fs.existsSync(candidate))
  if (!executablePath) {
    throw new Error('Bundled Chromium is missing. Expected app/.local-chromium/win64-1045629/chrome-win/chrome.exe.')
  }
  return executablePath
}

function reportImageWorkflowError(sender, operation, error) {
  console.error(`[${operation}] failed`, error)
  if (!sender || sender.isDestroyed()) return
  const detail = error && error.message ? error.message : String(error)
  sender.send('add_error_done', `${operation}失败：${detail}`)
}

// ---- 出品管理プログラム連携サーバ（FurimaCopy 拡張との通信、v0.9.0） --------
// localhost 専用の小さな HTTP サーバを立て、拡張機能へ「自動出品タスク」を
// 渡す。トークンは初回起動時に生成してユーザーデータ領域に保存する
// （拡張機能のポップアップに同じトークンを入力して使う）。
// タスクは tasks.db にも保存し、再起動時に pending 分を復元する。
let managerServer = null
let managerInfo = { port: 17342, token: '', running: false, lanListen: false, lanActive: false, lanError: null, lanAddresses: [], lanRestartRequired: false }

// ---- 同梱拡張の配置（v0.2.18） ------------------------------------------
// インストール済みアプリに同梱された FurimaCopy 拡張（app/extension）を、
// 起動時に Chrome が読み込んでいる実フォルダへ同期する。同期が終わった
// 版番号だけを deployedExtVersion に入れ、サーバ経由で拡張へ知らせる
// （拡張は空き時間に自己再読み込みして追いつく、拡張側 v0.12.30）。
// 配置先フォルダは連携情報モーダルから手入力できる（manager.json の
// extPaths に保存）。未設定時の既定値は従来の 2 フォルダ。正規フォルダ
// （ユーザーデータ/extension）へは常時配置する。
let deployedExtVersion = null
const DEFAULT_EXT_DEPLOY_PATHS = [
  'G:\\project\\furima-copy-extension',
  'D:\\tools\\furima-copy-extension',
]
let currentExtDeployPaths = DEFAULT_EXT_DEPLOY_PATHS.slice()

function sanitizeExtPaths(list) {
  const out = []
  for (const p of Array.isArray(list) ? list : []) {
    const s = String(p || '').trim()
    if (s && !out.includes(s)) out.push(s)
  }
  return out.slice(0, 10)
}

function findExtensionBundleDir() {
  const rel = path.join('app', 'extension')
  const candidates = [
    path.join(path.dirname(app.getPath('exe')), rel),
    path.join(app.getAppPath(), rel),
    path.resolve(rel),
  ]
  return candidates.find((c) => fs.existsSync(path.join(c, 'manifest.json'))) || null
}

function deployBundledExtension() {
  try {
    const bundleDir = findExtensionBundleDir()
    if (!bundleDir) {
      console.log('[ext-sync] bundled extension not found; skipped')
      return
    }
    const canonical = path.join(userDataDir, 'extension')
    const targets = [
      // 正規フォルダ（管理プログラム所有、掃除あり）
      { dir: canonical, prune: true },
    ]
    // 手入力の配置先（無ければ作る。削除はしない＝ .git 等が同居しうるため）
    for (const p of currentExtDeployPaths) {
      if (path.resolve(p).toLowerCase() !== canonical.toLowerCase()) {
        targets.push({ dir: p })
      }
    }
    const r = syncExtensionBundle({ bundleDir, targets })
    if (r.ok) {
      deployedExtVersion = r.version
      console.log('[ext-sync] deployed extension v' + r.version, JSON.stringify(r.results))
    } else {
      console.warn('[ext-sync] deployment failed:', r.error || JSON.stringify(r.results))
    }
  } catch (e) {
    console.warn('[ext-sync] deployment error:', e && e.message)
  }
  ensureExternalExtensionRegistration()
}

// ---- 外部拡張レジストリ配布 (v0.1.32) ----------------------------------
// 同梱の署名済み crx (app/furima-copy.crx) を Chrome / Edge の外部拡張
// レジストリ (HKCU) に登録する。ブラウザは次回起動時に全プロファイルへ
// 自動で入れる (初回だけ利用者が有効化スイッチを押す必要がある =
// Chrome のアンチハイジャック仕様)。拡張 ID は署名鍵から決まる固定値。
// 解包フォルダ配置 (上の deploy) とは別チャネルで、両方あってもよい
// (同一プロファイルで両方有効にすると二重に動くので、利用側は
// どちらか片方だけを有効にする)。
const EXTERNAL_EXT_ID = 'mcfpoeobebngfmadacndadhbjlhlaojb'

function findBundledCrx() {
  const rel = path.join('app', 'furima-copy.crx')
  const candidates = [
    path.join(path.dirname(app.getPath('exe')), rel),
    path.join(app.getAppPath(), rel),
    path.resolve(rel),
  ]
  return candidates.find((c) => fs.existsSync(c)) || null
}

function ensureExternalExtensionRegistration() {
  try {
    if (!app.isPackaged) return
    if (!deployedExtVersion) return
    const crx = findBundledCrx()
    if (!crx) return
    const hives = [
      'HKCU\\Software\\Google\\Chrome\\Extensions\\',
      'HKCU\\Software\\Microsoft\\Edge\\Extensions\\',
    ]
    for (const hive of hives) {
      const key = hive + EXTERNAL_EXT_ID
      exec('reg add "' + key + '" /v path /t REG_SZ /d "' + crx + '" /f', () => {})
      exec('reg add "' + key + '" /v version /t REG_SZ /d "' + deployedExtVersion + '" /f', () => {})
    }
    console.log('[ext-reg] registered external extension', EXTERNAL_EXT_ID, deployedExtVersion, crx)
  } catch (e) {
    console.warn('[ext-reg] registration error:', e && e.message)
  }
}

// ---- v0.2.0: 状態・出品レコード・ノードのデータ層 -------------------------
let inventory = null
let conditionsDb = null
let listingsDb = null
let nodesDb = null
let defaultConditionId = null
// サーバの可視判定用に、ノード名をメモリにも持つ（DB が正）。
const nodeInfoCache = new Map()

function dbFindOne(dbInst, query) {
  return new Promise((resolve, reject) => {
    dbInst.findOne(query, (err, doc) => (err ? reject(err) : resolve(doc)))
  })
}
function dbUpdate(dbInst, query, upd) {
  return new Promise((resolve, reject) => {
    dbInst.update(query, upd, {}, (err, n) => (err ? reject(err) : resolve(n)))
  })
}

// 商品の状態別在庫を書き換え、sku（合計）も同期する。
async function setConditionStock(product, conditionId, nextStock) {
  const stockMap = Object.assign({}, product.condition_stock || {})
  stockMap[conditionId] = Math.max(0, Number(nextStock || 0))
  const total = Object.values(stockMap).reduce((a, b) => a + Math.max(0, Number(b || 0)), 0)
  await dbUpdate(db, { product_no: product.product_no }, { $set: { condition_stock: stockMap, sku: total } })
  return total
}

// 抽出モジュール（src/main/*）へ渡す共有コンテキスト。実体はこのファイルの
// モジュール状態で、getter 経由で常に最新を返す（初期化順序に依存しない）。
const ctx = {
  get win() { return window },
  get userDataDir() { return userDataDir },
  get db() { return db },
  get tasksDb() { return tasksDb },
  get conditionsDb() { return conditionsDb },
  setConditionStock,
  get inventory() { return inventory },
  get managerServer() { return managerServer },
  get defaultConditionId() { return defaultConditionId },
  nodeInfoCache,
  dbFindOne,
  dbUpdate,
  refreshRenderer,
  sendTaskList,
  sendInventoryMeta,
  // 実体は初期化スコープ内で割り当てられる（無い間は無処理）。
  persistTask: () => {},
}

// 再出品タスクまわりは src/main/relist-tasks.js へ分離。このファイル内では
// 従来どおりの名前で使う。
const {
  normalizeMercariUrl,
  normalizeYahooUrl,
  platformBinding,
  hasActiveRelistTask,
  hasActiveTaskForRecord,
  createRelistTaskForRecord,
  createRelistTask,
} = createRelistTasks(ctx)
ctx.platformBinding = platformBinding
ctx.hasActiveRelistTask = hasActiveRelistTask
ctx.createRelistTaskForRecord = createRelistTaskForRecord

// 自動下架まわりは src/main/delist.js へ分離。
// So 分支では delist.js から「タスク作成」と「手動エントリ」だけを借り、
// 判定本体は so-delist.js (在庫は文档から) を使う。主线の evaluateDelist
// (商品のローカル在庫を読む) は分支では一切呼ばない。
const {
  createDelistTaskForRecord,
  ensureManualDelistEntry,
} = createDelist(ctx)
ctx.createDelistTaskForRecord = createDelistTaskForRecord

// So 分支: 腾讯文档モジュール (whenReady で初期化) と下架判定。
let soDoc = null
const { evaluateSoDelist } = createSoDelist(ctx, {
  createDelistTaskForRecord,
  ensureManualDelistEntry,
})
ctx.soDelistWithStock = evaluateSoDelist
async function evaluateGroupDelist(productNo, condId, stockHint) {
  if (soDoc) return soDoc.evaluateGroup(productNo, condId, stockHint)
  return { skipped: true }
}
ctx.evaluateDelist = evaluateGroupDelist

// 商品データの変更後、レンダラが現在の検索条件で再取得できるよう通知する。
function refreshRenderer() {
  if (window && !window.isDestroyed()) {
    window.webContents.send('products_updated', getAll())
  }
}

// レンダラーへ最新のタスク一覧を送る（タスク管理画面用）
function sendTaskList() {
  if (!window || window.isDestroyed()) return
  const list = managerServer
    ? [...managerServer.tasks.values()].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      )
    : []
  window.webContents.send('tasks_list', list)
}

// レンダラーへ状態・レコード・ノードの一覧を送る（v0.2.0 UI 用）。
async function sendInventoryMeta() {
  if (!inventory || !window || window.isDestroyed()) return
  try {
    const [conditions, listings, nodes] = await Promise.all([
      inventory.listConditions(),
      inventory.listListings(),
      inventory.listNodes(),
    ])
    window.webContents.send('inventory_meta', { conditions, listings, nodes })
  } catch (e) {
    console.error('[manager] failed to send inventory meta', e)
  }
}

// 従来のバインドモーダル（プラットフォーム別）からの保存を、レコード
// 方式へ読み替える。対象は指定状態（既定は既定状態）の先頭レコード。
// 既定状態のレコードは旧フィールドへも二重書きする。
async function saveBindingFromIpc(platform, data) {
  const bind = platformBinding(platform)
  const productNo = String((data && data.product_no) || '').trim()
  const rawItemUrl = String((data && data.itemUrl) || '').trim()
  const itemUrl = rawItemUrl ? bind.normalize(rawItemUrl) : null
  const autoRestock = !!(data && data.auto_restock)
  if (!productNo) return { ok: false, error: '商品管理番号が指定されていません。' }
  if ((rawItemUrl && !itemUrl) || (autoRestock && !itemUrl)) {
    return {
      ok: false,
      error:
        platform === 'yahoo'
          ? '有効な Yahoo!オークション商品 URL またはオークション ID を入力してください。'
          : '有効な Mercari 商品 URL または商品 ID を入力してください。',
    }
  }
  if (!inventory || !defaultConditionId) return { ok: false, error: 'データ層が初期化されていません。' }
  const product = await dbFindOne(db, { product_no: productNo })
  if (!product) return { ok: false, error: '商品が見つかりません。' }
  const condId = (data && data.condition_id) || defaultConditionId
  const records = (await inventory.listListings(productNo)).filter(
    (r) => r.platform === platform && r.condition_id === condId
  )
  if (!itemUrl) {
    if (records.length > 1) {
      return { ok: false, error: 'この状態には複数のレコードがあります。参照詳細から削除してください。' }
    }
    if (records.length === 1) await inventory.deleteListing(records[0]._id)
    if (condId === defaultConditionId) {
      await dbUpdate(db, { product_no: productNo }, { $set: { [bind.refField]: null, [bind.autoField]: false } })
    }
    return { ok: true, itemUrl: null, autoRestock: false }
  }
  const saved = records.length
    ? await inventory.saveListing({
        id: records[0]._id,
        product_no: productNo,
        condition_id: condId,
        platform,
        itemUrl,
        auto_restock: autoRestock,
        node_id: data.node_id,
      })
    : await inventory.saveListing({
        product_no: productNo,
        condition_id: condId,
        platform,
        itemUrl,
        auto_restock: autoRestock,
        node_id: data.node_id,
      })
  if (!saved.ok) return { ok: false, error: saved.error }
  if (condId === defaultConditionId) {
    await dbUpdate(db, { product_no: productNo }, { $set: { [bind.refField]: itemUrl, [bind.autoField]: autoRestock } })
  }
  return { ok: true, itemUrl, autoRestock }
}

function startManagerServer() {
  if (managerServer) return
  const cfgPath = path.join(userDataDir, 'manager.json')
  let cfg = {}
  try {
    cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  if (!cfg.token) {
    cfg.token = crypto.randomBytes(16).toString('hex')
    cfg.port = cfg.port || 17342
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
  }
  managerInfo = { port: cfg.port || 17342, token: cfg.token, running: false }
  // LAN ノード接続 (v0.1.62): lanListen=true で 0.0.0.0 に bind し、
  // 別 PC の拡張ノードを受け付ける。token が空のときは LAN を開かず
  // ループバックのままにする (認証素通り防止。token は上で自動生成
  // されるため通常は起きないが、手編集された設定への防御)。
  const lanListen = !!cfg.lanListen
  managerInfo.lanListen = lanListen
  managerInfo.lanActive = false
  managerInfo.lanError = null
  managerInfo.lanAddresses = []
  try {
    const nets = os.networkInterfaces()
    for (const name of Object.keys(nets)) {
      for (const net of nets[name] || []) {
        if (net.family === 'IPv4' && !net.internal) {
          managerInfo.lanAddresses.push(net.address)
        }
      }
    }
  } catch (e) { /* 住所一覧は表示用。取れなくても本体は動く */ }
  const bindHost = lanListen && cfg.token ? '0.0.0.0' : '127.0.0.1'
  if (lanListen && !cfg.token) {
    managerInfo.lanError = 'トークンが空のため LAN 接続を開けませんでした'
  }
  // 同梱拡張の配置（v0.2.18）: 配置先は manager.json の extPaths（モーダル
  // から手入力可能）。未設定なら従来の 2 フォルダを既定値にする。
  currentExtDeployPaths = Array.isArray(cfg.extPaths)
    ? sanitizeExtPaths(cfg.extPaths)
    : DEFAULT_EXT_DEPLOY_PATHS.slice()
  managerInfo.extPaths = currentExtDeployPaths.slice()
  managerInfo.extCanonicalPath = path.join(userDataDir, 'extension')
  deployBundledExtension()
  managerInfo.extVersion = deployedExtVersion
  const persistTask = (task) => {
    tasksDb.update({ id: task.id }, task, { upsert: true }, () => {})
  }
  ctx.persistTask = persistTask
  // レコード紐付きタスクの結果をレコードへ反映する（v0.2.0）。
  // 成功時は実行ノードをレコードの担当として記録する（出生バインド）。
  // 既定状態のレコードは旧フィールドへも二重書きし、旧版へ戻しても
  // 参照が壊れないようにする。
  const applyTaskResultToRecord = async (task, record) => {
    const bind = platformBinding(record.platform)
    const isDefaultRecord = record.condition_id === defaultConditionId
    const executedBy = (task.result && task.result.executedBy) || null
    const bornNode = record.node_id || executedBy || ''
    if (task.result && task.result.ok) {
      if (record.platform === 'yahoo') {
        // Yahoo の再出品は新しいオークション ID で公開されるため、結果 URL
        // から ID を取り直してレコードを上書きする（販売照合は ID 基準で、
        // 旧 ID のままだと次の販売に一致しなくなる）。
        const listingUrl = normalizeYahooUrl(task.result.listingUrl) || record.listing_url
        const newListingId = listingUrl ? parseListingId('yahoo', listingUrl) : null
        const patch = {
          error: null,
          status: 'active',
          node_id: bornNode,
          listing_state: 'live',
          fresh_listing: true,
          listed_at: new Date().toISOString(),
          state_at: new Date().toISOString(),
          // 新しい出品が立ったので終了分削除の印は消費済みにする。
          closed_deleted: false,
        }
        if (newListingId) {
          patch.listing_id = newListingId
          patch.listing_url = listingUrl
        }
        await inventory.updateListing(record._id, patch)
        if (isDefaultRecord) {
          db.update(
            { product_no: record.product_no },
            { $set: { yahoo_ref: listingUrl, yahoo_list_error: null } },
            () => refreshRenderer()
          )
        } else refreshRenderer()
        return
      }
      const listingUrl = normalizeMercariUrl(task.result.listingUrl)
      const sourceUrl = normalizeMercariUrl(task.itemUrl)
      if (!listingUrl || listingUrl === sourceUrl) {
        const detail = task.result.message &&
          !String(task.result.message).includes('参照 URL は更新されていません')
          ? ' ' + task.result.message
          : ''
        const msg = '出品結果の URL が無効または参照元と同一のため、参照 URL は更新されていません。' + detail
        await inventory.updateListing(record._id, { error: msg, status: 'error' })
        if (isDefaultRecord) {
          db.update(
            { product_no: record.product_no },
            { $set: { list_error: msg } },
            () => refreshRenderer()
          )
        } else refreshRenderer()
        return
      }
      const mercariPatch = {
        listing_id: parseListingId('mercari', listingUrl),
        listing_url: listingUrl,
        error: null,
        status: 'active',
        node_id: bornNode,
        listing_state: 'live',
        fresh_listing: true,
        listed_at: new Date().toISOString(),
        state_at: new Date().toISOString(),
      }
      // 検証済み実価格があれば記録価格を実価格で上書きする (v0.1.62)。
      // 建記録時の継承価格は出品前の表示用で、live 後の正は実価格。
      // Yahoo は開始価格/即決価格の意味が未定のため本輪では書かない。
      if (task.result.actualPrice != null && Number(task.result.actualPrice) > 0) {
        mercariPatch.price = Math.round(Number(task.result.actualPrice))
      }
      await inventory.updateListing(record._id, mercariPatch)
      if (isDefaultRecord) {
        db.update(
          { product_no: record.product_no },
          { $set: { mercari_ref: listingUrl, list_error: null } },
          () => refreshRenderer()
        )
      } else refreshRenderer()
    } else {
      const msg = (task.result && task.result.message) || '出品に失敗しました'
      await inventory.updateListing(record._id, { error: msg, status: 'error' })
      if (isDefaultRecord) {
        db.update(
          { product_no: record.product_no },
          { $set: { [bind.errorField]: msg } },
          () => refreshRenderer()
        )
      } else refreshRenderer()
    }
  }

  // 下架タスクの結果をレコードへ反映する。
  // 成功: リンクは消えたので listing_id を外し「未出品」にする
  // （listing_url は参照用に残す。再出品時は新しい ID が書き戻る）。
  // 入札あり（Yahoo）: 出品は生きたまま。手動下架エントリを作る。
  // その他の失敗: エラーを残す（出品は生きたまま）。
  const applyDelistResultToRecord = async (task, record) => {
    const bind = platformBinding(record.platform)
    const isDefaultRecord = record.condition_id === defaultConditionId
    const now = new Date().toISOString()
    if (task.result && task.result.ok) {
      if (task.result.paused) {
        // Mercari の一時停止: 出品は止まったがリンク自体は生きており、
        // 次に売るとき同じ ID を辿れるよう listing_id は保持する。
        await inventory.updateListing(record._id, {
          listing_state: 'paused',
          state_at: now,
          error: null,
          status: 'active',
        })
        if (isDefaultRecord) {
          db.update(
            { product_no: record.product_no },
            { $set: { [bind.errorField]: null } },
            () => refreshRenderer()
          )
        } else refreshRenderer()
        return
      }
      await inventory.updateListing(record._id, {
        listing_id: null,
        // Yahoo で終了分まで削除できた場合は「削除済み」(deleted)。
        // 削除できなかった場合と他プラットフォームは従来どおり未出品。
        listing_state: task.result.closedDeleted ? 'deleted' : 'unlisted',
        listed_at: null,
        state_at: now,
        error: null,
        status: 'active',
        // Yahoo: 終了分一覧から行を削除済みなら印を残す。削除された
        // 終了オークションはシステム再出品できないため、補充時に
        // createRelistTaskForRecord がコピー出品へ回す根拠になる。
        // (削除に失敗した場合は false のまま = 再出品経路は生きている)
        closed_deleted: !!(task.result && task.result.closedDeleted),
      })
      if (isDefaultRecord) {
        db.update(
          { product_no: record.product_no },
          { $set: { [bind.errorField]: null } },
          () => refreshRenderer()
        )
      } else refreshRenderer()
      return
    }
    if (task.result && task.result.hasBids) {
      await inventory.updateListing(record._id, { state_at: now })
      ensureManualDelistEntry({
        product_no: record.product_no,
        condition_id: record.condition_id,
        record,
        reason:
          'Yahoo!オークションで入札があるため自動で取り消せませんでした。手動で対応してください。（' +
          (record.listing_id || '') +
          '）',
      })
      refreshRenderer()
      return
    }
    const msg = (task.result && task.result.message) || '下架に失敗しました'
    await inventory.updateListing(record._id, { error: msg, status: 'error', state_at: now })
    if (isDefaultRecord) {
      db.update(
        { product_no: record.product_no },
        { $set: { [bind.errorField]: msg } },
        () => refreshRenderer()
      )
    } else refreshRenderer()
  }

  // 再上架（再開）タスクの結果反映: 成功で「出品中」に戻し、失敗は
  // エラーをレコードに残す（下架の失敗反映と同じ流儀）。
  const applyResumeResultToRecord = async (task, record) => {
    const bind = platformBinding(record.platform)
    const isDefaultRecord = record.condition_id === defaultConditionId
    const now = new Date().toISOString()
    if (task.result && task.result.ok) {
      await inventory.updateListing(record._id, {
        listing_state: 'live',
        state_at: now,
        error: null,
        status: 'active',
      })
      if (isDefaultRecord) {
        db.update(
          { product_no: record.product_no },
          { $set: { [bind.errorField]: null } },
          () => refreshRenderer()
        )
      } else refreshRenderer()
      return
    }
    const msg = (task.result && task.result.message) || '再上架に失敗しました'
    await inventory.updateListing(record._id, { error: msg, status: 'error', state_at: now })
    if (isDefaultRecord) {
      db.update(
        { product_no: record.product_no },
        { $set: { [bind.errorField]: msg } },
        () => refreshRenderer()
      )
    } else refreshRenderer()
  }

  // 再出品タスクの結果を受けたら、商品の参照 URL を新しい出品 URL で
  // 上書きする（成功時）。失敗時はエラー内容を商品に残し、自動では
  // 再試行しない（次は手動で出品し直す）。
  // v0.2.0: レコード紐付きタスクはレコードへ、それ以外は従来処理へ。
  const handleTaskResult = async (task) => {
    if (task && task.type === 'price' && task.listing_id) {
      persistTask(task)
      sendTaskList()
      if (inventory) {
        const record = await inventory.getListing(task.listing_id).catch(() => null)
        if (record) {
          const upd = {
            error: task.result && task.result.ok ? null : (task.result && task.result.message) || '改价失败',
          }
          // 改价成功したらレコードの価格も新しい価格に更新する。
          // 検証済み実価格 (actualPrice) があればそれを正とする。
          if (task.result && task.result.ok) {
            const verified =
              task.result.actualPrice != null && Number(task.result.actualPrice) > 0
                ? Math.round(Number(task.result.actualPrice))
                : task.newPrice != null && Number(task.newPrice) > 0
                  ? Math.round(Number(task.newPrice))
                  : null
            if (verified != null) upd.price = verified
          }
          await inventory.updateListing(record._id, upd).catch(() => {})
          sendInventoryMeta()
        }
      }
      return
    }
    if (task && task.type === 'codescan') {
      persistTask(task)
      sendTaskList()
      try {
        await applyCodeScanResult(ctx, task)
      } catch (e) {
        console.warn('[manager] code scan apply skipped:', e && e.message)
      }
      return
    }
    if (task && task.type === 'healthscan') {
      persistTask(task)
      sendTaskList()
      try {
        await applyHealthScanResult(ctx, task)
      } catch (e) {
        console.warn('[manager] health scan apply skipped:', e && e.message)
      }
      return
    }
    if (inventory && task && task.type === 'delist' && task.listing_id) {
      const record = await inventory.getListing(task.listing_id)
      if (record) {
        persistTask(task)
        sendTaskList()
        await applyDelistResultToRecord(task, record)
        sendInventoryMeta()
        return
      }
    }
    if (inventory && task && task.type === 'resume' && task.listing_id) {
      const record = await inventory.getListing(task.listing_id)
      if (record) {
        persistTask(task)
        sendTaskList()
        await applyResumeResultToRecord(task, record)
        sendInventoryMeta()
        return
      }
    }
    if (inventory && task && task.type === 'relist' && task.listing_id) {
      const record = await inventory.getListing(task.listing_id)
      if (record) {
        persistTask(task)
        sendTaskList()
        await applyTaskResultToRecord(task, record)
        sendInventoryMeta()
        // 再出品で新しい出品が増えた直後も下架判定を走らせる。在庫が
        // 既に尽きている商品に後から出品レコードが生まれた場合、売却
        // イベントは二度と来ないため、ここで判定しないと余剰出品が
        // 永遠に残る（A342 のメルカリ側の漏れ）。
        if (task.result && task.result.ok) {
          try {
            await evaluateGroupDelist(record.product_no, record.condition_id)
          } catch (e) {
            console.warn('[manager] delist evaluation after relist skipped:', e && e.message)
          }
        }
        return
      }
    }
    handleTaskResultLegacy(task)
  }
  const handleTaskResultLegacy = (task) => {
    persistTask(task)
    sendTaskList()
    if (!task || task.type !== 'relist' || !task.product_no) return
    if (task.platform === 'yahoo') {
      // ヤフオクの再出品は同じオークション ID を使い回すため、成功しても
      // 参照 URL は実質そのまま（新しい ID への差し替えは起きない）。
      if (task.result && task.result.ok) {
        const listingUrl =
          normalizeYahooUrl(task.result.listingUrl) || normalizeYahooUrl(task.itemUrl)
        const $set = { yahoo_list_error: null }
        if (listingUrl) $set.yahoo_ref = listingUrl
        db.update({ product_no: task.product_no }, { $set }, () => refreshRenderer())
      } else {
        const msg = (task.result && task.result.message) || '出品に失敗しました'
        db.update(
          { product_no: task.product_no },
          { $set: { yahoo_list_error: msg } },
          () => refreshRenderer()
        )
      }
      return
    }
    if (task.result && task.result.ok) {
      const listingUrl = normalizeMercariUrl(task.result.listingUrl)
      const sourceUrl = normalizeMercariUrl(task.itemUrl)
      if (!listingUrl || listingUrl === sourceUrl) {
        const detail = task.result.message &&
          !String(task.result.message).includes('参照 URL は更新されていません')
          ? ' ' + task.result.message
          : ''
        const msg = '出品結果の URL が無効または参照元と同一のため、参照 URL は更新されていません。' + detail
        db.update(
          { product_no: task.product_no },
          { $set: { list_error: msg } },
          () => refreshRenderer()
        )
        return
      }
      db.update(
        { product_no: task.product_no },
        {
          $set: {
            mercari_ref: listingUrl,
            list_error: null,
          },
        },
        () => refreshRenderer()
      )
    } else {
      const msg = (task.result && task.result.message) || '出品に失敗しました'
      db.update(
        { product_no: task.product_no },
        { $set: { list_error: msg } },
        () => refreshRenderer()
      )
    }
  }
  // So 分支の売却処理: 出品レコードを出品 ID で引き当て、腾讯文档の在庫を
  // 引く (so-doc.adjustForSale が唯一の扣减入口: 幂等・失敗時は待处理)。
  // ローカル在庫も商品レコードも存在しない。扣减で得た文档库存で
  // 補充と下架を判定する。文档に届かなかった (pending) ときは本輪の
  // 判定をスキップし、巡检が後で対账する。
  const handleSaleReported = async (sale) => {
    const itemId = String(sale.itemId || '')
    if (!itemId) return { ok: false, matched: false }
    const platform = sale.platform === 'yahoo' ? 'yahoo' : 'mercari'
    const record = await inventory.findRecordByListingId(platform, itemId)
    if (!record) {
      // 绑定のない出品の卖出: 待处理に残して、後で扫描绑定したときに
      // 人が核对できるようにする (静かに捨てない)。
      if (soDoc) soDoc.noteUnmatchedSale(sale)
      return { ok: true, matched: false, itemId }
    }

    if (record.last_processed_sale_item_id === itemId) {
      return { ok: true, matched: true, duplicate: true, itemId, product_no: record.product_no }
    }

    // レコード側の原子的ガード (スキャン多重報告・競合対策)。主线と同形:
    // 状態を「販売済」にできるのは現在のリンクが売れた場合だけ (旧リンクの
    // 売却を被せると出品中のリンクが下架判定から消える — A342 の不具合)。
    const newSoldCount = Number(record.sold_count || 0) + 1
    const isCurrentListing = String(record.listing_id || '') === itemId
    const saleSet = {
      last_processed_sale_item_id: itemId,
      sold_count: newSoldCount,
      error: null,
      status: 'active',
      updatedAt: new Date().toISOString(),
    }
    if (isCurrentListing) {
      saleSet.listing_state = 'sold'
      saleSet.fresh_listing = false
      saleSet.state_at = new Date().toISOString()
    }
    const guard = await dbUpdate(
      listingsDb,
      { _id: record._id, last_processed_sale_item_id: { $ne: itemId } },
      { $set: saleSet }
    )
    if (!guard) {
      return { ok: true, matched: true, duplicate: true, itemId, product_no: record.product_no }
    }

    // 文档扣减。結果: deducted (stock=扣完库存) / already (stock=前回扣完值) /
    // zero (stock=0, 待处理済み) / pending (stock=null, 待处理済み)。
    let docStock = null
    let deductStatus = 'no-doc'
    if (soDoc) {
      const freshRecord = Object.assign({}, record, saleSet)
      const r = await soDoc.adjustForSale(freshRecord, platform + ':' + itemId)
      deductStatus = r.status
      docStock = r.stock
    }

    // ノード較正: 未割当なら報告ノードを担当として採用する (スキャンは
    // 自分のアカウントしか見えないため、報告者＝所有者の証明になる)。
    // 割当済みと食い違う場合は書き換えず、提案だけ送る。
    const reporter = sale.nodeId || null
    const updatedRecord = Object.assign({}, record, {
      sold_count: newSoldCount,
      last_processed_sale_item_id: itemId,
    })
    if (reporter && !record.node_id) {
      await inventory.updateListing(record._id, { node_id: reporter })
      updatedRecord.node_id = reporter
      sendInventoryMeta()
    } else if (reporter && record.node_id && reporter !== record.node_id) {
      if (window && !window.isDestroyed()) {
        window.webContents.send('node_mismatch', {
          product_no: record.product_no,
          platform,
          listing_record_id: record._id,
          listing_id: itemId,
          record_node_id: record.node_id,
          record_node_name: (nodeInfoCache.get(record.node_id) || {}).name || null,
          reported_node_id: reporter,
          reported_node_name: (nodeInfoCache.get(reporter) || {}).name || null,
        })
      }
    }

    const quotaOk = record.quota == null || newSoldCount < Number(record.quota)
    // 補充も「現在のリンクが売れた」場合だけ (二重出品防止, 主线と同)。
    // 库存は文档の扣完値をそのまま使う。
    if (isCurrentListing && docStock != null && docStock > 0 && record.auto_restock && quotaOk) {
      try {
        createRelistTaskForRecord(updatedRecord, true, platform === 'yahoo' ? 'yahoo-sold' : 'mercari-todo')
      } catch (e) {
        console.warn('[manager] sale restock skipped:', e && e.message)
      }
    }
    // 自動下架: 扣完库存で判定 (在庫0でも走るのが要点)。
    if (docStock != null) {
      try {
        await evaluateGroupDelist(record.product_no, record.condition_id, docStock)
      } catch (e) {
        console.warn('[manager] delist evaluation skipped:', e && e.message)
      }
    }
    refreshRenderer()
    if (window && !window.isDestroyed()) {
      window.webContents.send('sale_reported', {
        ok: true,
        platform,
        itemId,
        product_no: record.product_no,
        condition_id: record.condition_id,
        doc_stock: docStock,
        deduct_status: deductStatus,
      })
    }
    return { ok: true, matched: true, product_no: record.product_no, doc_stock: docStock, deduct_status: deductStatus }
  }

  const handleSaleReportedLegacy = async (sale) => {
    const itemId = String(sale.itemId || '')
    if (!itemId) return { ok: false, matched: false }
    const platform = sale.platform === 'yahoo' ? 'yahoo' : 'mercari'
    const bind = platformBinding(platform)
    const escapedItemId = itemId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const product = await new Promise((resolve, reject) => {
      db.findOne(
        {
          [bind.refField]: new RegExp(
            '(?:^|/)' + bind.refSegment + escapedItemId + '(?:[/?#]|$)|^' + escapedItemId + '$',
            'i'
          ),
        },
        (err, doc) => err ? reject(err) : resolve(doc)
      )
    })
    if (!product) return { ok: true, matched: false, itemId }

    // 同じ出品は一度しか売れないため、処理済みの商品 ID の売却報告は
    // 二度目以降を在庫に反映しない（発送までやることリストに残り続け、
    // スキャンが繰り返し報告しても二重に引かないようにする）。
    if (product[bind.dedupeField] === itemId) {
      return { ok: true, matched: true, duplicate: true, itemId, product_no: product.product_no }
    }

    const newSku = Math.max(0, Number(product.sku || 0) - 1)
    const newSoldNum = Number(product.selled_num || 0) + 1
    const updatedCount = await new Promise((resolve, reject) => {
      db.update(
        {
          product_no: product.product_no,
          [bind.refField]: product[bind.refField],
          [bind.dedupeField]: { $ne: itemId },
        },
        {
          $set: {
            sku: newSku,
            selled_num: newSoldNum,
            [bind.errorField]: null,
            [bind.dedupeField]: itemId,
          },
        },
        {},
        (err, count) => err ? reject(err) : resolve(count)
      )
    })
    if (!updatedCount) {
      return { ok: true, matched: false, itemId }
    }
    if (newSku > 0 && product[bind.autoField] && product[bind.refField]) {
      try {
        createRelistTask(
          Object.assign({}, product, { sku: newSku, selled_num: newSoldNum }),
          true,
          platform === 'yahoo' ? 'yahoo-sold' : 'mercari-todo',
          platform
        )
      } catch (e) {
        console.warn('[manager] sale restock skipped:', e && e.message)
      }
    }
    refreshRenderer()
    if (window && !window.isDestroyed()) {
      window.webContents.send('sale_reported', {
        ok: true,
        platform,
        itemId,
        product_no: product.product_no,
        sku: newSku,
        selled_num: newSoldNum,
      })
    }
    return { ok: true, matched: true, product_no: product.product_no, sku: newSku, selled_num: newSoldNum }
  }
  managerServer = createManagerServer({
    port: managerInfo.port,
    token: managerInfo.token,
    // 同時実行ノード数の上限 (v0.1.62)。manager.json で調整可能。
    maxConcurrentNodes: cfg.maxConcurrentNodes != null ? Number(cfg.maxConcurrentNodes) : 4,
    imageRoots: [],
    onTaskCreated: persistTask,
    onTaskResult: handleTaskResult,
    onSaleReported: handleSaleReported,
    onTaskReleased: (task) => {
      persistTask(task)
      sendTaskList()
    },
    onNodeSeen: (nodeId) => {
      if (!inventory) return
      const isNewNode = !nodeInfoCache.has(nodeId)
      inventory
        .touchNode(nodeId)
        .then((n) => {
          if (n) nodeInfoCache.set(nodeId, { id: nodeId, name: n.name || null })
          if (isNewNode) sendInventoryMeta()
        })
        .catch(() => {})
    },
    getNodeInfo: (nodeId) => nodeInfoCache.get(nodeId) || null,
    // 配置版は起動時のメモリ値でなく正規フォルダの manifest を現読する。
    // 自動更新後に旧プロセスがポートを握ったままだと、メモリ値が旧版の
    // まま拡張へ「新版なし」と答え続け、自更新が永遠に走らなかった
    // (2027-01-02: 配置 0.12.121 なのに輪詢は 0.12.120)。
    getExtVersion: () =>
      readVersion(path.join(userDataDir, 'extension')) || deployedExtVersion,
    onOwnershipClaim: async (claim) => {
      const r = await handleOwnershipClaim(claim)
      if (r && r.assigned) sendInventoryMeta()
      return r
    },
  })
  managerServer.listen(bindHost).then(() => {
    managerInfo.running = true
    managerInfo.lanActive = bindHost === '0.0.0.0'
    console.log('[manager] listening on ' + bindHost + ':' + managerInfo.port)
    // 全状態のタスクを復元する（claim できるのは pending のみ）。
    // タスク管理画面で履歴も見られるようにするため。
    tasksDb.find({}, (err, docs) => {
      if (!err && docs) docs.forEach((t) => managerServer.restore(t))
    })
  }).catch((e) => {
    // ポートを旧プロセスが握っている等で listen できない場合、旧プロセス
    // が輪詢に答え続ける。黙って未起動扱いにせず理由を画面へ出す。
    managerInfo.running = false
    managerInfo.listenError =
      'ポート ' + managerInfo.port + ' を開けませんでした（旧プロセスが残っている可能性）: ' +
      String((e && e.message) || e)
    console.error('[manager] listen failed', e)
  })
}
// Scheme must be registered before the app is ready
protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { secure: true, standard: true } },
  { scheme: 'imgp', privileges: { secure: true, standard: true } }
])
let window

// システムトレイ常駐 (So 要望 2026-12-28): X ボタンでは終了せず
// トレイへ隠す (QQ 方式)。誤って閉じて巡検・自動下架が止まる事故
// 防止。真の終了はトレイメニューの「退出」か、更新インストール時
// の quitAndInstall 経由のみ。before-quit で isQuitting を立て、
// close 割り込みを素通しさせる。
let tray = null
let isQuitting = false
app.on('before-quit', () => {
  isQuitting = true
})

function showMainWindow() {
  if (!window || window.isDestroyed()) {
    createWindow()
    return
  }
  if (window.isMinimized()) window.restore()
  if (!window.isVisible()) window.show()
  window.focus()
}

function createTray() {
  if (tray) return
  try {
    const icon = nativeImage.createFromPath(path.join(__static, 'app.ico'))
    tray = new Tray(icon)
    tray.setToolTip('商品管理程序')
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '打开主窗口', click: () => showMainWindow() },
      { type: 'separator' },
      {
        label: '退出',
        click: () => {
          isQuitting = true
          app.quit()
        },
      },
    ]))
    tray.on('click', () => showMainWindow())
    tray.on('double-click', () => showMainWindow())
  } catch (error) {
    // トレイが作れない環境では X で通常終了に戻す (close 割り込みは
    // tray がある時だけ有効)。閉じられないアプリにしない。
    console.error('[tray] failed to create tray icon', error)
    tray = null
  }
}

async function createWindow() {

  // Create the browser window.
  const windowTitle = `商品管理程序 v${app.getVersion()}`
  window = new BrowserWindow({
    width: 1380,
    height: 1000,
    title: windowTitle,
    webPreferences: {
      nodeIntegration:true,
      contextIsolation: false,
      sandbox: false,
      preload: path.join(__static, 'preload.js')
    },
    icon:path.join(__static, "app.ico"),
    autoHideMenuBar: true
  })
  window.on('page-title-updated', (event) => {
    event.preventDefault()
    window.setTitle(windowTitle)
  })

  // X ボタンはトレイへ隠すだけ (巡検・任務は裏で継続)。真の終了
  // (トレイメニュー / 更新インストール) は isQuitting で素通し。
  window.on('close', (event) => {
    if (!isQuitting && tray) {
      event.preventDefault()
      window.hide()
    }
  })

  // 右クリックメニュー。Electron はブラウザと違い標準でコンテキスト
  // メニューを出さないため、ここで自前に付ける。入力欄では編集セット、
  // それ以外の場所でも「テキストを選択中ならコピー」「リンクなら
  // アドレスをコピー」「画像なら画像をコピー」を出す。
  window.webContents.on('context-menu', (e, params) => {
    const { isEditable, selectionText, editFlags, mediaType, srcURL, linkURL, x, y } = params
    const hasSelection = !!selectionText && selectionText.trim().length > 0
    const template = []
    if (mediaType === 'image' && srcURL) {
      template.push({
        label: '画像をコピー',
        click: () => window.webContents.copyImageAt(x, y),
      })
    }
    if (linkURL) {
      template.push({
        label: 'リンクのアドレスをコピー',
        click: () => clipboard.writeText(linkURL),
      })
    }
    if (template.length) template.push({ type: 'separator' })
    if (isEditable) {
      template.push(
        { label: '切り取り', role: 'cut', enabled: !!editFlags.canCut },
        { label: 'コピー', role: 'copy', enabled: !!editFlags.canCopy },
        { label: '貼り付け', role: 'paste', enabled: !!editFlags.canPaste },
        { type: 'separator' },
        { label: 'すべて選択', role: 'selectAll', enabled: !!editFlags.canSelectAll }
      )
    } else if (hasSelection) {
      template.push({ label: 'コピー', role: 'copy', enabled: !!editFlags.canCopy })
    }
    if (!template.length) return
    Menu.buildFromTemplate(template).popup({ window })
  })
  // 商品检索

  ipcMain.on('ping', (e, args) => {
    e.sender.send('pong', getAll())
  })

  //新增
  ipcMain.on('add_product_data', (e, data) => {
    db.findOne({product_no:data.product_no}, async (e1, data1) => {
      if(data1 != null) {
        e.sender.send('add_error_done', `商品管理番号：${data1.product_no}が存在してます。`)
      } else {
          if (defaultConditionId && !data.condition_stock) {
            data.condition_stock = { [defaultConditionId]: Math.max(0, Number(data.sku || 0)) }
            data.condition_sold = { [defaultConditionId]: Math.max(0, Number(data.selled_num || 0)) }
          }
          db.insert(data, function(err, doc) {
            e.sender.send('product_added', getAll())
          })
      }
    });
  })

  //删除
  ipcMain.on('deleteItem', (e, data) => {
    db.remove({product_no: data}, function (err, num) {
      e.sender.send('products_updated', getAll())
    })
  })

  ipcMain.on('add_speed_product_data', (e, data) => {
    //番号が存在するチェック
    db.findOne({product_no:data.product_no}, (findError, data1) => {
      if (findError) {
        reportImageWorkflowError(e.sender, '快速追加', findError)
        return
      }
      if(data1 != null) {
        e.sender.send('add_error_done', `商品管理番号：${data1.product_no}が存在してます。`)
      } else {
        if(data.product_no == "" || data.amazon_url == "" || data .product_img_dir == "") {
          e.sender.send('add_error_done', "商品管理番号、Amazon商品リンク、写真パスを全部入力してください。")
        } else {
          ;(async () => {
            try {
              const downData = await downloadImg(data.amazon_url, data.product_img_dir)
              data.product_img = downData.mainImgPath
              data.product_name = downData.title
              data.product_content = downData.content
              data.amazon_price = downData.price
              if (defaultConditionId && !data.condition_stock) {
                data.condition_stock = { [defaultConditionId]: Math.max(0, Number(data.sku || 0)) }
                data.condition_sold = { [defaultConditionId]: Math.max(0, Number(data.selled_num || 0)) }
              }
              db.insert(data, function(err) {
                if (err) {
                  reportImageWorkflowError(e.sender, '快速追加', err)
                } else if (!e.sender.isDestroyed()) {
                  e.sender.send('add_speed_product_data_success', getAll())
                }
              })
            } catch (error) {
              reportImageWorkflowError(e.sender, '快速追加', error)
            }
          })()
        }
      }
    });
  })

  ipcMain.on('download_image', (e, data) => {
    ;(async () => {
      try {
        if (!data || !data.amazon_url || !data.product_img_dir) {
          throw new Error('Amazon商品リンクと写真パスを入力してください。')
        }
        await onlyDownloadImg(data.amazon_url, data.product_img_dir)
        if (!e.sender.isDestroyed()) e.sender.send('download_image_done')
      } catch (error) {
        reportImageWorkflowError(e.sender, '商品画像ダウンロード', error)
      }
    })()
  })

  //按名称检索
  ipcMain.on('searchByName', (e, data) => {
    db.find({"$or":[{product_name: new RegExp(data, 'i')}, {product_content: new RegExp(data, 'i')}]}).sort({product_no:1}).exec((err, docs) => {
      if (err) {
        console.error('Error executing query:', err);
        return;
      }
      e.sender.send('pong', docs)
    });
  })

  //按编号检索
  ipcMain.on('searchByNo', (e, data) => {
    db.find({"$or":[{product_no: new RegExp(data, 'i')}] }).sort({product_no:1}).exec((err, docs) => {
      if (err) {
        console.error('Error executing query:', err);
        return;
      }
      e.sender.send('pong', docs)
    });
  })

  //按编号选择
  ipcMain.on('searchBySelectNo', (e, data) => {
    db.find({product_no: new RegExp(`^${data}`, 'i')}).sort({product_no:1}).exec((err, docs) => {
      if (err) {
        console.error('Error executing query:', err);
        return;
      }
      e.sender.send('pong', docs)
    });
  })

  //打开亚马逊链接
  ipcMain.on('url', (e, url) => {
    shell.openExternal(url);
  })

  //打开文件夹
  ipcMain.on('open_dir', (e, folderPath) => {
    openFolder(folderPath);
  })

  ipcMain.on('open_user_data_folder', async () => {
    try {
      const error = await shell.openPath(userDataDir)
      if (error) throw new Error(error)
    } catch (error) {
      console.error('[storage] failed to open user data folder', error)
      dialog.showErrorBox(
        '无法打开用户数据文件夹',
        error && error.message ? error.message : String(error)
      )
    }
  })

  ipcMain.on('select_main_image', async (e) => {
    const result = await dialog.showOpenDialog(window, {
      title: 'メイン商品画像を選択',
      properties: ['openFile'],
      filters: [{ name: '画像', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }],
    })
    if (!result.canceled && result.filePaths && result.filePaths[0]) {
      e.sender.send('main_image_selected', result.filePaths[0])
    }
  })

  // 写真パス（フォルダ）の選択ダイアログ（追加/クイック追加/画像DLフォーム用）
  ipcMain.on('select_image_dir', async (e) => {
    const result = await dialog.showOpenDialog(window, {
      title: '写真フォルダを選択',
      properties: ['openDirectory', 'createDirectory'],
    })
    if (!result.canceled && result.filePaths && result.filePaths[0]) {
      e.sender.send('image_dir_selected', result.filePaths[0])
    }
  })

  // メイン写真（ファイル）の選択ダイアログ（商品追加フォーム用）
  ipcMain.on('select_product_img', async (e) => {
    const result = await dialog.showOpenDialog(window, {
      title: 'メイン写真を選択',
      properties: ['openFile'],
      filters: [{ name: '画像', extensions: ['jpg', 'jpeg', 'png', 'webp', 'gif'] }],
    })
    if (!result.canceled && result.filePaths && result.filePaths[0]) {
      e.sender.send('product_img_selected', result.filePaths[0])
    }
  })

  //商品入库（v0.2.0: 状態別の在庫を絶対値で設定し、合計を sku に同期）
  ipcMain.on('addProductCount', async (e, data) => {
    try {
      const product = await dbFindOne(db, { product_no: data.product_no })
      if (!product) return
      const condId = data.condition_id || defaultConditionId
      if (!condId) return
      await setConditionStock(product, condId, data.sku)
      refreshRenderer()
    } catch (err) {
      console.error('[manager] addProductCount failed', err)
    }
  })

    //商品售出（v0.2.0: 状態を指定して、その状態の在庫を1つ引く。
    // 状態の解決: 明示指定 → 在庫がある状態が1つだけならそれ → 曖昧ならエラー）
  ipcMain.on('selledItem', async (e, data) => {
    try {
      const product = await dbFindOne(db, { product_no: data.product_no })
      if (!product) return
      const stockMap = product.condition_stock || {}
      let condId = data.condition_id || null
      if (!condId) {
        const stocked = Object.keys(stockMap).filter((k) => Number(stockMap[k] || 0) > 0)
        if (stocked.length === 1) condId = stocked[0]
        else if (defaultConditionId && Number(stockMap[defaultConditionId] || 0) > 0 && stocked.length === 0) condId = defaultConditionId
      }
      if (!condId) {
        e.sender.send('add_error_done', '売れた状態を選んでください。')
        refreshRenderer()
        return
      }
      const cur = Number(stockMap[condId] || 0)
      if (cur <= 0) {
        e.sender.send('add_error_done', 'その状態の在庫がありません。')
        refreshRenderer()
        return
      }
      const newCondStock = cur - 1
      const newTotal = await setConditionStock(product, condId, newCondStock)
      const soldMap = Object.assign({}, product.condition_sold || {})
      soldMap[condId] = Number(soldMap[condId] || 0) + 1
      const newSoldNum = Number(product.selled_num || 0) + 1
      await dbUpdate(db, { product_no: product.product_no }, { $set: { condition_sold: soldMap, selled_num: newSoldNum } })
      refreshRenderer()
      // 出品状態と自動下架: 売れたレコードが分かっていれば「販売済み」に
      // し、下架判定は在庫0になったときこそ必要なので補充判定より先に走らせる。
      // ただし再出品直後（fresh_listing）のレコードへの手動記帳は、旧リンク
      // 分の売却のまとめ記帳であることがほとんどで、現在のリンクは生きて
      // いる。状態を「販売済」にすると下架判定から消えてしまう（A342）ため、
      // その場合は記帳だけ行い、状態と補充には触らない。
      if (inventory && data.record_id) {
        const rec = await inventory.getListing(data.record_id).catch(() => null)
        if (!(rec && rec.fresh_listing)) {
          await inventory
            .updateListing(data.record_id, {
              listing_state: 'sold',
              fresh_listing: false,
              state_at: new Date().toISOString(),
            })
            .catch(() => {})
        }
      }
      if (inventory) {
        try {
          await evaluateGroupDelist(product.product_no, condId)
        } catch (e) {
          console.warn('[manager] delist evaluation skipped:', e && e.message)
        }
      }
      // 自動補充: 手動の1件販売で売れた出品は1つだけ。指定されたレコード
      // （なければ、その状態の唯一のレコード）だけを補充する。
      if (!managerServer || !inventory) return
      if (!(newCondStock > 0)) return
      const allRecords = await inventory.listListings(product.product_no)
      const condRecords = allRecords.filter((r) => r.condition_id === condId)
      if (condRecords.length) {
        let target = null
        if (data.record_id) {
          target = condRecords.find((r) => r._id === data.record_id) || null
        } else if (condRecords.length === 1) {
          target = condRecords[0]
        }
        if (target && target.auto_restock && !target.fresh_listing) {
          const newRecordSold = Number(target.sold_count || 0) + 1
          await inventory.updateListing(target._id, {
            sold_count: newRecordSold,
            error: null,
            status: 'active',
          })
          if (!(target.quota != null && newRecordSold >= Number(target.quota))) {
            try {
              const task = createRelistTaskForRecord(target, true, 'manual-sale')
              if (window && !window.isDestroyed()) {
                window.webContents.send('list_task_created', { ok: true, task, auto: true })
              }
            } catch (err) {
              console.warn('[manager] auto restock skipped:', err && err.message)
            }
          }
        } else if (!target && condRecords.length > 1) {
          e.sender.send('manual_sale_multi_record', { product_no: product.product_no, condition_id: condId })
        }
      } else if (!allRecords.length && product.auto_restock && product.mercari_ref) {
        // レコードが1件もない旧データ向けフォールバック
        try {
          const task = await createRelistTask(
            Object.assign({}, product, { sku: newTotal }),
            true,
            'manual-sale'
          )
          db.update({ product_no: product.product_no }, { $set: { list_error: null } })
          if (window && !window.isDestroyed()) {
            window.webContents.send('list_task_created', { ok: true, task, auto: true })
          }
        } catch (err) {
          console.warn('[manager] auto restock skipped:', err && err.message)
        }
      }
    } catch (err) {
      console.error('[manager] selledItem failed', err)
    }
  })

   //保存备注
   ipcMain.on('saveComment', (e, data) => {
    db.update({product_no: data.product_no}, {
      $set: {
        comment: data.comment,
      },
    })
  })

   //编辑商品情报
   ipcMain.on('editInfo', (e, data) => {
    const $set = {
      product_name: data.product_name,
      product_content: data.product_content,
      amazon_price: data.amazon_price,
       amazon_url: data.amazon_url,
    }
     if (data.product_img !== undefined) $set.product_img = data.product_img
    db.update({product_no: data.product_no}, { $set }, (err) => {
      if (err) console.error('[manager] failed to update product:', err)
      else refreshRenderer()
    })
  })

  //連携情報（ポートとトークン）を返す。拡張機能側の設定に使う。
  ipcMain.on('get_manager_info', (e) => {
    e.sender.send('manager_info', managerInfo)
  })

  //同梱拡張の配置先フォルダの手入力保存（v0.2.18）。manager.json に
  // extPaths として残し（トークン等は保持）、保存後すぐ再配置する。
  ipcMain.on('set_ext_deploy_paths', (e, paths) => {
    const clean = sanitizeExtPaths(paths)
    currentExtDeployPaths = clean
    managerInfo.extPaths = clean.slice()
    try {
      const cfgPath = path.join(userDataDir, 'manager.json')
      let cfg = {}
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      } catch (err) { /* 読めなければ新規扱い（トークンは下書きで復元） */ }
      if (!cfg.token) cfg.token = managerInfo.token
      if (!cfg.port) cfg.port = managerInfo.port
      cfg.extPaths = clean
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
    } catch (err) {
      console.warn('[ext-sync] failed to save extPaths:', err && err.message)
    }
    deployBundledExtension()
    managerInfo.extVersion = deployedExtVersion
    e.sender.send('manager_info', managerInfo)
  })

  // LAN ノード接続スイッチの保存 (v0.1.62)。bind は起動時に決まる
  // ため、保存だけでは切り替わらない。再起動が必要な旨を managerInfo
  // に載せてモーダル側で案内する (熱切替は既存接続の扱いが増える
  // ため見送り。再起動 1 回で済む運用に倒す)。
  ipcMain.on('set_lan_listen', (e, enabled) => {
    const on = !!enabled
    managerInfo.lanListen = on
    managerInfo.lanRestartRequired = on !== !!managerInfo.lanActive
    try {
      const cfgPath = path.join(userDataDir, 'manager.json')
      let cfg = {}
      try {
        cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'))
      } catch (err) { /* 読めなければ新規扱い */ }
      if (!cfg.token) cfg.token = managerInfo.token
      if (!cfg.port) cfg.port = managerInfo.port
      cfg.lanListen = on
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2))
    } catch (err) {
      console.warn('[manager] failed to save lanListen:', err && err.message)
    }
    e.sender.send('manager_info', managerInfo)
  })

  ipcMain.on('bind_mercari_item', async (e, data) => {
    const result = await saveBindingFromIpc('mercari', data || {})
    if (result.ok) refreshRenderer()
    e.sender.send('mercari_binding_saved', result)
    sendInventoryMeta()
  })

  ipcMain.on('bind_yahoo_item', async (e, data) => {
    const result = await saveBindingFromIpc('yahoo', data || {})
    if (result.ok) refreshRenderer()
    e.sender.send('yahoo_binding_saved', result)
    sendInventoryMeta()
  })

  // ---- v0.2.0: 状態・レコード・ノード管理 IPC ----
  registerInventoryIpc(ctx)

  registerTaskIpc(ctx)

  // ---- 绑定体检 IPC ----
  registerHealthIpc(ctx)
  // ---- So 分支: 腾讯文档 IPC は whenReady で登録済み (so-doc) ----
  if (process.env.WEBPACK_DEV_SERVER_URL) {
    // Load the url of the dev server if in development mode
    await window.loadURL(process.env.WEBPACK_DEV_SERVER_URL)
    if (!process.env.IS_TEST) window.webContents.openDevTools()
  } else {
    createProtocol('app')
    // Load the index.html when not in development
    window.loadURL('app://./index.html')
  }
}

// Quit when all windows are closed.
app.on('window-all-closed', () => {
  // On macOS it is common for applications and their menu bar
  // to stay active until the user quits explicitly with Cmd + Q
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

app.on('activate', () => {
  // On macOS it's common to re-create a window in the app when the
  // dock icon is clicked and there are no other windows open.
  if (BrowserWindow.getAllWindows().length === 0) createWindow()
})

function findLegacyDataRoot() {
  const candidates = app.isPackaged
    ? [path.dirname(app.getPath('exe')), process.cwd()]
    : [process.cwd()]
  const roots = [...new Set(candidates.map((candidate) => path.resolve(candidate)))]
  const dataRoot = roots.find((root) => {
    const legacyData = path.join(root, 'userdata')
    return fs.existsSync(legacyData) && fs.readdirSync(legacyData).length > 0
  })
  return dataRoot || roots.find((root) => fs.existsSync(path.join(root, 'img'))) || roots[0]
}

let lastUpdaterError = ''
let lastUpdaterErrorAt = 0

function reportUpdaterError(error) {
  const detail = error && error.message ? error.message : String(error)
  const now = Date.now()
  if (detail === lastUpdaterError && now - lastUpdaterErrorAt < 2000) return
  lastUpdaterError = detail
  lastUpdaterErrorAt = now
  console.error('[updater] failed', error)
  const options = {
    type: 'warning',
    title: '更新检查失败',
    message: '暂时无法检查或下载更新。',
    detail,
    buttons: ['关闭'],
  }
  if (window && !window.isDestroyed()) {
    dialog.showMessageBox(window, options).catch((dialogError) => {
      console.error('[updater] failed to show error dialog', dialogError)
    })
  } else {
    dialog.showErrorBox(options.title, `${options.message}\n\n${detail}`)
  }
}

// ---- 自動更新 ----
// 起動時 + 4 時間ごとにチェックする（再起動しなくても更新が届くように）。
// 状態は updater_state でレンダラーへ送り、画面ヘッダーの「检查更新」
// ボタンとステータス表示が使う。手動チェックの失敗だけダイアログで知らせ、
// 定時チェックの失敗はログのみ（作業中に割り込まない）。
const UPDATE_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000
let updaterTimer = null
let lastCheckWasManual = false
let updaterState = {
  status: 'idle',
  currentVersion: '',
  availableVersion: '',
  percent: null,
  lastCheckedAt: null,
  error: '',
}

function sendUpdaterState() {
  if (window && !window.isDestroyed()) {
    window.webContents.send('updater_state', updaterState)
  }
}

function setUpdaterState(patch) {
  updaterState = Object.assign({}, updaterState, patch)
  sendUpdaterState()
}

function handleUpdaterError(error) {
  const detail = error && error.message ? error.message : String(error)
  console.error('[updater] failed', error)
  setUpdaterState({ status: 'error', error: detail, lastCheckedAt: new Date().toISOString() })
  if (lastCheckWasManual) reportUpdaterError(error)
}

async function checkUpdates(manual) {
  if (!app.isPackaged) {
    if (manual) setUpdaterState({ status: 'dev', lastCheckedAt: new Date().toISOString() })
    return
  }
  if (updaterState.status === 'checking' || updaterState.status === 'downloading') return
  lastCheckWasManual = !!manual
  setUpdaterState({ status: 'checking', error: '', percent: null })
  try {
    await autoUpdater.checkForUpdates()
  } catch (error) {
    handleUpdaterError(error)
  }
}

function setupAutoUpdater() {
  updaterState.currentVersion = app.getVersion()
  ipcMain.on('check_for_updates', () => checkUpdates(true))
  ipcMain.on('get_updater_state', () => sendUpdaterState())
  ipcMain.on('quit_and_install', () => {
    if (app.isPackaged) autoUpdater.quitAndInstall()
  })
  if (!app.isPackaged) return

  autoUpdater.autoDownload = true
  autoUpdater.autoInstallOnAppQuit = true
  autoUpdater.allowPrerelease = false
  autoUpdater.on('update-available', (info) => {
    console.info(`[updater] version ${info.version} is available`)
    setUpdaterState({ status: 'downloading', availableVersion: info.version, percent: 0 })
  })
  autoUpdater.on('download-progress', (progress) => {
    setUpdaterState({ status: 'downloading', percent: Math.round(progress.percent || 0) })
  })
  autoUpdater.on('update-not-available', (info) => {
    console.info(`[updater] already on the latest version ${info.version}`)
    setUpdaterState({
      status: 'latest',
      currentVersion: info.version || updaterState.currentVersion,
      availableVersion: '',
      percent: null,
      lastCheckedAt: new Date().toISOString(),
    })
  })
  autoUpdater.on('update-downloaded', (info) => {
    setUpdaterState({
      status: 'downloaded',
      availableVersion: info.version,
      percent: 100,
      lastCheckedAt: new Date().toISOString(),
    })
    const options = {
      type: 'info',
      title: '更新已下载',
      message: `新版本 ${info.version} 已下载完成。`,
      detail: '现在重启安装，或稍后退出程序时自动安装。',
      buttons: ['立即重启', '稍后'],
      defaultId: 0,
      cancelId: 1,
    }
    const prompt = window && !window.isDestroyed()
      ? dialog.showMessageBox(window, options)
      : dialog.showMessageBox(options)
    prompt.then(({response}) => {
      if (response === 0) autoUpdater.quitAndInstall()
    }).catch((error) => {
      console.error('[updater] failed to show downloaded update dialog', error)
    })
  })
  autoUpdater.on('error', handleUpdaterError)
  checkUpdates(false)
  if (updaterTimer) clearInterval(updaterTimer)
  updaterTimer = setInterval(() => checkUpdates(false), UPDATE_CHECK_INTERVAL_MS)
}

// 二重起動防止：ロックを取れなかった側は即終了する（DB とポート 17342 の
// 二重使用を防ぐ）。二つ目が起動されたら既存ウィンドウを前面に出す。
const gotSingleInstanceLock = app.requestSingleInstanceLock()
if (!gotSingleInstanceLock) {
  app.quit()
}
app.on('second-instance', () => {
  if (window) {
    if (window.isMinimized()) window.restore()
    if (!window.isVisible()) window.show()
    window.focus()
  }
})

app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) return
  const preparedData = await prepareUserDataDirectory(
    app.getPath('userData'),
    findLegacyDataRoot()
  )
  userDataDir = preparedData.dataDirectory
  if (preparedData.migrated) {
    console.info('[storage] Legacy user data copied to the application data directory')
  }
  const stores = createDatastores(userDataDir)
  db = stores.db
  getAll = stores.getAll
  tasksDb = stores.tasksDb
  conditionsDb = stores.conditionsDb
  listingsDb = stores.listingsDb
  nodesDb = stores.nodesDb
  inventory = createInventoryV2({
    productsDb: db,
    conditionsDb,
    listingsDb,
    nodesDb,
  })
  const migrationStats = await inventory.migrate()
  console.log('[manager] v0.2.0 migration:', JSON.stringify(migrationStats))
  // So 分支: 初期の状態辞書 (新品/九层新/使用痕迹明显/没说明书/只有本体) を用意する。
  await inventory.ensureSoConditions()
  const defaultCond = await inventory.ensureDefaultCondition()
  defaultConditionId = defaultCond._id
  // So 分支: 腾讯文档モジュールを連携サーバ起動前に用意する (売却報告が
  // 来た時点で soDoc が無いと、扣减を取りこぼすため)。
  soDoc = createSoDoc(ctx)
  ctx.soDoc = soDoc
  registerSoIpc(ctx, soDoc)
  soDoc.start()
  const knownNodes = await inventory.listNodes()
  knownNodes.forEach((n) => nodeInfoCache.set(n._id, { id: n._id, name: n.name || null }))

  // Register before creating the window so renderer image requests cannot race
  // protocol setup.
  const contentTypes = {
    '.gif': 'image/gif',
    '.jpeg': 'image/jpeg',
    '.jpg': 'image/jpeg',
    '.png': 'image/png',
    '.webp': 'image/webp',
  }
  const readImage = async (imagePath) => {
    const body = await fs.promises.readFile(imagePath)
    const contentType = contentTypes[path.extname(imagePath).toLowerCase()] || 'application/octet-stream'
    return new Response(body, { headers: { 'Content-Type': contentType } })
  }
  protocol.handle('imgp', async (request) => {
    try {
      const u = new URL(request.url)
      const requestPath = decodeURIComponent(u.pathname)
      const rel = requestPath.replace(/^\/+/, '')
      const absolutePath = productImagePathFromRequest(u.hostname, u.pathname)
      const productDirectory = u.searchParams.get('productDir')
      if (absolutePath) {
        if (fs.existsSync(absolutePath)) {
          return await readImage(absolutePath)
        }
      }
      if (!rel || rel.includes('..')) {
        return new Response('bad path', { status: 400 })
      }
      const candidates = [
        path.join(userDataDir, rel),
        path.resolve(rel),
        path.join(path.dirname(app.getPath('exe')), rel),
        path.join(app.getAppPath(), rel),
        path.resolve('..', rel),
      ]
      for (const p of candidates) {
        if (fs.existsSync(p)) {
          return await readImage(p)
        }
      }
      if (productDirectory && path.isAbsolute(productDirectory)) {
        const productImagePath = path.join(productDirectory, path.basename(rel))
        if (fs.existsSync(productImagePath)) {
          return await readImage(productImagePath)
        }
      }
      console.warn('[imgp] image not found')
      return new Response('image not found', { status: 404 })
    } catch (e) {
      console.error('[imgp] failed', e)
      return new Response('image error', { status: 500 })
    }
  })

  startManagerServer()
  await createWindow()
  createTray()
  // So 分支: 自動更新は So 専用リポジトリ (selling-goods-manager-so) を
  // 見る (package.json の publish で指定)。主线とは混ざらない。
  setupAutoUpdater()
}).catch((error) => {
  console.error('[startup] failed', error)
  const detail = error && error.message ? error.message : String(error)
  dialog.showErrorBox('启动失败', `无法安全准备应用数据：\n\n${detail}`)
  app.quit()
})

// Exit cleanly on request from parent process in development mode.
if (isDevelopment) {
  if (process.platform === 'win32') {
    process.on('message', (data) => {
      if (data === 'graceful-exit') {
        app.quit()
      }
    })
  } else {
    process.on('SIGTERM', () => {
      app.quit()
    })
  }
}


function openFolder(folderPath) {
  // 打开文件夹的命令，根据操作系统不同可能需要调整
  const openFolderCommand = process.platform === 'win32' ? 'start "" "' : 'open "';
  // 执行命令以打开文件夹
  exec(openFolderCommand.concat(folderPath).concat('"'), (err, stdout, stderr) => {
    if (err) {
      console.error('Error opening folder:', err);
      return;
    }
  });
}


async function downloadImg(url, folderPath) {
  let data = {title:"", content:"", mainImgPath:"", price:0};
  const ChromiumPath = getChromiumExecutablePath()
  const browser = await puppeteer.launch({
    executablePath:ChromiumPath
  });
  try {
  const page = await browser.newPage();
  await page.goto(url, { timeout: 30000 });
  await page.waitForSelector("#altImages > ul > li.imageThumbnail", { timeout: 30000 });

  //获取标题跟详情
  //#productTitle
  let productTitleEl = await page.$("#productTitle");
  let productTitle = await page.evaluate(el => el.innerHTML, productTitleEl)
  data.title  = productTitle.trim()
  //#feature-bullets > ul > li > span"
  let productContentEls = await page.$$("#feature-bullets > ul > li > span");
  let content = ""
  for (let index = 0; index < productContentEls.length; index++) {
    let tmpCtx = await page.evaluate(el => el.innerHTML, productContentEls[index])
    content = index === 0? tmpCtx:content.concat(`\n${tmpCtx}`)
  }
  data.content = content

  //#corePriceDisplay_desktop_feature_div > div.a-section.a-spacing-none.aok-align-center.aok-relative > span.a-price.aok-align-center.reinventPricePriceToPayMargin.priceToPay > span:nth-child(2) > span.a-price-whole
  let productPriceEl = await page.$$("#corePriceDisplay_desktop_feature_div > div.a-section.a-spacing-none.aok-align-center.aok-relative > span.a-price.aok-align-center.reinventPricePriceToPayMargin.priceToPay > span:nth-child(2) > span.a-price-whole");
  if(productPriceEl.length>0){
    let productPrice = await page.evaluate(el => el.innerHTML, productPriceEl[0])
    productPrice = productPrice.replace(",","")
    if(/^[\d]+$/.test(productPrice)) {
      data.price = Number(productPrice)
    } 
  }

  //点击加载大图
  let loadImgDiv = await page.$("#landingImage")
  loadImgDiv.click()
  //等待大图加载完毕
  await sleep(2000)
  let mainImg = await page.$("#ivLargeImage > img")
  let src = await page.evaluate(el => el.getAttribute('src'), mainImg)
  //console.log(src)
  //主图 #landingImage
  await downloadFile(src, folderPath)
  await downloadFile(src, path.join(userDataDir, 'img'))
  data.mainImgPath = "imgp://../img/".concat(src.split("/")[src.split("/").length-1])
  //获取点击列表
  let titles = await page.$$("#ivThumbs > div.ivRow>div.ivThumb");
  for (let index = 1; index < titles.length; index++) {
    titles[index].click();
    let selecter = "#ivLargeImage > img";
    //等待大图加载完毕
    await sleep(2000)
    let itemImg = await page.$(selecter)
    let src = await page.evaluate(el => el.getAttribute('src'), itemImg)
    //console.log(src)
    await downloadFile(src, folderPath)
  }

  return data
  } finally {
    await browser.close()
  }
}

//仅仅下载图片，不创建记录
async function onlyDownloadImg(url, folderPath) {
  let data = {title:"", content:"", price:0};
  const ChromiumPath = getChromiumExecutablePath()
  const browser = await puppeteer.launch({
    executablePath:ChromiumPath
  });
  try {
  const page = await browser.newPage();
  await page.goto(url, { timeout: 30000 });
  await page.waitForSelector("#altImages > ul > li.imageThumbnail", { timeout: 30000 });

  //获取标题跟详情
  //#productTitle
  let productTitleEl = await page.$("#productTitle");
  let productTitle = await page.evaluate(el => el.innerHTML, productTitleEl)
  data.title  = productTitle.trim()
  //#feature-bullets > ul > li > span"
  let productContentEls = await page.$$("#feature-bullets > ul > li > span");
  let content = ""
  for (let index = 0; index < productContentEls.length; index++) {
    let tmpCtx = await page.evaluate(el => el.innerHTML, productContentEls[index])
    content = index === 0? tmpCtx:content.concat(`${tmpCtx}
`)
  }
  data.content = content
  //#corePriceDisplay_desktop_feature_div > div.a-section.a-spacing-none.aok-align-center.aok-relative > span.a-price.aok-align-center.reinventPricePriceToPayMargin.priceToPay > span:nth-child(2) > span.a-price-whole
  let productPriceEl = await page.$$("#corePriceDisplay_desktop_feature_div > div.a-section.a-spacing-none.aok-align-center.aok-relative > span.a-price.aok-align-center.reinventPricePriceToPayMargin.priceToPay > span:nth-child(2) > span.a-price-whole");
  if(productPriceEl.length>0){
    let productPrice = await page.evaluate(el => el.innerHTML, productPriceEl[0])
    productPrice = productPrice.replace(",","")
    if(/^[\d]+$/.test(productPrice)) {
      data.price = Number(productPrice)
    } 
  }
  //点击加载大图
  let loadImgDiv = await page.$("#landingImage")
  loadImgDiv.click()
  //等待大图加载完毕
  await sleep(2000)
  let mainImg = await page.$("#ivLargeImage > img")
  let src = await page.evaluate(el => el.getAttribute('src'), mainImg)
  //console.log(src)
  //主图 #landingImage
  await downloadFile(src, folderPath)
  //获取点击列表
  let titles = await page.$$("#ivThumbs > div.ivRow>div.ivThumb");
  for (let index = 1; index < titles.length; index++) {
    titles[index].click();
    let selecter = "#ivLargeImage > img";
    //等待大图加载完毕
    await sleep(2000)
    let itemImg = await page.$(selecter)
    let src = await page.evaluate(el => el.getAttribute('src'), itemImg)
    //console.log(src)
    await downloadFile(src, folderPath)
  }

  //将商品详情写入文件
  await appendToFile(path.join(folderPath, "商品説明.txt"), url + "\n"+ data.title + "\n" + data.price + "\n" + data.content)
  } finally {
    await browser.close()
  }
}

async function sleep (time) {
  return new Promise((resolve) => setTimeout(resolve, time));
}

async function downloadFile(url, filePath) {
  await checkDir(filePath)
  const response = await axios({
    method: "get",
    url: url,
    responseType: "stream",
    timeout: 30000,
  })
  const fileName = url.split("/").pop()
  await pipeline(response.data, fs.createWriteStream(path.join(filePath, fileName)))
};

async function checkDir(folderPath) {
  const folders = folderPath.split("/"); // 拆分路径为文件夹数组
    let currentPath = '';

    for (const folder of folders) {
        currentPath = path.join(currentPath, folder); // 逐级拼接路径
        if (!currentPath.endsWith(":.")){
          currentPath=currentPath.replace(":",":\\")
        } 
    
        if (!fs.existsSync(currentPath)) {
            fs.mkdirSync(currentPath); // 如果文件夹不存在，创建它
        } 
    }
}

//将内容写入文本
async function appendToFile(filePath, content){
  await fs.promises.appendFile(filePath, content, 'utf8')
}



