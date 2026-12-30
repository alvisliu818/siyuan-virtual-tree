import {DEFAULT_INDEX_BLACKLIST, DEFAULT_INDEX_WHITELIST} from "./utils/index-filter";
import {DEFAULT_SYNC_PROFILE, DEFAULT_SYNC_SCOPE, type SyncContentProfile, type SyncScope} from "./utils/sync-scope";
import {DEFAULT_TERMINAL_KEYMAPS, type TerminalKeymap} from "./utils/terminal-keymaps";

export type TerminalRightClickAction = "default" | "copyPaste" | "paste" | "nothing";

// 思源内核 /api/file/readDir 返回的目录项
export interface DirEntry {
    name: string;
    size: number;
    isDir: boolean;
    /** 0.6.889：是否符号链接/目录联接；扫描与主动发送跳过，避免跟随链接越出目录或形成循环。 */
    isSymlink?: boolean;
    updated: string;
    /** 内容哈希(仅网盘列目录且服务端提供时;同步引擎判内容变化用) */
    hash?: string;
    path?: string; // 虚拟条目(思源文档树)自带完整虚拟路径,普通文件条目无此字段
    // 以下仅虚拟条目(sydoc://)携带:文档自定义图标与子文档数(渲染思源文档树同款图标用)
    icon?: string;
    subFileCount?: number;
}

// 自定义命令显示位置:文件树右键 / Markdown 编辑器右键 / Markdown 页签页头
export type CustomMenuPlace = "file" | "editor" | "header";

// 文件树右键、编辑器右键与页头按钮里的自定义项(Commander 核心子集):
// 目标只指向本插件自己的命令(langKey),不碰思源内置命令,免得配置跨版本失效。
export interface CustomMenuItem {
    id: string;      // 稳定 id,用于排序与删除
    command: string; // 插件命令的 langKey(见 index.ts 的 addCommand)
    label?: string;  // 自定义显示名;空 = 用命令自带名称
    scope: "all" | "file" | "dir"; // 在文件 / 文件夹 / 两者上都显示(仅 place=file 生效)
    place?: CustomMenuPlace;       // 显示位置;缺省 = file(兼容旧配置)
    icon?: string;                 // 思源图标名,如 iconFunction;空 = 默认图标
    color?: string;                // 图标/文字颜色,#rgb 或 #rrggbb;空 = 主题默认
}

// 全局搜索命中结果
export interface SearchResult {
    path: string;
    lineNo: number;
    line: string;
    preview: string;
    // 命中类型:名称匹配(文件名/文件夹名) / 内容匹配 / 虚拟文档树(思源文档或块)命中
    kind?: "name" | "content" | "sydoc";
    name?: string;              // 名称匹配时的条目名
    isDir?: boolean;            // 名称匹配时是否为文件夹
    docId?: string;             // kind=sydoc:思源文档/块 id(点击走 openSiyuanDoc 定位)
}

