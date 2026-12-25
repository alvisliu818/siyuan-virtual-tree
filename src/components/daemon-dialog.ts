// 后台服务面板：状态、启动/停止、常驻设置。
//
// 后台服务（daemon.js）是独立进程：属性索引与 OCR 这类重活都在里面跑，
// 渲染进程只负责发请求和展示结果。这里给用户一个可见的开关与状态。
import {Dialog, showMessage} from "siyuan";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";
import {
    daemonRpc,
    daemonStatus,
    ensureDaemon,
    loadDaemonPrefs,
    readDaemonInfo,
    saveDaemonPrefs,
    stopDaemon,
    type DaemonHealth,
    type DaemonPrefs,
} from "../utils/daemon-client";
import {formatHotkey, hotkeyFromEvent, normalizeHotkeyText} from "../utils/hotkey";

const DEFAULT_HOTKEY = "Ctrl+Alt+L";
const DEFAULT_NEW_DOC_HOTKEY = "Ctrl+Alt+Shift+L";
const DEFAULT_JOURNAL_HOTKEY = "Ctrl+Alt+J";
const DEFAULT_STOP_ALL_HOTKEY = "Ctrl+Alt+Shift+Q";

function fmtDuration(ms: number): string {
    if (!Number.isFinite(ms) || ms < 0) return "—";
    const total = Math.floor(ms / 1000);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h} 小时 ${m} 分`;
    if (m > 0) return `${m} 分 ${s} 秒`;
    return `${s} 秒`;
}

export function openDaemonDialog(): Dialog {
    let prefs: DaemonPrefs = loadDaemonPrefs();

    const dlg = new Dialog({
        title: "后台服务 · 重活进程",
        width: "620px",
        content: `<div class="b3-dialog__content syfe-daemon">
    <div class="syfe-daemon__hint">
        属性索引、OCR、长任务都在独立的后台进程里跑，不占编辑器主线程；每个工作空间只有一个后台服务（按工作空间数据目录注册，同名工作空间不会重复拉起）。开启托盘后思源运行期间常驻，默认跟随思源内核退出，右下角图标可随时停止。
    </div>
    <div class="syfe-daemon__status" id="syfe-daemon-status">检测中…</div>
    <div class="syfe-daemon__actions">
        <button class="b3-button b3-button--outline" id="syfe-daemon-refresh">刷新</button>
        <button class="b3-button b3-button--outline" id="syfe-daemon-start">启动</button>
        <button class="b3-button b3-button--outline" id="syfe-daemon-warm">预热 OCR</button>
        <button class="b3-button b3-button--text" id="syfe-daemon-stop">停止</button>
    </div>
    <div class="syfe-daemon__prefs">
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-auto" />
            <span>思源启动时自动拉起</span>
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-follow-kernel" />
            <span>后台服务跟随思源内核关闭（退出/重启思源时一并结束；默认开启，保存并重启后生效）</span>
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-tray" />
            <span>托盘常驻（思源运行期间常驻、空闲不退出；退出思源即结束）</span>
        </label>
        <label class="syfe-daemon__field">
            <span>空闲退出（分钟，0 = 不退出）</span>
            <input class="b3-text-field" id="syfe-daemon-idle" type="number" min="0" step="5" />
        </label>
        <label class="syfe-daemon__field">
            <span>思源文档链接快捷键（点输入框后直接按组合键）</span>
            <input class="b3-text-field" id="syfe-daemon-hotkey" type="text" placeholder="Ctrl+Alt+L" spellcheck="false" />
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-hotkey-enabled" />
            <span>启用思源文档链接快捷键（默认关闭；取消勾选 = 关闭；托盘菜单始终可用）</span>
        </label>
        <label class="syfe-daemon__field">
            <span>新建思源文档快捷键（点输入框后直接按组合键）</span>
            <input class="b3-text-field" id="syfe-daemon-new-doc-hotkey" type="text" placeholder="Ctrl+Alt+Shift+L" spellcheck="false" />
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-new-doc-hotkey-enabled" />
            <span>启用新建思源文档快捷键（默认关闭；取消勾选 = 关闭；托盘菜单始终可用）</span>
        </label>
        <label class="syfe-daemon__field">
            <span>日志流快捷键（点输入框后直接按组合键）</span>
            <input class="b3-text-field" id="syfe-daemon-journal-hotkey" type="text" placeholder="Ctrl+Alt+J" spellcheck="false" />
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-journal-hotkey-enabled" />
            <span>启用日志流快捷键（默认关闭；取消勾选 = 关闭；托盘菜单始终可用）</span>
        </label>
        <label class="syfe-daemon__field">
            <span>停止后台服务快捷键（点输入框后直接按组合键）</span>
            <input class="b3-text-field" id="syfe-daemon-stop-all-hotkey" type="text" placeholder="Ctrl+Alt+Shift+Q" spellcheck="false" />
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-stop-all-hotkey-enabled" />
            <span>启用停止后台服务快捷键（默认关闭；取消勾选 = 关闭；托盘菜单始终可用）</span>
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-show-tray-exit" />
            <span>托盘菜单显示「退出托盘（后台继续运行）」（默认隐藏；隐藏后只能从本面板或快捷键停止服务）</span>
        </label>
        <label class="syfe-daemon__check">
            <input type="checkbox" id="syfe-daemon-show-tray-hotkeys" />
            <span>托盘菜单显示快捷键标注（默认开启；关闭只隐藏标注，快捷键仍然有效）</span>
        </label>
        <div class="syfe-daemon__actions">
            <button class="b3-button" id="syfe-daemon-save">保存设置</button>
            <button class="b3-button b3-button--outline" id="syfe-daemon-restart">保存并重启</button>
        </div>
    </div>
    <div class="syfe-daemon__foot" id="syfe-daemon-foot"></div>
