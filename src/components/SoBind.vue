<script setup>
  // 待绑定: 扫描各浏览器节点的在售列表, 把还没绑定的出品
  // 绑上「编号 + 状况」。绑定时程序会去腾讯文档里定位这一行,
  // 定位不到会进「待处理」, 记录本身先建好。
  import { computed, reactive, ref, watch } from 'vue';
  import {
    healthIssues, healthReport, startHealthScan, dismissHealthIssue, clearHealthReport,
    conditions, nodes, nodeLabel, platformName, urlClick,
    soBind, showError, showSuccess, fmtLocal, codeResults, startCodeScan, soState,
  } from '../store';

  const unclaimed = computed(() => healthIssues.value.filter((i) => i.kind === 'unclaimed'));
  // 按节点过滤未绑定列表 (2026-12-13 So 要望: 全扫之后逐个账号处理)。
  // 切换过滤时清空勾选, 免得勾了看不见的条目被一键绑定误伤。
  const nodeFilter = ref('');
  const filteredUnclaimed = computed(() =>
    nodeFilter.value
      ? unclaimed.value.filter((i) => (i.nodeId || '') === nodeFilter.value)
      : unclaimed.value
  );
  watch(nodeFilter, () => {
    selected.value = new Set();
    unclaimedPage.value = 1;
  });
  // 扫描目标账号: '' = 全部节点 (従来どおり), 指定時はそのノードだけ。
  const scanNode = ref('');
  // 未绑定列表分页 (一次扫描能有几十条, 全摊开太长)。每条的填写状态
  // 按 issue.key 存在 forms 里, 翻页不会丢。
  const PAGE_SIZE = 10;
  const unclaimedPage = ref(1);
  const pagedUnclaimed = computed(() =>
    filteredUnclaimed.value.slice((unclaimedPage.value - 1) * PAGE_SIZE, unclaimedPage.value * PAGE_SIZE)
  );
  watch(unclaimed, (list) => {
    const max = Math.max(1, Math.ceil(filteredUnclaimed.value.length / PAGE_SIZE));
    if (unclaimedPage.value > max) unclaimedPage.value = max;
    const keys = new Set(list.map((i) => i.key));
    const s = new Set([...selected.value].filter((k) => keys.has(k)));
    if (s.size !== selected.value.size) selected.value = s;
  });
  const missing = computed(() => healthIssues.value.filter((i) => i.kind === 'missing'));
  const revived = computed(() => healthIssues.value.filter((i) => i.kind === 'revived'));
  const updatedAt = computed(() =>
    healthReport.value && healthReport.value.updatedAt
      ? fmtLocal(healthReport.value.updatedAt, true)
      : null
  );
  const codeResultCount = computed(() => Object.keys(codeResults.value || {}).length);
  const confirmClearHealth = () => {
    clearHealthReport();
    showSuccess('扫描结果已清空。需要时重新扫描。');
  };

  const guessCode = (title) => {
    const m = String(title || '').toUpperCase().match(/[A-Z]{1,3}\d{2,4}/);
    return m ? m[0] : '';
  };

  // 平台状况识别: 商品页状况标签 → 设置里的映射 → 状况字典。
  // 映射值是状况名; 字典里没有这个名就不填 (安全失败)。
  const condMap = computed(() => (soState.value && soState.value.condMap) || {});
  const autoCondId = (issue) => {
    const r = codeResults.value[issue.listingId];
    const text = r && r.conditionText;
    if (!text) return null;
    const perPlatform = condMap.value[issue.platform] || {};
    const name = perPlatform[text];
    if (!name) return null;
    const c = conditions.value.find((x) => x.name === name);
    return c ? c._id : null;
  };

  // 在售列表的行里本身就带价格: 煤炉列表行整行存进了 issue.title
  // (标题 ¥ 8,200 いいね数…), 从文本取第一个 ¥ 金额; 雅虎列表行有
  // 現在価格列, 扫描时结构化读进 issue.price。所以价格不用再去商品页
  // 读一遍 (用户指定 2026-12-02)。两个来源都没有才留空, 靠扫描编号
  // 从商品页读。
  const titlePrice = (issue) => {
    // 扫描在售出品时从列表行结构化读到的价格 (雅虎) 优先。
    if (issue && issue.price != null && Number(issue.price) > 0) {
      return Math.round(Number(issue.price));
    }
    const m = String((issue && issue.title) || '').match(/¥\s*([\d,]+)/);
    if (!m) return null;
    const n = Number(m[1].replace(/,/g, ''));
    return Number.isFinite(n) && n > 0 ? n : null;
  };

  const forms = reactive({});
  const formFor = (issue) => {
    if (!forms[issue.key]) {
      // 状况不给默认值 (以前默认新品, 忘改就绑错库存桶)。预填只有
      // 两个来源: 体检建议 (同编号已有记录的状况) 和平台状况识别映射。
      const fromMap = autoCondId(issue);
      const scanned = codeResults.value[issue.listingId];
      const tp = titlePrice(issue);
      forms[issue.key] = {
        code: (issue.suggestion && issue.suggestion.product_no) || guessCode(issue.title),
        condId: issue.condition_id || (issue.suggestion && issue.suggestion.condition_id) || fromMap,
        condAuto: !issue.condition_id && !(issue.suggestion && issue.suggestion.condition_id) && !!fromMap,
        // 价格优先用扫描编号从商品页读到的; 没有就用在售列表行文本
        // 里的价格 (priceFromTitle 标记: 之后扫描价回来可以覆盖它,
        // 手改过就不再覆盖)。
        price: scanned && scanned.price ? scanned.price : (tp != null ? tp : undefined),
        priceFromTitle: !(scanned && scanned.price) && tp != null,
        autoRestock: true,
        autoDelist: false,
      };
    }
    return forms[issue.key];
  };

  const tryBind = (issue) => {
    const f = formFor(issue);
    if (!f.code || !f.code.trim() || !f.condId) return false;
    soBind({
      platform: issue.platform,
      node_id: issue.nodeId || '',
      listingId: issue.listingId,
      itemUrl: issue.listingUrl,
      code: f.code.trim(),
      condition_id: f.condId,
      price: f.price != null && Number(f.price) > 0 ? Math.round(Number(f.price)) : null,
      auto_restock: f.autoRestock,
      auto_delist: f.autoDelist,
    });
    dismissHealthIssue(issue.key);
    return true;
  };
  const bindIssue = (issue) => {
    const f = formFor(issue);
    if (!f.code || !f.code.trim()) return showError('请填写编号');
    if (!f.condId) return showError('请选择状况');
    tryBind(issue);
  };

  // 点标题打开出品页 (旧扫描数据可能没存链接, 按平台+ID 拼)
  const issueUrl = (issue) => issue.listingUrl || (issue.platform === 'yahoo'
    ? 'https://auctions.yahoo.co.jp/jp/auction/' + issue.listingId
    : 'https://jp.mercari.com/item/' + issue.listingId);
  const openIssue = (issue) => urlClick(issueUrl(issue));

  // 扫描编号: 勾选的出品让浏览器逐个打开商品页, 从说明末尾的
  // 「商品番号:XXX」提取编号。后台按 50 条一个任务拆批排队,
  // 全选几百条也可以一次提交 (So 要望 2026-12-28)。
  const scanSelected = () => {
    const targets = filteredUnclaimed.value.filter((i) => selected.value.has(i.key));
    if (!targets.length) return showError('先勾选要扫描编号的出品');
    startCodeScan(targets.map((i) => ({
      platform: i.platform,
      nodeId: i.nodeId || '',
      listingId: i.listingId,
      listingUrl: issueUrl(i),
    })));
  };
  // 扫描结果回来后回填: 只填还空着的、或仍是标题自动猜测值的输入框,
  // 手填过的不覆盖。
  watch(codeResults, (cr) => {
    if (!cr) return;
    for (const issue of unclaimed.value) {
      const r = cr[issue.listingId];
      if (!r) continue;
      const f = formFor(issue);
      if (r.code) {
        const isAuto = !f.code || f.code === guessCode(issue.title) || f.code === (issue.product_no || '');
        if (isAuto) f.code = r.code;
      }
      // 状况还空着时, 按平台状况映射补填并打「自动识别」标记;
      // 已经有值 (手选或建议) 的不覆盖。
      if (!f.condId) {
        const ac = autoCondId(issue);
        if (ac) { f.condId = ac; f.condAuto = true; }
      }
      // 价格回填: 还空着、或只是列表行文本的预填价时, 用扫描到的
      // 商品页价格覆盖; 手填过的不覆盖。
      if (r.price && ((f.price == null || f.price === '') || f.priceFromTitle)) {
        f.price = r.price;
        f.priceFromTitle = false;
      }
    }
  }, { deep: true });
  // 商品页标注的状况原文, 灰字参考显示。
  const condHint = (issue) => {
    const r = codeResults.value[issue.listingId];
    return (r && r.conditionText) || '';
  };
  // 扫描诊断: 状况/价格没读到时, 把扩展在商品页上的实际探测结果
  // 显示出来 (哪条路径命中/落空), 免得靠猜。
  const diagText = (issue) => {
    const r = codeResults.value[issue.listingId];
    if (!r || !r.diag) return '';
    const d = r.diag;
    return '诊断: 状况=' + (d.cond || '?') +
      (d.condLine ? '(' + d.condLine + ')' : '') +
      ' 价格=' + (d.price || '?') +
      ' nextdata=' + (d.nd ? '有' : '无') +
      ' 候选=' + (d.cands != null ? d.cands : '?') +
      ' 说明=' + (d.desc != null ? d.desc : '?');
  };
  const scanNote = (issue) => {
    const r = codeResults.value[issue.listingId];
    if (!r || r.code) return '';
    if ((r.candidates || []).length > 1) return '说明里有多个编号: ' + r.candidates.join(' / ') + ', 请手填';
    return '说明里没找到「商品番号/管理番号」';
  };

  // 多选 + 一键绑定: 每条用自己那行填的编号/状况; 没填编号的跳过并报数。
  const selected = ref(new Set());
  const toggleSelect = (key, checked) => {
    const s = new Set(selected.value);
    if (checked) s.add(key); else s.delete(key);
    selected.value = s;
  };
  const pageAllSelected = computed(() =>
    pagedUnclaimed.value.length > 0 && pagedUnclaimed.value.every((i) => selected.value.has(i.key))
  );
  const togglePageAll = (checked) => {
    const s = new Set(selected.value);
    for (const i of pagedUnclaimed.value) {
      if (checked) s.add(i.key); else s.delete(i.key);
    }
    selected.value = s;
  };
  // 全选当前筛选下的全部 (不只本页 10 条)。主要给扫描编号用:
  // 一次勾几百条, 后台拆批排队扫。
  const allFilteredSelected = computed(() =>
    filteredUnclaimed.value.length > 0 &&
    filteredUnclaimed.value.every((i) => selected.value.has(i.key))
  );
  const toggleAllFiltered = (checked) => {
    const s = new Set(selected.value);
    for (const i of filteredUnclaimed.value) {
      if (checked) s.add(i.key); else s.delete(i.key);
    }
    selected.value = s;
  };
  const bindSelected = () => {
    const targets = filteredUnclaimed.value.filter((i) => selected.value.has(i.key));
    if (!targets.length) return showError('先勾选要绑定的出品');
    let ok = 0;
    let noCode = 0;
    let noCond = 0;
    for (const issue of targets) {
      const f = formFor(issue);
      if (!f.code || !f.code.trim()) { noCode += 1; continue; }
      if (!f.condId) { noCond += 1; continue; }
      if (tryBind(issue)) ok += 1;
    }
    selected.value = new Set();
    const parts = [];
    if (noCode) parts.push('没填编号 ' + noCode + ' 条');
    if (noCond) parts.push('没选状况 ' + noCond + ' 条');
    if (parts.length) showError('已提交绑定 ' + ok + ' 条; 跳过: ' + parts.join(', '));
  };

  // 手动绑定 (粘贴链接)
  const manual = reactive({
    platform: 'mercari',
    itemUrl: '',
    code: '',
    condId: undefined,
    node_id: '',
    price: undefined,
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
      price: manual.price != null && Number(manual.price) > 0 ? Math.round(Number(manual.price)) : null,
      auto_restock: manual.autoRestock,
      auto_delist: manual.autoDelist,
    });
    manual.itemUrl = '';
    manual.price = undefined;
  };
