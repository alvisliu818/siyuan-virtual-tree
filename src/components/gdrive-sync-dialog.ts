// Google Drive 同步任务管理（sync-engine 的 Google Drive 后端 UI）。
// 支持 Access Token，或 Refresh Token + Client ID/Secret 自动续期。
import {Dialog, showMessage} from "siyuan";
import {
    createGdriveFolder,
    GdriveBrowserEntry,
    GdriveSyncTask,
    listGdriveFolders,
    parseGdriveSyncTasks,
    previewGdriveSyncTask,
    runGdriveSyncTask,
    saveGdriveSyncTasks,
    startGdriveAutoSync,
} from "../api/gdrive-sync";
import {isMobileFrontend} from "../utils/platform";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function newTaskId(): string {
    return "gd" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function openGdriveSyncDialog(plugin: any): void {
    let tasks: GdriveSyncTask[] = parseGdriveSyncTasks(plugin.config?.gdriveSyncTasks);
    let currentId = tasks[0]?.id || "";
    let syncing = false;

    const dialog = new Dialog({
        title: "Google Drive 同步",
        width: "780px",
        height: "760px",
        content: `
            <div class="b3-dialog__content syfe-lansync syfe-gdrive-dialog">
                <div class="syfe-lansync__layout">
                    <div class="syfe-lansync__side">
                        <div class="syfe-lansync__tasks" id="syfe-gd-tasks"></div>
                        <div class="syfe-lansync__side-actions">
                            <button class="b3-button b3-button--text" id="syfe-gd-new">新建任务</button>
                            <button class="b3-button b3-button--text" id="syfe-gd-del">删除任务</button>
                        </div>
                    </div>
                    <div class="syfe-lansync__main">
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>名称</span><input class="b3-text-field" id="syfe-gd-name" /></div>
                            <div class="syfe-gitrepo__field"><span>本端目录</span><input class="b3-text-field" id="syfe-gd-root" placeholder="/data/笔记 或 E:\\Notes" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>Folder ID</span>
                                <div style="display:flex;gap:6px;flex:1;min-width:0">
                                    <input class="b3-text-field" id="syfe-gd-folder" style="flex:1;min-width:0" placeholder="root 或 Drive 文件夹 ID" />
                                    <button class="b3-button b3-button--outline" id="syfe-gd-pick-folder" type="button" title="浏览 Google Drive 文件夹">浏览…</button>
                                </div>
                            </div>
                            <div class="syfe-gitrepo__field"><span>Access Token</span><input class="b3-text-field" id="syfe-gd-token" type="password" autocomplete="off" /></div>
                            <div class="syfe-gitrepo__field"><span>Refresh Token</span><input class="b3-text-field" id="syfe-gd-refresh" type="password" autocomplete="off" placeholder="可选；与 Client ID/Secret 一起自动续期" /></div>
                            <div class="syfe-gitrepo__field"><span>Client ID</span><input class="b3-text-field" id="syfe-gd-client" autocomplete="off" /></div>
                            <div class="syfe-gitrepo__field"><span>Client Secret</span><input class="b3-text-field" id="syfe-gd-secret" type="password" autocomplete="new-password" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>方向</span>
                                <select class="b3-select" id="syfe-gd-dir">
                                    <option value="both">双向</option>
                                    <option value="push">仅推送</option>
                                    <option value="pull">仅拉取</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>冲突策略</span>
                                <select class="b3-select" id="syfe-gd-conflict">
                                    <option value="keep-both">保留两者（冲突留副本）</option>
                                    <option value="local-wins">本机优先（远端旧版留副本）</option>
                                    <option value="remote-wins">云端优先（本机旧版留副本）</option>
                                    <option value="newer-wins">较新者优先（按修改时间）</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field"><span>自动同步</span><input class="b3-text-field" id="syfe-gd-auto" type="number" min="0" step="1" placeholder="0 = 关闭；单位分钟" /></div>
                        </div>
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>白名单</span><textarea class="b3-text-field" id="syfe-gd-include" rows="2" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__field"><span>黑名单</span><textarea class="b3-text-field" id="syfe-gd-exclude" rows="2" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__hint">
                                白/黑名单为正则表达式，每行一条，匹配任务范围内的相对路径（目录分隔符用 /）。<br />
                                使用 Drive v3：files.list / files.get / files.create / files.update / files.delete；
                                文件夹按需自动创建，Google 原生文档（Docs/Sheets/Slides）不下载、不同步。<br />
                                已并入 Momentum Drive 同步增强：429/5xx 自动退避重试；上传写 appProperties.momentumPath
                                使 Drive 侧改名/移动后仍识别为同一文件；Changes API 游标在无远端变化时跳过全量扫描；
                                同步期间写 .momentum-drive-sync.lock 远端锁避免多设备并发；冲突可按策略优先本机/云端/较新者或保留两者。<br />
                                令牌与 Client Secret 明文保存在插件配置里，建议使用只允许目标目录的专用 OAuth 应用；
                                复用同一套三方基线：绝不自动删除本地文件，冲突自动留副本，自动同步按分钟轮询。<br />
                                「浏览…」可在 Google Drive 里直接选择目标文件夹并新建子文件夹；文件视图内并入 Drive 浏览器，可对比状态、下载/导出、上传与立即同步。<br />
                                <b>桌面端</b>可用；长期使用建议填 Refresh Token + Client ID/Secret，避免短期令牌过期。
                            </div>
                        </div>
                        <div class="syfe-gitrepo__actions">
                            <button class="b3-button b3-button--text" id="syfe-gd-save">保存任务</button>
                            <button class="b3-button b3-button--text" id="syfe-gd-preview">预览差异</button>
                            <button class="b3-button b3-button--outline" id="syfe-gd-run">立即同步</button>
                        </div>
                        <div class="syfe-gitrepo__status" id="syfe-gd-status"></div>
                        <pre class="syfe-lansync__report" id="syfe-gd-report"></pre>
                    </div>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const inputOf = (sel: string) => q(sel) as HTMLInputElement;
    const taOf = (sel: string) => q(sel) as HTMLTextAreaElement;
    const tasksEl = q("#syfe-gd-tasks");
    const statusEl = q("#syfe-gd-status");
    const reportEl = q("#syfe-gd-report");

    const cur = (): GdriveSyncTask | undefined => tasks.find((t) => t.id === currentId);

    const renderTasks = (): void => {
        if (!tasks.length) {
            tasksEl.innerHTML = `<div class="syfe-lansync__empty">还没有任务</div>`;
            return;
        }
        tasksEl.innerHTML = tasks.map((t) => `
            <div class="syfe-lansync__task${t.id === currentId ? " syfe-lansync__task--on" : ""}" data-id="${esc(t.id)}">
                <span class="syfe-lansync__task-name">${esc(t.name || t.id)}</span>
                <span class="syfe-lansync__task-sub">${esc(t.folderId || "root")}</span>
            </div>`).join("");
    };

    const fillEditor = (): void => {
        const t = cur();
        inputOf("#syfe-gd-name").value = t?.name || "";
        inputOf("#syfe-gd-root").value = t?.localRoot || "";
        inputOf("#syfe-gd-folder").value = t?.folderId || "root";
        inputOf("#syfe-gd-token").value = t?.accessToken || "";
        inputOf("#syfe-gd-refresh").value = t?.refreshToken || "";
        inputOf("#syfe-gd-client").value = t?.clientId || "";
        inputOf("#syfe-gd-secret").value = t?.clientSecret || "";
        (q("#syfe-gd-dir") as HTMLSelectElement).value = t?.direction || "both";
        (q("#syfe-gd-conflict") as HTMLSelectElement).value = t?.conflictStrategy || "keep-both";
        inputOf("#syfe-gd-auto").value = t ? String(t.autoMinutes || 0) : "";
        taOf("#syfe-gd-include").value = t?.includeRules || "";
        taOf("#syfe-gd-exclude").value = t?.excludeRules || "";
    };

    const setReport = (text: string): void => {
        reportEl.textContent = text;
    };

    const collectEditor = (): GdriveSyncTask => {
        const existing = cur();
        return {
            id: existing?.id || newTaskId(),
            name: inputOf("#syfe-gd-name").value.trim() || "Google Drive 任务",
            localRoot: inputOf("#syfe-gd-root").value.trim(),
            folderId: inputOf("#syfe-gd-folder").value.trim() || "root",
            accessToken: inputOf("#syfe-gd-token").value.trim(),
            refreshToken: inputOf("#syfe-gd-refresh").value.trim() || undefined,
            clientId: inputOf("#syfe-gd-client").value.trim() || undefined,
            clientSecret: inputOf("#syfe-gd-secret").value.trim() || undefined,
            direction: ((q("#syfe-gd-dir") as HTMLSelectElement).value || "both") as GdriveSyncTask["direction"],
            conflictStrategy: ((q("#syfe-gd-conflict") as HTMLSelectElement).value || "keep-both") as GdriveSyncTask["conflictStrategy"],
            includeRules: taOf("#syfe-gd-include").value,
            excludeRules: taOf("#syfe-gd-exclude").value,
            autoMinutes: Math.max(0, Math.floor(Number(inputOf("#syfe-gd-auto").value) || 0)),
            lastSyncTs: existing?.lastSyncTs,
            apiBase: existing?.apiBase,
            uploadBase: existing?.uploadBase,
            tokenUrl: existing?.tokenUrl,
        };
    };

    const saveCurrent = async (silent = false): Promise<GdriveSyncTask | null> => {
        const t = collectEditor();
        for (const [label, text] of [["白名单", t.includeRules], ["黑名单", t.excludeRules]] as Array<[string, string]>) {
            for (const line of text.split(/\r?\n/)) {
                const s = line.trim();
                if (!s) continue;
                try {
                    new RegExp(s);
                } catch {
                    showMessage(`${label}正则无效: ${s}`, 4000, "error");
                    return null;
                }
            }
        }
        if (!t.localRoot) {
            showMessage("请填写本端目录", 3000, "error");
            return null;
        }
        if (!t.accessToken && !t.refreshToken) {
            showMessage("请填写 Access Token，或 Refresh Token + Client ID/Secret", 4000, "error");
            return null;
        }
        if (t.refreshToken && (!t.clientId || !t.clientSecret)) {
            showMessage("使用 Refresh Token 时需要同时填写 Client ID 与 Client Secret", 4000, "error");
            return null;
        }
        const idx = tasks.findIndex((x) => x.id === t.id);
        if (idx >= 0) tasks[idx] = t; else tasks.push(t);
        currentId = t.id;
        await saveGdriveSyncTasks(plugin, tasks);
        startGdriveAutoSync(plugin);
        renderTasks();
        if (!silent) showMessage("任务已保存", 2000, "info");
        return t;
    };

    const withTask = (fn: (t: GdriveSyncTask) => Promise<void>): (() => void) => {
        return () => {
            if (syncing) return;
            if (isMobileFrontend()) {
                showMessage("Google Drive 同步暂只支持桌面端", 4000, "error");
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

    q("#syfe-gd-new").addEventListener("click", () => {
        const t: GdriveSyncTask = {
            id: newTaskId(),
            name: "Google Drive 任务",
            localRoot: "",
            folderId: "root",
            accessToken: "",
            refreshToken: "",
            clientId: "",
            clientSecret: "",
            direction: "both",
            conflictStrategy: "keep-both",
            includeRules: "",
            excludeRules: "",
        };
        tasks.push(t);
        currentId = t.id;
        renderTasks();
        fillEditor();
    });

    q("#syfe-gd-del").addEventListener("click", () => {
        if (!cur()) return;
        tasks = tasks.filter((t) => t.id !== currentId);
        currentId = tasks[0]?.id || "";
        void saveGdriveSyncTasks(plugin, tasks);
        renderTasks();
        fillEditor();
        setReport("");
    });

    q("#syfe-gd-save").addEventListener("click", () => void saveCurrent());

    q("#syfe-gd-pick-folder").addEventListener("click", () => {
        const draft = collectEditor();
        if (!draft.accessToken && !draft.refreshToken) {
            showMessage("请先填写 Access Token 或 Refresh Token", 3000, "error");
            return;
        }
        if (draft.refreshToken && (!draft.clientId || !draft.clientSecret)) {
            showMessage("使用 Refresh Token 时还需要填写 Client ID / Client Secret", 3000, "error");
            return;
        }
        openGdriveFolderPicker(draft, (choice) => {
            inputOf("#syfe-gd-folder").value = choice.id;
            inputOf("#syfe-gd-folder").title = choice.name;
            statusEl.textContent = `已选择文件夹：${choice.name}`;
        });
    });

    q("#syfe-gd-preview").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "比对中...";
        const report = await previewGdriveSyncTask(plugin, t, (msg) => (statusEl.textContent = msg));
        statusEl.textContent = "差异预览（未做任何修改）";
        setReport(formatReport(report));
    }));

    q("#syfe-gd-run").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "同步中...";
        const report = await runGdriveSyncTask(plugin, t, false, (msg) => (statusEl.textContent = msg));
        t.lastSyncTs = Date.now();
        await saveGdriveSyncTasks(plugin, tasks);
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

/** Momentum driveFolderPicker：浏览 Google Drive 文件夹并选择/新建目标文件夹 */
function openGdriveFolderPicker(task: GdriveSyncTask, onPick: (choice: {id: string; name: string}) => void): void {
    const stack: {id: string; name: string}[] = [{id: "root", name: "我的云端硬盘"}];
    const dialog = new Dialog({
        title: "选择 Google Drive 文件夹",
        width: "480px",
        height: "560px",
        content: `
            <div class="b3-dialog__content syfe-gdrive-picker" style="display:flex;flex-direction:column;gap:8px;min-height:0">
                <div id="syfe-gd-pick-crumb" style="display:flex;align-items:center;flex-wrap:wrap;gap:4px;font-size:12px"></div>
                <div style="display:flex;gap:6px">
                    <input class="b3-text-field" id="syfe-gd-pick-new" style="flex:1;min-width:0" placeholder="在当前文件夹下新建…" />
                    <button class="b3-button b3-button--outline" id="syfe-gd-pick-create" type="button">新建文件夹</button>
                </div>
                <div id="syfe-gd-pick-list" style="flex:1;min-height:120px;overflow:auto;border:1px solid var(--b3-border-color);border-radius:6px;padding:4px"></div>
                <div style="display:flex;gap:8px;justify-content:flex-end;align-items:center">
                    <button class="b3-button b3-button--text" id="syfe-gd-pick-up" type="button">上一级</button>
                    <span style="flex:1"></span>
                    <button class="b3-button b3-button--text" id="syfe-gd-pick-cancel" type="button">取消</button>
                    <button class="b3-button b3-button--outline" id="syfe-gd-pick-use" type="button">使用当前文件夹</button>
                </div>
            </div>`,
    });
    const $ = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const crumbEl = $("#syfe-gd-pick-crumb");
    const listEl = $("#syfe-gd-pick-list");
    const upBtn = $("#syfe-gd-pick-up") as HTMLButtonElement;
    const newInput = $("#syfe-gd-pick-new") as HTMLInputElement;
    const cur = () => stack[stack.length - 1];

    const renderCrumb = (): void => {
        crumbEl.innerHTML = stack.map((s, i) => `
            <button type="button" class="b3-button b3-button--text" data-idx="${i}" style="padding:2px 5px;font-size:12px">${esc(s.name)}</button>`).join(`<span style="opacity:.5">/</span>`);
        upBtn.disabled = stack.length <= 1;
    };

    const load = async (): Promise<void> => {
        renderCrumb();
        listEl.innerHTML = `<div style="padding:14px;text-align:center;opacity:.65;font-size:12px">加载中…</div>`;
        try {
            const folders = await listGdriveFolders(task, cur().id);
            if (!folders.length) {
                listEl.innerHTML = `<div style="padding:14px;text-align:center;opacity:.65;font-size:12px">此文件夹下没有子文件夹</div>`;
                return;
            }
            listEl.innerHTML = folders.map((f: GdriveBrowserEntry) => `
                <button type="button" class="syfe-gd-pick-item" data-id="${esc(f.id)}" data-name="${esc(f.name)}"
                    style="display:flex;align-items:center;gap:8px;width:100%;padding:7px 8px;border:0;background:transparent;color:inherit;text-align:left;border-radius:5px;cursor:pointer;font:inherit">
                    <span>📁</span><span style="flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(f.name)}</span><span style="opacity:.45">›</span>
                </button>`).join("");
        } catch (e) {
            listEl.innerHTML = `<div style="padding:14px;color:var(--b3-font-color5);font-size:12px">加载失败：${esc((e as Error)?.message || String(e))}</div>`;
        }
    };

    crumbEl.addEventListener("click", (ev) => {
        const btn = (ev.target as HTMLElement).closest("[data-idx]") as HTMLElement | null;
        if (!btn) return;
        const idx = Number(btn.dataset.idx);
        if (!Number.isFinite(idx) || idx < 0 || idx >= stack.length) return;
        stack.splice(idx + 1);
        void load();
    });
    upBtn.addEventListener("click", () => {
        if (stack.length <= 1) return;
        stack.pop();
        void load();
    });
    listEl.addEventListener("click", (ev) => {
        const item = (ev.target as HTMLElement).closest(".syfe-gd-pick-item") as HTMLElement | null;
        if (!item?.dataset.id) return;
        stack.push({id: item.dataset.id, name: item.dataset.name || item.dataset.id});
        void load();
    });
    $("#syfe-gd-pick-create").addEventListener("click", async () => {
        const name = newInput.value.trim();
        if (!name) {
            showMessage("请输入新建文件夹名称", 2500, "error");
            return;
        }
        try {
            const created = await createGdriveFolder(task, name, cur().id === "root" ? undefined : cur().id);
            newInput.value = "";
            stack.push({id: created.id, name: created.name});
            showMessage(`已新建文件夹：${created.name}`, 2500, "info");
            void load();
        } catch (e) {
            showMessage(`新建文件夹失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    });
    $("#syfe-gd-pick-use").addEventListener("click", () => {
        const c = cur();
        onPick({id: c.id || "root", name: c.name});
        dialog.destroy();
    });
    $("#syfe-gd-pick-cancel").addEventListener("click", () => dialog.destroy());
    void load();
}
