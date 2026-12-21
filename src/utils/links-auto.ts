// 链接格式转换的自动转换配置与执行（参考 better-markdown-links 的 automatic-conversion）。
// 支持手动保存 / 自动保存两种触发时机；解析别名与创建缺失笔记只在显式转换命令中生效。
import {buildRefIndex, convertLinks, isSourcePathIgnored, parseExcludeTargets, type LinkConvertMode} from "./links-convert";

export type AutoLinkTrigger = "off" | "save" | "autosave";

export interface AutoLinkConfig {
    enabled: boolean;
    /** 触发时机：off=仅显式命令；save=手动保存；autosave=手动保存与自动保存 */
    trigger: AutoLinkTrigger;
    mode: LinkConvertMode;
    includeFrontmatter: boolean;
    excludeTargets: string;
    leadingDot: boolean;
    /** 只处理这些源笔记路径（空 = 全部）；每行路径片段、glob 或 /正则/ */
    includePaths: string;
    /** 跳过这些源笔记路径 */
    excludePaths: string;
    /** 嵌入转换保留附件扩展名（如 ![a.png](…)） */
    embedAliasWithExtension: boolean;
    /** 保留嵌入显式空别名（![[note|]] → ![](…)） */
    allowEmptyEmbedAlias: boolean;
    /** 嵌入降级为普通链接时在下方追加文件名 */
    appendFileNameWhenDemotingEmbeds: boolean;
    useAngleBrackets: boolean;
    normalizeFileLinks: boolean;
    useGitHubHeadingAnchors: boolean;
    frontmatterWikilinkToMarkdown: boolean;
    resolveViaAliases: boolean;
    createMissingNotes: boolean;
    strictResolution: boolean;
    leadingSlashAbsolute: boolean;
    /** 批量转换/撤销后在当前 Git 仓库自动提交改动（参考 better-markdown-links 的 shouldCommitBulkOperations） */
    shouldCommitBulkOperations: boolean;
}

const STORAGE_KEY = "syfe-links-auto-v1";
const VALID_MODES: LinkConvertMode[] = ["toMarkdown", "toMarkdownGithub", "toWiki", "toRelative", "toAbsolute", "toShortest", "toAngleBrackets", "demoteEmbeds"];
const VALID_TRIGGERS: AutoLinkTrigger[] = ["off", "save", "autosave"];
const defaultConfig: AutoLinkConfig = {
    enabled: false,
    trigger: "off",
    mode: "toMarkdown",
    includeFrontmatter: false,
    excludeTargets: "",
    leadingDot: false,
    includePaths: "",
    excludePaths: "",
    embedAliasWithExtension: false,
    allowEmptyEmbedAlias: true,
    appendFileNameWhenDemotingEmbeds: false,
    useAngleBrackets: false,
    normalizeFileLinks: false,
    useGitHubHeadingAnchors: false,
    frontmatterWikilinkToMarkdown: false,
    resolveViaAliases: false,
    createMissingNotes: false,
    strictResolution: false,
    leadingSlashAbsolute: true,
    shouldCommitBulkOperations: false,
};

function normalizeTrigger(raw: any): AutoLinkTrigger {
    if (VALID_TRIGGERS.includes(raw?.trigger)) return raw.trigger;
    return raw?.enabled === true ? "save" : "off";
}

export function loadAutoLinkConfig(): AutoLinkConfig {
    try {
        const raw = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
        if (!raw || typeof raw !== "object") return {...defaultConfig};
        const trigger = normalizeTrigger(raw);
        return {
            enabled: trigger !== "off",
            trigger,
            mode: VALID_MODES.includes(raw.mode) ? raw.mode : defaultConfig.mode,
            includeFrontmatter: raw.includeFrontmatter === true,
            excludeTargets: typeof raw.excludeTargets === "string" ? raw.excludeTargets : "",
            leadingDot: raw.leadingDot === true,
            includePaths: typeof raw.includePaths === "string" ? raw.includePaths : "",
            excludePaths: typeof raw.excludePaths === "string" ? raw.excludePaths : "",
            embedAliasWithExtension: raw.embedAliasWithExtension === true,
            allowEmptyEmbedAlias: raw.allowEmptyEmbedAlias !== false,
            appendFileNameWhenDemotingEmbeds: raw.appendFileNameWhenDemotingEmbeds === true,
            useAngleBrackets: raw.useAngleBrackets === true,
            normalizeFileLinks: raw.normalizeFileLinks === true,
            useGitHubHeadingAnchors: raw.useGitHubHeadingAnchors === true,
            frontmatterWikilinkToMarkdown: raw.frontmatterWikilinkToMarkdown === true,
            resolveViaAliases: raw.resolveViaAliases === true,
            createMissingNotes: raw.createMissingNotes === true,
            strictResolution: raw.strictResolution === true,
            leadingSlashAbsolute: raw.leadingSlashAbsolute !== false,
            shouldCommitBulkOperations: raw.shouldCommitBulkOperations === true,
        };
    } catch {
        return {...defaultConfig};
    }
}

