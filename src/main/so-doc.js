'use strict'

// So 分支的核心: 腾讯文档是唯一的商品与库存账本。
// 本模块负责:
// - 文档定位: 出品记录的「编号」→ 子表 (sheet_id) + 行 (record_id);
//   记录的「状况」→ 文档列, 按 field_id 认列 (改名跟随, 只加不改)。
// - 卖出扣减: 唯一入口 adjustForSale —— 读文档当前值 → 写回 −1,
//   幂等 (已扣账按 saleKey 去重), 失败/0 库存一律进待处理队列, 绝不猜扣。
// - 定时巡检: 文档库存 vs 在售数对账 (下架交给 ctx.soDelistWithStock,
//   补上架用 ctx.createRelistTaskForRecord), 顺带重试失败的扣减、
//   刷新列映射、挂起未识别的新数字列。
// 状态存 userDataDir/so-doc.json; Token 只存这个文件, 不下发渲染进程。

const fs = require('fs')
const path = require('path')
const { ipcMain } = require('electron')
const { TdocClient } = require('./tdoc-client')
const { parseListingId } = require('../inventory-v2')

// ---- 与 tdoc-sync 同形的小工具 (那边已验证) ----

function fieldText(fv) {
  if (!fv) return ''
  if (fv.text_value && Array.isArray(fv.text_value.items)) {
    return fv.text_value.items.map((i) => i.text || '').join('')
  }
  if (fv.url_value && Array.isArray(fv.url_value.items)) {
    return fv.url_value.items.map((i) => i.text || '').join('')
  }
  return ''
}

// update_records 的 field_values 必须是 [{field: 标题, ...值}] 数组,
// 用标题作键的对象会被 API 静默忽略 (主线版踩过)。
function fvEntry(field, value) {
  return Object.assign({ field }, value)
}

async function fetchAllRecords(client, fileId, sheetId) {
  const all = []
  let offset = 0
  let total = null
  for (let page = 0; page < 50; page++) {
    const res = await client.callTool('smartsheet.list_records', {
      file_id: fileId,
      sheet_id: sheetId,
      limit: 100,
      offset,
    })
    const recs = res.records || []
    if (typeof res.total === 'number') total = res.total
    all.push(...recs)
    if (!res.has_more || !recs.length) break
    offset += recs.length
  }
  // 分页偶尔丢行 (有实绩) → 总数对不上就整表重读一次, 取较全的一份。
  if (total != null && all.length < total) {
    const again = []
    offset = 0
    for (let page = 0; page < 50; page++) {
      const res = await client.callTool('smartsheet.list_records', {
        file_id: fileId,
        sheet_id: sheetId,
        limit: 100,
        offset,
      })
      const recs = res.records || []
      again.push(...recs)
      if (!res.has_more || !recs.length) break
      offset += recs.length
    }
    if (again.length > all.length) return again
  }
  return all
}

function soError(kind, message) {
  const e = new Error(message)
  e.soKind = kind
  return e
}

// ---- 纯逻辑: 子表分析 (可单测) ----
// 给一张子表的字段清单, 判断它是不是库存表, 并算出:
// - condFields: Map 状况ID -> field (先按 field_id 跟随已映射列, 再按标题匹配未映射状况)
// - unrecognized: 没认领的数字列 (新状况列的候选; 价格列也会进来, 必须人工确认)
// fieldMap / ignoredTitles 会被就地更新 (标题跟随改名、标题匹配的新映射)。
function analyzeSheet(sheet, fields, conditions, settings, fieldMap, ignoredTitles) {
  const sheetId = sheet.sheet_id
  const sheetTitle = sheet.title
  const byTitle = new Map((fields || []).map((f) => [f.field_title, f]))
  const byId = new Map((fields || []).map((f) => [f.field_id, f]))
  const idF = byTitle.get(settings.idField)
  if (!idF) return { isInventory: false, sheetId, sheetTitle, reason: '没有编号字段' }
  const condFields = new Map()
  const mapped = fieldMap[sheetId] || {}
  for (const [condId, m] of Object.entries(mapped)) {
    const f = byId.get(m.fieldId)
    if (f) {
      condFields.set(condId, f)
      if (f.field_title !== m.title) m.title = f.field_title
    }
  }
  for (const c of conditions || []) {
    if (condFields.has(c._id)) continue
    const f = byTitle.get(c.name)
    if (f && f.field_type === 'number') {
      condFields.set(c._id, f)
      if (!fieldMap[sheetId]) fieldMap[sheetId] = {}
      fieldMap[sheetId][c._id] = { fieldId: f.field_id, title: f.field_title }
    }
  }
  const ignored = new Set(ignoredTitles[sheetId] || [])
  const knownIds = new Set([...condFields.values()].map((f) => f.field_id))
  const unrecognized = []
  for (const f of fields || []) {
    if (f.field_type !== 'number') continue
    if (knownIds.has(f.field_id)) continue
    if (f.field_title === settings.idField || f.field_title === settings.nameField) continue
    if (ignored.has(f.field_title)) continue
    unrecognized.push({ sheetId, sheetTitle, fieldId: f.field_id, title: f.field_title })
  }
  if (!condFields.size) {
    return { isInventory: false, sheetId, sheetTitle, reason: '没有状况列', unrecognized }
  }
  return { isInventory: true, sheetId, sheetTitle, idField: idF, condFields, unrecognized }
}

// 从一页记录里按编号找行。返回 {record, values} | null; 重号抛 dup-code。
function findRowByCode(records, code, idFieldTitle) {
  let found = null
  let count = 0
  for (const rec of records || []) {
    const values = {}
    for (const fv of rec.field_values || []) values[fv.field] = fv
    if (fieldText(values[idFieldTitle]).trim() === code) {
      count += 1
      if (!found) found = { record: rec, values }
    }
  }
  if (count > 1) throw soError('dup-code', '编号 ' + code + ' 在文档里有 ' + count + ' 行 (重号)')
  return found
}