// 插件配置
export interface EditorConfig {
    fontSize: number;
    tabSize: number;
    wordWrap: "on" | "off";
    /** Jupyter Notebook 代码单元格自动换行（默认开，对齐参考 jupyter 设置） */
    notebookWrap: boolean;
    // 代码编辑器右侧的导航窗格(Monaco 的 minimap 缩略图,点击可跳转)。
    // 默认开(与改动前一致);关掉后编辑区变宽,适合窄屏或不需要缩略导航的场景
    showMinimap: boolean;
    formatOnSave: boolean;
    searchMaxFileSize: number;
    /** 逐行 `权重:正则`，例如 `10:^Important/`；快速切换与 `[[:` 双链提示按路径权重排序 */
    searchWeightRules: string;
    fileTreeRoot: string; // 文件树根目录路径
    /** 外部存储根目录（留空 = <工作空间>/external/siyuan-virtual-tree，桌面端与移动端一致；相对路径基于工作空间，绝对路径按 <目录>/<工作空间名> 隔离） */
    externalStorageRoot: string;
    /** 局域网同步数据子目录（位于外部存储根下；留空 = lan-sync；仅支持相对子路径，禁止绝对路径与 ..） */
    lanSyncDataDir: string;
    terminalBackend: "auto" | "builtin" | "server"; // 终端后端:auto(优先内置)|builtin(内置)|server(外部服务)
    terminalShell: string; // 终端 shell:auto|pwsh|powershell|cmd|bash(Git Bash)
    terminalServerUrl: string; // 终端服务 WebSocket 地址(仅 server 模式)
    terminalShowStatusBar: boolean; // 终端顶部状态栏(目录/已连接/PTY/重启)是否显示,默认隐藏
    terminalFontSize: number; // 终端字号(配置档案未覆盖时使用)
    terminalFontFamily: string; // 终端字体
    terminalCursorStyle: "block" | "underline" | "bar"; // 终端光标样式
    terminalCursorBlink: boolean; // 终端光标是否闪烁
    terminalScrollback: number; // 终端回滚缓冲行数
    terminalTheme: "dark" | "light" | "solarized" | "contrast"; // 终端配色
    terminalRestoreHistory: boolean; // 关闭/重开终端时保存并恢复历史
    /** 终端页签标题前加「终端: 」前缀（对齐参考 terminal 的 showTerminalTabPrefix） */
    terminalShowTitlePrefix: boolean;
    /** 终端右键行为：default=显示上下文菜单；copyPaste=有选中复制否则粘贴；paste=仅粘贴；nothing=不响应 */
    terminalRightClickAction: TerminalRightClickAction;
    /** 自定义终端按键映射（缺省使用默认映射，见 utils/terminal-keymaps） */
    terminalKeymaps: TerminalKeymap[];
    siyuanWorkspacePath: string; // 思源工作空间系统路径(用于终端工作目录转换)
    colorTheme: string; // 代码主题:""=自动(优先扩展主题);"__siyuan__"=思源配色;其他=主题 name
    iconTheme: string; // 图标主题:""=自动(第一个);"__none__"=思源内置图标;其他=扩展 id
    marketTopBarIcon: boolean; // 顶栏「扩展市场」图标:false=隐藏(仍可用命令 ⇧⌘E 打开)
    markdownDefaultMode: "live" | "source" | "reading"; // Markdown 默认模式:实时预览 / 源码 / 阅读(对齐 Obsidian)
    // Markdown 编辑器引擎:现仅保留 cm6(CodeMirror 6);vditor / structured 已废弃,仅兼容旧配置读取
    markdownEditor: "vditor" | "cm6" | "structured";
    // 阅读模式的渲染引擎:现仅保留 cm6(只读富渲染);vditor / structured 已废弃,仅兼容旧配置读取
    markdownReadingEngine: "vditor" | "cm6" | "structured";
    // Excalidraw 集成：Markdown 嵌入预览、保存后自动导出、新建绘图默认子目录
    excalidrawEmbeds: boolean;
    excalidrawAutoExport: "none" | "svg" | "png" | "pdf" | "both" | "all";
    /** 点击 Draw.io 内嵌预览时的行为：打开编辑器 / 打开系统默认应用 / 打开只读预览器 / 无动作 */
    drawioPreviewClickAction?: "editor" | "defaultApp" | "viewer" | "none";
    /** Draw.io 编辑器来源：在线 embed.diagrams.net / 自定义 Draw.io 嵌入地址 */
    drawioEditorSource?: "online" | "custom";
    /** Draw.io 自定义嵌入地址（drawioEditorSource=custom 时使用，需 http/https） */
    drawioCustomUrl?: string;
    /** Draw.io 文件页签默认以只读预览打开（对应 Drawio: Open diagram files read-only） */
    drawioReadonlyFileView?: boolean;
    /** Draw.io 预览对齐：居中 / 左对齐 */
    drawioPreviewAlignment?: "center" | "left";
    /** Draw.io 编辑器跟随思源明暗主题（embed URL dark=1 与 load 消息 dark） */
    drawioFollowTheme?: boolean;
    /** Draw.io 编辑器显示形状库（embed URL libraries=1） */
    drawioShowLibraries?: boolean;
    /** Draw.io 预览器/内嵌「编辑」按钮动作：内置编辑器 / 系统默认应用 */
    drawioEditButtonAction?: "editor" | "defaultApp";
    /** Draw.io 新建图表保存位置：工作空间 data 根 / 当前笔记同目录 / 固定目录 */
    drawioNewLocation?: "root" | "current" | "fixed";
    /** Draw.io 新建图表格式：.drawio 纯 XML / .drawio.svg / .drawio.png 双格式 */
    drawioNewFormat?: "drawio" | "svg" | "png";
    /** Draw.io 固定目录（data 下相对路径，新建位置=固定目录时使用） */
    drawioFixedFolder?: string;
    /** Draw.io 导出 PNG 的倍率（1–4，默认 2） */
    drawioPngExportScale?: number;
    /** 表格格式化是否用空格填充列宽（Advanced Tables: Pad cell width using spaces，默认开启） */
    tableFormatPadCells?: boolean;
    excalidrawNewFolder: string;
    cm6FoldAnywhere: boolean;
    /** fold-anywhere 区域起止标记（默认 %% REGION %% / %% ENDREGION %%） */
    cm6FoldStartMarker: string;
    cm6FoldEndMarker: string;
    /** fold-anywhere 按行标记（行尾起止，默认 %% LINEFOLDSTART %% / %% LINEFOLDEND %%） */
    cm6FoldLineStartMarker: string;
    cm6FoldLineEndMarker: string;
    /** 打开含标记的文档时自动折叠全部标记区间 */
    cm6FoldAutoFold: boolean;
    /** 每文件记住折叠状态（重新打开/切换回来恢复折叠区间） */
    cm6FoldRememberState: boolean;
    /** 链接悬停编辑悬浮窗（hover-editor 按功能实现） */
    hoverEditor: boolean;
    /** Hover Editor 高级设置（参考 obsidian hover-editor 设置项） */
    hoverEditorTriggerDelay: number;
    hoverEditorCloseDelay: number;
    hoverEditorAutoPin: "onMove" | "always";
    hoverEditorInitialWidth: string;
    hoverEditorInitialHeight: string;
    hoverEditorAutoFocus: boolean;
    hoverEditorRollDown: boolean;
    hoverEditorTriggerEmbeds: boolean;
    hoverEditorTriggerHeadings: boolean;
    hoverEditorTriggerBlocks: boolean;
    hoverEditorTriggerFootnotes: boolean;
    hoverEditorImageZoom: boolean;
    // CM6 双击中文按词语选择(Obsidian cm-chs-patch 最小版)
    cm6ChineseWordSelect: boolean;
    /** cm-chs-patch：Ctrl/Alt + 方向键/退格按中文词移动与删除 */
    cm6ChineseWordMove: boolean;
    /** cm-chs-patch：自定义中文词典（逗号/空格/换行分隔） */
    cm6ChineseWordDict: string;
    /** 代码/文本文件只读嵌入（code-link 按功能实现） */
    codeEmbeds: boolean;
    /** code-link：代码链接后输入触发符号补全 */
    codeTagSearch: boolean;
    /** code-link：普通代码链接悬停代码预览 */
    codeHoverPreview: boolean;
    /** code-link：代码嵌入底部显示路径与符号层级 */
    codeShowPathInEmbed: boolean;
    /** code-link：导入项目在工作区 data 下的目录名 */
    codeImportFolder: string;
    /** code-link：复制导入项目时遵循 .gitignore */
    codeImportRespectGitignore: boolean;
    /** LMath（按功能并入参考 modules/lmath）：隐式方程自动解出 y=f(x) 显式分支 */
    lmathAutoSolve?: boolean;
    /** LMath：显示根/极值/截距/交点等显著点标记 */
    lmathShowNotablePoints?: boolean;
    /** LMath：首次绘制与重置时自动取景到曲线范围 */
    lmathAutoFrame?: boolean;
    /** LMath：单位圆/三角角度显示单位 */
    lmathAngleUnit?: "degrees" | "radians" | "gradians";
    /** LMath：单位圆拖动时吸附到 15° 整数倍 */
    lmathSnapAngles?: boolean;
    /** LMath：图块界面语言 */
    lmathLanguage?: "zh" | "en" | "es" | "pt" | "de";
    /** Dataview：允许执行 ```dataviewjs 块 */
    dataviewEnableJs?: boolean;
    /** Dataview：允许内联 `= 表达式` */
    dataviewEnableInline?: boolean;
    /** Dataview：允许内联 `$= 表达式` */
    dataviewEnableInlineJs?: boolean;
    /** Dataview：内联 DQL 前缀（默认 =） */
    dataviewInlinePrefix?: string;
    /** Dataview：内联 JS 前缀（默认 $=） */
    dataviewInlineJsPrefix?: string;
    /** Dataview：DataviewJS 围栏关键字（默认 dataviewjs） */
    dataviewJsKeyword?: string;
    /** Dataview：null/空值在表格、列表与内联中的回退文本 */
    dataviewRenderNullAs?: string;
    /** Dataview：显示结果数与扫描统计脚注 */
    dataviewShowResultCount?: boolean;
    /** Dataview：定时自动刷新结果 */
    dataviewRefreshEnabled?: boolean;
    /** Dataview：自动刷新间隔（毫秒，500–60000） */
    dataviewRefreshInterval?: number;
    /** 代码块运行：输出面板高度模式，auto=随内容自适应不限高，max=超过上限后内部滚动（参考 code-editor） */
    runOutputHeightMode: "auto" | "max";
    /** 代码块运行：max 模式下的最大高度（px，80–4000） */
    runOutputMaxHeight: number;
    /** 块级最后编辑时间标签（tracetime 按功能实现） */
    tracetimeBlocks: boolean;
    cm6CenteredCursor: boolean;
    /** scrolling centered cursor 细化：触发距离 0–100（%，50=视口内 1/4 区域，0=完全居中） */
    cm6CenteredCursorRadius: number;
    /** scrolling centered cursor 细化：平滑度 0–100（0=立即跳转） */
    cm6CenteredCursorSmoothness: number;
    /** scrolling centered cursor 细化：编辑输入时立即滚动（不做平滑动画） */
    cm6CenteredCursorInstantEdit: boolean;
    /** scrolling centered cursor 细化：鼠标点击/拖动光标也触发 */
    cm6CenteredCursorMouse: boolean;
    /** scrolling centered cursor 细化：鼠标选区也触发 */
    cm6CenteredCursorSelection: boolean;
    /** sync-embeds 按功能移植：卡片内实时编辑写回、标题/块区间、动态日期与显示选项 */
    syncEmbedsEditable: boolean;
    syncEmbedsShowTitle: boolean;
    syncEmbedsCallout: boolean;
    syncEmbedsCollapseProps: boolean;
    syncEmbedsHeight: string;
    syncEmbedsMaxHeight: string;
    syncEmbedsGap: string;
    syncEmbedsAutoRefresh: boolean;
    syncEmbedsShowFocusHighlight: boolean;
    syncEmbedsShowHeaderHints: boolean;
    syncEmbedsLazyLoadThreshold: string;
    syncEmbedsCommandInterception: boolean;
    syncEmbedsHideLinkedMentions: boolean;
    syncEmbedsDebugMode: boolean;
    /** scrolling 剩余辅助：滚动按钮 / 阅读快捷键 / 可读行宽 / 滚动条 / 文件树横向滚动 */
    scrollingButtonsPosition: "off" | "top" | "bottom";
    scrollingReadingKeys: boolean;
    scrollingLineLengthEnabled: boolean;
    scrollingLineLength: string;
    scrollingScrollbarMode: "default" | "auto" | "hidden";
    scrollingFileTreeHorizontal: boolean;
    /** scrolling：代码块不折行并横向滚动（编辑/阅读/原生文档代码块） */
    scrollingCodeBlockScroll: boolean;
    /** scrolling：行内/块级公式在自身容器内横向滚动，不撑宽整页 */
    scrollingMathJaxScroll: boolean;
    /** scrolling：在顶栏显示「回到顶部 / 跳到底部」快捷按钮（命令面板始终可用） */
    scrollingRibbonButtons: boolean;
    /** scrolling remember file state：重新打开文件时的定位方式 */
    scrollingRestoreMode: "top" | "bottom" | "cursor" | "scroll";
    /** scrolling remember file state：恢复位置前的延迟（ms） */
    scrollingRestoreDelay: number;
    /** scrolling remember file state：本次会话每个文件只恢复一次 */
    scrollingRestoreInitialOnly: boolean;
    /** scrolling remember file state：位置只在插件卸载/退出时落盘 */
    scrollingRememberSaveOnExitOnly: boolean;
    /** scrolling remember file state：最多记住多少个文件的位置，0 表示不限制 */
    scrollingRememberLimit: number;
    /** scrolling remember file state：超过上限时保留最旧记录（默认保留最近使用） */
    scrollingRememberKeepOldest: boolean;
    /** scrolling remember file state：PDF 阅读页签也恢复上次滚动位置 */
    scrollingRestorePdf: boolean;
    // CM6 实时预览顶部常驻格式工具条(Obsidian editing-toolbar 最小版)
    cm6FormatToolbar: boolean;
    /** CM6 Git 行作者信息(obsidian-git Line Authoring):行尾显示作者首字母与提交日期，点击复制提交哈希 */
    gitLineAuthoring: boolean;
    /** CM6 Git 编辑区变更标记（obsidian-git Signs in the Editor）：行级 +/~/− 标记，点击暂存 Hunk */
    gitEditorSigns: boolean;
    /** Git 自动备份间隔（分钟，0=关闭） */
    gitAutoBackupMinutes: number;
    /** Git 自动备份仓库路径（留空=当前思源工作空间） */
    gitAutoBackupRoot: string;
    /** 自动备份提交信息模板，支持 {{date}} {{time}} {{datetime}} */
    gitAutoBackupMessage: string;
    /** 启动后自动 pull（--rebase） */
    gitAutoPullStartup: boolean;
    /** 提交并同步 / 拉取时更新并推送子模块（要求子模块配置跟踪分支） */
    gitUpdateSubmodules: boolean;
    /** 切换主仓库分支时递归切换子模块同名分支 */
    gitSubmoduleRecurseCheckout: boolean;
    /** 状态/暂存/取消暂存/丢弃/子模块更新限制在当前库（工作空间）范围 */
    gitLimitToVault: boolean;
    /** obsidian-git 合并冲突标记颜色（ours / base / theirs，写入 CSS 变量，可被主题同名变量覆盖） */
    gitConflictOursColor: string;
    gitConflictBaseColor: string;
    gitConflictTheirsColor: string;
    // CM6 源码态:输入围栏标记后按 Enter 自动补出闭合围栏、光标落在中间空行
    // (Obsidian 同款);只对「尚未配对的开栅栏」生效,块内/闭栅栏行不拦 Enter
    cm6AutoCloseFence: boolean;
    // 代码块内嵌 CM6 编辑器的附加选项(JSON 字符串,行为参考 Logseq OG 的
    // :editor/extra-codemirror-options);支持的键见 cm6-block-editor.ts
    cm6CodeBlockExtraOptions: string;
    // CM6 行号不透明度(0-1,越小越浅)
    cm6GutterOpacity: number;
    // CM6 高亮当前行与当前行号(默认关,避免干扰正文阅读)
    cm6HighlightActiveLine: boolean;
    newTabReplacePlus: boolean;      // 接管思源顶部「+」:点击改为打开新标签页(而非新建文档)
    newTabShowPinned: boolean;       // 新标签页显示「固定」区
    newTabShowRecent: boolean;       // 新标签页显示「最近打开」区
    // 关闭未保存页签时的行为:ask = 提示保存或放弃(默认);discard = 不提示直接放弃;save = 不提示直接保存
    closeUnsavedAction: "ask" | "discard" | "save";
    // Markdown 编辑停顿后自动保存的秒数;0 = 关闭。默认关闭，避免对远程/同步目录产生意外写入
    markdownAutoSaveSeconds: number;
    // 底部状态栏保存状态指示器(参考 Obsidian save-control)
    statusIndicatorEnabled: boolean;
    savedStatusColor: string;
    pendingStatusColor: string;
    statusIconSizePx: number;
    rememberScrollPosition: boolean;
    // 思源文档内点击链接被接管打开文件时,用右侧分栏打开(文档与文件同屏);默认在当前页签区打开
    takeoverSplitOpen: boolean;
    // 「虚拟文档树」行末是否显示「查看引用」链接图标(hover 出反链弹窗)
    treeBacklinkIcon: boolean;
    newTabShowFavorites: boolean;    // 新标签页显示「收藏」区
    newTabShowPlanner: boolean;      // 新标签页显示「习惯与目标」速览区(目标/习惯/倒数日/日历)
    newTabShowDashboard: boolean;    // 新标签页显示「今日概览」仪表盘(文档总数/今日新建/最近修改,Hearth 核心子集)
    newTabSectionOrder: string;      // 分区顺序,逗号分隔:pinned,recent,favorites,planner
    newTabItemSort: "time" | "name" | "type"; // 分区内条目排序:时间倒序 / 名称 / 类型
    newTabPlannerOrder: string;      // 速览卡片顺序:goals,habits,countdowns,calendar
    openHomeOnStartup: boolean;      // 启动思源时自动打开新标签页(HOME 页)
    startTabTitle: string;           // 新标签页页签标题;空 = 默认「新标签页」
    deleteCleanup: boolean;          // 删除 Markdown 笔记后询问清理它独占的附件与变空的文件夹
    /** 删除/移动后空文件夹处理：keep 保留 / delete 只删列表中的空目录 / delete-with-parents 递归删空父目录（默认，保持旧行为） */
    emptyFolderBehavior: "keep" | "delete" | "delete-with-parents";
    /** 空文件夹处理是否也作用于被删/被移走笔记自己所在的文件夹（关闭则只处理附件目录） */
    deleteEmptyNoteFolders: boolean;
    /** 重命名/移动笔记时是否让独占附件跟随到笔记的新附件目录（按附件定位模板/文件夹规则计算） */
    shouldRenameAttachmentFolder: boolean;
    /** 重命名/移动笔记时是否同步重命名随迁附件文件（按收录命名模板，否则把文件名里的旧笔记名前缀替换成新笔记名） */
    shouldRenameAttachmentFiles: boolean;
    /** 重命名笔记时，链接显示文字若等于旧文件名/旧去扩展名，是否同步改为新名字（参考 shouldUpdateFileNameAliases，默认开） */
    shouldUpdateFileNameAliases: boolean;
    /** 随迁附件在目标位置撞到同名文件时：开启 = 把目标旧文件移入回收站后覆盖，关闭 = 自动给随迁附件加 -1 后缀 */
    shouldDeleteConflictingAttachments: boolean;
    /** 删除笔记后，仍被其他笔记引用的共享附件是否转交给仍在引用它的笔记 */
    shouldRescueSharedAttachments: boolean;
    /** 共享附件有多个候选笔记时，Note priorities 无法选出唯一赢家后的处理：prompt 在清理对话框里让用户选 / skip 保持原位 */
    rescueSharedAttachmentMode: "prompt" | "skip";
    /** 共享附件转交时选择适配笔记的优先列表：每行一条，支持目录/文件名前缀、.md 结尾、/正则/、property:key[=value]；越靠前优先级越高 */
    notePriorities: string;
    /** 重命名/删除处理器作用范围：只处理命中包含规则（留空=全部）且未命中排除规则的路径，逗号或换行分隔 */
    renameDeleteScopeInclude: string;
    renameDeleteScopeExclude: string;
    /** 删除清理时按「附件」特殊处理的 Markdown 结尾（默认 .excalidraw.md），逗号或换行分隔 */
    deleteCleanupAttachmentEndings: string;
    /** 删除清理时 frontmatter 含这些属性名的 Markdown 也按附件处理（默认 excalidraw-plugin），逗号或换行分隔 */
    deleteCleanupAttachmentProperties: string;
    customMenuItems: CustomMenuItem[]; // 文件树右键菜单里追加的自定义命令项(Commander 核心子集)
    // 「脚本命令」右键子菜单读取的目录(相对工作空间根);空 = 默认 scripts/obsidian
    scriptMenuFolder: string;
    snapshotAuto: boolean;           // 定时自动拍全库快照(库有变化时才拍)
    snapshotAutoHours: number;       // 自动快照间隔小时(1~168)
    timeMachineGitPath: string;      // time-machine: git 可执行文件；空 = 自动探测 PATH/常见安装位置
    timeMachineIgnoredConflicts: string[]; // time-machine: 已忽略的冲突副本路径
    startSearchBlocks: boolean;      // 新标签页搜索框启用思源块搜索(内容 LIKE 查询)
    startSearchWebUrl: string;       // 网页搜索 URL 模板,{q} 为关键词(经思源浏览器插件打开)
    // 局域网同步(桌面端):本机作为服务端/客户端,把选定目录按白/黑名单正则与对端双向同步
    lanSyncEnabled: boolean;         // 启用局域网同步服务端(思源启动后监听端口)
    lanSyncPort: number;             // 服务端监听端口
    lanSyncDeviceName: string;       // 局域网发现里显示的本机名称(空 = 用主机名)
    lanSyncToken: string;            // 同步令牌(空 = 首次使用自动生成)
    lanTempReceiveEnabled: boolean; // 局域网临时传送允许附近设备发送文件到本机
    lanTempAutoAccept: boolean;     // 临时传送自动接收，跳过每次确认
    lanTempAutoAcceptFavoritesOnly: boolean; // 仅自动接收收藏设备（参考 LocalSend QuickSaveMode.paired）
    lanTempOverwrite: boolean;      // 临时传送接收同名文件时直接覆盖已有文件（默认关；关闭时自动改名 (1)）
    lanTempReceiveDir: string;      // 临时传送接收目录（空 = 电脑端系统下载目录 / 移动端 shared://Download）
    lanTempReceivePin: string;      // 临时传送接收 PIN（参考 LocalSend receivePin；留空 = 不需要 PIN）
    lanTempWebSharePin?: string;    // 网页互传/第三方 v2 上传下载独立 PIN（参考 LocalSend WebShareDownload.pin / setWebPin；留空 = 沿用接收 PIN，仅网页互传开启时生效）
    /** 网页互传会话 Cookie 路径（参考 Syncthing SessionCookiePath；默认 /） */
    lanTempWebSessionCookiePath?: string;
    /** 网页互传会话有效期秒数（参考 Syncthing SessionCookieDuration；默认 604800 = 7 天，-1 = 永不过期） */
    lanTempWebSessionDurationSec?: number;
    lanTempCreateChecksums: boolean; // 发送临时文件时生成 SHA-256 校验和（参考 LocalSend createChecksums，默认关）
    lanTempVerifyChecksums: boolean; // 接收临时文件时校验发送端提供的 SHA-256（参考 LocalSend verifyChecksums，默认开）
    lanTempSaveHistory: boolean;    // 保存临时接收历史记录（参考 LocalSend saveToHistory，默认开）
    /** 临时接收历史最多保留条数（参考 LocalSend c95a1893 调整历史上限；默认 500，范围 1~5000） */
    lanTempHistoryMax?: number;
    lanTempLocalSendCompat?: boolean; // 临时接收服务兼容 LocalSend v2 客户端（参考 LocalSend HTTP v2 协议，默认开）
    lanTempWebShareEnabled?: boolean; // 网页互传：浏览器访问本机服务 / 上传/下载页面（参考 LocalSend Web Share，默认关）
    lanTempWebShareAutoAccept?: boolean; // 网页互传上传自动接收（参考 LocalSend receiveViaLinkAutoAccept，默认关；仅对网页上传清单生效且仍需 PIN）
    lanTempWebShareDownloadAutoAccept?: boolean; // 共享下载自动接受（参考 LocalSend shareViaLinkAutoAccept，默认关；开启后浏览器/客户端 prepare-download 无需本机确认）
    lanTempDeviceType?: string;      // 第三方互传上报设备类型（参考 LocalSend DeviceType：空=按平台；desktop/mobile/web/headless/server）
    lanTempDeviceModel?: string;     // 第三方互传上报设备型号（参考 LocalSend deviceModel；空=SiYuan Desktop / SiYuan Mobile）
    lanTempLocalSendHttps?: boolean; // LocalSend v2 HTTPS/mTLS 旁路服务（官方客户端默认 HTTPS，默认开）
    lanTempLocalSendHttpsPort?: number; // LocalSend HTTPS/mTLS 旁路监听端口（默认 53317）
    lanTempRequireTls13?: boolean; // 第三方互传 HTTPS 仅允许 TLS 1.3（默认关，保持 TLS 1.2 兼容；参考 Syncthing 718c411a5）
    lanTempLocalSendMulticastGroup?: string; // 第三方互传组播发现 IPv4 组地址（参考 LocalSend multicastGroup；默认 224.0.0.167，IPv6 固定 ff12::fd3a:e420）
    lanTempLocalSendTlsCert?: string; // LocalSend HTTPS 自签证书 PEM（自动生成并持久化）
    lanTempLocalSendTlsKey?: string; // LocalSend HTTPS 证书私钥 PEM（自动生成并持久化）
    lanTempLocalSendTlsFingerprint?: string; // LocalSend HTTPS 证书指纹（SHA-256 DER 大写 hex）
    lanTempAutoFinish?: boolean;    // 传送完成（发送/接收）后显示 3 秒倒计时并自动关闭临时传送窗口（参考 LocalSend autoFinish，默认关）
    lanTempSendMode?: "single" | "multiple"; // 临时发送模式（参考 LocalSend SendMode：single 单设备 1:1 / multiple 多设备后台 1:n，默认 single）
    lanTempToken: string;           // 临时传送专用令牌（与服务端同步令牌隔离，仅开启接收时随 UDP 发现广播）
    lanSyncTasks: string;            // 同步任务列表(JSON 数组,见 api/lan-sync.ts LanSyncTask)
    lanSyncSharedRoots: string;      // 独立共享根(JSON 数组,见 api/lan-sync.ts LanSharedRoot);不绑定同步任务
    lanSyncMobileMaxMb: number;      // 移动端单文件上限(MB):20/50/100,默认 20;桌面端不限制
    lanSyncOnStartup: boolean;       // 启动后 20 秒先检查一轮自动同步任务
    lanSyncAutoMinutes: number;      // 局域网任务默认自动同步间隔(分钟);任务自身 autoMinutes>0 优先;0 关闭
    lanSyncAutoSwitch: boolean;      // 旧地址连接失败时自动在当前网段搜索并切换地址(默认开)
    lanSyncAutoConnect: boolean;     // 启动/换网时自动连接局域网同步(启动服务端、重连隧道、搜索并切换地址,默认开)
    /** 全局强制启动/停止自动与实时同步（对应 Syncthing Android 强制开关；空 = 按任务条件；手动同步不受影响） */
    lanSyncForceMode?: "" | "force-start" | "force-stop";
    /** 全局局域网同步并发上限（参考 Syncthing MaxFolderConcurrency；空/0 = CPU 核心数；-1 = 不限；正数 = 上限） */
    lanSyncMaxFolderConcurrency?: number;
    /** 删除墓碑保留天数（参考 Syncthing DBDeleteRetentionInterval / 7a76685d7；默认 455 = 15 个月；0 = 永久保留；正数下限 1 天） */
    lanSyncTombstoneRetentionDays?: number;
    /** 局域网同步进度广播最小间隔秒（参考 Syncthing ProgressUpdateIntervalS；默认 1；0 = 不节流） */
    lanSyncProgressIntervalSec?: number;
    /** 全局默认发送限速 KB/s（参考 Syncthing Android outgoingRateLimit / Syncthing MaxSendKbps；0 = 不限；任务留空时跟随） */
    lanSyncMaxSendKbps?: number;
    /** 全局默认接收限速 KB/s（参考 Syncthing Android incomingRateLimit / Syncthing MaxRecvKbps；0 = 不限；任务留空时跟随） */
    lanSyncMaxRecvKbps?: number;
    /** 局域网内连接是否同样受限速（参考 Syncthing LimitBandwidthInLan；默认开 = 保持现有行为；关闭后私有/环回/链路本地地址跳过限速） */
    lanSyncLimitBandwidthInLan?: boolean;
    /** 隧道/连接断开后的重连间隔秒（参考 Syncthing ReconnectIntervalS；默认 5，范围 5~3600） */
    lanSyncReconnectIntervalSec?: number;
    /** 服务端最大并发入站请求数据量 MB（参考 Syncthing MaxConcurrentIncomingRequestKiB；0 = 默认 256MB；-1 = 不限；正数最低按 32MB 生效） */
    lanSyncMaxConcurrentIncomingMb?: number;
    /** 同步服务最大并发连接数（参考 Syncthing Options.ConnectionLimitMax 思路与 LocalSend http 连接限额；默认 64；0 = 不限；1~1024） */
    lanSyncMaxConnections?: number;
    /** 同步服务单 IP 最大并发连接数（参考 Syncthing Options.ConnectionLimitEnough 思路与 LocalSend http 连接限额；默认 8；0 = 不限；回环地址不限；1~1024） */
    lanSyncMaxConnectionsPerIp?: number;
    /** 局域网同步出站 HTTP/HTTPS 代理 URL（参考 Syncthing Dialer CONNECT；仅桌面端生效；留空直连） */
    lanSyncHttpProxyUrl?: string;
    /** 出站代理排除主机（逗号/分号分隔；留空回退 localhost, 127.0.0.1, ::1） */
    lanSyncHttpProxyBypass?: string;
    /** 配置备份密码（参考 Syncthing Android PREF_BACKUP_PASSWORD；留空 = 导出明文 JSON；非空 = AES-GCM 加密，不写入导出备份） */
    lanSyncBackupPassword?: string;
    /** 配置备份目录（参考 Syncthing Android PREF_BACKUP_REL_PATH_TO_ZIP；留空 = 浏览器下载；相对路径基于工作空间解析，也可填绝对路径；不写入导出备份） */
    lanSyncBackupDir?: string;
    /** 同步服务端监听地址（参考 Syncthing ListenAddresses；默认 0.0.0.0 全部网卡，也可填 127.0.0.1 或指定网卡 IP） */
    lanSyncListenHost?: string;
    /** 始终视为局域网的网段（参考 Syncthing AlwaysLocalNets；IP/CIDR 逗号或换行分隔，匹配地址在关闭「局域网内同样限速」时跳过限速） */
    lanSyncAlwaysLocalNets?: string;
    /** 工作空间最小磁盘余量（参考 Syncthing MinHomeDiskFree；MB 或百分比如 256 / 1%，留空/0 = 关闭；同步与服务端接收前校验） */
    lanSyncMinHomeDiskFree?: string;
    /** 连接时用远端设备上报名称覆盖已保存的设备名（参考 Syncthing OverwriteRemoteDeviceNamesOnConnect；默认关） */
    lanSyncOverwriteRemoteDevNames?: boolean;
    /** 局域网设备发现（UDP 广播/监听）总开关（参考 Syncthing LocalAnnEnabled / Android local discovery；默认开；关闭后仍可手动填地址/连接串） */
    lanDiscoveryEnabled?: boolean;
    /** 局域网设备发现 UDP 端口（参考 Syncthing LocalAnnPort；默认 39098；两端需一致，1024~65535） */
    lanDiscoveryPort?: number;
    /** 局域网设备发现广播间隔秒（参考 Syncthing LocalAnnInterval；默认 5；1~300） */
    lanDiscoveryIntervalSec?: number;
    /** 局域网设备发现 IPv6 组播开关（参考 Syncthing LocalAnnMCAddr / lib/beacon/multicast.go；默认开） */
    lanDiscoveryMulticast?: boolean;
    /** 局域网设备发现 IPv6 组播地址（参考 Syncthing LocalAnnMCAddr；留空 = [ff12::8384]:发现端口；可填 [组播组]:端口） */
    lanDiscoveryMulticastAddr?: string;
    /** 局域网发现公告是否携带本机网卡地址（参考 Syncthing Options.AnnounceLANAddresses；默认开；关闭后公告不附带 addrs，对端按数据包来源地址识别） */
    lanDiscoveryAnnounceAddresses?: boolean;
    /** 局域网设备发现在线超时秒（参考 LocalSend discoveryTimeout；默认 20；5~300） */
    lanDiscoveryTimeoutSec?: number;
    /** 局域网设备发现网卡白名单（参考 LocalSend networkWhitelist；逗号/分号/换行分隔，支持 192.168.1.*；留空不限制） */
    lanDiscoveryInterfaceWhitelist?: string;
    /** 局域网设备发现网卡黑名单（参考 LocalSend networkBlacklist；任一地址命中即忽略该网卡；留空不限制） */
    lanDiscoveryInterfaceBlacklist?: string;
    /** 局域网同步事件审计日志开关（参考 Syncthing Options.AuditEnabled；默认关；把事件流逐行写入 JSONL，16MB 轮转） */
    lanSyncAuditEnabled?: boolean;
    /** 事件审计日志文件（参考 Syncthing Options.AuditFile；留空 = <局域网同步数据目录>/lan-sync-audit.jsonl；相对路径基于工作空间） */
    lanSyncAuditFile?: string;
    /** 详细调试日志开关（参考 Syncthing Android PREF_VERBOSE_LOG；默认关；开启后在内存记录发现/HTTP/复制/网段校验细节供诊断使用） */
    lanSyncVerboseLog?: boolean;
    /** 后台同步低优先级开关（参考 Syncthing SetLowPriority；默认关；开启后后台同步服务降为最低进程优先级，界面更流畅） */
    lanSyncLowPriority?: boolean;
    /** 同步时间显示精确时间（参考 Syncthing Android PREF_SHOW_EXACT_TIMES；默认关；开启后侧栏显示 YYYY-MM-DD HH:mm:ss 而非「几分钟前」） */
    lanSyncShowExactTimes?: boolean;
    /** 全局运行条件总开关（参考 Syncthing Android SettingsRunConditionsScreen；默认关；开启后对所有任务的自动/实时同步生效，手动不受限） */
    lanSyncRunConditionsEnabled?: boolean;
    lanSyncRunWifiOnly?: boolean;
    lanSyncRunAllowMobileData?: boolean;
    lanSyncRunAllowMeteredWifi?: boolean;
    lanSyncRunAllowRoaming?: boolean;
    /** 是否启用 SSID 白名单（参考 Syncthing Android PREF_USE_WIFI_SSID_WHITELIST；默认开启，白名单为空时不限制；关闭后即使填写白名单也不校验） */
    lanSyncRunUseWifiWhitelist?: boolean;
    lanSyncRunWifiWhitelist?: string;
    /** 已探测到的 Wi‑Fi SSID 缓存（每行一个；参考 Syncthing Android PREF_KNOWN_WIFI_SSIDS，设置页据此生成白名单勾选项） */
    lanSyncKnownWifiSsids?: string;
    lanSyncRunPowerSource?: "any" | "charger" | "battery";
    lanSyncRunMinBatteryPct?: number;
    lanSyncRunRespectBatterySaving?: boolean;
    lanSyncRunRespectMasterSync?: boolean;
    lanSyncRunAllowFlightMode?: boolean;
    lanSyncRunTimeSchedule?: boolean;
    lanSyncRunSyncDurationMin?: number;
    lanSyncRunSleepIntervalMin?: number;
    /** 调试设施筛选（参考 Syncthing Android PREF_DEBUG_FACILITIES_ENABLED / STTRACE；逗号分隔，空 = 全部） */
    lanSyncDebugFacilities?: string;
    lanSyncAgent: string;            // 设备隧道 agent 配置(JSON,见 api/lan-sync-agent.ts LanSyncAgentConfig)
    /** 多套连接方式(JSON,见 utils/lan-links.ts);两端同一 pairId 为一组 */
    lanLinks: string;
    odSyncTasks: string;             // OneDrive 云同步任务列表(JSON 数组,见 api/onedrive-sync.ts OdSyncTask)
    odSyncOnStartup: boolean;        // OneDrive 启动后立即检查一轮(关闭则等任务自己的自动间隔)
    odMobileStatusEnabled: boolean;  // 移动端右下角 OneDrive 同步状态浮标(默认关闭)
    /** 本机同步版本库保留天数(默认 30;0 = 不按时间清理) */
    syncHistoryKeepDays?: number;
    /** 本机同步版本库总容量上限 MB(默认 64) */
    syncHistoryMaxMB?: number;
    /** 单条版本内容上限 MB(默认 8) */
    syncHistoryMaxEntryMB?: number;
    /** 同步内容范围（旧版单份字段；仅用于升级迁移和回退兼容，新代码读 syncContentProfiles） */
    syncContentScope: SyncScope;
    /** 多份命名的同步内容配置；OneDrive / 局域网任务按 id 引用 */
    syncContentProfiles: SyncContentProfile[];
    /** 任务未显式选择时使用的同步内容配置 id */
    syncContentDefaultId: string;
    mobileKeepScreenAwake: boolean;  // 移动端单独开关:不区分是否在同步,都保持屏幕常亮
    webdavSyncTasks: string;         // WebDAV 同步任务列表(JSON 数组,见 api/webdav-sync.ts WebdavSyncTask)
    s3SyncTasks: string;             // S3 同步任务列表(JSON 数组,见 api/s3-sync.ts S3SyncTask)
    dropboxSyncTasks: string;        // Dropbox 同步任务列表(JSON 数组,见 api/dropbox-sync.ts DropboxSyncTask)
    gdriveSyncTasks: string;         // Google Drive 同步任务列表(JSON 数组,见 api/gdrive-sync.ts GdriveSyncTask)
    syncIgnorePath: string;          // 桌面端所有同步任务默认忽略的工作空间路径(空 = 关闭)
    docPropertiesShowInDoc: boolean; // 是否在思源文档标题下插入属性面板(侧边 dock 常驻)
    docPropertiesHiddenInPage: string; // 不显示在页面名下方属性面板的属性名,逗号/换行分隔
    docPropertiesSchema: string;     // 属性名 → 类型/选项 全局配置(每行 名称=类型:选项)
    // 文档层级导航(参考 syplugin-hierarchyNavigate):文档标题下方显示父/同级/子/相邻/反链等导航
    docHierarchyNavEnabled: boolean;
    docHierarchyNavSections: string; // 显示分区与顺序,逗号分隔;支持文档属性 custom-og-hn-content 覆盖
    docHierarchyNavMaxCount: number; // 每个分区最多显示多少条(0 = 不限制)
    docHierarchyNavNameLength: number; // 名称最多显示字符数(0 = 不限制)
    docHierarchyNavHideEmpty: boolean; // 隐藏没有内容的分区(关闭时显示「无」)
    docHierarchyNavShowIcons: boolean; // 文档名前显示图标
    docHierarchyNavMaxHeight: number;  // 分区内容最大高度行数(em),0 = 不限制;右键分区可临时展开
    // 虚拟文件夹（Abstract Folder 思源移植）：父子关系属性、视图、排序与分组
    abstractFolderParentProps: string;   // 父级属性名，逗号分隔；写入时自动 custom-
    abstractFolderChildProps: string;    // 子级属性名，逗号分隔
    abstractFolderParentKeyProps: string; // 父级标识属性名（默认 tags）：子文档父级属性值匹配父文档这些属性的值
    abstractFolderShowAliases: boolean;  // 优先显示别名
    abstractFolderRelatedOnly: boolean;  // 默认只显示有父子关系的文档
    abstractFolderViewStyle: "tree" | "column";
    abstractFolderSortKey: "name" | "updated" | "created" | "thermal" | "rot" | "gravity";
    abstractFolderSortOrder: "asc" | "desc";
    abstractFolderFoldersFirst: boolean;
    abstractFolderRainbowIndents: boolean;
    abstractFolderShowIcons: boolean;
    abstractFolderShowHidden: boolean;
    abstractFolderConflictStyle: "parent" | "path";
    abstractFolderExcludedPaths: string; // 每行一个路径前缀
    abstractFolderMaxDocs: number;
    abstractFolderGroups: string;        // 分组 JSON 数组
    abstractFolderBarHoverDelayMs: number; // 工具栏悬浮展开延迟（ms）
    abstractFolderBarAutoHide: boolean;    // 工具栏自动隐藏
    abstractFolderAutoReveal: boolean;     // 切换文档时自动定位当前文档
    abstractFolderRememberExpanded: boolean; // 记住展开/折叠状态
    abstractFolderRainbowPalette: "classic" | "pastel" | "neon"; // 彩虹缩进调色板
    abstractFolderPerItemColors: boolean;  // 同条目轮换缩进颜色
    abstractFolderStartupOpen: boolean;    // 启动时打开虚拟文件夹侧栏
    abstractFolderOpenSide: "left" | "right"; // 侧栏停靠位置
    abstractFolderAnonymizeDebugExport: boolean; // 诊断导出匿名化
    // 导入 Markdown 到思源时,是否把源文件作为资源插入到文档顶部的引述块(保留出处,便于回溯原文件)
    importMdSourceAsset: boolean;
    // 「文件」面板是否显示。文件浏览/重命名/删除等能力已由「虚拟文档树」面板承接,
    // 故**默认关闭**;打开后可恢复原来的文件树面板
    showFileTreeDock: boolean;
    // 接管思源文档内打开文件:点击文档里的 assets/ 链接、file:// 本地链接、裸本地路径时,
    // 不走思源默认查看器,改用本插件的对应页签(markdown/图片/媒体/office/文本)打开。
    // off=不接管;exts=仅接管指定扩展名;all=全部接管
    docOpenTakeover: "off" | "exts" | "all";
    // 接管的扩展名白名单(仅 exts 模式生效),逗号分隔,如 "md,txt,log";忽略点/空格/大小写
    docOpenTakeoverExts: string;
    // 全局阅读模式:开启时所有 Markdown 文件默认以「阅读」(只读渲染)打开,
    // 需要编辑时再用页签顶部按钮切到实时预览/源码。优先级高于 markdownDefaultMode
    globalReadingMode: boolean;
    // 移动端默认禁用编辑:打开全屏编辑器/Markdown 时先只读,顶部「编辑」可临时切换。
    // 桌面端不生效。默认 false,保持原来的直接可编辑。
    mobileDefaultReadOnly: boolean;
    // 版本控制:每次保存时把修改前的内容存为历史版本,保留的条数;0 = 关闭版本控制。
    // 文本文件通用(含代码文件);历史存独立的 file-versions.json,不放配置里
    versionKeepCount: number;
    // 定时自动快照间隔(分钟);0 = 关闭
    versionAutoSaveMinutes: number;
    // 定时自动快照单独保留条数(只限制 kind=autosave 的版本);0 = 不限，仍受总保留数约束
    versionMaxAutoVersions: number;
    // 自动记录版本的文件扩展名白名单(逗号分隔);空 = 全部文本文件
    versionAllowedExtensions: string;
    // 关闭文本页签时是否把当前内容存为一条快照
    versionSnapshotOnClose: boolean;
    // 写盘自动版本(参考 save-control autoVersion):成功落盘后记「写盘」，首次写盘前补记「写盘前」基线
    versionOnWriteEnabled: boolean;
    // 「写盘」「写盘前」各自最多保留条数(1-50,默认 10)
    versionMaxOnWriteVersions: number;
    // 删除方式(没有"直接删除"选项 —— 删除必须可恢复):
    //   plugin = 移入插件回收站(工作空间 .siyuan/virtual-tree-trash,按原路径镜像,可一键恢复,默认)
    //   system = 移入操作系统回收站
    deleteMode: "plugin" | "system";
    // 双链扫描的链接源范围:开(默认)= 挂载根下所有文本文件(Markdown/代码等)都参与
    // 反链扫描;关 = 仅 Markdown(回退旧性能,超大库可用)
    filesBacklinkScanAllText: boolean;
    // 思源原生文档里用独立触发符 [[: 启用本插件的双链补全(任意文件 →
    // file:// markdown 链接);纯 [[ 始终是思源原生文档/块引用。关 = 只有原生 [[
    docWikilinkHint: boolean;
    // 思源块只读预览:开 = [[ 补全混合「文件 + 思源块」候选,且 siyuan://blocks/<id>
    // 链接所在行下方渲染只读块内容卡片;关 = [[ 只补文件、不渲染卡片。
    // 全程只读(getBlockKramdown / exportMdContent),绝不写回 .sy
    siyuanBlockPreview: boolean;
    /** 思源块预览卡片最大高度(px);0 = 不限制,按块内容完整展开 */
    siyuanBlockPreviewMaxHeight: number;
    /** 思源块引用插入格式:markdown = [标题](siyuan://blocks/<id>);
     *  wikilink = [[siyuan://blocks/<id>|标题]](双链,点击同样跳思源块) */
    siyuanBlockRefFormat: "markdown" | "wikilink";
    // 文件名索引的过滤规则(多行文本,每行一条;支持正则,见 utils/index-filter.ts)
    // 白名单非空时只索引命中规则的文件;黑名单命中即排除(目录命中跳过整棵子树)
    indexWhitelist: string;
    indexBlacklist: string;
    // 隐藏编辑区上方的入链/出链面板(隐藏后也不做反链扫描;默认隐藏,入链/出链用侧边 dock)
    backlinkPanelHidden: boolean;
    // 一次性迁移标记:老配置(面板曾默认显示)升级时强制隐藏一次,之后尊重用户设置
    backlinkPanelHiddenMigrated: boolean;
    // 双链扫描独立过滤规则(语法同索引规则;与文件名索引过滤互不干扰)
    backlinkScanWhitelist: string;
    backlinkScanBlacklist: string;
    // 后台自动识图：新增图片后自动调用默认识图模型，生成搜索索引 JSON。
    // 默认关闭；开启时图片会发送到模型接口，可能产生费用。
    imageAutoIndex: boolean;
    // 只识别新加入的图片：首次开启时把当前资源库记为基线，不追溯历史。
    // 关闭后会补齐所有还没有 AI 索引的图片（可能一次调用很多）。
    imageAutoIndexOnlyNew: boolean;
    // 自动识图白/黑名单（每行一条，语义同 index-filter：/正则/flags、裸正则、普通子串）。
    // 白名单非空时只识别命中路径；黑名单命中即跳过，黑名单优先。
    imageAutoIndexWhitelist: string;
    imageAutoIndexBlacklist: string;
    // AI 识图自定义补充提示词（留空使用内置结构化索引提示词；空值回退默认）
    imageAiPrompt: string;
    // 关闭缓存自动清理后，更换提示词或识图模型不会让已有 AI 图片索引失效
    imageAiAutoClearCache: boolean;
    // 音视频播放器自定义快捷键(规范串见 utils/hotkey.ts;空 = 禁用)
    mediaHotkeyMark: string;   // 在当前时间打点
    mediaHotkeyInsert: string; // 时间戳链接插入可见笔记页签的光标处
    // 音频清理默认阶段配置（参考 audio-recorder cleanup 设置；各次清理可在对话框覆盖）
    cleanupHighPassEnabled: boolean;
    cleanupHighPassHz: number;
    cleanupNoiseGateEnabled: boolean;
    cleanupNoiseGateThresholdDb: number;
    cleanupLevelingEnabled: boolean;
    cleanupLevelingMakeupDb: number;
    // 更新说明（What's new）：升级后是否自动弹出，以及上次已展示/记录到的版本
    showReleaseNotesOnUpdate: boolean;
    lastAnnouncedVersion: string;
    // 全局搜索的「Everything」「AnyTXT」服务范围连接的本地服务地址
    searchEverythingUrl: string; // voidtools Everything HTTP 服务(需在 Everything 选项→HTTP 服务器 中启用)
    searchAnytxtUrl: string;     // AnyTXT Searcher 的 JSON-RPC SDK 服务(桌面端运行 AnyTXT 即有,默认 9920)
    // 统一搜索行为（对齐 Omnisearch）：降权目录 / 最近修改加权 / 模糊匹配 / 历史回填 / Vim 导航 / 高亮与摘要
    searchDownrankFolders: string; // 逗号分隔的目录名或路径段;命中的结果降权但不隐藏
    searchRecencyBoost: "off" | "day" | "week" | "month"; // 最近修改加权时间窗
    searchFuzziness: "0" | "1" | "2"; // 0 精确 / 1 轻度模糊(1 个编辑距离) / 2 更宽松(最多 2 个)
    searchIgnoreDiacritics: boolean; // 忽略拉丁字母变音符号
    searchShowPreviousResults: boolean; // 打开统一搜索时回填并执行上次查询
    searchVimNavigation: boolean; // Ctrl+J/N 下移、Ctrl+K/P 上移（方向键始终可用）
    searchHighlightMatches: boolean; // 结果中高亮匹配词
    searchShowExcerpt: boolean; // 显示内容摘要片段
    // 「虚拟文档树」面板顶部的**引用关系树**(按文档首块引用链接自动构建,与手动挂载共存)。
    // 关系树结构是只读派生视图(不落盘,每次现查);这里只持久化用户的显式意图:
    // 开关、排序设置、折叠状态(collapsed)。拖拽顺序在挂载配置(virtual-tree.json 的 customOrder)。
    mountTreeRelation: RelationTreeConfig;
    // 属性挂载：文档自定义属性（默认 parent/children 等）指向其他文档时，
    // 在虚拟文档树里把子文档额外挂到父文档名下显示（真实位置不动，原位置保留）
    mountTreePropertyMount: boolean;
    // 虚拟文档树 UI(对齐 Obsidian virtual-tree 设置):
    // 悬停预览 / 空树占位文字 / 单击行为(open=直接打开,toggle=折叠展开且双击打开)
    // 虚拟文档树自绘弹窗总开关（默认关闭，关闭时保留原生 title 提示）
    mountTreeCustomPopup: boolean;
    mountTreeHoverPreview: boolean;
    // 悬停预览卡片是否展示正文/内容摘要（默认关闭，只显示标题与路径/ID）
    mountTreeHoverPreviewContent: boolean;
    mountTreePlaceholder: string;
    mountTreeClickBehavior: "open" | "toggle";
    // 文档面包屑(并入自 fake-doc-breadcrumb 模块)总开关:在思源文档顶部插入一层虚拟文档层级面包屑。
    // 模块的 20+ 项细分设置存独立文件 fake-doc-breadcrumb-settings.json(由设置面板「文档面包屑」页打开)
    fakeDocBreadcrumbEnabled: boolean;
    // 右键「新建思源文档」的目标位置:笔记本 ID(空 = 第一个未关闭笔记本)
    newDocNotebook: string;
    // 目标笔记本下的子路径(如 "journal",斜杠分隔多级;空 = 笔记本根)
    newDocSubPath: string;
    // 父文档 ID:填了就在这篇文档下创建(优先级高于 newDocNotebook + newDocSubPath);
    // 空 = 沿用笔记本模式。右键「新建思源文档链接」也按这个落点建文档
    newDocParentId: string;
    // 新建思源文档链接生成 .url 时重名怎么办:auto=直接加 " (2)" 序号;ask=弹窗选 覆盖/加序号
    docLinkSameName: "auto" | "ask";
    // 右键的是**文件**时,新文档名默认与文件同名(取主名去扩展名);关闭则默认留空
    newDocSameName: boolean;
    // 日志流(Journals)目标位置:笔记本 ID(空 = 沿用 newDocNotebook,再退到第一个未关闭笔记本)
    journalNotebook: string;
    // 日志目录(笔记本内子路径),默认 journals
    journalSubPath: string;
    // 日志文档名日期格式:yyyy-MM-dd / yyyy_MM_dd / yyyyMMdd / yyyy年MM月dd日
    journalDateFormat: string;
    // 虚拟文档树里右键**文件**挂载思源文档时的落点:file=挂到文件下(文件建挂载行,文档为其子行)
    // folder=挂到文件所在的文件夹下
    fileMountTarget: "file" | "folder";
    // 习惯与目标(并入自 siyuan-planner 模块)总开关:习惯打卡/目标/任务待办/番茄计时/倒数日。
    // 细分设置(番茄时长等)存 planner.json 的 settings 段,由设置面板「习惯与目标」页直接修改(即时生效)
    plannerEnabled: boolean;
    // 插件库「取消同步」时如何处理 Git 远端。库内条目是指向外部路径的正向链接,
    // 库内与外部是同一份数据,所以本地侧只有一种语义:摘掉链接,外部文件绝不删改。
    //   push         先把本地改动推送到远端,再解绑(默认,不丢改动)
    //   keep         直接解绑,远端保持原样
    //   deleteRemote 解绑并在远端提交删除该条目目录(外部文件仍保持原样)
    libraryUnlinkMode: "push" | "keep" | "deleteRemote";
    // 网页浏览器(并入自 siyuan-plugin-browser)总开关。默认关:浏览器会接管
    // window.open / shell.openExternal、注册 webview 页签与三个 Dock、加载 Chrome 扩展,
    // 对只用编辑器/文件树的用户是纯额外开销;需要时在设置「浏览器」页打开。
    // 关着时插件的其余能力完全不受影响(书签/历史/下载面板与浏览器设置页一并不装配)
    browserEnabled: boolean;
}

