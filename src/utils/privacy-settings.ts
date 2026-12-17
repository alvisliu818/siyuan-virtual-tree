// 隐私与网络总开关（对应 Hearth：Settings → Behaviour → Disable external calls）。
//
// 关闭后，起始页仪表盘里的所有联网行为都停掉：天气 / 天文（复用天气数据）、
// 行情、世界紧张指数、RSS、ICS 远程订阅、Jira、汇率、在线词典、网页嵌入，
// 以及背景图和标题图标使用 http(s) 地址时的加载。纯本地卡片与链接点击不受影响。
export const PRIVACY_SETTINGS_KEY = "syfe-privacy-settings-v1";
export const EXTERNAL_CALLS_BLOCKED_MSG = "已禁用外部网络调用（可在起始页「外观 → 全库默认与移动端」中重新开启）";

export interface PrivacySettings {
    disableExternalCalls: boolean;
}

export function loadPrivacySettings(): PrivacySettings {
    try {
        const raw = JSON.parse(localStorage.getItem(PRIVACY_SETTINGS_KEY) || "{}");
        return {disableExternalCalls: raw?.disableExternalCalls === true};
    } catch {
        return {disableExternalCalls: false};
    }
}

export function savePrivacySettings(next: PrivacySettings): void {
    const clean: PrivacySettings = {disableExternalCalls: next.disableExternalCalls === true};
    try {
        localStorage.setItem(PRIVACY_SETTINGS_KEY, JSON.stringify(clean));
    } catch {
        // ignore
    }
    try {
        window.dispatchEvent(new CustomEvent("syfe-privacy-changed", {detail: clean}));
    } catch {
        // ignore
    }
}

export function isExternalCallsDisabled(): boolean {
    return loadPrivacySettings().disableExternalCalls;
}

/** 联网前调用：总开关关闭时抛出产品文案错误，交给卡片各自 catch 展示 */
export function assertExternalCallsAllowed(): void {
    if (isExternalCallsDisabled()) throw new Error(EXTERNAL_CALLS_BLOCKED_MSG);
}

export function isRemoteHttpUrl(raw: string): boolean {
    return /^https?:\/\//i.test(String(raw || "").trim());
}