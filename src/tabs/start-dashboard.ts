// 新标签页「今日概览」分区（Obsidian Hearth 仪表盘卡片的核心子集）。
//
// Hearth 的本体是 40+ 种自由拖拽卡片；这里只搬它最常用的两张：
//   1. 统计卡：文档总数 / 今日新建 / 今日更新
//   2. 最近修改：按 updated 倒序的 6 篇文档，点一行直接打开
// 数据来自内核 SQL（blocks 表），不读文件、不建索引；Hearth 的布局编辑器、
// 40 张卡与 26 个集成不迁（依赖 Obsidian 的 Dataview/Git/Jira 数据源）。
import {querySQL} from "../api/file";
import {openSiyuanDoc, openEntry} from "../components/entry-menu";
import {openDailyLogDialog} from "../components/daily-log-dialog";
import {getFavorites} from "../start-page";
import {dailyLogStreak, listDailyLogs, summarizeLogs, todayKeyOf, type DailyLogEntry, type DailyLogSummary} from "../utils/daily-log";
import {listNativeTagStats, type NativeTagStat} from "../utils/siyuan-tags";
import {getCountdowns, getHabits, openTasks, toggleCheckin} from "../planner/store";
import {countdownInfo, habitDay, habitStreak, isHabitScheduled, todaySummary} from "../planner/stats";
import {addDays, todayKey} from "../planner/dates";
import {evaluateExpression, formatCalcValue} from "../utils/calc-expr";
import {ensureSiyuanLute} from "../utils/lute-guard";

interface DashTaskRow {
    text: string;
    due: string;
    completed: string;
    path: string;
    line: number;
}

interface DashStats {
    total: number;
    todayNew: number;
    todayUpdated: number;
    recent: Array<{id: string; title: string; hpath: string; updated: string}>;
    /** 近 12 周每日新建文档数，用于活动热力图 */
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
    const first = new Date(year, month - 1, 1);
    const lead = (first.getDay() + 6) % 7; // 周一起始
    const total = new Date(year, month, 0).getDate();
    const cells: string[] = [];
    for (let i = 0; i < lead; i++) cells.push(`<span class="syfe-minical__blank"></span>`);
    for (let d = 1; d <= total; d++) {
        const dateKey = `${year}-${pad2(month)}-${pad2(d)}`;
        const stamp = `${year}${pad2(month)}${pad2(d)}`;
        const count = activity?.get(stamp) || 0;
        const hasLog = dashLogDates.has(dateKey);
        const level = count === 0 ? 0 : count <= 1 ? 1 : count <= 3 ? 2 : 3;
        const tip = `${dateKey}${hasLog ? " · 已记录每日记录" : ""}${count ? ` · 新建 ${count} 篇` : ""} · 点击记录`;
        cells.push(`<button type="button" class="syfe-minical__day syfe-minical__day--l${level}${dateKey === todayKey ? " is-today" : ""}${hasLog ? " has-log" : ""}" data-dash-action="minical-day" data-date="${dateKey}" title="${esc(tip)}"><span>${d}</span>${hasLog ? `<i class="syfe-minical__logdot"></i>` : ""}</button>`);
    }
    const weekdays = ["一", "二", "三", "四", "五", "六", "日"];
    return `<div class="syfe-minical">
        <div class="syfe-minical__head">
            <button type="button" class="b3-button b3-button--text" data-dash-action="minical-prev" title="上个月">‹</button>
            <span class="syfe-minical__label" id="syfe-minical-label">${year} 年 ${month} 月</span>
            <button type="button" class="b3-button b3-button--text" data-dash-action="minical-next" title="下个月">›</button>
            <button type="button" class="b3-button b3-button--text syfe-minical__today" data-dash-action="minical-today"${miniCalOffset === 0 ? " hidden" : ""}>今天</button>
        </div>
        <div class="syfe-minical__week">${weekdays.map(w => `<span>${w}</span>`).join("")}</div>
        <div class="syfe-minical__grid">${cells.join("")}</div>
        <div class="syfe-minical__legend"><span><i class="syfe-minical__legend-dot syfe-minical__legend-dot--log"></i>每日记录</span><span><i class="syfe-minical__legend-dot syfe-minical__legend-dot--act"></i>新建文档</span></div>
    </div>`;
}

