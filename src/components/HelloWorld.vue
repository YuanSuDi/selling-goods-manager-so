<script setup>
  // So 分支の画面シェル。商品管理は持たず、タブは
  // 出品记录 / 待绑定 / 待处理 / 设置 の 4 つだけ。
  // 库存の正本は腾讯文档 (so_state)、出品レコードの正本は inventory_meta。
  import { UnorderedListOutlined, ShopOutlined, LinkOutlined, FolderOpenOutlined, AppstoreOutlined, ScanOutlined, WarningOutlined, SettingOutlined, SyncOutlined } from '@ant-design/icons-vue';
  import { computed, ref } from 'vue';
  import {
    alertDisFlg, alertMsg, alertDisFlgHandleClose,
    successFlg, successMsg, activeTaskCount, openTaskModal, showManagerInfo,
    soPendingCount, healthIssueCount, soState, soSweepNow, fmtLocal,
    updaterState, checkForUpdates, quitAndInstallUpdate,
    nodes, nodeOnline, nodeAgoText,
  } from '../store';
  import SoRecords from './SoRecords.vue';
  import SoBind from './SoBind.vue';
  import SoPending from './SoPending.vue';
  import SoSettings from './SoSettings.vue';
  import ManagerInfoModal from './ManagerInfoModal.vue';
  import TaskManagerModal from './TaskManagerModal.vue';

  const activeKey = ref('records');
  const openUserDataFolder = () => window.ipcRenderer.send('open_user_data_folder');
  // 手动同步 = 立即巡检一轮: 文档库存和在售数对账 + 重试失败的卖出扣减。
  const sweeping = computed(() => !!(soState.value && soState.value.sweeping));
  const sweepTip = computed(() => {
    const last = soState.value && soState.value.lastSweep;
    if (!last || !last.at) return '立即和文档对一次账（库存/在售/扣减）';
    return '上次同步: ' + fmtLocal(last.at, true);
  });
  const updaterText = computed(() => {
    const s = updaterState.value;
    if (!s) return '';
    switch (s.status) {
      case 'checking': return '检查更新中…';
      case 'downloading': return `发现新版本 ${s.availableVersion}，下载中${s.percent != null ? ` ${s.percent}%` : '…'}`;
      case 'downloaded': return `新版本 ${s.availableVersion} 已下载`;
      case 'latest': return `已是最新版本 ${s.currentVersion}`;
      case 'error': return '检查更新失败';
      case 'dev': return '开发模式不检查更新';
      default: return s.currentVersion ? `当前版本 ${s.currentVersion}` : '';
    }
  });
</script>

