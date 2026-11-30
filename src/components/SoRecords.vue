<script setup>
  // 出品记录: 按 编号+状况 分组。库存只显示文档值 (巡检/扣减时缓存),
  // 本地不存库存, 这里也没有任何改库存的入口。
  import { computed, ref } from 'vue';
  import {
    listings, conditions, conditionName, nodes, nodeLabel, platformName, urlClick,
    docStockOf, saveListingFlags, setListingState, deleteListingById,
    relistListing, delistListingNow, relistListingNow, soState, fmtLocal,
  } from '../store';

  const keyword = ref('');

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

  const stateOptions = [
    { value: 'live', label: '出品中' },
    { value: 'sold', label: '已售' },
    { value: 'unlisted', label: '未出品' },
    { value: 'paused', label: '暂时停止' },
    { value: 'unknown', label: '待确认' },
  ];
  const stateColor = (s) => ({ live: 'green', sold: 'blue', unlisted: 'default', paused: 'orange', unknown: 'red' }[s] || 'default');
  const liveCount = (g) => g.records.filter((r) => r.listing_id && r.listing_state === 'live').length;
  const stockAge = (g) => {
    const cache = (soState.value && soState.value.stockCache) || {};
    const entry = cache[g.code + '|' + g.condId];
    return entry && entry.at ? fmtLocal(entry.at).slice(5) : null;
  };
  const fmtDate = (iso) => (iso ? fmtLocal(iso).slice(0, 10) : '');
</script>

<template>
  <div>
    <div class="toolbar">
      <a-input v-model:value="keyword" placeholder="按编号搜索" allow-clear style="width: 240px" />
      <span class="hint">库存来自腾讯文档 (巡检或卖出扣减时更新), 本程序不保存库存。</span>
    </div>

    <a-empty v-if="!groups.length" description="还没有出品记录。先到「待绑定」扫描并绑定在售出品。" />

    <div v-for="g in groups" :key="g.key" class="group">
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
      </div>

      <a-table
        :data-source="g.records"
        :pagination="false"
        size="small"
        row-key="_id"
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
              <a-select-option v-for="o in stateOptions" :key="o.value" :value="o.value">
                {{ o.label }}
              </a-select-option>
            </a-select>
          </template>
        </a-table-column>
        <a-table-column title="已售" :width="60">
          <template #default="{ record }">{{ record.sold_count || 0 }}</template>
        </a-table-column>
        <a-table-column title="自动补货" :width="86">
          <template #default="{ record }">
            <a-switch
              :checked="!!record.auto_restock"
              size="small"
              @change="(v) => saveListingFlags({ id: record._id, auto_restock: v })"
            />
          </template>
        </a-table-column>
        <a-table-column title="自动下架" :width="86">
          <template #default="{ record }">
            <a-switch
              :checked="!!record.auto_delist"
              size="small"
              @change="(v) => saveListingFlags({ id: record._id, auto_delist: v })"
            />
          </template>
        </a-table-column>
        <a-table-column title="操作">
          <template #default="{ record }">
            <a-space size="small">
              <a-button
                v-if="record.listing_state === 'live'"
                size="small"
                danger
                @click="delistListingNow(record._id)"
              >下架</a-button>
              <a-button
                v-if="record.listing_state !== 'live'"
                size="small"
                @click="relistListingNow(record._id)"
              >再上架</a-button>
              <a-button
                v-if="record.listing_state === 'sold' || record.listing_state === 'unlisted'"
                size="small"
                @click="relistListing(record._id)"
              >补货出品</a-button>
              <a-popconfirm
                title="删除这条出品记录? (只删记录, 不动平台上的出品, 也不动文档)"
                ok-text="删除"
                cancel-text="取消"
                @confirm="deleteListingById(record._id)"
              >
                <a-button size="small" type="text" danger>删除记录</a-button>
              </a-popconfirm>
            </a-space>
            <div v-if="record.error" class="err">{{ record.error }}</div>
          </template>
        </a-table-column>
      </a-table>
    </div>

    <div class="conds">
      <span class="conds-title">状况字典:</span>
      <a-tag v-for="c in conditions" :key="c._id">{{ c.name }}</a-tag>
      <span class="hint">新状况在文档里加列后, 到「待处理」确认即可加入。</span>
    </div>
  </div>
</template>

<style lang="less" scoped>
.toolbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 10px 0;
}
.hint {
  color: #8a919c;
  font-size: 12px;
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
