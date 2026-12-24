// Dropbox 同步任务管理（sync-engine 的 Dropbox 后端 UI）。
// 支持直接粘贴 Access Token，或 Access + Refresh Token + App Key/Secret 自动续期。
import {Dialog, showMessage} from "siyuan";
import {
    DropboxSyncTask,
    parseDropboxSyncTasks,
    previewDropboxSyncTask,
    runDropboxSyncTask,
    saveDropboxSyncTasks,
    startDropboxAutoSync,
} from "../api/dropbox-sync";
import {isMobileFrontend} from "../utils/platform";
import {DEFAULT_SYNC_EXCLUDE_RULES} from "../utils/sync-defaults";
import {validateSyncRuleText} from "../utils/sync-path-filter";
import {
    collectSyncEngineExtrasFields,
    fillSyncEngineExtrasFields,
    renderSyncEngineExtrasFields,
    validateSyncEngineExtrasFields,
} from "./sync-engine-extras-ui";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function newTaskId(): string {
    return "db" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function openDropboxSyncDialog(plugin: any): void {
    let tasks: DropboxSyncTask[] = parseDropboxSyncTasks(plugin.config?.dropboxSyncTasks);
    let currentId = tasks[0]?.id || "";
    let syncing = false;

    const dialog = new Dialog({
        title: "Dropbox 同步",
        width: "780px",
        height: "760px",
        content: `
            <div class="b3-dialog__content syfe-lansync syfe-dropbox-dialog">
                <div class="syfe-lansync__layout">
                    <div class="syfe-lansync__side">
                        <div class="syfe-lansync__tasks" id="syfe-db-tasks"></div>
                        <div class="syfe-lansync__side-actions">
                            <button class="b3-button b3-button--text" id="syfe-db-new">新建任务</button>
                            <button class="b3-button b3-button--text" id="syfe-db-del">删除任务</button>
                        </div>
                    </div>
                    <div class="syfe-lansync__main">
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>名称</span><input class="b3-text-field" id="syfe-db-name" /></div>
                            <div class="syfe-gitrepo__field"><span>本端目录</span><input class="b3-text-field" id="syfe-db-root" placeholder="/data/笔记、E:\\Notes 或 shared://Download/SiYuan" /></div>
                            <div class="syfe-gitrepo__field"><span>远端目录</span><input class="b3-text-field" id="syfe-db-remote" placeholder="/notes（Dropbox 内路径，空 = 根目录）" /></div>
                            <div class="syfe-gitrepo__field"><span>Access Token</span><input class="b3-text-field" id="syfe-db-token" type="password" autocomplete="off" placeholder="Dropbox App Console 生成的短期令牌" /></div>
                            <div class="syfe-gitrepo__field"><span>Refresh Token</span><input class="b3-text-field" id="syfe-db-refresh" type="password" autocomplete="off" placeholder="可选；与 App Key/Secret 一起自动续期" /></div>
                            <div class="syfe-gitrepo__field"><span>App Key</span><input class="b3-text-field" id="syfe-db-key" autocomplete="off" /></div>
                            <div class="syfe-gitrepo__field"><span>App Secret</span><input class="b3-text-field" id="syfe-db-secret" type="password" autocomplete="new-password" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>方向</span>
                                <select class="b3-select" id="syfe-db-dir">
                                    <option value="both">双向</option>
                                    <option value="push">仅推送</option>
                                    <option value="pull">仅拉取</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field"><span>自动同步</span><input class="b3-text-field" id="syfe-db-auto" type="number" min="0" step="1" placeholder="0 = 关闭；单位分钟" /></div>
                        </div>
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>白名单</span><textarea class="b3-text-field" id="syfe-db-include" rows="2" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__field"><span>黑名单</span><textarea class="b3-text-field" id="syfe-db-exclude" rows="2" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__hint">
                                白/黑名单支持路径前缀(如 Notes/子目录,大小写不敏感)或正则(/主体/标志,如 /\.tmp$/i,每行一条),匹配任务范围内的相对路径(目录分隔符用 /)。<br />
                                使用 Dropbox API：list_folder / download / upload / delete_v2；对象路径不区分大小写，
                                空目录不会同步。<br />
                                令牌与 App Secret 明文保存在插件配置里，建议使用仅允许目标目录的专用 App 和短期令牌；
                                复用同一套三方基线：绝不自动删除本地文件，冲突自动留副本，自动同步按分钟轮询。<br />
                                <b>桌面端</b>可用；长期使用建议填 Refresh Token + App Key/Secret，避免短期令牌过期。
                            </div>
                        </div>
                        ${renderSyncEngineExtrasFields({prefix: "syfe-db"})}
                        <div class="syfe-gitrepo__actions">
                            <button class="b3-button b3-button--text" id="syfe-db-save">保存任务</button>
                            <button class="b3-button b3-button--text" id="syfe-db-preview">预览差异</button>
                            <button class="b3-button b3-button--outline" id="syfe-db-run">立即同步</button>
                        </div>
                        <div class="syfe-gitrepo__status" id="syfe-db-status"></div>
                        <pre class="syfe-lansync__report" id="syfe-db-report"></pre>
                    </div>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const inputOf = (sel: string) => q(sel) as HTMLInputElement;
    const taOf = (sel: string) => q(sel) as HTMLTextAreaElement;
    const tasksEl = q("#syfe-db-tasks");
    const statusEl = q("#syfe-db-status");
    const reportEl = q("#syfe-db-report");

    const cur = (): DropboxSyncTask | undefined => tasks.find((t) => t.id === currentId);

    const renderTasks = (): void => {
        if (!tasks.length) {
            tasksEl.innerHTML = `<div class="syfe-lansync__empty">还没有任务</div>`;
            return;
        }
        tasksEl.innerHTML = tasks.map((t) => `
            <div class="syfe-lansync__task${t.id === currentId ? " syfe-lansync__task--on" : ""}" data-id="${esc(t.id)}">
                <span class="syfe-lansync__task-name">${esc(t.name || t.id)}</span>
                <span class="syfe-lansync__task-sub">${esc(t.rootPath || "/")}</span>
            </div>`).join("");
    };

    const fillEditor = (): void => {
        const t = cur();
        inputOf("#syfe-db-name").value = t?.name || "";
        inputOf("#syfe-db-root").value = t?.localRoot || "";
        inputOf("#syfe-db-remote").value = t?.rootPath || "";
        inputOf("#syfe-db-token").value = t?.accessToken || "";
        inputOf("#syfe-db-refresh").value = t?.refreshToken || "";
        inputOf("#syfe-db-key").value = t?.appKey || "";
        inputOf("#syfe-db-secret").value = t?.appSecret || "";
        (q("#syfe-db-dir") as HTMLSelectElement).value = t?.direction || "both";
        inputOf("#syfe-db-auto").value = t ? String(t.autoMinutes || 0) : "";
        taOf("#syfe-db-include").value = t?.includeRules || "";
        taOf("#syfe-db-exclude").value = t?.excludeRules || "";
        fillSyncEngineExtrasFields(dialog.element, {prefix: "syfe-db"}, t);
    };

    const setReport = (text: string): void => {
        reportEl.textContent = text;
    };

    const collectEditor = (): DropboxSyncTask => {
        const existing = cur();
        return {
            id: existing?.id || newTaskId(),
            name: inputOf("#syfe-db-name").value.trim() || "Dropbox 任务",
            localRoot: inputOf("#syfe-db-root").value.trim(),
            rootPath: inputOf("#syfe-db-remote").value.trim(),
            accessToken: inputOf("#syfe-db-token").value.trim(),
            refreshToken: inputOf("#syfe-db-refresh").value.trim() || undefined,
            appKey: inputOf("#syfe-db-key").value.trim() || undefined,
            appSecret: inputOf("#syfe-db-secret").value.trim() || undefined,
            apiBase: existing?.apiBase,
            contentBase: existing?.contentBase,
            tokenUrl: existing?.tokenUrl,
            direction: ((q("#syfe-db-dir") as HTMLSelectElement).value || "both") as DropboxSyncTask["direction"],
            includeRules: taOf("#syfe-db-include").value,
            excludeRules: taOf("#syfe-db-exclude").value,
            autoMinutes: Math.max(0, Math.floor(Number(inputOf("#syfe-db-auto").value) || 0)),
            ...collectSyncEngineExtrasFields(dialog.element, {prefix: "syfe-db"}),
            lastSyncTs: existing?.lastSyncTs,
        };
    };

    const saveCurrent = async (silent = false): Promise<DropboxSyncTask | null> => {
        const t = collectEditor();
        for (const [label, text] of [["白名单", t.includeRules], ["黑名单", t.excludeRules]] as Array<[string, string]>) {
            const bad = validateSyncRuleText(text).invalid[0];
            if (bad) {
                showMessage(`${label}规则无效: ${bad.raw}（${bad.reason}）`, 4000, "error");
                return null;
            }
        }
        const extrasError = validateSyncEngineExtrasFields(t);
        if (extrasError) {
            showMessage(extrasError, 4500, "error");
            return null;
        }
        if (!t.localRoot) {
            showMessage("请填写本端目录", 3000, "error");
            return null;
        }
        if (!t.accessToken && !t.refreshToken) {
            showMessage("请填写 Access Token，或 Refresh Token + App Key/Secret", 4000, "error");
            return null;
        }
        if (t.refreshToken && (!t.appKey || !t.appSecret)) {
            showMessage("使用 Refresh Token 时需要同时填写 App Key 与 App Secret", 4000, "error");
            return null;
        }
        const idx = tasks.findIndex((x) => x.id === t.id);
        if (idx >= 0) tasks[idx] = t; else tasks.push(t);
        currentId = t.id;
        await saveDropboxSyncTasks(plugin, tasks);
        startDropboxAutoSync(plugin);
        renderTasks();
        if (!silent) showMessage("任务已保存", 2000, "info");
        return t;
    };

    const withTask = (fn: (t: DropboxSyncTask) => Promise<void>): (() => void) => {
        return () => {
            if (syncing) return;
            if (isMobileFrontend()) {
                showMessage("Dropbox 同步暂只支持桌面端", 4000, "error");
                return;
            }
            void (async () => {
                syncing = true;
                try {
                    const t = await saveCurrent(true);
                    if (!t) return;
                    await fn(t);
                } catch (e) {
                    statusEl.textContent = "";
                    setReport(`失败: ${(e as Error)?.message || e}`);
                } finally {
                    syncing = false;
                }
            })();
        };
    };

    tasksEl.addEventListener("click", (e: MouseEvent) => {
        const el = (e.target as HTMLElement).closest("[data-id]") as HTMLElement | null;
        if (!el) return;
        currentId = el.dataset.id || "";
        renderTasks();
        fillEditor();
        setReport("");
        statusEl.textContent = "";
    });

    q("#syfe-db-new").addEventListener("click", () => {
        const t: DropboxSyncTask = {
            id: newTaskId(),
            name: "Dropbox 任务",
            localRoot: "",
            rootPath: "",
            accessToken: "",
            refreshToken: "",
            appKey: "",
            appSecret: "",
            direction: "both",
            includeRules: "",
            excludeRules: DEFAULT_SYNC_EXCLUDE_RULES,
        };
        tasks.push(t);
        currentId = t.id;
        renderTasks();
        fillEditor();
    });

    q("#syfe-db-del").addEventListener("click", () => {
        if (!cur()) return;
        tasks = tasks.filter((t) => t.id !== currentId);
        currentId = tasks[0]?.id || "";
        void saveDropboxSyncTasks(plugin, tasks);
        renderTasks();
        fillEditor();
        setReport("");
    });

    q("#syfe-db-save").addEventListener("click", () => void saveCurrent());

    q("#syfe-db-preview").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "比对中...";
        const report = await previewDropboxSyncTask(plugin, t, (msg) => (statusEl.textContent = msg));
        statusEl.textContent = "差异预览（未做任何修改）";
        setReport(formatReport(report));
    }));

    q("#syfe-db-run").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "同步中...";
        const report = await runDropboxSyncTask(plugin, t, false, (msg) => (statusEl.textContent = msg));
        t.lastSyncTs = Date.now();
        await saveDropboxSyncTasks(plugin, tasks);
        statusEl.textContent = `同步完成 ${new Date().toLocaleTimeString()}`;
        setReport(formatReport(report));
    }));

    function formatReport(report: {pushed: string[]; pulled: string[]; deletedRemote: string[]; remoteDeleted: string[]; conflicts: string[]; conflictCopies: string[]; skipped: string[]}): string {
        const lines: string[] = [];
        const push = (label: string, list: string[]) => {
            if (!list.length) return;
            lines.push(`${label}(${list.length}):`);
            for (const it of list.slice(0, 50)) lines.push("  " + it);
            if (list.length > 50) lines.push(`  … 共 ${list.length} 条`);
        };
        push("推送云端", report.pushed);
        push("拉取本地", report.pulled);
        push("已提交云端删除", report.deletedRemote);
        push("云端已删除（本地保留）", report.remoteDeleted);
        push("冲突已留副本", report.conflictCopies);
        push("冲突跳过", report.conflicts);
        push("其他跳过", report.skipped);
        if (!lines.length) lines.push("两侧已一致，无需同步");
        return lines.join("\n");
    }

    renderTasks();
    fillEditor();
}
