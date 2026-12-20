// 定时自动版本快照(save-control autosave 按功能并入)
// 后台每 15 秒心跳一次,按「逐文件间隔 → 全局间隔」判断哪些未保存模型到期,
// 把内容存成一条「自动快照」版本;与上一条内容相同时存储层自动去重。
// 全局 versionAutoSaveMinutes=0 关闭时可只用逐文件设置覆盖。

import {
    recordVersion,
    getEffectiveVersionSettings,
    hasVersionAutoSaveIntervals,
} from "./file-versions";
import {getDirtyModelValues} from "../editor/model-manager";

const HEARTBEAT_MS = 15_000;
let timer: number | undefined;
let lastTickAt = 0;
let startedAt = 0;
const lastSavedAt = new Map<string, number>();

function tick(now = Date.now()): number {
    lastTickAt = now;
    try {
        const entries = getDirtyModelValues();
        let saved = 0;
        for (const e of entries) {
            if (!e.path || !e.content) continue;
            const eff = getEffectiveVersionSettings(e.path);
            const minutes = eff.autoSaveMinutes;
            if (eff.keepCount <= 0 || minutes <= 0) continue;
            const last = lastSavedAt.get(e.path) ?? startedAt;
            if (now - last < minutes * 60_000) continue;
            lastSavedAt.set(e.path, now);
            if (recordVersion(e.path, e.content, {kind: "autosave", label: "定时快照"})) saved++;
        }
        if (saved > 0) console.log(`[syfe-version] 定时快照已保存 ${saved} 个文件`);
        return saved;
    } catch (e) {
        console.warn("[syfe-version] 定时快照失败:", e);
        return 0;
    }
}

/** 立即执行一次自动快照(脚本/测试用);可传入模拟时间戳 */
export function runVersionAutoSaveTick(now?: number): number {
    return tick(Number.isFinite(Number(now)) ? Number(now) : Date.now());
}

/** 读取配置与逐文件设置并重启心跳;没有任何正间隔时不启用定时器 */
export function configureVersionAutoSave(plugin: any): void {
    if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
    }
    startedAt = Date.now();
    const raw = Number(plugin?.config?.versionAutoSaveMinutes ?? 0);
    const minutes = Number.isFinite(raw) ? Math.max(0, Math.min(1440, Math.floor(raw))) : 0;
    // 全局关闭时仍可能由逐文件设置开启
    if (minutes <= 0 && !hasVersionAutoSaveIntervals()) return;
    timer = window.setInterval(() => tick(), HEARTBEAT_MS);
}

export function stopVersionAutoSave(): void {
    if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
    }
    lastSavedAt.clear();
}

export function getVersionAutoSaveState(): {running: boolean; lastTickAt: number} {
    return {running: timer !== undefined, lastTickAt};
}