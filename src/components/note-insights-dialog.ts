// 笔记速览对话框（Obsidian note-insights 的思源移植）。
// 范围：当前笔记 / 当前笔记所在文件夹 / 全库；类型：高亮 / 加粗 / 代码 / 引述 / 标签。
import {Dialog, showMessage} from "siyuan";
import {readTextFile} from "../api/file";
import {basename, dirname} from "../utils/path";
import {
    INSIGHT_KINDS,
    INSIGHT_LABELS,
    filterInsights,
    parseInsights,
    previewCode,
    type InsightItem,
    type InsightKind,
} from "../utils/note-insights";
import {listMarkdownFiles, listMarkdownInFolder} from "../utils/markdown-files";
import {getVisibleMarkdownContent, openMarkdownTab, revealVisibleMarkdownLine} from "../tabs/markdown-tab";
import {setPendingRef} from "../utils/file-ref";

type Scope = "current" | "folder" | "vault";
type KindFilter = "all" | InsightKind;

interface ScopedInsight extends InsightItem {
    path: string;
    fileName: string;
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

const MAX_ITEMS_PER_KIND = 400;
const MAX_FILES = 300;

export function openNoteInsightsDialog(plugin: any): void {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    let scope: Scope = "current";
    let kind: KindFilter = "all";
    let query = "";
    let items: ScopedInsight[] = [];
    let scanning = false;
    let scanToken = 0;

    const dialog = new Dialog({
        title: "笔记速览（高亮 / 加粗 / 代码 / 引述 / 标签）",
        width: "840px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-insights">
            <div class="syfe-insights__bar">
                <div class="syfe-insights__scopes">
                    <button class="b3-button b3-button--outline" data-scope="current">当前笔记</button>
                    <button class="b3-button b3-button--outline" data-scope="folder">当前文件夹</button>
                    <button class="b3-button b3-button--outline" data-scope="vault">全库</button>
                </div>
                <input class="b3-text-field syfe-insights__search" data-role="query" placeholder="搜索内容 / 标题 / 标签…" />
                <button class="b3-button b3-button--text" data-act="refresh">重新扫描</button>
            </div>
            <div class="syfe-insights__kinds" data-role="kinds"></div>
            <div class="syfe-insights__status" data-role="status"></div>
            <div class="syfe-insights__list" data-role="list"></div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const kindsEl = q<HTMLElement>('[data-role="kinds"]');
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const queryEl = q<HTMLInputElement>('[data-role="query"]');

    if (!visiblePath) {
        scope = "vault";
    }
    const scopeButtons = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-scope]"));

    const counts = (): Record<KindFilter, number> => {
        const out: Record<KindFilter, number> = {all: items.length, highlight: 0, bold: 0, code: 0, quote: 0, tag: 0};
        for (const item of items) out[item.kind]++;
        return out;
    };

    const renderKinds = () => {
        const c = counts();
        const list: Array<{key: KindFilter; label: string}> = [
            {key: "all", label: "全部"},
            ...INSIGHT_KINDS.map(k => ({key: k as KindFilter, label: INSIGHT_LABELS[k]})),
        ];
        kindsEl.innerHTML = "";
        for (const entry of list) {
            const btn = document.createElement("button");
            btn.className = "syfe-insights__kind" + (kind === entry.key ? " syfe-insights__kind--active" : "");
            btn.dataset.kind = entry.key;
            btn.textContent = `${entry.label} ${c[entry.key]}`;
            btn.addEventListener("click", () => {
                kind = entry.key;
                render();
            });
            kindsEl.appendChild(btn);
        }
    };

    const itemText = (item: ScopedInsight): string => {
        if (item.kind === "code") {
            const preview = previewCode(item.raw, 8);
            return preview.text;
        }
        if (item.kind === "quote") return item.raw.length > 500 ? `${item.raw.slice(0, 500)}…` : item.raw;
        return item.text || item.raw;
    };

    let render = () => {
        renderKinds();
        let visibleItems = kind === "all" ? items.slice() : items.filter(i => i.kind === kind);
        if (query.trim()) {
            visibleItems = filterInsights(visibleItems, query) as ScopedInsight[];
        }
        statusEl.textContent = scanning
            ? statusEl.textContent
            : `范围：${scope === "current" ? "当前笔记" : scope === "folder" ? "当前文件夹" : "全库"} · 共 ${items.length} 条，显示 ${visibleItems.length} 条`;
        listEl.innerHTML = "";
        if (!visibleItems.length) {
            listEl.innerHTML = `<div class="syfe-insights__empty">${scanning ? "正在扫描…" : "当前筛选下没有内容"}</div>`;
            return;
        }
        const frag = document.createDocumentFragment();
        for (const item of visibleItems.slice(0, 800)) {
            const row = document.createElement("button");
            row.className = "syfe-insights__item";
            row.title = `${item.path} · 第 ${item.line} 行${item.heading ? ` · ${item.heading}` : ""}`;
            const kindLabel = INSIGHT_LABELS[item.kind];
            const body = itemText(item);
            row.innerHTML = `<span class="syfe-insights__badge syfe-insights__badge--${item.kind}">${esc(kindLabel)}</span>
                <span class="syfe-insights__main">
                    <span class="syfe-insights__text">${esc(body)}</span>
                    <span class="syfe-insights__meta">${esc(item.fileName || basename(item.path))} · L${item.line}${item.heading ? ` · ${esc(item.heading)}` : ""}</span>
                </span>`;
            row.addEventListener("click", () => {
                if (item.path === visiblePath) {
                    if (!revealVisibleMarkdownLine(plugin, item.line)) {
                        showMessage("当前页签不支持跳行，请切换到源码模式", 3000, "info");
                    }
                    return;
                }
                setPendingRef(item.path, {path: item.path, line: item.line});
                openMarkdownTab(plugin, item.path);
            });
            frag.appendChild(row);
        }
        listEl.appendChild(frag);
    };

    const pushItems = (path: string, text: string, out: ScopedInsight[], perKind: Record<string, number>) => {
        const parsed = parseInsights(text, {includeFrontmatterTags: true});
        const fileName = basename(path);
        for (const item of parsed.items) {
            if ((perKind[item.kind] || 0) >= MAX_ITEMS_PER_KIND) continue;
            perKind[item.kind] = (perKind[item.kind] || 0) + 1;
            out.push({...item, path, fileName});
        }
    };

    const scan = async () => {
        const token = ++scanToken;
        scanning = true;
        items = [];
        query = "";
        queryEl.value = "";
        kind = "all";
        renderKinds();
        listEl.innerHTML = `<div class="syfe-insights__empty">正在扫描…</div>`;
        statusEl.textContent = "正在读取当前笔记…";
        try {
            const out: ScopedInsight[] = [];
            const perKind: Record<string, number> = {};
            if (scope === "current") {
                if (!visiblePath) {
                    statusEl.textContent = "当前没有可见 Markdown 页签";
                    scanning = false;
                    return;
                }
                const latest = getVisibleMarkdownContent(plugin);
                pushItems(visiblePath, latest?.text || "", out, perKind);
            } else if (scope === "folder") {
                if (!visiblePath) {
                    statusEl.textContent = "请先打开一个 Markdown 笔记，再按所在文件夹扫描";
                    scanning = false;
                    return;
                }
                const files = await listMarkdownInFolder(dirname(visiblePath), MAX_FILES);
                let done = 0;
                for (let i = 0; i < files.length; i += 8) {
                    const chunk = files.slice(i, i + 8);
                    const texts = await Promise.all(chunk.map(async f => {
                        try {
                            return await readTextFile(f.path);
                        } catch {
                            return "";
                        }
                    }));
                    if (token !== scanToken) return;
                    chunk.forEach((f, idx) => {
                        if (texts[idx]) pushItems(f.path, texts[idx], out, perKind);
                    });
                    done = Math.min(files.length, i + chunk.length);
                    statusEl.textContent = `正在扫描文件夹 ${done}/${files.length}…`;
                }
            } else {
                const files = await listMarkdownFiles({
                    maxFiles: MAX_FILES,
                    onProgress: (n, dirs) => {
                        if (token === scanToken) statusEl.textContent = `正在列出文件：${n} 篇 / ${dirs} 个目录…`;
                    },
                });
                let done = 0;
                for (let i = 0; i < files.length; i += 8) {
                    const chunk = files.slice(i, i + 8);
                    const texts = await Promise.all(chunk.map(async f => {
                        try {
                            return await readTextFile(f.path);
                        } catch {
                            return "";
                        }
                    }));
                    if (token !== scanToken) return;
                    chunk.forEach((f, idx) => {
                        if (texts[idx]) pushItems(f.path, texts[idx], out, perKind);
                    });
                    done = Math.min(files.length, i + chunk.length);
                    statusEl.textContent = `正在扫描全库 ${done}/${files.length}…`;
                }
            }
            if (token !== scanToken) return;
            items = out;
            scanning = false;
            render();
        } catch (e) {
            if (token !== scanToken) return;
            scanning = false;
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            render();
        }
    };

    scopeButtons.forEach(btn => {
        btn.addEventListener("click", () => {
            const next = btn.dataset.scope as Scope;
            if (next === "current" && !visiblePath) {
                showMessage("请先打开一个 Markdown 笔记", 3000, "info");
                return;
            }
            scope = next;
            void scan();
        });
    });
    queryEl.addEventListener("input", () => {
        query = queryEl.value;
        render();
    });
    root.querySelector('[data-act="refresh"]')?.addEventListener("click", () => void scan());

    const refreshScopeButtons = () => {
        scopeButtons.forEach(btn => btn.classList.toggle("syfe-insights__scope--active", btn.dataset.scope === scope));
    };
    const origRender = render;
    render = () => {
        refreshScopeButtons();
        origRender();
    };
    void scan();
}