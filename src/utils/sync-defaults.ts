// 同步引擎的默认排除项(固定生效,不走任务黑名单)。
//
// 默认忽略 <工作空间>/data/external:移动端 OneDrive 同步外部资料时的落地暂存目录。
// 手机端任务以 /data/external 为本端根,桌面端任务通常以整个 /data 为本端根。
// 如果桌面端也跟着同步它,会把手机拉下来的文件再传回云端、或在云端删除时
// 反向清理本机。这里按绝对路径判断,只有目标确实落在配置目录下时才排除;
// 其他任务根下的同名目录不受影响。路径可在设置里改成其他工作空间相对路径,
// 留空 = 关闭该默认排除。移动端不应用该规则:手机任务本身就需要以
// /data/external 为根拉取内容。

export const DEFAULT_SYNC_IGNORE_PATH = "data/external";

// 预设同步排除规则:新建同步任务时直接写入任务配置(黑名单可编辑),
// 任务尚未自定义黑名单(空串/缺失)时也回退到这份预设,避免把
// .git / node_modules / .venv / __pycache__ 这类依赖或缓存目录搬来搬去。
export const DEFAULT_SYNC_EXCLUDE_RULES = [
    "(^|/)\\.git/",
    "(^|/)\\.svn/",
    "(^|/)\\.hg/",
    "(^|/)node_modules/",
    "(^|/)\\.venv/",
    "(^|/)venv/",
    "(^|/)\\.tox/",
    "(^|/)\\.nox/",
    "(^|/)__pycache__/",
    "(^|/)\\.pytest_cache/",
    "(^|/)\\.mypy_cache/",
    "(^|/)\\.ruff_cache/",
    "(^|/)\\.ipynb_checkpoints/",
    "(^|/)\\.trash/",
    "(^|/)\\.stversions/",
    "(^|/)\\.stfolder/",
    "(^|/)\\.stfolder\\.removed-/",
    "(^|/)\\.lan-vault-sync/",
    "(^|/)siyuan-virtual-tree/",
    "(^|/)_trash/",
    "(^|/)\\.DS_Store$",
    "(^|/)Thumbs\\.db$",
    "(^|/)~\\$",
].join("\n");

/** 任务生效的同步排除规则:已自定义(非空)用任务自己的,否则用默认预设。 */
export function effectiveSyncExcludeRules(raw: string | undefined | null): string {
    const text = String(raw ?? "");
    return text.trim() ? text : DEFAULT_SYNC_EXCLUDE_RULES;
}

function normPath(p: string): string {
    const raw = String(p || "").replace(/\\/g, "/");
    const trimmed = raw.replace(/\/+$/, "");
    // 根路径 "/" 不能被裁成空串(否则工作空间根任务会被当成无 localRoot)。
    return trimmed || (raw.startsWith("/") ? "/" : "");
}

function absolutePath(localRoot: string, rel: string, workspaceDir: string): string {
    const root = normPath(localRoot);
    const ws = normPath(workspaceDir);
    const child = normPath(rel).replace(/^\/+/, "");
    // 内核路径以工作空间为基准(思源内核把工作空间当根:/data、/conf、/external、/);
    // 盘符与 UNC 是系统绝对路径,原样拼接。
    if (root.startsWith("/") && !root.startsWith("//")) {
        const prefix = root === "/" ? ws : `${ws}${root}`;
        return normPath(`${prefix}/${child}`);
    }
    return normPath(`${root}/${child}`);
}

function ignoreAbsolute(ignorePath: string, workspaceDir: string): string {
    const p = normPath(ignorePath);
    if (!p) return "";
    // 内核路径按工作空间还原;系统绝对路径原样使用;其余按工作空间相对路径。
    if (p.startsWith("/") && !p.startsWith("//")) {
        const prefix = p === "/" ? workspaceDir : `${workspaceDir}${p}`;
        return normPath(prefix);
    }
    if (/^[A-Za-z]:\//.test(p) || p.startsWith("//")) return p;
    return normPath(`${workspaceDir}/${p}`);
}

function startsWithPath(path: string, parent: string, workspaceDir: string): boolean {
    const ws = normPath(workspaceDir);
    const insensitive = /^[A-Za-z]:\//.test(ws) || ws.startsWith("//");
    const p = insensitive ? path.toLowerCase() : path;
    const base = insensitive ? parent.toLowerCase() : parent;
    return p === base || p.startsWith(base + "/");
}

/**
 * 桌面端是否应忽略该相对路径。
 *
 * @param localRoot    同步任务的本地根(内核路径 /data/... 或系统绝对路径)
 * @param rel          相对 localRoot 的文件路径(统一用 /)
 * @param workspaceDir 思源工作空间系统路径
 * @param mobile       当前是否移动端(移动端不应用此规则)
 * @param ignorePath   忽略路径:工作空间相对路径(默认 data/external),也接受 /data/... 内核路径或系统绝对路径;空 = 关闭
 */
export function isDesktopSyncIgnoredPath(
    localRoot: string,
    rel: string,
    workspaceDir: string,
    mobile: boolean,
    ignorePath: string = DEFAULT_SYNC_IGNORE_PATH,
): boolean {
    if (mobile) return false;
    const root = normPath(localRoot);
    const child = normPath(rel);
    if (!root || !child) return false;
    const ws = normPath(workspaceDir);
    if (!ws && !root.startsWith("/data") && root !== "/") return false;
    const ignored = ignoreAbsolute(ignorePath, ws);
    if (!ignored) return false;
    // 任务根本身就在忽略目录内(例如桌面端任务显式以 /data/external 为根)时，
    // 说明用户就是要同步这个目录；此时不能再按“工作空间下的 data/external”整棵排除，
    // 否则任务会静默扫描到 0 个文件。
    const rootAbs = absolutePath(localRoot, "", ws);
    if (startsWithPath(rootAbs, ignored, ws)) return false;
    const target = absolutePath(root, child, ws);
    return startsWithPath(target, ignored, ws);
}
