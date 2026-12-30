// 「发送文件/文件夹到局域网设备」对话框。
//
// 与同步任务无关:选择一台已配对设备(或手动填连接信息),把本地一个文件或
// 整个文件夹一次性推到对端共享根。对端沿用 /api/lan-sync/write,无需新接口。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {LanSyncTask, isLanSendCancelledError, lanPing, lanSendLocalPath, parseLanSyncTasks, resetLanSendRootSelect, lanSendPingStillApplies, createLanSendPingState, lanSendPingStart, lanSendPingBindAbort, lanSendPingInvalidate, lanSendPingFinish, lanSendDialogTeardown, formatLanSendResultSummary, applyLanSendBusyState} from "../api/lan-sync";
import {showOpenDialog} from "../utils/open-dialog";
import {attachDialogHost} from "../tabs/dialog-host-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function parseConnectionString(text: string): { url: string; token: string; rootId: string } | null {
    const raw = String(text || "").trim();
    if (!raw) return null;
    try {
        const httpUrl = raw.replace(/^syfe-lan:/i, "http:");
        const u = new URL(httpUrl);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        return {
            url: `${u.protocol}//${u.host}`,
            token: u.searchParams.get("token") || "",
            rootId: u.searchParams.get("root") || u.searchParams.get("rootId") || "",
        };
    } catch {
        return null;
    }
}

export interface LanSendDialogOptions {
    /** 从文件树右键进来时预填的本地文件/文件夹 */
    initialPath?: string;
    /** 预填项是否按文件夹处理(仅用于提示,真正递归由发送 API 判断) */
    isDir?: boolean;
}

/** 0.6.953：发送弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanSendUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.953：发送进度仅在弹窗存活时更新 DOM。 */
export function lanSendProgressApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.953：发送结果提示仅在弹窗存活时执行，成功/取消为 info，失败为 error。 */
export function lanSendResultFeedbackAction(alive: boolean, outcome: "ok" | "cancelled" | "error"): {show: boolean; level: "info" | "error" | null} {
    if (alive !== true) return {show: false, level: null};
    return {show: true, level: outcome === "error" ? "error" : "info"};
}

/** 0.6.953：测试连接结果仅在弹窗存活且请求仍适用时写入共享根并提示。 */
export function lanSendPingApplyAction(alive: boolean, stillApplies: boolean): boolean {
    return alive === true && stillApplies === true;
}

