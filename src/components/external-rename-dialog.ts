// 外部重命名处理对话框：设置监听/离线识别/自动更新链接/轮询间隔与判定延迟，
// 展示最近识别到的外部重命名事件，并提供立即扫描、重置 inode 快照、清空记录。
import {Dialog, showMessage} from "siyuan";
import type {ExternalRenameController, ExternalRenameEvent} from "../utils/external-rename";

function esc(s: any): string {
    return String(s ?? "").replace(/[&<>"']/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[ch] as string));
}

function fmtTime(ms: number): string {
    if (!ms) return "—";
    try {
        return new Date(ms).toLocaleString("zh-CN", {hour12: false});
    } catch {
        return "—";
    }
}

function statusText(ev: ExternalRenameEvent): string {
    if (ev.status === "updated") return `已更新 ${ev.files} 篇笔记 / ${ev.links} 处链接`;
    if (ev.status === "no-links") return "未发现需要更新的链接";
    if (ev.status === "skipped") return "已识别（未开启自动更新链接）";
    return `失败${ev.message ? `：${ev.message}` : ""}`;
}

export function openExternalRenameDialog(plugin: any): Dialog | null {
    const ctrl: ExternalRenameController | null = plugin?.externalRename || null;
    if (!ctrl) {
        showMessage("外部重命名监听仅在桌面端可用", 3500, "info");
        return null;
    }
    const initial = ctrl.getStatus();
    const s = initial.settings;

    const dialog = new Dialog({
        title: "外部重命名处理",
        width: "780px",
        height: "640px",
        content: `<div class="b3-dialog__content syfe-extrn">
            <div class="syfe-extrn__hint">监听思源之外发生的文件改名 / 移动（使用文件 inode + 创建时间识别），识别后自动更新双链与 Markdown 链接，改写前保存本地版本。关闭思源期间发生的重命名会在下次启动时识别。仅桌面端生效。</div>
            <div class="syfe-extrn__grid">
                <label class="syfe-extrn__check"><input type="checkbox" data-set="enabled" ${s.enabled ? "checked" : ""}/> 启用外部重命名监听</label>
                <label class="syfe-extrn__check"><input type="checkbox" data-set="detectOffline" ${s.detectOffline ? "checked" : ""}/> 识别关闭期间的重命名</label>
                <label class="syfe-extrn__check"><input type="checkbox" data-set="autoUpdateLinks" ${s.autoUpdateLinks ? "checked" : ""}/> 自动更新双链 / Markdown 链接</label>
                <label class="syfe-extrn__field"><span>轮询间隔（毫秒，0 关闭）</span><input class="b3-text-field" type="number" min="0" max="600000" step="100" data-set="pollIntervalMs" value="${s.pollIntervalMs}"/></label>
                <label class="syfe-extrn__field"><span>删除 / 重命名判定延迟（毫秒）</span><input class="b3-text-field" type="number" min="0" max="60000" step="50" data-set="deleteTimeoutMs" value="${s.deleteTimeoutMs}"/></label>
            </div>
            <div class="syfe-extrn__bar">
                <button class="b3-button" data-act="save">保存设置</button>
                <button class="b3-button b3-button--outline" data-act="scan">立即扫描</button>
                <button class="b3-button b3-button--outline" data-act="reset">重置 inode 快照</button>
                <button class="b3-button b3-button--outline" data-act="clear">清空记录</button>
                <span class="syfe-extrn__status" data-role="status"></span>
            </div>
            <div class="syfe-extrn__meta" data-role="meta"></div>
            <div class="syfe-extrn__list" data-role="list"></div>
        </div>`,
    });
    const root = dialog.element;
    const q = <T extends HTMLElement>(sel: string): T => root.querySelector(sel) as T;
    const statusEl = q<HTMLElement>('[data-role="status"]');
    const metaEl = q<HTMLElement>('[data-role="meta"]');
    const listEl = q<HTMLElement>('[data-role="list"]');

    const render = (): void => {
        const st = ctrl.getStatus();
        metaEl.textContent = `已跟踪 ${st.tracked} 个文件 · 文件监听 ${st.watcherActive ? "运行中" : "未运行"} · 轮询 ${st.pollingActive ? "运行中" : "关闭"} · 最近扫描 ${fmtTime(st.lastScanAt)}${st.message ? ` · ${st.message}` : ""}`;
        if (!st.events.length) {
            listEl.innerHTML = `<div class="syfe-extrn__empty">还没有识别到外部重命名事件。可以在思源外重命名一个 Markdown 文件或附件试试。</div>`;
            return;
        }
        listEl.innerHTML = st.events.map(ev => `<div class="syfe-extrn__item syfe-extrn__item--${esc(ev.status)}">
            <div class="syfe-extrn__item-head">
                <span class="syfe-extrn__tag">${ev.kind === "offline" ? "离线" : "实时"}</span>
                <span class="syfe-extrn__time">${esc(fmtTime(ev.at))}</span>
                <span class="syfe-extrn__result">${esc(statusText(ev))}</span>
            </div>
            <div class="syfe-extrn__paths"><span title="${esc(ev.oldPath)}">${esc(ev.oldPath)}</span> <b>→</b> <span title="${esc(ev.newPath)}">${esc(ev.newPath)}</span></div>
        </div>`).join("");
    };

    const flash = (text: string, isError = false): void => {
        statusEl.textContent = text;
        statusEl.classList.toggle("is-error", isError);
    };

    root.querySelectorAll<HTMLInputElement>('[data-set]').forEach(el => {
        el.addEventListener("change", () => {
            if (el.type === "checkbox") return;
            const key = el.dataset.set!;
            const raw = Number(el.value);
            if (!Number.isFinite(raw)) return;
            const min = key === "pollIntervalMs" ? 0 : 0;
            const max = key === "pollIntervalMs" ? 600000 : 60000;
            el.value = String(Math.max(min, Math.min(max, Math.round(raw))));
        });
    });

    q<HTMLButtonElement>('[data-act="save"]').addEventListener("click", async () => {
        const read = (key: string): HTMLInputElement => q<HTMLInputElement>(`[data-set="${key}"]`);
        const patch = {
            enabled: read("enabled").checked,
            detectOffline: read("detectOffline").checked,
            autoUpdateLinks: read("autoUpdateLinks").checked,
            pollIntervalMs: Number(read("pollIntervalMs").value),
            deleteTimeoutMs: Number(read("deleteTimeoutMs").value),
        };
        try {
            const saved = await ctrl.updateSettings(patch);
            read("pollIntervalMs").value = String(saved.pollIntervalMs);
            read("deleteTimeoutMs").value = String(saved.deleteTimeoutMs);
            flash("设置已保存并立即生效");
            render();
        } catch (e: any) {
            flash(`保存失败：${e?.message || e}`, true);
        }
    });

    q<HTMLButtonElement>('[data-act="scan"]').addEventListener("click", async () => {
        flash("正在扫描…");
        try {
            const res = await ctrl.scanNow("manual");
            flash(res.renames.length ? `扫描完成：识别到 ${res.renames.length} 项重命名` : `扫描完成：已跟踪 ${res.tracked} 个文件，无重命名`);
        } catch (e: any) {
            flash(`扫描失败：${e?.message || e}`, true);
        }
        render();
    });

    q<HTMLButtonElement>('[data-act="reset"]').addEventListener("click", async () => {
        if (!window.confirm("重置 inode 快照后，已改名但尚未识别的旧文件将无法再与当前文件配对（不会修改任何笔记内容）。继续？")) return;
        try {
            const res = await ctrl.resetSnapshot();
            flash(`已重置快照：跟踪 ${res.tracked} 个文件`);
        } catch (e: any) {
            flash(`重置失败：${e?.message || e}`, true);
        }
        render();
    });

    q<HTMLButtonElement>('[data-act="clear"]').addEventListener("click", async () => {
        try {
            await ctrl.clearEvents();
            flash("已清空重命名记录");
        } catch (e: any) {
            flash(`清空失败：${e?.message || e}`, true);
        }
        render();
    });

    render();
    return dialog;
}