// CM6 Meta Bind 内联实时控件：把正文里的 INPUT[...] / VIEW[...] / BUTTON[...] 与
// ```meta-bind-button 声明块渲染为控件；修改后立即写回 frontmatter 或执行按钮动作。
import {Annotation, StateEffect, StateField, type Extension} from "@codemirror/state";
import {Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet} from "@codemirror/view";
import {showMessage} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {getCommandHost} from "../utils/command-registry";
import {basename, dirname, joinPath, normalizePath} from "../utils/path";
import {
    defaultValueForField,
    formatMetaBindDisplay,
    getMetaBindTargetValue,
    isMetaBindExcludedPath,
    normalizeMetaBindKey,
    parseMetaBindButtonConfig,
    parseMetaBindDisplays,
    parseMetaBindFields,
    parseMetaBindJsView,
    parseMetaBindTarget,
    readMetaBindFrontmatter,
    resolveMetaBindRuntimeSettings,
    setMetaBindMemoryTarget,
    setMetaBindValueInText,
    type MetaBindButtonAction,
    type MetaBindButtonConfig,
    type MetaBindDisplay,
    type MetaBindField,
    type MetaBindJsViewDeclaration,
    type MetaBindRuntimeSettings,
} from "../utils/meta-bind";

const ANY_FENCE = /^\s*(`{3,}|~{3,})/;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
const INLINE_RE = /INPUT\[[^\]]+\]|VIEW\[[^\]]+\](?:\[[^\]]*\])?/g;
const BUTTON_INLINE_RE = /`?BUTTON\[([^\]]+)\]`?/g;
const META_BIND_REFRESH_EVENT = "syfe:metabind-refresh";
const META_BIND_DOC_CHANGE_EVENT = "syfe:metabind-doc-change";
const metaBindRefreshEffect = StateEffect.define<null>();
/** 阅读态事务过滤器只放行带此标记的文档修改（Meta Bind 控件在阅读态也可写回 frontmatter）。 */
export const metaBindWriteAnnotation = Annotation.define<boolean>();

function notifyMetaBindDocChange(view: EditorView): void {
    try {
        view.dom.dispatchEvent(new CustomEvent(META_BIND_DOC_CHANGE_EVENT, {
            detail: {text: view.state.doc.toString()},
            bubbles: true,
        }));
    } catch { /* 非浏览器环境忽略 */ }
}

export interface MetaBindInlineOptions {
    path?: string;
    onOpen?: (rawUrl: string) => void;
    resolveImageSrc?: (src: string) => Promise<string | null>;
    /** 运行时 Meta Bind 设置（enableJs / 空值显示 / 排除文件夹）。不传时使用默认值（JS 禁用）。 */
    getSettings?: () => MetaBindRuntimeSettings;
}

interface InlineMetaItem {
    from: number;
    to: number;
    kind: "input" | "view" | "button" | "button-block" | "embed-block" | "js-view" | "js-view-block";
    field?: MetaBindField;
    display?: MetaBindDisplay;
    value?: any;
    values?: Record<string, any>;
    button?: MetaBindButtonConfig;
    buttons?: {id: string; config: MetaBindButtonConfig | null}[];
    jsView?: MetaBindJsViewDeclaration;
    jsViewRaw?: string;
    blockLineStart?: number;
    blockLineEnd?: number;
    embedContent?: string;
}

function insideInlineCode(text: string, pos: number): boolean {
    let ticks = 0;
    for (let i = 0; i < pos && i < text.length; i++) {
        if (text[i] === "`") ticks++;
    }
    return ticks % 2 === 1;
}

/** 找到 `JS_VIEW[` 对应闭合 `]`（支持嵌套方括号、字符串与模板字面量）。返回 -1 表示未闭合。 */
function findMatchingJsViewBracket(text: string, openIndex: number): number {
    let depth = 0;
    let quote = "";
    let escaped = false;
    for (let i = openIndex; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (escaped) {
                escaped = false;
            } else if (ch === "\\") {
                escaped = true;
            } else if (ch === quote) {
                quote = "";
            }
            continue;
        }
        if (ch === "'" || ch === '"' || ch === "`") {
            quote = ch;
            continue;
        }
        if (ch === "[") depth++;
        else if (ch === "]") {
            depth--;
            if (depth === 0) return i;
        }
    }
    return -1;
}

function findInlineJsViewRanges(text: string): Array<{from: number; to: number; raw: string}> {
    const out: Array<{from: number; to: number; raw: string}> = [];
    let search = 0;
    while (search < text.length) {
        const at = text.indexOf("JS_VIEW[", search);
        if (at < 0) break;
        search = at + 8;
        if (at > 0 && /[\w$]/.test(text[at - 1])) continue;
        if (insideInlineCode(text, at)) continue;
        const open = at + "JS_VIEW".length;
        const close = findMatchingJsViewBracket(text, open);
        if (close < 0) break;
        out.push({from: at, to: close + 1, raw: text.slice(open + 1, close)});
        search = close + 1;
    }
    return out;
}

