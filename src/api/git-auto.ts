// Git 自动备份 / 启动自动拉取(obsidian-git automatic routines 等价能力)
//
// - 定时「commit-and-sync」：git add -A → 有改动才 commit → 有远端则 pull --rebase + push
// - 启动后自动 pull（--rebase，失败只提示不阻塞）
// - 暂停/恢复例程（会话内开关，由命令面板或外部调用切换）
// - 多窗口互斥：localStorage 租约保证同一时刻只有一个窗口在跑自动备份

import type {Plugin} from "siyuan";
import {showMessage} from "siyuan";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {getNativeRequire} from "../utils/native-require";
import {
    findRepoRoot,
    gitLocalCommitAll,
    gitLocalPull,
    gitLocalPushSubmodules,
    gitLocalRemotes,
    gitLocalStatus,
    gitLocalSync,
    gitLocalUpdateSubmodules,
    gitLocalVaultPathspec,
} from "./git-local";

interface ConfigPlugin extends Plugin {
    config?: any;
}

const AUTO_LOCK_KEY = "syfe-git-autobackup-lock";
const STARTUP_LOCK_KEY = "syfe-git-startup-pull-lock";

let tickTimer: ReturnType<typeof setInterval> | null = null;
let firstTickTimer: ReturnType<typeof setTimeout> | null = null;
let startupTimer: ReturnType<typeof setTimeout> | null = null;
let activePlugin: ConfigPlugin | null = null;
let autoPaused = false;
let autoRunning = false;
let lastAutoAttempt = 0;

export function isGitAutoPaused(): boolean {
    return autoPaused;
}

export function setGitAutoPaused(value: boolean): void {
    autoPaused = value === true;
}

export function toggleGitAutoPaused(): boolean {
    autoPaused = !autoPaused;
    return autoPaused;
}

function localHostname(): string {
    try {
        const req = getNativeRequire();
        const os = req?.("os");
        if (os?.hostname) return String(os.hostname() || "").trim();
    } catch { /* ignore */ }
    return "";
}

export function expandGitBackupMessage(
    template: string,
    context: {numFiles?: number; files?: string[]} = {},
): string {
    const now = new Date();
    const pad = (n: number): string => String(n).padStart(2, "0");
    const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    const tpl = String(template || "").trim() || "vault backup: {{date}} {{time}}";
    const files = (context.files || []).join(", ");
    const msg = tpl
        .replace(/\{\{\s*date\s*\}\}/gi, date)
        .replace(/\{\{\s*time\s*\}\}/gi, time)
        .replace(/\{\{\s*datetime\s*\}\}/gi, `${date} ${time}`)
        .replace(/\{\{\s*hostname\s*\}\}/gi, localHostname())
        .replace(/\{\{\s*numFiles\s*\}\}/gi, String(context.numFiles ?? 0))
        .replace(/\{\{\s*files\s*\}\}/gi, files)
        .trim();
    return msg || `vault backup: ${date} ${time}`;
}

async function resolveAutoRoot(plugin: ConfigPlugin): Promise<string | null> {
    const raw = String(plugin?.config?.gitAutoBackupRoot || "").trim();
    let base = raw;
    if (base.startsWith("/data") || base.startsWith("/conf") || base === "/") {
        base = toSystemPath(base);
    }
    if (!base) base = getWorkspacePath();
    if (!base) return null;
    const root = await findRepoRoot(base);
    return root || null;
}

function acquireLease(key: string, ttlMs: number): string | null {
    const token = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
    try {
        const raw = localStorage.getItem(key);
        if (raw) {
            try {
                const held = JSON.parse(raw);
                if (Number(held?.until) > Date.now()) return null;
            } catch { /* 坏值按过期处理 */ }
        }
        localStorage.setItem(key, JSON.stringify({token, until: Date.now() + ttlMs}));
        return token;
    } catch {
        return token; // localStorage 不可用时退化为单窗口语义
    }
}

