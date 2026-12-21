// 嵌套属性编辑（Obsidian nested-properties 的思源移植）使用的 YAML 子集解析与路径操作。
// 覆盖 frontmatter 常见结构：对象、数组、对象数组、标量、行内 [] / {}、块标量（| / >）、
// 锚点 &anchor / 别名 *alias / 合并键 <<，以及未加引号 ISO 日期；解析失败时明确报错而不是猜测。
// 锚点与合并键在解析时展开为实际值（保存时会规范化为展开后的 YAML，不保留锚点名称）。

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

interface YamlParseState {
    anchors: Map<string, any>;
}

function createYamlParseState(): YamlParseState {
    return {anchors: new Map()};
}

function cloneYamlValue(value: any): any {
    if (Array.isArray(value)) return value.map(cloneYamlValue);
    if (value instanceof Date) return new Date(value.getTime());
    if (isPlainObject(value)) {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(value)) out[k] = cloneYamlValue(v);
        return out;
    }
    return value;
}

/** 解析行首 `&anchor` 前缀，返回锚点名与剩余内容；不是锚点时返回 null。 */
function splitLeadingAnchor(raw: string): {name: string; rest: string} | null {
    const s = raw.trim();
    if (!s.startsWith("&")) return null;
    const m = /^&([^\s,\[\]{}]+)(?:\s+([\s\S]*))?$/.exec(s);
    if (!m) return null;
    return {name: m[1], rest: (m[2] || "").trim()};
}

function parseYamlAlias(raw: string, state: YamlParseState): {found: boolean; value?: any} {
    const m = /^\*([^\s,\[\]{}]+)$/.exec(raw.trim());
    if (!m) return {found: false};
    const name = m[1];
    if (!state.anchors.has(name)) throw new Error(`未知的 YAML 别名 *${name}`);
    return {found: true, value: cloneYamlValue(state.anchors.get(name))};
}

function applyYamlMerges(merges: any[], explicit: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const merge of merges) {
        const sources = Array.isArray(merge) ? merge : [merge];
        for (const source of sources) {
            if (!isPlainObject(source)) throw new Error("YAML 合并键 << 只能引用对象映射");
            for (const [key, value] of Object.entries(source)) {
                // 多个合并源按从左到右优先；显式键最后覆盖。
                if (!Object.prototype.hasOwnProperty.call(out, key)) out[key] = cloneYamlValue(value);
            }
        }
    }
    for (const [key, value] of Object.entries(explicit)) out[key] = value;
    return out;
}

