// 元数据绑定（Obsidian meta-bind 的思源版）。
// 解析笔记中的内联输入字段声明 `INPUT[type:key]` 与只读展示 `VIEW[{key}][标签]`，
// 在编辑器里实时渲染为控件并写回 frontmatter。

import {splitFrontmatter} from "./heading-tools";
import {getAtPath, parseYamlSubset, setAtPath, stringifyYamlSubset} from "./nested-yaml";

export type MetaBindInputType =
    | "text"
    | "textarea"
    | "number"
    | "toggle"
    | "date"
    | "time"
    | "datetime"
    | "select"
    | "multiselect"
    | "suggester"
    | "slider"
    | "progressbar"
    | "list"
    | "url"
    | "email"
    | "password"
    | "unknown";

const SIMPLE_INPUT_TYPES: MetaBindInputType[] = [
    "text", "textarea", "number", "toggle", "date", "time", "datetime", "select", "multiselect",
    "suggester", "slider", "progressbar", "list", "url", "email", "password",
];

/** 上游 meta-bind 输入类型（含 camelCase / 内联变体）归一化到本实现的规范类型。 */
const INPUT_TYPE_ALIASES: Record<string, MetaBindInputType> = {
    textarea: "textarea",
    datepicker: "date",
    datetime: "datetime",
    inlineselect: "select",
    editor: "textarea",
    imagesuggester: "suggester",
    listsuggester: "suggester",
    inlinelistsuggester: "suggester",
    imagelistsuggester: "suggester",
    inlinelist: "list",
    multiselect: "multiselect",
    progressbar: "progressbar",
};

export interface MetaBindField {
    raw: string;
    key: string;
    type: MetaBindInputType;
    options: string[];
    min?: number;
    max?: number;
    step?: number;
    placeholder?: string;
    title?: string;
    defaultValue?: any;
    line: number;
    index: number;
}

const INPUT_RE = /INPUT\[([^\]]+)\]/g;

function unquote(s: string): string {
    const t = s.trim();
    if (t.length >= 2 && ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'")))) {
        return t.slice(1, -1);
    }
    return t;
}

/** 归一化绑定目标：支持 {key} / {this.key} / key / 嵌套点路径。 */
export function normalizeMetaBindKey(raw: string): string {
    let key = unquote(String(raw ?? "").trim());
    if (key.startsWith("{") && key.endsWith("}")) key = key.slice(1, -1).trim();
    if (/^this\./i.test(key)) key = key.slice(5);
    return key.trim();
}

export type MetaBindStorageType = "frontmatter" | "memory" | "globalMemory" | "scope";

export interface MetaBindTarget {
    raw: string;
    storageType: MetaBindStorageType;
    storagePath: string;
    propPath: string;
}

