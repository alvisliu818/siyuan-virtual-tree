// 规则化笔记格式化（参考 Obsidian Linter 的按功能最小可用实现）。
// 与 doc-clean 清洗互补：这里聚焦 YAML frontmatter、标题层级、任务复选框、表格、
// 数学块、脚注与代码围栏等结构化规则；所有处理本地完成，不改代码块内部。
export type LinterRuleId =
    | "lineEndings"
    | "frontmatterSpacing"
    | "frontmatterDuplicate"
    | "frontmatterSort"
    | "headingIncrement"
    | "headingBlank"
    | "taskMarker"
    | "tableFormat"
    | "mathBlock"
    | "footnoteFormat"
    | "footnoteOrder"
    | "emphasisSpacing"
    | "fenceFormat"
    | "trailingSpace"
    | "blankLines";

export interface LinterRuleDef {
    id: LinterRuleId;
    label: string;
    description: string;
    group: string;
    defaultOn: boolean;
}

export const LINTER_RULES: LinterRuleDef[] = [
    {id: "frontmatterSpacing", label: "YAML 冒号/空白规范", description: "frontmatter 的 `键:值` 规范成 `键: 值`，去掉行尾空白；不改变嵌套结构", group: "YAML Frontmatter", defaultOn: true},
    {id: "frontmatterDuplicate", label: "移除重复 YAML 键", description: "同一个顶层键出现多次时只保留最后一项（含其缩进内容）", group: "YAML Frontmatter", defaultOn: true},
    {id: "frontmatterSort", label: "YAML 键按字母排序", description: "对 frontmatter 顶层键排序；缩进内容与注释随所属键一起移动", group: "YAML Frontmatter", defaultOn: false},
    {id: "headingIncrement", label: "标题层级不跳级", description: "标题级别一次最多比上一个标题深一级，例如 H2 后直接出现 H4 会改为 H3", group: "标题与结构", defaultOn: true},
    {id: "headingBlank", label: "标题前后留空行", description: "确保 ATX 标题前后各有一个空行（文首/文末与代码块内除外）", group: "标题与结构", defaultOn: true},
    {id: "taskMarker", label: "任务复选框规范", description: "`[X]` 统一成 `[x]`，并保证复选框 `]` 后与任务内容之间有一个空格", group: "列表 / 表格", defaultOn: true},
    {id: "tableFormat", label: "表格管道对齐", description: "表格行统一为 `| 单元格 | 单元格 |`，分隔行连字符至少 3 个，并在表格前后留空行", group: "列表 / 表格", defaultOn: true},
    {id: "mathBlock", label: "数学块 $$ 规范", description: "`$$公式$$` 拆成独立的 `$$` 行，数学块前后留空行；块内公式不改动", group: "列表 / 表格", defaultOn: true},
    {id: "footnoteFormat", label: "脚注定义规范", description: "`[^id]: 内容` 冒号后统一一个空格；不改变脚注编号与内容", group: "脚注", defaultOn: true},
    {id: "footnoteOrder", label: "脚注按引用顺序排列", description: "当脚注定义集中在文末连续区域时，按正文首次引用顺序重排定义块", group: "脚注", defaultOn: false},
    {id: "emphasisSpacing", label: "强调符号内部去空格", description: "`** 文本 **` → `**文本**`，`__文本__` → `**文本**`，`~~ 文本 ~~` 同步规范化；跳过行内代码", group: "正文格式", defaultOn: true},
    {id: "fenceFormat", label: "代码围栏语言与空行", description: "围栏语言小写、去掉信息串首尾空白，并在代码块前后留空行；代码内容不改动", group: "代码块与空白", defaultOn: true},
    {id: "lineEndings", label: "统一 LF 换行", description: "把 CRLF / CR 换行统一成 LF", group: "代码块与空白", defaultOn: true},
    {id: "trailingSpace", label: "清理行尾空白", description: "删除行尾空格/Tab；保留恰好两个空格（Markdown 硬换行），代码块内不动", group: "代码块与空白", defaultOn: true},
    {id: "blankLines", label: "压缩连续空行", description: "把连续多个空行压成一个，去掉文末多余空行；代码块内不动", group: "代码块与空白", defaultOn: true},
];