export function parseYamlScalar(raw: string, state: YamlParseState = createYamlParseState()): any {
    const s = raw.trim();
    if (!s) return null;
    const alias = parseYamlAlias(s, state);
    if (alias.found) return alias.value;
    const leadingAnchor = splitLeadingAnchor(s);
    if (leadingAnchor) {
        if (!leadingAnchor.rest) {
            state.anchors.set(leadingAnchor.name, null);
            return null;
        }
        const anchored = parseYamlScalar(leadingAnchor.rest, state);
        state.anchors.set(leadingAnchor.name, anchored);
        return anchored;
    }
    if (s.startsWith("[") && s.endsWith("]")) {
        const inner = s.slice(1, -1).trim();
        if (!inner) return [];
        const parts = splitTopLevel(inner, ",").map(p => p.trim()).filter(Boolean);
        return parts.map(part => parseYamlScalar(part, state));
    }
    if (s.startsWith("{") && s.endsWith("}")) {
        const inner = s.slice(1, -1).trim();
        const obj: Record<string, any> = {};
        const merges: any[] = [];
        if (!inner) return obj;
        for (const part of splitTopLevel(inner, ",")) {
            const idx = findColon(part);
            if (idx <= 0) continue;
            const rawKey = part.slice(0, idx).trim();
            const key = unquoteScalar(rawKey);
            const value = parseYamlScalar(part.slice(idx + 1), state);
            if (rawKey === "<<") merges.push(value);
            else obj[key] = value;
        }
        return merges.length ? applyYamlMerges(merges, obj) : obj;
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
    const keyBlockRe = /^(\s*(?:-\s+)?(?:[^:#][^:]*?|"[^"]*"|'[^']*')\s*:\s*)(?:(&\S+)\s+)?([|>])([+-]?)\d*[ \t]*$/;
    const seqBlockRe = /^(\s*-\s*)(?:(&\S+)\s+)?([|>])([+-]?)\d*[ \t]*$/;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = keyBlockRe.exec(line) || seqBlockRe.exec(line);
        if (!m) {
            out.push(line);
            continue;
        }
        const prefix = m[1];
        const anchor = m[2] || "";
        const style = m[3];
        const chomp = m[4] || "";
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
        out.push(`${prefix}${anchor ? `${anchor} ` : ""}${JSON.stringify(content)}`);
        i = j - 1;
    }
    return out.join("\n");
}

function isSeqLine(text: string): boolean {
    return /^-(?:\s|$)/.test(text);
}

function parseMap(lines: YamlLine[], start: number, indent: number, state: YamlParseState): [Record<string, any>, number] {
    const obj: Record<string, any> = {};
    const merges: any[] = [];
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
        const rawKey = line.text.slice(0, idx).trim();
        const key = unquoteScalar(rawKey);
        const isMergeKey = rawKey === "<<";
        const rest = line.text.slice(idx + 1).trim();
        i++;
        let value: any;
        const anchorOnly = rest ? /^&([^\s,\[\]{}]+)\s*$/.exec(rest) : null;
        if (rest && !anchorOnly) {
            value = parseYamlScalar(rest, state);
        } else if (lines[i] && (lines[i].indent > indent || (lines[i].indent === indent && isSeqLine(lines[i].text)))) {
            const [child, next] = parseNode(lines, i, lines[i].indent, state);
            value = child;
            i = next;
            if (anchorOnly) state.anchors.set(anchorOnly[1], value);
        } else {
            value = null;
            if (anchorOnly) state.anchors.set(anchorOnly[1], value);
        }
        if (isMergeKey) merges.push(value);
        else obj[key] = value;
    }
    return [merges.length ? applyYamlMerges(merges, obj) : obj, i];
}

function isMapItemContent(text: string): boolean {
    const idx = findColon(text);
    if (idx <= 0) return false;
    const after = text[idx + 1];
    return after === undefined || after === " " || after === "\t";
}

function parseSeq(lines: YamlLine[], start: number, indent: number, state: YamlParseState): [any[], number] {
    const arr: any[] = [];
    let i = start;
    while (i < lines.length) {
        const line = lines[i];
        if (line.indent !== indent || !isSeqLine(line.text)) break;
        const content = line.text.replace(/^-\s?/, "").trim();
        i++;
        if (!content) {
            if (i < lines.length && lines[i].indent > indent) {
                const [child, next] = parseNode(lines, i, lines[i].indent, state);
                arr.push(child);
                i = next;
            } else {
                arr.push(null);
            }
            continue;
        }
        const leadingAnchor = splitLeadingAnchor(content);
        if (leadingAnchor && !leadingAnchor.rest) {
            let child: any = null;
            if (i < lines.length && lines[i].indent > indent) {
                const [nested, next] = parseNode(lines, i, lines[i].indent, state);
                child = nested;
                i = next;
            }
            state.anchors.set(leadingAnchor.name, child);
            arr.push(child);
            continue;
        }
        const itemText = leadingAnchor ? leadingAnchor.rest : content;
        if (isMapItemContent(itemText)) {
            // `- key: value` 后面可能跟着同级的 `  key2: value2`
            const sub: YamlLine[] = [{indent: indent + 2, text: itemText}];
            let j = i;
            while (j < lines.length && lines[j].indent > indent) {
                sub.push(lines[j]);
                j++;
            }
            const [item] = parseMap(sub, 0, indent + 2, state);
            if (leadingAnchor) state.anchors.set(leadingAnchor.name, item);
            arr.push(item);
            i = j;
            continue;
        }
        const scalarItem = parseYamlScalar(itemText, state);
        if (leadingAnchor) state.anchors.set(leadingAnchor.name, scalarItem);
        arr.push(scalarItem);
    }
    return [arr, i];
}

function parseNode(lines: YamlLine[], start: number, indent: number, state: YamlParseState): [any, number] {
    if (start >= lines.length) return [null, start];
    const first = lines[start];
    if (first.indent < indent) return [null, start];
    const actualIndent = first.indent;
    return isSeqLine(first.text) ? parseSeq(lines, start, actualIndent, state) : parseMap(lines, start, actualIndent, state);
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
        const [value, next] = parseMap(lines, 0, lines[0].indent, createYamlParseState());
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