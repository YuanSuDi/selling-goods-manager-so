// readers/amazon.js
// Amazon.co.jp の商品ページからタイトル・説明・画像を読み取り、
// メルカリ出品用にコピーする（2026-12-10 ユーザー要望）。
// 価格・カテゴリ・状態・配送は対象外（出品フォームで手動選択）。
// 画像は #altImages のサムネイル URL のサイズ指定サフィックスを
// ._AC_SL1500_ に差し替えて大きい画像を狙う。m.media-amazon.com は
// Access-Control-Allow-Origin: * を返すため、ページ文脈の fetch で
// バイト列を取り込める（実測 2026-12-10）。
(() => {
  "use strict";
  const FC = window.FurimaCopy;
  if (!FC) return;

  const TITLE_LIMIT = 40; // メルカリのタイトル上限
  const DESC_LIMIT = 1000; // メルカリの説明文上限（切り詰め自体は filler が行う）
  const IMAGE_LIMIT = 20; // メルカリの画像上限

  function onProductPage() {
    return (
      /\/(dp|gp\/product)\//.test(location.pathname) &&
      !!document.getElementById("productTitle")
    );
  }

  function extractTitle() {
    const t = FC.dom.text(["#productTitle"]) || FC.dom.meta("og:title");
    return t ? t.replace(/\s+/g, " ").trim() : null;
  }

  // サムネイル URL のサイズ指定（._AC_US40_.jpg / ._SS40_.jpg /
  // ._AC_SR38,50_.jpg 等）を SL1500 に差し替える。差し替えできない
  // 形の URL はそのまま返す（壊れた URL を作らない）。
  function hiResUrl(raw) {
    if (!raw || typeof raw !== "string") return null;
    return raw.replace(/\._[A-Z0-9_,]+_\.(jpg|jpeg|png|webp)$/i, "._AC_SL1500_.$1");
  }

  function extractImages() {
    const out = [];
    const seen = new Set();
    const push = (raw) => {
      const u = hiResUrl(raw);
      if (!u) return;
      // サフィックスを除いた画像 ID で重複除去（同じ写真のサイズ違い対策）。
      const key = u.replace(/\._[A-Z0-9_,]+_\./i, ".");
      if (seen.has(key)) return;
      seen.add(key);
      out.push(u);
    };
    document
      .querySelectorAll("#altImages li img, #imageBlockThumbnails img")
      .forEach((img) => {
        const li = img.closest("li");
        const cls = ((li && li.className) || "") + " " + (img.className || "");
        if (/video|360/i.test(cls)) return; // 動画・360度ビューのサムネイルは除外
        push(img.getAttribute("src"));
      });
    if (!out.length) {
      const main = document.querySelector("#landingImage, #imgBlkFront");
      if (main) push(main.getAttribute("data-old-hires") || main.getAttribute("src"));
      if (!out.length) push(FC.dom.meta("og:image"));
    }
    return out;
  }

  function extractDescription() {
    const parts = [];
    // 「この商品について」の要点（隠れている分も含めて全部取る）。
    const bullets = [];
    document
      .querySelectorAll("#feature-bullets li span.a-list-item")
      .forEach((el) => {
        const t = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (!t) return;
        if (/^›/.test(t) || /もっと見る/.test(t)) return; // 展開用リンクは除外
        bullets.push(t);
      });
    if (bullets.length) parts.push(bullets.join("\n"));
    // 「商品の説明」本文。
    const descEl = document.querySelector(
      "#productDescription, #bookDescription_feature_div"
    );
    if (descEl) {
      const t = (descEl.innerText || "")
        .replace(/\n{3,}/g, "\n\n")
        .trim()
        .replace(/^商品の説明\s*\n?/, "")
        .trim();
      if (t) parts.push(t);
    }
    return parts.length ? parts.join("\n\n") : null;
  }

  async function handleCopy() {
    const title = extractTitle();
    const description = extractDescription();
    const allImages = extractImages();
    const imageUrls = allImages.slice(0, IMAGE_LIMIT);
    if (!title && !imageUrls.length) {
      FC.ui.showToast("商品情報を読み取れませんでした（タイトル・画像が見つかりません）");
      throw new Error("amazon extract failed: no title/images");
    }
    const saved = await FC.save({
      source: "amazon",
      sourceUrl: location.href,
      title,
      description,
      price: null,
      imageUrls,
      conditionText: null,
      categoryText: null,
      shippingText: null,
    });
    console.log("[FurimaCopy] amazon", {
      titleLen: title ? title.length : 0,
      descLen: description ? description.length : 0,
      images: allImages.length,
    });
    FC.ui.showToast("コピーしました。画像を取り込み中…");
    let okCount = 0;
    try {
      const items = await FC.captureImages(
        (saved.imageUrls || []).map((u) => ({ key: u, urls: [u] })),
        saved.sourceUrl
      );
      okCount = items.filter((x) => x.base64).length;
    } catch (e) {
      console.warn("[FurimaCopy] captureImages failed", e);
    }
    const warns = [];
    if (title && title.length > TITLE_LIMIT) {
      warns.push("タイトル" + title.length + "文字（上限" + TITLE_LIMIT + "文字）");
    }
    if (description && description.length > DESC_LIMIT) {
      warns.push(
        "説明文" + description.length + "文字（" + DESC_LIMIT + "文字で切り詰められます）"
      );
    }
    if (allImages.length > IMAGE_LIMIT) {
      warns.push("画像は先頭" + IMAGE_LIMIT + "枚まで");
    }
    FC.ui.showToast(
      "コピーしました：" +
        (saved.title || "（タイトル不明）") +
        "（画像" + saved.imageUrls.length + "枚 / 取込" + okCount + "枚）" +
        (warns.length ? " ⚠ " + warns.join("、") : "")
    );
  }

  FC.ui.mountButton(handleCopy, onProductPage, ["mercari"]);
})();
