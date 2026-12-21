// 嵌套属性编辑（Obsidian nested-properties 的思源移植）使用的 YAML 子集解析与路径操作。
// 覆盖 frontmatter 常见结构：对象、数组、对象数组、标量、行内 [] / {}、块标量（| / >）
// 与未加引号 ISO 日期；不处理锚点/别名等高级语法，解析失败时明确报错而不是猜测。

export type NestedPath = Array<string | number>;
export type NestedKind = "object" | "array" | "string" | "number" | "boolean" | "null" | "date";

export function isPlainObject(value: unknown): value is Record<string, any> {
    return Object.prototype.toString.call(value) === "[object Object]";
}

export function kindOfValue(value: unknown): NestedKind {
    if (value === null || value === undefined) return "null";
    if (Array.isArray(value)) return "array";
    if (value instanceof Date) return "date";
    switch (typeof value) {
        case "object": return "object";
        case "number": return "number";
        case "boolean": return "boolean";
        default: return "string";
    }
}

interface YamlLine {
    indent: number;
    text: string;
}

function stripComment(raw: string): string {
    let inSingle = false;
    let inDouble = false;
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch === "'" && !inDouble) inSingle = !inSingle;
        else if (ch === '"' && !inSingle && raw[i - 1] !== "\\") inDouble = !inDouble;
        else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(raw[i - 1]))) {
            return raw.slice(0, i).trimEnd();
        }
    }
    return raw;
}

function splitTopLevel(value: string, sep: string): string[] {
    const parts: string[] = [];
    let current = "";
    let depth = 0;
    let quote: string | null = null;
    for (let i = 0; i < value.length; i++) {
        const ch = value[i];
        if (quote) {
            current += ch;
            if (ch === quote && value[i - 1] !== "\\") quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            current += ch;
            continue;
        }
        if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") depth--;
        if (ch === sep && depth === 0) {
            parts.push(current);
            current = "";
            continue;
        }
        current += ch;
    }
    parts.push(current);
    return parts;
}

function unquoteScalar(raw: string): string {
    const s = raw.trim();
    if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
        try {
            return JSON.parse(s);
        } catch {
            return s.slice(1, -1);
        }
    }
    if (s.length >= 2 && s.startsWith("'") && s.endsWith("'")) {
        return s.slice(1, -1).replace(/''/g, "'");
    }
    return s;
}

function findColon(text: string): number {
    let quote: string | null = null;
    let depth = 0;
    for (let i = 0; i < text.length; i++) {
        const ch = text[i];
        if (quote) {
            if (ch === quote && text[i - 1] !== "\\") quote = null;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === "[" || ch === "{") depth++;
        else if (ch === "]" || ch === "}") depth--;
        if (ch === ":" && depth === 0) return i;
    }
    return -1;
}

export function parseYamlScalar(raw: string): any {
    const s = raw.trim();
    if (!s) return null;
    if (s.startsWith("[") && s.endsWith("]")) {
        const inner = s.slice(1, -1).trim();
        if (!inner) return [];
        const parts = splitTopLevel(inner, ",").map(p => p.trim()).filter(Boolean);
        return parts.map(parseYamlScalar);
    }
    if (s.startsWith("{") && s.endsWith("}")) {
        const inner = s.slice(1, -1).trim();
        const obj: Record<string, any> = {};
        if (!inner) return obj;
        for (const part of splitTopLevel(inner, ",")) {
            const idx = findColon(part);
            if (idx <= 0) continue;
            const key = unquoteScalar(part.slice(0, idx));
            obj[key] = parseYamlScalar(part.slice(idx + 1));
        }
        return obj;
    }
    if (s.startsWith('"') || s.startsWith("'")) return unquoteScalar(s);
    if (s === "true" || s === "True" || s === "TRUE") return true;
    if (s === "false" || s === "False" || s === "FALSE") return false;
    if (s === "null" || s === "Null" || s === "NULL" || s === "~") return null;
    if (/^[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s)) {
        const n = Number(s);
        if (Number.isFinite(n)) return n;
    }
    // 对齐 js-yaml 默认 schema：未加引号的日期/时间戳解析为 Date，序列化时再还原。
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const d = new Date(`${s}T00:00:00.000Z`);
        if (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s) return d;
    }
    if (/^\d{4}-\d{2}-\d{2}[Tt ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:[Zz]|[+-]\d{2}:?\d{2})?$/.test(s)) {
        const d = new Date(s.replace(/^(\d{4}-\d{2}-\d{2}) /, "$1T"));
        if (!Number.isNaN(d.getTime())) return d;
    }
    return s;
}

