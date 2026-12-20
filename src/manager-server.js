// manager-server.js
// 出品管理プログラム（Electron メインプロセス）から FurimaCopy 拡張へ
// 「自動出品タスク」を渡すための localhost 専用 HTTP サーバ。
//
// 設計:
//   - 127.0.0.1 のみにバインドし、全リクエストに共有トークン（x-fc-token）を要求する。
//   - 依存ライブラリなし（Node 標準の http のみ）なので、Electron 本体が無くても
//     単体で起動してテストできる。
//   - タスクはメモリ上のキューで管理し、生成/結果のたびにコールバックで
//     呼び出し側（NeDB への永続化など）へ通知する。
//
// API:
//   GET  /api/ping                 疎通確認
//   GET  /api/tasks?status=pending 未実行タスク一覧（拡張がポーリングする）
//   ping / tasks の応答には extVersion（配置済みの同梱拡張の版、v0.2.18）が
//   載る。拡張は自版より新しければ空き時間に自己再読み込みする（v0.12.30）。
//   POST /api/tasks                タスク作成（プログラムの UI から）
//   POST /api/tasks/:id/claim      拡張が実行開始を宣言（二重実行防止）
//   POST /api/tasks/:id/result     拡張が結果を報告 { ok, listingUrl?, message? }
//   POST /api/tasks/:id/release    拡張が claim 済みタスクをキューへ返す
//   POST /api/claims               所有権の自己申告（認領） { platform, listingId, taskId? }
//   GET  /api/image?path=<abs>     ローカル画像ファイルを拡張へ配信
//
// ノード（v0.2.0）:
//   拡張は各リクエストに x-fc-node ヘッダで自動生成ノード ID を付ける。
//   タスクの node_id がそのノード専用なら、そのノードにしか見えない。
//   node_id が空のタスクは「既定プール」で、名前未登録のノードと
//   ヘッダなし（旧拡張）にだけ見える。node_id '*' は全ノード宛（所有権確認用）。
//
// タスクの形:
//   { id, product_no, platform: "mercari"|"paypay"|"rakuma"|"yahoo",
//     type: "listing"|"relist",
//     title, description, price, conditionText, categoryText, shippingText,
//     images: [絶対パス...], autoSubmit: boolean,
//     status: "pending"|"running"|"done"|"failed",
//     result: { ok, listingUrl, message, at } | null, createdAt }
//   type="relist" のときは itemUrl（参照商品の URL）が必須で、拡張はその
//   商品ページをブラウザでコピーして再出品する（ローカル画像は使わない）。
//   title は参照 URL で代用する。
"use strict";

const http = require("http");
const fs = require("fs");
const path = require("path");

