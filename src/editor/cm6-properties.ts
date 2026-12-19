// CM6 Markdown 页面属性面板(YAML frontmatter)。
//
// 设计参考了 Obsidian 三款属性插件的能力边界,全部在本插件内用原生 DOM 实现:
//  - Metadata Menu:字段类型(文本/数字/勾选/日期/单选/多选/标签/链接/评分/进度)、
//    按类型就地编辑、字段选项配置、常用字段名补全;
//  - Pretty Properties:属性颜色、标签/列表芯片化、隐藏指定属性、紧凑布局;
//  - Property Panels:可配置面板(标题、布局、显示/隐藏、选项列表),同一套 DOM 同时
//    服务 CM6 live 的 PropertiesWidget 与阅读态(Vditor preview 的 frontmatter 替换)。
//
// 注意:这三个项目是 Obsidian 生态插件,无法直接安装进思源;这里复刻的是它们的
// 交互/展示语义,且不引入任何第三方依赖。所有值输出一律走 textContent,防注入。
import {normalizeFrontmatterLinkTarget, parseFrontmatterLinks} from "../utils/frontmatter-links";

export type PropertyFieldType =
    | "auto"
    | "text"
    | "textarea"
    | "number"
    | "checkbox"
    | "date"
    | "datetime"
    | "select"
    | "multiselect"
    | "tags"
    | "link"
    | "rating"
    | "progress";

export type PropertyPanelLayout = "list" | "compact" | "grid";

export interface PropertyPanelMeta {
    title: string;
    layout: PropertyPanelLayout;
    /** 按属性名记录字段类型;不存在 = auto */
    types: Record<string, PropertyFieldType>;
    /** 单选/多选的候选值 */
    options: Record<string, string[]>;
    /** 自定义属性颜色(空/缺省 = 自动配色) */
    colors: Record<string, string>;
    /** 不在面板展示的属性名(不删数据) */
    hidden: string[];
}

export interface PropertiesElementOptions {
    /** 提交新的 frontmatter 内层行(不含首尾 ---) */
    onCommit?(lines: string[]): void;
    /** 切回源码态看/改原始 YAML */
    onRevealSource?(): void;
    /** 点击 wikilink/相对链接时交给宿主打开 */
    onOpenLink?(url: string): void;
}

