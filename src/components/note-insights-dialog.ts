// 笔记速览对话框（Obsidian note-insights 的思源移植）。
// 范围：当前笔记 / 当前笔记所在文件夹 / 全库；类型：高亮 / 加粗 / 代码 / 引述 / 标签。
// 支持设置持久化（note-insights.json）：自动跟随、属性标签、子文件夹递归、代码预览行数、
// 扫描文件上限与每类条目上限。
import {Dialog, showMessage} from "siyuan";
import {readTextFile} from "../api/file";
import {basename, dirname} from "../utils/path";
import {
    INSIGHT_KINDS,
    INSIGHT_LABELS,
    defaultNoteInsightsSettings,
    filterInsights,
    groupInsights,
    normalizeNoteInsightsSettings,
    parseInsights,
    previewCode,
    type InsightItem,
    type InsightKind,
    type NoteInsightsSettings,
} from "../utils/note-insights";
import {listMarkdownFiles, listMarkdownInFolder} from "../utils/markdown-files";
import {getVisibleMarkdownContent, openMarkdownTab, revealVisibleMarkdownLine} from "../tabs/markdown-tab";
import {setPendingRef} from "../utils/file-ref";
import {parseStoredData} from "../utils/stored-data";

type Scope = "current" | "folder" | "vault";
type KindFilter = "all" | InsightKind;

interface ScopedInsight extends InsightItem {
    path: string;
    fileName: string;
}

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

const SETTINGS_KEY = "note-insights.json";
const activeNoteInsightDialogs: Array<{el: HTMLElement; refresh: () => void}> = [];

/** 刷新所有已打开的笔记速览（命令面板「刷新笔记速览」入口）。返回刷新数量。 */
export function refreshOpenNoteInsights(): number {
    let count = 0;
    for (let i = activeNoteInsightDialogs.length - 1; i >= 0; i--) {
        const item = activeNoteInsightDialogs[i];
        if (!item.el.isConnected) {
            activeNoteInsightDialogs.splice(i, 1);
            continue;
        }
        item.refresh();
        count++;
    }
    return count;
}

async function loadInsightsSettings(plugin: any): Promise<NoteInsightsSettings> {
    try {
        const raw = parseStoredData(await plugin?.loadData?.(SETTINGS_KEY));
        return normalizeNoteInsightsSettings(raw);
    } catch {
        return defaultNoteInsightsSettings();
    }
}