export interface LinterCustomRule {
    id: string;
    name: string;
    pattern: string;
    replacement: string;
    flags: string;
    enabled: boolean;
    includeCode: boolean;
}

export type LinterConfig = Record<LinterRuleId, boolean> & { customRules?: LinterCustomRule[] };

const CUSTOM_FLAGS_RE = /^[gimsuy]*$/;

export function sanitizeCustomRuleFlags(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (CUSTOM_FLAGS_RE.test(text)) return Array.from(new Set(text.split(""))).join("");
    const kept = text.replace(/[^gimsuy]/g, "");
    return Array.from(new Set(kept.split(""))).join("");
}

export function sanitizeCustomRules(raw: unknown): LinterCustomRule[] {
    if (!Array.isArray(raw)) return [];
    const out: LinterCustomRule[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const pattern = String(obj.pattern ?? "").trim();
        if (!pattern) continue;
        let id = String(obj.id ?? "").trim() || `custom-${out.length + 1}`;
        while (seen.has(id)) id = `${id}-x`;
        seen.add(id);
        out.push({
            id,
            name: String(obj.name ?? "").trim(),
            pattern,
            replacement: String(obj.replacement ?? ""),
            flags: sanitizeCustomRuleFlags(obj.flags),
            enabled: obj.enabled !== false,
            includeCode: obj.includeCode === true,
        });
    }
    return out;
}

export function defaultLinterConfig(): LinterConfig {
    const cfg = {customRules: []} as unknown as LinterConfig;
    for (const rule of LINTER_RULES) cfg[rule.id] = rule.defaultOn;
    return cfg;
}

export function normalizeLinterConfig(raw: any): LinterConfig {
    const cfg = defaultLinterConfig();
    if (raw && typeof raw === "object") {
        for (const rule of LINTER_RULES) {
            if (typeof raw[rule.id] === "boolean") cfg[rule.id] = raw[rule.id];
        }
        cfg.customRules = sanitizeCustomRules(raw.customRules);
    }
    return cfg;
}

function replaceOutsideCodeFences(text: string, re: RegExp, replacement: string): string {
    const lines = text.split("\n");
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                continue;
            }
        }
        if (!fence) lines[i] = line.replace(re, replacement);
    }
    return lines.join("\n");
}

/** 依次应用启用的自定义正则替换规则；默认跳过围栏代码块，非法正则忽略。 */
export function applyCustomRules(text: string, rules: LinterCustomRule[] | undefined): string {
    let out = String(text ?? "");
    for (const rule of sanitizeCustomRules(rules)) {
        if (!rule.enabled) continue;
        let re: RegExp;
        try {
            const flags = sanitizeCustomRuleFlags(rule.flags);
            re = new RegExp(rule.pattern, flags.includes("g") ? flags : `${flags}g`);
        } catch {
            continue;
        }
        try {
            out = rule.includeCode ? out.replace(re, rule.replacement) : replaceOutsideCodeFences(out, re, rule.replacement);
        } catch {
            // 替换串非法时跳过该规则
        }
    }
    return out;
}

interface FenceState {
    char: string;
    len: number;
}

function fenceMarker(line: string): {indent: string; marker: string; rest: string; char: string; len: number} | null {
    const m = /^(\s{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return null;
    return {indent: m[1], marker: m[2], rest: m[3] || "", char: m[2][0], len: m[2].length};
}

function isClosingFence(line: string, state: FenceState): boolean {
    const m = fenceMarker(line);
    return !!m && m.char === state.char && m.len >= state.len && !m.rest.trim();
}

function mapOutsideFences(lines: string[], fn: (line: string, index: number) => string): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        out.push(fence ? line : fn(line, i));
    }
    return out;
}

