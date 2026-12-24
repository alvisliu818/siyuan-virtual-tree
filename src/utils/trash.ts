// 回收站:删除文件的两种可恢复通道
//
// 两种模式(设置面板「删除方式」,无"直接删除"选项 —— 删除必须可恢复):
//   plugin   移入插件回收站:桌面端默认移到全局库外根
//            <外部存储根>/<工作空间名>/.vt/ 下(旧版位于 <工作空间>/.siyuan/virtual-tree-trash,
//            首次使用自动迁移),**按原路径镜像**保留目录结构(data/ 内文件镜像其相对路径,
//            外部文件镜像其绝对路径),index.json 记录原始路径与删除时间,可一键恢复;
//            移动端仍走内核 /.siyuan/virtual-tree-trash;
//   system   移入操作系统回收站:Windows 走 PowerShell(VirtualBasic FileIO),
//            macOS 走 Finder,Linux 走 gio trash。
//
// 双后端:桌面端走原生 fs(同盘 rename 瞬时);移动端无 Node 集成时走内核
// /api/file/*(内核允许写工作空间内 /.siyuan/,且该目录不在 data/ 内、不参与同步)。
// 移动端选 system 模式时降级为 plugin 回收站并提示(仍可恢复,绝不静默直删)。
// 两端都不支持时**中止删除并报错**,文件保持原样。唯一例外是百度网盘:数据在云端,
// 走网盘删除接口,由网盘自己的回收站兜底。
//
// 为什么插件回收站不放 data/ 内:
//   1) data/ 会被思源同步/搜索/文件树感知,回收站内容不该出现在这些地方;
//   2) 桌面端全走原生 fs,与"外部文件也能进回收站"的实现统一;
//   3) 插件目录(data/plugins/…)部署时会被清空重建,绝不能当存储用。

import {getNativeRequire} from "./native-require";
import {getWorkspacePath, toSystemPath} from "./system-path";
import {isSiyuanPath, isKernelPath, basename, dirname, joinPath} from "./path";
import {isSharedStoragePath, sharedStorageParent, sharedStorageChildVPath, sharedStorageRelPath} from "./shared-storage-path";
import {sharedStat} from "../api/shared-storage";
import {isBaiduPath} from "./baidu-path";
import {isOneDrivePath} from "./onedrive-path";
import {isOutlookPath} from "./outlook-path";
import {isImapPath} from "./imap-path";
import {isGitRepoPath} from "./git-repo-path";
import {isLibraryEntryRoot, libraryEntryNameOf} from "./library-path";
import {removeLibraryEntry} from "../api/library";
import {removeFile, readDir, readTextFile, writeFile, mkdir, renameFile, moveEntry} from "../api/file";
import {revealInSystemExplorer} from "./external-app";
import {EXTERNAL_FOLDER_TRASH, workspaceRuntimeFolder} from "./external-storage";

export type TrashMode = "plugin" | "system";

// 当前删除模式(设置面板写入;深层模块拿不到 plugin 实例,走内存缓存)
let currentMode: TrashMode = "plugin";

export function setTrashMode(mode: TrashMode): void {
    currentMode = mode === "system" ? "system" : "plugin";
}

export function getTrashMode(): TrashMode {
    return currentMode;
}

// ===== 底层能力探测 =====

function getFs(): any {
    const req = getNativeRequire();
    if (!req) throw new Error("Node 集成不可用(需要思源桌面端)");
    return req("fs");
}

let cachedPath: any = null;

function getPathMod(): any {
    if (cachedPath) return cachedPath;
    const req = getNativeRequire();
    if (!req) throw new Error("Node 集成不可用(需要思源桌面端)");
    cachedPath = req("path");
    return cachedPath;
}

export function isNativeAvailable(): boolean {
    try {
        getFs();
        return true;
    } catch {
        return false;
    }
}

// ===== 插件回收站 =====

// 内核路径形式的回收站根(移动端 API 用)
export const KERNEL_TRASH_ROOT = "/.siyuan/virtual-tree-trash";

let trashPluginRef: any = null;
let lastTrashConfigRoot: string | null = null;

