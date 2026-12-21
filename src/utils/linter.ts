// 规则化笔记格式化（参考 Obsidian Linter 的按功能最小可用实现）。
// 与 doc-clean 清洗互补：这里聚焦 YAML frontmatter、标题层级、任务复选框、表格、
// 数学块、脚注与代码围栏等结构化规则；所有处理本地完成，不改代码块内部。
export type LinterRuleId =
    | "lineEndings"
    | "frontmatterSpacing"
    | "frontmatterDuplicate"
    | "frontmatterSort"
    | "frontmatterCompact"
    | "frontmatterTagsFormat"
    | "frontmatterArrayDedupe"
    | "frontmatterArraySort"
    | "frontmatterInsertAttributes"
    | "yamlTitleAlias"
    | "yamlTitle"
    | "escapeYamlSpecialCharacters"
    | "yamlTimestamps"
    | "moveInlineFieldsToYaml"
    | "removeYamlKeys"
    | "forceYamlEscape"
    | "formatYamlArray"
    | "headingIncrement"
    | "headingStartLine"
    | "headingBlank"
    | "headingTrailingPunct"
    | "capitalizeHeadings"
    | "fileNameHeading"
    | "taskMarker"
    | "tableFormat"
    | "alignTableColumns"
    | "mathBlock"
    | "unorderedListStyle"
    | "bulletGlyphNormalize"
    | "listMarkerSpace"
    | "orderedListRenumber"
    | "orderedListDelimiter"
    | "removeConsecutiveListMarkers"
    | "removeEmptyListMarkers"
    | "removeListBlankLines"
    | "linkSpacing"
    | "noBareUrls"
    | "blockquoteSpace"
    | "blockquoteStyle"
    | "blockquoteBlank"
    | "footnoteFormat"
    | "footnoteOrder"
    | "footnoteBottom"
    | "footnoteReindex"
    | "footnoteAfterPunctuation"
    | "emphasisSpacing"
    | "strongStyle"
    | "emphasisStyle"
    | "paragraphBlankLines"
    | "twoSpacesLineBreak"
    | "properEllipsis"
    | "quoteStyle"
    | "autoCorrectCommonMisspellings"
    | "addBlockquoteIndentationOnPaste"
    | "preventDoubleChecklistIndicatorOnPaste"
    | "preventDoubleListItemIndicatorOnPaste"
    | "properEllipsisOnPaste"
    | "removeHyphensOnPaste"
    | "removeLeadingOrTrailingWhitespaceOnPaste"
    | "removeLeftoverFootnotesFromQuoteOnPaste"
    | "removeMultipleBlankLinesOnPaste"
    | "fenceFormat"
    | "defaultCodeFenceLanguage"
    | "convertSpacesToTabs"
    | "cjkLatinSpacing"
    | "moveTagsToYaml"
    | "removeHyphenatedLineBreaks"
    | "removeMultipleSpaces"
    | "removePunctuationSpaces"
    | "removeSpaceBeforeOrAfterCharacters"
    | "horizontalRuleBlank"
    | "trailingSpace"
    | "blankLines"
    | "finalNewline";

export interface LinterRuleDef {
    id: LinterRuleId;
    label: string;
    description: string;
    group: string;
    defaultOn: boolean;
}

export const LINTER_RULES: LinterRuleDef[] = [
    {id: "frontmatterSpacing", label: "YAML 冒号/空白规范", description: "frontmatter 的 `键:值` 规范成 `键: 值`，去掉行尾空白；不改变嵌套结构", group: "YAML Frontmatter", defaultOn: true},
    {id: "frontmatterDuplicate", label: "移除重复 YAML 键", description: "同一个顶层键出现多次时只保留最后一项（含其缩进内容）", group: "YAML Frontmatter", defaultOn: true},
    {id: "frontmatterSort", label: "YAML 键排序（优先键/升降序）", description: "按配置把优先键置顶（按列表顺序），其余键可按字母升序/降序或保持原序；缩进内容与注释随所属键一起移动", group: "YAML Frontmatter", defaultOn: false},
    {id: "frontmatterCompact", label: "YAML 压缩边界空行与行尾空白", description: "压缩 frontmatter 首尾多余空行并清理行尾空白；开启「删除内部空行」后再移除 YAML 内部空行", group: "YAML Frontmatter", defaultOn: false},
    {id: "frontmatterTagsFormat", label: "YAML tags 去掉 #", description: "移除 frontmatter 的 tags / tag 数组值前面的 `#`，避免 Obsidian 将 `#tag` 识别为无效标签", group: "YAML Frontmatter", defaultOn: true},
    {id: "frontmatterArrayDedupe", label: "YAML 数组去重", description: "对 YAML 数组与块列表（如 tags / aliases）按区分大小写去重，保留首次出现的值", group: "YAML Frontmatter", defaultOn: false},
    {id: "frontmatterArraySort", label: "YAML 数组排序", description: "对 YAML 数组与块列表按字母顺序排序，保留原有单行/多行写法", group: "YAML Frontmatter", defaultOn: false},
    {id: "frontmatterInsertAttributes", label: "补齐 frontmatter 属性", description: "按配置的属性行（默认 `aliases: []` / `tags: []`，可自定义多行 `key: value`）在已有 frontmatter 顶部补上缺失键；不创建新的 frontmatter", group: "YAML Frontmatter", defaultOn: false},
    {id: "yamlTitleAlias", label: "把标题写入 YAML aliases", description: "取第一个 H1 标题（没有 H1 时取文件名）追加到 frontmatter 的 aliases 中；可保留原数组写法、移除与文件名相同的别名、通过辅助键追踪旧标题，以及清空后删除 aliases 键", group: "YAML Frontmatter", defaultOn: false},
    {id: "yamlTitle", label: "把标题写入 YAML title", description: "按设置取第一个 H1 或文件名写入 frontmatter 的标题键（默认 title，可自定义键名与模式）；已有则更新，无 frontmatter 时创建", group: "YAML Frontmatter", defaultOn: false},
    {id: "escapeYamlSpecialCharacters", label: "YAML 值特殊字符转义", description: "对包含 `: `、单引号或双引号的 YAML 标量值自动加双引号并转义；可额外转义单行数组元素；跳过已加引号与块标量", group: "YAML Frontmatter", defaultOn: false},
    {id: "yamlTimestamps", label: "YAML 写入创建/修改时间", description: "写入创建/修改时间键（可自定义键名与格式、分别开关创建/修改时间、支持转成 UTC 与 file-system/frontmatter、user-or-linter-edits 来源口径）；无 frontmatter 时创建", group: "YAML Frontmatter", defaultOn: false},
    {id: "moveInlineFieldsToYaml", label: "Dataview 行内字段移入 YAML", description: "把整行 `key:: value` 与正文里的 `[key:: value]` / `(key:: value)` 移入 frontmatter；可选择移入后删除/保留原文/保留值，已存在键可跳过/合并到列表/覆盖，并支持忽略指定键；跳过列表项、任务、引用块、代码", group: "YAML Frontmatter", defaultOn: false},
    {id: "removeYamlKeys", label: "移除指定 YAML 键", description: "删除 frontmatter 中配置的顶层键及其缩进内容（在下方「YAML 键」中输入，逗号或换行分隔；支持带冒号的键名）", group: "YAML Frontmatter", defaultOn: false},
    {id: "forceYamlEscape", label: "强制给指定 YAML 值加引号", description: "把配置的 YAML 标量键值强制写成双引号或单引号（跳过数组、多行块、空值与嵌套结构）；在下方填写键名", group: "YAML Frontmatter", defaultOn: false},
    {id: "formatYamlArray", label: "统一 YAML 数组写法", description: "把 frontmatter 的数组在单行 `[a, b]` 与多行 `- a` 之间转换；可设置默认样式，并单独指定强制单行/多行的键", group: "YAML Frontmatter", defaultOn: false},
    {id: "headingIncrement", label: "标题层级不跳级", description: "标题级别一次最多比上一个标题深一级，例如 H2 后直接出现 H4 会改为 H3", group: "标题与结构", defaultOn: true},
    {id: "headingStartLine", label: "标题从行首开始", description: "去掉标题 `#` 前面的空格/Tab，确保 Markdown 能将其识别为标题", group: "标题与结构", defaultOn: true},
    {id: "headingBlank", label: "标题前后留空行", description: "确保 ATX 标题前后各有一个空行（文首/文末与代码块内除外）", group: "标题与结构", defaultOn: true},
    {id: "headingTrailingPunct", label: "去掉标题末尾标点", description: "去除 ATX 标题末尾配置的标点（默认含中英文句号、逗号、分号、冒号、叹号、问号）", group: "标题与结构", defaultOn: false},
    {id: "capitalizeHeadings", label: "标题英文大小写规范", description: "按设置规范英文标题：Title Case、ALL CAPS 或仅首字母大写；保留行内代码、链接与 URL", group: "标题与结构", defaultOn: false},
    {id: "fileNameHeading", label: "无一级标题时插入文件名标题", description: "全文没有 H1 时，在正文开头插入 `# 文件名`（对话框会传入当前文件名）", group: "标题与结构", defaultOn: false},
    {id: "taskMarker", label: "任务复选框规范", description: "`[X]` 统一成 `[x]`，并保证复选框 `]` 后与任务内容之间有一个空格", group: "列表 / 表格", defaultOn: true},
    {id: "tableFormat", label: "表格管道对齐", description: "表格行统一为 `| 单元格 | 单元格 |`，分隔行连字符至少 3 个，并在表格前后留空行", group: "列表 / 表格", defaultOn: true},
    {id: "alignTableColumns", label: "表格按列宽对齐", description: "按显示宽度（中文按 2 列）用空格填充单元格并遵循分隔行左/中/右对齐，输出等宽对齐的管道表格", group: "列表 / 表格", defaultOn: false},
    {id: "mathBlock", label: "数学块 $$ 规范", description: "`$$公式$$` 拆成独立的 `$$` 行，数学块前后留空行；块内公式不改动", group: "列表 / 表格", defaultOn: true},
    {id: "unorderedListStyle", label: "无序列表统一用 -", description: "把行首无序列表的 `*` / `+` 统一成 `-`；跳过 `* * *` 等分隔线", group: "列表 / 表格", defaultOn: false},
    {id: "bulletGlyphNormalize", label: "项目符号 • / § 转列表", description: "把行首的项目符号 `•` / `§` 规范成 Markdown 无序列表标记 `- `", group: "列表 / 表格", defaultOn: true},
    {id: "listMarkerSpace", label: "列表标记后只留一个空格", description: "把 `-   item`、`1.  item` 等标记后的多个空格/Tab 收成一个空格", group: "列表 / 表格", defaultOn: true},
    {id: "orderedListRenumber", label: "有序列表顺序重新编号", description: "按同级列表顺序重排 `1.` / `1)` 编号；可保留每段列表的起始编号，嵌套层级各自从 1（或起始编号）开始，保留原分隔符", group: "列表 / 表格", defaultOn: false},
    {id: "orderedListDelimiter", label: "有序列表统一用 .", description: "把 `1)` / `2)` 这类右括号编号统一成 `1.` / `2.`，编号本身不变", group: "列表 / 表格", defaultOn: false},
    {id: "removeConsecutiveListMarkers", label: "移除连续重复列表标记", description: "把 `- - item`、`1. - item` 这类连续标记压成一个 `- item`", group: "列表 / 表格", defaultOn: false},
    {id: "removeEmptyListMarkers", label: "移除空列表项", description: "删除只有列表标记、没有内容的行", group: "列表 / 表格", defaultOn: true},
    {id: "removeListBlankLines", label: "移除列表项之间的空行", description: "相邻两个列表项之间夹着的空行会被移除，保持列表紧凑", group: "列表 / 表格", defaultOn: false},
    {id: "linkSpacing", label: "清理 Markdown 链接内空格", description: "`[ 文本 ]( 地址 )` 规范成 `[文本](地址)`，保留标题与图片语法", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "noBareUrls", label: "裸 URL 包成自动链接", description: "把正文中的裸 `http(s)://` 地址改成 `<https://…>`；可开启裸 URI 模式覆盖 `ftp://` 等任意 scheme，跳过代码、Markdown 链接与已有自动链接", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "blockquoteSpace", label: "引用块 > 后留空格", description: "把 `>文本`、`>>文本` 规范成 `> 文本`、`> > 文本`", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "blockquoteStyle", label: "引用块样式统一", description: "按设置把引用块统一为 `> 文本`（留空格）或 `>文本`（不留空格），支持嵌套引用", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "blockquoteBlank", label: "引用块前后留空行", description: "连续的引用块视为一个整体，在其前后各补一个空行（文首/文末与代码块内除外）", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "footnoteFormat", label: "脚注定义规范", description: "`[^id]: 内容` 冒号后统一一个空格；不改变脚注编号与内容", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "footnoteOrder", label: "脚注按引用顺序排列", description: "当脚注定义集中在文末连续区域时，按正文首次引用顺序重排定义块", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "footnoteBottom", label: "脚注定义集中到文末", description: "把散落在正文各处的脚注定义（含缩进续行）移动到文末", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "footnoteReindex", label: "脚注重新编号", description: "按正文首次引用顺序把脚注标签重排为 1、2、3…，并同步所有引用与定义", group: "链接 / 引用 / 脚注", defaultOn: false},
    {id: "footnoteAfterPunctuation", label: "脚注引用放在标点之后", description: "把 `文本[^1].` 调整为 `文本.[^1]`，确保脚注引用位于句读标点之后", group: "链接 / 引用 / 脚注", defaultOn: true},
    {id: "emphasisSpacing", label: "强调符号内部去空格", description: "`** 文本 **` → `**文本**`，`__文本__` → `**文本**`，`~~ 文本 ~~` 同步规范化；跳过行内代码", group: "正文格式", defaultOn: true},
    {id: "strongStyle", label: "加粗标记样式统一", description: "把加粗标记统一为 `**文本**` 或 `__文本__`；选「自动」时跟随正文中首次出现的加粗写法", group: "正文格式", defaultOn: false},
    {id: "emphasisStyle", label: "斜体标记样式统一", description: "把斜体标记统一为 `*文本*` 或 `_文本_`；选「自动」时跟随正文中首次出现的斜体写法，跳过加粗、行内代码与单词下划线", group: "正文格式", defaultOn: false},
    {id: "paragraphBlankLines", label: "段落前后留空行", description: "普通正文段落与相邻标题/列表/引用/表格/代码块之间保留一个空行；连续正文行保持同一段，跳过代码块", group: "正文格式", defaultOn: false},
    {id: "twoSpacesLineBreak", label: "段落续行补两个空格", description: "同一段落、引用块或列表项内换行续行时在行尾补两个空格；已有两个空格、`\\` 硬换行或后接新结构时跳过", group: "正文格式", defaultOn: false},
    {id: "properEllipsis", label: "三个点改省略号", description: "把正文中恰好三个连续的点 `...` 替换为 `…`；跳过代码块、行内代码、链接目标与 URL", group: "正文格式", defaultOn: false},
    {id: "quoteStyle", label: "引号样式统一", description: "按设置把正文引号在直引号与中文弯引号之间转换（支持双引号、单引号或两者）；跳过代码块与行内代码", group: "正文格式", defaultOn: false},
    {id: "autoCorrectCommonMisspellings", label: "常见英文拼写纠错", description: "按内置词典与自定义纠错表（每行 `错误=正确` 或 Markdown 表格行 `| 错误 | 正确 |`）纠正常见英文拼写错误，保留全大写/首字母大写样式；可忽略指定单词、跳过含多个大写字母的单词；跳过代码、行内代码、链接与 URL", group: "正文格式", defaultOn: false},
    {id: "addBlockquoteIndentationOnPaste", label: "粘贴时延续引用块缩进", description: "光标所在行已是 `> ` 引用块时，粘贴的多行文本每一行都自动补上相同的引用前缀与缩进", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "preventDoubleChecklistIndicatorOnPaste", label: "粘贴时避免重复待办标记", description: "光标前已有 `- [ ] ` 时，粘贴内容开头重复的 `- [ ] ` 等复选框标记会被去掉", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "preventDoubleListItemIndicatorOnPaste", label: "粘贴时避免重复列表标记", description: "光标前已有 `- ` 列表标记时，粘贴内容开头重复的 `- ` / `* ` / `+ ` 标记会被去掉", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "properEllipsisOnPaste", label: "粘贴时三个点改省略号", description: "把粘贴文本中所有 `...` 替换为 `…`", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "removeHyphensOnPaste", label: "粘贴时合并连字符断行", description: "去掉粘贴文本里英文单词之间用于断行的 `-` / `‐`（如 PDF 复制出的 `ex-\\nample` → `example`）", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "removeLeadingOrTrailingWhitespaceOnPaste", label: "粘贴时去掉首尾空白", description: "去掉粘贴文本开头与末尾的空白与换行", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "removeLeftoverFootnotesFromQuoteOnPaste", label: "粘贴时去掉引用残留脚注", description: "移除从网页/PDF 引用复制文本中残留的 `.1`、`.2` 类脚注编号；跳过链接、图片、双链与行内代码", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "removeMultipleBlankLinesOnPaste", label: "粘贴时压缩连续空行", description: "把粘贴文本中的多个连续空行压缩成一个空行", group: "粘贴清理（Paste）", defaultOn: false},
    {id: "fenceFormat", label: "代码围栏语言与空行", description: "围栏语言小写、去掉信息串首尾空白，并在代码块前后留空行；代码内容不改动", group: "代码块与空白", defaultOn: true},
    {id: "defaultCodeFenceLanguage", label: "空代码围栏补默认语言", description: "给没有语言标识的代码围栏补 `text`；已有语言、缩进与代码内容不改动", group: "代码块与空白", defaultOn: false},
    {id: "convertSpacesToTabs", label: "行首空格转 Tab", description: "把行首每 4 个连续空格转换为一个 Tab（4 空格制），不足 4 个的空格保留；跳过 frontmatter 与代码块", group: "代码块与空白", defaultOn: false},
    {id: "lineEndings", label: "统一 LF 换行", description: "把 CRLF / CR 换行统一成 LF", group: "代码块与空白", defaultOn: true},
    {id: "cjkLatinSpacing", label: "中英文/数字之间加空格", description: "在中文（含日韩）与英文字母、数字交界处补一个空格；跳过行内代码与 URL", group: "代码块与空白", defaultOn: false},
    {id: "moveTagsToYaml", label: "正文标签移入 YAML", description: "把正文里行内 `#标签` 移入 frontmatter 的 tags 数组；可选择正文保留原样 / 去掉 `#` / 移除整个标签，并可配置忽略标签；跳过代码块、行内代码、链接与标题", group: "代码块与空白", defaultOn: false},
    {id: "removeHyphenatedLineBreaks", label: "合并连字符断行", description: "把行尾 `-` / `‐` 后直接换行的英文单词重新拼成一个词（`ex-\\nample` → `example`）", group: "代码块与空白", defaultOn: false},
    {id: "removeMultipleSpaces", label: "压缩正文连续空格", description: "把正文里两个及以上连续普通空格压成一个；保留行首缩进、行尾硬换行、代码、引用块与表格", group: "代码块与空白", defaultOn: false},
    {id: "removePunctuationSpaces", label: "中文标点两侧去空格", description: "移除全角标点、中文标点及破折号两侧的空格/Tab；跳过行内代码、URL 与表格", group: "代码块与空白", defaultOn: false},
    {id: "removeSpaceBeforeOrAfterCharacters", label: "自定义字符前后去空格", description: "按设置移除指定字符集合之前与之后的空格/Tab（字符集合在下方输入）；跳过行内代码、URL 与代码块", group: "代码块与空白", defaultOn: false},
    {id: "horizontalRuleBlank", label: "分隔线前后留空行", description: "在 `---`、`***`、`___` 等独立分隔线前后补空行；跳过 frontmatter 与代码块", group: "代码块与空白", defaultOn: false},
    {id: "trailingSpace", label: "清理行尾空白", description: "删除行尾空格/Tab；保留恰好两个空格（Markdown 硬换行），代码块内不动", group: "代码块与空白", defaultOn: true},
    {id: "blankLines", label: "压缩连续空行", description: "把连续多个空行压成一个，去掉文末多余空行；代码块内不动", group: "代码块与空白", defaultOn: true},
    {id: "finalNewline", label: "文末保留一个换行", description: "确保非空文档以单个换行结尾，去掉多余文末空行", group: "代码块与空白", defaultOn: true},
];