function scanInlineMetaFields(state: EditorView["state"], opts: MetaBindInlineOptions = {}): InlineMetaItem[] {
    const out: InlineMetaItem[] = [];
    const doc = state.doc;
    const settings = opts.getSettings ? opts.getSettings() : resolveMetaBindRuntimeSettings();
    if (isMetaBindExcludedPath(opts.path, settings.excludedFolders)) return out;
    // 跳过 frontmatter 区间
    let fmEnd = 0;
    if (doc.lines >= 2 && doc.line(1).text.trim() === "---") {
        for (let n = 2; n <= doc.lines; n++) {
            if (doc.line(n).text.trim() === "---") {
                fmEnd = n;
                break;
            }
        }
    }
    const root = readMetaBindFrontmatter(doc.toString());
    const readTarget = (key: string) => getMetaBindTargetValue(key, {root, path: opts.path});
    const defs = new Map<string, MetaBindButtonConfig>();
    const blockDefs: {fromLine: number; toLine: number; config: MetaBindButtonConfig}[] = [];
    const embedDefs: {fromLine: number; toLine: number; content: string}[] = [];
    const jsViewDefs: {fromLine: number; toLine: number; content: string}[] = [];
    const fencedLines = new Set<number>();
    let fenceMarker = "";
    let fenceStart = 0;
    let fenceInfo = "";
    let fenceContent: string[] = [];

    // 第一遍：解析代码围栏；meta-bind-button 代码块作为按钮声明并渲染为块按钮
    for (let n = fmEnd + 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        const text = line.text;
        const fence = ANY_FENCE.exec(text);
        if (fence) {
            const ch = fence[1][0];
            if (!fenceMarker) {
                fenceMarker = ch;
                fenceStart = n;
                fenceInfo = text.slice(fence[0].length).trim().split(/\s+/)[0]?.toLowerCase() || "";
                fenceContent = [];
                fencedLines.add(n);
                continue;
            }
            if (fenceMarker === ch && CLOSE_FENCE.test(text)) {
                fencedLines.add(n);
                if (fenceInfo === "meta-bind-button" || fenceInfo.startsWith("meta-bind-button")) {
                    const config = parseMetaBindButtonConfig(fenceContent.join("\n"));
                    if (config) {
                        if (config.id) defs.set(config.id, config);
                        blockDefs.push({fromLine: fenceStart, toLine: n, config});
                    }
                } else if (fenceInfo === "meta-bind-embed") {
                    embedDefs.push({fromLine: fenceStart, toLine: n, content: fenceContent.join("\n")});
                } else if (fenceInfo === "meta-bind-js-view" || fenceInfo.startsWith("meta-bind-js-view")) {
                    jsViewDefs.push({fromLine: fenceStart, toLine: n, content: fenceContent.join("\n")});
                }
                fenceMarker = "";
                fenceStart = 0;
                fenceInfo = "";
                fenceContent = [];
                continue;
            }
        }
        if (fenceMarker) {
            fencedLines.add(n);
            fenceContent.push(text);
        }
    }
    const inButtonBlock = (n: number) => blockDefs.some(b => n >= b.fromLine && n <= b.toLine);

    // 第二遍：块按钮 + 内联 INPUT / VIEW / BUTTON
    const emittedBlocks = new Set<number>();
    for (let n = fmEnd + 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        const text = line.text;
        if (fencedLines.has(n)) {
            if (inButtonBlock(n)) {
                const block = blockDefs.find(b => b.fromLine === n);
                if (!block) continue;
                if (emittedBlocks.has(block.fromLine)) continue;
                emittedBlocks.add(block.fromLine);
                if (!block.config.hidden) {
                    out.push({
                        from: doc.line(block.fromLine).from,
                        to: doc.line(block.toLine).to,
                        kind: "button-block",
                        button: block.config,
                        blockLineStart: block.fromLine,
                        blockLineEnd: block.toLine,
                    });
                }
            } else {
                const jsView = jsViewDefs.find(b => b.fromLine === n);
                if (jsView && !emittedBlocks.has(jsView.fromLine)) {
                    emittedBlocks.add(jsView.fromLine);
                    const decl = parseMetaBindJsView(jsView.content);
                    const values: Record<string, any> = {};
                    for (const binding of decl.bindings) values[binding.name] = readTarget(binding.bindTarget);
                    out.push({
                        from: doc.line(jsView.fromLine).from,
                        to: doc.line(jsView.toLine).to,
                        kind: "js-view-block",
                        jsView: decl,
                        jsViewRaw: jsView.content,
                        values,
                        blockLineStart: jsView.fromLine,
                        blockLineEnd: jsView.toLine,
                    });
                    continue;
                }
                const embed = embedDefs.find(b => b.fromLine === n);
                if (embed && !emittedBlocks.has(embed.fromLine)) {
                    emittedBlocks.add(embed.fromLine);
                    out.push({
                        from: doc.line(embed.fromLine).from,
                        to: doc.line(embed.toLine).to,
                        kind: "embed-block",
                        embedContent: embed.content,
                        blockLineStart: embed.fromLine,
                        blockLineEnd: embed.toLine,
                    });
                }
            }
            continue;
        }
        if (fenceMarker) continue;
        // 内联 JS_VIEW[...] 优先于内联 VIEW[...] 匹配，避免 JS_VIEW 被截成 VIEW
        const occupied: Array<{from: number; to: number}> = [];
        for (const range of findInlineJsViewRanges(text)) {
            occupied.push({from: range.from, to: range.to});
            const decl = parseMetaBindJsView(range.raw);
            const values: Record<string, any> = {};
            for (const binding of decl.bindings) values[binding.name] = readTarget(binding.bindTarget);
            out.push({
                from: line.from + range.from,
                to: line.from + range.to,
                kind: "js-view",
                jsView: decl,
                jsViewRaw: range.raw,
                values,
            });
        }
        // 内联 BUTTON[group]
        BUTTON_INLINE_RE.lastIndex = 0;
        let bm: RegExpExecArray | null;
        while ((bm = BUTTON_INLINE_RE.exec(text))) {
            const ids = bm[1].split(/[,，]/).map(s => s.trim()).filter(Boolean);
            if (!ids.length) continue;
            const from = line.from + bm.index;
            const to = from + bm[0].length;
            occupied.push({from: from - line.from, to: to - line.from});
            out.push({
                from,
                to,
                kind: "button",
                buttons: ids.map(id => ({id, config: defs.get(id) || null})),
            });
        }
        INLINE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = INLINE_RE.exec(text))) {
            const at = m.index;
            if (occupied.some(r => at >= r.from && at < r.to)) continue;
            if (insideInlineCode(text, at)) continue;
            const raw = m[0];
            const from = line.from + m.index;
            const to = from + raw.length;
            if (raw.startsWith("INPUT[")) {
                const field = parseMetaBindFields(raw)[0];
                if (!field || field.type === "unknown") continue;
                const value = readTarget(field.key);
                out.push({from, to, kind: "input", field, value: value === undefined || value === null || value === "" ? defaultValueForField(field) : value});
            } else {
                const display = parseMetaBindDisplays(raw)[0];
                if (!display) continue;
                const values: Record<string, any> = {};
                for (const key of display.keys) values[key] = readTarget(key);
                out.push({from, to, kind: "view", display, value: values[display.key], values});
            }
        }
    }
    // 兜底：没有闭合围栏的 meta-bind-button 不渲染
    out.sort((a, b) => a.from - b.from);
    return out;
}

function stopEditorEvents(el: HTMLElement): void {
    for (const type of ["mousedown", "pointerdown", "click", "keydown", "keyup", "beforeinput", "input", "change"]) {
        el.addEventListener(type, ev => ev.stopPropagation());
    }
}

function applyMetaBindUpdate(view: EditorView, key: string, value: any, path?: string): void {
    const target = parseMetaBindTarget(key);
    if (target.storageType === "memory" || target.storageType === "globalMemory") {
        const res = setMetaBindMemoryTarget(target.raw, value, path);
        if (!res.ok) {
            console.warn("[syfe-metabind] 写入内存绑定失败:", res.error);
            return;
        }
        try {
            // 内存绑定可能被多个 Markdown 页签同时展示，广而告之让所有视图重建控件。
            window.dispatchEvent(new CustomEvent(META_BIND_REFRESH_EVENT));
        } catch (e) {
            console.warn("[syfe-metabind] 刷新内联控件失败:", e);
        }
        return;
    }
    if (target.storageType === "scope") {
        console.warn("[syfe-metabind] scope 绑定仅在按钮动作作用域内有效");
        return;
    }
    const oldText = view.state.doc.toString();
    const frontmatterKey = target.storageType === "frontmatter" ? target.propPath : normalizeMetaBindKey(key);
    const res = setMetaBindValueInText(oldText, frontmatterKey, value);
    if (!res.ok) {
        console.warn("[syfe-metabind] 写回 frontmatter 失败:", res.error);
        return;
    }
    const next = res.text;
    if (next === oldText) return;
    // 最小差异区间替换，避免整篇替换把正文里的选区/光标顶到文末
    let start = 0;
    while (start < oldText.length && start < next.length && oldText.charCodeAt(start) === next.charCodeAt(start)) start++;
    let oldEnd = oldText.length;
    let nextEnd = next.length;
    while (oldEnd > start && nextEnd > start && oldText.charCodeAt(oldEnd - 1) === next.charCodeAt(nextEnd - 1)) {
        oldEnd--;
        nextEnd--;
    }
    try {
        view.dispatch({
            changes: {from: start, to: oldEnd, insert: next.slice(start, nextEnd)},
            annotations: metaBindWriteAnnotation.of(true),
            userEvent: "input.metabind",
        });
        notifyMetaBindDocChange(view);
    } catch (e) {
        console.warn("[syfe-metabind] 更新编辑器失败:", e);
    }
}