// 库存单元格读数: 只有真数字才算读到了库存。单元格为空、被填成文本、
// 或字段缺失时返回 null (读不到), 绝不当 0 —— 文档格式出问题时把
// 「读不到」误判成库存 0 会触发全组下架 (2026-12-17 用户指示:
// 找不到库存不能下架)。显式填的 0 是 number_value: 0, 正常读作 0。
function cellNumber(values, title) {
  const fv = values && values[title]
  if (fv && typeof fv.number_value === 'number') return Math.max(0, Math.round(fv.number_value))
  return null
}

// ---- 平台状况 → 状况字典 的识别映射 (按平台分开) ----
// 煤炉和雅虎的状况体系不一样, 不能共用一张表:
// - Mercari: 最高档叫「新品、未使用」, 共 6 档。
// - Yahoo 拍卖: 最高档只叫「未使用」, 其余 5 档文字与煤炉相同,
//   但同名不等于分级口径相同, 所以映射按平台各存一份, 他可各配各的。
// So 的状况字典里 新品/九层新/使用痕迹明显 是成色, 没说明书/只有本体
// 是配件完整度 — 后者从平台成色标签读不出来, 永远不自动填。
// 映射值是状况名 (不是 id), 渲染端按名对字典; 值为空 = 不自动填。
const PLATFORM_COND_LABELS = {
  mercari: [
    '新品、未使用',
    '未使用に近い',
    '目立った傷や汚れなし',
    'やや傷や汚れあり',
    '傷や汚れあり',
    '全体的に状態が悪い',
  ],
  yahoo: [
    '未使用',
    '未使用に近い',
    '目立った傷や汚れなし',
    'やや傷や汚れあり',
    '傷や汚れあり',
    '全体的に状態が悪い',
  ],
}
const COND_MAP_PLATFORMS = Object.keys(PLATFORM_COND_LABELS)
function defaultCondMapFor(platform) {
  const top = platform === 'yahoo' ? '未使用' : '新品、未使用'
  return {
    [top]: '新品',
    '未使用に近い': '九层新',
    '目立った傷や汚れなし': '九层新',
    'やや傷や汚れあり': '使用痕迹明显',
    '傷や汚れあり': '使用痕迹明显',
    '全体的に状態が悪い': '使用痕迹明显',
  }
}
const DEFAULT_COND_MAP = {
  mercari: defaultCondMapFor('mercari'),
  yahoo: defaultCondMapFor('yahoo'),
}
// 生效映射 = 默认 + 他保存的覆盖。v0.1.11 存过一张不分平台的平表:
// 认出来后当作两个平台共同的覆盖迁移, 不丢他的设置。
function effectiveCondMap(stored) {
  const out = {}
  const flat = stored && !stored.mercari && !stored.yahoo ? stored : null
  for (const p of COND_MAP_PLATFORMS) {
    out[p] = { ...DEFAULT_COND_MAP[p] }
    const over = (stored && stored[p]) || flat
    if (over) {
      for (const label of PLATFORM_COND_LABELS[p]) {
        if (typeof over[label] === 'string') out[p][label] = over[label]
      }
    }
  }
  return out
}

// ---- 主模块 ----

