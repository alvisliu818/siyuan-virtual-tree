// 媒体切换器（media-extended switcher/modal.ts 按功能并入）
// 输入路径/URL/视频 ID，或拖入、选取本地音视频文件后打开对应页签。
import {Dialog, showMessage} from "siyuan";
import {openMediaTab} from "../tabs/media-tab";
import {parseMediaSwitcherInput, type MediaSwitcherTarget} from "../utils/media-switcher";

const RECENT_KEY = "syfe-media-switcher-recent-v1";
const RECENT_MAX = 8;

export interface MediaSwitcherPlugin {
    openMediaTab?: (path: string) => void;
    openWebBrowser?: (url?: string) => void;
}

function escapeHTML(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function loadRecent(): MediaSwitcherTarget[] {
    try {
        const raw = localStorage.getItem(RECENT_KEY);
        if (!raw) return [];
        const parsed = JSON.parse(raw);
        if (!Array.isArray(parsed)) return [];
        return parsed.filter((item: any) => item && typeof item.target === "string" && typeof item.kind === "string").slice(0, RECENT_MAX);
    } catch {
        return [];
    }
}

function saveRecent(list: MediaSwitcherTarget[]): void {
    try {
        localStorage.setItem(RECENT_KEY, JSON.stringify(list.slice(0, RECENT_MAX)));
    } catch {
        // 忽略存储失败
    }
}

function rememberRecent(target: MediaSwitcherTarget): void {
    const list = loadRecent().filter(item => item.target !== target.target || item.kind !== target.kind);
    list.unshift(target);
    saveRecent(list);
}

function filePathOf(file: File): string {
    const anyFile = file as any;
    if (typeof anyFile?.path === "string" && anyFile.path) return anyFile.path;
    // Electron 新版可能只暴露 webUtils.getPathForFile；宿主未注入时退回文件名
    try {
        const req = (window as any).require;
        const webUtils = req?.("electron")?.webUtils;
        if (webUtils?.getPathForFile) {
            const p = webUtils.getPathForFile(file);
            if (p) return p;
        }
    } catch {
        // 忽略
    }
    return "";
}

/** 执行已解析的媒体切换目标，返回是否成功。 */
export function openMediaSwitcherTarget(plugin: MediaSwitcherPlugin, target: MediaSwitcherTarget): boolean {
    if (target.kind === "web") {
        if (typeof plugin.openWebBrowser === "function") {
            plugin.openWebBrowser(target.target);
        } else {
            window.open(target.target, "_blank");
        }
        return true;
    }
    if (target.kind === "local" && target.label === "本地文件") {
        showMessage("不是音视频文件，无法用媒体播放器打开", 3000, "error");
        return false;
    }
    if (typeof plugin.openMediaTab === "function") {
        plugin.openMediaTab(target.target);
    } else {
        openMediaTab(plugin as any, target.target);
    }
    return true;
}

export function openMediaSwitcherDialog(plugin: MediaSwitcherPlugin): Dialog {
    const dialog = new Dialog({
        title: "媒体切换器",
        content: `<div class="b3-dialog__content syfe-media-switcher">
            <div class="syfe-media-switcher__hint">输入媒体路径、URL、视频 ID（YouTube / BV / av），或把本地音视频文件拖到下面；回车直接打开。</div>
            <div class="syfe-media-switcher__drop" id="syfe-media-switcher-drop">
                <input class="b3-text-field fn__flex-1 syfe-media-switcher__input" id="syfe-media-switcher-input"
                    type="text" placeholder="例：/data/assets/a.mp4、E:\\video\\a.mkv、https://example.com/a.mp3、BV1xx411c7mD" spellcheck="false">
                <button type="button" class="b3-button b3-button--outline" id="syfe-media-switcher-pick">选择文件…</button>
                <input type="file" accept="audio/*,video/*,.mkv,.flv,.wmv,.avi,.m4v,.ts" id="syfe-media-switcher-file" style="display:none">
            </div>
            <div class="syfe-media-switcher__detect" id="syfe-media-switcher-detect"></div>
            <div class="syfe-media-switcher__recent" id="syfe-media-switcher-recent"></div>
            <div class="syfe-media-switcher__actions">
                <button type="button" class="b3-button b3-button--cancel" id="syfe-media-switcher-cancel">取消</button>
                <button type="button" class="b3-button b3-button--outline" id="syfe-media-switcher-open">打开</button>
            </div>
        </div>`,
        width: "620px",
        height: "440px",
    });
    const root = dialog.element;
    const input = root.querySelector("#syfe-media-switcher-input") as HTMLInputElement;
    const drop = root.querySelector("#syfe-media-switcher-drop") as HTMLElement;
    const detectEl = root.querySelector("#syfe-media-switcher-detect") as HTMLElement;
    const recentEl = root.querySelector("#syfe-media-switcher-recent") as HTMLElement;
    const pickBtn = root.querySelector("#syfe-media-switcher-pick") as HTMLButtonElement;
    const fileInput = root.querySelector("#syfe-media-switcher-file") as HTMLInputElement;
    const openBtn = root.querySelector("#syfe-media-switcher-open") as HTMLButtonElement;
    const cancelBtn = root.querySelector("#syfe-media-switcher-cancel") as HTMLButtonElement;

    const renderDetect = () => {
        const raw = input.value.trim();
        if (!raw) {
            detectEl.textContent = "等待输入…";
            detectEl.className = "syfe-media-switcher__detect";
            openBtn.disabled = true;
            return;
        }
        const parsed = parseMediaSwitcherInput(raw);
        if (!parsed) {
            detectEl.textContent = "无法识别：请输入本地音视频路径、直链音视频 URL、YouTube/哔哩哔哩链接或视频 ID";
            detectEl.className = "syfe-media-switcher__detect is-error";
            openBtn.disabled = true;
            return;
        }
        detectEl.textContent = `识别为：${parsed.label} · ${parsed.target}`;
        detectEl.className = "syfe-media-switcher__detect is-ok";
        openBtn.disabled = false;
    };

    const submit = (rawValue?: string) => {
        const raw = (rawValue ?? input.value).trim();
        if (!raw) return;
        const parsed = parseMediaSwitcherInput(raw);
        if (!parsed) {
            showMessage("无法识别的媒体地址或路径", 3000, "error");
            return;
        }
        if (!openMediaSwitcherTarget(plugin, parsed)) return;
        rememberRecent(parsed);
        dialog.destroy();
    };

    const renderRecent = () => {
        const list = loadRecent();
        if (!list.length) {
            recentEl.innerHTML = `<div class="syfe-media-switcher__recent-title">最近打开</div><div class="syfe-media-switcher__empty">暂无记录</div>`;
            return;
        }
        recentEl.innerHTML = `<div class="syfe-media-switcher__recent-title">最近打开</div>${list.map((item, i) => `
            <button type="button" class="syfe-media-switcher__recent-item" data-index="${i}" title="${escapeHTML(item.target)}">
                <span class="syfe-media-switcher__recent-kind">${escapeHTML(item.label)}</span>
                <span class="syfe-media-switcher__recent-target">${escapeHTML(item.target)}</span>
            </button>`).join("")}`;
        recentEl.querySelectorAll<HTMLElement>(".syfe-media-switcher__recent-item").forEach(btn => {
            btn.addEventListener("click", () => {
                const item = list[Number(btn.dataset.index)];
                if (!item) return;
                if (openMediaSwitcherTarget(plugin, item)) dialog.destroy();
            });
        });
    };

    input.addEventListener("input", renderDetect);
    input.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            e.stopPropagation();
            if (!openBtn.disabled) submit();
        } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            dialog.destroy();
        }
    });
    openBtn.addEventListener("click", () => submit());
    cancelBtn.addEventListener("click", () => dialog.destroy());
    pickBtn.addEventListener("click", () => fileInput.click());
    fileInput.addEventListener("change", () => {
        const file = fileInput.files?.[0];
        if (!file) return;
        const p = filePathOf(file);
        if (!p) {
            showMessage(`无法获取文件路径：${file.name}（可直接把完整路径粘贴到输入框）`, 4000, "error");
            return;
        }
        input.value = p;
        renderDetect();
        submit(p);
    });

    // 拖入本地音视频文件：优先取 Electron 文件路径，没有路径时提示粘贴路径
    for (const evt of ["dragenter", "dragover"]) {
        drop.addEventListener(evt, (e: Event) => {
            e.preventDefault();
            drop.classList.add("is-dragging");
        });
    }
    drop.addEventListener("dragleave", () => drop.classList.remove("is-dragging"));
    drop.addEventListener("drop", (e: DragEvent) => {
        e.preventDefault();
        drop.classList.remove("is-dragging");
        const file = e.dataTransfer?.files?.[0];
        if (!file) return;
        const p = filePathOf(file);
        if (!p) {
            input.value = file.name;
            renderDetect();
            showMessage(`拖入文件仅取得文件名：${file.name}，请改用「选择文件」或粘贴完整路径`, 4000, "info");
            return;
        }
        input.value = p;
        renderDetect();
        submit(p);
    });

    renderDetect();
    renderRecent();
    setTimeout(() => {
        try {
            input.focus();
            input.select();
        } catch {
            // 忽略
        }
    }, 50);
    return dialog;
}