const META_BIND_SOURCE_RE = /^(frontmatter|memory|globalMemory|scope)\^(?:(.*?)#)?(.+)$/i;

/**
 * 解析绑定目标（参考 meta-bind 的 bind target 语法）：
 * - `key` / `frontmatter^key`：当前笔记 frontmatter；
 * - `memory^file.md#key`（省略文件路径时使用当前笔记）：按文件隔离的会话内存；
 * - `globalMemory^key`：全局会话内存；
 * - `scope^key`：仅在带作用域的按钮动作内有效，编辑器内读写会返回未解析。
 */
export function parseMetaBindTarget(raw: string): MetaBindTarget {
    const key = normalizeMetaBindKey(raw);
    const m = META_BIND_SOURCE_RE.exec(key);
    if (!m) return {raw: key, storageType: "frontmatter", storagePath: "", propPath: key};
    const type = m[1].toLowerCase();
    const storageType: MetaBindStorageType = type === "memory"
        ? "memory"
        : type === "globalmemory"
            ? "globalMemory"
            : type === "scope"
                ? "scope"
                : "frontmatter";
    return {
        raw: key,
        storageType,
        storagePath: String(m[2] ?? "").trim(),
        propPath: String(m[3] ?? "").trim(),
    };
}

/** 内存绑定存储（不写入 Markdown / frontmatter，随插件会话存在）。 */
const metaBindFileMemory = new Map<string, Record<string, any>>();
let metaBindGlobalMemory: Record<string, any> = {};

function normalizeMemoryPath(raw: unknown): string {
    return String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
}

function memoryStorageKey(target: MetaBindTarget, currentPath?: string): string {
    const current = normalizeMemoryPath(currentPath);
    const requested = normalizeMemoryPath(target.storagePath);
    if (current && (!requested || requested === current || current.endsWith(`/${requested}`))) return current;
    if (requested) return requested;
    if (current) return current;
    return "__default__";
}

function setMemoryStoreValue(store: Record<string, any>, propPath: string, value: any): void {
    const path = propPath.split(".").map(s => s.trim()).filter(Boolean);
    if (path.length <= 1) {
        store[propPath] = value;
        return;
    }
    try {
        const next = setAtPath(store, path, value) as Record<string, any>;
        for (const k of Object.keys(store)) delete store[k];
        Object.assign(store, next);
    } catch {
        store[propPath] = value;
    }
}

/** 清除内存绑定（插件卸载或测试隔离时使用）。 */
export function resetMetaBindMemoryStore(): void {
    metaBindFileMemory.clear();
    metaBindGlobalMemory = {};
}

/** 读取当前会话内存绑定快照（测试与诊断用）。 */
export function getMetaBindMemorySnapshot(): {files: Record<string, any>; global: Record<string, any>} {
    const files: Record<string, any> = {};
    for (const [path, store] of metaBindFileMemory) files[path] = JSON.parse(JSON.stringify(store));
    return {files, global: JSON.parse(JSON.stringify(metaBindGlobalMemory))};
}

/** 解析绑定目标并读取当前值。 */
export function getMetaBindTargetValue(
    rawKey: string,
    ctx: {root?: Record<string, any> | null; text?: string; path?: string} = {},
): any {
    const target = parseMetaBindTarget(rawKey);
    if (!target.propPath) return undefined;
    if (target.storageType === "frontmatter") {
        if (target.storagePath) return undefined;
        let root = ctx.root;
        if (root === undefined && ctx.text !== undefined) root = readMetaBindFrontmatter(ctx.text);
        return root ? getMetaBindValue(root, target.propPath) : undefined;
    }
    if (target.storageType === "memory") {
        const store = metaBindFileMemory.get(memoryStorageKey(target, ctx.path));
        return store ? getMetaBindValue(store, target.propPath) : undefined;
    }
    if (target.storageType === "globalMemory") {
        return getMetaBindValue(metaBindGlobalMemory, target.propPath);
    }
    return undefined;
}

/** 写入 memory / globalMemory 绑定目标；frontmatter 请继续走 setMetaBindValueInText。 */
export function setMetaBindMemoryTarget(
    rawKey: string,
    value: any,
    currentPath?: string,
): {ok: boolean; storageType?: MetaBindStorageType; error?: string} {
    const target = parseMetaBindTarget(rawKey);
    if (!target.propPath) return {ok: false, error: "绑定字段名不能为空"};
    if (target.storageType === "memory") {
        const storageKey = memoryStorageKey(target, currentPath);
        let store = metaBindFileMemory.get(storageKey);
        if (!store) {
            store = {};
            metaBindFileMemory.set(storageKey, store);
        }
        setMemoryStoreValue(store, target.propPath, value);
        return {ok: true, storageType: "memory"};
    }
    if (target.storageType === "globalMemory") {
        const clone = {...metaBindGlobalMemory};
        setMemoryStoreValue(clone, target.propPath, value);
        metaBindGlobalMemory = clone;
        return {ok: true, storageType: "globalMemory"};
    }
    if (target.storageType === "scope") {
        return {ok: false, error: "scope 绑定仅在按钮动作作用域内有效"};
    }
    return {ok: false, error: "不是内存绑定目标"};
}

function parseSelectOptions(inner: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let depth = 0;
    for (const ch of inner) {
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        if (ch === "," && depth === 0) {
            parts.push(cur);
            cur = "";
        } else {
            cur += ch;
        }
    }
    if (cur.trim()) parts.push(cur);
    return parts.map(part => {
        const trimmed = part.trim();
        if (/^optionquery\s*\(/i.test(trimmed)) return "";
        const m = /^option\((.*)\)$/i.exec(trimmed);
        return unquote(m ? m[1] : trimmed);
    }).filter(Boolean);
}

function splitMetaArgs(inner: string): string[] {
    const parts: string[] = [];
    let cur = "";
    let depth = 0;
    let quote = "";
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            cur += ch;
            if (ch === quote && inner[i - 1] !== "\\") quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue; }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        if (ch === "," && depth === 0) {
            parts.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    if (cur.trim()) parts.push(cur.trim());
    return parts.filter(Boolean);
}

interface ParsedMetaArgs {
    positional: string[];
    named: Record<string, string>;
}

function parseMetaArgs(inner: string): ParsedMetaArgs {
    const positional: string[] = [];
    const named: Record<string, string> = {};
    for (const part of splitMetaArgs(inner)) {
        const m = /^([A-Za-z_][\w-]*)\s*\(([\s\S]*)\)$/.exec(part);
        if (m) named[m[1].toLowerCase()] = m[2].trim();
        else positional.push(part);
    }
    return {positional, named};
}

function argNumber(parts: ParsedMetaArgs, names: string[], posIndex: number): number | undefined {
    for (const name of names) {
        const raw = parts.named[name.toLowerCase()];
        if (raw !== undefined) {
            const n = Number(unquote(raw));
            if (Number.isFinite(n)) return n;
        }
    }
    const pos = parts.positional[posIndex];
    if (pos !== undefined) {
        const n = Number(unquote(pos));
        if (Number.isFinite(n)) return n;
    }
    return undefined;
}

function parseFieldDefault(type: MetaBindInputType, raw: string): any {
    const text = unquote(raw);
    if (type === "toggle") return text === "true" || text === "1";
    if (type === "number" || type === "slider" || type === "progressbar") {
        const n = Number(text);
        return Number.isFinite(n) ? n : undefined;
    }
    if (type === "list" || type === "multiselect") {
        return parseSelectOptions(raw);
    }
    return text;
}

export function parseMetaBindFields(text: string): MetaBindField[] {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out: MetaBindField[] = [];
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fm) {
            if (fence === null) fence = fm[1][0];
            else if (fence === fm[1][0]) fence = null;
            continue;
        }
        if (fence !== null) continue;
        INPUT_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = INPUT_RE.exec(line))) {
            const body = m[1].trim();
            const colon = body.lastIndexOf(":");
            if (colon < 0) continue;
            const left = body.slice(0, colon).trim();
            const key = normalizeMetaBindKey(body.slice(colon + 1));
            if (!key) continue;
            const typeMatch = /^([A-Za-z][A-Za-z0-9_-]*)(?:\(([\s\S]*)\))?$/.exec(left);
            const rawType = (typeMatch?.[1] || "text").toLowerCase();
            const argsRaw = typeMatch?.[2] ?? "";
            const mappedType = INPUT_TYPE_ALIASES[rawType];
            let type: MetaBindInputType = "unknown";
            if (SIMPLE_INPUT_TYPES.includes(rawType as MetaBindInputType)) {
                type = rawType as MetaBindInputType;
            } else if (mappedType) {
                type = mappedType;
            }
            const field: MetaBindField = {
                raw: m[0],
                key,
                type,
                options: [],
                line: i + 1,
                index: out.length,
            };
            const parsedArgs = parseMetaArgs(argsRaw);
            if (type === "select" || type === "multiselect" || type === "suggester") {
                field.options = parseSelectOptions(argsRaw);
            } else if (type === "slider" || type === "progressbar") {
                const min = argNumber(parsedArgs, ["minValue", "min"], 0);
                const max = argNumber(parsedArgs, ["maxValue", "max"], 1);
                const step = argNumber(parsedArgs, ["stepSize", "step"], 2);
                field.min = min !== undefined ? min : 0;
                field.max = max !== undefined ? max : 100;
                field.step = step !== undefined && step > 0 ? step : 1;
            }
            if (type === "text" || type === "textarea") {
                const phRaw = parsedArgs.named["placeholder"] ?? parsedArgs.positional[0];
                if (phRaw !== undefined) field.placeholder = unquote(phRaw);
            }
            const titleRaw = parsedArgs.named["title"];
            if (titleRaw !== undefined) field.title = unquote(titleRaw);
            const defaultRaw = parsedArgs.named["defaultvalue"];
            if (defaultRaw !== undefined) {
                const parsedDefault = parseFieldDefault(type, defaultRaw);
                if (parsedDefault !== undefined) field.defaultValue = parsedDefault;
            }
            out.push(field);
        }
    }
    return out;
}

