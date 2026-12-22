// CM6 Dataview 围栏块与内联表达式（Dataview 剩余缺口：
// 让 ```dataview / ```dataviewjs 代码块和内联 `= 表达式` 在编辑/阅读态直接运行，
// 不必打开「属性查询」弹窗）。
//
// 查询与数据复用属性画廊扫描缓存与 DataviewJS 轻量运行时；只读渲染，不改源文件。
import {EditorState, StateEffect, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, ViewPlugin, WidgetType, type DecorationSet} from "@codemirror/view";
import {scanPropertyNotesCached, type PropertyScanResult} from "../utils/property-browser";
import {runPropertyQuery, type PropertyQueryResult} from "../utils/property-query";
import {runDataviewJs} from "../utils/dataview-js";
import {evalExpression, toText, type ExprValue} from "../utils/query-expr";
import type {PropertyNote} from "../utils/property-parse";
import {basename, dirname} from "../utils/path";
import {
    dataviewSettingsSignature,
    formatDataviewNull,
    normalizeDataviewRuntimeSettings,
    type DataviewRuntimeSettings,
} from "../utils/dataview-settings";

const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
const ANY_FENCE = /^\s*(`{3,}|~{3,})/;
const DATAVIEW_REFRESH_EVENT = "syfe:dataview-refresh";
const dataviewRefreshEffect = StateEffect.define<number>();

function escapeRegExp(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function openFenceRegex(jsKeyword: string): RegExp {
    const keyword = escapeRegExp(jsKeyword || "dataviewjs");
    return new RegExp(`^\\s*(\`{3,}|~{3,})\\s*(dataview|${keyword})\\s*$`, "i");
}

interface DvBlock {
    from: number;
    to: number;
    lang: "dataview" | "dataviewjs";
    source: string;
}

interface InlineSpan {
    from: number;
    to: number;
    expr: string;
    kind: "dql" | "js";
}

function scanDataviewBlocks(state: EditorState, settings: DataviewRuntimeSettings): DvBlock[] {
    const out: DvBlock[] = [];
    const doc = state.doc;
    const openFence = openFenceRegex(settings.dataviewJsKeyword);
    for (let n = 1; n <= doc.lines; n++) {
        const open = openFence.exec(doc.line(n).text);
        if (!open) continue;
        const marker = open[1][0];
        const keyword = open[2].toLowerCase();
        const lang: DvBlock["lang"] = keyword === "dataview" ? "dataview" : "dataviewjs";
        const start = n;
        let end = 0;
        const lines: string[] = [];
        for (let m = n + 1; m <= doc.lines; m++) {
            const text = doc.line(m).text;
            const close = CLOSE_FENCE.exec(text);
            if (close && close[1][0] === marker) {
                end = m;
                break;
            }
            lines.push(text);
        }
        if (!end) continue;
        out.push({
            from: doc.line(start).from,
            to: doc.line(end).to,
            lang,
            source: lines.join("\n"),
        });
        n = end;
    }
    return out;
}

function stripInlinePrefix(inner: string, prefix: string): string | null {
    if (!prefix || !inner.startsWith(prefix)) return null;
    const rest = inner.slice(prefix.length);
    if (!rest.trim()) return null;
    return rest.trim();
}

