<script setup>
  // 待处理: 卖出扣减没扣成的、文档里定位不到的、没绑上的卖出、
  // 以及文档里新出现的数字列 (确认后成为状况)。
  // 原则: 程序绝不猜着扣, 扣不了的都摆到这里等人看。
  import { computed } from 'vue';
  import {
    soState, soSweepNow, soPendingRetry, soPendingDismiss, soAckZero,
    soConfirmColumn, soIgnoreColumn, conditionName, platformName, fmtLocal,
  } from '../store';

  const pending = computed(() => (soState.value && soState.value.pending) || []);
  const zeroStock = computed(() => (soState.value && soState.value.zeroStock) || []);
  const unrecognized = computed(() => (soState.value && soState.value.unrecognized) || []);
  const ledger = computed(() => (soState.value && soState.value.ledger) || []);
  const lastSweep = computed(() => (soState.value && soState.value.lastSweep) || null);
  const sweeping = computed(() => !!(soState.value && soState.value.sweeping));

  const typeLabel = (t) => ({
    'deduct-failed': '卖出扣减失败',
    'zero-stock': '卖出时库存已是 0',
    'unmatched-sale': '卖出未绑定',
    'locate-failed': '文档定位失败',
  }[t] || t);
  const typeColor = (t) => ({
    'deduct-failed': 'red',
    'zero-stock': 'orange',
    'unmatched-sale': 'magenta',
    'locate-failed': 'volcano',
  }[t] || 'default');
  const fmtTime = (iso) => fmtLocal(iso, true);
</script>

<template>
  <div>
    <div class="toolbar">
      <a-button type="primary" :loading="sweeping" @click="soSweepNow">立即巡检</a-button>
      <span class="hint">
        巡检 = 把文档库存和在售数对一遍账: 该下的下、该补的上、失败的扣减重试。
        <span v-if="lastSweep">
          上次巡检: {{ fmtTime(lastSweep.at) }} ({{ lastSweep.groups }} 组<span v-if="lastSweep.deducted">, 补扣 {{ lastSweep.deducted }} 笔</span>)
        </span>
      </span>
    </div>
    <a-alert
      v-if="lastSweep && lastSweep.errors && lastSweep.errors.length"
      type="warning"
      show-icon
      :message="'巡检有问题: ' + lastSweep.errors.join('; ')"
      style="margin-bottom: 10px"
    />

    <a-divider orientation="left">库存售罄 ({{ zeroStock.length }})</a-divider>
    <a-empty v-if="!zeroStock.length" description="没有售罄的商品。" />
    <div v-for="z in zeroStock" :key="z.key" class="row">
      <a-tag color="red">售罄</a-tag>
      <span class="code">{{ z.code }}</span>
      <span class="cond">{{ conditionName(z.condId) }}</span>
      <span class="reason">文档库存已卖到 0, 请确认是否还要补货。{{ z.source === 'sale' ? '(卖出扣减时发现)' : '(巡检时发现)' }}</span>
      <span class="time">{{ fmtTime(z.at) }}</span>
      <a-button size="small" @click="soAckZero(z.code, z.condId)">知道了</a-button>
    </div>

    <a-divider orientation="left">待处理 ({{ pending.length }})</a-divider>
    <a-empty v-if="!pending.length" description="没有待处理项。" />
    <div v-for="p in pending" :key="p.id" class="row">
      <a-tag :color="typeColor(p.type)">{{ typeLabel(p.type) }}</a-tag>
      <span v-if="p.code" class="code">{{ p.code }}</span>
      <span v-if="p.condId" class="cond">{{ conditionName(p.condId) }}</span>
      <span v-if="p.platform" class="plat">{{ platformName(p.platform) }} {{ p.itemId || '' }}</span>
      <span class="reason">{{ p.reason }}</span>
      <span class="time">{{ fmtTime(p.at) }}</span>
      <a-space size="small">
        <a-button v-if="p.type === 'deduct-failed'" size="small" @click="soPendingRetry(p.id)">重试扣减</a-button>
        <a-popconfirm
          title="忽略这条? (只是从列表里拿掉, 不会补扣也不会改文档)"
          ok-text="忽略"
          cancel-text="取消"
          @confirm="soPendingDismiss(p.id)"
        >
          <a-button size="small" type="text">忽略</a-button>
        </a-popconfirm>
      </a-space>
    </div>

    <a-divider orientation="left">文档里未识别的数字列 ({{ unrecognized.length }})</a-divider>
    <a-empty v-if="!unrecognized.length" description="没有未识别的列。新状况列出现后会在这里等确认。" />
    <div v-for="u in unrecognized" :key="u.sheetId + u.fieldId" class="row">
      <a-tag color="blue">新列?</a-tag>
      <span class="code">{{ u.title }}</span>
      <span class="reason">子表「{{ u.sheetTitle }}」里的数字列, 还没对应到任何状况。</span>
      <a-space size="small">
        <a-popconfirm
          :title="`把「${u.title}」加为状况? 之后这一列就是该状况的库存。`"
          ok-text="加为状况"
          cancel-text="取消"
          @confirm="soConfirmColumn({ sheetId: u.sheetId, fieldId: u.fieldId, title: u.title })"
        >
          <a-button size="small" type="primary">加为状况</a-button>
        </a-popconfirm>
        <a-button size="small" type="text" @click="soIgnoreColumn({ sheetId: u.sheetId, title: u.title })">不是状况列</a-button>
      </a-space>
    </div>

    <a-divider orientation="left">最近扣减记录</a-divider>
    <a-empty v-if="!ledger.length" description="还没有扣减记录。" />
    <a-table v-else :data-source="ledger" :pagination="false" size="small" row-key="saleKey">
      <a-table-column title="时间" :width="170">
        <template #default="{ record }">{{ fmtTime(record.at) }}</template>
      </a-table-column>
      <a-table-column title="编号" data-index="code" />
      <a-table-column title="状况" :width="130">
        <template #default="{ record }">{{ conditionName(record.condId) }}</template>
      </a-table-column>
      <a-table-column title="扣减" :width="110">
        <template #default="{ record }">{{ record.before }} → {{ record.after }}</template>
      </a-table-column>
      <a-table-column title="卖出" data-index="saleKey" />
    </a-table>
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
.row {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 7px 0;
  border-bottom: 1px solid #f0f0f0;
  flex-wrap: wrap;
}
.code {
  font-weight: 600;
}
.cond {
  color: #722ed1;
}
.plat {
  color: #6b7280;
  font-size: 12px;
}
.reason {
  color: #595959;
  flex: 1;
  min-width: 200px;
}
.time {
  color: #8a919c;
  font-size: 12px;
}
</style>
