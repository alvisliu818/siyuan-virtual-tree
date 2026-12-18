// CM6 Meta Bind 内联实时控件：把正文里的 INPUT[...] / VIEW[...] 直接渲染为控件，
// 修改后立即写回 frontmatter（只替换 frontmatter 变更区间，尽量保持正文光标位置）。
import {StateField, type Extension} from "@codemirror/state";
import {Decoration, EditorView, WidgetType, type DecorationSet} from "@codemirror/view";
import {
    defaultValueForField,
    getMetaBindValue,
    parseMetaBindDisplays,
    parseMetaBindFields,
    readMetaBindFrontmatter,
    setMetaBindValueInText,
    type MetaBindDisplay,
    type MetaBindField,
} from "../utils/meta-bind";

const ANY_FENCE = /^\s*(`{3,}|~{3,})/;
const CLOSE_FENCE = /^\s*(`{3,}|~{3,})\s*$/;
const INLINE_RE = /INPUT\[[^\]]+\]|VIEW\[[^\]]+\](?:\[[^\]]*\])?/g;

interface InlineMetaItem {
    from: number;
    to: number;
    kind: "input" | "view";
    field?: MetaBindField;
    display?: MetaBindDisplay;
    value: any;
}

function insideInlineCode(text: string, pos: number): boolean {
    let ticks = 0;
    for (let i = 0; i < pos && i < text.length; i++) {
        if (text[i] === "`") ticks++;
    }
    return ticks % 2 === 1;
}

function scanInlineMetaFields(state: EditorView["state"]): InlineMetaItem[] {
    const out: InlineMetaItem[] = [];
    const doc = state.doc;
    // 跳过 frontmatter 区间
    let fmEnd = 0;
    if (doc.lines >= 2 && doc.line(1).text.trim() === "---") {
        for (let n = 2; n <= doc.lines; n++) {
            if (doc.line(n).text.trim() === "---") {
                fmEnd = n;
                break;
            }
        }
    }
    const root = readMetaBindFrontmatter(doc.toString());
    let fenceMarker = "";
    for (let n = fmEnd + 1; n <= doc.lines; n++) {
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
        INLINE_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = INLINE_RE.exec(text))) {
            if (insideInlineCode(text, m.index)) continue;
            const raw = m[0];
            const from = line.from + m.index;
            const to = from + raw.length;
            if (raw.startsWith("INPUT[")) {
                const field = parseMetaBindFields(raw)[0];
                if (!field || field.type === "unknown") continue;
                const value = getMetaBindValue(root, field.key);
                out.push({from, to, kind: "input", field, value: value === undefined || value === null || value === "" ? defaultValueForField(field) : value});
            } else {
                const display = parseMetaBindDisplays(raw)[0];
                if (!display) continue;
                out.push({from, to, kind: "view", display, value: getMetaBindValue(root, display.key)});
            }
        }
    }
    return out;
}

function stopEditorEvents(el: HTMLElement): void {
    for (const type of ["mousedown", "pointerdown", "click", "keydown", "keyup", "beforeinput", "input", "change"]) {
        el.addEventListener(type, ev => ev.stopPropagation());
    }
}

function applyMetaBindUpdate(view: EditorView, key: string, value: any): void {
    const oldText = view.state.doc.toString();
    const res = setMetaBindValueInText(oldText, key, value);
    if (!res.ok) {
        console.warn("[syfe-metabind] 写回 frontmatter 失败:", res.error);
        return;
    }
    const next = res.text;
    if (next === oldText) return;
    // 最小差异区间替换，避免整篇替换把正文里的选区/光标顶到文末
    let start = 0;
    while (start < oldText.length && start < next.length && oldText.charCodeAt(start) === next.charCodeAt(start)) start++;
    let oldEnd = oldText.length;
    let nextEnd = next.length;
    while (oldEnd > start && nextEnd > start && oldText.charCodeAt(oldEnd - 1) === next.charCodeAt(nextEnd - 1)) {
        oldEnd--;
        nextEnd--;
    }
    try {
        view.dispatch({
            changes: {from: start, to: oldEnd, insert: next.slice(start, nextEnd)},
            userEvent: "input.metabind",
        });
    } catch (e) {
        console.warn("[syfe-metabind] 更新编辑器失败:", e);
    }
}

