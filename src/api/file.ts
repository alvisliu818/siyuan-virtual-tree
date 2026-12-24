import {getAttachmentUploadDir} from "../utils/attachment-location";
import {recordAttachmentOriginalName} from "../utils/attachment-original-names";
import {DirEntry} from "../types";
import {isKernelPath, joinPath, basename, isSyFilePath} from "../utils/path";
import {isBaiduPath} from "../utils/baidu-path";
import {isOneDrivePath} from "../utils/onedrive-path";
import {isSharedStoragePath} from "../utils/shared-storage-path";
import {
    sharedListDir,
    sharedMkdir,
    sharedReadBinaryFile,
    sharedReadTextFile,
    sharedRemove,
    sharedRename,
    sharedWriteBinaryFile,
    sharedWriteTextFile,
} from "./shared-storage";
import {isOutlookPath} from "../utils/outlook-path";
import {isImapPath} from "../utils/imap-path";
import {imapListDir, imapReadFile} from "./imap-mail";
import {isWeblinkPath, isBmarksPath, linkMountReadDir, weblinkText} from "../utils/link-mount";
import {isActionPath, actionSpecOf} from "../utils/action-mount";
import {mailListDir, mailReadFile} from "./outlook-mail";
import {isGitRepoPath} from "../utils/git-repo-path";
import {decodeAuto} from "../utils/encoding";
import {sortFileEntries} from "../utils/file-name-sort";
import {bumpScanVersion} from "../utils/scan-cache";
import {
    bdCreateDir,
    bdDownloadFile,
    bdListDir,
    bdRemove,
    bdRename,
    bdUploadFile,
} from "./baidu-pan";
import {odCreateDir, odDownloadFile, odListDir, odRemove, odRename, odUploadFile} from "./onedrive";
import {
    gitCreateDir,
    gitDownloadFile,
    gitListDir,
    gitRemove,
    gitRename,
    gitUploadFile,
} from "./git-repo";
import {
    nativeCopyFile,
    nativeMkdir,
    nativeReadBinaryFile,
    nativeReadDir,
    nativeReadTextFile,
    nativeRemoveFile,
    nativeRenameFile,
    nativeWriteBinaryFile,
    nativeWriteFile,
} from "./native-fs";
import {isNativeFsAvailable} from "./native-fs";
import {getWorkspacePath, toSystemPath} from "../utils/system-path";
import {isLibraryPath} from "../utils/library-path";
import {libraryListDir, libraryRemove, libraryRename, redirectLibraryPath} from "./library";
import {getMergeSources, isMergePath, joinMergeSourcePath, mergePathOf, mergeRelOf, mergeUidOf} from "../utils/merge-mount";
import {captureWriteBaseline, isVersionOnWriteTrackable, queueVersionOnWrite} from "../version-control/version-on-write";

// 文件访问多后端:
// - 内核路径(工作空间根相对路径:/data/...、/conf/...、/ 等,见 isKernelPath) → 思源内核 /api/file/*
// - 系统绝对路径(如 E:\HOME\BaiduSyncdisk) → 原生 Node fs(工作空间外)
// - 百度网盘虚拟路径(bdpan://...) → 网盘网页接口(cookie 鉴权,见 api/baidu-pan.ts)
// - Git 仓库虚拟路径(github://...、gitee://...) → 官方 REST API(见 api/git-repo.ts)
// - 插件库路径(/data/storage/petal/<插件>/library/...) → 见下方 redirectLibraryPath
// 每个导出函数按路径类型分流,外部路径在非桌面端(无 Node 集成)会抛出可读错误。
//
// 插件库分流放在最前面,把库内路径**换成当前形态真正能访问的路径**后复用下面所有分支:
// 桌面端换成系统绝对路径(走原生 fs,原地写,保住 junction/符号链接);
// 移动端换成条目绑定的 github:// / gitee:// 路径(链接不会被思源同步到移动端)。
// 详见 api/library.ts 顶部说明。

// 内核 API 鉴权头(本地桌面端无需 token,此处防御性补充)
function authHeaders(): Record<string, string> {
    const w = window as any;
    const token = w?.siyuan?.config?.system?.conf?.api?.token;
    return token ? {Authorization: `Token ${token}`} : {};
}