const META_STORAGE_KEY = "syfe.propertyPanel.meta.v1";
const PROP_KEY_RE = /^[^\s:#][^:]*$/;
const COLOR_NAMES = ["blue", "purple", "green", "orange", "red", "cyan", "pink"] as const;
const COLOR_LABELS: Record<string, string> = {
    "": "自动",
    blue: "蓝",
    purple: "紫",
    green: "绿",
    orange: "橙",
    red: "红",
    cyan: "青",
    pink: "粉",
};
const TYPE_LABELS: Record<PropertyFieldType, string> = {
    auto: "自动",
    text: "文本",
    textarea: "多行",
    number: "数字",
    checkbox: "勾选",
    date: "日期",
    datetime: "日期时间",
    select: "单选",
    multiselect: "多选",
    tags: "标签",
    link: "链接",
    rating: "评分",
    progress: "进度",
};
const TYPE_ORDER: PropertyFieldType[] = [
    "auto", "text", "textarea", "number", "checkbox", "date", "datetime",
    "select", "multiselect", "tags", "link", "rating", "progress",
];
const COMMON_PROPERTY_KEYS = [
    "tags", "aliases", "author", "date", "created", "updated", "status", "priority",
    "rating", "progress", "due", "source", "url", "cover", "banner", "description",
    "title", "cssclasses",
];
const DEFAULT_OPTIONS_BY_KEY: Record<string, string[]> = {
    status: ["未开始", "进行中", "已完成", "已归档"],
    "状态": ["未开始", "进行中", "已完成", "已归档"],
    priority: ["高", "中", "低"],
    "优先级": ["高", "中", "低"],
    type: ["笔记", "文档", "项目"],
    "类型": ["笔记", "文档", "项目"],
};

type PropertiesItem =
    | {kind: "prop"; key: string; value: string; cont: string[]}
    | {kind: "raw"; text: string};

type ListParse = {values: string[]; style: "inline" | "block" | "scalar"};

// ---------- localStorage 配置(按工作空间隔离:思源各 WS 端口不同 origin 不同) ----------

function defaultPanelMeta(): PropertyPanelMeta {
    return {title: "属性", layout: "list", types: {}, options: {}, colors: {}, hidden: []};
}

function normalizePanelMeta(raw: any): PropertyPanelMeta {
    const base = defaultPanelMeta();
    if (!raw || typeof raw !== "object") return base;
    if (typeof raw.title === "string" && raw.title.trim()) base.title = raw.title.trim();
    if (raw.layout === "compact" || raw.layout === "grid" || raw.layout === "list") base.layout = raw.layout;
    if (raw.types && typeof raw.types === "object") {
        for (const [k, v] of Object.entries(raw.types)) {
            if (typeof v === "string" && (TYPE_ORDER as string[]).includes(v) && v !== "auto") {
                base.types[k] = v as PropertyFieldType;
            }
        }
    }
    if (raw.options && typeof raw.options === "object") {
        for (const [k, v] of Object.entries(raw.options)) {
            if (Array.isArray(v)) base.options[k] = v.map(String).filter(Boolean);
        }
    }
    if (raw.colors && typeof raw.colors === "object") {
        for (const [k, v] of Object.entries(raw.colors)) {
            if (typeof v === "string" && (v === "" || (COLOR_NAMES as readonly string[]).includes(v))) {
                base.colors[k] = v;
            }
        }
    }
    if (Array.isArray(raw.hidden)) {
        const list: string[] = raw.hidden.map((v: unknown) => String(v)).filter(Boolean);
        base.hidden = Array.from(new Set<string>(list));
    }
    return base;
}

function readPanelMeta(): PropertyPanelMeta {
    try {
        const raw = window.localStorage.getItem(META_STORAGE_KEY);
        if (raw) return normalizePanelMeta(JSON.parse(raw));
    } catch {
        // localStorage 不可用/内容损坏时回落默认
    }
    return defaultPanelMeta();
}

function writePanelMeta(meta: PropertyPanelMeta): void {
    try {
        window.localStorage.setItem(META_STORAGE_KEY, JSON.stringify(meta));
    } catch {
        // ignore quota/private mode
    }
}

export function clearPropertyPanelMeta(): void {
    try {
        window.localStorage.removeItem(META_STORAGE_KEY);
    } catch {
        // ignore
    }
}

function renameMetaKey(meta: PropertyPanelMeta, oldKey: string, newKey: string): void {
    if (!oldKey || oldKey === newKey) return;
    if (meta.types[oldKey]) { meta.types[newKey] = meta.types[oldKey]; delete meta.types[oldKey]; }
    if (meta.options[oldKey]) { meta.options[newKey] = meta.options[oldKey]; delete meta.options[oldKey]; }
    if (meta.colors[oldKey]) { meta.colors[newKey] = meta.colors[oldKey]; delete meta.colors[oldKey]; }
    const hi = meta.hidden.indexOf(oldKey);
    if (hi >= 0) meta.hidden[hi] = newKey;
}

// ---------- YAML 行解析/序列化 ----------

function parsePropertiesItems(lines: string[]): PropertiesItem[] {
    const items: PropertiesItem[] = [];
    for (const line of lines) {
        const kv = /^([^\s:#][^:]*):[ \t]?(.*)$/.exec(line);
        if (kv) {
            items.push({kind: "prop", key: kv[1].trim(), value: kv[2], cont: []});
            continue;
        }
        // 缩进行属于上一个属性的多行值(数组/嵌套/块标量)
        const last = items[items.length - 1];
        if (/^\s+\S/.test(line) && last && last.kind === "prop") {
            last.cont.push(line);
            continue;
        }
        items.push({kind: "raw", text: line});
    }
    return items;
}

function serializePropertiesItems(items: PropertiesItem[]): string[] {
    const out: string[] = [];
    for (const item of items) {
        if (item.kind === "raw") {
            out.push(item.text);
            continue;
        }
        out.push(item.value === "" ? `${item.key}:` : `${item.key}: ${item.value}`);
        out.push(...item.cont);
    }
    return out;
}

function isBlockScalar(item: {value: string; cont: string[]}): boolean {
    return /^[|>][+-]?\d*$/.test(item.value.trim()) && item.cont.length > 0;
}

function isBlockList(item: {value: string; cont: string[]}): boolean {
    if (!item.cont.length) return false;
    if (item.value.trim() !== "") return false;
    return item.cont.every((line) => !line.trim() || /^\s*-\s*(?:.*)$/.test(line));
}

function isComplexItem(item: {value: string; cont: string[]}): boolean {
    if (!item.cont.length) return false;
    if (isBlockScalar(item) || isBlockList(item)) return false;
    return true;
}

function blockScalarText(item: {value: string; cont: string[]}): string | null {
    if (!isBlockScalar(item)) return null;
    const marker = item.value.trim();
    const nonEmpty = item.cont.filter((l) => l.trim().length > 0);
    const indent = nonEmpty.length
        ? Math.min(...nonEmpty.map((l) => (l.match(/^\s*/) || [""])[0].length))
        : 0;
    const lines = item.cont.map((l) => l.slice(Math.min(indent, l.length)));
    if (marker.startsWith(">")) return lines.join(" ").trim();
    return lines.join("\n");
}

function decodeScalar(raw: string): string {
    let v = String(raw ?? "").trim();
    if (v.length >= 2 && v.startsWith("\"") && v.endsWith("\"")) {
        try {
            const parsed = JSON.parse(v);
            if (typeof parsed === "string") return parsed;
        } catch {
            // fall through
        }
        return v.slice(1, -1).replace(/\\"/g, "\"").replace(/\\\\/g, "\\");
    }
    if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
        return v.slice(1, -1).replace(/''/g, "'");
    }
    return v;
}

function itemText(item: {value: string; cont: string[]}): string {
    const block = blockScalarText(item);
    return block !== null ? block : decodeScalar(item.value);
}

function quoteIfNeeded(value: string): string {
    const v = String(value ?? "");
    if (v === "") return "\"\"";
    if (/^\s|\s$/.test(v)) return JSON.stringify(v);
    if (/^[\-?:,\[\]{}#&*!|>'"%@`]/.test(v)) return JSON.stringify(v);
    if (/:\s|\s#/.test(v)) return JSON.stringify(v);
    if (/^(?:true|false|null|~|yes|no|on|off)$/i.test(v)) return JSON.stringify(v);
    return v;
}

function encodeScalarForEdit(item: {value: string; cont: string[]}, text: string): string {
    const old = item.value.trim();
    if (old.startsWith("\"") && old.endsWith("\"")) return JSON.stringify(text);
    if (old.startsWith("'") && old.endsWith("'")) return `'${text.replace(/'/g, "''")}'`;
    return quoteIfNeeded(text);
}

function splitFlowList(body: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quote = "";
    let escaped = false;
    for (const ch of body) {
        if (quote) {
            if (quote === "\"" && escaped) {
                cur += ch;
                escaped = false;
                continue;
            }
            if (quote === "\"" && ch === "\\") {
                cur += ch;
                escaped = true;
                continue;
            }
            if (ch === quote) quote = "";
            cur += ch;
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === ",") {
            const s = decodeScalar(cur);
            if (s !== "") out.push(s);
            cur = "";
            continue;
        }
        cur += ch;
    }
    const last = decodeScalar(cur);
    if (last !== "") out.push(last);
    return out;
}

function parseList(item: {value: string; cont: string[]}): ListParse | null {
    if (isComplexItem(item)) return null;
    const trimmed = item.value.trim();
    // 单个双链 [[目标|别名]] 在 YAML 里也是文本标量,不能当成 flow list `[a, b]`,
    // 否则会被推断成 multiselect 芯片,既不显示别名也无法点击跳转。
    if (/^\[\[[^\[\]]+\]\]$/.test(trimmed)) {
        return {values: [decodeScalar(trimmed)], style: "scalar"};
    }
    if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
        return {values: splitFlowList(trimmed.slice(1, -1)), style: "inline"};
    }
    if (isBlockList(item)) {
        const values: string[] = [];
        for (const line of item.cont) {
            const m = /^\s*-\s*(.*)$/.exec(line);
            if (m) {
                const v = decodeScalar(m[1]);
                if (v !== "") values.push(v);
            }
        }
        return {values, style: "block"};
    }
    if (!item.cont.length) {
        if (trimmed === "") return {values: [], style: "inline"};
        return {values: [decodeScalar(trimmed)], style: "scalar"};
    }
    return null;
}

function setList(item: {value: string; cont: string[]}, values: string[], style: "inline" | "block"): void {
    const seen = new Set<string>();
    const clean: string[] = [];
    for (const v of values) {
        const s = String(v ?? "").trim();
        if (!s || seen.has(s)) continue;
        seen.add(s);
        clean.push(s);
    }
    if (style === "block" && clean.length > 0) {
        item.value = "";
        item.cont = clean.map((v) => `  - ${quoteIfNeeded(v)}`);
        return;
    }
    item.value = clean.length ? `[${clean.map(quoteIfNeeded).join(", ")}]` : "[]";
    item.cont = [];
}

function parseBool(raw: string): boolean {
    const v = decodeScalar(raw).trim().toLowerCase();
    return v === "true" || v === "yes" || v === "on" || v === "1" || v === "是" || v === "✓";
}

function formatDateInput(raw: string): string {
    const m = /^(\d{4}-\d{2}-\d{2})/.exec(decodeScalar(raw).trim());
    return m ? m[1] : "";
}

function formatDateTimeInput(raw: string): string {
    const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(decodeScalar(raw).trim());
    return m ? `${m[1]}T${m[2]}` : "";
}

// ---------- 类型推断/配置 ----------

function inferFieldType(key: string, item: {value: string; cont: string[]}): PropertyFieldType {
    const lower = key.toLowerCase();
    const list = parseList(item);
    if (lower === "tags" || lower === "tag" || lower === "标签") return "tags";
    if (list && (list.style === "block" || (list.style === "inline" && item.value.trim().startsWith("[")))) return "multiselect";
    if (isBlockScalar(item)) return "textarea";
    const text = itemText(item).trim();
    if (/^(?:true|false)$/i.test(text)) return "checkbox";
    if (/^\d{4}-\d{2}-\d{2}$/.test(text)) return "date";
    if (/^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?/.test(text)) return "datetime";
    if (/^(?:rating|score|评分|星级)$/i.test(key)) return "rating";
    if (/^(?:progress|进度)$/i.test(key)) return "progress";
    if (DEFAULT_OPTIONS_BY_KEY[key] || DEFAULT_OPTIONS_BY_KEY[lower]) return "select";
    if (/^https?:\/\//i.test(text) || /^mailto:/i.test(text) || /^\[\[[^\]]+\]\]$/.test(text)
        || /^\[[^\]]*\]\([^)\n]+\)$/.test(text)) return "link";
    if (/^-?\d+(?:\.\d+)?$/.test(text) && !/^0\d+/.test(text)) return "number";
    return "text";
}

function resolveFieldType(key: string, item: {value: string; cont: string[]}, meta: PropertyPanelMeta): PropertyFieldType {
    const custom = meta.types[key];
    if (custom && custom !== "auto") return custom;
    return inferFieldType(key, item);
}

function getFieldOptions(key: string, meta: PropertyPanelMeta): string[] {
    const custom = meta.options[key];
    if (custom && custom.length) return custom;
    return DEFAULT_OPTIONS_BY_KEY[key] || [];
}

function autoColorName(key: string): string {
    let hash = 0;
    for (const ch of key) hash = (hash * 31 + ch.codePointAt(0)!) >>> 0;
    return COLOR_NAMES[hash % COLOR_NAMES.length];
}

function colorName(key: string, meta: PropertyPanelMeta): string {
    const c = meta.colors[key];
    return c && c !== "" ? c : autoColorName(key);
}

// ---------- createPropertiesElement ----------

export function createPropertiesElement(lines: string[], options: PropertiesElementOptions = {}): HTMLElement {
    const editable = typeof options.onCommit === "function";
    let items = parsePropertiesItems(lines);
    let meta = readPanelMeta();
    let configOpen = false;
    let closeConfigListener: ((e: MouseEvent) => void) | null = null;

    const wrap = document.createElement("div");
    wrap.className = "syfe-cm-properties";
    if (editable) wrap.classList.add("syfe-cm-properties--editable");
    wrap.dataset.layout = meta.layout;

    const applyLayout = () => {
        wrap.dataset.layout = meta.layout;
        wrap.classList.toggle("syfe-cm-properties--compact", meta.layout === "compact");
        wrap.classList.toggle("syfe-cm-properties--grid", meta.layout === "grid");
    };

    const head = document.createElement("div");
    head.className = "syfe-cm-properties__head";
    const headText = document.createElement("span");
    headText.className = "syfe-cm-properties__title";
    headText.textContent = meta.title || "属性";
    const headCount = document.createElement("span");
    headCount.className = "syfe-cm-properties__count";
    head.append(headText, headCount);
    wrap.appendChild(head);

    const actions = document.createElement("span");
    actions.className = "syfe-cm-properties__actions";

    const mkBtn = (text: string, title: string): HTMLButtonElement => {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "syfe-cm-properties__btn";
        btn.textContent = text;
        btn.title = title;
        // 阻止 mousedown 抢焦点:否则输入框先失焦提交,点按钮那一下会落空
        btn.addEventListener("mousedown", (e) => e.preventDefault());
        return btn;
    };

    let configEl: HTMLElement | null = null;

    const closeConfig = () => {
        if (!configOpen) return;
        configOpen = false;
        if (configEl) configEl.hidden = true;
        if (closeConfigListener) {
            document.removeEventListener("mousedown", closeConfigListener, true);
            closeConfigListener = null;
        }
    };

    const saveMetaAndRender = (rerenderConfig = true) => {
        writePanelMeta(meta);
        applyLayout();
        headText.textContent = meta.title || "属性";
        renderList();
        renderHeadState();
        if (rerenderConfig && configOpen) renderConfig();
    };

    const openConfig = () => {
        if (!editable || !configEl) return;
        configOpen = true;
        configEl.hidden = false;
        renderConfig();
        if (!closeConfigListener) {
            closeConfigListener = (e: MouseEvent) => {
                if (!wrap.isConnected) {
                    closeConfig();
                    return;
                }
                if (!configEl || configEl.contains(e.target as Node) || actions.contains(e.target as Node)) return;
                closeConfig();
            };
            document.addEventListener("mousedown", closeConfigListener, true);
        }
    };

    if (editable) {
        const gearBtn = mkBtn("⚙", "属性面板设置（类型 / 显示 / 颜色 / 选项 / 布局）");
        gearBtn.classList.add("syfe-cm-properties__gear");
        gearBtn.addEventListener("click", () => {
            if (configOpen) closeConfig();
            else openConfig();
        });
        actions.appendChild(gearBtn);
    }
    if (editable) {
        const addBtn = mkBtn("＋", "添加属性");
        addBtn.addEventListener("click", () => {
            items.push({kind: "prop", key: "", value: "", cont: []});
            renderList();
            const rows = list.querySelectorAll<HTMLElement>(".syfe-cm-properties__row");
            rows[rows.length - 1]?.click();
        });
        actions.appendChild(addBtn);
    }
    if (options.onRevealSource) {
        const srcBtn = mkBtn("源码", "在源码里编辑 frontmatter");
        srcBtn.addEventListener("click", () => {
            closeConfig();
            options.onRevealSource?.();
        });
        actions.appendChild(srcBtn);
    }
    if (actions.childElementCount) head.appendChild(actions);

    const list = document.createElement("div");
    list.className = "syfe-cm-properties__list";
    wrap.appendChild(list);

    const footer = document.createElement("div");
    footer.className = "syfe-cm-properties__footer";
    wrap.appendChild(footer);

    // 配置弹层(Property Panels 风格的面板级配置)
    if (editable) {
        const cfg = document.createElement("div");
        cfg.className = "syfe-cm-properties__config";
        cfg.hidden = true;
        cfg.setAttribute("role", "dialog");
        cfg.setAttribute("aria-label", "属性面板设置");
        wrap.appendChild(cfg);
        configEl = cfg;
    }

    const propItems = (): Array<Extract<PropertiesItem, {kind: "prop"}>> =>
        items.filter((it): it is Extract<PropertiesItem, {kind: "prop"}> => it.kind === "prop");

    const commit = () => {
        renderList();
        renderHeadState();
        options.onCommit?.(serializePropertiesItems(items));
    };

    const commitMeta = () => {
        saveMetaAndRender();
    };

    const setScalar = (item: Extract<PropertiesItem, {kind: "prop"}>, text: string) => {
        item.cont = [];
        if (text.includes("\n")) {
            item.value = "|";
            item.cont = text.split("\n").map((l) => `  ${l}`);
            return;
        }
        item.value = encodeScalarForEdit({value: item.value, cont: []}, text);
    };

    const finishItem = (index: number, patch: () => void) => {
        const item = items[index];
        if (!item || item.kind !== "prop") return;
        patch();
        renderList();
        renderHeadState();
        writePanelMeta(meta);
        options.onCommit?.(serializePropertiesItems(items));
    };

    const startTextEdit = (index: number, row: HTMLElement, type: PropertyFieldType) => {
        const item = items[index];
        if (!item || item.kind !== "prop") return;
        const oldKey = item.key;
        row.innerHTML = "";
        row.classList.add("is-editing");

        const keyInput = document.createElement("input");
        keyInput.className = "syfe-cm-properties__input syfe-cm-properties__input--key";
        keyInput.value = item.key;
        keyInput.placeholder = "属性名";
        keyInput.spellcheck = false;
        keyInput.setAttribute("list", "syfe-cm-properties-keys");
        keyInput.dataset.syfeList = "keys";

        const valueControl: HTMLInputElement | HTMLTextAreaElement =
            type === "textarea" ? document.createElement("textarea") : document.createElement("input");
        valueControl.className = "syfe-cm-properties__input syfe-cm-properties__input--value";
        if (valueControl instanceof HTMLInputElement) {
            valueControl.type = type === "date" ? "date" : type === "datetime" ? "datetime-local" : type === "number" ? "number" : "text";
            if (type === "datetime") valueControl.value = formatDateTimeInput(itemText(item));
            else if (type === "date") valueControl.value = formatDateInput(itemText(item));
            else valueControl.value = itemText(item);
        } else {
            valueControl.value = itemText(item);
            valueControl.rows = Math.max(2, Math.min(8, valueControl.value.split("\n").length + 1));
        }
        valueControl.spellcheck = false;
        valueControl.placeholder = type === "link" ? "URL 或 [[双链]]" : "值";

        const editActions = document.createElement("span");
        editActions.className = "syfe-cm-properties__edit-actions";
        const saveBtn = mkBtn("✓", "保存");
        const cancelBtn = mkBtn("×", "取消");
        editActions.append(saveBtn, cancelBtn);

        row.append(keyInput, valueControl, editActions);

        let done = false;
        const finish = (save: boolean) => {
            if (done || !row.isConnected) return;
            done = true;
            if (save) {
                const key = keyInput.value.trim().replace(/:+$/, "");
                let value = valueControl.value;
                if (type !== "textarea") value = value.trim();
                if (key && PROP_KEY_RE.test(key)) {
                    if (key !== oldKey) renameMetaKey(meta, oldKey, key);
                    item.key = key;
                    if (type === "textarea") setScalar(item, value);
                    else if (type === "date" || type === "datetime" || type === "number") {
                        item.cont = [];
                        item.value = value === "" ? "" : quoteIfNeeded(value);
                    } else {
                        setScalar(item, value);
                    }
                    commit();
                    return;
                }
                // 非法/空属性名:保持原值,不发变更
            }
            renderList();
            renderHeadState();
        };
        const onKey = (e: KeyboardEvent) => {
            if (e.key === "Escape") {
                e.preventDefault();
                finish(false);
                return;
            }
            if (valueControl.tagName === "TEXTAREA") {
                if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
                    e.preventDefault();
                    finish(true);
                }
            } else if (e.key === "Enter") {
                e.preventDefault();
                finish(true);
            }
        };
        keyInput.addEventListener("keydown", onKey);
        valueControl.addEventListener("keydown", (e) => onKey(e as KeyboardEvent));
        saveBtn.addEventListener("click", () => finish(true));
        cancelBtn.addEventListener("click", () => finish(false));
        const blurTimer = {id: 0};
        const onBlur = () => {
            window.clearTimeout(blurTimer.id);
            blurTimer.id = window.setTimeout(() => {
                if (!row.isConnected) return;
                if (row.contains(document.activeElement)) return;
                finish(true);
            }, 90);
        };
        keyInput.addEventListener("blur", onBlur);
        valueControl.addEventListener("blur", onBlur);

        if (item.key) {
            if (valueControl instanceof HTMLTextAreaElement) {
                valueControl.focus();
                valueControl.setSelectionRange(valueControl.value.length, valueControl.value.length);
            } else {
                valueControl.focus();
                valueControl.select();
            }
        } else {
            keyInput.focus();
        }
    };

    const startChipEdit = (index: number, row: HTMLElement, type: "multiselect" | "tags") => {
        const item = items[index];
        if (!item || item.kind !== "prop") return;
        const parsed = parseList(item);
        if (!parsed) {
            startTextEdit(index, row, "text");
            return;
        }
        let values = [...parsed.values];
        const style = parsed.style === "block" ? "block" : "inline";
        ensureDatalist("syfe-cm-properties-options", [...getFieldOptions(item.key, meta), ...values]);
        row.innerHTML = "";
        row.classList.add("is-editing");

        const editor = document.createElement("div");
        editor.className = "syfe-cm-properties__chip-editor";
        const chipBox = document.createElement("div");
        chipBox.className = "syfe-cm-properties__chip-box";
        const input = document.createElement("input");
        input.className = "syfe-cm-properties__input syfe-cm-properties__input--chip";
        input.placeholder = type === "tags" ? "输入标签，回车添加" : "输入选项，回车添加";
        input.spellcheck = false;
        const listId = "syfe-cm-properties-options";
        input.setAttribute("list", listId);
        const saveBtn = mkBtn("保存", "保存");
        const cancelBtn = mkBtn("取消", "取消");
        const actionsWrap = document.createElement("div");
        actionsWrap.className = "syfe-cm-properties__chip-actions";
        actionsWrap.append(saveBtn, cancelBtn);
        editor.append(chipBox, input, actionsWrap);
        row.appendChild(editor);

        const paintChips = () => {
            chipBox.innerHTML = "";
            values.forEach((v, i) => {
                const chip = document.createElement("span");
                chip.className = "syfe-cm-properties__chip is-removable";
                chip.dataset.value = v;
                const label = document.createElement("span");
                label.textContent = type === "tags" ? `#${v.replace(/^#+/, "")}` : v;
                const x = document.createElement("button");
                x.type = "button";
                x.className = "syfe-cm-properties__chip-x";
                x.textContent = "×";
                x.title = "移除";
                x.addEventListener("mousedown", (e) => e.preventDefault());
                x.addEventListener("click", () => {
                    values.splice(i, 1);
                    paintChips();
                });
                chip.append(label, x);
                chipBox.appendChild(chip);
            });
            if (!values.length) {
                const hint = document.createElement("span");
                hint.className = "syfe-cm-properties__chip-hint";
                hint.textContent = "暂未选择";
                chipBox.appendChild(hint);
            }
        };
        paintChips();

        const addInputValue = () => {
            const raw = input.value.trim();
            if (!raw) return false;
            const v = type === "tags" ? raw.replace(/^#+/, "") : raw;
            if (v && !values.includes(v)) values.push(v);
            input.value = "";
            paintChips();
            return true;
        };
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                if (!addInputValue()) finish(true);
            } else if (e.key === "Escape") {
                e.preventDefault();
                finish(false);
            } else if (e.key === "Backspace" && input.value === "" && values.length) {
                values.pop();
                paintChips();
            }
        });
        let done = false;
        const finish = (save: boolean) => {
            if (done || !row.isConnected) return;
            done = true;
            if (save) {
                // 输入框里还没回车的文本也一起收进去
                addInputValue();
                setList(item, values, style);
                commit();
                return;
            }
            renderList();
            renderHeadState();
        };
        saveBtn.addEventListener("click", () => finish(true));
        cancelBtn.addEventListener("click", () => finish(false));
        const blurTimer = {id: 0};
        const onBlur = () => {
            window.clearTimeout(blurTimer.id);
            blurTimer.id = window.setTimeout(() => {
                if (!row.isConnected) return;
                if (row.contains(document.activeElement)) return;
                finish(true);
            }, 90);
        };
        input.addEventListener("blur", onBlur);
        input.focus();
    };

    const renderInlineFrontmatterLinks = (raw: string): DocumentFragment | null => {
        const tokens = parseFrontmatterLinks(raw);
        if (!tokens.length) return null;
        const frag = document.createDocumentFragment();
        let last = 0;
        for (const token of tokens) {
            if (token.start > last) frag.appendChild(document.createTextNode(raw.slice(last, token.start)));
            const a = document.createElement("a");
            a.className = "syfe-cm-properties__link";
            a.href = "javascript:void(0)";
            a.textContent = token.label;
            a.title = token.target;
            a.dataset.target = token.target;
            a.dataset.syntax = token.syntax || "markdown";
            a.addEventListener("click", (e) => {
                e.preventDefault();
                e.stopPropagation();
                const openTarget = token.kind === "file" ? normalizeFrontmatterLinkTarget(token.target) : token.target;
                if (options.onOpenLink) options.onOpenLink(openTarget);
                else if (token.kind === "external") window.open(token.target, "_blank", "noopener,noreferrer");
            });
            frag.appendChild(a);
            last = token.end;
        }
        if (last < raw.length) frag.appendChild(document.createTextNode(raw.slice(last)));
        return frag;
    };

    const renderValue = (
        item: Extract<PropertiesItem, {kind: "prop"}>,
        type: PropertyFieldType,
        valueEl: HTMLElement,
        index: number,
        row: HTMLElement,
    ) => {
        const text = itemText(item);
        const complex = isComplexItem(item);

        if (complex) {
            valueEl.textContent = item.cont.length ? `${item.value} …` : item.value;
            valueEl.title = "多行/嵌套值请在源码里编辑";
            return;
        }

        if (type === "checkbox") {
            if (editable) {
                const sw = document.createElement("button");
                sw.type = "button";
                sw.className = "syfe-cm-properties__switch";
                sw.setAttribute("role", "switch");
                const checked = parseBool(item.value);
                sw.setAttribute("aria-checked", String(checked));
                sw.title = checked ? "已勾选，点击取消" : "未勾选，点击勾选";
                sw.addEventListener("click", (e) => {
                    e.stopPropagation();
                    finishItem(index, () => {
                        item.value = checked ? "false" : "true";
                        item.cont = [];
                    });
                });
                const knob = document.createElement("span");
                knob.className = "syfe-cm-properties__switch-knob";
                sw.appendChild(knob);
                valueEl.appendChild(sw);
            } else {
                const badge = document.createElement("span");
                badge.className = "syfe-cm-properties__bool";
                badge.dataset.checked = String(parseBool(item.value));
                badge.textContent = parseBool(item.value) ? "✓ 是" : "— 否";
                valueEl.appendChild(badge);
            }
            return;
        }

        if (type === "rating") {
            const score = Math.max(0, Math.min(5, Math.round(Number(text) || 0)));
            const stars = document.createElement("span");
            stars.className = "syfe-cm-properties__stars";
            for (let i = 1; i <= 5; i++) {
                const star = editable ? document.createElement("button") : document.createElement("span");
                star.className = "syfe-cm-properties__star" + (i <= score ? " is-on" : "");
                star.textContent = "★";
                star.title = `${i} 星`;
                if (editable) {
                    (star as HTMLButtonElement).type = "button";
                    star.addEventListener("click", (e) => {
                        e.stopPropagation();
                        const next = score === i ? 0 : i;
                        finishItem(index, () => {
                            item.value = next === 0 ? "" : String(next);
                            item.cont = [];
                        });
                    });
                }
                stars.appendChild(star);
            }
            if (score) {
                const num = document.createElement("span");
                num.className = "syfe-cm-properties__rating-num";
                num.textContent = `${score}/5`;
                stars.appendChild(num);
            }
            valueEl.appendChild(stars);
            return;
        }

        if (type === "progress") {
            const n = Math.max(0, Math.min(100, Math.round(Number(text) || 0)));
            const wrapEl = document.createElement("span");
            wrapEl.className = "syfe-cm-properties__progress";
            const track = document.createElement("span");
            track.className = "syfe-cm-properties__progress-track";
            const fill = document.createElement("span");
            fill.className = "syfe-cm-properties__progress-fill";
            fill.style.width = `${n}%`;
            track.appendChild(fill);
            const label = document.createElement("span");
            label.className = "syfe-cm-properties__progress-label";
            label.textContent = `${n}%`;
            wrapEl.append(track, label);
            if (editable) {
                const range = document.createElement("input");
                range.type = "range";
                range.min = "0";
                range.max = "100";
                range.step = "1";
                range.value = String(n);
                range.className = "syfe-cm-properties__range";
                range.title = "拖动调整进度";
                range.addEventListener("click", (e) => e.stopPropagation());
                range.addEventListener("input", () => {
                    const v = Math.max(0, Math.min(100, Math.round(Number(range.value) || 0)));
                    fill.style.width = `${v}%`;
                    label.textContent = `${v}%`;
                });
                range.addEventListener("change", () => {
                    const v = Math.max(0, Math.min(100, Math.round(Number(range.value) || 0)));
                    finishItem(index, () => {
                        item.value = String(v);
                        item.cont = [];
                    });
                });
                wrapEl.appendChild(range);
            }
            valueEl.appendChild(wrapEl);
            return;
        }

        if (type === "date" || type === "datetime") {
            const inputValue = type === "date" ? formatDateInput(text) : formatDateTimeInput(text);
            if (editable) {
                const input = document.createElement("input");
                input.type = type === "date" ? "date" : "datetime-local";
                input.className = "syfe-cm-properties__control";
                input.value = inputValue;
                input.addEventListener("click", (e) => e.stopPropagation());
                input.addEventListener("change", () => {
                    finishItem(index, () => {
                        item.value = input.value === "" ? "" : quoteIfNeeded(input.value);
                        item.cont = [];
                    });
                });
                valueEl.appendChild(input);
            } else {
                const pill = document.createElement("span");
                pill.className = "syfe-cm-properties__pill syfe-cm-properties__pill--date";
                pill.textContent = text || "—";
                valueEl.appendChild(pill);
            }
            return;
        }

        if (type === "select") {
            const opts = getFieldOptions(item.key, meta);
            const current = text;
            if (editable) {
                const select = document.createElement("select");
                select.className = "syfe-cm-properties__control syfe-cm-properties__select-control";
                const blank = document.createElement("option");
                blank.value = "";
                blank.textContent = "—";
                select.appendChild(blank);
                const all = [...opts];
                if (current && !all.includes(current)) all.unshift(current);
                for (const opt of all) {
                    const o = document.createElement("option");
                    o.value = opt;
                    o.textContent = opt;
                    select.appendChild(o);
                }
                select.value = current;
                select.addEventListener("click", (e) => e.stopPropagation());
                select.addEventListener("mousedown", (e) => e.stopPropagation());
                select.addEventListener("change", () => {
                    finishItem(index, () => {
                        item.value = select.value === "" ? "" : quoteIfNeeded(select.value);
                        item.cont = [];
                    });
                });
                valueEl.appendChild(select);
            } else {
                const badge = document.createElement("span");
                badge.className = "syfe-cm-properties__badge";
                badge.textContent = current || "—";
                valueEl.appendChild(badge);
            }
            return;
        }

        if (type === "tags" || type === "multiselect") {
            const parsed = parseList(item);
            const values = parsed ? parsed.values : text ? [text] : [];
            if (!values.length) {
                const empty = document.createElement("span");
                empty.className = "syfe-cm-properties__value is-empty";
                empty.textContent = "—";
                valueEl.appendChild(empty);
            } else {
                const chips = document.createElement("span");
                chips.className = "syfe-cm-properties__chips";
                values.forEach((v, vi) => {
                    const chip = document.createElement("span");
                    chip.className = "syfe-cm-properties__chip";
                    chip.dataset.value = v;
                    const label = document.createElement("span");
                    const chipTokens = type === "tags" ? [] : parseFrontmatterLinks(v);
                    const wholeLink = chipTokens.length === 1 && chipTokens[0].start === 0 && chipTokens[0].end === v.length
                        ? chipTokens[0] : null;
                    if (wholeLink) {
                        const a = document.createElement("a");
                        a.className = "syfe-cm-properties__link";
                        a.href = "javascript:void(0)";
                        a.textContent = wholeLink.label;
                        a.title = wholeLink.target;
                        a.dataset.target = wholeLink.target;
                        a.dataset.syntax = wholeLink.syntax || "markdown";
                        a.addEventListener("click", (e) => {
                            e.preventDefault();
                            e.stopPropagation();
                            const openTarget = wholeLink.kind === "file"
                                ? normalizeFrontmatterLinkTarget(wholeLink.target) : wholeLink.target;
                            if (options.onOpenLink) options.onOpenLink(openTarget);
                            else if (wholeLink.kind === "external") window.open(wholeLink.target, "_blank", "noopener,noreferrer");
                        });
                        label.appendChild(a);
                    } else {
                        label.textContent = type === "tags" ? `#${v.replace(/^#+/, "")}` : v;
                    }
                    chip.appendChild(label);
                    if (editable) {
                        const x = document.createElement("button");
                        x.type = "button";
                        x.className = "syfe-cm-properties__chip-x";
                        x.textContent = "×";
                        x.title = "移除";
                        x.addEventListener("mousedown", (e) => e.preventDefault());
                        x.addEventListener("click", (e) => {
                            e.stopPropagation();
                            const next = [...values];
                            next.splice(vi, 1);
                            finishItem(index, () => setList(item, next, parsed?.style === "block" ? "block" : "inline"));
                        });
                        chip.appendChild(x);
                    }
                    chips.appendChild(chip);
                });
                valueEl.appendChild(chips);
            }
            if (editable) {
                const add = document.createElement("button");
                add.type = "button";
                add.className = "syfe-cm-properties__chip-add";
                add.textContent = "＋";
                add.title = type === "tags" ? "编辑标签" : "编辑多选项";
                add.addEventListener("click", (e) => {
                    e.stopPropagation();
                    startChipEdit(index, row, type);
                });
                valueEl.appendChild(add);
            }
            return;
        }

        if (type === "link") {
            if (text) {
                const inlineLinks = renderInlineFrontmatterLinks(text);
                if (inlineLinks) {
                    const wrap = document.createElement("span");
                    wrap.className = "syfe-cm-properties__links";
                    wrap.appendChild(inlineLinks);
                    valueEl.appendChild(wrap);
                } else if (/^https?:\/\//i.test(text) || /^mailto:/i.test(text)) {
                    const link = document.createElement("a");
                    link.className = "syfe-cm-properties__link";
                    link.href = text;
                    link.target = "_blank";
                    link.rel = "noreferrer noopener";
                    link.textContent = text;
                    if (!editable) link.style.pointerEvents = "auto";
                    valueEl.appendChild(link);
                } else {
                    valueEl.textContent = text;
                }
            } else {
                valueEl.textContent = "";
            }
            return;
        }

        if (type === "textarea") {
            const pre = document.createElement("div");
            pre.className = "syfe-cm-properties__multiline";
            pre.textContent = text;
            valueEl.appendChild(pre);
            return;
        }

        // text / number
        if (type === "text") {
            const inlineLinks = renderInlineFrontmatterLinks(text);
            if (inlineLinks) {
                const wrap = document.createElement("span");
                wrap.className = "syfe-cm-properties__links";
                wrap.appendChild(inlineLinks);
                valueEl.appendChild(wrap);
                return;
            }
        }
        valueEl.textContent = text;
        if (type === "number") valueEl.classList.add("is-number");
    };

    const renderRow = (item: Extract<PropertiesItem, {kind: "prop"}>, index: number): HTMLElement => {
        const row = document.createElement("div");
        row.className = "syfe-cm-properties__row";
        row.dataset.key = item.key;
        const complex = isComplexItem(item);
        const type = complex ? inferFieldType(item.key, item) : resolveFieldType(item.key, item, meta);
        row.dataset.type = type;
        if (complex) row.classList.add("is-complex");
        const c = colorName(item.key, meta);
        row.dataset.color = c;
        if (COLOR_LABELS[c]) row.style.setProperty("--prop-color", `var(--syfe-prop-${c})`);

        const keyEl = document.createElement("span");
        keyEl.className = "syfe-cm-properties__key";
        const dot = document.createElement(editable && !complex ? "button" : "span");
        dot.className = "syfe-cm-properties__dot";
        dot.title = `属性颜色：${COLOR_LABELS[meta.colors[item.key] || ""] || "自动"}（点击切换）`;
        if (dot instanceof HTMLButtonElement) {
            dot.type = "button";
            dot.addEventListener("click", (e) => {
                e.stopPropagation();
                const cur = meta.colors[item.key] || "";
                const seq = ["", ...COLOR_NAMES];
                const next = seq[(seq.indexOf(cur) + 1) % seq.length];
                if (next === "") delete meta.colors[item.key];
                else meta.colors[item.key] = next;
                commitMeta();
            });
        }
        const keyText = document.createElement("span");
        keyText.className = "syfe-cm-properties__key-text";
        keyText.textContent = item.key || "(未命名属性)";
        keyEl.append(dot, keyText);

        const valueEl = document.createElement("span");
        valueEl.className = "syfe-cm-properties__value";
        renderValue(item, type, valueEl, index, row);

        row.append(keyEl, valueEl);

        const rowActions = document.createElement("span");
        rowActions.className = "syfe-cm-properties__row-actions";

        if (editable && !complex) {
            const typeSel = document.createElement("select");
            typeSel.className = "syfe-cm-properties__type";
            typeSel.title = "字段类型";
            for (const t of TYPE_ORDER) {
                const o = document.createElement("option");
                o.value = t;
                o.textContent = TYPE_LABELS[t];
                typeSel.appendChild(o);
            }
            typeSel.value = meta.types[item.key] || "auto";
            typeSel.addEventListener("click", (e) => e.stopPropagation());
            typeSel.addEventListener("mousedown", (e) => e.stopPropagation());
            typeSel.addEventListener("change", () => {
                const next = typeSel.value as PropertyFieldType;
                if (next === "auto") delete meta.types[item.key];
                else meta.types[item.key] = next;
                if ((next === "select" || next === "multiselect") && !getFieldOptions(item.key, meta).length) {
                    meta.options[item.key] = ["选项1", "选项2", "选项3"];
                }
                commitMeta();
            });
            rowActions.appendChild(typeSel);
        }

        if (editable) {
            const hideBtn = mkBtn("◌", "隐藏该属性（可在 ⚙ 中恢复）");
            hideBtn.classList.add("syfe-cm-properties__hide");
            hideBtn.addEventListener("click", (e) => {
                e.stopPropagation();
                if (!meta.hidden.includes(item.key)) meta.hidden.push(item.key);
                commitMeta();
            });
            rowActions.appendChild(hideBtn);

            const del = mkBtn("×", "删除该属性");
            del.classList.add("syfe-cm-properties__del");
            del.addEventListener("click", (e) => {
                e.stopPropagation();
                items.splice(index, 1);
                commit();
            });
            rowActions.appendChild(del);
        }

        row.appendChild(rowActions);

        if (editable && type !== "checkbox" && type !== "rating" && type !== "progress" && type !== "select" && type !== "date" && type !== "datetime") {
            row.classList.add("is-editable");
            row.title = complex ? "多行/嵌套值请在源码里编辑" : "点击编辑";
            if (!complex) {
                row.addEventListener("click", (e) => {
                    const target = e.target as HTMLElement;
                    if (target.closest("button, a, input, select, textarea, .syfe-cm-properties__type, .syfe-cm-properties__dot")) return;
                    if (type === "tags" || type === "multiselect") startChipEdit(index, row, type);
                    else startTextEdit(index, row, type);
                });
            }
        } else if (!editable) {
            // 只读态也保留点击链接/无操作
            row.style.cursor = "default";
        }

        return row;
    };

    function renderHeadState() {
        const visible = propItems().filter((it) => !meta.hidden.includes(it.key));
        const total = propItems().length;
        headCount.textContent = total ? `${visible.length}/${total}` : "";
        headCount.title = `显示 ${visible.length} / 共 ${total} 项属性`;
        footer.innerHTML = "";
        const hiddenPresent = meta.hidden.filter((k) => propItems().some((it) => it.key === k));
        if (hiddenPresent.length) {
            const note = document.createElement(editable ? "button" : "span");
            note.className = "syfe-cm-properties__hidden-note";
            note.textContent = `已隐藏 ${hiddenPresent.length} 项属性`;
            if (note instanceof HTMLButtonElement) {
                note.type = "button";
                note.title = "打开面板设置恢复显示";
                note.addEventListener("mousedown", (e) => e.preventDefault());
                note.addEventListener("click", () => openConfig());
            }
            footer.appendChild(note);
        }
        if (!footer.childElementCount) footer.hidden = true;
        else footer.hidden = false;
        wrap.classList.toggle("syfe-cm-properties--has-hidden", hiddenPresent.length > 0);
    }

    function renderList() {
        list.innerHTML = "";
        const visibleIndexed: Array<{item: Extract<PropertiesItem, {kind: "prop"}>; index: number}> = [];
        const rawVisible: PropertiesItem[] = [];
        items.forEach((item, index) => {
            if (item.kind === "raw") {
                rawVisible.push(item);
                return;
            }
            if (meta.hidden.includes(item.key)) return;
            visibleIndexed.push({item, index});
        });

        // 保持原顺序:raw 行按原 items 顺序穿插
        let rowPtr = 0;
        for (const item of items) {
            if (item.kind === "raw") {
                const raw = document.createElement("div");
                raw.className = "syfe-cm-properties__raw";
                raw.textContent = item.text;
                list.appendChild(raw);
                continue;
            }
            if (meta.hidden.includes(item.key)) continue;
            const found = visibleIndexed[rowPtr++];
            if (!found) continue;
            list.appendChild(renderRow(found.item, found.index));
        }

        if (!rawVisible.length && !visibleIndexed.length) {
            const empty = document.createElement("div");
            empty.className = "syfe-cm-properties__empty";
            const anyHidden = propItems().some((it) => meta.hidden.includes(it.key));
            empty.textContent = anyHidden
                ? (editable ? "所有属性已隐藏，点右上角 ⚙ 恢复显示" : "所有属性已隐藏")
                : (editable ? "还没有属性，点右上角「＋」添加" : "没有属性");
            list.appendChild(empty);
        }
    }

    function renderConfig() {
        if (!configEl) return;
        const prevScrollTop = configEl.scrollTop;
        configEl.innerHTML = "";
        const mkSection = (label: string): HTMLElement => {
            const sec = document.createElement("div");
            sec.className = "syfe-cm-properties__cfg-section";
            const title = document.createElement("div");
            title.className = "syfe-cm-properties__cfg-title";
            title.textContent = label;
            sec.appendChild(title);
            configEl.appendChild(sec);
            return sec;
        };
        const mkRow = (sec: HTMLElement, label: string): HTMLElement => {
            const line = document.createElement("label");
            line.className = "syfe-cm-properties__cfg-line";
            const span = document.createElement("span");
            span.textContent = label;
            line.appendChild(span);
            sec.appendChild(line);
            return line;
        };

        const secBasic = mkSection("面板（Property Panels）");
        const titleLine = mkRow(secBasic, "面板标题");
        const titleInput = document.createElement("input");
        titleInput.className = "syfe-cm-properties__input syfe-cm-properties__cfg-input";
        titleInput.value = meta.title;
        titleInput.placeholder = "属性";
        titleInput.addEventListener("change", () => {
            meta.title = titleInput.value.trim() || "属性";
            commitMeta();
        });
        titleLine.appendChild(titleInput);

        const layoutLine = mkRow(secBasic, "布局");
        const layoutSel = document.createElement("select");
        layoutSel.className = "syfe-cm-properties__control";
        for (const [v, label] of [["list", "列表"], ["compact", "紧凑"], ["grid", "两列"]] as const) {
            const o = document.createElement("option");
            o.value = v;
            o.textContent = label;
            layoutSel.appendChild(o);
        }
        layoutSel.value = meta.layout;
        layoutSel.addEventListener("change", () => {
            meta.layout = layoutSel.value as PropertyPanelLayout;
            commitMeta();
        });
        layoutLine.appendChild(layoutSel);

        const keys = [...new Set(propItems().map((it) => it.key).filter(Boolean))];
        const secShow = mkSection("显示与颜色（Pretty Properties）");
        if (!keys.length) {
            const none = document.createElement("div");
            none.className = "syfe-cm-properties__empty";
            none.textContent = "当前文档没有可配置的属性";
            secShow.appendChild(none);
        }
        for (const key of keys) {
            const line = document.createElement("div");
            line.className = "syfe-cm-properties__cfg-line syfe-cm-properties__cfg-prop";
            const showLabel = document.createElement("label");
            showLabel.className = "syfe-cm-properties__cfg-check";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = !meta.hidden.includes(key);
            cb.addEventListener("change", () => {
                if (cb.checked) meta.hidden = meta.hidden.filter((k) => k !== key);
                else if (!meta.hidden.includes(key)) meta.hidden.push(key);
                commitMeta();
            });
            const name = document.createElement("span");
            name.className = "syfe-cm-properties__cfg-key";
            name.textContent = key;
            showLabel.append(cb, name);
            line.appendChild(showLabel);

            const colorSel = document.createElement("select");
            colorSel.className = "syfe-cm-properties__control syfe-cm-properties__cfg-color";
            colorSel.title = "属性颜色";
            for (const c of ["", ...COLOR_NAMES]) {
                const o = document.createElement("option");
                o.value = c;
                o.textContent = COLOR_LABELS[c];
                colorSel.appendChild(o);
            }
            colorSel.value = meta.colors[key] || "";
            colorSel.addEventListener("change", () => {
                if (colorSel.value === "") delete meta.colors[key];
                else meta.colors[key] = colorSel.value;
                commitMeta();
            });
            line.appendChild(colorSel);
            secShow.appendChild(line);
        }

        const optionKeys = keys.filter((k) => {
            const it = propItems().find((p) => p.key === k);
            return it && (resolveFieldType(k, it, meta) === "select" || resolveFieldType(k, it, meta) === "multiselect");
        });
        const secOpts = mkSection("字段选项（Metadata Menu）");
        if (!optionKeys.length) {
            const none = document.createElement("div");
            none.className = "syfe-cm-properties__empty";
            none.textContent = "把属性类型改为「单选」或「多选」后可配置选项";
            secOpts.appendChild(none);
        }
        for (const key of optionKeys) {
            const line = mkRow(secOpts, key);
            const input = document.createElement("input");
            input.className = "syfe-cm-properties__input syfe-cm-properties__cfg-input";
            input.placeholder = "选项，用逗号分隔";
            input.value = getFieldOptions(key, meta).join("，");
            input.addEventListener("change", () => {
                const opts = input.value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
                if (opts.length) meta.options[key] = [...new Set(opts)];
                else delete meta.options[key];
                commitMeta();
            });
            line.appendChild(input);
        }

        const reset = document.createElement("button");
        reset.type = "button";
        reset.className = "syfe-cm-properties__cfg-reset";
        reset.textContent = "重置面板设置";
        reset.title = "清除自定义标题、布局、类型、颜色、隐藏与选项";
        reset.addEventListener("mousedown", (e) => e.preventDefault());
        reset.addEventListener("click", () => {
            meta = defaultPanelMeta();
            writePanelMeta(meta);
            applyLayout();
            headText.textContent = meta.title;
            renderList();
            renderHeadState();
            renderConfig();
        });
        configEl.appendChild(reset);
        configEl.scrollTop = prevScrollTop;
    }

    // 共享 datalist:常用属性名 + 当前文档属性名
    const ensureDatalist = (id: string, values: string[]) => {
        let dl = wrap.querySelector<HTMLDataListElement>(`datalist[data-syfe-dl="${id}"]`);
        if (!dl) {
            dl = document.createElement("datalist");
            dl.dataset.syfeDl = id;
            wrap.appendChild(dl);
        }
        dl.id = id;
        dl.innerHTML = "";
        for (const v of [...new Set(values)]) {
            const o = document.createElement("option");
            o.value = v;
            dl.appendChild(o);
        }
    };
    ensureDatalist("syfe-cm-properties-keys", [...COMMON_PROPERTY_KEYS, ...propItems().map((it) => it.key)]);
    ensureDatalist("syfe-cm-properties-options", []);

    wrap.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && configOpen) {
            closeConfig();
        }
    });

    applyLayout();
    renderHeadState();
    renderList();

    // 暴露测试/外部刷新用清理(Widget destroy 时调用)
    (wrap as any).__syfePropsCleanup = () => {
        closeConfig();
    };
    return wrap;
}