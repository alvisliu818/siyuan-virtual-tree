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

    msgEl.value = `来自桌面端思源的消息 · ${hhmm}`;

    const setStatus = (text: string, error = false) => {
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
        selEl.innerHTML = devices.length
            ? devices.map(d => `<option value="${d.id}">${d.name} — ${d.addr}</option>`).join("")
            : `<option value="">(还没有设备,点「新增」填一个)</option>`;
        const pick = lastId || devices[0]?.id || "";
        if (pick) selEl.value = pick;
        fill(devices.find(d => d.id === selEl.value) || null);
    };

    const run = async (fn: () => Promise<void>) => {
        if (busy) return;
        busy = true;
        btnSend.disabled = btnTest.disabled = btnSave.disabled = true;
        try {
            await fn();
        } catch (e) {
            setStatus((e as Error)?.message || String(e), true);
        } finally {
            busy = false;
            btnSend.disabled = btnTest.disabled = btnSave.disabled = false;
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
        renderSelect(d.id);
        setStatus("已保存");
    }));
    btnTest.addEventListener("click", () => void run(async () => {
        const d = currentInput();
        setStatus("连接中…");
        const p = await probeDevice(d);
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
        setStatus(`已发送${r.id ? `(id ${r.id})` : ""} · 对方思源 ${r.version || "?"}`);
        showMessage("消息已发送到设备", 2500, "info");
    }));

    void loadPushDevices(plugin).then(file => {
        devices.splice(0, devices.length, ...file.devices);
        renderSelect(file.lastId);
    });
}