// 通用 JSON POST,校验 code 字段
// 导出供其它模块复用(如文档菜单的导入 Markdown),避免各处重复写 fetch + 鉴权头
export async function postJSON<T = any>(url: string, data: any): Promise<T> {
    const resp = await fetch(url, {
        method: "POST",
        headers: {"Content-Type": "application/json", ...authHeaders()},
        body: JSON.stringify(data),
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: ${url}`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.msg || `API error: ${url}`);
    return json.data as T;
}

// 目录请求走 XHR：部分内核/客户端组合下，内嵌 fetch 包装对 /api/file/readDir 的
// POST 缓存路径会永久挂起（实测 fetch 默认缓存与 cache:reload 都可能卡住），
// XHR 能稳定直达内核。仅用于只读目录枚举，避免影响其它接口。
function postJSONViaXHR<T = any>(url: string, data: any): Promise<T> {
    return new Promise<T>((resolve, reject) => {
        try {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", url, true);
            xhr.setRequestHeader("Content-Type", "application/json");
            const token = (window as any)?.siyuan?.config?.system?.conf?.api?.token;
            if (token) xhr.setRequestHeader("Authorization", `Token ${token}`);
            xhr.onload = () => {
                if (xhr.status < 200 || xhr.status >= 300) {
                    reject(new Error(`HTTP ${xhr.status}: ${url}`));
                    return;
                }
                try {
                    const json = JSON.parse(xhr.responseText || "{}");
                    if (json.code !== 0) reject(new Error(json.msg || `API error: ${url}`));
                    else resolve(json.data as T);
                } catch (e) {
                    reject(e instanceof Error ? e : new Error(String(e)));
                }
            };
            xhr.onerror = () => reject(new Error(`network error: ${url}`));
            xhr.ontimeout = () => reject(new Error(`timeout: ${url}`));
            xhr.send(JSON.stringify(data));
        } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
        }
    });
}

// 内核 /api/file/readDir 在并发请求过多时会卡死整个目录接口（实测 30 并发仅 10 个返回，随后
// 所有 readDir 永久超时）。这里全局串行排队，并合并同一路径的并发请求，保证多面板同时扫描也稳定。
let kernelReadDirTail: Promise<unknown> = Promise.resolve();
const kernelReadDirInflight = new Map<string, Promise<any>>();
function kernelReadDirQueued(kernelPath: string): Promise<any> {
    const existing = kernelReadDirInflight.get(kernelPath);
    if (existing) return existing;
    const run = () => postJSONViaXHR<any>("/api/file/readDir", {path: kernelPath});
    const p = kernelReadDirTail.then(run, run);
    kernelReadDirTail = p.then(() => undefined, () => undefined);
    kernelReadDirInflight.set(kernelPath, p);
    p.then(() => {
        if (kernelReadDirInflight.get(kernelPath) === p) kernelReadDirInflight.delete(kernelPath);
    }, () => {
        if (kernelReadDirInflight.get(kernelPath) === p) kernelReadDirInflight.delete(kernelPath);
    });
    return p;
}

// 读取内核文件正文：同样走 XHR，避免内嵌 fetch 包装在批量扫描时永久挂起。
function getKernelFileViaXHR(path: string): Promise<ArrayBuffer> {
    return new Promise<ArrayBuffer>((resolve, reject) => {
        try {
            const xhr = new XMLHttpRequest();
            xhr.open("POST", "/api/file/getFile", true);
            xhr.responseType = "arraybuffer";
            xhr.setRequestHeader("Content-Type", "application/json");
            const token = (window as any)?.siyuan?.config?.system?.conf?.api?.token;
            if (token) xhr.setRequestHeader("Authorization", `Token ${token}`);
            xhr.onload = () => {
                const data = xhr.response as ArrayBuffer | null;
                if (xhr.status === 202) {
                    let msg = "";
                    try {
                        msg = new TextDecoder().decode(new Uint8Array(data || new ArrayBuffer(0)));
                        const parsed = JSON.parse(msg);
                        if (parsed && parsed.msg) msg = parsed.msg;
                    } catch { /* 非 JSON 错误体按原文处理 */ }
                    reject(new Error(`读取文件失败: ${path} (${msg})`));
                    return;
                }
                if (xhr.status < 200 || xhr.status >= 300) {
                    reject(new Error(`读取文件失败: ${path} (${xhr.status})`));
                    return;
                }
                resolve(data || new ArrayBuffer(0));
            };
            xhr.onerror = () => reject(new Error(`读取文件失败: ${path} (network error)`));
            xhr.ontimeout = () => reject(new Error(`读取文件失败: ${path} (timeout)`));
            xhr.send(JSON.stringify({path}));
        } catch (e) {
            reject(e instanceof Error ? e : new Error(String(e)));
        }
    });
}

// 读取文本文件内容(/api/file/getFile 返回原始二进制)
// 自动检测编码:UTF-8 优先,失败回退 GBK(保存时统一写回 UTF-8)
export async function readTextFile(path: string): Promise<string> {
    // 合并挂载:先按源顺序定位真实文件,再走正常读取
    if (isMergePath(path)) return readTextFile(await resolveMergePath(path));
    path = redirectLibraryPath(path);
    // 百度网盘路径走网盘接口下载
    if (isBaiduPath(path)) return decodeAuto(new Uint8Array(await bdDownloadFile(path)));
    if (isOneDrivePath(path)) return decodeAuto(new Uint8Array(await odDownloadFile(path)));
    // Android 共享文件夹路径走 JSAndroid 桥接分块读取
    if (isSharedStoragePath(path)) return sharedReadTextFile(path);
    if (isOutlookPath(path)) {
        const r = await mailReadFile(path);
        return typeof r === "string" ? r : decodeAuto(new Uint8Array(r));
    }
    if (isImapPath(path)) {
        try {
            const r = await imapReadFile(path);
            console.info("[syfe-imap] readTextFile ok, type=", typeof r, "len=", typeof r === "string" ? r.length : (r as ArrayBuffer).byteLength);
            return typeof r === "string" ? r : decodeAuto(new Uint8Array(r));
        } catch (e) {
            console.error("[syfe-imap] readTextFile failed:", (e as Error)?.stack || (e as Error)?.message || e);
            throw e;
        }
    }
    if (isWeblinkPath(path)) return weblinkText(path);
    if (isActionPath(path)) return JSON.stringify(actionSpecOf(path) || {}, null, 1);
    if (isGitRepoPath(path)) return decodeAuto(new Uint8Array(await gitDownloadFile(path)));
    // 工作空间外路径走原生 fs
    if (!isKernelPath(path)) return nativeReadTextFile(path);
    return decodeAuto(new Uint8Array(await getKernelFileViaXHR(path)));
}

// 读取二进制文件内容
export async function readBinaryFile(path: string): Promise<ArrayBuffer> {
    if (isMergePath(path)) return readBinaryFile(await resolveMergePath(path));
    path = redirectLibraryPath(path);
    // 百度网盘路径走网盘接口下载
    if (isBaiduPath(path)) return bdDownloadFile(path);
    if (isOneDrivePath(path)) return odDownloadFile(path);
    if (isSharedStoragePath(path)) return sharedReadBinaryFile(path);
    if (isOutlookPath(path)) {
        const r = await mailReadFile(path);
        return typeof r === "string" ? new TextEncoder().encode(r).buffer : r;
    }
    if (isGitRepoPath(path)) return gitDownloadFile(path);
    // 工作空间外路径走原生 fs
    if (!isKernelPath(path)) return nativeReadBinaryFile(path);
    return getKernelFileViaXHR(path);
}

// 写盘前取样磁盘旧内容作为「写盘前」基线(已有基线时不重复读)
async function prepareVersionOnWriteBaseline(path: string, content: string): Promise<void> {
    if (!isVersionOnWriteTrackable(path, content)) return;
    try {
        captureWriteBaseline(path, await readTextFile(path));
    } catch {
        // 新文件/读取失败:没有基线就不补「写盘前」,不影响写盘
    }
}

// 写入文件内容(/api/file/putFile,multipart)
export async function writeFile(path: string, content: string): Promise<void> {
    bumpScanVersion();
    // 合并挂载:已存在的文件写回它所在的源;新文件落到第一个源
    if (isMergePath(path)) return writeFile(await resolveMergePath(path, true), content);
    if (isWeblinkPath(path) || isBmarksPath(path) || isActionPath(path) || isImapPath(path)) throw new Error("动作挂载为只读(点击条目执行;编辑请右键「编辑…」)");
    if (isWeblinkPath(path) || isBmarksPath(path)) throw new Error("链接/收藏挂载为只读");
    if (isOutlookPath(path)) throw new Error("邮箱挂载为只读,不支持修改邮件");
    path = redirectLibraryPath(path);
    if (isSyFilePath(path)) throw new Error(".sy 是思源原生文档，不能由本插件直接写入；请使用思源自己的编辑器，或改用 .md 文件");
    await prepareVersionOnWriteBaseline(path, content);
    // 百度网盘路径走 precreate/分片/create 上传(覆盖)
    if (isBaiduPath(path)) {
        await bdUploadFile(path, new TextEncoder().encode(content));
        queueVersionOnWrite(path, content);
        return;
    }
    if (isOneDrivePath(path)) {
        await odUploadFile(path, new TextEncoder().encode(content));
        queueVersionOnWrite(path, content);
        return;
    }
    if (isSharedStoragePath(path)) {
        await sharedWriteTextFile(path, content);
        queueVersionOnWrite(path, content);
        return;
    }
    if (isGitRepoPath(path)) {
        await gitUploadFile(path, new TextEncoder().encode(content));
        queueVersionOnWrite(path, content);
        return;
    }
    if (!isKernelPath(path)) {
        await nativeWriteFile(path, content);
        queueVersionOnWrite(path, content);
        return;
    }
    const fd = new FormData();
    fd.append("path", path);
    fd.append("modTime", Date.now().toString());
    fd.append("file", new Blob([content], {type: "application/octet-stream"}), "file");
    const resp = await fetch("/api/file/putFile", {
        method: "POST",
        headers: authHeaders(), // 不设 Content-Type,让浏览器自动添加 multipart boundary
        body: fd,
    });
    if (!resp.ok) throw new Error(`写入文件失败: ${path} (${resp.status})`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.msg || `写入文件失败: ${path}`);
    queueVersionOnWrite(path, content);
}

// 写入二进制文件内容(/api/file/putFile,multipart)
// 用于 Office 文档(docx/xlsx/pptx)等二进制格式的保存
export async function writeBinaryFile(path: string, data: ArrayBuffer | Uint8Array): Promise<void> {
    bumpScanVersion();
    if (isMergePath(path)) return writeBinaryFile(await resolveMergePath(path, true), data);
    if (isWeblinkPath(path) || isBmarksPath(path) || isActionPath(path) || isImapPath(path)) throw new Error("动作挂载为只读");
    if (isWeblinkPath(path) || isBmarksPath(path)) throw new Error("链接/收藏挂载为只读");
    if (isOutlookPath(path)) throw new Error("邮箱挂载为只读,不支持修改邮件");
    path = redirectLibraryPath(path);
    if (isSyFilePath(path)) throw new Error(".sy 是思源原生文档，不能由本插件直接写入；请使用思源自己的编辑器，或改用 .md 文件");
    // 百度网盘路径走 precreate/分片/create 上传(覆盖)
    if (isOneDrivePath(path)) return odUploadFile(path, data instanceof Uint8Array ? data : new Uint8Array(data));
    if (isSharedStoragePath(path)) return sharedWriteBinaryFile(path, data);
    if (isBaiduPath(path)) {
        const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
        return bdUploadFile(path, bytes);
    }
    if (isGitRepoPath(path)) {
        const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
        return gitUploadFile(path, bytes);
    }
    if (!isKernelPath(path)) return nativeWriteBinaryFile(path, data);
    const fd = new FormData();
    fd.append("path", path);
    fd.append("modTime", Date.now().toString());
    // 统一转成以 ArrayBuffer 为底层的 Uint8Array,满足 BlobPart 的类型要求
    // (TS 5.7 起 Uint8Array 带 ArrayBufferLike 泛型参数,SharedArrayBuffer 不可赋给 BlobPart)
    const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
    fd.append("file", new Blob([bytes]), "file");
    const resp = await fetch("/api/file/putFile", {
        method: "POST",
        headers: authHeaders(), // 不设 Content-Type,让浏览器自动添加 multipart boundary
        body: fd,
    });
    if (!resp.ok) throw new Error(`写入文件失败: ${path} (${resp.status})`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.msg || `写入文件失败: ${path}`);
}

// ===== 合并挂载(union mount)=====
// 虚拟路径 merge://<uid>[/<相对路径>] 不落盘:
//   目录 → 各源对应相对目录的并集(同名目录继续合并,同名文件以靠前的源为准)
//   文件 → 按源顺序找到第一个存在该文件的源;新建文件落到第一个源
// 删除/改名/建目录等跨源语义不明确的操作在各自入口显式拒绝。

// 列出合并目录:逐个源读同名相对目录,按文件名去重合并
async function readMergeDir(path: string): Promise<DirEntry[]> {
    const uid = mergeUidOf(path);
    const rel = mergeRelOf(path);
    const sources = getMergeSources(uid);
    if (sources.length === 0) {
        throw new Error("合并挂载的源已不存在(挂载项可能已被取消挂载)");
    }
    const out: DirEntry[] = [];
    const index = new Map<string, number>();
    for (const src of sources) {
        if (isMergePath(src)) continue; // 不允许合并挂载套合并挂载
        let list: DirEntry[] = [];
        try {
            list = await readDir(joinMergeSourcePath(src, rel));
        } catch (e) {
            // 某个源没有这一层目录/暂时不可达:跳过,不影响其它源
            console.warn("[siyuan-file-editor] merge readDir skipped source:", src, rel, e);
            continue;
        }
        for (const e of Array.isArray(list) ? list : []) {
            const name = String(e?.name || "");
            if (!name) continue;
            const hit = index.get(name);
            if (hit === undefined) {
                index.set(name, out.length);
                out.push({...e, path: mergePathOf(uid, rel ? `${rel}/${name}` : name)});
            } else if (e.isDir && !out[hit].isDir) {
                // 一边是文件一边是目录:按目录处理,展开时继续合并
                out[hit] = {...out[hit], isDir: true, size: 0};
            }
        }
    }
    return out;
}

// 把合并路径落到真实源路径。
// forWrite=false:必须找到真实存在的文件(读);forWrite=true:找不到时落到第一个源(新建)。
export async function resolveMergePath(path: string, forWrite = false): Promise<string> {
    const uid = mergeUidOf(path);
    const rel = mergeRelOf(path);
    const sources = getMergeSources(uid);
    if (sources.length === 0) throw new Error("合并挂载的源已不存在(挂载项可能已被取消挂载)");
    if (!rel) throw new Error("合并挂载的根目录不能直接读写文件");
    const slash = rel.lastIndexOf("/");
    const dirRel = slash >= 0 ? rel.slice(0, slash) : "";
    const name = slash >= 0 ? rel.slice(slash + 1) : rel;
    for (const src of sources) {
        if (isMergePath(src)) continue;
        try {
            const list = await readDir(joinMergeSourcePath(src, dirRel));
            if (Array.isArray(list) && list.some(e => String(e?.name || "") === name && !e.isDir)) {
                return joinMergeSourcePath(src, rel);
            }
        } catch {
            // 该源没有这层目录,继续看下一个源
        }
    }
    if (forWrite) return joinMergeSourcePath(sources[0], rel);
    throw new Error(`合并挂载中找不到文件: ${name}`);
}

// 创建目录(/api/file/putFile,isDir=true)
export async function mkdir(path: string): Promise<void> {
    if (isMergePath(path)) throw new Error("合并挂载是只读的目录视图:新建目录请在某个源文件夹里操作");
    if (isWeblinkPath(path) || isBmarksPath(path) || isActionPath(path) || isImapPath(path)) throw new Error("动作挂载为只读");
    if (isWeblinkPath(path) || isBmarksPath(path)) throw new Error("链接/收藏挂载为只读");
    if (isOutlookPath(path)) throw new Error("邮箱挂载为只读,不支持新建");
    path = redirectLibraryPath(path);
    // 百度网盘路径走网盘建目录接口
    if (isBaiduPath(path)) return bdCreateDir(path);
    if (isOneDrivePath(path)) return odCreateDir(path);
    if (isSharedStoragePath(path)) return sharedMkdir(path);
    if (isGitRepoPath(path)) return gitCreateDir(path);
    if (!isKernelPath(path)) return nativeMkdir(path);
    const fd = new FormData();
    fd.append("path", path);
    fd.append("isDir", "true");
    fd.append("modTime", Date.now().toString());
    fd.append("file", new Blob([], {type: "application/octet-stream"}), "file");
    const resp = await fetch("/api/file/putFile", {
        method: "POST",
        headers: authHeaders(),
        body: fd,
    });
    if (!resp.ok) throw new Error(`创建目录失败: ${path} (${resp.status})`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.msg || `创建目录失败: ${path}`);
}

// 列出目录内容(/api/file/readDir)
// 兼容多种响应格式:data 可能是 {entries:[...]},也可能是数组,也可能是 null
// /data/assets 可能有上万文件，思源内核 readDir 会慢到分钟级（实测 5k 文件 70s）。
// assets 表里已有全部资源路径，直接 SQL 合成目录条目，避免扫描磁盘。
async function readAssetsDirFromSQL(): Promise<DirEntry[]> {
    const rows = await querySQL("SELECT path FROM assets LIMIT 20000");
    return sortFileEntries(rows.map((row: any) => String(row?.path || ""))
        .filter((p: string) => p.startsWith("assets/"))
        .map((p: string) => ({
            name: basename(p),
            size: 0,
            isDir: false,
            updated: "",
        })));
}

export async function readDir(path: string): Promise<DirEntry[]> {
    // 合并挂载:多源目录并集(条目 path 改写为 merge:// 子路径,逐级可展开)
    if (isMergePath(path)) return readMergeDir(path);
    // 百度网盘路径走网盘列目录接口(条目自带 bdpan:// 子路径)
    if (isBaiduPath(path)) return bdListDir(path);
    if (isOneDrivePath(path)) return odListDir(path);
    if (isSharedStoragePath(path)) return sharedListDir(path);
    if (isImapPath(path)) return imapListDir(path);
    if (isOutlookPath(path)) return mailListDir(path);
    if (isBmarksPath(path)) return linkMountReadDir(path);
    if (isGitRepoPath(path)) return gitListDir(path);
    // 插件库:桌面端读真实链接,移动端按注册表合成(条目自带 github:// 子路径)
    if (isLibraryPath(path)) return libraryListDir(path);
    if (path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() === "/data/assets") {
        return readAssetsDirFromSQL();
    }
    if (!isKernelPath(path)) return nativeReadDir(path);
    // 桌面端直接用原生 fs 列工作空间目录：比内核 /api/file/readDir 快得多，也绕开内核
    // 目录接口在连续/并发请求约 20 次后整体死锁的问题（3.9 Windows 实测）。移动端无 Node 时回落内核。
    if (isNativeFsAvailable()) {
        const ws = getWorkspacePath();
        if (ws) {
            try {
                return await nativeReadDir(toSystemPath(path, ws));
            } catch (e) {
                // 路径不存在等情况保持与内核接口一致的拒绝语义，避免调用方把错误当空目录
                throw e;
            }
        }
    }
    // 内核 /api/file/readDir 需要 JSON body 提供 path；部分内核在 URL 带 `?path=` 时会一直挂起，这里只走 body（XHR 避免 fetch 缓存问题）
    // SiYuan 3.9 Windows 对根目录 `/data`（不带尾斜杠）的 readDir 会卡住不返回，加尾斜杠可立即返回。
    const kernelPath = path.replace(/\\/g, "/").replace(/\/+$/, "") === "/data" ? "/data/" : path;
    const data = await kernelReadDirQueued(kernelPath);
    // 情况1:data 本身是数组
    if (Array.isArray(data)) return data;
    // 情况2:data.entries 是数组(注意:若 data 是数组,data.entries 会是 Array.prototype.entries 函数)
    if (data && Array.isArray(data.entries)) return data.entries;
    // 情况3:其他情况返回空数组
    console.warn("[siyuan-file-editor] readDir unexpected response:", path, typeof data, data);
    return [];
}

// 重命名/移动文件(/api/file/renameFile)
export async function renameFile(path: string, newPath: string): Promise<void> {
    bumpScanVersion();
    if (isMergePath(path) || isMergePath(newPath)) throw new Error("合并挂载是只读的联合视图:改名请到对应的源文件夹里操作");
    if (isWeblinkPath(path) || isBmarksPath(path) || isActionPath(path) || isImapPath(path) || isWeblinkPath(newPath) || isBmarksPath(newPath)) throw new Error("动作挂载为只读(改名用右键「重命名」改显示名)");
    if (isWeblinkPath(path) || isBmarksPath(path) || isWeblinkPath(newPath) || isBmarksPath(newPath)) throw new Error("链接/收藏挂载为只读");
    if (isOutlookPath(path) || isOutlookPath(newPath)) throw new Error("邮箱挂载为只读,不支持改名");
    // 插件库条目改名要同步注册表,否则「取消同步」按名字找不到条目
    if (isLibraryPath(path) || isLibraryPath(newPath)) return libraryRename(path, newPath);
    // 百度网盘路径走网盘改名接口(仅同目录改名)
    if (isBaiduPath(path)) return bdRename(path, newPath);
    if (isOneDrivePath(path)) return odRename(path, newPath);
    if (isSharedStoragePath(path) || isSharedStoragePath(newPath)) {
        if (!isSharedStoragePath(path) || !isSharedStoragePath(newPath)) {
            throw new Error("共享文件夹路径只能在共享文件夹内部重命名,跨位置请使用移动/复制");
        }
        return sharedRename(path, newPath);
    }
    if (isGitRepoPath(path)) return gitRename(path, newPath);
    if (!isKernelPath(path)) return nativeRenameFile(path, newPath);
    await postJSON("/api/file/renameFile", {path, newPath});
}

// 删除文件或目录(/api/file/removeFile)
export async function removeFile(path: string, path2?: string): Promise<void> {
    bumpScanVersion();
    if (isMergePath(path)) throw new Error("合并挂载是只读的联合视图:删除请到对应的源文件夹里操作");
    if (isWeblinkPath(path) || isBmarksPath(path) || isActionPath(path) || isImapPath(path)) throw new Error("动作挂载为只读(移除请右键「取消挂载」)");
    if (isWeblinkPath(path) || isBmarksPath(path)) throw new Error("链接/收藏挂载为只读");
    if (isOutlookPath(path)) throw new Error("邮箱挂载为只读,不支持删除邮件(请到邮箱客户端操作)");
    // 插件库条目根只摘链接(外部数据不动),条目内部按普通文件删除
    if (isLibraryPath(path)) return libraryRemove(path);
    // 百度网盘路径走网盘删除接口(目录递归删除,进回收站)
    if (isBaiduPath(path)) return bdRemove(path);
    if (isOneDrivePath(path)) return odRemove(path);
    if (isSharedStoragePath(path)) return sharedRemove(path);
    if (isGitRepoPath(path)) return gitRemove(path);
    if (!isKernelPath(path)) return nativeRemoveFile(path);
    await postJSON("/api/file/removeFile", {path});
}

// 复制文件(/api/file/copyFile)
export async function copyFile(src: string, dest: string): Promise<void> {
    if (isMergePath(src) || isMergePath(dest)) throw new Error("合并挂载是只读的联合视图:复制请到对应的源文件夹里操作");
    src = redirectLibraryPath(src);
    dest = redirectLibraryPath(dest);
    // 百度网盘路径暂不支持复制(读端下载 + 写端分片上传的代价较高)
    if (isBaiduPath(src) || isBaiduPath(dest)) {
        throw new Error("百度网盘目录暂不支持复制,请使用官方客户端");
    }
    if (isGitRepoPath(src) || isGitRepoPath(dest)) {
        throw new Error("Git 仓库暂不支持复制,请在仓库网页端操作");
    }
    // 共享文件夹路径(任一端):走通用读写原语复制(内核/原生/共享之间都能互通)
    if (isSharedStoragePath(src) || isSharedStoragePath(dest)) {
        await writeBinaryFile(dest, await readBinaryFile(src));
        return;
    }
    if (!isKernelPath(src)) return nativeCopyFile(src, dest);
    // 内核 /api/file/copyFile 仅限 assets/ 路径,任意工作空间文件用读写原语复制
    await writeBinaryFile(dest, await readBinaryFile(src));
}

// ===== 移动/复制(文件+文件夹,内核/原生双后端,支持跨后端) =====
// 内核 renameFile 支持目录但要求目标不存在;copyFile 不支持目录(内核直接拒绝)。
// 因此:同后端移动走 rename;目录复制与跨后端走递归 copyTree;跨后端移动 = 复制+删源。
// 目标已存在的覆盖确认由 UI 层负责(先 removeFile 目标再调用这里)。

function normGuardPath(p: string): string {
    return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

function assertLocalBackend(p: string): void {
    if (isMergePath(p)) throw new Error("合并挂载是只读的联合视图:移动/复制请到对应的源文件夹里操作");
    if (isBaiduPath(p)) throw new Error("百度网盘目录暂不支持移动/复制,请使用官方客户端");
    if (isGitRepoPath(p)) throw new Error("Git 仓库暂不支持移动/复制,请在仓库网页端操作");
}

function assertDestValid(src: string, dest: string, isDir: boolean): void {
    const s = normGuardPath(src);
    const d = normGuardPath(dest);
    if (d === s) throw new Error("目标位置与源相同");
    if (isDir && d.startsWith(s + "/")) throw new Error("不能把文件夹移动/复制到它自己的子目录里");
}

// 递归复制目录:逐层 readDir + mkdir;文件按后端组合选原语
// (内核→内核用 copyFile 保住文档寻址语义,其余二进制读写,跨后端通用)
async function copyTree(src: string, dest: string): Promise<void> {
    await mkdir(dest);
    const entries = await readDir(src);
    for (const e of entries) {
        const s = joinPath(src, e.name);
        const d = joinPath(dest, e.name);
        if (e.isDir) {
            await copyTree(s, d);
        } else if (isKernelPath(s) && isKernelPath(d)) {
            await copyFile(s, d);
        } else {
            await writeBinaryFile(d, await readBinaryFile(s));
        }
    }
}

// 复制文件/文件夹到 destDir(保持同名),返回目标路径
export async function copyEntry(src: string, destDir: string, isDir: boolean): Promise<string> {
    src = redirectLibraryPath(src);
    destDir = redirectLibraryPath(destDir);
    assertLocalBackend(src);
    assertLocalBackend(destDir);
    const dest = joinPath(destDir, basename(src));
    assertDestValid(src, dest, isDir);
    if (isSharedStoragePath(src) || isSharedStoragePath(dest)) {
        if (isDir) await copyTree(src, dest);
        else await copyFile(src, dest);
    } else if (!isDir && isKernelPath(src) && isKernelPath(dest)) {
        await copyFile(src, dest);
    } else if (!isKernelPath(src) && !isKernelPath(dest)) {
        await nativeCopyFile(src, dest);
    } else {
        await copyTree(src, dest);
    }
    return dest;
}

// 移动文件/文件夹到 destDir(保持同名),返回目标路径
export async function moveEntry(src: string, destDir: string, isDir: boolean): Promise<string> {
    src = redirectLibraryPath(src);
    destDir = redirectLibraryPath(destDir);
    assertLocalBackend(src);
    assertLocalBackend(destDir);
    const dest = joinPath(destDir, basename(src));
    assertDestValid(src, dest, isDir);
    // OneDrive 两端都走 Graph PATCH(文件/文件夹同一接口,跨目录用 parentReference)
    if (isOneDrivePath(src) || isOneDrivePath(dest)) {
        if (!isOneDrivePath(src) || !isOneDrivePath(dest)) {
            throw new Error("OneDrive 暂不支持与本地目录之间直接移动,请使用官方客户端或先下载再上传");
        }
        await odRename(src, dest);
        return dest;
    }
    // 共享文件夹:两端都在共享文件夹内走 rename;跨后端(工作空间/系统目录 ↔ 共享文件夹)用 复制+删源
    // 跨后端移动文件必须走 copyFile:copyTree 会先 readDir(src),对文件调用共享/内核目录接口会报
    // “Path is not a directory”(曾导致手机端把共享文件移入回收站/同步远端删除整轮失败)。
    if (isSharedStoragePath(src) || isSharedStoragePath(dest)) {
        if (isSharedStoragePath(src) && isSharedStoragePath(dest)) {
            await sharedRename(src, dest);
        } else {
            if (isDir) await copyTree(src, dest);
            else await copyFile(src, dest);
            await removeFile(src);
        }
        return dest;
    }
    if (isKernelPath(src) && isKernelPath(dest)) {
        await postJSON("/api/file/renameFile", {path: src, newPath: dest});
    } else if (!isKernelPath(src) && !isKernelPath(dest)) {
        await nativeRenameFile(src, dest);
    } else {
        if (isDir) await copyTree(src, dest);
        else await copyFile(src, dest);
        await removeFile(src);
    }
    return dest;
}

// 执行思源内核 SQL 查询(/api/query/sql)
export async function querySQL(stmt: string): Promise<any[]> {
    return await postJSON<any[]>("/api/query/sql", {stmt});
}

// 列出所有笔记本(/api/notebook/lsNotebooks)
export async function lsNotebooks(): Promise<any[]> {
    const data = await postJSON<{notebooks: any[]}>("/api/notebook/lsNotebooks", {});
    return (data && Array.isArray(data.notebooks)) ? data.notebooks : [];
}

// 按路径列出笔记本下的子文档(/api/filetree/listDocsByPath)
// path 为 .sy 相对路径(如 /20260906113500-abc/xxx.sy),根传 "/"
export async function listDocsByPath(notebook: string, path: string): Promise<any[]> {
    const data = await postJSON<{files: any[]}>("/api/filetree/listDocsByPath", {notebook, path});
    return (data && Array.isArray(data.files)) ? data.files : [];
}

// 导入本地 Markdown 文件/文件夹到思源笔记本(/api/import/importStdMd)
// localPath 必须是内核可访问的系统绝对路径,且不能是工作空间子路径(内核限制)
// toPath:"/"=笔记本根;"/<docId>.sy"=导入为该文档的子文档
// skipRoot:文件夹导入时跳过根文件夹层级(思源右键导入不传,即保留文件夹名层级)
export async function importStdMd(notebook: string, localPath: string, toPath: string, skipRoot = false): Promise<void> {
    await postJSON("/api/import/importStdMd", {notebook, localPath, toPath, skipRoot});
}

// 上传本地文件为思源资源(/api/asset/upload),返回资源相对路径(如 assets/xxx.md)
// 供"导入 md 时把源文件作为资源插入文档"用
// assetsDirPath 省略时按「附件路径模板/文件夹规则/基础保存目录」解析;解析为空交给内核默认 assets/
export async function uploadAsset(fileName: string, data: ArrayBuffer | Blob, assetsDirPath?: string, notePath = "", ctx: Record<string, any> = {}): Promise<string> {
    const form = new FormData();
    const blob = (data instanceof Blob) ? data : new Blob([data]);
    form.append("file[]", blob, fileName);
    const dir = assetsDirPath === undefined ? getAttachmentUploadDir(fileName, notePath, ctx) : assetsDirPath;
    if (dir) form.append("assetsDirPath", dir);
    // FormData 不能手动设 Content-Type(要带 boundary),故不用 postJSON
    const resp = await fetch("/api/asset/upload", {
        method: "POST",
        headers: {...authHeaders()},
        body: form,
    });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}: /api/asset/upload`);
    const json = await resp.json();
    if (json.code !== 0) throw new Error(json.msg || "上传资源失败");
    const first = json?.data?.succFiles?.[0];
    const url = first?.path || first?.url || Object.values(json?.data?.succMap || {})[0] || "";
    if (!url) throw new Error("上传资源失败:内核未返回资源路径");
    // 记住附件首次进入工作区时的文件名，供 {{originalAttachmentFileName}} 与整理命名使用
    recordAttachmentOriginalName(String(url), fileName);
    return String(url);
}

// 在文档最前面插入一个块(用 markdown 源码)。
// 用于把"源文件资源链接"做成引述块顶到文档头部。
export async function insertBlockAtDocTop(docId: string, markdown: string): Promise<void> {
    const rows = await querySQL(`SELECT id FROM blocks WHERE parent_id = '${docId.replace(/'/g, "''")}' ORDER BY sort ASC LIMIT 1`);
    const payload: Record<string, any> = {dataType: "markdown", data: markdown, parentID: docId};
    const firstId = Array.isArray(rows) && rows[0] && rows[0].id ? String(rows[0].id) : "";
    if (firstId) {
        // 文档非空:插到第一个子块之前
        payload.nextID = firstId;
    }
    await postJSON("/api/block/insertBlock", payload);
}

// ===== 思源文档树操作(对齐思源文档树右键菜单的原生能力) =====
// 供虚拟文档树/标签面板的「原生」文档菜单使用,操作结果与在思源文档树里操作完全一致。

// 新建文档(/api/filetree/createDocWithMd),返回新文档 id。
// path 为新文档的人类可读路径(如 /Parent/未命名文档);给定 parentID 时挂到该文档下,path 只需 "/标题"。
export async function createDocWithMd(notebook: string, path: string, markdown: string, parentID?: string): Promise<string> {
    const payload: Record<string, any> = {notebook, path, markdown};
    if (parentID) payload.parentID = parentID;
    return await postJSON<string>("/api/filetree/createDocWithMd", payload);
}

// 强制内核把挂起的文件树事务与 SQL 索引队列立即落库(/api/sqlite/flushTransaction)。
// 为什么需要:内核 createDocWithMd 返回时只保证了 .sy 文件与 blocktrees 内存索引,
// blocks SQL 表走独立的异步刷写队列(秒级),这期间按 id 查 blocks 会查空。
export async function flushTransaction(): Promise<void> {
    try {
        await postJSON("/api/sqlite/flushTransaction", {});
    } catch {
        // 老版本内核没有该 API 或临时失败:静默忽略,调用方按查询结果自行兜底
    }
}

// 重命名文档(/api/filetree/renameDocByID,内核自动解析 notebook/path)
export async function renameDocByID(id: string, title: string): Promise<void> {
    await postJSON("/api/filetree/renameDocByID", {id, title});
}

// 删除文档(/api/filetree/removeDocByID)
export async function removeDocByID(id: string): Promise<void> {
    await postJSON("/api/filetree/removeDocByID", {id});
}

// 移动文档(/api/filetree/moveDocsByID,与思源原生文档树拖拽/页签移动同款接口):
// toID 为笔记本 id → 移到该笔记本顶层;为文档 id → 作为该文档的子文档。
// 移入自身子树等非法目标由内核校验并返回非 0 code(postJSON 抛错)。
export async function moveDocsByID(fromIDs: string[], toID: string): Promise<void> {
    await postJSON("/api/filetree/moveDocsByID", {fromIDs, toID});
}

// 复制副本(仅文档自身内容,/api/filetree/duplicateDoc)
export async function duplicateDoc(id: string): Promise<void> {
    await postJSON("/api/filetree/duplicateDoc", {id});
}

// 复制文档树(连同全部子文档,/api/filetree/duplicateDocTree)
export async function duplicateDocTree(id: string): Promise<void> {
    await postJSON("/api/filetree/duplicateDocTree", {id});
}

// 重命名笔记本(/api/notebook/renameNotebook)
export async function renameNotebook(notebook: string, name: string): Promise<void> {
    await postJSON("/api/notebook/renameNotebook", {notebook, name});
}

// 读取块属性(/api/attr/getBlockAttrs),文档自定义图标在 attrs.icon
export async function getBlockAttrs(id: string): Promise<Record<string, string>> {
    return await postJSON<Record<string, string>>("/api/attr/getBlockAttrs", {id});
}

// 写块属性(/api/attr/setBlockAttrs)。注意 alias 为逗号分隔的多值(内核 file_test.go:
// Alias: "Algebra,Math,Geometry"),追加别名须读旧值拼接,不能整字段覆盖。
export async function setBlockAttrs(id: string, attrs: Record<string, string>): Promise<void> {
    await postJSON("/api/attr/setBlockAttrs", {id, attrs});
}

// 导出文档 Markdown(/api/export/exportMdContent → {hPath, content})
export async function exportMdContent(id: string): Promise<{hPath: string; content: string}> {
    return await postJSON<{hPath: string; content: string}>("/api/export/exportMdContent", {id});
}

// 块引用文本(/api/block/getRefText),复制块引用/Markdown 链接用
export async function getRefText(id: string): Promise<string> {
    return await postJSON<string>("/api/block/getRefText", {id});
}

// 文档人类可读路径(/api/filetree/getHPathByID),复制 HPath 用
export async function getHPathByID(id: string): Promise<string> {
    return await postJSON<string>("/api/filetree/getHPathByID", {id});
}

// 块/文档信息(/api/block/getBlockInfo → {box, path, ...});box = 所属笔记本 ID。
// 不存在的 id 内核返回 500,调用方自行 try/catch。
export async function getBlockInfo(id: string): Promise<{box?: string; path?: string; rootID?: string; rootTitle?: string}> {
    return await postJSON<{box?: string; path?: string; rootID?: string; rootTitle?: string}>("/api/block/getBlockInfo", {id});
}