function scanInlineExpressions(state: EditorState, settings: DataviewRuntimeSettings): InlineSpan[] {
    const out: InlineSpan[] = [];
    if (!settings.enableInlineDataview && !settings.enableInlineDataviewJs) return out;
    const doc = state.doc;
    let fenceMarker = "";
    for (let n = 1; n <= doc.lines; n++) {
        const line = doc.line(n);
        const text = line.text;
        const fence = ANY_FENCE.exec(text);
        if (fence) {
            const ch = fence[1][0];
            if (!fenceMarker) fenceMarker = ch;
            else if (fenceMarker === ch && CLOSE_FENCE.test(text)) fenceMarker = "";
            continue;
        }
        if (fenceMarker) continue;
        // 行内代码 `= expr`（Dataview DQL）或 `$= expr`（行内 DataviewJS），前缀可配置
        const re = /`([^`\n]+)`/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
            const inner = m[1];
            const jsExpr = stripInlinePrefix(inner, settings.inlineJsQueryPrefix);
            const dqlExpr = stripInlinePrefix(inner, settings.inlineQueryPrefix);
            let kind: "dql" | "js" | null = null;
            let expr = "";
            if (jsExpr !== null && settings.enableInlineDataviewJs) {
                kind = "js";
                expr = jsExpr;
            } else if (dqlExpr !== null && settings.enableInlineDataview) {
                kind = "dql";
                expr = dqlExpr;
            }
            if (!kind || !expr) continue;
            out.push({
                from: line.from + m.index,
                to: line.from + m.index + m[0].length,
                expr,
                kind,
            });
        }
    }
    return out;
}

function normalizePathKey(p: string): string {
    return String(p || "").replace(/\\/g, "/").replace(/^\/+/, "");
}

function findCurrentNote(scan: PropertyScanResult, currentPath: string): PropertyNote | undefined {
    const key = normalizePathKey(currentPath);
    return scan.notes.find(n => normalizePathKey(n.path) === key)
        || scan.notes.find(n => normalizePathKey(n.path).toLowerCase() === key.toLowerCase());
}

function makeInlineContext(note: PropertyNote | undefined) {
    return (name: string): ExprValue => {
        let key = String(name || "").trim();
        if (key === "this") return note?.title || "";
        if (key.startsWith("this.")) key = key.slice(5);
        if (key.startsWith("file.")) {
            if (!note) return "";
            const prop = key.slice(5);
            if (prop === "name") return basename(note.path);
            if (prop === "basename") return basename(note.path).replace(/\.md$/i, "");
            if (prop === "path") return note.path;
            if (prop === "folder") return dirname(note.path);
            if (prop === "ext") return /\.[A-Za-z0-9]+$/.exec(note.path)?.[0] || ".md";
            if (prop === "tags") return note.tags || [];
            if (prop === "tasks") return (note.tasks || []).map(t => t.text);
            if (prop === "mtime" || prop === "ctime") return note.updated || "";
            return "";
        }
        if (!note) return "";
        if (key === "tags") return note.tags || [];
        if (key === "title" || key === "name") return note.title || "";
        if (Object.prototype.hasOwnProperty.call(note.fields, key)) return note.fields[key];
        if (Object.prototype.hasOwnProperty.call(note.lists, key)) return note.lists[key];
        return "";
    };
}

async function evalInline(expr: string, currentPath: string, nullText: string): Promise<string> {
    try {
        const scan = await scanPropertyNotesCached();
        const note = findCurrentNote(scan, currentPath);
        const value = evalExpression(expr, {field: makeInlineContext(note)});
        if (value === null || value === undefined) return nullText;
        const text = toText(value);
        return text.trim() ? text : nullText;
    } catch {
        return "";
    }
}

async function evalInlineJs(expr: string, currentPath: string, nullText = ""): Promise<string> {
    try {
        const scan = await scanPropertyNotesCached();
        const res = await runDataviewJs(`return (${expr});`, scan, {currentPath});
        const holder = document.createElement("div");
        holder.innerHTML = res.html;
        const text = (holder.textContent || "").trim();
        return text || nullText;
    } catch (e) {
        return `⚠ ${String((e as Error)?.message || e)}`;
    }
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

function rowAttrs(res: PropertyQueryResult, index: number): string {
    const row = res.rows[index];
    if (!row?.note?.path) return "";
    const line = row.line ? ` data-dv-line="${row.line}"` : "";
    return ` data-dv-open="${escAttr(row.note.path)}"${line}`;
}

function renderQueryResult(res: PropertyQueryResult, settings: DataviewRuntimeSettings): string {
    const nullText = formatDataviewNull(settings);
    const footer = settings.showResultCount
        ? `<div class="syfe-dv-foot">${res.matched} 条结果 · 扫描 ${res.scanned} 篇${res.truncated ? " · 已截断" : ""}${res.groupCount ? ` · ${res.groupCount} 组` : ""}</div>`
        : "";
    if (res.query.kind === "calendar") {
        const days = res.calendarDays || [];
        if (!days.length) return `<div class="syfe-dv-empty">这个范围没有匹配的日期</div>${footer}`;
        return `<div class="syfe-dv-calendar">${days.map(d => `<div class="syfe-dv-cal-row"${d.first?.note?.path ? ` data-dv-open="${escAttr(d.first.note.path)}"` : ""}>
            <b>${esc(d.date)}</b><span>${esc(d.titles.join("、"))}</span><em>${d.count}</em>
        </div>`).join("")}</div>${footer}`;
    }
    if (!res.rows.length) return `<div class="syfe-dv-empty">没有匹配结果</div>${footer}`;
    if (res.query.kind === "list" || res.query.kind === "task") {
        const tag = res.query.kind === "task" ? "ul" : "ul";
        return `<${tag} class="syfe-dv-list">${res.rows.map((row, i) => {
            const cells = row.cells || [];
            const text = res.query.kind === "task"
                ? cells.map((c, idx) => idx === 0 || c ? c : nullText).filter(Boolean).join(" · ")
                : (cells[0] || row.note?.title || row.note?.path || nullText);
            const extra = cells.length > 1 && res.query.kind !== "task" ? ` <span class="syfe-dv-muted">${esc(cells.slice(1).map(c => c || nullText).join(" · "))}</span>` : "";
            return `<li class="syfe-dv-row"${rowAttrs(res, i)}>${esc(text)}${extra}</li>`;
        }).join("")}</${tag}>${footer}`;
    }
    const head = (res.headers || []).map(h => `<th>${esc(h)}</th>`).join("");
    const body = res.rows.map((row, i) => `<tr class="syfe-dv-row"${rowAttrs(res, i)}>${row.cells.map(c => `<td>${esc(c || nullText)}</td>`).join("")}</tr>`).join("");
    return `<div class="syfe-dv-tablewrap"><table class="syfe-dv-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${footer}`;
}

