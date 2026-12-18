// PDF 配色方案与语义标签编辑器（合并 office-suite pdf-color-scheme-modal）：
// 按 PDF 定制颜色 / 名称 / 语义标签，可从内置模板导入、增删颜色、恢复 Zotero 默认、另存为模板方案。
import {Dialog, showMessage} from "siyuan";
import {hexToRgb} from "../utils/pdf-annotations";
import {
    ZOTERO_DEFAULT_PROFILE,
    buildPdfTaggedColor,
    clonePdfColorProfile,
    normalizeHexColor,
    type PdfColorSchemeProfile,
    type PdfTaggedColor,
} from "../utils/pdf-studio";

export interface PdfColorSchemeDialogOptions {
    fileName: string;
    currentScheme: PdfColorSchemeProfile;
    availableProfiles: PdfColorSchemeProfile[];
    onApply: (scheme: PdfColorSchemeProfile) => void;
    onSaveAsTemplate: (profile: PdfColorSchemeProfile) => void;
}

function esc(value: unknown): string {
    return String(value ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function cloneColors(colors: PdfTaggedColor[]): PdfTaggedColor[] {
    return (colors || []).map(color => ({
        id: color.id,
        hex: normalizeHexColor(color.hex),
        name: color.name,
        tag: color.tag,
        rgb: color.rgb ? [color.rgb[0], color.rgb[1], color.rgb[2]] : hexToRgb(color.hex),
    }));
}

export function openPdfColorSchemeDialog(options: PdfColorSchemeDialogOptions): void {
    let editingName = options.currentScheme.name || "Custom Scheme";
    let editingColors: PdfTaggedColor[] = cloneColors(options.currentScheme.colors);
    if (!editingColors.length) editingColors = cloneColors(ZOTERO_DEFAULT_PROFILE.colors);

    const dialog = new Dialog({
        title: "PDF 配色方案与语义标签",
        width: "700px",
        height: "560px",
        content: `<div class="b3-dialog__content syfe-pdfscheme" data-pdf-scheme-dialog="1">
            <div class="syfe-pdfscheme__hint">文档：<strong>${esc(options.fileName)}</strong>；为每个颜色定义语义标签，导出标注笔记时会自动附带。</div>
            <div class="syfe-pdfscheme__bar">
                <span>从模板导入：</span>
                <select class="b3-select" data-role="import-profile">
                    <option value="">选择配色模板…</option>
                    ${options.availableProfiles.map(profile => `<option value="${esc(profile.id)}">${esc(profile.name)}</option>`).join("")}
                </select>
                <button class="b3-button b3-button--outline" data-act="import-profile">导入</button>
                <button class="b3-button b3-button--outline" data-act="reset-zotero">恢复 Zotero 默认</button>
            </div>
            <div class="syfe-pdfscheme__head">
                <span>颜色</span><span>名称</span><span>语义标签 / 含义</span><span></span>
            </div>
            <div class="syfe-pdfscheme__list" data-role="colors"></div>
            <div class="syfe-pdfscheme__tools">
                <button class="b3-button b3-button--outline" data-act="add-color">＋ 添加颜色</button>
                <span class="syfe-pdfscheme__name">当前方案：<strong data-role="scheme-name"></strong></span>
            </div>
            <div class="syfe-pdfscheme__footer">
                <input class="b3-text-field" data-role="template-name" placeholder="模板方案名称（另存为模板时使用）" />
                <button class="b3-button b3-button--outline" data-act="save-template">另存为模板方案</button>
                <button class="b3-button b3-button--outline" data-act="cancel">取消</button>
                <button class="b3-button b3-button--primary" data-act="apply">应用到当前 PDF</button>
            </div>
            <div class="syfe-pdfscheme__status" data-role="status"></div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const listEl = q<HTMLElement>('[data-role="colors"]');
    const nameEl = q<HTMLElement>('[data-role="scheme-name"]');
    const templateInput = q<HTMLInputElement>('[data-role="template-name"]');
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const importSelect = q<HTMLSelectElement>('[data-role="import-profile"]');

    const updateStatus = (text: string) => {
        statusEl.textContent = text;
    };
    const renderColors = () => {
        nameEl.textContent = editingName;
        if (!editingColors.length) {
            listEl.innerHTML = `<div class="syfe-pdfscheme__empty">还没有颜色，点击「添加颜色」或从模板导入。</div>`;
            return;
        }
        listEl.innerHTML = editingColors.map((color, index) => `
            <div class="syfe-pdfscheme__row" data-color-row="${index}">
                <input type="color" class="syfe-pdfscheme__color" data-color-hex data-index="${index}" value="${esc(normalizeHexColor(color.hex))}" title="选择颜色" />
                <input class="b3-text-field" data-color-name data-index="${index}" value="${esc(color.name)}" placeholder="例如 Green" />
                <input class="b3-text-field" data-color-tag data-index="${index}" value="${esc(color.tag)}" placeholder="例如 New Info / Important Points" />
                <button class="b3-button b3-button--text" data-color-del data-index="${index}" title="删除该颜色">删除</button>
            </div>`).join("");
    };

    const normalizeEditing = (): PdfTaggedColor[] => editingColors.map(color => buildPdfTaggedColor(
        color.hex,
        color.name.trim() || "Color",
        color.tag.trim(),
        color.id,
    ));

    root.addEventListener("input", (event: Event) => {
        const target = event.target as HTMLInputElement | null;
        if (!target) return;
        const index = Number(target.dataset.index);
        if (!Number.isInteger(index) || !editingColors[index]) return;
        if (target.hasAttribute("data-color-hex")) {
            const hex = normalizeHexColor(target.value);
            editingColors[index].hex = hex;
            editingColors[index].rgb = hexToRgb(hex);
            updateStatus(`颜色已改为 ${hex}`);
        } else if (target.hasAttribute("data-color-name")) {
            editingColors[index].name = target.value;
        } else if (target.hasAttribute("data-color-tag")) {
            editingColors[index].tag = target.value;
        }
    });
    root.addEventListener("click", (event: MouseEvent) => {
        const target = event.target as HTMLElement | null;
        if (!target) return;
        const delBtn = target.closest("[data-color-del]") as HTMLElement | null;
        if (delBtn) {
            const index = Number(delBtn.dataset.index);
            if (!Number.isInteger(index)) return;
            if (editingColors.length <= 1) {
                showMessage("至少保留一种颜色", 2000, "info");
                updateStatus("至少保留一种颜色");
                return;
            }
            editingColors.splice(index, 1);
            renderColors();
            updateStatus(`已删除颜色，共 ${editingColors.length} 种`);
            return;
        }
        const btn = target.closest("[data-act]") as HTMLElement | null;
        const act = btn?.dataset.act;
        if (act === "import-profile") {
            const selected = options.availableProfiles.find(profile => profile.id === importSelect.value);
            if (!selected) {
                showMessage("请先选择要导入的模板", 2000, "info");
                updateStatus("请先选择要导入的模板");
                return;
            }
            editingName = selected.name;
            editingColors = cloneColors(selected.colors);
            renderColors();
            updateStatus(`已导入模板：${selected.name}`);
        } else if (act === "reset-zotero") {
            const zotero = options.availableProfiles.find(profile => profile.id === "zotero-default") || ZOTERO_DEFAULT_PROFILE;
            editingName = zotero.name;
            editingColors = cloneColors(zotero.colors);
            renderColors();
            updateStatus("已恢复 Zotero 默认配色");
        } else if (act === "add-color") {
            editingColors.push(buildPdfTaggedColor("#3b82f6", "Custom", "Notes"));
            renderColors();
            updateStatus(`已添加颜色，共 ${editingColors.length} 种`);
        } else if (act === "cancel") {
            dialog.destroy();
        } else if (act === "apply") {
            if (!editingColors.length) {
                showMessage("配色方案不能为空", 2000, "error");
                return;
            }
            const scheme: PdfColorSchemeProfile = {
                id: options.currentScheme.id.startsWith("file_scheme_") ? options.currentScheme.id : `file_scheme_${Date.now()}`,
                name: editingName || `自定义（${options.fileName}）`,
                description: "按 PDF 自定义的配色方案",
                isBuiltIn: false,
                modifiedAt: Date.now(),
                colors: normalizeEditing(),
            };
            options.onApply(scheme);
            dialog.destroy();
        } else if (act === "save-template") {
            if (!editingColors.length) {
                showMessage("配色方案不能为空", 2000, "error");
                return;
            }
            const name = templateInput.value.trim() || `${editingName} 副本`;
            const profile: PdfColorSchemeProfile = {
                id: `custom-${Date.now()}`,
                name,
                description: "用户保存的模板配色方案",
                isBuiltIn: false,
                modifiedAt: Date.now(),
                colors: normalizeEditing(),
            };
            options.onSaveAsTemplate(profile);
            dialog.destroy();
        }
    });

    renderColors();
    updateStatus(`共 ${editingColors.length} 种颜色`);
    root.setAttribute("data-pdf-scheme-ready", "1");
}