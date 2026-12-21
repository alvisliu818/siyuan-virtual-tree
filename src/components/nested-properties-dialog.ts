// 嵌套属性编辑器（Obsidian nested-properties 的思源移植）。
// 把 Markdown frontmatter 解析成对象/数组树，支持标量就地编辑、对象增删键、
// 数组增删项/上下移动，最后写回 frontmatter。仅支持标准 YAML 子集。
import {Dialog, showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {normalizePath} from "../utils/path";
import {getVisibleMarkdownContent} from "../tabs/markdown-tab";
import {splitFrontmatter} from "../utils/heading-tools";
import {
    addArrayItem,
    addObjectChild,
    coerceScalar,
    deleteAtPath,
    getAtPath,
    isPlainObject,
    kindOfValue,
    moveArrayItem,
    parseYamlSubset,
    setAtPath,
    stringifyYamlSubset,
    type NestedKind,
    type NestedPath,
} from "../utils/nested-yaml";

function esc(s: string): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function uniqueKey(obj: Record<string, any>, base: string): string {
    if (!(base in obj)) return base;
    let n = 2;
    while (`${base}${n}` in obj) n++;
    return `${base}${n}`;
}

function renameObjectKey(root: any, parentPath: NestedPath, oldKey: string, rawNewKey: string): any {
    const newKey = rawNewKey.trim();
    if (!newKey || newKey === oldKey) return root;
    const parent = getAtPath(root, parentPath);
    if (!isPlainObject(parent)) return root;
    const next: Record<string, any> = {};
    for (const [k, v] of Object.entries(parent)) {
        if (k === oldKey) next[newKey] = v;
        else next[k] = v;
    }
    return setAtPath(root, parentPath, next);
}

export async function openNestedPropertiesDialog(plugin: any): Promise<void> {
    const visible = getVisibleMarkdownContent(plugin);
    const visiblePath = visible?.path && !/^[a-z]+:\/\//i.test(visible.path) ? visible.path : "";
    let path = visiblePath;
    let originalText = visible?.text || "";
    let bodyText = "";
    let frontmatterRaw = "";
    let root: Record<string, any> = {};
    let parseError = "";
    let dirty = false;
    const expanded = new Set<string>([""]);

    const dialog = new Dialog({
        title: "嵌套属性编辑（frontmatter 对象 / 数组）",
        width: "760px",
        height: "680px",
        content: `<div class="b3-dialog__content syfe-nestedprops">
            <div class="syfe-nestedprops__bar">
                <input class="b3-text-field fn__flex-1" data-role="path" value="${esc(path)}" placeholder="Markdown 文件路径" />
                <button class="b3-button b3-button--outline" data-act="load">读取</button>
                <button class="b3-button" data-act="save">保存 frontmatter</button>
            </div>
            <div class="syfe-nestedprops__hint">对象 / 数组可展开收起；标量修改后失焦生效；写回会按标准 YAML 缩进重排（注释与高级语法不保留），解析失败时禁用保存。</div>
            <div class="syfe-nestedprops__status" data-role="status"></div>
            <div class="syfe-nestedprops__tree" data-role="tree"></div>
        </div>`,
    });
    const rootEl = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => rootEl.querySelector(sel) as T;
    const pathEl = q<HTMLInputElement>('[data-role="path"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const treeEl = q<HTMLElement>('[data-role="tree"]');
    const saveBtn = q<HTMLButtonElement>('[data-act="save"]');

    const keyOf = (p: NestedPath): string => JSON.stringify(p);

    const scalarInput = (value: any, kind: NestedKind, onChange: (raw: string) => void): HTMLElement => {
        if (kind === "boolean") {
            const select = document.createElement("select");
            select.className = "b3-select syfe-nestedprops__scalar";
            select.innerHTML = `<option value="true" ${value === true ? "selected" : ""}>true</option><option value="false" ${value !== true ? "selected" : ""}>false</option>`;
            select.addEventListener("change", () => onChange(select.value));
            return select;
        }
        const multiline = kind === "string" && typeof value === "string" && /\r?\n/.test(value);
        const input: HTMLInputElement | HTMLTextAreaElement = multiline ? document.createElement("textarea") : document.createElement("input");
        input.className = "b3-text-field syfe-nestedprops__scalar";
        if (multiline) {
            (input as HTMLTextAreaElement).rows = 3;
            input.style.width = "100%";
            input.style.minHeight = "54px";
            input.style.resize = "vertical";
        }
        if (value instanceof Date) {
            const iso = Number.isNaN(value.getTime()) ? "" : value.toISOString();
            input.value = iso.endsWith("T00:00:00.000Z") ? iso.slice(0, 10) : iso;
        } else {
            input.value = value === null || value === undefined ? "" : String(value);
        }
        input.placeholder = kind === "null" ? "null" : kind === "date" ? "YYYY-MM-DD" : "";
        input.addEventListener("change", () => onChange(input.value));
        return input;
    };

    const renderTree = (): void => {
        treeEl.innerHTML = "";
        statusEl.textContent = parseError
            ? `解析失败：${parseError}`
            : `${path || "未选择文件"} · ${Object.keys(root).length} 个顶层属性${dirty ? " · 有未保存修改" : ""}`;
        saveBtn.disabled = !!parseError || !path;
        if (parseError) {
            treeEl.innerHTML = `<div class="syfe-nestedprops__error">${esc(parseError)}</div>`;
            return;
        }
        const rows: HTMLElement[] = [];

        const renderNode = (keyLabel: string, value: any, p: NestedPath, depth: number, parentPath: NestedPath, parentKind: "object" | "array"): HTMLElement => {
            const kind = kindOfValue(value);
            const complex = kind === "object" || kind === "array";
            const rowEl = document.createElement("div");
            rowEl.className = "syfe-nestedprops__node";
            rowEl.style.paddingLeft = `${depth * 16}px`;
            const head = document.createElement("div");
            head.className = "syfe-nestedprops__head";
            const toggle = document.createElement("button");
            toggle.className = "syfe-nestedprops__toggle";
            toggle.textContent = complex ? (expanded.has(keyOf(p)) ? "▾" : "▸") : "·";
            if (complex) {
                toggle.addEventListener("click", () => {
                    const k = keyOf(p);
                    if (expanded.has(k)) expanded.delete(k);
                    else expanded.add(k);
                    renderTree();
                });
            }
            head.appendChild(toggle);

            if (parentKind === "object" && typeof p[p.length - 1] === "string") {
                const keyInput = document.createElement("input");
                keyInput.className = "b3-text-field syfe-nestedprops__key";
                keyInput.value = String(keyLabel);
                keyInput.title = "属性名";
                keyInput.addEventListener("change", () => {
                    const oldKey = String(p[p.length - 1]);
                    root = renameObjectKey(root, parentPath, oldKey, keyInput.value);
                    dirty = true;
                    renderTree();
                });
                head.appendChild(keyInput);
            } else {
                const idx = document.createElement("span");
                idx.className = "syfe-nestedprops__index";
                idx.textContent = `[${String(p[p.length - 1])}]`;
                head.appendChild(idx);
            }

            if (complex) {
                const badge = document.createElement("span");
                badge.className = "syfe-nestedprops__badge";
                badge.textContent = kind === "array" ? `数组(${value.length})` : `对象(${Object.keys(value).length})`;
                head.appendChild(badge);
            } else {
                const input = scalarInput(value, kind, raw => {
                    const next = coerceScalar(raw, kind);
                    root = setAtPath(root, p, next) as Record<string, any>;
                    dirty = true;
                    renderTree();
                });
                head.appendChild(input);
            }

            if (kind === "object") {
                const addBtn = document.createElement("button");
                addBtn.className = "b3-button b3-button--text syfe-nestedprops__mini";
                addBtn.textContent = "＋键";
                addBtn.title = "添加一个属性";
                addBtn.addEventListener("click", () => {
                    const key = uniqueKey(value, "新属性");
                    root = addObjectChild(root, p, key, null) as Record<string, any>;
                    expanded.add(keyOf(p));
                    dirty = true;
                    renderTree();
                });
                head.appendChild(addBtn);
            } else if (kind === "array") {
                const addBtn = document.createElement("button");
                addBtn.className = "b3-button b3-button--text syfe-nestedprops__mini";
                addBtn.textContent = "＋项";
                addBtn.title = "追加一项";
                addBtn.addEventListener("click", () => {
                    root = addArrayItem(root, p, "") as Record<string, any>;
                    expanded.add(keyOf(p));
                    dirty = true;
                    renderTree();
                });
                head.appendChild(addBtn);
            }

            if (p.length > 0) {
                if (parentKind === "array") {
                    const up = document.createElement("button");
                    up.className = "b3-button b3-button--text syfe-nestedprops__mini";
                    up.textContent = "↑";
                    up.title = "上移";
                    up.addEventListener("click", () => {
                        root = moveArrayItem(root, parentPath, Number(p[p.length - 1]), -1) as Record<string, any>;
                        dirty = true;
                        renderTree();
                    });
                    const down = document.createElement("button");
                    down.className = "b3-button b3-button--text syfe-nestedprops__mini";
                    down.textContent = "↓";
                    down.title = "下移";
                    down.addEventListener("click", () => {
                        root = moveArrayItem(root, parentPath, Number(p[p.length - 1]), 1) as Record<string, any>;
                        dirty = true;
                        renderTree();
                    });
                    head.appendChild(up);
                    head.appendChild(down);
                }
                const del = document.createElement("button");
                del.className = "b3-button b3-button--text syfe-nestedprops__mini syfe-nestedprops__del";
                del.textContent = "×";
                del.title = "删除";
                del.addEventListener("click", () => {
                    root = deleteAtPath(root, p) as Record<string, any>;
                    dirty = true;
                    renderTree();
                });
                head.appendChild(del);
            }
            rowEl.appendChild(head);

            if (complex && expanded.has(keyOf(p))) {
                const children = document.createElement("div");
                children.className = "syfe-nestedprops__children";
                if (kind === "array") {
                    value.forEach((item: any, i: number) => {
                        children.appendChild(renderNode(String(i), item, [...p, i], depth + 1, p, "array"));
                    });
                } else {
                    for (const [k, v] of Object.entries(value)) {
                        children.appendChild(renderNode(k, v, [...p, k], depth + 1, p, "object"));
                    }
                }
                rowEl.appendChild(children);
            }
            return rowEl;
        };

        if (!Object.keys(root).length) {
            treeEl.innerHTML = `<div class="syfe-nestedprops__empty">没有 frontmatter 属性；可在下方新增顶层属性。</div>`;
        }
        for (const [k, v] of Object.entries(root)) {
            rows.push(renderNode(k, v, [k], 0, [], "object"));
        }
        for (const row of rows) treeEl.appendChild(row);

        const addTop = document.createElement("div");
        addTop.className = "syfe-nestedprops__addtop";
        const addBtn = document.createElement("button");
        addBtn.className = "b3-button b3-button--outline";
        addBtn.textContent = "＋ 顶层属性";
        addBtn.addEventListener("click", () => {
            const key = uniqueKey(root, "newProperty");
            root = addObjectChild(root, [], key, "") as Record<string, any>;
            expanded.add("");
            dirty = true;
            renderTree();
        });
        addTop.appendChild(addBtn);
        treeEl.appendChild(addTop);
    };

    const loadText = (text: string): void => {
        originalText = text;
        const fm = splitFrontmatter(text);
        frontmatterRaw = fm.raw;
        bodyText = fm.body;
        dirty = false;
        if (!fm.raw) {
            root = {};
            parseError = "";
            expanded.clear();
            expanded.add("");
            renderTree();
            return;
        }
        const inner = fm.raw.replace(/^---[ \t]*\r?\n/, "").replace(/\r?\n---[ \t]*$/, "");
        const parsed = parseYamlSubset(inner);
        if (parsed.ok) {
            root = parsed.value;
            parseError = "";
            expanded.clear();
            expanded.add("");
            for (const [k, v] of Object.entries(root)) if (isPlainObject(v) || Array.isArray(v)) expanded.add(JSON.stringify([k]));
        } else {
            parseError = parsed.error;
        }
        renderTree();
    };

    const loadFromPath = async (): Promise<void> => {
        const p = normalizePath(pathEl.value.trim());
        if (!p) {
            showMessage("先填写 Markdown 文件路径", 3000, "info");
            return;
        }
        path = p;
        try {
            const text = await readTextFile(p);
            loadText(text);
        } catch (e) {
            parseError = `读取失败：${(e as Error)?.message || e}`;
            renderTree();
        }
    };

    q<HTMLButtonElement>('[data-act="load"]').addEventListener("click", () => void loadFromPath());
    q<HTMLButtonElement>('[data-act="save"]').addEventListener("click", async () => {
        if (parseError) {
            showMessage("当前 YAML 解析失败，先修正后再保存", 3500, "error");
            return;
        }
        if (!path) {
            showMessage("没有目标文件路径", 3000, "error");
            return;
        }
        try {
            const yaml = stringifyYamlSubset(root);
            const body = bodyText.replace(/^\n+/, "");
            const next = yaml
                ? `---\n${yaml}\n---\n${body ? `\n${body}` : ""}`
                : body;
            await writeFile(path, next);
            originalText = next;
            dirty = false;
            plugin.refreshFileTrees?.();
            renderTree();
            showMessage("frontmatter 已保存", 3000, "info");
        } catch (e) {
            showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });

    if (path && originalText) {
        loadText(originalText);
    } else if (path) {
        await loadFromPath();
    } else {
        parseError = "";
        renderTree();
        statusEl.textContent = "当前没有可见 Markdown 笔记；填写路径后点「读取」";
    }
}
