import {Dialog, Menu, showMessage} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {isMobileFrontend} from "../utils/platform";
import {Terminal} from "@xterm/xterm";
import {FitAddon} from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import {TERMINAL_TAB_TYPE, DEFAULT_TERMINAL_SERVER_URL} from "../constants";
import {EditorConfig} from "../types";
import {basename} from "../utils/path";
import {toSystemPath} from "../utils/system-path";
import {getNativeRequire} from "../utils/native-require";
import {spawnBuiltinTerminal, isBuiltinTerminalAvailable, isPtyAvailable, BuiltinTerminalSession} from "../utils/builtin-terminal";
import {writeFile} from "../api/file";
import {
    getTerminalCustomTitle,
    getTerminalHistoryEntry,
    getTerminalProfile,
    MAX_TERMINAL_HISTORY_LINES,
    resolveTerminalAppearance,
    saveTerminalHistoryEntry,
    setTerminalCustomTitle,
    terminalHistoryKey,
    type TerminalAppearance,
    type TerminalProfile,
} from "../utils/terminal-profiles";
import {
    applyTerminalKeymap,
    findTerminalKeymap,
    getEffectiveTerminalKeymaps,
    getTerminalPlatform,
} from "../utils/terminal-keymaps";

// 终端 Tab 所需的插件接口
export interface IPluginForTerminalTab {
    app: any;
    name: string;
    config: EditorConfig;
    getOpenedTab(): { [key: string]: any[] };
    openMarkdown?(path: string): void;
}

export interface TerminalFindMatch {
    row: number;
    col: number;
    length: number;
    line: string;
}

export interface TerminalFindController {
    open(query?: string, caseSensitive?: boolean): TerminalFindState;
    next(): TerminalFindState;
    prev(): TerminalFindState;
    close(): TerminalFindState;
    state(): TerminalFindState;
}

export interface TerminalFindState {
    visible: boolean;
    query: string;
    caseSensitive: boolean;
    count: number;
    index: number;
    status: string;
}

// 终端 Tab 实例上附加的字段
interface TerminalTabInstance {
    element: HTMLElement;
    data: { cwd?: string; shell?: string; profileId?: string };
    parent?: { updateTitle?: (t: string) => void; close?: () => void; headElement?: HTMLElement };
    _cwd?: string;
    // 本终端的 shell 覆盖("":跟随全局设置);dock 加号菜单按 shell/配置新建时传入
    _shellOverride?: string;
    _profileId?: string;
    _profile?: TerminalProfile | null;
    _appearance?: TerminalAppearance;
    _term?: Terminal;
    _fit?: FitAddon;
    // 服务模式
    _ws?: WebSocket;
    _reconnectTimer?: number;
    // 内置模式
    _builtinSession?: BuiltinTerminalSession;
    // 通用
    _disposables?: Array<() => void>;
    _resizeObserver?: ResizeObserver;
    _statusEl?: HTMLElement;
    _container?: HTMLElement;
    _findBar?: HTMLElement;
    _findInput?: HTMLInputElement;
    _findStatusEl?: HTMLElement;
    _findCaseEl?: HTMLInputElement;
    _findMatches?: TerminalFindMatch[];
    _findIndex?: number;
    _findVisible?: boolean;
    _findCaseSensitive?: boolean;
    _findController?: TerminalFindController;
    _historyKey?: string;
    _historyTimer?: number;
    _customTitle?: string;
    _restart?: () => void;
    _useBuiltin?: boolean;
    _linkProviderReady?: boolean;
    _markdownLinkProvider?: { provideLinks(line: number, cb: (links: any[] | undefined) => void): void };
    _stabilityAddonsReady?: boolean;
    _closed?: boolean;
    _plugin?: IPluginForTerminalTab;
}

const activeTerminalInstances = new Set<TerminalTabInstance>();
let lastActiveTerminal: TerminalTabInstance | null = null;

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// 推断插件在磁盘上的目录,供 node-pty 定位其预构建二进制。
function guessPluginDir(): string {
    try {
        const ws = (window as any).siyuan?.config?.system?.workspaceDir;
        if (ws) {
            const req = getNativeRequire();
            const p = req ? (req("path") as typeof import("path")) : null;
            const join = (a: string, b: string) => (p ? p.join(a, b) : `${a}/${b}`);
            return join(ws, join("data", join("plugins", "siyuan-virtual-tree")));
        }
    } catch {
        // ignore
    }
    return "";
}

// 更新连接状态指示器
function setStatus(self: TerminalTabInstance, status: string, text: string): void {
    if (self._statusEl) {
        self._statusEl.dataset.status = status;
        self._statusEl.textContent = text;
    }
}

// 顶部状态栏(目录 / 连接状态 / 后端类型 / 重启按钮)默认隐藏:连接成功后这行
// 基本没有信息量,还占掉一整行终端高度。设置里可开,改完立即同步已打开的页签。
function setHeaderVisible(self: TerminalTabInstance, visible: boolean): void {
    const header = self.element?.querySelector(".syfe-terminal__header") as HTMLElement | null;
    if (header) header.style.display = visible ? "" : "none";
}

function setActiveTerminal(self: TerminalTabInstance | null): void {
    if (self && !self._closed) lastActiveTerminal = self;
}

/** 设置保存后调用:让所有已打开的终端页签立即跟随显隐配置 */
export function applyTerminalStatusBarVisibility(plugin: IPluginForTerminalTab): void {
    const visible = plugin.config.terminalShowStatusBar === true;
    for (const inst of activeTerminalInstances) {
        setHeaderVisible(inst, visible);
    }
    for (const inst of plugin.getOpenedTab()[TERMINAL_TAB_TYPE] || []) {
        setHeaderVisible(inst as TerminalTabInstance, visible);
    }
}

/** 设置保存后调用:让所有已打开的终端立即应用字号/字体/光标/配色/回滚设置 */
export function applyTerminalAppearance(plugin: IPluginForTerminalTab): void {
    for (const inst of activeTerminalInstances) {
        if (inst._closed || !inst._term) continue;
        const appearance = resolveTerminalAppearance(plugin.config, inst._profile);
        inst._appearance = appearance;
        try {
            const term = inst._term;
            const options = term.options as any;
            options.fontSize = appearance.fontSize;
            options.fontFamily = appearance.fontFamily;
            options.cursorStyle = appearance.cursorStyle;
            options.cursorBlink = appearance.cursorBlink;
            options.scrollback = appearance.scrollback;
            options.theme = appearance.theme;
            term.options = options;
            const rootEl = inst.element?.querySelector(".syfe-terminal") as HTMLElement | null;
            if (rootEl) rootEl.style.background = appearance.theme.background || "#1e1e1e";
            inst._fit?.fit();
        } catch {
            // 忽略已销毁实例的刷新异常
        }
    }
}

/** 终端基础标题：手动重命名 > profile 名称 > cwd basename。 */
function terminalBaseTitle(self: TerminalTabInstance): string {
    if (self._customTitle) return self._customTitle;
    if (self._profile?.name) return self._profile.name;
    const cwd = self._cwd || self.data?.cwd || "/data";
    return basename(cwd) || cwd;
}

function terminalTabDisplayTitle(self: TerminalTabInstance): string {
    const base = terminalBaseTitle(self);
    return self._plugin?.config?.terminalShowTitlePrefix === true ? `终端: ${base}` : base;
}

function refreshTerminalTitle(self: TerminalTabInstance): void {
    const titleEl = self.element?.querySelector(".syfe-terminal__title") as HTMLElement | null;
    if (titleEl) titleEl.textContent = terminalBaseTitle(self);
    try {
        self.parent?.updateTitle?.(terminalTabDisplayTitle(self));
    } catch {
        // 页签可能已销毁
    }
}

/** 设置保存后同步标题前缀到已打开的终端 */
export function applyTerminalTitleSettings(plugin: IPluginForTerminalTab): void {
    for (const inst of activeTerminalInstances) {
        if (!inst._closed) refreshTerminalTitle(inst);
    }
    for (const inst of plugin.getOpenedTab()[TERMINAL_TAB_TYPE] || []) {
        refreshTerminalTitle(inst as TerminalTabInstance);
    }
}

/** 重命名终端（空字符串清除自定义标题恢复自动标题），持久化并按历史 key 同步同类终端 */
export function renameTerminalInstance(self: TerminalTabInstance, title: string): void {
    const clean = String(title ?? "").trim();
    const key = self._historyKey || "";
    self._customTitle = clean;
    if (key) setTerminalCustomTitle(key, clean);
    refreshTerminalTitle(self);
    if (key) {
        for (const inst of activeTerminalInstances) {
            if (inst === self || inst._closed || inst._historyKey !== key) continue;
            inst._customTitle = clean;
            refreshTerminalTitle(inst);
        }
    }
}