function stringListValue(value: any): string[] {
    if (Array.isArray(value)) return value.map(x => String(x ?? "")).filter(Boolean);
    if (typeof value === "string" && value.trim()) {
        const text = value.trim();
        if (text.startsWith("[") && text.endsWith("]")) {
            return text.slice(1, -1).split(/[,，]/).map(x => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        }
        return text.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
    }
    return [];
}

class MetaBindInputWidget extends WidgetType {
    constructor(readonly field: MetaBindField, readonly value: any, readonly path?: string) {
        super();
    }

    eq(other: MetaBindInputWidget): boolean {
        return other.field.raw === this.field.raw
            && other.field.key === this.field.key
            && other.field.type === this.field.type
            && other.path === this.path
            && JSON.stringify(other.value) === JSON.stringify(this.value);
    }

    ignoreEvent(): boolean {
        return false;
    }

    toDOM(view: EditorView): HTMLElement {
        const field = this.field;
        const wrap = document.createElement("span");
        wrap.className = `syfe-mb-inline syfe-mb-inline--${field.type}`;
        wrap.dataset.mbKey = field.key;
        wrap.dataset.mbType = field.type;
        wrap.title = `${field.title ? `${field.title} · ` : ""}${field.key} · ${field.type}`;
        wrap.contentEditable = "false";
        stopEditorEvents(wrap);
        const commit = (value: any) => applyMetaBindUpdate(view, field.key, value, this.path);
        const val = this.value;

        const makeInput = (type: string, value: string, placeholder = "", autoCommit = true): HTMLInputElement => {
            const el = document.createElement("input");
            el.className = "b3-text-field syfe-mb-inline__input";
            el.type = type;
            el.value = value;
            if (placeholder) el.placeholder = placeholder;
            el.autocomplete = "off";
            if (autoCommit) {
                el.addEventListener("change", () => commit(el.value));
            }
            el.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter") {
                    ev.preventDefault();
                    el.blur();
                }
            });
            return el;
        };

        switch (field.type) {
            case "toggle": {
                const cb = document.createElement("input");
                cb.type = "checkbox";
                cb.className = "syfe-mb-inline__toggle";
                cb.checked = val === true || val === "true";
                cb.setAttribute("aria-label", field.key);
                cb.addEventListener("change", () => commit(cb.checked));
                wrap.appendChild(cb);
                break;
            }
            case "textarea": {
                const ta = document.createElement("textarea");
                ta.className = "b3-text-field syfe-mb-inline__textarea";
                ta.rows = 2;
                ta.value = String(val ?? "");
                if (field.placeholder) ta.placeholder = field.placeholder;
                ta.addEventListener("change", () => commit(ta.value));
                ta.addEventListener("keydown", (ev) => {
                    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
                        ev.preventDefault();
                        ta.blur();
                    }
                });
                wrap.appendChild(ta);
                break;
            }
            case "number": {
                const input = makeInput("number", val == null || val === "" ? "" : String(val), "", false);
                if (field.step) input.step = String(field.step);
                input.addEventListener("change", () => {
                    const n = Number(input.value);
                    commit(input.value.trim() === "" || !Number.isFinite(n) ? 0 : n);
                });
                wrap.appendChild(input);
                break;
            }
            case "slider": {
                const min = field.min ?? 0;
                const max = field.max ?? 100;
                const step = field.step ?? 1;
                const range = makeInput("range", String(Number(val) || min), "", false);
                range.min = String(min);
                range.max = String(max);
                range.step = String(step);
                range.classList.add("syfe-mb-inline__range");
                const shown = document.createElement("span");
                shown.className = "syfe-mb-inline__slider-value";
                shown.textContent = range.value;
                range.addEventListener("input", () => { shown.textContent = range.value; });
                range.addEventListener("change", () => commit(Number(range.value)));
                wrap.append(range, shown);
                break;
            }
            case "progressbar": {
                const min = field.min ?? 0;
                const max = field.max ?? 100;
                const step = field.step ?? 1;
                const span = Math.max(1e-9, max - min);
                const numeric = Number.isFinite(Number(val)) ? Number(val) : min;
                const clampVal = Math.min(Math.max(numeric, Math.min(min, max)), Math.max(min, max));
                const bar = document.createElement("progress");
                bar.className = "syfe-mb-inline__progress";
                bar.max = 100;
                bar.value = Math.min(100, Math.max(0, ((clampVal - min) / span) * 100));
                const range = makeInput("range", String(clampVal), "", false);
                range.min = String(min);
                range.max = String(max);
                range.step = String(step);
                range.classList.add("syfe-mb-inline__range");
                const shown = document.createElement("span");
                shown.className = "syfe-mb-inline__slider-value";
                shown.textContent = String(clampVal);
                const sync = () => {
                    const cur = Number(range.value);
                    shown.textContent = String(cur);
                    bar.value = Math.min(100, Math.max(0, ((cur - min) / span) * 100));
                };
                range.addEventListener("input", sync);
                range.addEventListener("change", () => commit(Number(range.value)));
                wrap.append(bar, range, shown);
                break;
            }
            case "date": {
                const v = String(val ?? "");
                const input = makeInput("date", /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "");
                wrap.appendChild(input);
                break;
            }
            case "time": {
                const v = String(val ?? "");
                const input = makeInput("time", /^\d{2}:\d{2}/.test(v) ? v.slice(0, 8) : "");
                wrap.appendChild(input);
                break;
            }
            case "datetime": {
                const v = String(val ?? "").replace(" ", "T");
                const input = makeInput("datetime-local", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? v.slice(0, 16) : "");
                wrap.appendChild(input);
                break;
            }
            case "select": {
                const select = document.createElement("select");
                select.className = "b3-select syfe-mb-inline__select";
                const options = field.options.length ? field.options.slice() : [];
                const current = String(val ?? "");
                if (current && !options.includes(current)) options.unshift(current);
                if (!current) options.unshift("");
                select.innerHTML = options.map(opt =>
                    `<option value="${opt.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"${opt === current ? " selected" : ""}>${opt === "" ? "—" : opt.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</option>`,
                ).join("");
                select.addEventListener("change", () => commit(select.value));
                wrap.appendChild(select);
                break;
            }
            case "multiselect": {
                const selected = new Set(stringListValue(val));
                const options = Array.from(new Set([...field.options, ...selected]));
                const group = document.createElement("span");
                group.className = "syfe-mb-inline__checks";
                for (const opt of options) {
                    const label = document.createElement("label");
                    label.className = "syfe-mb-inline__check";
                    const cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.checked = selected.has(opt);
                    cb.dataset.mbOption = opt;
                    cb.addEventListener("change", () => {
                        const next = new Set<string>();
                        group.querySelectorAll<HTMLInputElement>("input[data-mb-option]").forEach(x => {
                            if (x.checked && x.dataset.mbOption) next.add(x.dataset.mbOption);
                        });
                        commit(Array.from(next));
                    });
                    const text = document.createElement("span");
                    text.textContent = opt;
                    label.append(cb, text);
                    group.appendChild(label);
                }
                wrap.appendChild(group);
                break;
            }
            case "suggester": {
                const listId = `syfe-mb-options-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
                const input = makeInput("text", String(val ?? ""), "输入或选择…");
                input.setAttribute("list", listId);
                const dl = document.createElement("datalist");
                dl.id = listId;
                for (const opt of field.options) {
                    const op = document.createElement("option");
                    op.value = opt;
                    dl.appendChild(op);
                }
                wrap.append(input, dl);
                break;
            }
            case "list": {
                const input = makeInput("text", stringListValue(val).join(", "), "多个值用逗号分隔");
                input.classList.add("syfe-mb-inline__list");
                input.addEventListener("change", () => {
                    const items = input.value.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
                    commit(items);
                });
                wrap.appendChild(input);
                break;
            }
            case "url":
            case "email":
            case "password": {
                const input = makeInput(field.type, String(val ?? ""), field.type === "url" ? "https://…" : "");
                wrap.appendChild(input);
                break;
            }
            default: {
                const input = makeInput("text", String(val ?? ""), field.placeholder || "");
                wrap.appendChild(input);
                break;
            }
        }
        return wrap;
    }
}

function appendMetaBindInlineMarkdown(parent: HTMLElement, text: string): void {
    const src = String(text ?? "");
    const tokenRe = /(\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|`[^`\n]+`|\*[^*\n]+\*|\[[^\]\n]+\]\([^)\s]+\))/g;
    let last = 0;
    let m: RegExpExecArray | null;
    const appendText = (s: string) => {
        const parts = s.split("\n");
        parts.forEach((part, idx) => {
            if (idx > 0) parent.appendChild(document.createElement("br"));
            if (part) parent.appendChild(document.createTextNode(part));
        });
    };
    while ((m = tokenRe.exec(src))) {
        if (m.index > last) appendText(src.slice(last, m.index));
        const tok = m[0];
        let el: HTMLElement;
        if (tok.startsWith("**") || tok.startsWith("__")) {
            el = document.createElement("strong");
            el.textContent = tok.slice(2, -2);
        } else if (tok.startsWith("~~")) {
            el = document.createElement("del");
            el.textContent = tok.slice(2, -2);
        } else if (tok.startsWith("`")) {
            el = document.createElement("code");
            el.textContent = tok.slice(1, -1);
        } else if (tok.startsWith("[")) {
            const lm = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(tok);
            const href = lm?.[2] || "";
            if (/^(https?:|mailto:|siyuan:|obsidian:)/i.test(href)) {
                const a = document.createElement("a");
                a.href = href;
                a.target = "_blank";
                a.rel = "noopener noreferrer";
                a.textContent = lm?.[1] || href;
                el = a;
            } else {
                el = document.createElement("span");
                el.textContent = lm?.[1] || tok;
                if (href) el.title = href;
            }
        } else {
            el = document.createElement("em");
            el.textContent = tok.slice(1, -1);
        }
        parent.appendChild(el);
        last = m.index + tok.length;
    }
    if (last < src.length) appendText(src.slice(last));
}