function releaseLease(key: string, token: string): void {
    try {
        const raw = localStorage.getItem(key);
        if (!raw) return;
        const held = JSON.parse(raw);
        if (held?.token === token) localStorage.removeItem(key);
    } catch { /* ignore */ }
}

function firstLine(text: string, fallback: string): string {
    return String(text || "").split(/\r?\n/).map(l => l.trim()).find(Boolean) || fallback;
}

export interface GitBackupResult {
    ok: boolean;
    committed: boolean;
    synced: boolean;
    skipped?: boolean;
    message: string;
}

/**
 * 执行一次 commit-and-sync 备份。
 * silent=true 时用于定时任务（无改动/无仓库不打扰）；manual 调用会弹出结果提示。
 */
export async function runGitAutoBackup(
    plugin: ConfigPlugin,
    opts: {silent?: boolean; message?: string; respectPause?: boolean} = {},
): Promise<GitBackupResult> {
    const silent = opts.silent === true;
    if (opts.respectPause !== false && autoPaused) {
        return {ok: false, committed: false, synced: false, skipped: true, message: "Git 自动例程已暂停"};
    }
    const finish = (res: GitBackupResult): GitBackupResult => {
        if (!silent) showMessage(res.message, 3000, res.ok ? "info" : "error");
        return res;
    };
    let root: string | null = null;
    try {
        root = await resolveAutoRoot(plugin);
    } catch (e) {
        return finish({ok: false, committed: false, synced: false, message: `找不到 Git 仓库: ${(e as Error)?.message || e}`});
    }
    if (!root) {
        if (silent) return {ok: false, committed: false, synced: false, skipped: true, message: "未配置或未找到 Git 仓库"};
        return finish({ok: false, committed: false, synced: false, message: "未找到 Git 仓库，请在设置中填写「Git 自动备份仓库路径」"});
    }
    try {
        const updateSubs = plugin?.config?.gitUpdateSubmodules === true;
        const pathspec = gitLocalVaultPathspec(root, plugin?.config?.gitLimitToVault === true);
        if (updateSubs) {
            await gitLocalUpdateSubmodules(root, {remote: true, merge: true, recursive: true, pathspec});
        }
        const before = await gitLocalStatus(root, pathspec ? {pathspec} : {});
        if (before.entries.length === 0) {
            let subPush = "";
            if (updateSubs) subPush = await gitLocalPushSubmodules(root, pathspec);
            if (subPush) {
                return finish({ok: true, committed: false, synced: true, message: `没有可提交改动，${subPush}`});
            }
            if (silent) return {ok: true, committed: false, synced: false, skipped: true, message: "没有可备份的改动"};
            return finish({ok: true, committed: false, synced: false, skipped: true, message: "没有可提交的改动"});
        }
        const msg = expandGitBackupMessage(opts.message || plugin?.config?.gitAutoBackupMessage || "", {
            numFiles: before.entries.length,
            files: before.entries.map(e => e.path),
        });
        const commitRes = await gitLocalCommitAll(root, msg, {pathspec});
        if (!commitRes.committed) {
            if (silent) return {ok: true, committed: false, synced: false, skipped: true, message: "没有可备份的改动"};
            return finish({ok: true, committed: false, synced: false, skipped: true, message: "没有可提交的改动"});
        }
        const commitSummary = firstLine(commitRes.output, "已提交");
        const remotes = await gitLocalRemotes(root).catch(() => []);
        if (remotes.length === 0) {
            let subPush = "";
            if (updateSubs) {
                try {
                    subPush = await gitLocalPushSubmodules(root, pathspec);
                } catch (e) {
                    const err = (e as Error)?.message || String(e);
                    return finish({ok: false, committed: true, synced: false, message: `已提交，但子模块推送失败：${err}`});
                }
            }
            const suffix = subPush ? `；${subPush}` : "";
            return finish({ok: true, committed: true, synced: !!subPush, message: `已本地提交（未配置远端）：${commitSummary}${suffix}`});
        }
        try {
            await gitLocalSync(root, {updateSubmodules: false, pushSubmodules: updateSubs, pathspec});
            return finish({ok: true, committed: true, synced: true, message: `已备份并同步：${commitSummary}`});
        } catch (e) {
            const err = (e as Error)?.message || String(e);
            return finish({ok: false, committed: true, synced: false, message: `已提交但同步失败：${err}`});
        }
    } catch (e) {
        const err = (e as Error)?.message || String(e);
        if (silent) {
            console.warn("[siyuan-virtual-tree] Git 自动备份失败:", err);
            return {ok: false, committed: false, synced: false, message: err};
        }
        return finish({ok: false, committed: false, synced: false, message: `Git 备份失败：${err}`});
    }
}

