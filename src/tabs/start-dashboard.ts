// 新标签页「今日概览」分区（Obsidian Hearth 仪表盘卡片的核心子集）。
//
// Hearth 的本体是 40+ 种自由拖拽卡片；这里只搬它最常用的两张：
//   1. 统计卡：文档总数 / 今日新建 / 今日更新
//   2. 最近修改：按 updated 倒序的 6 篇文档，点一行直接打开
// 数据来自内核 SQL（blocks 表），不读文件、不建索引；Hearth 的布局编辑器、
// 40 张卡与 26 个集成不迁（依赖 Obsidian 的 Dataview/Git/Jira 数据源）。
import {querySQL, readTextFile, writeFile} from "../api/file";
import {confirm, Dialog, showMessage} from "siyuan";
import {openSiyuanDoc, openEntry} from "../components/entry-menu";
import {openDailyLogDialog} from "../components/daily-log-dialog";
import {getFavorites} from "../start-page";
import {dailyLogStreak, listDailyLogs, summarizeLogs, todayKeyOf, checkinOption, type DailyLogEntry, type DailyLogSummary} from "../utils/daily-log";
import {listNativeTagStats, type NativeTagStat} from "../utils/siyuan-tags";
import {getCountdowns, getHabits, openTasks, toggleCheckin} from "../planner/store";
import {countdownInfo, habitDay, habitStreak, isHabitScheduled, todaySummary} from "../planner/stats";
import {addDays, todayKey} from "../planner/dates";
import {calcDecimalSeparator, evaluateExpression, formatCalcValue} from "../utils/calc-expr";
import {isCurrencyQuery, resolveCurrencyConversion, tryConvertSync} from "../utils/calc-convert";
import {ensureSiyuanLute} from "../utils/lute-guard";
import {
    extraCardHTML,
    fillSearchQueryVariables,
    handleHearthExtraClick,
    handleHearthExtraContextMenu,
    handleHearthExtraInput,
    handleHearthExtraKeydown,
    refreshHearthExtraCards,
} from "../utils/hearth-extra-cards";
import {cachedIcsEvents, handleHearthRssContextMenu} from "../utils/hearth-extra-feeds";
import {isMobileFrontend} from "../utils/platform";
import {isExternalCallsDisabled, isRemoteHttpUrl, loadPrivacySettings, savePrivacySettings} from "../utils/privacy-settings";
import {loadStartSearchEngine, saveStartSearchEngine, type StartSearchEngine} from "../utils/start-search-mode";
import {cachedNoteIcon, iconFromIAL, noteIconHTML, readFileFrontmatterIcon, readFileFrontmatterTitle, rememberNoteIcon} from "../utils/note-icons";
import {runDataviewJs} from "../utils/dataview-js";
import {scanPropertyNotesCached} from "../utils/property-browser";

interface DashTaskRow {
    text: string;
    due: string;
    completed: string;
    path: string;
    line: number;
    fields?: Record<string, string>;
}

interface DashTaskFieldCfg {
    key: string;
    label: string;
    style: "chip" | "dot" | "text" | "tint" | "glow";
    map: string;
}

const TASK_FIELDS_LS = "syfe-dash-task-fields-v1";
const TASK_FIELD_STYLES: Array<{id: DashTaskFieldCfg["style"]; label: string}> = [
    {id: "chip", label: "彩色标签 chip"},
    {id: "dot", label: "彩色圆点 dot"},
    {id: "text", label: "纯文本 text"},
    {id: "tint", label: "整行底色 tint"},
    {id: "glow", label: "整行发光 glow"},
];

function loadTaskFieldCfg(): DashTaskFieldCfg[] {
    try {
        const raw = JSON.parse(localStorage.getItem(TASK_FIELDS_LS) || "[]");
        if (!Array.isArray(raw)) return [];
        const out: DashTaskFieldCfg[] = [];
        for (const item of raw) {
            const key = String(item?.key || "").trim();
            if (!key || !/^[\w\u4e00-\u9fa5.\-]+$/.test(key)) continue;
            const style = TASK_FIELD_STYLES.some(s => s.id === item?.style) ? item.style as DashTaskFieldCfg["style"] : "chip";
            out.push({key, label: String(item?.label || "").trim() || key, style, map: String(item?.map || "")});
            if (out.length >= 4) break;
        }
        return out;
    } catch {
        return [];
    }
}

function saveTaskFieldCfg(cfg: DashTaskFieldCfg[]): void {
    try {
        localStorage.setItem(TASK_FIELDS_LS, JSON.stringify(cfg));
    } catch { /* ignore quota */ }
}