class MetaBindViewWidget extends WidgetType {
    private readonly nullAsEmpty: boolean;

    constructor(readonly display: MetaBindDisplay, readonly values: Record<string, any>, readonly opts: MetaBindInlineOptions = {}) {
        super();
        this.nullAsEmpty = opts.getSettings?.().viewFieldDisplayNullAsEmpty === true;
    }

    eq(other: MetaBindViewWidget): boolean {
        return other.display.raw === this.display.raw
            && other.display.key === this.display.key
            && other.display.label === this.display.label
            && other.nullAsEmpty === this.nullAsEmpty
            && JSON.stringify(other.values) === JSON.stringify(this.values);
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-mb-view";
        span.dataset.mbKey = this.display.key;
        span.dataset.mbView = this.display.viewType;
        span.title = this.display.raw;
        for (const cls of this.display.classes) span.classList.add(cls);
        const result = formatMetaBindDisplay(this.display, this.values, {nullAsEmpty: this.nullAsEmpty});
        if (result.hidden) {
            span.hidden = true;
            span.classList.add("is-hidden");
            return span;
        }
        if (result.showLabel) {
            const label = document.createElement("span");
            label.className = "syfe-mb-view__label";
            label.textContent = result.label || this.display.key;
            span.appendChild(label);
        }
        const value = document.createElement("span");
        value.className = "syfe-mb-view__value";
        if (!result.ok) {
            value.textContent = this.nullAsEmpty ? "" : "—";
            value.classList.add("is-empty");
            if (!this.nullAsEmpty) value.classList.add("is-invalid");
            span.appendChild(value);
            return span;
        }
        if (result.viewType === "math") {
            value.classList.add("syfe-mb-view__value--math");
            value.textContent = result.text;
        } else if (result.viewType === "link" && result.href) {
            const isUrl = !!result.linkIsUrl;
            const link = document.createElement(isUrl ? "a" : "span");
            link.className = "syfe-mb-view__link";
            link.textContent = result.text;
            link.title = result.href;
            if (isUrl) {
                (link as HTMLAnchorElement).href = result.href!;
                (link as HTMLAnchorElement).target = "_blank";
                (link as HTMLAnchorElement).rel = "noopener noreferrer";
            } else {
                link.setAttribute("role", "link");
                link.tabIndex = 0;
                const open = () => this.opts.onOpen?.(result.href!);
                link.addEventListener("click", ev => { ev.preventDefault(); ev.stopPropagation(); open(); });
                link.addEventListener("keydown", (ev) => {
                    const key = (ev as KeyboardEvent).key;
                    if (key === "Enter" || key === " ") { ev.preventDefault(); ev.stopPropagation(); open(); }
                });
            }
            value.appendChild(link);
        } else if (result.viewType === "image" && result.imageSrc) {
            value.classList.add("syfe-mb-view__value--image");
            const img = document.createElement("img");
            img.className = "syfe-mb-view__image";
            img.alt = result.label || this.display.key;
            img.title = result.imageSrc;
            if (this.opts.resolveImageSrc) {
                void this.opts.resolveImageSrc(result.imageSrc).then(url => {
                    if (url && img.isConnected) img.src = url;
                    else if (!img.isConnected) return;
                    else { value.textContent = result.imageSrc!; value.classList.add("is-empty"); }
                }).catch(() => {
                    if (img.isConnected) { value.textContent = result.imageSrc!; value.classList.add("is-empty"); }
                });
            } else {
                img.src = /^assets\//i.test(result.imageSrc) ? `/${result.imageSrc}` : result.imageSrc;
            }
            if (this.opts.onOpen) {
                img.style.cursor = "zoom-in";
                img.addEventListener("click", ev => { ev.preventDefault(); ev.stopPropagation(); this.opts.onOpen?.(result.imageSrc!); });
            }
            value.appendChild(img);
        } else if (result.renderMarkdown) {
            value.classList.add("syfe-mb-view__value--md");
            appendMetaBindInlineMarkdown(value, result.text);
        } else {
            const val = this.values[this.display.key];
            if (Array.isArray(val) && String(this.display.template).replace(/\s+/g, "") === `{${this.display.key}}`) {
                if (!val.length) {
                    value.textContent = "—";
                    value.classList.add("is-empty");
                } else {
                    for (const item of val) {
                        const chip = document.createElement("span");
                        chip.className = "syfe-mb-view__chip";
                        chip.textContent = String(item ?? "");
                        value.appendChild(chip);
                    }
                }
            } else {
                value.textContent = result.text;
                if (result.text === "—") value.classList.add("is-empty");
            }
        }
        span.appendChild(value);
        return span;
    }
}

type MetaBindHostReply = {ok: boolean; error?: string; text?: string};

