// 视图规则编辑(current-view 完整设置界面:规则 / 快速锁定 / 选项)。
import {Dialog, showMessage} from "siyuan";
import {
    addCurrentViewLock,
    formatCurrentViewRules,
    getCurrentViewLocks,
    getCurrentViewRules,
    getCurrentViewSettings,
    getLastCurrentViewPath,
    normalizeCurrentViewMode,
    parseCurrentViewRules,
    removeCurrentViewLock,
    saveCurrentViewRules,
    saveCurrentViewSettings,
    type CurrentViewMode,
    type ViewLock,
} from "../utils/current-view";
import {dirname} from "../utils/path";

function esc(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function modeLabel(mode: CurrentViewMode): string {
    return mode === "reading" ? "阅读" : mode === "source" ? "源码" : "实时预览";
}

function guessActiveMarkdownPath(): string {
    const last = getLastCurrentViewPath();
    if (last) return last;
    const candidates = Array.from(document.querySelectorAll<HTMLElement>(".syfe-md-tab[data-syfe-path]"));
    for (const el of candidates) {
        if (el.getClientRects().length > 0) return el.dataset.syfePath || "";
    }
    return candidates[0]?.dataset.syfePath || "";
}

export function openCurrentViewDialog(plugin: any): void {
    const cfg = getCurrentViewSettings();
    const dialog = new Dialog({
        title: "打开视图规则",
        content: `<div class="b3-dialog__content syfe-view-rules">
            <div class="syfe-orphan__hint">每行一条规则，格式为「模式 条件」。模式：live / source / reading（实时 / 源码 / 阅读）。条件支持：<code>/路径子串/</code>、<code>path:/路径/</code>、<code>re:正则</code>、<code>file:*.daily.md</code>（文件名 glob / <code>file:re:正则</code> / 文件名子串）、<code>folder:/目录/</code>、<code>tag:标签</code>、<code>fm:字段=值</code>；frontmatter 中写自定义键（默认 <code>current view: reading</code>）可直接指定。优先级：显式锁定 &gt; 自定义 frontmatter 键 &gt; 文件名 &gt; fm &gt; 路径 &gt; 标签 &gt; 目录；同类型内第一条命中生效。没有命中时继续使用全局「阅读模式」和「Markdown 默认模式」。</div>
            <div class="syfe-view-rules__section">
                <div class="syfe-view-rules__title">快速锁定（优先级最高）</div>
                <div class="syfe-view-rules__lockbar">
                    <input class="b3-text-field fn__flex-1" id="syfe-view-lock-path" placeholder="当前笔记或文件夹路径" value="${esc(guessActiveMarkdownPath())}" />
                    <select class="b3-select" id="syfe-view-lock-mode">
                        <option value="reading">阅读</option>
                        <option value="live">实时预览</option>
                        <option value="source">源码</option>
                    </select>
                </div>
                <div class="syfe-view-rules__actions">
                    <button class="b3-button b3-button--small" id="syfe-view-lock-file">锁定此文件</button>
                    <button class="b3-button b3-button--small" id="syfe-view-lock-dir">锁定所在文件夹</button>
                    <span class="syfe-orphan__status" id="syfe-view-lock-status"></span>
                </div>
                <div class="syfe-view-rules__locks" id="syfe-view-lock-list"></div>
            </div>
            <div class="syfe-view-rules__section">
                <div class="syfe-view-rules__title">规则</div>
                <textarea class="b3-text-field fn__block syfe-view-rules__text" id="syfe-view-rules-text" rows="8" spellcheck="false"></textarea>
            </div>
            <div class="syfe-view-rules__section syfe-view-rules__opts">
                <label>frontmatter 键 <input class="b3-text-field syfe-view-rules__key" id="syfe-view-fm-key" value="${esc(cfg.customFrontmatterKey)}" /></label>
                <label>frontmatter 变化
                    <select class="b3-select" id="syfe-view-reload">
                        <option value="off">不处理</option>
                        <option value="notify">仅提示</option>
                        <option value="auto">自动切换</option>
                    </select>
                </label>
                <label><input type="checkbox" id="syfe-view-icons" ${cfg.showExplorerIcons ? "checked" : ""} /> 文件树显示锁图标</label>
                <label><input type="checkbox" id="syfe-view-notify" ${cfg.showLockNotifications ? "checked" : ""} /> 操作时弹出提示</label>
                <label><input type="checkbox" id="syfe-view-ignore-open" ${cfg.ignoreAlreadyOpen ? "checked" : ""} /> 同名笔记已打开时跳过规则</label>
                <label><input type="checkbox" id="syfe-view-ignore-force" ${cfg.ignoreForceViewAll ? "checked" : ""} /> 无规则时保持当前模式（不强制默认）</label>
                <label>阅读图标 <input class="b3-text-field syfe-view-rules__icon" id="syfe-view-icon-reading" value="${esc(cfg.iconReading)}" /></label>
                <label>实时图标 <input class="b3-text-field syfe-view-rules__icon" id="syfe-view-icon-live" value="${esc(cfg.iconLive)}" /></label>
                <label>源码图标 <input class="b3-text-field syfe-view-rules__icon" id="syfe-view-icon-source" value="${esc(cfg.iconSource)}" /></label>
            </div>
            <div class="syfe-orphan__status" id="syfe-view-rules-status"></div>
            <div class="syfe-view-rules__actions">
                <button class="b3-button" id="syfe-view-rules-save">保存规则与设置</button>
                <button class="b3-button b3-button--cancel" id="syfe-view-rules-close">关闭</button>
            </div>
        </div>`,
        width: "700px",
        height: "620px",
    });
    const textEl = dialog.element.querySelector("#syfe-view-rules-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-view-rules-status") as HTMLElement;
    const lockPathEl = dialog.element.querySelector("#syfe-view-lock-path") as HTMLInputElement;
    const lockModeEl = dialog.element.querySelector("#syfe-view-lock-mode") as HTMLSelectElement;
    const lockListEl = dialog.element.querySelector("#syfe-view-lock-list") as HTMLElement;
    const lockStatusEl = dialog.element.querySelector("#syfe-view-lock-status") as HTMLElement;
    const fmKeyEl = dialog.element.querySelector("#syfe-view-fm-key") as HTMLInputElement;
    const reloadEl = dialog.element.querySelector("#syfe-view-reload") as HTMLSelectElement;
    const iconsEl = dialog.element.querySelector("#syfe-view-icons") as HTMLInputElement;
    const notifyEl = dialog.element.querySelector("#syfe-view-notify") as HTMLInputElement;
    const ignoreOpenEl = dialog.element.querySelector("#syfe-view-ignore-open") as HTMLInputElement;
    const ignoreForceEl = dialog.element.querySelector("#syfe-view-ignore-force") as HTMLInputElement;
    const iconReadingEl = dialog.element.querySelector("#syfe-view-icon-reading") as HTMLInputElement;
    const iconLiveEl = dialog.element.querySelector("#syfe-view-icon-live") as HTMLInputElement;
    const iconSourceEl = dialog.element.querySelector("#syfe-view-icon-source") as HTMLInputElement;
    reloadEl.value = cfg.frontmatterChangeReload;
    textEl.value = formatCurrentViewRules(getCurrentViewRules());
    textEl.placeholder = "reading /data/归档/\nsource re:\\.tpl\\.md$\nlive folder:/日记/\nreading tag:已归档\nsource fm:status=draft\nreading file:*.daily.md";

    let lockList: ViewLock[] = getCurrentViewLocks();
    const renderLocks = () => {
        lockListEl.innerHTML = "";
        if (!lockList.length) {
            lockListEl.innerHTML = `<div class="syfe-view-rules__empty">还没有锁定项。打开一篇笔记后点「锁定此文件 / 锁定所在文件夹」即可固定打开模式。</div>`;
            return;
        }
        lockList.forEach((lock, idx) => {
            const row = document.createElement("div");
            row.className = "syfe-view-rules__lockrow";
            row.innerHTML = `<span class="syfe-view-rules__locktag">${lock.folder ? "文件夹" : "文件"}</span>
                <span class="syfe-view-rules__lockpath" title="${esc(lock.path)}">${esc(lock.path)}</span>
                <span class="syfe-view-rules__lockmode">${modeLabel(lock.mode)}</span>
                <button class="b3-button b3-button--small b3-button--cancel" type="button">解除</button>`;
            row.querySelector("button")!.addEventListener("click", async () => {
                try {
                    lockList = await removeCurrentViewLock(plugin, idx);
                    renderLocks();
                    lockStatusEl.textContent = "已解除锁定";
                } catch (e) {
                    lockStatusEl.textContent = `解除失败：${(e as Error)?.message || e}`;
                }
            });
            lockListEl.appendChild(row);
        });
    };
    renderLocks();

    const addLock = async (folder: boolean) => {
        let target = lockPathEl.value.trim();
        if (!target) {
            lockStatusEl.textContent = "请先填写文件或文件夹路径";
            return;
        }
        if (folder) {
            const parent = dirname(target.replace(/\\/g, "/"));
            if (!parent || parent === "." || parent === "/") {
                lockStatusEl.textContent = "该路径没有可锁定的上级文件夹";
                return;
            }
            target = parent;
        }
        const mode = normalizeCurrentViewMode(lockModeEl.value);
        if (!mode) {
            lockStatusEl.textContent = "未知视图模式";
            return;
        }
        try {
            lockList = await addCurrentViewLock(plugin, target, mode, folder);
            renderLocks();
            lockStatusEl.textContent = `已锁定${folder ? "文件夹" : "文件"}：${target} → ${modeLabel(mode)}，重新打开或保存后生效`;
            if (getCurrentViewSettings().showLockNotifications) {
                showMessage(`已锁定${folder ? "文件夹" : "文件"}视图：${modeLabel(mode)}`, 2500, "info");
            }
        } catch (e) {
            lockStatusEl.textContent = `锁定失败：${(e as Error)?.message || e}`;
        }
    };
    (dialog.element.querySelector("#syfe-view-lock-file") as HTMLButtonElement).addEventListener("click", () => void addLock(false));
    (dialog.element.querySelector("#syfe-view-lock-dir") as HTMLButtonElement).addEventListener("click", () => void addLock(true));

    (dialog.element.querySelector("#syfe-view-rules-save") as HTMLButtonElement).addEventListener("click", async () => {
        const parsed = parseCurrentViewRules(textEl.value);
        if (parsed.errors.length) {
            statusEl.textContent = parsed.errors.join("；");
            return;
        }
        try {
            await saveCurrentViewRules(plugin, parsed.rules);
            await saveCurrentViewSettings(plugin, {
                customFrontmatterKey: fmKeyEl.value.trim() || "current view",
                frontmatterChangeReload: reloadEl.value === "auto" || reloadEl.value === "off" ? reloadEl.value : "notify",
                showExplorerIcons: iconsEl.checked,
                showLockNotifications: notifyEl.checked,
                ignoreAlreadyOpen: ignoreOpenEl.checked,
                ignoreForceViewAll: ignoreForceEl.checked,
                iconReading: iconReadingEl.value.trim() || cfg.iconReading,
                iconLive: iconLiveEl.value.trim() || cfg.iconLive,
                iconSource: iconSourceEl.value.trim() || cfg.iconSource,
            });
            statusEl.textContent = `已保存 ${parsed.rules.length} 条规则、${getCurrentViewLocks().length} 个锁定项；重新打开或保存后生效`;
            showMessage("打开视图规则已保存", 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
        }
    });
    (dialog.element.querySelector("#syfe-view-rules-close") as HTMLButtonElement).addEventListener("click", () => dialog.destroy());
    textEl.focus();
}