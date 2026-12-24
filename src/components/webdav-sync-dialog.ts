// WebDAV 同步任务管理（sync-engine 的 WebDAV 后端 UI）。
// 任务 = 本端目录 + WebDAV 根 URL + Basic 认证 + 方向 + 白/黑名单正则。
// 比对/同步复用 api/webdav-sync.ts 的 RemoteFs 与 LAN 三方引擎。
import {Dialog, showMessage} from "siyuan";
import {
    WebdavSyncTask,
    parseWebdavSyncTasks,
    previewWebdavSyncTask,
    runWebdavSyncTask,
    saveWebdavSyncTasks,
    startWebdavAutoSync,
} from "../api/webdav-sync";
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
    return "wd" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function openWebdavSyncDialog(plugin: any): void {
    let tasks: WebdavSyncTask[] = parseWebdavSyncTasks(plugin.config?.webdavSyncTasks);
    let currentId = tasks[0]?.id || "";
    let syncing = false;

    const dialog = new Dialog({
        title: "WebDAV 同步",
        width: "760px",
        height: "700px",
        content: `
            <div class="b3-dialog__content syfe-lansync">
                <div class="syfe-lansync__layout">
                    <div class="syfe-lansync__side">
                        <div class="syfe-lansync__tasks" id="syfe-wd-tasks"></div>
                        <div class="syfe-lansync__side-actions">
                            <button class="b3-button b3-button--text" id="syfe-wd-new">新建任务</button>
                            <button class="b3-button b3-button--text" id="syfe-wd-del">删除任务</button>
                        </div>
                    </div>
                    <div class="syfe-lansync__main">
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>名称</span><input class="b3-text-field" id="syfe-wd-name" /></div>
                            <div class="syfe-gitrepo__field"><span>本端目录</span><input class="b3-text-field" id="syfe-wd-root" placeholder="/data/笔记、E:\\Notes 或 shared://Download/SiYuan" /></div>
                            <div class="syfe-gitrepo__field"><span>WebDAV 地址</span><input class="b3-text-field" id="syfe-wd-url" placeholder="https://example.com/remote.php/dav/files/me/notes/" /></div>
                            <div class="syfe-gitrepo__field"><span>用户名</span><input class="b3-text-field" id="syfe-wd-user" autocomplete="username" /></div>
                            <div class="syfe-gitrepo__field"><span>密码</span><input class="b3-text-field" id="syfe-wd-pass" type="password" autocomplete="current-password" placeholder="Basic 认证密码/应用密码" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>方向</span>
                                <select class="b3-select" id="syfe-wd-dir">
                                    <option value="both">双向</option>
                                    <option value="push">仅推送</option>
                                    <option value="pull">仅拉取</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>自动同步</span>
                                <input class="b3-text-field" id="syfe-wd-auto" type="number" min="0" step="1" placeholder="0 = 关闭；单位分钟" />
                            </div>
                        </div>
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>白名单</span><textarea class="b3-text-field" id="syfe-wd-include" rows="3" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__field"><span>黑名单</span><textarea class="b3-text-field" id="syfe-wd-exclude" rows="3" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__hint">
                                白/黑名单支持路径前缀(如 Notes/子目录,大小写不敏感)或正则(/主体/标志,如 /\.tmp$/i,每行一条),匹配任务范围内的相对路径(目录分隔符用 /)。<br />
                                只使用标准 WebDAV：PROPFIND / GET / PUT / MKCOL / DELETE，Basic 认证；
                                密码明文保存在插件配置里，建议使用应用专用密码。<br />
                                复用局域网/OneDrive 同一套三方基线：绝不自动删除本地文件，冲突自动留副本；
                                自动同步按分钟轮询（0 = 关闭；插件启动 20 秒后开始检查）。<br />
                                <b>桌面端</b>可直接使用；移动端需要内核支持非 GET/PUT 代理，暂不开放。
                            </div>
                        </div>
                        ${renderSyncEngineExtrasFields({prefix: "syfe-wd"})}
                        <div class="syfe-gitrepo__actions">
                            <button class="b3-button b3-button--text" id="syfe-wd-save">保存任务</button>
                            <button class="b3-button b3-button--text" id="syfe-wd-preview">预览差异</button>
                            <button class="b3-button b3-button--outline" id="syfe-wd-run">立即同步</button>
                        </div>
                        <div class="syfe-gitrepo__status" id="syfe-wd-status"></div>
                        <pre class="syfe-lansync__report" id="syfe-wd-report"></pre>
                    </div>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const inputOf = (sel: string) => q(sel) as HTMLInputElement;
    const taOf = (sel: string) => q(sel) as HTMLTextAreaElement;
    const tasksEl = q("#syfe-wd-tasks");
    const statusEl = q("#syfe-wd-status");
    const reportEl = q("#syfe-wd-report");

    const cur = (): WebdavSyncTask | undefined => tasks.find((t) => t.id === currentId);

    const renderTasks = (): void => {
        if (!tasks.length) {
            tasksEl.innerHTML = `<div class="syfe-lansync__empty">还没有任务</div>`;
            return;
        }
        tasksEl.innerHTML = tasks.map((t) => `
            <div class="syfe-lansync__task${t.id === currentId ? " syfe-lansync__task--on" : ""}" data-id="${esc(t.id)}">
                <span class="syfe-lansync__task-name">${esc(t.name || t.id)}</span>
                <span class="syfe-lansync__task-sub">${esc(t.remoteUrl || t.localRoot)}</span>
            </div>`).join("");
    };

    const fillEditor = (): void => {
        const t = cur();
        inputOf("#syfe-wd-name").value = t?.name || "";
        inputOf("#syfe-wd-root").value = t?.localRoot || "";
        inputOf("#syfe-wd-url").value = t?.remoteUrl || "";
        inputOf("#syfe-wd-user").value = t?.username || "";
        inputOf("#syfe-wd-pass").value = t?.password || "";
        (q("#syfe-wd-dir") as HTMLSelectElement).value = t?.direction || "both";
        inputOf("#syfe-wd-auto").value = t ? String(t.autoMinutes || 0) : "";
        taOf("#syfe-wd-include").value = t?.includeRules || "";
        taOf("#syfe-wd-exclude").value = t?.excludeRules || "";
        fillSyncEngineExtrasFields(dialog.element, {prefix: "syfe-wd"}, t);
    };

    const setReport = (text: string): void => {
        reportEl.textContent = text;
    };

    const collectEditor = (): WebdavSyncTask => {
        const existing = cur();
        return {
            id: existing?.id || newTaskId(),
            name: inputOf("#syfe-wd-name").value.trim() || "WebDAV 任务",
            localRoot: inputOf("#syfe-wd-root").value.trim(),
            remoteUrl: inputOf("#syfe-wd-url").value.trim(),
            username: inputOf("#syfe-wd-user").value.trim(),
            password: inputOf("#syfe-wd-pass").value,
            direction: ((q("#syfe-wd-dir") as HTMLSelectElement).value || "both") as WebdavSyncTask["direction"],
            includeRules: taOf("#syfe-wd-include").value,
            excludeRules: taOf("#syfe-wd-exclude").value,
            autoMinutes: Math.max(0, Math.floor(Number(inputOf("#syfe-wd-auto").value) || 0)),
            ...collectSyncEngineExtrasFields(dialog.element, {prefix: "syfe-wd"}),
            lastSyncTs: existing?.lastSyncTs,
        };
    };

    const saveCurrent = async (silent = false): Promise<WebdavSyncTask | null> => {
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
        if (!t.localRoot || !t.remoteUrl) {
            showMessage("请填写本端目录与 WebDAV 地址", 3000, "error");
            return null;
        }
        if (!/^https?:\/\//i.test(t.remoteUrl)) {
            showMessage("WebDAV 地址必须以 http:// 或 https:// 开头", 4000, "error");
            return null;
        }
        const idx = tasks.findIndex((x) => x.id === t.id);
        if (idx >= 0) tasks[idx] = t; else tasks.push(t);
        currentId = t.id;
        await saveWebdavSyncTasks(plugin, tasks);
        startWebdavAutoSync(plugin);
        renderTasks();
        if (!silent) showMessage("任务已保存", 2000, "info");
        return t;
    };

    const withTask = (fn: (t: WebdavSyncTask) => Promise<void>): (() => void) => {
        return () => {
            if (syncing) return;
            if (isMobileFrontend()) {
                showMessage("WebDAV 同步暂只支持桌面端", 4000, "error");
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

    q("#syfe-wd-new").addEventListener("click", () => {
        const t: WebdavSyncTask = {
            id: newTaskId(),
            name: "WebDAV 任务",
            localRoot: "",
            remoteUrl: "",
            username: "",
            password: "",
            direction: "both",
            includeRules: "",
            excludeRules: DEFAULT_SYNC_EXCLUDE_RULES,
        };
        tasks.push(t);
        currentId = t.id;
        renderTasks();
        fillEditor();
    });

    q("#syfe-wd-del").addEventListener("click", () => {
        if (!cur()) return;
        tasks = tasks.filter((t) => t.id !== currentId);
        currentId = tasks[0]?.id || "";
        void saveWebdavSyncTasks(plugin, tasks);
        renderTasks();
        fillEditor();
        setReport("");
    });

    q("#syfe-wd-save").addEventListener("click", () => void saveCurrent());

    q("#syfe-wd-preview").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "比对中...";
        const report = await previewWebdavSyncTask(plugin, t, (msg) => (statusEl.textContent = msg));
        statusEl.textContent = "差异预览（未做任何修改）";
        setReport(formatReport(report));
    }));

    q("#syfe-wd-run").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "同步中...";
        const report = await runWebdavSyncTask(plugin, t, false, (msg) => (statusEl.textContent = msg));
        t.lastSyncTs = Date.now();
        await saveWebdavSyncTasks(plugin, tasks);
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
