// 标题工具（从 obsidian-my-obsidian 的 heading-tools 模块迁移）。
//
// 纯函数层：标题解析、按 H1~H6 拆分、按文件/目录/同名标题合并、展开标题链接。
// 所有函数只依赖字符串，不依赖思源运行时，便于单独验证。
import {basename} from "./path";

export interface Heading {
    level: number;
    text: string;
    /** 0-based 行号。 */
    line: number;
}

export interface MarkdownSection {
    heading: string;
    level: number;
    /** 包含标题行的原始正文（不含 frontmatter）。 */
    body: string;
    startLine: number;
    endLine: number;
}

export interface SplitResult {
    intro: string;
    sections: MarkdownSection[];
    headings: Heading[];
}

export interface ParsedFrontmatter {
    raw: string;
    body: string;
}

export interface SplitOptions {
    /** 1-6；只在这些级别的标题处切开。 */
    level: number;
    /** 子笔记是否保留标题行。 */
    keepHeading: boolean;
    /** 把切出来的标题统一成 H1，并把下面的标题整体上移。 */
    normalizeHeadingLevel: boolean;
    /** 子笔记继承原文 frontmatter（去掉 aliases 等会冲突的键）。 */
    inheritFrontmatter: boolean;
    /** 文件名前面加 01- 这样的序号。 */
    prefixWithIndex: boolean;
}

export const DEFAULT_SPLIT_OPTIONS: SplitOptions = {
    level: 2,
    keepHeading: true,
    normalizeHeadingLevel: true,
    inheritFrontmatter: true,
    prefixWithIndex: true,
};

export interface MergeOptions {
    /** 每篇源笔记在合并稿里的标题级别。 */
    headingLevel: number;
    /** 用文件名做标题；false 时若正文已有 H1 就用正文 H1。 */
    titleFromFilename: boolean;
    /** 每篇源笔记后面加一条来源链接。 */
    addSourceLink: boolean;
    /** 合并时把源笔记里的标题整体降一级，避免和合并稿标题打架。 */
    demoteSourceHeadings: boolean;
}

export const DEFAULT_MERGE_OPTIONS: MergeOptions = {
    headingLevel: 1,
    titleFromFilename: true,
    addSourceLink: true,
    demoteSourceHeadings: true,
};

export function splitFrontmatter(content: string): ParsedFrontmatter {
    const lines = String(content ?? "").split(/\r?\n/);
    if (lines[0]?.trim() !== "---") return {raw: "", body: String(content ?? "")};
    for (let i = 1; i < lines.length; i++) {
        if (lines[i].trim() === "---") {
            return {raw: lines.slice(0, i + 1).join("\n"), body: lines.slice(i + 1).join("\n")};
        }
    }
    return {raw: "", body: String(content ?? "")};
}

export function parseHeadings(content: string): Heading[] {
    const lines = String(content ?? "").split(/\r?\n/);
    const headings: Heading[] = [];
    let fence: {char: string; len: number} | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fence) {
            if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.len) fence = null;
            continue;
        }
        if (fenceMatch) {
            fence = {char: fenceMatch[1][0], len: fenceMatch[1].length};
            continue;
        }
        const m = line.match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
        if (!m) continue;
        headings.push({level: m[1].length, text: m[2].trim(), line: i});
    }
    return headings;
}

export function splitMarkdownByHeadings(content: string, level = 2): SplitResult {
    const {body} = splitFrontmatter(content);
    const lines = body.split(/\r?\n/);
    const headings = parseHeadings(body);
    const targets = headings.filter(h => h.level === level);
    if (targets.length === 0) return {intro: "", sections: [], headings};
    const introEnd = targets[0].line;
    const intro = lines.slice(0, introEnd).join("\n").trim();
    const sections: MarkdownSection[] = [];
    for (let i = 0; i < targets.length; i++) {
        const start = targets[i].line;
        let end = lines.length;
        for (let j = i + 1; j < headings.length; j++) {
            const h = headings[j];
            if (h.line > start && h.level <= level) {
                end = h.line;
                break;
            }
        }
        sections.push({
            heading: targets[i].text,
            level,
            body: lines.slice(start, end).join("\n").trim(),
            startLine: start,
            endLine: end,
        });
    }
    return {intro, sections, headings};
}

