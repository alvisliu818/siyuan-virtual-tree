// 原生标签中心（Obsidian tag-pages 的按功能整合）：
// 复用思源 blocks.type='t' 原生标签，不另存一套标签数据；
// 提供标签树搜索、打开/创建真实标签页、重命名/合并、颜色与分组、给当前文档加标签入口。
import {Dialog, showMessage} from "siyuan";
import {
    addDocTag,
    listAllTags,
    listDocTags,
    listNativeTagStats,
    listDocsForNativeTag,
    renameNativeTagDetailed,
    openOrCreateNativeTagPage,
    syncNativeTagPage,
    createNativeNoteWithTag,
    normalizeTag,
    searchNativeDocs,
    type NativeTagDoc,
    type NativeTagStat,
} from "../utils/siyuan-tags";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";

const META_KEY = "native-tag-meta.json";

export interface TagMeta {
    color?: string;
    group?: string;
}

export interface TagGroupRule {
    name: string;
    color?: string;
    patterns: string[];
}

export interface TagPageSettings {
    pageFolder?: string;
    newNoteFolder?: string;
    autoRefresh?: boolean;
}

export interface MetaStore {
    tags: Record<string, TagMeta>;
    groupRules?: TagGroupRule[];
    settings?: TagPageSettings;
}

const TAG_COLORS = [
    "#e74c3c", "#e67e22", "#f39c12", "#2ecc71", "#1abc9c",
    "#3498db", "#9b59b6", "#e91e63", "#607d8b", "#95a5a6",
];

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function normalizeMeta(raw: any): MetaStore {
    const tags = raw && typeof raw === "object" && raw.tags && typeof raw.tags === "object" ? raw.tags : {};
    const out: MetaStore = {tags};
    if (Array.isArray(raw?.groupRules)) {
        const rules: TagGroupRule[] = [];
        for (const r of raw.groupRules) {
            if (!r || typeof r !== "object") continue;
            const name = String(r.name || "").trim();
            const patterns = Array.isArray(r.patterns)
                ? r.patterns.map((p: any) => String(p || "").trim()).filter(Boolean)
                : String(r.patterns || "").split(/[,，]/).map(s => s.trim()).filter(Boolean);
            if (!name || !patterns.length) continue;
            const color = typeof r.color === "string" && /^#[0-9a-fA-F]{3,8}$/.test(r.color.trim()) ? r.color.trim() : undefined;
            rules.push({name, color, patterns});
        }
        if (rules.length) out.groupRules = rules;
    }
    if (raw?.settings && typeof raw.settings === "object") {
        const settings: TagPageSettings = {};
        if (typeof raw.settings.pageFolder === "string" && raw.settings.pageFolder.trim()) settings.pageFolder = raw.settings.pageFolder.trim();
        if (typeof raw.settings.newNoteFolder === "string" && raw.settings.newNoteFolder.trim()) settings.newNoteFolder = raw.settings.newNoteFolder.trim();
        if (typeof raw.settings.autoRefresh === "boolean") settings.autoRefresh = raw.settings.autoRefresh;
        if (Object.keys(settings).length) out.settings = settings;
    }
    return out;
}

// 重命名/合并后迁移标签颜色、分组与分组规则中的标签模式；目标标签已有的元数据优先保留。
export function migrateTagMetaKeys(source: MetaStore, oldTag: string, newTag: string, includeChildren = false): MetaStore {
    const from = normalizeTag(oldTag);
    const to = normalizeTag(newTag);
    const originalTags = source?.tags && typeof source.tags === "object" ? source.tags : {};
    if (!from || !to || from === to) return {...source, tags: {...originalTags}};
    const mapKey = (key: string): string => {
        if (key === from) return to;
        if (includeChildren && key.startsWith(`${from}/`)) return `${to}${key.slice(from.length)}`;
        return key;
    };
    const tags: Record<string, TagMeta> = {};
    // 先复制不变的键（包含目标标签自身的元数据）
    for (const [key, val] of Object.entries(originalTags)) {
        if (mapKey(key) === key) tags[key] = {...(val || {})};
    }
    // 再合并被重命名的键：目标已有字段优先，缺失字段由旧标签补齐
    for (const [key, val] of Object.entries(originalTags)) {
        const mapped = mapKey(key);
        if (mapped === key) continue;
        const oldMeta = val || {};
        const targetMeta = tags[mapped] || {};
        const merged: TagMeta = {...oldMeta, ...targetMeta};
        if (!merged.color) delete merged.color;
        if (!merged.group) delete merged.group;
        if (merged.color || merged.group) tags[mapped] = merged;
        else delete tags[mapped];
    }
    const out: MetaStore = {...source, tags};
    if (Array.isArray(source.groupRules)) {
        out.groupRules = source.groupRules.map(rule => {
            const patterns: string[] = [];
            for (const rawPattern of rule.patterns || []) {
                const p = String(rawPattern || "");
                const mapped = mapKey(p);
                if (mapped && !patterns.includes(mapped)) patterns.push(mapped);
            }
            return {...rule, patterns};
        });
    }
    return out;
}

