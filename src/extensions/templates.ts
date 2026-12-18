// Templater：从 Obsidian templater 模块迁移的核心模板能力。
// - 模板是模板文件夹下的 .md 文件；
// - 支持 {{date}}/{{time}}/{{title}} 与常用 <% tp.date.now() %>、<% tp.file.title %>；
// - 选中模板后插到当前可见 Markdown 页签的光标处；没有可编辑页签时复制到剪贴板。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readTextFile, writeFile, renameFile, mkdir} from "../api/file";
import {nativeStat} from "../api/native-fs";
import {walkFiles} from "../utils/wikilink";
import {joinPath, basename, dirname, extname, normalizePath} from "../utils/path";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {showOpenDialog} from "../utils/open-dialog";
import {getVisibleMarkdownContent, insertMarkdownIntoVisibleTab, getVisibleMarkdownSelection} from "../tabs/markdown-tab";

interface FolderTemplateRule {
    folder: string;
    template: string;
}

interface TemplateConfig {
    folder: string;
    scriptsFolder: string;
    folderTemplates: FolderTemplateRule[];
}

interface TemplateItem {
    path: string;
    name: string;
}

const STORAGE_KEY = "templates.json";
let config: TemplateConfig = {folder: "", scriptsFolder: "", folderTemplates: []};
const AsyncFunction = (new Function("return (async function(){}).constructor")()) as new (...args: string[]) => (...args: any[]) => Promise<any>;

function normalizeConfig(raw: any): TemplateConfig {
    const src = typeof raw === "string" && raw.trim() ? (() => { try { return JSON.parse(raw); } catch { return {}; } })() : (raw || {});
    const rules: FolderTemplateRule[] = Array.isArray(src?.folderTemplates)
        ? src.folderTemplates
            .filter((r: any) => r && typeof r === "object")
            .map((r: any) => ({
                folder: String(r.folder || "").trim().replace(/[\\/]+$/, ""),
                template: String(r.template || "").trim(),
            }))
            .filter((r: FolderTemplateRule) => r.folder && r.template)
        : [];
    return {
        folder: String(src?.folder || "").trim().replace(/[\\/]+$/, ""),
        scriptsFolder: String(src?.scriptsFolder || "").trim().replace(/[\\/]+$/, ""),
        folderTemplates: rules,
    };
}

export async function initTemplates(plugin: Plugin): Promise<void> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        config = raw ? normalizeConfig(raw) : {folder: "", scriptsFolder: "", folderTemplates: []};
    } catch (e) {
        console.warn("[syfe-tpl] 读取模板设置失败:", e);
        config = {folder: "", scriptsFolder: "", folderTemplates: []};
    }
}

async function saveConfig(plugin: Plugin): Promise<void> {
    await plugin.saveData(STORAGE_KEY, JSON.stringify(config));
}

/** 精确判断文件是否存在：内核 getFile 缺文件返回 202（readTextFile 不会抛错），不能靠它判断。 */
async function fileExists(path: string): Promise<boolean> {
    if (!path.startsWith("/")) {
        try {
            await readTextFile(path);
            return true;
        } catch {
            return false;
        }
    }
    try {
        const token = (window as any)?.siyuan?.config?.system?.conf?.api?.token;
        const resp = await fetch("/api/file/getFile", {
            method: "POST",
            headers: {"Content-Type": "application/json", ...(token ? {Authorization: `Token ${token}`} : {})},
            body: JSON.stringify({path}),
        });
        return resp.status === 200;
    } catch {
        return false;
    }
}

async function listTemplates(): Promise<TemplateItem[]> {
    if (!config.folder) return [];
    const out: {path: string; name: string; size: number; updated: string}[] = [];
    await walkFiles(config.folder, out, {exts: new Set([".md"]), maxFiles: 2000, maxDirs: 400});
    return out
        .map(f => ({path: f.path, name: f.name.replace(/\.md$/i, "")}))
        .sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
}

/** 加载用户脚本文件夹里的 .js：支持 module.exports / exports，单函数或函数对象映射到 tp.user.<文件名>。 */
async function loadUserScripts(): Promise<Record<string, any>> {
    const out: Record<string, any> = {};
    if (!config.scriptsFolder) return out;
    const files: {path: string; name: string; size: number; updated: string}[] = [];
    try {
        await walkFiles(config.scriptsFolder, files, {exts: new Set([".js"]), maxFiles: 500, maxDirs: 100});
    } catch {
        return out;
    }
    for (const file of files) {
        const key = file.name.replace(/\.js$/i, "");
        if (!key) continue;
        try {
            const code = await readTextFile(file.path);
            const moduleObj: {exports: any} = {exports: {}};
            const req = (s: string) => (window as any).require ? (window as any).require(s) : undefined;
            const runner = new AsyncFunction("require", "module", "exports", code);
            const ret = await runner(req, moduleObj, moduleObj.exports);
            let exported = moduleObj.exports;
            if (!exported || (typeof exported === "object" && Object.keys(exported).length === 0 && ret !== undefined)) exported = ret;
            if (exported && typeof exported === "object" && "default" in exported) exported = exported.default;
            if (typeof exported === "function") out[key] = exported;
            else if (exported && typeof exported === "object") {
                const obj: Record<string, any> = {};
                for (const [k, v] of Object.entries(exported)) {
                    if (typeof v === "function") obj[k] = v;
                }
                if (Object.keys(obj).length) out[key] = obj;
            }
        } catch (e) {
            console.warn(`[syfe-tpl] 加载用户脚本失败：${file.path}`, e);
        }
    }
    return out;
}

async function resolveFolderTemplate(path: string): Promise<TemplateItem | null> {
    const norm = String(path || "").replace(/\\/g, "/").replace(/\/+/g, "/");
    if (!norm) return null;
    let best: FolderTemplateRule | null = null;
    for (const rule of config.folderTemplates) {
        const folder = rule.folder.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/+$/, "");
        if (!folder) continue;
        if (norm === folder || norm.startsWith(folder + "/")) {
            if (!best || folder.length > best.folder.length) best = rule;
        }
    }
    if (!best) return null;
    const templates = await listTemplates();
    const rawName = best.template.replace(/\\/g, "/");
    const cleanName = rawName.replace(/\.md$/i, "");
    return templates.find(t => t.path === rawName)
        || templates.find(t => t.name === cleanName)
        || templates.find(t => t.name.toLowerCase() === cleanName.toLowerCase())
        || templates.find(t => t.path.endsWith("/" + cleanName + ".md"))
        || null;
}

function pad(n: number): string {
    return n < 10 ? "0" + n : String(n);
}

function daysInMonth(year: number, month0: number): number {
    return new Date(year, month0 + 1, 0).getDate();
}