class DataviewInlineWidget extends WidgetType {
    constructor(
        readonly expr: string,
        readonly currentPath: string,
        readonly kind: "dql" | "js" = "dql",
        readonly nullText: string = "",
        readonly dqlPrefix: string = "=",
        readonly jsPrefix: string = "$=",
        readonly generation: number = 0,
    ) {
        super();
    }

    eq(other: DataviewInlineWidget): boolean {
        return other.expr === this.expr && other.currentPath === this.currentPath && other.kind === this.kind
            && other.nullText === this.nullText && other.dqlPrefix === this.dqlPrefix && other.jsPrefix === this.jsPrefix
            && other.generation === this.generation;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-dv-inline is-loading";
        span.textContent = "…";
        const prefix = this.kind === "js" ? this.jsPrefix : this.dqlPrefix;
        span.title = this.kind === "js" ? `DataviewJS 内联：${prefix} ${this.expr}` : `Dataview 内联：${prefix} ${this.expr}`;
        span.setAttribute("aria-label", this.kind === "js" ? "DataviewJS 内联表达式" : "Dataview 内联表达式");
        span.addEventListener("mousedown", e => e.preventDefault());
        const task = this.kind === "js"
            ? evalInlineJs(this.expr, this.currentPath, this.nullText)
            : evalInline(this.expr, this.currentPath, this.nullText);
        void task.then(text => {
            const shown = text || this.nullText || "∅";
            span.textContent = shown;
            span.classList.remove("is-loading");
            if (!text && !this.nullText) span.classList.add("is-empty");
        });
        return span;
    }
}

class DataviewBlockWidget extends WidgetType {
    constructor(
        readonly lang: "dataview" | "dataviewjs",
        readonly source: string,
        readonly currentPath: string,
        readonly settings: DataviewRuntimeSettings,
        readonly onOpen?: (path: string, line?: number) => void,
        readonly generation: number = 0,
    ) {
        super();
    }

    eq(other: DataviewBlockWidget): boolean {
        return other.lang === this.lang && other.source === this.source && other.currentPath === this.currentPath
            && other.generation === this.generation
            && dataviewSettingsSignature(other.settings) === dataviewSettingsSignature(this.settings);
    }

    toDOM(view: EditorView): HTMLElement {
        const wrap = document.createElement("div");
        wrap.className = "syfe-dv-block";
        wrap.contentEditable = "false";
        wrap.setAttribute("aria-label", this.lang === "dataviewjs" ? "DataviewJS" : "Dataview 查询");

        const head = document.createElement("div");
        head.className = "syfe-dv-block__head";
        const badge = document.createElement("span");
        badge.className = "syfe-dv-block__badge";
        badge.textContent = this.lang === "dataviewjs" ? "DataviewJS" : "Dataview";
        const src = document.createElement("span");
        src.className = "syfe-dv-block__src";
        src.textContent = this.source.replace(/\s+/g, " ").trim().slice(0, 100) || "（空查询）";
        src.title = this.source.slice(0, 500);
        head.appendChild(badge);
        head.appendChild(src);
        wrap.appendChild(head);

        const body = document.createElement("div");
        body.className = "syfe-dv-block__body";
        body.textContent = "正在运行…";
        wrap.appendChild(body);

        wrap.addEventListener("mousedown", e => {
            if (!(e.target as HTMLElement).closest("[data-dv-open],a,button")) e.preventDefault();
            e.stopPropagation();
        });
        body.addEventListener("click", e => {
            const target = (e.target as HTMLElement).closest("[data-dv-open]") as HTMLElement | null;
            if (!target || !this.onOpen) return;
            e.preventDefault();
            e.stopPropagation();
            const path = target.dataset.dvOpen || "";
            const line = Number(target.dataset.dvLine || 0);
            if (path) this.onOpen(path, line > 0 ? line : undefined);
        });

        void this.render(body).finally(() => {
            if (wrap.isConnected) view.requestMeasure();
        });
        return wrap;
    }

