// 挂载到虚拟文档树:菜单项 + 面板内"添加挂载"所需的公共逻辑。
// 选项 = 顶层 + 现有所有挂载节点(带面包屑),供文件树右键、思源文档/块右键、虚拟文档树面板右键共用,
// 实现"支持嵌套挂载":同一个条目可以挂到顶层,也可以挂到任意已挂载节点下面。
//
// 注意:本文件**不要 import ./file-tree**(它 import 了本文件,会成环);
// 需要「挂载思源文档…」选择器的地方(mount-tree-dock)直接引 file-tree 的 pickMountTargetDialog。
import {Menu, Dialog, showMessage} from "siyuan";
import {addMountItem, listMountTargets, hasMounted, getRoots, findMountItem, refreshBlockMountImages, MountItem, MountKind, MountTarget} from "../mount-tree";
import {readDir, querySQL} from "../api/file";
import {basename, dirname, normalizePath, SIYUAN_ROOT} from "../utils/path";
import {showOpenDialog} from "../utils/open-dialog";
import {getNativeRequire} from "../utils/native-require";
import {getBlock, blockTitle} from "../utils/blocks";
import {fileIconHTML, folderIconHTML} from "../utils/icons";
import {docTreeIconHTML, cachedDocIcon} from "../utils/siyuan-icon";
import {isWeblinkPath, isBmarksPath} from "../utils/link-mount";
import {isActionPath, actionSpecOf} from "../utils/action-mount";

export interface MountPayload {
    kind: MountKind;
    name: string;
    path?: string;      // kind=file
    targetId?: string;  // kind=doc / notebook / block
    isDir?: boolean;    // kind=file:是否文件夹
}

// 执行挂载并提示结果
export async function mountPayload(plugin: any, payload: MountPayload, parentUid: string | null): Promise<boolean> {
    try {
        const item = await addMountItem(plugin, payload, parentUid);
        if (!item) {
            showMessage("挂载失败:目标节点已不存在", 3000, "error");
            return false;
        }
        showMessage(`${parentUid ? "已嵌套挂载" : "已挂载到虚拟文档树"}:${payload.name}`, 2500, "info");
        return true;
    } catch (e) {
        showMessage(`挂载失败: ${e}`, 3000, "error");
        return false;
    }
}

// 菜单项 label 是 innerHTML 直插,文本需转义(图片标题/提示文本都是用户内容)
function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// 菜单图标统一用思源内置 icon id / 自带 SVG;虚拟树的图标 HTML 换菜单图标类名即可复用
function menuIconSVG(icon: string): string {
    return `<svg class="b3-menu__icon"><use xlink:href="#${icon}"></use></svg>`;
}

function asMenuIconHTML(html: string): string {
    return String(html || "").replace(/class="[^"]*"/, 'class="b3-menu__icon"');
}

// 挂载目标项的图标与虚拟文档树里对应行保持一致:
// 顶层=根图标;文件/文件夹=虚拟树文件/文件夹图标(含动作/外链);
// 思源文档/笔记本=文档树图标(自定义 emoji 优先,否则按子项有无选文档/文件夹/笔记本)
function targetIconHTML(t: MountTarget): string {
    if (!t.uid) return menuIconSVG("iconFilesRoot");
    if (t.kind === "file") {
        const p = t.path || "";
        const act = isActionPath(p) ? actionSpecOf(p) : null;
        if (act) return menuIconSVG(act.type === "shell" ? "iconTerminal" : "iconCode");
        if (isWeblinkPath(p) || isBmarksPath(p)) return menuIconSVG("iconLink");
        const name = basename(p) || t.label;
        return asMenuIconHTML(t.isDir ? folderIconHTML(name, false) : fileIconHTML(name));
    }
    if (t.kind === "block") return menuIconSVG("iconEdit");
    if (t.kind === "notebook" || t.kind === "doc") {
        const custom = t.targetId ? cachedDocIcon(t.targetId) || "" : "";
        const fallback = t.kind === "notebook" ? "notebook" : (t.hasChildren ? "folder" : "file");
        return asMenuIconHTML(docTreeIconHTML(custom, fallback));
    }
    return menuIconSVG("iconFile");
}