function stringListValue(value: any): string[] {
    if (Array.isArray(value)) return value.map(x => String(x ?? "")).filter(Boolean);
    if (typeof value === "string" && value.trim()) {
        const text = value.trim();
        if (text.startsWith("[") && text.endsWith("]")) {
            return text.slice(1, -1).split(/[,，]/).map(x => x.trim().replace(/^["']|["']$/g, "")).filter(Boolean);
        }
        return text.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
    }
    return [];
}

class MetaBindInputWidget extends WidgetType {
    constructor(readonly field: MetaBindField, readonly value: any) {
        super();
    }

    eq(other: MetaBindInputWidget): boolean {
        return other.field.raw === this.field.raw
            && other.field.key === this.field.key
            && other.field.type === this.field.type
            && JSON.stringify(other.value) === JSON.stringify(this.value);
    }

    ignoreEvent(): boolean {
        return false;
    }

    toDOM(view: EditorView): HTMLElement {
        const field = this.field;
        const wrap = document.createElement("span");
        wrap.className = `syfe-mb-inline syfe-mb-inline--${field.type}`;
        wrap.dataset.mbKey = field.key;
        wrap.dataset.mbType = field.type;
        wrap.title = `${field.title ? `${field.title} · ` : ""}${field.key} · ${field.type}`;
        wrap.contentEditable = "false";
        stopEditorEvents(wrap);
        const commit = (value: any) => applyMetaBindUpdate(view, field.key, value);
        const val = this.value;

        const makeInput = (type: string, value: string, placeholder = "", autoCommit = true): HTMLInputElement => {
            const el = document.createElement("input");
            el.className = "b3-text-field syfe-mb-inline__input";
            el.type = type;
            el.value = value;
            if (placeholder) el.placeholder = placeholder;
            el.autocomplete = "off";
            if (autoCommit) {
                el.addEventListener("change", () => commit(el.value));
            }
            el.addEventListener("keydown", (ev) => {
                if (ev.key === "Enter") {
                    ev.preventDefault();
                    el.blur();
                }
            });
            return el;
        };

        switch (field.type) {
            case "toggle": {
                const cb = document.createElement("input");
                cb.type = "checkbox";
                cb.className = "syfe-mb-inline__toggle";
                cb.checked = val === true || val === "true";
                cb.setAttribute("aria-label", field.key);
                cb.addEventListener("change", () => commit(cb.checked));
                wrap.appendChild(cb);
                break;
            }
            case "textarea": {
                const ta = document.createElement("textarea");
                ta.className = "b3-text-field syfe-mb-inline__textarea";
                ta.rows = 2;
                ta.value = String(val ?? "");
                if (field.placeholder) ta.placeholder = field.placeholder;
                ta.addEventListener("change", () => commit(ta.value));
                ta.addEventListener("keydown", (ev) => {
                    if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
                        ev.preventDefault();
                        ta.blur();
                    }
                });
                wrap.appendChild(ta);
                break;
            }
            case "number": {
                const input = makeInput("number", val == null || val === "" ? "" : String(val), "", false);
                if (field.step) input.step = String(field.step);
                input.addEventListener("change", () => {
                    const n = Number(input.value);
                    commit(input.value.trim() === "" || !Number.isFinite(n) ? 0 : n);
                });
                wrap.appendChild(input);
                break;
            }
            case "slider": {
                const min = field.min ?? 0;
                const max = field.max ?? 100;
                const step = field.step ?? 1;
                const range = makeInput("range", String(Number(val) || min), "", false);
                range.min = String(min);
                range.max = String(max);
                range.step = String(step);
                range.classList.add("syfe-mb-inline__range");
                const shown = document.createElement("span");
                shown.className = "syfe-mb-inline__slider-value";
                shown.textContent = range.value;
                range.addEventListener("input", () => { shown.textContent = range.value; });
                range.addEventListener("change", () => commit(Number(range.value)));
                wrap.append(range, shown);
                break;
            }
            case "progressbar": {
                const min = field.min ?? 0;
                const max = field.max ?? 100;
                const step = field.step ?? 1;
                const span = Math.max(1e-9, max - min);
                const numeric = Number.isFinite(Number(val)) ? Number(val) : min;
                const clampVal = Math.min(Math.max(numeric, Math.min(min, max)), Math.max(min, max));
                const bar = document.createElement("progress");
                bar.className = "syfe-mb-inline__progress";
                bar.max = 100;
                bar.value = Math.min(100, Math.max(0, ((clampVal - min) / span) * 100));
                const range = makeInput("range", String(clampVal), "", false);
                range.min = String(min);
                range.max = String(max);
                range.step = String(step);
                range.classList.add("syfe-mb-inline__range");
                const shown = document.createElement("span");
                shown.className = "syfe-mb-inline__slider-value";
                shown.textContent = String(clampVal);
                const sync = () => {
                    const cur = Number(range.value);
                    shown.textContent = String(cur);
                    bar.value = Math.min(100, Math.max(0, ((cur - min) / span) * 100));
                };
                range.addEventListener("input", sync);
                range.addEventListener("change", () => commit(Number(range.value)));
                wrap.append(bar, range, shown);
                break;
            }
            case "date": {
                const v = String(val ?? "");
                const input = makeInput("date", /^\d{4}-\d{2}-\d{2}/.test(v) ? v.slice(0, 10) : "");
                wrap.appendChild(input);
                break;
            }
            case "time": {
                const v = String(val ?? "");
                const input = makeInput("time", /^\d{2}:\d{2}/.test(v) ? v.slice(0, 8) : "");
                wrap.appendChild(input);
                break;
            }
            case "datetime": {
                const v = String(val ?? "").replace(" ", "T");
                const input = makeInput("datetime-local", /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(v) ? v.slice(0, 16) : "");
                wrap.appendChild(input);
                break;
            }
            case "select": {
                const select = document.createElement("select");
                select.className = "b3-select syfe-mb-inline__select";
                const options = field.options.length ? field.options.slice() : [];
                const current = String(val ?? "");
                if (current && !options.includes(current)) options.unshift(current);
                if (!current) options.unshift("");
                select.innerHTML = options.map(opt =>
                    `<option value="${opt.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}"${opt === current ? " selected" : ""}>${opt === "" ? "—" : opt.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</option>`,
                ).join("");
                select.addEventListener("change", () => commit(select.value));
                wrap.appendChild(select);
                break;
            }
            case "multiselect": {
                const selected = new Set(stringListValue(val));
                const options = Array.from(new Set([...field.options, ...selected]));
                const group = document.createElement("span");
                group.className = "syfe-mb-inline__checks";
                for (const opt of options) {
                    const label = document.createElement("label");
                    label.className = "syfe-mb-inline__check";
                    const cb = document.createElement("input");
                    cb.type = "checkbox";
                    cb.checked = selected.has(opt);
                    cb.dataset.mbOption = opt;
                    cb.addEventListener("change", () => {
                        const next = new Set<string>();
                        group.querySelectorAll<HTMLInputElement>("input[data-mb-option]").forEach(x => {
                            if (x.checked && x.dataset.mbOption) next.add(x.dataset.mbOption);
                        });
                        commit(Array.from(next));
                    });
                    const text = document.createElement("span");
                    text.textContent = opt;
                    label.append(cb, text);
                    group.appendChild(label);
                }
                wrap.appendChild(group);
                break;
            }
            case "suggester": {
                const listId = `syfe-mb-options-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
                const input = makeInput("text", String(val ?? ""), "输入或选择…");
                input.setAttribute("list", listId);
                const dl = document.createElement("datalist");
                dl.id = listId;
                for (const opt of field.options) {
                    const op = document.createElement("option");
                    op.value = opt;
                    dl.appendChild(op);
                }
                wrap.append(input, dl);
                break;
            }
            case "list": {
                const input = makeInput("text", stringListValue(val).join(", "), "多个值用逗号分隔");
                input.classList.add("syfe-mb-inline__list");
                input.addEventListener("change", () => {
                    const items = input.value.split(/[,，\n]/).map(x => x.trim()).filter(Boolean);
                    commit(items);
                });
                wrap.appendChild(input);
                break;
            }
            case "url":
            case "email":
            case "password": {
                const input = makeInput(field.type, String(val ?? ""), field.type === "url" ? "https://…" : "");
                wrap.appendChild(input);
                break;
            }
            default: {
                const input = makeInput("text", String(val ?? ""), field.placeholder || "");
                wrap.appendChild(input);
                break;
            }
        }
        return wrap;
    }
}

class MetaBindViewWidget extends WidgetType {
    constructor(readonly display: MetaBindDisplay, readonly value: any) {
        super();
    }

    eq(other: MetaBindViewWidget): boolean {
        return other.display.raw === this.display.raw
            && other.display.key === this.display.key
            && other.display.label === this.display.label
            && JSON.stringify(other.value) === JSON.stringify(this.value);
    }

    toDOM(): HTMLElement {
        const span = document.createElement("span");
        span.className = "syfe-mb-view";
        span.dataset.mbKey = this.display.key;
        span.title = this.display.raw;
        const label = document.createElement("span");
        label.className = "syfe-mb-view__label";
        label.textContent = this.display.label || this.display.key;
        const value = document.createElement("span");
        value.className = "syfe-mb-view__value";
        const val = this.value;
        if (val === undefined || val === null || val === "") {
            value.textContent = "—";
            value.classList.add("is-empty");
        } else if (Array.isArray(val)) {
            if (!val.length) {
                value.textContent = "—";
                value.classList.add("is-empty");
            } else {
                for (const item of val) {
                    const chip = document.createElement("span");
                    chip.className = "syfe-mb-view__chip";
                    chip.textContent = String(item ?? "");
                    value.appendChild(chip);
                }
            }
        } else if (typeof val === "boolean") {
            value.textContent = val ? "✓" : "✗";
        } else if (typeof val === "object") {
            value.textContent = JSON.stringify(val);
        } else {
            value.textContent = String(val);
        }
        span.append(label, value);
        return span;
    }
}

function buildMetaBindDecorations(state: EditorView["state"]): DecorationSet {
    const decos = scanInlineMetaFields(state).map(item => {
        const widget = item.kind === "input"
            ? new MetaBindInputWidget(item.field!, item.value)
            : new MetaBindViewWidget(item.display!, item.value);
        return Decoration.replace({widget}).range(item.from, item.to);
    });
    return Decoration.set(decos, true);
}

export function cm6MetaBindInline(): Extension {
    const field = StateField.define<DecorationSet>({
        create: state => buildMetaBindDecorations(state),
        update(value, tr) {
            if (tr.docChanged) return buildMetaBindDecorations(tr.state);
            return value.map(tr.changes);
        },
        provide: f => EditorView.decorations.from(f),
    });
    return [field];
}