/** 引用关系树配置(移植自独立插件 siyuan-virtual-tree) */
export interface RelationTreeConfig {
    enabled: boolean;
    sortMethod: "name" | "weight"; // 回退排序:name=名称 | weight=属性权重(拖拽顺序存挂载配置 customOrder)
    weightAttrName: string;   // 权重属性名(文档自定义属性,缺失视为 0)
    caseSensitive: boolean;   // 排序是否区分大小写
    maxDepth: number;         // 最大递归深度(防无限递归)
    maxNodes: number;         // 最大节点数(防失控)
    includePhysicalSubtree: boolean; // 是否并入思源原生层级的物理子文档
    defaultExpandLevel: number;      // 默认展开层级:0=全折叠 -1=全展开 N=展开前 N 层
    collapsed: string[];             // 折叠的节点 docId
}

// === 自定义「打开方式」===
// 一条自定义打开方式:把选中的文件/文件夹交给指定程序处理。
//
// 设计取舍:
//   - command + args 而不是一整条命令字符串:用户填 "code" 与 args ["-g"]
//     比填 `code -g {file}` 更不容易出转义问题,也不必实现占位符替换。
//     {file} 只在「把路径放最后」这个最常见场景下需要,由 launchOpenWith 补。
//   - kind 区分文件/文件夹:同一个命令对二者的语义往往不同
//     (code 打开文件夹 = 打开工作区,打开文件 = 编辑该文件)。
//   - builtin:内置的知名编辑器预置,用户可在设置里改 command;非 builtin 的项
//     可自由增删。分这个字段是为了让 UI 能把预置项与自定义项分开呈现。
export interface OpenWithItem {
    id: string;
    /** 菜单里显示的文案,如 "用 VS Code 打开" */
    label: string;
    /** 可执行文件名或命令名(在 PATH 里找,或填绝对路径) */
    command: string;
    /**
     * 命令行参数,支持 {file} 占位符。
     * 不含 {file} 时,目标路径自动追加到参数末尾
     * (VS Code / JetBrains 这类"把文件丢给它就行"的命令不需要写占位符)。
     */
    args?: string[];
    /** 作用对象:文件 / 文件夹 / 两者 */
    kind: "file" | "dir" | "both";
    /**
     * 只对这些扩展名生效(小写,含点,如 [".py", ".ipynb"])。
     * 空或未设 = 不限。用于"只用它打开 ipynb"这类场景。
     */
    extensions?: string[];
    /** 内置预置项:设置里可改 command,但不能删(避免用户把自己唯一的出口删掉) */
    builtin?: boolean;
    /** 菜单图标(siyuan svg id);空则用默认 */
    icon?: string;
}

