// 「代码编辑器」设置页:把注册表里全部 editor.* 设置项铺成控件。
//
// 这些控件改的就是 settings.json(与 VS Code 的"设置 UI 写 settings.json"一致),
// 所以面板和文件不会打架:面板改完写文件,文件在编辑器里改完保存也会回写面板。
//
// 面板结构由全局设置树(../settings/plugin-settings-dialog.ts)接管后:
// - 「代码编辑器」父页 = buildEditorAllPanel()(工具条 + 全部子组平铺)
// - 每个子分类 = buildEditorGroupPanel(name)(单组)
// 组 DOM 只构建一次并缓存,父页与子页共享同一份(切换时 DOM 移动,不重复构建)。
import {showMessage} from "siyuan";
import {
    GROUP_ORDER,
    SettingDef,
    normalizeValue,
    parseNumberList,
} from "./setting-defs";
import {
    applyEditorOptions,
    flushUserSettings,
    getResolved,
    getSettingsPath,
    openSettingsJsonFile,
    registerSettingsChangedHandler,
    removeUserValue,
    setUserValue,
} from "./user-settings";
import {CODE_RUN_DEFS, EDITOR_DEFS} from "./setting-defs";
import {refreshRunOutputStyles} from "../protyle/code-block-run-output";
import {enumFontFamiliesViaFs} from "./fonts-enum";
import {openPythonEnvPicker} from "../utils/python-envs";
import {maybeRestartForInterpreterChange} from "../utils/python-lsp";

/** 本页渲染的全部设置项:Monaco/编辑器项 + 代码块运行分组(归在代码编辑器页) */
const UI_DEFS: SettingDef[] = [...EDITOR_DEFS, ...CODE_RUN_DEFS];

// 每个控件的"从设置回读"函数,供外部(settings.json 保存后)统一刷新
const syncFns: Array<() => void> = [];
let registered = false;

// 组面板缓存:组 DOM 全生命周期只构建一次(行控件与监听同步保留)
const groupCache = new Map<string, HTMLElement>();

function h(tag: string, className?: string, text?: string): HTMLElement {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined) el.textContent = text;
    return el;
}

/** 值 → 控件显示字符串 */
function toControlText(d: SettingDef, value: any): string {
    if (d.kind === "numberArray") return Array.isArray(value) ? value.join(",") : "";
    if (value === undefined || value === null) return "";
    return String(value);
}

/** 控件字符串 → 值 */
function fromControlText(d: SettingDef, text: string): any {
    if (d.kind === "numberArray") return parseNumberList(text);
    return normalizeValue(d, text);
}

// ---------- 字体族"+"选择器 ----------

// 回退候选:Node 枚举与 queryLocalFonts 都不可用时,
// 用 canvas 测宽从这份常见清单里探测(测不出没进清单的字体,聊胜于无)。
const FONT_CANDIDATES: string[] = [
    "Consolas", "Cascadia Code", "Cascadia Mono", "Courier New", "Lucida Console",
    "JetBrains Mono", "Fira Code", "Fira Mono", "Source Code Pro", "IBM Plex Mono",
    "Roboto Mono", "Ubuntu Mono", "DejaVu Sans Mono", "Inconsolata", "Hack",
    "Victor Mono", "Iosevka", "Maple Mono", "LXGW WenKai", "LXGW WenKai Mono",
    "霞鹜文楷", "霞鹜文楷等宽",
    "Sarasa Mono SC", "Sarasa Term SC", "更纱黑体 Mono", "Menlo", "Monaco",
    "SF Mono", "Andale Mono", "Liberation Mono", "Noto Sans Mono", "Noto Sans Mono CJK SC",
    "Microsoft YaHei Mono", "微软雅黑", "等线", "黑体", "宋体",
];

/** 用 canvas 测宽探测候选字体哪些真的装了(未安装时回退 monospace,宽度与基准一致) */
function detectInstalledFonts(): string[] {
    try {
        const canvas = document.createElement("canvas");
        canvas.width = 300;
        canvas.height = 60;
        const ctx = canvas.getContext("2d");
        if (!ctx) return [];
        // 探测文本:等宽字形密集 + 中文字形,保证等宽字体之间、等宽与 CJK 字体之间有宽度差
        const probe = "mmmwwwiiilll1009一國體";
        const baseW = (() => {
            ctx.font = "48px monospace";
            return ctx.measureText(probe).width;
        })();
        return FONT_CANDIDATES.filter(name => {
            ctx.font = `48px "${name}", monospace`;
            const w = ctx.measureText(probe).width;
            return Math.abs(w - baseW) > 0.5;
        });
    } catch {
        return [];
    }
}

