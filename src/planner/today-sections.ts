/**
 * 「今日」页区块注册表（参考 Obsidian life 模块 homeSections.ts 按功能并入）。
 *
 * 区块渲染顺序取自 planner 设置的 todaySectionOrder；注册表同时供设置对话框
 * 排序界面与 renderToday 使用，保证设置里看到的顺序 = 今日页实际渲染顺序。
 * 旧配置缺少新字段、或自定义顺序缺项/含非法 id 时，由
 * normalizeTodaySectionOrder 保留已有合法相对顺序，并把缺项插到默认相邻区块旁。
 */

export const TODAY_SECTIONS = [
    {id: "overview", name: "今日执行概览"},
    {id: "habits", name: "今日打卡"},
    {id: "tasks", name: "今天的任务"},
    {id: "countdowns", name: "倒数日"},
    {id: "timer", name: "开始专注"},
    {id: "recentFiles", name: "最近文件"},
    {id: "todayChanges", name: "今日库变化"},
    {id: "vaultRecords", name: "库记录"},
    {id: "gitHistory", name: "Git 历史"},
    {id: "saveHistory", name: "保存历史"},
] as const;

export type TodaySectionId = (typeof TODAY_SECTIONS)[number]["id"];

export interface TodaySectionDef {
    id: TodaySectionId;
    name: string;
}

/** 默认顺序 = 注册表顺序（与 0.6.300 之前 renderToday 的固定顺序一致）。 */
export const DEFAULT_TODAY_SECTION_ORDER: TodaySectionId[] = TODAY_SECTIONS.map(s => s.id);

/**
 * 清洗顺序：保留合法且不重复的 id；缺失项按默认顺序插到默认相邻区块旁，
 * 其余已有区块的相对顺序保持不变。
 * 例：旧配置没有 saveHistory，会插在 gitHistory 后面而不是页面末尾。
 */
export function normalizeTodaySectionOrder(raw: unknown): TodaySectionId[] {
    const valid = new Set<string>(DEFAULT_TODAY_SECTION_ORDER);
    const out: TodaySectionId[] = [];
    if (Array.isArray(raw)) {
        for (const v of raw) {
            if (typeof v === "string" && valid.has(v) && !out.includes(v as TodaySectionId)) {
                out.push(v as TodaySectionId);
            }
        }
    }
    for (const id of DEFAULT_TODAY_SECTION_ORDER) {
        if (out.includes(id)) continue;
        const defIdx = DEFAULT_TODAY_SECTION_ORDER.indexOf(id);
        let pos = -1;
        // 优先贴在默认顺序里前一个仍在的区块后面；没有则贴在后一个区块前面。
        for (let i = defIdx - 1; i >= 0; i--) {
            const idx = out.indexOf(DEFAULT_TODAY_SECTION_ORDER[i]);
            if (idx >= 0) {
                pos = idx + 1;
                break;
            }
        }
        if (pos < 0) {
            for (let i = defIdx + 1; i < DEFAULT_TODAY_SECTION_ORDER.length; i++) {
                const idx = out.indexOf(DEFAULT_TODAY_SECTION_ORDER[i]);
                if (idx >= 0) {
                    pos = idx;
                    break;
                }
            }
        }
        if (pos < 0) pos = out.length;
        out.splice(pos, 0, id);
    }
    return out;
}

export function todaySectionName(id: TodaySectionId): string {
    return TODAY_SECTIONS.find(s => s.id === id)?.name ?? id;
}