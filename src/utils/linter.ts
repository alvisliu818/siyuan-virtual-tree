// 规则化笔记格式化（参考 Obsidian Linter 的按功能最小可用实现）。
// 与 doc-clean 清洗互补：这里聚焦 YAML frontmatter、标题层级、任务复选框、表格、
// 数学块、脚注与代码围栏等结构化规则；所有处理本地完成，不改代码块内部。
export type LinterRuleId =
    | "lineEndings"
    | "frontmatterSpacing"
    | "frontmatterDuplicate"
    | "frontmatterSort"
    | "frontmatterCompact"
    | "headingIncrement"
    | "headingBlank"
    | "headingTrailingPunct"
    | "fileNameHeading"
    | "taskMarker"
    | "tableFormat"
    | "mathBlock"
    | "unorderedListStyle"
    | "listMarkerSpace"
    | "orderedListRenumber"
    | "removeConsecutiveListMarkers"
    | "removeEmptyListMarkers"
    | "removeListBlankLines"
    | "linkSpacing"
    | "noBareUrls"
    | "blockquoteSpace"
    | "footnoteFormat"
    | "footnoteOrder"
    | "footnoteBottom"
    | "footnoteReindex"
    | "emphasisSpacing"
    | "fenceFormat"
    | "cjkLatinSpacing"
    | "trailingSpace"
    | "blankLines"
    | "finalNewline";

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
    {id: "frontmatterCompact", label: "YAML 压缩空行与行尾空白", description: "去掉 frontmatter 内部的空行和行尾空白，关闭 `---` 后统一保留一个空行", group: "YAML Frontmatter", defaultOn: false},
    {id: "headingIncrement", label: "标题层级不跳级", description: "标题级别一次最多比上一个标题深一级，例如 H2 后直接出现 H4 会改为 H3", group: "标题与结构", defaultOn: true},
    {id: "headingBlank", label: "标题前后留空行", description: "确保 ATX 标题前后各有一个空行（文首/文末与代码块内除外）", group: "标题与结构", defaultOn: true},
    {id: "headingTrailingPunct", label: "去掉标题末尾标点", description: "去除 ATX 标题末尾的句号、逗号、分号、冒号、叹号、问号（中英文）", group: "标题与结构", defaultOn: false},
    {id: "fileNameHeading", label: "无一级标题时插入文件名标题", description: "全文没有 H1 时，在正文开头插入 `# 文件名`（对话框会传入当前文件名）", group: "标题与结构", defaultOn: false},
    {id: "taskMarker", label: "任务复选框规范", description: "`[X]` 统一成 `[x]`，并保证复选框 `]` 后与任务内容之间有一个空格", group: "列表 / 表格", defaultOn: true},
    {id: "tableFormat", label: "表格管道对齐", description: "表格行统一为 `| 单元格 | 单元格 |`，分隔行连字符至少 3 个，并在表格前后留空行", group: "列表 / 表格", defaultOn: true},
    {id: "mathBlock", label: "数学块 $$ 规范", description: "`$$公式$$` 拆成独立的 `$$` 行，数学块前后留空行；块内公式不改动", group: "列表 / 表格", defaultOn: true},
    {id: "unorderedListStyle", label: "无序列表统一用 -", description: "把行首无序列表的 `*` / `+` 统一成 `-`；跳过 `* * *` 等分隔线", group: "列表 / 表格", defaultOn: false},
    {id: "listMarkerSpace", label: "列表标记后只留一个空格", description: "把 `-   item`、`1.  item` 等标记后的多个空格/Tab 收成一个空格", group: "列表 / 表格", defaultOn: true},
    {id: "orderedListRenumber", label: "有序列表顺序重新编号", description: "按同级列表顺序重排 `1.` / `1)` 编号，嵌套层级各自从 1 开始，保留原分隔符", group: "列表 / 表格", defaultOn: false},
    {id: "removeConsecutiveListMarkers", label: "移除连续重复列表标记", description: "把 `- - item`、`1. - item` 这类连续标记压成一个 `- item`", group: "列表 / 表格", defaultOn: false},
    {id: "removeEmptyListMarkers", label: "移除空列表项", description: "删除只有列表标记、没有内容的行", group: "列表 / 表格", defaultOn: true},
    {id: "removeListBlankLines", label: "移除列表项之间的空行", description: "相邻两个列表项之间夹着的空行会被移除，保持列表紧凑", group: "列表 / 表格", defaultOn: false},
    {id: "linkSpacing", label: "清理 Markdown 链接内空格", description: "`[ 文本 ]( 地址 )` 规范成 `[文本](地址)`，保留标题与图片语法", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "noBareUrls", label: "裸 URL 包成自动链接", description: "把正文中的裸 `http(s)://` 地址改成 `<https://…>`，跳过代码、Markdown 链接与已有自动链接", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "blockquoteSpace", label: "引用块 > 后留空格", description: "把 `>文本`、`>>文本` 规范成 `> 文本`、`> > 文本`", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "footnoteFormat", label: "脚注定义规范", description: "`[^id]: 内容` 冒号后统一一个空格；不改变脚注编号与内容", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "footnoteOrder", label: "脚注按引用顺序排列", description: "当脚注定义集中在文末连续区域时，按正文首次引用顺序重排定义块", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "footnoteBottom", label: "脚注定义集中到文末", description: "把散落在正文各处的脚注定义（含缩进续行）移动到文末", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "footnoteReindex", label: "脚注重新编号", description: "按正文首次引用顺序把脚注标签重排为 1、2、3…，并同步所有引用与定义", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "emphasisSpacing", label: "强调符号内部去空格", description: "`** 文本 **` → `**文本**`，`__文本__` → `**文本**`，`~~ 文本 ~~` 同步规范化；跳过行内代码", group: "正文格式", defaultOn: true},
    {id: "fenceFormat", label: "代码围栏语言与空行", description: "围栏语言小写、去掉信息串首尾空白，并在代码块前后留空行；代码内容不改动", group: "代码块与空白", defaultOn: true},
    {id: "lineEndings", label: "统一 LF 换行", description: "把 CRLF / CR 换行统一成 LF", group: "代码块与空白", defaultOn: true},
    {id: "cjkLatinSpacing", label: "中英文/数字之间加空格", description: "在中文（含日韩）与英文字母、数字交界处补一个空格；跳过行内代码与 URL", group: "代码块与空白", defaultOn: false},
    {id: "trailingSpace", label: "清理行尾空白", description: "删除行尾空格/Tab；保留恰好两个空格（Markdown 硬换行），代码块内不动", group: "代码块与空白", defaultOn: true},
    {id: "blankLines", label: "压缩连续空行", description: "把连续多个空行压成一个，去掉文末多余空行；代码块内不动", group: "代码块与空白", defaultOn: true},
    {id: "finalNewline", label: "文末保留一个换行", description: "确保非空文档以单个换行结尾，去掉多余文末空行", group: "代码块与空白", defaultOn: true},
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
        if (cfg.frontmatterCompact && raw.trim() === "") continue;
        let line = raw;
        if (cfg.frontmatterCompact) line = line.replace(/[ \t]+$/, "");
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