// 可选挂载位置的菜单项(已挂过的打勾)。
// 图片块挂载项按用户要求**不显示缩略图**:显示名(标题→提示文本,都没有退块 id)
// 在挂载时/刷新时已写进 item.name,listMountTargets 的标签尾巴就是它,这里直接渲染。
function targetItems(plugin: any, payload: MountPayload) {
    // 后台保鲜:文档里图片/标题改过 → 写回 item.name 与快照(下次打开即最新);
    // 加载挂载树时也会刷一次,这里主要是兜住会话中的改动
    void refreshBlockMountImages();
    return listMountTargets().map(t => ({
        iconHTML: targetIconHTML(t),
        label: escapeHTML(t.label) + (hasMounted(t.uid, payload.kind, payload.path, payload.targetId) ? " ✓" : ""),
        click: () => {
            void mountPayload(plugin, payload, t.uid);
        },
    } as any));
}

// 作为一项追加到调用方的 Menu 上(文件树 / 思源右键菜单复用其 Menu 实例)
export function addMountMenuItem(menu: Menu, plugin: any, payload: MountPayload): void {
    menu.addItem({
        icon: "iconList",
        label: "挂载到虚拟文档树",
        submenu: targetItems(plugin, payload),
    });
}

// 在虚拟文档/块行下嵌套挂载的前置步骤:该行只是思源数据的展示行,**不是挂载项**
// (没有 uid,挂载子项挂不住),必须先确保树上存在它对应的文档/块挂载项——
// 树上已有同目标挂载(任意位置)直接复用;否则自动把该目标挂到它展示所在的挂载节点
// (ownerUid)下,思路同「固定为手动挂载项」:树上会多一条挂载行,与原虚拟行并存
// (本插件挂载行与引用/自动行设计上不去重)。
// 返回挂载项与是否新建;树上没有且 ownerUid 为空时返回 null(调用方退回顶层挂载)。
export async function ensureTargetMountItem(
    plugin: any,
    kind: "doc" | "block",
    targetId: string,
    name: string,
    ownerUid: string | null,
): Promise<{item: MountItem; created: boolean} | null> {
    // 深度优先找同目标挂载项(直接返回值,不用外层变量——闭包赋值会被 TS 窄化坑)
    const walk = (list: MountItem[]): MountItem | null => {
        for (const it of list) {
            if (it.kind === kind && it.targetId === targetId) return it;
            const hit = walk(it.children || []);
            if (hit) return hit;
        }
        return null;
    };
    const found = walk(getRoots());
    if (found) return {item: found, created: false};
    if (!ownerUid) return null;
    const item = await addMountItem(plugin, {kind, name, targetId}, ownerUid);
    return item ? {item, created: true} : null;
}

