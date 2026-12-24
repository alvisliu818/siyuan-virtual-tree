// OneDrive 云同步任务管理对话框(EasySync 模式:云中转,桌面/移动端同一套)。
// 任务 = 本端目录 + OneDrive 远端目录(onedrive:// 路径) + 方向 + 白/黑名单正则。
// 预览差异/立即同步走与局域网同步同一个三方引擎(api/lan-sync.ts runThreeWaySync)。
// 前置:先在「OneDrive」设置页完成账号授权(设备码登录)。
import {Dialog, confirm, showMessage} from "siyuan";
import {
    OdSyncTask,
    OD_SYNC_STATE_EVENT,
    OD_SYNC_STATE_KEY,
    parseOdSyncTasks,
    saveOdSyncTasks,
    previewOdSyncTask,
    runOdSyncTask,
    startOdLiveSync,
    getOdSyncState,
    isOdTaskRunning,
    pauseOdSyncTask,
    cancelOdSyncTask,
    reloadOdSyncStates,
} from "../api/onedrive-sync";
import {clearSyncBaseline} from "../api/lan-sync";
import {isOneDriveConfigured, odAuthNeedsReauth, getOdAuthIssue} from "../api/onedrive";
import {openOneDriveDialog} from "./onedrive-dialog";
import {openOdRemoteOnlyDialog} from "./od-remote-only-dialog";
import {openSyncConflictMergeDialog} from "./sync-conflict-merge-dialog";
import {showOpenDialog} from "../utils/open-dialog";
import {isMobileFrontend} from "../utils/platform";
import {DEFAULT_SYNC_EXCLUDE_RULES} from "../utils/sync-defaults";
import {validateSyncRuleText} from "../utils/sync-path-filter";
import {applyDeviceRoot, deviceLocalRoot, otherPlatformRoot} from "../utils/sync-root";
import {MOBILE_MIRROR_BASE} from "../utils/device-mirror";
import {getScreenAwakeMode, isManualScreenAwake, setManualScreenAwake} from "../utils/screen-awake";
import {saveConfig} from "../utils/config";
import {attachLegacyTaskProfiles, createSyncProfileInteractive, editSyncProfileInteractive, fillSyncProfileSelect, loadSyncProfiles, persistSyncProfiles} from "./sync-scope-profile";
import {openSyncScopeTreeDialog} from "./sync-scope-tree-dialog";
import {lsNotebooks} from "../api/file";
import {isSharedStorageBridgeAvailable} from "../api/shared-storage";
import {openSharedStorageDialog} from "./shared-storage-dialog";