/** 按行处理，但把行内 `代码` 片段排除在回调之外。 */
function mapLineOutsideInlineCode(line: string, fn: (chunk: string) => string): string {
    if (!line.includes("`")) return fn(line);
    const parts = line.split(/(`+[^`]*`+)/g);
    return parts.map((part, i) => (i % 2 === 1 ? part : fn(part))).join("");
}

function applyHeadingTrailingPunct(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})(#{1,6})(\s+)(.+?)([ \t]*#*[ \t]*)$/.exec(line);
        if (!m) return line;
        const hashes = m[5] || "";
        const closed = hashes.trim() !== "";
        const text = (closed ? m[4] : m[4]).replace(/[.,;:!?，。；：！？、]+$/u, "").replace(/[ \t]+$/, "");
        if (!text.trim()) return line;
        return `${m[1]}${m[2]}${m[3]}${text}${closed ? hashes : ""}`;
    });
}

function applyBlockquoteSpace(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})((?:>[ \t]*)+)(.*)$/.exec(line);
        if (!m) return line;
        const depth = (m[2].match(/>/g) || []).length;
        if (depth < 1) return line;
        const rest = m[3].replace(/[ \t]+$/, "");
        if (!rest.trim()) return `${m[1]}${"> ".repeat(depth).trimEnd()}`;
        return `${m[1]}${Array(depth).fill(">").join(" ")} ${rest.trimStart()}`;
    });
}

function isThematicBreakLine(line: string): boolean {
    return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function applyUnorderedListStyle(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (isThematicBreakLine(line)) return line;
        const m = /^(\s*)([*+])([ \t]+)(.*)$/.exec(line);
        if (!m) return line;
        return `${m[1]}-${m[3]}${m[4]}`;
    });
}

function applyListMarkerSpace(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (isThematicBreakLine(line)) return line;
        const m = /^(\s*)([-*+]|\d+[.)])([ \t]+)(.*)$/.exec(line);
        if (!m) return line;
        const rest = m[4].trimStart();
        if (!rest) return `${m[1]}${m[2]}`;
        return `${m[1]}${m[2]} ${rest}`;
    });
}

function applyRemoveConsecutiveListMarkers(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        let cur = line;
        for (let n = 0; n < 6; n++) {
            const m = /^(\s*)([-*+]|\d+[.)])([ \t]+)([-*+]|\d+[.)])([ \t]+)(.+)$/.exec(cur);
            if (!m) break;
            if (isThematicBreakLine(cur)) break;
            const secondIsCheckbox = /^\[[ xX]\]/.test(m[6]);
            if (secondIsCheckbox) break;
            cur = `${m[1]}${m[2]} ${m[6]}`;
        }
        return cur;
    });
}

function applyRemoveEmptyListMarkers(lines: string[]): string[] {
    const DROP = "\u0000SYFE_DROP_EMPTY_LIST\u0000";
    return mapOutsideFences(lines, (line) => (/^\s*(?:[-*+]|\d+[.)])\s*$/.test(line) ? DROP : line))
        .filter((line) => line !== DROP);
}

function applyRemoveListBlankLines(lines: string[]): string[] {
    const itemRe = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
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
        if (line.trim() === "") {
            let prev = out.length - 1;
            while (prev >= 0 && out[prev].trim() === "") prev--;
            let next = i + 1;
            while (next < lines.length && lines[next].trim() === "") next++;
            if (prev >= 0 && next < lines.length && itemRe.test(out[prev]) && itemRe.test(lines[next])) {
                continue;
            }
        }
        out.push(line);
    }
    return out;
}

function applyOrderedListRenumber(lines: string[]): string[] {
    const counters = new Map<number, number>();
    return mapOutsideFences(lines, (line, index) => {
        if (line.trim() === "") return line;
        const m = /^(\s*)(\d+)([.)])([ \t]+)(.*)$/.exec(line);
        if (!m) {
            // 缩进续行不打断当前列表；顶格正文重置所有层级计数
            if (!/^(?: {2,}|\t)/.test(line)) counters.clear();
            return line;
        }
        const indent = m[1].replace(/\t/g, "    ").length;
        for (const key of Array.from(counters.keys())) {
            if (key > indent) counters.delete(key);
        }
        const next = (counters.get(indent) || 0) + 1;
        counters.set(indent, next);
        return `${m[1]}${next}${m[3]}${m[4]}${m[5]}`;
    });
}

function applyLinkSpacing(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) =>
        chunk.replace(/(!?)\[([^\]\n]*)\]\(([^)\n]*)\)/g, (_all, bang: string, label: string, target: string) => {
            const trimmedLabel = label.trim();
            const trimmedTarget = target.trim();
            if (!trimmedLabel && !trimmedTarget) return `${bang}[]()`;
            return `${bang}[${trimmedLabel}](${trimmedTarget})`;
        }),
    ));
}

function wrapBareUrlsInChunk(chunk: string): string {
    if (!/https?:\/\//i.test(chunk)) return chunk;
    const stash: string[] = [];
    const stashPush = (s: string) => {
        const token = `\u0000SYFE_LINK_${stash.length}\u0000`;
        stash.push(s);
        return token;
    };
    let work = chunk
        .replace(/!?\[[^\]\n]*\]\([^)\n]*\)/g, m => stashPush(m))
        .replace(/<https?:\/\/[^>\s]+>/gi, m => stashPush(m));
    work = work.replace(/https?:\/\/[^\s<>"'\u3000]+/gi, (raw) => {
        let url = raw;
        let tail = "";
        const trailing = /[.,;:!?，。；：！？、]+$/u.exec(url);
        if (trailing) {
            tail = trailing[0] + tail;
            url = url.slice(0, -trailing[0].length);
        }
        while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
            tail = ")" + tail;
            url = url.slice(0, -1);
        }
        if (!url) return raw;
        return `<${url}>${tail}`;
    });
    return work.replace(/\u0000SYFE_LINK_(\d+)\u0000/g, (_m, i: string) => stash[Number(i)] ?? "");
}

function applyNoBareUrls(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, wrapBareUrlsInChunk));
}

function applyFootnoteBottom(lines: string[]): string[] {
    const defRe = /^\s{0,3}\[\^([^\]]+)\]:/;
    const body: string[] = [];
    const defs: string[] = [];
    let fence: FenceState | null = null;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                body.push(line);
                i++;
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                body.push(line);
                i++;
                continue;
            }
        }
        if (fence) {
            body.push(line);
            i++;
            continue;
        }
        if (defRe.test(line)) {
            const block: string[] = [line];
            i++;
            while (i < lines.length) {
                const next = lines[i];
                if (defRe.test(next) || fenceMarker(next)) break;
                if (next.trim() === "") {
                    let look = i + 1;
                    while (look < lines.length && lines[look].trim() === "") look++;
                    if (look < lines.length && /^(?: {2,}|\t)/.test(lines[look]) && !defRe.test(lines[look])) {
                        block.push("");
                        i++;
                        continue;
                    }
                    break;
                }
                if (/^(?: {2,}|\t)/.test(next)) {
                    block.push(next);
                    i++;
                    continue;
                }
                break;
            }
            defs.push(block.join("\n"));
            continue;
        }
        body.push(line);
        i++;
    }
    if (!defs.length) return lines;
    while (body.length && body[body.length - 1].trim() === "") body.pop();
    return [...body, ...(body.length ? [""] : []), ...defs.join("\n\n").split("\n")];
}

function applyFootnoteReindex(lines: string[]): string[] {
    const defRe = /^\s{0,3}\[\^([^\]]+)\]:/;
    const refRe = /\[\^([^\]\n]+)\](?!:)/g;
    const defOrder: string[] = [];
    const defSet = new Set<string>();
    for (const line of lines) {
        const m = defRe.exec(line);
        if (m && !defSet.has(m[1])) {
            defSet.add(m[1]);
            defOrder.push(m[1]);
        }
    }
    if (!defOrder.length) return lines;
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const line of lines) {
        if (defRe.test(line)) continue;
        const cleaned = line.replace(/(`+[^`]*`+)/g, m => " ".repeat(m.length));
        refRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = refRe.exec(cleaned))) {
            const id = m[1];
            if (defSet.has(id) && !seen.has(id)) {
                seen.add(id);
                ordered.push(id);
            }
        }
    }
    for (const id of defOrder) {
        if (!seen.has(id)) {
            seen.add(id);
            ordered.push(id);
        }
    }
    const map = new Map<string, string>();
    ordered.forEach((id, idx) => map.set(id, String(idx + 1)));
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) =>
        chunk.replace(/\[\^([^\]\n]+)\]/g, (all, id: string) => {
            const n = map.get(id);
            return n ? `[^${n}]` : all;
        }),
    ));
}

