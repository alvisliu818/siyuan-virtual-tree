// Logseq Journals（日志流）核心：
// 用**思源原生文档**作为每日日志载体，不做 Markdown 文件镜像。
//
// 约定：
//   - 日志文档集中在「笔记本 / journalSubPath（默认 journals）」下；
//   - 文档名按日期生成（默认 2026-12-09），文档本身仍是普通思源文档，
//     可以正常双链、引用、块属性、搜索、同步；
//   - 日期解析不依赖文档创建时间，按文件名识别，方便补写/迁移历史日志。
//
// 这里只有查询/创建，不写回正文。写日志仍然在思源原生编辑器里完成。
import {createDocWithMd, flushTransaction, lsNotebooks, querySQL} from "../api/file";

export const JOURNAL_DATE_FORMATS = ["yyyy-MM-dd", "yyyy_MM_dd", "yyyyMMdd", "yyyy年MM月dd日"] as const;
export type JournalDateFormat = typeof JOURNAL_DATE_FORMATS[number];
export const DEFAULT_JOURNAL_SUB_PATH = "journals";
export const DEFAULT_JOURNAL_DATE_FORMAT: JournalDateFormat = "yyyy-MM-dd";

export interface JournalTarget {
    notebook: string;
    notebookName: string;
    /** 日志存放路径模板，支持 {{now | date "2006/01"}} 形式的日期变量 */
    subPath: string;
    /** 今天日志所在目录；设置页/空态展示用，实际每天的目录由模板决定 */
    folderHPath: string;
    dateFormat: JournalDateFormat;
}

export interface JournalDoc {
    id: string;
    hpath: string;
    name: string;
    date: string;       // YYYY-MM-DD（按路径/文件名解析；解析失败不会进入列表）
    updated: string;
}

export function pad2(n: number): string {
    return n < 10 ? "0" + n : String(n);
}

/** 本地日期键（不要用 toISOString：东八区凌晨会跑到前一天） */
export function localDateKey(d = new Date()): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 把 YYYY-MM-DD 转成合法本地 Date；非法返回 null */
export function dateFromKey(key: string): Date | null {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || "").trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    const dt = new Date(y, mo - 1, d);
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return null;
    return dt;
}

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

export function journalDateLabel(key: string): string {
    const d = dateFromKey(key);
    if (!d) return key;
    return `${d.getFullYear()}年${d.getMonth() + 1}月${d.getDate()}日`;
}

export function journalWeekday(key: string): string {
    const d = dateFromKey(key);
    return d ? WEEKDAYS[d.getDay()] : "";
}

export function journalMonthLabel(key: string): string {
    const d = dateFromKey(key);
    if (!d) return key.slice(0, 7);
    return `${d.getFullYear()}年${d.getMonth() + 1}月`;
}

export function journalDocName(dateKey: string, format: JournalDateFormat): string {
    const d = dateFromKey(dateKey);
    if (!d) return dateKey;
    const y = String(d.getFullYear());
    const mo = pad2(d.getMonth() + 1);
    const day = pad2(d.getDate());
    switch (format) {
        case "yyyy_MM_dd":
            return `${y}_${mo}_${day}`;
        case "yyyyMMdd":
            return `${y}${mo}${day}`;
        case "yyyy年MM月dd日":
            return `${y}年${mo}月${day}日`;
        case "yyyy-MM-dd":
        default:
            return `${y}-${mo}-${day}`;
    }
}

/**
 * 从文档名识别日期。
 * 不严格限制当前配置的分隔符：历史日志可能从 Logseq/Obsidian 迁移过来，
 * 2026-12-09 / 2026_12_09 / 2026.12.09 / 20261209 / 2026年12月09日 都认。
 */