</div>`,
    });

    // 登记「可在分离窗口重建」的工厂 id，并显式补标题栏入口：
    // 自动装饰器只在能读到 factoryId 时才加「窗口」，这里主动传，保证「页签 / 窗口」两项都在
    markDialogHost(dlg, "daemonPanel", "后台服务 · 重活进程");
    decorateDialogHost((window as any).syfePlugin, dlg, {title: "后台服务 · 重活进程", factoryId: "daemonPanel"});

    const root = dlg.element;
    const statusEl = root.querySelector("#syfe-daemon-status") as HTMLElement;
    const footEl = root.querySelector("#syfe-daemon-foot") as HTMLElement;
    const autoEl = root.querySelector("#syfe-daemon-auto") as HTMLInputElement;
    const trayEl = root.querySelector("#syfe-daemon-tray") as HTMLInputElement;
    const idleEl = root.querySelector("#syfe-daemon-idle") as HTMLInputElement;
    const hotkeyEl = root.querySelector("#syfe-daemon-hotkey") as HTMLInputElement;
    const hotkeyEnabledEl = root.querySelector("#syfe-daemon-hotkey-enabled") as HTMLInputElement;
    const newDocHotkeyEl = root.querySelector("#syfe-daemon-new-doc-hotkey") as HTMLInputElement;
    const newDocHotkeyEnabledEl = root.querySelector("#syfe-daemon-new-doc-hotkey-enabled") as HTMLInputElement;
    const journalHotkeyEl = root.querySelector("#syfe-daemon-journal-hotkey") as HTMLInputElement;
    const journalHotkeyEnabledEl = root.querySelector("#syfe-daemon-journal-hotkey-enabled") as HTMLInputElement;
    const stopAllHotkeyEl = root.querySelector("#syfe-daemon-stop-all-hotkey") as HTMLInputElement;
    const stopAllHotkeyEnabledEl = root.querySelector("#syfe-daemon-stop-all-hotkey-enabled") as HTMLInputElement;
    const followKernelEl = root.querySelector("#syfe-daemon-follow-kernel") as HTMLInputElement;
    const showTrayExitEl = root.querySelector("#syfe-daemon-show-tray-exit") as HTMLInputElement;
    const showTrayHotkeysEl = root.querySelector("#syfe-daemon-show-tray-hotkeys") as HTMLInputElement;

    autoEl.checked = prefs.autoStart;
    trayEl.checked = prefs.tray;
    idleEl.value = String(prefs.idleMinutes);
    hotkeyEl.value = formatHotkey(prefs.docLinkHotkey) || DEFAULT_HOTKEY;
    hotkeyEnabledEl.checked = prefs.docLinkHotkeyEnabled;
    newDocHotkeyEl.value = formatHotkey(prefs.newDocHotkey) || DEFAULT_NEW_DOC_HOTKEY;
    newDocHotkeyEnabledEl.checked = prefs.newDocHotkeyEnabled;
    journalHotkeyEl.value = formatHotkey(prefs.journalsHotkey) || DEFAULT_JOURNAL_HOTKEY;
    journalHotkeyEnabledEl.checked = prefs.journalsHotkeyEnabled;
    stopAllHotkeyEl.value = formatHotkey(prefs.stopAllHotkey) || DEFAULT_STOP_ALL_HOTKEY;
    stopAllHotkeyEnabledEl.checked = prefs.stopAllHotkeyEnabled;
    followKernelEl.checked = prefs.followKernel;
    showTrayExitEl.checked = !prefs.hideTrayExit;
    showTrayHotkeysEl.checked = prefs.showTrayHotkeys;

    // 点进输入框后按组合键直接录入；Backspace/Delete 清空
    const bindHotkeyInput = (el: HTMLInputElement): void => {
        el.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key === "Tab") return;
            e.preventDefault();
            e.stopPropagation();
            if (e.key === "Backspace" || e.key === "Delete") {
                el.value = "";
                return;
            }
            const text = hotkeyFromEvent(e);
            if (text) el.value = text;
        });
        el.addEventListener("blur", () => {
            el.value = normalizeHotkeyText(el.value);
        });
    };
    bindHotkeyInput(hotkeyEl);
    bindHotkeyInput(newDocHotkeyEl);
    bindHotkeyInput(journalHotkeyEl);
    bindHotkeyInput(stopAllHotkeyEl);

    const setBusy = (busy: boolean): void => {
        for (const el of Array.from(root.querySelectorAll<HTMLButtonElement>("button"))) el.disabled = busy;
    };

    const render = (health: DaemonHealth | null, info = readDaemonInfo()): void => {
        if (!health) {
            statusEl.innerHTML = `<b>未运行</b>${info ? `<span class="syfe-daemon__dim">（发现残留 daemon.json：端口 ${info.port}，进程可能已退出）</span>` : ""}`;
            return;
        }
        const ocr = health.ocr?.warm ? `已预热${health.ocr.model ? `（${health.ocr.model}）` : ""}` : "未预热";
        statusEl.innerHTML = `<b>运行中</b><span class="syfe-daemon__dim">pid ${health.pid} · 端口 ${health.port} · v${health.version}</span>
            <div class="syfe-daemon__grid">
                <span>已运行</span><span>${fmtDuration(health.uptimeMs)}</span>
                <span>OCR 引擎</span><span>${ocr}</span>
                <span>索引缓存</span><span>${health.index?.cached ?? 0} 篇</span>
                <span>空闲退出</span><span>${(health.idleMinutes ?? 0) > 0 ? `${health.idleMinutes} 分钟（剩余 ${fmtDuration(health.idleLeftMs)}）` : "不退出（托盘常驻）"}</span>
                <span>跟随内核</span><span>${health.kernelPort ? `退出思源后自动结束（内核端口 ${health.kernelPort}）` : "未启用"}${prefs.followKernel === false ? "（设置已关闭，保存并重启后生效）" : ""}</span>
                <span>进行中任务</span><span>${health.jobs?.length ? health.jobs.map(j => `${j.kind}:${j.detail}`).join("、") : "无"}</span>
            </div>`;
    };

    const refresh = async (): Promise<void> => {
        const health = await daemonStatus();
        render(health);
    };

    const readPrefs = (): DaemonPrefs | null => {
        const readHotkey = (el: HTMLInputElement, enabled: boolean, label: string): string | null => {
            const text = normalizeHotkeyText(el.value);
            if (!enabled) {
                el.value = text;
                return text;
            }
            if (!text) {
                showMessage(`请先录入${label}快捷键，或取消勾选「启用${label}快捷键」`);
                el.focus();
                return null;
            }
            if (!text.includes("+")) {
                showMessage(`${label}快捷键至少需要一个修饰键（Ctrl / Alt / Shift / Win）`);
                el.focus();
                return null;
            }
            el.value = text;
            return text;
        };
        const hotkey = readHotkey(hotkeyEl, hotkeyEnabledEl.checked, "思源文档链接");
        if (hotkey === null) return null;
        const newDocHotkey = readHotkey(newDocHotkeyEl, newDocHotkeyEnabledEl.checked, "新建思源文档");
        if (newDocHotkey === null) return null;
        const journalHotkey = readHotkey(journalHotkeyEl, journalHotkeyEnabledEl.checked, "日志流");
        if (journalHotkey === null) return null;
        const stopAllHotkey = readHotkey(stopAllHotkeyEl, stopAllHotkeyEnabledEl.checked, "停止后台服务");
        if (stopAllHotkey === null) return null;
        return {
            autoStart: autoEl.checked,
            tray: trayEl.checked,
            idleMinutes: Math.max(0, Number(idleEl.value) || 0),
            docLinkHotkey: hotkey,
            docLinkHotkeyEnabled: hotkeyEnabledEl.checked,
            newDocHotkey: newDocHotkey,
            newDocHotkeyEnabled: newDocHotkeyEnabledEl.checked,
            journalsHotkey: journalHotkey,
            journalsHotkeyEnabled: journalHotkeyEnabledEl.checked,
            stopAllHotkey,
            stopAllHotkeyEnabled: stopAllHotkeyEnabledEl.checked,
            followKernel: followKernelEl.checked,
            hideTrayExit: !showTrayExitEl.checked,
            showTrayHotkeys: showTrayHotkeysEl.checked,
            hotkeyDefaultsOffVersion: 1,
        };
    };

    (root.querySelector("#syfe-daemon-refresh") as HTMLButtonElement).addEventListener("click", () => {
        void refresh();
    });

    (root.querySelector("#syfe-daemon-start") as HTMLButtonElement).addEventListener("click", async () => {
        const next = readPrefs();
        if (!next) return;
        setBusy(true);
        footEl.textContent = "正在启动…";
        try {
            await ensureDaemon(next);
            await refresh();
            footEl.textContent = "已启动";
        } catch (e) {
            footEl.textContent = String((e as Error)?.message || e);
        } finally {
            setBusy(false);
        }
    });

    (root.querySelector("#syfe-daemon-warm") as HTMLButtonElement).addEventListener("click", async () => {
        setBusy(true);
        footEl.textContent = "正在预热 OCR（首次可能要下载模型）…";
        try {
            await daemonRpc("/warm", {model: "small"}, {timeoutMs: 300000});
            await refresh();
            footEl.textContent = "OCR 已预热，下一次识别不用再加载引擎";
        } catch (e) {
            footEl.textContent = String((e as Error)?.message || e);
        } finally {
            setBusy(false);
        }
    });

    (root.querySelector("#syfe-daemon-stop") as HTMLButtonElement).addEventListener("click", async () => {
        setBusy(true);
        footEl.textContent = "正在停止…";
        try {
            await stopDaemon();
            render(null, null);
            footEl.textContent = "已停止";
        } finally {
            setBusy(false);
        }
    });

    (root.querySelector("#syfe-daemon-save") as HTMLButtonElement).addEventListener("click", () => {
        const next = readPrefs();
        if (!next) return;
        prefs = next;
        saveDaemonPrefs(prefs);
        showMessage("设置已保存（快捷键与托盘菜单约 5 秒内生效；托盘常驻、跟随内核在下次启动后台服务时生效）");
        footEl.textContent = "设置已保存";
    });

    (root.querySelector("#syfe-daemon-restart") as HTMLButtonElement).addEventListener("click", async () => {
        const next = readPrefs();
        if (!next) return;
        setBusy(true);
        prefs = next;
        saveDaemonPrefs(prefs);
        footEl.textContent = "正在重启…";
        try {
            await stopDaemon();
            await ensureDaemon(prefs);
            await refresh();
            footEl.textContent = "已按新设置重启";
        } catch (e) {
            footEl.textContent = String((e as Error)?.message || e);
        } finally {
            setBusy(false);
        }
    });

    void refresh();
    return dlg;
}