function createSoDoc(ctx, opts) {
  const options = opts || {}
  const clientFactory = options.clientFactory || ((token) => new TdocClient(token))
  const stateFile = () => path.join(ctx.userDataDir, 'so-doc.json')

  function emptyState() {
    return {
      settings: { token: '', fileId: '', idField: '编号', nameField: '产品名称', sweepMinutes: 30 },
      fieldMap: {},
      ignoredTitles: {},
      sheetOf: {},
      ledger: [],
      pending: [],
      zeroStock: [],
      zeroAcked: [],
      condMap: null,
      unrecognized: [],
      stockCache: {},
      lastSweep: null,
    }
  }

  let state = emptyState()
  try {
    const parsed = JSON.parse(fs.readFileSync(stateFile(), 'utf8'))
    if (parsed && parsed.settings) {
      state = Object.assign(emptyState(), parsed)
      state.settings = Object.assign(emptyState().settings, parsed.settings || {})
    }
  } catch (e) { /* 没有就用空状态 */ }

  let pendingSeq = 0
  let sweeping = false
  let timer = null

  function saveState() {
    try {
      fs.writeFileSync(stateFile(), JSON.stringify(state, null, 2))
    } catch (e) {
      console.warn('[so-doc] state save failed:', e && e.message)
    }
  }

  function publicState() {
    const s = state.settings
    return {
      settings: {
        fileId: s.fileId || '',
        idField: s.idField || '编号',
        nameField: s.nameField || '产品名称',
        sweepMinutes: s.sweepMinutes || 30,
        tokenSet: !!s.token,
      },
      pending: state.pending,
      zeroStock: state.zeroStock,
      condMap: effectiveCondMap(state.condMap),
      condLabels: PLATFORM_COND_LABELS,
      ledger: state.ledger.slice(-50).reverse(),
      unrecognized: state.unrecognized,
      stockCache: state.stockCache,
      lastSweep: state.lastSweep,
      sweeping,
    }
  }

  function sendState() {
    const win = ctx.win
    if (!win || win.isDestroyed()) return
    win.webContents.send('so_state', publicState())
  }

  function makeClient() {
    const s = state.settings
    if (!s.token) throw soError('no-token', '腾讯文档 Token 未设置 (在「设置」里填)')
    if (!s.fileId) throw soError('no-file', '文档 ID 未设置 (在「设置」里填)')
    return clientFactory(s.token)
  }

  // ---- 待处理队列 ----
  function pendingKey(p) {
    if (p.saleKey) return p.type + '|' + p.saleKey
    if (p.type === 'locate-failed') return p.type + '|' + p.code + '|' + p.condId
    return p.type + '|' + (p.code || '') + '|' + (p.condId || '') + '|' + (p.itemId || '')
  }
  function upsertPending(entry) {
    const key = pendingKey(entry)
    const idx = state.pending.findIndex((p) => pendingKey(p) === key)
    const full = Object.assign({}, entry, {
      id: idx >= 0 ? state.pending[idx].id : 'pd_' + Date.now().toString(36) + (++pendingSeq),
      at: new Date().toISOString(),
    })
    if (idx >= 0) state.pending[idx] = full
    else state.pending.push(full)
    return full
  }
  function removePendingBySaleKey(saleKey) {
    state.pending = state.pending.filter((p) => p.saleKey !== saleKey)
  }
  function addLocatePending(record, reason) {
    upsertPending({
      type: 'locate-failed',
      code: record.product_no,
      condId: record.condition_id,
      recordDbId: record._id,
      reason: String(reason || ''),
    })
    saveState()
    sendState()
  }
  function noteUnmatchedSale(sale) {
    const platform = sale && sale.platform === 'yahoo' ? 'yahoo' : 'mercari'
    const itemId = String((sale && sale.itemId) || '')
    if (!itemId) return
    upsertPending({
      type: 'unmatched-sale',
      saleKey: platform + ':' + itemId,
      platform,
      itemId,
      nodeId: (sale && sale.nodeId) || '',
      reason: '检测到卖出, 但没有记录绑定这个出品。请先在「待绑定」里扫描绑定, 再核对这笔卖出是否需要处理。',
    })
    saveState()
    sendState()
  }

  // ---- 文档定位 ----
  // 子表结构缓存: 子表多时 (So 的文档 44 张) 逐张 list_fields 是每次
  // 定位最贵的一步, 而结构很少变。缓存原始 (子表 + 字段) 10 分钟,
  // analyzeSheet 每次本地重算 (它依赖状况字典和 fieldMap, 不能一起缓存)。
  // 冷扫描时 5 路并发取字段。定位失败 (找不到行/缺状况列) 时作废缓存,
  // 下次重新扫, 保证文档那边加了子表/列能及时被看见。
  let structureCache = null
  const STRUCTURE_TTL_MS = 10 * 60 * 1000

  async function scanSheetsRaw(client) {
    const s = state.settings
    if (
      structureCache &&
      structureCache.fileId === s.fileId &&
      Date.now() - structureCache.at < STRUCTURE_TTL_MS
    ) {
      return structureCache.sheets
    }
    const tablesRes = await client.callTool('smartsheet.list_tables', { file_id: s.fileId })
    const sheets = tablesRes.sheets || []
    const out = new Array(sheets.length)
    let next = 0
    const worker = async () => {
      while (next < sheets.length) {
        const i = next
        next += 1
        const fieldsRes = await client.callTool('smartsheet.list_fields', {
          file_id: s.fileId,
          sheet_id: sheets[i].sheet_id,
        })
        out[i] = { sh: sheets[i], fields: fieldsRes.fields || [] }
      }
    }
    await Promise.all([worker(), worker(), worker(), worker(), worker()])
    structureCache = { fileId: s.fileId, at: Date.now(), sheets: out }
    return out
  }

  async function scanSheets(client, conditions) {
    const s = state.settings
    const raw = await scanSheetsRaw(client)
    return raw.map(({ sh, fields }) => {
      const info = analyzeSheet(sh, fields, conditions, s, state.fieldMap, state.ignoredTitles)
      info.fields = fields
      return info
    })
  }

  // prefetched: 可选 Map(sheetId -> records[]), 巡检时复用已拉取的行。
  async function resolveLocation(record, client, conditions, prefetched) {
    const code = record.product_no
    const condId = record.condition_id
    const infos = (await scanSheets(client, conditions)).filter((i) => i.isInventory)
    if (!infos.length) throw soError('no-sheet', '文档里没有可用的库存子表 (缺编号字段或状况列)')
    // 快捷路径: 绑定时已经把子表+行记在记录上了。扣减时先直达那一行,
    // 只复核行还在、编号没变、并读当前值 (文档是账本, 值以文档为准)。
    // 复核不过 (行被挪/删/改号) 才走下面的全表搜索。巡检带 prefetched
    // 时不用快捷路径, 它本来就要全量对账。
    if (!prefetched && record.doc_sheet_id && record.doc_record_id) {
      const stored = infos.find((i) => i.sheetId === record.doc_sheet_id)
      const field = stored && stored.condFields.get(condId)
      if (stored && field) {
        const rows = await fetchAllRecords(client, state.settings.fileId, stored.sheetId)
        const row = (rows || []).find((r) => r.record_id === record.doc_record_id)
        if (row) {
          const values = {}
          for (const fv of row.field_values || []) values[fv.field] = fv
          if (fieldText(values[state.settings.idField]).trim() === code) {
            const value = cellNumber(values, field.field_title)
            if (value == null) {
              throw soError('no-stock-value', '子表「' + stored.sheetTitle + '」编号 ' + code + ' 的库存单元格不是数字 (空或格式有问题), 无法确认库存')
            }
            state.sheetOf[code] = { sheetId: stored.sheetId, sheetTitle: stored.sheetTitle }
            return {
              sheetId: stored.sheetId,
              sheetTitle: stored.sheetTitle,
              recordId: row.record_id,
              field,
              value,
            }
          }
        }
      }
    }
    let candidates = infos
    if (record.doc_sheet_id) {
      const stored = infos.find((i) => i.sheetId === record.doc_sheet_id)
      if (stored) candidates = [stored, ...infos.filter((i) => i !== stored)]
    }
    for (const info of candidates) {
      const records = prefetched && prefetched.has(info.sheetId)
        ? prefetched.get(info.sheetId)
        : await fetchAllRecords(client, state.settings.fileId, info.sheetId)
      const hit = findRowByCode(records, code, state.settings.idField)
      if (hit) {
        state.sheetOf[code] = { sheetId: info.sheetId, sheetTitle: info.sheetTitle }
        const field = info.condFields.get(condId)
        if (!field) {
          throw soError('no-column', '子表「' + info.sheetTitle + '」里没有这个状况的列 (未映射)')
        }
        const value = cellNumber(hit.values, field.field_title)
        if (value == null) {
          throw soError('no-stock-value', '子表「' + info.sheetTitle + '」编号 ' + code + ' 的库存单元格不是数字 (空或格式有问题), 无法确认库存')
        }
        return {
          sheetId: info.sheetId,
          sheetTitle: info.sheetTitle,
          recordId: hit.record.record_id,
          field,
          value,
        }
      }
    }
    throw soError('no-row', '文档里找不到编号 ' + code)
  }

  async function persistLocation(record, loc) {
    if (record.doc_sheet_id === loc.sheetId && record.doc_record_id === loc.recordId) return
    try {
      await ctx.inventory.updateListing(record._id, {
        doc_sheet_id: loc.sheetId,
        doc_record_id: loc.recordId,
      })
      record.doc_sheet_id = loc.sheetId
      record.doc_record_id = loc.recordId
    } catch (e) { /* 定位本身已成功, 落库失败不阻断 */ }
  }

  function cacheStock(code, condId, stock) {
    state.stockCache[code + '|' + condId] = { stock, at: new Date().toISOString() }
  }

  // ---- 库存售罄提示: 卖空了要让他知道, 去确认/补货 ----
  // 扣减到 0 或巡检读到 0 时记一条; 他点「知道了」后, 这一轮售罄
  // 不再重复提示; 库存回到 >0 时自动清掉 (下一轮卖空会重新提示)。
  function noteZeroStock(code, condId, source) {
    const key = code + '|' + condId
    if ((state.zeroAcked || []).includes(key)) return
    if ((state.zeroStock || []).some((z) => z.key === key)) return
    state.zeroStock = state.zeroStock || []
    state.zeroStock.push({ key, code, condId, at: new Date().toISOString(), source: source || 'sweep' })
  }
  function clearZeroStock(code, condId) {
    const key = code + '|' + condId
    state.zeroStock = (state.zeroStock || []).filter((z) => z.key !== key)
    state.zeroAcked = (state.zeroAcked || []).filter((k) => k !== key)
  }
  function ackZeroStock(code, condId) {
    const key = code + '|' + condId
    state.zeroStock = (state.zeroStock || []).filter((z) => z.key !== key)
    state.zeroAcked = state.zeroAcked || []
    if (!state.zeroAcked.includes(key)) state.zeroAcked.push(key)
    saveState()
    sendState()
  }

  // 保存平台状况映射: 按平台各一份, 只收该平台已知标签,
  // 值是状况名 ('' = 不自动填)。
  function setCondMap(map) {
    const clean = {}
    for (const p of COND_MAP_PLATFORMS) {
      clean[p] = {}
      const src = (map && map[p]) || {}
      for (const label of PLATFORM_COND_LABELS[p]) {
        const v = src[label]
        clean[p][label] = typeof v === 'string' ? v.slice(0, 50) : ''
      }
    }
    state.condMap = clean
    saveState()
    sendState()
  }

  async function locateRecord(record) {
    const client = makeClient()
    const conditions = await ctx.inventory.listConditions()
    let loc
    try {
      loc = await resolveLocation(record, client, conditions)
    } catch (err) {
      if (err && (err.soKind === 'no-row' || err.soKind === 'no-column')) structureCache = null
      throw err
    }
    await persistLocation(record, loc)
    cacheStock(record.product_no, record.condition_id, loc.value)
    saveState()
    return loc
  }

  async function readStockForRecord(record) {
    const loc = await locateRecord(record)
    return loc.value
  }

  // ---- 卖出扣减 (唯一扣减入口) ----
  async function adjustForSale(record, saleKey) {
    const code = record.product_no
    const condId = record.condition_id
    const hit = state.ledger.find((e) => e.saleKey === saleKey)
    if (hit) {
      // 重复卖出报告: 不重复扣减, 但库存以文档现读为准, 不用账本里的
      // 历史 after 值 —— So 可能已补货并重新上架, 旧的 0 会误下刚补的货。
      // 现读失败返回 null, 下架评估随之跳过 (找不到库存不能下架)。
      try {
        const conditions = await ctx.inventory.listConditions()
        const loc = await resolveLocation(record, makeClient(), conditions)
        await persistLocation(record, loc)
        cacheStock(code, condId, loc.value)
        saveState(); sendState()
        return { status: 'already', stock: loc.value }
      } catch (e) {
        return { status: 'already', stock: null }
      }
    }
    let client
    try {
      client = makeClient()
    } catch (e) {
      upsertPending({
        type: 'deduct-failed', saleKey, code, condId,
        recordDbId: record._id, platform: record.platform, itemId: saleKey,
        reason: e.message,
      })
      saveState(); sendState()
      return { status: 'pending', stock: null }
    }
    try {
      const conditions = await ctx.inventory.listConditions()
      const loc = await resolveLocation(record, client, conditions)
      await persistLocation(record, loc)
      if (loc.value > 0) {
        const after = loc.value - 1
        await client.callTool('smartsheet.update_records', {
          file_id: state.settings.fileId,
          sheet_id: loc.sheetId,
          records: [
            { record_id: loc.recordId, field_values: [fvEntry(loc.field.field_title, { number_value: after })] },
          ],
        })
        state.ledger.push({
          saleKey, code, condId,
          sheetId: loc.sheetId, recordId: loc.recordId,
          before: loc.value, after,
          at: new Date().toISOString(),
        })
        if (state.ledger.length > 500) state.ledger = state.ledger.slice(-500)
        removePendingBySaleKey(saleKey)
        cacheStock(code, condId, after)
        if (after === 0) noteZeroStock(code, condId, 'sale')
        saveState(); sendState()
        return { status: 'deducted', stock: after }
      }
      upsertPending({
        type: 'zero-stock', saleKey, code, condId,
        recordDbId: record._id, platform: record.platform, itemId: saleKey,
        reason: '卖出时文档库存已是 0, 没有扣减 (可能已超卖, 或文档库存还没补上)。',
      })
      cacheStock(code, condId, 0)
      saveState(); sendState()
      return { status: 'zero', stock: 0 }
    } catch (e) {
      upsertPending({
        type: 'deduct-failed', saleKey, code, condId,
        recordDbId: record._id, platform: record.platform, itemId: saleKey,
        reason: String((e && e.message) || e),
      })
      saveState(); sendState()
      return { status: 'pending', stock: null }
    }
  }

  // ---- 分组下架评估: 只用刚扣完的库存 (stockHint) 或现读的库存 ----
  // 现读失败 (文档格式问题/定位失败) 就跳过评估, 绝不用缓存库存授权
  // 下架 —— 缓存可能是文档坏掉之前的值 (2026-12-17 用户指示:
  // 找不到库存不能下架)。缓存只供 UI 显示。
  async function evaluateGroup(code, condId, stockHint) {
    let stock = stockHint != null ? stockHint : null
    if (stock == null) {
      const records = (await ctx.inventory.listListings(code)).filter((r) => r.condition_id === condId)
      if (records.length) {
        try {
          stock = await readStockForRecord(records[0])
        } catch (e) {
          stock = null
        }
      }
    }
    if (stock == null) return { skipped: true }
    if (ctx.soDelistWithStock) await ctx.soDelistWithStock(code, condId, stock)
    return { stock }
  }

  // ---- 巡检 ----
  async function sweepNow(trigger) {
    if (sweeping) return { ok: false, error: '巡检正在进行中' }
    sweeping = true
    sendState()
    const errors = []
    let groupCount = 0
    let deducted = 0
    try {
      const client = makeClient()
      const conditions = await ctx.inventory.listConditions()
      const infos = (await scanSheets(client, conditions)).filter((i) => i.isInventory)
      state.unrecognized = infos.flatMap((i) => i.unrecognized || [])
      const prefetched = new Map()
      for (const info of infos) {
        prefetched.set(info.sheetId, await fetchAllRecords(client, state.settings.fileId, info.sheetId))
      }
      const allRecords = await ctx.inventory.listListings()
      const groups = new Map()
      for (const r of allRecords) {
        if (!r.product_no || !r.condition_id) continue
        const key = r.product_no + '|' + r.condition_id
        if (!groups.has(key)) groups.set(key, { code: r.product_no, condId: r.condition_id, records: [] })
        groups.get(key).records.push(r)
      }
      groupCount = groups.size
      for (const g of groups.values()) {
        let stock = null
        try {
          const loc = await resolveLocation(g.records[0], client, conditions, prefetched)
          await persistLocation(g.records[0], loc)
          stock = loc.value
          cacheStock(g.code, g.condId, stock)
          state.pending = state.pending.filter(
            (p) => !(p.type === 'locate-failed' && p.code === g.code && p.condId === g.condId)
          )
        } catch (e) {
          upsertPending({ type: 'locate-failed', code: g.code, condId: g.condId, reason: String((e && e.message) || e) })
          continue
        }
        // 先补扣之前失败的扣减 (zero-stock 不自动补扣: 那笔卖出需要人看)
        const retries = state.pending.filter(
          (p) => p.type === 'deduct-failed' && p.code === g.code && p.condId === g.condId
        )
        for (const p of retries) {
          const rec = p.recordDbId ? await ctx.inventory.getListing(p.recordDbId).catch(() => null) : null
          if (!rec) continue
          const r = await adjustForSale(rec, p.saleKey)
          if (r.status === 'deducted') {
            deducted += 1
            stock = r.stock
          }
        }
        // 售罄提示: 巡检读到的最终库存为准 (含他在文档里手动改的)
        if (stock === 0) noteZeroStock(g.code, g.condId, 'sweep')
        else if (stock > 0) clearZeroStock(g.code, g.condId)
        if (ctx.soDelistWithStock) {
          try {
            await ctx.soDelistWithStock(g.code, g.condId, stock)
          } catch (e) {
            errors.push(g.code + ': 下架评估失败 ' + String((e && e.message) || e))
          }
        }
        // 补上架: 文档库存比在售数多, 且有卖完的记录等着补
        if (stock > 0 && ctx.createRelistTaskForRecord) {
          const fresh = (await ctx.inventory.listListings(g.code)).filter((r) => r.condition_id === g.condId)
          const liveCount = fresh.filter((r) => r.listing_id && r.listing_state === 'live').length
          let allowance = stock - liveCount
          if (allowance > 0) {
            const sold = fresh
              .filter((r) => r.listing_state === 'sold' && r.auto_restock)
              .filter((r) => r.quota == null || Number(r.sold_count || 0) < Number(r.quota))
              .sort((a, b) => String(a.state_at || a.createdAt || '').localeCompare(String(b.state_at || b.createdAt || '')))
            for (const rec of sold) {
              if (allowance <= 0) break
              try {
                ctx.createRelistTaskForRecord(rec, true, 'so-sweep')
                allowance -= 1
              } catch (e) { /* 已有补货任务等情况: 跳过 */ }
            }
          }
        }
      }
      state.lastSweep = { at: new Date().toISOString(), trigger: trigger || 'manual', groups: groupCount, deducted, errors }
      saveState()
      if (ctx.sendInventoryMeta) ctx.sendInventoryMeta()
      return { ok: true }
    } catch (e) {
      errors.push(String((e && e.message) || e))
      state.lastSweep = { at: new Date().toISOString(), trigger: trigger || 'manual', groups: groupCount, deducted, errors }
      saveState()
      return { ok: false, error: String((e && e.message) || e) }
    } finally {
      sweeping = false
      sendState()
    }
  }

  function start() {
    if (timer) clearInterval(timer)
    const mins = Math.max(5, Number(state.settings.sweepMinutes || 30))
    timer = setInterval(() => {
      if (state.settings.token && state.settings.fileId) {
        sweepNow('timer').catch(() => {})
      }
    }, mins * 60 * 1000)
    if (timer.unref) timer.unref()
    const first = setTimeout(() => {
      if (state.settings.token && state.settings.fileId) {
        sweepNow('startup').catch(() => {})
      }
    }, 45000)
    if (first.unref) first.unref()
  }

  function saveSettings(data) {
    const s = state.settings
    if (data && typeof data.token === 'string' && data.token !== '') s.token = data.token.trim()
    if (data && data.clearToken) s.token = ''
    if (data && typeof data.fileId === 'string') s.fileId = data.fileId.trim()
    if (data && typeof data.idField === 'string' && data.idField.trim()) s.idField = data.idField.trim()
    if (data && typeof data.nameField === 'string' && data.nameField.trim()) s.nameField = data.nameField.trim()
    if (data && data.sweepMinutes != null) {
      const n = Math.round(Number(data.sweepMinutes))
      if (Number.isFinite(n) && n >= 5) s.sweepMinutes = n
    }
    structureCache = null
    saveState()
    start()
    sendState()
  }

  return {
    adjustForSale,
    readStockForRecord,
    locateRecord,
    evaluateGroup,
    sweepNow,
    noteUnmatchedSale,
    addLocatePending,
    ackZeroStock,
    setCondMap,
    saveSettings,
    sendState,
    start,
    persist: saveState,
    getState: () => state,
    publicState,
  }
}