function parseTaskFieldMap(map: string): Array<{value: string; label: string; color: string}> {
    const out: Array<{value: string; label: string; color: string}> = [];
    for (const line of String(map || "").split(/[\n;；]+/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        const eq = trimmed.indexOf("=");
        const value = (eq >= 0 ? trimmed.slice(0, eq) : trimmed).trim();
        let right = (eq >= 0 ? trimmed.slice(eq + 1) : trimmed).trim();
        if (!value) continue;
        let color = "";
        const cm = /[:：]\s*(#[0-9a-fA-F]{3,8})\s*$/.exec(right);
        if (cm) {
            color = cm[1];
            right = right.slice(0, cm.index).trim();
        }
        out.push({value, label: right || value, color});
    }
    return out;
}

function taskFieldColorFor(cfg: DashTaskFieldCfg, value: string): {label: string; color: string} {
    const vs = String(value || "").trim();
    const found = parseTaskFieldMap(cfg.map).find(m => m.value.toLowerCase() === vs.toLowerCase());
    return {label: found?.label || vs, color: found?.color || "#6b8afd"};
}

const BUILTIN_TASK_FIELDS = new Set(["text", "task", "completed", "done", "due", "scheduled", "start", "priority", "line", "__line"]);

function frontmatterSetField(content: string, key: string, value: string): string {
    const nl = content.includes("\r\n") ? "\r\n" : "\n";
    const safeVal = /[:#\[\]{},&*!|>'"%@`\n\r]/.test(value) || /^\s|\s$/.test(value) ? JSON.stringify(value) : value;
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(content);
    if (!fmMatch) {
        return `---${nl}${key}: ${safeVal}${nl}---${nl}${content}`;
    }
    const body = fmMatch[1];
    const rest = content.slice(fmMatch[0].length);
    const lines = body.split(/\r?\n/);
    let found = false;
    const next: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const km = /^([^\s:#][^:]*):(.*)$/.exec(line);
        if (km && km[1].trim() === key) {
            found = true;
            if (!value.trim()) {
                // 清空值：跳过该行及其块内容
                while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) i++;
                continue;
            }
            next.push(`${key}: ${safeVal}`);
            // 跳过旧的块内容
            while (i + 1 < lines.length && /^\s+/.test(lines[i + 1])) i++;
            continue;
        }
        next.push(line);
    }
    if (!found && value.trim()) next.push(`${key}: ${safeVal}`);
    return `---${nl}${next.join(nl)}${nl}---${nl}${rest}`;
}

interface DashStats {
    total: number;
    todayNew: number;
    todayUpdated: number;
    recent: Array<{id: string; title: string; hpath: string; updated: string}>;
    /** 近一年每日新建文档数，用于活动热力图 */
    activity: Array<{day: string; count: number}>;
    /** 全库内容块按类型统计（p 段落 / h 标题 / i 列表项 / c 代码块 / t 表格等） */
    blocksByType: Record<string, number>;
    /** 本月新建文档数 */
    monthNew: number;
    /** 本周新建 / 更新文档数（按周一起算） */
    weekNew: number;
    weekUpdated: number;
    /** 本月有更新的天数（按文档 updated 去重） */
    monthActiveDays: number;
    /** 全库内容块字符总数（近似字数） */
    totalChars: number;
    /** 原生标签 TOP（按出现次数） */
    topTags: NativeTagStat[];
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// updated/created 是思源内核的时间戳字符串 YYYYMMDDHHmmss
function todayStamp(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function shortTime(stamp: string): string {
    const s = String(stamp || "");
    if (s.length < 12) return s;
    return `${s.slice(4, 6)}-${s.slice(6, 8)} ${s.slice(8, 10)}:${s.slice(10, 12)}`;
}

let cached: DashStats | null = null;
let loading = false;
const TASK_TTL = 5 * 60 * 1000;
let taskRows: DashTaskRow[] | null = null;
let taskLoadedAt = 0;
let taskLoading = false;
let taskError = "";
let randomDoc: {id: string; title: string; hpath: string} | null = null;

// —— Hearth 补充卡片的轻量状态 ——
const SCRATCH_STORAGE = "syfe-dashboard-scratch-v1";
let dashLogDates = new Set<string>();
let miniCalOffset = 0;
const monthActivityCache = new Map<string, Map<string, number>>();
const monthEditCache = new Map<string, Map<string, number>>();

function isoWeekNumber(d: Date): number {
    const date = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const dayNum = date.getUTCDay() || 7;
    date.setUTCDate(date.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(date.getUTCFullYear(), 0, 1));
    return Math.ceil((((date.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
}

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

function localDateKey(d: Date): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function miniMonthMeta(): {year: number; month: number; key: string} {
    const today = new Date();
    const base = new Date(today.getFullYear(), today.getMonth() + miniCalOffset, 1);
    const year = base.getFullYear();
    const month = base.getMonth() + 1;
    return {year, month, key: `${year}${pad2(month)}`};
}

function miniCalendarHTML(): string {
    const today = new Date();
    const todayKey = localDateKey(today);
    const {year, month, key} = miniMonthMeta();
    const activity = monthActivityCache.get(key);
    const edits = monthEditCache.get(key);
    const first = new Date(year, month - 1, 1);
    const lead = (first.getDay() + 6) % 7; // 周一起始
    const total = new Date(year, month, 0).getDate();
    const totalWeeks = Math.ceil((lead + total) / 7);
    const icsEvents = cachedIcsEvents();
    const icsByDay = new Map<string, string[]>();
    for (const ev of icsEvents) {
        const s = new Date(ev.start);
        if (isNaN(s.getTime())) continue;
        const endMs = Math.max(ev.start, ev.end - (ev.allDay ? 60000 : 0));
        const e = new Date(endMs);
        const cur = new Date(s.getFullYear(), s.getMonth(), s.getDate());
        const last = new Date(e.getFullYear(), e.getMonth(), e.getDate());
        for (let guard = 0; cur.getTime() <= last.getTime() && guard < 40; guard++) {
            const k = localDateKey(cur);
            const arr = icsByDay.get(k) || [];
            if (!arr.includes(ev.summary)) arr.push(ev.summary);
            icsByDay.set(k, arr);
            cur.setDate(cur.getDate() + 1);
        }
    }
    const cells: string[] = [];
    const tasksByDay = new Map<string, number>();
    try {
        for (const t of openTasks()) {
            const due = String(t.due || "");
            if (!due) continue;
            tasksByDay.set(due, (tasksByDay.get(due) || 0) + 1);
        }
    } catch { /* ignore */ }
    let dayNum = 1;
    for (let w = 0; w < totalWeeks; w++) {
        const rowStart = new Date(year, month - 1, 1 - lead + w * 7);
        cells.push(`<span class="syfe-minical__weeknum" title="ISO 周号">${isoWeekNumber(rowStart)}</span>`);
        for (let i = 0; i < 7; i++) {
            const idx = w * 7 + i;
            if (idx < lead || dayNum > total) {
                cells.push(`<span class="syfe-minical__blank"></span>`);
                continue;
            }
            const d = dayNum++;
            const dateKey = `${year}-${pad2(month)}-${pad2(d)}`;
            const stamp = `${year}${pad2(month)}${pad2(d)}`;
            const count = activity?.get(stamp) || 0;
            const editCount = edits?.get(stamp) || 0;
            const hasLog = dashLogDates.has(dateKey);
            const score = count + editCount;
            const level = score === 0 ? 0 : score <= 1 ? 1 : score <= 3 ? 2 : 3;
            const icsList = icsByDay.get(dateKey) || [];
            const taskCount = tasksByDay.get(dateKey) || 0;
            const tip = `${dateKey}${hasLog ? " · 已记录每日记录" : ""} · 新建 ${count} 篇 · 更新 ${editCount} 篇${icsList.length ? ` · 日程：${icsList.join("、")}` : ""}${taskCount ? ` · 到期任务 ${taskCount} 项` : ""} · 点击记录`;
            cells.push(`<button type="button" class="syfe-minical__day syfe-minical__day--l${level}${dateKey === todayKey ? " is-today" : ""}${hasLog ? " has-log" : ""}${icsList.length ? " has-ics" : ""}${taskCount ? " has-task" : ""}" data-dash-action="minical-day" data-date="${dateKey}" title="${esc(tip)}"><span>${d}</span>${hasLog ? `<i class="syfe-minical__logdot"></i>` : ""}${icsList.length ? `<i class="syfe-minical__icsdot"></i>` : ""}${taskCount ? `<i class="syfe-minical__taskdot"></i>` : ""}</button>`);
        }
    }
    const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
    const todayK = localDateKey(new Date());
    const endK = addDays(todayK, 7);
    const agendaRows: string[] = [];
    try {
        const tasks = openTasks().filter(t => !!t.due && t.due >= todayK && t.due <= endK)
            .sort((a, b) => String(a.due).localeCompare(String(b.due)) || (b.priority || 0) - (a.priority || 0))
            .slice(0, 4);
        for (const t of tasks) {
            const label = t.due === todayK ? "今天" : String(t.due).slice(5);
            agendaRows.push(`<div class="syfe-minical__agenda-row" data-dash-action="open-planner" title="${esc(t.title)}">
                <span class="syfe-minical__agenda-date">${esc(label)}</span><span class="syfe-minical__agenda-title">☐ ${esc(t.title)}</span>
            </div>`);
        }
        const infos = getCountdowns().map(cd => countdownInfo(cd)).filter((info: any) => !info.passed && info.days >= 0 && info.days <= 7)
            .sort((a: any, b: any) => a.days - b.days).slice(0, 3);
        for (const info of infos) {
            const label = info.days === 0 ? "今天" : `${info.days} 天后`;
            agendaRows.push(`<div class="syfe-minical__agenda-row" data-dash-action="open-countdown" title="${esc(info.cd.note || info.cd.title)}">
                <span class="syfe-minical__agenda-date">${esc(label)}</span><span class="syfe-minical__agenda-title">${esc(info.cd.icon || "📅")} ${esc(info.cd.title)}</span>
            </div>`);
        }
        const icsUpcoming = icsEvents
            .filter(ev => {
                const dk = localDateKey(new Date(ev.start));
                return dk >= todayK && dk <= endK && ev.end >= Date.now();
            })
            .sort((a, b) => a.start - b.start)
            .slice(0, 2);
        for (const ev of icsUpcoming) {
            const d = new Date(ev.start);
            const dk = localDateKey(d);
            const label = dk === todayK ? "今天" : `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
            const tm = ev.allDay ? "全天" : `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
            agendaRows.push(`<div class="syfe-minical__agenda-row syfe-minical__agenda-row--ics" title="${esc(ev.summary)}${ev.location ? ` @ ${esc(ev.location)}` : ""}">
                <span class="syfe-minical__agenda-date">${esc(label)}</span><span class="syfe-minical__agenda-title">📆 ${esc(ev.summary)} <span class="syfe-minical__agenda-time">${esc(tm)}</span></span>
            </div>`);
        }
    } catch {
        // 规划器数据不可用时仅显示月历
    }
    return `<div class="syfe-minical">
        <div class="syfe-minical__head">
            <button type="button" class="b3-button b3-button--text" data-dash-action="minical-prev" title="上个月">‹</button>
            <span class="syfe-minical__label" id="syfe-minical-label">${year} 年 ${month} 月</span>
            <button type="button" class="b3-button b3-button--text" data-dash-action="minical-next" title="下个月">›</button>
            <button type="button" class="b3-button b3-button--text syfe-minical__today" data-dash-action="minical-today"${miniCalOffset === 0 ? " hidden" : ""}>今天</button>
        </div>
        <div class="syfe-minical__week"><span class="syfe-minical__weeknum-head" title="ISO 周号">周</span>${weekdays.map(w => `<span>${w}</span>`).join("")}</div>
        <div class="syfe-minical__grid">${cells.join("")}</div>
        <div class="syfe-minical__legend"><span><i class="syfe-minical__legend-dot syfe-minical__legend-dot--log"></i>每日记录</span><span><i class="syfe-minical__legend-dot syfe-minical__legend-dot--act"></i>新建 / 更新文档</span><span><i class="syfe-minical__legend-dot syfe-minical__legend-dot--task"></i>到期任务</span></div>
        <div class="syfe-minical__agenda">
            <div class="syfe-minical__agenda-head"><b>近日日程</b><span>未来 7 天</span></div>
            ${agendaRows.length ? agendaRows.join("") : `<div class="syfe-minical__agenda-empty">未来 7 天没有到期任务或纪念日</div>`}
        </div>
    </div>`;
}

async function loadMiniMonthActivity(): Promise<void> {
    const {year, month, key} = miniMonthMeta();
    if (monthActivityCache.has(key) && monthEditCache.has(key)) return;
    const start = `${year}${pad2(month)}01`;
    const next = month === 12 ? `${year + 1}0101` : `${year}${pad2(month + 1)}01`;
    try {
        const [createdRows, updatedRows] = await Promise.all([
            querySQL(`SELECT substr(created, 1, 8) AS day, COUNT(*) AS n FROM blocks WHERE type = 'd' AND created >= '${start}' AND created < '${next}' GROUP BY day ORDER BY day`),
            querySQL(`SELECT substr(updated, 1, 8) AS day, COUNT(*) AS n FROM blocks WHERE type = 'd' AND updated >= '${start}' AND updated < '${next}' GROUP BY day ORDER BY day`),
        ]);
        const map = new Map<string, number>();
        for (const row of createdRows || []) {
            const day = String(row?.day || "");
            if (day) map.set(day, Number(row?.n) || 0);
        }
        const editMap = new Map<string, number>();
        for (const row of updatedRows || []) {
            const day = String(row?.day || "");
            if (day) editMap.set(day, Number(row?.n) || 0);
        }
        // 只有仍在看同一个月时才写缓存与重绘，避免快速翻月时旧请求覆盖
        if (miniMonthMeta().key === key) {
            monthActivityCache.set(key, map);
            monthEditCache.set(key, editMap);
            const el = document.getElementById("syfe-dash-minical");
            if (el) el.innerHTML = miniCalendarHTML();
        }
    } catch {
        // 取不到活动数据时保留无热度的月历
    }
}

function formatFocus(sec: number): string {
    const total = Math.max(0, Math.round(sec / 60));
    if (total < 60) return `${total} 分`;
    const h = Math.floor(total / 60);
    const m = total % 60;
    return m ? `${h} 时 ${m} 分` : `${h} 时`;
}

function todayPlanHTML(): string {
    try {
        const s = todaySummary();
        const today = localDateKey(new Date());
        const due = openTasks()
            .filter(t => !!t.due && t.due <= today)
            .sort((a, b) => String(a.due || "").localeCompare(String(b.due || "")) || (b.priority || 0) - (a.priority || 0))
            .slice(0, 4);
        const rows = due.map(t => {
            const overdue = !!t.due && t.due < today;
            return `<div class="syfe-start__dash-row" data-dash-action="open-planner" title="${esc(t.title)}">
                <span class="syfe-start__dash-doc">${esc(t.title)}</span>
                <span class="syfe-start__dash-time${overdue ? " is-overdue" : ""}">${overdue ? `逾期 ${t.due!.slice(5)}` : "今天"}</span>
            </div>`;
        }).join("");
        const cells: Array<[string, string, string]> = [
            ["today-habits", "今日习惯", `${s.habitsDone}/${s.habitsTotal}`],
            ["today-due", "今日待办", String(s.tasksDue)],
            ["today-overdue", "已逾期", String(s.tasksOverdue)],
            ["today-focus", "今日专注", formatFocus(s.focusTodaySec)],
        ];
        const stats = `<div class="syfe-start__dash-stats syfe-start__dash-stats--grid syfe-start__dash-stats--week">${cells.map(([key, label, value]) =>
            `<div class="syfe-start__dash-stat"><span class="syfe-start__dash-num syfe-start__dash-num--sm" id="syfe-dash-${key}">${esc(value)}</span><span class="syfe-start__dash-label">${esc(label)}</span></div>`
        ).join("")}</div>`;
        return `${stats}<div class="syfe-start__dash-list syfe-start__todayplan-list">${rows || `<div class="syfe-start__dash-empty">今天没有到期或逾期的待办</div>`}</div>`;
    } catch {
        return `<div class="syfe-start__dash-empty">规划数据读取失败</div>`;
    }
}

function todayHabitsCardHTML(): string {
    try {
        const today = todayKey();
        const habits = getHabits(false).filter(h => isHabitScheduled(h, today));
        if (!habits.length) {
            return `<div class="syfe-start__dash-empty syfe-dash-habits-empty" data-dash-action="open-planner">今天没有排班的习惯，点此打开规划器</div>`;
        }
        return habits.map(h => {
            const day = habitDay(h.id, today);
            const streak = habitStreak(h);
            const meta = `${day.count}/${day.target}${streak > 0 ? ` · 连续 ${streak} 天` : ""}${day.done ? " ✓" : ""}`;
            return `<div class="syfe-start__dash-row syfe-dash-habit${day.done ? " is-done" : ""}" data-dash-action="dash-habit-toggle" data-habit-id="${esc(h.id)}" title="${esc(h.name)} · 点一下打卡">
                <span class="syfe-start__dash-doc"><span class="syfe-dash-habit-ico" style="background:${esc(h.color)}22;color:${esc(h.color)}">${esc(h.icon)}</span>${esc(h.name)}</span>
                <span class="syfe-start__dash-time">${esc(meta)}</span>
            </div>`;
        }).join("");
    } catch {
        return `<div class="syfe-start__dash-empty">习惯数据读取失败</div>`;
    }
}

// —— Hearth Markdown 便签卡 ——
const DASH_NOTE_STORAGE = "syfe-dashboard-note-v1";
let notePreviewTimer = 0;
let noteLute: any = null;

function readNoteText(): string {
    try {
        return localStorage.getItem(DASH_NOTE_STORAGE) || "";
    } catch {
        return "";
    }
}

function writeNoteText(text: string): void {
    try {
        if (text) localStorage.setItem(DASH_NOTE_STORAGE, text);
        else localStorage.removeItem(DASH_NOTE_STORAGE);
    } catch {
        // ignore
    }
}

async function renderNotePreview(el: HTMLElement, text: string): Promise<void> {
    if (!text.trim()) {
        el.innerHTML = `<span class="syfe-dash-note-empty">Markdown 预览会显示在这里</span>`;
        return;
    }
    try {
        if (!noteLute) {
            await ensureSiyuanLute();
            noteLute = (window as any).Lute?.New?.() || null;
        }
        if (noteLute && typeof noteLute.Md2HTML === "function") {
            el.innerHTML = String(noteLute.Md2HTML(text) || "");
            return;
        }
        if (noteLute && typeof noteLute.Md2BlockDOM === "function") {
            el.innerHTML = String(noteLute.Md2BlockDOM(text) || "");
            return;
        }
    } catch {
        // Lute 不可用时退回纯文本
    }
    el.textContent = text;
}

function scheduleNotePreview(el: HTMLElement, text: string): void {
    if (notePreviewTimer) window.clearTimeout(notePreviewTimer);
    notePreviewTimer = window.setTimeout(() => {
        notePreviewTimer = 0;
        void renderNotePreview(el, text);
    }, 120);
}

function upcomingCardHTML(): string {
    try {
        const today = todayKey();
        const end = addDays(today, 6);
        const tasks = openTasks()
            .filter(t => !!t.due && t.due <= end)
            .sort((a, b) => String(a.due || "").localeCompare(String(b.due || "")) || (b.priority || 0) - (a.priority || 0));
        if (!tasks.length) {
            return `<div class="syfe-start__dash-empty" data-dash-action="open-planner">未来 7 天没有到期的任务</div>`;
        }
        const rows = tasks.slice(0, 8).map(t => {
            const due = t.due!;
            const overdue = due < today;
            const label = overdue ? "已逾期" : due === today ? "今天" : due.slice(5);
            const priority = t.priority >= 3 ? "高" : t.priority === 2 ? "中" : "";
            return `<div class="syfe-start__dash-row" data-dash-action="open-planner" title="${esc(t.title)} · 截止 ${due}">
                <span class="syfe-start__dash-doc">${priority ? `<span class="syfe-dash-task-pr syfe-dash-task-pr--${t.priority}">${priority}</span>` : ""}${esc(t.title)}</span>
                <span class="syfe-start__dash-time${overdue ? " is-overdue" : ""}">${label}</span>
            </div>`;
        }).join("");
        const more = tasks.length > 8 ? `<div class="syfe-start__dash-empty" data-dash-action="open-planner">还有 ${tasks.length - 8} 条，点击打开规划器</div>` : "";
        return `<div class="syfe-start__dash-list">${rows}${more}</div>`;
    } catch {
        return `<div class="syfe-start__dash-empty">任务数据读取失败</div>`;
    }
}

function noteCardHTML(): string {
    return `<div class="syfe-dash-note">
        <textarea class="b3-text-field syfe-dash-note-input" data-dash-note-input rows="3" placeholder="Markdown 便签：支持标题、列表、任务、链接…">${esc(readNoteText())}</textarea>
        <div class="syfe-dash-note-preview markdown-rendered" id="syfe-dash-note-preview"><span class="syfe-dash-note-empty">Markdown 预览会显示在这里</span></div>
        <div class="syfe-start__scratch-foot">
            <span class="syfe-start__scratch-status">自动保存 · Markdown 便签</span>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-note-clear">清空</button>
        </div>
    </div>`;
}

function scratchCardHTML(): string {
    let text = "";
    try {
        text = localStorage.getItem(SCRATCH_STORAGE) || "";
    } catch {
        text = "";
    }
    return `<div class="syfe-start__scratch">
        <textarea class="b3-text-field syfe-start__scratch-input" data-dash-scratch rows="4" placeholder="随手记一点，自动保存在本机…">${esc(text)}</textarea>
        <div class="syfe-start__scratch-foot">
            <span class="syfe-start__scratch-status">自动保存</span>
            <button type="button" class="b3-button b3-button--text" data-dash-action="scratch-clear">清空</button>
        </div>
    </div>`;
}

// —— Hearth 收藏卡 / 时钟卡 / 保存查询卡 ——
const DASH_QUERY_STORAGE = "syfe-dashboard-query-v1";
const DASH_QUERY_LANG_KEY = "syfe-dash-query-lang-v1";
const DASH_QUERY_COLS_KEY = "syfe-dash-query-colwidths-v1";
const DASH_CALC_STORAGE = "syfe-dashboard-calc-v1";

function readCalcText(): string {
    try {
        return localStorage.getItem(DASH_CALC_STORAGE) || "";
    } catch {
        return "";
    }
}

function writeCalcText(text: string): void {
    try {
        if (text) localStorage.setItem(DASH_CALC_STORAGE, text);
        else localStorage.removeItem(DASH_CALC_STORAGE);
    } catch {
        // ignore
    }
}

let calcCurrencySeq = 0;

function calcResultText(expr: string): string {
    if (!expr.trim()) return "";
    const conv = tryConvertSync(expr);
    if (conv) return conv.text;
    if (isCurrencyQuery(expr)) return "正在获取汇率…";
    const sep = calcDecimalSeparator();
    const res = evaluateExpression(expr, sep);
    return res.ok && res.value !== undefined ? `= ${formatCalcValue(res.value, sep)}` : "表达式有误";
}

function copyTextToClipboard(text: string): void {
    const fallback = () => {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            document.execCommand("copy");
            ta.remove();
        } catch {
            // ignore
        }
    };
    try {
        if (navigator.clipboard?.writeText) {
            void navigator.clipboard.writeText(text).catch(fallback);
            return;
        }
    } catch {
        // ignore
    }
    fallback();
}

function updateCalcResult(expr: string): void {
    const resultEl = document.getElementById("syfe-dash-calc-result");
    if (resultEl) resultEl.textContent = calcResultText(expr);
    if (!isCurrencyQuery(expr)) {
        calcCurrencySeq++;
        return;
    }
    const seq = ++calcCurrencySeq;
    void resolveCurrencyConversion(expr).then(text => {
        if (seq !== calcCurrencySeq || !text) return;
        const input = document.getElementById("syfe-dash-calc-input") as HTMLInputElement | null;
        if (input && input.value !== expr) return;
        const el = document.getElementById("syfe-dash-calc-result");
        if (el) el.textContent = text;
    });
}

function calculatorCardHTML(): string {
    const expr = readCalcText();
    const sep = calcDecimalSeparator();
    return `<div class="syfe-dash-calc">
        <div class="syfe-dash-calc-bar">
            <input class="b3-text-field syfe-dash-calc-input" id="syfe-dash-calc-input" data-dash-calc-input placeholder="如 (1+2)*3、10 km to miles、FF hex to decimal、10 USD to CNY" value="${esc(expr)}">
            <select class="b3-select syfe-dash-calc-numfmt" data-dash-calc-numfmt title="数字格式：1,234.5 或 1 234,5">
                <option value="dot"${sep === "." ? " selected" : ""}>1,234.5</option>
                <option value="comma"${sep === "," ? " selected" : ""}>1 234,5</option>
            </select>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-calc-clear">清空</button>
        </div>
        <div class="syfe-dash-calc-resultrow">
            <div class="syfe-dash-calc-result" id="syfe-dash-calc-result">${esc(calcResultText(expr))}</div>
            <button type="button" class="b3-button b3-button--text syfe-dash-calc-copy" data-dash-action="dash-calc-copy" title="复制结果">复制</button>
        </div>
        <div class="syfe-dash-calc-hint">支持 + - * / ^、括号、% 百分比与常用函数；另支持单位换算（10 km to miles、100 f in c）、进制转换（FF hex to decimal、255 to hex）与汇率换算（10 € to USD、100 美元换成人民币）</div>
    </div>`;
}
interface DashQueryRow {
    cells: string[];
    path: string;
    line?: number;
    title: string;
}

interface DashQueryState {
    query: string;
    lang: "dql" | "js";
    expandedFrom?: string;
    headers: string[];
    rows: DashQueryRow[];
    matched: number;
    error: string;
    jsHtml?: string;
    jsLogs?: string[];
    scanned?: number;
}

let dashQueryResult: DashQueryState | null = null;
let dashQueryLoading = false;
let clockTimer = 0;

type DashClockFace = "digital" | "analog" | "stacked" | "flip" | "ring" | "shapes" | "orbit";
type DashClockDateMode = "full" | "long" | "short" | "iso" | "weekday" | "custom" | "none";
interface DashClockCfg {
    face: DashClockFace;
    hour12: boolean;
    showSeconds: boolean;
    dateMode: DashClockDateMode;
    dateFormat: string;
    showGreeting: boolean;
    greetingText: string;
    playfulGreetings: boolean;
}
const DASH_CLOCK_CFG_KEY = "syfe-dash-clock-cfg-v1";
const DASH_CLOCK_FACES: DashClockFace[] = ["digital", "analog", "stacked", "flip", "ring", "shapes", "orbit"];
const DASH_CLOCK_FACE_LABELS: Record<DashClockFace, string> = {
    digital: "数字", analog: "模拟", stacked: "堆叠", flip: "翻页", ring: "环形", shapes: "形状", orbit: "轨道",
};
const DASH_CLOCK_DATE_MODES: DashClockDateMode[] = ["full", "long", "short", "iso", "weekday", "custom", "none"];
const DASH_CLOCK_DATE_LABELS: Record<DashClockDateMode, string> = {
    full: "完整日期", long: "长日期", short: "短日期", iso: "ISO", weekday: "仅星期", custom: "自定义", none: "不显示",
};
const DEFAULT_DASH_CLOCK_CFG: DashClockCfg = {
    face: "digital", hour12: false, showSeconds: true, dateMode: "full", dateFormat: "",
    showGreeting: true, greetingText: "", playfulGreetings: false,
};

function loadDashClockCfg(): DashClockCfg {
    try {
        const raw = JSON.parse(localStorage.getItem(DASH_CLOCK_CFG_KEY) || "null");
        if (!raw || typeof raw !== "object") return {...DEFAULT_DASH_CLOCK_CFG};
        return {
            face: DASH_CLOCK_FACES.includes(raw.face) ? raw.face : "digital",
            hour12: raw.hour12 === true,
            showSeconds: raw.showSeconds !== false,
            dateMode: DASH_CLOCK_DATE_MODES.includes(raw.dateMode) ? raw.dateMode : "full",
            dateFormat: typeof raw.dateFormat === "string" ? raw.dateFormat : "",
            showGreeting: raw.showGreeting !== false,
            greetingText: typeof raw.greetingText === "string" ? raw.greetingText : "",
            playfulGreetings: raw.playfulGreetings === true,
        };
    } catch {
        return {...DEFAULT_DASH_CLOCK_CFG};
    }
}

function saveDashClockCfg(cfg: DashClockCfg): void {
    try {
        localStorage.setItem(DASH_CLOCK_CFG_KEY, JSON.stringify(cfg));
    } catch {
        // localStorage 不可用时仅本次生效
    }
}

function readDashQueryText(): string {
    try {
        return localStorage.getItem(DASH_QUERY_STORAGE) || "";
    } catch {
        return "";
    }
}

function writeDashQueryText(text: string): void {
    try {
        localStorage.setItem(DASH_QUERY_STORAGE, text);
    } catch {
        // localStorage 不可用时只在本次输入生效
    }
}

function readDashQueryLang(): "dql" | "js" {
    try {
        return localStorage.getItem(DASH_QUERY_LANG_KEY) === "js" ? "js" : "dql";
    } catch {
        return "dql";
    }
}

function writeDashQueryLang(lang: "dql" | "js"): void {
    try {
        localStorage.setItem(DASH_QUERY_LANG_KEY, lang === "js" ? "js" : "dql");
    } catch {
        // localStorage 不可用时仅当前界面生效
    }
}

function readDashQueryColWidths(): number[] | null {
    try {
        const raw = JSON.parse(localStorage.getItem(DASH_QUERY_COLS_KEY) || "null");
        if (!Array.isArray(raw) || !raw.length) return null;
        const widths = raw.map(w => Number(w)).map(w => Number.isFinite(w) && w >= 40 ? Math.round(w) : NaN);
        return widths.every(Number.isFinite) ? widths : null;
    } catch {
        return null;
    }
}

function saveDashQueryColWidths(widths: number[] | null): void {
    try {
        if (widths && widths.length) localStorage.setItem(DASH_QUERY_COLS_KEY, JSON.stringify(widths.map(w => Math.round(w))));
        else localStorage.removeItem(DASH_QUERY_COLS_KEY);
    } catch {
        // localStorage 不可用时列宽仅当前界面生效
    }
}

function dashQueryPlaceholder(lang: "dql" | "js"): string {
    return lang === "js"
        ? `如 dv.table(["文件", "标题"], dv.pages('"notes"').limit(10).map(p => [p.file.link, p.title]))`
        : `如 TABLE title, updated FROM "notes" LIMIT 10`;
}

function syncDashQueryLangDom(root?: ParentNode): void {
    const scope = root || document;
    const lang = readDashQueryLang();
    scope.querySelectorAll(".syfe-dash-query").forEach(node => {
        const box = node as HTMLElement;
        box.dataset.lang = lang;
        const sel = box.querySelector("[data-dash-query-lang]") as HTMLSelectElement | null;
        if (sel && sel.value !== lang) sel.value = lang;
        const input = box.querySelector("[data-dash-query-input]") as HTMLTextAreaElement | null;
        if (input) {
            input.rows = lang === "js" ? 3 : 1;
            input.placeholder = dashQueryPlaceholder(lang);
            input.classList.toggle("syfe-dash-query-input--js", lang === "js");
        }
        const vars = box.querySelector(".syfe-dash-query-vars") as HTMLElement | null;
        if (vars) vars.hidden = lang === "js";
    });
}

const FAV_TITLE_PROP_KEY = "syfe-extra-favorites-title-prop-v1";
const favIconMap = new Map<string, string>();
const favTitleMap = new Map<string, string>();
let favTitleReloadTimer: number | null = null;

function readFavTitleProp(): string {
    try {
        return String(localStorage.getItem(FAV_TITLE_PROP_KEY) || "").trim();
    } catch {
        return "";
    }
}

function favCacheKey(it: any): string {
    const kind = it?.kind === "doc" ? "doc" : "file";
    return `${kind}:${String((kind === "doc" ? it?.id : it?.path) || "")}`;
}

function favoritePropTitle(raw: string): string {
    let value = String(raw || "").trim();
    if (!value) return "";
    try {
        const parsed = JSON.parse(value);
        if (Array.isArray(parsed)) value = String(parsed.find(x => x != null && String(x).trim() !== "") ?? "");
        else if (parsed && typeof parsed === "object") value = String((parsed as any).value ?? "");
        else value = String(parsed ?? "");
    } catch {
        // 普通字符串属性
    }
    return value.replace(/^["']+|["']+$/g, "").trim();
}

async function hydrateFavoriteIcons(): Promise<void> {
    const items = getFavorites().slice(0, 6);
    favIconMap.clear();
    favTitleMap.clear();
    const propRaw = readFavTitleProp().replace(/^custom-/i, "").trim();
    const docItems = items.filter(it => it.kind === "doc" && it.id);
    if (docItems.length) {
        const ids = docItems.map(it => `'${String(it.id).replace(/'/g, "''")}'`).join(",");
        try {
            const rows = await querySQL(`SELECT id, substr(ial, 1, 800) AS ial FROM blocks WHERE id IN (${ids}) LIMIT 20`);
            for (const row of rows || []) {
                const id = String(row?.id || "");
                const icon = iconFromIAL(row?.ial);
                if (id && icon) {
                    rememberNoteIcon("doc", id, icon);
                    favIconMap.set(`doc:${id}`, icon);
                }
            }
        } catch {
            // IAL 读取失败时保留已有缓存/默认图标
        }
        try {
            const attrs = await querySQL(`SELECT block_id, name, value FROM attributes WHERE lower(name) IN ('icon','iconize','emoji','custom-icon','custom-iconize') AND block_id IN (${ids}) LIMIT 120`);
            for (const a of attrs || []) {
                const id = String(a?.block_id || "");
                const icon = rememberNoteIcon("doc", id, favoritePropTitle(String(a?.value || "")));
                if (id && icon && !favIconMap.has(`doc:${id}`)) favIconMap.set(`doc:${id}`, icon);
            }
        } catch {
            // 属性图标读取失败时回退到 IAL icon
        }
        if (propRaw) {
            const prop = propRaw.replace(/'/g, "''").toLowerCase();
            try {
                const attrs = await querySQL(`SELECT block_id, value FROM attributes WHERE lower(name) IN ('${prop}', 'custom-${prop}') AND block_id IN (${ids}) LIMIT 200`);
                for (const a of attrs || []) {
                    const id = String(a?.block_id || "");
                    const title = favoritePropTitle(String(a?.value || ""));
                    if (id && title && !favTitleMap.has(`doc:${id}`)) favTitleMap.set(`doc:${id}`, title);
                }
            } catch {
                // 标题属性读取失败时回退到默认标题
            }
        }
    }
    await Promise.all(items.filter(it => it.kind === "file" && it.path).map(async it => {
        const key = favCacheKey(it);
        try {
            const icon = await readFileFrontmatterIcon(String(it.path));
            if (icon) favIconMap.set(key, icon);
        } catch {
            // 忽略单个文件读取失败
        }
        if (propRaw) {
            try {
                const title = await readFileFrontmatterTitle(String(it.path), propRaw);
                if (title) favTitleMap.set(key, title);
            } catch {
                // 忽略单个文件标题属性读取失败
            }
        }
    }));
}

function favoritesViewMode(): "list" | "tiles" {
    try {
        return localStorage.getItem(FAV_VIEW_LS) === "tiles" ? "tiles" : "list";
    } catch {
        return "list";
    }
}

function favoritesCardHTML(): string {
    const items = getFavorites();
    const mode = favoritesViewMode();
    const bar = `<div class="syfe-fav-viewbar"><span class="syfe-fav-viewbar__label">显示方式</span><span class="syfe-fav-viewbtns"><button type="button" class="syfe-fav-viewbtn${mode === "list" ? " is-active" : ""}" data-dash-action="fav-view" data-fav-view="list" title="列表视图（紧凑行）">☰ 列表</button><button type="button" class="syfe-fav-viewbtn${mode === "tiles" ? " is-active" : ""}" data-dash-action="fav-view" data-fav-view="tiles" title="平铺视图（磁贴）">▦ 平铺</button></span></div>`;
    if (!items.length) {
        return `${bar}<div class="syfe-start__dash-empty">还没有收藏；在文件树右键文件或文档点「收藏」</div>`;
    }
    const renderIcon = (it: any) => {
        const key = favCacheKey(it);
        const icon = favIconMap.get(key) || cachedNoteIcon(it.kind === "doc" ? "doc" : "file", String((it.kind === "doc" ? it.id : it.path) || ""));
        const iconFallback = it.kind === "doc" ? "📄" : "📁";
        return noteIconHTML(icon, iconFallback);
    };
    if (mode === "tiles") {
        return `${bar}<div class="syfe-fav-tiles">${items.slice(0, 8).map((it, index) => {
            const key = favCacheKey(it);
            const fallback = it.title || it.path || it.id || "";
            const label = favTitleMap.get(key) || fallback;
            const sub = it.kind === "doc" ? "文档" : "文件";
            return `<button type="button" class="syfe-fav-tile" data-dash-action="favorite-open" data-favorite-index="${index}" title="${esc(it.hpath || it.path || label)}">
                <span class="syfe-fav-tile__icon">${renderIcon(it)}</span>
                <span class="syfe-fav-tile__label">${esc(label)}</span>
                <span class="syfe-fav-tile__sub">${sub}</span>
            </button>`;
        }).join("")}</div>`;
    }
    return `${bar}${items.slice(0, 6).map((it, index) => {
        const key = favCacheKey(it);
        const fallback = it.title || it.path || it.id || "";
        const label = favTitleMap.get(key) || fallback;
        const sub = it.kind === "doc" ? "文档" : "文件";
        return `<div class="syfe-start__dash-row" data-dash-action="favorite-open" data-favorite-index="${index}" title="${esc(it.hpath || it.path || label)}">
            <span class="syfe-start__dash-doc">${renderIcon(it)} ${esc(label)}</span>
            <span class="syfe-start__dash-time">${sub}</span>
        </div>`;
    }).join("")}`;
}

async function refreshFavoritesList(): Promise<void> {
    await hydrateFavoriteIcons();
    const html = favoritesCardHTML();
    document.querySelectorAll<HTMLElement>('[id="syfe-dash-favorites-list"]').forEach(el => {
        if (el.isConnected) el.innerHTML = html;
    });
}

function scheduleFavoritesReload(): void {
    if (favTitleReloadTimer != null) window.clearTimeout(favTitleReloadTimer);
    favTitleReloadTimer = window.setTimeout(() => {
        favTitleReloadTimer = null;
        void refreshFavoritesList();
    }, 450);
}

interface DashClockParts {
    d: Date;
    h24: number;
    hour: number;
    minute: number;
    second: number;
    hh: string;
    mm: string;
    ss: string;
    period: string;
    time: string;
}

function clockParts(cfg: DashClockCfg): DashClockParts {
    const d = new Date();
    const h24 = d.getHours();
    const minute = d.getMinutes();
    const second = d.getSeconds();
    const hour = cfg.hour12 ? (h24 % 12 || 12) : h24;
    const period = cfg.hour12 ? (h24 < 12 ? "AM" : "PM") : "";
    const hh = pad2(hour);
    const mm = pad2(minute);
    const ss = pad2(second);
    const time = `${hh}:${mm}${cfg.showSeconds ? `:${ss}` : ""}${period ? ` ${period}` : ""}`;
    return {d, h24, hour, minute, second, hh, mm, ss, period, time};
}

function formatDashClockDate(d: Date, cfg: DashClockCfg): string {
    const yyyy = String(d.getFullYear());
    const M = String(d.getMonth() + 1);
    const D = String(d.getDate());
    const MM = pad2(d.getMonth() + 1);
    const DD = pad2(d.getDate());
    const HH = pad2(d.getHours());
    const mm = pad2(d.getMinutes());
    const ss = pad2(d.getSeconds());
    const weekday = `星期${["日", "一", "二", "三", "四", "五", "六"][d.getDay()]}`;
    switch (cfg.dateMode) {
        case "none": return "";
        case "short": return `${yyyy}/${M}/${D}`;
        case "iso": return `${yyyy}-${MM}-${DD}`;
        case "weekday": return weekday;
        case "long": return `${yyyy} 年 ${M} 月 ${D} 日 · ${weekday}`;
        case "custom": {
            const fmt = cfg.dateFormat.trim();
            if (!fmt) return "";
            return fmt.replace(/YYYY|YY|MM|DD|HH|mm|ss|M|D/g, token => ({
                YYYY: yyyy, YY: yyyy.slice(-2), MM, DD, HH, mm, ss, M, D,
            } as Record<string, string>)[token] || token);
        }
        case "full":
        default:
            return `${yyyy} 年 ${M} 月 ${D} 日 · ${weekday}`;
    }
}

const DASH_PLAYFUL_GREETINGS: string[][] = [
    ["夜深了，灵感在梦里发芽", "夜猫子，记得早点睡"],
    ["清晨好，新的一天开始了", "早起的鸟儿有虫吃"],
    ["上午好，专注正当时", "上午好，先完成最重要的一件事"],
    ["中午好，记得休息一下", "午安，给大脑充个电"],
    ["下午好，继续稳步推进", "下午好，喝口水再出发"],
    ["晚上好，今天辛苦了", "晚上好，收个尾就休息吧"],
];

function dashGreeting(hour: number, cfg: DashClockCfg): string {
    if (!cfg.showGreeting) return "";
    const override = cfg.greetingText.trim();
    if (override) return override;
    if (cfg.playfulGreetings) {
        const bucket = hour < 5 ? 0 : hour < 8 ? 1 : hour < 12 ? 2 : hour < 17 ? 3 : hour < 22 ? 4 : 5;
        const pool = DASH_PLAYFUL_GREETINGS[bucket];
        const idx = (new Date().getDay() + hour) % pool.length;
        return pool[idx];
    }
    return hour < 6 ? "夜深了，注意休息" : hour < 9 ? "早上好" : hour < 12 ? "上午好" : hour < 14 ? "中午好" : hour < 18 ? "下午好" : hour < 23 ? "晚上好" : "夜深了，注意休息";
}

function dashWavyPath(cx: number, cy: number, r: number, amp: number, waves: number): string {
    const steps = Math.max(48, waves * 16);
    let d = "";
    for (let i = 0; i <= steps; i++) {
        const a = (i / steps) * Math.PI * 2;
        const rr = r + amp * Math.cos(waves * a);
        const x = cx + Math.sin(a) * rr;
        const y = cy - Math.cos(a) * rr;
        d += `${i === 0 ? "M" : "L"}${x.toFixed(2)} ${y.toFixed(2)}`;
    }
    return `${d}Z`;
}

function analogClockSVG(): string {
    const ticks = Array.from({length: 60}, (_, i) => {
        const angle = (i * 6 - 90) * Math.PI / 180;
        const major = i % 5 === 0;
        const r1 = major ? 40 : 43;
        const r2 = 47;
        const x1 = 50 + r1 * Math.cos(angle);
        const y1 = 50 + r1 * Math.sin(angle);
        const x2 = 50 + r2 * Math.cos(angle);
        const y2 = 50 + r2 * Math.sin(angle);
        return `<line x1="${x1.toFixed(2)}" y1="${y1.toFixed(2)}" x2="${x2.toFixed(2)}" y2="${y2.toFixed(2)}" class="syfe-dash-clock-tick${major ? " is-major" : ""}" />`;
    }).join("");
    return `<svg id="syfe-dash-clock-analog" class="syfe-dash-clock-analog" viewBox="0 0 100 100" aria-label="模拟时钟">
        <circle cx="50" cy="50" r="48" class="syfe-dash-clock-face" />
        ${ticks}
        <line id="syfe-dash-clock-hour" x1="50" y1="50" x2="50" y2="28" class="syfe-dash-clock-hand syfe-dash-clock-hand--hour" />
        <line id="syfe-dash-clock-minute" x1="50" y1="50" x2="50" y2="16" class="syfe-dash-clock-hand syfe-dash-clock-hand--minute" />
        <line id="syfe-dash-clock-second" x1="50" y1="54" x2="50" y2="12" class="syfe-dash-clock-hand syfe-dash-clock-hand--second" />
        <circle cx="50" cy="50" r="2.4" class="syfe-dash-clock-pin" />
    </svg>`;
}

function updateAnalogHands(h: number, m: number, s: number, cfg: DashClockCfg): void {
    const hourEl = document.getElementById("syfe-dash-clock-hour");
    const minuteEl = document.getElementById("syfe-dash-clock-minute");
    const secondEl = document.getElementById("syfe-dash-clock-second");
    if (!hourEl || !minuteEl) return;
    hourEl.setAttribute("transform", `rotate(${((h % 12) * 30 + m * 0.5).toFixed(2)} 50 50)`);
    minuteEl.setAttribute("transform", `rotate(${(m * 6 + s * 0.1).toFixed(2)} 50 50)`);
    if (secondEl) {
        secondEl.style.display = cfg.showSeconds ? "" : "none";
        secondEl.setAttribute("transform", `rotate(${(s * 6).toFixed(2)} 50 50)`);
    }
}

function clockFaceHTML(cfg: DashClockCfg, c: DashClockParts): string {
    switch (cfg.face) {
        case "analog":
            return `<div class="syfe-dash-clock-facewrap">${analogClockSVG()}</div>`;
        case "stacked":
            return `<div class="syfe-dash-clock-stack">
                <div class="syfe-dash-clock-stack-main">
                    <div id="syfe-dash-clock-stack-h" class="syfe-dash-clock-stack-h">${c.hh}</div>
                    <div id="syfe-dash-clock-stack-m" class="syfe-dash-clock-stack-m">${c.mm}</div>
                </div>
                <div class="syfe-dash-clock-stack-side">
                    ${cfg.showSeconds ? `<span id="syfe-dash-clock-stack-s" class="syfe-dash-clock-stack-s">${c.ss}</span>` : ""}
                    <span id="syfe-dash-clock-stack-p" class="syfe-dash-clock-stack-p">${esc(c.period)}</span>
                </div>
            </div>`;
        case "flip":
            return `<div class="syfe-dash-clock-flip${cfg.showSeconds ? " with-seconds" : ""}">
                <div class="syfe-dash-clock-flip-tile" data-clock-tile="h"><span id="syfe-dash-clock-flip-h">${c.hh}</span></div>
                <span class="syfe-dash-clock-flip-colon">:</span>
                <div class="syfe-dash-clock-flip-tile" data-clock-tile="m"><span id="syfe-dash-clock-flip-m">${c.mm}</span></div>
                ${cfg.showSeconds ? `<span class="syfe-dash-clock-flip-colon">:</span><div class="syfe-dash-clock-flip-tile" data-clock-tile="s"><span id="syfe-dash-clock-flip-s">${c.ss}</span></div>` : ""}
                <span id="syfe-dash-clock-flip-p" class="syfe-dash-clock-flip-p">${esc(c.period)}</span>
            </div>`;
        case "ring": {
            const ring = (r: number, id: string, cls: string) => `<circle cx="50" cy="50" r="${r}" class="syfe-dash-clock-ring-track ${cls}" />
                <path id="${id}" d="${dashWavyPath(50, 50, r, 0, 1)}" pathLength="100" class="syfe-dash-clock-ring-bar ${cls}" />`;
            return `<svg class="syfe-dash-clock-ring-svg" viewBox="0 0 100 100" aria-label="环形时钟">
                ${ring(44, "syfe-dash-clock-ring-min", "is-minutes")}
                ${ring(33, "syfe-dash-clock-ring-hour", "is-hours")}
                ${cfg.showSeconds ? ring(22, "syfe-dash-clock-ring-sec", "is-seconds") : ""}
                <text id="syfe-dash-clock-ring-time" x="50" y="50" text-anchor="middle" dominant-baseline="central" class="syfe-dash-clock-ring-time">${c.hh}:${c.mm}</text>
            </svg>`;
        }
        case "shapes": {
            const tiles = [{waves: 4, amp: 7}, {waves: 9, amp: 2.6}, {waves: 8, amp: 4}, {waves: 0, amp: 0}];
            const text = `${c.hh}${c.mm}`;
            return `<div class="syfe-dash-clock-shapes">
                ${tiles.map((shape, i) => {
                    const bg = shape.waves === 0
                        ? `<rect x="4" y="4" width="92" height="92" rx="34" />`
                        : `<path d="${dashWavyPath(50, 50, 46 - shape.amp, shape.amp, shape.waves)}" />`;
                    return `<div class="syfe-dash-clock-shape ${i < 2 ? "is-hours" : "is-minutes"}">
                        <svg viewBox="0 0 100 100" aria-hidden="true">${bg}</svg>
                        <span id="syfe-dash-clock-shape-${i}">${esc(text.charAt(i))}</span>
                    </div>`;
                }).join("")}
                <div class="syfe-dash-clock-shapes-extra">
                    ${cfg.showSeconds ? `<span id="syfe-dash-clock-shape-s" class="syfe-dash-clock-shape-pill is-seconds">${c.ss}</span>` : ""}
                    <span id="syfe-dash-clock-shape-p" class="syfe-dash-clock-shape-pill is-period">${esc(c.period)}</span>
                </div>
            </div>`;
        }
        case "orbit":
            return `<svg class="syfe-dash-clock-orbit-svg" viewBox="0 0 100 100" aria-label="轨道时钟">
                <path d="${dashWavyPath(50, 50, 38.5, 1.5, 12)}" class="syfe-dash-clock-orbit-face" />
                <circle cx="50" cy="50" r="46" pathLength="60" class="syfe-dash-clock-orbit-track" />
                <circle id="syfe-dash-clock-orbit-min" cx="50" cy="4" r="4" class="syfe-dash-clock-orbit-min" />
                ${cfg.showSeconds ? `<circle id="syfe-dash-clock-orbit-sec" cx="50" cy="18" r="1.8" class="syfe-dash-clock-orbit-sec" />` : ""}
                <text id="syfe-dash-clock-orbit-p" x="50" y="27" text-anchor="middle" dominant-baseline="central" class="syfe-dash-clock-orbit-p">${esc(c.period)}</text>
                <text id="syfe-dash-clock-orbit-h" x="50" y="48" text-anchor="middle" dominant-baseline="central" class="syfe-dash-clock-orbit-h">${c.hh}</text>
                <text id="syfe-dash-clock-orbit-m" x="50" y="71" text-anchor="middle" dominant-baseline="central" class="syfe-dash-clock-orbit-m">${c.mm}</text>
            </svg>`;
        case "digital":
        default:
            return `<div class="syfe-dash-clock-time" id="syfe-dash-clock-time">${esc(c.time)}</div>`;
    }
}

function clockCardHTML(): string {
    const cfg = loadDashClockCfg();
    const c = clockParts(cfg);
    const nextFace = DASH_CLOCK_FACES[(DASH_CLOCK_FACES.indexOf(cfg.face) + 1) % DASH_CLOCK_FACES.length];
    return `<div class="syfe-dash-clock syfe-dash-clock--${cfg.face}">
        <div class="syfe-dash-clock-tools">
            <button type="button" class="syfe-dash-clock-tool" data-dash-action="clock-face" title="切换表盘样式">表盘：${DASH_CLOCK_FACE_LABELS[nextFace]}</button>
            <button type="button" class="syfe-dash-clock-tool" data-dash-action="clock-hour12" title="切换 12/24 小时制">${cfg.hour12 ? "24 小时制" : "12 小时制"}</button>
            <button type="button" class="syfe-dash-clock-tool" data-dash-action="clock-seconds" title="显示或隐藏秒">${cfg.showSeconds ? "隐藏秒" : "显示秒"}</button>
            <button type="button" class="syfe-dash-clock-tool" data-dash-action="clock-settings" title="时钟设置">设置</button>
        </div>
        ${clockFaceHTML(cfg, c)}
        <div class="syfe-dash-clock-date" id="syfe-dash-clock-date"${cfg.dateMode === "none" ? ' style="display:none"' : ""}>${esc(formatDashClockDate(c.d, cfg))}</div>
        <div class="syfe-dash-clock-greet" id="syfe-dash-clock-greet"${cfg.showGreeting ? "" : ' style="display:none"'}>${esc(dashGreeting(c.h24, cfg))}</div>
    </div>`;
}

function setClockText(id: string, text: string): void {
    const el = document.getElementById(id);
    if (el && el.textContent !== text) el.textContent = text;
}

function updateClockFace(cfg: DashClockCfg, c: DashClockParts): void {
    switch (cfg.face) {
        case "digital":
            setClockText("syfe-dash-clock-time", c.time);
            break;
        case "analog":
            updateAnalogHands(c.h24, c.minute, c.second, cfg);
            break;
        case "stacked":
            setClockText("syfe-dash-clock-stack-h", c.hh);
            setClockText("syfe-dash-clock-stack-m", c.mm);
            if (cfg.showSeconds) setClockText("syfe-dash-clock-stack-s", c.ss);
            setClockText("syfe-dash-clock-stack-p", c.period);
            break;
        case "flip": {
            const setTile = (id: string, text: string) => {
                const el = document.getElementById(id);
                if (!el || el.textContent === text) return;
                const first = el.textContent === "";
                el.textContent = text;
                if (first) return;
                const tile = el.closest(".syfe-dash-clock-flip-tile") as HTMLElement | null;
                if (!tile) return;
                tile.classList.remove("is-turning");
                void tile.offsetWidth;
                tile.classList.add("is-turning");
            };
            setTile("syfe-dash-clock-flip-h", c.hh);
            setTile("syfe-dash-clock-flip-m", c.mm);
            if (cfg.showSeconds) setTile("syfe-dash-clock-flip-s", c.ss);
            const pEl = document.getElementById("syfe-dash-clock-flip-p");
            if (pEl) { pEl.textContent = c.period; pEl.style.display = c.period ? "" : "none"; }
            break;
        }
        case "ring": {
            const setRing = (id: string, fraction: number) => {
                const el = document.getElementById(id);
                if (!el) return;
                const pct = Math.round(fraction * 1000) / 10;
                el.setAttribute("stroke-dasharray", `${pct} ${100 - pct + 1}`);
                el.classList.toggle("is-empty", pct === 0);
            };
            setRing("syfe-dash-clock-ring-min", (c.minute + c.second / 60) / 60);
            setRing("syfe-dash-clock-ring-hour", ((c.h24 % 12) + c.minute / 60) / 12);
            if (cfg.showSeconds) setRing("syfe-dash-clock-ring-sec", c.second / 60);
            setClockText("syfe-dash-clock-ring-time", `${c.hh}:${c.mm}`);
            break;
        }
        case "shapes": {
            const text = `${c.hh}${c.mm}`;
            for (let i = 0; i < 4; i++) setClockText(`syfe-dash-clock-shape-${i}`, text.charAt(i));
            if (cfg.showSeconds) setClockText("syfe-dash-clock-shape-s", c.ss);
            const pEl = document.getElementById("syfe-dash-clock-shape-p");
            if (pEl) { pEl.textContent = c.period; pEl.style.display = c.period ? "" : "none"; }
            break;
        }
        case "orbit": {
            const minEl = document.getElementById("syfe-dash-clock-orbit-min");
            const secEl = document.getElementById("syfe-dash-clock-orbit-sec");
            if (minEl) minEl.setAttribute("transform", `rotate(${((c.minute + c.second / 60) * 6).toFixed(2)} 50 50)`);
            if (secEl) secEl.setAttribute("transform", `rotate(${(c.second * 6).toFixed(2)} 50 50)`);
            setClockText("syfe-dash-clock-orbit-p", c.period);
            setClockText("syfe-dash-clock-orbit-h", c.hh);
            setClockText("syfe-dash-clock-orbit-m", c.mm);
            break;
        }
    }
}

function ensureClockTicker(): void {
    if (clockTimer) return;
    clockTimer = window.setInterval(() => {
        const root = document.querySelector(".syfe-dash-clock");
        if (!root) {
            window.clearInterval(clockTimer);
            clockTimer = 0;
            return;
        }
        const cfg = loadDashClockCfg();
        const c = clockParts(cfg);
        updateClockFace(cfg, c);
        const dateEl = document.getElementById("syfe-dash-clock-date");
        if (dateEl) {
            const dateText = formatDashClockDate(c.d, cfg);
            if (dateText) dateEl.textContent = dateText;
            dateEl.style.display = dateText ? "" : "none";
        }
        const greetEl = document.getElementById("syfe-dash-clock-greet");
        if (greetEl) {
            const greetText = dashGreeting(c.h24, cfg);
            if (greetText) greetEl.textContent = greetText;
            greetEl.style.display = greetText ? "" : "none";
        }
    }, 1000);
}

function dashQueryStatusText(): string {
    if (dashQueryLoading) return "查询中…";
    const res = dashQueryResult;
    if (!res) return "输入 DQL 或 DataviewJS 查询，Ctrl+Enter 运行";
    if (res.error) return `查询失败：${res.error}`;
    if (res.lang === "js") {
        const logs = res.jsLogs?.length ? ` · ${res.jsLogs.length} 条日志` : "";
        return `JS 执行完成 · 扫描 ${res.scanned ?? 0} 篇${logs}`;
    }
    const shown = res.rows.length;
    const expanded = res.expandedFrom ? ` · 已代入变量：${res.expandedFrom}` : "";
    return `命中 ${res.matched} 条${shown < res.matched ? ` · 显示 ${shown} 条` : ""}${expanded}`;
}

function dashQueryRowsHTML(): string {
    const res = dashQueryResult;
    if (!res || res.error) return "";
    if (res.lang === "js") {
        const html = res.jsHtml && res.jsHtml.trim() ? res.jsHtml : `<div class="syfe-start__dash-empty">脚本没有输出</div>`;
        const logs = res.jsLogs?.length
            ? `<details class="syfe-dash-query-logs"><summary>控制台输出（${res.jsLogs.length}）</summary><pre>${esc(res.jsLogs.join("\n"))}</pre></details>`
            : "";
        return `<div class="syfe-dash-query-js">${html}</div>${logs}`;
    }
    if (!res.rows.length) return `<div class="syfe-start__dash-empty">没有匹配结果</div>`;
    const headers = res.headers.length ? res.headers : ["条目"];
    let colCount = headers.length;
    for (const row of res.rows) if (row.cells.length > colCount) colCount = row.cells.length;
    const stored = readDashQueryColWidths();
    const widths = stored && stored.length === colCount ? stored : null;
    const totalWidth = widths ? widths.reduce((sum, w) => sum + w, 0) : 0;
    const colgroup = widths ? `<colgroup>${widths.map(w => `<col style="width:${w}px">`).join("")}</colgroup>` : "";
    const head = Array.from({length: colCount}, (_, i) =>
        `<th><span class="syfe-dash-query-th-text">${esc(headers[i] || "")}</span><span class="syfe-dash-query-col-resizer" data-col-index="${i}" title="拖动调整列宽"></span></th>`).join("");
    const body = res.rows.map((row, index) => `<tr data-dash-action="dash-query-open" data-query-index="${index}" title="${esc(row.title || row.path)}">${
        Array.from({length: colCount}, (_, i) => `<td>${esc(row.cells[i] || "")}</td>`).join("")
    }</tr>`).join("");
    return `<div class="syfe-dash-query-tablewrap"><table class="syfe-dash-query-table${widths ? " is-manual" : ""}"${widths ? ` style="width:${totalWidth}px"` : ""}>${colgroup}<thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

function dashQueryCardHTML(): string {
    const status = esc(dashQueryStatusText());
    const lang = readDashQueryLang();
    const placeholder = esc(dashQueryPlaceholder(lang));
    return `<div class="syfe-dash-query" data-lang="${lang}">
        <div class="syfe-dash-query-bar">
            <select class="b3-select syfe-dash-query-lang" data-dash-query-lang title="查询语言">
                <option value="dql"${lang === "dql" ? " selected" : ""}>DQL</option>
                <option value="js"${lang === "js" ? " selected" : ""}>DataviewJS</option>
            </select>
            <textarea class="b3-text-field syfe-dash-query-input${lang === "js" ? " syfe-dash-query-input--js" : ""}" id="syfe-dash-query-input" data-dash-query-input rows="${lang === "js" ? 3 : 1}" placeholder="${placeholder}">${esc(readDashQueryText())}</textarea>
            <button type="button" class="b3-button b3-button--outline" data-dash-action="dash-query-run"${dashQueryLoading ? " disabled" : ""}>运行</button>
        </div>
        <div class="syfe-extra-search__vars syfe-dash-query-vars"${lang === "js" ? " hidden" : ""}>
            <span class="syfe-start__dash-time">保存查询变量（每次运行自动代入）</span>
            ${([["today", "今天"], ["yesterday", "昨天"], ["tomorrow", "明天"], ["now", "现在"]] as const).map(([key, label]) =>
                `<button type="button" class="syfe-extra-search__chip is-var" data-dash-action="dash-query-var" data-var="{{${key}}}" title="插入 {{${key}}}">${label}</button>`).join("")}
        </div>
        <div class="syfe-dash-query-status" id="syfe-dash-query-status">${status}</div>
        <div id="syfe-dash-query-result">${dashQueryRowsHTML()}</div>
    </div>`;
}

async function runDashboardQuery(plugin: any): Promise<void> {
    const inputs = Array.from(document.querySelectorAll("[data-dash-query-input]")) as HTMLTextAreaElement[];
    const activeInput = inputs.find(el => el === document.activeElement) || inputs[0] || null;
    const raw = activeInput?.value ?? readDashQueryText();
    writeDashQueryText(raw);
    const lang = readDashQueryLang();
    const query = lang === "js" ? raw.trim() : fillSearchQueryVariables(raw).trim();
    const expanded = lang === "dql" ? query : "";
    const setStatus = (text: string) => document.querySelectorAll('[id="syfe-dash-query-status"]').forEach(el => { el.textContent = text; });
    const setResult = (html: string) => document.querySelectorAll('[id="syfe-dash-query-result"]').forEach(el => { el.innerHTML = html; });
    const setRunDisabled = (disabled: boolean) => document.querySelectorAll('[data-dash-action="dash-query-run"]').forEach(el => {
        (el as HTMLButtonElement).disabled = disabled;
    });
    if (!query) {
        dashQueryResult = {query: "", lang, headers: [], rows: [], matched: 0, error: "请输入查询"};
        setStatus(dashQueryStatusText());
        setResult("");
        return;
    }
    dashQueryLoading = true;
    setRunDisabled(true);
    setStatus(lang === "js" ? "扫描 frontmatter…" : "查询中…");
    setResult("");
    try {
        if (lang === "js") {
            const scan = await scanPropertyNotesCached();
            setStatus("执行 DataviewJS…");
            const jsres = await runDataviewJs(query, scan, {timeoutMs: 8000});
            dashQueryResult = {
                query,
                lang: "js",
                headers: [],
                rows: [],
                matched: 0,
                error: "",
                jsHtml: jsres.html,
                jsLogs: jsres.logs,
                scanned: scan.scanned,
            };
        } else {
            if (typeof plugin?.runPropertyQuery !== "function") {
                dashQueryResult = {query, lang: "dql", expandedFrom: expanded !== raw.trim() ? expanded : undefined, headers: [], rows: [], matched: 0, error: "属性查询服务不可用"};
            } else {
                const result = await plugin.runPropertyQuery(query);
                const headers = Array.isArray(result?.headers) ? result.headers.map(String) : [];
                const rows = (Array.isArray(result?.rows) ? result.rows : []).map((row: any) => ({
                    cells: Array.isArray(row?.cells) ? row.cells.map(String) : [],
                    path: String(row?.note?.path || ""),
                    line: Number(row?.line) > 0 ? Number(row.line) : undefined,
                    title: String(row?.note?.title || ""),
                }));
                let colCount = headers.length || 1;
                for (const row of rows) colCount = Math.max(colCount, row.cells.length);
                const widths = readDashQueryColWidths();
                if (widths && widths.length !== colCount) saveDashQueryColWidths(null);
                dashQueryResult = {
                    query,
                    lang: "dql",
                    expandedFrom: expanded !== raw.trim() ? expanded : undefined,
                    headers,
                    rows,
                    matched: Number(result?.matched) || 0,
                    error: "",
                };
            }
        }
    } catch (e) {
        dashQueryResult = {query, lang, headers: [], rows: [], matched: 0, error: (e as Error)?.message || String(e)};
    } finally {
        dashQueryLoading = false;
        setRunDisabled(false);
        setStatus(dashQueryStatusText());
        setResult(dashQueryRowsHTML());
    }
}

function randomCardHTML(doc: {id: string; title: string; hpath: string} | null): string {
    if (!doc) return `<div class="syfe-start__dash-empty">正在挑选…</div>`;
    return `<div class="syfe-start__dash-random">
        <div class="syfe-start__dash-random-title" data-dash-doc="${esc(doc.id)}" title="${esc(doc.hpath)}">${esc(doc.title || doc.hpath || doc.id)}</div>
        <div class="syfe-start__dash-random-path">${esc(doc.hpath || "")}</div>
        <div class="syfe-start__dash-random-actions">
            <button class="b3-button b3-button--text" data-dash-action="random-refresh">换一篇</button>
            <button class="b3-button b3-button--text" data-dash-action="random-open"${doc.id ? "" : " disabled"}>打开</button>
        </div>
    </div>`;
}

async function refreshRandomDoc(): Promise<void> {
    try {
        const rows = await querySQL("SELECT id, content, hpath FROM blocks WHERE type = 'd' ORDER BY RANDOM() LIMIT 1");
        const row = Array.isArray(rows) ? rows[0] : null;
        randomDoc = row?.id ? {
            id: String(row.id || ""),
            title: String(row.content || ""),
            hpath: String(row.hpath || ""),
        } : null;
    } catch {
        randomDoc = null;
    }
    const el = document.getElementById("syfe-dash-random");
    if (el) el.innerHTML = randomCardHTML(randomDoc);
}

function tagCloudHTML(stats: DashStats | null): string {
    if (!stats) return `<div class="syfe-start__dash-empty">统计中…</div>`;
    if (!stats.topTags.length) return `<div class="syfe-start__dash-empty">还没有原生标签（文档里写 #标签# 即可出现）</div>`;
    return `<div class="syfe-start__dash-tags">${stats.topTags.map(tag => {
        const size = 12 + Math.max(0, Math.min(5, Math.round(Math.log2(tag.count + 1) * 1.5)));
        const shortName = tag.name.length > 18 ? `${tag.name.slice(0, 18)}…` : tag.name;
        const title = tag.name.length > 18 ? tag.name : `${tag.docCount} 篇文档 · ${tag.count} 次`;
        return `<button class="syfe-start__dash-tag" data-dash-action="tag-center" style="font-size:${size}px" title="${esc(title)}">#${esc(shortName)}<span>${tag.count}</span></button>`;
    }).join("")}</div>`;
}

function statCell(id: string, label: string, value: number | null): string {
    return `<div class="syfe-start__dash-stat">
        <span class="syfe-start__dash-num" id="${id}">${value === null ? "…" : value}</span>
        <span class="syfe-start__dash-label">${esc(label)}</span>
    </div>`;
}

function recentRows(stats: DashStats | null): string {
    if (!stats) return `<div class="syfe-start__dash-empty">统计中…</div>`;
    if (!stats.recent.length) return `<div class="syfe-start__dash-empty">还没有文档</div>`;
    return stats.recent.map(d => `<div class="syfe-start__dash-row" data-dash-doc="${esc(d.id)}" title="${esc(d.hpath)}">
        <span class="syfe-start__dash-doc">${esc(d.title || d.hpath || d.id)}</span>
        <span class="syfe-start__dash-time">${esc(shortTime(d.updated))}</span>
    </div>`).join("");
}

function dayStampOf(d: Date): string {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}`;
}

function heatmapHTML(stats: DashStats | null): string {
    if (!stats) return `<div class="syfe-start__dash-empty">统计中…</div>`;
    const counts = new Map(stats.activity.map(a => [a.day, a.count]));
    const today = new Date();
    const end = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const start = new Date(end);
    start.setDate(start.getDate() - 364);
    // 从周一开始，列才是完整的“周”（约 53 列，覆盖近一年，可横向滚动）
    const dow = (start.getDay() + 6) % 7;
    start.setDate(start.getDate() - dow);
    const cells: string[] = [];
    const cursor = new Date(start);
    while (cursor <= end) {
        const key = `${cursor.getFullYear()}${String(cursor.getMonth() + 1).padStart(2, "0")}${String(cursor.getDate()).padStart(2, "0")}`;
        const count = counts.get(key) || 0;
        const level = count === 0 ? 0 : count <= 1 ? 1 : count <= 3 ? 2 : 3;
        cells.push(`<span class="syfe-start__heat syfe-start__heat--${level}" title="${key.slice(0, 4)}-${key.slice(4, 6)}-${key.slice(6, 8)} · ${count} 篇"></span>`);
        cursor.setDate(cursor.getDate() + 1);
    }
    return `<div class="syfe-start__heatmap">${cells.join("")}</div>
        <div class="syfe-start__heat-legend"><span>少</span><i class="syfe-start__heat syfe-start__heat--0"></i><i class="syfe-start__heat syfe-start__heat--1"></i><i class="syfe-start__heat syfe-start__heat--2"></i><i class="syfe-start__heat syfe-start__heat--3"></i><span>多</span></div>`;
}

function blockStatsHTML(stats: DashStats | null): string {
    if (!stats) return `<div class="syfe-start__dash-empty">统计中…</div>`;
    const b = stats.blocksByType;
    const cells: Array<[string, string, number]> = [
        ["paragraph", "段落", b.p || 0],
        ["heading", "标题", b.h || 0],
        ["listItem", "列表项", b.i || 0],
        ["code", "代码块", b.c || 0],
        ["table", "表格", b.t || 0],
        ["monthNew", "本月新建", stats.monthNew],
    ];
    return `<div class="syfe-start__dash-stats syfe-start__dash-stats--grid">${cells.map(([key, label, value]) =>
        `<div class="syfe-start__dash-stat"><span class="syfe-start__dash-num syfe-start__dash-num--sm" id="syfe-dash-block-${key}">${value}</span><span class="syfe-start__dash-label">${esc(label)}</span></div>`
    ).join("")}</div>`;
}

function weekStatsHTML(stats: DashStats | null): string {
    if (!stats) return `<div class="syfe-start__dash-empty">统计中…</div>`;
    const cells: Array<[string, string, string]> = [
        ["weekNew", "本周新建", String(stats.weekNew)],
        ["weekUpdated", "本周更新", String(stats.weekUpdated)],
        ["monthActiveDays", "本月活跃天数", String(stats.monthActiveDays)],
        ["totalChars", "全库字符", stats.totalChars >= 10000 ? `${(stats.totalChars / 10000).toFixed(1)} 万` : String(stats.totalChars)],
    ];
    return `<div class="syfe-start__dash-stats syfe-start__dash-stats--grid syfe-start__dash-stats--week">${cells.map(([key, label, value]) =>
        `<div class="syfe-start__dash-stat"><span class="syfe-start__dash-num syfe-start__dash-num--sm" id="syfe-dash-week-${key}">${esc(value)}</span><span class="syfe-start__dash-label">${esc(label)}</span></div>`
    ).join("")}</div>`;
}

function dailyLogCardHTML(entries: DailyLogEntry[], summary: DailyLogSummary, streak: number): string {
    const today = todayKeyOf();
    const todayEntry = entries.find(e => e.date === today);
    const avgWeight = summary.avgWeight === null ? "—" : `${summary.avgWeight} kg`;
    const todayMood = checkinOption("mood", todayEntry?.mood);
    const head = todayEntry
        ? `今天已记录${todayMood ? ` · ${todayMood.emoji} ${todayMood.label}` : ""}${todayEntry.weight !== undefined ? ` · ${todayEntry.weight} kg` : ""}`
        : "今天还没记录";
    return `<div class="syfe-start__dlog">
        <div class="syfe-start__dlog-head"><strong>${head}</strong><span>连续 ${streak} 天</span></div>
        <div class="syfe-start__dlog-row">近 7 天 · 平均体重 ${avgWeight} · 平均睡眠 ${summary.avgSleepHours === null ? "—" : `${summary.avgSleepHours} h`} · 平均心情 ${summary.moodAvg === null ? "—" : `${summary.moodAvg}/5`}</div>
        <div class="syfe-start__dlog-row">运动 ${summary.totalExerciseMin} 分钟 · 学习 ${summary.totalStudyMin} 分钟 · 支出 ¥${summary.totalExpense} · 饮水 ${summary.totalWaterMl} ml</div>
    </div>`;
}

function taskCardHTML(): string {
    const cfgs = loadTaskFieldCfg();
    const bar = `<div class="syfe-dash-taskbar">
        <span class="syfe-dash-taskbar__label">${cfgs.length ? cfgs.map(c => esc(c.label || c.key)).join(" · ") : "自定义任务字段（未配置）"}</span>
        <button type="button" class="b3-button b3-button--text" data-dash-action="task-fields-config" title="配置自定义任务字段：映射 frontmatter 字段并以 chip / dot / text / 整行底色 / 发光显示">⚙ 任务字段</button>
    </div>`;
    if (!taskRows) {
        if (taskError) return bar + `<div class="syfe-start__dash-empty">${esc(taskError)}</div>`;
        return bar + `<div class="syfe-start__dash-empty">扫描中…</div>`;
    }
    if (!taskRows.length) return bar + `<div class="syfe-start__dash-empty">没有未完成任务</div>`;
    return bar + taskRows.slice(0, 5).map((row, idx) => {
        const chips: string[] = [];
        let rowStyle = "";
        let rowCls = "";
        for (const cfg of cfgs) {
            const raw = (row.fields || {})[cfg.key] || "";
            if (!raw.trim()) continue;
            const {label, color} = taskFieldColorFor(cfg, raw);
            if (cfg.style === "tint" && !rowStyle.includes("--dtf-tint")) {
                rowStyle += `--dtf-tint:${color};`;
                rowCls += " has-dtf-tint";
            }
            if (cfg.style === "glow" && !rowStyle.includes("--dtf-glow")) {
                rowStyle += `--dtf-glow:${color};`;
                rowCls += " has-dtf-glow";
            }
            const text = cfg.style === "dot" ? `${esc(label)}` : `${esc(cfg.label)}: ${esc(label)}`;
            chips.push(`<button type="button" class="syfe-dtf syfe-dtf--${cfg.style}" style="--dtf-color:${esc(color)}"
                data-dash-action="task-field-edit" data-task-idx="${idx}" data-field-key="${esc(cfg.key)}"
                title="${esc(cfg.label)}（${esc(cfg.key)}）= ${esc(raw)} · 点击修改">${cfg.style === "dot" ? `<i class="syfe-dtf-dot"></i>` : ""}${text}</button>`);
        }
        return `<div class="syfe-start__dash-row syfe-start__dash-task${rowCls}"
            data-dash-task-path="${esc(row.path)}" data-dash-task-line="${row.line}" title="${esc(row.text)}"${rowStyle ? ` style="${rowStyle}"` : ""}>
            <span class="syfe-start__dash-doc">${esc(row.text)}</span>
            <span class="syfe-start__dash-time">${esc(row.due || "无日期")}</span>
            ${chips.length ? `<span class="syfe-dash-task-fields">${chips.join("")}</span>` : ""}
        </div>`;
    }).join("");
}

function countdownCardHTML(): string {
    try {
        const infos = getCountdowns()
            .map(cd => countdownInfo(cd))
            .sort((a, b) => {
                if (a.cd.pinned !== b.cd.pinned) return a.cd.pinned ? -1 : 1;
                return a.sortKey - b.sortKey;
            });
        if (!infos.length) {
            return `<div class="syfe-start__dash-empty">还没有倒数日，可在「习惯与目标 → 倒数日」添加</div>`;
        }
        return infos.slice(0, 5).map(info => {
            const cd = info.cd;
            const days = Math.abs(info.days);
            const head = cd.kind === "until"
                ? (info.passed ? `已过 ${days} 天` : days === 0 ? "就是今天" : `还剩 ${days} 天`)
                : (info.passed ? `已经 ${days} 天` : days === 0 ? "从今天开始" : `还要 ${days} 天`);
            return `<div class="syfe-start__dash-row syfe-start__dash-cd" data-dash-action="open-countdown" title="${esc(cd.note || cd.title)}">
                <span class="syfe-start__dash-doc">${esc(cd.icon || "📅")} ${esc(cd.title)}</span>
                <span class="syfe-start__dash-time">${esc(head)}</span>
            </div>`;
        }).join("");
    } catch {
        return `<div class="syfe-start__dash-empty">倒数日读取失败</div>`;
    }
}

async function loadDashboardTasks(plugin: any): Promise<void> {
    if (!plugin?.runPropertyQuery || taskLoading) return;
    if (taskRows && Date.now() - taskLoadedAt < TASK_TTL) return;
    taskLoading = true;
    taskError = "";
    document.querySelectorAll<HTMLElement>('[id="syfe-dash-tasks"]').forEach(el => { el.innerHTML = taskCardHTML(); });
    try {
        const extraKeys = loadTaskFieldCfg().map(c => c.key).filter(k => k !== "text" && k !== "due" && k !== "completed");
        const query = `TASK text, due, completed${extraKeys.length ? ", " + extraKeys.join(", ") : ""} WHERE !completed SORT due ASC LIMIT 5`;
        const result = await plugin.runPropertyQuery(query);
        taskRows = (result?.rows || []).map((row: any) => {
            const fields: Record<string, string> = {};
            for (let i = 0; i < extraKeys.length; i++) fields[extraKeys[i]] = String(row.cells?.[3 + i] || "");
            return {
                text: String(row.cells?.[0] || ""),
                due: String(row.cells?.[1] || ""),
                completed: String(row.cells?.[2] || ""),
                path: String(row.note?.path || ""),
                line: Number(row.line) || 0,
                fields,
            };
        }).filter((row: DashTaskRow) => row.text && row.path);
        taskLoadedAt = Date.now();
    } catch (e) {
        taskError = `任务扫描失败：${(e as Error)?.message || e}`;
    } finally {
        taskLoading = false;
        document.querySelectorAll<HTMLElement>('[id="syfe-dash-tasks"]').forEach(el => { el.innerHTML = taskCardHTML(); });
    }
}

const DASH_LAYOUT_STORAGE = "syfe-dashboard-layout-v1";
const DASH_FREE_STORAGE = "syfe-dashboard-free-v1";
const DASH_PANELS_STORAGE = "syfe-dashboard-panels-v1";
const DASH_DEVICE_REMEMBER_LS = "syfe-dash-device-remember-v1";
const DASH_DEVICE_ACTIVE_LS = "syfe-dash-device-active-id-v1";
const DASH_DEVICE_VIEWS_LS = "syfe-dash-device-card-views-v1";
const FAV_VIEW_LS = "syfe-dash-favorites-view-v1";
let dashRenderedPanelId = "";
const dashScrollMemory: Record<string, number> = {};

function dashDeviceRememberEnabled(): boolean {
    try {
        return localStorage.getItem(DASH_DEVICE_REMEMBER_LS) === "1";
    } catch {
        return false;
    }
}

function loadDashDeviceCardViews(): Record<string, string> {
    try {
        const raw = JSON.parse(localStorage.getItem(DASH_DEVICE_VIEWS_LS) || "{}");
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
        const out: Record<string, string> = {};
        for (const k of Object.keys(raw)) {
            if (typeof raw[k] === "string" && raw[k]) out[k] = raw[k];
        }
        return out;
    } catch {
        return {};
    }
}

function saveDashDeviceCardViews(map: Record<string, string>): void {
    try {
        if (Object.keys(map).length) localStorage.setItem(DASH_DEVICE_VIEWS_LS, JSON.stringify(map));
        else localStorage.removeItem(DASH_DEVICE_VIEWS_LS);
    } catch { /* ignore */ }
}

function setDashDeviceRemember(enabled: boolean): void {
    try {
        if (enabled) {
            localStorage.setItem(DASH_DEVICE_REMEMBER_LS, "1");
            const id = activeDashPanel().id;
            if (id) localStorage.setItem(DASH_DEVICE_ACTIVE_LS, id);
        } else {
            localStorage.removeItem(DASH_DEVICE_REMEMBER_LS);
            localStorage.removeItem(DASH_DEVICE_ACTIVE_LS);
            localStorage.removeItem(DASH_DEVICE_VIEWS_LS);
        }
    } catch { /* ignore */ }
}
const DASH_GLOBAL_SEARCH_LS = "syfe-dashboard-global-search-v1";
const DASH_MOBILE_SETTINGS_LS = "syfe-dashboard-mobile-v1";

interface DashMobileSettings {
    /** auto: 桌面完整 / 移动端均衡；也可强制 full / balanced / lite */
    perf: "auto" | "full" | "balanced" | "lite";
    /** 窄屏 / 移动端全宽搜索（搜索框独占一行，自定义按钮缩为图标） */
    fullSearch: boolean;
    /** 移动端搜索模式：只保留搜索区，隐藏下方仪表盘内容 */
    searchOnly: boolean;
}

function normalizeDashMobileSettings(raw: any): DashMobileSettings {
    const perf = raw?.perf === "full" || raw?.perf === "balanced" || raw?.perf === "lite" ? raw.perf : "auto";
    return {
        perf,
        fullSearch: raw?.fullSearch !== false,
        searchOnly: raw?.searchOnly === true,
    };
}

export function loadDashMobileSettings(): DashMobileSettings {
    try {
        return normalizeDashMobileSettings(JSON.parse(localStorage.getItem(DASH_MOBILE_SETTINGS_LS) || "null"));
    } catch {
        return normalizeDashMobileSettings(null);
    }
}

export function saveDashMobileSettings(next: Partial<DashMobileSettings>): DashMobileSettings {
    const merged = normalizeDashMobileSettings({...loadDashMobileSettings(), ...next});
    try {
        localStorage.setItem(DASH_MOBILE_SETTINGS_LS, JSON.stringify(merged));
    } catch { /* ignore */ }
    try {
        window.dispatchEvent(new CustomEvent(DASH_PANELS_CHANGED_EVENT));
    } catch { /* ignore */ }
    return merged;
}

export function loadDashGlobalSearchDefault(): "show" | "hide" {
    try {
        return localStorage.getItem(DASH_GLOBAL_SEARCH_LS) === "hide" ? "hide" : "show";
    } catch {
        return "show";
    }
}

export function saveDashGlobalSearchDefault(value: "show" | "hide"): void {
    try {
        if (value === "hide") localStorage.setItem(DASH_GLOBAL_SEARCH_LS, "hide");
        else localStorage.removeItem(DASH_GLOBAL_SEARCH_LS);
    } catch { /* ignore */ }
    try {
        window.dispatchEvent(new CustomEvent(DASH_PANELS_CHANGED_EVENT));
    } catch { /* ignore */ }
}

interface DashPanelAppearance {
    bgMode: "none" | "color" | "image" | "url" | "wallpaper" | "sky";
    bgColor: string;
    bgUrl: string;
    bgOpacity: number;
    bgBlur: number;
    bannerMode: boolean;
    bannerHeight: number;
    wallpaperStyle: "classic" | "expressive" | "cabin" | "harbour";
    design: "classic" | "expressive" | "terminal";
    accent: string;
    terminalScheme: "green" | "amber" | "cyan" | "magenta" | "theme";
    title: string;
    titleIcon: string;
    compact: boolean;
    /** 间距档位：roomy 宽松 / compact 紧凑 / flush 贴边（去左右与底部留白） */
    density: "roomy" | "compact" | "flush";
    skyStyle: "live" | "dawn" | "day" | "dusk" | "night" | "rain" | "snow" | "fog" | "storm";
    cardOpacity: number;
    cardBlur: number;
    cardRadius: number;
    /** 顶部横幅下缘渐隐到页面 */
    bannerFade: boolean;
    /** 顶部横幅横向铺满视口（edge-to-edge） */
    bannerFullWidth: boolean;
    /** 动态天空缓慢漂移 */
    skyDrift: boolean;
    /** 锁在一屏内，卡片内部滚动 */
    fitPage: boolean;
    /** 窄于阈值时重排为单列 */
    mobileStack: boolean;
    /** 窄屏阈值（面板实测宽度，px） */
    narrowBelow: number;
    /** 本面板搜索区显示（inherit 跟随默认显示） */
    searchVisible: "inherit" | "show" | "hide";
    /** 面板网格列数（1-4，默认 2） */
    columns: number;
    /** 卡片间距 px（6-32） */
    gap: number;
    /** 面板内容最大宽度 px（0=不限） */
    maxWidth: number;
    /** 搜索框占位文字（留空默认） */
    searchPlaceholder: string;
    /** 搜索框旁自定义按钮文字 / URL 模板（{q} 为关键词） */
    searchCustomBtnLabel: string;
    searchCustomBtnUrl: string;
    /** 是否显示文件类型筛选芯片 */
    searchChips: boolean;
    /** 网格行高下限 px（0=自动） */
    rowHeight: number;
    /** 面板切换器与布局工具栏悬浮时才显示 */
    chromeHover: boolean;
    /** 终端设计下的纯文本界面观感：等宽字符 / 方框边框 / 表格 / 去图像与模糊 */
    terminalText: boolean;
}
const DEFAULT_DASH_APPEARANCE: DashPanelAppearance = {
    bgMode: "none", bgColor: "#1f2937", bgUrl: "", bgOpacity: 0.35, bgBlur: 0,
    bannerMode: false, bannerHeight: 180, wallpaperStyle: "classic",
    design: "classic", accent: "#4c8bff", terminalScheme: "green", title: "", titleIcon: "", compact: false, density: "roomy",
    skyStyle: "live", cardOpacity: 1, cardBlur: 0, cardRadius: 8,
    bannerFade: true, bannerFullWidth: false, skyDrift: true, fitPage: false, mobileStack: true, narrowBelow: 700,
    searchVisible: "inherit", columns: 2, gap: 10, maxWidth: 0, searchPlaceholder: "", searchCustomBtnLabel: "", searchCustomBtnUrl: "", searchChips: true,
    rowHeight: 0, chromeHover: false, terminalText: false,
};

function normalizeDashAppearance(raw: any): DashPanelAppearance {
    const modes: DashPanelAppearance["bgMode"][] = ["none", "color", "image", "url", "wallpaper", "sky"];
    const styles: DashPanelAppearance["wallpaperStyle"][] = ["classic", "expressive", "cabin", "harbour"];
    const designs: DashPanelAppearance["design"][] = ["classic", "expressive", "terminal"];
    const schemes: DashPanelAppearance["terminalScheme"][] = ["green", "amber", "cyan", "magenta", "theme"];
    const skies: DashPanelAppearance["skyStyle"][] = ["live", "dawn", "day", "dusk", "night", "rain", "snow", "fog", "storm"];
    const num = (v: any, fallback: number, min: number, max: number) => {
        const n = Number(v);
        return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
    };
    const density: DashPanelAppearance["density"] = raw?.density === "flush" || raw?.density === "compact"
        ? raw.density
        : raw?.compact === true ? "compact" : "roomy";
    return {
        bgMode: modes.includes(raw?.bgMode) ? raw.bgMode : "none",
        bgColor: typeof raw?.bgColor === "string" && /^#[0-9a-fA-F]{3,8}$/.test(raw.bgColor) ? raw.bgColor : DEFAULT_DASH_APPEARANCE.bgColor,
        bgUrl: typeof raw?.bgUrl === "string" ? raw.bgUrl.slice(0, 2000) : "",
        bgOpacity: num(raw?.bgOpacity, DEFAULT_DASH_APPEARANCE.bgOpacity, 0, 1),
        bgBlur: num(raw?.bgBlur, DEFAULT_DASH_APPEARANCE.bgBlur, 0, 30),
        bannerMode: raw?.bannerMode === true,
        bannerHeight: num(raw?.bannerHeight, DEFAULT_DASH_APPEARANCE.bannerHeight, 60, 520),
        wallpaperStyle: styles.includes(raw?.wallpaperStyle) ? raw.wallpaperStyle : "classic",
        design: designs.includes(raw?.design) ? raw.design : "classic",
        accent: typeof raw?.accent === "string" && /^#[0-9a-fA-F]{3,8}$/.test(raw.accent) ? raw.accent : DEFAULT_DASH_APPEARANCE.accent,
        terminalScheme: schemes.includes(raw?.terminalScheme) ? raw.terminalScheme : "green",
        title: typeof raw?.title === "string" ? raw.title.slice(0, 40) : "",
        titleIcon: typeof raw?.titleIcon === "string" ? raw.titleIcon.slice(0, 300) : "",
        compact: density === "compact",
        density,
        skyStyle: skies.includes(raw?.skyStyle) ? raw.skyStyle : "live",
        cardOpacity: num(raw?.cardOpacity, DEFAULT_DASH_APPEARANCE.cardOpacity, 0.3, 1),
        cardBlur: num(raw?.cardBlur, DEFAULT_DASH_APPEARANCE.cardBlur, 0, 24),
        cardRadius: num(raw?.cardRadius, DEFAULT_DASH_APPEARANCE.cardRadius, 0, 28),
        bannerFade: raw?.bannerFade !== false,
        bannerFullWidth: raw?.bannerFullWidth === true,
        skyDrift: raw?.skyDrift !== false,
        fitPage: raw?.fitPage === true,
        mobileStack: raw?.mobileStack !== false,
        narrowBelow: Math.round(num(raw?.narrowBelow, DEFAULT_DASH_APPEARANCE.narrowBelow, 320, 1400)),
        searchVisible: raw?.searchVisible === "show" || raw?.searchVisible === "hide" ? raw.searchVisible : "inherit",
        columns: Math.round(num(raw?.columns, DEFAULT_DASH_APPEARANCE.columns, 1, 4)),
        gap: Math.round(num(raw?.gap, DEFAULT_DASH_APPEARANCE.gap, 6, 32)),
        maxWidth: Math.round(num(raw?.maxWidth, DEFAULT_DASH_APPEARANCE.maxWidth, 0, 2400)),
        searchPlaceholder: typeof raw?.searchPlaceholder === "string" ? raw.searchPlaceholder.slice(0, 80) : "",
        searchCustomBtnLabel: typeof raw?.searchCustomBtnLabel === "string" ? raw.searchCustomBtnLabel.slice(0, 24) : "",
        searchCustomBtnUrl: typeof raw?.searchCustomBtnUrl === "string" ? raw.searchCustomBtnUrl.slice(0, 500) : "",
        searchChips: raw?.searchChips !== false,
        rowHeight: Math.round(num(raw?.rowHeight, DEFAULT_DASH_APPEARANCE.rowHeight, 0, 800)),
        chromeHover: raw?.chromeHover === true,
        terminalText: raw?.terminalText === true,
    };
}

function resolveDashBgImage(raw: string): string {
    const url = raw.trim();
    if (!url) return "";
    if (isRemoteHttpUrl(url) && isExternalCallsDisabled()) return "";
    if (/^(https?:|data:|blob:|file:)/i.test(url)) return url;
    let p = url.replace(/\\/g, "/").replace(/^\/+/, "");
    if (p.startsWith("data/")) p = p.slice(5);
    return `${window.location.origin}/${p.split("/").map(segment => encodeURIComponent(segment)).join("/")}`;
}

/** 内置 Lucide 风格线性图标（可搜索选择，titleIcon 里存 lucide:<name>）。 */
const DASH_LUCIDE_ICONS: Record<string, string> = {
    home: '<path d="M3 11l9-8 9 8"/><path d="M5 10v10h14V10"/>',
    star: '<polygon points="12 2 15 9 22 9.3 16.5 14 18.4 21 12 17 5.6 21 7.5 14 2 9.3 9 9"/>',
    heart: '<path d="M20.8 4.6a5.5 5.5 0 0 0-7.8 0L12 5.6l-1-1a5.5 5.5 0 0 0-7.8 7.8L12 21l8.8-8.6a5.5 5.5 0 0 0 0-7.8z"/>',
    calendar: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.9 4.9l2.1 2.1M17 17l2.1 2.1M2 12h3M19 12h3M4.9 19.1L7 17M17 7l2.1-2.1"/>',
    folder: '<path d="M3 6a2 2 0 0 1 2-2h5l2 2h7a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    file: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>',
    book: '<path d="M4 19.5A2.5 2.5 0 0 1 6.5 17H20V3H6.5A2.5 2.5 0 0 0 4 5.5z"/><path d="M4 19.5V21h16v-4"/>',
    bookmark: '<path d="M6 3h12v18l-6-4-6 4z"/>',
    check: '<path d="M20 6L9 17l-5-5"/>',
    bell: '<path d="M18 8a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9"/><path d="M10 21h4"/>',
    sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>',
    moon: '<path d="M21 12.8A8.5 8.5 0 1 1 11.2 3a6.5 6.5 0 0 0 9.8 9.8z"/>',
    cloud: '<path d="M18 18H6a4 4 0 0 1-.5-8A6 6 0 0 1 17 9.5 4.2 4.2 0 0 1 18 18z"/>',
    chart: '<path d="M3 3v18h18"/><path d="M7 15l4-5 4 3 5-7"/>',
    mail: '<rect x="2" y="4" width="20" height="16" rx="2"/><path d="M2 7l10 7 10-7"/>',
    link: '<path d="M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1"/><path d="M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1"/>',
    globe: '<circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3a14 14 0 0 1 0 18M12 3a14 14 0 0 0 0 18"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
    lock: '<rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
    tag: '<path d="M20 13l-7 7-9-9V4h7z"/><circle cx="8" cy="8" r="1.5"/>',
    flag: '<path d="M4 22V4M4 4h14l-3 4 3 4H4"/>',
    zap: '<path d="M13 2L4 14h7l-1 8 9-12h-7z"/>',
    gift: '<rect x="3" y="8" width="18" height="4"/><path d="M5 12v9h14v-9M12 8v13M12 8C10 3 6 4 7 7c.5 1 2 1 5 1zM12 8c2-5 6-4 5-1-.5 1-2 1-5 1z"/>',
    coffee: '<path d="M4 8h13v7a5 5 0 0 1-5 5H9a5 5 0 0 1-5-5z"/><path d="M17 9h2a3 3 0 0 1 0 6h-2M7 2v3M11 2v3M15 2v3"/>',
    music: '<path d="M9 18V5l10-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="16" cy="16" r="3"/>',
    camera: '<path d="M4 7h3l2-3h6l2 3h3a1 1 0 0 1 1 1v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V8a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="4"/>',
    image: '<rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="8.5" cy="9" r="2"/><path d="M21 16l-5-5L5 20"/>',
    map: '<path d="M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2z"/><path d="M9 4v14M15 6v14"/>',
    compass: '<circle cx="12" cy="12" r="9"/><polygon points="15 9 13 13 9 15 11 11"/>',
    wrench: '<path d="M14 6a4 4 0 0 0-5 5L3 17l4 4 6-6a4 4 0 0 0 5-5l-3 3-3-3z"/>',
    code: '<path d="M8 6l-6 6 6 6M16 6l6 6-6 6M13 4l-2 16"/>',
    terminal: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M7 9l3 3-3 3M12 15h5"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 14h10l1-14M10 11v6M14 11v6"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    edit: '<path d="M12 20h9"/><path d="M16 4l4 4L8 20H4v-4z"/>',
    eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
    download: '<path d="M12 3v12M7 10l5 5 5-5M4 21h16"/>',
    upload: '<path d="M12 15V3M7 8l5-5 5 5M4 21h16"/>',
    refresh: '<path d="M21 12a9 9 0 0 1-15.5 6.3L3 16M3 12a9 9 0 0 1 15.5-6.3L21 8"/><path d="M21 3v5h-5M3 21v-5h5"/>',
    filter: '<path d="M3 4h18l-7 8v6l-4 2v-8z"/>',
    list: '<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>',
    grid: '<rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/>',
    activity: '<path d="M3 12h4l3-8 4 16 3-8h4"/>',
    target: '<circle cx="12" cy="12" r="9"/><circle cx="12" cy="12" r="5"/><circle cx="12" cy="12" r="1"/>',
    award: '<circle cx="12" cy="8" r="6"/><path d="M8 13l-2 8 6-3 6 3-2-8"/>',
    layers: '<path d="M12 2l9 5-9 5-9-5z"/><path d="M3 12l9 5 9-5M3 17l9 5 9-5"/>',
    database: '<ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v7c0 1.7 3.6 3 8 3s8-1.3 8-3V5M4 12v7c0 1.7 3.6 3 8 3s8-1.3 8-3v-7"/>',
    message: '<path d="M21 12a8 8 0 0 1-11.7 7.1L3 21l1.9-6.3A8 8 0 1 1 21 12z"/>',
};

function lucideIconSVG(name: string): string | null {
    const inner = DASH_LUCIDE_ICONS[String(name || "").toLowerCase()];
    if (!inner) return null;
    return `<svg class="syfe-dash-title-icon is-lucide" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${inner}</svg>`;
}

function openLucideIconPicker(onPick: (value: string) => void): void {
    const names = Object.keys(DASH_LUCIDE_ICONS);
    const dlg = new Dialog({
        title: "选择图标（Lucide 风格）",
        width: "540px",
        content: `<div class="b3-dialog__content syfe-icon-picker">
            <input class="b3-text-field syfe-icon-picker__search" id="syfe-icon-search" placeholder="搜索图标名，例如 home / calendar / chart" autocomplete="off">
            <div class="syfe-icon-picker__grid" id="syfe-icon-grid"></div>
            <div class="syfe-icon-picker__actions">
                <button type="button" class="b3-button b3-button--outline" id="syfe-icon-clear">清空图标</button>
                <button type="button" class="b3-button b3-button--cancel" id="syfe-icon-close">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const grid = root.querySelector("#syfe-icon-grid") as HTMLElement;
    const search = root.querySelector("#syfe-icon-search") as HTMLInputElement;
    const render = () => {
        const q = search.value.trim().toLowerCase();
        const list = q ? names.filter(n => n.includes(q)) : names;
        grid.innerHTML = list.length
            ? list.map(n => `<button type="button" class="syfe-icon-picker__item" data-icon-name="${n}" title="${n}">${lucideIconSVG(n) || ""}<span>${n}</span></button>`).join("")
            : `<div class="syfe-icon-picker__empty">没有匹配的图标</div>`;
    };
    render();
    search.focus();
    search.addEventListener("input", render);
    grid.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-icon-name]") as HTMLElement | null;
        if (!btn) return;
        onPick(`lucide:${btn.dataset.iconName || ""}`);
        dlg.destroy();
    });
    root.querySelector("#syfe-icon-clear")?.addEventListener("click", () => {
        onPick("");
        dlg.destroy();
    });
    root.querySelector("#syfe-icon-close")?.addEventListener("click", () => dlg.destroy());
}

function resolveDashSkyStyle(style: DashPanelAppearance["skyStyle"]): string {
    if (style !== "live") return style;
    try {
        const raw = localStorage.getItem("syfe-extra-weather-cache-v1");
        const cache = raw ? JSON.parse(raw) : null;
        const cur = cache?.data?.current || {};
        const code = Number(cur.weather_code);
        const hour = new Date().getHours();
        const isDay = cur.is_day !== undefined ? Number(cur.is_day) === 1 : (hour >= 6 && hour < 18);
        if (Number.isFinite(code)) {
            if (code >= 95) return "storm";
            if (code >= 71 && code <= 77) return "snow";
            if ((code >= 51 && code <= 67) || (code >= 80 && code <= 82)) return "rain";
            if (code === 45 || code === 48) return "fog";
        }
        if (!isDay) return "night";
        if (hour < 8) return "dawn";
        if (hour >= 17 && hour < 20) return "dusk";
        return "day";
    } catch {
        return "day";
    }
}

function dashBgVideoURL(url: string): boolean {
    return /^data:video\//i.test(url) || /\.(mp4|webm|ogv|mov|m4v)(?:[?#]|$)/i.test(url);
}

function dashBgLayerHTML(ap: DashPanelAppearance): string {
    if (ap.bgMode === "none") return "";
    let cls = "";
    let css = "";
    if (ap.bgMode === "color") {
        css = `background:${ap.bgColor};`;
    } else if (ap.bgMode === "wallpaper") {
        cls = `is-wallpaper is-${ap.wallpaperStyle}`;
    } else if (ap.bgMode === "sky") {
        cls = `is-sky is-sky-${resolveDashSkyStyle(ap.skyStyle)}`;
    } else {
        const url = resolveDashBgImage(ap.bgUrl).replace(/["\\\n\r]/g, "");
        if (!url) return "";
        const blur = ap.bgBlur > 0 ? `filter:blur(${ap.bgBlur}px);transform:scale(1.06);` : "";
        const bannerCls = ap.bannerMode ? ` is-banner${ap.bannerFade ? " has-fade" : ""}${ap.bannerFullWidth ? " is-banner-full" : ""}` : "";
        if (dashBgVideoURL(url)) {
            return `<div class="syfe-dash-bg${bannerCls}" aria-hidden="true"><div class="syfe-dash-bg__layer is-video" style="opacity:${ap.bgOpacity};${blur}"><video class="syfe-dash-bg__video" src="${url}" autoplay muted loop playsinline preload="metadata"></video></div></div>`;
        }
        cls = "is-image";
        css = `background-image:url("${url}");background-size:cover;background-position:center;background-repeat:no-repeat;`;
    }
    const blur = ap.bgBlur > 0 ? `filter:blur(${ap.bgBlur}px);transform:scale(1.06);` : "";
    const bannerCls = ap.bannerMode ? ` is-banner${ap.bannerFade ? " has-fade" : ""}${ap.bannerFullWidth ? " is-banner-full" : ""}` : "";
    return `<div class="syfe-dash-bg${bannerCls}" aria-hidden="true"><div class="syfe-dash-bg__layer ${cls}" style="${css}opacity:${ap.bgOpacity};${blur}"></div></div>`;
}

interface DashLayoutItem {
    key: string;
    hidden: boolean;
    /** 未保存过时沿用卡片默认宽度（wide 卡片默认占两列） */
    wide?: boolean;
    /** 固定到仪表盘顶部并保持可见 */
    pinned?: boolean;
    /** 多视图：本卡片持有的全部视图（第一项恒为主 key） */
    views?: string[];
    /** 当前激活的视图 key；缺省为主 key */
    activeView?: string;
    /** 多视图切换器位置 / 形态 / 自动轮换秒数 / 滑动切换 */
    viewSwitcher?: "header" | "corner" | "hidden";
    viewStyle?: "tabs" | "icons" | "dots" | "select";
    viewMeta?: Record<string, {label?: string; icon?: string}>;
    viewLabelMode?: "both" | "label" | "icon";
    viewHover?: boolean;
    viewRotate?: number;
    viewSwipe?: boolean;
    /** 窄屏（移动端）卡片覆写 */
    narrowHidden?: boolean;
    narrowOrder?: number;
    narrowHeight?: number;
    narrowCollapsed?: boolean;
}

interface DashCardDef {
    key: string;
    title: string;
    hint?: string;
    wide?: boolean;
    body: (plugin?: any) => string;
}

const DASH_CARD_DEFS: DashCardDef[] = [
    {
        key: "stats",
        title: "统计",
        body: () => {
            const s = cached;
            return `<div class="syfe-start__dash-stats">
                ${statCell("syfe-dash-total", "文档总数", s ? s.total : null)}
                ${statCell("syfe-dash-new", "今日新建", s ? s.todayNew : null)}
                ${statCell("syfe-dash-updated", "今日更新", s ? s.todayUpdated : null)}
            </div>`;
        },
    },
    {
        key: "recent",
        title: "最近修改",
        hint: "全库最近修改的文档 · 最新在前",
        body: (p) => extraCardHTML("recent", p),
    },
    {
        key: "week",
        title: "本周概览",
        hint: "周一起算",
        body: () => `<div id="syfe-dash-week">${weekStatsHTML(cached)}</div>`,
    },
    {
        key: "blocks",
        title: "内容统计",
        hint: "全库内容块",
        body: () => `<div id="syfe-dash-blocks">${blockStatsHTML(cached)}</div>`,
    },
    {
        key: "random",
        title: "随机回顾",
        hint: "Hearth Random",
        body: () => `<div id="syfe-dash-random">${randomCardHTML(randomDoc)}</div>`,
    },
    {
        key: "tags",
        title: "标签云",
        hint: "原生标签 TOP",
        body: () => `<div id="syfe-dash-tags">${tagCloudHTML(cached)}</div>`,
    },
    {
        key: "actions",
        title: "快捷入口",
        body: () => `<div class="syfe-start__dash-actions">
            <button class="b3-button b3-button--outline" data-dash-action="property-query">属性查询</button>
            <button class="b3-button b3-button--outline" data-dash-action="daily-log">每日记录</button>
            <button class="b3-button b3-button--outline" data-dash-action="snapshot">库快照</button>
            <button class="b3-button b3-button--outline" data-dash-action="random">随机一篇</button>
        </div>`,
    },
    {
        key: "dlog",
        title: "每日记录",
        hint: "Momentum 今日摘要",
        body: () => `<div id="syfe-dash-dlog" data-dash-action="daily-log" class="syfe-start__dlog-wrap">统计中…</div>`,
    },
    {
        key: "minical",
        title: "月历",
        hint: "每日记录与新建文档",
        body: () => `<div id="syfe-dash-minical">${miniCalendarHTML()}</div>`,
    },
    {
        key: "todayplan",
        title: "今日计划",
        hint: "习惯 · 待办 · 专注",
        body: () => `<div id="syfe-dash-todayplan">${todayPlanHTML()}</div>`,
    },
    {
        key: "habits",
        title: "今日习惯",
        hint: "点一下打卡",
        body: () => `<div id="syfe-dash-habits" class="syfe-start__dash-list">${todayHabitsCardHTML()}</div>`,
    },
    {
        key: "scratch",
        title: "速记",
        hint: "随手记一笔，自动保存",
        body: () => scratchCardHTML(),
    },
    {
        key: "note",
        title: "便签",
        hint: "Markdown 便签 · 实时预览",
        wide: true,
        body: () => noteCardHTML(),
    },
    {
        key: "upcoming",
        title: "未来 7 天",
        hint: "到期任务 · 本周安排",
        body: () => `<div id="syfe-dash-upcoming">${upcomingCardHTML()}</div>`,
    },
    {
        key: "clock",
        title: "时钟",
        hint: "Hearth Clock & greeting",
        body: () => clockCardHTML(),
    },
    {
        key: "calculator",
        title: "计算器",
        hint: "Hearth Calculator",
        wide: true,
        body: () => calculatorCardHTML(),
    },
    {
        key: "favorites",
        title: "收藏",
        hint: "新标签页收藏区",
        body: () => `<div id="syfe-dash-favorites">
            <div class="syfe-extra-inline syfe-extra-recent__cfg">
                <input class="b3-text-field fn__flex-1" data-favorite-title-prop placeholder="标题属性（可选，如 aliases / 自定义属性名）" value="${esc(readFavTitleProp())}">
            </div>
            <div id="syfe-dash-favorites-list" class="syfe-start__dash-list">${favoritesCardHTML()}</div>
        </div>`,
    },
    {
        key: "query",
        title: "保存的查询",
        hint: "DQL / DataviewJS 查询卡，Ctrl+Enter 运行，表头可拖列宽",
        wide: true,
        body: () => dashQueryCardHTML(),
    },
    {
        key: "tasks",
        title: "待办",
        hint: "TASK 未完成",
        body: () => `<div id="syfe-dash-tasks" class="syfe-start__dash-list">${taskCardHTML()}</div>`,
    },
    {
        key: "countdown",
        title: "倒数日",
        hint: "最近的纪念日 / 截止日",
        body: () => `<div id="syfe-dash-countdown" class="syfe-start__dash-list">${countdownCardHTML()}</div>`,
    },
    {
        key: "heat",
        title: "活动热力图",
        hint: "近一年文档活动 · 可切换指标 / 自定义属性",
        wide: true,
        body: (p) => extraCardHTML("heatadv", p),
    },
    // —— Hearth 扩展卡片（0.7.0：21 → 41 张） ——
    {key: "folders", title: "文件夹", hint: "按顶层目录浏览", body: (p) => extraCardHTML("folders", p)},
    {key: "vaultstats", title: "库统计", hint: "笔记 · 附件 · 文件夹 · 标签 · 连续记录", body: (p) => extraCardHTML("vaultstats", p)},
    {key: "bookmarks", title: "书签", hint: "网页书签快速打开", body: (p) => extraCardHTML("bookmarks", p)},
    {key: "search", title: "搜索", hint: "文档 / 附件 · #标签 · key:value · >命令", wide: true, body: (p) => extraCardHTML("search", p)},
    {key: "searchbar", title: "搜索栏", hint: "单行即时搜索 · 占位符 / 筛选芯片 / 快捷按钮", wide: true, body: (p) => extraCardHTML("searchbar", p)},
    {key: "daily", title: "今日笔记", hint: "打开 / 创建今日日记", body: (p) => extraCardHTML("daily", p)},
    {key: "periodic", title: "周期笔记", hint: "本周 / 本月 / 本季 / 本年笔记", body: (p) => extraCardHTML("periodic", p)},
    {key: "links", title: "双链", hint: "引用与反链统计", body: (p) => extraCardHTML("links", p)},
    {key: "goals", title: "目标", hint: "进行中目标进度", body: (p) => extraCardHTML("goals", p)},
    {key: "focus", title: "专注", hint: "番茄钟与专注时长", body: (p) => extraCardHTML("focus", p)},
    {key: "schedule", title: "今日日程", hint: "到期任务与纪念日", body: (p) => extraCardHTML("schedule", p)},
    {key: "srs", title: "间隔重复", hint: "今日到期闪卡", body: (p) => extraCardHTML("srs", p)},
    {key: "git", title: "Git 状态", hint: "当前分支与改动", body: (p) => extraCardHTML("git", p)},
    {key: "dictionary", title: "词典", hint: "英文查词", body: (p) => extraCardHTML("dictionary", p)},
    {key: "weather", title: "天气", hint: "Open-Meteo 当前、7 日与逐小时", body: (p) => extraCardHTML("weather", p)},
    {key: "weatherastro", title: "天文", hint: "日月轨迹 · 日出日落 · 月相", body: (p) => extraCardHTML("weatherastro", p)},
    {key: "rss", title: "RSS 订阅", hint: "RSS / Atom 阅读器", wide: true, body: (p) => extraCardHTML("rss", p)},
    {key: "market", title: "行情", hint: "股票 / 指数自选", body: (p) => extraCardHTML("market", p)},
    {key: "tension", title: "世界紧张指数", hint: "Kagi News · 0–100", body: (p) => extraCardHTML("tension", p)},
    {key: "jira", title: "Jira 待办", hint: "Jira Cloud / Server · JQL", wide: true, body: (p) => extraCardHTML("jira", p)},
    {key: "ics", title: "日程订阅（ICS）", hint: "未来 7 天 · 订阅链接 / 本地 .ics", wide: true, body: (p) => extraCardHTML("ics", p)},
    {key: "web", title: "网页", hint: "内嵌网页 / iframe", wide: true, body: (p) => extraCardHTML("web", p)},
    {key: "fileview", title: "文件预览", hint: "预览指定 Markdown", wide: true, body: (p) => extraCardHTML("fileview", p)},
    {key: "embed", title: "嵌入文件", hint: "笔记 / 图片 / Canvas / Excalidraw / PDF / 音视频", wide: true, body: (p) => extraCardHTML("embed", p)},
    {key: "slideshow", title: "幻灯片", hint: "Markdown 演示 · 图片 · 笔记文件夹轮播", wide: true, body: (p) => extraCardHTML("slideshow", p)},
    {key: "bigcountdown", title: "目标倒计时", hint: "大数字 · 翻块 · 日历页 · 单行", body: (p) => extraCardHTML("bigcountdown", p)},
    {key: "music", title: "音乐", hint: "本地音频 · 文件夹 / 列表 · 专辑与队列", wide: true, body: (p) => extraCardHTML("music", p)},
    {key: "templates", title: "模板与快捷入口", hint: "模板库 / 快速添加 / 命令面板", wide: true, body: (p) => extraCardHTML("templates", p)},
    {key: "pet", title: "宠物", hint: "桌面小宠物，投喂涨经验", body: (p) => extraCardHTML("pet", p)},
    {key: "dataview", title: "Dataview 查询", hint: "DQL / DataviewJS · 表格 / 列表 / 任务 / 日历", wide: true, body: (p) => extraCardHTML("dataview", p)},
    {key: "datacore", title: "Datacore 查询", hint: "查询语法 / JS 脚本 / 实时列表", wide: true, body: (p) => extraCardHTML("datacore", p)},
    {key: "pluginview", title: "插件视图", hint: "把侧栏 Dock 插件视图嵌入卡片", wide: true, body: (p) => extraCardHTML("pluginview", p)},
    {key: "operon", title: "任务工作台", hint: "任务 · 看板 · 日程 · 计时器", wide: true, body: (p) => extraCardHTML("operon", p)},
    {key: "leafview", title: "视图嵌入", hint: "文件夹 / 文档 / 大纲 / 双链 / 任务", wide: true, body: (p) => extraCardHTML("leafview", p)},
    {key: "launchpad", title: "快捷启动台", hint: "链接 / 笔记 / 命令 / 文件夹 · 自定义网格跨度与配色", wide: true, body: (p) => extraCardHTML("launchpad", p)},
    {key: "graph", title: "关系图谱", hint: "文档引用与反链 · SVG 节点连线", wide: true, body: (p) => extraCardHTML("graph", p)},
    {key: "taskchuteToday", title: "TaskChute 今日时间块", hint: "今日日程 · 时间块 · 进行中", wide: true, body: (p) => extraCardHTML("taskchuteToday", p)},
    {key: "taskchuteFuture", title: "TaskChute 未来总览", hint: "未来 7 天排期与逾期", body: (p) => extraCardHTML("taskchuteFuture", p)},
    {key: "taskchuteHeat", title: "TaskChute 时间热力图", hint: "近 10 周任务投入分钟数", body: (p) => extraCardHTML("taskchuteHeat", p)},
    {key: "bases", title: "数据库视图（Bases）", hint: ".base YAML → 思源属性扫描 · filters/views/order/sort/limit", wide: true, body: (p) => extraCardHTML("bases", p)},
    {key: "tasknotes", title: "TaskNotes 任务笔记", hint: "frontmatter 任务笔记 · 状态/截止/优先级", wide: true, body: (p) => extraCardHTML("tasknotes", p)},
    {key: "recorder", title: "录音", hint: "浏览器录音 → 思源 assets", body: (p) => extraCardHTML("recorder", p)},
];

/** 可嵌入到浮窗 / 右侧栏的卡片宿主表；卡片内重绘动作也会同步刷新它们。 */
const embeddedCardHosts = new Map<HTMLElement, {plugin: any; key: string}>();

export function listDashboardCardDefs(): Array<{key: string; title: string}> {
    return DASH_CARD_DEFS.map(def => ({key: def.key, title: def.title}));
}

export function getDashboardCardDef(key: string): (typeof DASH_CARD_DEFS)[number] | null {
    return DASH_CARD_DEFS.find(def => def.key === key) || null;
}

/** 把任意一张看板卡片单独挂到一个容器里（浮窗 / 右侧栏共用）。 */
export function mountDashboardCardHost(host: HTMLElement, plugin: any, cardKey: string, hydrated = false): void {
    const def = getDashboardCardDef(cardKey) || DASH_CARD_DEFS[0];
    if (!def) return;
    embeddedCardHosts.set(host, {plugin, key: def.key});
    host.innerHTML = `<div class="syfe-start__dash syfe-dash-embed"><div class="syfe-start__dash-card is-single is-embedded" data-dash-card="${esc(def.key)}">
        <div class="syfe-start__dash-title">${esc(def.title)}${def.hint ? `<span class="syfe-start__dash-hint">${esc(def.hint)}</span>` : ""}</div>
        ${def.body(plugin)}
    </div></div>`;
    const wrap = host.firstElementChild as HTMLElement | null;
    if (!wrap) return;
    wrap.addEventListener("click", (e: MouseEvent) => {
        if (handleStartDashboardClick(e, plugin)) e.preventDefault();
    });
    bindStartDashboardInput(wrap, plugin);
    ensureClockTicker();
    void refreshHearthExtraCards(plugin);
    if (def.key === "tasks") void loadDashboardTasks(plugin);
    if (def.key === "favorites" && !hydrated) {
        void hydrateFavoriteIcons().then(() => {
            if (host.isConnected) mountDashboardCardHost(host, plugin, def.key, true);
        });
    }
}

/** 独立浮窗运行一张卡片（「卡片命令」和卡片工具条共用）。 */
export function openDashboardCardFloating(plugin: any, cardKey: string): Dialog | null {
    const def = getDashboardCardDef(cardKey);
    if (!def) return null;
    const dlg = new Dialog({
        title: `卡片 · ${def.title}`,
        width: "660px",
        height: "auto",
        content: `<div class="syfe-card-pop" data-pop-card="${esc(def.key)}"></div>`,
    });
    const host = dlg.element.querySelector(".syfe-card-pop") as HTMLElement | null;
    if (host) mountDashboardCardHost(host, plugin, def.key);
    return dlg;
}

/** 新布局里默认隐藏的卡片（用户可手动显示，显示后正常持久化） */
const DEFAULT_HIDDEN_DASH_CARDS = new Set<string>(["pet"]);
/** 默认隐藏策略版本：已保存的旧布局只迁移一次，避免之后用户手动显示宠物又被强制隐藏 */
const DASH_LAYOUT_DEFAULTS_VERSION = 1;

function defaultDashLayout(): DashLayoutItem[] {
    return DASH_CARD_DEFS.map(def => ({key: def.key, hidden: DEFAULT_HIDDEN_DASH_CARDS.has(def.key), wide: !!def.wide}));
}

/** 旧布局缺省隐藏迁移：pet 卡片默认关闭一次（已固定/pinned 的保持可见） */
function applyHiddenDashDefaults(panels: DashPanel[]): void {
    for (const panel of panels) {
        const pet = panel.cards.find(c => c.key === "pet");
        if (pet && !pet.pinned) pet.hidden = true;
    }
}

function normalizeViewMeta(raw: any, views: string[]): Record<string, {label?: string; icon?: string}> | undefined {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const out: Record<string, {label?: string; icon?: string}> = {};
    for (const key of views) {
        const m = raw[key];
        if (!m || typeof m !== "object") continue;
        const label = String(m.label || "").trim().slice(0, 24);
        const icon = String(m.icon || "").trim().slice(0, 8);
        if (!label && !icon) continue;
        out[key] = {...(label ? {label} : {}), ...(icon ? {icon} : {})};
    }
    return Object.keys(out).length ? out : undefined;
}

function normalizeLayoutItems(saved: any): DashLayoutItem[] {
    const list = Array.isArray(saved) ? saved : [];
    const byKey = new Map(DASH_CARD_DEFS.map(def => [def.key, def]));
    const out: DashLayoutItem[] = [];
    const seen = new Set<string>();
    for (const item of list) {
        const key = String(item?.key || "");
        const def = byKey.get(key);
        if (!def || seen.has(key)) continue;
        const views: string[] = [key];
        const rawViews = Array.isArray(item?.views) ? item.views : [];
        for (const v of rawViews) {
            const vk = String(v || "");
            if (!vk || vk === key || !byKey.has(vk) || seen.has(vk) || views.includes(vk)) continue;
            views.push(vk);
            seen.add(vk);
        }
        seen.add(key);
        const wide = typeof item?.wide === "boolean" ? item.wide : !!def.wide;
        const activeRaw = String(item?.activeView || "");
        const activeView = views.includes(activeRaw) ? activeRaw : key;
        const next: DashLayoutItem = {key, hidden: item?.hidden === true, wide, pinned: item?.pinned === true};
        if (views.length > 1) next.views = views;
        if (activeView !== key) next.activeView = activeView;
        if (views.length > 1) {
            if (item?.viewSwitcher === "corner" || item?.viewSwitcher === "hidden") next.viewSwitcher = item.viewSwitcher;
            if (item?.viewStyle === "dots" || item?.viewStyle === "select" || item?.viewStyle === "icons") next.viewStyle = item.viewStyle;
            if (item?.viewLabelMode === "label" || item?.viewLabelMode === "icon") next.viewLabelMode = item.viewLabelMode;
            if (item?.viewHover === true) next.viewHover = true;
            const vm = normalizeViewMeta(item?.viewMeta, views);
            if (vm) next.viewMeta = vm;
            if (Number.isFinite(Number(item?.viewRotate)) && Number(item.viewRotate) >= 3) next.viewRotate = Math.min(120, Math.round(Number(item.viewRotate)));
            if (item?.viewSwipe === true) next.viewSwipe = true;
        }
        if (item?.narrowHidden === true) next.narrowHidden = true;
        if (Number.isFinite(Number(item?.narrowOrder))) next.narrowOrder = Math.max(0, Math.min(999, Math.round(Number(item.narrowOrder))));
        if (Number.isFinite(Number(item?.narrowHeight)) && Number(item.narrowHeight) >= 60) next.narrowHeight = Math.min(1400, Math.round(Number(item.narrowHeight)));
        if (item?.narrowCollapsed === true) next.narrowCollapsed = true;
        out.push(next);
    }
    for (const def of DASH_CARD_DEFS) {
        if (!seen.has(def.key)) out.push({key: def.key, hidden: DEFAULT_HIDDEN_DASH_CARDS.has(def.key), wide: !!def.wide});
    }
    return out;
}

function loadLegacyLayout(): DashLayoutItem[] {
    try {
        const raw = JSON.parse(localStorage.getItem(DASH_LAYOUT_STORAGE) || "null");
        return normalizeLayoutItems(raw?.cards);
    } catch {
        return defaultDashLayout();
    }
}

interface DashCardStyle {
    bgColor?: string;
    opacity?: number;
    blur?: number;
    radius?: number;
    /** 卡片强调色：标题 / 边框 / 链接 */
    accent?: string;
    /** 卡片背景着色强度（0-60%） */
    tint?: number;
    /** 自定义卡片标题（留空用默认标题） */
    title?: string;
    /** 隐藏卡片标题行 */
    hideTitle?: boolean;
}

function normalizeCardStyles(raw: any): Record<string, DashCardStyle> {
    const out: Record<string, DashCardStyle> = {};
    if (!raw || typeof raw !== "object") return out;
    for (const key of Object.keys(raw)) {
        const s = raw[key];
        if (!s || typeof s !== "object") continue;
        const item: DashCardStyle = {};
        if (typeof s.bgColor === "string" && /^#[0-9a-fA-F]{3,8}$/.test(s.bgColor)) item.bgColor = s.bgColor;
        if (Number.isFinite(Number(s.opacity))) item.opacity = Math.max(0, Math.min(1, Number(s.opacity)));
        if (Number.isFinite(Number(s.blur))) item.blur = Math.max(0, Math.min(24, Number(s.blur)));
        if (Number.isFinite(Number(s.radius))) item.radius = Math.max(0, Math.min(28, Number(s.radius)));
        if (typeof s.accent === "string" && /^#[0-9a-fA-F]{3,8}$/.test(s.accent)) item.accent = s.accent;
        if (Number.isFinite(Number(s.tint))) item.tint = Math.max(0, Math.min(60, Number(s.tint)));
        if (typeof s.title === "string" && s.title.trim()) item.title = s.title.trim().slice(0, 60);
        if (s.hideTitle === true) item.hideTitle = true;
        if (Object.keys(item).length) out[String(key)] = item;
    }
    return out;
}

interface FreeLayoutState {
    enabled: boolean;
    positions: Record<string, {x: number; y: number; w?: number; h?: number}>;
}

function normalizeFreeState(raw: any): FreeLayoutState {
    const positions: Record<string, {x: number; y: number; w?: number; h?: number}> = {};
    if (raw && typeof raw.positions === "object" && raw.positions) {
        for (const key of Object.keys(raw.positions)) {
            const p = raw.positions[key];
            if (p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y))) {
                const item: {x: number; y: number; w?: number; h?: number} = {x: Number(p.x), y: Number(p.y)};
                if (Number.isFinite(Number(p.w)) && Number(p.w) > 0) item.w = Math.max(180, Number(p.w));
                if (Number.isFinite(Number(p.h)) && Number(p.h) > 0) item.h = Math.max(80, Number(p.h));
                positions[key] = item;
            }
        }
    }
    return {enabled: raw?.enabled === true, positions};
}

interface DashPanel {
    id: string;
    name: string;
    /** 面板图标（emoji / 字符） */
    icon?: string;
    cards: DashLayoutItem[];
    free: FreeLayoutState;
    appearance: DashPanelAppearance;
    cardStyles: Record<string, DashCardStyle>;
    /** 单卡面板：整块看板全屏显示这一张卡片，原卡片布局保持不变（Hearth 3.4 Single-card dashboards） */
    singleCard?: string;
}

interface SharedPinEntry {
    key: string;
    views?: string[];
    activeView?: string;
    wide?: boolean;
    viewSwitcher?: "header" | "corner" | "hidden";
    viewStyle?: "tabs" | "icons" | "dots" | "select";
    viewMeta?: Record<string, {label?: string; icon?: string}>;
    viewLabelMode?: "both" | "label" | "icon";
    viewHover?: boolean;
    viewRotate?: number;
    viewSwipe?: boolean;
    style?: DashCardStyle;
    pos?: {x: number; y: number; w?: number; h?: number};
}

interface DashPanelsState {
    activeId: string;
    panels: DashPanel[];
    /** 所有面板共享的置顶卡片：定义 / 样式 / 自由画布位置共用一份 */
    sharedPins?: Record<string, SharedPinEntry>;
    /** 默认隐藏策略已应用到的版本（旧布局一次性迁移用） */
    hiddenDefaultsVersion?: number;
}

function normalizeSharedPins(raw: any): Record<string, SharedPinEntry> {
    const out: Record<string, SharedPinEntry> = {};
    if (!raw || typeof raw !== "object") return out;
    const byKey = new Map(DASH_CARD_DEFS.map(d => [d.key, d]));
    for (const rawKey of Object.keys(raw)) {
        const e = raw[rawKey];
        if (!e || typeof e !== "object") continue;
        const key = String(e.key || rawKey);
        const def = byKey.get(key);
        if (!def || out[key]) continue;
        const views: string[] = [key];
        const rawViews = Array.isArray(e.views) ? e.views : [];
        for (const v of rawViews) {
            const vk = String(v || "");
            if (!vk || vk === key || !byKey.has(vk) || views.includes(vk)) continue;
            views.push(vk);
        }
        const entry: SharedPinEntry = {key, wide: typeof e.wide === "boolean" ? e.wide : !!def.wide};
        if (views.length > 1) {
            entry.views = views;
            const activeRaw = String(e.activeView || "");
            if (activeRaw && activeRaw !== key && views.includes(activeRaw)) entry.activeView = activeRaw;
            if (e.viewSwitcher === "corner" || e.viewSwitcher === "hidden") entry.viewSwitcher = e.viewSwitcher;
            if (e.viewStyle === "dots" || e.viewStyle === "select" || e.viewStyle === "icons") entry.viewStyle = e.viewStyle;
            if (e.viewLabelMode === "label" || e.viewLabelMode === "icon") entry.viewLabelMode = e.viewLabelMode;
            if (e.viewHover === true) entry.viewHover = true;
            const vm = normalizeViewMeta(e.viewMeta, views);
            if (vm) entry.viewMeta = vm;
            if (Number.isFinite(Number(e.viewRotate)) && Number(e.viewRotate) >= 3) entry.viewRotate = Math.min(120, Math.round(Number(e.viewRotate)));
            if (e.viewSwipe === true) entry.viewSwipe = true;
        }
        const normStyle = normalizeCardStyles({[key]: e.style})[key];
        if (normStyle) entry.style = normStyle;
        if (e.pos && Number.isFinite(Number(e.pos.x)) && Number.isFinite(Number(e.pos.y))) {
            const pos: {x: number; y: number; w?: number; h?: number} = {x: Math.max(0, Number(e.pos.x)), y: Math.max(0, Number(e.pos.y))};
            if (Number.isFinite(Number(e.pos.w)) && Number(e.pos.w) >= 180) pos.w = Number(e.pos.w);
            if (Number.isFinite(Number(e.pos.h)) && Number(e.pos.h) >= 80) pos.h = Number(e.pos.h);
            entry.pos = pos;
        }
        out[key] = entry;
    }
    return out;
}

function sharedPinToLayoutItem(e: SharedPinEntry): DashLayoutItem {
    const item: DashLayoutItem = {key: e.key, hidden: false, wide: e.wide, pinned: true};
    if (e.views && e.views.length > 1) item.views = e.views.slice();
    if (e.activeView) item.activeView = e.activeView;
    if (e.viewSwitcher) item.viewSwitcher = e.viewSwitcher;
    if (e.viewStyle) item.viewStyle = e.viewStyle;
    if (e.viewMeta) item.viewMeta = {...e.viewMeta};
    if (e.viewLabelMode) item.viewLabelMode = e.viewLabelMode;
    if (e.viewHover) item.viewHover = true;
    if (e.viewRotate) item.viewRotate = e.viewRotate;
    if (e.viewSwipe) item.viewSwipe = true;
    return item;
}

function setDashCardActiveView(st: DashPanelsState, primary: string, viewKey: string): boolean {
    const shared = st.sharedPins?.[primary];
    if (shared) {
        const views = shared.views && shared.views.length ? shared.views : [primary];
        if (!views.includes(viewKey)) return false;
        if (viewKey === primary) delete shared.activeView;
        else shared.activeView = viewKey;
        return true;
    }
    const item = activeDashPanel(st).cards.find(c => c.key === primary);
    if (!item) return false;
    const views = item.views && item.views.length ? item.views : [primary];
    if (!views.includes(viewKey)) return false;
    if (viewKey === primary) delete item.activeView;
    else item.activeView = viewKey;
    return true;
}

function buildSharedPinEntry(st: DashPanelsState, key: string, cardEl?: HTMLElement | null): SharedPinEntry | null {
    const def = DASH_CARD_DEFS.find(d => d.key === key);
    if (!def) return null;
    const panel = activeDashPanel(st);
    const item = panel.cards.find(c => c.key === key);
    const activeKey = cardEl?.dataset.dashActiveView || item?.activeView || key;
    const entry: SharedPinEntry = {key, wide: item && typeof item.wide === "boolean" ? item.wide : !!def.wide};
    const views = item?.views && item.views.length ? item.views.slice() : [key];
    if (views.length > 1) {
        entry.views = views;
        if (activeKey !== key && views.includes(activeKey)) entry.activeView = activeKey;
        if (item?.viewSwitcher) entry.viewSwitcher = item.viewSwitcher;
        if (item?.viewStyle) entry.viewStyle = item.viewStyle;
        if (item?.viewMeta) entry.viewMeta = {...item.viewMeta};
        if (item?.viewLabelMode) entry.viewLabelMode = item.viewLabelMode;
        if (item?.viewHover) entry.viewHover = true;
        if (item?.viewRotate) entry.viewRotate = item.viewRotate;
        if (item?.viewSwipe) entry.viewSwipe = true;
    }
    const style = panel.cardStyles?.[activeKey] || panel.cardStyles?.[key];
    if (style) entry.style = {...style};
    if (panel.free?.enabled && cardEl) {
        entry.pos = {x: Math.max(0, cardEl.offsetLeft), y: Math.max(0, cardEl.offsetTop), w: cardEl.offsetWidth};
        if (cardEl.classList.contains("has-free-height")) entry.pos.h = cardEl.offsetHeight;
    }
    return entry;
}

function saveSharedPinPos(key: string, pos: {x: number; y: number; w?: number; h?: number}): void {
    const st = loadPanelsState();
    const entry = st.sharedPins?.[key];
    if (!entry) return;
    const next: {x: number; y: number; w?: number; h?: number} = {x: Math.max(0, pos.x), y: Math.max(0, pos.y)};
    if (pos.w && pos.w >= 180) next.w = pos.w;
    if (pos.h && pos.h >= 80) next.h = pos.h;
    entry.pos = next;
    savePanelsState(st);
}

function panelId(): string {
    return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function loadPanelsState(): DashPanelsState {
    try {
        const raw = JSON.parse(localStorage.getItem(DASH_PANELS_STORAGE) || "null");
        const panels: DashPanel[] = [];
        if (Array.isArray(raw?.panels)) {
            for (const p of raw.panels) {
                if (!p || typeof p !== "object") continue;
                const id = String(p.id || "").trim();
                if (!id || panels.some(x => x.id === id)) continue;
                const rawName = String(p.name || "").trim();
                panels.push({
                    id,
                    name: (rawName || "未命名面板").slice(0, 30),
                    ...(typeof p.icon === "string" && p.icon.trim() ? {icon: p.icon.trim().slice(0, 8)} : {}),
                    cards: normalizeLayoutItems(p.cards),
                    free: normalizeFreeState(p.free),
                    appearance: normalizeDashAppearance(p.appearance),
                    cardStyles: normalizeCardStyles(p.cardStyles),
                    ...(typeof p.singleCard === "string" && p.singleCard.trim() ? {singleCard: p.singleCard.trim()} : {}),
                });
            }
        }
        if (panels.length) {
            if (Number(raw?.hiddenDefaultsVersion || 0) < DASH_LAYOUT_DEFAULTS_VERSION) {
                applyHiddenDashDefaults(panels);
            }
            let activeId = panels.some(p => p.id === raw?.activeId) ? String(raw.activeId) : panels[0].id;
            if (dashDeviceRememberEnabled()) {
                try {
                    const devActive = localStorage.getItem(DASH_DEVICE_ACTIVE_LS) || "";
                    if (devActive && panels.some(p => p.id === devActive)) activeId = devActive;
                } catch { /* ignore */ }
                const devViews = loadDashDeviceCardViews();
                for (const p of panels) {
                    for (const card of p.cards) {
                        if (!card.views || card.views.length <= 1) continue;
                        const savedView = devViews[`${p.id}::${card.key}`];
                        if (!savedView || !card.views.includes(savedView)) continue;
                        if (savedView === card.key) delete card.activeView;
                        else card.activeView = savedView;
                    }
                }
            }
            const sharedPins = normalizeSharedPins(raw?.sharedPins);
            return {
                activeId,
                panels,
                hiddenDefaultsVersion: DASH_LAYOUT_DEFAULTS_VERSION,
                ...(Object.keys(sharedPins).length ? {sharedPins} : {}),
            };
        }
    } catch {
        // 损坏时从旧单面板存储迁移
    }
    const legacyLayout = loadLegacyLayout();
    const legacyDashPanel: DashPanel = {
        id: "default",
        name: "默认面板",
        cards: legacyLayout,
        free: {enabled: false, positions: {}},
        appearance: {...DEFAULT_DASH_APPEARANCE},
        cardStyles: {},
    };
    applyHiddenDashDefaults([legacyDashPanel]);
    let legacyFree: FreeLayoutState = {enabled: false, positions: {}};
    try {
        legacyFree = normalizeFreeState(JSON.parse(localStorage.getItem(DASH_FREE_STORAGE) || "null"));
    } catch {
        // ignore
    }
    legacyDashPanel.free = legacyFree;
    return {
        activeId: "default",
        hiddenDefaultsVersion: DASH_LAYOUT_DEFAULTS_VERSION,
        panels: [legacyDashPanel],
    };
}

function savePanelsState(st: DashPanelsState): void {
    try {
        let toSave: DashPanelsState = st;
        if (dashDeviceRememberEnabled()) {
            const raw = JSON.parse(localStorage.getItem(DASH_PANELS_STORAGE) || "null");
            const rawPanels: any[] = Array.isArray(raw?.panels) ? raw.panels : [];
            const prevActive = rawPanels.some(p => p && p.id === raw?.activeId) ? String(raw.activeId) : "";
            // 当前卡片视图写入本机映射，同步用的面板 JSON 保留旧 activeView，避免切换视图改写同步配置
            const devViews = loadDashDeviceCardViews();
            let viewsChanged = false;
            for (const p of st.panels) {
                const rawPanel = rawPanels.find(rp => rp && rp.id === p.id);
                const rawCardMap = new Map<string, any>((Array.isArray(rawPanel?.cards) ? rawPanel.cards : []).map((c: any) => [String(c?.key || ""), c]));
                for (const card of p.cards) {
                    if (!card.views || card.views.length <= 1) continue;
                    const devKey = `${p.id}::${card.key}`;
                    const curView = card.activeView || card.key;
                    const rawCard = rawCardMap.get(card.key);
                    const prevView = rawCard ? (String(rawCard.activeView || "") || card.key) : "";
                    const prevDevView = devViews[devKey] || prevView;
                    if (!rawCard || prevDevView !== curView) {
                        devViews[devKey] = curView;
                        viewsChanged = true;
                    }
                }
            }
            if (viewsChanged) saveDashDeviceCardViews(devViews);
            try {
                localStorage.setItem(DASH_DEVICE_ACTIVE_LS, st.activeId);
            } catch { /* ignore */ }
            if (rawPanels.length) {
                // 保持同步 JSON 里的 activeId 与卡片视图不变，仅写入新的卡片配置/布局
                toSave = {
                    ...st,
                    activeId: prevActive && st.panels.some(p => p.id === prevActive) ? prevActive : st.activeId,
                    panels: st.panels.map(p => {
                        const rawPanel = rawPanels.find(rp => rp && rp.id === p.id);
                        if (!rawPanel) return p;
                        const rawCardMap = new Map<string, any>((Array.isArray(rawPanel.cards) ? rawPanel.cards : []).map((c: any) => [String(c?.key || ""), c]));
                        return {
                            ...p,
                            cards: p.cards.map(card => {
                                if (!card.views || card.views.length <= 1) return card;
                                const rawCard = rawCardMap.get(card.key);
                                if (!rawCard) return card;
                                const cloned: DashLayoutItem = {...card};
                                if (rawCard.activeView) cloned.activeView = String(rawCard.activeView);
                                else delete cloned.activeView;
                                return cloned;
                            }),
                        };
                    }),
                };
            }
        }
        localStorage.setItem(DASH_PANELS_STORAGE, JSON.stringify(toSave));
    } catch {
        // localStorage 不可用时仅在当前页面生效
    }
    try {
        window.dispatchEvent(new CustomEvent(DASH_PANELS_CHANGED_EVENT));
    } catch { /* ignore */ }
}

export const DASH_PANELS_CHANGED_EVENT = "syfe-dash-panels-changed";

/** 当前面板的搜索区是否可见（供新标签页同步顶部搜索 / 操作栏）。 */
export function getActiveDashSearchVisible(): boolean {
    const ap = activeDashAppearance();
    if (ap.searchVisible === "show") return true;
    if (ap.searchVisible === "hide") return false;
    return loadDashGlobalSearchDefault() !== "hide";
}

function activeDashPanel(st: DashPanelsState = loadPanelsState()): DashPanel {
    return st.panels.find(p => p.id === st.activeId) || st.panels[0];
}

function activeDashAppearance(): DashPanelAppearance {
    return normalizeDashAppearance(activeDashPanel().appearance);
}

/** 当前面板的搜索区外观（占位文字、筛选芯片、自定义搜索按钮）。 */
export function getActiveDashSearchChrome(): {visible: boolean; placeholder: string; chips: boolean; btnLabel: string; btnUrl: string} {
    const ap = activeDashAppearance();
    return {
        visible: getActiveDashSearchVisible(),
        placeholder: ap.searchPlaceholder || "",
        chips: ap.searchChips !== false,
        btnLabel: ap.searchCustomBtnLabel || "",
        btnUrl: ap.searchCustomBtnUrl || "",
    };
}

/** 切换到指定序号（0 起）的仪表盘面板；不存在返回 false。 */
export function switchDashboardIndex(index: number): boolean {
    const st = loadPanelsState();
    if (!Number.isInteger(index) || index < 0 || index >= st.panels.length) return false;
    if (st.activeId !== st.panels[index].id) {
        st.activeId = st.panels[index].id;
        savePanelsState(st);
    }
    rerenderDashboardSection((window as any).syfePlugin);
    return true;
}

/** 循环切换到下一个 / 上一个仪表盘面板。 */
export function switchDashboardRelative(delta: number): boolean {
    const st = loadPanelsState();
    if (!st.panels.length) return false;
    const idx = Math.max(0, st.panels.findIndex(p => p.id === st.activeId));
    const next = (idx + delta + st.panels.length) % st.panels.length;
    return switchDashboardIndex(next);
}

export function switchDashboardById(id: string): boolean {
    const st = loadPanelsState();
    const idx = st.panels.findIndex(p => p.id === id);
    return idx >= 0 ? switchDashboardIndex(idx) : false;
}

function loadDashLayout(): DashLayoutItem[] {
    return activeDashPanel().cards;
}

function loadFreeState(): FreeLayoutState {
    return activeDashPanel().free;
}

function saveFreeState(st: FreeLayoutState): void {
    const panels = loadPanelsState();
    activeDashPanel(panels).free = normalizeFreeState(st);
    savePanelsState(panels);
}

function rerenderDashboardSection(plugin?: any): void {
    const section = document.querySelector('.syfe-start__section[data-section="dashboard"]') as HTMLElement | null;
    if (!section) {
        // 浮窗 / 右侧栏里的卡片：刷新对应卡片的宿主即可
        for (const [host, info] of Array.from(embeddedCardHosts.entries())) {
            if (!host.isConnected) {
                embeddedCardHosts.delete(host);
                continue;
            }
            mountDashboardCardHost(host, plugin || info.plugin, info.key);
        }
        return;
    }
    // 记录所在滚动容器的位置，替换 DOM 后恢复，避免切换视图时整页跳动
    const scrollAncestors: Array<{el: HTMLElement; top: number; left: number}> = [];
    let anc = section.parentElement;
    while (anc && anc !== document.body) {
        if (anc.scrollHeight > anc.clientHeight + 2 || anc.scrollWidth > anc.clientWidth + 2) {
            scrollAncestors.push({el: anc, top: anc.scrollTop, left: anc.scrollLeft});
        }
        anc = anc.parentElement;
    }
    const winScroll = {x: window.scrollX, y: window.scrollY};
    const prevPanelId = dashRenderedPanelId;
    const prevScrollTop = scrollAncestors.length ? scrollAncestors[0].top : window.scrollY;
    const viewScrolls = new Map<string, number>();
    section.querySelectorAll<HTMLElement>(".syfe-start__dash-card").forEach(card => {
        const key = card.dataset.dashCard || "";
        const bar = card.querySelector<HTMLElement>(".syfe-dash-card-views");
        if (key && bar && bar.scrollLeft > 0) viewScrolls.set(key, bar.scrollLeft);
    });
    const focusedKey = (section.querySelector<HTMLElement>(".syfe-start__dash-card.is-kb-focus")?.dataset.dashCard) || "";
    const tmp = document.createElement("div");
    tmp.innerHTML = startDashboardSectionHTML(plugin);
    const next = tmp.firstElementChild as HTMLElement | null;
    if (!next) return;
    section.replaceWith(next);
    const dash = next.querySelector(".syfe-start__dash") as HTMLElement | null;
    if (dash) {
        applyFreeLayout(dash, loadFreeState());
        // 只恢复横向视图条滚动，绝不对卡片调用 scrollIntoView
        dash.querySelectorAll<HTMLElement>(".syfe-start__dash-card").forEach(card => {
            const key = card.dataset.dashCard || "";
            if (focusedKey && key === focusedKey) card.classList.add("is-kb-focus");
            const bar = card.querySelector<HTMLElement>(".syfe-dash-card-views");
            if (!bar) return;
            const saved = viewScrolls.get(key);
            if (saved !== undefined) {
                bar.scrollLeft = saved;
            } else {
                const active = bar.querySelector<HTMLElement>(".is-active");
                if (active) {
                    const target = active.offsetLeft - Math.max(0, (bar.clientWidth - active.offsetWidth) / 2);
                    bar.scrollLeft = Math.max(0, target);
                }
            }
        });
    }
    syncDashNarrow(document);
    const nextPanelId = activeDashPanel().id;
    const switchedBoard = !!prevPanelId && prevPanelId !== nextPanelId;
    if (switchedBoard) {
        dashScrollMemory[prevPanelId] = prevScrollTop;
        const restoreTop = dashScrollMemory[nextPanelId] ?? 0;
        if (scrollAncestors.length) {
            scrollAncestors[0].el.scrollTop = restoreTop;
            scrollAncestors[0].el.scrollLeft = 0;
        } else {
            window.scrollTo(0, restoreTop);
        }
    } else {
        for (const s of scrollAncestors) {
            s.el.scrollTop = s.top;
            s.el.scrollLeft = s.left;
        }
        if (window.scrollX !== winScroll.x || window.scrollY !== winScroll.y) window.scrollTo(winScroll.x, winScroll.y);
    }
    void refreshHearthExtraCards(plugin);
}

function askPanelName(title: string, initial: string, onOk: (name: string, icon: string) => void, iconInitial = ""): void {
    const dialog = new Dialog({
        title,
        width: "400px",
        content: `<div class="b3-dialog__content">
            <label class="syfe-clock-setting"><span>名称</span><input class="b3-text-field fn__flex-1" id="syfe-dash-panel-name" maxlength="30" value="${esc(initial)}" placeholder="面板名称"></label>
            <label class="syfe-clock-setting"><span>图标</span><input class="b3-text-field fn__flex-1" id="syfe-dash-panel-icon" maxlength="8" value="${esc(iconInitial)}" placeholder="可选 Emoji / 字符，如 🏠 💼"></label>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-panel-cancel>取消</button>
            <button class="b3-button b3-button--text" data-panel-ok>确定</button>
        </div>`,
    });
    const input = dialog.element.querySelector("#syfe-dash-panel-name") as HTMLInputElement | null;
    const iconInput = dialog.element.querySelector("#syfe-dash-panel-icon") as HTMLInputElement | null;
    const submit = () => {
        const name = (input?.value || "").trim().slice(0, 30);
        if (!name) {
            showMessage("面板名称不能为空", 2000, "error");
            return;
        }
        const icon = (iconInput?.value || "").trim().slice(0, 8);
        dialog.destroy();
        onOk(name, icon);
    };
    dialog.element.querySelector("[data-panel-cancel]")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector("[data-panel-ok]")?.addEventListener("click", submit);
    input?.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            submit();
        }
    });
    input?.focus();
    input?.select();
}

/** 自由画布：拖动时把坐标吸附到其他卡片边缘 / 板边（8px 阈值）。 */
function snapFreeCardMove(dash: HTMLElement, card: HTMLElement, nx: number, ny: number): {x: number; y: number} {
    const w = card.offsetWidth;
    const h = card.offsetHeight;
    const maxX = Math.max(0, (dash.clientWidth || dash.parentElement?.clientWidth || 900) - w);
    const xs: number[] = [0, maxX];
    const ys: number[] = [0];
    dash.querySelectorAll<HTMLElement>("[data-dash-card]").forEach(other => {
        if (other === card || other.dataset.hidden === "true" || other.style.display === "none") return;
        const ox = other.offsetLeft;
        const oy = other.offsetTop;
        const ow = other.offsetWidth;
        const oh = other.offsetHeight;
        xs.push(ox, ox + ow, ox - w, ox + ow - w);
        ys.push(oy, oy + oh, oy - h, oy + oh - h);
    });
    const threshold = 8;
    let bx = nx;
    let bestX = threshold + 0.01;
    for (const v of xs) {
        const d = Math.abs(v - nx);
        if (d < bestX) { bestX = d; bx = v; }
    }
    let by = ny;
    let bestY = threshold + 0.01;
    for (const v of ys) {
        const d = Math.abs(v - ny);
        if (d < bestY) { bestY = d; by = v; }
    }
    return {
        x: Math.max(0, Math.min(maxX, Math.round(bx))),
        y: Math.max(0, Math.round(by)),
    };
}

/** 自由画布边缘合并：相邻且贴合（≤2px）的卡片标记相接边，共享边框隐去。 */
function syncFreeEdgeMerge(dash: HTMLElement): void {
    const cards = Array.from(dash.querySelectorAll<HTMLElement>("[data-dash-card]")).filter(card => card.dataset.hidden !== "true" && card.style.display !== "none");
    const mark = (card: HTMLElement, side: string, on: boolean) => card.classList.toggle(`is-merge-${side}`, on);
    cards.forEach(card => {
        mark(card, "left", false);
        mark(card, "right", false);
        mark(card, "top", false);
        mark(card, "bottom", false);
    });
    const eps = 2.5;
    for (let i = 0; i < cards.length; i++) {
        for (let j = 0; j < cards.length; j++) {
            if (i === j) continue;
            const a = cards[i];
            const b = cards[j];
            const ax = a.offsetLeft, ay = a.offsetTop, aw = a.offsetWidth, ah = a.offsetHeight;
            const bx = b.offsetLeft, by = b.offsetTop, bw = b.offsetWidth, bh = b.offsetHeight;
            const overlapY = Math.min(ay + ah, by + bh) - Math.max(ay, by);
            const overlapX = Math.min(ax + aw, bx + bw) - Math.max(ax, bx);
            if (overlapY > Math.min(ah, bh) * 0.45) {
                if (Math.abs(ax + aw - bx) <= eps) { mark(a, "right", true); mark(b, "left", true); }
                if (Math.abs(bx + bw - ax) <= eps) { mark(b, "right", true); mark(a, "left", true); }
            }
            if (overlapX > Math.min(aw, bw) * 0.45) {
                if (Math.abs(ay + ah - by) <= eps) { mark(a, "bottom", true); mark(b, "top", true); }
                if (Math.abs(by + bh - ay) <= eps) { mark(b, "bottom", true); mark(a, "top", true); }
            }
        }
    }
}

function updateFreeDashHeight(dash: HTMLElement): void {
    let maxBottom = 0;
    dash.querySelectorAll<HTMLElement>("[data-dash-card]").forEach(card => {
        if (card.dataset.hidden === "true") return;
        maxBottom = Math.max(maxBottom, card.offsetTop + card.offsetHeight);
    });
    dash.style.height = `${Math.max(160, maxBottom + 16)}px`;
    syncFreeEdgeMerge(dash);
}

function applyFreeLayout(dash: HTMLElement | null, st: FreeLayoutState): void {
    if (!dash) return;
    const cards = Array.from(dash.querySelectorAll<HTMLElement>("[data-dash-card]"));
    dash.classList.toggle("is-free", !!st.enabled);
    const btn = dash.closest(".syfe-start__section")?.querySelector('[data-dash-action="layout-free"]') as HTMLElement | null;
    if (btn) {
        btn.textContent = st.enabled ? "流式布局" : "自由画布";
        btn.classList.toggle("is-active", !!st.enabled);
    }
    if (!st.enabled) {
        cards.forEach(card => {
            card.style.position = "";
            card.style.left = "";
            card.style.top = "";
            card.style.width = "";
            card.style.height = "";
            card.style.display = "";
            card.classList.remove("is-merge-left", "is-merge-right", "is-merge-top", "is-merge-bottom", "has-free-height");
        });
        dash.style.height = "";
        dash.style.minHeight = "";
        return;
    }
    const gap = 12;
    const width = dash.clientWidth || dash.parentElement?.clientWidth || 900;
    const colW = Math.max(140, Math.floor((width - gap) / 2));
    const sharedPins = loadPanelsState().sharedPins || {};
    let autoY = 0;
    for (const card of cards) {
        const key = card.dataset.dashCard || "";
        const isWide = card.dataset.wide === "true";
        const hidden = card.dataset.hidden === "true";
        const defaultW = isWide ? Math.min(width, colW * 2 + gap) : colW;
        card.style.position = "absolute";
        if (hidden) {
            card.style.display = "none";
            continue;
        }
        card.style.display = "";
        const sharedPos = sharedPins[key]?.pos;
        let pos = sharedPos ? {...sharedPos} : st.positions[key];
        if (!pos) {
            pos = {x: 0, y: autoY};
            autoY += (card.offsetHeight || 160) + gap;
        }
        st.positions[key] = pos;
        const w = Math.max(180, Math.min(width, pos.w || defaultW));
        card.style.width = `${w}px`;
        pos.x = Math.max(0, Math.min(Math.max(0, width - w), pos.x));
        card.style.left = `${pos.x}px`;
        card.style.top = `${pos.y}px`;
        if (pos.h && pos.h >= 80) {
            card.style.height = `${Math.round(pos.h)}px`;
            card.classList.add("has-free-height");
        } else {
            card.style.height = "";
            card.classList.remove("has-free-height");
        }
    }
    updateFreeDashHeight(dash);
    saveFreeState(st);
}

function saveDashLayoutFromDom(): void {
    const root = document.querySelector(".syfe-start__dash");
    if (!root) return;
    // 单卡面板只渲染一张卡，不能把完整布局覆盖成这一张卡
    if (root.classList.contains("is-single")) return;
    const cards = Array.from(root.querySelectorAll<HTMLElement>("[data-dash-card]"));
    const prevCards = new Map(activeDashPanel(loadPanelsState()).cards.map(c => [c.key, c]));
    const layout: DashLayoutItem[] = cards
        .map(card => {
            const key = card.dataset.dashCard || "";
            const prev = prevCards.get(key);
            const views = (card.dataset.dashViews || "").split(",").map(s => s.trim()).filter(Boolean);
            const activeView = card.dataset.dashActiveView || "";
            const item: DashLayoutItem = {
                key,
                hidden: card.dataset.hidden === "true",
                wide: card.dataset.wide === "true",
                pinned: card.dataset.pinned === "true",
            };
            if (views.length > 1) {
                item.views = views;
                const vsPos = card.dataset.viewSwitcher;
                if (vsPos === "corner" || vsPos === "hidden") item.viewSwitcher = vsPos;
                const vsStyle = card.dataset.viewStyle;
                if (vsStyle === "dots" || vsStyle === "select" || vsStyle === "icons") item.viewStyle = vsStyle;
                if (prev?.viewMeta) {
                    const vm = normalizeViewMeta(prev.viewMeta, views);
                    if (vm) item.viewMeta = vm;
                }
                if (prev?.viewLabelMode) item.viewLabelMode = prev.viewLabelMode;
                if (prev?.viewHover) item.viewHover = true;
                const rot = Number(card.dataset.viewRotate || 0);
                if (Number.isFinite(rot) && rot >= 3) item.viewRotate = Math.min(120, Math.round(rot));
                if (card.dataset.viewSwipe === "true") item.viewSwipe = true;
            }
            if (activeView && activeView !== key && views.includes(activeView)) item.activeView = activeView;
            if (card.dataset.narrowHidden === "true") item.narrowHidden = true;
            if (card.dataset.narrowOrder !== undefined && card.dataset.narrowOrder !== "") {
                const ord = Number(card.dataset.narrowOrder);
                if (Number.isFinite(ord)) item.narrowOrder = Math.max(0, Math.min(999, Math.round(ord)));
            }
            if (card.dataset.narrowHeight !== undefined && card.dataset.narrowHeight !== "") {
                const nh = Number(card.dataset.narrowHeight);
                if (Number.isFinite(nh) && nh >= 60) item.narrowHeight = Math.min(1400, Math.round(nh));
            }
            if (card.dataset.narrowCollapsed === "true") item.narrowCollapsed = true;
            return item;
        })
        .filter(item => !!item.key);
    const panels = loadPanelsState();
    activeDashPanel(panels).cards = layout;
    savePanelsState(panels);
    if (root.classList.contains("is-free")) applyFreeLayout(root as HTMLElement, loadFreeState());
}

function dashPanelsHTML(): string {
    const st = loadPanelsState();
    const active = activeDashPanel(st);
    const options = st.panels
        .map(p => `<option value="${esc(p.id)}"${p.id === active.id ? " selected" : ""}>${esc(p.icon ? `${p.icon} ${p.name}` : p.name)}</option>`)
        .join("");
    const idx = Math.max(0, st.panels.findIndex(p => p.id === active.id));
    const del = st.panels.length > 1
        ? `<button type="button" class="b3-button b3-button--text" data-dash-action="panel-delete" title="删除当前面板">🗑</button>`
        : "";
    const singleDef = active.singleCard ? DASH_CARD_DEFS.find(d => d.key === active.singleCard) : null;
    const singleBtn = `<button type="button" class="b3-button b3-button--text syfe-dash-single-btn${active.singleCard ? " is-active" : ""}" data-dash-action="panel-single" title="${active.singleCard ? `单卡面板：${esc(singleDef?.title || active.singleCard)}（点击切换 / 退出）` : "切换为单卡面板（全屏显示一张卡片）"}">◧${active.singleCard ? " 单卡" : ""}</button>`;
    const quick = st.panels.slice(0, 9).map((p, i) =>
        `<button type="button" class="syfe-dash-quick-btn${p.id === active.id ? " is-active" : ""}" data-dash-action="panel-jump" data-panel-id="${esc(p.id)}" title="切换到「${esc(p.name)}」">${i + 1}</button>`
    ).join("");
    return `<span class="syfe-dash-panels">
        <span class="syfe-dash-quick" aria-label="仪表盘快速切换">${quick}</span>
        <select class="b3-select syfe-dash-panel-select" data-dash-panel-select title="切换仪表盘面板">${options}</select>
        <button type="button" class="b3-button b3-button--text" data-dash-action="panel-add" title="新建面板">＋</button>
        <button type="button" class="b3-button b3-button--text" data-dash-action="panel-rename" title="编辑当前面板名称与图标">✎</button>
        ${singleBtn}
        <button type="button" class="b3-button b3-button--text" data-dash-action="panel-move-left" title="当前面板左移"${idx <= 0 ? " disabled" : ""}>◀</button>
        <button type="button" class="b3-button b3-button--text" data-dash-action="panel-move-right" title="当前面板右移"${idx >= st.panels.length - 1 ? " disabled" : ""}>▶</button>
        ${del}
    </span>`;
}

function dashCardHTML(def: DashCardDef, item: DashLayoutItem, plugin?: any, cardStyles?: Record<string, DashCardStyle>, sharedPin = false): string {
    const hidden = item.hidden;
    const wide = typeof item.wide === "boolean" ? item.wide : !!def.wide;
    const pinned = item.pinned === true;
    const byKey = new Map(DASH_CARD_DEFS.map(d => [d.key, d]));
    const attached = (item.views && item.views.length ? item.views : [def.key])
        .filter((k, i, arr) => byKey.has(k) && arr.indexOf(k) === i);
    if (!attached.includes(def.key)) attached.unshift(def.key);
    const activeKey = item.activeView && attached.includes(item.activeView) ? item.activeView : def.key;
    const activeDef = byKey.get(activeKey) || def;
    const cs = cardStyles?.[activeKey] || cardStyles?.[def.key];
    const customTitle = typeof cs?.title === "string" && cs.title.trim() ? cs.title.trim() : "";
    const titleText = customTitle || activeDef.title;
    const hint = activeDef.hint ? ` <span class="syfe-start__dash-hint">${esc(activeDef.hint)}</span>` : "";
    const styleBits: string[] = [];
    if (cs?.bgColor || cs?.opacity !== undefined) {
        const alpha = Math.round((cs.opacity !== undefined ? cs.opacity : 1) * 100);
        const color = cs.bgColor || "var(--b3-theme-background, #ffffff)";
        styleBits.push(`--syfe-dash-card-bg:color-mix(in srgb, ${color} ${alpha}%, transparent);`);
    }
    if (cs?.blur !== undefined) styleBits.push(`--syfe-dash-card-blur:${cs.blur}px;`);
    if (cs?.radius !== undefined) styleBits.push(`--syfe-dash-card-radius:${cs.radius}px;`);
    if (cs?.accent) styleBits.push(`--syfe-dash-card-accent:${cs.accent};`);
    if (cs?.tint !== undefined) styleBits.push(`--syfe-dash-card-tint:${cs.tint}%;`);
    if (item.narrowOrder !== undefined) styleBits.push(`--syfe-narrow-order:${item.narrowOrder};`);
    if (item.narrowHeight !== undefined) styleBits.push(`--syfe-narrow-height:${item.narrowHeight}px;`);
    const styleAttr = styleBits.length ? ` style="${styleBits.join("")}"` : "";
    const viewExtra = attached.length > 1;
    const vsPos = item.viewSwitcher === "corner" || item.viewSwitcher === "hidden" ? item.viewSwitcher : "header";
    const vsStyle = item.viewStyle === "dots" || item.viewStyle === "select" || item.viewStyle === "icons" ? item.viewStyle : "tabs";
    const viewLabelMode = item.viewLabelMode === "label" || item.viewLabelMode === "icon" ? item.viewLabelMode : "both";
    const viewMetaMap = item.viewMeta || {};
    const viewData = (k: string) => {
        const vd = byKey.get(k);
        const meta = viewMetaMap[k] || {};
        const label = String(meta.label || vd?.title || k).trim() || k;
        const icon = String(meta.icon || "").trim();
        return {label, icon};
    };
    const viewsAttr = viewExtra ? ` data-dash-views="${esc(attached.join(","))}" data-view-switcher="${esc(vsPos)}" data-view-style="${esc(vsStyle)}"${viewLabelMode !== "both" ? ` data-view-label-mode="${esc(viewLabelMode)}"` : ""}${item.viewHover ? ' data-view-hover="true"' : ""}${item.viewRotate ? ` data-view-rotate="${item.viewRotate}"` : ""}${item.viewSwipe ? ` data-view-swipe="true"` : ""}` : "";
    const viewBtnHTML = (k: string) => {
        const {label: rawLabel, icon} = viewData(k);
        const label = esc(rawLabel);
        const active = k === activeKey;
        if (vsStyle === "dots") {
            return `<button type="button" class="syfe-dash-viewdot${active ? " is-active" : ""}" data-dash-action="dash-card-view" data-view-key="${esc(k)}" title="切换到「${label}」" aria-label="${label}"></button>`;
        }
        const showIcon = viewLabelMode !== "label" && !!icon;
        const showText = viewLabelMode !== "icon" || !icon;
        const iconHtml = showIcon ? `<span class="syfe-dash-viewicon">${esc(icon)}</span>` : "";
        if (vsStyle === "icons") {
            const glyph = icon || rawLabel.slice(0, 1);
            return `<button type="button" class="syfe-dash-viewiconbtn${active ? " is-active" : ""}" data-dash-action="dash-card-view" data-view-key="${esc(k)}" title="切换到「${label}」" aria-label="${label}">${esc(glyph)}</button>`;
        }
        return `<button type="button" class="syfe-dash-viewtab${active ? " is-active" : ""}" data-dash-action="dash-card-view" data-view-key="${esc(k)}" title="切换到「${label}」">${iconHtml}${showText ? `<span class="syfe-dash-viewlabel">${label}</span>` : ""}</button>`;
    };
    let switcher = "";
    if (viewExtra && vsPos !== "hidden") {
        const hoverCls = item.viewHover ? " is-hover" : "";
        if (vsStyle === "select") {
            switcher = `<div class="syfe-dash-card-views is-select${vsPos === "corner" ? " is-corner" : ""}${hoverCls}"><select class="b3-select syfe-dash-viewselect" data-dash-view-select="${esc(def.key)}" title="切换卡片视图">${attached.map(k => {
                const {label} = viewData(k);
                return `<option value="${esc(k)}"${k === activeKey ? " selected" : ""}>${esc(label)}</option>`;
            }).join("")}</select></div>`;
        } else {
            switcher = `<div class="syfe-dash-card-views is-${vsStyle}${vsPos === "corner" ? " is-corner" : ""}${hoverCls}" data-view-bar="${esc(vsPos)}">${attached.map(viewBtnHTML).join("")}</div>`;
        }
    }
    const narrowCls = `${item.narrowHidden ? " is-narrow-hidden" : ""}${item.narrowCollapsed ? " is-narrow-collapsed" : ""}${item.narrowHeight !== undefined ? " has-narrow-height" : ""}`;
    return `<div class="syfe-start__dash-card${wide ? " syfe-start__dash-card--wide" : ""}${styleBits.length ? " has-card-style" : ""}${cs?.accent ? " has-card-accent" : ""}${cs?.tint ? " has-card-tint" : ""}${cs?.hideTitle ? " is-title-hidden" : ""}${pinned ? " is-pinned" : ""}${sharedPin ? " is-shared-pin" : ""}${viewExtra ? " has-card-views" : ""}${narrowCls}" data-dash-card="${esc(def.key)}" data-dash-active-view="${esc(activeKey)}"${sharedPin ? ` data-shared-pin="true"` : ""}${viewsAttr} data-hidden="${hidden ? "true" : "false"}" data-wide="${wide ? "true" : "false"}" data-pinned="${pinned ? "true" : "false"}"${item.narrowHidden ? ` data-narrow-hidden="true"` : ""}${item.narrowOrder !== undefined ? ` data-narrow-order="${item.narrowOrder}"` : ""}${item.narrowHeight !== undefined ? ` data-narrow-height="${item.narrowHeight}"` : ""}${item.narrowCollapsed ? ` data-narrow-collapsed="true"` : ""} draggable="false"${styleAttr}>
        <div class="syfe-dash-card-tools">
            <span class="syfe-dash-card-drag" title="拖动卡片调整顺序（自由画布下可拖动定位）">⠿</span>
            ${sharedPin ? "" : `<button type="button" class="b3-button b3-button--text" data-dash-action="dash-up" title="上移">↑</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-down" title="下移">↓</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-wide" title="切换单列 / 双列宽度">${wide ? "常规" : "加宽"}</button>
            <button type="button" class="b3-button b3-button--text syfe-dash-pin${pinned ? " is-active" : ""}" data-dash-action="dash-pin" title="${pinned ? "取消固定" : "固定到顶部并保持可见"}">${pinned ? "📌" : "📍"}</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-shared-pin" title="固定到所有面板共享（定义、样式、自由画布位置共用）">🌐</button>`}
            ${sharedPin ? `<button type="button" class="b3-button b3-button--text syfe-dash-pin is-active" data-dash-action="dash-shared-pin" title="取消所有面板共享固定">🌐</button>` : ""}
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-card-style" title="自定义这张卡的背景 / 毛玻璃 / 圆角">🎨</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-card-to-dock" title="在右侧栏打开这张卡">右栏</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-card-pop" title="在浮动窗口单独打开这张卡">浮窗</button>
            ${sharedPin ? "" : `<button type="button" class="b3-button b3-button--text" data-dash-action="dash-card-narrow" title="窄屏 / 移动端覆写：隐藏、排序、高度、默认折叠">📱</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-card-views" title="多视图：把其他卡片并入本卡片切换显示">🗂</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-hide" title="显示 / 隐藏卡片">${hidden ? "显示" : "隐藏"}</button>`}
        </div>
        <div class="syfe-dash-card-head">${switcher}<div class="syfe-start__dash-title">${esc(titleText)}${hint}</div><span class="syfe-dash-narrow-move"><button type="button" data-dash-action="narrow-move-up" title="窄屏上移">↑</button><button type="button" data-dash-action="narrow-move-down" title="窄屏下移">↓</button></span><button type="button" class="syfe-dash-narrow-expand" data-dash-action="narrow-expand" title="展开 / 收起这张卡片">▸ 展开</button></div>
        ${activeDef.body(plugin)}
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--e" data-dash-resize="e" title="拖动调整宽度（右边缘）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--w" data-dash-resize="w" title="拖动调整宽度（左边缘）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--n" data-dash-resize="n" title="拖动调整高度（上边缘）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--s" data-dash-resize="s" title="拖动调整高度（下边缘）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--ne" data-dash-resize="ne" title="拖动调整大小（右上角）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--nw" data-dash-resize="nw" title="拖动调整大小（左上角）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--se" data-dash-resize="se" title="拖动调整大小（右下角）"></span>
        <span class="syfe-dash-resize-handle syfe-dash-resize-handle--sw" data-dash-resize="sw" title="拖动调整大小（左下角）"></span>
        <span class="syfe-dash-narrow-resize" data-dash-narrow-resize title="拖动调整窄屏卡片高度"></span>
    </div>`;
}

/** 渲染「今日概览」分区；数据异步补齐（缓存命中时直接出数）。 */
export function startDashboardSectionHTML(plugin?: any): string {
    void refreshDashboardStats(plugin);
    if (!randomDoc) void refreshRandomDoc();
    ensureClockTicker();
    window.setTimeout(() => {
        const ta = document.querySelector("[data-dash-note-input]") as HTMLTextAreaElement | null;
        const pv = document.getElementById("syfe-dash-note-preview");
        if (ta && pv && !pv.dataset.rendered) {
            pv.dataset.rendered = "1";
            void renderNotePreview(pv, ta.value);
        }
        const calcInput = document.getElementById("syfe-dash-calc-input") as HTMLInputElement | null;
        if (calcInput && calcInput.value.trim()) updateCalcResult(calcInput.value);
    }, 0);
    const byKey = new Map(DASH_CARD_DEFS.map(def => [def.key, def]));
    const st = loadPanelsState();
    const activePanel = activeDashPanel(st);
    dashRenderedPanelId = activePanel.id;
    const singleKeyRaw = activePanel.singleCard || "";
    const singleDef = singleKeyRaw ? byKey.get(singleKeyRaw) || null : null;
    const singleKey = singleDef ? singleKeyRaw : "";
    const singleMode = !!singleKey;
    const cardStyles = activePanel.cardStyles || {};
    const sharedMap = st.sharedPins || {};
    const sharedEntries = Object.values(sharedMap);
    const sharedKeys = new Set(sharedEntries.map(e => e.key));
    const layoutItems = activePanel.cards
        .filter(item => !sharedKeys.has(item.key))
        .slice()
        .sort((a, b) => (b.pinned ? 1 : 0) - (a.pinned ? 1 : 0));
    let cards = "";
    if (singleMode && singleDef) {
        const ownItem = activePanel.cards.find(item => item.key === singleKey);
        const sharedEntry = sharedMap[singleKey];
        let baseItem: DashLayoutItem = ownItem
            || (sharedEntry ? sharedPinToLayoutItem(sharedEntry) : {key: singleKey, hidden: false, wide: true, pinned: false});
        const cleanItem: DashLayoutItem = {...baseItem, hidden: false, wide: true, pinned: false};
        delete cleanItem.narrowHidden;
        delete cleanItem.narrowOrder;
        delete cleanItem.narrowHeight;
        delete cleanItem.narrowCollapsed;
        const styles = sharedEntry ? {[singleKey]: sharedEntry.style || {}} : cardStyles;
        cards = dashCardHTML(singleDef, cleanItem, plugin, styles, !!sharedEntry);
    } else {
        cards = [
            ...sharedEntries.map(entry => {
                const def = byKey.get(entry.key);
                return def ? dashCardHTML(def, sharedPinToLayoutItem(entry), plugin, entry.style ? {[entry.key]: entry.style} : undefined, true) : "";
            }),
            ...layoutItems.map(item => {
                const def = byKey.get(item.key);
                return def ? dashCardHTML(def, item, plugin, cardStyles) : "";
            }),
        ].join("");
    }
    window.setTimeout(() => {
        const dash = document.querySelector(".syfe-start__dash") as HTMLElement | null;
        if (dash && !singleMode) applyFreeLayout(dash, loadFreeState());
        else dash?.classList.remove("is-free");
        void refreshHearthExtraCards(plugin);
    }, 30);
    const ap = activeDashAppearance();
    const bgHtml = dashBgLayerHTML(ap);
    const sectionStyle = `--syfe-dash-card-alpha:${ap.cardOpacity};--syfe-dash-card-bg:color-mix(in srgb, var(--b3-theme-background, #ffffff) ${Math.round(ap.cardOpacity * 100)}%, transparent);--syfe-dash-card-blur:${ap.cardBlur}px;--syfe-dash-card-radius:${ap.cardRadius}px;--syfe-dash-banner-h:${ap.bannerHeight}px;--syfe-dash-accent:${ap.accent};--syfe-dash-narrow-below:${ap.narrowBelow}px;--syfe-dash-cols:${ap.columns};--syfe-dash-gap:${ap.gap}px;${ap.rowHeight > 0 ? `--syfe-dash-row-h:${ap.rowHeight}px;` : ""}${ap.maxWidth > 0 ? `--syfe-dash-maxw:${ap.maxWidth}px;` : ""}`;
    const iconRaw = ap.titleIcon.trim();
    const remoteIconBlocked = isRemoteHttpUrl(iconRaw) && isExternalCallsDisabled();
    const lucideMatch = /^lucide:([a-z0-9_-]+)$/i.exec(iconRaw);
    const lucideHtml = lucideMatch ? lucideIconSVG(lucideMatch[1]) : null;
    const iconHtml = iconRaw && !remoteIconBlocked
        ? (lucideHtml
            ? lucideHtml
            : /^(https?:|data:|blob:|file:|assets\/|data\/assets\/|\/)/i.test(iconRaw)
                ? `<img class="syfe-dash-title-icon is-image" src="${esc(resolveDashBgImage(iconRaw))}" alt="">`
                : `<span class="syfe-dash-title-icon is-text">${esc(iconRaw)}</span>`)
        : `<svg><use xlink:href="#iconCalendar"></use></svg>`;
    const mobileCfg = loadDashMobileSettings();
    const perf = mobileCfg.perf === "auto" ? (isMobileFrontend() ? "balanced" : "full") : mobileCfg.perf;
    const sectionClass = `syfe-start__section syfe-dash-section syfe-dash-design-${ap.design} syfe-dash-scheme-${ap.terminalScheme}${bgHtml ? " has-dash-bg" : ""}${ap.compact ? " is-compact" : ""} is-density-${ap.density}${ap.design === "terminal" ? " has-dash-bg" : ""}${ap.fitPage ? " is-fit-page" : ""}${ap.skyDrift ? " sky-drift" : ""}${ap.mobileStack ? " mobile-stack" : ""}${ap.maxWidth > 0 ? " has-dash-maxw" : ""}${ap.rowHeight > 0 ? " has-row-height" : ""}${ap.chromeHover ? " chrome-hover" : ""}${ap.design === "terminal" && ap.terminalText ? " is-terminal-text" : ""}${perf !== "full" ? ` perf-${perf}` : ""}${dashPhonePreview ? " is-phone-preview" : ""}${singleMode ? " is-single-card" : ""}`;
    return `<section class="${sectionClass}" data-section="dashboard" data-dash-design="${ap.design}"${singleMode ? ` data-single-card="${esc(singleKey)}"` : ""}${ap.design === "terminal" ? ' tabindex="0"' : ""} style="${sectionStyle}">
        ${bgHtml}
        <div class="syfe-start__section-head">
            ${iconHtml}
            <span class="syfe-dash-title-text">${esc(ap.title.trim() || "今日概览")}</span>
            <span class="syfe-start__count">${new Date().toLocaleDateString("zh-CN")}</span>
            ${dashPanelsHTML()}
            <span class="syfe-dash-layout-actions">
                <button class="b3-button b3-button--text syfe-dash-layout-reset" data-dash-action="layout-reset" hidden>恢复默认</button>
                <button class="b3-button b3-button--text" data-dash-action="dash-appearance" title="背景壁纸与卡片毛玻璃外观">外观</button>
                <button class="b3-button b3-button--text" data-dash-action="dash-backup" title="导出 / 导入面板配置">备份</button>
                ${singleMode
                    ? `<button class="b3-button b3-button--text" data-dash-action="dash-single-style" title="编辑这张单卡片的标题、样式与多视图">✎ 单卡设置</button>`
                    : `<button class="b3-button b3-button--text" data-dash-action="dash-wizard" title="根据当前库内容推荐卡片布局">向导</button>
                <button class="b3-button b3-button--text${dashPhonePreview ? " is-active" : ""}" data-dash-action="dash-phone-preview" title="按手机宽度预览窄屏单列布局">${dashPhonePreview ? "退出预览" : "手机预览"}</button>
                <button class="b3-button b3-button--text syfe-dash-free-btn" data-dash-action="layout-free" title="自由画布：卡片可任意拖拽定位">自由画布</button>
                <button class="b3-button b3-button--text syfe-dash-layout-btn" data-dash-action="layout-toggle" title="调整卡片顺序与显隐">布局</button>`}
            </span>
        </div>
        <div class="syfe-start__dash${singleMode ? " is-single" : ""}">${cards}</div>
    </section>`;
}

/** 后台取数并就地刷新（不重绘整个页签，避免打断搜索框输入）。 */
export async function refreshDashboardStats(plugin?: any): Promise<void> {
    if (loading) return;
    loading = true;
    try {
        const day = todayStamp();
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - 370);
        const cutoff = dayStampOf(cutoffDate);
        const monthStart = `${day.slice(0, 6)}01`;
        const nowDate = new Date();
        const weekStartDate = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate() - ((nowDate.getDay() + 6) % 7));
        const weekStart = dayStampOf(weekStartDate);
        const [total, todayNew, todayUpdated, recent, activity, blockTypes, monthNew, weekNew, weekUpdated, monthActiveDays, totalChars, tags] = await Promise.all([
            querySQL("SELECT COUNT(*) AS n FROM blocks WHERE type = 'd'"),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND substr(created, 1, 8) = '${day}'`),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND substr(updated, 1, 8) = '${day}'`),
            querySQL("SELECT id, content, hpath, updated FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 6"),
            querySQL(`SELECT substr(created, 1, 8) AS day, COUNT(*) AS n FROM blocks WHERE type = 'd' AND created >= '${cutoff}' GROUP BY day ORDER BY day`),
            querySQL("SELECT type, COUNT(*) AS n FROM blocks GROUP BY type"),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND created >= '${monthStart}'`),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND substr(created, 1, 8) >= '${weekStart}'`),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND substr(updated, 1, 8) >= '${weekStart}'`),
            querySQL(`SELECT COUNT(DISTINCT substr(updated, 1, 8)) AS n FROM blocks WHERE type = 'd' AND substr(updated, 1, 8) >= '${monthStart}'`),
            querySQL("SELECT COALESCE(SUM(length(content)), 0) AS n FROM blocks WHERE type IN ('p','h','c','l','i','t')"),
            listNativeTagStats(),
        ]);
        const blocksByType: Record<string, number> = {};
        for (const row of blockTypes || []) {
            const type = String(row?.type || "");
            if (type) blocksByType[type] = Number(row?.n) || 0;
        }
        cached = {
            total: Number(total?.[0]?.n) || 0,
            todayNew: Number(todayNew?.[0]?.n) || 0,
            todayUpdated: Number(todayUpdated?.[0]?.n) || 0,
            recent: (recent || []).map((r: any) => ({
                id: String(r.id || ""),
                title: String(r.content || ""),
                hpath: String(r.hpath || ""),
                updated: String(r.updated || ""),
            })),
            activity: (activity || []).map((r: any) => ({
                day: String(r.day || ""),
                count: Number(r.n) || 0,
            })),
            blocksByType,
            monthNew: Number(monthNew?.[0]?.n) || 0,
            weekNew: Number(weekNew?.[0]?.n) || 0,
            weekUpdated: Number(weekUpdated?.[0]?.n) || 0,
            monthActiveDays: Number(monthActiveDays?.[0]?.n) || 0,
            totalChars: Number(totalChars?.[0]?.n) || 0,
            topTags: Array.isArray(tags) ? tags.slice(0, 14) : [],
        };
        // 近 90 天已覆盖整月的直接入缓存，供月历翻月使用；不完整月份留给翻月时单独查。
        for (const item of cached.activity) {
            const mk = item.day.slice(0, 6);
            if (`${mk}01` < cutoff) continue;
            let map = monthActivityCache.get(mk);
            if (!map) {
                map = new Map<string, number>();
                monthActivityCache.set(mk, map);
            }
            map.set(item.day, item.count);
        }
        const setAll = (id: string, fn: (el: HTMLElement) => void) => {
            document.querySelectorAll<HTMLElement>(`[id="${id}"]`).forEach(fn);
        };
        const setText = (id: string, text: string) => setAll(id, el => { el.textContent = text; });
        const setNum = (id: string, n: number) => setText(id, String(n));
        setNum("syfe-dash-total", cached.total);
        setNum("syfe-dash-new", cached.todayNew);
        setNum("syfe-dash-updated", cached.todayUpdated);
        setAll("syfe-dash-blocks", el => { el.innerHTML = blockStatsHTML(cached); });
        setAll("syfe-dash-week", el => { el.innerHTML = weekStatsHTML(cached); });
        setAll("syfe-dash-tags", el => { el.innerHTML = tagCloudHTML(cached); });
        setAll("syfe-dash-recent", el => { el.innerHTML = recentRows(cached); });
        setAll("syfe-dash-heat", el => { el.innerHTML = heatmapHTML(cached); });
        setAll("syfe-dash-minical", el => { el.innerHTML = miniCalendarHTML(); });
        void loadMiniMonthActivity();
        setAll("syfe-dash-todayplan", el => { el.innerHTML = todayPlanHTML(); });
        if (document.querySelector('[id="syfe-dash-favorites"]')) {
            await hydrateFavoriteIcons();
            setAll("syfe-dash-favorites-list", el => { el.innerHTML = favoritesCardHTML(); });
        }
        setAll("syfe-dash-upcoming", el => { el.innerHTML = upcomingCardHTML(); });
        if (plugin) {
            try {
                const entries = await listDailyLogs(plugin);
                dashLogDates = new Set(entries.map(e => e.date));
                setAll("syfe-dash-dlog", el => { el.innerHTML = dailyLogCardHTML(entries, summarizeLogs(entries, 7), dailyLogStreak(entries)); });
                setAll("syfe-dash-minical", el => { el.innerHTML = miniCalendarHTML(); });
            } catch {
                setAll("syfe-dash-dlog", el => { el.textContent = "每日记录读取失败"; });
            }
        }
        if (plugin) void loadDashboardTasks(plugin);
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 今日概览取数失败:", e);
        document.querySelectorAll<HTMLElement>('[id="syfe-dash-recent"]').forEach(el => { el.innerHTML = `<div class="syfe-start__dash-empty">统计失败：${esc((e as Error)?.message || e)}</div>`; });
        document.querySelectorAll<HTMLElement>('[id="syfe-dash-heat"]').forEach(el => { el.innerHTML = `<div class="syfe-start__dash-empty">统计失败</div>`; });
        document.querySelectorAll<HTMLElement>('[id="syfe-dash-dlog"]').forEach(el => { el.textContent = "统计失败"; });
        document.querySelectorAll<HTMLElement>('[id="syfe-dash-tags"]').forEach(el => { el.innerHTML = `<div class="syfe-start__dash-empty">统计失败</div>`; });
    } finally {
        loading = false;
    }
}

let activeDragKey = "";
let dashPhonePreview = false;
let dashSwipeState: {card: HTMLElement; x: number; y: number} | null = null;
const dashRotateLast = new Map<string, number>();
let dashRotateHooked = false;

function syncDashNarrow(root: ParentNode = document): void {
    root.querySelectorAll(".syfe-dash-section").forEach(sec => {
        const dash = sec.querySelector(".syfe-start__dash") as HTMLElement | null;
        if (!dash) return;
        dashPhonePreview = sec.classList.contains("is-phone-preview");
        const threshold = parseFloat(getComputedStyle(sec).getPropertyValue("--syfe-dash-narrow-below")) || 700;
        const w = dash.clientWidth || sec.clientWidth || 0;
        const auto = sec.classList.contains("mobile-stack") && w > 0 && w < threshold - 1;
        const narrow = dashPhonePreview || auto;
        dash.classList.toggle("is-narrow", narrow);
        sec.classList.toggle("is-narrow-wrap", narrow);
    });
}

function ensureDashRotationTicker(plugin?: any): void {
    if (dashRotateHooked) return;
    dashRotateHooked = true;
    window.setInterval(() => {
        if (document.hidden) return;
        if (document.querySelector(".b3-dialog--open, .syfe-dash-card.is-free-dragging")) return;
        const cards = Array.from(document.querySelectorAll(".syfe-start__dash-card[data-view-rotate]")) as HTMLElement[];
        if (!cards.length) return;
        const now = Date.now();
        for (const card of cards) {
            if (card.matches(":hover")) continue;
            const interval = (Number(card.dataset.viewRotate) || 0) * 1000;
            if (interval < 3000) continue;
            const key = card.dataset.dashCard || "";
            if (!key) continue;
            const last = dashRotateLast.get(key);
            if (last === undefined) {
                dashRotateLast.set(key, now);
                continue;
            }
            if (now - last < interval) continue;
            dashRotateLast.set(key, now);
            const views = (card.dataset.dashViews || "").split(",").filter(Boolean);
            if (views.length < 2) continue;
            const active = card.dataset.dashActiveView || views[0];
            const next = views[(Math.max(0, views.indexOf(active)) + 1) % views.length];
            const st = loadPanelsState();
            if (!setDashCardActiveView(st, key, next)) continue;
            savePanelsState(st);
            rerenderDashboardSection(plugin);
            break;
        }
    }, 1000);
}

function clearDashDropMarks(root: ParentNode): void {
    root.querySelectorAll(".syfe-start__dash-card.is-drop-before, .syfe-start__dash-card.is-drop-after").forEach(card => {
        card.classList.remove("is-drop-before", "is-drop-after");
    });
}

/** 布局编辑态的卡片拖拽排序（HTML5 DnD，事件委托到新标签页 body，重绘后仍生效）。 */
export function bindStartDashboardDrag(root: HTMLElement): void {
    const initialDash = root.querySelector(".syfe-start__dash") as HTMLElement | null;
    if (initialDash) applyFreeLayout(initialDash, loadFreeState());
    window.setTimeout(() => syncDashNarrow(root), 0);
    if (typeof ResizeObserver !== "undefined") {
        try {
            const ro = new ResizeObserver(() => syncDashNarrow(root));
            ro.observe(root);
        } catch { /* ignore */ }
    }
    root.addEventListener("pointerdown", (e: PointerEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target || target.closest("button,input,select,textarea,a,[contenteditable='true']")) { dashSwipeState = null; return; }
        const swipeCard = target.closest("[data-dash-card][data-view-swipe='true']") as HTMLElement | null;
        dashSwipeState = swipeCard ? {card: swipeCard, x: e.clientX, y: e.clientY} : null;
        const narrowHandle = target.closest("[data-dash-narrow-resize]") as HTMLElement | null;
        if (narrowHandle) {
            const nCard = narrowHandle.closest("[data-dash-card]") as HTMLElement | null;
            const nDash = nCard?.closest(".syfe-start__dash") as HTMLElement | null;
            if (!nCard || !nDash?.classList.contains("is-narrow")) return;
            e.preventDefault();
            const startY = e.clientY;
            const startH = nCard.getBoundingClientRect().height;
            const nKey = nCard.dataset.dashCard || "";
            let nh = Math.round(startH);
            nCard.classList.add("is-narrow-resizing", "has-narrow-height");
            const onNarrowMove = (ev: PointerEvent) => {
                nh = Math.max(60, Math.min(1400, Math.round(startH + ev.clientY - startY)));
                nCard.style.setProperty("--syfe-narrow-height", `${nh}px`);
            };
            const onNarrowUp = () => {
                window.removeEventListener("pointermove", onNarrowMove);
                window.removeEventListener("pointerup", onNarrowUp);
                nCard.classList.remove("is-narrow-resizing");
                const st = loadPanelsState();
                const item = activeDashPanel(st).cards.find(c => c.key === nKey);
                if (item) {
                    item.narrowHeight = nh;
                    savePanelsState(st);
                }
            };
            window.addEventListener("pointermove", onNarrowMove);
            window.addEventListener("pointerup", onNarrowUp);
            return;
        }
        const resizeHandle = target.closest("[data-dash-resize]") as HTMLElement | null;
        if (resizeHandle) {
            const rCard = resizeHandle.closest("[data-dash-card]") as HTMLElement | null;
            const rDash = rCard?.closest(".syfe-start__dash") as HTMLElement | null;
            if (!rCard || !rDash?.classList.contains("is-free")) return;
            e.preventDefault();
            const rst = loadFreeState();
            const rKey = rCard.dataset.dashCard || "";
            const dir = String(resizeHandle.dataset.dashResize || "e").toLowerCase();
            const canW = dir.includes("e") || dir.includes("w");
            const canH = dir.includes("n") || dir.includes("s");
            const origW = rCard.offsetWidth;
            const origH = rCard.offsetHeight;
            const origX = rCard.offsetLeft;
            const origY = rCard.offsetTop;
            const startX = e.clientX;
            const startY = e.clientY;
            const maxW = rDash.clientWidth || rDash.parentElement?.clientWidth || 1200;
            const minW = 180;
            const minH = 80;
            const snapTargets = (axis: "x" | "y"): number[] => {
                const out: number[] = [0];
                rDash.querySelectorAll<HTMLElement>("[data-dash-card]").forEach(o => {
                    if (o === rCard || o.dataset.hidden === "true" || o.style.display === "none") return;
                    if (axis === "x") {
                        out.push(o.offsetLeft, o.offsetLeft + o.offsetWidth);
                    } else {
                        out.push(o.offsetTop, o.offsetTop + o.offsetHeight);
                    }
                });
                return out;
            };
            const snapVal = (val: number, targets: number[], threshold = 8.01): number => {
                let best = val;
                let bestD = threshold;
                for (const t of targets) {
                    const d = Math.abs(t - val);
                    if (d < bestD) { bestD = d; best = t; }
                }
                return best;
            };
            rCard.classList.add("is-free-resizing");
            const onResizeMove = (ev: PointerEvent) => {
                const dx = ev.clientX - startX;
                const dy = ev.clientY - startY;
                if (canW) {
                    if (dir.includes("w")) {
                        const rightEdge = origX + origW;
                        let nw = Math.max(minW, Math.min(origW - dx, rightEdge));
                        let left = rightEdge - nw;
                        left = Math.round(snapVal(left, snapTargets("x")));
                        left = Math.max(0, Math.min(rightEdge - minW, left));
                        nw = rightEdge - left;
                        rCard.style.left = `${left}px`;
                        rCard.style.width = `${nw}px`;
                    } else {
                        let nw = Math.max(minW, Math.min(maxW - origX, origW + dx));
                        const right = Math.round(snapVal(origX + nw, [...snapTargets("x"), maxW]));
                        nw = Math.max(minW, Math.min(maxW - origX, right - origX));
                        rCard.style.left = `${origX}px`;
                        rCard.style.width = `${nw}px`;
                    }
                }
                if (canH) {
                    rCard.classList.add("has-free-height");
                    if (dir.includes("n")) {
                        const bottomEdge = origY + origH;
                        let nh = Math.max(minH, Math.min(origH - dy, bottomEdge));
                        let top = bottomEdge - nh;
                        top = Math.round(snapVal(top, snapTargets("y")));
                        top = Math.max(0, Math.min(bottomEdge - minH, top));
                        nh = bottomEdge - top;
                        rCard.style.top = `${top}px`;
                        rCard.style.height = `${nh}px`;
                    } else {
                        let nh = Math.max(minH, origH + dy);
                        const bottom = Math.round(snapVal(origY + nh, snapTargets("y")));
                        nh = Math.max(minH, bottom - origY);
                        rCard.style.height = `${nh}px`;
                    }
                } else if (canW && rCard.classList.contains("has-free-height")) {
                    rCard.style.height = `${origH}px`;
                }
                updateFreeDashHeight(rDash);
            };
            const onResizeUp = () => {
                window.removeEventListener("pointermove", onResizeMove);
                window.removeEventListener("pointerup", onResizeUp);
                rCard.classList.remove("is-free-resizing");
                const prev = rst.positions[rKey] || {x: rCard.offsetLeft, y: rCard.offsetTop};
                const nextPos: {x: number; y: number; w?: number; h?: number} = {
                    ...prev,
                    x: rCard.offsetLeft,
                    y: rCard.offsetTop,
                    w: rCard.offsetWidth,
                };
                if (canH) nextPos.h = Math.max(minH, rCard.offsetHeight);
                rst.positions[rKey] = nextPos;
                saveFreeState(rst);
                if (rCard.dataset.sharedPin === "true") saveSharedPinPos(rKey, nextPos);
                updateFreeDashHeight(rDash);
            };
            window.addEventListener("pointermove", onResizeMove);
            window.addEventListener("pointerup", onResizeUp);
            return;
        }
        const handle = target.closest(".syfe-dash-card-drag") as HTMLElement | null;
        const card = handle?.closest("[data-dash-card]") as HTMLElement | null;
        const dash = card?.closest(".syfe-start__dash") as HTMLElement | null;
        if (!handle || !card || !dash?.classList.contains("is-free")) return;
        e.preventDefault();
        const st = loadFreeState();
        const key = card.dataset.dashCard || "";
        const origX = card.offsetLeft;
        const origY = card.offsetTop;
        const startX = e.clientX;
        const startY = e.clientY;
        card.classList.add("is-free-dragging");
        const onMove = (ev: PointerEvent) => {
            const rawX = Math.max(0, origX + ev.clientX - startX);
            const rawY = Math.max(0, origY + ev.clientY - startY);
            const snapped = snapFreeCardMove(dash, card, rawX, rawY);
            card.style.left = `${snapped.x}px`;
            card.style.top = `${snapped.y}px`;
            updateFreeDashHeight(dash);
        };
        const onUp = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onUp);
            card.classList.remove("is-free-dragging");
            st.positions[key] = {...(st.positions[key] || {}), x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth};
            saveFreeState(st);
            if (card.dataset.sharedPin === "true") {
                const prevShared = loadPanelsState().sharedPins?.[key]?.pos;
                saveSharedPinPos(key, {x: card.offsetLeft, y: card.offsetTop, w: card.offsetWidth, ...(prevShared?.h ? {h: prevShared.h} : {})});
            }
            updateFreeDashHeight(dash);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onUp);
    });
    root.addEventListener("pointerup", (e: PointerEvent) => {
        if (!dashSwipeState) return;
        const {card, x, y} = dashSwipeState;
        dashSwipeState = null;
        const dx = e.clientX - x;
        const dy = e.clientY - y;
        if (Math.abs(dx) < 60 || Math.abs(dx) < Math.abs(dy) * 1.3) return;
        const views = (card.dataset.dashViews || "").split(",").filter(Boolean);
        if (views.length < 2) return;
        const primary = card.dataset.dashCard || "";
        const active = card.dataset.dashActiveView || views[0];
        const idx = Math.max(0, views.indexOf(active));
        const next = views[(idx + (dx < 0 ? 1 : -1) + views.length) % views.length];
        const st = loadPanelsState();
        if (setDashCardActiveView(st, primary, next)) savePanelsState(st);
        dashRotateLast.set(primary, Date.now());
        rerenderDashboardSection((window as any).syfePlugin);
        if (next === "tasks") void loadDashboardTasks((window as any).syfePlugin);
    });
    root.addEventListener("dragstart", (e: DragEvent) => {
        const target = e.target as HTMLElement | null;
        const card = target?.closest("[data-dash-card]") as HTMLElement | null;
        const dash = card?.closest(".syfe-start__dash") as HTMLElement | null;
        if (dash?.classList.contains("is-free")) {
            e.preventDefault();
            return;
        }
        if (!card || !dash?.classList.contains("is-editing")) return;
        if (target?.closest("button,input,select,textarea,a,[contenteditable='true']")) {
            e.preventDefault();
            return;
        }
        activeDragKey = card.dataset.dashCard || "";
        if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = "move";
            e.dataTransfer.setData("text/plain", activeDragKey);
        }
        window.requestAnimationFrame(() => card.classList.add("is-dragging"));
    });
    root.addEventListener("dragover", (e: DragEvent) => {
        if (!activeDragKey) return;
        const target = e.target as HTMLElement | null;
        const card = target?.closest("[data-dash-card]") as HTMLElement | null;
        const dash = card?.closest(".syfe-start__dash") as HTMLElement | null;
        if (!card || !dash?.classList.contains("is-editing")) return;
        if ((card.dataset.dashCard || "") === activeDragKey) return;
        e.preventDefault();
        if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
        const rect = card.getBoundingClientRect();
        const cols = getComputedStyle(dash).gridTemplateColumns.split(" ").filter(Boolean).length;
        const after = cols > 1
            ? e.clientX > rect.left + rect.width / 2
            : e.clientY > rect.top + rect.height / 2;
        clearDashDropMarks(dash);
        card.classList.add(after ? "is-drop-after" : "is-drop-before");
    });
    root.addEventListener("drop", (e: DragEvent) => {
        if (!activeDragKey) return;
        const target = e.target as HTMLElement | null;
        const card = target?.closest("[data-dash-card]") as HTMLElement | null;
        const dash = card?.closest(".syfe-start__dash") as HTMLElement | null;
        if (!card || !dash?.classList.contains("is-editing")) return;
        e.preventDefault();
        const dragCard = dash.querySelector(`[data-dash-card="${CSS.escape(activeDragKey)}"]`) as HTMLElement | null;
        if (!dragCard || dragCard === card) return;
        const after = card.classList.contains("is-drop-after");
        card.parentElement?.insertBefore(dragCard, after ? card.nextSibling : card);
        activeDragKey = "";
        clearDashDropMarks(dash);
        dragCard.classList.remove("is-dragging");
        saveDashLayoutFromDom();
    });
    root.addEventListener("dragend", () => {
        const dash = root.querySelector(".syfe-start__dash.is-editing") as HTMLElement | null;
        if (dash) {
            clearDashDropMarks(dash);
            dash.querySelectorAll(".is-dragging").forEach(el => el.classList.remove("is-dragging"));
        }
        activeDragKey = "";
    });
}

function handleFavoriteTitlePropInput(target: HTMLElement | null): boolean {
    const field = target?.closest?.("[data-favorite-title-prop]") as HTMLInputElement | null;
    if (!field) return false;
    try {
        localStorage.setItem(FAV_TITLE_PROP_KEY, field.value.trim());
    } catch {
        // localStorage 不可用时只在本次运行生效
    }
    scheduleFavoritesReload();
    return true;
}

/** 今日概览内的输入事件：速记自动保存；查询卡输入即保存查询文本，回车运行。 */
export function bindStartDashboardInput(root: HTMLElement, plugin?: any): void {
    ensureDashRotationTicker(plugin);
    (window as any).syfePlugin = plugin || (window as any).syfePlugin;
    root.addEventListener("contextmenu", (e: MouseEvent) => {
        const target = e.target as HTMLElement | null;
        const activePlugin = plugin || (window as any).syfePlugin;
        if (handleHearthRssContextMenu(e, activePlugin)) return;
        if (handleHearthExtraContextMenu(e, activePlugin)) return;
        const btn = target?.closest?.(".syfe-dash-quick-btn, .syfe-dash-panel-select") as HTMLElement | null;
        if (!btn) return;
        e.preventDefault();
        if (btn.classList.contains("syfe-dash-quick-btn")) {
            const id = btn.dataset.panelId || "";
            if (id) switchDashboardById(id);
        }
        const p = plugin || (window as any).syfePlugin;
        window.setTimeout(() => openDashAppearanceDialog(p), 0);
    });
    // Folder 卡片触屏长按（550ms）同样弹出文件/文件夹菜单，对应 Hearth 触屏长按。
    let folderLpTimer = 0;
    let folderLpRow: HTMLElement | null = null;
    let folderLpX = 0;
    let folderLpY = 0;
    const cancelFolderLongPress = () => {
        if (folderLpTimer) window.clearTimeout(folderLpTimer);
        folderLpTimer = 0;
        folderLpRow = null;
    };
    root.addEventListener("pointerdown", (e: PointerEvent) => {
        if (e.pointerType !== "touch") return;
        const row = (e.target as HTMLElement | null)?.closest?.(".syfe-folder-file, .syfe-folder-row, .syfe-folder-crumb") as HTMLElement | null;
        if (!row) return;
        cancelFolderLongPress();
        folderLpRow = row;
        folderLpX = e.clientX;
        folderLpY = e.clientY;
        folderLpTimer = window.setTimeout(() => {
            const r = folderLpRow;
            folderLpRow = null;
            folderLpTimer = 0;
            if (!r) return;
            r.dispatchEvent(new MouseEvent("contextmenu", {bubbles: true, cancelable: true, clientX: folderLpX, clientY: folderLpY}));
        }, 550);
    });
    root.addEventListener("pointermove", (e: PointerEvent) => {
        if (!folderLpTimer) return;
        if (Math.abs(e.clientX - folderLpX) > 10 || Math.abs(e.clientY - folderLpY) > 10) cancelFolderLongPress();
    });
    root.addEventListener("pointerup", cancelFolderLongPress);
    root.addEventListener("pointercancel", cancelFolderLongPress);
    // 保存查询卡：拖动 DQL 表头右缘调整列宽，首次拖动冻结当前列宽并持久化。
    root.addEventListener("pointerdown", (e: PointerEvent) => {
        const handle = (e.target as HTMLElement | null)?.closest?.(".syfe-dash-query-col-resizer") as HTMLElement | null;
        if (!handle) return;
        const table = handle.closest("table.syfe-dash-query-table") as HTMLTableElement | null;
        if (!table) return;
        e.preventDefault();
        e.stopPropagation();
        const ths = Array.from(table.querySelectorAll(":scope > thead > tr > th")) as HTMLElement[];
        if (!ths.length) return;
        const colIndex = Number(handle.dataset.colIndex || 0);
        if (!Number.isInteger(colIndex) || colIndex < 0 || colIndex >= ths.length) return;
        const widths = ths.map(th => Math.max(40, Math.round(th.getBoundingClientRect().width)));
        table.classList.add("is-manual");
        let colgroup = table.querySelector(":scope > colgroup") as HTMLElement | null;
        if (!colgroup) {
            colgroup = document.createElement("colgroup");
            table.insertBefore(colgroup, table.firstChild);
        }
        const paintCols = () => {
            colgroup!.innerHTML = widths.map(w => `<col style="width:${Math.round(w)}px">`).join("");
            table.style.width = `${widths.reduce((sum, w) => sum + Math.round(w), 0)}px`;
        };
        paintCols();
        const startX = e.clientX;
        const startWidth = widths[colIndex] || 80;
        let moved = false;
        const onMove = (ev: PointerEvent) => {
            const next = Math.max(40, Math.round(startWidth + ev.clientX - startX));
            if (next === widths[colIndex]) return;
            widths[colIndex] = next;
            moved = true;
            const col = colgroup!.querySelectorAll("col")[colIndex] as HTMLElement | undefined;
            if (col) col.style.width = `${next}px`;
            else paintCols();
            table.style.width = `${widths.reduce((sum, w) => sum + Math.round(w), 0)}px`;
        };
        const onEnd = () => {
            window.removeEventListener("pointermove", onMove);
            window.removeEventListener("pointerup", onEnd);
            window.removeEventListener("pointercancel", onEnd);
            if (moved) saveDashQueryColWidths(widths);
        };
        window.addEventListener("pointermove", onMove);
        window.addEventListener("pointerup", onEnd);
        window.addEventListener("pointercancel", onEnd);
    });
    root.addEventListener("input", (e: Event) => {
        const target = e.target as HTMLElement | null;
        if (handleFavoriteTitlePropInput(target)) return;
        if (target && handleHearthExtraInput(target)) return;
        const calcNumFmt = target?.closest?.("[data-dash-calc-numfmt]") as HTMLSelectElement | null;
        if (calcNumFmt) {
            try {
                localStorage.setItem("syfe-calc-numfmt-v1", calcNumFmt.value === "comma" ? "comma" : "dot");
            } catch {
                // ignore
            }
            const exprInput = document.getElementById("syfe-dash-calc-input") as HTMLInputElement | null;
            if (exprInput) updateCalcResult(exprInput.value);
            return;
        }
        const noteInput = target?.closest?.("[data-dash-note-input]") as HTMLTextAreaElement | null;
        if (noteInput) {
            writeNoteText(noteInput.value);
            const preview = document.getElementById("syfe-dash-note-preview");
            if (preview) scheduleNotePreview(preview, noteInput.value);
            return;
        }
        const calcInput = target?.closest?.("[data-dash-calc-input]") as HTMLInputElement | null;
        if (calcInput) {
            writeCalcText(calcInput.value);
            updateCalcResult(calcInput.value);
            return;
        }
        const queryInput = target?.closest?.("[data-dash-query-input]") as HTMLTextAreaElement | null;
        if (queryInput) {
            writeDashQueryText(queryInput.value);
            return;
        }
        const ta = target?.closest?.("[data-dash-scratch]") as HTMLTextAreaElement | null;
        if (!ta) return;
        try {
            localStorage.setItem(SCRATCH_STORAGE, ta.value);
            const wrap = ta.closest(".syfe-start__scratch");
            const status = wrap?.querySelector(".syfe-start__scratch-status") as HTMLElement | null;
            if (status) status.textContent = "已保存";
        } catch {
            // localStorage 不可用时仍可输入，仅不持久化
        }
    });
    root.addEventListener("change", (e: Event) => {
        const target = e.target as HTMLElement | null;
        if (target && handleFavoriteTitlePropInput(target)) return;
        if (target) handleHearthExtraInput(target);
    });
    root.addEventListener("keydown", (e: KeyboardEvent) => {
        if (handleHearthExtraKeydown(e, plugin)) return;
        const target = e.target as HTMLElement | null;
        // Terminal 模式键盘导航：F1–F10 / 1–9 / [ ] 切换面板，Tab 在卡片间移动，v/V 切换多视图，z 缩放卡片，m 打开卡片设置，Esc 退出缩放
        const termSec = target?.closest?.(".syfe-dash-design-terminal") as HTMLElement | null;
        if (termSec) {
            const inField = !!target?.closest?.("input,textarea,select,[contenteditable='true']");
            const fMatch = /^F([1-9]|10)$/.exec(e.key);
            if (fMatch) {
                const idx = Number(fMatch[1]) - 1;
                const st = loadPanelsState();
                if (st.panels[idx]) {
                    e.preventDefault();
                    st.activeId = st.panels[idx].id;
                    savePanelsState(st);
                    rerenderDashboardSection(plugin);
                    showMessage(`Terminal：已切换到面板「${st.panels[idx].name}」`, 1500);
                }
                return;
            }
            if (e.key === "Escape") {
                const zoomed = termSec.querySelector(".syfe-start__dash-card.is-zoom");
                if (zoomed) {
                    zoomed.classList.remove("is-zoom");
                    e.preventDefault();
                }
                return;
            }
            if (inField) return;
            // 数字 1–9 直达面板；[ / ] 前后循环步进面板
            if (/^[1-9]$/.test(e.key) && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const idx = Number(e.key) - 1;
                const st = loadPanelsState();
                if (st.panels[idx] && st.panels[idx].id !== st.activeId) {
                    e.preventDefault();
                    st.activeId = st.panels[idx].id;
                    savePanelsState(st);
                    rerenderDashboardSection(plugin);
                    showMessage(`Terminal：面板 ${idx + 1}「${st.panels[idx].name}」`, 1500);
                }
                return;
            }
            if ((e.key === "[" || e.key === "]") && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const st = loadPanelsState();
                if (st.panels.length > 1) {
                    const curIdx = Math.max(0, st.panels.findIndex(p => p.id === st.activeId));
                    const nextIdx = (curIdx + (e.key === "]" ? 1 : -1) + st.panels.length) % st.panels.length;
                    e.preventDefault();
                    st.activeId = st.panels[nextIdx].id;
                    savePanelsState(st);
                    rerenderDashboardSection(plugin);
                    showMessage(`Terminal：面板 ${nextIdx + 1}「${st.panels[nextIdx].name}」`, 1500);
                }
                return;
            }
            const cards = Array.from(termSec.querySelectorAll(".syfe-start__dash-card")).filter(c => (c as HTMLElement).offsetParent !== null) as HTMLElement[];
            if (!cards.length) return;
            const cur = cards.find(c => c.classList.contains("is-kb-focus"));
            // v / V：切换当前聚焦卡片的多视图（下一视图 / 上一视图）
            if ((e.key === "v" || e.key === "V") && !e.ctrlKey && !e.metaKey && !e.altKey) {
                const card = cur || cards[0];
                const primary = card.dataset.dashCard || "";
                const views = (card.dataset.dashViews || "").split(",").map(s => s.trim()).filter(Boolean);
                if (primary && views.length > 1) {
                    e.preventDefault();
                    const activeView = card.dataset.dashActiveView || primary;
                    const vi = Math.max(0, views.indexOf(activeView));
                    const viewKey = views[(vi + (e.key === "V" ? -1 : 1) + views.length) % views.length];
                    const st = loadPanelsState();
                    if (setDashCardActiveView(st, primary, viewKey)) savePanelsState(st);
                    dashRotateLast.set(primary, Date.now());
                    rerenderDashboardSection(plugin);
                    if (viewKey === "tasks") void loadDashboardTasks(plugin);
                    if (viewKey === "calendar") void loadMiniMonthActivity();
                    window.setTimeout(() => {
                        const nextCard = Array.from(document.querySelectorAll<HTMLElement>(".syfe-start__dash-card")).find(c => c.dataset.dashCard === primary);
                        if (nextCard) {
                            document.querySelectorAll(".syfe-start__dash-card.is-kb-focus").forEach(c => c.classList.remove("is-kb-focus"));
                            nextCard.classList.add("is-kb-focus");
                            // 不调用 scrollIntoView：只让视图条自身横向滚动
                            const bar = nextCard.querySelector<HTMLElement>(".syfe-dash-card-views");
                            const active = bar?.querySelector<HTMLElement>(".is-active");
                            if (bar && active) bar.scrollLeft = Math.max(0, active.offsetLeft - Math.max(0, (bar.clientWidth - active.offsetWidth) / 2));
                        }
                    }, 30);
                    showMessage(`视图：${viewKey}`, 1200);
                }
                return;
            }
            if (e.key === "Tab") {
                e.preventDefault();
                const idx = cur ? cards.indexOf(cur) : -1;
                const next = cards[(idx + (e.shiftKey ? -1 : 1) + cards.length) % cards.length];
                cards.forEach(c => c.classList.remove("is-kb-focus"));
                next.classList.add("is-kb-focus");
                next.scrollIntoView({block: "nearest", behavior: "smooth"});
                return;
            }
            if (e.key === "z" || e.key === "Z") {
                e.preventDefault();
                const card = cur || cards[0];
                cards.forEach(c => c.classList.remove("is-kb-focus"));
                card.classList.add("is-kb-focus");
                card.classList.toggle("is-zoom");
                return;
            }
            if (e.key === "m" || e.key === "M") {
                e.preventDefault();
                const card = cur || cards[0];
                openDashCardStyleDialog(plugin, card.dataset.dashCard || "", card.dataset.sharedPin === "true");
                return;
            }
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
                if (!cur) return;
                e.preventDefault();
                const delta = e.key === "ArrowDown" ? 120 : -120;
                if (cur.scrollHeight > cur.clientHeight + 4) cur.scrollBy({top: delta, behavior: "smooth"});
                else cur.scrollIntoView({block: e.key === "ArrowDown" ? "center" : "nearest", behavior: "smooth"});
                return;
            }
        }
        if (!target?.matches?.("[data-dash-query-input]")) return;
        if (e.key !== "Enter") return;
        if (readDashQueryLang() === "js" && !(e.ctrlKey || e.metaKey)) return;
        e.preventDefault();
        void runDashboardQuery(plugin);
    });
    root.addEventListener("change", (e: Event) => {
        const target = e.target as HTMLElement | null;
        const langSel = target?.closest?.("[data-dash-query-lang]") as HTMLSelectElement | null;
        if (langSel) {
            writeDashQueryLang(langSel.value === "js" ? "js" : "dql");
            syncDashQueryLangDom(document);
            return;
        }
        const viewSel = target?.closest?.("[data-dash-view-select]") as HTMLSelectElement | null;
        if (viewSel) {
            const primary = viewSel.dataset.dashViewSelect || "";
            const viewKey = viewSel.value || "";
            if (!primary || !viewKey) return;
            const st = loadPanelsState();
            const item = activeDashPanel(st).cards.find(c => c.key === primary);
            if (item || st.sharedPins?.[primary]) {
                if (setDashCardActiveView(st, primary, viewKey)) savePanelsState(st);
            }
            dashRotateLast.set(primary, Date.now());
            rerenderDashboardSection(plugin);
            if (viewKey === "tasks") void loadDashboardTasks(plugin);
            if (viewKey === "calendar") void loadMiniMonthActivity();
            return;
        }
        const select = target?.closest?.("[data-dash-panel-select]") as HTMLSelectElement | null;
        if (!select) return;
        const st = loadPanelsState();
        if (!st.panels.some(p => p.id === select.value)) return;
        st.activeId = select.value;
        savePanelsState(st);
        rerenderDashboardSection(plugin);
    });
}

function openClockSettingsDialog(plugin: any): void {
    const cur = loadDashClockCfg();
    const dlg = new Dialog({
        title: "时钟设置",
        width: "460px",
        content: `<div class="b3-dialog__content syfe-clock-settings">
            <label class="syfe-clock-setting"><span>表盘</span><select class="b3-select" id="syfe-clock-set-face">${DASH_CLOCK_FACES.map(f => `<option value="${f}"${f === cur.face ? " selected" : ""}>${DASH_CLOCK_FACE_LABELS[f]}</option>`).join("")}</select></label>
            <label class="syfe-clock-setting"><span>日期格式</span><select class="b3-select" id="syfe-clock-set-date">${DASH_CLOCK_DATE_MODES.map(m => `<option value="${m}"${m === cur.dateMode ? " selected" : ""}>${DASH_CLOCK_DATE_LABELS[m]}</option>`).join("")}</select></label>
            <label class="syfe-clock-setting" id="syfe-clock-set-custom-row"><span>自定义格式</span><input class="b3-text-field fn__flex-1" id="syfe-clock-set-format" placeholder="YYYY-MM-DD HH:mm" value="${esc(cur.dateFormat)}"></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-clock-set-hour12"${cur.hour12 ? " checked" : ""}><span>12 小时制</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-clock-set-seconds"${cur.showSeconds ? " checked" : ""}><span>显示秒</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-clock-set-greeting"${cur.showGreeting ? " checked" : ""}><span>显示问候语</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-clock-set-playful"${cur.playfulGreetings ? " checked" : ""}><span>俏皮问候语（共 6 个时段随机稳定轮换）</span></label>
            <label class="syfe-clock-setting"><span>问候语覆盖</span><input class="b3-text-field fn__flex-1" id="syfe-clock-set-text" placeholder="留空使用默认问候" value="${esc(cur.greetingText)}"></label>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--outline" id="syfe-clock-set-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-clock-set-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const dateSel = root.querySelector("#syfe-clock-set-date") as HTMLSelectElement;
    const customRow = root.querySelector("#syfe-clock-set-custom-row") as HTMLElement;
    const syncCustom = () => { customRow.style.display = dateSel.value === "custom" ? "" : "none"; };
    dateSel.addEventListener("change", syncCustom);
    syncCustom();
    const apply = (read: boolean): DashClockCfg => {
        const next: DashClockCfg = {
            face: (root.querySelector("#syfe-clock-set-face") as HTMLSelectElement).value as DashClockFace,
            hour12: (root.querySelector("#syfe-clock-set-hour12") as HTMLInputElement).checked,
            showSeconds: (root.querySelector("#syfe-clock-set-seconds") as HTMLInputElement).checked,
            dateMode: dateSel.value as DashClockDateMode,
            dateFormat: (root.querySelector("#syfe-clock-set-format") as HTMLInputElement).value,
            showGreeting: (root.querySelector("#syfe-clock-set-greeting") as HTMLInputElement).checked,
            greetingText: (root.querySelector("#syfe-clock-set-text") as HTMLInputElement).value,
            playfulGreetings: (root.querySelector("#syfe-clock-set-playful") as HTMLInputElement).checked,
        };
        if (read) saveDashClockCfg(next);
        return next;
    };
    root.querySelector("#syfe-clock-set-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-clock-set-save")?.addEventListener("click", () => {
        apply(true);
        dlg.destroy();
        rerenderDashboardSection(plugin);
        ensureClockTicker();
    });
}

function openDashAppearanceDialog(plugin: any): void {
    const cur = activeDashAppearance();
    const globalSearchHide = loadDashGlobalSearchDefault() === "hide";
    const mobileCfg = loadDashMobileSettings();
    const privacyCfg = loadPrivacySettings();
    const searchEngineCfg = loadStartSearchEngine();
    const dlg = new Dialog({
        title: "面板外观（背景与毛玻璃）",
        width: "500px",
        content: `<div class="b3-dialog__content syfe-clock-settings">
            <div class="syfe-dap-sep">设计风格与标题</div>
            <label class="syfe-clock-setting"><span>设计风格</span><select class="b3-select" id="syfe-dap-design">
                <option value="classic"${cur.design === "classic" ? " selected" : ""}>经典 Classic</option>
                <option value="expressive"${cur.design === "expressive" ? " selected" : ""}>Material 3 Expressive</option>
                <option value="terminal"${cur.design === "terminal" ? " selected" : ""}>终端 Terminal</option>
            </select></label>
            <label class="syfe-clock-setting" data-dap-row="accent"><span>主题强调色</span><input type="color" id="syfe-dap-accent" value="${esc(cur.accent)}"></label>
            <label class="syfe-clock-setting" data-dap-row="terminal"><span>终端配色</span><select class="b3-select" id="syfe-dap-termscheme">
                <option value="green"${cur.terminalScheme === "green" ? " selected" : ""}>绿色 phosphor</option>
                <option value="amber"${cur.terminalScheme === "amber" ? " selected" : ""}>琥珀 amber</option>
                <option value="cyan"${cur.terminalScheme === "cyan" ? " selected" : ""}>青色 cyan</option>
                <option value="magenta"${cur.terminalScheme === "magenta" ? " selected" : ""}>洋红 magenta</option>
                <option value="theme"${cur.terminalScheme === "theme" ? " selected" : ""}>跟随主题</option>
            </select></label>
            <label class="syfe-clock-check" data-dap-row="terminal"><input type="checkbox" id="syfe-dap-termtext"${cur.terminalText ? " checked" : ""}><span>终端纯文本界面（等宽字符 / 方框边框 / ASCII 表格 / 去图像与模糊）</span></label>
            <label class="syfe-clock-setting"><span>面板标题</span><input class="b3-text-field fn__flex-1" id="syfe-dap-title" maxlength="40" placeholder="今日概览" value="${esc(cur.title)}"></label>
            <div class="syfe-clock-setting"><span>标题图标</span><input class="b3-text-field fn__flex-1" id="syfe-dap-icon" maxlength="300" placeholder="Emoji / 图片路径 / URL / lucide:home，留空用默认图标" value="${esc(cur.titleIcon)}"><button type="button" class="b3-button b3-button--outline" id="syfe-dap-icon-pick">选择图标</button></div>
            <label class="syfe-clock-setting"><span>卡片间距档位</span><select class="b3-select" id="syfe-dap-density">
                <option value="roomy"${cur.density === "roomy" ? " selected" : ""}>宽松（默认留白）</option>
                <option value="compact"${cur.density === "compact" ? " selected" : ""}>紧凑（收紧内边距）</option>
                <option value="flush"${cur.density === "flush" ? " selected" : ""}>贴边 Flush（去掉左右与底部留白）</option>
            </select></label>
            <div class="syfe-dap-sep">背景与毛玻璃</div>
            <label class="syfe-clock-setting"><span>背景类型</span><select class="b3-select" id="syfe-dap-bgmode">
                <option value="none"${cur.bgMode === "none" ? " selected" : ""}>无</option>
                <option value="color"${cur.bgMode === "color" ? " selected" : ""}>纯色</option>
                <option value="image"${cur.bgMode === "image" ? " selected" : ""}>本地图片（路径）</option>
                <option value="url"${cur.bgMode === "url" ? " selected" : ""}>网络图片（URL）</option>
                <option value="wallpaper"${cur.bgMode === "wallpaper" ? " selected" : ""}>内置壁纸</option>
                <option value="sky"${cur.bgMode === "sky" ? " selected" : ""}>天空（动态 / 固定）</option>
            </select></label>
            <label class="syfe-clock-setting" data-dap-row="color"><span>背景颜色</span><input type="color" id="syfe-dap-color" value="${esc(cur.bgColor)}"></label>
            <label class="syfe-clock-setting" data-dap-row="image"><span>图片 / 视频路径</span><input class="b3-text-field fn__flex-1" id="syfe-dap-url" placeholder="assets/bg.png、assets/bg.mp4 或 data/assets/bg.mp4" value="${esc(cur.bgUrl)}"></label>
            <label class="syfe-clock-setting" data-dap-row="url"><span>图片 / 视频 URL</span><input class="b3-text-field fn__flex-1" id="syfe-dap-url-net" placeholder="https://…（支持 .mp4 / .webm）" value="${esc(cur.bgUrl)}"></label>
            <label class="syfe-clock-setting" data-dap-row="wallpaper"><span>壁纸风格</span><select class="b3-select" id="syfe-dap-wallstyle">
                <option value="classic"${cur.wallpaperStyle === "classic" ? " selected" : ""}>经典 · 晨光山野</option>
                <option value="expressive"${cur.wallpaperStyle === "expressive" ? " selected" : ""}>Material 3 Expressive · 色块</option>
                <option value="cabin"${cur.wallpaperStyle === "cabin" ? " selected" : ""}>Hearth 默认 · 山丘小屋</option>
                <option value="harbour"${cur.wallpaperStyle === "harbour" ? " selected" : ""}>海港小镇 · 帆船暮色</option>
            </select></label>
            <label class="syfe-clock-setting" data-dap-row="sky"><span>天空风格</span><select class="b3-select" id="syfe-dap-skystyle">
                <option value="live"${cur.skyStyle === "live" ? " selected" : ""}>动态（跟随天气与日夜）</option>
                <option value="dawn"${cur.skyStyle === "dawn" ? " selected" : ""}>固定 · 黎明</option>
                <option value="day"${cur.skyStyle === "day" ? " selected" : ""}>固定 · 白天</option>
                <option value="dusk"${cur.skyStyle === "dusk" ? " selected" : ""}>固定 · 黄昏</option>
                <option value="night"${cur.skyStyle === "night" ? " selected" : ""}>固定 · 夜晚</option>
                <option value="rain"${cur.skyStyle === "rain" ? " selected" : ""}>固定 · 雨天</option>
                <option value="snow"${cur.skyStyle === "snow" ? " selected" : ""}>固定 · 雪天</option>
                <option value="fog"${cur.skyStyle === "fog" ? " selected" : ""}>固定 · 雾天</option>
                <option value="storm"${cur.skyStyle === "storm" ? " selected" : ""}>固定 · 雷雨</option>
            </select></label>
            <label class="syfe-clock-setting"><span>背景不透明度</span><input type="range" id="syfe-dap-opacity" min="0" max="100" value="${Math.round(cur.bgOpacity * 100)}"><span id="syfe-dap-opacity-val">${Math.round(cur.bgOpacity * 100)}%</span></label>
            <label class="syfe-clock-setting"><span>背景模糊</span><input type="range" id="syfe-dap-blur" min="0" max="24" value="${cur.bgBlur}"><span id="syfe-dap-blur-val">${cur.bgBlur}px</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-banner"${cur.bannerMode ? " checked" : ""}><span>以顶部横幅显示（不铺满整个面板）</span></label>
            <label class="syfe-clock-setting"><span>横幅高度</span><input type="range" id="syfe-dap-bannerh" min="60" max="420" value="${cur.bannerHeight}"><span id="syfe-dap-bannerh-val">${cur.bannerHeight}px</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-bannerfade"${cur.bannerFade ? " checked" : ""}><span>横幅下缘渐隐到页面</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-bannerfull"${cur.bannerFullWidth ? " checked" : ""}><span>横幅左右铺满（edge-to-edge）</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-skydrift"${cur.skyDrift ? " checked" : ""}><span>动态天空缓慢漂移</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-fitpage"${cur.fitPage ? " checked" : ""}><span>锁定在一屏内（fit to page，卡片内部滚动）</span></label>
            <div class="syfe-dap-sep">窄屏与移动端</div>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-mobilestack"${cur.mobileStack ? " checked" : ""}><span>窄屏时重排为单列（卡片全宽，按桌面阅读顺序）</span></label>
            <label class="syfe-clock-setting"><span>窄屏阈值</span><input type="number" class="b3-text-field" id="syfe-dap-narrowbelow" min="320" max="1400" step="10" value="${cur.narrowBelow}" style="width:90px"><span>px</span></label>
            <label class="syfe-clock-setting"><span>本面板搜索区</span><select class="b3-select" id="syfe-dap-searchvis">
                <option value="inherit"${cur.searchVisible === "inherit" ? " selected" : ""}>跟随全库默认（当前：${globalSearchHide ? "隐藏" : "显示"}）</option>
                <option value="show"${cur.searchVisible === "show" ? " selected" : ""}>显示</option>
                <option value="hide"${cur.searchVisible === "hide" ? " selected" : ""}>隐藏（搜索、筛选与操作栏）</option>
            </select></label>
            <div class="syfe-dap-sep">全库默认与移动端（全库共用）</div>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-globalsearchhide"${globalSearchHide ? " checked" : ""}><span>全库默认隐藏搜索区（各面板「跟随全库默认」时生效）</span></label>
            <label class="syfe-clock-setting"><span>移动端性能档位</span><select class="b3-select" id="syfe-dap-mobileperf">
                <option value="auto"${mobileCfg.perf === "auto" ? " selected" : ""}>自动（桌面完整 / 移动端均衡）</option>
                <option value="full"${mobileCfg.perf === "full" ? " selected" : ""}>完整（全部动画 / 模糊 / 背景）</option>
                <option value="balanced"${mobileCfg.perf === "balanced" ? " selected" : ""}>均衡（关闭背景动画与漂移）</option>
                <option value="lite"${mobileCfg.perf === "lite" ? " selected" : ""}>轻量（再关闭毛玻璃模糊与动态背景）</option>
            </select></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-mobilefullsearch"${mobileCfg.fullSearch ? " checked" : ""}><span>窄屏 / 移动端全宽搜索（搜索框独占一行，自定义按钮缩为图标）</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-mobilesearchonly"${mobileCfg.searchOnly ? " checked" : ""}><span>移动端搜索模式（只保留搜索区与操作栏，隐藏下方仪表盘）</span></label>
            <label class="syfe-clock-setting"><span>搜索匹配引擎</span><select class="b3-select" id="syfe-dap-searchengine">
                <option value="index"${searchEngineCfg === "index" ? " selected" : ""}>索引搜索（默认：文件名筛选 + 正文块）</option>
                <option value="switcher"${searchEngineCfg === "switcher" ? " selected" : ""}>Quick switcher（仅文件：路径模糊 + frontmatter 别名）</option>
            </select></label>
            <div class="syfe-clock-setting-hint">Quick switcher 按完整路径子序列模糊匹配文件名与目录，并支持 frontmatter 的 aliases / alias；不查询正文，适合按记忆中的路径或别名直接跳转。> 命令、# 标签、属性与网页搜索入口仍照常可用。</div>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-disableexternal"${privacyCfg.disableExternalCalls ? " checked" : ""}><span>禁用外部网络调用（联网卡片、汇率、词典、网页嵌入与外链图片/图标全部停用；本地功能不受影响）</span></label>
            <div class="syfe-dap-sep">本机行为</div>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-devicestate"${dashDeviceRememberEnabled() ? " checked" : ""}><span>在本机记住当前面板、卡片视图与滚动位置（不写入同步的面板配置，关闭后恢复全库同步）</span></label>
            <div class="syfe-dap-sep">网格布局</div>
            <label class="syfe-clock-setting"><span>网格列数</span><input type="number" class="b3-text-field" id="syfe-dap-columns" min="1" max="4" step="1" value="${cur.columns}" style="width:90px"><span>列（宽卡仍跨满整行）</span></label>
            <label class="syfe-clock-setting"><span>卡片间距</span><input type="number" class="b3-text-field" id="syfe-dap-gap" min="6" max="32" step="2" value="${cur.gap}" style="width:90px"><span>px</span></label>
            <label class="syfe-clock-setting"><span>内容最大宽度</span><input type="number" class="b3-text-field" id="syfe-dap-maxw" min="0" max="2400" step="40" value="${cur.maxWidth}" style="width:90px"><span>px（0=不限）</span></label>
            <label class="syfe-clock-setting"><span>网格行高下限</span><input type="number" class="b3-text-field" id="syfe-dap-rowh" min="0" max="800" step="10" value="${cur.rowHeight}" style="width:90px"><span>px（0=按内容自动）</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-chromeehover"${cur.chromeHover ? " checked" : ""}><span>面板切换器与布局按钮仅悬停时显示（减少干扰）</span></label>
            <div class="syfe-dap-sep">搜索区外观</div>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dap-searchchips"${cur.searchChips ? " checked" : ""}><span>显示文件类型筛选芯片</span></label>
            <label class="syfe-clock-setting"><span>搜索占位文字</span><input class="b3-text-field fn__flex-1" id="syfe-dap-searchph" maxlength="80" placeholder="留空使用默认占位文字" value="${esc(cur.searchPlaceholder)}"></label>
            <label class="syfe-clock-setting"><span>搜索旁按钮文字</span><input class="b3-text-field fn__flex-1" id="syfe-dap-searchbtnlabel" maxlength="24" placeholder="留空不显示自定义按钮" value="${esc(cur.searchCustomBtnLabel)}"></label>
            <label class="syfe-clock-setting"><span>按钮链接模板</span><input class="b3-text-field fn__flex-1" id="syfe-dap-searchbtnurl" maxlength="500" placeholder="https://example.com/search?q={q}（{q} 会替换为关键词）" value="${esc(cur.searchCustomBtnUrl)}"></label>
            <div class="syfe-dap-sep">卡片毛玻璃</div>
            <label class="syfe-clock-setting"><span>卡片不透明度</span><input type="range" id="syfe-dap-cardopacity" min="30" max="100" value="${Math.round(cur.cardOpacity * 100)}"><span id="syfe-dap-cardopacity-val">${Math.round(cur.cardOpacity * 100)}%</span></label>
            <label class="syfe-clock-setting"><span>卡片模糊</span><input type="range" id="syfe-dap-cardblur" min="0" max="24" value="${cur.cardBlur}"><span id="syfe-dap-cardblur-val">${cur.cardBlur}px</span></label>
            <label class="syfe-clock-setting"><span>卡片圆角</span><input type="range" id="syfe-dap-cardradius" min="0" max="24" value="${cur.cardRadius}"><span id="syfe-dap-cardradius-val">${cur.cardRadius}px</span></label>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--outline" id="syfe-dap-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dap-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const designSel = root.querySelector("#syfe-dap-design") as HTMLSelectElement;
    const accentEl = root.querySelector("#syfe-dap-accent") as HTMLInputElement;
    const termSel = root.querySelector("#syfe-dap-termscheme") as HTMLSelectElement;
    const titleEl = root.querySelector("#syfe-dap-title") as HTMLInputElement;
    const iconEl = root.querySelector("#syfe-dap-icon") as HTMLInputElement;
    root.querySelector("#syfe-dap-icon-pick")?.addEventListener("click", () => {
        openLucideIconPicker(v => { iconEl.value = v; });
    });
    const densityEl = root.querySelector("#syfe-dap-density") as HTMLSelectElement | null;
    const modeSel = root.querySelector("#syfe-dap-bgmode") as HTMLSelectElement;
    const colorEl = root.querySelector("#syfe-dap-color") as HTMLInputElement;
    const urlLocalEl = root.querySelector("#syfe-dap-url") as HTMLInputElement;
    const urlNetEl = root.querySelector("#syfe-dap-url-net") as HTMLInputElement;
    const wallEl = root.querySelector("#syfe-dap-wallstyle") as HTMLSelectElement;
    const skyEl = root.querySelector("#syfe-dap-skystyle") as HTMLSelectElement;
    const syncRows = () => {
        const mode = modeSel.value;
        root.querySelectorAll<HTMLElement>("[data-dap-row]").forEach(row => {
            const rk = row.dataset.dapRow;
            if (rk === "accent" || rk === "terminal") {
                row.style.display = rk === "accent" ? (designSel.value === "expressive" ? "" : "none") : (designSel.value === "terminal" ? "" : "none");
                return;
            }
            row.style.display = rk === mode ? "" : "none";
        });
        if (mode === "image") urlLocalEl.value = urlLocalEl.value || (cur.bgMode === "image" ? cur.bgUrl : "");
        if (mode === "url") urlNetEl.value = urlNetEl.value || (cur.bgMode === "url" ? cur.bgUrl : "");
    };
    modeSel.addEventListener("change", syncRows);
    designSel.addEventListener("change", syncRows);
    syncRows();
    const bindRange = (id: string, suffix: string) => {
        const el = root.querySelector(`#${id}`) as HTMLInputElement;
        const out = root.querySelector(`#${id}-val`) as HTMLElement;
        el.addEventListener("input", () => { out.textContent = `${el.value}${suffix}`; });
    };
    bindRange("syfe-dap-opacity", "%");
    bindRange("syfe-dap-blur", "px");
    bindRange("syfe-dap-bannerh", "px");
    bindRange("syfe-dap-cardopacity", "%");
    bindRange("syfe-dap-cardblur", "px");
    bindRange("syfe-dap-cardradius", "px");
    root.querySelector("#syfe-dap-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dap-save")?.addEventListener("click", () => {
        const mode = modeSel.value as DashPanelAppearance["bgMode"];
        const next = normalizeDashAppearance({
            bgMode: mode,
            bgColor: colorEl.value,
            bgUrl: mode === "image" ? urlLocalEl.value.trim() : mode === "url" ? urlNetEl.value.trim() : (cur.bgUrl || ""),
            bgOpacity: Number((root.querySelector("#syfe-dap-opacity") as HTMLInputElement).value) / 100,
            bgBlur: Number((root.querySelector("#syfe-dap-blur") as HTMLInputElement).value),
            bannerMode: (root.querySelector("#syfe-dap-banner") as HTMLInputElement).checked,
            bannerHeight: Number((root.querySelector("#syfe-dap-bannerh") as HTMLInputElement).value),
            wallpaperStyle: wallEl.value,
            design: designSel.value,
            accent: accentEl.value,
            terminalScheme: termSel.value,
            terminalText: (root.querySelector("#syfe-dap-termtext") as HTMLInputElement | null)?.checked === true,
            title: titleEl.value.trim(),
            titleIcon: iconEl.value.trim(),
            density: densityEl?.value || "roomy",
            compact: (densityEl?.value || "roomy") === "compact",
            skyStyle: skyEl.value,
            cardOpacity: Number((root.querySelector("#syfe-dap-cardopacity") as HTMLInputElement).value) / 100,
            cardBlur: Number((root.querySelector("#syfe-dap-cardblur") as HTMLInputElement).value),
            cardRadius: Number((root.querySelector("#syfe-dap-cardradius") as HTMLInputElement).value),
            bannerFade: (root.querySelector("#syfe-dap-bannerfade") as HTMLInputElement).checked,
            bannerFullWidth: (root.querySelector("#syfe-dap-bannerfull") as HTMLInputElement).checked,
            skyDrift: (root.querySelector("#syfe-dap-skydrift") as HTMLInputElement).checked,
            fitPage: (root.querySelector("#syfe-dap-fitpage") as HTMLInputElement).checked,
            mobileStack: (root.querySelector("#syfe-dap-mobilestack") as HTMLInputElement).checked,
            narrowBelow: Number((root.querySelector("#syfe-dap-narrowbelow") as HTMLInputElement).value),
            searchVisible: (root.querySelector("#syfe-dap-searchvis") as HTMLSelectElement | null)?.value || "inherit",
            columns: Number((root.querySelector("#syfe-dap-columns") as HTMLInputElement).value),
            gap: Number((root.querySelector("#syfe-dap-gap") as HTMLInputElement).value),
            maxWidth: Number((root.querySelector("#syfe-dap-maxw") as HTMLInputElement).value),
            rowHeight: Number((root.querySelector("#syfe-dap-rowh") as HTMLInputElement | null)?.value),
            chromeHover: (root.querySelector("#syfe-dap-chromeehover") as HTMLInputElement | null)?.checked === true,
            searchChips: (root.querySelector("#syfe-dap-searchchips") as HTMLInputElement | null)?.checked !== false,
            searchPlaceholder: (root.querySelector("#syfe-dap-searchph") as HTMLInputElement | null)?.value.trim() || "",
            searchCustomBtnLabel: (root.querySelector("#syfe-dap-searchbtnlabel") as HTMLInputElement | null)?.value.trim() || "",
            searchCustomBtnUrl: (root.querySelector("#syfe-dap-searchbtnurl") as HTMLInputElement | null)?.value.trim() || "",
        });
        const st = loadPanelsState();
        activeDashPanel(st).appearance = next;
        saveDashGlobalSearchDefault((root.querySelector("#syfe-dap-globalsearchhide") as HTMLInputElement | null)?.checked ? "hide" : "show");
        saveDashMobileSettings({
            perf: ((root.querySelector("#syfe-dap-mobileperf") as HTMLSelectElement | null)?.value as DashMobileSettings["perf"]) || "auto",
            fullSearch: (root.querySelector("#syfe-dap-mobilefullsearch") as HTMLInputElement | null)?.checked !== false,
            searchOnly: (root.querySelector("#syfe-dap-mobilesearchonly") as HTMLInputElement | null)?.checked === true,
        });
        savePrivacySettings({
            disableExternalCalls: (root.querySelector("#syfe-dap-disableexternal") as HTMLInputElement | null)?.checked === true,
        });
        saveStartSearchEngine(((root.querySelector("#syfe-dap-searchengine") as HTMLSelectElement | null)?.value as StartSearchEngine) || "index");
        setDashDeviceRemember((root.querySelector("#syfe-dap-devicestate") as HTMLInputElement | null)?.checked === true);
        savePanelsState(st);
        dlg.destroy();
        rerenderDashboardSection(plugin);
    });
}

function openTaskFieldsDialog(plugin: any): void {
    const cfgs = loadTaskFieldCfg();
    const slots = 4;
    const rows: string[] = [];
    for (let i = 0; i < slots; i++) {
        const c = cfgs[i];
        rows.push(`<div class="syfe-dtf-row" data-dtf-row>
            <div class="syfe-dtf-row-top">
                <input class="b3-text-field" data-dtf-key placeholder="frontmatter 字段，如 project / priority" value="${esc(c?.key || "")}">
                <input class="b3-text-field" data-dtf-label placeholder="显示名（可选）" value="${esc(c?.label || "")}">
                <select class="b3-select" data-dtf-style>
                    ${TASK_FIELD_STYLES.map(s => `<option value="${s.id}"${s.id === (c?.style || "chip") ? " selected" : ""}>${s.label}</option>`).join("")}
                </select>
            </div>
            <textarea class="b3-text-field syfe-dtf-map" data-dtf-map rows="2" placeholder="值=标签:颜色，每行一条。如 urgent=紧急:#ef4444">${esc(c?.map || "")}</textarea>
        </div>`);
    }
    const dlg = new Dialog({
        title: "自定义任务字段",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-clock-settings syfe-dtf-dialog">
            <div class="syfe-clock-setting-hint">读取任务 frontmatter 字段并显示在仪表盘任务卡上；最多 4 个字段。点击卡片上的值可直接修改并写回 frontmatter。样式可选 chip / dot / text / 整行底色 tint / 整行发光 glow；映射里未列出的值使用默认颜色。</div>
            <div class="syfe-dtf-rows">${rows.join("")}</div>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--text" id="syfe-dtf-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dtf-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    root.querySelector("#syfe-dtf-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dtf-save")?.addEventListener("click", async () => {
        const next: DashTaskFieldCfg[] = [];
        const seen = new Set<string>();
        let invalid = "";
        root.querySelectorAll<HTMLElement>("[data-dtf-row]").forEach(rowEl => {
            const key = (rowEl.querySelector("[data-dtf-key]") as HTMLInputElement | null)?.value.trim() || "";
            if (!key) return;
            if (!/^[\w\u4e00-\u9fa5.\-]+$/.test(key)) {
                invalid = key;
                return;
            }
            if (seen.has(key) || next.length >= 4) return;
            seen.add(key);
            const label = (rowEl.querySelector("[data-dtf-label]") as HTMLInputElement | null)?.value.trim() || key;
            const style = (rowEl.querySelector("[data-dtf-style]") as HTMLSelectElement | null)?.value || "chip";
            const map = (rowEl.querySelector("[data-dtf-map]") as HTMLTextAreaElement | null)?.value || "";
            next.push({key, label, style: (TASK_FIELD_STYLES.some(s => s.id === style) ? style : "chip") as DashTaskFieldCfg["style"], map});
        });
        if (invalid) {
            showMessage(`字段名「${invalid}」只能包含字母、数字、下划线、连字符、点和中文`, 3000, "error");
            return;
        }
        saveTaskFieldCfg(next);
        dlg.destroy();
        taskRows = null;
        taskLoadedAt = 0;
        taskError = "";
        rerenderDashboardSection(plugin);
        await loadDashboardTasks(plugin);
    });
}

function openTaskFieldEditDialog(plugin: any, taskIdx: number, fieldKey: string): void {
    const row = taskRows?.[taskIdx];
    const cfg = loadTaskFieldCfg().find(c => c.key === fieldKey);
    if (!row || !cfg) return;
    const cur = (row.fields || {})[fieldKey] || "";
    const builtin = BUILTIN_TASK_FIELDS.has(fieldKey.toLowerCase());
    const mapped = parseTaskFieldMap(cfg.map);
    if (builtin) {
        const info = new Dialog({
            title: `修改 ${cfg.label}`,
            width: "400px",
            content: `<div class="b3-dialog__content syfe-clock-settings">
                <div class="syfe-clock-setting-hint">「${esc(cfg.key)}」是任务内建字段，请直接在规划器或任务原文中编辑。</div>
                <div class="syfe-clock-setting-actions"><button class="b3-button b3-button--cancel" id="syfe-dtf-edit-close">关闭</button></div>
            </div>`,
        });
        info.element.querySelector("#syfe-dtf-edit-close")?.addEventListener("click", () => info.destroy());
        return;
    }
    const dlg = new Dialog({
        title: `修改 ${cfg.label}`,
        width: "440px",
        content: `<div class="b3-dialog__content syfe-clock-settings syfe-dtf-edit-dialog">
            <div class="syfe-clock-setting-hint">任务：${esc(row.text)}<br>字段 <code>${esc(cfg.key)}</code> 将写入文档 frontmatter。</div>
            <input class="b3-text-field" id="syfe-dtf-val" list="syfe-dtf-val-list" value="${esc(cur)}" placeholder="留空则清除该字段">
            <datalist id="syfe-dtf-val-list">${mapped.map(m => `<option value="${esc(m.value)}">${esc(m.label)}</option>`).join("")}</datalist>
            ${mapped.length ? `<div class="syfe-dtf-edit-opts">${mapped.map(m => `<button type="button" class="syfe-dtf syfe-dtf--chip" style="--dtf-color:${esc(m.color || "#6b8afd")}" data-dtf-pick="${esc(m.value)}">${esc(m.label)}</button>`).join("")}</div>` : ""}
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--text" id="syfe-dtf-edit-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dtf-edit-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    root.querySelectorAll<HTMLElement>("[data-dtf-pick]").forEach(btn => btn.addEventListener("click", () => {
        const inp = root.querySelector("#syfe-dtf-val") as HTMLInputElement | null;
        if (inp) inp.value = btn.dataset.dtfPick || "";
    }));
    root.querySelector("#syfe-dtf-edit-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dtf-edit-save")?.addEventListener("click", async () => {
        const val = (root.querySelector("#syfe-dtf-val") as HTMLInputElement | null)?.value.trim() || "";
        try {
            const content = await readTextFile(row.path);
            const next = frontmatterSetField(content, fieldKey, val);
            await writeFile(row.path, next);
            dlg.destroy();
            taskRows = null;
            taskLoadedAt = 0;
            taskError = "";
            rerenderDashboardSection(plugin);
            await loadDashboardTasks(plugin);
            showMessage(`已更新 ${cfg.label}`, 2000);
        } catch (e) {
            showMessage(`写入失败：${(e as Error)?.message || e}`, 3500, "error");
        }
    });
}

function openDashCardViewsDialog(plugin: any, primaryKey: string): void {
    const st = loadPanelsState();
    const panel = activeDashPanel(st);
    const item = panel.cards.find(c => c.key === primaryKey);
    const byKey = new Map(DASH_CARD_DEFS.map(def => [def.key, def]));
    const primaryDef = byKey.get(primaryKey);
    if (!item || !primaryDef) return;
    const current = (item.views && item.views.length ? item.views : [primaryKey]).filter(k => byKey.has(k));
    if (!current.includes(primaryKey)) current.unshift(primaryKey);
    const extraElsewhere = new Set<string>();
    for (const c of panel.cards) {
        if (c.key === primaryKey || !c.views) continue;
        for (const v of c.views) if (v !== c.key) extraElsewhere.add(v);
    }
    const available = DASH_CARD_DEFS.filter(def => def.key !== primaryKey && !current.includes(def.key) && !extraElsewhere.has(def.key));
    const dlg = new Dialog({
        title: `多视图卡片 · ${primaryDef.title}`,
        width: "460px",
        content: `<div class="b3-dialog__content syfe-clock-settings syfe-dash-views-dialog">
            <div class="syfe-dap-sep">当前视图（可排序、取消勾选可拆分回独立卡片）</div>
            <div class="syfe-dash-views-list" id="syfe-dcv-list">
                ${current.map(k => {
                    const def = byKey.get(k);
                    const isPrimary = k === primaryKey;
                    const isActive = isPrimary ? (!item.activeView || item.activeView === k) : item.activeView === k;
                    return `<div class="syfe-dash-views-item${isPrimary ? " is-primary" : ""}" data-view-key="${esc(k)}">
                        <label class="syfe-dash-views-check"><input type="checkbox" ${isPrimary ? "checked disabled" : `checked data-dcv-remove="${esc(k)}"`}><span>${esc(def?.title || k)}${isPrimary ? " <em>主视图</em>" : ""}</span></label>
                        <label class="syfe-dash-views-active" title="设为默认显示的视图"><input type="radio" name="syfe-dcv-active" value="${esc(k)}"${isActive ? " checked" : ""}><span>默认</span></label>
                        ${isPrimary ? "" : `<span class="syfe-dash-views-moves"><button type="button" class="syfe-dash-views-move" data-dcv-move="up" title="上移">↑</button><button type="button" class="syfe-dash-views-move" data-dcv-move="down" title="下移">↓</button></span>`}
                        <div class="syfe-dash-views-meta">
                            <input type="text" class="b3-text-field syfe-dash-views-label" data-dcv-label="${esc(k)}" maxlength="24" placeholder="切换器标签（默认 ${esc(def?.title || k)}）" value="${esc(item.viewMeta?.[k]?.label || "")}">
                            <input type="text" class="b3-text-field syfe-dash-views-icon" data-dcv-icon="${esc(k)}" maxlength="8" placeholder="图标（如 🗂）" value="${esc(item.viewMeta?.[k]?.icon || "")}">
                        </div>
                    </div>`;
                }).join("")}
            </div>
            <div class="syfe-dash-views-tools"><button type="button" class="b3-button b3-button--outline syfe-pl__minibtn" id="syfe-dcv-splitall">拆分全部为独立卡片</button></div>
            <div class="syfe-dap-sep">把其他卡片并入本卡片</div>
            <select class="b3-select syfe-dash-views-add" id="syfe-dcv-add" multiple size="7">
                ${available.map(def => `<option value="${esc(def.key)}">${esc(def.title)}${def.hint ? ` · ${esc(def.hint)}` : ""}</option>`).join("") || `<option disabled>没有可合并的独立卡片</option>`}
            </select>
            <div class="syfe-clock-setting-hint">按住 Ctrl / Shift 可多选。合并后卡片的全部内容会作为可切换视图显示在本卡片内；取消已有视图会把它放回独立卡片。</div>
            <div class="syfe-dap-sep">切换器</div>
            <div class="syfe-dash-views-settings">
                <label class="syfe-clock-setting"><span>位置</span><select class="b3-select" id="syfe-dcv-pos">
                    <option value="header"${(item.viewSwitcher || "header") === "header" ? " selected" : ""}>卡头（默认）</option>
                    <option value="corner"${item.viewSwitcher === "corner" ? " selected" : ""}>悬浮角落</option>
                    <option value="hidden"${item.viewSwitcher === "hidden" ? " selected" : ""}>隐藏（仍可自动轮换 / 滑动）</option>
                </select></label>
                <label class="syfe-clock-setting"><span>形态</span><select class="b3-select" id="syfe-dcv-style">
                    <option value="tabs"${(item.viewStyle || "tabs") === "tabs" ? " selected" : ""}>文字标签 tabs</option>
                    <option value="icons"${item.viewStyle === "icons" ? " selected" : ""}>图标按钮 icons</option>
                    <option value="dots"${item.viewStyle === "dots" ? " selected" : ""}>圆点 dots</option>
                    <option value="select"${item.viewStyle === "select" ? " selected" : ""}>下拉菜单 select</option>
                </select></label>
                <label class="syfe-clock-setting"><span>标签内容</span><select class="b3-select" id="syfe-dcv-labelmode">
                    <option value="both"${(item.viewLabelMode || "both") === "both" ? " selected" : ""}>图标 + 文字</option>
                    <option value="label"${item.viewLabelMode === "label" ? " selected" : ""}>仅文字</option>
                    <option value="icon"${item.viewLabelMode === "icon" ? " selected" : ""}>仅图标</option>
                </select></label>
                <label class="syfe-clock-setting"><span>自动轮换</span><input type="number" class="b3-text-field" id="syfe-dcv-rotate" min="0" max="120" step="1" style="width:76px" value="${item.viewRotate || 0}"><span>秒（0=关闭）</span></label>
                <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcv-swipe"${item.viewSwipe ? " checked" : ""}><span>支持左右滑动切换视图</span></label>
                <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcv-hover"${item.viewHover ? " checked" : ""}><span>切换器仅悬停 / 聚焦卡片时显示</span></label>
            </div>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--text" id="syfe-dcv-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dcv-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const viewsList = root.querySelector("#syfe-dcv-list");
    viewsList?.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement | null)?.closest?.("[data-dcv-move]") as HTMLElement | null;
        if (!btn) return;
        const row = btn.closest(".syfe-dash-views-item") as HTMLElement | null;
        if (!row) return;
        if (btn.dataset.dcvMove === "up") {
            const prev = row.previousElementSibling as HTMLElement | null;
            if (prev && !prev.classList.contains("is-primary")) viewsList?.insertBefore(row, prev);
        } else {
            const next = row.nextElementSibling as HTMLElement | null;
            if (next) viewsList?.insertBefore(next, row);
        }
    });
    root.querySelector("#syfe-dcv-splitall")?.addEventListener("click", () => {
        root.querySelectorAll<HTMLInputElement>("[data-dcv-remove]").forEach(el => { el.checked = false; });
    });
    root.querySelector("#syfe-dcv-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dcv-save")?.addEventListener("click", () => {
        const removeKeys = Array.from(root.querySelectorAll<HTMLInputElement>("[data-dcv-remove]:not(:checked)")).map(el => el.dataset.dcvRemove || "");
        const addSel = root.querySelector("#syfe-dcv-add") as HTMLSelectElement | null;
        const addKeys = addSel ? Array.from(addSel.selectedOptions).map(o => o.value).filter(Boolean) : [];
        const orderedKeys = Array.from(root.querySelectorAll<HTMLElement>("#syfe-dcv-list [data-view-key]"))
            .map(el => el.dataset.viewKey || "")
            .filter(k => k && byKey.has(k));
        const cur = loadPanelsState();
        const cp = activeDashPanel(cur);
        const target = cp.cards.find(c => c.key === primaryKey);
        if (!target) return;
        let views = orderedKeys.filter(k => k === primaryKey || !removeKeys.includes(k));
        if (!views.includes(primaryKey)) views.unshift(primaryKey);
        for (const rk of removeKeys) {
            if (!byKey.has(rk) || rk === primaryKey) continue;
            if (!cp.cards.some(c => c.key === rk)) {
                const def = byKey.get(rk);
                const at = cp.cards.indexOf(target);
                cp.cards.splice(at >= 0 ? at + 1 : cp.cards.length, 0, {key: rk, hidden: false, wide: !!def?.wide});
            }
        }
        for (const ak of addKeys) {
            if (!byKey.has(ak) || ak === primaryKey || views.includes(ak)) continue;
            const idx = cp.cards.findIndex(c => c.key === ak);
            if (idx >= 0) {
                const old = cp.cards[idx];
                const oldExtras = (old.views || []).filter(v => v !== old.key && v !== ak && !views.includes(v));
                cp.cards.splice(idx, 1);
                for (const oe of oldExtras) {
                    if (byKey.has(oe) && !cp.cards.some(c => c.key === oe)) {
                        const def = byKey.get(oe);
                        cp.cards.splice(Math.min(idx, cp.cards.length), 0, {key: oe, hidden: false, wide: !!def?.wide});
                    }
                }
            }
            for (const c of cp.cards) {
                if (c.key === primaryKey || !c.views) continue;
                c.views = c.views.filter(v => v !== ak);
                if (c.activeView === ak) delete c.activeView;
                if (c.views.length <= 1) {
                    delete c.views;
                    delete c.activeView;
                }
            }
            views.push(ak);
        }
        const vsPos = (root.querySelector("#syfe-dcv-pos") as HTMLSelectElement | null)?.value || "header";
        const vsStyle = (root.querySelector("#syfe-dcv-style") as HTMLSelectElement | null)?.value || "tabs";
        const vsLabelMode = (root.querySelector("#syfe-dcv-labelmode") as HTMLSelectElement | null)?.value || "both";
        const vsRotate = Number((root.querySelector("#syfe-dcv-rotate") as HTMLInputElement | null)?.value || 0);
        const vsSwipe = !!(root.querySelector("#syfe-dcv-swipe") as HTMLInputElement | null)?.checked;
        const vsHover = !!(root.querySelector("#syfe-dcv-hover") as HTMLInputElement | null)?.checked;
        const nextMeta: Record<string, {label?: string; icon?: string}> = {};
        root.querySelectorAll<HTMLInputElement>("[data-dcv-label]").forEach(inp => {
            const k = inp.dataset.dcvLabel || "";
            const label = inp.value.trim().slice(0, 24);
            if (!k || !label) return;
            nextMeta[k] = {...(nextMeta[k] || {}), label};
        });
        root.querySelectorAll<HTMLInputElement>("[data-dcv-icon]").forEach(inp => {
            const k = inp.dataset.dcvIcon || "";
            const icon = inp.value.trim().slice(0, 8);
            if (!k || !icon) return;
            nextMeta[k] = {...(nextMeta[k] || {}), icon};
        });
        const activeSel = root.querySelector<HTMLInputElement>('input[name="syfe-dcv-active"]:checked')?.value || primaryKey;
        if (views.length > 1) {
            target.views = views;
            if (vsPos === "corner" || vsPos === "hidden") target.viewSwitcher = vsPos; else delete target.viewSwitcher;
            if (vsStyle === "dots" || vsStyle === "select" || vsStyle === "icons") target.viewStyle = vsStyle; else delete target.viewStyle;
            if (vsLabelMode === "label" || vsLabelMode === "icon") target.viewLabelMode = vsLabelMode; else delete target.viewLabelMode;
            const cleanMeta = normalizeViewMeta(nextMeta, views);
            if (cleanMeta) target.viewMeta = cleanMeta; else delete target.viewMeta;
            if (vsHover) target.viewHover = true; else delete target.viewHover;
            if (Number.isFinite(vsRotate) && vsRotate >= 3) target.viewRotate = Math.min(120, Math.round(vsRotate)); else delete target.viewRotate;
            if (vsSwipe) target.viewSwipe = true; else delete target.viewSwipe;
            if (activeSel && activeSel !== primaryKey && views.includes(activeSel)) target.activeView = activeSel;
            else delete target.activeView;
        } else {
            delete target.views;
            delete target.activeView;
            delete target.viewSwitcher;
            delete target.viewStyle;
            delete target.viewMeta;
            delete target.viewLabelMode;
            delete target.viewHover;
            delete target.viewRotate;
            delete target.viewSwipe;
        }
        savePanelsState(cur);
        dlg.destroy();
        rerenderDashboardSection(plugin);
    });
}

function openDashCardNarrowDialog(plugin: any, cardKey: string): void {
    if (!cardKey) return;
    const target = activeDashPanel().cards.find(c => c.key === cardKey);
    if (!target) return;
    const byKey = new Map(DASH_CARD_DEFS.map(def => [def.key, def]));
    const def = byKey.get(cardKey);
    const dlg = new Dialog({
        title: `窄屏 / 移动端覆写 · ${def?.title || cardKey}`,
        width: "430px",
        content: `<div class="b3-dialog__content syfe-clock-settings syfe-dash-narrow-dialog">
            <div class="syfe-clock-setting-hint">面板宽度小于「窄屏阈值」或点击「手机预览」时生效；不会改写桌面布局。</div>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcn-hidden"${target.narrowHidden ? " checked" : ""}><span>窄屏时隐藏这张卡片</span></label>
            <label class="syfe-clock-setting"><span>窄屏排序</span><input type="number" class="b3-text-field" id="syfe-dcn-order" min="0" max="999" step="1" style="width:86px" placeholder="默认" value="${target.narrowOrder !== undefined ? target.narrowOrder : ""}"><span>数字越小越靠前</span></label>
            <label class="syfe-clock-setting"><span>窄屏高度</span><input type="number" class="b3-text-field" id="syfe-dcn-height" min="60" max="1400" step="10" style="width:86px" placeholder="自动" value="${target.narrowHeight !== undefined ? target.narrowHeight : ""}"><span>px（留空自动；卡片内部滚动）</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcn-collapsed"${target.narrowCollapsed ? " checked" : ""}><span>窄屏时默认折叠为一行标题，点击「展开」才显示内容</span></label>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--outline" id="syfe-dcn-reset">清除覆写</button>
                <button class="b3-button b3-button--text" id="syfe-dcn-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dcn-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const apply = (clear: boolean) => {
        const st = loadPanelsState();
        const item = activeDashPanel(st).cards.find(c => c.key === cardKey);
        if (!item) return;
        if (clear) {
            delete item.narrowHidden;
            delete item.narrowOrder;
            delete item.narrowHeight;
            delete item.narrowCollapsed;
        } else {
            const hidden = (root.querySelector("#syfe-dcn-hidden") as HTMLInputElement | null)?.checked === true;
            const collapsed = (root.querySelector("#syfe-dcn-collapsed") as HTMLInputElement | null)?.checked === true;
            const orderRaw = (root.querySelector("#syfe-dcn-order") as HTMLInputElement | null)?.value.trim() || "";
            const heightRaw = (root.querySelector("#syfe-dcn-height") as HTMLInputElement | null)?.value.trim() || "";
            const order = Number(orderRaw);
            const height = Number(heightRaw);
            if (hidden) item.narrowHidden = true; else delete item.narrowHidden;
            if (collapsed) item.narrowCollapsed = true; else delete item.narrowCollapsed;
            if (orderRaw !== "" && Number.isFinite(order)) item.narrowOrder = Math.max(0, Math.min(999, Math.round(order))); else delete item.narrowOrder;
            if (heightRaw !== "" && Number.isFinite(height) && height >= 60) item.narrowHeight = Math.min(1400, Math.round(height)); else delete item.narrowHeight;
        }
        savePanelsState(st);
        dlg.destroy();
        rerenderDashboardSection(plugin);
    };
    root.querySelector("#syfe-dcn-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dcn-save")?.addEventListener("click", () => apply(false));
    root.querySelector("#syfe-dcn-reset")?.addEventListener("click", () => apply(true));
}

function openDashSingleCardDialog(plugin: any): void {
    const st0 = loadPanelsState();
    const panel0 = activeDashPanel(st0);
    const shared0 = st0.sharedPins || {};
    const inPanel = new Set(panel0.cards.map(c => c.key));
    const current = panel0.singleCard || "";
    const options = DASH_CARD_DEFS.map(def => {
        const where = inPanel.has(def.key) ? "" : shared0[def.key] ? "（共享固定）" : "（未在当前面板布局）";
        return `<option value="${esc(def.key)}"${def.key === current ? " selected" : ""}>${esc(def.title)}${where}</option>`;
    }).join("");
    const dlg = new Dialog({
        title: "单卡面板",
        width: "460px",
        content: `<div class="b3-dialog__content syfe-clock-settings syfe-dash-single-dialog">
            <div class="syfe-clock-setting-hint">单卡面板会把整个看板聚焦到一张卡片上（适合专注表、大日历、终端，或投到副屏）；切换回来即可看到原来的完整卡片布局。</div>
            <label class="syfe-clock-check"><input type="radio" name="syfe-dsc-mode" id="syfe-dsc-multi" value="multi"${current ? "" : " checked"}><span>完整看板（显示布局里的全部卡片）</span></label>
            <label class="syfe-clock-check"><input type="radio" name="syfe-dsc-mode" id="syfe-dsc-single" value="single"${current ? " checked" : ""}><span>单卡面板（只显示下面选中的一张卡片）</span></label>
            <label class="syfe-clock-setting"><span>聚焦卡片</span><select class="b3-select" id="syfe-dsc-card">${options}</select></label>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--outline" id="syfe-dsc-style">保存并编辑单卡样式…</button>
                <button class="b3-button b3-button--text" id="syfe-dsc-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dsc-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const apply = (openStyle: boolean) => {
        const state = loadPanelsState();
        const panel = activeDashPanel(state);
        const mode = (root.querySelector('input[name="syfe-dsc-mode"]:checked') as HTMLInputElement | null)?.value || "multi";
        const key = (root.querySelector("#syfe-dsc-card") as HTMLSelectElement | null)?.value || "";
        if (mode === "single" && key) panel.singleCard = key;
        else delete panel.singleCard;
        savePanelsState(state);
        dlg.destroy();
        rerenderDashboardSection(plugin);
        if (openStyle && mode === "single" && key) {
            const fresh = loadPanelsState();
            const shared = !!fresh.sharedPins?.[key] && !activeDashPanel(fresh).cards.some(c => c.key === key);
            window.setTimeout(() => openDashCardStyleDialog(plugin, key, shared), 30);
        }
    };
    root.querySelector("#syfe-dsc-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dsc-save")?.addEventListener("click", () => apply(false));
    root.querySelector("#syfe-dsc-style")?.addEventListener("click", () => apply(true));
}

/** 命令面板用：选择一个看板卡片并以单卡面板打开。 */
export function openDashboardCardQuickDialog(plugin: any): void {
    const state = loadPanelsState();
    const panel = activeDashPanel(state);
    const current = panel.singleCard || "";
    const options = DASH_CARD_DEFS.map(def => `<option value="${esc(def.key)}"${def.key === current ? " selected" : ""}>${esc(def.title)} — ${esc(def.hint || "")}</option>`).join("");
    const dlg = new Dialog({
        title: "打开卡片",
        width: "460px",
        content: `<div class="b3-dialog__content syfe-clock-settings">
            <div class="syfe-clock-setting-hint">选择一张卡片，直接在单卡面板中打开；之后可在看板右上角切回完整看板。</div>
            <label class="syfe-clock-setting"><span>卡片</span><select class="b3-select" id="syfe-dcq-card">${options}</select></label>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--text" id="syfe-dcq-open">打开</button>
                <button class="b3-button b3-button--cancel" id="syfe-dcq-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const open = () => {
        const key = (root.querySelector("#syfe-dcq-card") as HTMLSelectElement | null)?.value || "";
        if (!key) return;
        const next = loadPanelsState();
        activeDashPanel(next).singleCard = key;
        savePanelsState(next);
        dlg.destroy();
        rerenderDashboardSection(plugin);
    };
    root.querySelector("#syfe-dcq-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dcq-open")?.addEventListener("click", open);
}

function openDashCardStyleDialog(plugin: any, cardKey: string, shared = false): void {
    if (!cardKey) return;
    const cur = shared ? ((loadPanelsState().sharedPins?.[cardKey]?.style) || {}) : ((activeDashPanel().cardStyles || {})[cardKey] || {});
    const dlg = new Dialog({
        title: `卡片外观覆盖 · ${cardKey}`,
        width: "420px",
        content: `<div class="b3-dialog__content syfe-clock-settings">
            <label class="syfe-clock-setting"><span>自定义标题</span><input class="b3-text-field fn__flex-1" id="syfe-dcs-title" maxlength="60" placeholder="留空使用默认标题" value="${esc(cur.title || "")}"></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-hidetitle"${cur.hideTitle ? " checked" : ""}><span>隐藏卡片标题行</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-usebg"${cur.bgColor ? " checked" : ""}><span>自定义背景色</span>
                <input type="color" id="syfe-dcs-bg" value="${esc(cur.bgColor || "#ffffff")}"></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-useopac"${cur.opacity !== undefined ? " checked" : ""}><span>覆盖不透明度</span>
                <input type="range" id="syfe-dcs-opac" min="0" max="100" value="${Math.round((cur.opacity !== undefined ? cur.opacity : 1) * 100)}"><span id="syfe-dcs-opac-val">${Math.round((cur.opacity !== undefined ? cur.opacity : 1) * 100)}%</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-useblur"${cur.blur !== undefined ? " checked" : ""}><span>覆盖毛玻璃模糊</span>
                <input type="range" id="syfe-dcs-blur" min="0" max="24" value="${cur.blur !== undefined ? cur.blur : 0}"><span id="syfe-dcs-blur-val">${cur.blur !== undefined ? cur.blur : 0}px</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-useradius"${cur.radius !== undefined ? " checked" : ""}><span>覆盖圆角</span>
                <input type="range" id="syfe-dcs-radius" min="0" max="28" value="${cur.radius !== undefined ? cur.radius : 8}"><span id="syfe-dcs-radius-val">${cur.radius !== undefined ? cur.radius : 8}px</span></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-useaccent"${cur.accent ? " checked" : ""}><span>卡片强调色（标题 / 边框 / 链接）</span>
                <input type="color" id="syfe-dcs-accent" value="${esc(cur.accent || "#4c8bff")}"></label>
            <label class="syfe-clock-check"><input type="checkbox" id="syfe-dcs-usetint"${cur.tint !== undefined ? " checked" : ""}><span>背景着色强度</span>
                <input type="range" id="syfe-dcs-tint" min="0" max="60" value="${cur.tint !== undefined ? cur.tint : 12}"><span id="syfe-dcs-tint-val">${cur.tint !== undefined ? cur.tint : 12}%</span></label>
            <div class="syfe-clock-setting-actions">
                <button class="b3-button b3-button--outline" id="syfe-dcs-reset">恢复继承</button>
                <button class="b3-button b3-button--text" id="syfe-dcs-save">保存</button>
                <button class="b3-button b3-button--cancel" id="syfe-dcs-cancel">取消</button>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const bindRange = (id: string, suffix: string) => {
        const el = root.querySelector(`#${id}`) as HTMLInputElement;
        const out = root.querySelector(`#${id}-val`) as HTMLElement;
        el.addEventListener("input", () => { out.textContent = `${el.value}${suffix}`; });
    };
    bindRange("syfe-dcs-opac", "%");
    bindRange("syfe-dcs-blur", "px");
    bindRange("syfe-dcs-radius", "px");
    bindRange("syfe-dcs-tint", "%");
    const saveStyle = (next: DashCardStyle | null) => {
        const st = loadPanelsState();
        if (shared) {
            const entry = st.sharedPins?.[cardKey];
            if (entry) {
                if (next) entry.style = next;
                else delete entry.style;
            }
        } else {
            const panel = activeDashPanel(st);
            if (!panel.cardStyles) panel.cardStyles = {};
            if (next) panel.cardStyles[cardKey] = next;
            else delete panel.cardStyles[cardKey];
        }
        savePanelsState(st);
        dlg.destroy();
        rerenderDashboardSection(plugin);
    };
    root.querySelector("#syfe-dcs-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dcs-reset")?.addEventListener("click", () => saveStyle(null));
    root.querySelector("#syfe-dcs-save")?.addEventListener("click", () => {
        const next: DashCardStyle = {};
        const titleVal = ((root.querySelector("#syfe-dcs-title") as HTMLInputElement | null)?.value || "").trim();
        if (titleVal) next.title = titleVal.slice(0, 60);
        if ((root.querySelector("#syfe-dcs-hidetitle") as HTMLInputElement | null)?.checked) next.hideTitle = true;
        if ((root.querySelector("#syfe-dcs-usebg") as HTMLInputElement).checked) {
            next.bgColor = (root.querySelector("#syfe-dcs-bg") as HTMLInputElement).value;
        }
        if ((root.querySelector("#syfe-dcs-useopac") as HTMLInputElement).checked) {
            next.opacity = Number((root.querySelector("#syfe-dcs-opac") as HTMLInputElement).value) / 100;
        }
        if ((root.querySelector("#syfe-dcs-useblur") as HTMLInputElement).checked) {
            next.blur = Number((root.querySelector("#syfe-dcs-blur") as HTMLInputElement).value);
        }
        if ((root.querySelector("#syfe-dcs-useradius") as HTMLInputElement).checked) {
            next.radius = Number((root.querySelector("#syfe-dcs-radius") as HTMLInputElement).value);
        }
        if ((root.querySelector("#syfe-dcs-useaccent") as HTMLInputElement).checked) {
            next.accent = (root.querySelector("#syfe-dcs-accent") as HTMLInputElement).value;
        }
        if ((root.querySelector("#syfe-dcs-usetint") as HTMLInputElement).checked) {
            next.tint = Number((root.querySelector("#syfe-dcs-tint") as HTMLInputElement).value);
        }
        saveStyle(Object.keys(next).length ? next : null);
    });
}

const PORTABLE_PACKAGE_FORMAT = 3;

function normalizePortablePanel(raw: any): DashPanel | null {
    if (!raw || typeof raw !== "object") return null;
    const rawCards = Array.isArray(raw.cards) ? raw.cards : null;
    const cards = normalizeLayoutItems(rawCards || []);
    if (rawCards) {
        const seen = new Set(rawCards.map((c: any) => String(c?.key || "")));
        for (const c of cards) if (!seen.has(c.key)) c.hidden = true;
    }
    const name = String(raw.name || raw.id || "导入的面板").trim().slice(0, 30) || "导入的面板";
    return {
        id: String(raw.id || panelId()),
        name,
        ...(typeof raw.icon === "string" && raw.icon.trim() ? {icon: raw.icon.trim().slice(0, 8)} : {}),
        cards,
        free: normalizeFreeState(raw.free),
        appearance: normalizeDashAppearance(raw.appearance),
        cardStyles: normalizeCardStyles(raw.cardStyles),
        ...(typeof raw.singleCard === "string" && raw.singleCard.trim() ? {singleCard: raw.singleCard.trim()} : {}),
    };
}

/** 分享前脱敏：移除本地/网络背景路径、图片标题图标路径与自定义搜索 URL。 */
function sanitizeDashStateForShare(st: DashPanelsState): DashPanelsState {
    const copy: DashPanelsState = JSON.parse(JSON.stringify(st));
    for (const panel of copy.panels || []) {
        const ap = panel.appearance;
        if (!ap) continue;
        ap.bgUrl = "";
        ap.searchCustomBtnUrl = "";
        if (typeof ap.titleIcon === "string" && /^(https?:|data:|blob:|file:|assets\/|data\/assets\/|\/|[A-Za-z]:[\\/])/i.test(ap.titleIcon.trim())) {
            ap.titleIcon = "";
        }
    }
    return copy;
}

function buildPortablePackage(kind: "dashboard" | "layout", privacy = false): any {
    const st = privacy ? sanitizeDashStateForShare(loadPanelsState()) : loadPanelsState();
    if (kind === "layout") {
        return {
            format: PORTABLE_PACKAGE_FORMAT,
            kind: "layout",
            app: "siyuan-virtual-tree",
            createdAt: new Date().toISOString(),
            meta: {panelCount: st.panels.length, activeId: st.activeId},
            payload: {panels: st.panels, activeId: st.activeId, ...(st.sharedPins && Object.keys(st.sharedPins).length ? {sharedPins: st.sharedPins} : {})},
        };
    }
    const panel = activeDashPanel(st);
    return {
        format: PORTABLE_PACKAGE_FORMAT,
        kind: "dashboard",
        app: "siyuan-virtual-tree",
        createdAt: new Date().toISOString(),
        meta: {id: panel.id, name: panel.name, cardCount: panel.cards.filter(c => !c.hidden).length},
        payload: {dashboard: {id: panel.id, name: panel.name, cards: panel.cards, free: panel.free, appearance: panel.appearance, cardStyles: panel.cardStyles}, ...(st.sharedPins && Object.keys(st.sharedPins).length ? {sharedPins: st.sharedPins} : {})},
    };
}

function portablePanelsFromPackage(parsed: any): DashPanel[] {
    const kind = String(parsed?.kind || "");
    if (kind === "dashboard") {
        const dash = parsed?.payload?.dashboard || parsed?.payload?.panel || parsed?.payload;
        const p = normalizePortablePanel(dash);
        if (!p) throw new Error("便携包缺少 dashboard 面板数据");
        const metaName = String(parsed?.meta?.name || "").trim();
        if (metaName) p.name = metaName.slice(0, 30);
        return [p];
    }
    if (kind === "layout") {
        const arr = parsed?.payload?.panels || parsed?.panels;
        if (!Array.isArray(arr) || !arr.length) throw new Error("便携包缺少 layout.panels 数组");
        const out: DashPanel[] = [];
        for (const raw of arr) {
            const p = normalizePortablePanel(raw);
            if (p) out.push(p);
        }
        if (!out.length) throw new Error("便携包里没有可导入的面板");
        return out;
    }
    if (Array.isArray(parsed?.payload?.panels) || Array.isArray(parsed?.panels)) {
        const arr = parsed?.payload?.panels || parsed?.panels;
        const out: DashPanel[] = [];
        for (const raw of arr) {
            const p = normalizePortablePanel(raw);
            if (p) out.push(p);
        }
        if (!out.length) throw new Error("便携包里没有可导入的面板");
        return out;
    }
    throw new Error(`不支持的便携包类型：${kind || "未知"}`);
}

function openDashBackupDialog(plugin: any): void {
    const formatState = (privacy: boolean) => JSON.stringify(privacy ? sanitizeDashStateForShare(loadPanelsState()) : loadPanelsState(), null, 2);
    const downloadText = (text: string, filename: string) => {
        const blob = new Blob([text], {type: "application/json"});
        const a = document.createElement("a");
        a.href = URL.createObjectURL(blob);
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    };
    const dlg = new Dialog({
        title: "面板与外观备份",
        width: "640px",
        content: `<div class="b3-dialog__content syfe-dash-backup">
            <div class="syfe-start__dash-empty">下面是全部面板的卡片顺序、固定卡片、显隐/宽度、自由画布坐标/缩放、单卡外观、背景壁纸/天空与毛玻璃外观；可下载为 JSON 或便携包（format=3，kind=dashboard/layout），也可粘贴后导入覆盖或追加为新面板。</div>
            <textarea class="b3-text-field syfe-dash-backup__text" id="syfe-dash-backup-json" spellcheck="false">${esc(formatState(false))}</textarea>
            <label class="syfe-clock-check syfe-dash-backup__privacy"><input type="checkbox" id="syfe-dash-backup-privacy"><span>脱敏导出：移除背景图片路径 / URL、标题图标路径与自定义搜索链接模板（面板备份本就不含笔记路径、日历链接与位置信息）</span></label>
            <div class="syfe-dash-backup__actions">
                <button class="b3-button b3-button--outline" id="syfe-dash-backup-download">下载 JSON</button>
                <button class="b3-button b3-button--outline" id="syfe-dash-package-current" title="导出当前面板为 v3 便携包">导出便携包（当前）</button>
                <button class="b3-button b3-button--outline" id="syfe-dash-package-all" title="导出全部面板为 v3 布局包">导出便携包（全部）</button>
                <button class="b3-button b3-button--outline" id="syfe-dash-export-html">导出带壁纸 HTML</button>
                <button class="b3-button b3-button--outline" id="syfe-dash-backup-copy">复制</button>
                <button class="b3-button b3-button--outline" id="syfe-dash-backup-import">导入覆盖</button>
                <button class="b3-button b3-button--outline" id="syfe-dash-backup-import-new" title="把粘贴内容里的面板追加为独立面板，不影响现有面板">追加为新面板</button>
                <button class="b3-button b3-button--text" id="syfe-dash-backup-close">关闭</button>
                <span id="syfe-dash-backup-status"></span>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const ta = root.querySelector("#syfe-dash-backup-json") as HTMLTextAreaElement;
    const status = root.querySelector("#syfe-dash-backup-status") as HTMLElement;
    const privacyEl = root.querySelector("#syfe-dash-backup-privacy") as HTMLInputElement | null;
    const isPrivate = () => privacyEl?.checked === true;
    privacyEl?.addEventListener("change", () => {
        ta.value = formatState(isPrivate());
        status.textContent = isPrivate() ? "已启用脱敏导出：文本框与后续导出均为脱敏内容" : "已关闭脱敏导出";
    });
    root.querySelector("#syfe-dash-backup-close")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dash-backup-download")?.addEventListener("click", () => {
        try {
            downloadText(ta.value, `syfe-dashboard-backup-${todayKey()}.json`);
            status.textContent = "已生成下载";
        } catch (e) {
            status.textContent = `下载失败：${(e as Error)?.message || e}`;
        }
    });
    root.querySelector("#syfe-dash-package-current")?.addEventListener("click", () => {
        try {
            const pkg = buildPortablePackage("dashboard", isPrivate());
            ta.value = JSON.stringify(pkg, null, 2);
            downloadText(ta.value, `syfe-dashboard-package-${todayKey()}.json`);
            status.textContent = `已导出便携包（当前面板，${pkg.meta.cardCount} 张可见卡片）`;
        } catch (e) {
            status.textContent = `导出失败：${(e as Error)?.message || e}`;
        }
    });
    root.querySelector("#syfe-dash-package-all")?.addEventListener("click", () => {
        try {
            const pkg = buildPortablePackage("layout", isPrivate());
            ta.value = JSON.stringify(pkg, null, 2);
            downloadText(ta.value, `syfe-dashboard-layout-${todayKey()}.json`);
            status.textContent = `已导出布局便携包（${pkg.meta.panelCount} 个面板）`;
        } catch (e) {
            status.textContent = `导出失败：${(e as Error)?.message || e}`;
        }
    });
    root.querySelector("#syfe-dash-export-html")?.addEventListener("click", () => {
        try {
            const sec = document.querySelector('.syfe-start__section[data-section="dashboard"]') as HTMLElement | null;
            if (!sec) throw new Error("当前不在今日概览页");
            const clone = sec.cloneNode(true) as HTMLElement;
            clone.querySelectorAll(".syfe-dash-layout-actions,.syfe-dash-panels,.syfe-dash-card-tools,.syfe-dash-card-resize,.syfe-dash-resize-handle").forEach(el => el.remove());
            if (isPrivate()) {
                clone.querySelectorAll(".syfe-dash-bg__layer,img,.syfe-dash-title-icon.is-image").forEach(el => el.remove());
            }
            let css = "";
            for (const sheet of Array.from(document.styleSheets)) {
                try {
                    css += Array.from(sheet.cssRules || []).map(r => r.cssText).join("\n") + "\n";
                } catch {
                    // 跨源样式表跳过
                }
            }
            const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><base href="${window.location.origin}/"><title>今日概览</title><style>${css}</style></head><body class="${document.body.className}">${clone.outerHTML}</body></html>`;
            const blob = new Blob([html], {type: "text/html;charset=utf-8"});
            const a = document.createElement("a");
            a.href = URL.createObjectURL(blob);
            a.download = `syfe-dashboard-${todayKey()}.html`;
            document.body.appendChild(a);
            a.click();
            a.remove();
            window.setTimeout(() => URL.revokeObjectURL(a.href), 1000);
            status.textContent = "已导出带壁纸 / 天空 / 单卡外观的单面板 HTML";
        } catch (e) {
            status.textContent = `导出失败：${(e as Error)?.message || e}`;
        }
    });
    root.querySelector("#syfe-dash-backup-copy")?.addEventListener("click", () => {
        void (async () => {
            try {
                await navigator.clipboard.writeText(ta.value);
                status.textContent = "已复制到剪贴板";
            } catch {
                ta.select();
                status.textContent = "请按 Ctrl+C 复制";
            }
        })();
    });
    const runImport = (mode: "replace" | "append") => {
        try {
            const parsed = JSON.parse(ta.value);
            const isPortable = parsed && typeof parsed === "object" && (Number(parsed.format) >= PORTABLE_PACKAGE_FORMAT || typeof parsed.kind === "string");
            if (isPortable) {
                const imported = portablePanelsFromPackage(parsed);
                const importedShared = normalizeSharedPins(parsed?.payload?.sharedPins);
                const st = loadPanelsState();
                let lastId = "";
                if (mode === "replace") {
                    st.panels = imported.map(p => ({...p, id: panelId()}));
                    st.activeId = st.panels[0].id;
                    if (Object.keys(importedShared).length) st.sharedPins = importedShared;
                    else delete st.sharedPins;
                } else {
                    for (const p of imported) {
                        const id = panelId();
                        st.panels.push({...p, id});
                        lastId = id;
                    }
                    st.activeId = lastId;
                    if (Object.keys(importedShared).length) {
                        st.sharedPins = {...(st.sharedPins || {})};
                        for (const k of Object.keys(importedShared)) {
                            if (!st.sharedPins[k]) st.sharedPins[k] = importedShared[k];
                        }
                    }
                }
                savePanelsState(st);
                dlg.destroy();
                rerenderDashboardSection(plugin);
                showMessage(mode === "append" ? `已追加导入 ${imported.length} 个面板` : `已导入便携包（${imported.length} 个面板）`, 2400, "info");
                return;
            }
            if (!Array.isArray(parsed?.panels) || !parsed.panels.length) throw new Error("缺少 panels 数组");
            if (mode === "append") {
                const st = loadPanelsState();
                let lastId = "";
                for (const raw of parsed.panels) {
                    const p = normalizePortablePanel(raw);
                    if (!p) continue;
                    p.id = panelId();
                    st.panels.push(p);
                    lastId = p.id;
                }
                if (!lastId) throw new Error("没有可导入的面板");
                st.activeId = lastId;
                savePanelsState(st);
            } else {
                if (!parsed.panels.some((p: any) => p && typeof p.id === "string" && p.id.trim())) throw new Error("面板缺少 id");
                const prev = localStorage.getItem(DASH_PANELS_STORAGE);
                localStorage.setItem(DASH_PANELS_STORAGE, JSON.stringify(parsed));
                const normalized = loadPanelsState();
                if (!normalized.panels.length) {
                    if (prev == null) localStorage.removeItem(DASH_PANELS_STORAGE);
                    else localStorage.setItem(DASH_PANELS_STORAGE, prev);
                    throw new Error("没有可用面板");
                }
                savePanelsState(normalized);
            }
            dlg.destroy();
            rerenderDashboardSection(plugin);
            showMessage(mode === "append" ? "已追加导入为独立面板" : "面板配置已导入", 2400, "info");
        } catch (e) {
            status.textContent = `导入失败：${(e as Error)?.message || e}`;
        }
    };
    root.querySelector("#syfe-dash-backup-import")?.addEventListener("click", () => runImport("replace"));
    root.querySelector("#syfe-dash-backup-import-new")?.addEventListener("click", () => runImport("append"));
}

/** Hearth Onboarding 向导：分析规划器与库内容，推荐卡片并一键应用到当前面板。 */
function openDashWizardDialog(plugin: any): void {
    const dlg = new Dialog({
        title: "仪表盘向导",
        width: "600px",
        content: `<div class="b3-dialog__content syfe-dash-wizard">
            <div class="syfe-start__dash-empty" id="syfe-dash-wizard-status">正在分析你的库内容与规划数据…</div>
            <div id="syfe-dash-wizard-body"></div>
            <div class="syfe-dash-backup__actions">
                <button class="b3-button b3-button--outline" id="syfe-dash-wizard-apply">应用到当前面板</button>
                <button class="b3-button b3-button--text" id="syfe-dash-wizard-cancel">取消</button>
                <span id="syfe-dash-wizard-msg"></span>
            </div>
        </div>`,
    });
    const root = dlg.element;
    const statusEl = root.querySelector("#syfe-dash-wizard-status") as HTMLElement;
    const bodyEl = root.querySelector("#syfe-dash-wizard-body") as HTMLElement;
    const msgEl = root.querySelector("#syfe-dash-wizard-msg") as HTMLElement;
    root.querySelector("#syfe-dash-wizard-cancel")?.addEventListener("click", () => dlg.destroy());
    root.querySelector("#syfe-dash-wizard-apply")?.addEventListener("click", () => {
        const boxes = bodyEl.querySelectorAll<HTMLInputElement>('input[data-key]');
        if (!boxes.length) {
            msgEl.textContent = "仍在分析，请稍候…";
            return;
        }
        const chosen = new Set<string>();
        boxes.forEach(b => { if (b.checked) chosen.add(b.dataset.key || ""); });
        if (!chosen.size) {
            msgEl.textContent = "至少勾选一张卡片";
            return;
        }
        const st = loadPanelsState();
        const panel = activeDashPanel(st);
        const curByKey = new Map(panel.cards.map(c => [c.key, c]));
        panel.cards = DASH_CARD_DEFS.map(def => {
            const old = curByKey.get(def.key);
            return {
                key: def.key,
                hidden: !chosen.has(def.key),
                wide: old ? old.wide : !!def.wide,
                ...(old?.pinned ? {pinned: true} : {}),
            };
        });
        savePanelsState(st);
        dlg.destroy();
        rerenderDashboardSection(plugin);
        showMessage(`已应用向导布局（显示 ${chosen.size} 张卡片）`, 2600, "info");
    });
    void (async () => {
        let data: any = {};
        try {
            const store: any = await import("../planner/store");
            if (!store.isLoaded()) await store.loadPlanner(plugin);
            data = store.getData() || {};
        } catch {
            data = {};
        }
        const recommended: string[] = [];
        const reasons = new Map<string, string>();
        const push = (key: string, why: string) => {
            if (!DASH_CARD_DEFS.some(d => d.key === key) || recommended.includes(key)) return;
            recommended.push(key);
            reasons.set(key, why);
        };
        push("stats", "基础概览");
        push("recent", "最近文档");
        push("search", "快速搜索");
        push("clock", "时钟");
        push("minical", "日历");
        push("todayplan", "今日计划");
        const habits = Array.isArray(data.habits) ? data.habits.length : 0;
        if (habits) push("habits", `${habits} 个习惯`);
        const goals = Array.isArray(data.goals) ? data.goals.length : 0;
        if (goals) push("goals", `${goals} 个目标`);
        const tasks = Array.isArray(data.tasks) ? data.tasks : [];
        const pendingTasks = tasks.filter((t: any) => !t?.done && !t?.completed && !t?.doneAt && !t?.completedAt).length;
        if (pendingTasks) {
            push("tasks", `${pendingTasks} 个未完成任务`);
            push("upcoming", "未来 7 天");
            push("schedule", "日程");
            push("operon", "任务工作台");
        }
        const countdowns = Array.isArray(data.countdowns) ? data.countdowns.length : 0;
        if (countdowns) push("countdown", `${countdowns} 个倒数日`);
        const timeLogs = (Array.isArray(data.timeLogs) ? data.timeLogs.length : 0) + (Array.isArray(data.sessions) ? data.sessions.length : 0);
        if (timeLogs) push("focus", `${timeLogs} 条专注记录`);
        const srsCards = Array.isArray(data.studies?.cards) ? data.studies.cards.length : 0;
        if (srsCards) push("srs", `${srsCards} 张闪卡`);
        if (cached && cached.total > 0) {
            push("heat", "近一年活跃度");
            push("tags", "标签");
            push("random", "随机回顾");
            push("folders", "文件夹");
        }
        push("dlog", "每日记录");
        push("actions", "快捷入口");
        statusEl.textContent = `根据当前库分析，推荐 ${recommended.length} 张卡片（已预先勾选）；可继续勾选其它卡片，应用后将替换当前面板的卡片显隐。`;
        const current = activeDashPanel();
        const curHidden = new Set(current.cards.filter(c => c.hidden).map(c => c.key));
        bodyEl.innerHTML = `<div class="syfe-dash-wizard__list">${DASH_CARD_DEFS.map(def => {
            const rec = recommended.includes(def.key);
            const tag = rec
                ? `<span class="syfe-dash-wizard__tag">推荐 · ${esc(reasons.get(def.key) || "")}</span>`
                : (!curHidden.has(def.key) ? `<span class="syfe-dash-wizard__tag syfe-dash-wizard__tag--muted">当前显示</span>` : "");
            return `<label class="syfe-dash-wizard__row">
                <input type="checkbox" data-key="${esc(def.key)}" ${rec ? "checked" : ""}>
                <span class="syfe-dash-wizard__name">${esc(def.title)}</span>
                <span class="syfe-dash-wizard__hint">${esc(def.hint || "")}</span>
                ${tag}
            </label>`;
        }).join("")}</div>`;
    })().catch(e => {
        statusEl.textContent = `分析失败：${(e as Error)?.message || e}`;
    });
}

/** 「今日概览」内的点击：最近修改一行 → 打开对应文档。 */
export function handleStartDashboardClick(e: MouseEvent, plugin: any): boolean {
    if (handleHearthExtraClick(e, plugin)) return true;
    const dvOpen = (e.target as HTMLElement)?.closest?.("[data-dv-open]") as HTMLElement | null;
    if (dvOpen) {
        const path = dvOpen.dataset.dvOpen || "";
        if (path) {
            e.preventDefault();
            e.stopPropagation();
            const line = Number(dvOpen.dataset.dvLine || 0);
            try {
                if (line) plugin?.openFileAtLine?.(path, line);
                else void plugin?.openFile?.(path);
            } catch {
                // ignore
            }
            return true;
        }
    }
    const actionEl = (e.target as HTMLElement).closest("[data-dash-action]") as HTMLElement | null;
    if (actionEl) {
        const action = actionEl.dataset.dashAction || "";
        if (action === "dash-card-to-dock") {
            const key = actionEl.closest("[data-dash-card]")?.getAttribute("data-dash-card") || actionEl.dataset.cardKey || "";
            if (key) window.dispatchEvent(new CustomEvent("syfe:open-dash-card-dock", {detail: {key}}));
            return true;
        }
        if (action === "dash-card-pop") {
            const key = actionEl.closest("[data-dash-card]")?.getAttribute("data-dash-card") || actionEl.dataset.cardKey || "";
            if (key) openDashboardCardFloating(plugin, key);
            return true;
        }
        if (action === "clock-face" || action === "clock-hour12" || action === "clock-seconds") {
            const cfg = loadDashClockCfg();
            if (action === "clock-face") {
                const idx = DASH_CLOCK_FACES.indexOf(cfg.face);
                cfg.face = DASH_CLOCK_FACES[(idx + 1) % DASH_CLOCK_FACES.length];
            } else if (action === "clock-hour12") cfg.hour12 = !cfg.hour12;
            else cfg.showSeconds = !cfg.showSeconds;
            saveDashClockCfg(cfg);
            rerenderDashboardSection(plugin);
            ensureClockTicker();
            return true;
        }
        if (action === "clock-settings") {
            openClockSettingsDialog(plugin);
            return true;
        }
        if (action === "dash-appearance") {
            openDashAppearanceDialog(plugin);
            return true;
        }
        if (action === "dash-backup") {
            openDashBackupDialog(plugin);
            return true;
        }
        if (action === "panel-single") {
            openDashSingleCardDialog(plugin);
            return true;
        }
        if (action === "dash-single-style") {
            const p0 = activeDashPanel();
            const key = p0.singleCard || "";
            if (key) {
                const shared = !!loadPanelsState().sharedPins?.[key] && !p0.cards.some(c => c.key === key);
                openDashCardStyleDialog(plugin, key, shared);
            }
            return true;
        }
        if (action === "dash-wizard") {
            openDashWizardDialog(plugin);
            return true;
        }
        if (action === "dash-card-style") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            openDashCardStyleDialog(plugin, card?.dataset.dashCard || "", card?.dataset.sharedPin === "true");
            return true;
        }
        if (action === "dash-shared-pin") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            const key = card?.dataset.dashCard || "";
            if (!key) return true;
            const st = loadPanelsState();
            if (st.sharedPins?.[key]) {
                delete st.sharedPins[key];
                if (!Object.keys(st.sharedPins).length) delete st.sharedPins;
            } else {
                const entry = buildSharedPinEntry(st, key, card);
                if (entry) {
                    if (!st.sharedPins) st.sharedPins = {};
                    st.sharedPins[key] = entry;
                }
            }
            savePanelsState(st);
            rerenderDashboardSection(plugin);
            return true;
        }
        if (action === "task-fields-config") {
            openTaskFieldsDialog(plugin);
            return true;
        }
        if (action === "task-field-edit") {
            openTaskFieldEditDialog(plugin, Number(actionEl.dataset.taskIdx) || 0, actionEl.dataset.fieldKey || "");
            return true;
        }
        if (action === "dash-card-views") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            openDashCardViewsDialog(plugin, card?.dataset.dashCard || "");
            return true;
        }
        if (action === "dash-card-narrow") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            openDashCardNarrowDialog(plugin, card?.dataset.dashCard || "");
            return true;
        }
        if (action === "narrow-move-up" || action === "narrow-move-down") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            const dash = card?.closest(".syfe-start__dash") as HTMLElement | null;
            if (!card || !dash || card.dataset.sharedPin === "true") return true;
            const visible = Array.from(dash.querySelectorAll<HTMLElement>("[data-dash-card]"))
                .filter(c => c.dataset.sharedPin !== "true" && c.dataset.hidden !== "true" && c.dataset.narrowHidden !== "true")
                .map((c, domIndex) => ({
                    el: c,
                    domIndex,
                    ord: c.dataset.narrowOrder !== undefined && c.dataset.narrowOrder !== "" && Number.isFinite(Number(c.dataset.narrowOrder))
                        ? Number(c.dataset.narrowOrder)
                        : 500,
                }))
                .sort((a, b) => (a.ord - b.ord) || (a.domIndex - b.domIndex));
            const idx = visible.findIndex(v => v.el === card);
            const swapIdx = idx + (action === "narrow-move-up" ? -1 : 1);
            if (idx < 0 || swapIdx < 0 || swapIdx >= visible.length) return true;
            [visible[idx], visible[swapIdx]] = [visible[swapIdx], visible[idx]];
            const st = loadPanelsState();
            const panel = activeDashPanel(st);
            visible.forEach((v, i) => {
                const nextOrder = (i + 1) * 10;
                v.el.dataset.narrowOrder = String(nextOrder);
                v.el.style.setProperty("--syfe-narrow-order", String(nextOrder));
                const item = panel.cards.find(c => c.key === v.el.dataset.dashCard);
                if (item) item.narrowOrder = nextOrder;
            });
            savePanelsState(st);
            rerenderDashboardSection(plugin);
            window.setTimeout(() => syncDashNarrow(document), 0);
            return true;
        }
        if (action === "narrow-expand") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            if (card) {
                const open = card.classList.toggle("is-narrow-open");
                actionEl.textContent = open ? "▾ 收起" : "▸ 展开";
                actionEl.classList.toggle("is-open", open);
            }
            return true;
        }
        if (action === "dash-phone-preview") {
            const sec = actionEl.closest(".syfe-dash-section") as HTMLElement | null;
            if (sec) {
                dashPhonePreview = !dashPhonePreview;
                sec.classList.toggle("is-phone-preview", dashPhonePreview);
                actionEl.classList.toggle("is-active", dashPhonePreview);
                actionEl.textContent = dashPhonePreview ? "退出预览" : "手机预览";
                syncDashNarrow(document);
            }
            return true;
        }
        if (action === "dash-card-view") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            const primary = card?.dataset.dashCard || "";
            const viewKey = actionEl.dataset.viewKey || "";
            if (!primary || !viewKey) return true;
            const st = loadPanelsState();
            if (setDashCardActiveView(st, primary, viewKey)) savePanelsState(st);
            rerenderDashboardSection(plugin);
            dashRotateLast.set(primary, Date.now());
            if (viewKey === "tasks") void loadDashboardTasks(plugin);
            if (viewKey === "calendar") void loadMiniMonthActivity();
            return true;
        }
        if (action === "panel-jump") {
            const id = actionEl.dataset.panelId || "";
            if (id) switchDashboardById(id);
            return true;
        }
        if (action === "panel-add") {
            const st = loadPanelsState();
            askPanelName("新建面板", `面板 ${st.panels.length + 1}`, (name, icon) => {
                const cur = loadPanelsState();
                const id = panelId();
                cur.panels.push({id, name, ...(icon ? {icon} : {}), cards: defaultDashLayout(), free: {enabled: false, positions: {}}, appearance: {...DEFAULT_DASH_APPEARANCE}, cardStyles: {}});
                cur.activeId = id;
                savePanelsState(cur);
                rerenderDashboardSection(plugin);
            });
            return true;
        }
        if (action === "panel-rename") {
            const active = activeDashPanel();
            askPanelName("编辑面板", active.name, (name, icon) => {
                const cur = loadPanelsState();
                const panel = activeDashPanel(cur);
                panel.name = name;
                if (icon) panel.icon = icon;
                else delete panel.icon;
                savePanelsState(cur);
                rerenderDashboardSection(plugin);
            }, active.icon || "");
            return true;
        }
        if (action === "panel-move-left" || action === "panel-move-right") {
            const cur = loadPanelsState();
            const idx = cur.panels.findIndex(p => p.id === cur.activeId);
            const next = action === "panel-move-left" ? idx - 1 : idx + 1;
            if (idx >= 0 && next >= 0 && next < cur.panels.length) {
                const [moved] = cur.panels.splice(idx, 1);
                cur.panels.splice(next, 0, moved);
                savePanelsState(cur);
                rerenderDashboardSection(plugin);
            }
            return true;
        }
        if (action === "panel-delete") {
            const st = loadPanelsState();
            if (st.panels.length <= 1) return true;
            const active = activeDashPanel(st);
            confirm("删除面板", `确定删除面板「${active.name}」吗？`, () => {
                const cur = loadPanelsState();
                if (cur.panels.length <= 1) return;
                cur.panels = cur.panels.filter(p => p.id !== active.id);
                if (!cur.panels.some(p => p.id === cur.activeId)) cur.activeId = cur.panels[0].id;
                savePanelsState(cur);
                rerenderDashboardSection(plugin);
            });
            return true;
        }
        if (action === "layout-free") {
            const section = actionEl.closest(".syfe-start__section");
            const dash = section?.querySelector(".syfe-start__dash") as HTMLElement | null;
            if (!dash) return true;
            const st = loadFreeState();
            if (!st.enabled) {
                const dashRect = dash.getBoundingClientRect();
                const gap = 12;
                const width = dash.clientWidth || dashRect.width || 900;
                const colW = Math.max(140, Math.floor((width - gap) / 2));
                st.positions = {};
                let autoY = 0;
                dash.querySelectorAll<HTMLElement>("[data-dash-card]").forEach(card => {
                    const key = card.dataset.dashCard || "";
                    const r = card.getBoundingClientRect();
                    const isWide = card.dataset.wide === "true";
                    const w = Math.round(r.width) || (isWide ? Math.min(width, colW * 2 + gap) : colW);
                    if (card.dataset.hidden === "true" || !r.width || !r.height) return;
                    const x = Math.round(r.left - dashRect.left);
                    let y = Math.round(r.top - dashRect.top);
                    if (!Number.isFinite(y) || y < 0) y = autoY;
                    st.positions[key] = {x: Math.max(0, Math.min(Math.max(0, width - w), x)), y: Math.max(0, y), w};
                    autoY = Math.max(autoY, y + Math.round(r.height) + gap);
                });
                st.enabled = true;
            } else {
                st.enabled = false;
            }
            saveFreeState(st);
            applyFreeLayout(dash, st);
            return true;
        }
        if (action === "layout-toggle") {
            const section = actionEl.closest(".syfe-start__section");
            const dash = section?.querySelector(".syfe-start__dash") as HTMLElement | null;
            if (!dash) return true;
            const editing = !dash.classList.contains("is-editing");
            dash.classList.toggle("is-editing", editing);
            activeDragKey = "";
            dash.querySelectorAll<HTMLElement>("[data-dash-card]").forEach(card => {
                card.draggable = editing;
                card.classList.remove("is-dragging", "is-drop-before", "is-drop-after");
            });
            actionEl.textContent = editing ? "完成" : "布局";
            const reset = section?.querySelector('[data-dash-action="layout-reset"]') as HTMLElement | null;
            if (reset) reset.hidden = !editing;
            return true;
        }
        if (action === "layout-reset") {
            const root = actionEl.closest(".syfe-start__section")?.querySelector(".syfe-start__dash") as HTMLElement | null;
            if (!root) return true;
            for (const item of defaultDashLayout()) {
                const card = root.querySelector(`[data-dash-card="${item.key}"]`) as HTMLElement | null;
                if (!card) continue;
                card.dataset.hidden = item.hidden ? "true" : "false";
                card.dataset.wide = item.wide ? "true" : "false";
                card.classList.toggle("syfe-start__dash-card--wide", !!item.wide);
                const hideBtn = card.querySelector('[data-dash-action="dash-hide"]') as HTMLElement | null;
                if (hideBtn) hideBtn.textContent = item.hidden ? "显示" : "隐藏";
                const wideBtn = card.querySelector('[data-dash-action="dash-wide"]') as HTMLElement | null;
                if (wideBtn) wideBtn.textContent = item.wide ? "常规" : "加宽";
                root.appendChild(card);
            }
            try {
                const panels = loadPanelsState();
                activeDashPanel(panels).free = {enabled: false, positions: {}};
                savePanelsState(panels);
            } catch {
                // ignore
            }
            applyFreeLayout(root, loadFreeState());
            saveDashLayoutFromDom();
            return true;
        }
        if (action === "dash-up" || action === "dash-down" || action === "dash-wide" || action === "dash-hide" || action === "dash-pin") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            const root = card?.parentElement;
            if (!card || !root) return true;
            if (action === "dash-hide") {
                if (card.dataset.pinned === "true") {
                    showMessage("已固定到顶部的卡片请先取消固定再隐藏", 2000, "info");
                    return true;
                }
                const hidden = card.dataset.hidden === "true";
                card.dataset.hidden = hidden ? "false" : "true";
                actionEl.textContent = hidden ? "隐藏" : "显示";
            } else if (action === "dash-pin") {
                const pinned = card.dataset.pinned === "true";
                const nextPinned = !pinned;
                card.dataset.pinned = nextPinned ? "true" : "false";
                card.classList.toggle("is-pinned", nextPinned);
                actionEl.textContent = nextPinned ? "📌" : "📍";
                actionEl.classList.toggle("is-active", nextPinned);
                actionEl.title = nextPinned ? "取消固定" : "固定到顶部并保持可见";
                if (nextPinned) {
                    card.dataset.hidden = "false";
                    const hideBtn = card.querySelector('[data-dash-action="dash-hide"]') as HTMLElement | null;
                    if (hideBtn) hideBtn.textContent = "隐藏";
                    const firstUnpinned = Array.from(root.querySelectorAll<HTMLElement>("[data-dash-card]")).find(el => el !== card && el.dataset.pinned !== "true");
                    root.insertBefore(card, firstUnpinned || null);
                } else {
                    const cardsInDom = Array.from(root.querySelectorAll<HTMLElement>("[data-dash-card]"));
                    const lastPinned = cardsInDom.filter(el => el !== card && el.dataset.pinned === "true").pop();
                    if (lastPinned) root.insertBefore(card, lastPinned.nextElementSibling);
                }
            } else if (action === "dash-wide") {
                const wide = card.dataset.wide === "true";
                const nextWide = !wide;
                card.dataset.wide = nextWide ? "true" : "false";
                card.classList.toggle("syfe-start__dash-card--wide", nextWide);
                actionEl.textContent = nextWide ? "常规" : "加宽";
            } else if (action === "dash-up") {
                const prev = card.previousElementSibling as HTMLElement | null;
                if (prev?.hasAttribute("data-dash-card")) root.insertBefore(card, prev);
            } else {
                const next = card.nextElementSibling as HTMLElement | null;
                if (next?.hasAttribute("data-dash-card")) root.insertBefore(next, card);
            }
            saveDashLayoutFromDom();
            return true;
        }
        if (action === "random") {
            void (async () => {
                try {
                    const rows = await querySQL("SELECT id FROM blocks WHERE type = 'd' ORDER BY RANDOM() LIMIT 1");
                    const id = String(rows?.[0]?.id || "");
                    if (id) await openSiyuanDoc(id, plugin?.app);
                } catch (err) {
                    console.warn("[siyuan-virtual-tree] 随机打开文档失败:", err);
                }
            })();
            return true;
        }
        if (action === "random-refresh") {
            void refreshRandomDoc();
            return true;
        }
        if (action === "random-open") {
            if (randomDoc?.id) void openSiyuanDoc(randomDoc.id, plugin?.app);
            return true;
        }
        if (action === "minical-prev" || action === "minical-next" || action === "minical-today") {
            miniCalOffset = action === "minical-today"
                ? 0
                : miniCalOffset + (action === "minical-prev" ? -1 : 1);
            const host = document.getElementById("syfe-dash-minical");
            if (host) host.innerHTML = miniCalendarHTML();
            void loadMiniMonthActivity();
            return true;
        }
        if (action === "minical-day") {
            const date = actionEl.dataset.date || "";
            if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
                try {
                    openDailyLogDialog(plugin, date);
                } catch (err) {
                    console.warn("[siyuan-virtual-tree] 打开每日记录失败:", err);
                }
            }
            return true;
        }
        if (action === "scratch-clear") {
            const wrap = actionEl.closest(".syfe-start__scratch");
            const ta = wrap?.querySelector("[data-dash-scratch]") as HTMLTextAreaElement | null;
            if (ta) ta.value = "";
            try {
                localStorage.removeItem(SCRATCH_STORAGE);
            } catch {
                // ignore
            }
            const status = wrap?.querySelector(".syfe-start__scratch-status") as HTMLElement | null;
            if (status) status.textContent = "已清空";
            return true;
        }
        if (action === "dash-habit-toggle") {
            const id = actionEl.dataset.habitId || "";
            if (id) {
                try {
                    toggleCheckin(plugin, id, todayKey());
                    const host = document.getElementById("syfe-dash-habits");
                    if (host) host.innerHTML = todayHabitsCardHTML();
                    const plan = document.getElementById("syfe-dash-todayplan");
                    if (plan) plan.innerHTML = todayPlanHTML();
                } catch (err) {
                    console.warn("[siyuan-virtual-tree] 今日习惯打卡失败:", err);
                }
            }
            return true;
        }
        if (action === "dash-note-clear") {
            const input = document.querySelector("[data-dash-note-input]") as HTMLTextAreaElement | null;
            if (input) input.value = "";
            writeNoteText("");
            const preview = document.getElementById("syfe-dash-note-preview");
            if (preview) void renderNotePreview(preview, "");
            return true;
        }
        if (action === "dash-calc-clear") {
            const input = document.getElementById("syfe-dash-calc-input") as HTMLInputElement | null;
            if (input) input.value = "";
            writeCalcText("");
            const resultEl = document.getElementById("syfe-dash-calc-result");
            if (resultEl) resultEl.textContent = "";
            return true;
        }
        if (action === "dash-calc-copy") {
            const resultEl = document.getElementById("syfe-dash-calc-result");
            const text = (resultEl?.textContent || "").replace(/^=\s*/, "").trim();
            if (!text) {
                showMessage("没有可复制的结果", 1800, "info");
                return true;
            }
            copyTextToClipboard(text);
            showMessage(`已复制：${text}`, 1800, "info");
            return true;
        }
        if (action === "fav-view") {
            const view = actionEl.dataset.favView === "tiles" ? "tiles" : "list";
            try {
                localStorage.setItem(FAV_VIEW_LS, view);
            } catch { /* ignore */ }
            void refreshFavoritesList();
            return true;
        }
        if (action === "favorite-open") {
            const index = Number(actionEl.dataset.favoriteIndex);
            const item = getFavorites()[index];
            if (item) {
                try {
                    openEntry(plugin, item as any);
                } catch (err) {
                    console.warn("[siyuan-virtual-tree] 打开收藏失败:", err);
                }
            }
            return true;
        }
        if (action === "dash-query-run") {
            void runDashboardQuery(plugin);
            return true;
        }
        if (action === "dash-query-var") {
            const v = actionEl.dataset.var || "";
            const input = document.getElementById("syfe-dash-query-input") as HTMLInputElement | null;
            if (input && v) {
                const start = input.selectionStart ?? input.value.length;
                const end = input.selectionEnd ?? input.value.length;
                input.value = input.value.slice(0, start) + v + input.value.slice(end);
                const pos = start + v.length;
                try {
                    input.focus();
                    input.setSelectionRange(pos, pos);
                } catch {
                    // ignore
                }
                writeDashQueryText(input.value);
            }
            return true;
        }
        if (action === "dash-query-open") {
            const index = Number(actionEl.dataset.queryIndex);
            const row = dashQueryResult?.rows[index];
            if (row?.path) {
                try {
                    if (row.line) plugin?.openFileAtLine?.(row.path, row.line);
                    else void plugin?.openFile?.(row.path);
                } catch (err) {
                    console.warn("[siyuan-virtual-tree] 打开查询结果失败:", err);
                }
            }
            return true;
        }
        const langKey = action === "property-query" ? "openPropertyQuery"
            : action === "daily-log" ? "openDailyLog"
                : action === "snapshot" ? "openVaultSnapshot"
                    : action === "tag-center" ? "openNativeTagCenter"
                        : action === "open-countdown" || action === "open-planner" ? "openPlanner" : "";
        if (langKey) {
            try {
                (plugin?.commands || []).find((c: any) => c.langKey === langKey)?.callback?.();
            } catch (err) {
                console.warn("[siyuan-virtual-tree] 快捷入口执行失败:", err);
            }
        }
        return true;
    }
    const taskRow = (e.target as HTMLElement).closest("[data-dash-task-path]") as HTMLElement | null;
    if (taskRow) {
        const path = taskRow.dataset.dashTaskPath || "";
        const line = Number(taskRow.dataset.dashTaskLine) || 1;
        if (path) {
            try {
                plugin?.openFileAtLine?.(path, line);
            } catch (err) {
                console.warn("[siyuan-virtual-tree] 打开任务失败:", err);
            }
        }
        return true;
    }
    const row = (e.target as HTMLElement).closest("[data-dash-doc]") as HTMLElement | null;
    if (!row) return false;
    const id = row.dataset.dashDoc || "";
    if (!id) return true;
    try {
        void openSiyuanDoc(id, plugin?.app);
    } catch (err) {
        console.warn("[siyuan-virtual-tree] 打开文档失败:", err);
    }
    return true;
}
