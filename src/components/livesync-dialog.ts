// Self-hosted LiveSync 设置与操作面板（CouchDB 远程同步）。
import {Dialog, showMessage} from "siyuan";
import {
    buildLivesyncSetupUri,
    clearLivesyncState,
    getLivesyncRuntimeStatus,
    importLivesyncSetupUri,
    listLivesyncConflicts,
    listLivesyncHistory,
    listLivesyncLog,
    loadLivesyncConfig,
    resolveLivesyncConflict,
    restoreLivesyncHistory,
    restartLivesyncRuntime,
    runLivesyncSync,
    saveLivesyncConfig,
    testLivesyncConnection,
    type LivesyncSettings,
} from "../api/livesync";

function esc(s: any): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTime(ts: number): string {
    if (!ts) return "—";
    try {
        return new Date(ts).toLocaleString();
    } catch {
        return String(ts);
    }
}

export async function openLivesyncDialog(plugin: any): Promise<void> {
    const settings = await loadLivesyncConfig();
    const dialog = new Dialog({
        title: "Self-hosted LiveSync（CouchDB 远程同步）",
        width: "880px",
        height: "760px",
        content: `
            <div class="b3-dialog__content syfe-livesync">
                <div class="syfe-gitrepo__sec">
                    <div class="syfe-gitrepo__field"><span>启用自动同步</span><input type="checkbox" class="b3-switch" id="syfe-ls-enabled" /></div>
                    <div class="syfe-gitrepo__field"><span>CouchDB 地址</span><input class="b3-text-field" id="syfe-ls-url" placeholder="http://127.0.0.1:5984" /></div>
                    <div class="syfe-gitrepo__field"><span>数据库名</span><input class="b3-text-field" id="syfe-ls-db" placeholder="siyuan-virtual-tree" /></div>
                    <div class="syfe-gitrepo__field">
                        <span>认证方式</span>
                        <select class="b3-select" id="syfe-ls-auth">
                            <option value="basic">Basic（用户名 / 密码）</option>
                            <option value="bearer">Bearer 令牌</option>
                        </select>
                    </div>
                    <div class="syfe-gitrepo__field"><span>用户名</span><input class="b3-text-field" id="syfe-ls-user" autocomplete="username" /></div>
                    <div class="syfe-gitrepo__field"><span>密码</span><input class="b3-text-field" id="syfe-ls-pass" type="password" autocomplete="current-password" /></div>
                    <div class="syfe-gitrepo__field"><span>访问令牌</span><input class="b3-text-field" id="syfe-ls-token" type="password" placeholder="Bearer 认证时使用，可留空" /></div>
                    <div class="syfe-gitrepo__field"><span>自定义请求头</span><textarea class="b3-text-field" id="syfe-ls-headers" rows="2" placeholder="每行 Name: value，如 CF-Access-Client-Id: xxx；附加到全部 CouchDB 请求，Host/Content-Length 等传输头自动忽略" style="flex:1"></textarea></div>
                    <div class="syfe-gitrepo__field">
                        <span>同步方向</span>
                        <select class="b3-select" id="syfe-ls-dir">
                            <option value="both">双向</option>
                            <option value="push">仅推送（本机 → CouchDB）</option>
                            <option value="pull">仅拉取（CouchDB → 本机）</option>
                        </select>
                    </div>
                    <div class="syfe-gitrepo__field">
                        <span>冲突策略</span>
                        <select class="b3-select" id="syfe-ls-policy">
                            <option value="keep-both">保留两者（本机留冲突副本并同步到远端）</option>
                            <option value="prefer-local">本机优先</option>
                            <option value="prefer-remote">远端优先</option>
                            <option value="manual">手动解决（在下方冲突区选择）</option>
                        </select>
                    </div>
                </div>
                <div class="syfe-gitrepo__sec">
                    <div class="syfe-gitrepo__field"><span>端到端加密</span><input type="checkbox" class="b3-switch" id="syfe-ls-e2ee" /></div>
                    <div class="syfe-gitrepo__field"><span>加密口令</span><input class="b3-text-field" id="syfe-ls-passphrase" type="password" placeholder="开启 E2EE 时必填，只保存在本机配置" /></div>
                    <div class="syfe-gitrepo__field"><span>自动同步间隔(秒)</span><input class="b3-text-field" id="syfe-ls-interval" type="number" min="0" step="1" placeholder="0 = 仅手动 / 实时监听" /></div>
                    <div class="syfe-gitrepo__field"><span>实时监听改动</span><input type="checkbox" class="b3-switch" id="syfe-ls-watch" /></div>
        <div class="syfe-gitrepo__field"><span>远端变更监听</span>
            <select class="b3-select" id="syfe-ls-changefeed">
                <option value="poll">按同步间隔轮询（默认）</option>
                <option value="longpoll">CouchDB _changes 长轮询（实时）</option>
            </select>
        </div>
                    <div class="syfe-gitrepo__field"><span>同步隐藏配置</span><input type="checkbox" class="b3-switch" id="syfe-ls-hidden" /></div>
                    <div class="syfe-gitrepo__field"><span>同步范围</span><textarea class="b3-text-field" id="syfe-ls-include" rows="2" placeholder="每行/逗号一条工作空间相对路径或通配，如 data/笔记/**；留空 = 整个 data" style="flex:1"></textarea></div>
                    <div class="syfe-gitrepo__field"><span>排除规则</span><textarea class="b3-text-field" id="syfe-ls-exclude" rows="2" placeholder="每行一条正则，匹配工作空间相对路径（/ 分隔）；.sy 文件始终排除" style="flex:1"></textarea></div>
                    <div class="syfe-gitrepo__field"><span>单文件上限(MB)</span><input class="b3-text-field" id="syfe-ls-maxsize" type="number" min="1" max="500" step="1" /></div>
                    <div class="syfe-gitrepo__field"><span>历史保留(每个文件)</span><input class="b3-text-field" id="syfe-ls-historykeep" type="number" min="0" max="200" step="1" /></div>
                    <div class="syfe-gitrepo__field"><span>设备名称</span><input class="b3-text-field" id="syfe-ls-device" placeholder="冲突副本与日志里区分设备；留空用主机名" /></div>
                </div>
                <div class="syfe-gitrepo__hint">
                    连接自建 CouchDB（或兼容服务，需在该服务开启 CORS 允许思源访问）。文件按路径编码为文档；
                    开启 E2EE 后内容用口令做 AES-256-GCM 加密封装。<b>绝不修改 .sy 文件</b>（始终排除）；
                    历史版本与同步状态保存在库外存储目录 livesync 下。Setup URI 含密码/口令，请妥善保管。
                </div>
                <div class="syfe-gitrepo__actions">
                    <button class="b3-button b3-button--text" id="syfe-ls-save">保存设置</button>
                    <button class="b3-button b3-button--text" id="syfe-ls-test">测试连接</button>
                    <button class="b3-button b3-button--outline" id="syfe-ls-sync">立即同步</button>
                    <button class="b3-button b3-button--text" id="syfe-ls-toggle">启用/暂停自动同步</button>
                    <button class="b3-button b3-button--text" id="syfe-ls-suspend">挂起/恢复所有同步</button>
                    <button class="b3-button b3-button--text" id="syfe-ls-clear">清空同步状态</button>
                </div>
                <div class="syfe-gitrepo__status" id="syfe-ls-status"></div>
                <pre class="syfe-lansync__report" id="syfe-ls-report"></pre>
                <div class="syfe-gitrepo__sec">
                    <div class="syfe-gitrepo__field"><span>Setup URI</span><textarea class="b3-text-field" id="syfe-ls-uri" rows="2" placeholder="导出后显示在这里；也可粘贴他人给的 Setup URI 再点「导入并应用」" style="flex:1"></textarea></div>
                    <div class="syfe-gitrepo__field"><span>一次性口令</span><input class="b3-text-field" id="syfe-ls-setup-pass" type="password" placeholder="导出时可加密 URI；导入加密 URI 时填写" /></div>
                    <div class="syfe-gitrepo__actions">
                        <button class="b3-button b3-button--text" id="syfe-ls-export">导出 Setup URI</button>
                        <button class="b3-button b3-button--text" id="syfe-ls-import">导入并应用</button>
                        <button class="b3-button b3-button--text" id="syfe-ls-refresh">刷新状态</button>
                    </div>
                </div>
                <div class="syfe-livesync__section">
                    <div class="syfe-livesync__title">待解决冲突</div>
                    <div id="syfe-ls-conflicts" class="syfe-livesync__list"></div>
                </div>
                <div class="syfe-livesync__section">
                    <div class="syfe-livesync__title">历史版本（本地库外存储，可恢复）</div>
                    <div id="syfe-ls-history" class="syfe-livesync__list"></div>
                </div>
                <div class="syfe-livesync__section">
                    <div class="syfe-livesync__title">同步日志</div>
                    <pre class="syfe-lansync__report" id="syfe-ls-log"></pre>
                </div>
            </div>`,
    });

    const q = (sel: string) => dialog.element.querySelector(sel) as HTMLElement;
    const input = (sel: string) => q(sel) as HTMLInputElement;
    const ta = (sel: string) => q(sel) as HTMLTextAreaElement;
    const sel = (sel: string) => q(sel) as HTMLSelectElement;

    const fillForm = (s: LivesyncSettings): void => {
        input("#syfe-ls-enabled").checked = !!s.enabled;
        input("#syfe-ls-url").value = s.remoteUrl || "";
        input("#syfe-ls-db").value = s.database || "";
        sel("#syfe-ls-auth").value = s.authMode || "basic";
        input("#syfe-ls-user").value = s.username || "";
        input("#syfe-ls-pass").value = s.password || "";
        input("#syfe-ls-token").value = s.token || "";
        ta("#syfe-ls-headers").value = s.customHeaders || "";
        sel("#syfe-ls-dir").value = s.direction || "both";
        sel("#syfe-ls-policy").value = s.conflictPolicy || "keep-both";
        input("#syfe-ls-e2ee").checked = !!s.e2ee;
        input("#syfe-ls-passphrase").value = s.passphrase || "";
        input("#syfe-ls-interval").value = String(s.syncIntervalSec ?? 60);
        input("#syfe-ls-watch").checked = !!s.liveWatch;
        sel("#syfe-ls-changefeed").value = s.changesFeedMode === "longpoll" ? "longpoll" : "poll";
        input("#syfe-ls-hidden").checked = !!s.syncHiddenFiles;
        ta("#syfe-ls-include").value = s.includePaths || "";
        ta("#syfe-ls-exclude").value = s.excludeRules || "";
        input("#syfe-ls-maxsize").value = String(s.maxFileSizeMb ?? 20);
        input("#syfe-ls-historykeep").value = String(s.historyKeep ?? 20);
        input("#syfe-ls-device").value = s.deviceName || "";
    };

    const collect = (): LivesyncSettings => ({
        enabled: input("#syfe-ls-enabled").checked,
        suspended: false,
        remoteUrl: input("#syfe-ls-url").value.trim(),
        database: input("#syfe-ls-db").value.trim(),
        authMode: sel("#syfe-ls-auth").value as any,
        username: input("#syfe-ls-user").value.trim(),
        password: input("#syfe-ls-pass").value,
        token: input("#syfe-ls-token").value,
        customHeaders: ta("#syfe-ls-headers").value,
        e2ee: input("#syfe-ls-e2ee").checked,
        passphrase: input("#syfe-ls-passphrase").value,
        direction: sel("#syfe-ls-dir").value as any,
        conflictPolicy: sel("#syfe-ls-policy").value as any,
        syncIntervalSec: Number(input("#syfe-ls-interval").value) || 0,
        liveWatch: input("#syfe-ls-watch").checked,
        changesFeedMode: sel("#syfe-ls-changefeed").value === "longpoll" ? "longpoll" : "poll",
        syncHiddenFiles: input("#syfe-ls-hidden").checked,
        includePaths: ta("#syfe-ls-include").value,
        excludeRules: ta("#syfe-ls-exclude").value,
        maxFileSizeMb: Number(input("#syfe-ls-maxsize").value) || 20,
        historyKeep: Number(input("#syfe-ls-historykeep").value) || 0,
        deviceName: input("#syfe-ls-device").value.trim(),
    });

    const setStatus = (text: string, isError = false): void => {
        const el = q("#syfe-ls-status");
        el.textContent = text;
        el.classList.toggle("syfe-livesync__status--error", isError);
    };

    const renderRuntime = (): void => {
        const rt = getLivesyncRuntimeStatus();
        const flags = [
            rt.enabled ? "自动同步开" : "自动同步关",
            rt.suspended ? "已挂起" : "未挂起",
            rt.feeding
                ? `长轮询中${rt.changesFeedSeq !== null && rt.changesFeedSeq !== undefined ? ` #${rt.changesFeedSeq}` : ""}${rt.changesFeedErrors ? `（错误 ${rt.changesFeedErrors}）` : ""}`
                : rt.running ? (rt.polling ? "轮询中" : "运行中") : "未运行",
            rt.watching ? "实时监听中" : "未监听",
            rt.lastSyncAt ? `上次同步 ${fmtTime(rt.lastSyncAt)}` : "尚未同步",
            rt.lastError ? `最近错误：${rt.lastError}` : "",
            rt.changesFeedLastError ? `长轮询错误：${rt.changesFeedLastError}` : "",
        ].filter(Boolean);
        setStatus(flags.join(" · "), !!(rt.lastError || rt.changesFeedLastError));
    };

    const renderReport = (): void => {
        const rt = getLivesyncRuntimeStatus();
        const rep = rt.lastReport;
        if (!rep) {
            q("#syfe-ls-report").textContent = "还没有同步记录。";
            return;
        }
        const lines = [
            `结果：${rep.ok ? "成功" : "失败"}${rep.error ? `（${rep.error}）` : ""}  触发：${rep.trigger || "manual"}  耗时：${Math.max(0, (rep.finishedAt || 0) - (rep.startedAt || 0))}ms`,
            `扫描：本地 ${rep.scannedLocal ?? 0} / 远端 ${rep.scannedRemote ?? 0}`,
            `推送 ${rep.pushed ?? 0}  拉取 ${rep.pulled ?? 0}  删远端 ${rep.deletedRemote ?? 0}  删本地 ${rep.deletedLocal ?? 0}  冲突 ${rep.conflicts ?? 0}  待解决 ${rep.pendingConflicts ?? 0}  跳过 ${rep.skipped ?? 0}`,
        ];
        for (const it of (rep.items || []).slice(0, 60)) {
            lines.push(`  [${it.action}] ${it.path}${it.detail ? ` — ${it.detail}` : ""}`);
        }
        if ((rep.items || []).length > 60) lines.push(`  … 还有 ${rep.items.length - 60} 项`);
        q("#syfe-ls-report").textContent = lines.join("\n");
    };

    const renderConflicts = async (): Promise<void> => {
        const list = await listLivesyncConflicts();
        const el = q("#syfe-ls-conflicts");
        if (!list.length) {
            el.innerHTML = `<div class="syfe-livesync__empty">没有待解决冲突</div>`;
            return;
        }
        el.innerHTML = list.map((c) => `
            <div class="syfe-livesync__row" data-id="${esc(c.id)}">
                <div class="syfe-livesync__row-main">
                    <div class="syfe-livesync__path">${esc(c.path)}</div>
                    <div class="syfe-livesync__meta">${esc(c.reason)} · ${fmtTime(c.createdAt)} · 本地${c.localExists ? "有" : "无"} / 远端${c.remoteExists ? "有" : "无"}</div>
                </div>
                <div class="syfe-livesync__row-actions">
                    <button class="b3-button b3-button--text" data-act="local">采用本机</button>
                    <button class="b3-button b3-button--text" data-act="remote">采用远端</button>
                    <button class="b3-button b3-button--text" data-act="both">保留两者</button>
                </div>
            </div>`).join("");
    };

    const renderHistory = async (): Promise<void> => {
        const list = await listLivesyncHistory();
        const el = q("#syfe-ls-history");
        if (!list.length) {
            el.innerHTML = `<div class="syfe-livesync__empty">还没有历史版本</div>`;
            return;
        }
        el.innerHTML = list.slice(0, 50).map((h) => `
            <div class="syfe-livesync__row" data-id="${esc(h.id)}">
                <div class="syfe-livesync__row-main">
                    <div class="syfe-livesync__path">${esc(h.path)}</div>
                    <div class="syfe-livesync__meta">${esc(h.reason)} · ${fmtTime(h.savedAt)} · ${h.size} B</div>
                </div>
                <div class="syfe-livesync__row-actions">
                    <button class="b3-button b3-button--text" data-act="restore">恢复</button>
                </div>
            </div>`).join("");
    };

    const renderLog = async (): Promise<void> => {
        const list = await listLivesyncLog(30);
        q("#syfe-ls-log").textContent = list.length
            ? list.map((l) => `[${new Date(l.at).toLocaleTimeString()}] ${l.level.toUpperCase()} ${l.message}`).join("\n")
            : "暂无日志";
    };

    const refreshAll = async (): Promise<void> => {
        renderRuntime();
        renderReport();
        await Promise.all([renderConflicts(), renderHistory(), renderLog()]);
    };

    fillForm(settings);
    await refreshAll();

    q("#syfe-ls-test").addEventListener("click", async () => {
        setStatus("正在测试 CouchDB 连接…");
        const result = await testLivesyncConnection(collect());
        if (result.ok) {
            setStatus(`连接成功：${result.database}（${result.docCount ?? 0} 个文档${result.created ? "，已新建数据库" : ""}）`);
            showMessage("CouchDB 连接成功", 2500, "info");
        } else {
            setStatus(`连接失败：${result.error || "未知错误"}`, true);
            showMessage(`连接失败：${result.error || "未知错误"}`, 4000, "error");
        }
        await renderLog();
    });

    q("#syfe-ls-save").addEventListener("click", async () => {
        const saved = await saveLivesyncConfig(collect());
        restartLivesyncRuntime(plugin, saved);
        setStatus("设置已保存并应用。");
        showMessage("LiveSync 设置已保存", 2200, "info");
        renderRuntime();
    });

    q("#syfe-ls-sync").addEventListener("click", async () => {
        const saved = await saveLivesyncConfig(collect());
        restartLivesyncRuntime(plugin, saved);
        setStatus("正在同步…");
        const rep = await runLivesyncSync({settings: saved, trigger: "manual"});
        if (rep.ok) showMessage(`LiveSync 同步完成：推送 ${rep.pushed}，拉取 ${rep.pulled}`, 2600, "info");
        else showMessage(`LiveSync 同步失败：${rep.error || "未知错误"}`, 4200, "error");
        await refreshAll();
    });

    q("#syfe-ls-toggle").addEventListener("click", async () => {
        const cfg = collect();
        cfg.enabled = !cfg.enabled;
        cfg.suspended = false;
        const saved = await saveLivesyncConfig(cfg);
        restartLivesyncRuntime(plugin, saved);
        input("#syfe-ls-enabled").checked = saved.enabled;
        setStatus(saved.enabled ? "已启用自动同步。" : "已暂停自动同步（手动同步仍可用）。");
        renderRuntime();
    });

    q("#syfe-ls-suspend").addEventListener("click", async () => {
        const cur = await loadLivesyncConfig();
        const cfg = collect();
        cfg.suspended = !cur.suspended;
        const saved = await saveLivesyncConfig({...cfg, suspended: cfg.suspended});
        restartLivesyncRuntime(plugin, saved);
        setStatus(saved.suspended ? "已挂起所有同步（自动/实时/手动均跳过启动）。" : "已恢复同步。");
        renderRuntime();
    });

    q("#syfe-ls-clear").addEventListener("click", async () => {
        if (!window.confirm("确定清空本机的 LiveSync 同步状态与待解决冲突吗？不会删除本地文件与远端文档，下次同步会当作首次同步重新比对。")) return;
        await clearLivesyncState();
        setStatus("已清空同步状态。");
        await refreshAll();
    });

    q("#syfe-ls-export").addEventListener("click", async () => {
        try {
            const uri = await buildLivesyncSetupUri(collect(), input("#syfe-ls-setup-pass").value);
            ta("#syfe-ls-uri").value = uri;
            setStatus("Setup URI 已生成（如包含密码/口令，请勿公开分享）。");
        } catch (e: any) {
            setStatus(`生成 Setup URI 失败：${e?.message || String(e)}`, true);
        }
    });

    q("#syfe-ls-import").addEventListener("click", async () => {
        const uri = ta("#syfe-ls-uri").value.trim();
        if (!uri) {
            setStatus("请先粘贴 Setup URI。", true);
            return;
        }
        try {
            const imported = await importLivesyncSetupUri(uri, input("#syfe-ls-setup-pass").value);
            fillForm(imported);
            setStatus("Setup URI 已导入并应用。");
            showMessage("LiveSync 配置已导入", 2400, "info");
            await refreshAll();
        } catch (e: any) {
            setStatus(`导入 Setup URI 失败：${e?.message || String(e)}`, true);
            showMessage(`导入失败：${e?.message || String(e)}`, 3800, "error");
        }
    });

    q("#syfe-ls-refresh").addEventListener("click", async () => {
        await refreshAll();
    });

    q("#syfe-ls-conflicts").addEventListener("click", async (ev) => {
        const target = ev.target as HTMLElement;
        const btn = target.closest("[data-act]") as HTMLElement | null;
        if (!btn) return;
        const row = target.closest("[data-id]") as HTMLElement | null;
        const id = row?.dataset?.id || "";
        const act = btn.dataset.act as "local" | "remote" | "both";
        if (!id || !act) return;
        btn.setAttribute("disabled", "true");
        const res = await resolveLivesyncConflict(id, act);
        if (res.ok) showMessage("冲突已解决", 2200, "info");
        else showMessage(`解决冲突失败：${res.error || "未知错误"}`, 3800, "error");
        await refreshAll();
    });

    q("#syfe-ls-history").addEventListener("click", async (ev) => {
        const target = ev.target as HTMLElement;
        const btn = target.closest("[data-act='restore']") as HTMLElement | null;
        if (!btn) return;
        const row = target.closest("[data-id]") as HTMLElement | null;
        const id = row?.dataset?.id || "";
        if (!id) return;
        btn.setAttribute("disabled", "true");
        const res = await restoreLivesyncHistory(id);
        if (res.ok) showMessage(`已恢复 ${res.path || ""}`, 2400, "info");
        else showMessage(`恢复失败：${res.error || "未知错误"}`, 3800, "error");
        await refreshAll();
    });
}