// 打开方式数据版本(结构不兼容时 +1,加载时按版本迁移)
export const OPEN_WITH_VERSION = 1;

export interface OpenWithData {
    version: number;
    items: OpenWithItem[];
}

/**
 * 内置预置的打开方式。
 *
 * command 填的是**通用命令名**而不是绝对路径 —— 命令名在 PATH 里找不到时,
 * launchOpenWith 会退回到 Windows 的常见安装位置再试(见 external-app.ts 的
 * 候选探测)。写死路径会让换机器/换安装位置的用户直接失效。
 */
export const DEFAULT_OPEN_WITH: OpenWithItem[] = [
    {
        id: "ow-vscode",
        label: "用 VS Code 打开",
        command: "code",
        kind: "both",
        builtin: true,
        icon: "iconCode",
    },
    {
        id: "ow-pycharm",
        label: "用 PyCharm 打开",
        command: "pycharm",
        kind: "both",
        builtin: true,
        icon: "iconCode",
    },
    {
        id: "ow-cursor",
        label: "用 Cursor 打开",
        command: "cursor",
        kind: "both",
        builtin: true,
        icon: "iconCode",
    },
    {
        id: "ow-windsurf",
        label: "用 Windsurf 打开",
        command: "windsurf",
        kind: "both",
        builtin: true,
        icon: "iconCode",
    },
    {
        id: "ow-notepad",
        label: "用记事本打开",
        // Windows 内置,macOS/Linux 上多半没有 —— 找不到就报"未找到命令",可接受
        command: "notepad",
        kind: "both",
        builtin: true,
    },
    {
        id: "ow-explorer",
        label: "在资源管理器中打开",
        // 用 explorer 而不是"系统默认应用":文件夹场景下语义更明确
        command: "explorer",
        kind: "both",
        builtin: true,
        icon: "iconFolder",
    },
];