export interface LinterCustomRule {
    id: string;
    name: string;
    pattern: string;
    replacement: string;
    flags: string;
    enabled: boolean;
    includeCode: boolean;
}

export interface LinterOptions {
    /** removeYamlKeys：要删除的顶层 YAML 键。 */
    yamlKeysToRemove: string[];
    /** forceYamlEscape：强制加引号的 YAML 标量键。 */
    forceYamlEscapeKeys: string[];
    /** forceYamlEscape：强制使用的引号。 */
    forceYamlEscapeChar: "\"" | "'";
    /** formatYamlArray：未单独指定键时的数组样式。 */
    yamlArrayDefaultStyle: "preserve" | "single-line" | "multi-line";
    /** formatYamlArray：强制写成单行 `[a, b]` 的键。 */
    yamlArraySingleKeys: string[];
    /** formatYamlArray：强制写成多行 `- a` 的键。 */
    yamlArrayMultiKeys: string[];
    /** autoCorrectCommonMisspellings：自定义纠错行（错误=正确）。 */
    customMisspellings: string[];
    /** autoCorrectCommonMisspellings：额外纠错词表文件（工作空间内路径，读取其中的表格/键值纠错行）。 */
    autoCorrectExtraFiles: string[];
    /** blockquoteStyle：引用块 > 后是否留空格。 */
    blockquoteStyle: "space" | "no-space";
    /** strongStyle / emphasisStyle：标记样式；consistent 表示跟随全文首次出现。 */
    strongStyle: "consistent" | "asterisk" | "underscore";
    emphasisStyle: "consistent" | "asterisk" | "underscore";
    /** capitalizeHeadings：英文标题大小写风格（title / all-caps / first-letter）。 */
    capitalizeHeadingsStyle: "title" | "all-caps" | "first-letter";
    /** headingTrailingPunct：要去掉的标题末尾标点集合。 */
    headingTrailingPunctuation: string;
    /** orderedListRenumber：是否保留每段列表的起始编号。 */
    orderedListPreserveStart: boolean;
    /** quoteStyle：直引号 / 中文弯双引号 / 中文弯单引号 / 两者。 */
    quoteStyleMode: "straight" | "smart-double" | "smart-single" | "smart-both";
    /** yamlTimestamps：创建时间键、修改时间键与时间格式（YYYY MM DD HH mm ss）。 */
    yamlTimestampCreatedKey: string;
    yamlTimestampModifiedKey: string;
    yamlTimestampFormat: string;
    /** yaml-timestamp：文件内容更新后延迟自动更新 YAML 时间戳的档位（never 表示关闭）。 */
    yamlTimestampUpdateOnFileContentUpdated: YamlTimestampAutoUpdate;
    /** removeSpaceBeforeOrAfterCharacters：要去空格的字符集合。 */
    removeSpaceBeforeChars: string;
    removeSpaceAfterChars: string;
    /** yamlTitle：写入的 YAML 标题键名与标题来源模式。 */
    yamlTitleKey: string;
    yamlTitleMode: "first-h1-or-filename-if-h1-missing" | "filename" | "first-h1";
    /** yamlTitleAlias：保留既有 aliases 写法、新数组样式、文件名别名/辅助键/空键处理。 */
    yamlAliasPreserveStyle: boolean;
    yamlAliasArrayStyle: "single-line" | "multi-line";
    yamlAliasKeepFilenameMatch: boolean;
    yamlAliasUseHelperKey: boolean;
    yamlAliasHelperKey: string;
    yamlAliasRemoveIfEmpty: boolean;
    /** escapeYamlSpecialCharacters：尝试转义单行数组 [a, b] 的元素。 */
    escapeYamlSingleLineArrays: boolean;
    /** autoCorrectCommonMisspellings：忽略单词与跳过多大写字母单词。 */
    misspellIgnoreWords: string[];
    misspellSkipMultipleCapitals: boolean;
    /** noBareUrls：除 http(s) 外也包裹任意裸 scheme:// URI。 */
    noBareUris: boolean;
    /** moveInlineFieldsToYaml：整行/括号字段处理、已存在键处理与忽略键。 */
    inlineFieldsFullLineMode: "move-remove" | "leave";
    inlineFieldsBracketedMode: "leave" | "move-keep-text" | "move-keep-value" | "move-remove";
    inlineFieldsExistingKeys: "skip" | "merge" | "overwrite";
    inlineFieldsIgnoreKeys: string[];
    /** yamlTimestamps：转成 UTC 与分别开关创建/修改时间。 */
    yamlTimestampConvertUtc: boolean;
    yamlTimestampWriteCreated: boolean;
    yamlTimestampWriteModified: boolean;
    /** yamlTimestamps（参考 yaml-timestamp sourceOfTruth）：创建/修改时间的取值口径。 */
    yamlTimestampCreatedSourceOfTruth: "file-system" | "frontmatter";
    yamlTimestampModifiedSourceOfTruth: "file-system" | "user-or-linter-edits";
    /** compact-yaml.innerNewLines：是否删除 YAML 内部空行（false 时只压边界空行）。 */
    compactYamlInnerNewLines: boolean;
    /** insert-yaml-attributes.textToInsert：补齐 frontmatter 缺失属性时插入的 `key: value` 行。 */
    yamlInsertAttributes: string[];
    /** yaml-key-sort：优先置顶键顺序、其他键排序方式与优先键是否置顶。 */
    yamlSortPriorityKeys: string[];
    yamlSortOrderOtherKeys: "none" | "ascending" | "descending";
    yamlSortPriorityAtStart: boolean;
    /** moveTagsToYaml：正文标签保留方式与忽略标签列表。 */
    moveTagsHandleExisting: "nothing" | "remove-hashtag" | "remove-tag";
    moveTagsIgnore: string[];
}

export type LinterConfig = Record<LinterRuleId, boolean> & {
    customRules?: LinterCustomRule[];
    options?: LinterOptions;
};

export function defaultLinterOptions(): LinterOptions {
    return {
        yamlKeysToRemove: [],
        forceYamlEscapeKeys: [],
        forceYamlEscapeChar: "\"",
        yamlArrayDefaultStyle: "preserve",
        yamlArraySingleKeys: [],
        yamlArrayMultiKeys: [],
        customMisspellings: [],
        autoCorrectExtraFiles: [],
        blockquoteStyle: "space",
        strongStyle: "consistent",
        emphasisStyle: "consistent",
        capitalizeHeadingsStyle: "title",
        headingTrailingPunctuation: ".,;:!?，。；：！？、",
        orderedListPreserveStart: false,
        quoteStyleMode: "straight",
        yamlTimestampCreatedKey: "date created",
        yamlTimestampModifiedKey: "date modified",
        yamlTimestampFormat: "YYYY-MM-DDTHH:mm:ss",
        yamlTimestampUpdateOnFileContentUpdated: "never",
        removeSpaceBeforeChars: "",
        removeSpaceAfterChars: "",
        yamlTitleKey: "title",
        yamlTitleMode: "first-h1-or-filename-if-h1-missing",
        yamlAliasPreserveStyle: true,
        yamlAliasArrayStyle: "multi-line",
        yamlAliasKeepFilenameMatch: false,
        yamlAliasUseHelperKey: true,
        yamlAliasHelperKey: "linter-yaml-title-alias",
        yamlAliasRemoveIfEmpty: true,
        escapeYamlSingleLineArrays: false,
        misspellIgnoreWords: [],
        misspellSkipMultipleCapitals: false,
        noBareUris: false,
        inlineFieldsFullLineMode: "move-remove",
        inlineFieldsBracketedMode: "leave",
        inlineFieldsExistingKeys: "skip",
        inlineFieldsIgnoreKeys: [],
        yamlTimestampConvertUtc: false,
        yamlTimestampWriteCreated: true,
        yamlTimestampWriteModified: true,
        yamlTimestampCreatedSourceOfTruth: "file-system",
        yamlTimestampModifiedSourceOfTruth: "file-system",
        compactYamlInnerNewLines: false,
        yamlInsertAttributes: ["aliases: []", "tags: []"],
        yamlSortPriorityKeys: [],
        yamlSortOrderOtherKeys: "ascending",
        yamlSortPriorityAtStart: true,
        moveTagsHandleExisting: "nothing",
        moveTagsIgnore: [],
    };
}

function normalizeStringList(raw: unknown): string[] {
    const arr = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(/[\n,，]+/) : [];
    const out: string[] = [];
    const seen = new Set<string>();
    for (const item of arr) {
        const value = String(item ?? "").trim();
        if (!value || seen.has(value)) continue;
        seen.add(value);
        out.push(value);
    }
    return out;
}

