// 「发送消息到设备」面板:把一条 snackbar 推到局域网内另一台思源(手机 / 另一台电脑)。
// 设备(名称 + 地址 + token)存在插件数据 push-devices.json,可增删改。
import {Dialog, showMessage} from "siyuan";
import {
    PushDevice,
    loadPushDevices,
    savePushDevices,
    sendDeviceMessage,
    probeDevice,
    newPushDeviceId,
} from "../api/device-push";

/** 0.6.1026：设备消息弹窗异步阶段。 */
export type DevicePushLifecycleStage = "load-success" | "load-error" | "action-start" | "action-error" | "action-finally" | "delete-success" | "save-success" | "test-success" | "send-success";

/** 0.6.1026：设备消息弹窗异步结果生命周期门控计划。 */
export interface DevicePushLifecyclePlan {
    proceed: boolean;
    applyData: boolean;
    updateUi: boolean;
    notify: boolean;
}

/** 0.6.1026：弹窗销毁或脱离文档后，加载、删除、保存、测试连接与发送的异步结果不再触碰界面、不提示。 */
export function devicePushLifecyclePlan(alive: boolean, stage: DevicePushLifecycleStage): DevicePushLifecyclePlan {
    const live = alive === true;
    const empty: DevicePushLifecyclePlan = {proceed: false, applyData: false, updateUi: false, notify: false};
    if (!live) return empty;
    switch (stage) {
    case "load-success":
        return {proceed: false, applyData: true, updateUi: true, notify: false};
    case "load-error":
        return {proceed: false, applyData: false, updateUi: true, notify: false};
    case "action-start":
        return {proceed: true, applyData: false, updateUi: true, notify: false};
    case "action-error":
    case "action-finally":
    case "delete-success":
    case "save-success":
    case "test-success":
        return {proceed: false, applyData: false, updateUi: true, notify: false};
    case "send-success":
        return {proceed: false, applyData: false, updateUi: true, notify: true};
    default:
        return empty;
    }
}

