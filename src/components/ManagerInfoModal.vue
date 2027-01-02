<script setup>
  import { ref, reactive, watch } from 'vue';
  import { mgrInfoFlag, mgrInfo, nodes, renameNode, deleteNodeById, saveExtDeployPaths, saveLanListen, nodeOnline, migrateNode } from '../store';

  const extPathsText = ref('');
  const syncExtDraft = () => {
    extPathsText.value = (mgrInfo.value.extPaths || []).join('\n')
  };
  watch(mgrInfo, syncExtDraft);
  const savePaths = () => {
    const arr = extPathsText.value.split('\n').map((s) => s.trim()).filter(Boolean);
    saveExtDeployPaths(arr);
  };

  const nodeDrafts = reactive({});
  watch(mgrInfoFlag, (open) => {
    if (open) {
      nodes.value.forEach((n) => { nodeDrafts[n._id] = n.name || '' })
    }
  });
  // 開いた後に現れたノードも空欄にならないよう、未登録の下書きだけ補う。
  watch(nodes, (list) => {
    list.forEach((n) => {
      if (!(n._id in nodeDrafts)) nodeDrafts[n._id] = n.name || ''
    })
  });
  const fmtSeen = (ts) => {
    if (!ts) return '—'
    const d = new Date(ts)
    return d.toLocaleString('ja-JP')
  };
  const delNodeTarget = ref(null);
  const confirmDeleteNode = () => {
    if (delNodeTarget.value) deleteNodeById(delNodeTarget.value)
    delNodeTarget.value = null
  };
  const migFrom = ref(null);
  const migTo = ref(null);
  const confirmMigrate = () => {
    if (migFrom.value && migTo.value) migrateNode(migFrom.value, migTo.value)
    migFrom.value = null
    migTo.value = null
  };
</script>

