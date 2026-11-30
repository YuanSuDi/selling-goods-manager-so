// 販売履歴（/mypage/listings/sold）専用の抽出ツール。
// manifest の matches でこのページにしか読み込まれない。
// 購入完了日を期間（開始日〜終了日）で指定し、全ページを走査して
// 一致する行を CSV / Excel(xlsx) でダウンロードする。読み取りのみで
// ページの状態は一切変更しない（「次へ」のページ送りだけ行う）。
(() => {
  'use strict'
  if (!/\/mypage\/listings\/sold/.test(location.pathname)) return
  if (window.__fcSoldExport) return
  window.__fcSoldExport = true

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()

  // ---------- 表の読み取り ----------
  // 列の並びが変わっても壊れないよう、見出しテキストで列番号を引く。
  function findTable() {
    const ths = Array.from(document.querySelectorAll('th'))
    const dateTh = ths.find((th) => norm(th.textContent).indexOf('購入完了日') >= 0)
    if (!dateTh) return null
    const table = dateTh.closest('table')
    const headRow = dateTh.closest('tr')
    if (!table || !headRow) return null
    const headers = Array.from(headRow.children).map((c) => norm(c.textContent))
    return { table, headers }
  }

  function colIndex(headers, name, fallback) {
    const i = headers.findIndex((h) => h.indexOf(name) >= 0)
    return i >= 0 ? i : fallback
  }

  function parseMoney(text) {
    const t = norm(text).replace(/[¥￥,\s]/g, '')
    if (/^-?\d+$/.test(t)) return Number(t)
    return ''
  }

  function parseDate(text) {
    const m = norm(text).match(/(\d{4})\/(\d{1,2})\/(\d{1,2})/)
    if (!m) return ''
    const mm = ('0' + m[2]).slice(-2)
    const dd = ('0' + m[3]).slice(-2)
    return m[1] + '-' + mm + '-' + dd
  }

  function readRows() {
    const found = findTable()
    if (!found) return null
    const headers = found.headers
    const idx = {
      title: colIndex(headers, '商品タイトル', 0),
      price: colIndex(headers, '商品価格', 1),
      fee: colIndex(headers, '販売手数料', 2),
      ship: colIndex(headers, '送料', 3),
      other: colIndex(headers, '他費用', 4),
      tax: colIndex(headers, '税率', 5),
      profit: colIndex(headers, '販売利益', 6),
      donate: colIndex(headers, '寄付', 7),
      date: colIndex(headers, '購入完了日', headers.length - 1),
    }
    let trs = Array.from(found.table.querySelectorAll('tbody tr'))
    if (!trs.length) {
      trs = Array.from(found.table.querySelectorAll('tr')).slice(1)
    }
    const rows = []
    for (const tr of trs) {
      const cells = Array.from(tr.children)
      if (cells.length < headers.length) continue
      const link =
        cells[idx.title].querySelector('a[href*="/transaction/"]') ||
        tr.querySelector('a[href*="/transaction/"]')
      const date = parseDate(cells[idx.date].textContent)
      if (!date) continue
      rows.push({
        date,
        title: link ? norm(link.textContent) : norm(cells[idx.title].textContent),
        price: parseMoney(cells[idx.price].textContent),
        fee: parseMoney(cells[idx.fee].textContent),
        ship: parseMoney(cells[idx.ship].textContent),
        other: parseMoney(cells[idx.other].textContent),
        tax: norm(cells[idx.tax].textContent),
        profit: parseMoney(cells[idx.profit].textContent),
        donate: parseMoney(cells[idx.donate].textContent),
        url: link ? link.href : '',
      })
    }
    return rows
  }

  function findNextButton() {
    const els = Array.from(document.querySelectorAll('button, a'))
    return (
      els.find(
        (el) =>
          norm(el.textContent) === '次へ' &&
          !el.disabled &&
          el.getAttribute('aria-disabled') !== 'true' &&
          el.offsetParent !== null
      ) || null
    )
  }

  // ---------- 导出 ----------
  const COLUMNS = [
    ['購入完了日', (r) => r.date.replace(/-/g, '/')],
    ['商品タイトル', (r) => r.title],
    ['商品価格', (r) => r.price],
    ['販売手数料（税込）', (r) => r.fee],
    ['送料（税込）', (r) => r.ship],
    ['他費用（税込）', (r) => r.other],
    ['税率', (r) => r.tax],
    ['販売利益', (r) => r.profit],
    ['寄付', (r) => r.donate],
    ['取引URL', (r) => r.url],
  ]

  function downloadBlob(name, blob) {
    const a = document.createElement('a')
    a.href = URL.createObjectURL(blob)
    a.download = name
    document.body.appendChild(a)
    a.click()
    setTimeout(() => {
      URL.revokeObjectURL(a.href)
      a.remove()
    }, 4000)
  }

  function toCsv(rows) {
    const esc = (v) => {
      const s = String(v == null ? '' : v)
      return /[",\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s
    }
    const lines = [COLUMNS.map((c) => esc(c[0])).join(',')]
    for (const r of rows) lines.push(COLUMNS.map((c) => esc(c[1](r))).join(','))
    return '﻿' + lines.join('\r\n')
  }

  // 依存ライブラリなしで xlsx（ZIP 無圧縮）を組み立てる。
  const CRC_TABLE = (() => {
    const table = new Int32Array(256)
    for (let n = 0; n < 256; n++) {
      let c = n
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
      table[n] = c
    }
    return table
  })()

  function crc32(bytes) {
    let c = 0xffffffff
    for (let i = 0; i < bytes.length; i++) {
      c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8)
    }
    return (c ^ 0xffffffff) >>> 0
  }

  function zipStored(files) {
    const enc = new TextEncoder()
    const chunks = []
    const central = []
    let offset = 0
    const u16 = (v) => [v & 0xff, (v >>> 8) & 0xff]
    const u32 = (v) => [v & 0xff, (v >>> 8) & 0xff, (v >>> 16) & 0xff, (v >>> 24) & 0xff]
    for (const f of files) {
      const nameBytes = enc.encode(f.name)
      const data = typeof f.data === 'string' ? enc.encode(f.data) : f.data
      const crc = crc32(data)
      const local = new Uint8Array([
        ...u32(0x04034b50), ...u16(20), ...u16(0x0800), ...u16(0),
        ...u16(0), ...u16(0x21), ...u32(crc), ...u32(data.length), ...u32(data.length),
        ...u16(nameBytes.length), ...u16(0),
      ])
      chunks.push(local, nameBytes, data)
      central.push({ nameBytes, crc, size: data.length, offset })
      offset += local.length + nameBytes.length + data.length
    }
    let cdSize = 0
    for (const c of central) {
      const rec = new Uint8Array([
        ...u32(0x02014b50), ...u16(20), ...u16(20), ...u16(0x0800), ...u16(0),
        ...u16(0), ...u16(0x21), ...u32(c.crc), ...u32(c.size), ...u32(c.size),
        ...u16(c.nameBytes.length), ...u16(0), ...u16(0), ...u16(0), ...u16(0),
        ...u32(0), ...u32(c.offset),
      ])
      chunks.push(rec, c.nameBytes)
      cdSize += rec.length + c.nameBytes.length
    }
    const end = new Uint8Array([
      ...u32(0x06054b50), ...u16(0), ...u16(0), ...u16(central.length),
      ...u16(central.length), ...u32(cdSize), ...u32(offset), ...u16(0),
    ])
    chunks.push(end)
    return new Blob(chunks, {
      type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    })
  }

  function toXlsx(rows) {
    const esc = (s) =>
      String(s == null ? '' : s)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
    const colName = (i) => String.fromCharCode(65 + i)
    const cell = (rowNo, colIdx, v) => {
      const ref = colName(colIdx) + rowNo
      if (v === '' || v == null) return '<c r="' + ref + '"/>'
      if (typeof v === 'number') return '<c r="' + ref + '"><v>' + v + '</v></c>'
      return '<c r="' + ref + '" t="inlineStr"><is><t xml:space="preserve">' + esc(v) + '</t></is></c>'
    }
    const sheetRows = []
    sheetRows.push(
      '<row r="1">' + COLUMNS.map((c, i) => cell(1, i, c[0])).join('') + '</row>'
    )
    rows.forEach((r, ri) => {
      const rowNo = ri + 2
      sheetRows.push(
        '<row r="' + rowNo + '">' +
          COLUMNS.map((c, i) => cell(rowNo, i, c[1](r))).join('') +
          '</row>'
      )
    })
    const widths = [12, 60, 11, 14, 11, 11, 8, 11, 9, 38]
    const cols =
      '<cols>' +
      widths.map((w, i) => '<col min="' + (i + 1) + '" max="' + (i + 1) + '" width="' + w + '" customWidth="1"/>').join('') +
      '</cols>'
    const sheet =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      cols + '<sheetData>' + sheetRows.join('') + '</sheetData></worksheet>'
    const workbook =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
      'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
      '<sheets><sheet name="販売履歴" sheetId="1" r:id="rId1"/></sheets></workbook>'
    const contentTypes =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
      '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
      '<Default Extension="xml" ContentType="application/xml"/>' +
      '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
      '<Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>' +
      '</Types>'
    const rels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
      '</Relationships>'
    const wbRels =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
      '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>' +
      '</Relationships>'
    return zipStored([
      { name: '[Content_Types].xml', data: contentTypes },
      { name: '_rels/.rels', data: rels },
      { name: 'xl/workbook.xml', data: workbook },
      { name: 'xl/_rels/workbook.xml.rels', data: wbRels },
      { name: 'xl/worksheets/sheet1.xml', data: sheet },
    ])
  }

  // ---------- パネル ----------
  const panel = document.createElement('div')
  panel.id = 'fc-sold-panel'
  panel.style.cssText =
    'position:fixed;right:16px;bottom:16px;z-index:2147483000;width:300px;' +
    'background:#fff;border:1px solid #d9d9d9;border-radius:10px;' +
    'box-shadow:0 6px 24px rgba(0,0,0,.18);padding:12px 14px;' +
    'font:13px/1.5 -apple-system,"Hiragino Sans","Yu Gothic UI",Meiryo,sans-serif;color:#1f2329'
  panel.innerHTML =
    '<div style="font-weight:700;margin-bottom:8px">販売履歴抽出（購入完了日）</div>' +
    '<div style="display:flex;align-items:center;gap:6px;margin-bottom:6px">' +
    '<input id="fc-sold-from" type="date" style="flex:1;padding:4px 6px;border:1px solid #ccc;border-radius:6px">' +
    '<span>〜</span>' +
    '<input id="fc-sold-to" type="date" style="flex:1;padding:4px 6px;border:1px solid #ccc;border-radius:6px">' +
    '</div>' +
    '<div style="color:#888;font-size:11px;margin-bottom:8px">同じ日を両方に入れると単日抽出。跨年は先に「表示期間」を全期間に。</div>' +
    '<div style="display:flex;gap:6px">' +
    '<button id="fc-sold-run" style="flex:1;padding:6px 0;background:#e60023;color:#fff;border:0;border-radius:6px;cursor:pointer">抽出を開始</button>' +
    '<button id="fc-sold-stop" style="display:none;padding:6px 10px;background:#fff;color:#c00;border:1px solid #c00;border-radius:6px;cursor:pointer">中止</button>' +
    '</div>' +
    '<div id="fc-sold-status" style="margin-top:8px;color:#555;min-height:18px"></div>' +
    '<div id="fc-sold-result" style="display:none;margin-top:6px">' +
    '<div id="fc-sold-summary" style="margin-bottom:6px"></div>' +
    '<div style="display:flex;gap:6px">' +
    '<button id="fc-sold-csv" style="flex:1;padding:6px 0;background:#2e6be6;color:#fff;border:0;border-radius:6px;cursor:pointer">CSV ダウンロード</button>' +
    '<button id="fc-sold-xlsx" style="flex:1;padding:6px 0;background:#1d7a3a;color:#fff;border:0;border-radius:6px;cursor:pointer">Excel ダウンロード</button>' +
    '</div></div>'
  document.body.appendChild(panel)

  const fromInput = panel.querySelector('#fc-sold-from')
  const toInput = panel.querySelector('#fc-sold-to')
  const runBtn = panel.querySelector('#fc-sold-run')
  const stopBtn = panel.querySelector('#fc-sold-stop')
  const statusEl = panel.querySelector('#fc-sold-status')
  const resultEl = panel.querySelector('#fc-sold-result')
  const summaryEl = panel.querySelector('#fc-sold-summary')

  let running = false
  let abort = false
  let lastRows = []
  let lastFrom = ''
  let lastTo = ''

  const setStatus = (t) => {
    statusEl.textContent = t
  }

  async function waitForRows(timeoutMs) {
    const start = Date.now()
    while (Date.now() - start < timeoutMs) {
      const rows = readRows()
      if (rows && rows.length) return rows
      await sleep(300)
    }
    return readRows()
  }

  async function extract() {
    const from = fromInput.value || ''
    const to = toInput.value || ''
    if (!from && !to) {
      setStatus('日付を指定してください（開始日・終了日のどちらか一方でも可）。')
      return
    }
    if (from && to && from > to) {
      setStatus('期間が逆になっています（開始日 ≤ 終了日）。')
      return
    }
    running = true
    abort = false
    runBtn.disabled = true
    runBtn.style.opacity = '0.5'
    stopBtn.style.display = ''
    resultEl.style.display = 'none'
    lastRows = []
    lastFrom = from
    lastTo = to
    const seen = new Set()
    let page = 0
    let scannedMin = ''
    let scannedMax = ''
    try {
      while (page < 300) {
        if (abort) break
        const rows = page === 0 ? await waitForRows(10000) : await waitForRows(10000)
        if (!rows) {
          setStatus('販売履歴の表が見つかりませんでした。ページを再読み込みして試してください。')
          return
        }
        if (!rows.length) break
        page++
        for (const r of rows) {
          if (!scannedMax || r.date > scannedMax) scannedMax = r.date
          if (!scannedMin || r.date < scannedMin) scannedMin = r.date
          const inRange = (!from || r.date >= from) && (!to || r.date <= to)
          const key = r.url || r.date + '|' + r.title
          if (inRange && !seen.has(key)) {
            seen.add(key)
            lastRows.push(r)
          }
        }
        setStatus(
          page + ' ページ目まで走査… 該当 ' + lastRows.length + ' 件' +
            (scannedMin ? '（走査範囲 ' + scannedMax + ' 〜 ' + scannedMin + '）' : '')
        )
        // 日付降順なので、このページの最古日が開始日より古ければ以降は全部範囲外。
        if (from && scannedMin && scannedMin < from) break
        if (abort) break
        const next = findNextButton()
        if (!next) break
        const firstKey = rows[0].url || rows[0].date + '|' + rows[0].title
        next.click()
        let changed = false
        for (let i = 0; i < 40; i++) {
          await sleep(300)
          if (abort) break
          const r2 = readRows()
          if (r2 && r2.length) {
            const k2 = r2[0].url || r2[0].date + '|' + r2[0].title
            if (k2 !== firstKey) {
              changed = true
              break
            }
          }
        }
        if (!changed) break
      }
      lastRows.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0))
      const profit = lastRows.reduce((s, r) => s + (typeof r.profit === 'number' ? r.profit : 0), 0)
      summaryEl.textContent =
        '該当 ' + lastRows.length + ' 件' +
        (lastRows.length ? ' / 販売利益合計 ¥' + profit.toLocaleString('ja-JP') : '')
      resultEl.style.display = lastRows.length ? '' : 'none'
      setStatus(
        (abort ? '中止しました。' : '抽出完了。') +
          '走査 ' + page + ' ページ' +
          (scannedMin ? '（' + scannedMax + ' 〜 ' + scannedMin + '）' : '') +
          (lastRows.length ? '' : ' 該当なし。表示期間（年）を確認してください。')
      )
    } finally {
      running = false
      runBtn.disabled = false
      runBtn.style.opacity = ''
      stopBtn.style.display = 'none'
    }
  }

  runBtn.addEventListener('click', () => {
    if (!running) extract()
  })
  stopBtn.addEventListener('click', () => {
    abort = true
  })
  panel.querySelector('#fc-sold-csv').addEventListener('click', () => {
    if (!lastRows.length) return
    const name =
      'mercari-sold-' + (lastFrom || 'oldest') + '_' + (lastTo || 'latest') + '.csv'
    downloadBlob(name, new Blob([toCsv(lastRows)], { type: 'text/csv;charset=utf-8' }))
  })
  panel.querySelector('#fc-sold-xlsx').addEventListener('click', () => {
    if (!lastRows.length) return
    const name =
      'mercari-sold-' + (lastFrom || 'oldest') + '_' + (lastTo || 'latest') + '.xlsx'
    downloadBlob(name, toXlsx(lastRows))
  })
})()
