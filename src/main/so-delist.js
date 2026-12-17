'use strict'

// So 分支的下架评估。库存来自腾讯文档 (由 so-doc 读好后传入), 不读本地。
//
// 规则 (2026-12-17 按 So 的实际用法改正, 取代 2026-11-30 的旧规则):
// - 上架多少个账号/平台都不限制, 在售数超过库存是 So 的故意曝光策略
//   (慢销品多账号铺货), 程序不纠正、不提醒。超卖风险由 So 自担
//   (用户 2026-12-17 明确: 不用管超卖问题)。
// - 只有库存 = 0 时才下架: 该组 (编号+状况) 的在售全部下架,
//   不看自动下架开关 (So 版该开关已无判定作用, UI 同步隐藏)。
//   触发点不变 (卖出扣减后 / 手动登记销售后 / 上架成功后 / 巡检),
//   库存 > 0 时评估直接跳过。库存 0 的评估保留在巡检与上架成功后,
//   是为了覆盖「文档库存被手动改 0」「库存已 0 又生出新记录」这类
//   没有卖出事件的情形。
// - Yahoo 有竞拍的下不了: 扩展侧会中止并回报, 走手动提醒 (主线同款)。
// - 正在被其他任务 (再出品/下架/再开) 占用的记录不碰; 剩 1 件规则下
//   这种记录改为生成手动提醒, 保证全下不会被静默跳过。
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
    // 只有真数字才算读到了库存: Number('')/Number(false) 都会变成 0,
    // 守卫必须写死类型, 不给「读不到」任何变成 0 的路径。
    if (typeof stock !== 'number' || !Number.isFinite(stock)) return out
    const stockNum = Math.max(0, Math.round(Number(stock)))
    // 库存 > 0: 不下架。在售数超过库存是 So 的多账号曝光策略, 不纠正。
    if (stockNum > 0) return out
    const records = await ctx.inventory.listListings(code)
    const mine = records.filter((r) => r.condition_id === condId)
    const live = mine.filter((r) => r.listing_id && r.listing_state === 'live')
    if (!live.length) return out
    const busy = busyRecordIds()

    // 库存 = 0: 全部下架, 不看自动下架开关。被其他任务占用的记录
    // 暂时下不了, 生成手动提醒, 保证全下不会被静默跳过。
    let blocked = 0
    for (const rec of [...live].sort(byOldest)) {
      if (busy.has(rec._id)) {
        blocked += 1
        continue
      }
      try {
        out.created.push(createDelistTaskForRecord(rec, 'so-stock0'))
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
          '文档库存已是 0 件, 应全部下架, 但有 ' + blocked +
          ' 条暂时下不了 (任务进行中或创建失败)。请手动下架。',
      })
    }
    out.excess = live.length
    return out
  }

  return { evaluateSoDelist }
}

module.exports = { createSoDelist }
