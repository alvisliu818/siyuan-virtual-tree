// 已索引图片关键词搜索弹窗（ai-image-analyzer searchModal.ts 按功能并入）
// 空格分隔多个关键词，任一关键词命中关键词文本或图片路径即返回；回车或点击打开图片页签。
import {Dialog, showMessage} from "siyuan";
import {clearAllImageAiIndexes, listAllImageAiIndexes, searchImageAiIndexes, type ImageAiIndex, type ImageIndexSearchResult} from "../api/image-index";
import {openImageTab} from "../tabs/image-tab";
import {imageIndexSummary, clearImageIndexManifestCache} from "../api/image-index";
import {basename} from "../utils/path";

const MAX_RENDER = 120;

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openImageKeywordSearchDialog(plugin: any): Dialog {
    const dialog = new Dialog({
        title: "按关键词搜索已索引图片",
        content: `<div class="b3-dialog__content syfe-image-search">
            <div class="syfe-image-search__bar">
                <input class="b3-text-field fn__flex-1" id="syfe-image-search-input" type="text"
                    placeholder="输入关键词（空格分隔，任一匹配；如：猫 户外 蓝天）" spellcheck="false">
                <button type="button" class="b3-button b3-button--outline" id="syfe-image-search-clear">清空索引</button>
            </div>
            <div class="syfe-image-search__status" id="syfe-image-search-status">正在加载图片索引…</div>
            <div class="syfe-image-search__results" id="syfe-image-search-results"></div>
            <div class="syfe-image-search__foot">
                <span class="syfe-image-search__tips">↑↓ 选择 · Enter 打开 · Esc 关闭</span>
                <button type="button" class="b3-button b3-button--cancel" id="syfe-image-search-close">关闭</button>
            </div>
        </div>`,
        width: "680px",
        height: "580px",
    });
    const root = dialog.element;
    const input = root.querySelector("#syfe-image-search-input") as HTMLInputElement;
    const statusEl = root.querySelector("#syfe-image-search-status") as HTMLElement;
    const resultsEl = root.querySelector("#syfe-image-search-results") as HTMLElement;
    const clearBtn = root.querySelector("#syfe-image-search-clear") as HTMLButtonElement;
    const closeBtn = root.querySelector("#syfe-image-search-close") as HTMLButtonElement;

    let allEntries: ImageAiIndex[] = [];
    let currentResults: ImageIndexSearchResult[] = [];
    let selected = -1;
    let closed = false;

    const openResult = (res: ImageIndexSearchResult | undefined) => {
        if (!res) return;
        try {
            openImageTab(plugin, res.index.path);
            dialog.destroy();
        } catch (e) {
            showMessage(`打开图片失败：${(e as Error)?.message || e}`, 3000, "error");
        }
    };

    const syncSelection = () => {
        resultsEl.querySelectorAll<HTMLElement>(".syfe-image-search__item").forEach((el, i) => {
            el.classList.toggle("is-selected", i === selected);
        });
        const active = resultsEl.querySelector<HTMLElement>(".syfe-image-search__item.is-selected");
        active?.scrollIntoView({block: "nearest"});
    };

    const render = () => {
        const query = input.value.trim();
        if (!query) {
            currentResults = [];
            selected = -1;
            statusEl.textContent = allEntries.length
                ? `已索引 ${allEntries.length} 张图片；输入关键词开始搜索`
                : "还没有已索引的图片：先对图片执行「AI 识图」生成索引";
            resultsEl.innerHTML = allEntries.length
                ? `<div class="syfe-image-search__empty">支持按标题、描述、标签、物体、场景、颜色、OCR 文字与文件路径检索</div>`
                : `<div class="syfe-image-search__empty">索引生成方式：在文件树图片右键菜单选择「AI 识图 → 分析图片」，或打开图片后点击工具栏「AI 识图」</div>`;
            return;
        }
        currentResults = searchImageAiIndexes(allEntries, query).slice(0, MAX_RENDER);
        selected = currentResults.length ? 0 : -1;
        statusEl.textContent = currentResults.length
            ? `找到 ${currentResults.length} 张匹配图片（共 ${allEntries.length} 张已索引）`
            : `没有匹配「${query}」的图片（共 ${allEntries.length} 张已索引）`;
        if (!currentResults.length) {
            resultsEl.innerHTML = `<div class="syfe-image-search__empty">换个关键词试试；多个关键词用空格分隔，任一命中即可</div>`;
            return;
        }
        resultsEl.innerHTML = currentResults.map((res, i) => {
            const idx = res.index;
            return `<button type="button" class="syfe-image-search__item${i === 0 ? " is-selected" : ""}" data-index="${i}" title="${escapeHTML(idx.path)}">
                <span class="syfe-image-search__item-title">${escapeHTML(idx.title || basename(idx.path))}</span>
                <span class="syfe-image-search__item-path">${escapeHTML(idx.path)}</span>
                <span class="syfe-image-search__item-summary">${escapeHTML(imageIndexSummary(idx).slice(0, 220))}</span>
                <span class="syfe-image-search__item-matched">${escapeHTML(res.matched.join(" · "))}</span>
            </button>`;
        }).join("");
        resultsEl.querySelectorAll<HTMLElement>(".syfe-image-search__item").forEach(el => {
            el.addEventListener("click", () => openResult(currentResults[Number(el.dataset.index)]));
            el.addEventListener("mouseenter", () => {
                selected = Number(el.dataset.index);
                syncSelection();
            });
        });
    };

    input.addEventListener("input", render);
    input.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "ArrowDown") {
            e.preventDefault();
            if (!currentResults.length) return;
            selected = (selected + 1) % currentResults.length;
            syncSelection();
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (!currentResults.length) return;
            selected = (selected - 1 + currentResults.length) % currentResults.length;
            syncSelection();
        } else if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            openResult(currentResults[selected >= 0 ? selected : 0]);
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            dialog.destroy();
        }
    });
    clearBtn.addEventListener("click", async () => {
        if (!allEntries.length) {
            showMessage("当前没有已索引的图片", 2400, "info");
            return;
        }
        if (!window.confirm(`确定清空全部 ${allEntries.length} 张图片的 AI 索引缓存吗？将删除对应侧车索引文件并清空索引清单，操作不可撤销。`)) return;
        clearBtn.disabled = true;
        try {
            const count = await clearAllImageAiIndexes(plugin);
            clearImageIndexManifestCache();
            allEntries = await listAllImageAiIndexes(plugin);
            render();
            showMessage(`已清空 ${count} 张图片的 AI 索引缓存`, 2600, "info");
        } catch (e) {
            showMessage(`清空失败：${(e as Error)?.message || e}`, 3500, "error");
        } finally {
            clearBtn.disabled = false;
        }
    });
    closeBtn.addEventListener("click", () => dialog.destroy());

    // Dialog.destroy 会被 close 触发；拦截后再置 closed，异步加载回来不再写已销毁 DOM
    const origDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        closed = true;
        origDestroy();
    };

    void (async () => {
        try {
            allEntries = await listAllImageAiIndexes(plugin);
        } catch (e) {
            if (!closed) statusEl.textContent = `读取索引失败：${(e as Error)?.message || e}`;
            return;
        }
        if (closed) return;
        render();
        try {
            input.focus();
        } catch {
            // 忽略
        }
    })();
    return dialog;
}