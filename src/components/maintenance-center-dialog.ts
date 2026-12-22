// 维护运营中心：把库概况、库记录/版本、巡检清理、诊断运行、语音与媒体入口聚合成一个总控面板。
import {Dialog, showMessage} from "siyuan";
import {querySQL} from "../api/file";
import {loadVaultLog, recordVaultLog, changeCount, summarizeVaultLog, formatVaultLogTime} from "../utils/vault-log";
import {listSnapshots, createSnapshot, snapshotTitle} from "../utils/vault-snapshot";
import {getVersionStats} from "../version-control/file-versions";
import {openVaultLogDialog} from "./vault-log-dialog";
import {openVaultSnapshotDialog} from "./vault-snapshot-dialog";
import {openVaultLintDialog} from "./vault-lint-dialog";
import {openBrokenLinksDialog} from "./broken-links-dialog";
import {openUnlinkedFilesDialog} from "./unlinked-files-dialog";
import {openUnusedAttachmentsDialog} from "./unused-attachments-dialog";
import {openDuplicateAttachmentsDialog} from "./duplicate-attachments-dialog";
import {openAttachmentManagerDialog} from "./attachment-manager-dialog";
import {openEmptyDirsDialog} from "./empty-dirs-dialog";
import {openDocCleanDialog} from "./doc-clean-dialog";
import {openDocHighlightsDialog} from "./doc-highlights-dialog";
import {openTriageDialog} from "./triage-dialog";
import {openTrashDialog} from "./trash-dialog";
import {openDiagnosticsDialog} from "../extensions/diagnostics";
import {openDaemonDialog} from "./daemon-dialog";
import {openSqlConsoleDialog} from "./sql-console-dialog";
import {openStatusOrganizerDialog} from "./status-organizer-dialog";
import {openVoiceDialog} from "./voice-dialog";
import {openMediaRecorderDialog} from "./media-recorder-dialog";
import {openModelManagerDialog} from "./model-manager-dialog";
import {openMaintenanceOpsDialog} from "./maintenance-ops-dialog";

interface ToolItem {
    title: string;
    desc: string;
    action: () => void;
    accent?: string;
}

async function sqlCount(stmt: string): Promise<number> {
    try {
        const rows = await querySQL(stmt);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) return 0;
        return Number(row.c ?? Object.values(row)[0] ?? 0) || 0;
    } catch {
        return -1;
    }
}

function statCard(label: string, value: string, sub: string, id: string): string {
    return `<div class="syfe-maint__card" data-stat="${id}">
        <div class="syfe-maint__card-label">${label}</div>
        <div class="syfe-maint__card-value">${value}</div>
        <div class="syfe-maint__card-sub">${sub}</div>
    </div>`;
}

function toolCard(t: ToolItem): string {
    return `<button class="syfe-maint__tool" data-tool="${t.title}">
        <span class="syfe-maint__tool-title">${t.title}</span>
        <span class="syfe-maint__tool-desc">${t.desc}</span>
    </button>`;
}

