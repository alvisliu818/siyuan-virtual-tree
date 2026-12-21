// Draw.io 集成：
// 1) 在线编辑器（embed.diagrams.net postMessage）打开/写回 .drawio，也支持编辑代码块内联 XML；
// 2) 离线交互预览：多页切换、缩放、平移、适应窗口、全屏、导出 SVG/PNG。
import {Dialog, showMessage} from "siyuan";
import {lsNotebooks, readDir, readTextFile, renameFile, writeFile} from "../api/file";
import {isNativeFsAvailable, nativeReadDir, nativeReadTextFile} from "../api/native-fs";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {basename, joinPath} from "../utils/path";
import {
    EMPTY_DRAWIO_XML,
    buildDrawioSvgFile,
    exportDrawioPng,
    exportDrawioSvg,
    extractDrawioXmlFromSvg,
    findDrawioPageIndex,
    parseDrawioXml,
    readDrawioXmlFromPath,
    renderDrawioPageSVG,
    writeDrawioXmlToPath,
    type DrawioSvgResult,
} from "../utils/drawio";
import {
    buildDrawioEmbedUrl,
    getDrawioEditButtonAction,
    getDrawioEmbedBaseUrl,
    getDrawioPngExportScale,
    getDrawioPreviewAlignment,
    shouldDrawioUseDarkTheme,
} from "../utils/config";
import {openWithExternalApp} from "../utils/external-app";

const ALLOWED_ORIGINS = new Set(["https://embed.diagrams.net", "https://www.drawio.com", "https://app.diagrams.net"]);

function allowedDrawioOrigins(): Set<string> {
    const origins = new Set(ALLOWED_ORIGINS);
    try {
        origins.add(new URL(getDrawioEmbedBaseUrl()).origin);
    } catch {
        // 非法自定义地址回退在线源，允许列表保持内置三项
    }
    return origins;
}

/** 把预览对齐方式同步到 body 级 class（参考 Drawio previewAlignment 实时生效）。 */
export function applyDrawioPreviewAlignment(): void {
    if (typeof document === "undefined" || !document.body) return;
    document.body.classList.toggle("syfe-drawio-align-left", getDrawioPreviewAlignment() === "left");
}

/** 按配置打开文件：内置 Draw.io 编辑器，或用系统默认应用打开。 */
export function openDrawioEditTarget(path: string): void {
    if (getDrawioEditButtonAction() === "defaultApp") {
        void openWithExternalApp(path);
        return;
    }
    openDrawioDialog(path);
}

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

/** 在线 Draw.io 编辑器：写回指定文件（含 .drawio / .drawio.svg / .drawio.png）。 */
export function openDrawioDialog(path: string): void {
    openDrawioEditor({
        title: `Draw.io：${basename(path)}`,
        load: async () => {
            let xml = "";
            try {
                xml = await readDrawioXmlFromPath(path);
            } catch {
                xml = "";
            }
            return xml.trim() ? xml : EMPTY_DRAWIO_XML;
        },
        save: async (xml) => {
            await writeDrawioXmlToPath(path, xml);
            showMessage(`Draw.io 已保存：${path}`, 2500, "info");
        },
        fileName: basename(path),
    });
}

/** 用在线 Draw.io 编辑器编辑任意 XML（用于代码块内容写回）。 */
export function openDrawioInlineEditor(xml: string, title: string, onSave: (xml: string) => Promise<void> | void): void {
    openDrawioEditor({
        title: `Draw.io：${title}`,
        load: async () => xml || EMPTY_DRAWIO_XML,
        save: onSave,
        fileName: title,
    });
}

