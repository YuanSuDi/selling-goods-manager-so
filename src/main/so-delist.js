'use strict'

// So 分支的下架评估。库存来自腾讯文档 (由 so-doc 读好后传入), 不读本地。
//
// 规则 (用户 2026-11-30 为 So 分支定):
// - 库存剩 1 件时: 该组 (编号+状况) 的其他在售全部下架, 只留最新的一条,
//   不看自动下架开关。库存 0 件同理, 全下不留。
//   (曝光式上架的收口: 2 件上 3 平台, 卖掉第一件后自动收拢到最新一条,
//   防最后一件被多个平台同时卖出。)
// - 库存 ≥ 2 时: 沿用主线引擎的余量规则 —— 余量 = 在售数 − 库存,
//   只下「自动下架」开关 ON 的记录 (最旧优先, 保最新, 下够余量为止),
//   下不完的部分生成手动下架提醒, 不强下。
// - Yahoo 有竞拍的下不了: 扩展侧会中止并回报, 走手动提醒 (主线同款)。
// - 正在被其他任务 (再出品/下架/再开) 占用的记录不碰; 剩 1 件规则下
//   这种记录改为生成手动提醒, 保证「只留最新」不会被静默跳过。
//
// createDelistTaskForRecord / ensureManualDelistEntry 复用主线 delist.js
// 的实现 (任务形状、手动条目去重都已验证), 由 background 注入。

function createSoDelist(ctx, helpers) {
  const { createDelistTaskForRecord, ensureManualDelistEntry } = helpers

  function busyRecordIds() {
    const busy = new Set()
    if (!ctx.managerServer) return busy
    for (const t of ctx.managerServer.tasks.values()) {
      if (
        (t.type === 'relist' || t.type === 'delist' || t.type === 'resume') &&
        (t.status === 'pending' || t.status === 'running') &&
        t.listing_id
      ) {
        busy.add(t.listing_id)
      }
    }
    return busy
  }

  function byOldest(a, b) {
    return String(a.listed_at || a.createdAt || '').localeCompare(
      String(b.listed_at || b.createdAt || '')
    )
  }

  async function evaluateSoDelist(code, condId, stock) {
    const out = { created: [], manual: null, excess: 0 }
    if (!ctx.inventory || !ctx.managerServer || !code || !condId) return out
    if (stock == null || !Number.isFinite(Number(stock))) return out
    const stockNum = Math.max(0, Math.round(Number(stock)))
    const records = await ctx.inventory.listListings(code)
    const mine = records.filter((r) => r.condition_id === condId)
    const live = mine.filter((r) => r.listing_id && r.listing_state === 'live')
    if (!live.length) return out
    const busy = busyRecordIds()

    if (stockNum <= 1) {
      // 剩 1 件 (或 0 件): 只留最新 stockNum 条, 其余全下, 不看开关。
      const newestFirst = [...live].sort((a, b) => byOldest(b, a))
      const keep = new Set(newestFirst.slice(0, stockNum).map((r) => r._id))
      const victims = live.filter((r) => !keep.has(r._id)).sort(byOldest)
      let blocked = 0
      for (const rec of victims) {
        if (busy.has(rec._id)) {
          blocked += 1
          continue
        }
        try {
          out.created.push(
            createDelistTaskForRecord(rec, stockNum === 0 ? 'so-stock0' : 'so-stock1')
          )
        } catch (e) {
          blocked += 1
        }
      }
      if (blocked > 0) {
        out.manual = ensureManualDelistEntry({
          product_no: code,
          condition_id: condId,
          platform: mine.length ? mine[0].platform : 'mercari',
          reason:
            '文档库存只剩 ' + stockNum + ' 件, 应只保留最新 ' + stockNum +
            ' 条在售, 但有 ' + blocked + ' 条暂时下不了 (任务进行中或创建失败)。请手动下架多余的出品。',
        })
      }
      out.excess = victims.length
      return out
    }

    // 库存 ≥ 2: 主线余量规则。
    let excess = live.length - stockNum
    out.excess = Math.max(0, excess)
    if (excess <= 0) return out
    const victims = live
      .filter((r) => r.auto_delist && !busy.has(r._id))
      .sort(byOldest)
    for (const rec of victims) {
      if (excess <= 0) break
      try {
        out.created.push(createDelistTaskForRecord(rec, 'so-delist'))
        excess -= 1
      } catch (e) {
        console.warn('[so-delist] task skipped:', e && e.message)
      }
    }
    if (excess > 0) {
      out.manual = ensureManualDelistEntry({
        product_no: code,
        condition_id: condId,
        platform: mine.length ? mine[0].platform : 'mercari',
        reason:
          '出品中 ' + live.length + ' 件 / 文档库存 ' + stockNum + ' 件, 多 ' + excess +
          ' 件, 但自动下架的记录不够。请手动下架。',
      })
    }
    return out
  }

  return { evaluateSoDelist }
}

module.exports = { createSoDelist }
