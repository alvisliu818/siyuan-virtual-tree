// 链接格式转换面板(better-markdown-links 的文件级入口)
// 先预览再写回;写回前把原文件备份到 /data/trash/links-convert/<时间>。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readTextFile, writeFile} from "../api/file";
import {basename} from "../utils/path";
import {clearWikilinkIndex} from "../utils/wikilink";
import {buildRefIndex, convertLinks, type LinkConvertMode} from "../utils/links-convert";

function stamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
}

async function ensureDir(dir: string): Promise<void> {
    const parts = dir.replace(/\\/g, "/").split("/").filter(Boolean);
    let cur = "";
    for (const part of parts) {
        cur = cur ? `${cur}/${part}` : `/${part}`;
        try {
            await mkdir(cur);
        } catch {
            // 已存在
        }
    }
}

const MODES: Array<{value: LinkConvertMode; label: string; hint: string}> = [
    {value: "toMarkdown", label: "Wikilink → Markdown", hint: "[[note|别名]] 转成 [别名](相对路径.md)"},
    {value: "toMarkdownGithub", label: "Markdown（GitHub 标题锚点）", hint: "链接转成 Markdown，并把 #标题 改成 GitHub 风格锚点（如 #my-heading）"},
    {value: "toWiki", label: "Markdown → Wikilink", hint: "[文字](note.md) 转成 [[note|文字]]"},
    {value: "toRelative", label: "Markdown 改相对路径", hint: "只把链接目标改写成相对当前文件的路径，写法不变"},
    {value: "toAbsolute", label: "Markdown 改绝对路径", hint: "链接目标改写成内核根路径 /data/…，不受当前文件位置影响"},
    {value: "toShortest", label: "Markdown 改最短路径", hint: "同名文件全库唯一时只写文件名；否则退回相对路径"},
    {value: "toAngleBrackets", label: "Markdown 加尖括号", hint: "把目标含空格或 %20 的链接改写为 [文字](<路径 含空格.md>)"},
    {value: "demoteEmbeds", label: "嵌入 → 普通链接", hint: "![[note]] → [[note]]，![alt](url) → [alt](url)"},
];

export function openLinkConvertDialog(path: string): void {
    const dialog = new Dialog({
        title: `转换链接：${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-links">
            <div class="syfe-orphan__hint">只转换正文中的链接；frontmatter、围栏代码、行内代码保持原样。先在下方预览，确认后写回。</div>
            <div class="syfe-links__modes"></div>
            <div class="syfe-orphan__status" id="syfe-links-status">正在建立文件索引…</div>
            <pre class="syfe-links__preview" id="syfe-links-preview"></pre>
            <div class="syfe-links__actions">
                <button class="b3-button b3-button--text" id="syfe-links-cancel">取消</button>
                <button class="b3-button b3-button--outline" id="syfe-links-save" disabled>转换并保存</button>
            </div>
        </div>`,
        width: "860px",
        height: "620px",
    });

    const modesEl = dialog.element.querySelector(".syfe-links__modes") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-links-status") as HTMLElement;
    const previewEl = dialog.element.querySelector("#syfe-links-preview") as HTMLElement;
    const saveBtn = dialog.element.querySelector("#syfe-links-save") as HTMLButtonElement;

    let original = "";
    let mode: LinkConvertMode = "toMarkdown";
    let converted = "";
    let changes = 0;
    let ready = false;

    const renderPreview = () => {
        previewEl.textContent = converted || "";
        const changed = converted !== original;
        saveBtn.disabled = !ready || !changed;
        statusEl.textContent = ready
            ? changed ? `预览：将修改 ${changes} 处链接` : "没有找到可转换的链接"
            : "正在建立文件索引…";
    };

    const convert = () => {
        if (!ready) return;
        // buildRefIndex 在 load 里只建一次，这里用闭包 index
        const r = convertLinks(original, path, mode, index!);
        converted = r.content;
        changes = r.changes;
        renderPreview();
    };

    let index: Awaited<ReturnType<typeof buildRefIndex>> | null = null;

    for (const m of MODES) {
        const label = document.createElement("label");
        label.className = "syfe-links__mode";
        const radio = document.createElement("input");
        radio.type = "radio";
        radio.name = "syfe-links-mode";
        radio.value = m.value;
        radio.checked = m.value === mode;
        radio.addEventListener("change", () => {
            mode = m.value;
            convert();
        });
        const text = document.createElement("span");
        text.innerHTML = `<b>${m.label}</b><br><span class="syfe-orphan__status">${m.hint}</span>`;
        label.append(radio, text);
        modesEl.appendChild(label);
    }

    dialog.element.querySelector("#syfe-links-cancel")?.addEventListener("click", () => dialog.destroy());
    saveBtn.addEventListener("click", async () => {
        if (!converted || converted === original) return;
        saveBtn.disabled = true;
        try {
            const backupDir = `/data/trash/links-convert/${stamp()}`;
            await ensureDir(backupDir);
            await writeFile(`${backupDir}/${basename(path)}`, original);
            await writeFile(path, converted);
            clearWikilinkIndex();
            try {
                window.dispatchEvent(new CustomEvent("syfe:files-changed"));
            } catch {
                // ignore
            }
            showMessage(`已转换 ${changes} 处链接：${path}`, 3500, "info");
            dialog.destroy();
        } catch (e) {
            saveBtn.disabled = false;
            showMessage(`保存失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });

    void (async () => {
        try {
            original = await readTextFile(path);
            index = await buildRefIndex();
            ready = true;
            convert();
        } catch (e) {
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
        }
    })();
}