function openDrawioEditor(opts: {
    title: string;
    load: () => Promise<string>;
    save: (xml: string) => Promise<void> | void;
    fileName: string;
}): void {
    const dialog = new Dialog({
        title: opts.title,
        content: `<div class="b3-dialog__content syfe-drawio">
            <div class="syfe-drawio__toolbar">
                <span class="syfe-orphan__status" id="syfe-drawio-status">正在加载 Draw.io…</span>
                <button class="b3-button b3-button--text" id="syfe-drawio-preview">离线预览</button>
                <button class="b3-button b3-button--text" id="syfe-drawio-save">保存</button>
                <button class="b3-button b3-button--text" id="syfe-drawio-close">关闭</button>
            </div>
            <iframe class="syfe-drawio__frame" id="syfe-drawio-frame" src="${esc(buildDrawioEmbedUrl())}" allow="clipboard-read; clipboard-write"></iframe>
        </div>`,
        width: "1100px",
        height: "760px",
        destroyCallback: () => window.removeEventListener("message", onMessage),
    });

    const frame = dialog.element.querySelector("#syfe-drawio-frame") as HTMLIFrameElement;
    const statusEl = dialog.element.querySelector("#syfe-drawio-status") as HTMLElement;
    const allowedOrigins = allowedDrawioOrigins();
    let xml = EMPTY_DRAWIO_XML;
    let loaded = false;

    const post = (payload: unknown) => {
        try {
            frame.contentWindow?.postMessage(JSON.stringify(payload), "*");
        } catch {
            // 跨域失败时忽略
        }
    };

    const persist = async () => {
        try {
            statusEl.textContent = "正在写回…";
            await opts.save(xml);
            // 告知 Draw.io 前端已落盘，结束其保存中状态（对应上游 buildSavedMessage）
            post({action: "status", message: "", modified: false});
            statusEl.textContent = `已保存 · ${new Date().toLocaleTimeString()}`;
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        }
    };

    const onMessage = async (event: MessageEvent) => {
        if (!allowedOrigins.has(event.origin)) return;
        let msg: any = event.data;
        if (typeof msg === "string") {
            try {
                msg = JSON.parse(msg);
            } catch {
                return;
            }
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.event === "init") {
            await ready;
            loaded = true;
            post({
                action: "load",
                xml,
                autosave: 1,
                modified: 0,
                dark: shouldDrawioUseDarkTheme(),
                title: opts.fileName,
            });
            statusEl.textContent = "已加载 · 编辑后点保存";
        } else if (msg.event === "autosave" || msg.event === "save") {
            if (typeof msg.xml === "string" && msg.xml.trim()) {
                xml = msg.xml;
                statusEl.textContent = msg.event === "autosave" ? "有改动未保存" : "正在写回…";
                if (msg.event === "save") await persist();
            }
        } else if (msg.event === "exit") {
            dialog.destroy();
        }
    };

    const ready = (async () => {
        try {
            xml = (await opts.load()) || EMPTY_DRAWIO_XML;
        } catch {
            xml = EMPTY_DRAWIO_XML;
        }
    })();

    window.addEventListener("message", onMessage);
    dialog.element.querySelector("#syfe-drawio-close")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector("#syfe-drawio-save")?.addEventListener("click", () => {
        if (!loaded) {
            showMessage("Draw.io 还没加载完成", 2500, "info");
            return;
        }
        post({action: "save"});
    });
    dialog.element.querySelector("#syfe-drawio-preview")?.addEventListener("click", () => {
        openDrawioPreviewDialog({xml: () => xml, title: opts.fileName});
    });
}

export interface DrawioPreviewOptions {
    path?: string;
    xml?: string | (() => string);
    title?: string;
    pageName?: string;
    onEdit?: () => void;
    maxHeight?: boolean;
}