export const DEFAULT_OPEN_WITH_DATA: OpenWithData = {
    version: OPEN_WITH_VERSION,
    items: DEFAULT_OPEN_WITH,
};

// === 标签 ===
// 标签定义(支持嵌套、颜色、图标)
export interface TagDef {
    id: string;
    name: string;
    parentId?: string;  // 父标签 id(嵌套),空则为一层标签
    color?: string;     // 颜色,任意 CSS 颜色(如 #e74c3c)
    icon?: string;      // 图标:思源 svg id(如 iconStar)或单个字符/emoji
}

// 标签持久化数据结构
export interface TagData {
    version: number;
    tags: TagDef[];                      // 预设标签库(可嵌套)
    fileTags: Record<string, string[]>;  // 路径 → 标签 id 列表(支持多标签)
}

// 标签数据版本
export const TAG_DATA_VERSION = 1;

// 预设标签(首次使用时写入,用户可在设置里增删改)
export const DEFAULT_TAGS: TagDef[] = [
    {id: "t-important", name: "重要", color: "#e74c3c", icon: "iconStar"},
    {id: "t-todo", name: "待办", color: "#f39c12", icon: "iconList"},
    {id: "t-doing", name: "进行中", color: "#3498db", icon: "iconRefresh"},
    {id: "t-done", name: "已完成", color: "#27ae60", icon: "iconCheck"},
    {id: "t-archive", name: "归档", color: "#95a5a6", icon: "iconFolder"},
];