<template>
  <div class="page">
    <header class="page-header">
      <div class="page-title">
        <ShopOutlined class="page-title-icon" />
        <div>
          <h1>商品管理 · So版</h1>
          <p>库存以腾讯文档为准 · 出品记录绑定文档行</p>
        </div>
      </div>
      <div class="header-actions">
        <span v-if="updaterText" class="updater-text">{{ updaterText }}</span>
        <a-button
          v-if="updaterState && updaterState.status === 'downloaded'"
          type="primary"
          @click="quitAndInstallUpdate"
        >
          重启安装新版本
        </a-button>
        <a-button
          v-else
          :loading="!!(updaterState && updaterState.status === 'checking')"
          @click="checkForUpdates"
        >
          <template #icon><SyncOutlined /></template>
          检查更新
        </a-button>
        <a-tooltip :title="sweepTip">
          <a-button type="primary" :loading="sweeping" @click="soSweepNow">
            <template #icon><SyncOutlined /></template>
            同步文档
          </a-button>
        </a-tooltip>
        <a-badge :count="activeTaskCount" size="small">
          <a-button @click="openTaskModal">
            <template #icon><UnorderedListOutlined /></template>
            出品任务
          </a-button>
        </a-badge>
        <a-button @click="showManagerInfo">
          <template #icon><LinkOutlined /></template>
          連携情報
        </a-button>
        <a-button @click="openUserDataFolder">
          <template #icon><FolderOpenOutlined /></template>
          用户数据位置
        </a-button>
      </div>
    </header>
    <div v-if="nodes.length" class="node-status-bar">
      <span class="nsb-label">浏览器节点:</span>
      <span v-for="n in nodes" :key="n._id" class="nsb-chip" :class="{ off: !nodeOnline(n) }">
        <i class="nsb-dot"></i>{{ n.name || ('无名 ' + String(n._id).slice(0, 6)) }}
        · {{ nodeOnline(n) ? '在线' : '离线 (' + nodeAgoText(n) + '没心跳)' }}
      </span>
    </div>

    <div class="page-body">
      <a-alert
        v-if="alertDisFlg"
        class="page-alert"
        :message="alertMsg"
        type="error"
        closable
        :after-close="alertDisFlgHandleClose"
        show-icon
      />
      <a-alert
        v-if="successFlg"
        class="page-alert"
        :message="successMsg"
        type="success"
        closable
        @close="successFlg = false"
        show-icon
      />

      <div class="card">
        <a-tabs v-model:activeKey="activeKey">
          <a-tab-pane key="records">
            <template #tab>
              <span><AppstoreOutlined /> 出品记录</span>
            </template>
            <SoRecords />
          </a-tab-pane>

          <a-tab-pane key="bind">
            <template #tab>
              <span>
                <ScanOutlined /> 待绑定
                <a-badge v-if="healthIssueCount" :count="healthIssueCount" size="small" />
              </span>
            </template>
            <SoBind />
          </a-tab-pane>

          <a-tab-pane key="pending">
            <template #tab>
              <span>
                <WarningOutlined /> 待处理
                <a-badge v-if="soPendingCount" :count="soPendingCount" size="small" />
              </span>
            </template>
            <SoPending />
          </a-tab-pane>

          <a-tab-pane key="settings">
            <template #tab>
              <span><SettingOutlined /> 设置</span>
            </template>
            <SoSettings />
          </a-tab-pane>
        </a-tabs>
      </div>
    </div>

    <ManagerInfoModal />
    <TaskManagerModal />
  </div>
</template>

<style lang="less" scoped>
.page {
  min-height: 100vh;
  background: #f4f5f7;
}
.page-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 24px;
  background: #fff;
  border-bottom: 1px solid #e8eaed;
}
.page-title {
  display: flex;
  align-items: center;
  gap: 12px;

  h1 {
    font-size: 17px;
    font-weight: 600;
    margin: 0;
    line-height: 1.3;
  }

  p {
    margin: 0;
    font-size: 12px;
    color: #8a919c;
  }
}
.page-title-icon {
  font-size: 24px;
  color: #2e6be6;
}
.node-status-bar {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px 14px;
  padding: 6px 24px;
  background: #fff;
  border-bottom: 1px solid #e8eaed;
  font-size: 12px;
  color: #374151;

  .nsb-label {
    color: #8a919c;
  }

  .nsb-chip {
    display: inline-flex;
    align-items: center;
    gap: 5px;

    .nsb-dot {
      width: 8px;
      height: 8px;
      border-radius: 50%;
      background: #22c55e;
      display: inline-block;
    }

    &.off {
      color: #dc2626;

      .nsb-dot {
        background: #dc2626;
      }
    }
  }
}
.page-body {
  padding: 16px 24px 24px;
}
.page-alert {
  margin-bottom: 12px;
}
.card {
  background: #fff;
  border-radius: 10px;
  box-shadow: 0 1px 3px rgba(16, 24, 40, 0.06);
  padding: 4px 16px 16px;
}
.header-actions {
  display: flex;
  align-items: center;
  gap: 10px;
}
.updater-text {
  color: #6b7280;
  font-size: 12px;
  white-space: nowrap;
}
</style>
