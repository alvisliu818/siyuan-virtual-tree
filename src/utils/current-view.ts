// 打开 Markdown 时按规则自动选择视图模式(current-view 增强版)。
// 规则格式: 每行 "模式 条件",条件支持:
//   /data/归档/            路径子串(不区分大小写)
//   path:/data/归档/       路径子串(显式)
//   re:^/data/日记/        路径正则
//   folder:/Templates/     所在目录子串
//   tag:done               frontmatter tags 命中
//   fm:status=archived     frontmatter 字段等于值
// 优先级: frontmatter > 路径 > 标签 > 目录;同类型内按书写顺序,第一条命中生效。
import type {Plugin} from "siyuan";
import {dirname} from "./path";

export type CurrentViewMode = "live" | "source" | "reading";
export type ViewRuleKind = "path" | "frontmatter" | "tag" | "folder";

export interface ViewRule {
    /** 原始条件,例如 "/data/", "tag:done", "fm:status=archived" */
    pattern: string;
    mode: CurrentViewMode;
}

const STORAGE_KEY = "current-view.json";
let rules: ViewRule[] = [];

const MODE_ALIASES: Record<string, CurrentViewMode> = {
    live: "live",
    wysiwyg: "live",
    "实时": "live",
    "实时预览": "live",
    source: "source",
    "源码": "source",
    reading: "reading",
    "阅读": "reading",
};

function normalizeMode(raw: string): CurrentViewMode | null {
    return MODE_ALIASES[String(raw || "").trim().toLowerCase()] || MODE_ALIASES[String(raw || "").trim()] || null;
}

export function viewRuleKind(pattern: string): ViewRuleKind {
    const p = String(pattern || "").trim();
    if (/^fm:/i.test(p)) return "frontmatter";
    if (/^tag:/i.test(p)) return "tag";
    if (/^folder:/i.test(p)) return "folder";
    return "path";
}

function pathPatternOf(pattern: string): string {
    return String(pattern || "").replace(/^path:/i, "");
}

function pathRegexOf(pattern: string): RegExp | null {
    try {
        return new RegExp(pathPatternOf(pattern).slice(3));
    } catch {
        return null;
    }
}

function frontmatterOf(text: string): string | null {
    const s = String(text || "").replace(/^\uFEFF/, "");
    const m = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(s);
    return m ? m[1] : null;
}

function stripYamlValue(raw: string): string {
    let v = String(raw || "").trim();
    if ((v.startsWith("\"") && v.endsWith("\"")) || (v.startsWith("'") && v.endsWith("'"))) {
        v = v.slice(1, -1);
    }
    return v.trim();
}