const MIME = {
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".png": "image/png",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

function createManagerServer(options) {
  const opts = options || {};
  const port = opts.port || 17342;
  const token = opts.token || "";
  // 同時に実行できるノード数の上限 (v0.1.62)。1 台の PC で多数の
  // プロファイルが一斉にページを開くと負荷で時序敏感な手順が崩れる
  // ため、claim 側で同時実行ノード数を絞る。0 以下は無制限。
  const maxConcurrentNodes =
    opts.maxConcurrentNodes != null ? Number(opts.maxConcurrentNodes) : 4;
  const imageRoots = (opts.imageRoots || []).map((r) => path.resolve(r));
  const onTaskCreated = typeof opts.onTaskCreated === "function" ? opts.onTaskCreated : null;
  const onTaskResult = typeof opts.onTaskResult === "function" ? opts.onTaskResult : null;
  const onSaleReported = typeof opts.onSaleReported === "function" ? opts.onSaleReported : null;
  const onNodeSeen = typeof opts.onNodeSeen === "function" ? opts.onNodeSeen : null;
  const getNodeInfo = typeof opts.getNodeInfo === "function" ? opts.getNodeInfo : null;
  const onOwnershipClaim = typeof opts.onOwnershipClaim === "function" ? opts.onOwnershipClaim : null;
  const onTaskReleased = typeof opts.onTaskReleased === "function" ? opts.onTaskReleased : null;
  const getExtVersion = typeof opts.getExtVersion === "function" ? opts.getExtVersion : null;
  const extVersion = () => {
    try {
      return getExtVersion ? getExtVersion() : null;
    } catch (e) {
      return null;
    }
  };

  const tasks = new Map();
  const taskImagePaths = new Set();
  let seq = 0;

  // 绑定体检スキャン結果の整形。上限を設けて巨大な body を防ぐ。
  function sanitizeScan(scan) {
    if (!scan || !Array.isArray(scan.items)) return null;
    const items = [];
    for (const it of scan.items.slice(0, 3000)) {
      const id = it && it.id != null ? String(it.id).slice(0, 64) : "";
      if (!id) continue;
      // price は v0.1.29 で拡張が一覧行から拾うようになった値。ここで
      // 落とすと绑定画面まで届かない (sanitizeCodeScan と同じ轍)。
      const price =
        it.price != null && Number.isFinite(Number(it.price)) && Number(it.price) > 0
          ? Math.round(Number(it.price))
          : null;
      items.push({ id, title: it.title != null ? String(it.title).slice(0, 300) : "", price });
    }
    return { complete: !!scan.complete, items };
  }

  // 扫描编号タスク結果の整形。各商品の説明テキスト (複数ソース) を
  // 件数・長さに上限を付けて保持する。番号の抽出はメイン側で行う。
  function sanitizeCodeScan(codeScan) {
    if (!codeScan || !Array.isArray(codeScan.results)) return null;
    const results = [];
    for (const r of codeScan.results.slice(0, 60)) {
      const listingId = r && r.listingId != null ? String(r.listingId).slice(0, 64) : "";
      if (!listingId) continue;
      const texts = Array.isArray(r.texts)
        ? r.texts.slice(0, 4).map((t) => String(t || "").slice(0, 9000))
        : [];
      const condition = r.condition != null ? String(r.condition).slice(0, 120) : null;
      // price (v0.1.19〜) と diag (v0.1.22〜) は拡張が送っているのに、
      // この整形が長らく {listingId, texts, condition} だけに絞って
      // いたため、商品页价格も診断もここで落ち続けていた (2026-12-02
      // 実データで発覚)。落とさず通す。
      const price =
        r.price != null && Number.isFinite(Number(r.price)) && Number(r.price) > 0
          ? Math.round(Number(r.price))
          : null;
      let diag = null;
      if (r.diag && typeof r.diag === "object") {
        diag = {
          desc: Number.isFinite(Number(r.diag.desc)) ? Number(r.diag.desc) : 0,
          cond: r.diag.cond != null ? String(r.diag.cond).slice(0, 24) : "",
          condLine: r.diag.condLine != null ? String(r.diag.condLine).slice(0, 60) : "",
          price: r.diag.price != null ? String(r.diag.price).slice(0, 24) : "",
          nd: !!r.diag.nd,
          cands: Number.isFinite(Number(r.diag.cands)) ? Number(r.diag.cands) : 0,
        };
      }
      results.push({ listingId, texts, condition, price, diag });
    }
    return { results };
  }

  // タスクを 1 件作る（HTTP の POST と、Electron メインプロセス内からの
  // 直接作成の両方から使う）。タスクに載った画像パスは配信許可リストに入る。
  function addTask(body) {
    if (!body || !body.platform) {
      throw new Error("platform is required");
    }
    const type =
      body.type === "relist" ? "relist"
      : body.type === "verify" ? "verify"
      : body.type === "delist" ? "delist"
      : body.type === "resume" ? "resume"
      : body.type === "manual-delist" ? "manual-delist"
      : body.type === "healthscan" ? "healthscan"
      : body.type === "codescan" ? "codescan"
      : body.type === "price" ? "price"
      : "listing";
    if ((type === "relist" || type === "verify" || type === "delist" || type === "resume") && !body.itemUrl) {
      throw new Error("itemUrl is required for relist/verify/delist/resume tasks");
    }
    if (type === "listing" && !body.title) {
      throw new Error("title is required");
    }
    seq += 1;
    const task = {
      id: "task-" + Date.now() + "-" + seq,
      product_no: body.product_no || null,
      platform: body.platform,
      type,
      trigger: body.trigger || "manual",
      // v0.2.0: 出品レコードとの紐付けと、担当ノード。
      // node_id: '' = 既定プール / '*' = 全ノード（所有権確認）/ それ以外は専用。
      condition_id: body.condition_id || null,
      listing_id: body.listing_id || null,
      node_id: body.node_id != null ? String(body.node_id) : "",
      attemptedBy: [],
      claimedBy: null,
      itemUrl:
        type === "relist" || type === "verify" || type === "delist" || type === "resume" || type === "manual-delist" || type === "price"
          ? body.itemUrl
            ? String(body.itemUrl)
            : null
          : null,
      // 改价タスク専用: 新価格。
      newPrice: type === "price" && body.newPrice != null ? Number(body.newPrice) : null,
      manualReason: body.manualReason ? String(body.manualReason) : null,
      title: body.title
        ? String(body.title)
        : type === "relist"
          ? String(body.itemUrl)
          : type === "healthscan"
            ? "绑定体检"
            : type === "codescan"
              ? "扫描编号"
              : type === "price"
                ? "改价"
                : "",
      description: body.description || "",
      price: body.price != null ? Number(body.price) : null,
      conditionText: body.conditionText || null,
      categoryText: body.categoryText || null,
      shippingText: body.shippingText || null,
      images: Array.isArray(body.images) ? body.images.map(String) : [],
      // 扫描编号タスク専用: 開く商品ページの一覧 (最大 50 件)。
      items:
        type === "codescan" && Array.isArray(body.items)
          ? body.items
              .slice(0, 50)
              .map((i) => ({
                listingId: String((i && i.listingId) || ""),
                url: String((i && i.url) || ""),
              }))
              .filter((i) => i.listingId && i.url)
          : [],
      autoSubmit: !!body.autoSubmit,
      // 別アカウントへのコピー出品タスク (上架到其他账号)。Yahoo では
      // システムの再出品ではなくコピー経路で実行するための印。
      copyMode: !!body.copyMode,
      status: "pending",
      result: null,
      createdAt: new Date().toISOString(),
    };
    tasks.set(task.id, task);
    task.images.forEach((p) => taskImagePaths.add(path.resolve(p)));
    if (onTaskCreated) onTaskCreated(task);
    return task;
  }

  function sendJson(res, code, obj) {
    const body = JSON.stringify(obj);
    res.writeHead(code, {
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": Buffer.byteLength(body),
    });
    res.end(body);
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on("data", (c) => {
        size += c.length;
        if (size > 2 * 1024 * 1024) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(c);
      });
      req.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        if (!text) return resolve({});
        try {
          resolve(JSON.parse(text));
        } catch (e) {
          reject(new Error("invalid json"));
        }
      });
      req.on("error", reject);
    });
  }

  function isImageAllowed(absPath) {
    const ext = path.extname(absPath).toLowerCase();
    if (!MIME[ext]) return false;
    if (taskImagePaths.has(absPath)) return true;
    if (!imageRoots.length) return true;
    return imageRoots.some(
      (root) => absPath === root || absPath.startsWith(root + path.sep)
    );
  }

  // リクエスト元ノード（x-fc-node）から見て、そのタスクが対象かどうか。
  // nodeId が null（ヘッダなし＝旧拡張）は既定プール扱い。
  function nodeInfoOf(nodeId) {
    if (!nodeId) return null;
    try {
      return getNodeInfo ? getNodeInfo(nodeId) : null;
    } catch (e) {
      return null;
    }
  }
  function isNamedNode(nodeId) {
    const info = nodeInfoOf(nodeId);
    return !!(info && info.name);
  }
  function taskVisibleTo(task, nodeId) {
    if (task.node_id === "*") {
      // 所有権確認は全ノード宛。ただし既に試したノードには二度出さない。
      return !(task.attemptedBy || []).includes(nodeId);
    }
    if (task.node_id) return task.node_id === nodeId;
    // 既定プール: 名前付きノードには見せない（担当分離を守る）。
    return !isNamedNode(nodeId);
  }
  function nodePayload(nodeId) {
    if (!nodeId) return null;
    const info = nodeInfoOf(nodeId);
    return { id: nodeId, name: info ? info.name || null : null };
  }

  // 陳旧 running タスクの回收 (v0.1.62)。拡張の service worker と
  // ブラウザが一緒に死ぬと running のまま結果が来ない。ノード忙碌
  // ガードと組み合わさるとそのノードが永久に詰まるため、種別ごとの
  // 実行上限を超えた running は失敗として回收する。pending へは
  // 戻さない (relist は実際に提交済みの可能性があり、戻すと重複
  // 上架になる。提交済みなら健康巡检の未認領一覧が拾って結び直す)。
  // verify は claim で running にならないので対象外。
  function staleThresholdMs(task) {
    const MIN = 60 * 1000;
    switch (task.type) {
      case "relist":
      case "listing":
        return (task.platform === "yahoo" ? 15 : 10) * MIN;
      case "price":
      case "delist":
      case "manual-delist":
      case "resume":
        return 10 * MIN;
      case "healthscan":
        return 15 * MIN;
      case "codescan": {
        const n = Array.isArray(task.items) ? task.items.length : 0;
        return Math.min(3 * MIN + 40 * 1000 * n, 40 * MIN);
      }
      default:
        return 15 * MIN;
    }
  }
  function reapStaleRunning() {
    const now = Date.now();
    for (const task of tasks.values()) {
      if (task.status !== "running") continue;
      const basis = Date.parse(task.claimedAt || task.createdAt || "");
      const stale = !Number.isFinite(basis) || now - basis > staleThresholdMs(task);
      if (!stale) continue;
      const executedBy = task.claimedBy || null;
      task.status = "failed";
      task.claimedBy = null;
      task.claimedAt = null;
      task.result = {
        ok: false,
        listingUrl: null,
        message:
          "実行がタイムアウトしました（陳旧タスクを回收）。ブラウザ側で実際に完了していた場合は、健康巡检の未認領一覧から結び直してください。",
        at: new Date().toISOString(),
        executedBy,
      };
      if (onTaskResult) {
        try {
          onTaskResult(task);
        } catch (e) { /* 回收自体は止めない */ }
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const pathname = url.pathname;

      if (token && req.headers["x-fc-token"] !== token) {
        return sendJson(res, 401, { ok: false, error: "unauthorized" });
      }

      const reqNodeId = req.headers["x-fc-node"] ? String(req.headers["x-fc-node"]) : null;
      if (reqNodeId && onNodeSeen) {
        try {
          onNodeSeen(reqNodeId);
        } catch (e) { /* 登録簿の更新失敗で本体を止めない */ }
      }

      if (req.method === "GET" && pathname === "/api/ping") {
        return sendJson(res, 200, { ok: true, app: "selling-goods-manager", version: 2, extVersion: extVersion(), node: nodePayload(reqNodeId) });
      }

      if (req.method === "GET" && pathname === "/api/tasks") {
        // 拡張の毎分ポーリングが回收の駆動になる (claim が来ない
        // 状況でも陳旧 running が残り続けない)。
        reapStaleRunning();
        const status = url.searchParams.get("status");
        let list = Array.from(tasks.values()).filter(
          (t) => !status || t.status === status
        );
        if (!status || status === "pending") {
          list = list.filter((t) => taskVisibleTo(t, reqNodeId));
        }
        return sendJson(res, 200, { ok: true, tasks: list, extVersion: extVersion(), node: nodePayload(reqNodeId) });
      }

      if (req.method === "POST" && pathname === "/api/tasks") {
        const body = await readBody(req);
        try {
          const task = addTask(body);
          return sendJson(res, 201, { ok: true, task });
        } catch (e) {
          return sendJson(res, 400, { ok: false, error: String((e && e.message) || e) });
        }
      }

      const claimMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/claim$/);
      if (req.method === "POST" && claimMatch) {
        reapStaleRunning();
        const task = tasks.get(decodeURIComponent(claimMatch[1]));
        if (!task) return sendJson(res, 404, { ok: false, error: "task not found" });
        if (task.status !== "pending") {
          return sendJson(res, 409, { ok: false, error: "task already " + task.status, code: "task-not-pending" });
        }
        if (!taskVisibleTo(task, reqNodeId)) {
          return sendJson(res, 403, { ok: false, error: "task is assigned to another node" });
        }
        if (task.type === "verify") {
          // 所有権確認は複数ノードが試すものなので、claim でロックしない。
          // ノード忙碌・同時実行上限のガードも掛けない (試探は設計)。
          return sendJson(res, 200, { ok: true, task });
        }
        // ノード忙碌ガード (v0.1.62): 同一ノードが同時に 2 件を
        // 実行すると単槽の共有状態 (copyData 等) が競合する。拡張側
        // の直列化は service worker のメモリ上のフラグだけに頼って
        // いたため、ここで永続的に直列化する。409 は拡張側で静かに
        // 次回へ回す (タスクは pending のまま)。
        const runningNodes = new Set();
        let nodeBusy = false;
        for (const t of tasks.values()) {
          if (t.status !== "running") continue;
          runningNodes.add(t.claimedBy || null);
          if ((t.claimedBy || null) === (reqNodeId || null)) nodeBusy = true;
        }
        if (nodeBusy) {
          return sendJson(res, 409, { ok: false, error: "node already has a running task", code: "node-busy" });
        }
        if (
          maxConcurrentNodes > 0 &&
          runningNodes.size >= maxConcurrentNodes &&
          !runningNodes.has(reqNodeId || null)
        ) {
          return sendJson(res, 409, { ok: false, error: "concurrency limit reached", code: "concurrency-limit" });
        }
        task.status = "running";
        task.claimedBy = reqNodeId;
        task.claimedAt = new Date().toISOString();
        return sendJson(res, 200, { ok: true, task });
      }

      const releaseMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/release$/);
      if (req.method === "POST" && releaseMatch) {
        const task = tasks.get(decodeURIComponent(releaseMatch[1]));
        if (!task) return sendJson(res, 404, { ok: false, error: "task not found" });
        const body = await readBody(req);
        if (task.status !== "running") {
          return sendJson(res, 409, { ok: false, error: "task is not running" });
        }
        if (task.claimedBy && reqNodeId && task.claimedBy !== reqNodeId) {
          return sendJson(res, 403, { ok: false, error: "task is claimed by another node" });
        }
        // 担当ノード自身が「所有権なし」で返却し続けるレコード紐付き
        // 再出品タスクは、他ノードが引き継ぐこともできない。このままだと
        // 実行中⇔実行待ちを永遠に往復するため、3 回目の返却で失敗にする。
        const ownNodeNotOwner =
          task.type === "relist" &&
          task.node_id &&
          task.node_id !== "*" &&
          reqNodeId &&
          task.node_id === reqNodeId &&
          (body.reason || null) === "not-owner";
        if (ownNodeNotOwner) {
          task.notOwnerReleases = (task.notOwnerReleases || 0) + 1;
        }
        task.releaseNote = {
          by: reqNodeId,
          reason: body.reason || null,
          at: new Date().toISOString(),
        };
        if (ownNodeNotOwner && task.notOwnerReleases >= 3) {
          task.status = "failed";
          task.claimedBy = null;
          task.claimedAt = null;
          task.result = {
            ok: false,
            listingUrl: null,
            message:
              "担当ノードが「所有権なし」で返却を繰り返したため失敗にしました。再出品ページが操作できない状態です（すでに再出品済み・落札済みなど）。",
            at: new Date().toISOString(),
            executedBy: reqNodeId,
          };
          if (onTaskResult) onTaskResult(task);
          return sendJson(res, 200, { ok: true, task, gaveUp: true });
        }
        task.status = "pending";
        task.claimedBy = null;
        task.claimedAt = null;
        if (onTaskReleased) onTaskReleased(task);
        return sendJson(res, 200, { ok: true, task });
      }

      if (req.method === "POST" && pathname === "/api/claims") {
        const body = await readBody(req);
        const platform = body.platform === "yahoo" ? "yahoo" : "mercari";
        const listingId = body.listingId
          ? String(body.listingId).trim()
          : platform === "yahoo"
            ? String(body.listingUrl || "").match(/\/jp\/auction\/([a-zA-Z]?[0-9]+)/)?.[1] || null
            : String(body.listingUrl || "").match(/\/item\/(m[A-Za-z0-9]+)/)?.[1] || null;
        if (!listingId) {
          return sendJson(res, 400, { ok: false, error: "listingId or listingUrl is required" });
        }
        const linkedTask = body.taskId ? tasks.get(String(body.taskId)) : null;
        const claimResult = onOwnershipClaim
          ? await onOwnershipClaim({
              nodeId: reqNodeId,
              platform,
              listingId,
              taskId: body.taskId || null,
              // 陳腐化ガード用: 確認タスクの作成時刻。ハンドラ側で
              // レコードの state_at と比べ、タスク作成後に状態が変わって
              // いたら古い探査結果で上書きしない。
              taskCreatedAt: linkedTask ? linkedTask.createdAt || null : null,
            })
          : { ok: false, assigned: false };
        // 紐付く所有権確認タスクがあれば完了にする。
        if (claimResult && claimResult.assigned && body.taskId) {
          const task = tasks.get(String(body.taskId));
          if (task && task.type === "verify" && task.status === "pending") {
            task.status = "done";
            task.result = {
              ok: true,
              listingUrl: task.itemUrl || null,
              message: "所有権を確認しました",
              at: new Date().toISOString(),
              executedBy: reqNodeId,
            };
            if (onTaskResult) onTaskResult(task);
          }
        }
        return sendJson(res, 200, Object.assign({ ok: true, listingId }, claimResult || {}));
      }

      const resultMatch = pathname.match(/^\/api\/tasks\/([^/]+)\/result$/);
      if (req.method === "POST" && resultMatch) {
        const task = tasks.get(decodeURIComponent(resultMatch[1]));
        if (!task) return sendJson(res, 404, { ok: false, error: "task not found" });
        const body = await readBody(req);
        // 所有権確認で「自分の商品ではない」と分かった場合は、タスクを
        // 失敗にせず、このノードには二度出さないようにして pending のまま残す。
        if (task.type === "verify" && body.notOwner) {
          task.attemptedBy = Array.from(new Set([...(task.attemptedBy || []), reqNodeId]));
          if (onTaskReleased) onTaskReleased(task);
          return sendJson(res, 200, { ok: true, task, notOwner: true });
        }
        // 結果ガード (v0.1.62): 実行中タスクの担当ノードからの結果
        // だけを受け付ける。陳旧回收後に遅れて届いた結果や、別
        // ノードの結果で確定済みタスクを上書きしない。verify は
        // claim で running にならないため、pending の間だけ受ける
        // (完了は /api/claims 側でも確定する)。
        if (task.type === "verify") {
          if (task.status !== "pending") {
            return sendJson(res, 409, { ok: false, error: "verify task already " + task.status, code: "result-guard" });
          }
        } else if (
          task.status !== "running" ||
          (task.claimedBy || null) !== (reqNodeId || null)
        ) {
          return sendJson(res, 409, { ok: false, error: "result rejected: task is not running for this node", code: "result-guard" });
        }
        task.result = {
          ok: !!body.ok,
          listingUrl: body.listingUrl || null,
          message: body.message || null,
          // 検証済み実価格 (v0.1.62)。拡張が商品ページ/編集ページで
          // 確認した値だけが載る。記録価格の書き戻しに使う。
          actualPrice:
            body.actualPrice != null &&
            Number.isFinite(Number(body.actualPrice)) &&
            Number(body.actualPrice) > 0
              ? Math.round(Number(body.actualPrice))
              : null,
          // 下架タスク専用: Yahoo で入札があり自動取消しを中止した印。
          hasBids: !!body.hasBids,
          // 下架タスク専用: Mercari は削除ではなく一時停止になった印
          // （ID を保持するため、レコード側の反映が変わる）。
          paused: !!body.paused,
          // 下架タスク専用: Yahoo で取消し後に出品終了分（落札者なし）
          // 一覧から行を削除できた印。レコードに closed_deleted として
          // 残し、補充はシステム再出品ではなくコピー出品に回す。
          closedDeleted: !!body.closedDeleted,
          // 绑定体检タスク専用: 在售リストの列挙結果 { complete, items }。
          scan: sanitizeScan(body.scan),
          // 扫描编号タスク専用: 商品ページの説明テキスト集。
          codeScan: sanitizeCodeScan(body.codeScan),
          at: new Date().toISOString(),
          executedBy: reqNodeId,
        };
        task.status = body.ok ? "done" : "failed";
        if (onTaskResult) onTaskResult(task);
        return sendJson(res, 200, { ok: true, task });
      }

      if (req.method === "POST" && pathname === "/api/sales/report") {
        const body = await readBody(req);
        const platform = body.platform === "yahoo" ? "yahoo" : "mercari";
        const itemId = body.itemId
          ? String(body.itemId).trim()
          : platform === "yahoo"
            ? String(body.listingUrl || "").match(/\/jp\/auction\/([a-zA-Z]?[0-9]+)/)?.[1] || null
            : String(body.listingUrl || "").match(/\/item\/(m[A-Za-z0-9]+)/)?.[1] || null;
        if (!itemId) {
          return sendJson(res, 400, { ok: false, error: "itemId or listingUrl is required" });
        }
        // 状態テキストの関門はプラットフォームごと:
        // Mercari は「発送をお願いします」、ヤフオクは発送を促す文言（「発送」を含む）。
        if (body.statusText) {
          const st = String(body.statusText);
          const passes = platform === "yahoo" ? st.includes("発送") : st.includes("発送をお願いします");
          if (!passes) {
            return sendJson(res, 200, { ok: true, ignored: true, itemId });
          }
        }
        const result = onSaleReported
          ? await onSaleReported(Object.assign({}, body, { itemId, platform, nodeId: reqNodeId }))
          : { ok: false, matched: false };
        return sendJson(res, 200, Object.assign({ ok: true, itemId }, result || {}));
      }

      if (req.method === "GET" && pathname === "/api/image") {
        const p = url.searchParams.get("path");
        if (!p) return sendJson(res, 400, { ok: false, error: "path is required" });
        const abs = path.resolve(p); // searchParams.get が既にデコード済み
        if (!isImageAllowed(abs)) {
          return sendJson(res, 403, { ok: false, error: "image not allowed" });
        }
        fs.readFile(abs, (err, data) => {
          if (err) return sendJson(res, 404, { ok: false, error: "image not found" });
          res.writeHead(200, {
            "Content-Type": MIME[path.extname(abs).toLowerCase()],
            "Content-Length": data.length,
          });
          res.end(data);
        });
        return;
      }

      return sendJson(res, 404, { ok: false, error: "not found" });
    } catch (e) {
      return sendJson(res, 500, { ok: false, error: String((e && e.message) || e) });
    }
  });

  // 永続化された pending タスクを起動時に復元する（id はそのまま使う）。
  function restore(task) {
    if (!task || !task.id) return null;
    tasks.set(task.id, task);
    (task.images || []).forEach((p) => taskImagePaths.add(path.resolve(p)));
    return task;
  }

  return {
    tasks,
    addTask,
    restore,
    listen(host) {
      const bindHost = host || "127.0.0.1";
      const isLoopback =
        bindHost === "127.0.0.1" || bindHost === "::1" || bindHost === "localhost";
      // LAN 公開時は token 必須 (v0.1.62)。token が空だと全リクエスト
      // の認証が素通りになるため、ループバック以外への bind を拒否する。
      if (!isLoopback && !token) {
        return Promise.reject(
          new Error("LAN listen requires a non-empty token")
        );
      }
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, bindHost, () => resolve({ port, host: bindHost }));
      });
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

module.exports = { createManagerServer };

// 単体テスト用: `node src/manager-server.js` で起動できる。
if (require.main === module) {
  const srv = createManagerServer({
    port: Number(process.env.FC_MANAGER_PORT || 17342),
    token: process.env.FC_MANAGER_TOKEN || "dev-token",
    imageRoots: [process.cwd()],
    onTaskCreated: (t) => console.log("[manager-server] task created:", t.id, t.platform, t.title),
    onTaskResult: (t) => console.log("[manager-server] task result:", t.id, t.status, t.result),
  });
  srv.listen().then(({ port }) => {
    console.log("[manager-server] listening on http://127.0.0.1:" + port);
  });
}