function normalizeTimestampKey(raw: unknown, fallback: string): string {
    const s = String(raw ?? "").trim().replace(/[:#\r\n]/g, "").slice(0, 80).trim();
    return s || fallback;
}

function normalizeTimestampFormat(raw: unknown, fallback: string): string {
    const s = String(raw ?? "").trim().slice(0, 80);
    return /YYYY|YY|MM|DD|HH|mm|ss/.test(s) ? s : fallback;
}

export type YamlTimestampAutoUpdate = "never" | "after 5 seconds" | "after 10 seconds" | "after 15 seconds" | "after 30 seconds" | "after 1 minute";

export const YAML_TIMESTAMP_AUTO_UPDATE_VALUES: YamlTimestampAutoUpdate[] = [
    "never",
    "after 5 seconds",
    "after 10 seconds",
    "after 15 seconds",
    "after 30 seconds",
    "after 1 minute",
];

export function normalizeYamlTimestampAutoUpdate(raw: unknown): YamlTimestampAutoUpdate {
    const value = String(raw ?? "").trim().toLowerCase();
    if (!value || value === "never" || value === "off" || value === "false") return "never";
    const match = /^(?:after\s*)?(\d+)\s*(second|seconds|minute|minutes|s|m)$/.exec(value);
    if (match) {
        const amount = Number(match[1]);
        const unit = match[2].startsWith("m") ? "minute" : "second";
        const seconds = unit === "minute" ? amount * 60 : amount;
        if (seconds === 5) return "after 5 seconds";
        if (seconds === 10) return "after 10 seconds";
        if (seconds === 15) return "after 15 seconds";
        if (seconds === 30) return "after 30 seconds";
        if (seconds === 60) return "after 1 minute";
    }
    const exact = YAML_TIMESTAMP_AUTO_UPDATE_VALUES.find(v => v === value);
    return exact || "never";
}

export function yamlTimestampAutoUpdateDelayMs(raw: unknown): number {
    switch (normalizeYamlTimestampAutoUpdate(raw)) {
        case "after 5 seconds": return 5000;
        case "after 10 seconds": return 10000;
        case "after 15 seconds": return 15000;
        case "after 30 seconds": return 30000;
        case "after 1 minute": return 60000;
        default: return 0;
    }
}

export function normalizeLinterExtraFilePath(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (/^https?:\/\//i.test(text)) {
        if (/\s/.test(text) || text.length > 2048) return "";
        try {
            const url = new URL(text);
            return url.protocol === "http:" || url.protocol === "https:" ? url.href : "";
        } catch {
            return "";
        }
    }
    let path = text.replace(/\\/g, "/").slice(0, 512);
    if (!path || /\r|\n/.test(path)) return "";
    if (/^data\//i.test(path)) path = "/" + path;
    return path;
}

/** 从额外词表文件内容提取可交给 parseCustomMisspellings 的纠错行（Markdown 两列表格或 错误=正确）。 */
export function extractExtraMisspellingLines(text: string): string[] {
    const headerWords = new Set(["wrong", "misspelling", "misspelled", "incorrect", "from", "word", "错误", "原词"]);
    const out: string[] = [];
    for (const raw of String(text ?? "").split(/\r?\n/)) {
        const line = raw.trim();
        if (!line) continue;
        if (line.startsWith("|") && line.endsWith("|")) {
            const cells = line.slice(1, -1).split("|").map(c => c.trim());
            if (cells.length !== 2) continue;
            if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
            if (headerWords.has(cells[0].toLowerCase())) continue;
            if (!cells[0] || !cells[1]) continue;
            out.push(`| ${cells[0]} | ${cells[1]} |`);
        } else if (/^(.+?)\s*(?:=>|->|=)\s*(.+)$/.test(line)) {
            out.push(line);
        }
    }
    return out;
}

async function defaultExtraWordListUrlReader(url: string): Promise<string> {
    const resp = await fetch(url, {credentials: "omit"});
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const text = await resp.text();
    if (text.length > 2_000_000) throw new Error("词表过大（超过 2 MB）");
    return text;
}

export async function loadExtraMisspellings(
    files: string[],
    reader: (path: string) => Promise<string>,
    urlReader: (url: string) => Promise<string> = defaultExtraWordListUrlReader,
): Promise<{lines: string[]; loaded: string[]; failed: {path: string; error: string}[]}> {
    const lines: string[] = [];
    const loaded: string[] = [];
    const failed: {path: string; error: string}[] = [];
    const seen = new Set<string>();
    for (const raw of files || []) {
        const path = normalizeLinterExtraFilePath(raw);
        if (!path || seen.has(path)) continue;
        seen.add(path);
        try {
            const content = /^https?:\/\//i.test(path) ? await urlReader(path) : await reader(path);
            lines.push(...extractExtraMisspellingLines(content));
            loaded.push(path);
        } catch (e) {
            failed.push({path, error: (e as Error)?.message || String(e)});
        }
    }
    return {lines, loaded, failed};
}

/** 用额外文件中的纠错行补充副本配置（不修改原 cfg），供预览/格式化使用。 */
export function withExtraMisspellingLines(cfg: LinterConfig, lines: string[]): LinterConfig {
    const next = normalizeLinterConfig(cfg);
    if (lines.length && next.options) {
        next.options.customMisspellings = [...next.options.customMisspellings, ...lines];
    }
    return next;
}

/** 只启用 yamlTimestamps 的配置副本；保存后自动更新时间戳使用。 */
export function buildYamlTimestampOnlyConfig(cfgIn: Partial<LinterConfig> | null | undefined): LinterConfig {
    const next = normalizeLinterConfig(cfgIn);
    for (const rule of LINTER_RULES) next[rule.id] = rule.id === "yamlTimestamps";
    next.customRules = [];
    return next;
}

/** 保存内容后更新 YAML 时间戳（视为 Linter/用户编辑，modified 来源为 user-or-linter-edits 时会刷新）。 */
export function updateYamlTimestampsForSavedText(
    text: string,
    cfgIn: Partial<LinterConfig> | null | undefined,
    opts?: {now?: Date; fileCreatedTime?: Date; fileModifiedTime?: Date},
): LinterResult {
    const cfg = buildYamlTimestampOnlyConfig(cfgIn);
    return lintMarkdown(text, cfg, {
        now: opts?.now,
        fileCreatedTime: opts?.fileCreatedTime,
        fileModifiedTime: opts?.fileModifiedTime,
        alreadyModified: true,
    });
}

function normalizeCharSet(raw: unknown): string {
    return String(raw ?? "").replace(/\s+/g, "").slice(0, 128);
}

function normalizeYamlKeyName(raw: unknown, fallback: string): string {
    const s = String(raw ?? "").trim().replace(/[:#\r\n]/g, "").slice(0, 80).trim();
    return s || fallback;
}

export function normalizeLinterOptions(raw: any): LinterOptions {
    const opt = defaultLinterOptions();
    if (!raw || typeof raw !== "object") return opt;
    opt.yamlKeysToRemove = normalizeStringList(raw.yamlKeysToRemove);
    opt.forceYamlEscapeKeys = normalizeStringList(raw.forceYamlEscapeKeys);
    opt.forceYamlEscapeChar = raw.forceYamlEscapeChar === "'" ? "'" : "\"";
    opt.yamlArrayDefaultStyle = ["single-line", "multi-line"].includes(raw.yamlArrayDefaultStyle) ? raw.yamlArrayDefaultStyle : "preserve";
    opt.yamlArraySingleKeys = normalizeStringList(raw.yamlArraySingleKeys);
    opt.yamlArrayMultiKeys = normalizeStringList(raw.yamlArrayMultiKeys);
    opt.customMisspellings = normalizeStringList(raw.customMisspellings);
    opt.autoCorrectExtraFiles = normalizeStringList(raw.autoCorrectExtraFiles)
        .map(normalizeLinterExtraFilePath)
        .filter((p, i, arr) => !!p && arr.indexOf(p) === i)
        .slice(0, 20);
    opt.blockquoteStyle = raw.blockquoteStyle === "no-space" ? "no-space" : "space";
    opt.strongStyle = ["asterisk", "underscore"].includes(raw.strongStyle) ? raw.strongStyle : "consistent";
    opt.emphasisStyle = ["asterisk", "underscore"].includes(raw.emphasisStyle) ? raw.emphasisStyle : "consistent";
    opt.capitalizeHeadingsStyle = ["all-caps", "first-letter"].includes(raw.capitalizeHeadingsStyle) ? raw.capitalizeHeadingsStyle : "title";
    opt.headingTrailingPunctuation = typeof raw.headingTrailingPunctuation === "string"
        ? raw.headingTrailingPunctuation.replace(/[\r\n]/g, "").slice(0, 64)
        : opt.headingTrailingPunctuation;
    opt.orderedListPreserveStart = raw.orderedListPreserveStart === true;
    opt.quoteStyleMode = ["smart-double", "smart-single", "smart-both"].includes(raw.quoteStyleMode) ? raw.quoteStyleMode : "straight";
    opt.yamlTimestampCreatedKey = normalizeTimestampKey(raw.yamlTimestampCreatedKey, opt.yamlTimestampCreatedKey);
    opt.yamlTimestampModifiedKey = normalizeTimestampKey(raw.yamlTimestampModifiedKey, opt.yamlTimestampModifiedKey);
    opt.yamlTimestampFormat = normalizeTimestampFormat(raw.yamlTimestampFormat, opt.yamlTimestampFormat);
    opt.yamlTimestampUpdateOnFileContentUpdated = normalizeYamlTimestampAutoUpdate(raw.yamlTimestampUpdateOnFileContentUpdated);
    opt.removeSpaceBeforeChars = normalizeCharSet(raw.removeSpaceBeforeChars);
    opt.removeSpaceAfterChars = normalizeCharSet(raw.removeSpaceAfterChars);
    opt.yamlTitleKey = normalizeYamlKeyName(raw.yamlTitleKey, opt.yamlTitleKey);
    opt.yamlTitleMode = ["filename", "first-h1"].includes(raw.yamlTitleMode) ? raw.yamlTitleMode : "first-h1-or-filename-if-h1-missing";
    opt.yamlAliasPreserveStyle = raw.yamlAliasPreserveStyle !== false;
    opt.yamlAliasArrayStyle = raw.yamlAliasArrayStyle === "single-line" ? "single-line" : "multi-line";
    opt.yamlAliasKeepFilenameMatch = raw.yamlAliasKeepFilenameMatch === true;
    opt.yamlAliasUseHelperKey = raw.yamlAliasUseHelperKey !== false;
    opt.yamlAliasHelperKey = normalizeYamlKeyName(raw.yamlAliasHelperKey, opt.yamlAliasHelperKey);
    opt.yamlAliasRemoveIfEmpty = raw.yamlAliasRemoveIfEmpty !== false;
    opt.escapeYamlSingleLineArrays = raw.escapeYamlSingleLineArrays === true;
    opt.misspellIgnoreWords = normalizeStringList(raw.misspellIgnoreWords).map(w => w.toLowerCase());
    opt.misspellSkipMultipleCapitals = raw.misspellSkipMultipleCapitals === true;
    opt.noBareUris = raw.noBareUris === true;
    opt.inlineFieldsFullLineMode = raw.inlineFieldsFullLineMode === "leave" ? "leave" : "move-remove";
    opt.inlineFieldsBracketedMode = ["leave", "move-keep-text", "move-keep-value", "move-remove"].includes(raw.inlineFieldsBracketedMode)
        ? raw.inlineFieldsBracketedMode
        : "leave";
    opt.inlineFieldsExistingKeys = ["merge", "overwrite"].includes(raw.inlineFieldsExistingKeys) ? raw.inlineFieldsExistingKeys : "skip";
    opt.inlineFieldsIgnoreKeys = normalizeStringList(raw.inlineFieldsIgnoreKeys);
    opt.yamlTimestampConvertUtc = raw.yamlTimestampConvertUtc === true;
    opt.yamlTimestampWriteCreated = raw.yamlTimestampWriteCreated !== false;
    opt.yamlTimestampWriteModified = raw.yamlTimestampWriteModified !== false;
    opt.yamlTimestampCreatedSourceOfTruth = raw.yamlTimestampCreatedSourceOfTruth === "frontmatter" ? "frontmatter" : "file-system";
    opt.yamlTimestampModifiedSourceOfTruth = raw.yamlTimestampModifiedSourceOfTruth === "user-or-linter-edits"
        ? "user-or-linter-edits"
        : "file-system";
    opt.compactYamlInnerNewLines = raw.compactYamlInnerNewLines === true;
    if (raw.yamlInsertAttributes !== undefined) {
        const rawAttrs = Array.isArray(raw.yamlInsertAttributes)
            ? raw.yamlInsertAttributes
            : typeof raw.yamlInsertAttributes === "string"
                ? raw.yamlInsertAttributes.split(/\r?\n/)
                : [];
        opt.yamlInsertAttributes = rawAttrs
            .map((line: unknown) => String(line ?? "").trim())
            .filter((line: string) => !!line)
            .map((line: string) => (line.includes(":") ? line : `${line}:`))
            .slice(0, 40);
    }
    opt.yamlSortPriorityKeys = normalizeStringList(raw.yamlSortPriorityKeys).map(k => k.replace(/:$/, "").trim()).filter(Boolean);
    opt.yamlSortOrderOtherKeys = ["none", "descending"].includes(raw.yamlSortOrderOtherKeys)
        ? raw.yamlSortOrderOtherKeys
        : "ascending";
    opt.yamlSortPriorityAtStart = raw.yamlSortPriorityAtStart !== false;
    opt.moveTagsHandleExisting = ["remove-hashtag", "remove-tag"].includes(raw.moveTagsHandleExisting)
        ? raw.moveTagsHandleExisting
        : "nothing";
    opt.moveTagsIgnore = normalizeStringList(raw.moveTagsIgnore).map(t => t.replace(/^#+/, ""));
    return opt;
}

const CUSTOM_FLAGS_RE = /^[gimsuy]*$/;

export function sanitizeCustomRuleFlags(raw: unknown): string {
    const text = String(raw ?? "").trim();
    if (CUSTOM_FLAGS_RE.test(text)) return Array.from(new Set(text.split(""))).join("");
    const kept = text.replace(/[^gimsuy]/g, "");
    return Array.from(new Set(kept.split(""))).join("");
}

export function sanitizeCustomRules(raw: unknown): LinterCustomRule[] {
    if (!Array.isArray(raw)) return [];
    const out: LinterCustomRule[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
        if (!item || typeof item !== "object") continue;
        const obj = item as Record<string, unknown>;
        const pattern = String(obj.pattern ?? "").trim();
        if (!pattern) continue;
        let id = String(obj.id ?? "").trim() || `custom-${out.length + 1}`;
        while (seen.has(id)) id = `${id}-x`;
        seen.add(id);
        out.push({
            id,
            name: String(obj.name ?? "").trim(),
            pattern,
            replacement: String(obj.replacement ?? ""),
            flags: sanitizeCustomRuleFlags(obj.flags),
            enabled: obj.enabled !== false,
            includeCode: obj.includeCode === true,
        });
    }
    return out;
}

export function defaultLinterConfig(): LinterConfig {
    const cfg = {customRules: [], options: defaultLinterOptions()} as unknown as LinterConfig;
    for (const rule of LINTER_RULES) cfg[rule.id] = rule.defaultOn;
    return cfg;
}

export function normalizeLinterConfig(raw: any): LinterConfig {
    const cfg = defaultLinterConfig();
    if (raw && typeof raw === "object") {
        for (const rule of LINTER_RULES) {
            if (typeof raw[rule.id] === "boolean") cfg[rule.id] = raw[rule.id];
        }
        cfg.customRules = sanitizeCustomRules(raw.customRules);
        cfg.options = normalizeLinterOptions(raw.options);
    }
    return cfg;
}

function replaceOutsideCodeFences(text: string, re: RegExp, replacement: string): string {
    const lines = text.split("\n");
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                continue;
            }
        }
        if (!fence) lines[i] = line.replace(re, replacement);
    }
    return lines.join("\n");
}

/** 依次应用启用的自定义正则替换规则；默认跳过围栏代码块，非法正则忽略。 */
export function applyCustomRules(text: string, rules: LinterCustomRule[] | undefined): string {
    let out = String(text ?? "");
    for (const rule of sanitizeCustomRules(rules)) {
        if (!rule.enabled) continue;
        let re: RegExp;
        try {
            const flags = sanitizeCustomRuleFlags(rule.flags);
            re = new RegExp(rule.pattern, flags.includes("g") ? flags : `${flags}g`);
        } catch {
            continue;
        }
        try {
            out = rule.includeCode ? out.replace(re, rule.replacement) : replaceOutsideCodeFences(out, re, rule.replacement);
        } catch {
            // 替换串非法时跳过该规则
        }
    }
    return out;
}

interface FenceState {
    char: string;
    len: number;
}

function fenceMarker(line: string): {indent: string; marker: string; rest: string; char: string; len: number} | null {
    const m = /^(\s{0,3})(`{3,}|~{3,})(.*)$/.exec(line);
    if (!m) return null;
    return {indent: m[1], marker: m[2], rest: m[3] || "", char: m[2][0], len: m[2].length};
}

function isClosingFence(line: string, state: FenceState): boolean {
    const m = fenceMarker(line);
    return !!m && m.char === state.char && m.len >= state.len && !m.rest.trim();
}

function mapOutsideFences(lines: string[], fn: (line: string, index: number) => string): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        out.push(fence ? line : fn(line, i));
    }
    return out;
}

/** 拆出 YAML frontmatter（包含首尾 --- 行）。 */
function splitFrontmatter(lines: string[]): {has: boolean; fm: string[]; body: string[]} {
    if (!lines.length || lines[0].trim() !== "---") return {has: false, fm: [], body: lines};
    for (let i = 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t === "---" || t === "...") {
            return {has: true, fm: lines.slice(0, i + 1), body: lines.slice(i + 1)};
        }
    }
    return {has: false, fm: [], body: lines};
}

interface FmBlock {
    key: string;
    lines: string[];
}

function parseFmParts(fmLines: string[]): {open: string; close: string; preamble: string[]; blocks: FmBlock[]} {
    const open = fmLines[0];
    const close = fmLines[fmLines.length - 1];
    const inner = fmLines.slice(1, -1);
    const preamble: string[] = [];
    const blocks: FmBlock[] = [];
    let cur: FmBlock | null = null;
    for (const raw of inner) {
        const top = /^([A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_ \u4e00-\u9fff.-]*?)\s*:/.exec(raw);
        if (top) {
            cur = {key: top[1], lines: [raw]};
            blocks.push(cur);
        } else if (cur) {
            cur.lines.push(raw);
        } else {
            preamble.push(raw);
        }
    }
    return {open, close, preamble, blocks};
}

function serializeFmParts(open: string, close: string, preamble: string[], blocks: FmBlock[]): string[] {
    return [open, ...preamble, ...blocks.flatMap(b => b.lines), close];
}

function unquoteYamlScalar(raw: string): string {
    const t = String(raw ?? "").trim();
    if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
        try {
            return JSON.parse(t);
        } catch {
            return t.slice(1, -1);
        }
    }
    if (t.length >= 2 && t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'");
    return t;
}

function quoteYamlScalar(value: string): string {
    const t = String(value ?? "").trim();
    if (!t) return '""';
    if (/^(?:true|false|null|~|yes|no)$/i.test(t)) return JSON.stringify(t);
    if (!/^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_ \u4e00-\u9fff./-]*$/.test(t)) return JSON.stringify(t);
    return t;
}

function splitYamlInlineItems(raw: string): string[] {
    const inner = raw.slice(1, -1);
    if (!inner.trim()) return [];
    const out: string[] = [];
    let cur = "";
    let quote = "";
    let depth = 0;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            cur += ch;
            if (ch === quote && (quote !== '"' || inner[i - 1] !== "\\")) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
        } else if (ch === "[") {
            depth++;
            cur += ch;
        } else if (ch === "]") {
            depth = Math.max(0, depth - 1);
            cur += ch;
        } else if (ch === "," && depth === 0) {
            out.push(unquoteYamlScalar(cur));
            cur = "";
        } else {
            cur += ch;
        }
    }
    if (cur.trim() || out.length) out.push(unquoteYamlScalar(cur));
    return out;
}

interface FmArrayValue {
    style: "inline" | "block" | "scalar" | "empty";
    items: string[];
}

function parseFmArrayBlock(lines: string[]): FmArrayValue {
    const first = lines[0] || "";
    const colon = first.indexOf(":");
    const raw = colon >= 0 ? first.slice(colon + 1).trim() : "";
    if (raw.startsWith("[") && raw.endsWith("]")) {
        return {style: "inline", items: splitYamlInlineItems(raw)};
    }
    if (raw) return {style: "scalar", items: [unquoteYamlScalar(raw)]};
    const items: string[] = [];
    for (const line of lines.slice(1)) {
        const m = /^\s*-\s*(.*)$/.exec(line);
        if (m) items.push(unquoteYamlScalar(m[1]));
    }
    if (!items.length) return {style: "empty", items: []};
    return {style: "block", items};
}

function serializeFmArrayBlock(key: string, style: string, items: string[]): string[] {
    if (style === "block") {
        return [key + ":", ...items.map(item => `  - ${quoteYamlScalar(item)}`)];
    }
    if (style === "scalar" && items.length === 1) return [`${key}: ${quoteYamlScalar(items[0])}`];
    return [`${key}: [${items.map(quoteYamlScalar).join(", ")}]`];
}

function replaceFmArrayBlock(lines: string[], style: string, items: string[]): string[] {
    const first = lines[0] || "";
    const colon = first.indexOf(":");
    const key = colon >= 0 ? first.slice(0, colon).trim() : first.trim();
    return serializeFmArrayBlock(key, style, items);
}

function mutateFmArray(
    fmLines: string[],
    keyCandidates: string[],
    mutate: (items: string[]) => string[],
    createItems?: string[],
): string[] {
    if (fmLines.length < 2) return fmLines;
    const parts = parseFmParts(fmLines);
    const wanted = new Set(keyCandidates.map(k => k.toLowerCase()));
    const idx = parts.blocks.findIndex(b => wanted.has(b.key.toLowerCase()));
    if (idx >= 0) {
        const block = parts.blocks[idx];
        const parsed = parseFmArrayBlock(block.lines);
        const next = mutate(parsed.items.slice());
        const same = next.length === parsed.items.length && next.every((item, i) => item === parsed.items[i]);
        if (same && parsed.style !== "empty" && !(parsed.style === "scalar" && next.length !== 1)) return fmLines;
        const style = parsed.style === "block" ? "block" : parsed.style === "scalar" && next.length > 1 ? "inline" : parsed.style;
        block.lines = replaceFmArrayBlock(block.lines, style === "empty" ? "inline" : style, next);
    } else if (createItems) {
        parts.blocks.push({key: keyCandidates[0], lines: serializeFmArrayBlock(keyCandidates[0], "inline", createItems)});
    }
    return serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks);
}

function applyFrontmatter(fmLines: string[], cfg: LinterConfig): string[] {
    if (fmLines.length < 2) return fmLines;
    const open = fmLines[0];
    const close = fmLines[fmLines.length - 1];
    let inner = fmLines.slice(1, -1);
    const opt = cfg.options || defaultLinterOptions();
    if (cfg.frontmatterCompact) {
        // 参考 compact-yaml：始终压缩 frontmatter 边界空行；内部空行仅在 innerNewLines=true 时删除。
        while (inner.length && inner[0].trim() === "") inner.shift();
        while (inner.length && inner[inner.length - 1].trim() === "") inner.pop();
    }

    const preamble: string[] = [];
    let blocks: FmBlock[] = [];
    let cur: FmBlock | null = null;

    for (const raw of inner) {
        if (cfg.frontmatterCompact && opt.compactYamlInnerNewLines && raw.trim() === "") continue;
        let line = raw;
        if (cfg.frontmatterCompact) line = line.replace(/[ \t]+$/, "");
        if (cfg.frontmatterSpacing) {
            const km = /^([ \t]*)([^\s:#][^:]*):(.*)$/.exec(line);
            if (km && !/^\s*#/.test(line)) {
                const val = km[3].trim();
                line = `${km[1]}${km[2].trim()}:${val ? ` ${val}` : ""}`;
            } else {
                line = line.replace(/[ \t]+$/, "");
            }
        }
        const top = /^([A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_ \u4e00-\u9fff.-]*?)\s*:/.exec(line);
        if (top) {
            cur = {key: top[1], lines: [line]};
            blocks.push(cur);
        } else if (cur) {
            cur.lines.push(line);
        } else {
            preamble.push(line);
        }
    }

    if (cfg.frontmatterDuplicate) {
        const lastIndex = new Map<string, number>();
        blocks.forEach((b, i) => lastIndex.set(b.key.toLowerCase(), i));
        blocks = blocks.filter((b, i) => lastIndex.get(b.key.toLowerCase()) === i);
    }
    if (cfg.removeYamlKeys) {
        const remove = new Set((opt.yamlKeysToRemove || []).map(k => k.replace(/:$/, "").trim().toLowerCase()));
        if (remove.size) blocks = blocks.filter(b => !remove.has(b.key.toLowerCase()));
    }
    if (cfg.frontmatterInsertAttributes) {
        const present = new Set(blocks.map(b => b.key.toLowerCase()));
        const hasKey = (lower: string) => {
            if (present.has(lower)) return true;
            if (lower === "aliases" || lower === "alias") return present.has("aliases") || present.has("alias");
            if (lower === "tags" || lower === "tag") return present.has("tags") || present.has("tag");
            return false;
        };
        const additions: FmBlock[] = [];
        for (const rawAttr of opt.yamlInsertAttributes || []) {
            const line = String(rawAttr || "").trim();
            if (!line || line.startsWith("#")) continue;
            const m = /^([^:#]+?)\s*:/.exec(line);
            if (!m) continue;
            const key = m[1].trim();
            const lower = key.toLowerCase();
            if (!key || hasKey(lower)) continue;
            additions.push({key, lines: [line.includes(":") ? line : `${key}:`]});
            present.add(lower);
        }
        if (additions.length) blocks = [...additions, ...blocks];
    }
    if (cfg.frontmatterTagsFormat) {
        for (const block of blocks) {
            if (!/^tags?$/i.test(block.key)) continue;
            block.lines = block.lines.map(line => line.replace(/#/g, ""));
        }
    }
    if (cfg.frontmatterSort) {
        const cmp = (a: FmBlock, b: FmBlock) => a.key.localeCompare(b.key, "en");
        const order = opt.yamlSortOrderOtherKeys;
        const priority = (opt.yamlSortPriorityKeys || []).map(k => k.replace(/:$/, "").trim().toLowerCase()).filter(Boolean);
        if (!priority.length) {
            if (order !== "none") blocks = blocks.slice().sort(order === "descending" ? (a, b) => cmp(b, a) : cmp);
        } else if (opt.yamlSortPriorityAtStart !== false) {
            const used = new Set<FmBlock>();
            const top: FmBlock[] = [];
            for (const key of priority) {
                const found = blocks.find(b => !used.has(b) && b.key.toLowerCase() === key);
                if (found) {
                    used.add(found);
                    top.push(found);
                }
            }
            let rest = blocks.filter(b => !used.has(b));
            if (order !== "none") rest = rest.slice().sort(order === "descending" ? (a, b) => cmp(b, a) : cmp);
            blocks = [...top, ...rest];
        } else {
            const prioritySet = new Set(priority);
            const priorityBlocks = blocks.filter(b => prioritySet.has(b.key.toLowerCase())).sort((a, b) => {
                return priority.indexOf(a.key.toLowerCase()) - priority.indexOf(b.key.toLowerCase());
            });
            let rest = blocks.filter(b => !prioritySet.has(b.key.toLowerCase()));
            if (order !== "none") rest = rest.slice().sort(order === "descending" ? (a, b) => cmp(b, a) : cmp);
            let pi = 0;
            let ri = 0;
            blocks = blocks.map(b => (prioritySet.has(b.key.toLowerCase()) ? priorityBlocks[pi++] : rest[ri++]));
        }
    }
    for (const block of blocks) {
        if (!(cfg.frontmatterArrayDedupe || cfg.frontmatterArraySort)) break;
        const parsed = parseFmArrayBlock(block.lines);
        if (parsed.style !== "inline" && parsed.style !== "block") continue;
        let items = parsed.items.slice();
        if (cfg.frontmatterArrayDedupe) {
            const seen = new Set<string>();
            items = items.filter(item => {
                const key = item;
                if (seen.has(key)) return false;
                seen.add(key);
                return true;
            });
        }
        if (cfg.frontmatterArraySort) {
            items = items.slice().sort((a, b) => a.localeCompare(b, "en", {sensitivity: "variant"}));
        }
        if (items.length !== parsed.items.length || items.some((item, i) => item !== parsed.items[i])) {
            block.lines = replaceFmArrayBlock(block.lines, parsed.style, items);
        }
    }
    if (cfg.formatYamlArray) {
        const opt = cfg.options || defaultLinterOptions();
        const single = new Set(opt.yamlArraySingleKeys.map(k => k.replace(/:$/, "").trim().toLowerCase()));
        const multi = new Set(opt.yamlArrayMultiKeys.map(k => k.replace(/:$/, "").trim().toLowerCase()));
        for (const block of blocks) {
            const parsed = parseFmArrayBlock(block.lines);
            if ((parsed.style !== "inline" && parsed.style !== "block") || !parsed.items.length) continue;
            const key = block.key.toLowerCase();
            let target = parsed.style;
            if (multi.has(key)) target = "block";
            else if (single.has(key)) target = "inline";
            else if (opt.yamlArrayDefaultStyle === "multi-line") target = "block";
            else if (opt.yamlArrayDefaultStyle === "single-line") target = "inline";
            if (target !== parsed.style) block.lines = serializeFmArrayBlock(block.key, target, parsed.items);
        }
    }
    return serializeFmParts(open, close, preamble, blocks);
}

/** forceYamlEscape：把配置键的标量值强制改成指定引号形式（跳过数组、块标量、嵌套与空值）。 */
function applyForceYamlEscape(fmLines: string[], opt: LinterOptions): string[] {
    const keys = new Set(opt.forceYamlEscapeKeys.map(k => k.replace(/:$/, "").trim().toLowerCase()));
    if (!keys.size || fmLines.length < 2) return fmLines;
    const parts = parseFmParts(fmLines);
    const quote = opt.forceYamlEscapeChar === "'" ? "'" : "\"";
    for (const block of parts.blocks) {
        if (!keys.has(block.key.toLowerCase())) continue;
        if (block.lines.length !== 1) continue;
        const first = block.lines[0];
        const colon = first.indexOf(":");
        if (colon < 0) continue;
        const raw = first.slice(colon + 1).trim();
        if (!raw || /^(\[|\{|[|>]|-\s|&|\*|!)/.test(raw)) continue;
        const value = unquoteYamlScalar(raw);
        if (value.includes("\n")) continue;
        const quoted = quote === "'" ? `'${value.replace(/'/g, "''")}'` : JSON.stringify(value);
        block.lines = [`${first.slice(0, colon)}: ${quoted}`];
    }
    return serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks);
}

function applyHeadingIncrement(lines: string[]): string[] {
    let prev = 0;
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})(#{1,6})(\s+)(.+)$/.exec(line);
        if (!m) return line;
        let level = m[2].length;
        if (prev > 0 && level > prev + 1) level = prev + 1;
        prev = level;
        return `${m[1]}${"#".repeat(level)}${m[3]}${m[4]}`;
    });
}