function callMetaBindHost(action: string, payload: Record<string, any> = {}): Promise<MetaBindHostReply> {
    return new Promise(resolve => {
        const id = `mb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const timer = window.setTimeout(() => {
            window.removeEventListener("syfe-metabind-host-reply", onReply);
            resolve({ok: false, error: "宿主操作超时"});
        }, 30000);
        const onReply = (ev: Event) => {
            const detail = (ev as CustomEvent).detail;
            if (!detail || detail.id !== id) return;
            window.removeEventListener("syfe-metabind-host-reply", onReply);
            window.clearTimeout(timer);
            resolve(detail.result || {ok: false, error: "宿主未返回结果"});
        };
        window.addEventListener("syfe-metabind-host-reply", onReply);
        window.dispatchEvent(new CustomEvent("syfe-metabind-host", {detail: {id, action, ...payload}}));
    });
}

function metaBindFileExists(path: string): Promise<boolean> {
    return readTextFile(path).then(raw => !/^\s*\{\s*"code"\s*:\s*404\b/.test(raw)).catch(() => false);
}

async function ensureMetaBindFolder(path: string): Promise<void> {
    if (!path || path === "/data" || path === "/" || !/^\/data\//.test(path)) return;
    try { await mkdir(path); } catch { /* 已存在 */ }
}

function resolveMetaBindLine(raw: any, cursorLine: number, totalLines: number): number {
    if (typeof raw === "number" && Number.isFinite(raw)) return Math.trunc(raw);
    const text = String(raw ?? "").trim();
    if (!text) return 0;
    const rel = /^([+-])\s*(\d+)$/.exec(text);
    if (rel) return rel[1] === "+" ? cursorLine + Number(rel[2]) : cursorLine - Number(rel[2]);
    const m = /^(-?\d+)/.exec(text);
    if (m) return Number(m[1]);
    if (/^end$/i.test(text)) return totalLines + 1;
    return 0;
}

function dispatchMetaBindChange(view: EditorView, from: number, to: number, insert: string, selectOffset?: number): void {
    const len = view.state.doc.length;
    const safeFrom = Math.max(0, Math.min(from, len));
    const safeTo = Math.max(safeFrom, Math.min(to, len));
    const selection = selectOffset !== undefined
        ? {anchor: Math.min(len, safeFrom + selectOffset)}
        : view.state.selection;
    view.dispatch({
        changes: {from: safeFrom, to: safeTo, insert},
        selection,
        annotations: metaBindWriteAnnotation.of(true),
        userEvent: "input.metabind",
    });
    notifyMetaBindDocChange(view);
}

function extractBindTarget(raw: any): string {
    if (typeof raw === "string") return normalizeMetaBindKey(raw);
    if (raw && typeof raw === "object") {
        if (typeof raw.bindTarget === "string") return normalizeMetaBindKey(raw.bindTarget);
        if (typeof raw.key === "string") return normalizeMetaBindKey(raw.key);
        if (Array.isArray(raw.prop)) {
            const parts = raw.prop.map((p: any) => (p && typeof p === "object" ? p.value ?? p.name ?? "" : p)).filter((x: any) => x !== "");
            return parts.map((x: any) => String(x)).join(".");
        }
    }
    return "";
}

async function createMetaBindNote(
    view: EditorView,
    action: MetaBindButtonAction,
    opts: {template?: boolean} = {},
): Promise<void> {
    const folderRaw = String(action.folderPath ?? "").trim();
    const folder = !folderRaw || folderRaw === "/" ? "/data" : normalizePath(folderRaw);
    const templateFile = String(action.templateFile ?? "").trim();
    let fileName = String(action.fileName ?? "").trim();
    if (!fileName && templateFile) fileName = basename(templateFile).replace(/\.[^.]+$/, "");
    fileName = fileName || "Untitled";
    if (!/\.(md|markdown)$/i.test(fileName)) fileName += ".md";
    const path = joinPath(folder, fileName);
    const exists = await metaBindFileExists(path);
    if (exists) {
        if (action.openIfAlreadyExists === true) {
            const res = await callMetaBindHost("open", {path});
            if (!res.ok) throw new Error(res.error || `无法打开：${path}`);
            return;
        }
        throw new Error(`笔记已存在：${path}`);
    }
    let content = "";
    if (opts.template) {
        const templatePath = normalizePath(templateFile);
        if (!templateFile) throw new Error("缺少 templateFile");
        const res = await callMetaBindHost("renderTemplate", {templatePath, targetPath: path});
        if (!res.ok) throw new Error(res.error || "模板渲染失败");
        content = String(res.text || "");
    }
    await ensureMetaBindFolder(folder);
    await writeFile(path, content.endsWith("\n") || content === "" ? content : `${content}\n`);
    getCommandHost()?.refreshFileTrees?.();
    if (action.openNote === true || opts.template && action.openNote !== false) {
        const res = await callMetaBindHost("open", {path});
        if (!res.ok) throw new Error(res.error || `无法打开：${path}`);
    }
}

async function runMetaBindJs(
    view: EditorView,
    def: MetaBindButtonConfig,
    ctx: {isBlock: boolean; from: number; to: number; lineStart?: number; lineEnd?: number; path?: string},
    code: string,
    args: any,
): Promise<void> {
    const root = readMetaBindFrontmatter(view.state.doc.toString());
    const api = {
        x: root,
        getMetadata: (key: string) => getMetaBindTargetValue(normalizeMetaBindKey(key), {root, path: ctx.path}),
        setMetadata: (key: string, value: any) => applyMetaBindUpdate(view, normalizeMetaBindKey(key), value, ctx.path),
        open: (path: string) => callMetaBindHost("open", {path: normalizePath(String(path || ""))}),
        showMessage,
    };
    const buttonConfig = def;
    const buttonContext = {
        isInline: !ctx.isBlock,
        filePath: ctx.path || "",
        position: {lineStart: (ctx.lineStart || 0) - 1, lineEnd: (ctx.lineEnd || 0) - 1},
    };
    // 与上游 inlineJS / js 一致：按钮点击后在当前笔记上下文执行用户声明的脚本。
    // 同时把常用 API（x / getMetadata / setMetadata / open / showMessage）暴露为全局变量。
    const fn = new Function(
        "args", "buttonConfig", "buttonContext", "ctx",
        "x", "getMetadata", "setMetadata", "open", "showMessage",
        `return (async () => {\n${code}\n})();`,
    );
    await fn(
        args ?? {}, buttonConfig, buttonContext, api,
        api.x, api.getMetadata, api.setMetadata, api.open, showMessage,
    );
}

async function executeMetaBindButtonAction(
    view: EditorView,
    def: MetaBindButtonConfig,
    action: MetaBindButtonAction,
    ctx: {isBlock: boolean; from: number; to: number; lineStart?: number; lineEnd?: number; path?: string},
): Promise<void> {
    const type = String(action.type || "").trim();
    const doc = view.state.doc;
    if (type === "command") {
        const command = String(action.command ?? "").trim();
        if (!command) throw new Error("缺少命令 ID");
        const res = await callMetaBindHost("runCommand", {command});
        if (!res.ok) throw new Error(res.error || `命令执行失败：${command}`);
        return;
    }
    if (type === "updateMetadata") {
        const key = extractBindTarget(action.bindTarget);
        if (!key) throw new Error("缺少 bindTarget");
        let value = action.value;
        if (action.evaluate === true || action.evaluate === "true") {
            const root = readMetaBindFrontmatter(doc.toString());
            try {
                value = new Function("x", "getMetadata", `"use strict"; return (${String(action.value ?? "undefined")});`)(
                    root,
                    (target: string) => getMetaBindTargetValue(normalizeMetaBindKey(target), {root, path: ctx.path}),
                );
            } catch (e) {
                throw new Error(`value 表达式求值失败：${(e as Error)?.message || e}`);
            }
        }
        applyMetaBindUpdate(view, key, value, ctx.path);
        return;
    }
    if (type === "createNote") {
        await createMetaBindNote(view, action);
        return;
    }
    if (type === "templaterCreateNote") {
        await createMetaBindNote(view, action, {template: true});
        return;
    }
    if (type === "insertIntoNote") {
        const value = String(action.value ?? "");
        if (!value) return;
        const cursorLine = doc.lineAt(view.state.selection.main.head).number;
        let lineNo = resolveMetaBindLine(action.line, cursorLine, doc.lines);
        if (!Number.isFinite(lineNo) || lineNo < 1) lineNo = doc.lines + 1;
        lineNo = Math.min(lineNo, doc.lines + 1);
        if (lineNo <= doc.lines) {
            dispatchMetaBindChange(view, doc.line(lineNo).from, doc.line(lineNo).from, `${value}\n`);
        } else {
            dispatchMetaBindChange(view, doc.length, doc.length, `${doc.length && !doc.toString().endsWith("\n") ? "\n" : ""}${value}`);
        }
        return;
    }
    if (type === "replaceInNote") {
        const cursorLine = doc.lineAt(view.state.selection.main.head).number;
        const fromLine = resolveMetaBindLine(action.fromLine, cursorLine, doc.lines);
        const toLine = resolveMetaBindLine(action.toLine, cursorLine, doc.lines);
        if (!Number.isFinite(fromLine) || !Number.isFinite(toLine) || fromLine < 1 || toLine > doc.lines || fromLine > toLine) {
            throw new Error(`行号超出范围：${fromLine}-${toLine}`);
        }
        dispatchMetaBindChange(view, doc.line(fromLine).from, doc.line(toLine).to, String(action.replacement ?? ""));
        return;
    }
    if (type === "regexpReplaceInNote") {
        const pattern = String(action.regexp ?? "");
        if (!pattern) throw new Error("regexp 不能为空");
        const flags = String(action.regexpFlags ?? "g");
        const re = new RegExp(pattern, flags.includes("g") ? flags : `${flags}g`);
        const old = doc.toString();
        const next = old.replace(re, String(action.replacement ?? ""));
        if (next !== old) dispatchMetaBindChange(view, 0, doc.length, next);
        return;
    }
    if (type === "replaceSelf") {
        const replacement = String(action.replacement ?? "");
        if (ctx.isBlock && ctx.lineStart && ctx.lineEnd) {
            dispatchMetaBindChange(view, doc.line(ctx.lineStart).from, doc.line(ctx.lineEnd).to, replacement);
        } else {
            dispatchMetaBindChange(view, ctx.from, ctx.to, replacement);
        }
        return;
    }
    if (type === "open") {
        let link = String(action.link ?? "").trim();
        if (!link) throw new Error("link 不能为空");
        if (/^obsidian:\/\/open\?/i.test(link)) {
            try {
                const params = new URLSearchParams(link.slice(link.indexOf("?") + 1));
                const file = params.get("file");
                if (file) link = decodeURIComponent(file);
            } catch { /* 保持原链接 */ }
        }
        if (/^(https?:|mailto:|tel:)/i.test(link)) {
            window.open(link, "_blank");
            return;
        }
        let target = link.replace(/^\[\[|\]\]$/g, "").split("|")[0].trim();
        if (target && !/^\/data\//.test(target) && !/^[A-Za-z]:[\\/]/.test(target)) target = normalizePath(target);
        if (!target) throw new Error("link 不能为空");
        const res = await callMetaBindHost("open", {path: target});
        if (!res.ok) throw new Error(res.error || `无法打开：${target}`);
        return;
    }
    if (type === "sleep") {
        const ms = Math.max(0, Math.min(60000, Number(action.ms) || 0));
        await new Promise<void>(resolve => window.setTimeout(resolve, ms));
        return;
    }
    if (type === "input") {
        const str = String(action.str ?? "");
        const sel = view.state.selection.main;
        dispatchMetaBindChange(view, sel.from, sel.to, str, str.length);
        return;
    }
    if (type === "inlineJS") {
        await runMetaBindJs(view, def, ctx, String(action.code ?? ""), action.args);
        return;
    }
    if (type === "js") {
        const file = String(action.file ?? "").trim();
        if (!file) throw new Error("缺少脚本文件路径");
        const path = normalizePath(file);
        const code = await readTextFile(path);
        await runMetaBindJs(view, def, ctx, code, action.args);
        return;
    }
    if (type === "runTemplaterFile") {
        const file = String(action.templateFile ?? "").trim();
        if (!file) throw new Error("缺少 templateFile");
        const templatePath = normalizePath(file);
        const targetPath = ctx.path ? normalizePath(ctx.path) : "";
        if (!targetPath) throw new Error("无法确定当前笔记路径");
        const res = await callMetaBindHost("renderTemplate", {templatePath, targetPath});
        if (!res.ok) throw new Error(res.error || "模板渲染失败");
        const text = String(res.text || "");
        if (!text) return;
        const sel = view.state.selection.main;
        dispatchMetaBindChange(view, sel.from, sel.to, text, text.length);
        return;
    }
    throw new Error(`不支持的按钮动作：${type}`);
}

const META_BIND_ICON_MAP: Record<string, string> = {
    play: "▶", pause: "⏸", plus: "＋", minus: "－", trash: "🗑", "trash-2": "🗑",
    settings: "⚙", file: "📄", "file-plus": "📄", check: "✓", x: "✕", star: "★",
    heart: "♥", edit: "✎", "edit-3": "✎", link: "🔗", copy: "⧉", download: "⬇",
    upload: "⬆", refresh: "↻", "refresh-cw": "↻", clock: "◷", calendar: "▦",
    folder: "📁", search: "🔍", save: "💾", home: "🏠", book: "📖", zap: "⚡",
    send: "➤", external: "↗", "external-link": "↗", clipboard: "📋", list: "☰",
};

function metaBindIconText(icon: string): string {
    const raw = String(icon || "").trim();
    if (!raw) return "";
    const key = raw.toLowerCase().replace(/^lucide[-:/]/, "").replace(/^lucide-/, "");
    if (META_BIND_ICON_MAP[key]) return META_BIND_ICON_MAP[key];
    if (raw.length <= 2 && !/^[a-z-]+$/i.test(raw)) return raw;
    return "◆";
}

class MetaBindButtonWidget extends WidgetType {
    constructor(
        readonly buttons: {id: string; config: MetaBindButtonConfig | null}[],
        readonly ctx: {isBlock: boolean; from: number; to: number; lineStart?: number; lineEnd?: number},
        readonly path?: string,
    ) {
        super();
    }

    eq(other: MetaBindButtonWidget): boolean {
        return JSON.stringify(this.buttons) === JSON.stringify(other.buttons)
            && JSON.stringify(this.ctx) === JSON.stringify(other.ctx)
            && this.path === other.path;
    }

    ignoreEvent(): boolean {
        return false;
    }

    private buildButton(view: EditorView, entry: {id: string; config: MetaBindButtonConfig | null}): HTMLElement {
        const config = entry.config;
        if (!config) {
            const missing = document.createElement("span");
            missing.className = "syfe-mb-button syfe-mb-button--missing";
            missing.textContent = `⚠ 按钮定义缺失：${entry.id || "未命名"}`;
            missing.title = "请添加 id 匹配的 ```meta-bind-button 代码块";
            return missing;
        }
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "syfe-mb-button";
        if (config.style === "primary") btn.classList.add("b3-button", "syfe-mb-button--primary");
        else if (config.style === "destructive") btn.classList.add("b3-button", "syfe-mb-button--destructive");
        else if (config.style === "plain") btn.classList.add("b3-button", "b3-button--text", "syfe-mb-button--plain");
        else btn.classList.add("b3-button", "b3-button--outline");
        if (config.className) {
            for (const cls of config.className.split(/\s+/).filter(Boolean)) btn.classList.add(cls);
        }
        if (config.cssStyle) btn.setAttribute("style", config.cssStyle);
        if (config.backgroundImage) {
            btn.style.backgroundImage = /^url\(/i.test(config.backgroundImage) ? config.backgroundImage : `url("${config.backgroundImage}")`;
            btn.style.backgroundSize = "cover";
            btn.style.backgroundPosition = "center";
        }
        if (config.tooltip) btn.title = config.tooltip;
        btn.dataset.mbButtonId = config.id || entry.id;
        const iconText = metaBindIconText(config.icon || "");
        if (iconText) {
            const ic = document.createElement("span");
            ic.className = "syfe-mb-button__icon";
            ic.textContent = iconText;
            btn.appendChild(ic);
        }
        if (config.label || !iconText) {
            const text = document.createElement("span");
            text.className = "syfe-mb-button__label";
            text.textContent = config.label || config.id || entry.id || "Button";
            btn.appendChild(text);
        }
        btn.addEventListener("click", (ev) => {
            ev.preventDefault();
            ev.stopPropagation();
            void this.runActions(view, btn, config);
        });
        return btn;
    }

    private async runActions(view: EditorView, btn: HTMLButtonElement, config: MetaBindButtonConfig): Promise<void> {
        if (btn.disabled) return;
        btn.disabled = true;
        btn.classList.add("is-running");
        try {
            for (const action of config.actions) {
                await executeMetaBindButtonAction(view, config, action, {...this.ctx, path: this.path});
            }
        } catch (e) {
            const msg = (e as Error)?.message || String(e);
            console.warn("[syfe-metabind] 按钮动作执行失败:", e);
            showMessage(`按钮「${config.label || config.id}」执行失败：${msg}`, 4500, "error");
        } finally {
            if (btn.isConnected) {
                btn.disabled = false;
                btn.classList.remove("is-running");
            }
        }
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement(this.ctx.isBlock ? "div" : "span");
        wrap.className = `syfe-mb-btn-group${this.ctx.isBlock ? " syfe-mb-btn-group--block" : ""}`;
        wrap.contentEditable = "false";
        stopEditorEvents(wrap);
        for (const entry of this.buttons) {
            wrap.appendChild(this.buildButton(view, entry));
        }
        return wrap;
    }
}

// ===== meta-bind-embed 代码块（参考 meta-bind Embed 组件） =====
// 块内 trim 后必须且只能包含一个内部 wikilink；解析目标后只读渲染目标笔记内容，
// 嵌套 embed 最多 8 层，错误文案与参考实现保持一致。
const MAX_META_BIND_EMBED_DEPTH = 8;

interface MetaBindEmbedResolved {
    ok: boolean;
    error?: string;
    target?: string;
    path?: string;
    content?: string;
    empty?: boolean;
}

function parseMetaBindEmbedContent(content: string): MetaBindEmbedResolved {
    const lines = String(content ?? "").split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    if (!lines.length) return {ok: true, target: "", empty: true, content: ""};
    if (lines.length > 1) return {ok: false, error: "Embed may only contain one link"};
    const raw = lines[0];
    const m = /^!?\[\[([^\]]+)\]\]$/.exec(raw);
    if (!m) return {ok: false, error: `${raw} is not an internal link`};
    let inner = m[1];
    const pipe = inner.indexOf("|");
    if (pipe >= 0) inner = inner.slice(0, pipe);
    const target = inner.split("#")[0].split("^")[0].trim();
    if (!target) return {ok: false, error: `${raw} is not an internal link`};
    return {ok: true, target};
}

