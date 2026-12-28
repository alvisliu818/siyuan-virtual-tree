// 参考资源管理（按功能并入现有插件，不新增模块目录）。
// 集中管理本插件在开发过程中参考过的 Obsidian 插件、思源插件与其他资料：
// - 内置目录来自 obsidian-my-obsidian 的 98 个子功能模块 + 已参考的思源插件；
// - 支持从本地 Obsidian 参考库 / 思源插件目录扫描并同步元数据与本地路径；
// - 状态、标签、备注、收藏、对应功能等信息保存在本插件 reference-resources.json。
import {getNativeRequire, isNodeModulesAvailable} from "./native-require";
import {gitLocalRead} from "../api/git-local";

export type ReferenceResourceType = "obsidian" | "siyuan" | "other";
export type ReferenceResourceStatus = "included" | "referenced" | "pending" | "excluded";
/** 与参考资源的协作方向：单向参考（只参考对方）/ 双向同步（双方改动互相同步）。 */
export type ReferenceSyncMode = "one-way" | "bidirectional";
/** 双向同步的当前状态：已同步 / 未同步。 */
export type ReferenceSyncStatus = "synced" | "unsynced";

export const REFERENCE_SYNC_MODE_LABELS: Record<ReferenceSyncMode, string> = {
    "one-way": "单向参考",
    bidirectional: "双向同步",
};
export const REFERENCE_SYNC_MODE_ORDER: ReferenceSyncMode[] = ["one-way", "bidirectional"];
export const REFERENCE_SYNC_STATUS_LABELS: Record<ReferenceSyncStatus, string> = {
    synced: "已同步",
    unsynced: "未同步",
};
export const REFERENCE_SYNC_STATUS_ORDER: ReferenceSyncStatus[] = ["unsynced", "synced"];

export interface ReferenceResource {
    id: string;
    name: string;
    type: ReferenceResourceType;
    /** 上游插件 id / 模块目录名 / 资源标识。 */
    sourceId: string;
    description: string;
    author: string;
    version: string;
    license: string;
    url: string;
    localPath: string;
    status: ReferenceResourceStatus;
    tags: string[];
    note: string;
    /** 对应本插件功能 / 并入位置。 */
    feature: string;
    /** 参考任务类型（功能迁移 / 功能补齐 / 缺陷修复 / 调研审计…）。 */
    taskType: string;
    /** 参考完成时间，本地时间 YYYY-MM-DDTHH:mm。 */
    completedAt: string;
    /** 已参考的上游功能清单（多行文本）。 */
    referencedFeatures: string;
    /** 参考时依据的上游版本。 */
    referenceVersion: string;
    /** 参考时依据的上游提交（Git hash）。 */
    referenceCommit: string;
    /** 还有哪些功能没参考（多行文本）。 */
    unreferencedFeatures: string;
    /** 参考完成之后上游新增的提交列表（多行文本）。 */
    newCommits: string;
    /** 参考完成之后上游新增的功能（多行文本）。 */
    newFeatures: string;
    /** 参考完成之后上游发布的新版本。 */
    newVersion: string;
    /** 协作方向：默认单向参考；双向同步的条目会在列表与详情里标记方向。 */
    syncMode: ReferenceSyncMode;
    /** 双向同步状态：已同步 / 未同步。 */
    syncStatus: ReferenceSyncStatus;
    /** 双向差异说明（本插件相对对端的差异，多行文本）。 */
    syncDiff: string;
    /** 本插件侧相关提交（多行文本，每行一条）。 */
    syncCommits: string;
    favorite: boolean;
    /** 是否来自内置目录（恢复内置目录时用于重新补种）。 */
    builtin: boolean;
    createdAt: number;
    updatedAt: number;
}

export interface ReferenceResourceSettings {
    version: 1;
    /** 是否已经种过内置目录；用户清空后不会再次自动灌入。 */
    seeded: boolean;
    resources: ReferenceResource[];
    obsidianRoot: string;
    siyuanRoot: string;
    showDescriptions: boolean;
    defaultStatus: ReferenceResourceStatus;
}

export interface ReferenceResourceFilter {
    query: string;
    type: ReferenceResourceType | "all";
    status: ReferenceResourceStatus | "all";
    tag: string | null;
    favoritesOnly: boolean;
    taskType: string | null;
}

export interface ScannedReferenceResource {
    type: ReferenceResourceType;
    sourceId: string;
    name: string;
    description: string;
    author: string;
    version: string;
    license: string;
    url: string;
    localPath: string;
    tags: string[];
}

export interface MergeScanResult {
    added: number;
    updated: number;
    unchanged: number;
}

export interface ImportReferenceResult {
    added: number;
    updated: number;
}

export interface BuiltinReferenceSeed {
    type: ReferenceResourceType;
    sourceId: string;
    name: string;
    description: string;
    author: string;
    version: string;
    license: string;
    url: string;
    tags: string[];
    feature: string;
    status: ReferenceResourceStatus;
    note: string;
    taskType?: string;
    completedAt?: string;
    referencedFeatures?: string;
    referenceVersion?: string;
    referenceCommit?: string;
    unreferencedFeatures?: string;
    newCommits?: string;
    newFeatures?: string;
    newVersion?: string;
    syncMode?: ReferenceSyncMode;
    syncStatus?: ReferenceSyncStatus;
    syncDiff?: string;
    syncCommits?: string;
}

type BuiltinReferenceOverride = {
    status?: ReferenceResourceStatus;
    note?: string;
    taskType?: string;
    completedAt?: string;
    referencedFeatures?: string;
    referenceVersion?: string;
    referenceCommit?: string;
    unreferencedFeatures?: string;
    newCommits?: string;
    newFeatures?: string;
    newVersion?: string;
    syncMode?: ReferenceSyncMode;
    syncStatus?: ReferenceSyncStatus;
    syncDiff?: string;
    syncCommits?: string;
};

type BuiltinSeedTuple = [string, string, string, string, string, string, string, string[], string];

export const REFERENCE_RESOURCES_STORAGE_FILE = "reference-resources.json";
export const DEFAULT_OBSIDIAN_REFERENCE_ROOT = "E:\\HOME\\Code\\obsidian\\obsidian-my-obsidian";

export const REFERENCE_TYPE_LABELS: Record<ReferenceResourceType, string> = {
    obsidian: "Obsidian 插件",
    siyuan: "思源插件",
    other: "其他资料",
};

export const REFERENCE_STATUS_LABELS: Record<ReferenceResourceStatus, string> = {
    included: "已并入",
    referenced: "参考中",
    pending: "待参考",
    excluded: "已排除",
};

export const REFERENCE_STATUS_ORDER: ReferenceResourceStatus[] = ["included", "referenced", "pending", "excluded"];
export const REFERENCE_TYPE_ORDER: ReferenceResourceType[] = ["obsidian", "siyuan", "other"];

/** 任务类型建议项；界面输入框支持自由填写其他类型。 */
export const REFERENCE_TASK_TYPES = [
    "功能迁移",
    "功能补齐",
    "缺陷修复",
    "界面优化",
    "性能优化",
    "调研审计",
    "版本同步",
    "其他",
];

// 口径：title|上游|说明|作者|版本|许可|链接|标签|对应功能
// 由参考仓库 modules/*/manifest.json、package.json、README 与 LICENSE 汇编而成。
const BUILTIN_OBSIDIAN_SEEDS: BuiltinSeedTuple[] = [
    ["abstract-folder","Abstract Folder","动态虚拟文件夹，按规则灵活组织笔记","Erfan Rahmani","1.14.0","GPL-3.0","",["工具","Obsidian 插件"],"虚拟文档树 / 虚拟分类"],
    ["advanced-canvas","Advanced Canvas","Supercharge your canvas experience. Create presentations, flowcharts and more.","mika-dev","7.1.3","GPL-3.0","",["视觉","Obsidian 插件"],""],
    ["advanced-rename-and-delete-handler","Advanced Rename and Delete Handler","Handles renames and deletes for the whole vault in one place: updates links, moves attachment files and folders, and cleans up what a deletion leaves behind.","mnaoumov","2.3.0","MIT","https://github.com/mnaoumov/obsidian-advanced-rename-and-delete-handler",["编辑","Obsidian 插件"],""],
    ["advanced-tables","Advanced Tables","Improved table navigation, formatting, manipulation, and formulas.","Tony Grosinger","0.23.2","GPL-3.0","",["其他","Obsidian 插件"],""],
    ["advanced-uri","Advanced Uri","Advanced URI v2.2.1 (Vinzent03, MIT) absorbed into obsidian-my-obsidian — see NOTICE.md. Dev deps only: the module is bundled by the ROOT esbuild.mjs via the require bridge and type-checked by its own tsconfig.","","2.2.1","MIT","",["工具","Obsidian 插件"],""],
    ["ai-image-analyzer","AI Image Analyzer","用 AI 给图片生成关键词并反查（第三方）","Swaggeroo","1.2.1","GPL-3.0","",["AI","Obsidian 插件"],"图片 AI 索引"],
    ["attachment-manager","Attachment Manager","监听二进制附件并生成 metadata note，支持 PDF/EXIF、回填、导入、未链接扫描与 Bases 索引","","","","https://github.com/compadrejunior/attachments-library",["文档","Obsidian 插件"],"附件管理"],
    ["audio-player","Audio Player","Click timestamps in transcription documents to seek and play the embedded audio/video, with a fully custom player, sticky media, subtitles, keyboard shortcuts, explicit multi-recording bindings and a floating player that survives view switches.","Blontern","1.0.0","MIT","",["视觉","Obsidian 插件"],""],
    ["audio-recorder","Advanced Audio Recorder","Record, play, and transcribe audio in your vault: multi-track recording, a waveform player with bookmarks, format conversion, cleanup, and speech-to-text (Whisper, Deepgram, Gemini, offline).","Anatol Khmialeuski","2.3.5","MIT","",["视觉","Obsidian 插件"],""],
    ["better-manager","Better Manager","插件管理器：分组、标签、备注、自定义显示名、搜索筛选与批量启停","","","","",["系统","Obsidian 插件"],"插件管理器"],
    ["better-markdown-links","Better Markdown Links","Adds support for angle bracket links, manages relative links properly, converts links in bulk, and demotes embeds to plain links.","mnaoumov","6.4.0","MIT","",["编辑","Obsidian 插件"],""],
    ["blue-topaz","Blue Topaz","Obsidian 主题与样式参考模块","WhyI & Pkmer","2026120101.0.2","MIT","",["其他","Obsidian 插件"],""],
    ["breadcrumb","Breadcrumb Nav","笔记顶部面包屑（文件 › 标题/块层级）","","1.0.0","MIT","",["编辑","Obsidian 插件"],"文档面包屑"],
    ["browser","Browser","多标签 webview 浏览器、书签、历史、下载、剪藏","alvisliu","0.1.0","MIT","",["工具","Obsidian 插件"],"浏览器套件"],
    ["cm-chs-patch","Chs Patch","编辑器中文分词，兼作 Omnisearch 分词引擎（第三方）","AidenLx","1.14.0","MIT","https://github.com/AidenLx/cm-chs-patch",["编辑","Obsidian 插件"],"中文分词与排版"],
    ["code-editor","Code Editor","代码文件编辑与外部代码视图（Monaco）","","","","",["编辑","Obsidian 插件"],"多标签 Monaco 代码编辑器"],
    ["code-link","Code Link","笔记里链接代码文件：悬停/嵌入预览、按符号链接与标签搜索（第三方）","observerw","1.0.4","MIT","https://github.com/observerw/obsidian-code-link",["编辑","Obsidian 插件"],"代码文件链接与嵌入"],
    ["commander","Commander","可视化整理 ribbon、编辑器/文件右键菜单、状态栏、页面头部、文件树与空状态（第三方，预构建产物接入）","jsmorabito & phibr0","0.7.1","MIT","https://github.com/phibr0/obsidian-commander",["工具","Obsidian 插件"],"命令面板 / 菜单整理"],
    ["config-profiles","Config Profiles","配置方案管理、配置快照与恢复","","","","",["系统","Obsidian 插件"],"维护中心 / 配置快照"],
    ["css-editor","CSS Editor","CSS 片段管理：创建、切换、删除、启停 .obsidian/snippets 下片段（第三方，预构建产物接入）","Zachatoo","1.15.0","MIT","https://github.com/Zachatoo/obsidian-css-editor",["外观","Obsidian 插件"],"CSS 片段"],
    ["current-view","Current View","按文件夹/文件名/标签/frontmatter 自动切换阅读、实时预览、源码视图（第三方，源码直连）","Lucas Ostmann","1.6.4","MIT","https://github.com/luceast/obsidian-current-view",["编辑","Obsidian 插件"],"视图模式自动规则"],
    ["custom-attachment-location","Custom Attachment Location","Customize attachment location with variables({{noteFileName}}, {{date:format}}, etc) like typora.","mnaoumov (created by RainCat1998)","16.0.0","MIT","https://github.com/mnaoumov/obsidian-custom-attachment-location",["其他","Obsidian 插件"],""],
    ["dataview","Dataview","Complex data views for the data-obsessed.","Michael Brenan <blacksmithgu@gmail.com>","0.5.68","MIT","https://github.com/blacksmithgu/obsidian-dataview",["数据","Obsidian 插件"],""],
    ["diagnostics","Diagnostics","汇总环境、索引、数据文件与最近错误生成可复制诊断报告","","","","",["系统","Obsidian 插件"],"插件诊断"],
    ["doc-assist","Doc Assist","文档加工流水线：剪藏清洗、关键内容筛选、中英空格/标点、删区间","alvisliu","0.2.0","MIT","",["编辑","Obsidian 插件"],"文档要点 / 文档清洗"],
    ["drawio","Drawio","代码块/嵌入/独立 .drawio 文件的 draw.io 图预览与编辑（第三方，预构建产物接入）","doge-liang","0.7.2","MIT","https://github.com/doge-liang/obsidian-drawio",["视觉","Obsidian 插件"],"Draw.io 集成"],
    ["easy-sync","EasySync","双向 OneDrive 同步：冲突保护、移动端支持与设置/插件同步（第三方，源码快照收编）","Jiao Yingxing","1.7.1","MIT","https://github.com/jiaoyingxing/easy-sync",["同步","Obsidian 插件"],"OneDrive 同步"],
    ["editing-toolbar","Editing Toolbar","Markdown 格式工具条、自定义命令、正则替换命令、AI 改写预设与内联补全","Cuman","4.1.15","MIT","https://github.com/cumany/obsidian-editing-toolbar",["编辑","Obsidian 插件"],"编辑工具条"],
    ["excalidraw","Excalidraw","手绘白板与 Excalidraw 绘图：独立文件、.excalidraw.md、代码块/嵌入渲染、脚本引擎与库（第三方，预构建产物接入）","Zsolt Viczian","2.29.4","AGPL-3.0","https://github.com/zsviczian/obsidian-excalidraw-plugin",["视觉","Obsidian 插件"],"Excalidraw 绘图"],
    ["external-rename-handler","External Rename Handler","Handles renames made outside of the app.","mnaoumov","4.1.0","MIT","",["编辑","Obsidian 插件"],""],
    ["file-props","File Props","任意文件/文件夹自定义属性、属性浏览器与标签编辑","","","","",["数据","Obsidian 插件"],"文件属性 / 自定义属性"],
    ["find-unlinked-files","Find orphaned files and broken links","Find files that are not linked anywhere and would otherwise be lost in your vault. In other words: files with no backlinks.","Vinzent","1.11.0","MIT","",["编辑","Obsidian 插件"],""],
    ["fleurdict","FleurDict","划词/PDF 查词、AI 翻译与详解、生词本、SM-2 闪卡复习（第三方，预构建产物接入）","gibsonchan5","1.5.11","MIT","https://github.com/gibsonchan-5/fleurdict",["学习","Obsidian 插件"],"词典与生词本"],
    ["fold-anywhere","Fold Anywhere","用成对标记或按行标记折叠任意文本，支持选区折叠与自动折叠（第三方，源码直连）","Boninall","2.1.1","","https://github.com/Quorafind/Obsidian-Fold-Anywhere",["编辑","Obsidian 插件"],"区域折叠"],
    ["frontmatter-markdown-links","Frontmatter Markdown Links","Adds support for markdown links in frontmatter.","mnaoumov","3.1.0","MIT","",["编辑","Obsidian 插件"],""],
    ["heading-tools","Heading Tools","标题大纲、标题层级与编号等标题工具","","","","",["编辑","Obsidian 插件"],"文档面包屑 / 标题工具"],
    ["hearth","Hearth","A beautiful, customizable home screen for your vault — search, dashboard, and launcher in one.","ondreu","3.4.0","MIT","",["其他","Obsidian 插件"],""],
    ["hover-editor","Hover Editor","Transform the Page Preview hover popover into a floating tab.","NothingIsLost","0.11.31","MIT","",["编辑","Obsidian 插件"],""],
    ["index-core","Index Core","统一索引内核：文件、属性与 Dataview 查询读面","","","","",["数据","Obsidian 插件"],"统一索引内核"],
    ["jupyter","Jupyter Notebook","在库内查看/编辑/运行 .ipynb","alvisliu","0.1.0","MIT","",["数据","Obsidian 插件"],"Notebook 查看与编辑"],
    ["kanban","Kanban","Create markdown-backed Kanban boards in Obsidian.","mgmeyers","2.0.51","GPL-3.0","",["效率","Obsidian 插件"],""],
    ["lan-vault-sync","LAN Vault Sync","局域网库同步、冲突处理与未同步中心","","","MIT","",["同步","Obsidian 插件"],"局域网同步"],
    ["latex-delimiter-renderer","LaTeX Delimiters","渲染 \\(…\\) / \\[…\\] 公式而不改源文件（第三方）","Andreas Burger","1.0.4","MIT","https://github.com/BurgerAndreas/latex-delimiter-renderer",["编辑","Obsidian 插件"],"公式分隔符渲染"],
    ["life","Life","生活看板与个人生活管理","","","","",["效率","Obsidian 插件"],"习惯与目标 / 驾驶舱"],
    ["linter","Linter","Formats and styles your notes. It can be used to format YAML tags, aliases, arrays, and metadata; footnotes; headings; spacing; math blocks; regular markdown contents like list, italics, and bold styles; and more with the use of custom rule options as well.","Victor Tao","1.35.0","MIT","",["编辑","Obsidian 插件"],""],
    ["livesync","Self-hosted LiveSync","Community implementation of self-hosted livesync. Reflect your vault changes to some other devices immediately. Please make sure to disable other synchronize solutions to avoid content corruption or duplication.","vorotamoroz","1.0.44","MIT","",["同步","Obsidian 插件"],"CouchDB 远程同步（0.6.274 补齐核心）"],
    ["llm-hub","LLM Hub","AI assistant with chat, workflow automation, and semantic search (RAG). Supports Gemini, OpenAI, Anthropic, OpenRouter, Grok, local LLMs, and CLI backends.","takeshy","0.39.5","MIT","https://github.com/takeshy/obsidian-llm-hub",["AI","Obsidian 插件"],""],
    ["lmath","LMath","Graph functions, systems, derivatives and integrals in interactive blocks, explore the unit circle, and typeset vector notation.","Lenin","2.0.1","MIT","",["视觉","Obsidian 插件"],""],
    ["maintenance","Maintenance","维护中心运维面板：概览、配置快照、插件基线、配置包导出/对齐、空间体检、重复文件、挂载体检、虚拟树路径迁移、运行看门狗与保养计划","","","","",["系统","Obsidian 插件"],"维护中心"],
    ["material-icon-theme","Material Icon Theme","文件浏览器 Material Design 图标（第三方）","GilbertzzzZZ","1.3.3","MIT","https://github.com/gilbertzzzzz/obsidian-material-icon-theme",["外观","Obsidian 插件"],"文件树图标"],
    ["md-editor","Logseq Editor","Logseq 式块大纲编辑器（桌面端）","alvisliu","0.2.4","MIT","",["编辑","Obsidian 插件"],"Markdown 编辑器"],
    ["media-extended","Media Extended","Media(Video/Audio) Playback Enhancement for Obsidian.md","AidenLx","3.2.6","MIT","",["视觉","Obsidian 插件"],""],
    ["media-journal","Media Recorder","A dockable media recorder for capturing webcam, screen, and audio directly into your notes.","Jackshell","1.0.7","","",["视觉","Obsidian 插件"],""],
    ["meta-bind","Meta Bind","Make your notes interactive with inline input fields, metadata displays, and buttons.","Moritz Jung","1.5.1","GPL-3.0","",["其他","Obsidian 插件"],""],
    ["momentum","Momentum Life","All-in-one life dashboard for habits, tasks, fitness, nutrition and studies, plus calendar, schedule, kanban, finance and weather views — stored as plain Markdown notes in your vault.","Jaime Nagase","0.9.0","MIT","",["效率","Obsidian 插件"],""],
    ["music-player","Music Player","Play local music files from the vault in the sidebar.","Kevin","1.3.8","MIT","https://github.com/TracingOrigins/obsidian-music-player-plugin",["视觉","Obsidian 插件"],""],
    ["myst-reader","MyST Reader","原生 Markdown 阅读与实时预览渲染 MyST 指令，不改源文件（第三方，源码直连）","yoav-palti","1.0.5","MIT","https://github.com/yoav-palti/myst-reader",["编辑","Obsidian 插件"],"MyST Reader 语法渲染"],
    ["nested-properties","Nested Properties","嵌套 YAML 属性结构化编辑","","","MIT","",["数据","Obsidian 插件"],"嵌套属性编辑器"],
    ["note-insights","Note Insights","笔记统计与洞察：字数、编辑时间与文档概览","","","","",["数据","Obsidian 插件"],"笔记统计 / 洞察"],
    ["obsidian-git","Git","库内 git 集成：自动备份、源管理视图、行作者标注（第三方，支持分离布局）","Vinzent","2.41.1","MIT","https://github.com/Vinzent03/obsidian-git",["同步","Obsidian 插件"],"Git 仓库集成"],
    ["obsidian-messages","Obsidian Messages","消息中心：记录 Notice 与提示历史，按日期查看、删除与清空","","","","",["系统","Obsidian 插件"],"消息中心"],
    ["office-suite","Office Suite","原生 WYSIWYG 编辑 DOCX/XLSX/PPTX/PDF 与 CSV/TSV：Word 富文本、表格公式、幻灯片放映、PDF 标注（第三方，预构建产物接入）","Vishal Rashmika","1.4.1","GPL-3.0-or-later","https://github.com/VishalRashmika/office-suite",["文档","Obsidian 插件"],"Office WYSIWYG 编辑"],
    ["omnisearch","Omnisearch","库内全文搜索引擎（第三方）","Simon Cambier","1.31.0","GPL-3","https://github.com/scambier/obsidian-omnisearch",["数据","Obsidian 插件"],"Omnisearch 全文搜索"],
    ["onlyoffice","OnlyOffice","用本机 Docker 中的 OnlyOffice Document Server 编辑 DOCX/XLSX/PPTX/PDF（第三方，预构建产物接入）","Jan Sandström","1.0.2","MIT","https://github.com/PixeroJan/obsidian-onlyoffice",["文档","Obsidian 插件"],"OnlyOffice 编辑器"],
    ["open-tab-settings","Open Tab Settings","Adds options to customize how tabs are opened, including open in new tab by default, preventing duplicate tabs, and more.","jesse-r-s-hines","3.2.0","MIT","",["其他","Obsidian 插件"],""],
    ["pdf-plus","PDF++","The most Obsidian-native PDF annotation tool ever.","Ryota Ushio","0.40.31","MIT","",["视觉","Obsidian 插件"],""],
    ["pdf-studio","PDF Studio","PDF 阅读、标注、页面编辑、引用与导出笔记","","","","",["文档","Obsidian 插件"],"PDF.js 阅读器与标注"],
    ["plugin-community","Plugin Community","Obsidian 社区插件市场与思源集市目录浏览、详情与 git clone 源码","","","","",["工具","Obsidian 插件"],"社区插件市场"],
    ["quickadd","QuickAdd","Quickly add new pages or content to your vault.","Christian B. B. Houmann","2.35.0","MIT","",["编辑","Obsidian 插件"],""],
    ["ribbon-organizer","Ribbon and Status Bar Organizer","Organize the ribbon and status bar: group icons, hide clutter, reorder items, and launch commands from ribbon menus.","xooooooooox","0.19.0","MIT","",["其他","Obsidian 插件"],""],
    ["save-control","Save Control","库外文件的自动保存、版本快照、未保存圆点与关闭提示（两 MIT 插件合并）","alvisliu","0.1.0","MIT","",["系统","Obsidian 插件"],"自动保存 / 快照保护"],
    ["scrolling","Scrolling","Keep the cursor centered, disable code wrapping, remember scroll position and more.","omeyenburg","1.4.0","MIT","",["编辑","Obsidian 插件"],""],
    ["shared","Shared","共享工具与公共基础能力","","","","",["系统","Obsidian 插件"],"公共基础能力"],
    ["shellcommands","Shell commands","You can predefine system commands that you want to run frequently, and assign hotkeys for them. For example open external applications. Automatic execution is also supported, and execution via URI links.","Jarkko Linnanvirta","1.0.2","GPL-3.0","",["其他","Obsidian 插件"],""],
    ["smart-connections","Smart Connections","Chat with your notes & see links to related content with Local or Remote models.","Brian Petro","3.0.80","GPL-3.0","",["AI","Obsidian 插件"],""],
    ["spaced-repetition","Spaced Repetition","Fight the forgetting curve by reviewing flashcards & entire notes using spaced repetition. Organize your flashcards into decks and learn only the cards you need to recall.","Stephen Mwangi","1.15.4","MIT","",["效率","Obsidian 插件"],""],
    ["style-settings","Style Settings","Offers controls for adjusting theme, plugin, and snippet CSS variables.","mgmeyers","1.0.9","MIT","",["其他","Obsidian 插件"],""],
    ["super-useful-sql","Super Useful SQL","Query SQLite databases that live outside your vault and read the results in a side panel. Read-only by design, with cross-database joins, an optional data dictionary, and plain Markdown exports.","serena-sheng","0.2.1","MIT","",["数据","Obsidian 插件"],""],
    ["sync-embeds","Sync Embeds","Turn static embeds into live synced blocks.","uthvah","2.0.3","MIT","",["同步","Obsidian 插件"],"同步嵌入"],
    ["sync-engine","Sync Engine","S3 / WebDAV / GDrive / Dropbox 同步，端到端加密、智能合并与冲突处理（第三方，预构建产物接入）","Hēsperus","3.4.3","MIT","https://github.com/hesprs/sync-engine",["同步","Obsidian 插件"],"云同步引擎"],
    ["tag-pages","Tag Pages","标签页面：按标签聚合与浏览笔记","","","","",["数据","Obsidian 插件"],"标签系统"],
    ["task-center","Task Center","任务中心：待办、查询、提醒、计划与复盘","","","","",["效率","Obsidian 插件"],"任务与待办 / 任务中心"],
    ["tasks","Tasks","Track tasks across your vault. Supports due dates, recurring tasks, done dates, sub-set of checklist items, and filtering.","Clare Macrae and Ilyas Landikov (created by Martin Schenck)","8.7.0","MIT","https://github.com/obsidian-tasks-group/obsidian-tasks",["效率","Obsidian 插件"],""],
    ["templater","Templater","模板引擎：类 Handlebars 语法、模板文件夹/热键、启动模板与用户脚本（第三方，预构建产物接入）","SilentVoid","2.27.0","AGPL-3.0-only","https://github.com/SilentVoid13/Templater",["编辑","Obsidian 插件"],"Templates 模板引擎"],
    ["terminal","Terminal","Integrate consoles, shells, and terminals.","polyipseity","3.28.0","AGPL-3.0-or-later","https://github.com/polyipseity/obsidian-terminal",["其他","Obsidian 插件"],""],
    ["text-extractor","Text Extractor","图片 OCR / PDF / Office 文本提取，兼作 Omnisearch 提取引擎（第三方）","Simon Cambier","0.7.0","GPL-3.0","https://github.com/scambier/obsidian-text-extractor",["数据","Obsidian 插件"],"文本提取"],
    ["time-machine","Time Machine","版本快照、历史差异比较与恢复","","","","",["系统","Obsidian 插件"],"版本历史与快照"],
    ["tine-kernel","Tine Kernel","Rust 常驻索引内核：HTTP RPC + SSE + SQLite 查询与文件属性读面","","","","",["系统","Obsidian 插件"],"未迁移（强依赖外部 Tine 运行时）"],
    ["tine-outline-editor","Tine Outline Editor","A manually opened Logseq-style outline Markdown editor powered by the Tine SolidJS editor and graph engine.","alvisliu","0.1.3","AGPL-3.0","",["编辑","Obsidian 插件"],""],
    ["tracetime","TraceTime","段落旁显示最后编辑时间（第三方，fork 维护）","QuincySx","0.2.0","MIT","https://github.com/QuincySx/obsidian-tracetime",["编辑","Obsidian 插件"],"块级最后编辑时间"],
    ["trash","Trash","回收站与安全删除/恢复","","","","",["系统","Obsidian 插件"],"回收站"],
    ["triage","Triage","待处理中心：收件箱、待分类笔记与处理流程","","","","",["效率","Obsidian 插件"],"待处理中心"],
    ["tts-reader","TTS Reader","朗读笔记与文本转语音阅读器","","","AGPL-3.0","",["媒体","Obsidian 插件"],"TTS 朗读"],
    ["unified-search","Unified Search","统一搜索：全库全文、文件名与属性检索","","","","",["数据","Obsidian 插件"],"全局搜索 / Omnisearch"],
    ["vault-explorer","Vault Explorer","frontmatter 可视化库浏览器：网格/列表/表格/动态四种版式、属性过滤与自定义过滤器（第三方）","DecafDev","1.47.4","MIT","https://github.com/decaf-dev/obsidian-vault-explorer",["数据","Obsidian 插件"],"属性可视化浏览器"],
    ["vault-lint","Vault Lint","库巡检：失效双链、空文件与问题修复","","","","",["系统","Obsidian 插件"],"失效双链与库巡检"],
    ["vault-log","Vault Log","库操作日志与变更记录","","","","",["系统","Obsidian 插件"],"操作日志 / 变更记录"],
    ["virtual-tree","Virtual Tree","虚拟文档树：挂载思源文档/笔记本与本地/网盘目录","","","","",["工具","Obsidian 插件"],"虚拟文档树"]
];

const BUILTIN_STATUS_OVERRIDES: Record<string, BuiltinReferenceOverride> = {
    maintenance: {
        status: "included",
        note: "0.6.373 对照参考 modules/maintenance 按功能补齐设备与概览能力（参考完成 2026-12-22 08:30，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：maintenance-ops 新增插件清单扫描与基线 diff（diffMaintenancePluginVersions/knownPlugins，自动检查纳入插件版本变化，快照 meta 记录插件版本map）、配置包类型与 export/load/compare/apply（conf/conf.json + 主题 + snippets + 插件版本/启用状态，应用前自动快照并对齐已安装插件启用状态）、compareMaintenanceSnapshot（与最近快照对比插件/宿主/配置差异）；mount-tree 新增 remapMountPath/remapMountPaths（旧库根到新库根迁移本地文件挂载与合并源）；新增 runtime-watchdog（longtask/错误/重复错误/JS 堆/启动耗时/慢模块，插件 onload 启动、onunload 停止）并暴露 runtimeWatchdogSnapshot；maintenance-ops-dialog 新增概览页（快照/同步/自动基线/待处理/插件变化/最近快照与快捷操作）和设备与配置包页（插件清单、配置包导入对比/导出/对齐、快照对比、挂载路径迁移、看门狗指标），维护中心默认入口与按钮改开概览。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：概览 7 页签/自动快照基线落盘 knownPlugins 与快照 meta、插件版本变化检测显示 pending=1、设备页导出配置包（kind/格式/配置/主题/snippets/插件齐全）、修改包对比四类差异、按配置包对齐写入 conf 标记/测试 snippet/插件启用状态并自动建快照、与最近快照对比显示配置差异、路径迁移写入 virtual-tree 并留快照、看门狗指标渲染；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时配置/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T08:30",
        referencedFeatures: "插件版本基线与 diff（added/removed/updated）、knownPlugins 自动更新、配置包 ConfigPack 导出/读取/比较/应用（自动快照、核心配置/主题/snippets/插件启用状态）、最近快照对比（插件/宿主/配置哈希）、虚拟树挂载路径批量迁移、运行看门狗（长任务/错误/重复错误/JS 堆/启动耗时/慢模块）、概览页与设备页。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/maintenance",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 双栏设置/设备页外壳改为目标 maintenance-ops-dialog 概览与设备页签；模块体检/模块数据切片依赖参考插件多模块宿主，目标为单插件不迁移；Obsidian community-plugins.json 写入改为思源 setPetalEnabled 对齐已安装插件；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/maintenance 无独立 manifest 版本）",
    },
    commander: {
        status: "included",
        note: "0.6.370 对照参考 modules/commander 0.7.1 按功能补齐宏循环步骤与旧版 Action 数值兼容（参考完成 2026-12-22 06:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：command-hotkeys 新增 MacroLoopStep（type loop、langKey、times 1–100），sanitizeMacroSteps 支持 loop 并兼容参考 Commander 数值枚举 Action（0 命令、1 延时、3 循环）导入；commander-macros 执行循环步骤并递归支持嵌套宏循环；macro-manager-dialog 新增循环次数输入/「添加循环」按钮及步骤渲染/修改/保存/摘要/计数。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：旧版 action:3/1/0 与 loop 混合归一、UI 新建循环宏循环执行测试命令 3 次计数=3、删除测试宏恢复；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T06:55",
        referencedFeatures: "宏循环步骤 MacroLoopStep（1–100 次、嵌套宏循环）；sanitizeMacroSteps 兼容 loop 与旧版 Action 数值 0/1/3；宏管理对话框循环次数/添加循环/渲染/保存/摘要与命令计数。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/commander 0.7.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian ribbon/状态栏/页面头部/命令面板 UI 外壳沿用目标既有命令面板与宏管理器；宏执行不模拟 Obsidian 宿主 API，复用目标命令执行器；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/commander 仍 0.7.1）",
    },
    "note-insights": {
        status: "included",
        note: "0.6.370 对照参考 modules/note-insights 按功能补齐 maxVaultFiles 配置兼容（参考完成 2026-12-22 06:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：note-insights 的 normalizeNoteInsightsSettings 同时接受 maxFiles 与参考字段 maxVaultFiles；note-insights-dialog 保存时同时写回 maxVaultFiles 兼容键，渲染上限按 maxItemsPerKind×5 夹紧 20–5000。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：预置 maxVaultFiles:640 读为 maxFiles=640，修改 777 后存储同时写回 maxFiles/maxVaultFiles=777，恢复测试存储；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T06:55",
        referencedFeatures: "maxFiles/maxVaultFiles 双向配置兼容与保存镜像；渲染上限按每类条数×5 夹紧 20–5000。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/note-insights",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 视图/设置页外观沿用目标笔记洞察对话框；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "sync-embeds": {
        status: "included",
        note: "0.6.371 对照参考 modules/sync-embeds 2.0.3 按功能补齐剩余设置与行为（参考完成 2026-12-22 07:24，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：SyncEmbedSettings/EditorConfig 新增 height（默认 auto，映射 syncEmbedsHeight）、showFocusHighlight、showHeaderHints、lazyLoadThreshold（0/100/200/500px）、enableCommandInterception、hideLinkedMentions、debugMode 及对应配置项与设置页保存/回显/恢复默认；cm6-sync-embeds 新增 parseLazyLoadThreshold/findSectionHeadingViolation/toggleMarkdownWrap/insertWikilinkAtSelection/toggleHeadingLines 纯函数与测试钩子，卡片支持 --syfe-sync-height、focusin/focusout 焦点描边、懒加载占位与 IntersectionObserver rootMargin、编辑框 Ctrl/Cmd+B/I/K/反引号格式包裹、Alt+2..6 标题切换与层级阻止/提示（非法标题输入回退并提示）、关联提及列表（反链扫描过滤自引用、点击打开来源）、debugMode 输出 [Sync Embeds] 日志；新增对应 CSS 样式。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：设置默认值/保存/reload 持久化通过，height=300px 应用 CSS 变量、focus=false 不产生 is-focused、debug 日志输出 render/mount/load/mentions；H2 段非法标题回退提示、Alt+2 阻止、Alt+3 插入并写回、Ctrl+B 包裹；双卡片同目标冲突保护；临时挂载 /data/test-0371-sub 后关联提及显示 2 条并点击来源；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T07:24",
        referencedFeatures: "embedHeight 等设置与默认重置；showFocusHighlight 焦点描边；showHeaderHints 标题层级提示与标题层级阻止；lazyLoadThreshold 懒加载占位；enableCommandInterception 格式快捷键拦截（B/I/K/反引号）；hideLinkedMentions 关联提及列表；debugMode 调试日志；Alt+2..6 标题切换与输入非法标题回退。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/sync-embeds 2.0.3",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian MarkdownView/Editor 命令 monkey-around、Notice 与 body class 切换按宿主改为 CM6 textarea 键处理、状态提示、卡片内 CSS 与 console.debug；不照搬 Obsidian 设置页/弹窗外壳；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/sync-embeds 仍 2.0.3）",
    },
    "time-machine": {
        status: "included",
        note: "0.6.372 对照参考 modules/time-machine 按功能补齐冲突扫描/忽略与 gitPath 设置（参考完成 2026-12-22 07:58，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：重写 src/utils/conflicts.ts 按 basename 识别 Dropbox (conflicted copy …)、Syncthing .sync-conflict-YYYYMMDD-HHMMSS-DEVICE、iCloud 名称 2/ (2)（要求同目录存在正本）与手动冲突标记（中文括号冲突/-冲突/.conflict/conflicted/冲突副本/冲突文件/conflict copy），originalPath 还原为去掉冲突标记的正本 basename（保留扩展名）；scanConflicts 支持 ignored 过滤并排除 _trash/、.trash/、/data/trash 与插件回收站归档，新增 isConflictIgnored；EditorConfig 新增 timeMachineGitPath、timeMachineIgnoredConflicts，config.ts 新增 getTimeMachineGitPath/getIgnoredConflicts/persistConfig/addIgnoredConflict/removeIgnoredConflict；git-local.ts 新增 gitExecutableOverride 与 setGitExecutableOverride/getGitExecutableOverride（自定义路径校验失败不回退自动探测）；index.ts 设置→工具新增 Git 可执行文件与已忽略冲突副本管理入口，新增「版本中心：扫描冲突副本」命令与冲突测试钩子；version-ui.ts 冲突列表新增「忽略」按钮并过滤忽略项，triage-dialog.ts 扫描传入忽略列表。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：7 类命名识别正确、普通文件不误报、孤立无正本与回收站归档排除、忽略后扫描减少且配置落盘、恢复后回原数量并清空忽略列表、设置页回显/管理弹窗「全部恢复」与 gitPath 保存恢复通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T07:58",
        referencedFeatures: "冲突命名识别（Dropbox/Syncthing/iCloud/手动标记）与 originalPath 修正；冲突扫描排除回收站/归档目录；ignored 冲突列表过滤与忽略/恢复；timeMachineGitPath 自定义 Git 可执行文件与校验失败不回退；版本历史冲突列表「忽略」按钮；已忽略冲突副本管理弹窗；版本中心扫描冲突副本命令。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/time-machine",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "maxSnapshots 列表上限沿用目标既有版本保留策略与逐文件版本上限，不另加参考设置；Obsidian ItemView/设置页外壳由目标版本历史对话框、待处理中心与设置页承载；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "ribbon-organizer": {
        status: "included",
        note: "0.6.372 对照参考 modules/ribbon-organizer 0.19.0 按功能补齐命令与停靠栏整条显隐（参考完成 2026-12-22 07:58，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/dock-organizer.ts 新增 ribbonVisible（持久化 dock-organizer.json）、isDockBarVisible/setDockBarVisible/toggleDockBarVisible 与 applyDockVisibility 同步 body.syfe-dock-bars-hidden，src/index.scss 新增隐藏 .layout__dockl/.layout__dockr 规则；src/index.ts 新增命令 toggleDockBars（显示/隐藏停靠栏竖条）、statusBarMax（状态栏最大显示）、statusBarDefault（状态栏默认显示，复用 setStatusBarLayout），补齐中英文 i18n。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：命令注册、切换停靠栏后 body class 与 .layout__dockl display flex→none→flex、状态栏 max/default body class 切换通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T07:58",
        referencedFeatures: "停靠栏整条显示/隐藏（ribbonVisible 持久化、syfe-dock-bars-hidden 样式、isDockBarVisible/setDockBarVisible/toggleDockBarVisible）；命令「显示 / 隐藏停靠栏竖条（Ribbon）」「状态栏最大显示」「状态栏默认显示」。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/ribbon-organizer 0.19.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 专属 Ribbon 项目拖拽排序与移动端状态栏外壳沿用目标既有停靠栏整理能力与状态栏整理实现；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/ribbon-organizer 仍 0.19.0）",
    },
    "config-profiles": {
        status: "included",
        note: "0.6.372 对照参考 modules/config-profiles 按功能补齐快速保存当前配置命令（参考完成 2026-12-22 07:58，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/components/config-profiles-dialog.ts 新增导出 saveCurrentConfigAsNewProfile(plugin)，弹出命名对话框，保存 loadConfigProfiles + addProfile(store, name, snapshotConfig(plugin), \"\") + saveConfigProfiles，空名提示「请填写方案名称」，成功提示「已保存配置方案：…」；src/index.ts 新增命令 saveConfigProfileCurrent（把当前配置保存为新的配置方案），补齐中英文 i18n。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：命令注册、弹窗保存「测试方案-0372」后 config-profiles.json 出现 1 个方案且包含完整 config 快照通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T07:58",
        referencedFeatures: "把当前配置保存为新配置方案命令与命名弹窗、快照保存与成功/空名提示。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/config-profiles",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 设置页标签与命令面板外壳沿用目标配置方案对话框与命令面板；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "abstract-folder": {
        status: "included",
        note: "0.6.357 对照参考 modules/abstract-folder 1.14.0 按功能补齐剩余设置、命令与显示语义（参考完成 2026-12-22 02:06，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：VirtualFolderSettings/read/save/defaults 新增 autoExpandChildren、autoScrollToActiveFile、expandTargetFolderOnDrop、showCycleWarning、customCreatedDateProperties/customModifiedDateProperties（扫描时优先按自定义日期属性取时间）、displayNameOrder（别名/标题/文件名/自定义属性顺序）、searchShowChildren/searchShowParents（搜索命中递归包含子级/父级）、maxMenuNameLength（显示名、重名上下文与菜单截断）、namingConflictStrategy/Separator/Order、defaultNewNotePath（根目录新建文档前缀路径）与 8 个工具栏控件显隐开关（搜索头/视图/聚焦当前/转换/折叠/展开/排序/过滤/分组/新建文档）；工具栏新增聚焦当前文档与新建根文档按钮，命令面板补齐 focus-search-bar/clear-active-group/focus-active-file/create-group-with-active-file/create-abstract-child/manage-groups/convert-folder-structure 共 8 条命令（复用已打开面板，未打开则先弹出），中英文文案；设置对话框新增「行为、工具栏与命名」区并回显持久化；诊断输出补充全部新设置字段；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）设置保存回读、显示名截断/重名上下文、搜索递归子父级、自定义日期属性、默认新建路径、8 条命令注册与面板工具栏显隐切换通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:06",
        referencedFeatures: "行为设置（自动展开子级、自动滚动到当前、拖放展开目标、循环警告）；自定义创建/修改日期属性；显示名顺序与重名上下文/分隔符/顺序、最大菜单名长度；搜索包含子级/父级；工具栏各项显隐与聚焦当前/新建根文档按钮；默认新建文档路径；8 条命令面板命令与设置对话框回显持久化；诊断导出新字段。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/abstract-folder 1.14.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian View/WorkspaceLeaf 注册、ribbon 图标、设置页标签外观与移动端壳；复用现有虚拟文件夹面板、浮层与页签宿主；不新增模块目录或独立插件，不编辑 .sy。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/abstract-folder 仍 1.14.0）",
    },
    breadcrumb: {
        status: "included",
        note: "0.6.357 对照参考 modules/breadcrumb 1.0.0 按功能补齐标题面包屑剩余设置与代码文件面包屑（参考完成 2026-12-22 02:06，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：MdHeadingCrumbSettings 新增 sticky、followCursor、hoverDelayMs、codeBreadcrumb 并加入设置面板控件与持久化；标题栏应用 is-sticky、悬停展开改用 hoverDelayMs、followCursor=false 时不随选区更新；移植 codeOutline 缩进块头（`:`/`{` 结尾）解析为 buildCodeCrumbsAtLine，新增 enableCodeBreadcrumb 在代码页签顶部显示可点击层级路径并支持粘性样式与设置变化刷新；命令面板新增标题面包屑切换显示/刷新 2 条命令及中英文文案；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）设置往返、刷新事件、命令注册、代码面包屑解析与点击跳转通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:06",
        referencedFeatures: "sticky 粘性面包屑；followCursor 跟随光标开关；hoverDelayMs 悬停延迟；codeBreadcrumb 代码文件缩进面包屑解析/渲染/点击跳转；切换显示与刷新命令；设置面板控件与持久化。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/breadcrumb 1.0.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian MarkdownView/ItemView 注入与 CodeMirror 扩展壳，按现有思源 Markdown 页签（标题面包屑）与 Monaco 代码页签宿主适配；不解析或编辑 .sy 原生文档。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/breadcrumb 仍 1.0.0）",
    },
    triage: {
        status: "included",
        note: "0.6.357 对照参考 modules/triage 按功能补齐 triage-scan-lint 独立命令（参考完成 2026-12-22 02:06，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：openTriageDialog 新增 autoScanLint 选项，命令「待处理中心：扫描库问题」打开后自动调用库巡检扫描并汇总到待处理列表，补齐中英文命令文案；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）命令注册与打开自动扫描通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:06",
        referencedFeatures: "triage-scan-lint 命令：打开待处理中心并立即扫描库问题（调用库巡检扫描）。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/triage",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian 视图/收件箱处理流外观；复用现有待处理中心浮层与库巡检扫描实现。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "vault-lint": {
        status: "included",
        note: "0.6.357 对照参考 modules/vault-lint 按功能补齐 vault-lint-report 独立命令（参考完成 2026-12-22 02:06，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：openVaultLintDialog 新增 autoReport 选项，命令「库巡检：扫描并导出报告」打开后自动扫描并写出 /data/Diagnostics/库巡检-<时间>.md 报告并打开，补齐中英文命令文案；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）命令注册、自动扫描与报告写盘打开通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:06",
        referencedFeatures: "vault-lint-report 命令：扫描库巡检问题并导出 Markdown 报告后打开。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/vault-lint",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian 独立报告视图外观，复用现有库巡检对话框、报告格式化与写盘逻辑。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "vault-log": {
        status: "included",
        note: "0.6.357 对照参考 modules/vault-log 按功能补齐 vault-log-record-now 独立命令（参考完成 2026-12-22 02:06，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：命令「库变更日志：立即记录快照」调用 recordVaultLog(plugin, \"manual\", {force:true}) 强制打点当前库快照并提示结果，补齐中英文命令文案；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）命令注册与强制记录返回通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:06",
        referencedFeatures: "vault-log-record-now 命令：立即强制记录库变更日志快照并提示。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/vault-log",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian 状态栏与视图壳，复用现有记录库日志与日志对话框。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    kanban: {
        status: "included",
        note: "0.6.349 对照参考 modules/kanban 2.0.51 预构建包（无源码目录）按功能补齐看板设置与渲染语义（参考完成 2026-12-21 22:46，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：设置块新增 move-tags/move-dates（标签与日期从标题剥离为独立行，关闭时保留原样）、date-time-display-format、tag-colors（#标签 | 文字色 | 背景色，支持父标签继承与 CSS 颜色校验）、date-colors（today/overdue/upcoming/精确日期时间，兼容 isToday/isBefore/isAfter 字段）、list-collapse（泳道折叠持久化，增删移动泳道同步索引）、inline-metadata-position（正文下方/操作栏下方）、full-list-lane-width（列表泳道全宽/固定宽）；新增 parseKanbanCardTags/stripKanbanCardTags/stripKanbanCardDateTokens/resolveKanbanTagColor/resolveKanbanDateColor/formatKanbanDateBadge 与颜色行解析格式化；卡片渲染彩色标签行（点击筛选）、日期时间徽章配色，设置弹窗补齐控件并写回 %% kanban:settings %% ；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）渲染、配色继承、设置切换、折叠持久化与保存写回通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T22:46",
        referencedFeatures: "move-tags/move-dates 标签与日期独立显示；tag-colors 标签配色与父标签继承/点击筛选；date-colors 今日/逾期/即将到期/精确日期时间配色；date-time-display-format；list-collapse 泳道折叠持久化；inline-metadata-position 元数据位置；full-list-lane-width 列表全宽；设置弹窗颜色多行编辑与写回。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/kanban 2.0.51（仅预构建 main.cjs/styles.css）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "上游仅提供预构建包，未照搬其 CSS 主题/拖拽库内部实现与全部插件设置页外观；沿用现有 HTML5 拖拽与当前样式；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/kanban 仍 2.0.51）",
    },
    "custom-attachment-location": {
        status: "included",
        note: "0.6.350 对照参考 modules/custom-attachment-location 16.0.0 按功能补齐附件命令套件（参考完成 2026-12-21 23:22，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/attachment-commands.ts（普通工具文件，不新增模块目录），提供当前笔记/当前文件夹/全库收集附件、当前笔记附件目录/全库删除未引用附件（预演/确认/移入回收站）、当前笔记内部链接转相对路径、定位附件文件夹、由附件查找并打开所属笔记、把附件移动到所属笔记规则目录并同步改写其它笔记引用、原始附件名记录（记住当前名/清理失效/清空/显示列表）；扩展 src/utils/attachment-organize.ts 新增 convertMarkdownLinksToRelative、findMarkdownNotesReferencingAttachment、rewriteAttachmentReferences，跳过围栏代码与行内代码、支持任意 Markdown 链接目标、跳过附件 sidecar 元数据笔记、按原始目标词法匹配旧路径以在移动后继续改写其它笔记；src/index.ts 注册 13 条命令并暴露对应插件 API，补齐中英文 i18n；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）链接转相对路径、当前笔记收集、当前附件目录未引用附件预演与回收站删除、移动附件并改写多篇笔记引用、反向打开所属笔记、原始名记录/清理/显示通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T23:22",
        referencedFeatures: "collectAttachmentsInActiveFile/InCurrentFolder/InVault；deleteUnusedAttachmentsInFile/InVault（预演与回收站）；convertActiveLinksToRelative；goToAttachmentFolder；goToOwningNote；moveAttachmentToProperFolder；rememberCurrentNameAsOriginal/pruneOriginalAttachmentNamesCommand/forget/show；13 条命令与插件 API、中英文文案；Markdown 链接相对化与其它笔记引用同步改写。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/custom-attachment-location 16.0.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian 命令面板/快捷键壳与右键菜单外观；复用现有 organizeMarkdownAttachments、findUnusedAttachments、回收站与外部打开实现；链接改写仅针对 Markdown 笔记，不解析或编辑 .sy 原生文档，附件 sidecar 元数据笔记不作为所属笔记。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/custom-attachment-location 仍 16.0.0）",
    },
    "current-view": {
        status: "included",
        note: "0.6.350 对照参考 modules/current-view 1.6.4 按功能补齐开关与自定义图标设置（参考完成 2026-12-21 23:22，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：CurrentViewSettings 新增 ignoreAlreadyOpen、ignoreForceViewAll、iconReading、iconLive、iconSource（默认 📖/✎/</>），sanitizeSettings 校验布尔并限制图标文本长度；新增 isCurrentViewNoteOpenElsewhere 与 resolveCurrentViewOpenMode，在 Markdown 页签初始化与内容加载阶段统一按「已打开同名笔记跳过规则」「无规则保持当前模式/回退默认」解析；current-view 弹窗新增两个复选框与三个图标输入框，锁徽标使用自定义图标并做 HTML 转义，补齐样式；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）默认/保存设置、弹窗五个新控件渲染与保存、同名笔记 ignoreAlreadyOpen=false/true 时分别应用源码规则与回退阅读默认模式通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T23:22",
        referencedFeatures: "ignoreAlreadyOpen 同名笔记已打开跳过规则；ignoreForceViewAll 无规则时不强制回退默认视图；iconReading/iconLive/iconSource 文件树锁图标自定义与保存；设置弹窗复选框/图标输入与持久化。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/current-view 1.6.4",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian openedFiles 事件与 WorkspaceLeaf 状态机改为插件已打开 Markdown 页签与当前元素判定；ignoreForceViewAll 按目标默认模式架构适配；不照搬 Obsidian 设置页外观与命令壳。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/current-view 仍 1.6.4）",
    },
    "media-journal": {
        status: "included",
        note: "0.6.367 对照参考 modules/media-journal 1.0.7 按功能补齐视频嵌入渲染、拖拽/键盘缩放与宽度持久化（参考完成 2026-12-22 05:35，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/media-video-embed.ts（独占行视频嵌入解析 `![alt|N](path)` / `![[path|N]]` / 单行 `<video ...></video>`、宽度归一 120–2000px 默认 400、rewriteVideoEmbedWidth 保留缩进/标题/HTML 属性、videoEmbedMarkdown 生成视频嵌入且非法宽度省略 `|N`、非视频后缀返回 null）；新增 src/editor/cm6-video-embed.ts（Prec.highest StateField 渲染 div.syfe-cm-video-embed + 原生 video controls playsinline + resize 手柄，跳过围栏代码与 MyST `:::` 行；读取媒体偏好 preload/volume；相对路径经 blob URL 并保留 #fragment；手柄指针拖拽与左右方向键 ±10px 实时改宽，pointerup/键盘通过 CM6 dispatch 写回源行；wrap.__syfeVideoEmbed 测试钩子）；cm6-markdown.ts 在 mediaEmbed 分支先挂载视频嵌入扩展；media-recorder-dialog.ts 工具栏新增 #syfe-recorder-embed-width 并让视频保存走 videoEmbedMarkdown；index.ts 新增视频嵌入解析/重写/生成测试钩子。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）三类嵌入渲染与初始宽度、preload/volume、方向键与拖拽写回、保存落盘、录音弹窗输入属性与纯函数边界全部通过；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：Obsidian Markdown postprocessor 与弹窗外观由目标 CM6 widget/录音弹窗既有体系承接，不新增模块目录或独立插件。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T05:35",
        referencedFeatures: "视频嵌入三种语法解析与宽度重写；CM6 独占行视频 widget 原生控件、blob 相对路径与 fragment 保留；媒体偏好 preload/volume 应用；指针拖拽 120–2000px 与左右方向键 ±10px 缩放并写回 Markdown；录音弹窗嵌入宽度输入与 videoEmbedMarkdown 生成；解析/重写/生成测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/media-journal 1.0.7",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian Markdown postprocessor、设置页/弹窗外观与宿主扩展壳；沿用目标 CM6 widget、录音弹窗与媒体偏好体系；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/media-journal 仍 1.0.7）",
    },
    "myst-reader": {
        status: "included",
        note: "0.6.367 对照参考 modules/myst-reader 1.0.5 按功能补齐源码编辑按钮、选中展开源码、raw HTML 自动重载与库内相对路径（参考完成 2026-12-22 05:35，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：cm6-myst.ts Widget 增加可编辑态「编辑」按钮 `.syfe-myst__edit`（点击将选区移至指令源码起点）、主选区与 MyST 块重叠时跳过 replace 装饰展开源码且移出恢复、阅读模式隐藏按钮且不展开；raw HTML iframe 监听 syfe:files-changed/syfe:note-saved（150ms 防抖）并 2000ms 轮询 mystRawFileTargets，内容变化重渲染并重跑 sanitize/renderKatex/resolveImages；iframe 高度夹紧 160–12000px；修复 Widget 字段名 editable 与 CM6 只读 getter 冲突（改名 sourceEditable）；myst.ts 的 resolveMystRawFile 允许库内 `..` 相对路径（识别 /data/、工作空间 data、Windows 盘符根与 POSIX 根，禁止越出库根及空栈 `..`），仍拒绝绝对路径/非 .html/.htm/控制字符，新增 mystRawFileTargets；index.ts 新增 resolve/targets 测试钩子。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）note/raw 渲染、raw 事件热更新与轮询更新、编辑按钮展开/恢复与阅读模式隐藏、iframe 高度变化、库内 `..` 解析与越根/绝对路径/非 HTML 拒绝全部通过；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：其余 Obsidian 样式与宿主事件由目标 CM6 渲染与自定义事件替代，不新增模块目录或独立插件。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T05:35",
        referencedFeatures: "可编辑态 MyST 编辑按钮；主选区与块重叠展开源码、移出恢复；阅读模式隐藏编辑按钮与不展开；raw HTML iframe 文件事件防抖与 2 秒轮询自动重载（重新 sanitize/KaTeX/图片解析）；raw iframe 高度 160–12000px；库内 `..` 相对路径解析与越根/绝对路径/非 HTML 拒绝；mystRawFileTargets 与测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/myst-reader 1.0.5",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian 其余样式与宿主事件壳，沿用目标 CM6 widget、自定义文件事件与 sanitize/渲染管线；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/myst-reader 仍 1.0.5）",
    },
    "media-extended": {
        status: "included",
        note: "0.6.366 对照参考 modules/media-extended 3.2.6 按功能补齐剩余播放/字幕/加载偏好（参考完成 2026-12-22 05:08，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/media-prefs.ts 新增 defaultVolume（0–100，默认 80）、speedStep（0.05–2，默认 0.1）、loadStrategy（eager/play，默认 eager）、enableSubtitle（默认 false）、defaultLanguage（空=跟随系统，归一为小写 BCP47 风格）、subtitleFolderPath（相对 /data 归一为 /data/...）及归一/语言候选辅助；src/utils/lyrics.ts 支持字幕目录与 <stem>.<lang>.<ext> 语言优先解析（完整 locale 与基础语言候选，回退同名文件）；src/utils/media-subtitles.ts 按 enableSubtitle/字幕目录/默认语言加载并暴露 isEnabled；src/components/media-shortcut-dialog.ts 新增「播放与字幕」区并接入保存与全部恢复默认；src/tabs/media-tab.ts、src/editor/cm6-media-embed.ts、src/editor/cm6-media-playlist.ts 应用初始音量与预加载策略、视频 srclang、默认字幕按钮态与 speedStep 细步进倍速；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）媒体对话框保存/持久化/恢复默认、音频页签与嵌入媒体初始 volume=0.35/preload=none/仅中文字幕、倍速 0.25 步进通过，tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n" + "0.6.365 对照参考 modules/media-extended 3.2.6 按功能补齐记笔记模板、截图格式/质量/目录与录制中时间戳占位符（参考完成 2026-12-22 04:40，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/media-note-templates.ts（默认模板、timestampOffset 归一 -10..10 两位小数、formatMediaClock/applyTimestampOffset/buildMediaTimestampLink/renderTimestampTemplate/renderScreenshotEmbedTemplate/renderScreenshotTemplate/recordingPlaceholder/replaceRecordingPlaceholders/resolveRecordingPlaceholderLink 等）；src/utils/media-prefs.ts 扩展 timestampTemplate、screenshotTemplate、screenshotEmbedTemplate、timestampOffset、insertBefore、screenshotFormat（png/jpeg/webp）、screenshotQuality（0.1–1）、screenshotFolderPath；src/components/media-shortcut-dialog.ts 新增「记笔记模板」设置区并接入保存与全部恢复默认（textarea 以 DOM 赋值保留前导换行）；src/utils/media-screenshot.ts 按格式/质量输出（jpeg→.jpg）并支持资产目录；src/tabs/media-tab.ts 插入时间戳/截图/截图嵌入描述接入模板、偏移、before 与截图设置；src/components/media-recorder-dialog.ts 工具栏新增「时间戳」按钮，录制中写入 %%REC_<start>_<offset>%% 占位符并在保存（含自动分片）后回填为带 ?t= 的时间链接，资源路径归一到 /data 后生成 file:// 链接；src/tabs/markdown-tab.ts 与 src/editor/cm6-markdown.ts 支持 insertMarkdown/insertAtCursor 的 before 插入及 replaceRecordingPlaceholdersInMarkdown 页签模型整篇替换保存与磁盘回退；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）36/36 项通过，tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n" + "0.6.350 对照参考 modules/media-extended 3.2.6 按功能补齐播放倍速命令族（参考完成 2026-12-21 23:22，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/tabs/media-tab.ts 新增 resetRate、stepPresetRate、stepFineRate 动作并接入 runAction 的 resetRate/increaseRate/decreaseRate/increaseRateFine/decreaseRateFine（预设档位相邻升降、±0.1 微调四舍五入两位、范围 0.05–16）；src/index.ts 注册 mediaResetSpeed、mediaIncreaseSpeed、mediaDecreaseSpeed、mediaIncreaseSpeedFine、mediaDecreaseSpeedFine、mediaSetSpeed 六条命令并补齐中英文 i18n，setSpeed 通过输入倍速调用 setRate；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）音频页签初始 1.0→重置 1.0→预设升 1.25→预设降 1.0→微调升 1.1→微调降 1.0/0.9→setRate 2.5→重置 1.0 全部通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T05:08",
        referencedFeatures: "0.6.366 播放与字幕偏好：defaultVolume（0–100，默认 80）、speedStep（0.05–2，默认 0.1）、loadStrategy（eager 默认 / play）、enableSubtitle（默认 false）、defaultLanguage（空=跟随系统，小写 BCP47 风格归一）、subtitleFolderPath（相对 /data 归一为 /data/...）；设置对话框「播放与字幕」区保存/回显/全部恢复默认；媒体页签/CM6 嵌入媒体/播放列表初始音量与 preload 策略；字幕目录与语言优先加载（<stem>.<lang>.{lrc,srt,vtt,ass}、完整 locale 与基础语言候选、回退同名文件）、视频原生字幕轨 srclang、嵌入字幕按钮默认态；细步进倍速使用 speedStep。\n0.6.365 记笔记模板：timestampTemplate（默认 \"\\n- {{TIMESTAMP}} \"）、screenshotTemplate（默认 \"\\n- !{{SCREENSHOT}} {{TIMESTAMP}} \"）、screenshotEmbedTemplate（默认 \"{{TITLE}}{{DURATION}}|50\"）、timestampOffset（-10..10 秒、两位小数夹紧）、insertBefore、screenshotFormat（png/jpeg/webp）、screenshotQuality（0.1–1）、screenshotFolderPath；设置对话框控件/保存/恢复默认/前导换行回显；插入时间戳与截图按模板、偏移、before、格式/质量/目录执行（jpeg→.jpg）；录制工具栏「时间戳」按钮写入 %%REC_开始_偏移%% 占位符，保存（含自动分片内偏移）后回填带 ?t= 的 file:// 媒体时间链接并统计回填数；资源相对路径归一 /data/...；页签 before 插入与整篇占位符替换保存。\n0.6.350 播放倍速重置；预设档位升/降；±0.1 细调升/降；直接设置倍速命令；0.05–16 范围约束与两小数归一。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/media-extended 3.2.6",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.366 未参考/宿主专属：urlMappingData、devices、defaultMxLinkClick、linkHandler、biliDefaultQuality 属 Obsidian 协议与远程播放器宿主语义，不迁移；设置并入目标媒体快捷键对话框。0.6.365 未参考/简化：模板设置并入目标媒体快捷键对话框，不照搬 Obsidian 设置页/菜单外观；不替换既有音视频播放器 UI、播放器宿主与快捷键壳，既有 PDF/视频帧截图/波形等能力保持；占位符回填优先已打开页签模型保存，未打开或只读页签回退磁盘读写；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/media-extended 仍 3.2.6）",
    },
    "nested-properties": {
        status: "included",
        note: "0.6.349 对照参考 modules/nested-properties（无独立 manifest 版本）按功能补齐 YAML 日期与块标量语义（参考完成 2026-12-21 22:46，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/nested-yaml.ts 的 parseYamlScalar 支持未加引号 ISO 日期/日期时间解析为 Date（对齐 js-yaml），新增 foldYamlBlockScalars 支持 |/> 与 -/+ chomping、缩进裁剪并折叠为 JSON 字符串，dumpScalar 日期输出 YYYY-MM-DD/ISO 时间戳，coerceScalar 布尔仅接受 true/false、null 恒为 null、date 解析回 Date 且非法输入保留原文本；src/components/nested-properties-dialog.ts 日期显示为可读格式，多行字符串改用 textarea 保留换行编辑。0.6.354 补齐 YAML 锚点/别名/合并键（参考完成 2026-12-22 00:59，任务类型：功能补齐/功能迁移，参考版本同上）：新增 YamlParseState/cloneYamlValue/splitLeadingAnchor/parseYamlAlias/applyYamlMerges，支持标量/序列/映射/行内 []/{} 的 &anchor 定义与 *alias 深拷贝引用、<<: *alias 与 <<: [*a,*b] 合并（左侧优先、显式键覆盖、只接受映射、未知别名报错）、块标量锚点前缀与同缩进嵌套序列，序列化输出展开后的规范 YAML；src/index.ts 新增 nestedYamlParseForTest/nestedYamlStringifyForTest；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）日期与块标量夹具解析/显示/修改保存通过，锚点/别名/合并优先级/行内/序列/序列映射合并/块标量/嵌套拷贝/往返通过，tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:59",
        referencedFeatures: "未加引号 ISO 日期/日期时间解析为 Date；|/> 块标量与 -/+/clip chomping、缩进裁剪；日期序列化；coerceScalar 布尔/null/date 输入转换与非法保留；属性树日期可读显示、多行字符串 textarea 编辑；YAML &anchor 定义与 *alias 引用（深拷贝）、<<: *alias / <<: [*a,*b] 合并键（左侧优先、显式键覆盖、仅映射源、未知别名报错）、块标量锚点前缀、映射键后/序列项同缩进嵌套序列、展开值规范化序列化；nestedYamlParseForTest/nestedYamlStringifyForTest 测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/nested-properties（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未引入 js-yaml 依赖，沿用现有 YAML 子集解析器，不保留 YAML 注释；锚点/别名/合并键已在 0.6.354 支持，但序列化输出展开后的规范值、不保留锚点别名；不照搬 Obsidian 宿主设置页/视图容器；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    linter: {
        status: "included",
        note: "0.6.370 对照参考 modules/linter 1.35.0 按功能补齐额外纠错词表 URL 来源（参考完成 2026-12-22 06:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：normalizeLinterExtraFilePath 接受并规范化 http(s):// URL，loadExtraMisspellings 新增可选 urlReader，默认经 fetch 读取 URL 词表（2 MB 上限、无凭据），本地路径读取保持原逻辑，linter 对话框提示支持路径或 URL。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：本地 HTTP 词表 URL 读取得到 teh/recieve/wierd 3 条纠正，缺失路径汇总失败；测试配置恢复；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.359 继续对照参考 modules/linter 1.35.0 预构建包补齐最后两项残余（参考完成 2026-12-22 02:48，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/linter.ts 新增 autoCorrectExtraFiles（规范化为工作空间路径、去重限 20 项，extractExtraMisspellingLines 从额外文件读取 Markdown 两列表格或 错误=正确 行，loadExtraMisspellings 逐文件读取并汇总成功/失败，withExtraMisspellingLines 为预览/格式化补充纠错表副本）；新增 YamlTimestampAutoUpdate 类型与 normalizeYamlTimestampAutoUpdate/yamlTimestampAutoUpdateDelayMs（never/after 5 seconds/after 10 seconds/after 15 seconds/after 30 seconds/after 1 minute）及 LinterOptions.yamlTimestampUpdateOnFileContentUpdated；新增 buildYamlTimestampOnlyConfig/updateYamlTimestampsForSavedText，保存内容时仅运行 yamlTimestamps 并强制 alreadyModified 刷新修改时间；src/components/linter-dialog.ts 新增「拼写纠错额外词表文件」多行输入与读取状态、「YAML 保存后自动更新时间」下拉并回显持久化，输入额外文件路径后异步加载并即时刷新预览；src/index.ts 监听 syfe:note-saved（onunload 移除并清理定时器），handleLinterNoteSaved 按路径防抖安排延迟任务，applyScheduledYamlTimestampUpdate 读取文件仅更新时间戳有变化才写回，提供 loadLinterExtraMisspellings/getLinterTimestampSaveTimerCount/clearLinterTimestampTimers 测试/脚本入口。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：额外词表路径归一去重与缺失文件汇总、对话框读取 1/1 文件得到 6 条纠错且预览把 teh/recieve/obsidain/wierd/adress 纠正为 the/receive/Obsidian/weird/address、新控件回显与配置持久化、固定时钟仅更新 date modified 且保留 date created/正文、syfe:note-saved 延迟 5 秒自动写回、同路径防抖为 1 个定时器、非 .md 不调度、默认 never 不调度、测试配置恢复默认、对话框关闭；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.358 继续对照参考 modules/linter 1.35.0 预构建包补齐剩余参数（参考完成 2026-12-22 02:31，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/linter.ts 新增 compactYamlInnerNewLines（compact-yaml 是否删除 frontmatter 内部空行，边界空行与行尾空白始终压缩）、yamlInsertAttributes（自定义多行 key: value 按配置顺序补入已有 frontmatter 顶部缺失键，兼容 alias/tag 单复数）、yamlSortPriorityKeys/yamlSortOrderOtherKeys（ascending/descending/none）/yamlSortPriorityAtStart（优先键置顶或保持原位）、yamlTimestampCreatedSourceOfTruth（file-system/frontmatter）与 yamlTimestampModifiedSourceOfTruth（file-system/user-or-linter-edits）、parseLocalTimestamp、applyYamlTimestamps 文件创建/修改时间校验与 LintMarkdownOptions 文件时间参数；src/components/linter-dialog.ts 新增 7 个对应控件并回显持久化；规则总数保持 74。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）内部空行保留/删除、边界压缩、自定义插入属性、优先键置顶/不置顶与升序/保持原序、非法创建时间修复、保留已有修改时间、frontmatter 其他改动时更新时间与文件时间校验、对话框 74 规则/7 控件/预览实时更新与配置持久化通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.356 对照参考 modules/linter 1.35.0 预构建包按功能补齐 Linter 剩余规则参数化（参考完成 2026-12-22 01:49，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/linter.ts 扩展 yamlTitle（titleKey/mode）、yamlTitleAlias（保留数组写法/新数组样式/保留文件名别名/辅助键追踪旧标题/清空后移除键）、escapeYamlSpecialCharacters（转义单行数组元素）、autoCorrectCommonMisspellings（忽略单词/跳过多大写单词/Markdown 表格行纠错）、noBareUrls（任意 scheme:// 裸 URI）、moveInlineFieldsToYaml（整行/括号字段处理、已存在键跳过/合并/覆盖、忽略键）、yamlTimestamps（UTC/创建修改写入开关）、moveTagsToYaml（正文保留原样/去 #/移除标签、忽略标签），normalizeLinterOptions 补齐归一并对齐参考默认值；src/components/linter-dialog.ts 新增 21 个对应控件，修改即时刷新预览并持久化；规则总数保持 74。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）全部新增规则行为、配置回显与预览实时更新、配置持久化通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T06:55",
        referencedFeatures: "0.6.370：autoCorrectCommonMisspellings.extraAutoCorrectFiles 支持 http(s) URL 词表（规范化、默认 fetch 2MB 上限、urlReader 可注入、对话框提示）；\n0.6.359：autoCorrectCommonMisspellings.extraAutoCorrectFiles 按工作空间路径读取额外纠错词表文件（Markdown 两列表格/错误=正确行、去重与失败汇总、对话框预览与状态）、yaml-timestamp 的 timestampUpdateOnFileContentUpdated 六档延迟自动更新（监听 syfe:note-saved 防抖、仅运行时间戳规则写回、unload 清理）、对话框两个新控件回显与持久化。\n0.6.358：compact-yaml.innerNewLines（是否删除 frontmatter 内部空行，边界空行与行尾空白始终压缩）、insert-yaml-attributes.textToInsert（自定义多行 key: value 按配置顺序补齐缺失键，兼容 alias/tag 单复数）、yaml-key-sort 优先键列表/其他键排序（ascending/descending/none）/优先键置顶开关、yaml-timestamp 创建时间来源（file-system/frontmatter）与修改时间来源（file-system/user-or-linter-edits）及文件创建/修改时间校验、parseLocalTimestamp、linter 对话框 7 个新控件回显与持久化。\n0.6.355：blockquote-style、strong-style、emphasis-style、align-table-columns、remove-space-before-or-after-characters、capitalize-headings、remove-trailing-punctuation-in-heading、ordered-list-style preserveStart、quote-style、yaml-timestamp 自定义键/格式；0.6.356：yaml-title 的 titleKey/mode、yaml-title-alias 的 preserveExistingAliasesSectionStyle/aliasArrayStyle/keepAliasThatMatchesTheFilename/useYamlKeyToKeepTrackOfOldFilenameOrHeading/aliasHelperKey/removeAliasKeyWhenEmpty、escape-yaml-special-characters 的 tryToEscapeSingleLineArrays、autoCorrectCommonMisspellings 的 ignoreWords/skipWordsWithMultipleCapitals 与 Markdown 表格行纠错词表、no-bare-urls 的 noBareURIs、move-inline-fields-to-yaml 的 howToHandleFullLineFields/howToHandleBracketedFields/howToHandleExistingKeys/inlineKeysToIgnore、yaml-timestamp 的 convertToUTC/dateCreated/dateModified 开关、move-tags-to-yaml 的 howToHandleExistingTags/tagsToIgnore；linter 对话框对应设置控件与持久化。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/linter 1.35.0（仅预构建 main.cjs）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "上游仅提供预构建 main.cjs，未照搬其完整设置页/Obsidian 宿主命令外壳，设置并入目标 linter 对话框；add-blank-line-after-yaml 由目标既有 frontmatter 输出统一补空行等价覆盖；表格列宽按 Unicode 显示宽度近似（中文/全角按 2 列，不引入 string-width 依赖）；额外词表支持工作空间可读文本文件与 http(s) URL（不支持 shell 命令），URL 读取 2MB 上限无凭据；自动更新时间戳仅由目标 syfe:note-saved 事件驱动并仅写回已保存文件、不替换编辑器未保存内容；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/linter 仍 1.35.0）",
    },
    "tine-kernel": {
        status: "excluded",
        note: "强依赖 Tine Rust 常驻索引内核（外部可执行、HTTP RPC/SSE/SQLite），按此前约定不迁移。",
    },
    "tine-outline-editor": {
        status: "excluded",
        note: "强依赖 Tine SolidJS 编辑器与图引擎，按此前约定不迁移。",
    },
    hearth: {
        status: "included",
        note: "既有：起始页 Hearth 卡片集（62 张，本卡片上线后共 63 张）与即时答案/第三方向导能力；外部 Gallery 数据卡不默认联网。0.6.299 对照参考 modules/hearth 3.4.0 新增独立「搜索栏」卡片（searchbar）：单行即时搜索、自定义占位符、筛选芯片与隐藏类型、快捷按钮（新建笔记 / 网页搜索）、无边框、即时答案子开关与本地偏好持久化；参考完成 2026-12-21 01:12，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T01:12",
        referencedFeatures: "独立搜索栏卡片（start-dashboard 卡片注册 searchbar）：单行输入实时检索（180ms 防抖、Enter 立即检索、空查询聚焦显示最近修改）、结果在卡片内独立展示且与主搜索卡隔离、点击结果打开文档、共享 #标签/key:value/>命令/即时答案搜索管线；设置区持久化 localStorage syfe-extra-searchbar-cfg-v1：自定义占位文字、显示/隐藏筛选芯片、逐类型芯片开关（文档/图片/音频/视频/PDF/其他）、快捷按钮（无/新建笔记预填标题/网页搜索按已选搜索引擎打开）、无边框样式、即时答案子开关（计算与单位换算/汇率/日期/时间/随机）；非法配置归一化（去重、过滤未知类型/即时项、按钮枚举回退 none、布尔严格化、占位符去空格限长）；类型选择独立持久化 syfe-extra-searchbar-type-v1，查询独立持久化 syfe-extra-searchbar-query-v1。",
        referenceVersion: "hearth@3.4.0（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 专属卡片外壳/窗口内嵌事件（Card 生命周期、Vault 适配器 API）改为思源起始页卡片注册与现有检索管线；搜索栏设置改为卡片内折叠设置区（无独立弹窗事件总线）；搜索栏结果沿用思源文档/附件/标签/即时答案检索，不实现 Obsidian 全局搜索索引内部细节；搜索结果覆盖层定位改为卡片内结果区域（适配浮动卡片/嵌入仪表盘）。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "obsidian-my-obsidian 0.2.53 / hearth 3.4.0（无新版本）",
    },
    "better-manager": {
        status: "included",
        note: "0.6.214 按功能并入为插件管理器（分组/标签/备注/自定义显示名/搜索筛选/安装插件拉取/批量启停/三栏 UI/持久化 plugin-manager.json）；0.6.325 对照 my obsidian modules/better-manager 按功能补齐平台信息与描述显示切换（参考完成 2026-12-21 09:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：PluginManagerPluginView 新增 isDesktopOnly 并按思源插件 frontends 推断「仅桌面端/桌面/移动端」在详情只读行显示；新增命令 pluginManagerToggleDescriptions 与 togglePluginManagerShowDescriptions 读取/切换/保存 showDescriptions 并提示；中英文 i18n 同步；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）命令存在、切换持久化通过；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：better-manager 主体沿用 0.6.214 已有移植。参考后上游检查：无新提交/新功能/新版本（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T09:55",
        referencedFeatures: "平台推断 isDesktopOnly 与详情平台行；showDescriptions 切换命令与持久化；Better Manager 分组/标签/备注/别名/筛选/安装插件/批量启停既有能力核对。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/better-manager（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "无新增未参考主功能（插件管理器主体沿用既有移植）。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "advanced-canvas": {
        status: "included",
        note: "0.6.360 对照参考 modules/advanced-canvas 按功能补齐画布锁定持久化与演示缩放开关（参考完成 2026-12-22 03:05，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/tabs/canvas-tab.ts 的 CanvasUiSettings 新增 disableZoom、disablePan、useUnclampedZoomWhilePresenting（默认 false，loadCanvasUiSettings 归一）；画布初始化使用 disableZoom/disablePan 初始化 lockZoom/lockPan，设置对话框新增对应 3 个复选框并在保存时同步锁状态；工具栏锁缩放/锁平移切换时 persistCanvasUiSettings 写回 localStorage；演示渲染开启 useUnclampedZoomWhilePresenting 时使用上限 10 不再被 presentMaxZoom 截断。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：真实画布设置弹窗 3 控件与标签、保存回读 disableZoom/disablePan/presentMaxZoom=0.5/unclamped=false、锁缩放时放大按钮不改变 transform、演示缩放 0.5、开启后演示缩放 8.96、工具栏解锁写回 false 并恢复按钮文案、恢复默认与清理测试设置；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T03:05",
        referencedFeatures: "disableZoom/disablePan 设置持久化与画布初始锁定、工具栏锁按钮写回设置、设置页 3 个新控件与回显；useUnclampedZoomWhilePresenting 演示缩放豁免；loadCanvasUiSettings 布尔归一；实测与清理。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/advanced-canvas（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "disableNodePopup 在目标只读模式已默认隐藏节点右键菜单；zoomToSlideWithoutPadding 由 slidePadding 数值设置等价；resetViewportOnPresentationEnd 由独立演示 overlay 天然保留主视口；canvasMetadataCompatibilityEnabled 由 enableSingleNodeLinks 单节点深链等价；canvasEncapsulationEnabled/autoResizeNodeFeatureEnabled 及样式/层级/聚焦/演示功能开关在目标对应功能始终可用；collapsedGroupPreviewOnDrag 由折叠分组拖放预览高亮覆盖；readingModeFixEnabled 为 Obsidian 宿主专属；不照搬 Obsidian 设置页外壳、不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "onlyoffice": {
        status: "included",
        note: "0.6.363 对照参考 modules/onlyoffice 1.0.2 按功能补齐新建 Office 文档命令、文档模板与本地服务绑定设置（参考完成 2026-12-22 03:45，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增命令 createNewOfficeDocument（中文「新建 Office 文档」/英文 Create New Office Document）与 onlyOfficeListOfficeFilesDebug（OnlyOffice：列出 Office 文件（调试）），插件命令总数 645；src/office/onlyoffice/templates.ts 原样内嵌参考 assets/Start.docx|Start.xlsx|Start.pptx 为 base64；src/office/onlyoffice/create-document.ts 实现文件名清理与自动补扩展名、同名唯一化、目录归一到 /data、嵌套目录创建、二进制写入、刷新文件树并打开 Office 页签；OnlyOfficeSettings 新增 promptNameOnCreate（默认 true，关闭时使用默认「未命名文档」直接创建默认 DOCX）与 restrictToLocalhost（默认 false，开启后本地服务仅绑定 127.0.0.1），settings 对话框新增对应复选框并持久化；server.ts 按 restrictToLocalhost 选择绑定地址；listOfficeFilesForDebug 递归列出 /data 下 docx/xlsx/pptx/pdf（跳过隐藏条目、最多 20000 项可截断）；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）DOCX/XLSX/PPTX 创建文件字节与参考模板 SHA256 一致、模板对话框空名校验与创建回显、关闭询问后直接创建默认 DOCX、默认名同类自动 -1、-2 后缀、目录自动创建、危险标点替换、路径 .. 归一、会话内设置保存回读、restrictToLocalhost=true 打开 DOCX 后监听地址为 127.0.0.1、调试清单与截断、命令注册 2 条通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时配置/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T03:45",
        referencedFeatures: "create-new-onlyoffice-document 新建文档命令：询问文件名/类型 DOCX-XLSX-PPTX（promptNameOnCreate 可关闭）、自动补扩展名、同名唯一化、使用 Start.docx/Start.xlsx/Start.pptx 模板创建并打开；嵌入式最小 DOCX 兜底由内嵌 Start.docx 始终可用覆盖；onlyoffice-list-office-files 调试命令递归列出 docx/xlsx/pptx/pdf 并输出控制台/提示；restrictToLocalhost 本地服务回环绑定设置；新建询问开关设置持久化。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/onlyoffice 1.0.2",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 保险库根目录与 Start.* 外部覆盖模板改为思源 /data 根目录与内嵌参考模板；同名后缀由参考的 ' (1)' 改为 '-1'（思源 3.9 内核 putFile 拒绝括号等标点，#14658），文件名额外把内核拒绝的 ()[]{}#!$%&;'~=,^@+` 替换为下划线；默认未命名使用中文「未命名文档」而非 Untitled Document；参考 htmlServerPort/callbackServerPort 双服务固定端口未迁移（目标每个 Office 页签单本地服务使用动态端口，避免多页签固定端口冲突）；useSystemSaveAs/hideDownloadAs 为 Obsidian Electron 保存/下载外壳不适用；调试清单通过 readDir 递归而非 Node fs，无独立 vault 索引对比；Obsidian 设置页/Modal 外壳不照搬，并入目标 OnlyOffice 设置页；保留目标既有 OnlyOffice 编辑/批注/只读规则能力；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/onlyoffice 仍 1.0.2）",
    },
    "advanced-tables": {
        status: "included",
        note: "0.6.346 对照参考 modules/advanced-tables 0.23.2 按功能补齐 Advanced Tables 剩余能力（参考完成 2026-12-21 20:59，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增表格导出弹窗（exportCSVModal 等价）支持包含表头开关、CSV/TSV 分隔符切换、只读文本区点击自动全选、复制到剪贴板与保存为本地文件；CSV/TSV 文本生成独立为 tableRowsToDelimited（RFC 4180 引号/分隔符/换行转义、CRLF 行结束）；新增「Pad cell width using spaces」等价设置 tableFormatPadCells（默认开启，持久化 localStorage syfe-table-format-pad-v1 并派发 syfe:table-format-pad-changed），关闭时格式化当前表格与全部表格使用 weak format（紧凑管道、去掉单元格两侧额外空格并使用紧凑分隔行）；工具栏导出按钮改为打开导出弹窗，新增命令「表格：导出当前表格为 CSV / TSV…」，保留原有直接复制 CSV 命令；修复 replaceTable 在表格变短（weak format）时使用旧文档偏移占位选区导致的 RangeError；测试钩子 tableRowsToDelimitedForTest/isTableFormatPadEnabledForTest/setTableFormatPadEnabledForTest/openTableExportDialogForTest/formatActiveTableForTest/formatAllTablesForTest/exportActiveTableCsvForTest/activeDocTextForTest；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）CSV/TSV 含/不含表头与转义、弹窗表头开关/格式切换/点击全选/复制剪贴板/保存下载内容/关闭、weak format 与 pad format 实际文档输出及恢复、当前表格真实导出通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T20:59",
        referencedFeatures: "exportCSVModal 导出弹窗：包含表头复选框、CSV/TSV 格式选择、只读文本区点击自动全选、复制（navigator.clipboard.writeText + textarea/execCommand 回退）、保存本地文件（table-<时间戳>.csv|tsv）；tableRowsToDelimited 纯函数（trim 后按需双引号包裹、引号双写、CRLF、不含表头时跳过首行）；Pad cell width using spaces 设置（默认 true、localStorage 持久化、事件通知）；tableFormatCommand/tableFormatAllCommand 使用 weak format 与 pad format；工具栏与命令面板导出入口；replaceTable 选区越界修复；测试钩子与实测。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/advanced-tables 0.23.2",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "未照搬 Obsidian exportCSVModal 原生单文本框实现，改为可切换 CSV/TSV、可切换表头、可复制与保存文件的模态框，并保留原有直接复制表格为 CSV 的命令；未迁移 Obsidian 宿主专属设置页/ribbon 图标等外壳；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/advanced-tables 仍 0.23.2）",
    },
    drawio: {
        status: "included",
        note: "0.6.347 对照参考 modules/drawio 0.7.2 按功能补齐 Drawio 剩余设置与行为（参考完成 2026-12-21 21:26，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 drawioEditorSource（online/custom，默认 online）与 drawioCustomUrl（仅 http/https，非法/留空回退 https://embed.diagrams.net/）；buildDrawioEmbedUrl 保留自定义地址已有 query 并追加 embed=1&proto=json&spin=1&configure=1&noSaveBtn=0&noExitBtn=1&lang=zh，按 drawioShowLibraries（默认 true）追加 libraries=1，按 drawioFollowTheme（默认 true）+ 思源深色主题检测追加 dark=1；消息来源校验动态加入自定义 origin；load 消息新增 modified:0 与 dark，保存成功后回执 status 消息；新增 drawioReadonlyFileView（.drawio/.dio/.drawio.svg/.drawio.png 直接只读预览）、drawioPreviewAlignment（center/left，body.syfe-drawio-align-left 与 panX=12）、drawioPreviewClickAction 的 defaultApp/viewer/none 与 drawioEditButtonAction（editor/defaultApp，内嵌预览编辑按钮与预览弹窗编辑按钮走系统默认应用）；设置页「外观」新增 7 行控件，getDrawioSettingsForTest 测试钩子；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）默认配置/设置 UI 13 行/保存回读/只读预览/左对齐/自定义地址与非法回退/来源校验/load 深色与 modified/save 回执与写回/内嵌预览对齐样式通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T21:26",
        referencedFeatures: "drawioMode online/custom 与自定义嵌入地址；followObsidianTheme→思源深色主题检测并传 dark；showLibraries→libraries=1；previewAlignment（center/left）；readonlyFileView 直接只读预览；previewClickAction（editor/defaultApp/viewer/none）；editButtonAction（editor/defaultApp）；buildEmbedQuery 等价查询参数；load 消息 autosave/modified/dark；保存后 status 回执；自定义来源消息校验。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/drawio 0.7.2",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "上游 offline 模式依赖随包分发/下载 drawio webapp，目标未分发故仅提供 online/custom 并在设置说明标注；serverPortMin/Max、serverIdleTimeout 等桌面服务托管参数不适用；Obsidian 插件宿主设置页不照搬，并入目标「外观」设置页；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/drawio 仍 0.7.2）",
    },
    tracetime: {
        status: "included",
        note: "0.6.348 对照参考 modules/tracetime 0.2.0 按功能补齐块级最后编辑时间生命周期（参考完成 2026-12-21 22:24，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：补齐 tracker.onRename/onDelete/retainOnly/onVaultModify 等价能力；src/utils/tracetime-blocks.ts 新增 renameTracetimeBlocks/renameTracetimeFolder/deleteTracetimeBlocks/deleteTracetimeFolder/onTracetimeFileOperation/reconcileTracetimeExternal/retainTracetimeOpenFiles/getTracetimeBlockStoreInfo，重命名移动删除时迁移或清理运行时索引、待落盘文本、持久化记录与备份；recompute 支持外部修改时间覆盖，flushTracetimeBlocks 仅在内容变化时轮换上一代备份与落盘，clearTracetimeBlocks 清理待处理定时器；src/index.ts 桌面 onload 监听 syfe:file-operation 并新增测试钩子 flushTracetimeBlocks/getTracetimeBlocksForTest/getTracetimeLifecycleForTest/retainTracetimeOpenTabs；src/tabs/editor-tab.ts 的 syncExternalChange 在 Markdown 重载成功后用磁盘 mtimeMs 调 reconcileTracetimeExternal；src/tabs/markdown-tab.ts 在页签关闭后延迟调用 retainTracetimeOpenTabs；src/extensions/templates.ts 的 tp.file.rename/tp.file.move 成功后派发 syfe:file-operation；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）块时间写入、文件重命名迁移哈希与时间、文件删除清理、文件夹重命名迁移嵌套记录、关闭页签释放 runtime 保留 files、外部修改按旧 mtime 重载仅变更块用外部时间且未变块保留原时间通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T22:24",
        referencedFeatures: "tracker.onRename 文件/目录重命名与移动迁移；tracker.onDelete 文件/目录删除清理；retainOnly 关闭页签释放未打开文件运行时态；onVaultModify→外部修改重载按 mtime 对齐新块并沿用已有块时间；flush 变更时才轮换备份；clear 清理待处理定时器；文件操作事件联动与测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/tracetime 0.2.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian vault.on(\"modify\")/metadataCache 事件总线改为思源 syfe:file-operation 与编辑器外部重载钩子；仅对齐 .md/.markdown 文档块时间，不解析 .sy 原生文档；文件用时统计与显示设置沿用既有实现；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/tracetime 仍 0.2.0）",
    },
    "open-tab-settings": {
        status: "included",
        note: "0.6.352 对照参考 modules/open-tab-settings 3.2.0 按功能补齐跨标签组新页签放置、Mod 点击另一标签组与 focusNewTabs（参考完成 2026-12-22 00:15，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/open-tab-settings.ts 新增 NewTabTabGroupPlacement（same/opposite/first/last）、ModClickBehavior 新增 opposite、配置 newTabTabGroupPlacement 与派生 focusNewTabs，存储版本升至 9 并兼容旧 modClickBackground/focusNewTabs，新增 getNewTabTabGroupPlacement/setNewTabTabGroupPlacement、isFocusNewTabs/setFocusNewTabs，saveState 统一映射后台打开反向值；src/utils/open-tab-placement.ts 新增 withNewTabTabGroupPlacementOverride/collectCenterWnds/activeWndElement/pickTargetWnd/firstTabHeadInWnd，openTabWithPlacement 先激活目标标签组首个页签再打开并修正 activeHead 仅取活动分屏焦点；src/dock/mount-tree-dock.ts openWithModBehavior 新增 opposite（强制新页签进入另一标签组），captureActiveHead/restoreActiveHead 按活动分屏与焦点变化恢复后台打开焦点；src/index.ts 设置页「文件与打开」新增标签组位置下拉与聚焦新页签复选框并暴露测试方法；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）配置 v9 读写与旧字段兼容、设置 UI 新行/下拉/复选框、跨标签组放置、Mod 点击 opposite 后台打开保持原活动分屏与焦点、focusNewTabs 切换新组并聚焦新页签通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.348 对照参考 modules/open-tab-settings 3.2.0 按功能补齐本机停用开关（参考完成 2026-12-21 22:24，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/open-tab-settings.ts 新增 localStorage 键 open-tab-settings:disabled-on-device 与 isOpenTabDisabledOnDevice/setOpenTabDisabledOnDevice/getOpenTabStoredState；本机停用时保留已保存配置与表单存储态，各有效行为 getter 退回宿主默认（always/preview/preventDuplicate/dedupeAcrossGroups/reuse/tabWheel/background=false，placement=end，modClick=default，maxWidth=0），applyTabWidth 移除 syfe-tab-max-width-on 与 --syfe-tab-max-width；src/index.ts 设置页「文件与打开 → 页签打开方式」改用存储态渲染并新增「在本机停用页签打开增强」复选框，新增插件方法 setOpenTabDisabledOnDevice/isOpenTabDisabledOnDevice/getOpenTabStoredStateForTest；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）复选框写入/清除 localStorage、停用回默认与移除样式、重新启用恢复存储配置通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:15",
        referencedFeatures: "0.6.352 跨标签组新页签放置 newTabTabGroupPlacement（same/opposite/first/last）、ModClickBehavior opposite、聚焦新页签 focusNewTabs（与后台打开反向映射），存储 v9 兼容读取，设置页控件与测试方法，openTabWithPlacement 目标标签组激活与后台打开焦点恢复。\n0.6.348 disableOnDevice 本机停用（localStorage 持久化）；停用时所有页签打开增强行为退回默认且撤销标签最大宽度样式；保留已保存配置并允许停用期间继续编辑存储态；设置页复选框与测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/open-tab-settings 3.2.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.352 已补齐原未实现的 newTabTabGroupPlacement、Mod 点击 opposite 与 focusNewTabs；仍不迁移 Obsidian 弹出窗口/外部工作区宿主焦点事件与独立设置页外观；其他 open-tab-settings 设置沿用既有 0.6.269 等实现；不新增模块目录或独立插件。",
        newCommits: "无（本轮检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/open-tab-settings 仍 3.2.0）",
    },
    templater: {
        status: "included",
        note: "0.6.348 对照参考 modules/templater 2.27.0 按功能补齐 tp.file.find_tfile 全库查找与 tp.file.include 子路径（参考完成 2026-12-21 22:24，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/extensions/templates.ts 新增 parseIncludeSubpath/normalizeHeadingTitle/sliceTemplateSubpath/scanVaultFilesSync/findTFileInVault；find_tfile 在常见候选路径未命中后同步递归扫描 /data（跳过隐藏目录、node_modules 与 storage/temp/history/plugins/widgets/emojis/trash/snippets/themes/icons/av，上限 30000 文件），按完整路径、路径后缀、basename 匹配并返回库内相对路径 TFile；tp.file.include 支持 [[文件#标题]]（含 #H1#H2 与 > 标题链、|alias 剥离）、[[文件#^块id]] 子路径切片与传入 find_tfile 结果，找不到子路径保留全文，保留模板文件夹解析回退与嵌套深度保护；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）真实模板渲染 [[vault-target#Section A]] 仅输出 Section A 且 find_tfile(\"vault-target.md\") 返回 qa348/deep/vault-target.md 通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T22:24",
        referencedFeatures: "tp.file.find_tfile 全库按完整路径/后缀/basename 查找并返回含 path/name/basename/extension 的 TFile；tp.file.include 支持 wiki 链接标题层级子路径、块 id 子路径、别名剥离及 find_tfile 结果对象；canonical heading 标题归一与围栏代码跳过；查找失败回退模板文件夹解析。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/templater 2.27.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian metadataCache 全库缓存改为有界同步文件系统扫描（不返回完整 Vault 适配器对象，不索引系统目录）；不照搬 Obsidian 宿主 API 与独立设置页；模板引擎其余能力沿用既有实现；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/templater 仍 2.27.0）",
    },
    quickadd: {
        status: "included",
        note: "0.6.345 对照参考 modules/quickadd 2.35.0 按功能补齐 QuickAdd 剩余能力（参考完成 2026-12-21 12:30，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：全局变量 {{GLOBAL_VAR:名称}}（递归展开+循环检测）、日期别名（默认 t/tm/yd/nw/nm/ny/lw/lm/ly 与自定义，增强自然语言 next/last/this、in N、N ago、next/last weekday）、{{TEMPLATE:路径}} 递归包含与环检测、{{MACRO:名称}} 执行已保存宏并接入宏递归栈、{{MVALUE}}、{{PROPERTY:字段}}；快速添加对话框新增「变量与别名」页签与宏面板「导出包/导入包」，buildQuickAddPackage/parseQuickAddPackage/mergeQuickAddPackage/exportQuickAddPackageToFile 实现 .quickadd.json（schemaVersion:1）导出至 /data/QuickAdd Packages/、导入按 id 覆盖/追加并校验版本与重复 id；新增 canvas 步骤动作捕获到当前选中节点或显式 path+canvasNodeId 的文本卡片/Markdown 文件卡片（追加/前插），写回后通过 syfe:canvas-external-mutate 同步 Canvas 标签页内存与重绘；测试钩子 openQuickAddDialogForTest/saveQuickAddPrefsForTest/quickAddExpandVarsForTest/quickAddResolveDateForTest/quickAddRunStepForTest/quickAddExportPackageForTest/quickAddImportPackageForTest；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）全局变量/模板/日期别名/宏/Canvas 捕获/包导入导出/面板 UI 与递归保护通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。0.6.354 补齐 One-Page Input 与模板正文变量展开（参考完成 2026-12-22 00:59，任务类型：功能补齐/功能迁移，参考版本同上）：新增 QuickAddOnePageInputMode、QuickAddStep.onePageInput 覆盖（跟随全局/always/never）、QuickAddPrefs.onePageInputEnabled 与 .quickadd.json 可选项；新增 QuickAddOnePageField/QuickAddOnePageScanner/collectQuickAddOnePageFields/openQuickAddOnePageModal/applyQuickAddOnePageValues/preflightQuickAddOnePage，扫描步骤标题/正文/目录/路径/截止/命令/系统提示与模板正文、嵌套模板/全局变量/宏步骤（循环保护）及 frontmatter 已有 FIELD 跳过，支持 VALUE（文本/多行/数字/滑块/复选/下拉/多选/显示名/自定义输入/default/trim/case/name/min/max/step）、VDATE/DATE_VARIABLE、FIELD:key|custom、FILE/FILEPATH 候选文件（.md 列表、链接/别名/路径/多选/自定义）、GLOBAL_VAR、TEMPLATE、MACRO；弹窗一次性收集并处理日期、夹紧数字/滑块步进、多选合并与自定义值，结果预填共享变量表复用；模板动作与主对话框模板模式渲染模板后展开正文变量；步骤编辑器新增单页输入下拉、变量面板新增全局开关；resolveValueToken/resolveFileToken 缓存键支持选项列表与自定义 name；修复 collectQuickAddFileLabels 扩展名过滤；src/index.ts 新增 quickAddCollectOnePageFieldsForTest；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）扫描 14 字段/步骤覆盖/frontmatter 跳过/真实单页弹窗 9 项写入/模板动作 3 项写盘展开/取消拒绝/运行时预填模板与全局变量展开通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:59",
        referencedFeatures: "GLOBAL_VAR 递归展开与循环检测；模板与宏 token 递归保护；默认与自定义日期别名及自然语言日期解析；MVALUE/PROPERTY；变量与别名 UI 持久化；.quickadd.json 配置包导出/导入（宏、组合选择、全局变量、自定义日期别名）与校验；Canvas 文本/Markdown 文件卡片追加/前插捕获、活动选中节点、外部写回 DOM 同步；测试钩子；One-Page Input 全局开关与步骤 onePageInput always/never 覆盖；字段扫描（VALUE 文本/多行/数字/滑块/复选/下拉/多选/选项显示名/自定义输入/trim/case/name/min/max/step/default、VDATE/自然语言日期与格式、FIELD:key|custom 含 frontmatter 跳过、FILE/FILEPATH .md 候选与链接/别名/路径/多选/自定义、GLOBAL_VAR/TEMPLATE/MACRO 嵌套与循环保护）；单页弹窗渲染/收集/校验/取消与共享变量预填；模板动作及主对话框模板模式正文格式变量展开；配置包 onePageInputEnabled 字段；测试钩子 quickAddCollectOnePageFieldsForTest。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/quickadd 2.35.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 上游包 schema 的 vault.read 运行时导入导出与命令注册元数据改用目标自有 .quickadd.json（schemaVersion 1）；Canvas 捕获仅支持文本卡片与 Markdown 文件卡片（与上游一致）；宏 token 无返回值语义（执行副作用后返回空串）；One-Page Input 弹窗使用思源 Dialog 与现有 UI 样式，不照搬 Obsidian 设置页外观；Obsidian 编辑器命令与 AI Assistant 工具编排不照搬；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/quickadd 仍 2.35.0）",
    },
    tasks: {
        status: "included",
        note: "0.6.377 对照参考 modules/tasks 8.7.0 按功能补齐 Query File Defaults 与任务命令面板套件（参考完成 2026-12-22 10:46，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/tasks-query-defaults.ts 解析 22 个 TQ_* frontmatter 属性（支持布尔/null/引用/块文本，生成 show/hide 显示指令、explain、short/full mode 与 extra_instructions）并 ensureAllTasksQueryFileDefaultProperties 补齐缺失属性（保留已有值与正文/CRLF/空 frontmatter，幂等）；src/utils/tasks-query.ts runTasksQuery 自动前置当前文件 TQ_* 默认指令并接受 show tree/show urgency；新增 src/utils/tasks-actions.ts 与 src/components/tasks-actions-dialog.ts：Tasks Create or edit task（编辑/创建标题、状态含自定义状态符、优先级、六类日期、重复、标签、ID、依赖并保留未知元数据）、Quick search（全库扫描与 path/tag/status/priority/due/is 过滤及跳转）、Add all Query File Defaults properties；src/planner/views/md-tasks.ts 扩展行命令（toggle/推迟/到期昨天/下周/清除、scheduled/start/created/done/cancelled 日期、优先级与状态设置，toggle 支持普通列表转换与重复任务生成下一次待办）；src/index.ts 注册命令与测试钩子，i18n 与样式同步。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：纯逻辑 50 项断言通过，真实 tasks 查询块应用 TQ 默认值渲染 6 条指令与 limit 2、无工具栏/标签/计数，添加属性 22 项且二次 0，编辑/创建对话框写回正确并保留未知元数据，快速搜索过滤/空态/回车跳转通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.370 对照参考 modules/tasks 8.7.0 按功能补齐查询块操作栏与隐藏指令（参考完成 2026-12-22 06:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：TasksQueryPlan/TasksQueryResult 新增并解析 hideToolbar、hideEditButton、hidePostponeButton、hideNestedBacklinks；新增导出 postponeMdTaskLine（有到期日推到期日、否则计划日、否则补明天到期日）与 editMdTaskTitle（只改标题保留优先级/日期/标签/ID/依赖/重复）；cm6-tasks-query 任务行与表格视图新增编辑/推迟操作区、点击委派、编辑标题 Dialog、推迟一天与 commitTaskLine 同文件/外部文件写回；index.scss 新增操作区与编辑 Dialog 底部样式；runTasksQueryLinesForTest 返回四个 hide 字段并新增 editMdTaskTitleForTest/postponeMdTaskLineForTest。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：隐藏指令真实查询块操作栏/按钮为 0、普通查询块列表与 view table 表格行均显示操作、推迟写回 2026-12-21→2026-12-22、编辑保留日期与标签；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.344 对照参考 modules/tasks 8.7.0 按功能补齐 Tasks 查询剩余能力（参考完成 2026-12-21 20:08，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：布尔查询组合（AND/OR/XOR/NOT、嵌套括号与 () [] {} \"\" 分隔符）、view columns by 分组列与 view list、group by [function] reverse、exclude sub-items、is blocking/is not blocking（task.isBlocking）、has/no id|depends on|happens date、is done、ON_HOLD 归一 doing、random/root/backlink/status.name/status.symbol 排序分组字段、status.type 归一 status、hide/show 展示指令与 ignore global query、preset 无冒号写法及内置四个预设；渲染新增分组列视图、ID 徽章与隐藏标记；测试钩子 runTasksQueryLinesForTest 验证；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T10:46",
        referencedFeatures: "0.6.377：Query File Defaults 22 个 TQ_* 属性解析与默认指令前置（show/hide toolbar、tags、id、depends_on、priority、recurrence_rule、on_completion、各日期、backlink、edit_button、postpone_button、task_count、show_tree/show_urgency 兼容、explain、short/full mode、extra_instructions 块文本）；Add all Query File Defaults properties 补齐缺失属性为 null（保留已有值与正文/CRLF/空 frontmatter、幂等）；Tasks Create or edit task（标题/状态含自定义状态/优先级/到期/计划/开始/创建/完成/取消日期/重复/标签/任务 ID/依赖，保留未知元数据；非任务行新建）；Tasks Quick search（全库扫描与 path/tag/status/priority/due/is 过滤、点击/回车跳转）；toggle-done 与行命令（推迟、日期今天/明天/昨天/下周/清除、优先级六档、状态四档；普通列表/空行转换，重复任务完成生成下一次待办）。0.6.370：查询块操作区编辑标题/推迟一天、hide toolbar/hide edit button/hide postpone button 真正隐藏对应控件、hide nested backlinks 兼容解析、postponeMdTaskLine（到期→计划→明天）与 editMdTaskTitle 元数据保留；0.6.344：布尔查询 tokenizeBooleanQuery/compileBooleanExpression（NOT > AND > OR > XOR，支持嵌套与 () [] {} 双引号分隔）；view columns by <字段> [reverse] 分组列布局、view list 切回列表；parseGroupExpression 统一解析 group by 字段/函数 reverse；过滤 exclude sub-items（仅顶层缩进为空）、is blocking/is not blocking（未完成且有 id 且被另一个未完成任务 dependsOn）、has/no id、has/no depends on、has/no happens date、is done 别名、status.type ON_HOLD 归入 doing；排序/分组 random（today+标题 稳定哈希）、root、backlink、status.name、status.symbol，group by status.type 归一 status；展示指令 hide/show group count/tags/id/depends on/priority/recurrence rule/on completion、各字段日期 hide/show <field> date、hide/show date fields、hide/show nested backlinks/toolbar/postpone button/edit button、ignore global query；preset <name> 与 preset: <name>；内置预设 hide_date_fields、hide_non_date_fields、hide_query_elements、hide_everything；filter by function task.isBlocking；runTasksQueryOnTasks 复用入口；cm6-tasks-query 渲染隐藏标记、任务 ID 徽章、root/backlink 表格列、renderColumnsHTML 分组列视图与 .syfe-tq-cols/.syfe-tq-col/.syfe-tq-colhead 样式；runTasksQueryLinesForTest 测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/tasks 8.7.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.377：Obsidian 命令面板/设置页外壳不照搬，快速搜索使用思源 Dialog 与当前工作区 Markdown 扫描，任务编辑对话框以 Tasks 兼容 Markdown 行写回（未引入独立查询编辑器/任务缓存数据库）；不新增模块目录或独立插件。Obsidian Tasks 宿主专属查询编辑器与设置页交互不照搬；hide nested backlinks 仅解析并透传字段（目标渲染不产生嵌套回链展示）；hide toolbar/hide postpone button/hide edit button 已按实际控件显隐实现；root/backlink 按目标工作区路径语义生成；查询结果沿用目标任务行勾选写回与来源跳转，不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/tasks 仍 8.7.0）",
    },
    "office-suite": {
        status: "included",
        note: "0.6.205 已补齐 Word/Excel/PPT WYSIWYG 与 PDF 标注能力。",
    },
    "plugin-community": {
        status: "included",
        note: "0.6.365 对照参考 modules/plugin-community 按功能补齐「已合并插件」标记（参考完成 2026-12-22 04:40，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/obsidian-merged-plugins.ts（MERGED_PLUGIN_IDS 81 个上游 id，含无根 manifest 模块 id 与 README 别名、isMergedPlugin/mergedPluginIds/MERGED_PLUGIN_BADGE_TEXT='✓ 已合并'）；src/components/obsidian-community-dialog.ts 在 Obsidian 来源社区插件列表项与详情标题显示「✓ 已合并」徽标与说明 title，不改变克隆/更新/复制模板行为；src/index.scss 补充徽标与换行样式。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）已合并判定与清单数量通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T04:40",
        referencedFeatures: "mergedPlugins 已合并插件 id 集合（含无根 manifest 模块上游 id 与 README 别名）；社区插件列表项/详情标题「已合并」徽标与说明；只展示不改变克隆/更新/复制行为。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/plugin-community（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "仅在目标社区插件对话框已有 Obsidian 来源条目展示徽标，不改动思源集市条目与克隆/更新/复制流程；不照搬 Obsidian 设置页/菜单外观，不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "audio-player": {
        status: "included",
        note: "0.6.353 对照参考 modules/audio-player 1.0.0 按功能补齐悬浮视频尺寸与缩放开关（参考 src/settings.ts、settings-tab.ts、floating-player.ts）：src/utils/media-prefs.ts 新增 DEFAULT_FLOAT_VIDEO_WIDTH/HEIGHT（480/320）、MIN/MAX（宽 120–1200、高 192–800）、clampFloatVideoWidth/Height 与 videoResizeEnabled（默认 true），媒体偏好归一化强制夹紧并持久化；src/components/media-shortcut-dialog.ts 新增「悬浮视频」设置区（宽/高数字输入、重置尺寸按钮、允许拖拽调整尺寸复选框、全部恢复默认同步重置）；src/tabs/media-floating.ts 独占悬浮视频按配置设置宽高（窗口宽度上限自适应）、始终创建缩放手柄并按 videoResizeEnabled 显隐及阻止禁用态拖拽，新增 applyFloatingMediaPrefs 在保存设置后即时刷新当前悬浮窗；参考完成 2026-12-22 00:36，任务类型：功能补齐/功能迁移。\n0.6.330 对照参考 modules/audio-player 1.0.0 按功能补齐链接式时间戳 CM6 内联渲染与按别名/路径分组高亮：src/utils/media-timestamp.ts 新增 MediaTimeLink/findMediaTimeLinks（解析 [label](#audio-time=...&audio=alias)，兼容 video-time/end/loop）、mediaEmbeddingForPath（规范化路径/后缀/唯一 basename 匹配嵌入并取别名）、mediaEmbeddingGroupKey（kind:alias 或 kind:@路径）、resolveActiveMediaGroup、resolveMediaLinkGroupKey、mediaTimeLinkActiveIndexes（仅当前播放分组内不超过当前时间最晚一条，同秒全亮，负秒空）；src/editor/cm6-media-timestamps.ts 新增 LinkTimestampWidget（替换整段链接为 span.syfe-cm-media-ts.syfe-cm-media-link，label 文本、title 音频/视频+别名、dataset seconds/kind/href/alias、role=link/aria-pressed，点击/回车/空格 onOpenLink），blockedRanges 跳过行内代码/围栏/wiki/html 并对可渲染链接豁免防重复，setMediaPlaybackState 支持 kind/alias/mediaPath 与 showBare 开关；src/editor/cm6-markdown.ts 新增 onOpenMediaHash 与 setMediaPlaybackState extra；src/editor/cm6-media-embed.ts wrap 写入 dataset.syfeMediaUrl/syfeMediaKind；src/tabs/markdown-tab.ts tick 按内嵌媒体 dataset 或媒体页签 path/kind 经 mediaEmbeddingForPath 得到 alias 并派发，CM6 选项接 onOpenMediaHash，多嵌入时仅渲染链接控件；src/index.scss 补充 .syfe-cm-media-link；src/index.ts 新增 mediaTimeLinksForTest/mediaEmbeddingForPathForTest/mediaEmbeddingGroupKeyForTest/mediaLinkGroupKeyForTest/resolveActiveMediaGroupForTest/mediaLinkActiveIndexesForTest。参考完成 2026-12-21 12:38，任务类型：功能补齐/功能迁移。\n0.6.329 对照参考 modules/audio-player 按功能补齐嵌入媒体步进跳转与时间戳队列插入：新增 src/utils/media-player-step.ts（MediaStepMode=frame|keyframe|5s、MEDIA_STEP_ORDER、normalizeMediaStepMode、cycleMediaStepMode、mediaStepLabel、computeMediaStepTarget 关键帧二分/逐帧回退/时长夹紧）；扩展 src/utils/media-timestamp-queue.ts 新增 planMediaQueueInsertion(text, mediaLine, seconds) 返回 LF 规范化文本上的精确插入偏移与插入文本（媒体块结束行下方、前导空行、升序插入、1 秒内重复检测），insertTimestampIntoMediaQueue 复用规划器；src/editor/cm6-media-embed.ts 嵌入视频控制条新增 « / 步进档位 / » 按钮（5秒 默认，点击循环 5秒→帧→关键帧），视频字节经 readLocalBytes 懒加载并用 parseKeyframes 解析关键帧，播放时 requestVideoFrameCallback 测帧时长，空关键帧回退逐帧；嵌入设置面板新增「⏱ 插入当前时间戳」按钮，按当前媒体围栏块精确 dispatch 并写回笔记；src/index.scss 补充步进档位与插入按钮样式；src/index.ts 新增 mediaStepHelpersForTest / planMediaQueueInsertionForTest。参考完成 2026-12-21 12:03，任务类型：功能补齐/功能迁移；按功能并入现有 src，不新增模块目录。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:36",
        referencedFeatures: "0.6.353 悬浮视频尺寸设置与缩放开关：media-prefs 默认 480×320、宽 120–1200/高 192–800 夹紧、videoResizeEnabled 默认 true 与持久化；媒体快捷键对话框新增宽高输入/重置尺寸/允许拖拽调整复选框/全部恢复默认；media-floating 独占视频按配置尺寸显示并自适应窗口宽度，按 videoResizeEnabled 显示隐藏及启用右下角缩放手柄，保存后即时应用。\n0.6.330 链接式媒体时间戳 CM6 内联渲染与按别名/路径分组高亮：findMediaTimeLinks 解析（audio/video-time、alias、end/loop）、mediaEmbeddingForPath 路径/后缀/唯一 basename 匹配别名、mediaEmbeddingGroupKey 别名或路径分组键、resolveActiveMediaGroup/resolveMediaLinkGroupKey/mediaTimeLinkActiveIndexes 当前分组最晚时间表同秒全亮、LinkTimestampWidget 内联 span 控件（title/dataset/role/aria-pressed，点击/回车/空格打开媒体）、阻止区跳过行内代码/围栏代码/wiki/html、setMediaPlaybackState extra(kind/alias/mediaPath) 与 cm6-media-embed dataset 传播、tab 200ms tick 路径→别名映射、多嵌入 showBare=false 仅链接、单嵌入保留裸时间戳高亮、.syfe-cm-media-link 样式。\n0.6.329 嵌入媒体播放器 5秒/帧/关键帧步进循环与关键帧解析、时间戳队列按时间升序插入（前导空行、1 秒内去重）、CM6 嵌入播放器控制条与设置面板入口、切换档位与插入操作在 live 可编辑 Markdown 中即时生效并落盘。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / audio-player@1.0.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.353 已补齐原未参考的悬浮视频尺寸/缩放开关（videoPlayerWidth/Height、videoResizeEnabled 与重置尺寸默认值），切页行为沿用目标已有 leaveAudio/leaveVideo（keep/pause/stop，对应参考 continue/pause/close）；保留目标既有媒体页签与嵌入播放器，不移植 Obsidian 独立设置页外观与快捷键自定义面板；关键帧仅懒加载本地容器字节；不迁移 Obsidian 插件宿主样式与独立窗口跟随逻辑。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / audio-player 仍 1.0.0）",
    },
    "spaced-repetition": {
        status: "included",
        note: "0.6.361 对照参考 modules/spaced-repetition 1.15.4 按功能补齐牌组顺序与挖空输入：SrsSettings 新增 deckOrder（sequential/random，默认 sequential）与 convertClozePatternsToInputs（默认 false），normalizeSettings 兼容旧 srs.json；buildQueue 对非全局乱序的复习队列按牌组分组，sequential 按牌组名顺序完成当前牌组再进入下一组，random 对剩余牌组随机排列（等价参考 PrevDeckComplete_Random 每次完成后从剩余牌组均匀随机选取），due-first / due-first-random / new-first 在牌组内生效，random 保持全局均匀打乱（等价参考 EveryCardRandomDeckAndCard 按牌组卡片数加权再随机卡片）；SrsCard 新增 cloze 标记并在扫描合并、加载与重建时保留，挖空卡正面在开启 convertClozePatternsToInputs 且未揭示时把 [提示] 占位渲染为输入框并保留提示文本/样式，揭示后仍显示原题面；设置页新增「牌组顺序」「挖空卡正面显示输入框」控件并持久化回显。参考完成 2026-12-22 03:12，任务类型：功能补齐/功能迁移；按功能并入现有 src/extensions/spaced-repetition.ts、src/index.scss，不新增模块目录。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T03:12",
        referencedFeatures: "牌组顺序 flashcardDeckOrder（PrevDeckComplete_Sequential / PrevDeckComplete_Random）与牌组内卡片顺序组合语义；挖空模式 convertClozePatternsToInputs 正面输入框形式与提示占位；设置归一/持久化/回显与旧数据兼容。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / spaced-repetition@1.15.4",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 宿主相关的 reviewReminderBounceDock（思源无 dock 弹跳 API，目标沿用通知/提示音/自动打开）、showRibbonIcon/status bar 专属项、文件菜单/设置页外壳不照搬；cardCommentOnSameLine、useCalloutsForSchedulingComments 依赖参考将排期写回 Obsidian 行内注释，目标沿用 srs.json 独立排期存储；reviewButtonDelay、deleteTagsOnSchedulingDataDeletion、randomizeCardOrder 在参考源码中仅保留设置字段无实际业务调用；牌组顺序与挖空输入已覆盖参考真实行为差异。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / spaced-repetition 仍 1.15.4）",
    },
    "advanced-rename-and-delete-handler": {
        status: "included",
        note: "0.6.362 对照参考 modules/advanced-rename-and-delete-handler 2.3.0 按功能补齐链接显示文字别名开关与直接清扫空文件夹命令（参考完成 2026-12-22 03:32，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：EditorConfig 新增 shouldUpdateFileNameAliases（默认 true，DEFAULT_CONFIG 与 config.ts 读取器兼容旧配置），设置页新增「重命名时同步显示文字别名」开关并回显/持久化；src/utils/link-rewrite.ts 的 rewriteWiki / rewriteMarkdownLink 仅在开关开启时把等于旧文件名/旧去扩展名的 |显示文字 或 [显示文字] 改写为新名，关闭时仍改写链接目标但保留显示文字，自定义别名不受影响；src/index.ts 新增 deleteEmptyFoldersNow 与命令 deleteEmptyFolders（中文「删除空文件夹」/英文 Delete empty folders，命令总数 643），直接调用 findEmptyDirs 按需清扫全库空文件夹并逐个走统一 deleteToTrash/回收站，遵守重命名/删除处理器 include/exclude 范围过滤，结果统计 deleted/failed/total/truncated 并刷新文件树；src/utils/maintenance.ts 对 /data 顶层思源内核骨架目录（emojis/snippets/themes/widgets/icons/av）不参与空目录扫描，避免误删宿主系统目录。参考的 isPathIgnored 范围过滤、EmptyFolderBehavior.Keep 下仍执行显式清扫命令的语义均保留。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T03:32",
        referencedFeatures: "shouldUpdateFileNameAliases 链接显示文字同步开关（默认 true，刷新/关闭兼容旧配置，双链与 Markdown 链接别名重写）；delete-empty-folders 命令直接全库清扫空文件夹（最深优先语义由 findEmptyDirs 汇总最上层空父目录等价实现、仍支持范围 include/exclude 过滤、显式命令不依赖 emptyFolderBehavior=keep）；参考命令 id delete-empty-folders / 名称 Delete empty folders。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / advanced-rename-and-delete-handler@2.3.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "参考的 EmptyFolderBehavior.DeleteWithEmptyParents 在目标由 deleteToTrash 对最上层空父目录递归移除等价覆盖；参考 Obsidian Vault.getAllFolders 隐含排除隐藏目录，目标额外排除 /data 顶层内核骨架目录；不迁移参考命令面板外壳与进度 Notice 组件，使用目标 showMessage 提示。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / advanced-rename-and-delete-handler 仍 2.3.0）",
    },
    "music-player": {
        status: "included",
        note: "0.6.362 对照参考 modules/music-player 1.3.8 按功能补齐指定打开自动播放曲目（参考完成 2026-12-22 03:32，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：MusicPlayerState 新增 autoPlayOpenTrackPath（默认空字符串，normalizeMusicPlayerState 做字符串 trim 兼容归一，持久化到 music-player.json），音乐库设置新增「自动播放曲目」输入框（仅打开时自动播放开启时显示，修改/回车/回写事件持久化并回显）；maybeAutoplay 按 autoPlayOpenTrackPath 精确匹配 folderTracks 中的曲目路径，找不到或留空时回退第一首（等价参考 PlaybackService.restoreLastPlayedTrack 的 path 查找与 index=0 回退）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T03:32",
        referencedFeatures: "autoPlayOpenTrackPath 设置字段（默认空字符串）、按完整路径选择打开自动播放曲目、路径缺失回退第一首、持久化与设置页回显；参考设置页 file 选择器仅在 autoPlayOnOpen 开启时可见。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / music-player@1.3.8",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "参考的 Obsidian 文件选择器弹窗与侧边栏/状态栏外壳不照搬，目标用文本路径输入框填写扫描结果中的完整音频路径；目标既有歌单/收藏/专辑/艺术家/歌词/浮动条/倍速/音量等能力保留。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / music-player 仍 1.3.8）",
    },
    "cm-chs-patch": {
        status: "included",
        note: "0.6.368 对照参考 modules/cm-chs-patch 1.14.0 按功能补齐中文分词设置（参考完成 2026-12-22 05:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：在既有 cm6-chinese-word.ts（双击按词选择、Ctrl/Alt+方向键按词移动与退格删除）上新增自定义词典与按词移动开关——parseChineseDictWords 按换行/逗号/顿号/空格/分号切分、去重并按长度倒序；chineseWordAtWithOptions 先做词典最长匹配（覆盖 Intl.Segmenter 结果）再回退 Intl.Segmenter；configureChineseWordSegmentation 应用 moveEnabled/customDict 并由 getChineseWordOptions 读取；moveByWord/deleteWord 尊重 moveEnabled=false 交回编辑器默认行为；cm6-markdown 现有挂载逻辑继续复用；src/types.ts 新增 EditorConfig.cm6ChineseWordMove（默认 true）与 cm6ChineseWordDict（默认空）；index.ts 编辑器设置区新增「CM6 中文按词移动/删除」复选框与「CM6 中文自定义词典」输入框，配置加载、设置页加载与保存后均立即 configure；新增测试钩子 chineseWordAtForTest/chineseWordConfigureForTest。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）无词典偏移 2..4、词典下「思源笔记」2..6 与「虚拟树」6..9，词典解析去重排序 [\"思源笔记\",\"知识管理\",\"虚拟树\"]，配置应用/恢复成功；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：结巴 WASM 分词引擎与 HMM 新词发现、组件下载/IndexedDB 缓存管理未迁移（目标无外部 WASM 依赖，使用 Intl.Segmenter + 自定义词典最长匹配）；Vim f/t 中文标点搜索因目标无 Vim 按键层不适用；不新增模块目录或独立插件。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T05:55",
        referencedFeatures: "自定义词典解析（换行/逗号/顿号/空格/分号切分、去重、长度倒序）；词典最长匹配优先于 Intl.Segmenter，接入双击选词与按词移动/删除；moveByChineseWords 等价开关关闭后交回默认按键行为；设置项 cm6ChineseWordMove/cm6ChineseWordDict 与编辑器设置区 UI、持久化及加载/保存即时应用；测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/cm-chs-patch 1.14.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "结巴 WASM 分词引擎、HMM 新词发现与 WASM 组件下载/IndexedDB 缓存管理；Vim f/t 中文标点搜索（目标无 Vim 按键层）；沿用目标 Intl.Segmenter + 自定义词典最长匹配与 CM6 原生按键体系；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/cm-chs-patch 仍 1.14.0）",
    },
    "easy-sync": {
        status: "included",
        note: "0.6.368 对照参考 modules/easy-sync 1.7.1 按功能补齐冲突合并模型与冲突解决界面（参考完成 2026-12-22 05:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/sync-conflict-merge.ts（parseConflictCopyEntry 解析 `原路径 → 冲突副本路径` 兼容 `->` 并规范化路径；isConflictMergeTextPath 文本后缀白名单；buildConflictMergeModel 复用统一 diffLines 生成 same/change 块，总行数超过 4000 保守 truncated；defaultConflictMergeChoices 默认全选本地；mergeConflictModel 按 hunk 选择本地/remote 合并并保留 same；conflictMergeStats 统计变更/本地独有/副本独有）；新增 src/components/sync-conflict-merge-dialog.ts（「同步冲突合并」对话框：解析并去重冲突条目、拒绝绝对路径与 `..` 越界，读取原文件与冲突副本，左侧冲突列表与状态，右侧并排变更块可点选本地/副本、相同上下文最多显示 4 行并折叠省略、合并预览、全部选本地/副本、保存写回原文件并 removeFile 副本、自动切到下一个冲突，非文本/读取失败/超限给出明确提示）；OneDrive 任务新增 autoMergeText?: boolean 默认 true，onedrive-sync.ts 仅在未关闭时挂 autoMergeText contentHooks（maxBytes 2MB + loadBase），od-sync-dialog.ts 新增「自动合并无重叠文本改动」复选框、保存字段并在预览/同步/暂停/取消报告存在 conflictCopies 时显示「解决冲突(N)…」按钮，点击打开合并对话框并按已处理条目即时更新计数；index.ts 新增 syncConflictParseForTest/syncConflictTextForTest/syncConflictModelForTest/syncConflictMergedForTest/openSyncConflictMergeForTest。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：箭头与 `->` 解析正确、.md 可合并/.png 拒绝；两段各 2 处差异生成 2 change + 2 same，默认本地，混合选择 [local,local,local,remote] 得 A\\nB-local\\nC\\nD-remote，全副本得 A\\nB-remote\\nC\\nD-remote；真实对话框读取夹具渲染 1 change/2 same，初始选本地，点选副本后预览更新为副本内容，保存后原文件写入 `# 标题\\n\\n副本改动\\n共享\\n`、冲突副本文件删除、列表状态「已合并」；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。0.6.330 补齐同步白/黑名单路径模式过滤：新增 src/utils/sync-path-filter.ts，支持普通路径前缀（反斜杠→/、折叠重复斜杠、去首尾斜杠、拒绝空或 ./.. 段，大小写不敏感，按等于或 pattern/ 匹配，含单点的 Notes/2026.01 仍按路径）、/主体/标志 正则（flags 仅 dgimsuvy，非法返回 reason）与旧版裸正则兼容；relPathAllowed 改为 excludes 命中排除 + isSyncPathIncludedByWhitelist（空=全部），isSyncFolderKeptByWhitelist 目录剪枝；6 个同步对话框保存前校验并提示；测试钩子 syncParsePathPatternForTest 等。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T05:55",
        referencedFeatures: "冲突副本路径解析（→ 与 ->）、仅文本后缀合并与越界路径拒绝；基于 diffLines 的行级合并模型与默认/按块选择；同步冲突合并对话框列表/并排点选/上下文折叠/预览/全部选本地或副本/保存写回并删副本/自动切下一个；OneDrive 任务 autoMergeText 开关与条件挂载 autoMergeText contentHooks；报告冲突副本驱动「解决冲突(N)…」入口；冲突合并测试钩子；同步白/黑名单路径模式过滤与校验。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / easy-sync@1.7.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "仍不迁移 easy-sync 的 Obsidian 移动端适配器与 OneDrive OAuth 客户端（目标沿用既有 OneDrive 设备码授权、LAN/OneDrive/WebDAV/S3/Dropbox/GDrive 同步传输与状态策略）；设置/插件数据同步由目标既有同步内容配置 workspaceConfig/appearance/bookmarks/pluginFiles/pluginData 覆盖；路径模式过滤仅作用于同步任务 include/exclude 规则，不改 LiveSync CouchDB 排除规则。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / easy-sync 仍 1.7.1）",
    },
    "llm-hub": {
        status: "included",
        note: "0.6.335 对照参考 modules/llm-hub 0.39.5 按功能补齐 RAG 参考格式外部索引目录兼容：src/utils/ai-rag.ts 新增 externalIndexPaths 配置（parseExternalIndexPaths 支持数组/换行/分号、去引号、反斜杠转 /、去尾斜杠、归一后去重、最多 20 项与长度 500，兼容旧 externalIndexPath）、normalizeExternalRagJson（dimension 1..8192 校验、兼容 snake_case file_path/chunk_index/page_label/content_type/file_checksums/embedding_model/chunk_size/chunk_overlap/index_multimodal）、小端 Float32 vectors.bin 读取归一化与按文件聚合分块、loadExternalRagPackFromDir/loadExternalRagIndexForPaths（多目录同维度合并、跨文件合并分块、错误收集 externalErrors、本地模式按 embedding_model 推断 openai/gemini）、exportRagIndexToExternalDir（写出参考格式 index.json+vectors.bin，无向量时用本地向量化，维度一致性校验）；loadAiRagIndex 外部目录优先并按 index.json/vectors.bin mtime 自动刷新，清除外部路径回到内部索引；syncAiRagIndex 外部只读时拒绝并提示先清空路径，clearAiRagIndex 外部模式只清内存不删文件；searchSingleRagProfile 外部索引使用包内维度/模式/模型（本地外部包可直接用存储向量点积），getAiRagStatus 返回 external/externalDimension/externalErrors；ai-rag-search-dialog.ts 新增外部索引目录 textarea 与「导出外部索引…」按钮、外部只读状态/错误提示并禁用同步与清空、导出结果提示；src/index.ts 暴露 parseExternalIndexPaths/loadExternalRagPackFromDir/exportRagIndexToExternalDir 测试钩子。参考完成 2026-12-21 15:05，任务类型：功能补齐/功能迁移。\n0.6.334 对照参考 modules/llm-hub 0.39.5 按功能补齐 RAG 多索引、外部 embedding 与 Gemini 多模态二进制索引：src/utils/ai-rag.ts 配置升级为多命名索引存储（version:2 active/profiles，旧单配置自动迁移 default；listAiRagProfiles/getActiveAiRagProfile/createAiRagProfile/setActiveAiRagProfile/renameAiRagProfile/deleteAiRagProfile，各索引独立 ai-rag-index--<name>.json 文件并随重命名迁移/删除清理）；AiRagConfig 新增 embeddingMode(local/openai/gemini)/embeddingBaseUrl/embeddingApiKey/embeddingModel/embeddingDimensions/multimodalIndex/searchAllIndexes，embedRagTexts/embedRagQuery 支持 OpenAI 兼容 /embeddings 批量 32 与 Gemini 原生 embedContent，索引与 chunk 保存归一对齐向量并增量复用；Gemini Embedding 2 多模态索引把 PDF 按 6 页分块、图片/音频/视频按二进制 inline_data 嵌入，支持 mp3/wav/mp4/mpeg 及大小限制，结果带 contentType=pdf/image/audio/video；searchLocalRag 可 searchAllIndexes 按 RRF 跨索引合并结果并带 profile，分块上下文按 profile 回查；ai-rag-search-dialog.ts 新增索引下拉/新建/重命名/删除、向量模式/Base URL/Key/模型/维度/多模态索引/合并检索控件与音频/视频/索引徽标，结果编辑/合并下一块按命中索引上下文；src/index.ts 新增 aiRagProfileHelpersForTest 并扩展同步/检索/清空/状态钩子 profile 参数。参考完成 2026-12-21 15:20，任务类型：功能补齐/功能迁移。\n0.6.333 对照参考 modules/llm-hub 0.39.5 按功能补齐 RAG 多格式附件索引与 PDF/图片判定评分回调：src/utils/ai-rag.ts 的 AiRagConfig 新增 indexAttachments（默认开启、旧配置兼容），RagContentType=text/pdf/office/image，listRagSourceFiles/readRagSourceText 支持 PDF/Office 走 extractTextFromFile 提取文本、图片读取已有 OCR 缓存（无缓存/超限跳过并保留旧条目），RagChunk/LocalRagSearchResult 带 contentType，同步结果新增 skipped；searchLocalRag 结果透传 contentType 并向判定器注入 resolvePdfText/resolveImages（readBinaryFile 转 base64 + MIME，限制 12MB）；src/utils/rag-decision.ts 的 Gemini 图片 MIME 动态化、office 走文本评分、image 判定图片失败/为空时回退 OCR 文本评分；src/components/ai-rag-search-dialog.ts 新增「索引 PDF / Office 提取文本与图片 OCR 缓存」开关、同步传 plugin、跳过计数与结果类型徽标；src/index.ts 同步测试钩子传 plugin 并暴露 resolveRagDecisionImages/listRagSourceFiles。参考完成 2026-12-21 13:58，任务类型：功能补齐/功能迁移。\n0.6.332 对照参考 modules/llm-hub 0.39.5 按功能补齐 RAG 判定模型重排与 searchUntilFound：新增 src/utils/rag-decision.ts（Jev/TypeSafe/OpenRouter/Gemini 判定请求与端点常量、resolveRagDecisionConfig/getRagDecisionModels/getJevRagMode、buildRagDecisionRequest/buildGeminiRagDecisionRequest、parseRagDecisionScores 0-3 分校验、retryDelayMs、rerankRagResultsWithDecision 稳定重排+20s 超时+429 重试3次+内容 SHA-256 缓存 TTL10 分钟上限1000+异常回退原顺序 topK、selectRagResultsUntilFound 按 max(topK,candidateK) 分批直到 >=2 分或耗尽）；src/utils/ai-rag.ts 的 AiRagConfig 新增 decisionMode/decisionApiKey/decisionGeminiProviderId/decisionCandidateK/searchUntilFound（兼容旧 jevMode/jevRagFilterEnabled），loadAiRagDecisionConfig 自动读取模型管理 Provider，searchLocalRag 接入判定配置候选池与逐批检索，rag_search runner 系统提示与结果 jevScore；src/components/ai-rag-search-dialog.ts 新增判定模型/判定 Key/Gemini Provider/候选数/搜索直到找到答案控件与评分展示，ai-chat-dialog 传递 plugin 与 runner 选项；src/index.ts 暴露 ragDecisionHelpersForTest。参考完成 2026-12-21 13:35，任务类型：功能补齐/功能迁移。\n0.6.330 在 0.6.329 基础上对照 my obsidian modules/llm-hub 0.39.5 纠偏 native 语义为提供商原生联网搜索：src/api/ai.ts 新增 resolveNativeWebSearchProvider（仅 protocol=openai 且 hostname api.openai.com→openai-responses〔排除 dall-e/gpt-image〕、api.x.ai→xai-responses〔排除 grok-imagine-image/video〕；protocol=anthropic 且 hostname api.anthropic.com→anthropic；gemini/第三方/本地返回 null），WebSearchSource/WebSearchCitation/NativeWebSearchProvider、isSafeWebSearchUrl、dedupeWebSearchSources、formatWebSearchCitations（按 citation endIndex 降序插入 [〔n〕](url)，紧邻已有 markdown 链接跳过，返回正文+去重来源）；新增 openAiResponsesEndpointOf/buildOpenAiResponsesPayload（system→instructions、assistant tool_calls→function_call、tool→function_call_output、user input_text/input_image、function tools 转 Responses function、webSearch 追加 {type:\"web_search\"}、有工具时 tool_choice=options.toolChoice||auto）与 openAiResponsesStreamDetailed（SSE 解析 output_text.delta/done、function_call_arguments.*、output_item.added/done、web_search_call.* 按 item_id 计次、output_text annotations 收集 url_citation/citation/url、response.completed/incomplete/done 消费 input/output usage 与 server_side_tool_usage_details.web_search_requests、response.failed/error，非 SSE JSON response 也支持；正文引用格式化、来源含 fallbackSources 去重、toolCalls 转 function_call、usage 走 makeAiUsage 带 webSearchRequests）；Anthropic anthropicPayload/buildAnthropicPayload 在 webSearch 时 tools 首位加 {type:\"web_search_20250305\", name:\"web_search\"} 并追加 function tools，流/非流解析 server_tool_use、web_search_tool_result（错误码与非数组 content 错误、数组收集 url/title 来源）、text.citations/citations_delta、usage.server_tool_use.web_search_requests，used 但计数 0 回退 1，仅 web_search 错误且无文本时抛错；chatCompletionStreamDetailed 入口 webSearch 对无 native/CLI/gemini/协议不匹配抛「当前提供商不支持原生联网搜索」；ChatStreamOptions.webSearch 与 ChatStreamResult.webSearchUsed/webSearchRequests/webSearchSources；src/utils/model-pricing.ts 新增 WEB_SEARCH_COST_PER_REQUEST=0.01、XAI_WEB_SEARCH_COST_PER_REQUEST=0.005、webSearchCostOf(model,requests)（grok 按 0.005/次，其余 0.01/次），calculateCost 第 4 参数 webSearchRequests 可选且未知定价仅搜索请求仍返回搜索费用，makeAiUsage 无 token 但搜索请求>0 也计价并透传次数（formatAiUsageLabel 显示「联网 N 次」）；src/components/ai-chat-dialog.ts 发送时 native 且 resolveNativeWebSearchProvider(requestCfg) 为真→nativeWebSearch=true、不预搜索不拼内置搜索上下文、工具循环传 webSearch、累积原生来源映射底部参考来源 footer、contextNote 记「联网搜索：提供商原生/原生来源 N 条」，不支持原生回退 searchWebConfigured 预搜索并提示；src/components/ai-web-search-dialog.ts 文案改为 native=提供商原生（OpenAI/xAI/Anthropic 官方端点，不可用回退内置免 Key）；新增 nativeWebSearchProviderForTest/setNativeWebSearchOverrideForTest/buildOpenAiResponsesPayloadForTest/buildAnthropicPayloadForTest/formatWebSearchCitationsForTest/calculateCostForTest 第 4 参数。参考完成 2026-12-21 12:38，任务类型：功能补齐/功能迁移。\n0.6.329 对照参考 modules/llm-hub 按功能补齐联网搜索显式 native/external 模式：src/planner/web-search.ts 新增 AiWebSearchMode=auto|native|external、AiWebSearchConfig.mode（默认 auto，兼容旧配置 provider=tavily/brave 推断 external，否则 native）、resolveAiWebSearchMode、resolveAiWebSearchExternalProvider（native 忽略外部 Key，external 指定 provider 或自动选择已填 Key 的 Tavily/Brave，无可用 Key 返回配置错误），normalize/load/saveAiWebSearchConfig 持久化 mode；searchWebConfigured 在 native 仅走内置免 Key、external 仅走外部且缺 Key/失败不回退、auto 保持旧行为；src/components/ai-web-search-dialog.ts 新增 #syfe-websearch-mode 下拉（自动/仅内置/仅外部）与按模式保存/测试校验（external 至少一个 Key、指定提供商需对应 Key、native 可留空 Key）；src/index.ts 新增 webSearchModeResolveForTest。参考完成 2026-12-21 12:03，任务类型：功能补齐/功能迁移。\n0.6.306 在 0.6.304 基础上对照 my obsidian modules/llm-hub 按功能补齐代理 TLS 自定义 CA/客户端证书选项：src/api/http-proxy.ts 的 HttpProxyOptions 新增 proxyCaPath/proxyClientCertPath/proxyClientKeyPath，normalizeProxyTlsPath/normalizeProxyTlsOptions/validateProxyTlsOptions（客户端证书与私钥必须同时配置）/hasProxyTlsOptions/loadProxyTlsMaterial（Node fs/tls 读取 PEM，自定义 CA 与 tls.rootCertificates 合并保留内置根证书，读取失败中文路径错误）；connectTunnel 对 HTTPS 代理传 tlsMaterial，wrapTls 对经代理 HTTPS 目标 tls.connect 合并 ca/cert/key，openProxyTunnel 校验加载后透传；src/api/http.ts 与 src/api/ai.ts 的 HttpRequestOptions/AiConfig 增三字段并重定向复用；src/api/model-hub.ts 持久化/归一/toAiConfig/fetchProviderModels/testModel 全链路透传；模型管理侧栏新增 CA/客户端证书/客户端私钥三个 PEM 路径输入（#syfe-mm-proxy-ca/#syfe-mm-proxy-cert/#syfe-mm-proxy-key），保存/拉取/测试校验并提示自定义 TLS；src/planner/web-search.ts 联网搜索显式代理 requestViaHttpProxy/requestText 以对象方式合并 ca/cert/key；src/index.ts resolver/test hook 透传；未新增模块目录或插件。参考完成 2026-12-21T03:38，任务类型：功能补齐/功能迁移。\n0.6.304 在 0.6.300 基础上对照 my obsidian modules/llm-hub 按功能补齐联网搜索/外部文本请求复用显式模型代理：src/planner/web-search.ts 新增 configureWebSearchProxyResolver / resolveWebSearchProxy / setWebSearchProxyOverrideForTest，插件 onload 注入 loadModelHub 读取 proxyUrl/proxyBypass，requestText 对显式模型代理优先（HTTP 目标普通代理转发、HTTPS 目标 CONNECT 隧道、Proxy-Authorization Basic 认证、排除列表命中直连、显式代理失败直接报错不回退），requestViaHttpProxy 支持代理协议端口识别、认证头、AbortSignal 与超时；searchWeb（DuckDuckGo/Wikipedia）、searchTavily、searchBrave 与 requestTextSmart 全部复用；ai-web-search-dialog 更新代理复用提示；index 新增 setWebSearchProxyForTest / resolveWebSearchProxyForTest / requestTextSmartForTest；参考完成 2026-12-21T03:00，任务类型：功能补齐/功能迁移。\n0.6.300 在 0.6.297 基础上对照 my obsidian modules/llm-hub 按功能补齐全局 HTTP(S) 代理 URL/排除列表与 HTTP CONNECT 隧道：新增 src/api/http-proxy.ts（normalizeProxyUrl 缺协议补 http://、去尾部路径、支持 URL 内嵌 user:pass Basic 认证、非法/非 HTTP(S) 返回空；normalizeProxyBypass 逗号/分号/换行/中文逗号拆分去重小写；shouldBypassProxy 精确主机与 .example.com / *.example.com 后缀匹配；openProxyTunnel 使用 Node http/https CONNECT，Basic Proxy-Authorization，30 秒连接/握手超时与 AbortSignal 取消，HTTPS 目标 tls.connect 包装并带 SNI/ALPN http/1.1）；src/api/http.ts 新增 HttpRequestOptions.proxyUrl/proxyBypass，合并 nodeRequest/nodeStreamRequest 为 sendNodeRequest，桌面端非流式与流式支持显式代理隧道（直连保留 keep-alive，代理每次新建隧道 socket，30x 重定向逐跳重选代理/排除，流式逐块 onChunk），浏览器端忽略显式代理；src/api/ai.ts 的 AiConfig 增加 proxyUrl/proxyBypass 并归一清洗，httpProxyOptions 仅代理合法时附带参数，OpenAI 兼容非流式/流式、Anthropic 流式、Gemini 流式全部传递；src/api/model-hub.ts 的 ModelHubState/ai-models.json 新增并持久化 proxyUrl/proxyBypass，ResolvedModel 与 toAiConfig 透传，fetchProviderModels 与 testModel 接受代理参数；src/components/model-manager-dialog.ts 侧栏新增全局「网络代理」区块（#syfe-mm-proxy-url / #syfe-mm-proxy-bypass / #syfe-mm-proxy-save / #syfe-mm-proxy-status，仅桌面端生效，留空直连），非法代理 URL（如 socks5://）拒绝保存并红字提示，缺协议自动归一，拉取模型/批量测试立即使用当前输入，保存与重开从 ai-models.json 恢复；src/index.ts 新增 testHttpProxyForTest 测试钩子；src/index.scss 新增 .syfe-mm__proxy* 样式；未新增模块目录或插件。参考完成 2026-12-21T01:38，任务类型：功能补齐/功能迁移；参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（llm-hub@0.39.5）；未参考/简化：Obsidian window.fetch/第三方 SDK fetch 补丁改为本插件统一 Node http/https 传输层与模型管理侧栏（非桌面端无 Node 隧道能力，继续沿用原有直连/内核代理）、外部 Tavily/Brave 与免费联网搜索暂未接入显式模型代理（继续沿用现有系统/环境/思源代理探测）、代理 TLS 自定义 CA/客户端证书选项；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，obsidian-my-obsidian 仍 0.2.53，llm-hub 仍 0.39.5；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。\n0.6.297 在 0.6.296 基础上对照 my obsidian modules/llm-hub 按功能补齐本地 RAG 索引/混合检索与 Tavily/Brave 外部联网搜索：src/utils/ai-rag.ts 新增 ai-rag-config.json/ai-rag-index.json 运行态配置与索引（默认 chunkSize=500/chunkOverlap=100/topK=5/scoreThreshold=0.05/hybrid=false/targetFolders=[]/excludePatterns=[]；索引 .md/.markdown/.html/.htm/.txt，目标目录相对路径与 /data、/notes 归一，无效排除正则忽略；HTML 清理 script/style/noscript/标签/实体并保留偏移；按内容哈希增量同步，删除/排除清理，读取失败/空文件/超 512KB 报错保留旧条目）；分词英文/数字词 + 中文 Intl.Segmenter（回退二元组），本地 FNV 512 维向量余弦+阈值、BM25 关键词、向量+BM25 各 30 路 RRF k=60 混合检索，返回 path/chunkIndex/chunkCount/score/text/snippet 与可选 vectorScore/lexicalScore，支持相邻块上下文/合并下一块去重叠；retrieveRelevantNotes 有索引优先索引、空/无索引回退 searchNotes；新增 src/components/ai-rag-search-dialog.ts RAG 检索页签（状态/同步/清空确认/配置/搜索过滤/结果卡片/展开编辑上一块下一块合并/插入对话/复制/打开笔记/已索引文件列表）；ai-chat-dialog 新增「知识库」按钮 #syfe-ai-rag-btn，并在有索引时注入 rag_search 工具（createRagSearchRunner，每轮最多 3 次，空 query 不计数，回传来源路径写工具日志与上下文注记）；src/planner/web-search.ts 新增 ai-web-search.json 配置 provider auto/tavily/brave 与 Tavily/Brave API Key，searchTavily（POST https://api.tavily.com/search）、searchBrave（GET https://api.search.brave.com/res/v1/web/search，描述去 HTML 标签并解码实体），15 秒超时，searchWebConfigured 在 auto 走原 searchWeb、外部提供商缺 Key/失败直接 ok:false 不回退；新增 ai-web-search-dialog.ts 设置框与 #syfe-ai-web-settings 按钮、openAiWebSearchSettings 命令，AI 对话/planner 改调 searchWebConfigured；src/index.ts 新增命令/测试钩子与样式，未新增模块目录或插件。参考完成 2026-12-21 00:25，任务类型：功能补齐/功能迁移；参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（llm-hub@0.39.5）；未参考/简化：外部 embedding 服务（本地向量沿用 src/utils/vector-search.ts FNV 512 维特征哈希）、Gemini 多模态 PDF/图片/音视频索引、多索引/外部索引/索引合并/Jev rerank/搜索直到找到答案循环、Obsidian metadataCache/Vault API、网页搜索模式/来源过滤扩展；参考后上游新提交/新功能/新版本：无（HEAD 49c6f4bd3、origin/main b5ed3f937，obsidian-my-obsidian 仍 0.2.53、llm-hub 仍 0.39.5；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。\n0.6.296 在 0.6.295 基础上对照 my obsidian modules/llm-hub 按功能补齐 Vault 读写工具参考细节：src/utils/ai-vault-tools.ts 的 read_note 支持 path/fileName/activeNote，文本行范围与 PDF startPage/endPage 页码范围（复用 src/utils/pdf-extract.ts extractPdfText，PDF 加入允许读取扩展名，校验正整数/范围/禁止页码与行号混用/无文本与超长截断）；新增文件名解析（相对 /data 自动补 .md、Markdown 裸名/相对路径同名模糊匹配，绝对路径不跨目录猜测，保持 /data 禁止目录与挂载根边界）；read_note_context schema 增加 fileName；search_notes 增加 searchContent（默认 true 保留原语义检索，false 仅按文件名匹配）；list_notes 返回 JSON {success,notes:[{name,path}],count,totalCount,hasMore,message}；propose_edit 保留 oldText/newText 唯一替换并兼容 fileName/activeNote + mode=replace/append/prepend/patch 与 newContent/patches（patch 首个匹配逐条应用，全失败不写盘，部分失败提示已应用数量）；propose_delete 兼容 fileName；rename_note 支持 path/oldPath/fileName 与相对 newPath（缺 .md 自动补全、相同路径/目标已存在报错）；create_note 支持 name+folder+tags（相对 /data、缺扩展名补 .md、tags 生成 #tag 行、缺 content 报错）并保留 path/overwrite；create_folder 支持相对路径；批量工具支持 fileName/oldPath 相对路径解析；src/utils/ai-rag.ts 新增 noteScanCacheAfterCreate/Edit/Delete/Rename 精细同步扫描缓存（仅丢弃变更文件正文/向量缓存并维护已初始化路径列表），写完立即按文件名读取/列目录无需重新扫全库；未新增模块目录或插件。参考完成 2026-12-20 23:59，任务类型：功能补齐/功能迁移；参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（llm-hub@0.39.5）；未参考/简化：read_timeline（依赖 Dashboard Hub 专用 Obsidian Timeline 数据，参考仓库无 Dashboard Hub 模块、思源无对应存储）、get_rag_sync_status（参考 HOST_EXECUTES_RAG_SYNC_STATUS=false 不向模型广告/执行，本插件 RAG 无持久化逐文件同步索引）、update_note/delete_note（参考 NEVER_ADVERTISED 仅旧会话 replay 兼容，本插件继续不广告，由 propose_edit/propose_delete 确认写入）；search_notes 未显式传 searchContent 时默认 true 保留原语义检索（参考默认 false 为仅文件名），显式 false 走文件名；fileName 模糊匹配仅用于 Markdown，PDF 需路径或相对 /data 路径；不引入 Obsidian metadataCache/Vault API；参考后上游新提交/新功能/新版本：无（HEAD 49c6f4bd3、origin/main b5ed3f937，obsidian-my-obsidian 仍 0.2.53、llm-hub 仍 0.39.5；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。\n0.6.295 在 0.6.294 基础上对照 my obsidian modules/llm-hub 按功能补齐 Vault 工具集与对话上下文限制：src/utils/ai-vault-tools.ts 的 VaultToolMode 扩展为 off/read/no-search/all（no-search 保留只读工具但隐藏 search_notes/list_notes；all 增加写、删除、重命名与批量工具）；新增 read_note_context（path/activeNote、searchTerm、linesBefore/linesAfter 夹紧 0-50 默认 2，导出 findVaultTextContexts 忽略大小写字面量匹配并合并重叠/相邻窗口）、list_folders（parentFolder 可选、limit 默认 200 最大 500，BFS 并发读取 /data 与已挂载扫描根，跳过隐藏目录/禁止目录/.git/node_modules/.obsidian/plugins）、create_folder（isAllowedVaultFolder 校验、已存在幂等、同名文件报错、确认后 mkdir）、bulk_propose_edit（edits 最多 50，mode replace/append/prepend，接受 path/fileName 与 content/newContent 别名，确认框勾选应用，写盘前复核文件未变化并 onEdit source=edit）、bulk_propose_delete（fileNames/paths 最多 50，danger 勾选确认，onEdit source=delete）、bulk_propose_rename（renames 最多 50，oldPath/path 与 newPath，缺少扩展名自动补 .md，校验旧文件存在/目标不存在/批量内冲突，确认后 mkdir 父目录并重命名，onEdit source=rename）；新增 VaultBulkConfirmItem/VaultBulkConfirmRequest 与 VaultToolContext.selectConfirm 可选注入（缺省回退普通 confirm 全选），保留既有 read_note/search_notes/list_notes/get_active_note_info/create_note/propose_edit/propose_delete/rename_note 行为与路径安全校验；src/components/ai-ui.ts 新增 aiSelectItems 多选确认弹窗（全选复选框、逐项复选框、无勾选禁用确认、取消/关闭返回 null，危险操作使用 b3-button--remove）；src/components/ai-chat-dialog.ts Vault 下拉新增「Vault：只读不搜索」（localStorage syfe-ai-vault-mode 接受 no-search），selectConfirm 接入 aiSelectItems，发送行新增历史条数输入 #syfe-ai-history-limit（0-99 默认 99，localStorage syfe-ai-max-previous），构建模型请求时用 limitConversationHistory(history, maxPreviousMessages) 保留当前用户消息及最多 N 条历史，本地会话记录仍完整保存；src/utils/ai-chat-history.ts 新增 limitConversationHistory 与 MAX_PREVIOUS_MESSAGES_LIMIT=99（负数夹紧 0，超过 99 夹紧 99）；src/index.scss 新增历史输入与批量勾选弹窗样式；src/index.ts 新增 vaultToolDefinitionsForTest/executeVaultToolForTest/findVaultTextContextsForTest/isAllowedVaultPathForTest/isAllowedVaultFolderForTest/limitConversationHistoryForTest/aiSelectItemsForTest；参考完成 2026-12-20 23:32，任务类型：功能补齐/功能迁移；参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（llm-hub@0.39.5）；未参考/简化：Obsidian 已加载 TFolder 模型改为实时切分 /data 与本地挂载扫描根（不读取 Obsidian 仓库外抽象文件），list_folders 使用有界 BFS（默认上限 200 最大 500、最多扫描 4000 目录）而非一次性返回全部目录，批量确认以本插件勾选弹窗替代 Obsidian Modal/Notice，保留原 path/oldText/newText 与单文件 confirm 协议并兼容批量 fileName/newContent/oldPath 别名，不引入 Obsidian Workspace/Vault API；参考后上游新提交/新功能/新版本：无（HEAD 49c6f4bd3、origin/main b5ed3f937，obsidian-my-obsidian 仍 0.2.53、llm-hub 仍 0.39.5；本地领先的 b1d4270b3、4adcee447 为已排除 Tine 方向）。\\n0.6.294 在 0.6.293 基础上对照 my obsidian modules/llm-hub 按功能补齐模型定价、Token 用量/费用解析与展示、模型目录已知模型：新增 src/utils/model-pricing.ts（MODEL_PRICING 定价表覆盖 Gemini 3.x、GPT-6/5.x/o3、Claude Opus/Sonnet/Haiku 4/5、Grok；getKnownModels 按协议返回已知模型；calculateCost 精确匹配后最长前缀匹配，USD；makeAiUsage / mergeAiUsage 多轮工具调用累计 / sanitizeAiUsage 历史清洗允许 0 费用并过滤负值；formatTokenCount / formatUsdCost / formatAiUsageLabel 中文标签）；src/api/ai.ts 的 ChatStreamResult 增加 usage，OpenAI 流式请求启用 stream_options.include_usage 并解析 SSE/普通 JSON usage（兼容 prompt_tokens/input_tokens 与 completion_tokens/output_tokens），Anthropic 解析 message_start/message_delta/非流式 usage（input/output 取最大值与 server_tool_use.web_search_requests），Gemini 解析 usageMetadata（promptTokenCount、candidatesTokenCount+thoughtsTokenCount、totalTokenCount），均按模型定价估算费用，CLI 路径不返回 usage；src/api/model-hub.ts 的 catalogModels 仅在 availableModels 已拉取成功时合并 getKnownModels，未拉取前不提示内置模型；src/utils/ai-chat-history.ts 的 AiChatEntry 增加 usage 并由 sanitizeEntry 清洗持久化；src/components/ai-chat-dialog.ts 在 assistant 气泡下渲染 .syfe-ai__usage（title「按模型定价表估算，仅供参考」，多轮工具调用累计 usage），buildChatMarkdown 对带用量 AI 消息追加「> 用量：…」；src/styles/ai-agent-extras.scss 新增小号灰色 tabular-nums 用量样式；src/index.ts 新增测试接口；参考完成 2026-12-20 23:03，任务类型：功能补齐/功能迁移，参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（llm-hub@0.39.5）；未参考/简化：流式回答中增量刷新 token 数字（回答结束后显示累计）、CLI backend 用量统计、历史记录费用汇总/账单页面、参考中仅服务 Obsidian 设置页的模型目录联动（本实现接入现有模型管理/对话选择）；参考后上游新提交/新功能/新版本：无（fetch 检查 origin/main 仍 b5ed3f937 / 0.2.53，本地 HEAD 49c6f4bd3 领先的 b1d4270b3、4adcee447 均为已排除 Tine 方向；llm-hub 仍 0.39.5）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T15:05",
        referencedFeatures: "0.6.335 RAG 外部索引目录兼容：参考格式 index.json+二进制 vectors.bin 只读加载、多目录同维度合并与按文件聚合分块、mtime 自动刷新、snake_case 字段兼容、外部只读禁止同步且清空不删文件、当前索引导出为参考格式、外部包向量维度/模式/模型生效与直接存储向量点积、RAG 页签外部路径/导出按钮/只读状态与错误提示、路径解析归一化去重。\n0.6.334 RAG 多索引/外部 Embedding/Gemini 多模态索引：多命名索引配置迁移与增删改切换、独立索引文件随重命名迁移、合并检索 RRF；OpenAI 兼容 /embeddings 与 Gemini 原生 embedContent 文本向量、embedding 维度/模型/Base URL/Key 配置；Gemini Embedding 2 多模态 PDF 6 页分块/图片/音频/视频二进制 inline_data 嵌入与大小限制；向量对齐存储与按模型/模式参数失效重建；RAG 页签索引管理、向量/多模态/合并检索控件、audio/video/profile 徽标与 profile 分块上下文。\n0.6.333 RAG 多格式附件索引与判定回调：AiRagConfig.indexAttachments、PDF/Office 文本提取与图片 OCR 缓存读取、contentType 结果与跳过计数、RAG 检索页签附件索引开关与徽标、searchLocalRag 注入 resolvePdfText/resolveImages 判定回调、Gemini 动态图片 MIME 与图片判定失败回退 OCR 文本评分。\n0.6.332 RAG 判定模型重排与 searchUntilFound：Jev/OpenRouter/TypeSafe/Gemini 判定请求头与端点、0-3 分 rubric/评分校验、逐块批次评分与稳定降序+jevScore、429 retry-after 最多重试3次、20s 超时、内容 SHA-256 缓存（10 分钟 1000 条）、异常/缺分回退原顺序 topK、searchUntilFound 分批继续直到 >=2 分或候选耗尽（回退立即停止）、AiRagConfig 判定字段与旧配置兼容、OpenRouter/Gemini Provider 凭据解析、RAG 检索页签控件与 rag_search runner 提示。\n0.6.330 提供商原生联网搜索：resolveNativeWebSearchProvider 识别 OpenAI Responses/xAI Responses/Anthropic 并排除图像模型与 Gemini/第三方；Responses payload 转换与 SSE 解析 web_search_call/function_call/output_text annotations/usage；Anthropic web_search_20250305 工具、server_tool_use/web_search_tool_result/citations_delta/usage 搜索计数；formatWebSearchCitations 引用插入与来源去重；搜索请求成本估算并计入 usage；AI 对话 native 走原生搜索复用参考来源、不支持回退内置搜索、设置文案更新。\n0.6.329 联网搜索显式 native/external 模式：AiWebSearchMode/AiWebSearchConfig.mode、resolveAiWebSearchMode、resolveAiWebSearchExternalProvider、配置归一持久化、searchWebConfigured 按模式执行、设置对话框 #syfe-websearch-mode 与按模式校验、旧配置兼容。\n0.6.306 代理 TLS 自定义 CA/客户端证书选项：src/api/http-proxy.ts 的 HttpProxyOptions 新增 proxyCaPath/proxyClientCertPath/proxyClientKeyPath，normalizeProxyTlsPath/normalizeProxyTlsOptions/validateProxyTlsOptions（证书/私钥必须成对，中文提示 TLS 客户端证书与私钥必须同时配置）/hasProxyTlsOptions/loadProxyTlsMaterial（Node fs/tls 读取 PEM，自定义 CA 与 tls.rootCertificates 合并保留内置根证书，读取失败中文路径错误）；connectTunnel 对 HTTPS 代理传入 tlsMaterial，wrapTls 对经代理 HTTPS 目标 tls.connect 合并 ca/cert/key；openProxyTunnel 校验并加载后透传；src/api/http.ts 与 src/api/ai.ts 的 HttpRequestOptions/AiConfig 增加三字段并透传重定向；src/api/model-hub.ts 持久化/归一/toAiConfig/fetchProviderModels/testModel 全链路透传；模型管理侧栏新增 CA/客户端证书/客户端私钥三个 PEM 路径输入（#syfe-mm-proxy-ca/#syfe-mm-proxy-cert/#syfe-mm-proxy-key），保存/拉取/测试校验并提示自定义 TLS；src/planner/web-search.ts 联网搜索显式代理 requestViaHttpProxy/requestText 以对象方式合并 ca/cert/key；src/index.ts resolver/test hook 透传；testHttpProxyForTest/setWebSearchProxyForTest 扩展。\n0.6.304 联网搜索/外部文本请求复用显式模型代理：configureWebSearchProxyResolver 在插件 onload 注入 loadModelHub 的 proxyUrl/proxyBypass，resolveWebSearchProxy 归一显式 URL 与排除列表；桌面端 requestText 优先走显式模型代理（HTTP 转发带完整目标 URL，HTTPS CONNECT 带 Host/Proxy-Authorization，代理 URL 内嵌 user:pass Basic 认证，排除列表命中直连，显式代理失败直接抛出不回退；未配置时保留系统/环境/思源代理探测与回退）；requestViaHttpProxy 支持 http/https 代理端口、Proxy-Authorization、AbortSignal 与超时；内置搜索（DuckDuckGo/Wikipedia）、Tavily、Brave、requestTextSmart 统一复用；联网搜索设置提示补全代理复用说明；新增 setWebSearchProxyForTest / resolveWebSearchProxyForTest / requestTextSmartForTest 测试钩子。\n0.6.300 全局 HTTP(S) 代理 URL/排除列表与 CONNECT 隧道：src/api/http-proxy.ts 代理 URL 归一（缺协议补 http://、去路径、内嵌 Basic 认证、非法/非 HTTP(S) 返回空）、排除列表分隔/去重/小写与精确及 .example.com / *.example.com 后缀匹配、openProxyTunnel CONNECT 隧道（30s 连接/握手超时、AbortSignal 取消、非 2xx 报错、HTTPS 目标 TLS 包装含 SNI/ALPN http/1.1）；src/api/http.ts 桌面端非流式/流式统一支持 proxyUrl/proxyBypass（sendNodeRequest、keep-alive 直连、代理新建隧道 socket、重定向逐跳重选代理/排除、流式逐块回调）；src/api/ai.ts AiConfig 代理字段与 httpProxyOptions，OpenAI 兼容非流式/流式、Anthropic、Gemini 全传代理；src/api/model-hub.ts ModelHubState/proxyUrl/proxyBypass 持久化与 ResolvedModel/toAiConfig 透传、fetchProviderModels/testModel 代理参数；模型管理侧栏全局「网络代理」区块（URL/排除/保存/状态提示、非法 URL 拒绝并红字、缺协议自动归一、仅桌面端、留空直连）与 .syfe-mm__proxy* 样式；testHttpProxyForTest 测试钩子。\n0.6.297 本地 RAG 与外部联网搜索：ai-rag 运行态配置/索引（chunkSize/chunkOverlap/topK/scoreThreshold/hybrid/targetFolders/excludePatterns）、Markdown/HTML/TXT 索引与内容哈希增量同步、HTML 清洗与偏移分块、中英文分词、FNV 512 维向量余弦+阈值、BM25 关键词、RRF k=60 混合检索、相邻块上下文/合并、retrieveRelevantNotes 索引优先回退；RAG 检索页签（状态/同步/清空/配置/搜索过滤/结果卡片/展开编辑上一块下一块合并/插入对话/复制/打开笔记/已索引列表）；对话「知识库」按钮与 rag_search 工具（每轮最多 3 次、空 query 不计数、来源路径记入工具日志与上下文）；Tavily/Brave 提供商配置 ai-web-search.json、searchTavily/searchBrave 解析、15s 超时、searchWebConfigured 缺 Key/失败不回退、联网搜索设置框（预填/测试/保存校验）与 #syfe-ai-web-settings 入口、planner/对话改调 configured。\n0.6.296 Vault 读写工具参考细节：read_note path/fileName/activeNote + 文本行范围 + PDF startPage/endPage（extractPdfText、正整数/范围校验、禁止与行号混用、PDF 可读扩展名、无文本/超长截断）；read_note_context fileName；search_notes searchContent=false 文件名匹配；list_notes JSON 统计 count/totalCount/hasMore/message；propose_edit 兼容 fileName/activeNote/mode replace/append/prepend/patch/newContent/patches 且保留 oldText/newText；propose_delete/rename_note/create_note/create_folder/批量工具 fileName/oldPath/name+folder+tags 与相对 /data 解析、缺 .md 补全、目标存在/同路径校验；ai-rag 精细扫描缓存同步 noteScanCacheAfterCreate/Edit/Delete/Rename。\n0.6.295 Vault 工具集与对话上下文限制：VaultToolMode off/read/no-search/all（no-search 隐藏 search_notes/list_notes，read 保留搜索/列目录，all 增加写操作）；read_note_context（path/activeNote + searchTerm + linesBefore/linesAfter 默认 2 最大 50，findVaultTextContexts 忽略大小写并合并重叠/相邻窗口）；list_folders（parentFolder 过滤、limit 默认 200 最大 500、跳过隐藏/禁止目录/挂载根下 .git/node_modules/.obsidian/plugins）；create_folder（允许目录校验、幂等已存在、同名文件报错、确认后 mkdir）；bulk_propose_edit（edits≤50，replace/append/prepend，path/fileName 与 content/newContent 别名，勾选确认、写前复核变化、onEdit source=edit）；bulk_propose_delete（fileNames/paths≤50，danger 勾选确认、onEdit source=delete）；bulk_propose_rename（renames≤50，缺扩展名补 .md、旧文件/目标/冲突校验、mkdir 父目录、onEdit source=rename）；aiSelectItems 多选确认弹窗（全选/逐项/无勾选禁用/取消返回 null）；Vault 下拉 no-search 选项与 selectConfirm 接入；AI 对话发送行历史条数输入（0-99 默认 99，localStorage syfe-ai-max-previous）与 limitConversationHistory 仅限制发送上下文保留当前消息+最近 N 条，本地历史完整保留；新增相关样式与 7 个测试 hook。\\n0.6.294 模型定价、Token 用量/费用与已知模型目录：新增 src/utils/model-pricing.ts，完整并入参考 MODEL_PRICING 定价表（Gemini 3.x、GPT-6/5.x/o3、Claude Opus/Sonnet/Haiku 4/5、Grok），getKnownModels(providerType) 按协议返回 gemini/openai/anthropic/grok 已知模型（未知协议空数组），calculateCost 精确匹配后最长前缀匹配按每百万 token 输入/输出单价换算 USD，makeAiUsage 创建 usage、mergeAiUsage 累计多轮工具调用、sanitizeAiUsage 持久化清洗（允许 0 费用、过滤负值与非法值），formatTokenCount、formatUsdCost、formatAiUsageLabel 输出中文「输入 X · 输出 Y · 共 Z tokens · 费用 $…」；src/api/ai.ts 的 ChatStreamResult 增加 usage?: AiUsage，OpenAI 流式请求带 stream_options.include_usage 并解析 SSE/普通 JSON usage（prompt_tokens/input_tokens、completion_tokens/output_tokens）计价，Anthropic 解析 message_start、message_delta 与非流式 usage（输入/输出取最大值、server_tool_use.web_search_requests）计价，Gemini 解析 usageMetadata（promptTokenCount、candidatesTokenCount+thoughtsTokenCount、totalTokenCount）计价，CLI 路径保持无 usage；src/api/model-hub.ts 的 catalogModels 在 availableModels 已拉取成功时合并 getKnownModels，未拉取前不返回内置模型；src/utils/ai-chat-history.ts 的 AiChatEntry 增加 usage 并由 sanitizeEntry 清洗；src/components/ai-chat-dialog.ts 助手气泡下渲染 .syfe-ai__usage 与 title，多轮工具调用 mergeAiUsage 累计并写入历史（成功/中止/错误 partial），buildChatMarkdown 导出追加「> 用量：…」；src/styles/ai-agent-extras.scss 用量样式；src/index.ts 新增 chatCompletionStreamDetailedForTest、calculateCostForTest、getKnownModelsForTest、makeAiUsageForTest、mergeAiUsageForTest、formatAiUsageLabelForTest、sanitizeAiUsageForTest、catalogModelsForTest。\\n0.6.293 语音对话与语音口令自动发送：新增 src/utils/ai-voice-chat.ts 纯函数（有效发送口令默认/自定义、尾部标点剥离、拉丁口令词边界、输入末尾匹配、选区粘贴合并匹配、明文标记 ⟦voice-chat⟧ 解析、光标插入听写文本并补分隔空格、自动朗读系统提示）；AI 对话发送行新增「语音对话」按钮、「口令发送」复选框与口令输入框，设置持久化 localStorage syfe-ai-voice-submit / syfe-ai-voice-phrase；Web Speech Recognition 连续听写（zh-CN、continuous、interimResults），支持中间结果、跨自动重启累积文本、无权限/无麦克风/服务不可用错误提示与会话恢复；开启语音对话自动勾选「朗读回答」并持久化，系统提示附加口语化朗读要求；发送请求时暂停识别，完成后延时续听；粘贴带标记内容时未开启/忙碌仅插入无标记正文、会话中带正文自动发送、仅标记结束会话；普通粘贴和手动输入末尾命中口令时去除口令并自动发送；切换/新建会话与销毁对话框结束语音；不支持时按钮禁用；新增样式与 9 个测试 hook。\\n0.6.292 外部技能导入：固定官方仓库 takeshy/llm-hub-skills；拉取并校验 skills/<id>/manifest.json（id/name/version/description/compatibility.plugins/hostPatches）；semver 解析与比较；宿主能力版本按 llm-hub 0.39.5 校验；官方目录过滤不兼容项并排序；拉取技能文件并安装到 /data/ai-skills/<id>/；统一 diff 应用 hostPatches 的修改/新建/删除文件、多文件与 a/ b/ skills/<id>/ 前缀，仅应用当前宿主补丁并跳过逃逸路径；版本守卫（已安装 >= 源版本跳过，新版本更新，无 manifest 版本覆盖）；自定义技能读取 manifest version 与 extras 非 references/scripts/workflows 文件；安全相对路径归一化拒绝绝对路径/盘符/./../.sy；技能管理弹窗新增官方仓库导入对话框（来源说明、刷新列表、可安装/更新列表、已安装列表、版本标签、确认与刷新通知）与版本 badge；新增 .ts/.mts/.cts（npx --no-install tsx / tsx）与 .rb（ruby）脚本解释器与模板。\\n0.6.283 Agent Skills：/data/ai-skills/<id>/ 目录与 SKILL.md frontmatter（name/description）解析；references/ 参考资料、scripts/ 可执行脚本（.js/.mjs/.cjs 优先 node、回退 Electron Node；.py/.sh/.ps1；30 秒超时；执行前确认）、workflows/ hub-workflow 工作流；3 个默认启用内置技能（思源 Markdown 写作、思源 Whiteboard/Canvas 规划、思源笔记检索与归纳）；技能管理对话框（新建、复制内置为自定义、编辑保存、删除技能与文件、新建参考/脚本/工作流、启用勾选）；聊天按会话技能弹层勾选启用并持久化 localStorage syfe-ai-skills-active；/技能id 斜杠候选临时调用并插入「请使用技能「…」：」；发送时系统提示注入本次激活技能的 SKILL.md 说明与文件清单，工具定义暴露 skill_list、skill_read、skill_run_script、skill_run_workflow 并接入聊天 tool_call 循环与脚本确认弹窗。\\nAI 日志安全：PBKDF2-SHA256 200000 次派生 + AES-256-GCM 自包含加密信封；ai-log-security.json 保存 salt/verifier/encryptChat/encryptWorkflow 且密码仅本会话内存缓存；安全对话框设置密码（≥4 位并确认）后立即加密已有明文对话历史与工作流日志；解锁/锁定本会话；分项开关加密范围保存时即时加密/解密已有文件；修改密码并重加密；验证后解密日志并移除密码；锁定状态读取/写入阻断并提示，重新打开 AI 对话或点击工作流历史时密码解锁。\\n工作流执行历史：ai-workflow-history.json 最多 40 条执行记录（名称、路径、开始时间、耗时、成功/失败、错误、日志、结果变量）；工作流运行结束自动记录；工作流对话框「历史 (N)」面板列表/详情/清空/收起；历史加密时点击历史弹密码框解锁，锁定运行保存保护与错误提示。\\nAI 回答朗读：助手每条回答附「朗读」按钮，点击调用 speakText 走语音面板/系统 TTS（kind=text）；发送区「朗读回答」复选框持久化 localStorage syfe-ai-readaloud，成功后自动朗读最终回答。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / llm-hub@0.39.5",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.335 已补齐原未参考的参考格式外部索引目录（index.json + vectors.bin）只读导入/合并/自动刷新与导出；仍不迁移独立 Jev 全局设置页/多 provider 选择页（判定配置并入 RAG 检索页签）。\n0.6.334 已补齐原未参考的外部 OpenAI/Gemini embedding 服务、Gemini Embedding 2 多模态 PDF/图片/音视频索引与内部多命名索引/合并检索；仍不迁移参考的独立外部索引目录/二进制 vectors.bin 导入格式（本实现使用各命名索引独立 JSON 向量缓存）与独立 Jev 全局设置页/多 provider 选择页（判定配置并入 RAG 检索页签）。\n0.6.333 已补齐原未参考的 PDF/图片解析评分回调（resolvePdfText/resolveImages）与 PDF/Office 提取文本、图片 OCR 缓存附件索引（indexAttachments；图片无 OCR 缓存时跳过并保留旧条目，不自动触发 OCR）；仍不迁移参考的独立 Jev 全局设置页与多 provider 选择页（判定配置并入 RAG 检索页签）、外部 embedding 服务、Gemini 多模态 PDF/图片/音视频索引与多索引合并。\n0.6.332 已补齐原未参考的 Jev/Gemini RAG 重排与搜索直到找到答案循环；\n0.6.330 已纠偏 0.6.329 native 为提供商原生联网搜索（仅 OpenAI/xAI/Anthropic 官方端点；Gemini/第三方兼容端点/本地提示不支持或回退内置搜索，不迁移 Gemini grounding 与其他搜索 provider）；继续不迁移 Jev/Gemini RAG 重排、外部 embedding 服务与 Gemini 多模态 PDF/图片/音视频索引、多索引合并与搜索直到找到答案循环、搜索来源过滤扩展；其余历史简化见下。\n0.6.329 已补齐原未参考的联网搜索显式 native/external 模式（参考 core/webSearchMode.ts；保留 auto 以兼容旧配置）；仍不迁移 Jev/Gemini RAG 重排、外部 embedding 服务与 Gemini 多模态 PDF/图片/音视频索引、多索引合并与搜索直到找到答案循环、搜索来源过滤扩展；其余历史简化见下。\n0.6.306 已补齐原未参考的代理 TLS 自定义 CA/客户端证书选项（已并入模型管理与联网搜索显式代理）；0.6.304 未参考/简化：非桌面端无 Node 隧道能力继续沿用 httpRequest/内核代理。\n0.6.300 未参考/简化：Obsidian window.fetch/第三方 SDK fetch 补丁改为本插件统一 Node http/https 传输层与模型管理侧栏（非桌面端无 Node 隧道能力，继续沿用原有直连/内核代理）。\n0.6.297 未参考/简化：外部 embedding 服务（本地向量沿用 src/utils/vector-search.ts FNV 512 维特征哈希）、Gemini 多模态 PDF/图片/音视频索引、多索引/外部索引/索引合并/Jev rerank/搜索直到找到答案循环、Obsidian metadataCache/Vault API、网页搜索模式/来源过滤扩展。\n0.6.296 未参考/简化：read_timeline（依赖 Dashboard Hub 的 Obsidian Timeline 数据，参考仓库无该模块且思源无对应存储）；get_rag_sync_status（参考 HOST_EXECUTES_RAG_SYNC_STATUS=false 不广告不执行，本插件 RAG 无持久化逐文件同步索引）；update_note/delete_note（参考 NEVER_ADVERTISED 仅旧会话 replay 兼容，继续不广告）；search_notes 未传 searchContent 时默认 true 保留本插件原语义检索（参考默认 false 仅文件名），显式 false 走文件名；fileName 模糊匹配仅 Markdown，PDF 需路径/相对 /data 路径；不引入 Obsidian metadataCache/Vault API。\n0.6.295 未参考/简化：Obsidian 已加载 TFolder 模型改为实时读取 /data 与本地挂载扫描根，list_folders 使用并发有界 BFS（默认 200/最大 500 条、最多扫描 4000 目录）而非一次返回全量目录；批量确认以本插件勾选弹窗替代 Obsidian Modal/Notice，保留原 path/oldText/newText 单文件协议并兼容 fileName/newContent/oldPath 别名；不引入 Obsidian Workspace/Vault API。0.6.294 及更早：上游 RSA 密钥对日志加密信封格式（本实现为 PBKDF2-SHA256+AES-256-GCM 自包含 JSON envelope）；外部 .codex/skills、.agents/skills 技能发现与写入（本实现为 /data/ai-skills 内置+自定义，另支持官方 llm-hub-skills 仓库导入）；live voice 实时语音模型对话（WebSocket 实时音频流；本实现用本地 Web Speech 连续听写 + 回答朗读 + 口令自动发送替代 speech-popup）；Claude/Codex/Antigravity 等外部 CLI backend 的 LLM Hub 配置界面与 CLI usage 统计；Discord/Dashboard 等外部集成；额外联网搜索 provider 接入；模型用量展示的流式实时刷新、历史费用汇总/账单统计界面（本实现回答结束后展示累计与导出）。",
        newCommits: "无（0.6.330 参考完成后检查：origin/main 仍为 b5ed3f937〔2026-12-16〕；本地参考 HEAD 49c6f4bd3 领先 origin/main 的 b1d4270b3、4adcee447 均为已排除的 Tine 方向提交）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，modules/llm-hub 仍 0.39.5）",
    },
    life: {
        status: "included",
        note: "既有：planner life 能力（0.6.151 最近文件、0.6.267 时间面板与习惯跳过日、0.6.268 每周 N 次与里程碑、0.6.273 同一时区多城市并列）；0.6.372 对照参考 modules/life 按功能补齐 HOME 大日历当日文件变化：PlannerSettings 新增 homeCalendarShowAdded/homeCalendarShowModified（默认 true）并持久化 planner.json，日历设置新增「当天新增文件」「当天修改文件」开关；日历当日明细异步加载「文件变化」区块，历史日聚合 vault-log 记录，今天结合 latest 基线实时 scanVaultSignatures + diffSnapshots 与当天记录合并（新增优先去重、按 zh-CN 路径排序、点击打开文件、旧异步请求防覆盖），新增样式与空态提示；0.6.301 对照参考 modules/life 按功能补齐 HOME 今日页区块自定义排序：src/planner/today-sections.ts（10 区块注册表、normalizeTodaySectionOrder）、PlannerSettings.todaySectionOrder 持久化 planner.json、规划器设置 ↑/↓ 排序与恢复默认、今日页按配置渲染并保留顶部 hero；0.6.302 对照参考 modules/life 按功能补齐 HOME 保存历史区块：今日页保存历史「列表 / 按文件夹」模式、逐级目录树折叠与文件总数、文件行展开最近 10 条版本（标签/收藏 ★/时间/字数和超出提示）、点击版本只读快照预览弹窗、头部刷新/全部历史/云端历史提示；0.6.304 补齐云端历史按钮联动：点击唤起 virtual-tree 居中挂载面板并提示右键 OneDrive / 百度网盘文件「云端历史版本」（配合 0.6.303 右键入口与统一云历史弹窗）；参考完成 2026-12-22 07:58，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T07:58",
        referencedFeatures: "0.6.372 HOME 大日历当日文件变化：homeCalendarShowAdded/homeCalendarShowModified 默认 true、planner.json 持久化与日历设置 checkbox；当日明细异步「文件变化」区块（今天实时基线 diff + 当天 vault-log 记录、历史日聚合当天记录、新增/修改去重与路径排序、文件按钮点击 openEntry 打开、旧请求 token 防覆盖、两个开关独立控制与空态/禁用提示、.syfe-pl__dayfiles 样式）。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：当日明细显示「文件变化 新增 10」及可点击路径按钮，关闭当天新增保存后 planner.json homeCalendarShowAdded=false/homeCalendarShowModified=true 且明细显示「当天没有新增/修改的文件。」，重新勾选保存后恢复 10 项。\n0.6.304 云端历史入口联动：保存历史区块「云端历史」按钮点击检查 .syfe-mtree-dock 可见性，不可见则点击挂载树 dock 图标唤起挂载面板，并显示「在挂载面板右键 OneDrive / 百度网盘文件 →「云端历史版本」。」提示；挂载面板未注册时给出降级提示；配合 0.6.303 虚拟文档树右键云端历史入口与 OneDrive/百度统一云端历史弹窗闭环。\n0.6.302 HOME 保存历史区块：列表 / 按文件夹常显模式按钮与当前高亮、列表最近 10 个有历史文件与「…还有 N 个文件（切到「按文件夹」查看全部）」、按文件夹按路径构建逐级目录树（目录按名称排序、文件按 basename 排序、目录行折叠/展开并记忆 todaySaveCollapsedDirs、统计含子目录的文件总数）、列表区独立滚动 max-height:320px；文件行 ▸/▾ 与「N 版本 · 最近时间」，点击展开最近 10 条版本（标签或类型名：保存前/手动/自动快照/恢复前备份/写盘/写盘前，收藏 ★，M-DD HH:mm 时间与字符数，超过 10 条显示「…还有 N 个版本」），双击文件行打开完整版本历史；点击版本行打开只读快照预览 Dialog（标题「路径 · 时间」，正文 <pre> 转义显示 FileVersion.content，空内容显示「(空文件)」，无编辑控件，版本不存在/读取失败提示「读取历史版本失败…」）；头部保留刷新/全部历史并新增云端历史提示按钮（提示 OneDrive 文件在挂载面板打开后从编辑器顶部「☁ 云端版本」或 OneDrive 同步面板查看云端历史）。0.6.301 HOME/今日页区块自定义排序：TODAY_SECTIONS 注册表（10 区块中文名与默认顺序：overview 今日执行概览、habits 今日打卡、tasks 今天的任务、countdowns 倒数日、timer 开始专注、recentFiles 最近文件、todayChanges 今日库变化、vaultRecords 库记录、gitHistory Git 历史、saveHistory 保存历史）、normalizeTodaySectionOrder（保留合法且不重复 id、缺失项按默认相邻区块插入且保持已有相对顺序、非法项丢弃）；PlannerSettings.todaySectionOrder 默认值与 planner.json 持久化，store sanitize 在加载/保存时对旧配置缺字段/脏数据自动归一；规划器设置对话框「今日页区块排序」列表（逐行区块名 + ↑/↓，首项上移/末项下移禁用、隐藏输入、恢复默认顺序按钮，保存生效并刷新今日页）；今日页保留顶部 hero，按归一后的配置顺序渲染区块，设置列表名称与页面区块标题一致。累计此前已参考 life 能力：0.6.151 最近文件区（最多 12 条、文件/思源文档混合、相对时间、点击打开、刷新与打开后自动刷新）；0.6.267 时间面板（本地时钟/SVG 表盘、世界时钟 16 城预设与跨日今天/昨天/明天/UTC 偏移、倒计时快捷预设/编辑与自定义时长、正计时计圈）与习惯跳过日（skips 持久化、不断签/不进完成率与今日汇总分母、卡片/热力图/月历跳过态与取消）；0.6.268 每周 N 次习惯（任意日打卡、周目标、提前达标、周连续/最佳/近 4 周完成率、提醒适配）与天/周里程碑（下个里程碑、跨里程碑通知、今日全部完成提示）；0.6.273 世界时钟同一时区多城市并列（允许同 IANA 时区不同显示名、按 tz 分组同排、各自移除、同名同区拦截）。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/life（无独立 manifest 版本号）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.372 未参考/简化：日历文件变化仅展示当前已加载库记录与实时库签名差异，不额外实现参考的独立 HOME 嵌入视图；两个开关仅控制大日历当日明细区块显示，不影响日历点阵标记。0.6.304 未参考/简化：无（已补齐对比参考的云端历史按钮切挂载面板与提示；挂载面板右键云端历史入口与 OneDrive/百度统一弹窗已在 0.6.303 提供）。0.6.302 遗留简化：参考 external「库外」标记与独立 save-control 快照读取改为目标本地版本库 file-versions 的 FileVersion.content（仅工作空间版本路径）；双击文件行打开完整历史为目标保留增强；HOME 区块排序未做拖拽排序（保留 ↑/↓ 与恢复默认）。此前 0.6.301 未参考/简化：Obsidian 嵌入视图宿主与视图导航（改为 planner 页签承载）；参考 HOME 的 calendar（大日历）/diary（日记）区块由目标已有 planner 日历/日记能力覆盖，不重复放入今日页；排序未提供拖拽排序与隐藏/禁用区块开关（提供 ↑/↓ 与恢复默认）；参考默认 8 区块（todayChanges/recentFiles/vaultLog/gitHistory/saveHistory/calendar/diary/overview）映射到目标今日页 10 区块并保留目标特有 habits/tasks/countdowns/timer；未新增模块目录或独立插件。",
        newCommits: "无（0.6.304 参考完成后检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，modules/life 无独立 manifest 版本）",
    },
    momentum: {
        status: "included",
        note: "0.6.366 对照参考 modules/momentum 0.9.0 按功能补齐通知与财务设置（参考完成 2026-12-22 05:08，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：PlannerSettings 新增 notifyReminders（默认 true，关闭后抑制任务到点/提前 remindBefore/计划开始前 lead 与习惯每日提醒，保留超时、预计超时、DDL 通知）、reminderCheckIntervalMs（默认 60000，限制 5000–600000，设置面板按秒 5–600）、financeCurrency（空=¥，最长 8 字符）、financeExportFolder、financeExcelExportFolder；src/planner/store.ts 设置清洗与目录归一（修复前导斜杠处理）；src/planner/remind.ts 按检查间隔动态 setInterval 并监听 PLANNER_CHANGED_EVENT 重排定时器；src/planner/dialogs.ts 新增「提醒事项」「检查间隔」「财务」设置区；新增 src/planner/finance-format.ts 提供 financeCurrencySymbol/normalizeFinanceExportFolder/financeNoteFolder/financeExcelExportFolder/formatFinanceMoney，财务视图/任务计费徽标/月报/项目统计/可读笔记金额统一使用动态货币符号；财务视图月报保存目录动态化并复用 hpath 查询；月度/年度 Excel 在配置目录时直接写入 /data/<folder>/<filename>，Excel 目录为空回退 Markdown 目录，均为空走浏览器下载，失败提示并回退下载；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）设置保存/持久化/定时器重排为 15s、财务视图与月报使用 $ 且无 ¥、月报笔记落盘、月度/年度 Excel 直接保存与目录回退通过，tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T05:08",
        referencedFeatures: "0.6.366 提醒事项子开关（notifyReminders，抑制任务/习惯提醒但保留超时与 DDL 类提醒）、提醒检查间隔（reminderCheckIntervalMs，5–600 秒设置面板、持久化并动态重排提醒 ticker）、财务货币符号（financeCurrency，空=¥、最长 8 字符）、财务月报笔记目录（financeExportFolder，留空沿用 财务月报）、财务 Excel 导出目录（financeExcelExportFolder，留空空回退 Markdown 目录、均空回退下载，直接写 /data 并带失败回退）。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/momentum 0.9.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Ollama 设置由目标规划器 AI 模型体系替代；通知/财务设置并入目标规划器设置对话框，不照搬 Obsidian 设置页外观；Excel 导出沿用目标 SpreadsheetML 实现并直接保存到配置目录；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/momentum 仍 0.9.0）",
    },    "virtual-tree": {
        status: "included",
        note: "虚拟文档树插件主体；0.6.303 对照参考 modules/virtual-tree 按功能补齐云端历史版本统一入口（OneDrive / 百度同步空间）：src/api/onedrive.ts 新增 odListHistoryFiles/odRestoreVersion 与 odListVersions 分页倒序，src/api/baidu-pan.ts 新增 bdListRevisions/bdRestoreRevision 与 normalizeBaiduRevisions，src/components/od-version-dialog.ts 新增 openCloudHistoryDialog/openOneDriveHistoryBrowser 与可注入 deps，src/dock/mount-tree-dock.ts 增加云端历史/文件夹历史/总历史右键入口，src/index.ts 注册 openOneDriveHistory 命令与 4 个测试钩子，src/index.scss 与中英文 i18n 同步更新；参考完成 2026-12-21 02:37，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T02:37",
        referencedFeatures: "OneDrive 历史文件枚举（Graph children 递归 BFS、idCache 回填、modified 倒序、maxFiles/maxDepth 截断）、OneDrive 版本分页拉全/时间倒序、odRestoreVersion（itemId → 下载版本内容 → 上传覆盖原路径）；百度同步空间 revision 列表与归一（秒/毫秒时间、isCurHistory/index 当前标记、空 revision 过滤、时间倒序、data.list/数组兼容）、bdRestoreRevision（revisionrevert type=new&ondup=fail 另存为新文件、Web UA 与 token 缓存）；统一云端历史弹窗（云端路径与服务商说明、版本时间/大小列表、当前版本「当前」徽标无按钮、OneDrive 预览/恢复、百度另存为、OneDrive 2MB 预览限制、空文件 `(空文件)`、错误与空态文案、200/300 字符截断与重试、确认与成功 snackbar）；OneDrive 文件夹历史与总历史浏览器（筛选文件路径、刷新、状态统计、触顶提示与无匹配提示、嵌套打开统一版本弹窗）；挂载树右键入口（云端历史版本… / OneDrive 文件夹历史… / OneDrive 总历史…）与 openOneDriveHistory 命令、样式及测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/virtual-tree（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "无真实 OneDrive/百度账号，未做真实云端网络联调（以接口实现 + 可注入 deps 的 UI 实测验证）；百度仅支持同步空间且依赖网页 Cookie；OneDrive 预览上限 2MB；历史文件枚举默认上限 1200 文件/深度 12；不做云端版本删除；Obsidian Modal/Notice 改为思源 Dialog/snackbar；未新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，modules/virtual-tree 无独立 manifest 版本）",
    },
    "sync-engine": {
        status: "included",
        note: "0.6.275 按功能并入 S3 / WebDAV / GDrive / Dropbox 同步增强：Glob 逐路径策略、客户端端到端加密、智能合并/跳过冲突策略、启动/焦点/文件变化触发同步、修改时间同步、限流/并发/内存预算与自定义请求头；参考完成 2026-12-20，参考时上游 obsidian-my-obsidian@0.2.52 / 4adcee447。",
    },
    "diagnostics": {
        status: "included",
        note: "0.6.276 补齐数据治理：模块数据文件清单与 Top 8 / 异常项体检、导出全部模块数据备份（模块数据 / 缓存 / 日志 / 备份残留 / 超大文件分类并列出跳过项）、从备份导入恢复（覆盖前自动 .bak-preimport）、单文件导出/导入/归档重置、生成工作空间 data/Diagnostics/插件体检-<时间>.md；参考完成 2026-12-20，参考时上游 obsidian-my-obsidian@0.2.52 / 4adcee447。",
    },
    "task-center": {
        status: "included",
        note: "0.6.364 对照参考 modules/task-center 按功能补齐 maxTasks 最多任务数（参考完成 2026-12-22 04:15，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/planner/md-tasks.ts 的 MdTaskSettings 新增 maxTasks（默认 2000，normalizeMdTaskSettings 限制 100–20000），scanMdTasks 排序后截断前 N 条并将 truncated 置为 filesTruncated || tasksTruncated；src/planner/views/md-tasks.ts 设置弹窗新增「最多任务数」输入（id syfe-md-max-tasks）保存并重新打开回显；界面状态显示达到上限。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T04:15",
        referencedFeatures: "0.6.364：task-center maxTasks 最多任务数设置（默认 2000，范围 100–20000）、扫描排序后截断并标记 truncated、设置弹窗输入与回显。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / task-center",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "参考 task-center 的独立设置页/多视图外壳不照搬，maxTasks 并入目标 Markdown 任务设置弹窗；参考任务中心其余提醒/查询/计划视图已由目标既有 planner 与 Markdown 任务能力覆盖。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53）",
    },
    "advanced-uri": {
        status: "included",
        note: "0.6.364 对照参考 modules/advanced-uri 2.2.1 按功能补齐设置、链接格式模板、12 条复制 URI 命令与文件菜单（参考完成 2026-12-22 04:15，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 AdvancedUriSettings（openFileOnWrite/openFileOnWriteInNewPane/openDailyInNewPane/openFileWithoutWriteInNewPane/useUID/addFilepathWhenUsingUID/idField/includeVaultName/vaultParam/linkFormats）持久化 advanced-uri.json，高级 URI 对话框新增折叠设置区自动保存与回显；generateAdvancedUri 按参考参数顺序生成 obsidian://adv-uri，useUID 自动写入/复用 frontmatter id、addFilepathWhenUsingUID 控制 filepath，includeVaultName/vaultParam 控制 vault 名称或工作区 ID；expandAdvancedUriLinkFormat 支持 {{uri}}/{{path}}/{{folder}}/{{name}}/{{vaultName}}/{{vaultId}}/{{uid}}/{{alias}} 与多模板选择；新增 12 条复制 URI 命令（当前文件含选项/简单/格式化/今日日记/搜索替换/命令/当前块/格式化/工作区/画布选中节点/画布视口，命令总数 657）及每日/搜索替换/命令/工作区配置弹窗；文件树与面包屑右键新增复制高级 URI/复制格式化高级 URI；Canvas 页签通过 syfe:canvas-uri-context 返回选中节点与视口；写后自动打开与新页签行为按设置控制，默认 id 时兼容旧 uid 字段。\n0.6.343 继续对照 my obsidian modules/advanced-uri 按功能并入最后 6 项剩余能力（src/utils/advanced-uri.ts、src/utils/file-ref.ts、src/tabs/markdown-tab.ts、src/editor/cm6-markdown.ts、src/index.ts）：enable-plugin/disable-plugin 解析已安装插件并调 /api/petal/setPetalEnabled 启停（拒绝停用当前插件自身）；column/offset/viewmode 写入待定位 FileRef 并由 resolveFileRefPosition 换算行列/文档字符偏移（offset 优先），Monaco/CM6/阅读态应用并在复用页签时先切模式；confirm 在命令执行后 750ms 点击最上层对话框主按钮；await-sync 轮询 /api/sync/getSyncInfo 与 getSyncSourceState（未启用直接继续，最长 60s）；queryOf、执行框、设置页说明与链接确认同步更新。参考完成 2026-12-21 19:39，任务类型：功能补齐/功能迁移，参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（advanced-uri@2.2.1）；未参考/简化：await-sync 对接思源内置同步而非 Obsidian Sync 私有实例、disable-plugin 禁止停用当前插件自身、eval 上游已移除；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53、advanced-uri 仍 2.2.1）。\n0.6.342 继续对照 my obsidian modules/advanced-uri 按功能并入剩余宿主能力（src/utils/advanced-uri.ts、src/index.ts）：新增 x-success/x-error 外部回调（成功追加 title、filepath、advanceduri、urlkey=advanceduri，失败追加 errorMessage，仅允许 http/https 等安全协议）；workspace/saveworkspace 接入思源原生命名布局（读写 window.siyuan.storage[\"local-layouts\"] 与 /api/storage/setLocalStorageVal，saveworkspace 保存 window.siyuan.config.uiLayout 与 local-filespaths 快照，workspace=名称 通过 /api/system/setUILayout 恢复并刷新，clipboard 复制工作区 URI，openmode=silent 只写不刷新）；bookmark 按标题/id/URL 打开浏览器书签面板书签（bookmarksStore.list 或 bookmarks.json 回退，openmode=silent 只返回消息）；settingid/settingsection 打开插件设置页（映射 appearance/editor/files/community-plugins 等）并定位设置项或填充顶部搜索；updateplugins 调 /api/bazaar/getInstalledPlugin 与 getBazaarPlugin 对比版本/outdated 汇总可更新插件并打开思源插件市场；unsupported 仅保留上游已移除的 eval。参考完成 2026-12-21 19:12，任务类型：功能补齐/功能迁移，参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（advanced-uri@2.2.1）；未参考/简化：enable-plugin/disable-plugin 无可靠思源前端开关接口、eval 上游已移除、column/offset/viewmode/await-sync 等 Obsidian 编辑器内部定位细节未单列；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53、advanced-uri 仍 2.2.1）。\n0.6.286 对照 my obsidian modules/advanced-uri 按功能并入剩余本地能力：uid 按 /data 下 Markdown frontmatter 顶层 uid 查找文件（跳过 storage/plugins/widgets/assets/emojis/snippets/themes/appearance/av，最多 4000 个 .md，3 秒 TTL 缓存并写穿透），命中覆盖 filepath；uid 未命中但提供 filepath/filename 时写入/打开时用 withFrontmatterUid 补齐或更新顶层 uid 并保留正文与其余字段；canvasnodes=n1,n2 读取 .canvas 校验节点后选中节点并 zoomToSelection；canvasviewport=x,y,zoom 支持 - 不改、--N/++N 相对平移/缩放、缩放夹紧 0.2–3，通过 syfe:canvas-uri 事件驱动 Canvas 页签；parseAdvancedUri 改自定义解码保留 +（不破坏 ++N 与 base64 data）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T04:15",
        referencedFeatures: "0.6.364：AdvancedUriSettings 十项设置持久化与对话框折叠设置区；generateAdvancedUri 参数排序/useUID 自动写入复用/idField 运行期支持/includeVaultName/vaultParam；链接格式模板八种占位符与多模板选择；12 条复制 URI 命令、每日/搜索替换/命令/工作区弹窗、文件树右键复制高级 URI 与格式化链接、Canvas 上下文事件；写后/只读打开页签行为设置。\n0.6.343：enable-plugin/disable-plugin 按 id/显示名解析已安装插件并调用 /api/petal/setPetalEnabled 启停（拒绝停用当前插件自身，未知插件报错）；column/offset/viewmode 通过 FileRef.resolveFileRefPosition 解析 1-based 行列与 0-based 字符偏移（offset 优先、越界收敛），Monaco 源码态/CM6 实时预览与阅读态应用，复用页签切换 viewmode 时保留待定位引用；confirm 在命令执行后 750ms 自动点击最上层对话框主按钮；await-sync 轮询思源内置同步状态（未启用直接继续，最长 60s）。\n0.6.342：x-success/x-error 回调（URL 追加 title/filepath/advanceduri/urlkey 或 errorMessage，拒绝 javascript:/data:/file:）；workspace/saveworkspace 原生布局保存/切换/复制 URI，兼容 local-layouts、local-filespaths 与 /api/system/setUILayout；settingid/settingsection 打开插件设置页并定位设置项/搜索（community-plugins/plugin-browser 映射思源插件市场，appearance/editor/files 等别名映射）；updateplugins 对比已安装与集市插件版本并汇总可更新项、非 silent 时打开思源插件市场；bookmark 按标题/id/URL 打开浏览器书签（openmode=silent 静默）；对话框、设置页说明、queryOf 识别与链接确认（saveworkspace/workspace 切换）同步更新；runAdvancedUri 统一捕获成功/失败触发 x-success/x-error。\n0.6.286：advanced-uri 的 uid 参数：扫描 /data 下 Markdown frontmatter 顶层 uid（跳过 storage/plugins/widgets/assets/emojis/snippets/themes/appearance/av，最多 4000 个 .md，3 秒 TTL 缓存、写盘后写穿透），命中后覆盖 filepath，未命中且提供 filepath/filename 时在写入/打开时补齐或更新 frontmatter uid（保留其余字段与正文），仅 uid 找不到时报错；canvasnodes 参数：读取 .canvas 校验节点 id，复用或打开 Canvas 页签，选中指定节点并 zoomToSelection（隐藏/零尺寸视口回退 1000×700）；canvasviewport=x,y,zoom 参数：支持 - 保持不变、--N/++N 相对平移/缩放、绝对设置、缩放夹紧 0.2–3，非法节点/不足三段报错；parseAdvancedUri 自定义 & 拆分与 decodeURIComponent 保留 +；对话框与设置页说明更新，测试接口 runAdvancedUriForTest。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / advanced-uri@2.2.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.364 新增差异：Obsidian 设置页/文件选择器外壳改为高级 URI 对话框折叠设置区与目标 openFilePicker；openDailyInNewPane 参考上游未实际使用，仅保留持久化/回显。await-sync 使用思源内置同步状态而非 Obsidian Sync 私有实例（未启用同步直接继续）；disable-plugin 禁止停用当前插件自身；eval（上游已因安全移除）；Obsidian 画布内部 tx/ty/tZoom 语义（本插件使用自身 panX/panY/zoom 像素语义）。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，advanced-uri 仍 2.2.1）",
    },
    "attachment-manager": {
        status: "included",
        note: "0.6.335 对照参考 modules/attachment-manager（pdf.ts/sidecar.ts）按功能补齐 PDF 关键词与修改时间：src/utils/pdf-metadata.ts 的 PdfMetadata 新增 keywords 与 modificationDate，解析 Info Keywords（按逗号/分号/空白拆分去重）与 ModDate（沿用 pdfDate 输出 YYYY-MM-DD HH:mm）；src/extensions/attachment-sidecar.ts 侧车新增 pdf_keywords / pdf_modified 并把关键词并入 tags；src/components/pdf-info-dialog.ts 信息表新增「关键词」「修改时间」行。参考完成 2026-12-21 15:05，任务类型：功能补齐/功能迁移。\n0.6.217 并入侧车库（元数据笔记位置/模板/回填/未链接/索引）；0.6.290 对照 my obsidian modules/attachment-manager 按功能补齐侧车自动同步与监控目录（src/extensions/attachment-sidecar.ts、src/components/attachment-manager-dialog.ts、src/components/attachment-import-dialog.ts、src/index.ts）：新增 watchFolder 监控目录（默认 assets，显式留空表示整个 /data，专门文件夹模式排除 noteFolder 并跳过 plugins/widgets/storage/temp/history 等顶层目录）、autoCreate/autoDelete/updateDatesOnModify 开关；运行期 fs.watch 递归监听（550ms 防抖，失败降级 3s 轮询）与 syfe:files-changed 事件触发差分扫描；启动/重载基线不自动回填；新增附件自动建侧车（模板 created/updated 使用真实文件出生/修改时间）、原附件重命名/移动按 inode+出生时间识别并迁移侧车、同步更新 attachment/resource/_filePath/_fileType/updated 与 title/正文路径、原附件修改更新 updated 日期、原附件删除把确实指向它的侧车移入插件回收站；导入弹窗上传后 5 秒抑制自动建侧车避免抢跑；附件管理弹窗新增监控目录与自动开关 UI/预览，新增同步状态/事件/手动扫描/基线/抑制测试接口。0.6.291 继续补齐 EXIF 五组开关与扩展解析（exifGroups date/location/captions/camera/image-details 默认全开；parseExif 支持 IFD0/Exif SubIFD/GPS IFD、XPTitle/TagsList UTF-16LE、ImageDescription/Artist/Copyright/LensModel、Flash/WhiteBalance 中文标签、GPS 经纬度与海拔；侧车按组写入 taken_at/相机曝光镜头朝向闪光白平衡/经纬度 location altitude/artist copyright 与标题作者描述标签合并）；导入默认配置 importFolder/importNoteLocation/importNoteFolder/importTags 与导入弹窗预填及临时覆盖目录/笔记位置/专门文件夹/标签（不改全局设置）；generateBaseFile/baseFilePath 与 ensureAttachmentBaseFile 生成兼容 Obsidian Bases 的 Attachments Library.base（中文属性 displayName、表格视图列、已存在不覆盖、设置/启动/索引/命令/弹窗入口，索引返回 basePath）。参考完成 2026-12-20 21:49，任务类型：功能补齐/功能迁移；未参考/简化：Obsidian Bases 视图交互渲染与 Bases 索引引擎（仅生成兼容 .base 文件）、exifreader 厂商私有 MakerNote/全量标签（零依赖解析常见 IFD0/Exif/GPS 字段）、导入默认目录留空沿用既有附件保存位置模板（上游默认 Attachments）；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53，attachment-manager 无独立 manifest 版本）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T15:05",
        referencedFeatures: "0.6.335 PDF 元数据关键词与修改时间：Info Keywords 拆分去重、ModDate 格式化、侧车 pdf_keywords/pdf_modified 与 tags 合并、PDF 信息对话框展示。\n0.6.291：EXIF 分组 exifGroups（date/location/captions/camera/image-details 默认全开，旧配置缺省全开）；parseExif 扩展 IFD0/Exif SubIFD/GPS IFD（XPTitle/TagsList UTF-16LE、ImageDescription/Artist/Copyright/LensModel、Flash 中文标签、WhiteBalance 自动/手动、GPS 经纬度 DMS/海拔含负海拔）；createAttachmentSidecar 按分组写入 taken_at、camera/lens/exposure/aperture/iso/focal_length/orientation/flash/white_balance、latitude/longitude/location/altitude、artist/copyright、标题/作者/描述/标签合并（format/width/height 始终写入）；importFolder/importNoteLocation/importNoteFolder/importTags 设置默认值与保存、导入弹窗预填并临时覆盖原文件目录/笔记位置/专门文件夹/标签、上传目录传 assetsDirPath、侧车按临时 noteLocation/noteFolder/mirrorSubfolders 创建且不改全局设置；generateBaseFile/baseFilePath 与 ensureAttachmentBaseFile 生成并幂等保留 Attachments Library.base（filters.file.inFolder、中文属性 displayName、表格视图列顺序），保存设置/启动加载/重建索引/命令 ensureAttachmentBaseFile/弹窗按钮入口与 .syfe-attm__exifgroups 样式、中英文文案、索引 basePath。0.6.290：监控目录 watchFolder 过滤（默认 assets，留空整个 /data，排除 noteFolder 与 plugins/widgets/storage/temp/history 等顶层目录、跳过 .sy.md/json/点目录）；autoCreate 运行期新增自动生成侧车（初始基线不回填，导入后 5 秒抑制窗口避免与带标签/描述的手动创建抢跑）；autoDelete 原附件删除时将确实指向它的侧车移入插件回收站；updateDatesOnModify 原附件修改时更新 updated 日期；重命名/移动按 inode+出生时间识别并迁移侧车，更新 attachment/resource/_filePath/_fileType/updated，title 匹配原 basename 时同步更新，正文旧路径替换为新路径；创建模板读取真实文件出生/修改时间；watchFolder 下 folder 模式镜像子目录；fs.watch recursive 550ms 防抖 + 失败 3s 轮询降级 + syfe:files-changed 事件；附件管理弹窗监控目录/自动创建/自动删除/修改更新时间 UI 与预览、状态与同步事件记录（最多 40 条）及测试接口 getAttachmentSidecarSyncStatusForTest/syncAttachmentSidecarAutoNowForTest/baselineAttachmentSidecarSyncForTest/suppressAttachmentSidecarAutoForTest。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / attachment-manager（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.335 已补齐 PDF 关键词 keywords 与修改时间 modificationDate（解析/侧车/信息对话框）；仍不迁移：Obsidian Bases 视图交互渲染与 Bases 索引引擎（本轮仅生成兼容 .base 文件）；exifreader 厂商私有 MakerNote/全量标签（本插件零依赖解析常见 IFD0/Exif/GPS 字段）；导入默认目录默认留空以沿用既有附件保存位置/模板解析（上游默认 Attachments）；导入文件并发/重复处理细节与上游逐项交互外观未照搬。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，attachment-manager 无独立 manifest 版本）",
    },
    "audio-recorder": {
        status: "included",
        note: "0.6.327 对照 my obsidian modules/audio-recorder 按功能补齐录音原始 PCM 直录 WAV、实时转写窗口截屏/窗口选择、音频 CLI 等价命令与 1024 桶/8 kHz/LRU 64 波形缓存（参考完成 2026-12-21 11:00，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：新增 src/utils/audio-pcm-capture.ts（AudioWorklet 采集 PCM 原始帧、int16/int24/float32 位深与 source/mono-mix/mono-left/mono-right 声道模式、normalizePcmCaptureMeta/pcmWavHeaderFor/buildPcmWavBlob 标准 RIFF/WAVE 头、float32 IEEE float 58 字节头、PcmCaptureRecorder 分块 dataavailable 与 stop 单次 flush）；media-recorder-dialog.ts 格式与位深 UI #syfe-recorder-format/#syfe-recorder-wavformat、recordFormat/recordWavFormat 持久化、采集接入 PcmCaptureRecorder；media-recording-recovery.ts 恢复会话携带 wav 元数据并重组裸 PCM 补 WAV 头；新增 src/utils/live-window-capture.ts（normalizeCapturableWindows/liveScreenshotFileName/captureWindowByName、1920x1080 默认尺寸）；audio-transcribe.ts 新增 liveMarkerScreenshotEnabled/liveMarkerWindowName 设置与归一化；audio-live-transcribe.ts 新增 LiveScreenshotRuntime/captureScreenshot（仅 listening、校验开关/窗口名、保存 PNG、追加带时间前缀的实时转写截图 Markdown 行、失败写日志）；live-transcribe-dialog.ts 新增 #syfe-live-window-row/#syfe-live-window-enabled/#syfe-live-window-name/#syfe-live-window-refresh/#syfe-live-screenshot 控件、配置持久化与非监听禁用态；新增 src/utils/audio-cli.ts（tokenize/parseAudioCliArgs/audioCliHelp/parseSpeakerMapSpec 与格式纯函数）及 index.ts runAudioCliCommand 支持 help/info/convert/split/cleanup/transcribe/speakers（统一返回 ok/command/output/data）；audio-tools.ts resolveOutputDir 与 audio-transcribe.ts resolveTranscriptOutputPath 直接放行 Windows 盘符与 UNC 绝对路径；audio-waveform.ts 改为 WAVEFORM_BUCKETS=1024、MAX_CACHE_ENTRIES=64、WAVEFORM_DECODE_SAMPLE_RATE=8000 共享 OfflineAudioContext 低采样率解码与 1GB 上限。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：CDP 79 项断言全部通过（part1 28、part2 25、实时转写弹窗 8、媒体录制弹窗 11、IndexedDB WAV 恢复 5、8 kHz 波形专项 2），PCM AudioWorklet 真实回环直录实测 48000Hz/2 声道/int16、4 个 data 事件、pcmBytes 103936、blobSize 103980、stopEvents=1；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/mock 进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：原始 PCM 直录仅覆盖麦克风单轨，摄像头/屏幕/多轨仍用 MediaRecorder；窗口截屏用下拉+刷新选择而非独立拾取模态；CLI 以插件公开方法与脚本入口提供，不提供独立 Node 可执行文件；仍无移动端专属 UI、多窗口 CLI、ChannelTab 节点编排；参考后上游检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，无新提交/新功能/新版本（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5、vault-explorer 仍 1.47.4；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。0.6.326 对照 my obsidian modules/audio-recorder 按功能补齐本地 whisper.cpp 转写引擎与实时转写面板（参考完成 2026-12-21 10:30，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5、modules/vault-explorer 1.47.4；按功能并入现有 src，不新增模块目录）：新增 src/utils/audio-local-whisper.ts（LOCAL_WHISPER_MAX_BUFFER_BYTES 64MB、DEFAULT_LOCAL_WHISPER_TIMEOUT_MINUTES 120/范围 1–720 空值回默认、parseLocalWhisperExtraArgs 引号转义、buildLocalWhisperArgs、mapWhisperCppJson 毫秒转秒、transcribeLocalWhisperBlob 非 16k WAV 解码转 WAV、临时文件 syfe-whisper-*、execFile 清理、错误分类）；audio-transcribe.ts/advanced/costs 新增 local 引擎与四字段设置归一化、本地就绪校验、词典/高级偏置 prompt、免费费用；audio-transcribe-dialog.ts/media-recorder-dialog.ts 新增本地 whisper.cpp 选项与本地设置区；新增 src/utils/audio-live-transcribe.ts（rms/voicedRatio/isLikelyHallucination/PauseSegmenter/formatLiveLine/formatMarkerTag/longestCommonPrefix、resolveWhisperServerPath/pickFreePort/startWhisperServer 探活/stop、buildLiveMultipartBody/transcribeLiveChunk /inference、LiveTranscribeController 16k 采集/静音切句/滚动预览/幻听过滤/停止排空/dispose）与 src/components/live-transcribe-dialog.ts（配置读写、开始停止、状态/预览/行列表、重点/问题/待办标记、复制、插入当前可见 Markdown 笔记、复制兜底、destroy dispose）；index.ts 新增 openLiveTranscribe 命令/方法/测试钩子；vault-explorer 属性画廊新增 titleWrapping 设置（normal/break-word 默认 normal、下拉 #syfe-pbrowser-titlewrapping、content dataset titleWrapping、标题/行标题/表格/动态/Feed 样式）。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：65 项断言全部通过（本地 whisper 纯函数、分段器、multipart、设置/快速口述/词典高级偏置/费用/错误分支、转写对话框本地 UI 与保存、快速口述 local 选项、实时转写弹窗配置/错误/持久化/复制插入提示/销毁、属性画廊 titleWrapping prefs/下拉/dataset/视图切换/样式/持久化）；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：实时转写采用 16 kHz 本地采集与静音切句简化流水线，不照搬上游完整波形/音频处理器细节；仍无 CLI cleanupFromCli/transcripts CLI、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形、录音原始 PCM 采集；参考后上游检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，无新提交/新功能/新版本（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5、vault-explorer 仍 1.47.4）。0.6.325 对照 my obsidian modules/audio-recorder 与 modules/better-manager 按功能补齐 Profile 来源事件同步、录音自动分片、实时输入电平/已录大小与插件管理器平台/描述开关（参考完成 2026-12-21 09:55，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5、modules/better-manager；按功能并入现有 src，不新增模块目录）：新增 src/utils/audio-profile-sync.ts 覆盖章节指引、快速口述润色档案、转写后处理提示词档案、参与者名单、转写词典五类 note-backed 来源，内置串行队列；markdown-tab.ts 保存成功派发 syfe:note-saved，file-tree.ts 与 external-rename.ts 在 migrateAudioMediaPaths 后派发 syfe:audio-profile-paths-moved，index.ts onload 监听/onunload 清理；源笔记保存刷新绑定缓存正文，重命名/移动迁移 sourcePath/dictionaryNotePath 并刷新缓存，读取失败保留旧缓存并返回 unread；新增 syncPostProcessProfileNotes 与 syncTranscriptionDictionaryNote。新增 src/utils/audio-recording-extras.ts 与 media-recorder-dialog.ts/index.scss 接入自动分片配置 autoSplitEnabled（默认关）/splitChunkMinutes（1–180 默认 15）/splitPartSuffix（仅 [A-Za-z0-9_-] 默认 part）及 UI #syfe-recorder-autosplit/#syfe-recorder-split-minutes/#syfe-recorder-split-suffix，保存按 planRecordedAudioAutoSplit 解码切为 16-bit WAV 原名-partN.wav，不足两片保存原文件，书签经 locateMarkerInParts 重定位写入 media-marks.json，失败回退原文件并告警；录音对话框新增电平表与已录大小 #syfe-recorder-meter/#syfe-recorder-level-fill/#syfe-recorder-level-text/#syfe-recorder-size-text，AnalyserNode 按 RMS 计算 dB 与 0–100% 条形（-60dB 下限/高电平高亮），dataavailable 累加字节显示。better-manager：PluginManagerPluginView 新增 isDesktopOnly 按思源插件 frontends 推断桌面/移动/仅桌面并显示；新增命令 pluginManagerToggleDescriptions 与 togglePluginManagerShowDescriptions 读写持久化 showDescriptions 并提示。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：分片配置夹紧/后缀清洗、dB/百分比/字节格式化、书签跨分片映射、3s WAV 切 3 片与短音频单片、源路径映射、五类缓存刷新与缺失来源保留、note-saved 与 audio-profile-paths-moved 事件链路、对话框自动分片设置/电平表与持久化、better-manager 描述命令持久化全部通过；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：Obsidian vault.modify/rename 改用本插件自定义事件，自动分片仅输出 16-bit WAV，better-manager 主体沿用 0.6.214 移植；仍无 live 实时转写/本地 whisper server、CLI、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧波形缓存、录音原始 PCM 采集；参考后上游检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，无新提交/新功能/新版本（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5）。0.6.324 对照 my obsidian modules/audio-recorder 按功能补齐全库 .md 音频链接动作、按章节切分 WAV 与音频媒体路径重命名迁移（参考完成 2026-12-21 09:35，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：新增 src/utils/audio-vault-links.ts（AUDIO_LINK_ACTION replace/after/none 与 normalizeAudioLinkAction；findAudioReferences 识别 wiki 嵌入/普通链接含别名与 # 子路径、Markdown 嵌入/链接相对/绝对/file:///<>、audio/video src，跳过 fenced code；planAudioLinkRewrite 多产物、保留 ! 嵌入前缀、独占行换行与行内空格分隔、frontmatter 只计数、$& 安全；updateAudioLinksInVault 扫描工作空间 .md/.markdown 跳过 .siyuan/隐藏目录/符号链接并支持 excludePaths/maxFiles 与更新/属性/跳过/失败统计，不读写 .sy；applyAudioLinksToVisibleNote 先更新可见可编辑 Markdown 页签；finalizeAudioOutputLinks 先可见再全库，仅 replace 且无 skipped/failed/linkError 时 removeFile 删源否则 sourceKeptReason）；audio-cleanup.ts 接入 linkAction/vaultRoot/maxVaultFiles 与 vaultLink/linkedNotePaths/sourceKeptReason，默认删源 replace 不删源 after，引用匹配委托统一函数；audio-tools.ts 新增 AudioSplitCut/AudioCutRange、chapterCutsFromMarks（仅 kind=chapter 过滤非法并排序）、computeAudioCutRanges（0 秒可命名首段、忽略负值/越界/重复）、toAudioFileNameSegment 清洗、splitAudioChannelsByCuts/splitAudioFileByCuts（WAV 按章节切分、空标题回退 base-序号、同名 -2、无有效章节报错）；audio-tools-dialog.ts 顶部新增共用 #syfe-audiotools-linkaction 下拉与全局 #syfe-audiotools-delete-source 复选框，编码格式/转 WAV/切分/按章节切分/清理统一 finalize 收尾并展示笔记更新/属性未改写/失败/源删留原因，切分卡新增 #syfe-audiotools-split-chapters 与 #syfe-audiotools-chapter-hint（读取章节前 4 项提示，无章节禁用）；新增 src/utils/audio-media-rename.ts（remapAudioTrackingPath 精确/目录前缀，mergeAudioMarkLists 按 id 或时间/类型/标签去重排序，remapAudioMarksStore 目标优先合并，remapMusicPlayerState 收藏/歌单曲目/metadata key/lastPath 去重保留其它字段，remapTranscribeQueueState 条目迁移去重，migrateAudioMediaPaths 同目录 sidecar 改名或目标存在时合并 markers 保留 transcript/playback 并删除旧侧车，读写 media-marks.json/music-player.json/audio-transcribe-queue.json，错误只记录不抛出）；file-tree.ts movePathWithReferenceUpdates 在 renameVersionTracking 后与 external-rename.ts 实时/离线重命名循环接入迁移；index.ts 新增上述测试钩子。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：纯函数 40 项、集成 26 项、对话框 11 项全部通过，磁盘核对 sidecar 改名/合并保留 transcript 与清理旧侧车、插件 JSON 迁移字段/去重与保留其它字段、章节切分 WAV RIFF/data 48000 字节、UI 点击按章节切分 2 文件并更新笔记/转换 WAV 更新笔记/无章节禁用按钮；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；测试夹具/临时脚本清理，storage 从备份恢复，syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。未参考/简化：只扫描 .md/.markdown 不改写 .sy，frontmatter 只计数不改写，wiki 改写为文件名维基链接（不保留别名/子路径），沿用对话框默认值不新增独立设置页，媒体索引按 JSON/sidecar 直接迁移；仍无 live 实时转写/本地 whisper server、CLI、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧波形缓存、录音原始 PCM 采集；参考后上游检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，无新提交/新功能/新版本（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。0.6.323 对照 my obsidian modules/audio-recorder 按功能补齐 Mistral Voxtral 独立转写引擎与转写 LLM 后处理提示词档案（cleanup/summary/translate/custom，note-backed 来源）（参考完成 2026-12-21 09:06，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：audio-transcribe.ts AudioTranscribeEngine 新增 voxtral（默认 https://api.mistral.ai/v1、voxtral-mini-latest、标签 Mistral Voxtral），VOXTRAL_DIRECT_EXTENSIONS mp3/wav/m4a/flac/ogg、VOXTRAL_MAX_REQUEST_BYTES 1GB、VOXTRAL_MAX_REQUEST_SECONDS 3h、VOXTRAL_TRANSCRIBE_MIN_TIMEOUT_MS 20min；prepareVoxtralUpload 直传或 Web Audio 解码/encodeDecodedRangeToWav 转 16kHz 单声道 WAV 并校验上限；transcribeVoxtral multipart 发送 model、timestamp_granularities=segment 单值、diarize=true、多个 context_bias 字段，不发送 language，Bearer 鉴权，响应 parseOpenAiResponse 后 engine=voxtral；audio-transcribe-advanced.ts TranscribeEngineId 加 voxtral、VOXTRAL_CONTEXT_BIAS_LIMIT=100、voxtralContextBiasEntry/voxtralContextBiasTerms（空白逗号转下划线、去重、纯下划线丢弃）/termsWithinVoxtralContextBias、planDictionaryBias context_bias 分支与 context-bias-limit 提示、planAdvancedBias voxtral keyterms；audio-transcribe.ts buildAdvancedSecondPassBias voxtral 合并上下文与用户词典走 context_bias；audio-transcribe-costs.ts VOXTRAL_RATES（voxtral-mini-transcribe-realtime 0.006、voxtral-mini 0.003 USD/分钟）、engineLabel Mistral Voxtral、usageFromTranscriptResult 读取 usage.seconds/duration；转写对话框与快速口述独立引擎下拉加 Mistral Voxtral、OpenAI 选项改 OpenAI 兼容 Whisper；新增 src/utils/audio-postprocess-profiles.ts（AUDIO_POSTPROCESS_PROFILES_KEY audio-postprocess-profiles.json，PostProcessPromptProfile{id,task,name,prompt,sourcePath}，AudioPostProcessProfileConfig{version:1,profiles,selected}，最多 80 个/名称 80/提示词 12000 上限，normalize/load/save、upsertPostProcessProfile 同任务重名拒绝/跨任务同名允许、setPostProcessProfileSource 仅 .md、deletePostProcessProfile 清理选择、selectPostProcessProfile、resolveSelectedPostProcessProfile、defaultPostProcessPrompt、resolvePostProcessPromptForTask 经 resolveProfileText 读取 note-backed 正文并写回缓存、缺失沿用缓存与 error）与 src/components/postprocess-profiles-dialog.ts（任务切换/档案列表/新建/名称/提示词/来源笔记读取打开清除/设为当前/默认提示词/两段删除/保存与状态）；audio-transcribe.ts runTranscriptPostProcess 按任务解析所选档案提示词覆盖手填/默认并进度提示；转写对话框后处理区新增 #syfe-transcribe-postprofile、提示 #syfe-transcribe-postprofile-hint、管理按钮 #syfe-transcribe-postprofile-manage 与任务过滤/选择持久化；index.ts 新增 audioVoxtralDefaultsForTest/audioVoxtralUploadForTest/audioTranscribeBlobForTest/postProcessProfile*ForTest 测试钩子。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：Voxtral 默认/直传/webm→WAV RIFF 头/非法容器拒绝、context_bias 编码去重与 100 条限额、两遍 keyterms、费用与 usage、快速口述独立引擎；mock HTTP 请求路径/Bearer/文件名/model/segment 粒度/diarize/无 language/多条 context_bias/无 word 粒度、响应解析与分段；后处理档案配置/四任务默认提示词/新建更新/重名/跨任务/选择删除/normalize/持久化/note-backed 去 frontmatter 写回缓存/缺失回退；转写对话框 Voxtral 选项与 OpenAI 文案、档案按任务过滤/回显/提示/切换保存、管理对话框四任务切换/标记/新建保存/状态、快速口述 Voxtral 选项；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；临时脚本/夹具/mock 进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。0.6.322 对照 my obsidian modules/audio-recorder 按功能补齐快速口述独立转写引擎、转写对话框 More options 折叠、note-backed 词典/章节指引/润色档案来源与快速口述剪贴板兜底（参考完成 2026-12-21 08:50，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：audio-transcribe.ts 新增 quickNoteEngine/quickNoteBaseUrl/quickNoteApiKey/quickNoteModel/dictionaryNotePath 设置与归一化、quickNoteTranscribeSettings（独立引擎覆盖 engine/baseUrl/apiKey/model，跟随或同引擎未填 Key 沿用主设置）、describeQuickNoteTranscriptionSettings、resolveTranscriptionDictionary（转写前读取来源笔记覆盖词典，失败沿用并 notify）；新增 src/utils/audio-profile-notes.ts（normalizeProfileSourcePath 仅 .md/统一斜杠/去 file://、profileNoteBody 去 YAML frontmatter、readProfileNoteBody、resolveProfileText typed/note/fallback）；audio-chapters.ts ChapterGuidanceProfile.sourcePath 与 setChapterProfileSource/syncChapterProfileNotes/resolveChapterGuidanceForRun，generateChaptersForMedia 运行前解析且失败沿用缓存；audio-quicknote.ts QuickNoteProfile.sourcePath 与 setQuickNoteProfileSource/syncQuickNoteProfileNotes/resolveQuickNoteProfileForRun，upsert 保留/写入 sourcePath；快速口述对话框新增 #syfe-quicknote-engine-box 折叠引擎设置（#syfe-quicknote-engine-select/model/baseurl/apikey/save）与生效引擎/独立引擎标记，finishStop 无可见笔记可插入时尝试 navigator.clipboard.writeText 并提示已复制；转写对话框将详细选项折叠进 #syfe-transcribe-more，引擎未就绪自动展开并阻止折叠，新增 #syfe-transcribe-dict-source 与提示；章节弹窗新增来源笔记控件与 textarea 指引、note-backed 禁用并生成前读取最新；润色档案弹窗新增 #syfe-qnp-source/read/open/clear、note-backed 禁用提示词并保存前读取；index.ts 新增测试钩子与 index.scss 样式。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：快速口述生效设置跟随/独立/同引擎复用 Key/异引擎无 Key；profile 笔记去 frontmatter 与非法拒绝；词典来源读取覆盖与缺失回退；润色档案与章节指引来源设置/同步/运行解析；转写对话框 More options 未就绪展开/填 Key 可折叠/清空自动展开、词典来源提示与设置保存保留独立引擎；快速口述对话框独立引擎保存/生效文案/切回跟随、润色档案来源读取/清除/保存；章节弹窗来源回显/禁用/清除/读取；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；storage 恢复 115 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。0.6.321 对照 my obsidian modules/audio-recorder 按功能补齐更新说明（What's new）、快速口述润色档案、WAV 16/24/32 位浮点位深与 24 kbps 码率档位（参考完成 2026-12-21 08:30，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：新增 src/utils/release-notes.ts（内嵌 0.6.321→0.6.312 共 10 个版本；currentPluginVersion 优先 manifest 回退 plugin.json、normalizeVersionText、compareReleaseNoteVersions 语义化数字段比较、sortReleaseNotes 倒序去重、collectReleaseNotesSince 仅收集上次版本之后到当前版本并倒序最多 10 个、collectAllReleaseNotes、shouldAnnounceReleaseNotes 首次无旧版本只记录不弹窗、renderReleaseNotesHtml 轻量 Markdown 渲染并转义 HTML、formatReleaseNotesPlainText）与 src/components/release-notes-dialog.ts（当前版本 meta/版本列表/标题正文/空态/复制/关闭）；src/types.ts 与 src/index.ts 新增 showReleaseNotesOnUpdate=true、lastAnnouncedVersion 默认为空字符串，onLayoutReady 配置加载后 maybeShowReleaseNotesOnUpdate 在升级时写回 lastAnnouncedVersion 并按设置弹出「本次更新」对话框，新增命令 showReleaseNotes、公共方法 openReleaseNotes(scope)、设置 media 分类开关与「查看更新说明…」按钮及测试钩子；中英文 i18n 与样式同步。新增 src/utils/audio-quicknote.ts（插件数据 audio-quicknote.json 独立档案目录 QuickNoteProfile{id,name,prompt}、QuickNoteConfig{version:1,profiles,selectedProfileId,legacyMigrated}，最多 50 个、名称 60 字符/提示词 4000 字符上限、normalizeQuickNoteConfig 容错去重；load/save、createQuickNoteProfileId、migrateLegacyQuickNoteRewrite 把旧 media-journal quickNoteRewrite=true 迁移为默认档案「整理为通顺书面段落」且仅一次、upsertQuickNoteProfile 空名/空要求/重名/待更新不存在报错、deleteQuickNoteProfile 删除当前档案清空选择、selectQuickNoteProfile、resolveQuickNoteProfile、buildQuickNoteRewriteInstruction）与 src/components/quick-note-profiles-dialog.ts（档案下拉/新建/设为当前/名称与提示词编辑保存/填入默认要求/两段确认删除/关闭）；media-recorder-dialog.ts 把旧「AI 润色」复选框替换为「AI 润色档案」下拉 #syfe-quicknote-profile +「管理档案…」按钮，加载先读 media-journal 再读 audio-quicknote 并迁移旧开关写回关闭，转写完成后按所选档案润色、失败仍插入原转写；audio-transcribe.ts rewriteTranscriptText 支持可选 instruction 自定义整理要求。audio-tools.ts 新增 WavSampleFormat（int16/int24/float32）、WAV_SAMPLE_FORMATS、normalizeWavSampleFormat、getWavSampleFormatDescriptor、listWavSampleFormats、wavHeaderSize、createWavHeader（int16/int24 44 字节头；float32 WAVE_FORMAT_IEEE_FLOAT fmt chunk 18 + fact + data 58 字节）、writePcmFrames、encodeWav（24 位三字节小端、float32 IEEE、奇数 data 字节补 pad）；convertAudioFileToWav/splitAudioFile/mergeAudioFiles/cleanupAudioFile/splitAudioChannels 与 audio-cleanup.ts 分段直写全链路传递 wavFormat；audio-tools-dialog.ts 新增 #syfe-audiotools-wavfmt 位深下拉，转换/切分/清理/合并均传所选位深；AUDIO_ENCODE_BITRATES_KBPS 增加 24，新增 getAudioEncodeBitrateFloorKbps（MP3 32、AAC/M4A/MP4 24、WebM/Ogg 16、其他 24）与按格式 floor 夹紧的 normalizeAudioEncodeBitrate，码率下拉按位深下限动态生成。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：更新说明纯函数/手动对话框 10 版本与复制/升级自动弹窗 1 版本并写回/同版本不弹/开关关闭不弹但记录/设置入口；润色档案纯函数/新建重名校验/设为当前/二次确认删除/旧开关迁移 E2E/快速口述下拉同步；WAV 头与编码 int16/int24 44 字节、float32 58 字节；实际输出 24-bit 与 float32 文件头校验、0.4s 切分 3 段 24 位、双轨合并 float32、清理分段直写 float32；码率下限 MP3 32/AAC/M4A 24/WebM/Ogg 16 与 24 kbps 归一化；tsc --noEmit 与四套 production 构建通过；storage 恢复 115 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。0.6.320 对照 my obsidian modules/audio-recorder 按功能补齐笔记内转写行编辑、音频文件信息与音频系统诊断报告（参考完成 2026-12-21 07:50，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：新增 src/utils/audio-transcript-note-edit.ts（解析笔记转写行 [mm:ss](音频?t=秒) **说话人** 文本、[00:01] 说话人:、【说话人】、列表加粗时间/冒号/无说话人样式与普通行 null；parseNoteTimecode 按冒号分段、仅末段允许小数、单段按秒、时分为整数，formatNoteTimecodeInput 四舍五入到十分之一秒；选区拆分为 3 段/估算时间/新说话人，合并连续转写行（保留或指定说话人、跨多行警告确认），渲染保留音频时间链接并转义 wikilink，?t= 时间戳回写，绝对/相对音频路径解析；替换行区间、同步重写同批 md/txt 转写文件、更新 sidecar 说话人名单；无无损 JSON 时仅更新笔记并提示；toast 统计已拆分/合并段数与写入文件数、说话人名单数）；新增 src/components/audio-transcript-note-dialog.ts（拆分/合并对话框：时间码/说话人/文本编辑、试听、无效时间/空说话人拦截、确认按钮文案与警告）；src/editor/cm6-markdown.ts 新增 getSelectionRange，src/tabs/markdown-tab.ts 导出 getVisibleEditableMarkdownSelection（复用当前可见可编辑 Markdown 页签，阅读模式跳过），src/editor/cm6-custom-menu.ts 导出 appendTranscriptMenuItems 并入普通菜单与英文划词菜单（拆分/合并项），src/editor/cm6-dict-actions.ts 调用追加；新增 src/utils/audio-file-info.ts（WAV 优先解析 RIFF fmt/data 得采样率/声道/位深/码率/时长，坏头/非 WAV 返回 null，容器推断 mp3/m4a/flac/ogg/opus/webm/aac/wav/unknown，解码兜底，格式化大小/时长/码率）；新增 src/utils/audio-diagnostics.ts（AudioContext/OfflineAudioContext、MediaDevices、MediaRecorder、7 项 MIME 支持、WAV 16/24/32f 编码、输入/输出设备枚举与系统声音标记 Stereo Mix/立体声混音/What U Hear/System Audio Loopback、清理桌面/移动上限 1GB/7200s/256M 与 256MB/2700s/64M、插件版本回退 plugin.json 元信息、中文 Markdown 报告）；新增 src/components/audio-info-dialogs.ts（音频文件信息 9 项字段与复制、系统诊断报告刷新时间与复制）；src/tabs/media-tab.ts 音频工具栏新增文件信息/诊断按钮，src/components/file-tree.ts 音频右键新增音频文件信息…，src/index.ts 新增公共方法 openAudioFileInfo/openAudioDiagnostics/openTranscriptLineSplit/openTranscriptMergeLines、命令 openAudioFileInfo/openAudioDiagnostics/splitTranscriptLineSelection/mergeTranscriptLines、设置页音视频播放器分类打开音频系统诊断按钮及测试钩子；src/index.scss 与中英文 i18n 同步。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：时间码解析 00:00.4→0.4、00:00.7→0.7、1.5→1.5、1:02:03.5→3723.5、无效文本 null，格式化十分之一秒；转写行多种样式解析/parseAll 8 行/分段/拆分文本/估算时间/反向报错/渲染转义/替换行/选区索引/绝对相对路径；拆分 E2E 默认 00:00.4/00:00.7、无效时间拦截、新增说话人赵六、JSON 5 段与 md/txt 同步重写、sidecar 名单、笔记时间戳回写；无 JSON 仅笔记更新与提示；2 行合并（无警告按钮合并）与 3 行合并（警告确认、空说话人拦截、孙七追加名单）、JSON 与 sidecar 核对；英文划词 world 与跨两行选区右键菜单项及对话框打开；WAV 头 44100Hz/2ch/16bit/1411.2kbps、坏头 null、容器推断、文件信息对话框 9 项字段/复制 toast/关闭；诊断报告 pluginVersion、能力/MIME/WAV/上限/设备/系统声音标记、刷新时间、复制 toast、设置页按钮与媒体工具栏 actions；测试环境清理后主库部署并提交推送。0.6.319 对照 my obsidian modules/audio-recorder 按功能补齐清理平台上限与分段暖机、清理默认设置 UI、参与者名单完整管理与 note-backed 来源（参考完成 2026-12-21 07:22，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：src/utils/audio-cleanup.ts 新增上限常量 MAX/MOBILE_MAX 字节 1GB/256MB、时长 7200/2700 秒、解码样本 256M/64M、CLEANUP_SEGMENT_SECONDS=120、CLEANUP_WARMUP_SECONDS=3，resolveCleanupCapabilities、validateCleanupSourceBytes、validateCleanupMetadata、validateDecodedCleanupAudio、probeCleanupAudioMetadata（解析 RIFF/WAVE fmt/data 得时长/采样率/声道，其它容器返回 null 由解码后上限兜底，中文过长/过大提示）；DSP 重构为分段暖机管线 processCleanupSegment/processSegmentsToChannels/processSegmentsToWav，每段降混→噪声门→OfflineAudioContext 高通/电平，段间保留前导暖机帧并在写入丢弃暖机、让出事件循环，cleanupAudioBufferDsp 与 processAudioCleanupFile 走分段并直接写 16-bit WAV，sourceChannelsOf 用 getChannelData 视图避免拷贝；src/utils/audio-participants.ts 的 ParticipantProfile 新增 sourcePath，新增 normalizeParticipantSourcePath（仅 .md）、participantNoteBody（忽略 frontmatter）、renameParticipantProfile（空名/重名/缺失拒绝）、removeAndReselectParticipantProfile（仅删当前选中时重选）、moveParticipantProfile、setParticipantProfileSource、appendParticipantsToNoteContent（保留 frontmatter，延续最后一行引用/缩进/无序列表/有序编号/任务框样式追加新姓名）、readParticipantProfileNoteBody、appendParticipantNamesToNoteFile、syncParticipantProfileNotes（失败保留缓存正文并返回 unread）、rememberParticipantsInProfile（note-backed 优先写来源笔记并回填正文，失败降级内存并返回 noteError）；audio-speaker-rename.ts 应用重命名改用 rememberParticipantsInProfile 并把新姓名追加写回来源笔记（消息带 participantNoteError）；audio-transcribe-dialog.ts 名单区新增重命名输入/按钮、删除名单并重选、上移/下移、来源笔记输入/从笔记读取/打开笔记/清除来源，打开与转写前同步来源正文并持久化变化、显示来自笔记/无法读取来源笔记，note-backed 禁用正文文本域；src/index.ts 设置 media 分类新增 6 行清理默认值 UI（高通开关/频率 20–300 步进 5、噪声门开关/阈值 -80~-20 步进 1、电平开关/补偿 0–24 步进 1，关闭阶段禁用数值）并在 saveSettings 夹紧持久化（区分 0 与空值），新增测试钩子 audioParticipantManageForTest/audioParticipantSyncForTest/audioParticipantRememberForTest/audioCleanupCapabilitiesForTest/audioCleanupProbeMetadataForTest/audioCleanupValidateForTest/audioCleanupSegmentedDspForTest，cleanupAudioProcessedForTest 支持第 4 参数分段选项；src/index.scss 新增名单管理/来源与禁用样式。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：桌面/移动上限常量与边界拒绝、WAV 探测 2s/8kHz/2ch 与坏/空数据 null、元数据 1000s*48k*6 桌面拒绝/移动 1000s*8k*2 通过、解码 7205s 与帧数超限拒绝；分段暖机 DSP 1s@8k 440Hz 正弦 0.25s 分段+1s 暖机与整段 maxDiff=0/boundaryDiff=0；文件清理输出 288044 字节/1 声道/3s/48kHz -processed.wav；名单纯函数重命名/空重名拒绝、删当前重选/删未选保留、上下移动、来源规范化/非 .md 拒绝、frontmatter 剥离、有序列表续号追加、来源同步与缺失 unread、note-backed 写回追加；转写对话框 UI 新建/重命名/设置来源正文禁用读入/清除来源/删除实测通过；设置页 6 行默认值与禁用态正确；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复 82 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.318 对照 my obsidian modules/audio-recorder 按功能补齐音频清理全链路（参考完成 2026-12-21 07:07，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）：新增 src/utils/audio-cleanup.ts（常量 DEFAULT_CLEANUP_HIGHPASS_HZ=80/Min20/Max300/Step5、DEFAULT_CLEANUP_GATE_THRESHOLD_DB=-50/Min-80/Max-20/Step1、DEFAULT_CLEANUP_LEVELING_MAKEUP_DB=6/Min0/Max24/Step1、门窗口 0.02s/滞回 6dB/attack 5ms/release 80ms、电平 threshold -24/knee 30/ratio 12/attack 0.003/release 0.25；resolveVoiceBoostStages/resolveAudioDspConfig 默认高通开 80、门关 -50、电平关 6，normalizeAudioDspConfig 支持扁平与嵌套输入并夹紧，hasActiveStage/hasActiveChange〔单声道算变化〕，voiceBoostStagesEqual、dbToGain、gateShouldOpen 滞回决策、applyNoiseGateToChannel 短窗 RMS+attack/release 平滑、cleanupAudioBufferDsp 先按声道模式降混再门→OfflineAudioContext 高通 Biquad+电平 DynamicsCompressor+makeup〔缺失时一阶高通+补偿回退〕、processAudioCleanupFile 校验 active 后解码写出唯一 <原名>-processed.wav；findAudioEmbeds 匹配 ![[...]]/![](...)/<audio|video src>〔含别名、#t= 时间点、相对笔记目录与仓库根回退，普通链接/时间码链接不匹配〕；planProcessedAudioNoteEdit 无嵌入不变、replaceSource=true 对不同原始嵌入文本 split/join 全替换、false 在首个源嵌入后插新嵌入〔wikilink/markdown/html 对应格式〕、applyProcessedAudioEmbedToVisibleNote 改当前可见可编辑 Markdown 页签并保存、runAudioCleanupFlow 串联写盘→笔记嵌入〔失败仅 warn〕→可选删源〔失败 sourceKept=true〕、describeAudioCleanupResult 中文结果句）；src/tabs/markdown-tab.ts 新增 getVisibleEditableMarkdownContent（跳过阅读模式）；src/components/audio-tools-dialog.ts 清理卡片改为三阶段开关+数值（#syfe-audiotools-hp-enabled/gate-enabled/level-enabled 与 #hp/#gate/#norm 默认取自插件设置）、#syfe-audiotools-delete-source，声道/删源/笔记嵌入说明，无 active change 时提示「请至少启用一个处理阶段，或选择单声道声道选项」不执行，成功后状态显示输出路径/已更新笔记嵌入/已删源或源保留并加入输出列表；src/types.ts/index.ts 新增 6 个 cleanup 配置字段（cleanupHighPassEnabled=true/cleanupHighPassHz=80/cleanupNoiseGateEnabled=false/cleanupNoiseGateThresholdDb=-50/cleanupLevelingEnabled=false/cleanupLevelingMakeupDb=6）并在 saveSettings 保留，新增测试钩子 resolveAudioCleanupConfigForTest/audioCleanupStagesForTest/audioCleanupNormalizeForTest/audioCleanupHasActiveChangeForTest/audioCleanupGateDecisionForTest/audioCleanupGateSamplesForTest/audioCleanupFindEmbedsForTest/audioCleanupPlanNoteEditForTest/cleanupAudioProcessedForTest/cleanupAudioFlowForTest；src/components/file-tree.ts 音频右键新增「清理音频…」打开音频工具；src/index.scss 新增阶段/复选样式。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：默认/夹紧/阶段/启用判断、门限滞回决策与采样门（前窗衰减 0.00089、响段峰值 0.4997、尾窗 0.00098）、嵌入匹配（plain/alias/#t=/markdown title，普通链接/时间码链接/其它文件不匹配）、replace 全替换 4 且普通链接原样、insert 首个嵌入后插入、无嵌入不变、$& 安全；流程实测立体声降混单声道、三阶段写出 -processed.wav、保留源插入新嵌入并保存笔记、删源替换嵌入并删除源文件、无效配置报错；对话框默认值/拦截无阶段/成功后状态与输出列表通过；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复 82 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.317 对照 my obsidian modules/audio-recorder 按功能补齐重转写自动复用已存说话人名称、参与者名单（profiles）与记忆、失败片段恢复名称复用（参考完成 2026-12-21 06:42，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）。0.6.316 对照 my obsidian modules/audio-recorder 按功能补齐说话人重命名/合并全链路、已输出转写文件与笔记同步回写、侧车名单/历史与撤销（参考完成 2026-12-21 06:19，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3，参考模块 modules/audio-recorder 2.3.5；按功能并入现有 src，不新增模块目录）。0.6.315 对照 my obsidian modules/audio-recorder 按功能补齐转写输出去向与笔记内渲染（参考完成 2026-12-21 06:01，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian@0.2.53 / audio-recorder@2.3.5，提交 49c6f4bd3）：新增 src/utils/audio-transcribe-note.ts（AudioTranscriptDestination=file/note/both/link、normalizeTranscriptDestination、effectiveTranscriptDestination 无宿主笔记 note→file；TranscriptMarkdownOptions/DEFAULT_TRANSCRIPT_MARKDOWN_OPTIONS 默认 includeTimestamps/timestampLinks/includeSpeakers/mergeConsecutiveSpeaker 全开、timestampFormat {time}、speakerFormat **{speaker}**、lineFormat {timestamp} {speaker} {text}；normalizeTranscriptMarkdownOptions 空模板回退默认、noteTemplatesFromOptions；formatTranscriptTime mm:ss/hh:mm:ss、continuesSpeakerRow、formatTranscriptMarkdown 合并有 speaker 的连续同说话人段、wikilink [[ ]] 转义、模板替换与折叠空白、注入时间戳链接、renderSpeakerFragment；buildTranscriptNoteBlock 可选标题+正文/linkMarkdown/postProcessedText/译文 ### language 小节、wrapTranscriptNoteInsertion；默认标题「## 转写」）；audio-transcribe.ts 扩展设置 transcriptDestination/transcriptHeading/transcriptIncludeTimestamps/transcriptTimestampLinks/transcriptIncludeSpeakers/transcriptMergeConsecutiveSpeaker/transcriptTimestampFormat/transcriptSpeakerFormat/transcriptLineFormat（默认 file 兼容旧行为）并归一化；transcribeAudioFile 按有效目的地输出：file 仅写文件，note 仅插入当前可见可编辑 Markdown 页签（无宿主笔记或插入失败回退写文件 savedAsFallback），both 写文件并插入正文，link 写文件并插入文件链接（buildFileRefMd），时间戳链接用音频文件 ?t=秒；note/both 额外插入译文 ### 目标语言 小节，file/both/link 仍另存译文文件；TranscribeFileResult 返回 destination/notePath/noteInserted/linkInserted/savedAsFallback，note-only 成功 outputPath 为空；markdown-tab.ts 新增 insertMarkdownIntoVisibleEditableTab（跳过 _mode=reading 页签并返回实际写入页签与路径）与 saveMarkdownTabInstance（精确保存该页签）；media-sidecar.ts 新增 SidecarTranscriptNoteOutput 与 recordTranscriptOutputs 第四参 noteOutputs，按 path upsert transcript.noteOutputs（path/heading/writtenAt/templates{lineFormat,speakerFormat,timestampFormat,includeTimestamps,timestampLinks,includeSpeakers,mergeConsecutiveSpeaker}），保留 fileOutputs/provenance/已有段；audio-transcribe-dialog 新增 #syfe-transcribe-destination/#syfe-transcribe-heading/#syfe-transcribe-noteopts（#includets/#tslinks/#includespeakers/#merge 与 details 内 #tsformat/#speakerformat/#lineformat），note/both 显示笔记选项，读写保存回填，完成状态与 snackbar 显示插入笔记/链接/回退文件/保存路径；src/index.scss 新增 noteopts 样式；index.ts 返回新字段并新增 audioTranscriptNoteForTest。实测：纯函数验证 note 无宿主退化、both/link 保持、默认渲染合并为 2 行带时间链接、wikilink 转义、不合并/无时间戳/无说话人/无链接时间码/自定义模板/译文小节/processed 正文/空标题/link 块；E2E destination=note 插入 live 笔记（同屏 reading 页签被跳过）并写 sidecar noteOutputs、outputPath 为空；both 写文件并插入自定义模板 4 行无链接【说话人】且 sidecar 同时有 fileOutputs 与 noteOutputs；link 写文件并插入文件链接；仅 reading 页签时 note 回退写文件 savedAsFallback=true；file 仅写文件；translate 任务 note 插入原文与 ### English 译文、cleanup 任务 note 插入整理正文；对话框默认值/noteopts 显示切换/保存回填/非法目的地归一 file 通过；测试 storage 恢复 82 文件、夹具/mock/进程/syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.314 对照 my obsidian modules/audio-recorder 按功能补齐转写 LLM 后处理与输出记录（参考完成 2026-12-21 05:41，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian@0.2.53 / audio-recorder@2.3.5，提交 49c6f4bd3）：新增 src/utils/audio-transcribe-postprocess.ts（cleanup/summary/translate/custom 默认提示词、任务标签、任务/目标语言/llmMaxTokens 归一化与 effectivePostProcessTask 兼容 llmSummary、buildPostProcessPrompt 追加词典规范拼写与语言句、翻译编号行 number|speaker|text、按输出 token 40% 预算分块与超长行独占块、容错解析编号行/只收期望段/同段保留首次/忽略空行、缺失段映射保留原文与时间轴、语言文件名标签与译文文件名）；audio-transcribe.ts 扩展设置 postProcessEnabled/postProcessTask/postProcessTargetLanguage/llmCleanupPrompt/llmSummaryPrompt/llmTranslatePrompt/llmCustomPrompt/llmMaxTokens，转写后调用默认对话模型执行后处理：cleanup/custom 写 Markdown 整理/自定义段（保留原始对照）、TXT 正文与 JSON postProcessedText/postProcessTask，summary 复用摘要输出，translate 逐块翻译并缺失段按原编号重试一次、仍缺失保留原文并另存 <audioBase>.<language>.transcript.<ext> 且原转写不变，SRT/VTT 跳过 cleanup/custom，失败保留原始转写并在 Markdown 输出失败提示；ai.ts chatCompletion/流式透传 maxTokens（OpenAI max_tokens、Anthropic max_tokens、Gemini maxOutputTokens）；audio-transcribe-costs.ts 增加后处理估算行（summary 归 AI 摘要、cleanup/custom/translate 归后处理并带目标语言、SRT/VTT 跳过 cleanup/custom）；media-sidecar.ts 新增 recordTranscriptOutputs 按路径 upsert transcript.fileOutputs 并写 provenance（保留 markers/speakers/participants/history/playback/failedParts）；audio-transcribe-dialog 新增 #syfe-transcribe-posttask/#postopts/#targetlang/#llmtokens 与四个提示词文本域、估算与状态联动、译文路径提示；index.ts 返回 postProcess/translation 并新增 audioPostProcessPromptForTest/audioTranslationChunksForTest/audioParseTranslationForTest/audioTranslateSegmentsForTest/audioPostProcessSettingsForTest/audioReadOutputForTest。实测：纯函数提示词/分块/解析/映射/设置/费用估算全通过；mock 实测 cleanup/custom/summary/旧 llmSummary/JSON 自定义提示词、SRT 跳过、HTTP 500 失败回退不记 LLM 费、翻译首轮缺段重试补回 2/2、6 段分 3 块、partial 缺失 1 段保留原文、SRT 译文另存保留时间轴、全失败回退不改原文、sidecar fileOutputs/provenance 保留既有段、会话累计与 showCostEstimates=false 不记账、对话框控件显示切换/费用估算/保存回填/点击转写完成状态含译文路径；测试 storage 恢复 82 文件、夹具/mock/进程/syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.313 对照 my obsidian modules/audio-recorder 按功能补齐高级转写偏置与费用估算（参考完成 2026-12-21 05:20，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian@0.2.53 / audio-recorder@2.3.5，提交 49c6f4bd3）：新增 src/utils/audio-transcribe-advanced.ts（多行/Markdown 列表词典解析与去重、UTF-8 字节 token 上界；Whisper 提示窗口 224、Deepgram Nova-3 keyterm 100 条/500 token、旧模型 keywords 100 条、Deepgram Whisper 模型不支持偏置、Gemini 指令上下文；被丢弃词条原因中文提示；两遍上下文提取回复容错解析、初稿模糊命中校验与用户词典项保留、上下文采样、提取/偏置句提示词、224 token 尾部保留裁剪、Deepgram keyterm 与 prompt 通道规划；长度保护 0.5–1 默认 0.8 与语言一致性保护）；新增 src/utils/audio-transcribe-costs.ts（OpenAI/Deepgram 按分钟与 Gemini 按音频/文本/输出 token 单价表、常用 LLM 单价表、用量计费、供应商 usage 提取（OpenAI usage.seconds、Deepgram metadata.duration、Gemini usageMetadata）、缺失时按总时长估算、分步估算（转写（1/2 遍）、两遍上下文分析、AI 摘要、AI 章节）与合计/未定价、formatUsd 与估算文本、TranscriptionCostTracker 会话累计（实际/估算/未定价次数）与共享 tracker、LLM token 估算记账）；audio-transcribe.ts 扩展设置 dictionary/advancedEnabled/advancedMinRatio/showCostEstimates，三引擎请求注入：OpenAI prompt 字段、Deepgram keyterm/keywords 查询参数（按机制）、Gemini 偏置提示；第一遍词典偏置与限额提示；两遍转写流程（默认对话模型提取上下文→按引擎生成偏置→第二遍转写→长度/语言保护与不完整/失败回退保留第一遍，词典词条追加到第二遍 prompt，Deepgram 合并 keyterm 并重新限额；结果 advanced/dictionary/cost 写入返回值与 transcribeAudioForTest）；转写费用记录与摘要/两遍 LLM 调用按 token 估算记账（showCostEstimates=false 不入账）；audio-transcribe-dialog 新增词典文本域与限额提示、两遍转写开关/长度保护/费用显示开关、费用估算（探测音频时长 + 默认/章节模型）与会话累计、状态追加两遍/词典/费用信息；index.ts 新增 audioDictionaryBiasForTest/audioAdvancedContextForTest/audioAdvancedPlanForTest/audioAdvancedSafeguardsForTest/audioCostEstimateForTest/audioCostFromResultsForTest/audioUsageFromResultForTest/audioLlmCostForTest/getAudioTranscriptionCostSummaryForTest/resetAudioTranscriptionCostTrackerForTest。实测：词典解析/去重、Whisper 窗口 13/60、Deepgram keyterm 100/101 与 token 预算（101 词 71/101）、keywords 100/101、Deepgram Whisper 不支持提示、Gemini 指令；两遍上下文模糊校验过滤幻觉词并保留用户词典、长度/语言保护；mock 实测 OpenAI prompt、Deepgram keyterm、Gemini 偏置、两遍 improved 与词典追加、too-short/language-drift/failed 回退、费用上报/估算/未定价与会话累计、showCostEstimates=false 不记账、对话框估算与会话显示、保存设置、点击转写完成状态、40 秒 2 片分片回归；tsc 与四套 production 构建通过，测试 storage 恢复 82 文件、夹具/mock/进程/syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.312 对照 my obsidian modules/audio-recorder 按功能补齐首次分片转写与失败片段写盘（参考完成 2026-12-21 05:02，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian@0.2.53 / audio-recorder@2.3.5，提交 49c6f4bd3）：新增 src/utils/audio-pcm.ts 抽出 16kHz 单声道 WAV 编码、Web Audio 解码、区间渲染（encodeMonoPcm16Wav/decodeAudioToBuffer/encodeDecodedRangeToWav/decodeAudioRangeToWav），audio-retry-failed-parts 改为复用去重；新增 src/utils/audio-transcribe-parts.ts（chunkMb 默认/最小/最大 24/1/24、normalizeTranscribeChunkMb、secondsWithinChunkBytes 按 32000B/s 扣 44 字节头计算、planTranscriptionChunks 等长分片末片到总时长、formatTranscribeRangeLabel、transcribeDecodedAudioInParts 逐片 WAV `${stem}-partN.wav` 调引擎并按片偏移分段、单片失败收集 label/message/startSeconds/endSeconds 保留成功片段、raw 记录 multipart/failedParts）；audio-transcribe.ts 新增 chunkMb 设置（默认 24、归一化 1–24）与超阈值解码分片转写，结果带 missingParts/splitWarning，md 输出插入「转写不完整」warning callout，首次/整文件转写 best-effort writeSidecarFailedParts 记录失败片段（空清除、保留其他段），全片失败先写 sidecar 再抛错，整文件失败记录 {label:整段,startSeconds:0}；audio-transcribe-dialog 新增 #syfe-transcribe-chunkmb 读写保存、完成状态附加分片/缺失片段信息、snackbar 提示重试指引；index.ts transcribeAudioForTest 返回 duration/missingParts/splitWarning/chunks 并新增 audioChunkSecondsForTest/audioPlanTranscriptionChunksForTest/normalizeAudioChunkMbForTest。实测 40s WAV 按 1MB 分成 2 片（各 20s/640KB WAV）合并偏移 .5–2 与 21–22.5；partial 第 2 片 500 写 sidecar.failedParts 后由 retryFailedAudioPartsForTest 恢复拼回 20.2–21.5 并清空 sidecar；md 警告、全失败、整文件失败整段记录、成功清旧 failedParts 保留 marker、对话框 chunkMb 读写与状态提示均通过；tsc 与四套 production 构建通过，测试 storage 恢复 82 文件、夹具/mock/进程/syfe-test 桌面清理，当前桌面未切换。0.6.311 对照 my obsidian modules/audio-recorder 按功能补齐失败片段分段重试（retryFailedParts）：新增 src/utils/audio-retry-failed-parts.ts（partitionFailedParts 拆可重试区间与缺结束时间 unsent；spliceTranscriptSegments 按请求区间替换旧分段并排序；encodeMonoPcm16Wav/decodeAudioRangeToWav 用 Web Audio 解码并截取区间转 16kHz 单声道 WAV；findRetryTranscriptJson 定位同名 JSON；transcribeAudioRangeForRetry 请求引擎并平移时间；retryFailedAudioParts 读取 sidecar.failedParts、逐段重试、重写原 JSON 并保留 audio 字段、写回仍缺片段或移除该段；formatRangeLabel/formatRetryFailedPartsMessage）；src/utils/media-sidecar.ts 新增 writeSidecarFailedParts（保留 markers/transcript/playback/未知段，空列表移除 failedParts 并更新 recordedAt）；src/components/audio-recording-panel-dialog.ts 工具栏新增仅 failedParts>0 且非损坏时可见的「重试失败片段」按钮（重试中禁用、完成后刷新并提示）；src/index.ts 注册 retryFailedAudioParts 命令、插件方法与 4 个测试钩子；src/components/file-tree.ts 音频右键「重试失败片段…」；中英文 i18n。0.6.310 对照 my obsidian modules/audio-recorder 按功能补齐转写队列：新增 src/utils/audio-transcribe-queue.ts（AudioTranscriptionQueue 持久化 audio-transcribe-queue.json：version 1、唯一路径等待/运行/完成/失败状态、paused、损坏数据容错、读取时 running 回 waiting、500ms 防抖写入与 flush；next/pending/add/remove/clear/setPaused/subscribe；AudioTranscriptionQueueRunner 串行调用现有 transcribeAudioFile：失败记录错误并继续后续、暂停在途完成后停止调度、stop/waitIdle/drainPromise 防止重入；collectAudioFilePaths 递归文件夹读取音频并保持顺序，支持单文件/文件夹输入）；新增 src/components/audio-transcribe-queue-dialog.ts（队列弹窗 data-role=queue/row/state/empty，summary 待处理/完成/失败/状态，开始转写/暂停/继续转写/关闭/清空队列，运行中移除禁用、失败显示错误文本，订阅 queue+runner 实时重绘）；src/index.ts 注册 openAudioTranscribeQueue 命令、getAudioTranscriptionQueue/getAudioTranscriptionQueueRunner/openAudioTranscribeQueue/enqueueAudioTranscriptions/enqueueAudioTranscriptionsFromMenu 及 7 个测试钩子，onunload 停止调度并落盘；src/components/file-tree.ts 音频与文件夹右键「加入转写队列…」；src/tabs/media-tab.ts 音频工具栏「转写队列」；src/components/audio-recording-panel-dialog.ts 录音面板工具栏「队列」按钮；src/index.scss 队列样式与中英文 i18n。0.6.309 对照 my obsidian modules/audio-recorder 按功能补齐录音面板：新增 src/utils/media-sidecar.ts 的 SidecarSections/readSidecarSections（只读解析 <录音>.markers.json，缺失/损坏/正常，不写回）；新增 src/utils/audio-recording-panel.ts（summarizeRecordingPanel 兼容 sidecar transcript 与本插件转写文档：participants + 已命名 speakers 合并、participantProfileName 或 profiles 解析、provenance 或 meta 的模型/语言/时间、failedParts 数量、segments 说话人；formatPanelDate；audioLinkTargetsInText/resolveAudioLinkTarget/resolveAudioLinksFromText/recordingNoteTextForLinks/recordingsInNote 从 Markdown 与 .sy 只读提取音频链接，过滤远程/blob/data、支持 assets/data/相对/裸 wikilink 回退 /data/assets、去重保序）；新增 src/components/audio-recording-panel-dialog.ts（弹窗：目标解析显式音频/笔记→当前编辑器→当前媒体，多录音下拉，文件/时长/大小/格式/创建时间、转写来源行、未转写片段、参与者与说话人折叠分区，损坏侧车只读警告保留文件信息，打开/转写或编辑转写/音频工具/录音/刷新/设置工具栏，打开后轮询仅在目标或摘要变化重绘）；src/index.ts 新增命令 openAudioRecordingPanel、公共方法与 7 个测试钩子；src/tabs/media-tab.ts 音频工具栏「录音面板」按钮；src/index.scss 与中英文 i18n 同步。0.6.308 对照 my obsidian modules/audio-recorder 按功能补齐离线转码格式（MP3/FLAC/WebM/OGG/M4A/MP4/AAC/WAV，Mediabunny 1.61.4 + @mediabunny/mp3-encoder/flac-encoder + WebCodecs）：src/utils/audio-tools.ts 新增离线编码注册表 AUDIO_ENCODING_FORMATS/AUDIO_ENCODE_BITRATES_KBPS 与 listAudioEncodingFormats/normalizeAudioEncodeFormat/getAudioEncodingDescriptor/takesAudioEncodeBitrate/normalizeAudioEncodeBitrate/isAudioEncodeFormatPlausible、probeAudioEncodingSupport（按需注册扩展编码器并 canEncodeAudio 探测，AAC 优先 AAC-LC）、encodeAudioBufferToFormat/convertAudioFileToFormat（AudioBufferSource→Output→BufferTarget、声道降混、10/80/100 进度、失败 cancel、唯一命名写盘）；src/components/audio-tools-dialog.ts 新增「转换音频格式（离线编码）」卡片（格式/码率下拉、无损隐藏禁用码率、能力探测与不可用禁用、进度与输出列表）；src/index.ts 新增 convertAudioFormatForTest/probeAudioFormatForTest/audioEncodeFormatsForTest；package.json 新增 mediabunny/@mediabunny/mp3-encoder/@mediabunny/flac-encoder 1.61.4。0.6.307 对照 my obsidian modules/audio-recorder 按功能补齐录音同目录 sidecar（<录音>.markers.json v2 标记镜像/自动导入、保留 transcript/playback/failedParts、损坏不覆盖、空文档删除）与播放位置记忆（>=15 秒且未进入结尾 15 秒写入，暂停/拖动保存、重开续播、播完/开头清除）；0.6.217–0.6.266 按功能并入多轨/系统音频录制、崩溃恢复、转写与音频工具等；0.6.277 补齐书签/章节模型（bookmark/chapter 类型、标签/备注/颜色、默认「书签 N」/「章节 N」标签、相邻标记分段时长、当前标记高亮、上一章/下一章 2 秒 lead-in 导航、标记改时间、复制章节目录与 Markdown 时间链接）；0.6.278 补齐章节导出（时间码列表 .chapters.txt、仅章节 CUE .cue〔MM:SS:FF 75 帧/音频类型映射/分钟可超 59〕、可点击 Markdown 大纲 .chapters.md，导出到录音同目录且重名自动 -2/-3 不覆盖）与跨录音标记搜索（媒体工具栏「标记搜索」与命令入口，按标签/录音名/备注子串+子序列模糊匹配，上下键/回车/点击打开对应录音并跳到该时间点播放）；0.6.279 补齐 AI 章节生成（读取同名 .transcript.json/srt/vtt/md/txt 或粘贴带时间戳转写→默认对话模型按严格 JSON 数组契约生成章节→容错解析时间码/吸附真实转写行/排序去重→预览后应用，替换旧 AI 章节并保留书签与手工章节；媒体工具栏「AI 章节」、命令入口与 openMediaChapterGeneration 接口）；0.6.280 补齐章节指引配置与模型选择持久化（audio-chapters.json 的 profiles/selectedProfileId/modelRef，弹窗内新建/更新/删除/重名校验与模型下拉，运行选择记忆）、转写完成后自动生成 AI 章节（audio-transcribe.json 的 autoChapters，转写完成用内存转写在后台入队并通知，失败/无转写不改标记）、串行自动章节队列与 updateMarks 原子合并标记（保留书签与手工章节、替换旧 AI 章节）；0.6.282 补齐增强音频播放器：本地音频页签工具栏「波形」/「语音增强」开关与偏好持久化（media-prefs 的 showWaveform/voiceBoost），波形画布分块异步解码 512 桶归一化峰值（每 32 桶让出事件循环回调进度、160MB 解码上限、路径+长度+头中尾抽样 FNV 内容键 LRU 24 缓存）、点击/拖动/方向键/Home/End 定位、播放进度高亮、A-B 循环底色、书签/章节标记叠加，语音增强 WebAudio 链（80Hz 高通 Q0.707 + DynamicsCompressor threshold -28/knee 18/ratio 3.5/attack 0.01/release 0.25 + 1.15 补偿增益，关闭直连、播放时恢复 AudioContext、悬浮移交不关闭），状态暴露 waveformReady/Peaks/State/Shown/Marks/Progress 与 voiceBoostEnabled/Available；0.6.284 补齐声道降混与多轨合成：ChannelMode（source/mono-mix/mono-left/mono-right）与 isChannelMode/normalizeChannelMode/isMonoChannelMode/channelCountFor/monoPickIndex/downmixChannelData/downmixAudioBuffer，混合模式为所有声道平均、仅左/仅右保留对应声道且单声道输入退化到第 0 声道；转换 WAV 与清理音频可选声道模式并输出单声道 WAV；多轨合成 mergeAudioChannels/mergeAudioFiles（所有轨道从 0 秒对齐叠加、不同采样率线性重采样到最高采样率、单声道轨复制到各声道、峰值超过 0.98 默认整体缩放防削波），音频工具弹窗新增声道处理下拉与「合并多轨音频」卡片（当前音频+多行其他音频路径+峰值防削波）；0.6.286 补齐录制中实时打点（录制工具栏「打点」按钮与 mm:ss 标记条、时间按已录制时长并扣除暂停、保存到资源后对单轨/混音/多轨各输出用 updateMarks 原子写入插件存储 media-marks.json 的 /data/... 规范键并按时间+标签去重，打开媒体页签显示书签）与逐轨独立增益（clampTrackGainDb ±24 dB、trackGainFactor 10^(db/20)，MediaJournalConfig 新增 inputGainDb/systemGainDb/trackGains 并持久化，对话框单轨麦克风/系统音频/多轨每设备增益输入，单轨与多轨各输出独立 GainNode 走 WebAudio 混音/分轨、0dB 直连、摄像头/屏幕保留视频原流）；0.6.287 补齐逐轨平衡法声像（clampTrackPan ±1/步进 0.01、panGains left=min(1,1-pan) right=min(1,1+pan)，单声道升立体声按左右增益复制、立体声左右分别乘增益、单声道输出忽略 pan；录音对话框 inputPan/systemPan/trackPans 持久化与输入控件，采集链路显式 2 声道 GainNode+ChannelSplitter/ChannelMerger；mergeAudioChannels/mergeAudioFiles 支持 pans/gainsDb/stereo）与波形缩放/选区（滚轮锚点缩放、+/-/0/方向键/Home/End/F/Esc 快捷键、Shift 拖动选区、聚焦选区、选区一键设为 A-B 循环、聚焦后自动平移跟随进度，点击波形自动获取键盘焦点并避开媒体全局快捷键抢占）；0.6.288 补齐每轨/全局浏览器输入处理与声道处理链及保存后静音声道检测：TrackProcessingMode（global/voice/raw）与 trackProcessingConstraints（voice 全开/raw 全关/global 跟随会话）、noiseSuppression/autoGainControl/recordingChannels/detectSilentChannelOnSave/trackChannels/trackProcessing 配置归一化持久化且 persistConfig 串行写盘、对话框单轨噪声抑制/自动增益/声道下拉〔source/mono-mix/mono-left/mono-right〕/保存后静音声道检测与多轨每设备声道/处理档位下拉、采集约束按会话与每轨档位生成、WebAudio 声道图支持单声道平均/选声道与单声道+pan 升双声道及 destination 显式声道数、保存后按 -60/-45/40dB/0.25s/20min 阈值检测静音声道并提示保留有声声道一键另存单声道 WAV（新增 trackProcessingForTest/analyzeChannelBalanceForTest）；0.6.289 补齐已有转写编辑：新增 src/utils/audio-transcript-edit.ts 转写编辑模型与 JSON/SRT/VTT/MD/TXT 解析/序列化（JSON 优先并保留元数据、附加字段与段落 end，文本未改动保留原段落 words/confidence/自定义字段）、逐段时间码/说话人/文本编辑与添加/删除/30 步撤销/连续段合并、选区拆 3 段/光标拆 2 段与文本长度时间估算、说话人统计/重命名/合并及重名冲突校验、说话人/段落区间试听（4–15 秒，本地 readBinaryFile→Blob URL、远程直连）、保存以 JSON 为无损源同步同前缀其他格式/缺 JSON 自动补建/副本唯一导出；重写 audio-transcribe-dialog 自动载入已有转写与空态空白草稿、逐段编辑行/拆分面板/说话人列表/试听/保存/导出、保留原表单与自动章节；媒体页签音频工具栏加「编辑转写」按钮，新增命令 editActiveAudioTranscript/openAudioTranscriptEditor 与测试接口；参考完成 2026-12-20 21:03，任务类型：功能补齐/功能迁移，参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（audio-recorder@2.3.5）；未参考：WAV 之外多格式离线转码（参考依赖 mediabunny/WebCodecs，本插件仅输出 WAV）、上游 ChannelTab 可视化/自定义处理节点编排（本插件以 global/voice/raw 档位、声道模式与静音声道检测落地处理链）、逐帧解码缓存波形（本插件 512 桶峰值+视图缩放/选区）、录音面板与多窗口 CLI、离线 whisper.cpp、移动端专属能力、录音同目录 sidecar 文件（本插件标记统一存插件存储 media-marks.json）；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53、audio-recorder 仍 2.3.5）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T11:00",
        referencedFeatures: "0.6.327 原始 PCM 直录 WAV（参考 recording/PcmStreamRecorder.ts）：AudioWorklet PCM 采集、int16/int24/float32 位深、source/mono-mix/mono-left/mono-right 声道、RIFF/WAVE 头与 PCM 分块、录音对话框 WAV 直录格式与位深下拉及持久化、IndexedDB 崩溃恢复带 wav 元数据重组补头。实时转写窗口截屏（参考 live/LiveTranscribeController.ts、live/windowCapture.ts、live/windowPickerModal.ts）：liveMarkerScreenshotEnabled/liveMarkerWindowName 设置与归一化、窗口列表归一与文件名纯函数、captureWindowByName、控制器 captureScreenshot 仅 listening 校验开关窗口名保存 1920x1080 PNG 并追加带时间前缀 Markdown 图片行、弹窗窗口选择/刷新/截屏/持久化/禁用态。音频 CLI 等价命令（参考 actions/audioJobsCli.ts、transcribeCli.ts、speakersCli.ts）：parseAudioCliArgs/audioCliHelp/parseSpeakerMapSpec、runAudioCliCommand 支持 help/info/convert/split/cleanup/transcribe/speakers 与结构化返回、Windows 盘符/UNC 绝对输出路径。波形缓存（参考 player/WaveformData.ts、WaveformController.ts、constants.ts）：1024 桶峰值、8 kHz 共享 OfflineAudioContext 解码、LRU 64 有界缓存与 1GB 上限；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）79 项断言全部通过、PCM AudioWorklet 真实回环直录通过、tsc --noEmit 与四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/mock 进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.326 本地 whisper.cpp 转写引擎与实时转写面板（参考 LocalWhisperProvider.ts、LiveTranscribeView.ts）：新增 audio-local-whisper.ts 常量/超时归一/额外参数解析/whisper-cli 参数构建/Whisper JSON 映射/临时文件转写与错误分类、本地引擎设置字段与就绪校验/词典与高级偏置 prompt/免费费用、对话框本地选项和设置区；新增 audio-live-transcribe.ts 静音切句分段器/幻听过滤/本地 whisper-server 定位与启动探活/HTTP multipart /inference/LiveTranscribeController 采集排空、live-transcribe-dialog.ts 配置/开始停止/预览行/标记/复制/插入笔记/destroy、命令与测试接口；vault-explorer 属性画廊 titleWrapping prefs/下拉/dataset/样式。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）65 项断言全部通过；tsc --noEmit 与四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.325 Profile 来源事件同步（参考 settings/ProfileNoteStore.ts 事件与路径迁移）：audio-profile-sync.ts 覆盖章节指引/快速口述润色档案/转写后处理提示词档案/参与者名单/转写词典五类 note-backed 来源，串行队列、保存刷新缓存正文、重命名/移动迁移 sourcePath/dictionaryNotePath 并刷新、读取失败保留旧缓存并返回 unread；syfe:note-saved 与 syfe:audio-profile-paths-moved 事件链路。录音自动分片与实时电平（参考 audio-recorder 自动分片/录音表头）：autoSplitEnabled/splitChunkMinutes/splitPartSuffix 配置与 UI、保存按分钟切 16-bit WAV、书签跨分片重定位写 media-marks.json、失败回退原文件；AnalyserNode RMS dB/百分比电平条与已录字节实时显示。better-manager（参考 src/main.ts、store.ts）：isDesktopOnly 平台推断与详情显示、pluginManagerToggleDescriptions 命令切换持久化 showDescriptions。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）全部通过；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；测试 storage 恢复、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.322 快速口述独立转写引擎（参考 settings/ProfileTextSource.ts、ProfileNoteStore.ts、TranscriptionModal.ts）：quickNoteEngine/quickNoteBaseUrl/quickNoteApiKey/quickNoteModel 设置与归一化、quickNoteTranscribeSettings（独立引擎覆盖/同引擎复用主 Key/跟随主引擎）、describeQuickNoteTranscriptionSettings、快速口述对话框 #syfe-quicknote-engine-box 折叠设置区保存与生效引擎行（含独立引擎标记）、就绪检查与转写使用生效设置。转写对话框 More options：详细选项折叠进 #syfe-transcribe-more、未就绪自动展开并阻止折叠、引擎/模型/Base/Key 变化时保持展开。快速口述无可见笔记时 navigator.clipboard.writeText 兜底与提示。note-backed profile 来源（参考 ProfileTextSource/ProfileNoteStore）：src/utils/audio-profile-notes.ts（normalizeProfileSourcePath 仅 .md/统一斜杠/去 file://、profileNoteBody 去 YAML frontmatter、readProfileNoteBody、resolveProfileText typed/note/fallback）；转写词典 dictionaryNotePath 与 resolveTranscriptionDictionary 及 #syfe-transcribe-dict-source；章节指引 sourcePath 与 set/sync/resolve 及弹窗来源控件/禁用文本域；快速口述润色档案 sourcePath 与 set/sync/resolve 及弹窗来源控件/禁用提示词/润色前刷新。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）全部通过；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；测试 storage 恢复 115 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.321 更新说明（参考 release/releaseNotes.ts、ui/ReleaseNotesModal.ts）：内嵌 0.6.321→0.6.312 共 10 个版本；currentPluginVersion manifest 优先/plugin.json 回退、normalizeVersionText、compareReleaseNoteVersions 语义化数字段比较、sortReleaseNotes 倒序去重、collectReleaseNotesSince（previous < version <= current，倒序最多 10 个）、collectAllReleaseNotes、shouldAnnounceReleaseNotes 首次无旧版本只记录当前版本不弹窗、renderReleaseNotesHtml 标题/列表/加粗/行内代码/链接并 HTML 转义、formatReleaseNotesPlainText；配置 showReleaseNotesOnUpdate=true 与 lastAnnouncedVersion 默认为空字符串，onLayoutReady 配置加载后自动检查升级并写回 lastAnnouncedVersion、按设置弹出「本次更新」对话框；对话框当前版本 meta/版本列表/标题正文/空态/复制/关闭；设置 media 分类开关与「查看更新说明…」按钮、命令 showReleaseNotes、公共方法 openReleaseNotes(scope)、测试钩子。快速口述润色档案（参考 quicknotes/QuickNoteController.ts、settings/sections/quickNotesSection.ts、settings/ProfileNoteStore.ts、settings/profiles.ts）：audio-quicknote.json 独立档案目录 QuickNoteProfile{id,name,prompt}、QuickNoteConfig{version:1,profiles,selectedProfileId,legacyMigrated}，最多 50 个，名称 60 字符/提示词 4000 字符上限，normalizeQuickNoteConfig 容错去重；load/save、createQuickNoteProfileId、migrateLegacyQuickNoteRewrite 将旧 media-journal quickNoteRewrite=true 迁移为默认档案「整理为通顺书面段落」且只迁移一次，写回关闭旧开关；upsertQuickNoteProfile 空名称/空要求/重名/不存在校验，deleteQuickNoteProfile 删除当前档案清空选择，selectQuickNoteProfile/resolveQuickNoteProfile/buildQuickNoteRewriteInstruction；快速口述对话框改用「AI 润色档案」下拉 #syfe-quicknote-profile +「管理档案…」按钮，加载先读 media-journal 再读 audio-quicknote 并迁移旧开关；管理对话框新建/编辑名称与提示词/设为当前/填入默认要求/两段确认删除/关闭；rewriteTranscriptText(..., instruction?) 自定义整理要求，失败仍插入原转写。WAV 位深与码率（参考 audio/pcm.ts、audio/WavEncoder.ts）：WavSampleFormat int16/int24/float32、WAV_SAMPLE_FORMATS 描述符、normalizeWavSampleFormat/getWavSampleFormatDescriptor/listWavSampleFormats；wavHeaderSize/createWavHeader（int16/int24 44 字节头，float32 WAVE_FORMAT_IEEE_FLOAT fmt 18 + fact + data 58 字节）、writePcmFrames、encodeWav（24 位三字节小端、float32 IEEE、奇数 data 字节补 pad）；convertAudioFileToWav/splitAudioFile/mergeAudioFiles/cleanupAudioFile/splitAudioChannels 与 audio-cleanup.ts 分段直写全链路传递 wavFormat；audio-tools-dialog.ts 新增 #syfe-audiotools-wavfmt 位深下拉；AUDIO_ENCODE_BITRATES_KBPS 增加 24，getAudioEncodeBitrateFloorKbps（MP3 32、AAC/M4A/MP4 24、WebM/Ogg 16、其他 24）与 normalizeAudioEncodeBitrate 夹紧，码率下拉按格式下限生成；实测全部通过（更新说明纯函数/对话框/升级自动弹出/设置入口；润色档案增改/重名/删除/迁移/快速口述下拉同步；WAV 24-bit 与 float32 实际文件头校验、切分/合并/清理位深；tsc 与四套 production 构建；storage 恢复 115 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换）。0.6.320 笔记内转写行拆分/合并（参考 actions/transcriptActions.ts、speakers/transcriptSplit.ts、transcriptMerge.ts、applyTranscriptEdit.ts、transcriptRows.ts、utils/TimeUtils.ts、transcription/transcriptFormat.ts、ui/TranscriptSplitModal.ts）：多种转写行样式解析与普通行过滤、冒号分段与末段小数时间码解析、十分之一秒格式化与估算时间、选区拆 3 段/合并连续行、跨多行警告与二次确认、试听与校验、保留链接样式与 wikilink 转义、?t= 回写（绝对/相对路径）、仅当前可见可编辑 Markdown 页签、有同名无损 JSON 时同步重写 md/txt 并更新 sidecar 名单、无 JSON 仅改笔记、右键菜单（含英文划词查词菜单）拆分/合并入口、命令与公共方法；音频文件信息（参考 ui/AudioFileInfoModal.ts、utils/AudioFileAnalyzer.ts）：WAV 头 RIFF fmt/data 解析采样率/声道/位深/码率/时长、坏头回退、容器推断、解码兜底、9 项字段展示与复制、媒体工具栏/文件树/命令入口；音频系统诊断报告（参考 diagnostics/SystemDiagnostics.ts、ui/SystemInfoModal.ts）：AudioContext/OfflineAudioContext、MediaDevices、MediaRecorder、7 项 MIME、WAV 16/24/32f、输入/输出设备枚举与系统声音标记、清理桌面/移动上限、插件版本（plugin.json 元信息回退）、中文 Markdown 报告、刷新与复制、媒体工具栏/设置页/命令入口；toast 统计与名单更新、对话框关闭行为；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）全部通过；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；测试 storage 恢复 82 文件、夹具/临时脚本/进程与 syfe-test 桌面清理，当前桌面未切换；主库已部署并提交推送。0.6.319 音频清理平台上限与分段暖机、清理默认设置 UI、参与者名单完整管理与 note-backed 来源（参考 cleanup/AudioProcessingService.ts、platform/capabilities.ts、constants.ts、utils/AudioFileAnalyzer.ts、settings/ProfileNoteStore.ts、settings/profiles.ts、settings/profileResolution.ts、settings/sections/profilesSection.ts、settings/sections/audioCleanupSection.ts）：桌面/移动字节、时长、解码样本上限常量与校验函数、RIFF/WAVE 元数据探测与解析失败回退、中文过长/过大提示；分段暖机 DSP（每段保留前导暖机并在写 WAV 时丢弃、段间让出事件循环、降混→门→高通/电平）、sourceChannelsOf 零拷贝视图、直接写 16-bit -processed.wav；设置页 media 分类 6 行清理默认值 UI 与 saveSettings 夹紧持久化；名单重命名/删除并重选/上下移动、sourcePath 规范化与非 .md 拒绝、忽略 frontmatter 的笔记正文读取、保留 frontmatter 与延续列表样式追加姓名、来源笔记读取/打开/清除、打开与转写前同步（unread 保留缓存）、重命名应用 note-backed 写回与 noteError 降级、对话框管理控件与禁用正文；7 个新测试钩子与 cleanupAudioProcessedForTest 分段选项；测试与四套构建全通过。0.6.318 音频清理全链路（参考 cleanup/audioDsp.ts、AudioProcessingService.ts、cleanupRun.ts、AudioProcessingModal.ts、recording/NoteInserter.ts、actions/fileActions.ts、settings/settingsSchema.ts、constants.ts）：audioDsp 默认/夹紧与阶段解析、门限滞回与平滑采样门、降混→门→高通 Biquad→电平 DynamicsCompressor+makeup、-processed.wav 唯一输出与 active 校验、笔记嵌入识别（wiki/markdown/html，含别名/#t=/目录回退）、replace 全量替换（split/join 防 $ 转义）或 insert 首个源嵌入后、可见可编辑笔记应用保存、删源与 sourceKept、中文结果描述；对话框三阶段开关与值/删源/声道/提示/状态/输出列表；插件设置 6 字段默认与持久化保留；文件树「清理音频…」入口；测试钩子与实测全通过。0.6.317 重转写自动复用已存说话人名称与参与者名单（参考 transcription/TranscriptionService.ts、sidecar/RecordingSidecarStore.ts、speakers/participantRoster.ts、speakers/speakerRenameFlow.ts、settings/profiles.ts、settings/profileResolution.ts、utils/listLines.ts、ui/SpeakerRenameModal.ts）：新增 src/utils/audio-participants.ts（audio-participants.json 存取 ParticipantProfile{id,name,body} 与 selectedProfileId；participantListEntries 解析 Markdown 名单去注释/标题/分隔/代码块/表格/引用/列表标记并解析链接/wikilink 别名/强调/代码 span；normalizeParticipantNames/mergeParticipantNames/normalizeParticipantProfiles/normalizeAudioParticipantSettings；createParticipantProfileId/createParticipantProfile 空名重名拒绝且中文 id 保留；updateParticipantProfileBody/participantsOfProfile/addParticipantsToProfile 只追加未见姓名并保留正文 CRLF 末尾换行；resolveRunParticipants 合并激活名单与录音参与者；loadAudioParticipantSettings/saveAudioParticipantSettings）；media-sidecar.ts 新增 mergeSidecarParticipants/applySidecarParticipantProfileId，refreshSidecarSpeakers 头部新名单+同标签覆盖+旧标签保留+参与者合并+profileId 写入/清除，commitSidecarSpeakerRename 合并参与者/profileId 并保留未提及旧标签（对齐 replaceSpeakers）；audio-speaker-rename.ts 新增 sameLabelComposition/StoredSpeakerApplyPlan/planStoredSpeakerApply（按本次标签重建名单、丢弃与本次标签冲突的已存名称记 droppedCollisions、段落同步改名、保留旧标签、合并参与者、labelCompositionChanged）与 applyStoredSpeakerNamesToTranscript（侧车损坏或异常原文返回；整篇才刷新名单；中文冲突警告与仅整篇的标签变化警告），renameAudioTranscriptSpeakers 带 profileId 时把应用后姓名追加到名单并返回 rememberedNames；audio-transcribe.ts 在两遍转写后 LLM 前且 diarize 开启时自动应用侧车已存名称并带入激活参与者与 profileId，返回 speakerNamesApplied/speakerWarnings，输出记录保留新名单/参与者/profileId；audio-retry-failed-parts.ts 恢复段应用已存名称且 wholeRecording:false 不改名单；audio-transcribe-dialog.ts/index.scss/index.ts 新增名单选择/新建/正文编辑/提示与建议 datalist、切换保存默认、应用/撤销后刷新、完成状态显示已自动应用人数与警告、新测试钩子 audioSpeakerStoredPlanForTest/audioSpeakerStoredApplyForTest/audioParticipantPureForTest/audioParticipantSettingsForTest/audioParticipantSaveForTest 与 transcribeAudioForTest 返回 speakerNamesApplied/speakerWarnings。实测：纯函数、流程、mock HTTP 转写自动应用与冲突警告、失败片段重试、对话框 UI 与点击开始状态全通过；tsc --noEmit 与 main→kernel→daemon→excalidraw 四套 production 构建通过；测试 storage 恢复 82 文件、夹具/mock/进程与 syfe-test 桌面清理，当前桌面未切换。0.6.316 说话人重命名/合并（参考 speakers/speakerRename.ts、speakerRenameFlow.ts、applySpeakerRenames.ts、transcriptRewrite.ts、transcriptRows.ts、sidecar/recordingSidecarModel.ts、RecordingSidecarStore.ts、ui/SpeakerRenameModal.ts）：audio-speaker-rename.ts 新增标签冲突校验 speakerLabelCollisions、合并分组 speakerMerges/addedMerges（新增合并按标签集合判断）、planSpeakerRename 自愈规则（每个说话人同时替换引擎标签与存储名；共享同一显示文本全部同意才替换、目标分叉记 ambiguous；同时替换防交换串改）、deriveSpeakerRoster；音频时间码链接行作用域定位（?t=/#t=，Markdown 链接/<...> URL/wikilink）与笔记改写（默认仅作用域行、无链接笔记跳过计数、allowBroad 才整篇）；转写文件改写 JSON（segments[].speaker 与 speakers[] 去重）、SRT/VTT（兼容本插件 [说话人] 与上游 说话人: 前缀）、TXT（00:00 [说话人] 与 [00:00] 说话人:）、Markdown（**说话人**）、自定义 speakerFormat；applySpeakerRenamesToOutputs 分类统计 updatedNotes/updatedTranscriptFiles/failed/unscopableNotes/alreadyCurrentNotes/unmatchedNotes/missingOutputs；renameAudioTranscriptSpeakers 流程（损坏侧车拒写、标签冲突校验、新增合并需确认 allowMerges、写侧车名单+history 上限 10 条+participants 合并、回写输出）；undoLastSpeakerRename 恢复历史上一份名单并回写（合并共享文本保留不强行拆分）。sidecar 扩展 SidecarSpeakerEntry/SidecarRenameHistoryEntry/SidecarTranscriptSection/SIDECAR_HISTORY_LIMIT/buildSidecarSpeakerRoster/parseSidecarTranscriptSection/readSidecarTranscriptSection/recordSidecarSpeakers/addSidecarSpeakers/commitSidecarSpeakerRename/setSidecarSpeakers/popSidecarRenameHistory；audio-transcribe.ts 转写完成后记录说话人名单（保留既有输出/历史）；对话框新增撤销按钮 #syfe-transcript-undo-speakers 与允许整篇改写复选框 #syfe-transcript-allow-broad，应用/撤销走完整流程并同步段落与状态，保存编辑后追加新说话人。0.6.315 转写输出目的地与笔记渲染：audio-transcribe-note.ts（AudioTranscriptDestination=file/note/both/link 与 normalizeTranscriptDestination/effectiveTranscriptDestination 无宿主 note→file、TRANSCRIPT_DESTINATION_LABELS；TranscriptMarkdownOptions/DEFAULT_TRANSCRIPT_MARKDOWN_OPTIONS 默认 includeTimestamps/timestampLinks/includeSpeakers/mergeConsecutiveSpeaker=true、timestampFormat {time}、speakerFormat **{speaker}**、lineFormat {timestamp} {speaker} {text}、normalizeTranscriptMarkdownOptions 空模板回退默认、noteTemplatesFromOptions；formatTranscriptTime mm:ss/hh:mm:ss、continuesSpeakerRow、renderSpeakerFragment、formatTranscriptMarkdown 合并有 speaker 的连续同说话人段、wikilink [[ ]] 转义、模板替换折叠空白、注入时间戳链接、中文默认标题 ## 转写；buildTranscriptNoteBlock 可选标题+链接块/postProcessedText/译文 ### language 小节、wrapTranscriptNoteInsertion）；audio-transcribe.ts 新增 transcriptDestination 默认 file 兼容旧行为、transcriptHeading 默认 ## 转写、transcriptIncludeTimestamps/transcriptTimestampLinks/transcriptIncludeSpeakers/transcriptMergeConsecutiveSpeaker 默认 true、transcriptTimestampFormat/SpeakerFormat/LineFormat 模板与 normalize/transcriptMarkdownOptionsFromSettings；transcribeAudioFile 按目的地输出 file/note/both/link，note 插入当前可见可编辑 Markdown 笔记并跳过 reading 页签、无宿主或失败回退写文件 savedAsFallback、both 写文件并插入正文、link 插入 buildFileRefMd 文件链接；时间戳链接音频 ?t=秒；note/both 插入译文 ### 目标语言 小节，file/both/link 仍另存译文文件；返回 destination/notePath/noteInserted/linkInserted/savedAsFallback、note-only 成功 outputPath 为空；markdown-tab.ts 新增 insertMarkdownIntoVisibleEditableTab 与 saveMarkdownTabInstance；media-sidecar.ts 新增 SidecarTranscriptNoteOutput，recordTranscriptOutputs 第四参 noteOutputs 按 path upsert transcript.noteOutputs（path/heading/writtenAt/templates 含 lineFormat/speakerFormat/timestampFormat/includeTimestamps/timestampLinks/includeSpeakers/mergeConsecutiveSpeaker），保留 fileOutputs/provenance 与已有段；audio-transcribe-dialog 新增目的地/标题/笔记选项四开关与高级模板三字段、note/both 联动显示、读写保存回填、完成状态与提示；index.scss noteopts 样式；index.ts 测试字段与 audioTranscriptNoteForTest。0.6.314 转写 LLM 后处理与输出记录：audio-transcribe-postprocess.ts（DEFAULT_LLM_MAX_TOKENS=4096、MIN/MAX_LLM_MAX_TOKENS=512/200000、TRANSLATION_CHUNK_TOKEN_SHARE=0.4、DEFAULT_TRANSLATE_TARGET_LANGUAGE=English、DEFAULT_LLM_CLEANUP_PROMPT/DEFAULT_LLM_SUMMARY_PROMPT/DEFAULT_LLM_TRANSLATE_PROMPT/DEFAULT_LLM_CUSTOM_INSTRUCTION、LLM_POST_PROCESS_TASK_LABELS、normalizeLlmPostProcessTask、normalizeLlmMaxTokens、normalizeTranslateTargetLanguage、effectivePostProcessTask、postProcessTaskLabel、buildPostProcessPrompt、estimatePostProcessTokens、sanitizeTranslationText、translationLineForSegment、planTranslationChunks、parseTranslationReply、missingTranslationIndexes、applyTranslationToSegments、translationLanguageLabel、translationOutputFileName）；audio-transcribe.ts（postProcessEnabled/postProcessTask/postProcessTargetLanguage/llmCleanupPrompt/llmSummaryPrompt/llmTranslatePrompt/llmCustomPrompt/llmMaxTokens、PostProcessOutcome/TranslationRunInfo、resolveTranslatedTranscriptOutputPath、formatTranscript 的 AI 整理/自定义段与译文标题、loadPostProcessModel/postProcessChat/runTranscriptPostProcess、转写主流程 cleanup/custom/summary/translate/skip/failed 分支与译文另存、recordTranscriptOutputs 调用、postProcess/translation 返回）；audio-transcribe-costs.ts（TASK_OUTPUT_RATIO、buildCostEstimate 后处理行与 SRT/VTT cleanup/custom 跳过）；api/ai.ts（chatCompletion/流式 maxTokens 透传、Anthropic 默认 4096、Gemini generationConfig.maxOutputTokens）；media-sidecar.ts（SidecarTranscriptOutput/SidecarTranscriptProvenance/recordTranscriptOutputs upsert fileOutputs 与 provenance 并保留既有字段）；audio-transcribe-dialog.ts（#syfe-transcribe-posttask/#postopts/#targetlang/#targetlang-label/#llmtokens/#cleanup-prompt/#summary-prompt/#translate-prompt/#custom-prompt、readForm/fillForm/updatePostOptsVisibility/费用估算联动/完成状态 postInfo 与 translationInfo）；index.scss 后处理样式；index.ts 测试返回 postProcess/translation 与 audioPostProcessPromptForTest/audioTranslationChunksForTest/audioParseTranslationForTest/audioTranslateSegmentsForTest/audioPostProcessSettingsForTest/audioReadOutputForTest。0.6.313 高级转写偏置与费用估算：audio-transcribe-advanced.ts（parseDictionary/dedupeTerms、tokenUpperBound、matchRate/deepgramBiasMechanism、termsWithinWhisperPrompt、termsWithinDeepgramKeyterm、planDictionaryBias、describeDictionaryOmission、normalizeAdvancedMinRatio、advancedBiasUnsupportedReason、advancedTwoPassWillRun、meetsLengthSafeguard、keepsDetectedLanguage、planAdvancedBias、advancedSkipNotice、parseExtractionReply、buildContextFromExtractionReply、sampleTranscriptForContext、buildContextExtractionPrompt、buildAdvancedSentencePrompt、finalizeContextSentence）；audio-transcribe-costs.ts（resolveTranscriptionPricing、resolveLlmPricing、costFromUsage、sumUsage、formatUsd、transcriptTokens、estimateTranscriptionCostLine、buildCostEstimate、formatCostEstimate、engineLabel、usageFromTranscriptResult、costFromTranscriptResults、llmCostFromTokens、TranscriptionCostTracker、sharedTranscriptionCostTracker、formatSessionCostSummary、trackLlmTokenEstimate）；audio-transcribe.ts（dictionary/advancedEnabled/advancedMinRatio/showCostEstimates、dictionaryBiasRequest、buildAdvancedSecondPassBias、generateAdvancedContext、transcribeDataOnce、两遍与保护、cost 记录、dictionary/advanced/cost 返回）；audio-transcribe-dialog.ts（#syfe-transcribe-dictionary/dict-hint/advanced/ratio/showcost/cost/session-cost、probeAudioDuration、费用模型解析、状态与保存）；index.ts 测试钩子。0.6.312 首次分片转写与失败片段写盘：src/utils/audio-pcm.ts（TRANSCRIBE_SAMPLE_RATE=16000、TRANSCRIBE_BYTES_PER_SEC=32000、WAV_HEADER_SIZE=44、encodeMonoPcm16Wav、decodeAudioToBuffer、encodeDecodedRangeToWav、decodeAudioRangeToWav）；src/utils/audio-transcribe-parts.ts（DEFAULT/MIN/MAX_TRANSCRIBE_CHUNK_MB=24/1/24、normalizeTranscribeChunkMb、secondsWithinChunkBytes、planTranscriptionChunks、formatTranscribeRangeLabel、transcribeDecodedAudioInParts）；audio-transcribe.ts（chunkMb 默认 24、超 chunkMb 解码分片、missingParts/splitWarning、md warning callout、writeSidecarFailedParts 记录/清除与整文件失败整段记录、全失败先写 sidecar 后抛错）；audio-transcribe-dialog.ts（#syfe-transcribe-chunkmb 读写保存、partial 完成状态与 snackbar 提示）；src/index.ts（transcribeAudioForTest duration/missingParts/splitWarning/chunks 与 audioChunkSecondsForTest/audioPlanTranscriptionChunksForTest/normalizeAudioChunkMbForTest）。0.6.311 失败片段分段重试：src/utils/audio-retry-failed-parts.ts（partitionFailedParts 有效起止秒区间与 unsent 分类、spliceTranscriptSegments 区间重叠替换并排序、encodeMonoPcm16Wav、decodeAudioRangeToWav 用 AudioContext/OfflineAudioContext 截取失败区间生成 16kHz 单声道 WAV、findRetryTranscriptJson 定位含 segments 数组的 JSON、transcribeAudioRangeForRetry 调 transcribeAudioBlob 并偏移时间、retryFailedAudioParts 阻塞条件与逐段重试/拼接/覆盖回写 JSON〔保留原 audio〕/更新移除 sidecar.failedParts、formatRangeLabel、formatRetryFailedPartsMessage）；src/utils/media-sidecar.ts writeSidecarFailedParts（保留 markers/transcript/playback/未知段，更新 recordedAt，空列表删除段）；src/components/audio-recording-panel-dialog.ts data-act=retryfailed「重试失败片段」按 failedParts>0 且未损坏显示、重试中禁用、完成后 refresh 与 showMessage；src/index.ts 命令 retryFailedAudioParts、方法 retryFailedAudioParts(path?)、测试钩子 audioRetryFailedPartsPlanForTest/audioRetryFailedPartsSpliceForTest/audioRetryFailedPartsMessageForTest/retryFailedAudioPartsForTest；src/components/file-tree.ts 音频右键「重试失败片段…」；中英文命令文案。0.6.310 转写队列：src/utils/audio-transcribe-queue.ts 的 AudioTranscriptionQueue（AUDIO_TRANSCRIBE_QUEUE_KEY=audio-transcribe-queue.json，version 1、paused、entries 唯一路径；isValidQueue 校验；load 读对象/字符串并丢弃无效存储、把 running 视为中断回 waiting；add 去重保序、setState 记录/清除 error、setPaused、remove 不删 running、clear 保留 running 并在清空后复位 paused、requeueInterrupted、next 按 paused 返回首个 waiting、pendingCount、hasWork、subscribe、flush 清防抖计时并串行写；AudioTranscriptionQueueRunner 默认调用 transcribeAudioFile，runOne 标记 running→done/failed，drain 可重入保护并循环到无 waiting 或 paused/stop，stop 暂停并等当前完成，waitIdle；collectAudioFilePaths 递归 readDir、isAudioTrackPath 过滤并去重；src/components/audio-transcribe-queue-dialog.ts 转写队列弹窗：data-role=queue 根节点 data-running/paused/pending/total，summary「N 条待处理 · N 条完成 · N 条失败 · 空闲/转写中/已暂停/正在暂停…」，行 data-role=row data-path data-state、名称、data-role=state 状态/失败原因、data-role=remove 运行中禁用，空队列 data-role=empty，data-act=start/pause/close/discard 按钮（运行中隐藏开始与清空、暂停按钮在暂停时切「继续」、暂停状态开始按钮变「继续转写」）；src/index.ts 命令 openAudioTranscribeQueue、插件方法 getAudioTranscriptionQueue/getAudioTranscriptionQueueRunner/openAudioTranscribeQueue/enqueueAudioTranscriptions/enqueueAudioTranscriptionsFromMenu 与测试钩子 audioTranscribeQueueForTest/resetAudioTranscribeQueueForTest/reloadAudioTranscribeQueueForTest/drainAudioTranscriptionQueueForTest/stopAudioTranscriptionQueueForTest/flushAudioTranscribeQueueForTest/openAudioTranscribeQueueForTest，onunload 停止调度并 flush；src/components/file-tree.ts 本地音频文件与文件夹右键加入转写队列；src/tabs/media-tab.ts audio 工具栏「转写队列」；src/components/audio-recording-panel-dialog.ts 工具栏「队列」；中英文命令文案与 .syfe-audio-queue 样式。0.6.309 录音面板：src/utils/media-sidecar.ts 新增 SidecarSections 与 readSidecarSections（只读，corrupt 不改文件）；src/utils/audio-recording-panel.ts 新增 summarizeRecordingPanel（participants 顺序保留并追加 speakers 中未出现且已命名的 name，未命名忽略；participantProfileName 或 profiles 按 participantProfileId 解析；model/language/transcribedAt 优先 transcript.provenance 否则转写文档 meta；failedParts=parts.length；speakers 为转写文档 segments 去重 speaker 标签；source=sidecar|document|none）、formatPanelDate、panelRecordingName、链接提取与解析辅助；src/components/audio-recording-panel-dialog.ts 新增弹窗：解析目标、多录音 select[data-role=picker] 切换、文件信息行 data-key=file/duration/size/format/created/transcribed/failed、参与者 data-section=participants 行 data-name/data-speaker、说话人 data-section=speakers 行 data-speaker、折叠按钮 aria-expanded/行 display、损坏 sidecar data-unreadable=1 与 data-role=unreadable 警告且不加载摘要、工具栏 data-act=open/transcribe/tools/record/refresh/settings、2 秒轮询仅在 key 变化重绘、destroy 清理计时；src/index.ts 注册 openAudioRecordingPanel 命令/方法及 summarizeAudioRecordingPanelForTest/formatAudioRecordingPanelDateForTest/audioRecordingPanelTargetsForTest/resolveAudioRecordingPanelLinksForTest/audioRecordingPanelNoteRecordingsForTest/resetAudioRecordingPanelCacheForTest/openAudioRecordingPanelForTest；src/tabs/media-tab.ts 音频工具栏「录音面板」；中英文文案与 .syfe-recording-panel 样式。0.6.308 离线转码格式：src/utils/audio-tools.ts 新增 AudioEncodeFormat/AUDIO_ENCODING_FORMATS（mp3/flac/webm/ogg/m4a/mp4/aac/wav 的 codec、mime、extension、lossless、isPcm、requiresWebCodecs、offlineOnly、encoderLabel）、AUDIO_ENCODE_BITRATES_KBPS（32–320）、listAudioEncodingFormats、normalizeAudioEncodeFormat、getAudioEncodingDescriptor、takesAudioEncodeBitrate、normalizeAudioEncodeBitrate（输入 bit/s，8–512 kbps 取整，无损 0）、isAudioEncodeFormatPlausible；loadMediaBunny 动态加载，ensureAudioEncoderRegistered 按需注册 @mediabunny/flac-encoder / @mediabunny/mp3-encoder；probeAudioEncodingSupport 真实探测 WebCodecs/扩展编码器（AAC 优先 mp4a.40.2），返回 supported/codec/mime/encoder/reason；encodeAudioBufferToFormat 用 AudioBufferSource→Output/BufferTarget 离线编码、失败 Output.cancel 回滚、进度 10/80/100；convertAudioFileToFormat 读取文件→decodeAudioBuffer→downmixAudioBuffer（source/mono-mix/mono-left/mono-right）→编码→uniqueAudioOutputPath 写盘，输出 原名-格式.扩展名。src/components/audio-tools-dialog.ts 新增「转换音频格式（离线编码）」卡片：格式下拉（除 wav 外 7 种）、码率下拉 32–320 默认 128、无损格式隐藏/禁用码率、能力探测提示与探测中/不可用禁用按钮，切换格式/码率/声道自动重探，转换进度状态、输出列表复制/打开；对话高度 800px。src/index.ts 新增 convertAudioFormatForTest（返回 path/bytes/format/mime/bitrate/progress）、probeAudioFormatForTest、audioEncodeFormatsForTest。package.json 新增依赖 mediabunny、@mediabunny/mp3-encoder、@mediabunny/flac-encoder 1.61.4。0.6.307 录音同目录 sidecar 与续播记忆：新增 src/utils/media-sidecar.ts（SIDECAR_SUFFIX=.markers.json、SIDECAR_VERSION=2、PLAYBACK_MEMORY_MIN_SECONDS=15、PLAYBACK_MEMORY_TAIL_SECONDS=15；sidecarPathFor 跳过 http/blob/data 与远程虚拟挂载；parseSidecarMarkers/serializeSidecarMarkers 兼容 v1/v2 与裸数组、time↔t、补齐缺失 id；writeSidecarMarkers 串行写盘并保留 transcript/failedParts/playback 等未知段、损坏 JSON 不覆盖、无内容删除文件；readSidecarPlayback/writeSidecarPlayback 维护 playback.position/updatedAt；playbackPositionToRemember 过滤开头与结尾 15 秒；loadPlaybackPosition/rememberPlaybackPosition/forgetPlaybackPosition 去重写盘）；src/utils/media-marks.ts 的 MediaMark 新增 id、updateMarks 为旧标记补齐稳定 id 并镜像 sidecar，loadMarks 在主存储无标记时从 sidecar 自动导入并写回；src/tabs/media-tab.ts 打开本地媒体读取 sidecar.playback 自动续播并提示，暂停/seeked 保存位置，ended/stop 离开/开头 15 秒清除，悬浮恢复与 ?t= 链接优先；src/components/media-recorder-dialog.ts 打点提示同步说明；src/index.ts 新增 mediaSidecar*/mediaPlayback*/mediaMarks* 测试钩子。0.6.289 已有转写编辑：src/utils/audio-transcript-edit.ts 新增转写编辑模型（段落 start/end/speaker/text 与文档元数据），JSON/SRT/VTT/MD/TXT 解析与序列化，已有转写自动载入优先 JSON 并保留元数据/附加字段/段落 end，JSON 文本未改动时保留原段落 words/confidence/自定义字段；逐段编辑时间码、说话人、文本，添加/删除/最多 30 步撤销/连续选中段合并；按文本长度估算时间拆分：选区拆 3 段、光标拆 2 段，拆分后时间码与说话人可编辑；说话人统计、重命名、多标签合并且禁止新名撞原始标签；试听区间夹紧 4–15 秒，本地音频 readBinaryFile→Blob URL、远程 URL 直连；保存以 JSON 为无损源并同步同前缀已有其他格式，缺 JSON 自动补建；导出副本自动唯一命名；audio-transcribe-dialog 自动载入已有转写、空态新建空白草稿、逐段编辑/拆分面板/说话人列表/说话人及段落试听/保存/导出副本/未保存提示、转写完成后进入编辑，保留音频表单/自动章节/复制/状态原行为；媒体页签音频工具栏「编辑转写」按钮（视频隐藏），新增命令 editActiveAudioTranscript/openAudioTranscriptEditor 与中英文文案及转写编辑 *ForTest 测试接口。0.6.288 每轨/全局输入处理与声道处理链：TrackProcessingMode（global/voice/raw）、normalizeTrackProcessingMode（非法回退 global）、VOICE_PROCESSING/RAW_PROCESSING、AudioProcessingConstraints/trackProcessingConstraints（voice 全 true、raw 全 false、global 跟随会话）；MediaJournalConfig 新增 noiseSuppression/autoGainControl/recordingChannels/detectSilentChannelOnSave/trackChannels/trackProcessing 并归一化持久化（trackChannels 仅存非 source、trackProcessing 仅存非 global），persistConfig 串行化且写入时读取最新状态；对话框新增 #syfe-recorder-noise/#syfe-recorder-agc/#syfe-recorder-channels/#syfe-recorder-silent 与多轨每设备 .syfe-recorder__mt-channel/.syfe-recorder__mt-processing；采集按会话与每轨档位构造 getUserMedia 的 noiseSuppression/echoCancellation/autoGainControl 约束；WebAudio 声道图支持 mono-mix 平均、mono-left/right 选取声道、source 保留布局、单声道+pan 升双声道施加 panGains、destination 按 outputChannelsFor 设置 channelCountMode=explicit；静音声道检测常量 SILENT_CHANNEL_FLOOR_DB=-60/MIN_GAP_DB=40/MIN_AUDIO_DB=-45/ANALYSIS_WINDOW_SECONDS=0.25/MAX_DECODE_SECONDS=20min，rmsToDb/peakWindowRmsDb/analyzeChannelBalance/analyzeSilentChannelBuffer/detectSilentChannelInBlob，保存后检测双声道单边静音并提示保留有声声道一键转单声道 WAV；测试接口 trackProcessingForTest、analyzeChannelBalanceForTest。0.6.287 逐轨声像：MIN_TRACK_PAN=-1/MAX_TRACK_PAN=1、clampTrackPan（±1 夹紧、0.01 取整、非数字归 0）、panGains（平衡法 left=min(1,1-pan)、right=min(1,1+pan)，居中两侧=1）；mergeAudioChannels/mergeAudioFiles 支持 pans/gainsDb/stereo，单声道轨按左右增益复制进立体声、立体声轨左右分别乘左右增益、单声道输出忽略 pan，增益与声像同时生效；MediaJournalConfig 新增 inputPan/systemPan/trackPans 并持久化非零项，对话框新增单轨麦克风/系统音频/多轨每设备声像输入；录音采集链路在增益或声像非零时用显式 2 声道 GainNode 升混，声像经 ChannelSplitter(2)→左右 GainNode→ChannelMerger(2)；测试接口 trackPanForTest、mergeAudioFilesForTest。0.6.287 波形缩放/选区：MediaWaveformView 支持 viewStart/viewEnd、最小跨度 0.02、1.25× 步进、滚轮锚点缩放、+/-/0/F/Esc/方向键/Home/End、Shift+拖动选区与通知回调、setProgress 缩放跟随、聚焦选区（8% 边距）、选区设为 A-B 循环；媒体页签工具栏新增缩小/放大/重置缩放/聚焦选区/选区→A-B/清除选区并同步禁用态；点击波形自动聚焦，媒体全局快捷键让位给波形按键（F 不再被全屏抢占）。另含 0.6.286 打点/逐轨增益及 0.6.284 声道降混与多轨合成、0.6.282 波形/语音增强、0.6.280 章节指引/自动章节、0.6.279 AI 章节、0.6.278 导出/搜索、0.6.277 标记模型。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / audio-recorder@2.3.5",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.327 已补齐 audio-recorder 2.3.5 剩余缺口：录音原始 PCM 直录 WAV（位深/声道/崩溃恢复）、实时转写窗口截屏与窗口选择、CLI 等价命令 help/info/convert/split/cleanup/transcribe/speakers、1024 桶/8 kHz 解码/LRU 64 波形缓存；未参考/简化：原始 PCM 直录仅麦克风单轨（摄像头/屏幕/多轨仍走 MediaRecorder），窗口截屏为下拉+刷新选择而非独立拾取模态，CLI 为插件公开方法/脚本入口而非独立 Node 可执行文件，仍无移动端专属 UI、多窗口 CLI、ChannelTab 节点编排。0.6.326 已补齐 audio-recorder 本地 whisper.cpp 转写引擎（二进制/模型/额外参数/超时设置、16k WAV 转换与临时文件转写、词典/高级偏置 prompt、免费费用、对话框本地设置区与快速口述本地选项）与实时转写面板（16k 采集、静音切句、本地 whisper-server 启动/探活/inference、幻听过滤与稳定/临时预览、重点/问题/待办标记、复制与插入笔记、命令/方法/测试钩子），以及 vault-explorer 属性画廊标题 word-break 设置；简化为本地 16 kHz 采集与静音切句流水线，未照搬上游完整波形/音频处理器细节；仍无 CLI cleanupFromCli/audioJobs/transcribe/speaker CLI、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形、录音原始 PCM 采集。0.6.325 已补齐 audio-recorder 的 note-backed 来源保存/重命名事件同步与路径迁移、录音自动分片与书签重定位、实时输入电平与已录大小，以及 better-manager 平台信息与描述显示切换；简化：Obsidian vault.modify/rename 事件改为本插件 syfe:note-saved / syfe:audio-profile-paths-moved 自定义事件，自动分片仅输出 16-bit WAV；仍无 live 实时转写/本地 whisper server/模型、CLI cleanupFromCli/audioJobs/transcribe/speaker CLI、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形、录音原始 PCM 采集。0.6.322 快速口述独立转写引擎（设置区、生效设置解析与界面文案）、转写对话框 More options 折叠与未就绪自动展开、无可见笔记时复制剪贴板兜底、note-backed profile 来源（转写词典/章节指引/快速口述润色档案读取/同步/失败回退与控件）；仍未参考/简化：录音仍走 MediaRecorder 原始流（WAV 位深覆盖工具链输出）、Mistral/DeepSeek 走 OpenAI 兼容端点、通用 profiles 仅这三类接入来源笔记、独立 ReleaseNotesModal 并入现有 Dialog；仍无 live 实时转写/本地 whisper server/模型、CLI cleanupFromCli/audioJobs/transcribe/speaker CLI、vault modify/rename 事件重映射、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形；参考后上游检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，无新提交/新功能/新版本（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。0.6.321 已补齐 audio-recorder 更新说明（What's new：内嵌最近 10 个版本、升级后自动弹出、首次只记录版本、设置开关与命令/方法入口、复制说明）、快速口述润色档案（独立 audio-quicknote.json 档案目录：名称+提示词、管理对话框新建/编辑/设为当前/两段确认删除/重名校验、旧 quickNoteRewrite 自动迁移、自定义整理提示词）、WAV 16/24/32 位浮点位深（通用 WAV 头/编码、转换/切分/合并/清理全链路传递位深、音频工具弹窗位深下拉）与 24 kbps 码率档位及分格式码率下限；仍未参考/简化：快速口述音频仍仅在内存转写不落盘、独立 ReleaseNotesModal 并入现有 Dialog 组件、录音采集仍走 MediaRecorder webm/ogg/mp4 原始流而非原始 PCM 实时编码（位深仅覆盖 WAV 工具链与清理输出）、Mistral 专用转写/LLM 仍通过 OpenAI 兼容端点、通用 profiles 仅实现快速口述润色档案一类、快速口述独立转写引擎设置行未单建（沿用现有转写引擎设置）；仍无 live 实时转写/本地 whisper server/模型、CLI cleanupFromCli/transcript/speaker CLI、vault modify/rename 事件重映射、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形。参考后上游检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937，无新提交/新功能/新版本（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）。0.6.320 已补齐 audio-recorder 笔记内转写行拆分/合并（当前可见可编辑 Markdown 页签、无损 JSON 同步重写与同批 md/txt、sidecar 名单）、转写行时间码解析/格式化、普通与英文划词右键菜单入口、音频文件信息（WAV 头优先+解码兜底）、音频系统诊断报告（能力/MIME/WAV/设备与系统声音标记/清理上限/版本/刷新复制）及媒体工具栏/文件树/设置入口；仍未参考/简化：笔记编辑复用当前可见可编辑 Markdown 页签而非独立编辑器（阅读模式跳过），无无损 JSON 时仅更新笔记并提示、不重写其它格式，独立 AudioFileInfoModal/SystemInfoModal 并入现有对话框，系统诊断入口并入媒体工具栏与设置页；上游 audio-recorder 其它未参考项沿用下方 0.6.319/0.6.318/0.6.317 列表（CLI cleanupFromCli/transcript/speaker CLI、live 实时转写与本地 whisper server/模型、WAV 24-bit/32-bit float 录制、通用 profiles note-backed 来源、What's new 发布说明对话框、快速口述独立转写引擎、独立 AudioProcessingModal/SpeakerRenameModal 壳、ProfileNoteStore vault modify/rename 事件重映射、移动端专属 UI、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形）。0.6.319 已补齐 audio-recorder 清理平台上限（桌面/移动字节、时长、解码样本）、RIFF/WAVE 元数据探测与解码后校验、分段暖机 DSP 与直接 16-bit WAV 写出、清理默认设置 UI（并入现有插件设置面板 media 分类）、参与者名单重命名/删除重选/上下移动、note-backed 来源笔记读取/同步/打开/清除、保留 frontmatter 与延续列表样式追加写回、来源读取失败保留缓存与写回失败降级；仍未参考/简化：参考独立音频清理设置页不单建（并入现有设置面板），独立 AudioProcessingModal 并入现有音频工具对话框，上游 CLI cleanupFromCli 的「删源必须有笔记嵌入」脚本保护与 CLI 入口未提供（UI 流程已有笔记嵌入保护与删源失败保留源），独立 SpeakerRenameModal 壳不单建（沿用现有转写对话框内联），ProfileNoteStore 的 vault modify/rename 事件监听与路径自动重映射未做（改为打开对话框/转写前刷新 + 手动从笔记读取 + 写回追加），通用 profiles 其他种类（词典/章节提示词/LLM 提示词等）仍保留现有独立配置字段，旧 cleanupAudioFile -clean.wav 保留兼容；上游 audio-recorder 其它未参考项沿用下方 0.6.318/0.6.317 列表（无本地 whisper 模型、多窗口 CLI、ChannelTab 节点编排、逐帧缓存波形、移动端专属 UI）。0.6.318 已补齐 audio-recorder 清理链与上游 NoteInserter.insertProcessedAudioEmbed（DSP 三阶段/声道降混/处理后 WAV 写盘/笔记嵌入替换或插入/删源失败保留源文件/文件树清理入口/对话框阶段控件与配置默认值）；仍未参考/简化：参考清理的最大字节、解码样本/时长平台上限保护未加，独立清理设置页改为配置字段+对话框默认值，上游 CLI cleanupFromCli 的「删源必须有笔记嵌入」脚本保护与 CLI 入口未提供（对话框沿用参考 UI 无此保护），独立 AudioProcessingModal 并入现有音频工具对话框，旧 cleanupAudioFile `-clean.wav` 保留兼容；上游 audio-recorder 其它未参考项沿用下方 0.6.317 列表（独立 SpeakerRenameModal、参与者 CLI、profiles 设置页删除/排序/note-backed sourcePath 等）。0.6.317 已补齐重转写自动复用侧车已存说话人名称（冲突名丢弃与标签变化保护）、失败片段恢复名称复用、参与者名单 profiles 解析/创建/编辑/追加记忆、转写带入激活名单与 profileId、侧车名单/参与者/来源刷新、对话框名单管理与警告；0.6.318 已补齐上游 NoteInserter.insertProcessedAudioEmbed（音频清理后将处理后音频嵌入/替换到笔记，fileActions.ts cleanup 回调）；0.6.317 时未参考：独立 SpeakerRenameModal（已并入现有转写对话框）、参与者 CLI、通用 profiles 设置页的删除/排序/note-backed sourcePath 等。注：0.6.316 所述「快速口述光标插入未实现」口径已更正，快速口述到笔记已在既有 media-recorder-dialog.ts 实现（插入当前可见 Markdown 页签），非本轮新增。0.6.316 已补齐说话人重命名/合并全链路、已输出转写文件（json/srt/vtt/txt/md）与带时间链接笔记同步回写、侧车说话人名单/历史（上限 10）与撤销、转写完成后记录名单、对话框应用/撤销/允许整篇改写/合并确认；简化为参考的独立 SpeakerRenameModal 改为现有转写对话框头部按钮与内联复选框。仍未实现/未参考：上游重转写时自动按侧车旧名应用到新转写（applyStoredSpeakerNames）、参与者档案记忆（participantProfileId/rememberNames）与 CLI、复刻上游 NoteInserter 音频嵌入替换（快速口述到笔记已在既有 media-recorder-dialog.ts 实现，见 0.6.317 更正）；合并后共享显示文本在输出中无法拆分（与上游一致）。0.6.315 已补齐转写输出去向（file/note/both/link 与无宿主 note→file 退化）、笔记内 Markdown 模板/时间戳链接/说话人/连续说话人合并/wikilink 转义、note 插入失败回退文件、link 目的地插入文件链接、译文在 note/both 随原文插入 ### 语言 小节、sidecar transcript.noteOutputs 按 path upsert 并保留既有段、对话框目的地/标题/模板设置与联动显示。简化/未参考：笔记插入复用本插件当前可见可编辑 Markdown 页签（阅读模式跳过），未实现上游 NoteInserter 音频嵌入替换与快速口述光标插入（0.6.316 仍未实现）；说话人重命名/合并、回写已插入笔记与重命名历史/撤销已在 0.6.316 补齐，重转写时按侧车旧名自动重命名（applyStoredSpeakerNames）与参与者档案记忆/CLI 仍未实现；统一使用默认对话模型与提示词单组字段等沿用 0.6.314 简化；无本地 whisper 模型、多窗口 CLI、ChannelTab 节点编排、逐帧解码缓存波形、移动端专属能力。0.6.314 已补齐转写 LLM 后处理（cleanup/summary/custom/translate 默认提示词与词典/语言追加、翻译编号行协议、输出上限 40% 分块、缺失段重试一次/保留原文、译文另存语言标记文件且原转写不变、cleanup/custom 仅 Markdown/TXT/JSON、费用估算与会话累计、侧车 transcript.fileOutputs/provenance 记录并保留既有段）。简化/未参考：统一使用默认对话模型（未引入上游独立 LLM provider/prompt profile 选择与 profile 目录，提示词用单组文本字段覆盖）；翻译未照搬上游全部边界策略（块失败继续、缺失重试一次后保留原文）；译文在 0.6.314 仅另存同目录文件；0.6.315 起 destination=note/both 时随原文一起插入笔记，文件目的地仍另存；输出记录在 0.6.314 仅 transcript.fileOutputs/provenance；noteOutputs 与笔记侧写入记录已在 0.6.315 补齐，重命名历史仍未实现；无本地 whisper 模型。0.6.313 已补齐自定义词典偏置（Whisper 224 token 提示窗口、Deepgram Nova-3 keyterm 100 条/500 token、旧模型 keywords 100 条、Deepgram Whisper 不支持提示、Gemini 指令上下文）、两遍上下文偏置（默认对话模型提取+偏置句、Deepgram keyterm 通道、长度保护 0.5–1 默认 0.8、语言保护、第二遍不完整/失败/过短/语言变化保留第一遍、词典词条追加第二遍）、费用估算与会话累计（OpenAI/Deepgram/Gemini 与常用 LLM 单价、供应商用量优先/时长回退、分步估算与未定价提示、shared tracker 实际/估算/未定价计数、对话框估算/会话显示与开关）。简化/未参考：上下文代理压缩为提取+偏置句两次 LLM 调用（非上游六代理流水线，统一用默认对话模型而非独立 context agent 模型配置）；上下文/词典注入按本插件三引擎适配（未照搬 Gemini 多轮 context bias 精确结构、Deepgram 网络分块等 provider 高级参数）；分片转写费用按总时长估算（未聚合每片供应商 usage）；未实现本地 whisper 免费模型项（本插件无本地 whisper），完整输出记录/字幕翻译/后处理任务（cleanup/translate/custom）与转录输出记录文件已在 0.6.314 补齐；0.6.312 已补齐首次分片转写（超过可配置 chunkMb 的音频解码为 16kHz 单声道 WAV 等长分片逐片上传、单片失败保留成功片段、md 缺失片段警告、首次转写把失败分片写入参考格式 sidecar.failedParts 并可由 retryFailedAudioParts 重试）；简化/未照搬：分片阈值统一由插件 chunkMb（1–24MB）而非 provider 25MB/2GB 上限与原始容器直传判断，不套用 Gemini 15 分钟整秒上限，未实现费用估算/两遍转写/完整输出记录与高级转写器选项。0.6.311 已补齐失败片段分段重试（读取 sidecar.failedParts 中有有效起止秒的区间，Web Audio 截取后复用现有转写引擎并把分段偏移拼回同名 JSON 转写，更新/保留/移除 sidecar.failedParts 且保留原 audio 字段；简化：0.6.311 时本插件转写仍整文件上传，多段上传规划与首次转写失败片段写盘管线已在 0.6.312 补齐；不累计引擎费用/成本，重试阶段不重写 md 警告（初次分片转写已在 0.6.312 md 输出补警告）；只重写 JSON 转写，不同步同前缀字幕/纯文本）；0.6.310 已补齐转写队列（对照 TranscriptionQueue/QueueRunner/QueueCoordinator/TranscriptionQueueModal，持久化为插件数据 audio-transcribe-queue.json 而非独立队列文件路径；未显示付费引擎费用估算；插件启动/重开不自动开始恢复队列，由用户点击开始/继续；stop/卸载等待在途单条完成而非中止请求；队列转写不自动触发 AI 章节或 LLM 摘要覆盖，沿用转写设置；失败片段分段重试已在 0.6.311 补齐）；0.6.309 已补齐录音面板主体（以弹窗承载，不复制 Obsidian sidebar ItemView；多条录音下拉、只读摘要、参与者/说话人折叠、损坏侧车只读告警、自动轮询；转写文档用同名 5 种格式并行快速探测，不复制 90 路顺序候选探测；面板内直接录音/停止 toggle 改为打开现有媒体录制弹窗；时长读取整文件 Blob metadata 属宿主简化）；未参考：多窗口 CLI、上游 ChannelTab 可视化/自定义处理节点编排（本插件以 global/voice/raw 档位、声道模式与静音声道检测落地处理链，已实现逐轨平衡法 pan 与增益）；逐帧解码缓存波形（本插件 512 桶峰值+视图缩放/选区）；离线 whisper.cpp；移动端专属能力；0.6.308 已补齐 WAV 之外离线转码格式（MP3/FLAC/WebM/OGG/M4A/MP4/AAC，Mediabunny + WebCodecs，含能力探测/码率/声道降混/进度；参考独立转换弹窗的删除源文件与链接改写未照搬，并入现有音频工具卡片）；0.6.307 已补齐原未参考的录音同目录 sidecar（<录音>.markers.json v2 标记镜像/导入与保留段）与播放位置记忆（仍以 media-marks.json 为主存储并镜像 sidecar）。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，audio-recorder 仍 2.3.5）",
    },
    jupyter: {
        status: "included",
        note: "0.6.337 对照参考 modules/jupyter（0.1.0）按功能补齐 Jupyter 内置 Python 环境发现/切换/解释器覆盖与 Notebook 代码自动换行（src/utils/kernel/python-envs.ts、src/utils/kernel/legacy-python.ts、src/types.ts、src/tabs/notebook-tab.ts、src/index.ts）：discoverPythonEnvs 扫描 conda（CONDA_PREFIX、~/.conda/environments.txt、CONDA_EXE 根目录、Anaconda/Miniconda/Miniforge/Mambaforge 常见安装位置及 envs/*）、venv（VIRTUAL_ENV、~/.virtualenvs/*、~/.venvs/*）和系统 Python（Windows PATH python/python3、py -3、Python310-313 Program Files/LocalAppData；Unix python3/python、/usr/bin/python3、/usr/local/bin/python3），按解释器路径去重并给出 id/name/cmd/args/kind/rootDir；configureBuiltinPython 持久化 localStorage syfe-builtin-python-prefs-v1 并按选中环境（仍存在）> 自定义解释器路径 > 自动探测解析，normalizePythonPathInput 去首尾空白与成对引号；spawnEnvFor 大小写不敏感合并 PATH/Path，conda 前置 root/Library/bin/Scripts/bin 注入 CONDA_PREFIX，venv 前置 Scripts/bin 注入 VIRTUAL_ENV，统一设置 PYTHONIOENCODING=utf-8/MPLBACKEND=Agg；legacy-python resolvePythonInterpreter 优先自定义覆盖，doStart 子进程环境接入 spawnEnvFor；EditorConfig 新增 notebookWrap 默认 true，notebook-tab 代码 Monaco 阅读/编辑与原始 JSON 编辑器 wordWrap 均读该配置；设置页 jupyter 新增内置 Python 环境下拉、自定义解释器路径输入、重新扫描按钮、Notebook 代码自动换行开关，环境/路径/保存变化时销毁旧内置内核并持久化，新增 builtinPythonEnvHelpersForTest。参考完成 2026-12-21 16:40，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T16:40",
        referencedFeatures: "Python 环境发现：conda/venv/系统 Python 多来源扫描与解释器路径去重、环境名称/类型/根目录；内置 Python 配置：localStorage 持久化、选中环境 > 自定义解释器覆盖 > 自动探测优先级、路径去引号归一、失效环境回退；子进程环境：PATH/Path 合并、conda/venv 前置与 CONDA_PREFIX/VIRTUAL_ENV、PYTHONIOENCODING/MPLBACKEND；LegacyPythonKernel 解释器覆盖与 spawn 环境接线；Notebook 代码自动换行配置默认值与 Monaco 阅读/编辑/原始 JSON wordWrap 生效；设置页四控件与环境切换销毁内核/提示/同步；实测 20 项单元断言、7 步 UI 交互、真实 Notebook 在 Anaconda conda 环境输出 PYENV/PREFIX/MPL=Agg、换行关闭 6 行→开启 7 行折行、磁盘配置持久化。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/jupyter（manifest 0.1.0）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "沿用目标内置 Python 解释器与既有 Jupyter/内核管理，不引入 Obsidian 插件宿主 API；自定义解释器为路径覆盖而非任意 kernelspec 注册；Notebook 换行开关并入现有设置页与配置而非独立设置视图；未新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/jupyter 仍 0.1.0）",
    },
    "hover-editor": {
        status: "included",
        note: "0.6.336 对照参考 modules/hover-editor（0.11.31）按功能补齐 Hover Editor 高级设置与窗口行为（src/editor/cm6-hover-editor.ts、src/editor/cm6-live-markdown.ts、src/editor/cm6-render.ts、src/tabs/markdown-tab.ts、src/types.ts、src/index.ts、src/i18n/zh_CN.json、src/i18n/en_US.json、src/styles/obsidian-features.scss）：新增 hoverEditorTriggerDelay/CloseDelay/AutoPin/InitialWidth/InitialHeight/AutoFocus/RollDown/TriggerEmbeds/TriggerHeadings/TriggerBlocks/TriggerFootnotes/ImageZoom 默认配置与设置页控件/加载保存/归一化；支持 0.3s 触发与 0.6s 延迟收起、autoPin always/onMove（拖动或缩放后自动固定）、初始宽高 px/vw/vh/%/rem/em 解析、打开自动聚焦（且自动聚焦自身不阻止移出自动收起）、最小化向下收起（is-rolled-down）与还原原位置、图片按住放大/松开还原、按 embeds/标题/块引用/脚注开关过滤触发（live 图片 widget 由 imageHoverAnnotator 写入 data-hover-src，cm6-render 行内图片 widget 同步写入）；新增命令「悬浮编辑：在新悬浮窗中打开当前笔记」（hoverOpenCurrentFileInNewPopover）与 hoverEditorHelpersForTest。参考完成 2026-12-21 16:00，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T16:00",
        referencedFeatures: "Hover Editor 设置：triggerDelay/closeDelay 延迟、autoPin(onMove/always)、initialWidth/initialHeight、autoFocus、rollDown、triggerEmbeds/triggerHeadings/triggerBlocks/triggerFootnotes、imageZoom；行为：悬停打开/移出/失焦自动关闭、拖动/缩放自动固定、向下收起与还原原位置、按住图片放大松开还原、embeds/标题/块/脚注触发过滤、命令别名 open-current-file-in-new-popover；测试钩子 normalizeHoverEditorSettings/readHoverEditorSettings/resolveHoverCssDimension/DEFAULT_HOVER_EDITOR_SETTINGS。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / hover-editor@0.11.31",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "不引入 Obsidian WorkspaceLeaf/插件宿主 API，继续复用现有思源悬浮窗/页签宿主（snap/dock/minimize/restore/bounce/resize/drag/图片预览）；未逐项照搬 Obsidian 完整设置页与全部内部布局行为。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，hover-editor 仍 0.11.31）",
    },
    "meta-bind": {
        status: "included",
        note: "0.6.375 对照参考 modules/meta-bind（1.5.1）按功能补齐 JS 视图与运行设置（src/utils/meta-bind.ts、src/editor/cm6-metabind.ts、src/components/meta-bind-dialog.ts、src/editor/cm6-markdown.ts、src/tabs/markdown-tab.ts、src/index.ts、src/index.scss）：新增 meta-bind-js-view 代码块与内联 JS_VIEW[...] 解析/渲染，支持 {bindTarget} as name 多绑定、save to {bindTarget} 自动写回返回值、hidden、return/单表达式/await、绑定变量与 bound 注入、write/getMetadata/setMetadata/open/showMessage/filePath、{html}/{text}/Node/对象渲染与声明/运行错误提示；新增 MetaBindRuntimeSettings（enableJs 默认关、viewFieldDisplayNullAsEmpty 默认关、excludedFolders 默认 templates）及设置弹窗持久化与即时刷新；阅读态 createCm6MarkdownEditor 补传 plugin 使设置实时生效；formatMetaBindDisplay 支持空值显示为空选项。参考完成 2026-12-22 09:31，任务类型：功能补齐/功能迁移。\n0.6.374 对照参考 modules/meta-bind（1.5.1）按功能补齐绑定存储目标（src/utils/meta-bind.ts、src/editor/cm6-metabind.ts、src/components/meta-bind-dialog.ts、src/editor/cm6-markdown.ts、src/tabs/markdown-tab.ts、src/index.ts）：新增 parseMetaBindTarget 解析 frontmatter^/memory^file#key/globalMemory^key/scope^key，新增按文件与全局会话内存存储与 getMetaBindTargetValue/setMetaBindMemoryTarget，内联 INPUT/VIEW、表单、按钮 updateMetadata、JS setMetadata 全链路支持内存目标，syfe:metabind-refresh 跨页签刷新；阅读态事务过滤器放行带 metaBindWriteAnnotation 的 Meta Bind 写入并同步 model 落盘；scope^ 在编辑器内显式警告。参考完成 2026-12-22 08:56，任务类型：功能补齐/功能迁移。\n0.6.336 对照参考 modules/meta-bind（1.5.1）按功能补齐 VIEW 模板/类型/选项与求值（src/utils/meta-bind.ts、src/editor/cm6-metabind.ts、src/editor/cm6-markdown.ts、src/components/meta-bind-dialog.ts、src/index.scss）：parseMetaBindDisplays 支持多 {key} 模板、text(...)/math/link/image/invalid 类型与 renderMarkdown/hidden/class(...) 选项，保留旧式 VIEW[{key}][标签] 与无标签 VIEW[{key}]；新增 extractMetaBindTemplateKeys、interpolateMetaBindTemplate、无 eval 安全算术 evaluateMetaBindMath（+ - * / % ^、括号、pi/e、sqrt/round(精度)/floor/ceil/abs/min/max/pow/log(底数)/ln/sin/cos/tan）与 formatMetaBindDisplay；CM6 widget 支持 math/link/image/隐藏/安全内联 Markdown 视图与 resolveImageSrc 图片解析；元数据只读展示列表复用格式化结果；新增样式与 metaBindViewHelpersForTest。参考完成 2026-12-21 16:00，任务类型：功能补齐/功能迁移。\n0.6.287 对照 my obsidian modules/meta-bind 补齐 meta-bind-embed 嵌入块（src/editor/cm6-metabind.ts、src/index.scss）：支持内部 wikilink 单链接解析、别名/#/^ 清理、相对当前文件与 /data 根查找、.md/.markdown 补全、最多 8 层递归展开、只读卡片头部「meta-bind-embed · [[target]]」与「打开」按钮；空内容→空卡片，非单链接/非内部链接/目标未创建/超过递归深度分别给出上游一致错误文案；沿用既有 INPUT/VIEW/按钮能力。参考完成 2026-12-20 19:51，任务类型：功能补齐/功能迁移；未参考/简化：Obsidian 设置页、复杂 JS 表达式引擎与完整按钮/嵌入视图生态；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53、meta-bind 仍 1.5.1）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T09:31",
        referencedFeatures: "0.6.375 JS 视图与运行设置：meta-bind-js-view 代码块/内联 JS_VIEW[...] 解析，多绑定、save to 自动写回、hidden、return/单表达式/await 执行、bound 与绑定变量注入、write/getMetadata/setMetadata/open/showMessage/filePath、{html}/{text}/Node/对象渲染、声明/运行错误/禁用提示；MetaBindRuntimeSettings 与设置弹窗（enableJs / viewFieldDisplayNullAsEmpty / excludedFolders）+ syfe:metabind-refresh 即时刷新；阅读态 plugin 传入修复；VIEW 空值显示为空。\n0.6.374 绑定存储目标：frontmatter^key、memory^file#key（按文件会话内存）、globalMemory^key（全局会话内存）、scope^key（按钮动作上下文）；parseMetaBindTarget/getMetaBindTargetValue/setMetaBindMemoryTarget/resetMetaBindMemoryStore/getMetaBindMemorySnapshot；内联 INPUT/VIEW、表单保存、按钮 updateMetadata、JS setMetadata 与跨页签刷新；阅读态 Meta Bind 写回与落盘。\n0.6.336 VIEW 模板/类型/选项：多 {key} 模板、text/math/link/image/invalid 视图、renderMarkdown/hidden/class(...) 选项、安全算术求值与 math 数值格式、link URL/mailto/siyuan/wiki/markdown 解析、image 相对/绝对路径、CM6 math/link/image/隐藏/安全内联 Markdown 渲染、元数据只读展示复用格式化结果；meta-bind-embed 围栏代码块渲染：首遍围栏扫描收集 embed 定义，第二遍生成 embed-block 项并以块级 Decoration.replace 渲染只读卡片；parseMetaBindEmbedContent 按行 trim 过滤；空内容渲染空；>1 行报「Embed may only contain one link」；非内部 wikilink 报「<line> is not an internal link」；目标未创建报「\"target\" is not created yet」；最大递归 8 层，超过报「Max embed depth exceeded」；支持 [[target|alias]] 与 #/^ 清理；候选路径覆盖当前文件目录、/data 根及 .md/.markdown；卡片头部显示「meta-bind-embed · [[target]]」与「打开」按钮（callMetaBindHost open）；dataset 暴露 mbEmbed/mbEmbedState(loading|error|empty|ready)/mbEmbedTarget/mbEmbedPath。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / meta-bind@1.5.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.375 已补齐 JS 视图（meta-bind-js-view / JS_VIEW）、save to 自动写回与 enableJs / viewFieldDisplayNullAsEmpty / excludedFolders 设置；未引入 Obsidian 依赖的 JS Engine 插件宿主与 window 级 Obsidian API/container 生命周期，JS 视图通过本地 Function 环境提供 Meta Bind 常用 helper；未照搬 Obsidian 完整设置页/社区主题生态与其余无关插件。scope^ 仍仅在按钮动作上下文有效，编辑器内不改写。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，meta-bind 仍 1.5.1）",
    },
    "lmath": {
        status: "included",
        note: "0.6.376 对照参考 modules/lmath（2.0.1）按功能补齐运行设置与交互（src/utils/lmath-settings.ts、src/components/lmath-settings-dialog.ts、src/editor/cm6-lmath.ts、src/editor/cm6-markdown.ts、src/types.ts、src/index.ts、src/i18n/zh_CN.json、src/i18n/en_US.json、src/index.scss；参考完成 2026-12-22 10:10，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 lmathAutoSolve/lmathShowNotablePoints/lmathAutoFrame/lmathSnapAngles/lmathAngleUnit/lmathLanguage 配置与设置弹窗（填入默认值、保存并派发 syfe:lmath-refresh、五语言字典 zh/en/es/pt/de）；solveEquationForY 数值采样自动解出圆/椭圆/抛物线/线性方程及方程组显式 y 分支，显著点标签/角度单位/方程组解文本随设置切换；PlotRenderer 自动取景，TrigRenderer 单位圆指针拖动与 15° 吸附（容差 6°）实时图例更新；修复隐藏/后台桌面 ResizeObserver 延迟导致画布宽高为 1 时无法自动取景/拖动（50ms 重试）。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：四图块 hasLayout=true、y=x²-2 自动取景 cy=48/scale=4、单位圆 411×320、50°→45° 吸附 53° 不吸附并复位 30°、自动解出分支与方程组解 (-1.732,3)/(1.732,3)；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/配置/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T10:10",
        referencedFeatures: "0.6.376 LMath 运行设置与交互：autoSolve（隐式方程自动解出 y 分支/方程组）、showNotablePoints（显著点/极值标签显示开关）、autoFrame（有限曲线自动取景）、snapAngles（15° 吸附容差 6°）、angleUnit（degrees/radians）、language（zh/en/es/pt/de）；设置弹窗保存/填入默认/即时刷新与五语言文本；单位圆指针拖动实时图例；后台窗口画布重试。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / lmath@2.0.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "LMath 未引入完整符号 CAS、独立交互面板与全部上游设置项；复用既有六类图块、符号导数/积分与数值求交，默认保留目标既有显示；未新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，lmath 仍 2.0.1）",
    },
    "latex-delimiter-renderer": {
        status: "included",
        note: "0.6.378 对照参考 modules/latex-delimiter-renderer（1.0.4）按功能补齐 LaTeX 括号定界公式渲染（src/utils/latex-delimiters.ts、src/editor/cm6-latex-delimiters.ts、src/editor/cm6-live-markdown.ts、src/editor/cm6-render.ts、src/editor/cm6-markdown.ts、src/editor/myst.ts、src/index.ts、src/index.scss；参考完成 2026-12-22 11:16，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：findMathDelimiters 支持 \\(...\\) 行内与 \\[...\\] 展示公式、奇数反斜杠转义/空公式/跨行行内跳过；convertForObsidianRender 保留围栏与行内代码并把分隔符转 $/$$；stripMarkdownEscapes/stripEmphasis/visibleForm/locateVisible/sectionTextOf 阅读辅助；单一 CM6 实时预览/阅读栈渲染同行与整行/跨行 \\[...\\] 块、行内码/围栏/转义保持字面量、选区触摸还原源码、点击公式将光标送进分隔符后、表格（编辑态与阅读态静态表格）内嵌公式、公式强调溢出中和；MyST 正文渲染前应用转换；公开 window.__syfeLatexDelimiterRenderer 与 app[\"latex-delimiter-renderer\"]。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：实时预览 7 个 KaTeX（行内 1、展示 3、编辑态表格 3）、0 错误，行内码/转义/围栏字面量保留，点击行内公式选区=33 且恢复源码，表格聚焦恢复 data-raw 失焦恢复 KaTeX；阅读态同样 7 个 KaTeX（含静态表格 3 格）、只读点击不改选区；convertForObsidianRender 转换结果与 13 项纯逻辑断言通过；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/测试配置/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T11:16",
        referencedFeatures: "0.6.378 LaTeX 括号定界渲染：\\(...\\) 行内公式与 \\[...\\] 展示/块公式、代码区与转义排除、选区/点击源码揭示、表格单元格公式、公式强调溢出中和、阅读态渲染辅助函数、convertForObsidianRender 静态渲染转换与公开 API、MyST 正文公式转换。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / latex-delimiter-renderer@1.0.4",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.378 未照搬 Obsidian Reading View DOM 漂移补丁、Obsidian 命令/设置页外壳；统一由目标单一 CM6 实时预览/阅读栈实现；不新增模块目录或独立插件，不编辑 .sy。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，latex-delimiter-renderer 仍 1.0.4）",
    },
    "omnisearch": {
        status: "included",
        note: "0.6.376 对照参考 modules/omnisearch（1.31.0，src/search/query.ts）按功能补齐 Quick Switcher 查询语法（src/utils/omnisearch-query.ts、src/tabs/start-tab.ts、src/utils/search-tips.ts；参考完成 2026-12-22 10:10，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：parseOmnisearchQuery 支持单/双引号短语、-词/-短语排除、ext:/path: 与 -ext:/-path:、裸 .ext/-.ext；matchOmnisearchQuery 按 ext/path/exclude/phrase/text 过滤评分并返回别名/精确命中；Quick switcher 引擎下 path:/ext: 优先于 key:value 属性查询；提示栏输出语法摘要，搜索提示补充短语/排除/ext/path 语法。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：“project plan”命中 7 项含别名、project -draft 排除 Draft、-短语排除 Project Plan Old、path:notes 返回 notes 下 3 项、-path:archive 返回 2 项、ext:md 返回 6 项、.jpg 返回 1 项、-ext:md 仅 Project Plan Cover.jpg 相关、Project Plan Alias 命中 Alias Note.md 且显示别名提示；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/配置/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T10:10",
        referencedFeatures: "0.6.376 Omnisearch Quick Switcher 查询语法：引号短语（单/双引号）、排除词/短语、ext:/path: 与 -ext:/-path: 过滤、裸 .扩展名与 -.扩展名、路径/别名匹配评分、提示栏语法摘要与搜索提示说明；Quick switcher 引擎下 path:/ext: 优先于属性 key:value 模式。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / omnisearch@1.31.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.376 仅将参考 Query 解析语法与过滤语义并入现有 Quick switcher / 起始页搜索；未引入 Omnisearch 本地 HTTP 搜索服务、外部端口、Obsidian 独立搜索模态与第三方索引器桥接（既有全文/向量/图片索引搜索继续沿用）；未新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，omnisearch 仍 1.31.0）",
    },
    "dataview": {
        status: "included",
        note: "0.6.376 对照参考 modules/dataview（0.5.68，src/settings.ts、src/main.ts）按功能补齐运行设置与 CM6 行为（src/utils/dataview-settings.ts、src/components/dataview-settings-dialog.ts、src/editor/cm6-dataview.ts、src/editor/cm6-markdown.ts、src/types.ts、src/index.ts、src/i18n/zh_CN.json、src/i18n/en_US.json、src/index.scss；参考完成 2026-12-22 10:10，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 enableDataviewJs/enableInlineDataview/enableInlineDataviewJs/inlineQueryPrefix/inlineJsQueryPrefix/dataviewJsKeyword（禁止 dataview）/renderNullAs/showResultCount/refreshEnabled/refreshInterval（500–60000）配置与设置弹窗（保留目标默认 JS/内联 JS 开启、自动刷新关闭）；动态围栏关键字、自定义内联前缀、空值格式化、脚注开关、禁用 JS 提示；刷新监听器定时/事件递增 widget 代数强制重建 DOM 并重新求值内联 JS。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：默认内联 DQL 返回文件名、内联 JS 3、空值 -、表脚注与 dataviewjs 块执行；关闭 JS/内联后显示禁用提示与源码、空值 N/A 且无脚注；自定义 dv=/js= 前缀与 dvjs 围栏生效；保留字 dataview 归一化 dataviewjs、间隔 100 归一化 500；刷新间隔 700ms 时 Date.now() 内联结果连续递增；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/配置/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T10:10",
        referencedFeatures: "0.6.376 Dataview 运行设置与 CM6 行为：enableDataviewJs、enableInlineDataview、enableInlineDataviewJs、inlineQueryPrefix、inlineJsQueryPrefix、dataviewJsKeyword（禁用保留字 dataview 回退 dataviewjs）、renderNullAs、showResultCount、refreshEnabled、refreshInterval 归一化（500–60000）；动态围栏/内联前缀扫描、禁用提示、空值与脚注显示、定时/事件刷新重新求值。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / dataview@0.5.68",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.376 运行设置沿用思源兼容默认（JS/内联 JS 开启、自动刷新关闭），复用现有轻量 DQL/DataviewJS 运行时（非 Obsidian Dataview 完整插件与索引实现）；未照搬 Obsidian 设置页外观/宿主 API，DataviewJS 仍受现有安全策略约束；未新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，dataview 仍 0.5.68）",
    },
    "tag-pages": {
        status: "included",
        note: "0.6.349 对照参考 modules/tag-pages 按功能补齐重命名语义与迁移（src/utils/siyuan-tags.ts、src/components/native-tag-center-dialog.ts；参考完成 2026-12-21 22:46，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：renameNativeTagDetailed 读取 getBlockKramdown 原文（stripKramdownBlockIAL）替换，新增 maskNonTagRegions/replaceNativeTagTokens 跳过围栏代码块、行内代码、HTML 注释、链接目标与块引用标题，容器块只更新叶子正文块，修复关闭含子标签时误改子标签；迁移旧标签页文档标题（含子标签页、冲突跳过）；migrateTagMetaKeys 迁移标签颜色/分组/分组规则（目标已有优先）；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）正文/子标签/列表/引用/表格标签改写、行内代码/链接/围栏代码保持、标签页标题与 meta/规则迁移通过；tsc --noEmit 与四套 production 构建通过；测试夹具/临时脚本/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.287 对照 my obsidian modules/tag-pages 补齐独立命令入口（src/components/native-tag-center-dialog.ts、src/index.ts、中英文 i18n）：标签页：打开标签页、重命名或合并标签、快速给笔记打标签、为标签新建页面；复用既有标签页同步/创建、重命名（可选含子标签）、快速打标签与新建标签笔记能力并接到插件命令面板与文件树刷新。参考完成 2026-12-20 19:51，任务类型：功能补齐/功能迁移；未参考/简化：Obsidian 专属视图容器/命令快捷键壳与逐项 UI 外观，改由思源命令、弹窗和现有标签页签承载；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53，tag-pages 无独立版本清单）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T22:46",
        referencedFeatures: "0.6.349 重命名语义：仅替换代码外标签、跳过行内代码/围栏代码/HTML 注释/链接目标/块引用标题、kramdown 原文替换保留 Markdown 结构、容器块只改写叶子正文、关闭含子标签不误改子标签、旧标签页标题迁移（含子标签页冲突跳过）、标签颜色/分组/分组规则迁移；0.6.287 tag-pages 独立命令：tagPagesOpenPage/tagPagesRename/tagPagesQuickTag/tagPagesCreatePage，复用标签页同步/创建、重命名合并、快速打标签与新建带标签笔记。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / tag-pages（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 专属视图容器、命令快捷键壳与逐项 UI 外观未照搬；思源原生标签为 #标签#，正文改由 kramdown 原文替换并跳过思源容器块（文档/列表/列表项/引用/超级块），不解析 .sy 原生文档；标签中心/弹窗承载 UI；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，tag-pages 无独立版本清单）",
    },
    "smart-connections": {
        status: "included",
        note: "0.6.287 对照 my obsidian modules/smart-connections 补齐相关笔记本地语义向量混合排序（src/utils/related-notes.ts、src/components/related-notes-dialog.ts）：复用现有本地向量特征哈希（buildVectorCorpus/vectorQueryHits），在 TF-IDF 词面相似度上叠加余弦相似度权重（semanticScore*12），无词面重合但语义命中也可召回；相关笔记弹窗新增「语义混合排序」开关、状态显示「语义混合」与逐条「语义 0.xxx」，不联网、不下载模型。参考完成 2026-12-20 19:51，任务类型：功能补齐/功能迁移；未参考/简化：上游本地/远程 embedding 模型与向量数据库、Smart Chat/连接视图/图谱等宿主能力，改以本地特征哈希混合排序和现有相关笔记/AI/知识图谱能力承接；参考后上游新提交/新功能/新版本：无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；obsidian-my-obsidian 仍 0.2.53、smart-connections 仍 3.0.80）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-20T19:51",
        referencedFeatures: "RelatedNoteHit 新增 semanticScore；相关笔记缓存附带 VectorCorpus（标题+正文），缓存失效时一并清理；findRelatedNotes/searchRelatedNotesByQuery 新增 semantic 选项（默认 false），开启时用 vectorQueryHits 取 top max(limit*12,120) 余弦分数并叠加 semanticScore*12 排序，无共同词但语义命中可入结果；弹窗新增语义混合 checkbox、提示与状态/行 meta 标注语义分数，切换即重跑，支持 force/refresh。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / smart-connections@3.0.80",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "上游本地/远程 embedding 模型与外部向量数据库、Smart Chat、连接视图/图谱等 Obsidian 宿主能力；本插件以本地特征哈希向量混合排序、现有相关笔记与 AI/知识图谱能力替代，不联网、不下模型。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，smart-connections 仍 3.0.80）",
    },
    "save-control": {
        status: "included",
        note: "0.6.262 补齐版本控制逐文件设置（保留版本数、定时快照间隔、自动快照单独保留数、关闭页签快照、历史默认分组，可一键清除恢复继承）、全局自动快照单独保留条数、15 秒心跳按逐文件/全局间隔触发自动快照、文件/文件夹重命名移动时迁移版本历史与逐文件设置、删除时清理对应历史与设置（version-control/file-versions.ts、version-autosave.ts、version-ui.ts、components/file-tree.ts）；0.6.281 补齐保存状态栏指示器与未保存文件列表：底部状态栏保存状态圆点（已保存绿 #32cd32 / 待保存蓝 #00bfff，悬停最多列出 5 个未保存文件名并折叠其余，点击打开弹窗）、未保存文件列表弹窗（逐条立即保存〔优先调用已打开页签 save 同步实时编辑面，否则 saveModel〕与放弃更改〔discardModelChanges 还原上次落盘内容并刷新 Markdown/代码页签〕，动作后重绘并联动状态栏）、设置项（状态栏保存状态开关、已保存/待保存颜色、图标大小 8–48px 默认 16，保存后立即生效）、model-manager 未保存集合变更事件与 listDirtyModelPaths / discardModelChanges；0.6.284 补齐写盘自动版本（参考 modules/save-control/src/autoVersion.ts）：新增 version-control/version-on-write.ts，writeFile 成功返回后按文件串行排队记一条「写盘」版本（kind=write），首次写盘前若该文件尚无任何历史且磁盘基线不同则补记「写盘前」版本（kind=write-pre）；文件打开/保存前取样 or writeFile 写盘前读取磁盘旧内容作为基线，写盘成功后推进基线；写盘失败不记录、超过 2MB 跳过、自身产物与 .siyuan/.obsidian 配置跳过、同内容去重、suppressNextVersionOnWrite 15 秒抑制窗口；新增全局设置 versionOnWriteEnabled（默认开，关闭后回退旧「保存前」逻辑）与 versionMaxOnWriteVersions（1–50 默认 10，「写盘」与「写盘前」各自单独裁剪，仍受 keepCount 总保留数约束）；新设置页与旧设置页双接线、历史类型标签「写盘」「写盘前」、测试接口 writeFileForTest/flushVersionWriteQueueForTest/resetVersionWriteStateForTest；0.6.305 补齐通用文本页签自动保存队列与会话基线回滚（参考 modules/save-control/src/autosave/PendingSaveQueue.ts、EditActivityTracker.ts、externalScheduler.ts）：新增 editor/pending-save-queue.ts，逐路径编辑停顿防抖（重复编辑重置计时、失败/并发跳过自动重排、关闭自动保存取消计时），覆盖 Markdown（实时预览/源码）与代码/文本页签（优先调用已打开页签 save(silent,{autosave:true}) 同步 live 编辑面，否则 saveModel）；model-manager 新增逐路径脏变化事件 onDidChangeDirtyPath（重复标脏也通知）、会话基线 sessionBaselines（首次标脏捕获，自动保存不清除，显式保存/放弃更改消费）、discardModelChanges 改为异步并连同磁盘上已自动保存内容回滚回会话基线、Markdown/代码页签关闭确认「放弃」走基线回滚、写盘保留原始行尾（CRLF/LF）、重载/释放清理基线；设置项扩展 10 秒档并改名「文本页签自动保存」；新增测试钩子 getPendingSaveQueueForTest/flushPendingSavesForTest/resetPendingSaveQueueForTest/getSessionBaselineForTest/getOriginalEolForTest/revertModelToBaselineForTest；最近参考完成 2026-12-21 03:16，任务类型：功能补齐/功能迁移，参考时上游版本与提交 obsidian-my-obsidian@0.2.53 / 49c6f4bd3（save-control@0.1.0）；未参考/简化：WorkspaceLayoutSaveController 工作区布局退出延迟保存（思源布局由宿主管理）、逐标签外置视图 isDirty 探针轮询（本插件用 model-manager 事件 + 500ms 状态栏轮询）、逐文件设置宿主设置页表单（0.6.262 已并入历史版本弹窗与库外 JSON）、库外文件独立自动保存控制器（由通用队列统一覆盖）；参考后上游新提交/新功能/新版本：无（HEAD 仍为 49c6f4bd3、0.2.53、save-control 仍 0.1.0）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T03:16",
        referencedFeatures: "写盘自动版本：writeFile 成功钩子 queueVersionOnWrite 按文件串行记录「写盘」；首次写盘且无历史时补记写盘前磁盘基线「写盘前」并推进基线；写盘失败不记录；>2MB 与插件自身产物/配置跳过；同内容去重；suppressNextVersionOnWrite 抑制窗口；versionOnWriteEnabled 开关（关闭回退保存前记录）；versionMaxOnWriteVersions 1–50 默认 10，「写盘」「写盘前」各自独立裁剪；设置页/旧设置页双接线与历史类型标签；测试接口。0.6.305 通用自动保存队列：PendingSaveQueue/EditActivityTracker/externalScheduler 语义的编辑停顿防抖、重复编辑重置计时、自动保存保留会话基线、显式保存/放弃更改消费基线、放弃回滚磁盘已自动保存内容；覆盖 Markdown 实时预览/源码与代码文本页签；原始行尾 CRLF/LF 保留；关闭未保存页签放弃与未保存列表放弃统一走基线回滚；测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / save-control@0.1.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "WorkspaceLayoutSaveController 工作区布局退出延迟保存（思源布局由宿主管理）；逐标签外置视图 isDirty 探针轮询（本插件用 model-manager 事件 + 500ms 状态栏轮询）；逐文件设置宿主设置页表单（0.6.262 已并入历史版本弹窗与库外 JSON）；库外文件独立自动保存控制器（由通用自动保存队列统一覆盖）。",
        newCommits: "49c6f4bd3 2026-12-20 fix(lan-sync): find the desktop when the phone hosts the hotspot（lan-vault-sync 方向，已在 0.6.285 补入；参考后本地参考 HEAD 4adcee447 之前的 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "手机开热点时通过原生 HTTP 桥识别热点 /24 并定位桌面端（lan-vault-sync 方向，已在 0.6.285 补入，与本版本控制模块无关）",
        newVersion: "obsidian-my-obsidian 0.2.53（参考时 0.2.52；0.2.53 由 49c6f4bd3 发布并已纳入 0.6.285；save-control 仍 0.1.0）",
    },
    "lan-vault-sync": {
        status: "included",
        note: "既有：局域网同步三向文件引擎、冲突副本/墓碑/删除保护/历史快照与诊断、换网自动切换（网卡/WebRTC/热点网段扫描）。0.6.285 对照参考 0.2.53 新提交 49c6f4bd3 补齐手机开热点场景：非 Node 环境优先通过原生 HTTP 桥（CapacitorHttp）每 192.168.X.0/24 探一个主机，解析 Android 连接错误里的本机源地址识别真实热点 /24，扫该网段 HTTP 存活主机并用 /api/lan-sync/ping 校验令牌与共享根，失败回退旧地址与既有扫描；参考完成 2026-12-20 18:45，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-20T18:45",
        referencedFeatures: "原生 HTTP 桥适配 createNativeHttpGet（CapacitorHttp get 返回 status/data/headers 或 error/ms）；热点子网探针 buildSubnetProbeAddresses（192.168.0-255.250 + 10.0.0/10.1.1/10.42.0/172.20.10/172.16.0 常见直连热点网段）；parseNativeErrorSource 解析 Android connect 错误 from /x.x.x.x 本机源地址；discoverNativeLocalSubnets 两轮探测（有应答/错误源同前缀/极快拒绝识别热点 /24，首轮空再探 .1）；scanNativeSubnetForServers 扫描前缀 .1-.254 的 HTTP 应答主机；nativeScanLanSyncServer 对存活主机与保存的旧 IP 逐个请求 /api/lan-sync/ping（x-lansync-token）校验令牌与期望共享根；scanLanSyncServer 在有原生桥（或非 Node 运行）时先原生扫描、未命中再回退既有网卡/WebRTC/常见热点网段并发扫描。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / lan-vault-sync",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "参考的 @capacitor/core 移动端打包与 src/mobile-stub.ts 库外存储根导出修复（本插件无 Capacitor 独立移动构建，无对应 mobile-stub；原生桥按可选全局 Capacitor.Plugins.CapacitorHttp 适配）；参考 WebSocket verifySyncPeer 10 秒握手超时（本插件协议为 HTTP /api/lan-sync/ping + x-lansync-token，直接校验令牌/共享根，超时 5 秒）；iPhone 个人热点、手机端作为 UDP 广播服务端等其余 lan-vault-sync 原生实验能力。",
        newCommits: "49c6f4bd3 2026-12-20 fix(lan-sync): find the desktop when the phone hosts the hotspot（本轮已补入 0.6.285）；本地参考 HEAD 4adcee447 之后的 b1d4270b3、4adcee447 为已排除 Tine 方向提交",
        newFeatures: "手机开热点时用原生 HTTP 桥探测真实热点 /24 并定位桌面端同步服务；mobile-stub 补齐 getExternalStorageRoot/setExternalStorageRoot 导出修复移动构建（本插件无对应构建，不涉及）",
        newVersion: "obsidian-my-obsidian 0.2.53（参考时 0.2.52；0.2.53 由 49c6f4bd3 发布并已纳入本轮 0.6.285）",
    },
    "better-markdown-links": {
        status: "included",
        note: "0.6.332 对照参考 better-markdown-links 6.4.0 按功能补齐批量操作 Git revert 冲突回退与批量操作设置：src/api/git-local.ts 新增 gitLocalRevertCommit（git revert --no-edit，冲突保留 REVERT_HEAD 不自动中止，空输出非冲突抛错）、gitLocalIsReverting、gitLocalRevertAbort；src/utils/links-bulk-ops.ts 的 LinkBulkOperation 新增 reverted/revertedAt/revertConflict/revertError 并持久化，新增 getRevertibleLinkBulkOperations、revertLinkBulkOperationCommit（按操作文件定位仓库根、冲突标记 revertConflict、成功标记 reverted）、abortLinkBulkRevert；src/components/link-convert-dialog.ts 批量转换历史对话框新增「批量操作自动 Git 提交（shouldCommitBulkOperations）」开关与说明、每条可回退提交的「Git 回退提交」按钮、冲突行的「中止回退」按钮与 mid-revert 提示；src/index.ts 暴露 linksBulkRevertHelpersForTest。参考完成 2026-12-21 13:35，任务类型：功能补齐/功能迁移。\n0.6.328 对照参考 better-markdown-links 6.4.0 补齐批量操作 Git 自动提交：src/utils/links-auto.ts 新增 shouldCommitBulkOperations（默认关、持久化与归一化）；src/api/git-local.ts 新增 gitLocalCommitPaths（先 git add 指定路径再 git commit -- <paths>，只提交操作涉及路径、不带上索引里无关的已暂存改动，并返回短哈希）；src/utils/links-bulk-ops.ts 新增 commitLinkBulkChanges（桌面端定位所属 Git 仓库、过滤仓库外与已删除且未跟踪路径、返回 ok/not-git/no-files/no-changes/error）与 markLinkBulkOperationUndoCommit，操作记录新增 commitSha/undoCommitSha；src/components/link-convert-dialog.ts 新增「批量转换/撤销后自动在当前 Git 仓库提交改动」复选框 #syfe-links-commit，写回后自动提交 Bulk link conversion [opId]，撤销恢复后自动提交 Undo bulk link conversion [opId]，提示与批量历史展示短哈希；失败不阻断写回。参考完成 2026-12-21 11:29，任务类型：功能补齐/功能迁移；按功能并入现有 src，不新增模块目录。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T13:35",
        referencedFeatures: "0.6.332 批量操作 Git revert 冲突回退与设置：git revert --no-edit 执行、冲突保留 mid-revert 并由 REVERT_HEAD/冲突条目判定、gitLocalRevertAbort 中止、操作记录 reverted/revertConflict/revertError 状态、可回退操作筛选、历史对话框批量操作自动提交设置区与逐条回退/中止按钮。\n参考 vendor/components/bulk-operation-commit-component.cjs、desktop-bulk-operation-git.cjs：批量链接转换/撤销后在 Git 仓库自动提交、只提交本次操作涉及路径、包含 operationId 的提交信息、批量历史记录提交短哈希；上游 git add --all 改为 scoped pathspec 提交避免提交无关暂存改动；上游 git revert 冲突流程简化为目标撤销写盘后二次提交，不执行 git revert。",
        referenceVersion: "better-markdown-links@6.4.0（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.332 已补齐上游 git revert 冲突回退（冲突保留 mid-revert 供解决或中止）与批量操作设置（自动提交开关/说明并入批量转换历史对话框，未单列独立设置页）；仍不使用上游 git-annex 检测与多仓库工作树锁定。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / better-markdown-links 6.4.0 无新版本）",
    },
    "livesync": {
        status: "included",
        note: "0.6.329 对照参考 livesync 按功能补齐自定义请求头：LivesyncSettings 新增 customHeaders（默认空串，兼容旧键 couchDB_CustomHeaders 与字符串数组）；新增 parseLivesyncCustomHeaders/normalizeLivesyncCustomHeaders 每行 Name: value 解析、忽略空行/注释/非法名值、屏蔽 Host/Content-Length/Transfer-Encoding/Connection/Upgrade、同名不区分大小写后者覆盖；couchRequest 合并自定义头到全部 CouchDB 请求（可覆盖 Authorization/Accept/Content-Type，用于反向代理/Cloudflare Access 服务令牌）；maskLivesyncSettings 自定头值脱敏为 ***；src/components/livesync-dialog.ts 新增「自定义请求头」多行输入 #syfe-ls-headers，预填/保存/重开回填；src/index.ts 新增 livesyncCustomHeadersHelpersForTest。参考完成 2026-12-21 12:03，任务类型：功能补齐/功能迁移。\n0.6.328 对照参考 livesync 补齐 CouchDB `_changes?feed=longpoll` 长轮询变更流：LivesyncSettings 新增 changesFeedMode（poll 默认 / longpoll）、LivesyncState 新增 remoteSeq 持久化数据库 update_seq；src/api/livesync.ts 新增 buildLivesyncChangesFeedPath / parseLivesyncChangesFeed / normalizeLivesyncChangesFeedMode 与 LIVESYNC_CHANGES_FEED_TIMEOUT_MS=25000，couchRequest 支持外部 AbortSignal，运行态长轮询循环携带 last_seq 续接、变更时以 trigger=changes 触发同步、失败指数退避、与轮询/重启/挂起/销毁协同中止并有 feeding/changesFeedSeq/changesFeedRequests/changesFeedErrors/changesFeedLastError 状态；src/components/livesync-dialog.ts 新增「远端变更监听」下拉 #syfe-ls-changefeed 与长轮询运行态/错误展示。参考完成 2026-12-21 11:29，任务类型：功能补齐/功能迁移；按功能并入现有 src，不新增模块目录。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T12:03",
        referencedFeatures: "0.6.329 LiveSync 自定义请求头（参考 couchDB_CustomHeaders/bucketCustomHeaders）：customHeaders 设置归一与持久化、每行 Name: value 解析与非法/保留头过滤、大小写不敏感去重、couchRequest 全请求合并、诊断脱敏、对话框多行编辑与回填、mock CouchDB 端到端请求头校验。\n0.6.328 CouchDB _changes?feed=longpoll&since=…&timeout=25000&include_docs=false 路径构造、last_seq 续接与 results 变更判定、长轮询触发同步、外部 AbortSignal 取消请求、超时/错误退避与运行态统计、设置项与对话框持久化；状态持久化 remoteSeq 加速重启续接。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/livesync（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.329 已补齐原未参考的自定义请求头（couchDB_CustomHeaders/bucketCustomHeaders，含解析/脱敏/全请求附加/对话框）；仍不做上游实时 Yjs CRDT、P2P WebRTC 与 CouchDB 分块/整文件 AES-GCM 兼容加密格式（沿用本插件整文件 Base64 + E2EE 载荷）；长轮询默认关闭（poll），由用户切换 longpoll。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / modules/livesync 无独立 manifest 版本）",
    },
    "vault-explorer": {
        status: "included",
        note: "0.6.328 对照参考 vault-explorer 1.47.4 按功能补齐属性画廊卡片右键「在新窗口打开原始 Markdown」：新增 src/utils/raw-markdown-window.ts（readTextFile 读取原文、buildRawMarkdownHtml 只读独立窗口模板、openRawMarkdownWindow 经 @electron/remote BrowserWindow 打开同路径复用聚焦/关闭清理、closeRawMarkdownWindows/listRawMarkdownWindows、非桌面端返回错误由调用方回退新标签页打开），src/components/property-browser-dialog.ts 右键菜单 .md 分支新增入口，src/index.ts 新增测试钩子（参考完成 2026-12-21 11:29，任务类型：功能补齐/功能迁移；按功能并入现有 src，不新增模块目录）。\n0.6.326 对照参考 vault-explorer 1.47.4 按功能补齐属性画廊标题 word-break 设置：PbsPrefs 新增 titleWrapping（normal 默认/break-word，非法归一 normal），设置面板新增 #syfe-pbrowser-titlewrapping 下拉，renderResults 写入内容容器 data-title-wrapping，卡片/列表行标题/表格/动态/Feed 打开标题按设置切换 word-break 与换行样式（参考完成 2026-12-21 10:30，任务类型：功能补齐/功能迁移；按功能并入现有 src，不新增模块目录）。\n0.6.306 对照参考 vault-explorer 1.47.4 按功能补齐封面适配写回 Markdown frontmatter：src/utils/property-parse.ts 新增 setFrontmatterProperty 保留 BOM/CRLF-LF/其余字段与正文，覆盖或追加属性，无 frontmatter 自动创建；属性画廊 coverFitOf 改为 frontmatter 属性优先→旧本地 coverFitOverrides 兼容回退→全局 coverImageFit，右键菜单异步写回 prefs.coverFitProp（默认 image-fit）并移除旧本地覆盖、同步内存字段与状态提示；参考完成 2026-12-21T03:38，任务类型：功能补齐/功能迁移。\n既有：属性画廊（卡片/列表/表格/动态视图、frontmatter 属性扫描与筛选、筛选组、封面来源、外部图片缓存、Feed 折叠/标记清除、属性映射、标签点击搜索）。0.6.298 对照参考 vault-explorer 1.47.4 补齐卡片右键菜单（新标签页/右侧分栏打开、逐文件封面适配覆盖、确认后移入回收站删除）、删除前确认/时钟刷新/搜索排序自定义筛选显示开关/视图启用与顺序、相对时间绝对 title 与强制重扫缓存失效；0.6.304 按功能补齐设置面板视图顺序拖拽排序（拖拽手柄、拖拽目标高亮、拖拽后持久化并同步视图按钮，保留 ↑/↓ 按钮）；参考完成 2026-12-21 03:00，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T11:29",
        referencedFeatures: "0.6.328 属性画廊右键「在新窗口打开原始 Markdown」（参考 vault-explorer 1.47.4）：raw-markdown-window.ts 只读独立窗口（HTML 转义防 XSS、复制原文按钮、行数/字符数、同路径窗口复用聚焦、关闭清理、桌面端限制与回退提示）；property-browser-dialog.ts .md 卡片右键菜单入口与失败回退新标签页。\n0.6.326 属性画廊标题换行设置（参考 vault-explorer 1.47.4 WordBreak/titleWrapping）：PbsPrefs.titleWrapping normal/break-word 默认 normal 与 normalizePbsPrefs 非法回退；设置下拉 #syfe-pbrowser-titlewrapping；contentEl.dataset.titleWrapping；卡片/行标题/表格/动态/Feed 样式切换。0.6.306 封面适配写回 Markdown frontmatter：src/utils/property-parse.ts 新增 setFrontmatterProperty(text, key, value)（保留 BOM、CRLF/LF 行尾、其余 frontmatter 字段与正文；覆盖已有顶层标量并跳过旧多行块缩进行；字段缺失追加；无 frontmatter 自动创建 --- 块；yamlScalar 简单标量输出）；src/components/property-browser-dialog.ts 的 coverFitOf 优先级改为 frontmatter 属性优先→旧本地 coverFitOverrides 兼容回退→全局 coverImageFit；右键菜单「封面：裁剪填满 (cover)/完整显示 (contain)」改为异步 setCoverFitFrontmatter：仅 .md、按路径防重复写、readTextFile/setFrontmatterProperty/writeFile 写盘（属性名取 prefs.coverFitProp 默认 image-fit），同步更新内存 note.fields，移除旧本地覆盖并持久化，invalidatePropertyScan+renderResults，状态栏提示已写入 frontmatter（含移除旧覆盖）与失败提示；src/index.ts 设置行描述同步为写回 Markdown frontmatter（属性名可设置，无 frontmatter 自动创建）。\n0.6.304 设置面板视图顺序拖拽排序：视图顺序每行新增 draggable 拖拽手柄（data-view-drag）与行目标（data-view-row），HTML5 dragstart/dragover/dragleave/drop/dragend 拖拽调整 viewOrder，拖拽后持久化偏好、重渲染顺序与视图按钮、重置分页与结果并提示「已调整视图顺序：X → Y 位置」，保留 ↑/↓ 按钮；新增 .syfe-pbrowser__viewdrag 与 .is-dragging/.is-drag-over 样式。\n0.6.298 卡片右键菜单：在新标签页打开（forceNewTab）、在右侧分栏打开、封面裁剪填满/完整显示本地覆盖（按路径 localStorage，优先于 frontmatter 与全局设置）、删除文件移入回收站并受 confirmBeforeDelete 确认弹窗保护；设置项 confirmBeforeDelete、enableClockUpdates、showSearchFilter、showSortFilter、showCustomFilter、viewOrder、disabledViews；视图启用勾选与 ↑/↓ 排序、至少保留一个视图、视图按钮动态渲染；搜索框/排序栏/自定义筛选区隐藏；相对时间格式（刚刚/N 分钟/N 小时/今天/昨天/M月D日/Y年）与每 60 秒自动刷新、title 保留绝对时间；删除与手动重新扫描强制 invalidatePropertyScan 绕开 5 分钟缓存。",
        referenceVersion: "vault-explorer@1.47.4（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.328 已补齐「在新窗口打开原始 Markdown」（@electron/remote BrowserWindow 只读原文窗口，非桌面端回退新标签页）；路径复制等未使用占位菜单项；0.6.326 已补齐标题 word-break 设置（titleWrapping normal/break-word）；0.6.304 已补齐原「视图拖拽排序（↑/↓ 替代）」缺口；0.6.306 已补齐封面适配写回 Markdown frontmatter 缺口（frontmatter 属性优先，旧本地路径覆盖仅兼容回退并在写入时移除）。",
        newCommits: "无（0.6.328 检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 0.2.53 / vault-explorer 1.47.4 无新版本）",
    },
    "obsidian-git": {
        status: "included",
        note: "0.6.352 对照参考 modules/obsidian-git 2.41.1 按功能补齐冲突标记颜色配置与参考同名 CSS 变量（参考完成 2026-12-22 00:15，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/utils/git-conflict.ts 新增 GIT_CONFLICT_DEFAULT_COLORS、normalizeConflictColor、applyGitConflictStyle，输出 --git-conflict-ours/base/theirs 及 bg/header/button 派生变量；src/types.ts 新增 gitConflictOursColor/gitConflictBaseColor/gitConflictTheirsColor（默认 #2e7d32/#6d4c41/#1565c0）；src/index.ts 启动/初始化/保存时应用并在「Git 仓库」设置页新增三行颜色输入；src/index.scss 冲突标记/背景/按钮改用 CSS 变量回退；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）颜色保存后根元素 CSS 变量与配置生效并恢复默认通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.333 对照参考 modules/obsidian-git 2.41.1 按功能补齐冲突侧栏与三窗格合并对话框：src/utils/git-conflict.ts 新增 resolveConflictBlocksByChoices（逐块按 choices 倒序替换，null/缺省保留原块）与 conflictChoiceLabel；新增 src/components/git-conflict-dialog.ts（openGitConflictDialog：左侧冲突文件列表 + 当前文件逐块导航与已选方案，主区本地 ours/共同祖先 base/传入 theirs 三窗格、上一处/下一处、逐块保留本地/传入/两者/共同祖先〔双向冲突禁用 base〕、全部采用本地/传入、解决后的完整文本可手动编辑与重置、保存并暂存 writeFile+gitLocalStage，完成后回调刷新）；src/dock/git-dock.ts 冲突行新增 ⇄ 三窗格合并迷你按钮、冲突分组操作栏新增「三窗格合并」入口；src/index.scss 新增 .syfe-gitconf* 样式；src/index.ts 扩展 gitConflictHelpersForTest。参考完成 2026-12-21 13:58，任务类型：功能补齐/功能迁移。\n0.6.331 对照参考 modules/obsidian-git 2.41.1 按功能补齐合并冲突解决：新增 src/utils/git-conflict.ts（parseConflictBlocks 支持 two-way 与 diff3、CRLF、偏移量精确、不完整块忽略；resolveBlockText 支持 ours/theirs/base/both；resolveConflictsInText 单块/全部倒序替换；countConflicts）；新增 src/editor/cm6-git-conflicts.ts（conflictBlocksField/conflictMarkersField/cm6GitConflicts，行背景与行标记高亮、行内保留本地/共同祖先/传入/两者按钮、顶部汇总面板统计与全部解决，无冲突零装饰、只读不挂载）；新增 src/components/git-merge-help-dialog.ts（合并说明弹窗、冲突文件列表打开与中止合并提示）；src/dock/git-dock.ts 冲突分组增加合并说明入口、点击冲突行改用 Markdown 页签打开；src/index.scss 增加样式；src/index.ts 暴露 gitConflictHelpersForTest。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:15",
        referencedFeatures: "0.6.352 冲突标记 ours/base/theirs 颜色可配置、归一化与 CSS 变量输出（--git-conflict-ours/base/theirs 及 bg/header/button 派生变量），Git 仓库设置页颜色输入、启动/初始化/保存同步与 SCSS 变量接入。\n0.6.333 三窗格合并冲突与冲突侧栏：resolveConflictBlocksByChoices 逐块混合解决、冲突文件与逐块侧栏导航、ours/base/theirs 三窗格视图、逐块/全部选择、手动编辑解决结果、保存并暂存，Git 面板冲突分组与行内入口。\n0.6.331 合并冲突块解析（two-way/diff3/CRLF）、冲突选择 ours/theirs/base/both、CM6 冲突行内标记与操作按钮/顶部汇总面板、冲突文件打开与合并说明弹窗。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / obsidian-git@2.41.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.352 已补齐冲突标记 ours/base/theirs 颜色配置与参考同名 CSS 变量；0.6.333 已补齐原未参考的独立冲突侧栏/三窗格合并视图、冲突文件与逐块侧栏导航（改为 Git 面板三窗格合并对话框内文件列表+冲突块列表，不引入 Obsidian 独立侧栏视图）；仍不迁移 Obsidian 插件宿主 API 与完整 obsidian-git 设置页外观；base 解析仅支持 diff3 标记。",
        newCommits: "无（本轮检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / obsidian-git 仍 2.41.1）",
    },
    "editing-toolbar": {
        status: "included",
        note: "0.6.351 对照参考 modules/editing-toolbar 4.1.15 按功能补齐编辑工具条 AI 提示词模板、Frontmatter 自定义提示词、改写历史与自动补全：src/utils/editing-toolbar-config.ts 新增 7 个中文默认模板、ToolbarPromptTemplate/ToolbarFrontmatterPromptSettings/ToolbarCompletionTrigger 类型、模板最多 9 个归一化、改写历史最多 10 条去重、expandToolbarPromptTemplate（{{selection}}/{{file:content}}/{{file:path}}/{{file:name}}/{{vault:name}}/{{date}}/{{time}}/{{datetime}}）、renderToolbarFrontmatterPrompt、enableRewrite/enableInlineCompletion/completionTrigger/completionDelay/frontmatterPrompt/customPromptHistory/customPromptTemplates 配置与参考顶层 ai 导入兼容；src/editor/cm6-format-toolbar.ts 新增模板菜单与 runEditingToolbarPromptTemplate、改写弹窗模板快捷按钮与历史下拉、Frontmatter 自定义提示词渲染、补全静默模式与输入停顿自动触发监听、两个 AI 按钮开关分流，并修复弹窗 X/Esc 关闭后 aiBusyViews 卡死；src/components/editing-toolbar-dialog.ts 新增 AI 配置区（开关、补全触发/延迟、Frontmatter 模式与属性/语言/提示词、模板增删改与恢复默认），保存改为串行队列并克隆快照修复并发覆盖；src/index.scss 新增对应样式。参考完成 2026-12-21 23:43，任务类型：功能补齐/功能迁移。\n0.6.333 对照参考 modules/editing-toolbar 4.1.15 按功能补齐 Canvas AI article/slides 派生 Markdown：src/utils/canvas-ai.ts 新增 CanvasDocumentMode=article|slides、detectCanvasDocumentMode、normalizeCanvasDocumentMarkdown（剥离 markdown 围栏、解析 JSON slides/article 结构、文章保证一级标题、幻灯片统一 --- 分页并支持多 ## 标题自动分页）、defaultCanvasDocumentName；src/tabs/canvas-tab.ts 新增 callCanvasAiText 与 openCanvasAiDocument（AI 指令弹窗→保存路径弹窗〔默认画布同名 -文章.md/-幻灯片.md，相对画布目录或 / 开头库内路径〕→读取节点与连线上下文生成 Markdown→writeFile 写入→打开 Markdown 页签/移动端打开），画布节点右键菜单、画布空白处菜单新增「AI 生成文章」「AI 生成幻灯片」及 ai-article/ai-slides 直接命令；src/index.ts 注册 canvasAiArticle/canvasAiSlides 命令与测试钩子；src/i18n/zh_CN.json、en_US.json 新增命令文案。参考完成 2026-12-21 13:58，任务类型：功能补齐/功能迁移。\n0.6.331 对照参考 modules/editing-toolbar 4.1.15 按功能补齐 Canvas AI 知识地图/指令布局与确定性重排：新增 src/utils/canvas-ai.ts（extractCanvasWikiRefs、isCanvasKnowledgeMapInstruction、isCanvasReorganizeInstruction、parseCanvasKnowledgeMapResponse、parseCanvasInstructionResponse、buildDeterministicCanvasReorganizationPlan、mergeCanvasReorganizationPlans、applyCanvasLayoutDrafts、layoutCanvasKnowledgeMap）；src/tabs/canvas-tab.ts 的 AI 画布全局指令接入 [[笔记]] 引用读取并生成知识地图节点/连线（支持选中笔记文件节点）、layoutNodes/replaceExistingEdges 应用、整理画布关键词确定性树形重排与 AI 规划失败本地回退，画布右键/更多菜单新增「AI 知识地图」「AI 整理画布布局」及 ai-knowledge-map/ai-reorganize 命令；src/index.ts 暴露 canvasAiHelpersForTest。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T23:43",
        referencedFeatures: "0.6.351 编辑工具条 AI 提示词模板（7 个默认中文模板、自定义模板增删改与变量展开、工具条模板菜单、改写弹窗模板快捷执行）、自定义改写历史（手动指令记录、下拉回填、最多 10 条去重）、Frontmatter 自定义提示词模式（自动/自定义、属性/语言/模板渲染）、AI 改写与内联补全独立开关、自动内联补全触发与延迟（100–5000ms 输入停顿触发、静默不打扰）、配置导出导入兼容参考顶层 ai 形状；修复弹窗关闭后 AI busy 卡死与配置并发保存覆盖。\n0.6.333 Canvas AI article/slides 派生 Markdown：指令识别、Markdown/JSON 规范化、默认文件名、画布节点与连线上下文生成、保存并打开 Markdown 笔记、菜单/命令入口。\n0.6.331 Canvas AI 引用笔记生成知识地图蓝图与排版落盘、AI 全局指令 layoutNodes/replaceExistingEdges 应用、整理画布确定性树形重排与 AI 失败回退、画布菜单/命令入口。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / editing-toolbar@4.1.15",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.351 已补齐原未参考的全部预设/自定义提示词模板与模板面板；仍不迁移参考的独立编辑工具条 Canvas AI 浮层与 Obsidian 工具条宿主外观/菜单体系；模板执行复用目标现有 AI 调用、选区/段落处理与设置弹窗，不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / editing-toolbar 仍 4.1.15）",
    },
    "css-editor": {
        status: "included",
        note: "0.6.358 对照参考 modules/css-editor 1.15.0 按功能补齐 CSS 片段活动项与命令（参考完成 2026-12-22 02:31，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/extensions/css-snippets.ts 持久化活动片段 ID（localStorage syfe-css-active-snippet-v1），新增 getActiveCssSnippet/toggleActiveCssSnippet/deleteActiveCssSnippet，编辑对话框与快速切换器打开时跟踪并高亮活动片段、保存/切换/删除后同步，修复快速切换器初始化强制改写活动 ID 的问题；src/index.ts 新增 deleteCssSnippet（确认后删除活动片段并移除注入样式）与 toggleCssSnippetEnabled（启停活动片段）两条命令，中英文 i18n 同步，插件命令总数 642。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）创建/编辑保存/注入样式/启停/快速切换器活动高亮/删除与持久化全链路通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:31",
        referencedFeatures: "参考 css-editor 的活动片段跟踪语义：持久化当前活动片段 ID、编辑对话框与快速切换器高亮活动项、保存/切换/删除同步活动项；新增删除活动 CSS 片段与启停活动 CSS 片段命令，删除时确认并移除注入样式，无活动片段时提示；快速切换器初始高亮指向当前活动项。",
        referenceVersion: "css-editor@1.15.0（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "创建入口复用目标 newCssSnippet 对话框（保留现有创建流程），不照搬参考命令名 create-css-snippet/open-quick-switcher/delete-css-snippet/toggle-css-snippet-enabled-status 与 Obsidian 宿主设置页/命令外壳；沿用目标 localStorage 持久化与现有 CSS 片段面板；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / css-editor 仍 1.15.0）",
    },
    "find-unlinked-files": {
        status: "included",
        note: "0.6.358 对照参考 modules/find-unlinked-files 1.11.0 按功能补齐库内文件夹树选择器：src/components/unlinked-files-dialog.ts 新增 openVaultFolderPicker（对话框树形浏览 /data，readDir 读取目录，支持进入子目录、上一级、手输路径、选择当前文件夹），设置页范围输入旁新增 #syfe-orphan-set-scope-folder-browse，工具栏范围输入旁新增 #syfe-orphan-scope-folder-browse，选择后同步输入框与持久化设置；src/index.scss 新增 .syfe-orphan__field-row 与 .syfe-orphan__picker-* 样式。实测设置页与工具栏均可打开选择器并完成 /data → /data/20261006184719-k75sezg 导航与回选同步；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.335 对照参考 modules/find-unlinked-files 1.11.0 按功能补齐库外链接索引增量缓存与长列表分页：src/utils/unlinked-files.ts 的 OrphanScanResult 新增 cacheHits/cacheMisses，新增 localStorage 键 syfe-unlinked-files-index-v1（version 1、最多 6000 文件，存 stamp/tags/empty/refs），拆出 extractRawRefs/resolveRawRefs 并在 stamp（优先 nativeStat mtimeMs|size，否则 updated|size）命中时跳过 readTextFile 重读，整库扫描覆盖保存/作用域扫描合并保存，导出 clearOrphanExtractCache；src/components/unlinked-files-dialog.ts 状态栏展示「增量命中 hits/total」，每页 240 条分页渲染并加「显示更多」按钮，新扫描重置分页；src/index.scss 新增 .syfe-orphan__more 样式。参考完成 2026-12-21 15:05，任务类型：功能补齐/功能迁移。\n0.6.332 对照参考 modules/find-unlinked-files 1.11.0 按功能补齐作用域式未引用文件扫描：src/utils/unlinked-files.ts 的 OrphanSettings 新增 scopeMode（all/folder/parent/grandparent 默认 all）与 scopeFolder（归一化去空格并持久化），新增 resolveOrphanScopeRoot/isOrphanPathInside/orphanScopeLabel，scanOrphanFiles 支持 scope 参数：未链接候选仅限指定文件夹（空=全部），引用来源只统计指定范围内的 Markdown 文件，结果新增 scopeMode/scopeFolder/scopeRoot/scopeLabel/scopeSources/candidateEntries；src/components/unlinked-files-dialog.ts 操作栏新增当前文件夹输入 #syfe-orphan-scope-folder 与范围下拉 #syfe-orphan-scope-mode（变更即保存），设置页新增对应字段，状态栏展示范围标签与引用来源/候选数量；src/index.ts 扩展 scanUnlinkedFiles 类型并新增 orphanScopeHelpersForTest。参考完成 2026-12-21 13:35，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T02:31",
        referencedFeatures: "0.6.358 库内文件夹树选择器：/data 目录浏览、进入子目录、上一级、手输路径、选择当前文件夹，设置页与工具栏范围输入旁入口按钮，选择结果同步输入框与持久化设置。\n0.6.335 库外链接索引增量缓存与分页：localStorage 索引缓存按文件 stamp 命中跳过重读、整库/作用域扫描缓存合并保存、扫描 cacheHits/cacheMisses 统计、对话框「增量命中 hits/total」状态、240 条分页「显示更多」与 re-scan 重置分页。\n作用域式库外/文件夹未引用扫描：候选文件夹限定 + 引用来源范围（当前文件夹/父文件夹/祖父文件夹/整个挂载根）、路径归属判断与作用域根解析、设置持久化、对话框范围输入与状态统计。",
        referenceVersion: "find-unlinked-files@1.11.0（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.335 已补齐库外索引 mtime 增量缓存与长列表分页渲染（按 240 条分批加载，非完整虚拟滚动）；0.6.358 已补齐 /data 库内文件夹树选择器（目录浏览/上一级/手输路径/选择当前，设置页与工具栏均接入）；仍不迁移参考的完整虚拟化面板视图；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / find-unlinked-files 仍 1.11.0）",
    },
    "shellcommands": {
        status: "included",
        note: "0.6.341 对照参考 modules/shellcommands（1.0.2）按功能补齐文件夹/光标/编辑器右键事件、原生文档/笔记本右键 Shell 子菜单、事件变量与新建笔记目录变量（修改 src/utils/shell-model.ts、src/utils/shell-variables.ts、src/utils/shell-exec.ts、src/utils/shell-integration.ts、src/components/file-tree.ts、src/components/shell-commands-dialog.ts、src/editor/cm6-custom-menu.ts、src/editor/cm6-dict-actions.ts、src/index.ts）：新增 folder-created/deleted/moved/renamed 与 caret-moved（lineOrColumn: any/line/column、lineChanged/columnChanged/caretLine/caretColumn、80ms 节流与首次基线）及 editor-menu-item 事件，file-menu-item 支持扩展名过滤（空或 * 为全部，.sy 兼容 sy/md/markdown），normalizeCommand 兼容蛇形/驼峰/Obsidian 键并同步 Obsidian 导入映射；新增 event_file_uri/event_title/event_old_title/event_folder_name/event_old_folder_name/event_file_content/event_note_content/event_tags/event_yaml_value/event_yaml_values，folder_path:relative 支持相对路径，new_note_folder_name 与 new_note_folder_path[:relative|absolute] 读取 docCreateSaveBox/docCreateSavePath，debug 模式 passthrough 原样回传；文件树操作成功后派发 syfe:file-operation，文件树右键与原生 open-menu-doctree 文档/笔记本分别映射 file-menu-item/folder-menu-item 并解析路径、标题、笔记本名与正文，CM6 自定义右键与英文划词菜单接入 Shell 子菜单；设置对话框新增文件夹事件、光标移动、编辑器右键菜单、光标触发方式及文档右键扩展名控件。实测独立测试库 + syfe-test 专用虚拟桌面 CDP 通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与桌面清理，主库部署并提交推送。参考完成 2026-12-21 18:48，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T18:48",
        referencedFeatures: "文件夹新建/删除/移动/重命名事件与 folder 变量；光标移动事件（any/line/column 与行/列变化检测）；编辑器右键菜单事件及选区/文件变量；文档右键扩展名过滤；事件变量 event_file_uri/event_title/event_old_title/event_folder_name/event_old_folder_name/event_file_content/event_note_content/event_tags/event_yaml_value/event_yaml_values；folder_path:relative、new_note_folder_name、new_note_folder_path（relative/absolute）与 passthrough；文件树操作事件派发；原生文档/笔记本右键与 CM6 右键 Shell 子菜单；设置对话框新事件与扩展名控件；Obsidian 导入映射。",
        referenceVersion: "shellcommands@1.0.2（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.341 未参考/简化：Obsidian 宿主专属事件按目标既有等价事件承接；不引入 Obsidian Editor/Menu 宿主 API，沿用原生菜单钩子与 CM6 右键菜单；不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / shellcommands 仍 1.0.2）",
    },
    "super-useful-sql": {
        status: "included",
        note: "0.6.340 对照参考 modules/super-useful-sql（0.2.1）按功能补齐 SQL 控制台设置区、数据字典/AI 说明、结果渲染上限与 Markdown 笔记导出（新增 src/utils/sql-console.ts，重写 src/components/sql-console-dialog.ts，修改 src/index.ts、src/index.scss、i18n/zh_CN.json、i18n/en_US.json）：配置 sql-console.json 持有多数据库/数据字典路径/导出目录/AI 说明路径/界面渲染行数上限 renderRowCap/硬行数上限 maxRows/历史上限与历史；兼容旧 maxRows 1..2000 迁移为 renderRowCap；工作空间 /data 路径归一与 .. 拒绝；中英文数据字典解析、模板创建、刷新、树视图与列说明合并表头 title；AI 使用说明起止标记构建与幂等写入（无标记追加/有标记替换/仅 start 替换到末尾保留前后文）；结果模型 columns/rows/ms/truncated/warnings 支持重名列按位置显示与警告，硬上限流式停止、界面仅渲染前 renderRowCap 行并提示导出仍含全部行；复制 Markdown/CSV 与导出 Markdown 笔记（sql-YYYYMMDD-HHMMSS[-n].md，含查询摘要、SQL 代码块与全量表格、转义竖线与换行）；SQLite 页主库下拉与历史 db 记录/按原主库重跑；新增命令与 API：runSqlFromSelection、sqlCopyAiInstructions、sqlWriteAiInstructions、sqlClearHistory、sqlQuery、listSqlConsoleDatabases、getSqlConsoleDictionary、getSqlConsoleAiInstructions、copySqlAiInstructions、writeSqlAiInstructions、clearSqlConsoleHistory。实测独立测试库 + syfe-test 专用虚拟桌面 CDP 通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/导出/字典/AI 说明/配置与桌面清理，主库部署并提交推送。参考完成 2026-12-21 18:12，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T18:12",
        referencedFeatures: "设置区（数据字典路径、导出目录、AI 说明路径、界面渲染行数上限、硬行数上限、历史上限、保存设置）、数据字典创建模板/刷新/解析/缺失与未识别提示/数据库-表-列树/列说明合并表头、AI 使用说明构建/复制/写入与幂等标记合并、结果硬截断流式停止与界面渲染上限提示、重名列警告与按位置展示、复制 Markdown/CSV 与导出 Markdown 笔记（全量已取回结果/转义/唯一文件名）、SQLite 主库下拉与历史记录 db/按原主库重跑、从选区运行 SQL 与插件 API（跨库 join/指定主库/kernel/只读校验/历史裁剪清空/列表/字典/AI 说明）。",
        referenceVersion: "super-useful-sql@0.2.1（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.340 未参考/简化：不迁移 Obsidian 助手插件自动检测/提示（suggestForAssistants），设置页改为 SQL 对话框内可折叠设置区，沿用目标既有内核/外部 SQLite 两页签与「生成结构字典」弹窗，不引入 Obsidian 插件宿主 API，不新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / super-useful-sql 仍 0.2.1）",
    },
    "pdf-plus": {
        status: "included",
        note: "0.6.339 对照参考 modules/pdf-plus（0.40.31）按功能补齐 PDF++ 阅读器剩余能力（修改 src/utils/pdf-studio.ts、src/utils/pdf-plus-extras.ts、src/tabs/markdown-tab.ts、src/utils/pdfjs-viewer.ts、src/index.ts、src/index.scss、src/i18n/*.json）：PDF 全文查找栏（Ctrl+F 输入防抖、跨页归一化匹配统计、上一处/下一处跳转与滚动定位、CSS Custom Highlight 普通/当前命中高亮、Esc 关闭）、缩略图/大纲侧栏（工具栏按钮与侧栏页签切换、IntersectionObserver 懒加载页面缩略图、缩略图点击跳页与当前页同步高亮、大纲树层级/页码/外链点击、复制为 Markdown 标题/列表）、缩放命令（放大/缩小/适高/跳页聚焦页码输入框）、自动聚焦/自动粘贴切换与复制引用后自动写入/聚焦上次活动 Markdown 页签、复制格式菜单与显示文本格式菜单（文件名+页码/仅页码/选区文字/📖/无别名，无别名直接输出 [[file.pdf#page=N]]）、viewer handle 新增全部方法、16 条命令面板项与中英文 i18n、样式与测试钩子。实测独立测试库 + syfe-test 专用虚拟桌面 CDP 通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/脚本与桌面清理，主库部署并提交推送。参考完成 2026-12-21 17:35，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-21T17:35",
        referencedFeatures: "PDF 全文查找与高亮（跨页匹配/命中计数/前后跳转/当前命中高亮/关闭）、缩略图与大纲侧栏（懒加载缩略图、当前页同步、大纲层级与跳转、复制大纲为标题/列表）、zoom-in/zoom-out/fit-height/go-to-page、toggle-auto-focus/toggle-auto-paste 与复制引用自动聚焦/粘贴、copy-format-menu/display-text-format-menu（title-page/page/text/emoji/none）、close-sidebar/toggle-sidebar/thumbnail/outline 命令与 viewer handle 方法。",
        referenceVersion: "pdf-plus@0.40.31（obsidian-my-obsidian 0.2.53）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.339 未参考/简化：不迁移 create-new-note/create-pdf/import/create-dummy/adapt-to-theme/context-menu/open-dataview-inline-fields-modal 等 Obsidian 宿主专属命令、不引入 Obsidian PDF 编辑/主题联动宿主实现、不新增模块目录或独立插件；PDF++ 既有标注/页面编辑/引用/反链等能力沿用目标已有实现。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / pdf-plus 仍 0.40.31）",
    },
    "terminal": {
        status: "included",
        note: "0.6.353 对照参考 modules/terminal（3.28.0）按功能补齐终端完整 HTML 保存视图（参考 terminal/view.ts 的 Save as HTML 与 xterm serialize 思想）：src/tabs/terminal-tab.ts 新增 buildTerminalTranscriptHtml（逐行读取 buffer.active，合并 isWrapped 逻辑行、去尾部空行、保留 xterm 16 色/256 色/RGB 调色板、粗体/斜体/暗淡/下划线/删除线/反显，输出独立样式 HTML 文档）与 saveTerminalTranscriptHtmlToFile（补全 .html 后缀并写入 /data）；保存历史对话框新增格式选择（纯文本/HTML）与动态路径扩展名、说明文案；右键菜单新增「保存为 HTML…」，命令面板新增 terminalSaveHtml（中英文案），新增 openSaveActiveTerminalHtmlDialog/buildActiveTerminalHtmlForTest/saveActiveTerminalHtmlForTest。参考完成 2026-12-22 00:36，任务类型：功能补齐/功能迁移。\n0.6.338 对照参考 modules/terminal（3.28.0）按功能补齐终端按键映射、输出 Markdown 链接、页签重命名/标题前缀、右键行为、AltScreen/同步输出稳定性与终端命令（新增 src/utils/terminal-keymaps.ts、src/components/terminal-keymap-dialog.ts，修改 src/types.ts、src/utils/terminal-profiles.ts、src/tabs/terminal-tab.ts、src/index.ts、src/i18n/*.json）：默认 12 条按键映射与 9 种动作/平台筛选/归一化/冲突检测/首条命中执行，设置页按键映射管理弹窗（新增/编辑/录制/参数/平台/排序/删除/冲突阻止/恢复默认/保存）；输出圆括号与裸 .md 路径识别（CJK 双宽列、相对 cwd 拼接）与 xterm registerLinkProvider 点击 openMarkdown；页签自定义标题 localStorage syfe-terminal-custom-titles-v1 按历史 key 持久化、重命名对话框与 parent.updateTitle 同步、标题「终端: 」前缀开关；terminalRightClickAction default/copyPaste/paste/nothing；DEC 2026 同步输出 viewportY/baseY 恢复与 ?1049l AltScreen 退出 scrollToBottom；命令 terminalRename/terminalClear/terminalRestart/terminalClose。实测独立测试库+syfe-test 专用虚拟桌面 CDP 通过（39 项单元断言、live keymap 发送 KEYMAP_338、双链接打开 Markdown 夹具、同步输出 21/31→41/51、AltScreen 51/51、右键分支剪贴板读取、设置 UI/按键映射弹窗/4 条命令）。参考完成 2026-12-21 17:08，任务类型：功能补齐/功能迁移。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:36",
        referencedFeatures: "0.6.353 终端保存为 HTML：回滚缓冲区逐行转独立 HTML（ANSI 16/256/RGB 配色、粗斜体/暗淡/下划线/删除线/反显、宽字符与换行包裹合并、尾部空行裁剪），保存对话框支持纯文本/HTML 格式切换，右键菜单与命令面板 terminalSaveHtml 入口。\n0.6.338 默认按键映射 12 条（Shift+Enter→ESC CR、PageUp/PageDown/Home/End 滚动、macOS Natural Text Editing 7 条）与动作 ignore/passthrough/scrollLines/scrollPages/scrollToBottom/scrollToTop/sendEscapeSequence/sendHexCode/sendText；平台 win32/darwin/linux/null；归一化/冲突检测/匹配/首条命中；按键映射管理弹窗（新增/编辑/按键录制/参数/平台/上移下移/删除/冲突阻止/恢复默认/保存）；终端输出圆括号允许空格与裸 .md 路径识别、CJK 双宽列、相对 cwd 解析、registerLinkProvider 点击打开 Markdown；页签自定义标题 localStorage syfe-terminal-custom-titles-v1 按历史 key 持久化与同 key 实例同步、重命名对话框、parent.updateTitle、标题「终端: 」前缀开关；右键行为 default/copyPaste/paste/nothing；DEC 2026 同步输出滚动位置保护与 AltScreen 退出回底；命令面板终端重命名/清空/重启/关闭及 i18n。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / terminal@3.28.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.353 已补齐原未参考的完整 HTML 保存视图（保留终端 ANSI 配色与基础文本样式，导出独立可离线打开的 HTML，并接入保存对话框/右键/命令面板）；不迁移参考 Developer console 模拟 JS 控制台、外部系统终端 profile、完整 ConPTY prewarm/Win32 input mode/Win32 键盘编码、Win32 Python 探测、iTerm2 全量预设导入 UI、右键/按键焦点拦截与思源全局热键交互细节；未新增模块目录或独立插件。",
        newCommits: "无（本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；本地领先 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53 / terminal 仍 3.28.0）",
    },
    scrolling: {
        status: "included",
        note: "0.6.352 对照参考 modules/scrolling 1.4.0 按功能补齐桌面 PDF 阅读位置记忆（参考完成 2026-12-22 00:15，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：src/types.ts 新增 scrollingRestorePdf（默认 false）；src/index.ts 在设置页「文件与打开」新增「记住 PDF 阅读位置」复选框并同步刷新/保存配置；src/tabs/pdf-tab.ts 新增 installPdfScrollMemory，在 PDF 页签根容器捕获阶段监听异步生成的 .syfe-pdfview 滚动容器，按 rememberScrollPosition、scrollingRestoreMode（top/bottom/cursor/scroll）、scrollingRestoreDelay、scrollingRestoreInitialOnly 恢复位置，220ms 去抖保存，destroy 时清理监听与定时器；实测（独立测试库+syfe-test 专用虚拟桌面 CDP）8 页测试 PDF 滚动至 420px 后关闭重开恢复到 420px、设置 UI 启用与关闭持久化通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/配置与 syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。\n0.6.269 已补齐居中光标参数化、恢复延迟、每会话首次恢复、退出时落盘等既有能力。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T00:15",
        referencedFeatures: "0.6.352 桌面扩展：PDF 页签阅读位置记忆（scrollingRestorePdf 开启后按 rememberScrollPosition/scrollingRestoreMode/scrollingRestoreDelay/scrollingRestoreInitialOnly 恢复 .syfe-pdfview 滚动位置并 220ms 去抖保存，关闭页签清理监听与定时器）；上游 restoreScrollPdf 原为移动端特性，这里作为桌面等价实现。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/scrolling 1.4.0",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "0.6.352 已补齐桌面 PDF 阅读位置记忆；上游 restoreScrollPdf 仅针对移动端 PDF 视图，这里作为思源桌面 PDF 页签的等价扩展并默认关闭；其余 scrolling 能力沿用 0.6.269 等既有实现（居中光标、滚动按钮、j/k/d/u/g/G 阅读键、可读行宽、滚动条外观、文件树横向滚动）；不新增模块目录或独立插件。",
        newCommits: "无（本轮检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/scrolling 仍 1.4.0）",
    },
    fleurdict: {
        status: "included",
        note: "0.6.369 对照参考 modules/fleurdict 1.5.11 按功能补齐划词阅读/PDF 查词与 AI 翻译详解（参考完成 2026-12-22 06:22，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：新增 src/utils/fleurdict-ai.ts（通用 AI 翻译/AI 详解 prompt 构造与弹窗，展示原文、复制结果、插入当前可见 Markdown 笔记，支持 aiDetailPrompt 自定义系统提示词与 {word} 替换）；新增 src/utils/fleurdict-reading.ts（normalizePdfSelection 清洗软连字符/跨行连字符/Unicode 破折号/连字/空白并限 8 词，extractWordAtOffset 提取英文词，buildFleurSelectionMenuModel 生成短文本查词/加入生词本/AI 翻译/AI 详解与长文本仅 AI 翻译/详解菜单，阅读模式双击查词与可选右键菜单，PDF 文本层双击查词与选区右键，阅读与 PDF 文本层 CSS Custom Highlight 红/黄/绿三级生词高亮，全局注册与 MutationObserver 节流刷新/卸载清理）；local-dictionary.ts 扩充设置 readingModeContextMenu/highlightEnabled/pdfLookupEnabled/pdfContextMenu/pdfHighlightEnabled/dailyReviewLimit/aiDetailPrompt 并保持默认值，updateDictionarySettings 派发 syfe:dict-settings-changed；local-dict-manager-dialog.ts 新增「划词、阅读与复习」设置区及回填保存；wordbook-dialog.ts 按 dailyReviewLimit 截断复习队列与预览；cm6-dict-actions.ts 编辑器选区右键新增 AI 翻译/AI 详解；dict-dialog.ts AI 详解使用公共 prompt 与自定义提示词；pdfjs-viewer.ts 复用选区清洗与 AI 详解；index.scss 增加 ::highlight(syfe-wordbook-*) 三色与 AI 弹窗样式；index.ts 注册 registerFleurdictReading 并卸载清理。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：PDF 清洗、词偏移、生词高亮 3 处级别、短/长菜单模型、自定义详解 prompt、AI 弹窗复制/插入、阅读与 PDF 高亮及开关恢复、阅读与 PDF 双击查词和右键菜单、每日复习上限 1 截断均通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T06:22",
        referencedFeatures: "阅读模式双击查词与可选右键菜单；PDF 文本层双击查词、选区右键与选区清洗；短/长选区菜单模型（查词、加入生词本、AI 翻译、AI 详解）；AI 翻译/AI 详解 prompt、自定义 aiDetailPrompt 与结果弹窗（原文、复制、插入可见 Markdown 笔记）；阅读与 PDF 文本层 CSS Custom Highlight 三级生词高亮及独立开关；划词/阅读/PDF/复习设置与每日复习上限；编辑器选区右键 AI 翻译/AI 详解；PDF 选区浮条 AI 详解；测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/fleurdict 1.5.11",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 视图/ribbon/命令面板/设置页与内置服务商直连 UI 不照搬，沿用目标词典弹窗、设置面板与既有 AI 模型配置；SM-2 生词本与本地词典既有能力沿用；不新增模块目录或独立插件，不编辑 .sy。",
        newCommits: "无（本轮检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/fleurdict 仍 1.5.11）",
    },
    "ai-image-analyzer": {
        status: "included",
        note: "0.6.369 对照参考 modules/ai-image-analyzer 1.2.1 按功能补齐识图提示词与缓存自动清理（参考完成 2026-12-22 06:22，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：EditorConfig/DEFAULT_CONFIG 新增 imageAiPrompt（默认空）与 imageAiAutoClearCache（默认 true）；src/api/image-index.ts 新增 imageIndexPromptSignature（空白折叠的稳定 FNV 签名）并为 ImageAiIndex/ImageIndexMeta 增加 promptSignature 随侧车与清单读写；src/utils/ai-image-actions.ts ensureImageAiIndex 合并配置提示词与临时 extraPrompt，开启自动清理时提示词签名或模型/provider 不匹配会移除旧缓存并重分析，新增 clearAllImageAiCache；src/index.ts AI 图片设置页新增「识图提示词」textarea 与「提示词/模型变更自动清缓存」开关并回填保存，保存设置时非空提示词变更且自动清理开启会清除缓存并提示数量；新增 imageIndexPromptSignatureForTest 测试钩子。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：设置控件默认值与属性正确，提示词改为「识别菜品和价格」保存后 config.imageAiPrompt 持久化且预置 image-ai-index.json 清单清空为 0 条，恢复空提示词保存成功；签名对空白折叠一致、对不同提示词不同；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T06:22",
        referencedFeatures: "识图提示词 imageAiPrompt 设置与持久化；提示词/模型变更自动清缓存 imageAiAutoClearCache 开关；提示词稳定签名（空白折叠）并写入图片 AI 索引侧车与清单；索引生成合并配置提示词与临时 extraPrompt；签名或模型/provider 变化时自动移除旧缓存并重分析；手动清空全部图片 AI 缓存；AI 图片设置页控件与保存回填；测试钩子。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / modules/ai-image-analyzer 1.2.1",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian 图片视图/状态栏/文件菜单外壳与设置页外观不照搬，沿用目标 AI 图片设置区、图片索引与既有右键/面板入口；第三方视觉服务直连适配沿用目标 AI provider 配置；不新增模块目录或独立插件，不编辑 .sy。",
        newCommits: "无（本轮检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53、modules/ai-image-analyzer 仍 1.2.1）",
    },
    "tts-reader": {
        status: "included",
        note: "0.6.374 对照参考 modules/tts-reader 按功能补齐独立摘要 API 设置与默认策略（src/voice/tts-engine.ts、src/voice/tts-actions.ts、src/components/voice-dialog.ts、src/index.ts；参考完成 2026-12-22 08:56，任务类型：功能补齐/功能迁移，参考版本 obsidian-my-obsidian 0.2.53 提交 49c6f4bd3）：VoiceSettings 新增 summaryApiBaseUrl/summaryApiKey/summaryModel，语音面板新增三项输入并保存/回填；默认 maxSegmentChars 对齐 420（范围 120–1200）、includeLinks 默认 true；归一化兼容旧键 systemVoice 与 apiBaseUrl/apiKey/model；resolveVoiceSummaryApiConfig 支持自定义 OpenAI 兼容摘要 API（缺 Base URL 报错、模型缺省 gpt-4o-mini），未配置时沿用目标模型管理默认对话模型；新增 voiceSummaryApiHelpersForTest。实测（独立测试库+syfe-test 专用虚拟桌面 CDP）：默认值、旧键别名归一、仅模型报错、UI 三项保存落盘与 1200 上限夹紧通过；tsc --noEmit 与 main/kernel/daemon/excalidraw 四套 production 构建通过；测试夹具/临时脚本/测试存储/syfe-test 桌面清理，当前桌面未切换；主库部署并提交推送。参考后上游无新提交/新功能/新版本（HEAD 49c6f4bd3、origin/main b5ed3f937、obsidian-my-obsidian 0.2.53）。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-22T08:56",
        referencedFeatures: "TTS Reader 独立摘要 API 设置：summaryApiBaseUrl/summaryApiKey/summaryModel（默认空）、OpenAI 兼容 chat/completions 调用与错误提示、未配置时回退模型管理默认模型；默认 maxSegmentChars 420（120–1200）、includeLinks true；旧设置键 systemVoice 与 apiBaseUrl/apiKey/model 兼容归一。",
        referenceVersion: "obsidian-my-obsidian@0.2.53 / tts-reader（无独立 manifest 版本）",
        referenceCommit: "49c6f4bd3",
        unreferencedFeatures: "Obsidian TTS Reader 设置页外观与插件宿主播放器外壳不照搬，改用目标语音对话框与既有朗读队列/Edge/系统引擎；不新增模块目录或独立插件。",
        newCommits: "无（本轮检查：本地参考 HEAD 49c6f4bd3、origin/main 仍 b5ed3f937；领先提交 b1d4270b3、4adcee447 为已排除 Tine 方向）",
        newFeatures: "无",
        newVersion: "无（obsidian-my-obsidian 仍 0.2.53，tts-reader 无独立 manifest 版本）",
    },
};

/** 思源浏览器插件（双向同步）的差异标注：只记录差异，不自动回写或同步到对端仓库。 */
export const BROWSER_SYNC_DIFF = [
    "虚拟文档树浏览器套件相对 siyuan-plugin-browser@0.3.33（dd93ebb）的差异（尚未同步回思源浏览器插件）：",
    "1. 网页相对位置标注：任意位置右键生成圆点标注，支持形状/Emoji/颜色/大小/名称显示开关/名称/标签/备注/列表浮窗/高亮开关，并写入标注文档",
    "2. 标注弹窗重构：支持页签与独立窗口宿主（annotation-popup-tab），弹窗含大小与「显示名称」开关，页签切换图标右对齐",
    "3. 右键「保存网页到本地（MHTML）」：单文件保存完整页面（含样式、图片、字体）",
    "4. 右键「复制元素为带样式 HTML」：克隆右键处元素并写入关键计算样式",
    "5. 右键/面板菜单图标补齐：浏览器标注与设置菜单、书签/历史/下载面板菜单、插件菜单项均带图标",
    "6. 虚拟树宿主集成差异（统一设置弹窗、外部存储根目录、插件名/路径）属宿主适配，不回写独立浏览器插件",
].join("\n");

/** 思源浏览器插件双向差异对应的虚拟文档树提交（只标注）。 */
export const BROWSER_SYNC_COMMITS = [
    "a481d44 Add tab and detached window support for annotation popups",
    "5f2a99e feat: 0.6.184 任务 AI 快速添加/DDL、财务预测分配、对话风格、ntfy 推送与浏览器 MHTML",
    "671c440 fix: 补齐插件右键菜单图标并移除无效图标 (0.6.428)",
    "deb6412 feat: 浏览器相对位置标注支持大小、名称显示开关及弹窗优化，修复移动端同步 502 (0.6.433)",
].join("\n");

const BUILTIN_EXTRA_RESOURCES: BuiltinReferenceSeed[] = [
    {
        type: "siyuan",
        sourceId: "siyuan-plugin-browser",
        name: "思源浏览器",
        description: "思源浏览器插件，基于 Electron <webview>，支持多页签、书签、历史、下载；已按功能并入本插件浏览器套件。",
        author: "alvisliu818",
        version: "0.3.33",
        license: "",
        url: "https://github.com/alvisliu818/siyuan-plugin-browser",
        tags: ["思源插件", "浏览器", "工具"],
        feature: "浏览器套件",
        status: "included",
        referenceVersion: "0.3.33",
        referenceCommit: "dd93ebb",
        syncMode: "bidirectional",
        syncStatus: "unsynced",
        syncDiff: BROWSER_SYNC_DIFF,
        syncCommits: BROWSER_SYNC_COMMITS,
        note: "双向同步（先只标注，暂不同步）：仅记录差异、相关提交与未同步状态，暂不回写/不自动同步到 siyuan-plugin-browser；旧存储迁移与兼容逻辑见 src/browser-suite/index.ts。",
    },
    {
        type: "siyuan",
        sourceId: "siyuan-plugin-code-render",
        name: "思源代码块渲染",
        description: "思源代码块渲染插件；参考其代码块渲染能力并纳入本插件代码块编辑/渲染。",
        author: "",
        version: "",
        license: "",
        url: "",
        tags: ["思源插件", "代码渲染", "编辑"],
        feature: "代码块渲染 / calc 计算块",
        status: "included",
        note: "代码块渲染与 calc 计算块已并入现有 Markdown 编辑器。",
    },
    {
        type: "siyuan",
        sourceId: "siyuan-plugin-toolbar-plus",
        name: "思源工具栏 Plus",
        description: "思源工具栏增强插件；在 fake-doc-breadcrumb 等模块中作为兼容冲突项登记，避免命令/菜单重复。",
        author: "",
        version: "",
        license: "",
        url: "",
        tags: ["思源插件", "兼容"],
        feature: "兼容冲突检测",
        status: "referenced",
        note: "仅纳入兼容名单，未直接复制实现。",
    },
    {
        type: "other",
        sourceId: "obsidian-my-obsidian",
        name: "obsidian-my-obsidian 参考仓库",
        description: "自用 Obsidian 聚合插件参考仓库，包含 98 个子功能模块（modules/），是本插件按功能迁移的主要参考来源。",
        author: "alvisliu",
        version: "",
        license: "GPL-3.0 / AGPL-3.0（聚合）",
        url: "",
        tags: ["参考仓库", "Obsidian 插件"],
        feature: "全部 Obsidian 功能参考",
        status: "referenced",
        note: "左侧「参考源」可修改本地路径；扫描模块后会补全各模块本地路径与版本。",
    },
    {
        type: "other",
        sourceId: "logseq",
        name: "Logseq",
        description: "块大纲与双向链接笔记应用，参考其块编辑、大纲交互与行为级实现。",
        author: "",
        version: "",
        license: "",
        url: "https://github.com/logseq/logseq",
        tags: ["其他参考", "大纲"],
        feature: "Logseq 式块大纲 / calc 语法",
        status: "referenced",
        note: "仅作行为与交互参考，未复制源码。",
    },
    {
        type: "other",
        sourceId: "silverbullet",
        name: "SilverBullet",
        description: "Markdown 知识管理工具，参考其行为与交互实现。",
        author: "",
        version: "",
        license: "",
        url: "https://github.com/silverbulletmd/silverbullet",
        tags: ["其他参考"],
        feature: "行为级交互参考",
        status: "referenced",
        note: "仅作行为与交互参考，未复制源码。",
    },
    {
        type: "other",
        sourceId: "syncthing",
        name: "Syncthing",
        description: "开源持续文件同步工具，参考其忽略规则语法、文件版本保留器与同步配置项，按功能并入本插件局域网同步。",
        author: "Syncthing Contributors",
        version: "v2.2.1-rc.1-1-g3875bc416",
        license: "MPL-2.0",
        url: "https://github.com/syncthing/syncthing",
        tags: ["参考仓库", "文件同步", "局域网同步"],
        feature: "0.6.690 参考 Syncthing 共享根文件监听与异步 IO 行为（无新增可迁移提交；复核本地 3875bc416 / 远端 3660f2d62）：局域网共享根监听启动/重试目录检查与 change 事件元数据过滤改为 fs.promises 异步 stat（缺失回退同步），attachRoot 异步化并在 await 后复核监听代际，保留 watchaggregator 聚合、云盘元数据抖动过滤与 rename/删除真实改动语义；0.6.689 参考 Syncthing 同步目录健康检查、文件夹标记、完成脚本与异步 IO 行为（无新增可迁移提交；复核本地 3875bc416 / 远端 3660f2d62）：局域网同步目录健康检查、文件夹标记、完成脚本扫描与未知目录自动接收改为 fs.promises 异步辅助（缺失回退同步），findRoot 改为 async 并在全部同步服务端路由 await，保留忽略/待确认/自动接受与根目录登记语义；0.6.688 参考 Syncthing 异步路径边界校验、文件↔目录冲突改名与只读目录恢复语义（无新增可迁移提交；复核本地 3875bc416 / 远端 3660f2d62），同步路径守卫与冲突准备改为 fs.promises 异步：新增异步 lstat/access/realpath/根边界复核/父级守卫/读取守卫/最终项跟随/写路径冲突准备/只读父目录恢复 helper，nativeSyncFs、同步服务端读写/删除/改名/协作/归档与扫描哈希任务全部迁移并异步恢复只读目录，保留同步回退与既有根边界/符号链接语义；0.6.687 参考 Syncthing 异步写入与原子替换语义（无新增可迁移提交；复核本地 3875bc416 / 远端 3660f2d62），同步服务写入与分片提交落盘改为 fs.promises 异步：新增异步分片检查/独占临时写/无跟随覆盖写/异步 fsync/异步清只读 helper，/write 整文件与分片提交、/write-bin、/upload-status、collab/push 与拉取 commitPart 全部接入，保留根边界与符号链接语义；0.6.686 参考 Syncthing 异步接收初始化与 os.Root 根目录边界保护语义（无新增可迁移提交；复核本地 3875bc416 / 远端 3660f2d62），临时接收接受流程改为 acceptLanTempTransferAsync：目录创建改用 fs.promises、边界校验改用 lanTempAssertNativePathWithinRootAsync 并在创建暂存目录前拦截预置符号链接/junction、失败异步清理，同步入口保留兼容；0.6.685 参考 Syncthing 过期临时文件清理（KeepTemporariesH 同级语义）与异步 IO 行为，清理过期临时产物的本地目录检查/readdir/stat/递归删除改为 fs.promises 异步实现并保留同步回退（插件自身审计，无新增 Syncthing 参考项）；0.6.684 参考 Syncthing 原子落盘、路径边界保护（os.Root 同级语义）与同名冲突处理，临时接收落盘目标解析、父级同名冲突/同名递增/覆盖策略与根目录边界校验改为 fs.promises 异步实现并保留同步回退，共享下载时间回写改为异步（插件自身审计，无新增 Syncthing 参考项）；0.6.683 参考 Syncthing 原子落盘、元数据保护与清理语义，临时接收收尾的空文件创建、目录创建、落盘、mtime/atime 纳秒回写与暂存目录清理改为 fs.promises 异步实现并保留同步回退（插件自身审计，无新增 Syncthing 参考项）；0.6.682 参考 Syncthing 异步流式传输、原子落盘与可取消语义，共享下载客户端接收分片改为 fs.promises 异步写入，临时文件清理/目录创建/落盘改为异步实现并保留同步回退（插件自身审计，无新增 Syncthing 参考项）；0.6.681 参考 Syncthing 异步流式传输与可取消语义，临时接收侧整文件/分片上传改为 fs.promises 异步流式写入与异步校验、私有临时传送分片改为异步追加并保留同步回退（插件自身审计，无新增 Syncthing 参考项）；0.6.680 参考 Syncthing 异步分片传输与可取消语义，临时发送上传分片读取改为 fs.promises 异步读取并支持 AbortSignal 取消与句柄清理（插件自身审计，无新增 Syncthing 参考项）；0.6.679 参考 Syncthing 扫描/预检异步与可取消语义，临时发送在发起会话前的可读性预检改为异步 stat/open 并支持 AbortSignal 取消、事件循环让出与周期进度（插件自身审计，无新增 Syncthing 参考项）；0.6.678 参考 Syncthing 校验/扫描异步与可取消语义，临时发送 SHA-256 校验和计算改为异步分片读取并支持 AbortSignal 取消、让出事件循环与句柄清理（插件自身审计，无新增 Syncthing 参考项）；0.6.677 无新增 Syncthing 参考项（共享下载启动扫描进度/取消、取消保留旧共享与真正异步 fs.promises 扫描为插件自身审计，延续 Syncthing 扫描可取消语义）；0.6.676 无新增 Syncthing 参考项（临时发送/共享目录扫描异步分片、周期进度与取消为插件自身审计，参考 Syncthing 扫描器可取消语义）；0.6.675 无新增 Syncthing 参考项（HTTP 长时上传超时修正为插件自身审计，参考 Syncthing/LocalSend 流式上传不设整请求总时限的行为）；0.6.674 无新增 Syncthing 参考项（临时收发纳秒级文件时间戳保真来自 LocalSend ff2995c9）；网页互传一次性免 PIN 登录令牌（0.6.673：参考 Syncthing 9da9c11ef magic token，「在浏览器打开」签发 10 秒有效/最多 5 个一次性令牌，消费后签发会话 Cookie 并 307 重定向去除 URL 中的 token，无效/重复/过期同样去 token 后按原流程要求 PIN）；网页互传会话 Cookie 路径与有效期可配置（0.6.672：参考 Syncthing 987e63117 SessionCookiePath / SessionCookieDuration，浏览器网页互传 PIN 通过后签发 HttpOnly; SameSite=Lax 会话 Cookie，路径/有效期可配置，HTTPS 加 Secure，每次请求滑过期，最多 25 个活跃会话，改 PIN/关闭网页互传/导入配置/手动清除即失效）；出站 HTTP/HTTPS CONNECT 代理（0.6.671：参考 Syncthing dialer 84c6b3791，局域网同步主动出站请求可经 http/https 代理建立 CONNECT 隧道，支持 Basic 认证、排除主机直连、代理失败不回退、重定向拒绝与移动端明确提示）；局域网同步增强（忽略规则 / 版本保留 / 回收站按天清理 / 限速 / 传输顺序 / 入站并发预算 / 设备级入站请求预算 / 任务本机监听开关 / 重连间隔 / 监听地址 / 局域网网段 / 允许远端网段 / 写时复制复制方式 / 工作空间磁盘余量 / 远端设备名覆盖 / Unicode 路径折叠 / 拉取待写入预算 / 后台低优先级 / 符号链接越界防护 / 只读文件目录写入兼容 / 文件目录类型冲突保护 / 冲突副本兼容清理 / 设备暂停 / 任务与设备分组 / 文件夹摘要统计 / 并发写入上限 256 / 失败项跟踪与重试（Failed Items） / IPv6 组播设备发现 / 全部暂停与继续 / 会话传输流量统计 / 文件夹健康检查 / 无效文件名统计排除 / 文件夹完成度百分比 / 最近变更 / 本机监听异常展示 / 运行态运行时长与内存快照 / 仅拉取本机变更统计 / 服务监听状态 / 最近连接尝试 / 发现错误 / 系统错误日志 / 待确认访问与待确认共享目录 / 设备统计与文件夹统计 / 对端完成度与总体同步进度 / 根目录 .stignore 忽略规则编辑与路径测试 / 文件夹状态快照与详情窗口（/rest/db/status、FolderStatus） / 待处理项/对端还需/仅拉取本机变更清单（/rest/db/need、/rest/db/remoteneed、/rest/db/localchanged） / 发现缓存快照（/rest/system/discovery） / 历史版本批量恢复（Restore Versions）） / 传输压缩（DeviceConfiguration.Compression：never/metadata/always、gzip+base64 应用层压缩与统计） / 文件夹状态本机与全局不一致提示（/rest/db/status、FolderStatus） / 外发 User-Agent 与显式 Connection: close / 可选 HTTPS 仅允许 TLS 1.3 / prepare-upload 协议边界校验与令牌键原型污染防护 / gzip 解压体积上限 / HTTP 客户端响应体上限与截断检测（默认 64 MiB） / 外部版本命令凭证类环境变量过滤 / 同步服务端入站请求体边界（声明长度预检 413 / 分块累计限流 / 连接中断收口 / Expect: 100-continue 预检） / 共享根读取与 stat 无跟随路径边界（父级/最终项符号链接与目录联接拒绝、O_NOFOLLOW 打开并复查、非普通文件拒绝） / 分片临时文件独占新建与断点续传无跟随追加 / 原子写临时文件 wx 独占与覆盖不跟随最终项链接 / 临时接收与共享下载磁盘余量保护（256MB 兜底 + 可配置最小余量、507 回包） / 可取消的网页互传上传（取消按钮中止当前上传 XHR 与等待确认请求，并通知接收方 /v2/cancel 清理会话） / 任务级忽略对端删除（FolderConfiguration.IgnoreDelete：忽略远端删除保留本端与基线、不写忽略标记、不计需处理项，本端修改重推、本端删除仍传播） / 对端 /list 扫描失败路径保护与 scanErrors 回传 / 共享根监听事件聚合与最长等待（参考 Syncthing watchaggregator） / 外部版本命令模板注入防护（参考 97cb72a60 / 733f63592） / 临时收发根目录约束与符号链接防护（参考远端 main 738262989 os.Root） / 局域网出站 HTTP 响应收口与短生命周期请求清理（参考 d71087490 / 05b6704ef） / 自定义 HTTPS 证书/私钥校验与失败回滚口径（本轮参考 Syncthing Android da8016d1；Syncthing 上游无新增提交） / 局域网发现跳过点对点/蜂窝/隧道与不支持组播网卡（参考 801ef0e22 / b7b494b7c） / 自定义 HTTPS 证书公钥类型兼容校验（仅允许 RSA 与 EC P-256/P-384，拒绝 Android 无法连接的 Ed25519/Ed448/EC P-521 等，参考 Syncthing Android 95c05aa5） / 公告应答探测有界并发池与队列背压（8 并发 + 64 排队，洪峰丢弃最新 queue-full，参考 LocalSend bbb308ce） / HTTP/HTTPS 服务端 clientError 畸形请求返回 400 并继续监听（参考 LocalSend d1075458） / 对端 /list 清单严格协议校验（files 缺失/非法路径根级扫描错误 fail-closed，畸形单条目路径级扫描错误，兼容未知体积 -1 与未知/浮点时间，参考 6606e6b4d 严格校验思路） / 同步根分段折叠相对解析（Windows 大小写/长 s/NFC/NFD 折叠不误判越界，参考 8b76c4fae） / 暂停连接失败拨号隐藏（参考 421505891） / 监听防抖与最长等待秒值整数毫秒换算与定时器上限钳制（参考 9bb4747df）",
        status: "included",
        note: "0.6.690 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐共享根监听目录检查与元数据事件过滤异步化，不涉及同步协议变更；0.6.689 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐局域网同步目录健康/标记/完成脚本与未知目录接收异步化，不涉及同步协议变更；0.6.688 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐局域网同步路径守卫与冲突准备异步化，不涉及同步协议变更；0.6.687 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐局域网同步写入与分片提交落盘异步化，不涉及同步协议变更；0.6.686 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐临时接收接受流程异步化，不涉及同步协议；0.6.685 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐过期临时产物清理异步化，不涉及同步协议；0.6.684 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐接收目标解析与共享下载时间回写异步化，不涉及同步协议；0.6.683 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐临时接收落盘/时间回写/清理异步化，不涉及同步协议；0.6.682 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐共享下载客户端接收流式写入与落盘异步化，不涉及同步协议；0.6.681 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐临时接收侧流式写入与校验异步化，不涉及同步协议；0.6.680 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐临时发送上传分片读取的异步化、取消与文件句柄关闭，不涉及同步协议；0.6.679 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐临时发送可读性预检的异步化、批量进度、让出事件循环、中途取消与文件句柄关闭，不涉及同步协议；0.6.678 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮基于插件自身审计补齐临时发送校验和计算的异步分片读取、分片间让出事件循环、中途取消与文件句柄关闭，不涉及同步协议；0.6.677 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮共享下载启动扫描接入异步 fs.promises.readdir/stat（纳秒时间仍保真）、周期进度与 AbortSignal 取消，取消/预取消均保留既有共享快照，不涉及同步协议；0.6.676 复核 Syncthing 本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；本轮临时发送/共享目录扫描异步让出与取消为插件自身审计（同步递归阻塞事件循环且无法响应取消），参考 Syncthing 扫描器可取消语义，不涉及同步协议；0.6.675 复核 Sync，无新增可迁移功能提交；本轮 HTTP 长时上传超时修正与空闲连接回收基于插件自身审计（Node 默认 requestTimeout=300000 会误杀慢速流式上传），参考 Syncthing/LocalSend 流式上传行为，不涉及同步协议变更；0.6.674 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮临时收发纳秒级时间戳增量来自 LocalSend ff2995c9，不涉及同步协议；0.6.673 参考 Syncthing 既有提交 9da9c11ef（feat(api): magic token authentication from syncthing browse）补齐网页互传一次性免 PIN 登录令牌、消费建会话 Cookie、307 去 token 重定向及诊断统计；0.6.672 参考 Syncthing 既有提交 987e63117（feat(config): allow setting session cookie path/duration）补齐网页互传会话 Cookie 路径与有效期配置、会话签发/复用/过期/清除及备份诊断；0.6.671 复核本地 HEAD 3875bc416、远端 main b8f60677f，补齐既有提交 84c6b3791（dialer HTTP/HTTPS CONNECT 代理）在局域网同步出站请求上的支持；0.6.670 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮增量来自 LocalSend 后台发送逐文件状态与失败文件重试，不涉及同步协议；0.6.669 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮增量来自 LocalSend 自动接收完成打开文件倒计时弹窗，不涉及同步协议；0.6.668 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮增量来自 LocalSend 无法打开文件提示弹窗，不涉及同步协议；0.6.667 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮参考 LocalSend SecurityDebugPage/VerifyPage 补齐既有自定义 HTTPS 证书/密钥校验、应用后指纹核验与失败回滚能力的用户界面入口，不涉及同步协议；0.6.665 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮增量来自 LocalSend 旧版文本消息兼容与 256 字节标签截断，不涉及同步协议；0.6.663 参考 LocalSend packages/core/src/http/client/scoped_host.rs 与 url.rs 补齐 IPv6 链路本地作用域地址支持：scoped IPv6 合成主机名编解码（fe80::1%3 <-> fe80--1s3.scoped.localsend.internal）、发现纯 IPv6 链路本地回退保留数值 scope、formatLanHostForUrl 输出合成主机/formatLanHostForDisplay 展示 [fe80::1%3]、第三方互传桌面端 HTTP/HTTPS 上传下载还原带 scope 主机与合成 Host 头、局域网同步合成主机 Node HTTP 直连，11 项自检；0.6.662 网页互传新增中英双语 i18n（/i18n.json 双语字典、?lang/Cookie/Accept-Language 协商、上传/下载/403 页面与动态状态本地化、语言切换、Content-Language/Vary/Set-Cookie、8 项自检）；0.6.661 网页互传新增 PWA 清单/图标/Service Worker 离线壳（清单含独立窗口、主题色与上传下载快捷方式，三类页面接入 manifest/图标/SW 注册，CSP 增加 manifest-src/worker-src，导航与翻译网络优先回退缓存、API/Range 直连，静态资源在网页互传关闭时仍可访问，9 项自检）；0.6.660 网页互传上传页新增浏览器端 8 MiB 分片与断点续传（offset 追加、409 偏移重发、半途截断重写、跨分片 SHA-256 校验与传统整文件上传兼容、8 项自检）；0.6.659 参考 LocalSend 提交 c95a1893（reduce receive history size to 30 items）：临时接收历史保留条数由硬编码 500 改为设置页可配置（默认 500，范围 1~5000，可设 30 对齐精简上限），读取/写入/列表/移除按当前配置即时裁剪，备份/诊断接入与 6 项自检；0.6.658 参考 Syncthing OptionsConfiguration 的 ConnectionLimitEnough / ConnectionLimitMax（提交 0b193b76c，0 = 不限）思路与第三方互传客户端 HTTP 连接限额：同步服务总连接数、单 IP 连接数改为设置页可配置，默认仍 64 / 8，范围 1~1024，0 = 不限，回环地址不限单 IP；0.6.657 参考 Syncthing 既有提交 7a76685d7（increase default delete retention to 15 months）与 DBDeleteRetentionInterval：删除墓碑保留期改为全局可配置，默认 455 天（10920 小时 ≈ 15 个月），0 = 永久保留，正数最低 1 天；0.6.656 参考 Syncthing 既有提交 b19b5c95d（lib/connections: Announce LAN addresses by default (fixes #6928) (#6896)）与 Options.AnnounceLANAddresses：设置页新增「发现公告携带本机地址」开关（默认开启；关闭后局域网发现公告省略 addrs 字段，对端按数据包来源地址识别，不影响手动地址/连接串与监听地址）；0.6.655 参考 Syncthing 既有提交 d037681fd（fix: improve conflict detection by tracking previous file hash (fixes #10349) (#10351)）：/list 附带上一版内容哈希 prevHash（仅变化文件附带并校验格式），双向同步两侧都改时若对端 prevHash 等于本机当前哈希则直接拉取不产生冲突；0.6.654 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；296546 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，本轮参考既有 DeviceConfiguration.RemoteGUIPort：在现有 src/utils/lan-links.ts、src/components/lan-links-dialog.ts、src/index.ts 的连接方式配置中新增 remoteGuiPort（1~65535，空/0=未设置）与网页互传打开入口（连接 URL 主机 + 端口构造 http/https 根地址，支持 IPv6 与无协议地址，无效时隐藏入口），引入者导出/应用清单携带该字段；另复核 5313c75eb 已回退 7189a3ebf/6ed4cca69 的自动 hashers 目录分摊，现有 0.6.640 公式与最新上游一致，保持不改；0.6.652 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，本轮参考 Syncthing Android 既有提交 66cfe60e（feat(RestApi): Trigger versioning cleanup every 10th app start to save resources (#271)）：在现有 src/api/lan-sync.ts、src/index.ts 中新增启动版本清理（lan-sync-version-startup.json 持久化启动计数，安全整数回卷，仅第 10 次启动强制修剪 simple/trashcan/staggered 任务的过期版本并删除归档/空目录，同步更新清理时间戳；none/external 跳过，非第 10 次不扫描版本目录）；复核 07d38db0（markerName/scanProgressIntervalSec/pullerPauseS/disableSparseFiles/设备链接速率与请求上限等字段）已在现有任务配置、设备链接与同步运行时覆盖，未迁移 native GUI/连接状态模型；0.6.651 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，本轮参考 Syncthing 既有提交 7c07610ab（fix: allow deleted files to win conflict resolution）：在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts 与 src/index.ts 中为双向局域网同步任务新增 deleteConflictWins 开关（默认关闭，保留既有远端删除+本机修改推送重建对端的安全边界）；开启后对端已删且本机已改按删除↔修改冲突处理，默认删除获胜并先把本机修改另存本地冲突副本（已是冲突副本不套娃），写入删除墓碑，预览与逐项 skip/keepLocal 选择生效，仅推送方向不自动删本机；任务对话框文件夹行为新增复选框；新增 lanSyncDeleteConflictWins0651ForTest 7 项自检与 hook；同时复核 466857ae7（引入者仅介绍与引入者共享目录的设备）因插件连接方式为全局设备连接模型、无 Syncthing 每文件夹设备成员配置，语义不可直接映射，未迁移；0.6.650 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，本轮参考既有提交 e4d08b336（fix(config): remove extraneous defaults setting while unmarshalling folder options），在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts 与 src/index.ts 中新增 mergeLanSyncTaskEdits 并用于任务对话框 collectEditor：以现有任务为基底应用表单补丁，保留 collabPollMs、xattrFilter 及未来新增字段，显式 undefined 仍清空可编辑项；新增 lanSyncTaskEdit0650ForTest 4 项自检与 hook；同时复核 bb19c017a/fafc3ba45/e3424ad50/0395cf2bc 等既有提交已由现有临时文件错误传播、全零分片创建、同步运行状态与跨平台属主模型覆盖或不适用；0.6.649 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677f，本轮参考既有提交 0b0b2143e（属主相等判定放宽修正），在现有 src/api/lan-sync.ts 中修正 lanSyncOwnershipEquals：UID/GID 同时相等或属主/属组名称同时相等且非空即视为同一属主，解决两端 Name→UID 映射不同导致的反复变化判定与 Receive Only 误报；部分字段负载仍退回严格字段一致保持兼容；新增 lanSyncOwnership0649ForTest 6 项自检并由 index.ts 暴露 hook；0.6.648 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，本轮参考既有提交 932b4ce9b（不向其他设备宣告不受信任设备），在现有 src/utils/lan-links.ts、src/api/lan-sync.ts 与 src/index.ts 中合入引入清单隔离：引入者导出的 introductions 不再包含 untrusted 链路及其字段，导入时跳过旧版 untrusted 条目，更新引入链路时保留本地 untrusted 标记且不自动开启自动接受目录，旧版自动引入的不受信任链路按缺失去留清理；更新 lanSyncIntroducer0647ForTest 期望并新增 lanSyncIntroducerUntrusted0648ForTest 4 项自检；0.6.647 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，本轮参考既有 lib/config/deviceconfiguration.go 的 DeviceConfiguration.Introducer / SkipIntroductionRemovals / IntroducedBy 与 lib/model/model.go 的设备引入语义，在现有 src/utils/lan-links.ts、src/api/lan-sync.ts、src/api/lan-sync-diagnostics.ts、src/components/lan-links-dialog.ts 与 src/index.ts 中合入设备级引入者、引入清单 ping 响应与自动引入/更新/移除链路（SkipIntroductionRemovals、IntroducedBy、不受信任互斥、连接方式对话框与诊断）；0.6.646 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，本轮参考既有 lib/config/deviceconfiguration.go 的 DeviceConfiguration.AutoAcceptFolders / IgnoredFolders 与 lib/model/model.go 的 handleIntroductions / AutoAcceptFolders 语义，在现有 src/utils/lan-links.ts、src/api/lan-sync.ts、src/api/lan-sync-diagnostics.ts、src/components/lan-links-dialog.ts 与 src/index.ts 中合入设备级自动接受共享目录与忽略目录（入站未知 rootId 自动建共享根、忽略目录抑制待确认、不受信任互斥、连接方式对话框与诊断）；0.6.645 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，本轮参考既有 lib/config/deviceconfiguration.go 的 DeviceConfiguration.AllowedNetworks 与 lib/connections/service.go / IsAllowedNetwork，在现有 src/utils/lan-links.ts、src/api/lan-sync-discovery.ts、src/api/lan-sync.ts、src/api/lan-sync-diagnostics.ts、src/components/lan-links-dialog.ts、src/index.scss 与 src/index.ts 中合入设备级允许网络（连接方式 allowedNetworks、!拒绝首命中规则、出站/入站校验与诊断）；0.6.644 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，本轮参考既有 lib/config/deviceconfiguration.go 的 DeviceConfiguration.Untrusted、lib/config/config.go 的 ensureNoUntrustedTrustingSharing 与 lib/model/model.go 的 ccCheckEncryption，在现有 src/utils/lan-links.ts、src/api/lan-sync.ts、src/api/lan-sync-runtime.ts、src/api/lan-sync-diagnostics.ts、src/components/lan-sync-dialog.ts、src/components/lan-links-dialog.ts、src/index.scss 与 src/index.ts 中合入不受信任设备链路（连接方式 untrusted、任务加密约束、保存/运行校验与诊断）；0.6.643 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677（远端包含 738262989 os.Root 文件系统访问限制等提交，本地未拉取），本轮参考既有 lib/config/folderconfiguration.go 的 FolderConfiguration.FolderTypeReceiveEncrypted / EncryptionPassword 与 lib/model 中接收端加密目录语义，在现有 src/api/lan-sync-crypto.ts、src/api/lan-sync.ts、src/api/lan-sync-diagnostics.ts、src/components/lan-sync-dialog.ts 与 src/index.ts 中合入接收端加密镜像（.lanenc 密文与加密索引、4 MiB 分块 AES-256-GCM、RemoteFs 包装与接收端守卫）；0.6.642 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677（远端包含 738262989 os.Root 文件系统访问限制等提交，本地未拉取），本轮参考既有 lib/config/folderconfiguration.go 的 FolderConfiguration.BlockIndexing / CrossFolderBlockReuse、lib/protocol/bep_fileinfo.go 的 BlockSize 与 lib/model/folder_sendrecv.go 的 blockReuseFilesystems 语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts、src/api/lan-sync-agent.ts 与 src/index.ts 中合入块索引与跨文件夹块复用（含 /api/lan-sync/blocks 与 agent blocks）；0.6.641 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677（远端包含 738262989 os.Root 文件系统访问限制等提交，本地未拉取），本轮参考既有 lib/config/folderconfiguration.go 的 FolderConfiguration.Copiers 与 lib/model/folder_sendrecv.go 的 defaultCopiers=2、Copiers=min(Copiers, 2×NumCPU) 语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入任务级拉取文件并发（copiers）；0.6.640 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 lib/config/folderconfiguration.go 的 FolderConfiguration.Hashers 与 lib/model/model.go 的 model.numHashers 语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入任务级扫描哈希并发（hashers）；0.6.639 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 lib/config/deviceconfiguration.go 的 DeviceConfiguration.NumConnections 语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入任务级分片并行拉取连接数（numConnections）；0.6.638 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 FolderConfiguration.BlockPullOrder 与 lib/model/blockpullreorderer.go 语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入任务级块拉取顺序（blockPullOrder）；0.6.637 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 FolderConfiguration.IgnorePerms 与 protocol.FileInfo.NoPermissions 语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入任务级忽略权限位（ignorePermissions）；0.6.636 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 FolderConfiguration.DisableSparseFiles、protocol.BlockInfo.IsEmpty 与 folder_sendrecv.go 拉取全零块跳过写盘/稀疏文件语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入全零分片零传输与稀疏落盘（含兼容协商与任务开关）；0.6.635 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 FolderConfiguration.SyncXattrs / SendXattrs / XattrFilter、ScanXattrs / IgnoreXattrs、xattrsEqual 与 basicfs_xattr_unix.go、platform_common.go、lib/protocol/bep_fileinfo.go 中的扩展属性采集/过滤/应用语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入 POSIX 扩展属性同步（仅桌面 Linux/macOS 生效、默认关闭）；0.6.634 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 FolderConfiguration.SyncOwnership / SendOwnership、ScanOwnership / IgnoreOwnership 与 folder_sendrecv_unix.go、lib/fs/platform_common.go、lib/scanner/walk.go 中的属主采集/应用语义，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入跨设备属主/属组元数据同步（仅桌面 Linux/macOS 生效、默认关闭）；0.6.633 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有提交 ab9197487（fix(model): ensure parent ownership is copied properly）与 FolderConfiguration.CopyOwnershipFromParent，在现有 src/api/lan-sync.ts、src/components/lan-sync-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 中合入新建目录/拉取文件沿用父目录属主与任务级开关（仅桌面 Linux/macOS 生效、默认关闭）；0.6.632 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有实现（lib/config/folderconfiguration.go IgnorePerms、lib/model/folder_sendrecv.go FileInfo.Permissions、lib/fs 写盘权限处理），在现有 src/api/lan-sync.ts 与 src/index.ts 中合入 POSIX 权限位（0o777）清单传输、写盘应用与基线变更判定；0.6.631 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有提交 d7df27a36（fix(model): correctly handle receive-only changed directories），按文件级模型在现有 src/api/lan-sync.ts 的 runThreeWaySync 中将“仅拉取任务本机改动与远端/全局内容一致时自动并回基线，不再永久计入本机变更”并入；0.6.630 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增同步/收发相关提交；0.6.629 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677（无新增同步/收发相关用户提交）；本轮参考 Syncthing 既有提交 3993f62be（待确认设备/文件夹通知移除提示说明再次访问会重新出现）与 ab9b11749（密码输入禁用自动填充），改进待确认移除提示与局域网令牌/连接串输入防自动填充；0.6.628 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677（无新增同步/收发相关用户提交）；本轮参考 Syncthing 既有提交 c8c38f735（仅在本机有 Receive Only 改动且空闲时提供还原本地更改），改进仅拉取任务还原本地更改按钮可用态与原因提示；0.6.627 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677（无新增同步/收发相关用户提交）；本轮参考 Syncthing 既有提交 f57e92c20（pull 仅在 changed==0 且 pullErrNum==0 时视为成功），统一同步收尾完成态判定与文案；0.6.626 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677（无新增同步/收发相关用户提交）；本轮增量来自 Syncthing Android b29ca0e3（Runnable 日志常量内存裁剪）；0.6.625 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677（无新增同步/收发相关用户提交，GitHub 443 暂不可达）；本轮增量来自 LocalSend 2733c962（接收页刷新不跳回顶部）；0.6.624 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677（无新增同步/收发相关用户提交）；本轮增量来自 LocalSend f39ee29b（收藏编辑预填与取消确认）；0.6.623 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677f：无新增与局域网同步/收发相关的用户功能提交；本轮增量来自 LocalSend c493a4fa（LocalSend v2 已完成文件幂等重传复用原保存路径）；0.6.622 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677f：无新增提交或可迁移用户功能；本轮增量来自 LocalSend e05d12a9 / 84b17d4b / 0b4639ad（私有临时传送取消中断与对端会话清理）；0.6.621 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main b8f60677f（新增 PR metadata/labeler 构建提交、依赖提交与 738262989 os.Root，os.Root 根目录约束语义已在 0.6.595 迁移）：无新增核心可迁移项；本轮增量来自 LocalSend 02e478ec 与 22d6f2b7（临时传送进度节流）；0.6.620 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 可迁移提交，增量来自 LocalSend 既有提交 fba682ff 与 6192d439（无已选文件时选设备/地址/收藏/链接分享自动弹文件选择器）；0.6.619 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 可迁移提交，增量来自 LocalSend 既有提交 8bd9a1d8（DNG 识别为图片）与 89881acb 重命名语义示例一致性；0.6.618 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 可迁移提交，增量来自 Syncthing Android 既有提交 9995624e 的备份密码显示/隐藏切换；0.6.617 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 可迁移提交，增量来自 Syncthing Android 既有提交 b9618ac6 的导入配置后基线重置；0.6.616 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 可迁移提交，增量来自 Syncthing Android 既有版本总大小上限提交 394749ea 的小数 MiB 部分；0.6.615 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 可迁移提交，增量来自 Syncthing Android 既有最低电量运行条件提交 095976dd；0.6.614 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 局域网同步可迁移提交，增量来自 LocalSend 既有剩余时间按天展示提交；0.6.613 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 局域网同步可迁移提交，增量来自 LocalSend 既有 visualId 识别码展示；0.6.612 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：参考既有 cleanByAgeAndSize（lib/versioner/util.go）的 dirTracker.deleteEmptyDirs 在插件内补齐版本清理后递归移除空目录，统一同归档时间按相对路径/归档路径稳定排序与 MiB 口径；0.6.611 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；测速阈值与回车确认属于局域网临时互传交互对齐，不涉及 Syncthing 同步协议；0.6.610 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；发送页扫描取消为局域网临时互传交互对齐，不涉及 Syncthing 同步协议；0.6.609 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；身份验证入口收口为局域网互传安全对齐，不涉及 Syncthing 同步协议；0.6.608 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；自动接收双开关互斥为局域网互传设置一致性修复，不涉及 Syncthing 同步协议；0.6.607 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变（本地落后 2 个提交：os.Root 根约束已在此前 0.6.595 引入，另一条为构建依赖容器镜像）：本轮无新增 Syncthing 桌面端上游提交；发送端文件名 NFC 归一为局域网互传模块能力，不涉及 Syncthing 同步协议；0.6.606 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；临时接收快捷键与路径加固为局域网互传模块能力，不涉及 Syncthing 同步协议；0.6.605 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；同步入站请求头远端设备名仅沿用公开字符串清理辅助函数，不影响同步协议；0.6.604 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；参考既有提交 9bb4747df（浮点等待时长转换）将共享根监听防抖与最长等待的秒值换算为整数毫秒并钳制到 32 位定时器上限 LAN_ROOT_WATCH_MAX_DELAY_MS；0.6.603 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；参考既有提交 8b76c4fae（路径折叠后长度变化导致 relative 误判越界）新增分段折叠相对解析 lanSyncPathRelUnderRoot 并替换同步根边界中的 path.relative 判断，参考既有提交 421505891（暂停设备隐藏拨号错误）新增 filterPausedLanDialStatuses 过滤暂停连接的失败拨号记录；0.6.602 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；将既有协议消息严格一致性校验 6606e6b4d 的思路用于对端 /list 清单边界加固，严格校验响应/files 形态、规范相对路径与条目 size/mtime 数值，非法负载或路径记根级扫描错误 fail-closed，畸形单条记该路径扫描错误并保留基线；0.6.601 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交或可迁移项，重点参考 LocalSend 既有提交 bbb308ce（事件积压时仍应答 register 并完成扫描收尾）与 d1075458（单次 accept/连接失败后继续接受新连接）完善公告探测背压与 HTTP 接收韧性；0.6.600 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交或可迁移项，重点参考 LocalSend 既有提交 b13bbeb3 完善临时收发时间戳保真；0.6.599 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 桌面端上游提交；自定义 HTTPS 证书公钥类型兼容校验参考 Syncthing Android 分支 origin/customHttpsCert 新提交 95c05aa5（refuse key types Android cannot connect to #492）：仅允许 RSA 与 EC P-256/P-384，拒绝 Ed25519/Ed448/EC P-521/secp256k1/未知曲线，keyType 分项检查接入导入前校验、应用/核验与已保存证书加载，旧配置不兼容证书回退自动 RSA-2048；0.6.598 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 上游提交；参考既有提交 801ef0e22（fix(beacon): don't join multicast groups on non-multicast interfaces #10497）与 b7b494b7c（fix(beacon): skip point-to-point interfaces on Android #10504），为局域网发现补齐网卡归类与过滤：显式 multicast:false 判为不支持组播，rmnet/ccmni/pdp/wwan 等蜂窝/点对点网卡与 tun/utun/tap/wg/ppp/p2p/WireGuard/OpenVPN 等隧道网卡跳过，IPv4/IPv6 枚举、广播地址、组播加入、第三方互传公告、IPv6 scope 解析与同网段判定统一过滤，网络接口预览显示忽略原因；0.6.597 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989 未变：本轮无新增 Syncthing 上游提交；复用既有短生命周期客户端/响应收口与根约束口径，重点参考 Syncthing Android da8016d1 加固本机自定义 HTTPS 证书校验与应用后回滚（64 KB 限制、拒绝加密私钥、算法比对、分项校验、实际指纹核验与失败恢复）；0.6.596 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989：本轮从既有提交 d71087490（chore: fix a couple of unclosed http connections）与 05b6704ef（fix: use global short lived HTTP client）提取连接生命周期语义，补齐不消费正文的局域网/守护进程响应释放、代理取消信号监听与计时器清理，以及第三方互传 v2 上传空闲超时/早响应停传；0.6.595 复核 Syncthing 本地参考 HEAD 3875bc416、远端 main 738262989：本轮参考远端新增 738262989 fix: use os.Root to restrict filesystem access (#11021)，将同步侧已有的真实路径根约束口径补齐到临时收发（接收落盘/暂存分片/共享下载读取），新增 lanTempAssertNativePathWithinRoot 与 25 项桌面真实链接自检（移动端 6 项纯路径断言），移动端安全约束仅在桌面端原生 fs 路径生效；0.6.594 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地参考 HEAD 3875bc416、远端 main 738262989 未变）：参考 97cb72a60 外部版本命令安全校验与 733f63592 空命令处理，为 external 版本归档命令增加占位符与 shell 特殊字符同参数拒绝（外层整参数引号剥离后仍安全）、空命令/空引号/未闭合引号中文报错，运行前与任务保存时双重校验，新增 14 项纯逻辑/运行时自检；0.6.593 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地参考 HEAD 3875bc416、远端 main 738262989 未变）：参考 lib/watchaggregator 为共享根服务端监听加入事件聚合、防抖最长等待与超限折叠（重复路径 change/remove 合并 mixed、祖先目录覆盖子路径、单目录 128/整根 512 折叠、持续事件到最长等待强制推进版本，监听重连/停止取消定时器），新增 13 项纯逻辑自检；0.6.592 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变，远端 main 仍 738262989）：参考既有 scanErrors 失败项模型补齐对端版本，/api/lan-sync/list 与设备隧道列表回传 scanErrors/scanErrorsTruncated，根读取失败直接报错不返回空清单，含扫描错误不缓存；客户端把对端扫描失败路径按状态未知跳过并保留基线、不镜像删除/拉取/推送，重命名捷径与批量删除保护排除；新增 lanSyncRemoteScanErrorGuard0592ForTest 6 项逻辑 + 8 项集成共 14 项自检；0.6.591 拉取 origin/main 至 738262989（本地参考工作区 HEAD 3875bc416 未变）：参考 738262989（os.Root 限制文件系统访问）补齐 0.6.571 未覆盖的 nativeSyncFs 全路径真实路径复核、无跟随读取/分片/覆盖写与 fsync；0.6.590 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有 scanErrors 失败项模型，本机扫描失败目录/文件在同步主循环跳过并保留基线，不按本机已删除/本地缺少传播删除或拉取；新增 lanSyncScanErrorGuard0590ForTest 8 项自检；0.6.589 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 605fd6d72「fix(ignore): ensure normalization of patterns and paths match」为 glob 忽略规则与匹配路径增加系统原生 Unicode 形式统一（macOS NFD、其余平台 NFC），保留原始规则文本展示；新增 normalizeLanIgnoreUnicode 与 lanSyncIgnoreUnicode0589ForTest 12 项自检；0.6.588 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 f07853b51 与 d6d0181f7 补齐同内容仅补基线捷径的本地扫描快照核验与首轮 mtime 体积前置一致性——新增 lanSyncVerifyScannedLocalItem，firstSyncSameContent/sameContentAcrossSides 返回 same/different/stale，快照过期本轮跳过待重扫且不写文件、不覆盖旧基线，首轮 mtime 捷径仅两侧体积已知且相等才生效，体积不同优先判不同；附 lanSyncShortcutVerify0588ForTest 11 项自检；0.6.587 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 ab8dcf844「fix(protocol): convert panics on bad data to protocol errors」与 f1d631d66「fix(protocol): loosen restriction on size of directory entries」——设备隧道分块写入 writeBegin/writeBlock/writeFinish 严格校验文件大小、偏移、mtime、路径、Base64 与块哈希（lanSyncProtocolError + parseLanSyncWriteSize/parseLanSyncWriteOffset/parseLanSyncWriteMtime/isLanSyncStrictBase64 + normalizeLanTunnelWriteRequest），坏参数统一返回 400 协议错误而不是静默回退 0 或 502，writeFinish 校验完成大小与开始一致，agent WebSocket 失败响应保留 status/code 并由 forwardToAgent 还原；未迁移 Go 块级 FileInfo 模型、目录所有权与内部调度；0.6.586 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 5464970c5「确保版本器归档目录权限」——版本归档父目录逐级映射源目录权限（lanSyncArchiveDirPlan），结构目录默认 0755，归档子目录复制源目录 group/other 位并覆盖 umask、始终补齐当前用户 rwx（lanSyncArchivedDirPerm），已有只读归档目录只补 u+rwx 而不改其他权限位；归档路径仍先做父级符号链接校验，遇到符号链接或文件占用拒绝；未迁移 Go 块级协议与目录所有权 chown；0.6.585 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 6be1ff848「handle zero-size requests」——分片读取显式 length=0 保留为合法零字节请求，不再用 `|| CHUNK_BYTES` 回退整块读取；统一 parseLanSyncReadOffset / parseLanSyncReadLength / planLanSyncReadRange / clampLanSyncRangeWindow 校验范围参数，缺省/空串才用默认长度，负数、小数、非数字、超安全整数直接 400；/api/lan-sync/read、/read-bin 与设备隧道 readRange 对零长度请求不占入站预算、不读取文件内容并返回空 data/size 与真实 total，native/kernel/shared 后端同步支持零长度返回真实 total；未迁移块级协议与 Go 内部调度；0.6.584 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 a5cbeeafe「improve symlink resilience in file shortcut」与 c1d8045d8「allow loading ignore patterns behind symlink」——重命名捷径改名前后校验普通文件并拒绝目录/符号链接/链接目标，源或目标非普通文件时拒绝并回退普通同步；根 .stignore 与 #include 引用文件允许最终项为符号链接（OptFollow），父级链接仍拒绝、打开后 fstat 复查普通文件，普通读取仍 O_NOFOLLOW；未迁移块级协议与 Go 内部调度；0.6.583 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 f7f2e7c70「扫描期间检查取消」与 42db6280e「提前磁盘余量检查」——本端原生/内核/共享存储扫描响应 AbortSignal（遍历目录/文件/hash 阶段检查中止并抛 AbortError 按已取消收尾，内核/共享扫描 finally 复位 agent 扫描状态），runThreeWaySync 把 signal 传入 localFs.scan；doPull 创建分片与 remote.read 前按已知体积预检磁盘余量，不足直接跳过，未知体积保留写后兜底；未迁移 Go context 与块级队列；0.6.582 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 f6428af4c「always expect & validate block hash in requests」与 58d7abfae「严格接收哈希」为设备隧道分块写入协议强制要求并校验 SHA-256 块哈希——发送端按实际分块计算规范 sha256:<64位小写十六进制> 随 writeBlock 传递，HTTP 入口与 agent 写入前分别校验声明格式与分块内容哈希，缺失/格式非法/内容不符均拒绝写盘且不推进进度，旧版未带哈希对端需升级；未迁移块级版本向量/加密块前缀/跨文件夹块复用；0.6.581 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变，远端 main 738262989 已在 0.6.571 审计）：本轮无新增同步迁移项，重点迁移 LocalSend 收藏/最近设备指纹固定校验（179ac170）；0.6.580 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 与远端 main 均无新提交）：本轮无新增同步迁移项，重点迁移 LocalSend 公告应答 register 确认与不可达诊断；0.6.579 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 与远端 main 均无新提交）：本轮无新增同步迁移项，重点迁移 LocalSend 同名文件序号递增去重。0.6.578 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 与远端 main 均无新提交）：本轮无新增同步迁移项，重点迁移 LocalSend 收藏设备别名自动刷新。0.6.577 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 与远端 main 均无新提交）：本轮无新增同步迁移项，重点迁移 LocalSend 分级快速发现语义。0.6.576 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 与远端 main 均无新提交）：本轮无新增可迁移同步能力，重点参考 LocalSend 既有测试补齐网页共享下载单文本文件内联预览。0.6.575 参考本地 Syncthing v2.2.1-rc.1-1-g3875bc416（本地/远端 HEAD 均无新提交）：迁移 FolderConfiguration.IgnoreDelete 语义到局域网同步任务选项 ignoreDeletes——对端发来的删除直接忽略，本端保留文件与基线、不写「对端已删除」标记、不计入需处理项，本端修改后仍推送重建远端、本端删除仍传播；0.6.574 复核本地 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变，远端 main 无新提交）：本轮无新增可迁移同步能力，重点对照 LocalSend Android 补齐本插件移动端第三方互传 HTTP 发送与探测；0.6.573 复核本地 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变，远端 main 无新提交）：参考 Syncthing 可取消传输的交互思路，为网页互传上传页增加逐文件发送进度（XMLHttpRequest upload.onprogress 百分比与已发送/总大小）和随时取消（中止等待确认请求与当前上传 XHR，通知接收方 /v2/cancel 清理会话，剩余文件标记已取消并复位）。0.6.572 复核本地 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变，远端 main 无新提交）：参考既有 MinDiskFree / MinHomeDiskFree 思路，为临时接收（私有临时 offer/upload、第三方 v2 prepare-upload/upload）与 v2 共享下载增加写入前磁盘空间校验（至少保留 256 MB，配置了 lanSyncMinHomeDiskFree 时取更严格值；准备阶段空间不足返回 507，上传前按会话未完成文件剩余总量复查，失败清理暂存与半成品）；移动端与共享目录无法 statfsSync 时跳过。0.6.571 复核本地 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），通过远端 main fetch 审计新提交 738262989「use os.Root to restrict filesystem access」与 28e897921 依赖更新：参考其限定根目录 + O_NOFOLLOW 混合路径沙箱思路，在 Node 侧以父级/最终项 lstat + Unix O_NOFOLLOW 打开后复查实现共享根 `/read`、`/read-bin`、`/stat` 及本机同步读取/stat 无跟随读取，分片临时文件 wx 独占新建与断点续传无跟随追加，原子写临时文件独占新建与覆盖不跟随最终项链接，越界路径返回 403。0.6.570 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：结合既有提交 7eee65afc 的协议入站消息边界与 LocalSend 既有提交 d73532df 的请求体 413 限额思路，为同步 HTTP 服务端补齐声明 Content-Length 预检、分块累计限流、413 不销毁连接、连接中断收口与 Expect: 100-continue 提前 413，并统一所有 JSON/二进制写入路由的状态码映射。0.6.569 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：参考既有提交 604b5e166 / 2d2ffc160 为本地 HTTP 客户端加入响应体声明长度/分块累计上限与截断检测；参考 97cb72a60 为外部版本命令过滤继承环境中的鉴权令牌、密码、API Key、Cookie、Session 与 STGUIAUTH/STGUIAPIKEY 等凭证类变量（保留 PATH/HOME/GIT_AUTHOR_NAME 等常规变量，任务自定义环境变量仍生效）。0.6.568 复核既有提交 7eee65afc（协议入站消息边界校验），为设备隧道与版本通知 WebSocket 增加帧/分片消息上限、64 位长度与 RSV/控制帧/续帧校验，超限以 1009/1002 关闭；同时修复设备隧道心跳超时僵尸连接残留、重连替换与断开时挂起转发请求快速失败。0.6.567 复核既有提交 b8a255cc9（忽略规则裸 **/ 只匹配目录）并修正 compileLanIgnoreRules；复核 7d3ae876b、ed38528d7 已由现有实现覆盖。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-28T21:40",
        referencedFeatures: "0.6.690：无新增 Syncthing 参考项（复核本地 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；共享根监听异步化为插件自身审计（参考 Syncthing 文件监听与云盘元数据抖动过滤语义）；0.6.689：无新增 Syncthing 参考项（复核本地 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；同步目录健康/标记/完成脚本异步化为插件自身审计（参考 Syncthing 文件夹标记、目录健康检查与完成脚本语义）；0.6.688：无新增 Syncthing 参考项（复核本地 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；同步路径守卫与冲突准备异步化为插件自身审计（参考 Syncthing os.Root/根目录边界与文件↔目录冲突改名语义）；0.6.687：无新增 Syncthing 参考项（复核本地 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；同步服务写入与分片提交落盘异步化为插件自身审计（参考 Syncthing 原子写入/fsync/根目录边界保护语义）；0.6.686：无新增 Syncthing 参考项（复核本地 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时接收接受流程异步化为插件自身审计（参考 Syncthing 异步 IO 与 738262989 os.Root 根目录边界保护语义）；0.6.685：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；过期临时产物清理异步化为插件自身审计（参考 Syncthing KeepTemporariesH 过期临时文件清理语义与异步 IO 实践）；0.6.684：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时接收目标解析/边界校验/共享下载时间回写异步化为插件自身审计（参考 Syncthing 原子落盘与路径边界保护语义）；0.6.683：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时接收落盘/时间回写/暂存清理异步化为插件自身审计（参考 Syncthing 原子写盘与元数据保护语义）；0.6.682：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；共享下载接收异步流式写入、原子落盘重试与取消清理为插件自身审计（参考 Syncthing 原子写盘与可取消语义）；0.6.681：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；接收流式写入/校验异步化与句柄关闭为插件自身审计（参考 Syncthing 可取消传输语义）；0.6.680：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时发送上传分片异步读取、取消与句柄关闭为插件自身审计（参考 Syncthing 可取消传输语义）；0.6.679：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时发送批量可读性预检异步化、让出事件循环与取消为插件自身审计（参考 Syncthing 扫描可取消语义）；0.6.678：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时发送 SHA-256 校验和异步分片计算、可取消与句柄关闭为插件自身审计（参考 Syncthing 扫描可取消语义）；0.6.677：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；共享下载扫描异步化、进度与取消为插件自身审计（延续 Syncthing 扫描器可取消语义）；0.6.676：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main 3660f2d62 无新增可迁移功能提交）；临时发送目录扫描异步分片（每 128 条目让出事件循环）、周期进度与 AbortSignal 取消为插件自身审计；0.6.675：无新增 Syncthing 参考项；同步服务 HTTP 超时为插件自身审计修正；0.6.674：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main b8f60677f 无新增可迁移提交）；本轮临时收发纳秒级时间戳保真来自 LocalSend ff2995c9；0.6.673：网页互传一次性免 PIN 登录令牌（参考 Syncthing 9da9c11ef magic token：10 秒有效、最多 5 个淘汰最早项、一次性消费、消费后建会话 Cookie、307 去除 URL token 保留查询参数、改 PIN/关闭/清除即失效）；0.6.672：网页互传 PIN 会话 Cookie（参考 Syncthing 987e63117 SessionCookiePath / SessionCookieDuration：路径与有效期可配置、PIN 通过后签发 HttpOnly/SameSite=Lax Cookie（HTTPS Secure）、无 PIN 凭 Cookie 复用且错误 PIN 仍拒绝、滑过期与永不过期、最多 25 会话淘汰最早项、改 PIN/关闭/导入/手动清除失效、备份与诊断统计）；0.6.671：局域网同步出站 HTTP/HTTPS CONNECT 代理（参考 Syncthing dialer 84c6b3791：设置页代理 URL 与排除主机、openProxyTunnel CONNECT 隧道、Basic 认证、排除直连、失败不回退、重定向拒绝、诊断脱敏与移动端明确提示）；0.6.669：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main b8f60677f 无新增可迁移提交）；0.6.668：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main b8f60677f 无新增可迁移提交）；本轮无法打开文件提示弹窗参考 LocalSend；0.6.667：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main b8f60677f 无新增可迁移提交）；本轮证书身份弹窗参考 LocalSend 并复用既有 Syncthing Android 自定义 HTTPS 证书应用后指纹核验与回滚语义；0.6.665：无新增 Syncthing 参考项（复核本地 HEAD 3875bc416、远端 main b8f60677f 无新增可迁移提交）；本轮文本消息兼容与标签截断参考 LocalSend；0.6.662：网页互传中英双语 i18n 与语言协商（/i18n.json 双语字典、页面与动态状态双语、语言切换、8 项自检）；0.6.661：网页互传 PWA 清单/图标/Service Worker（独立窗口、快捷方式、离线页面壳、API 直连）与 9 项自检；0.6.660：网页互传浏览器端分片上传与断点续传（8 MiB 分片、offset 续传、偏移不一致 409 重发、跨分片校验、整文件上传兼容）与 8 项自检；0.6.659：临时接收历史保留上限可配置（参考 LocalSend c95a1893）——默认 500、范围 1~5000，读取/写入/列表/移除即时裁剪，备份/诊断接入与 6 项自检；0.6.658：同步服务连接限额可配置（参考 Syncthing 0b193b76c ConnectionLimitEnough / ConnectionLimitMax 思路与第三方互传客户端 HTTP 连接限额）——总连接默认 64、单 IP 默认 8，范围 1~1024，0 = 不限，回环不限单 IP，备份/诊断接入与 6 项自检；0.6.657：删除墓碑保留期配置（参考 Syncthing 7a76685d7 DBDeleteRetentionInterval）——默认 455 天、0 永久、正数下限 1 天、备份/诊断接入与 6 项自检；0.6.656：发现公告本机地址开关（参考 Syncthing b19b5c95d AnnounceLANAddresses）——设置页开关、公告报文条件携带 addrs、备份与诊断字段；0.6.655：上一版哈希冲突检测（参考 Syncthing d037681fd PreviousBlocksHash / fix #10349）——/list 返回 prevHash，两侧都改且对端基于本机当前内容修改时直接拉取不冲突；0.6.654：无新增 Syncthing 参考项；318274：连接方式对端网页互传端口（参考 Syncthing DeviceConfiguration.RemoteGUIPort）——remoteGuiPort 规范化/持久化/引入传递，基于连接 URL 主机构造网页互传根地址并打开；0.6.652：启动版本清理（参考 Syncthing Android 66cfe60e）——启动计数持久化、安全整数回卷，每第 10 次启动强制清理所有内建版本器任务的过期版本并删除归档/空目录，更新空闲清理时间戳；非第 10 次不扫描版本目录，none/external 跳过；新增 4 项自检；0.6.651：对端删除优先冲突选项（参考 Syncthing 7c07610ab）——双向任务开启 deleteConflictWins 后，对端已删且本机已改时删除获胜，本机修改先另存冲突副本再删除原路径并写墓碑；默认关闭保持旧行为，预览与逐项 skip/keepLocal 选择生效，仅推送方向不自动删本机；任务对话框新增开关；新增 7 项自检；0.6.650：任务编辑保留未编辑字段（参考 Syncthing e4d08b336）——mergeLanSyncTaskEdits 合并既有任务与表单补丁，保留 collabPollMs/xattrFilter 等未展示字段及未来字段，显式清空项保持覆盖；新增 lanSyncTaskEdit0650ForTest 4 项自检及 hook；0.6.649：属主相等判定放宽（参考 Syncthing 0b0b2143e）——lanSyncOwnershipEquals 在 UID/GID 同时相等或属主/属组名称同时相等且非空时即判为同一属主，修复两端 Name→UID 映射不同导致的扫描/Receive Only 反复判定变化与误报；写入/发送行为不变；部分字段负载退回严格一致保持兼容；新增 lanSyncOwnership0649ForTest 6 项自检及 hook；0.6.648：引入清单不暴露不受信任设备（参考 Syncthing 932b4ce9b）——lanIntroductionsForLink 跳过 untrusted 链路，导出不含其名称/地址/令牌/分组/忽略目录等任何字段；applyLanLinkIntroductions 跳过旧版对端发来的 untrusted:true 条目并计入 skipped，不再自动新增不受信任链路；更新既有自动引入链路时保留本地手工标记的 untrusted 且不自动开启 autoAcceptFolders；旧版自动引入且清单不再列出的不受信任链路按缺失去留清理；更新 lanSyncIntroducer0647ForTest 导出期望；新增 lanSyncIntroducerUntrusted0648ForTest 4 项自检及 hook；0.6.647：设备级引入者与自动引入链路（参考 Syncthing DeviceConfiguration.Introducer / SkipIntroductionRemovals / IntroducedBy）——连接方式 introducer / skipIntroductionRemovals / introducedBy / introducedFromId 解析与序列化（不受信任设备自动清理，introducer 与 skip 仅在非不受信任时保留）；已认证 ping 命中 introducer 链路时响应 introductions 清单（其他电脑端 server 链路，排除自身与手机端，URL/token/pairId 校验、同 token/pairId/URL 去重，untrusted 项清 autoAcceptFolders）；同步任务 ping 后应用清单：按 introducedFromId 更新既有引入链路（role=server、port 留空、autoName=false、endpoint 变化清 lastOkAt、强制清 introducer/skip、保留 introducedBy），缺失时按 intro-<fnvHash> 新增，手动已有同配对/同令牌/同端点跳过，缺失旧引入链路按 skipIntroductionRemovals 保留或移除；连接方式对话框新增输入复选框、列表标签点击切换/提示与不受信任互斥；诊断摘要与 JSON 导出增加引入者/保留引入/自动引入统计与字段；新增 lanSyncIntroducer0647ForTest 5 项自检及 hook；0.6.646：设备级自动接受共享目录与忽略目录（参考 Syncthing DeviceConfiguration.AutoAcceptFolders / IgnoredFolders）——连接方式 autoAcceptFolders 与 ignoredFolders 解析/序列化（逗号或空白分隔、rootId 安全校验、去重保序、最多 128 条）；已认证入站请求未知 rootId 按配对 id/令牌匹配连接方式的 ignore 优先于 auto-accept；命中 ignoredFolders 时既不自动接受也不记待确认；命中 autoAcceptFolders 时在 data/storage/siyuan-virtual-tree/lan-auto-accept/<安全目录段> 建立接收目录并登记独立共享根即时响应；untrusted 与 autoAcceptFolders 互斥；连接方式对话框新增输入、复选框、列表点击编辑/切换与非法输入拒绝；诊断摘要与 JSON 导出及入站接受/忽略统计；新增 lanSyncAutoAcceptFolders0646ForTest 4 项自检及 hook；0.6.645：设备级允许网络（参考 Syncthing DeviceConfiguration.AllowedNetworks）——连接方式 allowedNetworks 解析/序列化（逗号或空白分隔、! 拒绝、去重保序）；CIDR/IP 规范化与按顺序首命中规则（无效规则 fail-closed）；任务匹配含同 pairId 配对组规则组；出站同步/预演与任务级 allowedRemoteNets 取交集校验（主机名 DNS 逐地址、IP 字面量免 Node DNS）；服务端入站按配对 id/令牌校验来源 IP，未命中 403 并计入拒绝统计；连接方式对话框新增输入与列表点击编辑；诊断摘要与 JSON 导出；新增 lanSyncAllowedNetworks0645ForTest 5 项自检及 hook；0.6.644：不受信任设备链路（参考 Syncthing DeviceConfiguration.Untrusted）——连接方式 untrusted 字段与解析/序列化；任务允许规则（接收端加密目录 ReceiveEncrypted，或仅推送 + 加密密码 FolderDevice.EncryptionPassword）；同 pairId 配对组匹配；连接方式对话框勾选/切换与现有任务冲突校验；任务对话框保存校验；同步/预演运行前守卫与自动同步条件跳过；任务摘要、诊断与 JSON 导出展示；新增 lanSyncUntrustedLink0644ForTest 5 项自检与 lanSyncUntrustedLink0644ForTestHook 及 openLanLinksDialog0644ForTestHook；0.6.643：接收端加密镜像（参考 Syncthing FolderConfiguration.FolderTypeReceiveEncrypted / EncryptionPassword）——任务级 folderEncryptionPassword 与 receiveEncrypted；PBKDF2-HMAC-SHA256 派生 256-bit 密钥；4 MiB 明文块 AES-256-GCM（随机 nonce + 标签，AAD 绑定路径/块号）；HMAC-SHA256 路径 id；.lanenc/index.enc 加密索引与 .lanenc/files/<id>.bin 密文；RemoteFs 加密包装支持整文件、分片续传、流式拉取、跨块 readRange、stat/remove；接收端与仅推送方向守卫；错误密码拒绝；任务对话框互斥字段、摘要、诊断与 JSON 导出；新增 lanSyncFolderEncrypt0643ForTest 8 项自检与 lanSyncFolderEncrypt0643ForTestHook；0.6.642：块索引与跨文件夹块复用（参考 Syncthing FolderConfiguration.BlockIndexing / CrossFolderBlockReuse / protocol.BlockSize / blockReuseFilesystems）——任务级 blockIndexing、crossFolderBlockReuse 默认 true；128 KiB 起翻倍至 16 MiB 的块规划；lan-sync-block-index.json 块索引与基线重置清理；/api/lan-sync/blocks 与 agent blocks 能力；拉取大文件按同文件→同任务→跨文件夹顺序复用并校验 SHA-256，未命中合并分片拉取，旧对端回退；任务对话框复选框、摘要、诊断与 JSON 导出；blockReuse 统计；新增 lanSyncBlockIndex0642ForTest 8 项自检与 lanSyncBlockIndex0642ForTestHook；0.6.641：拉取文件并发（参考 Syncthing FolderConfiguration.Copiers / defaultCopiers / 2×NumCPU 封顶）——任务级 copiers（空/0/负数/非法回退 0=自动，默认 2 路；正数向下取整，输入上限 256，运行时按 2×CPU 核数封顶）；显式 copiers 覆盖拉取侧文件并发，未配置时兼容旧任务 maxConcurrentWrites，否则默认 2；推送并发仍由 maxConcurrentWrites 控制；任务对话框「最大并发写入」后新增「拉取文件并发」输入（空/0=自动 2 路，1~256），任务列表摘要、诊断摘要与 JSON 导出展示；新增 lanSyncCopiers0641ForTest 6 项自检与 lanSyncCopiers0641ForTestHook；0.6.640：扫描哈希并发（参考 Syncthing FolderConfiguration.Hashers / model.numHashers）——任务级 hashers（空/0/负数/非法回退 0=自动；Windows/Android/移动端取 CPU 核数 1/4，其余平台取 1/2，至少 1；正数向下取整，上限 64；实际协程数不超过待哈希文件数）；桌面原生、内核与共享存储三种扫描后端的哈希阶段统一使用哈希协程池并发领取待哈希小文件，哈希结果按原遍历顺序写入清单，取消后不再领取新任务；任务对话框「扫描进度间隔秒」后新增「扫描哈希并发」输入（空/0=自动，1~64），任务列表摘要、诊断摘要与 JSON 导出展示；新增 lanSyncHashers0640ForTest 8 项自检与 lanSyncHashers0640ForTestHook；0.6.639：分片并行拉取连接数（参考 Syncthing DeviceConfiguration.NumConnections）——任务级 numConnections（空/0/负数回退 1，1~8 取整，超过 8 封顶；默认 1 保持既有单路顺序）；并行时把流式拉取窗口扩大为 max(块拉取顺序窗口 1/4, numConnections)，按 BlockPullOrder 重排后的请求顺序由最多 numConnections 个并发工作协程领取 remote.readRange 分片请求，收齐整窗后仍按偏移升序 appendPartBytes/appendZeroPart/appendPart 落盘，保持全零分片、短分片丢弃重试、断点续传与文件变更校验语义；任一请求失败立即停止领取新分片并等待在途请求结束后抛出；仍使用接收限速器与重试包装，并行内存窗口最高约 32MB（8 × 4MB）；任务对话框「块拉取顺序」后新增「分片并行连接」输入（1~8），任务列表摘要、诊断摘要与 JSON 导出展示；新增 lanSyncNumConnections0639ForTest 6 项自检与 lanSyncNumConnections0639ForTestHook；0.6.638：块拉取顺序（参考 Syncthing FolderConfiguration.BlockPullOrder / lib/model/blockpullreorderer.go / folder_sendrecv.go）——任务级 blockPullOrder（inOrder 默认 / standard / random）；inOrder 保持既有按偏移顺序拉取；standard 按 deviceCount 把待拉取分片切成 ceil(n/deviceCount) 块，本机设备序号对应块优先、其余块整体随机且块内保持顺序，本机序号由本机设备 ID 与对端标识字典序比较得出；random 为 Fisher-Yates 洗牌；runThreeWaySync 流式拉取按 4 分片窗口构造待拉取分片，用 lanSyncReorderBlockPull 重排请求顺序，收齐后仍按偏移升序 appendPartBytes/appendZeroPart/appendPart 落盘，保持全零分片、短分片丢弃重试、断点续传与校验语义；任务对话框「传输顺序」后新增「块拉取顺序」下拉，任务列表摘要、诊断摘要与 JSON 导出展示；新增 lanSyncBlockPullOrder0638ForTest 5 项自检与 lanSyncBlockPullOrder0638ForTestHook；0.6.637：忽略权限位（参考 Syncthing FolderConfiguration.IgnorePerms / protocol.FileInfo.NoPermissions / sharedpullerstate.go 与 folder_sendrecv.go 不应用权限语义）——任务级 ignorePermissions 默认关闭，开启后本地扫描与对端清单均不携带 permissions，权限差异不参与 localChangedOf/remoteChangedOf/baseline 匹配，推送/拉取/接收均不传不应用权限位，本机保持现有权限；服务端 /list（含缓存键维度）、/stat、/write、/write-bin 与设备隧道 agent list/stat/write/writeFinish 按任务配置过滤；SyncWriteOptions.ignorePermissions 使原生写盘跳过 chmod 且 write/commitPart 结果不返回权限位；任务对话框、任务列表摘要、诊断摘要与 JSON 导出展示；新增 lanSyncIgnorePerms0637ForTest 5 项自检与 lanSyncIgnorePerms0637ForTestHook；0.6.636：全零分片零传输与稀疏落盘（参考 Syncthing DisableSparseFiles / BlockInfo.IsEmpty / pullBlock 全零块跳过语义）——/read、/read-bin 与设备隧道 agent readRange 显式协商（zero=1/zeroOk:true）后，非空全零分片省略负载并保留逻辑 size/total/mtime/offset/eof（/read-bin x-lansync-zero:1 + Content-Length:0；/read JSON 与 agent readRange zero:true、data 为空），旧客户端仍收完整字节、新客户端兼容旧服务端；客户端校验 zero 需为真且逻辑长度>0且无负载；doPull 对全零分片不要求 dataBase64、不计接收限速额度，原生桌面 appendZeroPart 默认扩展长度留空（稀疏文件，Windows/不支持回退写零、更长旧断点先截断再扩展），共享/移动后端分块写零；任务级 disableSparseFiles 默认关闭、开启后强制写零；任务对话框、任务列表摘要、诊断摘要与 JSON 导出展示；新增 lanSyncSparseZero0636ForTest 5 项自检与 lanSyncSparseZero0636ForTestHook；0.6.635：POSIX 扩展属性（xattr）同步（参考 Syncthing SyncXattrs / SendXattrs / XattrFilter / ScanXattrs / IgnoreXattrs / xattrsEqual 与 basicfs_xattr_unix.go）——任务级开关 syncXattrs（同步扩展属性）与 sendXattrs（发送扩展属性）默认关闭，支持任务级 xattrFilter（缺省 entries=[] 全部允许、单条 1024、总计 4096 字节；首次 glob 匹配、未匹配拒绝），仅桌面原生 Linux/macOS 生效；扫描经 Linux getfattr -e base64 / macOS xattr -l -x 读取并过滤；/list、/stat、/write、/write-finish、/write-bin 与设备隧道 agent list/stat/write/writeFinish 严格校验并透传 xattrs（分片上传仅最后一片携带）；接收端仅在 SyncXattrs 开启时移除受允许旧属性、对新增/变化属性 set、相同值跳过、空数组清空受允许属性、未允许既有属性保持；未开启 SyncXattrs 时忽略对端扩展属性不入基线；基线 localXattrs/remoteXattrs 两侧已知且变化才触发变更；Windows、移动端、缺少命令或失败忽略不阻断；任务对话框、任务摘要与诊断导出展示；新增 lanSyncCrossXattrs0635ForTest 9 项纯逻辑自检与 lanSyncCrossXattrs0635ForTestHook；0.6.634：跨设备属主/属组元数据同步（参考 Syncthing SyncOwnership / SendOwnership / ScanOwnership / IgnoreOwnership 与 folder_sendrecv_unix.go）——任务级开关 syncOwnership（同步属主）与 sendOwnership（发送属主）默认关闭，仅桌面原生 Linux/macOS 生效；扫描在 SendOwnership 或 SyncOwnership 开启时采集 uid/gid 并按 passwd/group 映射补齐 ownerName/groupName（0 无名称记 root）；/list、/stat、/write、/write-bin 与设备隧道 agent list/stat/write/writeBlock/writeFinish 严格校验并透传 ownership；接收端仅在 SyncOwnership 开启时按名称优先、数值回退 chown，且 SyncOwnership 优先并屏蔽 CopyOwnershipFromParent；未开启 SyncOwnership 时忽略对端属主不入基线；基线 localOwnership/remoteOwnership 两侧已知且变化才触发变更；Windows、移动端、权限不足忽略不阻断；任务对话框、任务摘要与诊断导出展示；新增 lanSyncCrossOwnership0634ForTest 9 项纯逻辑自检与 lanSyncCrossOwnership0634ForTestHook；0.6.633：新建目录/拉取文件沿用父目录属主（参考 Syncthing CopyOwnershipFromParent / ab9197487）——任务级开关 copyOwnershipFromParent（默认关闭），仅桌面原生 Linux/macOS 生效；创建缺失父目录时自顶向下逐级建目录并把每一级 chown 为父目录 uid/gid（mkdirAllWithOwnership 语义），已有目录不改属主、并发 EEXIST 保留；整文件、分片续传、/write、/write-bin、协作合并落盘与版本恢复在落盘并应用权限位后 best-effort 对齐父目录属主，权限不足/Windows/移动端忽略不阻断同步；任务对话框、任务摘要与诊断导出展示；新增 lanSyncOwnership0633ForTest 9 项纯逻辑自检与 lanSyncOwnership0633ForTestHook；0.6.632：POSIX 文件权限位（0o777）同步——桌面原生文件系统扫描采集 stat.mode & 0o777 并写入 /list、/stat 与 agent 隧道清单；清单解析严格校验可选权限字段（0..511 整数）；整文件/分片/二进制/agent 分块写与拉取在落盘并校准 mtime 后 best-effort chmod；服务端与隧道写接口透传并回传实际权限；基线记录 localPermissions/remotePermissions，两侧已知且变化时纳入三方变更判定，旧基线/Windows/移动端缺省不触发变更（lanSyncPermissions0632ForTest / lanSyncPermissions0632ForTestHook）；0.6.631：仅拉取（Receive Only）任务中，本机改动经同内容校验（哈希优先、<=8 MiB 读取 sha256、每轮最多 120 项、扫描后 stat 复核）与远端全局内容一致时，自动更新基线大小/时间/可用哈希且不计入本机变更，仍不执行文件传输；预览仅展示跳过原因不落盘，校验期间本机再变化延至下一轮，内容确实不同或本机新增仍受保护，参考 Syncthing d7df27a36（lanSyncReceiveOnlyReconcile0631ForTest / lanSyncReceiveOnlyReconcile0631ForTestHook）；0.6.630：无新增 Syncthing 参考项；0.6.629：待确认访问对话框设备/共享目录「移除」按钮 title、aria-label、底部说明与点击提示对齐 Syncthing 3993f62be：明确仅移出当前待确认列表、不加入忽略列表，对端再次访问/请求时会重新出现；任务连接串/对端令牌与设置同步令牌/隧道令牌输入禁用自动填充、拼写检查与自动纠错对齐 Syncthing ab9b11749（lanPendingDismissUi0629ForTest / lanSecretAutofill0629ForTest / lanSyncUi0629ForTestHook）；0.6.628：仅拉取任务「还原本地更改」按钮对齐 Syncthing c8c38f735 空闲且有本机保护改动语义：任务运行中/其他操作中/已暂停或摘要无 localChanges/localAdditions/localDeletions 时保留入口但禁用并提示原因，空闲且存在保护改动时启用并显示当前改动项数（resolveLanSyncRevertAction / lanSyncRevertAction0628ForTestHook）；0.6.627：同步收尾完成态判定对齐 Syncthing pull 成功语义（changed==0 && pullErrNum==0）：收尾校验失败、推送/拉取/删除失败项、断点未续完、时间片待续跑均不算完成，不更新上次成功时间、不向对端回传已同步；统一进程内/守护进程/任务行/历史/状态栏/对端消息文案（参考 Syncthing f57e92c20，countLanSyncReportFailures / isLanSyncReportCompleteSuccess / summarizeLanSyncReportCompletion / lanSyncCompletion0627ForTestHook）；0.6.626：无新增 Syncthing 参考项；0.6.625：无新增 Syncthing 参考项（本地与远端节点未变化）；0.6.624：无新增 Syncthing 参考项（本地与远端节点未变化）；0.6.623：无新增 Syncthing 参考项（本地与远端节点未变化）；0.6.622：无新增 Syncthing 参考项（本地与远端节点未变化）；0.6.621：无新增 Syncthing 参考项（复核本地与远端差异均为构建/依赖/os.Root，后者已迁移）；0.6.620：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.619：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.618：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.617：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.616：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.615：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.614：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.613：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.612：版本清理空目录（pruneLanSyncVersionEmptyDirs 原生/内核/共享三后端）与同时间稳定排序（pruneVersionList）、版本总大小上限 MiB 口径与界面提示（参考 cleanByAgeAndSize / 394749ea）及 lanSyncVersionDirCleanup0612ForTest 自检；0.6.611：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.610：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.609：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.608：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.607：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.606：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.605：无新增 Syncthing 参考项（复核本地/远端未变）；0.6.604：监听时长整数毫秒换算与 32 位定时器上限钳制（参考 9bb4747df 浮点等待时长转换，新增 lanSyncDuration0604ForTest 2 项纯逻辑自检）；0.6.603：同步根分段折叠相对解析与暂停连接失败拨号隐藏（参考 8b76c4fae 路径折叠修复与 421505891 暂停设备隐藏 dial 错误，新增 lanSyncRootFoldRel0603ForTest 3 项与 lanSyncPausedDialFilter0603ForTest 3 项纯逻辑自检）；0.6.602：对端 /list 清单严格解析与既有 scanErrors 保护接入（参考 6606e6b4d 协议严格校验思路：根级非法负载/规范路径校验、单条目 size/mtime 校验、畸形条目上限截断，新增 lanSyncRemoteListStrict0602ForTest 6 项纯逻辑自检）；0.6.601：无新增 Syncthing 参考项（复核本地/远端无新提交，本轮聚焦 LocalSend bbb308ce 公告探测事件背压与 d1075458 接收连接韧性）；0.6.600：无新增 Syncthing 参考项（复核本地/远端无新提交，本轮聚焦 LocalSend b13bbeb3 临时收发 modified/accessed 双时间戳保真）；0.6.599：自定义 HTTPS 证书公钥类型兼容校验（参考 Syncthing Android customHttpsCert@95c05aa5：evaluateLocalSendHttpsKeyCompatibility 仅允许 RSA 与 EC P-256/P-384，拒绝 Ed25519/Ed448/EC P-521/secp256k1/未知曲线；validateCustomLocalSendIdentity 新增 keyType 分项检查，导入前校验失败禁用应用，应用/核验/已保存加载同源拒绝，旧配置不兼容证书自动回退 RSA-2048 并显示原因，lanTempCustomCertKeyType0599ForTest 自检桌面 17 项/移动端 10 项）；0.6.598：局域网发现跳过点对点/蜂窝/隧道与不支持组播网卡（参考 Syncthing 801ef0e22 / b7b494b7c：describeLanInterfaceEligibility 识别显式 multicast:false、rmnet/ccmni/pdp/wwan 等蜂窝/点对点接口与 tun/utun/tap/wg/ppp/p2p/WireGuard/OpenVPN/Clash 等隧道适配器，统一过滤 IPv4/IPv6 枚举、广播/组播加入与第三方互传 IPv6 公告、IPv6 scope 解析与同网段判定，网络接口预览显示「Android 蜂窝/点对点接口」「点对点/隧道接口」「不支持组播」忽略原因，新增 lanDiscoveryInterfaceGuard0598ForTest 自检桌面 21 项/移动端 14 项）；0.6.597：自定义 HTTPS 证书校验加固与失败回滚（参考 Syncthing Android da8016d1：证书/私钥 64 KB 上限，拒绝 PKCS#8 ENCRYPTED PRIVATE KEY 与传统 DEK-Info/Proc-Type 加密私钥，私钥按独立算法解析并与证书算法比对，签名探针/checkPrivateKey 核验匹配，分项 PASS/WARN/FAIL 与导入前校验面板，应用后核验实际生效证书指纹，加载失败/回退自动生成/旁路启动失败时恢复上一份证书身份并重启 HTTPS 旁路，避免原自动证书被覆盖；lanTempCustomCert0597ForTest 桌面 17 项/移动 8 项自检）；0.6.596：局域网出站 HTTP 连接收口与上传超时（参考 Syncthing d71087490 / 05b6704ef 与 LocalSend 541689d1：daemon 探活/停止/清日志/失败状态/自适应轮询未读正文响应显式 cancel，内核代理回退 404 与重定向响应流释放，正文读取失败后不回退旧端点重放；createLocalHttpAbort 在请求结束清理定时器与外部取消监听，上传空闲超时 LOCALSEND_UPLOAD_IDLE_TIMEOUT_MS=120000 且早响应立即停传，URL 错误脱敏；lanTempHttpLifecycle0596ForTest 12 项桌面自检，移动端 6 项纯逻辑/代理桩断言）；0.6.595：临时收发根目录约束与符号链接防护（参考 Syncthing 738262989 os.Root：词法逃逸拒绝、祖先逐级 lstat 拒绝失效/根外符号链接与 junction、最终符号链接写入默认拒绝与读取真实目标核对；接收复名避开符号链接与 dangling 链接、覆盖仅限普通文件；暂存目录/*.part 分片/下载临时文件落盘前均有真实路径守卫，错误码 LAN_TEMP_SYMLINK_TRAVERSAL；共享下载记录 allowedRoots 并在预览/分块/HTTP 下载前复核，越界返回 403；lanTempPathGuard0595ForTest 25 项自检，移动端 6 项纯路径断言）；0.6.594：外部版本命令模板注入防护（参考 Syncthing 97cb72a60/733f63592：校验 %FOLDER_PATH%/%FILE_PATH%/%RELATIVE_PATH%/%FOLDER_FILESYSTEM% 所在参数不含反引号/单双引号/< > ; ! # $ & * ? 与空白，外层整体引号仍安全，字面特殊字符无占位符不受影响；空命令、空引号与未闭合引号给出中文错误；runExternalLanVersionCommand 启动子进程前拒绝，任务对话框保存 external 任务时校验；lanSyncExternalVersionCommand0594ForTest 14 项自检）；0.6.593：共享根监听事件聚合与最长等待（参考 Syncthing lib/watchaggregator：同路径 change/remove 合并 mixed、祖先目录事件覆盖子路径、单目录 128/整根 512 上限折叠为整根刷新并记录诊断；防抖默认 1.2s/可跟随 watcherDelaySec，最长等待与客户端监听共用 resolveLanWatcherTimeoutMs，持续事件到点强制推进版本；重连/停止取消待触发定时器；lanSyncRootWatchAggregator0593ForTest 13 项纯逻辑自检）；0.6.592：对端 /list 扫描失败路径保护与 scanErrors 回传（参考 Syncthing scanErrors：服务端与设备隧道列表回传规范化去重最多 500 条 scanErrors 与截断标记，根错误 500 不返回空清单，扫描不干净不写缓存；旧纯 {files} 响应兼容，非法/超限标记根未知；客户端对端失败路径覆盖子树/单文件/根，主循环跳过保留基线、排除重命名与批量删除保护并记失败项「对端扫描失败」；附 lanSyncRemoteScanErrorGuard0592ForTest 6 项逻辑 + 8 项集成共 14 项自检）；0.6.591：同步根全路径边界与分片/读取加固（参考 738262989：lanSyncAssertNativePathWithinRoot 真实路径包含校验与最近已存在祖先、readRange/扫描哈希/读句柄打开后二次复核、appendPart/commitPart/partSize/dropPart/write/delete/rename/upload-status/collab/版本恢复边界、分片显式偏移追加与校验后截断、覆盖写校验后 truncate、无跟随 fsync；附 lanSyncRootConfinement0591ForTest 10 项跨端 + 4 项桌面原生自检）；0.6.590：本机扫描失败路径防误删与本地状态未知保护（参考 Syncthing scanErrors：目录读取失败覆盖整棵子树、单文件 stat 失败覆盖自身；主循环跳过并保留基线，重命名捷径与批量删除推断排除，防误扫安全阀分子分母扣除失败路径；附 lanSyncScanErrorGuard0590ForTest 8 项自检）；0.6.589：忽略规则与匹配路径 Unicode 原生形式统一（参考 605fd6d72：compileLanIgnoreRules 编译前归一并保留 raw 原文，inspectLanIgnorePath/compileSyncthingIgnore 匹配前归一，macOS NFD、Windows/Linux/Android NFC，覆盖通配、目录、! 取反、(?i) 与字符类，.stignore/#include、relPathAllowed 与服务端 /list 剪枝共用；附 lanSyncIgnoreUnicode0589ForTest 12 项自检）；0.6.588：同内容捷径本地扫描快照核验与条目一致性（参考 f07853b51/d6d0181f7：lanSyncFirstSyncFastSameContent 体积一致性先于哈希、mtime 捷径要求两侧体积已知且相等；lanSyncVerifyScannedLocalItem 以 localFs.stat 核对存在/大小/mtime≤2s；首轮与两侧同内容捷径返回 stale 时跳过不写基线、不覆盖旧基线；附 lanSyncShortcutVerify0588ForTest 11 项跨端自检）；0.6.587：设备隧道分块写入参数边界与协议错误回传（参考 ab8dcf844/f1d631d66：lanSyncProtocolError code=LAN_PROTOCOL_ERROR/status=400；parseLanSyncWriteSize/Offset/Mtime、isLanSyncStrictBase64、normalizeLanTunnelWriteRequest 统一校验大小/偏移/mtime/路径/Base64/块哈希；HTTP write-begin|block|finish|abort 转发前 400，agent executeAgentOp 同一解析并校验 writeFinish 完成大小一致；agent WebSocket 错误 status/code 回传；附 lanSyncWriteProtocol0587ForTest 跨端 14 项自检）；0.6.586：版本归档目录权限与可写保障（参考 5464970c5 归档目录权限修复：lanSyncArchiveDirPlan 逐级映射源目录，lanSyncArchivedDirPerm 保留 group/other 并补 u+rwx，新建归档目录 chmod 覆盖 umask，已有只读归档目录补 u+rwx，原生归档路径仍校验父级符号链接/文件占用；附 lanSyncHardening0586ForTest 跨端 10 项自检）；0.6.585：零长度分片读取与读取边界校验（参考 6be1ff848 handle zero-size requests：显式 length=0 保留为 0，不再回退 CHUNK_BYTES；parseLanSyncReadOffset/parseLanSyncReadLength/planLanSyncReadRange/clampLanSyncRangeWindow 统一解析并拒绝负数/小数/非数字/超安全整数返回 400；/api/lan-sync/read、/read-bin 与设备隧道 readRange 零长度不占入站预算、不读取文件并返回空 data/size 与真实 total；native/kernel/shared 后端零长度返回真实 total；附 lanSyncZeroSize0585ForTest 跨端 10 项自检）；0.6.584：重命名捷径普通文件校验与忽略规则符号链接读取（参考 a5cbeeafe/c1d8045d8：renameNativeFile 改名前后 lstat 校验、拒绝目录/符号链接源与链接/已存在目标、LAN_NOT_REGULAR_FILE 错误、失败回退普通同步；SyncFs.read allowSymlinkFinal 仅用于根 .stignore 与 #include，lanSyncGuardNativeFollowFinalPath 守父级并放行最终项链接，fstat 必须普通文件；附 lanSyncFsGuards0584ForTest 跨端 9 项自检）；0.6.583：扫描响应取消信号与拉取前磁盘余量预检（参考 f7f2e7c70/42db6280e：SyncScanOptions.signal 接入 walkFilesAsync 与原生/内核/共享扫描、AbortError 按已取消收尾不记失败、内核/共享扫描 finally 复位 agent 扫描状态、threeWaySync 透传 signal、doPull 在 remote.read 前按已知体积 ensureDiskSpace，附 lanSyncScanAbort0583ForTest 跨端 8 项自检）；0.6.582：设备隧道分块写入强制 SHA-256 块哈希（参考 f6428af4c/58d7abfae：发送端计算并携带规范块哈希，HTTP 入口校验声明格式 400，agent 写入前校验分块内容哈希，缺失/格式错误/不匹配拒绝写盘且不消耗进度，附跨端纯逻辑与真实 writeBegin/writeBlock/writeFinish 集成自检）；0.6.581：无新增同步迁移项（复核无新提交）；本轮聚焦 LocalSend 收藏与最近设备指纹固定校验；0.6.580：无新增同步迁移项（复核无新提交）；本轮聚焦 LocalSend 公告应答探测与不可达诊断；0.6.579：无新增同步迁移项（复核无新提交）；本轮聚焦 LocalSend 同名文件序号递增去重；0.6.578：无新增同步迁移项（复核无新提交）；本轮聚焦 LocalSend 收藏别名自动刷新；0.6.577：无新增同步迁移项（复核无新提交）；0.6.576：无新增同步迁移项（复核本地/远端无新提交）；本轮聚焦 LocalSend 网页共享下载文本预览；0.6.575：任务级忽略对端删除（参考 FolderConfiguration.IgnoreDelete：忽略远端删除保留本端与基线、不写标记、不计需处理项，本端修改重推、本端删除仍传播）；0.6.574：无新增迁移项（本地参考 HEAD 3875bc416 与远端 main 无新提交，本轮聚焦移动端第三方互传 HTTP 发送）；0.6.573：参考可取消传输交互为网页互传上传页增加逐文件进度与取消上传（中止请求、通知接收方 /v2/cancel 清理会话）；0.6.572：参考既有 MinDiskFree / MinHomeDiskFree 思路为临时接收（私有临时 offer/upload、v2 prepare-upload/upload）与共享下载增加写入前磁盘余量保护（256MB 兜底 + 可配置最小余量取严格、507 回包、失败清理暂存、移动端/共享目录跳过）；0.6.571：参考远端 main 新提交 738262989（os.Root + O_NOFOLLOW 路径沙箱思路）实现共享根读取/stat 无跟随、分片临时文件独占新建与断点续传无跟随追加、原子写覆盖不跟随最终项链接；0.6.570：同步服务端入站请求体边界（声明长度预检 413、分块累计 413 不销毁连接、中断收口 400、Expect: 100-continue 提前 413，参考既有 7eee65afc 入站边界思路与 d73532df 请求体限额）；0.6.569：HTTP 客户端响应体上限与截断检测（默认 64 MiB，参考既有提交 604b5e166 / 2d2ffc160）；外部版本命令凭证类继承环境变量过滤（参考既有提交 97cb72a60）；0.6.568：设备隧道/版本通知 WebSocket 入站帧与分片消息硬上限、64 位长度/RSV/控制帧/续帧协议校验与 1009/1002 关闭（参考既有提交 7eee65afc）；心跳超时僵尸连接清理与断开时立即拒绝挂起转发请求；0.6.567：忽略规则裸 globstar 目录模式仅匹配目录（参考既有提交 b8a255cc9）；复核 7d3ae876b、ed38528d7 已覆盖；",
        referenceVersion: "v2.2.1-rc.1-1-g3875bc416",
        referenceCommit: "3875bc416",
        unreferencedFeatures: "0.6.690：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；共享根监听异步化仅作用于插件局域网同步服务端目录监听启动/重试与 change 事件过滤；0.6.689：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；目录健康与标记异步化仅作用于插件局域网同步服务端目录检查与接收链路；0.6.688：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；路径守卫异步化仅作用于插件局域网同步读写/删除/改名/协作与归档链路；0.6.687：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；写入异步化仅作用于插件局域网同步落盘与分片提交；0.6.686：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；接受流程异步化仅作用于插件临时收发请求确认与目录初始化；0.6.685：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；清理异步化仅作用于插件临时收发目录残留清理；0.6.684：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；目标解析异步化仅作用于插件临时收发落盘目标路径；0.6.683：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；接收异步化仅作用于插件临时收发落盘收尾路径；0.6.682：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；接收异步化仅作用于插件临时收发共享下载客户端路径；0.6.681：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；接收异步化仅作用于插件临时接收上传与私有临时传送追加路径；0.6.680：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；异步分片读取仅作用于插件临时发送上传路径；0.6.679：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；批量可读性预检仅作用于插件临时发送；0.6.678：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；校验和异步分片仅作用于插件临时发送；0.6.677：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；共享下载异步扫描仅作用于插件临时收发；0.6.676：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；扫描异步分片仅作用于插件临时发送/共享目录扫描；0.6.675：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；0.6.674：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 等不适用项；本轮临时收发纳秒时间戳不涉及同步协议；0.6.673：仍不迁移 Syncthing 完整 GUI/API 登录与密码体系，仅把 magic token 语义用于网页互传「在浏览器打开」的一次性免 PIN 登录；0.6.672：不迁移 Syncthing 完整 GUI/API 会话登录体系，仅将 SessionCookiePath / SessionCookieDuration 语义用于网页互传 PIN 会话；0.6.671：仍不迁移 Syncthing 全局发现/中继/NAT/STUN 与 SOCKS 代理，仅按功能并入显式 HTTP/HTTPS CONNECT 代理用于同步协议出站；0.6.669：仍不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；本轮无新增不适用项；0.6.668：仍不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；本轮无新增不适用项；0.6.667：仍不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；0.6.665：不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；本轮无新增不适用项；0.6.662：不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；0.6.661：不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；0.6.660：不迁移 Syncthing 原生套接字 TOS、完整索引协议/DB 升级流程及全局发现/中继/NAT/STUN 等不适用项；0.6.659：不强制把插件默认历史保留条数降为 30，避免升级时静默截断既有本机历史（可在设置中手动设为 30）；不迁移 Syncthing 索引协议升级/数据库保留期等不适用项；0.6.658：不迁移 Syncthing 按设备连接调度与出站拨号策略，仅将连接限额思路用于插件同步服务入站连接总数与单 IP 并发上限；不迁移 native TrafficClass / FeatureFlags 等原生网络选项；0.6.657：仍不迁移 Syncthing 原生数据库维护调度与命令行环境变量；保留期仅作用于插件删除墓碑存储，不改变文件历史版本保留策略；0.6.656：仍不迁移 Syncthing 原生 GUI/连接状态模型、全局发现/中继/原生代理；AnnounceLANAddresses 仅作用于插件局域网发现公告的 addrs 字段，不引入原生 WAN 外部地址模型；0.6.655：仍不迁移 Syncthing 原生 GUI/连接状态模型、全局发现/中继/原生代理；插件以内容哈希 prevHash 实现同类冲突抑制，不引入块级索引；0.6.654：仍不迁移 Syncthing 原生 GUI/连接状态模型、全局发现/中继/原生代理；336831：仍不迁移 Syncthing 原生 GUI/连接状态模型、全局发现/中继/原生代理；RemoteGUIPort 在插件中复用现有临时收发网页互传页而非 Syncthing GUI；0.6.652：仍不迁移 Syncthing 原生 GUI/连接状态模型与原生代理/审计；上游通过临时把每文件夹 cleanupIntervalS 调到 2 秒再恢复的方式触发清理，插件改为直接强制修剪一次并刷新本地清理时间戳，不改写任务配置的清理间隔；0.6.651：仍不迁移 Syncthing 原生设备集群证书/发现与中继、远程 index/version 协商与 native model 并发调度、SQLite 数据库与块级文件系统实现；引入者仅介绍共享目录成员的约束因插件连接方式无每文件夹设备成员模型而未迁移；删除获胜作为显式任务开关而非强制默认，保留原有远端删除安全边界；0.6.650：仍不迁移 Syncthing 原生设备集群证书/发现与中继、远程 index/version 协商与 native model 并发调度、SQLite 数据库与块级文件系统实现；配置局部更新仅作用于插件任务对象，不改变文件级同步协议；0.6.649：仍不迁移 Syncthing 原生设备集群证书/发现与中继、远程 index/version 协商与 native model 并发调度；属主比较仍仅作用于插件已同步的 ownership 元数据，不改变平台 chown 能力边界；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.648：仍不迁移 Syncthing 原生设备集群证书/发现与中继、远程 index/version 协商与 native model 并发调度；引入清单仅以已认证对端 ping 返回连接方式元数据并由同步任务合并；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.647：仍不迁移 Syncthing 原生设备集群证书/发现与中继、引入清单的完整 version/增量协商与 native model 并发调度；Introducer 映射为已认证对端 ping 返回连接方式清单并由同步任务自动合并新增/更新/移除，IntroducedBy 映射为连接方式字段；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.646：仍不迁移 Syncthing 原生设备集群证书/Introducer 自动引入与设备级共享列表自动解绑；AutoAcceptFolders 映射为入站自动建立独立共享根（不自动创建双向同步任务），IgnoredFolders 映射为入站抑制待确认；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.645：仍不迁移 Syncthing 原生设备集群证书/Introducer 自动引入与设备级共享列表自动解绑；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；设备级允许网络按插件链路/配对组映射，不引入原生 TCP 连接层；0.6.644：仍不迁移 Syncthing 原生设备集群证书/Introducer 自动引入与设备级共享列表自动解绑（插件改为保存/运行前校验并给出任务名，不静默移除任务或共享）；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.643：仍不迁移 Syncthing 原生 Go 加密目录实现细节（加密密钥文件存储、BEP 层加密块传输、全局元数据删除/恢复与原生版本控制联动）；插件以本地 AES-256-GCM 分块镜像与 .lanenc 加密索引实现等价接收端加密语义；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.642：仍不迁移 Syncthing 原生 Go 块级 FileInfo/块向量与数据库事务、内部调度及跨文件夹块搬移的临时文件命名细节；块索引改为插件侧独立 JSON 文件，按文件相对路径与远程块哈希实现等价复用；仍不迁移 Syncthing 原生 GUI/代理/审计及 os.Root 描述符级沙箱；0.6.641：仍不迁移 Syncthing 原生 GUI/代理/审计及多物理连接握手/传输层连接池语义；Copiers 仅覆盖拉取文件级协程并发，Syncthing 738262989 的 Go os.Root 描述符级沙箱无法在 JS 侧等价实现，插件继续使用现有路径穿越/符号链接守卫；0.6.640：仍不迁移 Syncthing 原生 GUI/代理/审计及多物理连接握手/传输层连接池语义；Hashers 仅作用于扫描阶段并行哈希，Copiers 等复制协程已由现有最大并发写入/分片并行连接覆盖，不重复实现；0.6.639：仍不迁移 Syncthing 原生 GUI/代理/审计及多物理连接握手/传输层连接池语义；插件按单 HTTP 远端连接上的并发分片范围请求实现并行拉取，默认 1 保持旧行为，上限 8；0.6.638：仍不迁移 Syncthing 原生 GUI/代理/审计及无需块列表调度的内部优化；现有落盘为顺序追加的 .lansync-part，故以 4 分片窗口重排请求而非整文件任意顺序写盘，窗口上限约 16MB；0.6.637：仍不迁移 Syncthing 原生 GUI/代理/审计及需块列表调度协议的内部优化；权限位同步仍仅桌面原生 Linux/macOS 有效（Windows、移动端、不支持 chmod 的环境自动忽略）；0.6.636：仍不迁移 Syncthing 原生 GUI/代理/审计及需块列表调度协议的内部优化；blockPullOrder（standard/random/inOrder）依赖块索引与随机写块，当前文件级顺序分片续传模型不适用，不迁移；禁用稀疏文件仅桌面原生后端可控制稀疏空洞，移动端共享/内核接口不支持稀疏扩展时写入零字节；0.6.635：仍不迁移 Syncthing 原生 GUI/代理/审计及需全盘传输调度的内部优化；扩展属性依赖 POSIX 本机原生扩展属性命令（Linux getfattr/setfattr、macOS xattr），Windows、移动端与缺少命令场景自动忽略；0.6.634：原 0.6.633 标注不迁移的跨设备所有权同步 SyncOwnership / SendOwnership 已在 0.6.634 迁移；仍不迁移 Syncthing 原生 GUI/代理/审计；chown 依赖 POSIX 本机原生文件系统，Windows、移动端与无权限场景自动忽略；0.6.633：仍不迁移跨设备所有权同步 Syncthing FolderConfiguration.SyncOwnership / SendOwnership（owner/group 随文件元数据跨设备传输并覆盖）与原生 GUI/代理/审计；CopyOwnershipFromParent 仅作用于本机新建目录/落盘文件的父目录属主继承，Windows/移动端不适用；0.6.632：仍不迁移 Syncthing 原生 GUI/代理/审计与目录级条目；IgnorePerms 的文件夹级 UI 开关未单独提供，按平台自动启用（POSIX 桌面启用、Windows/移动端自动忽略），不新增独立设置入口；0.6.631：仍不迁移 Syncthing 原生 GUI/代理/审计与目录级条目；本轮目录级 receive-only 改为按文件级模型适配，无新增不适用项；0.6.630：仍不迁移 Syncthing 原生 GUI/代理/审计；本轮无新增不适用项；0.6.629：仍不迁移 Syncthing 原生 GUI/代理/审计、Syncthing Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.628：仍不迁移 Syncthing 原生 GUI/代理/审计、Syncthing Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.627：仍不迁移 Syncthing 原生 GUI/代理/审计、Syncthing Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.626：仍不迁移 Syncthing 原生 GUI/代理/审计、Syncthing Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.625：仍不迁移 Syncthing 原生 GUI/代理/审计、Syncthing Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.624：仍不迁移 Syncthing 原生 GUI/代理/审计、Syncthing Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.623：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.622：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.621：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.620：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.619：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.618：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.617：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.616：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.615：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.614：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.613：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.612：仍不迁移 Syncthing 与 Syncthing Android 原生 GUI/代理/审计/Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.611：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.610：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.609：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.608：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.607：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.606：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.605：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.604：无新增不适用项（仍不迁移原生 GUI/代理/审计等桌面能力）；0.6.603：无新增不适用项（仍不迁移原生 GUI 暂停设备渲染/代理/审计等桌面能力）；0.6.602：无新增不适用项（跨文件夹块复用开关 1a6045572 因插件无跨任务块复用未纳入，TLS 1.3 默认强制 718c411a5 保持可选开关默认关闭）；0.6.601：无新增不适用项（复核本地/远端无新提交）；0.6.600：无新增不适用项（复核本地/远端无新提交）；0.6.599：无新增桌面端 Syncthing 参考项（证书公钥类型兼容校验参考 Syncthing Android 95c05aa5，桌面与移动端共用同一 HTTPS 证书身份校验）；0.6.598：不迁移 Go net.Interfaces() 原始 Flags/FlagPointToPoint 枚举与按接口维护组播 socket 生命周期；Node os.networkInterfaces() 不暴露接口标志，改用接口命名特征与可选 multicast:false 标记近似判定；0.6.597：不迁移操作系统级 openat2/os.Root 文件描述符沙箱、Go 上传/权限/xattr；不迁移 Syncthing Android 的系统信任库 CA 链校验（X509TrustManager/TLS_AUTH_TYPE_UNKNOWN）、Compose 页面/文件选择器、EncryptedPrivateKey 解密、MulticastLock 与原生 Service 重启机制；插件自定义证书继续限定为自签证书 + 未加密私钥，移动端无 Node crypto 仅执行纯输入断言；0.6.596：仍不迁移操作系统级 openat2/os.Root 文件描述符沙箱、Go 上传/权限/xattr 与块级 FileInfo 存储；Node 局域网协议仍为 HTTP/1.1，不迁移全局发现/中继 HTTP/2 客户端；0.6.595：仍不迁移操作系统级 openat2/os.Root 文件描述符沙箱、Go 上传/权限/xattr 与块级 FileInfo 存储；JS 层只能做路径检查后调用 fs 接口，无法消除本地恶意并发进程在检查与打开之间替换路径的竞态窗口；移动端共享存储无 Node fs，仅保留路径清洗与共享存储桥接边界；0.6.594：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列与 receive-only 服务端标记；外部版本命令防护为参数级 best-effort 校验，不尝试解析或限制外部脚本内部行为，也不改变 external 版本器由外部工具负责归档/恢复的既有语义；0.6.593：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列、on-disk 事件树与 receive-only 服务端标记；共享根监听仅需推进版本号，超限统一折叠为整根刷新标记而不维护逐目录扫描队列；0.6.592：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列与 receive-only 服务端标记；对端扫描失败保护仅作用于文件级同步计划与列表清单，接口沿用现有 HTTP/设备隧道；0.6.591：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列与 receive-only 服务端标记；Node 无 openat/os.Root，继续用 lstat 链 + realpath 包含校验 + O_NOFOLLOW 混合方案；0.6.590：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列与 receive-only 服务端标记；仅对齐 scanErrors 失败项安全语义；0.6.589：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列与 receive-only 服务端标记；不修改磁盘真实文件名，仅匹配归一；0.6.588：仍不迁移 Syncthing 块级 FileInfo、Go 全局重扫队列与 receive-only 服务端标记；本地用文件级 stat 快照核验 + 跳过待重扫实现同等安全语义；0.6.587：仍不迁移 Syncthing 块级协议、目录/文件 FileInfo 模型、Go context/协程调度、全局发现、中继、TLS 1.3 强制默认与目录 chown/所有权复制；本轮只落地设备隧道分块写入参数一致性与协议错误边界；0.6.586：仍不迁移 Syncthing 块级协议、Go context/协程调度、全局发现、中继、TLS 1.3 强制默认与目录 chown/所有权复制；归档权限仅作用于桌面原生版本归档目录，共享存储/内核后端不提供 chmod 语义；0.6.585：仍不迁移 Syncthing 块级协议、Go context/协程调度、全局发现、中继与 TLS 1.3 强制默认；本轮仅在文件级 HTTP 分片读取支持零长度请求，不实现块级零字节复制队列；0.6.584：仍不迁移 Syncthing 块级协议、Go context/协程调度、全局发现、中继与 TLS 1.3 强制默认；本轮无新增不适用项；0.6.583：仍不迁移 Syncthing 块级协议、Go context/协程调度、全局发现、中继与 TLS 1.3 强制默认；本轮无新增不适用项；0.6.582：仍不迁移 Syncthing 块级协议、加密块 48 字节前缀、跨文件夹块复用、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；块哈希仅适用于设备隧道分块写入（文件级传输），无块级版本向量。0.6.581：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.580：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.579：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.578：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.575：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；文件级协议只实现 IgnoreDelete 的远端删除忽略语义，不含块级版本序列与加密索引。0.6.574：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.573：未迁移 Syncthing 块级协议、全局发现、中继与 Go 原生取消 API；本轮复用既有临时收发接口，无新增不适用项。0.6.572：未迁移 Syncthing 块级协议、全局发现、中继、Go 内部调度与 Go 原生 statfs 封装；本轮无新增不适用项。0.6.571：未迁移 Go 原生 os.Root 句柄 API 与 Windows JunctionsAsDirs 兼容放行（本插件继续无条件拒绝目录联接以防越界），仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度。0.6.570：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.569：仍不迁移 Syncthing 块级协议、全局发现、中继、TLS 1.3 强制默认与 Go 内部调度；本轮无新增不适用项。0.6.568：仍不迁移 Syncthing 块级协议、全局发现、中继与 Go 内部调度。",
        newCommits: "0.6.690 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；共享根监听异步化为插件自身审计，不伪装为上游新提交；0.6.689 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；目录健康与标记异步化为插件自身审计，不伪装为上游新提交；0.6.688 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；路径守卫与冲突准备异步化为插件自身审计，不伪装为上游新提交；0.6.687 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；写入异步化为插件自身审计，不伪装为上游新提交；0.6.686 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；接受流程异步化为插件自身审计，不伪装为上游新提交；0.6.685 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；过期临时产物清理异步化为插件自身审计，不伪装为上游新提交；0.6.684 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；接收目标解析与共享下载时间回写异步化为插件自身审计，不伪装为上游新提交；0.6.683 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；临时接收落盘/时间回写/清理异步化为插件自身审计，不伪装为上游新提交；0.6.682 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；共享下载接收流式写入/落盘异步化为插件自身审计，不伪装为上游新提交；0.6.681 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；接收流式写入/校验异步化为插件自身审计，不伪装为上游新提交；0.6.680 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；上传分片异步读取/取消为插件自身审计，不伪装为上游新提交；0.6.679 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；可读性预检异步化/取消为插件自身审计，不伪装为上游新提交；0.6.678 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；校验和异步计算/取消为插件自身审计，不伪装为上游新提交；0.6.677 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移提交；共享下载扫描异步化/取消为插件自身审计，不伪装为上游新提交；0.6.676 复核本地 HEAD 3875bc416、远端 main 3660f2d62，无新增可迁移功能提交；本轮扫描异步分片/取消为插件自身审计，不伪装为上游新提交；0.6.675 复核本地 HEAD 3875bc416、远端 main 3660f2d62，远端新增提交仅 docs/translations/chore，无新增可迁移功能提交；0.6.674 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；本轮纳秒时间戳增量来自 LocalSend 既有提交 ff2995c9，不涉及 Syncthing；0.6.673 复核本地 HEAD 3875bc416、远端 main b8f60677f，既有提交 9da9c11ef feat(api): magic token authentication from syncthing browse 按功能并入网页互传一次性登录令牌；0.6.672 复核本地 HEAD 3875bc416、远端 main b8f60677f，既有提交 987e63117 feat(config): allow setting session cookie path/duration 按功能并入网页互传 PIN 会话；0.6.671 复核本地 HEAD 3875bc416、远端 main b8f60677f，既有未覆盖提交 84c6b3791 feat(dialer): add HTTP/HTTPS proxy support via CONNECT (#10572) 按功能并入局域网同步出站请求；0.6.669 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.668 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.667 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.665 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.664 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.663 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.662 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.661 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.660 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.659 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；0.6.658 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮参考既有提交 0b193b76c（Add optional connection limits）；0.6.657 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交；本轮参考既有提交 7a76685d7（increase default delete retention to 15 months）；0.6.656 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增可迁移提交（738262989 os.Root 文件系统约束已在既有版本参考）；本轮参考既有提交 b19b5c95d（Announce LAN addresses by default）；0.6.655 复核本地 HEAD 3875bc416、远端 main 718c411a5，无新增可迁移提交；本轮参考既有提交 d037681fd（improve conflict detection by tracking previous file hash）；0.6.654 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；345702 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；本轮参考既有 DeviceConfiguration.RemoteGUIPort，并复核 5313c75eb 已回退 7189a3ebf/6ed4cca69 的 hashers 目录分摊，保持现有实现；0.6.652 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；本轮跨仓库参考 Syncthing Android 既有提交 66cfe60e；0.6.651 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；本轮参考既有提交 7c07610ab（fix: allow deleted files to win conflict resolution）；0.6.650 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；本轮参考既有提交 e4d08b336（fix(config): remove extraneous defaults setting while unmarshalling folder options）；0.6.649 复核本地 HEAD 3875bc416、远端 main b8f60677f，无新增提交；本轮参考既有提交 0b0b2143e（属主相等判定放宽修正）；0.6.648 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；本轮参考既有提交 932b4ce9b（不向其他设备宣告不受信任设备）；0.6.647 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增可迁移提交；本轮参考既有 DeviceConfiguration.Introducer / SkipIntroductionRemovals / IntroducedBy 语义；0.6.646 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增可迁移提交；本轮参考既有 DeviceConfiguration.AutoAcceptFolders / IgnoredFolders 语义；0.6.645 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增可迁移提交；本轮参考既有 DeviceConfiguration.AllowedNetworks / connections.IsAllowedNetwork 语义；0.6.644 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增可迁移提交；本轮参考既有 DeviceConfiguration.Untrusted / ensureNoUntrustedTrustingSharing / ccCheckEncryption 语义；0.6.643 复核本地 HEAD 3875bc416、远端 main b8f60677，远端多出 738262989（os.Root 限制文件系统访问）及构建/依赖提交；本轮参考既有 FolderConfiguration.FolderTypeReceiveEncrypted / EncryptionPassword 语义；0.6.642 复核本地 HEAD 3875bc416、远端 main b8f60677，远端多出 738262989（os.Root 限制文件系统访问）及构建/依赖提交；本轮参考既有 FolderConfiguration.BlockIndexing / CrossFolderBlockReuse / BlockSize / blockReuseFilesystems 语义；0.6.641 复核本地 HEAD 3875bc416、远端 main b8f60677，远端多出 738262989（os.Root 限制文件系统访问）及构建/依赖提交；本轮参考既有 FolderConfiguration.Copiers 与 defaultCopiers 语义；0.6.640 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 FolderConfiguration.Hashers 与 model.numHashers 语义；0.6.639 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 DeviceConfiguration.NumConnections 语义；0.6.638 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 BlockPullOrder / blockpullreorderer.go 语义；0.6.637 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 IgnorePerms / NoPermissions 语义；0.6.636 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 DisableSparseFiles / 全零块跳过语义；0.6.635 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 SyncXattrs / SendXattrs / XattrFilter 实现语义；0.6.634 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有 SyncOwnership / SendOwnership 实现语义；0.6.633 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有提交 ab9197487（fix(model): ensure parent ownership is copied properly (fixes #8399)）；0.6.632 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有实现（IgnorePerms / FileInfo.Permissions / lib/fs 权限落盘）；0.6.631 复核本地 HEAD 3875bc416、远端 main b8f60677，无新增提交；参考既有提交 d7df27a36（fix(model): correctly handle receive-only changed directories）；0.6.630 复核 Syncthing 本地 HEAD 3875bc416、远端 main b8f60677，无新增相关提交；0.6.629 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677，无新增相关提交；参考既有提交 3993f62be（better describe when a pending folder/device notification will reappear）与 ab9b11749（disable autocomplete for folder password）；0.6.628 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677，无新增相关提交；参考既有提交 c8c38f735（show revert buttons only when folder is idle）；0.6.627 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677，无新增相关提交；参考既有提交 f57e92c20（tweak pull retry logic）；0.6.626 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677，无新增同步/收发相关提交；0.6.625 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677，无新增同步/收发相关提交；0.6.624 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677，无新增同步/收发相关提交；0.6.623 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677f；本地之后的 5 个远端提交为 PR labeler 工作流 3 个、依赖构建 1 个与 os.Root 文件系统访问限制修复 738262989（对应目标已有临时传送根目录约束与符号链接防护），无新增网络同步用户功能；0.6.622 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677f，无新增提交；0.6.621 Syncthing 本地 HEAD 3875bc416，远端 main b8f60677f；远端新增 b8f60677f/5ff6b091f/1676c86fb（PR metadata/labeler CI）、738262989（os.Root，语义已迁移）、28e897921（构建依赖）；0.6.620 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.619 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.618 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.617 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.616 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.615 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.614 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.613 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.612 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；参考既有 cleanByAgeAndSize 实现；0.6.611 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.610 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.609 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.608 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.607 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.606 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.605 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.604 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；参考既有提交 9bb4747df；0.6.603 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；参考既有提交 8b76c4fae、421505891；0.6.602 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；参考既有提交 6606e6b4d（协议非文件条目严格一致性校验思路）用于清单解析边界加固；0.6.601 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.600 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；0.6.599 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；本轮参考 Syncthing Android customHttpsCert 分支 95c05aa5；0.6.598 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；参考既有提交 801ef0e22（don't join multicast groups on non-multicast interfaces #10497）与 b7b494b7c（skip point-to-point interfaces on Android #10504）；0.6.597 Syncthing 本地/远端无新增提交（HEAD 3875bc416，远端 main 738262989）；本轮证书校验参考 Syncthing Android 既有提交 da8016d1；0.6.596 无新增上游提交（Syncthing 本地 3875bc416、远端 main 738262989 未变）；本轮引用既有提交 d71087490、05b6704ef 的连接生命周期语义；0.6.595 远端 main 较本地参考 HEAD 3875bc416 多 1 个提交：738262989 fix: use os.Root to restrict filesystem access (#11021)（本轮引用）；0.6.594 参考既有提交 97cb72a60 chore(versioner): attempt to prevent blatantly unsafe external versioner commands 与 733f63592 fix(versioner): handle invalid empty command（本地参考 HEAD 3875bc416、远端 main 仍 738262989 未变）；0.6.593 无新增上游提交（复核既有 watchaggregator 聚合模型；本地参考 HEAD 3875bc416、远端 main 仍 738262989 未变）；0.6.592 无新增上游提交（复核既有 scanErrors 失败项模型；本地参考 HEAD 3875bc416、远端 main 仍 738262989 未变）；0.6.591 新增参考上游 738262989 fix: use os.Root to restrict filesystem access (#11021)；28e897921 build(deps): incontainer package moved (#11022) 为依赖/镜像构建改动未迁移；0.6.590 参考既有 scanErrors 失败项模型（未新增上游提交）；本地参考 HEAD 3875bc416 未变；0.6.589 参考既有提交 605fd6d72（fix(ignore): ensure normalization of patterns and paths match）；本地参考 HEAD 3875bc416 未变；0.6.588 参考既有提交 f07853b51（lib/model: verify local change before applying metadata shortcut）与 d6d0181f7（lib/model: don't ignore blocks when reconciling receive-only folder）；本地参考 HEAD 3875bc416 未变；0.6.587 参考既有提交 ab8dcf844（fix(protocol): convert panics on bad data to protocol errors #10923）与 f1d631d66（fix(protocol): loosen restriction on size of directory entries #10743）；本地参考 HEAD 3875bc416 未变；0.6.586 参考既有提交 5464970c5（确保版本器归档目录权限）；本地参考 HEAD 3875bc416 未变；0.6.585 参考既有提交 6be1ff848（fix(protocol): handle zero-size requests）；本地参考 HEAD 3875bc416 未变；0.6.584 参考既有提交 a5cbeeafe（improve symlink resilience in file shortcut）与 c1d8045d8（allow loading ignore patterns behind symlink）；本地参考 HEAD 3875bc416 未变；0.6.583 参考既有提交 f7f2e7c70（check if context canceled when scanning）与 42db6280e（earlier free-space check）；本地参考 HEAD 3875bc416（v2.2.1-rc.1-1-g3875bc416）与远端 main 738262989 无新提交；0.6.582 参考既有提交 f6428af4c（always expect & validate block hash in requests）与 58d7abfae（严格接收加密哈希）；本地参考 HEAD 3875bc416 与远端 main 仍 738262989 未变；0.6.581 复核本地参考 HEAD 3875bc416 未变、远端 main 仍 738262989（已在 0.6.571 审计）；0.6.580 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.579 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.578 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.577 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.576 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.575 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.574 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.573 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.572 复核本地参考 HEAD 3875bc416 与远端 main 无新提交；0.6.571 远端 main 已 fetch 审计新提交 738262989（use os.Root to restrict filesystem access）与 28e897921（依赖更新），本地参考 HEAD 3875bc416 未变；0.6.570 复核既有提交 7eee65afc（协议入站消息边界）并参考 LocalSend 既有提交 d73532df（请求体 413 限额）；本地参考 HEAD 3875bc416 未变；0.6.569 参考既有提交 604b5e166、2d2ffc160、97cb72a60（本地参考 HEAD 3875bc416 未变）；0.6.568 参考既有提交 7eee65afc；",
        newFeatures: "0.6.690 无新增 Syncthing 用户功能（共享根监听目录检查与元数据事件过滤异步化为插件自身审计）；0.6.689 无新增 Syncthing 用户功能（同步目录健康、标记与完成脚本异步化为插件自身审计）；0.6.688 无新增 Syncthing 用户功能（同步路径守卫与冲突准备异步化为插件自身审计）；0.6.687 无新增 Syncthing 用户功能（同步服务写入与分片提交落盘异步化为插件自身审计）；0.6.686 无新增 Syncthing 用户功能（临时接收接受流程异步化为插件自身审计）；0.6.685 无新增 Syncthing 用户功能（过期临时产物清理异步化为插件自身审计）；0.6.684 无新增 Syncthing 用户功能（接收目标解析/共享下载时间回写异步化为插件自身审计）；0.6.683 无新增 Syncthing 用户功能（临时接收落盘/时间回写/清理异步化为插件自身审计）；0.6.682 无新增 Syncthing 用户功能（共享下载接收流式写入与落盘异步化为插件自身审计）；0.6.681 无新增 Syncthing 用户功能（临时接收流式写入与校验异步化为插件自身审计）；0.6.680 无新增 Syncthing 用户功能（临时发送上传分片读取异步化为插件自身审计）；0.6.679 无新增 Syncthing 用户功能（临时发送可读性预检异步化与取消为插件自身审计）；0.6.678 无新增 Syncthing 用户功能（临时发送校验和异步计算与取消为插件自身审计）；0.6.677 无新增 Syncthing 用户功能（共享下载启动扫描进度/取消为插件自身审计）；0.6.676 无新增 Syncthing 用户功能（临时发送目录扫描异步分片与可取消为插件自身审计）；0.6.675 无新增 Syncthing 用户功能（同步 HTTP 长时上传超时修正与空闲连接回收为插件自身审计并参考流式上传行为）；0.6.674 无新增 Syncthing 用户功能（本轮为 LocalSend ff2995c9 纳秒级文件时间戳并入临时收发）；0.6.673 网页互传「在浏览器打开」在需要 PIN 时自动使用 10 秒一次性免 PIN 登录链接，浏览器打开后自动建立会话 Cookie 并 307 去掉地址栏 token；诊断与支持包展示一次性登录令牌统计，清除网页互传会话同时清理未使用令牌；0.6.672 网页互传设置新增「网页互传会话 Cookie 路径」「网页互传会话有效期（秒）」与「清除全部网页互传会话」按钮：浏览器 PIN 校验通过后持 HttpOnly 会话 Cookie 继续上传/下载，路径与有效期可配置，改 PIN/关闭网页互传/导入配置即失效；0.6.671 局域网同步出站 HTTP/HTTPS 代理：设置页新增代理 URL 与排除主机，桌面端经 openProxyTunnel 建立 CONNECT 隧道转发同步主动出站，排除主机直连，代理失败不回退，30x 重定向拒绝，诊断脱敏，移动端明确提示仅桌面端；0.6.669 无新增 Syncthing 用户功能（本轮新增来自 LocalSend OpenFileDialog 自动打开提示）；0.6.668 无新增 Syncthing 用户功能；0.6.667 无新增 Syncthing 用户功能（参考既有自定义 HTTPS 证书语义补齐界面入口）；0.6.665 无新增 Syncthing 用户功能；0.6.664 无新增 Syncthing 用户功能；0.6.663 无新增 Syncthing 用户功能；0.6.662 无新增 Syncthing 用户功能；0.6.661 无新增 Syncthing 用户功能；0.6.660 无新增 Syncthing 用户功能；0.6.659 局域网同步设置新增「临时接收历史保留条数」（默认 500，范围 1~5000），限制本机接收历史保存与展示条数，不删除已接收文件；0.6.658 局域网同步设置新增「同步服务最大连接数」（默认 64）与「同步服务单 IP 最大连接数」（默认 8），均支持 0 = 不限，修改立即生效；0.6.657 局域网同步设置新增全局「删除墓碑保留期（天）」（默认 455 天，0 = 永久保留，正数最低 1 天），替换此前固定 30 天；0.6.656 局域网发现设置新增「发现公告携带本机地址」开关（默认开启），关闭后发现公告省略 addrs 字段，其他设备仍可按数据包来源地址发现；0.6.655 局域网同步双向任务两侧都改时，对端基于本机当前内容修改（prevHash 等于本机哈希）直接拉取对端版本，不产生冲突副本；预览仅报告拉取；0.6.654 无新增 Syncthing 用户功能；354170 连接方式可配置对端网页互传端口 RemoteGUIPort 并一键打开该主机网页互传页；0.6.652 无新增 Syncthing 用户功能；0.6.651 局域网同步任务新增「对端删除在冲突中获胜（本机修改另存副本）」开关：默认关闭；开启后双向任务中对端已删且本机已改的文件删除获胜，本机修改另存冲突副本，预览/逐项跳过/保留本机均可用，仅推送不自动删本机；0.6.650 局域网同步任务编辑保留未编辑字段：仅覆盖任务表单负责的字段，保留隐藏/未来字段（如 collabPollMs、xattrFilter），显式清空项仍生效；0.6.649 局域网同步属主相等判定放宽：UID/GID 同时一致或属主/属组名称同时一致且非空即视为同一属主，修复两端名称→数字 ID 映射不同导致的反复变更与 Receive Only 误报；0.6.648 局域网同步引入清单不再导出不受信任设备（不泄露其名称/地址/令牌/忽略目录等字段），导入清单时跳过旧版不受信任条目并保留本机手工标记的不受信任状态；0.6.647 局域网同步连接方式新增「引入者设备」「保留引入设备」选项；已认证对端 ping 返回本机其他电脑端连接方式清单并自动引入/更新/移除链路；列表显示「由「…」引入」并支持点击切换；诊断摘要与 JSON 导出展示引入者/保留引入/自动引入统计；0.6.646 局域网同步连接方式新增「自动接受共享目录」与「忽略共享目录」选项；入站未知共享根按连接方式自动建立接收共享根或静默忽略（不记待确认）；连接方式对话框、诊断摘要与 JSON 导出展示配置与入站统计；0.6.645 局域网同步连接方式新增「设备级允许网络」规则列表（CIDR/IP 允许与 !拒绝首命中）；出站/入站按来源与对端地址校验，未命中返回 403；连接方式对话框、诊断摘要与 JSON 导出展示规则与拒绝统计；0.6.644 局域网同步连接方式新增「不受信任设备」标记；匹配任务必须为接收端加密目录，或仅推送并填写加密密码；连接方式/任务对话框保存校验、运行守卫、自动同步条件跳过，任务摘要、诊断摘要与 JSON 导出展示不受信任状态；0.6.643 局域网同步任务新增「接收端加密目录」与「加密密码」配置；受信任端仅推送时把文件内容与路径加密为 .lanenc 密文镜像，对端只保存密文、不主动同步；任务摘要、诊断与 JSON 导出展示加密状态；0.6.642 局域网同步任务新增「块索引」「跨文件夹块复用」默认开启选项；拉取大文件时优先复用本机旧版本/同任务/其他任务块索引中的 SHA-256 块，未命中块才向对端分片拉取；任务对话框、任务摘要、诊断摘要与 JSON 导出展示；0.6.641 局域网同步任务新增「拉取文件并发」选项（空/0 自动默认 2 路，或 1~256 指定并受 2×CPU 封顶），拉取文件按 Copiers 并发执行；0.6.640 局域网同步任务新增「扫描哈希并发」选项（空/0 自动按平台与 CPU 核数，或 1~64 路），三种扫描后端并行计算待哈希小文件 SHA-256；0.6.639 局域网同步任务新增「分片并行连接」选项（1~8，默认 1 单路顺序），大文件分片可并发拉取并按偏移升序落盘；0.6.638 局域网同步任务新增「块拉取顺序」选项（inOrder 默认 / standard 本机分块优先 / random 随机），大文件分片拉取按窗口重排请求顺序且仍按偏移升序落盘；0.6.637 局域网同步任务新增「忽略权限位」开关：不比较、不发送、不应用 POSIX 权限位，本机保持现有权限；0.6.636 局域网同步拉取全零分片默认省略网络传输，桌面原生优先留空稀疏落盘；任务对话框「文件夹行为」新增「禁用稀疏文件（全零分片强制写零）」开关；0.6.635 局域网同步桌面 Linux/macOS 任务新增「同步扩展属性」与「发送本机扩展属性」开关（默认关闭），支持 POSIX xattr 元数据同步与过滤；0.6.634 局域网同步桌面 Linux/macOS 任务新增「同步属主/属组」与「发送本机属主/属组」开关（默认关闭），支持跨设备属主元数据同步与按名称优先/数值回退 chown；0.6.633 局域网同步桌面 Linux/macOS 任务新增「新建目录与文件沿用父目录属主」开关（默认关闭），开启后新建的各级父目录与落盘文件会尽量沿用父目录 uid/gid；0.6.632 局域网同步在 Linux/macOS 桌面之间保留并同步文件权限位（可执行位/读写位），权限位变化会像内容变化一样被检测并同步；0.6.631 仅拉取任务本机改动与远端内容一致时自动并回基线，可从「仅拉取本机变更」计数中消除，避免反复提示；0.6.630 无新增 Syncthing 用户功能；0.6.629 待确认访问「移除」按钮与说明明确不加入忽略、对端再次访问/请求会重新出现并给出移除成功提示；任务连接串/对端令牌与设置同步令牌/隧道令牌禁用自动填充、拼写检查与自动纠错（参考既有 3993f62be / ab9b11749）；0.6.628 仅拉取任务「还原本地更改」只在空闲且存在本机保护改动时可点，忙碌/暂停/无保护改动时禁用并显示原因，成功还原后自动回到禁用态（参考既有 c8c38f735）；0.6.627 同步收尾有校验失败/失败项/断点/时间片待续跑时不再显示同步完成，不更新上次成功时间、不通知对端已同步，各端统一显示失败/续传/续跑状态（参考既有 f57e92c20）；0.6.626 无新增 Syncthing 用户功能；0.6.625 无新增 Syncthing 用户功能；0.6.624 无新增 Syncthing 用户功能；0.6.623 无新增 Syncthing 用户功能；0.6.622 无新增 Syncthing 用户功能；0.6.621 无新增 Syncthing 用户功能（远端差异为 CI/依赖与已迁移 os.Root）；0.6.620 无新增 Syncthing 特性（复核本地/远端未变）；0.6.619 无新增 Syncthing 特性（复核本地/远端未变）；0.6.618 无新增 Syncthing 特性（复核本地/远端未变）；0.6.617 无新增 Syncthing 特性（复核本地/远端未变）；0.6.616 无新增 Syncthing 特性（复核本地/远端未变）；0.6.615 无新增 Syncthing 特性（复核本地/远端未变）；0.6.614 无新增 Syncthing 特性（复核本地/远端未变）；0.6.613 无新增 Syncthing 特性（复核本地/远端未变）；0.6.612 版本清理空目录与同时间稳定排序、版本总大小上限 MiB 口径（复核本地/远端未变，参考既有 cleanByAgeAndSize）；0.6.611 无新增 Syncthing 特性（复核本地/远端未变）；0.6.610 无新增 Syncthing 特性（复核本地/远端未变）；0.6.609 无新增 Syncthing 特性（复核本地/远端未变）；0.6.608 无新增 Syncthing 特性（复核本地/远端未变）；0.6.607 无新增 Syncthing 特性（复核本地/远端未变）；0.6.606 无新增 Syncthing 特性（复核本地/远端未变）；0.6.605 无新增 Syncthing 特性（复核本地/远端未变）；0.6.604 监听秒值换算整数毫秒与定时器上限钳制（resolveLanRootWatchDelayMs/resolveLanWatcherTimeoutMs，参考 9bb4747df）；0.6.603 同步根路径分段折叠相对解析（lanSyncPathRelUnderRoot，参考 8b76c4fae）与暂停连接失败拨号隐藏（filterPausedLanDialStatuses，参考 421505891）；0.6.602 对端清单严格解析与扫描错误保护（files 缺失或非法路径根级 fail-closed，畸形条目路径级 scanErrors，保留 size=-1/mtimeMs=0/浮点时间，畸形超限截断，参考 6606e6b4d 严格校验思路）；0.6.601 无新增同步功能（复核无新提交，本轮聚焦 LocalSend 公告探测背压与接收连接韧性）；0.6.600 无新增同步功能（复核无新提交，本轮聚焦 LocalSend 临时收发时间戳保真）；0.6.599 自定义 HTTPS 证书公钥类型兼容校验（参考 Syncthing Android 95c05aa5：evaluateLocalSendHttpsKeyCompatibility 仅允许 RSA 与 EC P-256/P-384，拒绝 Ed25519/Ed448/EC P-521/secp256k1/未知曲线，validateCustomLocalSendIdentity 新增 keyType 分项检查，导入前失败禁用应用，应用/核验/已保存加载同源拒绝并回退旧配置，lanTempCustomCertKeyType0599ForTest 自检桌面 17 项/移动端 10 项）；0.6.598 局域网发现跳过点对点/蜂窝/隧道与不支持组播网卡（describeLanInterfaceEligibility、预览忽略原因、IPv4/IPv6 枚举/广播/组播/同网段判定过滤、lanDiscoveryInterfaceGuard0598ForTest 自检桌面 21 项/移动端 14 项）；0.6.597 自定义 HTTPS 证书校验与回滚（参考 Syncthing Android da8016d1，lanTempCustomCert0597ForTest 自检）；0.6.596 局域网出站 HTTP 响应收口与上传超时加固（响应正文 cancel、上传空闲超时/早响应停传、代理取消信号清理、敏感 URL 脱敏、lanTempHttpLifecycle0596ForTest 自检）；0.6.595 临时收发根目录约束与符号链接防护（lanTempAssertNativePathWithinRoot、lanTempRelativeEscapesRoot、lanTempAssertShareFileReadable、共享 allowedRoots、稳定错误码 LAN_TEMP_SYMLINK_TRAVERSAL）及 lanTempPathGuard0595ForTest 自检；0.6.594 外部版本命令模板注入防护（validateLanExternalVersionCommand、运行前与保存时校验、空命令/未闭合引号中文错误）及 lanSyncExternalVersionCommand0594ForTest 14 项自检；0.6.593 共享根监听事件聚合（同路径混合事件合并、祖先目录覆盖、事件上限折叠）与防抖最长等待（沿用 FSWatcherTimeoutS 公式）及 lanSyncRootWatchAggregator0593ForTest 13 项自检；0.6.592 对端 /list 与设备隧道列表扫描错误回传（scanErrors 最多 500 条、scanErrorsTruncated、根读取失败报错不返回空清单、不缓存不干净扫描）与客户端对端扫描失败路径保护（跳过并保留基线、不镜像删除/拉取/推送、重命名捷径与批量删除保护排除、失败项记录「对端扫描失败」）及 lanSyncRemoteScanErrorGuard0592ForTest 14 项自检；0.6.591 同步根全路径边界复核与 readRange/appendPart/commitPart/dropPart/partSize 加固、append 显式偏移与覆盖写校验后截断、无跟随 fsync 及 lanSyncRootConfinement0591ForTest 自检；0.6.590 扫描失败路径防误删（目录/嵌套目录/单文件错误跳过同步并保留基线、阻止拉取、不计入批量删除保护）及 lanSyncScanErrorGuard0590ForTest 8 项自检；0.6.589 忽略规则与匹配路径原生 Unicode 归一（NFC/NFD 双向命中、保留原始规则文本）及 lanSyncIgnoreUnicode0589ForTest 12 项自检；0.6.588 首轮/已有基线同内容捷径本地扫描快照核验、mtime 捷径体积已知且相等前置约束、过期快照安全跳过待重扫、lanSyncVerifyScannedLocalItem 与 lanSyncShortcutVerify0588ForTest 11 项自检；0.6.587 设备隧道分块写入参数严格校验与 400 协议错误回传（大小/偏移/mtime/路径/Base64/块哈希，writeFinish 完成大小一致，agent WebSocket 错误保留 status/code；附 lanSyncWriteProtocol0587ForTest 14 项自检）；0.6.586 版本归档目录权限复制与 u+rwx 修复（新建归档目录复制源目录 group/other 并覆盖 umask，已有只读归档目录补用户 rwx；附 lanSyncHardening0586ForTest 自检）；0.6.585 零长度分片读取与读取边界校验（length=0 合法 no-op 不回退整块读取、非法范围参数 400、零长度不占入站预算与真实 total 返回；lanSyncZeroSize0585ForTest 10 项自检）；0.6.584 重命名捷径类型校验与忽略文件符号链接读取（renameNativeFile 前后校验普通文件、拒绝目录/符号链接/链接目标，失败回退普通同步；根 .stignore 与 #include 允许最终项符号链接，父级链接拒绝且句柄复查普通文件，默认读取无跟随）；0.6.583 同步扫描取消信号与拉取前磁盘预检（扫描遍历响应 AbortSignal 并复位 agent 扫描状态，拉取在创建分片/网络读取前校验磁盘余量）；0.6.582 设备隧道分块写入 SHA-256 块哈希强制校验（块请求必带规范 sha256:<64位小写十六进制> 并在接收端比对内容哈希，缺失/格式错误/不匹配拒绝写盘、不推进进度；发送端分块计算一次并随请求传递，旧版对端需升级）；0.6.581 无新增同步功能（复核无新提交）；0.6.580 无新增同步功能（复核无新提交）；0.6.579 无新增同步功能（复核无新提交）；0.6.578 无新增同步功能（复核无新提交）；0.6.577 无新增同步功能（复核本地/远端无新提交）；0.6.576 无新增同步功能（复核无新提交）；0.6.575 任务级「忽略对端删除」（参考 FolderConfiguration.IgnoreDelete：忽略远端删除保留本端与基线、不写标记、不计需处理项，本端修改重推、本端删除仍传播）；0.6.574 无新增同步功能（复核无新提交）；0.6.573 网页互传上传逐文件百分比进度与取消上传（中止 XHR/等待确认请求并通知接收方取消清理）；0.6.572 临时接收/共享下载写入前磁盘余量保护（256MB 兜底、可配置最小余量取严格、准备阶段 507、上传前剩余总量复查、失败清理）；0.6.571 共享根读取/stat 父级与最终项链接拒绝、O_NOFOLLOW 打开复查、分片临时文件独占/无跟随追加与原子写无跟随覆盖；0.6.570 同步服务端入站请求体声明预检/分块 413 不销毁连接、中断收口与 Expect: 100-continue 提前 413；0.6.569 HTTP 客户端响应上限/截断检测与外部版本命令环境凭证过滤；0.6.568 WebSocket 入站帧/分片消息硬上限（1009）、帧头/控制帧/续帧协议校验（1002）与心跳超时连接清理；",
        newVersion: "0.6.690 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.689 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.688 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.687 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.686 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.685 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.684 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.683 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.682 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.681 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.680 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.679 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.678 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.677 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.676 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移提交；0.6.675 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 3660f2d62，无新增可迁移功能提交；0.6.674 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f，无新增可迁移提交；0.6.673 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；参考既有提交 9da9c11ef；0.6.672 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；参考既有提交 987e63117；0.6.671 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；参考既有提交 84c6b3791；0.6.669 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.668 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.665 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.664 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.663 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.662 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.661 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.660 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.659 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.658 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.657 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.656 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f；0.6.655 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 718c411a5；0.6.654 复核本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；360908 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.652 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.651 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.650 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.649 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.648 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.647 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.646 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.645 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.644 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.643 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.642 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.641 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.640 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.639 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.638 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.637 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.636 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.635 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.634 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.633 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.632 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.631 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.630 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.629 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.628 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.627 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.626 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.625 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.624 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f）；0.6.623 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f），v2.2.1-rc.2 tag 738262989；0.6.622 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f），v2.2.1-rc.2 tag 738262989；0.6.621 本地参考 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main b8f60677f（v2.2.1-rc.1-6-gb8f60677f），v2.2.1-rc.2 tag 738262989；0.6.620 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.619 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.618 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.617 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.616 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.615 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.614 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.613 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.612 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.611 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.610 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.609 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.608 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.607 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.606 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.605 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.604 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.603 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.602 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.601 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.600 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989 未变；0.6.599 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989（证书公钥类型兼容校验参考 Syncthing Android customHttpsCert@95c05aa5）；0.6.598 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989；0.6.597 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989；0.6.596 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 738262989；0.6.595 本地参考仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 为 738262989（含 os.Root 提交）；0.6.594 复核本地仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 仍 738262989 未变；0.6.593 复核本地仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 仍 738262989 未变；0.6.592 复核本地仍 3875bc416（v2.2.1-rc.1-1-g3875bc416），远端 main 仍 738262989 未变；0.6.591 拉取 origin/main 更新至 738262989（本地参考 HEAD 仍 3875bc416，v2.2.1-rc.1-1-g3875bc416 之后 2 个提交）；0.6.590 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.589 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.588 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.587 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.586 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.585 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.584 复核本地 HEAD 3875bc416 未变（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.583 复核本地 HEAD 3875bc416 未变、远端 main 仍 738262989（v2.2.1-rc.1-1-g3875bc416）；0.6.582 复核本地 HEAD 3875bc416 未变、远端 main 仍 738262989（v2.2.1-rc.1-1-g3875bc416）；0.6.581 复核本地 HEAD 3875bc416 未变、远端 main 仍 738262989（v2.2.1-rc.1-1-g3875bc416）；0.6.580 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.579 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.578 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.577 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.576 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.575 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.574 复核本地 HEAD 3875bc416 未变、远端 main 无新提交（仍 v2.2.1-rc.1-1-g3875bc416）；0.6.573 复核本地 HEAD 3875bc416 未变、远端 main 无新提交；本地仍 v2.2.1-rc.1-1-g3875bc416（远端 main 已含 738262989 新提交）",
    },
    {
        type: "other",
        sourceId: "syncthing-android",
        name: "Syncthing Android",
        description: "Syncthing 的 Android 客户端，参考其运行条件监控与移动端同步设置，按功能并入本插件局域网同步的自动/实时触发条件。",
        author: "Syncthing Android Contributors",
        version: "v2.2.1.0-rc.1",
        license: "MPL-2.0",
        url: "https://github.com/researchxxl/syncthing-android",
        tags: ["参考仓库", "文件同步", "Android"],
        feature: "0.6.690 无新增 Android 能力（共享根监听异步化与临时接收空间预检异步化为插件通用桌面/移动逻辑，移动端继续跳过本地磁盘空间预检并校验 API 形态）；0.6.689 无新增 Android 能力（同步目录健康/标记/完成脚本异步化为插件通用桌面/移动逻辑，移动端继续校验 API 形态并按平台跳过磁盘用例）；0.6.688 无新增 Android 能力（同步路径守卫与冲突准备异步化为插件通用桌面/移动逻辑，移动端继续校验 API 形态并按平台跳过磁盘用例）；0.6.687 无新增 Android 能力（同步服务写入与分片提交落盘异步化为插件通用桌面/移动逻辑，移动端继续校验 API 形态并按平台跳过磁盘用例）；0.6.686 无新增 Android 能力（临时接收接受流程异步化为插件通用临时收发逻辑，移动端继续校验 API 形态并按平台跳过磁盘用例）；0.6.685 无新增 Android 能力（过期临时产物清理异步化为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.684 无新增 Android 能力（临时接收目标解析与共享下载时间回写异步化为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.683 无新增 Android 能力（临时接收落盘/时间回写/暂存清理异步化为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.682 无新增 Android 能力（共享下载接收流式写入/落盘异步化与取消清理为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.681 无新增 Android 能力（临时接收流式写入/校验异步化与私有临时传送异步追加为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.680 无新增 Android 能力（临时发送上传分片异步读取、取消与句柄关闭为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.679 无新增 Android 能力（临时发送可读性预检异步化、批量进度、取消与句柄关闭为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.678 无新增 Android 能力（临时发送校验和异步分片读取、取消与句柄关闭为插件通用临时收发逻辑，移动端继续仅校验 API 形态并按平台跳过磁盘用例）；0.6.677 无新增 Android 能力（共享下载扫描异步化与取消为插件桌面端共享下载行为，临时发送/移动端共享目录扫描沿用 0.6.676/0.6.677 异步进度/取消逻辑）；0.6.676/0.6.677 异步进度/取消逻辑）；.6.676 无新增 Android 能力（临时发送/共享目录扫描异步分片与取消为插件通用临时收发逻辑，移动端共享存储目录扫描同步接入）；0.6.675 无新增 Android 能力（HTTP 超时修正与空闲连接回收为插件桌面端服务行为，参考流式上传行为）；0.6.674 无新增 Android 能力（临时收发纳秒级时间戳保真来自 LocalSend ff2995c9）；0.6.673 无新增 Android 能力（一次性登录令牌来自 Syncthing 桌面参考）；局域网同步运行条件 / 全局运行条件 / 持久暂停 / 设备级自定义同步条件 / 精确时间显示 / 配置备份密码加密 / 配置备份目录 / 配置备份字段扩展 / 详细调试日志与调试设施筛选 / external 版本环境变量 / 设备最近在线缓存 / 已知 Wi‑Fi SSID 缓存与白名单开关 / 已知 Wi‑Fi SSID 缓存与白名单开关 / 会话传输流量与速率统计 / 最近变更列表（RecentChanges）/ 文件夹完成度百分比 / 本机监听异常展示 / 运行状态（运行时长·内存占用·发现通道）/ 服务监听状态 / 最近连接尝试 / 发现错误（SystemStatus） / 系统错误日志 / 运行判定说明 / 待确认访问与待确认共享目录 / 设备最近访问与连接统计（DeviceStat lastSeen 缓存） / 对端完成度与总体同步进度（RemoteCompletion / LocalCompletion / getTotalSyncCompletion） / 根目录 .stignore 忽略规则编辑与路径测试（FolderIgnoreList / getFolderIgnoreList / postFolderIgnoreList） / 文件夹状态快照与详情窗口（/rest/db/status、FolderStatus） / 待处理项/对端还需/仅拉取本机变更清单（/rest/db/need、/rest/db/remoteneed、/rest/db/localchanged） / 文件索引浏览与单文件详情（/rest/db/browse、/rest/db/file） / 文件夹状态本机与全局不一致提示（FolderStatus） / 外发请求标识与连接关闭（共用局域网收发链路复核） / 同步服务端入站请求体边界（声明长度预检 413 / 分块累计 / 中断收口 / Expect: 100-continue 预检） / 共享根读取与分片临时文件路径无跟随加固（与桌面端共用服务端） / 临时接收与共享下载磁盘余量保护（与桌面端共用实现） / 网页互传上传进度与取消上传（与桌面端共用实现） / 移动端第三方互传 HTTP 发送与探测（参考移动端完整主动发送方向，本插件安卓端无 Node 时经思源内核代理发送，与桌面端共用实现） / 对端 /list 扫描失败路径保护与 scanErrors 回传（与桌面端共用） / 共享根监听事件聚合与最长等待（共用桌面端实现） / 外部版本命令模板注入防护（共用纯逻辑校验） / 临时收发在移动端共享存储保留路径清洗与桥接边界（桌面端真实链接约束不适用） / 移动端临时收发与内核代理出站沿用取消信号清理、响应释放与 URL 脱敏口径（本轮参考 Syncthing/LocalSend，无新增 Android 原生项） / 自定义 HTTPS 证书与私钥校验加固、应用后指纹核验与失败回滚（参考 da8016d1） / 局域网发现跳过 Android 蜂窝/点对点与不支持组播网卡（与 Syncthing 发现过滤共用） / 自定义 HTTPS 证书拒绝 Android 无法连接的密钥类型（参考 customHttpsCert@95c05aa5：仅允许 RSA 与 EC P-256/P-384，拒绝 Ed25519/Ed448/EC P-521/secp256k1/未知曲线） / 公告应答探测有界并发池与队列背压（跨端共用 JS） / HTTP/HTTPS 服务端 clientError 畸形请求 400 并继续监听（移动端无 Node HTTP 监听时跳过） / 状态栏悬浮面板本机与对端文件数/字节不一致提示（参考 5c156a91 语义，与文件夹状态窗口/摘要既有实现一致）",
        status: "included",
        note: "0.6.690 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮监听与空间预检异步化为插件通用能力，不涉及 Android 原生能力；0.6.689 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮目录健康与标记异步化为插件通用能力，不涉及 Android 原生能力；0.6.688 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮路径守卫异步化为插件通用能力，不涉及 Android 原生能力；0.6.687 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮写入异步化为插件通用能力，不涉及 Android 原生能力；0.6.686 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮接受流程异步化为插件通用能力，不涉及 Android 原生能力；0.6.685 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮清理异步化为插件通用能力，不涉及 Android 原生能力；0.6.684 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮接收目标解析异步化为插件通用能力，不涉及 Android 原生能力；0.6.683 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮临时接收落盘异步化为插件通用能力，不涉及 Android 原生能力；0.6.682 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮共享下载接收异步化为插件通用临时收发能力，不涉及 Android 原生能力；0.6.681 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮接收流式写入异步化为插件通用临时收发能力，不涉及 Android 原生能力；0.6.680 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮上传分片异步读取为插件通用临时收发能力，不涉及 Android 原生能力；0.6.679 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮批量预检异步化为插件通用临时收发能力，不涉及 Android 原生能力；0.6.678 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮校验和异步计算为插件通用临时收发能力，不涉及 Android 原生能力；0.6.677 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮共享下载启动扫描进度/取消为插件通用临时收发能力，不涉及 Android 原生能力；0.6.676 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮扫描异步分片与取消为插件通用逻辑（移动端 shared:// 目录扫描接入同一取消/进度机制），不涉及 Android 原生能力；0.6.675 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮 HTTP 超时修正为插件桌面端服务行为，不涉及 Android 原生能力；0.6.674 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮纳秒时间戳增量来自 LocalSend ff2995c9，不涉及 Android 原生能力；0.6.673 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮一次性登录令牌增量来自 Syncthing 桌面 9da9c11ef，不涉及 Android 原生能力；0.6.672 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮增量来自 Syncthing 桌面会话 Cookie 路径/有效期配置参考，不涉及 Android 原生能力；0.6.671 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮增量来自 Syncthing 桌面 Dialer HTTP/HTTPS CONNECT 代理参考，不涉及 Android 原生能力；0.6.670 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮增量来自 LocalSend 后台发送逐文件状态与失败文件重试，不涉及同步协议；0.6.669 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮增量来自 LocalSend 自动接收完成打开文件倒计时弹窗，不涉及同步协议；0.6.668 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮增量来自 LocalSend 无法打开文件提示弹窗，不涉及同步协议；0.6.667 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；本轮将既有 customHttpsCert 分支 da8016d1（自定义 HTTPS 证书校验、应用后指纹核验与失败回滚）语义对应的界面入口接入设置页弹窗；0.6.665 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.664 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.663 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.662 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.661 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.660 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.659 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.658 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.657 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.656 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745c，无新增可迁移提交；0.6.655 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.654 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；369382 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，本轮参考既有提交 5eefac14（Update Syncthing configuration models）新增的 Device.remoteGUIPort 字段，映射到连接方式 remoteGuiPort 与网页互传打开入口；其余 Android 壳层/状态模型不迁移；0.6.652 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，本轮参考既有提交 66cfe60e 实现每十次启动触发版本清理；07d38db0 配置字段复核均已对应到现有任务/设备链接设置，不迁移 native Activity/状态模型；0.6.651 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.650 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.649 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.648 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.647 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.646 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.645 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.644 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.643 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745（远端仅 Bump Syncthing submodule to v2.2.1-rc.2），无新增可迁移提交；0.6.642 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745（远端仅 Bump Syncthing submodule to v2.2.1-rc.2），无新增可迁移提交；0.6.641 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745（远端仅 Bump Syncthing submodule to v2.2.1-rc.2），无新增可迁移提交；0.6.640 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.639 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.638 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.637 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.636 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.635 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.634 复核 Syncthing Android 本地 HEAD 581a252f、远端 main 41437745，无新增可迁移提交；0.6.633 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745，无新增可迁移提交；0.6.632 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745，无新增可迁移提交；0.6.631 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745，无新增可迁移提交；0.6.630 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745，无新增可迁移提交；0.6.629 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745（无新增可迁移用户提交）；0.6.628 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745（无新增可迁移用户提交）；0.6.627 复核 Syncthing Android 本地 HEAD 581a252fd、远端 main 41437745（无新增可迁移用户提交）；0.6.626 参考 Syncthing Android 既有提交 b29ca0e3（SyncthingRunnable: Truncate log file in constant memory），守护进程 daemon.log 超限时按尾部完整行常量内存裁剪而非整文件清空；0.6.625 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745）：无新增可迁移用户功能；本轮增量来自 LocalSend 2733c962；0.6.624 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745）：远端仅同步子模块版本提交；本轮增量来自 LocalSend f39ee29b；0.6.623 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745）：远端仅 1 个同步子模块版本提交；本轮增量来自 LocalSend c493a4fa；0.6.622 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745）：无新增提交或资源改动；本轮增量来自 LocalSend e05d12a9 / 84b17d4b / 0b4639ad；0.6.621 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745）：远端仅将 Syncthing 子模块 gitlink 从 1a604557 升至 738262989，无 Kotlin/Java/资源改动；本轮增量来自 LocalSend 02e478ec 与 22d6f2b7；0.6.620 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增可迁移提交，增量来自 LocalSend 既有提交 fba682ff 与 6192d439；0.6.619 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增可迁移提交，增量来自 LocalSend 既有提交 8bd9a1d8 与 89881acb；0.6.618 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：继续参考既有提交 9995624e（Settings: Add eye toggle to show/hide the import/export password），在配置备份密码输入（设置页导出密码）与导入配置弹窗密码输入右侧新增显示/隐藏切换按钮，初始密文且切换不清空输入值；0.6.617 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：继续参考既有提交 b9618ac6（导入配置后无效路径/缺失标记自动重置数据库），在配置备份导入链路接入本端目录与文件夹标记检查，异常任务自动重置同步基线与范围记录；0.6.616 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：继续参考既有提交 394749ea（VersioningMaxSize），在 0.6.612 容量上限之上补齐小数 MiB 输入、最多 6 位小数四舍五入、按字节四舍五入与非法输入保留原值；0.6.615 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：参考既有提交 095976dd（feat(run-conditions): add a configurable minimum battery level #472）的最低电量仅电池供电生效、充电不限制与运行原因修正；全局电源为仅充电时禁用最低电量输入并说明；任务/设备表单占位改为 0=关闭；0.6.614 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增可迁移提交，增量来自 LocalSend 既有剩余时间按天展示提交；0.6.613 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增可迁移提交，增量来自 LocalSend 既有 visualId 识别码展示；0.6.612 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：参考既有提交 394749ea 对齐版本总大小上限 MiB 文案与提示，空目录清理与稳定排序在现有 TypeScript 同步引擎内合入；0.6.611 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；测速与改名回车在现有 TypeScript 源码内合入；0.6.610 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；扫描取消在现有 TypeScript 源码内合入；0.6.609 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；身份验证入口收口在现有 TypeScript 源码内合入；0.6.608 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；自动接收双开关互斥在现有 TypeScript 源码内合入；0.6.607 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；发送端文件名 NFC 归一在现有 TypeScript 源码内合入；0.6.606 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；快捷键边界与文件名 NFC 归一在现有 TypeScript 源码内合入；0.6.605 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；远端文本清理在现有 TypeScript 源码内合入；0.6.604 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；监听时长归一与接收实际路径解析均在现有 TypeScript 源码内合入；0.6.603 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；本轮路径解析与暂停拨号隐藏功能来自 Syncthing 桌面端既有提交，Sidebar/诊断过滤在现有 TypeScript 源码内合入；0.6.602 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项；将既有提交 5c156a91（本地文件夹状态与全局状态不一致时显式提示）补到状态栏悬浮面板入口，新增本机/对端文件数与字节不一致文案（运行中/错误不显示、一致/缺失不显示），与 0.6.552 文件夹状态窗口/摘要/诊断语义一致；0.6.601 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项，公告应答探测有界池与 HTTP/HTTPS clientError 韧性为跨端共用 JS 能力；0.6.600 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移项，临时收发时间戳保真为跨端共用 JS 能力（桌面原生 fs 采集与回写双时间，移动端 shared:// 扫描无 atime、共享存储桥仅回写 mtime）；0.6.599 复核 Syncthing Android 主分支 v2.2.1.0-rc.1（HEAD 581a252fd 未变），新增参考远端未并入 main 的 origin/customHttpsCert 分支提交 95c05aa5（fix(customHttpsCert): refuse key types Android cannot connect to #492）：在 validateCustomLocalSendIdentity 中新增「公钥类型兼容」keyType 检查（evaluateLocalSendHttpsKeyCompatibility 仅允许 RSA 与 EC P-256/P-384，拒绝 Ed25519/Ed448/EC P-521/secp256k1/未知曲线），导入前校验面板显示失败并禁用应用，应用/核验/已保存加载同源拒绝，旧配置不兼容证书回退自动 RSA-2048 并显示原因；同分支 e40d6980（简化证书替换页，删除已有校验面板）与 71795df2（Web GUI 精确证书固定改造）已审计但不迁移；0.6.598 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：与桌面端共用 Syncthing 既有提交 801ef0e22 / b7b494b7c 的发现网卡过滤口径，新增 describeLanInterfaceEligibility 识别 Android 蜂窝/点对点接口（rmnet/ccmni/pdp/wwan 等，标注「Android 蜂窝/点对点接口」）与显式 multicast:false 网卡；移动端无 Node os.networkInterfaces 时仍执行纯函数归类与预览忽略判定，并新增 lanDiscoveryInterfaceGuard0598ForTest 纯函数自检；0.6.597 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：从既有提交 da8016d1（enhancement(custom http cert): Improved custom http certificate and key validation #356）迁移桌面/移动通用 JS 实现——64 KB PEM 上限、拒绝加密私钥、按私钥自身算法解析并与证书算法比对、Ed25519 签名探针/无法校验降级为 WARN、应用后核验生效证书指纹并在证书被拒绝/回退自动生成/服务未上线时回滚上一份证书；0.6.596 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项；移动端内核代理出站路径复用 createLocalHttpAbort 清理超时定时器/外部取消监听，并执行 6 项纯逻辑与代理桩自检；0.6.595 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项；临时收发根约束在移动端仅执行 6 项纯路径边界断言，共享存储分支保持原有限制；0.6.594 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：无新增 Android 原生迁移项，外部版本命令安全校验为跨端纯逻辑；实际 external 命令归档仍仅桌面端本机目录执行；0.6.593 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：无新增 Android 原生迁移项，共享根监听事件聚合与最长等待为跨端共用 JS 能力（移动端内核/共享存储服务端监听使用同一调度器）；0.6.592 复核 Syncthing Android v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）：无新增 Android 原生迁移项，对端 /list 扫描失败路径保护与 scanErrors 回传为跨端共用 JS 能力（移动端内核/共享存储扫描根缺失且已有基线时同样上报根未知）；0.6.591 复核 Syncthing Android v2.2.1.0-rc.1（本地与远端 HEAD 581a252fd 未变）：无新增 Android 原生迁移项，同步根路径边界加固为跨端共用 JS 同步能力；0.6.590 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，扫描失败路径防误删为跨端共用 JS 同步能力；0.6.589 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，忽略规则与路径 Unicode 归一为跨端共用 JS 能力；0.6.588 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，同内容捷径本地快照核验与仅拉取条目一致性为跨端共用 JS 能力；0.6.587 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，设备隧道分块写入参数边界与协议错误回传为跨端共用 JS 能力；0.6.586 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，归档目录权限修复仅作用于桌面原生后端，拒绝重定向与入站 socket 加固为跨端共用/服务端能力；0.6.585 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，零长度分片读取边界校验为跨端共用 JS 能力；0.6.584 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生迁移项，忽略规则读取的 allowSymlinkFinal 参数在共享/内核后端兼容透传，重命名普通文件校验作用于桌面原生后端与共用逻辑；0.6.583 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）：本轮无新增 Android 原生迁移项，共享存储扫描（sharedSyncFs）随共用 JS 接入 AbortSignal 并在 finally 复位 agent 扫描状态，拉取前磁盘预检为跨端共用 JS 能力；0.6.582 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生迁移项，分块哈希强制校验为跨端共用 JS 能力（移动端 WebView 用 Web Crypto 计算块哈希）。0.6.581 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生迁移项，收藏/最近设备指纹固定校验为跨端共用 JS 能力。0.6.580 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生迁移项，公告应答探测与不可达诊断为跨端共用 JS 能力。0.6.579 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生迁移项，同名文件序号递增去重为跨端共用 JS 能力。0.6.578 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生迁移项，收藏设备别名自动刷新为跨端共用 JS 能力。0.6.577 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生迁移项，分级快速发现为跨端共用 JS 能力。0.6.576 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 均无新提交）：本轮无新增 Android 原生壳层可迁移功能；网页共享下载单文本文件预览与移动端共用同一套 Web Share 下载页实现。0.6.575 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变，远端 main 无新提交）：无新增 Android 原生壳层可迁移功能；与桌面端共用局域网同步任务级「忽略对端删除」（参考 Syncthing FolderConfiguration.IgnoreDelete）实现及跨平台内存自检。0.6.574 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变，远端 main 无新提交）：本轮无新增 Android 原生壳层可迁移功能；参考其 Android 端完整主动收发同步方向，补齐本插件移动端第三方互传 HTTP 发送与探测（无 Node http/TLS 时经内核代理完成探测、注册、prepare-upload、二进制 upload 与 cancel），移动端与桌面端共用同一套收发实现。0.6.573 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变，远端 main 无新提交）：本轮无新增 Android 原生壳层可迁移功能；网页互传上传逐文件进度与取消上传（XHR upload.onprogress、取消按钮中止请求并通知接收方 /v2/cancel）在移动端与桌面端共用。0.6.572 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变，远端 main 无新提交）：本轮无新增 Android 原生壳层可迁移功能；临时接收与共享下载的写入前磁盘余量保护（256MB 兜底 + 可配置最小余量，移动端无 Node fs.statfsSync 时跳过文件系统检查并保留纯逻辑判断）共用生效。0.6.571 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变，远端 main 未变化）：本轮无新增 Android 原生壳层可迁移功能；共用局域网同步服务端的共享根无跟随读取、符号链接越界 403、分片临时文件独占/无跟随追加与原子写覆盖加固同步在移动端生效。0.6.570 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移功能；共用局域网同步服务端的入站请求体声明预检、分块 413 保留连接、连接中断收口与 Expect: 100-continue 预检同步生效。0.6.569 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增 Android 原生壳层可迁移功能；共用局域网/外部版本底层加固（HTTP 客户端响应上限与截断检测、外部版本命令继承环境凭证过滤）同步生效；复核既有提交 095976dd 最低电量、394749ea 版本器最大体积已由现有实现覆盖。0.6.568 复核既有提交 095976dd、394749ea；复核 24f79f81 与 10e4fe6d 为 Android 原生界面行为。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-28T21:40",
        referencedFeatures: "0.6.690：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移功能提交）；0.6.689：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.688：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.687：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.686：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.685：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.684：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.683：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.682：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.681：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.680：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.679：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.678：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.677：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.676：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；移动端共享目录扫描接入异步让出、周期进度与取消；0.6.675：无新增 Syncthing Android 参考项（复核本地 581a252fd / 远端 41437745c 无新增可迁移提交）；0.6.674：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；本轮纳秒时间戳增量来自 LocalSend ff2995c9，不涉及 Android 原生能力；0.6.673：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；本轮一次性登录令牌增量来自 Syncthing 桌面 9da9c11ef，不涉及 Android 原生能力；0.6.672：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；本轮会话 Cookie 增量来自 Syncthing 桌面 987e63117，不涉及 Android 原生能力；0.6.671：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；本轮增量来自 Syncthing 桌面 Dialer HTTP/HTTPS CONNECT 代理参考，不涉及 Android 原生能力；0.6.669：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；0.6.668：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；0.6.667：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；复用既有 customHttpsCert 自定义证书应用后指纹核验与失败回滚语义接入界面入口；0.6.665：无新增 Syncthing Android 参考项（复核本地 HEAD 581a252fd、远端 main 41437745c 无新增可迁移提交）；0.6.664：无新增 Syncthing Android 参考项；0.6.663：无新增 Syncthing Android 参考项；0.6.662：无新增 Syncthing 参考项；0.6.661：无新增 Syncthing 参考项；0.6.660：无新增 Syncthing 参考项；0.6.659：无新增 Syncthing Android 参考项；0.6.658：无新增 Syncthing Android 参考项；0.6.657：无新增 Syncthing Android 参考项；0.6.656：无新增 Syncthing Android 参考项；0.6.655：无新增 Syncthing Android 参考项；0.6.654：无新增 Syncthing Android 参考项；381024：配置模型 Device.remoteGUIPort（参考 Syncthing Android 5eefac14）映射为连接方式 remoteGuiPort 与网页互传打开入口；0.6.652：每十次启动触发版本清理（参考 Syncthing Android 66cfe60e）；07d38db0 涉及配置字段已覆盖；0.6.651：无新增 Syncthing Android 参考项；0.6.650：无新增 Syncthing Android 参考项；0.6.649：无新增 Syncthing Android 参考项；0.6.648：无新增 Syncthing Android 参考项；0.6.647：无新增 Syncthing Android 参考项；0.6.646：无新增 Syncthing Android 参考项；0.6.645：无新增 Syncthing Android 参考项；0.6.644：无新增 Syncthing Android 参考项；0.6.643：无新增 Syncthing Android 参考项；0.6.642：无新增 Syncthing Android 参考项；0.6.641：无新增 Syncthing Android 参考项；0.6.640：无新增 Syncthing Android 参考项；0.6.639：无新增 Syncthing Android 参考项；0.6.638：无新增 Syncthing Android 参考项；0.6.637：无新增 Syncthing Android 参考项；0.6.636：无新增 Syncthing Android 参考项；0.6.635：无新增 Syncthing Android 参考项；0.6.634：无新增 Syncthing Android 参考项；0.6.633：无新增 Syncthing Android 参考项；0.6.632：无新增 Syncthing Android 参考项；0.6.631：无新增 Syncthing Android 参考项；0.6.630：无新增 Syncthing Android 参考项；0.6.629：无新增 Syncthing Android 参考项；0.6.628：无新增 Syncthing Android 参考项；0.6.627：无新增 Syncthing Android 参考项；0.6.626：守护进程日志超限时按 64 KiB 分块扫描换行并只保留尾部约 1MB 完整行，临时文件原子替换且失败保留清空兜底，不整文件读入内存（参考 Syncthing Android b29ca0e3，trimLogFileTailConstantMemory，lanDaemonLogTail0626ForTestHook）；0.6.625：无新增 Syncthing Android 参考项（本地与远端节点未变化）；0.6.624：无新增 Syncthing Android 参考项（本地与远端节点未变化）；0.6.623：无新增 Syncthing Android 参考项（本地与远端节点未变化）；0.6.622：无新增 Syncthing Android 参考项（本地与远端节点未变化）；0.6.621：无新增 Syncthing Android 参考项（复核远端仅 gitlink 升级）；0.6.620：无新增 Syncthing Android 参考项（复核本地/远端未变）；0.6.619：无新增 Syncthing Android 参考项（复核本地/远端未变）；0.6.618：备份密码显示/隐藏切换（设置页配置备份密码输入与导入配置弹窗备份密码输入，syncLanPasswordVisibilityToggle / toggleLanPasswordVisibility / bindLanPasswordVisibilityToggle 公共辅助、显示/隐藏文案与 aria-pressed 同步、保持输入值，参考 Syncthing Android 9995624e）及 lanBackupPasswordVisibility0618ForTest 7 项自检；0.6.617：导入配置备份后检查任务本端目录与文件夹标记（未配置本端目录/不存在/非文件夹、标记名无效、标记目录缺失）并自动重置异常任务的同步基线与范围记录（resetLanSyncBaselinesForImportedTasks）；applyLanSyncConfigBackup 返回 resetBaselines/resetBaselineTasks，导入对话框提示重置数量；lanSyncImportReset0617ForTest 9 项自检与备份导入集成校验（参考 Syncthing Android b9618ac6）；0.6.616：版本总大小上限 MiB 支持最多 6 位小数（parseLanSyncVersionMaxSizeMb，空串归零，负数/非数字/超安全边界拒绝，保存非法输入保留原值）、按 Math.round(MiB*1024*1024) 折算字节（lanSyncVersionMaxSizeBytes）并用于 pruneVersionList 容量上限比较、对话框 step=any 与占位/提示说明；lanSyncVersionMaxSize0616ForTest 9 项自检（参考 Syncthing Android 394749ea）；0.6.615：最低电量门槛仅电池供电时阻断、充电低于门槛放行并输出「正在充电，电量 X% 低于 Y%（最低电量仅电池供电时生效）」而非 ≥Y 文案、未知电量读数同样标注仅电池供电生效；全局摘要「最低电量 Y%（仅电池供电生效）」；全局电源=仅充电时禁用最低电量输入（isLanRunMinBatteryDisabledByPowerSource）；lanTempMinBattery0615ForTest 8 项自检（参考 Syncthing Android 095976dd）；0.6.614：无新增 Syncthing Android 参考项（复核本地/远端未变）；0.6.613：无新增 Syncthing Android 参考项（复核本地/远端未变）；0.6.612：版本总大小上限 MiB 口径与界面说明（参考既有提交 394749ea）、版本目录空目录清理与稳定排序（与 Syncthing cleanByAgeAndSize 共用同步引擎实现）；0.6.611：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.610：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.609：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.608：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.607：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.606：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.605：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.604：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.603：无新增 Android 原生参考项（复核 HEAD 581a252fd 未变）；0.6.602：状态栏悬浮面板本机/对端统计差异提示（参考 5c156a91 语义：daemon report/stats、历史 details.stats、本机 summary.stats 读取 localFiles/localBytes/remoteFiles/remoteBytes，不一致时追加 本机 X 个/大小 · 对端 Y 个/大小（本机与对端不一致），格式化为纯函数并新增纯逻辑 2 项 + 状态栏悬浮面板 UI 1 项自检（桌面与安卓均执行））；0.6.601：无新增 Android 原生迁移项（共用公告探测有界池与 HTTP/HTTPS clientError 韧性实现；移动端仅执行 4 项纯 JS 探测池自检并跳过 Node HTTP 运行时检查）；0.6.600：无新增 Android 原生迁移项（临时收发时间戳保真为跨端共用 JS 实现，移动端纯逻辑 8 项 + 跳过说明共 9 项自检，共享存储桥仅回写 mtime）；0.6.599：迁移 customHttpsCert@95c05aa5 拒绝 Android 无法连接的证书密钥类型（RSA 与 EC P-256/P-384 允许；Ed25519、Ed448、EC P-521、secp256k1、未知 EC 曲线判 FAIL 并提示「Android 客户端无法连接该证书公钥类型…仅支持 RSA 与 EC P-256/P-384」；导入前校验面板存在失败项禁用应用；应用/核验/已保存加载同源校验；lanTempCustomCertKeyType0599ForTest 自检桌面 17 项/移动端 10 项，纯函数判定 9 项跨端执行）；0.6.598：无新增 Android 原生功能（共用局域网发现网卡过滤口径：describeLanInterfaceEligibility 识别 Android 蜂窝/点对点接口与 multicast:false，网卡预览标记忽略原因；移动端 14 项纯函数/预览自检含原生枚举跳过说明，桌面端 21 项含 8 项原生 os 枚举/广播/scope 检查）；0.6.597：参考 Syncthing Android da8016d1 实现自定义 HTTPS 证书校验与回滚（64 KB 上限；拒绝 ENCRYPTED PRIVATE KEY 与 DEK-Info/Proc-Type 加密私钥；PKCS#8/RSA/EC 私钥独立解析与证书算法不一致直接判 FAIL；checkPrivateKey 优先、签名探针兜底、无法校验记 WARN；分项 PASS/WARN/FAIL 校验列表与导入前校验面板；apply 后记录快照，HTTPS 旁路重启后核验实际生效指纹，加载失败/静默回退自动证书/重启失败时恢复原证书/自动证书并重启旁路；修复自定义证书失效回退时覆盖原自动证书与指纹的问题；lanTempCustomCert0597ForTest 桌面 17 项、移动 7 项）；0.6.596：无新增 Android 原生功能（移动端内核代理发送/探测沿用出站信号清理、响应释放与 URL 脱敏，自检 6 项）；0.6.595：无新增 Android 原生功能（临时收发根约束的共享存储桥接路径不做 Node fs 符号链接检查，移动端自检仅 6 项纯路径断言）；0.6.594：无新增 Android 原生功能（共用外部版本命令模板校验纯逻辑与 14 项自检；external 命令执行与桌面对话框保存校验仅桌面端）；0.6.593：无新增 Android 原生功能（共用共享根监听事件聚合、最长等待与 13 项纯逻辑自检）；0.6.592：无新增 Android 原生功能（共用对端列表扫描错误回传与客户端扫描失败路径保护、内核/共享存储根缺失上报与 6+8 项自检）；0.6.591：无新增 Android 原生功能（共用同步根全路径边界加固与 10 项跨端 + 4 项桌面原生自检）；0.6.590：无新增 Android 原生功能（共用扫描失败路径防误删与 8 项自检）；0.6.589：无新增 Android 原生功能（共用忽略规则与路径 Unicode 归一匹配与 12 项自检）；0.6.588：无新增 Android 原生功能（共用同内容捷径快照核验、过期跳过待重扫与跨端 11 项自检）；0.6.587：无新增 Android 原生功能（共用设备隧道写入参数校验、协议错误回传与跨端 14 项自检）；0.6.586：无新增 Android 原生功能（共用局域网请求拒绝重定向与入站 socket 保活/无延迟选项；归档目录权限修复作用于桌面原生版本归档）；0.6.585：无新增 Android 原生功能（共用零长度分片读取与范围参数校验，移动端内核/共享存储 readRange 零长度返回真实 total）；0.6.584：无新增 Android 原生功能（共用 .stignore/#include 读取选项透传；重命名普通文件校验为桌面原生后端能力，内存桩自检跨端运行）；0.6.583：无新增 Android 原生功能（共用扫描取消与拉取前磁盘预检，移动端共享存储扫描响应取消并复位扫描状态）；0.6.582：无新增 Android 原生功能（共用设备隧道分块写入 SHA-256 块哈希强制校验，移动端 Web Crypto 计算并在收端校验）；0.6.581：无新增 Android 原生功能（共用收藏/最近设备指纹固定校验）；0.6.580：无新增 Android 原生功能（共用公告应答探测与不可达诊断）；0.6.579：无新增 Android 原生功能（共用同名文件序号递增去重）；0.6.578：无新增 Android 原生功能（共用收藏设备别名自动刷新）；0.6.577：无新增 Android 原生功能（共用分级快速发现）；0.6.576：无新增 Android 原生功能；共用网页共享下载单文本文件预览；0.6.575：无新增 Android 原生功能；共用局域网同步忽略对端删除（Syncthing IgnoreDelete 语义）与跨平台自检；0.6.574：无新增 Android 原生功能；参考移动端完整主动发送方向，本插件移动端第三方互传 HTTP 发送与探测（内核代理二进制上传、shared:// 与内存虚拟文件源）与桌面端共用实现；0.6.573：无新增 Android 原生功能；共用网页互传上传进度百分比与取消上传（中止请求并通知接收方取消清理）；0.6.572：无新增 Android 原生功能；共用临时收发与共享下载磁盘余量保护（移动端无 Node 容量读取时安全跳过，纯逻辑校验共用）；0.6.571：无新增 Android 原生功能；共用同步服务端共享根读取无跟随与分片临时文件加固；0.6.570：无新增 Android 原生功能；共用同步服务端入站请求体边界（预检/分块 413/中断收口/Expect 100-continue）；0.6.569：无新增 Android 原生功能；共用 HTTP 响应上限/截断检测与外部版本命令环境凭证过滤；0.6.568：共用设备隧道心跳超时僵尸连接清理、断开挂起转发请求快速失败与共享根列表跳过断开连接；0.6.567：复核 394749ea 已由现有版本器体积清理覆盖；24f79f81 与 10e4fe6d 为 Android 原生界面行为不适用；",
        referenceVersion: "v2.2.1.0-rc.1 / customHttpsCert@95c05aa5",
        referenceCommit: "95c05aa5",
        unreferencedFeatures: "0.6.690：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；监听与空间预检异步化不新增原生能力；0.6.689：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；目录健康异步化不新增原生能力；0.6.688：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；路径守卫异步化不新增原生能力；0.6.687：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；写入异步化不新增原生能力；0.6.686：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；接受流程异步化不新增原生能力；0.6.685：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；清理异步化不新增原生能力；0.6.684：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；目标解析异步化不新增原生能力；0.6.683：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；接收落盘异步化不新增原生能力；0.6.682：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；接收异步化不新增原生能力；0.6.681：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；接收异步化不新增原生能力；0.6.680：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；上传分片异步读取不新增原生能力；0.6.679：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；可读性预检异步化不新增原生能力；0.6.678：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；校验和异步计算不新增原生能力；0.6.677：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.676：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；扫描异步分片不新增原生能力；0.6.675：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.674：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.673：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.672：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.671：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.669：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.668：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.667：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.665：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.664：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.663：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.662：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.661：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.660：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.659：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.658：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.657：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.656：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.655：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.654：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；387490：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；0.6.652：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与原生 REST 桥接；启动清理直接在插件渲染进程内执行；0.6.651：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；本轮无新增不适用项；0.6.650：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；本轮无新增不适用项；0.6.649：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；本轮无新增不适用项；0.6.648：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.647：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.646：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.645：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.644：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.643：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.642：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.641：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.640：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock 与 Tor/SOCKS 实验代理设置；0.6.639：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；0.6.638：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；0.6.637：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；移动端无 POSIX 权限位同步；0.6.636：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；共享/内核接口不暴露 sparse/truncate 扩展，移动端全零分片直接写入零字节；0.6.635：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；Android 共享存储/内核接口不暴露扩展属性读写，自动忽略扩展属性同步；0.6.634：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；Android 共享存储/内核接口不暴露 chown，自动忽略跨设备属主应用；0.6.633：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；Android 共享存储/内核接口不暴露 chown，自动忽略属主继承；0.6.632：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；Android 内核/共享存储不暴露 chmod，本轮自动忽略权限位；0.6.631：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.630：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.629：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.628：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.627：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.626：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.625：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.624：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.623：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.622：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.621：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.620：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.619：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.618：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.617：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.616：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.615：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.614：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.613：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.612：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.611：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.610：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.609：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.608：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.607：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.606：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.605：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.604：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.603：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.602：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.601：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.600：不迁移 Android 共享存储桥无法单独设置 atime 的系统限制（移动端保持只回写 mtime，shared:// 扫描无 atime 自动省略 accessed）；0.6.599：不迁移同分支 e40d6980 的简化证书替换页（会删除本插件 0.6.597 已有导入前分项校验面板，违背保留已有入口约束），也不迁移 71795df2 的 Android Web GUI/系统信任库精确证书固定改造（本插件局域网互传 HTTPS 客户端已按 SHA-256 证书指纹精确固定，无 CA/系统信任库回退）；0.6.598：仍不迁移 Android 原生 MulticastLock/WifiManager 组播锁、ConnectivityManager 网络能力回调与 Go net.Interfaces Flags 枚举；移动端 WebView 无 Node os.networkInterfaces/dgram，仅执行纯函数归类与预览判定；0.6.597：仍不迁移 Android 系统信任库 CA 链校验（X509TrustManager/TLS_AUTH_TYPE_UNKNOWN）、Compose 设置页与文件选择器、Android EncryptedPrivateKey 解密、Syncthing native 进程重启/备份文件、MulticastLock/前台服务；移动端无 Node crypto，仅跑纯输入校验 7 项；0.6.596：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；移动端共享存储无 Node fs，桌面真实 HTTP 上传服务测试在移动端跳过；0.6.595：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；移动端共享存储无 Node fs，不执行真实路径/符号链接校验；0.6.594：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；移动端不执行 external 版本命令；0.6.593：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.592：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.591：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.590：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.589：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.588：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.587：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.586：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.585：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.584：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.583：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项；0.6.582：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.581：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.580：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.579：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.578：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.575：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；0.6.574：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；移动端 HTTPS 第三方互传暂限于内核代理系统 TLS 校验，明确提示桌面端，本轮无新增不适用项。0.6.573：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.572：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.571：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.570：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.569：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.568：仍不迁移上述 Android 原生壳层。",
        newCommits: "0.6.690 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮监听与空间预检异步化为插件自身审计，不涉及 Syncthing Android；0.6.689 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮目录健康与标记异步化为插件自身审计，不涉及 Syncthing Android；0.6.688 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮路径守卫异步化为插件自身审计，不涉及 Syncthing Android；0.6.687 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮写入异步化为插件自身审计，不涉及 Syncthing Android；0.6.686 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮接受流程异步化为插件自身审计，不涉及 Syncthing Android；0.6.685 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮清理异步化为插件自身审计，不涉及 Syncthing Android；0.6.684 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮接收目标解析异步化为插件自身审计，不涉及 Syncthing Android；0.6.683 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮临时接收落盘异步化为插件自身审计，不涉及 Syncthing Android；0.6.682 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮共享下载接收异步化为插件自身审计，不涉及 Syncthing Android；0.6.681 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮接收流式写入/校验异步化为插件自身审计，不涉及 Syncthing Android；0.6.680 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮上传分片异步读取/取消为插件自身审计，不涉及 Syncthing Android；0.6.679 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮可读性预检异步化/取消为插件自身审计，不涉及 Syncthing Android；0.6.678 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮校验和异步化/取消为插件自身审计，不涉及 Syncthing Android；0.6.677 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮共享下载扫描异步化/取消为插件自身审计，不涉及 Syncthing Android；0.6.676 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮扫描异步分片/取消为插件自身审计，不涉及 Syncthing Android；0.6.675 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交（远端仅 submodule bump）；0.6.674 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮临时收发纳秒级时间戳增量来自 LocalSend 提交 ff2995c9，不涉及 Android；0.6.673 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮一次性登录令牌增量来自 Syncthing 桌面提交 9da9c11ef，不涉及 Android；0.6.672 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮会话 Cookie 增量来自 Syncthing 桌面提交 987e63117，不涉及 Android；0.6.671 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；本轮出站代理增量来自 Syncthing 桌面 Dialer 提交 84c6b3791，不涉及 Android；0.6.669 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.668 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.667 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.665 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.664 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.663 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.662 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.661 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.660 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.659 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.658 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.657 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.656 复核本地 HEAD 581a252fd、远端 main 41437745c，无新增提交；0.6.655 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.654 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；394775 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；本轮参考既有提交 5eefac14 的 Device.remoteGUIPort 配置模型；0.6.652 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；本轮参考既有提交 66cfe60e（每第 10 次启动触发版本清理）；0.6.651 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.650 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.649 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.648 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.647 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.646 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.645 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.644 复核本地 HEAD 581a252f、远端 main 41437745，无新增提交；0.6.643 复核本地 HEAD 581a252f、远端 main 41437745，远端仅 submodule 版本 bump；0.6.642 复核本地 HEAD 581a252f、远端 main 41437745，远端仅 submodule 版本 bump；0.6.641 复核本地 HEAD 581a252f、远端 main 41437745，远端仅 submodule 版本 bump；0.6.640 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.639 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.638 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.637 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.636 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.635 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.634 复核本地 HEAD 581a252f、远端 main 41437745，无新增相关提交；0.6.633 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.632 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.631 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.630 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.629 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.628 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.627 复核本地 HEAD 581a252fd、远端 main 41437745，无新增相关提交；0.6.626 参考 Syncthing Android 既有提交 b29ca0e3（Truncate log file in constant memory）；0.6.625 本地 HEAD 581a252fd，远端 main 41437745，无新增可迁移用户功能；0.6.624 本地 HEAD 581a252fd，远端 main 41437745（仅子模块 bump），无新增可迁移用户功能；0.6.623 本地 HEAD 581a252fd，远端 main 41437745（Bump Syncthing submodule to v2.2.1-rc.2），无新增可迁移用户功能；0.6.622 本地 HEAD 581a252fd，远端 main 41437745，无新增提交；0.6.621 本地 HEAD 581a252fd，远端 main 41437745（Bump Syncthing submodule to v2.2.1-rc.2 #497，仅 gitlink 1a604557→738262989）；0.6.620 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.619 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.618 主分支仍 HEAD 581a252fd（本地/远端无新提交）；参考既有提交 9995624e（备份密码显示/隐藏切换）；0.6.617 主分支仍 HEAD 581a252fd（本地/远端无新提交）；继续参考既有提交 b9618ac6（导入配置后无效路径/缺失标记自动重置数据库）；0.6.616 主分支仍 HEAD 581a252fd（本地/远端无新提交）；继续参考既有提交 394749ea（VersioningMaxSize 小数 MiB）；0.6.615 主分支仍 HEAD 581a252fd（本地/远端无新提交）；参考既有提交 095976dd（最低电量运行条件）；0.6.614 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.613 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.612 主分支仍 HEAD 581a252fd（本地/远端无新提交）；参考既有提交 394749ea；0.6.611 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.610 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.609 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.608 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.607 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.606 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.605 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.604 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.603 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.602 主分支仍 HEAD 581a252fd（本地/远端无新提交）；引用既有提交 5c156a91 补状态栏入口差异提示；0.6.601 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.600 主分支仍 HEAD 581a252fd（本地/远端无新提交）；0.6.599 主分支仍 HEAD 581a252fd；审计发现远端分支 origin/customHttpsCert 未并入 main 的新提交链：95c05aa5（refuse key types Android cannot connect to #492，本轮迁移）、e40d6980（简化证书替换页 #491，不迁移）、71795df2（pin exact web GUI certificate #486，已有等价/不迁移）；0.6.598 无新增上游提交（本地/远端 HEAD 581a252fd 未变）；沿用 Syncthing 既有提交 801ef0e22 / b7b494b7c 的 Android 点对点接口跳过与组播过滤口径；0.6.597 无新增上游提交（本地/远端 HEAD 581a252fd 未变）；引用既有提交 da8016d1（Improved custom http certificate and key validation #356）；0.6.596 无新增上游提交（本地/远端参考 HEAD 581a252fd 未变）；0.6.595 无新增上游提交（本地/远端参考 HEAD 581a252fd 未变）；0.6.594 无新增上游提交（本地/远端参考 HEAD 581a252fd 未变）；0.6.593 无新增上游提交（本地/远端参考 HEAD 581a252fd 未变）；0.6.592 无新增上游提交（本地/远端参考 HEAD 581a252fd 未变）；0.6.591 无新增上游提交（本地/远端参考 HEAD 581a252fd 未变）；0.6.590 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.589 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.588 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.587 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.586 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.585 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.584 无新增上游提交（本地参考 HEAD 581a252fd 未变）；0.6.583 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.582 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.581 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.580 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.579 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.578 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.577 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.576 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.575 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.574 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.573 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.572 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 无新提交）；0.6.571 无新增上游提交（本地参考 HEAD 581a252fd 未变，远端 main 未变化）；0.6.570 无新增上游提交（本地参考 HEAD 581a252fd 未变）；复核既有提交 095976dd、394749ea 已覆盖；0.6.569 无新增上游提交（本地参考 HEAD 581a252fd 未变）；复核既有提交 095976dd、394749ea；",
        newFeatures: "0.6.690 无新增 Syncthing Android 用户功能（共享根监听与接收空间预检异步化为插件通用逻辑）；0.6.689 无新增 Syncthing Android 用户功能（同步目录健康与标记异步化为插件通用逻辑）；0.6.688 无新增 Syncthing Android 用户功能（同步路径守卫与冲突准备异步化为插件通用逻辑）；0.6.687 无新增 Syncthing Android 用户功能（同步服务写入与分片提交落盘异步化为插件通用逻辑）；0.6.686 无新增 Syncthing Android 用户功能（临时接收接受流程异步化为插件通用临时收发逻辑）；0.6.685 无新增 Syncthing Android 用户功能（过期临时产物清理异步化为插件通用临时收发逻辑）；0.6.684 无新增 Syncthing Android 用户功能（临时接收目标解析与共享下载时间回写异步化为插件通用临时收发逻辑）；0.6.683 无新增 Syncthing Android 用户功能（临时接收落盘/时间回写/清理异步化为插件通用临时收发逻辑）；0.6.682 无新增 Syncthing Android 用户功能（共享下载接收流式写入/落盘异步化为插件通用临时收发逻辑）；0.6.681 无新增 Syncthing Android 用户功能（接收流式写入/校验异步化为插件通用临时收发逻辑）；0.6.680 无新增 Syncthing Android 用户功能（上传分片读取异步化为插件通用临时收发逻辑）；0.6.679 无新增 Syncthing Android 用户功能（可读性预检异步化为插件通用临时收发逻辑）；0.6.678 无新增 Syncthing Android 用户功能（校验和异步计算为插件通用临时收发逻辑）；0.6.677 无新增 Syncthing Android 用户功能（共享下载扫描进度/取消为插件桌面端临时收发行为）；0.6.676 无新增 Syncthing Android 用户功能（移动端共享目录扫描接入一致的时间片让出、进度上报与取消）；0.6.675 无新增 Syncthing Android 用户功能（HTTP 超时修正为插件桌面端服务行为）；0.6.674 无新增 Syncthing Android 用户功能（本轮为 LocalSend ff2995c9 纳秒级文件时间戳并入临时收发）；0.6.673 无新增 Syncthing Android 用户功能（本轮为 Syncthing magic token 并入网页互传「在浏览器打开」）；0.6.672 无新增 Syncthing Android 用户功能（本轮为 Syncthing 会话 Cookie 路径/有效期并入网页互传）；0.6.671 无新增 Syncthing Android 用户功能（本轮为 Syncthing Dialer HTTP/HTTPS CONNECT 代理并入同步出站）；0.6.669 无新增 Syncthing Android 用户功能；0.6.668 无新增 Syncthing Android 用户功能；0.6.667 无新增 Syncthing Android 用户功能；0.6.665 无新增 Syncthing Android 用户功能；0.6.664 无新增 Syncthing Android 用户功能；0.6.663 无新增 Syncthing Android 用户功能；0.6.662 无新增 Syncthing Android 用户功能；0.6.661 无新增 Syncthing Android 用户功能；0.6.660 无新增 Syncthing Android 用户功能；0.6.659 无新增 Syncthing Android 用户功能；0.6.658 无新增 Syncthing Android 用户功能；0.6.657 无新增 Syncthing Android 用户功能；0.6.656 无新增 Syncthing Android 用户功能；0.6.655 无新增 Syncthing Android 用户功能；0.6.654 无新增 Syncthing Android 用户功能；399677 同步 Android 配置模型 Device.remoteGUIPort，连接方式列表支持打开对端网页互传页；0.6.652 局域网同步历史版本每第 10 次插件启动自动清理一次过期版本（含归档文件与空版本目录），启动计数持久化，非第 10 次启动不扫描版本目录；0.6.651 无新增 Syncthing Android 用户功能；0.6.650 无新增 Syncthing Android 用户功能；0.6.649 无新增 Syncthing Android 用户功能；0.6.648 无新增 Syncthing Android 用户功能；0.6.647 无新增 Syncthing Android 用户功能；0.6.646 无新增 Syncthing Android 用户功能；0.6.645 无新增 Syncthing Android 用户功能；0.6.644 无新增 Syncthing Android 用户功能；0.6.643 无新增 Syncthing Android 用户功能；0.6.642 无新增 Syncthing Android 用户功能；0.6.641 无新增 Syncthing Android 用户功能；0.6.640 无新增 Syncthing Android 用户功能；0.6.639 无新增 Syncthing Android 用户功能；0.6.638 无新增 Syncthing Android 用户功能；0.6.637 无新增 Syncthing Android 用户功能；0.6.636 无新增 Syncthing Android 用户功能；0.6.635 无新增 Syncthing Android 用户功能；0.6.634 无新增 Syncthing Android 用户功能；0.6.633 无新增 Syncthing Android 用户功能；0.6.632 无新增 Syncthing Android 用户功能；0.6.631 无新增 Syncthing Android 用户功能；0.6.630 无新增 Syncthing Android 用户功能；0.6.629 无新增 Syncthing Android 用户功能；0.6.628 无新增 Syncthing Android 用户功能；0.6.627 无新增 Syncthing Android 用户功能；0.6.626 守护进程日志超限按尾部完整行常量内存裁剪（参考既有 b29ca0e3）；0.6.625 无新增 Syncthing Android 特性；0.6.624 无新增 Syncthing Android 特性；0.6.623 无新增 Syncthing Android 特性；0.6.622 无新增 Syncthing Android 特性；0.6.621 无新增 Syncthing Android 特性（远端仅子模块版本升级）；0.6.620 无新增 Syncthing Android 特性（复核本地/远端未变）；0.6.619 无新增 Syncthing Android 特性（复核本地/远端未变）；0.6.618 配置备份导出密码与导入配置密码输入支持显示/隐藏切换（参考既有 9995624e，复核本地/远端未变）；0.6.617 配置备份导入后缺失目录/标记任务自动重置同步基线（参考既有 b9618ac6，复核本地/远端未变）；0.6.616 版本总大小上限小数 MiB 输入与按字节四舍五入（参考既有 394749ea，复核本地/远端未变）；0.6.615 最低电量仅电池供电生效、充电不限制且原因修正、全局摘要与设置输入禁用（参考既有 095976dd，复核本地/远端未变）；0.6.614 无新增 Syncthing Android 特性（复核本地/远端未变）；0.6.613 无新增 Syncthing Android 特性（复核本地/远端未变）；0.6.612 版本总大小上限 MiB 文案与提示（参考既有 394749ea）、版本目录空目录清理与稳定排序；0.6.611 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.610 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.609 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.608 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.607 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.606 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.605 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.604 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.603 无新增 Syncthing Android 可迁移特性（复核本地/远端未变）；0.6.602 状态栏悬浮面板本机/对端差异提示（参考 5c156a91，与 0.6.552 文件夹状态差异提示保持同语义）；0.6.601 无新增 Android 原生能力（共用公告探测背压与服务端 clientError 保护）；0.6.600 无新增 Android 原生功能（与桌面端共用临时收发时间戳保真实现）；0.6.599 自定义 HTTPS 证书拒绝 Android 无法连接的密钥类型（参考 customHttpsCert@95c05aa5：keyType 仅允许 RSA 与 EC P-256/P-384，Ed25519/Ed448/EC P-521/secp256k1/未知曲线 FAIL；导入前失败禁用应用；应用/核验/已保存加载同源拒绝并回退自动 RSA-2048；lanTempCustomCertKeyType0599ForTest 移动端 10 项含 9 项纯判定与原生加密跳过说明）；0.6.598 无新增 Android 原生能力（共用局域网发现网卡过滤口径，Android 蜂窝/点对点接口在预览标注忽略原因，lanDiscoveryInterfaceGuard0598ForTest 移动端 14 项纯函数/预览自检）；0.6.597 自定义 HTTPS 证书校验与回滚（参考 da8016d1：64 KB 限制、拒绝加密私钥、算法比对、分项校验展示、应用后指纹核验与回滚、保留原自动证书）；0.6.596 无新增 Android 原生能力（移动端出站代理超时/监听清理与 URL 脱敏自检覆盖 6 项）；0.6.595 无新增 Android 原生能力（移动端自检覆盖 6 项纯路径边界断言）；0.6.594 无新增 Android 原生能力（共用外部版本命令模板校验纯逻辑与 14 项自检）；0.6.593 无新增 Android 原生能力（共用共享根监听事件聚合、最长等待与 13 项自检）；0.6.592 无新增 Android 原生能力（共用对端扫描失败路径保护、内核/共享存储根缺失上报与 6+8 项自检）；0.6.591 无新增 Android 原生能力（共用同步根边界加固与自检）；0.6.590 无新增 Android 原生能力（共用扫描失败路径防误删与 8 项自检）；0.6.589 无新增 Android 原生能力（共用忽略规则与路径 Unicode 归一匹配与 12 项自检）；0.6.588 无新增 Android 原生能力（共用同内容捷径快照核验与 11 项自检）；0.6.587 无新增 Android 原生能力（共用设备隧道写入参数边界与协议错误回传）；0.6.586 无新增 Android 原生能力（共用拒绝重定向与入站连接加固）；0.6.585 无新增 Android 原生能力（共用零长度分片读取与边界校验）；0.6.584 无新增 Android 原生能力（共用忽略文件读取选项兼容；重命名类型校验作用于桌面原生后端）；0.6.583 无新增 Android 原生能力（共用同步扫描取消与拉取前磁盘预检）；0.6.582 无新增 Android 原生能力（共用分块写入 SHA-256 块哈希强制校验）；0.6.581 无新增 Android 原生能力（共用收藏/最近设备指纹固定校验）；0.6.580 无新增 Android 原生能力（共用公告应答探测与不可达诊断）；0.6.579 无新增 Android 原生能力（共用同名文件序号递增去重）；0.6.578 无新增 Android 原生能力（共用收藏设备别名自动刷新）；0.6.577 无新增 Android 原生能力（共用分级快速发现）；0.6.576 无新增 Android 原生能力（共用网页共享下载单文本预览）；0.6.575 无新增 Android 原生能力（共用局域网同步忽略对端删除）；0.6.574 无新增 Android 原生能力（参考移动端完整主动发送方向，本插件移动端第三方互传 HTTP 发送与探测共用实现）；0.6.573 无新增 Android 原生能力（共用网页互传上传进度与取消上传）；0.6.572 无新增 Android 原生能力（共用临时收发与共享下载磁盘余量保护，移动端文件系统检查跳过）；0.6.571 无新增 Android 原生能力（共用共享根无跟随读取与分片临时文件加固）；0.6.570 无新增 Android 原生能力（共用同步服务端入站请求体边界）；0.6.569 无新增 Android 原生能力（共用局域网响应边界与版本命令环境加固）；",
        newVersion: "0.6.690 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.689 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.688 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.687 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.686 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.685 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.684 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.683 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.682 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.681 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.680 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.679 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.678 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.677 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.676 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.675 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.674 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.673 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.672 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.671 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.669 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.668 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.665 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.664 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.663 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.662 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.661 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.660 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.659 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.658 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.657 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.656 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd、远端 main 41437745c）；0.6.655 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.654 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；403813 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.652 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.651 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.650 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.649 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.648 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.647 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.646 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.645 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.644 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.643 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.642 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.641 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.640 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.639 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.638 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.637 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.636 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.635 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.634 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252f、远端 main 41437745）；0.6.633 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.632 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.631 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.630 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.629 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.628 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.627 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.626 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.625 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.624 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.623 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745 已同步子模块到 v2.2.1-rc.2）；0.6.622 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.621 复核主分支仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd，远端 main 41437745）；0.6.620 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.619 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.618 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.617 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.616 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.615 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.614 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.613 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.612 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.611 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.610 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.609 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.608 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.607 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.606 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.605 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.604 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.603 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.602 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.601 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.600 复核主分支仍 v2.2.1.0-rc.1（本地/远端 HEAD 581a252fd 未变）；0.6.599 复核主分支仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变），另参考远端 customHttpsCert 分支 95c05aa5（未并入 main）；0.6.598 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.597 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.596 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.595 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.594 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.593 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.592 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.591 复核仍 v2.2.1.0-rc.1（HEAD 581a252fd 未变）；0.6.590 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.589 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.588 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.587 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.586 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.585 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.584 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）；0.6.583 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.582 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.581 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.580 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.579 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.578 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.577 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；0.6.576 复核本地仍 v2.2.1.0-rc.1（本地 HEAD 581a252fd 与远端 main 无新提交）；无（仍 v2.2.1.0-rc.1）",
    },
    {
        type: "other",
        sourceId: "localsend",
        name: "LocalSend",
        description: "跨平台局域网文件与消息传送工具，参考其接收 PIN、SHA-256 校验和、接收历史、收藏设备、快照保存模式、v2 HTTP/HTTPS 接收协议、HTTPS/mTLS 自签证书校验与 Web Share 网页互传，按功能并入本插件局域网临时收发。",
        author: "LocalSend Contributors",
        version: "1.19.2+67",
        license: "Apache-2.0",
        url: "https://github.com/localsend/localsend",
        tags: ["参考仓库", "局域网发送接收", "Android"],
        feature: "0.6.690 参考 LocalSend 临时接收磁盘空间预检与文件存在性检查异步 IO 行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582）：接收目录空间预检改为 fs.promises.stat/statfs 向上探测并读取容量（缺失回退同步），私有临时传送、LocalSend v2 prepare/upload、上传进度校验与共享下载全部 await 异步预检，保留共享目录/移动端跳过与 507 响应；打开接收路径前异步 stat 检查存在性并保留缺失提示；0.6.689 参考 LocalSend 共享下载源文件可读性校验与异步 IO 回退行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582）：共享下载文件校验与打开改为 fs.promises 异步（缺失回退同步），保留多允许根、单文件根、目录根符号链接/越界校验与 403/404/500 分支，下载响应改用异步打开句柄的 createReadStream 流式发送；0.6.688 参考 LocalSend 异步路径校验与读写回退行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），同步路径守卫、根目录真实路径复核、文件↔目录冲突副本准备与只读目录恢复改为 fs.promises 异步：nativeSyncFs 全读写/stat/delete/rename/分片方法、写入/fsync/替换 helper、服务端各端点与拉取归档路径迁移为 await 异步守卫并异步恢复权限，保留同步回退与既有权限/属主/xattrs/断点/稀疏零块语义；0.6.687 参考 LocalSend 异步写入与回退行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），局域网同步服务端写入与分片提交落盘改为 fs.promises 异步：新增异步分片检查/独占临时写/无跟随覆盖写/异步 fsync/异步清只读 helper，/write 整文件与分片提交、/write-bin、/upload-status、collab/push 与拉取 commitPart 全部接入，保留现有权限/属主/xattrs/断点/稀疏零块语义；0.6.686 参考 LocalSend 异步接收初始化、逐文件确认与消息直接完成行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），新增 acceptLanTempTransferAsync 异步接受临时接收请求：文本消息不落盘直接记历史完成、共享存储走桥接、本地目录改用 fs.promises 创建并用 lanTempAssertNativePathWithinRootAsync 异步校验边界（创建暂存目录前先拦截符号链接/越界）、失败异步清理；逐文件跳过/重命名/去重与零保留完成共用 helper，同步入口保留兼容；0.6.685 参考 LocalSend 异步 IO 与过期临时文件清理行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），cleanupStaleLanTempArtifacts 本地目录检查/readdir/stat/递归删除改为异步 readdir/stat/rm 辅助，缺失 fs.promises 自动回退同步实现，保留过期阈值、活跃暂存跳过与错误汇总语义；0.6.684 参考 LocalSend 异步接收落盘、同名冲突改名与时间元数据回写行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），新增异步 lstat/realpath、根目录边界异步校验与父级同名冲突/同名递增/覆盖策略异步解析，接入私有临时传送、LocalSend v2 上传与共享下载落盘路径，共享下载改为纳秒时间异步回写，fs.promises 缺失均回退同步实现；0.6.683 参考 LocalSend 异步落盘、文件时间元数据回写与清理行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），新增空文件异步创建、mtime/atime 异步回写、暂存目录异步删除与异步目录准备辅助，私有临时传送与 LocalSend v2 上传收尾统一接入 fs.promises 异步落盘、纳秒时间回写、.part 删除与暂存清理，fs.promises 缺失均回退同步实现；0.6.682 参考 LocalSend 异步流式上传/下载与不阻塞 UI 行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），共享下载客户端 lanTempLocalSendDownloadFile 接收分片改为 fs.promises 异步写入，新增临时文件写入器/异步清理/异步目录与覆盖落盘辅助，取消时等待关闭句柄与清理 .part，fs.promises 缺失均回退同步实现；0.6.681 参考 LocalSend 异步流式上传/不阻塞 UI 行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），临时接收整文件上传 streamLocalSendUpload 改为 fs.promises + for await 异步流式写入，分片续传 streamLocalSendUploadChunk 改为异步按偏移写入并复用 hashLocalFileAsync 异步校验整文件，私有临时传送分片改为 appendTempFileChunkAsync 异步追加，fs.promises 缺失均回退同步实现；0.6.680 参考 LocalSend 异步分片上传/不阻塞 UI 行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），临时发送上传分片改为 readFileChunkAsync（fs.promises.open/read 循环读满并支持 AbortSignal 取消、句柄关闭），LocalSend v2 流式上传、LocalSend 整块读取与设备间临时传送分片 base64 构造三处同步读盘全部异步化；0.6.679 参考 LocalSend 发送前文件可读性预检/异步不阻塞 UI 行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），临时发送扫描后、发起会话前改为批量异步 fs.promises.stat/open 预检并支持 AbortSignal 取消、每 64 项让出事件循环、周期上报「正在检查文件可读性 N/M」进度，fs.promises 缺失回退同步并始终关闭句柄，单文件上传前复查同步异步化；0.6.678 参考 LocalSend createChecksums 异步哈希/进度与取消行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），临时发送 SHA-256 校验和计算改为 fs.promises 异步分片读取、分片间让出事件循环、支持 AbortSignal 中途取消并始终关闭文件句柄，内存虚拟文件与移动端共享目录分片哈希同样可取消/让出；0.6.677 参考 LocalSend 异步扫描/可取消与取消保留现场行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），共享下载启动扫描改用 fs.promises.readdir/stat（保留纳秒时间）、每 256 文件上报进度并支持 AbortSignal 取消，预取消/扫描中取消/关闭窗口都不会改写已有共享或开始新共享；0.6.676 参考 LocalSend 发送端异步扫描/进度与取消行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），临时发送与移动端共享目录扫描改为异步分片：每 128 条目让出事件循环并复查取消信号、每 256 文件上报扫描进度、文件数上限在递归扫描中即时拦截；0.6.675 参考 LocalSend 流式上传与连接保活行为（无新增可迁移提交；复核本地 c9c3e3fc0 / 远端 0ec50e582），局域网同步 HTTP 服务与网页互传 HTTPS 旁路关闭整请求总时限 requestTimeout=0，保留 headersTimeout=30 秒与空闲 timeout=120 秒，大文件/慢速流式上传不再被默认 5 分钟总时限中断且空闲连接自动回收；文件纳秒级时间戳保真（0.6.674：参考 LocalSend ff2995c9 fix: read file metadata in nanosecs，临时收发扫描/私有与 v2 收发 metadata/共享下载清单/落盘回写均保留 RFC3339 最多 9 位小数与纳秒级 mtime/atime，缺失或非法时回退毫秒）；0.6.673 无新增 LocalSend 参考项（一次性登录令牌来自 Syncthing 桌面参考）；后台发送逐文件状态与失败文件重试（0.6.670：参考 LocalSend ProgressPage / send_provider.dart isRetry，后台任务记录每个文件的 pending/sending/done/skipped/failed 状态、字节进度与失败原因，失败任务保留整批重试并新增「重试失败文件 (N)」，仅以 presetEntries 复用原扫描条目重发 failed 文件，不重发已完成/跳过文件，支持文本虚拟文件与剪贴板内存文件）；自动接收完成打开文件倒计时弹窗（0.6.669：参考 LocalSend OpenFileDialog，自动接收（快速保存/仅收藏/网页互传自动接收）全部成功后弹出提示，展示文件名/大小/保存路径，桌面提供打开文件与打开所在文件夹、移动端查看保存路径，关闭按钮 5 秒倒计时自动关闭，桌面打开失败转入「无法打开文件」弹窗）；无法打开文件提示弹窗（0.6.668：参考 LocalSend CannotOpenFileDialog，新增 openLanTempReceiveFolderResult 检测路径缺失与 Electron openPath 错误；接收历史/详情/发送清单/目录按钮打开失败弹出「无法打开文件」公共弹窗，展示文件名、完整路径与系统原因，支持复制路径、打开所在文件夹；接收历史条目可「从历史移除」仅删本机历史不删文件并即时刷新/关闭详情）；局域网互传证书身份管理弹窗（0.6.667：参考 LocalSend SecurityDebugPage / VerifyPage，设置页新增「管理证书身份…」入口，展示身份来源、SHA-256 指纹、证书主体/签发者/有效期/序列号/公钥类型与 HTTPS 旁路状态，查看/复制证书、公钥与按需显示私钥；支持粘贴自定义证书/未加密私钥，校验配对与有效期后二次确认应用，重启 HTTPS 旁路并失败回滚，也可恢复自动生成身份并刷新发现公告）；网页互传独立 PIN 会话开关（0.6.666：参考 LocalSend WebShareDownload.pin / setWebPin / web_share_page.dart，可选 lanTempWebSharePin，网页互传开启且独立 PIN 非空时浏览器网页与第三方 v2 prepare-upload/prepare-download 统一校验独立 PIN，留空或关闭网页互传回退接收 PIN，私有临时接收/连接码/发现仍用接收 PIN，失败计数按作用域隔离）；局域网临时传送对齐（接收 PIN / 发送与接收 SHA-256 校验 / 持久化接收历史 / 收藏设备与仅自动接收收藏设备 / 发现广播 PIN 与发送者标识 / v2 兼容接收服务端与组播公告 / 接收前逐文件跳过与重命名 / 快捷文本发送 / 发送完成自动关闭 / v2 发送端（prepare-upload/upload/cancel）/ 双向取消会话通知 / LocalSend 组播发现监听 / HTTPS 旁路服务与 mTLS 双向证书 / 证书指纹固定与 HTTPS 发现公告 / v2.2 Download API 共享下载（prepare-download/download 服务端与客户端）/ 收藏设备协议与指纹保存及发送前校验 / register 64KB 与 prepare-upload 64MB JSON 请求体限制 413）/ Web Share 网页互传（上传/下载/403 页面、/i18n.json、HTTPS 旁路免客户端证书访问） / 网页上传自动接收（lanTempWebShareAutoAccept） / 发现网卡白名单与黑名单（networkWhitelist/networkBlacklist） / 在线设备发现超时（discoveryTimeout） / 临时传送设备类型与型号（deviceType/deviceModel） / 自定义第三方互传 IPv4 组播地址与 IPv6 组播（lanTempLocalSendMulticastGroup、ff12::fd3a:e420） / 组播公告突发（100/500/2000ms，announce 标记） / v2 单会话槽位 409 / mTLS 客户端证书指纹绑定 403 / 文件名 NFC 规范化 / 校验失败最多 3 次重试与发送端 422 同令牌重试 / HTTP register 探测确认与 /24 子网回退扫描 / 共享下载请求待确认与自动接受（lanTempWebShareDownloadAutoAccept） / v2 文本消息内联 preview 与接收历史文本条目 / HTTP 连接限额（总 64、单 IP 8、回环仅计总数、IPv4-mapped 归一） / 文件名清理规则增强（NFC/非法字符/尾部点空格/Windows 保留设备名/UTF-8 255 字节截断/空名回退 untitled） / 设备发现记录与最佳通道选择（通道状态/观察日志/已验证 HTTPS 优先级） / 网页互传二维码弹窗与分离窗口缓存 / 设备身份验证页（联合证书指纹排序拼接、SHA-256 前 128 位、260 个 Material 图标字母表、4 列 16 图标与文本模式） / 发现记录收藏与取消收藏、复制日志 / 网页互传二维码内嵌 PIN、弹窗密钥行与待确认下载请求实时计数 / 待接收文件快捷重命名（计数器前缀/零填充/排序、随机 UUID、重置）/ 网页地址与 PIN 放大显示（URL/PIN/待确认下载计数） / 收藏设备手动添加/编辑与自定义别名（FavoriteEditDialog/FavoritesDialog：地址/端口/连接码探测添加、名称/地址/端口编辑、取消收藏，customAlias 不被自动发现覆盖） / 接收历史单条文件详情与打开接收目录（FileInfoDialog/ReceiveHistoryPage） / 共享下载待确认请求 User-Agent 设备信息解析（UserAgentAnalyzer） / 单次接收目标目录更改（ReceiveOptionsPage destination / destDir / 更改接收目录弹窗） / PIN 随机生成与显示隐藏（PinDialog / generateLanTempPin） / 接收与发送进度速度、剩余时间、逐文件进度与用时（ProgressPage / computeLanTempProgressStats） / 待接收单文件改名与逐文件状态（FileNameInputDialog：非法文件名/路径分隔符/保留名/长度校验、扩展名沿用、跳过禁用改名、原名/已重命名/已跳过状态） / 本机网络接口预览与过滤规则编辑（NetworkInterfacesPage：逐网卡地址/使用中/忽略原因、未过滤/白名单/黑名单模式、IPv4/IPv6/* 通配规则校验、移动端空状态提示） / 连接排障（TroubleshootPage：4 项状态检查、Windows 防火墙 4 条放行命令复制/管理员执行/打开设置、3 条常见问题、移动端隐藏防火墙区块） / 发现调试日志与主动公告（DiscoveryDebugPage） / 发现缓存查看（/rest/system/discovery） / 发送模式 single/multiple 与多设备后台发送任务（SendMode.multiple / startSession background） / 网页互传多网卡逐地址入口列表（WebSharePage：逐 IP 复制/二维码/放大显示） / 更新后接收页 what's new 横幅 / 随机设备别名与系统名称 / 失败发送任务重试 / 关闭网页互传时自定义 403 模板 / 剪贴板粘贴发送 / 外发 User-Agent 与显式 Connection: close / 网页互传安全响应头加固 / 临时收发屏幕常亮与释放 / 取消上传清理与迟到落盘防护 / 网页上传页文件夹递归上传 / 接收取消二次确认（CancelSessionDialog） / 传送完成 3 秒自动关闭倒计时（ProgressPage autoFinish） / 插件私有临时接口 JSON 请求体超限返回 413 且不销毁连接（d73532df） / 客户端响应体上限与截断检测（私有临时 JSON 8 MiB / LocalSend JSON 4 MiB / 上传 1 MiB） / 同步服务端入站请求体边界（声明长度预检 413 / 分块累计限流 / 连接中断收口 / Expect: 100-continue 预检） / 共享根读取与分片临时文件路径无跟随加固（同步服务端复核） / 临时接收与 v2 共享下载写入前磁盘余量保护（256MB 兜底 + 可配置最小余量、507 回包） / 网页互传上传页逐文件进度百分比与取消上传（XMLHttpRequest upload.onprogress、取消按钮中止请求并通知 /v2/cancel） / 移动端第三方互传 HTTP 发送与探测（无 Node http/TLS 时经思源内核 /api/network/proxy 代理 ping/register/prepare-upload/upload/cancel，支持内存虚拟文件与 shared:// 共享目录源、二进制请求体、外部 AbortSignal、64MB 单文件上限与 HTTPS 明确限制） / 网页共享下载单文本文件内联文本预览（preview ≤16 KiB、严格 UTF-8、多文件/非文本/超限/含 NUL 不嵌入、下载页预览框与复制文本） / 分级快速发现扫描（StartSmartScan/StartStagedScan/discover_staged：公告+收藏已知通道先探测、1 秒宽限期无确认才回退 /24 子网、默认最多 3 网卡、确认计数器、确认即跳过子网、结果去重） / 收藏设备别名自动刷新（确认设备时非自定义收藏别名跟随最新自报名，customAlias 与未收藏设备不变） / 同名文件序号递增去重（withCount/file_saver：已有 (N) 序号替换为递增计数，保留扩展名大小写与隐藏文件前导点） / 公告应答 register 确认与不可达诊断（组播公告不直接加入在线设备表；回发 register 探测 500ms、HTTPS 固定公告指纹、v2 404/405/501 回退 v3；成功确认写 [DISCOVER]；未确认不可达只写 [UNREACHABLE] 且通道 failed、不进入设备表；HTTP 状态/无效响应不算不可达；已确认设备失败保留原信息；同一公告突发并发探测合并） / 对端 /list 扫描失败路径保护与 scanErrors 回传（同步服务端/客户端共用） / 共享根监听事件聚合与最长等待（参考 Syncthing watchaggregator） / 外部版本命令模板注入防护（本轮无新增临时收发迁移项） / 临时接收/共享下载同口径根目录与符号链接防护（共用本轮 Syncthing os.Root 参考） / 出站 HTTP 连接收口与 v2 上传空闲超时/早响应停传（参考 Syncthing d71087490 / 05b6704ef 与既有连接超时口径） / 自定义 HTTPS 证书导入前校验与生效指纹核验/失败回滚（本轮参考 Syncthing Android da8016d1，LocalSend 本地/远端无新增提交） / 局域网发现与第三方互传公告跳过点对点/蜂窝/不支持组播网卡（与 Syncthing 发现过滤共用） / 第三方互传自定义 HTTPS 证书公钥类型兼容校验（与 Syncthing Android 95c05aa5 共用：仅允许 RSA 与 EC P-256/P-384） / 临时收发 modified/accessed 双时间戳保真（参考 LocalSend b13bbeb3：严格 RFC3339 解析、发送/接收清单携带 accessed、落盘后回写双时间并保留另一时间、移动端共享存储仅回写 mtime） / 公告应答探测有界并发池与队列背压（8 并发 + 64 排队、同设备突发合并含排队重复、洪峰丢弃最新 queue-full，参考 bbb308ce） / HTTP/HTTPS 服务端畸形请求 clientError 返回 400 且继续监听（参考 d1075458） / 对端 /list 清单严格协议边界（files 缺失/非法路径/畸形条目与 __proto__ 保护，沿用既有请求边界加固实践） / 接收目录实际落盘路径解析（Downloads 符号链接，参考 1e15f5cd） / 远端设备名与发送方文本控制字符清理（参考 564389bd） / 接收快捷键聚焦边界、相对路径加固与文件名 NFC 归一（参考 c72d1b63 / adc7e51a / 58955fd5） / 发送端 prepare-upload 文件名 NFC 归一（参考 58955fd5） / 自动接收双开关互斥归一（参考 afd76634） / 非加密连接不提供身份验证入口（参考 a075ce9f） / 离开发送页或关闭窗口中止设备扫描（参考 1d0f5a1b） / 临时传送测速 500 KiB 起步阈值与同毫秒保护、待接收行内改名回车提交与 IME 组合输入保护（参考 8e999736 / 39584ae2 / c72d1b63）",
        status: "included",
        note: "0.6.690 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时接收空间预检与存在性检查异步化（参考 LocalSend 异步 IO 与空间预检语义，不伪装为上游提交）；0.6.689 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐局域网共享下载源文件校验/打开异步化（参考 LocalSend 异步 IO 与回退行为，不伪装为上游提交）；0.6.688 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐局域网同步路径守卫与冲突准备异步化（参考 LocalSend 异步 IO 与回退行为，不伪装为上游提交）；0.6.687 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐局域网同步写入与分片提交落盘异步化（参考 LocalSend 异步 IO 与写入回退行为，不伪装为上游提交）；0.6.686 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时接收接受流程异步化（参考 LocalSend 异步 IO、ReceiveSession 消息与逐文件确认行为，不伪装为上游提交）；0.6.685 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐过期临时产物清理异步化（参考 LocalSend 异步 IO 与临时文件管理行为，不伪装为上游提交）；0.6.684 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时接收目标解析与共享下载时间回写异步化（参考 LocalSend 异步 IO、同名改名与 metadata 保真行为，不伪装为上游提交）；0.6.683 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时接收落盘、时间回写与收尾清理异步化（参考 LocalSend 异步 IO 与 metadata 保真行为，不伪装为上游提交）；0.6.682 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐共享下载客户端接收侧写入与落盘异步化（参考 LocalSend 流式传输不阻塞 UI 的行为，不伪装为上游提交）；0.6.681 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时接收侧写入与校验异步化（参考 LocalSend 流式上传不阻塞 UI 的行为，不伪装为上游提交）；0.6.680 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时发送上传分片读取的异步化、取消与句柄释放（参考 LocalSend 流式上传不阻塞 UI 的行为，不伪装为上游提交）；0.6.679 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时发送可读性预检的异步化、批量进度、事件循环让出、取消与句柄释放（参考 LocalSend 发送前可读性检查不阻塞 UI 的行为，不伪装为上游提交）；0.6.678 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐临时发送校验和计算的异步分片读取、取消、事件循环让出与句柄释放（参考 LocalSend createChecksums 异步计算不阻塞 UI 的行为，不伪装为上游提交）；0.6.677 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐共享下载启动扫描的异步目录/stat、进度与取消（参考 LocalSend 异步扫描/取消不阻塞 UI 的行为，不伪装为上游提交），取消保留旧共享状态；0.6.676 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计修复临时发送/共享目录扫描同步递归阻塞主线程且不可取消的问题，参考 LocalSend 发送端异步扫描不阻塞 UI 与可取消行为（不伪装为上游提交）；0.6.675 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；本轮基于插件自身审计补齐服务端 HTTP 超时配置（参考 LocalSend/Syncthing 流式上传不设整请求总时限与已有 TCP noDelay/60 秒 keepalive），同步 HTTP 与 HTTPS 旁路统一设置 requestTimeout=0、headersTimeout=30000、timeout=120000；0.6.674 复核本地 HEAD c9c3e3fc0（包含既有提交 ff2995c9 fix: read file metadata in nanosecs）、远端 main 0ec50e582，无新增可迁移提交；按功能并入纳秒级文件时间戳：RFC3339 1~9 位小数解析/格式化、metadata 与 prepare-upload/prepare-download 纳秒透传、bigint stat 扫描、纳秒级落盘回写、共享下载清单透传及桌面 bigint stat 自检；0.6.673 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮为 Syncthing 桌面一次性登录令牌并入网页互传，不涉及临时收发协议；0.6.672 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮为 Syncthing 桌面会话 Cookie 路径/有效期并入网页互传，不涉及临时收发协议；0.6.671 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮为 Syncthing Dialer HTTP/HTTPS CONNECT 代理并入同步协议出站，不涉及临时收发；0.6.670 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 app/lib/pages/progress_page.dart 与 app/lib/provider/network/send_provider.dart 的逐文件列表、失败原因与 isRetry 单文件重试：后台发送任务新增 files 逐文件状态与 retryableFailedFiles，新增 retryLanTempOutgoingFailedFiles 只重试失败文件（presetEntries 复用扫描条目，不重发已完成/跳过文件），任务卡片逐文件列表与失败重试按钮；0.6.669 参考 LocalSend app/lib/widget/dialogs/open_file_dialog.dart（OpenFileDialog：标题、提示文案、Open/Show in folder/Close 倒计时 5 秒）与 app/lib/provider/network/server/controller/receive_controller.dart（quickSave / quickSaveFromFavorites / webUpload 自动接收且无错误、非文本消息时在最后文件完成后打开提示）：新增 resolveLanTempAutoOpenPrompt 判定（completed + autoAccepted、排除 messageRequest、取最后 savedFile、匹配接收历史真实条目），新增 openLanTempOpenFileDialog 展示文件名/大小/路径与按钮，闭合按钮逐秒倒数自动关闭；桌面「打开文件」成功关闭并提示、失败转入 0.6.668 无法打开文件弹窗（保留从历史移除），「打开所在文件夹」失败提示；移动端改为「查看保存路径」不显示打开所在文件夹；新增 installLanTempAutoOpenPromptListener 全局监听 completed 事件并按 transferId 去重，插件 onunload 调用 disposeLanTempAutoOpenPromptListener 清理监听与计时器；新增 lanTempAutoOpen0669ForTest() 6 项纯逻辑自检、lanTempAutoOpen0669ForTestHook 与 seedLanTempAutoCompleted0669ForTest CDP 种子；全部改动并入现有 src/ 与样式，未新增模块目录或独立插件，界面文案不出现第三方品牌；0.6.668 参考 LocalSend app/lib/widget/dialogs/cannot_open_file_dialog.dart（CannotOpenFileDialog：桌面端标题、文件路径内容、可选「从历史移除」与关闭）：此前插件接收历史「打开文件」/详情弹窗「打开文件」/发送清单「打开」与各类「打开目录」丢弃 Electron openPath 错误，文件被移动/删除或缺少默认应用时静默失败。本轮新增 openLanTempReceiveFolderResult 检查路径是否存在并返回 openPath 错误，新增 openLanTempCannotOpenFileDialog 展示文件名/完整路径/系统原因（路径缺失单独提示），提供复制路径、打开所在文件夹（失败提示原因），从接收历史打开文件时可「从历史移除」（只删本机历史、不删文件，刷新列表并关闭详情）与关闭；全部改动并入现有 src/ 与样式，未新增模块目录或独立插件，界面文案不出现第三方品牌；0.6.667 参考 LocalSend app/lib/pages/debug/security_debug_page.dart（Reset 按钮、Certificate SHA-256 fingerprint、Certificate、Private Key、Public Key 展示）与 app/lib/pages/verify_page.dart（本机指纹展示），将既有 validateCustomLocalSendIdentity / applyCustomLocalSendIdentity / resetLocalSendIdentity / getLocalSendIdentityDetails / restartLocalSendHttpsServer 能力接入设置页「局域网互传证书身份」弹窗：展示当前身份来源/指纹/主体/签发者/有效期/序列号/公钥算法/HTTPS 旁路状态，查看复制证书/公钥、按需显示与复制私钥；自定义导入支持证书 PEM/Base64 DER 与未加密私钥（PKCS#8/PKCS#1/SEC1），校验通过后 5 秒内二次确认应用，应用到配置并重启 HTTPS 旁路、校验期望指纹并在启动失败时回滚上一份身份，成功后刷新局域网发现与组播公告；恢复自动生成身份同样二次确认、重启并刷新公告；弹窗通过公共 openPluginDialog 创建并注册 lanTempIdentity 分离窗口工厂，桌面端设置入口 #syfe-ls-settings-temp-identity-open；全部改动并入现有 src/，未新增模块目录或独立插件，界面文案不出现第三方品牌；0.6.666 参考 LocalSend app/lib/pages/web_share_page.dart（require pin 复选框独立于 receivePin）、server_provider.dart（restartServerWithWebDownload/setWebPin）与 packages/core/src/http/server/web.rs::prepare_download：新增可选配置 lanTempWebSharePin；网页互传开启且独立 PIN 非空时，网页互传与第三方 v2 prepare-upload/prepare-download 统一走独立 PIN，留空或关闭网页互传回退接收 PIN，私有临时协议/连接码/发现仍用接收 PIN；同一端口不信任可伪造请求头区分网页/第三方，防止省略头绕过；失败计数按 scope+IP 隔离，错误文案明确区分「需要网页互传 PIN / 网页互传 PIN 错误 / 网页互传 PIN 尝试次数过多，请稍后再试」；临时传送对话框与设置页新增独立 PIN 密码框（显示/隐藏、生成、保存、留空沿用接收 PIN），二维码与放大显示改用当前生效网页 PIN，共享下载快照 pinRequired 同步刷新；配置备份白名单收录 lanTempWebSharePin，诊断仅输出 webSharePinRequired 布尔值不泄露明文；新增 lanTempWebSharePin / lanTempWebSharePinRequired / lanTempWebShareHasIndependentPin 与 lanTempWebSharePin0666ForTest()/lanTempWebSharePin0666ForTestHook() 8 项自检；全部改动并入现有 src/，未新增模块目录或独立插件，界面文案不出现第三方品牌。 0.6.665 参考 LocalSend file_dto.dart FileDtoMapper.decode / cli receive.rs message_of 与 message_preview.dart：v2 prepare-upload 除 MIME text/* 外兼容旧版 fileType=\"text\" 文本消息请求（带 preview 时按 16 KiB/NUL/严格 UTF-8 判定内联展示，超限仍人工确认不自动接收），并用纯 JS UTF-8 字节计数替换仅 Node 可用的 Buffer；发送清单文本消息标签按 UTF-8 前 256 字节安全截断并在多字节边界追加省略号；新增 14 项自检；0.6.664 参考 LocalSend util/filename.rs 的 char::is_control()（Unicode Cc：C0、DEL、C1），补齐 C1 U+0080–009F 控制字符处理：接收路径分段清理替换、单文件改名与快捷重命名前缀校验拒绝、共享下载 Content-Disposition 清理、临时接收消息链接解析拒绝、v2 prepare-upload 文件编号拒绝，新增 hasLanTempControlChar 与 7 项自检；0.6.662 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，补齐 WebI18n /i18n.json 与页面多语言缺口（中英双语、语言协商与切换）；0.6.661 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，本轮补齐此前文档标注未迁移的官方 Web PWA 清单/Service Worker 安装与离线壳缺口；0.6.660 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，本轮补齐此前文档标注未迁移的浏览器端分片/断点续传缺口；0.6.659 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，本轮参考既有提交 c95a1893；0.6.658 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；0.6.657 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；0.6.656 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增可迁移提交；0.6.655 复核 LocalSend 本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增可迁移提交；0.6.654 参考 LocalSend 既有提交 a6772e7c（feat: PIN on web receive）：网页互传上传页读取 URL ?pin= 预填接收 PIN，并在 prepare-upload 返回 401 时弹窗重填 PIN 后自动重试（取消/空输入回退原错误提示并聚焦输入框，429 保持尝试次数过多提示），与既有二维码内嵌 PIN 衔接实现扫码自动填入；413037 复核 LocalSend 本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增可迁移提交；0.6.652 复核 LocalSend 本地 HEAD c9c3e3fc、远端 main 0ec50e58，本轮无新增可迁移提交；0.6.651 复核 LocalSend 本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增可迁移提交；0.6.650 复核 LocalSend 本地 HEAD c9c3e3fc、远端 main 0ec50e58，复核 06ff5c5d（复制日志按钮已由调试中心复制全部/复制日志覆盖）、50062335（收藏编辑保存后关闭弹窗已覆盖）、c4e1edb2（无效 mtime 已忽略）、0090c7f4/3a79b003（Android MediaStore/SAF 移动垃圾桶与自定义目录命名不适用于插件共享存储直接写盘）、e10e6250（分片有界读取已覆盖），无新增可迁移项；0.6.649 复核 LocalSend 本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.648 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.647 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.646 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.645 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.644 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.643 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58（远端仅 docs 提交），无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.642 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58（远端仅 docs 提交），无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.641 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58（远端仅 docs 提交），无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.640 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.639 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.638 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.637 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.636 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.635 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.634 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.633 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.632 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.631 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增可迁移提交；本轮无新增 LocalSend 适配项；0.6.630 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58：无新增可迁移提交；参考 LocalSend 既有提交 fdec9196（feat: change file size calculation to decimal），将局域网同步与临时传送的文件大小展示统一为十进制单位（1 KB=1000 B、1 MB=1000 KB、1 GB=1000 MB，固定一位小数）并共用现有 src/utils/lan-links.ts 中的 formatLanFileSize；0.6.629 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58：无新增可迁移用户提交；0.6.628 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58：无新增可迁移用户提交；0.6.627 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58：无新增可迁移用户提交；0.6.626 复核 LocalSend 本地 HEAD c9c3e3fc0、远端 main 0ec50e58：无新增可迁移用户提交；本轮增量来自 Syncthing Android b29ca0e3；0.6.625 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）：参考既有提交 2733c962（fix: receive tab jumps at the beginning），临时传送待接收/接收中列表、接收历史与发送文件清单重绘时保留滚动位置避免跳回顶部；0.6.624 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）：远端仅 1 个文档提交；参考既有提交 f39ee29b（feat: confirm on favorite tap），点击未收藏设备先打开预填名称/地址/端口的收藏编辑弹窗、保存后才收藏，点击已收藏设备先二次确认再移除，编辑收藏弹窗删除复用同一确认弹窗；0.6.623 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）：远端仅 1 个文档提交；参考既有提交 c493a4fa（reopen file instead of deleting and creating），为 LocalSend v2 已完成文件记录首次保存目标，同会话同 fileId 合法重传按原路径覆盖并保持幂等，失败保留原完成态与原文件；0.6.622 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 e05d12a9（stop a send session cancelled while prepare-upload was answering）、84b17d4b（cancellation interrupt reading prepare-upload and upload responses）与 0b4639ad（remove incomplete upload file），补齐私有临时传送取消信号、500ms offer 响应宽限期、可取消等待/退避与对端取消通知；0.6.621 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 02e478ec（feat: throttle updates）与 22d6f2b7（feat: 50 updates per second），在临时传送发送与共享下载进度接入 20ms/50 次每秒采样与完成帧直通；0.6.620 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 fba682ff（无已选文件时点击设备先弹出添加文件对话框）与 6192d439（地址/收藏/链接分享无文件时同样先弹文件选择器），在临时传送对话框接入自动文件选择器与并发保护；0.6.619 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：继续参考既有提交 8bd9a1d8（detect DNG files as images），在临时传送 MIME/文件类别映射补充 dng → image/x-adobe-dng；并补齐既有提交 89881acb 快捷重命名示例扩展名大小写与隐藏文件前导点语义一致、修正提示文案；0.6.618 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 可迁移提交，增量来自 Syncthing Android 既有提交 9995624e 的备份密码显示/隐藏切换；0.6.617 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 可迁移提交，增量来自 Syncthing Android 既有提交 b9618ac6 的导入配置后基线重置；0.6.616 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 可迁移提交，增量来自 Syncthing Android 既有版本总大小上限提交 394749ea 的小数 MiB 部分；0.6.615 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 可迁移提交，增量来自 Syncthing Android 既有最低电量运行条件提交 095976dd；0.6.614 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 07650f46（feat: improve remaining time display during file transfer）的 remainingTime 天/小时/分分段展示，扩展临时传送剩余时间格式并保护非法数值；0.6.613 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 25b3019c（feat: restore hashtags）的 visualId / 接收页 #末位识别码展示，在临时传送顶栏汇总展示本机各 IPv4 末位识别码并补充地址输入占位说明；0.6.612 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 同步/临时传送可迁移提交；版本清理空目录与容量上限口径来自 Syncthing 参考，不涉及 LocalSend 协议；0.6.611 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 8e999736（measureSpeed 500 KiB 起步阈值与同毫秒保护）、39584ae2（Enter 确认文件名修改）与 c72d1b63（组合输入保护），在现有 TypeScript 源码内统一发送/接收测速口径，补齐行内改名回车提交与各改名/路径/文本输入框 IME 保护；0.6.610 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：参考既有提交 1d0f5a1b（feat: abort network scan if user left send tab，app/lib/provider/network/scan_facade.dart），在现有 TypeScript 源码内新增发送页扫描槽位并将取消信号接入分级发现，切换接收页或关闭窗口立即中止扫描；0.6.609 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；参考既有提交 a075ce9f（feat: do not offer verify page if not encrypted，app/lib/pages/receive_page.dart 与 send_page.dart），在现有 TypeScript 源码内统一身份验证门槛，仅 HTTPS 证书已验证且带有效证书指纹的设备提供验证入口；0.6.608 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；参考既有提交 afd76634（Quick Save 与 Quick Save Favorites 互斥，app/lib/pages/tabs/settings_tab.dart），在现有 TypeScript 源码内新增 normalizeLanTempAutoAcceptSettings 统一归一自动接收所有设备与仅收藏设备两个开关，兼容旧配置二者同时为 true 并按收藏优先归一；0.6.607 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；参考既有提交 58955fd5（文件名 NFC 归一）与 send_controller/dto_v2，在发送端 prepare-upload 上传 DTO 中对文件名做 NFC 归一后再截断，保留单文本 ≤16 KiB 内联预览及元数据边界；0.6.606 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；参考既有提交 c72d1b63（接收页 Enter 仅在无按钮聚焦时接受）、adc7e51a（相对路径目录段安全校验与绝对路径拒绝）、58955fd5（文件名 NFC 归一），完善待确认页快捷键聚焦边界、临时收发相对路径拒绝与共享下载文件名 NFC 归一；0.6.605 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；参考既有提交 564389bd（cli/src/sanitize.rs）清理远端设备别名/发送方名称/版本型号/消息摘要与文本消息预览中的控制字符，防止日志换行、终端转义与通知伪造；0.6.604 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；参考既有提交 1e15f5cd（实际保存位置解析）在桌面端将默认下载目录、自定义接收目录与回退目录解析为实际路径用于展示与保存记录，shared:// 保持原样；0.6.603 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交，无新增可迁移的接收/发送功能；0.6.602 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；将既有请求边界加固实践延伸到局域网同步对端 /list 清单解析，严格校验响应/files 形态、规范相对路径、条目 size/mtime 数值并做根级 fail-closed/单路径扫描错误保护；0.6.601 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；迁移既有提交 bbb308ce「keep answering register and finishing scans when events pile up」与 d1075458「keep accepting connections after a failed accept」——公告应答 register 探测加入有界并发池（8 并发 + 64 排队，同设备/通道突发合并，排队重复公告仍合并，队列满返回 skipped=queue-full 且不探测/不写不可达/不标失败通道/不进入在线设备表），主同步 HTTP 监听与 LocalSend HTTPS 旁路接入 attachLanServerClientErrorGuard，畸形请求回 400、保留监听并记录诊断计数，重复挂载幂等；0.6.600 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；复核并迁移既有提交 b13bbeb3「fix: timestamp handling on Android」——LocalSend 文件元数据同时携带 modified 与 accessed（RFC3339），接收端严格解析并忽略缺时区/非法时间，文件完整落盘改名后 best-effort 回写双时间；本插件新增 parseLocalSendTimestamp/formatLocalSendTimestamp/normalizeLocalSendFileTimestamps/buildLocalSendFileMetadata，发送端 prepare-upload 与 prepare-download 清单携带 accessed（桌面扫描采集 atime，移动端 shared:// 无 atime 自动省略），接收端 prepare-upload 与共享下载 prepare-download 严格解析并保存 atimeMs，桌面落盘与共享下载按双时间回写且只给单时间时保留另一时间，移动端共享存储桥仅回写 mtime；0.6.599 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）：本轮无新增 LocalSend 上游提交；第三方互传自定义 HTTPS 证书校验参考 Syncthing Android customHttpsCert@95c05aa5，新增 keyType 公钥类型兼容检查（仅允许 RSA 与 EC P-256/P-384，拒绝 Android 无法连接的 Ed25519/Ed448/EC P-521/secp256k1/未知曲线），导入前校验失败禁用应用，应用/核验/已保存加载共用同一校验并回退不兼容旧配置；0.6.598 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增 LocalSend 上游提交；局域网发现与第三方互传 IPv4/IPv6 组播监听/公告发送/网络接口预览共用 Syncthing 既有提交 801ef0e22 / b7b494b7c 的点对点/蜂窝/非组播网卡过滤口径（describeLanInterfaceEligibility），跳过 Android 蜂窝/点对点接口、tun/utun/tap/wg/ppp/p2p 与 WireGuard/OpenVPN/Clash 等隧道网卡及显式 multicast:false 网卡，预览显示忽略原因；0.6.597 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增 LocalSend 上游提交；参考 Syncthing Android da8016d1 完善本机自定义 HTTPS 证书身份：导入前 64 KB 上限/加密私钥拒绝/算法与匹配分项校验，应用后校验 HTTPS 旁路实际生效指纹，失败回退自动证书时恢复上一份证书身份；0.6.596 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增 LocalSend 上游提交；参考 Syncthing d71087490 / 05b6704ef 补齐出站响应释放，并沿用 541689d1 连接超时口径为第三方互传 v2 流式上传增加 120 秒 socket 空闲超时、早响应停传与迟到错误事件防护；0.6.595 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增 LocalSend 上游提交迁移项，参考 Syncthing 738262989 完善临时接收落盘与网页/共享下载读取边界；0.6.594 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增临时收发迁移项，重点参考 Syncthing 97cb72a60/733f63592 完善外部版本命令模板注入防护；0.6.593 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增临时收发迁移项，重点参考 Syncthing watchaggregator 完善共享根监听事件聚合；0.6.592 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仍 0ec50e58）：本轮无新增临时收发迁移项，重点参考 Syncthing scanErrors 补齐对端列表扫描失败路径保护；0.6.591 拉取远端至 0ec50e58（本地参考 HEAD c9c3e3fc0 未变）：新增仅文档提交 0ec50e58 docs: remove encryption suggestion，无代码变更；本轮无新增临时收发迁移项，重点参考 Syncthing 738262989 补齐同步根边界；0.6.590 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing scanErrors 补齐同步扫描失败路径防误删；0.6.589 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing 605fd6d72 补齐忽略规则与路径 Unicode 归一匹配；0.6.588 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing f07853b51/d6d0181f7 补齐同内容捷径本地扫描快照核验与条目一致性；0.6.587 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing ab8dcf844/f1d631d66 补齐设备隧道分块写入参数边界与协议错误回传；0.6.586 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：参考既有提交 d99988eb「忽略系统/环境代理与重定向」——浏览器直连 fetch 显式 redirect:'manual'，遇到 opaqueredirect 或 301/302/303/307/308 抛 RedirectError 并标记最终错误，lanHttpRequest 与二进制读写直连分支不再回退内核代理/JSON 链路，Node/内核代理返回 3xx 同样转 RedirectError；参考既有提交 612aeef2 补齐入站连接限额的 socket 选项——放行后 setNoDelay(true) 与 setKeepAlive(true, 60000)，让半开连接尽快释放名额；未迁移 Flutter 页面栈与 Rust 单槽状态机；0.6.585 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing 既有提交 6be1ff848 补齐零长度分片读取与范围参数校验；0.6.584 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing 既有提交补齐重命名类型校验与 .stignore 符号链接读取；0.6.583 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 无新提交）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing 既有提交补齐同步扫描取消与拉取前磁盘预检；0.6.582 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：本轮无新增 LocalSend 临时收发迁移项，重点参考 Syncthing 既有协议提交强化局域网同步块哈希校验；0.6.581 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：迁移既有 179ac170「发送到收藏设备前校验保存指纹」语义到拨号全链路——收藏/最近连接按保存指纹固定探测，HTTPS 固定证书指纹、HTTP 核对响应声明指纹（无加密时声明指纹是唯一可比较依据），不一致立即拒绝且不回退 info/v3、不计不可达；手动输入新地址保持信任首次使用；修复设备面板快照与临时传送附近/离线列表丢失 HTTP 收藏指纹的问题；未迁移 Flutter 页面栈与 Rust 调度。0.6.580 复核 LocalSend1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：迁移既有 discovery/mod.rs answer_announcement / dial / DEFAULT_DISCOVERY_TIMEOUT 与 store.rs DiscoveryEvent::Unreachable / confirmed 语义、nearby_devices_provider.dart [DISCOVER]/[UNREACHABLE] 诊断日志——组播公告未认证不再直接加入在线设备表，收到公告后回发 register 探测（500ms 超时、HTTPS 固定公告指纹、404/405/501 回退 v3 nonce+register），成功确认后才可发送并写 [DISCOVER]，未确认设备不可达只写 [UNREACHABLE] 且通道标 failed，HTTP 状态/无效响应不按不可达处理，已确认设备失败保留原信息不降级、不误报不可达；同一公告突发并发探测合并为一次；未迁移 Flutter 页面栈与 Rust 调度。0.6.579 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：迁移既有 file_path_helper.dart withCount 与 file_saver.dart 同名文件序号递增语义——同名自动改名遇到已有 (N) 序号时替换式递增为 (N+1)，而非叠加为 (1)(1)；保留扩展名大小写、无扩展名不追加尾点与隐藏文件前导点语义，统一用于临时接收批次去重、桌面端与移动端共享存储的同名目标/父级目录冲突解析；未迁移 Flutter 页面栈与 Rust 调度。0.6.578 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：迁移既有 nearby_devices_provider.dart RegisterDeviceAction 与 favorites_provider.dart UpdateFavoriteAction 的收藏别名自动刷新语义——发现确认设备时为已收藏且未标记 customAlias 的记录写入设备最新自报名，按 deviceId 精确匹配并兼容按指纹匹配历史收藏，自定义别名、未收藏设备、空别名与同名别名保持不变；未迁移 Flutter 页面栈与 Rust 调度。0.6.577 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：迁移既有 StartSmartScan / StartStagedScan / StartScan / discover_staged / discover_known_http_channels 分级发现语义——主动公告与收藏 LocalSend 已知通道探测并行，宽限期 1 秒内无任何确认（含已知设备重新确认）才回退最多 3 个 IPv4 网卡的 /24 子网探测，确认计数器贯穿发现记录确认；未迁移 Flutter 页面、Rust 调度与信令。0.6.576 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：迁移既有 Web Share 单文本共享文件内联预览能力（web_download_preview_test.dart、message_preview.dart createMessagePreview、send_controller.dart buildWebDownloadState）——prepare-download 与下载清单在单文本文件 ≤16 KiB、严格 UTF-8 且不含 NUL 时返回 preview，网页下载页显示预览框与复制文本按钮。0.6.575 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：本轮无新增临时收发功能，重点迁移 Syncthing FolderConfiguration.IgnoreDelete 到局域网同步任务选项（移动端与桌面端共用）。0.6.574 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 均无新提交）：参考 LocalSend Android 完整移动端发送能力，移除移动端向第三方互传发送文本/文件的桌面端限制——无 Node http/TLS 时 localSendRawRequest 经思源内核 /api/network/proxy 发送 HTTP 请求，localHttp 支持二进制请求体与外部 AbortSignal；lanTempLocalSendSendPaths 统一支持桌面磁盘、移动端 shared:// 与内存虚拟文件扫描/校验/哈希，经内核代理完成 ping/register/prepare-upload/upload/cancel（保留 2 路并发、422 校验重试），移动端单文件上限 64 MB，HTTPS 对端给出明确桌面端限制提示。0.6.573 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仅 0ec50e58 文档提交无新功能）：继续参考 Web Share 上传页进度展示与 LocalSend 可取消会话语义，为网页互传上传页增加基于 XMLHttpRequest upload.onprogress 的逐文件百分比/已发送大小显示；上传中显示「取消上传」，取消时中止等待确认的清单请求（AbortController）和当前上传 XHR，回发 /api/localsend/v2/cancel?sessionId=… 让接收端清理暂存，剩余文件标记已取消并恢复按钮状态。0.6.572 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仅 0ec50e58 文档提交无新功能）：参考 Syncthing MinDiskFree 思路补齐临时接收与共享下载的写盘前空间校验——私有临时 offer/upload 与第三方 v2 prepare-upload/upload 接收目录至少保留 256 MB 且遵守 lanSyncMinHomeDiskFree 更严格配置，准备阶段不足返回 507、上传前按会话剩余总量复查并清理失败暂存，v2 共享下载创建 `.part` 前校验声明大小；移动端与 shared:// 共享目录无法读取容量时跳过。0.6.571 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变，远端 main 仅 0ec50e58 文档提交移除加密建议无功能可迁移）：本轮无新增临时收发适配；共享根读取无跟随与分片临时文件加固仅涉及局域网同步服务端，沿用既有临时传送请求体/响应体边界。0.6.570 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：延续既有提交 d73532df 的请求体限额与不销毁连接回 413 做法，把同等入站边界推广到局域网同步 HTTP 服务端——声明 Content-Length 预检、分块累计超限返回 413 JSON 并丢弃剩余请求体、客户端中断及时收口、Expect: 100-continue 超限提前 413，并统一各 JSON/二进制写入路由的状态码。0.6.569 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变）：延续既有提交 d73532df 的请求体限额思路，为临时收发客户端补齐响应边界——插件私有临时接口 JSON 响应上限 8 MiB，第三方局域网互传 JSON 响应上限 4 MiB、上传响应上限 1 MiB，声明长度/分块超限与截断响应快速失败并清理连接；通用 localHttp 同步增加默认 64 MiB 响应上限与截断检测。0.6.568 参考既有提交 d73532df 实现服务端 JSON 请求体 413；0.6.567 参考既有提交 b6225263 修复网页互传上传异常复位与 Content-Disposition RFC 5987 编码；复核 f9b0e361、8e999736、4b5236ce 已覆盖。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-28T21:40",
        referencedFeatures: "0.6.690：临时接收空间预检与存在性检查异步化（fs.promises stat/statfs、向上探测已存在祖先、共享目录跳过、空间不足判定、同步回退、接收路径存在性异步检查；参考 LocalSend 异步 IO 与空间预检语义，审计无新增提交）；0.6.689：共享下载校验/打开异步化（fs.promises realpath/stat/open、符号链接与越界拒绝、缺失文件真实错误、同步回退、异步 read stream 响应；参考 LocalSend 异步 IO 与回退行为，审计无新增提交）；0.6.688：同步路径守卫与冲突准备异步化（异步 lstat/access/realpath、根边界异步复核、父级链接拒绝、冲突副本异步改名、只读父目录异步恢复；参考 LocalSend 异步 IO 与回退行为，审计无新增提交）；0.6.687：同步服务写入与分片提交落盘异步化（异步分片检查、独占临时写、无跟随覆盖写、异步 fsync、异步替换与只读清理、提交后时间回写与历史断点清理；参考 LocalSend 异步 IO 与回退行为，审计无新增提交）；0.6.686：临时接收接受流程异步化（异步接受入口、异步建目录与根目录边界校验、预置暂存符号链接前置拦截、失败异步清理、文本消息不落盘直接完成、逐文件 keep/rename 与 skipped 跳过语义；参考 LocalSend 异步 IO 与消息/逐文件确认行为，审计无新增提交）；0.6.685：过期临时产物清理异步化（异步 readdir/stat/rm 不阻塞事件循环与同步回退、旧暂存目录与旧半成品删除、新候选/普通文件/活跃会话暂存保留、缺失目录静默无错误；参考 LocalSend 异步 IO 行为，审计无新增提交）；0.6.684：接收目标解析异步化（异步 lstat 不阻塞事件循环与同步回退、父级同名冲突改写、已有目录复用、新目录链、同名递增、普通文件覆盖/关闭递增/目录始终改名、根目录边界异步校验拦截父级符号链接越界）、私有临时传送/LocalSend v2 上传/共享下载真实落盘路径接入、共享下载纳秒时间异步回写（参考 LocalSend 异步接收/冲突改名/metadata 行为，审计无新增提交）；0.6.683：临时接收 0 字节文件异步创建、mtime/atime 异步回写（纳秒优先、单侧保留另一侧）、暂存目录异步递归清理、LocalSend v2 取消收尾异步清理与同步回退（参考 LocalSend 异步 IO 与 metadata 保真行为，审计无新增提交）；0.6.682：共享下载接收分片异步流式写入、异步清理/目录创建/覆盖落盘重试、取消清理与同步回退（参考 LocalSend 异步流式传输行为，审计无新增提交）；0.6.681：临时接收整文件/分片流式异步写入、背压与异步整文件 SHA-256 校验、私有临时传送分片异步追加与同步回退（参考 LocalSend 异步上传行为，审计无新增提交）；0.6.680：临时发送上传分片异步读取、取消、事件循环不让出式等待与文件句柄关闭（参考 LocalSend 异步上传行为，审计无新增提交）；0.6.679：临时发送批量可读性预检异步 stat/open、事件循环让出、AbortSignal 取消、进度上报与文件句柄关闭（参考 LocalSend 发送前检查/异步行为，审计无新增提交）；0.6.678：临时发送校验和异步分片计算、事件循环让出、AbortSignal 取消与文件句柄关闭（参考 LocalSend createChecksums 异步计算/取消行为，审计无新增提交）；0.6.677：共享下载扫描异步化、进度与取消（参考 LocalSend 异步扫描/取消行为，审计无新增提交；fs.promises.readdir/stat 保留纳秒时间、周期进度、取消与预取消保留既有共享快照）；0.6.676：临时发送/共享目录扫描异步分片与可取消（参考 LocalSend 异步扫描与取消行为，审计无新增提交；每 128 条目让出事件循环、每 256 文件上报进度、支持 AbortSignal 即时取消、递归中即时拦截 2000 文件上限）；0.6.675：局域网 HTTP 长时上传超时修正与空闲连接回收（参考 LocalSend 流式上传与连接保活行为，审计无新增提交；关闭默认 300000ms requestTimeout，保留 30000ms headersTimeout 与 120000ms 空闲 timeout，覆盖同步 HTTP 与网页互传 HTTPS 旁路）；0.6.674：临时收发纳秒级时间戳保真（参考 LocalSend ff2995c9：RFC3339 1~9 位小数解析/格式化、发送 metadata 与 prepare-upload 保留 modified/accessed 纳秒、prepare-download 接收解析保留纳秒、单文件与目录递归扫描使用 bigint stat 读取 mtimeNs/atimeNs、落盘回写优先纳秒并保留未提供一侧的纳秒精度、共享下载清单透传纳秒、移动端 agent 透传纳秒、桌面纳秒回写与扫描自检）；0.6.673：无新增 LocalSend 参考项（复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582 无新增提交）；本轮网页互传一次性登录令牌增量来自 Syncthing 9da9c11ef；0.6.672：无新增 LocalSend 参考项（复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582 无新增提交）；本轮网页互传会话 Cookie 增量来自 Syncthing 987e63117；0.6.671：无新增 LocalSend 参考项（复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582 无新增提交）；本轮出站代理增量来自 Syncthing Dialer；0.6.670：后台发送逐文件状态与失败文件重试（参考 LocalSend ProgressPage / send_provider.dart isRetry：逐文件 pending/sending/done/skipped/failed、字节进度与失败原因，失败任务「重试失败文件 (N)」仅重发失败文件并保留整批重试，文本/剪贴板虚拟文件同样支持）；0.6.669：自动接收完成打开文件倒计时弹窗（参考 LocalSend OpenFileDialog 与 receive_controller quickSave 完成后立即打开：completed+autoAccepted、排除文本消息/手动确认/失败，取最后保存文件；展示文件名/大小/路径；桌面打开文件/打开所在文件夹，移动端查看保存路径；关闭按钮 5 秒倒计时自动关闭；打开失败复用 0.6.668 无法打开文件弹窗）；0.6.668：无法打开已接收/所选文件提示弹窗（参考 LocalSend CannotOpenFileDialog：展示文件名/路径/系统原因，路径缺失提示，复制路径、打开所在文件夹、接收历史移除与关闭；openLanTempReceiveFolderResult 检测缺失与 Electron openPath 错误；接收历史/详情/发送清单/目录按钮失败不再静默）；0.6.667：局域网互传证书身份管理弹窗（参考 LocalSend SecurityDebugPage 的身份重置/指纹/证书/私钥/公钥展示与 VerifyPage 本机指纹；复用现有自定义证书校验、配对/有效期/密钥类型检查、应用后指纹核验与失败回滚、恢复自动生成身份与 HTTPS 旁路重启，设置页新增管理入口，弹窗展示与按需显示私钥、校验/二次确认导入/恢复并刷新发现公告）；0.6.666：网页互传独立 PIN 会话开关（参考 LocalSend WebShareDownload.pin / setWebPin / web_share_page.dart；lanTempWebSharePin 仅网页互传开启且非空时生效，v2 prepare-upload/prepare-download 统一使用独立 PIN，私有临时接收/发现/连接码保持接收 PIN，失败计数按 scope+IP 隔离，设置与临时传送对话框补独立 PIN 控件，二维码内嵌当前网页 PIN，备份/诊断白名单与 8 项自检）；0.6.665：旧版 fileType=\"text\" 文本消息请求识别与发送清单 256 字节 UTF-8 安全标签截断（参考 LocalSend FileDtoMapper.decode / message_preview.dart createMessageLabel，新增 isLocalSendTextFileType / inspectLocalSendMessageRequest / buildLanTempMessageLabel 与 14 项自检）；0.6.664：文件名与协议字段 Unicode Cc 控制字符对齐（参考 LocalSend util/filename.rs，含 C1 U+0080–009F）——路径分段替换、改名/前缀/消息链接与 v2 文件编号拒绝、Content-Disposition 清理与 7 项自检；0.6.662：网页互传中英双语翻译与 /i18n.json 多语言（对齐 LocalSend WebI18n 键集，页面与动态状态双语，?lang/Cookie/Accept-Language 协商，无第三方品牌文案）；0.6.661：网页互传 PWA 安装与离线壳（内嵌 192/512 图标、CSP 接入、Service Worker 缓存策略，无第三方品牌文案）；0.6.660：网页互传大文件分片与断点续传（沿用现有 v2 上传与暂存/校验/幂等保存链路，无第三方品牌文案）；0.6.659：临时接收历史保留上限可配置（默认 500，可调至 30 对齐精简历史上限）；0.6.658：无新增 LocalSend 参考项；0.6.657：无新增 LocalSend 参考项；0.6.656：无新增 LocalSend 参考项；0.6.655：无新增 LocalSend 参考项；0.6.654：网页互传上传页 ?pin= 自动填入与 401 弹窗重填 PIN 自动重试（参考 LocalSend a6772e7c PIN on web receive）；428720：无新增 LocalSend 参考项；0.6.652：无新增 LocalSend 参考项；0.6.651：无新增 LocalSend 参考项；0.6.650：无新增 LocalSend 参考项（复核复制日志、收藏编辑关闭、无效 mtime、Android 命名与分片读前视均已覆盖或不适用）；0.6.649：无新增 LocalSend 参考项；0.6.648：无新增 LocalSend 参考项；0.6.647：无新增 LocalSend 参考项；0.6.646：无新增 LocalSend 参考项；0.6.645：无新增 LocalSend 参考项；0.6.644：无新增 LocalSend 参考项；0.6.643：无新增 LocalSend 参考项；0.6.642：无新增 LocalSend 参考项；0.6.641：无新增 LocalSend 参考项；0.6.640：无新增 LocalSend 参考项；0.6.639：无新增 LocalSend 参考项；0.6.638：无新增 LocalSend 参考项；0.6.637：无新增 LocalSend 参考项；0.6.636：无新增 LocalSend 参考项；0.6.635：无新增 LocalSend 参考项；0.6.634：无新增 LocalSend 参考项；0.6.633：无新增 LocalSend 参考项；0.6.632：无新增 LocalSend 参考项；0.6.631：无新增 LocalSend 参考项；0.6.630：局域网同步与临时传送文件大小展示统一十进制（formatLanFileSize：1 KB=1000 B、KB/MB/GB 固定一位小数、负值/非法值按 0 B），覆盖完成度/文件索引与单文件详情/文件夹状态/待处理与对端还需/仅拉取本机变更/版本保留列表/运行历史/已忽略对端删除/未同步中心/侧栏摘要/收发监控/临时传送对话框与发送任务，参考 LocalSend fdec9196（lanFileSizeDecimal0630ForTest / lanSyncFileSize0630ForTestHook）；0.6.629：无新增 LocalSend 参考项；0.6.628：无新增 LocalSend 参考项；0.6.627：无新增 LocalSend 参考项；0.6.626：无新增 LocalSend 参考项；0.6.625：临时传送对话框待接收列表、接收历史与发送文件清单在轮询刷新、新增请求、状态变化或清空重绘时保持 scrollTop/scrollLeft，滚动范围变小时夹取到新最大值（参考 LocalSend 2733c962，replaceHtmlPreservingScroll，lanTempScrollPreserve0625ForTestHook）；0.6.624：点击未收藏设备先打开预填名称/地址/端口的收藏编辑弹窗，保存后才加入收藏并保留设备 ID、协议、临时令牌、PIN 要求、HTTPS 证书指纹与版本，改动名称标记自定义别名；点击已收藏设备（发现记录、在线/离线设备行、收藏列表）先二次确认再移除，取消保持原收藏；编辑弹窗删除复用同一确认弹窗且取消时保持编辑弹窗打开（参考 LocalSend f39ee29b，lanFavoritePrefillDialogOpenForTest 等钩子）；0.6.623：LocalSend v2 已完成文件记录首次实际保存路径（含同名冲突 (1) 改名路径），同一会话同一 fileId 带合法令牌重复上传按原路径覆盖并返回 200，不生成 (2) 副本、不重复记接收历史/字节；重传失败或校验不匹配保留原完成态与原文件，原目标缺失时按原路径重建（参考 LocalSend c493a4fa，lanTempDuplicateUpload0623ForTest 9 项）；0.6.622：私有临时传送 AbortSignal 立即中断 offer/状态查询/分片上传/退避，offer 在途取消给 500ms 宽限期拿到会话号后立即通知对端取消，取消与普通失败统一 best-effort 通知对端清理会话与暂存分片，保留 AbortError 与普通错误（参考 LocalSend e05d12a9、84b17d4b、0b4639ad，tempAbortError、tempWaitAbortable、lanTempCancel0622ForTest 6 项）；0.6.621：临时传送发送与共享下载进度最多 50 次/秒刷新、完成与阶段关键帧直通（参考 LocalSend 02e478ec、22d6f2b7，LAN_TEMP_PROGRESS_INTERVAL_MS、createLanTempProgressSampler、isLanTempSendProgressKeyFrame、lanTempProgress0621ForTest 9 项）；0.6.620：无已选文件时选设备/手动连接/链接分享/发送自动弹文件选择器（参考 LocalSend fba682ff、6192d439，shouldLanTempAutoPickBeforeAction0620，移动端/已有选择/选择器已打开不重复弹出，lanTempAutoPick0620ForTest 5 项与 setLanTempPickerOverrideForTest）；0.6.619：DNG 识别为图片（dng → image/x-adobe-dng，文件清单「图片」类别，参考 LocalSend 8bd9a1d8）与快捷重命名示例扩展名保留大小写/隐藏文件前导点语义/提示文案修正（对齐 LocalSend 89881acb，lanTempRenameExtSuffix）及 lanTempDngRenamePreview0619ForTest 10 项自检；0.6.618：无新增 LocalSend 参考项（复核本地/远端未变）；0.6.617：无新增 LocalSend 参考项（复核本地/远端未变）；0.6.616：无新增 LocalSend 参考项（复核本地/远端未变）；0.6.615：无新增 LocalSend 参考项（复核本地/远端未变）；0.6.614：超长剩余时间/用时按「X 天 Y 小时 Z 分」展示（formatLanTempDuration ≥24 小时分支、不足一天格式保持不变、NaN/Infinity 回退 0 秒，参考 LocalSend 07650f46）及 lanTempDuration0614ForTest 自检；0.6.613：本机 IPv4 末位互传识别码展示（buildLanTempVisualHashtags 去重保序、顶栏 #N 与 title 完整主机/用途说明、data-lantemp-hashtags、#123 占位提示，参考 LocalSend 25b3019c visualId）及 lanTempVisualHashtags0613ForTest 自检；0.6.612：无新增 LocalSend 参考项（复核本地/远端未变）；0.6.611：临时传送测速 500 KiB 起步阈值/同毫秒保护（LAN_TEMP_SPEED_MIN_BYTES / measureLanTempSpeed 接入发送与接收进度）、待接收行内改名 Enter 提交与改名/目录/路径/文本编辑 IME 组合输入保护（参考 8e999736 / 39584ae2 / c72d1b63）及 lanTempSpeed0611ForTest 自检；0.6.610：离开发送页/关闭窗口中止临时传送扫描（createLanTempScanSlot / 发送页 signal 接入 / 取消与过期扫描收尾隔离，参考 1d0f5a1b）及 lanTempScanAbort0610ForTest 4 项自检；0.6.609：非加密连接不提供身份验证入口（canVerifyLanPeerIdentity / canVerifyLanDiscoveryIdentity / canVerifyLanTempTargetIdentity，参考 a075ce9f）及 lanVerifyIdentity0609ForTest 8 项跨端纯逻辑自检；0.6.608：自动接收双开关互斥归一（normalizeLanTempAutoAcceptSettings，参考 afd76634）及 lanTempAutoAccept0608ForTest 4 项跨端纯逻辑自检；0.6.607：发送端 prepare-upload DTO 构造（buildLocalSendPrepareUploadPayload，参考 send_controller/dto_v2）与文件名 NFC 归一（参考 58955fd5）及 lanTempWireNames0607ForTest 4 项跨端纯逻辑自检；0.6.606：接收页快捷键聚焦边界（参考 c72d1b63，resolveLanTempReceiveShortcut）、相对路径绝对路径拒绝（参考 adc7e51a）、文件名 NFC 归一（参考 58955fd5，normalizeLanTempWireFileName）与 lanTempReceiveShortcut0606ForTest 8 项跨端纯逻辑自检；0.6.605：远端字符串控制字符清理（参考 564389bd，新增 sanitizeLanRemoteSingleLineText/sanitizeLanRemoteMultiLineText/normalizeLanRemoteAlias 与 lanSyncRemoteText0605ForTest 4 项跨端纯逻辑自检）；0.6.604：接收目录实际落盘路径解析（参考 1e15f5cd，新增 resolveLanTempReceiveActualPath 与 lanTempReceivePath0604ForTest 3 项跨端纯逻辑 + 桌面真实目录/目录链接校验）；0.6.603：无新增 LocalSend 参考项（复核本地/远端 HEAD 未变）；0.6.602：对端 /list 清单严格协议边界（沿用 LocalSend 请求边界加固实践：负载/files 形态、规范路径、size/mtime 数值校验，根级失败关闭、单条路径 scanErrors、畸形条目上限截断；lanSyncRemoteListStrict0602ForTest 6 项纯逻辑自检）；0.6.601：公告探测背压与服务端接收连接韧性（参考 LocalSend bbb308ce / d1075458：answerLanTempLocalSendAnnouncement 非 skipDedupe 路径进入 8 并发 + 64 排队有界池，同设备/通道突发与排队重复公告合并为一次探测，队列满立即返回 {ok:false, unreachable:false, loggedUnreachable:false, skipped:'queue-full'} 不发起请求、不写不可达日志、不标失败通道、不进入在线设备表，等待下次公告重试；skipDedupe 手动/测试探测保持立即执行且不占池；新增 attachLanServerClientErrorGuard 接入主同步 HTTP 与 LocalSend HTTPS 旁路，畸形请求回 400 Bad Request 并继续接受后续连接，ECONNRESET/不可写 socket 直接销毁，记录 count/badRequest/reset/lastCode/lastMessage 诊断计数；lanTempAnnouncementBackpressure0601ForTest 4 项跨端自检 + lanSyncServerAcceptResilience0601ForTest 桌面 3 项/移动端跳过说明）；0.6.600：临时收发 modified/accessed 双时间戳保真（参考 LocalSend b13bbeb3：parseLocalSendTimestamp 严格 RFC3339 校验真实日历/时分秒/偏移与 1–9 位毫秒截断，缺时区/非法值忽略并兼容旧 lastModified；buildLocalSendFileMetadata 输出 modified + accessed，桌面磁盘扫描采集 atime；prepare-upload 与 prepare-download 清单均携带双时间；接收条目保存 atimeMs，落盘/共享下载完成后回写双时间，只有单时间时保留另一时间，非法时间 no-op；移动端 shared:// 扫描无 atime 只发 modified、共享存储桥只回写 mtime；lanTempFileTimes0600ForTest 自检桌面 14 项/移动端 9 项）；0.6.599：无新增 LocalSend 上游功能（第三方互传自定义 HTTPS 证书校验参考 Syncthing Android customHttpsCert@95c05aa5，新增 keyType 公钥类型兼容检查仅允许 RSA 与 EC P-256/P-384，拒绝 Ed25519/Ed448/EC P-521/secp256k1/未知曲线，导入前失败禁用应用，应用/核验/已保存加载共用校验并回退不兼容旧配置，lanTempCustomCertKeyType0599ForTest 桌面 17 项/移动端 10 项）；0.6.598：无新增 LocalSend 上游功能（第三方互传 IPv4/IPv6 组播监听与公告发送、网络接口预览共用点对点/蜂窝/不支持组播网卡过滤，跳过 Android 蜂窝/点对点接口与隧道网卡并显示忽略原因；lanDiscoveryInterfaceGuard0598ForTest 桌面 21 项、移动端 14 项）；0.6.597：无新增 LocalSend 上游功能（自定义 HTTPS 证书校验/回滚参考 Syncthing Android da8016d1：64 KB 上限、拒绝加密私钥、PKCS#8/RSA/EC 私钥算法比对、Ed25519 探针 WARN 降级、分项 PASS/WARN/FAIL 与导入前校验面板、应用后指纹核验与失败回滚、原自动证书保留；lanTempCustomCert0597ForTest 桌面 17 项、移动 7 项）；0.6.596：出站 HTTP 响应收口与 v2 上传超时（参考 Syncthing d71087490 / 05b6704ef 与 LocalSend 541689d1：不读取正文的代理/daemon 响应 cancel，上传 socket 空闲超时 LOCALSEND_UPLOAD_IDLE_TIMEOUT_MS=120000 及中文超时提示，403/409/422 早响应后立即停止读盘与写入并销毁请求，成功响应后迟到 error 不再覆盖设备出站状态，取消信号可唤醒背压 wait，URL 错误脱敏；lanTempHttpLifecycle0596ForTest 自检）；0.6.595：临时接收与共享下载路径边界（接收同名冲突遇到符号链接/dangling 链接自动递增改名、覆盖仅允许普通文件，暂存分片与下载临时文件真实路径守卫，共享下载 allowedRoots 复核）；0.6.594：无新增临时收发功能（本轮聚焦外部版本命令模板注入防护，参考自 Syncthing）；0.6.593：无新增临时收发功能（本轮聚焦共享根监听事件聚合与最长等待，参考自 Syncthing）；0.6.592：无新增临时收发功能（本轮聚焦同步对端列表扫描失败路径保护，参考自 Syncthing）；0.6.591：无新增临时收发功能（本轮聚焦同步根全路径边界保护，参考自 Syncthing）；0.6.590：无新增临时收发功能（本轮聚焦同步扫描失败路径保护，参考自 Syncthing）；0.6.589：无新增临时收发功能（本轮聚焦同步忽略规则与路径 Unicode 归一匹配，参考自 Syncthing）；0.6.588：无新增临时收发功能（本轮聚焦同步同内容捷径快照核验与条目一致性，参考自 Syncthing）；0.6.587：无新增临时收发功能（本轮聚焦同步设备隧道写入协议边界，参考自 Syncthing）；0.6.586：局域网请求拒绝重定向（参考 d99988eb 忽略代理与重定向：直连 fetch redirect=manual，301/302/303/307/308 与 opaqueredirect 转 RedirectError 最终错误且不回退代理/JSON；Node/代理 3xx 同样拒绝）；入站连接 socket 加固（参考 612aeef2：setNoDelay(true) + setKeepAlive(true, 60000)，设置失败容错）；附 lanSyncHardening0586ForTest 跨端 10 项自检；0.6.585：无新增临时收发功能；零长度分片读取与边界校验参考自 Syncthing；0.6.584：无新增临时收发功能；重命名类型校验与忽略文件符号链接读取参考自 Syncthing；0.6.583：无新增临时收发功能（远端无新提交）；同步扫描取消与拉取前磁盘预检参考自 Syncthing；0.6.582：无新增临时收发功能（远端无新提交）；局域网同步块哈希强制校验参考自 Syncthing；0.6.581：收藏与最近设备指纹固定校验（参考 179ac170 favorite_dialog/favorite_edit_dialog：lanTempLocalSendProbe/Ping/v2 register/v3 全链路透传并核对期望指纹，HTTPS 证书固定、HTTP 声明指纹核对，不一致立即拒绝不回退、不计不可达；最近连接重连与收藏/离线列表/收藏通道探测保留并固定 HTTP 指纹；手动新地址信任首次使用）；0.6.580：公告应答 register 确认与不可达诊断（answer_announcement/dial/DiscoveryEvent::Unreachable：公告不再直接作为可发送设备，回发 register 探测 500ms、HTTPS 固定指纹、404/405/501 回退 v3；成功写 [DISCOVER]、未确认不可达写 [UNREACHABLE] 且不进入设备表/通道 failed；HTTP 状态与无效响应不算不可达；已确认设备失败保留原信息；突发并发探测合并）；0.6.579：同名文件序号递增去重（withCount/file_saver 语义：已有 (N) 序号替换递增、扩展名大小写与隐藏文件前导点保留，覆盖批次去重与桌面/共享存储同名文件及父级目录冲突）；0.6.578：收藏设备别名自动刷新（确认设备时按 deviceId 并兼容按指纹匹配已收藏设备，仅刷新 customAlias 不为 true 的收藏别名，自定义别名保持、未收藏不新增、空别名/同名不写入）；0.6.577：分级快速发现扫描（收藏已知通道 v2/v3 探测、1 秒宽限期、确认计数器、确认到设备跳过 /24 子网、默认最多 3 网卡、结果去重）；0.6.576：网页共享下载单文本文件内联预览（preview ≤16 KiB、严格 UTF-8、NUL 拒绝、仅单文本文件嵌入、下载页预览框与复制文本）；0.6.575：无新增临时收发功能（远端无新提交）；局域网同步忽略对端删除参考自 Syncthing；0.6.574：移动端第三方互传 HTTP 发送与探测（无 Node 时经内核代理二进制上传文本/虚拟文件/shared:// 共享目录文件、ping/register/prepare-upload/upload/cancel、422 校验同令牌重试、64MB 单文件上限、HTTPS 明确桌面端限制）；0.6.573：网页互传上传页逐文件进度百分比（XHR upload.onprogress 已发送/总大小、发送完成提示待校验）与取消上传（中止等待确认请求与当前上传 XHR、通知接收方 /v2/cancel 清理暂存、剩余文件标记已取消并恢复页面）；0.6.572：临时接收（私有临时 offer/upload、第三方 v2 prepare-upload/upload）与 v2 共享下载写入前磁盘余量保护（参考 Syncthing MinDiskFree 思路：256MB 兜底 + lanSyncMinHomeDiskFree 取严格、准备阶段 507、上传前剩余总量复查、失败清理暂存，移动端/共享目录跳过）；0.6.571：无新增临时收发功能（远端仅文档提交 0ec50e58）；沿用既有临时传送请求体/响应体边界；0.6.570：同步服务端入站请求体边界（声明长度预检 413、分块累计 413 不销毁连接、中断收口 400、Expect: 100-continue 提前 413，延续既有提交 d73532df）；0.6.569：临时收发客户端响应体上限（私有临时 JSON 8 MiB / LocalSend JSON 4 MiB / 上传 1 MiB）与截断检测（延续既有提交 d73532df）；0.6.568：插件私有临时传送接口 JSON 请求体超限返回 413 且不销毁连接（参考既有提交 d73532df）；0.6.567：网页互传上传异常复位（参考既有提交 b6225263）；共享下载 Content-Disposition RFC 5987 编码与安全清理；复核 f9b0e361、8e999736、4b5236ce 已覆盖；",
        referenceVersion: "1.19.2+67",
        referenceCommit: "c9c3e3fc",
        unreferencedFeatures: "0.6.690：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；空间预检异步化仅作用于插件局域网临时收发与共享下载链路；0.6.689：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；共享下载异步化仅作用于插件局域网共享下载与局域网同步目录检查链路；0.6.688：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；路径守卫异步化仅作用于插件局域网同步读写/删除/改名/协作与归档链路；0.6.687：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；写入异步化仅作用于插件局域网同步落盘与分片提交；0.6.686：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；接受流程异步化仅作用于插件临时收发请求确认与目录初始化；0.6.685：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；清理异步化仅作用于插件临时收发目录残留清理；0.6.684：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；目标解析异步化仅作用于插件临时收发落盘目标路径；0.6.683：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；接收落盘异步化仅作用于插件临时收发服务端收尾路径；0.6.682：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；接收异步化仅作用于插件共享下载客户端路径；0.6.681：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；接收异步化仅作用于插件临时接收上传与私有临时传送追加路径；0.6.680：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；异步分片读取仅作用于插件临时发送上传路径；0.6.679：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；可读性预检异步化仅作用于插件临时发送；0.6.678：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；校验和异步计算仅作用于插件临时发送；0.6.677：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；共享下载扫描异步化仅作用于插件桌面端共享下载启动；0.6.676：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；扫描异步分片仅作用于插件临时发送/共享目录扫描；0.6.675：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；HTTP 超时仅调整插件桌面端服务行为；0.6.674：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；时间戳仅按 LocalSend 协议 RFC3339 保留纳秒精度，不改变既有毫秒字段与旧对端兼容；0.6.673：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；一次性登录令牌仅作用于插件网页互传浏览器页面，不改变第三方互传协议；0.6.672：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；会话 Cookie 仅作用于插件网页互传浏览器页面，不改变第三方互传协议；0.6.671：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；临时收发不经过同步协议出站代理；0.6.670：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；逐文件状态与失败重试并入现有后台任务卡片与临时传送对话框，不新增独立进度页面；0.6.669：仍不迁移 Flutter 页面栈与移动端 Android 相册打开（移动端改为查看保存路径，不提供打开所在文件夹）；自动打开提示沿用插件公共 Dialog 与 5 秒倒计时，不修改既有临时传送弹窗自动关闭设置；0.6.668：仍不迁移 Flutter 页面栈与移动端底部抽屉式 CannotOpenFileDialog，桌面端用公共 Dialog 展示并对移动端维持查看保存路径；0.6.667：仍不迁移 Flutter 页面栈与独立调试页入口（证书身份管理并入现有设置页/公共弹窗），不提供在线证书签发或 ACME，仅支持本机查看与导入已有证书；0.6.666：仍不迁移 Flutter 页面栈，也不新增独立 web-only PIN 会话/仅网页端生效的临时会话开关；同一端口同时承载网页与第三方 v2 时独立 PIN 统一作用于二者以避免省略请求头绕过，私有临时接收协议继续使用接收 PIN；0.6.665：不迁移 Flutter 页面栈与 Rust 单槽状态机；标签截断仅对齐 UTF-8 前 256 字节安全处理，保留现有发送清单单行空白折叠规则；0.6.664：不迁移 LocalSend 按目标文件系统分立的 Rules::Windows/Hfs/Fat/Posix 变体，仍统一采用最严格的通用清理规则，仅补齐 Rust char::is_control() 对应的 Unicode Cc 控制字符判定；0.6.662：不迁移 Flutter 原生页面栈与完整多语言框架；仅提供简体中文/English 网页本地化，WebRTC、Rust 单槽状态机与 Android 原生壳仍不迁移；0.6.661：不迁移 Flutter 原生页面栈、多语言与 WebRTC；Service Worker 只在安全上下文生效，不替代 HTTPS 证书信任；仍不迁移浏览器端分片之外的上游协议私有扩展；0.6.660：不迁移 Flutter 原生页面栈与多语言；WebRTC 上游默认禁用不迁移；仍不迁移浏览器端分片之外的上游协议私有扩展；0.6.659：不迁移 Flutter ReceiveHistoryService/多语言，仅按其历史上限策略完善现有插件能力；0.6.658：仍不迁移 Flutter 页面栈/独立 web-only PIN 会话开关、Rust 单槽状态机、多语言、全局发现/中继与信令；0.6.657：仍不迁移 Flutter 页面栈/独立 web-only PIN 会话开关、Rust 单槽状态机、多语言、全局发现/中继与信令；0.6.656：仍不迁移 Flutter 页面栈/独立 web-only PIN 会话开关、Rust 单槽状态机、多语言、全局发现/中继与信令；0.6.655：仍不迁移 Flutter 页面栈/独立 web-only PIN 会话开关、Rust 单槽状态机、多语言、全局发现/中继与信令；0.6.654：仍不迁移 Flutter 页面栈/独立 web-only PIN 会话开关、Rust 单槽状态机、多语言、全局发现/中继与信令；上传页复用接收端接收 PIN，不新增独立网页 PIN 设置；438081：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；0.6.652：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.651：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令、Android MediaStore 回收站/SAF 重命名实现；本轮无新增不适用项；0.6.650：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令、Android MediaStore 回收站/SAF 重命名实现；本轮无新增不适用项；0.6.649：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.648：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.647：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.646：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.645：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.644：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.643：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.642：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.641：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.640：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.639：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.638：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.637：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.636：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.635：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.634：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.633：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.632：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.631：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.630：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.629：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.628：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.627：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.626：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.625：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.624：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.623：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.622：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.621：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.620：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.619：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.618：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.617：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.616：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.615：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.614：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.613：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.612：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.611：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.610：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.609：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.608：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.607：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.606：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.605：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.604：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.603：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.602：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.601：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.600：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；移动端共享存储桥无单独设置 atime 接口、shared:// 目录扫描无 atime，仅保持 modified 发送与回写（best-effort，与 Android 平台能力一致）；0.6.599：无新增 LocalSend 上游项（自定义 HTTPS 证书公钥类型兼容校验参考 Syncthing Android 95c05aa5，第三方互传与局域网互传共用同一证书身份校验）；0.6.598：仍不迁移 LocalSend/Rust 发现状态机与 Android MulticastLock/WifiManager 组播锁；本轮网卡过滤参考 Syncthing 既有提交，仅共用 JS 级归类与预览判定；0.6.597：仍不迁移 Flutter/Rust 页面与单槽状态机、LocalSend 原生证书选择器/移动端密钥库与系统信任库链校验；移动端共享存储无 Node crypto，仅执行纯输入校验 7 项；0.6.596：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；移动端共享存储无原生流式 socket，桌面真实 Node 上传超时测试在移动端跳过；0.6.595：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.594：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.593：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.592：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.591：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项；0.6.590：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项；0.6.589：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项；0.6.588：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项；0.6.587：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项；0.6.586：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.585：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.584：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.583：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项；0.6.582：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项。0.6.581：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项。0.6.580：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项。0.6.579：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项。0.6.578：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮无新增不适用项。0.6.577：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言、全局发现/中继与信令；本轮不迁移 Rust core 内部的 dial-back 状态机与接口过滤 UI。0.6.576：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.575：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.574：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；移动端暂不实现自签 HTTPS 证书固定（内核代理走系统 TLS 校验，需桌面端 Node TLS 固定证书），本轮将移动端 HTTPS 对端转为明确提示；0.6.573：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.572：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.571：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.570：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.569：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；本轮无新增不适用项。0.6.568：仍不迁移上述 Flutter/Rust 壳层。",
        newCommits: "0.6.690 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮空间预检与存在性检查异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.689 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮共享下载校验/打开异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.688 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮路径守卫与冲突准备异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.687 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮同步写入异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.686 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮临时接收接受流程异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.685 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮过期临时产物清理异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.684 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮临时接收目标解析与共享下载时间回写异步化为插件自身审计，参考 LocalSend 异步接收行为实现，不伪装为上游新提交；0.6.683 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮临时接收落盘/时间回写/清理异步化为插件自身审计，参考 LocalSend 异步 IO 行为实现，不伪装为上游新提交；0.6.682 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮共享下载接收流式写入/落盘异步化为插件自身审计，参考 LocalSend 异步流式传输行为实现，不伪装为上游新提交；0.6.681 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮接收流式写入/校验异步化为插件自身审计，参考 LocalSend 异步上传行为实现，不伪装为上游新提交；0.6.680 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮上传分片异步读取/取消为插件自身审计，参考 LocalSend 异步上传行为实现，不伪装为上游新提交；0.6.679 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮可读性预检异步化/取消为插件自身审计，参考 LocalSend 异步不阻塞行为实现，不伪装为上游新提交；0.6.678 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮校验和异步计算/取消为插件自身审计，参考 LocalSend 异步计算行为实现，不伪装为上游新提交；0.6.677 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮共享下载扫描异步化/取消为插件自身审计，不伪装为上游新提交；0.6.676 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮扫描异步分片/取消为插件自身审计，参考 LocalSend 异步扫描行为实现，不伪装为上游新提交；0.6.675 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；本轮 HTTP 超时修正为插件自身审计，按 LocalSend 流式上传/连接保活行为实现，不伪装为上游新提交；0.6.674 复核本地 HEAD c9c3e3fc0（包含既有提交 ff2995c9 fix: read file metadata in nanosecs：Rust 侧 FileMetadata::from_path/from_fs_metadata/format_timestamp 使用纳秒级文件系统时间，Dart FileMetadata 保留原始字符串）、远端 main 0ec50e582，无新增提交；0.6.673 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；无新增 LocalSend 参考提交；0.6.672 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；无新增 LocalSend 参考提交；0.6.671 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；无新增 LocalSend 参考提交；0.6.670 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 app/lib/pages/progress_page.dart 与 app/lib/provider/network/send_provider.dart；0.6.669 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 app/lib/widget/dialogs/open_file_dialog.dart 与 receive_controller.dart::onFileUploadResult 的快速保存完成后自动打开提示；0.6.668 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 app/lib/widget/dialogs/cannot_open_file_dialog.dart 与打开文件错误处理缺口；0.6.667 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 app/lib/pages/debug/security_debug_page.dart、verify_page.dart 与设置页入口缺口；0.6.666 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 app/lib/pages/web_share_page.dart（require pin 复选框）、server_provider.dart（setWebPin/restartServerWithWebDownload）与 packages/core/src/http/server/web.rs::prepare_download / v2.rs::prepare_upload 实现独立网页互传 PIN；0.6.665 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；参考既有 file_dto.dart（legacy fileType=\"text\" 解码）与 message_preview.dart（createMessageLabel 256 字节安全截断）；0.6.664 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；0.6.662 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；0.6.661 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，本轮补齐此前文档标注未迁移的官方 Web PWA 清单/Service Worker 安装与离线壳缺口；0.6.660 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，本轮补齐此前文档标注未迁移的浏览器端分片/断点续传缺口；0.6.659 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，本轮参考既有提交 c95a1893（reduce receive history size to 30 items）；0.6.658 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；0.6.657 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；0.6.656 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e582，无新增提交；0.6.655 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增提交；0.6.654 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58 无新增提交；本轮参考既有提交 a6772e7c（feat: PIN on web receive）；443925 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增提交；0.6.652 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增提交；0.6.651 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增提交；0.6.650 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增提交；0.6.649 复核本地 HEAD c9c3e3fc、远端 main 0ec50e58，无新增提交；0.6.648 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增提交；0.6.647 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增提交；0.6.646 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增提交；0.6.645 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增提交；0.6.644 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增提交；0.6.643 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，远端仅 docs 提交；0.6.642 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，远端仅 docs 提交；0.6.641 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，远端仅 docs 提交；0.6.640 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.639 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.638 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.637 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.636 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.635 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.634 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.633 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.632 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.631 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.630 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；参考既有提交 fdec9196（feat: change file size calculation to decimal）；0.6.629 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.628 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.627 复核本地 HEAD c9c3e3fc0、远端 main 0ec50e58，无新增相关提交；0.6.626 复核本地/远端无新增相关提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.625 复核本地/远端无新增相关提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；参考既有提交 2733c962；0.6.624 复核本地/远端无新增相关提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 仅文档改动）；参考既有提交 f39ee29b；0.6.623 复核本地/远端无新增相关提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 仅文档改动）；参考既有提交 c493a4fa；0.6.622 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 e05d12a9、84b17d4b、0b4639ad；0.6.621 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 02e478ec（throttle updates）与 22d6f2b7（50 updates per second）；0.6.620 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 fba682ff（also show add files dialog when selecting device without files）与 6192d439（also show file picker on address, favorite, share via link）；0.6.619 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 8bd9a1d8（detect DNG files as images）与 89881acb（withCount 重命名语义）；0.6.618 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.617 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.616 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.615 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.614 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 07650f46 remainingTime；0.6.613 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 25b3019c visualId；0.6.612 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.611 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 8e999736 / 39584ae2 / c72d1b63；0.6.610 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 1d0f5a1b；0.6.609 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 a075ce9f；0.6.608 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 afd76634；0.6.607 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 58955fd5 与上传 DTO 构造；0.6.606 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 c72d1b63 / adc7e51a / 58955fd5；0.6.605 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 564389bd；0.6.604 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；参考既有提交 1e15f5cd；0.6.603 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.602 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.601 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；迁移既有提交 bbb308ce（keep answering register and finishing scans when events pile up）与 d1075458（keep accepting connections after a failed accept）；0.6.600 复核本地/远端无新增提交（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；复核并迁移既有提交 b13bbeb3（fix: timestamp handling on Android）；0.6.599 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；本轮证书公钥兼容性参考 Syncthing Android customHttpsCert@95c05aa5；0.6.598 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；本轮网卡过滤参考 Syncthing 既有提交 801ef0e22 / b7b494b7c，同时作用于第三方互传组播监听/公告与网络接口预览；0.6.597 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；本轮自定义证书校验参考 Syncthing Android 既有提交 da8016d1；0.6.596 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.595 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.594 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.593 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.592 无新增上游提交（本地参考 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.591 新增上游文档提交 0ec50e58 docs: remove encryption suggestion（仅文档，不迁移）；0.6.590 无新增上游提交（本地参考 HEAD c9c3e3fc0 未变）；0.6.589 无新增上游提交（本地参考 HEAD c9c3e3fc0 未变）；0.6.588 无新增上游提交（本地参考 HEAD c9c3e3fc0 未变）；0.6.587 无新增上游提交（本地参考 HEAD c9c3e3fc0 未变）；0.6.586 参考既有提交 d99988eb（忽略系统/环境代理与重定向）与 612aeef2（按 IP 限制入站连接并设置 TCP keepalive/关闭 Nagle）；本地参考 HEAD c9c3e3fc0 未变；0.6.585 复核本地参考 HEAD c9c3e3fc0 未变；0.6.584 复核本地参考 HEAD c9c3e3fc0 未变；0.6.583 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.582 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.581 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.580 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.579 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.578 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.577 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.576 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.575 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.574 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.573 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.572 复核本地参考 HEAD c9c3e3fc0 与远端 main 0ec50e58 无新提交；0.6.571 远端 main 已 fetch 审计 0ec50e58（docs: remove encryption suggestion，仅文档）无功能可迁移；本地参考 HEAD c9c3e3fc0 未变；0.6.570 无新增上游提交（本地参考 HEAD c9c3e3fc0 未变）；复核既有提交 d73532df（请求体 413 限额思路）并推广到同步服务端；0.6.569 无新增上游提交（本地参考 HEAD c9c3e3fc0 未变）；复核既有提交 d73532df 限额思路并补齐客户端响应边界；0.6.568 参考既有提交 d73532df；",
        newFeatures: "0.6.690 临时接收磁盘空间预检与打开文件存在性检查不再阻塞主线程：私有临时传送、LocalSend v2 prepare/upload、上传进度校验与共享下载全部 await promises.stat/statfs 异步预检（缺失回退同步），共享目录/移动端照旧跳过，空间不足保留 507；打开接收路径前异步检查存在性并保留缺失提示；0.6.689 共享下载响应前校验与打开不再阻塞主线程：源文件可读性校验与打开改用 fs.promises（缺失回退同步），保留多允许根/单文件根/符号链接越界拒绝与 403/404/500 错误语义，流式下载与限速逻辑不变；0.6.688 局域网同步路径边界复核与文件↔目录冲突准备不再阻塞主线程：读取/写入/分片/提交/删除/改名/协作/归档与扫描哈希统一改用 fs.promises 异步守卫与冲突改名，只读父目录异步恢复；符号链接/根边界拒绝、冲突副本命名、断点续传、稀疏零块、fsync 开关、权限/属主/xattrs 语义保持；0.6.687 局域网同步接收大文件时不再因同步写入/fsync/替换/分片提交阻塞主线程：/write 整文件原子写与占用回退、分片提交、/write-bin、上传状态检查、协作文本合并落盘与拉取分片提交全部改用 fs.promises 异步分片检查、写入、fsync、替换、时间回写与旧断点清理；符号链接/根边界拒绝、断点续传、稀疏零块、fsync 开关、权限/属主/xattrs 语义保持；0.6.686 临时接收确认不再因慢速云盘/网络盘或预置占位目录阻塞主线程：接受按钮、键盘确认、消息链接确认与自动接收统一走异步接受，异步创建接收/暂存目录并逐级异步校验根目录边界，预置暂存符号链接/junction 在创建目录前即被拦截，失败异步清理暂存目录；文本消息继续不落盘直接完成，逐文件跳过/重命名、零保留完成与同步回退保持兼容；0.6.685 过期临时产物清理不再因慢速云盘/网络盘或崩溃遗留大量临时目录阻塞事件循环：目录检查、readdir、候选项 stat 与过期递归删除改为异步执行，活跃会话暂存目录继续跳过，新临时产物与普通文件不受影响，同步回退与既有自检保持兼容；0.6.684 临时接收落盘目标解析不再因慢速云盘/网络盘或大量同名冲突阻塞事件循环：父级同名文件改写、同名递增、覆盖策略与根目录边界校验改为异步执行，私有临时传送、LocalSend v2 上传与共享下载三条路径同名冲突改名保持原语义，共享下载纳秒时间改为异步回写，同步回退与既有自检保持兼容；0.6.683 临时接收完成、失败或取消时的空文件创建、目录准备、覆盖落盘、mtime/atime 回写与暂存目录清理不再同步阻塞事件循环：私有临时传送与 LocalSend v2 上传均改为 fs.promises 异步收尾，取消响应等待清理完成，时间戳纳秒保真与同步回退保持兼容；0.6.682 共享下载大文件或慢速链路接收时不再被每片同步写盘、同步清理与同步落盘阻塞事件循环：分片异步入盘并可取消，取消在关闭句柄并删除临时文件后以 AbortError 结束，覆盖落盘失败异步重试，错误与同步回退保持兼容；0.6.681 接收大文件或慢速上传时不再因同步写盘与同步校验阻塞事件循环：整文件与分片流式写入异步执行并具备背压，分片收满后异步分片读取校验 SHA-256，私有临时传送分片异步追加，错误与同步回退保持兼容；0.6.680 临时发送大文件在流式上传、整块上传与设备间分片上传时不再被同步读盘卡住：分片读取异步执行，取消可即时生效且文件句柄始终关闭，跨 4MB 分片与慢速链路界面保持响应；0.6.679 临时发送大量文件前不再阻塞界面：扫描后发起会话前的可读性预检异步执行并显示「正在检查文件可读性 N/M」进度，可随时取消（取消后不建立对端会话），大小变化/不可读仍保留真实错误提示；0.6.678 临时发送开启「发送时生成 SHA-256 校验和」后，大文件校验计算不再长时间阻塞界面：分片读取之间让出事件循环，发送进度持续刷新且可随时取消（中途取消不建立传输会话、文件句柄始终关闭）；0.6.677 共享下载启动扫描大目录不再阻塞：扫描期间显示「已扫描 N 个文件…」并可按「取消扫描」停止，关闭窗口自动取消，取消或失败均保留原有共享下载状态；0.6.676 临时发送与移动端共享目录扫描不再长时间阻塞界面：大目录扫描期间进度持续刷新（每 256 个文件）、可随时取消并在下一时间片立即结束、文件数超限在递归扫描中即时报错；0.6.675 局域网服务长时上传不再被默认 5 分钟整请求总时限中断，保留请求头超时与空闲连接回收；网页互传 HTTPS 旁路同步生效；0.6.674 临时收发纳秒级时间戳保真：发送扫描读取纳秒级 mtime/atime，LocalSend metadata 输出最多 9 位小数的 RFC3339 时间，接收与共享下载解析保留纳秒并优先按纳秒回写文件 mtime/atime，仅一侧时间缺失时保留另一侧纳秒精度；0.6.673 无新增 LocalSend 用户功能；0.6.672 无新增 LocalSend 用户功能；0.6.671 无新增 LocalSend 用户功能；0.6.670 后台发送逐文件状态与失败文件重试：任务记录逐文件 pending/sending/done/skipped/failed、发送百分比与失败原因，失败任务可「重试失败文件 (N)」仅重发失败文件（复用原扫描条目与内存文件，旧任务不再重复触发，保留整批重试），任务卡片展示逐文件列表与汇总；0.6.669 自动接收完成打开文件倒计时弹窗：快速保存/仅自动接收收藏设备/网页互传自动接收全部文件成功后弹出提示，展示文件名、大小与保存路径；桌面可打开文件或打开所在文件夹，打开失败转入无法打开文件弹窗，移动端可查看保存路径；关闭按钮 5 秒倒计时自动关闭，同会话去重且不重复弹窗；0.6.668 无法打开文件提示弹窗：接收历史/详情/发送清单/目录按钮打开失败时展示文件名、完整路径与系统原因（路径缺失单独提示），支持复制路径、打开所在文件夹，接收历史条目可移除本机历史（不删除文件）并刷新/关闭详情；0.6.667 局域网互传证书身份管理弹窗：展示当前 HTTPS 证书身份来源、SHA-256 指纹、主体/签发者/有效期/序列号/公钥算法与 HTTPS 旁路监听状态，查看复制证书/公钥、按需显示或复制私钥，校验并导入自定义证书与未加密私钥（二次确认、重启 HTTPS 旁路、失败自动回滚）以及恢复自动生成身份；0.6.666 网页互传/第三方 v2 独立 PIN（lanTempWebSharePin）：网页互传开启时浏览器网页与 v2 prepare-upload/prepare-download 可设置独立 PIN，留空沿用接收 PIN，附近设备临时接收仍使用接收 PIN；设置页与临时传送对话框支持密码显示/隐藏、生成与保存，二维码自动内嵌当前网页 PIN；0.6.665 LocalSend v2 prepare-upload 兼容旧版枚举 fileType=\"text\" 的单文本消息请求（带 preview 按 16 KiB/NUL/严格 UTF-8 判定内联展示，超限仍人工确认不自动接收），移动端 WebView 不再依赖 Node Buffer 计算预览字节数；发送清单文本消息标签按 UTF-8 前 256 字节截断且不产生半个字符；0.6.664 接收文件名与协议字段支持拒绝或替换 Unicode Cc 控制字符（含 C1 U+0080–009F），共享下载响应头不再携带 C1，临时接收消息中的含 C1 URI 不再成为可点击链接；0.6.662 网页互传支持简体中文/English 双语页面与动态状态，/i18n.json 返回当前语言字典，按 ?lang、Cookie、Accept-Language 协商语言并在页脚提供切换（浏览器语言为英文时自动进入英文页）；0.6.661 网页互传支持 PWA 安装清单、内嵌 192/512 图标与 Service Worker 离线页面壳，浏览器可添加入口并在接收方离线时展示缓存壳或离线提示；0.6.660 网页互传上传页大文件按 8 MiB 分片上传，网络抖动自动从已接收偏移续传，服务端实时更新接收进度并保持跨分片校验；0.6.659 临时接收历史保存上限可配置（默认 500，可调至 30 对齐精简历史上限）；0.6.658 无新增 LocalSend 用户功能；0.6.657 无新增 LocalSend 用户功能；0.6.656 无新增 LocalSend 用户功能；0.6.655 无新增 LocalSend 用户功能；0.6.654 网页互传上传页支持 ?pin= 自动填入，401 时弹窗输入 PIN 后自动重试提交文件清单；450003 无新增 LocalSend 用户功能；0.6.652 无新增 LocalSend 用户功能；0.6.651 无新增 LocalSend 用户功能；0.6.650 无新增 LocalSend 用户功能；0.6.649 无新增 LocalSend 用户功能；0.6.648 无新增 LocalSend 用户功能；0.6.647 无新增 LocalSend 用户功能；0.6.646 无新增 LocalSend 用户功能；0.6.645 无新增 LocalSend 用户功能；0.6.644 无新增 LocalSend 用户功能；0.6.643 无新增 LocalSend 用户功能；0.6.642 无新增 LocalSend 用户功能；0.6.641 无新增 LocalSend 用户功能；0.6.640 无新增 LocalSend 用户功能；0.6.639 无新增 LocalSend 用户功能；0.6.638 无新增 LocalSend 用户功能；0.6.637 无新增 LocalSend 用户功能；0.6.636 无新增 LocalSend 用户功能；0.6.635 无新增 LocalSend 用户功能；0.6.634 无新增 LocalSend 用户功能；0.6.633 无新增 LocalSend 用户功能；0.6.632 无新增 LocalSend 用户功能；0.6.631 无新增 LocalSend 用户功能；0.6.630 局域网同步与临时传送文件大小展示统一十进制单位并共用 formatLanFileSize，覆盖同步面板、状态与历史列表及临时传送对话框（参考既有 fdec9196）；0.6.629 无新增 LocalSend 用户功能；0.6.628 无新增 LocalSend 用户功能；0.6.627 无新增 LocalSend 用户功能；0.6.626 无新增 LocalSend 用户功能；0.6.625 临时传送列表刷新保持滚动位置、不跳回顶部（参考既有 2733c962）；0.6.624 点击收藏先预填编辑弹窗、取消收藏先二次确认（参考既有 f39ee29b）；0.6.623 LocalSend v2 已完成文件幂等重传复用原保存路径（参考既有 c493a4fa）；0.6.622 私有临时传送取消立即中断请求并通知对端清理会话（参考既有 e05d12a9 / 84b17d4b / 0b4639ad）；0.6.621 临时传送发送与共享下载进度 50 次/秒节流、完成帧直通（参考既有 02e478ec / 22d6f2b7）；0.6.620 无已选文件时选设备/地址/收藏/链接分享/发送自动弹出文件选择器（参考既有 fba682ff / 6192d439，复核本地/远端未变）；0.6.619 DNG 图片识别与快捷重命名示例扩展名大小写/隐藏文件前导点一致（参考既有 8bd9a1d8 / 89881acb，复核本地/远端未变）；0.6.618 无新增 LocalSend 特性（复核本地/远端未变）；0.6.617 无新增 LocalSend 特性（复核本地/远端未变）；0.6.616 无新增 LocalSend 特性（复核本地/远端未变）；0.6.615 无新增 LocalSend 特性（复核本地/远端未变）；0.6.614 临时传送超长剩余时间按天/小时/分展示（参考既有 07650f46，复核本地/远端未变）；0.6.613 本机 IPv4 末位互传识别码展示（参考既有 25b3019c visualId，复核本地/远端未变）；0.6.612 无新增 LocalSend 特性（复核本地/远端未变）；0.6.611 临时传送测速 500 KiB 起步阈值与同毫秒保护、待接收行内改名回车提交（参考 8e999736 / 39584ae2 / c72d1b63）；0.6.610 离开发送页/关闭窗口中止设备扫描（参考 1d0f5a1b）；0.6.609 非加密连接不提供身份验证入口（参考 a075ce9f）；0.6.608 自动接收所有设备与仅自动接收收藏设备互斥归一与旧配置兼容（参考 afd76634）；0.6.607 发送端 prepare-upload DTO 文件名 NFC 归一与 1024 截断（buildLocalSendPrepareUploadPayload / normalizeLanTempWireFileName，参考 58955fd5）；0.6.606 接收页快捷键聚焦边界（resolveLanTempReceiveShortcut，参考 c72d1b63）、相对路径绝对路径拒绝（sanitizeLanTempRelPath，参考 adc7e51a）与对外文件名 NFC 归一（normalizeLanTempWireFileName，参考 58955fd5）；0.6.605 远端设备名/发送方文本控制字符清理（sanitizeLanRemoteSingleLineText/sanitizeLanRemoteMultiLineText/normalizeLanRemoteAlias，参考 564389bd）；0.6.604 接收目录实际落盘路径解析（resolveLanTempReceiveActualPath，参考 1e15f5cd）；0.6.603 无新增 LocalSend 可迁移特性（复核本地/远端未变）；0.6.602 对端 /list 清单严格协议边界与扫描错误保护（沿用请求边界加固实践；lanSyncRemoteListStrict0602ForTest 6 项）；0.6.601 公告应答探测有界并发池与队列背压（8 并发 + 64 排队，同设备突发与排队重复合并，队列满 queue-full 快速丢弃不误标不可达/失败通道/设备表，skipDedupe 旁路）及 HTTP/HTTPS 服务端 clientError 畸形请求 400 保持监听与诊断计数（参考 bbb308ce / d1075458；lanTempAnnouncementBackpressure0601ForTest 4 项、lanSyncServerAcceptResilience0601ForTest 桌面 3 项/移动端跳过）；0.6.600 临时收发 modified/accessed 双时间戳保真（参考既有提交 b13bbeb3：严格 RFC3339 解析、发送端与共享下载清单携带 accessed、接收落盘后回写双时间并保留另一时间、移动端共享存储仅 mtime；lanTempFileTimes0600ForTest 自检桌面 14 项/移动端 9 项）；0.6.599 无新增 LocalSend 上游功能（第三方互传自定义 HTTPS 证书公钥类型兼容校验参考 Syncthing Android 95c05aa5：keyType 仅允许 RSA 与 EC P-256/P-384，导入前失败禁用应用，应用/核验/已保存加载同源拒绝并回退旧配置，lanTempCustomCertKeyType0599ForTest 自检）；0.6.598 无新增 LocalSend 上游功能（第三方互传 IPv4/IPv6 组播监听与公告发送跳过点对点/蜂窝/不支持组播网卡，网络接口预览显示忽略原因，lanDiscoveryInterfaceGuard0598ForTest 自检）；0.6.597 无新增 LocalSend 上游功能（第三方互传自定义 HTTPS 证书校验加固与回滚参考 Syncthing Android da8016d1）；0.6.596 无新增 LocalSend 上游功能（第三方互传 v2 上传超时与出站连接生命周期加固参考 Syncthing d71087490 / 05b6704ef 与既有 LocalSend 连接超时口径）；0.6.595 无新增 LocalSend 上游功能（临时接收/共享下载路径安全加固参考自 Syncthing）；0.6.594 无新增临时收发功能（本轮聚焦外部版本命令模板注入防护）；0.6.593 无新增临时收发功能（本轮聚焦共享根监听事件聚合）；0.6.592 无新增临时收发功能（本轮聚焦同步对端列表扫描失败路径保护）；0.6.591 无新增临时收发代码功能（共用同步根边界加固与自检）；0.6.590 无新增临时收发功能（本轮聚焦同步扫描失败路径防误删）；0.6.589 无新增临时收发功能（本轮聚焦同步忽略规则与路径 Unicode 归一匹配）；0.6.588 无新增临时收发功能（本轮聚焦同步同内容捷径快照核验与条目一致性）；0.6.587 无新增临时收发功能（本轮聚焦同步设备隧道写入参数边界）；0.6.586 局域网请求拒绝重定向与入站连接 socket 保活/无延迟（redirect=manual + RedirectError 最终失败不回退，setNoDelay/setKeepAlive 60s；附 lanSyncHardening0586ForTest 自检）；0.6.585 无新增临时收发功能；0.6.584 无新增临时收发功能；0.6.583 无新增临时收发功能（复核无新提交）；0.6.582 无新增临时收发功能（复核无新提交）；0.6.581 收藏/最近设备指纹固定校验（179ac170：全链路透传期望指纹，HTTPS 证书固定、HTTP 声明指纹核对，不一致立即拒绝不回退不计不可达；设备面板快照与附近/离线收藏保留 HTTP 指纹；最近连接重连固定指纹；手动新地址信任首次使用）；0.6.580 公告应答 register 确认与不可达诊断（公告仅诊断不直接入表，回发 register 探测并固定 HTTPS 指纹、v3 回退，成功 [DISCOVER]、未确认不可达 [UNREACHABLE] 且不上架，已确认失败不降级，突发探测合并）；0.6.579 同名文件序号递增去重（withCount/file_saver：已有 (N) 序号替换递增、扩展名大小写与隐藏文件前导点保留，统一用于批次去重、桌面端与移动端共享存储冲突解析）；0.6.578 收藏设备别名自动刷新（RegisterDeviceAction + UpdateFavoriteAction 语义：非自定义收藏别名跟随最新自报名，customAlias 保持，按指纹兼容历史收藏，未收藏不新增、空别名/同名不写入）；0.6.577 分级快速发现（StartSmartScan/StartStagedScan/discover_staged 语义、收藏通道探测与 1 秒宽限期、确认计数跳过 /24 子网、最多 3 网卡）；0.6.576 网页共享下载单文本文件内联文本预览（preview ≤16 KiB、严格 UTF-8、多文件/非文本/超限/含 NUL 省略、网页下载页文本预览框与复制文本）；0.6.575 无新增临时收发功能（复核无新提交）；0.6.574 移动端第三方互传 HTTP 发送与探测（内核代理二进制上传、shared:// 与内存虚拟文件源、prepare-upload/upload/cancel、422 重试、64MB 上限、HTTPS 限制提示）；0.6.573 网页互传上传页逐文件进度百分比与取消上传（中止请求并回发 /v2/cancel 清理暂存）；0.6.572 临时接收与 v2 共享下载写入前磁盘余量保护（256MB 兜底、可配置最小余量取严格、准备阶段 507、上传前复查、失败清理）；0.6.571 无新增功能（远端仅文档提交）；0.6.570 同步服务端入站请求体声明预检/分块 413 不销毁连接、中断收口与 Expect: 100-continue 提前 413；0.6.569 临时传送客户端响应体上限与截断/连接清理；0.6.568 插件私有临时接口 JSON 超限 413 响应与连接保留；",
        newVersion: "0.6.690 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.689 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.688 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.687 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.686 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.685 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.684 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.683 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.682 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.681 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.680 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.679 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.678 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.677 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.676 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.675 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.674 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0 包含既有提交 ff2995c9，远端 main 0ec50e582）；0.6.673 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.672 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.671 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.670 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.669 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.668 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.666 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.665 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.664 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.662 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.661 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.660 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.659 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.658 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.657 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.656 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e582）；0.6.655 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；0.6.654 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；455123 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；0.6.652 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；0.6.651 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；0.6.650 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；0.6.649 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc、远端 main 0ec50e58）；0.6.648 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.647 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.646 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.645 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.644 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.643 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.642 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.641 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.640 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.639 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.638 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.637 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.636 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.635 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.634 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.633 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.632 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.631 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.630 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.629 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.628 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.627 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.626 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.625 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.624 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.623 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58）；0.6.622 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.621 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.620 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.619 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.618 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.617 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.616 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.615 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.614 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.613 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.612 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.611 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.610 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.609 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.608 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.607 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.606 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.605 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.604 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.603 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.602 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.601 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.600 复核本地/远端仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.599 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.598 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.597 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.596 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.595 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.594 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.593 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.592 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0、远端 main 0ec50e58 未变）；0.6.591 拉取 origin/main 至 0ec50e58（本地参考 HEAD 仍 c9c3e3fc0，1.19.2+67）；0.6.590 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.589 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.588 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.587 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.586 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.585 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.584 复核本地仍 1.19.2+67（本地 HEAD c9c3e3fc0 未变）；0.6.583 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.582 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.581 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.580 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.579 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.578 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.577 复核本地仍 1.19.2+67（本地与远端 main 无新提交）；0.6.576 复核本地仍 1.19.2+67（远端 main 0ec50e58 无新提交）；0.6.575 复核本地仍 1.19.2+67（远端 main 0ec50e58 无新提交）；0.6.574 复核本地仍 1.19.2+67（远端 main 0ec50e58 无新提交）；0.6.573 复核本地仍 1.19.2+67（远端 main 仅文档提交 0ec50e58）",
    },
    {
        type: "other",
        sourceId: "timelog-app",
        name: "时间日志（Android）",
        description: "安卓时间管理 App，参考其时间线、周期定义、时间块记录与无间隙流转设计。",
        author: "",
        version: "",
        license: "",
        url: "",
        tags: ["其他参考", "时间管理"],
        feature: "时间管理（日时间线 / 周计划 / 周期计划 / 流转）",
        status: "included",
        note: "0.6.213 已按功能并入规划器时间管理视图。",
    },
];

function text(value: unknown): string {
    return typeof value === "string" ? value.trim() : "";
}

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

/** Date → datetime-local 输入框使用的本地时间 YYYY-MM-DDTHH:mm。 */
export function formatLocalDateTime(date: Date): string {
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

/** 规范化参考完成时间：兼容日期、本地时间、ISO UTC/带时区时间，统一存为本地 YYYY-MM-DDTHH:mm。 */
export function normalizeReferenceDateTime(raw: unknown): string {
    const s = text(raw).slice(0, 80);
    if (!s) return "";
    const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::\d{2})?)?/.exec(s);
    if (m) {
        const y = m[1];
        const mo = pad2(Math.min(12, Math.max(1, Number(m[2]))));
        const d = pad2(Math.min(31, Math.max(1, Number(m[3]))));
        const hh = pad2(Math.min(23, Math.max(0, Number(m[4] ?? 0))));
        const mm = pad2(Math.min(59, Math.max(0, Number(m[5] ?? 0))));
        // 带明确时区（Z / +08:00）的 ISO 时间按本地时区换算后再存。
        if (/(?:[zZ]|[+-]\d{2}:?\d{2})$/.test(s) && /[T ]\d{1,2}:\d{2}/.test(s)) {
            const parsed = new Date(s);
            if (!Number.isNaN(parsed.getTime())) return formatLocalDateTime(parsed);
        }
        return `${y}-${mo}-${d}T${hh}:${mm}`;
    }
    const parsed = new Date(s);
    if (!Number.isNaN(parsed.getTime())) return formatLocalDateTime(parsed);
    return "";
}

/** 参考完成时间的展示格式 YYYY-MM-DD HH:mm。 */
export function formatReferenceDateTime(value: unknown): string {
    const normalized = normalizeReferenceDateTime(value);
    if (!normalized) return text(value);
    return normalized.replace("T", " ");
}

/** 提交 hash 缩略展示（最多 9 位）。 */
export function shortReferenceCommit(value: unknown): string {
    const s = text(value);
    return s.length > 9 ? s.slice(0, 9) : s;
}

/** 判断参考完成之后上游是否有新提交 / 新功能 / 新版本。 */
export function referenceResourceHasUpdates(resource: ReferenceResource): boolean {
    return !!(resource.newCommits.trim() || resource.newFeatures.trim() || resource.newVersion.trim());
}

function localizedText(value: unknown): string {
    if (typeof value === "string") return value.trim();
    if (value && typeof value === "object") {
        const obj = value as Record<string, unknown>;
        return text(obj["zh-CN"] ?? obj.zh_CN ?? obj["zh-CN"] ?? obj.default ?? Object.values(obj)[0]);
    }
    return "";
}

function stringList(value: unknown, max = 30): string[] {
    if (!Array.isArray(value)) return [];
    const seen = new Set<string>();
    const out: string[] = [];
    for (const raw of value) {
        const item = text(raw).replace(/\s+/g, " ").slice(0, 40);
        if (!item) continue;
        const key = item.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(item);
        if (out.length >= max) break;
    }
    return out;
}

/** 把逗号/顿号/分号/换行分隔的输入规范为标签数组。 */
export function parseReferenceTagInput(input: string): string[] {
    return stringList(String(input ?? "").split(/[,，;；\n]/));
}

export function joinFsPath(root: string, ...parts: string[]): string {
    const base = String(root ?? "").trim().replace(/[\\/]+$/, "");
    if (!base) return "";
    const sep = base.includes("\\") ? "\\" : "/";
    const tail = parts
        .map((part) => String(part ?? "").trim().replace(/^[\\/]+|[\\/]+$/g, ""))
        .filter(Boolean)
        .join(sep);
    return tail ? `${base}${sep}${tail}` : base;
}

export function normalizeFsPathForCompare(pathValue: string): string {
    let p = String(pathValue ?? "").trim().replace(/[\\/]+/g, "/");
    if (p.length > 1) p = p.replace(/\/+$/, "");
    return p.toLowerCase();
}

export function defaultSiyuanPluginsRoot(): string {
    try {
        const ws = text((window as any)?.siyuan?.config?.system?.workspaceDir);
        return ws ? joinFsPath(ws, "data", "plugins") : "";
    } catch {
        return "";
    }
}

function toBuiltinSeeds(settings: ReferenceResourceSettings): BuiltinReferenceSeed[] {
    const seeds: BuiltinReferenceSeed[] = [];
    for (const tuple of BUILTIN_OBSIDIAN_SEEDS) {
        const [sourceId, name, description, author, version, license, url, tags, feature] = tuple;
        if (!sourceId) continue;
        const override = BUILTIN_STATUS_OVERRIDES[sourceId] || {};
        seeds.push({
            type: "obsidian",
            sourceId,
            name: name || sourceId,
            description: description || `${name || sourceId} 参考模块`,
            author,
            version,
            license,
            url,
            tags,
            feature,
            status: override.status || "included",
            note: override.note || "",
            taskType: override.taskType,
            completedAt: override.completedAt,
            referencedFeatures: override.referencedFeatures,
            referenceVersion: override.referenceVersion,
            referenceCommit: override.referenceCommit,
            unreferencedFeatures: override.unreferencedFeatures,
            newCommits: override.newCommits,
            newFeatures: override.newFeatures,
            newVersion: override.newVersion,
            syncMode: override.syncMode,
            syncStatus: override.syncStatus,
            syncDiff: override.syncDiff,
            syncCommits: override.syncCommits,
        });
    }
    seeds.push(...BUILTIN_EXTRA_RESOURCES.map((item) => ({...item, tags: [...item.tags]})));
    return seeds;
}

function seedToResource(seed: BuiltinReferenceSeed, settings: ReferenceResourceSettings, now: number): ReferenceResource {
    let localPath = "";
    if (seed.type === "obsidian") {
        localPath = settings.obsidianRoot ? joinFsPath(settings.obsidianRoot, "modules", seed.sourceId) : "";
    } else if (seed.type === "siyuan") {
        localPath = settings.siyuanRoot ? joinFsPath(settings.siyuanRoot, seed.sourceId) : "";
    } else if (seed.sourceId === "obsidian-my-obsidian") {
        localPath = settings.obsidianRoot;
    }
    return {
        id: `${seed.type}:${seed.sourceId}`,
        name: seed.name,
        type: seed.type,
        sourceId: seed.sourceId,
        description: seed.description,
        author: seed.author,
        version: seed.version,
        license: seed.license,
        url: seed.url,
        localPath,
        status: seed.status,
        tags: stringList(seed.tags),
        note: seed.note,
        feature: seed.feature,
        taskType: seed.taskType || "功能迁移",
        completedAt: normalizeReferenceDateTime(seed.completedAt || ""),
        referencedFeatures: seed.referencedFeatures || "",
        referenceVersion: seed.referenceVersion || "",
        referenceCommit: seed.referenceCommit || "",
        unreferencedFeatures: seed.unreferencedFeatures || "",
        newCommits: seed.newCommits || "",
        newFeatures: seed.newFeatures || "",
        newVersion: seed.newVersion || "",
        syncMode: validSyncMode(seed.syncMode, seed.sourceId),
        syncStatus: validSyncStatus(seed.syncStatus, validSyncMode(seed.syncMode, seed.sourceId)),
        syncDiff: seed.syncDiff || "",
        syncCommits: seed.syncCommits || "",
        favorite: false,
        builtin: true,
        createdAt: now,
        updatedAt: now,
    };
}

export function buildBuiltinReferenceResources(settings: ReferenceResourceSettings): ReferenceResource[] {
    const now = Date.now();
    return toBuiltinSeeds(settings).map((seed) => seedToResource(seed, settings, now));
}

/** 恢复内置目录：只补回缺失的内置条目，不覆盖用户已有的修改。 */
export function restoreBuiltinReferenceResources(settings: ReferenceResourceSettings): number {
    const existing = new Set(settings.resources.map((item) => item.id));
    const now = Date.now();
    let added = 0;
    for (const seed of toBuiltinSeeds(settings)) {
        const id = `${seed.type}:${seed.sourceId}`;
        if (existing.has(id)) continue;
        settings.resources.push(seedToResource(seed, settings, now));
        existing.add(id);
        added++;
    }
    return added;
}

function validType(value: unknown): ReferenceResourceType {
    return value === "obsidian" || value === "siyuan" || value === "other" ? value : "other";
}

function validStatus(value: unknown): ReferenceResourceStatus {
    return value === "included" || value === "referenced" || value === "pending" || value === "excluded" ? value : "referenced";
}

function validSyncMode(value: unknown, sourceId = ""): ReferenceSyncMode {
    if (value === "one-way" || value === "bidirectional") return value;
    // 旧数据没有该字段：思源浏览器插件默认按双向同步处理，其余默认单向参考。
    return sourceId === "siyuan-plugin-browser" ? "bidirectional" : "one-way";
}

function validSyncStatus(value: unknown, syncMode: ReferenceSyncMode): ReferenceSyncStatus {
    if (value === "synced" || value === "unsynced") return value;
    return syncMode === "bidirectional" ? "unsynced" : "synced";
}

function sanitizeResource(raw: unknown, index: number, idSeed?: string): ReferenceResource | null {
    if (!raw || typeof raw !== "object") return null;
    const obj = raw as Record<string, unknown>;
    const type = validType(obj.type);
    const sourceId = text(obj.sourceId).slice(0, 160);
    let id = text(obj.id).slice(0, 200);
    if (!id) {
        const seed = sourceId || `item-${index}`;
        id = idSeed ? `${idSeed}${seed}` : `${type}:${seed}`;
    }
    const name = text(obj.name).slice(0, 160) || sourceId || "未命名参考资源";
    const now = Date.now();
    const createdAt = typeof obj.createdAt === "number" && Number.isFinite(obj.createdAt) ? obj.createdAt : now;
    const updatedAt = typeof obj.updatedAt === "number" && Number.isFinite(obj.updatedAt) ? obj.updatedAt : createdAt;
    const syncMode = validSyncMode(obj.syncMode, sourceId);
    const isBrowserResource = sourceId === "siyuan-plugin-browser";
    return {
        id,
        name,
        type,
        sourceId,
        description: text(obj.description).slice(0, 3000),
        author: text(obj.author).slice(0, 160),
        version: text(obj.version).slice(0, 80),
        license: text(obj.license).slice(0, 160),
        url: text(obj.url).slice(0, 1000),
        localPath: text(obj.localPath).slice(0, 1000),
        status: validStatus(obj.status),
        tags: stringList(obj.tags),
        note: typeof obj.note === "string" ? obj.note.slice(0, 4000) : "",
        feature: text(obj.feature).slice(0, 240),
        taskType:
            typeof obj.taskType === "string"
                ? text(obj.taskType).slice(0, 80)
                : typeof obj.task_type === "string"
                  ? text(obj.task_type).slice(0, 80)
                  : "功能迁移",
        completedAt: normalizeReferenceDateTime(obj.completedAt ?? obj.completed_at ?? obj.completedTime),
        referencedFeatures:
            typeof obj.referencedFeatures === "string"
                ? obj.referencedFeatures.slice(0, 4000)
                : Array.isArray(obj.referencedFeatures)
                  ? stringList(obj.referencedFeatures, 200).join("\n")
                  : "",
        referenceVersion: text(obj.referenceVersion ?? obj.reference_version).slice(0, 80),
        referenceCommit: text(obj.referenceCommit ?? obj.reference_commit ?? obj.commit).slice(0, 80),
        unreferencedFeatures:
            typeof obj.unreferencedFeatures === "string"
                ? obj.unreferencedFeatures.slice(0, 4000)
                : Array.isArray(obj.unreferencedFeatures)
                  ? stringList(obj.unreferencedFeatures, 200).join("\n")
                  : "",
        newCommits:
            typeof obj.newCommits === "string"
                ? obj.newCommits.slice(0, 12000)
                : Array.isArray(obj.newCommits)
                  ? stringList(obj.newCommits, 300).join("\n")
                  : "",
        newFeatures:
            typeof obj.newFeatures === "string"
                ? obj.newFeatures.slice(0, 6000)
                : Array.isArray(obj.newFeatures)
                  ? stringList(obj.newFeatures, 200).join("\n")
                  : "",
        newVersion: text(obj.newVersion ?? obj.new_version).slice(0, 80),
        syncMode,
        syncStatus: validSyncStatus(obj.syncStatus, syncMode),
        syncDiff:
            typeof obj.syncDiff === "string"
                ? obj.syncDiff.slice(0, 8000)
                : isBrowserResource
                  ? BROWSER_SYNC_DIFF
                  : "",
        syncCommits:
            typeof obj.syncCommits === "string"
                ? obj.syncCommits.slice(0, 6000)
                : isBrowserResource
                  ? BROWSER_SYNC_COMMITS
                  : "",
        favorite: obj.favorite === true,
        builtin: obj.builtin === true,
        createdAt,
        updatedAt,
    };
}

export function sanitizeReferenceResourceSettings(raw: unknown): ReferenceResourceSettings {
    const obj = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
    const resources: ReferenceResource[] = [];
    const seenIds = new Set<string>();
    const list = Array.isArray(obj.resources) ? obj.resources : [];
    for (let i = 0; i < list.length && resources.length < 3000; i++) {
        const item = sanitizeResource(list[i], i);
        if (!item) continue;
        let id = item.id;
        let n = 2;
        while (seenIds.has(id)) {
            id = `${item.id}-${n++}`;
        }
        item.id = id;
        seenIds.add(id);
        resources.push(item);
    }
    const obsidianRoot =
        typeof obj.obsidianRoot === "string" ? obj.obsidianRoot.trim() : DEFAULT_OBSIDIAN_REFERENCE_ROOT;
    const siyuanRoot = typeof obj.siyuanRoot === "string" ? obj.siyuanRoot.trim() : defaultSiyuanPluginsRoot();
    return {
        version: 1,
        seeded: obj.seeded === true,
        resources,
        obsidianRoot,
        siyuanRoot,
        showDescriptions: obj.showDescriptions !== false,
        defaultStatus: validStatus(obj.defaultStatus ?? "referenced"),
    };
}

export function defaultReferenceResourceSettings(): ReferenceResourceSettings {
    return {
        version: 1,
        seeded: false,
        resources: [],
        obsidianRoot: DEFAULT_OBSIDIAN_REFERENCE_ROOT,
        siyuanRoot: defaultSiyuanPluginsRoot(),
        showDescriptions: true,
        defaultStatus: "referenced",
    };
}

/** 初始化时补种内置目录；返回是否发生了种子写入。 */
export function ensureBuiltinReferenceResources(settings: ReferenceResourceSettings): boolean {
    if (settings.seeded) return false;
    if (!settings.resources.length) {
        settings.resources.push(...buildBuiltinReferenceResources(settings));
    }
    settings.seeded = true;
    return true;
}

function generateCustomId(settings: ReferenceResourceSettings, type: ReferenceResourceType, sourceId = ""): string {
    const existing = new Set(settings.resources.map((item) => item.id));
    const baseSource = sourceId || `custom-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`;
    let id = `${type}:${baseSource}`;
    let n = 2;
    while (existing.has(id)) id = `${type}:${baseSource}-${n++}`;
    return id;
}

export function createReferenceResource(settings: ReferenceResourceSettings, type: ReferenceResourceType = "other"): ReferenceResource {
    const now = Date.now();
    const id = generateCustomId(settings, type);
    const resource: ReferenceResource = {
        id,
        name: "新参考资源",
        type,
        sourceId: "",
        description: "",
        author: "",
        version: "",
        license: "",
        url: "",
        localPath: "",
        status: "pending",
        tags: ["自定义"],
        note: "",
        feature: "",
        taskType: "功能迁移",
        completedAt: "",
        referencedFeatures: "",
        referenceVersion: "",
        referenceCommit: "",
        unreferencedFeatures: "",
        newCommits: "",
        newFeatures: "",
        newVersion: "",
        syncMode: "one-way",
        syncStatus: "synced",
        syncDiff: "",
        syncCommits: "",
        favorite: false,
        builtin: false,
        createdAt: now,
        updatedAt: now,
    };
    settings.resources.push(resource);
    return resource;
}

export function referenceResourceMatches(resource: ReferenceResource, filter: ReferenceResourceFilter): boolean {
    if (filter.type !== "all" && resource.type !== filter.type) return false;
    if (filter.status !== "all" && resource.status !== filter.status) return false;
    if (filter.favoritesOnly && !resource.favorite) return false;
    if (filter.tag !== null && !resource.tags.some((tag) => tag === filter.tag)) return false;
    if (filter.taskType !== null && resource.taskType !== filter.taskType) return false;
    const q = filter.query.trim().toLowerCase();
    if (!q) return true;
    const haystack = [
        resource.name,
        resource.sourceId,
        REFERENCE_TYPE_LABELS[resource.type],
        REFERENCE_STATUS_LABELS[resource.status],
        resource.description,
        resource.author,
        resource.version,
        resource.license,
        resource.url,
        resource.localPath,
        resource.feature,
        resource.note,
        resource.taskType,
        resource.completedAt,
        formatReferenceDateTime(resource.completedAt),
        resource.referencedFeatures,
        resource.referenceVersion,
        resource.referenceCommit,
        resource.unreferencedFeatures,
        resource.newCommits,
        resource.newFeatures,
        resource.newVersion,
        REFERENCE_SYNC_MODE_LABELS[resource.syncMode],
        resource.syncMode === "bidirectional" ? REFERENCE_SYNC_STATUS_LABELS[resource.syncStatus] : "",
        resource.syncDiff,
        resource.syncCommits,
        resource.tags.join(" "),
    ]
        .join("\n")
        .toLowerCase();
    return haystack.includes(q);
}

const STATUS_SORT_WEIGHT: Record<ReferenceResourceStatus, number> = {
    included: 0,
    referenced: 1,
    pending: 2,
    excluded: 3,
};

export function sortReferenceResources(resources: ReferenceResource[]): ReferenceResource[] {
    return [...resources].sort((a, b) => {
        if (a.favorite !== b.favorite) return a.favorite ? -1 : 1;
        if (a.status !== b.status) return STATUS_SORT_WEIGHT[a.status] - STATUS_SORT_WEIGHT[b.status];
        return a.name.localeCompare(b.name, "zh-CN");
    });
}

export function filterReferenceResources(
    resources: ReferenceResource[],
    filter: ReferenceResourceFilter,
): ReferenceResource[] {
    return sortReferenceResources(resources.filter((item) => referenceResourceMatches(item, filter)));
}

export function countReferenceByStatus(resources: ReferenceResource[]): Record<ReferenceResourceStatus, number> {
    const counts: Record<ReferenceResourceStatus, number> = {included: 0, referenced: 0, pending: 0, excluded: 0};
    for (const item of resources) counts[item.status]++;
    return counts;
}

export function countReferenceByType(resources: ReferenceResource[]): Record<ReferenceResourceType, number> {
    const counts: Record<ReferenceResourceType, number> = {obsidian: 0, siyuan: 0, other: 0};
    for (const item of resources) counts[item.type]++;
    return counts;
}

export function countReferenceByTag(resources: ReferenceResource[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const item of resources) {
        for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
    return counts;
}

export function allReferenceTags(resources: ReferenceResource[]): string[] {
    const counts = countReferenceByTag(resources);
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
        .map(([tag]) => tag);
}

export function countReferenceByTaskType(resources: ReferenceResource[]): Map<string, number> {
    const counts = new Map<string, number>();
    for (const item of resources) {
        const key = item.taskType || "未分类";
        counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    return counts;
}

export function allReferenceTaskTypes(resources: ReferenceResource[]): string[] {
    const counts = countReferenceByTaskType(resources);
    return [...counts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "zh-CN"))
        .map(([taskType]) => taskType);
}

export function updateReferenceResourceTags(resource: ReferenceResource, rawInput: string): void {
    resource.tags = parseReferenceTagInput(rawInput);
}

// === 本地文件系统扫描（仅桌面端 Node 可用） ===

function fsRequire(): {fs: any; path: any} | null {
    if (!isNodeModulesAvailable()) return null;
    try {
        const req = getNativeRequire()!;
        return {fs: req("fs"), path: req("path")};
    } catch {
        return null;
    }
}

export function isLocalPathAvailable(pathValue: string): boolean {
    const p = String(pathValue ?? "").trim();
    if (!p) return false;
    const nat = fsRequire();
    if (!nat) return false;
    try {
        return nat.fs.existsSync(p);
    } catch {
        return false;
    }
}

function readJsonFile(fs: any, file: string): any {
    try {
        if (!fs.existsSync(file)) return null;
        return JSON.parse(fs.readFileSync(file, "utf8"));
    } catch {
        return null;
    }
}

function humanizeModuleName(raw: string): string {
    return String(raw || "")
        .split(/[-_]+/)
        .filter(Boolean)
        .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
        .join(" ");
}

function stripUrl(value: unknown): string {
    let url = text(value);
    if (!url) return "";
    url = url.replace(/^git\+/, "").replace(/\.git$/i, "");
    return url;
}

function firstNonEmpty(...values: unknown[]): string {
    for (const value of values) {
        const s = text(value);
        if (s) return s;
    }
    return "";
}

function detectLicense(fs: any, pathMod: any, dir: string, pkgLicense: unknown): string {
    const fromPkg = text(pkgLicense);
    if (fromPkg) return fromPkg;
    for (const name of ["LICENSE", "LICENSE.md", "LICENSE.txt", "NOTICE.md", "NOTICE"]) {
        try {
            const file = pathMod.join(dir, name);
            if (!fs.existsSync(file)) continue;
            const content = String(fs.readFileSync(file, "utf8")).slice(0, 4000);
            if (/GNU AFFERO GENERAL PUBLIC LICENSE|AGPL/i.test(content)) return "AGPL-3.0";
            if (/GNU GENERAL PUBLIC LICENSE/i.test(content)) return /Version 3/i.test(content) ? "GPL-3.0" : "GPL";
            if (/MIT License|Permission is hereby granted, free of charge/i.test(content)) return "MIT";
            if (/Apache License/i.test(content)) return "Apache-2.0";
            if (/Mozilla Public License/i.test(content)) return "MPL-2.0";
            if (/This is free and unencumbered software released into the public domain/i.test(content)) return "Unlicense";
        } catch {
            // 忽略单个文件读取错误
        }
    }
    return "";
}

function readReadmeSummary(fs: any, pathMod: any, dir: string): string {
    for (const name of ["README.md", "README.zh-CN.md", "README.zh_CN.md", "README.txt"]) {
        try {
            const file = pathMod.join(dir, name);
            if (!fs.existsSync(file)) continue;
            const lines = String(fs.readFileSync(file, "utf8")).slice(0, 12000).split(/\r?\n/);
            let inCode = false;
            for (const rawLine of lines) {
                const line = rawLine.trim();
                if (line.startsWith("```")) {
                    inCode = !inCode;
                    continue;
                }
                if (inCode || !line) continue;
                if (/^#{1,6}\s/.test(line) || /^[![<>|]/.test(line) || /^---/.test(line)) continue;
                if (/^[-*]\s+\[!/.test(line)) continue;
                const clean = line
                    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
                    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
                    .replace(/[*_`~]/g, "")
                    .trim();
                if (clean.length >= 8) return clean.slice(0, 300);
            }
        } catch {
            // 忽略
        }
    }
    return "";
}

interface ScanObsidianEntryOptions {
    moduleMode: boolean;
    sourceId?: string;
}

function scanObsidianEntry(fs: any, pathMod: any, dir: string, opts: ScanObsidianEntryOptions): ScannedReferenceResource | null {
    try {
        if (!fs.statSync(dir).isDirectory()) return null;
    } catch {
        return null;
    }
    const manifest = readJsonFile(fs, pathMod.join(dir, "manifest.json")) || {};
    const pkg = readJsonFile(fs, pathMod.join(dir, "package.json")) || {};
    const folderName = pathMod.basename(dir);
    const sourceId = text(opts.sourceId) || (opts.moduleMode ? folderName : firstNonEmpty(manifest.id, pkg.name, folderName));
    const manifestName = firstNonEmpty(manifest.name, localizedText(pkg.displayName));
    const name = manifestName || humanizeModuleName(sourceId || folderName) || folderName;
    const description =
        firstNonEmpty(manifest.description, localizedText(pkg.description)) || readReadmeSummary(fs, pathMod, dir);
    const author =
        firstNonEmpty(
            typeof manifest.author === "string" ? manifest.author : manifest.author?.name,
            typeof pkg.author === "string" ? pkg.author : pkg.author?.name,
        );
    const version = firstNonEmpty(manifest.version, pkg.version);
    const license = detectLicense(fs, pathMod, dir, pkg.license);
    const repoRaw = pkg.repository?.url || pkg.repository || manifest.repository?.url || manifest.repository;
    const url = stripUrl(firstNonEmpty(repoRaw, pkg.homepage, manifest.homepage, manifest.authorUrl));
    return {
        type: "obsidian",
        sourceId,
        name,
        description,
        author,
        version,
        license,
        url,
        localPath: dir,
        tags: ["Obsidian 插件"],
    };
}

function listSubdirs(fs: any, pathMod: any, dir: string): string[] {
    try {
        return fs
            .readdirSync(dir, {withFileTypes: true})
            .filter((entry: any) => entry && entry.isDirectory())
            .map((entry: any) => pathMod.join(dir, String(entry.name)))
            .sort((a: string, b: string) => a.localeCompare(b));
    } catch {
        return [];
    }
}

export function scanObsidianReferenceRoot(rootInput: string): ScannedReferenceResource[] {
    const nat = fsRequire();
    if (!nat) throw new Error("当前环境不支持读取本地目录（Node 集成不可用）");
    const {fs, path: pathMod} = nat;
    const rawRoot = text(rootInput);
    if (!rawRoot) throw new Error("请先填写 Obsidian 参考库目录");
    const root = pathMod.resolve(rawRoot);
    if (!fs.existsSync(root)) throw new Error(`Obsidian 参考库目录不存在：${root}`);
    const out: ScannedReferenceResource[] = [];
    const seen = new Set<string>();
    const addModuleDir = (dir: string): void => {
        const item = scanObsidianEntry(fs, pathMod, dir, {moduleMode: true, sourceId: pathMod.basename(dir)});
        if (!item) return;
        const key = `${item.sourceId}|${normalizeFsPathForCompare(item.localPath)}`;
        if (seen.has(key)) return;
        seen.add(key);
        out.push(item);
    };
    const addModulesDir = (modulesDir: string): void => {
        for (const dir of listSubdirs(fs, pathMod, modulesDir)) addModuleDir(dir);
    };
    const directModules = pathMod.join(root, "modules");
    if (fs.existsSync(directModules)) {
        addModulesDir(directModules);
    } else if (fs.existsSync(pathMod.join(root, "obsidian-my-obsidian", "modules"))) {
        addModulesDir(pathMod.join(root, "obsidian-my-obsidian", "modules"));
    } else {
        const children = listSubdirs(fs, pathMod, root);
        let found = 0;
        for (const child of children) {
            const childModules = pathMod.join(child, "modules");
            if (fs.existsSync(childModules)) {
                addModulesDir(childModules);
                found++;
                continue;
            }
            if (fs.existsSync(pathMod.join(child, "manifest.json")) || fs.existsSync(pathMod.join(child, "package.json"))) {
                const item = scanObsidianEntry(fs, pathMod, child, {moduleMode: false});
                if (item) {
                    out.push(item);
                    found++;
                }
            }
        }
        if (!found && (fs.existsSync(pathMod.join(root, "manifest.json")) || fs.existsSync(pathMod.join(root, "package.json")))) {
            const item = scanObsidianEntry(fs, pathMod, root, {moduleMode: false});
            if (item) out.push(item);
        }
    }
    return out;
}

export function scanSiyuanPluginRoot(rootInput: string): ScannedReferenceResource[] {
    const nat = fsRequire();
    if (!nat) throw new Error("当前环境不支持读取本地目录（Node 集成不可用）");
    const {fs, path: pathMod} = nat;
    const rawRoot = text(rootInput);
    if (!rawRoot) throw new Error("请先填写思源插件目录");
    let root = pathMod.resolve(rawRoot);
    if (!fs.existsSync(root)) throw new Error(`思源插件目录不存在：${root}`);
    const nestedPlugins = pathMod.join(root, "data", "plugins");
    if (fs.existsSync(nestedPlugins) && !fs.existsSync(pathMod.join(root, "plugin.json"))) {
        const hasPluginChild = listSubdirs(fs, pathMod, root).some((dir: string) =>
            fs.existsSync(pathMod.join(dir, "plugin.json")),
        );
        if (!hasPluginChild) root = nestedPlugins;
    }
    const out: ScannedReferenceResource[] = [];
    for (const dir of listSubdirs(fs, pathMod, root)) {
        const pluginFile = pathMod.join(dir, "plugin.json");
        if (!fs.existsSync(pluginFile)) continue;
        let info: any = {};
        try {
            info = JSON.parse(fs.readFileSync(pluginFile, "utf8")) || {};
        } catch {
            continue;
        }
        const sourceId = firstNonEmpty(info.name, pathMod.basename(dir));
        if (!sourceId || sourceId === "siyuan-virtual-tree") continue;
        const name = firstNonEmpty(localizedText(info.displayName), sourceId);
        const description = localizedText(info.description);
        const author = text(info.author);
        const version = text(info.version);
        const license = detectLicense(fs, pathMod, dir, info.license);
        const url = stripUrl(firstNonEmpty(info.url, info.repoURL, info.homepage));
        out.push({
            type: "siyuan",
            sourceId,
            name,
            description,
            author,
            version,
            license,
            url,
            localPath: dir,
            tags: ["思源插件"],
        });
    }
    return out;
}

export function scanReferenceResources(
    kind: "obsidian" | "siyuan",
    rootInput: string,
): ScannedReferenceResource[] {
    return kind === "obsidian" ? scanObsidianReferenceRoot(rootInput) : scanSiyuanPluginRoot(rootInput);
}

function scannedToResource(
    scan: ScannedReferenceResource,
    settings: ReferenceResourceSettings,
    now: number,
): ReferenceResource {
    let id = `${scan.type}:${scan.sourceId || scan.localPath || now}`;
    const existing = new Set(settings.resources.map((item) => item.id));
    let n = 2;
    while (existing.has(id)) id = `${scan.type}:${scan.sourceId || scan.localPath}-${n++}`;
    return {
        id,
        name: scan.name || scan.sourceId || "未命名参考资源",
        type: scan.type,
        sourceId: scan.sourceId,
        description: scan.description,
        author: scan.author,
        version: scan.version,
        license: scan.license,
        url: scan.url,
        localPath: scan.localPath,
        status: settings.defaultStatus,
        tags: stringList(scan.tags),
        note: "",
        feature: "",
        taskType: "功能迁移",
        completedAt: "",
        referencedFeatures: "",
        referenceVersion: "",
        referenceCommit: "",
        unreferencedFeatures: "",
        newCommits: "",
        newFeatures: "",
        newVersion: "",
        syncMode: "one-way",
        syncStatus: "synced",
        syncDiff: "",
        syncCommits: "",
        favorite: false,
        builtin: false,
        createdAt: now,
        updatedAt: now,
    };
}

/** 扫描结果合并进现有资源：保留用户的 status / tags / note / favorite / feature 与全部参考档案字段。 */
export function mergeScannedReferenceResources(
    settings: ReferenceResourceSettings,
    scanned: ScannedReferenceResource[],
): MergeScanResult {
    const result: MergeScanResult = {added: 0, updated: 0, unchanged: 0};
    const now = Date.now();
    for (const scan of scanned) {
        const scanPath = normalizeFsPathForCompare(scan.localPath);
        let existing = settings.resources.find(
            (item) => item.type === scan.type && scan.sourceId && item.sourceId === scan.sourceId,
        );
        if (!existing && scanPath) {
            existing = settings.resources.find(
                (item) => item.type === scan.type && item.localPath && normalizeFsPathForCompare(item.localPath) === scanPath,
            );
        }
        if (!existing) {
            settings.resources.push(scannedToResource(scan, settings, now));
            result.added++;
            continue;
        }
        let changed = false;
        const fillEmpty = (field: "name" | "description" | "author" | "license" | "url", value: string): void => {
            if (value && !existing![field]) {
                existing![field] = value;
                changed = true;
            }
        };
        if (scan.name && (!existing.name || existing.name === "新参考资源")) {
            existing.name = scan.name;
            changed = true;
        }
        fillEmpty("description", scan.description);
        fillEmpty("author", scan.author);
        fillEmpty("license", scan.license);
        fillEmpty("url", scan.url);
        if (scan.sourceId && !existing.sourceId) {
            existing.sourceId = scan.sourceId;
            changed = true;
        }
        if (scan.version && existing.version !== scan.version) {
            existing.version = scan.version;
            changed = true;
            // 已记录参考版本时，扫描发现上游版本变化即同步「参考之后的新版本」。
            if (existing.referenceVersion && scan.version !== existing.referenceVersion) {
                if (existing.newVersion !== scan.version) {
                    existing.newVersion = scan.version;
                    changed = true;
                }
            }
        }
        if (scan.localPath && existing.localPath !== scan.localPath) {
            existing.localPath = scan.localPath;
            changed = true;
        }
        if (changed) {
            existing.updatedAt = now;
            result.updated++;
        } else {
            result.unchanged++;
        }
    }
    return result;
}

export function exportReferenceResources(settings: ReferenceResourceSettings): string {
    return JSON.stringify(
        {
            version: 2,
            exportedAt: new Date().toISOString(),
            obsidianRoot: settings.obsidianRoot,
            siyuanRoot: settings.siyuanRoot,
            resources: settings.resources,
        },
        null,
        2,
    );
}

/** 按 id 合并导入（同 id 覆盖，新 id 追加）。 */
export function importReferenceResources(
    settings: ReferenceResourceSettings,
    raw: unknown,
): ImportReferenceResult {
    let source: unknown = raw;
    if (typeof raw === "string") {
        try {
            source = JSON.parse(raw);
        } catch {
            throw new Error("导入内容不是合法的 JSON");
        }
    }
    let items: unknown[] = [];
    if (Array.isArray(source)) {
        items = source;
    } else if (source && typeof source === "object") {
        const obj = source as Record<string, unknown>;
        if (Array.isArray(obj.resources)) items = obj.resources;
    }
    if (!items.length) throw new Error("导入内容里没有 resources 数组");
    const result: ImportReferenceResult = {added: 0, updated: 0};
    const now = Date.now();
    for (let i = 0; i < items.length && result.added + result.updated < 3000; i++) {
        const item = sanitizeResource(items[i], i);
        if (!item) continue;
        item.updatedAt = now;
        const idx = settings.resources.findIndex((row) => row.id === item.id);
        if (idx >= 0) {
            settings.resources[idx] = item;
            result.updated++;
        } else {
            if (settings.resources.some((row) => row.id === item.id)) continue;
            settings.resources.push(item);
            result.added++;
        }
    }
    return result;
}

/** 更新单条资源并自动刷新 updatedAt。 */
export function patchReferenceResource(
    resource: ReferenceResource,
    patch: Partial<Omit<ReferenceResource, "id" | "createdAt">>,
): void {
    Object.assign(resource, patch);
    resource.updatedAt = Date.now();
}

// === 上游 Git 基线、参考后新提交与新版本检测（仅桌面端 Node + 本地参考源码可用） ===

export interface ReferenceUpstreamSnapshot {
    repoRoot: string;
    relativePath: string;
    commit: string;
    version: string;
    tag: string;
}

export interface ReferenceUpstreamUpdate {
    ok: boolean;
    message: string;
    snapshot: ReferenceUpstreamSnapshot | null;
    baselineCommit: string;
    baselineVersion: string;
    baselineSource: "commit" | "completedAt" | "none";
    currentVersion: string;
    newCommits: string;
    newFeatures: string;
    newVersion: string;
    commitCount: number;
}

export interface ReferenceUpstreamBatchResult {
    checked: number;
    updated: number;
    failed: number;
    withUpdates: number;
}

function readLocalReferenceVersion(dir: string): string {
    const nat = fsRequire();
    if (!nat) return "";
    for (const name of ["manifest.json", "package.json", "plugin.json"]) {
        const json = readJsonFile(nat.fs, nat.path.join(dir, name));
        const version = text(json?.version).slice(0, 80);
        if (version) return version;
    }
    return "";
}

async function readReferenceGitSnapshot(localPath: string): Promise<ReferenceUpstreamSnapshot | null> {
    const dir = text(localPath);
    if (!dir || !isLocalPathAvailable(dir)) return null;
    let repoRoot = "";
    let relativePath = "";
    let commit = "";
    let tag = "";
    try {
        repoRoot = text(await gitLocalRead(dir, ["rev-parse", "--show-toplevel"])).trim();
    } catch {
        repoRoot = "";
    }
    if (repoRoot) {
        try {
            relativePath = text(await gitLocalRead(dir, ["rev-parse", "--show-prefix"]))
                .trim()
                .replace(/\\/g, "/")
                .replace(/\/+$/, "");
        } catch {
            relativePath = "";
        }
        try {
            commit = text(await gitLocalRead(dir, ["rev-parse", "--short=9", "HEAD"])).trim();
        } catch {
            commit = "";
        }
        try {
            tag = text(await gitLocalRead(dir, ["describe", "--tags", "--abbrev=0"])).trim();
        } catch {
            tag = "";
        }
    }
    const version = readLocalReferenceVersion(dir);
    if (!repoRoot && !version) return null;
    return {repoRoot, relativePath, commit, version, tag};
}

function cleanReferenceCommitValue(value: unknown): string {
    return text(value).replace(/^["'`]+|["'`]+$/g, "").slice(0, 80);
}

/** 读取参考源当前上游版本和提交，用于「记录上游基线」。 */
export async function readReferenceUpstreamBaseline(
    localPath: string,
): Promise<{commit: string; version: string; tag: string} | null> {
    const snapshot = await readReferenceGitSnapshot(localPath);
    if (!snapshot) return null;
    return {
        commit: snapshot.commit,
        version: snapshot.version || snapshot.tag,
        tag: snapshot.tag,
    };
}

async function readVersionAtGitCommit(
    repoRoot: string,
    commit: string,
    relativePath: string,
): Promise<string> {
    const base = relativePath ? `${relativePath.replace(/\/+$/, "")}/` : "";
    for (const name of ["manifest.json", "package.json", "plugin.json"]) {
        try {
            const raw = await gitLocalRead(repoRoot, ["show", `${commit}:${base}${name}`]);
            const json = JSON.parse(raw);
            const version = text(json?.version).slice(0, 80);
            if (version) return version;
        } catch {
            // 该提交下没有此文件，继续尝试下一个版本清单
        }
    }
    return "";
}

async function collectPostBaselineTags(
    repoRoot: string,
    baselineCommit: string,
    baselineIso: string,
): Promise<string[]> {
    const tags: string[] = [];
    const seen = new Set<string>();
    const add = (value: string): void => {
        const tag = value.trim();
        if (!tag || seen.has(tag)) return;
        seen.add(tag);
        tags.push(tag);
    };
    if (baselineCommit) {
        try {
            const raw = await gitLocalRead(repoRoot, [
                "log",
                `${baselineCommit}..HEAD`,
                "--simplify-by-decoration",
                "--decorate=short",
                "--pretty=format:%D",
                "-n",
                "120",
            ]);
            for (const line of raw.split("\n")) {
                const matches = line.matchAll(/tag:\s*([^,\)]+)/g);
                for (const m of matches) add(m[1] || "");
            }
        } catch {
            // 忽略标签读取失败
        }
        return tags;
    }
    if (baselineIso) {
        const cutoff = new Date(baselineIso).getTime();
        if (Number.isFinite(cutoff)) {
            try {
                const raw = await gitLocalRead(repoRoot, [
                    "for-each-ref",
                    "--sort=-creatordate",
                    "--format=%(refname:short)%09%(creatordate:iso8601)",
                    "refs/tags",
                ]);
                for (const line of raw.split("\n")) {
                    const [tag, dateRaw] = line.split("\t");
                    const time = new Date(dateRaw || "").getTime();
                    if (tag && Number.isFinite(time) && time > cutoff) add(tag);
                }
            } catch {
                // 忽略标签读取失败
            }
        }
    }
    return tags;
}

function extractNewFeaturesFromSubjects(subjects: string[]): string[] {
    const out: string[] = [];
    const seen = new Set<string>();
    const nonFeature = /^(fix|bugfix|docs?|chore|refactor|test|tests|style|ci|build|revert|修复|文档|重构|测试|样式|杂项)(\([^)]*\))?!?[:：]\s*/i;
    const featureHead = /^(feat|feature|add|support|introduce|implement|新增|增加|支持|实现|添加)(\([^)]*\))?!?[:：]?\s*/i;
    for (const raw of subjects) {
        const subject = raw.trim();
        if (!subject || nonFeature.test(subject)) continue;
        const isFeature =
            /^(feat|feature|add|support|introduce|implement)(\([^)]*\))?!?[:：]\s*/i.test(subject) ||
            /(新增|增加|支持|实现|添加|新功能|feat|feature|add support|introduce)/i.test(subject);
        if (!isFeature) continue;
        const cleaned = subject.replace(featureHead, "").trim() || subject;
        const key = cleaned.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(cleaned.slice(0, 180));
        if (out.length >= 30) break;
    }
    return out;
}

interface ParsedGitCommitLine {
    short: string;
    date: string;
    subject: string;
}

function parseGitLogCommitLines(raw: string): ParsedGitCommitLine[] {
    const out: ParsedGitCommitLine[] = [];
    for (const line of raw.split(/\r?\n/)) {
        if (!line.trim()) continue;
        const parts = line.split("\t");
        if (parts.length < 3) continue;
        const short = text(parts[0]);
        const date = text(parts[1]).slice(0, 10);
        const subject = parts.slice(2).join("\t").trim();
        if (!short) continue;
        out.push({short, date, subject});
    }
    return out;
}

/** 对照参考提交 / 完成时间，检测上游在参考之后的新提交、新功能与新版本（不修改资源）。 */
export async function inspectReferenceUpstream(resource: ReferenceResource): Promise<ReferenceUpstreamUpdate> {
    const empty: ReferenceUpstreamUpdate = {
        ok: false,
        message: "该资源没有可用的本地参考目录",
        snapshot: null,
        baselineCommit: "",
        baselineVersion: "",
        baselineSource: "none",
        currentVersion: "",
        newCommits: "",
        newFeatures: "",
        newVersion: "",
        commitCount: 0,
    };
    const snapshot = await readReferenceGitSnapshot(resource.localPath);
    if (!snapshot) {
        return {...empty, message: "本地参考目录不存在，或未找到 manifest/package 版本信息"};
    }
    const currentVersion = snapshot.version || snapshot.tag;
    if (!snapshot.repoRoot) {
        const newVersion =
            resource.referenceVersion && currentVersion && currentVersion !== resource.referenceVersion
                ? currentVersion
                : "";
        return {
            ok: true,
            message: newVersion
                ? `未找到 Git 仓库，仅按版本清单发现新版本 ${newVersion}`
                : "未找到 Git 仓库，仅比较了版本清单",
            snapshot,
            baselineCommit: "",
            baselineVersion: resource.referenceVersion || "",
            baselineSource: "none",
            currentVersion,
            newCommits: "",
            newFeatures: "",
            newVersion,
            commitCount: 0,
        };
    }

    let baselineFull = "";
    let baselineSource: "commit" | "completedAt" | "none" = "none";
    const recordedCommit = cleanReferenceCommitValue(resource.referenceCommit);
    if (recordedCommit) {
        try {
            baselineFull = text(
                await gitLocalRead(snapshot.repoRoot, ["rev-parse", "--verify", `${recordedCommit}^{commit}`]),
            ).trim();
            if (baselineFull) baselineSource = "commit";
        } catch {
            baselineFull = "";
        }
    }
    const completedDate = resource.completedAt ? new Date(resource.completedAt) : null;
    const completedIso =
        completedDate && !Number.isNaN(completedDate.getTime()) ? completedDate.toISOString() : "";
    const pathArgs = snapshot.relativePath ? ["--", snapshot.relativePath] : [];
    if (!baselineFull && completedIso) {
        try {
            const resolved = text(
                await gitLocalRead(snapshot.repoRoot, [
                    "rev-list",
                    "-1",
                    `--before=${completedIso}`,
                    "HEAD",
                    ...pathArgs,
                ]),
            ).trim();
            if (resolved) {
                baselineFull = resolved;
                baselineSource = "completedAt";
            }
        } catch {
            baselineFull = "";
        }
    }

    let baselineCommit = "";
    let baselineVersion = "";
    if (baselineFull) {
        try {
            baselineCommit = text(
                await gitLocalRead(snapshot.repoRoot, ["rev-parse", "--short=9", baselineFull]),
            ).trim();
        } catch {
            baselineCommit = baselineFull.slice(0, 9);
        }
        baselineVersion = await readVersionAtGitCommit(snapshot.repoRoot, baselineFull, snapshot.relativePath);
    }

    let commits: ParsedGitCommitLine[] = [];
    let commitCount = 0;
    if (baselineFull) {
        try {
            const countRaw = await gitLocalRead(snapshot.repoRoot, [
                "rev-list",
                "--count",
                `${baselineFull}..HEAD`,
                ...pathArgs,
            ]);
            commitCount = Math.max(0, Number(countRaw.trim()) || 0);
        } catch {
            commitCount = 0;
        }
        try {
            const logRaw = await gitLocalRead(snapshot.repoRoot, [
                "log",
                `${baselineFull}..HEAD`,
                "--date=short",
                "--pretty=format:%h%x09%ad%x09%s",
                "-n",
                "60",
                ...pathArgs,
            ]);
            commits = parseGitLogCommitLines(logRaw);
            if (commitCount < commits.length) commitCount = commits.length;
        } catch {
            commits = [];
        }
    } else if (completedIso) {
        try {
            const countRaw = await gitLocalRead(snapshot.repoRoot, [
                "rev-list",
                "--count",
                `--since=${completedIso}`,
                "HEAD",
                ...pathArgs,
            ]);
            commitCount = Math.max(0, Number(countRaw.trim()) || 0);
        } catch {
            commitCount = 0;
        }
        try {
            const logRaw = await gitLocalRead(snapshot.repoRoot, [
                "log",
                `--since=${completedIso}`,
                "--date=short",
                "--pretty=format:%h%x09%ad%x09%s",
                "-n",
                "60",
                ...pathArgs,
            ]);
            commits = parseGitLogCommitLines(logRaw);
            if (commitCount < commits.length) commitCount = commits.length;
        } catch {
            commits = [];
        }
    }

    const commitLines = commits.map(
        (item) => `${item.short}${item.date ? ` ${item.date}` : ""}${item.subject ? ` ${item.subject}` : ""}`.trim(),
    );
    if (commitCount > commitLines.length) {
        commitLines.push(`… 共 ${commitCount} 个新提交，仅列出最近 ${commitLines.length} 条`);
    }
    const newCommits = commitLines.join("\n").slice(0, 12000);
    const newFeatures = extractNewFeaturesFromSubjects(commits.map((item) => item.subject)).join("\n").slice(0, 6000);

    let newVersion = "";
    if (resource.referenceVersion && currentVersion && currentVersion !== resource.referenceVersion) {
        newVersion = currentVersion;
    } else if (!resource.referenceVersion && baselineVersion && currentVersion && currentVersion !== baselineVersion) {
        newVersion = currentVersion;
    } else {
        const tags = await collectPostBaselineTags(snapshot.repoRoot, baselineFull, completedIso);
        const newTag = tags.find((tag) => tag !== resource.referenceVersion);
        if (newTag) newVersion = newTag;
    }

    let message = "";
    if (!baselineFull && !completedIso) {
        message = "尚未记录参考提交或参考完成时间，无法对比新提交；请先记录上游基线";
    } else if (newCommits || newFeatures || newVersion) {
        message = `发现参考后更新：${commitCount} 个新提交${newFeatures ? `、${newFeatures.split("\n").filter(Boolean).length} 条新功能` : ""}${newVersion ? `、新版本 ${newVersion}` : ""}`;
    } else {
        message = "参考之后上游暂无新提交或新版本";
    }

    return {
        ok: true,
        message,
        snapshot,
        baselineCommit,
        baselineVersion,
        baselineSource,
        currentVersion,
        newCommits,
        newFeatures,
        newVersion: newVersion.slice(0, 80),
        commitCount,
    };
}

/** 检测并把上游更新写入资源；若未记录参考提交/版本，会按完成时间对应的提交与版本自动补基线。 */
export async function refreshReferenceResourceUpstream(
    resource: ReferenceResource,
): Promise<ReferenceUpstreamUpdate> {
    const result = await inspectReferenceUpstream(resource);
    if (!result.ok || !result.snapshot) return result;
    const before = [
        resource.version,
        resource.referenceVersion,
        resource.referenceCommit,
        resource.newCommits,
        resource.newFeatures,
        resource.newVersion,
    ].join("\u0000");
    if (result.currentVersion && resource.version !== result.currentVersion) {
        resource.version = result.currentVersion.slice(0, 80);
    }
    if (!resource.referenceCommit.trim() && result.baselineCommit) {
        resource.referenceCommit = result.baselineCommit.slice(0, 80);
    }
    if (!resource.referenceVersion.trim() && result.baselineVersion) {
        resource.referenceVersion = result.baselineVersion.slice(0, 80);
    }
    resource.newCommits = result.newCommits;
    resource.newFeatures = result.newFeatures;
    resource.newVersion = result.newVersion;
    const after = [
        resource.version,
        resource.referenceVersion,
        resource.referenceCommit,
        resource.newCommits,
        resource.newFeatures,
        resource.newVersion,
    ].join("\u0000");
    if (before !== after) resource.updatedAt = Date.now();
    return result;
}

/** 批量刷新多条资源的上游更新（并发 4，桌面端 git 只读调用）。 */
export async function refreshAllReferenceResourceUpstream(
    resources: ReferenceResource[],
): Promise<ReferenceUpstreamBatchResult> {
    const targets = resources.filter(
        (item) =>
            item.localPath &&
            isLocalPathAvailable(item.localPath) &&
            !!(item.referenceCommit.trim() || item.referenceVersion.trim() || item.completedAt.trim()),
    );
    const result: ReferenceUpstreamBatchResult = {checked: 0, updated: 0, failed: 0, withUpdates: 0};
    let cursor = 0;
    const worker = async (): Promise<void> => {
        while (cursor < targets.length) {
            const item = targets[cursor++];
            const beforeUpdatedAt = item.updatedAt;
            try {
                const check = await refreshReferenceResourceUpstream(item);
                if (check.ok) {
                    result.checked++;
                    if (item.updatedAt !== beforeUpdatedAt) result.updated++;
                    if (referenceResourceHasUpdates(item)) result.withUpdates++;
                } else {
                    result.failed++;
                }
            } catch {
                result.failed++;
            }
        }
    };
    await Promise.all(Array.from({length: Math.min(4, targets.length)}, () => worker()));
    return result;
}
