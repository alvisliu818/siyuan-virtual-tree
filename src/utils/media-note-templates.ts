// 媒体记笔记模板（参考 media-extended 的 timestampTemplate / screenshot*Template /
// timestampOffset / insertBefore 按功能并入）。
// 纯函数集中在这里，普通插入、截图、录制中占位符回填和测试钩子共用同一套语义。
import {buildFileRefMd} from "./file-ref";

export const DEFAULT_TIMESTAMP_TEMPLATE = "\n- {{TIMESTAMP}} ";
export const DEFAULT_SCREENSHOT_TEMPLATE = "\n- !{{SCREENSHOT}} {{TIMESTAMP}} ";
export const DEFAULT_SCREENSHOT_EMBED_TEMPLATE = "{{TITLE}}{{DURATION}}|50";
export const TIMESTAMP_OFFSET_MIN = -10;
export const TIMESTAMP_OFFSET_MAX = 10;
export const MEDIA_TEMPLATE_MAX_LENGTH = 4000;

/** 偏移秒数夹紧到 [-10, 10]，保留两位小数；非有限数回退 0。 */
export function normalizeTimestampOffset(value: unknown): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    return Math.max(TIMESTAMP_OFFSET_MIN, Math.min(TIMESTAMP_OFFSET_MAX, Math.round(n * 100) / 100));
}

/** 模板字符串归一：非字符串回退默认；允许空串（用户可关闭前后缀）；限制最大长度。 */
export function normalizeMediaTemplate(value: unknown, fallback: string): string {
    if (typeof value !== "string") return fallback;
    return value.slice(0, MEDIA_TEMPLATE_MAX_LENGTH);
}

/** 00:13 / 1:02:03；负数/非法按 0 处理。 */
export function formatMediaClock(seconds: number, showHours = false): string {
    const n = Number.isFinite(seconds) && seconds > 0 ? seconds : 0;
    const total = Math.floor(n);
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (v: number) => String(v).padStart(2, "0");
    return h > 0 || showHours ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** 应用 timestampOffset 并夹紧到 [0, duration]（duration 有效时）。 */
export function applyTimestampOffset(seconds: number, offsetSeconds: number, duration?: number): number {
    const base = Number.isFinite(seconds) ? seconds : 0;
    const adjusted = Math.max(0, base + normalizeTimestampOffset(offsetSeconds));
    const max = Number.isFinite(duration) && (duration as number) > 0 ? (duration as number) : undefined;
    return max !== undefined ? Math.min(max, adjusted) : adjusted;
}

/** 时间戳链接 Markdown：`[00:13](media.wav?t=12.5)`。 */
export function buildMediaTimestampLink(path: string, seconds: number, label?: string, options?: {showHours?: boolean}): string {
    const t = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
    return buildFileRefMd({path, t, label: label || formatMediaClock(t, options?.showHours)});
}

/** 把时间戳链接套进 timestampTemplate 的 {{TIMESTAMP}}。 */
export function renderTimestampTemplate(template: string, timestampMd: string): string {
    const tpl = typeof template === "string" ? template : DEFAULT_TIMESTAMP_TEMPLATE;
    return tpl.split("{{TIMESTAMP}}").join(timestampMd);
}

/** 截图 alt：screenshotEmbedTemplate 的 {{TITLE}} / {{DURATION}}。 */
export function renderScreenshotEmbedTemplate(template: string, title: string, durationLabel = ""): string {
    const tpl = typeof template === "string" ? template : DEFAULT_SCREENSHOT_EMBED_TEMPLATE;
    return tpl
        .split("{{TITLE}}").join(title)
        .split("{{DURATION}}").join(durationLabel);
}

/** 把 `[alt](url)`（不含开头 !）与时间戳链接套进 screenshotTemplate（默认模板带 !{{SCREENSHOT}}）。 */
export function renderScreenshotTemplate(template: string, screenshotMd: string, timestampMd: string): string {
    const tpl = typeof template === "string" ? template : DEFAULT_SCREENSHOT_TEMPLATE;
    return tpl
        .split("{{SCREENSHOT}}").join(screenshotMd)
        .split("{{TIMESTAMP}}").join(timestampMd);
}

/** 录制中写进笔记的稳定占位符：%%REC_<本次录制唯一毫秒起点>_<音频偏移毫秒>%%。 */
export function recordingPlaceholder(startMarker: number, offsetMs: number): string {
    return `%%REC_${Math.max(0, Math.floor(startMarker))}_${Math.max(0, Math.round(offsetMs))}%%`;
}

/** 替换指定录制批次的所有占位符；resolver 返回插入文本（通常是媒体时间链接）。 */
export function replaceRecordingPlaceholders(
    text: string,
    startMarker: number,
    resolver: (offsetMs: number) => string,
): {text: string; replaced: number} {
    const start = String(Math.max(0, Math.floor(Number(startMarker) || 0)));
    const re = new RegExp(`%%REC_${start}_(\\d+)%%`, "g");
    let replaced = 0;
    const next = String(text ?? "").replace(re, (_full, rawOffset: string) => {
        replaced++;
        const offset = Number(rawOffset);
        return Number.isFinite(offset) ? resolver(Math.max(0, offset)) : "";
    });
    return {text: replaced ? next : String(text ?? ""), replaced};
}

/** 是否存在当前录制批次的占位符。 */
export function hasRecordingPlaceholders(text: string, startMarker: number): boolean {
    const start = String(Math.max(0, Math.floor(Number(startMarker) || 0)));
    return new RegExp(`%%REC_${start}_\\d+%%`).test(String(text ?? ""));
}

/** 把上传资源返回的相对路径（assets/x.wav）归一为内核路径（/data/assets/x.wav）。 */
export function normalizeMediaAssetPath(raw: unknown): string {
    const s = String(raw ?? "").trim().replace(/\\/g, "/");
    if (!s) return s;
    if (/^\/data\//.test(s) || /^[A-Za-z]:\//.test(s) || s.startsWith("//") || /^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
    if (s.startsWith("/")) return `/data${s}`;
    return `/data/${s.replace(/^\/+/, "")}`;
}

/** 录制占位符回填成媒体时间链接（含 timestampOffset 与多轨/分片落点）。 */
export function resolveRecordingPlaceholderLink(
    offsetMs: number,
    media: {path: string; timestampOffset?: number; duration?: number; partStartSeconds?: number; showHours?: boolean},
): string {
    const absolute = Math.max(0, Number(offsetMs) || 0) / 1000;
    const local = applyTimestampOffset(absolute - (media.partStartSeconds || 0), media.timestampOffset || 0, media.duration);
    return buildMediaTimestampLink(normalizeMediaAssetPath(media.path), local, formatMediaClock(local, media.showHours));
}