// 文件夹虚拟行不是挂载项:嵌套挂载前先确保树上存在该路径对应的文件挂载项——
// 已有同路径挂载(任意位置)直接复用;否则挂到**最近的祖先挂载目录**下(无祖先退回顶层)。
// 与 ensureTargetMountItem 同思路,只是文件按 path 认目标(文档按 targetId)。
// 返回挂载项与是否新建;失败返回 null(调用方退回顶层挂载)。
export async function ensureFileMountItem(
    plugin: any,
    path: string,
    name: string,
): Promise<{item: MountItem; created: boolean} | null> {
    // 路径比较:统一正斜杠 + 去尾分隔符;Windows 盘符/目录大小写可能不一致,再比一层小写
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
    const samePath = (a: string, b: string) => {
        const x = norm(a), y = norm(b);
        return x === y || x.toLowerCase() === y.toLowerCase();
    };
    const under = (dir: string, p: string) => {
        const raw = dir.replace(/\\/g, "/");
        if (raw === "/") {
            // 工作空间根("/")经 norm 会剥成空串,须先分流:它是内核路径的祖先,
            // 但不是盘符/UNC 等原生路径的祖先
            return norm(p).startsWith("/") || p.startsWith("/");
        }
        const d = norm(dir), t = norm(p);
        if (!d) return false;
        const pre = d + "/";
        return (t.startsWith(pre) || t.toLowerCase().startsWith(pre.toLowerCase())) && t.length > d.length;
    };
    // 深度优先一趟拿两样:同路径挂载项(exact,命中即整体返回)+ 最深祖先目录(owner)。
    // owner 用返回值传递而不是外层变量——闭包赋值会被 TS 控制流分析窄化成初始 null(实测踩过)。
    const walk = (list: MountItem[], depth: number): {exact: MountItem | null; owner: MountItem | null; ownerDepth: number} => {
        let best = {owner: null as MountItem | null, ownerDepth: -1};
        for (const it of list) {
            if (it.kind === "file" && it.path && samePath(it.path, path)) {
                return {exact: it, owner: null, ownerDepth: -1};
            }
            if (it.kind === "file" && it.isDir && it.path && under(it.path, path) && depth > best.ownerDepth) {
                best = {owner: it, ownerDepth: depth};
            }
            const sub = walk(it.children || [], depth + 1);
            if (sub.exact) return sub;
            if (sub.ownerDepth > best.ownerDepth) best = {owner: sub.owner, ownerDepth: sub.ownerDepth};
        }
        return {exact: null, owner: best.owner, ownerDepth: best.ownerDepth};
    };
    const {exact, owner} = walk(getRoots(), 0);
    if (exact) return {item: exact, created: false};
    const item = await addMountItem(plugin, {kind: "file", name, path, isDir: true}, owner ? owner.uid : null);
    return item ? {item, created: true} : null;
}

// 显示父链上的一步:挂载行(uid 锚点)或文件/文件夹行(按 path ensure)
export interface MountChainStep {
    kind: "mount" | "file";
    uid?: string;      // kind=mount
    path?: string;     // kind=file
    name: string;
    isDir?: boolean;   // kind=file
}

export interface EnsuredMountItem {
    item: MountItem;
    created: boolean;
    createdItems: MountItem[];  // 链上本次新建的所有挂载项(调用方逐个自动展开)
}

// 沿右键行的**显示父链**逐级 ensure 挂载项,返回点击行对应的挂载项。
//
// 与 ensureFileMountItem 的差别:那个函数"同路径挂载(任意位置)直接复用、否则挂到最近
// 祖先挂载目录"——右键深层虚拟文件夹时,新建的挂载行会出现在祖先挂载行下,而不是用户
// 右键的那条显示链里,用户视角就是"没有挂载到右键的文件夹里"。本函数按显示位置逐级
// 落位:链上每个文件/文件夹行都在**当前位置** ensure(addMountItem 同父同键自动复用,
// 同一文件夹挂在多处是设计允许的,挂载行与虚拟行本就并存不去重)。
//
// 链首必须是挂载行(虚拟行只出现在挂载行子层);解析失败返回 null,调用方退回旧逻辑。
export async function ensureFileMountItemInChain(
    plugin: any,
    chain: MountChainStep[],
): Promise<EnsuredMountItem | null> {
    const top = chain[0];
    if (!top || top.kind !== "mount" || !top.uid) return null;
    let cur = findMountItem(top.uid);
    if (!cur) return null;   // 锚点行刚被取消挂载
    const createdItems: MountItem[] = [];
    for (let i = 1; i < chain.length; i++) {
        const step = chain[i];
        if (step.kind === "mount") {
            // 挂载行锚点:行已是树上的挂载项,跟随它作为下一级的父(它可能嵌在
            // 虚拟行链中间——挂载行的子层里还能再挂别的挂载行)
            const m = step.uid ? findMountItem(step.uid) : null;
            if (!m) return null;
            cur = m;
            continue;
        }
        if (!step.path) return null;
        const existed = hasMounted(cur.uid, "file", step.path);
        const item = await addMountItem(
            plugin,
            {kind: "file", name: step.name, path: step.path, isDir: step.isDir !== false},
            cur.uid,
        );
        if (!item) return null;
        if (!existed && !createdItems.some(it => it.uid === item.uid)) createdItems.push(item);
        cur = item;
    }
    return {item: cur, created: createdItems.length > 0, createdItems};
}

