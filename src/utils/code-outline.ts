// 代码大纲:用轻量正则从源码提取类/函数/方法等符号,不依赖语言服务。
// 只用于快速跳转,宁可少列也不误列;真正的语义分析仍交给 Monaco/语言扩展。
// 另提供 code-link 所需的符号树、块范围、路径锚点解析（`class A>def b`）与中英文关键字容错。
import {extname} from "./path";

export interface CodeSymbol {
    name: string;
    kind: string;
    line: number;
}

export interface CodeSymbolNode extends CodeSymbol {
    /** 1-based 结束行（含），按花括号配对 / 缩进收块 */
    endLine: number;
    /** 父节点在 buildCodeSymbolTree 结果中的下标，-1 为顶层 */
    parent: number;
    /** 根到当前节点的节点链表（包含自身） */
    chain: CodeSymbolNode[];
    /** 源码关键字 + 名称（兼容参考 code-link 的 tag 形态，如 `class A` / `def foo` / `fn bar`） */
    tag: string;
    /** 根到当前的 tag 路径，`>` 分隔（链接锚点格式） */
    tagPath: string;
    /** 人类可读层级路径（`class A > def foo`），用于嵌入路径栏 */
    displayPath: string;
}

function add(out: CodeSymbol[], name: string, kind: string, line: number) {
    const clean = name.trim();
    if (!clean || clean.length > 120) return;
    if (out.some(s => s.line === line && s.name === clean)) return;
    out.push({name: clean, kind, line});
}

