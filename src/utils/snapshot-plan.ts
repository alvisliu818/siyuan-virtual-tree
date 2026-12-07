// 自动快照的判定逻辑(纯函数,不碰思源 API)。
//
// 单独成文件的原因:定时器每 5 分钟问一次「该不该拍」,这套规则必须能脱离
// 运行时被直接验证 —— 埋在一个会 import 思源内核模块的文件里就没法单测了。

export interface AutoSnapshotPlan {
    due: boolean;
    /** 不拍的原因(仅日志/调试用,不展示给用户) */
    reason: "disabled" | "too-soon" | "due";
    /** 距离上次快照的小时数;没有快照时为 Infinity */
    gapHours: number;
}

export const AUTO_SNAPSHOT_MIN_HOURS = 1;
export const AUTO_SNAPSHOT_MAX_HOURS = 168;

/**
 * 是否该拍自动快照。
 * - 以**最近一次快照**为准(手动拍的也算):刚手动拍过就不必再拍;
 * - hours 钳在 1~168 小时(一周),配错了也不会变成"每分钟拍一次";
 * - minGapMinutes 兜底:启动时刚好到期也不会紧贴着上一次连拍。
 */
export function planAutoSnapshot(opts: {
    enabled: boolean;
    hours: number;
    lastTs: number | null;
    now: number;
    minGapMinutes?: number;
}): AutoSnapshotPlan {
    if (!opts.enabled) return {due: false, reason: "disabled", gapHours: 0};
    if (opts.lastTs === null || !Number.isFinite(opts.lastTs)) {
        return {due: true, reason: "due", gapHours: Infinity};
    }
    const hours = Math.min(
        AUTO_SNAPSHOT_MAX_HOURS,
        Math.max(AUTO_SNAPSHOT_MIN_HOURS, Math.round(Number(opts.hours) || 24)),
    );
    const gapMs = Math.max(0, opts.now - opts.lastTs);
    const minGapMs = Math.max(0, opts.minGapMinutes ?? 0) * 60_000;
    const gapHours = gapMs / 3_600_000;
    if (gapMs < minGapMs || gapHours < hours) {
        return {due: false, reason: "too-soon", gapHours};
    }
    return {due: true, reason: "due", gapHours};
}

/** 文件清单的粗略指纹:文件数 + 总字节 + 最大修改时间。 */
export function snapshotSignature(files: Array<[string, number, string]>): string {
    let bytes = 0;
    let maxUpdated = "";
    for (const f of files) {
        bytes += Number(f[1]) || 0;
        const updated = String(f[2] || "");
        if (updated > maxUpdated) maxUpdated = updated;
    }
    return `${files.length}|${bytes}|${maxUpdated}`;
}