// 打开终端 Tab(同工作目录+同 shell/配置去重;profileId 优先于 shellOverride)
export function openTerminalTab(plugin: IPluginForTerminalTab, cwd?: string, shellOverride?: string, profileId?: string): void {
    if (isMobileFrontend()) {
        showMessage("移动端不支持内置终端(需要 Node 与 node-pty)", 4000, "info");
        return;
    }
    const profile = profileId ? getTerminalProfile(profileId) : null;
    const targetCwd = cwd || profile?.cwd || plugin.config.fileTreeRoot || "/data";
    const targetShell = profile?.shell || shellOverride || "";
    const targetProfileId = profile?.id || "";
    const opened = plugin.getOpenedTab()[TERMINAL_TAB_TYPE] || [];
    const existing = opened.find((c: any) =>
        c?.data?.cwd === targetCwd
        && (c?.data?.shell || "") === targetShell
        && (c?.data?.profileId || "") === targetProfileId,
    );
    if (existing) {
        const tab = (existing as any).parent;
        if (tab?.headElement) {
            (tab.headElement as HTMLElement).click();
        }
        return;
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + TERMINAL_TAB_TYPE,
            icon: "iconTerminal",
            title: profile ? `终端 · ${profile.name}` : targetShell ? `终端 · ${targetShell}` : "终端",
            data: {cwd: targetCwd, shell: targetShell, profileId: targetProfileId},
        },
    } as any);
}

function writeTerminal(self: TerminalTabInstance, data: string): void {
    if (self._closed || !self._term) return;
    self._term.write(data);
    scheduleHistorySave(self);
}

function sendTerminalInput(self: TerminalTabInstance, data: string, useBuiltin: boolean): void {
    if (useBuiltin) {
        if (self._builtinSession?.backend === "pty") {
            // 真 PTY:原样发送即可,回车就是 \r(转成 \r\n 会多出空行)
            self._builtinSession.write(data);
        } else {
            // 管道模式:Windows shell(cmd/powershell)按行读 stdin,
            // 需要把 xterm 的 \r 转成 \r\n 才认为是一次回车
            const normalized = data.replace(/\r/g, "\r\n");
            self._builtinSession?.write(normalized);
        }
    } else if (self._ws && self._ws.readyState === WebSocket.OPEN) {
        self._ws.send(JSON.stringify({type: "input", data}));
    }
    scheduleHistorySave(self);
}

/** 把终端缓冲区导出为纯文本行；maxLines 取末尾 N 行 */
export function serializeTerminalBuffer(term: Terminal, maxLines = MAX_TERMINAL_HISTORY_LINES): string[] {
    const buf = term.buffer.active;
    const lines: string[] = [];
    const total = buf.length;
    for (let i = 0; i < total; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        lines.push(line.translateToString(true));
    }
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    const limit = maxLines > 0 ? maxLines : MAX_TERMINAL_HISTORY_LINES;
    return lines.length > limit ? lines.slice(-limit) : lines;
}

/** 在终端全缓冲区(含 scrollback)中查找，返回绝对 buffer 行坐标 */
export function findTerminalMatches(term: Terminal, query: string, caseSensitive = false): TerminalFindMatch[] {
    const q = String(query || "");
    if (!q) return [];
    const needle = caseSensitive ? q : q.toLowerCase();
    const buf = term.buffer.active;
    const out: TerminalFindMatch[] = [];
    for (let row = 0; row < buf.length; row++) {
        const line = buf.getLine(row);
        if (!line) continue;
        const text = line.translateToString(true);
        if (!text) continue;
        const hay = caseSensitive ? text : text.toLowerCase();
        let from = 0;
        while (from <= hay.length) {
            const idx = hay.indexOf(needle, from);
            if (idx < 0) break;
            out.push({row, col: idx, length: q.length, line: text});
            from = idx + Math.max(1, needle.length);
            if (out.length >= 2000) return out;
        }
    }
    return out;
}

function persistTerminalHistory(self: TerminalTabInstance, immediate = false): void {
    if (!self._historyKey || !self._term || self._closed) return;
    const lines = serializeTerminalBuffer(self._term, MAX_TERMINAL_HISTORY_LINES);
    if (!lines.length) return;
    void saveTerminalHistoryEntry({
        key: self._historyKey,
        cwd: self._cwd || "/data",
        shell: self._shellOverride || "auto",
        profileId: self._profileId || undefined,
        lines,
        updatedAt: Date.now(),
    }, immediate);
}

function scheduleHistorySave(self: TerminalTabInstance): void {
    if (self._closed || !self._historyKey || self._plugin?.config?.terminalRestoreHistory === false) return;
    if (self._historyTimer) clearTimeout(self._historyTimer);
    self._historyTimer = window.setTimeout(() => {
        self._historyTimer = undefined;
        persistTerminalHistory(self, false);
    }, 450);
}

async function restoreTerminalHistory(self: TerminalTabInstance): Promise<void> {
    if (!self._term || !self._historyKey) return;
    if (self._plugin?.config?.terminalRestoreHistory === false) return;
    try {
        const entry = await getTerminalHistoryEntry(self._historyKey);
        if (!entry || !entry.lines.length || self._closed || !self._term) return;
        writeTerminal(self, "\x1b[90m[已恢复上次终端历史]\x1b[0m\r\n");
        for (const line of entry.lines) self._term.writeln(line);
        writeTerminal(self, "\x1b[90m[— 新会话 —]\x1b[0m\r\n");
    } catch (e) {
        console.warn("[terminal] 恢复终端历史失败:", e);
    }
}

function closeFind(self: TerminalTabInstance): TerminalFindState {
    self._findVisible = false;
    if (self._findBar) self._findBar.hidden = true;
    try {
        self._term?.clearSelection();
    } catch {
        // ignore
    }
    return getFindState(self);
}

function getFindState(self: TerminalTabInstance): TerminalFindState {
    const matches = self._findMatches || [];
    const count = matches.length;
    const index = count ? Math.max(0, Math.min(count - 1, self._findIndex || 0)) : -1;
    const status = self._findStatusEl?.textContent || (count ? `${index + 1}/${count}` : "0/0");
    return {
        visible: !!self._findVisible,
        query: self._findInput?.value || "",
        caseSensitive: !!self._findCaseEl?.checked,
        count,
        index,
        status,
    };
}

function jumpToFindIndex(self: TerminalTabInstance, index: number): void {
    const term = self._term;
    const matches = self._findMatches || [];
    if (!term || !matches.length) {
        self._findIndex = -1;
        if (self._findStatusEl) self._findStatusEl.textContent = "无结果";
        return;
    }
    self._findIndex = ((index % matches.length) + matches.length) % matches.length;
    const hit = matches[self._findIndex];
    try {
        term.scrollToLine(hit.row);
        term.select(hit.col, hit.row, hit.length);
    } catch {
        // ignore
    }
    if (self._findStatusEl) self._findStatusEl.textContent = `${self._findIndex + 1}/${matches.length}`;
}

function refreshFind(self: TerminalTabInstance, resetIndex = true): void {
    const term = self._term;
    const query = self._findInput?.value || "";
    const caseSensitive = !!self._findCaseEl?.checked;
    self._findCaseSensitive = caseSensitive;
    if (!term || !query) {
        self._findMatches = [];
        self._findIndex = -1;
        try {
            term?.clearSelection();
        } catch {
            // ignore
        }
        if (self._findStatusEl) self._findStatusEl.textContent = query ? "无结果" : "0/0";
        return;
    }
    self._findMatches = findTerminalMatches(term, query, caseSensitive);
    const oldIndex = resetIndex ? 0 : (self._findIndex ?? 0);
    if (!self._findMatches.length) {
        self._findIndex = -1;
        if (self._findStatusEl) self._findStatusEl.textContent = "无结果";
        return;
    }
    jumpToFindIndex(self, oldIndex);
}

function openFind(self: TerminalTabInstance, query?: string, caseSensitive?: boolean): TerminalFindState {
    setActiveTerminal(self);
    self._findVisible = true;
    if (self._findBar) self._findBar.hidden = false;
    if (self._findInput) {
        if (typeof query === "string") self._findInput.value = query;
        if (typeof caseSensitive === "boolean" && self._findCaseEl) self._findCaseEl.checked = caseSensitive;
        setTimeout(() => {
            try {
                self._findInput?.focus();
                self._findInput?.select();
            } catch {
                // ignore
            }
        }, 0);
    }
    refreshFind(self, true);
    return getFindState(self);
}

