// 设备发现记录（参考 LocalSend discovery/store.rs、device_details_page.dart 与 verify_page.dart）：
// 展示每台发现过的设备的通道状态（出站可达/未测试/失败、入站时间）、最近 100 条观察日志，
// 支持收藏/取消收藏、复制日志，以及把本机与对端证书指纹按字典序排序拼接后的联合身份验证
// （16 个 Material 图标网格 / 128 位文本指纹两种模式，与 LocalSend VerifyPage 一致）。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    clearLanDeviceDiscoveryLogs,
    computeLanDiscoveryReachability,
    getLanDeviceBestChannel,
    getLanDeviceDiscoveryRecord,
    getLocalSendIdentityAsync,
    lanLocalDeviceId,
    listLanDiscoveryRecords,
    type LanDiscoveryChannel,
    type LanDiscoveryDeviceRecord,
    type LanDiscoveryLogEvent,
} from "../api/lan-sync-discovery";
import {
    addLanTempFavorite,
    isLanTempFavorite,
    listLanTempFavorites,
    removeLanTempFavorite,
    type LanTempFavoritePrefill,
} from "../api/lan-sync-temp";
import {openLanTempConfirmDialog, lanFavoriteRemoveConfirmExecutionPlan} from "./lan-sync-temp-dialog";
import {
    buildLanFingerprintVerification,
    canVerifyLanDiscoveryIdentity,
    isLanCertificateFingerprint,
    type LanFingerprintVerification,
} from "../api/lan-sync-verify";
import {attachDialogHost} from "../tabs/dialog-host-tab";
import {openLanDeviceIdDialog} from "./lan-sync-pairing-dialog";

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function pad2(n: number): string {
    return n < 10 ? `0${n}` : String(n);
}