/**
 * 把 `key: |` / `key: >-` / `- |` 块标量折叠成单行 JSON 字符串，让后续行式解析器可以处理。
 * 支持字面量(|)与折叠(>)风格、缩进裁剪及 `-` / `+` chomping 指示符。
 */
function foldYamlBlockScalars(source: string): string {
    const lines = source.split("\n");
    const out: string[] = [];
    const keyBlockRe = /^(\s*(?:-\s+)?(?:[^:#][^:]*?|"[^"]*"|'[^']*')\s*:\s*)([|>])([+-]?)\d*[ \t]*$/;
    const seqBlockRe = /^(\s*-\s*)([|>])([+-]?)\d*[ \t]*$/;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = keyBlockRe.exec(line) || seqBlockRe.exec(line);
        if (!m) {
            out.push(line);
            continue;
        }
        const prefix = m[1];
        const style = m[2];
        const chomp = m[3] || "";
        const baseIndent = (line.match(/^ */) || [""])[0].length;
        const block: string[] = [];
        let minIndent = Infinity;
        let j = i + 1;
        while (j < lines.length) {
            const raw = lines[j];
            if (!raw.trim()) {
                block.push(raw);
                j++;
                continue;
            }
            const ind = (raw.match(/^ */) || [""])[0].length;
            if (ind <= baseIndent) break;
            minIndent = Math.min(minIndent, ind);
            block.push(raw);
            j++;
        }
        let trailingBlanks = 0;
        while (block.length && !block[block.length - 1].trim()) {
            block.pop();
            trailingBlanks++;
        }
        const trimmedLines = block.map((raw) => raw.trim() ? raw.slice(Math.min(minIndent === Infinity ? 0 : minIndent, raw.length)) : "");
        let content: string;
        if (style === ">") {
            let folded = "";
            for (const part of trimmedLines) {
                if (!part) {
                    folded += "\n";
                } else {
                    if (folded && !folded.endsWith("\n")) folded += " ";
                    folded += part;
                }
            }
            content = folded;
        } else {
            content = trimmedLines.join("\n");
        }
        if (chomp === "-") {
            content = content.replace(/\n+$/, "");
        } else if (chomp === "+") {
            if (content || trailingBlanks) content += "\n".repeat(trailingBlanks + 1);
        } else if (content) {
            content = `${content.replace(/\n+$/, "")}\n`;
        }
        out.push(`${prefix}${JSON.stringify(content)}`);
        i = j - 1;
    }
    return out.join("\n");
}

function isSeqLine(text: string): boolean {
    return /^-(?:\s|$)/.test(text);
}

function parseMap(lines: YamlLine[], start: number, indent: number): [Record<string, any>, number] {
    const obj: Record<string, any> = {};
    let i = start;
    while (i < lines.length) {
        const line = lines[i];
        if (line.indent < indent) break;
        if (line.indent > indent) {
            i++;
            continue;
        }
        if (isSeqLine(line.text)) break;
        const idx = findColon(line.text);
        if (idx <= 0) {
            i++;
            continue;
        }
        const key = unquoteScalar(line.text.slice(0, idx));
        const rest = line.text.slice(idx + 1).trim();
        i++;
        if (rest) {
            obj[key] = parseYamlScalar(rest);
            continue;
        }
        if (i < lines.length && lines[i].indent > indent) {
            const [child, next] = parseNode(lines, i, lines[i].indent);
            obj[key] = child;
            i = next;
        } else {
            obj[key] = null;
        }
    }
    return [obj, i];
}

function isMapItemContent(text: string): boolean {
    const idx = findColon(text);
    if (idx <= 0) return false;
    const after = text[idx + 1];
    return after === undefined || after === " " || after === "\t";
}

function parseSeq(lines: YamlLine[], start: number, indent: number): [any[], number] {
    const arr: any[] = [];
    let i = start;
    while (i < lines.length) {
        const line = lines[i];
        if (line.indent !== indent || !isSeqLine(line.text)) break;
        const content = line.text.replace(/^-\s?/, "").trim();
        i++;
        if (!content) {
            if (i < lines.length && lines[i].indent > indent) {
                const [child, next] = parseNode(lines, i, lines[i].indent);
                arr.push(child);
                i = next;
            } else {
                arr.push(null);
            }
            continue;
        }
        if (isMapItemContent(content)) {
            // `- key: value` 后面可能跟着同级的 `  key2: value2`
            const sub: YamlLine[] = [{indent: indent + 2, text: content}];
            let j = i;
            while (j < lines.length && lines[j].indent > indent) {
                sub.push(lines[j]);
                j++;
            }
            const [item] = parseMap(sub, 0, indent + 2);
            arr.push(item);
            i = j;
            continue;
        }
        arr.push(parseYamlScalar(content));
    }
    return [arr, i];
}

function parseNode(lines: YamlLine[], start: number, indent: number): [any, number] {
    if (start >= lines.length) return [null, start];
    const first = lines[start];
    if (first.indent < indent) return [null, start];
    const actualIndent = first.indent;
    return isSeqLine(first.text) ? parseSeq(lines, start, actualIndent) : parseMap(lines, start, actualIndent);
}

export type ParseYamlResult =
    | {ok: true; value: Record<string, any>}
    | {ok: false; error: string};

export function parseYamlSubset(raw: string): ParseYamlResult {
    const original = String(raw ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    if (!original.trim()) return {ok: true, value: {}};
    const source = foldYamlBlockScalars(original);
    const lines: YamlLine[] = [];
    for (const rawLine of source.split("\n")) {
        if (!rawLine.trim()) continue;
        if (/^\s*#/.test(rawLine)) continue;
        if (/^\t/.test(rawLine)) return {ok: false, error: "不支持 Tab 缩进的 YAML，请使用空格"};
        const indent = rawLine.match(/^ */)?.[0].length ?? 0;
        const text = stripComment(rawLine.slice(indent)).trimEnd();
        if (!text) continue;
        lines.push({indent, text});
    }
    if (!lines.length) return {ok: true, value: {}};
    try {
        if (isSeqLine(lines[0].text)) {
            return {ok: false, error: "顶层必须是键值对（对象）"};
        }
        const [value, next] = parseMap(lines, 0, lines[0].indent);
        if (next < lines.length) {
            return {ok: false, error: `第 ${next + 1} 行缩进或语法无法解析`};
        }
        if (!isPlainObject(value)) return {ok: false, error: "YAML 顶层不是对象"};
        return {ok: true, value};
    } catch (e) {
        return {ok: false, error: `YAML 解析失败：${(e as Error)?.message || e}`};
    }
}

function formatYamlKey(key: string): string {
    if (key && key.trim() === key && /^[A-Za-z0-9_./-]+$/.test(key) && !/^\d+$/.test(key)
        && !/^(true|false|null|yes|no|on|off)$/i.test(key)) {
        return key;
    }
    return JSON.stringify(key);
}

function dumpScalar(value: unknown): string {
    if (value === null || value === undefined) return "null";
    if (value instanceof Date) {
        const iso = value.toISOString();
        return iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
    }
    if (typeof value === "boolean") return value ? "true" : "false";
    if (typeof value === "number") return Number.isFinite(value) ? String(value) : JSON.stringify(String(value));
    const text = String(value);
    if (text === "") return '""';
    if (/^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_.\-\u4e00-\u9fff /]*$/.test(text)
        && text.trim() === text
        && !/^(true|false|null|yes|no|on|off)$/i.test(text)
        && !/^[-+]?(?:\d+\.?\d*|\.\d+)$/.test(text)
        && !text.startsWith("- ")
        && !text.includes(": ")
        && !text.includes(" #")) {
        return text;
    }
    return JSON.stringify(text);
}

function dumpObject(object: Record<string, any>, indent: number): string[] {
    const lines: string[] = [];
    for (const [key, value] of Object.entries(object)) {
        const prefix = `${" ".repeat(indent)}${formatYamlKey(key)}:`;
        if (Array.isArray(value)) {
            if (!value.length) lines.push(`${prefix} []`);
            else lines.push(prefix, ...dumpArray(value, indent + 2));
        } else if (isPlainObject(value)) {
            if (!Object.keys(value).length) lines.push(`${prefix} {}`);
            else lines.push(prefix, ...dumpObject(value, indent + 2));
        } else {
            lines.push(`${prefix} ${dumpScalar(value)}`);
        }
    }
    return lines;
}

function dumpArray(array: any[], indent: number): string[] {
    const lines: string[] = [];
    for (const value of array) {
        const prefix = `${" ".repeat(indent)}-`;
        if (Array.isArray(value)) {
            if (!value.length) lines.push(`${prefix} []`);
            else lines.push(prefix, ...dumpArray(value, indent + 2));
        } else if (isPlainObject(value)) {
            const entries = Object.entries(value);
            if (!entries.length) {
                lines.push(`${prefix} {}`);
            } else {
                const [firstKey, firstValue] = entries[0];
                const rest: Record<string, any> = {};
                for (let i = 1; i < entries.length; i++) rest[entries[i][0]] = entries[i][1];
                const firstPrefix = `${" ".repeat(indent + 2)}${formatYamlKey(firstKey)}:`;
                if (Array.isArray(firstValue) || isPlainObject(firstValue)) {
                    // 复杂字段时退回块风格，避免 `- key: {}` 难读
                    lines.push(prefix, ...dumpObject(value, indent + 2));
                } else {
                    lines.push(`${prefix} ${firstPrefix.trim()} ${dumpScalar(firstValue)}`);
                    lines.push(...dumpObject(rest, indent + 2));
                }
            }
        } else if (value === null || value === undefined) {
            lines.push(`${prefix} null`);
        } else {
            lines.push(`${prefix} ${dumpScalar(value)}`);
        }
    }
    return lines;
}

export function stringifyYamlSubset(root: Record<string, any>): string {
    const lines = dumpObject(root || {}, 0);
    return lines.join("\n");
}

// ---------- 路径读写（删除/新增/移动） ----------

export function getAtPath(root: unknown, path: NestedPath): unknown {
    let current = root;
    for (const segment of path) {
        if (Array.isArray(current) && typeof segment === "number") current = current[segment];
        else if (isPlainObject(current) && typeof segment === "string") current = current[segment];
        else return undefined;
    }
    return current;
}

export function setAtPath(root: unknown, path: NestedPath, next: unknown): unknown {
    if (!path.length) return next;
    const [head, ...rest] = path;
    if (Array.isArray(root) && typeof head === "number") {
        const copy = root.slice();
        copy[head] = setAtPath(root[head], rest, next);
        return copy;
    }
    if (isPlainObject(root) && typeof head === "string") {
        return {...root, [head]: setAtPath(root[head], rest, next)};
    }
    throw new Error(`路径 ${JSON.stringify(path)} 的父级不是对象或数组`);
}

export function deleteAtPath(root: unknown, path: NestedPath): unknown {
    if (!path.length) throw new Error("不能删除根节点");
    const parentPath = path.slice(0, -1);
    const parent = getAtPath(root, parentPath);
    const leaf = path[path.length - 1];
    if (Array.isArray(parent) && typeof leaf === "number") {
        const copy = parent.slice();
        if (leaf < 0 || leaf >= copy.length) return root;
        copy.splice(leaf, 1);
        return setAtPath(root, parentPath, copy);
    }
    if (isPlainObject(parent) && typeof leaf === "string") {
        if (!Object.prototype.hasOwnProperty.call(parent, leaf)) return root;
        const copy = {...parent};
        delete copy[leaf];
        return setAtPath(root, parentPath, copy);
    }
    return root;
}

export function addObjectChild(root: unknown, path: NestedPath, key: string, value: unknown): unknown {
    const target = getAtPath(root, path);
    if (!isPlainObject(target)) throw new Error("当前节点不是对象");
    const clean = key.trim();
    if (!clean) throw new Error("属性名不能为空");
    return setAtPath(root, path, {...target, [clean]: value});
}

export function addArrayItem(root: unknown, path: NestedPath, value: unknown): unknown {
    const target = getAtPath(root, path);
    if (!Array.isArray(target)) throw new Error("当前节点不是数组");
    return setAtPath(root, path, [...target, value]);
}

export function moveArrayItem(root: unknown, path: NestedPath, index: number, delta: number): unknown {
    const target = getAtPath(root, path);
    if (!Array.isArray(target)) throw new Error("当前节点不是数组");
    const next = index + delta;
    if (index < 0 || index >= target.length || next < 0 || next >= target.length) return root;
    const copy = target.slice();
    const [item] = copy.splice(index, 1);
    copy.splice(next, 0, item);
    return setAtPath(root, path, copy);
}

/** 按原类型解析用户输入：数字/布尔/null 保留类型，其余按字符串。 */
export function coerceScalar(input: string, originalKind: NestedKind): any {
    const text = String(input ?? "");
    if (originalKind === "number") {
        const n = Number(text.trim());
        return Number.isFinite(n) ? n : text;
    }
    if (originalKind === "boolean") {
        if (/^true$/i.test(text.trim())) return true;
        if (/^false$/i.test(text.trim())) return false;
        return text;
    }
    if (originalKind === "null") return null;
    if (originalKind === "date") {
        const parsed = parseYamlScalar(text);
        return parsed instanceof Date ? parsed : text;
    }
    return text;
}