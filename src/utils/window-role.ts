// 思源主窗口与分离窗口都可能落在 /stage/build/app/window.html，
// 仅凭 pathname 无法区分；分离窗口的 URL 必带 json= 页签数据。
export function isDetachedSiYuanWindow(): boolean {
    try {
        return new URLSearchParams(window.location.search).has("json");
    } catch {
        return false;
    }
}