// 独立弹出挂载位置选择菜单
export function showMountTargetMenu(x: number, y: number, plugin: any, payload: MountPayload): void {
    const menu = new Menu();
    for (const it of targetItems(plugin, payload)) {
        menu.addItem(it);
    }
    menu.open({x, y});
}

// 判断路径是文件还是文件夹。
// 注意:不能直接 readDir(目标)——思源内核对**文件**也返回空数组,与"空文件夹"无法区分;
// 必须读父目录再按名字回查 DirEntry.isDir(与标签面板同一套做法)。
// 例外:/data(数据目录)与 /(工作空间根)恒为目录——两者的 dirname 都脱离了
// "父目录仍是内核路径"的前提(dirname 分别是 "/" 与 "",后者还会落到原生 fs 读盘符根),
// 名字回查必然失败,挂出来是不可展开的死行。其余内核路径(/conf 等)走正常回查。
export async function detectIsDir(path: string): Promise<boolean> {
    const norm = path.replace(/[\\/]+$/, "");
    if (norm === SIYUAN_ROOT || path === "/") return true;
    try {
        const list = await readDir(dirname(path));
        const ent = (Array.isArray(list) ? list : []).find(e => e.name === basename(path));
        return ent ? !!ent.isDir : false;
    } catch {
        return false;
    }
}

// 上次资源管理器浏览位置(localStorage 持久化,重启思源后仍记住)
const LAST_BROWSE_DIR_KEY = "syfe-mount-last-dir";

// 系统绝对路径(仅盘符形态;"/data/..." 是工作空间内路径,不能作为原生对话框的起始目录)
const isNativeAbsPath = (p: string) => /^[A-Za-z]:[\\/]/.test(p);

function rememberLastBrowseDir(p: string, isDirPick: boolean): void {
    try {
        // 选中的是文件夹 → 记住它本身;是文件 → 记住所在目录
        const d = isDirPick ? p : dirname(p);
        if (d) localStorage.setItem(LAST_BROWSE_DIR_KEY, d);
    } catch {
        // localStorage 不可用:静默跳过
    }
}

function lastBrowseDir(): string {
    try {
        return localStorage.getItem(LAST_BROWSE_DIR_KEY) || "";
    } catch {
        return "";
    }
}