function tagPatternRegex(pattern: string): RegExp | null {
    const p = pattern.trim();
    if (!p) return null;
    if (p.length > 2 && p.startsWith("/") && p.endsWith("/")) {
        try { return new RegExp(p.slice(1, -1)); } catch { return null; }
    }
    const escaped = p.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");
    try { return new RegExp(`^${escaped}$`); } catch { return null; }
}

function matchesTagPattern(tag: string, pattern: string): boolean {
    const p = pattern.trim();
    if (!p) return false;
    const re = tagPatternRegex(p);
    if (!re) return false;
    if (re.test(tag)) return true;
    // 纯名称规则同时匹配其子标签：project → project、project/子标签
    if (!p.includes("*") && !(p.length > 2 && p.startsWith("/") && p.endsWith("/")) && tag.startsWith(`${p}/`)) return true;
    return false;
}

function resolveTagMeta(tag: string, meta: MetaStore): {color: string; group: string; own: TagMeta} {
    const own = meta.tags[tag] || {};
    let group = own.group || "";
    let color = own.color || "";
    for (const rule of meta.groupRules || []) {
        if (!rule.patterns.some(p => matchesTagPattern(tag, p))) continue;
        if (!group) group = rule.name;
        if (!color && rule.color) color = rule.color;
        if (group && color) break;
    }
    return {color: color || TAG_COLORS[0], group, own};
}

function formatGroupRulesText(rules: TagGroupRule[]): string {
    return rules.map(r => `${r.name} | ${r.color || ""} | ${r.patterns.join(", ")}`).join("\n");
}

function parseGroupRulesText(text: string): TagGroupRule[] {
    const rules: TagGroupRule[] = [];
    for (const rawLine of String(text || "").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("//")) continue;
        const parts = line.split(/\s*[|｜]\s*/);
        let name = "";
        let color = "";
        let patternText = "";
        if (parts.length >= 3) {
            name = parts[0].trim();
            color = parts[1].trim();
            patternText = parts.slice(2).join(",");
        } else if (parts.length === 2) {
            if (/^#[0-9a-fA-F]{3,8}$/.test(parts[1].trim())) {
                name = parts[0].trim();
                color = parts[1].trim();
            } else {
                name = parts[0].trim();
                patternText = parts[1];
            }
        } else {
            const m = /^(\S+)\s+(.*)$/.exec(line);
            if (!m) continue;
            name = m[1];
            patternText = m[2];
        }
        if (!name) continue;
        if (color && !/^#[0-9a-fA-F]{3,8}$/.test(color)) {
            throw new Error(`分组「${name}」的颜色格式无效：${color}（应为 #RRGGBB，可留空）`);
        }
        const patterns = patternText.split(/[,，]/).map(s => s.trim()).filter(Boolean);
        if (!patterns.length) continue;
        for (const p of patterns) {
            if (p.length > 2 && p.startsWith("/") && p.endsWith("/")) {
                try { new RegExp(p.slice(1, -1)); } catch { throw new Error(`分组「${name}」的正则表达式无效：${p}`); }
            }
        }
        rules.push({name, color: color || undefined, patterns});
    }
    return rules;
}

function openTagPage(docId: string): void {
    try {
        const w = window as any;
        if (w.siyuan?.openTab) {
            // 思源内部块跳转 URL，由宿主统一打开
            w.open("siyuan://blocks/" + docId, "_blank");
            return;
        }
        w.open("siyuan://blocks/" + docId, "_blank");
    } catch {
        window.open("siyuan://blocks/" + docId, "_blank");
    }
}

function promptInput(
    title: string,
    label: string,
    initial: string,
    onOk: (value: string, checked: boolean) => void,
    allowEmpty = false,
    options?: {checkboxLabel?: string},
): void {
    const checkboxHTML = options?.checkboxLabel
        ? `<label class="syfe-tag-prompt__check" style="display:flex;align-items:center;gap:6px;margin-top:12px;font-size:13px;">
            <input type="checkbox" id="syfe-tag-prompt-check" /> ${escapeHTML(options.checkboxLabel)}
        </label>`
        : "";
    const d = new Dialog({
        title,
        width: "440px",
        content: `<div class="b3-dialog__content">
            <div class="b3-form__label" style="display:block;margin-bottom:4px;">${escapeHTML(label)}</div>
            <input class="b3-text-field fn__block" id="syfe-tag-prompt-input" value="${escapeHTML(initial)}" />
            ${checkboxHTML}
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
            <button class="b3-button" data-act="ok">确定</button>
        </div>`,
    });
    const input = d.element.querySelector("#syfe-tag-prompt-input") as HTMLInputElement;
    const check = d.element.querySelector("#syfe-tag-prompt-check") as HTMLInputElement | null;
    const submit = () => {
        const value = input.value.trim();
        if (!value && !allowEmpty) { showMessage("请输入内容", 2000, "error"); return; }
        const checked = Boolean(check?.checked);
        d.destroy();
        onOk(value, checked);
    };
    d.element.addEventListener("click", (ev) => {
        const act = (ev.target as HTMLElement).dataset.act;
        if (act === "cancel") d.destroy();
        else if (act === "ok") submit();
    });
    input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); submit(); }
    });
    setTimeout(() => { input.focus(); input.select(); }, 30);
}

