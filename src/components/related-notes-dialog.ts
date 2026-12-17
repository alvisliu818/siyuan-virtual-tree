// 相关笔记（Obsidian smart-connections 的本地轻量版）。
// 不调用远程模型、不建向量库：用当前笔记或手动关键词在全库 Markdown 中按 TF-IDF 找相似笔记。
import {Dialog, showMessage} from "siyuan";
import {getVisibleMarkdownContent, openMarkdownTab} from "../tabs/markdown-tab";
import {setPendingRef} from "../utils/file-ref";
import {findRelatedNotes, searchRelatedNotesByQuery, type RelatedNoteHit} from "../utils/related-notes";
import {basename} from "../utils/path";
import {copyText} from "./file-tree";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

export function openRelatedNotesDialog(plugin: any): void {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    let mode: "note" | "query" = visiblePath ? "note" : "query";
    let hits: RelatedNoteHit[] = [];
    let scanned = 0;
    let truncated = false;
    let busy = false;
    let lastLabel = "";

    const dialog = new Dialog({
        title: "相关笔记（本地关键词相似度）",
        width: "760px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-related">
            <div class="syfe-related__hint">按当前笔记正文或手动输入的关键词，用全库 Markdown 的 TF-IDF 词项重合度排序；不联网、不上传内容。</div>
            <div class="syfe-related__bar">
                <button class="b3-button b3-button--outline" data-act="use-note">用当前笔记</button>
                <input class="b3-text-field fn__flex-1" data-role="query" placeholder="输入关键词，例如：读书笔记 复盘" />
                <button class="b3-button" data-act="run-query">按关键词找</button>
                <button class="b3-button b3-button--text" data-act="refresh">刷新</button>
            </div>
            <div class="syfe-related__status" data-role="status"></div>
            <div class="syfe-related__list" data-role="list"></div>
            <div class="syfe-related__actions">
                <button class="b3-button b3-button--text" data-act="copy">复制为 Markdown 列表</button>
            </div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const queryEl = q<HTMLInputElement>('[data-role="query"]');
    const useNoteBtn = q<HTMLButtonElement>('[data-act="use-note"]');
    if (!visiblePath) useNoteBtn.disabled = true;
    if (visible?.text) {
        queryEl.placeholder = `当前笔记：${basename(visiblePath)}（或直接输入关键词）`;
    }

    const render = () => {
        statusEl.textContent = busy
            ? statusEl.textContent
            : `${lastLabel} · 扫描 ${scanned} 篇${truncated ? "（达到上限）" : ""} · 找到 ${hits.length} 篇`;
        listEl.innerHTML = "";
        if (!hits.length) {
            if (!busy) listEl.innerHTML = `<div class="syfe-related__empty">没有找到足够相关的笔记；可以打开一篇内容更丰富的笔记，或换几个关键词。</div>`;
            return;
        }
        const maxScore = Math.max(1, ...hits.map(h => h.score));
        for (const hit of hits) {
            const row = document.createElement("button");
            row.className = "syfe-related__item";
            row.innerHTML = `<span class="syfe-related__head">
                    <span class="syfe-related__title">${esc(hit.title)}</span>
                    <span class="syfe-related__score">${hit.score.toFixed(2)}</span>
                </span>
                <span class="syfe-related__bar">
                    <span class="syfe-related__barfill" style="width:${Math.max(4, Math.round((hit.score / maxScore) * 100))}%"></span>
                </span>
                <span class="syfe-related__snippet">${esc(hit.snippet)}</span>
                <span class="syfe-related__meta">${esc(hit.path)}${hit.sharedTerms.length ? ` · 共同词：${esc(hit.sharedTerms.join("、"))}` : ""}</span>`;
            row.title = hit.path;
            row.addEventListener("click", () => {
                setPendingRef(hit.path, {path: hit.path, line: 1});
                openMarkdownTab(plugin, hit.path);
            });
            listEl.appendChild(row);
        }
    };

    const run = async (which: "note" | "query", force = false) => {
        if (busy) return;
        busy = true;
        hits = [];
        statusEl.textContent = "正在扫描 Markdown 并计算相似度…";
        listEl.innerHTML = `<div class="syfe-related__empty">正在扫描 Markdown 并计算相似度…</div>`;
        try {
            let result;
            if (which === "note") {
                const latest = getVisibleMarkdownContent(plugin);
                if (!latest?.path || !latest.text.trim()) {
                    busy = false;
                    showMessage("当前没有可见的 Markdown 笔记内容", 3000, "info");
                    render();
                    return;
                }
                lastLabel = `来源：${basename(latest.path)}`;
                result = await findRelatedNotes(latest.path, latest.text);
            } else {
                const query = queryEl.value.trim() || visible?.text || "";
                if (!query) {
                    busy = false;
                    showMessage("先打开笔记或输入关键词", 3000, "info");
                    render();
                    return;
                }
                lastLabel = `关键词：${query.slice(0, 40)}`;
                result = await searchRelatedNotesByQuery(query);
            }
            hits = result.hits;
            scanned = result.scanned;
            truncated = result.truncated;
        } catch (e) {
            showMessage(`查找相关笔记失败：${(e as Error)?.message || e}`, 5000, "error");
            statusEl.textContent = `查找失败：${(e as Error)?.message || e}`;
        } finally {
            busy = false;
            render();
        }
    };

    useNoteBtn.addEventListener("click", () => {
        mode = "note";
        void run("note");
    });
    q<HTMLButtonElement>('[data-act="run-query"]').addEventListener("click", () => {
        mode = "query";
        void run("query");
    });
    q<HTMLButtonElement>('[data-act="refresh"]').addEventListener("click", () => void run(mode, true));
    queryEl.addEventListener("keydown", event => {
        if (event.key === "Enter") {
            event.preventDefault();
            mode = "query";
            void run("query");
        }
    });
    q<HTMLButtonElement>('[data-act="copy"]').addEventListener("click", async () => {
        if (!hits.length) {
            showMessage("没有可复制的结果", 2500, "info");
            return;
        }
        const md = hits.map((hit, i) => `${i + 1}. [[${hit.path}|${hit.title}]] — 相关度 ${hit.score.toFixed(2)}`).join("\n");
        await copyText(md);
        showMessage(`已复制 ${hits.length} 条相关笔记`, 2500, "info");
    });

    render();
    if (visiblePath && visible?.text.trim()) {
        void run("note");
    }
}