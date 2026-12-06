// 诊断面板：从 Obsidian diagnostics 模块迁移的「一键收集环境信息」能力。
// - 汇总思源版本、插件版本、平台、工作空间、挂载根、双链索引规模、插件数据文件；
// - 收集运行期 console.error / 未捕获异常（环形缓冲，最多 50 条）；
// - 生成 Markdown 报告，可复制反馈问题。全程只读。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {readDir} from "../api/file";
import {getRoots} from "../mount-tree";
import {getLinkIndex} from "../utils/wikilink";

interface LogEntry {
    time: number;
    level: "error" | "warn";
    text: string;
}

const MAX_LOGS = 50;
const logs: LogEntry[] = [];
let installed = false;

function stringifyArg(arg: any): string {
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    if (typeof arg === "string") return arg;
    try {
        return JSON.stringify(arg);
    } catch {
        return String(arg);
    }
}

/** 安装 console.error / warn 与未捕获异常的环形缓冲；重复调用安全。 */
export function initDiagnostics(): void {
    if (installed) return;
    installed = true;
    const origError = console.error.bind(console);
    const origWarn = console.warn.bind(console);
    console.error = (...args: any[]) => {
        push("error", args.map(stringifyArg).join(" "));
        origError(...args);
    };
    console.warn = (...args: any[]) => {
        push("warn", args.map(stringifyArg).join(" "));
        origWarn(...args);
    };
    window.addEventListener("error", (e) => {
        push("error", `${e.message} @ ${e.filename || "?"}:${e.lineno || 0}`);
    });
    window.addEventListener("unhandledrejection", (e: any) => {
        push("error", `unhandledrejection: ${stringifyArg(e?.reason)}`);
    });
}

function push(level: "error" | "warn", text: string): void {
    if (!text) return;
    logs.push({time: Date.now(), level, text: text.slice(0, 600)});
    if (logs.length > MAX_LOGS) logs.splice(0, logs.length - MAX_LOGS);
}

function countTree(items: any[]): number {
    let n = 0;
    for (const it of items) {
        n++;
        if (Array.isArray(it.children)) n += countTree(it.children);
    }
    return n;
}

function fmtTime(ts: number): string {
    const d = new Date(ts);
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

export async function collectDiagnostics(plugin: Plugin): Promise<string> {
    const lines: string[] = [];
    const cfg: any = (window as any).siyuan?.config || {};
    const sys: any = cfg.system || {};
    lines.push("# 插件诊断报告");
    lines.push("");
    lines.push(`生成时间：${fmtTime(Date.now())}`);
    lines.push("");
    lines.push("## 环境");
    lines.push(`- 思源版本：${sys.kernelVersion || sys.version || "未知"}`);
    let pluginVersion = (plugin as any).version || "未知";
    try {
        const resp = await fetch(`/plugins/${encodeURIComponent((plugin as any).name || "siyuan-virtual-tree")}/plugin.json`);
        if (resp.ok) pluginVersion = String((await resp.json())?.version || pluginVersion);
    } catch {
        // 版本读取失败不影响其余诊断
    }
    lines.push(`- 插件版本：${pluginVersion}`);
    lines.push(`- 平台：${(window as any).siyuan?.mobile ? "移动端" : "桌面端"}`);
    lines.push(`- 工作空间：${sys.workspaceDir || "未知"}`);
    lines.push(`- 主题：${cfg.appearance?.mode === 1 ? "深色" : "浅色"} / ${cfg.appearance?.themeLight || "-"}`);
    lines.push("");

    const roots = getRoots();
    lines.push("## 挂载树");
    lines.push(`- 顶层挂载：${roots.length} 项，全部条目：${countTree(roots)} 项`);
    for (const r of roots.slice(0, 20)) {
        lines.push(`  - [${r.kind}] ${r.name} ${r.path ? `(${r.path})` : ""}`);
    }
    if (roots.length > 20) lines.push(`  - …另有 ${roots.length - 20} 项`);
    lines.push("");

    try {
        const index = await getLinkIndex();
        lines.push("## 双链索引");
        lines.push(`- 文件名条目：${index.byName.size}`);
        lines.push(`- 去扩展名条目：${index.byStem.size}`);
        lines.push(`- 是否因配额截断：${index.truncated ? "是" : "否"}`);
        lines.push(`- 构建时间：${index.builtAt ? fmtTime(index.builtAt) : "未知"}`);
        lines.push("");
    } catch (e) {
        lines.push(`## 双链索引\n- 读取失败：${(e as Error)?.message || e}\n`);
    }

    const petalDir = sys.workspaceDir ? `${String(sys.workspaceDir).replace(/\\/g, "/")}/data/storage/petal/siyuan-virtual-tree` : "";
    if (petalDir) {
        lines.push("## 插件数据文件");
        try {
            const entries = await readDir(petalDir);
            if (!entries.length) lines.push("- （空）");
            for (const f of entries.slice(0, 40)) {
                lines.push(`- ${f.name}${f.isDir ? "/" : ` (${f.size} B)`}`);
            }
            if (entries.length > 40) lines.push(`- …另有 ${entries.length - 40} 项`);
        } catch (e) {
            lines.push(`- 读取失败：${(e as Error)?.message || e}`);
        }
        lines.push("");
    }

    lines.push("## 最近的错误 / 警告");
    if (!logs.length) {
        lines.push("- 本次运行没有捕获到错误或警告");
    } else {
        for (const log of logs.slice(-30)) {
            lines.push(`- [${log.level}] ${fmtTime(log.time)} ${log.text}`);
        }
    }
    return lines.join("\n");
}

export function openDiagnosticsDialog(plugin: Plugin): void {
    const dialog = new Dialog({
        title: "插件诊断",
        content: `<div class="b3-dialog__content syfe-diag">
            <div class="syfe-diag__hint">汇总环境、挂载树、双链索引、插件数据文件与最近的错误；可复制为 Markdown 反馈问题。</div>
            <div class="syfe-diag__actions">
                <button class="b3-button b3-button--outline" id="syfe-diag-refresh">重新收集</button>
                <button class="b3-button b3-button--text" id="syfe-diag-copy">复制报告</button>
                <span class="syfe-diag__status" id="syfe-diag-status"></span>
            </div>
            <textarea class="b3-text-field syfe-diag__text" id="syfe-diag-text" spellcheck="false" readonly></textarea>
        </div>`,
        width: "860px",
        height: "620px",
    });
    const textEl = dialog.element.querySelector("#syfe-diag-text") as HTMLTextAreaElement;
    const statusEl = dialog.element.querySelector("#syfe-diag-status") as HTMLElement;
    const collect = async () => {
        statusEl.textContent = "收集…";
        try {
            textEl.value = await collectDiagnostics(plugin as any);
            statusEl.textContent = `已收集：${textEl.value.length} 字符`;
        } catch (e) {
            statusEl.textContent = `收集失败：${(e as Error)?.message || e}`;
        }
    };
    (dialog.element.querySelector("#syfe-diag-refresh") as HTMLButtonElement).addEventListener("click", () => void collect());
    (dialog.element.querySelector("#syfe-diag-copy") as HTMLButtonElement).addEventListener("click", () => {
        if (!textEl.value) {
            showMessage("还没有报告内容", 3000, "error");
            return;
        }
        void navigator.clipboard?.writeText(textEl.value).then(
            () => showMessage("诊断报告已复制", 2000),
            () => showMessage("复制失败", 3000, "error"),
        );
    });
    void collect();
}
