// 跳过原因归类。
// 详细日志和历史记录都会同时出现「超过单文件上限」「写入失败」「删除墓碑」等
// 完全不同性质的原因;只把原始字符串堆给用户,既看不出重点,也没法归并。
// 这里用同一套归类,日志页签的汇总、历史记录的分组都用它,避免两处口径不一致。
export type LanSkipCategory = "limit" | "filename" | "write" | "tombstone" | "user" | "conflict" | "delete" | "read" | "baseline" | "other";

export function lanSkipCategory(reason: string): LanSkipCategory {
    const s = String(reason || "");
    if (/Windows\s*(文件名|保留设备名|不兼容)|保留设备名/i.test(s)) return "filename";
    if (/超过(单文件)?上限|文件过大|too large/i.test(s)) return "limit";
    if (/墓碑|tombstone/i.test(s)) return "tombstone";
    if (/用户跳过|手动跳过/i.test(s)) return "user";
    // 「先判失败」:冲突副本的文件名里常带 (conflict xxxxxx),那是路径不是原因;
    // 如果把 conflict 放在前面,这些写入失败会被误归成「冲突」。
    if (/失败|错误|invalid file path|超时|timeout|中断|写入|上传|下载/i.test(s)) return "write";
    if (/冲突|conflict/i.test(s)) return "conflict";
    if (/仅补基线|补基线|两侧内容一致/.test(s)) return "baseline";
    if (/删除.*失败|remove.*fail|delete.*fail/i.test(s)) return "delete";
    if (/读取|read.*fail|ENOENT|EACCES/i.test(s)) return "read";
    return "other";
}

const LABELS: Record<LanSkipCategory, string> = {
    limit: "超过单文件上限",
    filename: "Windows 文件名不兼容",
    write: "写入/传输失败",
    tombstone: "删除墓碑",
    user: "用户跳过",
    conflict: "冲突",
    delete: "删除失败",
    read: "读取失败",
    baseline: "仅补基线",
    other: "其他",
};

export function lanSkipCategoryLabel(cat: LanSkipCategory): string {
    return LABELS[cat] || LABELS.other;
}

/** 面板状态行用的更短标签：跳过 25(失败 21 · 超限 4) */
const SHORT_LABELS: Record<LanSkipCategory, string> = {
    limit: "超限",
    filename: "文件名",
    write: "失败",
    tombstone: "墓碑",
    user: "用户跳过",
    conflict: "冲突",
    delete: "删除失败",
    read: "读取失败",
    baseline: "补基线",
    other: "其他",
};

export function lanSkipShortLabel(cat: LanSkipCategory): string {
    return SHORT_LABELS[cat] || SHORT_LABELS.other;
}

export interface LanSkipDetail {
    rel: string;
    reason: string;
}

// 原因常见开头。路径本身可能带括号（如 `xxx (2).py`），所以不能简单用
// 最后一个右括号反推；从右往左找「括号里的内容像原因」的那一个。
const REASON_PREFIX = /^(推送失败|拉取失败|写入|读取|删除|超过|墓碑|用户跳过|当前文件后端|本地已删除|保留|仅拉取|自动合并|冲突|校验|路径非法|重新上传|拉取未完成|未知|同步|Windows|重命名)/;

/** 把历史记录里的 `路径(原因)` 拆开，兼容路径中带括号/中文括号的情况。 */
export function splitSkipEntry(text: string): LanSkipDetail {
    const s = String(text || "");
    if (!s) return {rel: "", reason: ""};
    const closes = s.endsWith(")") || s.endsWith("）");
    if (closes) {
        for (let i = s.length - 2; i >= 0; i--) {
            const ch = s[i];
            if (ch !== "(" && ch !== "（") continue;
            const reason = s.slice(i + 1, -1).trim();
            if (!reason) continue;
            if (!REASON_PREFIX.test(reason)) continue;
            return {rel: s.slice(0, i), reason};
        }
        const m = /^(.*)\(([^()]*)\)$/.exec(s);
        if (m) return {rel: m[1], reason: m[2]};
    }
    // 更老的记录用过「路径: 原因」格式
    const colon = /^(.*?):\s+(.+)$/.exec(s);
    if (colon && REASON_PREFIX.test(colon[2])) return {rel: colon[1], reason: colon[2]};
    return {rel: s, reason: ""};
}

/**
 * 合并一份报告里的跳过明细：
 * - 优先用结构化 skippedDetail；
 * - 老记录没有明细时从 skipped 字符串反解；
 * - 同一路径只保留一条（后面的原因覆盖前面的空原因/计划原因）。
 */
export function normalizeSkipDetails(input: {skipped?: unknown; skippedDetail?: unknown} | null | undefined): LanSkipDetail[] {
    const out: LanSkipDetail[] = [];
    const index = new Map<string, number>();
    const put = (rel: string, reason: string): void => {
        const path = String(rel || "");
        if (!path) return;
        const why = String(reason || "");
        const at = index.get(path);
        if (at === undefined) {
            index.set(path, out.length);
            out.push({rel: path, reason: why});
            return;
        }
        if (why && !out[at].reason) out[at].reason = why;
    };
    const detail = Array.isArray(input?.skippedDetail) ? input!.skippedDetail : [];
    for (const item of detail) {
        if (!item || typeof item !== "object") continue;
        put(String((item as any).rel || ""), String((item as any).reason || ""));
    }
    const list = Array.isArray(input?.skipped) ? input!.skipped : [];
    for (const raw of list) {
        const hit = splitSkipEntry(String(raw));
        put(hit.rel, hit.reason);
    }
    return out;
}

/** 把一组原因压成短摘要：失败 21 · 超限 4 */
export function lanSkipCompactSummary(reasons: string[]): string {
    const counts = new Map<LanSkipCategory, number>();
    for (const reason of reasons || []) {
        const cat = lanSkipCategory(reason);
        counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    const order: LanSkipCategory[] = ["write", "filename", "limit", "tombstone", "conflict", "delete", "read", "baseline", "user", "other"];
    return order
        .filter(cat => counts.has(cat))
        .map(cat => `${lanSkipShortLabel(cat)} ${counts.get(cat)}`)
        .join(" · ");
}

/** 把一组原因压成「超过单文件上限 4 · 写入/传输失败 21」这样的短摘要 */
export function lanSkipCategorySummary(reasons: string[]): string {
    const counts = new Map<LanSkipCategory, number>();
    for (const reason of reasons) {
        const cat = lanSkipCategory(reason);
        counts.set(cat, (counts.get(cat) || 0) + 1);
    }
    // 固定顺序,避免同一批数据每次渲染顺序不同
    const order: LanSkipCategory[] = ["write", "filename", "limit", "tombstone", "conflict", "delete", "read", "baseline", "user", "other"];
    return order
        .filter(cat => counts.has(cat))
        .map(cat => `${lanSkipCategoryLabel(cat)} ${counts.get(cat)}`)
        .join(" · ");
}