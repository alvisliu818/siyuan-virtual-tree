// 跨录音搜索标记与章节：按标签 / 录音名 / 备注查找，点击结果打开对应媒体并从该时间点播放。
// 参考 audio-recorder 的 MarkerSearchIndex + MarkerSearchModal。
import {Dialog, showMessage} from "siyuan";
import {collectMarkerHits, loadAllMarks, searchMarkerHits, formatMarkerTime, type MarkerHit} from "../utils/media-marks";
import {setPendingRef} from "../utils/file-ref";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openMarkerSearchDialog(plugin: any): Dialog {
    const dialog = new Dialog({
        title: "搜索标记与章节",
        width: "680px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-marker-search">
            <div class="syfe-marker-search__head">
                <input class="b3-text-field syfe-marker-search__input" placeholder="搜索标签、录音名或备注（支持模糊匹配）" autocomplete="off">
                <div class="syfe-marker-search__meta" data-role="meta">正在读取标记…</div>
            </div>
            <div class="syfe-marker-search__list" data-role="list"></div>
        </div>`,
    });
    const el = dialog.element;
    const input = el.querySelector(".syfe-marker-search__input") as HTMLInputElement;
    const metaEl = el.querySelector("[data-role='meta']") as HTMLElement;
    const listEl = el.querySelector("[data-role='list']") as HTMLElement;
    let hits: MarkerHit[] = [];
    let results: MarkerHit[] = [];
    let activeIndex = 0;

    const choose = (hit: MarkerHit) => {
        setPendingRef(hit.path, {path: hit.path, t: hit.time});
        dialog.destroy();
        try {
            if (typeof plugin?.openMedia === "function") plugin.openMedia(hit.path);
            else if (typeof plugin?.openFile === "function") plugin.openFile(hit.path);
        } catch (e: any) {
            showMessage(`打开失败：${e?.message || e}`, 3200, "error");
        }
    };

    const rowHtml = (hit: MarkerHit, index: number) => {
        const kindLabel = hit.kind === "chapter" ? (hit.auto ? "AI 章节" : "章节") : "书签";
        const note = hit.note ? ` · ${esc(hit.note)}` : "";
        const color = hit.color ? ` syfe-marker-search__dot--${hit.color}` : "";
        return `<div class="syfe-marker-search__row${index === activeIndex ? " is-active" : ""}" data-idx="${index}">
            <span class="syfe-marker-search__dot${color}"></span>
            <span class="syfe-marker-search__kind syfe-marker-search__kind--${hit.kind}">${kindLabel}</span>
            <span class="syfe-marker-search__title">${esc(hit.label || "(未命名)")}</span>
            <span class="syfe-marker-search__where">${esc(hit.recordingName)} · ${formatMarkerTime(hit.time)}${note}</span>
        </div>`;
    };

    const render = () => {
        const query = input.value;
        results = searchMarkerHits(hits, query);
        if (activeIndex >= results.length) activeIndex = Math.max(0, results.length - 1);
        if (hits.length === 0) {
            metaEl.textContent = "还没有任何标记";
            listEl.innerHTML = `<div class="syfe-marker-search__empty">还没有标记或章节，先在媒体页签里添加书签 / 章节。</div>`;
            return;
        }
        const shown = results.slice(0, 300);
        metaEl.textContent = query.trim()
            ? `匹配 ${results.length} / ${hits.length} 个标记`
            : `共 ${hits.length} 个标记（输入关键词过滤）`;
        if (results.length === 0) {
            listEl.innerHTML = `<div class="syfe-marker-search__empty">没有匹配的标记或章节。只搜索已经打过标记的录音。</div>`;
            return;
        }
        listEl.innerHTML = shown.map(rowHtml).join("");
        if (results.length > shown.length) {
            listEl.insertAdjacentHTML("beforeend", `<div class="syfe-marker-search__more">还有 ${results.length - shown.length} 条，继续输入关键词缩小范围</div>`);
        }
        listEl.querySelector(".is-active")?.scrollIntoView({block: "nearest"});
    };

    input.addEventListener("input", () => {
        activeIndex = 0;
        render();
    });
    input.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.isComposing) return;
        if (e.key === "ArrowDown") {
            e.preventDefault();
            if (results.length) {
                activeIndex = (activeIndex + 1) % results.length;
                render();
            }
        } else if (e.key === "ArrowUp") {
            e.preventDefault();
            if (results.length) {
                activeIndex = (activeIndex - 1 + results.length) % results.length;
                render();
            }
        } else if (e.key === "Enter") {
            e.preventDefault();
            const hit = results[activeIndex];
            if (hit) choose(hit);
        }
    });
    listEl.addEventListener("click", (e: MouseEvent) => {
        const row = (e.target as HTMLElement).closest(".syfe-marker-search__row") as HTMLElement | null;
        if (!row) return;
        const hit = results[Number(row.dataset.idx)];
        if (hit) choose(hit);
    });

    void loadAllMarks(plugin).then(store => {
        hits = collectMarkerHits(store);
        activeIndex = 0;
        render();
    });
    setTimeout(() => input.focus(), 30);
    return dialog;
}