<script setup>
  // 出品记录: 按 编号+状况 分组。库存只显示文档值 (巡检/扣减时缓存),
  // 本地不存库存, 这里也没有任何改库存的入口。
  import { computed, reactive, ref, watch } from 'vue';
  import {
    listings, conditions, conditionName, nodes, nodeLabel, platformName, urlClick,
    docStockOf, saveListingFlags, setListingState, deleteListingById,
    relistListing, delistListingNow, relistListingNow, soState, fmtLocal,
    soUpdateRecord, showError, soPriceChange, soMultiList, soCopyListing,
    deleteListingsByIds, soAckZero,
  } from '../store';

  // 首页售罄提示: 库存变 0 要立即处理 (乐天等未连接平台手动下架),
  // 直接摆在记录页最上面, 不用去待处理页翻。数据与待处理页同一份。
  const zeroStock = computed(() => (soState.value && soState.value.zeroStock) || []);

  const keyword = ref('');

  // ---- 筛选: 编号前缀 (种类, 可编辑) / 出品状态 / 自动补货 / 自动下架 ----
  const PREFIX_KEY = 'selling-goods-manager-so:no-prefixes';
  const DEFAULT_PREFIXES = ['A', 'B', 'O', 'M', 'OT', 'C', 'D', 'E', 'F', 'G'];
  const extractPrefix = (code) => {
    const m = String(code || '').toUpperCase().match(/^[A-Z]+/);
    return m ? m[0] : '';
  };
  const loadPrefixes = () => {
    try {
      const saved = JSON.parse(window.localStorage.getItem(PREFIX_KEY) || 'null');
      if (Array.isArray(saved)) {
        return [...new Set(saved.map((p) => String(p).trim().toUpperCase()).filter((p) => /^[A-Z]+$/.test(p)))].sort();
      }
    } catch (e) { /* ignore */ }
    const found = new Set(DEFAULT_PREFIXES);
    for (const r of listings.value) {
      const p = extractPrefix(r.product_no);
      if (p) found.add(p);
    }
    return [...found].sort();
  };
  const prefixes = ref(loadPrefixes());
  watch(prefixes, () => {
    try { window.localStorage.setItem(PREFIX_KEY, JSON.stringify(prefixes.value)); } catch (e) { /* ignore */ }
  }, { deep: true });
  const selectedPrefix = ref(undefined);
  const prefixModal = ref(false);
  const newPrefix = ref('');
  const prefixError = ref('');
  const addPrefix = () => {
    const p = newPrefix.value.trim().toUpperCase();
    if (!/^[A-Z]+$/.test(p)) { prefixError.value = '前缀只能是英文字母 (如 TB)'; return; }
    if (prefixes.value.includes(p)) { prefixError.value = '这个前缀已经有了'; return; }
    prefixes.value = [...prefixes.value, p].sort();
    newPrefix.value = '';
    prefixError.value = '';
  };
  const removePrefix = (p) => {
    prefixes.value = prefixes.value.filter((x) => x !== p);
    if (selectedPrefix.value === p) selectedPrefix.value = undefined;
  };

  const stateFilter = ref(undefined);
  const restockFilter = ref('all');
  const delistFilter = ref('all');
  // 按账号筛选: 账号 = 浏览器节点 × 平台 (一个配置文件里同时登录着
  // 一个煤炉号和一个雅虎号, 只按节点分不开)。先选节点, 再选平台。
  // nodeFilter: undefined=全部, '__none__'=未分配, 其余=node _id;
  // platformFilter: undefined=全部平台, 其余=platform 值。
  // (2026-12-05 So 要望 + 用户指正: 账号的判断是节点+平台两段)
  const nodeFilter = ref(undefined);
  const platformFilter = ref(undefined);
  const hasUnassigned = computed(() => listings.value.some((r) => !r.node_id));
  // So 版只做煤炉+雅虎 (出品逻辑就只写了这两个); 乐天/PayPay 不出现。
  const presentPlatforms = computed(() =>
    ['mercari', 'yahoo'].filter((p) => listings.value.some((r) => r.platform === p)));
  const hasFilters = computed(() => !!(
    selectedPrefix.value || stateFilter.value || nodeFilter.value || platformFilter.value ||
    restockFilter.value !== 'all' || delistFilter.value !== 'all'
  ));
  const clearFilters = () => {
    selectedPrefix.value = undefined;
    stateFilter.value = undefined;
    nodeFilter.value = undefined;
    platformFilter.value = undefined;
    restockFilter.value = 'all';
    delistFilter.value = 'all';
    keyword.value = '';
  };

  const groups = computed(() => {
    const map = new Map();
    for (const r of listings.value) {
      const key = r.product_no + '|' + r.condition_id;
      if (!map.has(key)) {
        map.set(key, { key, code: r.product_no, condId: r.condition_id, records: [] });
      }
      map.get(key).records.push(r);
    }
    let list = [...map.values()];
    const kw = keyword.value.trim().toLowerCase();
    if (kw) list = list.filter((g) => g.code.toLowerCase().includes(kw));
    for (const g of list) {
      g.records.sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    }
    list.sort((a, b) => a.code.localeCompare(b.code));
    return list;
  });

  const displayGroups = computed(() => groups.value
    .filter((g) => !selectedPrefix.value || g.code.toUpperCase().startsWith(selectedPrefix.value))
    .map((g) => ({
      ...g,
      records: g.records.filter((r) =>
        (!stateFilter.value || r.listing_state === stateFilter.value) &&
        (!nodeFilter.value || (nodeFilter.value === '__none__' ? !r.node_id : (r.node_id || '') === nodeFilter.value)) &&
        (!platformFilter.value || r.platform === platformFilter.value) &&
        (restockFilter.value === 'all' || !!r.auto_restock === (restockFilter.value === 'on')) &&
        (delistFilter.value === 'all' || !!r.auto_delist === (delistFilter.value === 'on'))),
    }))
    .filter((g) => g.records.length));

  // 分组翻页: 一页 10 组 (编号×状况)。筛选/搜索变化时回到第 1 页;
  // 组数减少导致页码越界时钳到最后一页。
  const GROUP_PAGE_SIZE = 10;
  const groupPage = ref(1);
  watch([keyword, selectedPrefix, stateFilter, restockFilter, delistFilter, nodeFilter, platformFilter], () => {
    groupPage.value = 1;
  });

  // ---- 多选 + 批量删除记录 (2026-12-03 So 要望: 一件ずつは疲れる) ----
  // 筛选/翻页时清空选择, 免得把看不见的记录也算进去。删除只删记录
  // 本身, 不动平台出品和文档 (和单条「删除记录」完全同义)。
  const selectedRowKeys = ref([]);
  const rowSelection = computed(() => ({
    selectedRowKeys: selectedRowKeys.value,
    // 每组一张表共用一份选择; preserve 保证跨组/跨页勾选不互相覆盖,
    // 全选全部选中的离页记录也不会被某张表的 onChange 冲掉。
    preserveSelectedRowKeys: true,
    onChange: (keys) => { selectedRowKeys.value = keys; },
  }));
  // 筛选变化时清空选择 (免得删掉看不见的); 翻页不清, 全选全部跨页有效。
  watch([keyword, selectedPrefix, stateFilter, restockFilter, delistFilter, nodeFilter, platformFilter], () => {
    selectedRowKeys.value = [];
  });
  // 全选全部: 当前筛选下的全部记录 (跨页), 不只是当前页 (2027-01-02 So 要望)。
  const filteredRecordIds = computed(() =>
    displayGroups.value.flatMap((g) => g.records.map((r) => r._id)));
  const selectAllFiltered = () => {
    selectedRowKeys.value = filteredRecordIds.value.slice();
  };
  const confirmBulkDelete = () => {
    if (!selectedRowKeys.value.length) return;
    deleteListingsByIds(selectedRowKeys.value.slice());
    selectedRowKeys.value = [];
  };
  const pagedGroups = computed(() => {
    const maxPage = Math.max(1, Math.ceil(displayGroups.value.length / GROUP_PAGE_SIZE));
    const p = Math.min(groupPage.value, maxPage);
    return displayGroups.value.slice((p - 1) * GROUP_PAGE_SIZE, p * GROUP_PAGE_SIZE);
  });

  // ---- 编辑记录: 绑定后也能改 (卖出实际情况有出入时订正) ----
  const editOpen = ref(false);
  const editForm = reactive({
    id: '', product_no: '', condition_id: undefined, platform: 'mercari',
    listing_ref: '', node_id: '', listing_state: 'live',
    sold_count: 0, price: undefined, auto_restock: false, auto_delist: false,
  });
  const openEdit = (r) => {
    Object.assign(editForm, {
      id: r._id,
      product_no: r.product_no || '',
      condition_id: r.condition_id,
      platform: r.platform || 'mercari',
      listing_ref: r.listing_url || r.listing_id || '',
      node_id: r.node_id || '',
      listing_state: r.listing_state || 'live',
      sold_count: r.sold_count || 0,
      price: r.price != null ? r.price : undefined,
      auto_restock: !!r.auto_restock,
      auto_delist: !!r.auto_delist,
    });
    editOpen.value = true;
  };
  const saveEdit = () => {
    if (!editForm.product_no.trim()) return showError('请填写编号');
    if (!editForm.condition_id) return showError('请选择状况');
    if (!editForm.listing_ref.trim()) return showError('请填写出品链接或 ID');
    soUpdateRecord({
      id: editForm.id,
      product_no: editForm.product_no.trim(),
      condition_id: editForm.condition_id,
      platform: editForm.platform,
      listing_ref: editForm.listing_ref.trim(),
      node_id: editForm.node_id || '',
      listing_state: editForm.listing_state,
      sold_count: editForm.sold_count,
      price: editForm.price != null && Number(editForm.price) > 0 ? Math.round(Number(editForm.price)) : null,
      auto_restock: editForm.auto_restock,
      auto_delist: editForm.auto_delist,
    });
    editOpen.value = false;
  };

  const stateOptions = [
    { value: 'live', label: '出品中' },
    { value: 'sold', label: '已售' },
    { value: 'unlisted', label: '未出品' },
    { value: 'deleted', label: '已删除' },
    { value: 'paused', label: '暂时停止' },
    { value: 'unknown', label: '待确认' },
  ];
  // 雅虎没有「暂时停止」(那是煤炉的暂停), 煤炉下架是暂停不是删除,
  // 所以按平台过滤状态选项 (2026-12-07 用户指出)。
  const stateOptionsFor = (platform) =>
    stateOptions.filter((o) => (platform === 'yahoo' ? o.value !== 'paused' : o.value !== 'deleted'));
  const stateColor = (s) => ({ live: 'green', sold: 'blue', unlisted: 'default', deleted: 'default', paused: 'orange', unknown: 'red' }[s] || 'default');
  const liveCount = (g) => g.records.filter((r) => r.listing_id && r.listing_state === 'live').length;

  // ---- 一键改价: 弹窗勾选要改的账号 (默认全选), 只给勾选的在售记录建任务 ----
  const pcOpen = ref(false);
  const pcGroup = ref(null);
  const pcChecked = ref({});
  const pcPrice = ref(null);
  const pcLiveRecords = computed(() =>
    pcGroup.value
      ? pcGroup.value.records.filter((r) => r.listing_id && r.listing_state === 'live')
      : []
  );
  const pcSelectedIds = computed(() =>
    pcLiveRecords.value.filter((r) => pcChecked.value[r._id]).map((r) => r._id)
  );
  const openPriceChange = (g) => {
    const live = g.records.filter((r) => r.listing_id && r.listing_state === 'live');
    if (!live.length) return showError('这个商品没有在售出品');
    pcGroup.value = g;
    pcChecked.value = Object.fromEntries(live.map((r) => [r._id, true]));
    pcPrice.value = null;
    pcOpen.value = true;
  };
  const confirmPriceChange = () => {
    const price = Math.round(Number(pcPrice.value));
    if (!Number.isFinite(price) || price <= 0) return showError('先填新价格');
    if (!pcSelectedIds.value.length) return showError('先勾选要改价的账号');
    soPriceChange(pcSelectedIds.value, price);
    pcOpen.value = false;
  };
  const stockAge = (g) => {
    const cache = (soState.value && soState.value.stockCache) || {};
    const entry = cache[g.code + '|' + g.condId];
    return entry && entry.at ? fmtLocal(entry.at).slice(5) : null;
  };
  const fmtDate = (iso) => (iso ? fmtLocal(iso).slice(0, 10) : '');

  // ---- 多账号上架: 复制已有出品, 发布到勾选的节点账号 ----
  const mlOpen = ref(false);
  const mlGroup = ref(null);
  const mlChecked = ref({});
  const mlPlatforms = [
    { value: 'mercari', label: 'メルカリ (煤炉)' },
    { value: 'yahoo', label: 'ヤフオク (雅虎)' },
  ];
  const mlKey = (platform, nodeId) => platform + '|' + nodeId;
  const mlSource = (g, platform) =>
    g.records.find((r) => r.platform === platform && r.listing_id && r.listing_state === 'live') ||
    g.records.find((r) => r.platform === platform && r.listing_url);
  const mlTaken = (g, platform, nodeId) =>
    g.records.some((r) => r.platform === platform && (r.node_id || '') === nodeId && r.listing_state === 'live' && r.listing_id);
  const openMultiList = (g) => {
    mlGroup.value = g;
    mlChecked.value = {};
    mlOpen.value = true;
  };
  const mlTargets = computed(() =>
    Object.keys(mlChecked.value)
      .filter((k) => mlChecked.value[k])
      .map((k) => {
        const [platform, node_id] = k.split('|');
        return { platform, node_id };
      })
  );
  const mlStockWarn = computed(() => {
    if (!mlGroup.value) return '';
    const stock = docStockOf(mlGroup.value.code, mlGroup.value.condId);
    if (stock == null) return '';
    if (stock === 0) return '文档库存是 0: 先在文档里补库存再上架, 不然上架了也会被下架规则处理。';
    const total = liveCount(mlGroup.value) + mlTargets.value.length;
    if (total > stock) {
      return '注意: 在售 ' + liveCount(mlGroup.value) + ' + 新上架 ' + mlTargets.value.length +
        ' = ' + total + ' 件, 超过文档库存 ' + stock + ' 件。可以上架, 库存卖到 0 时其余账号会全部下架。';
    }
    return '';
  });
  const confirmMultiList = () => {
    if (!mlTargets.value.length) return showError('先勾选要上架的账号');
    soMultiList({
      code: mlGroup.value.code,
      condition_id: mlGroup.value.condId,
      targets: mlTargets.value,
    });
    mlOpen.value = false;
  };

  // ---- 复制出品 (单条记录): 这条出品为模板, 复制到勾选节点 (含本账号),
  // 每个目标生成一条新记录。与「上架到其他账号」的区别: 模板就是这一条,
  // 在售/已售都能当模板, 目标账号已有在售也不拦。
  const cpOpen = ref(false);
  const cpRecord = ref(null);
  const cpChecked = ref({});
  const openCopy = (record) => {
    cpRecord.value = record;
    cpChecked.value = {};
    cpOpen.value = true;
  };
  const cpNodeIds = computed(() =>
    Object.keys(cpChecked.value).filter((k) => cpChecked.value[k])
  );
  const confirmCopy = () => {
    if (!cpRecord.value) return;
    if (!cpNodeIds.value.length) return showError('先勾选要复制到的账号');
    soCopyListing({
      code: cpRecord.value.product_no,
      record_id: cpRecord.value._id,
      node_ids: cpNodeIds.value,
    });
    cpOpen.value = false;
  };
