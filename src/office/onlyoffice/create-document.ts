// OnlyOffice 新建文档与调试清单（对齐参考 modules/onlyoffice 的 create-new-onlyoffice-document / onlyoffice-list-office-files）。
// 模板来自 templates.ts（参考 assets/Start.docx|Start.xlsx|Start.pptx 原样内嵌），
// 创建后通过现有 Office 页签打开；未启用 OnlyOffice 时自动回退内置编辑器。
import {Dialog, showMessage} from "siyuan";
import {mkdir, readDir, writeBinaryFile} from "../../api/file";
import type {DirEntry} from "../../types";
import {getOnlyOfficeSettings} from "./settings";
import {OFFICE_TEMPLATE_BASE64, type OfficeCreateType} from "./templates";

export const DEFAULT_OFFICE_DIR = "/data";
export const DEFAULT_OFFICE_BASE_NAME = "未命名文档";
export const OFFICE_LIST_EXTENSIONS = [".docx", ".xlsx", ".pptx", ".pdf"] as const;

export interface CreateOfficeDocumentOptions {
    name?: string;
    type?: OfficeCreateType | string;
    dir?: string;
}

export interface CreatedOfficeDocument {
    path: string;
    name: string;
    dir: string;
    type: OfficeCreateType;
    bytes: number;
}

export function normalizeOfficeCreateType(raw: unknown): OfficeCreateType {
    const value = String(raw || "").trim().toLowerCase();
    return value === "xlsx" || value === "pptx" ? value : "docx";
}

