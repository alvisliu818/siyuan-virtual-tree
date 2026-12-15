// 虚拟文档树行末的同步状态圆点:
// - 局域网同步:路径落在任一 lanSyncTasks.localRoot 内,且通过该任务的白/黑名单与同步内容配置
// - OneDrive 同步:路径落在任一 odSyncTasks.localRoot 内,规则同上
// 只做只读判断,不触发任何同步;任务配置变化由 SYNC_TASKS_CHANGED_EVENT 通知面板重绘。
import {getWorkspacePath} from "./system-path";
import {resolveTaskSyncScope, syncScopeFilter} from "./sync-scope";
import {deviceLocalRoot, type PlatformScopedRoot} from "./sync-root";
import {relPathAllowed} from "../api/lan-sync";
import {deviceMirrorPath} from "./device-mirror";

export type SyncBadgeKind = "lan" | "od";

export interface SyncBadgeTarget {
    kind: SyncBadgeKind;
    root: string;
    test: (rel: string, isDir?: boolean) => boolean;
}

interface RawSyncTask {
    localRoot?: unknown;
    localRootDesktop?: unknown;
    localRootMobile?: unknown;
    includeRules?: unknown;
    excludeRules?: unknown;
    scopeId?: unknown;
    scope?: unknown;
    allowIgnoredPath?: unknown;
}

// 配置里的字段是 unknown,读的时候统一走 deviceLocalRoot 归一成字符串
function taskRoot(task: RawSyncTask): string {
    return deviceLocalRoot(task as unknown as PlatformScopedRoot);
}

export const SYNC_BADGE_LABELS: Record<SyncBadgeKind, string> = {
    lan: "已在局域网同步",
    od: "已在 OneDrive 同步",
};

// 路径统一到系统空间:内核路径(/data/...)补工作空间前缀,系统绝对路径原样。
// 与 mount-tree-dock 的 canonFsPath 保持一致,避免两处规则漂移。
function canonicalPath(path: string): string {
    const norm = String(path || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (!norm) {
        const ws = getWorkspacePath().replace(/\\/g, "/").replace(/\/+$/, "");
        return ws;
    }
    const ws = getWorkspacePath().replace(/\\/g, "/").replace(/\/+$/, "");
    if (!ws) return norm;
    if (norm.startsWith("/")) return ws + norm;
    return norm;
}

function parseTasks(raw: unknown): RawSyncTask[] {
    let data: unknown = raw;
    if (typeof raw === "string") {
        try {
            data = JSON.parse(raw);
        } catch {
            return [];
        }
    }
    if (!Array.isArray(data)) return [];
    return data.filter((task): task is RawSyncTask =>
        !!task && typeof task === "object"
        && (typeof (task as RawSyncTask).localRoot === "string"
            || typeof (task as RawSyncTask).localRootDesktop === "string"
            || typeof (task as RawSyncTask).localRootMobile === "string"));
}

function buildTaskTest(task: RawSyncTask, config: any): (rel: string, isDir?: boolean) => boolean {
    const root = taskRoot(task);
    const scopeFilter = syncScopeFilter(
        root,
        resolveTaskSyncScope(config, typeof task.scopeId === "string" ? task.scopeId : undefined, task.scope as any),
    );
    const allowedTask = {
        localRoot: root,
        includeRules: String(task.includeRules || ""),
        excludeRules: String(task.excludeRules || ""),
        allowIgnoredPath: task.allowIgnoredPath === true,
    };
    // 目录本身不参与白名单匹配：白名单是文件扩展名正则（如 \.(md|png)$），
    // 目录名永远不带扩展名，直接套用会导致父目录/子目录全都没有圆点。
    // 目录只看黑名单与忽略路径，代表「这个目录在同步范围内」。
    const allowedDirTask = {...allowedTask, includeRules: ""};
    return (rel: string, isDir?: boolean): boolean => {
        if (scopeFilter && !scopeFilter(rel)) return false;
        return relPathAllowed(isDir ? allowedDirTask : allowedTask, rel);
    };
}

/** 收集当前配置里所有同步任务作为「覆盖范围」；配置为空时返回空数组。 */
export function collectSyncBadgeTargets(config: any): SyncBadgeTarget[] {
    const out: SyncBadgeTarget[] = [];
    for (const task of parseTasks(config?.lanSyncTasks)) {
        const root = canonicalPath(taskRoot(task));
        if (!root) continue;
        out.push({kind: "lan", root, test: buildTaskTest(task, config)});
    }
    for (const task of parseTasks(config?.odSyncTasks)) {
        const root = canonicalPath(taskRoot(task));
        if (!root) continue;
        out.push({kind: "od", root, test: buildTaskTest(task, config)});
    }
    return out;
}

/** 某条路径命中的同步类型；同一路径可同时被局域网与 OneDrive 覆盖。 */
export function syncBadgeKindsForPath(path: string, targets: SyncBadgeTarget[], opts?: {isDir?: boolean}): SyncBadgeKind[] {
    if (!path || !targets.length) return [];
    // 移动端节点存的是桌面路径，先映射成镜像目录，圆点才和任务的移动端根对得上
    const targetPath = canonicalPath(deviceMirrorPath(path));
    if (!targetPath) return [];
    const kinds: SyncBadgeKind[] = [];
    for (const target of targets) {
        if (kinds.includes(target.kind)) continue;
        if (!target.root) continue;
        const root = target.root;
        let rel: string | null = null;
        if (targetPath === root) {
            // 任务根本身必然在同步范围内：白名单只约束目录里的文件，不该把根判掉
            kinds.push(target.kind);
            continue;
        }
        const prefix = root + "/";
        if (targetPath.length > root.length && targetPath.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase()) {
            rel = targetPath.slice(prefix.length);
        }
        if (rel !== null && target.test(rel, opts?.isDir)) kinds.push(target.kind);
    }
    return kinds;
}

/** 行末圆点 HTML;圆点自带 title,悬停显示对应同步方式。 */
export function syncDotsHTML(kinds: SyncBadgeKind[]): string {
    if (!kinds.length) return "";
    const dots = kinds.map(kind => {
        const label = SYNC_BADGE_LABELS[kind];
        return `<span class="syfe-mtree__sync-dot syfe-mtree__sync-dot--${kind}" data-sync-kind="${kind}" title="${label}" aria-label="${label}"></span>`;
    }).join("");
    return `<span class="syfe-mtree__sync-dots">${dots}</span>`;
}