</script>

<template>
  <div>
    <a-alert
      v-if="zeroStock.length"
      type="error"
      show-icon
      style="margin-bottom: 10px"
      :message="'库存售罄 ' + zeroStock.length + ' 件, 请立即处理 (乐天等未连接平台需手动下架)'"
    >
      <template #description>
        <div v-for="z in zeroStock" :key="z.key" class="zero-row">
          <a-tag color="red">售罄</a-tag>
          <span class="zero-code">{{ z.code }}</span>
          <span>{{ conditionName(z.condId) }}</span>
          <span class="zero-time">{{ fmtLocal(z.at, true) }}</span>
          <a-button size="small" @click="soAckZero(z.code, z.condId)">知道了</a-button>
        </div>
      </template>
    </a-alert>
    <div class="toolbar">
      <a-input v-model:value="keyword" placeholder="按编号搜索" allow-clear style="width: 240px" />
      <span class="hint">库存来自腾讯文档 (巡检或卖出扣减时更新), 本程序不保存库存。</span>
    </div>

    <div class="filterbar">
      <span class="fb-label">前缀:</span>
      <a-button
        size="small"
        :type="!selectedPrefix ? 'primary' : 'default'"
        @click="selectedPrefix = undefined"
      >全部</a-button>
      <a-button
        v-for="p in prefixes"
        :key="p"
        size="small"
        :type="selectedPrefix === p ? 'primary' : 'default'"
        @click="selectedPrefix = selectedPrefix === p ? undefined : p"
      >{{ p }}</a-button>
      <a-button size="small" type="text" @click="prefixModal = true">管理前缀</a-button>
      <span class="fb-sep" />
      <a-select v-model:value="stateFilter" placeholder="出品状态" allow-clear style="width: 120px" size="small">
        <a-select-option v-for="o in stateOptions" :key="o.value" :value="o.value">{{ o.label }}</a-select-option>
      </a-select>
      <a-select v-model:value="restockFilter" style="width: 128px" size="small">
        <a-select-option value="all">自动补货: 全部</a-select-option>
        <a-select-option value="on">自动补货: 开</a-select-option>
        <a-select-option value="off">自动补货: 关</a-select-option>
      </a-select>
      <!-- 自动下架筛选已隐藏 (2026-12-17): 该开关不再参与 So 版下架判定 -->
      <a-button v-if="hasFilters || keyword" size="small" type="text" @click="clearFilters">清除筛选</a-button>
    </div>

    <div v-if="nodes.length" class="filterbar">
      <span class="fb-label">账号:</span>
      <a-button
        size="small"
        :type="!nodeFilter ? 'primary' : 'default'"
        @click="nodeFilter = undefined"
      >全部</a-button>
      <a-button
        v-for="n in nodes"
        :key="n._id"
        size="small"
        :type="nodeFilter === n._id ? 'primary' : 'default'"
        @click="nodeFilter = nodeFilter === n._id ? undefined : n._id"
      >{{ nodeLabel(n._id) }}</a-button>
      <a-button
        v-if="hasUnassigned"
        size="small"
        :type="nodeFilter === '__none__' ? 'primary' : 'default'"
        @click="nodeFilter = nodeFilter === '__none__' ? undefined : '__none__'"
      >未分配</a-button>
      <span class="fb-sep" />
      <span class="fb-label">平台:</span>
      <a-button
        size="small"
        :type="!platformFilter ? 'primary' : 'default'"
        @click="platformFilter = undefined"
      >全部</a-button>
      <a-button
        v-for="p in presentPlatforms"
        :key="p"
        size="small"
        :type="platformFilter === p ? 'primary' : 'default'"
        @click="platformFilter = platformFilter === p ? undefined : p"
      >{{ platformName(p) }}</a-button>
    </div>

    <a-empty v-if="!listings.length" description="还没有出品记录。先到「待绑定」扫描并绑定在售出品。" />
    <a-empty v-else-if="!displayGroups.length" description="没有符合筛选的记录。" />

    <div v-if="displayGroups.length" class="bulk-bar">
      <a-button size="small" @click="selectAllFiltered">全选全部 ({{ filteredRecordIds.length }})</a-button>
      <span v-if="selectedRowKeys.length">已选 {{ selectedRowKeys.length }} 条记录</span>
      <a-popconfirm
        v-if="selectedRowKeys.length"
        :title="`删除选中的 ${selectedRowKeys.length} 条出品记录? (只删记录, 不动平台上的出品, 也不动文档; 在售的删掉后会变成未绑定, 下次扫描会再出现)`"
        ok-text="删除"
        cancel-text="取消"
        @confirm="confirmBulkDelete"
      >
        <a-button size="small" danger>删除选中</a-button>
      </a-popconfirm>
      <a-button v-if="selectedRowKeys.length" size="small" type="text" @click="selectedRowKeys = []">取消选择</a-button>
    </div>

    <div v-for="g in pagedGroups" :key="g.key" class="group">
      <div class="group-head">
        <span class="code">{{ g.code }}</span>
        <a-tag color="purple">{{ conditionName(g.condId) }}</a-tag>
        <span class="stock">
          文档库存:
          <b v-if="docStockOf(g.code, g.condId) != null">{{ docStockOf(g.code, g.condId) }}</b>
          <span v-else>—</span>
          <span v-if="stockAge(g)" class="age">({{ stockAge(g) }} 更新)</span>
        </span>
        <span class="live-n">在售 {{ liveCount(g) }} 条</span>
        <a-tooltip title="把这组 (编号+状况) 已有的出品复制发布到其他账号, 每个账号生成一条新记录; 某账号已有在售时会跳过它。模板取该平台的第一条在售出品。">
          <a-button size="small" @click="openMultiList(g)">上架到其他账号</a-button>
        </a-tooltip>
        <a-tooltip title="勾选账号批量改价: 只改勾选账号的在售出品, 逐条去平台执行; 雅虎有入札的改不了, 会报错留在记录上。">
          <a-button size="small" :disabled="!liveCount(g)" @click="openPriceChange(g)">一键改价</a-button>
        </a-tooltip>
      </div>

      <a-table
        :data-source="g.records"
        :pagination="false"
        size="small"
        row-key="_id"
        :row-selection="rowSelection"
      >
        <a-table-column title="平台" :width="90">
          <template #default="{ record }">
            <a-tag :color="record.platform === 'yahoo' ? 'gold' : 'cyan'">{{ platformName(record.platform) }}</a-tag>
          </template>
        </a-table-column>
        <a-table-column title="出品" :width="190">
          <template #default="{ record }">
            <a v-if="record.listing_url" class="link" @click="urlClick(record.listing_url)">{{ record.listing_id || record.listing_url }}</a>
            <span v-else>—</span>
            <div class="sub">{{ fmtDate(record.listed_at) }} 上架</div>
          </template>
        </a-table-column>
        <a-table-column title="节点" :width="130">
          <template #default="{ record }">
            <a-select
              :value="record.node_id || undefined"
              size="small"
              placeholder="未分配"
              style="width: 118px"
              @change="(v) => saveListingFlags({ id: record._id, node_id: v || '' })"
            >
              <a-select-option v-for="n in nodes" :key="n._id" :value="n._id">{{ nodeLabel(n._id) }}</a-select-option>
            </a-select>
          </template>
        </a-table-column>
        <a-table-column title="状态" :width="130">
          <template #default="{ record }">
            <a-select
              :value="record.listing_state"
              size="small"
              style="width: 104px"
              @change="(v) => setListingState(record._id, v)"
            >
              <a-select-option v-for="o in stateOptionsFor(record.platform)" :key="o.value" :value="o.value">
                {{ o.label }}
              </a-select-option>
            </a-select>
          </template>
        </a-table-column>
        <a-table-column title="价格" :width="90">
          <template #default="{ record }">{{ record.price ? '¥' + Number(record.price).toLocaleString('ja-JP') : '—' }}</template>
        </a-table-column>
        <a-table-column title="已售" :width="60">
          <template #default="{ record }">{{ record.sold_count || 0 }}</template>
        </a-table-column>
        <a-table-column title="自动补货" :width="86">
          <template #default="{ record }">
            <a-tooltip title="开: 这条出品卖出后, 程序自动复制补货一条新的 (库存以文档为准)。">
              <a-switch
                :checked="!!record.auto_restock"
                size="small"
                @change="(v) => saveListingFlags({ id: record._id, auto_restock: v })"
              />
            </a-tooltip>
          </template>
        </a-table-column>
        <!-- 自动下架开关已隐藏 (2026-12-17): So 版下架只看库存是否为 0,
             该开关不再参与判定。字段保留在记录里, 不再展示。 -->
        <a-table-column title="操作">
          <template #default="{ record }">
            <a-space size="small">
              <a-tooltip title="修改这条记录的编号、状况、平台、出品链接、节点、状态、价格。注意: 改编号或状况会解除它与文档行的绑定, 需要重新定位。">
                <a-button size="small" @click="openEdit(record)">编辑</a-button>
              </a-tooltip>
              <a-tooltip
                v-if="record.listing_state === 'live'"
                title="把平台上的这条出品下架: 煤炉是暂停 (保留出品, 之后可再上架恢复); 雅虎是取消出品 (不可恢复)。只动平台, 记录保留。"
              >
                <a-button
                  size="small"
                  danger
                  @click="delistListingNow(record._id)"
                >下架</a-button>
              </a-tooltip>
              <a-tooltip
                v-if="record.listing_state !== 'deleted' && (record.listing_state !== 'live' || (record.platform === 'mercari' && record.listing_id))"
                title="把这条出品重新上架: 暂停的是原地恢复, 出品 ID 不变。平台上已下架、这里还显示出品中时也能用——程序会先去平台核对, 真在售就什么都不动。"
              >
                <a-button
                  size="small"
                  @click="relistListingNow(record._id)"
                >再上架</a-button>
              </a-tooltip>
              <a-tooltip
                v-if="record.listing_state === 'sold' || record.listing_state === 'unlisted' || record.listing_state === 'deleted'"
                title="这条出品已经结束 (已售/未出品/已删除) 时用: 复制它生成一条新出品, 新 ID 回填到这条记录上, 继续卖同款补货。"
              >
                <a-button
                  size="small"
                  @click="relistListing(record._id)"
                >补货出品</a-button>
              </a-tooltip>
              <a-tooltip
                v-if="record.listing_url"
                title="以这条出品为模板, 另外复制发布到勾选的账号 (包括本账号), 每个目标生成一条新记录; 这条记录本身不变。"
              >
                <a-button
                  size="small"
                  @click="openCopy(record)"
                >复制出品</a-button>
              </a-tooltip>
              <a-tooltip title="只删除这条记录: 不动平台上的出品, 也不动文档库存。">
                <a-popconfirm
                  title="删除这条出品记录? (只删记录, 不动平台上的出品, 也不动文档)"
                  ok-text="删除"
                  cancel-text="取消"
                  @confirm="deleteListingById(record._id)"
                >
                  <a-button size="small" type="text" danger>删除记录</a-button>
                </a-popconfirm>
              </a-tooltip>
            </a-space>
            <div v-if="record.error" class="err">{{ record.error }}</div>
          </template>
        </a-table-column>
      </a-table>
    </div>

    <a-pagination
      v-if="displayGroups.length > 10"
      v-model:current="groupPage"
      :total="displayGroups.length"
      :page-size="10"
      size="small"
      style="margin: 4px 0 12px"
    />

    <div class="conds">
      <span class="conds-title">状况字典:</span>
      <a-tag v-for="c in conditions" :key="c._id">{{ c.name }}</a-tag>
      <span class="hint">新状况在文档里加列后, 到「待处理」确认即可加入。</span>
    </div>

    <a-modal v-model:open="prefixModal" title="管理编号前缀" :footer="null">
      <div class="prefix-tags">
        <a-tag v-for="p in prefixes" :key="p" closable @close.prevent="removePrefix(p)">{{ p }}</a-tag>
        <span v-if="!prefixes.length" class="hint">还没有前缀。</span>
      </div>
      <div class="prefix-add">
        <a-input
          v-model:value="newPrefix"
          placeholder="新前缀 (英文字母, 如 TB)"
          style="width: 220px"
          @press-enter="addPrefix"
        />
        <a-button type="primary" @click="addPrefix">添加</a-button>
      </div>
      <div v-if="prefixError" class="err">{{ prefixError }}</div>
      <div class="hint">点前缀筛选时, 编号以它开头的都会显示 (如选 A 会包含 A 和 AY 开头)。</div>
    </a-modal>

    <a-modal
      v-model:open="mlOpen"
      title="上架到其他账号"
      ok-text="开始上架"
      cancel-text="取消"
      :ok-button-props="{ disabled: !mlTargets.length }"
      @ok="confirmMultiList"
    >
      <div v-if="mlGroup">
        <div class="ml-head">
          <span class="code">{{ mlGroup.code }}</span>
          <a-tag color="purple">{{ conditionName(mlGroup.condId) }}</a-tag>
          <span class="hint">复制已有出品的标题/图片/说明, 发布到勾选的账号。每个账号要保持对应浏览器登录。</span>
        </div>
        <div v-for="p in mlPlatforms" :key="p.value" class="ml-sec">
          <div class="ml-plat">{{ p.label }}</div>
          <div v-if="!mlSource(mlGroup, p.value)" class="hint">
            这个平台没有可复制的模板出品 (需要至少一条已有出品)。
          </div>
          <template v-else>
            <div class="hint">模板出品: {{ mlSource(mlGroup, p.value).listing_id }}</div>
            <div class="ml-nodes">
              <a-checkbox
                v-for="n in nodes"
                :key="p.value + n._id"
                :checked="!!mlChecked[mlKey(p.value, n._id)]"
                :disabled="mlTaken(mlGroup, p.value, n._id)"
                @change="(e) => (mlChecked[mlKey(p.value, n._id)] = e.target.checked)"
              >
                {{ nodeLabel(n._id) }}<span v-if="mlTaken(mlGroup, p.value, n._id)" class="hint"> (已有在售)</span>
              </a-checkbox>
            </div>
          </template>
        </div>
        <a-alert v-if="mlStockWarn" type="warning" show-icon :message="mlStockWarn" />
      </div>
    </a-modal>

    <a-modal
      v-model:open="pcOpen"
      title="一键改价"
      ok-text="开始改价"
      cancel-text="取消"
      :ok-button-props="{ disabled: !pcSelectedIds.length || !pcPrice }"
      @ok="confirmPriceChange"
    >
      <div v-if="pcGroup">
        <div class="ml-head">
          <span class="code">{{ pcGroup.code }}</span>
          <a-tag color="purple">{{ conditionName(pcGroup.condId) }}</a-tag>
          <span class="hint">只改勾选账号的在售出品, 逐条去平台执行; 雅虎有入札的改不了, 会报错留在记录上。</span>
        </div>
        <div class="pc-price">
          <span>新价格 ¥</span>
          <a-input-number v-model:value="pcPrice" :min="1" placeholder="新价格 ¥" style="width: 140px" />
          <span class="hint">已选 {{ pcSelectedIds.length }} / {{ pcLiveRecords.length }} 条</span>
        </div>
        <div class="pc-list">
          <a-checkbox
            v-for="r in pcLiveRecords"
            :key="r._id"
            :checked="!!pcChecked[r._id]"
            @change="(e) => (pcChecked[r._id] = e.target.checked)"
          >
            <a-tag :color="r.platform === 'yahoo' ? 'gold' : 'cyan'">{{ platformName(r.platform) }}</a-tag>
            {{ nodeLabel(r.node_id) }}
            <span class="hint">{{ r.listing_id }} · 现价 {{ r.price ? '¥' + Number(r.price).toLocaleString('ja-JP') : '—' }}</span>
          </a-checkbox>
        </div>
      </div>
    </a-modal>

    <a-modal
      v-model:open="cpOpen"
      title="复制出品"
      ok-text="开始复制"
      cancel-text="取消"
      :ok-button-props="{ disabled: !cpNodeIds.length }"
      @ok="confirmCopy"
    >
      <div v-if="cpRecord">
        <div class="ml-head">
          <span class="code">{{ cpRecord.product_no }}</span>
          <a-tag color="purple">{{ conditionName(cpRecord.condition_id) }}</a-tag>
          <span class="hint">模板出品: {{ cpRecord.listing_id }} ({{ platformName(cpRecord.platform) }} / {{ nodeLabel(cpRecord.node_id) }})。复制它的标题/图片/说明, 发布到勾选的账号, 每个目标生成一条新记录。每个账号要保持对应浏览器登录。</span>
        </div>
        <div class="ml-nodes">
          <a-checkbox
            v-for="n in nodes"
            :key="n._id"
            :checked="!!cpChecked[n._id]"
            @change="(e) => (cpChecked[n._id] = e.target.checked)"
          >
            {{ nodeLabel(n._id) }}<span v-if="cpRecord.node_id === n._id" class="hint"> (本账号, 同一商品会多一条在售)</span>
          </a-checkbox>
        </div>
      </div>
    </a-modal>

    <a-modal v-model:open="editOpen" title="编辑出品记录" ok-text="保存" cancel-text="取消" @ok="saveEdit">
      <div class="edit-grid">
        <label>编号</label>
        <a-input v-model:value="editForm.product_no" placeholder="与文档一致, 如 TB1" />
        <label>状况</label>
        <a-select v-model:value="editForm.condition_id" placeholder="状况" style="width: 100%">
          <a-select-option v-for="c in conditions" :key="c._id" :value="c._id">{{ c.name }}</a-select-option>
        </a-select>
        <label>平台</label>
        <a-select v-model:value="editForm.platform" style="width: 100%">
          <a-select-option value="mercari">メルカリ</a-select-option>
          <a-select-option value="yahoo">ヤフオク</a-select-option>
        </a-select>
        <label>出品链接 / ID</label>
        <a-input v-model:value="editForm.listing_ref" placeholder="粘贴链接或填写 ID" />
        <label>节点</label>
        <a-select v-model:value="editForm.node_id" placeholder="未分配" allow-clear style="width: 100%">
          <a-select-option v-for="n in nodes" :key="n._id" :value="n._id">{{ nodeLabel(n._id) }}</a-select-option>
        </a-select>
        <label>状态</label>
        <a-select v-model:value="editForm.listing_state" style="width: 100%">
          <a-select-option v-for="o in stateOptionsFor(editForm.platform)" :key="o.value" :value="o.value">{{ o.label }}</a-select-option>
        </a-select>
        <label>已售</label>
        <a-input-number v-model:value="editForm.sold_count" :min="0" style="width: 100%" />
        <label>价格 ¥</label>
        <a-input-number v-model:value="editForm.price" :min="1" placeholder="未设置可留空" style="width: 100%" />
        <label>自动补货</label>
        <a-switch v-model:checked="editForm.auto_restock" />
      </div>
      <div class="hint">改了编号或状况后, 程序会重新去文档里定位这一行。已售是这条记录累计卖出的件数。</div>
    </a-modal>
  </div>
