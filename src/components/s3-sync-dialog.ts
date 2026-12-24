// S3 / S3 兼容对象存储同步任务管理（sync-engine 的 S3 后端 UI）。
// 认证用 Access Key + Secret + 可选 Session Token，签名逻辑在 api/s3-sync.ts。
import {Dialog, showMessage} from "siyuan";
import {
    S3SyncTask,
    parseS3SyncTasks,
    previewS3SyncTask,
    runS3SyncTask,
    saveS3SyncTasks,
    startS3AutoSync,
} from "../api/s3-sync";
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
    return "s3" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

export function openS3SyncDialog(plugin: any): void {
    let tasks: S3SyncTask[] = parseS3SyncTasks(plugin.config?.s3SyncTasks);
    let currentId = tasks[0]?.id || "";
    let syncing = false;

    const dialog = new Dialog({
        title: "S3 同步",
        width: "780px",
        height: "760px",
        content: `
            <div class="b3-dialog__content syfe-lansync syfe-s3-dialog">
                <div class="syfe-lansync__layout">
                    <div class="syfe-lansync__side">
                        <div class="syfe-lansync__tasks" id="syfe-s3-tasks"></div>
                        <div class="syfe-lansync__side-actions">
                            <button class="b3-button b3-button--text" id="syfe-s3-new">新建任务</button>
                            <button class="b3-button b3-button--text" id="syfe-s3-del">删除任务</button>
                        </div>
                    </div>
                    <div class="syfe-lansync__main">
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>名称</span><input class="b3-text-field" id="syfe-s3-name" /></div>
                            <div class="syfe-gitrepo__field"><span>本端目录</span><input class="b3-text-field" id="syfe-s3-root" placeholder="/data/笔记、E:\\Notes 或 shared://Download/SiYuan" /></div>
                            <div class="syfe-gitrepo__field"><span>Endpoint</span><input class="b3-text-field" id="syfe-s3-endpoint" placeholder="https://s3.us-east-1.amazonaws.com 或 http://127.0.0.1:9000" /></div>
                            <div class="syfe-gitrepo__field"><span>Region</span><input class="b3-text-field" id="syfe-s3-region" placeholder="us-east-1" /></div>
                            <div class="syfe-gitrepo__field"><span>Bucket</span><input class="b3-text-field" id="syfe-s3-bucket" /></div>
                            <div class="syfe-gitrepo__field"><span>前缀</span><input class="b3-text-field" id="syfe-s3-prefix" placeholder="notes/（可空，自动补末尾 /）" /></div>
                            <div class="syfe-gitrepo__field"><span>Access Key</span><input class="b3-text-field" id="syfe-s3-ak" autocomplete="off" /></div>
                            <div class="syfe-gitrepo__field"><span>Secret Key</span><input class="b3-text-field" id="syfe-s3-sk" type="password" autocomplete="new-password" /></div>
                            <div class="syfe-gitrepo__field"><span>Session Token</span><input class="b3-text-field" id="syfe-s3-token" type="password" autocomplete="off" placeholder="仅临时凭据需要，可空" /></div>
                            <div class="syfe-gitrepo__field">
                                <span>寻址</span>
                                <label class="syfe-lansync__check"><input type="checkbox" id="syfe-s3-pathstyle" checked /> Path-style（MinIO/本地端点建议开；AWS 可关）</label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>方向</span>
                                <select class="b3-select" id="syfe-s3-dir">
                                    <option value="both">双向</option>
                                    <option value="push">仅推送</option>
                                    <option value="pull">仅拉取</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field"><span>自动同步</span><input class="b3-text-field" id="syfe-s3-auto" type="number" min="0" step="1" placeholder="0 = 关闭；单位分钟" /></div>
                        </div>
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>白名单</span><textarea class="b3-text-field" id="syfe-s3-include" rows="2" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__field"><span>黑名单</span><textarea class="b3-text-field" id="syfe-s3-exclude" rows="2" style="flex:1"></textarea></div>
                            <div class="syfe-gitrepo__hint">
                                白/黑名单支持路径前缀(如 Notes/子目录,大小写不敏感)或正则(/主体/标志,如 /\.tmp$/i,每行一条),匹配任务范围内的相对路径(目录分隔符用 /)。<br />
                                使用 S3 标准 API：ListObjectsV2 / GetObject / PutObject / HeadObject / DeleteObject，
                                AWS Signature V4；对象存储没有目录，空目录不会被同步。<br />
                                密钥明文保存在插件配置里，建议使用只允许该 Bucket/前缀的专用 Access Key；
                                复用同一套三方基线：绝不自动删除本地文件，冲突自动留副本，自动同步按分钟轮询。<br />
                                <b>桌面端</b>可用；S3 兼容端点需支持 Path-style 或虚拟主机寻址。
                            </div>
                        </div>
                        ${renderSyncEngineExtrasFields({prefix: "syfe-s3"})}
                        <div class="syfe-gitrepo__actions">
                            <button class="b3-button b3-button--text" id="syfe-s3-save">保存任务</button>
                            <button class="b3-button b3-button--text" id="syfe-s3-preview">预览差异</button>
                            <button class="b3-button b3-button--outline" id="syfe-s3-run">立即同步</button>
                        </div>
                        <div class="syfe-gitrepo__status" id="syfe-s3-status"></div>
                        <pre class="syfe-lansync__report" id="syfe-s3-report"></pre>
                    </div>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const inputOf = (sel: string) => q(sel) as HTMLInputElement;
    const taOf = (sel: string) => q(sel) as HTMLTextAreaElement;
    const tasksEl = q("#syfe-s3-tasks");
    const statusEl = q("#syfe-s3-status");
    const reportEl = q("#syfe-s3-report");

    const cur = (): S3SyncTask | undefined => tasks.find((t) => t.id === currentId);

    const renderTasks = (): void => {
        if (!tasks.length) {
            tasksEl.innerHTML = `<div class="syfe-lansync__empty">还没有任务</div>`;
            return;
        }
        tasksEl.innerHTML = tasks.map((t) => `
            <div class="syfe-lansync__task${t.id === currentId ? " syfe-lansync__task--on" : ""}" data-id="${esc(t.id)}">
                <span class="syfe-lansync__task-name">${esc(t.name || t.id)}</span>
                <span class="syfe-lansync__task-sub">${esc(t.bucket || t.localRoot)}${t.prefix ? " / " + esc(t.prefix) : ""}</span>
            </div>`).join("");
    };

    const fillEditor = (): void => {
        const t = cur();
        inputOf("#syfe-s3-name").value = t?.name || "";
        inputOf("#syfe-s3-root").value = t?.localRoot || "";
        inputOf("#syfe-s3-endpoint").value = t?.endpoint || "";
        inputOf("#syfe-s3-region").value = t?.region || "us-east-1";
        inputOf("#syfe-s3-bucket").value = t?.bucket || "";
        inputOf("#syfe-s3-prefix").value = t?.prefix || "";
        inputOf("#syfe-s3-ak").value = t?.accessKeyId || "";
        inputOf("#syfe-s3-sk").value = t?.secretAccessKey || "";
        inputOf("#syfe-s3-token").value = t?.sessionToken || "";
        (q("#syfe-s3-pathstyle") as HTMLInputElement).checked = t?.pathStyle !== false;
        (q("#syfe-s3-dir") as HTMLSelectElement).value = t?.direction || "both";
        inputOf("#syfe-s3-auto").value = t ? String(t.autoMinutes || 0) : "";
        taOf("#syfe-s3-include").value = t?.includeRules || "";
        taOf("#syfe-s3-exclude").value = t?.excludeRules || "";
        fillSyncEngineExtrasFields(dialog.element, {prefix: "syfe-s3"}, t);
    };

    const setReport = (text: string): void => {
        reportEl.textContent = text;
    };

    const collectEditor = (): S3SyncTask => {
        const existing = cur();
        return {
            id: existing?.id || newTaskId(),
            name: inputOf("#syfe-s3-name").value.trim() || "S3 任务",
            localRoot: inputOf("#syfe-s3-root").value.trim(),
            endpoint: inputOf("#syfe-s3-endpoint").value.trim(),
            region: inputOf("#syfe-s3-region").value.trim() || "us-east-1",
            bucket: inputOf("#syfe-s3-bucket").value.trim(),
            prefix: inputOf("#syfe-s3-prefix").value.trim(),
            accessKeyId: inputOf("#syfe-s3-ak").value.trim(),
            secretAccessKey: inputOf("#syfe-s3-sk").value,
            sessionToken: inputOf("#syfe-s3-token").value.trim() || undefined,
            pathStyle: (q("#syfe-s3-pathstyle") as HTMLInputElement).checked,
            direction: ((q("#syfe-s3-dir") as HTMLSelectElement).value || "both") as S3SyncTask["direction"],
            includeRules: taOf("#syfe-s3-include").value,
            excludeRules: taOf("#syfe-s3-exclude").value,
            autoMinutes: Math.max(0, Math.floor(Number(inputOf("#syfe-s3-auto").value) || 0)),
            ...collectSyncEngineExtrasFields(dialog.element, {prefix: "syfe-s3"}),
            lastSyncTs: existing?.lastSyncTs,
        };
    };

    const saveCurrent = async (silent = false): Promise<S3SyncTask | null> => {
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
        if (!t.localRoot || !t.endpoint || !t.bucket) {
            showMessage("请填写本端目录、S3 Endpoint 与 Bucket", 3000, "error");
            return null;
        }
        if (!/^https?:\/\//i.test(t.endpoint)) {
            showMessage("S3 Endpoint 必须以 http:// 或 https:// 开头", 4000, "error");
            return null;
        }
        if (!t.accessKeyId || !t.secretAccessKey) {
            showMessage("请填写 Access Key 与 Secret Key", 3000, "error");
            return null;
        }
        const idx = tasks.findIndex((x) => x.id === t.id);
        if (idx >= 0) tasks[idx] = t; else tasks.push(t);
        currentId = t.id;
        await saveS3SyncTasks(plugin, tasks);
        startS3AutoSync(plugin);
        renderTasks();
        if (!silent) showMessage("任务已保存", 2000, "info");
        return t;
    };

    const withTask = (fn: (t: S3SyncTask) => Promise<void>): (() => void) => {
        return () => {
            if (syncing) return;
            if (isMobileFrontend()) {
                showMessage("S3 同步暂只支持桌面端", 4000, "error");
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

    q("#syfe-s3-new").addEventListener("click", () => {
        const t: S3SyncTask = {
            id: newTaskId(),
            name: "S3 任务",
            localRoot: "",
            endpoint: "",
            region: "us-east-1",
            bucket: "",
            prefix: "",
            accessKeyId: "",
            secretAccessKey: "",
            pathStyle: true,
            direction: "both",
            includeRules: "",
            excludeRules: DEFAULT_SYNC_EXCLUDE_RULES,
        };
        tasks.push(t);
        currentId = t.id;
        renderTasks();
        fillEditor();
    });

    q("#syfe-s3-del").addEventListener("click", () => {
        if (!cur()) return;
        tasks = tasks.filter((t) => t.id !== currentId);
        currentId = tasks[0]?.id || "";
        void saveS3SyncTasks(plugin, tasks);
        renderTasks();
        fillEditor();
        setReport("");
    });

    q("#syfe-s3-save").addEventListener("click", () => void saveCurrent());

    q("#syfe-s3-preview").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "比对中...";
        const report = await previewS3SyncTask(plugin, t, (msg) => (statusEl.textContent = msg));
        statusEl.textContent = "差异预览（未做任何修改）";
        setReport(formatReport(report));
    }));

    q("#syfe-s3-run").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "同步中...";
        const report = await runS3SyncTask(plugin, t, false, (msg) => (statusEl.textContent = msg));
        t.lastSyncTs = Date.now();
        await saveS3SyncTasks(plugin, tasks);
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