async function tryReadMetaBindEmbedFile(path: string): Promise<string | null> {
    try {
        const raw = await readTextFile(path);
        if (typeof raw !== "string") return null;
        if (/^\s*\{\s*"code"\s*:\s*404\b/.test(raw)) return null;
        return raw;
    } catch {
        return null;
    }
}

function metaBindEmbedCandidates(target: string, currentPath?: string): string[] {
    const clean = target.replace(/\\/g, "/").replace(/^\/+/, "");
    const looksAbsolute = /^[A-Za-z]:\//.test(clean);
    const hasExt = /\.[A-Za-z0-9]{1,8}$/.test(basename(clean));
    const rels = hasExt ? [clean] : [`${clean}.md`, `${clean}.markdown`, clean];
    const out: string[] = [];
    const add = (p: string) => {
        if (!p) return;
        const normalized = normalizePath(p);
        if (normalized && !out.includes(normalized)) out.push(normalized);
    };
    const currentDir = currentPath ? dirname(normalizePath(currentPath)) : "";
    for (const rel of rels) {
        if (looksAbsolute) {
            add(rel);
            continue;
        }
        if (currentDir) add(joinPath(currentDir, rel));
        add(rel);
        add(joinPath("/data", rel));
    }
    return out;
}

async function resolveMetaBindEmbed(content: string, currentPath: string | undefined, depth: number): Promise<MetaBindEmbedResolved> {
    if (depth > MAX_META_BIND_EMBED_DEPTH) return {ok: false, error: "Max embed depth exceeded"};
    const parsed = parseMetaBindEmbedContent(content);
    if (!parsed.ok || parsed.empty) return parsed;
    const target = parsed.target || "";
    const candidates = metaBindEmbedCandidates(target, currentPath);
    for (const candidate of candidates) {
        const text = await tryReadMetaBindEmbedFile(candidate);
        if (text !== null) return {ok: true, target, path: candidate, content: text};
    }
    return {ok: false, error: `"${target}" is not created yet`, target};
}

async function expandMetaBindEmbedsDeep(text: string, currentPath: string | undefined, depth: number): Promise<string> {
    if (depth > MAX_META_BIND_EMBED_DEPTH) return "Max embed depth exceeded";
    const lines = String(text ?? "").split(/\r?\n/);
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fence = ANY_FENCE.exec(line);
        if (!fence) { out.push(line); continue; }
        const info = line.slice(fence[0].length).trim().split(/\s+/)[0]?.toLowerCase() || "";
        if (info !== "meta-bind-embed") { out.push(line); continue; }
        const ch = fence[1][0];
        const inner: string[] = [];
        let j = i + 1;
        let closed = false;
        for (; j < lines.length; j++) {
            const close = CLOSE_FENCE.exec(lines[j]);
            if (close && close[1][0] === ch) { closed = true; break; }
            inner.push(lines[j]);
        }
        if (!closed) { out.push(line); continue; }
        const nested = await resolveMetaBindEmbed(inner.join("\n"), currentPath, depth + 1);
        if (!nested.ok) {
            out.push(nested.error || "Embed content not found");
        } else if (nested.content) {
            out.push(await expandMetaBindEmbedsDeep(nested.content, nested.path || currentPath, depth + 1));
        }
        i = j;
    }
    return out.join("\n");
}