/** 主插件加载或保存配置后登记一次；回收站默认根目录实时跟随全局外部存储根。 */
export function configureTrashStorage(plugin: any): void {
    trashPluginRef = plugin || null;
    const root = String(plugin?.config?.externalStorageRoot || "");
    if (lastTrashConfigRoot !== null && lastTrashConfigRoot !== root) {
        // 用户在设置里改了外部存储根：允许从旧位置重新迁移并重读新根索引
        trashMigrationDone = false;
        indexCache = null;
    }
    lastTrashConfigRoot = root;
}

function legacyPluginTrashRoot(): string {
    const ws = getWorkspacePath();
    if (!ws) throw new Error("无法获取思源工作空间路径");
    return ws.replace(/[\\/]+$/, "") + "/.siyuan/virtual-tree-trash";
}

// 插件回收站物理根(系统路径,桌面端原生 fs 用):
// 跟随全局库外存储根 <根>/<工作空间>/.vt，不同工作空间隔离。
export function pluginTrashRoot(): string {
    const ws = getWorkspacePath();
    if (!ws) throw new Error("无法获取思源工作空间路径");
    const root = trashPluginRef?.config?.externalStorageRoot ?? "";
    return workspaceRuntimeFolder(EXTERNAL_FOLDER_TRASH, root, ws);
}