// 输入路径挂载文件/文件夹(虚拟文档树面板右键「挂载文件/文件夹…」用)。
// 附带「浏览文件…/浏览文件夹…」按钮:直接打开系统资源管理器选择,
// 起始目录 = 输入框已有系统绝对路径时取其父目录,否则取上次浏览位置。
export function promptMountPathDialog(
    title: string,
    onPicked: (p: string, isDir: boolean, name: string) => void,
): void {
    const dialog = new Dialog({
        title,
        content: `
            <div class="b3-dialog__content">
                <div style="margin-bottom:6px;">文件或文件夹路径</div>
                <input class="b3-text-field fn__block" id="syfe-mtree-path" placeholder="E:\\notes 或 /data/子目录/笔记.md" />
                <div style="margin-top:8px;display:flex;gap:8px;">
                    <button class="b3-button b3-button--outline" id="syfe-mtree-browse-file">浏览文件…</button>
                    <button class="b3-button b3-button--outline" id="syfe-mtree-browse-dir">浏览文件夹…</button>
                </div>
                <div style="margin-top:6px;font-size:12px;opacity:.7;">支持工作空间内路径(/data/...;/ 为工作空间根)与系统绝对路径;资源管理器会定位到上次选择的位置</div>
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-mtree-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-mtree-ok">挂载</button>
            </div>`,
        width: "520px",
    });
    const inputEl = dialog.element.querySelector("#syfe-mtree-path") as HTMLInputElement;
    const close = () => dialog.destroy();

    // 打开系统资源管理器选择(桌面端);选中后回填输入框并记住位置
    const browse = async (isDir: boolean) => {
        if (!getNativeRequire()) {
            showMessage("打开资源管理器仅桌面端支持,请手动填写路径", 3000, "error");
            return;
        }
        const cur = inputEl.value.trim();
        const picked = await showOpenDialog({
            properties: [isDir ? "openDirectory" : "openFile"],
            title: isDir ? "选择要挂载的文件夹" : "选择要挂载的文件",
            defaultPath: isNativeAbsPath(cur) ? dirname(cur) : lastBrowseDir(),
        });
        if (!picked) return;
        rememberLastBrowseDir(picked, isDir);
        inputEl.value = picked;
        inputEl.focus();
    };

    const submit = async () => {
        const raw = inputEl.value.trim();
        if (!raw) {
            showMessage("请填写路径", 2000, "error");
            return;
        }
        // 落盘前归一化:剥尾分隔符。"/" 是工作空间根(/data 的父层,内核路径空间的根),
        // 原样保留;其余 "/xxx"(/conf、/temp 等)normalizePath 按 POSIX 绝对路径原样放行,
        // 内核层按工作空间根相对路径解释;裸相对词补 /data 前缀;系统绝对路径原样保留。
        // 注意 normalizePath 会把 "/" 映射为 "/data",与工作空间根语义冲突,须先分流。
        // "上次浏览位置"仍按原始输入判断(只认盘符形态)。
        const p = raw === "/" ? raw : normalizePath(raw);
        const isDir = await detectIsDir(p);
        // 手动输入的系统绝对路径也计入"上次位置",浏览按钮跟着走
        if (isNativeAbsPath(raw)) rememberLastBrowseDir(raw, isDir);
        close();
        onPicked(p, isDir, basename(p) || (p === "/" ? "工作空间" : ""));
    };
    inputEl.focus();
    inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            void submit();
        }
    });
    dialog.element.querySelector("#syfe-mtree-browse-file")!.addEventListener("click", () => void browse(false));
    dialog.element.querySelector("#syfe-mtree-browse-dir")!.addEventListener("click", () => void browse(true));
    dialog.element.querySelector("#syfe-mtree-ok")!.addEventListener("click", () => void submit());
    dialog.element.querySelector("#syfe-mtree-cancel")!.addEventListener("click", close);
}

// ===== 挂载思源块:关键词搜块 / 直接粘贴块 ID,点击结果行完成挂载 =====
// 块 ID 形态:14 位时间戳-7 位随机(如 20240101150000-abcdefg)
const BLOCK_ID_RE = /^\d{14}-[0-9a-z]{7}$/i;

