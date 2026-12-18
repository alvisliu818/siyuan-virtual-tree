// 定时自动版本快照(save-control autosave 按功能并入)
// 每隔 N 分钟扫描当前有未保存改动的编辑器模型,把内容存成一条「自动快照」版本;
// 与上一条内容相同时存储层自动去重。设置项 versionAutoSaveMinutes=0 关闭。

import {recordVersion} from "./file-versions";
import {getDirtyModelValues} from "../editor/model-manager";

let timer: number | undefined;
let lastTickAt = 0;

function tick(): number {
    lastTickAt = Date.now();
    try {
        const entries = getDirtyModelValues();
        let saved = 0;
        for (const e of entries) {
            if (!e.path || !e.content) continue;
            if (recordVersion(e.path, e.content, {kind: "autosave", label: "定时快照"})) saved++;
        }
        if (saved > 0) console.log(`[syfe-version] 定时快照已保存 ${saved} 个文件`);
        return saved;
    } catch (e) {
        console.warn("[syfe-version] 定时快照失败:", e);
        return 0;
    }
}

/** 立即执行一次自动快照(脚本/测试用);返回本次写入的版本数 */
export function runVersionAutoSaveTick(): number {
    return tick();
}

/** 读取配置并重启定时器;minutes<=0 关闭 */
export function configureVersionAutoSave(plugin: any): void {
    if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
    }
    const raw = Number(plugin?.config?.versionAutoSaveMinutes ?? 0);
    const minutes = Number.isFinite(raw) ? Math.max(0, Math.min(1440, Math.floor(raw))) : 0;
    if (minutes <= 0) return;
    timer = window.setInterval(tick, minutes * 60_000);
}

export function stopVersionAutoSave(): void {
    if (timer !== undefined) {
        window.clearInterval(timer);
        timer = undefined;
    }
}

export function getVersionAutoSaveState(): {running: boolean; lastTickAt: number} {
    return {running: timer !== undefined, lastTickAt};
}