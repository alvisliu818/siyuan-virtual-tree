// 代码大纲:用轻量正则从源码提取类/函数/方法等符号,不依赖语言服务。
// 只用于快速跳转,宁可少列也不误列;真正的语义分析仍交给 Monaco/语言扩展。
import {extname} from "./path";

export interface CodeSymbol {
    name: string;
    kind: string;
    line: number;
}

function add(out: CodeSymbol[], name: string, kind: string, line: number) {
    const clean = name.trim();
    if (!clean || clean.length > 120) return;
    if (out.some(s => s.line === line && s.name === clean)) return;
    out.push({name: clean, kind, line});
}

export function parseCodeOutline(text: string, path: string): CodeSymbol[] {    const ext = extname(path).toLowerCase();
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

// 代码链接:按符号名反查行号(code-link 的 `file.ts#Symbol` 最小支持)。
// 同名符号取第一个;找不到返回 null。只覆盖 parseCodeOutline 能识别的符号。
export function findCodeSymbolLine(text: string, path: string, name: string): number | null {
    const want = String(name || "").trim();
    if (!want) return null;
    const hit = parseCodeOutline(text, path).find(s => s.name === want);
    return hit ? hit.line : null;
}
