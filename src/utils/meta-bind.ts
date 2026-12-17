// 元数据绑定（Obsidian meta-bind 的思源表单版）。
// 解析笔记中的内联输入字段声明 `INPUT[type:key]`（支持 text/textarea/number/toggle/
// date/time/datetime/select/multiselect/slider/list），把声明映射到 frontmatter 属性；不修改编辑器渲染。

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
    | "slider"
    | "list"
    | "unknown";

const SIMPLE_INPUT_TYPES: MetaBindInputType[] = [
    "text", "textarea", "number", "toggle", "date", "time", "datetime", "select", "multiselect", "slider", "list",
];

export interface MetaBindField {
    raw: string;
    key: string;
    type: MetaBindInputType;
    options: string[];
    min?: number;
    max?: number;
    step?: number;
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
            const key = unquote(body.slice(colon + 1));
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
            if (type === "select" || type === "multiselect") {
                field.options = parseSelectOptions(argsRaw);
            } else if (type === "slider") {
                const args = argsRaw.split(",").map(a => Number(a.trim()));
                field.min = Number.isFinite(args[0]) ? args[0] : 0;
                field.max = Number.isFinite(args[1]) ? args[1] : 100;
                field.step = Number.isFinite(args[2]) && args[2] > 0 ? args[2] : 1;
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
            const key = unquote(brace ? brace[1] : inner);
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
    if (options.type === "select" || options.type === "multiselect") {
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
    const type = ["text", "textarea", "number", "toggle", "date", "time", "datetime", "list"].includes(options.type) ? options.type : "text";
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