// 文件属性：从 Obsidian file-props 模块迁移的 YAML frontmatter 编辑能力。
// - 默认带出当前可见 Markdown 页签；
// - 以 key/value 行编辑，保存时重写文件顶部 frontmatter；
// - 复杂对象/数组可点「结构」进入嵌套属性树编辑。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {parse as parseYaml} from "yaml";
import {readTextFile, writeFile} from "../api/file";
import {showOpenDialog} from "../utils/open-dialog";
import {basename} from "../utils/path";
import {extractFrontmatterLinks, openFrontmatterLink} from "../utils/frontmatter-links";
import {openNestedPropertyDialog} from "./nested-property-field-dialog";
import {
    collectFilePropTagSuggestions,
    deleteFileProp,
    formatTagValue,
    listFileProps,
    parseTagValue,
    queryFilePropsFromStore,
    setFileProp,
    TAGS_PROP_KEY,
    type FilePropsFilter,
    type FilePropsRow,
} from "../utils/file-props-store";
import {revealPath} from "./file-tree";

interface PropRow {
    key: string;
    value: string;
}

interface ParsedFile {
    fields: PropRow[];
    body: string;
    hasFrontmatter: boolean;
}

function parseFrontmatter(text: string): ParsedFile {
    const m = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
    if (!m) return {fields: [], body: text, hasFrontmatter: false};
    const raw = m[1];
    const fields: PropRow[] = [];
    let current: PropRow | null = null;
    for (const line of raw.split(/\r?\n/)) {
        const kv = /^([^:\s][^:]*)\s*:\s*(.*)$/.exec(line);
        if (kv) {
            current = {key: kv[1].trim(), value: kv[2]};
            fields.push(current);
        } else if (current && /^\s+\S/.test(line)) {
            current.value += "\n" + line;
        }
    }
    return {fields, body: text.slice(m[0].length), hasFrontmatter: true};
}

function visibleMarkdownPath(plugin: Plugin): string {
    const opened = (plugin.getOpenedTab?.() as any)?.["siyuan-file-editor-markdown"] || [];
    for (const inst of opened) {
        const el = inst?.element as HTMLElement | undefined;
        if (!el || !el.isConnected || el.offsetParent === null) continue;
        const path = inst?.data?.path || inst?._path;
        if (path) return String(path);
    }
    return "";
}

