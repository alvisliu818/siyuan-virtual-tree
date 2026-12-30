// 「连接方式」管理对话框:一条链路 = 一组(电脑端 + 手机端),可增删、改名、切换。
//
// 交互刻意做轻:列表点一下即切换(记住选择),名称支持双击改名,
// 自动命名开着时名字随地址变化,手动改名后固定在手动值。
import {Dialog, showMessage as siyuanShowMessage} from "siyuan";
import {
    LanLink,
    LanLinkRole,
    LanLinksStore,
    addLink,
    autoLinkName,
    buildLinkTicket,
    buildLanLinkRemoteGuiUrl,
    localLanIPv4,
    lanCompressionLabel,
    normalizeLanGroupName,
    normalizeLanCompression,
    normalizeLanLinkIgnoredFolders,
    normalizeLanLinkRateLimit,
    normalizeLanLinkRemoteGuiPort,
    normalizeLanLinkRequestLimitKiB,
    lanUntrustedLinkViolations,
    parseLinkTicket,
    parseLanLinks,
    removeLink,
    saveLanLinks,
} from "../utils/lan-links";
import {openExternalUrl} from "../utils/link-mount";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {normalizeLanAllowedNetworkRules} from "../api/lan-sync-discovery";

export interface ILanLinksHost {
    config: any;
    /** 切换链路后重启服务端/隧道(由插件实现) */
    applyLanLinkChange?: () => Promise<void> | void;
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function groupLinks(store: LanLinksStore): Array<{pairId: string; links: LanLink[]}> {
    const map = new Map<string, LanLink[]>();
    for (const link of store.links) {
        const key = link.pairId || link.id;
        const list = map.get(key) || [];
        list.push(link);
        map.set(key, list);
    }
    return [...map.entries()].map(([pairId, links]) => ({pairId, links}));
}

function renderRateForm(link: LanLink): string {
    const reqValue = link.maxRequestKiB === undefined ? "" : String(link.maxRequestKiB);
    const guiPortValue = link.remoteGuiPort ? String(link.remoteGuiPort) : "";
    const comp = normalizeLanCompression(link.compression) || "";
    const reqField = link.role === "server"
        ? `<input class="b3-text-field" data-rf="maxRequestKiB" type="number" min="-1" max="1048576" step="1" placeholder="最大入站请求预算 KiB（空/0=默认 32768；-1=不限）" value="${esc(reqValue)}" title="参考 DeviceConfiguration.MaxRequestKiB：本端作为服务端时，对使用该配对链路接入的请求限制并发读取数据量；留空/0 使用默认 32768 KiB，-1 不限" />`
        : `<div class="syfe-lanlinks__condtitle" style="margin:0;">最大入站请求预算（MaxRequestKiB）由对端电脑端的连接方式设置；本端作为接入端时发送配对标识，对端据此应用设备级预算</div>`;
    return `<div class="syfe-lanlinks__condform" data-rate-form="${esc(link.id)}">
        <div class="syfe-lanlinks__condtitle">设备级收发限速（参考 DeviceConfiguration.MaxSendKbps / MaxRecvKbps）：只约束使用该连接方式的任务流量，与任务/全局收发限速叠加时取更严格者；留空或 0 = 不限</div>
        <div class="syfe-lanlinks__condrow">
            <input class="b3-text-field" data-rf="maxSend" type="number" min="0" max="1000000" step="1" placeholder="发送限速 KB/s（0=不限）" value="${link.maxSendKbps ? esc(String(link.maxSendKbps)) : ""}" />
            <input class="b3-text-field" data-rf="maxRecv" type="number" min="0" max="1000000" step="1" placeholder="接收限速 KB/s（0=不限）" value="${link.maxRecvKbps ? esc(String(link.maxRecvKbps)) : ""}" />
        </div>
        <div class="syfe-lanlinks__condtitle">设备级传输压缩（参考 DeviceConfiguration.Compression）：只影响经本连接方式发送给对端的同步请求与对端响应；metadata 仅压缩清单/状态等元数据，always 同时压缩文件内容；对端需为支持压缩的版本</div>
        <div class="syfe-lanlinks__condrow">
            <select class="b3-select" data-rf="compression" title="参考 DeviceConfiguration.Compression：设备级发送压缩">
                <option value=""${comp === "" ? " selected" : ""}>跟随默认（关闭，兼容旧版）</option>
                <option value="never"${comp === "never" ? " selected" : ""}>关闭（never）</option>
                <option value="metadata"${comp === "metadata" ? " selected" : ""}>仅元数据（metadata）</option>
                <option value="always"${comp === "always" ? " selected" : ""}>全部数据（always）</option>
            </select>
        </div>
        <div class="syfe-lanlinks__condrow">${reqField}</div>
        <div class="syfe-lanlinks__condtitle">对端网页互传端口（参考 DeviceConfiguration.RemoteGUIPort）：用本连接方式 URL 的主机地址 + 此端口打开对方「网页互传」页；对端需已开启网页互传，留空或 0 = 未设置</div>
        <div class="syfe-lanlinks__condrow">
            <input class="b3-text-field" data-rf="remoteGuiPort" type="number" min="0" max="65535" step="1" placeholder="对端网页互传端口（1~65535，空/0=未设置）" value="${esc(guiPortValue)}" title="参考 DeviceConfiguration.RemoteGUIPort：连接方式 URL 指向的主机上，网页互传服务监听的端口；设置后列表出现「网页互传」按钮，可直接打开该主机的网页互传页上传/下载文件" />
        </div>
        <div class="syfe-lanlinks__condactions">
            <button class="b3-button b3-button--outline" data-rate-save="${esc(link.id)}">保存限速</button>
            <button class="b3-button b3-button--text" data-rate-cancel="${esc(link.id)}">取消</button>
        </div>
    </div>`;
}

function renderCondForm(link: LanLink): string {
    const c = link.conditions || {};
    const power = c.powerSource || "any";
    return `<div class="syfe-lanlinks__condform" data-cond-form="${esc(link.id)}">
        <div class="syfe-lanlinks__condtitle">设备级自定义同步条件（对应安卓端设备条件）：只约束使用该链路的自动/实时同步，手动「立即同步」仍可运行</div>
        <div class="syfe-lanlinks__condrow">
            <label class="syfe-lanlinks__condcheck"><input type="checkbox" data-cf="enabled"${c.enabled === true ? " checked" : ""} /> 启用</label>
            <label class="syfe-lanlinks__condcheck"><input type="checkbox" data-cf="wifiOnly"${c.syncWifiOnly === true ? " checked" : ""} /> 仅 Wi‑Fi/有线</label>
            <label class="syfe-lanlinks__condcheck"><input type="checkbox" data-cf="allowMobile"${c.syncAllowMobileData === false ? "" : " checked"} /> 允许移动数据</label>
            <label class="syfe-lanlinks__condcheck"><input type="checkbox" data-cf="allowMetered"${c.syncAllowMeteredWifi === false ? "" : " checked"} /> 允许计费 Wi‑Fi</label>
            <label class="syfe-lanlinks__condcheck"><input type="checkbox" data-cf="allowRoaming"${c.syncAllowRoaming === false ? "" : " checked"} /> 允许漫游</label>
        </div>
        <div class="syfe-lanlinks__condrow">
            <select class="b3-select" data-cf="power">
                <option value="any"${power === "any" ? " selected" : ""}>电源条件：不限</option>
                <option value="charger"${power === "charger" ? " selected" : ""}>仅充电时自动同步</option>
                <option value="battery"${power === "battery" ? " selected" : ""}>仅电池供电时自动同步</option>
            </select>
            <input class="b3-text-field" data-cf="minBattery" type="number" min="0" max="100" step="1" placeholder="最低电量 %（0=关闭）" title="最低电量门槛：0=关闭；仅电池供电且电量低于设定值时阻止自动/实时同步，充电时不限制" value="${c.minBatteryPct ? esc(String(c.minBatteryPct)) : ""}" />
            <input class="b3-text-field" data-cf="whitelist" placeholder="Wi‑Fi 白名单（逗号/换行分隔；空=不限）" value="${esc(String(c.syncWifiWhitelist || ""))}" />
        </div>
        <div class="syfe-lanlinks__condactions">
            <button class="b3-button b3-button--outline" data-cond-save="${esc(link.id)}">保存条件</button>
            <button class="b3-button b3-button--text" data-cond-cancel="${esc(link.id)}">取消</button>
        </div>
    </div>`;
}

/** 0.6.963：连接方式弹窗存活且已挂载时允许异步界面写回。 */
export function lanLinksUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.963：连接方式弹窗保存等异步操作后的提示仅在存活时显示。 */
export function lanLinksFeedbackAction(alive: boolean, message: string, level: "info" | "error" = "info"): {applyUi: boolean; message: string | null; level: "info" | "error" | null} {
    if (alive !== true) return {applyUi: false, message: null, level: null};
    return {applyUi: true, message, level};
}

/** 0.6.963：复制连接串结果提示仅在弹窗存活时显示。 */
export function lanLinksCopyFeedbackAction(alive: boolean, ok: boolean, detail = ""): {applyUi: boolean; message: string | null; level: "info" | "error" | null} {
    if (alive !== true) return {applyUi: false, message: null, level: null};
    return ok === true
        ? {applyUi: true, message: "连接串已复制,粘到对端「导入」即可同组", level: "info"}
        : {applyUi: true, message: `复制失败: ${detail}`, level: "error"};
}

/** 0.6.963：连接方式弹窗销毁清理与底层销毁仅在首次调用时执行。 */
export function lanLinksDestroyAction(closed: boolean): {cleanup: boolean; destroy: boolean} {
    const run = closed !== true;
    return {cleanup: run, destroy: run};
}

/** 测试用：0.6.963 连接方式弹窗生命周期与保存/复制异步提示门控（8 项）。 */
export function lanLinksDialogLifecycle0963ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const feedbackOk = lanLinksFeedbackAction(true, "已保存", "info");
    const feedbackClosed = lanLinksFeedbackAction(false, "已保存", "error");
    const copyOk = lanLinksCopyFeedbackAction(true, true);
    const copyErr = lanLinksCopyFeedbackAction(true, false, "denied");
    const copyClosedOk = lanLinksCopyFeedbackAction(false, true);
    const copyClosedErr = lanLinksCopyFeedbackAction(false, false, "denied");
    const firstDestroy = lanLinksDestroyAction(false);
    const secondDestroy = lanLinksDestroyAction(true);
    const checks = [
        {name: "连接方式弹窗存活挂载时允许界面写回", pass: lanLinksUiApplies(true) === true && lanLinksUiApplies(false) === false},
        {name: "连接方式弹窗关闭后渲染跳过", pass: lanLinksUiApplies(false) === false},
        {name: "连接方式保存后存活提示保留级别与文本", pass: feedbackOk.applyUi === true && feedbackOk.message === "已保存" && feedbackOk.level === "info"},
        {name: "连接方式保存后关闭静默", pass: feedbackClosed.applyUi === false && feedbackClosed.message === null && feedbackClosed.level === null},
        {name: "连接方式复制成功存活提示信息", pass: copyOk.applyUi === true && copyOk.level === "info" && copyOk.message === "连接串已复制,粘到对端「导入」即可同组"},
        {name: "连接方式复制失败存活提示错误", pass: copyErr.applyUi === true && copyErr.level === "error" && copyErr.message === "复制失败: denied"},
        {name: "连接方式复制关闭后成功失败均静默", pass: copyClosedOk.applyUi === false && copyClosedOk.message === null && copyClosedErr.applyUi === false && copyClosedErr.message === null},
        {name: "连接方式销毁清理幂等且仅首次销毁", pass: firstDestroy.cleanup === true && firstDestroy.destroy === true && secondDestroy.cleanup === false && secondDestroy.destroy === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanLinksDialog(plugin: ILanLinksHost): Dialog {
    const store = () => parseLanLinks(plugin.config?.lanLinks);
    const configTasks = (): any[] => {
        try {
            const raw = plugin.config?.lanSyncTasks;
            const parsed = typeof raw === "string" ? JSON.parse(raw || "[]") : raw;
            return Array.isArray(parsed) ? parsed : [];
        } catch {
            return [];
        }
    };
    const untrustedConflictMessage = (store: LanLinksStore): string => {
        const conflicts = lanUntrustedLinkViolations(plugin.config, store, configTasks());
        if (!conflicts.length) return "";
        const names = conflicts.slice(0, 3).map(c => c.taskName).join("、")
            + (conflicts.length > 3 ? ` 等 ${conflicts.length} 个任务` : "");
        return `以下任务未启用加密发送或接收端加密，不能将连接方式设为不受信任设备：${names}`;
    };
    const save = async (next: LanLinksStore, restart = true): Promise<void> => {
        await saveLanLinks(plugin, next);
        if (restart) await plugin.applyLanLinkChange?.();
    };

    const dialog = new Dialog({
        title: "连接方式",
        width: "640px",
        height: "620px",
        content: `<div class="b3-dialog__content syfe-lanlinks">
            <div class="syfe-lanlinks__tip">同一条链路在两端各存一份,靠「配对码」成组;点一行即切换并记住。</div>
            <div class="syfe-lanlinks__list"></div>
            <div class="syfe-lanlinks__add">
                <div class="syfe-lanlinks__addtitle">新增连接方式</div>
                <div class="syfe-lanlinks__form">
                    <select class="b3-select" data-field="role">
                        <option value="agent">本机接入对端(手机/另一台电脑)</option>
                        <option value="server">本机作为服务端(桌面端)</option>
                    </select>
                    <input class="b3-text-field" data-field="url" placeholder="http://192.168.86.58:39199" />
                    <input class="b3-text-field" data-field="token" placeholder="同步令牌(两端相同 = 自动同组)" />
                    <input class="b3-text-field" data-field="port" placeholder="监听端口(服务端用,默认 39199)" />
                    <input class="b3-text-field" data-field="device" placeholder="设备名(接入端用,如 我的手机)" />
                    <input class="b3-text-field" data-field="group" placeholder="分组标签(可选,如 手机/办公室；参考 DeviceConfiguration.Group)" />
                    <input class="b3-text-field" data-field="maxSend" type="number" min="0" max="1000000" step="1" placeholder="发送限速 KB/s(可选,0=不限)" />
                    <input class="b3-text-field" data-field="maxRecv" type="number" min="0" max="1000000" step="1" placeholder="接收限速 KB/s(可选,0=不限)" />
                    <input class="b3-text-field" data-field="maxRequest" type="number" min="-1" max="1048576" step="1" placeholder="最大入站请求预算 KiB(服务端用；空/0=默认32768，-1=不限)" />
                    <input class="b3-text-field" data-field="remoteGuiPort" type="number" min="0" max="65535" step="1" placeholder="对端网页互传端口(可选,1~65535；参考 RemoteGUIPort)" />
                    <select class="b3-select" data-field="compression" title="设备级传输压缩（参考 DeviceConfiguration.Compression）">
                        <option value="">传输压缩：默认关闭（兼容旧版）</option>
                        <option value="never">关闭（never）</option>
                        <option value="metadata">仅元数据（metadata）</option>
                        <option value="always">全部数据（always）</option>
                    </select>
                    <input class="b3-text-field" data-field="allowedNetworks" placeholder="允许网络 CIDR(可选,逗号分隔,! 开头拒绝,如 192.168.0.0/16,!192.168.1.0/24)" title="参考 DeviceConfiguration.AllowedNetworks：设备级允许网络，CIDR/IP 逗号或空白分隔，! 开头为拒绝规则，按顺序首个命中生效；留空不限制。入站按来源 IP、出站按对端地址校验" />
                    <input class="b3-text-field" data-field="ignoredFolders" placeholder="忽略共享目录 rootId(可选,逗号分隔；参考 DeviceConfiguration.IgnoredFolders)" title="参考 DeviceConfiguration.IgnoredFolders：已认证对端请求这些共享根 rootId 时，不自动接受、也不记入待确认访问；留空不忽略" />
                    <label class="syfe-lanlinks__auto" title="参考 DeviceConfiguration.AutoAcceptFolders：已认证对端请求本机不存在的共享目录时，自动在默认接收目录建立共享根并接受访问；不受信任设备不可开启"><input type="checkbox" data-field="autoAcceptFolders" /> 自动接受共享目录</label>
                    <label class="syfe-lanlinks__auto" title="参考 DeviceConfiguration.Introducer：已认证对端同步 ping 时返回本机其他电脑端连接方式，由对端自动引入/更新/移除；不受信任设备不可设为引入者"><input type="checkbox" data-field="introducer" /> 引入者设备</label>
                    <label class="syfe-lanlinks__auto" title="参考 DeviceConfiguration.SkipIntroductionRemovals：保留引入设备（引入者返回清单不再包含某设备时，保留此前自动引入的链路而不是移除）"><input type="checkbox" data-field="skipIntroductionRemovals" /> 保留引入设备</label>
                    <label class="syfe-lanlinks__auto"><input type="checkbox" data-field="autoName" checked /> 自动命名</label>
                    <label class="syfe-lanlinks__auto" title="参考 DeviceConfiguration.Untrusted：勾选后该连接方式视为不受信任设备，匹配任务必须勾选「接收端加密目录」或填写加密密码并选择「仅推送」"><input type="checkbox" data-field="untrusted" /> 不受信任设备（仅允许加密发送或接收端加密目录）</label>
                    <button class="b3-button b3-button--outline" data-action="add">添加</button>
                </div>
                <div class="syfe-lanlinks__import">
                    <input class="b3-text-field" data-field="ticket" placeholder="粘贴对端的连接串(自动补齐地址/端口/令牌并同组)" />
                    <button class="b3-button b3-button--text" data-action="import">导入</button>
                </div>
            </div>
        </div>`,
    });

    const root = dialog.element;
    const listEl = root.querySelector(".syfe-lanlinks__list") as HTMLElement;
    let editingCondId = "";
    let editingRateId = "";
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        const action = lanLinksDestroyAction(closed);
        if (!action.cleanup) return;
        closed = true;
        if (action.destroy) originalDestroy();
    };
    const showMessage = (message: string, timeout = 2500, level: "info" | "error" = "info"): void => {
        const feedback = lanLinksFeedbackAction(alive(), message, level);
        if (feedback.applyUi && feedback.message !== null) siyuanShowMessage(feedback.message, timeout, feedback.level || "info");
    };
    const field = (name: string): HTMLInputElement => root.querySelector(`[data-field="${name}"]`) as HTMLInputElement;

    const render = (): void => {
        if (!lanLinksUiApplies(alive())) return;
        const current = store();
        const groups = groupLinks(current);
        if (!groups.length) {
            editingCondId = "";
            editingRateId = "";
            listEl.innerHTML = `<div class="syfe-lanlinks__empty">还没有连接方式,在下面新增一条,或从对端粘贴连接串导入</div>`;
            return;
        }
        if (editingCondId && !current.links.some(l => l.id === editingCondId)) editingCondId = "";
        if (editingRateId && !current.links.some(l => l.id === editingRateId)) editingRateId = "";
        listEl.innerHTML = groups.map(g => {
            const isPair = g.links.length > 1;
            const rows = g.links.map(link => {
                const active = link.id === current.activeId;
                const roleLabel = link.role === "server" ? "电脑端" : "手机端";
                const target = link.role === "server"
                    ? (link.url || `端口 ${link.port || 39199}`)
                    : (link.url || "未填地址");
                const lastOk = link.lastOkAt ? new Date(link.lastOkAt).toLocaleString() : "从未连上";
                const paused = link.paused === true;
                const untrusted = link.untrusted === true;
                const allowedNets = Array.isArray(link.allowedNetworks) ? link.allowedNetworks : [];
                const hasAllowed = allowedNets.length > 0;
                const autoAccept = link.autoAcceptFolders === true && !untrusted;
                const ignoredFolders = Array.isArray(link.ignoredFolders) ? link.ignoredFolders : [];
                const hasIgnored = ignoredFolders.length > 0;
                const introducerOn = link.introducer === true && !untrusted;
                const skipIntroOn = link.skipIntroductionRemovals === true && !untrusted;
                const introducedBy = String(link.introducedBy || "").trim();
                const introducedParent = introducedBy ? current.links.find(l => l.id === introducedBy) : undefined;
                const condOn = link.role === "agent" && link.conditions?.enabled === true;
                const condBtn = link.role === "agent"
                    ? `<button class="b3-button b3-button--text" data-cond="${esc(link.id)}" title="设备级自定义同步条件（参考安卓端 PREF_OBJECT_PREFIX_DEVICE）：仅约束使用该链路的自动/实时同步，手动「立即同步」仍可运行">条件${condOn ? "·开" : ""}</button>`
                    : "";
                const condForm = editingCondId === link.id ? renderCondForm(link) : "";
                const hasRate = !!(link.maxSendKbps || link.maxRecvKbps);
                const hasReq = typeof link.maxRequestKiB === "number";
                const hasComp = link.compression === "metadata" || link.compression === "always" || link.compression === "never";
                const hasGuiPort = !!link.remoteGuiPort;
                const guiUrl = buildLanLinkRemoteGuiUrl(link);
                const reqLabel = link.maxRequestKiB === -1 ? "不限" : (link.maxRequestKiB ? String(link.maxRequestKiB) : "默认 32768");
                const rateForm = editingRateId === link.id ? renderRateForm(link) : "";
                const rateTitle = `设备级收发限速（参考 DeviceConfiguration.MaxSendKbps/MaxRecvKbps）：当前${hasRate ? `发送 ${link.maxSendKbps || "不限"} / 接收 ${link.maxRecvKbps || "不限"} KB/s` : "不限"}；与任务/全局限速叠加时取更严格者；传输压缩 ${lanCompressionLabel(link.compression)}（DeviceConfiguration.Compression）${link.role === "server" ? `；最大入站请求预算(MaxRequestKiB) ${reqLabel} KiB` : ""}${hasGuiPort ? `；对端网页互传端口(RemoteGUIPort) ${link.remoteGuiPort}` : ""}`;
                return `<div class="syfe-lanlinks__row${active ? " syfe-lanlinks__row--on" : ""}${paused ? " syfe-lanlinks__row--paused" : ""}" data-id="${esc(link.id)}">
                    <span class="syfe-lanlinks__role syfe-lanlinks__role--${link.role}">${roleLabel}</span>
                    <span class="syfe-lanlinks__namewrap">
                        <span class="syfe-lanlinks__name" data-rename="${esc(link.id)}" title="双击改名">${esc(link.name || autoLinkName(link))}</span>
                        <span class="syfe-lanlinks__groupchip${link.group ? "" : " syfe-lanlinks__groupchip--empty"}" data-group-edit="${esc(link.id)}" title="点击设置设备分组（参考 DeviceConfiguration.Group）">${link.group ? `分组 ${esc(link.group)}` : "+ 分组"}</span>
                        <span class="syfe-lanlinks__untrusted syfe-lanlinks__netchip${hasAllowed ? "" : " syfe-lanlinks__untrusted--off"}" data-allowed-edit="${esc(link.id)}" title="点击设置设备级允许网络（参考 DeviceConfiguration.AllowedNetworks）：CIDR/IP 逗号分隔，! 开头拒绝，按顺序首个命中生效；留空不限制">${hasAllowed ? `允许网络 ${allowedNets.length} 条` : "+ 允许网络"}</span>
                        <span class="syfe-lanlinks__untrusted syfe-lanlinks__netchip${autoAccept ? "" : " syfe-lanlinks__untrusted--off"}" data-autoaccept-toggle="${esc(link.id)}" title="点击切换设备级自动接受共享目录（参考 DeviceConfiguration.AutoAcceptFolders）：入站未知共享目录时自动在默认接收目录建立共享根；不受信任设备不可开启">${autoAccept ? "自动接受共享目录" : "+ 自动接受"}</span>
                        <span class="syfe-lanlinks__untrusted syfe-lanlinks__netchip${hasIgnored ? "" : " syfe-lanlinks__untrusted--off"}" data-ignored-edit="${esc(link.id)}" title="点击设置设备级忽略共享目录（参考 DeviceConfiguration.IgnoredFolders）：入站请求这些 rootId 时不自动接受也不记待确认">${hasIgnored ? `忽略目录 ${ignoredFolders.length} 条` : "+ 忽略目录"}</span>
                        <span class="syfe-lanlinks__untrusted syfe-lanlinks__netchip${introducerOn ? "" : " syfe-lanlinks__untrusted--off"}" data-introducer-toggle="${esc(link.id)}" title="点击切换引入者设备（参考 DeviceConfiguration.Introducer）：已认证对端同步 ping 时返回本机其他电脑端连接方式，由对端自动引入/更新/移除；不受信任设备不可开启">${introducerOn ? "引入者设备" : "+ 引入者"}</span>
                        ${introducerOn || skipIntroOn ? `<span class="syfe-lanlinks__untrusted syfe-lanlinks__netchip${skipIntroOn ? "" : " syfe-lanlinks__untrusted--off"}" data-skipintro-toggle="${esc(link.id)}" title="点击切换保留引入设备（参考 DeviceConfiguration.SkipIntroductionRemovals）：引入清单不再列出时保留已引入链路">${skipIntroOn ? "保留引入设备" : "+ 保留引入"}</span>` : ""}
                        ${introducedBy ? `<span class="syfe-lanlinks__untrusted syfe-lanlinks__netchip" data-introduced-chip="${esc(link.id)}" title="参考 DeviceConfiguration.IntroducedBy：由连接方式「${esc(introducedParent?.name || introducedBy)}」自动引入；来源 id ${esc(link.introducedFromId || "")}">由「${esc(introducedParent?.name || "引入者")}」引入</span>` : ""}
                        <span class="syfe-lanlinks__untrusted${untrusted ? "" : " syfe-lanlinks__untrusted--off"}" data-untrusted-toggle="${esc(link.id)}" title="点击切换是否视为不受信任设备（参考 DeviceConfiguration.Untrusted）：不受信任时，匹配任务必须勾选接收端加密目录，或填写加密密码并选择仅推送">${untrusted ? "不受信任·仅加密" : "+ 不受信任"}</span>
                        ${paused ? `<span class="syfe-lanlinks__paused" title="已暂停：使用该连接方式的自动/实时同步会跳过（参考 DeviceConfiguration.Paused）">已暂停</span>` : ""}
                    </span>
                    <span class="syfe-lanlinks__url" title="${esc(link.token ? "令牌已设置" : "未设置令牌")}">${esc(target)}</span>
                    <span class="syfe-lanlinks__meta">${active ? "当前使用" : `最近连通 ${esc(lastOk)}`}${condOn ? " · 设备条件开" : ""}${hasRate ? " · 设备限速开" : ""}${hasReq ? " · 请求预算自定义" : ""}${hasComp ? ` · 设备压缩 ${esc(lanCompressionLabel(link.compression))}` : ""}${untrusted ? " · 不受信任" : ""}${hasAllowed ? " · 允许网络" : ""}${autoAccept ? " · 自动接受共享目录" : ""}${hasIgnored ? " · 忽略共享目录" : ""}${introducerOn ? " · 引入者设备" : ""}${skipIntroOn ? " · 保留引入设备" : ""}${introducedBy ? " · 由引入者自动添加" : ""}${hasGuiPort ? ` · 网页互传端口 ${esc(String(link.remoteGuiPort))}` : ""}</span>
                    <span class="syfe-lanlinks__ops">
                        <button class="b3-button b3-button--text" data-rate="${esc(link.id)}" title="${esc(rateTitle)}">限速${hasRate || hasReq || hasComp ? "·开" : ""}</button>
                        ${condBtn}
                        <button class="b3-button b3-button--text" data-pause="${esc(link.id)}" title="参考 DeviceConfiguration.Paused：暂停后自动/实时同步跳过使用该连接方式的任务，手动同步仍可运行">${paused ? "恢复" : "暂停"}</button>
                        <button class="b3-button b3-button--text" data-use="${esc(link.id)}"${active ? " disabled" : ""}>使用</button>
                        <button class="b3-button b3-button--text" data-auto="${esc(link.id)}">${link.autoName ? "自动" : "手动"}</button>
                        ${guiUrl ? `<button class="b3-button b3-button--text" data-open-gui="${esc(link.id)}" title="打开网页互传页（参考 DeviceConfiguration.RemoteGUIPort）：${esc(guiUrl)}">网页互传</button>` : ""}
                        <button class="b3-button b3-button--text" data-copy="${esc(link.id)}">连接串</button>
                        <button class="b3-button b3-button--text" data-del="${esc(link.id)}">删除</button>
                    </span>
                </div>${condForm}${rateForm}`;
            }).join("");
            return `<div class="syfe-lanlinks__group">
                <div class="syfe-lanlinks__grouphead">配对组 ${esc(g.pairId.slice(-6))}${isPair ? " · 两端已同组" : " · 仅本端"}</div>
                ${rows}
            </div>`;
        }).join("");
    };

    root.addEventListener("click", async (e: MouseEvent) => {
        if (!lanLinksUiApplies(alive())) return;
        const el = e.target as HTMLElement;
        const btn = el.closest("button") as HTMLButtonElement | null;
        const action = btn?.dataset.action;
        const current = store();

        const groupEl = el.closest("[data-group-edit]") as HTMLElement | null;
        if (groupEl) {
            const link = current.links.find(l => l.id === String(groupEl.dataset.groupEdit || ""));
            if (!link) return;
            const next = window.prompt("设备分组（留空 = 不分组；参考 DeviceConfiguration.Group）", link.group || "");
            if (next === null) return;
            link.group = normalizeLanGroupName(next);
            await save(current, false);
            render();
            return;
        }
        const allowedEl = el.closest("[data-allowed-edit]") as HTMLElement | null;
        if (allowedEl) {
            const link = current.links.find(l => l.id === String(allowedEl.dataset.allowedEdit || ""));
            if (!link) return;
            const next = window.prompt("设备级允许网络（参考 DeviceConfiguration.AllowedNetworks）：CIDR/IP 逗号或空白分隔，! 开头拒绝，按顺序首个命中生效；留空 = 不限制", (link.allowedNetworks || []).join(", "));
            if (next === null) return;
            const raw = String(next || "").trim();
            if (!raw) {
                link.allowedNetworks = undefined;
                await save(current, false);
                render();
                showMessage(`已清空设备级允许网络：${link.name || link.id}`, 2500, "info");
                return;
            }
            const nets = normalizeLanAllowedNetworkRules(raw);
            if (!nets.length) {
                showMessage("允许网络格式无效：请输入 CIDR/IP（如 192.168.0.0/16,!192.168.1.0/24），! 开头为拒绝规则", 5000, "error");
                return;
            }
            link.allowedNetworks = nets;
            await save(current, false);
            render();
            showMessage(`已保存设备级允许网络：${link.name || link.id}（${nets.join(", ")}）`, 3200, "info");
            return;
        }
        const ignoredEl = el.closest("[data-ignored-edit]") as HTMLElement | null;
        if (ignoredEl) {
            const link = current.links.find(l => l.id === String(ignoredEl.dataset.ignoredEdit || ""));
            if (!link) return;
            const next = window.prompt("设备级忽略共享目录（参考 DeviceConfiguration.IgnoredFolders）：填写共享根 rootId，逗号或空白分隔；留空 = 不忽略", (link.ignoredFolders || []).join(", "));
            if (next === null) return;
            const raw = String(next || "").trim();
            if (!raw) {
                link.ignoredFolders = undefined;
                await save(current, false);
                render();
                showMessage(`已清空设备级忽略共享目录：${link.name || link.id}`, 2500, "info");
                return;
            }
            const folders = normalizeLanLinkIgnoredFolders(raw);
            if (!folders || !folders.length) {
                showMessage("忽略目录格式无效：请填写共享根 rootId（不能包含 / 或 \\，逗号或空白分隔，最多 128 条）", 5000, "error");
                return;
            }
            link.ignoredFolders = folders;
            await save(current, false);
            render();
            showMessage(`已保存设备级忽略共享目录：${link.name || link.id}（${folders.join(", ")}）`, 3200, "info");
            return;
        }
        const autoAcceptEl = el.closest("[data-autoaccept-toggle]") as HTMLElement | null;
        if (autoAcceptEl) {
            const link = current.links.find(l => l.id === String(autoAcceptEl.dataset.autoacceptToggle || ""));
            if (!link) return;
            if (link.autoAcceptFolders === true) {
                link.autoAcceptFolders = undefined;
                await save(current, false);
                render();
                showMessage(`已关闭设备级自动接受共享目录：${link.name || link.id}`, 2500, "info");
                return;
            }
            if (link.untrusted === true) {
                showMessage("不受信任设备不能开启自动接受共享目录（参考 DeviceConfiguration.AutoAcceptFolders）", 5000, "error");
                return;
            }
            link.autoAcceptFolders = true;
            await save(current, false);
            render();
            showMessage(`已开启设备级自动接受共享目录：${link.name || link.id}（入站未知共享目录将自动建共享根并接受）`, 3200, "info");
            return;
        }
        const skipIntroEl = el.closest("[data-skipintro-toggle]") as HTMLElement | null;
        if (skipIntroEl) {
            const link = current.links.find(l => l.id === String(skipIntroEl.dataset.skipintroToggle || ""));
            if (!link) return;
            if (link.untrusted === true) {
                showMessage("不受信任设备不能保留引入设备（参考 DeviceConfiguration.SkipIntroductionRemovals）", 5000, "error");
                return;
            }
            link.skipIntroductionRemovals = link.skipIntroductionRemovals === true ? undefined : true;
            await save(current, false);
            render();
            showMessage(link.skipIntroductionRemovals ? `已开启保留引入设备：${link.name || link.id}（引入清单不再列出时不移除已引入链路）` : `已关闭保留引入设备：${link.name || link.id}`, 3000, "info");
            return;
        }
        const introducerEl = el.closest("[data-introducer-toggle]") as HTMLElement | null;
        if (introducerEl) {
            const link = current.links.find(l => l.id === String(introducerEl.dataset.introducerToggle || ""));
            if (!link) return;
            if (link.introducer === true) {
                link.introducer = undefined;
                link.skipIntroductionRemovals = undefined;
                await save(current, false);
                render();
                showMessage(`已关闭引入者设备：${link.name || link.id}`, 2500, "info");
                return;
            }
            if (link.untrusted === true) {
                showMessage("不受信任设备不能设为引入者设备（参考 DeviceConfiguration.Introducer）", 5000, "error");
                return;
            }
            link.introducer = true;
            await save(current, false);
            render();
            showMessage(`已设为引入者设备：${link.name || link.id}（已认证对端 ping 时将获得本机其他电脑端连接方式）`, 3200, "info");
            return;
        }
        if (action === "add") {
            const role = (field("role").value === "server" ? "server" : "agent") as LanLinkRole;
            const url = field("url").value.trim();
            const token = field("token").value.trim();
            if (!url && !token) {
                showMessage("至少填地址或令牌", 2500, "error");
                return;
            }
            const allowedRaw = field("allowedNetworks").value;
            const allowedNets = normalizeLanAllowedNetworkRules(allowedRaw);
            if (allowedRaw.trim() && !allowedNets.length) {
                showMessage("允许网络格式无效：请输入 CIDR/IP（如 192.168.0.0/16,!192.168.1.0/24），! 开头为拒绝规则", 5000, "error");
                return;
            }
            const ignoredRaw = field("ignoredFolders").value;
            const ignoredFolders = normalizeLanLinkIgnoredFolders(ignoredRaw);
            if (ignoredRaw.trim() && !ignoredFolders?.length) {
                showMessage("忽略目录格式无效：请填写共享根 rootId（不能包含 / 或 \\，逗号或空白分隔，最多 128 条）", 5000, "error");
                return;
            }
            const prevActiveId = current.activeId;
            const link = addLink(current, role, {
                url, token,
                port: Number(field("port").value) || undefined,
                deviceName: field("device").value.trim(),
                group: field("group").value,
                maxSendKbps: normalizeLanLinkRateLimit(field("maxSend").value),
                maxRecvKbps: normalizeLanLinkRateLimit(field("maxRecv").value),
                maxRequestKiB: normalizeLanLinkRequestLimitKiB(field("maxRequest").value),
                remoteGuiPort: normalizeLanLinkRemoteGuiPort(field("remoteGuiPort").value),
                compression: normalizeLanCompression(field("compression").value),
                allowedNetworks: allowedNets,
                autoAcceptFolders: field("autoAcceptFolders").checked || undefined,
                ignoredFolders,
                introducer: field("introducer").checked || undefined,
                skipIntroductionRemovals: field("skipIntroductionRemovals").checked || undefined,
                untrusted: field("untrusted").checked || undefined,
                autoName: field("autoName").checked,
            });
            if (!current.activeId) current.activeId = link.id;
            if (link.untrusted) {
                const conflict = untrustedConflictMessage(current);
                if (conflict) {
                    removeLink(current, link.id);
                    current.activeId = prevActiveId;
                    showMessage(conflict, 5000, "error");
                    render();
                    return;
                }
            }
            await save(current);
            render();
            showMessage(`已添加:${link.name}`, 2500, "info");
            return;
        }
        if (action === "import") {
            const ticket = parseLinkTicket(field("ticket").value);
            if (!ticket) {
                showMessage("连接串格式不对(应是对端「连接串」按钮复制的内容)", 3000, "error");
                return;
            }
            const link = addLink(current, "agent", {
                ...ticket,
                url: ticket.url || "",
                autoName: field("autoName").checked,
            });
            current.activeId = link.id;
            await save(current);
            render();
            showMessage(`已导入并切换:${link.name}`, 3000, "info");
            return;
        }
        const rateToggle = el.closest("[data-rate]") as HTMLElement | null;
        if (rateToggle) {
            const id = String(rateToggle.dataset.rate || "");
            editingRateId = editingRateId === id ? "" : id;
            render();
            return;
        }
        const rateCancel = el.closest("[data-rate-cancel]") as HTMLElement | null;
        if (rateCancel) {
            editingRateId = "";
            render();
            return;
        }
        const rateSave = el.closest("[data-rate-save]") as HTMLElement | null;
        if (rateSave) {
            const id = String(rateSave.dataset.rateSave || "");
            const link = current.links.find(l => l.id === id);
            const form = rateSave.closest("[data-rate-form]") as HTMLElement | null;
            if (!link || !form) return;
            const rf = (name: string): HTMLInputElement => form.querySelector(`[data-rf="${name}"]`) as HTMLInputElement;
            link.maxSendKbps = normalizeLanLinkRateLimit(rf("maxSend").value);
            link.maxRecvKbps = normalizeLanLinkRateLimit(rf("maxRecv").value);
            const reqInput = form.querySelector('[data-rf="maxRequestKiB"]') as HTMLInputElement | null;
            if (reqInput) link.maxRequestKiB = normalizeLanLinkRequestLimitKiB(reqInput.value);
            const compInput = form.querySelector('[data-rf="compression"]') as HTMLSelectElement | null;
            if (compInput) link.compression = normalizeLanCompression(compInput.value);
            const guiPortInput = form.querySelector('[data-rf="remoteGuiPort"]') as HTMLInputElement | null;
            if (guiPortInput) link.remoteGuiPort = normalizeLanLinkRemoteGuiPort(guiPortInput.value);
            await save(current, false);
            editingRateId = "";
            render();
            const reqSummary = link.role === "server" ? `；入站请求预算 ${link.maxRequestKiB === -1 ? "不限" : (link.maxRequestKiB || "默认 32768")} KiB` : "";
            const guiSummary = link.remoteGuiPort ? `；对端网页互传端口 ${link.remoteGuiPort}` : "";
            showMessage(link.maxSendKbps || link.maxRecvKbps || link.maxRequestKiB !== undefined || link.compression !== undefined || link.remoteGuiPort !== undefined
                ? `已保存设备设置：发送 ${link.maxSendKbps || "不限"} / 接收 ${link.maxRecvKbps || "不限"} KB/s；压缩 ${lanCompressionLabel(link.compression)}${reqSummary}${guiSummary}`
                : "已清空设备设置（不限速、压缩关闭）", 2800, "info");
            return;
        }
        const condToggle = el.closest("[data-cond]") as HTMLElement | null;
        if (condToggle) {
            const id = String(condToggle.dataset.cond || "");
            editingCondId = editingCondId === id ? "" : id;
            render();
            return;
        }
        const condCancel = el.closest("[data-cond-cancel]") as HTMLElement | null;
        if (condCancel) {
            editingCondId = "";
            render();
            return;
        }
        const condSave = el.closest("[data-cond-save]") as HTMLElement | null;
        if (condSave) {
            const id = String(condSave.dataset.condSave || "");
            const link = current.links.find(l => l.id === id);
            const form = condSave.closest("[data-cond-form]") as HTMLElement | null;
            if (!link || !form) return;
            const cf = (name: string): HTMLInputElement | HTMLSelectElement =>
                form.querySelector(`[data-cf="${name}"]`) as HTMLInputElement | HTMLSelectElement;
            const minRaw = Number(cf("minBattery").value);
            const minBatteryPct = Number.isFinite(minRaw) && minRaw > 0 ? Math.min(100, Math.floor(minRaw)) : undefined;
            const power = String(cf("power").value || "any");
            link.conditions = {
                enabled: (cf("enabled") as HTMLInputElement).checked,
                syncWifiOnly: (cf("wifiOnly") as HTMLInputElement).checked || undefined,
                syncAllowMobileData: (cf("allowMobile") as HTMLInputElement).checked ? undefined : false,
                syncAllowMeteredWifi: (cf("allowMetered") as HTMLInputElement).checked ? undefined : false,
                syncAllowRoaming: (cf("allowRoaming") as HTMLInputElement).checked ? undefined : false,
                powerSource: power === "charger" || power === "battery" ? power : "any",
                minBatteryPct,
                syncWifiWhitelist: String(cf("whitelist").value || "").trim() || undefined,
            };
            await save(current, false);
            editingCondId = "";
            render();
            showMessage(link.conditions.enabled ? "设备级同步条件已开启" : "设备级同步条件已保存（未启用）", 2500, "info");
            return;
        }
        const untrustedEl = el.closest("[data-untrusted-toggle]") as HTMLElement | null;
        if (untrustedEl) {
            const link = current.links.find(l => l.id === String(untrustedEl.dataset.untrustedToggle || ""));
            if (!link) return;
            if (link.untrusted !== true) {
                const hadAutoAccept = link.autoAcceptFolders === true;
                const hadIntroducer = link.introducer === true;
                link.untrusted = true;
                const conflict = untrustedConflictMessage(current);
                if (conflict) {
                    link.untrusted = undefined;
                    showMessage(conflict, 5000, "error");
                    return;
                }
                if (hadAutoAccept) link.autoAcceptFolders = undefined;
                if (hadIntroducer) {
                    link.introducer = undefined;
                    link.skipIntroductionRemovals = undefined;
                }
                await save(current, false);
                render();
                showMessage(`已设为不受信任设备：${link.name || link.id}（仅允许接收端加密目录或仅推送+加密密码任务）${hadAutoAccept ? "；已自动关闭自动接受共享目录" : ""}${hadIntroducer ? "；已自动关闭引入者设备" : ""}`, 3200, "info");
                return;
            }
            link.untrusted = undefined;
            await save(current, false);
            render();
            showMessage(`已取消不受信任标记：${link.name || link.id}`, 2500, "info");
            return;
        }
        const pauseEl = el.closest("[data-pause]") as HTMLElement | null;
        if (pauseEl) {
            const link = current.links.find(l => l.id === String(pauseEl.dataset.pause || ""));
            if (!link) return;
            link.paused = link.paused === true ? undefined : true;
            await save(current, false);
            render();
            showMessage(link.paused ? `已暂停连接方式：${link.name || link.id}` : `已恢复连接方式：${link.name || link.id}`, 2500, "info");
            return;
        }
        const useEl = el.closest("[data-use]") as HTMLElement | null;
        if (useEl) {
            const id = String(useEl.dataset.use || "");
            current.activeId = id;
            await save(current);
            render();
            return;
        }
        const autoEl = el.closest("[data-auto]") as HTMLElement | null;
        if (autoEl) {
            const link = current.links.find(l => l.id === String(autoEl.dataset.auto || ""));
            if (!link) return;
            link.autoName = !link.autoName;
            // 切回自动时立刻按地址重算一次名字
            if (link.autoName) link.name = autoLinkName(link);
            await save(current, false);
            render();
            return;
        }
        const openGuiEl = el.closest("[data-open-gui]") as HTMLElement | null;
        if (openGuiEl) {
            const link = current.links.find(l => l.id === String(openGuiEl.dataset.openGui || ""));
            if (!link) return;
            const url = buildLanLinkRemoteGuiUrl(link);
            if (!url) {
                showMessage("无法打开网页互传：当前连接方式缺少有效的 http/https 地址，或未设置对端网页互传端口", 4000, "error");
                return;
            }
            openExternalUrl(url);
            return;
        }
        const copyEl = el.closest("[data-copy]") as HTMLElement | null;
        if (copyEl) {
            const link = current.links.find(l => l.id === String(copyEl.dataset.copy || ""));
            if (!link) return;
            const text = buildLinkTicket(link);
            try {
                await navigator.clipboard.writeText(text);
                const feedback = lanLinksCopyFeedbackAction(alive(), true);
                if (feedback.applyUi && feedback.message !== null) siyuanShowMessage(feedback.message, 3000, feedback.level || "info");
            } catch (err) {
                const feedback = lanLinksCopyFeedbackAction(alive(), false, String((err as Error)?.message || err));
                if (feedback.applyUi && feedback.message !== null) siyuanShowMessage(feedback.message, 3000, feedback.level || "error");
            }
            return;
        }
        const delEl = el.closest("[data-del]") as HTMLElement | null;
        if (delEl) {
            const id = String(delEl.dataset.del || "");
            const link = current.links.find(l => l.id === id);
            if (!link) return;
            removeLink(current, id);
            await save(current);
            render();
            showMessage(`已删除:${link.name}`, 2500, "info");
            return;
        }
    });

    // 双击名称改名:改为手动命名,空值则回到自动命名
    root.addEventListener("dblclick", async (e: MouseEvent) => {
        if (!lanLinksUiApplies(alive())) return;
        const el = (e.target as HTMLElement).closest("[data-rename]") as HTMLElement | null;
        if (!el) return;
        const current = store();
        const link = current.links.find(l => l.id === String(el.dataset.rename || ""));
        if (!link) return;
        const next = window.prompt("连接方式名称(留空 = 自动命名)", link.name || autoLinkName(link));
        if (next === null) return;
        const name = next.trim();
        if (!name) {
            link.autoName = true;
            link.name = autoLinkName(link);
        } else {
            link.autoName = false;
            link.name = name;
        }
        await save(current, false);
        render();
    });

    // 服务端链路给个地址提示:本机网卡地址可直接点选填入
    const urlInput = field("url");
    const ips = localLanIPv4();
    if (ips.length) {
        const tip = document.createElement("div");
        tip.className = "syfe-lanlinks__ips";
        tip.innerHTML = `本机地址:${ips.map(ip => `<span class="syfe-lanlinks__ip" data-ip="${esc(ip)}">${esc(ip)}</span>`).join("")}`;
        listEl.parentElement?.insertBefore(tip, listEl);
        tip.addEventListener("click", (e) => {
            const ip = (e.target as HTMLElement).dataset.ip;
            if (!ip) return;
            const port = field("port").value.trim() || String(plugin.config?.lanSyncPort || 39199);
            urlInput.value = `http://${ip}:${port}`;
        });
    }

    render();
    return attachDialogHost(plugin, dialog, "lanLinks", "连接方式");
}