function applyHeadingStartLine(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => line.replace(/^[ \t]+(?=#{1,6}(?:[ \t]+|$))/, ""));
}

function applyHeadingBlank(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        const isHeading = !fence && /^\s{0,3}#{1,6}\s+/.test(line);
        if (!isHeading) {
            out.push(line);
            continue;
        }
        if (out.length && out[out.length - 1].trim() !== "") out.push("");
        out.push(line);
        if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
    }
    return out;
}

function applyTaskMarker(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s*(?:[-*+]|\d+[.)])\s+\[)([ xX])(\])([ \t]*)(.*)$/.exec(line);
        if (!m) return line;
        const state = m[2] === " " ? " " : "x";
        return `${m[1]}${state}${m[3]}${m[5] ? ` ${m[5]}` : ""}`;
    });
}

function splitTableCells(line: string): string[] {
    let s = line.trim();
    if (s.startsWith("|")) s = s.slice(1);
    if (s.endsWith("|") && !s.endsWith("\\|")) s = s.slice(0, -1);
    const cells: string[] = [];
    let cur = "";
    for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (ch === "|" && (i === 0 || s[i - 1] !== "\\")) {
            cells.push(cur.trim());
            cur = "";
        } else {
            cur += ch;
        }
    }
    cells.push(cur.trim());
    return cells;
}

function formatTableDelimiterCell(cell: string): string {
    const c = cell.trim();
    const m = /^(:?)(-+)(:?)$/.exec(c);
    if (!m) return c;
    return `${m[1]}${"-".repeat(Math.max(3, m[2].length))}${m[3]}`;
}

function isTableDelimiter(line: string): boolean {
    if (!line.includes("|") || !line.includes("-")) return false;
    const cells = splitTableCells(line);
    return cells.length >= 1 && cells.every(c => /^:?-+:?$/.test(c.trim()));
}

function applyTableFormat(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.includes("|") && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            let j = i;
            while (j < lines.length && lines[j].trim() !== "" && lines[j].includes("|")) {
                const cells = splitTableCells(lines[j]);
                const formatted = j === i + 1 ? cells.map(formatTableDelimiterCell) : cells;
                out.push(`| ${formatted.join(" | ")} |`);
                j++;
            }
            if (j < lines.length && lines[j].trim() !== "") out.push("");
            i = j - 1;
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyMathBlock(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let inMath = false;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        const trim = line.trim();
        if (inMath) {
            if (trim === "$$") {
                out.push("$$");
                inMath = false;
                if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            } else {
                out.push(line);
            }
            continue;
        }
        if (trim === "$$") {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            out.push("$$");
            inMath = true;
            continue;
        }
        if (trim.length > 4 && trim.startsWith("$$") && trim.endsWith("$$")) {
            const content = trim.slice(2, -2).trim();
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            out.push("$$");
            if (content) out.push(content);
            out.push("$$");
            if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyFootnoteFormat(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})\[\^([^\]]+)\]:[ \t]*(.*)$/.exec(line);
        if (!m) return line;
        const rest = m[3].trim();
        return `${m[1]}[^${m[2]}]:${rest ? ` ${rest}` : ""}`;
    });
}

function applyFootnoteOrder(lines: string[]): string[] {
    const defRe = /^\s{0,3}\[\^([^\]]+)\]:/;
    let firstDef = -1;
    let lastDef = -1;
    let hasNonDefTail = false;
    for (let i = 0; i < lines.length; i++) {
        if (defRe.test(lines[i])) {
            if (firstDef < 0) firstDef = i;
            lastDef = i;
        }
    }
    if (firstDef < 0) return lines;
    // 只处理集中在文末的脚注定义区；若定义之后还有正文则保持原样
    let tailStart = firstDef;
    for (let i = lastDef + 1; i < lines.length; i++) {
        if (lines[i].trim() !== "") hasNonDefTail = true;
    }
    if (hasNonDefTail) return lines;
    for (let i = firstDef - 1; i >= 0; i--) {
        const line = lines[i];
        if (line.trim() === "" || defRe.test(line)) {
            tailStart = i;
        } else if (/^(?: {2,}|\t)/.test(line)) {
            tailStart = i;
        } else {
            break;
        }
    }
    const before = lines.slice(0, tailStart);
    const seg = lines.slice(tailStart);
    const blocks: {id: string; lines: string[]}[] = [];
    let curBlock: {id: string; lines: string[]} | null = null;
    for (const line of seg) {
        const m = defRe.exec(line);
        if (m) {
            curBlock = {id: m[1], lines: [line]};
            blocks.push(curBlock);
        } else if (curBlock) {
            curBlock.lines.push(line);
        } else if (line.trim() !== "") {
            return lines;
        }
    }
    if (blocks.length < 2) return lines;
    const refOrder = new Map<string, number>();
    const bodyText = before.join("\n");
    const refRe = /\[\^([^\]]+)\](?!:)/g;
    let mm: RegExpExecArray | null;
    let idx = 0;
    while ((mm = refRe.exec(bodyText))) {
        if (!refOrder.has(mm[1])) refOrder.set(mm[1], idx++);
    }
    const ordered = blocks
        .map((b, i) => ({b, i, r: refOrder.has(b.id) ? refOrder.get(b.id)! : 1e9 + i}))
        .sort((a, b) => a.r - b.r)
        .map(x => x.b.lines.join("\n"));
    const needBlank = before.length > 0 && before[before.length - 1].trim() !== "";
    return [...before, ...(needBlank ? [""] : []), ...ordered.join("\n\n").split("\n")];
}

