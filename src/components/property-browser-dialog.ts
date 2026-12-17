// 属性画廊 / Vault Explorer（vault-explorer 的按功能整合版）：
// - 四种视图：卡片 / 列表 / 表格 / 动态
// - 搜索、属性值过滤、高级筛选规则（文件名/目录/摘要/标签/属性 + and/or）
// - 排序（更新时间/创建时间/标题/路径/随机 + 升降序）、分页、仅含属性
// - 筛选组保存/加载（localStorage）、来源封面（frontmatter 属性/正文首图）
// 纯只读，点击条目用插件自己的页签打开文件。
import {Dialog} from "siyuan";
import {
    formatPropertyValue,
    propertyFieldEntries,
    propertyFileName,
    propertySubtitle,
    scanPropertyNotesCached,
    type PropertyNote,
} from "../utils/property-browser";
import {promptDialog} from "./file-tree";

type ViewMode = "grid" | "list" | "table" | "feed";
type RuleType = "file" | "folder" | "content" | "tag" | "property";
type RuleOp = "contains" | "equals" | "not-contains" | "exists" | "missing";

interface FilterRule {
    id: string;
    enabled: boolean;
    type: RuleType;
    op: RuleOp;
    key: string;
    value: string;
}

interface PbsPrefs {
    view: ViewMode;
    sort: "updated" | "created" | "title" | "path" | "random";
    dir: "asc" | "desc";
    pageSize: number;
    logic: "and" | "or";
    rules: FilterRule[];
    onlyProps: boolean;
}

interface FilterGroup {
    name: string;
    logic: "and" | "or";
    rules: FilterRule[];
}

const PREFS_KEY = "syfe-pbrowser-prefs-v1";
const GROUPS_KEY = "syfe-pbrowser-groups-v1";
const PAGE_SIZES = [24, 48, 96, 200];
const DEFAULT_PREFS: PbsPrefs = {
    view: "grid",
    sort: "updated",
    dir: "desc",
    pageSize: 24,
    logic: "and",
    rules: [],
    onlyProps: false,
};

function esc(value: unknown): string {
    return String(value ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function uid(): string {
    return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function safeLoad<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return fallback;
        return JSON.parse(raw) as T;
    } catch {
        return fallback;
    }
}

function safeSave(key: string, value: unknown): void {
    try {
        localStorage.setItem(key, JSON.stringify(value));
    } catch {
        // 本地偏好写失败不阻断搜索
    }
}

function loadPrefs(): PbsPrefs {
    const raw = safeLoad<any>(PREFS_KEY, null);
    if (!raw || typeof raw !== "object") return {...DEFAULT_PREFS, rules: []};
    const rules = Array.isArray(raw.rules) ? raw.rules.filter((r: any) => r && typeof r === "object").map((r: any) => ({
        id: String(r.id || uid()),
        enabled: r.enabled !== false,
        type: (["file", "folder", "content", "tag", "property"].includes(r.type) ? r.type : "file") as RuleType,
        op: (["contains", "equals", "not-contains", "exists", "missing"].includes(r.op) ? r.op : "contains") as RuleOp,
        key: String(r.key || ""),
        value: String(r.value || ""),
    })) : [];
    return {
        view: (["grid", "list", "table", "feed"].includes(raw.view) ? raw.view : "grid") as ViewMode,
        sort: (["updated", "created", "title", "path", "random"].includes(raw.sort) ? raw.sort : "updated") as PbsPrefs["sort"],
        dir: raw.dir === "asc" ? "asc" : "desc",
        pageSize: PAGE_SIZES.includes(Number(raw.pageSize)) ? Number(raw.pageSize) : 24,
        logic: raw.logic === "or" ? "or" : "and",
        rules,
        onlyProps: raw.onlyProps === true,
    };
}

function formatUpdated(ms: number): string {
    if (!ms) return "";
    const d = new Date(ms);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function parseDateMs(value: string): number {
    const s = String(value || "").trim();
    if (!s) return 0;
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T](\d{1,2}):(\d{2}))?/.exec(s);
    if (m) {
        const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4] || 0), Number(m[5] || 0));
        if (!Number.isNaN(d.getTime())) return d.getTime();
    }
    const t = Date.parse(s);
    return Number.isNaN(t) ? 0 : t;
}