export type MetaBindViewType = "text" | "math" | "link" | "image" | "invalid";

export interface MetaBindDisplay {
    raw: string;
    key: string;
    label?: string;
    /** 模板原文（VIEW[...] 第一个方括号内的完整内容，支持多个 {key} 与字面文本）。 */
    template: string;
    /** 模板中引用的全部字段名（按出现顺序去重）。 */
    keys: string[];
    /** 视图类型：[text] / [math] / [link] / [image]；旧式 [标签] 仍按 text 处理。 */
    viewType: MetaBindViewType;
    /** 是否在第二个方括号里显式写了视图类型（而不是旧式标签）。 */
    explicitViewType: boolean;
    /** text 视图选项：renderMarkdown / hidden / class(...)。 */
    renderMarkdown: boolean;
    hidden: boolean;
    classes: string[];
    line: number;
    index: number;
}

export interface MetaBindBuildOptions {
    type: MetaBindInputType;
    key: string;
    options?: string[];
    min?: number;
    max?: number;
    step?: number;
    placeholder?: string;
    title?: string;
    defaultValue?: any;
}

export function buildMetaBindView(key: string, label?: string): string {
    const cleanKey = String(key || "").trim().replace(/[:\[\]{}]/g, "");
    if (!cleanKey) throw new Error("字段名不能为空");
    const cleanLabel = String(label || "").trim().replace(/[\[\]]/g, "");
    return cleanLabel ? `VIEW[{${cleanKey}}][${cleanLabel}]` : `VIEW[{${cleanKey}}]`;
}

const VIEW_RE = /VIEW\[([^\]]+)\](?:\[([^\]]*)\])?/g;
const VIEW_SPEC_RE = /^(text|math|link|image|invalid)(?:\((.*)\))?$/i;