</template>

<style lang="less" scoped>
.zero-row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 3px 0;
}
.zero-code {
  font-weight: 600;
}
.zero-time {
  color: #888;
}
.toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
}
.filterbar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
  padding: 0 0 10px;
}
.fb-label {
  font-size: 12px;
  color: #6b7280;
}
.fb-sep {
  width: 10px;
}
.prefix-tags {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  margin-bottom: 12px;
}
.prefix-add {
  display: flex;
  gap: 8px;
  margin-bottom: 8px;
}
.edit-grid {
  display: grid;
  grid-template-columns: 92px 1fr;
  align-items: center;
  gap: 10px 12px;
  margin-bottom: 10px;
}
.edit-grid label {
  font-size: 12px;
  color: #6b7280;
  text-align: right;
}
.hint {
  color: #8a919c;
  font-size: 12px;
}
.bulk-bar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 12px;
  margin-bottom: 12px;
  background: #fff7ed;
  border: 1px solid #fed7aa;
  border-radius: 8px;
  font-size: 13px;
}
.group {
  margin-bottom: 18px;
}
.group-head {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 6px 2px;
}
.code {
  font-weight: 600;
  font-size: 14px;
}
.stock b {
  color: #2e6be6;
}
.age {
  color: #8a919c;
  font-size: 12px;
}
.live-n {
  color: #6b7280;
  font-size: 12px;
}
.pricebox {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
}
.pc-price {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 12px 0;
}
.pc-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.ml-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 10px;
}
.ml-sec {
  margin-bottom: 14px;
}
.ml-plat {
  font-weight: 600;
  margin-bottom: 4px;
}
.ml-nodes {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin-top: 6px;
}
.link {
  color: #2e6be6;
  cursor: pointer;
  word-break: break-all;
}
.sub {
  color: #8a919c;
  font-size: 12px;
}
.err {
  color: #d4380d;
  font-size: 12px;
  margin-top: 4px;
}
.conds {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-top: 6px;
  border-top: 1px solid #f0f0f0;
}
.conds-title {
  font-size: 12px;
  color: #6b7280;
}
</style>
