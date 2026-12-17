// CM6 Dataview 围栏块与内联表达式（Dataview 剩余缺口：
// 让 ```dataview / ```dataviewjs 代码块和内联 `= 表达式` 在编辑/阅读态直接运行，
// 不必打开「属性查询」弹窗）。
//
// 查询与数据复用属性画廊扫描缓存与 DataviewJS 轻量运行时；只读渲染，不改源文件。
import {EditorState, StateField, type Extension, type Range} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {scanPropertyNotesCached, type PropertyScanResult} from "../utils/property-browser";
import {runPropertyQuery, type PropertyQueryResult} from "../utils/property-query";
import {runDataviewJs} from "../utils/dataview-js";
import {evalExpression, toText, type ExprValue} from "../utils/query-expr";
import type {PropertyNote} from "../utils/property-parse";
import {basename, dirname} from "../utils/path";

const OPEN_FENCE = /^\s*(`{3,}|~{3,})\s*(dataview|dataviewjs)\s*$/i;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
const ANY_FENCE = /^\s*(`{3,}|~{3,})/;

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

function scanDataviewBlocks(state: EditorState): DvBlock[] {
    const out: DvBlock[] = [];
    const doc = state.doc;
    for (let n = 1; n <= doc.lines; n++) {
        const open = OPEN_FENCE.exec(doc.line(n).text);
        if (!open) continue;
        const marker = open[1][0];
        const lang = open[2].toLowerCase() as DvBlock["lang"];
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

function scanInlineExpressions(state: EditorState): InlineSpan[] {
    const out: InlineSpan[] = [];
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
        // 行内代码 `= expr`（Dataview DQL）或 `$= expr`（行内 DataviewJS）
        const re = /`([^`\n]+)`/g;
        let m: RegExpExecArray | null;
        while ((m = re.exec(text)) !== null) {
            const inner = m[1];
            const jsInline = /^\$=\s*\S/.test(inner);
            const dqlInline = !jsInline && /^=\s*\S/.test(inner);
            if (!jsInline && !dqlInline) continue;
            const expr = inner.replace(/^\$?=\s*/, "").trim();
            if (!expr) continue;
            out.push({
                from: line.from + m.index,
                to: line.from + m.index + m[0].length,
                expr,
                kind: jsInline ? "js" : "dql",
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

async function evalInline(expr: string, currentPath: string): Promise<string> {
    try {
        const scan = await scanPropertyNotesCached();
        const note = findCurrentNote(scan, currentPath);
        const value = evalExpression(expr, {field: makeInlineContext(note)});
        if (value === null || value === undefined) return "";
        return toText(value);
    } catch {
        return "";
    }
}

async function evalInlineJs(expr: string, currentPath: string): Promise<string> {
    try {
        const scan = await scanPropertyNotesCached();
        const res = await runDataviewJs(`return (${expr});`, scan, {currentPath});
        const holder = document.createElement("div");
        holder.innerHTML = res.html;
        return (holder.textContent || "").trim();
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

function renderQueryResult(res: PropertyQueryResult): string {
    const footer = `<div class="syfe-dv-foot">${res.matched} 条结果 · 扫描 ${res.scanned} 篇${res.truncated ? " · 已截断" : ""}${res.groupCount ? ` · ${res.groupCount} 组` : ""}</div>`;
    if (res.query.kind === "calendar") {
        const days = res.calendarDays || [];
        if (!days.length) return `<div class="syfe-dv-empty">这个范围没有匹配的日期</div>`;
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
                ? cells.map((c, idx) => idx === 0 || c ? c : "").filter(Boolean).join(" · ")
                : (cells[0] || row.note?.title || row.note?.path || "");
            const extra = cells.length > 1 && res.query.kind !== "task" ? ` <span class="syfe-dv-muted">${esc(cells.slice(1).filter(Boolean).join(" · "))}</span>` : "";
            return `<li class="syfe-dv-row"${rowAttrs(res, i)}>${esc(text)}${extra}</li>`;
        }).join("")}</${tag}>${footer}`;
    }
    const head = (res.headers || []).map(h => `<th>${esc(h)}</th>`).join("");
    const body = res.rows.map((row, i) => `<tr class="syfe-dv-row"${rowAttrs(res, i)}>${row.cells.map(c => `<td>${esc(c)}</td>`).join("")}</tr>`).join("");
    return `<div class="syfe-dv-tablewrap"><table class="syfe-dv-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>${footer}`;
}

class DataviewInlineWidget extends WidgetType {
    constructor(readonly expr: string, readonly currentPath: string, readonly kind: "dql" | "js" = "dql") {
        super();
    }

    eq(other: DataviewInlineWidget): boolean {
        return other.expr === this.expr && other.currentPath === this.currentPath && other.kind === this.kind;
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-dv-inline is-loading";
        span.textContent = "…";
        span.title = this.kind === "js" ? `DataviewJS 内联：$= ${this.expr}` : `Dataview 内联：= ${this.expr}`;
        span.setAttribute("aria-label", this.kind === "js" ? "DataviewJS 内联表达式" : "Dataview 内联表达式");
        span.addEventListener("mousedown", e => e.preventDefault());
        const task = this.kind === "js" ? evalInlineJs(this.expr, this.currentPath) : evalInline(this.expr, this.currentPath);
        void task.then(text => {
            span.textContent = text || "∅";
            span.classList.remove("is-loading");
            if (!text) span.classList.add("is-empty");
        });
        return span;
    }
}

class DataviewBlockWidget extends WidgetType {
    constructor(
        readonly lang: "dataview" | "dataviewjs",
        readonly source: string,
        readonly currentPath: string,
        readonly onOpen?: (path: string, line?: number) => void,
    ) {
        super();
    }

    eq(other: DataviewBlockWidget): boolean {
        return other.lang === this.lang && other.source === this.source && other.currentPath === this.currentPath;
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
                body.innerHTML = renderQueryResult(res);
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
}

function buildDecorations(state: EditorState, opts: Cm6DataviewOptions): DecorationSet {
    const ranges: Array<Range<Decoration>> = [];
    for (const block of scanDataviewBlocks(state)) {
        ranges.push(Decoration.replace({
            widget: new DataviewBlockWidget(block.lang, block.source, opts.currentPath, opts.onOpen),
            block: true,
        }).range(block.from, block.to));
    }
    for (const span of scanInlineExpressions(state)) {
        ranges.push(Decoration.replace({
            widget: new DataviewInlineWidget(span.expr, opts.currentPath, span.kind),
        }).range(span.from, span.to));
    }
    return Decoration.set(ranges, true);
}

/** 在 CM6 编辑/阅读态接管 ```dataview / ```dataviewjs 围栏与 `= 表达式` 内联代码。 */
export function cm6DataviewBlocks(opts: Cm6DataviewOptions): Extension[] {
    const field = StateField.define<DecorationSet>({
        create: state => buildDecorations(state, opts),
        update(value, tr) {
            if (tr.docChanged) return buildDecorations(tr.state, opts);
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    return [field];
}