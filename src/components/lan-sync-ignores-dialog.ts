// 根目录 `.stignore` 忽略规则编辑器（参考 Syncthing `/rest/db/ignores` 与 Syncthing Android
// `FolderIgnoreList`：按任务读取 `{ignore, expanded, error}`，保存写入本端根目录 `.stignore`）。
//
// 编辑器支持 // 注释、! 取反、/ 根锚定、目录/、**、{a,b}、[0-9]、(?i)、(?d)（(?i)/?/字符类按 Unicode 码点匹配）、#include、#escape=，
// 提供相对路径命中测试与展开规则预览；保存后写入本机 `.stignore`（不会同步到对端），
// 仅当任务忽略规则语法为 glob（.stignore 风格）时生效。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {parseLanSyncTasks, type LanSyncTask} from "../api/lan-sync";
import {
    formatLanFolderIgnoresBrief,
    formatLanIgnoreTestResult,
    getLanFolderIgnores,
    saveLanFolderIgnores,
    testLanFolderIgnorePath,
    type LanFolderIgnores,
} from "../api/lan-sync-ignores";
import {attachDialogHost} from "../tabs/dialog-host-tab";

interface LanIgnoresDialogPlugin extends Plugin {
    app: any;
    name: string;
    config: any;
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function nowTime(): string {
    const d = new Date();
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 0.6.955：忽略规则弹窗存活且已挂载时允许异步 UI 写回。 */
export function lanIgnoresUiApplies(alive: boolean, connected: boolean): boolean {
    return alive === true && connected === true;
}

/** 0.6.955：忽略规则加载仅允许存活弹窗的最新一次请求写回。 */
export function lanIgnoresLoadApplies(alive: boolean, seq: number, latestSeq: number): boolean {
    return alive === true && seq === latestSeq;
}

/** 0.6.955：忽略规则保存结果提示仅在存活时执行；成功 info，失败 error。 */
export function lanIgnoresSaveFeedbackAction(alive: boolean, success: boolean): {show: boolean; level: "info" | "error" | null} {
    if (alive !== true) return {show: false, level: null};
    return {show: true, level: success === true ? "info" : "error"};
}

/** 测试用：0.6.955 忽略规则弹窗生命周期与加载/保存门控（8 项）。 */
export function lanIgnoresDialogLifecycle0955ForTest(): {ok: boolean; checks: Array<{name: string; pass: boolean; detail?: any}>} {
    const ok = lanIgnoresSaveFeedbackAction(true, true);
    const fail = lanIgnoresSaveFeedbackAction(true, false);
    const checks = [
        {name: "忽略规则弹窗存活且挂载时允许渲染写回", pass: lanIgnoresUiApplies(true, true) === true},
        {name: "忽略规则弹窗关闭或脱离文档后渲染写回跳过", pass: lanIgnoresUiApplies(false, true) === false && lanIgnoresUiApplies(true, false) === false},
        {name: "忽略规则加载存活且最新序号时允许写回", pass: lanIgnoresLoadApplies(true, 2, 2) === true},
        {name: "忽略规则加载关闭或旧序号晚到时不写回", pass: lanIgnoresLoadApplies(false, 2, 2) === false && lanIgnoresLoadApplies(true, 1, 2) === false},
        {name: "忽略规则保存成功存活提示 info", pass: ok.show === true && ok.level === "info"},
        {name: "忽略规则保存成功关闭后静默", pass: lanIgnoresSaveFeedbackAction(false, true).show === false && lanIgnoresSaveFeedbackAction(false, true).level === null},
        {name: "忽略规则保存失败存活提示 error", pass: fail.show === true && fail.level === "error"},
        {name: "忽略规则保存失败关闭后静默", pass: lanIgnoresSaveFeedbackAction(false, false).show === false && lanIgnoresSaveFeedbackAction(false, false).level === null},
    ];
    return {ok: checks.every(c => c.pass), checks};
}

export function openLanFolderIgnoresDialog(plugin: LanIgnoresDialogPlugin, initialTaskId?: string): Dialog {
    let tasks: LanSyncTask[] = parseLanSyncTasks(plugin.config?.lanSyncTasks);
    let currentTaskId = initialTaskId && tasks.some(t => t.id === initialTaskId) ? initialTaskId : (tasks[0]?.id || "");
    let current: LanFolderIgnores | null = null;
    let loading = false;
    let saving = false;
    let dirty = false;
    let loadSeq = 0;

    const content = `
        <div class="syfe-lanignores">
            <div class="syfe-lanignores__banner">
                <svg><use xlink:href="#iconFilter"></use></svg>
                <div>
                    <b>忽略规则（根目录 .stignore）</b>
                    <p>每行一条规则，支持 <code>// 注释</code>、<code>!</code> 取反、<code>/</code> 仅从根锚定、<code>目录/</code>、<code>**</code>、<code>{a,b}</code>、<code>[0-9]</code>、<code>(?i)</code>、<code>(?d)</code>、<code>#include 文件</code> 与 <code>#escape=字符</code>。与 一致按规则出现顺序匹配，<b>首条命中即生效</b>，<code>!规则</code> 例外需写在对应忽略规则之前；未锚定或多级路径的 <code>!</code> 规则会使被忽略目录不可直接跳过，扫描会继续下探以发现被重新包含的文件（CanSkipDir 语义）。保存后写入本端任务根目录的 <code>.stignore</code>（仅本机生效，不会同步到对端），实时同步会检测 .stignore 变化并触发重扫；仅当任务忽略规则语法为 glob（.stignore 风格）时生效。参考 /rest/db/ignores 与 安卓端 FolderIgnoreList。</p>
                </div>
            </div>
            <div class="syfe-lanignores__bar">
                <select class="b3-select" id="syfe-lanignores-task" title="选择要管理 .stignore 的同步任务"></select>
                <span class="syfe-lanignores__meta" id="syfe-lanignores-meta" data-ignore-meta></span>
            </div>
            <div class="syfe-lanignores__warn fn__none" id="syfe-lanignores-warn" data-ignore-warn></div>
            <textarea class="b3-text-field syfe-lanignores__editor" id="syfe-lanignores-editor" data-ignore-editor rows="13" spellcheck="false" placeholder="// 每行一条忽略规则（首条命中生效，例外规则在前），例如：&#10;// !keep.tmp&#10;// cache/&#10;// *.tmp"></textarea>
            <div class="syfe-lanignores__err fn__none" id="syfe-lanignores-err" data-ignore-error></div>
            <div class="syfe-lanignores__test">
                <input class="b3-text-field" id="syfe-lanignores-test-path" data-ignore-test-path placeholder="测试相对路径，例如 Tine/pages/foo.md" />
                <label class="syfe-lanignores__dir" title="按目录测试（目录路径可命中末尾带 / 的目录规则）">
                    <input type="checkbox" id="syfe-lanignores-test-dir" data-ignore-test-dir /> 目录
                </label>
                <button class="b3-button b3-button--outline" id="syfe-lanignores-test-btn" data-ignore-test-btn>
                    <svg><use xlink:href="#iconSearch"></use></svg>测试
                </button>
            </div>
            <div class="syfe-lanignores__testresult" id="syfe-lanignores-test-result" data-ignore-test-result></div>
            <details class="syfe-lanignores__details">
                <summary>展开后的有效规则（.stignore 与其 #include 文件）</summary>
                <pre id="syfe-lanignores-expanded" data-ignore-expanded></pre>
            </details>
            <div class="syfe-lanignores__status" id="syfe-lanignores-status" data-ignore-status></div>
            <div class="syfe-lanignores__foot">
                <span class="syfe-lanignores__foot-hint">保存会直接改写本端根目录 .stignore；留空保存会删除该文件。路径测试使用已保存的展开规则与任务黑名单（未保存修改请先保存后再测）。</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--outline" id="syfe-lanignores-reload" data-ignore-reload>
                    <svg><use xlink:href="#iconRefresh"></use></svg>重新读取
                </button>
                <button class="b3-button b3-button--outline" id="syfe-lanignores-save" data-ignore-save>
                    <svg><use xlink:href="#iconSave"></use></svg>保存 .stignore
                </button>
            </div>
        </div>`;

    const dialog = new Dialog({
        title: "忽略规则（.stignore）",
        width: "820px",
        height: "700px",
        content,
    });
    const root = dialog.element.querySelector(".syfe-lanignores") as HTMLElement;
    const taskSel = root.querySelector("#syfe-lanignores-task") as HTMLSelectElement;
    const metaEl = root.querySelector("#syfe-lanignores-meta") as HTMLElement;
    const warnEl = root.querySelector("#syfe-lanignores-warn") as HTMLElement;
    const editor = root.querySelector("#syfe-lanignores-editor") as HTMLTextAreaElement;
    const errEl = root.querySelector("#syfe-lanignores-err") as HTMLElement;
    const testPathInput = root.querySelector("#syfe-lanignores-test-path") as HTMLInputElement;
    const testDirCheck = root.querySelector("#syfe-lanignores-test-dir") as HTMLInputElement;
    const testBtn = root.querySelector("#syfe-lanignores-test-btn") as HTMLButtonElement;
    const testResultEl = root.querySelector("#syfe-lanignores-test-result") as HTMLElement;
    const expandedEl = root.querySelector("#syfe-lanignores-expanded") as HTMLElement;
    const statusEl = root.querySelector("#syfe-lanignores-status") as HTMLElement;
    const reloadBtn = root.querySelector("#syfe-lanignores-reload") as HTMLButtonElement;
    const saveBtn = root.querySelector("#syfe-lanignores-save") as HTMLButtonElement;
    let closed = false;
    const alive = (): boolean => !closed && !!dialog.element?.isConnected;
    const originalDestroy = dialog.destroy.bind(dialog);
    dialog.destroy = () => {
        if (closed) return;
        closed = true;
        loadSeq++;
        originalDestroy();
    };

    const taskOf = (id: string): LanSyncTask | undefined => tasks.find(t => t.id === id);

    const setStatus = (text: string, isError = false): void => {
        if (!lanIgnoresUiApplies(alive(), !!dialog.element?.isConnected)) return;
        statusEl.textContent = text || "";
        statusEl.classList.toggle("is-err", isError);
    };

    const renderTaskOptions = (): void => {
        tasks = parseLanSyncTasks(plugin.config?.lanSyncTasks);
        if (!tasks.length) {
            currentTaskId = "";
            taskSel.disabled = true;
            taskSel.innerHTML = `<option value="">（暂无同步任务）</option>`;
            return;
        }
        if (!tasks.some(t => t.id === currentTaskId)) currentTaskId = tasks[0].id;
        taskSel.disabled = false;
        taskSel.innerHTML = tasks.map(t => `<option value="${esc(t.id)}"${t.id === currentTaskId ? " selected" : ""}>${esc(t.name || t.id)}</option>`).join("");
    };

    const runTest = (): void => {
        const task = taskOf(currentTaskId);
        testResultEl.classList.remove("is-ignored", "is-allowed");
        if (!task) {
            testResultEl.textContent = "请选择同步任务";
            testResultEl.dataset.ignoreTestState = "unsupported";
            return;
        }
        if (!current) {
            testResultEl.textContent = "正在读取忽略规则…";
            testResultEl.dataset.ignoreTestState = "pending";
            return;
        }
        const result = testLanFolderIgnorePath(task, testPathInput.value, current.expanded, testDirCheck.checked);
        testResultEl.textContent = formatLanIgnoreTestResult(result);
        testResultEl.dataset.ignoreTestState = !result.supported ? "unsupported" : (result.ignored ? "ignored" : "allowed");
        if (result.supported && !result.reason) {
            testResultEl.classList.toggle("is-ignored", result.ignored);
            testResultEl.classList.toggle("is-allowed", !result.ignored);
        }
    };

    const renderInfo = (): void => {
        if (!lanIgnoresUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const task = taskOf(currentTaskId);
        const hasTask = !!task;
        editor.disabled = !hasTask || loading || saving;
        reloadBtn.disabled = !hasTask || loading || saving;
        saveBtn.disabled = !hasTask || loading || saving;
        testBtn.disabled = !hasTask || loading || !current || !current.stignoreEffective;
        if (!hasTask) {
            metaEl.textContent = "暂无同步任务，请先在局域网同步面板创建任务";
            warnEl.classList.add("fn__none");
            errEl.classList.add("fn__none");
            editor.value = "";
            expandedEl.textContent = "（无）";
            testResultEl.textContent = "";
            testResultEl.dataset.ignoreTestState = "";
            return;
        }
        if (loading) {
            metaEl.textContent = "读取中…";
        } else if (current) {
            metaEl.textContent = formatLanFolderIgnoresBrief(current);
            if (current.stignoreEffective) {
                warnEl.classList.add("fn__none");
                warnEl.textContent = "";
            } else {
                warnEl.classList.remove("fn__none");
                warnEl.textContent = "当前任务忽略规则语法不是 glob（.stignore 风格），根目录 .stignore 暂不生效；请在「编辑任务…」里把忽略规则改为 glob（.stignore 风格），或保存后在任务设置中切换。";
            }
            if (current.error) {
                errEl.classList.remove("fn__none");
                errEl.textContent = `读取/解析提示：${current.error}`;
            } else {
                errEl.classList.add("fn__none");
                errEl.textContent = "";
            }
            expandedEl.textContent = current.expanded.length ? current.expanded.join("\n") : "（无展开规则）";
        } else {
            metaEl.textContent = "未读取";
            warnEl.classList.add("fn__none");
            errEl.classList.add("fn__none");
            expandedEl.textContent = "（无）";
        }
        runTest();
    };

    const load = async (taskId: string, resetEditor: boolean): Promise<void> => {
        if (!lanIgnoresUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const seq = ++loadSeq;
        const task = taskOf(taskId);
        currentTaskId = taskId;
        if (!task) {
            current = null;
            loading = false;
            renderInfo();
            return;
        }
        loading = true;
        setStatus("正在读取 .stignore…");
        renderInfo();
        try {
            const res = await getLanFolderIgnores(task);
            if (!lanIgnoresLoadApplies(alive(), seq, loadSeq)) return;
            current = res;
            loading = false;
            if (resetEditor) {
                editor.value = res.raw;
                dirty = false;
            }
            setStatus(res.error ? `读取完成，但存在提示：${res.error}` : `已读取（${nowTime()}）`, !!res.error);
        } catch (e) {
            if (!lanIgnoresLoadApplies(alive(), seq, loadSeq)) return;
            current = null;
            loading = false;
            if (resetEditor) {
                editor.value = "";
                dirty = false;
            }
            setStatus(`读取失败：${(e as Error)?.message || e}`, true);
        }
        renderInfo();
    };

    const save = async (): Promise<void> => {
        if (saving || !lanIgnoresUiApplies(alive(), !!dialog.element?.isConnected)) return;
        const task = taskOf(currentTaskId);
        if (!task) return;
        saving = true;
        saveBtn.disabled = true;
        setStatus("正在保存 .stignore…");
        try {
            const res = await saveLanFolderIgnores(task, editor.value);
            if (!lanIgnoresUiApplies(alive(), !!dialog.element?.isConnected)) return;
            current = res;
            dirty = false;
            editor.value = res.raw;
            setStatus(res.error ? `已保存，但存在解析提示：${res.error}` : `已保存（${nowTime()}）`, !!res.error);
            const feedback = lanIgnoresSaveFeedbackAction(alive(), true);
            if (feedback.show) showMessage("已保存根目录 .stignore", 2500, feedback.level || "info");
        } catch (e) {
            if (!lanIgnoresUiApplies(alive(), !!dialog.element?.isConnected)) return;
            const msg = (e as Error)?.message || String(e);
            setStatus(`保存失败：${msg}`, true);
            const feedback = lanIgnoresSaveFeedbackAction(alive(), false);
            if (feedback.show) showMessage(`保存 .stignore 失败：${msg}`, 4000, feedback.level || "error");
        } finally {
            saving = false;
            renderInfo();
        }
    };

    taskSel.addEventListener("change", () => {
        const id = String(taskSel.value || "");
        if (!id) return;
        currentTaskId = id;
        void load(id, true);
    });
    editor.addEventListener("input", () => {
        dirty = true;
        setStatus("有未保存修改，点击「保存 .stignore」后生效");
    });
    testPathInput.addEventListener("input", () => runTest());
    testPathInput.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
            ev.preventDefault();
            runTest();
        }
    });
    testDirCheck.addEventListener("change", () => runTest());
    testBtn.addEventListener("click", () => runTest());
    reloadBtn.addEventListener("click", () => {
        void load(currentTaskId, true);
    });
    saveBtn.addEventListener("click", () => {
        void save();
    });

    renderTaskOptions();
    if (currentTaskId) void load(currentTaskId, true);
    else renderInfo();
    dialog.element.addEventListener("close", () => {
        loadSeq++;
    });
    return attachDialogHost(plugin, dialog, "lanFolderIgnores", "忽略规则");
}