/** 离线交互预览：分页、缩放、拖拽平移、适应、全屏、导出。 */
export function openDrawioPreviewDialog(opts: DrawioPreviewOptions): void {
    const title = opts.title || (opts.path ? basename(opts.path) : "Draw.io 预览");
    applyDrawioPreviewAlignment();
    const leftAligned = () => getDrawioPreviewAlignment() === "left";
    let resizeHandler: (() => void) | null = null;
    const dialog = new Dialog({
        title: `Draw.io 预览：${title}`,
        destroyCallback: () => {
            if (resizeHandler) window.removeEventListener("resize", resizeHandler);
        },
        content: `<div class="b3-dialog__content syfe-drawio-viewer">
            <div class="syfe-drawio__toolbar">
                <button class="b3-button b3-button--outline" id="syfe-drawio-page-prev" title="上一页">‹</button>
                <select class="b3-select syfe-drawio__pages" id="syfe-drawio-page-select"></select>
                <button class="b3-button b3-button--outline" id="syfe-drawio-page-next" title="下一页">›</button>
                <span class="syfe-orphan__status" id="syfe-drawio-view-status">加载中…</span>
                <span class="syfe-drawio__spacer"></span>
                <button class="b3-button b3-button--outline" id="syfe-drawio-zoom-out" title="缩小">−</button>
                <span class="syfe-drawio__zoom" id="syfe-drawio-zoom-label">100%</span>
                <button class="b3-button b3-button--outline" id="syfe-drawio-zoom-in" title="放大">+</button>
                <button class="b3-button b3-button--outline" id="syfe-drawio-zoom-fit">适应</button>
                <button class="b3-button b3-button--outline" id="syfe-drawio-zoom-reset">100%</button>
                <button class="b3-button b3-button--outline" id="syfe-drawio-fullscreen">全屏</button>
                ${opts.onEdit ? `<button class="b3-button b3-button--text" id="syfe-drawio-view-edit">编辑</button>` : ""}
                ${opts.path ? `<button class="b3-button b3-button--text" id="syfe-drawio-export-svg">导出 SVG</button>
                <button class="b3-button b3-button--text" id="syfe-drawio-export-png">导出 PNG</button>` : ""}
            </div>
            <div class="syfe-drawio-viewer__stage" id="syfe-drawio-viewer-stage">
                <div class="syfe-drawio-viewer__canvas" id="syfe-drawio-viewer-canvas"></div>
            </div>
        </div>`,
        width: "min(1080px, 94vw)",
        height: "min(760px, 88vh)",
    });

    const stage = dialog.element.querySelector("#syfe-drawio-viewer-stage") as HTMLElement;
    const canvas = dialog.element.querySelector("#syfe-drawio-viewer-canvas") as HTMLElement;
    const pageSelect = dialog.element.querySelector("#syfe-drawio-page-select") as HTMLSelectElement;
    const statusEl = dialog.element.querySelector("#syfe-drawio-view-status") as HTMLElement;
    const zoomLabel = dialog.element.querySelector("#syfe-drawio-zoom-label") as HTMLElement;
    const prevBtn = dialog.element.querySelector("#syfe-drawio-page-prev") as HTMLButtonElement;
    const nextBtn = dialog.element.querySelector("#syfe-drawio-page-next") as HTMLButtonElement;

    let scrollXml = "";
    let pages: {name: string; xml: string}[] = [];
    let currentIndex = 0;
    let current: DrawioSvgResult | null = null;
    let zoom = 1;
    let panX = 0;
    let panY = 0;
    let dragging = false;
    let dragStart = {x: 0, y: 0, panX: 0, panY: 0};

    const applyTransform = () => {
        canvas.style.transform = `translate(${panX}px, ${panY}px) scale(${zoom})`;
        zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
    };

    const fit = () => {
        if (!current) return;
        const rect = stage.getBoundingClientRect();
        const sw = Math.max(100, rect.width - 24);
        const sh = Math.max(100, rect.height - 24);
        zoom = Math.min(1.6, Math.max(0.1, Math.min(sw / current.width, sh / current.height)));
        panX = leftAligned() ? 12 : (rect.width - current.width * zoom) / 2;
        panY = (rect.height - current.height * zoom) / 2;
        applyTransform();
    };

    const renderCurrent = () => {
        if (!pages.length) return;
        const page = pages[currentIndex];
        current = renderDrawioPageSVG(page.xml, page.name, currentIndex, pages.length);
        canvas.innerHTML = current.svg;
        pageSelect.value = String(currentIndex);
        statusEl.textContent = `第 ${currentIndex + 1}/${pages.length} 页 · ${current.width}×${current.height}`;
        prevBtn.disabled = pages.length <= 1;
        nextBtn.disabled = pages.length <= 1;
        fit();
    };

    const setZoom = (next: number, clientX?: number, clientY?: number) => {
        if (!current) return;
        const clamped = Math.min(8, Math.max(0.1, next));
        if (clientX !== undefined && clientY !== undefined) {
            const rect = stage.getBoundingClientRect();
            const x = clientX - rect.left;
            const y = clientY - rect.top;
            const ratio = clamped / zoom;
            panX = x - (x - panX) * ratio;
            panY = y - (y - panY) * ratio;
        }
        zoom = clamped;
        applyTransform();
    };

    const load = async () => {
        try {
            scrollXml = opts.xml ? (typeof opts.xml === "function" ? opts.xml() : opts.xml) : "";
            if (!scrollXml && opts.path) scrollXml = await readDrawioXmlFromPath(opts.path);
            const diagram = await parseDrawioXml(scrollXml);
            pages = diagram.pages.map(p => ({name: p.name, xml: p.xml}));
            pageSelect.innerHTML = "";
            pages.forEach((p, i) => {
                const option = document.createElement("option");
                option.value = String(i);
                option.textContent = `${i + 1}. ${p.name}`;
                pageSelect.appendChild(option);
            });
            currentIndex = opts.pageName ? await findDrawioPageIndex(scrollXml, opts.pageName) : 0;
            renderCurrent();
        } catch (e) {
            statusEl.textContent = `解析失败：${(e as Error)?.message || e}`;
            canvas.innerHTML = `<div class="syfe-orphan__empty">无法渲染 Draw.io 图形</div>`;
        }
    };

    pageSelect.addEventListener("change", () => {
        currentIndex = Math.max(0, Math.min(pages.length - 1, Number(pageSelect.value) || 0));
        renderCurrent();
    });
    prevBtn.addEventListener("click", () => {
        if (pages.length <= 1) return;
        currentIndex = (currentIndex - 1 + pages.length) % pages.length;
        renderCurrent();
    });
    nextBtn.addEventListener("click", () => {
        if (pages.length <= 1) return;
        currentIndex = (currentIndex + 1) % pages.length;
        renderCurrent();
    });
    dialog.element.querySelector("#syfe-drawio-zoom-in")?.addEventListener("click", () => setZoom(zoom * 1.2));
    dialog.element.querySelector("#syfe-drawio-zoom-out")?.addEventListener("click", () => setZoom(zoom / 1.2));
    dialog.element.querySelector("#syfe-drawio-zoom-fit")?.addEventListener("click", fit);
    dialog.element.querySelector("#syfe-drawio-zoom-reset")?.addEventListener("click", () => {
        if (!current) return;
        const rect = stage.getBoundingClientRect();
        zoom = 1;
        panX = leftAligned() ? 12 : Math.max(0, (rect.width - current.width) / 2);
        panY = Math.max(0, (rect.height - current.height) / 2);
        applyTransform();
    });
    dialog.element.querySelector("#syfe-drawio-fullscreen")?.addEventListener("click", () => {
        dialog.element.classList.toggle("syfe-drawio-viewer--fullscreen");
        window.setTimeout(fit, 60);
    });
    dialog.element.querySelector("#syfe-drawio-view-edit")?.addEventListener("click", () => {
        opts.onEdit?.();
    });

    dialog.element.querySelector("#syfe-drawio-export-svg")?.addEventListener("click", async () => {
        if (!opts.path) return;
        try {
            const files = await exportDrawioSvg(opts.path, pages.length > 1 || currentIndex > 0 ? currentIndex : undefined);
            showMessage(`已导出 SVG：${files.join("、")}`, 3500, "info");
        } catch (e) {
            showMessage(`导出 SVG 失败：${(e as Error)?.message || e}`, 4500, "error");
        }
    });
    dialog.element.querySelector("#syfe-drawio-export-png")?.addEventListener("click", async () => {
        if (!opts.path || !current) return;
        try {
            const files = await exportDrawioPng(opts.path, currentIndex, getDrawioPngExportScale());
            showMessage(`已导出 PNG：${files.join("、")}`, 3500, "info");
        } catch (e) {
            showMessage(`导出 PNG 失败：${(e as Error)?.message || e}`, 4500, "error");
        }
    });

    stage.addEventListener("wheel", (event) => {
        if (!current) return;
        event.preventDefault();
        const factor = event.deltaY < 0 ? 1.15 : 1 / 1.15;
        setZoom(zoom * factor, event.clientX, event.clientY);
    }, {passive: false});
    stage.addEventListener("pointerdown", (event) => {
        if ((event.target as HTMLElement).closest("button,select,a")) return;
        dragging = true;
        dragStart = {x: event.clientX, y: event.clientY, panX, panY};
        stage.classList.add("is-dragging");
        stage.setPointerCapture?.(event.pointerId);
    });
    stage.addEventListener("pointermove", (event) => {
        if (!dragging) return;
        panX = dragStart.panX + (event.clientX - dragStart.x);
        panY = dragStart.panY + (event.clientY - dragStart.y);
        applyTransform();
    });
    const endDrag = (event: PointerEvent) => {
        if (!dragging) return;
        dragging = false;
        stage.classList.remove("is-dragging");
        try {
            stage.releasePointerCapture?.(event.pointerId);
        } catch {
            // ignore
        }
    };
    stage.addEventListener("pointerup", endDrag);
    stage.addEventListener("pointercancel", endDrag);
    stage.addEventListener("dblclick", fit);
    resizeHandler = fit;
    window.addEventListener("resize", resizeHandler);

    void load();
}