export function parseCodeOutline(text: string, path: string): CodeSymbol[] {
    const ext = extname(path).toLowerCase();
    const lines = text.split(/\r?\n/);
    const out: CodeSymbol[] = [];
    for (let i = 0; i < lines.length; i++) {
        const raw = lines[i];
        const line = raw.trim();
        if (!line || line.startsWith("//") || line.startsWith("#") || line.startsWith("*") || line.startsWith("/*")) continue;
        const n = i + 1;
        let m: RegExpExecArray | null;
        if (ext === ".py") {
            if ((m = /^(?:async\s+)?def\s+([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "函数", n);
            else if ((m = /^class\s+([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "类", n);
            continue;
        }
        if (ext === ".go") {
            if ((m = /^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "函数", n);
            else if ((m = /^type\s+([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "类型", n);
            continue;
        }
        if (ext === ".rs") {
            if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "函数", n);
            else if ((m = /^(?:pub(?:\([^)]*\))?\s+)?(?:struct|enum|trait|union)\s+([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "类型", n);
            else if ((m = /^impl(?:<[^>]*>)?\s+(.+?)\s*\{/.exec(line))) add(out, m[1].replace(/\s+/g, " "), "实现", n);
            continue;
        }
        if (ext === ".java" || ext === ".kt" || ext === ".kts" || ext === ".cs") {
            if ((m = /^(?:public\s+|private\s+|protected\s+|internal\s+)?(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:class|interface|enum|record|object)\s+([A-Za-z_]\w*)/.exec(line))) {
                add(out, m[1], "类型", n);
            } else if ((m = /^(?:public\s+|private\s+|protected\s+|internal\s+)?(?:static\s+)?(?:final\s+)?(?:async\s+)?[A-Za-z_<>\[\],.?]+\s+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?/.exec(line))) {
                add(out, m[1], "方法", n);
            } else if ((m = /^(?:public\s+|private\s+|protected\s+|internal\s+)?fun\s+([A-Za-z_]\w*)/.exec(line))) {
                add(out, m[1], "函数", n);
            }
            continue;
        }
        if (ext === ".c" || ext === ".h" || ext === ".cc" || ext === ".cpp" || ext === ".hpp" || ext === ".m" || ext === ".mm") {
            if ((m = /^(?:[\w:*&<>~]+\s+)+([A-Za-z_]\w*)\s*\([^;]*\)\s*\{?/.exec(line))) add(out, m[1], "函数", n);
            else if ((m = /^(?:class|struct|enum|namespace)\s+([A-Za-z_]\w*)/.exec(line))) add(out, m[1], "类型", n);
            continue;
        }
        // JS / TS / JSX / TSX / Vue / Svelte 及通用花括号语言
        if ((m = /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_$][\w$]*)/.exec(line))) {
            add(out, m[1], "函数", n);
        } else if ((m = /^(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/.exec(line))) {
            add(out, m[1], "类", n);
        } else if ((m = /^(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][\w$]*)/.exec(line))) {
            add(out, m[1], "类型", n);
        } else if ((m = /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>/.exec(line))) {
            add(out, m[1], "函数", n);
        } else if ((m = /^(?:public\s+|private\s+|protected\s+)?(?:static\s+)?(?:async\s+)?(?:get\s+|set\s+)?([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\([^)]*\)\s*(?::\s*[^;{]+)?\s*\{/.exec(line))) {
            // 方法:排除 if/for/while/switch/catch 等控制语句;构造函数单独标注
            if (!/^(if|for|while|switch|catch|function)$/.test(m[1])) {
                add(out, m[1], m[1] === "constructor" ? "构造" : "方法", n);
            }
        }
    }
    return out.sort((a, b) => a.line - b.line);
}

function leadingIndent(line: string): number {
    let i = 0;
    while (i < line.length && (line[i] === " " || line[i] === "\t")) i++;
    return i;
}

/** 从符号行往下收块（0-based 起始行、0-based 结束行）：花括号配对优先，纯缩进语言按缩进。 */
export function symbolBlockEnd(lines: string[], start: number): number {
    const indent = leadingIndent(lines[start] || "");
    let depth = 0;
    let sawBrace = false;
    const limit = Math.min(lines.length - 1, start + 300);
    for (let i = start; i <= limit; i++) {
        const line = lines[i];
        for (const ch of line) {
            if (ch === "{") {
                depth++;
                sawBrace = true;
            } else if (ch === "}") {
                depth = Math.max(0, depth - 1);
            }
        }
        if (sawBrace && depth === 0) return i;
        if (!sawBrace && i > start) {
            const t = line.trim();
            if (!t || t.startsWith("//") || t.startsWith("#") || t.startsWith("*") || t.startsWith("/*")) continue;
            if (leadingIndent(line) <= indent) return i - 1;
        }
    }
    return limit;
}

function tagKeyword(kind: string, name: string, rawLine: string, ext: string): string {
    const line = rawLine.trim();
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (ext === ".py") {
        if (new RegExp(`^(?:async\\s+)?def\\s+${esc}\\b`).test(line)) return "def";
        if (new RegExp(`^class\\s+${esc}\\b`).test(line)) return "class";
    }
    if (ext === ".go") {
        if (new RegExp(`^func\\b.*\\b${esc}\\b`).test(line)) return "func";
        if (new RegExp(`^type\\s+${esc}\\b`).test(line)) return "type";
    }
    const keywordRe = /\b(class|interface|enum|record|struct|trait|union|namespace|module|mod|function|func|fn|def|impl|type|const|let|var)\b/;
    const m = keywordRe.exec(line);
    if (m) {
        const kw = m[1];
        // Java/C 方法行里可能含有返回类型中的 type 等词，但类声明优先由类型名匹配确认
        if (kind === "类" || kind === "类型" || kind === "实现" || kind === "函数" || m.index < line.indexOf(name)) return kw;
    }
    return "";
}

/** 构建带块范围、父子链与 canonical tag 的符号树。 */
export function buildCodeSymbolTree(text: string, path: string): CodeSymbolNode[] {
    const ext = extname(path).toLowerCase();
    const lines = text.replace(/\r\n?/g, "\n").split("\n");
    const base = parseCodeOutline(text, path);
    const nodes: CodeSymbolNode[] = base.map(s => {
        const start = Math.max(0, s.line - 1);
        const end0 = Math.max(start, symbolBlockEnd(lines, start));
        const rawLine = lines[start] || "";
        const kw = tagKeyword(s.kind, s.name, rawLine, ext);
        return {
            ...s,
            endLine: Math.min(lines.length || s.line, end0 + 1),
            parent: -1,
            chain: [],
            tag: kw ? `${kw} ${s.name}` : s.name,
            tagPath: "",
            displayPath: "",
        };
    });
    for (let i = 0; i < nodes.length; i++) {
        const cur = nodes[i];
        for (let j = i - 1; j >= 0; j--) {
            const prev = nodes[j];
            if (prev.line < cur.line && prev.endLine >= cur.endLine && prev.endLine >= cur.line) {
                cur.parent = j;
                break;
            }
        }
    }
    for (let i = 0; i < nodes.length; i++) {
        const chain: CodeSymbolNode[] = [];
        let idx = i;
        const guard = new Set<number>();
        while (idx >= 0 && !guard.has(idx)) {
            guard.add(idx);
            chain.unshift(nodes[idx]);
            idx = nodes[idx].parent;
        }
        nodes[i].chain = chain;
        nodes[i].tagPath = chain.map(n => n.tag).join(">");
        nodes[i].displayPath = chain.map(n => n.tag).join(" > ");
    }
    return nodes;
}

function normalizeSegment(seg: string): string {
    return String(seg || "").replace(/\s+/g, " ").trim();
}

function segmentMatches(node: CodeSymbolNode, segRaw: string): boolean {
    const seg = normalizeSegment(segRaw);
    if (!seg) return false;
    const lower = seg.toLowerCase();
    const nameLower = node.name.toLowerCase();
    const tagLower = node.tag.toLowerCase();
    if (nameLower === lower || tagLower === lower) return true;
    // 兼容参考 code-link 的 tag（`def foo`）、缩进/修饰前缀（`async def foo`）或仅写符号名
    const words = lower.split(" ");
    const last = words[words.length - 1];
    return last === nameLower || last === tagLower;
}

/**
 * 解析代码锚点：
 *   - 单符号名（`foo`，大小写不敏感）
 *   - 参考 code-link 层级路径（`class A>def foo` / `class A > def foo` / `A>foo`）
 * 同名的取第一个完全匹配的；返回节点树中的节点（含 endLine/chain/tagPath）。
 */
export function resolveCodeSymbol(text: string, path: string, anchor: string): CodeSymbolNode | null {
    const raw = normalizeSegment(anchor);
    if (!raw) return null;
    const nodes = buildCodeSymbolTree(text, path);
    if (!nodes.length) return null;
    const segs = raw.split(/\s*(?:>|›)\s*/).map(normalizeSegment).filter(Boolean);
    if (!segs.length) return null;
    const tryMatch = (preferExact: boolean): CodeSymbolNode | null => {
        for (let i = 0; i < nodes.length; i++) {
            const cur = nodes[i];
            if (!segmentMatches(cur, segs[segs.length - 1])) continue;
            if (preferExact && segs.length === 1) {
                const lower = segs[0].toLowerCase();
                if (cur.name.toLowerCase() !== lower && cur.tag.toLowerCase() !== lower) continue;
            }
            if (segs.length === 1) return cur;
            const chain = cur.chain;
            let ci = chain.length - 1;
            let ai = segs.length - 1;
            while (ci >= 0 && ai >= 0) {
                if (segmentMatches(chain[ci], segs[ai])) {
                    ci--;
                    ai--;
                } else {
                    break;
                }
            }
            if (ai < 0) return cur;
        }
        return null;
    };
    return tryMatch(true) || tryMatch(false);
}

// 代码链接:按符号名或层级路径反查行号(code-link 的 `file.ts#Symbol` / `file.ts#class A>def b` 支持)。
// 找不到返回 null。只覆盖 parseCodeOutline 能识别的符号。
export function findCodeSymbolLine(text: string, path: string, name: string): number | null {
    const want = String(name || "").trim();
    if (!want) return null;
    const hit = resolveCodeSymbol(text, path, want);
    return hit ? hit.line : null;
}