class MetaBindEmbedWidget extends WidgetType {
    constructor(
        readonly content: string,
        readonly ctx: {from: number; to: number; lineStart?: number; lineEnd?: number},
        readonly path?: string,
    ) {
        super();
    }

    eq(other: MetaBindEmbedWidget): boolean {
        return this.content === other.content
            && this.path === other.path
            && this.ctx.from === other.ctx.from
            && this.ctx.to === other.ctx.to;
    }

    ignoreEvent(): boolean {
        return false;
    }

    toDOM(_view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-mb-embed";
        wrap.contentEditable = "false";
        wrap.dataset.mbEmbed = this.content.trim();
        wrap.dataset.mbEmbedState = "loading";
        stopEditorEvents(wrap);
        const head = document.createElement("div");
        head.className = "syfe-mb-embed__head";
        head.textContent = "meta-bind-embed";
        const body = document.createElement("div");
        body.className = "syfe-mb-embed__body";
        body.textContent = "正在读取嵌入笔记…";
        wrap.append(head, body);
        void this.render(head, body, wrap);
        return wrap;
    }

    private async render(head: HTMLElement, body: HTMLElement, wrap: HTMLElement): Promise<void> {
        try {
            const resolved = await resolveMetaBindEmbed(this.content, this.path, 1);
            if (!resolved.ok) {
                wrap.dataset.mbEmbedState = "error";
                body.innerHTML = "";
                const msg = document.createElement("span");
                msg.className = "syfe-mb-embed__message";
                msg.textContent = resolved.error || "Embed content not found";
                body.appendChild(msg);
                return;
            }
            if (resolved.target) wrap.dataset.mbEmbedTarget = resolved.target;
            if (resolved.path) wrap.dataset.mbEmbedPath = resolved.path;
            head.innerHTML = "";
            const title = document.createElement("span");
            title.className = "syfe-mb-embed__title";
            title.textContent = resolved.target ? `meta-bind-embed · [[${resolved.target}]]` : "meta-bind-embed";
            head.appendChild(title);
            if (resolved.path) {
                const openBtn = document.createElement("button");
                openBtn.type = "button";
                openBtn.className = "syfe-mb-embed__open";
                openBtn.textContent = "打开";
                openBtn.title = `打开被嵌入的笔记：${resolved.path}`;
                openBtn.addEventListener("click", (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    void callMetaBindHost("open", {path: resolved.path}).then(res => {
                        if (!res.ok) showMessage(res.error || `无法打开：${resolved.path}`, 3500, "error");
                    });
                });
                head.appendChild(openBtn);
            }
            if (resolved.empty || resolved.content === undefined) {
                wrap.dataset.mbEmbedState = "empty";
                body.innerHTML = "";
                return;
            }
            if (!resolved.content.trim()) {
                wrap.dataset.mbEmbedState = "empty";
                body.innerHTML = "";
                return;
            }
            const expanded = await expandMetaBindEmbedsDeep(resolved.content, resolved.path || this.path, 1);
            wrap.dataset.mbEmbedState = "ready";
            body.innerHTML = "";
            const pre = document.createElement("pre");
            pre.className = "syfe-mb-embed__content";
            pre.textContent = expanded;
            body.appendChild(pre);
        } catch (e) {
            wrap.dataset.mbEmbedState = "error";
            body.innerHTML = "";
            const msg = document.createElement("span");
            msg.className = "syfe-mb-embed__message";
            msg.textContent = `Embed 读取失败：${(e as Error)?.message || String(e)}`;
            body.appendChild(msg);
        }
    }
}

class MetaBindJsViewWidget extends WidgetType {
    constructor(
        readonly decl: MetaBindJsViewDeclaration,
        readonly values: Record<string, any>,
        readonly settings: MetaBindRuntimeSettings,
        readonly ctx: {isBlock: boolean; from: number; to: number; lineStart?: number; lineEnd?: number},
        readonly path?: string,
    ) {
        super();
    }

    eq(other: MetaBindJsViewWidget): boolean {
        return other.decl.raw === this.decl.raw
            && other.decl.valid === this.decl.valid
            && other.ctx.isBlock === this.ctx.isBlock
            && other.path === this.path
            && other.settings.enableJs === this.settings.enableJs
            && JSON.stringify(other.values) === JSON.stringify(this.values);
    }

    ignoreEvent(): boolean {
        return false;
    }

    private renderMessage(wrap: HTMLElement, state: "disabled" | "error" | "empty", text: string): void {
        wrap.dataset.mbJsViewState = state;
        wrap.innerHTML = "";
        if (!text) return;
        const msg = document.createElement("span");
        msg.className = "syfe-mb-js-view__message";
        msg.textContent = text;
        wrap.appendChild(msg);
    }

