// 笔记格式化（Linter）对话框：规则开关 + 前后预览 + 应用到当前源码页签。
import {Dialog, showMessage} from "siyuan";
import {ensureVisibleMarkdownSource} from "../tabs/markdown-tab";
import {basename} from "../utils/path";
import {copyText} from "./file-tree";
import {readTextFile} from "../api/file";
import {
    LINTER_RULES,
    defaultLinterConfig,
    lintMarkdown,
    loadExtraMisspellings,
    normalizeLinterConfig,
    normalizeYamlTimestampAutoUpdate,
    withExtraMisspellingLines,
    type LinterConfig,
    type LinterCustomRule,
    type LinterRuleId,
} from "../utils/linter";

const CONFIG_KEY = "linter.json";
const PREVIEW_LIMIT = 120000;

function previewText(s: string): string {
    if (s.length <= PREVIEW_LIMIT) return s;
    return s.slice(0, PREVIEW_LIMIT) + `\n\n…（预览截断，原文 ${s.length} 字符，应用时仍处理全文）`;
}

export function openLinterDialog(plugin: any): void {
    const info = ensureVisibleMarkdownSource(plugin);
    if (!info || !info.path) {
        showMessage("请先打开一个 Markdown 页签", 3000, "info");
        return;
    }
    const tab = info.tab;
    if (tab?._mode !== "source" || !tab?._editor) {
        showMessage("当前页签无法切换到源码模式，暂不能整篇格式化", 4000, "error");
        return;
    }
    const original = tab._editor.getModel()?.getValue() ?? info.text ?? "";
    let cfg: LinterConfig = defaultLinterConfig();
    let cleaned = original;

    const dialog = new Dialog({
        title: `笔记格式化（Linter） · ${basename(info.path)}`,
        content: `<div class="b3-dialog__content syfe-docclean syfe-linter">
            <div class="syfe-docclean__hint">参考 Obsidian Linter 的规则化格式化：覆盖 YAML / 标题 / 列表 / 链接引用 / 脚注 / 空白 / 拼写 / 粘贴清理共 ${LINTER_RULES.length} 条规则。勾选后即时预览，点击「应用」才会写回并保存当前源码页签；代码块内部不处理。「粘贴清理」组规则不参与整篇预览，在源码/实时编辑面粘贴时自动生效。</div>
            <div class="syfe-linter__rules" id="syfe-linter-rules"></div>
            <div class="syfe-linter__options" id="syfe-linter-options">
                <div class="syfe-linter__custom-title">规则参数（仅影响已启用的对应规则）</div>
                <div class="syfe-linter__opt-grid">
                    <label class="syfe-linter__opt-item"><span>移除 YAML 键</span><input class="b3-text-field" id="syfe-opt-yaml-remove" placeholder="date created, aliases"></label>
                    <label class="syfe-linter__opt-item"><span>强制加引号的 YAML 键</span><input class="b3-text-field" id="syfe-opt-yaml-escape-keys" placeholder="title, cssclasses"></label>
                    <label class="syfe-linter__opt-item"><span>强制引号样式</span><select class="b3-select" id="syfe-opt-yaml-escape-char"><option value='"'>双引号 "…"</option><option value="'">单引号 '…'</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 数组默认样式</span><select class="b3-select" id="syfe-opt-yaml-array-style"><option value="preserve">保持原写法</option><option value="single-line">单行 [a, b]</option><option value="multi-line">多行 - a</option></select></label>
                    <label class="syfe-linter__opt-item"><span>强制单行的数组键</span><input class="b3-text-field" id="syfe-opt-yaml-array-single" placeholder="tags, aliases"></label>
                    <label class="syfe-linter__opt-item"><span>强制多行的数组键</span><input class="b3-text-field" id="syfe-opt-yaml-array-multi" placeholder="cssclasses"></label>
                    <label class="syfe-linter__opt-item"><span>引用块样式</span><select class="b3-select" id="syfe-opt-blockquote-style"><option value="space">&gt; 文本（留空格）</option><option value="no-space">&gt;文本（不留空格）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>加粗标记样式</span><select class="b3-select" id="syfe-opt-strong-style"><option value="consistent">自动（跟随首次出现）</option><option value="asterisk">**文本**</option><option value="underscore">__文本__</option></select></label>
                    <label class="syfe-linter__opt-item"><span>斜体标记样式</span><select class="b3-select" id="syfe-opt-emphasis-style"><option value="consistent">自动（跟随首次出现）</option><option value="asterisk">*文本*</option><option value="underscore">_文本_</option></select></label>
                    <label class="syfe-linter__opt-item"><span>标题大小写风格</span><select class="b3-select" id="syfe-opt-capitalize-style"><option value="title">Title Case 标题式</option><option value="all-caps">ALL CAPS 全大写</option><option value="first-letter">仅首字母大写</option></select></label>
                    <label class="syfe-linter__opt-item"><span>引号转换模式</span><select class="b3-select" id="syfe-opt-quote-mode"><option value="straight">弯引号 → 直引号</option><option value="smart-double">直双引号 → “中文双引号”</option><option value="smart-single">直单引号 → ‘中文单引号’</option><option value="smart-both">直双/单引号 → 中文弯引号</option></select></label>
                    <label class="syfe-linter__opt-item"><span>有序列表保留起始编号</span><select class="b3-select" id="syfe-opt-ordered-preserve"><option value="false">否（每段从 1 重排）</option><option value="true">是（保留每段起始编号）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>标题末尾去除标点集合</span><input class="b3-text-field" id="syfe-opt-heading-punct" placeholder=".,;:!?，。；：！？、"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 创建时间键</span><input class="b3-text-field" id="syfe-opt-yaml-created-key" placeholder="date created"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 修改时间键</span><input class="b3-text-field" id="syfe-opt-yaml-modified-key" placeholder="date modified"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 时间格式</span><input class="b3-text-field" id="syfe-opt-yaml-time-format" placeholder="YYYY-MM-DDTHH:mm:ss"></label>
                    <label class="syfe-linter__opt-item"><span>这些字符前去掉空格</span><input class="b3-text-field" id="syfe-opt-space-before-chars" placeholder="，。！？；：、"></label>
                    <label class="syfe-linter__opt-item"><span>这些字符后去掉空格</span><input class="b3-text-field" id="syfe-opt-space-after-chars" placeholder="（【《「“"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 标题键名</span><input class="b3-text-field" id="syfe-opt-yaml-title-key" placeholder="title"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 标题来源模式</span><select class="b3-select" id="syfe-opt-yaml-title-mode"><option value="first-h1-or-filename-if-h1-missing">首个 H1，否则文件名</option><option value="first-h1">仅首个 H1</option><option value="filename">仅文件名</option></select></label>
                    <label class="syfe-linter__opt-item"><span>aliases 保留原有写法</span><select class="b3-select" id="syfe-opt-alias-preserve"><option value="true">是</option><option value="false">否（按下方样式重写）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>aliases 新数组样式</span><select class="b3-select" id="syfe-opt-alias-array-style"><option value="multi-line">多行 - 标题</option><option value="single-line">单行 [标题]</option></select></label>
                    <label class="syfe-linter__opt-item"><span>aliases 保留与文件名相同项</span><select class="b3-select" id="syfe-opt-alias-keep-filename"><option value="false">否（移除文件名别名）</option><option value="true">是（保留）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>aliases 用辅助键追踪旧标题</span><select class="b3-select" id="syfe-opt-alias-use-helper"><option value="true">是</option><option value="false">否</option></select></label>
                    <label class="syfe-linter__opt-item"><span>aliases 辅助键名</span><input class="b3-text-field" id="syfe-opt-alias-helper-key" placeholder="linter-yaml-title-alias"></label>
                    <label class="syfe-linter__opt-item"><span>aliases 清空后移除键</span><select class="b3-select" id="syfe-opt-alias-remove-empty"><option value="true">是</option><option value="false">否（保留 []）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>转义单行数组元素</span><select class="b3-select" id="syfe-opt-escape-single-arrays"><option value="false">否</option><option value="true">是（[a: b] → [&quot;a: b&quot;]）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>拼写纠错忽略单词</span><input class="b3-text-field" id="syfe-opt-misspell-ignore" placeholder="crate, teh"></label>
                    <label class="syfe-linter__opt-item"><span>拼写纠错跳过多大写单词</span><select class="b3-select" id="syfe-opt-misspell-skip-caps"><option value="false">否</option><option value="true">是（如 iPhone）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>裸 URI 也包成自动链接</span><select class="b3-select" id="syfe-opt-no-bare-uris"><option value="false">否（仅 http/https）</option><option value="true">是（ftp:// 等任意 scheme）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>整行行内字段处理</span><select class="b3-select" id="syfe-opt-inline-full"><option value="move-remove">移入 YAML 并删除整行</option><option value="leave">保留在正文</option></select></label>
                    <label class="syfe-linter__opt-item"><span>括号行内字段处理</span><select class="b3-select" id="syfe-opt-inline-bracket"><option value="leave">保留在正文</option><option value="move-remove">移入 YAML 并删除</option><option value="move-keep-text">移入 YAML 但保留原文</option><option value="move-keep-value">移入 YAML 后只留值</option></select></label>
                    <label class="syfe-linter__opt-item"><span>已存在 YAML 键处理</span><select class="b3-select" id="syfe-opt-inline-existing"><option value="skip">跳过（保留正文）</option><option value="merge">合并到列表</option><option value="overwrite">覆盖原值</option></select></label>
                    <label class="syfe-linter__opt-item"><span>行内字段忽略键</span><input class="b3-text-field" id="syfe-opt-inline-ignore" placeholder="cssclasses, aliases"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 时间转成 UTC</span><select class="b3-select" id="syfe-opt-yaml-utc"><option value="false">否（本地时间）</option><option value="true">是（UTC）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>写入创建时间</span><select class="b3-select" id="syfe-opt-yaml-write-created"><option value="true">是</option><option value="false">否</option></select></label>
                    <label class="syfe-linter__opt-item"><span>写入修改时间</span><select class="b3-select" id="syfe-opt-yaml-write-modified"><option value="true">是</option><option value="false">否</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 压缩时删除内部空行</span><select class="b3-select" id="syfe-opt-compact-inner"><option value="false">否（只压首尾空行）</option><option value="true">是（删除内部空行）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 优先置顶键（按顺序，逗号分隔）</span><input class="b3-text-field" id="syfe-opt-yaml-sort-priority" placeholder="tags, aliases, title"></label>
                    <label class="syfe-linter__opt-item"><span>YAML 其他键排序方式</span><select class="b3-select" id="syfe-opt-yaml-sort-other"><option value="ascending">字母升序</option><option value="descending">字母降序</option><option value="none">保持原序</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 优先键置顶</span><select class="b3-select" id="syfe-opt-yaml-sort-priority-start"><option value="true">是（移到最前）</option><option value="false">否（只按优先键顺序）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 创建时间来源</span><select class="b3-select" id="syfe-opt-yaml-created-source"><option value="file-system">file system（文件创建时间）</option><option value="frontmatter">frontmatter（保留已有值）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 修改时间来源</span><select class="b3-select" id="syfe-opt-yaml-modified-source"><option value="file-system">file system（按文件修改时间校验）</option><option value="user-or-linter-edits">user or Linter edits（无其他改动时保留）</option></select></label>
                    <label class="syfe-linter__opt-item"><span>YAML 保存后自动更新时间</span><select class="b3-select" id="syfe-opt-yaml-auto-update"><option value="never">never（不自动更新）</option><option value="after 5 seconds">after 5 seconds</option><option value="after 10 seconds">after 10 seconds</option><option value="after 15 seconds">after 15 seconds</option><option value="after 30 seconds">after 30 seconds</option><option value="after 1 minute">after 1 minute</option></select></label>
                    <label class="syfe-linter__opt-item"><span>正文标签移入后处理</span><select class="b3-select" id="syfe-opt-move-tags-handle"><option value="nothing">正文保留原样</option><option value="remove-hashtag">去掉 # 保留标签名</option><option value="remove-tag">移除整个标签</option></select></label>
                    <label class="syfe-linter__opt-item"><span>移入标签时忽略</span><input class="b3-text-field" id="syfe-opt-move-tags-ignore" placeholder="daily, todo"></label>
                </div>
                <label class="syfe-linter__opt-item syfe-linter__opt-wide"><span>补齐 frontmatter 时插入的属性（每行一个 key: value，默认 aliases/tags）</span><textarea class="b3-text-field" id="syfe-opt-insert-attrs" rows="2" placeholder="aliases: []&#10;tags: []"></textarea></label>
                <label class="syfe-linter__opt-item syfe-linter__opt-wide"><span>自定义拼写纠错（每行 错误=正确，或 Markdown 表格行 | 错误 | 正确 |）</span><textarea class="b3-text-field" id="syfe-opt-misspellings" rows="2" placeholder="obsidain=Obsidian&#10;| 错误 | 正确 |&#10;| --- | --- |&#10;| teh | the |"></textarea></label>
                <label class="syfe-linter__opt-item syfe-linter__opt-wide"><span>拼写纠错额外词表文件（每行一个路径或 URL，支持 data/...、/data/... 或 http(s)://；读取 Markdown 两列表格或 错误=正确 行）</span><textarea class="b3-text-field" id="syfe-opt-misspell-files" rows="2" placeholder="/data/misspellings.md"></textarea><span class="syfe-linter__opt-note" id="syfe-opt-misspell-files-status"></span></label>
            </div>
            <div class="syfe-linter__custom" data-role="custom-panel">
                <div class="syfe-linter__custom-head">
                    <span class="syfe-linter__custom-title">自定义正则替换（按顺序应用，支持 $1 捕获组）</span>
                    <button class="b3-button b3-button--outline" data-act="add-custom">新增规则</button>
                </div>
                <div class="syfe-linter__custom-list" data-role="custom-list"></div>
            </div>
            <div class="syfe-docclean__bar">
                <span class="syfe-orphan__status" id="syfe-linter-status"></span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--text" id="syfe-linter-copy">复制结果</button>
                <button class="b3-button b3-button--text" id="syfe-linter-enable-all">全选</button>
                <button class="b3-button b3-button--text" id="syfe-linter-disable-all">全不选</button>
                <button class="b3-button b3-button--text" id="syfe-linter-reset">恢复默认</button>
                <button class="b3-button" id="syfe-linter-apply">应用并保存</button>
            </div>
            <div class="syfe-docclean__preview">
                <div class="syfe-docclean__pane">
                    <div class="syfe-docclean__title">原文</div>
                    <pre class="syfe-docclean__text" id="syfe-linter-before"></pre>
                </div>
                <div class="syfe-docclean__pane">
                    <div class="syfe-docclean__title">格式化后</div>
                    <pre class="syfe-docclean__text" id="syfe-linter-after"></pre>
                </div>
            </div>
        </div>`,
        width: "980px",
        height: "680px",
    });
    const rulesEl = dialog.element.querySelector("#syfe-linter-rules") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-linter-status") as HTMLElement;
    const beforeEl = dialog.element.querySelector("#syfe-linter-before") as HTMLElement;
    const afterEl = dialog.element.querySelector("#syfe-linter-after") as HTMLElement;
    const applyBtn = dialog.element.querySelector("#syfe-linter-apply") as HTMLButtonElement;
    const customListEl = dialog.element.querySelector('[data-role="custom-list"]') as HTMLElement;
    const customPanelEl = dialog.element.querySelector('[data-role="custom-panel"]') as HTMLElement;
    const optYamlRemove = dialog.element.querySelector("#syfe-opt-yaml-remove") as HTMLInputElement;
    const optYamlEscapeKeys = dialog.element.querySelector("#syfe-opt-yaml-escape-keys") as HTMLInputElement;
    const optYamlEscapeChar = dialog.element.querySelector("#syfe-opt-yaml-escape-char") as HTMLSelectElement;
    const optYamlArrayStyle = dialog.element.querySelector("#syfe-opt-yaml-array-style") as HTMLSelectElement;
    const optYamlArraySingle = dialog.element.querySelector("#syfe-opt-yaml-array-single") as HTMLInputElement;
    const optYamlArrayMulti = dialog.element.querySelector("#syfe-opt-yaml-array-multi") as HTMLInputElement;
    const optMisspellings = dialog.element.querySelector("#syfe-opt-misspellings") as HTMLTextAreaElement;
    const optMisspellFiles = dialog.element.querySelector("#syfe-opt-misspell-files") as HTMLTextAreaElement;
    const optMisspellFilesStatus = dialog.element.querySelector("#syfe-opt-misspell-files-status") as HTMLElement;
    const optBlockquoteStyle = dialog.element.querySelector("#syfe-opt-blockquote-style") as HTMLSelectElement;
    const optStrongStyle = dialog.element.querySelector("#syfe-opt-strong-style") as HTMLSelectElement;
    const optEmphasisStyle = dialog.element.querySelector("#syfe-opt-emphasis-style") as HTMLSelectElement;
    const optCapitalizeStyle = dialog.element.querySelector("#syfe-opt-capitalize-style") as HTMLSelectElement;
    const optQuoteMode = dialog.element.querySelector("#syfe-opt-quote-mode") as HTMLSelectElement;
    const optOrderedPreserve = dialog.element.querySelector("#syfe-opt-ordered-preserve") as HTMLSelectElement;
    const optHeadingPunct = dialog.element.querySelector("#syfe-opt-heading-punct") as HTMLInputElement;
    const optYamlCreatedKey = dialog.element.querySelector("#syfe-opt-yaml-created-key") as HTMLInputElement;
    const optYamlModifiedKey = dialog.element.querySelector("#syfe-opt-yaml-modified-key") as HTMLInputElement;
    const optYamlTimeFormat = dialog.element.querySelector("#syfe-opt-yaml-time-format") as HTMLInputElement;
    const optSpaceBeforeChars = dialog.element.querySelector("#syfe-opt-space-before-chars") as HTMLInputElement;
    const optSpaceAfterChars = dialog.element.querySelector("#syfe-opt-space-after-chars") as HTMLInputElement;
    const optYamlTitleKey = dialog.element.querySelector("#syfe-opt-yaml-title-key") as HTMLInputElement;
    const optYamlTitleMode = dialog.element.querySelector("#syfe-opt-yaml-title-mode") as HTMLSelectElement;
    const optAliasPreserve = dialog.element.querySelector("#syfe-opt-alias-preserve") as HTMLSelectElement;
    const optAliasArrayStyle = dialog.element.querySelector("#syfe-opt-alias-array-style") as HTMLSelectElement;
    const optAliasKeepFilename = dialog.element.querySelector("#syfe-opt-alias-keep-filename") as HTMLSelectElement;
    const optAliasUseHelper = dialog.element.querySelector("#syfe-opt-alias-use-helper") as HTMLSelectElement;
    const optAliasHelperKey = dialog.element.querySelector("#syfe-opt-alias-helper-key") as HTMLInputElement;
    const optAliasRemoveEmpty = dialog.element.querySelector("#syfe-opt-alias-remove-empty") as HTMLSelectElement;
    const optEscapeSingleArrays = dialog.element.querySelector("#syfe-opt-escape-single-arrays") as HTMLSelectElement;
    const optMisspellIgnore = dialog.element.querySelector("#syfe-opt-misspell-ignore") as HTMLInputElement;
    const optMisspellSkipCaps = dialog.element.querySelector("#syfe-opt-misspell-skip-caps") as HTMLSelectElement;
    const optNoBareUris = dialog.element.querySelector("#syfe-opt-no-bare-uris") as HTMLSelectElement;
    const optInlineFull = dialog.element.querySelector("#syfe-opt-inline-full") as HTMLSelectElement;
    const optInlineBracket = dialog.element.querySelector("#syfe-opt-inline-bracket") as HTMLSelectElement;
    const optInlineExisting = dialog.element.querySelector("#syfe-opt-inline-existing") as HTMLSelectElement;
    const optInlineIgnore = dialog.element.querySelector("#syfe-opt-inline-ignore") as HTMLInputElement;
    const optYamlUtc = dialog.element.querySelector("#syfe-opt-yaml-utc") as HTMLSelectElement;
    const optYamlWriteCreated = dialog.element.querySelector("#syfe-opt-yaml-write-created") as HTMLSelectElement;
    const optYamlWriteModified = dialog.element.querySelector("#syfe-opt-yaml-write-modified") as HTMLSelectElement;
    const optCompactInner = dialog.element.querySelector("#syfe-opt-compact-inner") as HTMLSelectElement;
    const optInsertAttrs = dialog.element.querySelector("#syfe-opt-insert-attrs") as HTMLTextAreaElement;
    const optYamlSortPriority = dialog.element.querySelector("#syfe-opt-yaml-sort-priority") as HTMLInputElement;
    const optYamlSortOther = dialog.element.querySelector("#syfe-opt-yaml-sort-other") as HTMLSelectElement;
    const optYamlSortPriorityStart = dialog.element.querySelector("#syfe-opt-yaml-sort-priority-start") as HTMLSelectElement;
    const optYamlCreatedSource = dialog.element.querySelector("#syfe-opt-yaml-created-source") as HTMLSelectElement;
    const optYamlModifiedSource = dialog.element.querySelector("#syfe-opt-yaml-modified-source") as HTMLSelectElement;
    const optYamlAutoUpdate = dialog.element.querySelector("#syfe-opt-yaml-auto-update") as HTMLSelectElement;
    const optMoveTagsHandle = dialog.element.querySelector("#syfe-opt-move-tags-handle") as HTMLSelectElement;
    const optMoveTagsIgnore = dialog.element.querySelector("#syfe-opt-move-tags-ignore") as HTMLInputElement;
    const splitOptList = (value: string) => Array.from(new Set(value.split(/[\n,，]+/).map(s => s.trim()).filter(Boolean)));
    const renderOptions = () => {
        const opt = cfg.options!;
        optYamlRemove.value = opt.yamlKeysToRemove.join(", ");
        optYamlEscapeKeys.value = opt.forceYamlEscapeKeys.join(", ");
        optYamlEscapeChar.value = opt.forceYamlEscapeChar;
        optYamlArrayStyle.value = opt.yamlArrayDefaultStyle;
        optYamlArraySingle.value = opt.yamlArraySingleKeys.join(", ");
        optYamlArrayMulti.value = opt.yamlArrayMultiKeys.join(", ");
        optMisspellings.value = opt.customMisspellings.join("\n");
        optMisspellFiles.value = opt.autoCorrectExtraFiles.join("\n");
        optBlockquoteStyle.value = opt.blockquoteStyle;
        optStrongStyle.value = opt.strongStyle;
        optEmphasisStyle.value = opt.emphasisStyle;
        optCapitalizeStyle.value = opt.capitalizeHeadingsStyle;
        optQuoteMode.value = opt.quoteStyleMode;
        optOrderedPreserve.value = opt.orderedListPreserveStart ? "true" : "false";
        optHeadingPunct.value = opt.headingTrailingPunctuation;
        optYamlCreatedKey.value = opt.yamlTimestampCreatedKey;
        optYamlModifiedKey.value = opt.yamlTimestampModifiedKey;
        optYamlTimeFormat.value = opt.yamlTimestampFormat;
        optSpaceBeforeChars.value = opt.removeSpaceBeforeChars;
        optSpaceAfterChars.value = opt.removeSpaceAfterChars;
        optYamlTitleKey.value = opt.yamlTitleKey;
        optYamlTitleMode.value = opt.yamlTitleMode;
        optAliasPreserve.value = opt.yamlAliasPreserveStyle ? "true" : "false";
        optAliasArrayStyle.value = opt.yamlAliasArrayStyle;
        optAliasKeepFilename.value = opt.yamlAliasKeepFilenameMatch ? "true" : "false";
        optAliasUseHelper.value = opt.yamlAliasUseHelperKey ? "true" : "false";
        optAliasHelperKey.value = opt.yamlAliasHelperKey;
        optAliasRemoveEmpty.value = opt.yamlAliasRemoveIfEmpty ? "true" : "false";
        optEscapeSingleArrays.value = opt.escapeYamlSingleLineArrays ? "true" : "false";
        optMisspellIgnore.value = opt.misspellIgnoreWords.join(", ");
        optMisspellSkipCaps.value = opt.misspellSkipMultipleCapitals ? "true" : "false";
        optNoBareUris.value = opt.noBareUris ? "true" : "false";
        optInlineFull.value = opt.inlineFieldsFullLineMode;
        optInlineBracket.value = opt.inlineFieldsBracketedMode;
        optInlineExisting.value = opt.inlineFieldsExistingKeys;
        optInlineIgnore.value = opt.inlineFieldsIgnoreKeys.join(", ");
        optYamlUtc.value = opt.yamlTimestampConvertUtc ? "true" : "false";
        optYamlWriteCreated.value = opt.yamlTimestampWriteCreated ? "true" : "false";
        optYamlWriteModified.value = opt.yamlTimestampWriteModified ? "true" : "false";
        optCompactInner.value = opt.compactYamlInnerNewLines ? "true" : "false";
        optInsertAttrs.value = (opt.yamlInsertAttributes || []).join("\n");
        optYamlSortPriority.value = opt.yamlSortPriorityKeys.join(", ");
        optYamlSortOther.value = opt.yamlSortOrderOtherKeys;
        optYamlSortPriorityStart.value = opt.yamlSortPriorityAtStart ? "true" : "false";
        optYamlCreatedSource.value = opt.yamlTimestampCreatedSourceOfTruth;
        optYamlModifiedSource.value = opt.yamlTimestampModifiedSourceOfTruth;
        optYamlAutoUpdate.value = normalizeYamlTimestampAutoUpdate(opt.yamlTimestampUpdateOnFileContentUpdated);
        optMoveTagsHandle.value = opt.moveTagsHandleExisting;
        optMoveTagsIgnore.value = opt.moveTagsIgnore.join(", ");
    };
    const bindOptInput = (el: HTMLInputElement | HTMLTextAreaElement, apply: (value: string) => void) => {
        el.addEventListener("input", () => {
            apply(el.value);
            refresh();
        });
        el.addEventListener("change", () => persist());
    };
    bindOptInput(optYamlRemove, v => { cfg.options!.yamlKeysToRemove = splitOptList(v); });
    bindOptInput(optYamlEscapeKeys, v => { cfg.options!.forceYamlEscapeKeys = splitOptList(v); });
    bindOptInput(optYamlArraySingle, v => { cfg.options!.yamlArraySingleKeys = splitOptList(v); });
    bindOptInput(optYamlArrayMulti, v => { cfg.options!.yamlArrayMultiKeys = splitOptList(v); });
    bindOptInput(optMisspellings, v => { cfg.options!.customMisspellings = v.split(/\r?\n/).map(s => s.trim()).filter(Boolean); });
    optMisspellFiles.addEventListener("input", () => {
        cfg.options!.autoCorrectExtraFiles = optMisspellFiles.value.split(/\r?\n/).map(s => s.trim()).filter(Boolean);
        scheduleExtraMisspellings();
    });
    optMisspellFiles.addEventListener("change", () => persist());
    optYamlEscapeChar.addEventListener("change", () => {
        cfg.options!.forceYamlEscapeChar = optYamlEscapeChar.value === "'" ? "'" : "\"";
        persist();
        refresh();
    });
    optYamlArrayStyle.addEventListener("change", () => {
        const v = optYamlArrayStyle.value;
        cfg.options!.yamlArrayDefaultStyle = v === "single-line" || v === "multi-line" ? v : "preserve";
        persist();
        refresh();
    });
    optBlockquoteStyle.addEventListener("change", () => {
        cfg.options!.blockquoteStyle = optBlockquoteStyle.value === "no-space" ? "no-space" : "space";
        persist();
        refresh();
    });
    optStrongStyle.addEventListener("change", () => {
        const v = optStrongStyle.value;
        cfg.options!.strongStyle = v === "asterisk" || v === "underscore" ? v : "consistent";
        persist();
        refresh();
    });
    optEmphasisStyle.addEventListener("change", () => {
        const v = optEmphasisStyle.value;
        cfg.options!.emphasisStyle = v === "asterisk" || v === "underscore" ? v : "consistent";
        persist();
        refresh();
    });
    optCapitalizeStyle.addEventListener("change", () => {
        const v = optCapitalizeStyle.value;
        cfg.options!.capitalizeHeadingsStyle = v === "all-caps" || v === "first-letter" ? v : "title";
        persist();
        refresh();
    });
    optQuoteMode.addEventListener("change", () => {
        const v = optQuoteMode.value;
        cfg.options!.quoteStyleMode = v === "smart-double" || v === "smart-single" || v === "smart-both" ? v : "straight";
        persist();
        refresh();
    });
    optOrderedPreserve.addEventListener("change", () => {
        cfg.options!.orderedListPreserveStart = optOrderedPreserve.value === "true";
        persist();
        refresh();
    });
    bindOptInput(optHeadingPunct, v => { cfg.options!.headingTrailingPunctuation = v; });
    bindOptInput(optYamlCreatedKey, v => { cfg.options!.yamlTimestampCreatedKey = v; });
    bindOptInput(optYamlModifiedKey, v => { cfg.options!.yamlTimestampModifiedKey = v; });
    bindOptInput(optYamlTimeFormat, v => { cfg.options!.yamlTimestampFormat = v; });
    bindOptInput(optSpaceBeforeChars, v => { cfg.options!.removeSpaceBeforeChars = v; });
    bindOptInput(optSpaceAfterChars, v => { cfg.options!.removeSpaceAfterChars = v; });
    bindOptInput(optYamlTitleKey, v => { cfg.options!.yamlTitleKey = v; });
    bindOptInput(optAliasHelperKey, v => { cfg.options!.yamlAliasHelperKey = v; });
    bindOptInput(optMisspellIgnore, v => { cfg.options!.misspellIgnoreWords = splitOptList(v).map(w => w.toLowerCase()); });
    bindOptInput(optInlineIgnore, v => { cfg.options!.inlineFieldsIgnoreKeys = splitOptList(v); });
    bindOptInput(optMoveTagsIgnore, v => { cfg.options!.moveTagsIgnore = splitOptList(v).map(t => t.replace(/^#+/, "")); });
    const bindSelectOpt = (el: HTMLSelectElement, apply: (value: string) => void) => {
        el.addEventListener("change", () => {
            apply(el.value);
            persist();
            refresh();
        });
    };
    const bindBoolOpt = (el: HTMLSelectElement, apply: (value: boolean) => void) => {
        bindSelectOpt(el, v => apply(v === "true"));
    };
    bindSelectOpt(optYamlTitleMode, v => {
        cfg.options!.yamlTitleMode = v === "filename" || v === "first-h1" ? v : "first-h1-or-filename-if-h1-missing";
    });
    bindBoolOpt(optAliasPreserve, v => { cfg.options!.yamlAliasPreserveStyle = v; });
    bindSelectOpt(optAliasArrayStyle, v => { cfg.options!.yamlAliasArrayStyle = v === "single-line" ? "single-line" : "multi-line"; });
    bindBoolOpt(optAliasKeepFilename, v => { cfg.options!.yamlAliasKeepFilenameMatch = v; });
    bindBoolOpt(optAliasUseHelper, v => { cfg.options!.yamlAliasUseHelperKey = v; });
    bindBoolOpt(optAliasRemoveEmpty, v => { cfg.options!.yamlAliasRemoveIfEmpty = v; });
    bindBoolOpt(optEscapeSingleArrays, v => { cfg.options!.escapeYamlSingleLineArrays = v; });
    bindBoolOpt(optMisspellSkipCaps, v => { cfg.options!.misspellSkipMultipleCapitals = v; });
    bindBoolOpt(optNoBareUris, v => { cfg.options!.noBareUris = v; });
    bindSelectOpt(optInlineFull, v => { cfg.options!.inlineFieldsFullLineMode = v === "leave" ? "leave" : "move-remove"; });
    bindSelectOpt(optInlineBracket, v => {
        cfg.options!.inlineFieldsBracketedMode = ["leave", "move-keep-text", "move-keep-value", "move-remove"].includes(v)
            ? v as "leave" | "move-keep-text" | "move-keep-value" | "move-remove"
            : "leave";
    });
    bindSelectOpt(optInlineExisting, v => {
        cfg.options!.inlineFieldsExistingKeys = v === "merge" || v === "overwrite" ? v : "skip";
    });
    bindBoolOpt(optYamlUtc, v => { cfg.options!.yamlTimestampConvertUtc = v; });
    bindBoolOpt(optYamlWriteCreated, v => { cfg.options!.yamlTimestampWriteCreated = v; });
    bindBoolOpt(optYamlWriteModified, v => { cfg.options!.yamlTimestampWriteModified = v; });
    bindBoolOpt(optCompactInner, v => { cfg.options!.compactYamlInnerNewLines = v; });
    bindOptInput(optInsertAttrs, v => {
        cfg.options!.yamlInsertAttributes = v.split(/\r?\n/).map(s => s.trim()).filter(Boolean)
            .map(line => (line.includes(":") ? line : `${line}:`));
    });
    bindOptInput(optYamlSortPriority, v => { cfg.options!.yamlSortPriorityKeys = splitOptList(v); });
    bindSelectOpt(optYamlSortOther, v => {
        cfg.options!.yamlSortOrderOtherKeys = v === "none" || v === "descending" ? v : "ascending";
    });
    bindBoolOpt(optYamlSortPriorityStart, v => { cfg.options!.yamlSortPriorityAtStart = v; });
    bindSelectOpt(optYamlCreatedSource, v => {
        cfg.options!.yamlTimestampCreatedSourceOfTruth = v === "frontmatter" ? "frontmatter" : "file-system";
    });
    bindSelectOpt(optYamlModifiedSource, v => {
        cfg.options!.yamlTimestampModifiedSourceOfTruth = v === "user-or-linter-edits" ? "user-or-linter-edits" : "file-system";
    });
    bindSelectOpt(optYamlAutoUpdate, v => {
        cfg.options!.yamlTimestampUpdateOnFileContentUpdated = normalizeYamlTimestampAutoUpdate(v);
    });
    bindSelectOpt(optMoveTagsHandle, v => {
        cfg.options!.moveTagsHandleExisting = v === "remove-hashtag" || v === "remove-tag" ? v : "nothing";
    });

    const renderCustom = () => {
        const rules = cfg.customRules || [];
        customListEl.innerHTML = "";
        if (!rules.length) {
            customListEl.innerHTML = `<div class="syfe-linter__custom-empty">还没有自定义规则。可添加如 正则 <code>\\s+$</code> → 空替换 来清理行尾空白。</div>`;
            return;
        }
        rules.forEach((rule, idx) => {
            const item = document.createElement("div");
            item.className = "syfe-linter__custom-item";
            item.dataset.id = rule.id;
            const head = document.createElement("div");
            head.className = "syfe-linter__custom-row";
            const enabledLabel = document.createElement("label");
            enabledLabel.className = "syfe-docclean__chk";
            const enabled = document.createElement("input");
            enabled.type = "checkbox";
            enabled.checked = rule.enabled;
            enabled.dataset.field = "enabled";
            enabled.addEventListener("change", () => {
                rule.enabled = enabled.checked;
                persist();
                refresh();
            });
            const enabledText = document.createElement("span");
            enabledText.textContent = `#${idx + 1} 启用`;
            enabledLabel.append(enabled, enabledText);
            const nameInput = document.createElement("input");
            nameInput.className = "b3-text-field fn__flex-1";
            nameInput.placeholder = "规则名称（可选）";
            nameInput.value = rule.name;
            nameInput.dataset.field = "name";
            nameInput.addEventListener("input", () => {
                rule.name = nameInput.value;
            });
            nameInput.addEventListener("change", () => persist());
            const delBtn = document.createElement("button");
            delBtn.className = "b3-button b3-button--outline";
            delBtn.textContent = "删除";
            delBtn.dataset.act = "del-custom";
            delBtn.addEventListener("click", () => {
                cfg.customRules = (cfg.customRules || []).filter(r => r.id !== rule.id);
                persist();
                renderCustom();
                refresh();
            });
            head.append(enabledLabel, nameInput, delBtn);
            const body = document.createElement("div");
            body.className = "syfe-linter__custom-row";
            const patternInput = document.createElement("input");
            patternInput.className = "b3-text-field syfe-linter__custom-pattern";
            patternInput.placeholder = "正则，如 (foo)\\s+bar";
            patternInput.value = rule.pattern;
            patternInput.dataset.field = "pattern";
            patternInput.addEventListener("input", () => {
                rule.pattern = patternInput.value;
                refresh();
            });
            patternInput.addEventListener("change", () => persist());
            const arrow = document.createElement("span");
            arrow.className = "syfe-linter__custom-arrow";
            arrow.textContent = "→";
            const replacementInput = document.createElement("input");
            replacementInput.className = "b3-text-field fn__flex-1";
            replacementInput.placeholder = "替换为，如 $1";
            replacementInput.value = rule.replacement;
            replacementInput.dataset.field = "replacement";
            replacementInput.addEventListener("input", () => {
                rule.replacement = replacementInput.value;
                refresh();
            });
            replacementInput.addEventListener("change", () => persist());
            const flagsInput = document.createElement("input");
            flagsInput.className = "b3-text-field syfe-linter__custom-flags";
            flagsInput.placeholder = "flags";
            flagsInput.value = rule.flags;
            flagsInput.dataset.field = "flags";
            flagsInput.addEventListener("input", () => {
                rule.flags = flagsInput.value;
                refresh();
            });
            flagsInput.addEventListener("change", () => {
                rule.flags = flagsInput.value;
                persist();
            });
            const codeLabel = document.createElement("label");
            codeLabel.className = "syfe-docclean__chk";
            const codeCb = document.createElement("input");
            codeCb.type = "checkbox";
            codeCb.checked = rule.includeCode;
            codeCb.dataset.field = "includeCode";
            codeCb.addEventListener("change", () => {
                rule.includeCode = codeCb.checked;
                persist();
                refresh();
            });
            const codeText = document.createElement("span");
            codeText.textContent = "含代码块";
            codeLabel.append(codeCb, codeText);
            body.append(patternInput, arrow, replacementInput, flagsInput, codeLabel);
            item.append(head, body);
            customListEl.appendChild(item);
        });
    };
    customPanelEl.querySelector('[data-act="add-custom"]')?.addEventListener("click", () => {
        const rules = cfg.customRules || (cfg.customRules = []);
        let id = `custom-${Date.now().toString(36)}-${rules.length + 1}`;
        while (rules.some(r => r.id === id)) id += "x";
        const rule: LinterCustomRule = {id, name: "", pattern: "", replacement: "", flags: "g", enabled: true, includeCode: false};
        rules.push(rule);
        renderCustom();
        const last = customListEl.querySelector(`[data-id="${id}"] [data-field="pattern"]`) as HTMLInputElement | null;
        last?.focus();
    });

    const groups = new Map<string, typeof LINTER_RULES>();
    for (const rule of LINTER_RULES) {
        const list = groups.get(rule.group) || [];
        list.push(rule);
        groups.set(rule.group, list);
    }
    for (const [group, rules] of groups) {
        const title = document.createElement("div");
        title.className = "syfe-linter__group";
        title.textContent = group;
        rulesEl.appendChild(title);
        const grid = document.createElement("div");
        grid.className = "syfe-linter__grid";
        for (const rule of rules) {
            const label = document.createElement("label");
            label.className = "syfe-docclean__chk";
            label.title = rule.description;
            const input = document.createElement("input");
            input.type = "checkbox";
            input.checked = cfg[rule.id];
            input.dataset.rule = rule.id;
            input.addEventListener("change", () => {
                cfg[rule.id] = input.checked;
                persist();
                refresh();
            });
            const text = document.createElement("span");
            text.textContent = rule.label;
            label.append(input, text);
            grid.appendChild(label);
        }
        rulesEl.appendChild(grid);
    }

    const persist = () => {
        try {
            if (typeof plugin?.saveLinterConfig === "function") void plugin.saveLinterConfig(cfg);
            else void plugin?.saveData?.(CONFIG_KEY, cfg);
        } catch {
            // 保存失败不影响本次格式化
        }
    };

    let extraMisspellLines: string[] = [];
    let extraLoadSeq = 0;
    let extraLoadTimer: number | undefined;

    const refresh = () => {
        const effectiveCfg = extraMisspellLines.length ? withExtraMisspellingLines(cfg, extraMisspellLines) : cfg;
        const result = lintMarkdown(original, effectiveCfg, {fileName: basename(info.path)});
        cleaned = result.text;
        beforeEl.textContent = previewText(original);
        afterEl.textContent = previewText(cleaned);
        const changed = result.changed;
        applyBtn.disabled = !changed;
        const enabled = LINTER_RULES.filter(r => cfg[r.id]).length;
        const customEnabled = (cfg.customRules || []).filter(r => r.enabled && r.pattern.trim()).length;
        const customNote = (cfg.customRules || []).length ? ` · 自定义 ${customEnabled}/${(cfg.customRules || []).length} 条` : "";
        if (changed) {
            const delta = original.length - cleaned.length;
            statusEl.textContent = `${result.beforeLines} → ${result.afterLines} 行，${original.length} → ${cleaned.length} 字符${delta > 0 ? `，减少 ${delta}` : delta < 0 ? `，增加 ${-delta}` : ""} · 已启用 ${enabled}/${LINTER_RULES.length} 条规则${customNote}`;
        } else {
            statusEl.textContent = `没有需要应用的改动 · 已启用 ${enabled}/${LINTER_RULES.length} 条规则${customNote}`;
        }
    };

    const refreshExtraMisspellings = async () => {
        const seq = ++extraLoadSeq;
        const files = (cfg.options?.autoCorrectExtraFiles || []).map(s => s.trim()).filter(Boolean);
        if (!files.length) {
            extraMisspellLines = [];
            if (optMisspellFilesStatus) optMisspellFilesStatus.textContent = "";
            refresh();
            return;
        }
        const result = await loadExtraMisspellings(files, readTextFile);
        if (seq !== extraLoadSeq) return;
        extraMisspellLines = result.lines;
        if (optMisspellFilesStatus) {
            const failNote = result.failed.length ? ` · 失败：${result.failed.map(f => f.path).join("、")}` : "";
            optMisspellFilesStatus.textContent = `已读取 ${result.loaded.length}/${files.length} 个文件，得到 ${result.lines.length} 条纠错${failNote}`;
        }
        refresh();
    };
    const scheduleExtraMisspellings = () => {
        if (extraLoadTimer) window.clearTimeout(extraLoadTimer);
        extraLoadTimer = window.setTimeout(() => {
            extraLoadTimer = undefined;
            void refreshExtraMisspellings();
        }, 180);
    };

    void (async () => {
        try {
            const raw = typeof plugin?.loadLinterConfig === "function" ? await plugin.loadLinterConfig() : await plugin?.loadData?.(CONFIG_KEY);
            if (raw && typeof raw === "object") {
                cfg = normalizeLinterConfig(raw);
                rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
                    input.checked = !!cfg[input.dataset.rule as LinterRuleId];
                });
                renderOptions();
                renderCustom();
                void refreshExtraMisspellings();
            }
        } catch {
            // 使用默认规则
        }
    })();

    const setAllRules = (value: boolean) => {
        for (const rule of LINTER_RULES) cfg[rule.id] = value;
        rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
            input.checked = value;
        });
        persist();
        refresh();
    };
    (dialog.element.querySelector("#syfe-linter-enable-all") as HTMLButtonElement).addEventListener("click", () => setAllRules(true));
    (dialog.element.querySelector("#syfe-linter-disable-all") as HTMLButtonElement).addEventListener("click", () => setAllRules(false));
    (dialog.element.querySelector("#syfe-linter-reset") as HTMLButtonElement).addEventListener("click", () => {
        cfg = defaultLinterConfig();
        rulesEl.querySelectorAll<HTMLInputElement>("input[data-rule]").forEach(input => {
            input.checked = !!cfg[input.dataset.rule as LinterRuleId];
        });
        renderOptions();
        renderCustom();
        persist();
        void refreshExtraMisspellings();
    });
    (dialog.element.querySelector("#syfe-linter-copy") as HTMLButtonElement).addEventListener("click", async () => {
        await copyText(cleaned);
        showMessage("已复制格式化结果", 2000, "info");
    });
    applyBtn.addEventListener("click", async () => {
        if (cleaned === original) return;
        applyBtn.disabled = true;
        try {
            const ok = await tab._applyDocumentText?.(cleaned);
            if (!ok) {
                showMessage("写回失败：页签可能已切换模式，请重新打开笔记格式化", 4000, "error");
                applyBtn.disabled = false;
                return;
            }
            dialog.destroy();
            showMessage("笔记已格式化并保存", 2500, "info");
        } catch (e) {
            showMessage(`写回失败：${(e as Error)?.message || e}`, 5000, "error");
            applyBtn.disabled = false;
        }
    });
    renderCustom();
    refresh();
}