// Obsidian Tasks「Query File Defaults」：查询所在 Markdown 文件的 frontmatter
// 中的 TQ_* 属性会在该文件的每个 tasks 查询块前注入对应的 show/hide/explain 等指令。
import {splitFrontmatter} from "./property-parse";

export type TasksQueryFileDefaultKind = "instruction" | "showAndHide" | "addValue";

export interface TasksQueryFileDefaultDef {
    name: string;
    kind: TasksQueryFileDefaultKind;
    display?: string;
}

/** 与参考 Tasks 插件 yS 表保持相同顺序：同一组 show/hide 指令的生成顺序一致。 */
export const TASKS_QUERY_FILE_DEFAULT_DEFS: TasksQueryFileDefaultDef[] = [
    {name: "TQ_show_toolbar", kind: "showAndHide", display: "toolbar"},
    {name: "TQ_explain", kind: "instruction"},
    {name: "TQ_short_mode", kind: "instruction"},
    {name: "TQ_show_tree", kind: "showAndHide", display: "tree"},
    {name: "TQ_show_tags", kind: "showAndHide", display: "tags"},
    {name: "TQ_show_id", kind: "showAndHide", display: "id"},
    {name: "TQ_show_depends_on", kind: "showAndHide", display: "depends on"},
    {name: "TQ_show_priority", kind: "showAndHide", display: "priority"},
    {name: "TQ_show_recurrence_rule", kind: "showAndHide", display: "recurrence rule"},
    {name: "TQ_show_on_completion", kind: "showAndHide", display: "on completion"},
    {name: "TQ_show_created_date", kind: "showAndHide", display: "created date"},
    {name: "TQ_show_start_date", kind: "showAndHide", display: "start date"},
    {name: "TQ_show_scheduled_date", kind: "showAndHide", display: "scheduled date"},
    {name: "TQ_show_due_date", kind: "showAndHide", display: "due date"},
    {name: "TQ_show_cancelled_date", kind: "showAndHide", display: "cancelled date"},
    {name: "TQ_show_done_date", kind: "showAndHide", display: "done date"},
    {name: "TQ_show_urgency", kind: "showAndHide", display: "urgency"},
    {name: "TQ_show_backlink", kind: "showAndHide", display: "backlink"},
    {name: "TQ_show_edit_button", kind: "showAndHide", display: "edit button"},
    {name: "TQ_show_postpone_button", kind: "showAndHide", display: "postpone button"},
    {name: "TQ_show_task_count", kind: "showAndHide", display: "task count"},
    {name: "TQ_extra_instructions", kind: "addValue"},
];

/** 命令「Add all Query File Defaults properties」写入的属性名（排序后写入，和参考一致）。 */
export const TASKS_QUERY_FILE_DEFAULT_PROPERTIES: string[] = TASKS_QUERY_FILE_DEFAULT_DEFS
    .map(d => d.name)
    .sort((a, b) => a.localeCompare(b));

const TQ_PROPERTY_SET = new Set(TASKS_QUERY_FILE_DEFAULT_PROPERTIES);

export interface TasksQueryFileDefaultValue {
    present: boolean;
    value: unknown;
}

function unquoteScalar(raw: string): string {
    const s = raw.trim();
    if (s.length >= 2 && ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'")))) {
        if (s.startsWith('"')) {
            try {
                return JSON.parse(s.replace(/\n/g, "\\n")) as string;
            } catch {
                // 非法转义时退回去掉首尾引号
            }
        }
        return s.slice(1, -1).replace(/''/g, "'");
    }
    return s;
}

