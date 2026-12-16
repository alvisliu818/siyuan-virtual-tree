// 属性面板里的 .sylink 链接路径:可点击定位到文件,文件不存在时在面板里直接标出来。
//
// 思源把自定义属性渲染成 `<textarea data-name="custom-xxx">`(见 common.js 的
// 属性对话框),值本身是纯文本,没法点。这里在 textarea 下面插一行"路径胶囊":
// 文件名 + 所在目录 + 状态点,点一下用资源管理器定位/选中该文件。
//
// 存在性只在面板展开时检查(用户正在看的那一刻),不走后台全库扫描,避免常驻 IO。
// 同一路径 3 秒内复用结果,防止输入时反复读盘。
import {showMessage} from "siyuan";
import {getBlockAttrs, querySQL} from "../api/file";
import {getNativeRequire} from "../utils/native-require";
import {isMobileFrontend} from "../utils/platform";
import {DOC_LINK_ATTR_PATHS} from "../api/doc-link-placements";
import {locatePathInMountTree, mountScopeFor} from "../utils/mount-scope";

const CACHE_MS = 3000;
const existenceCache = new Map<string, {exists: boolean; ts: number}>();

function nodeApi(): {fs: any; cp: any} | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        return {fs: req("fs"), cp: req("child_process")};
    } catch {
        return null;
    }
}

function pathExists(path: string, force = false): boolean {
    const api = nodeApi();
    if (!api || !path) return false;
    const hit = existenceCache.get(path);
    if (!force && hit && Date.now() - hit.ts < CACHE_MS) return hit.exists;
    let exists = false;
    try {
        exists = api.fs.existsSync(path);
    } catch {
        exists = false;
    }
    existenceCache.set(path, {exists, ts: Date.now()});
    return exists;
}

function baseName(path: string): string {
    const parts = String(path || "").split(/[\\/]/).filter(Boolean);
    return parts.length ? parts[parts.length - 1] : path;
}

function dirName(path: string): string {
    const text = String(path || "");
    const i = Math.max(text.lastIndexOf("\\"), text.lastIndexOf("/"));
    return i > 0 ? text.slice(0, i) : text;
}

// 走思源自己的 IPC：渲染进程 send("siyuan-cmd", {cmd, filePath})，
// 主进程用 shell.showItemInFolder / openPath 处理。比自己 spawn explorer.exe 稳，
// 也不会因为参数里的空格/中文被 explorer 解析错（之前就是点了没反应）。
function siyuanCmd(cmd: "showItemInFolder" | "openPath", filePath: string): boolean {
    const req = getNativeRequire();
    if (!req) return false;
    try {
        const electron = req("electron");
        const ipc = electron?.ipcRenderer;
        if (!ipc || typeof ipc.send !== "function") return false;
        ipc.send("siyuan-cmd", {cmd, filePath});
        return true;
    } catch {
        return false;
    }
}

// 资源管理器定位并选中文件;文件没了就打开它原来的目录(目录也没了就只提示)
function revealPath(path: string): void {
    const api = nodeApi();
    if (!api) return;
    const exists = pathExists(path, true);
    if (exists) {
        if (!siyuanCmd("showItemInFolder", path)) {
            try {
                api.cp.execFile("explorer.exe", ["/select," + path], {windowsHide: true});
            } catch {
                showMessage(`打开文件位置失败:${path}`, 4000, "error");
            }
        }
        return;
    }
    const dir = dirName(path);
    const dirExists = dir ? pathExists(dir, true) : false;
    showMessage(`链接文件已不存在:${path}`, 6000, "error");
    if (dirExists && !siyuanCmd("openPath", dir)) {
        try {
            api.cp.execFile("explorer.exe", [dir], {windowsHide: true});
        } catch {
            // 目录打不开就算了,前面的提示已经说明位置
        }
    }
}

type DotTone = "explorer" | "tree" | "bad";

/**
 * 行尾的小圆点动作:资源管理器定位、虚拟树定位都用同一个点样式,
 * 含义靠颜色区分 + 悬浮提示说明(不占文字宽度)。
 */
export function buildActionDot(title: string, tone: DotTone, onClick: () => void): HTMLElement {
    const btn = document.createElement("span");
    btn.className = `syfe-dl-act is-${tone}`;
    btn.title = title;
    btn.addEventListener("click", e => {
        e.preventDefault();
        e.stopPropagation();
        onClick();
    });
    const dot = document.createElement("i");
    dot.className = "syfe-dl-act__dot";
    btn.appendChild(dot);
    return btn;
}

/**
 * 「虚拟树定位」圆点:文件还在、且能落到虚拟文档树的某个挂载根下时才给。
 * 属性面板行 / 链接清单面板共用,保证判定与提示文案不漂移。
 */
export function buildMountLocateDot(path: string, exists: boolean): HTMLElement | null {
    if (!exists) return null;
    const hit = mountScopeFor(path);
    if (!hit) return null;
    return buildActionDot(`在虚拟文档树中定位到该文件\n挂载点:${hit.root}`, "tree", () => locatePathInMountTree(path));
}

