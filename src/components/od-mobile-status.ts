// 移动端 OneDrive 同步状态浮标。
// 思源移动端没有桌面状态栏,这里用右下角小胶囊显示:同步中 / 待处理 / 首轮待计划 /
// 授权失效 / 已同步。点击等价于命令面板的「OneDrive 同步面板」。
import {
    parseOdSyncTasks,
    getOdSyncStates,
    OD_SYNC_STATE_EVENT,
    hasSyncBaseline,
    normOdRoot,
} from "../api/onedrive-sync";
import {isOneDriveConfigured, odAuthNeedsReauth, OD_AUTH_ISSUE_EVENT} from "../api/onedrive";
import {deviceLocalRoot} from "../utils/sync-root";

let chip: HTMLButtonElement | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
let stateHandler: (() => void) | null = null;

function labelFor(text: string, tone: "run" | "warn" | "ok" | "idle"): string {
    chip!.textContent = text;
    chip!.dataset.tone = tone;
    return text;
}

async function refresh(plugin: any): Promise<void> {
    if (!chip) return;
    const tasks = parseOdSyncTasks(plugin.config?.odSyncTasks);
    if (!tasks.length) {
        chip.hidden = true;
        return;
    }
    chip.hidden = false;
    if (!isOneDriveConfigured()) {
        labelFor("OneDrive 未授权", "warn");
        return;
    }
    if (odAuthNeedsReauth()) {
        labelFor("OneDrive 待授权", "warn");
        return;
    }
    const states = Object.values(getOdSyncStates());
    const running = states.filter(s => s.phase === "running");
    if (running.length) {
        labelFor(`同步中${running.length > 1 ? " " + running.length : ""}`, "run");
        return;
    }
    if (states.some(s => s.phase === "paused")) {
        labelFor("OneDrive 已暂停", "warn");
        return;
    }
    const failed = states.filter(s => s.phase === "error");
    const conflicts = states.reduce((n, s) => n + (Number(s.summary?.conflicts) || 0), 0);
    if (failed.length || conflicts > 0) {
        const text = conflicts > 0 ? `待处理 ${conflicts}` : "同步异常";
        labelFor(text, "warn");
        return;
    }
    // 有自动任务但还没有基线:首轮必须先生成计划
    let firstRun = false;
    for (const t of tasks) {
        const auto = (Number(t.autoMinutes) || 0) > 0;
        if ((auto || t.liveSync === true) && !(await hasSyncBaseline(plugin, t.id, deviceLocalRoot(t), normOdRoot(t.remotePath)))) {
            firstRun = true;
            break;
        }
    }
    if (firstRun) {
        labelFor("OneDrive 待计划", "warn");
        return;
    }
    const done = states.some(s => s.phase === "done" && !s.preview);
    labelFor(done ? "OneDrive 已同步" : "OneDrive 待同步", done ? "ok" : "idle");
}

export function initOdMobileStatus(plugin: any): void {
    disposeOdMobileStatus();
    if (plugin.config?.odMobileStatusEnabled !== true) return;
    chip = document.createElement("button");
    chip.type = "button";
    chip.className = "syfe-odmobile";
    chip.title = "OneDrive 同步状态";
    chip.addEventListener("click", () => (plugin as any).openOdSyncPanel?.());
    document.body.appendChild(chip);
    stateHandler = () => void refresh(plugin);
    window.addEventListener(OD_SYNC_STATE_EVENT, stateHandler);
    window.addEventListener(OD_AUTH_ISSUE_EVENT, stateHandler);
    timer = setInterval(() => void refresh(plugin), 5000);
    void refresh(plugin);
}

export function disposeOdMobileStatus(): void {
    if (timer) {
        clearInterval(timer);
        timer = null;
    }
    if (stateHandler) {
        window.removeEventListener(OD_SYNC_STATE_EVENT, stateHandler);
        window.removeEventListener(OD_AUTH_ISSUE_EVENT, stateHandler);
        stateHandler = null;
    }
    chip?.remove();
    chip = null;
}
