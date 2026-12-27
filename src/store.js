// So 分支の共有ストア。
// 主线版との違い: 商品 (product) の状態は一切持たない。正本は
// - 出品レコード・状態 (状况) ・ノード: メインプロセス → inventory_meta
// - 文档 (腾讯文档) の库存・待处理・巡检: メインプロセス (so-doc) → so_state
// - 在售対照 (绑定体检): health_report
// の 3 チャンネルだけ。
import { ref, computed } from 'vue'

const ipc = window.ipcRenderer

// ---- 提示消息 ----
export const alertDisFlg = ref(false)
export const alertMsg = ref('')
export const successFlg = ref(false)
export const successMsg = ref('')
export const alertDisFlgHandleClose = () => {
  alertDisFlg.value = false
}
export const showError = (msg) => {
  alertMsg.value = msg || '操作失败'
  alertDisFlg.value = true
}
export const showSuccess = (msg) => {
  successMsg.value = msg || ''
  successFlg.value = true
}

const handleMetaResult = (result, okText) => {
  if (result && result.ok) {
    if (okText) showSuccess(okText)
  } else {
    showError((result && result.error) || '操作失败')
  }
}

// ---- 共通アクション ----
// ISO (UTC) → ローカル時刻表示。文字列をそのまま切ると UTC が出てしまう。
export const fmtLocal = (iso, seconds) => {
  if (!iso) return ''
  const d = new Date(iso)
  if (isNaN(d.getTime())) return String(iso)
  const p = (n) => String(n).padStart(2, '0')
  const base = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes())
  return seconds ? base + ':' + p(d.getSeconds()) : base
}

export const urlClick = (url) => {
  if (url) ipc.send('url', url)
}

// ---- 連携情報モーダル ----
export const mgrInfoFlag = ref(false)
export const mgrInfo = ref({})
export const showManagerInfo = () => {
  ipc.send('get_manager_info')
}
export const saveExtDeployPaths = (paths) => {
  ipc.send('set_ext_deploy_paths', paths)
}
// LAN ノード接続スイッチ (v0.1.62)。保存後、管理器の再起動で反映。
export const saveLanListen = (enabled) => {
  ipc.send('set_lan_listen', !!enabled)
}
ipc.on('manager_info', (e, info) => {
  mgrInfo.value = info || {}
  mgrInfoFlag.value = true
})

// ---- 出品タスク ----
export const taskModalFlag = ref(false)
export const taskList = ref([])
export const activeTaskCount = computed(
  () => taskList.value.filter((t) => t.status === 'pending' || t.status === 'running').length
)
export const requestTaskList = () => ipc.send('list_tasks')
export const openTaskModal = () => {
  taskModalFlag.value = true
  requestTaskList()
}
ipc.on('tasks_list', (e, list) => {
  taskList.value = Array.isArray(list) ? list : []
})
ipc.send('list_tasks')

ipc.on('list_task_created', (e, payload) => {
  if (payload && payload.ok) {
    showSuccess(payload.auto ? '已自动创建出品任务' : '已创建出品任务')
    requestTaskList()
  }
})

// 卖出通知: 库存は文档の扣完値 (doc_stock)。pending のときは待处理行き。
ipc.on('sale_reported', (e, sale) => {
  if (!sale) return
  const pName = sale.platform === 'yahoo' ? 'ヤフオク' : 'Mercari'
  if (sale.deduct_status === 'pending' || sale.deduct_status === 'no-doc') {
    showError(`${pName} 卖出已记录 (${sale.product_no}), 但文档扣减失败, 已进「待处理」。`)
  } else if (sale.deduct_status === 'zero') {
    showError(`${pName} 卖出已记录 (${sale.product_no}), 但文档库存已是 0, 已进「待处理」。`)
  } else {
    showSuccess(`${pName} 卖出已记录 (${sale.product_no}), 文档库存剩 ${sale.doc_stock}`)
  }
})

// ---- 状態 (状况) ・出品レコード・ノード ----
export const conditions = ref([])
export const listings = ref([])
export const nodes = ref([])
ipc.on('inventory_meta', (e, meta) => {
  if (!meta) return
  conditions.value = Array.isArray(meta.conditions) ? meta.conditions : []
  listings.value = Array.isArray(meta.listings) ? meta.listings : []
  nodes.value = Array.isArray(meta.nodes) ? meta.nodes : []
})
ipc.send('get_inventory_meta')
export const refreshMeta = () => ipc.send('get_inventory_meta')