function isoWeekOf(d: Date): {year: number; week: number} {
    const t = new Date(d.getFullYear(), d.getMonth(), d.getDate());
    const day = t.getDay() || 7;
    t.setDate(t.getDate() + 4 - day);
    const yearStart = new Date(t.getFullYear(), 0, 1);
    const week = Math.ceil((((t.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
    return {year: t.getFullYear(), week};
}

function dayOfYear(d: Date): number {
    const start = new Date(d.getFullYear(), 0, 0);
    return Math.floor((d.getTime() - start.getTime()) / 86400000);
}

/** Moment 兼容日期格式化（覆盖 Templater/QuickAdd 常用 token 与 [字面量] 转义）。 */
export function formatMomentDate(pattern: string, d = new Date()): string {
    const week = ["日", "一", "二", "三", "四", "五", "六"];
    const month = d.getMonth() + 1;
    const hour = d.getHours();
    const min = d.getMinutes();
    const sec = d.getSeconds();
    const tzMin = -d.getTimezoneOffset();
    const tzSign = tzMin >= 0 ? "+" : "-";
    const tzAbs = Math.abs(tzMin);
    const iso = isoWeekOf(d);
    const values: Record<string, string> = {
        YYYY: String(d.getFullYear()),
        YY: String(d.getFullYear()).slice(-2),
        GGGG: String(iso.year),
        MMMM: `${month}月`,
        MMM: `${month}月`,
        MM: pad(month),
        M: String(month),
        DDDD: pad(dayOfYear(d)).padStart(3, "0"),
        DDD: String(dayOfYear(d)),
        DD: pad(d.getDate()),
        D: String(d.getDate()),
        Do: `${d.getDate()}日`,
        dddd: `星期${week[d.getDay()]}`,
        ddd: `周${week[d.getDay()]}`,
        dd: week[d.getDay()],
        d: String(d.getDay()),
        HH: pad(hour),
        H: String(hour),
        hh: pad(hour % 12 || 12),
        h: String(hour % 12 || 12),
        kk: pad(hour === 0 ? 24 : hour),
        k: String(hour === 0 ? 24 : hour),
        mm: pad(min),
        m: String(min),
        ss: pad(sec),
        s: String(sec),
        SSS: String(d.getMilliseconds()).padStart(3, "0"),
        A: hour < 12 ? "AM" : "PM",
        a: hour < 12 ? "am" : "pm",
        Q: String(Math.floor(d.getMonth() / 3) + 1),
        WW: pad(iso.week),
        w: String(iso.week),
        ZZ: `${tzSign}${pad(Math.floor(tzAbs / 60))}${pad(tzAbs % 60)}`,
        Z: `${tzSign}${pad(Math.floor(tzAbs / 60))}:${pad(tzAbs % 60)}`,
        X: String(Math.floor(d.getTime() / 1000)),
        x: String(d.getTime()),
    };
    const tokenRe = /\[([^\]]*)\]|YYYY|GGGG|MMMM|MMM|DDDD|DDD|dddd|ddd|dd|Do|YY|MM|M|DD|D|HH|H|hh|h|kk|k|mm|m|ss|s|SSS|ZZ|Z|A|a|Q|WW|w|X|x|d/g;
    return String(pattern || "").replace(tokenRe, (_m, literal) => literal !== undefined ? literal : (values[_m] ?? _m));
}

function parseReferenceDate(reference?: unknown, referenceFormat?: unknown, now = new Date()): Date {
    if (reference == null || reference === "") return new Date(now.getTime());
    if (reference instanceof Date) return new Date(reference.getTime());
    const refText = String(reference).trim();
    const format = String(referenceFormat ?? "").trim();
    if (format) {
        const order: string[] = [];
        const tokenRe = /YYYY|YY|MMMM|MMM|MM|M|DD|D|HH|H|hh|h|kk|k|mm|m|ss|s|SSS|A|a|ZZ|Z/g;
        let reText = "^";
        let last = 0;
        let m: RegExpExecArray | null;
        while ((m = tokenRe.exec(format))) {
            reText += format.slice(last, m.index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            const tok = m[0];
            const name = `g${order.length}`;
            order.push(tok);
            if (tok === "YYYY") reText += `(?<${name}>\\d{4})`;
            else if (tok === "YY") reText += `(?<${name}>\\d{1,2})`;
            else if (tok === "SSS") reText += `(?<${name}>\\d{1,3})`;
            else if (tok === "A" || tok === "a") reText += `(?<${name}>[AaPp][Mm])`;
            else if (tok === "Z") reText += `(?<${name}>[+-]\\d{2}:?\\d{2})`;
            else if (tok === "ZZ") reText += `(?<${name}>[+-]\\d{4})`;
            else reText += `(?<${name}>\\d{1,4})`;
            last = tokenRe.lastIndex;
        }
        reText += format.slice(last).replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "$";
        let match: RegExpExecArray | null = null;
        try { match = new RegExp(reText, "i").exec(refText); } catch { match = null; }
        if (!match?.groups) throw new Error("Invalid reference date format, try specifying one with the argument 'reference_format'");
        const parts: Record<string, number> = {year: now.getFullYear(), month0: 0, day: 1, hour: 0, minute: 0, second: 0, ms: 0};
        let has12Hour = false;
        order.forEach((tok, i) => {
            const raw = match!.groups![`g${i}`] || "";
            const n = Number(raw);
            if (tok === "YYYY") parts.year = n;
            else if (tok === "YY") parts.year = n < 70 ? 2000 + n : 1900 + n;
            else if (tok === "MM" || tok === "M" || tok === "MMM" || tok === "MMMM") parts.month0 = Math.max(0, n - 1);
            else if (tok === "DD" || tok === "D") parts.day = n;
            else if (tok === "HH" || tok === "H") parts.hour = n;
            else if (tok === "hh" || tok === "h") {
                parts.hour = n;
                has12Hour = true;
            } else if (tok === "kk" || tok === "k") parts.hour = n === 24 ? 0 : n;
            else if (tok === "mm" || tok === "m") parts.minute = n;
            else if (tok === "ss" || tok === "s") parts.second = n;
            else if (tok === "SSS") parts.ms = Number(raw.padEnd(3, "0").slice(0, 3));
        });
        // 12 小时制 AM/PM 兼容
        const ampm = has12Hour ? /(am|pm)/i.exec(refText) : null;
        if (ampm) {
            const isPm = ampm[1].toLowerCase() === "pm";
            if (isPm && parts.hour < 12) parts.hour += 12;
            if (!isPm && parts.hour === 12) parts.hour = 0;
        }
        if (parts.month0 < 0 || parts.month0 > 11 || parts.day < 1 || parts.day > daysInMonth(parts.year, parts.month0)) {
            throw new Error("Invalid reference date format, try specifying one with the argument 'reference_format'");
        }
        return new Date(parts.year, parts.month0, parts.day, parts.hour, parts.minute, parts.second, parts.ms);
    }
    const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[T\s](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?/.exec(refText);
    if (m) {
        const year = Number(m[1]);
        const month0 = Number(m[2]) - 1;
        const day = Number(m[3]);
        if (month0 < 0 || month0 > 11 || day < 1 || day > daysInMonth(year, month0)) {
            throw new Error("Invalid reference date format, try specifying one with the argument 'reference_format'");
        }
        const hasTime = m[4] !== undefined;
        return new Date(year, month0, day, hasTime ? Number(m[4]) : 0, hasTime ? Number(m[5]) : 0, m[6] ? Number(m[6]) : 0);
    }
    const parsed = new Date(refText);
    if (!Number.isNaN(parsed.getTime())) return parsed;
    throw new Error("Invalid reference date format, try specifying one with the argument 'reference_format'");
}

interface DurationParts {
    years: number;
    months: number;
    days: number;
    hours: number;
    minutes: number;
    seconds: number;
    ms: number;
}

function parseDuration(offset: unknown): DurationParts | null {
    const out: DurationParts = {years: 0, months: 0, days: 0, hours: 0, minutes: 0, seconds: 0, ms: 0};
    if (typeof offset === "number" && Number.isFinite(offset)) {
        out.days = offset;
        return out;
    }
    if (typeof offset !== "string") return out;
    const raw = offset.trim();
    if (!raw) return out;
    if (/^[+-]?\d+(?:\.\d+)?$/.test(raw)) {
        out.days = Number(raw);
        return out;
    }
    const iso = /^([+-])?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(raw);
    if (iso) {
        const sign = iso[1] === "-" ? -1 : 1;
        if (iso[2]) out.years += sign * Number(iso[2]);
        if (iso[3]) out.months += sign * Number(iso[3]);
        if (iso[4]) out.days += sign * Number(iso[4]) * 7;
        if (iso[5]) out.days += sign * Number(iso[5]);
        if (iso[6]) out.hours += sign * Number(iso[6]);
        if (iso[7]) out.minutes += sign * Number(iso[7]);
        if (iso[8]) out.seconds += sign * Number(iso[8]);
        return out;
    }
    const unitRe = /([+-]?\d+(?:\.\d+)?)\s*(milliseconds?|msecs?|ms|months?|minutes?|mins?|seconds?|secs?|s|hours?|hrs?|h|days?|d|weeks?|w|years?|yrs?|y|m)/gi;
    let matched = false;
    let m: RegExpExecArray | null;
    while ((m = unitRe.exec(raw))) {
        matched = true;
        const n = Number(m[1]);
        const u = m[2].toLowerCase();
        if (u.startsWith("y")) out.years += n;
        else if (u.startsWith("mo")) out.months += n;
        else if (u.startsWith("w")) out.days += n * 7;
        else if (u.startsWith("d")) out.days += n;
        else if (u.startsWith("h")) out.hours += n;
        else if (u.startsWith("ms") || u.startsWith("msec") || u.startsWith("milli")) out.ms += n;
        else if (u.startsWith("m")) out.minutes += n;
        else if (u.startsWith("s")) out.seconds += n;
    }
    if (!matched) return null;
    return out;
}

function addDuration(base: Date, dur: DurationParts): Date {
    let year = base.getFullYear() + Math.trunc(dur.years);
    let monthTotal = base.getMonth() + Math.trunc(dur.months);
    let yearCarry = Math.floor(monthTotal / 12);
    let month0 = ((monthTotal % 12) + 12) % 12;
    year += yearCarry;
    const day = Math.min(base.getDate(), daysInMonth(year, month0));
    const d = new Date(year, month0, day, base.getHours(), base.getMinutes(), base.getSeconds(), base.getMilliseconds());
    const fractionalYears = dur.years - Math.trunc(dur.years);
    const fractionalMonths = dur.months - Math.trunc(dur.months);
    const totalMs = (dur.days + fractionalMonths * 30 + fractionalYears * 365) * 86400000
        + dur.hours * 3600000 + dur.minutes * 60000 + dur.seconds * 1000 + dur.ms;
    if (totalMs) d.setTime(d.getTime() + Math.round(totalMs));
    return d;
}

function fmtDate(pattern: string, d = new Date()): string {
    return formatMomentDate(pattern, d);
}

function activeTabTitle(): string {
    const el = document.querySelector(".layout-tab-bar .item--focus .item__text") as HTMLElement | null
        || document.querySelector(".layout-tab-bar .item--focus") as HTMLElement | null;
    const text = (el?.textContent || "").replace(/^[●\s]+/, "").replace(/\.md$/i, "").trim();
    return text || "未命名";
}

function parseYamlScalar(raw: string): any {
    let v = String(raw || "").trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (v === "true") return true;
    if (v === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
    return v;
}

function parseFrontmatter(text: string): Record<string, any> {
    const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(String(text || ""));
    if (!m) return {};
    const out: Record<string, any> = {};
    let currentKey = "";
    for (const rawLine of m[1].split(/\r?\n/)) {
        const line = rawLine.replace(/\s+$/, "");
        if (!line.trim() || /^\s*#/.test(line)) continue;
        const listItem = /^\s+-\s+(.*)$/.exec(line);
        if (listItem && currentKey) {
            if (!Array.isArray(out[currentKey])) out[currentKey] = [];
            out[currentKey].push(parseYamlScalar(listItem[1]));
            continue;
        }
        const kv = /^([A-Za-z0-9_\-\u4e00-\u9fa5]+)\s*:\s*(.*)$/.exec(line);
        if (!kv) continue;
        currentKey = kv[1];
        const value = kv[2].trim();
        if (!value) out[currentKey] = [];
        else if (/^\[.*\]$/.test(value)) out[currentKey] = value.slice(1, -1).split(",").map(v => parseYamlScalar(v.trim())).filter(v => v !== "");
        else out[currentKey] = parseYamlScalar(value);
    }
    return out;
}

function extractTagsFromText(text: string, fm: Record<string, any>): string[] {
    const tags = new Set<string>();
    const fmTags = fm?.tags ?? fm?.tag;
    if (Array.isArray(fmTags)) fmTags.forEach(t => { const s = String(t || "").replace(/^#/, "").trim(); if (s) tags.add(s); });
    else if (typeof fmTags === "string") fmTags.split(/[,\s]+/).forEach(t => { const s = t.replace(/^#/, "").trim(); if (s) tags.add(s); });
    const body = String(text || "").replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
    const re = /(^|[\s(（\[【])#([A-Za-z0-9_\-\u4e00-\u9fa5/]+)/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(body))) {
        if (/^\d+$/.test(m[2])) continue;
        tags.add(m[2]);
    }
    return Array.from(tags);
}

interface ActiveTemplateFile {
    path: string;
    text: string;
    frontmatter: Record<string, any>;
    tags: string[];
    selection?: string;
}

function getActiveTemplateFile(plugin: any): ActiveTemplateFile {
    let path = "";
    let text = "";
    let selection = "";
    try {
        const active = plugin ? getVisibleMarkdownContent(plugin) : null;
        if (active) {
            path = active.path || "";
            text = active.text || "";
        }
        if (plugin) selection = getVisibleMarkdownSelection(plugin);
    } catch { /* ignore */ }
    const frontmatter = parseFrontmatter(text);
    return {path, text, frontmatter, tags: extractTagsFromText(text, frontmatter), selection};
}

function toVaultRelative(kernelPath: string): string {
    let norm = String(kernelPath || "").replace(/\\/g, "/").replace(/\/+/g, "/");
    const ws = String(getWorkspacePath() || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (ws) {
        const lowerNorm = norm.toLowerCase();
        const lowerWs = ws.toLowerCase();
        if (lowerNorm === lowerWs.toLowerCase() + "/data" || lowerNorm === lowerWs.toLowerCase() + "/data/") return "";
        if (lowerNorm.startsWith(lowerWs.toLowerCase() + "/data/")) return norm.slice(ws.length + 6);
        if (lowerNorm.startsWith(lowerWs.toLowerCase() + "/")) return norm.slice(ws.length + 1).replace(/^data\//, "");
    }
    if (norm === "/data" || norm === "/data/") return "";
    if (norm.startsWith("/data/")) return norm.slice(6);
    return norm.replace(/^\/+/, "");
}

function templateTFile(path: string): {path: string; name: string; basename: string; extension: string} {
    const rel = toVaultRelative(path);
    const name = basename(rel);
    const ext = extname(rel).replace(/^\./, "");
    return {path: rel, name, basename: name.replace(/\.[^.]+$/, ""), extension: ext};
}

function templateItemText(textItems: unknown, item: any, index: number): string {
    if (typeof textItems === "function") {
        try { return String((textItems as (item: any) => unknown)(item) ?? ""); } catch { return String(item ?? ""); }
    }
    if (Array.isArray(textItems)) return String(textItems[index] ?? item ?? "");
    return String(item ?? textItems ?? "");
}

export function openSuggesterModal(
    textItems: unknown,
    items: unknown[],
    throwOnCancel = false,
    placeholder = "请选择",
    limit?: number,
    defaultValue?: any,
): Promise<any> {
    return new Promise((resolve, reject) => {
        const values = Array.isArray(items) ? items : (items == null ? [] : [items]);
        const allTexts = values.map((item, i) => templateItemText(textItems, item, i));
        let settled = false;
        const dlg = new Dialog({
            title: String(placeholder || "请选择"),
            width: "420px",
            content: `<div class="b3-dialog__content syfe-tpl-suggester">
                <input class="b3-text-field syfe-tpl-suggester__filter" id="syfe-tpl-sug-filter" placeholder="输入关键词筛选…" autocomplete="off">
                <div class="syfe-tpl-suggester__list" id="syfe-tpl-sug-list"></div>
            </div>`,
        });
        const listEl = dlg.element.querySelector("#syfe-tpl-sug-list") as HTMLElement;
        const filterEl = dlg.element.querySelector("#syfe-tpl-sug-filter") as HTMLInputElement;
        const done = (ok: boolean, value?: any) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            if (ok) resolve(value);
            else if (throwOnCancel) reject(new Error("用户取消了选择"));
            else resolve(null);
        };
        const sameValue = (a: any, b: any) => a === b || (typeof a === "string" && typeof b === "string" && a === b);
        const render = (kw: string) => {
            const q = kw.trim().toLowerCase();
            let rows = allTexts.map((t, i) => ({t, i})).filter(r => !q || r.t.toLowerCase().includes(q));
            if (typeof limit === "number" && limit > 0) rows = rows.slice(0, limit);
            const activeRow = rows.find(r => defaultValue !== undefined && sameValue(values[r.i], defaultValue));
            listEl.innerHTML = rows.length
                ? rows.map(r => `<button type="button" class="syfe-tpl-suggester__item${r === activeRow ? " is-active" : ""}" data-idx="${r.i}">${r.t.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</button>`).join("")
                : `<div class="syfe-tpl-suggester__empty">没有匹配项</div>`;
            listEl.querySelectorAll<HTMLElement>("[data-idx]").forEach(btn => {
                btn.addEventListener("click", () => done(true, values[Number(btn.dataset.idx)]));
            });
        };
        render("");
        filterEl.addEventListener("input", () => render(filterEl.value));
        filterEl.addEventListener("keydown", (ev: KeyboardEvent) => {
            if (ev.key === "Enter") {
                ev.preventDefault();
                const first = listEl.querySelector<HTMLElement>(".syfe-tpl-suggester__item.is-active")
                    || listEl.querySelector<HTMLElement>("[data-idx]");
                if (first) first.click();
            } else if (ev.key === "Escape") {
                ev.preventDefault();
                done(false);
            }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) {
                    settled = true;
                    if (throwOnCancel) reject(new Error("用户取消了选择"));
                    else resolve(null);
                }
                origDestroy();
            };
        }
        window.setTimeout(() => filterEl.focus(), 30);
    });
}

/** Templater tp.system.multi_suggester 多选弹窗。 */
export function openMultiSuggesterModal(
    textItems: unknown,
    items: unknown[],
    throwOnCancel = false,
    title = "",
    limit?: number,
    defaultValues?: unknown[],
): Promise<any[]> {
    return new Promise((resolve, reject) => {
        const values = Array.isArray(items) ? items : (items == null ? [] : [items]);
        const allTexts = values.map((item, i) => templateItemText(textItems, item, i));
        const defaults = Array.isArray(defaultValues) ? defaultValues : [];
        const selected = new Set<number>();
        values.forEach((v, i) => {
            if (defaults.some(d => d === v || (typeof d === "string" && typeof v === "string" && d === v))) selected.add(i);
        });
        let settled = false;
        const dlg = new Dialog({
            title: String(title || "请选择（可多选）"),
            width: "440px",
            content: `<div class="b3-dialog__content syfe-tpl-suggester syfe-tpl-multisug">
                <input class="b3-text-field syfe-tpl-suggester__filter" id="syfe-tpl-msug-filter" placeholder="输入关键词筛选…" autocomplete="off">
                <div class="syfe-tpl-suggester__list" id="syfe-tpl-msug-list"></div>
                <div class="syfe-tpl-suggester__actions">
                    <span class="syfe-tpl-suggester__count" id="syfe-tpl-msug-count"></span>
                    <button type="button" class="b3-button b3-button--outline" id="syfe-tpl-msug-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-tpl-msug-ok">确定</button>
                </div>
            </div>`,
        });
        const listEl = dlg.element.querySelector("#syfe-tpl-msug-list") as HTMLElement;
        const filterEl = dlg.element.querySelector("#syfe-tpl-msug-filter") as HTMLInputElement;
        const countEl = dlg.element.querySelector("#syfe-tpl-msug-count") as HTMLElement;
        const done = (ok: boolean, value?: any[]) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            if (ok) resolve(value || []);
            else if (throwOnCancel) reject(new Error("用户取消了选择"));
            else resolve([]);
        };
        const updateCount = () => {
            countEl.textContent = selected.size ? `已选 ${selected.size} 项` : "未选择";
        };
        const render = (kw: string) => {
            const q = kw.trim().toLowerCase();
            let rows = allTexts.map((t, i) => ({t, i})).filter(r => !q || r.t.toLowerCase().includes(q));
            if (typeof limit === "number" && limit > 0) rows = rows.slice(0, limit);
            listEl.innerHTML = rows.length
                ? rows.map(r => `<button type="button" class="syfe-tpl-suggester__item${selected.has(r.i) ? " is-active is-selected" : ""}" data-idx="${r.i}"><span class="syfe-tpl-suggester__check">${selected.has(r.i) ? "☑" : "☐"}</span>${r.t.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</button>`).join("")
                : `<div class="syfe-tpl-suggester__empty">没有匹配项</div>`;
            listEl.querySelectorAll<HTMLElement>("[data-idx]").forEach(btn => {
                btn.addEventListener("click", () => {
                    const idx = Number(btn.dataset.idx);
                    if (selected.has(idx)) selected.delete(idx);
                    else selected.add(idx);
                    render(filterEl.value);
                });
            });
            updateCount();
        };
        render("");
        filterEl.addEventListener("input", () => render(filterEl.value));
        filterEl.addEventListener("keydown", (ev: KeyboardEvent) => {
            if (ev.key === "Enter") {
                ev.preventDefault();
                done(true, values.filter((_v, i) => selected.has(i)));
            } else if (ev.key === "Escape") {
                ev.preventDefault();
                done(false);
            }
        });
        (dlg.element.querySelector("#syfe-tpl-msug-ok") as HTMLButtonElement).addEventListener("click", () => {
            done(true, values.filter((_v, i) => selected.has(i)));
        });
        (dlg.element.querySelector("#syfe-tpl-msug-cancel") as HTMLButtonElement).addEventListener("click", () => done(false));
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) {
                    settled = true;
                    if (throwOnCancel) reject(new Error("用户取消了选择"));
                    else resolve([]);
                }
                origDestroy();
            };
        }
        window.setTimeout(() => filterEl.focus(), 30);
    });
}

/** Templater tp.system.prompt 弹窗：支持多行、throw_on_cancel、默认选中文本。 */
export function openTemplatePromptModal(
    promptText: string,
    defaultValue = "",
    throwOnCancel = false,
    multiLine = false,
    selectDefaultValue = false,
): Promise<string | null> {
    return new Promise((resolve, reject) => {
        let settled = false;
        const dlg = new Dialog({
            title: "模板输入",
            width: "460px",
            content: `<div class="b3-dialog__content syfe-tpl-prompt">
                <div class="syfe-tpl-prompt__label">${String(promptText || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/\n/g, "<br>")}</div>
                ${multiLine
                    ? `<textarea class="b3-text-field syfe-tpl-prompt__input" id="syfe-tpl-prompt-input" rows="6" spellcheck="false"></textarea>`
                    : `<input class="b3-text-field syfe-tpl-prompt__input" id="syfe-tpl-prompt-input" type="text" autocomplete="off" />`}
                <div class="syfe-tpl-prompt__actions">
                    <button type="button" class="b3-button b3-button--outline" id="syfe-tpl-prompt-cancel">取消</button>
                    <button type="button" class="b3-button" id="syfe-tpl-prompt-ok">确定</button>
                </div>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-tpl-prompt-input") as HTMLInputElement | HTMLTextAreaElement;
        input.value = String(defaultValue ?? "");
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            const value = input.value;
            try { dlg.destroy(); } catch { /* ignore */ }
            if (ok) resolve(value);
            else if (throwOnCancel) reject(new Error("用户取消了输入"));
            else resolve(null);
        };
        (dlg.element.querySelector("#syfe-tpl-prompt-ok") as HTMLButtonElement).addEventListener("click", () => finish(true));
        (dlg.element.querySelector("#syfe-tpl-prompt-cancel") as HTMLButtonElement).addEventListener("click", () => finish(false));
        (input as HTMLElement).addEventListener("keydown", (ev) => {
            const e = ev as KeyboardEvent;
            if (e.key === "Escape") {
                e.preventDefault();
                finish(false);
            } else if (e.key === "Enter") {
                if (!multiLine) {
                    e.preventDefault();
                    finish(true);
                } else if (e.ctrlKey || e.metaKey) {
                    e.preventDefault();
                    finish(true);
                }
            }
        });
        const origDestroy = dlg.destroy?.bind(dlg);
        if (origDestroy) {
            (dlg as any).destroy = () => {
                if (!settled) {
                    settled = true;
                    if (throwOnCancel) reject(new Error("用户取消了输入"));
                    else resolve(null);
                }
                origDestroy();
            };
        }
        window.setTimeout(() => {
            input.focus();
            if (selectDefaultValue) input.select();
        }, 30);
    });
}

interface TemplateTpRunContext {
    plugin?: any;
    activeFile?: string;
    templatePath?: string;
    runMode?: number;
    afterCallbacks: Array<() => any>;
    cursorAppends: string[];
    createDepth: number;
    includeDepth: number;
}

const TEMPLATE_RUN_MODES = {
    CreateNewFromTemplate: 0,
    AppendActiveFile: 1,
    OverwriteFile: 2,
    OverwriteActiveFile: 3,
    DynamicProcessor: 4,
    StartupTemplate: 5,
};

async function resolveTemplateFileRef(ref: unknown, purpose = "tp.file.include"): Promise<string> {
    let name = ref && typeof ref === "object"
        ? String((ref as any).path || "")
        : String(ref ?? "");
    name = name.trim();
    const wiki = /^\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(name);
    if (wiki) name = wiki[1].trim();
    name = name.replace(/^["']|["']$/g, "");
    if (!name) throw new Error(`${purpose} 需要模板文件名或路径`);
    let targetPath = "";
    if (name.startsWith("/data/") || name === "/data") {
        targetPath = normalizePath(name);
    } else if (/^[A-Za-z]:[\\/]/.test(name) || name.startsWith("\\\\")) {
        targetPath = normalizePath(name);
    } else if (/[\\/]/.test(name) || name.startsWith("/")) {
        const rootCandidate = resolveVaultFilePath(name, config.folder || "/data");
        targetPath = rootCandidate;
        if (!pathExistsSync(targetPath)) {
            const folderCandidate = config.folder ? normalizePath(joinPath(config.folder, name.replace(/^\/+/, ""))) : "";
            if (folderCandidate && pathExistsSync(folderCandidate)) targetPath = folderCandidate;
        }
    } else {
        const cleanName = name.replace(/\.md$/i, "");
        const all = await listTemplates();
        const found = all.find(t => t.name === cleanName) || all.find(t => t.name.toLowerCase() === cleanName.toLowerCase());
        if (found) targetPath = found.path;
        else if (config.folder) targetPath = joinPath(config.folder, `${cleanName}.md`);
        if (!targetPath) targetPath = joinPath("/data", `${cleanName}.md`);
    }
    if (!targetPath) throw new Error(`模板不存在：${name}（请先在模板设置中选择模板文件夹）`);
    if (!(await fileExists(targetPath))) throw new Error(`模板不存在：${name}`);
    return normalizePath(targetPath);
}

function resolveVaultFilePath(raw: unknown, baseFolder?: string): string {
    let text = String(raw ?? "").trim().replace(/\\/g, "/");
    text = text.replace(/^["']|["']$/g, "");
    if (!text) return "";
    if (text.startsWith("/data/") || text === "/data") return normalizePath(text);
    if (text.startsWith("/")) return normalizePath(text);
    if (baseFolder && !/[\\/]/.test(text)) return normalizePath(joinPath(baseFolder, text));
    return normalizePath(joinPath("/data", text));
}

function pathExistsSync(path: string): boolean {
    return !!path && !!nativeStat(path);
}

function buildTp(
    active: ActiveTemplateFile = {path: "", text: "", frontmatter: {}, tags: []},
    userScripts: Record<string, any> = {},
    ctx?: Partial<TemplateTpRunContext>,
): any {
    const now = new Date();
    const runCtx: TemplateTpRunContext = {
        plugin: ctx?.plugin,
        activeFile: ctx?.activeFile,
        templatePath: ctx?.templatePath,
        runMode: ctx?.runMode ?? TEMPLATE_RUN_MODES.AppendActiveFile,
        afterCallbacks: ctx?.afterCallbacks || [],
        cursorAppends: ctx?.cursorAppends || [],
        createDepth: ctx?.createDepth ?? 0,
        includeDepth: ctx?.includeDepth ?? 0,
    };
    const currentActiveFolder = () => dirname(active.path || config.folder || "");
    const currentVaultFolder = () => toVaultRelative(currentActiveFolder());
    const currentVaultPath = () => active.path || config.folder || "";
    const parseRef = (ref?: unknown, fmt?: unknown): Date => parseReferenceDate(ref, fmt, now);
    const shiftDate = (fmt: unknown, offset: unknown = 0, reference?: unknown, referenceFormat?: unknown): string => {
        const base = parseRef(reference, referenceFormat);
        const dur = parseDuration(offset);
        const d = dur ? addDuration(base, dur) : new Date(base.getTime());
        return fmtDate(String(fmt || "YYYY-MM-DD"), d);
    };
    const callable = (fn: (...args: any[]) => string) => {
        const f: any = (...args: any[]) => fn(...args);
        f.toString = () => fn();
        f.valueOf = () => fn();
        f[Symbol.toPrimitive] = () => fn();
        return f;
    };
    let tp: any;
    const templateFile = async (ref: unknown): Promise<string> => {
        const targetPath = await resolveTemplateFileRef(ref, "tp.file.include");
        if (runCtx.includeDepth >= 10) throw new Error("Reached inclusion depth limit (max = 10)");
        let raw = "";
        try {
            raw = await readTextFile(targetPath);
        } catch (e) {
            throw new Error(`读取模板失败：${String(ref)}（${(e as Error)?.message || e}）`);
        }
        const nestedCtx: TemplateTpRunContext = {...runCtx, includeDepth: runCtx.includeDepth + 1};
        const nestedRendered = await renderTemplateString(raw, tp, nestedCtx);
        return nestedRendered.out;
    };
    const fileTitle = () => active.path ? basename(active.path).replace(/\.[^.]+$/, "") : activeTabTitle();
    const readTimes = () => {
        if (active.path) {
            const st = nativeStat(active.path);
            if (st) return st;
        }
        const t = Date.now();
        return {mtimeMs: t, ctimeMs: t, size: 0};
    };
    const findTFile = (filename: unknown) => {
        let raw = String(filename ?? "").trim();
        const wiki = /^\[\[([^\]|#]+)(?:[|#][^\]]*)?\]\]$/.exec(raw);
        if (wiki) raw = wiki[1].trim();
        raw = raw.replace(/^["']|["']$/g, "");
        if (!raw) return null;
        const candidates: string[] = [];
        const addCand = (p: string) => {
            if (!p) return;
            const norm = normalizePath(p);
            if (!candidates.includes(norm)) candidates.push(norm);
            if (!extname(norm)) {
                const withMd = `${norm}.md`;
                if (!candidates.includes(withMd)) candidates.push(withMd);
            }
        };
        if (raw.startsWith("/data/") || raw.startsWith("/")) addCand(raw);
        else {
            addCand(joinPath("/data", raw));
            const curFolder = currentActiveFolder();
            if (curFolder) addCand(joinPath(curFolder, raw));
            if (config.folder && config.folder !== curFolder) addCand(joinPath(config.folder, raw));
        }
        for (const cand of candidates) {
            if (pathExistsSync(cand)) return templateTFile(cand);
        }
        // 兼容 Obsidian 按文件名全库查找：只走一次有界目录扫描，按 basename 匹配
        try {
            const all: {path: string; name: string; size: number; updated: string}[] = [];
            // 同步环境无法 await walkFiles；直接用原生 fs 递归代价过高，改为常见目录候选
            for (const base of ["/data", currentActiveFolder(), config.folder]) {
                if (!base) continue;
                const direct = normalizePath(joinPath(base, raw));
                if (pathExistsSync(direct)) return templateTFile(direct);
                if (!extname(direct) && pathExistsSync(`${direct}.md`)) return templateTFile(`${direct}.md`);
            }
            void all;
        } catch { /* ignore */ }
        return null;
    };
    tp = {
        date: {
            now: (fmt?: unknown, offset?: unknown, reference?: unknown, referenceFormat?: unknown) =>
                shiftDate(fmt || "YYYY-MM-DD", offset, reference, referenceFormat),
            today: (fmt?: unknown, offset?: unknown, reference?: unknown, referenceFormat?: unknown) =>
                shiftDate(fmt || "YYYY-MM-DD", offset, reference, referenceFormat),
            tomorrow: (fmt?: unknown) => shiftDate(fmt || "YYYY-MM-DD", 1),
            yesterday: (fmt?: unknown) => shiftDate(fmt || "YYYY-MM-DD", -1),
            weekday: (fmt?: unknown, weekday?: unknown, reference?: unknown, referenceFormat?: unknown) => {
                const base = parseRef(reference, referenceFormat);
                let target: number;
                if (typeof weekday === "number") target = weekday;
                else if (typeof weekday === "string" && /^[+-]?\d+$/.test(weekday.trim())) target = Number(weekday);
                else if (typeof weekday === "string" && weekday.trim()) return shiftDate(fmt || "YYYY-MM-DD", weekday, reference, referenceFormat);
                else target = base.getDay();
                if (target < 0 || target > 6) return shiftDate(fmt || "YYYY-MM-DD", target, reference, referenceFormat);
                const diff = target - base.getDay();
                const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() + diff, base.getHours(), base.getMinutes(), base.getSeconds());
                return fmtDate(String(fmt || "YYYY-MM-DD"), d);
            },
        },
        file: {
            get title() { return callable(fileTitle); },
            folder: callable((absolute?: unknown) => {
                const folderNow = currentVaultFolder();
                if (absolute === true) return folderNow;
                return folderNow.split("/").filter(Boolean).pop() || "";
            }),
            path: callable((relative?: unknown) => {
                const currentPath = currentVaultPath();
                if (relative === true) return toVaultRelative(currentPath);
                const ws = getWorkspacePath();
                return currentPath && ws ? toSystemPath(currentPath, ws) : currentPath;
            }),
            get content() { return active.text || ""; },
            get tags() { return active.tags.slice(); },
            include: templateFile,
            frontmatter: active.frontmatter,
            creation_date: (fmt?: unknown) => fmtDate(String(fmt || "YYYY-MM-DD HH:mm"), new Date(readTimes().ctimeMs)),
            last_modified_date: (fmt?: unknown) => fmtDate(String(fmt || "YYYY-MM-DD HH:mm"), new Date(readTimes().mtimeMs)),
            cursor: (_order?: unknown) => CURSOR_MARKER,
            cursor_append: (content: unknown) => {
                if (content != null) runCtx.cursorAppends.push(String(content));
                return "";
            },
            create_new: async (template: unknown, filename: unknown, openNew = false, folder?: unknown): Promise<any> => {
                if (runCtx.createDepth >= 10) throw new Error("Reached create_new depth limit (max = 10)");
                let templatePath = "";
                let raw = "";
                if (template && typeof template === "object") {
                    templatePath = await resolveTemplateFileRef(template, "tp.file.create_new");
                    raw = await readTextFile(templatePath);
                } else {
                    const literal = String(template ?? "");
                    if (!literal.trim()) throw new Error("tp.file.create_new 需要模板或内容");
                    try {
                        const existing = await resolveTemplateFileRef(literal, "tp.file.create_new");
                        templatePath = existing;
                        raw = await readTextFile(existing);
                    } catch {
                        // 上游允许第二个形态：直接传入新文件内容字符串
                        raw = literal;
                    }
                }
                let folderPath = "";
                if (folder && typeof folder === "object") folderPath = String((folder as any).path || "");
                else if (folder != null && String(folder).trim()) folderPath = String(folder).trim();
                if (!folderPath) folderPath = "/data";
                else if (!folderPath.startsWith("/data/") && folderPath !== "/data") folderPath = joinPath("/data", folderPath.replace(/^\/+/, ""));
                folderPath = normalizePath(folderPath);
                let baseName = String(filename ?? "").trim().replace(/[\\/]+/g, "-") || "Untitled";
                baseName = baseName.replace(/\.md$/i, "");
                try { await mkdir(folderPath); } catch { /* 目录可能已存在 */ }
                let targetPath = joinPath(folderPath, `${baseName}.md`);
                let suffix = 1;
                while (await fileExists(targetPath)) {
                    targetPath = joinPath(folderPath, `${baseName} ${suffix++}.md`);
                }
                const newActive: ActiveTemplateFile = {path: targetPath, text: "", frontmatter: {}, tags: [], selection: ""};
                const nestedCtx: TemplateTpRunContext = {
                    ...runCtx,
                    activeFile: targetPath,
                    templatePath: templatePath || undefined,
                    runMode: TEMPLATE_RUN_MODES.CreateNewFromTemplate,
                    createDepth: runCtx.createDepth + 1,
                    includeDepth: 0,
                    cursorAppends: [],
                };
                const rendered = await expandTemplateCore(raw, runCtx.plugin, newActive, nestedCtx, true);
                const finalPath = newActive.path || targetPath;
                try { await mkdir(dirname(finalPath)); } catch { /* ignore */ }
                await writeFile(finalPath, rendered.split(CURSOR_MARKER).join(""));
                try { runCtx.plugin?.refreshFileTrees?.(); } catch { /* ignore */ }
                if (openNew) {
                    try { (runCtx.plugin?.openMarkdownTab || runCtx.plugin?.openMarkdown || runCtx.plugin?.openFile)?.(finalPath); } catch { /* ignore */ }
                }
                return templateTFile(finalPath);
            },
            rename: async (newTitle: unknown): Promise<string> => {
                const title = String(newTitle ?? "").trim();
                if (!title) throw new Error("tp.file.rename 需要新标题");
                if (/[\\/:]/.test(title)) throw new Error("File name cannot contain any of these characters: \\ / :");
                if (!active.path) return "";
                const ext = extname(active.path) || ".md";
                const newPath = joinPath(dirname(active.path), `${title}${ext}`);
                if (newPath === active.path) return "";
                try {
                    if (await fileExists(active.path)) await renameFile(active.path, newPath);
                } catch (e) {
                    throw new Error(`tp.file.rename 失败：${(e as Error)?.message || e}`);
                }
                active.path = newPath;
                try { runCtx.plugin?.refreshFileTrees?.(); } catch { /* ignore */ }
                return "";
            },
            move: async (newPathArg: unknown, fileToMove?: unknown): Promise<string> => {
                let sourcePath = active.path;
                if (fileToMove && typeof fileToMove === "object") sourcePath = String((fileToMove as any).path || sourcePath);
                else if (typeof fileToMove === "string" && fileToMove.trim()) sourcePath = resolveVaultFilePath(fileToMove, currentActiveFolder());
                if (!sourcePath) throw new Error("tp.file.move 没有目标文件");
                const ext = extname(sourcePath) || ".md";
                let raw = String(newPathArg ?? "").trim().replace(/\\/g, "/");
                if (!raw) throw new Error("tp.file.move 需要目标路径");
                let dest = raw.startsWith("/data/") || raw === "/data" ? normalizePath(raw) : normalizePath(joinPath("/data", raw.replace(/^\/+/, "")));
                if (!extname(dest)) dest += ext;
                try { await mkdir(dirname(dest)); } catch { /* ignore */ }
                try {
                    if (await fileExists(sourcePath)) await renameFile(sourcePath, dest);
                } catch (e) {
                    throw new Error(`tp.file.move 失败：${(e as Error)?.message || e}`);
                }
                if (sourcePath === active.path) active.path = dest;
                try { runCtx.plugin?.refreshFileTrees?.(); } catch { /* ignore */ }
                return "";
            },
            selection: (): string => {
                if (typeof active.selection === "string") return active.selection;
                try { return runCtx.plugin ? getVisibleMarkdownSelection(runCtx.plugin) : ""; } catch { return ""; }
            },
            exists: async (ref: unknown) => {
                const raw = ref && typeof ref === "object"
                    ? String((ref as any).path || "")
                    : String(ref ?? "").trim();
                if (!raw) return false;
                const folderNow = currentActiveFolder();
                const candidates = raw.startsWith("/") || raw.startsWith("/data/")
                    ? [normalizePath(raw)]
                    : [resolveVaultFilePath(raw, folderNow)];
                if (!raw.startsWith("/") && folderNow) candidates.push(normalizePath(joinPath(folderNow, raw)));
                for (const target of candidates) {
                    try {
                        if (await fileExists(target)) return true;
                    } catch { /* try next */ }
                }
                return false;
            },
            find_tfile: (filename: unknown) => findTFile(filename),
        },
        config: {
            template_file: runCtx.templatePath ? templateTFile(runCtx.templatePath) : undefined,
            target_file: templateTFile(active.path || ""),
            run_mode: runCtx.runMode,
            active_file: runCtx.activeFile
                ? templateTFile(runCtx.activeFile)
                : ((runCtx.runMode === TEMPLATE_RUN_MODES.AppendActiveFile || runCtx.runMode === TEMPLATE_RUN_MODES.OverwriteActiveFile) && active.path ? templateTFile(active.path) : undefined),
        },
        frontmatter: active.frontmatter,
        user: userScripts,
        web: {
            request: async (url: unknown, pathOrMethod?: unknown, body?: unknown, headers?: unknown): Promise<any> => {
                const method = String(pathOrMethod ?? "").toUpperCase();
                const httpMethods = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];
                const isMethodMode = pathOrMethod == null || (typeof pathOrMethod === "string" && httpMethods.includes(method));
                const ctrl = new AbortController();
                const timer = window.setTimeout(() => ctrl.abort(), 15000);
                try {
                    const init: RequestInit = {method: isMethodMode ? (method || "GET") : "GET", signal: ctrl.signal};
                    if (isMethodMode && headers && typeof headers === "object") init.headers = headers as Record<string, string>;
                    if (isMethodMode && body != null && init.method !== "GET" && init.method !== "HEAD") {
                        init.body = typeof body === "string" ? body : JSON.stringify(body);
                    }
                    const resp = await fetch(String(url || ""), init);
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const text = await resp.text();
                    if (!isMethodMode && typeof pathOrMethod === "string" && pathOrMethod.trim()) {
                        let json: any;
                        try { json = JSON.parse(text); } catch { return text; }
                        let cur: any = json;
                        for (const key of pathOrMethod.split(".")) {
                            if (cur != null && Object.prototype.hasOwnProperty.call(cur, key)) cur = cur[key];
                            else throw new Error(`Path ${pathOrMethod} not found in the JSON response`);
                        }
                        return cur;
                    }
                    return text;
                } finally {
                    window.clearTimeout(timer);
                }
            },
            daily_quote: async (language?: unknown): Promise<string> => {
                const databases: Record<string, string> = {
                    en: "https://raw.githubusercontent.com/Zachatoo/quotes-database/refs/heads/main/quotes.json",
                    es: "https://raw.githubusercontent.com/wulflo/frases-inventario/refs/heads/main/quotes.json",
                };
                const lang = String(language || "en").toLowerCase();
                const url = databases[lang] || databases.en;
                const ctrl = new AbortController();
                const timer = window.setTimeout(() => ctrl.abort(), 10000);
                try {
                    const resp = await fetch(url, {signal: ctrl.signal});
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const arr = await resp.json();
                    if (Array.isArray(arr) && arr.length) {
                        const q = arr[Math.floor(Math.random() * arr.length)];
                        return `> [!quote] ${q.quote ?? q.q ?? ""}\n> — ${q.author ?? q.a ?? "Unknown"}`;
                    }
                    throw new Error("返回格式异常");
                } catch {
                    return "Error generating daily quote";
                } finally {
                    window.clearTimeout(timer);
                }
            },
            random_picture: async (size = "1024x768", query?: unknown, includeSize = false): Promise<string> => {
                const dim = String(size || "1024x768").replace(/[^\dx]/gi, "") || "1024x768";
                const ctrl = new AbortController();
                const timer = window.setTimeout(() => ctrl.abort(), 10000);
                try {
                    const q = query ? `?q=${encodeURIComponent(String(query))}` : "";
                    const resp = await fetch(`https://templater-unsplash-2.fly.dev/${q}`, {signal: ctrl.signal});
                    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
                    const data: any = await resp.json();
                    let url = String(data?.full || "");
                    if (!url) throw new Error("返回格式异常");
                    if (size && !includeSize) {
                        if (dim.includes("x")) {
                            const [w, h] = dim.split("x");
                            url += `&w=${encodeURIComponent(w)}&h=${encodeURIComponent(h)}`;
                        } else {
                            url += `&w=${encodeURIComponent(dim)}`;
                        }
                    }
                    const credit = `photo by ${data?.photog || "Unknown"}(${data?.photogUrl || ""}) on Unsplash`;
                    return includeSize ? `![${credit}|${size}](${url})` : `![${credit}](${url})`;
                } catch {
                    return `![随机图片](https://picsum.photos/${dim}?random=${Date.now()})`;
                } finally {
                    window.clearTimeout(timer);
                }
            },
        },
        system: {
            prompt: (question: unknown, fallback?: unknown, throwOnCancel = false, multiLine = false, selectDefault = false) =>
                openTemplatePromptModal(String(question || "请输入"), fallback == null ? "" : String(fallback), !!throwOnCancel, !!multiLine, !!selectDefault),
            suggester: (textItems: unknown, items: unknown[], throwOnCancel?: boolean, placeholder?: string, limit?: number, defaultValue?: any) =>
                openSuggesterModal(textItems, items, !!throwOnCancel, String(placeholder || "请选择"), limit, defaultValue),
            multi_suggester: (textItems: unknown, items: unknown[], throwOnCancel?: boolean, title?: string, limit?: number, defaultValues?: unknown[]) =>
                openMultiSuggesterModal(textItems, items, !!throwOnCancel, String(title || "请选择"), limit, defaultValues),
            clipboard: async (): Promise<string | null> => {
                try { return await (navigator.clipboard?.readText?.() ?? null); } catch { return null; }
            },
        },
        hooks: {
            on_all_templates_executed: (callback: unknown) => {
                if (typeof callback === "function") runCtx.afterCallbacks.push(callback as () => any);
            },
        },
    };
    return tp;
}
function templateError(err: unknown): string {
    const message = err instanceof Error ? err.message : String(err);
    showMessage(`模板脚本错误：${message}`, 4000, "error");
    return `[模板脚本错误: ${message}]`;
}

// 注意：TS target=es6 会把 async 函数字面量降级成普通函数，必须用字符串取原生 AsyncFunction，
// 否则 <%* await ... %> 会报 "await is only valid in async functions"（AsyncFunction 在文件顶部定义）。
const CURSOR_MARKER = "\uE000SYFE_CURSOR\uE000";

interface TemplateToken {
    type: "text" | "stmt" | "expr";
    value: string;
}

/** Eta/Templater 风格模板切分：<%* 语句 %>、<% / <%= / <%- 表达式 %>、<%# 注释 %>、<%_ / _%> / -%> 空白控制。 */
function tokenizeTemplate(raw: string): TemplateToken[] {
    const out: TemplateToken[] = [];
    let last = 0;
    let trimNext: "" | "newline" | "all" = "";
    const tagRe = /<%([*_=#-]?)([\s\S]*?)([_-]?)%>/g;
    let m: RegExpExecArray | null;
    const pushText = (value: string) => {
        let text = value;
        if (trimNext === "all") text = text.replace(/^\s+/, "");
        else if (trimNext === "newline") text = text.replace(/^\r?\n/, "");
        trimNext = "";
        if (text) out.push({type: "text", value: text});
    };
    while ((m = tagRe.exec(raw))) {
        let text = raw.slice(last, m.index);
        const prefix = m[1] || "";
        const suffix = m[3] || "";
        const code = m[2] || "";
        if (prefix === "_") text = text.replace(/\s+$/, "");
        pushText(text);
        if (prefix !== "#") {
            const trimmed = code.trim();
            if (trimmed) {
                if (prefix === "*") out.push({type: "stmt", value: code});
                else out.push({type: "expr", value: trimmed});
            }
        }
        if (suffix === "_") trimNext = "all";
        else if (suffix === "-") trimNext = "newline";
        last = tagRe.lastIndex;
    }
    pushText(raw.slice(last));
    return out;
}

function compileTemplate(raw: string): string {
    const tokens = tokenizeTemplate(raw);
    let body = `let __tplOut = "";\nvar tR = "";\n`;
    tokens.forEach((tok, idx) => {
        if (tok.type === "text") {
            body += `__tplOut += ${JSON.stringify(tok.value)};\n`;
        } else if (tok.type === "stmt") {
            body += `${tok.value}\n__tplOut += tR; tR = "";\n`;
        } else {
            body += `{\nconst __tplVal${idx} = await (${tok.value});\n__tplOut += __tplVal${idx} == null ? "" : String(__tplVal${idx});\n}\n`;
        }
    });
    body += `return {out: __tplOut, getTail: () => tR};`;
    return body;
}

async function renderTemplateString(raw: string, tp: any, ctx: TemplateTpRunContext): Promise<{out: string; getTail: () => string}> {
    const body = compileTemplate(raw);
    const fn = new AsyncFunction("tp", body);
    const res = await fn(tp);
    return {
        out: res?.out == null ? "" : String(res.out),
        getTail: () => {
            try { return String(res?.getTail ? res.getTail() : ""); } catch { return ""; }
        },
    };
}

async function expandTemplateCore(
    raw: string,
    plugin: any,
    active: ActiveTemplateFile,
    ctx: TemplateTpRunContext,
    skipAfterHooks = false,
): Promise<string> {
    let text = raw;
    const title = active.path ? basename(active.path).replace(/\.[^.]+$/, "") : activeTabTitle();
    // Obsidian 核心模板变量
    text = text.replace(/\{\{\s*title\s*\}\}/gi, title);
    text = text.replace(/\{\{\s*date(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "YYYY-MM-DD")));
    text = text.replace(/\{\{\s*time(?::([^}]+))?\s*\}\}/gi, (_m, fmt) => fmtDate(String(fmt || "HH:mm")));
    const userScripts = await loadUserScripts();
    const tp = buildTp(active, userScripts, ctx);
    let output = "";
    let rendered: {out: string; getTail: () => string} | null = null;
    try {
        rendered = await renderTemplateString(text, tp, ctx);
        output = rendered.out;
    } catch (e) {
        output = templateError(e);
    }
    // 多个 tp.file.cursor() 只保留第一个光标位，其余标记移除
    let parts = output.split(CURSOR_MARKER);
    if (parts.length > 2) output = parts[0] + CURSOR_MARKER + parts.slice(1).join("");
    if (ctx.cursorAppends.length) {
        const appended = ctx.cursorAppends.join("");
        const marker = output.indexOf(CURSOR_MARKER);
        if (marker >= 0) output = output.slice(0, marker + CURSOR_MARKER.length) + appended + output.slice(marker + CURSOR_MARKER.length);
        else output += appended;
    }
    if (!skipAfterHooks && ctx.afterCallbacks.length) {
        const callbacks = ctx.afterCallbacks.splice(0);
        await new Promise(resolve => window.setTimeout(resolve, 1));
        for (const cb of callbacks) {
            try {
                await Promise.resolve(cb());
            } catch (e) {
                console.warn("[syfe-tpl] on_all_templates_executed 回调失败:", e);
            }
        }
        const tail = rendered?.getTail ? rendered.getTail() : "";
        if (tail) output += tail;
    }
    return output;
}

/** Templater 兼容：单作用域顺序编译 {{变量}}、<% ... %> / <%= ... %> 表达式、<%* ... %> JS 语句与模板 API。 */
async function expandTemplate(
    raw: string,
    plugin?: any,
    activeOverride?: ActiveTemplateFile,
    opts?: {templatePath?: string; runMode?: number; activeFile?: string; afterCallbacks?: Array<() => any>; skipAfterHooks?: boolean},
): Promise<string> {
    const active = activeOverride || getActiveTemplateFile(plugin);
    const ctx: TemplateTpRunContext = {
        plugin,
        activeFile: opts?.activeFile ?? active.path,
        templatePath: opts?.templatePath,
        runMode: opts?.runMode ?? TEMPLATE_RUN_MODES.AppendActiveFile,
        afterCallbacks: opts?.afterCallbacks || [],
        cursorAppends: [],
        createDepth: 0,
        includeDepth: 0,
    };
    return expandTemplateCore(raw, plugin, active, ctx, opts?.skipAfterHooks);
}

export async function openTemplatesDialog(plugin: Plugin): Promise<void> {
    let items: TemplateItem[] = [];
    let current: TemplateItem | null = null;
    const dialog = new Dialog({
        title: "模板（Templater）",
        content: `<div class="b3-dialog__content syfe-tpl">
            <div class="syfe-tpl__hint">模板是模板文件夹下的 Markdown 文件。支持 {{title}}、{{date}}、{{time}} 与 &lt;% tp.date.now("YYYY-MM-DD") %&gt;、tp.date.weekday、tp.file.title/folder/path/tags/include/frontmatter/exists、tp.frontmatter、tp.file.cursor()、tp.user.*（用户脚本）、tp.web.request/daily_quote/random_picture、tp.system.prompt/suggester/clipboard；支持 &lt;%* %&gt; JS 语句块（可 await、tR 累积输出）与 &lt;%= %&gt; 表达式输出。文件夹模板可按路径前缀在新建笔记时自动套用。</div>
            <div class="syfe-tpl__folder">
                <span>模板文件夹</span>
                <input class="b3-text-field fn__flex-1" id="syfe-tpl-folder" placeholder="选择一个存放 .md 模板的文件夹" />
                <button class="b3-button b3-button--outline" id="syfe-tpl-pick">选择…</button>
                <button class="b3-button b3-button--text" id="syfe-tpl-refresh">刷新</button>
            </div>
            <div class="syfe-tpl__folder">
                <span>用户脚本</span>
                <input class="b3-text-field fn__flex-1" id="syfe-tpl-scripts-folder" placeholder="存放 .js 脚本的文件夹，脚本导出函数到 tp.user.文件名" />
                <button class="b3-button b3-button--outline" id="syfe-tpl-scripts-pick">选择…</button>
                <button class="b3-button b3-button--text" id="syfe-tpl-scripts-new">新建脚本</button>
            </div>
            <div class="syfe-tpl__rules-wrap">
                <div class="syfe-tpl__rules-head">
                    <span>文件夹模板（新建到匹配路径前缀时套用）</span>
                    <button class="b3-button b3-button--text" id="syfe-tpl-rule-add">+ 规则</button>
                </div>
                <div class="syfe-tpl__rules" id="syfe-tpl-rules"></div>
                <div class="syfe-tpl__create">
                    <span>新建笔记</span>
                    <input class="b3-text-field fn__flex-1" id="syfe-tpl-create-path" placeholder="目标路径，如 /data/notes/新笔记.md" />
                    <button class="b3-button b3-button--outline" id="syfe-tpl-create-btn">按规则新建</button>
                </div>
                <datalist id="syfe-tpl-template-names"></datalist>
            </div>
            <div class="syfe-tpl__body">
                <div class="syfe-tpl__side">
                    <div class="syfe-tpl__side-actions">
                        <button class="b3-button b3-button--outline" id="syfe-tpl-new">新建模板</button>
                    </div>
                    <div class="syfe-tpl__list" id="syfe-tpl-list"></div>
                </div>
                <div class="syfe-tpl__edit">
                    <textarea class="b3-text-field fn__flex-1" id="syfe-tpl-code" spellcheck="false" placeholder="选择左侧模板后在这里编辑…"></textarea>
                </div>
            </div>
            <div class="syfe-tpl__actions">
                <button class="b3-button b3-button--text" id="syfe-tpl-insert">插入到当前笔记</button>
                <button class="b3-button b3-button--outline" id="syfe-tpl-save">保存模板</button>
                <button class="b3-button b3-button--outline" id="syfe-tpl-close">关闭</button>
                <span class="syfe-tpl__status" id="syfe-tpl-status"></span>
            </div>
        </div>`,
        width: "900px",
        height: "760px",
    });
    const folderEl = dialog.element.querySelector("#syfe-tpl-folder") as HTMLInputElement;
    const scriptsFolderEl = dialog.element.querySelector("#syfe-tpl-scripts-folder") as HTMLInputElement;
    const rulesEl = dialog.element.querySelector("#syfe-tpl-rules") as HTMLElement;
    const namesEl = dialog.element.querySelector("#syfe-tpl-template-names") as HTMLDataListElement;
    const createPathEl = dialog.element.querySelector("#syfe-tpl-create-path") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-tpl-list") as HTMLElement;
    const codeEl = dialog.element.querySelector("#syfe-tpl-code") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-tpl-status") as HTMLElement;
    folderEl.value = config.folder;
    scriptsFolderEl.value = config.scriptsFolder;

    const renderNames = () => {
        namesEl.innerHTML = items.map(it => `<option value="${it.name.replace(/"/g, "&quot;")}"></option>`).join("");
    };
    const renderRules = () => {
        rulesEl.innerHTML = "";
        if (!config.folderTemplates.length) {
            rulesEl.innerHTML = `<div class="syfe-tpl__empty">暂无规则，点「+ 规则」添加：目标路径位于左侧文件夹时使用右侧模板。</div>`;
            return;
        }
        config.folderTemplates.forEach((rule, idx) => {
            const row = document.createElement("div");
            row.className = "syfe-tpl__rule";
            const folderInput = document.createElement("input");
            folderInput.className = "b3-text-field fn__flex-1";
            folderInput.placeholder = "/data/notes（含子文件夹）";
            folderInput.value = rule.folder;
            const tplInput = document.createElement("input");
            tplInput.className = "b3-text-field fn__flex-1";
            tplInput.placeholder = "模板名（来自模板文件夹）";
            tplInput.setAttribute("list", "syfe-tpl-template-names");
            tplInput.value = rule.template;
            const del = document.createElement("button");
            del.className = "b3-button b3-button--text";
            del.textContent = "删除";
            const persist = async () => {
                rule.folder = folderInput.value.trim().replace(/[\\/]+$/, "");
                rule.template = tplInput.value.trim();
                await saveConfig(plugin as any);
            };
            folderInput.addEventListener("change", () => void persist());
            tplInput.addEventListener("change", () => void persist());
            del.addEventListener("click", async () => {
                config.folderTemplates.splice(idx, 1);
                await saveConfig(plugin as any);
                renderRules();
            });
            row.appendChild(folderInput);
            row.appendChild(tplInput);
            row.appendChild(del);
            rulesEl.appendChild(row);
        });
    };

    const renderList = () => {
        listEl.innerHTML = "";
        if (!items.length) {
            listEl.innerHTML = `<div class="syfe-tpl__empty">${config.folder ? "模板文件夹里没有 .md 文件" : "先选择模板文件夹"}</div>`;
            return;
        }
        for (const item of items) {
            const row = document.createElement("div");
            row.className = "syfe-tpl__item" + (current?.path === item.path ? " is-active" : "");
            row.textContent = item.name;
            row.title = item.path;
            row.addEventListener("click", () => void select(item));
            listEl.appendChild(row);
        }
    };
    const select = async (item: TemplateItem) => {
        current = item;
        renderList();
        try {
            codeEl.value = await readTextFile(item.path);
            statusEl.textContent = item.path;
        } catch (e) {
            codeEl.value = "";
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    };
    const refresh = async () => {
        statusEl.textContent = "扫描模板…";
        try {
            items = await listTemplates();
            if (current) current = items.find(i => i.path === current!.path) || null;
            if (!current && items.length) await select(items[0]);
            if (!items.length) {
                current = null;
                codeEl.value = "";
            }
            renderList();
            renderNames();
            statusEl.textContent = items.length ? `共 ${items.length} 个模板` : "没有模板";
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
        }
    };
    const persistFolder = async () => {
        config.folder = folderEl.value.trim().replace(/[\\/]+$/, "");
        await saveConfig(plugin as any);
        await refresh();
    };

    (dialog.element.querySelector("#syfe-tpl-pick") as HTMLButtonElement).addEventListener("click", async () => {
        const picked = await showOpenDialog({properties: ["openDirectory"]});
        if (!picked) return;
        folderEl.value = picked;
        await persistFolder();
    });
    (dialog.element.querySelector("#syfe-tpl-refresh") as HTMLButtonElement).addEventListener("click", () => void persistFolder());
    (dialog.element.querySelector("#syfe-tpl-new") as HTMLButtonElement).addEventListener("click", async () => {
        if (!config.folder) {
            showMessage("先选择模板文件夹", 3000, "error");
            return;
        }
        let name = "新模板";
        let path = joinPath(config.folder, `${name}.md`);
        let i = 2;
        while (items.some(it => it.path === path)) {
            name = `新模板 ${i++}`;
            path = joinPath(config.folder, `${name}.md`);
        }
        try {
            await writeFile(path, "# {{title}}\n\n创建于 {{date}} {{time}}\n\n");
            await refresh();
            const created = items.find(it => it.path === path);
            if (created) await select(created);
        } catch (e) {
            showMessage(`新建模板失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-save") as HTMLButtonElement).addEventListener("click", async () => {
        if (!current) {
            showMessage("先选择一个模板", 3000, "error");
            return;
        }
        try {
            await writeFile(current.path, codeEl.value);
            statusEl.textContent = `已保存：${basename(current.path)}`;
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-insert") as HTMLButtonElement).addEventListener("click", () => {
        if (!current) {
            showMessage("先选择一个模板", 3000, "error");
            return;
        }
        void (async () => {
            const text = await expandTemplate(codeEl.value, plugin, undefined, {
                templatePath: current.path,
                runMode: TEMPLATE_RUN_MODES.AppendActiveFile,
            });
            if (insertMarkdownIntoVisibleTab(plugin as any, text)) {
                statusEl.textContent = "已插入当前笔记";
                dialog.destroy();
                return;
            }
            const cleanText = text.split(CURSOR_MARKER).join("");
            void navigator.clipboard?.writeText(cleanText).then(
                () => {
                    statusEl.textContent = "当前没有可编辑的 Markdown 页签，已复制到剪贴板";
                    showMessage("当前没有可编辑的 Markdown 页签，模板已复制到剪贴板", 4000);
                },
                () => showMessage("当前没有可编辑的 Markdown 页签，且复制失败", 4000, "error"),
            );
        })();
    });
    (dialog.element.querySelector("#syfe-tpl-scripts-pick") as HTMLButtonElement).addEventListener("click", async () => {
        const picked = await showOpenDialog({properties: ["openDirectory"]});
        if (!picked) return;
        scriptsFolderEl.value = picked;
        config.scriptsFolder = picked.trim().replace(/[\\/]+$/, "");
        await saveConfig(plugin as any);
        const scripts = await loadUserScripts();
        const count = Object.keys(scripts).length;
        statusEl.textContent = count ? `用户脚本文件夹已保存，已加载 ${count} 个脚本` : "用户脚本文件夹已保存（没有找到可加载的 .js 脚本）";
    });
    scriptsFolderEl.addEventListener("change", async () => {
        config.scriptsFolder = scriptsFolderEl.value.trim().replace(/[\\/]+$/, "");
        await saveConfig(plugin as any);
    });
    (dialog.element.querySelector("#syfe-tpl-scripts-new") as HTMLButtonElement).addEventListener("click", async () => {
        if (!config.scriptsFolder) {
            showMessage("先选择用户脚本文件夹", 3000, "error");
            return;
        }
        let path = joinPath(config.scriptsFolder, "user-script.js");
        let i = 2;
        while (await fileExists(path)) {
            path = joinPath(config.scriptsFolder, `user-script-${i++}.js`);
        }
        try {
            await writeFile(path, "// 在模板中通过 tp.user.<文件名>.<函数名>(...) 调用\nmodule.exports = {\n    hello: (name) => `你好，${name || \"世界\"}！`,\n};\n");
            statusEl.textContent = `已新建用户脚本：${basename(path)}`;
        } catch (e) {
            showMessage(`新建用户脚本失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-rule-add") as HTMLButtonElement).addEventListener("click", async () => {
        config.folderTemplates.push({folder: "", template: ""});
        renderRules();
        const inputs = rulesEl.querySelectorAll<HTMLInputElement>(".syfe-tpl__rule input");
        inputs[inputs.length - 2]?.focus();
    });
    (dialog.element.querySelector("#syfe-tpl-create-btn") as HTMLButtonElement).addEventListener("click", async () => {
        let path = createPathEl.value.trim().replace(/\\/g, "/");
        if (!path) {
            showMessage("请输入目标笔记路径", 3000, "error");
            return;
        }
        if (!path.startsWith("/")) path = "/" + path;
        if (!/\.md$/i.test(path)) path += ".md";
        const tpl = await resolveFolderTemplate(path);
        if (!tpl) {
            showMessage("没有匹配的文件夹模板规则（请先添加规则并填写模板名）", 4000, "error");
            return;
        }
        try {
            if (await fileExists(path)) {
                showMessage(`文件已存在：${path}`, 3000, "error");
                return;
            }
            const raw = await readTextFile(tpl.path);
            const targetActive: ActiveTemplateFile = {path, text: "", frontmatter: {}, tags: []};
            const text = (await expandTemplate(raw, plugin, targetActive, {
                templatePath: tpl.path,
                runMode: TEMPLATE_RUN_MODES.CreateNewFromTemplate,
            })).split(CURSOR_MARKER).join("");
            const finalPath = targetActive.path || path;
            await writeFile(finalPath, text);
            statusEl.textContent = `已按模板「${tpl.name}」新建：${finalPath}`;
            showMessage(`已新建：${finalPath}`, 3000);
            createPathEl.value = "";
            try {
                (plugin as any).openFile?.(finalPath);
            } catch {
                // 打开失败不影响已创建文件
            }
        } catch (e) {
            showMessage(`按规则新建失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-tpl-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    renderList();
    renderRules();
    if (config.folder) void refresh();
}

export interface QuickAddTemplateItem {
    path: string;
    name: string;
}

/** QuickAdd 模板模式：列出模板文件夹下的 Markdown 模板。 */
export async function listTemplatesForQuickAdd(): Promise<QuickAddTemplateItem[]> {
    return listTemplates();
}

/** QuickAdd 模板模式：按目标路径渲染模板（支持 Templater 语法与 tp.file.title）。 */
export async function renderTemplateForQuickAdd(templatePath: string, plugin: any, targetPath: string): Promise<string> {
    const raw = await readTextFile(templatePath);
    const active: ActiveTemplateFile = {path: targetPath, text: "", frontmatter: {}, tags: []};
    const out = await expandTemplate(raw, plugin, active, {
        templatePath,
        runMode: TEMPLATE_RUN_MODES.CreateNewFromTemplate,
    });
    return out.split(CURSOR_MARKER).join("");
}