export function saveAutoLinkConfig(cfg: Partial<AutoLinkConfig>): AutoLinkConfig {
    const trigger = normalizeTrigger(cfg);
    const next: AutoLinkConfig = {
        enabled: trigger !== "off",
        trigger,
        mode: cfg.mode && VALID_MODES.includes(cfg.mode) ? cfg.mode : defaultConfig.mode,
        includeFrontmatter: cfg.includeFrontmatter === true,
        excludeTargets: typeof cfg.excludeTargets === "string" ? cfg.excludeTargets : "",
        leadingDot: cfg.leadingDot === true,
        includePaths: typeof cfg.includePaths === "string" ? cfg.includePaths : "",
        excludePaths: typeof cfg.excludePaths === "string" ? cfg.excludePaths : "",
        embedAliasWithExtension: cfg.embedAliasWithExtension === true,
        allowEmptyEmbedAlias: cfg.allowEmptyEmbedAlias !== false,
        appendFileNameWhenDemotingEmbeds: cfg.appendFileNameWhenDemotingEmbeds === true,
        useAngleBrackets: cfg.useAngleBrackets === true,
        normalizeFileLinks: cfg.normalizeFileLinks === true,
        useGitHubHeadingAnchors: cfg.useGitHubHeadingAnchors === true,
        frontmatterWikilinkToMarkdown: cfg.frontmatterWikilinkToMarkdown === true,
        resolveViaAliases: cfg.resolveViaAliases === true,
        createMissingNotes: cfg.createMissingNotes === true,
        strictResolution: cfg.strictResolution === true,
        leadingSlashAbsolute: cfg.leadingSlashAbsolute !== false,
        shouldCommitBulkOperations: cfg.shouldCommitBulkOperations === true,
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
 * 若自动转换已开启且文本发生变化，返回转换后的 Markdown；否则返回 null（无需覆盖）。
 * 遇到读取/索引失败返回 null，不阻断正常保存。
 */
export async function autoConvertLinksForSave(path: string, text: string, isAutoSave = false): Promise<string | null> {
    const cfg = loadAutoLinkConfig();
    const trigger = cfg.trigger || (cfg.enabled ? "save" : "off");
    if (trigger === "off" || !/\.md$/i.test(String(path || ""))) return null;
    if (trigger === "save" && isAutoSave) return null;
    const includePaths = parseExcludeTargets(cfg.includePaths);
    const excludePaths = parseExcludeTargets(cfg.excludePaths);
    if (isSourcePathIgnored(path, includePaths, excludePaths)) return null;
    const raw = String(text ?? "");
    if (!raw || (!raw.includes("[[") && !raw.includes("]("))) return null;
    try {
        const index = await getIndex();
        const r = convertLinks(raw, path, cfg.mode, index, cfg.includeFrontmatter, {
            excludeTargets: parseExcludeTargets(cfg.excludeTargets),
            leadingDot: cfg.leadingDot,
            includePaths,
            excludePaths,
            embedAliasWithExtension: cfg.embedAliasWithExtension,
            allowEmptyEmbedAlias: cfg.allowEmptyEmbedAlias,
            appendFileNameWhenDemotingEmbeds: cfg.appendFileNameWhenDemotingEmbeds,
            useAngleBrackets: cfg.useAngleBrackets,
            normalizeFileLinks: cfg.normalizeFileLinks,
            useGitHubHeadingAnchors: cfg.useGitHubHeadingAnchors,
            frontmatterWikilinkToMarkdown: cfg.frontmatterWikilinkToMarkdown,
            // 别名索引构建开销大且需要读全库，按上游约定只在显式转换命令中启用
            resolveViaAliases: false,
            createMissingNotes: false,
            strictResolution: cfg.strictResolution,
            leadingSlashAbsolute: cfg.leadingSlashAbsolute,
        });
        if (r.changes > 0 && r.content !== raw) return r.content;
    } catch {
        // 自动转换失败不阻断保存
    }
    return null;
}