function applyCjkLatinSpacing(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) => {
        if (!/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(chunk)) return chunk;
        const parts = chunk.split(/(https?:\/\/[^\s<>"']+)/gi);
        return parts.map((part, i) => {
            if (i % 2 === 1) return part;
            return part
                .replace(/([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])([A-Za-z0-9])/g, "$1 $2")
                .replace(/([A-Za-z0-9])([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])/g, "$1 $2");
        }).join("");
    }));
}

function hasH1OutsideFences(lines: string[]): boolean {
    let fence: FenceState | null = null;
    for (const line of lines) {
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
        if (!fence && /^\s{0,3}#\s+\S/.test(line)) return true;
    }
    return false;
}

function applyFileNameHeading(body: string[], fileName: string | undefined): string[] {
    const name = String(fileName || "").trim().replace(/\.md$/i, "").trim();
    if (!name || hasH1OutsideFences(body)) return body;
    return [`# ${name}`, "", ...body];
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

export interface LintMarkdownOptions {
    /** 当前文件名（用于 fileNameHeading 规则，可含 .md 后缀）。 */
    fileName?: string;
}

export function lintMarkdown(text: string, cfgIn: Partial<LinterConfig> | null | undefined, opts?: LintMarkdownOptions): LinterResult {
    const cfg = normalizeLinterConfig(cfgIn);
    const original = String(text ?? "");
    const hadFinalNewline = /\r?\n$/.test(original);
    let work = original;
    if (cfg.lineEndings) work = work.replace(/\r\n?/g, "\n");
    const crlf = !cfg.lineEndings && /\r\n/.test(original);

    let lines = work.split(/\r?\n/);
    if ((hadFinalNewline || cfg.finalNewline) && lines.length && lines[lines.length - 1] === "") lines.pop();

    const {has, fm, body: originalBody} = splitFrontmatter(lines);
    let fmOut = has ? fm : [];
    if (has && (cfg.frontmatterSpacing || cfg.frontmatterDuplicate || cfg.frontmatterSort || cfg.frontmatterCompact)) {
        fmOut = applyFrontmatter(fm, cfg);
    }
    let body = has ? originalBody : lines;
    if (cfg.fileNameHeading) body = applyFileNameHeading(body, opts?.fileName);
    if (cfg.headingIncrement) body = applyHeadingIncrement(body);
    if (cfg.headingBlank) body = applyHeadingBlank(body);
    if (cfg.headingTrailingPunct) body = applyHeadingTrailingPunct(body);
    if (cfg.taskMarker) body = applyTaskMarker(body);
    if (cfg.tableFormat) body = applyTableFormat(body);
    if (cfg.mathBlock) body = applyMathBlock(body);
    if (cfg.footnoteBottom) body = applyFootnoteBottom(body);
    if (cfg.footnoteFormat) body = applyFootnoteFormat(body);
    if (cfg.footnoteOrder) body = applyFootnoteOrder(body);
    if (cfg.footnoteReindex) body = applyFootnoteReindex(body);
    if (cfg.unorderedListStyle) body = applyUnorderedListStyle(body);
    if (cfg.removeConsecutiveListMarkers) body = applyRemoveConsecutiveListMarkers(body);
    if (cfg.listMarkerSpace) body = applyListMarkerSpace(body);
    if (cfg.orderedListRenumber) body = applyOrderedListRenumber(body);
    if (cfg.removeEmptyListMarkers) body = applyRemoveEmptyListMarkers(body);
    if (cfg.removeListBlankLines) body = applyRemoveListBlankLines(body);
    if (cfg.linkSpacing) body = applyLinkSpacing(body);
    if (cfg.noBareUrls) body = applyNoBareUrls(body);
    if (cfg.blockquoteSpace) body = applyBlockquoteSpace(body);
    if (cfg.emphasisSpacing) body = applyEmphasisSpacing(body);
    if (cfg.fenceFormat) body = applyFenceFormat(body);
    if (cfg.cjkLatinSpacing) body = applyCjkLatinSpacing(body);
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
    if (cfg.finalNewline) {
        while (out.endsWith("\n")) out = out.slice(0, -1);
    }
    if (cfg.customRules && cfg.customRules.length) out = applyCustomRules(out, cfg.customRules);
    if ((hadFinalNewline || cfg.finalNewline) && out) out += "\n";
    if (crlf) out = out.replace(/\n/g, "\r\n");
    return {
        text: out,
        changed: out !== original,
        beforeLines: original.split(/\r?\n/).length - (hadFinalNewline ? 1 : 0),
        afterLines: out.split(/\r?\n/).length - ((hadFinalNewline || cfg.finalNewline) && out ? 1 : 0),
    };
}