/** 拆出 YAML frontmatter（包含首尾 --- 行）。 */
function splitFrontmatter(lines: string[]): {has: boolean; fm: string[]; body: string[]} {
    if (!lines.length || lines[0].trim() !== "---") return {has: false, fm: [], body: lines};
    for (let i = 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t === "---" || t === "...") {
            return {has: true, fm: lines.slice(0, i + 1), body: lines.slice(i + 1)};
        }
    }
    return {has: false, fm: [], body: lines};
}

function applyFrontmatter(fmLines: string[], cfg: LinterConfig): string[] {
    if (fmLines.length < 2) return fmLines;
    const open = fmLines[0];
    const close = fmLines[fmLines.length - 1];
    const inner = fmLines.slice(1, -1);

    interface Block {key: string; lines: string[]}
    const preamble: string[] = [];
    let blocks: Block[] = [];
    let cur: Block | null = null;

    for (const raw of inner) {
        let line = raw;
        if (cfg.frontmatterSpacing) {
            const km = /^([ \t]*)([^\s:#][^:]*):(.*)$/.exec(line);
            if (km && !/^\s*#/.test(line)) {
                const val = km[3].trim();
                line = `${km[1]}${km[2].trim()}:${val ? ` ${val}` : ""}`;
            } else {
                line = line.replace(/[ \t]+$/, "");
            }
        }
        const top = /^([A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff.-]*)\s*:/.exec(line);
        if (top) {
            cur = {key: top[1], lines: [line]};
            blocks.push(cur);
        } else if (cur) {
            cur.lines.push(line);
        } else {
            preamble.push(line);
        }
    }

    if (cfg.frontmatterDuplicate) {
        const lastIndex = new Map<string, number>();
        blocks.forEach((b, i) => lastIndex.set(b.key, i));
        blocks = blocks.filter((b, i) => lastIndex.get(b.key) === i);
    }
    if (cfg.frontmatterSort) {
        blocks = blocks.slice().sort((a, b) => a.key.localeCompare(b.key, "en"));
    }
    return [open, ...preamble, ...blocks.flatMap(b => b.lines), close];
}

function applyHeadingIncrement(lines: string[]): string[] {
    let prev = 0;
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})(#{1,6})(\s+)(.+)$/.exec(line);
        if (!m) return line;
        let level = m[2].length;
        if (prev > 0 && level > prev + 1) level = prev + 1;
        prev = level;
        return `${m[1]}${"#".repeat(level)}${m[3]}${m[4]}`;
    });
}

function applyHeadingBlank(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        const isHeading = !fence && /^\s{0,3}#{1,6}\s+/.test(line);
        if (!isHeading) {
            out.push(line);
            continue;
        }
        if (out.length && out[out.length - 1].trim() !== "") out.push("");
        out.push(line);
        if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
    }
    return out;
}

function applyTaskMarker(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])([ \t]*)(.*)$/.exec(line);
        if (!m) return line;
        const state = m[2] === " " ? " " : "x";
        return `${m[1]}${state}${m[3]}${m[5] ? ` ${m[5]}` : ""}`;
    });
}

function splitTableCells(line: string): string[] {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    const cells: string[] = [];
    let cur = "";
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === "|" && (i === 0 || s[i - 1] !== "\\")) {
            cells.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    cells.push(cur.trim());
    return cells;
}

function formatTableDelimiterCell(cell: string): string {
    const c = cell.trim();
    const m = /^(:?)(-+)(:?)$/.exec(c);
    if (!m) return c;
    return `${m[1]}${"-".repeat(Math.max(3, m[2].length))}${m[3]}`;
}

function isTableDelimiter(line: string): boolean {
    if (!line.includes("|") || !line.includes("-")) return false;
    const cells = splitTableCells(line);
    return cells.length >= 1 && cells.every(c => /^:?-+:?$/.test(c.trim()));
}

