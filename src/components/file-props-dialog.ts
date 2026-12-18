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
            <div class="syfe-props__hint">编辑 Markdown 顶部的 YAML frontmatter。对象/数组点「结构」可逐层编辑；保存会重写 frontmatter 区块，注释与特殊排版不保留。</div>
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

    const active = visibleMarkdownPath(plugin);
    if (active) {
        void load(active);
    } else {
        render();
    }
}