// 默认标签数据
export const DEFAULT_TAG_DATA: TagData = {
    version: TAG_DATA_VERSION,
    tags: DEFAULT_TAGS,
    fileTags: {},
};

// 默认配置
export const DEFAULT_CONFIG: EditorConfig = {
    fontSize: 14,
    tabSize: 4,
    wordWrap: "off",
    notebookWrap: true,
    showMinimap: true,
    formatOnSave: false,
    searchMaxFileSize: 1024 * 1024, // 1MB
    searchWeightRules: "",
    fileTreeRoot: "/data", // 默认思源工作空间 data 目录
    externalStorageRoot: "", // 留空 = <工作空间>/external/siyuan-virtual-tree
    terminalBackend: "auto", // 自动选择(桌面端优先内置)
    terminalShell: "auto", // auto 自动检测,可选 pwsh|powershell|cmd|bash(Git Bash)
    terminalServerUrl: "ws://127.0.0.1:9800",
    terminalShowStatusBar: false, // 终端状态栏默认隐藏
    terminalFontSize: 14,
    terminalFontFamily: "Menlo, Consolas, 'Courier New', monospace",
    terminalCursorStyle: "block",
    terminalCursorBlink: true,
    terminalScrollback: 5000,
    terminalTheme: "dark",
    terminalRestoreHistory: true,
    terminalShowTitlePrefix: false,
    terminalRightClickAction: "default",
    terminalKeymaps: DEFAULT_TERMINAL_KEYMAPS.map(m => ({...m})),
    siyuanWorkspacePath: "", // 留空则自动从思源配置获取
    colorTheme: "", // 自动
    iconTheme: "", // 自动
    marketTopBarIcon: true, // 顶栏默认显示「扩展市场」图标
    markdownDefaultMode: "live", // 实时预览(类 Obsidian Live Preview)
    markdownEditor: "cm6",           // 仅保留 CM6 编辑引擎(vditor / structured 已废弃)
    markdownReadingEngine: "cm6",    // 仅保留 CM6 阅读引擎(vditor / structured 已废弃)
    excalidrawEmbeds: true,
    excalidrawAutoExport: "none",
    drawioPreviewClickAction: "editor",
    drawioEditorSource: "online",
    drawioCustomUrl: "",
    drawioReadonlyFileView: false,
    drawioPreviewAlignment: "center",
    drawioFollowTheme: true,
    drawioShowLibraries: true,
    drawioEditButtonAction: "editor",
    drawioNewLocation: "root",
    drawioNewFormat: "drawio",
    drawioFixedFolder: "",
    drawioPngExportScale: 2,
    tableFormatPadCells: true,
    excalidrawNewFolder: "",
    cm6FoldAnywhere: true,        // CM6 任意位置折叠默认开
    cm6FoldStartMarker: "%% REGION %%",
    cm6FoldEndMarker: "%% ENDREGION %%",
    cm6FoldLineStartMarker: "%% LINEFOLDSTART %%",
    cm6FoldLineEndMarker: "%% LINEFOLDEND %%",
    cm6FoldAutoFold: true,
    cm6FoldRememberState: true,
    hoverEditor: true,            // 链接悬停编辑窗默认开
    hoverEditorTriggerDelay: 300,
    hoverEditorCloseDelay: 600,
    hoverEditorAutoPin: "onMove" as "onMove" | "always",
    hoverEditorInitialWidth: "400px",
    hoverEditorInitialHeight: "340px",
    hoverEditorAutoFocus: true,
    hoverEditorRollDown: false,
    hoverEditorTriggerEmbeds: false,
    hoverEditorTriggerHeadings: true,
    hoverEditorTriggerBlocks: true,
    hoverEditorTriggerFootnotes: false,
    hoverEditorImageZoom: true,
    cm6ChineseWordSelect: true,   // 双击中文按词选择默认开
    cm6ChineseWordMove: true,     // 按中文词移动/删除默认开
    cm6ChineseWordDict: "",       // 自定义中文词典默认空
    codeEmbeds: true,             // 代码文件嵌入预览默认开
    codeTagSearch: true,          // 代码链接后符号补全默认开
    codeHoverPreview: true,       // 普通代码链接悬停预览默认开
    codeShowPathInEmbed: true,    // 代码嵌入底部路径/符号层级默认开
    codeImportFolder: "projects", // 导入代码项目默认目录
    codeImportRespectGitignore: true,
    lmathAutoSolve: false,
    lmathShowNotablePoints: true,
    lmathAutoFrame: true,
    lmathAngleUnit: "degrees",
    lmathSnapAngles: true,
    lmathLanguage: "zh",
    dataviewEnableJs: true,
    dataviewEnableInline: true,
    dataviewEnableInlineJs: true,
    dataviewInlinePrefix: "=",
    dataviewInlineJsPrefix: "$=",
    dataviewJsKeyword: "dataviewjs",
    dataviewRenderNullAs: "-",
    dataviewShowResultCount: true,
    dataviewRefreshEnabled: false,
    dataviewRefreshInterval: 2500,
    runOutputHeightMode: "max",   // 代码块输出限高滚动(参考默认 max)
    runOutputMaxHeight: 320,
    tracetimeBlocks: true,        // 块级编辑时间标签默认开
    cm6CenteredCursor: false,     // 居中光标(打字机模式)默认关,避免抢滚动
    cm6CenteredCursorRadius: 50,
    cm6CenteredCursorSmoothness: 25,
    cm6CenteredCursorInstantEdit: true,
    cm6CenteredCursorMouse: false,
    cm6CenteredCursorSelection: false,
    syncEmbedsEditable: true,
    syncEmbedsShowTitle: true,
    syncEmbedsCallout: false,
    syncEmbedsCollapseProps: true,
    syncEmbedsHeight: "auto",
    syncEmbedsMaxHeight: "360px",
    syncEmbedsGap: "16px",
    syncEmbedsAutoRefresh: true,
    syncEmbedsShowFocusHighlight: true,
    syncEmbedsShowHeaderHints: true,
    syncEmbedsLazyLoadThreshold: "100px",
    syncEmbedsCommandInterception: true,
    syncEmbedsHideLinkedMentions: true,
    syncEmbedsDebugMode: false,
    scrollingButtonsPosition: "off",
    scrollingReadingKeys: false,
    scrollingLineLengthEnabled: false,
    scrollingLineLength: "760px",
    scrollingScrollbarMode: "default",
    scrollingFileTreeHorizontal: false,
    scrollingCodeBlockScroll: false,
    scrollingMathJaxScroll: false,
    scrollingRibbonButtons: false,
    scrollingRestoreMode: "cursor",
    scrollingRestoreDelay: 300,
    scrollingRestoreInitialOnly: false,
    scrollingRememberSaveOnExitOnly: false,
    scrollingRememberLimit: 2000,
    scrollingRememberKeepOldest: false,
    scrollingRestorePdf: false,
    cm6FormatToolbar: false,      // CM6 顶部格式工具条默认关,避免占编辑高度
    gitLineAuthoring: false,      // Git 行作者信息默认关,按需在设置/命令面板开启
    gitEditorSigns: false,        // Git 编辑区变更标记默认关,按需开启
    gitAutoBackupMinutes: 0,      // Git 自动备份默认关闭(单位分钟)
    gitAutoBackupRoot: "",        // 留空=当前思源工作空间
    gitAutoBackupMessage: "vault backup: {{date}} {{time}}",
    gitAutoPullStartup: false,    // 启动自动拉取默认关
    gitUpdateSubmodules: false,   // 子模块自动更新/推送默认关（桌面端 opt-in）
    gitSubmoduleRecurseCheckout: false, // 切换分支递归子模块默认关
    gitLimitToVault: false,       // 文件操作限制在当前库默认关
    gitConflictOursColor: "#2e7d32",
    gitConflictBaseColor: "#6d4c41",
    gitConflictTheirsColor: "#1565c0",
    cm6AutoCloseFence: true,      // 围栏 + Enter 自动补闭合围栏(默认开)
    cm6CodeBlockExtraOptions: "", // 代码块内嵌 CM6 附加选项(默认空)
    cm6GutterOpacity: 0.4,
    cm6HighlightActiveLine: false,
    newTabReplacePlus: true,        // 默认接管顶部「+」
    newTabShowPinned: true,
    newTabShowRecent: true,
    closeUnsavedAction: "ask",      // 关闭未保存页签:默认每次询问
    markdownAutoSaveSeconds: 0,      // Markdown 自动保存:默认关闭
    statusIndicatorEnabled: true,    // 状态栏保存状态指示器:默认显示
    savedStatusColor: "#32cd32",     // 已保存状态颜色
    pendingStatusColor: "#00bfff",   // 待保存状态颜色
    statusIconSizePx: 16,            // 状态图标字号(px)
    rememberScrollPosition: true,    // 记住 Markdown 光标行:默认开启
    takeoverSplitOpen: false,       // 接管打开默认在当前页签区打开
    treeBacklinkIcon: true,         // 虚拟文档树行末默认显示「查看引用」图标
    newTabShowFavorites: true,
    newTabShowPlanner: true,         // 新标签页默认显示「习惯与目标」速览
    newTabShowDashboard: true,       // 新标签页默认显示「今日概览」仪表盘
    newTabSectionOrder: "pinned,recent,favorites,planner",
    newTabItemSort: "time",          // 条目默认按加入/打开时间倒序(旧行为)
    newTabPlannerOrder: "goals,habits,countdowns,calendar",
    openHomeOnStartup: true,         // 启动自动打开 HOME 页:默认开
    startTabTitle: "",               // 新标签页页签标题:默认空 = 「新标签页」
    deleteCleanup: true,             // 删除后询问清理独占附件:默认开,永远是一次显式确认
    emptyFolderBehavior: "delete-with-parents",
    deleteEmptyNoteFolders: true,
    shouldRenameAttachmentFolder: true,
    shouldRenameAttachmentFiles: false,
    shouldUpdateFileNameAliases: true,
    shouldDeleteConflictingAttachments: false,
    shouldRescueSharedAttachments: false,
    rescueSharedAttachmentMode: "prompt",
    notePriorities: "",
    renameDeleteScopeInclude: "",
    renameDeleteScopeExclude: "",
    deleteCleanupAttachmentEndings: ".excalidraw.md",
    deleteCleanupAttachmentProperties: "excalidraw-plugin",
    customMenuItems: [],             // 右键菜单默认不追加任何项
    scriptMenuFolder: "scripts/obsidian", // 右键「脚本命令」默认扫描工作空间 scripts/obsidian
    snapshotAuto: false,             // 自动快照默认关:定时全库扫描有成本,由用户自己开
    snapshotAutoHours: 24,           // 默认一天一次
    timeMachineGitPath: "",          // 留空自动探测
    timeMachineIgnoredConflicts: [], // 默认无忽略
    startSearchBlocks: true,         // 起始页搜索框默认启用思源块搜索
    startSearchWebUrl: "https://www.bing.com/search?q={q}",
    lanSyncEnabled: false,           // 局域网同步服务端默认关
    lanSyncPort: 39099,
    lanSyncDeviceName: "",            // 空 = 用主机名
    lanSyncToken: "",
            lanTempReceiveEnabled: false,
            lanTempAutoAccept: false,
            lanTempAutoAcceptFavoritesOnly: false,
            lanTempOverwrite: false,
            lanTempReceiveDir: "",
            lanTempReceivePin: "",
            lanTempWebSharePin: "",
            lanTempWebSessionCookiePath: "/",
            lanTempWebSessionDurationSec: 604800,
            lanTempCreateChecksums: false,
            lanTempVerifyChecksums: true,
            lanTempSaveHistory: true,
            lanTempHistoryMax: 500,
            lanTempLocalSendCompat: true,
            lanTempWebShareEnabled: false,
            lanTempWebShareAutoAccept: false,
            lanTempWebShareDownloadAutoAccept: false,
            lanTempDeviceType: "",
            lanTempDeviceModel: "",
            lanTempLocalSendHttps: true,
            lanTempLocalSendHttpsPort: 53317,
            lanTempRequireTls13: false,
            lanTempLocalSendMulticastGroup: "224.0.0.167",
            lanTempAutoFinish: false,
            lanTempSendMode: "single",
            lanTempToken: "",
    lanSyncTasks: "",                // 空 = 无任务
    lanSyncSharedRoots: "",          // 空 = 无独立共享根(任务根仍自动共享)
    lanSyncMobileMaxMb: 20,          // 移动端整文件通道,默认保守 20MB
    lanSyncOnStartup: false,
    lanSyncAutoMinutes: 1,           // 默认自动局域网同步间隔(分钟)
    lanSyncAutoSwitch: true,         // 换热点/换 Wi-Fi 后自动扫描同网段并切换地址
    lanSyncAutoConnect: true,        // 启动/换网时自动连接局域网同步
    lanSyncForceMode: "",            // 全局强制启动/停止自动同步（空 = 按任务条件）
    lanSyncMaxFolderConcurrency: 0,  // 并发同步上限：0 = CPU 核心数；-1 = 不限
    lanSyncTombstoneRetentionDays: 455, // 删除墓碑保留天数（参考 Syncthing 7a76685d7：默认 15 个月 = 455 天；0 = 永久保留；正数最低 1 天）
    lanSyncProgressIntervalSec: 1,   // 进度广播最小间隔秒（默认 1；0 = 不节流）
    lanSyncMaxSendKbps: 0,           // 全局默认发送限速 KB/s（0 = 不限）
    lanSyncMaxRecvKbps: 0,           // 全局默认接收限速 KB/s（0 = 不限）
    lanSyncLimitBandwidthInLan: true, // 局域网内连接也受限速（保持现有行为；关闭后局域网地址跳过限速）
    lanSyncReconnectIntervalSec: 5,  // 隧道/连接重连间隔秒（参考 Syncthing ReconnectIntervalS；保留现有 5 秒默认）
    lanSyncMaxConcurrentIncomingMb: 0, // 服务端并发入站请求上限 MB（0 = 默认 256MB；-1 = 不限）
    lanSyncMaxConnections: 64,       // 同步服务最大并发连接数（默认 64；0 = 不限；1~1024）
    lanSyncMaxConnectionsPerIp: 8,   // 同步服务单 IP 最大并发连接数（默认 8；0 = 不限；回环不限；1~1024）
  lanSyncHttpProxyUrl: "",          // 同步出站 HTTP/HTTPS 代理 URL（仅桌面端生效；留空直连）
  lanSyncHttpProxyBypass: "localhost, 127.0.0.1, ::1", // 代理排除主机（默认仅本机回环直连）
    lanSyncBackupPassword: "",       // 配置备份加密密码（可选；不写入导出备份）
    lanSyncBackupDir: "",            // 配置备份目录（可选；留空 = 浏览器下载；参考 Syncthing Android PREF_BACKUP_REL_PATH_TO_ZIP）
    lanSyncListenHost: "0.0.0.0",     // 服务端监听地址（参考 Syncthing ListenAddresses；0.0.0.0 = 全部网卡）
    lanSyncAlwaysLocalNets: "",      // 始终视为局域网的网段（参考 Syncthing AlwaysLocalNets；IP/CIDR 列表）
    lanSyncMinHomeDiskFree: "",      // 工作空间最小磁盘余量（参考 Syncthing MinHomeDiskFree；留空 = 关闭）
    lanSyncOverwriteRemoteDevNames: false, // 连接时覆盖远端设备名称（参考 Syncthing OverwriteRemoteDeviceNamesOnConnect）
    lanDiscoveryEnabled: true,       // 局域网 UDP 设备发现默认开启（参考 Syncthing 本地发现）
    lanDiscoveryPort: 39098,         // 局域网发现 UDP 端口（参考 Syncthing LocalAnnPort）
    lanDiscoveryIntervalSec: 5,      // 局域网发现广播间隔秒（参考 Syncthing 本地发现间隔）
    lanDiscoveryMulticast: true,     // 局域网发现 IPv6 组播默认开启（参考 Syncthing LocalAnnMCAddr）
    lanDiscoveryMulticastAddr: "",   // 空 = [ff12::8384]:发现端口（参考 Syncthing LocalAnnMCAddr）
    lanDiscoveryAnnounceAddresses: true, // 发现公告携带本机网卡地址（参考 Syncthing AnnounceLANAddresses；默认开启）
    lanDiscoveryTimeoutSec: 20,      // 在线设备超时秒（参考 LocalSend discoveryTimeout）
    lanDiscoveryInterfaceWhitelist: "", // 发现网卡白名单（参考 LocalSend networkWhitelist；空 = 不限制）
    lanDiscoveryInterfaceBlacklist: "", // 发现网卡黑名单（参考 LocalSend networkBlacklist；空 = 不限制）
    lanSyncDataDir: "",            // 空 = lan-sync（外部存储根下的局域网同步数据子目录）
    lanSyncAuditEnabled: false,      // 同步事件审计日志默认关闭（参考 Syncthing AuditEnabled）
    lanSyncAuditFile: "",            // 空 = <局域网同步数据目录>/lan-sync-audit.jsonl（参考 Syncthing AuditFile）
    lanSyncVerboseLog: false,        // 详细调试日志默认关闭（参考 Syncthing Android PREF_VERBOSE_LOG）
    lanSyncLowPriority: false,       // 后台同步低优先级默认关闭（参考 Syncthing SetLowPriority）
    lanSyncShowExactTimes: false,    // 同步时间显示精确时间默认关闭（参考 Syncthing Android PREF_SHOW_EXACT_TIMES）
    lanSyncRunConditionsEnabled: false, // 全局运行条件默认关闭（参考 Syncthing Android SettingsRunConditionsScreen）
    lanSyncRunWifiOnly: false,
    lanSyncRunAllowMobileData: true,
    lanSyncRunAllowMeteredWifi: true,
    lanSyncRunAllowRoaming: true,
    lanSyncRunUseWifiWhitelist: true, // 默认启用白名单校验（白名单为空时不限制；关闭后忽略白名单）
    lanSyncRunWifiWhitelist: "",
    lanSyncKnownWifiSsids: "",
    lanSyncRunPowerSource: "any",
    lanSyncRunMinBatteryPct: 0,
    lanSyncRunRespectBatterySaving: false,
    lanSyncRunRespectMasterSync: false,
    lanSyncRunAllowFlightMode: false,
    lanSyncRunTimeSchedule: false,
    lanSyncRunSyncDurationMin: 5,
    lanSyncRunSleepIntervalMin: 60,
    lanSyncDebugFacilities: "",      // 调试设施筛选（空 = 全部；参考 Syncthing Android PREF_DEBUG_FACILITIES_ENABLED）
    lanSyncAgent: "",                // 空 = agent 关闭
    lanLinks: "",                    // 空 = 由旧配置(lanSyncPort/lanSyncToken/lanSyncAgent)迁移生成
    odSyncTasks: "",                 // 空 = 无 OneDrive 同步任务
    odSyncOnStartup: false,           // 默认不在启动后立即检查,等任务自己的自动间隔
    odMobileStatusEnabled: false,     // 移动端同步状态浮标默认关闭,避免遮挡界面
    syncHistoryKeepDays: 30,          // 同步版本库默认保留 30 天
    syncHistoryMaxMB: 64,             // 总容量默认 64MB
    syncHistoryMaxEntryMB: 8,         // 单条默认 8MB
    syncContentScope: DEFAULT_SYNC_SCOPE,
    syncContentProfiles: [{...DEFAULT_SYNC_PROFILE, scope: {...DEFAULT_SYNC_SCOPE}}],
    syncContentDefaultId: DEFAULT_SYNC_PROFILE.id,
    mobileKeepScreenAwake: false,     // 移动端独立常亮默认关闭;同步期间仍会自动临时常亮
    webdavSyncTasks: "",             // 空 = 无 WebDAV 同步任务
    s3SyncTasks: "",                 // 空 = 无 S3 同步任务
    dropboxSyncTasks: "",            // 空 = 无 Dropbox 同步任务
    gdriveSyncTasks: "",             // 空 = 无 Google Drive 同步任务
    syncIgnorePath: "data/external", // 桌面端同步默认忽略工作空间 data/external;空 = 关闭
    docPropertiesShowInDoc: false,   // 文档内面板默认隐藏(侧边 dock 常驻可用)
    docPropertiesHiddenInPage: "sy-tag-created",
    docPropertiesSchema: "",         // 未配置的属性按文本处理
    docHierarchyNavEnabled: true,    // 文档层级导航默认开启
    docHierarchyNavSections: "parent,child",
    docHierarchyNavMaxCount: 128,
    docHierarchyNavNameLength: 20,
    docHierarchyNavHideEmpty: true,
    docHierarchyNavShowIcons: true,
    docHierarchyNavMaxHeight: 10,
    // 虚拟文件夹(Abstract Folder 移植)默认值
    abstractFolderParentProps: "parent,parents,up,父级",
    abstractFolderChildProps: "children,child,子级",
    abstractFolderParentKeyProps: "tags",
    abstractFolderShowAliases: true,
    abstractFolderRelatedOnly: true,
    abstractFolderViewStyle: "tree",
    abstractFolderSortKey: "name",
    abstractFolderSortOrder: "asc",
    abstractFolderFoldersFirst: true,
    abstractFolderRainbowIndents: true,
    abstractFolderShowIcons: true,
    abstractFolderShowHidden: true,
    abstractFolderConflictStyle: "parent",
    abstractFolderExcludedPaths: "",
    abstractFolderMaxDocs: 5000,
    abstractFolderGroups: "",
    abstractFolderBarHoverDelayMs: 500,
    abstractFolderBarAutoHide: true,
    abstractFolderAutoReveal: true,
    abstractFolderRememberExpanded: true,
    abstractFolderRainbowPalette: "classic",
    abstractFolderPerItemColors: false,
    abstractFolderStartupOpen: false,
    abstractFolderOpenSide: "left",
    abstractFolderAnonymizeDebugExport: true,
    importMdSourceAsset: false,      // 默认不插入源文件资源引述块
    showFileTreeDock: false,         // 默认不显示「文件」面板(功能已由虚拟文档树承接)
    // 默认不接管文档内文件打开(保持思源原生行为);开启后按扩展名或全部交给本插件
    docOpenTakeover: "off",
    docOpenTakeoverExts: "md,txt",
    // 默认开启:打开 Markdown 即只读渲染,编辑需手动切换(全局阅读模式)
    globalReadingMode: true,
    // 移动端默认禁用编辑,先只读防误触;需要修改时点编辑器顶部「编辑」临时切换
    mobileDefaultReadOnly: true,
    // 默认保留最近 10 个修改前版本
    versionKeepCount: 10,
    versionAutoSaveMinutes: 0,
    versionMaxAutoVersions: 0,
    versionAllowedExtensions: "",
    versionSnapshotOnClose: false,
    versionOnWriteEnabled: true,
    versionMaxOnWriteVersions: 10,
    // 删除默认走插件回收站(可一键恢复)
    deleteMode: "plugin",
    // 双链扫描默认包含所有文本文件(关=仅 Markdown)
    filesBacklinkScanAllText: true,
    // 思源文档 [[: 双链补全默认开(设置里可关,关后只有原生 [[)
    docWikilinkHint: true,
    // 思源块只读预览默认开(设置里可关)
    siyuanBlockPreview: true,
    // 预览卡片内容区默认最高 320px,超出内部滚动(0 = 不限制)
    siyuanBlockPreviewMaxHeight: 320,
    // 块引用默认仍用 Markdown 链接(兼容已有文档),设置里可切双链
    siyuanBlockRefFormat: "markdown" as "markdown" | "wikilink",
    // 索引规则:白名单默认空(不限制),黑名单默认忽略 node_modules 等噪声目录
    indexWhitelist: DEFAULT_INDEX_WHITELIST,
    indexBlacklist: DEFAULT_INDEX_BLACKLIST,
    backlinkPanelHidden: true,
    backlinkPanelHiddenMigrated: true,
    backlinkScanWhitelist: DEFAULT_INDEX_WHITELIST,
    backlinkScanBlacklist: DEFAULT_INDEX_BLACKLIST,
    // 自动识图默认关；开启后默认只识别新图片，避免首次开启就批量消耗接口
    imageAutoIndex: false,
    imageAutoIndexOnlyNew: true,
    imageAutoIndexWhitelist: "",
    imageAutoIndexBlacklist: "",
    imageAiPrompt: "",
    imageAiAutoClearCache: true,
    // 音视频播放器快捷键默认值(K 打点;Shift+K 把时间戳链接插入可见笔记)
    mediaHotkeyMark: "K",
    mediaHotkeyInsert: "Shift+K",
    // 音频清理默认值（参考默认：高通开 80Hz；噪声门关 -50dB；电平关 +6dB）
    cleanupHighPassEnabled: true,
    cleanupHighPassHz: 80,
    cleanupNoiseGateEnabled: false,
    cleanupNoiseGateThresholdDb: -50,
    cleanupLevelingEnabled: false,
    cleanupLevelingMakeupDb: 6,
    // 更新说明：升级后默认自动弹出；首次运行只记录当前版本不弹窗
    showReleaseNotesOnUpdate: true,
    lastAnnouncedVersion: "",
    // 本地搜索服务默认地址:Everything HTTP 端口 80;AnyTXT SDK 端口 9920(实测本机版本)
    searchEverythingUrl: "http://127.0.0.1:80",
    searchAnytxtUrl: "http://127.0.0.1:9920",
    // 统一搜索行为默认值（对齐 Omnisearch）
    searchDownrankFolders: "",
    searchRecencyBoost: "off",
    searchFuzziness: "1",
    searchIgnoreDiacritics: true,
    searchShowPreviousResults: true,
    searchVimNavigation: false,
    searchHighlightMatches: true,
    searchShowExcerpt: true,
    // 引用关系树默认关闭(按需在设置里开启)
    mountTreeRelation: {
        enabled: false,
        sortMethod: "name",
        weightAttrName: "weight",
        caseSensitive: false,
        maxDepth: 10,
        maxNodes: 500,
        includePhysicalSubtree: false,
        defaultExpandLevel: -1,
        collapsed: [],
    },
    // 属性挂载默认开启（对齐 Obsidian virtual-tree 的 parent 属性挂载）
    mountTreePropertyMount: true,
    mountTreeCustomPopup: false,
    mountTreeHoverPreview: true,
    mountTreeHoverPreviewContent: false,
    mountTreePlaceholder: "",
    mountTreeClickBehavior: "open",
    // 文档面包屑默认开启(并入该模块即为使用它;不需要时在设置「文档面包屑」页关掉总开关)
    fakeDocBreadcrumbEnabled: true,
    // 右键「新建思源文档」:默认用第一个未关闭笔记本、建在笔记本根;文件同名预填默认开
    newDocNotebook: "",
    newDocSubPath: "",
    newDocParentId: "",
    docLinkSameName: "auto",
    newDocSameName: true,
    // 日志流:默认沿用「新建思源文档」的笔记本,目录 journals,文件名 ISO 日期
    journalNotebook: "",
    journalSubPath: "journals",
    journalDateFormat: "yyyy-MM-dd",
    // 文件右键挂载思源文档:默认挂到文件下
    fileMountTarget: "file",
    // 习惯与目标默认开启;关闭后 Dock 图标需重启思源才消失(思源无 removeDock),面板/命令会提示已停用
    plannerEnabled: true,
    // 取消同步默认先推送再解绑:外部文件不动,远端也不丢本地改动
    libraryUnlinkMode: "push",
    // 网页浏览器总开关默认关:只有明确需要多页签 webview 浏览时才在设置里开启
    browserEnabled: false,
};