function splitList(raw: string): string[] {
    const v = stripYamlValue(raw);
    if (!v) return [];
    const body = v.startsWith("[") && v.endsWith("]") ? v.slice(1, -1) : v;
    return body.split(/[,，]/).map(s => s.trim().replace(/^#/, "")).filter(Boolean);
}

/** 解析 frontmatter 里简单的标量字段 + tags 列表;不引 YAML 库。 */
function parseFrontmatter(text: string): {fields: Map<string, string>; tags: Set<string>} {
    const fields = new Map<string, string>();
    const tags = new Set<string>();
    const fm = frontmatterOf(text);
    if (fm === null) return {fields, tags};
    const lines = fm.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1].toLowerCase();
        const raw = m[2].trim();
        fields.set(key, stripYamlValue(raw));
        if (key !== "tag" && key !== "tags") continue;
        if (raw) {
            for (const t of splitList(raw)) tags.add(t.toLowerCase());
            continue;
        }
        // tags:\n  - a\n  - b
        for (let j = i + 1; j < lines.length; j++) {
            const next = lines[j];
            if (!next.trim()) continue;
            if (!/^\s*-\s+/.test(next)) break;
            const t = stripYamlValue(next.replace(/^\s*-\s+/, "")).replace(/^#/, "");
            if (t) tags.add(t.toLowerCase());
        }
    }
    return {fields, tags};
}

function matchRule(rule: ViewRule, path: string, text: string, parsed?: {fields: Map<string, string>; tags: Set<string>}): boolean {
    const p = String(path || "").replace(/\\/g, "/");
    const pattern = String(rule.pattern || "").trim();
    const kind = viewRuleKind(pattern);
    if (kind === "path") {
        const raw = pathPatternOf(pattern);
        if (raw.startsWith("re:")) {
            const re = pathRegexOf(raw);
            return !!re && re.test(p);
        }
        return p.toLowerCase().includes(raw.toLowerCase());
    }
    if (kind === "folder") {
        const dir = dirname(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() + "/";
        let want = pattern.replace(/^folder:/i, "").replace(/\\/g, "/").toLowerCase().replace(/^\/+|\/+$/g, "");
        if (!want) return false;
        want = `/${want}/`;
        return dir.includes(want);
    }
    const fm = parsed || parseFrontmatter(text);
    if (kind === "tag") {
        const want = pattern.replace(/^tag:/i, "").replace(/^#/, "").toLowerCase();
        return !!want && fm.tags.has(want);
    }
    const cond = pattern.replace(/^fm:/i, "");
    const eq = cond.indexOf("=");
    if (eq < 0) {
        return fm.fields.has(cond.trim().toLowerCase());
    }
    const field = cond.slice(0, eq).trim().toLowerCase();
    const want = stripYamlValue(cond.slice(eq + 1)).toLowerCase();
    const got = (fm.fields.get(field) || "").toLowerCase();
    return !!field && got === want;
}

/** 当前规则表(副本) */
export function getCurrentViewRules(): ViewRule[] {
    return rules.map(r => ({pattern: r.pattern, mode: r.mode}));
}

export function initCurrentViewRules(plugin: Plugin): Promise<void> {
    rules = [];
    return Promise.resolve(plugin.loadData(STORAGE_KEY)).then((raw: any) => {
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(src?.rules)) {
            for (const item of src.rules) {
                const mode = normalizeMode(item?.mode);
                const pattern = String(item?.pattern || "").trim();
                if (!mode || !pattern) continue;
                if (viewRuleKind(pattern) === "path" && pathPatternOf(pattern).startsWith("re:")) {
                    if (!pathRegexOf(pattern)) continue;
                }
                rules.push({pattern, mode});
            }
        }
    }).catch(() => {
        rules = [];
    });
}

export async function saveCurrentViewRules(plugin: Plugin, next: ViewRule[]): Promise<void> {
    await plugin.saveData(STORAGE_KEY, {version: 1, rules: next});
    rules = next.map(r => ({pattern: r.pattern, mode: r.mode}));
}

export function formatCurrentViewRules(list: ViewRule[]): string {
    return list.map(r => `${r.mode} ${r.pattern}`).join("\n");
}

// 解析文本区;返回可保存的规则与逐行错误。空行与 # 注释跳过。
export function parseCurrentViewRules(text: string): {rules: ViewRule[]; errors: string[]} {
    const out: ViewRule[] = [];
    const errors: string[] = [];
    for (const raw of String(text || "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line || line.startsWith("#")) continue;
        const m = /^(\S+)\s+(.+)$/.exec(line);
        if (!m) {
            errors.push(`无法解析: ${line}`);
            continue;
        }
        const mode = normalizeMode(m[1]);
        const pattern = m[2].trim();
        if (!mode) {
            errors.push(`未知模式 ${m[1]}: ${line}`);
            continue;
        }
        if (!pattern) {
            errors.push(`缺少条件: ${line}`);
            continue;
        }
        const kind = viewRuleKind(pattern);
        if (kind === "path" && pathPatternOf(pattern).startsWith("re:") && !pathRegexOf(pattern)) {
            errors.push(`正则无效: ${pattern}`);
            continue;
        }
        if (kind === "frontmatter" && !/^fm:[^=\s]+/i.test(pattern)) {
            errors.push(`frontmatter 条件应为 fm:字段 或 fm:字段=值: ${line}`);
            continue;
        }
        out.push({pattern, mode});
    }
    return {rules: out, errors};
}

// 按 frontmatter > 路径 > 标签 > 目录的优先级命中;没有命中返回 undefined。
// text 省略时只检查路径/目录规则(tag/fm 需要正文才能判断)。
export function resolveCurrentViewMode(path: string, text = ""): CurrentViewMode | undefined {
    const p = String(path || "");
    if (!p) return undefined;
    const hasText = String(text || "").length > 0;
    const parsed = hasText ? parseFrontmatter(text) : undefined;
    for (const kind of ["frontmatter", "path", "tag", "folder"] as ViewRuleKind[]) {
        if (!hasText && (kind === "frontmatter" || kind === "tag")) continue;
        for (const rule of rules) {
            if (viewRuleKind(rule.pattern) !== kind) continue;
            if (matchRule(rule, p, text, parsed)) return rule.mode;
        }
    }
    return undefined;
}