/** 把一个旧式含 Draw.io 数据的 .svg 迁移为 .drawio.svg（保留原地内容，仅重命名）。 */
export async function migrateLegacyDrawioSvgFile(path: string): Promise<string> {
    const raw = await readTextFile(path);
    if (!extractDrawioXmlFromSvg(raw)) {
        throw new Error("该 SVG 未嵌入 Draw.io 图形数据");
    }
    if (/\.drawio\.svg$/i.test(path)) return path;
    const dest = path.replace(/\.svg$/i, ".drawio.svg");
    await renameFile(path, dest);
    return dest;
}

const DRAWIO_SCAN_SKIP_DIRS = new Set([
    ".git", "node_modules", ".siyuan", "trash", "temp", "widgets", "plugins",
    "storage", "history", "emojis", "snippets", "templates", "public",
    "backups", ".cache", "coverage", "dist", "build", "icons", "themes", "media",
]);

/** 扫描工作空间内含 Draw.io 数据的旧式 .svg 文件。 */
export async function findLegacyDrawioSvgFiles(maxFiles = 2000): Promise<string[]> {
    const candidates: string[] = [];
    // 桌面端直接走原生 fs 扫 /data：思源内核 /api/file/readDir 在遍历顶层 /data 时可能长时间阻塞，
    // 原生 fs 不受此影响，也能覆盖不在笔记本列表里的自定义目录；移动端等无 Node 环境回退到内核 API + 笔记本根目录
    const wsPath = getWorkspacePath();
    const useNativeFs = !!wsPath && isNativeFsAvailable();
    const listDir = async (dir: string) => {
        if (useNativeFs) return nativeReadDir(toSystemPath(dir, wsPath));
        return readDir(dir);
    };
    const readText = async (path: string) => {
        if (useNativeFs) return nativeReadTextFile(toSystemPath(path, wsPath));
        return readTextFile(path);
    };
    let frontier: string[] = [];
    if (useNativeFs) {
        frontier = ["/data"];
    } else {
        try {
            const notebooks = await lsNotebooks();
            frontier = notebooks.map((nb: any) => nb?.id ? `/data/${nb.id}` : "").filter(Boolean);
        } catch {
            frontier = [];
        }
    }
    let dirs = 0;
    const maxDirs = 3000;
    while (frontier.length && dirs < maxDirs && candidates.length < maxFiles) {
        const batch = frontier.splice(0, 8);
        dirs += batch.length;
        const results = await Promise.all(batch.map(async (dir) => {
            try {
                return {dir, entries: await listDir(dir)};
            } catch {
                return {dir, entries: [] as Array<{name: string; isDir: boolean}>};
            }
        }));
        for (const {dir, entries} of results) {
            if (!Array.isArray(entries)) continue;
            for (const entry of entries) {
                if (!entry?.name) continue;
                const full = joinPath(dir, entry.name);
                if (entry.isDir) {
                    if (entry.name.startsWith(".") || DRAWIO_SCAN_SKIP_DIRS.has(entry.name.toLowerCase())) continue;
                    frontier.push(full);
                } else if (/\.svg$/i.test(entry.name) && !/\.drawio\.svg$/i.test(entry.name)) {
                    candidates.push(full);
                    if (candidates.length >= maxFiles) break;
                }
            }
        }
    }
    const found: string[] = [];
    for (const path of candidates) {
        try {
            const text = await readText(path);
            if (extractDrawioXmlFromSvg(text)) found.push(path);
        } catch {
            // 读不到的跳过
        }
    }
    return found;
}