// 标签按层级（父/子）排列：父标签在前，同层按引用量降序
function sortTagTree(list: NativeTagStat[]): Array<NativeTagStat & {depth: number}> {
    const byName = new Map<string, NativeTagStat>();
    for (const s of list) byName.set(s.name, s);
    const children = new Map<string, NativeTagStat[]>();
    const roots: NativeTagStat[] = [];
    for (const s of list) {
        const idx = s.name.lastIndexOf("/");
        const parent = idx > 0 ? s.name.slice(0, idx) : "";
        if (parent && byName.has(parent)) {
            const arr = children.get(parent) || [];
            arr.push(s);
            children.set(parent, arr);
        } else {
            roots.push(s);
        }
    }
    const cmp = (a: NativeTagStat, b: NativeTagStat) => b.count - a.count || a.name.localeCompare(b.name);
    roots.sort(cmp);
    const out: Array<NativeTagStat & {depth: number}> = [];
    const walk = (listIn: NativeTagStat[], depth: number) => {
        listIn.sort(cmp);
        for (const s of listIn) {
            out.push({...s, depth});
            const kids = children.get(s.name);
            if (kids?.length) walk(kids, depth + 1);
        }
    };
    walk(roots, 0);
    return out;
}

interface QuickTagTarget {
    rootId: string;
    title: string;
    hpath?: string;
}