/** 按行处理，但把行内 `代码` 片段排除在回调之外。 */
function mapLineOutsideInlineCode(line: string, fn: (chunk: string) => string): string {
    if (!line.includes("`")) return fn(line);
    const parts = line.split(/(`+[^`]*`+)/g);
    return parts.map((part, i) => (i % 2 === 1 ? part : fn(part))).join("");
}

function escapeCharClass(chars: string): string {
    return Array.from(chars).map(ch => ch.replace(/[\\\]\[\-\^]/g, "\\$&")).join("");
}

function applyHeadingTrailingPunct(lines: string[], punctuation: string): string[] {
    const cls = escapeCharClass(punctuation);
    if (!cls) return lines;
    const re = new RegExp(`[${cls}]+$`, "u");
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})(#{1,6})(\s+)(.+?)([ \t]*#*[ \t]*)$/.exec(line);
        if (!m) return line;
        const hashes = m[5] || "";
        const closed = hashes.trim() !== "";
        const text = (closed ? m[4] : m[4]).replace(re, "").replace(/[ \t]+$/, "");
        if (!text.trim()) return line;
        return `${m[1]}${m[2]}${m[3]}${text}${closed ? hashes : ""}`;
    });
}

function applyBlockquoteSpace(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})((?:>[ \t]*)+)(.*)$/.exec(line);
        if (!m) return line;
        const depth = (m[2].match(/>/g) || []).length;
        if (depth < 1) return line;
        const rest = m[3].replace(/[ \t]+$/, "");
        if (!rest.trim()) return `${m[1]}${"> ".repeat(depth).trimEnd()}`;
        return `${m[1]}${Array(depth).fill(">").join(" ")} ${rest.trimStart()}`;
    });
}

function applyBlockquoteStyle(lines: string[], style: "space" | "no-space"): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})((?:>[ \t]*)+)(.*)$/.exec(line);
        if (!m) return line;
        const depth = (m[2].match(/>/g) || []).length;
        if (depth < 1) return line;
        const rest = m[3].trim();
        if (style === "no-space") return `${m[1]}${">".repeat(depth)}${rest}`;
        if (!rest) return `${m[1]}${"> ".repeat(depth).trimEnd()}`;
        return `${m[1]}${"> ".repeat(depth)}${rest}`;
    });
}

function isThematicBreakLine(line: string): boolean {
    return /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/.test(line);
}

function hasBlockquoteMarker(line: string): boolean {
    return /^\s{0,3}>/.test(line);
}

function applyBlockquoteBlank(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                i++;
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                i++;
                continue;
            }
        }
        if (!fence && hasBlockquoteMarker(line) && line.trim() !== "") {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            while (i < lines.length && lines[i].trim() !== "" && hasBlockquoteMarker(lines[i]) && !fenceMarker(lines[i])) {
                out.push(lines[i]);
                i++;
            }
            if (i < lines.length && lines[i].trim() !== "") out.push("");
            continue;
        }
        out.push(line);
        i++;
    }
    return out;
}

function applyUnorderedListStyle(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (isThematicBreakLine(line)) return line;
        const m = /^(\s*)([*+])([ \t]+)(.*)$/.exec(line);
        if (!m) return line;
        return `${m[1]}-${m[3]}${m[4]}`;
    });
}

function applyBulletGlyphNormalize(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^([ \t]*)([•§])([ \t]*)(.*)$/.exec(line);
        if (!m) return line;
        const rest = m[4].trimStart();
        return rest ? `${m[1]}- ${rest}` : `${m[1]}-`;
    });
}

function applyOrderedListDelimiter(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => line.replace(/^([ \t]*)(\d+)\)([ \t]+)/, "$1$2.$3"));
}

function applyListMarkerSpace(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (isThematicBreakLine(line)) return line;
        const m = /^(\s*)([-*+]|\d+[.)])([ \t]+)(.*)$/.exec(line);
        if (!m) return line;
        const rest = m[4].trimStart();
        if (!rest) return `${m[1]}${m[2]}`;
        return `${m[1]}${m[2]} ${rest}`;
    });
}

function applyRemoveConsecutiveListMarkers(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        let cur = line;
        for (let n = 0; n < 6; n++) {
            const m = /^(\s*)([-*+]|\d+[.)])([ \t]+)([-*+]|\d+[.)])([ \t]+)(.+)$/.exec(cur);
            if (!m) break;
            if (isThematicBreakLine(cur)) break;
            const secondIsCheckbox = /^\[[ xX]\]/.test(m[6]);
            if (secondIsCheckbox) break;
            cur = `${m[1]}${m[2]} ${m[6]}`;
        }
        return cur;
    });
}

function applyRemoveEmptyListMarkers(lines: string[]): string[] {
    const DROP = "\u0000SYFE_DROP_EMPTY_LIST\u0000";
    return mapOutsideFences(lines, (line) => (/^\s*(?:[-*+]|\d+[.)])\s*$/.test(line) ? DROP : line))
        .filter((line) => line !== DROP);
}

function applyRemoveListBlankLines(lines: string[]): string[] {
    const itemRe = /^\s*(?:[-*+]|\d+[.)])\s+\S/;
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.trim() === "") {
            let prev = out.length - 1;
            while (prev >= 0 && out[prev].trim() === "") prev--;
            let next = i + 1;
            while (next < lines.length && lines[next].trim() === "") next++;
            if (prev >= 0 && next < lines.length && itemRe.test(out[prev]) && itemRe.test(lines[next])) {
                continue;
            }
        }
        out.push(line);
    }
    return out;
}

function applyOrderedListRenumber(lines: string[], preserveStart: boolean): string[] {
    const counters = new Map<number, number>();
    return mapOutsideFences(lines, (line, index) => {
        if (line.trim() === "") return line;
        const m = /^(\s*)(\d+)([.)])([ \t]+)(.*)$/.exec(line);
        if (!m) {
            // 缩进续行不打断当前列表；顶格正文重置所有层级计数
            if (!/^(?: {2,}|\t)/.test(line)) counters.clear();
            return line;
        }
        const indent = m[1].replace(/\t/g, "    ").length;
        for (const key of Array.from(counters.keys())) {
            if (key > indent) counters.delete(key);
        }
        const prev = counters.get(indent);
        const next = prev === undefined ? (preserveStart ? Math.max(1, parseInt(m[2], 10) || 1) : 1) : prev + 1;
        counters.set(indent, next);
        return `${m[1]}${next}${m[3]}${m[4]}${m[5]}`;
    });
}

function applyLinkSpacing(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) =>
        chunk.replace(/(!?)\[([^\]\n]*)\]\(([^)\n]*)\)/g, (_all, bang: string, label: string, target: string) => {
            const trimmedLabel = label.trim();
            const trimmedTarget = target.trim();
            if (!trimmedLabel && !trimmedTarget) return `${bang}[]()`;
            return `${bang}[${trimmedLabel}](${trimmedTarget})`;
        }),
    ));
}

function wrapBareUrlsInChunk(chunk: string, includeBareUris = false): string {
    const hasAny = includeBareUris ? /[a-z][a-z0-9+.-]*:\/\//i.test(chunk) : /https?:\/\//i.test(chunk);
    if (!hasAny) return chunk;
    const stash: string[] = [];
    const stashPush = (s: string) => {
        const token = `\u0000SYFE_LINK_${stash.length}\u0000`;
        stash.push(s);
        return token;
    };
    let work = chunk
        .replace(/!?\[[^\]\n]*\]\([^)\n]*\)/g, m => stashPush(m))
        .replace(/<[a-z][a-z0-9+.-]*:\/\/[^>\s]+>/gi, m => stashPush(m));
    const uriRe = includeBareUris
        ? /[a-z][a-z0-9+.-]*:\/\/[^\s<>"'\u3000]+/gi
        : /https?:\/\/[^\s<>"'\u3000]+/gi;
    work = work.replace(uriRe, (raw) => {
        let url = raw;
        let tail = "";
        const trailing = /[.,;:!?，。；：！？、]+$/u.exec(url);
        if (trailing) {
            tail = trailing[0] + tail;
            url = url.slice(0, -trailing[0].length);
        }
        while (url.endsWith(")") && (url.match(/\(/g) || []).length < (url.match(/\)/g) || []).length) {
            tail = ")" + tail;
            url = url.slice(0, -1);
        }
        if (!url) return raw;
        return `<${url}>${tail}`;
    });
    return work.replace(/\u0000SYFE_LINK_(\d+)\u0000/g, (_m, i: string) => stash[Number(i)] ?? "");
}

function applyNoBareUrls(lines: string[], includeBareUris = false): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) => wrapBareUrlsInChunk(chunk, includeBareUris)));
}

function applyFootnoteAfterPunctuation(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (/^\s{0,3}\[\^[^\]]+\]:/.test(line)) return line;
        return mapLineOutsideInlineCode(line, (chunk) =>
            chunk.replace(/(\[\^[^\]]+\]) ?([,.;!:?，。；：！？])/g, "$2$1"),
        );
    });
}

function applyFootnoteBottom(lines: string[]): string[] {
    const defRe = /^\s{0,3}\[\^([^\]]+)\]:/;
    const body: string[] = [];
    const defs: string[] = [];
    let fence: FenceState | null = null;
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                body.push(line);
                i++;
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                body.push(line);
                i++;
                continue;
            }
        }
        if (fence) {
            body.push(line);
            i++;
            continue;
        }
        if (defRe.test(line)) {
            const block: string[] = [line];
            i++;
            while (i < lines.length) {
                const next = lines[i];
                if (defRe.test(next) || fenceMarker(next)) break;
                if (next.trim() === "") {
                    let look = i + 1;
                    while (look < lines.length && lines[look].trim() === "") look++;
                    if (look < lines.length && /^(?: {2,}|\t)/.test(lines[look]) && !defRe.test(lines[look])) {
                        block.push("");
                        i++;
                        continue;
                    }
                    break;
                }
                if (/^(?: {2,}|\t)/.test(next)) {
                    block.push(next);
                    i++;
                    continue;
                }
                break;
            }
            defs.push(block.join("\n"));
            continue;
        }
        body.push(line);
        i++;
    }
    if (!defs.length) return lines;
    while (body.length && body[body.length - 1].trim() === "") body.pop();
    return [...body, ...(body.length ? [""] : []), ...defs.join("\n\n").split("\n")];
}

function applyFootnoteReindex(lines: string[]): string[] {
    const defRe = /^\s{0,3}\[\^([^\]]+)\]:/;
    const refRe = /\[\^([^\]\n]+)\](?!:)/g;
    const defOrder: string[] = [];
    const defSet = new Set<string>();
    for (const line of lines) {
        const m = defRe.exec(line);
        if (m && !defSet.has(m[1])) {
            defSet.add(m[1]);
            defOrder.push(m[1]);
        }
    }
    if (!defOrder.length) return lines;
    const ordered: string[] = [];
    const seen = new Set<string>();
    for (const line of lines) {
        if (defRe.test(line)) continue;
        const cleaned = line.replace(/(`+[^`]*`+)/g, m => " ".repeat(m.length));
        refRe.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = refRe.exec(cleaned))) {
            const id = m[1];
            if (defSet.has(id) && !seen.has(id)) {
                seen.add(id);
                ordered.push(id);
            }
        }
    }
    for (const id of defOrder) {
        if (!seen.has(id)) {
            seen.add(id);
            ordered.push(id);
        }
    }
    const map = new Map<string, string>();
    ordered.forEach((id, idx) => map.set(id, String(idx + 1)));
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) =>
        chunk.replace(/\[\^([^\]\n]+)\]/g, (all, id: string) => {
            const n = map.get(id);
            return n ? `[^${n}]` : all;
        }),
    ));
}

function applyCjkLatinSpacing(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) => {
        if (!/[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/.test(chunk)) return chunk;
        const parts = chunk.split(/(https?:\/\/[^\s<>"']+)/gi);
        return parts.map((part, i) => {
            if (i % 2 === 1) return part;
            return part
                .replace(/([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])([A-Za-z0-9])/g, "$1 $2")
                .replace(/([A-Za-z0-9])([\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af])/g, "$1 $2");
        }).join("");
    }));
}

function hasH1OutsideFences(lines: string[]): boolean {
    let fence: FenceState | null = null;
    for (const line of lines) {
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                continue;
            }
        }
        if (!fence && /^\s{0,3}#\s+\S/.test(line)) return true;
    }
    return false;
}

function applyFileNameHeading(body: string[], fileName: string | undefined): string[] {
    const name = String(fileName || "").trim().replace(/\.md$/i, "").trim();
    if (!name || hasH1OutsideFences(body)) return body;
    return [`# ${name}`, "", ...body];
}

function findFirstHeadingText(lines: string[]): string {
    let fence: FenceState | null = null;
    for (const line of lines) {
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                continue;
            }
        }
        if (fence) continue;
        const m = /^\s{0,3}#\s+(.+?)\s*#*\s*$/.exec(line);
        if (m && m[1].trim()) return m[1].trim().replace(/[ \t]+#+[ \t]*$/, "").trim();
    }
    return "";
}

function fmBlockScalarValue(block: FmBlock | undefined): string {
    if (!block) return "";
    const first = block.lines[0] || "";
    const colon = first.indexOf(":");
    return colon >= 0 ? unquoteYamlScalar(first.slice(colon + 1).trim()) : "";
}

function applyYamlTitleAlias(
    fmLines: string[],
    has: boolean,
    body: string[],
    fileName: string | undefined,
    opt: LinterOptions,
): {fmLines: string[]; has: boolean} {
    const fallback = String(fileName || "").trim().replace(/\.md$/i, "").trim();
    const h1 = findFirstHeadingText(body);
    const title = h1 || fallback;
    if (!title) return {fmLines, has};
    const helperKey = opt.yamlAliasHelperKey || "linter-yaml-title-alias";
    const titleMatchesFilename = !!fallback && title === fallback;
    const removeFilenameAlias = !opt.yamlAliasKeepFilenameMatch && !!fallback;
    const shouldAddTitle = !(titleMatchesFilename && removeFilenameAlias);
    const targetStyle = opt.yamlAliasArrayStyle === "multi-line" ? "block" : "inline";
    if (!has) {
        if (!shouldAddTitle) return {fmLines, has};
        const next = ["---", ...serializeFmArrayBlock("aliases", targetStyle, [title])];
        if (opt.yamlAliasUseHelperKey) next.push(`${helperKey}: ${quoteYamlScalar(title)}`);
        next.push("---");
        return {has: true, fmLines: next};
    }
    const parts = parseFmParts(fmLines);
    const aliasBlock = parts.blocks.find(b => /^(aliases|alias)$/i.test(b.key));
    const parsed = aliasBlock ? parseFmArrayBlock(aliasBlock.lines) : null;
    let items = parsed ? parsed.items.slice() : [];
    if (removeFilenameAlias) items = items.filter(item => item !== fallback);
    const helperBlock = parts.blocks.find(b => b.key.toLowerCase() === helperKey.toLowerCase());
    const oldTitle = opt.yamlAliasUseHelperKey ? fmBlockScalarValue(helperBlock) : "";
    if (shouldAddTitle) {
        if (oldTitle && oldTitle !== title && items.includes(oldTitle)) {
            items = items.map(item => (item === oldTitle ? title : item));
        } else if (!items.includes(title)) {
            items.push(title);
        }
    }
    items = Array.from(new Set(items));
    if (!aliasBlock) {
        if (items.length) {
            parts.blocks.push({key: "aliases", lines: serializeFmArrayBlock("aliases", targetStyle, items)});
        }
    } else if (!items.length) {
        if (opt.yamlAliasRemoveIfEmpty) {
            parts.blocks = parts.blocks.filter(b => b !== aliasBlock);
        } else {
            aliasBlock.lines = [`${aliasBlock.key}: []`];
        }
    } else {
        const keepBlock = parsed?.style === "block";
        const style = opt.yamlAliasPreserveStyle && parsed && parsed.style !== "empty"
            ? (keepBlock ? "block" : "inline")
            : targetStyle;
        aliasBlock.lines = serializeFmArrayBlock(aliasBlock.key, style, items);
    }
    const existingHelper = parts.blocks.find(b => b.key.toLowerCase() === helperKey.toLowerCase());
    if (opt.yamlAliasUseHelperKey && shouldAddTitle) {
        const line = `${helperKey}: ${quoteYamlScalar(title)}`;
        if (existingHelper) existingHelper.lines = [line];
        else parts.blocks.push({key: helperKey, lines: [line]});
    } else {
        parts.blocks = parts.blocks.filter(b => b.key.toLowerCase() !== helperKey.toLowerCase());
    }
    if (!parts.blocks.length && !parts.preamble.length) return {fmLines: [], has: false};
    return {has, fmLines: serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks)};
}

function extractBodyTags(body: string[], opt: LinterOptions): {tags: string[]; body: string[]} {
    const tags: string[] = [];
    const out: string[] = [];
    const ignore = new Set(opt.moveTagsIgnore.map(t => t.replace(/^#+/, "")));
    const handleMode = opt.moveTagsHandleExisting || "nothing";
    let fence: FenceState | null = null;
    for (const originalLine of body) {
        const fm = fenceMarker(originalLine);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(originalLine);
                continue;
            }
            if (isClosingFence(originalLine, fence)) {
                fence = null;
                out.push(originalLine);
                continue;
            }
        }
        if (fence) {
            out.push(originalLine);
            continue;
        }
        let line = originalLine;
        const stash: string[] = [];
        const protect = (pattern: RegExp) => {
            line = line.replace(pattern, (m) => {
                const token = `\u0000SYFE_TAG_${stash.length}\u0000`;
                stash.push(m);
                return token;
            });
        };
        protect(/`+[^`]*`+/g);
        protect(/!?\[\[[^\]]*\]\]/g);
        protect(/!?\[[^\]]*\]\([^)]*\)/g);
        protect(/https?:\/\/[^\s]+/gi);
        protect(/<[^>]+>/g);
        const tagRe = /(^|[\s(\[{"'，。；：！？、])#([\p{L}\p{N}_][\p{L}\p{N}_/-]*)/gu;
        let changed = false;
        line = line.replace(tagRe, (all, lead: string, rawTag: string) => {
            if (!/[\p{L}_]/u.test(rawTag)) return all;
            const tag = rawTag.replace(/\/+$/, "");
            if (!tag || ignore.has(tag)) return all;
            if (!tags.includes(tag)) tags.push(tag);
            if (handleMode === "nothing") return all;
            changed = true;
            if (handleMode === "remove-hashtag") return lead + rawTag;
            return lead;
        });
        const tokenRe = /\u0000SYFE_TAG_(\d+)\u0000/g;
        for (let pass = 0; pass <= stash.length && line.includes("\u0000SYFE_TAG_"); pass++) {
            line = line.replace(tokenRe, (_m, i: string) => stash[Number(i)] ?? "");
        }
        if (changed) {
            line = line.replace(/[ \t]{2,}/g, " ").replace(/[ \t]+$/g, "").replace(/\s+([,.;:!?，。；：！？])/g, "$1");
            if (!line.trim() || /^\s*(?:[-*+]|\d+[.)]|>+)\s*$/.test(line)) continue;
        }
        out.push(line);
    }
    return {tags, body: out};
}

function applyMoveTagsToYaml(
    fmLines: string[],
    has: boolean,
    body: string[],
    opt: LinterOptions,
): {fmLines: string[]; has: boolean; body: string[]} {
    const extracted = extractBodyTags(body, opt);
    if (!extracted.tags.length) return {fmLines, has, body};
    if (!has) {
        return {
            has: true,
            fmLines: ["---", ...serializeFmArrayBlock("tags", "inline", extracted.tags), "---"],
            body: extracted.body,
        };
    }
    const next = mutateFmArray(fmLines, ["tags", "tag"], (items) => {
        const merged = items.slice();
        for (const tag of extracted.tags) if (!merged.includes(tag)) merged.push(tag);
        return merged;
    }, extracted.tags);
    return {has, fmLines: next, body: extracted.body};
}

function applyEmphasisSpacing(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (!line.includes("*") && !line.includes("_") && !line.includes("~")) return line;
        const parts = line.split(/(`+[^`]*`+)/g);
        return parts.map((part, i) => {
            if (i % 2 === 1) return part;
            return part
                .replace(/__([^_\n]+?)__/g, "**$1**")
                .replace(/\*\*[ \t]+([^*\n]+?)[ \t]+\*\*/g, "**$1**")
                .replace(/\*\*[ \t]+([^*\n]+?)\*\*/g, "**$1**")
                .replace(/\*\*([^*\n]+?)[ \t]+\*\*/g, "**$1**")
                .replace(/~~[ \t]+([^~\n]+?)[ \t]+~~/g, "~~$1~~")
                .replace(/~~[ \t]+([^~\n]+?)~~/g, "~~$1~~")
                .replace(/~~([^~\n]+?)[ \t]+~~/g, "~~$1~~");
        }).join("");
    });
}

function mapOutsideProtectedInline(line: string, fn: (chunk: string) => string): string {
    return mapLineOutsideInlineCode(line, (chunk) => {
        const stash: string[] = [];
        let work = chunk.replace(/!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[^\s]+|<https?:\/\/[^>\s]+>|\$\$[^$\n]*\$\$|\$[^$\n]+\$/gi, (m) => {
            const token = `\u0000SYFE_E_${stash.length}\u0000`;
            stash.push(m);
            return token;
        });
        work = fn(work);
        return work.replace(/\u0000SYFE_E_(\d+)\u0000/g, (_m, i: string) => stash[Number(i)] ?? "");
    });
}

