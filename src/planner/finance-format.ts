// 财务金额与导出目录设置（Momentum financeCurrency / financeExportFolder / financeExcelExportFolder 按功能并入）。
import {getSettings} from "./store";

export const DEFAULT_FINANCE_CURRENCY_SYMBOL = "¥";
export const DEFAULT_FINANCE_NOTE_FOLDER = "财务月报";

/** 当前货币符号；设置空/异常时回退 ¥。 */
export function financeCurrencySymbol(): string {
    try {
        const raw = String(getSettings().financeCurrency ?? "").trim();
        return raw ? raw.slice(0, 8) : DEFAULT_FINANCE_CURRENCY_SYMBOL;
    } catch {
        return DEFAULT_FINANCE_CURRENCY_SYMBOL;
    }
}

/** 导出目录归一为 /data 下相对路径；拒绝绝对路径与 .. 段。 */
export function normalizeFinanceExportFolder(raw: unknown, fallback = ""): string {
    const cleaned = String(raw ?? "")
        .trim()
        .replace(/\\/g, "/")
        .replace(/^\/+/, "")
        .replace(/^data(\/|$)/i, "")
        .split("/")
        .map(seg => seg.trim())
        .filter(seg => seg && seg !== "." && seg !== "..")
        .join("/")
        .slice(0, 240);
    return cleaned || fallback;
}

/** 月报笔记保存目录；留空沿用既有「财务月报」。 */
export function financeNoteFolder(): string {
    try {
        return normalizeFinanceExportFolder(getSettings().financeExportFolder, DEFAULT_FINANCE_NOTE_FOLDER);
    } catch {
        return DEFAULT_FINANCE_NOTE_FOLDER;
    }
}

/** Excel 直接保存目录；Excel 专用目录优先，留空回退 Markdown 目录，再留空 = 浏览器下载。 */
export function financeExcelExportFolder(): string {
    try {
        const s = getSettings();
        return normalizeFinanceExportFolder(s.financeExcelExportFolder) || normalizeFinanceExportFolder(s.financeExportFolder);
    } catch {
        return "";
    }
}

export function formatFinanceMoney(n: number, minDigits = 2, maxDigits = 2): string {
    const v = Math.round((Number(n) || 0) * 100) / 100;
    return `${financeCurrencySymbol()}${v.toLocaleString("zh-CN", {minimumFractionDigits: minDigits, maximumFractionDigits: maxDigits})}`;
}