function registerSoIpc(ctx, soDoc) {
  ipcMain.on('so_get_state', () => {
    soDoc.sendState()
  })

  ipcMain.on('so_save_settings', (e, data) => {
    try {
      soDoc.saveSettings(data || {})
      e.sender.send('so_result', { ok: true, action: 'settings' })
    } catch (err) {
      e.sender.send('so_result', { ok: false, action: 'settings', error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('so_sweep_now', async (e) => {
    const r = await soDoc.sweepNow('manual')
    e.sender.send('so_result', { ok: r.ok, action: 'sweep', error: r.error || null })
  })

  // 绑定: 建出品记录 (编号+状况+链接), 然后立刻去文档定位那一行。
  // 定位失败也保留记录, 失败原因进待处理 —— 记录先行, 文档慢慢对齐。
  ipcMain.on('so_bind', async (e, data) => {
    const reply = (payload) => e.sender.send('so_bind_result', payload)
    try {
      const platform = data && data.platform === 'yahoo' ? 'yahoo' : 'mercari'
      const code = String((data && data.code) || '').trim()
      const condId = (data && data.condition_id) || null
      if (!code) return reply({ ok: false, error: '编号不能为空' })
      if (!condId) return reply({ ok: false, error: '请选择状况' })
      const listingId = parseListingId(platform, (data && (data.listingId || data.itemUrl)) || '')
      if (!listingId) return reply({ ok: false, error: '出品链接 / ID 无效' })
      const saved = await ctx.inventory.saveListing({
        product_no: code,
        condition_id: condId,
        platform,
        itemUrl: (data && data.itemUrl) || listingId,
        auto_restock: !!(data && data.auto_restock),
        auto_delist: !!(data && data.auto_delist),
        node_id: (data && data.node_id) || '',
        listing_state: 'live',
        price: data && data.price != null && Number(data.price) > 0 ? Math.round(Number(data.price)) : null,
      })
      if (!saved.ok) return reply({ ok: false, error: saved.error || '记录创建失败' })
      const record = saved.listing
      let located = false
      let locError = null
      let stock = null
      try {
        const loc = await soDoc.locateRecord(record)
        located = true
        stock = loc.value
      } catch (err) {
        locError = String((err && err.message) || err)
        soDoc.addLocatePending(record, locError)
      }
      if (ctx.sendInventoryMeta) ctx.sendInventoryMeta()
      soDoc.sendState()
      reply({ ok: true, recordId: record._id, located, stock, error: locError })
    } catch (err) {
      reply({ ok: false, error: String((err && err.message) || err) })
    }
  })

  // 未识别的数字列 → 人工确认后成为一个状况 (进状况字典 + 记住 field_id)。
  ipcMain.on('so_confirm_column', async (e, data) => {
    try {
      const title = String((data && data.title) || '').trim()
      const sheetId = String((data && data.sheetId) || '')
      const fieldId = String((data && data.fieldId) || '')
      if (!title || !sheetId || !fieldId) throw new Error('参数不完整')
      const result = await ctx.inventory.saveCondition({ name: title })
      if (!result.ok) throw new Error(result.error || '状况创建失败')
      const st = soDoc.getState()
      if (!st.fieldMap[sheetId]) st.fieldMap[sheetId] = {}
      st.fieldMap[sheetId][result.condition._id] = { fieldId, title }
      st.unrecognized = st.unrecognized.filter((u) => !(u.sheetId === sheetId && u.fieldId === fieldId))
      soDoc.persist()
      soDoc.sendState()
      if (ctx.sendInventoryMeta) ctx.sendInventoryMeta()
      e.sender.send('so_result', { ok: true, action: 'confirm-column' })
    } catch (err) {
      e.sender.send('so_result', { ok: false, action: 'confirm-column', error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('so_ignore_column', (e, data) => {
    try {
      const sheetId = String((data && data.sheetId) || '')
      const title = String((data && data.title) || '')
      const st = soDoc.getState()
      if (!st.ignoredTitles[sheetId]) st.ignoredTitles[sheetId] = []
      if (title && !st.ignoredTitles[sheetId].includes(title)) st.ignoredTitles[sheetId].push(title)
      st.unrecognized = st.unrecognized.filter((u) => !(u.sheetId === sheetId && u.title === title))
      soDoc.persist()
      soDoc.sendState()
      e.sender.send('so_result', { ok: true, action: 'ignore-column' })
    } catch (err) {
      e.sender.send('so_result', { ok: false, action: 'ignore-column', error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('so_pending_retry', async (e, data) => {
    try {
      const id = (data && data.id) || ''
      const st = soDoc.getState()
      const p = st.pending.find((x) => x.id === id)
      if (!p) throw new Error('待处理条目不存在')
      if (p.type !== 'deduct-failed') throw new Error('这一条不能自动重试 (需要人工核对)')
      const rec = p.recordDbId ? await ctx.inventory.getListing(p.recordDbId) : null
      if (!rec) throw new Error('对应的出品记录已不存在')
      const r = await soDoc.adjustForSale(rec, p.saleKey)
      e.sender.send('so_result', {
        ok: r.status === 'deducted' || r.status === 'already',
        action: 'pending-retry',
        error: r.status === 'deducted' || r.status === 'already' ? null : '重试后状态: ' + r.status,
      })
    } catch (err) {
      e.sender.send('so_result', { ok: false, action: 'pending-retry', error: String((err && err.message) || err) })
    }
  })

  // 一键改价: 一组在售记录批量改成同一价格, 每条记录一个 price 任务
  // (任务在各自节点浏览器里执行; Yahoo 有入札时改不了, 失败原因会
  // 写回记录的 error 显示在列表里)。
  ipcMain.on('so_price_change', async (e, data) => {
    const reply = (p) => e.sender.send('so_price_result', p)
    try {
      if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
      const price = Math.round(Number(data && data.price))
      if (!Number.isFinite(price) || price <= 0) return reply({ ok: false, error: '价格无效' })
      const ids = Array.isArray(data && data.recordIds) ? data.recordIds : []
      let created = 0
      let skipped = 0
      for (const id of ids) {
        const rec = await ctx.inventory.getListing(id).catch(() => null)
        if (!rec || rec.listing_state !== 'live' || !rec.listing_url) { skipped += 1; continue }
        const exists = Array.from(ctx.managerServer.tasks.values()).some(
          (t) => t.type === 'price' && t.listing_id === rec._id && (t.status === 'pending' || t.status === 'running')
        )
        if (exists) { skipped += 1; continue }
        ctx.managerServer.addTask({
          platform: rec.platform,
          type: 'price',
          trigger: 'price',
          node_id: rec.node_id || '',
          listing_id: rec._id,
          itemUrl: rec.listing_url,
          newPrice: price,
          product_no: rec.product_no,
          condition_id: rec.condition_id,
        })
        created += 1
      }
      ctx.sendTaskList()
      reply({ ok: true, created, skipped })
    } catch (err) {
      reply({ ok: false, error: String((err && err.message) || err) })
    }
  })

  // 多账号上架: 选一个商品组 (编号+状况), 按平台勾选节点, 每个节点
  // 建一条记录 + 一个 relist 任务 (复制该平台已有在售出品的内容)。
  // 任务不走 createRelistTaskForRecord 的同编号去重 —— 多账号同商品
  // 同平台并行正是这个功能的本意; 只防同一记录重复建任务。
  // 任务建好后, 若目标节点当前离线 (超过 150 秒没心跳), 在结果里
  // 附一句警告, 免得任务无声地一直等 (2026-12-02 用户要求)。
  async function offlineNodeNote(nodeIds) {
    try {
      const all = await ctx.inventory.listNodes()
      const byId = new Map(all.map((n) => [n._id, n]))
      const off = []
      for (const id of new Set(nodeIds || [])) {
        const n = byId.get(id)
        const seen = n && n.lastSeenAt ? new Date(n.lastSeenAt).getTime() : 0
        if (!seen || Date.now() - seen > 150 * 1000) {
          off.push((n && n.name) || String(id).slice(0, 6))
        }
      }
      if (!off.length) return ''
      return '注意: 节点「' + off.join('」「') + '」当前离线, 任务会等它上线后才执行 (请确认那个 Chrome 开着、扩展在运行)。'
    } catch (e) {
      return ''
    }
  }

  ipcMain.on('so_multi_list', async (e, data) => {
    const reply = (p) => e.sender.send('so_multi_list_result', p)
    try {
      if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
      const code = String((data && data.code) || '').trim()
      const condId = (data && data.condition_id) || null
      const targets = Array.isArray(data && data.targets) ? data.targets : []
      if (!code || !condId) return reply({ ok: false, error: '参数不完整' })
      if (!targets.length) return reply({ ok: false, error: '没有选择账号' })
      const groupRecords = await ctx.inventory.listListings(code)
      let created = 0
      const skipped = []
      const usedNodes = []
      for (const t of targets) {
        const platform = t && t.platform === 'yahoo' ? 'yahoo' : 'mercari'
        const nodeId = String((t && t.node_id) || '')
        if (!nodeId) { skipped.push('有未选节点的条目'); continue }
        const samePlat = groupRecords.filter((r) => r.condition_id === condId && r.platform === platform)
        const source = samePlat.find((r) => r.listing_id && r.listing_state === 'live') || samePlat.find((r) => r.listing_url)
        if (!source || !source.listing_url) { skipped.push(platform + ': 没有可复制的模板出品'); continue }
        const mine = samePlat.filter((r) => (r.node_id || '') === nodeId)
        if (mine.some((r) => r.listing_state === 'live' && r.listing_id)) { skipped.push(platform + ': 该账号已有在售'); continue }
        let record = mine.find((r) => r.listing_state !== 'live' && r.listing_url)
        if (!record) {
          const saved = await ctx.inventory.createUnlistedRecord({
            product_no: code,
            condition_id: condId,
            platform,
            node_id: nodeId,
            auto_restock: !!source.auto_restock,
            auto_delist: !!source.auto_delist,
            price: source.price != null && Number(source.price) > 0 ? Math.round(Number(source.price)) : null,
          })
          if (!saved.ok) { skipped.push(platform + ': ' + (saved.error || '记录创建失败')); continue }
          record = saved.listing
          groupRecords.push(record)
          try {
            await soDoc.locateRecord(record)
          } catch (err) {
            soDoc.addLocatePending(record, String((err && err.message) || err))
          }
        }
        const hasTask = Array.from(ctx.managerServer.tasks.values()).some(
          (x) => x.type === 'relist' && x.listing_id === record._id && (x.status === 'pending' || x.status === 'running')
        )
        if (hasTask) { skipped.push(platform + ': 该账号已有待执行的上架任务'); continue }
        ctx.managerServer.addTask({
          product_no: code,
          platform,
          type: 'relist',
          itemUrl: record.listing_url || source.listing_url,
          autoSubmit: true,
          // 他アカウントへの出品はコピー経路 (Yahoo のシステム再出品は
          // 元アカウントの終了オークション操作なので流用できない)。
          copyMode: true,
          trigger: 'so-multi-list',
          condition_id: condId,
          listing_id: record._id,
          node_id: nodeId,
        })
        created += 1
        usedNodes.push(nodeId)
      }
      ctx.sendTaskList()
      if (ctx.sendInventoryMeta) ctx.sendInventoryMeta()
      soDoc.sendState()
      reply({ ok: true, created, skipped, warning: await offlineNodeNote(usedNodes) })
    } catch (err) {
      reply({ ok: false, error: String((err && err.message) || err) })
    }
  })

  // 复制出品 (单条记录): 以指定记录为模板, 复制到勾选的节点 (含模板
  // 自己的账号), 每个目标生成一条新记录 + copyMode relist 任务。
  // 与 so_multi_list 的区别: 模板是确定的这一条 (在售/已售都可),
  // 目标账号已有在售也不跳过, 永远新建记录不复用。
  ipcMain.on('so_copy_listing', async (e, data) => {
    const reply = (p) => e.sender.send('so_copy_listing_result', p)
    try {
      if (!ctx.managerServer) throw new Error('連携サーバが起動していません')
      const code = String((data && data.code) || '').trim()
      const recordId = String((data && data.record_id) || '')
      const nodeIds = Array.isArray(data && data.node_ids) ? data.node_ids.map(String).filter(Boolean) : []
      if (!code || !recordId) return reply({ ok: false, error: '参数不完整' })
      if (!nodeIds.length) return reply({ ok: false, error: '没有选择账号' })
      const groupRecords = await ctx.inventory.listListings(code)
      const source = groupRecords.find((r) => r._id === recordId)
      if (!source) return reply({ ok: false, error: '模板记录不存在' })
      if (!source.listing_url) return reply({ ok: false, error: '模板记录没有出品链接, 无法复制' })
      const platform = source.platform === 'yahoo' ? 'yahoo' : 'mercari'
      let created = 0
      const skipped = []
      for (const nodeId of nodeIds) {
        const saved = await ctx.inventory.createUnlistedRecord({
          product_no: code,
          condition_id: source.condition_id,
          platform,
          node_id: nodeId,
          auto_restock: !!source.auto_restock,
          auto_delist: !!source.auto_delist,
          price: source.price != null && Number(source.price) > 0 ? Math.round(Number(source.price)) : null,
        })
        if (!saved.ok) { skipped.push(nodeId + ': ' + (saved.error || '记录创建失败')); continue }
        const record = saved.listing
        try {
          await soDoc.locateRecord(record)
        } catch (err) {
          soDoc.addLocatePending(record, String((err && err.message) || err))
        }
        ctx.managerServer.addTask({
          product_no: code,
          platform,
          type: 'relist',
          itemUrl: source.listing_url,
          autoSubmit: true,
          copyMode: true,
          trigger: 'so-copy-listing',
          condition_id: source.condition_id,
          listing_id: record._id,
          node_id: nodeId,
        })
        created += 1
      }
      ctx.sendTaskList()
      if (ctx.sendInventoryMeta) ctx.sendInventoryMeta()
      soDoc.sendState()
      reply({ ok: true, created, skipped, warning: await offlineNodeNote(nodeIds) })
    } catch (err) {
      reply({ ok: false, error: String((err && err.message) || err) })
    }
  })

  ipcMain.on('so_condmap_set', (e, data) => {
    soDoc.setCondMap((data && data.map) || {})
    e.sender.send('so_result', { ok: true, action: 'condmap-set' })
  })

  ipcMain.on('so_zero_ack', (e, data) => {
    const code = String((data && data.code) || '')
    const condId = (data && data.condId) || ''
    if (code) soDoc.ackZeroStock(code, condId)
    e.sender.send('so_result', { ok: true, action: 'zero-ack' })
  })

  ipcMain.on('so_pending_dismiss', (e, data) => {
    const id = (data && data.id) || ''
    const st = soDoc.getState()
    st.pending = st.pending.filter((x) => x.id !== id)
    soDoc.persist()
    soDoc.sendState()
    e.sender.send('so_result', { ok: true, action: 'pending-dismiss' })
  })
}

module.exports = { createSoDoc, registerSoIpc, analyzeSheet, findRowByCode, cellNumber, fieldText, PLATFORM_COND_LABELS, DEFAULT_COND_MAP, effectiveCondMap }