    private async render(body: HTMLElement): Promise<void> {
        try {
            if (this.lang === "dataviewjs" && !this.settings.enableDataviewJs) {
                body.innerHTML = `<div class="syfe-dv-disabled">DataviewJS 已禁用，请在「Dataview 运行设置」中开启。</div>`;
                return;
            }
            const scan = await scanPropertyNotesCached();
            if (this.lang === "dataviewjs") {
                const res = await runDataviewJs(this.source, scan, {currentPath: this.currentPath});
                body.innerHTML = res.html;
                if (res.logs.length) {
                    const logs = document.createElement("details");
                    logs.className = "syfe-dv-logs";
                    const summary = document.createElement("summary");
                    summary.textContent = `控制台输出（${res.logs.length}）`;
                    const pre = document.createElement("pre");
                    pre.textContent = res.logs.join("\n");
                    logs.appendChild(summary);
                    logs.appendChild(pre);
                    body.appendChild(logs);
                }
            } else {
                const res = runPropertyQuery(this.source, scan);
                body.innerHTML = renderQueryResult(res, this.settings);
            }
        } catch (e) {
            body.innerHTML = `<div class="syfe-dv-error">Dataview 执行失败：${esc((e as Error)?.message || e)}</div>`;
        }
    }

    ignoreEvent(): boolean {
        return true;
    }
}

export interface Cm6DataviewOptions {
    currentPath: string;
    onOpen?: (path: string, line?: number) => void;
    getSettings?: () => DataviewRuntimeSettings;
}

function buildDecorations(state: EditorState, opts: Cm6DataviewOptions, generation = 0): DecorationSet {
    const settings = (opts.getSettings?.() || normalizeDataviewRuntimeSettings(undefined));
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanDataviewBlocks(state, settings)) {
        ranges.push(Decoration.replace({
            widget: new DataviewBlockWidget(block.lang, block.source, opts.currentPath, settings, opts.onOpen, generation),
            block: true,
        }).range(block.from, block.to));
    }
    const nullText = formatDataviewNull(settings);
    for (const span of scanInlineExpressions(state, settings)) {
        ranges.push(Decoration.replace({
            widget: new DataviewInlineWidget(
                span.expr,
                opts.currentPath,
                span.kind,
                nullText,
                settings.inlineQueryPrefix,
                settings.inlineJsQueryPrefix,
                generation,
            ),
        }).range(span.from, span.to));
    }
    return Decoration.set(ranges, true);
}

class DataviewRefreshListener {
    private timer: number | null = null;
    // 每次自动/事件刷新递增代数并写入 widget.eq，强制 CM6 重新创建 DOM 并重新求值内联 JS。
    private generation = 0;
    private readonly onRefreshEvent: () => void;

    constructor(private readonly view: EditorView, private readonly opts: Cm6DataviewOptions) {
        this.onRefreshEvent = () => {
            this.restartTimer();
            this.refresh();
        };
        window.addEventListener(DATAVIEW_REFRESH_EVENT, this.onRefreshEvent);
        this.restartTimer();
    }

    private settings(): DataviewRuntimeSettings {
        return this.opts.getSettings?.() || normalizeDataviewRuntimeSettings(undefined);
    }

    private refresh(): void {
        try {
            this.view.dispatch({effects: [dataviewRefreshEffect.of(++this.generation)]});
        } catch { /* 视图销毁中忽略 */ }
    }

    restartTimer(): void {
        if (this.timer !== null) {
            window.clearInterval(this.timer);
            this.timer = null;
        }
        const settings = this.settings();
        if (!settings.refreshEnabled) return;
        this.timer = window.setInterval(() => {
            if (!this.view.dom.isConnected) return;
            this.refresh();
        }, Math.max(500, settings.refreshInterval));
    }

    destroy(): void {
        if (this.timer !== null) window.clearInterval(this.timer);
        this.timer = null;
        window.removeEventListener(DATAVIEW_REFRESH_EVENT, this.onRefreshEvent);
    }
}

/** 在 CM6 编辑/阅读态接管 ```dataview / ```dataviewjs 围栏与内联前缀表达式。 */
export function cm6DataviewBlocks(opts: Cm6DataviewOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: state => buildDecorations(state, opts),
        update(value, tr) {
            if (tr.docChanged) return buildDecorations(tr.state, opts);
            const refresh = tr.effects.find(e => e.is(dataviewRefreshEffect));
            if (refresh) return buildDecorations(tr.state, opts, refresh.value);
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    const listener = ViewPlugin.define(view => new DataviewRefreshListener(view, opts));
    return [field, listener];
}