function esc(s: string): string {
    return (s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openFilePropsDialog(plugin: Plugin): void {
    let parsed: ParsedFile = {fields: [], body: "", hasFrontmatter: false};
    let currentPath = "";
    const dialog = new Dialog({
        title: "文件属性",
        content: `<div class="b3-dialog__content syfe-props">
            <div class="syfe-props__hint">编辑 Markdown 顶部的 YAML frontmatter。对象/数组点「结构」可逐层编辑；保存会重写 frontmatter 区块，注释与特殊排版不保留。任意文件/文件夹的 key/value 自定义属性请用「自定义属性…」或属性浏览器。</div>
            <div class="syfe-props__file">
                <input class="b3-text-field fn__flex-1" id="syfe-props-path" placeholder="选择一个 Markdown 文件" />
                <button class="b3-button b3-button--outline" id="syfe-props-pick">选择…</button>
                <button class="b3-button b3-button--text" id="syfe-props-load">读取</button>
            </div>
            <div class="syfe-props__head">
                <span>属性</span>
                <button class="b3-button b3-button--outline" id="syfe-props-add">添加属性</button>
            </div>
            <div class="syfe-props__list" id="syfe-props-list"></div>
            <div class="syfe-props__actions">
                <button class="b3-button b3-button--text" id="syfe-props-save">保存</button>
                <button class="b3-button b3-button--outline" id="syfe-props-custom">自定义属性…</button>
                <button class="b3-button b3-button--outline" id="syfe-props-close">关闭</button>
                <span class="syfe-props__status" id="syfe-props-status"></span>
            </div>
        </div>`,
        width: "720px",
        height: "560px",
    });
    const pathEl = dialog.element.querySelector("#syfe-props-path") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-props-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-props-status") as HTMLElement;

    const render = () => {
        listEl.innerHTML = "";
        if (!parsed.fields.length) {
            listEl.innerHTML = `<div class="syfe-props__empty">${currentPath ? "这个文件没有 frontmatter；点「添加属性」开始" : "先选择文件"}</div>`;
            return;
        }
        parsed.fields.forEach((field, index) => {
            const row = document.createElement("div");
            row.className = "syfe-props__row";
            const key = document.createElement("input");
            key.className = "b3-text-field syfe-props__key";
            key.value = field.key;
            key.placeholder = "key";
            key.addEventListener("input", () => { field.key = key.value; });
            const value = document.createElement("textarea");
            value.className = "b3-text-field syfe-props__value";
            value.value = field.value;
            value.placeholder = "value";
            value.rows = 1;
            const valueWrap = document.createElement("div");
            valueWrap.className = "syfe-props__valuewrap";
            const linksEl = document.createElement("div");
            linksEl.className = "syfe-props__links";
            const refreshLinks = () => {
                linksEl.innerHTML = "";
                const links = extractFrontmatterLinks(field.value);
                linksEl.style.display = links.length ? "" : "none";
                if (!links.length) return;
                linksEl.append(document.createTextNode("链接："));
                for (const link of links) {
                    const a = document.createElement("a");
                    a.className = "syfe-props__link";
                    a.textContent = link.label;
                    a.title = link.target;
                    a.href = "#";
                    a.addEventListener("click", (ev) => {
                        ev.preventDefault();
                        openFrontmatterLink(plugin, currentPath, link);
                    });
                    linksEl.appendChild(a);
                }
            };
            value.addEventListener("input", () => {
                field.value = value.value;
                refreshLinks();
            });
            refreshLinks();
            valueWrap.append(value, linksEl);
            const struct = document.createElement("button");
            struct.className = "b3-button b3-button--text syfe-props__struct";
            struct.textContent = "结构";
            struct.title = "用树形编辑器展开对象/数组";
            struct.addEventListener("click", () => {
                const propKey = field.key.trim();
                if (!propKey) {
                    showMessage("先填写属性名，再打开结构编辑器", 3000, "error");
                    return;
                }
                openNestedPropertyDialog(propKey, field.value, (fragment) => {
                    field.value = fragment;
                    render();
                });
            });
            const del = document.createElement("button");
            del.className = "b3-button b3-button--text";
            del.textContent = "删除";
            del.addEventListener("click", () => {
                parsed.fields.splice(index, 1);
                render();
            });
            row.append(key, valueWrap, struct, del);
            listEl.appendChild(row);
        });
    };
    const load = async (path: string) => {
        if (!path) return;
        statusEl.textContent = "读取…";
        try {
            const raw = await readTextFile(path);
            parsed = parseFrontmatter(raw);
            currentPath = path;
            pathEl.value = path;
            render();
            statusEl.textContent = parsed.hasFrontmatter
                ? `${basename(path)} · ${parsed.fields.length} 个属性`
                : `${basename(path)} · 无 frontmatter`;
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    };
    (dialog.element.querySelector("#syfe-props-pick") as HTMLButtonElement).addEventListener("click", async () => {
        const picked = await showOpenDialog({
            properties: ["openFile"],
            filters: [{name: "Markdown", extensions: ["md", "markdown"]}],
            defaultPath: currentPath || undefined,
        });
        if (picked) await load(picked);
    });
    (dialog.element.querySelector("#syfe-props-load") as HTMLButtonElement).addEventListener("click", () => void load(pathEl.value.trim()));
    (dialog.element.querySelector("#syfe-props-add") as HTMLButtonElement).addEventListener("click", () => {
        parsed.fields.push({key: "", value: ""});
        render();
        const inputs = listEl.querySelectorAll(".syfe-props__key") as NodeListOf<HTMLInputElement>;
        inputs[inputs.length - 1]?.focus();
    });
    (dialog.element.querySelector("#syfe-props-save") as HTMLButtonElement).addEventListener("click", async () => {
        if (!currentPath) {
            showMessage("先选择文件", 3000, "error");
            return;
        }
        const rows = parsed.fields.filter(f => f.key.trim());
        const yaml = rows.map(f => `${f.key.trim()}: ${f.value}`).join("\n");
        try {
            parseYaml(yaml);
        } catch (e) {
            statusEl.textContent = `YAML 无效：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
            return;
        }
        const body = parsed.body.replace(/^\r?\n/, "");
        const out = `---\n${yaml}\n---\n${body}`;
        try {
            await writeFile(currentPath, out);
            statusEl.textContent = `已保存：${basename(currentPath)}`;
            showMessage("文件属性已保存；如该文件正在编辑器中打开，请重新打开页签查看", 4000);
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    });
    (dialog.element.querySelector("#syfe-props-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    (dialog.element.querySelector("#syfe-props-custom") as HTMLButtonElement).addEventListener("click", () => {
        const target = pathEl.value.trim() || currentPath;
        openCustomFilePropsEditor(plugin, target, false);
    });

    const active = visibleMarkdownPath(plugin);
    if (active) {
        void load(active);
    } else {
        render();
    }
}

function notifyCustomPropsChanged(plugin: Plugin, onDone?: () => void): void {
    try {
        (plugin as any).refreshFileTrees?.();
    } catch {
        // 文件树未就绪时忽略
    }
    try {
        window.dispatchEvent(new CustomEvent("syfe:file-props-changed"));
    } catch {
        // 非浏览器环境忽略
    }
    onDone?.();
}


/**
 * 任意文件/文件夹的自定义属性编辑弹窗（对齐 Obsidian file-props PropsEditModal）。
 * 属性保存在 file-props.json，支持空值、tags 专用标签编辑。
 */
export function openCustomFilePropsEditor(
    plugin: Plugin,
    rawPath: string,
    isDir = false,
    onDone?: () => void,
): Dialog {
    let activePath = String(rawPath ?? "").trim();
    const dialog = new Dialog({
        title: "文件属性（自定义）",
        content: `<div class="b3-dialog__content syfe-fpb">
            <div class="syfe-fpb__hint">任意文件/文件夹的 key/value 自定义属性，保存在插件数据 file-props.json；与 Markdown YAML frontmatter 互不覆盖。修改即时生效。</div>
            <div class="syfe-fpb__pathrow">
                <input class="b3-text-field syfe-fpb__path" id="syfe-fp-path" placeholder="文件或文件夹路径（库内相对路径或任意路径）" value="${esc(activePath)}" />
                <label class="syfe-fpb__dir"><input type="checkbox" id="syfe-fp-isdir" ${isDir ? "checked" : ""}/> 文件夹</label>
                <button class="b3-button b3-button--outline" id="syfe-fp-read">读取</button>
            </div>
            <div class="syfe-fpb__rows" id="syfe-fp-rows"></div>
            <div class="syfe-fpb__add">
                <input class="b3-text-field syfe-fpb__new-key" id="syfe-fp-new-key" placeholder="属性名（如 项目 / 状态）" />
                <input class="b3-text-field syfe-fpb__new-val" id="syfe-fp-new-value" placeholder="属性值" />
                <button class="b3-button b3-button--text" id="syfe-fp-add">添加</button>
            </div>
            <div class="syfe-fpb__bar">
                <span class="syfe-fpb__status" id="syfe-fp-status"></span>
                <button class="b3-button b3-button--outline" id="syfe-fp-tags">编辑标签…</button>
                <button class="b3-button b3-button--outline" id="syfe-fp-browser">属性浏览器</button>
                <button class="b3-button b3-button--text" id="syfe-fp-close">关闭</button>
            </div>
        </div>`,
        width: "720px",
        height: "540px",
    });
    const pathEl = dialog.element.querySelector("#syfe-fp-path") as HTMLInputElement;
    const dirEl = dialog.element.querySelector("#syfe-fp-isdir") as HTMLInputElement;
    const rowsEl = dialog.element.querySelector("#syfe-fp-rows") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-fp-status") as HTMLElement;
    const keyEl = dialog.element.querySelector("#syfe-fp-new-key") as HTMLInputElement;
    const valueEl = dialog.element.querySelector("#syfe-fp-new-value") as HTMLInputElement;

    const targetPath = (): string => pathEl.value.trim() || activePath;
    const targetIsDir = (): boolean => !!dirEl.checked;

    const renderRows = (rows: FilePropsRow[]) => {
        rowsEl.innerHTML = "";
        if (!targetPath()) {
            rowsEl.innerHTML = `<div class="syfe-fpb__empty">先填写文件或文件夹路径并点「读取」，或在下方直接添加属性。</div>`;
            return;
        }
        if (!rows.length) {
            rowsEl.innerHTML = `<div class="syfe-fpb__empty">还没有属性——在下方添加。</div>`;
            return;
        }
        for (const row of rows) {
            const rowEl = document.createElement("div");
            rowEl.className = "syfe-fpb__row";
            const keyNode = document.createElement("span");
            keyNode.className = "syfe-fpb__key";
            keyNode.textContent = row.key;
            keyNode.title = `更新于 ${new Date(row.updatedAt || Date.now()).toLocaleString()}`;
            const valEl = document.createElement("input");
            valEl.className = "b3-text-field syfe-fpb__value";
            valEl.value = row.value;
            valEl.placeholder = "（空值）";
            const saveBtn = document.createElement("button");
            saveBtn.className = "b3-button b3-button--text syfe-fpb__btn";
            saveBtn.textContent = "保存";
            valEl.addEventListener("input", () => {
                saveBtn.textContent = valEl.value === row.value ? "保存" : "保存 •";
            });
            saveBtn.addEventListener("click", async () => {
                try {
                    let nextValue = valEl.value;
                    if (row.key === TAGS_PROP_KEY) nextValue = formatTagValue(parseTagValue(nextValue));
                    await setFileProp(plugin, targetPath(), row.key, nextValue, targetIsDir());
                    statusEl.textContent = `已保存 ${row.key}`;
                    showMessage(`已保存 ${row.key}`, 1600);
                    notifyCustomPropsChanged(plugin, onDone);
                    await load(targetPath());
                } catch (e) {
                    statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
                    showMessage(statusEl.textContent, 3000, "error");
                }
            });
            rowEl.append(keyNode, valEl);
            if (row.key === TAGS_PROP_KEY) {
                const tagBtn = document.createElement("button");
                tagBtn.className = "b3-button b3-button--outline syfe-fpb__btn";
                tagBtn.textContent = "标签…";
                tagBtn.addEventListener("click", () => {
                    openCustomFileTagsEditor(plugin, targetPath(), targetIsDir(), () => {
                        void load(targetPath());
                        onDone?.();
                    });
                });
                rowEl.append(tagBtn);
            }
            const delBtn = document.createElement("button");
            delBtn.className = "b3-button b3-button--text syfe-fpb__btn syfe-fpb__danger";
            delBtn.textContent = "删除";
            delBtn.addEventListener("click", async () => {
                try {
                    await deleteFileProp(plugin, targetPath(), row.key);
                    statusEl.textContent = `已删除 ${row.key}`;
                    showMessage(`已删除 ${row.key}`, 1600);
                    notifyCustomPropsChanged(plugin, onDone);
                    await load(targetPath());
                } catch (e) {
                    statusEl.textContent = `删除失败：${(e as Error)?.message || e}`;
                    showMessage(statusEl.textContent, 3000, "error");
                }
            });
            rowEl.append(delBtn);
            rowsEl.appendChild(rowEl);
        }
    };

    const load = async (path: string) => {
        const p = String(path ?? "").trim();
        activePath = p;
        pathEl.value = p;
        if (!p) {
            statusEl.textContent = "未指定路径";
            renderRows([]);
            return;
        }
        statusEl.textContent = "读取…";
        try {
            const rows = await listFileProps(plugin, p);
            if (!rows.length) {
                const all = await queryFilePropsFromStore(plugin, {path: p, limit: 500});
                const dirHit = all.find(r => r.path === p.replace(/\\/g, "/").replace(/^\/+/, ""));
                if (dirHit) dirEl.checked = dirHit.isDir;
            }
            renderRows(rows);
            statusEl.textContent = `${p} · ${rows.length} 个属性`;
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 3000, "error");
            renderRows([]);
        }
    };

    const commitAdd = async () => {
        const key = keyEl.value.trim();
        if (!key) {
            showMessage("属性名不能为空", 2200, "error");
            keyEl.focus();
            return;
        }
        if (!targetPath()) {
            showMessage("先填写文件或文件夹路径", 2200, "error");
            pathEl.focus();
            return;
        }
        let value = valueEl.value;
        if (key === TAGS_PROP_KEY) value = formatTagValue(parseTagValue(value));
        try {
            await setFileProp(plugin, targetPath(), key, value, targetIsDir());
            keyEl.value = "";
            valueEl.value = "";
            statusEl.textContent = `已添加 ${key}`;
            showMessage(`已添加 ${key}`, 1600);
            notifyCustomPropsChanged(plugin, onDone);
            await load(targetPath());
        } catch (e) {
            statusEl.textContent = `添加失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 3000, "error");
        }
    };

    (dialog.element.querySelector("#syfe-fp-read") as HTMLButtonElement).addEventListener("click", () => void load(targetPath()));
    (dialog.element.querySelector("#syfe-fp-add") as HTMLButtonElement).addEventListener("click", () => void commitAdd());
    for (const input of [keyEl, valueEl]) {
        input.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
                ev.preventDefault();
                void commitAdd();
            }
        });
    }
    (dialog.element.querySelector("#syfe-fp-tags") as HTMLButtonElement).addEventListener("click", () => {
        if (!targetPath()) {
            showMessage("先填写文件或文件夹路径", 2200, "error");
            return;
        }
        openCustomFileTagsEditor(plugin, targetPath(), targetIsDir(), () => {
            void load(targetPath());
            onDone?.();
        });
    });
    (dialog.element.querySelector("#syfe-fp-browser") as HTMLButtonElement).addEventListener("click", () => {
        openFilePropsBrowserDialog(plugin);
    });
    (dialog.element.querySelector("#syfe-fp-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());

    if (activePath) {
        void load(activePath);
    } else {
        renderRows([]);
        keyEl.focus();
    }
    return dialog;
}

/** 自定义属性 tags 的专用标签编辑弹窗（多分隔符解析、去重、全库建议）。 */
export function openCustomFileTagsEditor(
    plugin: Plugin,
    rawPath: string,
    isDir = false,
    onDone?: () => void,
): Dialog {
    const targetPath = String(rawPath ?? "").trim();
    let selected: string[] = [];
    let suggestions: string[] = [];
    const dialog = new Dialog({
        title: isDir ? "文件夹标签" : "文件标签",
        content: `<div class="b3-dialog__content syfe-fpb-tags">
            <div class="syfe-fpb__hint">属性名固定为 tags，值就是标签名；逗号/顿号/分号/空白都可分隔，写入时统一为「a, b」。路径：${esc(targetPath || "（未指定）")}</div>
            <div class="syfe-fpb-tags__label">已选</div>
            <div class="syfe-fpb-tags__chips" id="syfe-ctags-selected"></div>
            <div class="syfe-fpb__add">
                <input class="b3-text-field syfe-fpb__new-val" id="syfe-ctags-input" placeholder="输入标签名，回车加入（逗号可一次写多个）" />
                <button class="b3-button b3-button--outline" id="syfe-ctags-add">加入</button>
            </div>
            <div class="syfe-fpb-tags__label">已有标签（点一下加入）</div>
            <div class="syfe-fpb-tags__chips" id="syfe-ctags-suggest"></div>
            <div class="syfe-fpb__bar">
                <button class="b3-button b3-button--outline" id="syfe-ctags-clear">清空</button>
                <span class="syfe-fpb__status" id="syfe-ctags-status"></span>
                <button class="b3-button b3-button--text" id="syfe-ctags-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-ctags-save">保存</button>
            </div>
        </div>`,
        width: "620px",
        height: "520px",
    });
    const selectedEl = dialog.element.querySelector("#syfe-ctags-selected") as HTMLElement;
    const suggestEl = dialog.element.querySelector("#syfe-ctags-suggest") as HTMLElement;
    const inputEl = dialog.element.querySelector("#syfe-ctags-input") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-ctags-status") as HTMLElement;

    const addNames = (names: string[]) => {
        for (const n of names) if (n && !selected.includes(n)) selected.push(n);
        renderChips();
    };
    const renderChips = () => {
        selectedEl.innerHTML = "";
        if (!selected.length) {
            selectedEl.innerHTML = `<span class="syfe-fpb-tags__empty">（未选标签）</span>`;
        }
        for (const name of selected) {
            const chip = document.createElement("button");
            chip.className = "syfe-fpb-tags__chip syfe-fpb-tags__chip--selected";
            chip.textContent = `${name} ×`;
            chip.title = "点击移除";
            chip.addEventListener("click", () => {
                selected = selected.filter(x => x !== name);
                renderChips();
            });
            selectedEl.appendChild(chip);
        }
        suggestEl.innerHTML = "";
        const rest = suggestions.filter(n => !selected.includes(n));
        if (!rest.length) {
            suggestEl.innerHTML = `<span class="syfe-fpb-tags__empty">（暂无更多已有标签）</span>`;
        }
        for (const name of rest) {
            const chip = document.createElement("button");
            chip.className = "syfe-fpb-tags__chip";
            chip.textContent = name;
            chip.addEventListener("click", () => addNames([name]));
            suggestEl.appendChild(chip);
        }
    };
    const commitInput = () => {
        const names = parseTagValue(inputEl.value);
        if (names.length) addNames(parseTagValue(formatTagValue(names)));
        inputEl.value = "";
        inputEl.focus();
    };
    (dialog.element.querySelector("#syfe-ctags-add") as HTMLButtonElement).addEventListener("click", commitInput);
    inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            commitInput();
        }
    });
    (dialog.element.querySelector("#syfe-ctags-clear") as HTMLButtonElement).addEventListener("click", () => {
        selected = [];
        renderChips();
    });
    (dialog.element.querySelector("#syfe-ctags-cancel") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    (dialog.element.querySelector("#syfe-ctags-save") as HTMLButtonElement).addEventListener("click", async () => {
        if (!targetPath) {
            showMessage("路径不能为空", 2200, "error");
            return;
        }
        try {
            statusEl.textContent = "保存…";
            if (selected.length) {
                await setFileProp(plugin, targetPath, TAGS_PROP_KEY, formatTagValue(selected), isDir);
            } else {
                await deleteFileProp(plugin, targetPath, TAGS_PROP_KEY);
            }
            showMessage(selected.length ? `已保存标签：${formatTagValue(selected)}` : "已清空标签", 1800);
            notifyCustomPropsChanged(plugin, onDone);
            dialog.destroy();
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 3000, "error");
        }
    });

    void (async () => {
        statusEl.textContent = "读取…";
        try {
            const rows = await listFileProps(plugin, targetPath);
            const tagsRow = rows.find(r => r.key === TAGS_PROP_KEY);
            selected = tagsRow ? parseTagValue(tagsRow.value) : [];
            suggestions = await collectFilePropTagSuggestions(plugin);
            renderChips();
            statusEl.textContent = "";
        } catch (e) {
            renderChips();
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
        window.setTimeout(() => inputEl.focus(), 40);
    })();
    return dialog;
}