function installFindUi(self: TerminalTabInstance): TerminalFindController {
    const controller: TerminalFindController = {
        open(query?: string, caseSensitive?: boolean) {
            return openFind(self, query, caseSensitive);
        },
        next() {
            if (!self._findVisible) return openFind(self);
            refreshFind(self, false);
            jumpToFindIndex(self, (self._findIndex ?? -1) + 1);
            return getFindState(self);
        },
        prev() {
            if (!self._findVisible) return openFind(self);
            refreshFind(self, false);
            jumpToFindIndex(self, (self._findIndex ?? 0) - 1);
            return getFindState(self);
        },
        close() {
            return closeFind(self);
        },
        state() {
            return getFindState(self);
        },
    };
    self._findController = controller;
    const bar = self._findBar;
    const input = self._findInput;
    const closeBtn = bar?.querySelector('[data-find-action="close"]') as HTMLButtonElement | null;
    const prevBtn = bar?.querySelector('[data-find-action="prev"]') as HTMLButtonElement | null;
    const nextBtn = bar?.querySelector('[data-find-action="next"]') as HTMLButtonElement | null;
    const caseEl = self._findCaseEl;
    if (input) {
        const onInput = () => refreshFind(self, true);
        input.addEventListener("input", onInput);
        input.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                if (e.shiftKey) controller.prev();
                else controller.next();
            } else if (e.key === "Escape") {
                e.preventDefault();
                controller.close();
            }
        });
        self._disposables?.push(() => input.removeEventListener("input", onInput));
    }
    if (caseEl) {
        const onChange = () => refreshFind(self, true);
        caseEl.addEventListener("change", onChange);
        self._disposables?.push(() => caseEl.removeEventListener("change", onChange));
    }
    closeBtn?.addEventListener("click", () => controller.close());
    prevBtn?.addEventListener("click", () => controller.prev());
    nextBtn?.addEventListener("click", () => controller.next());
    return controller;
}

function copyTerminalSelection(self: TerminalTabInstance): boolean {
    const text = self._term?.getSelection() || "";
    if (!text) return false;
    try {
        void navigator.clipboard.writeText(text).catch(() => undefined);
    } catch {
        // ignore
    }
    return true;
}

function pasteIntoTerminal(self: TerminalTabInstance, useBuiltin: boolean): void {
    try {
        void navigator.clipboard.readText().then((text) => {
            if (!text || self._closed) return;
            if (self._term) self._term.paste(text);
            else sendTerminalInput(self, text, useBuiltin);
        }).catch(() => {
            showMessage("无法读取剪贴板", 2000, "error");
        });
    } catch {
        // ignore
    }
}

export function buildTerminalTranscript(self: TerminalTabInstance, maxLines = MAX_TERMINAL_HISTORY_LINES): string {
    if (!self._term) return "";
    const lines = serializeTerminalBuffer(self._term, maxLines);
    return lines.length ? lines.join("\n") + "\n" : "";
}

const TERMINAL_HTML_FG = "#d4d4d4";
const TERMINAL_HTML_BG = "#111111";
const ANSI_16_COLORS = [
    "#000000", "#cd3131", "#0dbc79", "#e5e510", "#2472c8", "#bc3fbc", "#11a8cd", "#e5e5e5",
    "#666666", "#f14c4c", "#23d18b", "#f5f543", "#3b8eea", "#d670d6", "#29b8db", "#ffffff",
];

function rgbToHex(r: number, g: number, b: number): string {
    const hex = (n: number) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, "0");
    return `#${hex(r)}${hex(g)}${hex(b)}`;
}

function ansi256ToHex(index: number): string {
    if (index < 16) return ANSI_16_COLORS[index] || TERMINAL_HTML_FG;
    if (index < 232) {
        const n = index - 16;
        const steps = [0, 95, 135, 175, 215, 255];
        return rgbToHex(steps[Math.floor(n / 36) % 6], steps[Math.floor(n / 6) % 6], steps[n % 6]);
    }
    const v = 8 + (index - 232) * 10;
    return rgbToHex(v, v, v);
}

function cellColor(cell: any, which: "fg" | "bg"): string | null {
    try {
        const isDefault = which === "fg" ? cell.isFgDefault?.() : cell.isBgDefault?.();
        if (isDefault !== false) return null;
        const isRGB = which === "fg" ? cell.isFgRGB?.() : cell.isBgRGB?.();
        const isPalette = which === "fg" ? cell.isFgPalette?.() : cell.isBgPalette?.();
        const raw = Number(which === "fg" ? cell.getFgColor?.() : cell.getBgColor?.());
        if (!Number.isFinite(raw)) return null;
        if (isRGB) return rgbToHex((raw >> 16) & 255, (raw >> 8) & 255, raw & 255);
        if (isPalette) return ansi256ToHex(raw);
    } catch {
        // 旧版/异常 cell 忽略颜色
    }
    return null;
}

function terminalCellStyle(cell: any): string {
    let style = "";
    let fg = cellColor(cell, "fg");
    let bg = cellColor(cell, "bg");
    if (cell.isInverse?.()) {
        const nextFg = bg ?? TERMINAL_HTML_BG;
        const nextBg = fg ?? TERMINAL_HTML_FG;
        fg = nextFg;
        bg = nextBg;
    }
    if (cell.isBold?.()) style += "font-weight:700;";
    if (cell.isItalic?.()) style += "font-style:italic;";
    if (cell.isDim?.()) style += "opacity:.65;";
    const decorations: string[] = [];
    if (cell.isUnderline?.()) decorations.push("underline");
    if (cell.isStrikethrough?.()) decorations.push("line-through");
    if (decorations.length) style += `text-decoration:${decorations.join(" ")};`;
    if (fg) style += `color:${fg};`;
    if (bg) style += `background-color:${bg};`;
    return style;
}

function bufferLineToHtml(line: any): string {
    const cells: Array<{cell: any; text: string}> = [];
    const length = Number(line?.length) || 0;
    for (let x = 0; x < length; x++) {
        const cell = line.getCell?.(x);
        if (!cell) continue;
        const width = cell.getWidth?.();
        if (width === 0) continue;
        cells.push({cell, text: String(cell.getChars?.() ?? "") || " "});
    }
    let end = cells.length;
    while (end > 0 && !cells[end - 1].text.trim()) end--;
    let html = "";
    let currentStyle = "";
    let currentText = "";
    const flush = () => {
        if (!currentText) return;
        html += currentStyle
            ? `<span style="${currentStyle}">${escapeHTML(currentText)}</span>`
            : escapeHTML(currentText);
        currentText = "";
    };
    for (let i = 0; i < end; i++) {
        const {cell, text} = cells[i];
        const style = terminalCellStyle(cell);
        if (style !== currentStyle) {
            flush();
            currentStyle = style;
        }
        currentText += text;
    }
    flush();
    return html;
}

/** 把终端回滚缓冲区导出为保留 ANSI 配色/粗斜体/下划线/反显的独立 HTML（参考 terminal Save as HTML）。 */
export function buildTerminalTranscriptHtml(self: TerminalTabInstance, maxLines = 100000): string {
    if (!self._term) return "";
    const buf = self._term.buffer.active;
    const rows: Array<{html: string; blank: boolean; wrapped: boolean}> = [];
    for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        if (!line) continue;
        const blank = !String(line.translateToString?.(true) ?? "").trim();
        rows.push({html: blank ? "" : bufferLineToHtml(line), blank, wrapped: !!line.isWrapped});
    }
    while (rows.length && rows[rows.length - 1].blank) rows.pop();
    if (!rows.length) return "";
    const logical: string[] = [];
    for (const row of rows) {
        if (row.wrapped && logical.length) {
            if (row.html) logical[logical.length - 1] += row.html;
        } else {
            logical.push(row.html);
        }
    }
    const limit = maxLines > 0 ? maxLines : 100000;
    const lines = logical.length > limit ? logical.slice(-limit) : logical;
    if (!lines.length) return "";
    const rawTitle = self._customTitle || self._profile?.name || basename(self._cwd || self.data?.cwd || "/data") || "终端";
    const title = escapeHTML(rawTitle);
    const exportedAt = new Date().toLocaleString("zh-CN", {hour12: false});
    const body = lines.map(line => `<div class="term-line">${line || "<br>"}</div>`).join("\n");
    return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - 终端历史</title>
