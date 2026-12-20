// 状态栏文本改写规则（纯函数，ribbon-organizer/src/core/statusBarRules.ts 按功能并入）
// find 模板中的 {name} 为捕获占位符；replace 中的同名占位符回填捕获文本。
// 规则格式非法、find 为空、或 replace 与 icon 同时为空（编辑中的草稿）时永不匹配，保持 fail-open。

export interface StatusBarRule {
    find: string;
    replace: string;
    /** 可选图标：emoji / 文本，或思源图标名（如 iconSearch） */
    icon?: string;
    iconColor?: string;
    textColor?: string;
}

export interface StatusRuleResult {
    text: string;
    icon: string | null;
    iconColor: string | null;
    textColor: string | null;
}

export type StatusBarMode = "full" | "compact" | "icon";
export type StatusBarLayout = "default" | "max";

const REGEX_SPECIALS = /[.*+?^${}()|[\]\\]/g;

function compileFind(find: string): {re: RegExp; names: string[]} | null {
    const names: string[] = [];
    let pattern = "^";
    let rest = find;
    while (rest !== "") {
        const open = rest.indexOf("{");
        if (open === -1) {
            pattern += rest.replace(REGEX_SPECIALS, "\\$&");
            break;
        }
        const close = rest.indexOf("}", open + 1);
        if (close === -1) return null;
        const name = rest.slice(open + 1, close).trim();
        if (name === "" || names.includes(name)) return null;
        names.push(name);
        pattern += rest.slice(0, open).replace(REGEX_SPECIALS, "\\$&") + "([\\s\\S]+?)";
        rest = rest.slice(close + 1);
    }
    return {re: new RegExp(pattern + "$"), names};
}

/** 第一条匹配且生效的规则胜出；未匹配返回原文本（无图标/无颜色）。 */
export function applyStatusBarRules(text: string, rules: StatusBarRule[]): StatusRuleResult {
    for (const rule of rules) {
        if (!rule || rule.find === "") continue;
        const icon = rule.icon ?? "";
        if (rule.replace === "" && icon === "") continue;
        const compiled = compileFind(rule.find);
        if (compiled === null) continue;
        const match = compiled.re.exec(text);
        if (match === null) continue;
        let out = "";
        let rest = rule.replace;
        while (rest !== "") {
            const open = rest.indexOf("{");
            if (open === -1) {
                out += rest;
                break;
            }
            const close = rest.indexOf("}", open + 1);
            if (close === -1) {
                out += rest;
                break;
            }
            const name = rest.slice(open + 1, close).trim();
            const nameIndex = compiled.names.indexOf(name);
            out += rest.slice(0, open);
            out += nameIndex === -1 ? rest.slice(open, close + 1) : (match[nameIndex + 1] ?? "");
            rest = rest.slice(close + 1);
        }
        return {
            text: out,
            icon: icon === "" ? null : icon,
            iconColor: rule.iconColor ?? null,
            textColor: rule.textColor ?? null,
        };
    }
    return {text, icon: null, iconColor: null, textColor: null};
}

/** 根据已采集文本样本生成模板规则：公共前缀或后缀作为字面量，变化部分变为 {x}。 */
export function autoTemplateRule(sample: string, others: string[]): StatusBarRule {
    let prefix = "";
    let suffix = "";
    for (const other of others) {
        if (other === sample) continue;
        const max = Math.min(sample.length, other.length);
        let p = 0;
        while (p < max && sample[p] === other[p]) p++;
        if (p > prefix.length && p < sample.length && p < other.length) prefix = sample.slice(0, p);
        let s = 0;
        while (s < max && sample[sample.length - 1 - s] === other[other.length - 1 - s]) s++;
        if (s > suffix.length && s < sample.length && s < other.length) suffix = sample.slice(sample.length - s);
    }
    if (prefix !== "") return {find: prefix + "{x}", replace: "{x}"};
    if (suffix !== "") return {find: "{x}" + suffix, replace: "{x}"};
    return {find: sample, replace: sample};
}

export const STATUS_SEEN_CAP = 8;

/** 折叠空白、去重（重复出现移到末尾），从头部截断到 cap。 */
export function pushSeen(list: string[], text: string, cap: number = STATUS_SEEN_CAP): string[] {
    const collapsed = String(text || "").replace(/\s+/g, " ").trim();
    if (collapsed === "") return list;
    const out = [...list.filter(s => s !== collapsed), collapsed];
    return out.length > cap ? out.slice(out.length - cap) : out;
}

export function normalizeStatusBarModes(raw: unknown): Record<string, "compact" | "icon"> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const out: Record<string, "compact" | "icon"> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (typeof value === "string" && (value === "compact" || value === "icon")) out[key] = value;
    }
    return out;
}

export function normalizeStatusBarRules(raw: unknown): Record<string, StatusBarRule[]> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const out: Record<string, StatusBarRule[]> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (!Array.isArray(value)) continue;
        const rules: StatusBarRule[] = [];
        for (const entry of value) {
            if (typeof entry !== "object" || entry === null) continue;
            const obj = entry as Record<string, unknown>;
            if (typeof obj.find !== "string" || typeof obj.replace !== "string") continue;
            const rule: StatusBarRule = {find: obj.find, replace: obj.replace};
            if (typeof obj.icon === "string" && obj.icon !== "") rule.icon = obj.icon;
            if (typeof obj.iconColor === "string" && obj.iconColor !== "") rule.iconColor = obj.iconColor;
            if (typeof obj.textColor === "string" && obj.textColor !== "") rule.textColor = obj.textColor;
            rules.push(rule);
        }
        if (rules.length > 0) out[key] = rules;
    }
    return out;
}

export function normalizeStatusBarSeen(raw: unknown): Record<string, string[]> {
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return {};
    const out: Record<string, string[]> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (!Array.isArray(value)) continue;
        let list: string[] = [];
        for (const entry of value) {
            if (typeof entry === "string") list = pushSeen(list, entry, STATUS_SEEN_CAP);
        }
        if (list.length > 0) out[key] = list;
    }
    return out;
}

export function normalizeStatusBarLayout(raw: unknown): StatusBarLayout {
    return raw === "max" || raw === "full" ? "max" : "default";
}

export const STATUS_BAR_MAX_CLASS = "syfe-statusbar-max";
export const STATUS_BAR_MAX_LEFT_VAR = "--syfe-statusbar-max-left";