function applyTableFormat(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.includes("|") && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            let j = i;
            while (j < lines.length && lines[j].trim() !== "" && lines[j].includes("|")) {
                const cells = splitTableCells(lines[j]);
                const formatted = j === i + 1 ? cells.map(formatTableDelimiterCell) : cells;
                out.push(`| ${formatted.join(" | ")} |`);
                j++;
            }
            if (j < lines.length && lines[j].trim() !== "") out.push("");
            i = j - 1;
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyMathBlock(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let inMath = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        const trim = line.trim();
        if (inMath) {
            if (trim === "$$") {
                out.push("$$");
                inMath = false;
                if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            } else {
                out.push(line);
            }
            continue;
        }
        if (trim === "$$") {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            out.push("$$");
            inMath = true;
            continue;
        }
        if (trim.length > 4 && trim.startsWith("$$") && trim.endsWith("$$")) {
            const content = trim.slice(2, -2).trim();
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            out.push("$$");
            if (content) out.push(content);
            out.push("$$");
            if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyFootnoteFormat(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})\[\^([^\]]+)\]:[ \t]*(.*)$/.exec(line);
        if (!m) return line;
        const rest = m[3].trim();
        return `${m[1]}[^${m[2]}]:${rest ? ` ${rest}` : ""}`;
    });
}

function applyFootnoteOrder(lines: string[]): string[] {
    const defRe = /^\s{0,3}\[\^([^\]]+)\]:/;
    let firstDef = -1;
    let lastDef = -1;
    let hasNonDefTail = false;
    for (let i = 0; i < lines.length; i++) {
        if (defRe.test(lines[i])) {
            if (firstDef < 0) firstDef = i;
            lastDef = i;
        }
    }
    if (firstDef < 0) return lines;
    // 只处理集中在文末的脚注定义区；若定义之后还有正文则保持原样
    let tailStart = firstDef;
    for (let i = lastDef + 1; i < lines.length; i++) {
        if (lines[i].trim() !== "") hasNonDefTail = true;
    }
    if (hasNonDefTail) return lines;
    for (let i = firstDef - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.trim() === "" || defRe.test(line)) {
            tailStart = i;
        } else if (/^(?: {2,}|\t)/.test(line)) {
            tailStart = i;
        } else {
            break;
        }
    }
    const before = lines.slice(0, tailStart);
    const seg = lines.slice(tailStart);
    const blocks: {id: string; lines: string[]}[] = [];
    let curBlock: {id: string; lines: string[]} | null = null;
    for (const line of seg) {
        const m = defRe.exec(line);
        if (m) {
            curBlock = {id: m[1], lines: [line]};
            blocks.push(curBlock);
        } else if (curBlock) {
            curBlock.lines.push(line);
        } else if (line.trim() !== "") {
            return lines;
        }
    }
    if (blocks.length < 2) return lines;
    const refOrder = new Map<string, number>();
    const bodyText = before.join("\n");
    const refRe = /\[\^([^\]]+)\](?!:)/g;
    let mm: RegExpExecArray | null;
    let idx = 0;
    while ((mm = refRe.exec(bodyText))) {
        if (!refOrder.has(mm[1])) refOrder.set(mm[1], idx++);
    }
    const ordered = blocks
        .map((b, i) => ({b, i, r: refOrder.has(b.id) ? refOrder.get(b.id)! : 1e9 + i}))
        .sort((a, b) => a.r - b.r)
        .map(x => x.b.lines.join("\n"));
    const needBlank = before.length > 0 && before[before.length - 1].trim() !== "";
    return [...before, ...(needBlank ? [""] : []), ...ordered.join("\n\n").split("\n")];
}

