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