<style>
html, body { margin: 0; padding: 0; background: ${TERMINAL_HTML_BG}; }
body { color: ${TERMINAL_HTML_FG}; padding: 16px; }
.term-wrap { max-width: 100%; overflow-x: auto; }
.term-lines {
    margin: 0; padding: 0; color: ${TERMINAL_HTML_FG}; background: ${TERMINAL_HTML_BG};
    font-family: "Cascadia Mono", "Consolas", "SFMono-Regular", "Menlo", "DejaVu Sans Mono", monospace;
    font-size: 13px; line-height: 1.38; tab-size: 4; white-space: pre;
}
.term-line { min-height: 1.38em; }
.term-footer { margin-top: 12px; color: #888; font: 11px/1.5 system-ui, sans-serif; }
</style>
</head>
<body>
<div class="term-wrap"><div class="term-lines" role="log" aria-label="${title}">${body}</div></div>
<div class="term-footer">siyuan-virtual-tree · 终端快照 · ${escapeHTML(exportedAt)}</div>
</body>
</html>`;
}

export async function saveTerminalTranscriptToFile(self: TerminalTabInstance, path: string): Promise<string> {
    const text = buildTerminalTranscript(self, 100000);
    if (!text) throw new Error("终端当前没有可保存的内容");
    const normalized = String(path || "").trim().startsWith("/") ? String(path).trim() : `/data/${String(path || "").trim() || "terminal-history.txt"}`;
    await writeFile(normalized, text);
    return normalized;
}

export async function saveTerminalTranscriptHtmlToFile(self: TerminalTabInstance, path: string): Promise<string> {
    const html = buildTerminalTranscriptHtml(self, 100000);
    if (!html) throw new Error("终端当前没有可保存的内容");
    let normalized = String(path || "").trim() || "terminal-history.html";
    if (!normalized.startsWith("/")) normalized = `/data/${normalized}`;
    if (!/\.html?$/i.test(normalized)) normalized += ".html";
    await writeFile(normalized, html);
    return normalized;
}

type TerminalSaveFormat = "text" | "html";

function openSaveHistoryDialog(self: TerminalTabInstance, initialFormat: TerminalSaveFormat = "text"): void {
    if (!self._term) {
        showMessage("终端尚未初始化", 2000, "error");
        return;
    }
    const count = serializeTerminalBuffer(self._term, 100000).length;
    if (!count) {
        showMessage("终端当前没有可保存的内容", 2500, "info");
        return;
    }
    const d = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
    let format: TerminalSaveFormat = initialFormat;
    const ext = () => format === "html" ? "html" : "txt";
    const defaultBase = `/data/terminal-history-${stamp}`;
    const defaultPath = `${defaultBase}.${ext()}`;
    const descFor = () => format === "html"
        ? `将导出全部回滚缓冲区（保留 ANSI 配色/粗斜体/下划线/反显）为独立 HTML，共 ${count} 行。`
        : `将导出全部回滚缓冲区文本，共 ${count} 行。`;
    const dialog = new Dialog({
        title: initialFormat === "html" ? "保存终端历史为 HTML" : "保存终端历史为文件",
        content: `<div class="b3-dialog__content">
            <div class="b3-dialog__form">
                <label class="b3-label">保存格式</label>
                <select class="b3-select fn__block syfe-terminal__save-format">
                    <option value="text"${format === "text" ? " selected" : ""}>纯文本 (.txt)</option>
                    <option value="html"${format === "html" ? " selected" : ""}>HTML (.html，保留终端配色)</option>
                </select>
                <label class="b3-label">保存路径（/data 下相对路径或完整路径）</label>
                <input class="b3-text-field fn__block syfe-terminal__save-path" value="${escapeHTML(defaultPath)}">
                <div class="b3-label__text syfe-terminal__save-desc">${escapeHTML(descFor())}</div>
            </div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel">取消</button>
            <button class="b3-button b3-button--text">保存</button>
        </div>`,
    });
    const formatSelect = dialog.element.querySelector(".syfe-terminal__save-format") as HTMLSelectElement;
    const pathInput = dialog.element.querySelector(".syfe-terminal__save-path") as HTMLInputElement;
    const descEl = dialog.element.querySelector(".syfe-terminal__save-desc") as HTMLElement;
    const cancelBtn = dialog.element.querySelector(".b3-button--cancel") as HTMLButtonElement;
    const saveBtn = dialog.element.querySelector(".b3-button--text") as HTMLButtonElement;
    formatSelect?.addEventListener("change", () => {
        const next = formatSelect.value === "html" ? "html" : "text";
        if (next === format) return;
        format = next;
        const current = pathInput?.value.trim() || defaultPath;
        const base = current.replace(/\.(?:txt|html?)$/i, "") || defaultBase;
        if (pathInput) pathInput.value = `${base}.${ext()}`;
        if (descEl) descEl.textContent = descFor();
    });
    cancelBtn?.addEventListener("click", () => dialog.destroy());
    saveBtn?.addEventListener("click", async () => {
        const target = pathInput?.value.trim() || defaultPath;
        saveBtn.disabled = true;
        try {
            const saved = format === "html"
                ? await saveTerminalTranscriptHtmlToFile(self, target)
                : await saveTerminalTranscriptToFile(self, target);
            dialog.destroy();
            showMessage(`终端历史已保存：${saved}`, 3000, "info");
        } catch (e: any) {
            saveBtn.disabled = false;
            showMessage(`保存失败：${e?.message || e}`, 3000, "error");
        }
    });
}

function openTerminalRenameDialog(self: TerminalTabInstance): void {
    const autoTitle = self._profile?.name || basename(self._cwd || self.data?.cwd || "/data") || "终端";
    const dialog = new Dialog({
        title: "重命名终端",
        content: `<div class="b3-dialog__content">
            <div class="b3-dialog__form">
                <label class="b3-label">终端名称（留空恢复自动标题）</label>
                <input class="b3-text-field fn__block syfe-terminal__rename-input" value="${escapeHTML(self._customTitle || "")}" placeholder="${escapeHTML(autoTitle)}">
                <div class="b3-label__text">自定义标题会应用到当前终端页签并记住，重新打开同一配置/目录的终端后仍会恢复。</div>
            </div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel">取消</button>
            <button class="b3-button b3-button--text">确定</button>
        </div>`,
    });
    const input = dialog.element.querySelector(".syfe-terminal__rename-input") as HTMLInputElement;
    const cancelBtn = dialog.element.querySelector(".b3-button--cancel") as HTMLButtonElement;
    const okBtn = dialog.element.querySelector(".b3-button--text") as HTMLButtonElement;
    const submit = () => {
        renameTerminalInstance(self, input?.value || "");
        dialog.destroy();
    };
    cancelBtn?.addEventListener("click", () => dialog.destroy());
    okBtn?.addEventListener("click", submit);
    input?.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
            e.preventDefault();
            submit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            dialog.destroy();
        }
    });
    window.setTimeout(() => {
        input?.focus();
        input?.select();
    }, 0);
}

// 终端缓冲区里识别库内 Markdown 路径（对齐参考 terminal 的 VaultFileLinksAddon）：
//   1. 圆括号包裹（允许空格）：(notes/My File.md)
//   2. 裸路径（不含空白）：notes/some/file.md
export interface TerminalMarkdownLinkRange {
    text: string;
    start: number;
    end: number;
    path: string;
}

function charDisplayWidth(cp: number): number {
    if (cp === 0) return 0;
    if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0;
    if (
        (cp >= 0x1100 && cp <= 0x115f)
        || (cp >= 0x2e80 && cp <= 0xa4cf)
        || (cp >= 0xac00 && cp <= 0xd7a3)
        || (cp >= 0xf900 && cp <= 0xfaff)
        || (cp >= 0xfe10 && cp <= 0xfe19)
        || (cp >= 0xfe30 && cp <= 0xfe6f)
        || (cp >= 0xff00 && cp <= 0xff60)
        || (cp >= 0xffe0 && cp <= 0xffe6)
        || (cp >= 0x1f300 && cp <= 0x1faff)
        || (cp >= 0x20000 && cp <= 0x3fffd)
    ) return 2;
    return 1;
}

export function terminalVisualColumn(text: string, charIndex: number): number {
    let col = 0;
    for (let i = 0; i < charIndex && i < text.length;) {
        const cp = text.codePointAt(i) ?? 0;
        col += charDisplayWidth(cp);
        i += cp > 0xffff ? 2 : 1;
    }
    return col;
}

export function resolveTerminalMarkdownPath(rawPath: string, cwd?: string): string {
    let path = String(rawPath ?? "").trim().replace(/\\/g, "/");
    if (!path) return "";
    if (/^[A-Za-z]:\//.test(path) || path.startsWith("/")) return path;
    const base = String(cwd || "/data").trim().replace(/\\/g, "/").replace(/\/+$/, "") || "/data";
    path = `${base}/${path}`;
    return path.replace(/\/\.\//g, "/").replace(/\/{2,}/g, "/");
}

export function findTerminalMarkdownLinkRanges(lineText: string): TerminalMarkdownLinkRange[] {
    const out: TerminalMarkdownLinkRange[] = [];
    const parenRanges: Array<{start: number; end: number}> = [];
    const parenRe = /\(([^)\n]+\.md)\)/g;
    let m: RegExpExecArray | null;
    while ((m = parenRe.exec(lineText)) !== null) {
        if (!m[1]) continue;
        const start = m.index + 1;
        const end = start + m[1].length;
        parenRanges.push({start, end});
        out.push({text: m[1], start, end, path: m[1]});
    }
    const bareRe = /(?:^|[\s"'])([^\s"'()[\]{}<>|\\:]+\.md)(?=[\s"'()[\]{}<>|\\:,;]|$)/gm;
    while ((m = bareRe.exec(lineText)) !== null) {
        if (!m[1]) continue;
        const prefixLen = m[0].length - m[1].length;
        const start = m.index + prefixLen;
        const end = start + m[1].length;
        if (parenRanges.some(r => start >= r.start && end <= r.end)) continue;
        out.push({text: m[1], start, end, path: m[1]});
    }
    out.sort((a, b) => a.start - b.start);
    return out;
}

function installTerminalMarkdownLinks(term: Terminal, self: TerminalTabInstance): void {
    if (!self._plugin || typeof self._plugin.openMarkdown !== "function") return;
    try {
        const providerDef = {
            provideLinks(bufferLineNumber: number, callback: (links: any[] | undefined) => void) {
                const line = term.buffer.active.getLine(bufferLineNumber - 1);
                if (!line) {
                    callback([]);
                    return;
                }
                const lineText = line.translateToString(true);
                const cwd = self._cwd || self.data?.cwd || "/data";
                const links = findTerminalMarkdownLinkRanges(lineText).map(r => {
                    const startX = terminalVisualColumn(lineText, r.start) + 1;
                    const endX = terminalVisualColumn(lineText, r.end);
                    return {
                        range: {
                            start: {x: startX, y: bufferLineNumber},
                            end: {x: endX, y: bufferLineNumber},
                        },
                        text: r.text,
                        activate(_event: MouseEvent, text: string): void {
                            const target = resolveTerminalMarkdownPath(text || r.text, cwd);
                            try {
                                self._plugin?.openMarkdown?.(target);
                            } catch (err) {
                                console.warn("[terminal] 打开 Markdown 链接失败:", err);
                            }
                        },
                    };
                });
                callback(links);
            },
        };
        const disposable = term.registerLinkProvider(providerDef);
        self._disposables?.push(() => disposable.dispose());
        self._markdownLinkProvider = providerDef;
        self._linkProviderReady = true;
    } catch {
        // 旧版 xterm 不支持 link provider 时忽略
    }
}

// 全屏 TUI 退出 alt-screen 后回到缓冲区底部，并修复 DEC 2026 同步输出块内
// xterm 6.x 滚动位置漂移（参考 terminal 的 AltScreenExitAddon / SynchronizedOutputScrollAddon）。
function installTerminalStabilityAddons(term: Terminal, self: TerminalTabInstance): void {
    try {
        let syncDepth = 0;
        let savedViewportY = 0;
        let savedBaseY = 0;
        let savedAtBottom = false;

        const beginHandler = term.parser.registerCsiHandler({prefix: "?", final: "h"}, (params) => {
            if (params[0] === 2026) {
                if (syncDepth === 0) {
                    const active = term.buffer.active;
                    savedViewportY = active.viewportY;
                    savedBaseY = active.baseY;
                    savedAtBottom = active.viewportY >= active.baseY;
                }
                syncDepth++;
            }
            return false;
        });
        const endHandler = term.parser.registerCsiHandler({prefix: "?", final: "l"}, (params) => {
            if (params[0] === 2026 && syncDepth > 0) {
                syncDepth--;
                if (syncDepth === 0) {
                    const vY = savedViewportY;
                    const bY = savedBaseY;
                    const atBottom = savedAtBottom;
                    queueMicrotask(() => {
                        if (self._closed) return;
                        try {
                            if (atBottom) {
                                term.scrollToBottom();
                            } else {
                                const active = term.buffer.active;
                                const delta = active.baseY - bY;
                                term.scrollToLine(Math.min(Math.max(0, vY + delta), active.baseY));
                            }
                        } catch {
                            // 终端已销毁
                        }
                    });
                }
            } else if (params[0] === 1049) {
                window.setTimeout(() => {
                    if (self._closed) return;
                    try {
                        term.scrollToBottom();
                    } catch {
                        // 终端已销毁
                    }
                }, 0);
            }
            return false;
        });
        self._disposables?.push(() => {
            beginHandler.dispose();
            endHandler.dispose();
        });
        self._stabilityAddonsReady = true;
    } catch {
        // 旧版 xterm 没有 parser.registerCsiHandler 时忽略
    }
}

function openTerminalContextMenu(self: TerminalTabInstance, e: MouseEvent, useBuiltin: boolean): void {
    e.preventDefault();
    e.stopPropagation();
    setActiveTerminal(self);
    const menu = new Menu("syfe-terminal-context");
    menu.addItem({
        icon: "iconSearch",
        label: "查找… (Ctrl+Shift+F)",
        click: () => {
            self._findController?.open();
        },
    });
    menu.addItem({
        icon: "iconCopy",
        label: "复制选中内容",
        click: () => {
            if (!copyTerminalSelection(self)) showMessage("没有选中内容", 1800, "info");
        },
    });
    menu.addItem({
        icon: "iconPaste",
        label: "粘贴",
        click: () => pasteIntoTerminal(self, useBuiltin),
    });
    menu.addSeparator();
    menu.addItem({
        icon: "iconClear",
        label: "清空终端",
        click: () => self._term?.clear(),
    });
    menu.addItem({
        icon: "iconEdit",
        label: "重命名终端…",
        click: () => openTerminalRenameDialog(self),
    });
    menu.addItem({
        icon: "iconRefresh",
        label: "重启终端",
        click: () => {
            if (self._restart) self._restart();
            else if (useBuiltin) connectBuiltin(self, true);
            else connectServer(self, true);
        },
    });
    menu.addItem({
        icon: "iconSave",
        label: "保存历史为文件…",
        click: () => openSaveHistoryDialog(self),
    });
    menu.addItem({
        icon: "iconHTML5",
        label: "保存为 HTML…",
        click: () => openSaveHistoryDialog(self, "html"),
    });
    menu.open({x: e.clientX, y: e.clientY});
}

function installTerminalInteractions(self: TerminalTabInstance, container: HTMLElement, useBuiltin: boolean): void {
    const term = self._term;
    if (!term) return;
    // 自定义按键映射（来自配置；按列表顺序首条命中）+ 内置终端快捷键
    term.attachCustomKeyEventHandler((e) => {
        const keymaps = getEffectiveTerminalKeymaps(self._plugin?.config?.terminalKeymaps);
        const mapping = findTerminalKeymap(e, keymaps, getTerminalPlatform());
        if (mapping) {
            if (e.type !== "keydown") return mapping.action === "passthrough";
            return applyTerminalKeymap(term, mapping);
        }
        if (e.type !== "keydown") return true;
        const mod = e.ctrlKey || e.metaKey;
        const key = String(e.key || "").toLowerCase();
        if (mod && e.shiftKey && key === "f") {
            e.preventDefault();
            self._findController?.open();
            return false;
        }
        if (mod && e.shiftKey && key === "k") {
            e.preventDefault();
            term.clear();
            return false;
        }
        if (mod && e.shiftKey && key === "c") {
            e.preventDefault();
            copyTerminalSelection(self);
            return false;
        }
        if (mod && e.shiftKey && key === "v") {
            e.preventDefault();
            pasteIntoTerminal(self, useBuiltin);
            return false;
        }
        return true;
    });
    const onMouseDown = () => setActiveTerminal(self);
    container.addEventListener("mousedown", onMouseDown);
    self._disposables?.push(() => container.removeEventListener("mousedown", onMouseDown));
    const onContextMenu = (e: MouseEvent) => {
        const action = self._plugin?.config?.terminalRightClickAction || "default";
        if (action === "nothing") {
            e.preventDefault();
            e.stopPropagation();
            return;
        }
        if (action === "copyPaste" || action === "paste") {
            e.preventDefault();
            e.stopPropagation();
            setActiveTerminal(self);
            if (action === "copyPaste" && term.hasSelection()) {
                copyTerminalSelection(self);
                term.clearSelection();
            } else {
                void pasteIntoTerminal(self, useBuiltin);
            }
            return;
        }
        openTerminalContextMenu(self, e, useBuiltin);
    };
    container.addEventListener("contextmenu", onContextMenu);
    self._disposables?.push(() => container.removeEventListener("contextmenu", onContextMenu));
    installTerminalMarkdownLinks(term, self);
    installTerminalStabilityAddons(term, self);
}

// 创建终端 Tab 配置
export function createTerminalTabConfig(plugin: IPluginForTerminalTab) {
    return {
        type: TERMINAL_TAB_TYPE,
        init(this: TerminalTabInstance) {
            const siyuanCwd = this.data?.cwd || "/data";
            this._cwd = siyuanCwd;
            this._profileId = this.data?.profileId || "";
            const profile = this._profileId ? getTerminalProfile(this._profileId) : null;
            this._profile = profile;
            this._shellOverride = profile?.shell || this.data?.shell || "";
            this._historyKey = terminalHistoryKey(siyuanCwd, this._shellOverride || "auto", this._profileId || undefined);
            this._customTitle = getTerminalCustomTitle(this._historyKey);
            this._disposables = [];
            this._closed = false;
            this._plugin = plugin;
            this.element.classList.add("syfe-terminal-tab");

            // 先注入插件目录(供 node-pty 运行时定位预构建二进制,见 utils/builtin-terminal),
            // 再做 PTY 可用性检测 —— 顺序不能反,否则 loadNodePty 拿不到目录必然失败
            try {
                (window as any).__SIYUAN_FILE_EDITOR_DIR__ = (window as any).__SIYUAN_FILE_EDITOR_DIR__
                    || guessPluginDir();
            } catch {
                // ignore
            }

            // 判断后端模式:auto 优先内置(若可用),否则用服务模式
            const backendPref = plugin.config.terminalBackend || "auto";
            const useBuiltin = backendPref === "builtin" || (backendPref === "auto" && isBuiltinTerminalAvailable());
            // 内置模式下再分真 PTY(node-pty)与管道(child_process)两种
            const ptyAvailable = useBuiltin && isPtyAvailable();
            const backendLabel = useBuiltin ? (ptyAvailable ? "PTY" : "管道") : "服务";
            const appearance = resolveTerminalAppearance(plugin.config, profile);
            this._appearance = appearance;
            this._useBuiltin = useBuiltin;

            this.element.innerHTML = `
                <div class="syfe-terminal">
                    <div class="syfe-terminal__header">
                        <span class="syfe-terminal__title">${escapeHTML(terminalBaseTitle(this))}</span>
                        <span class="syfe-terminal__status" data-status="connecting">连接中...</span>
                        <span class="syfe-terminal__backend">${backendLabel}</span>
                        <span class="fn__flex-1"></span>
                        <span class="block__icon ariaLabel" data-action="find" aria-label="查找" data-position="north">
                            <svg><use xlink:href="#iconSearch"></use></svg>
                        </span>
                        <span class="block__icon ariaLabel" data-action="restart" aria-label="重启终端" data-position="north">
                            <svg><use xlink:href="#iconRefresh"></use></svg>
                        </span>
                    </div>
                    <div class="syfe-terminal__find" hidden>
                        <input type="text" class="b3-text-field syfe-terminal__find-input" placeholder="在终端中查找…">
                        <span class="syfe-terminal__find-status">0/0</span>
                        <label class="syfe-terminal__find-case" title="区分大小写"><input type="checkbox"> Aa</label>
                        <button type="button" class="b3-button b3-button--text syfe-terminal__find-btn" data-find-action="prev" title="上一个">↑</button>
                        <button type="button" class="b3-button b3-button--text syfe-terminal__find-btn" data-find-action="next" title="下一个">↓</button>
                        <button type="button" class="b3-button b3-button--text syfe-terminal__find-btn" data-find-action="close" title="关闭">✕</button>
                    </div>
                    <div class="syfe-terminal__container"></div>
                </div>`;

            // 主题背景必须在 innerHTML 写入之后设置，否则会被模板里的默认 #1e1e1e 覆盖成黑边
            const terminalRoot = this.element.querySelector(".syfe-terminal") as HTMLElement | null;
            if (terminalRoot) terminalRoot.style.background = appearance.theme.background || "#1e1e1e";

            const container = this.element.querySelector(".syfe-terminal__container") as HTMLElement;
            this._container = container;
            this._statusEl = this.element.querySelector(".syfe-terminal__status") as HTMLElement;
            this._findBar = this.element.querySelector(".syfe-terminal__find") as HTMLElement;
            this._findInput = this.element.querySelector(".syfe-terminal__find-input") as HTMLInputElement;
            this._findStatusEl = this.element.querySelector(".syfe-terminal__find-status") as HTMLElement;
            this._findCaseEl = this.element.querySelector(".syfe-terminal__find-case input") as HTMLInputElement;
            // 状态栏默认隐藏(设置「显示终端状态栏」可开);容器有 ResizeObserver,隐藏后自动重排
            setHeaderVisible(this, plugin.config.terminalShowStatusBar === true);

            // 初始化 xterm.js
            const term = new Terminal({
                fontSize: appearance.fontSize,
                fontFamily: appearance.fontFamily,
                cursorStyle: appearance.cursorStyle,
                cursorBlink: appearance.cursorBlink,
                scrollback: appearance.scrollback,
                // 仅管道模式需要:shell 输出为 \n,xterm 需要补 \r;
                // 真 PTY 输出自带 \r\n,再补会变成 \r\r\n 产生空行
                convertEol: !ptyAvailable,
                theme: appearance.theme,
            });
            this._term = term;
            activeTerminalInstances.add(this);
            setActiveTerminal(this);

            const fit = new FitAddon();
            this._fit = fit;
            term.loadAddon(fit);
            term.open(container);
            try {
                fit.fit();
            } catch {
                // 容器可能还未布局,忽略
            }

            const self = this;
            self._restart = () => {
                if (useBuiltin) connectBuiltin(self, true);
                else connectServer(self, true);
            };
            refreshTerminalTitle(self);
            // 本地引用,避免 self._disposables 的可选属性窄化报错
            const disposables: Array<() => void> = self._disposables || [];
            self._disposables = disposables;

            installFindUi(self);

            // 用户输入 → 后端
            const onDataDisp = term.onData(data => {
                sendTerminalInput(self, data, useBuiltin);
            });
            disposables.push(() => onDataDisp.dispose());

            // 终端尺寸变化 → 通知后端
            const sendResize = () => {
                try {
                    fit.fit();
                } catch {
                    // 忽略
                }
                if (useBuiltin) {
                    self._builtinSession?.resize(term.cols, term.rows);
                } else if (self._ws && self._ws.readyState === WebSocket.OPEN) {
                    self._ws.send(JSON.stringify({type: "resize", cols: term.cols, rows: term.rows}));
                }
            };

            // ResizeObserver 监听容器尺寸变化
            self._resizeObserver = new ResizeObserver(() => {
                sendResize();
            });
            self._resizeObserver.observe(container);
            disposables.push(() => {
                self._resizeObserver?.disconnect();
                self._resizeObserver = undefined;
            });

            installTerminalInteractions(self, container, useBuiltin);

            // 工具栏事件
            const header = this.element.querySelector(".syfe-terminal__header") as HTMLElement;
            const onHeaderClick = (e: MouseEvent) => {
                const target = e.target as HTMLElement;
                const actionEl = target.closest("[data-action]") as HTMLElement;
                if (!actionEl) return;
                if (actionEl.dataset.action === "restart") {
                    if (self._restart) self._restart();
                    else if (useBuiltin) connectBuiltin(self, true);
                    else connectServer(self, true);
                } else if (actionEl.dataset.action === "find") {
                    self._findController?.open();
                }
            };
            header.addEventListener("click", onHeaderClick);
            disposables.push(() => header.removeEventListener("click", onHeaderClick));

            // 建立连接：历史恢复完成后再启动 shell，避免提示符与恢复文本交错
            const beginConnect = () => {
                if (self._closed) return;
                if (useBuiltin) {
                    connectBuiltin(self, false);
                } else {
                    connectServer(self, false);
                }
            };
            if (plugin.config.terminalRestoreHistory !== false) {
                void restoreTerminalHistory(self).finally(beginConnect);
            } else {
                beginConnect();
            }
        },
        resize(this: TerminalTabInstance) {
            try {
                this._fit?.fit();
                // 内置模式 resize 通过 session 传递
                if (this._builtinSession && this._term) {
                    this._builtinSession.resize(this._term.cols, this._term.rows);
                } else if (this._ws && this._ws.readyState === WebSocket.OPEN && this._term) {
                    this._ws.send(JSON.stringify({type: "resize", cols: this._term.cols, rows: this._term.rows}));
                }
            } catch {
                // 忽略
            }
        },
        destroy(this: TerminalTabInstance) {
            // 断开前先把当前缓冲区落盘，关闭页签后可恢复
            if (this._historyTimer) {
                clearTimeout(this._historyTimer);
                this._historyTimer = undefined;
            }
            try {
                persistTerminalHistory(this, true);
            } catch {
                // ignore
            }
            this._closed = true;
            activeTerminalInstances.delete(this);
            if (lastActiveTerminal === this) lastActiveTerminal = null;
            // 清理服务模式 WebSocket
            if (this._reconnectTimer) {
                clearTimeout(this._reconnectTimer);
                this._reconnectTimer = undefined;
            }
            if (this._ws) {
                try {
                    if (this._ws.readyState === WebSocket.OPEN) {
                        this._ws.send(JSON.stringify({type: "kill"}));
                    }
                    this._ws.onopen = null;
                    this._ws.onmessage = null;
                    this._ws.onerror = null;
                    this._ws.onclose = null;
                    this._ws.close();
                } catch {
                    // 忽略
                }
                this._ws = undefined;
            }
            // 清理内置模式 session
            if (this._builtinSession) {
                try {
                    this._builtinSession.kill();
                } catch {
                    // 忽略
                }
                this._builtinSession = undefined;
            }
            // 清理 xterm
            this._disposables?.forEach(d => {
                try {
                    d();
                } catch {
                    // 忽略
                }
            });
            this._disposables = [];
            try {
                this._term?.dispose();
            } catch {
                // 忽略
            }
            this._term = undefined;
            this._fit = undefined;
            this._findController = undefined;
            this._plugin = undefined;
        },
    };
}

// ===== 内置模式:用 child_process.spawn =====
function connectBuiltin(self: TerminalTabInstance, restart: boolean): void {
    // 清理旧会话
    if (self._builtinSession) {
        try {
            self._builtinSession.kill();
        } catch {
            // 忽略
        }
        self._builtinSession = undefined;
    }

    const plugin = self._plugin;
    // shell 优先级:配置档案 > 本终端覆盖(dock 菜单指定)> 全局设置 > auto
    const shell = self._profile?.shell || self._shellOverride || plugin?.config?.terminalShell || "auto";
    const workspacePath = plugin?.config?.siyuanWorkspacePath || "";
    const systemCwd = toSystemPath(self._cwd || "/data", workspacePath);
    const cols = self._term?.cols || 80;
    const rows = self._term?.rows || 24;

    setStatus(self, "connecting", "启动中...");

    if (!isBuiltinTerminalAvailable()) {
        setStatus(self, "error", "不可用");
        if (self._term) {
            writeTerminal(self, "\r\n\x1b[31m[内置终端不可用:当前环境不支持 Node 原生模块]\x1b[0m\r\n");
            writeTerminal(self, "\x1b[90m[请在设置中切换为「服务」模式,并启动外部终端服务]\x1b[0m\r\n");
        }
        return;
    }

    try {
        if (restart && self._term) {
            self._term.clear();
        }
        const session = spawnBuiltinTerminal(shell, systemCwd, cols, rows, {
            extraArgs: self._profile?.args || [],
            env: self._profile?.env || {},
        });
        self._builtinSession = session;

        session.onData(data => {
            if (self._closed) return;
            writeTerminal(self, data);
        });
        session.onExit(code => {
            if (self._closed) return;
            writeTerminal(self, `\r\n\x1b[90m[进程已退出,代码 ${code}]\x1b[0m\r\n`);
            setStatus(self, "exited", "已退出");
            self._builtinSession = undefined;
        });

        setStatus(self, "connected", "已连接");
        if (self._term) {
            // PowerShell 带 conda profile 时启动要 3-10s,先给一行反馈避免「黑屏等待」焦虑
            writeTerminal(self, '\x1b[90m[正在启动 shell,首次可能需要几秒…]\x1b[0m\r\n');
            const kind = session.backend === "pty"
                ? "真 PTY(支持行编辑/历史/真彩色)"
                : "管道模式(无行编辑,建议启用 node-pty)";
            writeTerminal(self, `\x1b[90m[终端已启动 · ${kind} · shell: ${shell} · cwd: ${systemCwd}]\x1b[0m\r\n`);
        }
    } catch (e: any) {
        setStatus(self, "error", "错误");
        writeTerminal(self, `\r\n\x1b[31m[启动失败: ${escapeHTML(e.message || String(e))}]\x1b[0m\r\n`);
    }
}

// ===== 服务模式:用 WebSocket 连接外部 terminal-server =====
function connectServer(self: TerminalTabInstance, restart: boolean): void {
    // 清理旧连接
    if (self._ws) {
        try {
            self._ws.onopen = null;
            self._ws.onmessage = null;
            self._ws.onerror = null;
            self._ws.onclose = null;
            if (self._ws.readyState === WebSocket.OPEN || self._ws.readyState === WebSocket.CONNECTING) {
                self._ws.close();
            }
        } catch {
            // 忽略
        }
        self._ws = undefined;
    }
    if (self._reconnectTimer) {
        clearTimeout(self._reconnectTimer);
        self._reconnectTimer = undefined;
    }

    const plugin = self._plugin;
    const serverUrl = plugin?.config?.terminalServerUrl || DEFAULT_TERMINAL_SERVER_URL;
    const workspacePath = plugin?.config?.siyuanWorkspacePath || "";
    const systemCwd = toSystemPath(self._cwd || "/data", workspacePath);

    setStatus(self, "connecting", "连接中...");

    let ws: WebSocket;
    try {
        ws = new WebSocket(serverUrl);
    } catch (e) {
        setStatus(self, "error", "地址无效");
        scheduleReconnect(self);
        return;
    }
    self._ws = ws;

    ws.onopen = () => {
        if (self._closed) {
            ws.close();
            return;
        }
        setStatus(self, "connected", "已连接");
        if (restart && self._term) {
            self._term.clear();
        }
        // 发送创建会话请求(带 shell、profile 追加参数与环境变量)
        const cols = self._term?.cols || 80;
        const rows = self._term?.rows || 24;
        const shell = self._profile?.shell || self._shellOverride || plugin?.config?.terminalShell || "auto";
        ws.send(JSON.stringify({
            type: "create",
            cwd: systemCwd,
            cols,
            rows,
            shell,
            extraArgs: self._profile?.args || [],
            env: self._profile?.env || {},
        }));
    };

    ws.onmessage = (event: MessageEvent) => {
        if (self._closed) return;
        try {
            const msg = JSON.parse(event.data);
            switch (msg.type) {
                case "ready":
                    setStatus(self, "connected", "已连接");
                    break;
                case "output":
                    if (typeof msg.data === "string") writeTerminal(self, msg.data);
                    break;
                case "exit":
                    if (typeof msg.code !== "undefined") {
                        writeTerminal(self, `\r\n\x1b[90m[进程已退出,代码 ${msg.code}]\x1b[0m\r\n`);
                    }
                    setStatus(self, "exited", "已退出");
                    break;
                case "error":
                    if (typeof msg.message === "string") {
                        writeTerminal(self, `\r\n\x1b[31m[错误] ${msg.message}\x1b[0m\r\n`);
                    }
                    setStatus(self, "error", "错误");
                    break;
            }
        } catch {
            // 非 JSON 消息,忽略
        }
    };

    ws.onerror = () => {
        setStatus(self, "error", "连接错误");
    };

    ws.onclose = () => {
        if (self._closed) return;
        setStatus(self, "disconnected", "已断开");
        scheduleReconnect(self);
    };
}

function scheduleReconnect(self: TerminalTabInstance): void {
    if (self._closed) return;
    if (self._reconnectTimer) clearTimeout(self._reconnectTimer);
    self._reconnectTimer = window.setTimeout(() => {
        if (self._closed) return;
        writeTerminal(self, "\r\n\x1b[90m[正在重连...]\x1b[0m\r\n");
        connectServer(self, false);
    }, 3000);
}

/** 找到当前活动终端（优先最近聚焦的终端，其次已打开页签或 dock） */
export function getActiveTerminalInstance(plugin?: IPluginForTerminalTab): TerminalTabInstance | null {
    if (lastActiveTerminal && !lastActiveTerminal._closed) return lastActiveTerminal;
    if (plugin) {
        const list = plugin.getOpenedTab()[TERMINAL_TAB_TYPE] || [];
        const hit = list.find((c: any) => !c?._closed) as TerminalTabInstance | undefined;
        if (hit) return hit;
    }
    const first = Array.from(activeTerminalInstances).find(x => !x._closed);
    return first || null;
}

/** 供命令面板 / 测试调用：在当前活动终端打开查找 */
export function openTerminalFindInActive(plugin?: IPluginForTerminalTab, query?: string, caseSensitive?: boolean): TerminalFindState | null {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst?._findController) return null;
    return inst._findController.open(query, caseSensitive);
}

export function openTerminalRenameInActive(plugin?: IPluginForTerminalTab): boolean {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst) {
        showMessage("没有打开的终端", 2200, "info");
        return false;
    }
    setActiveTerminal(inst);
    openTerminalRenameDialog(inst);
    return true;
}

export function clearActiveTerminal(plugin?: IPluginForTerminalTab): boolean {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst?._term) {
        showMessage("没有打开的终端", 2200, "info");
        return false;
    }
    setActiveTerminal(inst);
    inst._term.clear();
    return true;
}

export function restartActiveTerminal(plugin?: IPluginForTerminalTab): boolean {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst) {
        showMessage("没有打开的终端", 2200, "info");
        return false;
    }
    setActiveTerminal(inst);
    if (inst._restart) inst._restart();
    else if (inst._useBuiltin) connectBuiltin(inst, true);
    else connectServer(inst, true);
    return true;
}

export function closeActiveTerminal(plugin?: IPluginForTerminalTab): boolean {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst) {
        showMessage("没有打开的终端", 2200, "info");
        return false;
    }
    const parent: any = inst.parent;
    if (parent && typeof parent.close === "function") {
        parent.close();
        return true;
    }
    return false;
}

export function getTerminalTestState(): any {
    const inst = getActiveTerminalInstance();
    if (!inst || !inst._term) return null;
    const term = inst._term;
    const opts = term.options as any;
    return {
        cwd: inst._cwd,
        shell: inst._shellOverride,
        profileId: inst._profileId || "",
        profileName: inst._profile?.name || "",
        customTitle: inst._customTitle || "",
        headerTitle: (inst.element?.querySelector(".syfe-terminal__title") as HTMLElement | null)?.textContent || "",
        tabTitle: terminalTabDisplayTitle(inst),
        linkProviderReady: inst._linkProviderReady === true,
        stabilityAddonsReady: inst._stabilityAddonsReady === true,
        lines: serializeTerminalBuffer(term, 100000),
        lineCount: term.buffer.active.length,
        viewportY: term.buffer.active.viewportY,
        baseY: term.buffer.active.baseY,
        atBottom: term.buffer.active.viewportY >= term.buffer.active.baseY,
        fontSize: opts.fontSize,
        fontFamily: opts.fontFamily,
        cursorStyle: opts.cursorStyle,
        cursorBlink: opts.cursorBlink,
        scrollback: opts.scrollback,
        background: opts.theme?.background,
        find: inst._findController?.state() || null,
        historyKey: inst._historyKey || "",
    };
}

export function renameActiveTerminalForTest(title: string): boolean {
    const inst = getActiveTerminalInstance();
    if (!inst) return false;
    renameTerminalInstance(inst, title);
    return true;
}

export function terminalMarkdownLinksForTest(lineText: string, cwd = "/data"): any[] {
    return findTerminalMarkdownLinkRanges(lineText).map(r => ({
        text: r.text,
        start: r.start,
        end: r.end,
        path: resolveTerminalMarkdownPath(r.text, cwd),
        startX: terminalVisualColumn(lineText, r.start) + 1,
        endX: terminalVisualColumn(lineText, r.end),
    }));
}

export function inspectActiveTerminalLinksForTest(lineNumber: number): Promise<any[]> {
    const inst = getActiveTerminalInstance();
    const provider = inst?._markdownLinkProvider;
    if (!provider) return Promise.resolve([]);
    return new Promise(resolve => {
        provider.provideLinks(lineNumber, links => {
            resolve((links || []).map((l: any) => ({
                text: l.text,
                startX: l.range?.start?.x,
                startY: l.range?.start?.y,
                endX: l.range?.end?.x,
                endY: l.range?.end?.y,
                activatable: typeof l.activate === "function",
            })));
        });
    });
}

export function activateActiveTerminalLinkForTest(lineNumber: number, index = 0): Promise<boolean> {
    const inst = getActiveTerminalInstance();
    const provider = inst?._markdownLinkProvider;
    if (!provider) return Promise.resolve(false);
    return new Promise(resolve => {
        provider.provideLinks(lineNumber, links => {
            const link = (links || [])[index];
            if (!link || typeof link.activate !== "function") {
                resolve(false);
                return;
            }
            try {
                link.activate(new MouseEvent("click"), link.text);
                resolve(true);
            } catch {
                resolve(false);
            }
        });
    });
}

export function writeActiveTerminalOutputForTest(data: string): boolean {
    const inst = getActiveTerminalInstance();
    if (!inst?._term || inst._closed) return false;
    inst._term.write(data);
    return true;
}

export function scrollActiveTerminalForTest(lines: number): boolean {
    const inst = getActiveTerminalInstance();
    if (!inst?._term || inst._closed) return false;
    inst._term.scrollLines(lines);
    return true;
}

export function openFindInActiveTerminalForTest(query: string, caseSensitive = false): TerminalFindState | null {
    const inst = getActiveTerminalInstance();
    if (!inst?._findController) return null;
    return inst._findController.open(query, caseSensitive);
}

export function stepFindInActiveTerminalForTest(direction: "next" | "prev"): TerminalFindState | null {
    const inst = getActiveTerminalInstance();
    if (!inst?._findController) return null;
    return direction === "prev" ? inst._findController.prev() : inst._findController.next();
}

export function closeFindInActiveTerminalForTest(): TerminalFindState | null {
    const inst = getActiveTerminalInstance();
    if (!inst?._findController) return null;
    return inst._findController.close();
}

export async function saveActiveTerminalHistoryForTest(path: string): Promise<string> {
    const inst = getActiveTerminalInstance();
    if (!inst) throw new Error("没有活动终端");
    return saveTerminalTranscriptToFile(inst, path);
}

export async function saveActiveTerminalHtmlForTest(path: string): Promise<string> {
    const inst = getActiveTerminalInstance();
    if (!inst) throw new Error("没有活动终端");
    return saveTerminalTranscriptHtmlToFile(inst, path);
}

export function buildActiveTerminalHtmlForTest(): string {
    const inst = getActiveTerminalInstance();
    if (!inst) throw new Error("没有活动终端");
    return buildTerminalTranscriptHtml(inst, 100000);
}

export function openSaveActiveTerminalHistoryDialog(plugin?: IPluginForTerminalTab): void {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst) {
        showMessage("没有打开的终端", 2200, "info");
        return;
    }
    openSaveHistoryDialog(inst);
}

export function openSaveActiveTerminalHtmlDialog(plugin?: IPluginForTerminalTab): void {
    const inst = getActiveTerminalInstance(plugin);
    if (!inst) {
        showMessage("没有打开的终端", 2200, "info");
        return;
    }
    openSaveHistoryDialog(inst, "html");
}

export function selectActiveTerminalFromPluginForTest(plugin: IPluginForTerminalTab): boolean {
    const list = plugin.getOpenedTab()[TERMINAL_TAB_TYPE] || [];
    const hit = list.find((c: any) => !c?._closed) as TerminalTabInstance | undefined;
    if (!hit) return false;
    setActiveTerminal(hit);
    return true;
}

// 在(或新开一个)指定工作目录的终端里执行一条命令。
//
// 供「编辑器 ▶ 运行」这类"把文件丢给终端跑"的场景使用。走真终端而不是
// 内核/子进程捕获,用户保留完整的 stdin(input() 可交互)、退出码与
// ANSI 颜色,行为与 VS Code 的「Run Python File」一致。
//
// 新开的 Tab 是异步初始化的:openTab 返回时实例可能还没建好 PTY/WS,
// 所以这里轮询等会话可写,超时返回 false(调用方提示用户)。
export async function runCommandInTerminal(
    plugin: IPluginForTerminalTab,
    cwd: string,
    command: string,
    timeoutMs = 8000,
): Promise<boolean> {
    const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

    const findInstance = (): TerminalTabInstance | null => {
      const list = plugin.getOpenedTab()[TERMINAL_TAB_TYPE] || [];
      // 注意:数组里放的**就是** TerminalTabInstance 本身(_builtinSession / _term
      // 这些字段直接挂在它上面),它的 .parent 反而是思源的 TabModel。
      // 早先写成 hit.parent,拿到的是 TabModel —— _builtinSession 恒为 undefined,
      // writable() 永远 false,命令等满 8 秒超时后被丢掉,点击「▶ 运行」没反应。
      return (list.find((c: any) => c?.data?.cwd === cwd) as TerminalTabInstance) || null;
    };

    let inst = findInstance();
    if (inst) {
        // 已有同 cwd 的终端:直接激活它,命令打在最前台
        (inst.parent as any)?.headElement?.click();
    } else {
        openTerminalTab(plugin, cwd);
        const deadline = Date.now() + timeoutMs;
        while (!(inst = findInstance())) {
            if (Date.now() > deadline) return false;
            await sleep(120);
        }
    }

    // 等会话可写:内置模式 PTY/管道会话生成即可写;服务模式要 WS 处于 OPEN
    const writable = (): boolean =>
        !!inst!._builtinSession || inst!._ws?.readyState === WebSocket.OPEN;
    const deadline = Date.now() + timeoutMs;
    while (!writable()) {
        if (Date.now() > deadline || inst!._closed) return false;
        await sleep(120);
    }

    if (inst._builtinSession) {
        inst._builtinSession.write(command + "\r");
        return true;
    }
    if (inst._ws && inst._ws.readyState === WebSocket.OPEN) {
        inst._ws.send(JSON.stringify({type: "input", data: command + "\r"}));
        return true;
    }
    return false;
}