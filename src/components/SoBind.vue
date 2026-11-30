<script setup>
  // 待绑定: 扫描各浏览器节点的在售列表, 把还没绑定的出品
  // 绑上「编号 + 状况」。绑定时程序会去腾讯文档里定位这一行,
  // 定位不到会进「待处理」, 记录本身先建好。
  import { computed, reactive, ref, watch } from 'vue';
  import {
    healthIssues, healthReport, startHealthScan, dismissHealthIssue,
    conditions, defaultCondition, nodes, nodeLabel, platformName, urlClick,
    soBind, showError, fmtLocal,
  } from '../store';

  const unclaimed = computed(() => healthIssues.value.filter((i) => i.kind === 'unclaimed'));
  // 未绑定列表分页 (一次扫描能有几十条, 全摊开太长)。每条的填写状态
  // 按 issue.key 存在 forms 里, 翻页不会丢。
  const PAGE_SIZE = 10;
  const unclaimedPage = ref(1);
  const pagedUnclaimed = computed(() =>
    unclaimed.value.slice((unclaimedPage.value - 1) * PAGE_SIZE, unclaimedPage.value * PAGE_SIZE)
  );
  watch(unclaimed, (list) => {
    const max = Math.max(1, Math.ceil(list.length / PAGE_SIZE));
    if (unclaimedPage.value > max) unclaimedPage.value = max;
  });
  const missing = computed(() => healthIssues.value.filter((i) => i.kind === 'missing'));
  const revived = computed(() => healthIssues.value.filter((i) => i.kind === 'revived'));
  const updatedAt = computed(() =>
    healthReport.value && healthReport.value.updatedAt
      ? fmtLocal(healthReport.value.updatedAt, true)
      : null
  );

  const guessCode = (title) => {
    const m = String(title || '').toUpperCase().match(/[A-Z]{1,3}\d{2,4}/);
    return m ? m[0] : '';
  };

  const forms = reactive({});
  const formFor = (issue) => {
    if (!forms[issue.key]) {
      forms[issue.key] = {
        code: (issue.suggestion && issue.suggestion.product_no) || guessCode(issue.title),
        condId: defaultCondition.value ? defaultCondition.value._id : undefined,
        autoRestock: true,
        autoDelist: false,
      };
    }
    return forms[issue.key];
  };

  const bindIssue = (issue) => {
    const f = formFor(issue);
    if (!f.code || !f.code.trim()) return showError('请填写编号');
    if (!f.condId) return showError('请选择状况');
    soBind({
      platform: issue.platform,
      node_id: issue.nodeId || '',
      listingId: issue.listingId,
      itemUrl: issue.listingUrl,
      code: f.code.trim(),
      condition_id: f.condId,
      auto_restock: f.autoRestock,
      auto_delist: f.autoDelist,
    });
    dismissHealthIssue(issue.key);
  };

  // 手动绑定 (粘贴链接)
  const manual = reactive({
    platform: 'mercari',
    itemUrl: '',
    code: '',
    condId: undefined,
    node_id: '',
    autoRestock: true,
    autoDelist: false,
  });
  const bindManual = () => {
    if (!manual.itemUrl.trim()) return showError('请粘贴出品链接');
    if (!manual.code.trim()) return showError('请填写编号');
    if (!manual.condId) return showError('请选择状况');
    if (!manual.node_id) return showError('请选择节点');
    soBind({
      platform: manual.platform,
      node_id: manual.node_id || '',
      itemUrl: manual.itemUrl.trim(),
      code: manual.code.trim(),
      condition_id: manual.condId,
      auto_restock: manual.autoRestock,
      auto_delist: manual.autoDelist,
    });
    manual.itemUrl = '';
  };
</script>

