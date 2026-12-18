// 版本历史命令动作(save-control 按功能并入):
// - 定位当前编辑文件并手动保存版本
// - 恢复前自动备份 + 记住「上一次恢复前的未保存内容」
// - 恢复上次未保存版本 / 打开当前文件历史 / 导出导入
import {showMessage} from "siyuan";
import {getActiveGitFilePath} from "../editor/cm6-git-signs";
import {getModel, peekModel} from "../editor/model-manager";
import {recordVersion, saveVersionNow} from "./file-versions";
import {promptVersionLabel} from "./version-prompt";

const PRE_RESTORE_KEY = "syfe-pre-restore-v1";

export interface PreRestoreRecord {
    path: string;
    content: string;
    time: number;
}

function readOpenedTabs(plugin: any): Record<string, any[]> {
    try {
        return (plugin?.getOpenedTab?.() ?? {}) as Record<string, any[]>;
    } catch {
        return {};
    }
}

/** 当前可见/聚焦的文本编辑文件路径;找不到返回 null */
export function findActiveEditorPath(plugin?: any): string | null {
    const opened = readOpenedTabs(plugin);
    // 1) 优先看真正可见的 Markdown/代码页签(多分栏时取最后一个可见页签)
    const preferredTypes = ["siyuan-file-editor-markdown", "siyuan-file-editor-tab"];
    for (const key of preferredTypes) {
        const list = opened[key];
        if (!Array.isArray(list)) continue;
        let found: string | null = null;
        for (let i = list.length - 1; i >= 0; i--) {
            const inst = list[i];
            const el = inst?.element as HTMLElement | undefined;
            if (!el || !el.isConnected) continue;
            const visible = el.offsetParent !== null || el.getClientRects().length > 0;
            if (!visible) continue;
            const path = String(inst?.data?.path || inst?.element?.dataset?.syfePath || inst?._path || inst?.path || "");
            if (path) {
                // 分栏里可能同时可见多个,若带焦点标记优先取带焦点者
                if (el.closest(".item--focus") || el.querySelector(".cm-editor:focus-within, textarea:focus")) return path;
                if (!found) found = path;
            }
        }
        if (found) return found;
    }
    // 2) 回退到 CM6 当前视图路径
    const cm6Path = getActiveGitFilePath();
    if (cm6Path) return cm6Path;
    // 3) 兜底:检查所有已打开页签,取可见元素
    for (const list of Object.values(opened)) {
        if (!Array.isArray(list)) continue;
        for (let i = list.length - 1; i >= 0; i--) {
            const inst = list[i];
            const el = inst?.element as HTMLElement | undefined;
            if (!el || !el.isConnected) continue;
            const visible = el.offsetParent !== null || el.getClientRects().length > 0;
            if (!visible) continue;
            const path = String(inst?.data?.path || inst?.element?.dataset?.syfePath || inst?._path || inst?.path || "");
            if (path) return path;
        }
    }
    return null;
}

export async function getActiveEditorContent(plugin?: any): Promise<{path: string; content: string} | null> {
    const path = findActiveEditorPath(plugin);
    if (!path) return null;
    const existing = peekModel(path);
    if (existing) return {path, content: existing.getValue()};
    try {
        const model = await getModel(path);
        return {path, content: model.getValue()};
    } catch {
        return null;
    }
}

/** 手动保存当前文件内容为一条命名版本(命令面板使用) */
export async function saveActiveVersionNow(plugin: any, label = "手动保存"): Promise<boolean> {
    const active = await getActiveEditorContent(plugin);
    if (!active) {
        showMessage("当前没有打开的文本文件，无法保存版本", 3000, "info");
        return false;
    }
    const saved = saveVersionNow(active.path, active.content, label || "手动保存");
    if (!saved) {
        showMessage("版本控制已关闭（保留版本数为 0），请先在设置中启用", 3500, "info");
        return false;
    }
    showMessage(`已保存版本：${saved.label || "手动保存"}（${new Date(saved.time).toLocaleTimeString()}）`, 3000, "info");
    return true;
}

/** 弹窗输入标签后手动保存当前版本 */
export async function saveActiveVersionWithLabel(plugin: any): Promise<void> {
    const active = await getActiveEditorContent(plugin);
    if (!active) {
        showMessage("当前没有打开的文本文件，无法保存版本", 3000, "info");
        return;
    }
    const label = await promptVersionLabel("保存当前版本", "手动保存", "版本标签（留空 = 手动保存）");
    if (label === null) return;
    await saveActiveVersionNow(plugin, label.trim() || "手动保存");
}

export function rememberPreRestore(path: string, content: string): void {
    try {
        const rec: PreRestoreRecord = {path, content, time: Date.now()};
        localStorage.setItem(PRE_RESTORE_KEY, JSON.stringify(rec));
    } catch { /* localStorage 不可用时只在内存里丢失,不影响恢复流程 */ }
}

export function getLastPreRestore(): PreRestoreRecord | null {
    try {
        const raw = localStorage.getItem(PRE_RESTORE_KEY);
        if (!raw) return null;
        const rec = JSON.parse(raw);
        if (!rec || typeof rec.path !== "string" || typeof rec.content !== "string") return null;
        return {path: rec.path, content: rec.content, time: Number(rec.time) || 0};
    } catch {
        return null;
    }
}

/**
 * 恢复版本到编辑器(不落盘):
 * 覆盖前把当前内容记为「恢复前备份」并写入 localStorage,供「恢复上次未保存版本」使用。
 */
export async function restoreContentToEditor(
    path: string,
    content: string,
    opts?: {onRestore?: () => void; backupLabel?: string; remember?: boolean},
): Promise<boolean> {
    const model = await getModel(path);
    const current = model.getValue();
    if (current !== content) {
        recordVersion(path, current, {
            kind: "pre-restore",
            label: opts?.backupLabel || "恢复前备份",
            force: true,
            ignoreFilter: true,
        });
        if (opts?.remember !== false) rememberPreRestore(path, current);
    }
    model.setValue(content);
    opts?.onRestore?.();
    return current !== content;
}

/** 恢复上一次「恢复版本前」的未保存内容 */
export async function restoreLastPreRestoreVersion(plugin: any): Promise<boolean> {
    const rec = getLastPreRestore();
    if (!rec) {
        showMessage("还没有可恢复的版本：先从历史版本恢复一次后，这里会保留恢复前的未保存内容", 4000, "info");
        return false;
    }
    try {
        // 文件没有打开时也先打开页签,确保恢复后用户可见
        if (!peekModel(rec.path)) {
            try { plugin?.openFile?.(rec.path); } catch { /* ignore */ }
        }
        const model = await getModel(rec.path);
        model.setValue(rec.content);
        showMessage("已恢复上一次恢复前的未保存内容（尚未落盘，确认后请保存）", 4000, "info");
        return true;
    } catch (e: any) {
        showMessage(`恢复失败：${e?.message || e}`, 4000, "error");
        return false;
    }
}

/** 导出某文件全部历史为 JSON 文件(浏览器下载) */
export function downloadVersionsJson(filename: string, payload: object): void {
    const blob = new Blob([JSON.stringify(payload, null, 2)], {type: "application/json;charset=utf-8"});
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
}