function createdMs(note: PropertyNote): number {
    for (const key of ["created", "ctime", "date", "datetime", "创建时间", "创建日期"]) {
        const t = parseDateMs(note.fields[key] || "");
        if (t) return t;
    }
    return note.updatedMs;
}

function hashString(s: string, seed: number): number {
    let h = (seed | 0) ^ 2166136261;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 16777619);
    }
    return h >>> 0;
}

function coverLetter(note: PropertyNote): string {
    return esc((note.title || "?").slice(0, 1).toUpperCase());
}

function renderCover(note: PropertyNote, kind: "grid" | "list" | "feed"): string {
    const cover = note.cover;
    if (!cover) return `<span class="syfe-pbrowser__letter">${coverLetter(note)}</span>`;
    return `<img class="syfe-pbrowser__coverimg" src="${esc(cover)}" alt="" data-letter="${coverLetter(note)}" data-cover-kind="${kind}">`;
}

function ruleNeedsValue(op: RuleOp): boolean {
    return op === "contains" || op === "equals" || op === "not-contains";
}

function ruleValue(note: PropertyNote, rule: FilterRule): string {
    switch (rule.type) {
        case "file": return propertyFileName(note);
        case "folder": return propertySubtitle(note);
        case "content": return `${note.title}\n${note.excerpt}`;
        case "tag": return note.tags.map(t => `#${t}`).join(" ");
        case "property": return rule.key ? formatPropertyValue(note, rule.key) : Object.values(note.fields).join("\n");
        default: return "";
    }
}

function matchOneRule(note: PropertyNote, rule: FilterRule): boolean {
    if (!rule.enabled) return true;
    if (rule.type === "property" && (rule.op === "exists" || rule.op === "missing")) {
        const has = rule.key
            ? !!String(note.fields[rule.key] || "").trim()
            : Object.keys(note.fields).some(k => String(note.fields[k] || "").trim());
        return rule.op === "exists" ? has : !has;
    }
    if (ruleNeedsValue(rule.op) && !rule.value.trim()) return true;
    const hay = ruleValue(note, rule).toLowerCase();
    const needle = rule.value.trim().toLowerCase();
    if (rule.op === "contains") return hay.includes(needle);
    if (rule.op === "not-contains") return !hay.includes(needle);
    if (rule.op === "equals") return hay.trim() === needle;
    if (rule.op === "exists") return hay.trim().length > 0;
    if (rule.op === "missing") return hay.trim().length === 0;
    return true;
}

function matchRules(note: PropertyNote, rules: FilterRule[], logic: "and" | "or"): boolean {
    const active = rules.filter(r => r.enabled && !(ruleNeedsValue(r.op) && !r.value.trim()));
    if (!active.length) return true;
    return logic === "or"
        ? active.some(r => matchOneRule(note, r))
        : active.every(r => matchOneRule(note, r));
}

const RULE_TYPE_LABELS: Record<RuleType, string> = {
    file: "文件名", folder: "所在目录", content: "标题/摘要", tag: "标签", property: "属性",
};
const RULE_OP_LABELS: Record<RuleOp, string> = {
    contains: "包含", equals: "等于", "not-contains": "不包含", exists: "存在", missing: "缺失",
};
const VIEW_LABELS: Record<ViewMode, string> = {
    grid: "卡片", list: "列表", table: "表格", feed: "动态",
};

