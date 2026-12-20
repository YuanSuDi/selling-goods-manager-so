// fillers/sell-yahoo.js
// Yahoo!オークション出品ページ（https://auctions.yahoo.co.jp/jp/show/submit）に、
// ステージング中のコピーデータをフォームへ入力する。
// 従来型の長いフォーム:
//   - タイトル / 開始価格 は自動入力（希望落札価格は手動）
//   - 説明欄はリッチテキストエディタで、実体が子 iframe 内にあることがあるため、
//     トップフレームで見つからなければ各 iframe に入力を依頼する（下記 message 連携）
//   - 画像は単体 input[type=file] が複数並ぶ形式 → lib/fill.js が 1 枚ずつ配る
//   - 商品の状態はネイティブ <select> のテキスト一致を試す
//   - 配送（方法・負担・発送元・日数）は、コピー元が Yahoo! で構造化データが
//     取れている場合に自動選択を試す（v0.12.6）
//   - カテゴリは選択ページ（topsubmit）へ遷移して自動選択する（v0.12.6）:
//     フォーム側で保留データを置いて「選択する」を押し、topsubmit 側の
//     ドライバがパスを選んで確定する。主ルートは「リストから選択する」の
//     ツリー逐次選択（v0.12.28 で導入、v0.12.31 で実 DOM に合わせて改修）。
//     キーワード検索＋完全一致はフォールバック（Yahoo! の検索索引に
//     載らないカテゴリがあり、確率で失敗するため主ルートにしない）
//   - 説明文は入力後に編集欄を読み戻し、文字数で検証してから OK とする
// 送信・出品ボタンは絶対に押さない。
(() => {
  "use strict";
  const FC = window.FurimaCopy;
  const FF = window.FurimaFill;
  if (!FC || !FF) return;

  const VERSION = chrome.runtime.getManifest().version;
  console.log("[FurimaCopy] yahoo sell filler active: v" + VERSION, location.href);

  // ---- カテゴリ選択ページ（topsubmit）での自動選択ドライバ -------------------
  // 出品フォームの「選択する」を押すと topsubmit へ遷移する。フォーム側が
  // 保留データ（fcYahooCategoryPending）を置いてから遷移してくるので、ここでは
  // キーワード検索で完全一致するカテゴリパスを選んで「このカテゴリに出品」を押す。
  // 保留データが無い（手動で開いた）場合は何もしない。
  const CATEGORY_PENDING_KEY = "fcYahooCategoryPending";

  function pickerNote(msg) {
    try {
      const d = document.createElement("div");
      d.style.cssText =
        "position:fixed;top:16px;right:16px;z-index:2147483647;background:#fff;color:#222;" +
        "border:1px solid #ddd;border-radius:10px;box-shadow:0 8px 28px rgba(0,0,0,0.28);" +
        "padding:12px 14px;font-size:13px;line-height:1.55;max-width:330px;";
      d.textContent = msg;
      document.body.appendChild(d);
    } catch (e) {
      /* 表示できなくても処理は止めない */
    }
  }

  async function runYahooCategoryPicker() {
    let pending = null;
    try {
      const res = await chrome.storage.local.get(CATEGORY_PENDING_KEY);
      pending = res[CATEGORY_PENDING_KEY] || null;
    } catch (e) {
      /* 読めなければ手動操作の邪魔をしない */
    }
    if (!pending || !Array.isArray(pending.segments) || !pending.segments.length) return;
    if (Date.now() - (pending.at || 0) > 10 * 60 * 1000) return; // 古い指示は無視
    const segments = pending.segments.map((s) => String(s).trim()).filter(Boolean);
    const leaf = segments[segments.length - 1];
    const savePending = async (patch) => {
      pending = Object.assign({}, pending, patch);
      try {
        await chrome.storage.local.set({ [CATEGORY_PENDING_KEY]: pending });
      } catch (e) {
        /* noop */
      }
    };
    const fail = async (msg) => {
      try {
        await chrome.storage.local.remove(CATEGORY_PENDING_KEY);
      } catch (e) {
        /* noop */
      }
      pickerNote("カテゴリの自動選択に失敗しました：" + msg + "（手動で選択してください）");
      console.warn("[FurimaCopy] yahoo category picker failed:", msg);
    };
    // 候補ラベルのパス文字列 → セグメント列。
    // 実ページの候補は「オークション > … > ケース（出品されている商品）」形式。
    const normSegs = (text) =>
      String(text || "")
        .replace(/（?出品されている商品）?/g, "")
        .split(">")
        .map((s) => s.trim())
        .filter(Boolean)
        .filter((s) => s !== "オークション" && s !== "オークショントップ");
    const findHit = () => {
      for (const lab of Array.from(document.querySelectorAll("label"))) {
        const segs = normSegs(lab.textContent);
        if (
          segs.length === segments.length &&
          segs.every((s, i) => s === segments[i])
        ) {
          const radio =
            lab.querySelector('input[type="radio"]') ||
            (lab.htmlFor ? document.getElementById(lab.htmlFor) : null);
          if (radio) return { lab, radio };
        }
      }
      return null;
    };
    const hasResults = () =>
      Array.from(document.querySelectorAll("label")).some((lab) =>
        lab.querySelector('input[type="radio"]')
      );
    const labelsSignature = () =>
      Array.from(document.querySelectorAll("label"))
        .map((lab) => FF.normalizeText(lab.textContent || ""))
        .join("|")
        .slice(0, 400);
    // 「このカテゴリに出品」の探索（v0.12.32 で拡張）。このページは
    // タブもツリー行も全部 <a href="javascript:void(0)"> で作られており、
    // 確定ボタンも button/input ではなくリンク等の可能性がある。
    // v0.12.31 までは button/input しか探しておらず、葉まで辿れても
    // ボタンが見つからず押せなかった。文言はページ内で一意なので、
    // 可視要素全般から完全一致で探してよい。
    const findConfirmButton = () => {
      const els = Array.from(
        document.querySelectorAll(
          'a, button, input[type="submit"], input[type="button"], [role="button"], div, span'
        )
      ).filter((b) => {
        if (!FF.isVisible(b) || b.disabled) return false;
        const t = FF.normalizeText(b.textContent || b.value || "");
        return t === "このカテゴリに出品";
      });
      // 子要素（span 等）より操作要素そのものを優先する
      const direct = els.find((b) =>
        /^(A|BUTTON|INPUT)$/.test(b.tagName) || b.getAttribute("role") === "button"
      );
      return direct || els[0] || null;
    };
    const clickConfirmButton = async () => {
      const confirmBtn = await FF.waitFor(findConfirmButton, 6000, 250);
      if (!confirmBtn) return false;
      realClick(confirmBtn);
      // 押せていればボタンは消える（フォームへ戻る）。残っていたら
      // ネイティブ click でもう一度だけ試す。最終判定はフォーム側の
      // 照合に委ねる（従来どおり）。
      const gone = await FF.waitFor(
        () => (findConfirmButton() ? null : true),
        3000,
        250
      );
      if (!gone) {
        try { confirmBtn.click(); } catch (e) { /* フォーム側で検証する */ }
      }
      return true;
    };
    const selectHit = async (hit) => {
      FF.clickLikeUser(hit.lab);
      if (!hit.radio.checked) {
        try { hit.radio.click(); } catch (e) { /* 下で検証する */ }
      }
      if (!hit.radio.checked) return fail("カテゴリのラジオを選択できませんでした");
      if (!(await clickConfirmButton())) {
        return fail("確定ボタン（このカテゴリに出品）が見つかりませんでした");
      }
      // 成功時は保留データを残す。フォーム側が実際の選択と照合して消す。
    };
    // ---- 主ルート: 「リストから選択する」のツリーをパス通り辿る（v0.12.28） ----
    // 実測（2026-11-22）: 左→右に列が増える逐次展開 UI。葉を押すと
    // 「このカテゴリに出品」が出る。v0.12.31 で実 DOM に合わせて改修:
    // 行は <a>、座標付きクリック、成否は次列の出現で判定（詳細は下記）。
    // キーワード検索は Yahoo! 側の索引に載らないカテゴリがあり確率で失敗
    // するため、ツリーを主ルート、検索をフォールバックにする。
    // 行の実測（2026-11-22 夜、詰まったページの実 DOM 確認）:
    //   - 行は <a href="javascript:void(0)"> で、text は名前そのもの。
    //     「>」は CSS 等の別要素で text には入らない。「@」は text に含まれる。
    //   - 一部の行は同じ文言が 2 回繰り返された text を持つ
    //     （例「スマートフォン、携帯電話@ スマートフォン、携帯電話 @」）。
    //   - 座標なしの合成イベントでは 3 段目で止まった実績があるため、
    //     実マウス相当の座標付きイベントで押す（realClick）。
    //   - 成否判定は「次の段の列（または確定ボタン）が出たか」で行う。
    //     選択中パスの読み出し照合は使わない。同じ行の盲目的な再クリックは
    //     トグルで選択を外しかねないので、進展が無いときだけ 1 回まで。
    const cleanEntryText = (t) =>
      FF.normalizeText(t || "").replace(/[>＞@]\s*$/g, "").trim();
    const squash = (x) => String(x || "").replace(/[\s@]/g, "");
    const entryTextMatches = (raw, name) => {
      if (cleanEntryText(raw) === name) return true;
      const sq = squash(raw);
      const sn = squash(name);
      if (!sn) return false;
      if (sq === sn) return true; // @ や空白の装飾差のみ
      return sq.length === sn.length * 2 && sq === sn + sn; // 文言の繰り返し行
    };
    // 列スコープ必須（2026-11-23 実測の事故）: 「その他」のような名前は
    // 第1列を含む複数列に同時に出る。文書全体から最初に一致した行を押すと
    // 第1列の「その他」を押してしまい、選択パスが巻き戻って失敗する
    // （iPad用アクセサリー > その他、フォグランプ > 社外品 > その他 で再現）。
    // 対象は常に「前段を押した列より右」の列にあるので、minX で絞る。
    const findTreeEntry = (name, minX) => {
      // minX は数値か、呼び出し時点の閾値を返す関数（ライブ境界）。
      // 列コンテナは段を進めると自動で横スクロールして新しい列を見せる
      // ため、数値で固定した境界はスクロール後に腐る（2026-11-23 実測:
      // フォグランプ > 社外品 の次、その他 の列が境界の外に落ちて停滞）。
      // 要素参照から毎回 getBoundingClientRect() を読み直せば追随できる。
      const threshold = typeof minX === "function" ? minX() : minX;
      const inScope = (el) => {
        if (!FF.isVisible(el) || !entryTextMatches(el.textContent, name)) return false;
        if (threshold == null) return true;
        return el.getBoundingClientRect().left >= threshold;
      };
      // 行は <a>。まずアンカーだけから探し、無ければ他の要素も見る。
      const anchors = Array.from(document.querySelectorAll("a")).filter(inScope);
      if (anchors.length) return anchors[0];
      const others = Array.from(
        document.querySelectorAll('button, li, [role="button"], [role="option"]')
      ).filter(inScope);
      return others[0] || null;
    };
    // 要素の中心座標へ実マウス相当のイベント列を送る。座標なしの合成
    // イベント（FF.clickLikeUser）は座標で対象を決めるハンドラに届かない
    // ことがあるため、ツリー行とタブはこちらを使う。実際にその座標で
    // 最前面にある要素へ送る（行内の子要素が受けてもバブリングで届く）。
    const realClick = (el) => {
      if (!el) return false;
      try {
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const target = document.elementFromPoint(x, y) || el;
        const opts = {
          bubbles: true,
          cancelable: true,
          view: window,
          clientX: x,
          clientY: y,
          button: 0,
        };
        for (const t of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          target.dispatchEvent(new MouseEvent(t, opts));
        }
        return true;
      } catch (e) {
        return false;
      }
    };
    const drillDown = async () => {
      const tab = await FF.waitFor(() => {
        const tabs = Array.from(document.querySelectorAll('a, button, li, [role="tab"]')).filter(
          (el) => FF.isVisible(el) && FF.normalizeText(el.textContent || "") === "リストから選択する"
        );
        return tabs[0] || null;
      }, 8000, 250);
      if (!tab) return false;
      realClick(tab);
      let prevEntry = null;
      for (let i = 0; i < segments.length; i++) {
        // 境界は前段の要素参照から毎回ライブに測る（自動横スクロール追随）。
        const scopeFromPrev = () =>
          prevEntry ? prevEntry.getBoundingClientRect().left + 10 : null;
        const entry = await FF.waitFor(() => findTreeEntry(segments[i], scopeFromPrev), 9000, 300);
        if (!entry) return false;
        const isLeaf = i === segments.length - 1;
        const progressed = () =>
          isLeaf
            ? !!findConfirmButton()
            : !!findTreeEntry(segments[i + 1], () => entry.getBoundingClientRect().left + 10);
        realClick(entry);
        let ok = await FF.waitFor(() => (progressed() ? true : null), 6000, 300);
        if (!ok) {
          // 進展が無いときだけ、ネイティブ click で 1 回だけ打ち直す
          try { entry.click(); } catch (e) { /* 次の判定に委ねる */ }
          ok = await FF.waitFor(() => (progressed() ? true : null), 6000, 300);
          if (!ok) return false;
        }
        prevEntry = entry;
      }
      // 葉まで辿れたら確定ボタンが出るはず
      return clickConfirmButton();
    };
    try {
      // まず現在表示中の検索候補から探す（検索済みの再実行・遷移後の継続）。
      let hit = findHit();
      if (hit) return selectHit(hit);

      // 主ルート: ツリー逐次選択
      if (await drillDown()) return;
      // ツリーで途中まで進んだ場合に備え、状態を検索モード側へ寄せ直すため
      // キーワードタブへ戻ってからフォールバックする。
      const kwTab = Array.from(document.querySelectorAll('a, button, li, [role="tab"]')).find(
        (el) => FF.isVisible(el) && FF.normalizeText(el.textContent || "").startsWith("キーワードから選択する")
      );
      if (kwTab) FF.clickLikeUser(kwTab);

      if (!hasResults()) {
        // キーワード検索の入力欄と「検 索」ボタンを、同じ塊の中から探す。
        // ページ上部のサイト内検索と取り違えないよう、タイトルがプリフィル
        // されている欄（＝カテゴリ検索）を最優先し、次にセレクトボックスを
        // 同じ塊に持つものを選ぶ。
        const pair = await FF.waitFor(() => {
          const btns = Array.from(
            document.querySelectorAll('button, input[type="submit"], input[type="button"]')
          ).filter(
            (b) => FF.isVisible(b) && FF.normalizeText(b.textContent || b.value || "") === "検索"
          );
          const found = [];
          for (const b of btns) {
            let box = b;
            for (let i = 0; i < 6 && box; i++) {
              box = box.parentElement;
              if (!box) break;
              const input = box.querySelector('input[type="text"], input:not([type])');
              if (input && FF.isVisible(input)) {
                found.push({ input, btn: b, box });
                break;
              }
            }
          }
          if (!found.length) return null;
          const prefilled = found.find((f) => (f.input.value || "").trim().length > 0);
          if (prefilled) return prefilled;
          const withSelect = found.find((f) => f.box.querySelector("select"));
          return withSelect || found[0];
        }, 8000, 250);
        if (!pair) return fail("カテゴリ検索欄が見つかりませんでした");
        // 大分類セレクトは触らない（v0.12.27 の絞り込みは、索引に無い
        // カテゴリを結果から消してしまう副作用が実測で判明したため廃止）。
        if ((pair.input.value || "").trim() !== leaf) {
          FF.setNativeValue(pair.input, leaf);
          pair.input.dispatchEvent(new Event("change", { bubbles: true }));
        }
        await savePending({ searched: true });
        FF.clickLikeUser(pair.btn);
        // 結果の出現を待つ。検索がページ遷移なら本実行はここで終わり、
        // 遷移先で再実行されたドライバが表示中の候補から続きを拾う。
        const ready = await FF.waitFor(() => (hasResults() ? true : null), 12000, 300);
        if (!ready) {
          if (pending.searched) {
            return fail("候補に一致するカテゴリがありませんでした（" + (pending.path || leaf) + "）");
          }
          return; // 遷移中とみなし、次回実行に委ねる
        }
        hit = findHit();
        if (hit) return selectHit(hit);
      }

      // 表示中の候補に無ければ「次の10件」でページを送りながら探す（最大10回）。
      for (let i = 0; i < 10; i++) {
        if ((pending.paged || 0) >= 10) break;
        const next = Array.from(document.querySelectorAll("a, button")).find(
          (a) => FF.isVisible(a) && FF.normalizeText(a.textContent || "") === "次の10件"
        );
        if (!next) break;
        const beforeSig = labelsSignature();
        await savePending({ paged: (pending.paged || 0) + 1 });
        FF.clickLikeUser(next);
        // AJAX 差し替えならラベル集合が変わる。ページ遷移なら再実行側が拾う。
        const changed = await FF.waitFor(
          () => (labelsSignature() !== beforeSig ? true : null),
          6000,
          300
        );
        if (!changed) break;
        hit = findHit();
        if (hit) return selectHit(hit);
      }
      return fail("候補に一致するカテゴリがありませんでした（" + (pending.path || leaf) + "）");
    } catch (e) {
      await fail(String((e && e.message) || e));
    }
  }

  if (/topsubmit/.test(location.pathname)) {
    runYahooCategoryPicker();
    return;
  }

  // ---- 説明文の入力 ---------------------------------------------------------------
  // Yahoo! の説明欄は RTE（リッチテキストエディタ）で、構造は実測で判明している:
  //   編集実体: #descriptionArea 内の iframe（id="rteEditorComposition*", about:blank）の body
  //   送信先:   hidden input 群（Description / Description_rte / Description_rte_work /
  //             Description_plain）。送信時にエディタ body から再同期される想定だが、
  //             保険として隠しフィールドにも同じ内容を入れておく。
  // 戻り値は入力経路のコード（false = 失敗）。パネルの注記に使う。
  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  function syncHiddenDescription(html, plain) {
    const set = (id, v) => {
      const el = document.getElementById(id);
      if (el) el.value = v == null ? "" : v;
    };
    set("Description_rte", html);
    set("Description_rte_work", html);
    set("Description", html);
    set("Description_plain", plain);
  }

  // html が渡された場合（Yahoo!→Yahoo! で書式ごとコピーできる場合）はそれをそのまま
  // 編集領域へ入れ、隠しフィールドの plain 側にはプレーンテキスト版を同期する。
  function fillDescriptionInEditorIframe(value, html) {
    if (window !== window.top) return false;
    const frames = Array.from(document.querySelectorAll("iframe"));
    const inDescArea = frames.filter((f) => f.closest("#descriptionArea"));
    const rteLike = frames.filter((f) => /rte|editor/i.test(f.id || ""));
    const targets = inDescArea.length ? inDescArea : rteLike;
    for (const f of targets) {
      let doc = null;
      try {
        doc = f.contentDocument;
      } catch (e) {
        doc = null; // クロスオリジンで触れないフレームは対象外
      }
      if (!doc || !doc.body) continue;
      try {
        const bodyHtml = html || escapeHtml(value).replace(/\n/g, "<br>");
        doc.body.innerHTML = bodyHtml;
        doc.body.dispatchEvent(new Event("input", { bubbles: true }));
        doc.body.dispatchEvent(new Event("keyup", { bubbles: true }));
        doc.dispatchEvent(new Event("input", { bubbles: true }));
        syncHiddenDescription(bodyHtml, value);
        console.log(
          "[FurimaCopy] description -> editor iframe body",
          f.id || "(no id)",
          html ? "(html)" : "(text)"
        );
        return true;
      } catch (e) {
        console.warn("[FurimaCopy] editor iframe write failed", e);
      }
    }
    return false;
  }

  // このフレーム内で説明文の入力を試す。汎用 fillText のラベル探索は
  // 別セクションの入力欄（製品検索など）を誤爆した実績があるため使わない。
  function fillDescriptionLocal(value, html) {
    if (!value && !html) return false;
    // 0) RTE の iframe 本体（Yahoo! の実構造）。HTML はこの経路でのみ使う。
    if (fillDescriptionInEditorIframe(value, html)) return html ? "editor-iframe-html" : "editor-iframe";
    // 1) 見えている textarea（name / id が説明系のものだけ）
    if (
      FF.fillText(
        [
          'textarea[name*="description" i]',
          'textarea[name*="detail" i]',
          'textarea[id*="description" i]',
          'textarea[id*="detail" i]',
        ],
        null,
        value
      )
    ) {
      return "textarea";
    }
    // 2) contenteditable の編集欄
    if (FF.fillContentEditable(["商品の説明", "説明"], value)) return "editable";
    // 3) エディタ iframe の body 自体が編集領域の場合
    try {
      if (document.body && document.body.isContentEditable) {
        document.body.focus();
        document.body.innerText = value;
        document.body.dispatchEvent(new InputEvent("input", { bubbles: true }));
        console.log("[FurimaCopy] description -> editable body", location.href);
        return "body";
      }
    } catch (e) {
      /* 次の手段へ */
    }
    // 4) 子フレーム内に textarea が 1 つだけならそれが編集欄とみなす
    if (window !== window.top) {
      const tas = Array.from(document.querySelectorAll("textarea")).filter((t) => FF.isVisible(t));
      if (tas.length === 1) {
        FF.setNativeValue(tas[0], value);
        console.log("[FurimaCopy] description -> sole textarea in frame", location.href);
        return "frame-textarea";
      }
    }
    // 5) 隠れている backing textarea（画面には出ないため、経路を呼び出し側へ返す）
    const ta = document.querySelector(
      'textarea[name*="description" i], textarea[name*="detail" i], textarea[id*="description" i], textarea[id*="detail" i]'
    );
    if (ta) {
      FF.setNativeValue(ta, value);
      console.log("[FurimaCopy] description -> hidden textarea", ta);
      return "hidden";
    }
    return false;
  }

  // 子フレーム（エディタ等）からの入力依頼を受ける。
  window.addEventListener("message", (ev) => {
    if (!ev.data || ev.data.type !== "FC_FILL_DESC" || (!ev.data.value && !ev.data.html)) return;
    const code = fillDescriptionLocal(ev.data.value, ev.data.html);
    console.log("[FurimaCopy] frame description fill:", location.href, code);
    if (code) {
      try {
        window.parent.postMessage({ type: "FC_DESC_RESULT", ok: true }, "*");
      } catch (e) {
        /* 親へ通知できなくても入力自体は済んでいる */
      }
    }
  });

  // トップフレームから子フレームへ説明文の入力を依頼し、成否を待つ。
  function requestFrameFillDescription(value, html) {
    return new Promise((resolve) => {
      const frames = Array.from(document.querySelectorAll("iframe"));
      if (!frames.length) return resolve(false);
      let settled = false;
      const onMsg = (ev) => {
        if (ev.data && ev.data.type === "FC_DESC_RESULT" && ev.data.ok) {
          settled = true;
          window.removeEventListener("message", onMsg);
          resolve(true);
        }
      };
      window.addEventListener("message", onMsg);
      frames.forEach((f) => {
        try {
          if (f.contentWindow)
            f.contentWindow.postMessage({ type: "FC_FILL_DESC", value, html }, "*");
        } catch (e) {
          /* 到達できないフレームは無視 */
        }
      });
      setTimeout(() => {
        window.removeEventListener("message", onMsg);
        resolve(settled);
      }, 1000);
    });
  }

  // フォームの実態調査: このドキュメント内の全フィールドと iframe 一覧を出す。
  function logFormCensus() {
    try {
      const fields = Array.from(document.querySelectorAll("input, textarea, select")).map((el) => ({
        tag: el.tagName,
        type: el.getAttribute("type") || "",
        name: el.getAttribute("name") || "",
        id: el.id || "",
        ph: el.getAttribute("placeholder") || "",
        visible: !!(el.offsetWidth || el.offsetHeight),
      }));
      console.log("[FurimaCopy] yahoo form census:", {
        url: location.href,
        inFrame: window !== window.top,
        fieldCount: fields.length,
        fields: fields.slice(0, 40),
        iframes: Array.from(document.querySelectorAll("iframe")).map((f) => f.src || "(no src)"),
      });
    } catch (e) {
      console.warn("[FurimaCopy] census failed", e);
    }
  }

  // 配送方法を名称で選ぶ。
  // 実フォームの実測（2026-11-22 夜）: おてがる配送のカードには <label> が
  // 無く radio とテキストが同居するだけ。ゆうパケット と ゆうパケット
  // ポスト は「1 カード = 1 radio」の合体カード（名義は先頭の
  // ゆうパケット）。ゆうパケットポストmini は別カード（誤選択防止に
  // 照合は 完全一致 → 合体カード → 前方一致 の順）。
  // v0.12.33 で radio 自身の native click を本命にしたが実機で未選択
  // だったため、v0.12.34（ローカル検証版）では複数手段を順に試し、
  // 各手段の成否と radio の属性を診断文字列として返す。
  async function selectShipMethod(method, opts) {
    const norm = (s) =>
      String(s || "").replace(/[\s　]/g, "").replace(/（EAZY）|\(EAZY\)/gi, "");
    // prefer: "card"（おてがる）/ "other"（通常配送）/ null（従来順）。
    // 同名でも別サービス（例: ゆうパック）を取り違えないために使う。
    const prefer = opts && opts.prefer ? opts.prefer : null;
    // 「おてがる配送ゆうパケット」のような接頭辞付きで渡ってきても
    // カード名（接頭辞なし）に一致させる（読み取り側でも正規化するが二重化）。
    const target = norm(method).replace(/^おてがる配送/, "");
    const diag = { radios: -1, dummy: -1, tier: "-", strat: [], radio: "-" };
    const done = (ok) => {
      const d =
        "radios=" + diag.radios + " dummy=" + diag.dummy +
        " tier=" + diag.tier + " radio=" + diag.radio +
        " strat=[" + diag.strat.join(" ") + "]";
      console.log("[FurimaCopy] selectShipMethod diag:", d, "ok:", ok);
      try {
        chrome.storage.local.set({
          fcLastShipDiag: { at: new Date().toISOString(), method, ok, diag: d },
        });
      } catch (e) { /* 診断の保存失敗は本処理に影響させない */ }
      return { ok, diag: d };
    };
    if (!target) return done(false);
    const namePartOf = (el) =>
      norm(
        ((el.innerText || el.textContent || "").replace(/\s+/g, " ").trim()).split(
          /全国一律|円/
        )[0]
      );
    const fullTextOf = (el) =>
      norm((el.innerText || el.textContent || "").replace(/\s+/g, " "));
    const singleRadioRow = (el) => {
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        if (!n.querySelectorAll) continue;
        const rs = n.querySelectorAll('input[type="radio"]');
        if (rs.length === 1) return { row: n, radio: rs[0] };
        if (rs.length > 1) return null;
      }
      return null;
    };
    const coordClick = (el) => {
      try {
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const t = document.elementFromPoint(x, y) || el;
        const opts = { bubbles: true, cancelable: true, view: window, clientX: x, clientY: y, button: 0 };
        for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          t.dispatchEvent(new MouseEvent(type, opts));
        }
      } catch (e) { /* 次の手段へ */ }
    };
    const collectCandidates = () => {
      const els = Array.from(document.querySelectorAll("label, div, span, td, li, a, p"))
        .filter((el) => {
          if (!FF.isVisible(el)) return false;
          const t = (el.innerText || "").replace(/\s+/g, " ").trim();
          return t && t.length <= 90;
        })
        .sort((a, b) => (a.innerText || "").length - (b.innerText || "").length);
      const exact = els.filter((el) => namePartOf(el) === target);
      if (exact.length) { diag.tier = "exact/" + exact.length; return exact; }
      const combined = els.filter(
        (el) =>
          namePartOf(el) &&
          target.startsWith(namePartOf(el)) &&
          namePartOf(el).length < target.length &&
          fullTextOf(el).includes(target)
      );
      if (combined.length) { diag.tier = "combined/" + combined.length; return combined; }
      const prefix = els.filter((el) => namePartOf(el).startsWith(target));
      const distinct = new Set(prefix.map((el) => namePartOf(el)));
      if (distinct.size === 1) { diag.tier = "prefix/" + prefix.length; return prefix; }
      diag.tier = "none";
      return [];
    };
    // 本命ルート（実 DOM 2026-11-23、ユーザーが DevTools で提示）:
    // おてがる配送のカードは <label class="OfficialDelivery__item
    // js-ship-label"> で、中に name="shipmethod_dummy" の radio と
    // .OfficialDelivery__itemTitle > p の方法名が入る。合体カードは
    // 1 つの label の中に itemWrap が 2 つ（タイトル 2 つ）並ぶ。
    // 人が押すのは label そのものなので、タイトルが対象名と一致する
    // label を native click する（label の活性化で radio が切り替わり、
    // Yahoo! 側の js-ship-label ハンドラにも届く）。
    const labelRoute = async () => {
      const rsAll = document.querySelectorAll('input[type="radio"]');
      diag.radios = rsAll.length;
      diag.dummy = Array.from(rsAll).filter((r) => r.name === "shipmethod_dummy").length;
      const labels = Array.from(
        document.querySelectorAll("label.js-ship-label, label.OfficialDelivery__item")
      ).filter((el) => FF.isVisible(el));
      const titleOf = (label) =>
        Array.from(label.querySelectorAll(".OfficialDelivery__itemTitle")).map(
          (el) => norm(el.textContent || "")
        );
      // 宅急便カードのタイトルは「宅急便60〜160サイズ」のように
      // サイズ接尾辞付きになる（会員フォームと同じ問題、実測
      // 2026-11-26）。完全一致のカードを先に、無ければサイズ接尾辞
      // のみのタイトルも一致として後ろに並べる。
      const sizeSuffixHit = (titles) =>
        titles.some(
          (t) =>
            t.startsWith(target) &&
            /^\d+〜\d+サイズ$/.test(t.slice(target.length))
        );
      const orderedLabels = [
        ...labels.filter((l) => titleOf(l).includes(target)),
        ...labels.filter(
          (l) => !titleOf(l).includes(target) && sizeSuffixHit(titleOf(l))
        ),
      ];
      if (!orderedLabels.length) {
        diag.strat.push(
          "labels:" + labels.flatMap((l) => titleOf(l)).join("/")
        );
      }
      for (const label of orderedLabels) {
        const titles = titleOf(label);
        if (!titles.length) continue;
        const radio = label.querySelector('input[type="radio"]');
        if (!radio) continue;
        diag.tier = titles.includes(target) ? "label" : "label-size";
        diag.radio =
          "name=" + (radio.name || "-") + " id=" + (radio.id || "-") +
          " value=" + (radio.value || "-") +
          " dis=" + (radio.disabled ? 1 : 0) +
          " vis=" + (FF.isVisible(radio) ? 1 : 0);
        const tries = [
          ["label", () => { try { label.click(); } catch (e) { /* noop */ } }],
          ["native", () => { try { radio.click(); } catch (e) { /* noop */ } }],
          ["labelcoord", () => coordClick(label)],
          ["coord", () => coordClick(radio)],
        ];
        for (const [name, act] of tries) {
          act();
          const immediate = radio.checked;
          let late = immediate;
          if (immediate) {
            await new Promise((r) => setTimeout(r, 600));
            late = radio.checked;
          }
          diag.strat.push(name + ":" + (immediate ? (late ? "OK" : "reverted") : "0"));
          if (immediate && late) return true;
          if (immediate && !late) return false;
        }
        return false;
      }
      return null; // 対象 label が無い → 汎用ルートへ
    };
    // 本命ルート2（実 DOM 2026-11-23、ユーザー提示）: 「その他の配送方法」
    // の radio は data-deliveryname に方法名そのものを持つ
    // （例 data-delivery-id="404" data-deliveryname="レターパックプラス"）。
    // 展開見出しは dt.js-expand-trigger、開状態は dl.js-expand-body の
    // is-open クラス。手順は「先に展開 → それから label を click」。
    const setRadioDiag = (radio) => {
      diag.radio =
        "name=" + (radio.name || "-") + " id=" + (radio.id || "-") +
        " value=" + (radio.value || "-") +
        " dis=" + (radio.disabled ? 1 : 0) +
        " vis=" + (FF.isVisible(radio) ? 1 : 0);
    };
    const findByDeliveryName = () =>
      Array.from(
        document.querySelectorAll('input[type="radio"][name="shipmethod_dummy"]')
      ).find((r) => norm(r.getAttribute("data-deliveryname") || "") === target) || null;
    const clickRadioHuman = async (radio) => {
      const label = radio.closest("label");
      const tries = [];
      if (label) tries.push(["label", () => { try { label.click(); } catch (e) { /* noop */ } }]);
      tries.push(["native", () => { try { radio.click(); } catch (e) { /* noop */ } }]);
      if (label) tries.push(["labelcoord", () => coordClick(label)]);
      tries.push(["coord", () => coordClick(radio)]);
      for (const [name, act] of tries) {
        act();
        const immediate = radio.checked;
        let late = immediate;
        if (immediate) {
          await new Promise((r) => setTimeout(r, 600));
          late = radio.checked;
        }
        diag.strat.push(name + ":" + (immediate ? (late ? "OK" : "reverted") : "0"));
        if (immediate && late) return true;
        if (immediate && !late) return false;
      }
      return false;
    };
    const ensureOtherExpanded = async () => {
      const isOpen = () => {
        const body = document.querySelector("dl.js-expand-body");
        if (body && body.classList.contains("is-open")) return true;
        return Array.from(
          document.querySelectorAll('input[name="shipmethod_dummy"][data-deliverytype="is_other_ship"]')
        ).some((r) => FF.isVisible(r));
      };
      if (isOpen()) return true;
      const trigger =
        document.querySelector("dt.js-expand-trigger") ||
        Array.from(
          document.querySelectorAll("a, button, div, span, dt, dd, summary, li, p, label")
        )
          .filter((el) => FF.isVisible(el))
          .find((el) => norm(el.innerText || el.textContent || "") === "その他の配送方法");
      if (!trigger) { diag.strat.push("expand:notfound"); return false; }
      coordClick(trigger);
      let ok = await FF.waitFor(() => isOpen() || null, 1500, 200);
      if (!ok) {
        try { trigger.click(); } catch (e) { /* noop */ }
        ok = await FF.waitFor(() => isOpen() || null, 3000, 200);
      }
      diag.strat.push("expand:" + (ok ? "ok" : "empty"));
      return !!ok;
    };
    // 会員フォームルート（実 DOM 2026-11-26、ユーザーが DevTools で提示）:
    // おてがる配送は radio ではなく checkbox のカード:
    // <label class="OfficialDelivery__item js-deliveryItemForm"> の中に
    // <input type="checkbox" id="ship_delivery_N" value="yes"
    //  class="OfficialDelivery__checkBox js-ListingSwitchItem"
    //  data-deliveryid="114"> と .OfficialDelivery__itemTitle。
    // フォーム既定で宅急便（EAZY）がチェック済みのため、対象を入れて
    // から他のチェックを全部外し、「対象だけチェック済み」を検証する。
    // その他の配送方法は #other_ship_method_area の
    // <input type="checkbox" id="shipping_other_check1"> を先にチェック
    // すると <select name="shipmethod"> が有効化される構造。
    // checkbox が 1 つも無いフォーム（非会員）では null を返し、
    // 従来の radio ルートに委ねる。
    const memberRoute = async () => {
      const cardOf = (box) => box.closest("label") || box.parentElement;
      const officialBoxes = Array.from(
        document.querySelectorAll("label.OfficialDelivery__item")
      )
        .filter((el) => FF.isVisible(el))
        .map((label) => ({
          label,
          box: label.querySelector('input[type="checkbox"]'),
          titles: Array.from(
            label.querySelectorAll(".OfficialDelivery__itemTitle")
          ).map((el) => norm(el.textContent || "")),
        }))
        .filter((c) => c.box);
      if (!officialBoxes.length) return null;
      const otherArea = document.querySelector("#other_ship_method_area");
      const otherBoxes = otherArea
        ? Array.from(otherArea.querySelectorAll('input[type="checkbox"]'))
        : [];
      const areaBoxes = [
        ...officialBoxes.map((c) => c.box),
        ...otherBoxes,
      ];
      const toggleBox = async (box, want) => {
        if (box.disabled || box.checked === want) return box.checked === want;
        try { box.click(); } catch (e) { /* noop */ }
        // checked は React の再描画で遅れて変わることがある。即断して
        // label を押すと二度押しで戻ってしまうため、待ってから再判定。
        await new Promise((r) => setTimeout(r, 600));
        if (box.checked !== want) {
          const l = cardOf(box);
          if (l) { try { l.click(); } catch (e) { /* noop */ } }
          await new Promise((r) => setTimeout(r, 600));
        }
        return box.checked === want;
      };
      const uncheckOthers = async (keep) => {
        for (const b of areaBoxes) {
          if (b === keep || b.disabled || !b.checked) continue;
          await toggleBox(b, false);
          diag.strat.push("uncheck:" + (b.id || "?") + (b.checked ? ":still" : ":off"));
        }
      };
      const othersCleared = (keep) =>
        areaBoxes.every((b) => b === keep || b.disabled || !b.checked);

      const hit = officialBoxes.find((c) => c.titles.includes(target));
      if (hit) {
        diag.tier = "member-card";
        diag.radio =
          "name=" + (hit.box.name || "-") + " id=" + (hit.box.id || "-") +
          " deliveryid=" + (hit.box.getAttribute("data-deliveryid") || "-");
        if (!(await toggleBox(hit.box, true))) return false;
        await uncheckOthers(hit.box);
        await new Promise((r) => setTimeout(r, 400));
        return hit.box.checked && othersCleared(hit.box);
      }
      // その他（CheckExpand + select）ルート
      const block = (await ensurePlainBlock(otherArea, 0)) || otherArea;
      const otherCheck = block
        ? block.querySelector('input[type="checkbox"]')
        : null;
      const otherSel = block ? block.querySelector('select[name="shipmethod"]') : null;
      if (otherCheck && otherSel) {
        diag.tier = "member-other";
        if (!(await toggleBox(otherCheck, true))) return false;
        const enabled = await FF.waitFor(
          () => (!otherSel.disabled ? true : null),
          3000,
          200
        ).catch(() => null);
        if (!enabled) { diag.strat.push("other:still-disabled"); return false; }
        if (!FF.trySelectByText(otherSel, [method, target])) {
          diag.strat.push("other:select-fail");
          return false;
        }
        await uncheckOthers(otherCheck);
        await new Promise((r) => setTimeout(r, 400));
        const selOpt =
          otherSel.selectedIndex >= 0
            ? otherSel.options[otherSel.selectedIndex]
            : null;
        return (
          otherCheck.checked &&
          !!selOpt &&
          norm(selOpt.textContent || "") === target &&
          othersCleared(otherCheck)
        );
      }
      diag.tier = "member-none";
      return false;
    };
    const memberResult = await memberRoute();
    if (memberResult !== null) return done(memberResult);

    const tryDeliveryName = async () => {
      let r = findByDeliveryName();
      if (r && !FF.isVisible(r)) {
        await ensureOtherExpanded();
        r = findByDeliveryName();
      }
      if (r) {
        diag.tier = "dname";
        setRadioDiag(r);
        if (await clickRadioHuman(r)) return true;
      }
      return false;
    };
    // 「その他」内の radio を行テキストで探す（data-deliveryname が
    // 無いバリアント用）。おてがるカードは対象に含めない。
    const tryOtherScoped = async () => {
      await ensureOtherExpanded();
      const scope =
        document.querySelector("#other_ship_method_area") ||
        document.querySelector("dl.js-expand-body");
      if (!scope) return false;
      for (const r of scope.querySelectorAll('input[type="radio"]')) {
        const row = r.closest("label") || r.parentElement;
        if (norm(row ? row.textContent || "" : "") === target) {
          diag.tier = "other-scoped";
          setRadioDiag(r);
          if (await clickRadioHuman(r)) return true;
        }
      }
      return false;
    };

    if (prefer === "other") {
      // 元データが通常配送: 同名のおてがるカードは別サービスなので
      // 絶対に選ばない。見つからなければ正直に失敗を返す。
      if (await tryDeliveryName()) return done(true);
      if (await tryOtherScoped()) return done(true);
      return done(false);
    }
    if (prefer === "card") {
      const lr = await labelRoute();
      if (lr !== null) return done(lr);
      // カードが無ければ候補プールへ（その他は展開しないので、
      // プールに通常配送の行は入らない）。
    } else {
      if (await tryDeliveryName()) return done(true);
      const labelResult = await labelRoute();
      if (labelResult !== null) return done(labelResult);
      await ensureOtherExpanded();
      const r2 = findByDeliveryName();
      if (r2) {
        diag.tier = "dname-after-expand";
        setRadioDiag(r2);
        if (await clickRadioHuman(r2)) return done(true);
      }
    }

    // 候補が描画されるまで最大 8 秒待つ（セクションの遅延描画対策）。
    let pool = await FF.waitFor(() => collectCandidates().length || null, 8000, 400)
      .then(() => collectCandidates())
      .catch(() => collectCandidates());
    if (!pool.length) {
      // 「その他の配送方法」の展開見出しは <dt>（実 DOM 2026-11-23、
      // ブラウザの読み取りで確認）。a/button/div/span だけを探す旧実装は
      // 見出し自体が見つからず、レターパックプラス等の非おてがる方法が
      // 一切選べなかった（diag: tier=none strat=[] の正体）。
      // 座標クリック → native click の順に試し、候補の出現で検証する。
      const expander = Array.from(
        document.querySelectorAll("a, button, div, span, dt, dd, summary, li, p, label")
      )
        .filter((el) => FF.isVisible(el))
        .find((el) => norm(el.innerText || el.textContent || "") === "その他の配送方法");
      if (expander) {
        coordClick(expander);
        const appeared = await FF.waitFor(
          () => collectCandidates().length || null, 1500, 250
        );
        if (!appeared) {
          try { expander.click(); } catch (e) { /* noop */ }
          await FF.waitFor(() => collectCandidates().length || null, 3000, 250);
        }
        pool = collectCandidates();
        diag.strat.push("expand:" + (pool.length ? "ok" : "empty"));
      } else {
        diag.strat.push("expand:notfound");
      }
    }
    const allRadios = Array.from(document.querySelectorAll('input[type="radio"]'));
    diag.radios = allRadios.length;
    diag.dummy = allRadios.filter((r) => r.name === "shipmethod_dummy").length;
    // 祖先辿りで掴めない場合の幾何フォールバック: radio がカードとは
    // 別コンテナに絶対配置されている UI では、祖先に radio が 0→全数と
    // 跳んで行方不明になる。その場合は「対象名を持つ要素の矩形に
    // 中心が入る radio」を幾何で対応付ける。
    const geometricRow = (el) => {
      let card = el;
      for (let n = el; n && n !== document.body; n = n.parentElement) {
        const t = norm(n.innerText || n.textContent || "");
        if (t.length > 140) break;
        card = n;
      }
      const cr = card.getBoundingClientRect();
      if (!cr.width || !cr.height) return null;
      const hits = allRadios.filter((r) => {
        const rr = r.getBoundingClientRect();
        const cx = rr.left + rr.width / 2;
        const cy = rr.top + rr.height / 2;
        return cx >= cr.left - 4 && cx <= cr.right + 4 && cy >= cr.top - 4 && cy <= cr.bottom + 4;
      });
      return hits.length === 1 ? { row: card, radio: hits[0] } : null;
    };
    for (const el of pool.slice(0, 3)) {
      let found = singleRadioRow(el);
      if (!found) {
        found = geometricRow(el);
        if (!found) { diag.strat.push("row:null"); continue; }
        diag.strat.push("geo");
      }
      const { row, radio } = found;
      diag.radio =
        "name=" + (radio.name || "-") + " id=" + (radio.id || "-") +
        " value=" + (radio.value || "-") +
        " dis=" + (radio.disabled ? 1 : 0) +
        " vis=" + (FF.isVisible(radio) ? 1 : 0);
      const strategies = [
        ["native", () => { try { radio.click(); } catch (e) { /* noop */ } }],
        ["card", () => coordClick(row)],
        ["coord", () => coordClick(radio)],
        ["setter", () => {
          try {
            const setter = Object.getOwnPropertyDescriptor(
              window.HTMLInputElement.prototype, "checked"
            ).set;
            setter.call(radio, true);
            radio.dispatchEvent(new Event("input", { bubbles: true }));
            radio.dispatchEvent(new Event("change", { bubbles: true }));
          } catch (e) { /* noop */ }
        }],
        ["rowlike", () => FF.clickLikeUser(row)],
      ];
      for (const [name, act] of strategies) {
        act();
        const immediate = radio.checked;
        let late = immediate;
        if (immediate) {
          await new Promise((r) => setTimeout(r, 600));
          late = radio.checked;
        }
        diag.strat.push(name + ":" + (immediate ? (late ? "OK" : "reverted") : "0"));
        if (immediate && late) return done(true);
        if (immediate && !late) break; // 付いても戻されるなら次の候補でも同じ
      }
    }
    return done(false);
  }

  // 会員フォームのおてがるカード（checkbox）一覧を返す。
  function collectMemberCards() {
    const norm = (s) =>
      String(s || "").replace(/[\s　]/g, "").replace(/（EAZY）|\(EAZY\)/gi, "");
    return Array.from(document.querySelectorAll("label.OfficialDelivery__item"))
      .filter((el) => FF.isVisible(el))
      .map((label) => ({
        label,
        box: label.querySelector('input[type="checkbox"]'),
        titles: Array.from(
          label.querySelectorAll(".OfficialDelivery__itemTitle")
        ).map((el) => norm(el.textContent || "")),
      }))
      .filter((c) => c.box);
  }

  // おてがるカードを方法名で探す。完全一致が基本。宅急便だけは
  // 「宅急便60〜160サイズ」のようにサイズ接尾辞付きのタイトルで
  // カードが分かれている（実測 2026-11-26）ため、名称＋サイズ接尾辞
  // のみのタイトルも一致とみなす（有効なカードを優先）。
  function findOfficialCard(cards, name) {
    const norm = (s) =>
      String(s || "").replace(/[\s　]/g, "").replace(/（EAZY）|\(EAZY\)/gi, "");
    const t = norm(name);
    const exact = cards.find((c) => c.titles.includes(t));
    if (exact) return exact;
    return (
      cards.find(
        (c) =>
          !c.box.disabled &&
          c.titles.some(
            (title) =>
              title.startsWith(t) && /^\d+〜\d+サイズ$/.test(title.slice(t.length))
          )
      ) || null
    );
  }

  // 「その他の配送方法」の i 番目の「見えている」ブロックを返す。
  // 実測 2026-11-26（ユーザーのコンソール実行で判明）: ブロックは
  // 最初から 10 個（shipping_other_check1..10）DOM にあるが非表示で、
  // 「追加する」(<span id="auc_add_shipform">) が次の 1 個を表示する。
  // 非表示ブロックは操作対象にしない（隠れたままでは有効化されない）。
  async function ensurePlainBlock(otherArea, i) {
    if (!otherArea) return null;
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const visibleBlocks = () =>
      Array.from(otherArea.querySelectorAll("li.CheckExpand__item")).filter(
        (li) => li.getClientRects().length > 0
      );
    let block = visibleBlocks()[i];
    if (block) return block;
    const addBtn =
      document.getElementById("auc_add_shipform") ||
      Array.from(
        otherArea.querySelectorAll("button, a, input[type='button'], div, span")
      )
        .filter((el) => {
          const t = (el.textContent || el.value || "").replace(/\s+/g, "");
          return t === "追加する";
        })
        .sort(
          (a, b) =>
            a.querySelectorAll("*").length - b.querySelectorAll("*").length
        )[0];
    if (!addBtn) return null;
    try { addBtn.click(); } catch (e) { /* noop */ }
    for (let w = 0; w < 8 && !block; w++) {
      await sleep(500);
      block = visibleBlocks()[i];
    }
    if (!block) {
      FF.clickLikeUser(addBtn);
      for (let w = 0; w < 8 && !block; w++) {
        await sleep(500);
        block = visibleBlocks()[i];
      }
    }
    return block || null;
  }

  // 現在のフォームの配送方法の状態が、コピー元の list と一致するか。
  // カテゴリ選択ページへの遷移・復帰でチェック状態が消えることがある
  // ため（実測 2026-11-26）、復帰後の照合に使う。
  function verifyShipState(list) {
    const norm = (s) =>
      String(s || "").replace(/[\s　]/g, "").replace(/（EAZY）|\(EAZY\)/gi, "");
    const cards = collectMemberCards();
    const otherArea = document.querySelector("#other_ship_method_area");
    if (cards.length) {
      const keep = new Set();
      for (const m of list) {
        if (!m.official) continue;
        const card = findOfficialCard(cards, m.name);
        if (!card || !card.box.checked) return false;
        keep.add(card.box);
      }
      const plainList = list.filter((m) => !m.official);
      const blocks = otherArea
        ? Array.from(otherArea.querySelectorAll("li.CheckExpand__item"))
        : [];
      for (let i = 0; i < plainList.length; i++) {
        const block = blocks[i];
        const check = block ? block.querySelector('input[type="checkbox"]') : null;
        const sel = block ? block.querySelector('select[name="shipmethod"]') : null;
        if (!check || !check.checked || !sel || sel.selectedIndex < 0) return false;
        if (
          !norm(sel.options[sel.selectedIndex].textContent || "").includes(
            norm(plainList[i].name)
          )
        ) {
          return false;
        }
        keep.add(check);
      }
      const areaBoxes = [
        ...cards.map((c) => c.box),
        ...(otherArea
          ? Array.from(otherArea.querySelectorAll('input[type="checkbox"]'))
          : []),
      ];
      return areaBoxes.every((b) => keep.has(b) || b.disabled || !b.checked);
    }
    // radio フォーム: 先頭の方法の radio がチェック済みか。
    // official フラグがある場合は、同名でも別サービス（おてがる
    // カード vs その他 radio）を取り違えないよう片方だけを見る。
    const target = norm(list[0].name);
    const official = list[0].official;
    if (official !== true) {
      const byName = Array.from(
        document.querySelectorAll('input[type="radio"][name="shipmethod_dummy"]')
      ).find((r) => norm(r.getAttribute("data-deliveryname") || "") === target);
      if (byName) return byName.checked;
      if (official === false) {
        const scope = document.querySelector("#other_ship_method_area");
        if (scope) {
          for (const r of scope.querySelectorAll('input[type="radio"]')) {
            const row = r.closest("label") || r.parentElement;
            if (norm(row ? row.textContent || "" : "") === target) return r.checked;
          }
        }
        return false;
      }
    }
    for (const label of document.querySelectorAll(
      "label.js-ship-label, label.OfficialDelivery__item"
    )) {
      const titles = Array.from(
        label.querySelectorAll(".OfficialDelivery__itemTitle")
      ).map((el) => norm(el.textContent || ""));
      if (titles.includes(target)) {
        const radio = label.querySelector('input[type="radio"]');
        return !!(radio && radio.checked);
      }
    }
    return false;
  }

  // 複数の配送方法（コピー元「配送方法の詳細」の一覧）をフォームへ反映する。
  // list は [{ name: 接頭辞なし名称, official: bool }]。
  // 会員フォーム（checkbox）: おてがるカードは全部チェック、その他
  // select はブロックを「追加する」で増やしながら全部入れ、対象外の
  // チェックを外し、最終状態がコピー元と一致するか検証する。
  // 非会員フォーム（radio）: 単一選択しかできないため先頭だけ従来経路で
  // 入れ、残りは note で知らせる。
  async function selectShipMethods(list) {
    const norm = (s) =>
      String(s || "").replace(/[\s　]/g, "").replace(/（EAZY）|\(EAZY\)/gi, "");
    if (!collectMemberCards().length) {
      const first = list[0];
      const r = await selectShipMethod(first.name, {
        prefer:
          first.official === true
            ? "card"
            : first.official === false
              ? "other"
              : null,
      });
      const rest = list
        .slice(1)
        .map((m) => (m.official ? "おてがる配送" : "") + m.name);
      return {
        ok: r.ok,
        diag: r.diag,
        note: r.ok
          ? first.name +
            (rest.length
              ? "（他" + rest.length + "件は単一選択のため未反映：" + rest.join("、") + "）"
              : "")
          : "自動選択できませんでした（候補：" + first.name + "） " + r.diag,
      };
    }
    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const otherArea = document.querySelector("#other_ship_method_area");
    const toggleBox = async (box, want) => {
      if (box.disabled || box.checked === want) return box.checked === want;
      try { box.click(); } catch (e) { /* noop */ }
      await sleep(600);
      if (box.checked !== want) {
        const l = box.closest("label");
        if (l) { try { l.click(); } catch (e) { /* noop */ } }
        await sleep(600);
      }
      return box.checked === want;
    };
    const keep = new Set();
    const applied = [];
    const missed = [];
    const cards = collectMemberCards();
    for (const m of list) {
      if (!m.official) continue;
      const card = findOfficialCard(cards, m.name);
      if (card && (await toggleBox(card.box, true))) {
        keep.add(card.box);
        applied.push("おてがる配送" + m.name);
      } else {
        missed.push(
          "おてがる配送" + m.name +
          "（カード候補：" +
          cards.flatMap((c) => c.titles).join("/") +
          "）"
        );
      }
    }
    const plainList = list.filter((m) => !m.official);
    // 非表示の予備ブロック（10 個常駐）を数えないよう、見えている
    // ブロックだけを対象にする。
    const plainBlocks = () =>
      otherArea
        ? Array.from(otherArea.querySelectorAll("li.CheckExpand__item")).filter(
            (li) => li.getClientRects().length > 0
          )
        : [];
    for (let i = 0; i < plainList.length; i++) {
      const m = plainList[i];
      const block = await ensurePlainBlock(otherArea, i);
      const check = block ? block.querySelector('input[type="checkbox"]') : null;
      const sel = block ? block.querySelector('select[name="shipmethod"]') : null;
      if (!check || !sel) { missed.push(m.name); continue; }
      if (!(await toggleBox(check, true))) { missed.push(m.name); continue; }
      const enabled = await FF.waitFor(
        () => (!sel.disabled ? true : null),
        3000,
        200
      ).catch(() => null);
      if (!enabled || !FF.trySelectByText(sel, [m.name])) {
        missed.push(m.name);
        continue;
      }
      keep.add(check);
      applied.push(m.name);
    }
    const areaBoxes = [
      ...cards.map((c) => c.box),
      ...(otherArea
        ? Array.from(otherArea.querySelectorAll('input[type="checkbox"]'))
        : []),
    ];
    for (const b of areaBoxes) {
      if (keep.has(b) || b.disabled || !b.checked) continue;
      await toggleBox(b, false);
    }
    await sleep(400);
    const verifyOk =
      Array.from(keep).every((b) => b.checked) &&
      areaBoxes.every((b) => keep.has(b) || b.disabled || !b.checked) &&
      plainList.every((m, i) => {
        const block = plainBlocks()[i];
        const sel = block ? block.querySelector('select[name="shipmethod"]') : null;
        if (!sel || sel.selectedIndex < 0) return false;
        return norm(sel.options[sel.selectedIndex].textContent || "").includes(
          norm(m.name)
        );
      });
    const ok = missed.length === 0 && verifyOk;
    return {
      ok,
      diag: "member-multi applied=" + applied.length + " missed=" + missed.length,
      note: ok
        ? applied.join("＋")
        : "一部反映できませんでした（反映：" +
          (applied.join("＋") || "なし") +
          " / 未反映：" +
          (missed.join("、") || "検証NG") +
          "）",
    };
  }

  // 編集欄に実際に入った説明テキストを読み戻す（入力検証用）。
  function readBackDescriptionText() {
    const frames = Array.from(document.querySelectorAll("iframe"));
    const inDescArea = frames.filter((f) => f.closest("#descriptionArea"));
    const rteLike = frames.filter((f) => /rte|editor/i.test(f.id || ""));
    const targets = inDescArea.length ? inDescArea : rteLike;
    for (const f of targets) {
      try {
        const doc = f.contentDocument;
        if (doc && doc.body) {
          const t = (doc.body.innerText || doc.body.textContent || "").trim();
          if (t) return t;
        }
      } catch (e) {
        /* 触れないフレームは飛ばす */
      }
    }
    const plain = document.getElementById("Description_plain");
    if (plain && plain.value) return String(plain.value).trim();
    const flea = document.getElementById("fleaDescription");
    if (flea && flea.value) return String(flea.value).trim();
    return null;
  }

  // メーカー・ブランド / シリーズ の自動入力クリア (2026-12-06 ユーザー
  // 指定、全ての Yahoo コピー入力が対象): カテゴリを選ぶと Yahoo の
  // カタログが勝手に値を入れることがある (実例: ORICO の CPU スタンドに
  // NEC / PC-9800シリーズ)。コピー元に無い値なので、残っていたら必ず
  // 空にする。テキスト入力 (brand_line_text / series_line_text*) と紐づく
  // カタログ ID の hidden (brand_line_id / series_line_id) を一緒に消す。
  // カタログ側の遅延入力に備え、消したあと少し待って再確認し、戻って
  // いたらもう一度だけ消す。戻り値: パネル行 (対象フィールド自体が
  // 無い、または最初から空なら null)。
  async function clearCatalogBrandSeries() {
    const textInputs = () =>
      Array.from(
        document.querySelectorAll(
          'input[id^="brand_line_text"], input[id^="series_line_text"]'
        )
      ).filter((el) => el.type === "text" || el.type === "");
    const idInputs = () =>
      Array.from(
        document.querySelectorAll(
          'input[type="hidden"][name*="brand_line_id"], input[type="hidden"][id*="brand_line_id"], input[type="hidden"][name*="series_line_id"], input[type="hidden"][id*="series_line_id"]'
        )
      );
    const readValues = () =>
      textInputs()
        .map((el) => (el.value || "").trim())
        .filter(Boolean);
    const hasIds = () => idInputs().some((el) => (el.value || "").trim());
    const wipe = () => {
      for (const el of textInputs()) {
        if (el.value) {
          el.value = "";
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }
      }
      for (const el of idInputs()) {
        if (el.value) el.value = "";
      }
    };
    // Yahoo のカタログ自動入力はカテゴリ選択後に非同期で入るため、入力が
    // 全部終わった直後はまだ空で、後から値が入ることがある (2026-12-06
    // 実測: 入力完了直後は空、数分後の画面では NEC 等が入っていた。手で
    // 消せば戻らないことも確認済み)。そこで入力完了後に最大約12秒
    // ポーリングし、値が現れたらその場でクリアする。セクション自体が
    // 無いフォームでは null (行なし)、現れなければ「自動入力なし」の
    // 行を残す (無言で終わらせない)。
    let sawSection = false;
    const cleared = [];
    const deadline = Date.now() + 12000;
    for (;;) {
      if (textInputs().length || idInputs().length) sawSection = true;
      const vals = readValues();
      if (vals.length || hasIds()) {
        for (const v of vals) if (!cleared.includes(v)) cleared.push(v);
        wipe();
        await new Promise((r) => setTimeout(r, 1200));
        if (readValues().length || hasIds()) {
          wipe();
          await new Promise((r) => setTimeout(r, 600));
        }
        const left = readValues();
        if (left.length) {
          return {
            label: "ブランド・シリーズ",
            status: "fail",
            note:
              "Yahoo の自動入力をクリアできませんでした: " + left.join(" / "),
          };
        }
        return {
          label: "ブランド・シリーズ",
          status: "ok",
          note:
            "Yahoo の自動入力をクリアしました" +
            (cleared.length ? "（" + cleared.join(" / ") + "）" : ""),
        };
      }
      if (Date.now() >= deadline) break;
      await new Promise((r) => setTimeout(r, 800));
    }
    if (!sawSection) return null;
    return {
      label: "ブランド・シリーズ",
      status: "ok",
      note: "Yahoo の自動入力はありませんでした",
    };
  }

  async function handleFill() {
    logFormCensus();
    const data = await FC.load();
    if (!data) {
      FC.ui.showToast("コピー済みの商品がありません");
      return;
    }
    console.log("[FurimaCopy] yahoo fill with: v" + VERSION, data);
    const lines = [];

    // タイトル
    const titleOk = FF.fillText(
      ['input[name*="title" i]', 'input[id*="title" i]', 'input[placeholder*="タイトル"]'],
      ["タイトル", "商品名"],
      data.title
    );
    lines.push({
      label: "タイトル",
      status: titleOk ? "ok" : "fail",
      note: titleOk ? undefined : data.title ? "入力欄が見つかりませんでした" : "コピー元にタイトルがありません",
    });

    // 商品の説明: このフレームで試し、ダメなら子フレーム（エディタ）に依頼する。
    // Yahoo!→Yahoo! で説明の HTML が取れている場合は、書式ごとエディタへ入れる。
    const descHtml =
      data.source === "yahoo" && data.descriptionHtml ? data.descriptionHtml : null;
    let descText = data.description || null;
    if (!descText && descHtml) {
      const tmp = document.createElement("div");
      tmp.innerHTML = descHtml;
      descText = (tmp.textContent || "").trim() || null;
    }
    let descCode = false;
    if (descText || descHtml) {
      descCode = fillDescriptionLocal(descText, descHtml);
      if (!descCode && (await requestFrameFillDescription(descText, descHtml))) {
        descCode = descHtml ? "frame-message-html" : "frame-message";
      }
    }
    let descStatus = descCode ? "ok" : "fail";
    let descNote = !descText && !descHtml
      ? "コピー元に説明がありません"
      : !descCode
        ? "入力欄が見つかりませんでした"
        : descCode === "hidden"
          ? "（画面に表示されない欄へ入力・要確認）"
          : String(descCode).includes("html")
            ? "（書式ごとコピー）"
            : undefined;
    if (descCode && descText) {
      // 編集欄を読み戻して文字数で検証する（見た目だけの成功申告をしない）。
      await new Promise((r) => setTimeout(r, 700));
      const back = readBackDescriptionText();
      if (back) {
        if (back.length >= descText.length * 0.9) {
          descNote =
            "（全文 " + back.length + " 字を確認" +
            (String(descCode).includes("html") ? "・書式ごとコピー" : "") + "）";
        } else {
          descStatus = "fail";
          descNote =
            "編集欄の文字数が不足しています（入力 " + back.length +
            " 字 / コピー元 " + descText.length + " 字）";
        }
      } else {
        descStatus = "manual";
        descNote = "入力しましたが読み戻し確認ができませんでした（目視で確認してください）";
      }
    }
    lines.push({ label: "商品の説明", status: descStatus, note: descNote });

    // ---- 価格 -------------------------------------------------------------
    // 実 DOM（2026-11-23、ユーザー提示）: 価格エリア #js-FCNonPrePriceArea
    // の中に販売形式ラジオ name="salesmode"（#salesmode_auction = オークション、
    // もう一方がフリマ（定額））があり、形式で #price_auction / #price_buynow
    // が切り替わる。オークション側には開始価格の入力欄と「即決価格を設定する」
    // トグルの下に即決価格の入力欄（注記「この価格で商品の購入が確定し、
    // オークションが終了します」付き）。
    // 教訓: 入力欄の name 推測は外れた（開始価格のつもりが即決側に入った）。
    // 価格はラベル/注記の行から入力欄を探して直接入れる。
    const setValueDirect = (inp, v) => {
      try {
        const setter = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype, "value"
        ).set;
        setter.call(inp, String(v));
        inp.dispatchEvent(new Event("input", { bubbles: true }));
        inp.dispatchEvent(new Event("change", { bubbles: true }));
        return String(inp.value || "").replace(/[^0-9]/g, "") === String(v);
      } catch (e) {
        return false;
      }
    };
    const findInputByRowText = (needle, maxLen) => {
      const labs = Array.from(
        document.querySelectorAll("label, th, dt, div, span, p, td")
      ).filter(
        (el) =>
          FF.isVisible(el) &&
          (el.textContent || "").includes(needle) &&
          (el.textContent || "").length < (maxLen || 40)
      );
      for (const lab of labs) {
        let row = lab;
        for (let up = 0; up < 6 && row; up++) {
          const inp =
            row.querySelector &&
            row.querySelector('input[type="text"], input[type="number"], input:not([type])');
          if (inp) return inp;
          row = row.parentElement;
        }
      }
      return null;
    };
    const clickEl = (el) => {
      try {
        el.scrollIntoView({ block: "center" });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2;
        const y = r.top + r.height / 2;
        const t = document.elementFromPoint(x, y) || el;
        const opts = {
          bubbles: true, cancelable: true, view: window,
          clientX: x, clientY: y, button: 0,
        };
        for (const ty of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"]) {
          t.dispatchEvent(new MouseEvent(ty, opts));
        }
        return true;
      } catch (e) {
        try { el.click(); return true; } catch (e2) { return false; }
      }
    };

    if (data.buyNowPrice != null && data.price != null) {
      // 2 価格のオークション: まず販売形式で「オークション」を選ぶ
      // （選ばないと入力欄が揃わない — ユーザー指摘 2026-11-23）。
      const auctionRadio =
        document.getElementById("salesmode_auction") ||
        document.querySelector('input[name="salesmode"][value="auction"]');
      if (auctionRadio && !auctionRadio.checked) {
        const lab = auctionRadio.closest("label");
        if (lab) { try { lab.click(); } catch (e) { /* noop */ } }
        if (!auctionRadio.checked) {
          try { auctionRadio.click(); } catch (e) { /* noop */ }
        }
        await new Promise((r) => setTimeout(r, 600));
      }
      // 開始価格（行ラベルから探して直接入力、ダメなら従来の汎用入力）
      const startInp = findInputByRowText("開始価格", 30);
      let startOk = startInp ? setValueDirect(startInp, data.price) : false;
      if (!startOk) {
        startOk = FF.fillText(
          ['input[name*="startprice" i]', 'input[name*="price" i]', 'input[name*="start" i]', 'input[id*="price" i]'],
          ["開始価格"],
          String(data.price)
        );
      }
      lines.push({
        label: "開始価格",
        status: startOk ? "ok" : "fail",
        note: startOk
          ? "¥" + Number(data.price).toLocaleString("ja-JP")
          : "入力欄が見つかりませんでした",
      });
      // 即決価格: 注記の行から探す。見えなければトグルを開いてから探し直す。
      let winInp = findInputByRowText("この価格で商品の購入が確定", 60);
      if (winInp && startInp && winInp === startInp) winInp = null;
      if (!winInp || !FF.isVisible(winInp)) {
        const toggle = Array.from(
          document.querySelectorAll("a, button, div, span, p")
        ).find(
          (el) =>
            FF.isVisible(el) &&
            (el.textContent || "").includes("即決価格を設定する") &&
            (el.textContent || "").length < 30
        );
        if (toggle) {
          clickEl(toggle);
          await new Promise((r) => setTimeout(r, 700));
          winInp = findInputByRowText("この価格で商品の購入が確定", 60);
          if (winInp && startInp && winInp === startInp) winInp = null;
        }
      }
      if (!winInp) {
        const area = document.getElementById("price_auction");
        if (area) {
          winInp =
            Array.from(
              area.querySelectorAll('input[type="text"], input[type="number"], input:not([type])')
            ).filter((inp) => inp !== startInp && FF.isVisible(inp))[0] || null;
        }
      }
      const winOk = winInp ? setValueDirect(winInp, data.buyNowPrice) : false;
      lines.push({
        label: "即決価格",
        status: winOk ? "ok" : "fail",
        note: winOk
          ? "¥" + Number(data.buyNowPrice).toLocaleString("ja-JP")
          : "入力欄が見つからないか、値が反映されませんでした",
      });
    } else {
      // 単一価格（定額など）: 従来どおり開始価格欄へ入れる。
      const priceOk = FF.fillText(
        ['input[name*="startprice" i]', 'input[name*="price" i]', 'input[name*="start" i]', 'input[id*="price" i]'],
        ["開始価格"],
        data.price != null ? String(data.price) : null
      );
      lines.push({
        label: "開始価格",
        status: priceOk ? "ok" : "fail",
        note: priceOk ? "¥" + Number(data.price).toLocaleString("ja-JP") : data.price != null ? "入力欄が見つかりませんでした" : "コピー元に価格がありません",
      });
      lines.push({
        label: "即決価格",
        status: "manual",
        note: "手動で入力してください（必要な場合）",
      });
    }

    // 画像（単体ファイル入力が複数ある前提で配布される）
    if (data.imageUrls && data.imageUrls.length) {
      const r = await FF.attachImages(data.imageUrls, { incremental: true });
      lines.push({
        label: "画像",
        status: r.attached ? "ok" : "fail",
        note: r.attached + "枚添付" + (r.failed ? " / " + r.failed + "枚失敗" : ""),
      });
    } else {
      lines.push({ label: "画像", status: "fail", note: "コピー元に画像がありません" });
    }

    // 商品の状態（ネイティブ select をテキスト一致で試す）
    // 2026-11-17 実測: Yahoo! の状態はネイティブ select で、選択肢は
    // 未使用 / 未使用に近い / 目立った傷や汚れなし / やや傷や汚れあり /
    // 傷や汚れあり / 全体的に状態が悪い。最上位の呼び名だけが他プラットフォーム
    // と違う（Mercari 等の「新品、未使用」＝ Yahoo! の「未使用」）ため、
    // 候補に相互の表記を加えてクロスプラットフォーム複写でも選べるようにする。
    const condSel = FF.findSelect(
      ['select[name*="condition" i]', 'select[name*="state" i]', 'select[id*="condition" i]'],
      ["商品の状態", "状態"]
    );
    const condCandidates = [];
    if (data.conditionText) {
      condCandidates.push(data.conditionText);
      if (data.conditionText === "新品、未使用") condCandidates.push("未使用");
      if (data.conditionText === "未使用") condCandidates.push("新品、未使用");
    }
    const condOk = condSel && condCandidates.length
      ? FF.trySelectByText(condSel, condCandidates)
      : false;
    const condShown =
      condOk && condSel && condSel.selectedIndex >= 0
        ? condSel.options[condSel.selectedIndex].text
        : data.conditionText;
    lines.push({
      label: "商品の状態",
      status: condOk ? "ok" : "manual",
      note: condOk ? condShown : "手動" + (data.conditionText ? "（候補： " + data.conditionText + "）" : "で選択してください"),
    });

    // 配送まわり: コピー元が Yahoo! で構造化データが取れている場合だけ自動選択を試す。
    let shipHandled = false;
    if (
      data.source === "yahoo" &&
      (data.shippingMethod ||
        (data.shippingMethods && data.shippingMethods.length) ||
        data.shippingBurden ||
        data.shipFrom ||
        data.shipDays)
    ) {
      if (data.shippingMethod || (data.shippingMethods && data.shippingMethods.length)) {
        shipHandled = true;
        const list =
          data.shippingMethods && data.shippingMethods.length
            ? data.shippingMethods
            : [{ name: data.shippingMethod, official: null }];
        if (list.length > 1 || list[0].official != null) {
          const shipRes = await selectShipMethods(list);
          lines.push({
            label: "配送方法",
            status: shipRes.ok ? "ok" : "fail",
            note: shipRes.note,
          });
        } else {
          const shipRes = await selectShipMethod(data.shippingMethod);
          lines.push({
            label: "配送方法",
            status: shipRes.ok ? "ok" : "fail",
            note: shipRes.ok
              ? data.shippingMethod
              : "自動選択できませんでした（候補： " + data.shippingMethod + "） " + shipRes.diag,
          });
        }
      }
      if (data.shippingBurden) {
        shipHandled = true;
        let ok = false;
        // 会員フォームでは送料負担が <select>（選択肢は出品者/落札者）。
        // その select があれば先にそちらで合わせる。無ければ従来の
        // radio（name="shipping_dummy"）ルート（非会員フォーム）。
        const burdenText = data.shippingBurden === "seller" ? "出品者" : "落札者";
        const burdenSel = Array.from(document.querySelectorAll("select")).find((s) => {
          const texts = Array.from(s.options).map((o) => (o.textContent || "").trim());
          return texts.includes("出品者") && texts.includes("落札者");
        });
        if (burdenSel) {
          ok = FF.trySelectByText(burdenSel, [burdenText]);
        }
        const radio = ok
          ? null
          : document.querySelector(
              'input[type="radio"][name="shipping_dummy"][value="' + data.shippingBurden + '"]'
            );
        if (radio) {
          FF.clickLikeUser(radio.closest("label") || radio);
          if (!radio.checked) {
            try { radio.click(); } catch (e) { /* 下で検証する */ }
          }
          ok = radio.checked;
        }
        lines.push({
          label: "送料負担",
          status: ok ? "ok" : "fail",
          note: data.shippingBurden === "seller" ? "出品者" : "落札者",
        });
      }
      if (data.shipFrom) {
        shipHandled = true;
        const sel = document.querySelector('select[name="loc_cd"]');
        const ok = sel ? FF.trySelectByText(sel, [data.shipFrom]) : false;
        lines.push({
          label: "発送元地域",
          status: ok ? "ok" : "fail",
          note: ok && sel.selectedIndex >= 0
            ? sel.options[sel.selectedIndex].text.trim()
            : "候補： " + data.shipFrom,
        });
      }
      if (data.shipDays) {
        shipHandled = true;
        const sel = document.querySelector('select[name="shipschedule"]');
        const ok = sel ? FF.trySelectByText(sel, [data.shipDays]) : false;
        lines.push({
          label: "発送までの日数",
          status: ok ? "ok" : "fail",
          note: ok && sel.selectedIndex >= 0
            ? sel.options[sel.selectedIndex].text.trim()
            : "候補： " + data.shipDays,
        });
      }
    }
    if (!shipHandled) {
      lines.push({
        label: "配送・送料",
        status: "manual",
        note: "手動" + (data.shippingText ? "（候補： " + data.shippingText + "）" : "で選択してください"),
      });
    }

    // 終了する日時: 日付だけ最遅を選ぶ。時刻（ClosingTime）は触らない
    // （ユーザー指定 2026-11-26）。select[name="ClosingYMD"] はネイティブ
    // select で、option の value は YYYY-MM-DD（文字列の最大 = 最遅日）。
    {
      const dateSel = document.querySelector('select[name="ClosingYMD"]');
      let latest = null;
      if (dateSel) {
        for (const opt of Array.from(dateSel.options)) {
          if (opt.value && (!latest || opt.value > latest.value)) latest = opt;
        }
      }
      let ok = false;
      if (dateSel && latest) {
        if (dateSel.value !== latest.value) {
          FF.trySelectByText(dateSel, [latest.textContent.trim()]);
        }
        ok = dateSel.value === latest.value;
      }
      lines.push({
        label: "終了する日時",
        status: ok ? "ok" : "manual",
        note: ok
          ? latest.textContent.trim() + "（最遅の日付・時刻は変更なし）"
          : "手動で選択してください",
      });
    }

    // カテゴリ: 選択済みで候補と一致すれば OK。未選択なら保留データを置き、
    // このページの入力を全部終えたあとで選択ページへ遷移する（最後に処理）。
    let pendingCategoryNav = null;
    const catSegments = data.categoryText
      ? data.categoryText.split(/[>＞]+/).map((s) => s.trim()).filter(Boolean)
      : [];
    const catLeaf = catSegments.length ? catSegments[catSegments.length - 1] : "";
    const catInput = document.querySelector('input[name="category"]');
    const catTextEl = document.querySelector(".Category__text");
    const catShown = catTextEl ? (catTextEl.textContent || "").trim() : "";
    if (
      data.categoryText &&
      catInput && catInput.value && catInput.value !== "0" &&
      catShown.includes(catLeaf)
    ) {
      lines.push({ label: "カテゴリ", status: "ok", note: catShown });
      try { await chrome.storage.local.remove(CATEGORY_PENDING_KEY); } catch (e) { /* noop */ }
    } else if (data.categoryText) {
      lines.push({
        label: "カテゴリ",
        status: "manual",
        note: "このあと選択ページで自動選択します（候補： " + data.categoryText + "）",
      });
      pendingCategoryNav = { segments: catSegments };
    } else {
      lines.push({ label: "カテゴリ", status: "manual", note: "手動で選択してください" });
    }

    // ブランド・シリーズ: カテゴリ起因の Yahoo 自動入力が残っていたら
    // 空にする (カテゴリ往復が要る場合は戻り側でも同じ処理をする)。
    // カテゴリ未選択でこれから選択ページへ遷移する場合は、自動入力は
    // まだ発生し得ないのでここでは待たない (最大12秒のポーリングが
    // 遷移前の無駄な待ち時間になる。2026-12-06 ユーザー指摘で判明)。
    // 復帰側で必ず処理する。
    if (!pendingCategoryNav) {
      const bsLine = await clearCatalogBrandSeries().catch(() => null);
      if (bsLine) lines.push(bsLine);
    }

    lines.push({
      label: "送信前確認",
      status: "manual",
      note: "内容を確認してから出品してください（自動送信はしません）",
    });

    FF.showPanel(
      "Yahoo!オークション 出品フォーム入力結果 (v" + VERSION + ")",
      lines,
      data && data.managerTask ? { taskId: data.managerTask.id } : undefined
    );

    // カテゴリ未選択なら、保留データを置いて選択ページへ遷移する。
    if (pendingCategoryNav) {
      try {
        await chrome.storage.local.set({
          [CATEGORY_PENDING_KEY]: {
            segments: pendingCategoryNav.segments,
            path: data.categoryText,
            // 復帰後の配送方法の再適用に使うため、入力時点で使った
            // 配送リストを保留データにも持たせる（復帰時にコピーデータを
            // 読み直すと単一方法に化けることがあったため、こちらを正とする）。
            shipList:
              data.shippingMethods && data.shippingMethods.length
                ? data.shippingMethods
                : data.shippingMethod
                  ? [{ name: data.shippingMethod, official: null }]
                  : null,
            at: Date.now(),
          },
        });
      } catch (e) {
        /* 置けなければ遷移しない（手動選択に倒れる） */
        pendingCategoryNav = null;
      }
      if (pendingCategoryNav) {
        setTimeout(() => {
          const btn =
            document.getElementById("acMdCateChange") ||
            document.querySelector(".Category__button");
          if (btn) FF.clickLikeUser(btn);
        }, 900);
      }
    }
  }

  // ---- 管理プログラムの自動出品タスク (別アカウントへのコピー出品) ----
  // background がこのタブ宛に FurimaManagerAutoFill メッセージを
  // 送った場合だけ発火する (v0.1.62。旧来の storage 放送は残留
  // ページが他タスクの要求を横取りする競合面があったため廃止)。
  // 通常の手動コピー&入力では絶対に送信しない。結果は storage の
  // lastSubmitReport に残し、background が拾って管理プログラムへ
  // 返す (Mercari 版と同じ契約)。
  const YAHOO_TASK_FLOW_KEY = "yahooTaskFlow";

  async function writeYahooSubmitReport(req, patch) {
    try {
      await chrome.storage.local.set({
        lastSubmitReport: Object.assign(
          { at: Date.now(), taskId: req.managerTaskId, url: location.href },
          patch
        ),
      });
    } catch (e) { /* noop */ }
    try {
      const st = await chrome.storage.local.get("lastFillReport");
      const fr = st.lastFillReport;
      // 自分のタスクの入力レポートにだけ自動出品の結果行を足す。手動
      // コピーのレポートに他タスクの失敗を塗らない (2026-12-03 実害)。
      if (fr && Array.isArray(fr.lines) && fr.taskId && fr.taskId === req.managerTaskId) {
        FF.showPanel(fr.title || "Yahoo!オークション 出品フォーム入力結果", [
          ...fr.lines.filter((l) => l.label !== "自動出品"),
          {
            label: "自動出品",
            status: patch.ok ? "ok" : "fail",
            note: patch.ok ? "出品しました" : (patch.message || "失敗しました"),
          },
        ]);
      }
    } catch (e) { /* noop */ }
  }

  function visibleButtonText(el) {
    return (el.innerText || el.value || "").replace(/\s+/g, " ").trim();
  }

  function visibleButtons() {
    const visible = (el) => {
      const s = getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
    };
    return Array.from(
      document.querySelectorAll('button, input[type="submit"], input[type="button"]')
    ).filter(visible);
  }

  function dumpVisibleButtons() {
    try {
      const texts = visibleButtons()
        .map((el) => visibleButtonText(el))
        .filter(Boolean)
        .slice(0, 25);
      return texts.length ? " ページ上のボタン: " + texts.join(" / ") : "";
    } catch (e) {
      return "";
    }
  }

  // 入力フォームの進行ボタン。実機確認 (2026-12-02): このフォームに
  // 「出品する」ボタンは無く、<input type="button" id="submit_form_btn"
  // class="Button Button--proceed" value="確認する"> で確認ページへ進む。
  function findYahooProceedButton() {
    const byId = document.getElementById("submit_form_btn");
    if (byId && visibleButtons().includes(byId)) return byId;
    const cands = visibleButtons();
    return (
      cands.find(
        (el) => el.classList.contains("Button--proceed") && visibleButtonText(el).includes("確認する")
      ) ||
      cands.find((el) => {
        const t = visibleButtonText(el);
        return t.includes("出品する") && !t.includes("キャンセル") && !t.includes("一時保存") && !t.includes("修正する");
      }) ||
      null
    );
  }

  // 確認 (プレビュー) ページの最終ボタン。編集フローの js-btnEditSubmit と
  // 同じ命名パターン (js-btnSubmit) を優先し、無ければ「出品する」文言で探す。
  function findYahooConfirmButton() {
    const cands = visibleButtons();
    return (
      cands.find((el) => el.classList.contains("js-btnSubmit") || el.classList.contains("btnSubmit")) ||
      cands.find((el) => {
        const t = visibleButtonText(el);
        return t.includes("出品する") && !t.includes("修正する") && !t.includes("キャンセル") && !t.includes("一時保存");
      }) ||
      null
    );
  }

  function findYahooCompletionUrl() {
    const bodyText = (document.body && document.body.innerText) || "";
    if (!/出品が完了|出品手続きが完了|出品できました/.test(bodyText)) return null;
    const anchors = Array.from(document.querySelectorAll('a[href*="/jp/auction/"]'));
    for (const a of anchors) {
      const m = String(a.getAttribute("href") || "").match(/\/jp\/auction\/([a-zA-Z]?\d+)/);
      if (m) return "https://auctions.yahoo.co.jp/jp/auction/" + m[1];
    }
    return null;
  }

  function findYahooFormError() {
    const visible = (el) => {
      const s = getComputedStyle(el);
      return s.display !== "none" && s.visibility !== "hidden" && el.getClientRects().length > 0;
    };
    const els = Array.from(
      document.querySelectorAll('[class*="error" i], [class*="alert" i], [role="alert"]')
    ).filter(visible);
    for (const el of els) {
      const t = (el.innerText || "").replace(/\s+/g, " ").trim();
      if (t.length >= 4 && t.length <= 200 && /必須|入力してください|選択してください|出品できません|エラーが発生/.test(t)) {
        return t;
      }
    }
    return null;
  }

  async function submitYahooListing(req) {
    const btn = findYahooProceedButton();
    if (!btn) {
      await writeYahooSubmitReport(req, {
        ok: false,
        message: "出品ボタン（確認する）が見つかりませんでした。" + dumpVisibleButtons(),
      });
      return;
    }
    // 「確認する」で確認ページへ画面遷移すると、この content script は
    // 終了する。遷移先で処理を引き継げるよう、進行状態を保存してから押す。
    try {
      await chrome.storage.local.set({
        [YAHOO_TASK_FLOW_KEY]: {
          managerTaskId: req.managerTaskId,
          autoSubmit: true,
          productNo: req.productNo || null,
          sourceItemId: req.sourceItemId || null,
          flowAt: req.flowAt || Date.now(),
          stage: "preview",
          at: Date.now(),
        },
      });
    } catch (e) { /* noop */ }
    FF.clickLikeUser(btn);
    // 遷移しないケース (その場で完了/エラー) だけここで拾う。
    const deadline = Date.now() + 25 * 1000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 2000));
      const doneUrl = findYahooCompletionUrl();
      if (doneUrl) {
        try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
        await writeYahooSubmitReport(req, { ok: true, listingUrl: doneUrl, message: "出品しました" });
        return;
      }
      const err = findYahooFormError();
      if (err) {
        try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
        await writeYahooSubmitReport(req, { ok: false, message: "出品できませんでした: " + err });
        return;
      }
    }
    if (findYahooProceedButton()) {
      // 25 秒経ってもまだフォーム上にいる = クリックが効かなかった。
      try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
      await writeYahooSubmitReport(req, {
        ok: false,
        message: "確認するを押しましたが画面が遷移しませんでした",
      });
    }
    // 遷移した場合はこのまま終了し、遷移先の再開ブロックが引き継ぐ。
  }

  // 確認ページ・完了ページへ遷移した後の再開処理。stage: "preview" の
  // 間は最終ボタン (出品する) を探して 1 回だけ押し、stage を "confirm"
  // に進める。完了を検知したらレポートを書いてフローを消す。
  async function resumeYahooSubmitFlow() {
    let flow = null;
    try {
      const fs = await chrome.storage.local.get(YAHOO_TASK_FLOW_KEY);
      flow = fs[YAHOO_TASK_FLOW_KEY];
    } catch (e) { /* noop */ }
    if (!flow || !flow.autoSubmit || !flow.stage) return;
    if (Date.now() - (flow.at || 0) > 10 * 60 * 1000) return;
    const deadline = Date.now() + 90 * 1000;
    let clicked = flow.stage === "confirm";
    while (Date.now() < deadline) {
      const doneUrl = findYahooCompletionUrl();
      if (doneUrl) {
        try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
        await writeYahooSubmitReport(flow, { ok: true, listingUrl: doneUrl, message: "出品しました" });
        return;
      }
      const err = findYahooFormError();
      if (err) {
        try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
        await writeYahooSubmitReport(flow, { ok: false, message: "出品できませんでした: " + err });
        return;
      }
      if (!clicked) {
        const b = findYahooConfirmButton();
        if (b) {
          clicked = true;
          flow.stage = "confirm";
          flow.at = Date.now();
          try { await chrome.storage.local.set({ [YAHOO_TASK_FLOW_KEY]: flow }); } catch (e) { /* noop */ }
          FF.clickLikeUser(b);
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
    await writeYahooSubmitReport(flow, {
      ok: false,
      message:
        "出品結果を確認できませんでした（確認ページでタイムアウト）。" + dumpVisibleButtons(),
    });
  }

  // 入力レポートを確認してから送信フェーズへ進める。失敗項目や
  // カテゴリ未選択があれば送信しない (Mercari 版と同じガード)。
  async function maybeSubmitYahoo(req) {
    try { await chrome.storage.local.remove(YAHOO_TASK_FLOW_KEY); } catch (e) { /* noop */ }
    if (!req.autoSubmit) return;
    // 入力レポートの storage 書き込みは非同期 (fire-and-forget) なので、
    // このタスク開始以降のレポートが届くまで少し待つ。古いレポートで
    // 判定しないための鮮度チェック。
    let fr = null;
    for (let i = 0; i < 8; i++) {
      try {
        const st = await chrome.storage.local.get("lastFillReport");
        if (st.lastFillReport && st.lastFillReport.at >= (req.flowAt || 0)) {
          fr = st.lastFillReport;
          break;
        }
      } catch (e) { /* noop */ }
      await new Promise((r) => setTimeout(r, 1000));
    }
    const lines = fr && Array.isArray(fr.lines) ? fr.lines : [];
    const fails = lines.filter((l) => l.status === "fail");
    const catLine = lines.find((l) => l.label === "カテゴリ");
    if (!fr || fails.length || (catLine && catLine.status !== "ok")) {
      const reasons = fails.map((l) => l.label);
      if (catLine && catLine.status !== "ok") reasons.push("カテゴリ未選択");
      await writeYahooSubmitReport(req, {
        ok: false,
        message:
          "入力に問題があるため出品しませんでした: " +
          (reasons.length ? reasons.join(", ") : "入力レポートなし"),
      });
      return;
    }
    await submitYahooListing(req);
  }

  // ボタンはトップフレームだけに置く（子フレームでは message 連携のみ）。
  if (window === window.top) {
    FF.mountFillButton(handleFill, null, "yahoo");
    // 管理タスクの自動開始 (v0.1.62): background がこのタブ宛に
    // FurimaManagerAutoFill を送ったら、コピーデータの管理タスク印
    // と照合してから自動入力 → (カテゴリ往復を挟む場合は戻り側で)
    // 送信へ進む。手動コピーの autoFillRequest (managerTaskId なし)
    // は lib/fill.js の watcher 管轄で、ここでは一切触らない
    // (2026-12-03 実害の再発防止)。
    let yahooManagerFillInProgress = false;
    async function startYahooManagerTask(req) {
      const flowAt = Date.now();
      try {
        // フォームの描画を少し待つ (メッセージ到着直後は未描画の
        // ことがある)。揃わなくても handleFill 側の判定に倒す。
        await FF.waitFor(
          () =>
            document.readyState === "complete" &&
            !!document.querySelector("input, textarea"),
          30000,
          500
        ).catch(() => null);
        const data = await FC.load();
        const mt = data && data.managerTask;
        if (!data || !mt || mt.id !== req.managerTaskId) {
          await writeYahooSubmitReport(req, {
            ok: false,
            message: "このタブの商品データが管理タスクと一致しません",
          });
          return;
        }
        await chrome.storage.local.set({
          [YAHOO_TASK_FLOW_KEY]: {
            managerTaskId: req.managerTaskId,
            autoSubmit: !!req.autoSubmit,
            productNo: req.productNo || null,
            sourceItemId: req.sourceItemId || null,
            flowAt,
            at: Date.now(),
          },
        });
        await handleFill();
        // カテゴリ選択ページへ遷移する場合は、戻り側の照合後に続行する。
        let navPending = false;
        try {
          const p = await chrome.storage.local.get(CATEGORY_PENDING_KEY);
          navPending = !!p[CATEGORY_PENDING_KEY];
        } catch (e) { /* noop */ }
        if (navPending) return;
        await maybeSubmitYahoo({ ...req, flowAt });
      } catch (e) {
        await writeYahooSubmitReport(req, {
          ok: false,
          message: String((e && e.message) || e),
        });
      }
    }
    if (typeof chrome !== "undefined" && chrome.runtime && chrome.runtime.onMessage) {
      chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
        if (!msg || msg.type !== "FurimaManagerAutoFill") return false;
        const req = msg.request || {};
        if (!req.managerTaskId) {
          sendResponse({ ok: false, error: "管理タスクの自動出品情報が不正です" });
          return false;
        }
        if (yahooManagerFillInProgress) {
          sendResponse({ ok: false, error: "このタブでは既に自動入力を実行中です" });
          return false;
        }
        yahooManagerFillInProgress = true;
        // 開始受理だけ即答する。結果は lastSubmitReport 経由で
        // background が拾う (カテゴリ遷移でこのスクリプトが
        // 終了してもチャネルを保持しない)。
        startYahooManagerTask(req).finally(() => {
          yahooManagerFillInProgress = false;
        });
        sendResponse({ ok: true });
        return false;
      });
    }
    // 確認ページ/完了ページへ遷移してきた場合は送信フローを再開する。
    resumeYahooSubmitFlow();
    // カテゴリ選択ページから戻ってきたら、保留データと実際の選択を照合する。
    (async () => {
      for (let i = 0; i < 5; i++) {
        let pending = null;
        try {
          const res = await chrome.storage.local.get(CATEGORY_PENDING_KEY);
          pending = res[CATEGORY_PENDING_KEY] || null;
        } catch (e) {
          /* 読めなければ諦める */
        }
        if (!pending || !pending.segments || !pending.segments.length) return;
        const catInput = document.querySelector('input[name="category"]');
        const catTextEl = document.querySelector(".Category__text");
        const shown = catTextEl ? (catTextEl.textContent || "").trim() : "";
        const leaf = pending.segments[pending.segments.length - 1];
        if (catInput && catInput.value && catInput.value !== "0" && shown.includes(leaf)) {
          try { await chrome.storage.local.remove(CATEGORY_PENDING_KEY); } catch (e) { /* noop */ }
          FC.ui.showToast("カテゴリを自動選択しました：" + (pending.path || shown));
          // 配送方法の再確認: カテゴリ選択ページへの遷移・復帰で配送方法の
          // チェック状態がリセットされることがある（実測 2026-11-26:
          // パネルは OK でも復帰後のフォームは未選択だった）。コピーデータと
          // 現在の状態を照合し、消えていたらもう一度だけ適用する。
          let shipFix = null;
          try {
            // 配送リストは保留データ（入力時点で保存したもの）を正とし、
            // 無い場合だけコピーデータを読み直す。
            let list =
              pending.shipList && pending.shipList.length ? pending.shipList : null;
            if (!list) {
              const d = await FC.load();
              if (
                d &&
                d.source === "yahoo" &&
                (d.shippingMethod || (d.shippingMethods && d.shippingMethods.length))
              ) {
                list =
                  d.shippingMethods && d.shippingMethods.length
                    ? d.shippingMethods
                    : [{ name: d.shippingMethod, official: null }];
              }
            }
            if (list) {
              // 配送セクションの描画を待ってから照合する（復帰直後は
              // カードがまだ描画されておらず空振りすることがある）。
              for (let w = 0; w < 12; w++) {
                if (
                  collectMemberCards().length ||
                  document.querySelector('input[name="shipmethod_dummy"]')
                ) {
                  break;
                }
                await new Promise((r) => setTimeout(r, 500));
              }
              // Yahoo の下書き復元は遅れて完了することがある（実測
              // 2026-11-26: 「その他」ブロックが判定の直後に戻ってきた）。
              // 最大 3 秒だけ待って状態が揃えば再適用は不要（ユーザーの
              // 指定 2026-11-26: 待ちは 3 秒で十分）。
              for (let w = 0; w < 6 && !verifyShipState(list); w++) {
                await new Promise((r) => setTimeout(r, 500));
              }
              if (!verifyShipState(list)) {
                const res =
                  list.length > 1 || list[0].official != null
                    ? await selectShipMethods(list)
                    : await selectShipMethod(list[0].name, {
                        prefer:
                          list[0].official === true
                            ? "card"
                            : list[0].official === false
                              ? "other"
                              : null,
                      });
                shipFix = {
                  status: res.ok ? "ok" : "fail",
                  note:
                    (res.note ||
                      (res.ok
                        ? list
                            .map((m) => (m.official ? "おてがる配送" : "") + m.name)
                            .join("＋")
                        : "自動選択できませんでした（候補：" +
                          list[0].name +
                          "） " +
                          (res.diag || ""))) +
                    "（カテゴリ復帰後に再適用・" +
                    list.length +
                    "件）",
                };
              }
            }
          } catch (e) { /* noop */ }
          // 結果パネルはカテゴリ選択ページへの遷移で DOM ごと消えてしまう
          // （表示されるのは遷移前の 1 秒弱だけ）。戻ってきたら、保存済みの
          // レポートのカテゴリ行を OK に差し替えてパネルを再表示する。
          try {
            const repRes = await chrome.storage.local.get("lastFillReport");
            const rep = repRes.lastFillReport;
            if (rep && Array.isArray(rep.lines)) {
              let lines = rep.lines.map((l) => {
                if (l.label === "カテゴリ") {
                  return { label: l.label, status: "ok", note: pending.path || shown };
                }
                if (l.label === "配送方法" && shipFix) {
                  return { label: l.label, status: shipFix.status, note: shipFix.note };
                }
                return l;
              });
              // カテゴリ確定で Yahoo がブランド・シリーズを自動入力する
              // ことがあるので、復帰側でもクリアして行を差し替える
              // (showPanel 経由で lastFillReport に残り、送信ガードの
              // 判定対象になる)。
              const bsLine = await clearCatalogBrandSeries().catch(() => null);
              if (bsLine) {
                lines = lines.filter((l) => l.label !== "ブランド・シリーズ");
                lines.push(bsLine);
              }
              FF.showPanel(
                rep.title || "Yahoo!オークション 出品フォーム入力結果",
                lines,
                rep.taskId ? { taskId: rep.taskId } : undefined
              );
            }
          } catch (e) { /* noop */ }
          // 管理タスクの送信フェーズはカテゴリ往復を跨いでここで続行
          // する (カテゴリ照合が済んだこの時点でだけ進める)。
          try {
            const fs = await chrome.storage.local.get(YAHOO_TASK_FLOW_KEY);
            const flow = fs[YAHOO_TASK_FLOW_KEY];
            if (flow && Date.now() - (flow.at || 0) < 10 * 60 * 1000) {
              await maybeSubmitYahoo(flow);
            }
          } catch (e) { /* noop */ }
          return;
        }
        await new Promise((r) => setTimeout(r, 1500));
      }
    })();
  }
})();