/** 一键迁移旧式 Draw.io SVG：列出扫描结果并批量改名为 .drawio.svg。 */
export async function openLegacyDrawioMigrationDialog(onDone?: () => void): Promise<void> {
    const loadingDialog = new Dialog({
        title: "迁移旧版 Draw.io SVG",
        content: `<div class="b3-dialog__content"><div class="b3-label__text">正在扫描内嵌 Draw.io 数据的 .svg 文件…</div></div>`,
    });
    let files: string[] = [];
    try {
        files = await findLegacyDrawioSvgFiles();
    } catch (e: any) {
        loadingDialog.destroy();
        showMessage(`扫描失败：${e?.message || e}`, 3000, "error");
        return;
    }
    loadingDialog.destroy();
    if (!files.length) {
        showMessage("没有找到可迁移的旧版 Draw.io SVG", 2600, "info");
        return;
    }
    const dialog = new Dialog({
        title: "迁移旧版 Draw.io SVG",
        content: `<div class="b3-dialog__content syfe-drawio-migrate">
            <div class="b3-label__text">以下 SVG 内嵌了 Draw.io 图形数据，将改名为 .drawio.svg（普通图片查看不变，同时可在 Draw.io 中继续编辑）。</div>
            <div class="syfe-drawio-migrate__list">
                ${files.map((p, i) => `<label class="syfe-drawio-migrate__row"><input type="checkbox" checked data-migrate-index="${i}"><span>${esc(p)}</span></label>`).join("")}
            </div>
        </div>
        <div class="b3-dialog__action">
            <button class="b3-button b3-button--cancel" data-migrate-action="cancel">取消</button>
            <button class="b3-button b3-button--text" data-migrate-action="run">迁移选中</button>
        </div>`,
        width: "min(720px, 92vw)",
        height: "min(520px, 80vh)",
    });
    const status = document.createElement("div");
    status.className = "b3-label__text";
    dialog.element.querySelector(".b3-dialog__action")?.prepend(status);
    dialog.element.addEventListener("click", async (e) => {
        const action = (e.target as HTMLElement)?.closest("[data-migrate-action]") as HTMLElement | null;
        if (!action) return;
        if (action.dataset.migrateAction === "cancel") {
            dialog.destroy();
            return;
        }
        if (action.dataset.migrateAction !== "run") return;
        const checks = Array.from(dialog.element.querySelectorAll("[data-migrate-index]")) as HTMLInputElement[];
        const targets = checks.filter(c => c.checked).map(c => files[Number(c.dataset.migrateIndex)]);
        if (!targets.length) {
            showMessage("请至少选择一个文件", 2000, "info");
            return;
        }
        action.setAttribute("disabled", "true");
        let ok = 0;
        const failed: string[] = [];
        for (const path of targets) {
            status.textContent = `正在迁移：${basename(path)}…`;
            try {
                await migrateLegacyDrawioSvgFile(path);
                ok++;
            } catch (err: any) {
                failed.push(`${path}: ${err?.message || err}`);
            }
        }
        if (failed.length) {
            status.textContent = `已迁移 ${ok} 个，失败 ${failed.length} 个`;
            showMessage(`部分迁移失败：${failed[0]}`, 4000, "error");
            action.removeAttribute("disabled");
        } else {
            dialog.destroy();
            showMessage(`已迁移 ${ok} 个文件为 .drawio.svg`, 2800, "info");
        }
        try {
            onDone?.();
        } catch {
            // ignore
        }
    });
}

/** 打开文件预览：支持 #Page-Name 锚点。 */
export function openDrawioFilePreview(path: string, pageAnchor?: string): void {
    let decoded = pageAnchor || "";
    if (decoded) {
        try {
            decoded = decodeURIComponent(decoded);
        } catch {
            // 非法转义锚点按原始文本处理
        }
    }
    const pageName = decoded.replace(/^#/, "");
    openDrawioPreviewDialog({
        path,
        title: basename(path),
        pageName,
        onEdit: () => openDrawioEditTarget(path),
    });
}