<template>
  <a-modal v-model:open="mgrInfoFlag" title="拡張機能との連携情報" :footer="null" width="640px">
    <a-descriptions bordered size="small" :column="1">
      <a-descriptions-item label="ポート">{{ mgrInfo.port }}</a-descriptions-item>
      <a-descriptions-item label="トークン"><span class="token">{{ mgrInfo.token }}</span></a-descriptions-item>
      <a-descriptions-item label="状態">{{ mgrInfo.running ? '起動中' : '未起動' }}<span v-if="mgrInfo.listenError" style="color:#cf1322">（{{ mgrInfo.listenError }}）</span></a-descriptions-item>
    </a-descriptions>
    <p class="mgr-note">拡張機能（フリマコピー）のポップアップ「出品管理プログラム連携」に、同じトークンを入力して有効にしてください。</p>

    <h4 class="nodes-title">局域网节点连接（LAN）</h4>
    <p class="mgr-note" style="margin: 0 0 8px;">开启后，同一局域网内其他电脑上的扩展可以连接本管理器作为节点（主机唯一连文档、唯一减库存，上架机只跑扩展）。开启后需重启管理器生效；首次开启时 Windows 防火墙弹窗请选择允许专用网络。所有请求仍需上面的トークン。</p>
    <div style="display: flex; gap: 8px; align-items: center;">
      <a-switch :checked="!!mgrInfo.lanListen" @change="(v) => saveLanListen(v)" />
      <span>{{ mgrInfo.lanActive ? 'LAN 已开启（监听中）' : 'LAN 未开启' }}</span>
    </div>
    <p v-if="mgrInfo.lanRestartRequired" class="mgr-note" style="color: #b45309;">设置已保存，重启管理器后生效。</p>
    <p v-if="mgrInfo.lanError" class="mgr-note" style="color: #dc2626;">{{ mgrInfo.lanError }}</p>
    <p v-if="mgrInfo.lanActive && (mgrInfo.lanAddresses || []).length" class="mgr-note">
      上架机扩展里填的连接地址：
      <span v-for="addr in mgrInfo.lanAddresses" :key="addr" class="token" style="margin-right: 10px;">http://{{ addr }}:{{ mgrInfo.port }}</span>
    </p>

    <h4 class="nodes-title">拡張機能の配置先</h4>
    <p class="mgr-note" style="margin: 0 0 8px;">同梱の拡張機能は、起動時に正規フォルダ（{{ mgrInfo.extCanonicalPath || '—' }}／配置済み v{{ mgrInfo.extVersion || '—' }}）へ自動配置されます。Chrome で読み込んでいるフォルダが別の場所にある場合は、1行に1つずつフルパスを書いて保存してください（保存すると即配置します）。空にすると正規フォルダのみへの配置になります。</p>
    <a-textarea v-model:value="extPathsText" :rows="3" placeholder="G:\project\furima-copy-extension" />
    <div style="margin-top: 8px; text-align: right;">
      <a-button size="small" type="primary" @click="savePaths">保存して配置</a-button>
    </div>

    <h4 class="nodes-title">ブラウザ（ノード）</h4>
    <p class="mgr-note" style="margin: 0 0 8px;">各 Chrome プロファイルが1つのノードです。名前はここでのみ登録します（重複不可）。名前を付けたノードは、そのノード宛のタスクだけを受け取ります。</p>
    <div v-for="n in nodes" :key="n._id" class="node-row">
      <a-input v-model:value="nodeDrafts[n._id]" :placeholder="'無名（' + String(n._id).slice(0, 6) + '）'" style="flex: 1" />
      <span class="node-seen"><i class="seen-dot" :class="{ off: !nodeOnline(n) }"></i>{{ nodeOnline(n) ? '在线' : '离线' }} · 最終確認：{{ fmtSeen(n.lastSeenAt) }}</span>
      <a-button size="small" @click="renameNode(n._id, nodeDrafts[n._id])">保存</a-button>
      <a-tooltip title="把这个节点名下的全部出品记录和待执行任务改绑到另一个节点。扩展重新配对后节点 ID 变了时用：迁完后旧节点就能删除。">
        <a-button size="small" @click="migFrom = n._id; migTo = null">迁移</a-button>
      </a-tooltip>
      <a-button size="small" danger @click="delNodeTarget = n._id">削除</a-button>
    </div>
    <div v-if="!nodes.length" style="color: #999;">接続したブラウザはまだありません。拡張機能が連携を有効にしてポーリングすると表示されます。</div>
  </a-modal>

  <a-modal :open="!!delNodeTarget" title="ノード削除確認" @ok="confirmDeleteNode" @cancel="delNodeTarget = null">
    <p>このノードを削除してよろしいですか。（レコードが割り当てられているノードは削除できません。先に「迁移」でレコードを別ノードへ移してください）</p>
  </a-modal>

  <a-modal :open="!!migFrom" title="节点迁移" @ok="confirmMigrate" @cancel="migFrom = null" :ok-button-props="{ disabled: !migTo }">
    <p>把该节点名下的<b>全部出品记录</b>和<b>待执行任务</b>改绑到目标节点。扩展重新配对后节点 ID 变了时用这个：迁完后旧节点没有记录，就可以删除了。</p>
    <a-select v-model:value="migTo" style="width: 100%" placeholder="选择目标节点">
      <a-select-option v-for="n in nodes.filter((x) => x._id !== migFrom)" :key="n._id" :value="n._id">
        {{ n.name || ('无名 (' + String(n._id).slice(0, 6) + ')') }}
      </a-select-option>
    </a-select>
  </a-modal>
</template>

<style lang="less" scoped>
.token {
  font-family: ui-monospace, Menlo, Consolas, monospace;
  word-break: break-all;
}
.mgr-note {
  margin: 12px 0 0;
  color: #5f6672;
  font-size: 12px;
}
.nodes-title {
  margin: 18px 0 4px;
  font-size: 13px;
  font-weight: 600;
}
.node-row {
  display: flex;
  gap: 8px;
  align-items: center;
  margin-bottom: 8px;
}
.node-seen {
  color: #8a919c;
  font-size: 12px;
  white-space: nowrap;
}
.seen-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #22c55e;
  margin-right: 5px;
}
.seen-dot.off {
  background: #dc2626;
}
</style>