export function openQuickTagDialog(plugin: any, onChanged?: () => void): void {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    const visibleName = String(visiblePath || "").split("/").pop()?.replace(/\.[^.]+$/, "") || "";
    let selected: QuickTagTarget | null = null;
    let docs: QuickTagTarget[] = [];
    let currentTags: string[] = [];
    let searchToken = 0;

    const d = new Dialog({
        title: "快速打标签 · 给思源文档加原生标签",
        width: "580px",
        content: `<div class="b3-dialog__content syfe-quicktag">
            <div class="syfe-quicktag__label">目标文档（按标题 / 文档路径 / 文档 ID 搜索）</div>
            <div class="syfe-quicktag__docsearch">
                <input class="b3-text-field fn__flex-1" data-role="doc-kw" value="${escapeHTML(visibleName)}" placeholder="输入文档标题、路径或文档 ID…" />
                <button class="b3-button b3-button--outline" data-act="doc-search">搜索</button>
            </div>
            <div class="syfe-quicktag__results" data-role="doc-results"></div>
            <div class="syfe-quicktag__selected" data-role="selected">尚未选择文档</div>
            <div class="syfe-quicktag__label">标签（多个用逗号或空格分隔，支持新标签与 #父/子# 层级）</div>
            <input class="b3-text-field fn__block" data-role="tag-input" list="syfe-quicktag-datalist" placeholder="例如：阅读, 项目/思源" />
            <datalist id="syfe-quicktag-datalist"></datalist>
            <div class="syfe-quicktag__hint">标签会以思源原生标签块追加到文档末尾（空文档会直接追加），可在思源标签面板与反向链接中看到。</div>
            <div class="syfe-quicktag__actions">
                <button class="b3-button" data-act="quicktag-submit">添加标签</button>
                <span class="syfe-quicktag__status" data-role="status"></span>
            </div>
        </div>`,
    });
    const root = d.element;
    const kwEl = root.querySelector('[data-role="doc-kw"]') as HTMLInputElement;
    const resultsEl = root.querySelector('[data-role="doc-results"]') as HTMLElement;
    const selectedEl = root.querySelector('[data-role="selected"]') as HTMLElement;
    const tagInput = root.querySelector('[data-role="tag-input"]') as HTMLInputElement;
    const datalistEl = root.querySelector("#syfe-quicktag-datalist") as HTMLElement;
    const statusEl = root.querySelector('[data-role="status"]') as HTMLElement;

    const renderSelected = () => {
        if (!selected) {
            selectedEl.textContent = "尚未选择文档";
            return;
        }
        selectedEl.innerHTML = `<span class="syfe-quicktag__selected-title">已选：${escapeHTML(selected.title)}</span>
            <span class="syfe-quicktag__selected-path">${escapeHTML(selected.hpath || selected.rootId)}</span>
            ${currentTags.length ? `<span class="syfe-quicktag__existing">已有：#${currentTags.map(escapeHTML).join(" #")}</span>` : ""}`;
    };

    const renderResults = () => {
        if (!docs.length) {
            resultsEl.innerHTML = `<div class="syfe-quicktag__empty">没有匹配的思源文档；可尝试更短的关键词，或直接输入文档 ID（如 20240101120000-abcdefg）。</div>`;
            return;
        }
        resultsEl.innerHTML = docs.map(doc => `<button class="syfe-quicktag__doc${selected?.rootId === doc.rootId ? " syfe-quicktag__doc--active" : ""}" data-doc-id="${escapeHTML(doc.rootId)}" title="${escapeHTML(doc.hpath || doc.rootId)}">
                <span class="syfe-quicktag__doc-title">${escapeHTML(doc.title)}</span>
                <span class="syfe-quicktag__doc-path">${escapeHTML(doc.hpath || doc.rootId)}</span>
            </button>`).join("");
    };

    const doSearch = async () => {
        const token = ++searchToken;
        const kw = kwEl.value.trim();
        resultsEl.innerHTML = `<div class="syfe-quicktag__empty">搜索中…</div>`;
        try {
            const rows = await searchNativeDocs(kw, 20);
            if (token !== searchToken) return;
            docs = rows;
            renderResults();
        } catch (e) {
            if (token !== searchToken) return;
            docs = [];
            resultsEl.innerHTML = `<div class="syfe-quicktag__empty">搜索失败：${escapeHTML((e as Error)?.message || String(e))}</div>`;
        }
    };

    const selectDoc = async (doc: QuickTagTarget) => {
        selected = doc;
        currentTags = [];
        renderSelected();
        renderResults();
        try {
            const latest = await listDocTags(doc.rootId);
            if (selected?.rootId === doc.rootId) {
                currentTags = latest;
                renderSelected();
            }
        } catch {
            // 读取已有标签失败不影响添加
        }
    };

    void (async () => {
        try {
            const tags = await listAllTags();
            datalistEl.innerHTML = tags.slice(0, 300).map(t => `<option value="${escapeHTML(t)}"></option>`).join("");
        } catch {
            // 忽略建议加载失败
        }
        await doSearch();
    })();
    renderSelected();

    root.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        const act = t.closest("[data-act]")?.getAttribute("data-act") || "";
        if (act === "doc-search") { void doSearch(); return; }
        const docBtn = t.closest("[data-doc-id]") as HTMLElement | null;
        if (docBtn) {
            const doc = docs.find(x => x.rootId === docBtn.dataset.docId);
            if (doc) void selectDoc(doc);
            return;
        }
        if (act === "quicktag-submit") {
            if (!selected) {
                statusEl.textContent = "请先搜索并选中目标文档";
                showMessage("请先搜索并选中目标文档", 2500, "info");
                return;
            }
            const raw = tagInput.value || "";
            const names = Array.from(new Set(raw.split(/[,，\s]+/).map(normalizeTag).filter(Boolean)));
            if (!names.length) {
                statusEl.textContent = "请输入至少一个标签";
                return;
            }
            void (async () => {
                statusEl.textContent = "正在添加标签…";
                const target = selected!;
                let ok = 0;
                const failed: string[] = [];
                for (const name of names) {
                    try {
                        await addDocTag(target.rootId, name);
                        ok++;
                    } catch (e) {
                        failed.push(`#${name}：${(e as Error)?.message || e}`);
                    }
                }
                if (failed.length) {
                    statusEl.textContent = `已添加 ${ok} 个，失败 ${failed.length} 个：${failed.join("；")}`;
                    showMessage(`部分标签添加失败：${failed[0]}`, 4500, "error");
                    currentTags = await listDocTags(target.rootId).catch(() => currentTags);
                    renderSelected();
                    return;
                }
                statusEl.textContent = `已为《${target.title}》添加：${names.map(n => `#${n}`).join(" ")}`;
                showMessage(`已添加标签：${names.map(n => `#${n}`).join(" ")}`, 3000, "info");
                onChanged?.();
                d.destroy();
            })();
        }
    });
    kwEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") { ev.preventDefault(); void doSearch(); }
    });
    tagInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            (root.querySelector('[data-act="quicktag-submit"]') as HTMLButtonElement | null)?.click();
        }
    });
}

