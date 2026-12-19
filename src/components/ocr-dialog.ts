// 图片文字识别（OCR）弹窗：选图 → RapidOCR(PP-OCRv6) 本地识别 → 复制文本。
//
// 支持两种选图方式：直接填绝对路径（方便脚本/测试），或点「选择图片」用系统文件框。
// 预览图走 fs 读成 data URL，不依赖 file:// 权限；模型档位记在插件数据 ocr.json。
import {Dialog, confirm, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {runOcr, type OcrModel} from "../utils/ocr";
import {getNativeRequire} from "../utils/native-require";
import {
    clearAllTextCache,
    clearTextCacheForFile,
    getTextExtractorSettingsSync,
    listTextCache,
    loadTextExtractorSettings,
    saveTextExtractorSettings,
    TEXT_EXTRACTOR_STORAGE,
    type TextCacheEntry,
    type TextExtractorSettings,
} from "../utils/text-extractor";

const STORAGE_KEY = "ocr.json";

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function mimeOf(path: string): string {
    const ext = path.toLowerCase().split(".").pop() || "";
    if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
    if (ext === "webp") return "image/webp";
    if (ext === "bmp") return "image/bmp";
    if (ext === "gif") return "image/gif";
    return "image/png";
}

export async function openOcrDialog(plugin: Plugin): Promise<void> {
    let model: OcrModel = "small";
    try {
        const saved = await plugin.loadData(STORAGE_KEY);
        if (saved?.model === "medium") model = "medium";
    } catch {
        // 默认 small
    }

    const dlg = new Dialog({
        title: "图片文字识别（本地 OCR · PP-OCRv6）",
        width: "620px",
        content: `<div class="b3-dialog__content syfe-ocr">
    <div class="syfe-ocr__hint">
        本机运行 RapidOCR + PP-OCRv6，不联网识别、图片不出本机。首次使用会用 uv 安装依赖
        （约 50MB）并下载模型；medium 档另需约 130MB，之后走缓存。
    </div>
    <div class="syfe-ocr__row">
        <input class="b3-text-field fn__flex-1" id="syfe-ocr-path" placeholder="图片绝对路径，或点右侧选择" />
        <button class="b3-button b3-button--outline" id="syfe-ocr-browse">选择图片</button>
    </div>
    <div class="syfe-ocr__row">
        <select class="b3-select" id="syfe-ocr-model">
            <option value="small">small（快，约 2 秒）</option>
            <option value="medium">medium（最准，约 9 秒）</option>
        </select>
        <button class="b3-button" id="syfe-ocr-run">识别</button>
        <span class="syfe-ocr__status" id="syfe-ocr-status"></span>
    </div>
    <div class="syfe-ocr__preview" id="syfe-ocr-preview"></div>
    <textarea class="b3-text-field syfe-ocr__text" id="syfe-ocr-text" spellcheck="false"
        placeholder="识别结果会出现在这里，可以直接改，再复制走"></textarea>
    <div class="syfe-ocr__actions">
        <button class="b3-button b3-button--outline" id="syfe-ocr-copy" disabled>复制文本</button>
        <button class="b3-button b3-button--text" id="syfe-ocr-cache-settings">文本提取与缓存设置…</button>
        <span class="syfe-ocr__meta" id="syfe-ocr-meta"></span>
    </div>
    <input type="file" id="syfe-ocr-file" accept="image/*" style="display:none" />
</div>`,
    });

    const root = dlg.element;
    const pathEl = root.querySelector("#syfe-ocr-path") as HTMLInputElement;
    const modelEl = root.querySelector("#syfe-ocr-model") as HTMLSelectElement;
    const runBtn = root.querySelector("#syfe-ocr-run") as HTMLButtonElement;
    const statusEl = root.querySelector("#syfe-ocr-status") as HTMLElement;
    const previewEl = root.querySelector("#syfe-ocr-preview") as HTMLElement;
    const textEl = root.querySelector("#syfe-ocr-text") as HTMLTextAreaElement;
    const copyBtn = root.querySelector("#syfe-ocr-copy") as HTMLButtonElement;
    const metaEl = root.querySelector("#syfe-ocr-meta") as HTMLElement;
    const fileEl = root.querySelector("#syfe-ocr-file") as HTMLInputElement;
    modelEl.value = model;

    let busy = false;

    const preview = (filePath: string): void => {
        const req = getNativeRequire();
        if (!req) return;
        try {
            const fs = req("fs");
            const stat = fs.statSync(filePath);
            if (stat.size > 20 * 1024 * 1024) {
                previewEl.innerHTML = `<span class="syfe-ocr__meta">图片超过 20MB，不预览</span>`;
                return;
            }
            const base64 = fs.readFileSync(filePath).toString("base64");
            previewEl.innerHTML = `<img src="data:${mimeOf(filePath)};base64,${base64}" alt="" />`;
        } catch {
            previewEl.innerHTML = `<span class="syfe-ocr__meta">读不到这张图</span>`;
        }
    };

    const run = async (): Promise<void> => {
        if (busy) return;
        const filePath = pathEl.value.trim();
        if (!filePath) {
            showMessage("先选一张图片", 2500, "error");
            return;
        }
        model = modelEl.value === "medium" ? "medium" : "small";
        try {
            await plugin.saveData(STORAGE_KEY, {model});
        } catch {
            // 记不住档位不影响识别
        }
        busy = true;
        runBtn.disabled = true;
        textEl.value = "";
        copyBtn.disabled = true;
        metaEl.textContent = "";
        statusEl.textContent = model === "medium" ? "识别中（medium，首次可能下载模型）…" : "识别中…";
        preview(filePath);
        try {
            const result = await runOcr(filePath, {
                model,
                onStatus: (text) => {
                    statusEl.textContent = text;
                },
            });
            textEl.value = result.text;
            copyBtn.disabled = !result.text;
            statusEl.textContent = `完成，${result.lines.length} 行`;
            metaEl.textContent = `${(result.elapsedMs / 1000).toFixed(1)} 秒 · ${result.model}`;
        } catch (e) {
            statusEl.textContent = "识别失败";
            metaEl.textContent = "";
            showMessage((e as Error)?.message || String(e), 6000, "error");
        } finally {
            busy = false;
            runBtn.disabled = false;
        }
    };

    root.querySelector("#syfe-ocr-browse")?.addEventListener("click", () => fileEl.click());
    root.querySelector("#syfe-ocr-cache-settings")?.addEventListener("click", () => void openTextExtractorSettingsDialog(plugin));
    fileEl.addEventListener("change", () => {
        const file = fileEl.files?.[0] as (File & {path?: string}) | undefined;
        if (!file) return;
        const abs = file.path || "";
        if (abs) pathEl.value = abs;
        if (abs) preview(abs);
        statusEl.textContent = abs ? "" : "这个环境拿不到文件绝对路径，请手动粘贴路径";
    });
    runBtn.addEventListener("click", () => void run());
    pathEl.addEventListener("change", () => {
        const p = pathEl.value.trim();
        if (p) preview(p);
    });
    copyBtn.addEventListener("click", async () => {
        const text = textEl.value.trim();
        if (!text) return;
        try {
            await navigator.clipboard.writeText(text);
            showMessage("已复制识别结果", 2000, "info");
        } catch {
            showMessage("复制失败，请手动选中复制", 3000, "error");
        }
    });
}

function escText(s: any): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtBytesText(n: number): string {
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
    return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

/** 文本提取与缓存设置：缓存位置 / 文件树右键开关 / 已缓存文件预览与清理（text-extractor.json）。 */
export async function openTextExtractorSettingsDialog(plugin: Plugin): Promise<void> {
    let settings: TextExtractorSettings = await loadTextExtractorSettings(plugin);
    let entries: TextCacheEntry[] = [];
    let selectedPath = "";

    const dlg = new Dialog({
        title: "文本提取与缓存设置",
        width: "720px",
        content: `<div class="b3-dialog__content syfe-textext">
    <div class="syfe-ocr__hint">
        对应 Obsidian Text Extractor：从 PDF / Office（docx、xlsx、pptx、epub 等）与图片（OCR）提取纯文本并缓存，
        文件树右键「提取文本」可复制到剪贴板或创建提取笔记；设置保存在 <code>${TEXT_EXTRACTOR_STORAGE}</code>。
    </div>
    <div class="syfe-textext__options">
        <label><input type="checkbox" data-set="rightClickMenu" /> 在文件树右键菜单显示「提取文本」子菜单</label>
        <label>缓存位置
            <select class="b3-select" data-set="cacheLocation">
                <option value="centralized">集中式（插件数据目录 text-extractor-cache/）</option>
                <option value="adjacent">相邻式（原文件旁 .text-extractor.json）</option>
            </select>
        </label>
    </div>
    <div class="syfe-textext__bar">
        <span data-role="stats">正在读取缓存…</span>
        <span class="fn__flex-1"></span>
        <button class="b3-button b3-button--outline" data-act="refresh">刷新</button>
        <button class="b3-button b3-button--outline" data-act="clear-all">清空全部缓存</button>
    </div>
    <div class="syfe-textext__body">
        <div class="syfe-textext__list" data-role="list"></div>
        <div class="syfe-textext__preview">
            <div class="syfe-textext__preview-head" data-role="preview-head">选择左侧缓存查看提取文本</div>
            <textarea class="b3-text-field fn__block syfe-textext__textarea" data-role="preview" readonly spellcheck="false" placeholder="提取的文本预览"></textarea>
        </div>
    </div>
</div>`,
    });

    const root = dlg.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="list"]');
    const previewEl = q<HTMLTextAreaElement>('[data-role="preview"]');
    const previewHeadEl = q<HTMLElement>('[data-role="preview-head"]');
    const statsEl = q<HTMLElement>('[data-role="stats"]');
    const rightClickEl = q<HTMLInputElement>('[data-set="rightClickMenu"]');
    const locationEl = q<HTMLSelectElement>('[data-set="cacheLocation"]');

    const syncOptions = (): void => {
        rightClickEl.checked = settings.rightClickMenu !== false;
        locationEl.value = settings.cacheLocation === "adjacent" ? "adjacent" : "centralized";
    };

    const renderList = (): void => {
        if (!entries.length) {
            listEl.innerHTML = `<div class="syfe-textext__empty">还没有文本提取缓存。可在文件树右键 PDF / Office / 图片，或执行「提取当前文件文本到剪贴板」。</div>`;
            previewHeadEl.textContent = "选择左侧缓存查看提取文本";
            previewEl.value = "";
            return;
        }
        listEl.innerHTML = entries.map((it, i) => {
            const active = it.path === selectedPath;
            const name = basenameOf(it.path) || "(未知文件)";
            return `<div class="syfe-textext__item${active ? " is-active" : ""}" data-i="${i}">
                <div class="syfe-textext__item-main">
                    <b>${escText(name)}</b>
                    <small>${escText(it.path)}</small>
                    <small>${it.kind} · ${it.chars} 字符 · ${it.cacheLocation === "centralized" ? "集中缓存" : "相邻缓存"}${it.createdAt ? " · " + new Date(it.createdAt).toLocaleString() : ""}</small>
                </div>
                <button class="b3-button b3-button--text" data-act="clear-one" data-i="${i}">清除</button>
            </div>`;
        }).join("");
        if (!selectedPath || !entries.some(e => e.path === selectedPath)) selectedPath = entries[0].path;
        showSelected();
        listEl.querySelectorAll<HTMLElement>(".syfe-textext__item").forEach(row => {
            row.addEventListener("click", (ev) => {
                const btn = (ev.target as HTMLElement).closest('[data-act="clear-one"]') as HTMLElement | null;
                if (btn) {
                    ev.stopPropagation();
                    const entry = entries[Number(btn.dataset.i)];
                    if (!entry) return;
                    void clearTextCacheForFile(plugin, entry.path).then(() => refresh(false));
                    return;
                }
                selectedPath = entries[Number(row.dataset.i)]?.path || "";
                listEl.querySelectorAll(".syfe-textext__item").forEach(r => r.classList.toggle("is-active", r === row));
                showSelected();
            });
        });
    };

    function basenameOf(p: string): string {
        return String(p || "").split(/[\\/]/).filter(Boolean).pop() || "";
    }

    function showSelected(): void {
        const entry = entries.find(e => e.path === selectedPath);
        if (!entry) return;
        previewHeadEl.textContent = `${entry.path} · ${entry.chars} 字符 · ${fmtBytesText(new Blob([entry.text]).size)}`;
        previewEl.value = entry.text.slice(0, 50000);
    }

    const refresh = (reloadSettings = true): Promise<void> => {
        return (async () => {
            if (reloadSettings) settings = await loadTextExtractorSettings(plugin);
            else settings = getTextExtractorSettingsSync();
            syncOptions();
            entries = await listTextCache(plugin);
            const totalChars = entries.reduce((n, e) => n + e.chars, 0);
            const totalBytes = entries.reduce((n, e) => n + new Blob([e.text]).size, 0);
            statsEl.textContent = `已缓存 ${entries.length} 个文件 · ${totalChars} 字符 · 约 ${fmtBytesText(totalBytes)}`;
            renderList();
        })();
    };

    const persist = async (patch: Partial<TextExtractorSettings>): Promise<void> => {
        // 以磁盘当前值为准合并，避免快速操作时覆盖另一处刚写入的 adjacentCache 登记表
        const latest = await loadTextExtractorSettings(plugin);
        settings = await saveTextExtractorSettings(plugin, {...latest, ...patch});
        syncOptions();
    };

    rightClickEl.addEventListener("change", () => void persist({rightClickMenu: rightClickEl.checked}));
    locationEl.addEventListener("change", () => void persist({cacheLocation: locationEl.value === "adjacent" ? "adjacent" : "centralized"}));
    root.querySelector('[data-act="refresh"]')?.addEventListener("click", () => void refresh());
    root.querySelector('[data-act="clear-all"]')?.addEventListener("click", () => {
        if (!entries.length) {
            showMessage("文本缓存已经是空的", 2200, "info");
            return;
        }
        confirm("清空文本提取缓存", `确定删除 ${entries.length} 个已缓存文件的提取结果吗？下次提取会重新解析原文件。`, () => {
            void (async () => {
                const n = await clearAllTextCache(plugin);
                showMessage(`已清空 ${n} 个文本缓存`, 2600, "info");
                await refresh(false);
            })();
        }, () => {});
    });
    await refresh();
}