async function openBrowserTarget(plugin: Plugin, path: string, isDir: boolean): Promise<void> {
    const norm = path.replace(/\\/g, "/").replace(/\/+$/, "");
    if (isDir) {
        const roots = Array.from(document.querySelectorAll<HTMLElement>(".syfe-tree__root"));
        for (const root of roots) {
            const rootPath = (root.dataset.path || "").replace(/\\/g, "/").replace(/\/+$/, "");
            const lowerRoot = rootPath.toLowerCase();
            const lowerTarget = norm.toLowerCase();
            if (lowerTarget === lowerRoot || lowerTarget.startsWith(lowerRoot ? lowerRoot + "/" : "")) {
                try {
                    if (await revealPath(root, norm, rootPath, {expandTarget: true})) {
                        showMessage("已在文件树中定位", 1800);
                        return;
                    }
                } catch {
                    // 继续尝试其他树根
                }
            }
        }
        if (typeof (plugin as any).openSearch === "function") (plugin as any).openSearch(norm);
        showMessage("文件树中未找到该文件夹，已打开目录搜索", 2600);
        return;
    }
    const lower = norm.toLowerCase();
    if (/\.(md|markdown)$/.test(lower) && typeof (plugin as any).openMarkdown === "function") {
        await (plugin as any).openMarkdown(norm);
        return;
    }
    if (typeof (plugin as any).openFile === "function") {
        await (plugin as any).openFile(norm);
        return;
    }
    showMessage("当前无法打开该路径", 2400);
}