export function openNativeTagCenterDialog(plugin: any, onChanged?: () => void): void {
    let stats: NativeTagStat[] = [];
    let meta: MetaStore = {tags: {}};
    let query = "";
    let groupFilter = "";
    let busy = false;

    const dialog = new Dialog({
        title: "标签中心 · 思源原生标签",
        width: "720px",
        height: "76vh",
        content: `<div class="b3-dialog__content syfe-nativetag">
            <div class="syfe-nativetag__hint">标签直接读写思源原生标签（blocks.type='t'）；标签页是一篇真实思源文档。修改会同步到思源标签面板与反向链接；层级标签（父/子）按树形缩进显示。</div>
            <div class="syfe-nativetag__bar">
                <input class="b3-text-field fn__flex-1" data-role="query" placeholder="搜索标签名…" />
                <select class="b3-select" data-role="group"><option value="">全部分组</option></select>
                <button class="b3-button b3-button--outline" data-act="refresh">刷新</button>
                <button class="b3-button b3-button--outline" data-act="quick-tag">快速打标签</button>
                <button class="b3-button b3-button--outline" data-act="new-page">新建/打开标签页</button>
                <button class="b3-button b3-button--outline" data-act="rules" title="通配符/正则标签分组规则与标签页目录设置">分组规则</button>
            </div>
            <div class="syfe-nativetag__status" data-role="status"></div>
            <div class="syfe-nativetag__list" data-role="list"></div>
            <div class="syfe-nativetag__detail" data-role="detail" style="display:none;"></div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const detailEl = q<HTMLElement>('[data-role="detail"]');
    const queryEl = q<HTMLInputElement>('[data-role="query"]');
    const groupEl = q<HTMLSelectElement>('[data-role="group"]');

    const saveMeta = async (): Promise<void> => {
        try { await plugin?.saveData?.(META_KEY, meta); } catch { /* ignore */ }
    };

    const renderGroupOptions = () => {
        const groups = new Set<string>();
        for (const m of Object.values(meta.tags)) if (m.group) groups.add(m.group);
        for (const r of meta.groupRules || []) if (r.name) groups.add(r.name);
        const groupList = Array.from(groups);
        const current = groupFilter;
        groupEl.innerHTML = `<option value="">全部分组</option>` + groupList.map(g =>
            `<option value="${escapeHTML(g)}"${g === current ? " selected" : ""}>${escapeHTML(g)}</option>`).join("");
        if (current && !groupList.includes(current)) groupFilter = "";
    };

    const renderList = () => {
        const kw = query.trim().toLowerCase();
        const filtered = stats.filter(s => {
            if (kw && !s.name.toLowerCase().includes(kw)) return false;
            const m = resolveTagMeta(s.name, meta);
            if (groupFilter && m.group !== groupFilter) return false;
            return true;
        });
        statusEl.textContent = busy ? "处理中…" : `共 ${stats.length} 个原生标签，当前显示 ${filtered.length} 个${meta.groupRules?.length ? ` · ${meta.groupRules.length} 条分组规则` : ""}`;
        if (!filtered.length) {
            listEl.innerHTML = `<div class="syfe-nativetag__empty">${stats.length ? "没有匹配的标签" : "工作区里还没有原生 #标签#；可在文档正文输入 #标签# 或在文档标签面板添加"}</div>`;
            return;
        }
        const ordered = sortTagTree(filtered);
        listEl.innerHTML = ordered.map(s => {
            const m = resolveTagMeta(s.name, meta);
            const color = m.color;
            const depth = (s.name.match(/\//g) || []).length;
            const indent = depth > 0 ? ` style="padding-left:${depth * 18}px;"` : "";
            const ruleMatched = !m.own.group && !m.own.color && (m.group || m.color !== TAG_COLORS[0]);
            return `<div class="syfe-nativetag__row" data-tag="${escapeHTML(s.name)}" data-depth="${depth}"${indent}>
                <span class="syfe-nativetag__dot" style="background:${escapeHTML(color)}"></span>
                <button class="syfe-nativetag__name" data-act="open-page" title="打开/创建标签页">${depth > 0 ? "↳ " : ""}#${escapeHTML(s.name)}</button>
                <span class="syfe-nativetag__count" title="${s.count} 次引用 / ${s.docCount} 篇文档">${s.docCount} 篇</span>
                ${m.group ? `<span class="syfe-nativetag__group"${ruleMatched ? ` title="由分组规则匹配"` : ""}>${escapeHTML(m.group)}</span>` : ""}
                <span class="fn__flex-1"></span>
                <span class="syfe-nativetag__act" data-act="docs" title="查看关联文档">文档</span>
                <span class="syfe-nativetag__act" data-act="rename" title="重命名标签">重命名</span>
                <span class="syfe-nativetag__act" data-act="merge" title="合并到另一个标签">合并</span>
                <input class="syfe-nativetag__color" type="color" data-act="color" value="${escapeHTML(color)}" title="标签颜色" />
                <span class="syfe-nativetag__act" data-act="group" title="设置分组">分组</span>
                <span class="syfe-nativetag__act" data-act="sync-page" title="刷新标签页关联文档">同步</span>
            </div>`;
        }).join("");
    };

    const load = async () => {
        busy = true;
        renderList();
        try {
            meta = normalizeMeta(await plugin?.loadData?.(META_KEY));
            stats = await listNativeTagStats();
        } catch (e) {
            showMessage(`读取原生标签失败：${(e as Error)?.message || e}`, 4000, "error");
        } finally {
            busy = false;
            renderGroupOptions();
            renderList();
        }
    };

    const doOpenPage = async (tag: string) => {
        try {
            const folder = meta.settings?.pageFolder || undefined;
            let docId = "";
            if (meta.settings?.autoRefresh) {
                const res = await syncNativeTagPage(tag, {folder});
                docId = res.docId;
            } else {
                docId = await openOrCreateNativeTagPage(tag, {folder});
            }
            openTagPage(docId);
            showMessage(`已打开标签页 #${tag}`, 2000, "info");
            dialog.destroy();
            onChanged?.();
        } catch (e) {
            showMessage(`打开标签页失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    const doSyncPage = async (tag: string) => {
        busy = true;
        renderList();
        try {
            const res = await syncNativeTagPage(tag, {folder: meta.settings?.pageFolder || undefined});
            if (res.created) showMessage(`已为 #${tag} 新建并同步标签页（${res.docs.length} 篇关联文档）`, 2800, "info");
            else if (res.changed) showMessage(`已刷新 #${tag} 标签页（${res.docs.length} 篇关联文档）`, 2600, "info");
            else showMessage(`#${tag} 标签页关联文档已是最新（${res.docs.length} 篇）`, 2400, "info");
            onChanged?.();
        } catch (e) {
            showMessage(`刷新标签页失败：${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            busy = false;
            renderList();
        }
    };

    const doNewNote = async (tag: string) => {
        try {
            const docId = await createNativeNoteWithTag(tag, {folder: meta.settings?.newNoteFolder || undefined});
            openTagPage(docId);
            showMessage(`已新建笔记并添加标签 #${tag}`, 2600, "info");
            onChanged?.();
        } catch (e) {
            showMessage(`新建带标签笔记失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    const openRulesDialog = () => {
        const rulesText = formatGroupRulesText(meta.groupRules || []);
        const d = new Dialog({
            title: "标签分组规则与标签页目录",
            width: "580px",
            content: `<div class="b3-dialog__content">
                <div class="b3-form__label" style="display:block;margin-bottom:4px;">分组规则（每行一条：组名 | 颜色(可空) | 模式1, 模式2）</div>
                <textarea class="b3-text-field fn__block" data-role="rules" spellcheck="false" style="height:150px;font-family:var(--b3-font-family-code);resize:vertical;" placeholder="project | #3498db | project, work/*&#10;daily |  | /^daily\\//">${escapeHTML(rulesText)}</textarea>
                <div class="syfe-quicktag__hint">模式支持精确标签（同时匹配其子标签）、通配符 <code>work/*</code> 与正则 <code>/^daily\\//</code>；单个标签手动设置的颜色/分组优先于规则。示例：project | #3498db | project, work/*</div>
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">标签页目录（留空使用默认 /标签页）</div>
                <input class="b3-text-field fn__block" data-role="page-folder" value="${escapeHTML(meta.settings?.pageFolder || "")}" placeholder="/标签页" />
                <div class="b3-form__label" style="display:block;margin:10px 0 4px;">「新建带此标签的笔记」存放目录（留空使用默认 /笔记）</div>
                <input class="b3-text-field fn__block" data-role="note-folder" value="${escapeHTML(meta.settings?.newNoteFolder || "")}" placeholder="/笔记" />
                <label style="display:flex;align-items:center;gap:6px;margin-top:12px;font-size:13px;">
                    <input type="checkbox" data-role="auto-refresh"${meta.settings?.autoRefresh ? " checked" : ""} /> 打开已有标签页前自动刷新关联文档列表
                </label>
                <div class="syfe-quicktag__hint">刷新/同步只更新「关联文档」标记区内的引用列表，不会改动你在标签页里写的其他正文。</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" data-act="cancel">取消</button>
                <button class="b3-button" data-act="save">保存</button>
            </div>`,
        });
        const rootEl = d.element;
        rootEl.addEventListener("click", (ev) => {
            const act = (ev.target as HTMLElement).dataset.act;
            if (act === "cancel") { d.destroy(); return; }
            if (act !== "save") return;
            const rulesEl = rootEl.querySelector('[data-role="rules"]') as HTMLTextAreaElement;
            let rules: TagGroupRule[];
            try {
                rules = parseGroupRulesText(rulesEl.value);
            } catch (e) {
                showMessage((e as Error)?.message || String(e), 4000, "error");
                return;
            }
            const pageFolder = (rootEl.querySelector('[data-role="page-folder"]') as HTMLInputElement).value.trim();
            const noteFolder = (rootEl.querySelector('[data-role="note-folder"]') as HTMLInputElement).value.trim();
            const autoRefresh = (rootEl.querySelector('[data-role="auto-refresh"]') as HTMLInputElement).checked;
            if (rules.length) meta.groupRules = rules; else delete meta.groupRules;
            const settings: TagPageSettings = {};
            if (pageFolder) settings.pageFolder = pageFolder;
            if (noteFolder) settings.newNoteFolder = noteFolder;
            if (autoRefresh) settings.autoRefresh = true;
            if (Object.keys(settings).length) meta.settings = settings; else delete meta.settings;
            void saveMeta().then(() => {
                renderGroupOptions();
                renderList();
                showMessage(`已保存 ${rules.length} 条分组规则`, 2400, "info");
                d.destroy();
            });
        });
    };

    const showDocs = async (tag: string) => {
        detailEl.style.display = "";
        detailEl.dataset.tag = tag;
        detailEl.innerHTML = `<div class="syfe-nativetag__detailhead">#${escapeHTML(tag)} 关联文档</div><div class="syfe-nativetag__emptylines">加载中…</div>`;
        try {
            const docs = await listDocsForNativeTag(tag);
            detailEl.innerHTML = `<div class="syfe-nativetag__detailhead">#${escapeHTML(tag)} 关联文档（${docs.length}）
                <button class="b3-button b3-button--text" data-act="sync-page" data-tag="${escapeHTML(tag)}" title="刷新标签页中的关联文档列表">刷新标签页</button>
                <button class="b3-button b3-button--text" data-act="new-note" data-tag="${escapeHTML(tag)}" title="新建一篇带此标签的笔记并打开">新建带此标签的笔记</button>
                <button class="b3-button b3-button--text" data-act="close-detail">关闭</button></div>
                ${docs.length ? docs.map(d => `<button class="syfe-nativetag__doc" data-act="open-doc" data-id="${escapeHTML(d.rootId)}" title="${escapeHTML(d.hpath || "")}">${escapeHTML(d.title)}</button>`).join("")
                    : `<div class="syfe-nativetag__empty">该标签匹配到的文档块不在 blocks 表中，可能刚写入尚未落库，请稍后刷新</div>`}`;
        } catch (e) {
            detailEl.innerHTML = `<div class="syfe-nativetag__empty">读取失败：${escapeHTML((e as Error)?.message || String(e))}</div>`;
        }
    };

    dialog.element.addEventListener("click", (ev) => {
        const t = ev.target as HTMLElement;
        const actEl = t.closest("[data-act]") as HTMLElement | null;
        const act = actEl?.getAttribute("data-act") || t.dataset.act || "";
        if (act === "refresh") { void load(); return; }
        if (act === "rules") { openRulesDialog(); return; }
        if (act === "quick-tag") {
            openQuickTagDialog(plugin, () => { onChanged?.(); void load(); });
            return;
        }
        if (act === "new-page") {
            promptInput("新建/打开标签页", "标签名（可带 #，可以输入新标签）", "", (value) => {
                const tag = normalizeTag(value);
                if (!tag) { showMessage("标签名不能为空", 2000, "error"); return; }
                void doOpenPage(tag);
            });
            return;
        }
        if (act === "close-detail") { detailEl.style.display = "none"; return; }
        if (act === "open-doc") {
            const id = actEl?.dataset.id || t.dataset.id;
            if (id) openTagPage(id);
            return;
        }
        if (act === "sync-page") {
            const tag = actEl?.dataset.tag || t.closest("[data-tag]")?.getAttribute("data-tag") || "";
            if (tag) void doSyncPage(tag);
            return;
        }
        if (act === "new-note") {
            const tag = actEl?.dataset.tag || t.closest("[data-tag]")?.getAttribute("data-tag") || "";
            if (tag) void doNewNote(tag);
            return;
        }
        const row = t.closest("[data-tag]") as HTMLElement | null;
        if (!row) return;
        const tag = row.dataset.tag || "";
        if (act === "open-page") { void doOpenPage(tag); return; }
        if (act === "docs") { void showDocs(tag); return; }
        if (act === "rename") {
            promptInput(`重命名 #${tag}`, "新标签名", tag, (value, withChildren) => {
                const next = normalizeTag(value);
                if (!next || next === tag) return;
                void (async () => {
                    busy = true; renderList();
                    try {
                        const res = await renameNativeTagDetailed(tag, next, withChildren);
                        meta = migrateTagMetaKeys(meta, tag, next, withChildren);
                        await saveMeta();
                        const extra = `${res.pages.length ? `，迁移标签页 ${res.pages.length} 篇` : ""}${res.errors.length ? `，失败 ${res.errors.length} 处` : ""}`;
                        showMessage(`已把 #${tag} 重命名为 #${next}（${res.blocks} 处${withChildren ? "，含子标签" : ""}${extra}）`, 3600, res.errors.length ? "error" : "info");
                        onChanged?.();
                    } catch (e) {
                        showMessage(`重命名失败：${(e as Error)?.message || e}`, 5000, "error");
                    } finally { busy = false; await load(); }
                })();
            }, false, {checkboxLabel: `同时处理子标签（#${tag}/…）`});
            return;
        }
        if (act === "merge") {
            promptInput(`合并 #${tag}`, "合并到标签（目标已有则自动合并，不存在则创建）", "", (value, withChildren) => {
                const next = normalizeTag(value);
                if (!next || next === tag) return;
                void (async () => {
                    busy = true; renderList();
                    try {
                        const res = await renameNativeTagDetailed(tag, next, withChildren);
                        meta = migrateTagMetaKeys(meta, tag, next, withChildren);
                        await saveMeta();
                        const extra = `${res.pages.length ? `，迁移标签页 ${res.pages.length} 篇` : ""}${res.errors.length ? `，失败 ${res.errors.length} 处` : ""}`;
                        showMessage(`已把 #${tag} 合并到 #${next}（${res.blocks} 处${withChildren ? "，含子标签" : ""}${extra}）`, 3600, res.errors.length ? "error" : "info");
                        onChanged?.();
                    } catch (e) {
                        showMessage(`合并失败：${(e as Error)?.message || e}`, 5000, "error");
                    } finally { busy = false; await load(); }
                })();
            }, false, {checkboxLabel: `同时合并子标签（#${tag}/…）`});
            return;
        }
        if (act === "group") {
            const initialGroup = meta.tags[tag]?.group || resolveTagMeta(tag, meta).group || "";
            promptInput(`设置 #${tag} 分组`, "分组名（留空清除显式分组；分组规则仍会生效）", initialGroup, (value) => {
                const next = value.trim();
                if (!meta.tags[tag]) meta.tags[tag] = {};
                if (next) meta.tags[tag].group = next;
                else delete meta.tags[tag].group;
                if (!meta.tags[tag].color && !meta.tags[tag].group) delete meta.tags[tag];
                void saveMeta().then(() => { renderGroupOptions(); renderList(); });
            }, true);
            return;
        }
    });

    dialog.element.addEventListener("change", (ev) => {
        const t = ev.target as HTMLElement;
        if (t.dataset.act === "color") {
            const row = t.closest("[data-tag]") as HTMLElement | null;
            const tag = row?.dataset.tag;
            if (!tag) return;
            const color = (t as HTMLInputElement).value;
            if (!meta.tags[tag]) meta.tags[tag] = {};
            meta.tags[tag].color = color;
            void saveMeta().then(() => renderList());
        } else if (t === groupEl) {
            groupFilter = groupEl.value;
            renderList();
        }
    });
    queryEl.addEventListener("input", () => { query = queryEl.value; renderList(); });

    void load();
}

async function loadTagMeta(plugin: any): Promise<MetaStore> {
    try {
        return normalizeMeta(await plugin?.loadData?.(META_KEY));
    } catch {
        return {tags: {}};
    }
}

// ===== tag-pages 独立命令入口（对齐参考仓库 5 条 addCommand 中的其余 4 条） =====

/** 打开标签页…（可输入已有或全新标签；不存在时自动创建真实标签页文档并打开） */
export function openTagPageDialog(plugin: any, onChanged?: () => void): void {
    promptInput("打开标签页", "标签名（可带 #；不存在的标签会自动创建标签页文档）", "", value => {
        const tag = normalizeTag(value);
        if (!tag) { showMessage("标签名不能为空", 2400, "error"); return; }
        void (async () => {
            const meta = await loadTagMeta(plugin);
            const folder = meta.settings?.pageFolder || undefined;
            let docId = "";
            if (meta.settings?.autoRefresh) {
                const res = await syncNativeTagPage(tag, {folder});
                docId = res.docId;
            } else {
                docId = await openOrCreateNativeTagPage(tag, {folder});
            }
            openTagPage(docId);
            showMessage(`已打开标签页 #${tag}`, 2400, "info");
            onChanged?.();
        })().catch(e => showMessage(`打开标签页失败：${(e as Error)?.message || e}`, 5000, "error"));
    }, false);
}

/** 重命名或合并标签…（两步输入：源标签 → 目标标签，可选包含子标签） */
export function openTagRenameDialog(plugin: any, onChanged?: () => void): void {
    promptInput("重命名或合并标签", "源标签名（可带 #）", "", value => {
        const from = normalizeTag(value);
        if (!from) { showMessage("标签名不能为空", 2400, "error"); return; }
        promptInput(`重命名或合并 #${from}`, "目标标签名（已存在则合并，不存在则创建）", "", (targetValue, withChildren) => {
            const to = normalizeTag(targetValue);
            if (!to) { showMessage("目标标签名不能为空", 2400, "error"); return; }
            if (to === from) { showMessage("目标标签与源标签相同", 2400, "info"); return; }
            void (async () => {
                const res = await renameNativeTagDetailed(from, to, withChildren);
                const meta = await loadTagMeta(plugin);
                const migrated = migrateTagMetaKeys(meta, from, to, withChildren);
                try { await plugin?.saveData?.(META_KEY, migrated); } catch { /* ignore */ }
                const extra = `${res.pages.length ? `，迁移标签页 ${res.pages.length} 篇` : ""}${res.errors.length ? `，失败 ${res.errors.length} 处` : ""}`;
                showMessage(`已把 #${from} 重命名/合并到 #${to}（${res.blocks} 处${withChildren ? "，含子标签" : ""}${extra}）`, 3600, res.errors.length ? "error" : "info");
                onChanged?.();
            })().catch(e => showMessage(`重命名/合并失败：${(e as Error)?.message || e}`, 5000, "error"));
        }, false, {checkboxLabel: `同时处理子标签（#${from}/…）`});
    }, false);
}

/** 快速给当前/指定笔记打标签…（打开快速打标签对话框） */
export function openTagQuickDialog(plugin: any, onChanged?: () => void): void {
    openQuickTagDialog(plugin, onChanged);
}

/** 为标签新建页面…（创建一篇带该标签的笔记并打开） */
export function openTagCreateNoteDialog(plugin: any, onChanged?: () => void): void {
    promptInput("为标签新建页面", "标签名（可带 #；新笔记会写入该标签并打开）", "", value => {
        const tag = normalizeTag(value);
        if (!tag) { showMessage("标签名不能为空", 2400, "error"); return; }
        void (async () => {
            const meta = await loadTagMeta(plugin);
            const docId = await createNativeNoteWithTag(tag, {folder: meta.settings?.newNoteFolder || undefined});
            openTagPage(docId);
            showMessage(`已为 #${tag} 新建笔记并打开`, 2600, "info");
            onChanged?.();
        })().catch(e => showMessage(`新建标签笔记失败：${(e as Error)?.message || e}`, 5000, "error"));
    }, false);
}