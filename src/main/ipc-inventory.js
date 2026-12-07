'use strict'

const { ipcMain } = require('electron')
const { parseListingId, listingUrl } = require('../inventory-v2')

// v0.2.0 の在庫まわり IPC（状態・出品レコード・ノード）。
// 共有状態とヘルパーは ctx 経由で参照する（実体は background.js）。
function registerInventoryIpc(ctx) {
  ipcMain.on('get_inventory_meta', () => {
    ctx.sendInventoryMeta()
  })

  ipcMain.on('condition_save', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.saveCondition(data || {})
      : { ok: false, error: 'データ層が初期化されていません。' }
    e.sender.send('condition_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })

  ipcMain.on('condition_delete', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.deleteCondition((data || {}).id)
      : { ok: false, error: 'データ層が初期化されていません。' }
    e.sender.send('condition_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })

  ipcMain.on('listing_save', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.saveListing(data || {})
      : { ok: false, error: 'データ層が初期化されていません。' }
    if (result.ok && result.listing) {
      // 既定状態のレコードは旧フィールドへ二重書きする。
      const rec = result.listing
      if (rec.condition_id === ctx.defaultConditionId) {
        const bind = ctx.platformBinding(rec.platform)
        await ctx.dbUpdate(ctx.db, { product_no: rec.product_no }, {
          $set: { [bind.refField]: rec.listing_url, [bind.autoField]: !!rec.auto_restock },
        })
        ctx.refreshRenderer()
      }
    }
    e.sender.send('listing_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })

  // So 分支: スイッチ類 (自動補充/自動下架/上限) だけを書き換える。
  // listing_save の更新経路は状態を live に戻してしまうため、販売済み
  // レコードのスイッチ切替には使えない。
  ipcMain.on('listing_flags', async (e, data) => {
    try {
      if (!ctx.inventory) throw new Error('データ層が初期化されていません')
      const $set = {}
      if (data && data.auto_restock !== undefined) $set.auto_restock = !!data.auto_restock
      if (data && data.auto_delist !== undefined) $set.auto_delist = !!data.auto_delist
      if (data && data.node_id !== undefined) $set.node_id = String(data.node_id || '')
      if (data && data.quota !== undefined) {
        $set.quota = data.quota === '' || data.quota == null ? null : Math.max(0, Number(data.quota))
      }
      const rec = await ctx.inventory.updateListing((data || {}).id, $set)
      e.sender.send('listing_result', { ok: !!rec })
      if (rec) ctx.sendInventoryMeta()
    } catch (err) {
      e.sender.send('listing_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  // So 分支: 出品レコードの手動編集 (番号・状況・平台・リンク・節点・
  // 状態・已售・スイッチ)。売出後に実績とズレた場合の訂正用。
  // 番号か状況が変わったら文档の定位キャッシュを捨てて再定位させる。
  ipcMain.on('so_record_update', async (e, data) => {
    try {
      if (!ctx.inventory) throw new Error('データ層が初期化されていません')
      const id = (data || {}).id
      const cur = id ? await ctx.inventory.getListing(id) : null
      if (!cur) throw new Error('记录不存在')
      const $set = {}
      if (data.product_no !== undefined) {
        const v = String(data.product_no || '').trim()
        if (!v) throw new Error('编号不能为空')
        $set.product_no = v
      }
      if (data.condition_id !== undefined) {
        if (!data.condition_id) throw new Error('请选择状况')
        $set.condition_id = data.condition_id
      }
      if (data.platform !== undefined) $set.platform = data.platform === 'yahoo' ? 'yahoo' : 'mercari'
      if (data.listing_ref !== undefined) {
        const plat = $set.platform || cur.platform
        const lid = parseListingId(plat, data.listing_ref)
        if (!lid) throw new Error('出品链接 / ID 无效')
        $set.listing_id = lid
        $set.listing_url = listingUrl(plat, lid)
      }
      if (data.node_id !== undefined) $set.node_id = String(data.node_id || '')
      if (
        data.listing_state !== undefined &&
        ['live', 'sold', 'unlisted', 'deleted', 'paused', 'unknown'].includes(data.listing_state)
      ) {
        $set.listing_state = data.listing_state
        if (data.listing_state !== cur.listing_state) $set.state_at = new Date().toISOString()
      }
      if (data.sold_count !== undefined) $set.sold_count = Math.max(0, Number(data.sold_count) || 0)
      if (data.price !== undefined) {
        $set.price = data.price != null && data.price !== '' && Number(data.price) > 0
          ? Math.round(Number(data.price))
          : null
      }
      if (data.auto_restock !== undefined) $set.auto_restock = !!data.auto_restock
      if (data.auto_delist !== undefined) $set.auto_delist = !!data.auto_delist
      if (
        ($set.product_no && $set.product_no !== cur.product_no) ||
        ($set.condition_id && $set.condition_id !== cur.condition_id)
      ) {
        $set.doc_sheet_id = ''
        $set.doc_record_id = ''
      }
      const rec = await ctx.inventory.updateListing(id, $set)
      e.sender.send('listing_result', { ok: !!rec })
      if (rec) ctx.sendInventoryMeta()
    } catch (err) {
      e.sender.send('listing_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('listing_delete', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.deleteListing((data || {}).id)
      : { ok: false, error: 'データ層が初期化されていません。' }
    if (result.ok && result.listing && result.listing.condition_id === ctx.defaultConditionId) {
      const bind = ctx.platformBinding(result.listing.platform)
      const rest = (await ctx.inventory.listListings(result.listing.product_no)).filter(
        (r) => r.platform === result.listing.platform && r.condition_id === ctx.defaultConditionId
      )
      if (!rest.length) {
        await ctx.dbUpdate(ctx.db, { product_no: result.listing.product_no }, {
          $set: { [bind.refField]: null, [bind.autoField]: false },
        })
        ctx.refreshRenderer()
      }
    }
    e.sender.send('listing_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })

  // 一括削除 (2026-12-03 So の要望): 1 件削除と同じ後始末を件数分回し、
  // 結果はまとめて 1 回だけ返す。レコードだけを消し、プラットフォーム
  // の出品やドキュメント在庫には触れない (単件削除と同じ意味)。
  ipcMain.on('listing_delete_many', async (e, data) => {
    const ids = Array.isArray((data || {}).ids)
      ? [...new Set(data.ids.map((x) => String(x || '')).filter(Boolean))].slice(0, 500)
      : []
    if (!ctx.inventory) {
      e.sender.send('listing_delete_many_result', { ok: false, error: 'データ層が初期化されていません。' })
      return
    }
    let deleted = 0
    const failed = []
    for (const id of ids) {
      const result = await ctx.inventory.deleteListing(id)
      if (!result.ok) {
        failed.push(id)
        continue
      }
      deleted += 1
      if (result.listing && result.listing.condition_id === ctx.defaultConditionId) {
        const bind = ctx.platformBinding(result.listing.platform)
        const rest = (await ctx.inventory.listListings(result.listing.product_no)).filter(
          (r) => r.platform === result.listing.platform && r.condition_id === ctx.defaultConditionId
        )
        if (!rest.length) {
          await ctx.dbUpdate(ctx.db, { product_no: result.listing.product_no }, {
            $set: { [bind.refField]: null, [bind.autoField]: false },
          })
          ctx.refreshRenderer()
        }
      }
    }
    e.sender.send('listing_delete_many_result', { ok: true, deleted, failed })
    if (deleted) ctx.sendInventoryMeta()
  })

  ipcMain.on('listing_relist', async (e, data) => {
    try {
      const record = ctx.inventory ? await ctx.inventory.getListing((data || {}).id) : null
      if (!record) {
        e.sender.send('listing_result', { ok: false, error: 'レコードが見つかりません。' })
        return
      }
      // So 分支: 補充の在庫ゲートは腾讯文档の库存で判定する (ローカル在庫なし)。
      let docStock = null
      if (ctx.soDoc) {
        try {
          docStock = await ctx.soDoc.readStockForRecord(record)
        } catch (err) {
          docStock = null
        }
      }
      if (docStock == null) {
        e.sender.send('listing_result', { ok: false, error: '文档库存を読み取れませんでした (文档设置・Token・编号の対応を確認してください)。' })
        return
      }
      if (!(docStock > 0)) {
        e.sender.send('listing_result', { ok: false, error: '文档のその状態の在庫が 0 です。' })
        return
      }
      const task = ctx.createRelistTaskForRecord(record, true, 'manual')
      e.sender.send('list_task_created', { ok: true, task, auto: false })
    } catch (err) {
      e.sender.send('listing_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  // 手動下架（テスト・即時実行用）: 在庫や自動下架スイッチと無関係に、
  // このレコードの下架タスクを今すぐ作る。実行内容は自動下架と同じ
  // （Mercari=一時停止 / Yahoo=取消し、入札時は中止）。
  ipcMain.on('listing_delist_now', async (e, data) => {
    try {
      const record = ctx.inventory ? await ctx.inventory.getListing((data || {}).id) : null
      if (!record) {
        e.sender.send('listing_result', { ok: false, error: 'レコードが見つかりません。' })
        return
      }
      if (!record.listing_id || record.listing_state !== 'live') {
        e.sender.send('listing_result', { ok: false, error: '出品中のレコードだけ下架できます。' })
        return
      }
      const task = ctx.createDelistTaskForRecord(record, 'manual')
      e.sender.send('list_task_created', { ok: true, task, auto: false })
    } catch (err) {
      e.sender.send('listing_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  // 手動再上架（テスト・即時実行用）: 「補充出品」と違い在庫ゲートを
  // 通さない。Mercari の一時停止中レコードは「再開」タスク、それ以外
  // （販売済・未出品など）は通常の再出品タスクを作る。
  // Mercari は「出品中」表示のレコードにも再開タスクを許す: プラットフォーム
  // 側で一時停止されたのにレコード状態が追いついていないケース用。
  // 再開タスクは編集ページで実状態を確認するので、出品中なら
  // 「既に出品中でした」で無事終了し、停止中なら再開する。
  ipcMain.on('listing_relist_now', async (e, data) => {
    try {
      const record = ctx.inventory ? await ctx.inventory.getListing((data || {}).id) : null
      if (!record) {
        e.sender.send('listing_result', { ok: false, error: 'レコードが見つかりません。' })
        return
      }
      if (
        record.platform === 'mercari' &&
        (record.listing_state === 'paused' || record.listing_state === 'live') &&
        record.listing_id
      ) {
        if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
        for (const t of ctx.managerServer.tasks.values()) {
          if (
            (t.type === 'resume' || t.type === 'delist') &&
            (t.status === 'pending' || t.status === 'running') &&
            t.listing_id === record._id
          ) {
            throw new Error('このレコードの下架/再開タスクが既に実行待ちです')
          }
        }
        const task = ctx.managerServer.addTask({
          product_no: record.product_no,
          platform: record.platform,
          type: 'resume',
          itemUrl: record.listing_url,
          autoSubmit: true,
          trigger: 'manual',
          condition_id: record.condition_id,
          listing_id: record._id,
          node_id: record.node_id || '',
        })
        ctx.persistTask(task)
        ctx.sendTaskList()
        e.sender.send('list_task_created', { ok: true, task, auto: false })
        return
      }
      if (record.listing_state === 'live') {
        e.sender.send('listing_result', { ok: false, error: '既に出品中です。' })
        return
      }
      // 終了分まで削除済みのレコードはシステム再出品が不可能なので
      // 「再上架」は受け付けない。コピー出品の「补货出品」を使う。
      if (record.listing_state === 'deleted') {
        e.sender.send('listing_result', { ok: false, error: '削除済みのレコードは再出品できません。補充出品を使ってください。' })
        return
      }
      const task = ctx.createRelistTaskForRecord(record, true, 'manual')
      e.sender.send('list_task_created', { ok: true, task, auto: false })
    } catch (err) {
      e.sender.send('listing_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('listing_claim', async (e, data) => {
    try {
      if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
      const record = ctx.inventory ? await ctx.inventory.getListing((data || {}).id) : null
      if (!record) {
        e.sender.send('listing_result', { ok: false, error: 'レコードが見つかりません。' })
        return
      }
      for (const t of ctx.managerServer.tasks.values()) {
        if (t.type === 'verify' && t.listing_id === record._id && t.status === 'pending') {
          // 既存の確認タスクがある場合はエラーにせず、試行済みノードを
          // リセットして全ノードへ再配信する（再クリック＝再試行）。
          t.attemptedBy = []
          if (ctx.tasksDb) ctx.tasksDb.update({ id: t.id }, t, { upsert: true }, () => {})
          ctx.sendTaskList()
          e.sender.send('listing_result', { ok: true, claimed: true, reset: true })
          return
        }
      }
      ctx.managerServer.addTask({
        product_no: record.product_no,
        platform: record.platform,
        type: 'verify',
        itemUrl: record.listing_url,
        autoSubmit: false,
        trigger: 'claim',
        condition_id: record.condition_id,
        listing_id: record._id,
        node_id: '*',
      })
      ctx.sendTaskList()
      e.sender.send('listing_result', { ok: true, claimed: true })
    } catch (err) {
      e.sender.send('listing_result', { ok: false, error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('listing_fix_node', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.updateListing((data || {}).id, { node_id: (data || {}).node_id || '' })
          .then((rec) => ({ ok: !!rec, listing: rec }))
          .catch((err) => ({ ok: false, error: String((err && err.message) || err) }))
      : { ok: false, error: 'データ層が初期化されていません。' }
    e.sender.send('listing_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })

  // 出品状態の手動修正。通常はイベントで自動更新されるが、実態と
  // ズレたときにユーザーが直接直せるようにする。変更後は下架判定を
  // 走らせる（例: 在庫0で「出品中」に直したら、その場で下架対象に
  // なる）。値が同じでも判定は走らせる（再判定の受け皿）。
  ipcMain.on('listing_set_state', async (e, data) => {
    const state = (data || {}).state
    if (!['live', 'sold', 'unlisted', 'deleted', 'unknown', 'paused'].includes(state)) {
      e.sender.send('listing_result', { ok: false, error: '状態の値が不正です。' })
      return
    }
    // 出品IDがないレコード（下架・取消しでIDが消えたもの）を「出品中」
    // にすると、リンクなしで出品中という壊れた状態になる（A342 で
    // 発生）。手動変更では許可しない。
    if (state === 'live' && ctx.inventory) {
      const rec = await ctx.inventory.getListing((data || {}).id).catch(() => null)
      if (rec && !rec.listing_id) {
        e.sender.send('listing_result', {
          ok: false,
          error: '出品IDがないレコードは「出品中」にできません。',
        })
        return
      }
    }
    const result = ctx.inventory
      ? await ctx.inventory.updateListing((data || {}).id, {
          listing_state: state,
          state_at: new Date().toISOString(),
        })
          .then((rec) => ({ ok: !!rec, listing: rec }))
          .catch((err) => ({ ok: false, error: String((err && err.message) || err) }))
      : { ok: false, error: 'データ層が初期化されていません。' }
    e.sender.send('listing_result', result)
    if (result.ok) {
      ctx.sendInventoryMeta()
      if (result.listing && ctx.evaluateDelist) {
        try {
          await ctx.evaluateDelist(result.listing.product_no, result.listing.condition_id)
        } catch (err) {
          console.warn('[manager] delist evaluation after manual state set skipped:', err && err.message)
        }
      }
    }
  })

  ipcMain.on('node_rename', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.renameNode((data || {}).nodeId, (data || {}).name)
      : { ok: false, error: 'データ層が初期化されていません。' }
    if (result.ok && result.node) {
      ctx.nodeInfoCache.set(result.node._id, { id: result.node._id, name: result.node.name || null })
    }
    e.sender.send('node_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })

  ipcMain.on('node_migrate', async (e, data) => {
    const fromId = (data || {}).fromId
    const toId = (data || {}).toId
    const result = ctx.inventory
      ? await ctx.inventory.migrateNodeListings(fromId, toId)
      : { ok: false, error: 'データ層が初期化されていません。' }
    let tasksMoved = 0
    if (result.ok && ctx.managerServer && ctx.managerServer.tasks) {
      for (const t of ctx.managerServer.tasks.values()) {
        if (t.node_id === fromId && t.status === 'pending') {
          t.node_id = toId
          if (ctx.persistTask) ctx.persistTask(t)
          tasksMoved += 1
        }
      }
      if (tasksMoved && ctx.sendTaskList) ctx.sendTaskList()
    }
    e.sender.send('node_migrate_result', Object.assign({}, result, { tasksMoved }))
    if (result.ok) ctx.sendInventoryMeta()
  })

  ipcMain.on('node_delete', async (e, data) => {
    const result = ctx.inventory
      ? await ctx.inventory.deleteNode((data || {}).nodeId)
      : { ok: false, error: 'データ層が初期化されていません。' }
    if (result.ok) ctx.nodeInfoCache.delete((data || {}).nodeId)
    e.sender.send('node_result', result)
    if (result.ok) ctx.sendInventoryMeta()
  })
}

module.exports = { registerInventoryIpc }
