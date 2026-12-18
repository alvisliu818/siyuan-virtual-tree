// 嵌套属性编辑器：把一条复杂 frontmatter 值解析成对象/数组/标量树，
// 支持逐层编辑、对象增删键、数组增删与上下移动，保存时序列化回 `key:` 之后的片段。
// 数据层用 yaml 包解析，保留 string / number / boolean / null / 日期 类型。
import {Dialog, showMessage} from "siyuan";
import {parse as parseYaml, stringify as stringifyYaml} from "yaml";

type ScalarKind = "string" | "number" | "boolean" | "null" | "date" | "datetime";

const KIND_LABELS: Array<[ScalarKind, string]> = [
    ["string", "文本"],
    ["number", "数字"],
    ["boolean", "布尔"],
    ["date", "日期"],
    ["datetime", "日期时间"],
    ["null", "空值 null"],
];

function isPlainObject(v: unknown): v is Record<string, any> {
    return !!v && typeof v === "object" && !Array.isArray(v);
}

function isDateString(v: string): boolean {
    return /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function isDateTimeString(v: string): boolean {
    return /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(v);
}

function kindOf(v: unknown): ScalarKind {
    if (v === null || v === undefined) return "null";
    if (typeof v === "boolean") return "boolean";
    if (typeof v === "number") return "number";
    if (typeof v === "string") {
        if (isDateString(v)) return "date";
        if (isDateTimeString(v)) return "datetime";
    }
    return "string";
}

function parseFragment(key: string, raw: string): any {
    const value = String(raw ?? "");
    const text = `${key}:${value.startsWith("\n") ? value : ` ${value}`}`;
    const doc = parseYaml(text);
    return doc?.[key] ?? null;
}

function stringifyFragment(key: string, value: any): string {
    const full = stringifyYaml({[key]: value}, {lineWidth: 0}).replace(/\r\n/g, "\n").replace(/\n+$/, "");
    const prefix = `${key}:`;
    let rest = full.startsWith(prefix) ? full.slice(prefix.length) : full.slice(full.indexOf(":") + 1);
    // 对象/数组保留换行（写成 `key:\n  child: x`）；标量去掉前导空格（写成 `key: value`）。
    if (!rest.startsWith("\n")) rest = rest.replace(/^[ \t]+/, "");
    return rest;
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function uniqueKey(obj: Record<string, any>): string {
    let key = "新键";
    let i = 2;
    while (Object.prototype.hasOwnProperty.call(obj, key)) key = `新键${i++}`;
    return key;
}

function replaceObjectKey(obj: Record<string, any>, oldKey: string, newKey: string): boolean {
    if (!newKey || newKey === oldKey) return false;
    if (Object.prototype.hasOwnProperty.call(obj, newKey)) return false;
    const entries = Object.entries(obj).map(([k, v]) => [k === oldKey ? newKey : k, v] as [string, any]);
    for (const k of Object.keys(obj)) delete obj[k];
    for (const [k, v] of entries) obj[k] = v;
    return true;
}

/**
 * 打开一条 frontmatter 属性的结构化编辑器。
 * onSave 收到的是 `key:` 之后的原始片段，可直接由文件属性对话框写回。
 */
export function openNestedPropertyDialog(key: string, rawValue: string, onSave: (fragment: string) => void): void {
    let root: any;
    let parseError = "";
    try {
        root = parseFragment(key, rawValue);
    } catch (e) {
        root = null;
        parseError = (e as Error)?.message || String(e);
    }

    const dialog = new Dialog({
        title: `嵌套属性：${key}`,
        content: `<div class="b3-dialog__content syfe-nested">
            <div class="syfe-nested__hint">对象/数组可逐层展开；键名改完按回车或点空白处生效。保存会重写 <code>${esc(key)}</code> 这一条属性，原片段里的注释与排版不保留。</div>
            ${parseError ? `<div class="syfe-nested__error">解析失败：${esc(parseError)}，已按空值打开。</div>` : ""}
            <div class="syfe-nested__tree"></div>
            <div class="syfe-nested__actions">
                <button class="b3-button b3-button--text" data-act="cancel">取消</button>
                <button class="b3-button" data-act="save">保存属性</button>
                <span class="syfe-nested__status"></span>
            </div>
        </div>`,
        width: "760px",
        height: "620px",
    });
    const treeEl = dialog.element.querySelector(".syfe-nested__tree") as HTMLElement;
    const statusEl = dialog.element.querySelector(".syfe-nested__status") as HTMLElement;
    const rerender = () => {
        treeEl.innerHTML = "";
        // 仅空白属性显示「转为对象/数组」，避免误点把已有标量值清空。
        if (!Array.isArray(root) && !isPlainObject(root) && (root === null || root === undefined || root === "")) {
            const convert = document.createElement("div");
            convert.className = "syfe-nested__convert";
            const toObject = document.createElement("button");
            toObject.className = "b3-button b3-button--outline";
            toObject.textContent = "转为对象";
            toObject.addEventListener("click", () => {
                root = {};
                rerender();
            });
            const toArray = document.createElement("button");
            toArray.className = "b3-button b3-button--outline";
            toArray.textContent = "转为数组";
            toArray.addEventListener("click", () => {
                root = [];
                rerender();
            });
            convert.append(toObject, toArray);
            treeEl.appendChild(convert);
        }
        treeEl.appendChild(renderNode(root, (next) => { root = next; }, rerender, 0));
    };

    (dialog.element.querySelector('[data-act="cancel"]') as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    (dialog.element.querySelector('[data-act="save"]') as HTMLButtonElement).addEventListener("click", () => {
        try {
            const fragment = stringifyFragment(key, root);
            onSave(fragment);
            statusEl.textContent = "已更新，回到文件属性后点「保存」写入文件";
            window.setTimeout(() => dialog.destroy(), 220);
        } catch (e) {
            showMessage(`序列化失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    });

    rerender();
}

function renderNode(
    value: any,
    onChange: (next: any) => void,
    rerender: () => void,
    depth: number,
): HTMLElement {
    if (Array.isArray(value)) return renderArray(value, onChange, rerender, depth);
    if (isPlainObject(value)) return renderObject(value, onChange, rerender, depth);
    return renderScalar(value, onChange, rerender);
}

function renderScalar(
    value: any,
    onChange: (next: any) => void,
    rerender: () => void,
): HTMLElement {
    const wrap = document.createElement("div");
    wrap.className = "syfe-nested__scalar";
    const kind = kindOf(value);
    const select = document.createElement("select");
    select.className = "b3-select syfe-nested__kind";
    for (const [k, label] of KIND_LABELS) {
        const opt = document.createElement("option");
        opt.value = k;
        opt.textContent = label;
        select.appendChild(opt);
    }
    select.value = kind;

    const input = document.createElement("input");
    input.className = "b3-text-field syfe-nested__input";
    const syncInput = () => {
        if (kind === "boolean") {
            const box = document.createElement("input");
            box.type = "checkbox";
            box.className = "b3-switch syfe-nested__check";
            box.checked = value === true;
            box.addEventListener("change", () => onChange(box.checked));
            wrap.replaceChildren(select, box);
            return;
        }
        if (kind === "null") {
            const span = document.createElement("span");
            span.className = "syfe-nested__null";
            span.textContent = "null";
            wrap.replaceChildren(select, span);
            return;
        }
        if (kind === "number") {
            input.type = "number";
            input.step = "any";
            input.value = Number.isFinite(Number(value)) ? String(value) : "0";
            input.addEventListener("input", () => {
                const n = Number(input.value);
                onChange(Number.isFinite(n) ? n : 0);
            });
        } else if (kind === "date") {
            input.type = "date";
            input.value = String(value).slice(0, 10);
            input.addEventListener("change", () => onChange(input.value));
        } else if (kind === "datetime") {
            input.type = "datetime-local";
            input.value = String(value).slice(0, 16).replace(" ", "T");
            input.addEventListener("change", () => onChange(input.value.replace("T", " ")));
        } else {
            input.type = "text";
            input.value = value == null ? "" : String(value);
            input.addEventListener("input", () => onChange(input.value));
        }
        wrap.replaceChildren(select, input);
    };
    select.addEventListener("change", () => {
        const nextKind = select.value as ScalarKind;
        let next: any = value;
        if (nextKind === "null") next = null;
        else if (nextKind === "number") next = Number.isFinite(Number(value)) ? Number(value) : 0;
        else if (nextKind === "boolean") next = value === true || value === "true";
        else if (nextKind === "date") next = String(value ?? "").slice(0, 10) || new Date().toISOString().slice(0, 10);
        else if (nextKind === "datetime") next = String(value ?? "").slice(0, 16).replace("T", " ") || new Date().toISOString().slice(0, 16).replace("T", " ");
        else next = value == null ? "" : String(value);
        onChange(next);
        rerender();
    });
    syncInput();
    return wrap;
}

function renderObject(
    obj: Record<string, any>,
    onChange: (next: any) => void,
    rerender: () => void,
    depth: number,
): HTMLElement {
    const box = document.createElement("div");
    box.className = "syfe-nested__object";
    if (depth > 12) {
        box.textContent = "嵌套过深，已停止展开";
        return box;
    }
    const entries = Object.entries(obj);
    if (!entries.length) {
        const empty = document.createElement("div");
        empty.className = "syfe-nested__empty";
        empty.textContent = "空对象 {}";
        box.appendChild(empty);
    }
    for (const [key, child] of entries) {
        const row = document.createElement("div");
        row.className = "syfe-nested__row";
        const keyInput = document.createElement("input");
        keyInput.className = "b3-text-field syfe-nested__key";
        keyInput.value = key;
        keyInput.title = "属性名";
        const commitKey = () => {
            const nextKey = keyInput.value.trim();
            if (!nextKey || nextKey === key) {
                keyInput.value = key;
                return;
            }
            if (!replaceObjectKey(obj, key, nextKey)) {
                showMessage(`键名「${nextKey}」已存在或为空`, 3000, "error");
                keyInput.value = key;
                return;
            }
            rerender();
        };
        keyInput.addEventListener("change", commitKey);
        keyInput.addEventListener("keydown", (e) => {
            if (e.key === "Enter") {
                e.preventDefault();
                commitKey();
            }
        });
        const valueHost = document.createElement("div");
        valueHost.className = "syfe-nested__value";
        valueHost.appendChild(renderNode(child, (next) => {
            obj[key] = next;
            onChange(obj);
        }, rerender, depth + 1));
        const del = document.createElement("button");
        del.className = "b3-button b3-button--text syfe-nested__del";
        del.textContent = "删除";
        del.title = "删除这个键";
        del.addEventListener("click", () => {
            delete obj[key];
            onChange(obj);
            rerender();
        });
        row.append(keyInput, valueHost, del);
        box.appendChild(row);
    }
    const addBar = document.createElement("div");
    addBar.className = "syfe-nested__addbar";
    const add = document.createElement("button");
    add.className = "b3-button b3-button--outline syfe-nested__add";
    add.textContent = "+ 键";
    add.addEventListener("click", () => {
        obj[uniqueKey(obj)] = "";
        onChange(obj);
        rerender();
    });
    const addObj = document.createElement("button");
    addObj.className = "b3-button b3-button--text syfe-nested__add";
    addObj.textContent = "+ 对象";
    addObj.addEventListener("click", () => {
        obj[uniqueKey(obj)] = {};
        onChange(obj);
        rerender();
    });
    const addArr = document.createElement("button");
    addArr.className = "b3-button b3-button--text syfe-nested__add";
    addArr.textContent = "+ 数组";
    addArr.addEventListener("click", () => {
        obj[uniqueKey(obj)] = [];
        onChange(obj);
        rerender();
    });
    addBar.append(add, addObj, addArr);
    box.appendChild(addBar);
    return box;
}

function renderArray(
    arr: any[],
    onChange: (next: any) => void,
    rerender: () => void,
    depth: number,
): HTMLElement {
    const box = document.createElement("div");
    box.className = "syfe-nested__array";
    if (depth > 12) {
        box.textContent = "嵌套过深，已停止展开";
        return box;
    }
    if (!arr.length) {
        const empty = document.createElement("div");
        empty.className = "syfe-nested__empty";
        empty.textContent = "空数组 []";
        box.appendChild(empty);
    }
    arr.forEach((child, index) => {
        const row = document.createElement("div");
        row.className = "syfe-nested__row syfe-nested__row--array";
        const badge = document.createElement("span");
        badge.className = "syfe-nested__index";
        badge.textContent = `[${index}]`;
        const valueHost = document.createElement("div");
        valueHost.className = "syfe-nested__value";
        valueHost.appendChild(renderNode(child, (next) => {
            arr[index] = next;
            onChange(arr);
        }, rerender, depth + 1));
        const tools = document.createElement("div");
        tools.className = "syfe-nested__tools";
        const up = document.createElement("button");
        up.className = "b3-button b3-button--text";
        up.textContent = "↑";
        up.title = "上移";
        up.disabled = index === 0;
        up.addEventListener("click", () => {
            if (index <= 0) return;
            const [item] = arr.splice(index, 1);
            arr.splice(index - 1, 0, item);
            onChange(arr);
            rerender();
        });
        const down = document.createElement("button");
        down.className = "b3-button b3-button--text";
        down.textContent = "↓";
        down.title = "下移";
        down.disabled = index === arr.length - 1;
        down.addEventListener("click", () => {
            if (index >= arr.length - 1) return;
            const [item] = arr.splice(index, 1);
            arr.splice(index + 1, 0, item);
            onChange(arr);
            rerender();
        });
        const del = document.createElement("button");
        del.className = "b3-button b3-button--text syfe-nested__del";
        del.textContent = "删除";
        del.title = "删除这一项";
        del.addEventListener("click", () => {
            arr.splice(index, 1);
            onChange(arr);
            rerender();
        });
        tools.append(up, down, del);
        row.append(badge, valueHost, tools);
        box.appendChild(row);
    });
    const addBar = document.createElement("div");
    addBar.className = "syfe-nested__addbar";
    const add = document.createElement("button");
    add.className = "b3-button b3-button--outline syfe-nested__add";
    add.textContent = "+ 项";
    add.addEventListener("click", () => {
        arr.push("");
        onChange(arr);
        rerender();
    });
    const addObj = document.createElement("button");
    addObj.className = "b3-button b3-button--text syfe-nested__add";
    addObj.textContent = "+ 对象";
    addObj.addEventListener("click", () => {
        arr.push({});
        onChange(arr);
        rerender();
    });
    const addArr = document.createElement("button");
    addArr.className = "b3-button b3-button--text syfe-nested__add";
    addArr.textContent = "+ 数组";
    addArr.addEventListener("click", () => {
        arr.push([]);
        onChange(arr);
        rerender();
    });
    addBar.append(add, addObj, addArr);
    box.appendChild(addBar);
    return box;
}