export function cleanHeadingText(text: string): string {
    return String(text ?? "")
        .replace(/!\[\[([^\]]+)\]\]/g, "$1")
        .replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_m, target: string, alias?: string) => alias || target)
        .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
        .replace(/[*_~`>#]/g, "")
        .replace(/<[^>]+>/g, "")
        .replace(/\s+/g, " ")
        .trim();
}

export function sanitizeFilename(name: string): string {
    let s = cleanHeadingText(name)
        .replace(/[\\/:*?"<>|]/g, "-")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^[.\s-]+|[.\s-]+$/g, "");
    if (!s) s = "未命名";
    if (s.length > 80) s = s.slice(0, 80).trim();
    return s;
}

export function shiftHeadingLevels(content: string, delta: number): string {
    if (!delta) return content;
    const lines = String(content ?? "").split(/\r?\n/);
    let fence: {char: string; len: number} | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fence) {
            if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.len) fence = null;
            continue;
        }
        if (fenceMatch) {
            fence = {char: fenceMatch[1][0], len: fenceMatch[1].length};
            continue;
        }
        const m = line.match(/^(#{1,6})(\s+.*)$/);
        if (!m) continue;
        const level = Math.max(1, Math.min(6, m[1].length + delta));
        lines[i] = "#".repeat(level) + m[2];
    }
    return lines.join("\n");
}

function stripFirstHeading(body: string, level: number, heading: string): string {
    const lines = body.split(/\r?\n/);
    if (lines.length === 0) return body;
    const first = lines[0].match(/^(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (first && first[1].length === level && first[2].trim() === heading.trim()) {
        return lines.slice(1).join("\n").replace(/^\s*\n/, "");
    }
    return body;
}

export interface BuildChildOptions extends SplitOptions {
    /** 原笔记路径/文件名，用于来源链接。 */
    sourceName: string;
    /** 原文 frontmatter 原文（含 --- 行）。 */
    sourceFrontmatter: string;
}

export function cleanInheritedFrontmatter(raw: string, sourceName: string): string {
    if (!raw) return "";
    const lines = raw.split(/\r?\n/);
    if (lines[0]?.trim() !== "---" || lines[lines.length - 1]?.trim() !== "---") return "";
    const inner = lines.slice(1, -1);
    const out: string[] = [];
    let skipping = false;
    let skipIndent = 0;
    for (const line of inner) {
        const keyMatch = line.match(/^([A-Za-z0-9_-]+)\s*:/);
        if (keyMatch) {
            const key = keyMatch[1].toLocaleLowerCase();
            skipping = ["aliases", "alias", "cssclasses", "split-from", "split-heading"].includes(key);
            skipIndent = (line.match(/^\s*/)?.[0].length ?? 0) + 1;
            if (!skipping) out.push(line);
            continue;
        }
        if (skipping) {
            const indent = line.match(/^\s*/)?.[0].length ?? 0;
            if (indent >= skipIndent || line.trim().startsWith("-")) continue;
            skipping = false;
        }
        out.push(line);
    }
    out.push(`split-from: ${JSON.stringify(sourceName)}`);
    return ["---", ...out, "---"].join("\n");
}

export function buildSplitChildContent(section: MarkdownSection, options: BuildChildOptions): string {
    let body = section.body;
    if (!options.keepHeading) body = stripFirstHeading(body, section.level, section.heading);
    if (options.normalizeHeadingLevel && body.trim()) {
        // 无论保留不保留顶层标题，子标题都相对本节上移：H2 节里的 H3 → H2。
        body = shiftHeadingLevels(body, 1 - section.level);
    }
    body = body.trim();
    const parts: string[] = [];
    if (options.inheritFrontmatter && options.sourceFrontmatter) {
        parts.push(cleanInheritedFrontmatter(options.sourceFrontmatter, options.sourceName));
    }
    parts.push(body);
    if (options.sourceName) parts.push(`> 来源：[[${options.sourceName}]]`);
    return `${parts.filter(Boolean).join("\n\n")}\n`;
}

export interface IndexLink {
    heading: string;
    /** 库内路径，不含 .md。 */
    link: string;
}

export function buildSplitIndexContent(
    originalContent: string,
    links: IndexLink[],
    title: string,
): string {
    const {raw, body} = splitFrontmatter(originalContent);
    const intro = body.split(/\r?\n/).slice(0, 12).join("\n").trim();
    const lines: string[] = [];
    if (raw) lines.push(raw, "");
    lines.push(`# ${title}`, "", "## 拆分笔记", "");
    for (const item of links) lines.push(`- [[${item.link}|${item.heading}]]`);
    if (intro && !/^#\s/m.test(intro)) {
        lines.push("", "## 原文开头", "", intro);
    }
    return `${lines.join("\n").trim()}\n`;
}

export interface MergeSource {
    path: string;
    name: string;
    content: string;
}

function sourceBody(content: string): string {
    return splitFrontmatter(content).body.replace(/^\s*\n/, "");
}

function frontmatterWithoutMergeKeys(raw: string): string[] {
    const lines = raw.split(/\r?\n/);
    if (lines[0]?.trim() !== "---" || lines[lines.length - 1]?.trim() !== "---") return [];
    const inner = lines.slice(1, -1);
    const out: string[] = [];
    let skipping = false;
    for (const line of inner) {
        if (/^merged-(from|at)\s*:/i.test(line)) {
            skipping = true;
            continue;
        }
        if (skipping) {
            if (/^\s+-\s+/.test(line) || /^\s{2,}\S/.test(line)) continue;
            skipping = false;
        }
        out.push(line);
    }
    return out;
}

function firstHeadingText(body: string): string | null {
    const h = parseHeadings(body)[0];
    return h ? h.text : null;
}

function demoteForMerge(body: string, topLevel: number): string {
    const headings = parseHeadings(body);
    if (headings.length === 0) return body;
    const minLevel = Math.min(...headings.map(h => h.level));
    const delta = Math.max(0, topLevel + 1 - minLevel);
    return shiftHeadingLevels(body, delta);
}

function stripLeadingHeadingIfRedundant(body: string, title: string): string {
    const h = parseHeadings(body)[0];
    if (!h || h.line !== 0) return body;
    const same = h.text === title || title.includes(h.text) || h.text.includes(title);
    return same ? stripFirstHeading(body, h.level, h.text).trim() : body;
}

export function mergeNotesByFile(sources: MergeSource[], options: MergeOptions): string {
    const parts: string[] = [];
    const firstFm = sources[0] ? splitFrontmatter(sources[0].content).raw : "";
    const sourceNames = sources.map(s => s.name);
    if (firstFm) {
        const out = frontmatterWithoutMergeKeys(firstFm);
        out.push("merged-from:");
        for (const name of sourceNames) out.push(`  - ${JSON.stringify(name)}`);
        out.push(`merged-at: ${JSON.stringify(new Date().toISOString())}`);
        parts.push(["---", ...out, "---"].join("\n"));
    } else {
        parts.push(
            [
                "---",
                "merged-from:",
                ...sourceNames.map(name => `  - ${JSON.stringify(name)}`),
                `merged-at: ${JSON.stringify(new Date().toISOString())}`,
                "---",
            ].join("\n"),
        );
    }
    for (const source of sources) {
        let body = sourceBody(source.content).trim();
        const bodyTitle = firstHeadingText(body);
        const title = options.titleFromFilename ? source.name : bodyTitle || source.name;
        if (options.titleFromFilename) {
            body = stripLeadingHeadingIfRedundant(body, title);
        } else if (bodyTitle) {
            body = stripFirstHeading(body, 1, bodyTitle).trim();
        }
        if (options.demoteSourceHeadings) body = demoteForMerge(body, options.headingLevel);
        parts.push(`${"#".repeat(options.headingLevel)} ${title}`);
        if (body) parts.push(body);
        if (options.addSourceLink) parts.push(`> 来源：[[${source.name}]]`);
    }
    return `${parts.filter(Boolean).join("\n\n")}\n`;
}

export interface HeadingGroup {
    heading: string;
    level: number;
    blocks: Array<{source: string; body: string}>;
}

/** 按同名标题合并：每个标题只出现一次，下面按来源顺序拼内容。 */
export function mergeNotesByHeading(sources: MergeSource[], level = 2, options: MergeOptions): string {
    const groups = new Map<string, HeadingGroup>();
    const intros: Array<{source: string; body: string}> = [];
    for (const source of sources) {
        const body = sourceBody(source.content);
        const result = splitMarkdownByHeadings(body, level);
        if (result.intro.trim()) intros.push({source: source.name, body: result.intro.trim()});
        for (const section of result.sections) {
            const key = section.heading.trim().toLocaleLowerCase();
            let group = groups.get(key);
            if (!group) {
                group = {heading: section.heading, level: section.level, blocks: []};
                groups.set(key, group);
            }
            const content = section.body.replace(/^#{1,6}\s+.*(?:\r?\n)?/, "").trim();
            if (content) group.blocks.push({source: source.name, body: content});
        }
    }
    const parts: string[] = [];
    const names = sources.map(s => s.name);
    parts.push(
        [
            "---",
            "merged-from:",
            ...names.map(name => `  - ${JSON.stringify(name)}`),
            `merged-at: ${JSON.stringify(new Date().toISOString())}`,
            "---",
        ].join("\n"),
    );
    if (intros.length) {
        parts.push("## 前言");
        for (const intro of intros) {
            parts.push(`### ${intro.source}`, intro.body);
        }
    }
    for (const group of groups.values()) {
        parts.push(`${"#".repeat(Math.max(2, level))} ${group.heading}`);
        for (const block of group.blocks) {
            if (options.addSourceLink) parts.push(`> 来源：[[${block.source}]]`);
            parts.push(block.body);
        }
    }
    return `${parts.filter(Boolean).join("\n\n")}\n`;
}

export interface MergeFolderNode {
    name: string;
    files: Array<{name: string; content: string}>;
    children: MergeFolderNode[];
}

/** 文件夹树合并：目录变标题，笔记正文按顺序铺在目录标题下。 */
export function mergeFolderTree(tree: MergeFolderNode, options: MergeOptions): string {
    const parts: string[] = [];
    const walk = (node: MergeFolderNode, depth: number): void => {
        const level = Math.min(6, options.headingLevel + depth);
        if (depth > 0 || node.name) parts.push(`${"#".repeat(level)} ${node.name}`);
        for (const file of node.files) {
            let body = sourceBody(file.content).trim();
            const title = options.titleFromFilename ? file.name : firstHeadingText(body) || file.name;
            if (options.titleFromFilename) {
                body = stripLeadingHeadingIfRedundant(body, title);
            } else {
                const h = firstHeadingText(body);
                if (h) body = stripFirstHeading(body, 1, h).trim();
            }
            const fileLevel = Math.min(6, level + 1);
            parts.push(`${"#".repeat(fileLevel)} ${title}`);
            if (body) parts.push(body);
            if (options.addSourceLink) parts.push(`> 来源：[[${file.name}]]`);
        }
        for (const child of node.children) walk(child, depth + 1);
    };
    walk(tree, 0);
    return `${parts.filter(Boolean).join("\n\n")}\n`;
}

export function extractSection(content: string, heading: string): string | null {
    const {body} = splitFrontmatter(content);
    const lines = body.split(/\r?\n/);
    const headings = parseHeadings(body);
    const idx = headings.findIndex(h => h.text.trim().toLocaleLowerCase() === heading.trim().toLocaleLowerCase());
    if (idx < 0) return null;
    const start = headings[idx].line;
    let end = lines.length;
    for (let j = idx + 1; j < headings.length; j++) {
        if (headings[j].level <= headings[idx].level) {
            end = headings[j].line;
            break;
        }
    }
    return lines.slice(start, end).join("\n").trim();
}

export interface ExpandResult {
    content: string;
    expanded: number;
    missing: string[];
}

/** 展开 `[[笔记#标题]]` / `![[笔记#标题]]` 行，把目标章节正文嵌回来。 */
export function expandHeadingLinks(
    content: string,
    resolve: (file: string, heading: string | null) => string | null,
): ExpandResult {
    const lines = String(content ?? "").split(/\r?\n/);
    const out: string[] = [];
    let fence: {char: string; len: number} | null = null;
    let expanded = 0;
    const missing: string[] = [];
    for (const line of lines) {
        const fenceMatch = line.match(/^\s*(`{3,}|~{3,})/);
        if (fence) {
            out.push(line);
            if (fenceMatch && fenceMatch[1][0] === fence.char && fenceMatch[1].length >= fence.len) fence = null;
            continue;
        }
        if (fenceMatch) {
            fence = {char: fenceMatch[1][0], len: fenceMatch[1].length};
            out.push(line);
            continue;
        }
        const m = line.match(/^\s*(?:[-*+]\s+)?!?\[\[([^\]|#]+)(?:#([^\]|]+))?(?:\|[^\]]+)?\]\]\s*$/);
        if (!m) {
            out.push(line);
            continue;
        }
        const file = m[1].trim();
        const heading = m[2]?.trim() ?? null;
        if (!heading) {
            out.push(line);
            continue;
        }
        const replacement = resolve(file, heading);
        if (replacement === null) {
            missing.push(line.trim());
            out.push(line);
            continue;
        }
        out.push(replacement);
        expanded++;
    }
    return {content: out.join("\n"), expanded, missing};
}

/** 源笔记显示名：文件名去掉 .md，用于标题与来源链接。 */
export function sourceDisplayName(path: string): string {
    return basename(path).replace(/\.md$/i, "");
}