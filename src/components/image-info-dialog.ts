// 图片信息对话框(attachment-manager 图片信息/EXIF)。
import {Dialog, showMessage} from "siyuan";
import {readBinaryFile} from "../api/file";
import {formatFileSize, getImageMime} from "../constants";
import {basename} from "../utils/path";
import {formatExifValue, readImageMetadata, type ImageMetadata} from "../utils/image-metadata";
import {createAttachmentSidecar} from "../extensions/attachment-sidecar";
import {copyText} from "./file-tree";

function row(label: string, value: string): [string, string] {
    return [label, value && value !== "—" ? value : "—"];
}

export function openImageInfoDialog(plugin: any, path: string): void {
    let objectUrl = "";
    const dialog = new Dialog({
        title: `图片信息 · ${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-imginfo">
            <div class="syfe-imginfo__preview"><div class="syfe-imginfo__loading">正在读取…</div></div>
            <div class="syfe-imginfo__body">
                <div class="syfe-imginfo__table" id="syfe-imginfo-table"></div>
                <div class="syfe-imginfo__actions">
                    <button class="b3-button b3-button--text" id="syfe-imginfo-copy" disabled>复制信息</button>
                    <button class="b3-button b3-button--outline" id="syfe-imginfo-sidecar">生成/打开元数据笔记</button>
                </div>
                <div class="syfe-orphan__status" id="syfe-imginfo-status">支持 PNG/GIF/BMP/WebP/JPEG/SVG 尺寸；JPEG 可读 EXIF。</div>
            </div>
        </div>`,
        width: "760px",
        height: "560px",
        destroyCallback: () => {
            if (objectUrl) URL.revokeObjectURL(objectUrl);
            objectUrl = "";
        },
    });
    const previewEl = dialog.element.querySelector(".syfe-imginfo__preview") as HTMLElement;
    const tableEl = dialog.element.querySelector("#syfe-imginfo-table") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-imginfo-status") as HTMLElement;
    const copyBtn = dialog.element.querySelector("#syfe-imginfo-copy") as HTMLButtonElement;
    let meta: ImageMetadata | null = null;
    let copyLines: string[] = [];

    const render = (m: ImageMetadata) => {
        const exif = m.exif || {};
        const camera = [exif.make, exif.model].filter(Boolean).join(" ");
        const rows: Array<[string, string]> = [
            row("文件", basename(path)),
            row("格式", m.format.toUpperCase()),
            row("尺寸（原始）", m.width && m.height ? `${m.width} × ${m.height}` : "—"),
            row("体积", formatFileSize(m.bytes)),
            row("位深", m.bitDepth ? `${m.bitDepth}-bit` : "—"),
            row("颜色", m.colorType || "—"),
            row("相机", camera || "—"),
            row("镜头", formatExifValue(exif.lens)),
            row("拍摄时间", formatExifValue(exif.dateTimeOriginal || exif.dateTime)),
            row("曝光", formatExifValue(exif.exposureTime)),
            row("光圈", formatExifValue(exif.fNumber)),
            row("ISO", formatExifValue(exif.iso)),
            row("焦距", formatExifValue(exif.focalLength)),
            row("方向", formatExifValue(exif.orientation)),
        ];
        tableEl.innerHTML = "";
        copyLines = [`文件: ${path}`, `格式: ${m.format.toUpperCase()}`, `尺寸(原始): ${m.width}×${m.height}`, `体积: ${m.bytes} B`];
        for (const [label, value] of rows) {
            const line = document.createElement("div");
            line.className = "syfe-imginfo__row";
            const l = document.createElement("span");
            l.className = "syfe-imginfo__label";
            l.textContent = label;
            const v = document.createElement("span");
            v.className = "syfe-imginfo__value";
            v.textContent = value;
            line.append(l, v);
            tableEl.appendChild(line);
            copyLines.push(`${label}: ${value}`);
        }
        copyBtn.disabled = false;
        statusEl.textContent = m.exif && Object.keys(m.exif).length
            ? "已读取 EXIF；预览会按浏览器规则应用方向值。"
            : "未发现 EXIF 元数据（不是所有图片都带 EXIF）。";
    };

    void (async () => {
        try {
            const [m, buf] = await Promise.all([readImageMetadata(path), readBinaryFile(path)]);
            meta = m;
            if (!m) throw new Error("无法识别图片");
            objectUrl = URL.createObjectURL(new Blob([buf], {type: getImageMime(path)}));
            const img = document.createElement("img");
            img.className = "syfe-imginfo__img";
            img.alt = basename(path);
            img.src = objectUrl;
            img.addEventListener("error", () => {
                previewEl.innerHTML = `<div class="syfe-imginfo__loading">预览不可用</div>`;
            });
            previewEl.innerHTML = "";
            previewEl.appendChild(img);
            render(m);
        } catch (e) {
            previewEl.innerHTML = `<div class="syfe-imginfo__loading">读取失败</div>`;
            statusEl.textContent = `读取失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 4000, "error");
        }
    })();

    copyBtn.addEventListener("click", async () => {
        if (!copyLines.length) return;
        await copyText(copyLines.join("\n"));
        showMessage("图片信息已复制", 2000, "info");
    });
    (dialog.element.querySelector("#syfe-imginfo-sidecar") as HTMLButtonElement).addEventListener("click", async () => {
        if (!meta) return;
        await createAttachmentSidecar(plugin, path);
        dialog.destroy();
    });
}
