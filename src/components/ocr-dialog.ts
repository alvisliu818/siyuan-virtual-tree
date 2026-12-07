// 图片文字识别（OCR）弹窗：选图 → RapidOCR(PP-OCRv6) 本地识别 → 复制文本。
//
// 支持两种选图方式：直接填绝对路径（方便脚本/测试），或点「选择图片」用系统文件框。
// 预览图走 fs 读成 data URL，不依赖 file:// 权限；模型档位记在插件数据 ocr.json。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {runOcr, type OcrModel} from "../utils/ocr";
import {getNativeRequire} from "../utils/native-require";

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
