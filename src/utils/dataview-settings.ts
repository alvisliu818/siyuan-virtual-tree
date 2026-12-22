// Dataview 运行设置（从参考 modules/dataview src/settings.ts 按功能并入）。
// 控制笔记内 Dataview 围栏/内联执行开关、内联前缀、DataviewJS 关键字、空值显示、结果计数与自动刷新。
export interface DataviewRuntimeSettings {
    enableDataviewJs: boolean;
    enableInlineDataview: boolean;
    enableInlineDataviewJs: boolean;
    inlineQueryPrefix: string;
    inlineJsQueryPrefix: string;
    dataviewJsKeyword: string;
    renderNullAs: string;
    showResultCount: boolean;
    refreshEnabled: boolean;
    refreshInterval: number;
}

export const DEFAULT_DATAVIEW_RUNTIME_SETTINGS: DataviewRuntimeSettings = {
    // 思源版既有能力默认开启；参考默认关闭两项 JS 执行，设置中可关闭以对齐。
    enableDataviewJs: true,
    enableInlineDataview: true,
    enableInlineDataviewJs: true,
    inlineQueryPrefix: "=",
    inlineJsQueryPrefix: "$=",
    dataviewJsKeyword: "dataviewjs",
    renderNullAs: "-",
    showResultCount: true,
    // 参考默认 true；思源版为避免无变更时反复扫描/执行 JS，默认关闭，可在设置中开启。
    refreshEnabled: false,
    refreshInterval: 2500,
};

function asBool(value: unknown, fallback: boolean): boolean {
    return typeof value === "boolean" ? value : fallback;
}

function normalizePrefix(value: unknown, fallback: string): string {
    const raw = String(value ?? "").trim();
    if (!raw || /[`\r\n]/.test(raw)) return fallback;
    return raw.slice(0, 16);
}

function normalizeKeyword(value: unknown): string {
    const raw = String(value ?? "").trim().replace(/^`+|`+$/g, "");
    if (!raw || !/^[A-Za-z0-9_-]+$/.test(raw) || raw.toLowerCase() === "dataview") return DEFAULT_DATAVIEW_RUNTIME_SETTINGS.dataviewJsKeyword;
    return raw;
}

function normalizeNullText(value: unknown): string {
    const raw = String(value ?? "");
    return raw.trim() ? raw.slice(0, 40) : DEFAULT_DATAVIEW_RUNTIME_SETTINGS.renderNullAs;
}

export function normalizeDataviewRefreshInterval(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return DEFAULT_DATAVIEW_RUNTIME_SETTINGS.refreshInterval;
    return Math.max(500, Math.min(60000, Math.round(n)));
}

export function normalizeDataviewRuntimeSettings(config: Record<string, any> | null | undefined): DataviewRuntimeSettings {
    const cfg = config || {};
    return {
        enableDataviewJs: asBool(cfg.dataviewEnableJs, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.enableDataviewJs),
        enableInlineDataview: asBool(cfg.dataviewEnableInline, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.enableInlineDataview),
        enableInlineDataviewJs: asBool(cfg.dataviewEnableInlineJs, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.enableInlineDataviewJs),
        inlineQueryPrefix: normalizePrefix(cfg.dataviewInlinePrefix, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.inlineQueryPrefix),
        inlineJsQueryPrefix: normalizePrefix(cfg.dataviewInlineJsPrefix, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.inlineJsQueryPrefix),
        dataviewJsKeyword: normalizeKeyword(cfg.dataviewJsKeyword),
        renderNullAs: normalizeNullText(cfg.dataviewRenderNullAs),
        showResultCount: asBool(cfg.dataviewShowResultCount, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.showResultCount),
        refreshEnabled: asBool(cfg.dataviewRefreshEnabled, DEFAULT_DATAVIEW_RUNTIME_SETTINGS.refreshEnabled),
        refreshInterval: normalizeDataviewRefreshInterval(cfg.dataviewRefreshInterval),
    };
}

export const resolveDataviewRuntimeSettings = normalizeDataviewRuntimeSettings;

export function dataviewSettingsSignature(settings: DataviewRuntimeSettings): string {
    return JSON.stringify(settings);
}

/** 参考 renderNullAs 的 `\\-` 转义写法在纯文本渲染中还原为 `-`。 */
export function formatDataviewNull(settings: DataviewRuntimeSettings): string {
    return settings.renderNullAs.replace(/^\\(?=-)/, "");
}