async function loadMiniMonthActivity(): Promise<void> {
    const {year, month, key} = miniMonthMeta();
    if (monthActivityCache.has(key)) return;
    const start = `${year}${pad2(month)}01`;
    const next = month === 12 ? `${year + 1}0101` : `${year}${pad2(month + 1)}01`;
    try {
        const rows = await querySQL(`SELECT substr(created, 1, 8) AS day, COUNT(*) AS n FROM blocks WHERE type = 'd' AND created >= '${start}' AND created < '${next}' GROUP BY day ORDER BY day`);
        const map = new Map<string, number>();
        for (const row of rows || []) {
            const day = String(row?.day || "");
            if (day) map.set(day, Number(row?.n) || 0);
        }
        // 只有仍在看同一个月时才写缓存与重绘，避免快速翻月时旧请求覆盖
        if (miniMonthMeta().key === key) {
            monthActivityCache.set(key, map);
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

function calcResultText(expr: string): string {
    if (!expr.trim()) return "";
    const res = evaluateExpression(expr);
    return res.ok && res.value !== undefined ? `= ${formatCalcValue(res.value)}` : "表达式有误";
}

function calculatorCardHTML(): string {
    const expr = readCalcText();
    return `<div class="syfe-dash-calc">
        <div class="syfe-dash-calc-bar">
            <input class="b3-text-field syfe-dash-calc-input" id="syfe-dash-calc-input" data-dash-calc-input placeholder="如 (1+2)*3、sqrt(16)、15%*200" value="${esc(expr)}">
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-calc-clear">清空</button>
        </div>
        <div class="syfe-dash-calc-result" id="syfe-dash-calc-result">${esc(calcResultText(expr))}</div>
        <div class="syfe-dash-calc-hint">支持 + - * / ^、括号、% 百分比，sqrt / sin / cos / log / ln / min / max 等函数，pi、e 常量</div>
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
    headers: string[];
    rows: DashQueryRow[];
    matched: number;
    error: string;
}

let dashQueryResult: DashQueryState | null = null;
let dashQueryLoading = false;
let clockTimer = 0;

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

function favoritesCardHTML(): string {
    const items = getFavorites();
    if (!items.length) {
        return `<div class="syfe-start__dash-empty">还没有收藏；在文件树右键文件或文档点「收藏」</div>`;
    }
    return `<div class="syfe-start__dash-list">${items.slice(0, 6).map((it, index) => {
        const label = it.title || it.path || it.id || "";
        const sub = it.kind === "doc" ? "文档" : "文件";
        return `<div class="syfe-start__dash-row" data-dash-action="favorite-open" data-favorite-index="${index}" title="${esc(it.hpath || it.path || label)}">
            <span class="syfe-start__dash-doc">${it.kind === "doc" ? "📄 " : "📁 "}${esc(label)}</span>
            <span class="syfe-start__dash-time">${sub}</span>
        </div>`;
    }).join("")}</div>`;
}

function clockParts(): {time: string; date: string; greeting: string} {
    const d = new Date();
    const time = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
    const weekday = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
    const date = `${d.getFullYear()} 年 ${d.getMonth() + 1} 月 ${d.getDate()} 日 · 星期${weekday}`;
    const h = d.getHours();
    const greeting = h < 6 ? "夜深了，注意休息" : h < 9 ? "早上好" : h < 12 ? "上午好" : h < 14 ? "中午好" : h < 18 ? "下午好" : h < 23 ? "晚上好" : "夜深了，注意休息";
    return {time, date, greeting};
}

function clockCardHTML(): string {
    const c = clockParts();
    return `<div class="syfe-dash-clock">
        <div class="syfe-dash-clock-time" id="syfe-dash-clock-time">${c.time}</div>
        <div class="syfe-dash-clock-date" id="syfe-dash-clock-date">${esc(c.date)}</div>
        <div class="syfe-dash-clock-greet" id="syfe-dash-clock-greet">${esc(c.greeting)}</div>
    </div>`;
}

function ensureClockTicker(): void {
    if (clockTimer) return;
    clockTimer = window.setInterval(() => {
        const timeEl = document.getElementById("syfe-dash-clock-time");
        const dateEl = document.getElementById("syfe-dash-clock-date");
        const greetEl = document.getElementById("syfe-dash-clock-greet");
        if (!timeEl && !dateEl && !greetEl) {
            window.clearInterval(clockTimer);
            clockTimer = 0;
            return;
        }
        const c = clockParts();
        if (timeEl) timeEl.textContent = c.time;
        if (dateEl) dateEl.textContent = c.date;
        if (greetEl) greetEl.textContent = c.greeting;
    }, 1000);
}

function dashQueryStatusText(): string {
    if (dashQueryLoading) return "查询中…";
    const res = dashQueryResult;
    if (!res) return "输入 Dataview 查询，回车或点运行";
    if (res.error) return `查询失败：${res.error}`;
    const shown = Math.min(5, res.rows.length);
    return `命中 ${res.matched} 条${res.matched > shown ? ` · 显示前 ${shown} 条` : ""}`;
}

function dashQueryRowsHTML(): string {
    const res = dashQueryResult;
    if (!res || res.error || !res.rows.length) return "";
    return `<div class="syfe-start__dash-list syfe-dash-query-rows">${res.rows.slice(0, 5).map((row, index) => {
        const title = row.cells[0] || row.title || row.path;
        const rest = row.cells.slice(1, 3).join(" · ");
        return `<div class="syfe-start__dash-row" data-dash-action="dash-query-open" data-query-index="${index}" title="${esc(row.cells.join(" · ") || row.path)}">
            <span class="syfe-start__dash-doc">${esc(title)}</span>
            <span class="syfe-start__dash-time">${esc(rest)}</span>
        </div>`;
    }).join("")}</div>`;
}

function dashQueryCardHTML(): string {
    const status = esc(dashQueryStatusText());
    return `<div class="syfe-dash-query">
        <div class="syfe-dash-query-bar">
            <input class="b3-text-field syfe-dash-query-input" id="syfe-dash-query-input" data-dash-query-input placeholder='如 TABLE title, updated FROM "notes" LIMIT 10' value="${esc(readDashQueryText())}">
            <button type="button" class="b3-button b3-button--outline" data-dash-action="dash-query-run"${dashQueryLoading ? " disabled" : ""}>运行</button>
        </div>
        <div class="syfe-dash-query-status" id="syfe-dash-query-status">${status}</div>
        <div id="syfe-dash-query-result">${dashQueryRowsHTML()}</div>
    </div>`;
}

async function runDashboardQuery(plugin: any): Promise<void> {
    const input = document.getElementById("syfe-dash-query-input") as HTMLInputElement | null;
    const raw = input?.value ?? readDashQueryText();
    const query = raw.trim();
    writeDashQueryText(raw);
    const statusEl = document.getElementById("syfe-dash-query-status") as HTMLElement | null;
    const resultEl = document.getElementById("syfe-dash-query-result") as HTMLElement | null;
    const runBtn = document.querySelector('[data-dash-action="dash-query-run"]') as HTMLButtonElement | null;
    if (!query) {
        dashQueryResult = {query: "", headers: [], rows: [], matched: 0, error: "请输入查询"};
        if (statusEl) statusEl.textContent = dashQueryStatusText();
        if (resultEl) resultEl.innerHTML = "";
        return;
    }
    if (typeof plugin?.runPropertyQuery !== "function") {
        dashQueryResult = {query, headers: [], rows: [], matched: 0, error: "属性查询服务不可用"};
        if (statusEl) statusEl.textContent = dashQueryStatusText();
        if (resultEl) resultEl.innerHTML = "";
        return;
    }
    dashQueryLoading = true;
    if (runBtn) runBtn.disabled = true;
    if (statusEl) statusEl.textContent = "查询中…";
    if (resultEl) resultEl.innerHTML = "";
    try {
        const result = await plugin.runPropertyQuery(query);
        dashQueryResult = {
            query,
            headers: Array.isArray(result?.headers) ? result.headers.map(String) : [],
            rows: (Array.isArray(result?.rows) ? result.rows : []).slice(0, 5).map((row: any) => ({
                cells: Array.isArray(row?.cells) ? row.cells.map(String) : [],
                path: String(row?.note?.path || ""),
                line: Number(row?.line) > 0 ? Number(row.line) : undefined,
                title: String(row?.note?.title || ""),
            })),
            matched: Number(result?.matched) || 0,
            error: "",
        };
    } catch (e) {
        dashQueryResult = {query, headers: [], rows: [], matched: 0, error: (e as Error)?.message || String(e)};
    } finally {
        dashQueryLoading = false;
        if (runBtn) runBtn.disabled = false;
        const statusEl2 = document.getElementById("syfe-dash-query-status") as HTMLElement | null;
        if (statusEl2) statusEl2.textContent = dashQueryStatusText();
        const resultEl2 = document.getElementById("syfe-dash-query-result") as HTMLElement | null;
        if (resultEl2) resultEl2.innerHTML = dashQueryRowsHTML();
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
    start.setDate(start.getDate() - 83);
    // 从周一开始，列才是完整的“周”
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
    const head = todayEntry
        ? `今天已记录${todayEntry.weight !== undefined ? ` · ${todayEntry.weight} kg` : ""}`
        : "今天还没记录";
    return `<div class="syfe-start__dlog">
        <div class="syfe-start__dlog-head"><strong>${head}</strong><span>连续 ${streak} 天</span></div>
        <div class="syfe-start__dlog-row">近 7 天 · 平均体重 ${avgWeight} · 平均睡眠 ${summary.avgSleepHours === null ? "—" : `${summary.avgSleepHours} h`}</div>
        <div class="syfe-start__dlog-row">运动 ${summary.totalExerciseMin} 分钟 · 学习 ${summary.totalStudyMin} 分钟 · 支出 ¥${summary.totalExpense} · 饮水 ${summary.totalWaterMl} ml</div>
    </div>`;
}

function taskCardHTML(): string {
    if (!taskRows) {
        if (taskError) return `<div class="syfe-start__dash-empty">${esc(taskError)}</div>`;
        return `<div class="syfe-start__dash-empty">扫描中…</div>`;
    }
    if (!taskRows.length) return `<div class="syfe-start__dash-empty">没有未完成任务</div>`;
    return taskRows.slice(0, 5).map(row => `<div class="syfe-start__dash-row syfe-start__dash-task"
        data-dash-task-path="${esc(row.path)}" data-dash-task-line="${row.line}" title="${esc(row.text)}">
        <span class="syfe-start__dash-doc">${esc(row.text)}</span>
        <span class="syfe-start__dash-time">${esc(row.due || "无日期")}</span>
    </div>`).join("");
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
    const el = document.getElementById("syfe-dash-tasks");
    if (el) el.innerHTML = taskCardHTML();
    try {
        const result = await plugin.runPropertyQuery("TASK WHERE !completed SORT due ASC LIMIT 5");
        taskRows = (result?.rows || []).map((row: any) => ({
            text: String(row.cells?.[0] || ""),
            due: String(row.cells?.[1] || ""),
            completed: String(row.cells?.[2] || ""),
            path: String(row.note?.path || ""),
            line: Number(row.line) || 0,
        })).filter((row: DashTaskRow) => row.text && row.path);
        taskLoadedAt = Date.now();
    } catch (e) {
        taskError = `任务扫描失败：${(e as Error)?.message || e}`;
    } finally {
        taskLoading = false;
        const current = document.getElementById("syfe-dash-tasks");
        if (current) current.innerHTML = taskCardHTML();
    }
}

const DASH_LAYOUT_STORAGE = "syfe-dashboard-layout-v1";

interface DashLayoutItem {
    key: string;
    hidden: boolean;
    /** 未保存过时沿用卡片默认宽度（wide 卡片默认占两列） */
    wide?: boolean;
}

interface DashCardDef {
    key: string;
    title: string;
    hint?: string;
    wide?: boolean;
    body: () => string;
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
        body: () => `<div class="syfe-start__dash-list" id="syfe-dash-recent">${recentRows(cached)}</div>`,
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
        body: () => `<div id="syfe-dash-favorites">${favoritesCardHTML()}</div>`,
    },
    {
        key: "query",
        title: "保存的查询",
        hint: "Dataview 查询卡，回车运行",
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
        hint: "近 12 周新建文档",
        wide: true,
        body: () => `<div id="syfe-dash-heat">${heatmapHTML(cached)}</div>`,
    },
];

function defaultDashLayout(): DashLayoutItem[] {
    return DASH_CARD_DEFS.map(def => ({key: def.key, hidden: false, wide: !!def.wide}));
}

function loadDashLayout(): DashLayoutItem[] {
    try {
        const raw = JSON.parse(localStorage.getItem(DASH_LAYOUT_STORAGE) || "null");
        const saved = Array.isArray(raw?.cards) ? raw.cards : [];
        const byKey = new Map(DASH_CARD_DEFS.map(def => [def.key, def]));
        const out: DashLayoutItem[] = [];
        const seen = new Set<string>();
        for (const item of saved) {
            const key = String(item?.key || "");
            const def = byKey.get(key);
            if (!def || seen.has(key)) continue;
            seen.add(key);
            const wide = typeof item?.wide === "boolean" ? item.wide : !!def.wide;
            out.push({key, hidden: item?.hidden === true, wide});
        }
        for (const def of DASH_CARD_DEFS) {
            if (!seen.has(def.key)) out.push({key: def.key, hidden: false, wide: !!def.wide});
        }
        return out;
    } catch {
        return defaultDashLayout();
    }
}

function saveDashLayoutFromDom(): void {
    const root = document.querySelector(".syfe-start__dash");
    if (!root) return;
    const cards = Array.from(root.querySelectorAll<HTMLElement>("[data-dash-card]"));
    const layout: DashLayoutItem[] = cards
        .map(card => ({
            key: card.dataset.dashCard || "",
            hidden: card.dataset.hidden === "true",
            wide: card.dataset.wide === "true",
        }))
        .filter(item => !!item.key);
    try {
        localStorage.setItem(DASH_LAYOUT_STORAGE, JSON.stringify({version: 1, cards: layout}));
    } catch {
        // localStorage 不可用时仅在当前页面生效
    }
}

function dashCardHTML(def: DashCardDef, item: DashLayoutItem): string {
    const hidden = item.hidden;
    const wide = typeof item.wide === "boolean" ? item.wide : !!def.wide;
    const hint = def.hint ? ` <span class="syfe-start__dash-hint">${esc(def.hint)}</span>` : "";
    return `<div class="syfe-start__dash-card${wide ? " syfe-start__dash-card--wide" : ""}" data-dash-card="${esc(def.key)}" data-hidden="${hidden ? "true" : "false"}" data-wide="${wide ? "true" : "false"}" draggable="false">
        <div class="syfe-dash-card-tools">
            <span class="syfe-dash-card-drag" title="拖动卡片调整顺序">⠿</span>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-up" title="上移">↑</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-down" title="下移">↓</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-wide" title="切换单列 / 双列宽度">${wide ? "常规" : "加宽"}</button>
            <button type="button" class="b3-button b3-button--text" data-dash-action="dash-hide" title="显示 / 隐藏卡片">${hidden ? "显示" : "隐藏"}</button>
        </div>
        <div class="syfe-start__dash-title">${esc(def.title)}${hint}</div>
        ${def.body()}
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
    }, 0);
    const byKey = new Map(DASH_CARD_DEFS.map(def => [def.key, def]));
    const cards = loadDashLayout()
        .map(item => {
            const def = byKey.get(item.key);
            return def ? dashCardHTML(def, item) : "";
        })
        .join("");
    return `<section class="syfe-start__section" data-section="dashboard">
        <div class="syfe-start__section-head">
            <svg><use xlink:href="#iconCalendar"></use></svg>
            <span>今日概览</span>
            <span class="syfe-start__count">${new Date().toLocaleDateString("zh-CN")}</span>
            <span class="syfe-dash-layout-actions">
                <button class="b3-button b3-button--text syfe-dash-layout-reset" data-dash-action="layout-reset" hidden>恢复默认</button>
                <button class="b3-button b3-button--text syfe-dash-layout-btn" data-dash-action="layout-toggle" title="调整卡片顺序与显隐">布局</button>
            </span>
        </div>
        <div class="syfe-start__dash">${cards}</div>
    </section>`;
}

/** 后台取数并就地刷新（不重绘整个页签，避免打断搜索框输入）。 */
export async function refreshDashboardStats(plugin?: any): Promise<void> {
    if (loading) return;
    loading = true;
    try {
        const day = todayStamp();
        const cutoffDate = new Date();
        cutoffDate.setDate(cutoffDate.getDate() - 90);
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
        const setNum = (id: string, n: number) => {
            const el = document.getElementById(id);
            if (el) el.textContent = String(n);
        };
        setNum("syfe-dash-total", cached.total);
        setNum("syfe-dash-new", cached.todayNew);
        setNum("syfe-dash-updated", cached.todayUpdated);
        const blocksEl = document.getElementById("syfe-dash-blocks");
        if (blocksEl) blocksEl.innerHTML = blockStatsHTML(cached);
        const weekEl = document.getElementById("syfe-dash-week");
        if (weekEl) weekEl.innerHTML = weekStatsHTML(cached);
        const tagsEl = document.getElementById("syfe-dash-tags");
        if (tagsEl) tagsEl.innerHTML = tagCloudHTML(cached);
        const listEl = document.getElementById("syfe-dash-recent");
        if (listEl) listEl.innerHTML = recentRows(cached);
        const heatEl = document.getElementById("syfe-dash-heat");
        if (heatEl) heatEl.innerHTML = heatmapHTML(cached);
        const miniEl = document.getElementById("syfe-dash-minical");
        if (miniEl) miniEl.innerHTML = miniCalendarHTML();
        const todayPlanEl = document.getElementById("syfe-dash-todayplan");
        if (todayPlanEl) todayPlanEl.innerHTML = todayPlanHTML();
        const favEl = document.getElementById("syfe-dash-favorites");
        if (favEl) favEl.innerHTML = favoritesCardHTML();
        const upEl = document.getElementById("syfe-dash-upcoming");
        if (upEl) upEl.innerHTML = upcomingCardHTML();
        const dlogEl = document.getElementById("syfe-dash-dlog");
        if (plugin) {
            try {
                const entries = await listDailyLogs(plugin);
                dashLogDates = new Set(entries.map(e => e.date));
                if (dlogEl) dlogEl.innerHTML = dailyLogCardHTML(entries, summarizeLogs(entries, 7), dailyLogStreak(entries));
                const mini2 = document.getElementById("syfe-dash-minical");
                if (mini2) mini2.innerHTML = miniCalendarHTML();
            } catch {
                if (dlogEl) dlogEl.textContent = "每日记录读取失败";
            }
        }
        if (plugin) void loadDashboardTasks(plugin);
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 今日概览取数失败:", e);
        const listEl = document.getElementById("syfe-dash-recent");
        if (listEl) listEl.innerHTML = `<div class="syfe-start__dash-empty">统计失败：${esc((e as Error)?.message || e)}</div>`;
        const heatEl = document.getElementById("syfe-dash-heat");
        if (heatEl) heatEl.innerHTML = `<div class="syfe-start__dash-empty">统计失败</div>`;
        const dlogEl = document.getElementById("syfe-dash-dlog");
        if (dlogEl) dlogEl.textContent = "统计失败";
        const tagsEl = document.getElementById("syfe-dash-tags");
        if (tagsEl) tagsEl.innerHTML = `<div class="syfe-start__dash-empty">统计失败</div>`;
    } finally {
        loading = false;
    }
}

let activeDragKey = "";

function clearDashDropMarks(root: ParentNode): void {
    root.querySelectorAll(".syfe-start__dash-card.is-drop-before, .syfe-start__dash-card.is-drop-after").forEach(card => {
        card.classList.remove("is-drop-before", "is-drop-after");
    });
}

/** 布局编辑态的卡片拖拽排序（HTML5 DnD，事件委托到新标签页 body，重绘后仍生效）。 */
export function bindStartDashboardDrag(root: HTMLElement): void {
    root.addEventListener("dragstart", (e: DragEvent) => {
        const target = e.target as HTMLElement | null;
        const card = target?.closest("[data-dash-card]") as HTMLElement | null;
        const dash = card?.closest(".syfe-start__dash") as HTMLElement | null;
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

/** 今日概览内的输入事件：速记自动保存；查询卡输入即保存查询文本，回车运行。 */
export function bindStartDashboardInput(root: HTMLElement, plugin?: any): void {
    root.addEventListener("input", (e: Event) => {
        const target = e.target as HTMLElement | null;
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
            const resultEl = document.getElementById("syfe-dash-calc-result");
            if (resultEl) resultEl.textContent = calcResultText(calcInput.value);
            return;
        }
        const queryInput = target?.closest?.("[data-dash-query-input]") as HTMLInputElement | null;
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
    root.addEventListener("keydown", (e: KeyboardEvent) => {
        const target = e.target as HTMLElement | null;
        if (!target?.matches?.("[data-dash-query-input]")) return;
        if (e.key !== "Enter") return;
        e.preventDefault();
        void runDashboardQuery(plugin);
    });
}

/** 「今日概览」内的点击：最近修改一行 → 打开对应文档。 */
export function handleStartDashboardClick(e: MouseEvent, plugin: any): boolean {
    const actionEl = (e.target as HTMLElement).closest("[data-dash-action]") as HTMLElement | null;
    if (actionEl) {
        const action = actionEl.dataset.dashAction || "";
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
                card.dataset.hidden = "false";
                card.dataset.wide = item.wide ? "true" : "false";
                card.classList.toggle("syfe-start__dash-card--wide", !!item.wide);
                const hideBtn = card.querySelector('[data-dash-action="dash-hide"]') as HTMLElement | null;
                if (hideBtn) hideBtn.textContent = "隐藏";
                const wideBtn = card.querySelector('[data-dash-action="dash-wide"]') as HTMLElement | null;
                if (wideBtn) wideBtn.textContent = item.wide ? "常规" : "加宽";
                root.appendChild(card);
            }
            saveDashLayoutFromDom();
            return true;
        }
        if (action === "dash-up" || action === "dash-down" || action === "dash-wide" || action === "dash-hide") {
            const card = actionEl.closest("[data-dash-card]") as HTMLElement | null;
            const root = card?.parentElement;
            if (!card || !root) return true;
            if (action === "dash-hide") {
                const hidden = card.dataset.hidden === "true";
                card.dataset.hidden = hidden ? "false" : "true";
                actionEl.textContent = hidden ? "隐藏" : "显示";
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