function fmtTime(ts: number): string {
    if (!ts || !Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function fmtDateTime(ts: number): string {
    if (!ts || !Number.isFinite(ts)) return "—";
    const d = new Date(ts);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${fmtTime(ts)}`;
}

function outboundLabel(state: LanDiscoveryChannel["outbound"]): string {
    if (state === "reachable") return "可达";
    if (state === "failed") return "失败";
    return "未测试";
}

function channelLabel(channel: Pick<LanDiscoveryChannel, "protocol" | "host" | "port">): string {
    const host = channel.host.includes(":") ? `[${channel.host}]` : channel.host;
    return `${channel.protocol}://${host}:${channel.port}`;
}

/** 设备 ID 展示文案：避免把兼容协议的内部前缀直接暴露给用户。 */
function displayDeviceId(deviceId: string): string {
    return String(deviceId || "").replace(/^localsend:/i, "第三方互传:");
}

function logView(event: LanDiscoveryLogEvent): {label: string; detail: string} {
    if (event.type === "multicast") return {label: "组播公告", detail: event.address};
    if (event.type === "outbound") return {label: "出站可达", detail: event.channel};
    if (event.type === "outbound-failed") return {label: "出站失败", detail: `${event.channel}${event.error ? ` · ${event.error}` : ""}`};
    return {label: "入站请求", detail: event.channel};
}

/** 复制到剪贴板的日志文本（与界面展示同序：新 → 旧，每行 `[YYYY-MM-DD HH:mm:ss] 事件 详情`）。 */
export function formatLanDeviceDiscoveryLogs(record: LanDiscoveryDeviceRecord | null | undefined): string {
    if (!record) return "";
    return [...record.logs].reverse().map(event => {
        const view = logView(event);
        const detail = view.detail ? ` ${view.detail}` : "";
        return `[${fmtDateTime(event.timestamp)}] ${view.label}${detail}`;
    }).join("\n");
}

function renderChannel(channel: LanDiscoveryChannel, best: boolean): string {
    const parts = [
        `<span class="syfe-landisc__chproto">${esc(channel.protocol.toUpperCase())}</span>`,
        `<span class="syfe-landisc__chaddr">${esc(channelLabel(channel))}</span>`,
        `<span class="syfe-landisc__chstate syfe-landisc__chstate--${esc(channel.outbound)}">${esc(outboundLabel(channel.outbound))}${best ? " · 当前首选" : ""}</span>`,
        channel.outboundAt ? `<span class="syfe-landisc__muted">出站 ${esc(fmtTime(channel.outboundAt))}${channel.outboundError ? `（${esc(channel.outboundError)}）` : ""}</span>` : "",
        channel.inboundAt ? `<span class="syfe-landisc__muted">入站 ${esc(fmtTime(channel.inboundAt))}</span>` : "",
    ].filter(Boolean);
    return `<div class="syfe-landisc__chrow" data-discovery-channel="${esc(channelLabel(channel))}" data-outbound="${esc(channel.outbound)}">${parts.join("")}</div>`;
}

function renderRecord(record: LanDiscoveryDeviceRecord): string {
    const best = getLanDeviceBestChannel(record.deviceId);
    const bestKey = best ? channelLabel(best) : "";
    const favorite = isLanTempFavorite(record.deviceId);
    const canVerify = canVerifyLanDiscoveryIdentity(record);
    const channels = record.channels.length
        ? record.channels.map(channel => renderChannel(channel, channelLabel(channel) === bestKey)).join("")
        : `<div class="syfe-landisc__muted">暂无通道记录</div>`;
    const logs = [...record.logs].reverse().map(event => {
        const view = logView(event);
        return `<div class="syfe-landisc__logrow syfe-landisc__logrow--${esc(event.type)}" data-discovery-log="${esc(event.type)}">
            <span class="syfe-landisc__muted">${esc(fmtTime(event.timestamp))}</span>
            <span class="syfe-landisc__loglabel">${esc(view.label)}</span>
            <span class="syfe-landisc__logdetail">${esc(view.detail)}</span>
        </div>`;
    }).join("");
    const verifyTitle = canVerify
        ? "与对端设备比对联合证书指纹"
        : record.verified
            ? "尚未获取到对端证书指纹，无法验证身份"
            : "仅 HTTPS 已验证的设备支持身份验证（明文连接不提供验证入口）";
    const reach = computeLanDiscoveryReachability(record);
    const outgoingLabel = reach.outgoing === "works" ? "出站可达" : reach.outgoing === "failed" ? "出站失败" : "出站未测试";
    const incomingLabel = reach.incoming === "works" ? "入站可达" : "未收到入站";
    const outgoingTitle = `本机 → 对端：${outgoingLabel}${reach.outgoing === "failed" && reach.outboundError ? `（${reach.outboundError}）` : ""}`;
    const incomingTitle = `对端 → 本机：${incomingLabel}`;
    return `<section class="syfe-landisc__card" data-discovery-record="${esc(record.deviceId)}" data-verified="${record.verified ? "1" : "0"}" data-favorite="${favorite ? "1" : "0"}" data-can-verify="${canVerify ? "1" : "0"}" data-reach-outgoing="${esc(reach.outgoing)}" data-reach-incoming="${esc(reach.incoming)}" data-reach-https="${reach.https ? "1" : "0"}">
        <div class="syfe-landisc__head">
            <b class="syfe-landisc__name">${esc(record.alias || "未命名设备")}</b>
            ${favorite ? `<span class="syfe-landisc__badge syfe-landisc__badge--fav">已收藏</span>` : ""}
            <span class="syfe-landisc__badge syfe-landisc__badge--ok">${record.confirmed ? "已确认" : "未确认"}</span>
            ${record.verified ? `<span class="syfe-landisc__badge syfe-landisc__badge--ok">HTTPS 已验证</span>` : reach.https ? `<span class="syfe-landisc__badge syfe-landisc__badge--ok">HTTPS</span>` : ""}
            <span class="syfe-landisc__badge">${record.protocol === "localsend" ? "第三方互传 v2" : "SiYuan 设备"}</span>
            <span class="syfe-landisc__muted">${record.channels.length} 通道 · ${record.logs.length} 条日志</span>
        </div>
        <div class="syfe-landisc__reach" data-reach-summary="1">
            <span class="syfe-landisc__arrow syfe-landisc__arrow--${esc(reach.outgoing)}" data-arrow="outgoing" title="${esc(outgoingTitle)}">→ ${esc(outgoingLabel)}</span>
            <span class="syfe-landisc__arrow syfe-landisc__arrow--${esc(reach.incoming)}" data-arrow="incoming" title="${esc(incomingTitle)}">← ${esc(incomingLabel)}</span>
        </div>
        <div class="syfe-landisc__kv"><span>设备 ID</span><b>${esc(displayDeviceId(record.deviceId))}</b></div>
        ${record.fingerprint ? `<div class="syfe-landisc__kv"><span>指纹</span><b>${esc(record.fingerprint)}</b></div>` : ""}
        ${record.version || record.deviceModel ? `<div class="syfe-landisc__kv"><span>版本/型号</span><b>${esc([record.version ? `v${record.version}` : "", record.deviceModel || ""].filter(Boolean).join(" · "))}</b></div>` : ""}
        ${record.download ? `<div class="syfe-landisc__kv"><span>共享下载</span><b>支持</b></div>` : ""}
        <div class="syfe-landisc__kv"><span>首次/最近</span><b>${esc(fmtDateTime(record.firstSeenAt))} → ${esc(fmtDateTime(record.lastUpdatedAt))}</b></div>
        <div class="syfe-landisc__actions">
            <button class="b3-button b3-button--outline syfe-landisc__favbtn" data-discovery-favorite="${esc(record.deviceId)}" title="${favorite ? "从临时传送收藏设备中移除" : "加入临时传送收藏设备（仅收藏自动接收与快速发送会使用）"}">${favorite ? "取消收藏" : "收藏设备"}</button>
            <button class="b3-button b3-button--outline" data-discovery-verify="${esc(record.deviceId)}" ${canVerify ? "" : "disabled"} title="${esc(verifyTitle)}">验证身份</button>
            <button class="b3-button b3-button--outline" data-discovery-deviceid="${esc(record.deviceId)}" title="查看设备 ID 二维码与复制设备 ID">设备 ID</button>
            <button class="b3-button b3-button--text" data-discovery-copy-logs="${esc(record.deviceId)}" ${record.logs.length ? "" : "disabled"}>复制日志</button>
        </div>
        <div class="syfe-landisc__sub">通道（可达 &gt; 未测试 &gt; 失败；可路由 IPv6 &gt; IPv4 &gt; 链路本地；最近确认时间靠前者优先）</div>
        <div class="syfe-landisc__channels">${channels}</div>
        <div class="syfe-landisc__sub">最近观察日志（新 → 旧，最多 100 条）</div>
        <div class="syfe-landisc__logs">${logs || `<div class="syfe-landisc__muted">暂无日志</div>`}</div>
    </section>`;
}

function renderVerifyPage(record: LanDiscoveryDeviceRecord, data: LanFingerprintVerification, mode: "icons" | "text"): string {
    const iconsHtml = data.icons.map(icon => `<span class="syfe-lanverify__icon" data-verify-icon="${esc(icon.name)}" title="${esc(icon.name)}" aria-label="${esc(icon.name)}">${String.fromCodePoint(icon.cp)}</span>`).join("");
    const body = mode === "icons"
        ? `<div class="syfe-lanverify__grid" data-verify-grid="1">${iconsHtml}</div>`
        : `<textarea class="b3-text-field syfe-lanverify__combined" data-verify-combined="1" readonly>${esc(data.combined)}</textarea>`;
    return `<section class="syfe-lanverify" data-lan-verify-view="1" data-verify-device="${esc(record.deviceId)}" data-verify-mode="${mode}">
        <div class="syfe-lanverify__bar">
            <button class="b3-button b3-button--outline" data-verify-back="1" title="返回设备发现记录">← 返回</button>
            <b class="syfe-lanverify__title">验证「${esc(record.alias || displayDeviceId(record.deviceId))}」的设备身份</b>
            <span class="fn__flex-1"></span>
            <div class="syfe-lanverify__segs" role="tablist">
                <button class="b3-button b3-button--outline syfe-lanverify__mode${mode === "icons" ? " is-active" : ""}" data-verify-mode-btn="icons" role="tab" aria-selected="${mode === "icons" ? "true" : "false"}">图标</button>
                <button class="b3-button b3-button--outline syfe-lanverify__mode${mode === "text" ? " is-active" : ""}" data-verify-mode-btn="text" role="tab" aria-selected="${mode === "text" ? "true" : "false"}">文本</button>
            </div>
        </div>
        <div class="syfe-lanverify__hint">把本机与对端证书指纹按字典序排序后拼接，再取 SHA-256 前 128 位映射图标（与兼容互传协议相同的字母表与算法）；文本模式直接展示 128 位拼接指纹。</div>
        <div class="syfe-lanverify__stage">
            ${body}
            <div class="syfe-lanverify__question">请确认另一台设备上显示的内容是否完全一致；两端一致才说明设备身份可信。</div>
            <div class="syfe-lanverify__meta">
                <span>本机指纹 <code>${esc(data.myFingerprint)}</code></span>
                <span>对端指纹 <code>${esc(data.peerFingerprint)}</code></span>
                <span>图标摘要 <code>${esc(data.iconHex)}</code></span>
            </div>
            <div class="syfe-lanverify__actions">
                <button class="b3-button b3-button--outline" data-verify-copy="1">复制文本指纹</button>
                <span class="syfe-lanverify__muted">图标模式共 ${data.icons.length} 个图标</span>
            </div>
        </div>
    </section>`;
}

/** 设备发现记录 → 收藏编辑弹窗预填信息（参考 LocalSend f39ee29b：点击收藏先打开预填的收藏编辑弹窗）。 */
export function buildLanDiscoveryFavoritePrefill(record: LanDiscoveryDeviceRecord): LanTempFavoritePrefill {
    const best = getLanDeviceBestChannel(record.deviceId) || record.channels[0];
    const isLocalSend = record.protocol === "localsend";
    return {
        deviceId: record.deviceId,
        name: record.alias || "局域网设备",
        address: best?.host || "",
        port: best?.port || (isLocalSend ? 53317 : 0),
        protocol: isLocalSend ? "localsend" : "syfe",
        tls: record.verified === true || undefined,
        fingerprint: isLanCertificateFingerprint(record.fingerprint) ? record.fingerprint : undefined,
        version: record.version || undefined,
        lastSeen: record.lastUpdatedAt,
    };
}

export interface LanDeviceDiscoveryFavoriteActions {
    /** 点击「收藏设备」时由宿主打开收藏编辑弹窗；onAdded 在保存成功后刷新发现记录。 */
    addFavorite?: (prefill: LanTempFavoritePrefill, onAdded: () => void) => void;
    /** 收藏状态变化（确认取消收藏或保存添加）后通知宿主刷新。 */
    onFavoriteChanged?: () => void;
}

/** 0.6.948：设备发现记录弹窗异步 UI 写回仅在弹窗存活时执行。 */
export function lanDiscoveryAsyncUiApplies(alive: boolean): boolean {
    return alive === true;
}

/** 0.6.948：设备发现记录弹窗复制结果仅在存活时显示对应提示。 */
export function lanDiscoveryCopyAction(alive: boolean, ok: boolean): {showOk: boolean; showError: boolean} {
    const live = alive === true;
    return {showOk: live && ok === true, showError: live && ok !== true};
}

/** 0.6.948：设备发现记录弹窗身份验证结果仅在存活且生成联合指纹时写回。 */
export function lanDiscoveryVerifyRenderAction(alive: boolean, hasData: boolean): {applyVerification: boolean} {
    return {applyVerification: alive === true && hasData === true};
}

/** 测试用：0.6.948 设备发现记录弹窗生命周期与异步写回门控（8 项）。 */
export function lanDiscoveryDialogLifecycle0948ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const okAlive = lanDiscoveryCopyAction(true, true);
    const failAlive = lanDiscoveryCopyAction(true, false);
    const okClosed = lanDiscoveryCopyAction(false, true);
    const failClosed = lanDiscoveryCopyAction(false, false);
    const verifyAlive = lanDiscoveryVerifyRenderAction(true, true);
    const verifyClosed = lanDiscoveryVerifyRenderAction(false, true);
    const verifyNoData = lanDiscoveryVerifyRenderAction(true, false);
    const checks = [
        {name: "设备发现弹窗存活时复制成功提示成功", pass: okAlive.showOk === true && okAlive.showError === false},
        {name: "设备发现弹窗存活时复制失败提示错误", pass: failAlive.showOk === false && failAlive.showError === true},
        {name: "设备发现弹窗关闭后复制成功提示静默", pass: okClosed.showOk === false && okClosed.showError === false},
        {name: "设备发现弹窗关闭后复制失败提示静默", pass: failClosed.showOk === false && failClosed.showError === false},
        {name: "身份验证生成联合指纹且弹窗存活时写回视图", pass: verifyAlive.applyVerification === true},
        {name: "身份验证完成后弹窗已关闭时不写回视图", pass: verifyClosed.applyVerification === false},
        {name: "身份验证未能生成联合指纹时不写回视图", pass: verifyNoData.applyVerification === false},
        {name: "设备发现弹窗关闭后异步 UI 写回跳过", pass: lanDiscoveryAsyncUiApplies(true) === true && lanDiscoveryAsyncUiApplies(false) === false},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanDeviceDiscoveryDialog(deviceId?: string, plugin?: any, favoriteActions?: LanDeviceDiscoveryFavoriteActions): Dialog {
    let currentDeviceId = String(deviceId || "").trim();
    let verifyDeviceId = "";
    let verifyData: LanFingerprintVerification | null = null;
    let verifyMode: "icons" | "text" = "icons";
    const pl = plugin || (window as any)?.syfePlugin;
    const dialog = new Dialog({
        title: "设备发现记录",
        width: "760px",
        height: "680px",
        content: `<div class="syfe-landisc" data-lan-discovery-dialog="1">
            <div class="syfe-landisc__bar">
                <span class="syfe-landisc__muted" id="syfe-landisc-meta">记录每台设备的通道状态与最近观察日志；已验证 HTTPS 指纹的设备会忽略未认证 HTTP 观察。</span>
            </div>
            <div class="syfe-landisc__scroll" id="syfe-landisc-body"></div>
            <div class="syfe-landisc__foot">
                <button class="b3-button b3-button--outline" id="syfe-landisc-refresh" data-discovery-refresh="1">刷新</button>
                <button class="b3-button b3-button--outline" id="syfe-landisc-clear" data-discovery-clear="1">清空发现记录</button>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-landisc-close">关闭</button>
            </div>
        </div>`,
    });
    const root = dialog.element.querySelector(".syfe-landisc") as HTMLElement;
    const bodyEl = root.querySelector("#syfe-landisc-body") as HTMLElement;
    const metaEl = root.querySelector("#syfe-landisc-meta") as HTMLElement;
    const refreshBtn = root.querySelector("#syfe-landisc-refresh") as HTMLButtonElement;
    const clearBtn = root.querySelector("#syfe-landisc-clear") as HTMLButtonElement;
    const closeBtn = root.querySelector("#syfe-landisc-close") as HTMLButtonElement;
    let closed = false;
    const alive = (): boolean => !closed && dialog.element.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        originalDestroy();
    };

    const render = (): void => {
        if (!lanDiscoveryAsyncUiApplies(alive())) return;
        const scrollTop = bodyEl.scrollTop || 0;
        if (verifyDeviceId && verifyData) {
            const record = getLanDeviceDiscoveryRecord(verifyDeviceId);
            if (record) {
                metaEl.textContent = "设备身份验证：两端应显示相同的 16 个图标或 128 位文本指纹。";
                bodyEl.innerHTML = renderVerifyPage(record, verifyData, verifyMode);
                bodyEl.scrollTop = 0;
                return;
            }
            verifyDeviceId = "";
            verifyData = null;
            verifyMode = "icons";
        }
        const single = currentDeviceId ? getLanDeviceDiscoveryRecord(currentDeviceId) : null;
        const records = single ? [single] : listLanDiscoveryRecords();
        if (single) {
            metaEl.textContent = `设备「${single.alias || displayDeviceId(single.deviceId)}」的通道状态与观察日志；可收藏、复制日志或验证设备身份。`;
            bodyEl.innerHTML = renderRecord(single);
        } else if (records.length) {
            metaEl.textContent = `共 ${records.length} 台设备的发现记录（按首次发现顺序）；可逐台收藏、验证身份、复制日志，点击「清空发现记录」会同时清除全部通道状态与日志。`;
            bodyEl.innerHTML = records.map(renderRecord).join("");
        } else {
            metaEl.textContent = "暂无设备发现记录。发起扫描、收到组播公告或对端请求后会在这里记录通道状态与日志。";
            bodyEl.innerHTML = `<div class="syfe-landisc__empty" data-discovery-empty="1">暂无设备发现记录</div>`;
        }
        bodyEl.scrollTop = scrollTop;
    };

    const openVerify = async (id: string): Promise<void> => {
        const record = getLanDeviceDiscoveryRecord(id);
        if (!record) return;
        if (!canVerifyLanDiscoveryIdentity(record)) {
            showMessage(record.verified ? "尚未获取到该设备的证书指纹，无法验证身份" : "仅 HTTPS 已验证的设备支持身份验证，明文连接不提供验证入口", 3000, "error");
            return;
        }
        const identity = await getLocalSendIdentityAsync(pl);
        if (!lanDiscoveryAsyncUiApplies(alive())) return;
        const myFp = identity?.fingerprint || "";
        if (!myFp) {
            showMessage("本机缺少 HTTPS 证书身份，无法验证设备身份", 3000, "error");
            return;
        }
        const data = buildLanFingerprintVerification(myFp, record.fingerprint);
        if (!lanDiscoveryVerifyRenderAction(alive(), !!data).applyVerification) {
            if (lanDiscoveryAsyncUiApplies(alive())) showMessage("无法生成联合指纹，请检查双方证书指纹", 3000, "error");
            return;
        }
        verifyDeviceId = record.deviceId;
        verifyData = data;
        verifyMode = "icons";
        render();
    };

    const toggleFavorite = (id: string): void => {
        const record = getLanDeviceDiscoveryRecord(id);
        if (!record) return;
        const label = record.alias || record.deviceId;
        if (isLanTempFavorite(record.deviceId)) {
            // 参考 LocalSend f39ee29b：取消收藏前先确认，取消确认则保留收藏；优先显示收藏自定义别名。
            const favorite = listLanTempFavorites().find(item => item.deviceId === record.deviceId);
            const favLabel = favorite?.name || label;
            openLanTempConfirmDialog("favoriteRemove", {
                title: "取消收藏设备",
                content: `确定取消收藏「${favLabel}」吗？取消后该设备不再自动接收，离线时也无法直达发送。`,
                confirmText: "取消收藏",
                cancelText: "保留",
            }, () => {
                const execution = lanFavoriteRemoveConfirmExecutionPlan(alive(), "discovery");
                if (!execution.proceed) return;
                if (execution.mutateData) removeLanTempFavorite(record.deviceId);
                if (execution.notifyChanged) favoriteActions?.onFavoriteChanged?.();
                if (execution.notifyUser) showMessage(`已取消收藏「${favLabel}」`, 2000, "info");
                if (execution.render) render();
            });
            return;
        }
        if (favoriteActions?.addFavorite) {
            favoriteActions.addFavorite(buildLanDiscoveryFavoritePrefill(record), () => {
                if (root.isConnected) render();
            });
            return;
        }
        const best = getLanDeviceBestChannel(record.deviceId) || record.channels[0];
        addLanTempFavorite({
            deviceId: record.deviceId,
            name: label,
            address: best?.host || "",
            port: best?.port || 0,
            protocol: record.protocol === "localsend" ? "localsend" : undefined,
            tls: record.verified === true || undefined,
            fingerprint: isLanCertificateFingerprint(record.fingerprint) ? record.fingerprint : undefined,
            version: record.version || undefined,
            lastSeen: record.lastUpdatedAt,
        });
        showMessage(`已收藏「${label}」`, 2000, "info");
        favoriteActions?.onFavoriteChanged?.();
        render();
    };

    const copyLogs = (id: string): void => {
        const record = getLanDeviceDiscoveryRecord(id);
        const text = formatLanDeviceDiscoveryLogs(record);
        if (!text) {
            showMessage("暂无日志可复制", 2000, "info");
            return;
        }
        void navigator.clipboard.writeText(text)
            .then(() => {
                const action = lanDiscoveryCopyAction(alive(), true);
                if (action.showOk) showMessage(`已复制 ${record?.logs.length || 0} 条观察日志`, 2000, "info");
            })
            .catch(e => {
                const action = lanDiscoveryCopyAction(alive(), false);
                if (action.showError) showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error");
            });
    };

    bodyEl.addEventListener("click", (ev) => {
        const target = ev.target as HTMLElement | null;
        if (!target) return;
        const fav = target.closest("[data-discovery-favorite]") as HTMLElement | null;
        if (fav) {
            const id = fav.getAttribute("data-discovery-favorite") || "";
            if (id) toggleFavorite(id);
            return;
        }
        const devBtn = target.closest("[data-discovery-deviceid]") as HTMLElement | null;
        if (devBtn) {
            const id = devBtn.getAttribute("data-discovery-deviceid") || "";
            if (id) {
                const rec = getLanDeviceDiscoveryRecord(id);
                const localId = String(lanLocalDeviceId() || "");
                openLanDeviceIdDialog(id, rec?.alias || displayDeviceId(id), !!localId && localId.toLowerCase() === id.toLowerCase(), pl);
            }
            return;
        }
        const verify = target.closest("[data-discovery-verify]") as HTMLButtonElement | null;
        if (verify) {
            if (verify.disabled) return;
            const id = verify.getAttribute("data-discovery-verify") || "";
            if (id) void openVerify(id);
            return;
        }
        const copy = target.closest("[data-discovery-copy-logs]") as HTMLButtonElement | null;
        if (copy) {
            if (copy.disabled) return;
            const id = copy.getAttribute("data-discovery-copy-logs") || "";
            if (id) copyLogs(id);
            return;
        }
        const back = target.closest("[data-verify-back]") as HTMLElement | null;
        if (back) {
            verifyDeviceId = "";
            verifyData = null;
            verifyMode = "icons";
            render();
            return;
        }
        const modeBtn = target.closest("[data-verify-mode-btn]") as HTMLElement | null;
        if (modeBtn) {
            const next = modeBtn.getAttribute("data-verify-mode-btn") === "text" ? "text" : "icons";
            if (next !== verifyMode) {
                verifyMode = next;
                render();
            }
            return;
        }
        const copyCombined = target.closest("[data-verify-copy]") as HTMLElement | null;
        if (copyCombined && verifyData) {
            const text = verifyData.combined;
            void navigator.clipboard.writeText(text)
                .then(() => {
                    const action = lanDiscoveryCopyAction(alive(), true);
                    if (action.showOk) showMessage("已复制 128 位文本指纹", 2000, "info");
                })
                .catch(e => {
                    const action = lanDiscoveryCopyAction(alive(), false);
                    if (action.showError) showMessage(`复制失败: ${(e as Error)?.message || e}`, 3000, "error");
                });
        }
    });

    refreshBtn.addEventListener("click", () => render());
    clearBtn.addEventListener("click", () => {
        if (currentDeviceId && getLanDeviceDiscoveryRecord(currentDeviceId)) {
            // 只清空该设备日志，保留通道状态记录
            clearLanDeviceDiscoveryLogs(currentDeviceId);
        } else {
            clearLanDeviceDiscoveryLogs();
            currentDeviceId = "";
        }
        verifyDeviceId = "";
        verifyData = null;
        verifyMode = "icons";
        render();
    });
    closeBtn.addEventListener("click", () => dialog.destroy());
    render();
    return attachDialogHost(plugin || (window as any)?.syfePlugin, dialog, "lanDeviceDiscovery", "设备发现记录");
}

/** 分离窗口工厂入口：无设备参数时展示全部发现记录。 */
export function openLanDeviceDiscoveryDialogForWindow(plugin?: any): Dialog {
    return openLanDeviceDiscoveryDialog(undefined, plugin);
}

/** 供测试/调试读取当前对话框 DOM（不依赖思源内部结构）。 */
export function readLanDeviceDiscoveryDialogSnapshot(): any {
    const root = document.querySelector("[data-lan-discovery-dialog]") as HTMLElement | null;
    if (!root) return null;
    const verifyEl = root.querySelector("[data-lan-verify-view]") as HTMLElement | null;
    return {
        records: Array.from(root.querySelectorAll("[data-discovery-record]")).map(el => ({
            deviceId: (el as HTMLElement).dataset.discoveryRecord || "",
            verified: (el as HTMLElement).dataset.verified === "1",
            favorite: (el as HTMLElement).dataset.favorite === "1",
            canVerify: (el as HTMLElement).dataset.canVerify === "1",
            reachOutgoing: (el as HTMLElement).dataset.reachOutgoing || "",
            reachIncoming: (el as HTMLElement).dataset.reachIncoming || "",
            reachHttps: (el as HTMLElement).dataset.reachHttps === "1",
            channels: Array.from(el.querySelectorAll("[data-discovery-channel]")).map(ch => ({
                channel: (ch as HTMLElement).dataset.discoveryChannel || "",
                outbound: (ch as HTMLElement).dataset.outbound || "",
            })),
            logs: Array.from(el.querySelectorAll("[data-discovery-log]")).map(lg => (lg as HTMLElement).dataset.discoveryLog || ""),
        })),
        verify: verifyEl ? {
            deviceId: verifyEl.dataset.verifyDevice || "",
            mode: verifyEl.dataset.verifyMode || "",
            icons: Array.from(verifyEl.querySelectorAll("[data-verify-icon]")).map(ic => (ic as HTMLElement).dataset.verifyIcon || ""),
            glyphs: Array.from(verifyEl.querySelectorAll("[data-verify-icon]")).map(ic => ic.textContent || ""),
            combined: (verifyEl.querySelector("[data-verify-combined]") as HTMLTextAreaElement | null)?.value || "",
        } : null,
    };
}

export type {LanDiscoveryDeviceRecord};