function splitViewSpecArgs(raw: string): string[] {
    const out: string[] = [];
    let depth = 0;
    let quote = "";
    let buf = "";
    for (const ch of String(raw || "")) {
        if (quote) {
            buf += ch;
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") { quote = ch; buf += ch; continue; }
        if (ch === "(") { depth++; buf += ch; continue; }
        if (ch === ")") { depth = Math.max(0, depth - 1); buf += ch; continue; }
        if (ch === "," && depth === 0) { out.push(buf.trim()); buf = ""; continue; }
        buf += ch;
    }
    if (buf.trim()) out.push(buf.trim());
    return out;
}

function parseBoolOption(raw: string | undefined): boolean {
    if (raw === undefined) return true;
    const v = raw.trim().toLowerCase().replace(/^["']|["']$/g, "");
    return !(v === "false" || v === "0" || v === "off" || v === "no");
}

function sanitizeViewClasses(raw: string): string[] {
    return String(raw || "").split(/[\s,]+/).map(s => s.trim()).filter(s => /^[A-Za-z_][\w-]{0,48}$/.test(s));
}

function parseViewSpec(spec: string | undefined): {viewType: MetaBindViewType; renderMarkdown: boolean; hidden: boolean; classes: string[]; label?: string} {
    const raw = String(spec ?? "").trim();
    const m = VIEW_SPEC_RE.exec(raw);
    if (!m) {
        const label = raw ? unquote(raw) : undefined;
        return {viewType: "invalid", renderMarkdown: false, hidden: false, classes: [], label};
    }
    const viewType = m[1].toLowerCase() as MetaBindViewType;
    let renderMarkdown = false;
    let hidden = false;
    const classes: string[] = [];
    for (const arg of splitViewSpecArgs(m[2] || "")) {
        const opt = /^([A-Za-z][\w-]*)(?:\((.*)\))?$/.exec(arg);
        if (!opt) continue;
        const name = opt[1].toLowerCase();
        const value = opt[2];
        if (name === "rendermarkdown") renderMarkdown = parseBoolOption(value);
        else if (name === "hidden") hidden = parseBoolOption(value);
        else if (name === "class") classes.push(...sanitizeViewClasses(value || ""));
    }
    return {viewType, renderMarkdown, hidden, classes};
}

/** 解析模板里的 {key} 列表；无花括号时把整个 inner 当作单一字段名（兼容 VIEW[key]）。 */
export function extractMetaBindTemplateKeys(template: string): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const raw = String(template ?? "");
    for (const m of raw.matchAll(/\{([^{}]+)\}/g)) {
        const key = normalizeMetaBindKey(m[1]);
        if (!key || seen.has(key)) continue;
        seen.add(key);
        out.push(key);
    }
    if (!out.length) {
        const key = normalizeMetaBindKey(raw);
        if (key) out.push(key);
    }
    return out;
}

/** 解析笔记里的只读展示声明 `VIEW[{key}]` / `VIEW[{key}][标签]` / `VIEW[模板 {a}+{b}][text(renderMarkdown)]`。 */
export function parseMetaBindDisplays(text: string): MetaBindDisplay[] {
    const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out: MetaBindDisplay[] = [];
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = /^\s{0,3}(`{3,}|~{3,})/.exec(line);
        if (fm) {
            if (fence === null) fence = fm[1][0];
            else if (fence === fm[1][0]) fence = null;
            continue;
        }
        if (fence !== null) continue;
        VIEW_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = VIEW_RE.exec(line))) {
            const inner = m[1].trim();
            const keys = extractMetaBindTemplateKeys(inner);
            if (!keys.length) continue;
            const spec = parseViewSpec(m[2]);
            // 旧式 VIEW[{key}][标签]：只写标签文本，不写类型时仍按 text 视图 + 标签展示。
            const hasTypedSpec = VIEW_SPEC_RE.test(String(m[2] ?? "").trim());
            const viewType: MetaBindViewType = hasTypedSpec ? spec.viewType : "text";
            const label = hasTypedSpec ? undefined : spec.label;
            out.push({
                raw: m[0],
                key: keys[0],
                label,
                template: inner,
                keys,
                viewType,
                explicitViewType: hasTypedSpec,
                renderMarkdown: hasTypedSpec ? spec.renderMarkdown : false,
                hidden: hasTypedSpec ? spec.hidden : false,
                classes: hasTypedSpec ? spec.classes : [],
                line: i + 1,
                index: out.length,
            });
        }
    }
    return out;
}

function metaBindValueToText(value: any, numeric = false): string {
    if (value === undefined || value === null || value === "") return numeric ? "NaN" : "—";
    if (Array.isArray(value)) return numeric ? "NaN" : value.map(v => metaBindValueToText(v)).join(", ");
    if (typeof value === "boolean") return numeric ? (value ? "1" : "0") : (value ? "✓" : "✗");
    if (typeof value === "object") return numeric ? "NaN" : JSON.stringify(value);
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NaN";
    const s = String(value);
    return numeric ? (s.trim() === "" ? "NaN" : s.trim()) : s;
}

export function interpolateMetaBindTemplate(template: string, values: Record<string, any>, numeric = false): string {
    const raw = String(template ?? "");
    if (!/\{[^{}]+\}/.test(raw)) {
        const key = normalizeMetaBindKey(raw);
        return metaBindValueToText(values[key], numeric);
    }
    return raw.replace(/\{([^{}]+)\}/g, (_m, k) => metaBindValueToText(values[normalizeMetaBindKey(k)], numeric));
}

/** 安全算术求值（不使用 eval）：支持 + - * / % ^、括号、pi/e 与常用函数。 */
export function evaluateMetaBindMath(expression: string): number | null {
    const src = String(expression ?? "").trim();
    if (!src || src.length > 2000) return null;
    const tokens: Array<{type: "num" | "id" | "op"; value: string}> = [];
    let i = 0;
    while (i < src.length) {
        const ch = src[i];
        if (/\s/.test(ch)) { i++; continue; }
        if (/[0-9.]/.test(ch)) {
            const m = /^(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(src.slice(i));
            if (!m) return null;
            tokens.push({type: "num", value: m[0]});
            i += m[0].length;
            continue;
        }
        if (/[A-Za-z_]/.test(ch)) {
            const m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(src.slice(i));
            if (!m) return null;
            tokens.push({type: "id", value: m[0].toLowerCase()});
            i += m[0].length;
            continue;
        }
        if ("+-*/%^(),".includes(ch)) {
            tokens.push({type: "op", value: ch});
            i++;
            continue;
        }
        return null;
    }
    const roundWithDigits = (x: number, digits = 0): number => {
        const d = Math.max(0, Math.min(15, Math.trunc(Number(digits) || 0)));
        const f = Math.pow(10, d);
        return Math.round((x + Number.EPSILON) * f) / f;
    };
    const functions: Record<string, (...args: number[]) => number> = {
        abs: Math.abs, round: roundWithDigits, floor: Math.floor, ceil: Math.ceil,
        sqrt: Math.sqrt, min: Math.min, max: Math.max, pow: Math.pow,
        log: (x: number, base?: number) => base === undefined ? Math.log10(x) : Math.log(x) / Math.log(base),
        ln: Math.log, sin: Math.sin, cos: Math.cos, tan: Math.tan,
    };
    const constants: Record<string, number> = {pi: Math.PI, e: Math.E};
    let pos = 0;
    const peek = () => tokens[pos];
    const isOp = (v: string) => peek()?.type === "op" && peek().value === v;
    const eat = (v: string) => { if (!isOp(v)) throw new Error("expected " + v); pos++; };
    const parsePrimary = (): number => {
        const tok = tokens[pos++];
        if (!tok) throw new Error("eof");
        if (tok.type === "num") return Number(tok.value);
        if (tok.type === "id") {
            if (tok.value in constants) return constants[tok.value];
            const fn = functions[tok.value];
            if (!fn) throw new Error("unknown id");
            eat("(");
            const args: number[] = [];
            if (!isOp(")")) {
                args.push(parseExpression());
                while (isOp(",")) { pos++; args.push(parseExpression()); }
            }
            eat(")");
            return fn(...args);
        }
        if (tok.value === "(") {
            const v = parseExpression();
            eat(")");
            return v;
        }
        throw new Error("unexpected token");
    };
    const parseUnary = (): number => {
        if (isOp("-")) { pos++; return -parseUnary(); }
        if (isOp("+")) { pos++; return parseUnary(); }
        return parsePrimary();
    };
    const parsePower = (): number => {
        const base = parseUnary();
        if (isOp("^")) { pos++; return Math.pow(base, parsePower()); }
        return base;
    };
    const parseTerm = (): number => {
        let v = parsePower();
        while (isOp("*") || isOp("/") || isOp("%")) {
            const op = tokens[pos++].value;
            const r = parsePower();
            v = op === "*" ? v * r : op === "/" ? v / r : v % r;
        }
        return v;
    };
    const parseExpression = (): number => {
        let v = parseTerm();
        while (isOp("+") || isOp("-")) {
            const op = tokens[pos++].value;
            const r = parseTerm();
            v = op === "+" ? v + r : v - r;
        }
        return v;
    };
    try {
        const v = parseExpression();
        if (pos !== tokens.length || !Number.isFinite(v)) return null;
        return v;
    } catch {
        return null;
    }
}

export interface MetaBindDisplayResult {
    ok: boolean;
    viewType: MetaBindViewType;
    text: string;
    label?: string;
    showLabel: boolean;
    href?: string;
    linkIsUrl?: boolean;
    imageSrc?: string;
    classes: string[];
    hidden: boolean;
    renderMarkdown: boolean;
}

function formatMathNumber(n: number): string {
    if (Object.is(n, -0) || Math.abs(n) < 1e-12) return "0";
    if (Number.isInteger(n)) return String(n);
    return String(parseFloat(n.toFixed(10)));
}

/** 计算 VIEW 展示结果（模板插值 + 类型渲染），同时供 CM6 与元数据对话框复用。 */
export interface MetaBindFormatOptions {
    /** 参考 meta-bind viewFieldDisplayNullAsEmpty：空值渲染为空字符串而不是占位符。 */
    nullAsEmpty?: boolean;
}

function metaBindTemplateValue(value: any, numeric: boolean, nullAsEmpty: boolean): string {
    if ((value === undefined || value === null) && !numeric && nullAsEmpty) return "";
    return metaBindValueToText(value, numeric);
}

export function formatMetaBindDisplay(display: MetaBindDisplay, values: Record<string, any>, opts: MetaBindFormatOptions = {}): MetaBindDisplayResult {
    const nullAsEmpty = opts.nullAsEmpty === true;
    const interpolate = (template: string, numeric = false): string => {
        const raw = String(template ?? "");
        if (!/\{[^{}]+\}/.test(raw)) {
            const key = normalizeMetaBindKey(raw);
            return metaBindTemplateValue(values[key], numeric, nullAsEmpty);
        }
        return raw.replace(/\{([^{}]+)\}/g, (_m, k) => {
            const key = normalizeMetaBindKey(k);
            const val = values[key];
            if (val === undefined || val === null) return nullAsEmpty && !numeric ? "" : metaBindValueToText(val, numeric);
            return metaBindValueToText(val, numeric);
        });
    };
    const singleKeyTemplate = display.template.replace(/\s+/g, "") === `{${display.key}}`;
    const showLabel = display.viewType === "text" && singleKeyTemplate
        && (!!display.label || !display.explicitViewType);
    const base = {
        viewType: display.viewType,
        showLabel,
        label: display.label,
        classes: display.classes,
        hidden: display.hidden,
        renderMarkdown: display.renderMarkdown,
        ok: true,
        text: "",
    };
    if (display.viewType === "math") {
        const expr = interpolate(display.template, true);
        const n = evaluateMetaBindMath(expr);
        return n === null
            ? {...base, ok: false, text: nullAsEmpty ? "" : "—"}
            : {...base, text: formatMathNumber(n)};
    }
    if (display.viewType === "link") {
        const text = interpolate(display.template);
        let raw = singleKeyTemplate
            ? (nullAsEmpty && (values[display.key] === undefined || values[display.key] === null) ? "" : metaBindValueToText(values[display.key]))
            : text;
        let label = text;
        const wiki = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(raw.trim());
        if (wiki) { raw = wiki[1].trim(); label = wiki[2]?.trim() || raw; }
        const md = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(raw.trim());
        if (md) { label = md[1]; raw = md[2]; }
        const isEmpty = raw === "—" || raw === "";
        const isUrl = /^(https?:|mailto:|siyuan:|obsidian:)/i.test(raw);
        return isEmpty
            ? {...base, ok: false, text: nullAsEmpty ? "" : "—"}
            : {...base, text: label === "—" ? raw : label, href: raw, linkIsUrl: isUrl};
    }
    if (display.viewType === "image") {
        const raw = singleKeyTemplate
            ? (nullAsEmpty && (values[display.key] === undefined || values[display.key] === null) ? "" : metaBindValueToText(values[display.key]))
            : interpolate(display.template);
        if (!raw || raw === "—") return {...base, ok: false, text: nullAsEmpty ? "" : "—"};
        const src = /^(https?:|data:|blob:|file:|\/)/i.test(raw) ? raw : raw.replace(/^\.?\//, "");
        return {...base, text: raw, imageSrc: src};
    }
    const text = interpolate(display.template);
    return {...base, text};
}

export function buildMetaBindInput(options: MetaBindBuildOptions): string {
    const key = String(options.key || "").trim().replace(/[:\[\]]/g, "");
    if (!key) throw new Error("字段名不能为空");
    if (options.type === "select" || options.type === "multiselect" || options.type === "suggester") {
        const opts = (options.options || []).map(o => o.trim()).filter(Boolean);
        if (!opts.length) throw new Error(`${options.type} 至少需要一个选项`);
        return `INPUT[${options.type}(${opts.join(", ")}):${key}]`;
    }
    if (options.type === "slider") {
        const min = Number.isFinite(options.min) ? options.min : 0;
        const max = Number.isFinite(options.max) ? options.max : 100;
        const step = Number.isFinite(options.step) && (options.step as number) > 0 ? options.step : 1;
        return `INPUT[slider(${min}, ${max}, ${step}):${key}]`;
    }
    if (options.type === "progressbar") {
        const min = Number.isFinite(options.min) ? options.min : 0;
        const max = Number.isFinite(options.max) ? options.max : 100;
        const step = Number.isFinite(options.step) && (options.step as number) > 0 ? options.step : 1;
        return `INPUT[progressBar(minValue(${min}), maxValue(${max}), stepSize(${step})):${key}]`;
    }
    const ph = options.placeholder ? String(options.placeholder).replace(/[()]/g, "") : "";
    if ((options.type === "text" || options.type === "textarea") && ph) {
        return `INPUT[${options.type}(placeholder(${ph})):${key}]`;
    }
    const type = ["text", "textarea", "number", "toggle", "date", "time", "datetime", "list", "url", "email", "password"].includes(options.type) ? options.type : "text";
    return `INPUT[${type}:${key}]`;
}

export type MetaBindButtonStyle = "default" | "primary" | "destructive" | "plain";

export interface MetaBindButtonAction {
    type: string;
    [key: string]: any;
}

export interface MetaBindButtonConfig {
    id: string;
    label: string;
    icon?: string;
    style: MetaBindButtonStyle;
    className?: string;
    cssStyle?: string;
    backgroundImage?: string;
    tooltip?: string;
    hidden: boolean;
    actions: MetaBindButtonAction[];
}

/** 把 YAML 块标量（code: | / |- / >）折叠成单行 JSON 字符串，供 parseYamlSubset 解析。 */
function foldMetaBindBlockScalars(text: string): string {
    const lines = text.split(/\r?\n/);
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*(?:-\s+)?[A-Za-z0-9_.-]+):\s*([|>])[-+]?\s*$/.exec(lines[i]);
        if (!m) { out.push(lines[i]); continue; }
        const baseIndent = (lines[i].match(/^ */) || [""])[0].length;
        const block: string[] = [];
        let minIndent = Infinity;
        let j = i + 1;
        while (j < lines.length) {
            const raw = lines[j];
            if (!raw.trim()) { block.push(raw); j++; continue; }
            const ind = (raw.match(/^ */) || [""])[0].length;
            if (ind <= baseIndent) break;
            minIndent = Math.min(minIndent, ind);
            block.push(raw);
            j++;
        }
        while (block.length && !block[block.length - 1].trim()) block.pop();
        const content = block.map(line => line.slice(Math.min(minIndent === Infinity ? 0 : minIndent, line.length))).join("\n");
        out.push(`${m[1]}: ${JSON.stringify(content)}`);
        i = j - 1;
    }
    return out.join("\n");
}

/** 解析 ```meta-bind-button 代码块里的 YAML 按钮声明。 */
export function parseMetaBindButtonConfig(yamlText: string): MetaBindButtonConfig | null {
    const text = String(yamlText ?? "").trim();
    if (!text) return null;
    let raw: any;
    try {
        const parsed = parseYamlSubset(foldMetaBindBlockScalars(text));
        if (!parsed.ok) return null;
        raw = parsed.value;
    } catch {
        return null;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const rawActions: any[] = [];
    if (raw.action && typeof raw.action === "object") rawActions.push(raw.action);
    if (Array.isArray(raw.actions)) {
        for (const action of raw.actions) {
            if (action && typeof action === "object") rawActions.push(action);
        }
    }
    const actions: MetaBindButtonAction[] = rawActions
        .map(action => ({...action, type: String(action.type ?? "").trim()}))
        .filter(action => !!action.type);
    const styleRaw = String(raw.style ?? "default").toLowerCase();
    const style: MetaBindButtonStyle = styleRaw === "primary" || styleRaw === "destructive" || styleRaw === "plain"
        ? styleRaw
        : "default";
    return {
        id: String(raw.id ?? "").trim(),
        label: String(raw.label ?? "Button"),
        icon: raw.icon != null ? String(raw.icon) : "",
        style,
        className: raw.class != null ? String(raw.class) : "",
        cssStyle: raw.cssStyle != null ? String(raw.cssStyle) : "",
        backgroundImage: raw.backgroundImage != null ? String(raw.backgroundImage) : "",
        tooltip: raw.tooltip != null ? String(raw.tooltip) : "",
        hidden: raw.hidden === true || raw.hidden === "true",
        actions,
    };
}

export interface MetaBindButtonBuildOptions {
    id: string;
    label?: string;
    style?: MetaBindButtonStyle;
    action?: string;
    arg?: string;
    value?: string;
    folderPath?: string;
    fileName?: string;
}

/** 生成可直接粘进笔记的 ```meta-bind-button 声明块。 */
export function buildMetaBindButtonYaml(options: MetaBindButtonBuildOptions): string {
    const id = String(options.id || "").trim().replace(/[\[\],\s]/g, "-") || "my-button";
    const label = String(options.label || "").trim() || "按钮";
    const style = options.style || "default";
    const q = (v: any) => JSON.stringify(String(v ?? ""));
    const lines = [
        "```meta-bind-button",
        `id: ${q(id)}`,
        `label: ${q(label)}`,
        `style: ${q(style)}`,
        "actions:",
    ];
    const action = String(options.action || "command").trim() || "command";
    const arg = String(options.arg ?? "").trim();
    const value = String(options.value ?? "");
    if (action === "command") {
        lines.push("  - type: command", `    command: ${q(arg || "openQuickAdd")}`);
    } else if (action === "updateMetadata") {
        const bindTarget = arg ? (arg.startsWith("{") ? arg : `{${arg}}`) : "{status}";
        let parsedValue: any = value;
        const trimmed = value.trim();
        if (/^(true|false)$/i.test(trimmed)) parsedValue = trimmed.toLowerCase() === "true";
        else if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) parsedValue = Number(trimmed);
        else if (/^[\[{].*[\]}]$/.test(trimmed)) {
            try { parsedValue = JSON.parse(trimmed); } catch { parsedValue = value; }
        }
        lines.push(
            "  - type: updateMetadata",
            `    bindTarget: ${q(bindTarget)}`,
            "    evaluate: false",
            `    value: ${typeof parsedValue === "string" ? q(parsedValue) : JSON.stringify(parsedValue)}`,
        );
    } else if (action === "insertIntoNote") {
        const lineNo = Number(arg) || 0;
        lines.push("  - type: insertIntoNote", `    line: ${lineNo}`, `    value: ${q(value || "追加的文本")}`);
    } else if (action === "replaceInNote") {
        const [fromRaw, toRaw] = arg.split(/[,，]/).map(s => Number(s.trim()));
        lines.push(
            "  - type: replaceInNote",
            `    fromLine: ${Number.isFinite(fromRaw) ? fromRaw : 1}`,
            `    toLine: ${Number.isFinite(toRaw) ? toRaw : (Number.isFinite(fromRaw) ? fromRaw : 1)}`,
            `    replacement: ${q(value || "替换文本")}`,
        );
    } else if (action === "open") {
        lines.push("  - type: open", `    link: ${q(arg || "https://example.com")}`);
    } else if (action === "createNote") {
        const fileName = arg || "Untitled";
        lines.push(
            "  - type: createNote",
            `    folderPath: ${q(options.folderPath || "/")}`,
            `    fileName: ${q(fileName)}`,
            "    openNote: true",
            "    openIfAlreadyExists: false",
        );
    } else if (action === "replaceSelf") {
        lines.push("  - type: replaceSelf", `    replacement: ${q(arg || value || "已执行")}`);
    } else if (action === "inlineJS") {
        lines.push("  - type: inlineJS", `    code: ${q(value || "console.log('Hello')")}`);
    } else {
        lines.push(`  - type: ${q(action)}`);
        if (value) lines.push(`    value: ${q(value)}`);
    }
    lines.push("```", "", `\`BUTTON[${id}]\``);
    return lines.join("\n");
}

function normalizeStringList(raw: any): string[] {
    if (Array.isArray(raw)) return raw.map(item => String(item ?? "").trim()).filter(Boolean);
    if (typeof raw === "string") {
        const text = raw.trim();
        if (!text) return [];
        if (text.startsWith("[") && text.endsWith("]")) {
            return text.slice(1, -1).split(/[,，]/).map(item => item.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        }
        return text.split(/[,，\n]/).map(item => item.trim()).filter(Boolean);
    }
    return [];
}

export function defaultValueForField(field: MetaBindField): any {
    if (field.defaultValue !== undefined && field.defaultValue !== null && field.defaultValue !== "") {
        if (field.type === "multiselect") {
            const allowed = new Set(field.options);
            return normalizeStringList(field.defaultValue).filter(item => allowed.has(item));
        }
        if (field.type === "list") return normalizeStringList(field.defaultValue);
        if (field.type === "toggle") return field.defaultValue === true || field.defaultValue === "true";
        if (field.type === "slider" || field.type === "progressbar") {
            return clampRange(Number(field.defaultValue), field, field.min ?? 0);
        }
        return field.defaultValue;
    }
    switch (field.type) {
        case "toggle": return false;
        case "number":
        case "progressbar": return field.min ?? 0;
        case "slider": return field.min ?? 0;
        case "date": return "";
        case "time": return "";
        case "datetime": return "";
        case "select": return field.options[0] ?? "";
        case "multiselect": return [];
        case "list": return [];
        default: return "";
    }
}

function clampRange(n: number, field: MetaBindField, fallback: any): number {
    let value = Number.isFinite(n) ? n : Number(fallback);
    if (!Number.isFinite(value)) value = field.min ?? 0;
    const min = field.min ?? 0;
    const max = field.max ?? 100;
    const lo = Math.min(min, max);
    const hi = Math.max(min, max);
    return Math.min(hi, Math.max(lo, value));
}

export function coerceFieldValue(field: MetaBindField, raw: any): any {
    if (field.type === "toggle") return raw === true || raw === "true";
    if (field.type === "number") {
        const n = Number(raw);
        return Number.isFinite(n) ? n : defaultValueForField(field);
    }
    if (field.type === "slider" || field.type === "progressbar") {
        return clampRange(Number(raw), field, defaultValueForField(field));
    }
    if (field.type === "select") return field.options.includes(String(raw)) ? String(raw) : (field.options[0] ?? "");
    if (field.type === "suggester" || field.type === "url" || field.type === "email" || field.type === "password") {
        return String(raw ?? "").trim();
    }
    if (field.type === "date") {
        const text = String(raw ?? "").trim();
        return /^\d{4}-\d{2}-\d{2}$/.test(text) ? text : "";
    }
    if (field.type === "time") {
        const text = String(raw ?? "").trim();
        return /^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(text) ? text : "";
    }
    if (field.type === "datetime") {
        const text = String(raw ?? "").trim().replace(" ", "T");
        return /^\d{4}-\d{2}-\d{2}T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(text) ? text : "";
    }
    if (field.type === "multiselect") {
        const list = normalizeStringList(raw);
        const allowed = new Set(field.options);
        return Array.from(new Set(list.filter(item => allowed.has(item))));
    }
    if (field.type === "list") return Array.from(new Set(normalizeStringList(raw)));
    return String(raw ?? "");
}

function metaBindKeyPath(key: string): string[] {
    return normalizeMetaBindKey(key).split(".").map(s => s.trim()).filter(Boolean);
}

/** 读取笔记 frontmatter 根对象（解析失败返回空对象）。 */
export function readMetaBindFrontmatter(text: string): Record<string, any> {
    const sm = splitFrontmatter(String(text ?? ""));
    if (!sm.raw) return {};
    const lines = sm.raw.split(/\r?\n/);
    const raw = lines.slice(1, Math.max(1, lines.length - 1)).join("\n");
    const parsed = parseYamlSubset(raw);
    return parsed.ok ? parsed.value : {};
}

/** 按绑定 key 读取属性值；点路径支持嵌套，例外：若顶层存在带点的同名键优先。 */
export function getMetaBindValue(root: Record<string, any> | null | undefined, key: string): any {
    if (!root) return undefined;
    const norm = normalizeMetaBindKey(key);
    if (!norm) return undefined;
    if (Object.prototype.hasOwnProperty.call(root, norm)) return root[norm];
    const path = norm.split(".").map(s => s.trim()).filter(Boolean);
    if (path.length <= 1) return root[norm];
    return getAtPath(root, path);
}

/** 把绑定 key 的值写入 Markdown 文本的 frontmatter，保留正文与原有键顺序。 */
export function setMetaBindValueInText(text: string, key: string, value: any): {text: string; ok: boolean; error?: string} {
    const source = String(text ?? "");
    const norm = normalizeMetaBindKey(key);
    if (!norm) return {text: source, ok: false, error: "字段名不能为空"};
    const sm = splitFrontmatter(source);
    let root: Record<string, any> = {};
    if (sm.raw) {
        const lines = sm.raw.split(/\r?\n/);
        const raw = lines.slice(1, Math.max(1, lines.length - 1)).join("\n");
        const parsed = parseYamlSubset(raw);
        if (!parsed.ok) return {text: source, ok: false, error: parsed.error};
        root = parsed.value;
    }
    const path = norm.split(".").map(s => s.trim()).filter(Boolean);
    let nextRoot: Record<string, any>;
    if (path.length <= 1 || Object.prototype.hasOwnProperty.call(root, norm)) {
        nextRoot = {...root, [path.length <= 1 ? norm : norm]: value};
    } else {
        try {
            nextRoot = setAtPath(root, path, value) as Record<string, any>;
        } catch {
            nextRoot = {...root, [norm]: value};
        }
    }
    const yaml = stringifyYamlSubset(nextRoot);
    const rawBlock = `---\n${yaml}\n---`;
    let nextText: string;
    if (sm.raw) {
        nextText = `${rawBlock}\n${sm.body}`;
    } else {
        nextText = `${rawBlock}\n${source}`;
    }
    return {text: nextText, ok: true};
}

// ===== Meta Bind 运行设置（参考 meta-bind enableJs / viewFieldDisplayNullAsEmpty / excludedFolders） =====

export interface MetaBindRuntimeSettings {
    /** 是否允许执行 JS 视图（meta-bind-js-view 代码块 / 内联 JS_VIEW[...]）。 */
    enableJs: boolean;
    /** VIEW 读取到 null/undefined 时显示为空字符串而不是占位符。 */
    viewFieldDisplayNullAsEmpty: boolean;
    /** 跳过渲染的文件夹名称/路径（默认 templates）。 */
    excludedFolders: string[];
}

export const DEFAULT_META_BIND_EXCLUDED_FOLDERS = ["templates"];

export function normalizeMetaBindExcludedFolders(raw: unknown): string[] {
    let list: string[] = [];
    if (Array.isArray(raw)) {
        list = raw.map(item => String(item ?? "").trim());
    } else if (typeof raw === "string") {
        const text = raw.trim();
        if (text.startsWith("[") && text.endsWith("]")) {
            try {
                const parsed = JSON.parse(text);
                if (Array.isArray(parsed)) list = parsed.map(item => String(item ?? "").trim());
                else list = text.slice(1, -1).split(/[,，]/).map(item => item.trim().replace(/^["']|["']$/g, ""));
            } catch {
                list = text.slice(1, -1).split(/[,，]/).map(item => item.trim().replace(/^["']|["']$/g, ""));
            }
        } else {
            list = text.split(/[,，\n]/).map(item => item.trim());
        }
    }
    const out: string[] = [];
    for (const item of list) {
        const normalized = item.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").trim();
        if (!normalized || out.includes(normalized)) continue;
        out.push(normalized);
    }
    return out;
}

export function resolveMetaBindRuntimeSettings(config: any = {}): MetaBindRuntimeSettings {
    const cfg = config && typeof config === "object" ? config : {};
    const excludedRaw = cfg.metaBindExcludedFolders;
    const excludedFolders = excludedRaw === undefined || excludedRaw === null || excludedRaw === ""
        ? DEFAULT_META_BIND_EXCLUDED_FOLDERS.slice()
        : normalizeMetaBindExcludedFolders(excludedRaw);
    return {
        enableJs: cfg.metaBindEnableJs === true,
        viewFieldDisplayNullAsEmpty: cfg.metaBindViewDisplayNullAsEmpty === true,
        excludedFolders,
    };
}

export function isMetaBindExcludedPath(path: string | undefined, folders: string[]): boolean {
    if (!path || !folders.length) return false;
    const norm = String(path).replace(/\\/g, "/").replace(/^\/+/, "").toLowerCase();
    for (const folder of folders) {
        const clean = folder.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "").toLowerCase();
        if (!clean) continue;
        if (norm === clean || norm.startsWith(`${clean}/`) || norm.includes(`/${clean}/`)) return true;
    }
    return false;
}

// ===== Meta Bind JS 视图（参考 meta-bind JS_VIEW / meta-bind-js-view） =====

export interface MetaBindJsBinding {
    bindTarget: string;
    name: string;
}

export interface MetaBindJsViewDeclaration {
    raw: string;
    bindings: MetaBindJsBinding[];
    writeTo?: string;
    hidden: boolean;
    code: string;
    valid: boolean;
    errors: string[];
}

/**
 * 解析 JS 视图声明：
 *   `{frontmatter^name} as name {frontmatter^count} as count save to {frontmatter^out} hidden --- return ...`
 * 也可直接作为 ```meta-bind-js-view 代码块内容（一行或多行绑定，`---` 后为 JS）。
 */
export function parseMetaBindJsView(raw: string): MetaBindJsViewDeclaration {
    const text = String(raw ?? "").replace(/\r\n?/g, "\n").trim();
    const out: MetaBindJsViewDeclaration = {
        raw: text,
        bindings: [],
        hidden: false,
        code: "",
        valid: false,
        errors: [],
    };
    const delimiter = /(^|\s)---(?=\s|$)/.exec(text);
    if (!delimiter) {
        out.errors.push("JS 视图声明缺少 --- 与 JS 代码");
        return out;
    }
    const header = text.slice(0, delimiter.index + delimiter[1].length).trim();
    out.code = text.slice(delimiter.index + delimiter[0].length).trim();
    let residual = header;

    const saveMatch = /\bsave\s+to\s*\{([^{}]+)\}/i.exec(residual);
    if (saveMatch) {
        const target = saveMatch[1].trim();
        if (target) out.writeTo = target;
        residual = residual.replace(saveMatch[0], " ");
    }
    const bindingRe = /\{([^{}]+)\}\s*(?:and\s+children\s+)?as\s+([A-Za-z_$][\w$]*)/g;
    let match: RegExpExecArray | null;
    const names = new Set<string>();
    while ((match = bindingRe.exec(residual))) {
        const bindTarget = match[1].trim();
        const name = match[2].trim();
        if (!bindTarget) {
            out.errors.push(`绑定 ${name} 缺少绑定目标`);
            continue;
        }
        if (!/^[A-Za-z_$][\w$]*$/.test(name)) {
            out.errors.push(`非法变量名：${name}`);
            continue;
        }
        if (names.has(name)) {
            out.errors.push(`重复的绑定变量名：${name}`);
            continue;
        }
        names.add(name);
        out.bindings.push({bindTarget, name});
    }
    residual = residual.replace(bindingRe, " ");
    // hidden 是绑定之后的独立关键字；先移除绑定，避免变量名 hidden 被误判。
    if (/^\s*hidden\s*$/i.test(residual)) {
        out.hidden = true;
        residual = "";
    } else if (/\bhidden\b/i.test(residual)) {
        out.hidden = true;
        residual = residual.replace(/\bhidden\b/gi, " ");
    }
    residual = residual.replace(/\s+/g, " ").trim();
    if (residual) out.errors.push(`无法解析 JS 视图声明：${residual}`);
    if (!out.code) out.errors.push("JS 视图缺少可执行代码");
    out.valid = out.errors.length === 0;
    return out;
}