export function parseJournalDate(name: string, _format?: JournalDateFormat): string | null {
    const raw = String(name || "").trim().replace(/\.sy$/i, "");
    let m = /^(\d{4})[-_.年](\d{1,2})[-_.月](\d{1,2})日?$/.exec(raw);
    if (!m && /^\d{8}$/.test(raw)) {
        m = [raw, raw.slice(0, 4), raw.slice(4, 6), raw.slice(6, 8)] as any;
    }
    if (!m) return null;
    const key = `${m[1]}-${pad2(Number(m[2]))}-${pad2(Number(m[3]))}`;
    return dateFromKey(key) ? key : null;
}

function normalizeSubPath(v: any): string {
    const s = String(v ?? "").trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+$/, "");
    return s || DEFAULT_JOURNAL_SUB_PATH;
}

function normalizeDateFormat(v: any): JournalDateFormat {
    return (JOURNAL_DATE_FORMATS as readonly string[]).includes(String(v))
        ? String(v) as JournalDateFormat
        : DEFAULT_JOURNAL_DATE_FORMAT;
}

function sqlQuote(s: string): string {
    return String(s).replace(/'/g, "''");
}

// ---- 日志路径模板：{{now | date "2006/01"}} ----
const DATE_TEMPLATE_RE = /\{\{\s*(?:now\s*\|\s*)?date\s*["']([^"']+)["']\s*\}\}/g;

interface TemplateToken { text?: string; layout?: string; }

function parsePathTemplate(template: string): TemplateToken[] {
    const out: TemplateToken[] = [];
    let last = 0;
    for (const m of template.matchAll(DATE_TEMPLATE_RE)) {
        const idx = m.index ?? 0;
        if (idx > last) out.push({text: template.slice(last, idx)});
        out.push({layout: m[1]});
        last = idx + m[0].length;
    }
    if (last < template.length) out.push({text: template.slice(last)});
    return out;
}

/** 按 Go time layout 格式化日期；只依赖日期，不依赖当前时钟。 */
function formatDateWithLayout(dateKey: string, layout: string): string {
    const d = dateFromKey(dateKey);
    if (!d) return dateKey;
    const y = d.getFullYear();
    const mo = d.getMonth() + 1;
    const day = d.getDate();
    let out = "";
    for (let i = 0; i < layout.length;) {
        const rest = layout.slice(i);
        if (rest.startsWith("2006")) { out += String(y); i += 4; }
        else if (rest.startsWith("06")) { out += pad2(y % 100); i += 2; }
        else if (rest.startsWith("January")) { out += MONTH_NAMES[mo - 1]; i += 7; }
        else if (rest.startsWith("Jan")) { out += MONTH_SHORT[mo - 1]; i += 3; }
        else if (rest.startsWith("01")) { out += pad2(mo); i += 2; }
        else if (rest.startsWith("1")) { out += String(mo); i += 1; }
        else if (rest.startsWith("02")) { out += pad2(day); i += 2; }
        else if (rest.startsWith("2")) { out += String(day); i += 1; }
        else { out += layout[i]; i += 1; }
    }
    return out;
}

function hasDateTemplate(subPath: string): boolean {
    return subPath.includes("{{");
}

function renderPathTemplate(target: JournalTarget, dateKey: string): string {
    let out = "";
    for (const token of parsePathTemplate(normalizeSubPath(target.subPath))) {
        out += token.layout !== undefined ? formatDateWithLayout(dateKey, token.layout) : (token.text || "");
    }
    return "/" + out.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * 生成某天的日志文档 hpath。
 * - 模板里末段已经包含完整日期时，直接把这个路径当作文档路径；
 * - 末段不是日期（例如只到月份/年份）时，按「日期格式」补一个日期文档名。
 * 这样 /日记/{{now | date "2006/01"}} 会自动变成
 * /日记/2026/12/2026-12-09，而不会把整个月目录当成一天。
 */
export function journalDocHPath(target: JournalTarget, dateKey: string): string {
    const rendered = renderPathTemplate(target, dateKey);
    const last = rendered.slice(rendered.lastIndexOf("/") + 1);
    const lastDate = parseJournalDate(last, target.dateFormat);
    const templateDate = deriveDateFromPath(target, rendered);
    if (lastDate === dateKey || templateDate === dateKey) return rendered;
    return rendered + "/" + journalDocName(dateKey, target.dateFormat);
}

export function journalFolderHPath(target: JournalTarget, dateKey: string): string {
    const hpath = journalDocHPath(target, dateKey);
    const idx = hpath.lastIndexOf("/");
    return idx <= 0 ? "/" : hpath.slice(0, idx);
}

function escapeRegExp(s: string): string {
    return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * 把路径模板编译成正则，提取年/月/日。
 * 支持 2006、01、02、1、2 等 Go layout 日期 token；同一个模板里出现多次日期时，
 * 每个位置都会捕获，最后校验年月日一致。
 */
function buildPathDateMatcher(target: JournalTarget): { regex: RegExp; parts: Array<"y" | "m" | "d"> } | null {
    const template = normalizeSubPath(target.subPath);
    if (!hasDateTemplate(template)) return null;
    let src = "^/";
    const parts: Array<"y" | "m" | "d"> = [];
    for (const token of parsePathTemplate(template)) {
        if (token.layout === undefined) {
            src += escapeRegExp(token.text || "");
            continue;
        }
        const layout = token.layout;
        for (let i = 0; i < layout.length;) {
            const rest = layout.slice(i);
            if (rest.startsWith("2006")) { src += "(\\d{4})"; parts.push("y"); i += 4; }
            else if (rest.startsWith("06")) { src += "(\\d{2})"; parts.push("y"); i += 2; }
            else if (rest.startsWith("01")) { src += "(\\d{2})"; parts.push("m"); i += 2; }
            else if (rest.startsWith("1")) { src += "(\\d{1,2})"; parts.push("m"); i += 1; }
            else if (rest.startsWith("02")) { src += "(\\d{2})"; parts.push("d"); i += 2; }
            else if (rest.startsWith("2")) { src += "(\\d{1,2})"; parts.push("d"); i += 1; }
            else { src += escapeRegExp(layout[i]); i += 1; }
        }
    }
    src += "$";
    return {regex: new RegExp(src), parts};
}

/** 从完整 hpath 反推日期；模板中缺日/月或路径不符合模板时返回 null。 */
function deriveDateFromPath(target: JournalTarget, hpath: string): string | null {
    const matcher = buildPathDateMatcher(target);
    if (!matcher) return null;
    const m = matcher.regex.exec(hpath);
    if (!m) return null;
    let y = 0;
    let mo = 0;
    let day = 0;
    let conflict = false;
    matcher.parts.forEach((part, i) => {
        const n = Number(m[i + 1]);
        if (!n) return;
        if (part === "y") {
            const val = n < 100 ? 2000 + n : n;
            if (y && y !== val) { conflict = true; return; }
            y = val;
        } else if (part === "m") {
            if (mo && mo !== n) { conflict = true; return; }
            mo = n;
        } else {
            if (day && day !== n) { conflict = true; return; }
            day = n;
        }
    });
    if (conflict || !y || !mo || !day) return null;
    const key = `${y}-${pad2(mo)}-${pad2(day)}`;
    return dateFromKey(key) ? key : null;
}

/**
 * 解析日志目标位置。优先级：
 *   journalNotebook → newDocNotebook（沿用「新建思源文档」的选择）→ 第一个未关闭笔记本。
 * 这样用户只配置过「新建思源文档」时，日志也能开箱即用，不会落到空。
 */
export async function resolveJournalTarget(config: any): Promise<JournalTarget | null> {
    let list: any[] = [];
    try {
        list = (await lsNotebooks()) || [];
    } catch {
        list = [];
    }
    const open = list.filter((n: any) => n && n.id && !n.closed);
    if (!open.length) return null;

    const conf = config || {};
    const preferred = String(conf.journalNotebook || "");
    // 显式目标被关闭/删除时，先退回「新建思源文档」的笔记本，再退到第一本；
    // 不能直接跳到第一本，否则用户已经选过的 newDocNotebook 会被绕过。
    const picked = open.find((n: any) => n.id === preferred)
        || open.find((n: any) => n.id === String(conf.newDocNotebook || ""))
        || open[0];
    const target: JournalTarget = {
        notebook: String(picked.id),
        notebookName: String(picked.name || picked.id),
        subPath: normalizeSubPath(conf.journalSubPath),
        folderHPath: "/",
        dateFormat: normalizeDateFormat(conf.journalDateFormat),
    };
    target.folderHPath = journalFolderHPath(target, localDateKey());
    return target;
}

// 创建指定 hpath 的文档。3.8.x 内核在父级尚未进入索引时会返回
// "document metadata is not ready"，父级刚建完立刻建子级容易命中，所以失败后
// flush 一次索引并短暂等待再重试。仍失败则抛给上层提示。
async function createDocAt(notebook: string, hpath: string, markdown = ""): Promise<string> {
    let lastErr: any = null;
    for (let attempt = 0; attempt < 3; attempt++) {
        try {
            const id = await createDocWithMd(notebook, hpath, markdown);
            if (id) return String(id);
            lastErr = new Error("内核未返回文档 id");
        } catch (e) {
            lastErr = e;
            const msg = String((e as any)?.message || e);
            if (!/metadata is not ready|indexUnavailable/i.test(msg)) throw e;
        }
        try {
            await flushTransaction();
        } catch {}
        await new Promise(r => setTimeout(r, 500 + attempt * 400));
    }
    throw lastErr || new Error(`创建文档失败：${hpath}`);
}

// 逐级确保子路径的父级文档存在。
// 不能依赖 createDocWithMd 的 parentID（官方 3.8 API 只接受 notebook/path/markdown，
// parentID 会被忽略）；也不能直接把不存在的嵌套 hpath 一次建出来（会触发 metadata
// not ready）。因此逐段 createDocWithMd("/a") → "/a/b"，父级进入索引后再建子级。
async function ensureParentChain(notebook: string, subPath: string): Promise<void> {
    let hpath = "";
    for (const seg of subPath.split("/").map(s => s.trim()).filter(Boolean)) {
        hpath += "/" + seg;
        const rows = (await querySQL(
            `SELECT id FROM blocks WHERE type='d' AND box='${sqlQuote(notebook)}' AND hpath='${sqlQuote(hpath)}' LIMIT 1`,
        )) || [];
        const hit = Array.isArray(rows) ? rows.find((r: any) => r && r.id) : null;
        if (hit) continue;
        await createDocAt(notebook, hpath);
        try {
            await flushTransaction();
        } catch {}
        await new Promise(r => setTimeout(r, 350));
    }
}

/** 列出日志目录下全部日志文档，按日期倒序。 */
export async function listJournalDocs(target: JournalTarget, limit = 2000): Promise<JournalDoc[]> {
    // 模板路径的第一个日期变量之前是稳定的目录前缀；没有稳定前缀时只能扫整本笔记本。
    const template = normalizeSubPath(target.subPath);
    const firstTemplate = template.indexOf("{{");
    const stable = firstTemplate >= 0 ? template.slice(0, firstTemplate) : template;
    const prefix = stable ? "/" + stable.replace(/^\/+/, "").replace(/\/+$/, "") + "/" : "/";
    const templated = hasDateTemplate(template);
    const rows = (await querySQL(
        `SELECT id,hpath,updated FROM blocks WHERE type='d' AND box='${sqlQuote(target.notebook)}' ` +
        `AND hpath LIKE '${sqlQuote(prefix)}%' ORDER BY hpath DESC LIMIT ${Math.max(1, Number(limit) || 2000)}`,
    )) || [];
    const out: JournalDoc[] = [];
    for (const row of rows as any[]) {
        if (!row || !row.id || !row.hpath) continue;
        const hpath = String(row.hpath);
        const last = hpath.slice(hpath.lastIndexOf("/") + 1);
        let date: string | null = null;
        if (!templated) {
            // 静态目录仍只认直属文档；同时兼容 2026_12_09 等历史文件名
            const rel = hpath.startsWith(prefix) ? hpath.slice(prefix.length) : "";
            if (!rel || rel.includes("/")) continue;
            date = parseJournalDate(rel, target.dateFormat);
        } else {
            // 模板路径：先按日期文件名识别，再从完整路径反推（支持 /2026/12/09 这种跨段日期）
            date = parseJournalDate(last, target.dateFormat) || deriveDateFromPath(target, hpath);
            if (date && hpath !== journalDocHPath(target, date)) continue;
        }
        if (!date) continue;
        out.push({
            id: String(row.id),
            hpath,
            name: last,
            date,
            updated: String(row.updated || ""),
        });
    }
    out.sort((a, b) => b.date.localeCompare(a.date));
    return out;
}

export async function findJournalDoc(target: JournalTarget, dateKey: string): Promise<JournalDoc | null> {
    const hpath = journalDocHPath(target, dateKey);
    const exact = (await querySQL(
        `SELECT id,hpath,updated FROM blocks WHERE type='d' AND box='${sqlQuote(target.notebook)}' ` +
        `AND hpath='${sqlQuote(hpath)}' LIMIT 1`,
    )) || [];
    const hit = Array.isArray(exact) ? exact.find((r: any) => r && r.id) : null;
    if (hit) {
        return {
            id: String(hit.id),
            hpath: String(hit.hpath || hpath),
            name: hpath.slice(hpath.lastIndexOf("/") + 1),
            date: dateKey,
            updated: String(hit.updated || ""),
        };
    }
    // 静态目录允许复用同一天的历史文件名（2026_12_09 / 20261209 等）；
    // 模板目录每天的路径是确定的，不做模糊匹配，避免改变模板后误认旧结构。
    if (hasDateTemplate(target.subPath)) return null;
    const prefix = journalFolderHPath(target, dateKey) + "/";
    const rows = (await querySQL(
        `SELECT id,hpath,updated FROM blocks WHERE type='d' AND box='${sqlQuote(target.notebook)}' ` +
        `AND hpath LIKE '${sqlQuote(prefix)}%' ORDER BY updated DESC LIMIT 2000`,
    )) || [];
    for (const row of rows as any[]) {
        if (!row || !row.id || !row.hpath) continue;
        const rowPath = String(row.hpath);
        if (!rowPath.startsWith(prefix)) continue;
        const rel = rowPath.slice(prefix.length);
        if (!rel || rel.includes("/")) continue;
        if (parseJournalDate(rel, target.dateFormat) !== dateKey) continue;
        return {
            id: String(row.id),
            hpath: rowPath,
            name: rel,
            date: dateKey,
            updated: String(row.updated || ""),
        };
    }
    return null;
}

/**
 * 确保某天的日志文档存在，返回文档信息（不存在则创建，已存在则直接返回）。
 * 不写任何正文；创建的是普通思源文档。
 */
export async function ensureJournalDoc(target: JournalTarget, dateKey: string): Promise<JournalDoc> {
    const existing = await findJournalDoc(target, dateKey);
    if (existing) return existing;

    const hpath = journalDocHPath(target, dateKey);
    const folder = journalFolderHPath(target, dateKey);
    await ensureParentChain(target.notebook, folder.replace(/^\/+/, ""));
    const id = await createDocAt(target.notebook, hpath);
    try {
        await flushTransaction();
    } catch {}
    await new Promise(r => setTimeout(r, 250));

    const created = await findJournalDoc(target, dateKey);
    return created || {
        id: String(id),
        hpath,
        name: hpath.slice(hpath.lastIndexOf("/") + 1),
        date: dateKey,
        updated: "",
    };
}