    private renderValue(wrap: HTMLElement, value: any): void {
        wrap.dataset.mbJsViewState = "ready";
        wrap.innerHTML = "";
        if (value === undefined || value === null) {
            wrap.dataset.mbJsViewState = "empty";
            return;
        }
        if (typeof value === "string") {
            wrap.textContent = value;
            return;
        }
        if (value instanceof Node) {
            wrap.appendChild(value);
            return;
        }
        if (typeof value === "object") {
            if (typeof (value as any).html === "string") {
                wrap.innerHTML = (value as any).html;
                return;
            }
            if (typeof (value as any).text === "string") {
                wrap.textContent = (value as any).text;
                return;
            }
            try {
                wrap.textContent = JSON.stringify(value, null, 2);
            } catch {
                wrap.textContent = String(value);
            }
            return;
        }
        wrap.textContent = String(value);
    }

    private async evaluate(view: EditorView, wrap: HTMLElement): Promise<void> {
        const root = readMetaBindFrontmatter(view.state.doc.toString());
        const bound: Record<string, any> = {};
        for (const binding of this.decl.bindings) {
            bound[binding.name] = getMetaBindTargetValue(binding.bindTarget, {root, path: this.path});
        }
        const readMetadata = (key: string) => {
            const liveRoot = readMetaBindFrontmatter(view.state.doc.toString());
            return getMetaBindTargetValue(normalizeMetaBindKey(key), {root: liveRoot, path: this.path});
        };
        const writeMetadata = (key: string, value: any) => {
            applyMetaBindUpdate(view, normalizeMetaBindKey(key), value, this.path);
            return value;
        };
        const filePath = this.path || "";
        const helpers = {
            bound,
            write: writeMetadata,
            getMetadata: readMetadata,
            setMetadata: writeMetadata,
            open: (target: string) => callMetaBindHost("open", {path: normalizePath(String(target || ""))}),
            showMessage,
            filePath,
        };
        // 与参考 Meta Bind 的 JS 视图一致：允许直接使用绑定的变量名与 bound.xxx；
        // 代码通常显式 return，同时兼容单表达式写法（无 return 时回退为表达式求值）。
        const source = this.decl.code;
        const run = async (expressionOnly: boolean): Promise<any> => {
            const body = expressionOnly ? `return (${source});` : source;
            const fn = new Function(
                "bound", "helpers",
                `const {write, getMetadata, setMetadata, open, showMessage, filePath} = helpers;\n`
                + `with (bound) {\nreturn (async () => {\n${body}\n})();\n}`,
            );
            return await fn(bound, helpers);
        };
        try {
            let result: any;
            const hasReturn = /\breturn\b/.test(source);
            if (!hasReturn) {
                try {
                    result = await run(true);
                } catch {
                    result = await run(false);
                }
            } else {
                result = await run(false);
            }
            if (!wrap.isConnected) return;
            if (this.decl.hidden) {
                // hidden 声明仍执行（便于写入元数据），但不展示返回值。
                this.renderMessage(wrap, "empty", "");
            } else {
                this.renderValue(wrap, result);
            }
            // 参考 Meta Bind 的 `save to {bindTarget}`：把 JS 返回值写回目标绑定。
            if (this.decl.writeTo && result !== undefined) {
                let saveValue: any = result;
                if (result instanceof Node) saveValue = result.textContent || "";
                else if (result && typeof result === "object") {
                    if (typeof (result as any).html === "string") saveValue = (result as any).html;
                    else if (typeof (result as any).text === "string") saveValue = (result as any).text;
                    else {
                        try {
                            saveValue = JSON.parse(JSON.stringify(result));
                        } catch {
                            saveValue = String(result);
                        }
                    }
                }
                writeMetadata(this.decl.writeTo, saveValue);
            }
        } catch (e) {
            if (this.decl.hidden) {
                this.renderMessage(wrap, "error", "");
            } else {
                this.renderMessage(wrap, "error", `JS 视图执行失败：${(e as Error)?.message || String(e)}`);
            }
            console.warn("[syfe-metabind] JS 视图执行失败:", e);
        }
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement(this.ctx.isBlock ? "div" : "span");
        wrap.className = `syfe-mb-js-view${this.ctx.isBlock ? " syfe-mb-js-view--block" : ""}`;
        wrap.dataset.mbJsView = "1";
        wrap.contentEditable = "false";
        wrap.title = this.decl.raw;
        for (const cls of this.decl.hidden ? ["is-hidden"] : []) wrap.classList.add(cls);
        stopEditorEvents(wrap);
        if (!this.decl.valid) {
            this.renderMessage(wrap, "error", `JS 视图声明错误：${this.decl.errors.join("；")}`);
            return wrap;
        }
        if (!this.settings.enableJs) {
            this.renderMessage(wrap, "disabled", "无法求值表达式：JS 视图已在插件设置中禁用（Can't evaluate expression. JS evaluation is disabled in the plugin settings.）");
            return wrap;
        }
        wrap.dataset.mbJsViewState = "loading";
        const loading = document.createElement("span");
        loading.className = "syfe-mb-js-view__message";
        loading.textContent = "执行中…";
        wrap.appendChild(loading);
        // 延后到当前 CodeMirror update 结束后再执行，JS 里调用 write()/setMetadata()
        // 才能在同步 dispatch 时不被「update in progress」拒绝。
        void Promise.resolve().then(() => this.evaluate(view, wrap));
        return wrap;
    }
}

function buildMetaBindDecorations(state: EditorView["state"], opts: MetaBindInlineOptions = {}): DecorationSet {
    const path = opts.path;
    const settings = opts.getSettings ? opts.getSettings() : resolveMetaBindRuntimeSettings();
    const decos = scanInlineMetaFields(state, opts).map(item => {
        if (item.kind === "js-view" || item.kind === "js-view-block") {
            const isBlock = item.kind === "js-view-block";
            const widget = new MetaBindJsViewWidget(item.jsView!, item.values || {}, settings, {
                isBlock,
                from: item.from,
                to: item.to,
                lineStart: item.blockLineStart,
                lineEnd: item.blockLineEnd,
            }, path);
            return Decoration.replace({widget, block: isBlock}).range(item.from, item.to);
        }
        if (item.kind === "embed-block") {
            const widget = new MetaBindEmbedWidget(item.embedContent || "", {
                from: item.from,
                to: item.to,
                lineStart: item.blockLineStart,
                lineEnd: item.blockLineEnd,
            }, path);
            return Decoration.replace({widget, block: true}).range(item.from, item.to);
        }
        if (item.kind === "button" || item.kind === "button-block") {
            const buttons = item.kind === "button-block"
                ? [{id: item.button?.id || "", config: item.button || null}]
                : (item.buttons || []);
            const widget = new MetaBindButtonWidget(buttons, {
                isBlock: item.kind === "button-block",
                from: item.from,
                to: item.to,
                lineStart: item.blockLineStart,
                lineEnd: item.blockLineEnd,
            }, path);
            return Decoration.replace({widget, block: item.kind === "button-block"}).range(item.from, item.to);
        }
        const widget = item.kind === "input"
            ? new MetaBindInputWidget(item.field!, item.value, path)
            : new MetaBindViewWidget(item.display!, item.values || {[item.display!.key]: item.value}, opts);
        return Decoration.replace({widget}).range(item.from, item.to);
    });
    return Decoration.set(decos, true);
}

class MetaBindRefreshListener {
    private dispose: () => void;

    constructor(view: EditorView) {
        const onRefresh = () => {
            try {
                view.dispatch({effects: [metaBindRefreshEffect.of(null)]});
            } catch { /* 视图销毁中忽略 */ }
        };
        window.addEventListener(META_BIND_REFRESH_EVENT, onRefresh);
        this.dispose = () => window.removeEventListener(META_BIND_REFRESH_EVENT, onRefresh);
    }

    destroy(): void {
        this.dispose();
    }
}

export function cm6MetaBindInline(opts: MetaBindInlineOptions = {}): Extension {
    const field = StateField.define<DecorationSet>({
        create: state => buildMetaBindDecorations(state, opts),
        update(value, tr) {
            if (tr.docChanged || tr.effects.some(e => e.is(metaBindRefreshEffect))) {
                return buildMetaBindDecorations(tr.state, opts);
            }
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    return [field, ViewPlugin.fromClass(MetaBindRefreshListener)];
}