function sameFsPath(a: string, b: string): boolean {
    return a.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === b.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

let trashMigrationDone = false;

/** 旧版工作空间 .siyuan/virtual-tree-trash → 新库外 <外部根>/<工作空间>/.vt 一次性迁移。 */
function ensureLegacyTrashMigrated(): void {
    if (trashMigrationDone || !isNativeAvailable()) return;
    trashMigrationDone = true;
    try {
        const ws = getWorkspacePath();
        if (!ws) return;
        const oldRoot = legacyPluginTrashRoot().replace(/\\/g, "/");
        const newRoot = pluginTrashRoot().replace(/\\/g, "/");
        if (sameFsPath(oldRoot, newRoot)) return;
        const f = getFs();
        if (!f.existsSync(oldRoot)) return;
        // 先读出旧 index（若后续整目录 rename，它也会跟着搬过去）
        let oldEntries: any[] = [];
        try {
            const oldIdxFile = `${oldRoot}/${INDEX_FILE}`;
            if (f.existsSync(oldIdxFile)) {
                const rawOld = JSON.parse(f.readFileSync(oldIdxFile, "utf-8"));
                if (rawOld && Array.isArray(rawOld.entries)) oldEntries = rawOld.entries;
            }
        } catch { /* 旧 index 损坏则跳过合并 */ }
        if (!f.existsSync(newRoot)) {
            f.mkdirSync(getPathMod().dirname(newRoot), {recursive: true});
            try {
                f.renameSync(oldRoot, newRoot);
            } catch (e: any) {
                if (e?.code !== "EXDEV") throw e;
                f.cpSync(oldRoot, newRoot, {recursive: true});
                f.rmSync(oldRoot, {recursive: true, force: true});
            }
        } else {
            // 新目录已存在：把旧目录中不重名的条目并入新目录
            const oldEntries = f.readdirSync(oldRoot, {withFileTypes: true}) as any[];
            for (const d of oldEntries) {
                if (d.name === INDEX_FILE) continue; // 索引单独合并，旧 index 在合并后删除
                const src = `${oldRoot}/${d.name}`;
                const dst = `${newRoot}/${d.name}`;
                if (f.existsSync(dst)) continue;
                try {
                    f.renameSync(src, dst);
                } catch {
                    f.cpSync(src, dst, {recursive: true});
                    f.rmSync(src, {recursive: true, force: true});
                }
            }
            // 清理已空的旧目录
            try { if (f.readdirSync(oldRoot).length === 0) f.rmdirSync(oldRoot); } catch { /* 忽略 */ }
        }
        // 合并旧索引条目并改写 trashPath 前缀到新根
        const idxFile = `${newRoot}/${INDEX_FILE}`;
        try {
            let cur: any = {version: 1, entries: []};
            if (f.existsSync(idxFile)) {
                try {
                    const raw = JSON.parse(f.readFileSync(idxFile, "utf-8"));
                    if (raw && Array.isArray(raw.entries)) cur = {version: 1, entries: raw.entries};
                } catch { /* 新 index 损坏则用旧条目重建 */ }
            }
            const seen = new Set(cur.entries.map((e: any) => e?.id).filter(Boolean));
            for (const e of oldEntries) {
                if (e && e.id && !seen.has(e.id)) {
                    cur.entries.push(e);
                    seen.add(e.id);
                }
            }
            let changed = false;
            for (const e of cur.entries) {
                if (typeof e?.trashPath !== "string") continue;
                const norm = e.trashPath.replace(/\\/g, "/");
                if (norm.toLowerCase().startsWith(oldRoot.toLowerCase() + "/")) {
                    e.trashPath = newRoot + norm.slice(oldRoot.length);
                    changed = true;
                }
            }
            if (changed || oldEntries.length) {
                f.mkdirSync(newRoot, {recursive: true});
                f.writeFileSync(idxFile, JSON.stringify(cur, null, 2), "utf-8");
            }
        } catch {
            // index 损坏时留给 loadIndex 兜底为空
        }
        // 合并完成后清理旧索引文件与已空的旧目录
        try {
            const oldIdxFile = `${oldRoot}/${INDEX_FILE}`;
            if (f.existsSync(oldIdxFile)) f.rmSync(oldIdxFile, {force: true});
            if (f.existsSync(oldRoot) && f.readdirSync(oldRoot).length === 0) f.rmdirSync(oldRoot);
        } catch { /* 忽略清理失败 */ }
    } catch (e) {
        console.warn("[trash] 回收站迁移到库外根目录失败:", e);
    }
}

const INDEX_FILE = "index.json";

interface TrashEntry {
    id: string;
    origin: string;    // 插件内部路径(思源虚拟路径或系统绝对路径,与删除时一致)
    trashPath: string; // 回收站内的完整路径(桌面端系统路径,移动端内核路径)
    isDir: boolean;
    time: number;
}

interface TrashIndex {
    version: number;
    entries: TrashEntry[];
}

let indexCache: TrashIndex | null = null;

async function loadIndex(): Promise<TrashIndex> {
    if (indexCache) return indexCache;
    if (isNativeAvailable()) ensureLegacyTrashMigrated();
    try {
        let raw: string;
        if (isNativeAvailable()) {
            raw = getFs().readFileSync(pluginTrashRoot() + "/" + INDEX_FILE, "utf-8");
        } else {
            raw = await readTextFile(KERNEL_TRASH_ROOT + "/" + INDEX_FILE);
        }
        const parsed = JSON.parse(raw);
        if (parsed && Array.isArray(parsed.entries)) {
            indexCache = {version: 1, entries: parsed.entries};
            return indexCache;
        }
    } catch {
        // 文件不存在/损坏:从空开始
    }
    indexCache = {version: 1, entries: []};
    return indexCache;
}

async function saveIndex(): Promise<void> {
    const data = JSON.stringify(indexCache, null, 2);
    if (isNativeAvailable()) {
        const f = getFs();
        const root = pluginTrashRoot();
        f.mkdirSync(root, {recursive: true});
        f.writeFileSync(root + "/" + INDEX_FILE, data, "utf-8");
    } else {
        await mkdir(KERNEL_TRASH_ROOT);
        await writeFile(KERNEL_TRASH_ROOT + "/" + INDEX_FILE, data);
    }
}

// 把插件内部路径映射为回收站内的镜像路径:
//   /data/a/b.md        → <trash>/data/a/b.md(data 内镜像相对路径)
//   E:\HOME\X\a.md      → <trash>/external/E/HOME/X/a.md(绝对路径镜像,冒号丢弃)
//   /home/u/a.md        → <trash>/external/home/u/a.md
// 桌面端 <trash> 为库外根 .vt 的系统绝对路径；移动端为 KERNEL_TRASH_ROOT。
function mirrorPath(origin: string): string {
    const ws = getWorkspacePath();
    if (!ws) throw new Error("无法获取思源工作空间路径");
    const base = isNativeAvailable() ? pluginTrashRoot() : KERNEL_TRASH_ROOT;
    let sys = origin;
    if (isSharedStoragePath(origin)) {
        // 共享文件夹:shared://Download/a.md → <trash>/external/shared/Download/a.md
        return base + "/external/shared/" + (sharedStorageRelPath(origin) || "root");
    }
    if (isKernelPath(origin)) {
        sys = toSystemPath(origin, ws).replace(/\\/g, "/");
        const dataRoot = (ws.replace(/[\\/]+$/, "") + "/data").replace(/\\/g, "/");
        if (sys.toLowerCase().startsWith(dataRoot.toLowerCase())) {
            return base + "/data" + sys.slice(dataRoot.length);
        }
    }
    // 外部路径:统一正斜杠,丢掉盘符冒号与开头斜杠,挂到 external/ 下
    const flat = sys.replace(/\\/g, "/").replace(/^([A-Za-z]):/, "$1").replace(/^\/+/, "");
    return base + "/external/" + flat;
}

// 移动文件/目录:原生优先 rename(同盘瞬时),跨盘 EXDEV 降级 cp+rm;内核走 renameFile
function moveRecursive(from: string, to: string): void {
    const f = getFs();
    try {
        f.renameSync(from, to);
        return;
    } catch (e: any) {
        if (e?.code !== "EXDEV") throw e;
    }
    f.cpSync(from, to, {recursive: true});
    f.rmSync(from, {recursive: true, force: true});
}

async function movePath(from: string, to: string, kernel: boolean): Promise<void> {
    if (kernel) {
        await renameFile(from, to);
    } else {
        moveRecursive(from, to);
    }
}

async function removePath(p: string, kernel: boolean): Promise<void> {
    if (kernel) {
        await removeFile(p);
    } else {
        getFs().rmSync(p, {recursive: true, force: true});
    }
}

async function pathExists(p: string, kernel: boolean): Promise<boolean> {
    if (!kernel) {
        try {
            return getFs().existsSync(p);
        } catch {
            return false;
        }
    }
    try {
        const entries = await readDir(dirname(p));
        return Array.isArray(entries) && entries.some(e => e.name === basename(p));
    } catch {
        return false;
    }
}

function isDirOnDisk(sysPath: string): boolean {
    try {
        return getFs().statSync(sysPath).isDirectory();
    } catch {
        return false;
    }
}

// 同名冲突:追加时间后缀,保证"路径尽量不变"且不覆盖已有回收站内容
async function resolveCollision(target: string, kernel: boolean): Promise<string> {
    if (!(await pathExists(target, kernel))) return target;
    return target + " (回收站 " + new Date().toISOString().slice(11, 19).replace(/:/g, "") + ")";
}

function restoreStamp(): string {
    const d = new Date();
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

// ===== 系统回收站 =====

// execFile 包装:非零退出码/stderr 都算失败
function runCmd(cmd: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
        let cp: any;
        try {
            const req = getNativeRequire();
            if (!req) throw new Error("Node 集成不可用(需要思源桌面端)");
            cp = req("child_process");
        } catch (e) {
            reject(e);
            return;
        }
        cp.execFile(cmd, args, {windowsHide: true, timeout: 20000}, (err: Error | null, _so: string, se: string) => {
            if (err) reject(new Error(se?.trim() || err.message));
            else resolve();
        });
    });
}