</script>

<template>
  <div>
    <div class="toolbar">
      <a-select v-model:value="scanNode" style="width: 170px">
        <a-select-option value="">全部账号</a-select-option>
        <a-select-option v-for="n in nodes" :key="n._id" :value="n._id">{{ nodeLabel(n._id) }}</a-select-option>
      </a-select>
      <a-tooltip title="让所选账号的浏览器节点读取在售出品列表, 与记录对比: 没记录的列到下面待绑定, 记录说在售但平台没有的会标出来。选「全部账号」则每个节点都扫。">
        <a-button type="primary" @click="() => startHealthScan(scanNode)">扫描在售出品</a-button>
      </a-tooltip>
      <span class="hint">
        扫描会让所选账号的浏览器读取在售列表 (约 1 分钟)。
        <span v-if="updatedAt">上次扫描: {{ updatedAt }}</span>
      </span>
      <a-popconfirm
        v-if="updatedAt"
        :title="`清空全部扫描结果? 未绑定 ${unclaimed.length} 条、异常警告 ${missing.length + revived.length} 条、扫描编号结果 ${codeResultCount} 条将全部删除, 此操作不可逆, 需要时请重新扫描。已绑定的商品记录不受影响。`"
        ok-text="清空"
        cancel-text="取消"
        @confirm="confirmClearHealth"
      >
        <a-button danger>清空扫描结果</a-button>
      </a-popconfirm>
    </div>

    <a-divider orientation="left">未绑定的在售出品 ({{ filteredUnclaimed.length }}{{ nodeFilter ? ' / 共 ' + unclaimed.length : '' }})</a-divider>
    <div v-if="unclaimed.length" class="bulkbar">
      <a-select v-model:value="nodeFilter" style="width: 170px" size="small">
        <a-select-option value="">全部节点</a-select-option>
        <a-select-option v-for="n in nodes" :key="n._id" :value="n._id">{{ nodeLabel(n._id) }}</a-select-option>
      </a-select>
      <a-checkbox :checked="pageAllSelected" @change="(e) => togglePageAll(e.target.checked)">全选本页</a-checkbox>
      <a-checkbox :checked="allFilteredSelected" @change="(e) => toggleAllFiltered(e.target.checked)">全选全部 ({{ filteredUnclaimed.length }})</a-checkbox>
      <a-tooltip title="把勾选的出品按各自那行填的编号/状况一次性绑定成记录; 没填编号或状况的会跳过并计数。">
        <a-button type="primary" size="small" :disabled="!selected.size" @click="bindSelected">
          一键绑定选中 ({{ selected.size }})
        </a-button>
      </a-tooltip>
      <a-tooltip title="打开勾选出品的商品页, 从说明末尾的「商品番号:/管理番号:」提取编号, 并读取商品状态和价格, 自动填到各行里 (手填过的不覆盖)。勾多少扫多少, 后台按 50 条一批排队。">
        <a-button size="small" :disabled="!selected.size" @click="scanSelected">扫描编号</a-button>
      </a-tooltip>
      <span class="hint">每条用它自己那行填的编号/状况绑定; 编号或状况没填的会跳过。扫描编号从商品说明末尾的「商品番号:/管理番号:」提取, 全选后一次提交, 后台拆批排队扫。</span>
    </div>
    <a-empty v-if="!unclaimed.length" description="没有未绑定的出品。先点上面的扫描。" />
    <a-empty v-else-if="!filteredUnclaimed.length" description="这个节点没有未绑定的出品。" />
    <div v-for="issue in pagedUnclaimed" :key="issue.key" class="issue">
      <div class="issue-main">
        <a-checkbox
          :checked="selected.has(issue.key)"
          @change="(e) => toggleSelect(issue.key, e.target.checked)"
        />
        <a-tag :color="issue.platform === 'yahoo' ? 'gold' : 'cyan'">{{ platformName(issue.platform) }}</a-tag>
        <span class="node">{{ nodeLabel(issue.nodeId) }}</span>
        <a class="link" @click="openIssue(issue)">{{ issue.title || issue.listingId }}</a>
      </div>
      <div class="issue-form">
        <a-input
          v-model:value="formFor(issue).code"
          placeholder="编号 (与文档一致, 如 ZA3 鞋垫)"
          style="width: 220px"
        />
        <a-select
          v-model:value="formFor(issue).condId"
          placeholder="请选择状况"
          style="width: 150px"
          @change="formFor(issue).condAuto = false"
        >
          <a-select-option v-for="c in conditions" :key="c._id" :value="c._id">{{ c.name }}</a-select-option>
        </a-select>
        <a-tag v-if="formFor(issue).condAuto" color="blue">自动识别</a-tag>
        <span v-if="condHint(issue)" class="condhint">商品页状况: {{ condHint(issue) }}</span>
        <a-input-number
          v-model:value="formFor(issue).price"
          placeholder="价格 ¥"
          :min="1"
          style="width: 110px"
          @change="formFor(issue).priceFromTitle = false"
        />
        <a-tag v-if="formFor(issue).priceFromTitle" color="default">列表价</a-tag>
        <span class="sw">自动补货 <a-switch v-model:checked="formFor(issue).autoRestock" size="small" /></span>
        <span class="sw">自动下架 <a-switch v-model:checked="formFor(issue).autoDelist" size="small" /></span>
        <a-tooltip title="把这条在售出品登记成一条出品记录, 绑到左边填的编号+状况上; 之后它的卖出会被程序检测并扣文档库存。">
          <a-button type="primary" size="small" @click="bindIssue(issue)">绑定</a-button>
        </a-tooltip>
        <a-tooltip title="这条先不绑, 从列表里去掉 (不影响平台上的出品; 下次扫描还可能再出现)。">
          <a-button size="small" type="text" @click="dismissHealthIssue(issue.key)">忽略</a-button>
        </a-tooltip>
        <span v-if="scanNote(issue)" class="scannote">{{ scanNote(issue) }}</span>
        <span v-if="diagText(issue)" class="condhint">{{ diagText(issue) }}</span>
      </div>
    </div>
    <a-pagination
      v-if="filteredUnclaimed.length > PAGE_SIZE"
      v-model:current="unclaimedPage"
      :total="filteredUnclaimed.length"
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
      <a-input-number v-model:value="manual.price" placeholder="价格 ¥" :min="1" style="width: 110px" />
      <a-tooltip title="按上面填的链接/编号/状况/节点, 手动把一条已有出品登记成记录 (扫描没列出来的出品用这个补绑)。">
        <a-button type="primary" size="small" @click="bindManual">绑定</a-button>
      </a-tooltip>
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
.bulkbar {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 4px 0 8px;
}
.scannote {
  color: #d4380d;
  font-size: 12px;
}
.condhint {
  color: #8a919c;
  font-size: 12px;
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
