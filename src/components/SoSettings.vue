<script setup>
  // 设置: 腾讯文档连接 + 巡检间隔 + 状况字典管理。
  // 库存只能在文档里改, 这里没有任何库存设置项。
  import { computed, reactive, watch } from 'vue';
  import {
    soState, soSaveSettings, soSetCondMap, conditions, saveCondition, deleteConditionById,
    showError, urlClick,
  } from '../store';

  const TOKEN_PAGE_URL = 'https://docs.qq.com/open/auth/mcp.html';

  const form = reactive({
    token: '',
    clearToken: false,
    fileId: '',
    idField: '编号',
    nameField: '产品名称',
    sweepMinutes: 30,
  });
  const settings = computed(() => (soState.value && soState.value.settings) || null);
  watch(settings, (s) => {
    if (!s) return;
    form.fileId = s.fileId || '';
    form.idField = s.idField || '编号';
    form.nameField = s.nameField || '产品名称';
    form.sweepMinutes = s.sweepMinutes || 30;
  }, { immediate: true });

  const save = () => {
    if (!form.fileId.trim()) return showError('请填写文档 ID');
    soSaveSettings({
      token: form.token,
      clearToken: form.clearToken,
      fileId: form.fileId.trim(),
      idField: form.idField.trim() || '编号',
      nameField: form.nameField.trim() || '产品名称',
      sweepMinutes: Number(form.sweepMinutes) || 30,
    });
    form.token = '';
    form.clearToken = false;
  };

  // 平台状况识别映射 (按平台分开): 左边是商品页的状况标签,
  // 右边选一个状况名, 绑定时自动预填 (可改)。'' = 不自动填。
  const COND_PLATFORMS = [
    { key: 'mercari', name: '煤炉 (Mercari)' },
    { key: 'yahoo', name: '雅虎 (Yahoo)' },
  ];
  const condLabels = computed(() => (soState.value && soState.value.condLabels) || {});
  const condMapForm = reactive({});
  const condKey = (p, label) => p + '|' + label;
  watch(
    () => soState.value && soState.value.condMap,
    (m) => {
      if (!m) return;
      for (const p of COND_PLATFORMS) {
        for (const label of condLabels.value[p.key] || []) {
          const k = condKey(p.key, label);
          if (!(k in condMapForm)) condMapForm[k] = (m[p.key] && m[p.key][label]) || '';
        }
      }
    },
    { immediate: true }
  );
  const saveCondMap = () => {
    const map = {};
    for (const p of COND_PLATFORMS) {
      map[p.key] = {};
      for (const label of condLabels.value[p.key] || []) {
        map[p.key][label] = condMapForm[condKey(p.key, label)] || '';
      }
    }
    soSetCondMap(map);
  };

  const newCondName = reactive({ value: '' });
  const addCondition = () => {
    const name = newCondName.value.trim();
    if (!name) return showError('请填写状况名');
    saveCondition({ name });
    newCondName.value = '';
  };
  const rename = (c) => {
    saveCondition({ id: c._id, name: c.name });
  };
</script>

<template>
  <div class="wrap">
    <a-form layout="vertical" style="max-width: 560px">
      <a-form-item label="腾讯文档 Token">
        <a-input-password
          v-model:value="form.token"
          :placeholder="settings && settings.tokenSet ? '已设置 (留空 = 不改)' : '粘贴你的腾讯文档 MCP Token'"
        />
        <a style="display: inline-block; margin-top: 4px" @click.prevent="urlClick(TOKEN_PAGE_URL)">
          去腾讯文档获取 Token →
        </a>
        <div class="hint">
          打开后用文档所属的账号登录腾讯文档，在页面里生成 MCP Token 再粘贴回来。
          Token 只保存在本机, 不会上传到任何地方。
        </div>
        <a-checkbox v-model:checked="form.clearToken">清除已保存的 Token</a-checkbox>
      </a-form-item>

      <a-form-item label="文档 ID">
        <a-input v-model:value="form.fileId" placeholder="腾讯文档的 file_id (库存总表)" />
      </a-form-item>

      <a-form-item label="编号字段名">
        <a-input v-model:value="form.idField" />
        <div class="hint">文档里编号所在列的标题。编号定死不改名, 改编号 = 当新商品。</div>
      </a-form-item>

      <a-form-item label="名称字段名">
        <a-input v-model:value="form.nameField" />
      </a-form-item>

      <a-form-item label="巡检间隔 (分钟)">
        <a-input-number v-model:value="form.sweepMinutes" :min="5" :max="1440" style="width: 160px" />
        <div class="hint">巡检会把文档库存和在售数对账, 并重试失败的卖出扣减。</div>
      </a-form-item>

      <a-button type="primary" @click="save">保存设置</a-button>
    </a-form>

    <a-divider orientation="left">平台状况识别</a-divider>
    <div class="hint" style="margin-bottom: 8px; max-width: 560px">
      绑定出品时, 程序会读商品页标注的状况 (扫描编号时顺带读到), 按下表自动预填状况, 预填后仍可手改。
      「没说明书」「只有本体」这类是配件情况, 从平台成色标签看不出来, 不会自动填。
    </div>
    <template v-for="p in COND_PLATFORMS" :key="p.key">
      <div style="font-weight: 600; margin: 10px 0 6px">{{ p.name }}</div>
      <div v-for="label in condLabels[p.key] || []" :key="p.key + label" class="cond-row">
        <span style="width: 200px">{{ label }}</span>
        <span>→</span>
        <a-select v-model:value="condMapForm[condKey(p.key, label)]" style="width: 200px" placeholder="不自动填">
          <a-select-option value="">不自动填</a-select-option>
          <a-select-option v-for="c in conditions" :key="c._id" :value="c.name">{{ c.name }}</a-select-option>
        </a-select>
      </div>
    </template>
    <a-button size="small" type="primary" @click="saveCondMap">保存映射</a-button>

    <a-divider orientation="left">状况字典</a-divider>
    <div class="hint" style="margin-bottom: 8px">
      状况与文档的列按 field_id 对应: 文档里改列名会自动跟随; 新加的列要先到「待处理」确认。
      这里改名只改程序里的显示名 (文档列名不会跟着变, 改名后靠 field_id 认)。
    </div>
    <div v-for="c in conditions" :key="c._id" class="cond-row">
      <a-input v-model:value="c.name" style="width: 220px" @pressEnter="rename(c)" />
      <a-button size="small" @click="rename(c)">改名</a-button>
      <a-popconfirm
        title="删除这个状况? 有出品记录的状况删不掉。"
        ok-text="删除"
        cancel-text="取消"
        @confirm="deleteConditionById(c._id)"
      >
        <a-button size="small" type="text" danger>删除</a-button>
      </a-popconfirm>
    </div>
    <div class="cond-row">
      <a-input v-model:value="newCondName.value" placeholder="新状况名 (要与文档列名一致)" style="width: 220px" @pressEnter="addCondition" />
      <a-button size="small" type="primary" @click="addCondition">添加状况</a-button>
    </div>
  </div>
</template>

<style lang="less" scoped>
.wrap {
  padding: 10px 0;
}
.hint {
  color: #8a919c;
  font-size: 12px;
  margin-top: 4px;
}
.cond-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}
</style>