// ---- 节点在线状态 (心跳) ----
// 扩展约每分钟轮询一次管理器, 每次都更新节点的 lastSeenAt。超过
// 150 秒没心跳视为离线 (那个 Chrome 关了或扩展进程停了, 任务没人
// 领取)。nowTick 每 20 秒跳一次并顺带刷新 meta, 让顶栏和連携情報
// 里的在线指示保持新鲜 (2026-12-02 用户要求: 要能一眼看出心跳死活)。
export const nowTick = ref(Date.now())
setInterval(() => { nowTick.value = Date.now(); refreshMeta() }, 20000)
export const nodeOnline = (n) => {
  void nowTick.value
  if (!n || !n.lastSeenAt) return false
  return nowTick.value - new Date(n.lastSeenAt).getTime() <= 150 * 1000
}
export const nodeAgoText = (n) => {
  if (!n || !n.lastSeenAt) return '从未连接'
  const s = Math.max(0, Math.floor((nowTick.value - new Date(n.lastSeenAt).getTime()) / 1000))
  if (s < 90) return '刚刚'
  if (s < 3600) return Math.floor(s / 60) + ' 分钟前'
  if (s < 86400) return Math.floor(s / 3600) + ' 小时前'
  return Math.floor(s / 86400) + ' 天前'
}

export const defaultCondition = computed(
  () => conditions.value.find((c) => c.isDefault) || conditions.value[0] || null
)
export const conditionName = (id) => {
  const c = conditions.value.find((x) => x._id === id)
  return c ? c.name : '未知状况'
}
export const nodeLabel = (nodeId) => {
  if (!nodeId) return '未分配'
  const n = nodes.value.find((x) => x._id === nodeId)
  if (!n) return '未知节点'
  return n.name || ('无名 (' + String(nodeId).slice(0, 6) + ')')
}
export const platformName = (p) => (p === 'yahoo' ? 'ヤフオク' : 'メルカリ')
export const recordsForCondition = (productNo, conditionId) =>
  listings.value.filter((r) => r.product_no === productNo && r.condition_id === conditionId)

export const saveCondition = (data) => ipc.send('condition_save', data)
export const deleteConditionById = (id) => ipc.send('condition_delete', { id })
export const saveListing = (data) => ipc.send('listing_save', data)
export const saveListingFlags = (data) => ipc.send('listing_flags', data)
export const deleteListingById = (id) => ipc.send('listing_delete', { id })
export const deleteListingsByIds = (ids) => ipc.send('listing_delete_many', { ids })
ipc.on('listing_delete_many_result', (e, result) => {
  if (result && result.ok) {
    showSuccess(
      '已删除 ' + (result.deleted || 0) + ' 条出品记录' +
      (result.failed && result.failed.length ? ' (失败 ' + result.failed.length + ' 条)' : '') +
      '。平台上的出品和文档库存没有动。'
    )
  } else {
    showError((result && result.error) || '批量删除失败')
  }
})
export const relistListing = (id) => ipc.send('listing_relist', { id })
export const delistListingNow = (id) => ipc.send('listing_delist_now', { id })
export const relistListingNow = (id) => ipc.send('listing_relist_now', { id })
export const claimListing = (id) => ipc.send('listing_claim', { id })
export const fixListingNode = (id, nodeId) => ipc.send('listing_fix_node', { id, node_id: nodeId })
export const setListingState = (id, state) => ipc.send('listing_set_state', { id, state })
export const renameNode = (nodeId, name) => ipc.send('node_rename', { nodeId, name })
export const deleteNodeById = (nodeId) => ipc.send('node_delete', { nodeId })
export const migrateNode = (fromId, toId) => ipc.send('node_migrate', { fromId, toId })

ipc.on('condition_result', (e, result) => handleMetaResult(result, '状况已更新。'))
ipc.on('listing_result', (e, result) =>
  handleMetaResult(
    result,
    result && result.claimed
      ? '已创建所有权确认任务, 对应浏览器下次轮询时确认。'
      : null
  )
)
ipc.on('node_result', (e, result) => handleMetaResult(result, '节点已更新。'))
ipc.on('node_migrate_result', (e, result) => {
  if (result && result.ok) {
    showSuccess(
      '节点迁移完成: ' + (result.moved || 0) + ' 条出品记录' +
      (result.tasksMoved ? '、' + result.tasksMoved + ' 个待执行任务' : '') +
      '已改绑到新节点。旧节点现在可以删除了。'
    )
  } else {
    showError((result && result.error) || '节点迁移失败')
  }
})
ipc.on('node_mismatch', (e, info) => {
  if (!info) return
  showError(`卖出报告的浏览器与记录分配的节点不一致 (${info.product_no} / ${platformName(info.platform)})。请在出品记录里确认节点分配。`)
})

// ---- 绑定体检 (在售対照) ----
export const healthReport = ref(null)
export const healthIssues = computed(
  () => (healthReport.value && healthReport.value.issues) || []
)
export const healthIssueCount = computed(() => healthIssues.value.length)
ipc.on('health_report', (e, report) => {
  healthReport.value = report || null
})
ipc.send('health_get')
export const startHealthScan = (nodeId) => ipc.send('health_scan_start', nodeId || '')
export const dismissHealthIssue = (key) => ipc.send('health_dismiss', key)
export const clearHealthReport = () => ipc.send('health_clear')
ipc.on('health_result', (e, result) =>
  handleMetaResult(result, '已开始扫描。各浏览器会依次读取在售列表 (约 1 分钟)。')
)
// ---- 扫描编号 (商品説明の「商品番号:」を拾う) ----
export const codeResults = computed(
  () => (healthReport.value && healthReport.value.codeResults) || {}
)
export const startCodeScan = (items) => ipc.send('so_codescan_start', items)
ipc.on('codescan_result', (e, result) =>
  handleMetaResult(result, '已开始扫描编号。浏览器会逐个打开商品页读说明, 结果自动回填; 条数多时按 50 条一批排队扫。')
)

