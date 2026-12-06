// 打开 Markdown 时按路径规则自动选择视图模式(current-view 的最小版)。
// 规则格式: 每行 "模式 路径规则",模式支持 live/source/reading(实时/源码/阅读)。
// 路径规则默认按不区分大小写的子串匹配;以 re: 开头时按正则匹配。
import type {Plugin} from "siyuan";

export type CurrentViewMode = "live" | "source" | "reading";

export interface ViewRule {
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

function isRegexPattern(pattern: string): boolean {
    return pattern.startsWith("re:");
}

function regexOf(pattern: string): RegExp | null {
    try {
        return new RegExp(pattern.slice(3));
    } catch {
        return null;
    }
}

export function initCurrentViewRules(plugin: Plugin): Promise<void> {
    rules = [];
    return Promise.resolve(plugin.loadData(STORAGE_KEY)).then((raw: any) => {
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        if (Array.isArray(src?.rules)) {
            for (const item of src.rules) {
                const mode = normalizeMode(item?.mode);
                const pattern = String(item?.pattern || "").trim();
                if (mode && pattern && (!isRegexPattern(pattern) || regexOf(pattern))) {
                    rules.push({pattern, mode});
                }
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

export function getCurrentViewRules(): ViewRule[] {
    return rules.map(r => ({pattern: r.pattern, mode: r.mode}));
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
            errors.push(`缺少路径规则: ${line}`);
            continue;
        }
        if (isRegexPattern(pattern) && !regexOf(pattern)) {
            errors.push(`正则无效: ${pattern}`);
            continue;
        }
        out.push({pattern, mode});
    }
    return {rules: out, errors};
}

// 命中第一条规则;没有命中返回 undefined(继续走全局默认模式)。
export function resolveCurrentViewMode(path: string): CurrentViewMode | undefined {
    const p = String(path || "");
    if (!p) return undefined;
    for (const rule of rules) {
        if (isRegexPattern(rule.pattern)) {
            const re = regexOf(rule.pattern);
            if (re && re.test(p)) return rule.mode;
        } else if (p.toLowerCase().includes(rule.pattern.toLowerCase())) {
            return rule.mode;
        }
    }
    return undefined;
}
