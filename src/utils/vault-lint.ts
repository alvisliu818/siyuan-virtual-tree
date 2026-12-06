// 库巡检(vault-lint):把笔记与附件读成纯数据,跑一组互不依赖的规则。
//
// 规则层不碰 DOM/Plugin,输入是 NoteInfo/FileInfo,输出 LintIssue;这样规则可以
// 单独测,也方便后续复用到「待处理中心」。扫描只读,不自动改文件。
import {readTextFile} from "../api/file";
import {basename, dirname, extname} from "../utils/path";
import {collectScanRoots, normPath, walkFiles} from "../utils/wikilink";

export interface NoteInfo {
    path: string;
    name: string;
    basename: string;
    content: string;
    mtime: number;
}

export interface FileInfo {
    path: string;
    name: string;
    basename: string;
    extension: string;
}

export type LintRule =
    | "broken-link"
    | "duplicate-name"
    | "empty-note"
    | "stale-note"
    | "missing-frontmatter"
    | "tag-variant"
    | "orphan-attachment";

export interface LintIssue {
    rule: LintRule;
    path: string;
    detail: string;
    related?: string[];
}

export interface LintOptions {
    staleDays: number;
    requiredKeys: string[];
    emptyThreshold: number;
}

export const DEFAULT_LINT_OPTIONS: LintOptions = {
    staleDays: 180,
    requiredKeys: [],
    emptyThreshold: 12,
};

export const RULE_LABELS: Record<LintRule, string> = {
    "broken-link": "断链",
    "duplicate-name": "重名笔记",
    "empty-note": "空笔记",
    "stale-note": "陈旧笔记",
    "missing-frontmatter": "缺字段",
    "tag-variant": "标签写法不一致",
    "orphan-attachment": "孤立附件",
};

export const RULE_ORDER: LintRule[] = [
    "broken-link",
    "duplicate-name",
    "empty-note",
    "stale-note",
    "missing-frontmatter",
    "tag-variant",
    "orphan-attachment",
];

export interface LintResult {
    issues: LintIssue[];
    counts: Record<LintRule, number>;
    scannedNotes: number;
    scannedAttachments: number;
    truncated: boolean;
}

// ---------------------------------------------------------------- 文本解析

export interface ParsedLink {
    target: string;
    embed: boolean;
}

const WIKI_LINK = /!?\[\[([^\]]+)\]\]/g;
const MD_LINK = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