export function openNoteInsightsDialog(plugin: any, initialScope?: Scope): void {
    const firstVisible = getVisibleMarkdownContent(plugin);
    let visiblePath = firstVisible?.path && !/^[a-z]+:\/\//i.test(firstVisible.path) ? firstVisible.path : "";
    let settings: NoteInsightsSettings = defaultNoteInsightsSettings();
    let scope: Scope = visiblePath ? "current" : "vault";
    let kind: KindFilter = "all";
    let query = "";
    let items: ScopedInsight[] = [];
    let frontmatterTags: string[] = [];
    let scanning = false;
    let scanToken = 0;
    let lastFollowPath = visiblePath;
    let lastFollowText = firstVisible?.text || "";
    let pinned = false;
    let pinnedPath = "";
    let pinnedText = "";

    const dialog = new Dialog({
        title: "笔记速览（高亮 / 加粗 / 代码 / 引述 / 标签）",
        width: "860px",
        height: "700px",
        content: `<div class="b3-dialog__content syfe-insights">
            <div class="syfe-insights__bar">
                <div class="syfe-insights__scopes">
                    <button class="b3-button b3-button--outline" data-scope="current">当前笔记</button>
                    <button class="b3-button b3-button--outline" data-scope="folder">当前文件夹</button>
                    <button class="b3-button b3-button--outline" data-scope="vault">全库</button>
                </div>
                <input class="b3-text-field syfe-insights__search" data-role="query" placeholder="搜索内容 / 标题 / 标签…" />
                <button class="b3-button b3-button--text" data-act="settings" title="速览设置">设置</button>
                <button class="b3-button b3-button--text" data-act="pin" title="固定当前笔记，不再跟随切换">📌 跟随中</button>
                <button class="b3-button b3-button--text" data-act="refresh">重新扫描</button>
            </div>
            <div class="syfe-insights__settings" data-role="settings" hidden>
                <div class="syfe-insights__settings-grid">
                    <label class="syfe-insights__num"><span>默认范围</span><select class="b3-select" data-set="defaultScope">
                        <option value="current">当前笔记</option><option value="folder">当前文件夹</option><option value="vault">全库</option>
                    </select></label>
                    <label class="syfe-insights__num"><span>默认分类</span><select class="b3-select" data-set="defaultKind">
                        <option value="all">全部</option>${INSIGHT_KINDS.map(k => `<option value="${k}">${INSIGHT_LABELS[k]}</option>`).join("")}
                    </select></label>
                    <label class="syfe-insights__check"><input type="checkbox" data-set="autoFollow" /> 自动跟随当前笔记（切换/编辑后刷新）</label>
                    <label class="syfe-insights__check"><input type="checkbox" data-set="includeFrontmatterTags" /> 包含 frontmatter 属性标签</label>
                    <label class="syfe-insights__check"><input type="checkbox" data-set="folderRecursive" /> 当前文件夹含子目录</label>
                    <label class="syfe-insights__check"><input type="checkbox" data-set="tagLineText" /> 标签条目显示整行原文</label>
                    <label class="syfe-insights__num"><span>代码预览行数</span><input class="b3-text-field" type="number" min="3" max="80" data-set="codePreviewLines" /></label>
                    <label class="syfe-insights__num"><span>最大扫描文件数</span><input class="b3-text-field" type="number" min="20" max="5000" data-set="maxFiles" /></label>
                    <label class="syfe-insights__num"><span>每种类型最多条目</span><input class="b3-text-field" type="number" min="20" max="5000" data-set="maxItemsPerKind" /></label>
                </div>
                <div class="syfe-insights__settings-foot">
                    <span class="syfe-insights__settings-tip">设置保存在 note-insights.json，修改后自动重新扫描。</span>
                    <button class="b3-button b3-button--text" data-act="settings-close">收起</button>
                </div>
            </div>
            <div class="syfe-insights__kinds" data-role="kinds"></div>
            <div class="syfe-insights__fmtags" data-role="fmtags" style="display:none;"></div>
            <div class="syfe-insights__status" data-role="status"></div>
            <div class="syfe-insights__list" data-role="list"></div>
        </div>`,
    });

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const kindsEl = q<HTMLElement>('[data-role="kinds"]');
    const fmtagsEl = q<HTMLElement>('[data-role="fmtags"]');
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const queryEl = q<HTMLInputElement>('[data-role="query"]');
    const settingsEl = q<HTMLElement>('[data-role="settings"]');
    const scopeButtons = Array.from(root.querySelectorAll<HTMLButtonElement>("[data-scope]"));
    const pinBtn = root.querySelector<HTMLButtonElement>('[data-act="pin"]');
    const anchorPath = (): string => pinned ? pinnedPath : visiblePath;
    const syncPinUi = (): void => {
        if (!pinBtn) return;
        pinBtn.textContent = pinned ? "📌 已固定" : "📌 跟随中";
        pinBtn.title = pinned
            ? `已固定：${basename(pinnedPath)}（点击恢复跟随当前笔记）`
            : "固定当前笔记，不再跟随切换";
        pinBtn.classList.toggle("syfe-insights__pin--active", pinned);
    };

    const persistSettings = async (): Promise<void> => {
        try {
            await plugin?.saveData?.(SETTINGS_KEY, JSON.stringify({
                ...settings,
                maxVaultFiles: settings.maxFiles,
            }));
        } catch (e) {
            showMessage(`保存速览设置失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    };

    const syncSettingsUi = (): void => {
        settingsEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-set]").forEach(input => {
            const key = input.dataset.set as keyof NoteInsightsSettings;
            if (!key) return;
            if (input instanceof HTMLInputElement && input.type === "checkbox") input.checked = Boolean(settings[key]);
            else input.value = String(settings[key]);
        });
    };

    const readSettingsUi = (): void => {
        const next: any = {...settings};
        settingsEl.querySelectorAll<HTMLInputElement | HTMLSelectElement>("[data-set]").forEach(input => {
            const key = input.dataset.set as keyof NoteInsightsSettings;
            if (!key) return;
            if (input instanceof HTMLInputElement && input.type === "checkbox") next[key] = input.checked;
            else next[key] = input.value;
        });
        settings = normalizeNoteInsightsSettings(next);
        syncSettingsUi();
    };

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

    const renderFrontmatterTags = () => {
        const tags = settings.includeFrontmatterTags ? frontmatterTags : [];
        if (!tags.length) {
            fmtagsEl.style.display = "none";
            fmtagsEl.innerHTML = "";
            return;
        }
        fmtagsEl.style.display = "";
        const shown = tags.slice(0, 8);
        fmtagsEl.innerHTML = `<span class="syfe-insights__fmtags-label">属性标签</span>` +
            shown.map(tag => `<button class="syfe-insights__fmtag" data-fmtag="${esc(tag)}" title="按标签筛选：${esc(tag)}">${esc(tag)}</button>`).join("") +
            (tags.length > shown.length ? `<span class="syfe-insights__fmtag-more">+${tags.length - shown.length}</span>` : "");
        fmtagsEl.querySelectorAll<HTMLButtonElement>("[data-fmtag]").forEach(btn => {
            btn.addEventListener("click", () => {
                query = btn.dataset.fmtag || "";
                queryEl.value = query;
                render();
            });
        });
    };

    const itemText = (item: ScopedInsight): string => {
        if (item.kind === "code") {
            const preview = previewCode(item.raw, settings.codePreviewLines);
            return preview.text;
        }
        if (item.kind === "quote") return item.raw.length > 500 ? `${item.raw.slice(0, 500)}…` : item.raw;
        return item.text || item.raw;
    };

    let render = () => {
        renderKinds();
        renderFrontmatterTags();
        let visibleItems = kind === "all" ? items.slice() : items.filter(i => i.kind === kind);
        if (query.trim()) {
            visibleItems = filterInsights(visibleItems, query) as ScopedInsight[];
        }
        const shownPath = pinned ? pinnedPath : visiblePath;
        const scopeLabel = scope === "current"
            ? `${pinned ? "已固定笔记" : "当前笔记"}${shownPath ? ` · ${basename(shownPath)}` : ""}`
            : scope === "folder" ? "当前文件夹" : "全库";
        statusEl.textContent = scanning
            ? statusEl.textContent
            : `范围：${scopeLabel} · 共 ${items.length} 条，显示 ${visibleItems.length} 条${settings.includeFrontmatterTags && frontmatterTags.length ? ` · 属性标签 ${frontmatterTags.length} 个` : ""}`;
        listEl.innerHTML = "";
        if (!visibleItems.length) {
            listEl.innerHTML = `<div class="syfe-insights__empty">${scanning ? "正在扫描…" : "当前筛选下没有内容"}</div>`;
            return;
        }
        const renderLimit = Math.min(5000, Math.max(20, settings.maxItemsPerKind * 5));
        const frag = document.createDocumentFragment();
        let rendered = 0;
        const groups = kind === "all"
            ? groupInsights(visibleItems)
            : [{kind: kind as InsightKind, items: visibleItems}];
        const appendRow = (item: ScopedInsight) => {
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
                if (!pinned && item.path === visiblePath) {
                    if (!revealVisibleMarkdownLine(plugin, item.line)) {
                        showMessage("当前页签不支持跳行，请切换到源码模式", 3000, "info");
                    }
                    return;
                }
                setPendingRef(item.path, {path: item.path, line: item.line});
                openMarkdownTab(plugin, item.path);
            });
            frag.appendChild(row);
        };
        for (const group of groups) {
            if (rendered >= renderLimit) break;
            if (kind === "all") {
                const head = document.createElement("div");
                head.className = "syfe-insights__grouphead";
                head.textContent = `${INSIGHT_LABELS[group.kind]} · ${group.items.length} 条`;
                frag.appendChild(head);
            }
            for (const item of group.items) {
                if (rendered >= renderLimit) break;
                appendRow(item);
                rendered++;
            }
        }
        listEl.appendChild(frag);
    };

    const pushItems = (
        path: string,
        text: string,
        out: ScopedInsight[],
        perKind: Record<string, number>,
        fmTags: Set<string>,
    ) => {
        const parsed = parseInsights(text, {
            includeFrontmatterTags: settings.includeFrontmatterTags,
            tagLineText: settings.tagLineText,
        });
        for (const tag of parsed.frontmatterTags) fmTags.add(tag);
        const fileName = basename(path);
        for (const item of parsed.items) {
            if ((perKind[item.kind] || 0) >= settings.maxItemsPerKind) continue;
            perKind[item.kind] = (perKind[item.kind] || 0) + 1;
            out.push({...item, path, fileName});
        }
    };

    const scan = async (opts: {preserveFilters?: boolean} = {}) => {
        const token = ++scanToken;
        scanning = true;
        items = [];
        frontmatterTags = [];
        // 切换范围 / 自动刷新都保留搜索词和类型筛选，不打断阅读上下文
        kindsEl.innerHTML = `<span class="syfe-insights__status">扫描中…</span>`;
        fmtagsEl.style.display = "none";
        listEl.innerHTML = `<div class="syfe-insights__empty">正在扫描…</div>`;
        statusEl.textContent = "正在读取当前笔记…";
        const maxFiles = settings.maxFiles;
        try {
            const out: ScopedInsight[] = [];
            const perKind: Record<string, number> = {};
            const fmTags = new Set<string>();
            const latestVisible = getVisibleMarkdownContent(plugin);
            const latestPath = latestVisible?.path && !/^[a-z]+:\/\//i.test(latestVisible.path) ? latestVisible.path : "";
            if (latestPath) {
                visiblePath = latestPath;
                lastFollowPath = latestPath;
                lastFollowText = latestVisible?.text || "";
            }
            if (scope === "current") {
                if (pinned) {
                    if (!pinnedPath) {
                        statusEl.textContent = "已固定的笔记不存在";
                        scanning = false;
                        render();
                        return;
                    }
                    try {
                        pinnedText = await readTextFile(pinnedPath);
                    } catch {
                        // 文件暂时不可读时沿用上次固定内容
                    }
                    if (token !== scanToken) return;
                    pushItems(pinnedPath, pinnedText, out, perKind, fmTags);
                } else {
                    if (!visiblePath) {
                        statusEl.textContent = "当前没有可见 Markdown 页签";
                        scanning = false;
                        items = out;
                        frontmatterTags = [];
                        render();
                        return;
                    }
                    pushItems(visiblePath, latestVisible?.text || "", out, perKind, fmTags);
                }
            } else if (scope === "folder") {
                const folderAnchor = pinned ? pinnedPath : visiblePath;
                if (!folderAnchor) {
                    statusEl.textContent = "请先打开一个 Markdown 笔记，再按所在文件夹扫描";
                    scanning = false;
                    items = out;
                    frontmatterTags = [];
                    render();
                    return;
                }
                const files = await listMarkdownInFolder(dirname(folderAnchor), maxFiles, settings.folderRecursive);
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
                        if (texts[idx]) pushItems(f.path, texts[idx], out, perKind, fmTags);
                    });
                    done = Math.min(files.length, i + chunk.length);
                    statusEl.textContent = `正在扫描文件夹 ${done}/${files.length}…`;
                }
            } else {
                const files = await listMarkdownFiles({
                    maxFiles,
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
                        if (texts[idx]) pushItems(f.path, texts[idx], out, perKind, fmTags);
                    });
                    done = Math.min(files.length, i + chunk.length);
                    statusEl.textContent = `正在扫描全库 ${done}/${files.length}…`;
                }
            }
            if (token !== scanToken) return;
            items = out;
            frontmatterTags = Array.from(fmTags).sort((a, b) => a.localeCompare(b));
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
            const latest = getVisibleMarkdownContent(plugin);
            const latestPath = (pinned ? pinnedPath : latest?.path && !/^[a-z]+:\/\//i.test(latest.path) ? latest.path : visiblePath);
            if (next === "current" && !latestPath) {
                showMessage("请先打开一个 Markdown 笔记", 3000, "info");
                return;
            }
            scope = next;
            void scan({preserveFilters: true});
        });
    });
    queryEl.addEventListener("input", () => {
        query = queryEl.value;
        render();
    });
    root.querySelector('[data-act="refresh"]')?.addEventListener("click", () => void scan({preserveFilters: true}));
    pinBtn?.addEventListener("click", async () => {
        if (pinned) {
            pinned = false;
            pinnedPath = "";
            pinnedText = "";
        } else {
            const cur = getVisibleMarkdownContent(plugin);
            const curPath = cur?.path && !/^[a-z]+:\/\//i.test(cur.path) ? cur.path : visiblePath;
            if (!curPath) {
                showMessage("请先打开一个 Markdown 笔记", 2600, "info");
                return;
            }
            pinned = true;
            pinnedPath = curPath;
            pinnedText = cur?.text || "";
            scope = "current";
        }
        syncPinUi();
        await scan({preserveFilters: true});
    });
    root.querySelector('[data-act="settings"]')?.addEventListener("click", () => {
        settingsEl.hidden = !settingsEl.hidden;
    });
    root.querySelector('[data-act="settings-close"]')?.addEventListener("click", () => {
        settingsEl.hidden = true;
    });
    settingsEl.addEventListener("change", (ev) => {
        const target = ev.target as HTMLElement;
        if (!target?.dataset?.set) return;
        readSettingsUi();
        void persistSettings();
        if (target.dataset.set !== "autoFollow") void scan({preserveFilters: true});
    });

    const refreshScopeButtons = () => {
        scopeButtons.forEach(btn => {
            btn.classList.toggle("syfe-insights__scope--active", btn.dataset.scope === scope);
            if (btn.dataset.scope === "current" || btn.dataset.scope === "folder") btn.disabled = !anchorPath();
        });
    };
    const origRender = render;
    render = () => {
        refreshScopeButtons();
        origRender();
    };

    // 自动跟随：当前笔记路径或正文变化时刷新；只在当前笔记范围且设置开启时工作
    const followTimer = window.setInterval(() => {
        if (!dialog.element.isConnected) {
            clearInterval(followTimer);
            return;
        }
        if (!settings.autoFollow || pinned || scope !== "current" || scanning) return;
        const latest = getVisibleMarkdownContent(plugin);
        const path = latest?.path && !/^[a-z]+:\/\//i.test(latest.path) ? latest.path : "";
        const text = latest?.text || "";
        if (!path) return;
        if (path !== lastFollowPath || text !== lastFollowText) {
            lastFollowPath = path;
            lastFollowText = text;
            visiblePath = path;
            void scan({preserveFilters: true});
        }
    }, 1500);

    activeNoteInsightDialogs.push({el: dialog.element, refresh: () => void scan({preserveFilters: true})});
    syncPinUi();
    void (async () => {
        settings = await loadInsightsSettings(plugin);
        const latest = getVisibleMarkdownContent(plugin);
        visiblePath = latest?.path && !/^[a-z]+:\/\//i.test(latest.path) ? latest.path : visiblePath;
        if (initialScope) {
            scope = initialScope === "vault" ? "vault" : visiblePath ? initialScope : "vault";
        } else if (settings.defaultScope === "vault") scope = "vault";
        else if (settings.defaultScope === "folder") scope = visiblePath ? "folder" : "vault";
        else scope = visiblePath ? "current" : "vault";
        kind = settings.defaultKind;
        syncSettingsUi();
        render();
        void scan({preserveFilters: true});
    })();
}