/** 测试用：0.6.953 发送文件弹窗生命周期与异步结果门控（8 项）。 */
export function lanSendDialogLifecycle0953ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const ok = lanSendResultFeedbackAction(true, "ok");
    const cancel = lanSendResultFeedbackAction(true, "cancelled");
    const err = lanSendResultFeedbackAction(true, "error");
    const checks = [
        {name: "发送弹窗存活且挂载时允许写回", pass: lanSendUiApplies(true, true) === true},
        {name: "发送弹窗关闭或脱离文档后写回跳过", pass: lanSendUiApplies(false, true) === false && lanSendUiApplies(true, false) === false},
        {name: "发送进度在弹窗存活时允许更新", pass: lanSendProgressApplies(true) === true},
        {name: "发送进度在弹窗关闭后跳过", pass: lanSendProgressApplies(false) === false},
        {name: "发送成功存活提示 info 且关闭后静默", pass: ok.show === true && ok.level === "info" && lanSendResultFeedbackAction(false, "ok").show === false && lanSendResultFeedbackAction(false, "ok").level === null},
        {name: "发送取消存活提示 info 且关闭后静默", pass: cancel.show === true && cancel.level === "info" && lanSendResultFeedbackAction(false, "cancelled").show === false && lanSendResultFeedbackAction(false, "cancelled").level === null},
        {name: "发送失败存活提示 error 且关闭后静默", pass: err.show === true && err.level === "error" && lanSendResultFeedbackAction(false, "error").show === false && lanSendResultFeedbackAction(false, "error").level === null},
        {name: "测试连接仅在存活且请求适用时写回并提示", pass: lanSendPingApplyAction(true, true) === true && lanSendPingApplyAction(true, false) === false && lanSendPingApplyAction(false, true) === false && lanSendPingApplyAction(false, false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanSendDialog(plugin: Plugin & {config: any}, opts: LanSendDialogOptions = {}): Dialog {
    const tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    const taskOptions = tasks.map(t =>
        `<option value="${esc(t.id)}">${esc(t.name || t.id)} · ${esc(t.remoteUrl)} / ${esc(t.remoteRootId)}</option>`,
    ).join("");

    // 0.6.929：销毁回调覆盖右上角关闭、标签页关闭等非自定义关闭按钮路径。
    let destroyTeardown: (() => void) | null = null;
    const dialog = new Dialog({
        title: "发送文件 / 文件夹到局域网设备",
        width: "600px",
        destroyCallback: () => {
            try { destroyTeardown?.(); } catch { /* 忽略 */ }
        },
        content: `
<div class="b3-dialog__content syfe-lansend">
    <div class="syfe-lansend__sec">
        <div class="syfe-lansend__label">目标设备</div>
        <select class="b3-select fn__block" id="syfe-lansend-target">
            <option value="">手动填写连接信息…</option>
            ${taskOptions}
        </select>
        <div class="syfe-lansend__hint" id="syfe-lansend-target-hint">选择已有同步任务可直接复用它的地址、令牌和共享根。</div>
    </div>
    <div class="syfe-lansend__manual" id="syfe-lansend-manual">
        <div class="syfe-lansend__grid">
            <label>对端地址</label><input class="b3-text-field fn__block" id="syfe-lansend-url" placeholder="http://192.168.1.2:39099" />
            <label>令牌</label><input class="b3-text-field fn__block" id="syfe-lansend-token" placeholder="留空则用本机令牌" />
            <label>共享根</label><select class="b3-select fn__block" id="syfe-lansend-root"><option value="">先测试连接获取共享根</option></select>
        </div>
        <div class="syfe-lansend__row">
            <button class="b3-button b3-button--outline" id="syfe-lansend-ping">测试连接</button>
            <button class="b3-button b3-button--text" id="syfe-lansend-import">粘贴连接串</button>
            <span class="fn__flex-1"></span>
            <label class="syfe-lansend__check"><input type="checkbox" id="syfe-lansend-encrypt" /> 链路加密</label>
        </div>
    </div>
    <div class="syfe-lansend__sec">
        <div class="syfe-lansend__label">要发送的本地文件或文件夹</div>
        <div class="syfe-lansend__row">
            <input class="b3-text-field fn__flex-1" id="syfe-lansend-path" placeholder="例如 E:\\HOME\\资料 或 E:\\HOME\\资料\\a.pdf" />
            <button class="b3-button b3-button--outline" id="syfe-lansend-pick-file">选择文件…</button>
            <button class="b3-button b3-button--outline" id="syfe-lansend-pick-dir">选择文件夹…</button>
        </div>
        <div class="syfe-lansend__hint">文件夹会保留目录结构与空文件夹；文件夹内符号链接会跳过并计入跳过清单，直接选择的符号链接不支持发送。单文件上限 200MB。</div>
    </div>
    <div class="syfe-lansend__sec">
        <div class="syfe-lansend__label">对端子目录（留空 = 共享根）</div>
        <input class="b3-text-field fn__block" id="syfe-lansend-remotedir" placeholder="例如 incoming/从电脑发送" />
        <div class="syfe-lansend__hint">同名文件自动改名为「发送副本」，不会静默覆盖对端现有文件。</div>
    </div>
    <div class="syfe-lansend__progress" id="syfe-lansend-progress"></div>
    <div class="syfe-lansend__result" id="syfe-lansend-result"></div>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-lansend-close">关闭</button>
    <button class="b3-button b3-button--text" id="syfe-lansend-cancel" hidden disabled>取消发送</button>
    <button class="b3-button b3-button--text" id="syfe-lansend-run">开始发送</button>
</div>`,
    });

    const q = <T extends HTMLElement>(sel: string): T => dialog.element.querySelector(sel) as T;
    const targetSel = q<HTMLSelectElement>("#syfe-lansend-target");
    const targetHint = q<HTMLElement>("#syfe-lansend-target-hint");
    const manualEl = q<HTMLElement>("#syfe-lansend-manual");
    const urlEl = q<HTMLInputElement>("#syfe-lansend-url");
    const tokenEl = q<HTMLInputElement>("#syfe-lansend-token");
    const rootEl = q<HTMLSelectElement>("#syfe-lansend-root");
    const encryptEl = q<HTMLInputElement>("#syfe-lansend-encrypt");
    const pathEl = q<HTMLInputElement>("#syfe-lansend-path");
    if (opts.initialPath) pathEl.value = opts.initialPath;
    const remoteDirEl = q<HTMLInputElement>("#syfe-lansend-remotedir");
    const progressEl = q<HTMLElement>("#syfe-lansend-progress");
    const resultEl = q<HTMLElement>("#syfe-lansend-result");
    const runBtn = q<HTMLButtonElement>("#syfe-lansend-run");
    const cancelBtn = q<HTMLButtonElement>("#syfe-lansend-cancel");
    const pingBtn = q<HTMLButtonElement>("#syfe-lansend-ping");
    const importBtn = q<HTMLButtonElement>("#syfe-lansend-import");
    const pickFileBtn = q<HTMLButtonElement>("#syfe-lansend-pick-file");
    const pickDirBtn = q<HTMLButtonElement>("#syfe-lansend-pick-dir");
    const busyEditableControls = [targetSel, urlEl, tokenEl, rootEl, encryptEl, pathEl, remoteDirEl, pingBtn, importBtn, pickFileBtn, pickDirBtn];
    let busy = false;
    let sendAbort: AbortController | null = null;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };
    // 0.6.906/0.6.908：测试连接请求序号与在途状态；地址/令牌变化后旧请求作废并立即恢复按钮，可马上重新测试新目标。
    const pingState = createLanSendPingState();
    destroyTeardown = (): void => {
        lanSendDialogTeardown(sendAbort, pingState);
    };
    const unlockPingButton = (): void => {
        if (!lanSendUiApplies(alive(), !!dialog.element?.isConnected)) return;
        pingBtn.textContent = "测试连接";
        pingBtn.disabled = busy;
    };
    const invalidatePingTarget = (): void => {
        if (lanSendPingInvalidate(pingState)) {
            unlockPingButton();
            resetLanSendRootSelect(rootEl, "changed");
        }
    };

    const currentTask = (): LanSyncTask | undefined => {
        const id = targetSel.value;
        return id ? tasks.find(t => t.id === id) : undefined;
    };
    const syncTargetUi = (): void => {
        const task = currentTask();
        manualEl.style.display = task ? "none" : "";
        targetHint.textContent = task
            ? `将发送到该任务的对端共享根：${task.remoteRootId}${task.encrypt ? " · 已启用链路加密" : ""}`
            : "手动填写对端地址、令牌和共享根；可先测试连接获取共享根。";
        if (task) encryptEl.checked = task.encrypt === true;
    };
    targetSel.addEventListener("change", () => {
        invalidatePingTarget();
        syncTargetUi();
    });
    // 0.6.904：手动地址/令牌变化后旧共享根立即失效，避免沿用上一台设备的 rootId。
    urlEl.addEventListener("input", () => { invalidatePingTarget(); resetLanSendRootSelect(rootEl, "changed"); });
    tokenEl.addEventListener("input", () => { invalidatePingTarget(); resetLanSendRootSelect(rootEl, "changed"); });
    if (opts.initialPath && tasks.length) targetSel.value = tasks[0].id;
    syncTargetUi();

    const pick = async (properties: Array<"openFile" | "openDirectory">): Promise<void> => {
        const p = await showOpenDialog({properties, title: properties[0] === "openDirectory" ? "选择要发送的文件夹" : "选择要发送的文件"});
        if (p && lanSendUiApplies(alive(), !!dialog.element?.isConnected)) pathEl.value = p;
    };
    pickFileBtn.addEventListener("click", () => void pick(["openFile"]));
    pickDirBtn.addEventListener("click", () => void pick(["openDirectory"]));

    pingBtn.addEventListener("click", async () => {
        const rawUrl = urlEl.value.trim();
        if (!rawUrl) {
            showMessage("先填写对端地址", 2500, "error");
            return;
        }
        const btn = pingBtn;
        const mySeq = lanSendPingStart(pingState);
        if (mySeq === null) return;
        const pingCtrl = new AbortController();
        lanSendPingBindAbort(pingState, mySeq, pingCtrl);
        btn.disabled = true;
        btn.textContent = "连接中…";
        const reqUrl = rawUrl;
        const reqToken = tokenEl.value.trim();
        resetLanSendRootSelect(rootEl, "testing");
        try {
            const ping = await lanPing({
                id: "__send_probe__", name: "发送探针", localRoot: "", remoteUrl: reqUrl.replace(/\/+$/, ""),
                remoteRootId: "", remoteToken: reqToken, direction: "push", includeRules: "", excludeRules: "",
            }, 8000, pingCtrl.signal);
            const stillApplies = lanSendPingStillApplies({seq: mySeq, url: reqUrl, token: reqToken}, {seq: pingState.reqSeq, url: urlEl.value, token: tokenEl.value});
            if (!lanSendPingApplyAction(alive(), stillApplies)) return;
            rootEl.innerHTML = (ping.roots || []).map(r =>
                `<option value="${esc(r.id)}">${esc(r.name || r.id)} (${esc(r.id)})</option>`).join("") || `<option value="">对端没有共享根</option>`;
            showMessage(`已连接:${ping.device || "对端"} · ${(ping.roots || []).length} 个共享根`, 3000, "info");
        } catch (e) {
            if (!alive() || !lanSendPingApplyAction(alive(), mySeq === pingState.reqSeq)) return;
            resetLanSendRootSelect(rootEl, "failed");
            showMessage(`连接失败:${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            if (lanSendPingFinish(pingState, mySeq)) unlockPingButton();
        }
    });

    importBtn.addEventListener("click", () => {
        const text = window.prompt("粘贴连接串（syfe-lan://… 或含 token/root 参数的地址）");
        if (!text) return;
        const parsed = parseConnectionString(text);
        if (!parsed) {
            showMessage("无法识别连接串", 3000, "error");
            return;
        }
        targetSel.value = "";
        syncTargetUi();
        invalidatePingTarget();
        urlEl.value = parsed.url;
        tokenEl.value = parsed.token;
        if (parsed.rootId) rootEl.innerHTML = `<option value="${esc(parsed.rootId)}">${esc(parsed.rootId)}</option>`;
        else resetLanSendRootSelect(rootEl, "imported_no_root");
        showMessage("已填入连接信息，可点「测试连接」确认", 2500, "info");
    });

    q<HTMLButtonElement>("#syfe-lansend-close").addEventListener("click", () => {
        if (busy) {
            showMessage("正在发送，可点「取消发送」中止", 2500, "info");
            return;
        }
        invalidatePingTarget();
        dialog.destroy();
    });

    cancelBtn.addEventListener("click", () => {
        if (!busy || !sendAbort || cancelBtn.disabled) return;
        cancelBtn.disabled = true;
        cancelBtn.textContent = "正在取消…";
        sendAbort.abort();
    });

    runBtn.addEventListener("click", async () => {
        if (busy) return;
        const localPath = pathEl.value.trim();
        if (!localPath) {
            showMessage("请选择或填写要发送的文件/文件夹", 2500, "error");
            return;
        }
        let target;
        const task = currentTask();
        if (task) {
            target = {
                remoteUrl: task.remoteUrl,
                remoteToken: task.remoteToken || plugin.config?.lanSyncToken || "",
                remoteRootId: task.remoteRootId,
                encrypt: encryptEl.checked,
            };
        } else {
            const remoteUrl = urlEl.value.trim();
            const remoteRootId = rootEl.value;
            if (!remoteUrl || !remoteRootId) {
                showMessage("请先填写对端地址并选择共享根（可点「测试连接」获取）", 3000, "error");
                return;
            }
            target = {
                remoteUrl,
                remoteToken: tokenEl.value.trim() || plugin.config?.lanSyncToken || "",
                remoteRootId,
                encrypt: encryptEl.checked,
            };
        }
        busy = true;
        invalidatePingTarget();
        const ctrl = new AbortController();
        sendAbort = ctrl;
        applyLanSendBusyState(true, {editable: busyEditableControls, runBtn, cancelBtn});
        progressEl.innerHTML = `<div class="syfe-lansend__bar"><i style="width:0%"></i></div><div class="syfe-lansend__msg">准备中…</div>`;
        resultEl.innerHTML = "";
        try {
            const result = await lanSendLocalPath(target as any, localPath, remoteDirEl.value.trim(), p => {
                if (!lanSendProgressApplies(alive())) return;
                const pct = p.bytesTotal > 0 ? Math.min(100, Math.round(p.bytesDone / p.bytesTotal * 100)) : 0;
                progressEl.innerHTML = `<div class="syfe-lansend__bar"><i style="width:${pct}%"></i></div>
                    <div class="syfe-lansend__msg">${esc(p.message)}${p.bytesTotal ? ` · ${pct}%` : ""}</div>`;
            }, ctrl.signal);
            if (!lanSendUiApplies(alive(), !!dialog.element?.isConnected)) return;
            const sent = result.sent.slice(0, 30);
            const folderList = Array.isArray(result.folders) ? result.folders : [];
            const folderCount = folderList.length;
            const shownFolders = folderList.slice(0, 30);
            const summary = formatLanSendResultSummary(result.sent.length, folderCount, result.skipped.length, result.totalBytes);
            resultEl.innerHTML = `<div class="syfe-lansend__ok">${summary}</div>
                <div class="syfe-lansend__sent">${sent.map(p => `<div title="${esc(p)}">${esc(p)}</div>`).join("")}${result.sent.length > sent.length ? `<div>… 共 ${result.sent.length} 个</div>` : ""}${shownFolders.map(p => `<div title="${esc(p)}">${esc(p)}/</div>`).join("")}${folderCount > shownFolders.length ? `<div>… 共 ${folderCount} 个文件夹</div>` : ""}</div>
                ${result.skipped.length ? `<div class="syfe-lansend__skipped">${result.skipped.slice(0, 10).map(s => `<div>${esc(s)}</div>`).join("")}${result.skipped.length > 10 ? `<div>… 共 ${result.skipped.length} 个</div>` : ""}</div>` : ""}`;
            const feedback = lanSendResultFeedbackAction(alive(), "ok");
            if (feedback.show) showMessage(`发送完成：${summary.replace(/^已发送 /, "")}`, 4000, feedback.level || "info");
        } catch (e) {
            if (!lanSendUiApplies(alive(), !!dialog.element?.isConnected)) return;
            const msg = String((e as Error)?.message || e);
            if (isLanSendCancelledError(e)) {
                resultEl.innerHTML = `<div class="syfe-lansend__err">${esc(msg)}（已发送完成的文件与新建文件夹会保留在对端）</div>`;
                const feedback = lanSendResultFeedbackAction(alive(), "cancelled");
                if (feedback.show) showMessage(msg, 3000, feedback.level || "info");
            } else {
                resultEl.innerHTML = `<div class="syfe-lansend__err">发送失败:${esc(msg)}</div>`;
                const feedback = lanSendResultFeedbackAction(alive(), "error");
                if (feedback.show) showMessage(`发送失败:${msg}`, 6000, feedback.level || "error");
            }
        } finally {
            if (sendAbort === ctrl) sendAbort = null;
            busy = false;
            if (lanSendUiApplies(alive(), !!dialog.element?.isConnected)) {
                applyLanSendBusyState(false, {editable: busyEditableControls, runBtn, cancelBtn});
            }
        }
    });
    return attachDialogHost(plugin, dialog, "lanSend", "发送文件 / 文件夹到局域网设备");
}