function detectEmphasisMarker(lines: string[], kind: "strong" | "emphasis"): "asterisk" | "underscore" | null {
    let found: "asterisk" | "underscore" | null = null;
    mapOutsideFences(lines, (line) => {
        if (found) return line;
        mapOutsideProtectedInline(line, (chunk) => {
            if (found) return chunk;
            if (kind === "strong") {
                const m = /(\*\*|__)(?=\S)([^\n]*?\S)\1/.exec(chunk);
                if (m) found = m[1] === "**" ? "asterisk" : "underscore";
            } else if (!/^\s*[*+-]\s/.test(chunk)) {
                const star = /(^|[^*])\*(?!\*)(?=\S)([^*\n]*?\S)\*(?!\*)/.exec(chunk);
                const under = /(^|[^A-Za-z0-9_])_(?!_)(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9_])/.exec(chunk);
                if (star && under) found = (star.index ?? 0) <= (under.index ?? 0) ? "asterisk" : "underscore";
                else if (star) found = "asterisk";
                else if (under) found = "underscore";
            }
            return chunk;
        });
        return line;
    });
    return found;
}

function applyStrongStyle(lines: string[], style: "consistent" | "asterisk" | "underscore"): string[] {
    let mode = style;
    if (mode === "consistent") mode = detectEmphasisMarker(lines, "strong") || "asterisk";
    return mapOutsideFences(lines, (line) => {
        if (!line.includes("*") && !line.includes("_")) return line;
        return mapOutsideProtectedInline(line, (chunk) => {
            if (mode === "asterisk") {
                return chunk.replace(/(^|[^\\])__([^_\n]*?\S)__/g, (_m, pre: string, inner: string) => `${pre}**${inner}**`);
            }
            return chunk.replace(/(^|[^\\])\*\*([^*\n]*?\S)\*\*/g, (_m, pre: string, inner: string) => `${pre}__${inner}__`);
        });
    });
}

function applyEmphasisStyle(lines: string[], style: "consistent" | "asterisk" | "underscore"): string[] {
    let mode = style;
    if (mode === "consistent") mode = detectEmphasisMarker(lines, "emphasis") || "asterisk";
    return mapOutsideFences(lines, (line) => {
        if (!line.includes("*") && !line.includes("_")) return line;
        return mapOutsideProtectedInline(line, (chunk) => {
            const stash: string[] = [];
            let work = chunk.replace(/(\*\*|__)(?=\S)([^\n]*?\S)\1/g, (m) => {
                const token = `\u0000SYFE_S_${stash.length}\u0000`;
                stash.push(m);
                return token;
            });
            if (mode === "underscore") {
                work = work.replace(/(^|[^*])\*(?!\*)(?=\S)([^*\n]*?\S)\*(?!\*)/g, (_m, pre: string, inner: string) => `${pre}_${inner}_`);
            } else {
                work = work.replace(/(^|[^A-Za-z0-9_])_(?!_)(?=\S)([^_\n]*?\S)_(?![A-Za-z0-9_])/g, (_m, pre: string, inner: string) => `${pre}*${inner}*`);
            }
            return work.replace(/\u0000SYFE_S_(\d+)\u0000/g, (_m, i: string) => stash[Number(i)] ?? "");
        });
    });
}

function applyFenceFormat(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (!fence && fm) {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            const info = fm.rest.trim().replace(/^([^\s]+)/, m => m.toLowerCase());
            out.push(`${fm.indent}${fm.marker}${info ? ` ${info}` : ""}`);
            fence = {char: fm.char, len: fm.len};
            continue;
        }
        if (fence && fm && fm.char === fence.char && fm.len >= fence.len && !fm.rest.trim()) {
            out.push(`${fm.indent}${fm.marker}`);
            fence = null;
            if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyTrailingSpace(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => line.replace(/[ \t]+$/, m => (m === "  " ? "  " : "")));
}

function applyRemoveHyphenatedLineBreaks(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        let line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        while (/[A-Za-z0-9][-‐][ \t]*$/.test(line) && i + 1 < lines.length && /^[ \t]*[A-Za-z0-9]/.test(lines[i + 1]) && !fenceMarker(lines[i + 1])) {
            const next = lines[i + 1].replace(/^[ \t]+/, "");
            line = line.replace(/[-‐][ \t]*$/, "") + next;
            i++;
        }
        out.push(line);
    }
    return out;
}

function applyRemoveMultipleSpaces(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (hasBlockquoteMarker(line) || /^\s*\|/.test(line) || isTableDelimiter(line)) return line;
        return mapLineOutsideInlineCode(line, (chunk) => chunk.replace(/(\S)[ \t]{2,}(?=\S)/g, "$1 "));
    });
}

function applyAlignTableColumns(lines: string[]): string[] {
    const displayWidth = (s: string): number => {
        let w = 0;
        for (const ch of s) {
            if (/[\u0300-\u036F\u200B-\u200D\uFE00-\uFE0F]/.test(ch)) continue;
            if (/[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE10-\uFE19\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6]/.test(ch)) w += 2;
            else w += 1;
        }
        return w;
    };
    const padCell = (cell: string, width: number, align: "left" | "center" | "right"): string => {
        const pad = Math.max(0, width - displayWidth(cell));
        if (!pad) return cell;
        if (align === "right") return " ".repeat(pad) + cell;
        if (align === "center") {
            const left = Math.floor(pad / 2);
            return " ".repeat(left) + cell + " ".repeat(pad - left);
        }
        return cell + " ".repeat(pad);
    };
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.includes("|") && i + 1 < lines.length && isTableDelimiter(lines[i + 1])) {
            let j = i;
            const rawRows: string[] = [];
            while (j < lines.length && lines[j].trim() !== "" && lines[j].includes("|")) {
                rawRows.push(lines[j]);
                j++;
            }
            const parsed = rawRows.map(splitTableCells);
            const colCount = Math.max(1, ...parsed.map(r => r.length));
            const aligns: Array<"left" | "center" | "right"> = [];
            const leftColons: boolean[] = [];
            const rightColons: boolean[] = [];
            const delimCells = parsed[1] || [];
            for (let c = 0; c < colCount; c++) {
                const d = (delimCells[c] || "").trim();
                const lc = d.startsWith(":");
                const rc = d.endsWith(":");
                leftColons.push(lc);
                rightColons.push(rc);
                if (lc && rc) aligns.push("center");
                else if (rc) aligns.push("right");
                else aligns.push("left");
            }
            const widths = new Array(colCount).fill(1);
            parsed.forEach((row, rIdx) => {
                if (rIdx === 1) return;
                for (let c = 0; c < colCount; c++) widths[c] = Math.max(widths[c], displayWidth(row[c] || ""));
            });
            const finalWidths: number[] = [];
            const delimRendered: string[] = [];
            for (let c = 0; c < colCount; c++) {
                const colons = (leftColons[c] ? 1 : 0) + (rightColons[c] ? 1 : 0);
                const dashes = Math.max(3, widths[c] - colons);
                const d = `${leftColons[c] ? ":" : ""}${"-".repeat(dashes)}${rightColons[c] ? ":" : ""}`;
                delimRendered.push(d);
                finalWidths.push(Math.max(widths[c], displayWidth(d)));
            }
            parsed.forEach((row, rIdx) => {
                if (rIdx === 1) {
                    out.push(`| ${delimRendered.map((d, c) => padCell(d, finalWidths[c], "left")).join(" | ")} |`);
                    return;
                }
                const cells = Array.from({length: colCount}, (_v, c) => row[c] || "");
                out.push(`| ${cells.map((cell, c) => padCell(cell, finalWidths[c], aligns[c])).join(" | ")} |`);
            });
            i = j - 1;
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyRemovePunctuationSpaces(lines: string[]): string[] {
    const punct = "\\u3000-\\u303F\\uFF01-\\uFF5E\\u2013\\u2014";
    const before = new RegExp(`[ \\t]+([${punct}])`, "g");
    const after = new RegExp(`([${punct}])[ \\t]+`, "g");
    return mapOutsideFences(lines, (line) => {
        if (/^\s*\|/.test(line) || isTableDelimiter(line)) return line;
        return mapLineOutsideInlineCode(line, (chunk) => chunk
            .split(/(https?:\/\/[^\s]+)/gi)
            .map((part, i) => (i % 2 === 1 ? part : part.replace(before, "$1").replace(after, "$1")))
            .join(""));
    });
}

function applyRemoveSpaceBeforeOrAfterCharacters(lines: string[], beforeChars: string, afterChars: string): string[] {
    const beforeCls = escapeCharClass(beforeChars);
    const afterCls = escapeCharClass(afterChars);
    if (!beforeCls && !afterCls) return lines;
    const beforeRe = beforeCls ? new RegExp(`[ \\t]+([${beforeCls}])`, "g") : null;
    const afterRe = afterCls ? new RegExp(`([${afterCls}])[ \\t]+`, "g") : null;
    return mapOutsideFences(lines, (line) => {
        if (/^\s*\|/.test(line) || isTableDelimiter(line)) return line;
        return mapLineOutsideInlineCode(line, (chunk) => chunk
            .split(/(https?:\/\/[^\s]+)/gi)
            .map((part, i) => {
                if (i % 2 === 1) return part;
                let work = part;
                if (beforeRe) work = work.replace(beforeRe, "$1");
                if (afterRe) work = work.replace(afterRe, "$1");
                return work;
            })
            .join(""));
    });
}

function applyHorizontalRuleBlank(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (!fence && isThematicBreakLine(line)) {
            if (out.length && out[out.length - 1].trim() !== "") out.push("");
            out.push(line);
            if (i + 1 < lines.length && lines[i + 1].trim() !== "") out.push("");
            continue;
        }
        out.push(line);
    }
    return out;
}

function applyBlankLines(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let blank = false;
    for (const line of lines) {
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                blank = false;
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                blank = false;
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.trim() === "") {
            if (blank || out.length === 0) continue;
            blank = true;
            out.push("");
        } else {
            blank = false;
            out.push(line);
        }
    }
    while (out.length && out[out.length - 1].trim() === "") out.pop();
    return out;
}

function applyYamlTitle(
    fmLines: string[],
    has: boolean,
    body: string[],
    fileName: string | undefined,
    opt: LinterOptions,
): {fmLines: string[]; has: boolean} {
    const fallback = String(fileName || "").trim().replace(/\.md$/i, "").trim();
    const h1 = findFirstHeadingText(body);
    let title = "";
    if (opt.yamlTitleMode === "filename") title = fallback;
    else if (opt.yamlTitleMode === "first-h1") title = h1;
    else title = h1 || fallback;
    if (!title) return {fmLines, has};
    const key = opt.yamlTitleKey || "title";
    if (!has) return {has: true, fmLines: ["---", `${key}: ${quoteYamlScalar(title)}`, "---"]};
    const parts = parseFmParts(fmLines);
    const block = parts.blocks.find(b => b.key.toLowerCase() === key.toLowerCase());
    if (block) {
        block.lines = [`${key}: ${quoteYamlScalar(title)}`];
    } else {
        parts.blocks.push({key, lines: [`${key}: ${quoteYamlScalar(title)}`]});
    }
    return {has, fmLines: serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks)};
}

function splitYamlRawInlineItems(inner: string): string[] {
    const out: string[] = [];
    let cur = "";
    let quote = "";
    let depth = 0;
    for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (quote) {
            cur += ch;
            if (ch === quote && (quote !== '"' || inner[i - 1] !== "\\")) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
        } else if (ch === "[" || ch === "{") {
            depth++;
            cur += ch;
        } else if (ch === "]" || ch === "}") {
            depth = Math.max(0, depth - 1);
            cur += ch;
        } else if (ch === "," && depth === 0) {
            out.push(cur);
            cur = "";
        } else {
            cur += ch;
        }
    }
    out.push(cur);
    return out;
}

