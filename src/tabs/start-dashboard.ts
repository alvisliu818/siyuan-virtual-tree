// 新标签页「今日概览」分区（Obsidian Hearth 仪表盘卡片的核心子集）。
//
// Hearth 的本体是 40+ 种自由拖拽卡片；这里只搬它最常用的两张：
//   1. 统计卡：文档总数 / 今日新建 / 今日更新
//   2. 最近修改：按 updated 倒序的 6 篇文档，点一行直接打开
// 数据来自内核 SQL（blocks 表），不读文件、不建索引；Hearth 的布局编辑器、
// 40 张卡与 26 个集成不迁（依赖 Obsidian 的 Dataview/Git/Jira 数据源）。
import {querySQL} from "../api/file";
import {openSiyuanDoc} from "../components/entry-menu";
import {dailyLogStreak, listDailyLogs, summarizeLogs, todayKeyOf, type DailyLogEntry, type DailyLogSummary} from "../utils/daily-log";
import {listNativeTagStats, type NativeTagStat} from "../utils/siyuan-tags";
import {getCountdowns} from "../planner/store";
import {countdownInfo} from "../planner/stats";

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
        <div class="syfe-start__dlog-row">近 7 天 · 平均体重 ${avgWeight}</div>
        <div class="syfe-start__dlog-row">运动 ${summary.totalExerciseMin} 分钟 · 学习 ${summary.totalStudyMin} 分钟 · 支出 ¥${summary.totalExpense}</div>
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
        const dlogEl = document.getElementById("syfe-dash-dlog");
        if (dlogEl && plugin) {
            try {
                const entries = await listDailyLogs(plugin);
                dlogEl.innerHTML = dailyLogCardHTML(entries, summarizeLogs(entries, 7), dailyLogStreak(entries));
            } catch {
                dlogEl.textContent = "每日记录读取失败";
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
        const langKey = action === "property-query" ? "openPropertyQuery"
            : action === "daily-log" ? "openDailyLog"
                : action === "snapshot" ? "openVaultSnapshot"
                    : action === "tag-center" ? "openNativeTagCenter"
                        : action === "open-countdown" ? "openPlanner" : "";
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