/** 枚举系统全部字体族:
 *  1. Node 侧解析字体文件 name 表(真实全量,不受权限/可见性限制,唯一主力)
 *  2. canvas 测宽探测候选清单(node 模块不可用时的最后防线)
 *  注:不用 queryLocalFonts——实测它在 Electron 放行权限时也只返回部分字体
 *  (用户实机 137 个 vs 文件枚举 209 个),列表反而更残缺,不能当数据源。 */
async function loadFontFamilies(): Promise<string[]> {
    try {
        const fams = await enumFontFamiliesViaFs();
        if (fams.length) return fams;
    } catch {
        // node 模块不可用/解析失败 → 下一级
    }
    return detectInstalledFonts().sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
}

/** 把选中的字体名追加到字体族输入框(带空格的名字自动加引号,逗号分隔) */
function appendFontFamily(input: HTMLInputElement, font: string): void {
    const token = /\s/.test(font) ? `'${font}'` : font;
    const cur = input.value.trim();
    // 已存在(不区分引号)就不重复追加
    const exists = cur.split(",").some(part => part.trim().replace(/^['"]|['"]$/g, "") === font);
    if (exists) {
        showMessage(`字体族里已有 ${font}`, 2000, "info");
        return;
    }
    input.value = cur ? `${cur.replace(/,\s*$/, "")}, ${token}` : token;
    input.dispatchEvent(new Event("change"));
}

// 当前打开的字体选择浮层(同一时间只有一个)
let fontPanel: HTMLElement | null = null;
let fontPanelDismiss: ((e: Event) => void) | null = null;
let fontPickerSeq = 0;

function closeFontPanel(): void {
    fontPickerSeq++;
    if (fontPanelDismiss) {
        document.removeEventListener("mousedown", fontPanelDismiss, true);
        document.removeEventListener("keydown", fontPanelDismiss, true);
        fontPanelDismiss = null;
    }
    fontPanel?.remove();
    fontPanel = null;
}

/** 0.6.1047：关闭字体选择浮层并作废尚未返回的字体枚举请求；设置面板关闭/切到缓存时调用。 */
export function closeEditorFontPanel(): void {
    closeFontPanel();
}

/** 0.6.1047：设置控件当前是否确实可见（面板关闭后 DOM 搬进 display:none 缓存壳，isConnected 仍为 true，需按布局盒判断）。 */
function editorControlVisible(el: HTMLElement | null): boolean {
    return !!el && el.isConnected && el.getClientRects().length > 0;
}

/** 0.6.1047：编辑器字体选择异步枚举生命周期计划。开始需控件可见且为最新请求；加载完成后仍需控件可见且序号未变才允许显示浮层，未知阶段一律拒绝。 */
export type EditorFontPickerPhase = "start" | "loaded";
export function editorFontPickerPlan(visible: boolean, seq: number, latestSeq: number, phase: EditorFontPickerPhase): {proceed: boolean; loadFonts: boolean; showPanel: boolean} {
    const off = {proceed: false, loadFonts: false, showPanel: false};
    if (phase !== "start" && phase !== "loaded") return off;
    if (visible !== true || seq !== latestSeq) return off;
    if (phase === "start") return {proceed: true, loadFonts: true, showPanel: false};
    return {proceed: true, loadFonts: false, showPanel: true};
}

/** 0.6.1047：编辑器恢复默认异步落盘生命周期计划。点击需面板可见；落盘后无论面板是否仍可见都应用编辑器选项并刷新运行样式与控件，但仅在仍可见时提示成功，未知阶段一律拒绝。 */
export type EditorResetDefaultsPhase = "start" | "after-flush";
export function editorResetDefaultsPlan(visible: boolean, phase: EditorResetDefaultsPhase): {proceed: boolean; removeValues: boolean; flush: boolean; applyOptions: boolean; refreshStyles: boolean; refreshUi: boolean; showToast: boolean} {
    const off = {proceed: false, removeValues: false, flush: false, applyOptions: false, refreshStyles: false, refreshUi: false, showToast: false};
    if (phase !== "start" && phase !== "after-flush") return off;
    if (phase === "start") {
        if (visible !== true) return off;
        return {proceed: true, removeValues: true, flush: true, applyOptions: false, refreshStyles: false, refreshUi: false, showToast: false};
    }
    return {proceed: true, removeValues: false, flush: false, applyOptions: true, refreshStyles: true, refreshUi: true, showToast: visible === true};
}

/** 测试用：0.6.1047 编辑器设置字体选择与恢复默认异步收尾在面板关闭/切换后的门控（8 项）。 */
export function editorSettingsAsyncLifecycle1047ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean}>} {
    const fontStartLive = editorFontPickerPlan(true, 2, 2, "start");
    const fontStartHidden = editorFontPickerPlan(false, 2, 2, "start");
    const fontLoadedLive = editorFontPickerPlan(true, 2, 2, "loaded");
    const fontLoadedStale = editorFontPickerPlan(true, 1, 2, "loaded");
    const fontLoadedHidden = editorFontPickerPlan(false, 2, 2, "loaded");
    const resetStartLive = editorResetDefaultsPlan(true, "start");
    const resetStartHidden = editorResetDefaultsPlan(false, "start");
    const resetAfterLive = editorResetDefaultsPlan(true, "after-flush");
    const resetAfterHidden = editorResetDefaultsPlan(false, "after-flush");
    const fontUnknown = editorFontPickerPlan(true, 2, 2, "unknown" as EditorFontPickerPhase);
    const resetUnknown = editorResetDefaultsPlan(true, "unknown" as EditorResetDefaultsPhase);
    const offFont = (p: {proceed: boolean; loadFonts: boolean; showPanel: boolean}): boolean => p.proceed === false && p.loadFonts === false && p.showPanel === false;
    const offReset = (p: {proceed: boolean; removeValues: boolean; flush: boolean; applyOptions: boolean; refreshStyles: boolean; refreshUi: boolean; showToast: boolean}): boolean => p.proceed === false && p.removeValues === false && p.flush === false && p.applyOptions === false && p.refreshStyles === false && p.refreshUi === false && p.showToast === false;
    const checks = [
        {name: "编辑器字体选择面板可见且最新请求时允许开始加载字体", pass: fontStartLive.proceed === true && fontStartLive.loadFonts === true && fontStartLive.showPanel === false},
        {name: "编辑器字体选择面板隐藏或脱离时拒绝开始加载字体", pass: offFont(fontStartHidden)},
        {name: "编辑器字体加载完成时面板可见且仍为最新请求才允许显示浮层", pass: fontLoadedLive.proceed === true && fontLoadedLive.showPanel === true && fontLoadedLive.loadFonts === false},
        {name: "编辑器字体加载期间面板隐藏或再次点击后旧请求不显示浮层", pass: offFont(fontLoadedHidden) && offFont(fontLoadedStale)},
        {name: "编辑器恢复默认点击面板可见时允许移除用户值并触发落盘", pass: resetStartLive.proceed === true && resetStartLive.removeValues === true && resetStartLive.flush === true && resetStartLive.showToast === false},
        {name: "编辑器恢复默认点击时面板隐藏或脱离拒绝开始", pass: offReset(resetStartHidden)},
        {name: "编辑器恢复默认落盘后无论面板是否可见都应用选项并刷新样式与控件", pass: resetAfterLive.applyOptions === true && resetAfterLive.refreshStyles === true && resetAfterLive.refreshUi === true && resetAfterHidden.applyOptions === true && resetAfterHidden.refreshStyles === true && resetAfterHidden.refreshUi === true},
        {name: "编辑器恢复默认落盘后仅面板可见时提示成功，隐藏不提示且未知阶段一律拒绝", pass: resetAfterLive.showToast === true && resetAfterHidden.showToast === false && resetAfterHidden.proceed === true && resetAfterHidden.removeValues === false && resetAfterHidden.flush === false && offFont(fontUnknown) && offReset(resetUnknown)},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

/** 自绘字体选择浮层:搜索框 + 滚动列表(系统字体几百个,思源 Menu 装不下也没搜索)。
 *  点击字体项追加到输入框;点击浮层外或 Esc 关闭。 */
function showFontPanel(input: HTMLInputElement, btn: HTMLElement, families: string[]): void {
    closeFontPanel();
    const panel = h("div", "syfe-es__fontpanel");
    const filter = document.createElement("input");
    filter.className = "b3-text-field";
    filter.type = "text";
    filter.placeholder = `搜索字体(${families.length})…`;
    const listEl = h("div", "syfe-es__fontlist");
    const render = () => {
        const kw = filter.value.trim().toLowerCase();
        listEl.innerHTML = "";
        const hit = families.filter(f => !kw || f.toLowerCase().includes(kw));
        for (const fam of hit.slice(0, 500)) {
            const item = h("div", "b3-list-item b3-list-item--narrow syfe-es__fontitem", fam);
            // 用该字体自身渲染,所见即所得
            item.style.fontFamily = `"${fam}", monospace`;
            item.addEventListener("click", () => {
                appendFontFamily(input, fam);
                closeFontPanel();
            });
            listEl.appendChild(item);
        }
        if (!hit.length) listEl.appendChild(h("div", "syfe-es__fontempty", "无匹配字体"));
    };
    filter.addEventListener("input", render);
    render();
    panel.appendChild(filter);
    panel.appendChild(listEl);
    document.body.appendChild(panel);

    // 定位:按钮下方,右缘对齐按钮(窄屏时左移防溢出)
    const rect = btn.getBoundingClientRect();
    const width = 300;
    panel.style.top = `${rect.bottom + 4}px`;
    panel.style.left = `${Math.max(8, rect.right - width)}px`;

    fontPanel = panel;
    const dismiss = (e: Event) => {
        if (panel.contains(e.target as Node)) return;
        if (e.target === btn) return;
        closeFontPanel();
    };
    // 用同一个函数做 Esc/外点双职责:keydown 时检查 key
    const handler = (e: Event) => {
        if (e instanceof KeyboardEvent) {
            if (e.key === "Escape") {
                e.stopPropagation();
                closeFontPanel();
            }
            return;
        }
        dismiss(e);
    };
    fontPanelDismiss = handler;
    // 延迟到当前点击事件派发完再挂监听,否则本次点击会立即关掉面板
    setTimeout(() => {
        document.addEventListener("mousedown", handler, true);
        document.addEventListener("keydown", handler, true);
    }, 0);
    filter.focus();
}

/** 点击"+"弹出字体选择浮层 */
function openFontPicker(input: HTMLInputElement, btn: HTMLElement): void {
    if (fontPanel) {
        closeFontPanel();
        return;
    }
    const seq = ++fontPickerSeq;
    const start = editorFontPickerPlan(editorControlVisible(btn) && editorControlVisible(input), seq, fontPickerSeq, "start");
    if (!start.proceed || !start.loadFonts) return;
    // queryLocalFonts 需要用户手势+页面可见:调用发生在 click handler 同步起点 ✓
    void loadFontFamilies().then(families => {
        const done = editorFontPickerPlan(editorControlVisible(btn) && editorControlVisible(input), seq, fontPickerSeq, "loaded");
        if (!done.proceed || !done.showPanel) return;
        showFontPanel(input, btn, families);
    });
}

// ---------- 单个设置项 ----------

function buildRow(d: SettingDef): {row: HTMLElement; sync: () => void} {
    const row = h("div", "syfe-es__row");
    row.dataset.key = d.key;
    // 全局设置搜索的匹配文本(键名+标题+说明+分组)
    row.dataset.tags = `${d.key} ${d.title} ${d.description} ${d.group}`.toLowerCase();

    const head = h("div", "syfe-es__head");
    const title = h("div", "syfe-es__title");
    title.appendChild(h("span", "syfe-es__titletext", d.title));
    title.appendChild(h("code", "syfe-es__key", d.key));
    head.appendChild(title);

    let control: HTMLElement;
    let read: () => void;
    let sync: () => void;

    if (d.kind === "boolean") {
        const input = document.createElement("input");
        input.type = "checkbox";
        input.className = "b3-switch";
        control = input;
        read = () => setUserValue(d.key, input.checked);
        sync = () => { input.checked = getResolved(d.key) !== false; };
        input.addEventListener("change", () => {
            read();
            afterChange(d);
        });
    } else if (d.kind === "enum") {
        const sel = document.createElement("select");
        sel.className = "b3-select";
        (d.enum || []).forEach(v => {
            const opt = document.createElement("option");
            opt.value = v;
            opt.textContent = d.enumLabels?.[v] || v;
            sel.appendChild(opt);
        });
        (d.deprecatedEnum || []).forEach(v => {
            const opt = document.createElement("option");
            opt.value = v.value;
            opt.textContent = v.label;
            opt.disabled = true;
            sel.appendChild(opt);
        });
        control = sel;
        read = () => setUserValue(d.key, sel.value);
        sync = () => { sel.value = toControlText(d, getResolved(d.key)); };
        sel.addEventListener("change", () => {
            read();
            afterChange(d);
        });
    } else {
        const input = document.createElement("input");
        input.className = "b3-text-field";
        if (d.kind === "number") {
            input.type = "number";
            if (typeof d.min === "number") input.min = String(d.min);
            if (typeof d.max === "number") input.max = String(d.max);
            if (typeof d.step === "number") input.step = String(d.step);
        } else {
            input.type = "text";
            if (d.placeholder) input.placeholder = d.placeholder;
        }
        if (d.fontPicker) {
            // 字体族:输入框尾部加"+"按钮,弹出系统已安装字体列表选中追加
            // 布局交给 .syfe-es__fontwrap(与其他控件一致收窄、右对齐)
            const wrap = h("div", "syfe-es__fontwrap");
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "b3-button b3-button--text";
            btn.title = "从系统字体列表添加";
            btn.style.padding = "0 6px";
            btn.style.fontSize = "16px";
            btn.style.lineHeight = "1";
            btn.textContent = "+";
            btn.addEventListener("click", () => openFontPicker(input, btn));
            wrap.appendChild(input);
            wrap.appendChild(btn);
            control = wrap;
        } else if (d.envPicker) {
            // Python 解释器:输入框尾部加「选择」按钮,弹出本机环境列表(conda 等)。
            // 复用 fontwrap 布局类 —— 它只是一行 flex 收窄控件,与字体无关。
            const wrap = h("div", "syfe-es__fontwrap");
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "b3-button b3-button--text";
            btn.title = "从本机已安装的 Python 环境中选择(含 conda)";
            btn.style.padding = "0 8px";
            btn.style.fontSize = "12px";
            btn.textContent = "选择";
            btn.addEventListener("click", () => {
                void openPythonEnvPicker(input, btn);
            });
            wrap.appendChild(input);
            wrap.appendChild(btn);
            control = wrap;
        } else {
            control = input;
        }
        read = () => setUserValue(d.key, fromControlText(d, input.value));
        sync = () => { input.value = toControlText(d, getResolved(d.key)); };
        input.addEventListener("change", () => {
            read();
            afterChange(d);
        });
    }

    head.appendChild(control);
    row.appendChild(head);
    row.appendChild(h("div", "syfe-es__desc", d.description));
    syncFns.push(sync);
    sync();
    return {row, sync};
}

/** 改完一项之后:立即对所有已打开的编辑器生效 */
function afterChange(d: SettingDef): void {
    applyEditorOptions();
    // Python 解释器不归 Monaco 管(不进 applyEditorOptions):
    // 与 server 已应用值不同则重启语言服务器,已打开文档自动恢复服务
    if (d.key === "python.pythonPath") {
        void maybeRestartForInterpreterChange();
    }
    // 代码块输出高度/最大高度:立即刷新所有已打开代码块运行面板
    if (d.key.startsWith("codeBlockRun.")) {
        refreshRunOutputStyles();
    }
    // 只有影响布局/字体的项需要提醒重排,Monaco 的 updateOptions 自己会 layout
}

// ---------- 组与页 ----------

/** 编辑器子分类清单(组名 + 项数),供全局设置树生成二级树节点 */
export function getEditorSubgroups(): Array<{name: string; count: number}> {
    const byGroup = new Map<string, number>();
    UI_DEFS.forEach(d => byGroup.set(d.group, (byGroup.get(d.group) || 0) + 1));
    const names = [...byGroup.keys()];
    const ordered = [...GROUP_ORDER.filter(g => byGroup.has(g)), ...names.filter(g => GROUP_ORDER.indexOf(g) < 0)];
    return ordered.map(name => ({name, count: byGroup.get(name) || 0}));
}

/** 构建单个子分类面板(缓存共享;每次调用都返回同一份 DOM) */
export function buildEditorGroupPanel(name: string): HTMLElement {
    let group = groupCache.get(name);
    if (group) {
        // 父页平铺的搜索过滤器会把 display:none 写进这些**共享缓存**的组/行 DOM
        // (见 buildEditorAllPanel 的 input 监听)。之后直接切到本子页时若不复位,
        // 整组连同所有行都是隐藏的 —— 表现为子页内容区一片空白。
        // 代价:平铺页的残留搜索词会暂时失效,下次输入任意字符即全量重算。
        group.style.display = "";
        group.querySelectorAll<HTMLElement>(".syfe-es__row").forEach(r => {
            if (r.style.display === "none") r.style.display = "";
        });
        return group;
    }
    ensureRegistered();
    group = h("div", "syfe-es__group");
    group.dataset.group = name;
    group.appendChild(h("div", "syfe-es__grouptitle", name));
    for (const d of UI_DEFS) {
        if (d.group !== name) continue;
        group.appendChild(buildRow(d).row);
    }
    groupCache.set(name, group);
    return group;
}

function ensureRegistered(): void {
    if (registered) return;
    registered = true;
    registerSettingsChangedHandler(() => refreshEditorSettingsUi());
}

/** 「代码编辑器」父页:工具条(搜索/打开 settings.json/恢复默认) + 全部子组平铺 */
export function buildEditorAllPanel(): HTMLElement {
    ensureRegistered();
    const root = h("div", "syfe-es");

    // 工具条:搜索 / 打开 settings.json / 恢复默认
    const bar = h("div", "syfe-es__bar");
    const search = document.createElement("input");
    search.className = "b3-text-field syfe-es__search";
    search.type = "text";
    search.placeholder = "搜索编辑器设置(键名或中文名)…";
    bar.appendChild(search);

    const openBtn = document.createElement("button");
    openBtn.className = "b3-button b3-button--outline";
    openBtn.textContent = "打开 settings.json";
    openBtn.addEventListener("click", () => {
        void openSettingsJsonFile();
    });
    bar.appendChild(openBtn);

    const resetBtn = document.createElement("button");
    resetBtn.className = "b3-button b3-button--outline";
    resetBtn.textContent = "恢复默认";
    resetBtn.addEventListener("click", () => {
        const start = editorResetDefaultsPlan(editorControlVisible(resetBtn), "start");
        if (!start.proceed) return;
        if (start.removeValues) UI_DEFS.forEach(d => removeUserValue(d.key));
        if (!start.flush) return;
        void flushUserSettings().then(() => {
            const done = editorResetDefaultsPlan(editorControlVisible(resetBtn), "after-flush");
            if (!done.proceed) return;
            if (done.applyOptions) applyEditorOptions();
            if (done.refreshStyles) refreshRunOutputStyles();
            if (done.refreshUi) refreshEditorSettingsUi();
            if (done.showToast) showMessage("代码编辑器设置已恢复默认", 2500, "info");
        });
    });
    bar.appendChild(resetBtn);
    root.appendChild(bar);

    root.appendChild(
        h(
            "div",
            "syfe-es__hint",
            `这里改的就是 settings.json(${getSettingsPath() || "插件存储目录"}),` +
            `两者始终一致;也可以直接打开该文件按 VS Code 的习惯手写。`,
        ),
    );

    // 全部子组平铺(组 DOM 来自缓存,与子页共享)
    const body = h("div", "syfe-es__body syfe-es__body--all");
    const rowsOf = new Map<HTMLElement, Array<HTMLElement>>();
    for (const {name} of getEditorSubgroups()) {
        const group = buildEditorGroupPanel(name);
        rowsOf.set(group, Array.from(group.querySelectorAll<HTMLElement>(".syfe-es__row")));
        body.appendChild(group);
    }
    root.appendChild(body);

    // 父页内搜索过滤:跨组平铺(命中的组显示,组内只留命中行),清空恢复
    search.addEventListener("input", () => {
        const q = search.value.trim().toLowerCase();
        for (const [group, rows] of rowsOf) {
            const groupName = group.dataset.group || "";
            let visible = 0;
            rows.forEach(row => {
                const def = UI_DEFS.find(d => d.key === row.dataset.key);
                const hay = `${row.dataset.key} ${def?.title || ""} ${def?.description || ""} ${groupName}`.toLowerCase();
                const hit = !q || hay.indexOf(q) >= 0;
                row.style.display = hit ? "" : "none";
                if (hit) visible++;
            });
            group.style.display = visible ? "" : "none";
        }
    });

    return root;
}

/** 设置被外部(settings.json)改动后,把面板控件回读到最新值 */
export function refreshEditorSettingsUi(): void {
    syncFns.forEach(fn => {
        try {
            fn();
        } catch {
            // 单个控件回读失败不影响其它
        }
    });
}