function escapeYamlArrayItem(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return trimmed;
    if (/^["']/.test(trimmed)) return trimmed;
    if (!/:\s|['"]/.test(trimmed)) return trimmed;
    return JSON.stringify(trimmed);
}

function applyEscapeYamlSpecialCharacters(fmLines: string[], tryEscapeSingleLineArrays: boolean): string[] {
    if (fmLines.length < 3) return fmLines;
    const parts = parseFmParts(fmLines);
    for (const block of parts.blocks) {
        const first = block.lines[0] || "";
        const colon = first.indexOf(":");
        if (colon < 0) continue;
        const key = first.slice(0, colon).trim();
        const raw = first.slice(colon + 1).trim();
        if (!raw) continue;
        if (raw.startsWith("[") && raw.endsWith("]") && raw.length >= 3) {
            if (!tryEscapeSingleLineArrays) continue;
            const rawItems = splitYamlRawInlineItems(raw.slice(1, -1));
            const escaped = rawItems.map(escapeYamlArrayItem);
            if (escaped.some((item, i) => item !== rawItems[i].trim())) {
                block.lines[0] = `${key}: [${escaped.join(", ")}]`;
            }
            continue;
        }
        if (/^["'|>[\]{},!&*#@`]/.test(raw)) continue;
        if (block.lines.slice(1).some(l => /^\s*-\s+/.test(l))) continue;
        if (!/:\s|['"]/.test(raw)) continue;
        block.lines[0] = `${key}: ${JSON.stringify(raw)}`;
    }
    return serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks);
}

function formatLocalTimestamp(date: Date, format = "YYYY-MM-DDTHH:mm:ss", utc = false): string {
    const pad = (n: number) => String(n).padStart(2, "0");
    const year = utc ? date.getUTCFullYear() : date.getFullYear();
    const tokens: Record<string, string> = {
        YYYY: String(year),
        YY: pad(Math.abs(year) % 100),
        MM: pad((utc ? date.getUTCMonth() : date.getMonth()) + 1),
        DD: pad(utc ? date.getUTCDate() : date.getDate()),
        HH: pad(utc ? date.getUTCHours() : date.getHours()),
        mm: pad(utc ? date.getUTCMinutes() : date.getMinutes()),
        ss: pad(utc ? date.getUTCSeconds() : date.getSeconds()),
    };
    return (format || "YYYY-MM-DDTHH:mm:ss").replace(/\[([^\]]*)\]|YYYY|YY|MM|DD|HH|mm|ss/g, (_m, literal: string | undefined) => (
        literal !== undefined ? literal : tokens[_m] ?? _m
    ));
}

function parseLocalTimestamp(value: string, format = "YYYY-MM-DDTHH:mm:ss", utc = false): Date | null {
    const fmt = format || "YYYY-MM-DDTHH:mm:ss";
    const trimmed = String(value ?? "").trim();
    if (!trimmed) return null;
    const order: string[] = [];
    let pattern = "^";
    let i = 0;
    while (i < fmt.length) {
        if (fmt[i] === "[") {
            const end = fmt.indexOf("]", i + 1);
            if (end >= 0) {
                pattern += fmt.slice(i + 1, end).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                i = end + 1;
                continue;
            }
        }
        let token = "";
        for (const candidate of ["YYYY", "YY", "MM", "DD", "HH", "mm", "ss"]) {
            if (fmt.startsWith(candidate, i)) {
                token = candidate;
                break;
            }
        }
        if (token) {
            order.push(token);
            pattern += token === "YYYY" ? "(\\d{4})" : "(\\d{1,2})";
            i += token.length;
        } else {
            pattern += fmt[i].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            i++;
        }
    }
    pattern += "$";
    const m = new RegExp(pattern).exec(trimmed);
    if (!m) return null;
    const parts: Record<string, number> = {};
    order.forEach((token, idx) => {
        parts[token] = Number(m[idx + 1]);
    });
    const yearRaw = parts.YYYY !== undefined ? parts.YYYY : parts.YY !== undefined ? (parts.YY >= 70 ? 1900 + parts.YY : 2000 + parts.YY) : 1970;
    const month = (parts.MM ?? 1) - 1;
    const day = parts.DD ?? 1;
    const hour = parts.HH ?? 0;
    const minute = parts.mm ?? 0;
    const second = parts.ss ?? 0;
    if (month < 0 || month > 11 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return null;
    const date = utc
        ? new Date(Date.UTC(yearRaw, month, day, hour, minute, second))
        : new Date(yearRaw, month, day, hour, minute, second);
    if (Number.isNaN(date.getTime())) return null;
    if (formatLocalTimestamp(date, fmt, utc) !== trimmed) return null;
    return date;
}

function applyYamlTimestamps(
    fmLines: string[],
    has: boolean,
    now: Date,
    opt: LinterOptions,
    extra?: {fileCreatedTime?: Date; fileModifiedTime?: Date; alreadyModified?: boolean},
): {fmLines: string[]; has: boolean} {
    const writeCreated = opt.yamlTimestampWriteCreated !== false;
    const writeModified = opt.yamlTimestampWriteModified !== false;
    if (!writeCreated && !writeModified) return {fmLines, has};
    const utc = opt.yamlTimestampConvertUtc === true;
    const fmt = opt.yamlTimestampFormat;
    const stamp = formatLocalTimestamp(now, fmt, utc);
    const createdTime = extra?.fileCreatedTime instanceof Date && !Number.isNaN(extra.fileCreatedTime.getTime())
        ? extra.fileCreatedTime
        : now;
    const modifiedTime = extra?.fileModifiedTime instanceof Date && !Number.isNaN(extra.fileModifiedTime.getTime())
        ? extra.fileModifiedTime
        : now;
    const createdStamp = formatLocalTimestamp(createdTime, fmt, utc);
    const createdKey = opt.yamlTimestampCreatedKey || "date created";
    const modifiedKey = opt.yamlTimestampModifiedKey || "date modified";
    if (!has) {
        const next = ["---"];
        if (writeCreated) next.push(`${createdKey}: ${createdStamp}`);
        if (writeModified) next.push(`${modifiedKey}: ${stamp}`);
        next.push("---");
        return {has: true, fmLines: next};
    }
    const parts = parseFmParts(fmLines);
    const getValue = (block: FmBlock) => {
        const first = block.lines[0] || "";
        const colon = first.indexOf(":");
        return colon >= 0 ? first.slice(colon + 1).trim() : "";
    };
    if (writeCreated) {
        const lower = createdKey.toLowerCase();
        const block = parts.blocks.find(b => b.key.toLowerCase() === lower);
        if (!block) {
            parts.blocks.push({key: createdKey, lines: [`${createdKey}: ${createdStamp}`]});
        } else {
            const value = getValue(block);
            if (!value) {
                block.lines = [`${block.key}: ${createdStamp}`];
            } else if (opt.yamlTimestampCreatedSourceOfTruth === "frontmatter") {
                const parsed = parseLocalTimestamp(value, fmt, utc);
                if (parsed) {
                    const formatted = formatLocalTimestamp(parsed, fmt, utc);
                    if (formatted !== value) block.lines = [`${block.key}: ${formatted}`];
                }
            } else if (!parseLocalTimestamp(value, fmt, utc)) {
                block.lines = [`${block.key}: ${createdStamp}`];
            }
        }
    }
    if (writeModified) {
        const lower = modifiedKey.toLowerCase();
        const block = parts.blocks.find(b => b.key.toLowerCase() === lower);
        if (!block) {
            parts.blocks.push({key: modifiedKey, lines: [`${modifiedKey}: ${stamp}`]});
        } else {
            const value = getValue(block);
            let replace = !value;
            if (!replace) {
                const existing = parseLocalTimestamp(value, fmt, utc);
                if (extra?.alreadyModified) replace = true;
                else if (opt.yamlTimestampModifiedSourceOfTruth === "user-or-linter-edits") replace = !existing;
                else if (!existing) replace = true;
                else {
                    const diffSec = Math.abs(existing.getTime() - modifiedTime.getTime()) / 1000;
                    if (diffSec > 5) replace = true;
                }
            }
            if (replace) block.lines = [`${block.key}: ${stamp}`];
        }
    }
    return {has, fmLines: serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks)};
}

function applyMoveInlineFieldsToYaml(
    fmLines: string[],
    has: boolean,
    body: string[],
    opt: LinterOptions,
): {fmLines: string[]; has: boolean; body: string[]} {
    const ignore = new Set(opt.inlineFieldsIgnoreKeys.map(k => k.trim().toLowerCase()).filter(Boolean));
    const existingKeys = new Set<string>();
    if (has) {
        for (const block of parseFmParts(fmLines).blocks) existingKeys.add(block.key.toLowerCase());
    }
    const fields = new Map<string, {key: string; values: string[]}>();
    const addField = (rawKey: string, rawValue: string): boolean => {
        const key = rawKey.trim().replace(/\s+/g, " ");
        const value0 = rawValue.trim();
        if (!key || !value0) return false;
        const lower = key.toLowerCase();
        if (ignore.has(lower)) return false;
        if (existingKeys.has(lower) && opt.inlineFieldsExistingKeys === "skip") return false;
        let value = value0;
        if (lower === "tags" || lower === "tag") value = value.replace(/^#+/, "");
        if (!value) return false;
        let entry = fields.get(lower);
        if (!entry) {
            entry = {key, values: []};
            fields.set(lower, entry);
        }
        if (!entry.values.includes(value)) entry.values.push(value);
        return true;
    };
    const bracketMode = opt.inlineFieldsBracketedMode;
    const fullLineMode = opt.inlineFieldsFullLineMode;
    const bracketPresent = /[\[(][A-Za-z][A-Za-z0-9 _-]*?\s*::/;
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (const originalLine of body) {
        const fm = fenceMarker(originalLine);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(originalLine);
                continue;
            }
            if (isClosingFence(originalLine, fence)) {
                fence = null;
                out.push(originalLine);
                continue;
            }
        }
        if (fence) {
            out.push(originalLine);
            continue;
        }
        if (/^\s{0,3}(?:>|(?:[-*+]|\d+[.)])(?:\s|$))/.test(originalLine)) {
            out.push(originalLine);
            continue;
        }
        if (bracketPresent.test(originalLine)) {
            if (bracketMode === "leave") {
                out.push(originalLine);
                continue;
            }
            let line = originalLine;
            const localStash: string[] = [];
            const protect = (re: RegExp) => {
                line = line.replace(re, m => {
                    const token = `\u0000SYFE_FIELD_${localStash.length}\u0000`;
                    localStash.push(m);
                    return token;
                });
            };
            protect(/`+[^`]*`+/g);
            protect(/!?\[\[[^\]]*\]\]/g);
            protect(/!?\[[^\]]*\]\([^)]*\)/g);
            protect(/https?:\/\/[^\s]+/gi);
            protect(/<[^>]+>/g);
            let removed = false;
            let replaced = false;
            const replaceField = (all: string, rawKey: string, rawValue: string): string => {
                if (!addField(rawKey, rawValue)) return all;
                if (bracketMode === "move-keep-text") return all;
                replaced = true;
                if (bracketMode === "move-keep-value") return rawValue.trim();
                removed = true;
                return "";
            };
            line = line.replace(/\[([A-Za-z][A-Za-z0-9 _-]*?)\s*::\s*([^\]\n]+)\]/g, replaceField);
            line = line.replace(/\(([A-Za-z][A-Za-z0-9 _-]*?)\s*::\s*([^)\n]+)\)/g, replaceField);
            const tokenRe = /\u0000SYFE_FIELD_(\d+)\u0000/g;
            for (let pass = 0; pass <= localStash.length && line.includes("\u0000SYFE_FIELD_"); pass++) {
                line = line.replace(tokenRe, (_m, i: string) => localStash[Number(i)] ?? "");
            }
            if (removed || replaced) {
                const indentMatch = /^[ \t]*/.exec(line);
                const indent = indentMatch ? indentMatch[0] : "";
                const rest = line.slice(indent.length)
                    .replace(/[ \t]{2,}/g, " ")
                    .replace(/[ \t]+$/g, "")
                    .replace(/\s+([,.;:!?，。；：！？])/g, "$1");
                line = indent + rest;
                if (!line.trim()) continue;
            }
            out.push(line);
            continue;
        }
        if (fullLineMode !== "leave") {
            const full = /^\s*([A-Za-z][A-Za-z0-9 _-]*?)\s*::\s*(.*?)\s*$/.exec(originalLine);
            if (full && full[2].trim()) {
                if (addField(full[1], full[2])) continue;
                out.push(originalLine);
                continue;
            }
        }
        out.push(originalLine);
    }
    if (!fields.size) return {fmLines, has, body};
    const parts = has ? parseFmParts(fmLines) : {open: "---", close: "---", preamble: [] as string[], blocks: [] as FmBlock[]};
    const newBlocks: FmBlock[] = [];
    for (const entry of fields.values()) {
        if (!entry.values.length) continue;
        const lower = entry.key.toLowerCase();
        const existing = parts.blocks.find(b => b.key.toLowerCase() === lower);
        if (existing) {
            if (opt.inlineFieldsExistingKeys === "overwrite") {
                if (entry.values.length === 1) {
                    existing.lines = [`${existing.key}: ${quoteYamlScalar(entry.values[0])}`];
                } else {
                    existing.lines = serializeFmArrayBlock(existing.key, "inline", entry.values);
                }
            } else {
                const parsed = parseFmArrayBlock(existing.lines);
                const merged = parsed.items.slice();
                const seen = new Set(merged.map(v => v.toLowerCase()));
                for (const v of entry.values) {
                    const lv = v.toLowerCase();
                    if (seen.has(lv)) continue;
                    seen.add(lv);
                    merged.push(v);
                }
                if (!merged.length) continue;
                const style = parsed.style === "block" && merged.length > 1
                    ? "block"
                    : parsed.style === "scalar" && merged.length === 1 ? "scalar" : "inline";
                existing.lines = serializeFmArrayBlock(existing.key, style, merged);
            }
            continue;
        }
        if (["tags", "tag", "aliases", "alias"].includes(lower)) {
            newBlocks.push({key: entry.key, lines: serializeFmArrayBlock(entry.key, "inline", entry.values)});
        } else if (entry.values.length === 1) {
            newBlocks.push({key: entry.key, lines: [`${entry.key}: ${quoteYamlScalar(entry.values[0])}`]});
        } else {
            newBlocks.push({key: entry.key, lines: [`${entry.key}: [${entry.values.map(quoteYamlScalar).join(", ")}]`]});
        }
    }
    if (!newBlocks.length && has) {
        return {has, fmLines: serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks), body: out};
    }
    if (!newBlocks.length && !has) return {fmLines, has, body: out};
    if (!has) {
        return {has: true, fmLines: ["---", ...newBlocks.flatMap(b => b.lines), "---"], body: out};
    }
    parts.blocks.push(...newBlocks);
    return {has, fmLines: serializeFmParts(parts.open, parts.close, parts.preamble, parts.blocks), body: out};
}

const TITLE_CASE_SMALL = new Set([
    "a", "an", "and", "as", "at", "but", "by", "for", "in", "into", "nor", "of", "on", "or", "over",
    "per", "so", "the", "to", "up", "via", "with", "yet",
]);

function titleCaseWord(word: string, forceCapital: boolean): string {
    if (!/[a-z]/.test(word) || /[A-Z]/.test(word)) return word;
    if (!forceCapital && TITLE_CASE_SMALL.has(word)) return word;
    if (word.includes("-")) {
        const parts = word.split("-");
        return parts.map((part, idx) => {
            if (!part || /[A-Z]/.test(part)) return part;
            const edge = idx === 0 || idx === parts.length - 1;
            if (!edge && TITLE_CASE_SMALL.has(part)) return part;
            return part.charAt(0).toUpperCase() + part.slice(1);
        }).join("-");
    }
    return word.charAt(0).toUpperCase() + word.slice(1);
}

function titleCaseHeadingText(text: string): string {
    if (!/[A-Za-z]/.test(text)) return text;
    const stash: string[] = [];
    let work = text.replace(/(`+[^`]*`+|!?\[\[[^\]]*\]\]|!?\[[^\]]*\]\([^)]*\)|https?:\/\/[^\s]+|<[^>]+>)/g, m => {
        const token = `\uE000${stash.length}\uE001`;
        stash.push(m);
        return token;
    });
    const words = Array.from(work.matchAll(/[A-Za-z][A-Za-z'’\-]*/g));
    if (words.length) {
        let out = "";
        let last = 0;
        words.forEach((m, idx) => {
            out += work.slice(last, m.index);
            const start = m.index || 0;
            const end = start + m[0].length;
            const beforeHasContent = /[A-Za-z0-9]|\uE000\d+\uE001/.test(work.slice(0, start));
            const afterHasContent = /[A-Za-z0-9]|\uE000\d+\uE001/.test(work.slice(end));
            out += titleCaseWord(m[0], !beforeHasContent || !afterHasContent);
            last = end;
        });
        out += work.slice(last);
        work = out;
    }
    return work.replace(/\uE000(\d+)\uE001/g, (_m, i: string) => stash[Number(i)] ?? "");
}

function capitalizeHeadingContent(text: string, style: "title" | "all-caps" | "first-letter"): string {
    if (!/[A-Za-z]/.test(text)) return text;
    if (style === "title") return titleCaseHeadingText(text);
    const stash: string[] = [];
    let work = text.replace(/(`+[^`]*`+|!?\[\[[^\]]*\]\]|!?\[[^\]]*\]\([^)]*\)|https?:\/\/[^\s]+|<[^>]+>)/g, m => {
        const token = `\uE000${stash.length}\uE001`;
        stash.push(m);
        return token;
    });
    if (style === "all-caps") {
        work = work.toUpperCase();
    } else {
        let done = false;
        work = work.replace(/[A-Za-z]/, (ch) => {
            if (done) return ch;
            done = true;
            return ch.toUpperCase();
        });
    }
    return work.replace(/\uE000(\d+)\uE001/g, (_m, i: string) => stash[Number(i)] ?? "");
}

function applyCapitalizeHeadings(lines: string[], style: "title" | "all-caps" | "first-letter"): string[] {
    return mapOutsideFences(lines, (line) => {
        const m = /^(\s{0,3})(#{1,6})([ \t]+)(.*)$/.exec(line);
        if (!m) return line;
        let content = m[4];
        let closing = "";
        const cm = /^(.*?)([ \t]+#+[ \t]*)$/.exec(content);
        if (cm) {
            content = cm[1];
            closing = cm[2];
        }
        return `${m[1]}${m[2]}${m[3]}${capitalizeHeadingContent(content, style)}${closing}`;
    });
}

function isPlainParagraphLine(line: string): boolean {
    if (!line.trim()) return false;
    if (/^\s{0,3}#{1,6}(?:\s|$)/.test(line)) return false;
    if (/^\s{0,3}>/.test(line)) return false;
    if (/^\s*(?:[-*+]|\d+[.)])(?:\s|$)/.test(line)) return false;
    if (isThematicBreakLine(line)) return false;
    if (/^\s*\|/.test(line) || isTableDelimiter(line)) return false;
    if (/^\s{0,3}\[\^[^\]]+\]:/.test(line)) return false;
    if (/^\s*:::/.test(line)) return false;
    if (/^\s*</.test(line)) return false;
    if (/^(?: {4}|\t)\S/.test(line)) return false;
    return true;
}

function applyParagraphBlankLines(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    let prev: "none" | "para" | "other" = "none";
    const pushBoundaryBlank = () => {
        while (out.length && out[out.length - 1].trim() === "") out.pop();
        out.push("");
    };
    for (const line of lines) {
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                if (prev === "para" && line.trim() !== "") pushBoundaryBlank();
                out.push(line);
                fence = {char: fm.char, len: fm.len};
                prev = "other";
                continue;
            }
            if (isClosingFence(line, fence)) {
                out.push(line);
                fence = null;
                prev = "other";
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        if (line.trim() === "") {
            out.push(line);
            continue;
        }
        const para = isPlainParagraphLine(line);
        if (prev !== "none" && ((para && prev === "other") || (!para && prev === "para"))) {
            pushBoundaryBlank();
        }
        out.push(line);
        prev = para ? "para" : "other";
    }
    return out;
}

function applyTwoSpacesLineBreak(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                fence = {char: fm.char, len: fm.len};
                out.push(line);
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        if (fence) {
            out.push(line);
            continue;
        }
        const next = lines[i + 1];
        if (!line.trim() || !next || !next.trim() || fenceMarker(next)) {
            out.push(line);
            continue;
        }
        if (/(?: {2,}|\\)$/.test(line) || /^\s{0,3}#{1,6}(?:\s|$)/.test(line) || isThematicBreakLine(line)
            || /^\s*\|/.test(line) || isTableDelimiter(line) || /^\s{0,3}\[\^[^\]]+\]:/.test(line)
            || /^\s*:::/.test(line) || /^\s*</.test(line) || /^(?: {4}|\t)\S/.test(line)) {
            out.push(line);
            continue;
        }
        let add = false;
        if (hasBlockquoteMarker(line)) {
            const body1 = line.replace(/^\s{0,3}(?:>\s*)+/, "").trim();
            const body2 = next.replace(/^\s{0,3}(?:>\s*)+/, "").trim();
            add = hasBlockquoteMarker(next) && !!body1 && !!body2;
        } else if (/^\s*(?:[-*+]|\d+[.)])\s+/.test(line)) {
            const nextItem = /^\s*(?:[-*+]|\d+[.)])\s+/.test(next);
            add = /^(?: {2,}|\t)\S/.test(next) && !nextItem;
        } else {
            add = isPlainParagraphLine(line) && isPlainParagraphLine(next);
        }
        out.push(add ? line.replace(/[ \t]+$/, "") + "  " : line);
    }
    return out;
}

function applyProperEllipsis(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) => chunk
        .split(/(https?:\/\/[^\s)]+)/gi)
        .map((part, i) => (i % 2 === 1 ? part : part.replace(/(?<!\.)\.{3}(?!\.)/g, "…")))
        .join("")));
}

function applyQuoteStyle(lines: string[], mode: LinterOptions["quoteStyleMode"]): string[] {
    const smarten = (text: string, doubleQuotes: boolean, singleQuotes: boolean): string => {
        let out = "";
        let doubleOpen = true;
        let singleOpen = true;
        for (let i = 0; i < text.length; i++) {
            const ch = text[i];
            const prev = i > 0 ? text[i - 1] : "";
            const next = i + 1 < text.length ? text[i + 1] : "";
            if (doubleQuotes && ch === '"') {
                out += doubleOpen ? "“" : "”";
                doubleOpen = !doubleOpen;
                continue;
            }
            if (singleQuotes && ch === "'") {
                if (/[A-Za-z0-9]/.test(prev) && /[A-Za-z0-9]/.test(next)) {
                    out += "'";
                    continue;
                }
                out += singleOpen ? "‘" : "’";
                singleOpen = !singleOpen;
                continue;
            }
            out += ch;
        }
        return out;
    };
    return mapOutsideFences(lines, (line) => mapLineOutsideInlineCode(line, (chunk) => {
        const protect = (re: RegExp) => {
            const stash: string[] = [];
            const work = chunk.replace(re, (m) => {
                const token = `\u0000SYFE_Q_${stash.length}\u0000`;
                stash.push(m);
                return token;
            });
            return {work, restore: (s: string) => s.replace(/\u0000SYFE_Q_(\d+)\u0000/g, (_m, i: string) => stash[Number(i)] ?? "")};
        };
        const p = protect(/!?\[\[[^\]\n]*\]\]|!?\[[^\]\n]*\]\([^)\n]*\)|https?:\/\/[^\s]+|<https?:\/\/[^>\s]+>/gi);
        let work = p.work;
        if (mode === "straight") {
            work = work.replace(/[“”]/g, '"').replace(/[‘’]/g, "'");
        } else if (mode === "smart-double") {
            work = smarten(work, true, false);
        } else if (mode === "smart-single") {
            work = smarten(work, false, true);
        } else if (mode === "smart-both") {
            work = smarten(work, true, true);
        }
        return p.restore(work);
    }));
}

// 内置常见英文拼写纠错表（键一律小写；不含容易误伤的人名/英式拼写）。
const COMMON_MISSPELLINGS: Record<string, string> = {
    abandonned: "abandoned", accomodate: "accommodate", acheive: "achieve", adn: "and", adress: "address",
    agressive: "aggressive", alot: "a lot", arguement: "argument", basicly: "basically", beacuse: "because",
    becuase: "because", begining: "beginning", beleive: "believe", buisness: "business", calender: "calendar",
    carefull: "careful", catagory: "category", comitted: "committed", comming: "coming", concensus: "consensus",
    definately: "definitely", differnt: "different", enviroment: "environment", existance: "existence",
    familar: "familiar", finaly: "finally", foriegn: "foreign", futher: "further", goverment: "government",
    immediatly: "immediately", independant: "independent", knowlege: "knowledge", langauge: "language",
    maintainance: "maintenance", managment: "management", millenium: "millennium", neccessary: "necessary",
    noticable: "noticeable", occassion: "occasion", occassionally: "occasionally", occured: "occurred",
    oppurtunity: "opportunity", paralell: "parallel", particulary: "particularly", persistant: "persistent",
    posession: "possession", priviledge: "privilege", proffesional: "professional", publically: "publicly",
    realy: "really", recieve: "receive", recomend: "recommend", refered: "referred", responsability: "responsibility",
    seperate: "separate", seperately: "separately", similiar: "similar", speach: "speech", succesful: "successful",
    succesfully: "successfully", suprise: "surprise", teh: "the", thier: "their", thresold: "threshold",
    tommorow: "tomorrow", truely: "truly", unecessary: "unnecessary", untill: "until", usefull: "useful",
    usualy: "usually", vaccum: "vacuum", wether: "whether", whcih: "which", wich: "which", wierd: "weird",
    writen: "written", writting: "writing",
};

function parseCustomMisspellings(lines: string[] | undefined): Map<string, string> {
    const out = new Map<string, string>();
    const headerWords = new Set(["wrong", "misspelling", "misspelled", "incorrect", "from", "word", "错误", "原词"]);
    for (const raw of lines || []) {
        const text = String(raw ?? "").trim();
        if (!text) continue;
        let from = "";
        let to = "";
        if (text.startsWith("|") && text.endsWith("|")) {
            const cells = text.slice(1, -1).split("|").map(c => c.trim());
            if (cells.length < 2) continue;
            if (cells.every(c => /^:?-{2,}:?$/.test(c))) continue;
            if (headerWords.has(cells[0].toLowerCase())) continue;
            from = cells[0];
            to = cells[1];
        } else {
            const m = /^(.+?)\s*(?:=>|->|=)\s*(.+)$/.exec(text);
            if (!m) continue;
            from = m[1].trim();
            to = m[2].trim();
        }
        from = from.toLowerCase();
        if (!from || !to || /\s/.test(from) && !/^[a-z][a-z' -]*$/i.test(from)) continue;
        out.set(from, to);
    }
    return out;
}

function matchMisspellingCase(original: string, replacement: string): string {
    if (original.length > 1 && original === original.toUpperCase()) return replacement.toUpperCase();
    if (/^[A-Z]/.test(original)) return replacement.charAt(0).toUpperCase() + replacement.slice(1);
    return replacement;
}

function mapOutsideInlineCodeAndLinks(line: string, fn: (chunk: string) => string): string {
    return mapLineOutsideInlineCode(line, (chunk) => chunk
        .split(/(https?:\/\/[^\s)"'<>]+|!?\[[^\]]*\]\([^)]*\)|\[\[[^\]]+\]\])/g)
        .map((part, i) => (i % 2 === 1 ? part : fn(part)))
        .join(""));
}

function applyAutoCorrectMisspellings(lines: string[], opt: LinterOptions): string[] {
    const dict = new Map<string, string>(Object.entries(COMMON_MISSPELLINGS));
    for (const [k, v] of parseCustomMisspellings(opt.customMisspellings)) dict.set(k, v);
    const ignore = new Set((opt.misspellIgnoreWords || []).map(w => w.toLowerCase()));
    return mapOutsideFences(lines, (line) => mapOutsideInlineCodeAndLinks(line, (chunk) => chunk.replace(/[A-Za-z][A-Za-z']*/g, (word) => {
        const lower = word.toLowerCase();
        if (ignore.has(lower)) return word;
        if (opt.misspellSkipMultipleCapitals && word.length > 1 && word.slice(1) !== word.slice(1).toLowerCase()) return word;
        const hit = dict.get(lower);
        return hit ? matchMisspellingCase(word, hit) : word;
    })));
}

export interface LinterPasteContext {
    /** 光标前当前行的文本（用于引用块缩进与重复列表/待办标记判断）。 */
    lineContent?: string;
    /** 当前选中的文本（防止把用户主动选中的重复标记也删掉）。 */
    selectedText?: string;
}

export const PASTE_RULE_IDS: LinterRuleId[] = [
    "addBlockquoteIndentationOnPaste",
    "preventDoubleChecklistIndicatorOnPaste",
    "preventDoubleListItemIndicatorOnPaste",
    "properEllipsisOnPaste",
    "removeHyphensOnPaste",
    "removeLeadingOrTrailingWhitespaceOnPaste",
    "removeLeftoverFootnotesFromQuoteOnPaste",
    "removeMultipleBlankLinesOnPaste",
];

/** 应用所有已启用的粘贴清理规则（由 Markdown 编辑器粘贴事件调用；也可通过插件接口手动测试）。 */
export function applyPasteRules(text: string, cfgIn: Partial<LinterConfig> | null | undefined, context?: LinterPasteContext): string {
    const cfg = normalizeLinterConfig(cfgIn);
    let out = String(text ?? "");
    if (!out || !PASTE_RULE_IDS.some(id => cfg[id])) return out;
    const ctx = context || {};
    const lineContent = ctx.lineContent || "";
    const selectedText = ctx.selectedText || "";

    if (cfg.removeHyphensOnPaste) out = out.replace(/([^\s-])[-‐]\s+\n?(?=\w)/g, "$1");
    if (cfg.properEllipsisOnPaste) out = out.replace(/\.{3}/g, "…");
    if (cfg.removeLeftoverFootnotesFromQuoteOnPaste) {
        out = out.split("\n").map(line => mapOutsideInlineCodeAndLinks(line, (chunk) => chunk.replace(/(?<=\D)[.,]\d+/g, ""))).join("\n");
    }
    if (cfg.removeMultipleBlankLinesOnPaste) {
        out = out.replace(/\r?\n[ \t]*\r?\n(?:[ \t]*\r?\n)+/g, "\n\n");
    }
    if (cfg.removeLeadingOrTrailingWhitespaceOnPaste) out = out.replace(/^[\n ]+|\s+$/g, "");
    if (cfg.preventDoubleChecklistIndicatorOnPaste
        && /^\s*[*+-] \[[ xX]\] $/.test(lineContent)
        && !/^\s*[*+-] \[[ xX]\] /.test(selectedText)) {
        out = out.replace(/^\s*[*+-] \[[ xX]\]\s*/, "");
    }
    if (cfg.preventDoubleListItemIndicatorOnPaste
        && /^\s*[*+-] $/.test(lineContent)
        && !/^\s*[*+-] /.test(selectedText)) {
        out = out.replace(/^\s*[*+-] /, "");
    }
    if (cfg.addBlockquoteIndentationOnPaste) {
        const m = /^(\s*)((> ?)+) .*/.exec(lineContent);
        if (m) {
            const prefix = `${m[1]}${m[2]} `;
            const body = out.trim();
            if (body) out = body.replace(/\n/g, `\n${prefix}`);
        }
    }
    return out;
}

function applyDefaultCodeFenceLanguage(lines: string[]): string[] {
    const out: string[] = [];
    let fence: FenceState | null = null;
    for (const line of lines) {
        const fm = fenceMarker(line);
        if (fm) {
            if (!fence) {
                const info = fm.rest.trim();
                out.push(info ? line : `${fm.indent}${fm.marker}text`);
                fence = {char: fm.char, len: fm.len};
                continue;
            }
            if (isClosingFence(line, fence)) {
                fence = null;
                out.push(line);
                continue;
            }
        }
        out.push(line);
    }
    return out;
}

function applyConvertSpacesToTabs(lines: string[]): string[] {
    return mapOutsideFences(lines, (line) => {
        if (!line.trim()) return line;
        const m = /^( +)/.exec(line);
        if (!m) return line;
        const spaces = m[1].length;
        return "\t".repeat(Math.floor(spaces / 4)) + " ".repeat(spaces % 4) + line.slice(spaces);
    });
}

export interface LinterResult {
    text: string;
    changed: boolean;
    beforeLines: number;
    afterLines: number;
}

export interface LintMarkdownOptions {
    /** 当前文件名（用于 fileNameHeading 规则，可含 .md 后缀）。 */
    fileName?: string;
    /** yamlTimestamps 使用的当前时间（测试可注入固定时间）。 */
    now?: Date;
    /** yamlTimestamps：可选的文件创建/修改时间，用于 file-system 口径。 */
    fileCreatedTime?: Date;
    fileModifiedTime?: Date;
    /** yamlTimestamps：将本次调用视为已由用户/Linter 修改内容（强制刷新修改时间）。 */
    alreadyModified?: boolean;
}

export function lintMarkdown(text: string, cfgIn: Partial<LinterConfig> | null | undefined, opts?: LintMarkdownOptions): LinterResult {
    const cfg = normalizeLinterConfig(cfgIn);
    const options = cfg.options || defaultLinterOptions();
    const original = String(text ?? "");
    const hadFinalNewline = /\r?\n$/.test(original);
    let work = original;
    if (cfg.lineEndings) work = work.replace(/\r\n?/g, "\n");
    const crlf = !cfg.lineEndings && /\r\n/.test(original);

    let lines = work.split(/\r?\n/);
    if ((hadFinalNewline || cfg.finalNewline) && lines.length && lines[lines.length - 1] === "") lines.pop();

    const parsed = splitFrontmatter(lines);
    let has = parsed.has;
    let fmOut = has ? parsed.fm : [];
    const initialFmSig = has ? fmOut.join("\n") : "";
    let body = has ? parsed.body : lines;
    if (has && (cfg.frontmatterSpacing || cfg.frontmatterDuplicate || cfg.frontmatterSort || cfg.frontmatterCompact
        || cfg.frontmatterTagsFormat || cfg.frontmatterArrayDedupe || cfg.frontmatterArraySort || cfg.frontmatterInsertAttributes
        || cfg.removeYamlKeys || cfg.formatYamlArray)) {
        fmOut = applyFrontmatter(fmOut, cfg);
    }
    if (cfg.fileNameHeading) body = applyFileNameHeading(body, opts?.fileName);
    if (cfg.moveInlineFieldsToYaml) {
        const r = applyMoveInlineFieldsToYaml(fmOut, has, body, options);
        fmOut = r.fmLines;
        has = r.has;
        body = r.body;
    }
    if (cfg.moveTagsToYaml) {
        const r = applyMoveTagsToYaml(fmOut, has, body, options);
        fmOut = r.fmLines;
        has = r.has;
        body = r.body;
    }
    if (cfg.headingStartLine) body = applyHeadingStartLine(body);
    if (cfg.headingIncrement) body = applyHeadingIncrement(body);
    if (cfg.headingBlank) body = applyHeadingBlank(body);
    if (cfg.headingTrailingPunct) body = applyHeadingTrailingPunct(body, options.headingTrailingPunctuation);
    if (cfg.capitalizeHeadings) body = applyCapitalizeHeadings(body, options.capitalizeHeadingsStyle);
    if (cfg.taskMarker) body = applyTaskMarker(body);
    if (cfg.tableFormat) body = applyTableFormat(body);
    if (cfg.alignTableColumns) body = applyAlignTableColumns(body);
    if (cfg.mathBlock) body = applyMathBlock(body);
    if (cfg.footnoteBottom) body = applyFootnoteBottom(body);
    if (cfg.footnoteFormat) body = applyFootnoteFormat(body);
    if (cfg.footnoteOrder) body = applyFootnoteOrder(body);
    if (cfg.footnoteReindex) body = applyFootnoteReindex(body);
    if (cfg.footnoteAfterPunctuation) body = applyFootnoteAfterPunctuation(body);
    if (cfg.bulletGlyphNormalize) body = applyBulletGlyphNormalize(body);
    if (cfg.unorderedListStyle) body = applyUnorderedListStyle(body);
    if (cfg.removeConsecutiveListMarkers) body = applyRemoveConsecutiveListMarkers(body);
    if (cfg.listMarkerSpace) body = applyListMarkerSpace(body);
    if (cfg.orderedListRenumber) body = applyOrderedListRenumber(body, options.orderedListPreserveStart);
    if (cfg.orderedListDelimiter) body = applyOrderedListDelimiter(body);
    if (cfg.removeEmptyListMarkers) body = applyRemoveEmptyListMarkers(body);
    if (cfg.removeListBlankLines) body = applyRemoveListBlankLines(body);
    if (cfg.linkSpacing) body = applyLinkSpacing(body);
    if (cfg.noBareUrls) body = applyNoBareUrls(body, options.noBareUris);
    if (cfg.blockquoteSpace) body = applyBlockquoteSpace(body);
    if (cfg.blockquoteStyle) body = applyBlockquoteStyle(body, options.blockquoteStyle);
    if (cfg.blockquoteBlank) body = applyBlockquoteBlank(body);
    if (cfg.emphasisSpacing) body = applyEmphasisSpacing(body);
    if (cfg.strongStyle) body = applyStrongStyle(body, options.strongStyle);
    if (cfg.emphasisStyle) body = applyEmphasisStyle(body, options.emphasisStyle);
    if (cfg.paragraphBlankLines) body = applyParagraphBlankLines(body);
    if (cfg.twoSpacesLineBreak) body = applyTwoSpacesLineBreak(body);
    if (cfg.properEllipsis) body = applyProperEllipsis(body);
    if (cfg.quoteStyle) body = applyQuoteStyle(body, options.quoteStyleMode);
    if (cfg.autoCorrectCommonMisspellings) body = applyAutoCorrectMisspellings(body, cfg.options || defaultLinterOptions());
    if (cfg.defaultCodeFenceLanguage) body = applyDefaultCodeFenceLanguage(body);
    if (cfg.fenceFormat) body = applyFenceFormat(body);
    if (cfg.cjkLatinSpacing) body = applyCjkLatinSpacing(body);
    if (cfg.removeHyphenatedLineBreaks) body = applyRemoveHyphenatedLineBreaks(body);
    if (cfg.removeMultipleSpaces) body = applyRemoveMultipleSpaces(body);
    if (cfg.removePunctuationSpaces) body = applyRemovePunctuationSpaces(body);
    if (cfg.removeSpaceBeforeOrAfterCharacters) body = applyRemoveSpaceBeforeOrAfterCharacters(body, options.removeSpaceBeforeChars, options.removeSpaceAfterChars);
    if (cfg.convertSpacesToTabs) body = applyConvertSpacesToTabs(body);
    if (cfg.horizontalRuleBlank) body = applyHorizontalRuleBlank(body);
    if (cfg.trailingSpace) body = applyTrailingSpace(body);
    if (cfg.blankLines) body = applyBlankLines(body);

    if (cfg.yamlTitle) {
        const r = applyYamlTitle(fmOut, has, body, opts?.fileName, options);
        fmOut = r.fmLines;
        has = r.has;
    }
    if (cfg.yamlTitleAlias) {
        const r = applyYamlTitleAlias(fmOut, has, body, opts?.fileName, options);
        fmOut = r.fmLines;
        has = r.has;
    }
    if (cfg.yamlTimestamps) {
        const now = opts?.now instanceof Date && !Number.isNaN(opts.now.getTime()) ? opts.now : new Date();
        const alreadyModified = (has ? fmOut.join("\n") : "") !== initialFmSig;
        const r = applyYamlTimestamps(fmOut, has, now, options, {
            fileCreatedTime: opts?.fileCreatedTime,
            fileModifiedTime: opts?.fileModifiedTime,
            alreadyModified: alreadyModified || opts?.alreadyModified === true,
        });
        fmOut = r.fmLines;
        has = r.has;
    }
    if (has && cfg.forceYamlEscape) fmOut = applyForceYamlEscape(fmOut, options);
    if (has && cfg.escapeYamlSpecialCharacters) fmOut = applyEscapeYamlSpecialCharacters(fmOut, options.escapeYamlSingleLineArrays);

    let outLines: string[];
    if (has) {
        const cleanBody = body.slice();
        while (cleanBody.length && cleanBody[0].trim() === "") cleanBody.shift();
        outLines = cleanBody.length ? [...fmOut, "", ...cleanBody] : fmOut;
    } else {
        outLines = body;
    }
    // 去掉前面可能多出来的空行（frontmatter 后的空行由上面统一补一个）
    let out = outLines.join("\n");
    if (cfg.finalNewline) {
        while (out.endsWith("\n")) out = out.slice(0, -1);
    }
    if (cfg.customRules && cfg.customRules.length) out = applyCustomRules(out, cfg.customRules);
    if ((hadFinalNewline || cfg.finalNewline) && out) out += "\n";
    if (crlf) out = out.replace(/\n/g, "\r\n");
    return {
        text: out,
        changed: out !== original,
        beforeLines: original.split(/\r?\n/).length - (hadFinalNewline ? 1 : 0),
        afterLines: out.split(/\r?\n/).length - ((hadFinalNewline || cfg.finalNewline) && out ? 1 : 0),
    };
}