function stripYamlComment(raw: string): string {
    const s = raw.trim();
    if (!s || s.startsWith('"') || s.startsWith("'")) return s;
    const idx = s.search(/\s+#/);
    return (idx >= 0 ? s.slice(0, idx) : s).trim();
}

function parseTqScalar(raw: string): unknown {
    const s = stripYamlComment(raw);
    if (!s) return null;
    const unquoted = unquoteScalar(s);
    if (s.startsWith('"') || s.startsWith("'")) return unquoted;
    if (/^(?:null|~)$/i.test(unquoted)) return null;
    if (/^(?:true|yes|on)$/i.test(unquoted)) return true;
    if (/^(?:false|no|off)$/i.test(unquoted)) return false;
    return unquoted;
}

/** 解析 frontmatter 里的 TQ_* 属性；支持简单标量、引号和 | / > 块文本。 */
export function parseTasksQueryFileDefaultProperties(frontmatterRaw: string): Map<string, TasksQueryFileDefaultValue> {
    const out = new Map<string, TasksQueryFileDefaultValue>();
    const lines = String(frontmatterRaw || "").replace(/\r\n?/g, "\n").split("\n");
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const m = /^([A-Za-z0-9_][A-Za-z0-9_-]*)\s*:\s*(.*)$/.exec(line);
        if (!m) continue;
        const key = m[1];
        if (!TQ_PROPERTY_SET.has(key)) continue;
        const rest = m[2].trim();
        const blockMatch = /^([|>])([+-])?\s*(?:#.*)?$/.exec(rest);
        if (blockMatch) {
            const style = blockMatch[1];
            const collected: string[] = [];
            let indent = 0;
            let j = i + 1;
            for (; j < lines.length; j++) {
                const next = lines[j];
                if (!next.trim()) {
                    collected.push("");
                    continue;
                }
                const im = /^([ \t]+)(.*)$/.exec(next);
                if (!im) break;
                if (!indent) indent = im[1].length;
                if (im[1].length < indent) break;
                collected.push(im[1].length > indent ? next.slice(indent) : im[2]);
            }
            while (collected.length && collected[collected.length - 1] === "") collected.pop();
            const value = style === ">" ? collected.join(" ").trim() : collected.join("\n");
            out.set(key, {present: true, value});
            i = Math.max(i, j - 1);
            continue;
        }
        out.set(key, {present: true, value: parseTqScalar(rest)});
    }
    return out;
}

function truthyTq(value: unknown): boolean {
    if (value === null || value === undefined || value === false) return false;
    if (typeof value === "string") return !/^(?:false|no|off|null|~)?$/i.test(value.trim());
    if (typeof value === "number") return value !== 0;
    return !!value;
}

/** 从查询所在文件的 frontmatter 生成 Query File Defaults 指令行。 */
export function buildTasksQueryFileDefaults(frontmatterRaw: string): string {
    const props = parseTasksQueryFileDefaultProperties(frontmatterRaw);
    const lines: string[] = [];
    for (const def of TASKS_QUERY_FILE_DEFAULT_DEFS) {
        const entry = props.get(def.name);
        if (!entry?.present) continue;
        const value = entry.value;
        if (def.kind === "instruction") {
            if (def.name === "TQ_explain") {
                if (truthyTq(value)) lines.push("explain");
            } else if (def.name === "TQ_short_mode") {
                lines.push(truthyTq(value) ? "short mode" : "full mode");
            }
            continue;
        }
        if (def.kind === "showAndHide") {
            lines.push(`${truthyTq(value) ? "show" : "hide"} ${def.display || ""}`.trim());
            continue;
        }
        if (def.kind === "addValue" && typeof value === "string" && value.trim()) {
            lines.push(value.trim());
        }
    }
    return lines.join("\n");
}

/** 读取完整 Markdown 文本的 frontmatter 并生成 query defaults 指令；无 frontmatter 返回空串。 */
export function tasksQueryFileDefaultsFromText(text: string): string {
    const split = splitFrontmatter(text);
    if (!split) return "";
    return buildTasksQueryFileDefaults(split.raw);
}

/** 把当前文件 frontmatter 中的 TQ_* 指令前置到查询块源码；和参考 `.query(props).append(block)` 等价。 */
export function applyTasksQueryFileDefaults(source: string, currentText?: string): string {
    if (!currentText) return source;
    const defaults = tasksQueryFileDefaultsFromText(currentText);
    if (!defaults) return source;
    return `${defaults}\n${source}`;
}

function frontmatterExistingKeys(raw: string): Set<string> {
    const keys = new Set<string>();
    for (const line of String(raw || "").split(/\r?\n/)) {
        const m = /^([A-Za-z0-9_][A-Za-z0-9_-]*)\s*:/.exec(line);
        if (m) keys.add(m[1]);
    }
    return keys;
}

/**
 * 命令「Add all Query File Defaults properties」：向当前 Markdown 文本的 frontmatter
 * 补齐缺失的 TQ_* 属性，值为 `null`；已有属性保持原值，不重复写入。
 */
export function ensureAllTasksQueryFileDefaultProperties(text: string): {text: string; added: string[]} {
    const source = String(text ?? "");
    const bom = source.startsWith("\uFEFF") ? "\uFEFF" : "";
    const plain = bom ? source.slice(1) : source;
    const eol = /\r\n/.test(plain) ? "\r\n" : "\n";
    const fm = /^(---[ \t]*\r?\n)([\s\S]*?)(\r?\n---[ \t]*(?:\r?\n|$))/.exec(plain);
    if (!fm) {
        const added = [...TASKS_QUERY_FILE_DEFAULT_PROPERTIES];
        const rendered = added.map(key => `${key}: null`).join(eol);
        return {text: `${bom}---${eol}${rendered}${eol}---${eol}${plain}`, added};
    }
    const existing = frontmatterExistingKeys(fm[2]);
    const added = TASKS_QUERY_FILE_DEFAULT_PROPERTIES.filter(key => !existing.has(key));
    if (!added.length) return {text: source, added: []};
    const rawBlock = fm[2];
    const rendered = added.map(key => `${key}: null`).join(eol);
    const insertBlock = rawBlock.trim() ? `${rawBlock}${eol}${rendered}` : rendered;
    return {
        text: `${bom}${fm[1]}${insertBlock}${fm[3]}${plain.slice(fm[0].length)}`,
        added,
    };
}