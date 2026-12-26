/**
 * 第三方互传设备的 HTTP / HTTPS 协议徽章（参考 LocalSend DeviceListTile 协议徽章）。
 * 仅对第三方互传设备渲染；原生思源设备走带 Token 的局域网同步协议，不显示 HTTP 明文提示。
 */
export function lanProtocolBadgeHtml(protocol: string | undefined, tls: boolean | undefined): string {
    if (protocol !== "localsend") return "";
    const secure = tls === true;
    const label = secure ? "HTTPS" : "HTTP";
    const title = secure ? "HTTPS 加密连接" : "HTTP 明文连接";
    const lock = secure ? `<svg class="syfe-lanproto__lock" aria-hidden="true"><use xlink:href="#iconLock"></use></svg>` : "";
    return `<span class="syfe-lanproto syfe-lanproto--${secure ? "https" : "http"}" data-lan-protocol="${secure ? "https" : "http"}" data-lan-secure="${secure ? "1" : "0"}" title="${title}">${lock}${label}</span>`;
}