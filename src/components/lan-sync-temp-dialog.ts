// 局域网临时文件传送对话框：附近设备/手动连接码、发送进度、
// 接收开关与目录设置、待确认请求的接受/拒绝、接收进度与会话记录。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {isLanSyncServerRunning} from "../api/lan-sync";
import {
    acquireLanTempUi,
    acceptLanTempTransfer,
    cancelLanTempTransfer,
    clearFinishedLanTempTransfers,
    ensureLanTempToken,
    lanTempConnectionString,
    lanTempPing,
    lanTempReceiveSupported,
    lanTempSendPaths,
    listLanTempTransfers,
    openLanTempReceiveFolder,
    parseLanTempConnectionString,
    rejectLanTempTransfer,
    resolveLanTempReceiveDir,
    type LanTempConnection,
    type LanTempSendProgress,
    type LanTempTransferView,
} from "../api/lan-sync-temp";
import {lanDeviceDisplayName, lanLocalIPv4, listLanPeers, refreshLanDiscovery} from "../api/lan-sync-discovery";
import {refreshLanSyncAgentRegistration} from "../api/lan-sync-agent";
import {isMobileFrontend} from "../utils/platform";
import {saveConfig} from "../utils/config";
import {getNativeRequire} from "../utils/native-require";
import {showOpenDialog} from "../utils/open-dialog";
import {decorateDialogHost, markDialogHost} from "../tabs/dialog-host-tab";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtSize(bytes: number): string {
    const n = Math.max(0, Number(bytes) || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
    return `${(n / 1024 / 1024 / 1024).toFixed(2)} GB`;
}

function fmtTime(ts: number): string {
    try {
        return new Date(ts).toLocaleTimeString("zh-CN", {hour12: false});
    } catch {
        return "";
    }
}

function statusText(status: LanTempTransferView["status"]): string {
    switch (status) {
    case "pending": return "等待确认";
    case "accepted": return "已接受，等待文件";
    case "receiving": return "正在接收";
    case "completed": return "已完成";
    case "rejected": return "已拒绝";
    case "cancelled": return "已取消";
    case "expired": return "已超时";
    case "failed": return "失败";
    default: return status;
    }
}

async function pickNativePaths(kind: "file" | "dir"): Promise<string[]> {
    const req = getNativeRequire();
    if (req) {
        try {
            const {ipcRenderer} = req("electron");
            const properties = kind === "dir" ? ["openDirectory"] : ["openFile", "multiSelections"];
            const res = await ipcRenderer.invoke("siyuan-get", {
                cmd: "showOpenDialog",
                properties,
                filters: [],
                title: kind === "dir" ? "选择要临时发送的文件夹" : "选择要临时发送的文件（可多选）",
            });
            const paths = Array.isArray(res?.filePaths) ? res.filePaths.map((p: any) => String(p)).filter(Boolean) : [];
            if (paths.length) return paths;
            return [];
        } catch {
            // 回退到通用封装
        }
    }
    const one = await showOpenDialog({properties: [kind === "dir" ? "openDirectory" : "openFile"], title: kind === "dir" ? "选择要临时发送的文件夹" : "选择要临时发送的文件"});
    return one ? [one] : [];
}

type TempTarget = LanTempConnection & {name: string; peerId: string};

export interface LanTempDialogOptions {
    tab?: "send" | "receive";
    initialPaths?: string[];
    /** 从设备发现面板进入时预选目标设备 */
    target?: LanTempConnection & {name?: string; peerId?: string};
}

export function openLanTempDialog(plugin: Plugin & {config: any}, opts: LanTempDialogOptions = {}): Dialog | null {
    if (!lanTempReceiveSupported()) {
        showMessage("临时文件传送需要思源桌面端", 4000, "error");
        return null;
    }
    const releaseUi = acquireLanTempUi();
    let closed = false;
    let timer: number | undefined;
    let activeTab: "send" | "receive" = opts.tab === "receive" ? "receive" : "send";
    let selectedTarget: TempTarget | null = null;
    let pendingTarget: TempTarget | null = opts.target?.baseUrl
        ? {
            name: opts.target.name || "局域网设备",
            baseUrl: opts.target.baseUrl,
            token: opts.target.token || "",
            peerId: opts.target.peerId || opts.target.baseUrl,
        }
        : null;
    let manualTarget: TempTarget | null = null;
    let pickedPaths: string[] = Array.isArray(opts.initialPaths) ? opts.initialPaths.filter(Boolean) : [];
    let busy = false;
    let controller: AbortController | null = null;
    let progress: LanTempSendProgress | null = null;
    let sendResult = "";
    let sendError = "";
    let peerCache: Array<TempTarget & {tempEnabled: boolean; address: string; port: number}> = [];
    const startedAt = Date.now();

    const dialog = new Dialog({
        title: "局域网临时传送",
        width: "720px",
        content: `
<div class="b3-dialog__content syfe-lantemp">
    <div class="syfe-lantemp__tabs">
        <button class="b3-button b3-button--text syfe-lantemp__tab" data-temp-tab="send">发送文件</button>
        <button class="b3-button b3-button--text syfe-lantemp__tab" data-temp-tab="receive">接收文件 <span class="syfe-lantemp__badge" id="syfe-lantemp-badge" hidden>0</span></button>
        <span class="fn__flex-1"></span>
        <span class="syfe-lantemp__local" id="syfe-lantemp-local"></span>
    </div>
    <div class="syfe-lantemp__pane" data-pane="send">
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">附近设备（同一局域网，需对方开启临时接收）</div>
            <div class="syfe-lantemp__peers" id="syfe-lantemp-peers"></div>
            <div class="syfe-lantemp__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-code" placeholder="也可手动填 192.168.1.5:39099 或粘贴 syfe-temp://… 连接码" />
                <input class="b3-text-field syfe-lantemp__token" id="syfe-lantemp-token" placeholder="令牌（连接码自带可留空）" />
                <button class="b3-button b3-button--outline" id="syfe-lantemp-connect">连接</button>
            </div>
            <div class="syfe-lantemp__hint">临时传送不需要配置共享根或同步任务；对端确认接收后直接保存到其接收目录，不写同步基线。</div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">要发送的文件 / 文件夹</div>
            <div class="syfe-lantemp__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-pathinput" placeholder="输入本地文件或文件夹路径，回车添加；也可用右侧选择…" />
                <button class="b3-button b3-button--outline" id="syfe-lantemp-addpath">添加</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-pickfile">选择文件…</button>
                <button class="b3-button b3-button--outline" id="syfe-lantemp-pickdir">选择文件夹…</button>
            </div>
            <div class="syfe-lantemp__paths" id="syfe-lantemp-paths"></div>
            <div class="syfe-lantemp__hint">支持多文件/文件夹；单文件上限 4GB、总量 16GB，按 4MB 分片传输；同名文件自动改名不覆盖。</div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">留言（可选）</div>
            <input class="b3-text-field fn__block" id="syfe-lantemp-msg" placeholder="例如：会议资料，请查收" maxlength="1000" />
        </div>
        <div class="syfe-lantemp__progress" id="syfe-lantemp-progress"></div>
    </div>
    <div class="syfe-lantemp__pane" data-pane="receive" hidden>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__label">接收设置</div>
            <label class="syfe-lantemp__check"><input type="checkbox" id="syfe-lantemp-recv-enabled" /> 允许附近设备临时发送文件到本机</label>
            <label class="syfe-lantemp__check"><input type="checkbox" id="syfe-lantemp-auto-accept" /> 自动接收（跳过每次确认，直接保存到接收目录）</label>
            <label class="syfe-lantemp__check" title="参考 Syncthing Android「允许覆盖已有文件」：开启后收到同名文件直接覆盖接收目录中的已有文件；关闭时自动改名为 (1) 副本；目标同名是文件夹时始终自动改名"><input type="checkbox" id="syfe-lantemp-overwrite" /> 同名文件覆盖已有文件（关闭时自动改名保存副本）</label>
            <div class="syfe-lantemp__row">
                <input class="b3-text-field fn__flex-1" id="syfe-lantemp-dir" placeholder="接收目录：留空默认 电脑端系统下载目录 / 移动端 shared://Download，可填绝对路径或 shared://…" />
                <button class="b3-button b3-button--outline" id="syfe-lantemp-savedir">保存目录</button>
            </div>
            <div class="syfe-lantemp__hint" id="syfe-lantemp-dirinfo"></div>
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__code" id="syfe-lantemp-codeinfo"></div>
                <button class="b3-button b3-button--text" id="syfe-lantemp-copycode">复制连接码</button>
            </div>
            <div class="syfe-lantemp__hint">开启后自动启动本机局域网服务并广播“可临时接收”；临时令牌仅在开启接收时随 UDP 局域网发现广播，与服务端同步令牌隔离。</div>
        </div>
        <div class="syfe-lantemp__sec">
            <div class="syfe-lantemp__row">
                <div class="syfe-lantemp__label">待确认 / 接收记录</div>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-lantemp-clear">清空已结束记录</button>
            </div>
            <div class="syfe-lantemp__transfers" id="syfe-lantemp-transfers"></div>
        </div>
    </div>
</div>
<div class="b3-dialog__action">
    <button class="b3-button b3-button--cancel" id="syfe-lantemp-close">关闭</button>
    <button class="b3-button b3-button--text" id="syfe-lantemp-cancel" hidden>取消发送</button>
    <button class="b3-button b3-button--text" id="syfe-lantemp-send">发送</button>
</div>`,
    });
    markDialogHost(dialog, "lanTemp", "局域网临时传送");
    decorateDialogHost(plugin, dialog, {title: "局域网临时传送", factoryId: "lanTemp"});

    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const peersEl = q<HTMLElement>("#syfe-lantemp-peers");
    const badgeEl = q<HTMLElement>("#syfe-lantemp-badge");
    const pathsEl = q<HTMLElement>("#syfe-lantemp-paths");
    const progressEl = q<HTMLElement>("#syfe-lantemp-progress");
    const transfersEl = q<HTMLElement>("#syfe-lantemp-transfers");
    const codeInput = q<HTMLInputElement>("#syfe-lantemp-code");
    const tokenInput = q<HTMLInputElement>("#syfe-lantemp-token");
    const pathInput = q<HTMLInputElement>("#syfe-lantemp-pathinput");
    const msgInput = q<HTMLInputElement>("#syfe-lantemp-msg");
    const recvEnabled = q<HTMLInputElement>("#syfe-lantemp-recv-enabled");
    const autoAccept = q<HTMLInputElement>("#syfe-lantemp-auto-accept");
    const overwrite = q<HTMLInputElement>("#syfe-lantemp-overwrite");
    const dirInput = q<HTMLInputElement>("#syfe-lantemp-dir");
    const sendBtn = q<HTMLButtonElement>("#syfe-lantemp-send");
    const cancelBtn = q<HTMLButtonElement>("#syfe-lantemp-cancel");
    const localEl = q<HTMLElement>("#syfe-lantemp-local");
    const codeInfoEl = q<HTMLElement>("#syfe-lantemp-codeinfo");
    const dirInfoEl = q<HTMLElement>("#syfe-lantemp-dirinfo");
    const connectBtn = q<HTMLButtonElement>("#syfe-lantemp-connect");

    let lastPeersHtml = "";
    let lastTransfersHtml = "";
    let lastProgressHtml = "";

    const setTab = (tab: "send" | "receive"): void => {
        activeTab = tab;
        root.querySelectorAll<HTMLElement>("[data-temp-tab]").forEach(el => {
            el.classList.toggle("syfe-lantemp__tab--active", el.dataset.tempTab === tab);
        });
        root.querySelectorAll<HTMLElement>("[data-pane]").forEach(el => {
            el.hidden = el.dataset.pane !== tab;
        });
        const rect = root.querySelector<HTMLElement>(".b3-dialog__action");
        if (rect) rect.dataset.tab = tab;
        sendBtn.style.display = tab === "send" ? "" : "none";
        cancelBtn.hidden = !(tab === "send" && busy);
        if (tab === "receive") {
            syncReceiveControls();
            renderTransfers(true);
        } else {
            renderPeers(true);
            renderSendProgress(true);
        }
    };

    const syncReceiveControls = (): void => {
        recvEnabled.checked = plugin.config?.lanTempReceiveEnabled === true;
        autoAccept.checked = plugin.config?.lanTempAutoAccept === true;
        overwrite.checked = plugin.config?.lanTempOverwrite === true;
        if (document.activeElement !== dirInput) dirInput.value = String(plugin.config?.lanTempReceiveDir || "");
        dirInfoEl.textContent = `实际保存位置：${resolveLanTempReceiveDir(plugin)}`;
        const code = lanTempConnectionString(plugin);
        codeInfoEl.textContent = code || (recvEnabled.checked ? "正在生成连接码…" : "开启临时接收后生成连接码");
        const ips = lanLocalIPv4();
        localEl.textContent = `${lanDeviceDisplayName(plugin)}${ips.length ? ` · ${ips[0]}` : ""}`;
    };

    const renderPaths = (): void => {
        if (!pickedPaths.length) {
            pathsEl.innerHTML = `<div class="syfe-lantemp__empty">还没有选择文件或文件夹</div>`;
            return;
        }
        pathsEl.innerHTML = pickedPaths.map((p, i) => `
            <div class="syfe-lantemp__pathitem" title="${esc(p)}">
                <span class="syfe-lantemp__pathname">${esc(p)}</span>
                <button class="b3-button b3-button--text" data-temp-remove-path="${i}">移除</button>
            </div>`).join("");
    };

    const addPaths = (paths: string[]): void => {
        let added = 0;
        for (const raw of paths) {
            const p = String(raw || "").trim();
            if (!p || pickedPaths.includes(p)) continue;
            pickedPaths.push(p);
            added++;
        }
        if (added) renderPaths();
    };

    const renderPeers = (force = false): void => {
        const peers = listLanPeers();
        const cache: typeof peerCache = [];
        for (const p of peers) {
            if (!p.address || !p.port) continue;
            cache.push({
                name: p.name || "SiYuan 设备",
                baseUrl: `http://${p.address}:${p.port}`,
                token: p.tempToken || "",
                peerId: p.deviceId,
                tempEnabled: p.tempEnabled === true && !!p.tempToken,
                address: p.address,
                port: p.port,
            });
        }
        peerCache = cache;
        if (!selectedTarget && pendingTarget) {
            selectedTarget = pendingTarget;
            manualTarget = manualTarget || {...pendingTarget};
            pendingTarget = null;
        }
        if (!selectedTarget) {
            const first = cache.find(p => p.tempEnabled);
            if (first) selectedTarget = {name: first.name, baseUrl: first.baseUrl, token: first.token, peerId: first.peerId};
        }
        const cards: typeof peerCache = [...cache];
        if (manualTarget && !cards.some(p => p.peerId === manualTarget!.peerId)) {
            cards.push({...manualTarget, tempEnabled: true, address: "", port: 0});
        }
        const selectedKey = selectedTarget ? `${selectedTarget.peerId}|${selectedTarget.baseUrl}` : "";
        const html = cards.length ? cards.map(p => {
            const key = `${p.peerId}|${p.baseUrl}`;
            const on = key === selectedKey;
            const clickable = p.tempEnabled;
            const meta = p.tempEnabled
                ? `${p.address ? `${p.address}:${p.port}` : p.baseUrl}`
                : `${p.address ? `${p.address}:${p.port}` : p.baseUrl} · 未开启临时接收`;
            return `<button class="syfe-lantemp__peer${on ? " syfe-lantemp__peer--on" : ""}${clickable ? "" : " syfe-lantemp__peer--off"}" data-peer-id="${esc(p.peerId)}" data-peer-url="${esc(p.baseUrl)}"${clickable ? "" : " disabled"}>
                <span class="syfe-lantemp__peericon"><svg><use xlink:href="#iconLink"></use></svg></span>
                <span class="syfe-lantemp__peerbody">
                    <span class="syfe-lantemp__peername">${esc(p.name)}</span>
                    <span class="syfe-lantemp__peermeta">${esc(meta)}</span>
                </span>
                ${on ? `<span class="syfe-lantemp__peercheck">已选择</span>` : ""}
            </button>`;
        }).join("") : `<div class="syfe-lantemp__empty">暂未发现设备：请确认两台设备在同一 Wi-Fi/热点，或使用下方手动连接码。</div>`;
        if (!force && html === lastPeersHtml) return;
        lastPeersHtml = html;
        peersEl.innerHTML = html;
    };

    const renderSendProgress = (force = false): void => {
        let html = "";
        if (progress) {
            const pct = progress.bytesTotal > 0 ? Math.min(100, Math.round(progress.bytesDone / progress.bytesTotal * 100)) : (progress.stage === "waiting" ? 0 : 100);
            html += `<div class="syfe-lantemp__bar"><i style="width:${pct}%"></i></div>`;
            html += `<div class="syfe-lantemp__msg">${esc(progress.message)}${progress.bytesTotal > 0 ? ` · ${fmtSize(progress.bytesDone)} / ${fmtSize(progress.bytesTotal)}` : ""}</div>`;
        }
        if (sendResult) html += `<div class="syfe-lantemp__ok">${esc(sendResult)}</div>`;
        if (sendError) html += `<div class="syfe-lantemp__err">${esc(sendError)}</div>`;
        if (!html) html = `<div class="syfe-lantemp__hint">选择附近设备与文件后点「发送」，对方确认后开始传输。</div>`;
        if (!force && html === lastProgressHtml) return;
        lastProgressHtml = html;
        progressEl.innerHTML = html;
        sendBtn.disabled = busy;
        sendBtn.textContent = busy ? "发送中…" : "发送";
        cancelBtn.hidden = !busy;
    };

    const renderTransfers = (force = false): void => {
        snapshots = listLanTempTransfers();
        const pendingCount = snapshots.filter(t => t.status === "pending").length;
        badgeEl.hidden = pendingCount <= 0;
        badgeEl.textContent = String(pendingCount);
        if (!snapshots.length) {
            const empty = `<div class="syfe-lantemp__empty">暂无临时接收请求。开启上方「允许临时接收」后，同一局域网设备即可看到本机。</div>`;
            if (!force && empty === lastTransfersHtml) return;
            lastTransfersHtml = empty;
            transfersEl.innerHTML = empty;
            return;
        }
        const order: Record<string, number> = {pending: 0, accepted: 1, receiving: 2, completed: 3, failed: 4, rejected: 5, cancelled: 6, expired: 7};
        const sorted = [...snapshots].sort((a, b) => (order[a.status] ?? 9) - (order[b.status] ?? 9) || b.createdAt - a.createdAt);
        const html = sorted.map(t => {
            const pct = t.totalBytes > 0 ? Math.min(100, Math.round(t.receivedBytes / t.totalBytes * 100)) : (t.status === "completed" ? 100 : 0);
            const filePreview = t.files.slice(0, 12).map(f =>
                `<li title="${esc(f.rel)}">${esc(f.rel)} <span class="syfe-lantemp__muted">${fmtSize(f.size)}</span></li>`,
            ).join("") + (t.files.length > 12 ? `<li class="syfe-lantemp__muted">… 共 ${t.files.length} 个文件</li>` : "");
            const savedPreview = t.savedFiles.length
                ? `<div class="syfe-lantemp__saved">已保存到 ${esc(t.savedDir)}：${t.savedFiles.slice(0, 6).map(f => esc(f.rel)).join("、")}${t.savedFiles.length > 6 ? ` 等 ${t.savedFiles.length} 个` : ""}</div>`
                : "";
            let actions = "";
            if (t.status === "pending") {
                actions = `<button class="b3-button b3-button--outline" data-temp-accept="${esc(t.id)}">接受</button>
                    <button class="b3-button b3-button--text" data-temp-reject="${esc(t.id)}">拒绝</button>`;
            } else if (t.status === "accepted" || t.status === "receiving") {
                actions = `<button class="b3-button b3-button--text" data-temp-cancel="${esc(t.id)}">取消接收</button>`;
            } else if (t.status === "completed") {
                actions = `<button class="b3-button b3-button--text" data-temp-open="${esc(t.id)}">打开接收文件夹</button>`;
            }
            return `<div class="syfe-lantemp__transfer syfe-lantemp__transfer--${t.status}" data-temp-id="${esc(t.id)}">
                <div class="syfe-lantemp__transferhead">
                    <b>${esc(t.senderName || "局域网设备")}</b>
                    <span class="syfe-lantemp__muted">${fmtTime(t.createdAt)}${t.autoAccepted ? " · 自动接收" : ""}</span>
                    <span class="fn__flex-1"></span>
                    <span class="syfe-lantemp__status">${esc(statusText(t.status))}</span>
                </div>
                ${t.message ? `<div class="syfe-lantemp__message">${esc(t.message)}</div>` : ""}
                <ul class="syfe-lantemp__files">${filePreview}</ul>
                <div class="syfe-lantemp__transfermeta">${t.files.length} 个文件 · 共 ${fmtSize(t.totalBytes)}${t.receivedBytes > 0 ? ` · 已收 ${fmtSize(t.receivedBytes)}` : ""}</div>
                ${(t.status === "accepted" || t.status === "receiving") ? `<div class="syfe-lantemp__bar"><i style="width:${pct}%"></i></div>` : ""}
                ${t.error ? `<div class="syfe-lantemp__err">${esc(t.error)}</div>` : ""}
                ${savedPreview}
                ${actions ? `<div class="syfe-lantemp__actions">${actions}</div>` : ""}
            </div>`;
        }).join("");
        if (!force && html === lastTransfersHtml) return;
        lastTransfersHtml = html;
        transfersEl.innerHTML = html;
    };
    let snapshots: LanTempTransferView[] = [];

    const onTempChanged = (): void => {
        renderTransfers(true);
        syncReceiveControls();
    };
    window.addEventListener("syfe:lan-temp-changed", onTempChanged);

    const cleanup = (): void => {
        if (closed) return;
        closed = true;
        if (timer !== undefined) {
            window.clearInterval(timer);
            timer = undefined;
        }
        window.removeEventListener("syfe:lan-temp-changed", onTempChanged);
        releaseUi();
    };

    root.querySelectorAll<HTMLElement>("[data-temp-tab]").forEach(el => {
        el.addEventListener("click", () => setTab(el.dataset.tempTab === "receive" ? "receive" : "send"));
    });

    peersEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-peer-id]") as HTMLButtonElement | null;
        if (!btn || btn.disabled) return;
        const peerId = String(btn.dataset.peerId || "");
        const url = String(btn.dataset.peerUrl || "");
        const hit = peerCache.find(p => p.peerId === peerId && p.baseUrl === url);
        if (!hit) return;
        if (!hit.tempEnabled || !hit.token) {
            showMessage("该设备未开启临时接收", 2500, "info");
            return;
        }
        selectedTarget = {name: hit.name, baseUrl: hit.baseUrl, token: hit.token, peerId: hit.peerId};
        renderPeers(true);
    });

    connectBtn.addEventListener("click", async () => {
        const raw = codeInput.value.trim();
        if (!raw) {
            showMessage("先填写对端地址或粘贴连接码", 2500, "error");
            return;
        }
        const parsed = parseLanTempConnectionString(raw, tokenInput.value.trim());
        if (!parsed) {
            showMessage("无法识别连接码或地址", 3000, "error");
            return;
        }
        if (!parsed.token) {
            showMessage("缺少临时令牌：请粘贴完整 syfe-temp:// 连接码，或在右侧填写临时令牌", 4000, "error");
            return;
        }
        connectBtn.disabled = true;
        connectBtn.textContent = "连接中…";
        try {
            const ping = await lanTempPing(parsed);
            manualTarget = {
                name: String(ping?.name || parsed.baseUrl.replace(/^https?:\/\//, "")),
                baseUrl: parsed.baseUrl,
                token: parsed.token,
                peerId: "manual:" + parsed.baseUrl,
            };
            selectedTarget = manualTarget;
            renderPeers(true);
            showMessage(`已连接：${manualTarget.name}（临时接收已开启）`, 3000, "info");
        } catch (e) {
            showMessage(`连接失败：${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            connectBtn.disabled = false;
            connectBtn.textContent = "连接";
        }
    });

    q<HTMLButtonElement>("#syfe-lantemp-addpath").addEventListener("click", () => {
        if (!pathInput.value.trim()) return;
        addPaths([pathInput.value]);
        pathInput.value = "";
    });
    pathInput.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            if (!pathInput.value.trim()) return;
            addPaths([pathInput.value]);
            pathInput.value = "";
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-pickfile").addEventListener("click", async () => {
        const paths = await pickNativePaths("file");
        if (paths.length) addPaths(paths);
    });
    q<HTMLButtonElement>("#syfe-lantemp-pickdir").addEventListener("click", async () => {
        const paths = await pickNativePaths("dir");
        if (paths.length) addPaths(paths);
    });
    pathsEl.addEventListener("click", (e) => {
        const btn = (e.target as HTMLElement).closest("[data-temp-remove-path]") as HTMLElement | null;
        if (!btn) return;
        const idx = Number(btn.dataset.tempRemovePath);
        if (Number.isInteger(idx) && idx >= 0 && idx < pickedPaths.length) {
            pickedPaths.splice(idx, 1);
            renderPaths();
        }
    });

    recvEnabled.addEventListener("change", async () => {
        const want = recvEnabled.checked;
        recvEnabled.disabled = true;
        try {
            if (want) {
                ensureLanTempToken(plugin);
                plugin.config.lanTempReceiveEnabled = true;
                if (!isMobileFrontend() && !isLanSyncServerRunning()) {
                    const starter = (plugin as any).startLanSync;
                    if (typeof starter === "function") await starter.call(plugin);
                    else throw new Error("当前插件版本不支持启动局域网服务");
                }
            } else {
                plugin.config.lanTempReceiveEnabled = false;
            }
            await saveConfig(plugin as any, plugin.config);
            refreshLanDiscovery();
            refreshLanSyncAgentRegistration(plugin as any);
            if (!want && plugin.config.lanSyncEnabled !== true && !isMobileFrontend()) {
                const stopper = (plugin as any).stopLanSync;
                if (typeof stopper === "function") stopper.call(plugin);
            }
            if (want) {
                const token = String(plugin.config?.lanTempToken || "");
                if (token) {
                    const copyBtn = q<HTMLButtonElement>("#syfe-lantemp-copycode");
                    if (copyBtn) copyBtn.disabled = false;
                }
                showMessage(isMobileFrontend() ? "已开启临时接收（通过已连接的电脑端转发）" : "已开启临时接收，正在局域网广播本机", 2500, "info");
            } else {
                showMessage("已关闭临时接收", 2000, "info");
            }
        } catch (e) {
            plugin.config.lanTempReceiveEnabled = !want;
            showMessage(`切换临时接收失败：${(e as Error)?.message || e}`, 5000, "error");
        } finally {
            recvEnabled.disabled = false;
            recvEnabled.checked = plugin.config.lanTempReceiveEnabled === true;
            syncReceiveControls();
        }
    });
    autoAccept.addEventListener("change", async () => {
        plugin.config.lanTempAutoAccept = autoAccept.checked;
        await saveConfig(plugin as any, plugin.config);
        showMessage(autoAccept.checked ? "已开启自动接收" : "已关闭自动接收，新请求需手动确认", 2500, "info");
    });
    overwrite.addEventListener("change", async () => {
        plugin.config.lanTempOverwrite = overwrite.checked;
        await saveConfig(plugin as any, plugin.config);
        showMessage(overwrite.checked ? "已开启同名覆盖：收到同名文件会直接覆盖已有文件" : "已关闭同名覆盖：同名文件自动改名为副本", 3000, "info");
    });
    q<HTMLButtonElement>("#syfe-lantemp-savedir").addEventListener("click", async () => {
        plugin.config.lanTempReceiveDir = dirInput.value.trim();
        await saveConfig(plugin as any, plugin.config);
        syncReceiveControls();
        showMessage(`接收目录已保存：${resolveLanTempReceiveDir(plugin)}`, 3500, "info");
    });
    q<HTMLButtonElement>("#syfe-lantemp-copycode").addEventListener("click", async () => {
        const code = lanTempConnectionString(plugin);
        if (!code) {
            showMessage("请先开启「允许附近设备临时发送文件到本机」生成连接码", 3000, "info");
            return;
        }
        try {
            await navigator.clipboard.writeText(code);
            showMessage("临时传送连接码已复制", 2500, "info");
        } catch {
            showMessage(`连接码：${code}`, 5000, "info");
        }
    });
    q<HTMLButtonElement>("#syfe-lantemp-clear").addEventListener("click", () => {
        clearFinishedLanTempTransfers();
        renderTransfers(true);
    });

    transfersEl.addEventListener("click", async (e) => {
        const target = e.target as HTMLElement;
        const acceptEl = target.closest("[data-temp-accept]") as HTMLElement | null;
        if (acceptEl) {
            const view = acceptLanTempTransfer(plugin as any, String(acceptEl.dataset.tempAccept || ""));
            if (view?.status === "failed") showMessage(view.error || "创建接收目录失败", 5000, "error");
            renderTransfers(true);
            return;
        }
        const rejectEl = target.closest("[data-temp-reject]") as HTMLElement | null;
        if (rejectEl) {
            rejectLanTempTransfer(plugin as any, String(rejectEl.dataset.tempReject || ""));
            renderTransfers(true);
            return;
        }
        const cancelEl = target.closest("[data-temp-cancel]") as HTMLElement | null;
        if (cancelEl) {
            cancelLanTempTransfer(plugin as any, String(cancelEl.dataset.tempCancel || ""));
            renderTransfers(true);
            return;
        }
        const openEl = target.closest("[data-temp-open]") as HTMLElement | null;
        if (openEl) {
            const view = snapshots.find(t => t.id === String(openEl.dataset.tempOpen || ""));
            if (view) await openLanTempReceiveFolder(view.savedDir);
            return;
        }
    });

    sendBtn.addEventListener("click", async () => {
        if (busy) return;
        if (!selectedTarget) {
            showMessage("请先选择附近设备，或填写连接码连接对端", 3000, "error");
            return;
        }
        if (!pickedPaths.length) {
            showMessage("请先添加要发送的文件或文件夹", 3000, "error");
            return;
        }
        if (!selectedTarget.token) {
            showMessage("目标设备未提供临时传送令牌，请重新选择或使用连接码", 3500, "error");
            return;
        }
        busy = true;
        controller = new AbortController();
        progress = {stage: "scanning", message: "准备发送…", current: 0, total: 0, bytesDone: 0, bytesTotal: 0};
        sendResult = "";
        sendError = "";
        renderSendProgress(true);
        try {
            const res = await lanTempSendPaths(selectedTarget, pickedPaths, {
                message: msgInput.value,
                signal: controller.signal,
                onProgress: (p) => {
                    progress = p;
                    renderSendProgress(true);
                    renderTransfers();
                },
            });
            sendResult = `发送完成：${res.sentFiles.length} 个文件（${fmtSize(res.totalBytes)}）`;
            showMessage(sendResult, 3500, "info");
        } catch (e) {
            const err = e as Error;
            if (err?.name === "AbortError") {
                sendError = "已取消发送";
            } else {
                sendError = `发送失败：${err?.message || err}`;
            }
        } finally {
            busy = false;
            controller = null;
            renderSendProgress(true);
            renderTransfers(true);
        }
    });
    cancelBtn.addEventListener("click", () => {
        if (controller) {
            controller.abort();
            showMessage("正在取消发送…", 2000, "info");
        }
    });

    q<HTMLButtonElement>("#syfe-lantemp-close").addEventListener("click", () => {
        if (controller) controller.abort();
        cleanup();
        dialog.destroy();
    });

    renderPaths();
    syncReceiveControls();
    setTab(activeTab);
    timer = window.setInterval(() => {
        if (closed) return;
        if (!document.body.contains(dialog.element) && !dialog.element.isConnected) {
            cleanup();
            return;
        }
        syncReceiveControls();
        if (activeTab === "send") {
            renderPeers();
            renderSendProgress();
        } else {
            renderTransfers();
        }
        void startedAt;
    }, 800);
    return dialog;
}