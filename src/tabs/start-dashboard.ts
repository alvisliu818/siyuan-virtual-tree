// 新标签页「今日概览」分区（Obsidian Hearth 仪表盘卡片的核心子集）。
//
// Hearth 的本体是 40+ 种自由拖拽卡片；这里只搬它最常用的两张：
//   1. 统计卡：文档总数 / 今日新建 / 今日更新
//   2. 最近修改：按 updated 倒序的 6 篇文档，点一行直接打开
// 数据来自内核 SQL（blocks 表），不读文件、不建索引；Hearth 的布局编辑器、
// 40 张卡与 26 个集成不迁（依赖 Obsidian 的 Dataview/Git/Jira 数据源）。
import {querySQL} from "../api/file";
import {openSiyuanDoc} from "../components/entry-menu";

interface DashStats {
    total: number;
    todayNew: number;
    todayUpdated: number;
    recent: Array<{id: string; title: string; hpath: string; updated: string}>;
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

/** 渲染「今日概览」分区；数据异步补齐（缓存命中时直接出数）。 */
export function startDashboardSectionHTML(): string {
    const s = cached;
    void refreshDashboardStats();
    return `<section class="syfe-start__section" data-section="dashboard">
        <div class="syfe-start__section-head">
            <svg><use xlink:href="#iconCalendar"></use></svg>
            <span>今日概览</span>
            <span class="syfe-start__count">${new Date().toLocaleDateString("zh-CN")}</span>
        </div>
        <div class="syfe-start__dash">
            <div class="syfe-start__dash-card">
                <div class="syfe-start__dash-title">统计</div>
                <div class="syfe-start__dash-stats">
                    ${statCell("syfe-dash-total", "文档总数", s ? s.total : null)}
                    ${statCell("syfe-dash-new", "今日新建", s ? s.todayNew : null)}
                    ${statCell("syfe-dash-updated", "今日更新", s ? s.todayUpdated : null)}
                </div>
            </div>
            <div class="syfe-start__dash-card">
                <div class="syfe-start__dash-title">最近修改</div>
                <div class="syfe-start__dash-list" id="syfe-dash-recent">${recentRows(s)}</div>
            </div>
        </div>
    </section>`;
}

/** 后台取数并就地刷新（不重绘整个页签，避免打断搜索框输入）。 */
export async function refreshDashboardStats(): Promise<void> {
    if (loading) return;
    loading = true;
    try {
        const day = todayStamp();
        const [total, todayNew, todayUpdated, recent] = await Promise.all([
            querySQL("SELECT COUNT(*) AS n FROM blocks WHERE type = 'd'"),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND substr(created, 1, 8) = '${day}'`),
            querySQL(`SELECT COUNT(*) AS n FROM blocks WHERE type = 'd' AND substr(updated, 1, 8) = '${day}'`),
            querySQL("SELECT id, content, hpath, updated FROM blocks WHERE type = 'd' ORDER BY updated DESC LIMIT 6"),
        ]);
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
        };
        const setNum = (id: string, n: number) => {
            const el = document.getElementById(id);
            if (el) el.textContent = String(n);
        };
        setNum("syfe-dash-total", cached.total);
        setNum("syfe-dash-new", cached.todayNew);
        setNum("syfe-dash-updated", cached.todayUpdated);
        const listEl = document.getElementById("syfe-dash-recent");
        if (listEl) listEl.innerHTML = recentRows(cached);
    } catch (e) {
        console.warn("[siyuan-virtual-tree] 今日概览取数失败:", e);
        const listEl = document.getElementById("syfe-dash-recent");
        if (listEl) listEl.innerHTML = `<div class="syfe-start__dash-empty">统计失败：${esc((e as Error)?.message || e)}</div>`;
    } finally {
        loading = false;
    }
}

/** 「今日概览」内的点击：最近修改一行 → 打开对应文档。 */
export function handleStartDashboardClick(e: MouseEvent, plugin: any): boolean {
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