<template>
  <div>
    <div class="toolbar">
      <a-button type="primary" @click="startHealthScan">扫描在售出品</a-button>
      <span class="hint">
        扫描会让每个浏览器节点读取自己账号的在售列表 (约 1 分钟)。
        <span v-if="updatedAt">上次扫描: {{ updatedAt }}</span>
      </span>
    </div>

    <a-divider orientation="left">未绑定的在售出品 ({{ unclaimed.length }})</a-divider>
    <a-empty v-if="!unclaimed.length" description="没有未绑定的出品。先点上面的扫描。" />
    <div v-for="issue in pagedUnclaimed" :key="issue.key" class="issue">
      <div class="issue-main">
        <a-tag :color="issue.platform === 'yahoo' ? 'gold' : 'cyan'">{{ platformName(issue.platform) }}</a-tag>
        <span class="node">{{ nodeLabel(issue.nodeId) }}</span>
        <a class="link" @click="urlClick(issue.listingUrl)">{{ issue.title || issue.listingId }}</a>
      </div>
      <div class="issue-form">
        <a-input
          v-model:value="formFor(issue).code"
          placeholder="编号 (与文档一致, 如 ZA3 鞋垫)"
          style="width: 220px"
        />
        <a-select v-model:value="formFor(issue).condId" placeholder="状况" style="width: 150px">
          <a-select-option v-for="c in conditions" :key="c._id" :value="c._id">{{ c.name }}</a-select-option>
        </a-select>
        <span class="sw">自动补货 <a-switch v-model:checked="formFor(issue).autoRestock" size="small" /></span>
        <span class="sw">自动下架 <a-switch v-model:checked="formFor(issue).autoDelist" size="small" /></span>
        <a-button type="primary" size="small" @click="bindIssue(issue)">绑定</a-button>
        <a-button size="small" type="text" @click="dismissHealthIssue(issue.key)">忽略</a-button>
      </div>
    </div>
    <a-pagination
      v-if="unclaimed.length > PAGE_SIZE"
      v-model:current="unclaimedPage"
      :total="unclaimed.length"
      :page-size="PAGE_SIZE"
      size="small"
      style="margin: 12px 0"
    />

    <a-divider orientation="left">手动绑定</a-divider>
    <div class="issue-form">
      <a-select v-model:value="manual.platform" style="width: 110px">
        <a-select-option value="mercari">メルカリ</a-select-option>
        <a-select-option value="yahoo">ヤフオク</a-select-option>
      </a-select>
      <a-input v-model:value="manual.itemUrl" placeholder="出品链接或 ID" style="width: 300px" />
      <a-input v-model:value="manual.code" placeholder="编号" style="width: 200px" />
      <a-select v-model:value="manual.condId" placeholder="状况" style="width: 150px">
        <a-select-option v-for="c in conditions" :key="c._id" :value="c._id">{{ c.name }}</a-select-option>
      </a-select>
      <a-select v-model:value="manual.node_id" placeholder="节点 (必选)" style="width: 150px">
        <a-select-option v-for="n in nodes" :key="n._id" :value="n._id">{{ nodeLabel(n._id) }}</a-select-option>
      </a-select>
      <a-button type="primary" size="small" @click="bindManual">绑定</a-button>
    </div>

    <template v-if="missing.length || revived.length">
      <a-divider orientation="left">状态对不上的记录</a-divider>
      <div v-for="issue in [...missing, ...revived]" :key="issue.key" class="issue">
        <div class="issue-main">
          <a-tag :color="issue.kind === 'missing' ? 'red' : 'orange'">
            {{ issue.kind === 'missing' ? '记录说在售, 实际不在' : '记录说已售/未出品, 实际还在售' }}
          </a-tag>
          <a-tag :color="issue.platform === 'yahoo' ? 'gold' : 'cyan'">{{ platformName(issue.platform) }}</a-tag>
          <span>{{ issue.product_no }} · {{ issue.listingId }}</span>
          <a-button size="small" type="text" @click="dismissHealthIssue(issue.key)">忽略</a-button>
        </div>
        <div class="hint">多半是卖出没被检测到, 或出品被手动结束。到「出品记录」里核对状态。</div>
      </div>
    </template>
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
.issue {
  padding: 8px 0;
  border-bottom: 1px solid #f0f0f0;
}
.issue-main {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}
.node {
  color: #6b7280;
  font-size: 12px;
}
.link {
  color: #2e6be6;
  cursor: pointer;
}
.issue-form {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.sw {
  font-size: 12px;
  color: #6b7280;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}
</style>