// ---- So 分支: 腾讯文档 (so-doc) ----
export const soState = ref(null)
ipc.on('so_state', (e, state) => {
  soState.value = state || null
})
ipc.send('so_get_state')
export const soLoadState = () => ipc.send('so_get_state')
export const soSaveSettings = (data) => ipc.send('so_save_settings', data)
export const soSweepNow = () => ipc.send('so_sweep_now')

// ---- アプリ更新 ----
// メインプロセスが electron-updater の状態（检查中・最新・下载中・已下载）を
// updater_state で配信する。手動チェックと定時チェック（起動時 + 4 時間ごと）。
// 更新先は So 専用リポジトリ selling-goods-manager-so (package.json の publish)。
export const updaterState = ref(null)
ipc.on('updater_state', (e, state) => {
  updaterState.value = state || null
})
ipc.send('get_updater_state')
export const checkForUpdates = () => ipc.send('check_for_updates')
export const quitAndInstallUpdate = () => ipc.send('quit_and_install')
export const soBind = (data) => ipc.send('so_bind', data)
export const soUpdateRecord = (data) => ipc.send('so_record_update', data)
export const soConfirmColumn = (data) => ipc.send('so_confirm_column', data)
export const soIgnoreColumn = (data) => ipc.send('so_ignore_column', data)
export const soPendingRetry = (id) => ipc.send('so_pending_retry', { id })
export const soPendingDismiss = (id) => ipc.send('so_pending_dismiss', { id })
export const soAckZero = (code, condId) => ipc.send('so_zero_ack', { code, condId })
export const soSetCondMap = (map) => ipc.send('so_condmap_set', { map })
export const soPriceChange = (recordIds, price) => ipc.send('so_price_change', { recordIds, price })
ipc.on('so_price_result', (e, result) => {
  if (result && result.ok) {
    showSuccess('已创建 ' + (result.created || 0) + ' 个改价任务' + (result.skipped ? ', 跳过 ' + result.skipped + ' 条' : '') + '。各浏览器会依次执行。')
  } else {
    showError((result && result.error) || '改价任务创建失败')
  }
})
export const soCopyListing = (payload) => ipc.send('so_copy_listing', payload)
ipc.on('so_copy_listing_result', (e, result) => {
  if (result && result.ok) {
    showSuccess(
      '已创建 ' + (result.created || 0) + ' 个复制上架任务' +
      (result.skipped && result.skipped.length ? '。跳过: ' + result.skipped.join('; ') : '') +
      '。各浏览器会依次执行。' +
      (result.warning ? ' ' + result.warning : '')
    )
  } else {
    showError((result && result.error) || '复制任务创建失败')
  }
})

export const soMultiList = (payload) => ipc.send('so_multi_list', payload)
ipc.on('so_multi_list_result', (e, result) => {
  if (result && result.ok) {
    showSuccess(
      '已创建 ' + (result.created || 0) + ' 个上架任务' +
      (result.skipped && result.skipped.length ? '。跳过: ' + result.skipped.join('; ') : '') +
      '。各浏览器会依次执行。' +
      (result.warning ? ' ' + result.warning : '')
    )
  } else {
    showError((result && result.error) || '上架任务创建失败')
  }
})

ipc.on('so_result', (e, result) => {
  if (!result) return
  if (result.ok) {
    const texts = {
      settings: '设置已保存。',
      sweep: '巡检完成。',
      'confirm-column': '已把该列加为状况。',
      'ignore-column': '已忽略该列。',
      'pending-retry': '已补扣成功。',
      'pending-dismiss': '已忽略这条待处理。',
    }
    if (texts[result.action]) showSuccess(texts[result.action])
  } else {
    showError(result.error || '操作失败')
  }
})
ipc.on('so_bind_result', (e, result) => {
  if (!result) return
  if (result.ok) {
    if (result.located) {
      showSuccess(`绑定成功, 已在文档定位到这一行 (当前库存 ${result.stock})。`)
    } else {
      showSuccess('记录已创建, 但没能在文档里定位到这一行, 已进「待处理」。')
    }
  } else {
    showError(result.error || '绑定失败')
  }
})

// 文档库存缓存 (so_state.stockCache): key = 编号|状况ID
export const docStockOf = (code, condId) => {
  const cache = (soState.value && soState.value.stockCache) || {}
  const entry = cache[code + '|' + condId]
  return entry ? entry.stock : null
}
export const soPendingCount = computed(
  () => ((soState.value && soState.value.pending) || []).length +
    ((soState.value && soState.value.unrecognized) || []).length +
    ((soState.value && soState.value.zeroStock) || []).length
)