async function autoBackupTick(): Promise<void> {
    if (!activePlugin || autoPaused || autoRunning) return;
    const minutes = Number(activePlugin.config?.gitAutoBackupMinutes) || 0;
    if (minutes <= 0) return;
    const now = Date.now();
    if (lastAutoAttempt && now - lastAutoAttempt < minutes * 60_000) return;
    lastAutoAttempt = now;
    const lease = acquireLease(AUTO_LOCK_KEY, Math.max(180_000, minutes * 60_000));
    if (!lease) return;
    autoRunning = true;
    try {
        const root = await resolveAutoRoot(activePlugin);
        if (!root) return;
        const pathspec = gitLocalVaultPathspec(root, activePlugin.config?.gitLimitToVault === true);
        const st = await gitLocalStatus(root, pathspec ? {pathspec} : {});
        const updateSubs = activePlugin.config?.gitUpdateSubmodules === true;
        if (st.entries.length === 0 && !updateSubs) return;
        await runGitAutoBackup(activePlugin, {silent: true, respectPause: true});
    } catch (e) {
        console.warn("[siyuan-virtual-tree] Git 自动备份轮询失败:", e);
    } finally {
        autoRunning = false;
        releaseLease(AUTO_LOCK_KEY, lease);
    }
}

async function startupPull(): Promise<void> {
    const plugin = activePlugin;
    if (!plugin || autoPaused || plugin.config?.gitAutoPullStartup !== true) return;
    try {
        const root = await resolveAutoRoot(plugin);
        if (!root) return;
        const lease = acquireLease(STARTUP_LOCK_KEY, 120_000);
        if (!lease) return;
        try {
            const pathspec = gitLocalVaultPathspec(root, plugin.config?.gitLimitToVault === true);
            await gitLocalPull(root, {
                rebase: true,
                updateSubmodules: plugin.config?.gitUpdateSubmodules === true,
                pathspec,
            });
            showMessage("Git 启动拉取完成", 2500, "info");
        } catch (e) {
            const err = (e as Error)?.message || String(e);
            if (!/no tracking|no upstream|no such remote|not a git repository|没有配置远端/i.test(err)) {
                showMessage(`Git 启动拉取失败：${err}`, 4000, "error");
            }
        } finally {
            releaseLease(STARTUP_LOCK_KEY, lease);
        }
    } catch (e) {
        console.warn("[siyuan-virtual-tree] Git 启动拉取失败:", e);
    }
}

/** 插件启动/设置保存后调用：按当前配置重新起表（幂等） */
export function startGitAutoSync(plugin: ConfigPlugin): void {
    stopGitAutoSync();
    activePlugin = plugin;
    lastAutoAttempt = 0;
    // 每 30s 检查一次是否到间隔；首次检查稍晚于启动高峰
    firstTickTimer = setTimeout(() => {
        firstTickTimer = null;
        void autoBackupTick();
    }, 20_000);
    tickTimer = setInterval(() => void autoBackupTick(), 30_000);
    startupTimer = setTimeout(() => {
        startupTimer = null;
        void startupPull();
    }, 12_000);
}

export function stopGitAutoSync(): void {
    if (tickTimer) {
        clearInterval(tickTimer);
        tickTimer = null;
    }
    if (firstTickTimer) {
        clearTimeout(firstTickTimer);
        firstTickTimer = null;
    }
    if (startupTimer) {
        clearTimeout(startupTimer);
        startupTimer = null;
    }
    activePlugin = null;
    autoRunning = false;
}