function esc(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function newTaskId(): string {
    return "od" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// 移动端没有 Electron 的系统文件夹选择器。这里改用内核能读的 /data/ 路径:
// 直接列出笔记本目录，点一下就能填进本端目录，避免让用户手输不可读的笔记本 id。
function openMobileRootPicker(initial: string, onPick: (path: string) => void): void {
    const dialog = new Dialog({
        title: "选择本端同步目录",
        width: isMobileFrontend() ? "92vw" : "520px",
        content: `
            <div class="b3-dialog__content syfe-odpicker">
                <div class="syfe-gitrepo__field"><span>路径</span><input class="b3-text-field fn__flex-1" id="syfe-odpicker-path" placeholder="/data/..." value="${esc(initial)}" /></div>
                <div class="syfe-odpicker__list" id="syfe-odpicker-list">正在读取笔记本…</div>
                <div class="syfe-gitrepo__actions">
                    <button class="b3-button b3-button--text" id="syfe-odpicker-whole">整个工作空间(/data/)</button>
                    <button class="b3-button b3-button--outline" id="syfe-odpicker-shared" style="${isSharedStorageBridgeAvailable() ? "" : "display:none"}">共享文件夹…</button>
                    <button class="b3-button b3-button--outline" id="syfe-odpicker-use">使用此路径</button>
                </div>
                <div class="syfe-bdpan__hint">移动端可同步内核可访问的路径(以 /data/ 开头),或 Android 共享文件夹路径(shared://Download/... 等,文件直接写入公共目录),也可点「共享文件夹…」选择。建议选一个笔记本目录，避免把插件与配置目录一起同步。</div>
            </div>`,
    });
    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const pathInput = q("#syfe-odpicker-path") as HTMLInputElement;
    const listEl = q("#syfe-odpicker-list") as HTMLElement;

    const usePath = (): void => {
        const path = pathInput.value.trim().replace(/\\/g, "/").replace(/\/+$/, "");
        if (!path || !(/^\/data(\/|$)/.test(path) || /^shared:\/\//i.test(path))) {
            showMessage("移动端同步目录须以 /data/ 开头,或为共享文件夹路径 shared://...", 3500, "error");
            return;
        }
        onPick(path);
        dialog.destroy();
    };

    const sharedBtn = q("#syfe-odpicker-shared");
    sharedBtn.addEventListener("click", () => {
        openSharedStorageDialog({
            title: "选择本端同步目录(共享文件夹)",
            startPath: /^shared:\/\//i.test(pathInput.value.trim()) ? pathInput.value.trim() : undefined,
            onPicked: (vPath) => {
                pathInput.value = vPath;
                onPick(vPath);
                dialog.destroy();
            },
        });
    });

    listEl.addEventListener("click", (e: MouseEvent) => {
        const item = (e.target as HTMLElement).closest("[data-path]") as HTMLElement | null;
        if (!item) return;
        pathInput.value = item.dataset.path || "";
    });
    q("#syfe-odpicker-use").addEventListener("click", usePath);
    q("#syfe-odpicker-whole").addEventListener("click", () => {
        pathInput.value = "/data/";
        usePath();
    });

    void lsNotebooks().then((notebooks) => {
        const open = (Array.isArray(notebooks) ? notebooks : []).filter((nb) => nb && nb.id && !nb.closed);
        if (open.length === 0) {
            listEl.innerHTML = `<div class="syfe-lansync__empty">没有打开的笔记本，可直接使用 /data/ 或手输路径</div>`;
            return;
        }
        listEl.innerHTML = open.map((nb) => {
            const path = `/data/${nb.id}`;
            return `<button class="syfe-odpicker__item" data-path="${esc(path)}">
                <b>${esc(String(nb.name || nb.id))}</b><span>${esc(path)}</span>
            </button>`;
        }).join("");
    }).catch((e) => {
        listEl.innerHTML = `<div class="syfe-bdpan__hint syfe-bdpan__hint--warn">读取笔记本失败:${esc((e as Error)?.message || String(e))}</div>`;
    });
}

export function openOdSyncDialog(plugin: any): void {
    let tasks: OdSyncTask[] = parseOdSyncTasks(plugin.config?.odSyncTasks);
    let currentId: string = tasks[0]?.id || "";
    let syncProfiles = loadSyncProfiles(plugin);
    // 旧版任务自带 scope：打开表单时转成一份命名配置，保存后任务只引用配置 id
    let legacyProfilesDirty = attachLegacyTaskProfiles(syncProfiles.profiles, tasks);
    let syncing = false;

    const mobile = isMobileFrontend();
    const dialog = new Dialog({
        title: "OneDrive 云同步",
        width: mobile ? "96vw" : "680px",
        height: mobile ? "86vh" : "540px",
        content: `
            <div class="b3-dialog__content syfe-lansync syfe-lansync--od">
                <div class="syfe-lansync__layout">
                    <div class="syfe-lansync__side">
                        <div class="syfe-lansync__tasks" id="syfe-od-tasks"></div>
                        <div class="syfe-lansync__side-actions">
                            <button class="b3-button b3-button--text" id="syfe-od-new">新建任务</button>
                            <button class="b3-button b3-button--text" id="syfe-od-del">删除任务</button>
                        </div>
                    </div>
                    <div class="syfe-lansync__main">
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__field"><span>名称</span><input class="b3-text-field fn__flex-1" id="syfe-od-name" /></div>
                            <div class="syfe-gitrepo__field"><span>本端目录</span><input class="b3-text-field fn__flex-1" id="syfe-od-root" placeholder="/data/笔记、E:\\Notes 或 shared://Download/SiYuan" /><button class="b3-button b3-button--outline" id="syfe-od-pick-root">选择…</button></div>
                            <div class="syfe-gitrepo__field"><span></span><span class="syfe-lansync__hint" id="syfe-od-root-scope"></span></div>
                            <div class="syfe-gitrepo__field"><span>远端目录</span><input class="b3-text-field fn__flex-1" id="syfe-od-remote" placeholder="onedrive://docs/backup" /><button class="b3-button b3-button--outline" id="syfe-od-pick-remote">浏览…</button></div>
                            <div class="syfe-gitrepo__field">
                                <span>同步方式</span>
                                <select class="b3-select" id="syfe-od-dir">
                                    <option value="both">拉取推送（推荐）</option>
                                    <option value="push">仅推送</option>
                                    <option value="pull">仅拉取</option>
                                </select>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>自动同步</span>
                                <input class="b3-text-field" id="syfe-od-auto" type="number" min="0" step="1" placeholder="0 = 关闭;单位分钟" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>实时同步</span>
                                <label class="syfe-lansync__check">
                                    <input id="syfe-od-live" type="checkbox" />
                                    本地文件变化后 3.5 秒自动同步(仅桌面端)
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>文本冲突</span>
                                <label class="syfe-lansync__check" title="两侧都改过同一文本文件且改动不重叠时自动合并；关闭后一律保留冲突副本">
                                    <input id="syfe-od-auto-merge" type="checkbox" />
                                    自动合并无重叠文本改动（默认开启）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>跟随删除</span>
                                <label class="syfe-lansync__check" title="云端删掉某个文件后，本端没改动过的同路径文件也移入插件回收站（可恢复），不用逐条确认">
                                    <input id="syfe-od-mirror-deletes" type="checkbox" />
                                    云端删除后本端也删除（进插件回收站，可恢复）
                                </label>
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>单文件上限</span>
                                <input class="b3-text-field" id="syfe-od-maxmb" type="number" min="0" step="1" placeholder="0 = 默认(桌面 256MB);单位 MB" />
                            </div>
                            <div class="syfe-gitrepo__field">
                                <span>同步内容</span>
                                <select class="b3-select fn__flex-1" id="syfe-od-scope-profile"></select>
                                <button class="b3-button b3-button--text" id="syfe-od-scope-edit">编辑…</button>
                                <button class="b3-button b3-button--outline" id="syfe-od-scope-new">新建…</button>
                            </div>
                            <div class="syfe-gitrepo__field" id="syfe-od-awake-row" style="display:none">
                                <span>屏幕常亮</span>
                                <label class="syfe-lansync__check">
                                    <input id="syfe-od-awake" type="checkbox" />
                                    独立开关，开启后不同步也保持屏幕常亮；同步期间插件会自动临时常亮
                                </label>
                            </div>
                        </div>
                        <div class="syfe-gitrepo__sec">
                            <div class="syfe-gitrepo__hint">
                                白/黑名单支持路径前缀(如 Notes/子目录,大小写不敏感)或正则(/主体/标志,如 /\.tmp$/i,每行一条),匹配任务范围内的相对路径(目录分隔符用 /)。
                                白名单空 = 全部包含;黑名单命中即排除。<br />
                                <b>同步内容</b>:任务上方可选择一份已有配置，或点「新建…」现场创建；
                                OneDrive 与局域网共用同一份配置库（设置 → OneDrive → 同步内容）。
                                仅当本端目录覆盖整个工作空间或 data 根时生效。默认只同步笔记和附件;
                                配置、外观、书签、插件与插件数据需要在该配置里勾选,避免把一台设备的插件配置直接覆盖到另一台。
                                本端目录已经是 data/plugins 等子目录时不再过滤。<br />
                                <b>同步方式</b>:默认「拉取推送」,先拉取远端新增/远端修改,再推送本端新增/本端修改;
                                冲突仍按原策略让本端版本接管,云端旧版留副本。仅推送/仅拉取时只处理单方向。<br />
                                与局域网同步共用一套三方引擎:基线比对、绝不自动删除本地文件;
                                两侧都改过的文件会自动留「（冲突副本 时间）」并让本端版本接管原路径,
                                不再卡死在冲突里;远端删除后本地仍在的文件会持续提示,本地有新改动时会重建远端。<br />
                                自动同步按分钟轮询(0 = 关闭;开启「启动后自动同步」时启动 20 秒后检查一次,否则等任务间隔;仅本窗口运行)。<br />
                                <b>首轮强制计划</b>:任务还没有同步基线时,自动/实时同步会跳过,必须先用「计划同步…」预览并执行一次,避免首次直接大范围写文件。<br />
                                <b>实时同步</b>:桌面端监听本端目录,改动后 3.5 秒触发一次增量同步;
                                只负责本机改动,远端改动仍由自动同步轮询拉取。<br />
                                <b>移动端</b>:本端目录须为工作空间内路径(以 /data/ 开头)或 Android 共享文件夹路径(shared://...)，可点「选择…」直接挑笔记本目录或共享文件夹；云端经 Graph API 直连,
                                桌面/移动端行为一致。需先在「OneDrive」设置页完成账号授权。<br />
                                <b>默认忽略</b>:桌面端任务会跳过设置里的「桌面端同步忽略路径」(默认 <code>data/external</code>,可在设置 → OneDrive 修改或留空关闭);移动端以它为根的任务不受影响。<br />
                                <b>授权失效</b>:刷新令牌被微软拒绝(长期未用/改密/撤销)时,自动与实时同步会自动暂停,
                                侧边栏显示「授权已失效」;到「OneDrive」设置页重新授权后立即恢复,任务与同步基线不受影响。
                            </div>
                            <div class="syfe-gitrepo__field"><span>白名单</span><textarea class="b3-text-field" id="syfe-od-include" rows="3" style="flex:1"></textarea><button class="b3-button b3-button--outline" id="syfe-od-include-tree">目录选择…</button></div>
                            <div class="syfe-gitrepo__field"><span>黑名单</span><textarea class="b3-text-field" id="syfe-od-exclude" rows="3" style="flex:1"></textarea><button class="b3-button b3-button--outline" id="syfe-od-exclude-tree">目录选择…</button></div>
                        </div>
                        <div class="syfe-gitrepo__actions">
                            <button class="b3-button b3-button--text" id="syfe-od-save">保存任务</button>
                            <button class="b3-button b3-button--text" id="syfe-od-preview">预览差异</button>
                            <button class="b3-button b3-button--text" id="syfe-od-missing" title="查看 OneDrive 有、本端没有的文件，可勾选拉取">云端独有…</button>
                            <button class="b3-button b3-button--outline" id="syfe-od-run">开始同步</button>
                            <button class="b3-button b3-button--text" id="syfe-od-pause" style="display:none">暂停</button>
                            <button class="b3-button b3-button--text" id="syfe-od-cancel" style="display:none">取消同步</button>
                            <button class="b3-button b3-button--text" id="syfe-od-reset" title="只清空比对基线，不删除本机或云端文件">重置基线…</button>
                            <button class="b3-button b3-button--outline" id="syfe-od-merge-conflicts" style="display:none" title="逐块对比本地版本与冲突副本，合并后写回原文件并清理副本">解决冲突…</button>
                        </div>
                        <div class="syfe-gitrepo__status" id="syfe-od-status"></div>
                        <pre class="syfe-lansync__report" id="syfe-od-report"></pre>
                    </div>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const inputOf = (sel: string) => q(sel) as HTMLInputElement;
    const taOf = (sel: string) => q(sel) as HTMLTextAreaElement;
    const tasksEl = q("#syfe-od-tasks") as HTMLElement;
    const statusEl = q("#syfe-od-status") as HTMLElement;
    const reportEl = q("#syfe-od-report") as HTMLElement;
    const runBtn = q("#syfe-od-run") as HTMLButtonElement;
    const pauseBtn = q("#syfe-od-pause") as HTMLButtonElement;
    const cancelBtn = q("#syfe-od-cancel") as HTMLButtonElement;
    const mergeConflictsBtn = q("#syfe-od-merge-conflicts") as HTMLButtonElement;
    let pendingConflictCopies: string[] = [];
    const setConflictCopies = (entries: string[] | undefined): void => {
        pendingConflictCopies = Array.isArray(entries) ? entries.slice() : [];
        mergeConflictsBtn.style.display = pendingConflictCopies.length > 0 ? "" : "none";
        mergeConflictsBtn.textContent = pendingConflictCopies.length > 0
            ? `解决冲突(${pendingConflictCopies.length})…`
            : "解决冲突…";
    };

    const pickScopeTree = (mode: "include" | "exclude"): void => {
        const root = inputOf("#syfe-od-root").value.trim();
        const current = mode === "include" ? taOf("#syfe-od-include").value : taOf("#syfe-od-exclude").value;
        openSyncScopeTreeDialog({
            root,
            mode,
            existingRules: current,
            onApply: (rules, appliedMode) => {
                const target = appliedMode === "include" ? taOf("#syfe-od-include") : taOf("#syfe-od-exclude");
                target.value = rules;
            },
        });
    };
    q("#syfe-od-include-tree").addEventListener("click", () => pickScopeTree("include"));
    q("#syfe-od-exclude-tree").addEventListener("click", () => pickScopeTree("exclude"));

    const refreshRunButtons = (): void => {
        const st = currentId ? getOdSyncState(currentId) : undefined;
        const running = !!currentId && (st?.phase === "running" || isOdTaskRunning(currentId));
        const paused = st?.phase === "paused";
        runBtn.textContent = running ? "同步中…" : paused ? "继续同步" : "开始同步";
        runBtn.disabled = running || syncing || !currentId;
        pauseBtn.style.display = running ? "" : "none";
        pauseBtn.disabled = !running;
        cancelBtn.style.display = running || paused ? "" : "none";
        cancelBtn.disabled = !running && !paused;
    };
    if (mobile) {
        // fs.watch 只在桌面端可用；已有任务保留原值，但移动端不让人新开实时同步
        const live = inputOf("#syfe-od-live");
        live.disabled = true;
        live.title = "移动端不支持实时监听，请用自动同步的分钟轮询";
        // 移动端独立常亮开关：不跟任务走，开启后即使不同步也保持屏幕常亮
        const awakeRow = q("#syfe-od-awake-row");
        const awake = inputOf("#syfe-od-awake");
        awakeRow.style.display = "";
        awake.checked = plugin.config?.mobileKeepScreenAwake === true || isManualScreenAwake();
        awake.addEventListener("change", () => {
            plugin.config = {...plugin.config, mobileKeepScreenAwake: awake.checked};
            setManualScreenAwake(awake.checked);
            void saveConfig(plugin, plugin.config).catch((e: Error) => {
                showMessage(`保存屏幕常亮设置失败: ${e?.message || e}`, 3500, "error");
            });
            if (awake.checked) {
                const mode = getScreenAwakeMode();
                if (mode === "unsupported") {
                    showMessage("当前 WebView 不支持屏幕常亮，系统息屏仍会生效", 4500, "error");
                } else {
                    showMessage(mode === "video" ? "屏幕常亮已开启（兼容模式）" : "屏幕常亮已开启", 2500, "info");
                }
            } else {
                showMessage("屏幕常亮已关闭；同步进行中仍会临时保持", 2500, "info");
            }
        });
    }

    const cur = (): OdSyncTask | undefined => tasks.find(t => t.id === currentId);

    const renderTasks = (): void => {
        if (tasks.length === 0) {
            tasksEl.innerHTML = `<div class="syfe-lansync__empty">还没有任务</div>`;
            refreshRunButtons();
            return;
        }
        tasksEl.innerHTML = tasks.map(t => `
            <div class="syfe-lansync__task${t.id === currentId ? " syfe-lansync__task--on" : ""}" data-id="${esc(t.id)}">
                <span class="syfe-lansync__task-name">${esc(t.name || t.id)}</span>
                <span class="syfe-lansync__task-sub">${esc(t.remotePath || deviceLocalRoot(t))}</span>
            </div>`).join("");
        refreshRunButtons();
    };

    const fillEditor = (): void => {
        const t = cur();
        inputOf("#syfe-od-name").value = t?.name || "";
        inputOf("#syfe-od-root").value = t ? deviceLocalRoot(t) : "";
        const other = otherPlatformRoot(t);
        const mirror = other.path.startsWith(`${MOBILE_MIRROR_BASE}/`);
        q("#syfe-od-root-scope").textContent = other.path
            ? `${other.label}用的是 ${other.path}${mirror ? "（按盘符自动映射，改本端目录会跟着更新）" : "，本机修改不会改动它"}`
            : "";
        inputOf("#syfe-od-remote").value = t?.remotePath || "";
        (q("#syfe-od-dir") as HTMLSelectElement).value = t?.direction || "both";
        inputOf("#syfe-od-auto").value = t ? String(t.autoMinutes || 0) : "";
        inputOf("#syfe-od-live").checked = t?.liveSync === true;
        inputOf("#syfe-od-auto-merge").checked = t?.autoMergeText !== false;
        inputOf("#syfe-od-mirror-deletes").checked = t?.mirrorDeletes === true;
        inputOf("#syfe-od-maxmb").value = t?.maxFileBytes ? String(Math.round(t.maxFileBytes / 1024 / 1024)) : "";
        fillSyncProfileSelect(q("#syfe-od-scope-profile") as HTMLSelectElement, syncProfiles.profiles, t?.scopeId || syncProfiles.defaultId);
        taOf("#syfe-od-include").value = t?.includeRules || "";
        taOf("#syfe-od-exclude").value = t?.excludeRules || "";
        refreshRunButtons();
    };

    const setReport = (text: string): void => {
        reportEl.textContent = text;
        if (!text) setConflictCopies([]);
    };

    const collectEditor = (): OdSyncTask => {
        const existing = cur();
        const maxMb = Math.max(0, Math.floor(Number(inputOf("#syfe-od-maxmb").value) || 0));
        const base: OdSyncTask = {
            id: existing?.id || newTaskId(),
            name: inputOf("#syfe-od-name").value.trim() || "同步任务",
            localRoot: existing?.localRoot,
            localRootDesktop: existing?.localRootDesktop,
            localRootMobile: existing?.localRootMobile,
            remotePath: inputOf("#syfe-od-remote").value.trim(),
            direction: ((q("#syfe-od-dir") as HTMLSelectElement).value || "both") as OdSyncTask["direction"],
            includeRules: taOf("#syfe-od-include").value,
            excludeRules: taOf("#syfe-od-exclude").value,
            autoMinutes: Math.max(0, Math.floor(Number(inputOf("#syfe-od-auto").value) || 0)),
            liveSync: inputOf("#syfe-od-live").checked,
            autoMergeText: inputOf("#syfe-od-auto-merge").checked,
            mirrorDeletes: inputOf("#syfe-od-mirror-deletes").checked || undefined,
            maxFileBytes: maxMb > 0 ? maxMb * 1024 * 1024 : undefined,
            scopeId: (q("#syfe-od-scope-profile") as HTMLSelectElement).value !== "__new__"
                ? (q("#syfe-od-scope-profile") as HTMLSelectElement).value || undefined
                : undefined,
            lastSyncTs: existing?.lastSyncTs,
        };
        // 与局域网同步同一套盘符映射：桌面端 E:\x ↔ 移动端 /external/sync/E/x
        return applyDeviceRoot(base, inputOf("#syfe-od-root").value.trim(), {mirrorPeer: true});
    };

    const saveCurrent = async (silent = false): Promise<boolean> => {
        const t = collectEditor();
        for (const [label, text] of [["白名单", t.includeRules], ["黑名单", t.excludeRules]] as Array<[string, string]>) {
            const bad = validateSyncRuleText(text).invalid[0];
            if (bad) {
                showMessage(`${label}规则无效: ${bad.raw}（${bad.reason}）`, 4000, "error");
                return false;
            }
        }
        if (!deviceLocalRoot(t) || !t.remotePath) {
            showMessage("请填写本端目录与 OneDrive 远端目录", 3000, "error");
            return false;
        }
        // 移动端读不到盘符/共享存储,只允许工作空间内路径(如 /data/...、/external)
        const deviceRoot = deviceLocalRoot(t);
        if (isMobileFrontend() && !/^\//.test(deviceRoot)) {
            showMessage("移动端本端目录须为工作空间内路径(如 /data/笔记、/external)或共享文件夹路径(如 shared://Download/SiYuan)", 4000, "error");
            return false;
        }
        const idx = tasks.findIndex(x => x.id === t.id);
        if (idx >= 0) tasks[idx] = t; else tasks.push(t);
        currentId = t.id;
        if (legacyProfilesDirty) {
            const saved = await persistSyncProfiles(plugin, syncProfiles.profiles, syncProfiles.defaultId);
            syncProfiles = saved;
            legacyProfilesDirty = false;
        }
        await saveOdSyncTasks(plugin, tasks);
        startOdLiveSync(plugin);
        renderTasks();
        if (!silent) showMessage("任务已保存", 2000, "info");
        return true;
    };

    const withTask = (fn: (t: OdSyncTask) => Promise<void>): (() => void) => {
        return () => {
            if (syncing) return;
            if (!isOneDriveConfigured()) {
                showMessage("请先在设置 → OneDrive 完成账号授权", 4000, "error");
                return;
            }
            if (odAuthNeedsReauth()) {
                showMessage(getOdAuthIssue()?.message || "OneDrive 授权已失效,请重新授权", 6000, "error");
                return;
            }
            void (async () => {
                syncing = true;
                refreshRunButtons();
                try {
                    if (!(await saveCurrent(true))) return;
                    const t = cur();
                    if (!t) return;
                    await fn(t);
                } catch (e) {
                    statusEl.textContent = "";
                    setReport(`失败: ${(e as Error)?.message || e}`);
                } finally {
                    syncing = false;
                    refreshRunButtons();
                }
            })();
        };
    };

    const stateHandler = (): void => refreshRunButtons();
    window.addEventListener(OD_SYNC_STATE_EVENT, stateHandler);
    const storageHandler = (e: StorageEvent): void => {
        if (!e.key || e.key === OD_SYNC_STATE_KEY) {
            reloadOdSyncStates();
            refreshRunButtons();
        }
    };
    window.addEventListener("storage", storageHandler);
    const originalDestroy = dialog.destroy.bind(dialog);
    (dialog as any).destroy = (): void => {
        window.removeEventListener(OD_SYNC_STATE_EVENT, stateHandler);
        window.removeEventListener("storage", storageHandler);
        originalDestroy();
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

    // 本端目录:桌面端弹系统文件夹选择器;移动端列出 /data/ 下的笔记本目录
    q("#syfe-od-pick-root").addEventListener("click", () => {
        void (async () => {
            if (isMobileFrontend()) {
                openMobileRootPicker(inputOf("#syfe-od-root").value.trim(), (path) => {
                    inputOf("#syfe-od-root").value = path;
                });
                return;
            }
            const picked = await showOpenDialog({
                properties: ["openDirectory"],
                title: "选择本端同步目录",
                defaultPath: inputOf("#syfe-od-root").value.trim() || undefined,
            });
            if (picked) inputOf("#syfe-od-root").value = picked;
        })();
    });

    // 远端目录:复用 OneDrive 目录浏览器,避免手输 onedrive:// 路径拼错
    q("#syfe-od-pick-remote").addEventListener("click", () => {
        openOneDriveDialog({
            title: "选择 OneDrive 远端目录",
            plugin,
            onPicked: (vPath) => {
                inputOf("#syfe-od-remote").value = vPath;
                showMessage(`已选择远端目录:${vPath}(记得点「保存任务」)`, 3500, "info");
            },
        });
    });

    q("#syfe-od-new").addEventListener("click", () => {
        const t: OdSyncTask = {
            id: newTaskId(),
            name: "同步任务",
            localRoot: "",
            remotePath: "",
            direction: "both",
            includeRules: "",
            excludeRules: DEFAULT_SYNC_EXCLUDE_RULES,
        };
        tasks.push(t);
        currentId = t.id;
        renderTasks();
        fillEditor();
    });

    q("#syfe-od-del").addEventListener("click", () => {
        if (!cur()) return;
        tasks = tasks.filter(t => t.id !== currentId);
        currentId = tasks[0]?.id || "";
        void saveOdSyncTasks(plugin, tasks);
        renderTasks();
        fillEditor();
        setReport("");
    });

    // 同步内容配置：任务只引用 id；「新建…」立即生成一份空配置并选中
    q("#syfe-od-scope-profile").addEventListener("change", () => {
        const select = q("#syfe-od-scope-profile") as HTMLSelectElement;
        if (select.value !== "__new__") return;
        void (async () => {
            const result = await createSyncProfileInteractive(plugin, syncProfiles.profiles, syncProfiles.defaultId);
            syncProfiles = {profiles: result.profiles, defaultId: result.defaultId};
            fillSyncProfileSelect(select, syncProfiles.profiles, result.created?.id || syncProfiles.defaultId);
        })();
    });
    q("#syfe-od-scope-new").addEventListener("click", () => {
        void (async () => {
            const result = await createSyncProfileInteractive(plugin, syncProfiles.profiles, syncProfiles.defaultId);
            syncProfiles = {profiles: result.profiles, defaultId: result.defaultId};
            const select = q("#syfe-od-scope-profile") as HTMLSelectElement;
            fillSyncProfileSelect(select, syncProfiles.profiles, result.created?.id || syncProfiles.defaultId);
        })();
    });
    q("#syfe-od-scope-edit").addEventListener("click", () => {
        void (async () => {
            const select = q("#syfe-od-scope-profile") as HTMLSelectElement;
            const profile = syncProfiles.profiles.find(item => item.id === select.value);
            if (!profile) return;
            syncProfiles = await editSyncProfileInteractive(plugin, syncProfiles.profiles, syncProfiles.defaultId, profile);
            fillSyncProfileSelect(select, syncProfiles.profiles, profile.id);
        })();
    });

    q("#syfe-od-save").addEventListener("click", () => void saveCurrent());

    q("#syfe-od-reset").addEventListener("click", () => {
        if (syncing) return;
        const t = cur();
        if (!t) return;
        confirm(
            "重置同步基线",
            `只清空任务「${t.name || t.id}」的比对基线，不删除本机或 OneDrive 上的任何文件。` +
            "重置后下次「预览差异」会把云端文件当作首次同步重新比对；适合本端目录刚换过、或本地只剩极少数文件的情况。",
            () => {
                void (async () => {
                    await clearSyncBaseline(plugin, t.id);
                    t.lastSyncTs = 0;
                    await saveOdSyncTasks(plugin, tasks);
                    statusEl.textContent = "基线已重置，请先「预览差异」再同步";
                    setReport("基线已清空。现在可以预览差异；若本地目录为空、云端有文件，会全部列为待拉取。");
                    showMessage("同步基线已重置（未删除任何文件）", 3000, "info");
                })();
            },
            () => {},
        );
    });

    q("#syfe-od-preview").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "比对中...";
        const report = await previewOdSyncTask(plugin, t, msg => (statusEl.textContent = msg));
        statusEl.textContent = "差异预览(未做任何修改)";
        setReport(formatReport(report));
        setConflictCopies((report as any).conflictCopies);
    }));

    // 云端独有：只读扫描远端清单，勾选后单向拉取；不在面板里做全量同步
    q("#syfe-od-missing").addEventListener("click", () => {
        if (syncing) return;
        if (!isOneDriveConfigured()) {
            showMessage("请先在设置 → OneDrive 完成账号授权", 4000, "error");
            return;
        }
        if (odAuthNeedsReauth()) {
            showMessage(getOdAuthIssue()?.message || "OneDrive 授权已失效,请重新授权", 6000, "error");
            return;
        }
        void (async () => {
            syncing = true;
            refreshRunButtons();
            try {
                if (!(await saveCurrent(true))) return;
                const t = cur();
                if (!t) return;
                openOdRemoteOnlyDialog(plugin, t, {
                    onDownloaded: async () => {
                        t.lastSyncTs = Date.now();
                        await saveOdSyncTasks(plugin, tasks);
                        refreshRunButtons();
                    },
                });
            } finally {
                syncing = false;
                refreshRunButtons();
            }
        })();
    });

    q("#syfe-od-run").addEventListener("click", withTask(async (t) => {
        statusEl.textContent = "同步中...";
        const report = await runOdSyncTask(plugin, t, false, msg => (statusEl.textContent = msg));
        if (report.cancelled) {
            const paused = getOdSyncState(t.id)?.phase === "paused";
            statusEl.textContent = paused
                ? "已暂停，可点「继续同步」接着跑"
                : "已取消，已完成部分保留";
            setReport(formatReport(report, paused ? "paused" : "cancelled"));
            setConflictCopies((report as any).conflictCopies);
        } else {
            t.lastSyncTs = Date.now();
            await saveOdSyncTasks(plugin, tasks);
            statusEl.textContent = `同步完成 ${new Date().toLocaleTimeString()}`;
            setReport(formatReport(report));
            setConflictCopies((report as any).conflictCopies);
        }
    }));

    q("#syfe-od-pause").addEventListener("click", () => {
        if (!currentId) return;
        if (!pauseOdSyncTask(currentId)) {
            showMessage("当前没有正在运行的同步任务", 2500, "info");
            return;
        }
        statusEl.textContent = "正在暂停：当前文件完成后停止…";
    });

    q("#syfe-od-cancel").addEventListener("click", () => {
        if (!currentId) return;
        if (!cancelOdSyncTask(currentId)) {
            showMessage("当前没有正在运行的同步任务", 2500, "info");
            return;
        }
        statusEl.textContent = "正在取消：当前文件完成后停止…";
    });

    mergeConflictsBtn.addEventListener("click", () => {
        const t = cur();
        if (!t) return;
        if (!pendingConflictCopies.length) {
            showMessage("当前报告里没有可合并的冲突副本", 2500, "info");
            return;
        }
        openSyncConflictMergeDialog({
            localRoot: deviceLocalRoot(t),
            entries: pendingConflictCopies,
            onResolved: (entry) => {
                setConflictCopies(pendingConflictCopies.filter(item => item !== entry));
            },
            onAllResolved: () => setConflictCopies([]),
        });
    });

    // 报告文本(与局域网同步同款分类;从 report 对象本地拼装,避免引 lan-sync 的展示函数)
    function formatReport(report: {pushed: string[]; pulled: string[]; deletedRemote: string[]; remoteDeleted: string[]; deletedLocal?: string[]; conflicts: string[]; conflictCopies: string[]; skipped: string[]}, outcome?: "paused" | "cancelled"): string {
        const lines: string[] = [];
        const push = (label: string, list: string[]) => {
            if (list.length === 0) return;
            lines.push(`${label}(${list.length}):`);
            for (const it of list.slice(0, 50)) lines.push("  " + it);
            if (list.length > 50) lines.push(`  … 共 ${list.length} 条`);
        };
        push("推送云端", report.pushed);
        push("拉取本地", report.pulled);
        push("已提交云端删除", report.deletedRemote);
        push("云端已删除(本地保留)", report.remoteDeleted);
        push("已删除本机(云端已删)", report.deletedLocal || []);
        push("冲突已留副本", report.conflictCopies);
        push("自动合并", (report as any).autoMerged || []);
        push("冲突跳过", report.conflicts);
        push("其他跳过", report.skipped);
        if (lines.length === 0) lines.push("两侧已一致,无需同步");
        if (outcome === "paused") lines.unshift("已暂停:以下为暂停前完成的部分");
        else if (outcome === "cancelled") lines.unshift("已取消:以下为取消前完成的部分");
        return lines.join("\n");
    }

    renderTasks();
    fillEditor();
}