/** 把 base64 模板解码成二进制；不依赖 Node Buffer，移动端/桌面端渲染进程都可用。 */
export function decodeOfficeTemplate(type: OfficeCreateType): Uint8Array {
    const b64 = OFFICE_TEMPLATE_BASE64[normalizeOfficeCreateType(type)];
    const binary = atob(b64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

/**
 * 清理文件名并补齐扩展名（对应参考 openNewDocument 的非法字符过滤与自动补扩展名）。
 * 思源 3.9 内核 putFile 会拒绝括号/方括号/#!$%&;'~= 等大量标点（#14658），
 * 这些字符替换为下划线，避免 Obsidian 下合法的名字在思源里写入失败。
 */
export function sanitizeOfficeFileName(raw: string, type: OfficeCreateType): string {
    const ext = `.${normalizeOfficeCreateType(type)}`;
    let name = String(raw || "")
        .replace(/[\\/:*?"<>|]/g, "")
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/[()\[\]{}#!$%&;'~=,^@+`]/g, "_")
        .replace(/_+/g, "_")
        .trim()
        .replace(/[._ ]+$/g, "");
    if (!name || name === "." || name === "..") return "";
    if (!name.toLowerCase().endsWith(ext)) name += ext;
    return name;
}

/** 统一保存目录：留空/相对路径都落在 /data 下，禁止 .. 越出工作空间。 */
export function normalizeOfficeDir(raw: string): string {
    let s = String(raw || "").trim().replace(/\\/g, "/");
    if (!s) return DEFAULT_OFFICE_DIR;
    if (s === "/data" || s === "/data/") return DEFAULT_OFFICE_DIR;
    if (s.startsWith("/data/")) s = s.slice("/data/".length);
    else s = s.replace(/^\/+/, "");
    const segs: string[] = [];
    for (const part of s.split("/")) {
        const seg = part.trim();
        if (!seg || seg === ".") continue;
        if (seg === "..") {
            segs.pop();
            continue;
        }
        segs.push(seg);
    }
    return segs.length ? `${DEFAULT_OFFICE_DIR}/${segs.join("/")}` : DEFAULT_OFFICE_DIR;
}

/** 同名自动追加 "-1"、"-2"…（大小写不敏感；思源内核拒绝括号，故不用参考的 " (1)" 形式）。 */
export function uniqueOfficeFileName(rawName: string, type: OfficeCreateType, existingNames: Iterable<string>): string {
    const sanitized = sanitizeOfficeFileName(rawName, type);
    if (!sanitized) return "";
    const taken = new Set<string>();
    for (const n of existingNames) taken.add(String(n || "").toLowerCase());
    if (!taken.has(sanitized.toLowerCase())) return sanitized;
    const ext = `.${normalizeOfficeCreateType(type)}`;
    const base = sanitized.slice(0, -ext.length);
    for (let i = 1; i < 100000; i++) {
        const candidate = `${base}-${i}${ext}`;
        if (!taken.has(candidate.toLowerCase())) return candidate;
    }
    return `${base}-${Date.now()}${ext}`;
}

async function ensureOfficeDir(dir: string): Promise<void> {
    if (dir === DEFAULT_OFFICE_DIR) return;
    const rel = dir.slice(DEFAULT_OFFICE_DIR.length).split("/").filter(Boolean);
    let cur = DEFAULT_OFFICE_DIR;
    for (const seg of rel) {
        cur += `/${seg}`;
        try {
            await mkdir(cur);
        } catch {
            // 目录已存在时 putFile(isDir) 可能报错，用 readDir 确认它确实是目录
            let entries: DirEntry[];
            try {
                entries = await readDir(cur);
            } catch {
                throw new Error(`无法创建目录：${cur}`);
            }
            if (!Array.isArray(entries)) throw new Error(`无法创建目录：${cur}`);
        }
    }
}

/** 创建新的空白 Office 文档并返回最终路径；不覆盖同名文件。 */
export async function createOfficeDocument(plugin: any, opts: CreateOfficeDocumentOptions = {}): Promise<CreatedOfficeDocument> {
    const type = normalizeOfficeCreateType(opts.type);
    const rawName = String(opts.name == null ? "" : opts.name).trim() || DEFAULT_OFFICE_BASE_NAME;
    const dir = normalizeOfficeDir(opts.dir == null ? "" : opts.dir);
    const sanitized = sanitizeOfficeFileName(rawName, type);
    if (!sanitized) throw new Error("文件名无效");
    await ensureOfficeDir(dir);
    let entries: DirEntry[];
    try {
        entries = await readDir(dir);
    } catch {
        throw new Error(`无法读取目录：${dir}`);
    }
    const existing = (Array.isArray(entries) ? entries : []).map(e => String(e?.name || ""));
    const finalName = uniqueOfficeFileName(sanitized, type, existing);
    if (!finalName) throw new Error("文件名无效");
    const path = dir === "/" ? `/${finalName}` : `${dir}/${finalName}`;
    const bytes = decodeOfficeTemplate(type);
    await writeBinaryFile(path, bytes);
    try {
        plugin?.refreshFileTrees?.();
    } catch {
        // 刷新失败不影响文件已创建
    }
    return {path, name: finalName, dir, type, bytes: bytes.byteLength};
}

function openCreatedOfficeDocument(plugin: any, res: CreatedOfficeDocument): void {
    showMessage(`已新建：${res.path}`, 2600, "info");
    try {
        plugin?.openOffice?.(res.path);
    } catch (e) {
        console.warn("[syfe-onlyoffice] 打开新建文档失败:", e);
    }
}

/** 新建文档入口：promptNameOnCreate=true 时弹窗询问名称/类型/目录；关闭时直接创建默认 DOCX。 */
export function openCreateOfficeDocumentDialog(plugin: any): void {
    const settings = getOnlyOfficeSettings();
    if (!settings.promptNameOnCreate) {
        void createOfficeDocument(plugin, {name: DEFAULT_OFFICE_BASE_NAME, type: "docx", dir: DEFAULT_OFFICE_DIR})
            .then(res => openCreatedOfficeDocument(plugin, res))
            .catch(e => showMessage(`OnlyOffice：新建文档失败：${(e as Error)?.message || e}`, 5000, "error"));
        return;
    }

    const dialog = new Dialog({
        title: "新建 Office 文档",
        content: `<div class="b3-dialog__content syfe-oo syfe-oo--embedded syfe-oo-create">
            <div class="syfe-oo__hint">使用内嵌模板新建空白文档（DOCX / XLSX / PPTX），创建后立即打开编辑。同名文件会自动追加序号，不会覆盖现有文件。</div>
            <label class="syfe-oo__field"><span>文件名</span><input id="syfe-oo-create-name" type="text" class="b3-text-field fn__flex-1" placeholder="未命名文档" autocomplete="off" /></label>
            <label class="syfe-oo__field"><span>文档类型</span><select id="syfe-oo-create-type" class="b3-select fn__flex-1">
                <option value="docx">Word 文档（.docx）</option>
                <option value="xlsx">Excel 工作簿（.xlsx）</option>
                <option value="pptx">PowerPoint 演示文稿（.pptx）</option>
            </select></label>
            <label class="syfe-oo__field"><span>保存目录</span><input id="syfe-oo-create-dir" type="text" class="b3-text-field fn__flex-1" value="/data" placeholder="/data" autocomplete="off" /></label>
            <div class="syfe-oo__hint">保存目录相对路径会放到 <code>/data</code> 下；留空即工作空间根目录。</div>
            <div class="syfe-oo__status" id="syfe-oo-create-status"></div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" id="syfe-oo-create-cancel" type="button">取消</button>
            <button class="b3-button b3-button--text" id="syfe-oo-create-ok" type="button">创建</button>
        </div>`,
        width: "560px",
    });
    const nameInput = dialog.element.querySelector("#syfe-oo-create-name") as HTMLInputElement;
    const typeSelect = dialog.element.querySelector("#syfe-oo-create-type") as HTMLSelectElement;
    const dirInput = dialog.element.querySelector("#syfe-oo-create-dir") as HTMLInputElement;
    const statusEl = dialog.element.querySelector("#syfe-oo-create-status") as HTMLElement;
    const okBtn = dialog.element.querySelector("#syfe-oo-create-ok") as HTMLButtonElement;
    const cancelBtn = dialog.element.querySelector("#syfe-oo-create-cancel") as HTMLButtonElement;
    let creating = false;

    const submit = async (): Promise<void> => {
        if (creating) return;
        const name = nameInput.value.trim();
        if (!name) {
            statusEl.textContent = "请输入文件名";
            statusEl.classList.add("syfe-oo__status--error");
            nameInput.focus();
            return;
        }
        creating = true;
        okBtn.disabled = true;
        cancelBtn.disabled = true;
        statusEl.classList.remove("syfe-oo__status--error");
        statusEl.textContent = "正在创建…";
        try {
            const res = await createOfficeDocument(plugin, {name, type: typeSelect.value, dir: dirInput.value});
            dialog.destroy();
            openCreatedOfficeDocument(plugin, res);
        } catch (e) {
            creating = false;
            okBtn.disabled = false;
            cancelBtn.disabled = false;
            const message = (e as Error)?.message || String(e);
            statusEl.textContent = `创建失败：${message}`;
            statusEl.classList.add("syfe-oo__status--error");
            showMessage(`OnlyOffice：新建文档失败：${message}`, 5000, "error");
        }
    };

    okBtn.addEventListener("click", () => void submit());
    cancelBtn.addEventListener("click", () => dialog.destroy());
    dialog.element.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter" && (e.target === nameInput || e.target === dirInput)) {
            e.preventDefault();
            void submit();
        }
    });
    setTimeout(() => nameInput.focus(), 0);
}

export interface OfficeDebugListResult {
    files: string[];
    scannedDirs: number;
    truncated: boolean;
}

/** 递归列出 /data 下所有 docx/xlsx/pptx/pdf（跳过隐藏条目；有数量上限防止巨型工作空间卡死）。 */
export async function listOfficeFilesForDebug(root = DEFAULT_OFFICE_DIR, maxEntries = 20000): Promise<OfficeDebugListResult> {
    const files: string[] = [];
    let scannedDirs = 0;
    let visited = 0;
    let truncated = false;
    const walk = async (dir: string): Promise<void> => {
        if (truncated) return;
        let entries: DirEntry[];
        try {
            entries = await readDir(dir);
        } catch {
            return;
        }
        scannedDirs++;
        for (const entry of Array.isArray(entries) ? entries : []) {
            const name = String(entry?.name || "");
            if (!name || name.startsWith(".")) continue;
            if (++visited > maxEntries) {
                truncated = true;
                return;
            }
            const full = dir === "/" ? `/${name}` : `${dir}/${name}`;
            if (entry?.isDir) {
                await walk(full);
                if (truncated) return;
                continue;
            }
            const lower = name.toLowerCase();
            if (OFFICE_LIST_EXTENSIONS.some(ext => lower.endsWith(ext))) files.push(full);
        }
    };
    await walk(root);
    files.sort((a, b) => a.localeCompare(b));
    return {files, scannedDirs, truncated};
}

/** 参考 onlyoffice-list-office-files 调试命令：输出清单到控制台并提示数量。 */
export async function runOnlyOfficeListOfficeFilesDebug(): Promise<OfficeDebugListResult> {
    try {
        const result = await listOfficeFilesForDebug();
        console.log(`[syfe-onlyoffice] Office 文件清单（${result.files.length} 个，扫描 ${result.scannedDirs} 个目录${result.truncated ? "，已达上限截断" : ""}）：`);
        for (const file of result.files) console.log("  OFFICE:", file);
        showMessage(`OnlyOffice：已列出 ${result.files.length} 个 Office/PDF 文件（详情见控制台）${result.truncated ? "（已达扫描上限）" : ""}`, 4200, "info");
        return result;
    } catch (e) {
        console.error("[syfe-onlyoffice] Office 文件清单失败:", e);
        showMessage(`OnlyOffice：文件清单失败：${(e as Error)?.message || e}`, 4200, "error");
        return {files: [], scannedDirs: 0, truncated: false};
    }
}