export function openPropertyBrowserDialog(plugin: any): void {
    let allNotes: PropertyNote[] = [];
    let properties: {key: string; count: number}[] = [];
    let scanned = 0;
    let skipped = 0;
    let truncated = false;
    let loading = false;
    let propertyKey = "";
    let page = 0;
    let randomSeed = Date.now();
    let prefs: PbsPrefs = loadPrefs();
    let groups: FilterGroup[] = safeLoad<FilterGroup[]>(GROUPS_KEY, []);
    if (!Array.isArray(groups)) groups = [];

    const dialog = new Dialog({
        title: "属性画廊 · Vault Explorer",
        width: "1120px",
        height: "780px",
        content: `<div class="b3-dialog__content syfe-pbrowser">
            <div class="syfe-pbrowser__bar">
                <input class="b3-text-field syfe-pbrowser__search" id="syfe-pbrowser-search" placeholder="搜索标题、路径、属性、标签、摘要…">
                <div class="syfe-pbrowser__views" id="syfe-pbrowser-views">${(Object.keys(VIEW_LABELS) as ViewMode[]).map(v =>
                    `<button class="b3-button b3-button--outline syfe-pbrowser__viewbtn" data-view="${v}" title="${VIEW_LABELS[v]}视图">${VIEW_LABELS[v]}</button>`).join("")}</div>
                <select class="b3-select syfe-pbrowser__sort" id="syfe-pbrowser-sort">
                    <option value="updated">按更新时间</option>
                    <option value="created">按创建时间</option>
                    <option value="title">按标题</option>
                    <option value="path">按路径</option>
                    <option value="random">随机</option>
                </select>
                <button class="b3-button b3-button--outline syfe-pbrowser__dir" id="syfe-pbrowser-dir" title="切换升序/降序">↓</button>
                <select class="b3-select syfe-pbrowser__pagesize" id="syfe-pbrowser-pagesize">${PAGE_SIZES.map(n => `<option value="${n}">每页 ${n}</option>`).join("")}</select>
                <label class="syfe-pbrowser__check"><input type="checkbox" id="syfe-pbrowser-onlyprops"> 仅含属性</label>
                <button class="b3-button b3-button--outline" id="syfe-pbrowser-reload">重新扫描</button>
            </div>
            <div class="syfe-pbrowser__bar syfe-pbrowser__bar--filters">
                <select class="b3-select syfe-pbrowser__prop" id="syfe-pbrowser-prop"><option value="">全部属性</option></select>
                <input class="b3-text-field syfe-pbrowser__value" id="syfe-pbrowser-value" placeholder="任意属性值包含…">
                <span class="fn__flex-1"></span>
                <select class="b3-select syfe-pbrowser__group" id="syfe-pbrowser-group" title="加载已保存的筛选组"><option value="">筛选组…</option></select>
                <button class="b3-button b3-button--outline" id="syfe-pbrowser-save-group" title="把当前高级筛选规则保存为筛选组">保存筛选组</button>
                <button class="b3-button b3-button--outline" id="syfe-pbrowser-del-group">删除组</button>
                <button class="b3-button" id="syfe-pbrowser-add-rule">+ 筛选规则</button>
            </div>
            <div class="syfe-pbrowser__rules" id="syfe-pbrowser-rules"></div>
            <div class="syfe-pbrowser__stats" id="syfe-pbrowser-stats">正在扫描 Markdown 属性…</div>
            <div class="syfe-pbrowser__content syfe-pbrowser__content--grid" id="syfe-pbrowser-content"></div>
            <div class="syfe-pbrowser__pager" id="syfe-pbrowser-pager"></div>
        </div>`,
    });
    const q = <T extends HTMLElement>(sel: string): T => dialog.element.querySelector(sel) as T;
    const searchEl = q<HTMLInputElement>("#syfe-pbrowser-search");
    const viewsEl = q<HTMLElement>("#syfe-pbrowser-views");
    const sortEl = q<HTMLSelectElement>("#syfe-pbrowser-sort");
    const dirEl = q<HTMLButtonElement>("#syfe-pbrowser-dir");
    const pageSizeEl = q<HTMLSelectElement>("#syfe-pbrowser-pagesize");
    const onlyPropsEl = q<HTMLInputElement>("#syfe-pbrowser-onlyprops");
    const reloadBtn = q<HTMLButtonElement>("#syfe-pbrowser-reload");
    const propEl = q<HTMLSelectElement>("#syfe-pbrowser-prop");
    const valueEl = q<HTMLInputElement>("#syfe-pbrowser-value");
    const groupEl = q<HTMLSelectElement>("#syfe-pbrowser-group");
    const saveGroupBtn = q<HTMLButtonElement>("#syfe-pbrowser-save-group");
    const delGroupBtn = q<HTMLButtonElement>("#syfe-pbrowser-del-group");
    const addRuleBtn = q<HTMLButtonElement>("#syfe-pbrowser-add-rule");
    const rulesEl = q<HTMLElement>("#syfe-pbrowser-rules");
    const statsEl = q<HTMLElement>("#syfe-pbrowser-stats");
    const contentEl = q<HTMLElement>("#syfe-pbrowser-content");
    const pagerEl = q<HTMLElement>("#syfe-pbrowser-pager");

    // 从旧版控件值同步初始状态
    searchEl.value = "";
    sortEl.value = prefs.sort;
    dirEl.textContent = prefs.dir === "asc" ? "↑" : "↓";
    pageSizeEl.value = String(prefs.pageSize);
    onlyPropsEl.checked = prefs.onlyProps;
    viewsEl.querySelectorAll<HTMLButtonElement>("[data-view]").forEach(btn => {
        btn.classList.toggle("is-active", btn.dataset.view === prefs.view);
    });

    const persist = () => safeSave(PREFS_KEY, prefs);

    const renderGroupSelect = () => {
        const keep = groupEl.value;
        groupEl.innerHTML = `<option value="">筛选组…</option>` + groups.map((g, i) => `<option value="${i}">${esc(g.name)} (${g.rules.length})</option>`).join("");
        if (keep && groups[Number(keep)]) groupEl.value = keep;
        else groupEl.value = "";
    };

    const renderRules = () => {
        const rows = prefs.rules.map(rule => {
            const keyInput = `<input class="b3-text-field syfe-pbrowser__rkey" data-rule-field="key" value="${esc(rule.key)}" placeholder="属性名（留空=任意）" ${rule.type === "property" ? "" : "disabled"} />`;
            const valueInput = `<input class="b3-text-field syfe-pbrowser__rval" data-rule-field="value" value="${esc(rule.value)}" placeholder="${ruleNeedsValue(rule.op) ? "筛选值…" : "（存在/缺失无需值）"}" ${ruleNeedsValue(rule.op) ? "" : "disabled"} />`;
            return `<div class="syfe-pbrowser__rule${rule.enabled ? "" : " is-off"}" data-rule-id="${rule.id}">
                <input type="checkbox" data-rule-field="enabled" ${rule.enabled ? "checked" : ""} title="启用/停用规则" />
                <select class="b3-select" data-rule-field="type">${(Object.keys(RULE_TYPE_LABELS) as RuleType[]).map(t => `<option value="${t}" ${rule.type === t ? "selected" : ""}>${RULE_TYPE_LABELS[t]}</option>`).join("")}</select>
                <select class="b3-select" data-rule-field="op">${(Object.keys(RULE_OP_LABELS) as RuleOp[]).map(o => `<option value="${o}" ${rule.op === o ? "selected" : ""}>${RULE_OP_LABELS[o]}</option>`).join("")}</select>
                ${keyInput}${valueInput}
                <button class="b3-button b3-button--text syfe-pbrowser__rdel" data-rule-del="1" title="删除规则">×</button>
            </div>`;
        }).join("");
        rulesEl.innerHTML = `<div class="syfe-pbrowser__ruleshead">
            <span>高级筛选</span>
            <select class="b3-select" id="syfe-pbrowser-logic" title="多条规则的组合逻辑">
                <option value="and" ${prefs.logic === "and" ? "selected" : ""}>全部满足 (AND)</option>
                <option value="or" ${prefs.logic === "or" ? "selected" : ""}>任一满足 (OR)</option>
            </select>
            <span class="syfe-pbrowser__ruleshint">${prefs.rules.length ? `${prefs.rules.length} 条规则 · 按文件名/目录/摘要/标签/属性过滤` : "可添加按文件名、目录、摘要、标签或 frontmatter 属性的筛选规则，支持保存为筛选组。"}</span>
        </div>${rows ? `<div class="syfe-pbrowser__ruleslist">${rows}</div>` : ""}`;
    };

    const renderGrid = (list: PropertyNote[]): string => {
        return `<div class="syfe-pbrowser__grid">${list.map(note => {
            const cover = note.cover;
            const tags = note.tags.slice(0, 4).map(t => `<span class="syfe-pbrowser__tag">#${esc(t)}</span>`).join("");
            const fields = propertyFieldEntries(note, 3).map(f =>
                `<div class="syfe-pbrowser__field"><span class="syfe-pbrowser__key">${esc(f.key)}</span><span class="syfe-pbrowser__val" title="${esc(f.value)}">${esc(f.value)}</span></div>`
            ).join("");
            const updated = formatUpdated(note.updatedMs);
            return `<button class="syfe-pbrowser__card" data-path="${esc(note.path)}" title="${esc(note.path)}">
                <div class="syfe-pbrowser__cover${cover ? "" : " is-empty"}">${renderCover(note, "grid")}</div>
                <div class="syfe-pbrowser__body">
                    <div class="syfe-pbrowser__title">${esc(note.title)}</div>
                    <div class="syfe-pbrowser__path">${esc(propertyFileName(note))}</div>
                    ${note.excerpt ? `<div class="syfe-pbrowser__excerpt">${esc(note.excerpt)}</div>` : ""}
                    <div class="syfe-pbrowser__tags">${tags}</div>
                    <div class="syfe-pbrowser__fields">${fields}</div>
                    <div class="syfe-pbrowser__meta">${esc(propertySubtitle(note))}${updated ? ` · ${esc(updated)}` : ""}</div>
                </div>
            </button>`;
        }).join("")}</div>`;
    };

    const renderList = (list: PropertyNote[]): string => {
        return `<div class="syfe-pbrowser__list">${list.map(note => {
            const updated = formatUpdated(note.updatedMs);
            const tags = note.tags.slice(0, 6).map(t => `<span class="syfe-pbrowser__tag">#${esc(t)}</span>`).join("");
            const fields = propertyFieldEntries(note, 4).map(f =>
                `<span class="syfe-pbrowser__kv"><b>${esc(f.key)}</b> ${esc(f.value)}</span>`
            ).join("");
            return `<button class="syfe-pbrowser__row" data-path="${esc(note.path)}" title="${esc(note.path)}">
                <span class="syfe-pbrowser__rowthumb${note.cover ? "" : " is-empty"}">${renderCover(note, "list")}</span>
                <span class="syfe-pbrowser__rowmain">
                    <span class="syfe-pbrowser__rowtitle">${esc(note.title)} <small>${esc(propertyFileName(note))}</small></span>
                    <span class="syfe-pbrowser__rowexcerpt">${esc(note.excerpt || propertySubtitle(note))}</span>
                    <span class="syfe-pbrowser__rowmeta">${tags}${fields}</span>
                </span>
                <span class="syfe-pbrowser__rowdate">${esc(updated)}</span>
            </button>`;
        }).join("")}</div>`;
    };

    const tableColumns = (): string[] => {
        const keys: string[] = [];
        for (const p of properties) {
            if (keys.length >= 6) break;
            if (["title", "tags", "created", "updated", "date"].includes(p.key.toLowerCase())) continue;
            keys.push(p.key);
        }
        return keys;
    };

    const renderTable = (list: PropertyNote[]): string => {
        const cols = tableColumns();
        const head = `<tr><th>标题</th><th>路径</th><th>标签</th>${cols.map(k => `<th>${esc(k)}</th>`).join("")}<th>更新时间</th></tr>`;
        const rows = list.map(note => `<tr data-path="${esc(note.path)}" title="${esc(note.path)}">
            <td class="syfe-pbrowser__ttl">${esc(note.title)}</td>
            <td class="syfe-pbrowser__tpath">${esc(note.path)}</td>
            <td>${note.tags.slice(0, 5).map(t => `#${esc(t)}`).join(" ")}</td>
            ${cols.map(k => `<td>${esc(formatPropertyValue(note, k))}</td>`).join("")}
            <td class="syfe-pbrowser__tdate">${esc(formatUpdated(note.updatedMs))}</td>
        </tr>`).join("");
        return `<div class="syfe-pbrowser__tablewrap"><table class="syfe-pbrowser__table"><thead>${head}</thead><tbody>${rows}</tbody></table></div>`;
    };

    const renderFeed = (list: PropertyNote[]): string => {
        return `<div class="syfe-pbrowser__feed">${list.map(note => {
            const updated = formatUpdated(note.updatedMs);
            const tags = note.tags.map(t => `<span class="syfe-pbrowser__tag">#${esc(t)}</span>`).join("");
            const fields = propertyFieldEntries(note, 6).map(f =>
                `<div class="syfe-pbrowser__field"><span class="syfe-pbrowser__key">${esc(f.key)}</span><span class="syfe-pbrowser__val" title="${esc(f.value)}">${esc(f.value)}</span></div>`
            ).join("");
            return `<article class="syfe-pbrowser__feedcard" data-path="${esc(note.path)}">
                ${note.cover ? `<div class="syfe-pbrowser__feedcover"><img class="syfe-pbrowser__coverimg" src="${esc(note.cover)}" alt="" data-letter="${coverLetter(note)}" data-cover-kind="feed"></div>` : ""}
                <div class="syfe-pbrowser__feedbody">
                    <button class="syfe-pbrowser__feedopen" data-path="${esc(note.path)}">${esc(note.title)}</button>
                    <div class="syfe-pbrowser__feedmeta">${esc(propertySubtitle(note))} · ${esc(propertyFileName(note))}${updated ? ` · ${esc(updated)}` : ""}</div>
                    <div class="syfe-pbrowser__feedexcerpt">${esc(note.excerpt || "（无正文摘要）")}</div>
                    <div class="syfe-pbrowser__tags">${tags}</div>
                    ${fields ? `<div class="syfe-pbrowser__fields syfe-pbrowser__fields--feed">${fields}</div>` : ""}
                </div>
            </article>`;
        }).join("")}</div>`;
    };

    const renderResults = () => {
        const needle = searchEl.value.trim().toLowerCase();
        const valueNeedle = valueEl.value.trim().toLowerCase();
        let list = allNotes.filter(note => {
            if (prefs.onlyProps && !Object.keys(note.fields).length) return false;
            if (needle) {
                const hay = [note.title, note.path, note.excerpt, ...note.tags, ...Object.values(note.fields)].join("\n").toLowerCase();
                if (!hay.includes(needle)) return false;
            }
            if (valueNeedle) {
                if (propertyKey) {
                    if (!formatPropertyValue(note, propertyKey).toLowerCase().includes(valueNeedle)) return false;
                } else {
                    const hay = Object.values(note.fields).join("\n").toLowerCase();
                    if (!hay.includes(valueNeedle)) return false;
                }
            }
            return matchRules(note, prefs.rules, prefs.logic);
        });
        const dir = prefs.dir === "asc" ? 1 : -1;
        list = [...list].sort((a, b) => {
            let cmp = 0;
            if (prefs.sort === "title") cmp = a.title.localeCompare(b.title, "zh-CN");
            else if (prefs.sort === "path") cmp = a.path.localeCompare(b.path, "zh-CN");
            else if (prefs.sort === "created") cmp = createdMs(a) - createdMs(b);
            else if (prefs.sort === "random") cmp = hashString(a.path, randomSeed) - hashString(b.path, randomSeed);
            else cmp = a.updatedMs - b.updatedMs;
            if (cmp === 0) cmp = a.path.localeCompare(b.path, "zh-CN");
            return prefs.sort === "random" ? cmp : cmp * dir;
        });
        const total = list.length;
        const pages = Math.max(1, Math.ceil(total / prefs.pageSize));
        if (page >= pages) page = pages - 1;
        if (page < 0) page = 0;
        const start = page * prefs.pageSize;
        const shown = list.slice(start, start + prefs.pageSize);
        contentEl.className = `syfe-pbrowser__content syfe-pbrowser__content--${prefs.view}`;
        if (!total) {
            contentEl.innerHTML = `<div class="syfe-pbrowser__empty">没有匹配的笔记。可以调整搜索/筛选规则，或为 Markdown 添加 YAML frontmatter，例如 <code>status: reading</code>。</div>`;
        } else if (prefs.view === "list") {
            contentEl.innerHTML = renderList(shown);
        } else if (prefs.view === "table") {
            contentEl.innerHTML = renderTable(shown);
        } else if (prefs.view === "feed") {
            contentEl.innerHTML = renderFeed(shown);
        } else {
            contentEl.innerHTML = renderGrid(shown);
        }
        pagerEl.innerHTML = total > prefs.pageSize
            ? `<button class="b3-button b3-button--outline" id="syfe-pbrowser-prev" ${page <= 0 ? "disabled" : ""}>上一页</button>
               <span>第 ${page + 1} / ${pages} 页 · 共 ${total} 条（每页 ${prefs.pageSize}）</span>
               <button class="b3-button b3-button--outline" id="syfe-pbrowser-next" ${page >= pages - 1 ? "disabled" : ""}>下一页</button>`
            : (total ? `<span>共 ${total} 条</span>` : "");
        const bits = [`匹配 ${total} 篇`, `扫描 ${scanned} 个 Markdown`];
        if (properties.length) bits.push(`属性 ${properties.length} 个`);
        if (skipped) bits.push(`跳过 ${skipped} 篇`);
        if (truncated) bits.push(`已达 ${scanned} 文件上限`);
        statsEl.textContent = bits.join(" · ");
        bindPager();
    };

    const bindPager = () => {
        pagerEl.querySelector("#syfe-pbrowser-prev")?.addEventListener("click", () => {
            page = Math.max(0, page - 1);
            renderResults();
        });
        pagerEl.querySelector("#syfe-pbrowser-next")?.addEventListener("click", () => {
            page += 1;
            renderResults();
        });
    };

    const reload = async () => {
        if (loading) return;
        loading = true;
        reloadBtn.disabled = true;
        statsEl.textContent = "正在扫描 Markdown 属性…";
        contentEl.innerHTML = `<div class="syfe-pbrowser__empty">读取 Markdown 与 frontmatter 中…</div>`;
        pagerEl.innerHTML = "";
        try {
            const result = await scanPropertyNotesCached((done, total) => {
                if (total > 0) statsEl.textContent = `正在读取 ${done}/${total}…`;
            });
            allNotes = result.notes;
            properties = result.properties;
            scanned = result.scanned;
            skipped = result.skipped;
            truncated = result.truncated;
            const keep = propertyKey;
            propertyKey = properties.some(p => p.key === keep) ? keep : "";
            propEl.innerHTML = `<option value="">全部属性</option>` + properties.map(p =>
                `<option value="${esc(p.key)}">${esc(p.key)} (${p.count})</option>`
            ).join("");
            propEl.value = propertyKey;
            page = 0;
            renderGroupSelect();
            renderResults();
        } catch (e) {
            statsEl.textContent = `扫描失败：${(e as Error)?.message || String(e)}`;
            contentEl.innerHTML = `<div class="syfe-pbrowser__empty">无法读取属性。请确认工作空间里有 Markdown 文件。</div>`;
        } finally {
            loading = false;
            reloadBtn.disabled = false;
        }
    };

    // 顶部动作
    searchEl.addEventListener("input", () => { page = 0; renderResults(); });
    valueEl.addEventListener("input", () => { page = 0; renderResults(); });
    viewsEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-view]") as HTMLElement | null;
        if (!btn) return;
        const next = btn.dataset.view as ViewMode;
        if (!next || !VIEW_LABELS[next]) return;
        prefs.view = next;
        persist();
        viewsEl.querySelectorAll<HTMLElement>("[data-view]").forEach(el => el.classList.toggle("is-active", el.dataset.view === next));
        page = 0;
        renderResults();
    });
    sortEl.addEventListener("change", () => {
        prefs.sort = sortEl.value as PbsPrefs["sort"];
        if (prefs.sort === "random") randomSeed = Date.now();
        persist();
        page = 0;
        renderResults();
    });
    dirEl.addEventListener("click", () => {
        prefs.dir = prefs.dir === "asc" ? "desc" : "asc";
        dirEl.textContent = prefs.dir === "asc" ? "↑" : "↓";
        persist();
        page = 0;
        renderResults();
    });
    pageSizeEl.addEventListener("change", () => {
        const n = Number(pageSizeEl.value) || 24;
        prefs.pageSize = PAGE_SIZES.includes(n) ? n : 24;
        persist();
        page = 0;
        renderResults();
    });
    onlyPropsEl.addEventListener("change", () => {
        prefs.onlyProps = onlyPropsEl.checked;
        persist();
        page = 0;
        renderResults();
    });
    propEl.addEventListener("change", () => {
        propertyKey = propEl.value;
        valueEl.placeholder = propertyKey ? `${propertyKey} 包含…` : "任意属性值包含…";
        page = 0;
        renderResults();
    });
    reloadBtn.addEventListener("click", () => void reload());

    // 高级筛选规则
    addRuleBtn.addEventListener("click", () => {
        prefs.rules.push({id: uid(), enabled: true, type: "property", op: "contains", key: "", value: ""});
        persist();
        renderRules();
        renderResults();
    });
    rulesEl.addEventListener("input", (e) => {
        const target = e.target as HTMLInputElement;
        if (target.id === "syfe-pbrowser-logic") return;
        const row = target.closest("[data-rule-id]") as HTMLElement | null;
        const rule = prefs.rules.find(r => r.id === row?.dataset.ruleId);
        if (!rule) return;
        const field = target.dataset.ruleField;
        if (field === "value") rule.value = target.value;
        else if (field === "key") rule.key = target.value;
        persist();
        page = 0;
        renderResults();
    });
    rulesEl.addEventListener("change", (e) => {
        const target = e.target as HTMLInputElement | HTMLSelectElement;
        if (target.id === "syfe-pbrowser-logic") {
            prefs.logic = (target as HTMLSelectElement).value === "or" ? "or" : "and";
            persist();
            page = 0;
            renderResults();
            return;
        }
        const row = target.closest("[data-rule-id]") as HTMLElement | null;
        const rule = prefs.rules.find(r => r.id === row?.dataset.ruleId);
        if (!rule) return;
        const field = target.dataset.ruleField;
        if (field === "enabled") rule.enabled = (target as HTMLInputElement).checked;
        else if (field === "type") {
            rule.type = (target as HTMLSelectElement).value as RuleType;
            if (rule.type !== "property") rule.key = "";
            persist();
            renderRules();
        } else if (field === "op") {
            rule.op = (target as HTMLSelectElement).value as RuleOp;
            persist();
            renderRules();
        } else if (field === "key") {
            rule.key = (target as HTMLInputElement).value;
        } else if (field === "value") {
            rule.value = (target as HTMLInputElement).value;
        }
        persist();
        page = 0;
        renderResults();
    });
    rulesEl.addEventListener("click", (e) => {
        const del = (e.target as HTMLElement).closest("[data-rule-del]") as HTMLElement | null;
        if (!del) return;
        const row = del.closest("[data-rule-id]") as HTMLElement | null;
        prefs.rules = prefs.rules.filter(r => r.id !== row?.dataset.ruleId);
        persist();
        renderRules();
        page = 0;
        renderResults();
    });

    // 筛选组
    groupEl.addEventListener("change", () => {
        const idx = Number(groupEl.value);
        const g = Number.isFinite(idx) && groupEl.value !== "" ? groups[idx] : null;
        if (!g) return;
        prefs.logic = g.logic === "or" ? "or" : "and";
        prefs.rules = g.rules.map(r => ({...r, id: uid()}));
        persist();
        renderRules();
        page = 0;
        renderResults();
    });
    saveGroupBtn.addEventListener("click", async () => {
        const name = await promptDialog("保存筛选组名称", "");
        const clean = name?.trim();
        if (!clean) return;
        const group: FilterGroup = {
            name: clean,
            logic: prefs.logic,
            rules: prefs.rules.map(r => ({...r, id: uid()})),
        };
        const idx = groups.findIndex(g => g.name === clean);
        if (idx >= 0) groups[idx] = group;
        else groups.push(group);
        safeSave(GROUPS_KEY, groups);
        renderGroupSelect();
        groupEl.value = String(groups.findIndex(g => g.name === clean));
        statsEl.textContent = `已保存筛选组：${clean}`;
    });
    delGroupBtn.addEventListener("click", () => {
        if (groupEl.value === "") return;
        const idx = Number(groupEl.value);
        const g = groups[idx];
        if (!g || !window.confirm(`删除筛选组「${g.name}」？`)) return;
        groups.splice(idx, 1);
        safeSave(GROUPS_KEY, groups);
        renderGroupSelect();
        groupEl.value = "";
    });

    // 内容点击打开 / 图片加载失败回退字母 / 左右方向键移动焦点
    const openFromEvent = (e: MouseEvent) => {
        const el = (e.target as HTMLElement).closest("[data-path]") as HTMLElement | null;
        const path = el?.dataset.path;
        if (path && plugin?.openFile) {
            plugin.openFile(path);
            dialog.destroy();
        }
    };
    contentEl.addEventListener("click", openFromEvent);
    dialog.element.addEventListener("error", (e) => {
        const img = e.target as HTMLImageElement | null;
        if (!img || !img.classList?.contains("syfe-pbrowser__coverimg")) return;
        const parent = img.parentElement;
        const letterText = img.dataset.letter || "?";
        img.remove();
        if (parent) {
            parent.classList.add("is-empty");
            if (!parent.querySelector(".syfe-pbrowser__letter")) {
                const span = document.createElement("span");
                span.className = "syfe-pbrowser__letter";
                span.textContent = letterText;
                parent.appendChild(span);
            }
        }
    }, true);
    contentEl.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
        const active = document.activeElement as HTMLElement | null;
        if (!active || !contentEl.contains(active)) return;
        const focusables = Array.from(contentEl.querySelectorAll<HTMLElement>("[data-path]"));
        const i = focusables.indexOf(active);
        if (i < 0) return;
        const next = focusables[i + (e.key === "ArrowRight" ? 1 : -1)];
        if (next) {
            e.preventDefault();
            next.focus();
        }
    });

    renderRules();
    renderGroupSelect();
    void reload();
}