function applyEmphasisSpacing(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (!line.includes("*") && !line.includes("_") && !line.includes("~")) return line;
        const parts = line.split(/(`+[^`]*`+)/g);
        return parts.map((part, i) => {
            if (i % 2 === 1) return part;
            return part
                .replace(/__([^_\n]+?)__/g, "**$1**")
                .replace(/\*\*[ \t]+([^*\n]+?)[ \t]+\*\*/g, "**$1**")
                .replace(/\*\*[ \t]+([^*\n]+?)\*\*/g, "**$1**")
                .replace(/\*\*([^*\n]+?)[ \t]+\*\*/g, "**$1**")
                .replace(/~~[ \t]+([^~\n]+?)[ \t]+~~/g, "~~$1~~")
                .replace(/~~[ \t]+([^~\n]+?)~~/g, "~~$1~~")
                .replace(/~~([^~\n]+?)[ \t]+~~/g, "~~$1~~");
        }).join("");
    });
}

function applyFenceFormat(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (!fence && fm) {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            const info = fm.rest.trim().replace(/^([^\s]+)/, m => m.toLowerCase());
            out.push(`${fm.indent}${fm.marker}${info ? ` ${info}` : ""}`);
            fence = {char: fm.char, len: fm.len};
            continue;
        }
        if (fence && fm && fm.char === fence.char && fm.len >= fence.len && !fm.rest.trim()) {
            out.push(`${fm.indent}${fm.marker}`);
            fence = null;
            if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyTrailingSpace(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => line.replace(/[ \t]+$/, m => (m === "  " ? "  " : "")));
}

function applyBlankLines(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let blank = false;
    for (const line of lines) {
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                blank = false;
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                blank = false;
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.trim() === "") {
            if (blank || out.length === 0) continue;
            blank = true;
            out.push("");
        } else {
            blank = false;
            out.push(line);
        }
    }
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    return out;
}

export interface LinterResult {
    text: string;
    changed: boolean;
    beforeLines: number;
    afterLines: number;
}

export function lintMarkdown(text: string, cfgIn: Partial<LinterConfig> | null | undefined): LinterResult {
    const cfg = normalizeLinterConfig(cfgIn);
    const original = String(text ?? "");
    const hadFinalNewline = /\r?\n$/.test(original);
    let work = original;
    if (cfg.lineEndings) work = work.replace(/\r\n?/g, "\n");
    const crlf = !cfg.lineEndings && /\r\n/.test(original);

    let lines = work.split(/\r?\n/);
    if (hadFinalNewline && lines.length && lines[lines.length - 1] === "") lines.pop();

    const {has, fm, body: originalBody} = splitFrontmatter(lines);
    let fmOut = has ? fm : [];
    if (has && (cfg.frontmatterSpacing || cfg.frontmatterDuplicate || cfg.frontmatterSort)) {
        fmOut = applyFrontmatter(fm, cfg);
    }
    let body = has ? originalBody : lines;
    if (cfg.headingIncrement) body = applyHeadingIncrement(body);
    if (cfg.headingBlank) body = applyHeadingBlank(body);
    if (cfg.taskMarker) body = applyTaskMarker(body);
    if (cfg.tableFormat) body = applyTableFormat(body);
    if (cfg.mathBlock) body = applyMathBlock(body);
    if (cfg.footnoteFormat) body = applyFootnoteFormat(body);
    if (cfg.footnoteOrder) body = applyFootnoteOrder(body);
    if (cfg.emphasisSpacing) body = applyEmphasisSpacing(body);
    if (cfg.fenceFormat) body = applyFenceFormat(body);
    if (cfg.trailingSpace) body = applyTrailingSpace(body);
    if (cfg.blankLines) body = applyBlankLines(body);

    let outLines: string[];
    if (has) {
        const cleanBody = body.slice();
        while (cleanBody.length && cleanBody[0].trim() === "") cleanBody.shift();
        outLines = cleanBody.length ? [...fmOut, "", ...cleanBody] : fmOut;
    } else {
        outLines = body;
    }
    // 去掉前面可能多出来的空行（frontmatter 后的空行由上面统一补一个）
    let out = outLines.join("\n");
    if (cfg.customRules && cfg.customRules.length) out = applyCustomRules(out, cfg.customRules);
    if (hadFinalNewline && out) out += "\n";
    if (crlf) out = out.replace(/\n/g, "\r\n");
    return {
        text: out,
        changed: out !== original,
        beforeLines: original.split(/\r?\n/).length - (hadFinalNewline ? 1 : 0),
        afterLines: out.split(/\r?\n/).length - (hadFinalNewline && out ? 1 : 0),
    };
}