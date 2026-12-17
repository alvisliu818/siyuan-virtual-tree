// 链接格式转换的「保存时自动转换」配置与执行（参考 better-markdown-links 的 automatic-conversion）。
// 默认关闭；开启后只在手动保存 Markdown（Ctrl/Cmd+S、保存按钮）时执行一次转换，不改阅读/自动保存流程。
import {buildRefIndex, convertLinks, parseExcludeTargets, type LinkConvertMode} from "./links-convert";

export interface AutoLinkConfig {
    enabled: boolean;
    mode: LinkConvertMode;
    includeFrontmatter: boolean;
    excludeTargets: string;
    leadingDot: boolean;
}

const STORAGE_KEY = "syfe-links-auto-v1";
const VALID_MODES: LinkConvertMode[] = ["toMarkdown", "toMarkdownGithub", "toWiki", "toRelative", "toAbsolute", "toShortest", "toAngleBrackets", "demoteEmbeds"];
const defaultConfig: AutoLinkConfig = {enabled: false, mode: "toMarkdown", includeFrontmatter: false, excludeTargets: "", leadingDot: false};

export function loadAutoLinkConfig(): AutoLinkConfig {
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
        if (!raw || typeof raw !== "object") return {...defaultConfig};
        return {
            enabled: raw.enabled === true,
            mode: VALID_MODES.includes(raw.mode) ? raw.mode : defaultConfig.mode,
            includeFrontmatter: raw.includeFrontmatter === true,
            excludeTargets: typeof raw.excludeTargets === "string" ? raw.excludeTargets : "",
            leadingDot: raw.leadingDot === true,
        };
    } catch {
        return {...defaultConfig};
    }
}

export function saveAutoLinkConfig(cfg: Partial<AutoLinkConfig>): AutoLinkConfig {
    const next: AutoLinkConfig = {
        enabled: cfg.enabled === true,
        mode: cfg.mode && VALID_MODES.includes(cfg.mode) ? cfg.mode : defaultConfig.mode,
        includeFrontmatter: cfg.includeFrontmatter === true,
        excludeTargets: typeof cfg.excludeTargets === "string" ? cfg.excludeTargets : "",
        leadingDot: cfg.leadingDot === true,
    };
    try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
        // 本机存储不可用时不阻断当前对话框
    }
    return next;
}

let cachedIndex: any = null;
let cachedAt = 0;
const INDEX_TTL = 45000;

/** 对话框已经建好的索引可直接复用，避免首次保存再扫一遍库。 */
export function rememberLinkIndex(index: any): void {
    if (!index) return;
    cachedIndex = index;
    cachedAt = Date.now();
}

export function clearAutoLinkIndexCache(): void {
    cachedIndex = null;
    cachedAt = 0;
}

async function getIndex(): Promise<any> {
    if (cachedIndex && Date.now() - cachedAt < INDEX_TTL) return cachedIndex;
    cachedIndex = await buildRefIndex();
    cachedAt = Date.now();
    return cachedIndex;
}

/**
 * 若开启保存时自动转换且文本发生变化，返回转换后的 Markdown；否则返回 null（无需覆盖）。
 * 遇到读取/索引失败返回 null，不阻断正常保存。
 */
export async function autoConvertLinksForSave(path: string, text: string): Promise<string | null> {
    const cfg = loadAutoLinkConfig();
    if (!cfg.enabled || !/\.md$/i.test(String(path || ""))) return null;
    const raw = String(text ?? "");
    if (!raw || (!raw.includes("[[") && !raw.includes("]("))) return null;
    try {
        const index = await getIndex();
        const r = convertLinks(raw, path, cfg.mode, index, cfg.includeFrontmatter, {excludeTargets: parseExcludeTargets(cfg.excludeTargets), leadingDot: cfg.leadingDot});
        if (r.changes > 0 && r.content !== raw) return r.content;
    } catch {
        // 自动转换失败不阻断保存
    }
    return null;
}