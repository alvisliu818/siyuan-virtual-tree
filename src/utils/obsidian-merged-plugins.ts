// Obsidian 社区插件「已合并」标记（plugin-community mergedPlugins 按功能并入）。
//
// 与参考实现一致：只用于在社区插件列表/详情中提示「该插件功能本插件已自带」，
// 不改变克隆、更新或模板复制行为（仍可拉取上游源码参考/备份）。
export const MERGED_PLUGIN_IDS: ReadonlySet<string> = new Set<string>([
    // 参考 modules/*/manifest.json 的上游 id
    "abstract-folder",
    "advanced-canvas",
    "advanced-audio-recorder",
    "advanced-rename-and-delete-handler",
    "ai-image-analyzer",
    "audio-player",
    "better-markdown-links",
    "breadcrumb-nav",
    "cm-chs-patch",
    "cmdr",
    "code-link",
    "css-editor",
    "current-view",
    "custom-attachment-location",
    "dataview",
    "drawio-editor",
    "easy-sync",
    "external-rename-handler",
    "find-unlinked-files",
    "fleurdict",
    "fold-anywhere",
    "frontmatter-markdown-links",
    "hearth",
    "latex-delimiter-renderer",
    "llm-hub",
    "lmath",
    "material-icon-theme",
    "media-extended",
    "media-recorder",
    "momentum-life",
    "music-player",
    "obsidian-browser",
    "obsidian-doc-assist",
    "obsidian-excalidraw-plugin",
    "obsidian-git",
    "obsidian-hover-editor",
    "obsidian-jupyter-notebook",
    "obsidian-kanban",
    "obsidian-linter",
    "obsidian-livesync",
    "obsidian-logseq",
    "obsidian-meta-bind-plugin",
    "obsidian-shellcommands",
    "obsidian-spaced-repetition",
    "obsidian-tasks-plugin",
    "office-suite",
    "omnisearch",
    "onlyoffice",
    "open-tab-settings",
    "pdf-plus",
    "quickadd",
    "ribbon-organizer",
    "save-control",
    "scrolling",
    "smart-connections",
    "super-useful-sql",
    "sync-embeds",
    "sync-engine",
    "table-editor-obsidian",
    "templater-obsidian",
    "terminal",
    "text-extractor",
    "tracetime",
    "vault-explorer",

    // 无根 manifest 的合并模块（按 NOTICE/README 上游 id）
    "obsidian-advanced-uri",
    "attachments-library",
    "obsidian-binary-file-manager-plugin",
    "pixnote",
    "save-history",
    "autosave-control",

    // README 上游 id 别名（老目录快照/不同发布渠道）
    "obsidian-breadcrumb-nav",
    "obsidian-material-icon-theme",
    "obsidian-tracetime",
    "obsidian-omnisearch",
    "obsidian-text-extractor",
    "obsidian-commander",
    "obsidian-drawio",
    "obsidian-code-link",
    "obsidian-vault-explorer",
    "obsidian-onlyoffice",
    "obsidian-binary-file-manager",
]);

/** 该社区插件 id 是否已并入当前聚合插件。 */
export function isMergedPlugin(id: string | null | undefined): boolean {
    return !!id && MERGED_PLUGIN_IDS.has(id);
}

/** 供测试/统计使用，返回去重后的合并插件 id 列表。 */
export function mergedPluginIds(): string[] {
    return [...MERGED_PLUGIN_IDS];
}

export const MERGED_PLUGIN_BADGE_TEXT = "✓ 已合并";
export const MERGED_PLUGIN_BADGE_TITLE = "该插件已并入当前聚合插件；克隆/复制只用于查看或备份上游源码";