'use strict'

const { ipcMain } = require('electron')
const fs = require('fs')
const path = require('path')
const { emptyReport, scopeKey, computeHealthIssues, flattenReport, extractProductCode } = require('./health')

// 绑定体检の IPC と結果反映。
// 流れ: レンダラーが health_scan_start → 登録済み全ノード×両プラット
// フォームへ type='healthscan' タスクを作成 → 拡張が各ブラウザで
// 在售リストを列挙して result.scan で返す → handleTaskResult から
// applyHealthScanResult が呼ばれ、レコードと突き合わせて異常一覧を
// health-report.json（userDataDir）に保存し、レンダラーへ配信する。
// 異常への対処（改绑・状態修正）は既存の listing_save /
// listing_set_state をそのまま使う。ここは「見つけて並べる」だけ。

function reportFilePath(ctx) {
  return path.join(ctx.userDataDir, 'health-report.json')
}

function loadReport(ctx) {
  try {
    const parsed = JSON.parse(fs.readFileSync(reportFilePath(ctx), 'utf8'))
    if (parsed && parsed.scopes) {
      return Object.assign(emptyReport(), parsed)
    }
  } catch (e) { /* 無ければ空レポート */ }
  return emptyReport()
}

function saveReport(ctx, report) {
  try {
    fs.writeFileSync(reportFilePath(ctx), JSON.stringify(report, null, 2))
  } catch (e) {
    console.warn('[manager] health report save failed:', e && e.message)
  }
}

function sendHealthReport(ctx) {
  const win = ctx.win
  if (!win || win.isDestroyed()) return
  win.webContents.send('health_report', flattenReport(loadReport(ctx)))
}

async function applyHealthScanResult(ctx, task) {
  const scan = task && task.result && task.result.scan
  if (!scan || !ctx.inventory) return
  const records = await ctx.inventory.listListings()
  const issues = computeHealthIssues({
    platform: task.platform,
    nodeId: task.node_id,
    complete: !!scan.complete,
    liveItems: scan.items || [],
    records,
  })
  const report = loadReport(ctx)
  const key = scopeKey(task.platform, task.node_id)
  report.scopes[key] = {
    platform: task.platform,
    nodeId: task.node_id || '',
    at: new Date().toISOString(),
    complete: !!scan.complete,
    liveCount: (scan.items || []).length,
    issues,
  }
  report.updatedAt = new Date().toISOString()
  saveReport(ctx, report)
  sendHealthReport(ctx)
}

// 扫描编号の結果反映: 拡張が商品ページから集めた説明テキストを受け、
// 「商品番号:XXX」を抽出して health-report.json の codeResults に保存する
// (listingId → { code, candidates, at })。レンダラーはそれを見て
// 未绑定フォームの番号欄へ自動入力する。
async function applyCodeScanResult(ctx, task) {
  const results = task && task.result && task.result.codeScan && task.result.codeScan.results
  if (!Array.isArray(results)) return
  const report = loadReport(ctx)
  if (!report.codeResults) report.codeResults = {}
  for (const r of results) {
    const { code, candidates } = extractProductCode((r.texts || []).join('\n'))
    report.codeResults[r.listingId] = {
      code,
      candidates,
      conditionText: r.condition || null,
      price: r.price != null && Number(r.price) > 0 ? Math.round(Number(r.price)) : null,
      diag: r.diag || null,
      at: new Date().toISOString(),
    }
  }
  report.updatedAt = new Date().toISOString()
  saveReport(ctx, report)
  sendHealthReport(ctx)
}

function registerHealthIpc(ctx) {
  ipcMain.on('health_get', () => {
    sendHealthReport(ctx)
  })

  // nodeId 指定時はそのノードだけスキャンする（2026-12-13 So 要望:
  // 全アカウントを毎回スキャンしたくない）。省略時は従来どおり全ノード。
  ipcMain.on('health_scan_start', async (e, nodeId) => {
    try {
      if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
      if (!ctx.inventory) throw new Error('データ層が初期化されていません')
      let nodes = await ctx.inventory.listNodes()
      if (nodeId) nodes = nodes.filter((n) => n._id === nodeId)
      if (!nodes.length) {
        e.sender.send('health_result', { ok: false, error: 'ブラウザノードがまだ登録されていません。' })
        return
      }
      let created = 0
      for (const node of nodes) {
        for (const platform of ['mercari', 'yahoo']) {
          const exists = Array.from(ctx.managerServer.tasks.values()).some(
            (t) => t.type === 'healthscan' && t.node_id === node._id &&
              t.platform === platform && (t.status === 'pending' || t.status === 'running')
          )
          if (exists) continue
          ctx.managerServer.addTask({
            platform,
            type: 'healthscan',
            trigger: 'health',
            node_id: node._id,
            title: '绑定体检',
          })
          created += 1
        }
      }
      ctx.sendTaskList()
      e.sender.send('health_result', { ok: true, created })
    } catch (err) {
      e.sender.send('health_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  // 扫描编号: レンダラーが選んだ未绑定出品 (最大 50 件/タスク) を
  // ノード×プラットフォームに分けて codescan タスクにする。
  ipcMain.on('so_codescan_start', (e, items) => {
    try {
      if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
      const list = Array.isArray(items) ? items : []
      const groups = new Map()
      for (const it of list) {
        if (!it || !it.listingId || !it.listingUrl) continue
        const key = String(it.nodeId || '') + '|' + String(it.platform || '')
        if (!groups.has(key)) groups.set(key, { nodeId: String(it.nodeId || ''), platform: String(it.platform || ''), items: [] })
        groups.get(key).items.push({ listingId: String(it.listingId), url: String(it.listingUrl) })
      }
      let created = 0
      for (const g of groups.values()) {
        if (!g.platform || !g.items.length) continue
        const exists = Array.from(ctx.managerServer.tasks.values()).some(
          (t) => t.type === 'codescan' && t.node_id === g.nodeId &&
            t.platform === g.platform && (t.status === 'pending' || t.status === 'running')
        )
        if (exists) continue
        for (let i = 0; i < g.items.length; i += 50) {
          ctx.managerServer.addTask({
            platform: g.platform,
            type: 'codescan',
            trigger: 'codescan',
            node_id: g.nodeId,
            items: g.items.slice(i, i + 50),
          })
          created += 1
        }
      }
      ctx.sendTaskList()
      e.sender.send('codescan_result', { ok: true, created })
    } catch (err) {
      e.sender.send('codescan_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('health_dismiss', (e, key) => {
    if (!key) return
    const report = loadReport(ctx)
    if (!report.dismissed.includes(key)) report.dismissed.push(key)
    saveReport(ctx, report)
    sendHealthReport(ctx)
  })

  // 扫描結果の全消去（2026-12-13 ユーザー要望）: health-report.json
  // 自体を削除する（非表示フラグではない）。未绑定リスト・異常警告・
  // 扫描编号の結果・忽略記録がすべて消え、必要なら再スキャンする。
  // バインド済みレコードは inventory 側に独立して存在し、この
  // ファイルを参照しないため影響なし。
  ipcMain.on('health_clear', () => {
    try {
      fs.unlinkSync(reportFilePath(ctx))
    } catch (e) {
      if (!e || e.code !== 'ENOENT') {
        // 削除できない場合は空レポートで上書きして実質消去する
        saveReport(ctx, emptyReport())
      }
    }
    sendHealthReport(ctx)
  })
}

module.exports = { registerHealthIpc, applyHealthScanResult, applyCodeScanResult, sendHealthReport }