function buildRow(path: string): HTMLElement {
    const exists = pathExists(path);
    const row = document.createElement("div");
    row.className = "syfe-dl-hint__row";
    row.dataset.path = path;
    row.title = path;

    const dot = document.createElement("span");
    dot.className = "syfe-dl-hint__dot";
    dot.style.cssText = `width:6px;height:6px;border-radius:50%;flex:none;background:${exists ? "#3aa675" : "#d04a4a"};`;

    const name = document.createElement("span");
    name.className = "syfe-dl-hint__name";
    name.textContent = baseName(path);
    name.style.cssText = `flex:none;color:${exists ? "var(--b3-theme-on-background)" : "#d04a4a"};`
        + "text-decoration:underline;text-decoration-style:dotted;text-underline-offset:3px;";

    const dir = document.createElement("span");
    dir.className = "syfe-dl-hint__dir";
    dir.textContent = dirName(path);
    dir.style.cssText = "flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;opacity:.55;";

    row.append(dot, name, dir);
    if (!exists) {
        const badge = document.createElement("span");
        badge.className = "syfe-dl-hint__badge";
        badge.textContent = "文件不存在";
        badge.style.cssText = "flex:none;color:#d04a4a;font-weight:500;";
        row.append(badge);
    }
    // 行尾两个小圆点:资源管理器定位(文件没了点它开所在目录)、虚拟树定位
    row.append(buildActionDot(
        exists ? "在资源管理器中定位并选中该文件" : "文件不存在,点击打开所在目录",
        exists ? "explorer" : "bad",
        () => revealPath(path),
    ));
    const treeDot = buildMountLocateDot(path, exists);
    if (treeDot) row.append(treeDot);
    row.style.cssText = "display:flex;align-items:center;gap:6px;font-size:12px;line-height:20px;";
    return row;
}

function rebuild(label: HTMLElement, field: HTMLTextAreaElement | HTMLInputElement): void {
    let hint = label.querySelector<HTMLElement>(".syfe-dl-hint");
    if (!hint) {
        hint = document.createElement("div");
        hint.className = "syfe-dl-hint";
        hint.style.cssText = "margin-top:4px;display:flex;flex-direction:column;gap:2px;";
        label.appendChild(hint);
    }
    const paths = String(field.value || "")
        .split(/\r?\n/)
        .map(p => p.trim())
        .filter(Boolean);
    hint.textContent = "";
    for (const path of paths) hint.appendChild(buildRow(path));
    hint.style.display = paths.length ? "flex" : "none";
}

let installed = false;
let observer: MutationObserver | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;

function scan(): void {
    document.querySelectorAll<HTMLTextAreaElement | HTMLInputElement>(
        `textarea[data-name="${DOC_LINK_ATTR_PATHS}"], input[data-name="${DOC_LINK_ATTR_PATHS}"]`,
    ).forEach(field => {
        const label = (field.closest(".b3-label") || field.parentElement) as HTMLElement | null;
        if (!label) return;
        if (!(field as any).dataset.syfeHintBound) {
            (field as any).dataset.syfeHintBound = "1";
            field.addEventListener("input", () => {
                (field as any).dataset.syfeHintValue = String(field.value || "");
                rebuild(label, field);
            });
        }
        // 值没变就别重建:重建会改 DOM,又触发自己的 MutationObserver,容易自激
        const value = String(field.value || "");
        if ((field as any).dataset.syfeHintValue === value && label.querySelector(".syfe-dl-hint")) return;
        (field as any).dataset.syfeHintValue = value;
        rebuild(label, field);
    });
}

// 节流而不是防抖:思源界面一直在动(光标、状态栏),防抖会被无休止地重置,永远轮不到扫描
function schedule(): void {
    if (timer) return;
    timer = setTimeout(() => {
        timer = null;
        try {
            scan();
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 渲染链接路径提示失败:", e);
        }
    }, 120);
}

/** 启动属性面板里的路径提示;返回卸载函数。移动端不装(没有本地 fs)。 */
export function installDocLinkAttrHint(): () => void {
    if (!nodeApi() || isMobileFrontend()) return () => undefined;
    if (installed) return () => stopDocLinkAttrHint();
    installed = true;
    observer = new MutationObserver(() => schedule());
    observer.observe(document.body, {childList: true, subtree: true});
    schedule();
    return () => stopDocLinkAttrHint();
}

function stopDocLinkAttrHint(): void {
    if (observer) {
        observer.disconnect();
        observer = null;
    }
    if (timer) {
        clearTimeout(timer);
        timer = null;
    }
    installed = false;
}

export interface DocLinkCheckResult {
    blocks: number;
    paths: number;
    missing: string[];
}

/** 面板/命令复用：判断路径存在（带 3 秒缓存，force 时直读） */
export function docLinkPathExists(path: string, force = true): boolean {
    return pathExists(path, force);
}

/** 面板/命令复用：资源管理器定位文件（不存在时提示并开父目录） */
export function revealDocLinkPath(path: string): void {
    revealPath(path);
}

/** 全库检查:查出所有带 custom-syfe-link-paths 的块,逐个验路径是否还在 */
export async function checkAllDocLinkFiles(): Promise<DocLinkCheckResult> {
    const result: DocLinkCheckResult = {blocks: 0, paths: 0, missing: []};
    let rows: any[] = [];
    try {
        rows = await querySQL(
            `SELECT id FROM blocks WHERE ial LIKE '%${DOC_LINK_ATTR_PATHS}%'`,
        ) || [];
    } catch {
        return result;
    }
    for (const row of rows) {
        const id = String(row?.id || "");
        if (!id) continue;
        result.blocks += 1;
        let attrs: any = {};
        try {
            attrs = await getBlockAttrs(id) || {};
        } catch {
            continue;
        }
        const text = String(attrs[DOC_LINK_ATTR_PATHS] || "");
        for (const path of text.split(/\r?\n/).map(p => p.trim()).filter(Boolean)) {
            result.paths += 1;
            if (!pathExists(path, true)) result.missing.push(path);
        }
    }
    return result;
}