export function pickBlockDialog(title: string, onPicked: (blockId: string, label: string) => void): void {
    const dialog = new Dialog({
        title,
        content: `
            <div class="b3-dialog__content syfe-mount">
                <input class="b3-text-field fn__block" id="syfe-block-kw"
                    placeholder="输入关键词搜索思源块,或直接粘贴块 ID(如 20240101150000-abcdefg)" />
                <div class="syfe-mount__list" id="syfe-block-results" style="margin-top:8px;">
                    <div class="syfe-mount__hint">输入关键词自动搜索(回车立即搜);点击结果行完成挂载</div>
                </div>
            </div>`,
        width: "560px",
    });
    const kwEl = dialog.element.querySelector("#syfe-block-kw") as HTMLInputElement;
    const listEl = dialog.element.querySelector("#syfe-block-results") as HTMLElement;

    // SQL 字面量转义(单引号翻倍)+ LIKE 元字符转义(反斜杠,配合 ESCAPE 子句)
    const likeEsc = (s: string) =>
        String(s || "").replace(/'/g, "''").replace(/[\\%_]/g, (c) => "\\" + c);
    const escHTML = (s: string) =>
        String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

    // 竞态防护:慢查询返回时若已有更新请求则丢弃(连续输入时防旧结果覆盖新结果)
    let seq = 0;
    const search = async () => {
        const kw = kwEl.value.trim();
        const my = ++seq;
        if (!kw) {
            listEl.innerHTML = `<div class="syfe-mount__hint">输入关键词自动搜索(回车立即搜);点击结果行完成挂载</div>`;
            return;
        }
        listEl.innerHTML = `<div class="syfe-mount__hint">搜索中…</div>`;
        let rows: {id: string; content: string; type: string; hpath: string}[] = [];
        try {
            if (BLOCK_ID_RE.test(kw)) {
                // 粘贴的是块 ID:精确命中一个
                const b = await getBlock(kw);
                if (b) rows = [{id: kw, content: b.content, type: b.type, hpath: ""}];
            } else {
                const res = await querySQL(
                    `SELECT id, content, type, hpath FROM blocks
                     WHERE content LIKE '%${likeEsc(kw)}%' ESCAPE '\\'
                       AND type != 'd' AND content != ''
                     LIMIT 50`);
                if (Array.isArray(res)) {
                    rows = res.filter((r: any) => r && r.id).map((r: any) => ({
                        id: String(r.id),
                        content: String(r.content == null ? "" : r.content),
                        type: String(r.type || "p"),
                        hpath: String(r.hpath || ""),
                    }));
                }
            }
        } catch {
            rows = [];
        }
        if (my !== seq) return;   // 已有更新的搜索,丢弃本轮结果
        if (rows.length === 0) {
            listEl.innerHTML = `<div class="syfe-mount__hint">没有匹配的块;换个关键词,或直接粘贴块 ID</div>`;
            return;
        }
        listEl.innerHTML = rows.map((r) => `
            <div class="syfe-mount__row" data-id="${escHTML(r.id)}" data-name="${escHTML(blockTitle(r.content, r.type))}"
                title="${escHTML(r.hpath || "")}${r.hpath ? "&#10;" : ""}块 ID: ${escHTML(r.id)}">
                <svg class="syfe-mount__icon"><use xlink:href="#iconList"></use></svg>
                <span class="syfe-mount__name"><span style="opacity:.55;margin-right:6px;font-size:11px;">${escHTML(r.type)}</span>${escHTML(blockTitle(r.content, r.type))}</span>
                <span class="fn__flex-1"></span>
                <button class="b3-button b3-button--small">挂载</button>
            </div>`).join("")
            + (rows.length >= 50 ? `<div class="syfe-mount__hint">仅显示前 50 条,可换更精确的关键词</div>` : "");
    };

    // 整行点击即挂载(按钮只是可见的落点提示)
    listEl.addEventListener("click", (e) => {
        const row = (e.target as HTMLElement).closest(".syfe-mount__row") as HTMLElement | null;
        if (!row) return;
        const id = row.dataset.id || "";
        if (!id) return;
        dialog.destroy();
        onPicked(id, row.dataset.name || id);
    });

    // 输入防抖自动搜索;回车立即搜
    let timer: number | undefined;
    kwEl.addEventListener("input", () => {
        if (timer) window.clearTimeout(timer);
        timer = window.setTimeout(() => void search(), 400);
    });
    kwEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            if (timer) window.clearTimeout(timer);
            void search();
        }
    });
    kwEl.focus();
}
