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
    | "list"
    | "url"
    | "email"
    | "password"
    | "unknown";

const SIMPLE_INPUT_TYPES: MetaBindInputType[] = [
    "text", "textarea", "number", "toggle", "date", "time", "datetime", "select", "multiselect",
    "suggester", "slider", "list", "url", "email", "password",
];

export interface MetaBindField {
    raw: string;
    key: string;
    type: MetaBindInputType;
    options: string[];
    min?: number;
    max?: number;
    step?: number;
    placeholder?: string;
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
        const m = /^option\((.*)\)$/.exec(trimmed);
        return unquote(m ? m[1] : trimmed);
    }).filter(Boolean);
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
            const typeMatch = /^([A-Za-z]+)(?:\((.*)\))?$/.exec(left);
            const rawType = (typeMatch?.[1] || "text").toLowerCase();
            const argsRaw = typeMatch?.[2] ?? "";
            let type: MetaBindInputType = "unknown";
            if (SIMPLE_INPUT_TYPES.includes(rawType as MetaBindInputType)) {
                type = rawType as MetaBindInputType;
            }
            const field: MetaBindField = {
                raw: m[0],
                key,
                type,
                options: [],
                line: i + 1,
                index: out.length,
            };
            if (type === "select" || type === "multiselect" || type === "suggester") {
                field.options = parseSelectOptions(argsRaw);
            } else if (type === "slider") {
                const args = argsRaw.split(",").map(a => Number(a.trim()));
                field.min = Number.isFinite(args[0]) ? args[0] : 0;
                field.max = Number.isFinite(args[1]) ? args[1] : 100;
                field.step = Number.isFinite(args[2]) && args[2] > 0 ? args[2] : 1;
            }
            if (type === "text" || type === "textarea") {
                const ph = /placeholder\(([^)]*)\)/.exec(argsRaw);
                if (ph) field.placeholder = unquote(ph[1]);
                else if (argsRaw.trim()) field.placeholder = unquote(argsRaw);
            }
            out.push(field);
        }
    }
    return out;
}

export interface MetaBindDisplay {
    raw: string;
    key: string;
    label?: string;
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
}

export function buildMetaBindView(key: string, label?: string): string {
    const cleanKey = String(key || "").trim().replace(/[:\[\]{}]/g, "");
    if (!cleanKey) throw new Error("字段名不能为空");
    const cleanLabel = String(label || "").trim().replace(/[\[\]]/g, "");
    return cleanLabel ? `VIEW[{${cleanKey}}][${cleanLabel}]` : `VIEW[{${cleanKey}}]`;
}

const VIEW_RE = /VIEW\[([^\]]+)\](?:\[([^\]]*)\])?/g;

/** 解析笔记里的只读展示声明 `VIEW[{key}]` / `VIEW[{key}][标签]`。 */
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
            const brace = /\{([^{}]+)\}/.exec(inner);
            const key = normalizeMetaBindKey(brace ? brace[1] : inner);
            if (!key) continue;
            const label = m[2] ? unquote(m[2]) : undefined;
            out.push({raw: m[0], key, label, line: i + 1, index: out.length});
        }
    }
    return out;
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
    const ph = options.placeholder ? String(options.placeholder).replace(/[()]/g, "") : "";
    if ((options.type === "text" || options.type === "textarea") && ph) {
        return `INPUT[${options.type}(placeholder(${ph})):${key}]`;
    }
    const type = ["text", "textarea", "number", "toggle", "date", "time", "datetime", "list", "url", "email", "password"].includes(options.type) ? options.type : "text";
    return `INPUT[${type}:${key}]`;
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
    switch (field.type) {
        case "toggle": return false;
        case "number":
        case "slider": return field.type === "slider" ? (field.min ?? 0) : 0;
        case "date": return "";
        case "time": return "";
        case "datetime": return "";
        case "select": return field.options[0] ?? "";
        case "multiselect": return [];
        case "list": return [];
        default: return "";
    }
}

export function coerceFieldValue(field: MetaBindField, raw: any): any {
    if (field.type === "toggle") return raw === true || raw === "true";
    if (field.type === "number" || field.type === "slider") {
        const n = Number(raw);
        return Number.isFinite(n) ? n : defaultValueForField(field);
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