// 链接扫描前把围栏/行内代码与 frontmatter 抹成空格,保留行号不参与规则。
export function maskMarkdownCode(content: string): string {
    let text = content.replace(/^\uFEFF/, "");
    text = text.replace(/^---[^\n]*\n[\s\S]*?\n---[^\n]*(?:\n|$)/, m => m.replace(/[^\n]/g, " "));
    text = text.replace(/```[\s\S]*?(?:```|$)/g, m => m.replace(/[^\n]/g, " "));
    text = text.replace(/~~~[\s\S]*?(?:~~~|$)/g, m => m.replace(/[^\n]/g, " "));
    text = text.replace(/`[^`\n]*`/g, m => " ".repeat(m.length));
    return text;
}

/** 抽 [[wiki]] 与 [md](path) 两类内部链接;外链、纯锚点跳过。 */
export function extractLinks(content: string): ParsedLink[] {
    const text = maskMarkdownCode(content);
    const out: ParsedLink[] = [];
    for (const m of text.matchAll(WIKI_LINK)) {
        const raw = m[1];
        const embed = m[0].startsWith("!");
        let target = raw.split("|")[0].trim();
        if (target.startsWith("#")) continue;
        target = target.split("#")[0].trim();
        if (target) out.push({target, embed});
    }
    for (const m of text.matchAll(MD_LINK)) {
        const href = m[1].trim().replace(/^<|>$/g, "");
        if (/^(https?:|mailto:|tel:|data:|#|\/\/)/i.test(href)) continue;
        let target = href.split("#")[0].split("?")[0];
        try {
            target = decodeURIComponent(target);
        } catch {
            // 非法编码保留原文
        }
        target = target.replace(/\\/g, "/").trim();
        if (target) out.push({target, embed: m[0].startsWith("!")});
    }
    return out;
}

export function parseFrontmatterKeys(content: string): string[] {
    const trimmed = content.replace(/^\uFEFF/, "");
    if (!trimmed.startsWith("---")) return [];
    const end = trimmed.indexOf("\n---", 3);
    if (end < 0) return [];
    const block = trimmed.slice(3, end);
    const keys: string[] = [];
    for (const line of block.split("\n")) {
        const m = /^([A-Za-z0-9_\-$]+)\s*:/.exec(line);
        if (m) keys.push(m[1]);
    }
    return keys;
}

export function bodyLength(content: string): number {
    const trimmed = content.replace(/^\uFEFF/, "");
    let body = trimmed;
    if (trimmed.startsWith("---")) {
        const end = trimmed.indexOf("\n---", 3);
        if (end >= 0) body = trimmed.slice(end + 4);
    }
    return body.replace(/\s+/g, "").length;
}

// 把 ./ ../ 折叠成绝对路径;只做字符串层,不访问磁盘。
function resolveRef(baseDir: string, ref: string): string {
    const raw = ref.replace(/\\/g, "/").replace(/^\/+/, "");
    const parts = (raw.startsWith(".") ? baseDir.replace(/\\/g, "/").split("/") : ["/"]).concat(raw.split("/"));
    const stack: string[] = [];
    for (const part of parts) {
        if (!part || part === ".") continue;
        if (part === "..") {
            if (stack.length) stack.pop();
            continue;
        }
        stack.push(part);
    }
    return "/" + stack.join("/");
}

// ---------------------------------------------------------------- 规则

function noteFileInfo(n: NoteInfo): FileInfo {
    return {
        path: n.path,
        name: n.name,
        basename: n.basename,
        extension: extname(n.name).replace(/^\./, ""),
    };
}

export function buildNameIndex(files: FileInfo[]): Set<string> {
    const index = new Set<string>();
    for (const f of files) {
        index.add(f.basename.toLowerCase());
        index.add(f.name.toLowerCase());
        index.add(f.path.toLowerCase());
        const ext = f.extension ? `.${f.extension}` : "";
        if (ext && f.path.toLowerCase().endsWith(ext)) {
            index.add(f.path.slice(0, -ext.length).toLowerCase());
        }
    }
    return index;
}

function linkCandidates(notePath: string, target: string): string[] {
    const raw = target.replace(/\\/g, "/").trim();
    const clean = raw.replace(/^\.\//, "");
    const out = new Set<string>([raw.toLowerCase(), clean.toLowerCase()]);
    if (clean.startsWith("./") || clean.startsWith("../") || clean.includes("/")) {
        // 相对来源笔记目录 + 相对库根两种解释都试,兼容 wikilink 与 Markdown 链接
        const rel = clean.startsWith(".") ? clean : `./${clean}`;
        out.add(resolveRef(dirname(notePath), rel).toLowerCase());
        out.add(resolveRef("/", clean).toLowerCase());
        out.add(resolveRef("/", clean).replace(/^\//, "").toLowerCase());
    }
    return [...out];
}

export function findBrokenLinks(notes: NoteInfo[], files: FileInfo[]): LintIssue[] {
    const index = buildNameIndex(files);
    const issues: LintIssue[] = [];
    for (const note of notes) {
        const seen = new Set<string>();
        for (const link of extractLinks(note.content)) {
            const candidates = linkCandidates(note.path, link.target);
            if (candidates.some(c => index.has(c))) continue;
            // 带扩展名的目标按 basename 兜底;仍找不到才算断链
            const base = basename(link.target).toLowerCase();
            if (base && index.has(base)) continue;
            if (seen.has(base)) continue;
            seen.add(base);
            issues.push({
                rule: "broken-link",
                path: note.path,
                detail: `指向不存在的${link.embed ? "嵌入" : "链接"}：${link.target}`,
                related: [link.target],
            });
        }
    }
    return issues;
}

export function findDuplicateBasenames(notes: NoteInfo[]): LintIssue[] {
    const byBase = new Map<string, NoteInfo[]>();
    for (const n of notes) {
        const key = n.basename.toLowerCase();
        const list = byBase.get(key) ?? [];
        list.push(n);
        byBase.set(key, list);
    }
    const issues: LintIssue[] = [];
    for (const [base, list] of byBase) {
        if (list.length < 2) continue;
        for (const n of list) {
            issues.push({
                rule: "duplicate-name",
                path: n.path,
                detail: `「${base}」有 ${list.length} 个同名笔记，[[${n.basename}]] 的指向不确定`,
                related: list.filter(x => x !== n).map(x => x.path),
            });
        }
    }
    return issues;
}

export function findEmptyNotes(notes: NoteInfo[], threshold: number): LintIssue[] {
    return notes
        .filter(n => bodyLength(n.content) <= threshold)
        .map(n => ({rule: "empty-note" as const, path: n.path, detail: "正文为空（只有标题/frontmatter/空白）"}));
}

export function findStaleNotes(notes: NoteInfo[], now: number, days: number): LintIssue[] {
    const cutoff = now - days * 24 * 60 * 60 * 1000;
    const issues: LintIssue[] = [];
    for (const n of notes) {
        if (n.mtime > 0 && n.mtime < cutoff) {
            const age = Math.floor((now - n.mtime) / (24 * 60 * 60 * 1000));
            issues.push({rule: "stale-note", path: n.path, detail: `${age} 天没有修改`});
        }
    }
    return issues;
}

export function findMissingFrontmatter(notes: NoteInfo[], keys: string[]): LintIssue[] {
    if (!keys.length) return [];
    const issues: LintIssue[] = [];
    for (const n of notes) {
        const present = new Set(parseFrontmatterKeys(n.content));
        const missing = keys.filter(k => !present.has(k));
        if (missing.length) {
            issues.push({
                rule: "missing-frontmatter",
                path: n.path,
                detail: `缺少字段：${missing.join(" / ")}`,
                related: missing,
            });
        }
    }
    return issues;
}

/** 行内 #tag 与 frontmatter tags 都算;大小写不同视为同一标签的变体。 */
export function collectTags(note: NoteInfo): string[] {
    const tags: string[] = [];
    const text = note.content.replace(/^\uFEFF/, "");
    if (text.startsWith("---")) {
        const end = text.indexOf("\n---", 3);
        if (end > 0) {
            const block = text.slice(3, end);
            const inline = /tags\s*:\s*\[([^\]]*)\]/.exec(block);
            if (inline) {
                for (const part of inline[1].split(",")) {
                    const t = part.trim().replace(/^["']|["']$/g, "");
                    if (t) tags.push(t);
                }
            } else {
                const list = /tags\s*:\s*\n((?:\s*-\s*.+\n?)+)/.exec(block);
                if (list) {
                    for (const line of list[1].split("\n")) {
                        const t = line.replace(/^\s*-\s*/, "").trim().replace(/^["']|["']$/g, "");
                        if (t) tags.push(t);
                    }
                }
            }
        }
    }
    for (const m of maskMarkdownCode(note.content).matchAll(/(^|\s)#([\p{L}\p{N}_/-]{2,})/gu)) {
        tags.push(m[2]);
    }
    return tags;
}

export function findTagVariants(notes: NoteInfo[]): LintIssue[] {
    const spellings = new Map<string, Set<string>>();
    const where = new Map<string, string[]>();
    for (const n of notes) {
        for (const tag of collectTags(n)) {
            const key = tag.toLowerCase();
            const set = spellings.get(key) ?? new Set<string>();
            set.add(tag);
            spellings.set(key, set);
            const files = where.get(key) ?? [];
            if (!files.includes(n.path)) files.push(n.path);
            where.set(key, files);
        }
    }
    const issues: LintIssue[] = [];
    for (const [key, set] of spellings) {
        if (set.size < 2) continue;
        const variants = [...set];
        for (const file of where.get(key) ?? []) {
            issues.push({
                rule: "tag-variant",
                path: file,
                detail: `标签写法不一致：${variants.join(" / ")}`,
                related: variants,
            });
        }
    }
    return issues;
}

/** 附件(非 md 文件)没有被任何笔记链接/嵌入即视为孤立。 */
export function findOrphanAttachments(notes: NoteInfo[], attachments: FileInfo[]): LintIssue[] {
    const referenced = new Set<string>();
    for (const n of notes) {
        for (const link of extractLinks(n.content)) {
            for (const c of linkCandidates(n.path, link.target)) referenced.add(c);
            const base = basename(link.target).toLowerCase();
            if (base) referenced.add(base);
        }
    }
    const issues: LintIssue[] = [];
    for (const a of attachments) {
        if (referenced.has(a.path.toLowerCase()) || referenced.has(a.name.toLowerCase()) || referenced.has(a.basename.toLowerCase())) continue;
        issues.push({
            rule: "orphan-attachment",
            path: a.path,
            detail: `没有任何笔记引用这个 ${a.extension || "文件"}`,
        });
    }
    return issues;
}

// ---------------------------------------------------------------- 汇总

export function runLint(notes: NoteInfo[], attachments: FileInfo[], options: LintOptions, now = Date.now()): LintResult {
    const counts = Object.fromEntries(RULE_ORDER.map(r => [r, 0])) as Record<LintRule, number>;
    const issues: LintIssue[] = [];
    const push = (list: LintIssue[]) => {
        for (const i of list) {
            counts[i.rule]++;
            issues.push(i);
        }
    };
    const allFiles = [...notes.map(noteFileInfo), ...attachments];
    push(findBrokenLinks(notes, allFiles));
    push(findDuplicateBasenames(notes));
    push(findEmptyNotes(notes, options.emptyThreshold));
    push(findStaleNotes(notes, now, options.staleDays));
    push(findMissingFrontmatter(notes, options.requiredKeys));
    push(findTagVariants(notes));
    push(findOrphanAttachments(notes, attachments));
    return {
        issues,
        counts,
        scannedNotes: notes.length,
        scannedAttachments: attachments.length,
        truncated: false,
    };
}

// ---------------------------------------------------------------- 扫描

export interface ScanLintOptions extends LintOptions {
    maxNotes?: number;
    maxFiles?: number;
}

const NOTE_EXTS = new Set([".md", ".markdown"]);

function isUnder(parent: string, child: string): boolean {
    const p = normPath(parent).replace(/\/+$/, "");
    const c = normPath(child).replace(/\/+$/, "");
    return c === p || c.startsWith(p + "/");
}

function uniqueRoots(): string[] {
    const roots = ["/data", ...collectScanRoots()];
    const out: string[] = [];
    for (const r of roots) {
        if (!r) continue;
        const n = normPath(r).replace(/\/+$/, "");
        if (!n) continue;
        // 挂载根在 /data 内时已被 /data 覆盖,避免同一文件扫两遍
        if (out.some(x => isUnder(x, n))) continue;
        out.push(n);
    }
    return out;
}

function toMtime(updated: string | number): number {
    if (updated == null || updated === "") return 0;
    // 内核 /api/file/readDir 的 updated 是 Unix 秒;部分挂载实现返回 ISO 字符串
    if (typeof updated === "number" || /^\d+$/.test(String(updated))) {
        const n = Number(updated);
        if (!Number.isFinite(n) || n <= 0) return 0;
        return n < 1e12 ? n * 1000 : n;
    }
    const t = Date.parse(String(updated));
    return Number.isFinite(t) ? t : 0;
}

export async function scanVaultLint(options: ScanLintOptions): Promise<LintResult> {
    const maxFiles = options.maxNotes ? Math.max(options.maxNotes * 2, 5000) : 12000;
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    const roots = uniqueRoots();
    for (const root of roots) {
        await walkFiles(root, files, {maxFiles, maxDirs: 10000});
    }
    const seen = new Set<string>();
    const unique = files.filter(f => {
        const k = normPath(f.path);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
    });
    const noteFiles = unique.filter(f => NOTE_EXTS.has(extname(f.name))).slice(0, options.maxNotes ?? 3000);
    const attachments: FileInfo[] = unique
        .filter(f => !NOTE_EXTS.has(extname(f.name)))
        .map(f => ({
            path: f.path,
            name: f.name,
            basename: basename(f.name).replace(/\.[^.]+$/, ""),
            extension: extname(f.name).replace(/^\./, ""),
        }));
    const notes: NoteInfo[] = [];
    const concurrency = 8;
    for (let i = 0; i < noteFiles.length; i += concurrency) {
        const batch = noteFiles.slice(i, i + concurrency);
        const loaded = await Promise.all(batch.map(async f => {
            try {
                const content = await readTextFile(f.path);
                return {
                    path: f.path,
                    name: f.name,
                    basename: basename(f.name).replace(/\.(md|markdown)$/i, ""),
                    content,
                    mtime: toMtime(f.updated),
                } as NoteInfo;
            } catch {
                return null;
            }
        }));
        for (const n of loaded) if (n) notes.push(n);
    }
    const result = runLint(notes, attachments, options);
    result.truncated = unique.length >= maxFiles || noteFiles.length >= (options.maxNotes ?? 3000);
    return result;
}

// ---------------------------------------------------------------- 报告

export function formatLintReport(result: LintResult): string {
    const lines: string[] = [];
    lines.push("# 库巡检报告", "", `- 生成时间：${new Date().toLocaleString()}`, `- 扫描笔记 ${result.scannedNotes} · 附件 ${result.scannedAttachments}`, "");
    lines.push("| 规则 | 条数 |", "| --- | --- |");
    for (const rule of RULE_ORDER) lines.push(`| ${RULE_LABELS[rule]} | ${result.counts[rule]} |`);
    lines.push("");
    for (const rule of RULE_ORDER) {
        const list = result.issues.filter(i => i.rule === rule);
        if (!list.length) continue;
        lines.push(`## ${RULE_LABELS[rule]}（${list.length}）`, "");
        for (const i of list.slice(0, 300)) lines.push(`- \`${i.path}\` — ${i.detail}`);
        if (list.length > 300) lines.push(`- ……另有 ${list.length - 300} 条，见面板`);
        lines.push("");
    }
    return lines.join("\n");
}