export function openMaintenanceCenterDialog(plugin: any): void {
    const tools: ToolItem[] = [
        // 运维面板（对齐 my obsidian maintenance 模块）
        {title: "运维面板（概览/配置快照/空间/去重/体检/保养/设备配置包）", desc: "维护概览、工作空间配置快照校验与回滚、库空间体检、重复文件清理、挂载与同步体检、定期保养计划、插件基线与设备配置包", action: () => openMaintenanceOpsDialog(plugin, "overview")},
        // 记录与版本
        {title: "库变更日志", desc: "全库文件新增/修改/删除/重命名时间线，支持搜索、类型筛选、导出 JSON/Markdown", action: () => void openVaultLogDialog(plugin)},
        {title: "库快照", desc: "手动/自动给全库拍文件清单，对比任意两份快照或当前状态，找回删除项", action: () => openVaultSnapshotDialog(plugin)},
        {title: "待处理中心", desc: "聚合同步冲突副本与库巡检结果，分组处理或忽略", action: () => openTriageDialog(plugin)},
        // 巡检与清理
        {title: "库巡检", desc: "断链、重名笔记、空笔记、陈旧笔记、缺字段、标签变体、孤立附件；可导出报告", action: () => openVaultLintDialog(plugin)},
        {title: "断链检查", desc: "扫描 Markdown 中指向不存在文件的链接，便于修复", action: () => openBrokenLinksDialog(plugin)},
        {title: "未链接文件", desc: "找出没有被任何笔记链接到的文件", action: () => openUnlinkedFilesDialog(plugin)},
        {title: "未使用附件", desc: "找出没有被笔记引用的 assets 资源，可批量清理", action: () => openUnusedAttachmentsDialog(plugin)},
        {title: "重复附件", desc: "按内容/大小找出重复资源，合并去重", action: () => openDuplicateAttachmentsDialog(plugin)},
        {title: "附件管理", desc: "浏览附件资源、引用情况与占用空间", action: () => openAttachmentManagerDialog(plugin)},
        {title: "空文件夹", desc: "扫描没有任何文件且子目录也为空的文件夹，移入回收站", action: () => openEmptyDirsDialog(plugin)},
        {title: "文档清洗", desc: "压缩连续空行、去行尾空白等写入型清洗（支持预览/撤销）", action: () => openDocCleanDialog(plugin)},
        {title: "文档要点", desc: "只读提取当前 Markdown 笔记的标题/要点/高亮内容", action: () => openDocHighlightsDialog(plugin)},
        {title: "插件回收站", desc: "恢复误删文件/文件夹或彻底清空", action: () => openTrashDialog(plugin)},
        // 诊断与运行
        {title: "插件诊断", desc: "汇总思源版本、插件版本、工作空间、挂载树、索引与最近错误，生成报告", action: () => openDiagnosticsDialog(plugin)},
        {title: "后台服务（Daemon）", desc: "查看/启停后台守护进程（OCR 热工作进程等）运行状态与日志", action: () => openDaemonDialog()},
        {title: "SQL 查询", desc: "只读查询思源内核数据库，或注册库外 SQLite 文件做跨库查询、数据字典与 CSV 导出", action: () => openSqlConsoleDialog(plugin)},
        {title: "状态栏整理", desc: "隐藏/恢复/排序状态栏图标", action: () => openStatusOrganizerDialog(plugin)},
        // 语音与 AI
        {title: "语音功能（朗读/听写）", desc: "TTS 朗读选区/当前笔记/AI 概括后朗读，语速/音色/悬浮控制条；语音听写转文字", action: () => openVoiceDialog(plugin), accent: "voice"},
        {title: "媒体录制", desc: "麦克风/摄像头/屏幕录制，上传为思源资源并插入当前笔记", action: () => openMediaRecorderDialog(plugin), accent: "voice"},
        {title: "AI 模型管理", desc: "配置 OpenAI 兼容 Provider 与默认对话/识图模型（AI 概括朗读使用默认对话模型）", action: () => void openModelManagerDialog(plugin), accent: "ai"},
    ];

    const dialog = new Dialog({
        title: "维护运营中心",
        content: `<div class="b3-dialog__content syfe-maint">
            <div class="syfe-maint__head">
                <div>
                    <div class="syfe-maint__title">库概况</div>
                    <div class="syfe-maint__sub" id="syfe-maint-updated">正在读取统计…</div>
                </div>
                <div class="syfe-maint__quick">
                    <button class="b3-button" id="syfe-maint-ops">运维面板</button>
                    <button class="b3-button" id="syfe-maint-record">立即记录库变更</button>
                    <button class="b3-button b3-button--outline" id="syfe-maint-snapshot">新建库快照</button>
                    <button class="b3-button b3-button--outline" id="syfe-maint-refresh">刷新统计</button>
                </div>
            </div>
            <div class="syfe-maint__grid" id="syfe-maint-stats">
                ${statCard("思源文档", "…", "blocks type=d", "docs")}
                ${statCard("资源文件", "…", "assets 表", "assets")}
                ${statCard("库记录快照", "…", "vault-log", "logfiles")}
                ${statCard("库变更记录", "…", "累计变化", "logrecords")}
                ${statCard("库快照", "…", "time-machine", "snapshots")}
                ${statCard("本地版本历史", "…", "文件版本缓存", "versions")}
            </div>
            <div class="syfe-maint__section-title">运维与更新保险</div>
            <div class="syfe-maint__tools" data-group="ops">${tools.slice(0, 1).map(toolCard).join("")}</div>
            <div class="syfe-maint__section-title">记录与版本</div>
            <div class="syfe-maint__tools" data-group="record">${tools.slice(1, 4).map(toolCard).join("")}</div>
            <div class="syfe-maint__section-title">巡检与清理</div>
            <div class="syfe-maint__tools" data-group="clean">${tools.slice(4, 14).map(toolCard).join("")}</div>
            <div class="syfe-maint__section-title">诊断与运行</div>
            <div class="syfe-maint__tools" data-group="diag">${tools.slice(14, 18).map(toolCard).join("")}</div>
            <div class="syfe-maint__section-title">语音与 AI</div>
            <div class="syfe-maint__tools" data-group="voice">${tools.slice(18).map(toolCard).join("")}</div>
        </div>`,
        width: "860px",
        height: "84vh",
    });

    const statsEl = dialog.element.querySelector("#syfe-maint-stats") as HTMLElement;
    const updatedEl = dialog.element.querySelector("#syfe-maint-updated") as HTMLElement;
    const setCard = (id: string, value: string, sub?: string) => {
        const card = statsEl.querySelector(`[data-stat="${id}"]`) as HTMLElement | null;
        if (!card) return;
        const v = card.querySelector(".syfe-maint__card-value") as HTMLElement | null;
        if (v) v.textContent = value;
        const s = card.querySelector(".syfe-maint__card-sub") as HTMLElement | null;
        if (s && sub !== undefined) s.textContent = sub;
    };

    const loadStats = async () => {
        updatedEl.textContent = "正在读取统计…";
        const [docs, assets, logData, snapshots, versionStats] = await Promise.all([
            sqlCount("SELECT COUNT(*) AS c FROM blocks WHERE type = 'd'"),
            sqlCount("SELECT COUNT(*) AS c FROM assets"),
            loadVaultLog(plugin).catch(() => null),
            listSnapshots(plugin).catch(() => []),
            Promise.resolve(getVersionStats()),
        ]);
        setCard("docs", docs >= 0 ? String(docs) : "—", "思源文档（type=d）");
        setCard("assets", assets >= 0 ? String(assets) : "—", "assets 表资源数");
        if (logData) {
            const summary = summarizeVaultLog(logData.records || []);
            setCard("logfiles", String(logData.latest ? Object.keys(logData.latest.files).length : 0),
                logData.latest ? `最近打点 ${formatVaultLogTime(logData.latest.at)}` : "尚未打点");
            setCard("logrecords", String(summary.records),
                `新增 ${summary.added} · 修改 ${summary.modified} · 删除 ${summary.deleted}`);
        } else {
            setCard("logfiles", "—", "读取失败");
            setCard("logrecords", "—", "读取失败");
        }
        setCard("snapshots", String(snapshots.length),
            snapshots.length ? `最近：${snapshotTitle(snapshots[0])}` : "还没有库快照");
        setCard("versions", String(versionStats.versions),
            `${versionStats.files} 个文件有本地历史${versionStats.latestAt ? ` · 最近 ${formatVaultLogTime(versionStats.latestAt)}` : ""}`);
        updatedEl.textContent = `更新于 ${formatVaultLogTime(Date.now())}`;
    };

    dialog.element.addEventListener("click", (ev) => {
        const toolEl = (ev.target as HTMLElement).closest(".syfe-maint__tool") as HTMLElement | null;
        if (toolEl) {
            const title = toolEl.dataset.tool;
            const tool = tools.find(t => t.title === title);
            if (tool) {
                try { tool.action(); } catch (e) {
                    showMessage(`${title} 打开失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
                }
            }
            return;
        }
        if ((ev.target as HTMLElement).closest("#syfe-maint-ops")) {
            openMaintenanceOpsDialog(plugin, "overview");
            return;
        }
        if ((ev.target as HTMLElement).closest("#syfe-maint-refresh")) {
            void loadStats();
            showMessage("统计已刷新", 2000, "info");
        }
    });

    const recordBtn = dialog.element.querySelector("#syfe-maint-record") as HTMLButtonElement;
    recordBtn.addEventListener("click", async () => {
        recordBtn.disabled = true;
        const old = recordBtn.textContent;
        recordBtn.textContent = "记录中…";
        try {
            const res = await recordVaultLog(plugin, "manual");
            showMessage(`库变更已记录：${changeCount(res.record)} 项变化`, 3000, "info");
            await loadStats();
        } catch (e) {
            showMessage(`记录失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
        } finally {
            recordBtn.disabled = false;
            recordBtn.textContent = old || "立即记录库变更";
        }
    });

    const snapBtn = dialog.element.querySelector("#syfe-maint-snapshot") as HTMLButtonElement;
    snapBtn.addEventListener("click", async () => {
        snapBtn.disabled = true;
        const old = snapBtn.textContent;
        snapBtn.textContent = "创建中…";
        try {
            const snap = await createSnapshot(plugin);
            showMessage(`库快照已创建：${snapshotTitle(snap)}（${snap.fileCount} 个文件）`, 3500, "info");
            await loadStats();
        } catch (e) {
            showMessage(`创建快照失败：${e instanceof Error ? e.message : String(e)}`, 5000, "error");
        } finally {
            snapBtn.disabled = false;
            snapBtn.textContent = old || "新建库快照";
        }
    });

    void loadStats();
}