/** 测试用：0.6.1026 设备消息弹窗加载与操作销毁后门控（8 项）。 */
export function devicePushLifecycle1026ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const loadOkAlive = devicePushLifecyclePlan(true, "load-success");
    const loadOkClosed = devicePushLifecyclePlan(false, "load-success");
    const loadErrAlive = devicePushLifecyclePlan(true, "load-error");
    const loadErrClosed = devicePushLifecyclePlan(false, "load-error");
    const startAlive = devicePushLifecyclePlan(true, "action-start");
    const startClosed = devicePushLifecyclePlan(false, "action-start");
    const errAlive = devicePushLifecyclePlan(true, "action-error");
    const errClosed = devicePushLifecyclePlan(false, "action-error");
    const finAlive = devicePushLifecyclePlan(true, "action-finally");
    const finClosed = devicePushLifecyclePlan(false, "action-finally");
    const delAlive = devicePushLifecyclePlan(true, "delete-success");
    const delClosed = devicePushLifecyclePlan(false, "delete-success");
    const saveAlive = devicePushLifecyclePlan(true, "save-success");
    const saveClosed = devicePushLifecyclePlan(false, "save-success");
    const testAlive = devicePushLifecyclePlan(true, "test-success");
    const testClosed = devicePushLifecyclePlan(false, "test-success");
    const sendAlive = devicePushLifecyclePlan(true, "send-success");
    const sendClosed = devicePushLifecyclePlan(false, "send-success");
    const unknown = devicePushLifecyclePlan(true, "unknown" as any);
    const checks = [
        {name: "加载成功时弹窗存活允许写入设备列表并渲染", pass: loadOkAlive.applyData === true && loadOkAlive.updateUi === true && loadOkAlive.notify === false && loadOkAlive.proceed === false},
        {name: "加载成功时弹窗已销毁拒绝写入设备列表与渲染", pass: loadOkClosed.applyData === false && loadOkClosed.updateUi === false && loadOkClosed.notify === false && loadOkClosed.proceed === false},
        {name: "加载失败时弹窗存活写回失败状态，销毁后静默", pass: loadErrAlive.updateUi === true && loadErrAlive.applyData === false && loadErrClosed.updateUi === false && loadErrClosed.applyData === false},
        {name: "操作启动仅弹窗存活时允许执行并更新按钮", pass: startAlive.proceed === true && startAlive.updateUi === true && startClosed.proceed === false && startClosed.updateUi === false},
        {name: "操作异常仅弹窗存活时写回错误状态", pass: errAlive.updateUi === true && errAlive.notify === false && errClosed.updateUi === false && errClosed.notify === false},
        {name: "操作收尾仅弹窗存活时恢复按钮", pass: finAlive.updateUi === true && finAlive.notify === false && finClosed.updateUi === false && finClosed.notify === false},
        {name: "删除、保存、测试成功仅存活写回界面，发送成功仅存活写回并提示", pass: delAlive.updateUi === true && delClosed.updateUi === false && saveAlive.updateUi === true && saveClosed.updateUi === false && testAlive.updateUi === true && testClosed.updateUi === false && sendAlive.updateUi === true && sendAlive.notify === true && sendClosed.updateUi === false && sendClosed.notify === false},
        {name: "未知阶段一律拒绝且不写回不提示", pass: unknown.proceed === false && unknown.applyData === false && unknown.updateUi === false && unknown.notify === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openDevicePushDialog(plugin: any): void {
    const devices: PushDevice[] = [];
    let editingId = "";
    let busy = false;

    const now = new Date();
    const hhmm = `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}`;
    const dialog = new Dialog({
        title: "发送消息到设备",
        width: "560px",
        content: `
            <div class="b3-dialog__content">
                <div style="display:flex;gap:6px;align-items:center;">
                    <select class="b3-select" id="syfe-push-device" style="flex:1;"></select>
                    <button class="b3-button b3-button--outline" id="syfe-push-new">新增</button>
                    <button class="b3-button b3-button--outline" id="syfe-push-del">删除</button>
                </div>
                <div style="margin-top:10px;">
                    <div style="margin-bottom:4px;">名称</div>
                    <input class="b3-text-field fn__block" id="syfe-push-name" placeholder="例如 手机(iPhone 热点)" />
                    <div style="margin:8px 0 4px;">地址</div>
                    <input class="b3-text-field fn__block" id="syfe-push-addr" placeholder="192.168.168.14:6806(不写端口默认 6806)" />
                    <div style="margin:8px 0 4px;">API Token</div>
                    <input class="b3-text-field fn__block" id="syfe-push-token" placeholder="对方 设置 → 关于 → API token" />
                </div>
                <div style="margin:10px 0 4px;">消息内容</div>
                <textarea class="b3-text-field fn__block" id="syfe-push-msg" rows="3" placeholder="要显示在对方思源里的文字"></textarea>
                <div style="display:flex;gap:8px;align-items:center;margin-top:10px;font-size:12px;">
                    <span>显示时长(秒)</span>
                    <input class="b3-text-field" id="syfe-push-timeout" type="number" min="1" max="60" value="8" style="width:80px;" />
                    <span id="syfe-push-status" style="opacity:.7;"></span>
                </div>
                <div style="margin-top:8px;font-size:12px;opacity:.55;">
                    两台设备需在同一局域网(同一路由器 / 手机热点);对方思源的 6806 端口需可访问,且 token 正确。
                </div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-push-close">关闭</button>
                <button class="b3-button b3-button--outline" id="syfe-push-test">测试连接</button>
                <button class="b3-button b3-button--outline" id="syfe-push-save">保存设备</button>
                <button class="b3-button b3-button--text" id="syfe-push-send">发送</button>
            </div>`,
    });

    const selEl = dialog.element.querySelector("#syfe-push-device") as HTMLSelectElement;
    const nameEl = dialog.element.querySelector("#syfe-push-name") as HTMLInputElement;
    const addrEl = dialog.element.querySelector("#syfe-push-addr") as HTMLInputElement;
    const tokenEl = dialog.element.querySelector("#syfe-push-token") as HTMLInputElement;
    const msgEl = dialog.element.querySelector("#syfe-push-msg") as HTMLTextAreaElement;
    const timeoutEl = dialog.element.querySelector("#syfe-push-timeout") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-push-status") as HTMLElement;
    const btnSend = dialog.element.querySelector("#syfe-push-send") as HTMLButtonElement;
    const btnTest = dialog.element.querySelector("#syfe-push-test") as HTMLButtonElement;
    const btnSave = dialog.element.querySelector("#syfe-push-save") as HTMLButtonElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const lifecycle = (stage: DevicePushLifecycleStage): DevicePushLifecyclePlan => devicePushLifecyclePlan(alive(), stage);
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };

    msgEl.value = `来自桌面端思源的消息 · ${hhmm}`;

    const setStatus = (text: string, error = false) => {
        if (!alive()) return;
        statusEl.textContent = text;
        statusEl.style.color = error ? "var(--b3-theme-error)" : "";
    };

    const currentInput = (): PushDevice => ({
        id: editingId || newPushDeviceId(),
        name: nameEl.value.trim() || addrEl.value.trim(),
        addr: addrEl.value.trim(),
        token: tokenEl.value.trim(),
    });

    const fill = (device: PushDevice | null) => {
        editingId = device?.id || "";
        nameEl.value = device?.name || "";
        addrEl.value = device?.addr || "";
        tokenEl.value = device?.token || "";
        setStatus("");
    };

    const renderSelect = (lastId?: string) => {
        if (!alive()) return;
        selEl.innerHTML = devices.length
            ? devices.map(d => `<option value="${d.id}">${d.name} — ${d.addr}</option>`).join("")
            : `<option value="">(还没有设备,点「新增」填一个)</option>`;
        const pick = lastId || devices[0]?.id || "";
        if (pick) selEl.value = pick;
        fill(devices.find(d => d.id === selEl.value) || null);
    };

    const run = async (fn: () => Promise<void>) => {
        if (busy) return;
        const startPlan = lifecycle("action-start");
        if (!startPlan.proceed) return;
        busy = true;
        if (startPlan.updateUi) btnSend.disabled = btnTest.disabled = btnSave.disabled = true;
        try {
            await fn();
        } catch (e) {
            const errPlan = lifecycle("action-error");
            if (errPlan.updateUi) setStatus((e as Error)?.message || String(e), true);
        } finally {
            busy = false;
            const finallyPlan = lifecycle("action-finally");
            if (finallyPlan.updateUi) btnSend.disabled = btnTest.disabled = btnSave.disabled = false;
        }
    };

    dialog.element.querySelector("#syfe-push-close")!.addEventListener("click", () => dialog.destroy());
    selEl.addEventListener("change", () => fill(devices.find(d => d.id === selEl.value) || null));
    dialog.element.querySelector("#syfe-push-new")!.addEventListener("click", () => {
        fill(null);
        selEl.value = "";
        nameEl.focus();
    });
    dialog.element.querySelector("#syfe-push-del")!.addEventListener("click", () => void run(async () => {
        const id = selEl.value;
        if (!id) return;
        const idx = devices.findIndex(d => d.id === id);
        if (idx < 0) return;
        devices.splice(idx, 1);
        await savePushDevices(plugin, {devices});
        if (!lifecycle("delete-success").updateUi) return;
        renderSelect();
        setStatus("已删除");
    }));
    btnSave.addEventListener("click", () => void run(async () => {
        const d = currentInput();
        if (!d.addr) {
            setStatus("地址不能为空", true);
            return;
        }
        const idx = devices.findIndex(x => x.id === d.id);
        if (idx >= 0) devices[idx] = d;
        else devices.push(d);
        await savePushDevices(plugin, {devices, lastId: d.id});
        if (!lifecycle("save-success").updateUi) return;
        renderSelect(d.id);
        setStatus("已保存");
    }));
    btnTest.addEventListener("click", () => void run(async () => {
        const d = currentInput();
        setStatus("连接中…");
        const p = await probeDevice(d);
        if (!lifecycle("test-success").updateUi) return;
        setStatus(`已连接:思源 ${p.version || "?"}(${p.base})`);
    }));
    btnSend.addEventListener("click", () => void run(async () => {
        const d = currentInput();
        if (!d.addr) {
            setStatus("地址不能为空", true);
            return;
        }
        const sec = Math.max(1, Math.min(60, Number(timeoutEl.value) || 8));
        setStatus("发送中…");
        const r = await sendDeviceMessage(d, msgEl.value, sec * 1000);
        const okPlan = lifecycle("send-success");
        if (okPlan.updateUi) setStatus(`已发送${r.id ? `(id ${r.id})` : ""} · 对方思源 ${r.version || "?"}`);
        if (okPlan.notify) showMessage("消息已发送到设备", 2500, "info");
    }));

    void loadPushDevices(plugin).then(file => {
        const loadPlan = lifecycle("load-success");
        if (!loadPlan.applyData) return;
        devices.splice(0, devices.length, ...file.devices);
        if (loadPlan.updateUi) renderSelect(file.lastId);
    }).catch(e => {
        const errPlan = lifecycle("load-error");
        if (errPlan.updateUi) setStatus(`读取设备失败：${(e as Error)?.message || e}`, true);
    });
}