/**
 * 文件属性浏览器（对齐 Obsidian file-props FilePropsView）：
 * 5 个 AND 筛选器 + 按路径分组结果 + 编辑/打开/删除单条属性。
 */
export function openFilePropsBrowserDialog(plugin: Plugin, initial?: FilePropsFilter): Dialog {
    const dialog = new Dialog({
        title: "文件属性浏览器",
        content: `<div class="b3-dialog__content syfe-fpb-browser">
            <div class="syfe-fpb__hint">浏览任意文件/文件夹的自定义属性。筛选条件全部组合 AND（留空即不限）；最多展示 500 条。属性保存在 file-props.json。</div>
            <div class="syfe-fpb-filters">
                <input class="b3-text-field syfe-fpb-filter" id="syfe-fpb-key" placeholder="属性名（精确）" />
                <input class="b3-text-field syfe-fpb-filter" id="syfe-fpb-value" placeholder="属性值（子串）" />
                <input class="b3-text-field syfe-fpb-filter" id="syfe-fpb-folder" placeholder="文件夹（前缀，如 projects/）" />
                <input class="b3-text-field syfe-fpb-filter" id="syfe-fpb-ext" placeholder="扩展名（如 md）" />
                <input class="b3-text-field syfe-fpb-filter" id="syfe-fpb-path" placeholder="路径（子串）" />
            </div>
            <div class="syfe-fpb-filter-btns">
                <button class="b3-button b3-button--text" id="syfe-fpb-query">查询</button>
                <button class="b3-button b3-button--outline" id="syfe-fpb-clear">清空</button>
                <button class="b3-button b3-button--outline" id="syfe-fpb-add">新建/编辑任意路径属性…</button>
                <span class="syfe-fpb__status" id="syfe-fpb-status"></span>
            </div>
            <div class="syfe-fpb-results" id="syfe-fpb-results"></div>
        </div>`,
        width: "880px",
        height: "640px",
    });
    const q = (id: string): HTMLInputElement => dialog.element.querySelector(`#${id}`) as HTMLInputElement;
    const inputs = {
        key: q("syfe-fpb-key"),
        value: q("syfe-fpb-value"),
        folder: q("syfe-fpb-folder"),
        ext: q("syfe-fpb-ext"),
        path: q("syfe-fpb-path"),
    };
    if (initial) {
        for (const k of Object.keys(inputs) as (keyof typeof inputs)[]) {
            if (initial[k] != null) inputs[k].value = String(initial[k] ?? "");
        }
    }
    const resultsEl = dialog.element.querySelector("#syfe-fpb-results") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-fpb-status") as HTMLElement;
    let refreshTimer = 0;
    const scheduleRefresh = () => {
        if (refreshTimer) return;
        refreshTimer = window.setTimeout(() => {
            refreshTimer = 0;
            void runQuery();
        }, 200);
    };

    const runQuery = async () => {
        if (!resultsEl.isConnected) return;
        const filter: FilePropsFilter = {
            key: inputs.key.value.trim(),
            value: inputs.value.value.trim(),
            folder: inputs.folder.value.trim(),
            ext: inputs.ext.value.trim(),
            path: inputs.path.value.trim(),
            limit: 500,
        };
        statusEl.textContent = "查询中…";
        resultsEl.innerHTML = "";
        let rows: FilePropsRow[] = [];
        try {
            rows = await queryFilePropsFromStore(plugin, filter);
        } catch (e) {
            statusEl.textContent = `查询失败：${(e as Error)?.message || e}`;
            return;
        }
        statusEl.textContent = `${rows.length} 条属性（上限 500）`;
        if (!rows.length) {
            resultsEl.innerHTML = `<div class="syfe-fpb__empty">没有匹配的属性。</div>`;
            return;
        }
        const byPath = new Map<string, FilePropsRow[]>();
        for (const row of rows) {
            const arr = byPath.get(row.path) || [];
            arr.push(row);
            byPath.set(row.path, arr);
        }
        for (const [path, props] of byPath) {
            const isDirGroup = !!props[0]?.isDir;
            const group = document.createElement("div");
            group.className = "syfe-fpb-group";
            const head = document.createElement("div");
            head.className = "syfe-fpb-group__head";
            const pathText = document.createElement("span");
            pathText.className = "syfe-fpb-group__path";
            pathText.textContent = `${isDirGroup ? "📁" : "📄"} ${path}`;
            pathText.title = path;
            const editBtn = document.createElement("button");
            editBtn.className = "b3-button b3-button--outline syfe-fpb__btn";
            editBtn.textContent = "编辑";
            editBtn.addEventListener("click", () => {
                openCustomFilePropsEditor(plugin, path, isDirGroup, scheduleRefresh);
            });
            const openBtn = document.createElement("button");
            openBtn.className = "b3-button b3-button--text syfe-fpb__btn";
            openBtn.textContent = "打开";
            openBtn.addEventListener("click", () => void openBrowserTarget(plugin, path, isDirGroup));
            head.append(pathText, editBtn, openBtn);
            const propsEl = document.createElement("div");
            propsEl.className = "syfe-fpb-group__props";
            for (const p of props) {
                const row = document.createElement("div");
                row.className = "syfe-fpb-prop-row";
                const keyNode = document.createElement("span");
                keyNode.className = "syfe-fpb__key";
                keyNode.textContent = p.key;
                const valNode = document.createElement("span");
                valNode.className = "syfe-fpb__val";
                valNode.textContent = p.value === "" ? "（空）" : p.value;
                const del = document.createElement("button");
                del.className = "b3-button b3-button--text syfe-fpb__btn syfe-fpb__danger";
                del.textContent = "✕";
                del.title = "删除这条属性";
                del.addEventListener("click", async () => {
                    try {
                        await deleteFileProp(plugin, path, p.key);
                        showMessage(`已删除 ${p.key}`, 1600);
                        notifyCustomPropsChanged(plugin);
                        scheduleRefresh();
                    } catch (e) {
                        showMessage(`删除失败：${String((e as { message?: string })?.message ?? e).slice(0, 120)}`, 2800, "error");
                    }
                });
                row.append(keyNode, valNode, del);
                propsEl.appendChild(row);
            }
            group.append(head, propsEl);
            resultsEl.appendChild(group);
        }
    };

    const run = () => void runQuery();
    (dialog.element.querySelector("#syfe-fpb-query") as HTMLButtonElement).addEventListener("click", run);
    (dialog.element.querySelector("#syfe-fpb-clear") as HTMLButtonElement).addEventListener("click", () => {
        for (const el of Object.values(inputs)) el.value = "";
        run();
    });
    (dialog.element.querySelector("#syfe-fpb-add") as HTMLButtonElement).addEventListener("click", () => {
        openCustomFilePropsEditor(plugin, "", false, scheduleRefresh);
    });
    for (const el of Object.values(inputs)) {
        el.addEventListener("keydown", (ev) => {
            if (ev.key === "Enter") {
                ev.preventDefault();
                run();
            }
        });
    }
    run();
    return dialog;
}