// PowerShell 单引号字面量转义(内部 ' 写成 '')
function psQuote(s: string): string {
    return "'" + String(s).replace(/'/g, "''") + "'";
}

async function systemTrashWin(sysPath: string, isDir: boolean): Promise<void> {
    const fn = isDir ? "DeleteDirectory" : "DeleteFile";
    const script =
        `Add-Type -AssemblyName Microsoft.VisualBasic; ` +
        `[Microsoft.VisualBasic.FileIO.FileSystem]::${fn}(${psQuote(sysPath)},` +
        `'OnlyErrorDialogs','SendToRecycleBin')`;
    await runCmd("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script]);
}

async function systemTrashMac(sysPath: string): Promise<void> {
    await runCmd("osascript", [
        "-e", `tell application "Finder" to delete POSIX file ${JSON.stringify(sysPath)}`,
    ]);
}

async function systemTrashLinux(sysPath: string): Promise<void> {
    await runCmd("gio", ["trash", sysPath]);
}

// ===== 对外入口 =====

export interface DeleteResult {
    mode: TrashMode;   // 实际执行的模式(可能因环境降级)
    note?: string;     // 附加说明(展示给用户)
}

// 统一删除入口:按当前模式把文件移入回收站。
// 网盘路径不走本地回收站(数据在云端,由网盘自己的回收站兜底);
// Git 仓库路径直接提交删除(历史可追溯,不需要本地回收站)。
// 环境不支持回收站时抛错中止 —— 文件保持原样,绝不静默永久删除。
export interface DeleteOptions {
    /**
     * 强制走插件回收站（忽略设置里的「系统回收站」）。
     * 同步引擎用它：同步删文件是程序行为，必须留在插件自己的回收站里，
     * 才能和同步记录对得上、也避免系统回收站里的文件被用户当垃圾清掉。
     */
    forcePluginTrash?: boolean;
}

export async function deleteToTrash(path: string, isDir: boolean, opts?: DeleteOptions): Promise<DeleteResult> {
    // 插件库条目根是链接:删除只摘链接,外部真实数据一个字节都不动。
    // 必须挡在回收站流程之前 —— 系统回收站 API 与跨卷 copy+rm 都可能顺着链接搬走外部数据。
    if (isLibraryEntryRoot(path)) {
        await removeLibraryEntry(libraryEntryNameOf(path));
        return {mode: "plugin", note: "已取消同步,外部文件保持原样"};
    }

    if (isOutlookPath(path) || isImapPath(path)) {
        throw new Error("邮箱挂载为只读,不支持删除邮件(请到邮箱客户端操作)");
    }

    if (isBaiduPath(path)) {
        await removeFile(path);
        return {mode: "plugin", note: "网盘文件已删除,可在百度网盘回收站找回"};
    }

    if (isOneDrivePath(path)) {
        await removeFile(path);
        return {mode: "plugin", note: "OneDrive 文件已删除,可在 OneDrive 回收站找回"};
    }

    // 共享文件夹(Android shared://):数据在公共存储,不能用内核 rename 进回收站;
    // 统一跨后端移入插件回收站(复制到回收站后删源),恢复时再复制回 shared://。
    if (isSharedStoragePath(path)) {
        const st = await sharedStat(path);
        if (!st?.exists) throw new Error(`文件不存在: ${path}`);
        // 共享存储上不能用 readDir 探测目录:对文件调用目录桥接会抛异常,容易误判成目录,
        // 进而把文件当目录 copyTree → 报 "path is a directory"。以 stat 的 isDir 为准。
        isDir = !!st.isDir;
        const mirror = await resolveCollision(mirrorPath(path), true);
        await moveEntry(path, dirname(mirror), isDir);
        const idx = await loadIndex();
        idx.entries.unshift({
            id: "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
            origin: path,
            trashPath: mirror,
            isDir,
            time: Date.now(),
        });
        if (idx.entries.length > 500) idx.entries.length = 500;
        await saveIndex();
        return {mode: "plugin", note: "已移入插件回收站(可在回收站中恢复)"};
    }

    if (isGitRepoPath(path)) {
        await removeFile(path);
        return {mode: "plugin", note: "已提交删除到仓库,可在提交历史中找回"};
    }

    const native = isNativeAvailable();
    const kernel = !native;
    let mode: TrashMode = opts?.forcePluginTrash ? "plugin" : currentMode;
    let downgradeNote = "";
    if (mode === "system" && kernel) {
        mode = "plugin";
        downgradeNote = "移动端不支持系统回收站,已改用插件回收站;";
    }

    if (mode === "system") {
        const sysPath = toSystemPath(path, getWorkspacePath());
        try {
            // Electron 渲染进程(nodeIntegration)暴露 window.process
            const platform: string = (window as any).process?.platform || "win32";
            if (platform === "darwin") {
                await systemTrashMac(sysPath);
            } else if (platform === "linux") {
                await systemTrashLinux(sysPath);
            } else {
                await systemTrashWin(sysPath, isDir);
            }
            return {mode: "system", note: "已移入系统回收站"};
        } catch (e) {
            // 系统回收站失败:中止删除并上抛,绝不静默转直删
            throw new Error(`移入系统回收站失败: ${e}(文件保持原样)`);
        }
    }

    // plugin 模式
    if (kernel && !isKernelPath(path)) {
        throw new Error("移动端仅支持删除工作空间内的文件,外部路径请在桌面端操作");
    }
    const sysPath = toSystemPath(path, getWorkspacePath());
    if (!isSiyuanPath(path) && !/^(?:[A-Za-z]:[\\/]|\/|\\\\)/.test(path)) {
        throw new Error(`无法识别的路径: ${path}`);
    }
    if (!(await pathExists(kernel ? path : sysPath, kernel))) {
        throw new Error(`文件不存在: ${kernel ? path : sysPath}`);
    }
    const mirror = await resolveCollision(mirrorPath(path), kernel);
    const target = mirror;
    if (kernel) {
        // 内核 renameFile 自动创建目标父目录,支持文件与目录
        await movePath(path, target, true);
    } else {
        const f = getFs();
        const pth = getPathMod();
        f.mkdirSync(pth.dirname(target), {recursive: true});
        moveRecursive(sysPath, target);
    }

    const idx = await loadIndex();
    idx.entries.unshift({
        id: "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
        origin: path,
        trashPath: target,
        isDir: isDir || (!kernel && isDirOnDisk(target)),
        time: Date.now(),
    });
    // index 上限:只保留最近 500 条(回收站内孤儿文件由"清空"处理)
    if (idx.entries.length > 500) idx.entries.length = 500;
    await saveIndex();
    return {mode: "plugin", note: downgradeNote + "已移入插件回收站(可在回收站中恢复)"};
}

// ===== 回收站管理(对话框用) =====

export interface TrashListItem {
    id: string;
    origin: string;
    isDir: boolean;
    time: number;
    sizeBytes: number;
    fileCount: number;
}

function measureTrashPath(f: any, p: string, depth = 0): {size: number; count: number} {
    if (depth > 30) return {size: 0, count: 1};
    try {
        const st = f.statSync(p);
        if (st.isDirectory()) {
            let size = 0;
            let count = 0;
            for (const name of f.readdirSync(p)) {
                if (count > 5000) break;
                const child = measureTrashPath(f, `${p}/${name}`, depth + 1);
                size += child.size;
                count += child.count;
            }
            return {size, count};
        }
        return {size: Number(st.size) || 0, count: 1};
    } catch {
        return {size: 0, count: 1};
    }
}

// 列出仍在磁盘上的回收站条目(index 里记录但文件已被手动清理的跳过)
export async function listTrashItems(): Promise<TrashListItem[]> {
    const idx = await loadIndex();
    const out: TrashListItem[] = [];
    if (isNativeAvailable()) {
        const f = getFs();
        for (const e of idx.entries) {
            try {
                if (!f.existsSync(e.trashPath)) continue;
            } catch {
                continue;
            }
            const m = measureTrashPath(f, e.trashPath);
            out.push({id: e.id, origin: e.origin, isDir: e.isDir, time: e.time, sizeBytes: m.size, fileCount: m.count});
        }
        return out;
    }
    // 内核后端:按父目录批量 readDir,避免逐条请求
    const dirNames = new Map<string, Set<string> | null>();
    for (const e of idx.entries) {
        const parent = dirname(e.trashPath);
        if (!dirNames.has(parent)) {
            try {
                const entries = await readDir(parent);
                dirNames.set(parent, new Set(Array.isArray(entries) ? entries.map(x => x.name) : []));
            } catch {
                dirNames.set(parent, null);
            }
        }
        const names = dirNames.get(parent);
        if (!names || !names.has(basename(e.trashPath))) continue;
        out.push({id: e.id, origin: e.origin, isDir: e.isDir, time: e.time, sizeBytes: 0, fileCount: 1});
    }
    return out;
}

// ===== 保留天数与过期清理（对齐 Obsidian trash 的 retentionDays） =====

export interface TrashSettings {
    retentionDays: number;
}

export function normalizeTrashRetentionDays(raw: any): number {
    const n = Number(raw);
    if (!Number.isFinite(n) || n <= 0) return 30;
    return Math.min(3650, Math.max(1, Math.round(n)));
}

export async function loadTrashSettings(): Promise<TrashSettings> {
    try {
        const raw = await trashPluginRef?.loadData?.("trash.json");
        return {retentionDays: normalizeTrashRetentionDays(raw?.retentionDays ?? raw)};
    } catch {
        return {retentionDays: 30};
    }
}

export async function saveTrashSettings(settings: TrashSettings): Promise<TrashSettings> {
    const next = {retentionDays: normalizeTrashRetentionDays(settings.retentionDays)};
    try {
        await trashPluginRef?.saveData?.("trash.json", next);
    } catch {
        // 设置持久化失败不影响当前会话使用
    }
    return next;
}

export function isTrashItemExpired(item: Pick<TrashListItem, "time">, retentionDays: number, now = Date.now()): boolean {
    const days = normalizeTrashRetentionDays(retentionDays);
    return item.time > 0 && now - item.time > days * 86400000;
}

/** 清理超过保留天数的回收站条目。 */
export async function purgeExpiredTrash(retentionDays: number): Promise<number> {
    const items = await listTrashItems();
    const expired = items.filter(it => isTrashItemExpired(it, retentionDays));
    let removed = 0;
    for (const item of expired) {
        try {
            await purgeTrashItem(item.id);
            removed++;
        } catch {
            // 单条失败继续清理其余
        }
    }
    return removed;
}

export interface TrashPreview {
    text: string;
    binary: boolean;
    truncated: boolean;
    files: Array<{path: string; size: number}>;
}

function truncatePreview(text: string, maxChars = 8000): {text: string; truncated: boolean} {
    if (text.length <= maxChars) return {text, truncated: false};
    return {text: text.slice(0, maxChars), truncated: true};
}

function looksBinary(text: string): boolean {
    if (!text) return false;
    const sample = text.slice(0, 2048);
    let bad = 0;
    for (let i = 0; i < sample.length; i++) {
        const c = sample.charCodeAt(i);
        if (c === 0 || (c < 7) || (c > 13 && c < 32)) bad++;
    }
    return bad / sample.length > 0.05;
}

/** 读取回收站条目的文本预览；文件夹列出内部文件清单。 */
export async function readTrashPreview(id: string): Promise<TrashPreview> {
    const idx = await loadIndex();
    const e = idx.entries.find(x => x.id === id);
    if (!e) throw new Error("条目不存在或已被清理");
    const files: Array<{path: string; size: number}> = [];
    if (isNativeAvailable()) {
        const f = getFs();
        if (!f.existsSync(e.trashPath)) throw new Error("回收站中的文件已不存在");
        if (e.isDir) {
            const walk = (dir: string, rel: string, depth: number) => {
                if (files.length >= 200 || depth > 20) return;
                let names: string[] = [];
                try { names = f.readdirSync(dir); } catch { return; }
                for (const name of names) {
                    const p = `${dir}/${name}`;
                    const r = rel ? `${rel}/${name}` : name;
                    try {
                        const st = f.statSync(p);
                        if (st.isDirectory()) walk(p, r, depth + 1);
                        else files.push({path: r, size: Number(st.size) || 0});
                    } catch { /* 忽略瞬时变化 */ }
                }
            };
            walk(e.trashPath, "", 0);
            const lines = files.map(x => `${x.path}  (${x.size} B)`);
            const t = truncatePreview(lines.join("\n") || "（空文件夹）");
            return {text: t.text, truncated: t.truncated, binary: false, files};
        }
        try {
            const st = f.statSync(e.trashPath);
            if (Number(st.size) > 512 * 1024) {
                return {text: `文件较大（${st.size} B），不加载文本预览`, truncated: true, binary: false, files: [{path: basename(e.origin), size: Number(st.size) || 0}]};
            }
            const text = f.readFileSync(e.trashPath, "utf-8") as string;
            files.push({path: basename(e.origin), size: Number(st.size) || 0});
            if (looksBinary(text)) return {text: "二进制文件，无法以文本预览", truncated: false, binary: true, files};
            const t = truncatePreview(text);
            return {text: t.text, truncated: t.truncated, binary: false, files};
        } catch (err) {
            return {text: `无法预览：${(err as Error)?.message || err}`, truncated: false, binary: false, files};
        }
    }
    if (e.isDir) return {text: "移动端暂不支持文件夹内容预览", truncated: false, binary: false, files};
    try {
        const text = await readTextFile(e.trashPath);
        if (looksBinary(text)) return {text: "二进制文件，无法以文本预览", truncated: false, binary: true, files};
        const t = truncatePreview(text);
        return {text: t.text, truncated: t.truncated, binary: false, files};
    } catch (err) {
        return {text: `无法预览：${(err as Error)?.message || err}`, truncated: false, binary: false, files};
    }
}

// 恢复:移回原位;原位已存在同名时不覆盖,恢复为「xxx (恢复 yyyy-MM-dd HHmmss)」
export async function restoreFromTrash(id: string): Promise<{origin: string; restoredAs: string}> {
    const idx = await loadIndex();
    const i = idx.entries.findIndex(e => e.id === id);
    if (i < 0) throw new Error("记录不存在或已被恢复");
    const e = idx.entries[i];
    const kernel = !isNativeAvailable();
    if (!(await pathExists(e.trashPath, kernel))) throw new Error("回收站内的文件已不存在(可能被手动清理)");

    let dest: string;
    if (kernel) {
        if (isSharedStoragePath(e.origin)) {
            dest = e.origin;
            if ((await sharedStat(dest))?.exists) {
                dest = sharedStorageChildVPath(sharedStorageParent(dest), basename(dest) + " (恢复 " + restoreStamp() + ")");
            }
            await moveEntry(e.trashPath, sharedStorageParent(dest), e.isDir);
        } else if (isKernelPath(e.origin)) {
            dest = e.origin;
            if (await pathExists(dest, true)) {
                dest = joinPath(dirname(dest), basename(dest) + " (恢复 " + restoreStamp() + ")");
            }
            await movePath(e.trashPath, dest, true);
        } else {
            throw new Error("移动端无法恢复工作空间外的条目,请在桌面端操作");
        }
    } else {
        const f = getFs();
        const pth = getPathMod();
        const originSys = toSystemPath(e.origin, getWorkspacePath());
        dest = originSys;
        if (f.existsSync(dest)) {
            dest = pth.join(pth.dirname(originSys), pth.basename(originSys) + " (恢复 " + restoreStamp() + ")");
        }
        f.mkdirSync(pth.dirname(dest), {recursive: true});
        moveRecursive(e.trashPath, dest);
    }

    idx.entries.splice(i, 1);
    await saveIndex();
    return {origin: e.origin, restoredAs: dest};
}

// 彻底删除单条(真正从磁盘删除回收站内的副本)
export async function purgeTrashItem(id: string): Promise<void> {
    const idx = await loadIndex();
    const i = idx.entries.findIndex(e => e.id === id);
    if (i < 0) return;
    try {
        await removePath(idx.entries[i].trashPath, !isNativeAvailable());
    } finally {
        idx.entries.splice(i, 1);
        await saveIndex();
    }
}

// 清空插件回收站:删除整个回收站目录内容并重置 index
export async function emptyPluginTrash(): Promise<void> {
    if (isNativeAvailable()) {
        ensureLegacyTrashMigrated();
        const f = getFs();
        const root = pluginTrashRoot();
        if (f.existsSync(root)) {
            f.rmSync(root, {recursive: true, force: true});
        }
    } else {
        try {
            await removeFile(KERNEL_TRASH_ROOT);
        } catch {
            // 根不存在视为已空
        }
    }
    indexCache = {version: 1, entries: []};
    await saveIndex();
}

// 在系统文件管理器中打开回收站目录(找起来直观;仅桌面端)
export function revealPluginTrash(): void {
    ensureLegacyTrashMigrated();
    const f = getFs();
    const root = pluginTrashRoot();
    f.mkdirSync(root, {recursive: true});
    // 回收站根一定是文件夹;revealInSystemExplorer 对文件夹直接走资源管理器打开
    void revealInSystemExplorer(root, true);
}

// 供显示用:条目名(原路径的最后一段)
export function trashItemName(origin: string): string {
    return basename(origin);
}