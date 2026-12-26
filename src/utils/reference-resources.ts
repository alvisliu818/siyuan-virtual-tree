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
        feature: "局域网同步增强（忽略规则 / 版本保留 / 回收站按天清理 / 限速 / 传输顺序 / 入站并发预算 / 设备级入站请求预算 / 任务本机监听开关 / 重连间隔 / 监听地址 / 局域网网段 / 允许远端网段 / 写时复制复制方式 / 工作空间磁盘余量 / 远端设备名覆盖 / Unicode 路径折叠 / 拉取待写入预算 / 后台低优先级 / 符号链接越界防护 / 只读文件目录写入兼容 / 文件目录类型冲突保护 / 冲突副本兼容清理 / 设备暂停 / 任务与设备分组 / 文件夹摘要统计 / 并发写入上限 256 / 失败项跟踪与重试（Failed Items） / IPv6 组播设备发现 / 全部暂停与继续 / 会话传输流量统计 / 文件夹健康检查 / 无效文件名统计排除 / 文件夹完成度百分比 / 最近变更 / 本机监听异常展示 / 运行态运行时长与内存快照 / 仅拉取本机变更统计 / 服务监听状态 / 最近连接尝试 / 发现错误 / 系统错误日志 / 待确认访问与待确认共享目录 / 设备统计与文件夹统计 / 对端完成度与总体同步进度 / 根目录 .stignore 忽略规则编辑与路径测试 / 文件夹状态快照与详情窗口（/rest/db/status、FolderStatus） / 待处理项/对端还需/仅拉取本机变更清单（/rest/db/need、/rest/db/remoteneed、/rest/db/localchanged） / 发现缓存快照（/rest/system/discovery） / 历史版本批量恢复（Restore Versions）） / 传输压缩（DeviceConfiguration.Compression：never/metadata/always、gzip+base64 应用层压缩与统计） / 文件夹状态本机与全局不一致提示（/rest/db/status、FolderStatus） / 外发 User-Agent 与显式 Connection: close / 可选 HTTPS 仅允许 TLS 1.3 / prepare-upload 协议边界校验与令牌键原型污染防护 / gzip 解压体积上限",
        status: "included",
        note: "0.6.565 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考既有提交 9e262d84d（支持包配置脱敏设备密码）将脱敏范围扩展到 TLS/签名/API 私钥配置字段（支持包 config.redacted.json 中自定义 HTTPS 私钥 lanTempLocalSendTlsKey 等统一脱敏，README 注明私钥已脱敏）；参考既有提交 733f63592（空白外部版本命令报错）补齐空引号/仅空白命令校验；复核既有提交 b8a255cc9（!**/ 空模式）与 f93306c81（远端文件名 HTML 转义）在现有解析器/对话框均已安全处理。0.6.564 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：本轮无新增可迁移项；源文件不可读真实报错与共享下载提前打开校验来自 LocalSend 既有提交 5db88c63，不涉及 Syncthing 块级/文件系统内部实现。0.6.563 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变）：本轮无新增可迁移项；校验失败自动重试来自 LocalSend 既有提交 9ba0726d，不涉及 Syncthing 块级/文件系统路径。0.6.562 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），逐条审计近期提交：d6d0181f7（只读接收目录块比较）、f07853b51（元数据快捷判定前校验本地变更）、bb19c017a（临时文件创建失败处理）均依赖 Go 块级/文件系统内部路径，现有 JS 同步引擎无对应结构或已有等价保护；1b6923071（Unicode 路径折叠）已由 lanSyncFoldPath 覆盖；无新增可迁移功能。0.6.561 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考既有提交 c904140b3（fix: avoid warning on does-not-exist scan error）：walkFilesAsync 扫描遍历子目录与文件 stat 遇到瞬时缺失 ENOENT/ENOTDIR 时静默跳过，不再通过 onScanError 记为扫描错误；EACCES 等其他错误仍照常上报；新增 isLanWalkTransientMissingError 与测试钩子 lanSyncWalkTransientMissingForTest（临时文件并发删除时仅成功文件且错误列表只保留权限错误），桌面 21 项与安卓 13 项实测通过；0.6.559 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考既有提交 f07853b51（fix(model): verify local change before applying metadata shortcut，2026-10-18）加强首轮同步同内容快捷判定：lanSyncFirstSyncFastSameContent 在哈希算法一致时按哈希是否相同判定、两侧体积均已知且不同直接判为不同、仅 mtime 相差 ≤2 秒且无相反证据时返回 true，否则返回 null 回退原读取比对，测试钩子 lanSyncFirstSyncFastSameContentForTest，桌面测试库 29 项与安卓模拟器 30 项实测通过；0.6.558 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），本轮无新增专属迁移项（复核 simple/trashcan 版本器 maxSize、external 空命令与 !**/ 空模式边界，目标均已覆盖）；0.6.557 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），本轮无新增 Syncthing 专属迁移项；0.6.556 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），本轮无新增 Syncthing 专属迁移项；全部重扫与全部取消忽略参考 Syncthing Android 既有功能，发送/接收页设备身份验证参考 LocalSend 提交 33532c9f。0.6.555 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考既有提交 fd129825b 对压缩报文解压前校验长度/体积边界的思路，落实为应用层 gzip+base64 流式解压体积上限：新增 LAN_MAX_DECOMPRESSED_BYTES（与请求体上限一致 96 MiB），lanGunzipBase64ToText 使用 ReadableStream 分块累计解压字节，超限立即 reader.cancel 并报错，无 getReader 时回退 arrayBuffer 后校验长度；服务端请求体与客户端压缩响应解压统一走该函数；测试钩子 lanSyncCompressionDecodeBoundForTest / lanSyncCompressionDecodeLimitsForTest。0.6.554 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考既有提交 7eee65afc 对公开协议入站消息做合理边界校验：第三方局域网互传 prepare-upload 请求体新增严格校验（body/info/files 普通对象、文件数 1..上限、fileId 非空且≤128 字符、无控制字符且排除 __proto__/prototype/constructor、文件名≤4096、metadata 必须对象、size 必须非负整数 number、fileType 必须 string、info 字段数≤64 且别名/版本/型号/类型/指纹/协议字段≤256、protocol 仅 http/https、port 为 0..65535 整数、download 必须 boolean），非法返回 400/413；v2 令牌表改为 Object.create(null) 防原型污染。0.6.553 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考既有提交 9af3c75f3、e7b8efb41（所有 Node 出站 HTTP 请求统一 SiYuanVirtualTree/<版本> User-Agent 并显式 Connection: close）与 718c411a5（HTTPS 最小 TLS 版本可配置：设置页新增「第三方局域网互传 HTTPS 仅允许 TLS 1.3」开关，默认关闭保持 TLS 1.2 兼容，开启后 HTTPS 旁路服务端 minVersion=TLSv1.3 且内置发送端 TLS 握手要求 TLS 1.3）；诊断 HTTPS 证书行展示最低 TLS 版本，配置备份校验纳入 lanTempRequireTls13。0.6.552 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），本轮无新增上游提交可直接迁移；文件夹状态本机/全局差异提示主要参考 Syncthing Android 5c156a91，同时复用 /rest/db/status 的本机与全局文件数/字节统计口径（目录数不参与差异判定，hasStats=false 或空快照不提示）。0.6.551 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考 lib/config/compression.go 的 DeviceConfiguration.Compression 枚举（never/metadata/always）：新增任务级 lanSyncTasks[].compression 与连接方式/设备级 lanLinks.links[].compression「传输压缩」配置（旧布尔 false→never、true→metadata），任务级显式设置优先于匹配连接方式，未设置且未匹配默认 never；应用层 JSON 请求/响应在非加密数据上使用 gzip+base64 压缩（CompressionStream/DecompressionStream，LAN_COMPRESS_MIN_BYTES=512，头 x-lansync-gzip / x-lansync-accept-gzip 协商；压缩后无明显收益或环境不支持自动回退明文；always 同时压缩文件内容，metadata 仅元数据且 data:true 文件数据请求跳过；加密任务发送顺序为先加密再压缩（encrypt→gzip→base64）、接收顺序为先解压再解密（base64→gunzip→decrypt）），新增请求/响应压缩次数与字节统计、诊断报告/支持包字段和任务/连接方式对话框压缩下拉；该实现为应用层报文压缩，不是 Syncthing 块级压缩协议，不改文件级协议与块哈希。 0.6.550 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考 gui/default/syncthing/folder/restoreVersionsModalView.html、restoreVersionsMassActions.html、restoreVersionsVersionSelector.html 与 gui/default/syncthing/core/syncthingController.js 的 Restore Versions 逻辑：历史版本窗口升级为按路径分组，支持按名称筛选（不区分大小写、反斜杠按 / 处理）与日期预设/范围筛选，每个文件选择一个版本，支持批量选择最新/最早/全部不恢复与筛选变化自动剪除不可见选择，提交后逐个恢复并返回失败清单；纯函数与批量恢复 API 并入 src/api/lan-sync.ts，窗口并入 src/components/lan-sync-dialog.ts。0.6.549 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），参考 /rest/system/discovery 与发现缓存调试能力补齐可迁移项：新增会话内存只读发现缓存快照（按设备 ID 汇总在线设备与结构化发现记录的 protocol://host:port 地址、名称、协议与最近发现时间，过滤本地代理合成的 localAgent 项，不落盘、不含令牌），接入局域网收发调试中心第三页签「设备发现」（发现缓存卡片列表与复制缓存 JSON）、诊断报告「发现缓存」统计、支持包 discovery-cache.json 与 runtime.discoveryCache；发现调试日志与主动公告本体见 LocalSend 条目。0.6.548 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），无新增上游提交与可迁移能力；本轮局域网收发调试中心、HTTP 请求日志、证书身份与 v3 握手探测见 LocalSend 条目。0.6.547 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），无新增上游提交与可迁移能力；本轮拖拽发送、网页上传页与收藏弹窗关闭保护见 LocalSend 条目。0.6.546 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），无新增上游提交；参考 KeepTemporariesH 语义在临时传送接收侧增加 24 小时过期 .syfe-temp-*/.syfe-ldl-*.part 清理（启动服务与开启接收时触发，跳过活跃会话），并加固临时传送长文本溢出；本轮 v3 nonce/register 与关闭接收取消活跃会话参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段；0.6.545 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），无新增上游提交与可迁移能力；本轮匿名 TLS 发送者保护、自定义网页互传模板、prepare-upload 取消宽限与文本消息边界修复均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.544 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），无新增上游提交与可迁移能力；本轮设备方向可达性、/register 回拨探测、PIN/URL 错误脱敏、固定指纹 5 秒建连超时与设备列表 HTTPS 徽标均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.543 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），新增只读 Prometheus 文本运行指标（参考 lib/api/api.go、lib/model/metrics.go、lib/connection*/lib/events/metrics.go），诊断窗口「复制运行指标」与支持包 metrics.txt；0.6.541 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 3875bc416 未变），无新增可迁移能力；本轮待接收单文件改名、本机网络接口预览与过滤规则编辑、连接排障均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.540 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮单次接收目录更改、PIN 随机生成/显示隐藏与进度速度/剩余时间/逐文件进度均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.539 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮收藏设备添加/编辑/自定义别名、接收历史详情与共享下载请求设备信息解析均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.538 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮待接收文件快捷重命名与网页地址/PIN 放大显示均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.537 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮设备身份验证页、发现记录收藏/日志复制与网页互传二维码 PIN/待确认计数均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.536 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮设备发现记录（通道状态/观察日志/最佳通道）与网页互传二维码均参考 LocalSend（见 LocalSend 条目），未新增 syncthing 专属字段，既有同步能力保持不变；0.6.535 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮后台服务快捷键默认关闭、外部存储默认路径与局域网同步数据子目录属于插件自有存储/默认值调整，不来自 Syncthing 上游，未新增 syncthing 专属字段，既有同步能力保持不变；0.6.534 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力；本轮任务级「未下载云盘占位文件不同步」为 Windows 百度同步盘/OneDrive 占位属性检测增强，不来自 Syncthing 上游，未新增 syncthing 专属字段，既有同步能力保持不变；0.6.533 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力，本轮共享下载待确认/自动接受、HTTP 连接限额、v2 文本消息 preview 与文件名清理均参考 LocalSend，未新增 syncthing 专属字段，既有同步能力保持不变；0.6.532 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力，本轮第三方互传 HTTP register 探测确认与 /24 子网回退扫描均参考 LocalSend，未新增 syncthing 专属字段，既有同步能力保持不变；0.6.531 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），无新增可迁移能力，本轮第三方互传自定义组播组/IPv6 组播、公告突发与 v2 单会话/指纹/NFC/校验重试均参考 LocalSend，未新增 syncthing 专属字段，既有同步能力保持不变；0.6.530 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），DeviceConfiguration.Introducer / FolderConfiguration.AutoAcceptFolders 需设备清单交换与自动接受共享目录并自动建任务语义，当前文件级插件协议无对应结构；本轮网页上传自动接收、网卡白/黑名单、发现超时与设备类型/型号四项均参考 LocalSend，未新增 syncthing 专属字段，既有同步能力保持不变；0.6.529 复核 Syncthing v2.2.1-rc.1-1-g3875bc416（本地 HEAD 未变），DeviceConfiguration.Introducer / FolderConfiguration.AutoAcceptFolders 需设备清单交换与自动接受共享目录并自动建任务语义，当前文件级插件协议无对应结构，本轮未纳入，既有同步能力保持不变；0.6.528 复核 Syncthing v2.2.1-rc.1-1-g3875bc416 近期提交（1a6045572 禁跨目录块复用属块级引擎、718c411a5 强制 TLS1.3 为兼容第三方互传未启用、394749ea 版本器 maxSize 已由 versionMaxSizeMb 覆盖、PullOrder 已由 transferOrder 覆盖）无可直接迁移增量，既有同步能力保持不变；0.6.527 同轮参考 LocalSend 为第三方局域网互传补齐 HTTPS/mTLS 双向自签证书、证书指纹固定、发现公告切换与 HTTP 回退（未新增 syncthing 专属字段，既有同步能力保持不变）；0.6.526 同轮参考 LocalSend 补齐临时收发 v2 发送端与双向取消/组播发现监听（未新增 syncthing 专属字段，既有同步能力保持不变）；0.6.485 对照 Syncthing 2.2.1-rc.1（提交 3875bc416）按功能并入现有 src/api/lan-sync.ts、lan-sync-runtime.ts、lan-sync-dialog.ts，不新增模块目录或独立插件；0.6.486 补充对齐 fs/atomicwriter 与 tempname 的原子写/临时文件收尾语义；0.6.487 参考 lib/ignore 的 #include/#escape/!/子项匹配实现自动读取任务根 .stignore（合并规则同时下发对端 /list 剪枝，避免 ! 重包含文件被误判远端已删除），参考 lib/versioner/external.go 新增 external 外部命令版本器（覆盖/删除前执行，命令失败保留原文件并跳过），参考 lib/config 并发参数新增 maxConcurrentWrites 自定义并发写入；0.6.488 参考 lib/config/folderconfiguration.go 与 versioningconfiguration.go 支持最小磁盘余量百分比（默认按 1% 语义，留空仍 256MB）、版本清理间隔 CleanupIntervalS、.stfolder 文件夹标记保护与缺失阻止同步、恢复后清理已恢复版本条目、清理冲突副本前归档；参考 Syncthing Android RunConditionMonitor/Constants/Util 新增省电模式与总同步条件、飞行模式放行、定时运行窗口（运行时长/休眠间隔）、全局强制启动/停止、条件跳过原因展示，以及 .stfolder/*.sh 同步完成脚本（sync_complete）。0.6.489 参考 FolderConfiguration MarkerName/DisableFsync/CaseSensitiveFS/JunctionsAsDirs/FSWatcherTimeoutS 与 lib/fs/casefs.go、lib/watchaggregator/aggregator.go 新增自定义标记目录名（扫描/同步排除、脚本目录联动、切换自动新建）、原生写盘与服务端写入默认 fsync 及 DisableFsync 开关、Windows/macOS 大小写冲突检测并阻断覆盖/删除及 CaseSensitiveFS 关闭开关、Windows junction（0xA0000003）按目录扫描与真实路径防循环、实时监听最长等待超时自动触发。0.6.490 参考 FolderConfiguration AutoNormalize/PullerPauseS、OptionsConfiguration KeepTemporariesH 与 lib/scanner/walk.go normalizePath/applyNormalization/临时文件清理：新增扫描时自动规范化非 NFC/NFD 文件名为本机规范名（被忽略路径不改名、规范化后同名已存在则跳过该非规范条目）、自动/实时同步失败指数退避（实时退避期内不重复触发并定时重试，退避状态可观测）、扫描时按保留时长清理旧 .lansync-part-*/.lansync-upload-* 临时文件。0.6.491 参考 lib/model/folder.go PullerDelayS、lib/model/progressemitter.go ProgressUpdateIntervalS、lib/config/optionsconfiguration.go MaxFolderConcurrency 与实时 revision 广播链路：新增任务级对端变更聚合延迟（窗口内多次变化合并一轮，运行/抑制窗口内到达的变化记录待补并在结束后补跑）、全局跨任务并发同步上限与排队状态、运行中进度广播节流（开始/完成/错误不节流）、客户端 origin 标识避免本端多文件推送的自身 revision 回显触发额外全量扫描。0.6.492 参考 FolderConfiguration FSPath、MaxSendKbps/MaxRecvKbps、ScanProgressIntervalS 与 Syncthing Android 全局收发限速/清空全部历史版本/重置数据库：新增任务自定义版本归档目录（相对任务根，默认 .lansync-versions，拒绝绝对路径与非法段；默认与自定义版本目录在桌面端/服务端扫描、/list、实时监听与同步中均排除，simple/staggered/trashcan 归档统一落该目录）、全局默认收发限速（任务留空跟随全局、0=本任务不限、正数覆盖）、全局清空全部历史版本与重置全部同步基线（保留用户文件）及任务级扫描进度刷新间隔；备份导入校验全局限速 0~1000000，支持包记录全局限速快照。0.6.493 参考 lib/model/folder_recvonly.go、folder_sendonly.go 与 FolderType 的 Receive Only / Send Only 语义：仅拉取普通同步保护本机修改/新增/删除（不写回对端、不推进基线，报告与历史新增 localChanges/localAdditions/localDeletions），新增「还原本地更改」以对端覆盖修改、恢复删除、按版本策略归档后移除本机新增（不产生冲突副本）；仅推送普通同步保留对端改动并报告 remoteDeleted，新增「覆盖对端更改」以 mirror-local 重传本机文件并删除对端多出文件；参考 OptionsConfiguration LocalAnnEnabled/LocalAnnPort 将设备发现开关、UDP 端口与广播间隔做成设置项并支持运行时重绑/停止与诊断记录。同时修复内置版本归档仅复制原文件时调用方误判已移走而跳过删除、还原本地删除后旧基线覆盖新基线、配置备份字段白名单遗漏 lanDiscovery* 三个实测缺陷。0.6.494 参考 lib/ignore/ignore.go（parseLine 前缀只解析一次且任意顺序、gobwas/glob 的 {a,b} 备选与字符类范围、#include 失败保留部分规则）与 ignore_test.go 增强 .stignore glob 解析（备选/字符类范围/否定字符类、重复前置标记按普通字符、include 读取失败保留其余规则）；参考 lib/model/folder_sendrecv.go deleteFileWithCurrent / moveForConflict（isConflict 判定已有冲突副本不再套娃、删除↔修改冲突败者版本留冲突副本）新增冲突副本不嵌套保护与删除↔修改冲突保护（双向/仅推送默认先另存远端修改版为冲突副本再删除、支持 remote-wins/skip 策略与逐项选择，计划/报告单列冲突与冲突副本）。0.6.495 参考 lib/fs/util.go WindowsInvalidFilename 与 lib/model/folder_sendrecv.go processNeeded/renameFile：新增 Windows 非法文件名防护（非法字符/控制字符、路径片段尾随空格或句点、CON/PRN/AUX/NUL/COM0-9/LPT0-9 保留设备名忽略扩展名与大小写；对端或本机任一侧为 Windows 时跳过并报告原因，不反复重试）与重命名捷径（基线证明旧路径删除+新路径新增其实是同一内容改名时，本机直接 rename 不重新下载、对端支持 /api/lan-sync/rename 时直接改名不重新上传，旧对端回退删旧+传新；仅大小写改名在 Windows/macOS 不走大小写冲突阻断而交由重命名捷径，批量改名成对路径不计入批量删除保护）。0.6.496 参考 lib/fs/filesystem.go IsInternal、lib/ignore/ignore.go parseLine/parseIgnoreFile 与 lib/model/folder.go startWatch/monitorWatch：任务根 .stignore 与 .stversions 作为 Syncthing 内部路径只保留本机（子目录 .stignore 仍按普通文件同步，版本目录禁止使用这两个名称）；服务端 /list 与手机共享根 agent list 应用本端 .stignore（共享根对应任务时同时应用任务规则）；修复 (?d) 前缀解析长度、Windows 默认转义符改为 | 并按平台转换路径分隔符、#escape= 必须位于普通规则之前且只能出现一次；实时与共享根监听按任务/忽略规则过滤事件（根 .stignore 变化例外），fs.watch 失败后按 monitorWatch 1 分钟起指数退避（上限 1 小时，稳定运行超过当前间隔后重置并立即重试）自动重连，恢复后补跑同步/推进共享根版本。0.6.497 参考 lib/config/folderconfiguration.go 的 RescanIntervalS 与 lib/model/folder.go 的 Reschedule/versionCleanupTimer：任务新增定时全量重扫间隔（空/0 关闭，下一次间隔按 75%~125% 随机抖动，独立于自动/实时同步并尊重暂停/运行条件/互斥/失败退避/首轮无基线保护，配置变更或暂停会重建/移除调度），后台每 15 秒及重扫触发时对未暂停任务执行空闲历史版本清理（不再依赖同步收尾）；existing ignoreRemoteDeletes 已覆盖 IgnoreDelete 语义，不重复加同名配置。0.6.498 参考 lib/config/optionsconfiguration.go 的 AuditEnabled/AuditFile 与 lib/syncthing/auditservice.go：设置页新增同步事件审计日志开关与文件路径（默认关闭，留空写入工作空间 external/siyuan-virtual-tree/lan-sync-audit.jsonl，超 16MB 轮转 .1，诊断/备份/支持包收录，写入失败不影响同步）；参考 lib/config/folderconfiguration.go 的 MinDiskFree 让服务端接收对端推送（/write-bin、/write 分片与整文件）时按所属任务的 minDiskFreeMb（含百分比）校验磁盘余量；参考 MaxSendKbps/MaxRecvKbps 对全部流量的语义，将全局收发限速同时应用到临时传送的发送/接收分片；临时接收落盘保留发送端 mtime。0.6.499 参考 lib/config/optionsconfiguration.go 的 ReconnectIntervalS/LimitBandwidthInLan/MaxConcurrentIncomingRequestKiB、lib/connections/service.go isLANHost 与 lib/model/model.go globalRequestLimiter/newLimitedRequestResponse：新增全局断线重连间隔（默认 5 秒，5~3600 秒，设备隧道与实时 revision WebSocket 重连采用）、局域网内同样限速开关（默认开启，关闭后本机/私有网段/链路本地/CGNAT/.local 及局域网设备隧道跳过发送/接收/临时传送限速）、最大并发入站请求上限（留空/0 默认 256MB、-1 不限、正数最低 32MB，服务端 /read-bin、/read、/write-bin、/write 以加权 FIFO 预算排队并在响应完成/连接关闭后释放）与入站预算调试统计。0.6.500 参考 lib/config/optionsconfiguration.go 的 ListenAddresses/AlwaysLocalNets/MinHomeDiskFree/OverwriteRemoteDeviceNamesOnConnect、lib/connections/service.go isLANHost 与 lib/model/folder.go getHealthErrorWithoutIgnores、lib/model/model.go OverwriteRemoteDevNamesOnConnect：设置页新增监听地址（默认 0.0.0.0，支持 localhost/127.0.0.1/指定 IPv4/IPv6 网卡地址，非法值回退 0.0.0.0，绑定回环地址时停止对外广播设备发现）、始终视为局域网的网段（IPv4/IPv6 IP/CIDR 逗号或换行分隔并规范化；结合本机各网卡同网段识别扩展局域网判断，关闭「局域网内同样限速」时这些地址跳过发送/接收/临时传送限速）、工作空间最小磁盘余量（MB 或百分比，留空/0/0% 关闭；在正式同步启动前及服务端 /write-bin、/write 接收写入前校验工作空间所在磁盘余量，不足时拒绝并报错，预演不拦截，与任务级 minDiskFreeMb 独立）与连接时覆盖远端设备名称开关（默认关闭；设备隧道注册时回调对端 deviceName/deviceId，名称为空总是补全自动名称，开启后覆盖已有自动名称，手动命名显示名保持不变）；四项配置同步接入设置页回填/保存、后台 daemon 运行时透传、诊断报告（监听地址显示实际绑定与发现广播状态）、配置备份导入导出规范化（非法磁盘余量拒绝导入）及加密备份；同时修复保存设置重启设备发现服务后广播端口被清零导致非回环监听不再对外广播的缺陷。0.6.501 参考 lib/config/deviceconfiguration.go 的 AllowedNetworks 与 lib/config/folderconfiguration.go 的 CopyRangeMethod：任务高级参数新增允许远端网段（IPv4/IPv6 IP/CIDR 规范化保存，启动同步/预演及自动换网切换地址后按远端主机 DNS 多地址校验任一命中即放行，留空或无 URL 的设备隧道不限制，不在白名单抛出中文错误且不访问网络）与文件复制方式（standard 默认 / all 写时复制 COPYFILE_FICLONE 优先、失败自动回退标准复制，应用于本机历史版本归档/恢复复制），接入任务对话框、诊断报告任务行与支持包 runtime 任务摘要；全局「详细调试日志」开关见 Syncthing Android 0.6.501 条目。0.6.502 参考最近上游修复 7d3ae876b（lib/fs/filesystem.go IsInternal 先做 UnicodeLowercaseNormalized）与 1b6923071（lib/fs/folding_test.go toLowerUnicode：NFC 后逐码点大写再小写，ß 不展开为 ss、İ/I\\u0307 归一为 i），新增 lanSyncFoldPath：内部路径判定（.stversions/.stfolder/.stignore/.siyuan）与文件夹标记目录判定统一使用 Unicode 折叠，大小写冲突检测键也改为 Unicode 折叠，覆盖 NFC/NFD、凯尔文符号、希腊词尾 sigma 等写法；参考 lib/config/folderconfiguration.go PullerMaxPendingKiB 新增任务级 maxPendingKiB 拉取待写入字节预算（默认 32768 KiB、最小 16384 KiB、最大 1048576 KiB，所有拉取写入按声明大小占用额度，超出预算排队，超大单文件独占执行），接入任务对话框高级参数、同步引擎拉取队列、诊断报告与支持包 runtime；参考 lib/config/optionsconfiguration.go SetLowPriority 新增全局「后台同步低优先级」开关（lanSyncLowPriority，默认关），设置页保存后通过 daemon /lan-sync/priority 实时调整后台同步进程优先级（开启 nice 19 / Windows 最低，关闭恢复启动优先级），同步请求也携带该字段，daemon 健康检查与诊断支持包记录当前优先级；Android 设备最近在线缓存见 Syncthing Android 0.6.502 条目。0.6.503 参考 lib/versioner/trashcan.go Clean 的 cleanByAgeAndSize 语义，修复回收站版本器忽略 versionCleanoutDays 的问题：每路径保留最新一份的同时，超过清理天数的旧副本按时间清理（0/空仍关闭按天清理，总大小上限保持生效）。0.6.504 参考 osutil.TraversesSymlink 与 lib/model/folder_sendrecv_test.go TestDeleteBehindSymlink / TestSRConflictReplaceFileByDir、lib/model/folder_sendrecv.go checkParent/inWritableDir 语义：新增任务根内父级符号链接/junction 穿越防护（lanSyncNativeSymlinkParent / lanSyncGuardNativePathParents），同步写入、删除、重命名、分片续传/提交、版本归档恢复及服务端 /write、/write-bin、/delete、/rename、/collab/push 均拒绝经过父级符号链接的路径，直写回退前先移除目标符号链接本身；新增 lanSyncPrepareNativeWritePath 处理文件↔目录类型替换冲突：目标被同名目录占用时先把 local 目录整体另存为（冲突副本 …），父级被同名文件占用时先把 local 文件另存为冲突副本再建立目录写入，保留原内容不丢失；冲突副本清理抽出 lanSyncIsConflictCopyForOrigin，maxConflicts 统计/修剪同时识别中文副本名与 Syncthing .sync-conflict- 命名。0.6.505 参考 lib/config/deviceconfiguration.go 的 Paused/Group、lib/config/folderconfiguration.go 的 Group 与 lib/model/folder_summary.go FolderSummary：连接方式新增设备级暂停（默认不暂停；同一 pairId 配对组任意一端暂停后，自动/实时同步运行条件返回设备已暂停并跳过，全局强制启动仍覆盖，手动同步不拦截）与设备分组标签（最长 40 字、空=不分组，连接方式列表标签编辑与显示）；同步任务新增任务分组标签（任务对话框、任务列表、侧栏展开详情与诊断报告显示）；同步报告新增最后摘要统计 stats（computeLanSyncSummaryStats：本机/对端文件数与总字节、需处理计划内项文件数与字节、已同步无动作文件数与字节、生效忽略规则条数），随预览/同步报告文本首行、侧栏同步统计详情、同步历史 details、daemon 完成摘要与移动端 agent 摘要保留；诊断报告与 runtime.json 收录连接方式 paused/group 与任务 group。0.6.506 参考 DeviceConfiguration.MaxSendKbps/MaxRecvKbps 新增连接方式（设备）级发送/接收限速（默认不限，连接方式新增表单与列表「限速」内联编辑；同设备/配对链路取最严格者，与任务/全局限速叠加时取更严格者，仍受「局域网内同样限速」开关约束；daemon 同步透传 lanLinks，诊断报告与 runtime.json 记录各连接方式 maxSendKbps/maxRecvKbps）。0.6.507 参考 DeviceConfiguration.MaxRequestKiB 新增连接方式（设备）级最大并发入站请求预算（留空/0 默认 32768 KiB，-1 不限，正数自定义，上限 1048576 KiB；客户端同步请求新增 x-lansync-link-pair 配对标识头，服务端按配对匹配本端 server 链路，与全局并发入站上限叠加取更严格者；同配对设备预算不足时排队，但队首阻塞不再挡住其他配对/未配对请求；CORS 允许头补齐 x-lansync-client-id 与 x-lansync-link-pair；连接方式限速表单与新增表单、诊断报告及支持包 runtime links 收录）；参考 FolderConfiguration.FSWatcherEnabled 新增任务级「监听本机目录变化」开关（默认开启，关闭后不挂本机 fs.watch 但仍接收对端实时通知，本机改动由自动同步或定时重扫发现；任务解析/序列化/备份/诊断/支持包保留 fsWatcherEnabled）。0.6.508 参考 lib/model/folder_sendrecv.go inWritableDir 与 lib/fs/basicfs_windows.go Remove：为局域网同步写盘、分片续传/提交、回收站删除、重命名、服务端 /write /write-bin /delete /rename /collab/push 与临时接收同名覆盖加入只读目标兼容（只读文件覆盖/删除前清只读属性并重试；POSIX 只读父目录临时放宽并在操作结束后恢复原权限；Windows 目标被占用/只读回退保留）。0.6.511 参考 lib/model/folder.go pullErrors/scanErrors、lib/model/folder_sendrecv.go tempPullErrors/newPullError、lib/model/folder_summary.go PullErrors 以及 gui/default/index.html 的 Failed Items、syncthingController.js 的 faileditems：新增按任务持久化的失败项（推送/拉取/删除/校验/扫描/其它），扫描子目录/文件出错逐项上报而非静默跳过、收尾校验失败回退文件基线并记录 verify 失败、同步成功自动清除对应失败项、全量同步清理旧记录、报告输出失败项与重试提示；在插件现有侧栏工具栏/任务行徽标/展开详情增加「失败项」入口与角标、失败项管理弹窗（任务筛选、搜索、刷新、重试/移除、全选/清空当前列表），诊断报告与支持包 runtime.json 输出失败项；持久化与重试界面为插件增强。0.6.512 参考 lib/beacon/multicast.go 的 LocalAnnMCAddr 与 gui/default/syncthing/core/syncthingController.js 的 setAllFoldersPause：新增 IPv6 组播本地发现（默认组播组 ff12::8384、跟随发现 UDP 端口，可自定义「组播组」或「[组播组]:端口」并校验 ff00::/8 与端口 1024~65535；UDP6 加入各 IPv6 网卡组播组、TTL=1 逐网卡发送与 IPv4 广播并行、公告携带本机可用 IPv4/全局与 ULA IPv6 地址 addrs、收包按接收网卡 IPv4→公告 IPv4→全局/ULA IPv6 顺序解析可用对端地址、IPv6 主机在 URL/连接串自动加方括号；设置页新增开关与地址输入、配置备份与诊断报告/支持包记录并校验导入、调试统计输出组播状态）；侧栏工具栏在「全部同步」后新增「全部暂停 / 全部继续」按钮（全部任务 paused 标记批量持久化、运行中任务先暂停、提示恢复实时监听并刷新界面），接入 0.6.512 测试钩子与 CDP 实测。0.6.513 参考 FolderConfiguration.CheckPath 与提交 9f7b4d410（health-check up-to-date folders）新增文件夹健康检查（目录缺失/非目录/已登记标记后 .stfolder 缺失，独立于同步运行，侧栏异常徽标与详情、诊断报告及支持包接入，25 秒刷新节流）；参考提交 ed38528d7（invalid files not available）把 Windows 无效文件名数量与大小从需处理/已同步统计中剔除并单独展示；同时参考 Android StatusFragment 在侧栏/诊断/支持包新增会话传输流量与速率统计（内存统计不落盘，服务端仅统计非回环请求）。0.6.514 参考 lib/model/model.go FolderCompletion.setCompletionPct（空全局 100%、仅剩待处理项 95%）与 lib/model/folder_summary.go FolderSummary.WatchError、lib/model/folder.go emitDiskChangeEvents：在现有摘要统计新增 completion 完成度百分比（侧栏同步统计、报告文本与诊断摘要显示，旧记录缺字段时按公式回算）、侧栏实时通道/异常徽标与诊断报告展示本机 fs.watch 异常及指数退避重试时间；最近变更采用 Android RecentChanges 的文件视图语义（删除/新增/修改、修改来源、新增/修改被后续删除覆盖的无用事件裁剪），不迁移 Web GUI 完整事件流。0.6.515 参考 /rest/system/status 的 uptime/sys 增加当前插件会话运行时长与进程内存（RSS/JS 堆，process.memoryUsage 优先、performance.memory 回退）；参考 FolderSummary.ReceiveOnlyChangedFiles/Bytes 增加仅拉取本机变更统计（receiveOnlyChangedFiles/ReceiveOnlyChangedBytes/ReceiveOnlyChangedDeletes，随报告、侧栏与诊断输出）。0.6.516 参考 /rest/system/status 的 connectionServiceStatus、lastDialStatus 与 discoveryErrors：新增本机局域网同步服务监听状态快照（配置/实际监听地址、端口、已监听时长、最近监听/运行期错误）、按目标地址（protocol//host:port）去重的最近连接尝试（直连/内核代理、HTTP 状态、耗时、错误）与 IPv4/IPv6 发现错误采集，接入侧栏任务详情「服务监听」「最近连接」行、诊断报告「服务监听」「最近连接尝试」「发现错误」行，以及支持包 runtime.json 的 connectionServiceStatus/lastDialStatus/discoveryErrors。0.6.517 参考 /rest/system/error 与 /rest/system/error/clear 新增运行期系统错误日志（内存环形缓冲最多 100 条、连续相同来源+消息合并计数、token/password/passwd/pwd/secret 参数脱敏，服务监听/发现/同步失败自动记录，可手动清空），侧栏新增「系统错误 N」角标，诊断报告新增「系统错误(N)」段与清除按钮，支持包 runtime.json 收录 systemErrors 并在有错误时附带 errors.json。0.6.518 参考 /rest/system/log、/rest/system/log.txt、/rest/system/paths 与 /rest/system/version：新增会话内系统运行日志（内存环形缓冲最多 1000 条，记录事件流、详细调试日志与系统错误，支持 since 时间查询、级别/设施/关键字过滤、log.txt 导出及令牌/密码脱敏）；「局域网实时事件与系统日志」窗口新增双视图切换、级别筛选、复制与导出，诊断对话框新增「查看系统日志」入口；诊断报告新增「系统日志(N)」与「系统路径与版本」章节，支持包新增 log-inmemory.txt、paths.json、version-platform.json 并在 runtime.json 收录 systemPaths/versionPlatform/systemLogCount。0.6.519 参考 /rest/cluster/pending/devices 与 /rest/cluster/pending/folders 新增待确认访问：客户端请求附带设备身份头，服务端记录令牌不匹配的待确认设备与未知共享根的待确认共享目录（重复访问累加尝试次数、支持忽略/恢复/移除/清空、7 天过期），侧栏局域网设备工具栏新增待确认入口与数量角标并打开待确认访问窗口，诊断报告新增待确认访问章节、支持包新增 pending-access.json 并在 runtime.json 收录 pendingAccess。0.6.520 参考 /rest/stats/device 与 /rest/stats/folder 新增持久化设备/文件夹统计（设备会话合并与连接/请求统计、任务扫描/同步/最近变更文件/失败统计），接入侧栏任务详情「文件统计」行、局域网设备卡片统计行、诊断报告章节与支持包 stats.json/runtime.json。0.6.521 参考 /rest/db/completion?device=&folder= 与 Android RemoteCompletion/LocalCompletion/getTotalSyncCompletion 新增对端完成度与总体同步进度：每轮预览/同步按最终计划计算对端还需路径/文件/字节与对端完成度并持久化（最多 200 条），设备完成度忽略 0%/100% 平均、还需按未暂停任务累加，总体进度无在线设备不展示，接入同步面板顶部/任务摘要/设备卡片/同步报告/诊断报告与支持包 completion.json/runtime.json。0.6.522 参考 /rest/db/ignores 与 Syncthing Android RestApi.getFolderIgnoreList/postFolderIgnoreList 新增根目录 .stignore 忽略规则编辑器（原文/展开规则/错误展示、路径命中测试、空规则删除 .stignore），接入侧栏入口、诊断报告与支持包 ignores.json/runtime.json ignoreSummary。0.6.523 参考 /rest/db/status 与 Syncthing Android FolderStatus / RestApi.getFolderStatus 新增每任务文件夹状态快照（状态/状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度与对端完成度、忽略规则、无效文件、仅拉取未回传、失败项、文件夹健康/监听异常；出错沿用上次统计），新增「文件夹状态」弹窗与侧栏摘要/入口，接入诊断报告章节与支持包 folder-status.json/runtime.json folderStatusSummary/folderStatus。0.6.524 参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files 弹窗新增每任务待处理项/对端还需/仅拉取本机变更清单（库外 local-state 每任务最新一份、最多 200 任务/每清单 20000 项；出错无新计划沿用上次并标记；不区分 progress/queued/rest 队列与块级字段），新增「待处理项」弹窗、侧栏摘要/入口与筛选刷新，接入诊断报告章节与支持包 need.json/runtime.json needSummary/needSnapshots。0.6.525 参考 /rest/db/browse 的全局目录树与 /rest/db/file 的 global/local/availability 单文件详情，在现有 src/api/lan-sync-file-index.ts、现有弹窗组件与侧栏入口新增只读「文件索引」浏览与「单文件详情」：索引由同步基线、最新待处理清单、失败项、历史版本与最近变更汇总（不重新扫描磁盘/网络），支持目录逐级浏览与路径筛选、单文件本机实时 stat/基线/待处理/失败项/历史版本/最近变更与复制详情；接入诊断报告章节与支持包 file-index.json/runtime.json fileIndexSummary/fileIndexSnapshots；文件级协议不记录目录/符号链接、块哈希与版本向量，不提供独立 HTTP 端点。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-26T19:48",
        referencedFeatures: "0.6.565：支持包私钥配置脱敏（参考既有提交 9e262d84d 思路）与空白/空引号外部版本命令报错（参考既有提交 733f63592）；复核 b8a255cc9、f93306c81 在现有解析器/对话框均已覆盖；0.6.564：本轮无新增可迁移功能（复核近期提交均已覆盖或不适用；发送源文件可读性校验来自 LocalSend 5db88c63）；0.6.563：本轮无新增可迁移功能（复核近期提交均已覆盖或不适用）；0.6.562：本轮无新增可迁移功能（逐条审计近期提交均已覆盖或不适用）；0.6.561：同步扫描瞬时缺失容错（参考既有提交 c904140b3）——isLanWalkTransientMissingError / lanSyncWalkTransientMissingForTest 使 ENOENT/ENOTDIR 静默跳过、权限等其他错误仍上报；0.6.559：首轮同步同内容快捷判定安全修复（参考既有提交 f07853b51）——lanSyncFirstSyncFastSameContent 仅在有可靠证据时走快捷路径（哈希算法一致按哈希、体积均已知且不同直接否、mtime≤2 秒且无相反证据才判同，否则回退读取比对），测试钩子 lanSyncFirstSyncFastSameContentForTest，桌面 29 项与安卓 30 项实测通过；0.6.558：复核 Syncthing v2.2.1-rc.1-1-g3875bc416（HEAD 3875bc416 未变），无新增可迁移能力；临时收发缩略图、十进制大小、安全 URI 链接与嵌套父目录冲突防护参考 LocalSend 既有实现；0.6.557：复核 Syncthing v2.2.1-rc.1-1-g3875bc416（HEAD 3875bc416 未变），无新增可迁移能力；设备 ID 二维码与扫码识图参考 Syncthing Android 与 LocalSend 既有实现；0.6.556：复核 Syncthing v2.2.1-rc.1-1-g3875bc416（HEAD 3875bc416 未变），无新增可迁移能力；本轮全部重扫/全部取消忽略参考 Syncthing Android 既有功能，发送/接收页设备身份验证参考 LocalSend 提交 33532c9f（见对应条目）。0.6.555：gzip+base64 解压后字节上限与流式取消（LAN_MAX_DECOMPRESSED_BYTES=MAX_BODY_BYTES=96 MiB；lanGunzipBase64ToText 流式解压累计超限立即取消并报错，回退 arrayBuffer 校验；测试钩子 lanSyncCompressionDecodeBoundForTest / lanSyncCompressionDecodeLimitsForTest）。0.6.554：prepare-upload 协议边界校验（validateLocalSendPrepareUploadEnvelope 纯函数 + 路由接入，非法清单/字段/端口/协议/布尔值返回 400 或 413）与令牌键原型污染防护（Object.create(null)）；测试钩子 lanTempValidatePrepareForTest。0.6.553：外发请求 User-Agent 与显式 Connection: close（参考 9af3c75f3、e7b8efb41，lanOutgoingUserAgent/withLanOutgoingHeaders 统一接入 lanHttpRequest、临时互传请求、第三方 v2/v3 探测与上传下载、共享下载与自动切换探测）；HTTPS 最小 TLS 版本可配置（参考 718c411a5，lanTempTlsMinVersion 支持 TLSv1.2/TLSv1.3，设置页 #syfe-ls-settings-temp-localsend-tls13 开关桌面/移动端均可见，默认关闭保持旧客户端兼容，诊断与备份校验同步记录）。0.6.552：复核 Syncthing v2.2.1-rc.1-1-g3875bc416（HEAD 3875bc416 未变），本轮无新增 Syncthing 专属迁移项（本机/全局文件夹状态差异提示见 Syncthing Android 条目）；0.6.551：设备/连接方式/任务级传输压缩（参考 DeviceConfiguration.Compression）——LanCompressionMode / normalizeLanCompression / lanCompressionLabel（never 默认关闭 / metadata 仅元数据 / always 全部数据，兼容旧布尔值 false→never、true→metadata）；任务级 lanSyncTasks[].compression 与设备/连接方式级 lanLinks.links[].compression，resolveLanTaskCompression 按任务级 > 连接方式 > never 解析，describeLanTaskCompression 输出来源说明；remoteJson/json/readJsonBody 应用层 gzip+base64 压缩与解压（CompressionStream/DecompressionStream，LAN_COMPRESS_MIN_BYTES=512，x-lansync-gzip / x-lansync-accept-gzip，压缩后无明显收益或环境不支持回退明文；metadata 仅元数据且 opts.data:true 文件读写跳过压缩；加密与压缩兼容）；压缩统计（requestCompressed/responseCompressed/rawBytes/wireBytes/encodeErrors/decodeErrors）；任务高级设置 #syfe-ls-compression 与连接方式限速表单 [data-rf=\"compression\"] 压缩下拉、列表 meta 展示「设备压缩」；诊断报告「传输压缩已配置」「传输压缩统计」与每任务「传输压缩」行，支持包 runtime.links[].compression、tasks[].compression/compressionLabel、compressionStats、diagnosticsChecks.hasCompression；测试钩子 lanSyncResolveCompressionForTest、lanSyncCompressionSelfTestForTest、lanSyncCompressionStatsForTest、lanSyncResetCompressionStatsForTest、lanSyncRemoteJsonForTest；0.6.550：历史版本批量恢复（groupLanSyncVersions 按路径分组与组内新→旧排序、filterLanSyncVersionGroups 名称与归档时间范围筛选、pruneLanSyncVersionSelections 自动剪除不可见选择、applyLanSyncVersionMassAction 最新/最早/全部不恢复、restoreLanSyncVersionsBatch 逐路径恢复并汇总 restored/errors）；历史版本窗口按路径分组卡片、单选版本、筛选栏与日期预设、批量选择工具栏、失败清单面板；0.6.549：发现缓存快照（参考 Syncthing /rest/system/discovery：按设备 ID 汇总当前发现地址列表与最近发现时间，合并在线设备与设备发现记录、过滤 localAgent 合成项）；调试中心「设备发现」页签发现缓存卡片列表与复制缓存 JSON；诊断报告发现缓存统计；支持包 discovery-cache.json 与 runtime.discoveryCache；0.6.548 本轮无新增 Syncthing 专属能力（HTTP 请求日志、证书身份调试与 v3 握手探测见 LocalSend 条目）；0.6.547 本轮无新增 Syncthing 专属能力（拖拽发送、网页上传页增强与收藏弹窗关闭保护见 LocalSend 条目）；0.6.545 本轮无新增 Syncthing 专属能力（匿名发送者保护、自定义网页模板等增强见 LocalSend 条目）；0.6.544 本轮无新增 Syncthing 专属能力（设备可达性等增强见 LocalSend 条目）；.stignore 风格 glob 忽略规则（// 注释、! 取反、/ 根锚定、尾部 / 目录子树、** 跨目录通配、{a,b} 备选、字符类范围与否定字符类、(?i)、(?d)、重复前置标记只解析一次且按普通字符、普通模式子项匹配）；自动读取任务根 .stignore（#include 递归引入、#escape=自定义转义符、! 取反覆盖任务黑名单；合并后的规则同步用于对端 /list 剪枝）；simple / staggered / trashcan / external 版本归档（保留份数、清理天数、最长保留天数、总大小上限、外部存档命令 %FILE_PATH%/%FOLDER_PATH%/%RELATIVE_PATH% 及失败跳过保护、归档目录 FSPath 自定义为任务根内相对路径、版本目录全链路排除、清单落盘、历史版本恢复/删除/清空、清理间隔、恢复后移除条目、清理冲突前归档）；传输顺序（默认/字母/最小/最大/最旧/最新/随机）；收发限速（全局默认 MaxSendKbps/MaxRecvKbps，任务留空跟随全局、0=本任务不限、正数覆盖）；最小磁盘余量（MB 或百分比）；冲突副本上限清理；mtime 容差；watcher 防抖时间与最长等待超时；maxConcurrentWrites 自定义并发写入（1–32，默认推送 6 / 拉取 4）；整文件与分片收尾的临时文件 + rename 原子替换（临时文件沿用被扫描跳过的 .lansync-part- 前缀，失败自动清理）；默认 fsync 与 DisableFsync 开关；自定义 MarkerName 标记目录保护；.stfolder/*.sh 同步完成脚本；Windows/macOS 大小写冲突检测与 CaseSensitiveFS 开关；Windows junction 按目录扫描（JunctionsAsDirs）；省电模式/总同步/飞行模式/定时运行窗口条件；全局强制启动/停止；条件跳过原因；文件名自动 Unicode NFC/NFD 规范化（AutoNormalize，被忽略路径不改名、同名冲突跳过）；失败指数退避（PullerPauseS，实时与自动，状态可观测）；扫描清理过期临时文件（KeepTemporariesH，桌面端本机目录与服务端共享根）；对端变更聚合延迟（PullerDelayS，任务级 pullDelaySec，运行/抑制窗口内变化待补并在结束后补跑）；全局跨任务并发同步上限（MaxFolderConcurrency，排队状态与等待提示）；进度刷新节流（ProgressUpdateIntervalS / ScanProgressIntervalS，开始/完成/错误立即显示；任务级 scanProgressIntervalSec 控制扫描阶段上报间隔）；客户端 origin 标识忽略自身多文件推送 revision 回显；清空全部历史版本与重置全部同步基线（不删除用户文件）；配置备份导入校验全局限速范围，支持包 runtime.json 记录 globalRateLimitsKbps；仅拉取本机修改/新增/删除保护与「还原本地更改」、仅推送普通模式与「覆盖对端更改」（mirror-local）；设备发现开关/UDP 端口/广播间隔设置与备份校验、诊断报告及支持包发现快照；冲突副本不再嵌套生成（basename 已含冲突副本标记时直接按普通冲突裁决，对齐 Syncthing moveForConflict 的 isConflict）；删除↔修改冲突保护（本机已删除但远端已修改时默认先另存远端修改版为冲突副本再提交删除，受 maxConflicts 清理约束；冲突策略 remote-wins 时恢复远端、skip 时跳过；侧栏计划/报告展示并可逐项选择，对齐 deleteFileWithCurrent）。Windows 非法文件名防护（非法字符/控制字符、片段末尾空格/句点、保留设备名，忽略扩展名与大小写；本机/对端为 Windows 时跳过并报告）；文件重命名捷径（拉取侧本机直接 rename、推送侧 /api/lan-sync/rename 与手机 agent rename 直接改名，内容与基线一致才配对，失败/旧对端回退删旧+传新，仅大小写改名不被大小写冲突误拦，批量改名成对路径排除出批量删除保护）。根 .stignore/.stversions 内部路径本地化；服务端 /list 与手机共享根 agent list 应用本端 .stignore 与任务规则；(?d) 前缀、Windows 默认 | 转义符与 #escape= 位置校验；实时/共享根监听按规则过滤事件，fs.watch 失败按 1 分钟起指数退避自动重连并补扫。定时全量重扫间隔（RescanIntervalS，75%~125% 随机抖动，独立调度，重扫状态可观测）；空闲版本清理定时（versionCleanupTimer，后台检查未暂停任务并按清理间隔修剪过期历史版本）；同步事件审计日志（AuditEnabled/AuditFile，JSONL 追加与 16MB 轮转，默认关，设置/诊断/备份收录）；服务端接收写入按任务 MinDiskFree 校验磁盘余量；临时传送受全局收发限速约束并保留发送端 mtime；全局断线重连间隔（ReconnectIntervalS）、局域网内限速开关（LimitBandwidthInLan，isLANHost 识别本机/私有网段/链路本地/CGNAT/.local）、最大并发入站请求（MaxConcurrentIncomingRequestKiB，256MB 默认/负数不限/正数最低 32MB，加权 FIFO 预算队列与调试统计）；监听地址（ListenAddresses，默认 0.0.0.0、回环地址停止对外广播发现，设置/诊断/备份收录）；始终视为局域网的网段（AlwaysLocalNets，IPv4/IPv6 CIDR 规范化与本机网卡同网段识别，局域网限速跳过联动）；工作空间最小磁盘余量（MinHomeDiskFree，MB 或百分比，正式同步前与服务端 /write、/write-bin 写入前校验，预演不拦截）；远端设备名称覆盖（OverwriteRemoteDeviceNamesOnConnect，空名称补全、开启后覆盖自动名称且保留手动命名）；任务级允许远端网段（AllowedNetworks，IPv4/IPv6/CIDR 规范化、DNS 多地址任一命中放行、留空或设备隧道不限制、自动换网切换地址后复验）；任务级文件复制方式（CopyRangeMethod，standard 默认 / all 写时复制克隆优先失败回退标准复制，用于本机历史版本归档与恢复）；详细调试日志（PREF_VERBOSE_LOG / PREF_DEBUG_FACILITIES_ENABLED，默认关，内存环形缓冲 400 条，令牌/Authorization 脱敏，接入诊断报告与支持包）；external 版本器附加环境变量（PREF_ENVIRONMENT_VARIABLES，每行 KEY=VALUE，支持注释/export/引号/去重，仅 external 生效）；Unicode 路径折叠（7d3ae876b / 1b6923071：内部路径大小写与特殊编码变体识别、NFC/NFD 等价大小写冲突检测，ß 保持不展开）；任务级拉取待写入内存预算 PullerMaxPendingKiB（默认 32768 KiB、最小 16384 KiB，拉取队列无死锁排队与超大文件独占）；后台同步低优先级 SetLowPriority（默认关，daemon 动态调整/恢复进程优先级，健康检查与诊断支持包可观测）；回收站版本器按 versionCleanoutDays 清理最新副本（trashcan.Clean cleanByAgeAndSize 语义）；父级符号链接/junction 穿越防护（TraversesSymlink / TestDeleteBehindSymlink，覆盖本机写删改/分片/版本恢复与服务端写删改协同端点）；文件↔目录类型替换保护（TestSRConflictReplaceFileByDir，本地原文件或目录另存冲突副本）；冲突副本清理兼容 .sync-conflict- 与中文副本命名并共享 MaxConflicts 上限；连接方式设备级暂停（DeviceConfiguration.Paused，pairId 配对组任意一端暂停即阻止自动/实时并显示原因，强制启动可覆盖，手动不拦截）；连接方式/任务分组标签（DeviceConfiguration.Group / FolderConfiguration.Group，最长 40 字，UI 与诊断显示）；文件夹摘要统计（FolderSummary：本机/对端/需处理/已同步文件数与总大小、忽略规则条数，报告文本/侧栏详情/同步历史/daemon 与移动端摘要保留）；连接方式设备级收发限速（DeviceConfiguration.MaxSendKbps/MaxRecvKbps，多配对链路取最严、与任务/全局限速叠加取更严、受 LimitBandwidthInLan 开关约束）；连接方式设备级最大并发入站请求预算（DeviceConfiguration.MaxRequestKiB：客户端 x-lansync-link-pair 配对标识，服务端按设备预算与全局上限叠加取更严，留空/0 默认 32768 KiB、-1 不限、正数自定义，同设备排队不阻塞其他设备）；任务级本机文件监听开关（FolderConfiguration.FSWatcherEnabled：默认开启，关闭后不挂本机 fs.watch 仍接收对端实时通知，本机改动靠自动同步/定时重扫发现）；只读文件/目录写入兼容（model.inWritableDir / BasicFilesystem.Remove：只读文件覆盖删除先清只读属性重试，POSIX 只读父目录临时放宽并恢复，覆盖同步写盘/分片提交/回收站删除/重命名/服务端写删改协同/临时接收同名覆盖）。0.6.509 参考 lib/config 并发写入约束将对齐上限提升至 256（maxConcurrentWrites 允许 1~256 与 0 自动，默认推送 6 / 拉取 4 保持不变）。0.6.511 参考 Failed Items（folder.go pullErrors/scanErrors、folder_sendrecv.go tempPullErrors/newPullError、folder_summary.go PullErrors）：同步失败项持久化到库外 lan-vault-sync/lan-sync-failed-items.json（每任务上限 5000，含 kind/path/reason/firstAt/lastAt/attempts），子目录/文件扫描错误逐项收集、收尾校验失败回退该文件基线并记 verify 失败、成功路径/重命名/删除/冲突副本/恢复自动清除记录、全量同步清理未再现旧记录；同步报告输出失败项列表，失败项弹窗支持筛选、单路径/批量重试（onlyPaths）与手动移除，诊断报告与支持包 runtime.json 收录。0.6.512 参考 LocalAnnMCAddr / lib/beacon/multicast.go 与 Web GUI setAllFoldersPause：新增 IPv6 组播设备发现（默认 ff12::8384 跟随发现端口，自定义组/端口规范化校验，UDP6 加入各 IPv6 网卡、TTL=1 逐网卡发送、回环接收、公告 addrs 携带可用 IPv4/全局与 ULA IPv6、链路本地接收按网卡 IPv4→公告 IPv4→全局/ULA IPv6 解析、IPv6 URL 方括号兼容，设置页开关与地址输入默认开启、备份校验与诊断/支持包/调试统计接入）；侧栏工具栏新增全部暂停/全部继续（批量设置任务 paused 并持久化、运行中任务先暂停、恢复实时监听并界面刷新）。0.6.513 参考 FolderConfiguration.CheckPath / 9f7b4d410 文件夹健康检查（path-missing、path-not-directory、marker-missing 判定与登记标记记录、25 秒刷新节流、localStorage 多窗口同步、侧栏异常徽标/文件夹错误状态/详情、诊断与支持包 folderHealth）与提交 ed38528d7 无效文件名不计入待处理（invalidFiles/invalidBytes 独立统计、侧栏摘要「无效文件名 N 个（不计入需处理）」、诊断与支持包保留字段）。0.6.514 参考 FolderCompletion / FolderSummary.WatchError：文件夹摘要新增 completion 完成度百分比（Syncthing/Android LocalCompletion 口径）并在诊断摘要与旧记录回算；侧栏实时状态与诊断报告输出本机监听异常与重试倒计时（watchError/watchRetryAt/watchRetries）。0.6.515 参考 /rest/system/status 的 uptime/sys 输出插件会话运行时长与进程内存（process.memoryUsage RSS/JS 堆优先、performance.memory 回退），并参考 FolderSummary.ReceiveOnlyChangedFiles/Bytes 输出仅拉取本机变更数量/字节/删除数（排除无效文件名与已消失路径）。0.6.516 参考 /rest/system/status 的 connectionServiceStatus/lastDialStatus/discoveryErrors 输出本机服务监听状态、最近连接尝试与发现错误，接入侧栏详情、诊断报告与支持包。0.6.517 参考 /rest/system/error、/rest/system/error/clear 与支持包 errors.json 实现会话内系统错误环形缓冲、自动采集与手动清除，并接入侧栏角标、诊断报告与支持包。0.6.518 参考 /rest/system/log、/rest/system/log.txt、/rest/system/paths 与 /rest/system/version 新增系统运行日志内存环形缓冲（最多 1000 条，记录事件/调试/系统错误，since/级别/设施/关键字过滤与 log.txt 导出，脱敏令牌/密码）、日志窗口双视图与诊断入口，以及系统路径/版本快照并接入诊断报告与支持包 log-inmemory.txt/paths.json/version-platform.json。0.6.519 参考 /rest/cluster/pending/devices 与 /rest/cluster/pending/folders 新增待确认设备与待确认共享目录（设备身份头 x-lansync-device-id/x-lansync-device-name、令牌不匹配或未知共享根记录、重复访问累加尝试次数、忽略项只累加不重新待确认、7 天 TTL、待确认 50 条/已忽略 200 条上限、忽略/恢复/移除/清空、系统日志告警），接入侧栏局域网设备待确认入口与角标、待确认访问对话框、诊断报告章节、支持包 pending-access.json 与 runtime.pendingAccess。0.6.520 参考 /rest/stats/device 与 /rest/stats/folder 新增设备与文件夹统计（设备最多 100 台、会话间隔 60 秒合并、请求/连接次数、最近访问；任务最多 100 个、最近扫描/同步/最近文件与删除标记/成功失败/最近错误），持久化 localStorage 并接入侧栏/诊断/支持包。0.6.521 参考 /rest/db/completion?device=&folder= 新增对端完成度与总体同步进度：按最终计划中对端仍需拉取/删除的路径计算 remoteNeedFiles/remoteNeedBytes/remoteCompletion（本机/对端完成度沿用已同步字节 ÷ 需同步总字节口径），按设备/任务持久化 localStorage（最多 200 条），设备完成度只统计在线设备并忽略 0%/100% 后向下取整平均、还需文件/字节累加未暂停任务，总体进度对齐 getTotalSyncCompletion（本机 100% 直接取设备完成度，否则两者平均，无在线设备不展示）；接入同步面板顶部总体完成度、任务摘要对端完成度与对端还需、设备卡片对端完成度行、同步报告、诊断章节与支持包 completion.json/runtime.json。0.6.522 参考 /rest/db/ignores 与 Syncthing Android RestApi.getFolderIgnoreList/postFolderIgnoreList 新增根目录 .stignore 忽略规则编辑器（原文/展开规则/错误展示、路径命中测试、空规则删除 .stignore），接入侧栏入口、诊断报告与支持包 ignores.json/runtime.json ignoreSummary。0.6.523 参考 /rest/db/status 与 Syncthing Android FolderStatus / RestApi.getFolderStatus 新增每任务文件夹状态快照（状态/状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度与对端完成度、忽略规则、无效文件、仅拉取未回传、失败项、文件夹健康/监听异常；出错沿用上次统计），新增「文件夹状态」弹窗与侧栏摘要/入口，接入诊断报告章节与支持包 folder-status.json/runtime.json folderStatusSummary/folderStatus。0.6.524 参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files 弹窗新增每任务待处理项/对端还需/仅拉取本机变更清单（库外 local-state 每任务最新一份、最多 200 任务/每清单 20000 项；出错无新计划沿用上次并标记；不区分 progress/queued/rest 队列与块级字段），新增「待处理项」弹窗、侧栏摘要/入口与筛选刷新，接入诊断报告章节与支持包 need.json/runtime.json needSummary/needSnapshots。0.6.525 参考 /rest/db/browse 的全局目录树与 /rest/db/file 的 global/local/availability 单文件详情，在现有 src/api/lan-sync-file-index.ts、现有弹窗组件与侧栏入口新增只读「文件索引」浏览与「单文件详情」：索引由同步基线、最新待处理清单、失败项、历史版本与最近变更汇总（不重新扫描磁盘/网络），支持目录逐级浏览与路径筛选、单文件本机实时 stat/基线/待处理/失败项/历史版本/最近变更与复制详情；接入诊断报告章节与支持包 file-index.json/runtime.json fileIndexSummary/fileIndexSnapshots；文件级协议不记录目录/符号链接、块哈希与版本向量，不提供独立 HTTP 端点。",
        referenceVersion: "v2.2.1-rc.1-1-g3875bc416",
        referenceCommit: "3875bc416",
        unreferencedFeatures: "0.6.565：仍不迁移 Syncthing 块级协议、全局发现、中继与 Go 内部调度；本轮无新增不适用项。0.6.564：仍不迁移 Syncthing 块级协议、全局发现、中继与 Go 内部调度；本轮无新增不适用项。0.6.563：仍不迁移 Syncthing 块级协议、全局发现、中继与 Go 内部调度；本轮无新增不适用项。0.6.562：仍不迁移 Syncthing 块级协议、全局发现、中继、Go 内部调度/扫描元数据缓存与平台系统调用；近期只读接收/元数据快捷判定/临时文件创建提交无可直接复用的 JS 路径；0.6.561：不迁移 Syncthing 扫描错误告警/监控指标、扫描计划与块级协议；ENOENT/ENOTDIR 直接静默跳过且不产生待处理/失败项，权限不足等其他错误仍上报；0.6.559：不改变文件级协议与后续读取比对路径，快捷判定仅在哈希一致或 mtime≤2 秒且无相反证据时生效，仍不迁移块级协议/全局发现/中继等既有边界；0.6.558：无新增未纳入项（仍不迁移 Syncthing 块级协议/全局发现等既有边界）；0.6.557：无新增未纳入项（仍不迁移 Syncthing 块级协议/全局发现等既有边界）；0.6.556：无新增未纳入项（仍不迁移 Syncthing 块级协议/全局发现等既有边界）；0.6.555：仅对应用层 gzip+base64 请求/响应解压做体积上限与流式取消，不引入 Syncthing 块级文件协议、块哈希或原生 HTTP 内容编码协商；0.6.554：仅对 prepare-upload 请求体做协议边界校验，不改动其它端点 DTO 结构与既有文件传输格式；不迁移 Syncthing 块级协议/全局发现等既有边界。0.6.553：TLS 1.3 以可选开关提供（默认关闭保持旧客户端兼容），不做强制全局 TLS 1.3；不迁移 Syncthing 块级协议、块哈希与文件级传输格式改造等既有边界。0.6.552：无新增未纳入项；0.6.551：传输压缩为应用层 JSON 报文 gzip+base64，不实现 Syncthing 块级压缩协议、块哈希或文件内容压缩传输格式，不改文件级协议与版本；不迁移 Web GUI/独立 REST 端点/全局发现与中继/目录与符号链接同步/块级引擎/所有权/xattr/权限/稀疏文件等既有边界；0.6.550：仅实现浏览器端批量恢复交互与纯函数/API，不迁移 Syncthing Web GUI 页面路由、独立 /rest/folder/versions HTTP 端点、版本树目录分组节点与块级版本序列/版本元数据；不持久化后台发送任务（应用重启即清空）；0.6.549：发现缓存仅为会话内存只读快照，不落盘、不暴露令牌，不迁移 Syncthing 全局发现/中继缓存及 /rest/system/discovery 的 POST 清除接口；0.6.548 无新增未纳入项；0.6.547 无新增未纳入项； Syncthing 完整 P2P/QUIC/TLS 协议、中继与全局发现、集群管理、Web GUI 与块级差异/加密均不迁移；所有权/xattr/权限同步（SyncOwnership/SyncXattrs/IgnorePerms，本协议不传权限与扩展属性，等效始终忽略权限）、稀疏文件与块级拉取顺序/重用/块索引参数（DisableSparseFiles/BlockPullOrder/BlockIndexing/CrossFolderBlockReuse/Copiers/Hashers；CopyRangeMethod 仅迁移为本机历史版本归档/恢复的复制方式，不实现块级引擎）依赖块级引擎，不纳入文件级同步；版本目录不支持绝对路径或任务根外路径（FSPath 仅支持任务根内相对目录）与移动端内核 API 扫描（无原生改名/删除旧临时文件能力）不单独迁移；PullerDelayS/MaxFolderConcurrency/ProgressUpdateIntervalS/AutoNormalize/PullerPauseS/KeepTemporariesH/Receive Only/Send Only 作为现有局域网同步任务与全局设置字段实现，不新增模块或独立插件；设备发现已保留 UDP 广播开关/端口/间隔并在 0.6.512 迁移 IPv6 组播本地发现，不迁移全局发现/中继协议；空目录/目录条目与符号链接不单独同步（当前协议为文件级，只同步普通文件，不迁移 handleDir/handleSymlink）；announceLANAddresses、tempIndexMinBlocks、trafficClass、connectionLimitEnough/Max/Priority*、sendFullIndexOnUpgrade、crashReportingEnabled、relay/NAT/全局发现、xattr 过滤器（maxSingleEntrySize/maxTotalSize）、权限与块索引相关字段、FolderSummary 的 state/sequence/global与local增量事件字段等无对应语义或暂不迁移；DeviceConfiguration.Paused 在插件中按连接方式暂停实现，仅约束自动/实时同步（全局强制启动可覆盖、手动同步不拦截），FolderConfiguration.Paused 已由任务 paused 覆盖；DeviceConfiguration.Group 与 FolderConfiguration.Group 作为可选分组标签保存/展示，不改变同步拓扑；DeviceConfiguration.MaxRequestKiB 与 FolderConfiguration.FSWatcherEnabled 已分别按连接方式入站请求预算与任务本机监听开关迁移。Syncthing 的 Failed Items 为进程内 pullErrors/scanErrors 临时集合（重启或下次成功即清空，不提供按路径持久化与重试界面）；本插件改为按任务持久化失败项，支持跨重启保留、任务筛选/搜索、单路径与批量重试及手动移除，属增强实现。Web GUI 的全部暂停/继续已作为侧栏工具栏批量操作迁移，不提供 Web GUI 页面与单个文件夹卡片暂停 UI（各任务行已有暂停/继续能力）。Syncthing 的文件夹健康状态在同步循环内重新检查，本插件独立于同步运行定时与手动刷新；无同步时以红点文件夹错误覆盖空闲状态。无效文件名统计当前针对 Windows 非法路径，其他平台无此过滤。FolderSummary.NeedDeletes/ReceiveOnlyTotalItems 已在 0.6.523 的文件夹状态快照中基于最终计划按文件级协议输出（needDeletes 按计划中的 deleteRemote/remoteDeleted 计数，receiveOnlyTotalItems 为仅拉取未回传文件与删除之和）；目录/符号链接条目与块级版本序列 sequence/version/remoteSequence 及增量事件字段无对应语义仍未输出，也不暴露独立 /rest/db/status HTTP 端点。.stignore 忽略规则编辑以侧栏弹窗/诊断支持包形式提供，不暴露独立 /rest/db/ignores HTTP 端点；路径命中测试复用现有 glob 引擎并保持与运行时相同的合并顺序（任务黑名单在前、展开后的 .stignore 在后）。Syncthing /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files 已在 0.6.524 以任务最新清单弹窗、侧栏摘要与支持包 need.json 提供；文件级协议不区分 progress/queued/rest 运行队列与块级字段，不暴露独立 HTTP 端点。0.6.525 的 /rest/db/browse 文件索引与 /rest/db/file 单文件详情同样通过侧栏「文件索引…」弹窗、诊断报告与支持包 file-index.json 提供，不记录目录/符号链接、块哈希与版本向量。",
        newCommits: "0.6.565 参考既有提交 9e262d84d、733f63592（本地参考 HEAD 3875bc416 未变）；复核既有提交 b8a255cc9、f93306c81 已被现有实现覆盖；0.6.562 无新增上游提交（本地参考 HEAD 3875bc416 未变；逐条复核近期提交均已覆盖或不适用）；0.6.561 参考既有提交 c904140b3（fix: avoid warning on does-not-exist scan error；本地参考 HEAD 3875bc416 未变）；0.6.559 参考既有提交 f07853b51（verify local change before applying metadata shortcut；本地参考 HEAD 3875bc416 未变）；0.6.558 无新增上游提交（本地参考 HEAD 3875bc416 未变）；0.6.557 无新增上游提交（本地参考 HEAD 3875bc416 未变）；0.6.556 无新增上游提交（本地参考 HEAD 3875bc416 未变）；0.6.555 参考既有提交 fd129825b（解压前校验压缩报文长度与解压边界；本地参考 HEAD 3875bc416 未变）；0.6.554 参考既有提交 7eee65afc（对公开协议入站消息做合理边界校验；本地参考 HEAD 3875bc416 未变）；0.6.553 无新增提交（本地参考 HEAD 3875bc416 未变；本轮参考既有提交 9af3c75f3、e7b8efb41、718c411a5）；0.6.552 无新增提交（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416）；0.6.551 无新增提交（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416，复核 lib/config/compression.go 的 DeviceConfiguration.Compression 枚举）；0.6.550 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416，复核 gui/default/syncthing/folder/restoreVersions*.html 与 core/syncthingController.js Restore Versions 分组/筛选/mass action 逻辑）；0.6.549 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416，复核 lib/api/api.go /rest/system/discovery 与 gui/default/syncthing/core/ 调试弹窗）；0.6.548 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416）；0.6.547 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416）；0.6.545 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416）；0.6.545 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416）；0.6.544 无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416；已复核 1a6045572、718c411a5、394749ea）无新增（本地参考 HEAD 3875bc416 / describe v2.2.1-rc.1-1-g3875bc416；已复核 1a6045572、718c411a5、394749ea）",
        newFeatures: "0.6.565 支持包配置私钥字段脱敏（lanTempLocalSendTlsKey 等私钥类配置统一替换为“(已脱敏)”，隐私说明注明私钥已脱敏并提供 redactionChecks 自检）与空白/空引号外部版本命令报错（抛出「外部版本命令为空」，blankCommandErrors 自检）；0.6.562 无新增可迁移功能（复核页面/API 与同步引擎后无遗漏，详见审计说明）；0.6.561 同步扫描瞬时缺失容错（遍历子目录/文件 stat 遇到 ENOENT/ENOTDIR 静默跳过不再记扫描错误，权限等其他错误仍上报）与测试钩子 lanSyncWalkTransientMissingForTest；0.6.559 首轮同步同内容快捷判定安全修复（哈希一致按哈希、体积不同直接否、mtime≤2 秒才快捷、否则回退读取比对）与测试钩子 lanSyncFirstSyncFastSameContentForTest；0.6.558 无新增可迁移能力；0.6.557 无新增可迁移能力；0.6.556 无新增可迁移能力；0.6.555 gzip+base64 解压后字节上限（流式超限取消、回退校验与测试钩子）；0.6.554 prepare-upload 严格边界校验（文件清单/DTO/info 字段类型、长度、控制字符、保留键、端口与协议范围）与令牌映射原型污染防护；0.6.553 外发请求 User-Agent 与显式 Connection: close（9af3c75f3、e7b8efb41）；HTTPS 最小 TLS 版本配置与仅允许 TLS 1.3 开关（718c411a5）；0.6.552 无可直接迁移增量（本机/全局文件夹状态差异提示参考 Syncthing Android 5c156a91）；0.6.551 设备/连接方式/任务级传输压缩（never/metadata/always，应用层 gzip+base64 压缩与解压、压缩统计、诊断与支持包字段、任务与连接方式对话框压缩下拉）；0.6.550 历史版本批量恢复（按路径分组、名称与日期范围筛选、单文件单版本选择、最新/最早/全部不恢复批量选择、筛选剪除、确认批量恢复与失败清单）；0.6.549 发现缓存快照、调试中心发现缓存列表与复制缓存 JSON、诊断/支持包 discovery-cache.json；0.6.548 无可直接迁移增量；0.6.547 无可直接迁移增量；0.6.545 无可直接迁移增量；0.6.544 无可直接迁移增量（1a6045572 跨目录块复用属块级引擎不适用；718c411a5 强制 TLS1.3 未启用；394749ea 版本器 maxSize 已由 versionMaxSizeMb 覆盖；PullOrder 已由 transferOrder 覆盖）无可直接迁移增量（1a6045572 跨目录块复用属块级引擎不适用；718c411a5 强制 TLS1.3 未启用；394749ea 版本器 maxSize 已由 versionMaxSizeMb 覆盖；PullOrder 已由 transferOrder 覆盖）",
        newVersion: "无（仍 v2.2.1-rc.1-1-g3875bc416）",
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
        feature: "局域网同步运行条件 / 全局运行条件 / 持久暂停 / 设备级自定义同步条件 / 精确时间显示 / 配置备份密码加密 / 配置备份目录 / 配置备份字段扩展 / 详细调试日志与调试设施筛选 / external 版本环境变量 / 设备最近在线缓存 / 已知 Wi‑Fi SSID 缓存与白名单开关 / 已知 Wi‑Fi SSID 缓存与白名单开关 / 会话传输流量与速率统计 / 最近变更列表（RecentChanges）/ 文件夹完成度百分比 / 本机监听异常展示 / 运行状态（运行时长·内存占用·发现通道）/ 服务监听状态 / 最近连接尝试 / 发现错误（SystemStatus） / 系统错误日志 / 运行判定说明 / 待确认访问与待确认共享目录 / 设备最近访问与连接统计（DeviceStat lastSeen 缓存） / 对端完成度与总体同步进度（RemoteCompletion / LocalCompletion / getTotalSyncCompletion） / 根目录 .stignore 忽略规则编辑与路径测试（FolderIgnoreList / getFolderIgnoreList / postFolderIgnoreList） / 文件夹状态快照与详情窗口（/rest/db/status、FolderStatus） / 待处理项/对端还需/仅拉取本机变更清单（/rest/db/need、/rest/db/remoteneed、/rest/db/localchanged） / 文件索引浏览与单文件详情（/rest/db/browse、/rest/db/file） / 文件夹状态本机与全局不一致提示（FolderStatus） / 外发请求标识与连接关闭（共用局域网收发链路复核）",
        status: "included",
        note: "0.6.565 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮对照 Syncthing 9e262d84d 支持包配置脱敏补齐共用诊断模块的私钥字段脱敏，并共用空白/空引号外部版本命令校验与弹窗回车确认，无新增 Android 原生壳层功能。0.6.564 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增可迁移项；发送源文件不可读真实报错来自 LocalSend 既有提交 5db88c63，Android 端 shared:// 发送纳入同一可读性与大小校验。0.6.563 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：本轮无新增可迁移项；Android 原生壳层/服务/界面仍不迁移，校验失败自动重试沿用插件私有临时协议与网页互传实现。0.6.562 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变）：近期 095976dd 最低电量运行条件、42536471 设备分组、5eefac14/07d38db0 v2.2 配置字段、0dc36a34 冲突文件遍历缓存、24f79f81 新建目录校验错误、48bff968 组播锁释放均已由既有实现覆盖或属 Android 原生壳层；上游 d9ee0c9e/db94a566 于 2026-12-14 回退了 Android 自定义 HTTPS 证书功能，本插件保留 0.6.561 已校验的桌面端自定义证书能力并继续默认自动生成回退。0.6.561 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），参考既有提交 48ced123（feature: support custom https certificate）：新增自定义 HTTPS 证书配置 lanTempLocalSendCustomCert/Key/Fingerprint、PEM/DER 证书与 PEM 私钥归一化校验（自签、有效期、私钥匹配、SHA-256 指纹）、应用并重启 HTTPS 旁路、损坏自动回退自动证书与恢复自动生成；证书身份页新增「自定义 HTTPS 证书」卡片（来源徽标、证书/私钥选择、应用、错误提示、重置文案切换、证书来源行）与测试钩子 applyCustomLocalSendIdentityForTest / validateCustomLocalSendIdentityForTest，桌面 21 项与安卓 13 项实测通过；0.6.559 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），本轮无新增专属迁移项，桌面测试库与安卓模拟器回归通过；0.6.558 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），本轮无新增专属迁移项；0.6.557 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），参考既有 DeviceIdDialogFragment.kt 与 QRScannerActivity.java 实现设备 ID 二维码弹窗与扫码识图；0.6.556 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），参考既有 Rescan All 与 Undo ignoring devices and folders（无新增上游提交），在现有局域网同步侧栏工具栏新增「全部重扫」、待确认访问窗口新增「全部取消忽略」，并在独立测试库与安卓模拟器实测通过。0.6.555 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），本轮无可直接迁移增量；网页互传文件夹递归上传与压缩解压体积上限分别见 LocalSend 与 Syncthing 条目，已在安卓模拟器验证移动端插件钩子与相关界面无回归。0.6.554 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），本轮无可直接迁移增量；临时收发屏幕常亮（含安卓模拟器实测）与取消上传清理、prepare-upload 边界校验分别见 LocalSend 与 Syncthing 条目。0.6.553 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），本轮无可直接迁移增量；外发 User-Agent/Connection: close 与 HTTPS 仅允许 TLS 1.3 开关由 Syncthing 与 LocalSend 参考链路并入，移动端设置页同步显示该开关并可直接保存恢复。0.6.552 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f），参考本地提交 5c156a91 的文件夹状态显式提示：当任务本机文件数/字节与全局文件数/字节不一致时，侧栏摘要、文件夹状态报告/诊断与详情窗口显示「本机状态与全局不同 / 本机与全局不一致」提示，详情窗口本机卡新增与全局对比行并在 snapshot JSON 输出 localDiffersFromGlobal；目录数不参与差异判定，hasStats=false 或空快照不提示；仅展示提示，不改变同步/冲突处理策略。0.6.551 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），无新增 syncthing-android 专属可迁移能力；本轮传输压缩参考 Syncthing lib/config/compression.go，网页互传多网卡逐地址列表参考 LocalSend WebSharePage。 0.6.550 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252f 未变），无新增 syncthing-android 专属可迁移能力；本轮历史版本批量恢复见 Syncthing 条目，多设备/后台发送模式见 LocalSend 条目。0.6.549 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），无新增上游提交与 syncthing-android 专属可迁移能力；本轮发现缓存与发现调试日志、主动公告分别见 Syncthing 与 LocalSend 条目。0.6.548 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），无新增上游提交与可迁移能力；本轮拖拽发送、网页上传页与收藏弹窗关闭保护见 LocalSend 条目。0.6.546 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），无新增上游提交与可迁移能力；本轮 v3 握手、关闭接收取消活跃会话与过期暂存清理见 Syncthing / LocalSend 条目，未新增 syncthing-android 专属字段；0.6.545 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），无新增上游提交与可迁移能力；本轮匿名 TLS 发送者保护、自定义网页互传模板、prepare-upload 取消宽限与文本消息边界修复均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.544 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），无新增上游提交与可迁移能力；本轮设备方向可达性、/register 回拨探测、PIN/URL 错误脱敏、固定指纹 5 秒建连超时与设备列表 HTTPS 徽标均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.543 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮 Prometheus 运行指标参考 Syncthing 核心（见 Syncthing 条目），其余临时收发增强参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段；0.6.541 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 581a252fd 未变），无新增可迁移能力；本轮待接收单文件改名、本机网络接口预览与过滤规则编辑、连接排障均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.540 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮单次接收目录更改、PIN 随机生成/显示隐藏与进度速度/剩余时间/逐文件进度均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.539 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮收藏设备添加/编辑/自定义别名、接收历史详情与共享下载请求设备信息解析均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.538 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮待接收文件快捷重命名与网页地址/PIN 放大显示均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.537 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮设备身份验证、发现记录收藏/日志复制与网页互传二维码 PIN/待确认计数均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.536 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮设备发现记录与网页互传二维码均参考 LocalSend（见 LocalSend 条目），未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.535 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮后台服务快捷键默认关闭、外部存储默认路径与局域网同步数据子目录属于插件自有存储/默认值调整，不来自 Syncthing Android 上游，未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.534 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力；本轮任务级「未下载云盘占位文件不同步」为 Windows 云盘占位属性检测增强，不来自 Syncthing Android 上游，未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.533 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力，本轮共享下载确认、连接限额、文本消息 preview 与文件名清理均参考 LocalSend，未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.532 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力，本轮第三方互传 HTTP register 探测确认与 /24 子网回退扫描均参考 LocalSend，未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.531 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力，本轮第三方互传组播组与 v2 协议补齐均参考 LocalSend，未新增 syncthing-android 专属字段，既有同步能力保持不变；0.6.530 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力，本轮网页上传自动接收、网卡白/黑名单、发现超时与设备类型/型号四项均参考 LocalSend，既有同步能力保持不变（相关 Syncthing 核心 Introducer/AutoAcceptFolders 复核见 Syncthing 条目）；0.6.529 复核 Syncthing Android v2.2.1.0-rc.1（本地 HEAD 未变），无新增可迁移能力（相关 Syncthing 核心 Introducer/AutoAcceptFolders 复核见 Syncthing 条目），既有同步能力保持不变；0.6.528 复核 Syncthing Android v2.2.1.0-rc.1 近期提交，无新增可迁移能力（相关 Syncthing 核心提交 1a6045572/718c411a5/394749ea 与 PullOrder 复核见 Syncthing 条目），既有同步能力保持不变；0.6.527 同轮参考 LocalSend 为第三方局域网互传补齐 HTTPS/mTLS 双向自签证书与指纹固定（未新增 syncthing-android 专属字段，既有同步能力保持不变）；0.6.526 同轮参考 LocalSend 补齐临时收发 v2 发送端与双向取消/组播发现监听（未新增 syncthing-android 专属字段，既有同步能力保持不变）；0.6.485 对照 Syncthing Android v2.2.1.0-rc.1（提交 581a252fd）的 RunConditionMonitor / Constants 将运行条件按功能并入现有 lan-sync-runtime.ts 与任务设置，不新增模块目录或独立插件；0.6.486 补齐 PowerSource 的仅电池供电选项；0.6.491 参考 SettingsImportExportScreen.kt / SettingsSyncthingOptionsScreen.kt / SyncthingService.java 的配置导入导出与诊断支持包思路，在现有设置页、任务对话框与诊断窗口新增局域网同步配置备份（JSON 校验/合并仅 LAN 字段/旧格式兼容）、导入对话框与脱敏诊断支持包（README + 诊断报告 + 脱敏配置 + 运行态 zip）；0.6.492 参考 Syncthing Android 全局收发限速、清空全部历史版本（ClearStVersionPreference）与重置数据库能力，在现有设置页与诊断支持包补充全局默认发送/接收限速、清空全部历史版本、重置全部同步基线（保留用户文件）及全局限速备份校验与运行态快照；0.6.493 参考 SettingsSyncthingOptionsScreen.kt 的本地发现开关与 ConfigXml.java / Options.java 的 localAnnounceEnabled / localAnnouncePort 读取字段，在设置页新建设备发现开关、UDP 端口与广播间隔配置（默认开、39098、5 秒），并接入配置备份校验、诊断报告与支持包快照。0.6.497 参考 SettingsBehaviorScreen.kt 的 PREF_ALLOW_OVERWRITE_FILES 与 ShareActivity.CopyFilesTask 的覆盖/跳过语义：新增全局「临时接收同名覆盖」开关（lanTempOverwrite，默认关；开启后覆盖同名普通文件，目标为目录回退自动改名，设置页/侧栏收发面板/临时传送对话框均可切换并接入配置备份与诊断白名单）。0.6.499 参考 Constants.PREF_BACKUP_PASSWORD 与 SyncthingService 的配置导入导出密码流程：新增全局 lanSyncBackupPassword（仅保存在本机配置，不写入导出备份/诊断），导出配置备份时支持 PBKDF2-SHA256（150000 次）+ AES-GCM 加密信封，导入弹窗提供备份密码输入并支持加密备份解密（错误/空密码拒绝且不修改配置，明文备份继续兼容），设置页备份行提供备份密码输入与导出加密联动。0.6.500 将本轮新增的监听地址、始终视为局域网网段、工作空间最小磁盘余量与覆盖远端设备名称四个字段同步纳入 Android 风格配置备份（明文/加密信封）导出与导入规范化校验、脱敏诊断支持包与诊断报告，保持与 Syncthing 侧字段一致。0.6.501 参考 Constants.PREF_VERBOSE_LOG / PREF_DEBUG_FACILITIES_ENABLED：设置页新增全局「详细调试日志」开关（默认关闭，内存环形缓冲 400 条记录发现广播/收包、HTTP 直连/代理响应、远端网段校验、写时复制回退与外部版本命令细节，令牌/Authorization 自动脱敏，不落盘，关闭即清空；诊断报告新增章节，支持包 runtime.json 收录 verboseLog，配置备份白名单与 daemon 透传同步接入）；参考 PREF_ENVIRONMENT_VARIABLES 为任务级 external 版本器新增「版本环境」（每行 KEY=VALUE，支持 # 注释、空行、export 前缀、单双引号、非法键过滤与同名后者覆盖，附加到外部版本命令 env）。0.6.502 参考 Constants.PREF_CACHE_DEVICE_LASTSEEN_PREFIX 在现有设备发现/侧栏「局域网设备」面板新增最近在线设备缓存：收到 UDP 设备广播时写入 localStorage（仅设备 ID、名称、地址、端口、最后在线时间，不保存临时令牌），保留 30 天、最多 50 台；在线设备不重复展示，离线设备在「最近在线（离线缓存）」区展示相对最后在线时间，并支持复制历史地址；诊断报告与支持包 runtime 记录缓存清单。0.6.503 参考 Constants.PREF_OBJECT_PREFIX_DEVICE（设备级自定义同步条件 sc_device_<id>_custom_sync_conditions）与 PREF_SHOW_EXACT_TIMES：连接方式对话框为 agent 链路新增「条件」按钮与内联编辑表单（启用、仅 Wi‑Fi/有线、允许移动数据、允许计费 Wi‑Fi、允许漫游、SSID 白名单、电源条件、最低电量），按任务当前/解析后对端地址匹配链路（agent: 共享根匹配当前激活或唯一 agent 链路），仅约束自动/实时同步且跳过原因标注「设备「名称」：…」，手动同步仍可运行；设置页新增「同步时间显示精确时间」开关（lanSyncShowExactTimes，默认关闭），开启后侧栏最近同步/通知/触发时间显示完整 YYYY-MM-DD HH:mm:ss；两项接入配置备份白名单、诊断报告与支持包 runtime 记录。0.6.506 参考 SettingsRunConditionsScreen 与 RunConditionMonitor 全局运行条件：设置页新增「全局运行条件」总开关及全局网络（仅 Wi‑Fi/有线、允许移动数据、允许计费 Wi‑Fi、允许漫游、SSID 白名单）、全局电源（不限/仅充电/仅电池、最低电量、省电模式跳过、总同步关闭跳过、飞行模式仍尝试）、全局定时运行窗口（运行/休眠分钟），开启后先于任务级条件约束全部任务的自动/实时同步（跳过原因带「全局运行条件：」前缀，手动同步与全局强制启动/停止不受限）；参考 PREF_DEBUG_FACILITIES_ENABLED / STTRACE 为详细调试日志新增「调试设施筛选」（逗号分隔 http/connections/discovery/fs/versioner/dialer/copy，空=全部）；两项接入设置页回填保存、配置备份校验/导入导出、诊断报告、支持包 runtime.json 与 daemon 透传。0.6.508 参考 Constants.PREF_BACKUP_REL_PATH_TO_ZIP 与 SettingsImportExportScreen 的备份路径流程：设置页新增「配置备份目录」（lanSyncBackupDir，相对工作空间或绝对路径，留空保持浏览器下载），导出配置备份（明文/加密）与诊断支持包直接保存到该目录，导入弹窗可从目录读取最新一份配置备份；目录属于本机偏好，不写入导出备份、导入时保留，接入诊断报告与支持包 runtime backup。0.6.509 参考 Android 端已知 Wi‑Fi SSID 缓存与白名单逻辑：设置页新增「使用 SSID 白名单」开关（默认开启，关闭后全局与任务 SSID 白名单均不阻断同步）、任务级「使用 SSID 白名单」开关及「缓存当前 SSID」按钮，缓存最近 50 个已见 SSID 供勾选进入全局/任务白名单，白名单为空不限制；字段接入配置备份与诊断。0.6.513 参考 StatusFragment 的 onReceiveSystemStatus 在侧栏摘要/展开详情、诊断报告与支持包 runtime 新增本次会话上传/下载速率与累计流量统计。0.6.514 参考 RecentChangesActivity/RecentChangesScreen（/rest/events/disk 的 DiskEvent 语义）新增「最近变更」：合并记录非预览同步的新增/修改/删除文件，带任务名、相对位置、修改来源（本机/对端设备名）、动作、相对/精确时间（PREF_SHOW_EXACT_TIMES），实现 withoutUselessEvents 裁剪（空数据、被后续同路径删除覆盖的新增/修改、后续被删目录下的子项）、任务筛选、搜索、刷新/清空与点击非删除项打开本端文件，最多保留 100 条；参考 LocalCompletion 在文件夹摘要统计中新增 completion 完成度百分比（inSync/(inSync+need) 向下取整，0 字节或空目录 100%，仅剩待处理项 95%），并参考 FolderSummary.WatchError 在侧栏实时通道/异常徽标及诊断报告展示本机监听异常与重试倒计时。0.6.515 参考 StatusFragment 的 mUptime / mRamUsage / mAnnounceServer：新增当前插件会话运行时长（3d 04h 12m / 2h 05m / 12m 格式）、进程内存（process.memoryUsage RSS/JS 堆优先，performance.memory 回退）与发现通道活跃数/总数（IPv4 广播 + IPv6 组播），接入侧栏任务详情「运行状态」行、诊断报告「发现通道」「运行状态」行与支持包 runtimeStatus/discoveryChannels。0.6.516 参考 SystemStatus.java 的 connectionServiceStatus / lastDialStatus / discoveryErrors 字段：接入本机服务监听状态、最近连接尝试（直连/内核代理）与发现通道错误，显示在侧栏任务详情与诊断支持包。0.6.517 参考 RunConditionMonitor.getRunDecisionExplanation 新增「运行判定」说明（任务暂停/全局强制启停/不满足条件跳过/仅手动/允许原因/跟随运行条件），正向原因含网络类型、白名单 Wi-Fi、充电、电量与定时窗口，接入侧栏任务展开详情、诊断报告任务行与实时监听状态。0.6.518 参考 LogActivity（日志查看/切换与分享日志文件）与 SettingsTroubleshootingScreen（「打开日志」入口）：现有「局域网实时事件」窗口升级为「实时事件 / 系统日志」双视图（级别与关键字筛选、复制、导出 log.txt、清空），诊断对话框新增「查看系统日志」；支持包新增 log-inmemory.txt、paths.json、version-platform.json 并在 runtime.json 收录 systemPaths/versionPlatform/systemLogCount。0.6.519 参考 PendingDevice/PendingFolder/IgnoredFolder/RemoteIgnoredDevice 模型，在现有待确认访问窗口中展示待确认设备、待确认共享目录与已忽略项（名称/设备 ID/来源地址/尝试次数/时间），支持忽略、移除、恢复忽略与清空待确认，接入侧栏局域网设备工具栏徽标、诊断报告与支持包。0.6.520 参考 RestApi 的 DeviceStat lastSeen 缓存与设备统计面板，新增设备最近访问/会话连接时长/请求次数统计与任务文件夹统计，接入侧栏局域网设备卡片、任务详情「文件统计」行、诊断报告与支持包 stats.json/runtime.json。0.6.521 参考 RemoteCompletion.getTotalDeviceCompletion/getDeviceNeedBytes、LocalCompletion.getTotalFolderCompletion 与 RestApi.getTotalSyncCompletion 新增对端完成度与总体同步进度，设备卡片与同步面板顶部展示并接入诊断报告及支持包 completion.json/runtime.json。0.6.522 参考 /rest/db/ignores 与 Syncthing Android RestApi.getFolderIgnoreList/postFolderIgnoreList 新增根目录 .stignore 忽略规则编辑器（原文/展开规则/错误展示、路径命中测试、空规则删除 .stignore），接入侧栏入口、诊断报告与支持包 ignores.json/runtime.json ignoreSummary。0.6.523 参考 /rest/db/status 与 Syncthing Android FolderStatus / RestApi.getFolderStatus 新增每任务文件夹状态快照（状态/状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度与对端完成度、忽略规则、无效文件、仅拉取未回传、失败项、文件夹健康/监听异常；出错沿用上次统计），新增「文件夹状态」弹窗与侧栏摘要/入口，接入诊断报告章节与支持包 folder-status.json/runtime.json folderStatusSummary/folderStatus。0.6.524 参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files 弹窗新增每任务待处理项/对端还需/仅拉取本机变更清单（库外 local-state 每任务最新一份、最多 200 任务/每清单 20000 项；出错无新计划沿用上次并标记；不区分 progress/queued/rest 队列与块级字段），新增「待处理项」弹窗、侧栏摘要/入口与筛选刷新，接入诊断报告章节与支持包 need.json/runtime.json needSummary/needSnapshots。0.6.525 参考 /rest/db/browse 的全局目录树与 /rest/db/file 的 global/local/availability 单文件详情，在现有 src/api/lan-sync-file-index.ts、现有弹窗组件与侧栏入口新增只读「文件索引」浏览与「单文件详情」：索引由同步基线、最新待处理清单、失败项、历史版本与最近变更汇总（不重新扫描磁盘/网络），支持目录逐级浏览与路径筛选、单文件本机实时 stat/基线/待处理/失败项/历史版本/最近变更与复制详情；接入诊断报告章节与支持包 file-index.json/runtime.json fileIndexSummary/fileIndexSnapshots；文件级协议不记录目录/符号链接、块哈希与版本向量，不提供独立 HTTP 端点。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-26T19:48",
        referencedFeatures: "0.6.565：无新增 Android 原生功能；共用支持包私钥字段脱敏、空白/空引号外部版本命令校验与弹窗回车确认回归；0.6.564：本轮无新增可迁移 Android 原生或运行条件功能；移动端共享存储发送纳入源文件可读性与大小校验；0.6.563：本轮无新增可迁移 Android 原生或运行条件功能；0.6.562：本轮无新增可迁移界面/运行条件功能（既有电量/网络/漫游/分组/配置备份/自定义证书已覆盖；记录上游自定义证书回退说明）；0.6.561：第三方互传自定义 HTTPS 证书（参考既有提交 48ced123）——lanTempLocalSendCustomCert/Key/Fingerprint 配置、normalizeLocalSendCertificateInput（PEM/DER→PEM）、normalizeLocalSendPrivateKeyInput、validateCustomLocalSendIdentity（自签/有效期/私钥匹配/SHA-256 指纹）、applyCustomLocalSendIdentity（保存配置、清错误、更新 TLS 指纹缓存并重启 HTTPS）、损坏配置回退自动生成并记录 customError、reset 清自定义并生成新 RSA-2048 自动证书；证书身份页自定义 HTTPS 证书卡片（data-lansec-source/input/cert/key/certs-btn/key-btn/file/custom-apply/customerr/reset 与「证书来源」行）；LocalSendIdentityDetails 新增 custom/customConfigured/customError；测试钩子 validateCustomLocalSendIdentityForTest / applyCustomLocalSendIdentityForTest；0.6.559：复核 Syncthing Android v2.2.1.0-rc.1（HEAD 581a252fd 未变），无新增可迁移能力，桌面测试库与安卓模拟器回归通过；0.6.558：复核 Syncthing Android v2.2.1.0-rc.1（HEAD 581a252f 未变），无新增可迁移能力；0.6.557：设备 ID 二维码弹窗与扫码识图（参考 DeviceIdDialogFragment.kt / QRScannerActivity.java）——openLanDeviceIdDialog 展示设备名称、当前设备徽标、只读设备 ID、复制与二维码，支持分离窗口重建；侧栏「局域网设备」本机「我的设备 ID」与最近/收藏/在线「设备 ID」、设备发现记录「设备 ID」均接入；离线 jsQR 图片解码（src/vendor/jsQR.js，自动缩放重试）与 parseLanScannedQrPayload 解析 syfe-lan/syfe-temp/http(s)/host:port/裸设备 ID（本机/在线设备/发现记录解析最佳地址与令牌），任务连接串「识图」与临时收发「扫码识图」回填连接信息；测试钩子 lanDeviceIdDialogOpenForTest/lanDeviceIdDialogSnapshotForTest/lanQrScanParseForTest/lanQrDecodeImageForTest/lanQrDecodeSelfTestForTest；0.6.556：全部重扫（参考 Syncthing Android Rescan All）——局域网同步侧栏工具栏在刷新前新增 data-action=\"rescan-all\" 图标按钮（#iconSearch），rescanAll() 跳过运行中任务、逐任务调用 previewOne(id,true) 返回布尔并保留原选择，汇总成功数/计划项数与失败任务名，空任务/全部运行中给出提示；全部取消忽略（参考 Syncthing Android Undo ignoring devices and folders）——lan-sync-pending.ts 新增 restoreAllLanIgnoredPending() 清空 ignoredDevices/ignoredFolders 并派发 pending 事件，待确认访问窗口底部新增 #syfe-lanpending-restore-all「全部取消忽略」按钮，按已忽略总数禁用/启用，确认后提示设备与目录数量并刷新。0.6.555：复核 Syncthing Android v2.2.1.0-rc.1（HEAD 581a252f 未变），无新增专属界面/能力；在安卓模拟器验证新钩子与移动端临时传送界面、无横向溢出。0.6.554：复核 Syncthing Android v2.2.1.0-rc.1（HEAD 581a252f 未变），无新增专属界面/能力；在安卓模拟器验证临时收发进行中屏幕常亮申请与完成/取消后释放、移动端设置与收发面板无回归。0.6.553：复核 Syncthing Android v2.2.1.0-rc.1（HEAD 581a252f 未变），无新增可迁移界面/能力；验证移动端设置页局域网同步深链直接进入内容页并显示/保存 TLS 1.3 开关，剪贴板发送 UI 与后台任务重试在安卓模拟器通过。0.6.552：本机/全局文件夹状态不一致显式提示（参考本地提交 5c156a91，FolderStatus）——lanFolderStatusLocalDiffers(snap) 判定 hasStats!==false 且本机/全局文件数或字节不一致（目录数不参与），formatLanFolderStatusBrief 与 LanFolderStatusSummary 追加「本机状态与全局不同 / 本机与全局不同 N」，文件夹状态窗口本机卡新增「与全局对比：一致/不一致（全局 …）」行、顶部提示条 data-folder-status-local-differs=\"1\" 与 snapshot JSON localDiffersFromGlobal 字段；诊断报告输出差异行；测试钩子 lanFolderStatusLocalDiffersForTest。0.6.551 本轮无新增 syncthing-android 专属能力（传输压缩见 Syncthing 条目；网页互传多网卡逐地址列表见 LocalSend 条目）；0.6.550 本轮无新增 syncthing-android 专属能力（历史版本批量恢复见 Syncthing 条目；多设备/后台发送与发送模式见 LocalSend 条目）；0.6.549 本轮无新增 syncthing-android 专属能力（发现缓存快照见 Syncthing 条目；发现调试日志、主动公告与调试中心第三页签见 LocalSend 条目）；0.6.548 本轮无新增 syncthing-android 专属能力（HTTP 请求日志、证书身份调试与 v3 握手探测见 LocalSend 条目）；0.6.547 本轮无新增 syncthing-android 专属能力（拖拽发送、网页上传页与收藏弹窗关闭保护见 LocalSend 条目）；0.6.546 本轮无新增 syncthing-android 专属能力（v3 握手、关闭接收取消会话、过期暂存清理与文本溢出加固见 LocalSend / Syncthing 条目）；0.6.545 本轮无新增 syncthing-android 专属能力（匿名发送者保护、自定义网页模板等增强见 LocalSend 条目）；0.6.544 本轮无新增 syncthing-android 专属能力；RunConditionMonitor 风格的自动/实时同步运行条件：持久暂停、仅 Wi‑Fi/有线、允许移动数据、允许计费 Wi‑Fi、允许漫游、SSID 白名单、电源条件（不限/仅充电/仅电池供电）、最低电量阈值、距上次同步最小间隔；条件不满足时跳过并记录原因、30 秒后重试；实时同步防抖时间可配置；配置备份导出/导入（仅局域网字段、schema 与字段值校验、旧 lanLinks 裸数组/共享根缺 id 兼容、全局收发限速 0~1000000 校验、导入失败给出原因且不修改配置）与脱敏诊断支持包（zip 包含 README.txt / diagnostics.txt / config.redacted.json / runtime.json，令牌密码统一脱敏，runtime 记录 globalRateLimitsKbps）；全局默认发送/接收限速设置；清空全部历史版本（ClearStVersionPreference）与重置全部同步基线（不删除用户文件，参考重置数据库）；设备发现开关（本地发现开关）、UDP 端口与广播间隔设置，及其备份/诊断支持；临时接收同名覆盖（allow overwrite files，默认关，开启后覆盖同名普通文件，目录仍自动改名），设置页/侧栏收发面板/临时传送对话框可切换，配置备份与诊断白名单收录；已知 Wi‑Fi SSID 缓存（最多 50 条）与全局/任务级 SSID 白名单开关（全局默认开启，白名单为空不限制）；配置备份密码加密（PREF_BACKUP_PASSWORD，PBKDF2-SHA256 150000 次 + AES-GCM，导出加密/导入解密，密码仅存本机、不写入备份/诊断，明文备份兼容）；配置备份与诊断进一步收录监听地址、始终视为局域网网段（IPv4/IPv6 CIDR 规范化）、工作空间最小磁盘余量（MB/百分比，非法值拒绝导入）与连接时覆盖远端设备名称开关，并对加密备份同样生效；新增全局详细调试日志开关（PREF_VERBOSE_LOG / PREF_DEBUG_FACILITIES_ENABLED，默认关、内存 400 条环形缓冲、敏感文本脱敏、诊断/支持包输出、关闭清空）；新增任务 external 版本器环境变量（PREF_ENVIRONMENT_VARIABLES，KEY=VALUE 解析/规范化/去重，仅 external 生效）；最近在线设备缓存（PREF_CACHE_DEVICE_LASTSEEN_PREFIX：localStorage 保存设备 ID/名称/地址/端口/最后在线时间，不保存临时令牌，30 天过期、最多 50 台，侧栏局域网设备面板离线缓存区展示与复制历史地址，诊断报告/支持包收录）。设备级自定义同步条件（PREF_OBJECT_PREFIX_DEVICE：连接方式里的 agent 链路可启用仅 Wi‑Fi/有线、移动数据、计费 Wi‑Fi、漫游、SSID 白名单、仅充电/仅电池、最低电量，仅约束命中链路的自动/实时同步、跳过原因带设备名，手动同步不受限）；精确时间显示开关（PREF_SHOW_EXACT_TIMES：设置页默认关闭，开启后侧栏同步时间显示 YYYY-MM-DD HH:mm:ss）；全局运行条件（SettingsRunConditionsScreen 对应全部自动/实时同步的前置网络/电源/总同步/省电/飞行模式/定时窗口门禁，缺省宽松；全局强制启动可覆盖，手动同步不受限）；STTRACE 调试设施筛选（http/connections/discovery/fs/versioner/dialer/copy，按日志类别过滤详细调试日志）。配置备份目录（PREF_BACKUP_REL_PATH_TO_ZIP：lanSyncBackupDir 留空走浏览器下载，相对工作空间或绝对路径直接保存配置备份与诊断支持包，导入弹窗读取目录最新备份，本机偏好不写入导出备份）。0.6.513 参考 StatusFragment onReceiveSystemStatus：会话内局域网同步 HTTP 请求/响应字节累计与 2 秒滑动速率（请求成功/失败计数、格式化与诊断支持包输出，不落盘）。0.6.514 参考 RecentChangesActivity/RecentChangesScreen 与 LocalCompletion、FolderSummary.WatchError：新增最近变更对话框（筛选/搜索/精确时间/裁剪/打开本端文件，数据源为现有同步报告新增/修改/删除/重命名/冲突副本）与完成度百分比、本机监听异常徽标及诊断输出。0.6.515 参考 StatusFragment 的 mUptime/mRamUsage/mAnnounceServer：输出插件会话运行时长、进程内存（RSS/JS 堆）与发现通道活跃/总数（IPv4 广播 + IPv6 组播），接入侧栏任务详情、诊断报告与支持包 runtimeStatus/discoveryChannels。0.6.516 参考 SystemStatus 的 connectionServiceStatus/lastDialStatus/discoveryErrors 接入侧栏「最近连接」与诊断支持包。0.6.517 参考 RunConditionMonitor.getRunDecisionExplanation 输出自动/实时同步运行判定与正向原因说明，并接入侧栏任务详情与诊断支持包。0.6.518 参考 LogActivity / SettingsTroubleshootingScreen 的日志查看入口新增「实时事件/系统日志」双视图切换、级别筛选、复制与导出 log.txt、系统日志清除与诊断窗口入口，并在支持包输出 log-inmemory.txt、paths.json、version-platform.json 与 runtime.json 快照。0.6.519 参考 PendingDevice/PendingFolder/IgnoredFolder/RemoteIgnoredDevice 模型新增待确认访问管理窗口（待确认设备/待确认共享目录/已忽略三区，忽略/恢复/移除/清空、尝试次数与来源地址展示），侧栏局域网设备工具栏新增待确认入口与红色数量角标，数据接入诊断报告、pending-access.json 与 runtime.pendingAccess。0.6.520 参考 RestApi 的 DeviceStat lastSeen 缓存新增设备会话（60 秒间隔合并）、累计连接/请求次数、最近访问与任务扫描/同步/最近文件/失败统计，持久化 localStorage，接入局域网设备卡片与任务详情、诊断报告及支持包 stats.json/runtime.json。0.6.521 参考 RemoteCompletion.getTotalDeviceCompletion/getDeviceNeedBytes、LocalCompletion.getTotalFolderCompletion、RestApi.getTotalSyncCompletion 与 DevicesAdapter/MainActivity 完成度展示：对端完成度忽略 0%/100% 后向下取整平均、还需文件/字节累加未暂停任务（无 folder 视为 100%），本机总完成度忽略暂停与 100% 任务，总体进度在本机 100% 时直取设备完成度否则向下取整取平均、无在线设备返回 -1 不展示；记录按设备/任务持久化 localStorage（最多 200 条），接入同步面板顶部总体完成度、任务摘要对端完成度、设备卡片完成度行、同步报告、诊断报告与支持包 completion.json/runtime.json。0.6.522 参考 /rest/db/ignores 与 Syncthing Android RestApi.getFolderIgnoreList/postFolderIgnoreList 新增根目录 .stignore 忽略规则编辑器（原文/展开规则/错误展示、路径命中测试、空规则删除 .stignore），接入侧栏入口、诊断报告与支持包 ignores.json/runtime.json ignoreSummary。0.6.523 参考 /rest/db/status 与 Syncthing Android FolderStatus / RestApi.getFolderStatus 新增每任务文件夹状态快照（状态/状态变化时间、本机/对端/全局/已同步/需处理文件数与字节、待删除项、完成度与对端完成度、忽略规则、无效文件、仅拉取未回传、失败项、文件夹健康/监听异常；出错沿用上次统计），新增「文件夹状态」弹窗与侧栏摘要/入口，接入诊断报告章节与支持包 folder-status.json/runtime.json folderStatusSummary/folderStatus。0.6.524 参考 /rest/db/need、/rest/db/remoteneed、/rest/db/localchanged 与 Web GUI Needed / Out of Sync Items / Local Changed Files 弹窗新增每任务待处理项/对端还需/仅拉取本机变更清单（库外 local-state 每任务最新一份、最多 200 任务/每清单 20000 项；出错无新计划沿用上次并标记；不区分 progress/queued/rest 队列与块级字段），新增「待处理项」弹窗、侧栏摘要/入口与筛选刷新，接入诊断报告章节与支持包 need.json/runtime.json needSummary/needSnapshots。0.6.525 参考 /rest/db/browse 的全局目录树与 /rest/db/file 的 global/local/availability 单文件详情，在现有 src/api/lan-sync-file-index.ts、现有弹窗组件与侧栏入口新增只读「文件索引」浏览与「单文件详情」：索引由同步基线、最新待处理清单、失败项、历史版本与最近变更汇总（不重新扫描磁盘/网络），支持目录逐级浏览与路径筛选、单文件本机实时 stat/基线/待处理/失败项/历史版本/最近变更与复制详情；接入诊断报告章节与支持包 file-index.json/runtime.json fileIndexSummary/fileIndexSnapshots；文件级协议不记录目录/符号链接、块哈希与版本向量，不提供独立 HTTP 端点。",
        referenceVersion: "v2.2.1.0-rc.1",
        referenceCommit: "581a252fd",
        unreferencedFeatures: "0.6.565：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.564：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.563：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书选择器/MulticastLock；本轮无新增不适用项。0.6.562：仍不迁移 Android 原生 Activity/Fragment/前台服务/证书文件选择器/MulticastLock 实现；上游回退其 Android 自定义证书后，本插件保留桌面端证书配置但不引入 Android 原生信任库或关闭校验；0.6.561：不迁移 Syncthing Android 原生证书文件选择器、Fragment、界面与前台服务；仅接受自签 PEM/DER 证书与 PEM 私钥，不引入自定义信任库或关闭客户端证书校验；移动端无桌面加密能力时证书身份页仍显示不可用空态提示；0.6.558：无新增未纳入项（仍不迁移 Android 原生 Fragment/界面与前台服务）；0.6.557：仅支持选择本地二维码图片离线解码，不迁移 Android 原生相机权限/实时取景与 Fragment，不采用 Syncthing 设备 ID 格式（沿用现有 dev… 设备 ID）；0.6.556：无新增未纳入项（仍不迁移 Android 原生 Fragment/界面与前台服务）；0.6.555：无新增未纳入项（仍不迁移 Android 原生 Fragment/界面与前台服务）；0.6.554：无新增未纳入项（仍不迁移 Android 原生 Fragment/界面与前台服务）；0.6.553：无新增未纳入项（仍不迁移 Android 原生 Fragment/界面与前台服务）；0.6.552：差异提示仅做界面与报告提示，不改变同步策略与冲突处理；不迁移 Android 原生 Fragment/界面与前台服务；0.6.551 无新增未纳入项；0.6.550 无新增未纳入项；0.6.549 无新增未纳入项； Android 前台服务/通知渠道、Root 模式、原生 Kotlin 界面、Syncthing 原生协议与完整 App 设置页结构不迁移；运行条件跨平台（Windows/macOS/Linux/Android）以现有运行时能力与测试 mock 实现；设备发现字段已在 0.6.493 迁移本地发现开关/端口/间隔，IPv6 组播本地发现已在 Syncthing 0.6.512 条目迁移，不迁移原生发现协议；allow overwrite files 仅用于局域网临时传送同名接收，不改变同步任务冲突策略；start service on boot 已由 lanSyncOnStartup/自动连接近似覆盖，broadcast service control 为 Android 服务专属不适用；全局运行条件缺省关闭并在任务自动/实时入口统一前置评估，手动同步不受限；实验设置 Tor/SOCKS/HTTP 代理因局域网直连与设备隧道场景无对应语义不迁移；ResetDeltas 属块级增量索引，当前文件级同步无对应结构不迁移。StatusFragment 的 announce server 为全局发现服务器连接数，本插件不接入全局发现服务器，以本机发现通道（IPv4 广播/IPv6 组播）活跃/总数映射；RAM 为思源渲染进程内存而非独立服务进程。FolderIgnoreList 仅做侧栏编辑器、路径测试与诊断支持包记录，不提供独立移动端 REST API。FolderStatus 的目录/符号链接、块级 sequence/version/remoteSequence 字段因文件级协议不适用未迁移；文件夹状态快照通过侧栏详情/弹窗、诊断报告与支持包 folder-status.json 提供，不暴露独立移动端 REST API。0.6.524 待处理项/对端还需/仅拉取本机变更清单为跨端共用能力（侧栏摘要/弹窗/诊断与支持包 need.json），不提供 Android 专属界面或独立移动端 REST API。0.6.525 文件索引浏览与单文件详情参考 Syncthing /rest/db/browse、/rest/db/file，经现有弹窗/侧栏/诊断与支持包提供，不提供 Android 专属界面或独立移动端 REST API。",
        newCommits: "0.6.565 无新增上游提交（本地参考 HEAD 581a252fd 未变）；共用支持包脱敏对照 Syncthing 既有提交 9e262d84d 实现；0.6.562 无新增上游提交（本地参考 HEAD 581a252fd 未变；复核近期提交均已覆盖，上游 d9ee0c9e/db94a566 回退 Android 自定义 HTTPS 证书，本地保留）；0.6.561 参考既有提交 48ced123（feature: support custom https certificate；本地参考 HEAD 581a252fd 未变）；0.6.558 无新增上游提交（本地参考 HEAD 581a252f 未变）；0.6.557 无新增上游提交（参考既有 DeviceIdDialogFragment.kt 与 QRScannerActivity.java；本地参考 HEAD 581a252f 未变）；0.6.556 无新增上游提交（参考既有 Rescan All / Undo ignoring devices and folders；本地参考 HEAD 581a252f 未变）；0.6.555 无新增提交（本地参考 HEAD 581a252f 未变）；0.6.554 无新增提交（本地参考 HEAD 581a252f 未变）；0.6.553 无新增提交（本地参考 HEAD 581a252f 未变）；0.6.552 新增参考提交 5c156a91（本地文件夹状态与全局状态不一致时显示显式提示；本地参考 HEAD 581a252f）；0.6.551 无新增（本地参考 HEAD 581a252f / describe v2.2.1.0-rc.1）；0.6.550 无新增（本地参考 HEAD 581a252f / describe v2.2.1.0-rc.1）；0.6.549 无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）；0.6.548 无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）；0.6.547 无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）；0.6.546 无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）；0.6.545 无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）；0.6.544 无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）无新增（本地参考 HEAD 581a252fd / describe v2.2.1.0-rc.1）",
        newFeatures: "0.6.565 无新增 Android 原生能力（共用支持包私钥脱敏、空外部版本命令校验与弹窗回车确认回归）；0.6.562 无新增可迁移能力（记录上游 2026-12-14 回退自定义 HTTPS 证书及本地保留说明）；0.6.561 自定义 HTTPS 证书（PEM/DER 证书与 PEM 私钥校验、应用并重启 HTTPS 旁路、损坏回退自动生成与提示、恢复自动生成、证书来源与指纹展示）及测试钩子；0.6.559 无新增可迁移能力（桌面测试库与安卓模拟器回归通过）；0.6.558 无新增可迁移能力；0.6.557 设备 ID 二维码弹窗与离线图片扫码识图解析；0.6.556 全部重扫与待确认全部取消忽略；0.6.555 无新增可迁移增量；0.6.554 无新增可迁移增量；0.6.553 无新增可迁移增量；0.6.552 文件夹状态本机/全局不一致提示（纯函数判定、侧栏摘要、文件夹状态详情卡片/顶部提示条/snapshot JSON localDiffersFromGlobal、诊断报告差异行）；0.6.551 无可直接迁移增量（传输压缩参考 Syncthing，网页互传多网卡逐地址列表参考 LocalSend）；0.6.550 无可直接迁移增量（历史版本批量恢复参考 Syncthing，多设备/后台发送参考 LocalSend）；0.6.549 无可直接迁移增量（发现缓存与发现调试能力分别参考 Syncthing 与 LocalSend）；0.6.548 无可直接迁移增量；0.6.547 无可直接迁移增量；0.6.546 无可直接迁移增量；0.6.545 无可直接迁移增量；0.6.544 无可直接迁移增量无可直接迁移增量",
        newVersion: "无（仍 v2.2.1.0-rc.1）",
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
        feature: "局域网临时传送对齐（接收 PIN / 发送与接收 SHA-256 校验 / 持久化接收历史 / 收藏设备与仅自动接收收藏设备 / 发现广播 PIN 与发送者标识 / v2 兼容接收服务端与组播公告 / 接收前逐文件跳过与重命名 / 快捷文本发送 / 发送完成自动关闭 / v2 发送端（prepare-upload/upload/cancel）/ 双向取消会话通知 / LocalSend 组播发现监听 / HTTPS 旁路服务与 mTLS 双向证书 / 证书指纹固定与 HTTPS 发现公告 / v2.2 Download API 共享下载（prepare-download/download 服务端与客户端）/ 收藏设备协议与指纹保存及发送前校验 / register 64KB 与 prepare-upload 64MB JSON 请求体限制 413）/ Web Share 网页互传（上传/下载/403 页面、/i18n.json、HTTPS 旁路免客户端证书访问） / 网页上传自动接收（lanTempWebShareAutoAccept） / 发现网卡白名单与黑名单（networkWhitelist/networkBlacklist） / 在线设备发现超时（discoveryTimeout） / 临时传送设备类型与型号（deviceType/deviceModel） / 自定义第三方互传 IPv4 组播地址与 IPv6 组播（lanTempLocalSendMulticastGroup、ff12::fd3a:e420） / 组播公告突发（100/500/2000ms，announce 标记） / v2 单会话槽位 409 / mTLS 客户端证书指纹绑定 403 / 文件名 NFC 规范化 / 校验失败最多 3 次重试与发送端 422 同令牌重试 / HTTP register 探测确认与 /24 子网回退扫描 / 共享下载请求待确认与自动接受（lanTempWebShareDownloadAutoAccept） / v2 文本消息内联 preview 与接收历史文本条目 / HTTP 连接限额（总 64、单 IP 8、回环仅计总数、IPv4-mapped 归一） / 文件名清理规则增强（NFC/非法字符/尾部点空格/Windows 保留设备名/UTF-8 255 字节截断/空名回退 untitled） / 设备发现记录与最佳通道选择（通道状态/观察日志/已验证 HTTPS 优先级） / 网页互传二维码弹窗与分离窗口缓存 / 设备身份验证页（联合证书指纹排序拼接、SHA-256 前 128 位、260 个 Material 图标字母表、4 列 16 图标与文本模式） / 发现记录收藏与取消收藏、复制日志 / 网页互传二维码内嵌 PIN、弹窗密钥行与待确认下载请求实时计数 / 待接收文件快捷重命名（计数器前缀/零填充/排序、随机 UUID、重置）/ 网页地址与 PIN 放大显示（URL/PIN/待确认下载计数） / 收藏设备手动添加/编辑与自定义别名（FavoriteEditDialog/FavoritesDialog：地址/端口/连接码探测添加、名称/地址/端口编辑、取消收藏，customAlias 不被自动发现覆盖） / 接收历史单条文件详情与打开接收目录（FileInfoDialog/ReceiveHistoryPage） / 共享下载待确认请求 User-Agent 设备信息解析（UserAgentAnalyzer） / 单次接收目标目录更改（ReceiveOptionsPage destination / destDir / 更改接收目录弹窗） / PIN 随机生成与显示隐藏（PinDialog / generateLanTempPin） / 接收与发送进度速度、剩余时间、逐文件进度与用时（ProgressPage / computeLanTempProgressStats） / 待接收单文件改名与逐文件状态（FileNameInputDialog：非法文件名/路径分隔符/保留名/长度校验、扩展名沿用、跳过禁用改名、原名/已重命名/已跳过状态） / 本机网络接口预览与过滤规则编辑（NetworkInterfacesPage：逐网卡地址/使用中/忽略原因、未过滤/白名单/黑名单模式、IPv4/IPv6/* 通配规则校验、移动端空状态提示） / 连接排障（TroubleshootPage：4 项状态检查、Windows 防火墙 4 条放行命令复制/管理员执行/打开设置、3 条常见问题、移动端隐藏防火墙区块） / 发现调试日志与主动公告（DiscoveryDebugPage） / 发现缓存查看（/rest/system/discovery） / 发送模式 single/multiple 与多设备后台发送任务（SendMode.multiple / startSession background） / 网页互传多网卡逐地址入口列表（WebSharePage：逐 IP 复制/二维码/放大显示） / 更新后接收页 what's new 横幅 / 随机设备别名与系统名称 / 失败发送任务重试 / 关闭网页互传时自定义 403 模板 / 剪贴板粘贴发送 / 外发 User-Agent 与显式 Connection: close / 网页互传安全响应头加固 / 临时收发屏幕常亮与释放 / 取消上传清理与迟到落盘防护 / 网页上传页文件夹递归上传 / 接收取消二次确认（CancelSessionDialog） / 传送完成 3 秒自动关闭倒计时（ProgressPage autoFinish）",
        status: "included",
        note: "0.6.565 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变），参考既有提交 39584ae2（按 Enter 确认文件名修改）为快捷重命名前缀输入框与收藏设备添加/编辑表单补齐 Enter 确认（IME 组合输入不触发）；复核既有提交 a6ee93b5（链路本地 IPv6 通道排序）、80816a3d（无扩展名重命名不添点）、f5e1e667（重命名零填充宽度）、b6225263（上传失败恢复按钮）与 c833d501（收藏编辑弹窗滚动）均已由既有实现覆盖；支持包 config.redacted.json 的私钥字段同时纳入脱敏（对照 Syncthing 9e262d84d）。0.6.564 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变），参考既有提交 5db88c63（发送源文件不可读时真实报错而非按空文件成功，覆盖上传与共享下载流错误传播）：新增发送前/上传前源文件可读性与大小一致性校验（桌面 stat+open、移动端 shared:// stat+首字节），缺失/不可读/大小变化直接抛出含文件名的「无法读取文件」或「文件在发送前发生变化」错误，并在已建立对端会话时回发取消；私有临时协议、LocalSend v2 与移动端分片读取、SHA-256 读取统一真实错误；共享下载服务端写 200 响应头前先打开源文件 fd，缺失 404/不可读 500 并复用句柄流式发送；新增 lanTempCheckSourceReadableForTest，桌面与安卓模拟器实测通过。0.6.563 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变），参考既有提交 9ba0726d（上传校验失败自动重试）与 MAX_UPLOAD_ATTEMPTS：将校验不一致自动重试从第三方 v2 上传扩展到插件私有临时协议（接收端保留会话并从 0 重分片、最多 3 次；发送端空文件与分片 422 按 expectedOffset 重发）和网页互传上传页（v2 上传 422 最多 3 次自动重试并显示重试进度）。桌面独立测试库 20/20、发送端 mock 单分片/空文件/跨分片重置与 3 次失败、网页上传页 422 重试与终态均通过；安卓模拟器回归通过。0.6.562 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc0 未变），参考既有提交 e13200e1（device list tile protocol badge）与服务端 pending 独立超时行为：新增局域网设备面板附近/收藏行与临时传送发送候选卡片的 HTTPS/HTTP 协议徽章（lanProtocolBadgeHtml，本地化 .syfe-lanproto 样式，不显示第三方品牌）；新增待确认接收独立超时定时器（scheduleIncomingPendingExpiry/expireIncomingPendingTransfer，到期主动标记过期、释放屏幕常亮、清理暂存并立即拒绝挂起确认，覆盖 HTTP/Agent/v2 prepare-upload 入口，测试钩子 lanTempPendingTimerDebugForTest/expireLanTempPendingTransferForTest）。同时复核 179ac170 收藏保存指纹校验、d73532df JSON 请求体上限、612aeef2 逐 IP 连接上限、0d9060ee 匿名发送者指纹、1f36be75 内联文本预览边界、025f950e 错误脱敏、e05d12a9 取消发送竞态等均已在前序版本覆盖。0.6.561 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有提交 b7da2bab（fix: overflow when receiving links due to 3rd button in row）：.syfe-lantemp__actions 增加 flex-wrap: wrap，待确认文本/链接消息卡片的 5 个操作按钮在窄容器（280px）自动换行（2 行、卡片/操作行/根节点无横向溢出）；移动端 392px 下无本机证书身份时按既有逻辑隐藏验证发送方显示 4 按钮且无横向溢出，桌面 21 项与安卓 13 项实测通过；0.6.560 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有提交 89303dcf（HttpServerListenerFailedEvent 监听失败重启）、63efbe6b（回到前台回环探测并重启死监听、重绑发现 socket）、7088cadd（Android 使用设备名称/型号作为系统名称）与 9529e915（接收历史等时间跟随系统日期时间格式）：插件新增监听意外关闭状态清理、本机回环 TCP 探测与自动重启、回到前台重启发现并强制移动端重连隧道、移动端 UA 系统名称解析、临时传送历史与收藏时间使用系统区域/时制 Intl 格式；0.6.559 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有 app/lib/widget/dialogs/cancel_session_dialog.dart 与 app/lib/pages/progress_page.dart：接收中取消改为二次确认（标题「取消接收」、说明会通知对方且已收部分文件保留、按钮「取消接收 / 继续接收」，确认后取消并提示「已取消接收」）；传送完成后 3 秒自动关闭倒计时（发送/接收完成提示与关闭按钮秒数、可取消倒计时、归零自动关闭并清理轮询），桌面测试库 25 项与安卓模拟器 25 项实测通过；0.6.558 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有 SmartFileThumbnail 实现桌面临时发送清单与发送进度缩略图（Blob URL、单张 8MB/最多 24 张、回退类型徽标）、1.18.0 file_size_helper.dart 十进制大小与速率、1.15.4 任意安全 URI 链接识别与外部协议二次确认、f9b0e361 最终路径防覆盖思路扩展为嵌套父目录同名文件冲突防护；0.6.557 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有 qr_dialog.dart 与二维码解析实现设备 ID 二维码弹窗与扫码识图；0.6.556 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有提交 33532c9f「add verify button to send and receive page」：发送页对已选 HTTPS 第三方互传设备、接收页对 HTTPS 已验证发送方提供「验证设备身份 / 验证发送方」按钮并打开独立联合指纹弹窗（图标/文本切换、复制文本指纹），移动端缺少本机 HTTPS 证书身份时隐藏入口，桌面测试库与安卓模拟器实测通过。0.6.555 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），补齐 0.6.547 文档列为未纳入的网页上传页文件夹递归上传：上传页支持拖入文件夹（webkitGetAsEntry 递归）与「选择文件夹」（webkitdirectory）并保留相对路径，新增 normalizeWebRel 统一路径并处理 . 与 ..，异步 readDroppedEntry / readDroppedFiles / handleDrop（分批 readEntries 直到空批），统计并提示空文件夹、无法读取文件、截断与目录项，2000 文件上限（与服务端 LAN_TEMP_MAX_FILES 一致），重复拖入去重，scanning 防重入与 Promise 异常兜底；选中项规范化为 {blob,name,rel,size,type,lastModified}，列表/进度/上传 fileName 使用相对路径 rel、上传请求体使用 blob，服务端沿用 cleanTempRel 与嵌套目录落盘；测试库 iframe 实际浏览器上下文经 LocalSend v2 上传链路验证，并核对接收入口脚本语法。0.6.554 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考既有提交 0ddf2536（发送/接收进度页 wakelock 在失败或结束时释放，避免泄漏）与 0b4639ad（不完整上传取消后删除临时文件）：临时收发新增移动端屏幕常亮管理（复用 holdScreenAwake，按接受/接收中会话与在途发送持有，完成/取消/拒绝/失败/过期/清空统一释放，window 共享计数兼容热更新，测试钩子 lanTempAwakeDebugTest）；取消、关闭、拒绝或失败正在接收的会话时中断在途上传请求（req.destroy）并删除 .part 临时分片与暂存目录，upload 路由在流异常/完成/校验失败/落盘前判定会话是否仍活跃，已取消会话返回 409 且不再落盘、不写历史、不改写为 failed；upload 查询参数增加长度上限。0.6.553 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考 app/lib/util/native/file_picker.dart 的 _pickClipboard 剪贴板选取：发送页新增「粘贴剪贴板」按钮，优先读取剪贴板文本并加入文本清单（超 20 万字符拒绝），无文本时读取剪贴板图片（PNG/JPEG/WebP/GIF/BMP 优先顺序）生成 clipboard_YYYY-MM-DD_HH-mm 附件，重名追加 (2)/(3)，支持逐项移除、清空、与文本/文件一起发送、多设备后台发送与失败重试保留剪贴板二进制附件；网页互传 HTML/JSON 统一额外返回 X-Frame-Options: DENY、Cross-Origin-Resource-Policy: same-origin、Permissions-Policy，HTML 补充 CSP frame-ancestors 'none'、Referrer-Policy: no-referrer、X-Content-Type-Options: nosniff；所有 Node 出站请求统一 User-Agent 与 Connection: close。0.6.552 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc），参考近期提交 e843158c、6d356ed7、109cb4f0 与 1.18.2 关闭网页互传时自定义 error-403.html 模板行为：更新后 what's new 改为接收页横幅（可打开本次更新说明、可关闭本版本提示）；设置页设备名称新增「随机别名」「使用系统名称」；临时发送后台任务失败后可按原目标与清单重试（旧任务不重复触发）；关闭网页互传时仍优先返回自定义 web/error-403.html 模板（缺失回退内嵌 403 页面）。0.6.551 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考 app/lib/pages/web_share_page.dart 的 WebSharePage 多网卡逐地址入口逻辑（localIps 逐 IP 渲染并分别提供复制/二维码/放大操作）：新增 lanTempWebShareUrls / lanTempWebShareHttpsUrls，按 lanLocalIPv4 去重逐地址生成全部 HTTP 与 HTTPS 旁路地址（无可用网卡回退 127.0.0.1，旧单地址函数保留返回首地址）；临时传送对话框网页互传区在多于 1 个地址时展示 #syfe-lantemp-weburls 列表（HTTP 主地址 / HTTP 其他网卡 / HTTPS 旁路，每行地址文本与复制/二维码/放大按钮，webUrlsEl 事件委托逐地址处理；单地址时隐藏列表并保留原有主地址展示），同步更新多地址提示与窄屏样式；测试钩子 lanTempWebShareUrlsForTest；移动端无本地监听端口时网页互传区继续按既有边界隐藏。 0.6.550 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考 app/lib/model/send_mode.dart、app/lib/pages/tabs/send_tab.dart、send_tab_vm.dart 与 app/lib/provider/network/send_provider.dart 的 SendMode single/multiple/link 与后台会话：新增临时发送模式配置 lanTempSendMode（默认 single，单设备 1:1 前台 / 多设备 1:n 后台并行）、模块级后台发送任务管理器（同目标重复发送先取消旧任务、最多 8 并发与 30 条记录、进度/取消/移除/清空已结束、关闭窗口继续运行）、发送页发送模式下拉/说明弹窗/后台任务列表与「链接分享」共享下载入口，切换到单设备模式时取消并清除全部后台任务（clearAllSessions），单设备模式关闭窗口取消当前发送（closeSessionOnClose）；接入配置备份校验、诊断 runtime.temporalDevice.sendMode/outgoingJobsRunning 与设置页。0.6.549 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），参考 app/lib/pages/debug/discovery_debug_page.dart 与 app/lib/provider/logging/discovery_logs_provider.dart 补齐发现调试能力：会话内存发现调试日志环形缓冲（最多 200 条，行格式 [HH:mm:ss] 文本，界面与复制按新 → 旧排序，连续 500ms 内相同文本合并，不落盘）、调试中心第三页签「设备发现」（发现日志列表、点击单行复制、复制日志、清空、刷新、立即主动公告）、主动公告（立即发送一次 IPv4 广播 / IPv6 组播 / 第三方互传组播，移动端或未启动/无广告端口时返回原因）；参考服务端 /register 与发现事件补充日志埋点（发现服务启停、IPv6 与第三方互传组播监听、收到/探测到设备公告、收到 /v2/register 请求）；同时参考 Syncthing /rest/system/discovery 展示发现缓存并新增支持包 discovery-cache.json 与 discovery-logs.txt、诊断摘要与 runtime.discoveryDebugLogs。0.6.548 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），按近期调试页与未合并 v3 握手分支补齐三项能力：参考 http_logs_page.dart 新增 HTTP 请求日志内存环形缓冲（最多 400 条，入站/出站方向、方法、脱敏路径/查询参数、状态码、耗时、字节数、对端、TLS、来源）及筛选/刷新/点击行复制/复制全部/清空；参考 security_debug_page.dart / security_provider.dart 新增证书身份页（SHA-256 指纹、主题、颁发者、有效期、序列号、公钥算法、证书 PEM 与公钥 PEM，不展示私钥）及二次确认重置证书身份并重启 HTTPS 旁路；参考 packages/core/src/http/client/v3.rs、dto.rs、crypto/nonce.rs 新增第三方互传 v3 nonce/register/probe 与 v2 404/405/501 自动回退（含 /24 扫描），并接入诊断报告/支持包 http-logs.txt、localsend-identity.json、runtime.json 摘要；界面来源/路径/证书主题中性显示，不出现第三方品牌；全部改动并入现有 src/，未新增模块目录或独立插件。0.6.547 复核 LocalSend 1.19.2+67（本地 HEAD c9c3e3fc 未变），按近期提交/未合并分支补齐三项交互：参考 6520d7fb 收藏编辑弹窗关闭后忽略迟到的探测结果（取消/外部销毁后不回写已关闭 UI、不误保存收藏）；参考 fca481e6 / 9fea48e7 网页互传上传页整页拖拽增强（页面任意位置可接收拖入、document 级 dragenter/dragover/dragleave 深度计数与拖拽态、混合文件/文件夹拖入跳过文件夹并提示、拖入/选择重复文件去重且重复选择同一文件可再次触发、上传中拒绝拖入并保持按钮禁用态）；参考 HomePage DropTarget 为桌面临时传送对话框与侧栏「局域网收发」面板增加文件/文件夹拖入（拖拽遮罩、嵌套深度计数、路径去重、无路径/无效拖入提示，外部销毁对话框时由 MutationObserver 立即清理遮罩）。全部改动并入现有 src/，未新增模块目录或独立插件。0.6.546 复核同一 HEAD c9c3e3fc 与未合并远程分支：参考 v3 协议入口 server/v3.rs、server/mod.rs（POST /api/localsend/v3/nonce 与 /register）、crypto/nonce.rs（32 字节随机数、解码后 16~128 字节校验）与 dto.rs（RegisterResponse token/hasWebInterface 映射）——本地新增 v3 nonce/register 端点、按证书/来源 IP 区分 nonce 缓存（LRU 200，不落盘不暴露原文）；参考 58e74217（停止服务后关闭接收需取消排队会话）在关闭临时接收时取消活跃会话并向 v2 发送端回发 /v2/cancel；参考 Syncthing KeepTemporariesH 增加启动/开启接收时清理 24 小时前遗留 .syfe-temp-* 与 .syfe-ldl-*.part 暂存产物；参考 58e74217 同类文本溢出加固临时传送文本/消息/错误样式；复核 fe3bcf04（JSON 请求体限制）v3 复用同一限制；0.6.545 对照同一参考提交 c9c3e3fc 的提交 0d9060ee（匿名 TLS 发送者不采用声明指纹，HTTPS 无客户端证书的 /register 不登记设备、/prepare-upload 不登记且 senderId 为空、不命中「仅收藏自动接收」，网页互传自动接收仍可用）、deab2010（网页互传支持从局域网同步数据目录/web 读取 upload.html、download.html、error-403.html 自定义模板，单页上限 2 MiB，每次请求热读取，缺失/非普通文件/超限/读取异常回退内嵌页面并记录错误；临时传送弹窗网页互传区新增「自定义网页目录」按钮与提示）、e05d12a9 与 84b17d4b（prepare-upload 响应途中取消增加 500ms 响应宽限，宽限期内拿到 sessionId 后向对端发送 /v2/cancel 避免孤立会话）、1f36be75（旧版超大文本 preview 仍按消息请求处理，不自动接收且不内联展示，人工接受后按文件返回上传令牌）、89881acb（快捷重命名隐藏文件前导点不作为扩展名分隔符，扩展名保留原大小写），在现有 src/api/lan-sync-temp.ts、src/components/lan-sync-temp-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts 内完成，未新增模块目录或独立插件；0.6.544 对照同一参考提交 c9c3e3fc 的提交 ef257891（通道方向可达性与 /register 回拨探测）、025f950e（HTTP 客户端错误剥离请求 URL/PIN）、541689d1（固定指纹连接建立 5 秒超时）与 e13200e1（设备列表 HTTPS 徽标），在现有 src/api/lan-sync-discovery.ts 增加每设备出站/入站/HTTPS 可达性汇总与通道查询，src/api/lan-sync-temp.ts 在 /register 记录入站后仅对 outbound=untested 且 inboundAt>0 的通道后台回拨一次（in-flight 去重并避免双端循环），新增错误文本 URL query/hash/userinfo 剥离与 pin=*** 脱敏并覆盖临时请求/原始请求/上传/下载/探测/扫描及发现记录错误，固定指纹 TLS 建连/握手限制 5 秒（普通 HTTPS 12 秒）；src/components/lan-device-discovery-dialog.ts 与 src/styles/lan-sync-extra.scss 展示方向箭头（→ 出站可达/失败/未测试，← 入站可达）与 HTTPS 徽标（已验证/已验证标签或 HTTPS），快照增加 reachOutgoing/reachIncoming/reachHttps，src/index.ts 增加测试钩子；均并入现有文件，不新增模块目录或独立插件；0.6.543 对照同一参考提交 c9c3e3fc 的 app/lib/pages/selected_files_page.dart、app/lib/widget/dialogs/address_input_dialog.dart、app/lib/provider/last_devices.provider.dart 与 app/lib/pages/receive_page.dart，在现有 src/api/lan-sync-temp.ts 新增待发送文本清单（extraVirtualFiles 与批发送虚拟文件）、末位数字 1~254 快速连接（本机 /24 前缀探测 53317 HTTP/HTTPS）、最近连接设备（localStorage syfe.lanTemp.recentDevices.v1，最多 5 条，不保存临时令牌）以及 helper（parseLanTempHashtagCode/buildLanTempHashtagHosts/buildLanTempMessageVirtualFiles/lanTempBatchMessagePreview），在现有 src/components/lan-sync-temp-dialog.ts 新增文本清单增删改/清空与批发送、末位数字连接、最近设备点击重连/清空、接收页 Enter/Esc 确认快捷键，在 src/index.ts 暴露测试钩子；同步实现 Syncthing 风格只读 Prometheus 运行指标（src/api/lan-sync-metrics.ts）并接入诊断窗口「复制运行指标」与支持包 metrics.txt；不新增模块目录或独立插件，界面文案不出现第三方品牌；0.6.542 对照同一参考提交 c9c3e3fc 的 Dart mime 默认表（media_types.g.dart 的 mediaToExtensions 反转，1001 个扩展名）与文本消息/接收历史/发送清单交互，在现有 src/api/lan-sync-temp.ts 新增 LOCAL_SEND_MIME_BY_EXT 并让 guessLocalSendFileType 查表，新增 isLanTempMessageLink、getLanTempFileKindInfo 与 summarizeLanTempPickItems，在现有 src/components/lan-sync-temp-dialog.ts 新增发送清单摘要/类型徽标/缺失状态/桌面打开与清空全部、待确认与历史文本消息复制/打开链接、历史文件打开文件/文件夹（移动端查看保存路径）、自动接收/仅收藏/关闭加密提示弹窗（openLanTempNoticeDialog）以及清空接收历史/取消发送二次确认弹窗（openLanTempConfirmDialog），在 src/index.ts 暴露测试钩子并接入 saveSettings 关闭加密提示，在 src/styles/lan-sync-extra.scss 增加样式与移动端适配，不新增模块目录或独立插件；界面文案不出现第三方品牌；0.6.541 对照同一参考提交 c9c3e3fc 的 app/lib/widget/dialogs/file_name_input_dialog.dart、app/lib/pages/settings/network_interfaces_page.dart、app/lib/pages/troubleshoot_page.dart 与 packages/localsend_isolates/lib/util/network_interfaces.dart，在现有 src/api/lan-sync-temp.ts 新增单文件改名校验与执行（validateLanTempSingleFileName/renameLanTempPendingFile，非法文件名/路径分隔符/Windows 保留名/长度校验与扩展名沿用，跳过文件禁止改名），在 src/api/lan-sync-discovery.ts 新增网卡预览与规则校验纯函数（LanNetworkInterfacePreview/buildLanNetworkInterfacePreview/listLanNetworkInterfaces/isValidLanInterfaceFilterRule），在现有 src/components/lan-network-troubleshoot-dialog.ts 实现「本机网络接口」与「连接排障」两个 Dialog（逐网卡地址/忽略原因/移动端空状态、未过滤/白名单/黑名单规则编辑与行内报错；4 项排障检查、Windows 防火墙 4 条命令与 3 条常见问题、移动端隐藏防火墙区块），在现有 src/components/lan-sync-temp-dialog.ts 新增单文件改名弹窗与待接收列表状态徽标/改名按钮，在 src/dock/lan-devices-dock.ts 工具栏新增网络接口/连接排障图标按钮，在 src/index.ts 设置页新增「网络接口选择」入口并暴露测试钩子，在 src/styles/lan-sync-extra.scss 增加样式与 520px 移动端适配，不新增模块目录或独立插件；界面文案不出现第三方品牌；0.6.540 对照同一参考提交 c9c3e3fc 的 app/lib/pages/receive_options_page.dart、app/lib/widget/dialogs/pin_dialog.dart、app/lib/pages/progress_page.dart 与 app/lib/provider/network/send_provider.dart，在现有 src/api/lan-sync-temp.ts 新增单次接收目标目录 override（destDir，validateLanTempDestinationInput 校验桌面绝对/相对路径与 /data 映射、移动端 shared://…，setLanTempPendingDestination 仅修改 pending 请求并同步暂存目录，所有接收/上传完成落盘路径优先使用 destDir）、随机 PIN 生成（generateLanTempPin 6 位去易混淆字符，设置页与临时传送对话框共用）与进度统计/格式化纯函数（computeLanTempProgressStats 平滑速度/剩余时间/已完成文件/当前文件，formatLanTempSpeed/formatLanTempDuration），tempView 补充 fileReceivedBytes/fileDone；在现有 src/components/lan-sync-temp-dialog.ts 新增「更改接收目录」弹窗（选择文件夹/恢复默认/行内校验错误/测试快照）与待确认卡片接收目录行/更改按钮、接收与发送进度明细（速度、剩余时间、逐文件百分比、完成用时）、发送/接收 PIN 显示隐藏与生成随机 PIN、发送 PIN 错误行内提示；在现有 src/dock/lan-transfer-dock.ts 待确认传输新增「更改目录」入口并同步刷新签名；在现有 src/index.ts 设置页临时接收 PIN 增加显示/隐藏与生成 PIN 按钮，暴露测试钩子，在 src/styles/lan-sync-extra.scss 增加样式与移动端适配，不新增模块目录或独立插件；界面文案不出现第三方品牌；0.6.539 对照同一参考提交 c9c3e3fc 的 app/lib/widget/dialogs/favorite_edit_dialog.dart、favorite_dialog.dart、file_info_dialog.dart、app/lib/pages/receive_history_page.dart、app/lib/model/persistence/favorite_device.dart、app/lib/util/user_agent_analyzer.dart 与 app/lib/provider/network/server/controller/send_controller.dart，在现有 src/api/lan-sync-temp.ts 为收藏设备新增 customAlias 字段与添加/编辑全链路保留逻辑，新增 validateLanTempFavoriteDraft / normalizeLanTempFavoriteTarget / editLanTempFavorite / parseLanTempUserAgentDeviceInfo 纯函数（手动编辑校验、地址/连接码解析、自定义别名保护、User-Agent 设备信息解析），/api/lan-sync/temp/ping 响应补充 deviceId 供按连接码手动收藏复用设备身份，共享下载准备请求改用解析后的设备信息；在现有 src/dock/lan-devices-dock.ts 新增添加/编辑收藏弹窗（地址/端口/令牌探测、取消收藏确认、编辑自定义别名/地址/端口、校验错误行内提示），收藏列表始终显示并提供「添加收藏」「编辑」入口，收藏快照自定义别名优先于实时设备名；在现有 src/components/lan-sync-temp-dialog.ts 新增接收历史详情弹窗（文件/文本消息字段、SHA-256 与校验状态）与历史标题栏「打开接收目录」，离线/在线设备列表优先显示自定义别名；在 src/styles/lan-sync-extra.scss 与 src/index.ts 接入样式、测试钩子，不新增模块目录或独立插件；界面文案不出现第三方品牌；0.6.538 对照同一参考提交 c9c3e3fc 的 app/lib/widget/dialogs/quick_actions_dialog.dart、zoom_dialog.dart、app/lib/provider/selection/selected_receiving_files_provider.dart 与 app/lib/pages/web_share_page.dart，在现有 src/api/lan-sync-temp.ts 新增待接收文件快捷重命名（计数器模式支持前缀/零填充/按字母顺序排序、随机 UUID v4 模式，只重命名未跳过文件并保留目录与小写扩展名，非法前缀返回错误，重置恢复原始文件名并重新勾选）及测试种子钩子，在现有 src/components/lan-sync-temp-dialog.ts 新增快捷重命名弹窗、待确认卡快捷重命名/重置按钮与网页互传「放大显示」按钮，在现有 src/components/lan-sync-pairing-dialog.ts 新增网页地址/PIN 放大显示弹窗（大字号、复制地址、待确认下载请求 1 秒轮询）与快照，在 src/index.ts 暴露测试钩子，在 src/index.scss、src/styles/lan-sync-extra.scss 增加样式，不新增模块目录或独立插件；界面文案不出现第三方品牌；0.6.537 对照同一参考提交 c9c3e3fc 的 app/lib/pages/device_details_page.dart、app/lib/pages/verify_page.dart、app/lib/util/fingerprint_alphabet.dart 与 app/lib/widget/dialogs/qr_dialog.dart，在现有 src/api/lan-sync-verify.ts、lan-sync-verify-alphabet.ts 新增联合证书指纹验证（两端指纹归一化后字典序排序拼接，文本模式展示/复制 128 位指纹；图标模式 SHA-256 前 16 字节按 260 个 Material 图标字母表转换 16 个图标并 4 列展示，字形为从 LocalSend 附带 MaterialIcons-Regular.otf 抽取的 260 字形 WOFF2 子集内嵌在 src/styles/lan-verify-font.scss），在现有 src/components/lan-device-discovery-dialog.ts 增加每台设备收藏/取消收藏（写入临时传送收藏并保存最佳通道/协议/HTTPS/指纹/版本/最近在线）、复制日志与验证身份入口，在 src/components/lan-sync-pairing-dialog.ts 给网页互传二维码内嵌「?pin=」、弹窗单独显示密钥 PIN 行并按秒轮询共享下载待确认请求数（0 条隐藏，分离窗口缓存保留 pin/watchPendingDownloads），在 src/components/lan-sync-temp-dialog.ts 与 src/index.ts 接入二维码 PIN/轮询、依赖注入与测试钩子，不新增模块目录或独立插件；界面文案不出现第三方品牌；0.6.536 对照同一参考提交 c9c3e3fc 的 packages/core/src/discovery/store.rs、app/lib/pages/web_share_page.dart 与 app/lib/widget/dialogs/qr_dialog.dart，在现有 src/api/lan-sync-discovery.ts 新增会话内存设备发现记录（每台设备保存确认/声称身份、confirmed/verified、最多 16 条 protocol://host:port 通道的出站 untested/reachable/failed、出站时间/错误、入站时间、最近确认时间与每台最多 100 条观察日志，500ms 内同类型同通道日志合并，设备上限 200；已验证 HTTPS 设备丢弃未认证 HTTP 通道并忽略未认证 HTTP 观察，最佳通道按可达状态、地址优先级与最近确认时间选择），在 src/api/lan-sync-temp.ts 接入 LocalSend 组播/register/prepare-upload、syfe UDP、临时入站与出站请求、扫描探测的观察与出站反馈（排除自身设备），在现有 src/components/lan-device-discovery-dialog.ts 新增单设备/全部设备发现记录弹窗，在 src/components/lan-sync-pairing-dialog.ts 抽出通用二维码弹窗并接入网页互传二维码（localStorage 缓存供分离窗口 lanShareQr 工厂重建），在 src/components/lan-sync-temp-dialog.ts、src/dock/lan-devices-dock.ts、src/api/lan-sync-diagnostics.ts、src/styles/lan-sync-extra.scss 与 src/index.ts 接入网页互传二维码按钮、在线/收藏设备最佳通道拨号、侧栏发现记录入口/摘要、诊断报告与支持包 deviceDiscovery，不新增模块目录或独立插件；0.6.533 移动端模拟器实测修复 agent 隧道临时接收无 Buffer 崩溃与移动端默认设备名、补齐移动端经共享存储桥发送 shared:// 文件/子目录与内存文本消息（不新增参考字段）；0.6.533 对照同一参考提交 c9c3e3fc 的 packages/core/src/http/server/web.rs、connection_limit.rs、dto_v2.rs 与 packages/core/src/util/filename.rs，在现有 src/api/lan-sync-temp.ts、lan-sync.ts、lan-sync-diagnostics.ts、src/types.ts、src/components/lan-sync-temp-dialog.ts 与 src/index.ts 补齐共享下载请求待确认/自动接受（lanTempWebShareDownloadAutoAccept 默认关、5 分钟超时、对话框接受/拒绝、下载页等待/拒绝提示、快照统计）、HTTP 连接限额（总 64/单 IP 8、回环仅计总数、IPv4-mapped 归一、主/HTTPS 旁路共用并暴露统计）、v2 文本消息 preview（单文本 ≤16KiB 内联预览、确认后不落盘记入历史并回 204、发送端 204 视为送达）与文件名清理（NFC/非法字符/尾部点空格/保留设备名/255 字节截断/空名回退），设置页、配置备份白名单与诊断快照同步接入，不新增模块目录或独立插件；0.6.532 对照同一参考提交 c9c3e3fc 的 packages/core/src/discovery/mod.rs、packages/core/src/http/dto_v2.rs、packages/core/src/http/server/v2.rs 与 app/lib/widget/dialogs/address_input_dialog.dart、app/lib/provider/network/scan_facade.dart，在现有 src/api/lan-sync-temp.ts、lan-sync-discovery.ts、src/dock/lan-devices-dock.ts、src/components/lan-sync-temp-dialog.ts、src/styles/lan-sync-extra.scss 与 src/index.ts 补齐 POST /api/localsend/v2/register 探测确认（手动地址/收藏设备发送前校验优先 register，旧端点回退 GET /v2/info）、逐网卡 /24 子网并发 register 探测回退扫描（默认并发 50、单请求超时 500ms、HTTPS 优先再 HTTP、同一网卡互斥）、按指纹去重合并到 LocalSend 发现表与「扫描互传设备」按钮入口，不新增模块目录或独立插件；0.6.531 对照同一参考提交 c9c3e3fc 的 packages/core/src/multicast/mod.rs、app/lib/model/state/settings_state.dart、packages/core/src/http/server/v2.rs 与 packages/core/src/http/client/v2.rs，在现有 src/api/lan-sync-discovery.ts、lan-sync-temp.ts、lan-sync-diagnostics.ts、src/types.ts 与 src/index.ts 补齐自定义 IPv4 组播组（lanTempLocalSendMulticastGroup，224.0.0.0~239.255.255.255，非法/空回退默认）、固定 IPv6 组播 ff12::fd3a:e420（端口 53317）、逐网卡组播发送与 100/500/2000ms 公告突发（announce:true）、v2 prepare-upload 单会话槽位 409、mTLS 客户端证书指纹绑定 403、fileName NFC 规范化、单文件校验失败 3 次重试与发送端 422 同令牌重试，不新增模块目录或独立插件；0.6.530 对照同一参考提交 c9c3e3fc 的 packages/localsend_isolates/lib/util/network_interfaces.dart、app/lib/model/state/settings_state.dart、packages/core/src/model/discovery.rs 与 app/lib/provider/network/send_provider.dart，在现有 src/api/lan-sync-discovery.ts、lan-sync-temp.ts、lan-sync-diagnostics.ts、src/types.ts、src/index.ts 与 src/components/lan-sync-temp-dialog.ts 补齐网页上传自动接收（lanTempWebShareAutoAccept）、发现网卡白/黑名单（lanDiscoveryInterfaceWhitelist/lanDiscoveryInterfaceBlacklist）、在线设备超时（lanDiscoveryTimeoutSec）与临时传送设备类型/型号（lanTempDeviceType/lanTempDeviceModel），不新增模块目录或独立插件；0.6.529 对照同一参考提交 c9c3e3fc 的 packages/core/src/http/server/web.rs 与 packages/core/assets/web/{upload.html,download.html,error-403.html}，在现有 src/api/lan-sync-temp.ts、lan-sync.ts、lan-sync-diagnostics.ts、src/components/lan-sync-temp-dialog.ts、src/types.ts 与 src/index.ts 实现网页互传（上传/下载/403 页面、/i18n.json、设置页与临时传送对话框入口、HTTPS 旁路免客户端证书访问、备份字段 lanTempWebShareEnabled），不新增模块目录或独立插件；0.6.528 对照同一参考提交 c9c3e3fc 的 web.rs 共享下载服务端与 dto_v2.rs Download DTO、提交 179ac170（收藏设备发送校验已保存指纹）与 d73532df（JSON 请求体大小限制），在现有 src/api/lan-sync-temp.ts、lan-sync-discovery.ts、lan-devices-dock.ts、lan-sync-temp-dialog.ts 与 src/index.ts 补齐 v2.2 Download API 共享下载提供方/客户端、收藏设备协议与指纹字段及发送前校验、JSON 请求体 64KB/64MB 限制，不新增模块目录或独立插件；0.6.509 与 0.6.510 对照 LocalSend 1.19.2+67（提交 c9c3e3fc）按功能并入现有 src/api/lan-sync-temp.ts、lan-sync-discovery.ts、lan-sync-agent.ts、lan-sync.ts、lan-sync-diagnostics.ts、src/dock/lan-devices-dock.ts、src/components/lan-sync-temp-dialog.ts 与 src/index.ts，不新增模块目录或独立插件；0.6.526 对照同一参考提交 c9c3e3fc 的 Rust core v2 客户端/服务端与 Flutter 发送/接收控制器，继续将 v2 发送端与双向取消并入上述现有文件；0.6.527 对照同一参考提交 c9c3e3fc 的 Rust core 证书生成、HTTPS 服务端、客户端/服务端证书校验器与发现公告，为 v2 接收与发送补齐 HTTPS/mTLS 双向证书、独立旁路服务与指纹固定，仍并入上述现有文件与 src/types.ts，不新增模块目录或独立插件。",
        taskType: "功能补齐/功能迁移",
        completedAt: "2026-12-26T19:48",
        referencedFeatures: "0.6.565：快捷重命名与收藏设备添加/编辑表单支持 Enter 确认（参考既有提交 39584ae2，IME 组合输入期间不触发，按钮与勾选框不重复触发）；0.6.564：发送源文件不可读真实报错与共享下载打开校验（参考既有提交 5db88c63）——tempReadableFileError / assertTempDiskSourceReadable / assertTempSharedSourceReadable / assertTempSendEntryReadable：私有临时发送与 LocalSend v2 在扫描后、发起 offer/prepare-upload 前及每个文件上传前校验源文件仍为可读普通文件且大小与扫描值一致；源文件被删除/无权限/大小变化时抛出含文件名与真实系统原因的错误（不再对不可读空文件发送空 body）；磁盘 readFileChunk 与 hashLocalFile 统一包装打开/读取/短读错误，移动端 shared:// 发送校验首字节与分片长度、哈希短读不再静默截断；handleLocalSendDownloadFile 先 openSync/fstatSync 源文件再写 200 响应，ENOENT 返回 404、其他打开/stat 失败返回 500，下载 createReadStream 复用 fd 避免 stat 后消失返回空/截断；新增导出与插件钩子 lanTempCheckSourceReadableForTest；桌面与安卓模拟器实测通过。0.6.563：互传校验失败自动重试（参考既有提交 9ba0726d 与 MAX_UPLOAD_ATTEMPTS=3）——LanTempIncomingState 新增 uploadAttempts，私有接收 POST /api/lan-sync/temp/upload 校验不一致时删除 .part、重置 hashes/fileWritten/receivedBytes 并保留会话，返回 422（checksumMismatch、attempt、maxAttempts、expectedOffset:0、receivedBytes），最多 3 次后 failed；私有发送端空文件循环 3 次、分片上传遇 422 按 expectedOffset 从 0 重发并更新进度；网页互传上传页 /api/localsend/v2/upload 最多 3 次尝试并显示“校验不一致，重试 n/3…”；新增导出 getLanTempWebUploadHtmlForTest 与插件钩子 lanTempWebUploadHtmlForTest；桌面实测 20/20 接收重试用例、发送端 mock 4 场景与网页上传页 422 重试/终态均通过；安卓模拟器回归通过。0.6.562：HTTPS/HTTP 协议徽章（参考既有提交 e13200e1；附近设备/收藏设备/发送候选卡片显示 .syfe-lanproto 徽章，HTTPS 带锁图标、HTTP 灰色明文，标题说明加密状态，移出元信息行重复协议文字）；待确认接收独立超时定时器（参考服务端 pending 超时；创建待确认会话即调度，到期主动 expired 并 emit、释放常亮/清理暂存/中止上传，v2 prepare-upload 立即 403 Timed out，终态/清理/重置取消定时器；测试钩子 lanTempPendingTimerDebugForTest/expireLanTempPendingTransferForTest 与插件钩子）；0.6.561：待确认文本消息/链接操作按钮换行（参考既有提交 b7da2bab）——.syfe-lantemp__actions 增加 flex-wrap: wrap，复制文本/打开链接/验证发送方/接受/拒绝 5 按钮在 280px 窄容器自动排成 2 行且卡片/操作行/根节点无横向溢出；移动端 392px 无本机证书身份时隐藏验证发送方显示 4 按钮且无溢出；0.6.560：监听意外关闭清理与回环探测自动重启（probeLanSyncServerListener / simulateLanSyncServerListenerDeathForTest 测试钩子、自动连接状态补充探测与恢复计数）；回到前台重启发现服务并强制移动端重连隧道；解析 UA 设备型号作为移动端系统名称（parseLanSystemNameFromUserAgent）；formatLanTempSystemDateTime 跟随系统区域与 12/24 小时制，用于临时传送历史/详情与收藏添加时间；0.6.559：接收取消二次确认（参考 CancelSessionDialog：LanTempConfirmKind 新增 cancelReceive，接收中卡片 data-temp-cancel 先弹确认框，确认后调用 cancelLanTempTransfer、刷新并提示「已取消接收」，继续接收保持会话）；传送完成 3 秒自动关闭倒计时（参考 ProgressPage autoFinish：底部 #syfe-lantemp-autofinish 区域、提示「发送/接收完成，N 秒后自动关闭」、关闭按钮「关闭 (N)」、取消倒计时按钮，发送成功与接收完成时 scheduleAutoFinish，cleanup/关闭/取消/取消勾选/重新发送均清除定时器，归零 cleanup+dialog.destroy；桌面测试库 25 项与安卓模拟器 25 项实测通过）；测试钩子 lanTempCompleteReceivingForTest；0.6.558：临时发送清单与进度图片缩略图（SmartFileThumbnail，桌面临时传送对话框 data-temp-path-thumb/data-temp-clip-thumb/data-send-thumbs，Blob URL 缓存与关闭释放）；十进制文件大小与速率（临时传送、后台任务、网页互传页面，1 KB = 1000 B、KB/MB/GB 一位小数）；任意安全 URI 消息链接解析与外部协议确认（parseLanTempMessageLink、externalUri 二次确认、待确认请求仅确认后接收）；嵌套父目录冲突防护（resolveParentRelAbs/Shared 与 pickDestination 系列，父目录段同名普通文件改写为「名称 (1)」）；测试钩子 lanTempMessageLinkInfoForTest/lanTempResolveDestinationForTest；0.6.557：设备 ID 二维码弹窗与扫码识图（参考 qr_dialog.dart）——openLanDeviceIdDialog（设备名称/当前设备徽标/只读设备 ID/复制/关闭/分离窗口）、侧栏与设备发现记录入口、离线 jsQR 1.4.0 图片识图、parseLanScannedQrPayload 支持 syfe-lan/syfe-temp/http(s)/host:port/裸设备 ID，任务连接串「识图」与临时收发「扫码识图」回填地址/令牌/PIN/共享根；测试钩子 lanDeviceIdDialogOpenForTest/lanDeviceIdDialogSnapshotForTest/lanQrScanParseForTest/lanQrDecodeImageForTest/lanQrDecodeSelfTestForTest；0.6.556：发送/接收页设备身份验证（参考 33532c9f）——openLanFingerprintVerifyDialog(peerFingerprintRaw, peerName, plugin) 校验 64 位证书指纹与本机身份后弹出独立验证窗口，复用 .syfe-lanverify 图标/文本模式切换、复制文本指纹与关闭；LanTempTransferView 新增 senderFingerprint（仅 HTTPS TLS 已验证发送方证书写入），发送页 #syfe-lantemp-verify-row/#syfe-lantemp-verify-target 在已选第三方互传 HTTPS 指纹设备且本机有证书身份时显示；接收页 pending 卡片 [data-temp-verify-sender]「验证发送方」点击打开同一验证弹窗；测试钩子 lanTempSeedPendingForTest 支持 senderId/senderFingerprint。0.6.555：网页上传页文件夹递归上传（拖入递归与「选择文件夹」、相对路径保留与规范化、分批读取直到空批、空文件夹/无法读取/截断统计提示、2000 文件上限、重复去重、scanning 防重入、blob 上传与相对路径 fileName），旧测试 API 字段名兼容并支持 acceptFiles 第三参数数字形式。0.6.554：临时收发屏幕常亮（参考 0ddf2536）——incoming accepted/receiving 与 outgoing 发送全程 holdScreenAwake 并在结束释放，复用 src/utils/screen-awake.ts；取消上传清理与迟到写入防护（参考 0b4639ad）——activeTempUploads 注册/中断、discardCancelledUpload 清理 .part 与暂存目录、upload 查询参数 sessionId/fileId≤128 与 token≤256 长度限制、已取消会话返回 409 Transfer cancelled 不覆盖为失败不写历史；测试钩子 lanTempAwakeDebugTest 返回 incomingHolds/outgoingHolds/screenHolds/mode。0.6.553：剪贴板粘贴发送（参考 app/lib/util/native/file_picker.dart _pickClipboard）——发送页 #syfe-lantemp-paste-clipboard，文本优先入文本清单，无文本时读取剪贴板图片生成 clipboard_日期_时间 附件（扩展名映射 png/jpg/webp/gif/bmp），重名编号、移除/清空、空内容/权限拒绝/不支持提示，与文件/文本清单合并发送；后台任务 binaryFiles 与重试深拷贝保留附件，结果文案含「含 N 张剪贴板图片」；网页互传响应安全头加固；Node 出站请求 User-Agent + Connection: close。0.6.552：更新后接收页 what's new 横幅（参考 e843158c）——releaseNotes.banner.v1 本地状态（mark/read/dismiss/clear/active）与 0.6.552~0.6.548 更新说明，升级后登记 pending，临时传送对话框接收页顶部 #syfe-lantemp-whatsnew 横幅显示「已更新至 v0.6.552：…」，点击打开仅含本次版本的更新说明窗口并清理 pending，关闭记录 dismissed 当前版本且重开隐藏；设备名称随机别名与系统名称（参考 6d356ed7）——generateLanDeviceAlias(rand?) 12 形容词×12 动物、lanLocalSystemName() 桌面取 os.hostname()/移动端回退「SiYuan 移动端」，设置页 #syfe-ls-device-random 与 #syfe-ls-device-sysname 填入并提示保存生效；后台发送失败任务重试（参考 109cb4f0）——LanTempOutgoingJob 新增 retryable、内部 retryInput/retryConsumed，retryLanTempOutgoingJob 用原目标与清单新建任务，旧任务消费后不重复触发，新任务启动失败恢复旧任务可重试，失败任务行 [data-job-retry]「重试」按钮与列表刷新；关闭网页互传时优先读取自定义 web/error-403.html 并返回 403（参考 1.18.2 行为），缺失回退内建 403 页；测试钩子 releaseNotesBannerMarkForTest / releaseNotesBannerStateForTest / releaseNotesBannerActiveForTest / releaseNotesBannerDismissForTest / releaseNotesBannerClearForTest / lanGenerateDeviceAliasForTest / lanLocalSystemNameForTest / lanTempRetryOutgoingJobForTest。0.6.551：网页互传多网卡逐地址列表（参考 WebSharePage）——私有 lanTempWebShareHostIps 去重 lanLocalIPv4 并在无网卡时回退 127.0.0.1；新增 lanTempWebShareUrls(plugin, mode) / lanTempWebShareHttpsUrls(plugin) 返回全部 HTTP/HTTPS 地址，旧 lanTempWebShareUrl / lanTempWebShareHttpsUrl 保持返回首地址；临时传送对话框网页互传区按 entries 渲染 #syfe-lantemp-weburls（多于 1 条时显示，逐行标签 HTTP 主地址/HTTP 其他网卡/HTTPS 旁路、地址文本、复制/二维码/放大按钮，单条时隐藏），webUrlsEl 事件委托逐地址复制、二维码弹窗（内嵌 PIN）与放大显示弹窗；提示显示本机检测到 N 个 HTTP/HTTPS 地址；CSS .syfe-lantemp__weburls/.syfe-lantemp__weburlrow/.syfe-lantemp__weburlkind/.syfe-lantemp__weburltext/.syfe-lantemp__weburlops 窄屏防溢出（392px 移动视口无横向溢出）；测试钩子 lanTempWebShareUrlsForTest（返回 {http, https}）；0.6.550：发送模式配置 lanTempSendMode（single 单设备 1:1 前台 / multiple 多设备 1:n 后台并行，默认 single）与设置页/发送页双向保存；后台发送任务管理器（startLanTempOutgoingJob 支持文件/文本清单/单文本与思源设备/第三方互传 v2、同目标取消旧任务、并发上限 8/记录上限 30、状态 running/done/error/cancelled、进度与结果、cancel/dismiss/clearFinished/clearAll、syfe:lan-temp-changed 事件与 toast）；发送页模式下拉、说明弹窗（single/multiple/link 三段）、链接分享按钮（复用共享下载）、后台任务列表（进度条/取消/移除/清空已结束）；多设备模式点击设备自动后台发送、发送与发送文本转后台且不锁界面/不清空清单/不自动关闭，单设备模式关闭窗口取消当前发送；备份校验 lanTempSendMode、诊断 temporalDevice.sendMode/outgoingJobsRunning 与测试钩子；0.6.549：发现调试日志内存环形缓冲 200 条（[HH:mm:ss] 格式化、新→旧显示/复制、连续相同去重、单行复制、清空、快照重置）；调试中心三页签（HTTP 日志/证书身份/设备发现）与「设备发现」页签发现缓存卡片列表、复制缓存 JSON、刷新；立即主动公告（IPv4 广播/IPv6 组播/第三方互传组播，响应 ok/ipv4/ipv6/localSend/message 并写日志）；发现事件日志埋点（服务启停/组播监听/设备公告/探测/收到 /register 请求）；诊断报告发现缓存与发现日志统计；支持包 discovery-logs.txt、discovery-cache.json 与 runtime.discoveryDebugLogs/discoveryCache；测试钩子 lanDiscoveryDebugLogsForTest、recordLanDiscoveryDebugLogForTest、clearLanDiscoveryDebugLogsForTest、resetLanDiscoveryDebugLogsForTest、formatLanDiscoveryDebugLogTimeForTest、formatLanDiscoveryDebugLogLineForTest、formatLanDiscoveryDebugLogsForCopyForTest、buildLanDiscoveryCacheSnapshotForTest、announceLanDiscoveryNowForTest；0.6.548：HTTP 请求日志内存环形缓冲 400 条与敏感参数脱敏/筛选/复制/清空/快照恢复；调试中心双页签（HTTP 日志/证书身份）与侧栏工具栏/收发面板入口；证书身份详情（指纹/主题/颁发者/有效期/序列号/公钥算法/证书 PEM/公钥 PEM，不展示私钥）与二次确认重置（RSA-2048 自签新证书持久化并重启 HTTPS 旁路）；界面来源/路径/证书主题中性显示且复制内容不出现第三方品牌；第三方互传 v3 nonce/register/probe 与 v2 404/405/501 自动回退（含 /24 扫描与无效 nonce 拒绝）；诊断报告/支持包 http-logs.txt、localsend-identity.json、runtime 摘要；测试钩子 lanHttpLogsForTest、recordLanHttpLogForTest、restoreLanHttpLogsForTest、formatLanHttpLogLineForTest、localSendIdentityDetailsForTest、resetLocalSendIdentityForTest、restartLocalSendHttpsForTest、lanTempLocalSendV3NonceForTest、lanTempLocalSendV3RegisterForTest、lanTempLocalSendV3ProbeForTest、openLanTransferDebugForTest、readLanTransferDebugDialogSnapshotForTest；0.6.547：收藏编辑弹窗关闭保护（关闭/销毁后忽略异步探测结果与保存回写）；网页互传上传页整页拖拽增强（页面任意位置、文件夹跳过、重复去重、上传中拒绝拖入、选择同一文件可重复触发）；临时传送对话框与侧栏「局域网收发」面板文件/文件夹拖入（遮罩与对话框容器对齐、嵌套深度计数、去重与 toast、外部关闭清理）；测试钩子 lanTempDropPathsForTest。 0.6.546：LocalSend v3 握手端点（POST /api/localsend/v3/nonce 接收 base64 16~128 字节随机数并返回 32 字节随机 nonce，POST /api/localsend/v3/register 返回 alias/version/token/hasWebInterface 及可选 deviceModel/deviceType；仅第三方客户端兼容且接收/共享下载开启时可用，方法 405、未开启 403、禁用兼容 404、体大小复用 64KiB 413；nonce 缓存按证书身份/来源 IP 最多 200 条 LRU，不持久化不泄露原文）；关闭临时接收时立即取消活跃暂存会话（pending/accepted/receiving）并通知 v2 发送端 /v2/cancel；启动服务和开启临时接收时清理超过 24 小时的 .syfe-temp-* 暂存目录与 .syfe-ldl-*.part 共享下载临时文件（跳过活跃会话，支持本地与 shared:// 目录）；临时传送文本输入/消息/预览/错误长文本溢出加固（pre-wrap、anywhere 断词、滚动上限与移动宽度适配）；测试钩子 lanTempV3NonceSnapshotForTest、lanTempCleanupStaleForTest、lanTempCancelActiveForTest；0.6.545：匿名 TLS 发送者身份保护（localSendRequestTlsState 区分已验证客户端证书/HTTPS 无证书匿名/纯 HTTP；resolveLocalSendSenderIdentity 仅在 HTTPS 已验证时采用证书指纹，HTTPS 无证书返回空串，纯 HTTP 沿用声明指纹；匿名 /v2/register 跳过设备登记与回拨，匿名 /v2/prepare-upload 不登记设备、senderId 为空、不命中仅收藏自动接收，X-Syfe-WebShare 网页上传自动接收仍可用）；网页互传自定义 HTML 模板（默认 <工作空间>/external/siyuan-virtual-tree/lan-sync/web 或配置的局域网同步数据目录/web，支持 upload.html/download.html/error-403.html，单页 2 MiB 上限、每次请求热读取、缺失或异常回退内嵌页面并记录错误，接收关闭时仍返回 403）；临时传送弹窗网页互传区「自定义网页目录」按钮、目录创建/打开与加载/回退/异常提示；prepare-upload 500ms 取消响应宽限（外层中止立即中止会话，等到 sessionId 后回发 /v2/cancel）；旧版超大文本 preview 不自动接收不内联展示、人工确认后返回上传令牌；快捷重命名隐藏文件前导点与扩展名大小写保留修复；诊断快照 runtime.webSharePages 与测试钩子；0.6.544：设备方向可达性汇总（computeLanDiscoveryReachability：出站任一 reachable→works、否则任一 failed→failed、否则 unknown；入站任一 inboundAt>0→works；https 标记）与通道精确查询；/register 回拨探测（仅 outbound=untested 且 inboundAt>0，20ms 调度、inFlight Set 去重，成功/失败后不重复回拨）；错误文本脱敏（剥离 http(s) URL userinfo/search/hash，pin= 替换 pin=***；覆盖临时请求、LocalSend 原始请求/上传/下载/注册/探测/扫描与发现记录错误）；固定指纹 TLS 建连/握手 5 秒超时（普通 HTTPS 12 秒，整体请求超时不变）；设备发现记录弹窗方向箭头与 HTTPS 徽标（已验证显示 HTTPS 已验证，否则有 HTTPS 通道显示 HTTPS）及快照字段；测试钩子 lanDiscoveryReachabilityForTest、lanDiscoveryComputeReachabilityForTest、lanDiscoveryChannelForTest、lanTempRedactErrorForTest；0.6.543：待发送文本清单（extraVirtualFiles 合并磁盘/共享扫描结果与内存文本文件，单文本无文件保留 v2 内联 preview；第三方 LocalSend 路径先落盘临时文本文件发送后清理）；末位数字快速连接（1~254 且令牌为空时用本机 IPv4 网卡 /24 前缀构造候选，探测 53317 HTTP/HTTPS，命中即选中）；最近连接设备（仅成功手动连接的第三方互传设备，baseUrl/name/tls/fingerprint/pinRequired，localStorage key syfe.lanTemp.recentDevices.v1，最多 5 条，支持点击重连与清空，不保存临时令牌）；待确认接收快捷键（接收页签、无输入焦点与确认弹窗、存在 pending 时 Enter 接受/Escape 拒绝，带修饰键不处理）；Prometheus 运行指标（只读收集服务状态、HTTP 连接、传输累计/速率、运行内存/uptime、发现通道、任务文件/字节/完成度/扫描同步时间、设备活跃与连接/请求计数；诊断窗口复制运行指标，支持包新增 metrics.txt）；测试钩子 lanTempHashtagCodeForTest/lanTempHashtagHostsForTest/lanTempMessageBatchFilesForTest/lanTempBatchPreviewForTest/lanTempRecentDevicesForTest/lanTempRecordRecentDeviceForTest/lanTempClearRecentDevicesForTest/lanSyncMetricsTextForTest/lanSyncMetricsFormatForTest。0.6.509：接收 PIN（receivePin：去首尾空白最长 32 字符；/temp/ping 返回 pinRequired；offer 通过 query/header/agent args 校验 PIN；同 IP 连续 3 次失败 5 分钟窗口内返回 429，正确 PIN 清零）；发送端/接收端 SHA-256 校验和（createChecksums 默认关、verifyChecksums 默认开；桌面 Node crypto 与移动端纯 JS 增量 SHA-256；offer 携带 sha256，接收边收边算，完成后比对不一致返回 422 删除暂存文件并失败；保存记录 verified 与 sha256）；持久化接收历史（saveToHistory 默认开，localStorage 最多 500 条记录文件名/大小/发送者/留言/时间/保存路径/sha256/verified；接收页展示、打开位置、复制路径、移除、清空）；收藏设备（localStorage 最多 100 台，在线/最近/收藏区收藏与取消收藏、收藏区直达发送、离线收藏设备保留、设备发现携带 senderId 与 pinRequired）；仅自动接收收藏设备（QuickSaveMode.paired 语义，autoAcceptFavoritesOnly 默认关；全自动/仅收藏/关闭三态互斥，收藏匹配 deviceId 或 senderId，自动接收结果标注来源）。0.6.510：LocalSend v2 兼容接收服务端（/api/localsend/v1|v2/info、/v2/register、/v2/prepare-upload、原始二进制 /v2/upload、/v2/cancel；prepare 挂起等待确认后返回 sessionId+逐文件 token 或 403，全部跳过 204；PIN/自动接收/收藏/校验和/历史复用；上传按 fileId+token+来源 IP 校验；SHA-256 不一致 422 失败清理暂存；224.0.0.167:53317 组播公告，仅临时接收与兼容开关均开启且电脑端发送）；接收确认前逐文件跳过/重命名（待确认前 60 项可编辑，确认时重算总大小、跳过不落盘、全跳过直接完成；发送端合并最终清单并跳过）；快速文本发送（UTF-8 写 message-YYYYMMDD-HHmmss.txt 走同一临时传送并清理临时目录）；发送完成后自动关闭窗口（autoFinish 默认关，设置页与发送页开关）；临时传送对话框与设置页接入新开关、文本发送与逐文件选择；配置备份/脱敏支持包纳入 lanTempLocalSendCompat、lanTempAutoFinish；手机端验证设置与快速文本/自动关闭界面，LocalSend 兼容开关仅在电脑端显示。0.6.526：发送端 v2 HTTP 协议（GET /api/localsend/v2/info 探测；POST /v2/prepare-upload 携带 info/文件清单/SHA-256/修改时间，支持 pin 查询参数并映射 401 PIN 需要或错误/403 拒绝/409 会话占用/422 校验失败/429 PIN 尝试过多；POST /v2/upload 原始字节流 application/octet-stream 精确 Content-Length，4MB 分块读取并应用全局限速与进度，无 token 文件记为跳过；POST /v2/cancel 在取消或失败时通知接收端；204 全部跳过提示）；发送页手动地址支持裸 IP/ip:port/http://host:port 默认端口 53317，附近设备与「局域网设备」面板展示 LocalSend v2 设备并可直接发送（文本消息同样走 v2）；LocalSend 组播发现监听 224.0.0.167:53317（解析 alias/version/deviceModel/deviceType/fingerprint/port/protocol，忽略自身 fingerprint、HTTPS 公告与非 v2 版本，20 秒 TTL，第三方兼容关闭时停止）；双向取消通知（本机接收端取消/拒绝时按发送方 info.port 回发 /v2/cancel；本机服务端收到 /v2/cancel 时结束本机接收会话或按来源 IP 匹配并对发送端 abort 上传，只发送不接收时也放行，兼容开关关闭返回 404）。0.6.527：HTTPS/mTLS 双向自签证书（参考 cert.rs/server/mod.rs/client_cert_verifier.rs/server_cert_verifier.rs/v2.rs/discovery/mod.rs）：纯 node:crypto 生成自签 RSA-2048 X.509 证书（CN=LocalSend User、有效期 1975~4096、SHA-256(DER) 大写指纹）并持久化到配置；电脑端启动独立 HTTPS 旁路服务（默认端口 53317，可配置，requestCert=true 后 secureConnection 手动校验证书存在/有效期/自签，仅暴露 /api/localsend/* 端点），失败只记录错误并回退 HTTP 不阻断主局域网服务；发送端使用本机证书作客户端证书并校验对端有效期/自签与期望指纹，不匹配在 TLS 握手阶段中止不发 HTTP 请求；HTTPS 的 info/prepare-upload/流式 upload/cancel 与接收端 mTLS 取消回发/接收会话 senderId=对端证书指纹全链路支持；临时接收上线时 v2 组播公告切换 protocol=https、旁路端口与证书指纹，否则回退 http；监听端解析并忽略自身指纹，HTTPS 设备标记 tls/certFingerprint 并生成 https:// 地址；设置页新增 HTTPS（mTLS）开关与端口、临时传送对话框与局域网设备面板显示 HTTPS 标签并支持手动 https:// 地址连接；独立测试库 CDP 实测 45 项通过。0.6.528：LocalSend v2.2 Download API 服务端（shared download 运行时、GET /v2/info 与组播公告 download 标记、POST /v2/prepare-download 无共享 403/PIN 401/429/同 IP 会话复用/4 小时与 128 上限、GET /v2/download 会话 IP 与 fileId 校验、application/octet-stream + Content-Disposition attachment + Content-Length + no-store/nosniff 流式分块并应用发送限速）；客户端共享下载（查看共享清单、单文件/全部下载至临时接收目录、.part 临时文件、大小与可选 SHA-256 校验、接收限速、同名覆盖策略落盘、mtime 保留与历史记录、HTTPS 证书指纹固定、HTTP 保存指纹发送/下载前重查）；临时传送对话框新增加共享下载提供方控件与「对方共享下载」区块（收藏/在线/手动 LocalSend 目标均可）；收藏设备新增 protocol/tls/fingerprint/version 与下载能力标记，设备面板支持 LocalSend 收藏与「可共享下载」徽标，发送到收藏设备前校验已保存指纹（HTTP 探测 /v2/info 不一致拒绝）；register JSON 请求体 64KB、prepare-upload 64MB 超限返回 413、畸形 JSON 400；独立测试库 CDP 实测覆盖下载服务端/客户端、PIN、会话隔离、413、指纹拒绝、发现公告与 UI 控件。0.6.529：Web Share 网页互传（默认关闭 lanTempWebShareEnabled；GET /、/index.html、/i18n.json、/favicon.ico 路由与 403/405/HEAD 语义；/i18n.json 11 个中文字段；上传/下载/403 页面内联 CSS/JS、no-store/nosniff/Referrer-Policy/严格 CSP；上传页粘贴/选择/拖拽 + PIN + prepare-upload + 逐文件 upload 并复用 PIN/自动接收/校验和/跳过重命名/接收历史；下载页自动 prepare-download、sessionStorage 会话、错误中文提示、DOM 安全渲染文件清单与下载链接；设置页开关与临时传送对话框网页互传区块/复制/浏览器打开/状态提示；HTTPS 旁路开启网页互传时无客户端证书浏览器可访问页面与 /api/localsend/*，关闭恢复 mTLS 阻断；配置备份/诊断/支持包纳入 lanTempWebShareEnabled），独立测试库 CDP 实测 55 项通过。0.6.530：网页上传自动接收（receiveViaLinkAutoAccept → lanTempWebShareAutoAccept 默认关闭，浏览器上传页携带 X-Syfe-WebShare: upload，网页互传与开关开启且 PIN 校验通过后自动接受并记录 autoAcceptedFromWebShare 与历史来源，不影响普通/收藏自动接收）；发现网卡白名单/黑名单（networkWhitelist/networkBlacklist → lanDiscoveryInterfaceWhitelist/lanDiscoveryInterfaceBlacklist，逗号/分号/空白/换行分隔、* 通配一个地址段、整张网卡全部地址匹配，过滤地址枚举/广播与组播发送和监听成员/连接串/网页互传地址，过滤后无可用网卡不回退受限广播与默认组成员，不改变监听地址与局域网判定/限速，设置页使用多行输入框）；在线设备超时（discoveryTimeout → lanDiscoveryTimeoutSec 默认 20 秒、范围 5~300，resolveLanDiscoverySettings 输出 timeoutSec/timeoutMs，prune/listLanPeers 按新超时清理）；设备类型与型号（DeviceType/deviceModel → lanTempDeviceType 自动/desktop/mobile/web/headless/server、lanTempDeviceModel 默认 SiYuan Desktop/Mobile 并截断 80 字符，用于组播公告/v2 info/出站 info，网页浏览器上传保持 Web Browser/web）；六项配置接入设置页回填保存、临时传送对话框复选框、配置备份导入导出校验与诊断报告/支持包 discoverySettings/temporalDevice；独立测试库 CDP 实测 32 项通过。0.6.532：POST /api/localsend/v2/register 探测确认（手动地址连接与收藏设备发送前校验优先 register，HTTPS 以 mTLS 证书指纹为身份、HTTP 取响应 fingerprint，旧端点 404/405/501 回退 GET /v2/info）与 /24 子网回退扫描（lanTempLocalSendProbe / scanLanLocalSendHosts / scanLanLocalSendSubnets：本机可用 IPv4 网卡 /24 其他主机、默认并发 50、单请求超时 500ms、HTTPS 优先再 HTTP、同一网卡同时只允许一个扫描、跳过自身/虚拟/被过滤网卡，结果去重合并进 LocalSend 发现表；侧栏面板与临时传送对话框「扫描互传设备」按钮，getLanLocalSendScanSnapshot 可观测），独立测试库协议与界面实测通过。0.6.531：自定义第三方互传 IPv4 组播地址（lanTempLocalSendMulticastGroup，默认 224.0.0.167，仅接受 224.0.0.0~239.255.255.255，非法/空回退默认，设置页回填保存、配置备份校验非法值拒绝并归一化）；固定 IPv6 组播 ff12::fd3a:e420（端口 53317），IPv4 逐网卡 setMulticastInterface 发送、IPv6 逐网卡加入/发送并记录加入数与错误；发现启动/刷新时按 100/500/2000ms 突发公告 3 次，公告 JSON 增加 announce:true；v2 prepare-upload 单会话槽位（已有 pending/accepted/receiving 会话返回 409 Blocked by another session）、无 sessionId 的 /v2/cancel 按来源 IP 取消待确认会话、mTLS 客户端证书指纹与 info.fingerprint 绑定（不一致 403 Fingerprint does not match the client certificate，register 仅记录日志不改响应）、fileName 先 NFC 规范化再清理路径、单文件校验失败最多 3 次重试（前两次 422 保留会话与 token、清理暂存并重置文件状态，第 3 次失败释放槽位；上传流异常同样失败清理）、发送端 422 用同一 sessionId/token 最多重试 3 次；lanTempLocalSendHttps/lanTempLocalSendHttpsPort/lanTempLocalSendMulticastGroup 纳入设置页、配置备份与诊断报告「设备发现」互传组播行；独立测试库协议实测 v2 HTTP 24 项、发送端重试 5 项、mTLS 8 项全部通过。0.6.533：共享下载待确认与自动接受（prepare-download 默认挂起、5 分钟超时、同 IP 替换旧请求、客户端断开清理、面板共享下载请求列表接受/拒绝、网页下载页等待/拒绝提示、lanTempWebShareDownloadAutoAccept 默认关、快照 pendingDownloads/acceptedDownloads/autoAcceptDownloads）；v2 文本消息 preview（发送端单 text/* ≤16KiB 填 preview 且 204 视为送达，接收端识别消息不自动接收不落盘、确认后返回 204 并写入 isMessage 历史、历史预览/复制文本）；HTTP 连接限额（总 64/单 IP 8、回环不限制单 IP、IPv4-mapped IPv6 归一、超限断开，lanTempInfo 与诊断 server.connectionLimit 统计）；文件名清理（NFC、非法字符与尾部点空格替换折叠、Windows 保留设备名前缀 _、255 字节 UTF-8 字符边界截断、空名 untitled、拒绝路径穿越）；移动端模拟器实测补齐：agent 隧道临时接收移除 Buffer 依赖（纯 JS UTF-8 字节计数、纯 JS Base64 分片上传），移动端默认设备名区分平台，移动端临时发送支持 shared:// 文件/目录扫描、4MB 分片读取上传与内存文本消息（插件新增 lanTempSendText），发送页移动端提示 shared:// 路径并隐藏本机选择按钮。0.6.536：会话内存设备发现记录（参考 packages/core/src/discovery/store.rs：按设备 ID/指纹归一、confirmed/verified、通道 protocol://host:port 出站 untested/reachable/failed 与出站时间/错误、入站时间、最近确认时间、每台最多 16 通道/100 日志、设备上限 200、500ms 同类型同通道合并、已验证 HTTPS 丢弃未认证 HTTP 通道并忽略未认证 HTTP 观察、最佳通道按可达状态/地址优先级/最近确认时间排序）；观察/出站接入 LocalSend 组播、register、prepare-upload、syfe UDP/临时 ping|offer、发送端请求头与失败超时/扫描探测；新增设备发现记录弹窗、侧栏「发现记录」入口/设备摘要/「通道/日志」按钮、在线/收藏/临时设备最佳通道拨号、诊断报告计数与支持包 runtime.deviceDiscovery；网页互传二维码（参考 web_share_page.dart 与 qr_dialog.dart，复用通用二维码弹窗、优先 HTTP 地址、复制网页地址、localStorage 缓存与分离窗口 lanShareQr 重建）；安卓模拟器实测通过。0.6.537：设备发现记录弹窗收藏/取消收藏（写入临时传送收藏，保留最佳通道协议/地址端口/HTTPS/指纹/版本/最近在线）、复制日志（`[YYYY-MM-DD HH:mm:ss] 事件 详情` 新→旧）、验证身份；联合指纹验证页（两端 64 位证书指纹归一化后字典序排序拼接，文本模式 128 位联合指纹；图标模式 SHA-256 前 128 位按 LocalSend 260 个 Material 图标字母表转换 16 个图标 4 列网格显示，内嵌 WOFF2 字体子集，支持图标/文本切换与复制文本指纹）；网页互传二维码内嵌 PIN（`?pin=<URL 编码>`，明文地址与复制保持不带 PIN，弹窗显示密钥 PIN 行）与共享下载待确认请求数 1 秒轮询（有请求时显示警告文案，0 条或共享停止隐藏）；分离窗口缓存保留 pin/watchPendingDownloads；新增测试钩子 lanFingerprintVerifyForTest、lanDiscoveryLogTextForTest、lanQrPayloadForTest、lanQrDialogOpenForTest、lanQrDialogSnapshotForTest。0.6.538：待接收文件快捷重命名（参考 QuickActionsDialog 与 selected_receiving_files_provider.dart：计数器模式支持前缀、零填充与按字母顺序排序，随机 UUID v4 模式，仅重命名未跳过文件并保留目录与扩展名（扩展名小写），非法前缀行内报错，重置恢复全部原始文件名并重新勾选）；网页地址/PIN 放大显示（参考 ZoomDialog 与 web_share_page.dart：大字号展示网页地址、PIN 与待确认下载请求数，1 秒轮询，支持复制地址与关闭，临时传送对话框网页互传区新增「放大显示」按钮）；测试钩子 lanQuickRenameMapForTest、lanTempSeedPendingForTest、lanTempQuickRenameForTest、lanTempResetPendingForTest、lanZoomDialogOpenForTest、lanZoomDialogSnapshotForTest。0.6.539：收藏设备手动添加/编辑与自定义别名（参考 FavoriteEditDialog/FavoritesDialog/FavoriteDevice.customAlias：收藏区始终显示「添加收藏」与每项「编辑」，添加弹窗支持名称、地址、端口、连接码/临时令牌，基于 syfe-temp 连接码或 LocalSend register 探测后写入收藏，名称非空时标记 customAlias；编辑弹窗校验名称/地址/端口并保存，改过名称后 customAlias=true，之后发现自动同步不再覆盖别名，取消收藏带确认；校验规则：名称≤120 字符且编辑时必填、地址非空且不含空白/斜杠/查询/片段、端口 1–65535 整数、令牌≤200 且不含换行；地址解析兼容 syfe-temp://、syfe-lan://、http(s)://、host:port 与裸主机；syfe /temp/ping 补充 deviceId 复用真实设备身份）；接收历史单条详情与打开接收目录（参考 FileInfoDialog/receive_history_page.dart：每个历史条目新增「详情」弹窗，文件显示文件名、保存路径、大小、发送者、接收时间、完整性校验与 SHA-256、留言；文本消息显示类型、内容、大小、发送者、接收时间、SHA-256/附言；标题栏新增「打开接收目录」，桌面端 shell.openPath 打开当前接收目录，移动端提示接收目录路径）；共享下载请求设备信息解析（参考 UserAgentAnalyzer/parseDeviceInfoFromUserAgent：Firefox/Chrome/Safari/Opera/Edge/Internet Explorer/Insomnia 与 Windows/Android/macOS/iOS/Linux 解析为「Browser (OS)」，单侧或未知回退原始 UA/默认文案）；测试钩子 lanTempAddFavoriteForTest、lanTempEditFavoriteForTest、lanTempValidateFavoriteForTest、lanTempNormalizeFavoriteTargetForTest、lanTempListFavoritesForTest、lanFavoriteEditDialogOpenForTest、lanFavoriteEditDialogSnapshotForTest、lanTempHistoryInfoRowsForTest、lanTempHistoryInfoOpenForTest、lanTempHistoryInfoDialogSnapshotForTest、lanTempUserAgentDeviceForTest。0.6.540：单次接收目录更改（destDir 仅作用于 pending 请求、空值恢复默认、桌面支持绝对路径/相对工作空间//data 映射、移动端仅 shared://…；setLanTempPendingDestination 更新 savedDir/stagingDir，桌面普通/v2 上传与移动端 agent 隧道最终落盘均优先 destDir，不修改全局 lanTempReceiveDir）、PIN 随机生成与显示隐藏（generateLanTempPin 6 位去 0/O/1/I/L 字符，设置页与临时传送接收/发送 PIN 输入切换明文并显示行内错误）、进度速度/剩余时间/逐文件进度/用时（computeLanTempProgressStats、formatLanTempSpeed/formatLanTempDuration；tempView 暴露 fileReceivedBytes/fileDone；接收卡片与侧栏面板「更改目录」入口、对话框进度明细、发送进度平均速度与剩余时间）；测试钩子 lanTempGeneratePinForTest、lanTempValidateDestForTest、lanTempSetPendingDestForTest、lanTempDestDialogOpenForTest、lanTempDestDialogSnapshotForTest、lanTempProgressStatsForTest、lanTempSpeedFormatForTest、lanTempDurationFormatForTest、lanTempSeedReceivingForTest。0.6.541：待接收单文件改名与逐文件状态（validateLanTempSingleFileName/renameLanTempPendingFile，非法文件名/路径分隔符/Windows 保留名/长度校验与扩展名沿用，已跳过文件禁止改名；列表状态徽标 原名/已重命名/已跳过 与改名按钮；改名弹窗行内报错/保存刷新）、本机网络接口预览与过滤规则编辑（buildLanNetworkInterfacePreview/listLanNetworkInterfaces，逐网卡地址/使用中与忽略原因；isValidLanInterfaceFilterRule 校验 IPv4/IPv6 或 * 通配网段；网卡对话框未过滤/白名单/黑名单三模式、规则增删、行内报错、保存后重启发现服务；移动端空状态提示）、连接排障（buildLanTroubleshootReport 4 项检查/4 条 Windows 防火墙命令/3 条常见问题；排障弹窗刷新、打开网络接口弹窗并回刷、关闭；移动端隐藏防火墙区块）；测试钩子 lanTempValidateFileNameForTest、lanTempRenameFileForTest、lanTempFileNameDialogOpenForTest、lanTempFileNameDialogSnapshotForTest、lanNetworkInterfacesForTest、lanNetworkInterfacesDialogOpenForTest、lanNetworkInterfacesDialogSnapshotForTest、saveLanDiscoveryInterfaceRulesForTest、lanTroubleshootReportForTest、lanTroubleshootDialogOpenForTest、lanTroubleshootDialogSnapshotForTest。0.6.542：LocalSend v2 文件 MIME 1:1 映射（1001 个扩展名表，官方默认表首个扩展名优先，.py/.yaml 等未收录扩展名回落 application/octet-stream）、文本消息纯 http/https 链接识别与待确认/历史复制文本/打开链接（待确认复制或打开前先接受并记入历史）、接收历史详情动作（消息复制文本/打开链接；文件桌面复制路径/打开文件/打开所在文件夹，移动端复制路径/查看保存路径）、发送清单摘要（已选择 N 项、文件/文件夹/不可用项数量、文件合计大小、文件夹发送前扫描）、逐文件类型徽标/缺失状态/桌面打开/清空全部、自动接收与仅收藏自动接收提示弹窗及关闭 HTTPS 加密提示弹窗、清空接收历史二次确认与取消发送二次确认（继续发送保持传输/确认取消中止并通知对端）；测试钩子 lanTempMessageLinkForTest、lanTempFileKindForTest、lanTempMimeForTest、lanTempPickSummaryForTest、lanTempNoticeDialogOpenForTest、lanTempNoticeDialogSnapshotForTest、lanTempConfirmDialogSnapshotForTest。",
        referenceVersion: "1.19.2+67",
        referenceCommit: "c9c3e3fc",
        unreferencedFeatures: "0.6.565：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；回车确认仅作用于现有弹窗文本输入框，不改变按钮点击与 PIN/密码输入流程。0.6.564：仍不迁移 Flutter 页面栈、Rust 单槽状态机、多语言与全局发现/中继；发送源校验为文件存在性/可读性与大小一致性预检，不尝试自动重试源文件读取错误，不改变 v2/私有协议端点与分片格式。0.6.563：不迁移 Rust 单槽 pending 状态机、Flutter 上传控制器与多语言；仍以现有共享 Map 状态机、私有 HTTP 会话重试与网页内联脚本实现，不新增独立端点或模块；重试上限固定为 3 次，不对终态会话继续重试。0.6.562：不迁移 Flutter DeviceListTile 布局/主题与 Rust 单槽 pending 状态机，仅以原生 HTML/CSS 徽章与共享 Map 定时器实现；协议徽章仅对第三方互传设备展示，原生思源设备不显示 HTTP 明文徽章；超时定时器不改变已接受/接收中会话的进度、取消与历史保留语义；0.6.561：不迁移 Flutter 页面栈/主题/多语言与独立弹窗布局，仅通过现有操作行 CSS 换行实现；移动端无本机证书身份时仍按既有逻辑不显示「验证发送方」；0.6.560：不迁移 LocalSend 的 Dart Socket/Dart 服务隔离与 App 生命周期壳层，插件以主进程监听与页面可见性事件实现；回环探测仅验证本机 TCP 可连接，不验证对端链路；系统时间格式使用 WebView/Intl 可用区域与时制偏好，不读取桌面系统自定义日期模板；仍不迁移 Flutter 页面栈/全局发现/中继。0.6.559：自动关闭仅作用于临时传送对话框完成后的 3 秒倒计时且可取消，不新增后台服务或全局关闭策略；取消二次确认沿用现有临时传送确认框组件，不迁移 Flutter 独立页面栈；0.6.558：缩略图仅桌面端本地栅格图片，不处理移动端共享路径与视频封面；外部协议只调用现有浏览器/系统打开封装，不执行原生文件；不迁移 Flutter 页面栈/主题/多语言与全局发现/中继；0.6.557：仅提供二维码弹窗与本地图片扫码识图，不迁移 Flutter 页面栈/主题/多语言与相机能力；0.6.556：仅提供发送/接收页验证按钮与独立联合指纹弹窗，不迁移 Flutter 页面栈与全局发现/中继；移动端暂无本机 HTTPS 证书身份时隐藏验证入口（不再显示不可用按钮）；仍不迁移 Flutter 页面栈/App 壳层/多语言。0.6.555：文件夹递归上传仅支持网页上传页，不迁移 Flutter 移动端手势/系统文件选择器；上传页不保留空目录（仅统计提示），不支持取消单个目录扫描，不支持断点续传与多目录并发扫描；仍不迁移 Flutter 页面栈/App 壳层/多语言与全局发现/中继。0.6.554：屏幕常亮仅移动端真实持有（桌面为 noop，仅记录逻辑计数），不新增后台服务/前台通知渠道；取消上传清理仅针对当前插件的暂存产物，不处理外部客户端残留文件；仍不迁移 Flutter 页面栈/App 壳层/多语言与全局发现/中继。0.6.553：剪贴板仅读取文本或单个图片，不读取文件/富文本/多图混合；仍不迁移 Flutter 页面栈/App 壳层/多语言；0.6.552：what's new 横幅使用插件本地存储状态，不迁移 Flutter 页面栈/多语言；随机别名仅生成名称、不自动保存；失败任务重试仅针对当前会话内存后台任务，不跨应用重启持久化；自定义 403 模板仅读取局域网同步数据目录 web/error-403.html，缺失/异常回退内嵌 403 且关闭网页互传仍返回 HTTP 403；0.6.551：多地址列表仅覆盖桌面端网页互传区；移动端没有本地监听端口，网页互传区继续隐藏，不展示不可访问地址；不迁移 LocalSend Flutter 独立页面栈/主题/多语言/Service Worker/PWA、WebRTC 与全局发现/中继；0.6.550：链接分享为一次性动作（复用现有共享下载，不持久化为发送模式，不提供公网链接/链接历史）；后台发送任务仅保存于当前会话内存，不跨应用重启持久化，也不提供队列恢复/后台服务跨进程发送；不迁移 SendModeHelpDialog 的 Flutter 独立页面栈与多语言；不迁移官方 WebRTC、全局发现/中继与 App 壳层设置；0.6.549：不迁移 discovery_debug_page 的 Flutter 页面栈、原生日志消费者与多语言；发现调试日志仅内存环形缓冲 200 条不落盘、不导出文件系统日志；主动公告在移动端/无广告端口/发现未启动时仅记录并提示原因，不做强制广播；发现缓存仅会话只读快照不含令牌；0.6.548：不迁移 LocalSend 移动端原生安全调试页/Flutter 页面栈/多语言；证书身份在缺少桌面加密能力的移动端仅显示明确不可用提示；HTTP 日志仅保留内存环形缓冲不落盘、不导出 HAR；v3 仅用于客户端握手探测，不新增长驻 v3 服务端会话；移动端直接 v2/v3 探测按既有能力边界提示需要思源桌面端；0.6.547：仅实现本机文件/文件夹路径拖入，不迁移 LocalSend Flutter DropTarget 的移动端手势与跨平台文件选择器；仍不迁移 Flutter 独立页面栈/App 壳层/多语言。 0.6.546：v3 仅实现 nonce/register 服务端端点，不启用 v3 客户端、不迁移官方未启用的 v3 全链路传输与媒体下载新字段；nonce 缓存为会话内存 LRU，不落盘；暂存清理按 24 小时固定阈值（无设置项），只清理已知前缀目录/文件且跳过活跃会话，不递归未知文件。全局发现服务器、Android 原生前台服务与通知渠道、手机端本地直接监听 v2 端口（手机端仅经电脑端设备隧道转发接收）、完整设置页结构与多语言文案不迁移；HTTPS 仅使用插件自动生成的自签证书身份与固定指纹校验，不提供导入自选证书/自定义信任库或关闭客户端证书校验（网页互传开启时浏览器访问页面与 /api/localsend/* 免客户端证书，由手动信任自签证书替代，对应参考 web.rs 的 mandatory_client_auth=false 语义），不迁移官方全局发现/中继协议。0.6.528：Download API 仅迁移共享下载会话与文件拉取，Web Share 前端页面与浏览器 UI 已于 0.6.529 补齐；共享文件清单在 UI 中最多展示前 50 项（会话清单仍完整）；HTTP 收藏设备发送前指纹重查为设备身份变化保护，不具备 HTTPS 传输层防篡改/IP 绑定。0.6.529：Web Share 仅迁移页面路由、上传/下载流程与免客户端证书访问，不迁移官方 Service Worker/PWA 安装、多语言 i18n 资源文件（/i18n.json 固定返回中文 11 字段）与浏览器端分块/断点续传；页面不含 frame-ancestors 限制，不暴露官方全局发现/中继。0.6.530：discoveryTimeout、networkWhitelist/networkBlacklist、deviceType/deviceModel 与 receiveViaLinkAutoAccept 已迁移；不迁移 Android 原生壳层专有设置与全局发现服务器。0.6.531：自定义 IPv4 组播组、IPv6 组播 ff12::fd3a:e420、逐网卡发送、100/500/2000ms 公告突发与 v2 单会话/指纹/NFC/校验重试已迁移；不迁移单槽 pending 超时清理定时器（沿用待确认 TTL 与请求销毁清理）、App 壳层设置（sendMode/alwaysOnTop/saveWindowPlacement/enableAnimations/saveToGallery）与实验性 v3 nonce exchange；0.6.532 起 HTTP register 探测确认与 /24 子网回退扫描已迁移（仅手动按钮触发、不周期自动扫描，本地 IPv4 网卡经现有虚拟网卡过滤与发现白/黑名单过滤），仍不迁移 LocalSend App 壳层设置、全局发现/中继、官方 Service Worker/PWA 与单槽 pending 独立超时定时器。0.6.533：共享下载待确认仅按来源 IP 保留 1 条 / 5 分钟 TTL，不实现官方会话列表持久化；连接限额为单进程统计（主 HTTP 与 HTTPS 旁路共用），不按系统文件描述符自动调整；文本消息不写文件，历史条目不提供本地路径；未迁移官方 Web Share 二维码弹窗（已于 0.6.536 迁移为「网页互传二维码」：复用现有内置二维码组件生成 SVG，优先编码 HTTP 网页地址、无则 HTTPS，可复制地址；已于 0.6.537 补齐内嵌接收 PIN、弹窗密钥 PIN 行与待确认下载请求实时计数；仍不迁移官方 ZoomDialog 投屏/放大视图（已于 0.6.538 迁移为网页地址/PIN 放大显示弹窗并接入网页互传区「放大显示」按钮）；0.6.538 已迁移 QuickActionsDialog 为待接收文件快捷重命名与重置；仍不迁移 App 壳层设置、多语言 i18n、Service Worker/PWA、单槽 pending 独立超时定时器、浏览器端分块/断点续传与全局发现/中继）；0.6.537：设备身份验证页嵌入现有设备发现记录弹窗（无独立页面路由/页面栈），不持久化已验证设备名单；图标字母表顺序与官方一致，字形取自官方 Material Icons baseline 码点（door_front_door 因较新 Material Symbols 字体更名为 door_front，按 Flutter icons.dart 的 0xe1fc 映射），文本模式与官方完全一致；0.6.536：设备发现记录对齐 store.rs 的会话内存模型，不落盘到磁盘（仅诊断/支持包可导出快照），不迁移官方 Flutter 原生发现界面与后台发现服务，也不提供独立 HTTP 发现记录端点；界面文案不出现 LocalSend 品牌。0.6.539：收藏别名、收藏手工添加/编辑/删除、接收历史文件详情与打开接收目录、分享下载请求设备信息解析已迁移；添加收藏仅通过手动弹窗探测，不做官方扫码/收藏页二维码添加，收藏编辑不改连接令牌，不迁移 Flutter 独立页面与多语言；0.6.540：单次接收目标目录更改、PIN 随机生成/显示隐藏、接收/发送进度速度/剩余时间/逐文件进度/用时已迁移；未迁移 ReceiveOptionsPage 的移动端 save_to_gallery 开关与独立页面路由，未迁移 PinDialog 独立弹窗（以设置页与临时传送页内联控件实现），未迁移 ProgressPage 独立路由与动画/停止按钮，仍不迁移 WebRTC 传输、App 壳层设置、多语言与全局发现/中继；0.6.541：待接收单文件改名、网络接口预览/过滤规则编辑与连接排障已迁移；未迁移官方 Flutter 独立页面路由/表单组件与多语言；移动端无原生网卡读取能力，网络接口对话框展示空状态并仅保留规则编辑，连接排障自动隐藏 Windows 防火墙区块；防火墙管理员放行复用现有 PowerShell RunAs 实现，不迁移官方 App 壳层诊断与路由。0.6.542：MIME 映射严格按 Dart mime 默认表，未收录扩展名（如 .py/.yaml）有意回落 application/octet-stream；文本链接仅识别去掉首尾空白后无空白且为 http/https 的绝对地址，含空白或 file/ftp 不算链接；不迁移 Flutter 独立页面栈、多语言与 App 壳层；所有改动并入现有 src/，界面文案不出现第三方品牌。0.6.543：末位数字快速连接不用于需要令牌的思源临时接收，仅在第三方互传默认端口 53317 探测；最近连接不保存临时令牌；Prometheus 指标为只读文本导出，不新增长驻 HTTP /metrics 端点；仍不迁移 Flutter 独立页面栈/App 壳层/多语言。",
        newCommits: "0.6.565 参考既有提交 39584ae2（本地参考 HEAD c9c3e3fc0 未变）；复核既有提交 a6ee93b5、80816a3d、f5e1e667、b6225263、c833d501 均已由既有实现覆盖；0.6.562 参考既有提交 e13200e1（show HTTPS badge when encryption is enabled；本地参考 HEAD c9c3e3fc0 未变）及既有服务端 pending 超时行为；复核 179ac170/d73532df/612aeef2/0d9060ee/1f36be75/025f950e/e05d12a9 已在既有版本覆盖；0.6.561 参考既有提交 b7da2bab（fix: overflow when receiving links due to 3rd button in row；本地参考 HEAD c9c3e3fc 未变）；0.6.560 参考既有提交 89303dcf（auto restart dead http/multicast server）、63efbe6b（auto restart server on resume）、7088cadd（use configured device name for Use system name）、9529e915（respect system date and time formats）；本地参考 HEAD c9c3e3fc 未变；0.6.559 无新增上游提交（本地参考 HEAD c9c3e3fc 未变；参考既有 CancelSessionDialog 与 ProgressPage autoFinish）；0.6.558 无新增上游提交（本地参考 HEAD c9c3e3fc 未变；参考既有 SmartFileThumbnail、1.18.0 file_size_helper.dart、1.15.4 任意 URI 链接与提交 f9b0e361 路径冲突思路）；0.6.557 无新增上游提交（参考既有 qr_dialog.dart；本地参考 HEAD c9c3e3fc 未变）；0.6.556 参考既有提交 33532c9f（add verify button to send and receive page；本地参考 HEAD c9c3e3fc 未变）；0.6.555 无新增上游提交（本地参考 HEAD c9c3e3fc 未变；补齐既有 Web Share 文件夹上传能力，参考 packages/core 与 app 端递归选择语义）；0.6.554 参考既有提交 0ddf2536（进度页失败时释放 wakelock）与 0b4639ad（未完成上传删除临时文件；本地参考 HEAD c9c3e3fc 未变）；0.6.553 无新增上游提交（本地参考 HEAD c9c3e3fc 未变；参考既有实现 app/lib/util/native/file_picker.dart _pickClipboard）；0.6.552 参考提交 e843158c（更新后 what's new 接收页横幅）、6d356ed7（设备别名重新生成按钮）、109cb4f0（失败文件传输重试）及 1.18.2 关闭网页互传时自定义 web/error-403.html 模板行为（本地参考 HEAD c9c3e3fc）；0.6.551 无新增提交（本地参考 HEAD c9c3e3fc，复核 app/lib/pages/web_share_page.dart 的 WebSharePage localIps 逐地址复制/二维码/放大逻辑）；0.6.550 复核同一 HEAD c9c3e3fc 的近期提交与未合并分支：app/lib/model/send_mode.dart、app/lib/pages/tabs/send_tab.dart、send_tab_vm.dart 与 app/lib/provider/network/send_provider.dart（本地 HEAD 未变，无新增可拉取提交）；0.6.549 复核同一 HEAD c9c3e3fc 的近期提交与未合并分支：app/lib/pages/debug/discovery_debug_page.dart、app/lib/provider/logging/discovery_logs_provider.dart（本地 HEAD 未变，无新增可拉取提交）；0.6.548 复核同一 HEAD c9c3e3fc 的近期提交与未合并分支：app/lib/pages/debug/http_logs_page.dart、security_debug_page.dart、provider/security_provider.dart 与 packages/core/src/http/client/v3.rs、dto.rs、crypto/nonce.rs（本地 HEAD 未变，无新增可拉取提交）；0.6.547 复核同一 HEAD c9c3e3fc 的近期提交与未合并分支：6520d7fb 收藏编辑弹窗关闭后忽略异步结果、fca481e6 网页上传页整页拖拽与 dragDepth/上传中禁止拖入、9fea48e7 混合拖入跳过目录（本地 HEAD 未变，无新增可拉取提交）；0.6.546 复核同一 HEAD c9c3e3fc 的远程未合并 v3 分支（packages/core/src/http/server/v3.rs、server/mod.rs 路由、crypto/nonce.rs、http/dto.rs）与 58e74217（停止接收时取消排队/残留会话）、fe3bcf04（JSON 请求体大小限制）；0.6.545 复核同一 HEAD c9c3e3fc 的 0d9060ee（fix: anonymous sender fingerprint (#3754)）、deab2010（feat: allow customization of web share）、e05d12a9（fix: stop a send session that was cancelled while prepare-upload was answering (#3730)）、84b17d4b（fix: let cancellation interrupt reading prepare-upload and upload responses (#3725)）、1f36be75（fix: bound inline text previews to prevent large-message freezes (#3737)）、89881acb（fix: preserve extension case and leading dot in FilePathStringExt.withCount (#3756)）；0.6.544 复核同一 HEAD c9c3e3fc 的 ef257891（Expose channel direction reachability and probe peer on /register）、025f950e（strip request URLs from HTTP client errors so the PIN is not exposed）、541689d1（limit connection setup for pinned HTTP clients to 5 seconds）与 e13200e1（show HTTPS badge in device list tile when encryption is enabled），本地 HEAD 未变，无新增上游提交；参考本地 HEAD c9c3e3fc（0.6.543 复核 selected_files_page.dart/address_input_dialog.dart/last_devices.provider.dart/receive_page.dart，本地 HEAD 未变，无新增上游提交）；0.6.543 复核 Syncthing lib/api/api.go、lib/model/metrics.go、lib/connection*/lib/events/metrics.go（HEAD 3875bc416 未变）；参考本地 HEAD c9c3e3fc01fbf96a835838b067a30f51787344bc 内提交 179ac170（收藏设备发送校验已保存指纹）与 d73532df（JSON 请求体大小限制）；0.6.529 复核同一 HEAD 的 web.rs 与 assets/web/*（本地 HEAD 未变，无新增上游提交）；0.6.530 复核同一 HEAD c9c3e3fc（本地 HEAD 未变，无新增上游提交）；0.6.531 复核同一 HEAD c9c3e3fc（本地 HEAD 未变，无新增上游提交）；0.6.532 复核同一 HEAD c9c3e3fc（本地 HEAD 未变，无新增上游提交）；0.6.533 复核同一 HEAD c9c3e3fc（本地 HEAD 未变，无新增上游提交）；0.6.536 复核同一 HEAD c9c3e3fc 的 packages/core/src/discovery/store.rs、app/lib/pages/web_share_page.dart 与 app/lib/widget/dialogs/qr_dialog.dart（本地 HEAD 未变，无新增上游提交）；0.6.537 复核同一 HEAD c9c3e3fc 的 app/lib/pages/device_details_page.dart、verify_page.dart、util/fingerprint_alphabet.dart 与 app/lib/widget/dialogs/qr_dialog.dart（本地 HEAD 未变，无新增上游提交）；0.6.538 复核同一 HEAD c9c3e3fc 的 app/lib/widget/dialogs/quick_actions_dialog.dart、zoom_dialog.dart、app/lib/provider/selection/selected_receiving_files_provider.dart 与 app/lib/pages/web_share_page.dart（本地 HEAD 未变，无新增上游提交）；0.6.540 复核同一 HEAD c9c3e3fc 的 app/lib/pages/receive_options_page.dart、app/lib/widget/dialogs/pin_dialog.dart、app/lib/pages/progress_page.dart 与 app/lib/provider/network/send_provider.dart（本地 HEAD 未变，无新增上游提交）；0.6.541 复核同一 HEAD c9c3e3fc 的 app/lib/widget/dialogs/file_name_input_dialog.dart、app/lib/pages/settings/network_interfaces_page.dart、app/lib/pages/troubleshoot_page.dart 与 packages/localsend_isolates/lib/util/network_interfaces.dart（本地 HEAD 未变，无新增上游提交）；0.6.542 复核同一 HEAD c9c3e3fc 的 Dart mime 默认表（media_types.g.dart 的 mediaToExtensions）与 app/lib 文本消息/接收历史交互（本地 HEAD 未变，无新增上游提交）",
        newFeatures: "0.6.565 快捷重命名与收藏设备表单 Enter 确认（IME 组合输入保护、按钮与勾选框不重复触发）；0.6.562 HTTPS/HTTP 协议徽章（附近设备/收藏设备/发送候选卡片、锁图标与 data 属性、工具提示、窄屏不溢出）与待确认接收独立超时定时器（到期主动 expired、释放常亮/清理暂存/立即拒绝挂起确认、测试钩子）；0.6.561 待确认文本消息/链接操作按钮行自动换行（窄屏 5 按钮不横向溢出，移动端 4 按钮无溢出）；0.6.560 局域网同步监听意外关闭清理、回环探测与自动重启、回到前台重启发现/移动端强制重连隧道、移动端系统名称 UA 设备型号解析、临时传送与收藏时间跟随系统区域/时制；0.6.559 接收取消二次确认与传送完成 3 秒自动关闭倒计时（可取消、关闭按钮倒计时、桌面与安卓模拟器实测）；0.6.558 临时收发缩略图、十进制大小与速率、任意安全 URI 链接外部协议确认、嵌套父目录同名文件冲突防护与对应测试钩子；0.6.557 设备 ID 二维码弹窗与扫码识图（离线图片解码、多格式二维码解析与连接信息回填）；0.6.556 发送/接收页设备身份验证按钮与独立联合指纹弹窗（图标/文本切换、复制文本指纹）、HTTPS 已验证发送方指纹透出与测试种子钩子；0.6.555 网页互传上传页文件夹递归上传（拖入与选择文件夹、保留相对路径、分批遍历与统计提示、2000 文件上限、去重与防重入）；0.6.554 临时收发屏幕常亮与统一释放、取消/中断上传清理 .part 与迟到落盘/状态覆盖防护、upload 查询参数长度边界；0.6.553 剪贴板粘贴发送（文本优先入清单、剪贴板图片生成附件、重名编号、移除/清空、多设备后台发送、失败重试保留二进制附件）、网页互传安全响应头加固、Node 出站请求 User-Agent 与 Connection: close；0.6.552 更新后 what's new 接收页横幅（查看/关闭本版本提示与 pending 清理）、设备名称随机别名与使用系统名称按钮、后台发送失败任务重试按钮与重试状态机、关闭网页互传时自定义 web/error-403.html 模板优先；0.6.551 网页互传多网卡逐地址入口列表（全部 HTTP/HTTPS 地址枚举、逐地址复制/二维码/放大弹窗、多地址提示与窄屏样式、旧单地址函数兼容）；0.6.550 临时发送模式 single/multiple（lanTempSendMode）、多设备后台发送任务（并发 8/记录 30/同目标替换/进度/取消/移除/清空）、发送页说明弹窗与后台任务列表、链接分享一键共享下载、关闭窗口保留后台任务与单设备关闭取消；0.6.549 发现调试日志环形缓冲 200 条与 [HH:mm:ss] 格式化/复制/清空、调试中心第三页签「设备发现」、立即主动公告（IPv4 广播/IPv6 组播/第三方互传组播）、发现事件日志埋点（服务启停/组播监听/设备公告/探测/收到 /register 请求）、诊断/支持包 discovery-logs.txt 与 discovery-cache.json；0.6.548 HTTP 请求日志环形缓冲/脱敏/筛选/复制/清空、证书身份详情与二次确认重置并重启 HTTPS 旁路、调试中心双页签与侧栏入口、v3 nonce/register/probe 与 v2 回退自动探测、诊断/支持包 HTTP 日志与证书身份摘要；0.6.547 收藏编辑弹窗关闭竞态保护、网页互传上传页整页拖拽/文件夹跳过/重复去重/上传中拦截、桌面临时传送对话框与侧栏「局域网收发」文件拖入；0.6.546 LocalSend v3 nonce/register 握手端点与 200 条 LRU nonce 缓存、关闭临时接收立即取消活跃会话并 /v2/cancel、24 小时过期暂存产物清理、临时传送长文本溢出加固；0.6.545 匿名 TLS 发送者身份保护与匿名注册/准备上传；网页互传自定义 HTML 模板（upload.html/download.html/error-403.html）及「自定义网页目录」入口与错误回退；prepare-upload 取消 500ms 宽限并回发 /v2/cancel；旧版超大文本 preview 按消息请求人工确认；快捷重命名隐藏文件与扩展名大小写边界修复；诊断与测试钩子；0.6.544 设备方向可达性汇总与发现记录方向箭头/HTTPS 徽标、/register 入站后回拨探测（仅未测试通道一次，避免循环）、HTTP 错误 URL/PIN 脱敏（pin=***）、固定指纹 TLS 5 秒建连超时；0.6.543 待发送文本清单（多文本编辑/移除/清空随文件批发送，单文本仍内联 preview）、末位数字 1~254 /24 探测快速连接、最近连接设备（最多 5 条一键重连/清空，不保存临时令牌）、接收页 Enter/Esc 确认快捷键、只读 Prometheus 文本运行指标与诊断「复制运行指标」/支持包 metrics.txt；LocalSend v2.2 Download API（prepare-download/download、共享会话、IP 绑定、PIN、流式下载）；收藏设备协议/TLS/指纹字段与发送前指纹校验；register/prepare-upload JSON 请求体大小限制 413；0.6.529 Web Share 网页互传（/、/index.html、/i18n.json、上传/下载/403 页面、免客户端证书 HTTPS 访问、设置页与对话框入口及备份字段）；0.6.530 网页上传自动接收、发现网卡白/黑名单、在线超时与设备类型/型号设置对齐；0.6.531 自定义 IPv4 组播组与 IPv6 组播 ff12::fd3a:e420、逐网卡发送与 100/500/2000ms 公告突发（announce:true）、v2 单会话槽位 409 与会话取消释放、mTLS 指纹绑定 403 与 register 容错、文件名 NFC、校验失败 3 次重试与发送端 422 重试、HTTPS/端口/组播组配置接入设置页与备份诊断；0.6.532 POST /api/localsend/v2/register 探测确认与 /24 子网回退扫描（面板/临时传送对话框「扫描互传设备」按钮、同网卡互斥、并发 50/超时 500ms、HTTPS→HTTP、去重合并 LocalSend 发现表与扫描快照）；0.6.533 共享下载请求待确认/自动接受与新增共享下载请求列表及网页等待提示、v2 文本消息内联 preview 与 204 送达/不落盘历史、HTTP 连接限额 64/8 及统计、文件名清理规则增强（保留设备名/255 字节截断/空名回退）；0.6.536 设备发现记录（通道状态/观察日志/已验证 HTTPS 优先与最佳通道）、侧栏发现记录弹窗与诊断/支持包快照、网页互传二维码弹窗与分离窗口缓存；0.6.537 设备身份验证页（联合证书指纹排序拼接、SHA-256 前 128 位、260 个 Material 图标字母表 16 图标 4 列网格 / 128 位文本模式）、发现记录收藏/取消收藏与复制日志、网页互传二维码内嵌 PIN 与弹窗 PIN 行/待确认下载请求轮询、分离窗口保留 PIN/轮询设置；0.6.538 待接收文件快捷重命名（计数器/随机 UUID/重置）与网页地址/PIN 放大显示（ZoomDialog、待确认下载计数轮询）；0.6.539 收藏设备手动添加/编辑/取消收藏与自定义别名保护、接收历史单条详情弹窗与打开接收目录、共享下载请求 User-Agent 设备信息解析；0.6.540 单次接收目标目录更改（destDir/更改接收目录弹窗/侧栏入口）、PIN 随机生成与显示隐藏（设置页与临时传送页）、接收与发送进度速度/剩余时间/逐文件进度/完成用时；0.6.541 待接收单文件改名与逐文件状态（改名弹窗/行内报错/状态徽标/跳过禁用）、本机网络接口预览与过滤规则编辑（规则格式校验/三模式/移动端空状态）、连接排障（4 项检查/Windows 防火墙 4 条命令/3 条常见问题/移动端隐藏防火墙区块）；0.6.542 文件 MIME 默认表 1:1（1001 个扩展名）、文本消息链接识别与复制/打开动作、接收历史详情桌面打开文件/文件夹与移动端查看保存路径、发送清单摘要/类型徽标/缺失状态/打开/清空全部、自动接收/仅收藏/关闭加密提示弹窗、清空历史与取消发送二次确认",
        newVersion: "无（仍 1.19.2+67）",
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
