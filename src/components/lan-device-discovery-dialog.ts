// 设备发现记录（参考 LocalSend discovery/store.rs）：展示每台发现过的设备的通道状态
// （出站可达/未测试/失败、入站时间）与最近 100 条观察日志（组播公告、出站成功/失败、入站请求）。
import {Dialog} from "siyuan";
import type {Plugin} from "siyuan";
import {
    clearLanDeviceDiscoveryLogs,
    getLanDeviceBestChannel,
    getLanDeviceDiscoveryRecord,
    listLanDiscoveryRecords,
    type LanDiscoveryChannel,
    type LanDiscoveryDeviceRecord,
    type LanDiscoveryLogEvent,
} from "../api/lan-sync-discovery";
import {attachDialogHost} from "../tabs/dialog-host-tab";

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

function logView(event: LanDiscoveryLogEvent): {label: string; detail: string} {
    if (event.type === "multicast") return {label: "组播公告", detail: event.address};
    if (event.type === "outbound") return {label: "出站可达", detail: event.channel};
    if (event.type === "outbound-failed") return {label: "出站失败", detail: `${event.channel}${event.error ? ` · ${event.error}` : ""}`};
    return {label: "入站请求", detail: event.channel};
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
    return `<section class="syfe-landisc__card" data-discovery-record="${esc(record.deviceId)}" data-verified="${record.verified ? "1" : "0"}">
        <div class="syfe-landisc__head">
            <b class="syfe-landisc__name">${esc(record.alias || "未命名设备")}</b>
            <span class="syfe-landisc__badge syfe-landisc__badge--ok">${record.confirmed ? "已确认" : "未确认"}</span>
            ${record.verified ? `<span class="syfe-landisc__badge syfe-landisc__badge--ok">HTTPS 已验证</span>` : ""}
            <span class="syfe-landisc__badge">${record.protocol === "localsend" ? "第三方互传 v2" : "SiYuan 设备"}</span>
            <span class="syfe-landisc__muted">${record.channels.length} 通道 · ${record.logs.length} 条日志</span>
        </div>
        <div class="syfe-landisc__kv"><span>设备 ID</span><b>${esc(record.deviceId)}</b></div>
        ${record.fingerprint ? `<div class="syfe-landisc__kv"><span>指纹</span><b>${esc(record.fingerprint)}</b></div>` : ""}
        ${record.version || record.deviceModel ? `<div class="syfe-landisc__kv"><span>版本/型号</span><b>${esc([record.version ? `v${record.version}` : "", record.deviceModel || ""].filter(Boolean).join(" · "))}</b></div>` : ""}
        ${record.download ? `<div class="syfe-landisc__kv"><span>共享下载</span><b>支持</b></div>` : ""}
        <div class="syfe-landisc__kv"><span>首次/最近</span><b>${esc(fmtDateTime(record.firstSeenAt))} → ${esc(fmtDateTime(record.lastUpdatedAt))}</b></div>
        <div class="syfe-landisc__sub">通道（可达 &gt; 未测试 &gt; 失败；可路由 IPv6 &gt; IPv4 &gt; 链路本地；最近确认时间靠前者优先）</div>
        <div class="syfe-landisc__channels">${channels}</div>
        <div class="syfe-landisc__sub">最近观察日志（新 → 旧，最多 100 条）</div>
        <div class="syfe-landisc__logs">${logs || `<div class="syfe-landisc__muted">暂无日志</div>`}</div>
    </section>`;
}

export function openLanDeviceDiscoveryDialog(deviceId?: string, plugin?: any): Dialog {
    let currentDeviceId = String(deviceId || "").trim();
    const dialog = new Dialog({
        title: "设备发现记录",
        width: "760px",
        height: "680px",
        content: `<div class="syfe-landisc" data-lan-discovery-dialog="1">
            <div class="syfe-landisc__bar">
                <span class="syfe-landisc__muted" id="syfe-landisc-meta">参考 LocalSend discovery/store.rs：记录每台设备的通道状态与最近观察日志；已验证 HTTPS 指纹的设备会忽略未认证 HTTP 观察。</span>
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

    const render = (): void => {
        const single = currentDeviceId ? getLanDeviceDiscoveryRecord(currentDeviceId) : null;
        const records = single ? [single] : listLanDiscoveryRecords();
        if (single) {
            metaEl.textContent = `设备「${single.alias || single.deviceId}」的通道状态与观察日志。`;
            bodyEl.innerHTML = renderRecord(single);
        } else if (records.length) {
            metaEl.textContent = `共 ${records.length} 台设备的发现记录（按首次发现顺序）；点击「清空发现记录」会同时清除全部通道状态与日志。`;
            bodyEl.innerHTML = records.map(renderRecord).join("");
        } else {
            metaEl.textContent = "暂无设备发现记录。发起扫描、收到组播公告或对端请求后会在这里记录通道状态与日志。";
            bodyEl.innerHTML = `<div class="syfe-landisc__empty" data-discovery-empty="1">暂无设备发现记录</div>`;
        }
    };
    refreshBtn.addEventListener("click", () => render());
    clearBtn.addEventListener("click", () => {
        if (currentDeviceId && getLanDeviceDiscoveryRecord(currentDeviceId)) {
            // 只清空该设备日志，保留通道状态记录
            clearLanDeviceDiscoveryLogs(currentDeviceId);
        } else {
            clearLanDeviceDiscoveryLogs();
            currentDeviceId = "";
        }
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
    return {
        records: Array.from(root.querySelectorAll("[data-discovery-record]")).map(el => ({
            deviceId: (el as HTMLElement).dataset.discoveryRecord || "",
            verified: (el as HTMLElement).dataset.verified === "1",
            channels: Array.from(el.querySelectorAll("[data-discovery-channel]")).map(ch => ({
                channel: (ch as HTMLElement).dataset.discoveryChannel || "",
                outbound: (ch as HTMLElement).dataset.outbound || "",
            })),
            logs: Array.from(el.querySelectorAll("[data-discovery-log]")).map(lg => (lg as HTMLElement).dataset.discoveryLog || ""),
        })),
    };
}

export type {LanDiscoveryDeviceRecord};