// 侧边栏「虚拟文档树」面板:一棵初始为空、由用户自己组织的树。
// 可挂载:真实文件/文件夹、思源文档(自动带出子文档)、思源块(按子块递归展开);
// 支持嵌套挂载(把条目挂到另一个挂载项下),可随时取消挂载。
// 数据层 src/mount-tree.ts(virtual-tree.json);结构变化派发 syfe:mount-tree-changed 自动重绘。
import {Menu, Dialog, confirm, showMessage} from "siyuan";
import {MOUNT_TREE_DOCK_TYPE, IMAGE_EXTENSIONS, getMediaKind, SYNC_TASKS_CHANGED_EVENT} from "../constants";
import {readDir as readDirRaw, querySQL, readTextFile, createDocWithMd, lsNotebooks} from "../api/file";
import {clearGitRepoCache} from "../api/git-repo";
import {DirEntry} from "../types";
import {sortFileEntries, compareFileName} from "../utils/file-name-sort";
import {basename, dirname, joinPath, extname} from "../utils/path";
import {walkFiles, isDataRootPath} from "../utils/wikilink";
import {fileIconHTML, folderIconHTML} from "../utils/icons";
import {isWeblinkPath, isBmarksPath, weblinkUrlOf, openExternalUrl, makeWeblinkVPath, BMARKS_PREFIX} from "../utils/link-mount";
import {isActionPath, actionSpecOf, executeActionMount} from "../utils/action-mount";
import {openActionMountDialog} from "../components/action-mount-dialog";
import {scanSiYuanVirtualFolderGraph, VirtualFolderGraph} from "../utils/abstract-folder";
import {addScriptCommandMenu} from "../utils/script-menu";
import {toFileLink, getWorkspacePath} from "../utils/system-path";
import {virtualListDir, virtualId, isNotebookRoot, isBoxDocEnabled, VIRTUAL_PREFIX, NOTEBOOK_PREFIX, getDocInfo} from "../utils/virtual-tree";
import {docTreeIconHTML, cachedDocIcon, ensureDocIcons, getNotebookIcon} from "../utils/siyuan-icon";
import {listChildBlocks, blockTitle, blockGutterIcon, soloImageInfo, BlockNode} from "../utils/blocks";
import {loadBlockDisplayModes, blockDisplayMode, setBlockDisplayMode} from "../utils/block-names";
import {copyText, revealInFileTree, pickMountTargetDialog, showFileTreeMenu, findTreeRootEl, createNewFile, createNewFolder, buildFileTreeActions} from "../components/file-tree";
import {openBaiduPanDialog} from "../components/baidu-pan-dialog";
import {openOneDriveDialog} from "../components/onedrive-dialog";
import {openSharedStorageDialog} from "../components/shared-storage-dialog";
import {isSharedStorageBridgeAvailable} from "../api/shared-storage";
import {openOutlookMailDialog} from "../components/outlook-mail-dialog";
import {openImapMailDialog} from "../components/imap-mail-dialog";
import {isNodeModulesAvailable} from "../utils/native-require";
import {openMountTreeTab} from "../tabs/mount-tree-tab";
import {openJournals} from "../tabs/journals-tab";
import {openGitRepoDialog} from "../components/git-repo-dialog";
import {tagIconHTML} from "../tags/tag-ui";
import {
    getAllTags,
    sortTagsTree,
    tagDepth,
    tagFullName,
    expandWithDescendants,
    pathMatchesFilter,
    pathHasAnyTag,
    TAGS_CHANGED_EVENT,
} from "../tags/tag-store";
import {openWithExternalApp, revealInSystemExplorer} from "../utils/external-app";
import {openSiyuanDoc, openSiyuanNotebook} from "../components/entry-menu";
import {openTrashDialog} from "../components/trash-dialog";
import {openLocalVersionHistoryPanel} from "../version-control/version-ui";
import {cloudProviderOf, openCloudHistoryDialog, openOneDriveHistoryBrowser} from "../components/od-version-dialog";
// 面板工具栏公共组件:容器结构/横向滚动/右缘固定按钮行为
import {mountPanelToolbar, renderPanelToolbar, type PanelToolbarHandle} from "../components/panel-toolbar";
import {openDuplicateFilesDialog} from "../components/file-compare-dialog";
import {showBacklinkDialog} from "../components/backlink-dialog";
import {BacklinkItem, findBacklinks, findDirBacklinks, findSiyuanRefBacklinks, findOutlinks, findFileBlockRefs} from "../utils/backlink";
import {showDocMenu, showNotebookMenu, addPinFavEntries, DocMenuItem} from "../components/doc-menu";
import {openSiyuanTagDialog} from "../components/siyuan-tag-dialog";
import {openFileTab as openFileTabRaw, syncOpenEditors} from "../tabs/editor-tab";
import {isPreviewTabs, getModClickBehavior, isModClickBackground} from "../utils/open-tab-settings";
import {withNewTabPlacementOverride, withNewTabTabGroupPlacementOverride} from "../utils/open-tab-placement";
import {requestPermanentPreview} from "../tabs/preview-tab";
import {mountPayload, promptMountPathDialog, pickBlockDialog, showMountTargetMenu, ensureTargetMountItem, ensureFileMountItem, ensureFileMountItemInChain, MountChainStep} from "../components/mount-menu";
import {openMergeMountDialog} from "../components/merge-mount-dialog";
import {isMergePath} from "../utils/merge-mount";
import {collectSyncBadgeTargets, syncBadgeKindsForPath, syncDotsHTML, SyncBadgeTarget} from "../utils/sync-badges";
import {TreeTooltip} from "../utils/tree-tooltip";
import {
    getRoots,
    findMountItem,
    removeMountItem,
    reorderMountItem,
    reorderAutoChildren,
    getAutoOrder,
    getParentUid,
    addMountItem,
    addMergeMount,
    mountTreeEmptyHint,
    MOUNT_TREE_CHANGED_EVENT,
    SYFE_RELATION_TREE_CHANGED_EVENT,
    MountItem,
    renameMountItemName,
    updateMountItem,
} from "../mount-tree";
import {
    buildRelationForest,
    flattenRelationForest,
    findRelationNode,
    pathToNode,
    initialExpandedSet,
    DEFAULT_RELATION_OPTIONS,
    RelationNode,
} from "../relation-tree/relation-tree";
import {loadConfig, saveConfig} from "../utils/config";
import {isMobileFrontend} from "../utils/platform";
import {deviceMirrorPath} from "../utils/device-mirror";
import {getAllEditor} from "siyuan";
import type {RelationTreeConfig} from "../types";

// 移动端拿到的是「桌面端库外路径」时需要换成镜像目录（/external/sync/...），
// 否则节点一点就报目录不存在。桌面端这两个包装是恒等函数，不改变任何行为。
const readDir = (path: string) => readDirRaw(deviceMirrorPath(path));
const openFileTab = (plugin: any, path: string, opts?: any) => openFileTabRaw(plugin, deviceMirrorPath(path), opts);

/**
 * 取当前激活文档的 rootID(多标签页下优先激活 tab 里的编辑器)。
 * 移植自 siyuan-virtual-tree 的同名工具:0) 3.8.7 激活页签元素(头 → data-id 反查)
 * 1) 激活 tab 的编辑器 2) 激活 tab 的 protyle[data-doc-id] 3) 可见编辑器
 * 4) 唯一编辑器 5) 任意有 rootID 的编辑器。
 */
function protyleRootId(py: HTMLElement | null): string | null {
    if (!py) return null;
    // 思源 3.9+: .protyle 根元素把当前文档 id 放在 data-node-id 上(不再放 data-doc-id)。
    // 只能在 protyle 自身和标题上找,不能 querySelector("[data-doc-id]") 扫任意后代:
    // 页面里可能有其它功能按钮/嵌入块带旧的 data-doc-id,会把上一份文档当成当前文档。
    const own = py.getAttribute("data-doc-id") || py.getAttribute("data-node-id");
    if (own) return own;
    const title = py.querySelector<HTMLElement>(".protyle-title[data-node-id]");
    return title?.getAttribute("data-node-id") || null;
}

function currentDocRootId(): string | null {
    try {
        // 3.8.7+:激活页签内容元素 → 里面的 protyle(protyle 可能是元素本身,也可能是后代)
        for (const el of activeTabEls()) {
            const py = el.classList.contains("protyle")
                ? el
                : (el.querySelector<HTMLElement>(".protyle") || el);
            const rootId = protyleRootId(py);
            if (rootId) return rootId;
        }
        // 激活页签头 .item__text 也带当前文档 id(新版本思源最稳定的来源之一)
        const headDocId = document.querySelector<HTMLElement>(".layout-tab-bar .item--focus .item__text[data-document-title-id]")
            ?.getAttribute("data-document-title-id");
        if (headDocId) return headDocId;
        const editors = (getAllEditor?.() || []) as any[];
        for (const ed of editors) {
            const el = ed?.protyle?.element;
            const rootId = ed?.protyle?.block?.rootID;
            if (!el || !rootId) continue;
            if (el.closest(".layout-tab__item--focus")) return rootId;
        }
        const activeProtyle = document.querySelector(".layout-tab__item--focus .protyle") as HTMLElement | null;
        if (activeProtyle) {
            const docId = protyleRootId(activeProtyle);
            if (docId) return docId;
        }
        for (const ed of editors) {
            const el = ed?.protyle?.element;
            if (!el) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) {
                const rootId = ed?.protyle?.block?.rootID;
                if (rootId) return rootId;
            }
        }
        if (editors.length === 1) return editors[0]?.protyle?.block?.rootID || null;
        for (const ed of editors) {
            const rootId = ed?.protyle?.block?.rootID;
            if (rootId) return rootId;
        }
    } catch {
        // ignore
    }
    return null;
}

/**
 * 取「当前激活页签」的内容元素(每个聚焦 pane 一个)。
 * 3.8.7 起 DOM 变了:激活页签头是 .layout-tab-bar .item--focus(带 data-id),
 * 内容元素是 .layout-tab-container 下同 data-id 的直接子元素(未激活的挂 fn__none);
 * 旧版 .layout-tab__item--focus 类已不存在 —— 两种都探,谁命中用谁。
 */
function activeTabEls(): HTMLElement[] {
    const out: HTMLElement[] = [];
    try {
        // 3.8.7+:头 → data-id → 内容元素
        document.querySelectorAll(".layout-tab-bar .item--focus").forEach(head => {
            const id = (head as HTMLElement).dataset?.id;
            if (!id) return;
            const el = document.querySelector(`.layout-tab-container [data-id="${CSS.escape(id)}"]`) as HTMLElement | null;
            if (el) out.push(el);
        });
        if (out.length === 0) {
            // 旧版(<3.8.7)兼容:激活页签内容元素自带 --focus 类
            document.querySelectorAll(".layout-tab__item--focus").forEach(el => out.push(el as HTMLElement));
        }
    } catch {
        // ignore
    }
    return out;
}

/**
 * 取当前激活页签打开的本地文件路径(虚拟树打开的外部文件)。
 * 各文件类页签(markdown/editor/notebook/office/image/media)在挂载时会把自己的
 * 根元素打上 data-syfe-path 属性;拿到即说明当前激活的是本插件的文件编辑页签
 * (思源文档页签没有该属性,返回 null)。
 */
function currentFilePath(): string | null {
    try {
        for (const el of activeTabEls()) {
            // data-syfe-path 打在页签根元素上:activeTabEls 返回的就是它自己,
            // querySelector 只查后代 —— 必须先 matches 自身再查后代
            const hit = (el.matches("[data-syfe-path]") ? el : el.querySelector<HTMLElement>("[data-syfe-path]"));
            const p = hit?.dataset?.syfePath;
            if (p) return p;
        }
        return null;
    } catch {
        return null;
    }
}

/**
 * 挂载行副标题(挂载点所在的父目录提示)。
 * scheme:// 虚拟路径的「根/别名」——body 里没有 "/"(bdpan:/// 、bdpan://sync、
 * gitee://user、onedrive:/// 等)——经通用 dirname 会退化:尾斜杠全剥后只剩
 * "scheme:"(无斜杠返回 ""),显示成空串或悬空冒号(用户 2026-11-14 反馈:百度
 * 网盘挂载根 "/" 下面没有路径提示)。此时退回显示虚拟路径本身;普通路径
 * (Windows / /data / 有 body 的 scheme)dirname 结果照常。
 */
function mountPathHint(path: string): string {
    const d = dirname(path);
    if (!d || /^[A-Za-z][A-Za-z0-9+.-]*:$/.test(d)) return path;
    return d;
}

// 思源文档/笔记本挂载行的路径副标题。
// hpath 是思源里的人类可读路径(如 /笔记/子文档),异步查一次后缓存;
// 查询中/已删除时先显示虚拟路径兜底,相关异步结果回来后再重绘替换。
const mountDocPathCache = new Map<string, string>();
const mountDocPathChecked = new Set<string>();
const mountDocPathPending = new Set<string>();

function mountDocPathFallback(it: MountItem): string {
    const id = it.targetId || "";
    if (!id) return "";
    return it.kind === "notebook" ? NOTEBOOK_PREFIX + id : VIRTUAL_PREFIX + id;
}

function ensureMountDocPaths(ids: string[], onChange: () => void): void {
    const todo = Array.from(new Set(ids.filter(id => id && !mountDocPathChecked.has(id) && !mountDocPathPending.has(id))));
    if (todo.length === 0) return;
    todo.forEach(id => mountDocPathPending.add(id));
    void (async () => {
        for (const id of todo) {
            try {
                const info = await getDocInfo(id);
                if (info?.hpath) mountDocPathCache.set(id, info.hpath);
            } catch {
                // 查询失败按无路径处理,仍旧用虚拟路径兜底
            } finally {
                mountDocPathPending.delete(id);
                mountDocPathChecked.add(id);
            }
        }
        onChange();
    })();
}

export interface IPluginForMountTree {
    app: any;
    name: string;
    config: any;
    /** 思源插件事件总线(ws-main 内核广播监听用) */
    eventBus: {
        on(type: string, handler: (e: any) => void): void;
        off(type: string, handler: (e: any) => void): void;
    };
    openFileSplit(path: string, position: "right" | "bottom"): void;
    loadData(key: string): Promise<any>;
    saveData(key: string, data: any): Promise<void>;
    /** 文件树根目录(底部路径栏空闲态显示用) */
    getFileTreeRoot(): string;
    /** 新建思源文档对话框(实现见 src/index.ts 插件类) */
    openNewSiyuanDocDialog(
        path: string,
        isDir: boolean,
        mountParent?: () => Promise<string | null>,
        onMounted?: (parentUid: string) => void,
    ): void;
}

// ===== 顶栏按钮注册表(可配置显示与排序)=====
// 顶栏不再放「虚拟文档树」标题,整条都是按钮;按配置渲染,「更多」里可编辑。
// key:配置里的唯一标识;attr:委托事件读取的 data 属性(action / rel-action);
// value:attr 的值(与历史动作分发逻辑保持一致,rel 按钮的 key 带前缀避免撞名)。
//
// 按钮归属二选一(编辑工具栏里每个按钮一个开关):
//   开关开 = 显示在顶栏(不在「更多」里);开关关 = 收进「更多」菜单(不在顶栏上)。
// 「更多」里的**所有**按钮(含原本只存在于菜单里的动作)都能在编辑工具栏里配置归属。
interface TreeToolbarButton {
    key: string;
    attr: "action" | "rel-action";
    value: string;
    label: string;
    icon: string;
}
const TREE_TOOLBAR_BUTTONS: TreeToolbarButton[] = [
    {key: "locate-mount", attr: "action", value: "locate-mount", label: "定位当前文档", icon: "iconFocus"},
    {key: "tag-filter", attr: "action", value: "tag-filter", label: "标签筛选", icon: "iconTags"},
    {key: "drag-mode", attr: "action", value: "drag-mode", label: "拖拽排序模式", icon: "iconDrag"},
    {key: "readonly", attr: "action", value: "readonly", label: "移动端禁用编辑", icon: "iconLock"},
    {key: "type-view", attr: "action", value: "type-view", label: "按类型浏览", icon: "iconFilter"},
    {key: "journals", attr: "action", value: "journals", label: "日志流", icon: "iconCalendar"},
    {key: "search", attr: "action", value: "search", label: "搜索", icon: "iconSearch"},
    {key: "dup-files", attr: "action", value: "dup-files", label: "文件比较与查重", icon: "iconFiles"},
    {key: "refresh", attr: "action", value: "refresh", label: "刷新", icon: "iconRefresh"},
    {key: "collapse", attr: "action", value: "collapse", label: "全部收起", icon: "iconRight"},
    {key: "new-file", attr: "action", value: "new-file", label: "在当前目录新建文件", icon: "iconFile"},
    {key: "new-folder", attr: "action", value: "new-folder", label: "在当前目录新建文件夹", icon: "iconFolder"},
    {key: "mount", attr: "action", value: "mount-menu", label: "挂载到虚拟文档树", icon: "iconAdd"},
    {key: "mount-all-notebooks", attr: "action", value: "mount-all-notebooks", label: "挂载所有思源笔记本", icon: "iconNotebook"},
    {key: "trash", attr: "action", value: "trash", label: "打开回收站", icon: "iconTrashcan"},
    {key: "reload-tags", attr: "action", value: "reload-tags", label: "重新加载标签", icon: "iconRefresh"},
    {key: "prop-mount", attr: "action", value: "prop-mount", label: "属性挂载", icon: "iconLink"},
    {key: "rel-refresh", attr: "rel-action", value: "refresh", label: "刷新引用关系", icon: "iconRefresh"},
    {key: "rel-collapse-all", attr: "rel-action", value: "collapse-all", label: "折叠引用关系", icon: "iconContract"},
    {key: "rel-expand-all", attr: "rel-action", value: "expand-all", label: "展开引用关系", icon: "iconExpand"},
    {key: "rel-locate", attr: "rel-action", value: "locate", label: "定位当前文档(引用)", icon: "iconFocus"},
    {key: "rel-focus", attr: "rel-action", value: "focus", label: "聚焦当前文档(引用)", icon: "iconList"},
    {key: "more", attr: "action", value: "more", label: "更多", icon: "iconMore"},
];
// 默认收进「更多」的按钮:纯菜单动作(顶栏默认只放高频按钮)。
// 老用户升级/首次使用都按这个初始化;之后以用户在编辑工具栏里的开关为准。
const MENU_ONLY_DEFAULTS = ["new-file", "new-folder", "mount", "trash", "reload-tags"];
// 配置结构版本:v1 = hidden 是「彻底隐藏」;v2 = hidden 是「收进更多」;v3 = 属性关系树并入虚拟文档树后默认显示在顶栏;
// v4 = 移除独立属性关系树按钮（属性关系改为虚拟文档树内的属性挂载自动子行）。
const TOOLBAR_CFG_VERSION = 4;
const byKey = (k: string) => TREE_TOOLBAR_BUTTONS.find(b => b.key === k);
const TOOLBAR_KEY = "tree-toolbar.json";
const TOOLBAR_FIXED = "more";   // 「更多」是编辑入口,固定在顶栏(否则没法再打开配置)

// Lute 实例(模块级单例):window.Lute 只是 emscripten 模块对象(只有 New/NewNodeID 等
// 静态方法),Md2BlockDOM 等渲染方法在 Lute.New() 创建的实例上。实例是无状态的纯转换器,
// 全局缓存一份即可;不挂 window(避免与思源/其他插件冲突),模块作用域本身就是单例。
let luteInstance: any;
let luteTried = false;
const getLute = (): any => {
    if (!luteTried) {
        luteTried = true;
        try {
            const L = (window as any).Lute;
            luteInstance = L?.New ? L.New() : L;
        } catch {
            luteInstance = null;    // 创建失败就退回文本行,不再反复重试
        }
    }
    return luteInstance;
};

interface TreeToolbarCfg {
    order: string[];
    hidden: string[];
    ver?: number;
}

async function loadToolbarCfg(plugin: IPluginForMountTree): Promise<TreeToolbarCfg> {
    let cfg: TreeToolbarCfg | null = null;
    try {
        const d = await plugin.loadData(TOOLBAR_KEY);
        if (d && Array.isArray(d.order) && Array.isArray(d.hidden)) {
            cfg = {
                order: d.order.filter((k: any) => typeof k === "string" && !!byKey(k)),
                hidden: d.hidden.filter((k: any) => typeof k === "string" && !!byKey(k)),
                ver: typeof d.ver === "number" ? d.ver : 1,
            };
        }
    } catch {
        // 存储读不到就用默认
    }
    if (!cfg) cfg = {order: [], hidden: [], ver: TOOLBAR_CFG_VERSION};
    if ((cfg.ver || 1) < 2) {
        // v1 → v2 语义迁移:老配置里的 hidden(原本=彻底隐藏)改为「收进更多」,
        // 没有按钮会凭空消失;菜单专属新按钮补进 hidden(收进更多),顶栏保持原样。
        for (const k of MENU_ONLY_DEFAULTS) {
            if (!cfg.hidden.includes(k)) cfg.hidden.push(k);
        }
        cfg.ver = 2;
    }
    if ((cfg.ver || 1) < 3) {
        // v2 → v3:原虚拟目录树功能并入虚拟文档树「属性关系树」视图，默认放回顶栏方便使用
        cfg.hidden = cfg.hidden.filter(k => k !== "abstract-folder");
        cfg.ver = 3;
    }
    if ((cfg.ver || 1) < 4) {
        // v3 → v4:移除独立属性关系树按钮（属性关系改为虚拟文档树内的属性挂载自动子行）
        cfg.hidden = cfg.hidden.filter(k => k !== "abstract-folder");
        cfg.order = cfg.order.filter(k => k !== "abstract-folder");
        cfg.ver = 4;
    }
    return cfg;
}

async function saveToolbarCfg(plugin: IPluginForMountTree, cfg: TreeToolbarCfg): Promise<void> {
    try {
        await plugin.saveData(TOOLBAR_KEY, cfg);
    } catch {
        // 保存失败只影响下次记忆,不挡使用
    }
}

// 归一:order 补上注册表里新增的按钮(新版本加按钮自动进末尾)、去掉已下线的
function resolvedOrder(cfg: TreeToolbarCfg): string[] {
    const known = TREE_TOOLBAR_BUTTONS.map(b => b.key);
    const ordered = cfg.order.filter(k => known.includes(k));
    for (const k of known) {
        if (!ordered.includes(k)) ordered.push(k);
    }
    // 「更多」固定在最右侧：无论旧配置/拖动/↑↓ 把它放到哪里，渲染与保存时都归位到末尾
    const fixedIdx = ordered.indexOf(TOOLBAR_FIXED);
    if (fixedIdx >= 0 && fixedIdx !== ordered.length - 1) {
        ordered.splice(fixedIdx, 1);
        ordered.push(TOOLBAR_FIXED);
    }
    return ordered;
}

// 渲染行(扁平化,按 data-idx 回查)
type Row =
    | {kind: "mount"; uid: string; depth: number; expanded: boolean; hasChildren: boolean; item: MountItem}
    | {kind: "file"; path: string; name: string; isDir: boolean; depth: number; expanded: boolean}
    | {kind: "doc"; docId: string; name: string; depth: number; expanded: boolean; icon?: string; subFileCount?: number; ownerUid?: string}
    // 自动挂载行:引用子层级 / 属性挂载子文档,与挂载行同款渲染与行为
    | {kind: "auto"; docId: string; name: string; hpath: string; depth: number; expanded: boolean; hasChildren: boolean; parentDocId: string; subFileCount?: number; prop?: boolean}
    | {kind: "block"; blockId: string; name: string; depth: number; expanded: boolean; ownerUid?: string; btype?: string; bsubtype?: string; bmd?: string; bname?: string}
    | {kind: "empty"; depth: number}
    | {kind: "loading"; depth: number};

// 「外部文件定位」涉及的行种类:file 行 + 挂载了真实文件的 mount 行。
// 抽成别名而不是在函数里写 Extract<Row, ...>:函数内 `let exact: typeof bestRow = null`
// 会取到 bestRow 此刻的控制流窄化类型(null),把 exact 的声明类型钉成 null,
// 之后 exact = r 全报 TS2322(实测踩过)。
type FileLocateRow = Extract<Row, {kind: "file"}> | Extract<Row, {kind: "mount"}>;
// 「文档定位」涉及的行种类:挂载行 + doc 行 + 引用关系树的 auto 行
type DocLocateRow = Extract<Row, {kind: "doc"}> | Extract<Row, {kind: "auto"}> | Extract<Row, {kind: "mount"}>;

export interface MountTreeDockInstance {
    element: HTMLElement;
    _listEl?: HTMLElement;
    // 交互监听挂在滚动容器上:**<ul> 高度只随行数增长**,面板下方空白区域属于滚动容器,
    // 监听 <ul> 会导致"在空白处右键"完全没反应
    _scrollEl?: HTMLElement;
    _clickHandler?: (e: MouseEvent) => void;
    _dblClickHandler?: (e: MouseEvent) => void;
    _auxClickHandler?: (e: MouseEvent) => void;
    _contextHandler?: (e: MouseEvent) => void;
    _actionHandler?: (e: MouseEvent) => void;
    // 工具栏上的关系树按钮(刷新/折叠/展开/定位/聚焦)
    _relActionHandler?: (e: MouseEvent) => void;
    _changedHandler?: () => void;
    _filesChangedHandler?: () => void;
    // 内核 ws-main 广播监听(外部 API 建/删文档时刷新 sydoc 缓存;destroy 经 _pluginRef 反注册)
    _kernelWsHandler?: (e: any) => void;
    _pluginRef?: IPluginForMountTree;
    _tagsChangedHandler?: () => void;
    _syncTasksChangedHandler?: () => void;
    _relationHandler?: () => void;
    _relationRebuildHandler?: () => void;
    // 定位事件(window 级监听,destroy 必须反注册):面板重建后旧闭包若还订阅着,
    // 会以空 _rows 参与定位 → 定位成功的同时弹「不在挂载范围」的假提示
    _folderLocateHandler?: (e: Event) => void;
    _locateMountHandler?: () => void;
    _docLocateHandler?: (e: Event) => void;
    // 拖拽监听统一在 _mountDragHandlers 表里(手动挂载行 + 自动挂载行)
    // 拖拽排序:挂载项(事件名 → 处理器,成对注册/反注册)
    _mountDragHandlers?: Array<[string, (e: Event) => void]>;
    // 工具栏公共行为句柄(横向滚动 / 右缘固定按钮阴影自适应)
    _toolbar?: PanelToolbarHandle;
    _rows?: Row[];
    _expanded?: Set<string>;                       // 展开的节点键
    _cache?: Map<string, DirEntry[] | BlockNode[]>;// 已加载的子项
    _loading?: Set<string>;                        // 正在加载的节点键
    // 预取失败的节点键:不写进 _cache(否则用户点开时命中缓存,永远看不到失败原因),
    // 但要记住,否则 render → prefetch → 失败 → render 会无限重试
    _prefetchFailed?: Set<string>;
    _nbIcons?: Map<string, string>;                // 笔记本 id → 自定义图标(后台取到后重绘)
    // 挂载块根行 → 块元数据(类型/子类型/markdown/命名):每次重绘现查比对,变了才重绘。
    // 块在文档里被转换类型(如标题转文档)后只要块 id 没变,树上就按新类型正常展示;
    // 块子行的数据随子块列表一起来,不缓存这里
    _blockMeta?: Map<string, {type: string; subtype: string; markdown: string; name: string}>;
    // 面板宽度变化时重算表格预览缩放(图片缩略图由 CSS 容器查询自动跟随,不经这里)
    _previewRO?: ResizeObserver;
    // 悬停预览清理函数(移除浮层与监听,防止面板销毁后残留)
    _previewCleanup?: () => void;
    // 树统一自绘提示框(替代原生 title,避免同步圆点与行提示叠加)
    _treeTooltip?: TreeTooltip;
    // 属性挂载图（测试/诊断用）
    _propGraph?: VirtualFolderGraph | null;
}

// 预取子项以判断箭头显隐的并发数与数量上限(超过上限不预取,避免大目录树把面板拖慢)
const PREFETCH_CONCURRENCY = 4;
const MAX_PREFETCH = 200;

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function copyWithToast(text: string | null, okMsg: string, failMsg: string): void {
    if (!text) {
        showMessage(failMsg, 3000, "error");
        return;
    }
    copyText(text).then(
        ok => ok ? showMessage(okMsg, 2500, "info") : showMessage("复制失败", 2000, "error"),
    );
}

// 调外部应用(系统默认应用 / 资源管理器),失败给可读提示
function runExternal(fn: () => Promise<void>): void {
    fn().catch(e => showMessage(`打开失败: ${e?.message || e}`, 3000, "error"));
}

// 文件夹优先、再按资源管理器式名称排序(数字按数值、中文按拼音)
function sortEntries(entries: DirEntry[]): DirEntry[] {
    return sortFileEntries(Array.isArray(entries) ? entries : []);
}

// 构建侧边栏「虚拟文档树」面板 addDock 配置
export function createMountTreeDockConfig(plugin: IPluginForMountTree) {
    return {
        type: MOUNT_TREE_DOCK_TYPE,
        config: {
            position: "LeftBottom" as const,
            size: {width: 260, height: 0},
            icon: "iconListTree",
            title: "虚拟文档树",
            hotkey: "",
            show: true,
            // 显式 index:见 recent-dock.ts 同位置注释(避免多 dock 同 index 导致图标乱跳)
            index: 1,
        },
        data: {},
        init(this: MountTreeDockInstance) {
            mountTreePanelInit(this, plugin);
        },
        destroy(this: MountTreeDockInstance) {
            mountTreePanelDestroy(this);
        },
    };
}



// ===== 虚拟文档树面板(dock 与页签两种宿主共用)=====
// 宿主只需提供一个空 element(函数内补 class/结构)与实例状态对象;init/destroy
// 原地注册/反注册全部监听。两个宿主并存时各自维护状态(展开/缓存),事件广播
// (mount-tree-changed 等)会同时驱动两者重绘。

export function mountTreePanelInit(self: MountTreeDockInstance, plugin: IPluginForMountTree): void {
            self.element.classList.add("syfe-mtree-dock", "fn__flex-column");
            // 顶栏整条都是按钮(不放标题),按钮集合与顺序由「更多 → 编辑工具栏」配置:
            // 结构/样式/滚动/右缘固定按钮行为走公共面板工具栏组件,按钮 HTML 由本面板
            // 的 renderToolbar() 自己渲染传入。
            self.element.innerHTML = `
                ${renderPanelToolbar({className: "syfe-mtree__toolbar"})}
                <div class="fn__flex-1 syfe-mtree__scroll">
                    <div class="syfe-mtree__chips" style="display:none;"></div>
                    <ul class="syfe-mtree__list"></ul>
                </div>`;

            const listEl = self.element.querySelector(".syfe-mtree__list") as HTMLElement;
            const chipsEl = self.element.querySelector(".syfe-mtree__chips") as HTMLElement;
            const scrollEl = self.element.querySelector(".syfe-mtree__scroll") as HTMLElement;
            self._listEl = listEl;
            self._scrollEl = scrollEl;
            self._treeTooltip = new TreeTooltip(
                self.element,
                el => el.classList.contains("syfe-mtree__row") && treeUiCfg().hoverPreview && treeUiCfg().customPopup,
                () => treeUiCfg().customPopup,
            );
            self._rows = [];
            self._expanded = new Set<string>();
            self._cache = new Map<string, DirEntry[] | BlockNode[]>();
            self._loading = new Set<string>();
            self._prefetchFailed = new Set<string>();
            self._nbIcons = new Map<string, string>();
            self._blockMeta = new Map<string, {type: string; subtype: string; markdown: string; name: string}>();
            // 行末同步状态圆点:任务配置变化时重算(见 SYNC_TASKS_CHANGED_EVENT)
            let syncBadgeTargets: SyncBadgeTarget[] = collectSyncBadgeTargets(plugin.config);
            const refreshSyncBadges = () => {
                syncBadgeTargets = collectSyncBadgeTargets(plugin.config);
            };
            const syncDotsFor = (path: string, isDir = false): string =>
                syncDotsHTML(syncBadgeKindsForPath(path, syncBadgeTargets, {isDir}));

            // 标签筛选状态(与文件面板一致:多选标签 = 或关系;"全部"= 只要打过任意标签)
            let tagSel: string[] = [];
            let tagAny = false;
            let filterOn = false;
            // 拖拽排序模式:开启后挂载行才可拖动(防误拖;默认关闭,会话内有效)
            let dragMode = false;
            // 最近一次点击的目录(新建文件/文件夹、搜索的默认位置)
            let currentDir: string | null = null;
            // 聚焦模式:树只渲染该文件夹子树(挂载行聚焦走完整 walk 保嵌套挂载语义)
            let focusTarget: {kind: "mount"; uid: string} | {kind: "dir"; path: string} | null = null;
            // 按类型浏览模式:开启后列表区显示类型分组 + 该类型下的文件(平铺)
            let typeViewOn = false;
            let typeSel = new Set<string>();          // 选中的类型 key(空 = 全部)
            let typeFilesCache: {ts: number; files: {path: string; name: string; size: number; updated: string}[]} | null = null;
            let typeViewLoading = false;

            // ===== 引用关系树(设置开关控制,只读派生视图)=====
            // 与手动挂载共存:关系树排在手动挂载**上方**,两者互不影响。
            // 关系树结构不落盘(每次现查);只持久化用户的显式意图:
            // 排序设置、拖拽顺序(customOrder)、折叠状态(collapsed)——都存在 editor 配置里。
            let relationRoots: RelationNode[] = [];
            let relationLoaded = false;
            let relationBuilding = false;      // 首次构建期间(占位"加载中")
            let relationRefreshing = false;    // force 重建期间(保留旧树静默进行)
            // 展开状态:优先用持久化的 collapsed 计算;运行期改动写回配置
            let relExpanded = new Set<string>();
            // 「聚焦当前文档」:只看该文档的后代树
            let relationFocusId: string | null = null;
            // 「定位当前文档」的高亮目标
            let relationLocateFlash: string | null = null;
            // 「定位」按钮:挂载行 / doc 行的闪烁标记(与 relationLocateFlash 同一套 CSS)
            let mountLocateFlashUid: string | null = null;
            // 「定位」按钮:外部文件行(file 行)的闪烁标记
            let fileLocateFlashPath: string | null = null;
            const sleepMs = (ms: number) => new Promise(r => window.setTimeout(r, ms));
            // 定位会话:新的定位请求取消旧的滚动/闪烁定时器,避免异步重绘后才滚到旧目标
            let locateSeq = 0;
            let locateFlashTimer: number | undefined;
            let locateScrollTimers: number[] = [];
            const cancelLocateTimers = () => {
                if (locateFlashTimer) window.clearTimeout(locateFlashTimer);
                locateFlashTimer = undefined;
                for (const t of locateScrollTimers) window.clearTimeout(t);
                locateScrollTimers = [];
            };
            const clearLocateFlashClasses = () => {
                listEl.querySelectorAll(".syfe-mtree__row--flash").forEach(el => el.classList.remove("syfe-mtree__row--flash"));
            };
            const beginLocate = (): number => {
                locateSeq++;
                cancelLocateTimers();
                clearLocateFlashClasses();
                mountLocateFlashUid = null;
                relationLocateFlash = null;
                fileLocateFlashPath = null;
                return locateSeq;
            };
            // 只滚 .syfe-mtree__scroll 自己,不用 scrollIntoView(会连外层布局一起滚,
            // 且 chips/工具栏占位会让目标行产生视觉偏移)。按行中心与容器中心对齐。
            const centerRowInTree = (el: HTMLElement) => {
                const sc = self._scrollEl || scrollEl;
                if (!sc || !el.isConnected) return;
                const scRect = sc.getBoundingClientRect();
                const elRect = el.getBoundingClientRect();
                if (!elRect.height) return;
                const contentTop = elRect.top - scRect.top + sc.scrollTop;
                const maxTop = Math.max(0, sc.scrollHeight - sc.clientHeight);
                const want = contentTop - (sc.clientHeight - elRect.height) / 2;
                sc.scrollTop = Math.max(0, Math.min(maxTop, want));
            };
            const revealLocatedRow = (seq: number, findEl: () => HTMLElement | null) => {
                const attempt = () => {
                    if (seq !== locateSeq) return;
                    const el = findEl();
                    if (el) centerRowInTree(el);
                };
                attempt();
                requestAnimationFrame(() => { attempt(); requestAnimationFrame(attempt); });
                // 图标/路径提示/预览加载完可能再次重绘或撑高上方行,短时间补滚两次
                locateScrollTimers.push(window.setTimeout(attempt, 80));
                locateScrollTimers.push(window.setTimeout(attempt, 260));
            };
            const scheduleFlashClear = () => {
                if (locateFlashTimer) window.clearTimeout(locateFlashTimer);
                locateFlashTimer = window.setTimeout(() => {
                    locateFlashTimer = undefined;
                    // 只摘闪烁类名,不整树重绘:重绘会重建 DOM 并可能改变上方行高,造成定位后视口跳动
                    clearLocateFlashClasses();
                    mountLocateFlashUid = null;
                    relationLocateFlash = null;
                    fileLocateFlashPath = null;
                }, 2000);
            };
            const relKey = (docId: string) => "rel:" + docId;

            const relCfg = (): RelationTreeConfig => {
                const c = plugin.config?.mountTreeRelation;
                return {...DEFAULT_RELATION_OPTIONS, ...(c || {}), enabled: c?.enabled === true} as RelationTreeConfig;
            };
            // 虚拟文档树 UI 设置(对齐 Obsidian virtual-tree):悬停预览 / 空树占位 / 单击行为
            const treeUiCfg = () => ({
                customPopup: plugin.config?.mountTreeCustomPopup === true,
                hoverPreview: plugin.config?.mountTreeHoverPreview !== false,
                hoverPreviewContent: plugin.config?.mountTreeHoverPreviewContent === true,
                placeholder: String(plugin.config?.mountTreePlaceholder || "").trim(),
                clickBehavior: plugin.config?.mountTreeClickBehavior === "toggle" ? "toggle" as const : "open" as const,
            });
            const relationEnabled = () => relCfg().enabled;
            // ===== 属性挂载（对齐 Obsidian virtual-tree 的 parent 属性挂载）=====
            // 文档 frontmatter/思源属性（默认 parent/children 等）指向其他文档时，在父文档行下
            // 自动挂出虚拟子行（kind:"auto" + prop:true）。文档真实位置不动、原位置仍保留；
            // 可以逐级嵌套；链成环的文档保持原位（不参与属性挂载）。
            let propGraph: VirtualFolderGraph | null = null;
            let propLoaded = false;
            let propBuilding = false;
            let propCycleIds = new Set<string>();
            const propMountEnabled = () => plugin.config?.mountTreePropertyMount !== false;
            const propIdsOf = (parentDocId: string): string[] => {
                if (!propMountEnabled() || !propGraph) return [];
                const node = propGraph.nodes.get(parentDocId);
                if (!node) return [];
                const showHidden = !!propGraph.settings?.showHidden;
                return (node.children || []).filter((id) => {
                    if (propCycleIds.has(id)) return false;
                    const child = propGraph!.nodes.get(id);
                    if (!child) return false;
                    if (!showHidden && child.hidden) return false;
                    return true;
                });
            };
            const ensurePropertyGraph = (force = false) => {
                if (!propMountEnabled()) {
                    propGraph = null;
                    propLoaded = false;
                    propBuilding = false;
                    propCycleIds = new Set();
                    self._propGraph = null;
                    return;
                }
                if ((propLoaded && !force) || propBuilding) return;
                propBuilding = true;
                void scanSiYuanVirtualFolderGraph(plugin as any)
                    .then((g) => {
                        propGraph = g;
                        propCycleIds = new Set();
                        for (const cyc of g.cycles || []) {
                            for (const id of cyc || []) propCycleIds.add(id);
                        }
                        propLoaded = true;
                        propBuilding = false;
                        self._propGraph = g;
                        render();
                    })
                    .catch((e) => {
                        console.error("[siyuan-file-editor] 属性挂载图扫描失败:", e);
                        propGraph = null;
                        propCycleIds = new Set();
                        propLoaded = true;
                        propBuilding = false;
                        self._propGraph = null;
                        render();
                    });
            };

            // 关系树的根 = 挂载到虚拟文档树的思源文档(对齐原插件的 rootDocIds)。
            // 笔记本挂载不参与:笔记本是容器,不是引用关系里的文档节点。
            const mountedDocIds = (): string[] => {
                const out: string[] = [];
                const walk = (list: MountItem[]) => {
                    for (const it of list) {
                        if (it.kind === "doc" && it.targetId) out.push(it.targetId);
                        walk(it.children || []);
                    }
                };
                walk(getRoots() || []);
                return Array.from(new Set(out));
            };

            // 把关系树设置的变更写回 editor 配置(折叠态走这里;自动挂载层顺序在挂载配置)
            const persistRelationConfig = async (patch: Partial<RelationTreeConfig>) => {
                try {
                    const latest = await loadConfig(plugin as any);
                    const next = {
                        ...DEFAULT_RELATION_OPTIONS,
                        ...(latest.mountTreeRelation || {}),
                        ...patch,
                    } as RelationTreeConfig;
                    latest.mountTreeRelation = next;
                    (plugin as any).config = latest;
                    await saveConfig(plugin as any, latest);
                } catch (e) {
                    console.error("[siyuan-file-editor] 保存关系树设置失败:", e);
                }
            };

            // 折叠状态:由配置里的 collapsed 数组反推(Set = 展开)
            const syncExpandedFromConfig = () => {
                const collapsed = new Set(relCfg().collapsed || []);
                relExpanded = new Set<string>();
                const walk = (nodes: RelationNode[]) => {
                    for (const n of nodes) {
                        if (n.children.length && !collapsed.has(n.docId)) {
                            relExpanded.add(n.docId);
                            walk(n.children);
                        }
                    }
                };
                walk(relationRoots);
            };

            // 折叠状态变化 → 写回配置(防抖,拖动/连续点击不会狂写磁盘)
            let collapseTimer: number | undefined;
            const persistCollapsed = () => {
                if (collapseTimer) window.clearTimeout(collapseTimer);
                collapseTimer = window.setTimeout(() => {
                    const collapsed: string[] = [];
                    const walk = (nodes: RelationNode[]) => {
                        for (const n of nodes) {
                            if (!n.children.length) continue;
                            if (!relExpanded.has(n.docId)) collapsed.push(n.docId);
                            walk(n.children);
                        }
                    };
                    walk(relationRoots);
                    void persistRelationConfig({collapsed});
                }, 600);
            };

            const toggleRelationNode = (docId: string) => {
                if (relExpanded.has(docId)) relExpanded.delete(docId);
                else relExpanded.add(docId);
                persistCollapsed();
                render();
            };

            // 取消挂载:行内 × 按钮已去掉,所有挂载类型统一走右键菜单这一个入口。
            // 嵌套挂载由 removeMountItem 连带移除(其下子挂载一起消失)。
            const unmountMountRow = (row: Extract<Row, {kind: "mount"}>) => {
                const it = row.item;
                confirm("取消挂载", `确定从虚拟文档树中移除「${it.name}」吗?(其下嵌套挂载也会一并移除)`, () => {
                    void removeMountItem(plugin as any, it.uid).then(() => {
                        showMessage("已取消挂载", 2000, "info");
                        render();
                    });
                }, () => {});
            };


            /** 「定位」按钮:在挂载树里定位当前打开的思源文档。
             *  逐层展开挂载链(notebook/doc 挂载 → 子文档行),滚动到目标行并闪烁。
             *  展开键一律取 rowChildSource(与渲染同源),不手写键格式。 */
            // 路径比较:统一正斜杠 + 去尾分隔符;Windows 本地路径再比一层小写
            // (文件树里的路径与页签里的路径来源不同,盘符/目录大小写可能不一致)
            const normFsPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
            // 内核路径(/data/...、/conf/...、/)与系统绝对路径(E:/.../data/...)是同一文件的两个表示:
            // 点击 file:// 链接还原出系统路径,而挂载树行(尤其工作空间挂载下的子行)常是内核路径,
            // 直接字符串比较永远失配 → 目录明明已在树里却被误报「不在挂载范围」。
            // 统一映射到系统空间后再比较;拿不到工作空间目录时原样返回(退化为旧行为)。
            const canonFsPath = (p: string): string => {
                const norm = normFsPath(p);
                const ws = normFsPath(getWorkspacePath());
                if (!ws) return norm;
                if (norm === "") return ws;                     // 原 "/" = 工作空间根
                if (norm.startsWith("/")) return ws + norm;     // /data、/conf、/temp 等内核路径
                return norm;                                    // 系统绝对路径原样
            };
            const sameFsPath = (a: string, b: string) => {
                const x = canonFsPath(a), y = canonFsPath(b);
                return x === y || x.toLowerCase() === y.toLowerCase();
            };
            // target 是否在 dir 之下(严格子路径,按目录边界切分)
            const fsPathUnder = (dir: string, target: string) => {
                const d = canonFsPath(dir), t = canonFsPath(target);
                if (!d) return false;
                const pre = d + "/";
                return (t.startsWith(pre) || t.toLowerCase().startsWith(pre.toLowerCase())) && t.length > d.length;
            };

            /** 「定位」按钮(外部文件):在挂载树里定位当前打开的本地文件。
             *  与文档版同思路:找最深已渲染的目录行(挂载行/file 行)逐层展开,
             *  最后在 file 行/挂载文件行上闪烁 + 滚动。 */
            const locateFileInMountTree = async (target: string) => {
                const notInRange = () => showMessage("当前文件不在虚拟文档树的挂载范围内", 3000, "info");
                const seq = beginLocate();
                for (let guard = 0; guard < 24; guard++) {
                    if (seq !== locateSeq) return;
                    let bestDepth = -1;
                    let bestRow: FileLocateRow | null = null;
                    let exact: FileLocateRow | null = null;
                    for (const r of (self._rows || [])) {
                        if (r.kind === "file") {
                            if (sameFsPath(r.path, target)) { exact = r; break; }
                            if (r.isDir && fsPathUnder(r.path, target) && r.depth > bestDepth) { bestDepth = r.depth; bestRow = r; }
                        } else if (r.kind === "mount" && r.item.kind === "file") {
                            const p = r.item.path || "";
                            if (!p) continue;
                            if (!r.item.isDir && sameFsPath(p, target)) { exact = r; break; }
                            if (r.item.isDir && fsPathUnder(p, target) && r.depth > bestDepth) { bestDepth = r.depth; bestRow = r; }
                        }
                    }
                    if (exact) {
                        // 目标层:闪烁 + 滚动(mount 行用 uid 标记,file 行用路径标记)
                        if (exact.kind === "mount") {
                            mountLocateFlashUid = exact.uid;
                        } else {
                            fileLocateFlashPath = exact.path;
                        }
                        const want = exact.kind === "mount" ? exact.uid : exact.path;
                        const isMount = exact.kind === "mount";
                        render();
                        revealLocatedRow(seq, () => {
                            if (isMount) {
                                return listEl.querySelector(`[data-mount-uid="${CSS.escape(String(want))}"]`) as HTMLElement | null;
                            }
                            const idx = (self._rows || []).findIndex(r => r.kind === "file" && sameFsPath((r as any).path, want));
                            return idx >= 0 ? (listEl.querySelector(`[data-idx="${idx}"]`) as HTMLElement | null) : null;
                        });
                        scheduleFlashClear();
                        return;
                    }
                    if (!bestRow) {
                        // 面板刚创建时行可能还没加载完:等一等再试,别急着判「不在挂载范围」
                        if ((self._rows || []).length === 0) { await sleepMs(120); continue; }
                        notInRange(); return;
                    }
                    // 中间层:未展开 → 展开(键取 rowChildSource,与渲染同源)
                    if (!bestRow.expanded) {
                        const src = rowChildSource(bestRow);
                        if (!src) { notInRange(); return; }
                        self._expanded!.add(src.expandKey || src.key);
                        render();
                        await load(src.key, src.loader);
                        if (seq !== locateSeq) return;
                        render();
                        await sleepMs(30);
                        continue;
                    }
                    // 已展开但下一层没出现:目标不在挂载范围
                    notInRange();
                    return;
                }
                notInRange();
            };

            /** 定位文件夹(新标签页固定文件夹点击):展开面板 → 找到目录行 → 展开并闪烁。
             *  与文件版唯一的差异:挂载目录行自身也可作为精确命中(文件版只精确命中文件),
             *  且命中目录后顺手展开(用户点文件夹就是为了看里面的东西)。 */
            const locateFolderInMountTree = async (target: string) => {
                // dock 图标的 data-type 是「插件名+type」的全键 → 用后缀匹配
                const dockItem = document.querySelector(`.dock__item[data-type$="${MOUNT_TREE_DOCK_TYPE}"]`) as HTMLElement | null;
                const dockVisible = !!document.querySelector(".syfe-mtree-dock")?.getClientRects().length;
                if (!dockVisible && dockItem) dockItem.click();
                await sleepMs(300);
                const notInRange = () => showMessage("该目录不在虚拟文档树的挂载范围内,可右键该目录选择「挂载到虚拟文档树」", 3500, "info");
                const seq = beginLocate();
                for (let guard = 0; guard < 24; guard++) {
                    if (seq !== locateSeq) return;
                    let bestDepth = -1;
                    let bestRow: FileLocateRow | null = null;
                    let exact: FileLocateRow | null = null;
                    for (const r of (self._rows || [])) {
                        if (r.kind === "file") {
                            if (sameFsPath(r.path, target)) { exact = r; break; }
                            if (r.isDir && fsPathUnder(r.path, target) && r.depth > bestDepth) { bestDepth = r.depth; bestRow = r; }
                        } else if (r.kind === "mount" && r.item.kind === "file") {
                            const p = r.item.path || "";
                            if (!p) continue;
                            // 目录自身也作为精确命中(文件版排除 isDir,这里不排除)
                            if (sameFsPath(p, target)) { exact = r; break; }
                            if (r.item.isDir && fsPathUnder(p, target) && r.depth > bestDepth) { bestDepth = r.depth; bestRow = r; }
                        }
                    }
                    if (exact) {
                        const isMount = exact.kind === "mount";
                        const isDirRow = isMount ? !!(exact as any).item?.isDir : !!(exact as any).isDir;
                        // 命中目录 → 顺手展开,children 立即可见
                        if (isDirRow) {
                            const src = rowChildSource(exact);
                            if (src) {
                                self._expanded!.add(src.expandKey || src.key);
                                void load(src.key, src.loader);
                            }
                        }
                        if (isMount) {
                            mountLocateFlashUid = (exact as any).uid;
                        } else {
                            fileLocateFlashPath = (exact as any).path;
                        }
                        const want = isMount ? String((exact as any).uid) : String((exact as any).path);
                        render();
                        revealLocatedRow(seq, () => {
                            if (isMount) {
                                return listEl.querySelector(`[data-mount-uid="${CSS.escape(want)}"]`) as HTMLElement | null;
                            }
                            const idx = (self._rows || []).findIndex(r => r.kind === "file" && sameFsPath((r as any).path, want));
                            return idx >= 0 ? (listEl.querySelector(`[data-idx="${idx}"]`) as HTMLElement | null) : null;
                        });
                        scheduleFlashClear();
                        return;
                    }
                    if (!bestRow) {
                        // 面板刚创建时行可能还没加载完:等一等再试,别急着判「不在挂载范围」
                        if ((self._rows || []).length === 0) { await sleepMs(120); continue; }
                        notInRange(); return;
                    }
                    if (!bestRow.expanded) {
                        const src = rowChildSource(bestRow);
                        if (!src) { notInRange(); return; }
                        self._expanded!.add(src.expandKey || src.key);
                        render();
                        await load(src.key, src.loader);
                        if (seq !== locateSeq) return;
                        render();
                        await sleepMs(30);
                        continue;
                    }
                    notInRange();
                    return;
                }
                notInRange();
            };
            // 外部触发:window.dispatchEvent(new CustomEvent("syfe:mount-tree-locate-folder", {detail:{path}}))
            const folderLocateHandler = (e: Event) => {
                if (focusTarget) { focusTarget = null; render(); } // 定位需要完整树
                const p = (e as CustomEvent).detail?.path;
                if (typeof p === "string" && p) void locateFolderInMountTree(p);
            };
            self._folderLocateHandler = folderLocateHandler;
            window.addEventListener("syfe:mount-tree-locate-folder", folderLocateHandler);

            /**
             * 按文档 id 在挂载树里定位:SQL 取存储路径 → 逐段匹配挂载链 →
             * 展开沿途 → 滚动到该行并闪烁。
             * silent=true 用于「外部被动触发」(如点击固定/最近里的思源文档):
             * 文档不在挂载范围时不弹提示、也不强行展开面板 —— 打开文档才是主动作,
             * 树的闪烁只是顺带告诉你"它在这儿"。
             */
            const locateDocInMountTree = async (docId: string, silent = false, revealPanel = true): Promise<void> => {
                const dockItem = document.querySelector(`.dock__item[data-type$="${MOUNT_TREE_DOCK_TYPE}"]`) as HTMLElement | null;
                const dockVisible = !!document.querySelector(".syfe-mtree-dock")?.getClientRects().length;
                if (revealPanel) {
                    // 面板不可见 → 先点 dock 图标展开(闪烁要看得见才有意义)
                    if (!dockVisible && dockItem) dockItem.click();
                    if (!dockVisible) await sleepMs(300);
                } else if (!dockVisible) {
                    // 被动定位(打开文档后顺带闪一下):面板没显示就别展开、也别白等
                    return;
                }
                const seq = beginLocate();
                const rows = await querySQL(`SELECT box, path FROM blocks WHERE id = '${docId.replace(/'/g, "''")}' AND type = 'd' LIMIT 1`);
                if (seq !== locateSeq) return;
                const stPath = rows && rows[0] ? String(rows[0].path || "") : "";
                if (!stPath) {
                    if (!silent) showMessage("无法获取当前文档的存储路径", 3000, "error");
                    return;
                }
                const norm = (x: string) => x.replace(/\.sy$/i, "").replace(/^\/+|\/+$/g, "");
                const box = rows && rows[0] ? String(rows[0].box || "") : "";
                // 目标链 = [笔记本 id, 存储路径逐段文档 id...],最后一段是当前文档。
                // 注意 blocks.path 不含笔记本 id(根文档路径甚至就是 /<docId>.sy),
                // 必须用 SQL 返回的 box 补上;并且根文档 id 常与笔记本 id 相同,需去重。
                const chain: string[] = [];
                if (box) chain.push(norm(box));
                for (const seg of stPath.split("/")) {
                    const id = norm(seg);
                    if (!id) continue;
                    if (chain[chain.length - 1] === id) continue;
                    chain.push(id);
                }
                if (chain.length === 0) chain.push(norm(docId));
                // 挂载行 targetId / doc 行 docId 都是纯 id,不是存储路径前缀;按链里 id 匹配
                const rowId = (x: string) => norm((x || "").split("/").pop() || "");
                const chainIndexOf = (id: string): number => {
                    const n = rowId(id);
                    return n ? chain.indexOf(n) : -1;
                };

                const notInRange = () => {
                    if (!silent) showMessage("当前文档不在虚拟文档树的挂载范围内", 3000, "info");
                };
                for (let guard = 0; guard < 24; guard++) {
                    if (seq !== locateSeq) return;
                    // 找"最深匹配"的已渲染行:挂载行按 targetId,doc/auto 行按 docId
                    let bestK = -1;
                    let bestRow: DocLocateRow | null = null;
                    for (const r of (self._rows || [])) {
                        if (r.kind === "mount") {
                            if (r.item.kind !== "notebook" && r.item.kind !== "doc") continue;
                            const n = chainIndexOf(r.item.targetId || "");
                            if (n > bestK) { bestK = n; bestRow = r; }
                        } else if (r.kind === "doc" || r.kind === "auto") {
                            const n = chainIndexOf(r.docId);
                            if (n > bestK) { bestK = n; bestRow = r; }
                        }
                    }
                    if (bestK < 0 || !bestRow) {
                        // 面板刚创建时行可能还没加载完:等一等再试
                        if ((self._rows || []).length === 0) { await sleepMs(120); continue; }
                        notInRange(); return;
                    }
                    if (bestK === chain.length - 1) {
                        // 目标层:闪烁 + 滚动(按行种类选各自的标记与选择器)
                        let findEl: () => HTMLElement | null;
                        if (bestRow.kind === "mount") {
                            const uid = bestRow.uid;
                            mountLocateFlashUid = uid;
                            findEl = () => listEl.querySelector(`[data-mount-uid="${CSS.escape(uid)}"]`) as HTMLElement | null;
                        } else {
                            const targetDocId = bestRow.docId;
                            const isAuto = bestRow.kind === "auto";
                            const parentId = bestRow.kind === "auto" ? bestRow.parentDocId : "";
                            relationLocateFlash = targetDocId;
                            findEl = () => {
                                if (isAuto) {
                                    const exactSel = parentId
                                        ? `[data-rel-doc="${CSS.escape(targetDocId)}"][data-auto-parent="${CSS.escape(parentId)}"]`
                                        : "";
                                    const hit = exactSel ? listEl.querySelector(exactSel) : null;
                                    if (hit) return hit as HTMLElement;
                                    return listEl.querySelector(`[data-rel-doc="${CSS.escape(targetDocId)}"]`) as HTMLElement | null;
                                }
                                return (listEl.querySelector(`[data-doc-path="${CSS.escape(targetDocId)}"]`)
                                    || listEl.querySelector(`[data-rel-doc="${CSS.escape(targetDocId)}"]`)) as HTMLElement | null;
                            };
                        }
                        render();
                        revealLocatedRow(seq, findEl);
                        scheduleFlashClear();
                        return;
                    }
                    // 中间层:未展开 → 展开(键取 rowChildSource,与渲染同源)
                    if (!bestRow.expanded) {
                        // 关系树开启时:doc 挂载的子项来自关系树(auto 行),不走子文档 loader
                        if (bestRow.kind === "mount" && bestRow.item.kind === "doc" && relationEnabled()) {
                            if (!relationLoaded || relationBuilding) {
                                if (!relationBuilding) ensureRelationTree();
                                const deadline = Date.now() + 5000;
                                while ((!relationLoaded || relationBuilding) && Date.now() < deadline) {
                                    if (seq !== locateSeq) return;
                                    await sleepMs(40);
                                }
                                if (seq !== locateSeq) return;
                            }
                            self._expanded!.add(mountExpandKeyOf(bestRow.item));
                            render();
                            await sleepMs(30);
                            continue;
                        }
                        if (bestRow.kind === "auto") {
                            relExpanded.add(bestRow.docId);
                            persistCollapsed();
                            render();
                            await sleepMs(30);
                            continue;
                        }
                        const src = rowChildSource(bestRow);
                        if (!src) { notInRange(); return; }
                        self._expanded!.add(src.expandKey || src.key);
                        render();
                        await load(src.key, src.loader);
                        if (seq !== locateSeq) return;
                        render();
                        await sleepMs(30);
                        continue;
                    }
                    // 已展开但下一层没出现:不在挂载范围
                    notInRange();
                    return;
                }
                notInRange();
            };

            const locateActiveInMountTree = async () => {
                if (focusTarget) { focusTarget = null; render(); await sleepMs(50); } // 定位需要完整树,聚焦模式先退出并重绘
                // 面板不可见 → 先点 dock 图标展开
                const dockItem = document.querySelector(`.dock__item[data-type="${MOUNT_TREE_DOCK_TYPE}"]`) as HTMLElement | null;
                const dockVisible = !!document.querySelector(".syfe-mtree-dock")?.getClientRects().length;
                if (!dockVisible && dockItem) dockItem.click();
                await sleepMs(300);

                // 焦点页签是本插件的文件页签(markdown/editor/notebook/office/image/media)
                // → 按文件路径定位;否则按思源文档定位
                const file = currentFilePath();
                if (file) { await locateFileInMountTree(file); return; }

                const cur = currentDocRootId();
                if (!cur) { showMessage("请先打开一个思源文档", 2500, "info"); return; }
                await locateDocInMountTree(cur);
            };
            const locateMountHandler = () => { void locateActiveInMountTree(); };
            self._locateMountHandler = locateMountHandler;
            window.addEventListener("syfe:mount-tree-locate", locateMountHandler);
            // 外部触发:点击固定/最近里的思源文档时,顺带在树上闪烁定位(静默失败)。
            // detail.revealPanel=false(默认,见 entry-menu 的顺带定位)→ 面板没开就不展开
            const docLocateHandler = (e: Event) => {
                if (focusTarget) { focusTarget = null; render(); } // 定位需要完整树
                const detail = (e as CustomEvent).detail || {};
                const id = detail?.docId;
                const revealPanel = detail?.revealPanel !== false;
                if (typeof id === "string" && id) void locateDocInMountTree(id, true, revealPanel);
            };
            self._docLocateHandler = docLocateHandler;
            window.addEventListener("syfe:mount-tree-locate-doc", docLocateHandler);

            /** 定位当前文档:退出聚焦 → 展开沿途 → 滚动到该行并闪烁提示 */
            const locateCurrentDoc = () => {
                const cur = currentDocRootId();
                if (!cur) {
                    showMessage("请先打开一个文档", 2500, "info");
                    return;
                }
                if (!findRelationNode(relationRoots, cur)) {
                    showMessage("当前文档不在引用关系树里(它的首块没有引用关系)", 3000, "info");
                    return;
                }
                if (relationFocusId) relationFocusId = null; // 定位时先退出聚焦,否则目标可能被过滤掉
                // 展开从根到目标的沿途节点,否则目标所在行根本没渲染
                for (const id of pathToNode(relationRoots, cur)) relExpanded.add(id);
                const seq = beginLocate();
                relationLocateFlash = cur;
                persistCollapsed();
                render();
                revealLocatedRow(seq, () => listEl.querySelector(`[data-rel-doc="${CSS.escape(cur)}"]`) as HTMLElement | null);
                scheduleFlashClear();
            };

            // ===== 拖拽排序:自动挂载行(同一父文档下的引用子层级)=====
            // 顺序持久化到**挂载配置**的 customOrder[父文档id](与手动挂载同一文件);
            // 拖拽模式开启时才可拖,同层内 before/after。
            let dragAutoParent: string | null = null;
            let dragAutoDocId: string | null = null;
            let dragAutoOverDocId: string | null = null;
            let dragAutoPos: "before" | "after" = "before";

            // ===== 拖拽排序:挂载项(顶层根之间 / 同一父节点下的兄弟之间)=====
            // 与上面的引用关系树是两套独立状态:行种类不同、持久化目标也不同
            // (挂载项写 virtual-tree.json,关系树写 editor 配置的 customOrder)。
            // 只重排,不改变层级:嵌到别的挂载项属于换父节点,语义不同且要判子孙回环。
            let dragMountUid: string | null = null;
            let dragOverMountUid: string | null = null;
            let dragOverPos: "before" | "after" = "before";

            const clearMountDragMarks = () => {
                listEl.querySelectorAll(".syfe-mtree__row--dragover-before, .syfe-mtree__row--dragover-after")
                    .forEach((el) => {
                        el.classList.remove("syfe-mtree__row--dragover-before", "syfe-mtree__row--dragover-after");
                    });
            };

            // 指示线画在目标行的上/下缘,明确"插到这里之前还是之后"
            const renderMountDragOver = () => {
                clearMountDragMarks();
                if (!dragOverMountUid) return;
                const el = listEl.querySelector(`.syfe-mtree__row--mount[data-mount-uid="${CSS.escape(dragOverMountUid)}"]`);
                if (el) {
                    el.classList.add(dragOverPos === "before"
                        ? "syfe-mtree__row--dragover-before"
                        : "syfe-mtree__row--dragover-after");
                }
            };

            // 建树(带并发去重):开关关闭时清空并标记未加载。
            // 只有**首次**构建才占位"加载中";force 重建保留旧树静默进行,完成后一次性替换
            // (此前重建期间整树回退"加载中"再重载,是面板闪烁的来源之一)。
            const ensureRelationTree = (force = false) => {
                if (!relationEnabled()) {
                    relationRoots = [];
                    relationLoaded = false;
                    relExpanded = new Set();
                    return;
                }
                if ((relationLoaded && !force) || relationBuilding || relationRefreshing) return;
                if (!relationLoaded) {
                    // 首次构建:先占位渲染"加载中",避免用户干等
                    relationBuilding = true;
                    self._rows = [];
                    render();
                }
                relationRefreshing = true;
                void buildRelationForest(relCfg(), mountedDocIds())
                    .then((roots) => {
                        relationRoots = roots;
                        relationLoaded = true;
                        relationBuilding = false;
                        relationRefreshing = false;
                        syncExpandedFromConfig();
                        // 配置里没记录过折叠态(首次开启)时,按默认展开层级初始化
                        if (relCfg().defaultExpandLevel !== 0 && (relCfg().collapsed || []).length === 0) {
                            relExpanded = initialExpandedSet(relationRoots, relCfg().defaultExpandLevel);
                        }
                        render();
                    })
                    .catch(() => {
                        relationRoots = [];
                        relationLoaded = true;
                        relationBuilding = false;
                        relationRefreshing = false;
                        render();
                    });
            };

            // 命中父行:DFS 顺序里,父行 = 往前最近的 depth-1 的行
            const parentIndexOf = (rows: Row[], i: number): number => {
                const d = rows[i].depth;
                for (let j = i - 1; j >= 0; j--) {
                    if (rows[j].depth === d - 1) return j;
                    if (rows[j].depth < d - 1) return -1;
                }
                return -1;
            };

            // 标签筛选:隐藏未命中的**文件**;目录/挂载节点仅在自身命中或有命中后代时保留
            const applyTagFilter = (rows: Row[]): Row[] => {
                const ids = expandWithDescendants(tagSel);
                const hit = (p: string) => (tagAny ? pathHasAnyTag(p) : pathMatchesFilter(p, ids));
                const keep = new Set<number>();
                rows.forEach((r, i) => {
                    if (r.kind === "file") {
                        if (hit(r.path)) keep.add(i);
                    } else if (r.kind === "mount" || r.kind === "doc" || r.kind === "auto" || r.kind === "block") {
                        keep.add(i); // 挂载点与思源内容不参与文件标签筛选,始终可见
                    }
                });
                // 自底向上把命中项的祖先带出来(DFS 序保证后代在父之后)
                for (let i = rows.length - 1; i >= 0; i--) {
                    if (!keep.has(i)) continue;
                    const p = parentIndexOf(rows, i);
                    if (p >= 0) keep.add(p);
                }
                return rows.filter((_, i) => keep.has(i));
            };

            // 标签 chip 行
            const renderChips = () => {
                if (!filterOn) {
                    chipsEl.style.display = "none";
                    return;
                }
                chipsEl.style.display = "";
                const tags = sortTagsTree();
                const allOn = tagAny ? " syfe-mtree__chip--on" : "";
                const head = `<span class="syfe-mtree__chip syfe-mtree__chip--all${allOn}" data-all="1"
                    title="不指定标签,筛出所有打过标签的条目">全部已打标签</span>`;
                chipsEl.innerHTML = tags.length === 0
                    ? head + `<span class="syfe-mtree__chip--empty">暂无标签,右键文件可新建</span>`
                    : head + tags.map(t => {
                        const on = !tagAny && tagSel.includes(t.id);
                        const pad = tagDepth(t.id) * 10;
                        return `<span class="syfe-mtree__chip${on ? " syfe-mtree__chip--on" : ""}" data-id="${escapeHTML(t.id)}"
                            style="margin-left:${pad}px" title="${escapeHTML(tagFullName(t.id))}">${tagIconHTML(t)}<span class="syfe-mtree__chip-text">${escapeHTML(t.name)}</span></span>`;
                    }).join("");
            };

            // 懒加载某个节点的子项(键相同则只加载一次)。
            // 返回可 await 的 Promise:定位流程必须等子项真正写进缓存后再找下一层,
            // 不能再固定 sleep(以前加载慢一点就直接判「不在挂载范围」)。
            const loadPromises = new Map<string, Promise<void>>();
            const load = (key: string, loader: () => Promise<DirEntry[] | BlockNode[]>): Promise<void> => {
                if (self._cache!.has(key)) return Promise.resolve();
                const existing = loadPromises.get(key);
                if (existing) return existing;
                const p = (async () => {
                    // 同键可能正被后台预取占着 _loading:等它结束,不要当成已加载直接返回
                    while (self._loading!.has(key)) await sleepMs(20);
                    if (self._cache!.has(key)) return;
                    self._loading!.add(key);
                    try {
                        const kids = await loader();
                        self._cache!.set(key, Array.isArray(kids) ? kids : []);
                        self._prefetchFailed!.delete(key);
                    } catch (e) {
                        // 用户主动展开却失败:必须说明原因。静默当成空目录会让人以为
                        // 文件夹真是空的(移动端展开未绑定 Git 的插件库条目就是这种情况)
                        self._cache!.set(key, []);
                        showMessage(`展开失败: ${(e as Error)?.message || e}`, 6000, "error");
                    } finally {
                        self._loading!.delete(key);
                    }
                })().finally(() => {
                    loadPromises.delete(key);
                    render();
                });
                loadPromises.set(key, p);
                return p;
            };

            // 后台预取"有没有子项":空节点(空文件夹 / 无子文档 / 无子块)就不显示折叠箭头。
            // 结果直接写进 _cache,用户再点开时**无需二次请求**。
            // 不逐个重绘,整批结束后统一 render 一次;数量超上限则放弃预取,保持乐观显示箭头。
            const prefetch = (list: {key: string; loader: () => Promise<DirEntry[] | BlockNode[]>}[]): void => {
                const todo = list.filter(x => !self._cache!.has(x.key) && !self._loading!.has(x.key) && !self._prefetchFailed!.has(x.key));
                if (todo.length === 0 || todo.length > MAX_PREFETCH) return;
                void (async () => {
                    let cursor = 0;
                    const worker = async (): Promise<void> => {
                        while (cursor < todo.length) {
                            const t = todo[cursor++];
                            self._loading!.add(t.key);
                            try {
                                const kids = await t.loader();
                                self._cache!.set(t.key, Array.isArray(kids) ? kids : []);
                            } catch {
                                // 预取是后台行为,不打扰用户;但**不能**把失败当成空目录缓存,
                                // 否则用户点开时命中缓存,失败原因永远没机会显示。
                                // 留空 → hasKidsOf 乐观返回 true → 箭头保留 → 点击走 load() 报错
                                self._prefetchFailed!.add(t.key);
                            } finally {
                                self._loading!.delete(t.key);
                            }
                        }
                    };
                    await Promise.all(Array.from({length: PREFETCH_CONCURRENCY}, () => worker()));
                    render();
                })();
            };

            // 该节点是否显示折叠箭头:已预取/已加载则按实际条数,未预取时先乐观显示
            const hasKidsOf = (key: string): boolean => {
                const kids = self._cache!.get(key);
                return kids ? kids.length > 0 : true;
            };

            // 挂载项"自动子项"的加载器
            // 文件夹→真实内容;文档→子文档;笔记本→顶级文档;块→子块
            const autoLoader = (item: MountItem): (() => Promise<DirEntry[] | BlockNode[]>) | null => {
                if (item.kind === "file") {
                    return item.isDir ? () => readDir(item.path!) : null;
                }
                if (item.kind === "notebook") {
                    return () => virtualListDir("sydoc://nb/" + item.targetId);
                }
                if (item.kind === "doc") {
                    return () => virtualListDir("sydoc://" + item.targetId);
                }
                return () => listChildBlocks(item.targetId!);
            };

            // 挂载项"自动子项"的缓存键。
            // **必须与 emitDir/emitDocs/emitBlocks 读取时用的键完全一致**,
            // 否则加载结果写进一个键、渲染从另一个键读,子项永远停在"加载中…"。
            const autoKeyOf = (item: MountItem): string => {
                if (item.kind === "file") return "f:" + item.path;
                if (item.kind === "notebook") return "d:sydoc://nb/" + item.targetId;
                if (item.kind === "doc") return "d:sydoc://" + item.targetId;
                return "b:" + item.targetId;
            };

            // 挂载行的**展开状态键**:与缓存键解耦,用挂载项自己的 uid 记账。
            // 同一目录可以同时出现两条独立的行——挂载行(如挂载的 /data)与恰好同路径的
            // 普通子行(如挂载「工作空间 /」下的 data 子行);文档/块挂载行也会与别的
            // 挂载节点下的虚拟行并存。若按路径/目标记账,展开一条会联动翻另一条。
            // 前缀 m<kind 首字母>x:(mfx:/mnx:/mdx:/mbx:),loaderForExpandKey 反查挂载项。
            const mountExpandKeyOf = (item: MountItem): string =>
                "m" + item.kind.charAt(0) + "x:" + item.uid;

            // 子项缓存键 → 加载器(与 rowChildSource/autoLoader 同一套原语;静默刷新用)
            const loaderForKey = (key: string): (() => Promise<DirEntry[] | BlockNode[]>) | null => {
                if (key.startsWith("d:sydoc://")) return () => virtualListDir(key.slice(2));
                if (key.startsWith("b:")) return () => listChildBlocks(key.slice(2));
                if (key.startsWith("f:")) return () => readDir(key.slice(2));
                return null;
            };

            // 展开状态键 → {缓存键, 加载器}:挂载行专属键反查挂载项(已取消挂载则 null,
            // 静默刷新自然跳过);普通行的展开键就是缓存键。
            const loaderForExpandKey = (expandKey: string): {cacheKey: string; loader: () => Promise<DirEntry[] | BlockNode[]>} | null => {
                if (/^m[fndb]x:/.test(expandKey)) {
                    const it = findMountItem(expandKey.slice(4));
                    if (!it) return null;
                    const loader = autoLoader(it);
                    return loader ? {cacheKey: autoKeyOf(it), loader} : null;
                }
                const loader = loaderForKey(expandKey);
                return loader ? {cacheKey: expandKey, loader} : null;
            };

            // 静默刷新:重取"已展开"的子项列表,内容有变化的键才更新缓存。
            // 返回是否有变化。数据没变就不重绘 —— 否则每次 switch-protyle(切文档防抖后必触发
            // syfe:files-changed)都清缓存全量重绘,整棵树回退「加载中」再重载,看起来就是面板时不时闪烁。
            const silentRefreshExpanded = async (): Promise<boolean> => {
                const jobs: Promise<void>[] = [];
                let changed = false;
                const covered = new Set<string>();
                for (const expandKey of Array.from(self._expanded!)) {
                    const job = loaderForExpandKey(expandKey);
                    if (!job || !self._cache!.has(job.cacheKey)) continue; // 尚未加载过的键,展开时自然取
                    covered.add(job.cacheKey);
                    jobs.push(job.loader().then((list) => {
                        if (JSON.stringify(self._cache!.get(job.cacheKey)) !== JSON.stringify(list)) {
                            self._cache!.set(job.cacheKey, list);
                            changed = true;
                        }
                    }).catch(() => { }));
                }
                // 折叠但已缓存的真实目录:直接失效(下次展开新鲜读),不发请求。
                // 若逐个重读,缓存目录多时每次 files-changed 都是一场请求风暴,
                // 浏览器同域 6 连接上限会把用户展开请求排队,表现为「一直加载中」。
                for (const key of Array.from(self._cache!.keys())) {
                    if (!key.startsWith("f:") || covered.has(key)) continue;
                    self._cache!.delete(key);
                    changed = true;
                }
                await Promise.all(jobs);
                return changed;
            };

            // 三类自动子项的扁平渲染
            const emitDir = (path: string, depth: number, out: Row[]): void => {
                const key = "f:" + path;
                const kids = self._cache!.get(key) as DirEntry[] | undefined;
                if (!kids) {
                    out.push({kind: "loading", depth});
                    return;
                }
                if (kids.length === 0) {
                    out.push({kind: "empty", depth});
                    return;
                }
                for (const e of sortEntries(kids)) {
                    // 虚拟条目自带完整路径(思源文档 sydoc://、插件库在移动端指向 github://),
                    // 与 file-tree 的 createEntryHTML 保持同一套规则
                    const full = e.path || joinPath(path, e.name);
                    const ex = self._expanded!.has("f:" + full);
                    out.push({kind: "file", path: full, name: String(e.name), isDir: !!e.isDir, depth, expanded: ex});
                    if (e.isDir && ex) emitDir(full, depth + 1, out);
                }
            };

            // 自动挂载层级 = 引用关系子项 + 属性挂载子项（同层按显式拖拽顺序、其余按名称排序，去重）
            type AutoRowEntry = {docId: string; name: string; hpath: string; rel?: RelationNode; prop?: boolean};
            const autoHasChildren = (docId: string, includeRelation = true): boolean => {
                if (propIdsOf(docId).length > 0) return true;
                if (!includeRelation || !relationEnabled()) return false;
                if (relationBuilding || !relationLoaded) return true; // 尚未建好:乐观显示
                const node = findRelationNode(relationRoots, docId);
                return !!node && node.children.length > 0;
            };
            const buildAutoEntries = (parentDocId: string, relationKids: RelationNode[], focusIds: Set<string> | null): AutoRowEntry[] => {
                const entries: AutoRowEntry[] = [];
                const relIds = new Set<string>();
                for (const n of relationKids) {
                    relIds.add(n.docId);
                    if (focusIds && !focusIds.has(n.docId)) continue;
                    entries.push({docId: n.docId, name: n.displayName || n.docId, hpath: n.hpath || "", rel: n});
                }
                for (const id of propIdsOf(parentDocId)) {
                    if (relIds.has(id)) continue; // 已在引用子项里显示，同层不重复
                    if (focusIds && !focusIds.has(id)) continue;
                    const node = propGraph?.nodes.get(id);
                    if (!node) continue;
                    entries.push({docId: id, name: node.title || node.name || id, hpath: node.hpath || "", prop: true});
                }
                const order = getAutoOrder(parentDocId);
                const rank = new Map(order.map((id, i) => [id, i] as const));
                entries.sort((a, b) => {
                    const ra = rank.has(a.docId) ? rank.get(a.docId)! : Number.MAX_SAFE_INTEGER;
                    const rb = rank.has(b.docId) ? rank.get(b.docId)! : Number.MAX_SAFE_INTEGER;
                    return ra !== rb ? ra - rb : compareFileName(a.name, b.name);
                });
                return entries;
            };
            const emitAutoEntries = (
                parentDocId: string,
                entries: AutoRowEntry[],
                depth: number,
                out: Row[],
                emitChildren: (docId: string, depth: number, out: Row[]) => void,
                includeRelation = true,
            ): void => {
                for (const e of entries) {
                    const ex = relExpanded.has(e.docId);
                    const hasChildren = autoHasChildren(e.docId, includeRelation);
                    out.push({
                        kind: "auto", docId: e.docId, name: e.name, hpath: e.hpath,
                        depth, expanded: ex, hasChildren, parentDocId,
                        subFileCount: e.rel?.subFileCount ?? (propIdsOf(e.docId).length > 0 ? 1 : 0),
                        prop: !!e.prop,
                    });
                    if (ex) emitChildren(e.docId, depth + 1, out);
                }
            };
            // 仅属性挂载层级（用于文档物理子文档之后追加 / 笔记本下的物理文档展开）
            const emitPropertyLevel = (parentDocId: string, depth: number, out: Row[], exclude?: Set<string>): void => {
                const entries = buildAutoEntries(parentDocId, [], null).filter(e => !exclude || !exclude.has(e.docId));
                if (entries.length === 0) return;
                emitAutoEntries(parentDocId, entries, depth, out, (docId, d, o) => emitPropertyLevel(docId, d, o), false);
            };

            // 思源文档/笔记本下的子文档(按虚拟路径 sydoc://… 缓存;笔记本根是 sydoc://nb/<id>)。
            // owner = 这些行所属的挂载节点:虚拟文档行不是挂载项,右键嵌套挂载时要用它定位宿主。
            // 同层去重且**位置保持**:同一文档若已作为显式挂载子项挂在 owner 下,不再另出虚拟行,
            // 而是在虚拟行的原位置渲染挂载行(renderMount,由 walk 传入)——挂载行是虚拟行的
            // 超集(可嵌套挂载/取消挂载),信息无损;取消挂载后虚拟行自然回来。
            const emitDocs = (vPath: string, depth: number, out: Row[], owner?: MountItem, renderMount?: (it: MountItem, depth: number) => void): void => {
                const key = "d:" + vPath;
                const kids = self._cache!.get(key) as DirEntry[] | undefined;
                if (!kids) {
                    out.push({kind: "loading", depth});
                    return;
                }
                const mountedMap = new Map(
                    (owner?.children || [])
                        .filter(c => c.kind === "doc" || c.kind === "notebook")
                        .map(c => [c.targetId || "", c] as const),
                );
                // 已显式挂载/已作为物理子文档显示的同层节点:属性挂载子行不再重复
                const emitted = new Set<string>();
                for (const c of owner?.children || []) if (c.targetId) emitted.add(c.targetId);
                for (const e of kids) {
                    const childPath = String(e.path);
                    const childId = virtualId(childPath);
                    const mountedChild = mountedMap.get(childId);
                    if (mountedChild) {
                        // 已挂载:顶替虚拟行、在原位置渲染挂载行
                        if (renderMount) renderMount(mountedChild, depth);
                        emitted.add(mountedChild.targetId || "");
                        continue;
                    }
                    const ex = self._expanded!.has("d:" + childPath);
                    emitted.add(childId);
                    // icon/subFileCount 来自 listDocsByPath,用于渲染思源文档树同款图标
                    out.push({
                        kind: "doc", docId: childId, name: String(e.name), depth, expanded: ex,
                        icon: e.icon, subFileCount: e.subFileCount, ownerUid: owner?.uid,
                    });
                    if (ex) emitDocs(childPath, depth + 1, out, owner, renderMount);
                }
                // 物理子文档之后追加属性挂载子行（真实位置保留，属性父级下额外挂一份）
                const ownDocId = vPath.startsWith("sydoc://") && !vPath.startsWith("sydoc://nb/")
                    ? vPath.slice("sydoc://".length) : "";
                const propIds = ownDocId ? propIdsOf(ownDocId).filter(id => !emitted.has(id)) : [];
                if (propIds.length > 0 && ownDocId) {
                    const entries: AutoRowEntry[] = propIds.map((id) => {
                        const node = propGraph?.nodes.get(id);
                        return {docId: id, name: node?.title || node?.name || id, hpath: node?.hpath || "", prop: true};
                    });
                    const order = getAutoOrder(ownDocId);
                    const rank = new Map(order.map((id, i) => [id, i] as const));
                    entries.sort((a, b) => {
                        const ra = rank.has(a.docId) ? rank.get(a.docId)! : Number.MAX_SAFE_INTEGER;
                        const rb = rank.has(b.docId) ? rank.get(b.docId)! : Number.MAX_SAFE_INTEGER;
                        return ra !== rb ? ra - rb : compareFileName(a.name, b.name);
                    });
                    emitAutoEntries(ownDocId, entries, depth, out, (docId, d, o) => emitPropertyLevel(docId, d, o), false);
                } else if (kids.length === 0) {
                    out.push({kind: "empty", depth});
                }
            };

            const emitBlocks = (blockId: string, depth: number, out: Row[], owner?: MountItem, renderMount?: (it: MountItem, depth: number) => void): void => {
                const key = "b:" + blockId;
                const kids = self._cache!.get(key) as BlockNode[] | undefined;
                if (!kids) {
                    out.push({kind: "loading", depth});
                    return;
                }
                if (kids.length === 0) {
                    out.push({kind: "empty", depth});
                    return;
                }
                // 同层去重且位置保持:已显式挂载的块顶替虚拟块行
                const mountedMap = new Map(
                    (owner?.children || []).filter(c => c.kind === "block").map(c => [c.targetId || "", c] as const),
                );
                for (const b of kids) {
                    const mountedChild = mountedMap.get(b.id);
                    if (mountedChild) {
                        if (renderMount) renderMount(mountedChild, depth);
                        continue;
                    }
                    const ex = self._expanded!.has("b:" + b.id);
                    out.push({
                        kind: "block", blockId: b.id, name: blockTitle(b.content, b.type),
                        depth, expanded: ex, ownerUid: owner?.uid,
                        btype: b.type, bsubtype: b.subtype, bmd: b.markdown, bname: b.name,
                    });
                    if (ex) emitBlocks(b.id, depth + 1, out, owner, renderMount);
                }
            };

            // 某一行对应的"子项缓存键 + 加载器";返回 null 表示该行不可能有子项(叶子)。
            // expandKey 仅挂载行有:展开状态记在 m*:<uid>(见 mountExpandKeyOf),缓存仍按 key。
            const rowChildSource = (r: Row): {key: string; loader: () => Promise<DirEntry[] | BlockNode[]>; expandKey?: string} | null => {
                if (r.kind === "mount") {
                    // doc 挂载 + 引用配置开启:子项来自预构建的引用关系,不走子文档 loader
                    if (r.item.kind === "doc" && relationEnabled()) return null;
                    const ldr = autoLoader(r.item);
                    return ldr ? {key: autoKeyOf(r.item), loader: ldr, expandKey: mountExpandKeyOf(r.item)} : null;
                }
                if (r.kind === "file" && r.isDir) {
                    return {key: "f:" + r.path, loader: () => readDir(r.path)};
                }
                if (r.kind === "doc") {
                    const vPath = "sydoc://" + r.docId;
                    return {key: "d:" + vPath, loader: () => virtualListDir(vPath)};
                }
                if (r.kind === "block") {
                    return {key: "b:" + r.blockId, loader: () => listChildBlocks(r.blockId)};
                }
                return null;
            };

            // 挂载项是否显示折叠箭头:有显式嵌套挂载一定显示;自动子项按实际条数。
            // doc 挂载在引用配置开启时,子项 = 自动挂载行(来自预构建的引用关系),不看子文档缓存
            const mountHasKids = (item: MountItem): boolean => {
                if (item.children.length > 0) return true;
                if (item.kind === "doc" && relationEnabled()) {
                    if (relationBuilding || !relationLoaded) return true; // 尚未建好:乐观显示
                    if (propMountEnabled() && propBuilding && !propLoaded) return true;
                    const node = findRelationNode(relationRoots, item.targetId!);
                    if (node && node.children.length > 0) return true;
                    return propIdsOf(item.targetId!).length > 0;
                }
                const ldr = autoLoader(item);
                if (ldr && hasKidsOf(autoKeyOf(item))) return true;
                if (item.kind === "doc" && item.targetId) return propIdsOf(item.targetId).length > 0;
                return false;
            };

            // 该行是否显示折叠箭头
            const rowHasKids = (r: Row): boolean => {
                if (r.kind === "mount") return mountHasKids(r.item);
                if (r.kind === "auto") return r.hasChildren;
                const src = rowChildSource(r);
                if (r.kind === "doc" && propIdsOf(r.docId).length > 0) return true;
                return src ? hasKidsOf(src.key) : false;
            };

            // 递归渲染:显式嵌套挂载在前,自动子项在后。
            // 引用子层级不再是独立区块,直接作为**自动挂载行**内嵌在挂载树里:
            //   - 不去重:同一文档可以同时出现在手动挂载位置和各引用位置(用户明确要求);
            //   - 自动挂载层的顺序存挂载配置 customOrder[父文档id],未记录的按名称回退;
            //   - 聚焦模式:只渲染聚焦文档引用子树内的行。
            const buildRows = (): Row[] => {
                const rows: Row[] = [];
                const focusNode = relationFocusId ? findRelationNode(relationRoots, relationFocusId) : null;
                const focusIds = focusNode
                    ? (() => {
                        const s = new Set<string>();
                        const dfs = (n: RelationNode) => { s.add(n.docId); n.children.forEach(dfs); };
                        dfs(focusNode);
                        return s;
                    })()
                    : relationFocusId ? new Set([relationFocusId]) : null;

                const emitAutoLevel = (parentDocId: string, kids: RelationNode[], depth: number, out: Row[]): void => {
                    if (relationEnabled() && relationBuilding) {
                        out.push({kind: "loading", depth});
                        return;
                    }
                    const entries = buildAutoEntries(parentDocId, kids, focusIds);
                    if (entries.length === 0) {
                        out.push({kind: "empty", depth});
                        return;
                    }
                    emitAutoEntries(parentDocId, entries, depth, out, (docId, d, o) => {
                        const childRelKids = relationEnabled()
                            ? (findRelationNode(relationRoots, docId)?.children || [])
                            : [];
                        emitAutoLevel(docId, childRelKids, d, o);
                    }, true);
                };

                const walk = (item: MountItem, depth: number) => {
                    // 聚焦模式:子树外的挂载行隐藏
                    if (focusIds && !(item.kind === "doc" && item.targetId && focusIds.has(item.targetId))) return;
                    // 展开状态记在挂载行专属键(mountExpandKeyOf),与点击 toggleRow 写入的键一致;
                    // 缓存键(autoKeyOf)只管子项数据,与展开状态互不干涉
                    const expanded = self._expanded!.has(mountExpandKeyOf(item));
                    const hasChildren = mountHasKids(item);
                    rows.push({kind: "mount", uid: item.uid, depth, expanded, hasChildren, item});
                    if (!expanded) return;
                    // 与自动子项(思源子文档/子块)同目标的挂载子项不在顶部渲染——
                    // 它们会在下面的 emitDocs/emitBlocks 里顶替虚拟行,保持文档中的原位置。
                    // 子项列表尚未加载(cache undefined)时先按老行为全量渲染,加载后重绘即归位。
                    let autoIds: Set<string> | null = null;
                    if (item.kind === "doc" || item.kind === "notebook") {
                        const autoKids = self._cache!.get(autoKeyOf(item)) as DirEntry[] | undefined;
                        autoIds = new Set((autoKids || []).map(e => virtualId(String(e.path || ""))));
                    } else if (item.kind === "block") {
                        const autoKids = self._cache!.get(autoKeyOf(item)) as BlockNode[] | undefined;
                        autoIds = new Set((autoKids || []).map(b => b.id));
                    }
                    for (const c of item.children) {
                        const isCounterpart = !!autoIds && !!c.targetId && autoIds.has(c.targetId)
                            && (item.kind === "block" ? c.kind === "block" : c.kind === "doc" || c.kind === "notebook");
                        if (isCounterpart) continue;
                        walk(c, depth + 1);
                    }
                    if (item.kind === "file" && item.isDir) emitDir(item.path!, depth + 1, rows);
                    else if (item.kind === "doc") {
                        // 引用配置开启:子项 = 自动挂载行(引用文档 + 物理子文档);关闭:回退为仅子文档
                        if (relationEnabled()) emitAutoLevel(item.targetId!, findRelationNode(relationRoots, item.targetId!)?.children || [], depth + 1, rows);
                        else emitDocs("sydoc://" + item.targetId!, depth + 1, rows, item, (c, d) => walk(c, d));
                    }
                    else if (item.kind === "notebook") emitDocs("sydoc://nb/" + item.targetId!, depth + 1, rows, item, (c, d) => walk(c, d));
                    else if (item.kind === "block") emitBlocks(item.targetId!, depth + 1, rows, item, (c, d) => walk(c, d));
                };
                const focus = focusTarget as {kind: "mount"; uid: string} | {kind: "dir"; path: string} | null;
                if (focus) {
                    if (focus.kind === "mount") {
                        // 挂载行聚焦:完整 walk 保留嵌套挂载/文档挂载语义
                        for (const r of getRoots()) {
                            if (r.uid === focus.uid) { walk(r, 0); break; }
                        }
                        return rows;
                    }
                    // 普通子目录聚焦:虚拟根 = 该文件夹(展开),子树走 emitDir 常规机制
                    rows.push({kind: "file", path: focus.path, name: basename(focus.path), isDir: true, depth: 0, expanded: true});
                    emitDir(focus.path, 1, rows);
                    return rows;
                }
                for (const r of getRoots()) walk(r, 0);
                return rows;
            };

            // 聚焦条 HTML(聚焦模式下置于列表首行;退出按钮走 data-focus-exit 委托)
            const focusBarHTML = (): string => {
                const f = focusTarget as {kind: "mount"; uid: string} | {kind: "dir"; path: string} | null;
                if (!f) return "";
                const name = f.kind === "mount" ? (findMountItem(f.uid)?.name || basename(findMountItem(f.uid)?.path || "")) : basename(f.path);
                const full = f.kind === "mount" ? (findMountItem(f.uid)?.path || "") : f.path;
                return `<li class="syfe-mtree__focusbar"><span class="syfe-mtree__focusbar-label" title="${escapeHTML(full)}">聚焦: ${escapeHTML(name)}</span><button class="b3-button b3-button--small" data-focus-exit="1">退出聚焦</button></li>`;
            };

            // 在"当前目录"新建文件/文件夹(当前目录 = 最近点击的目录行)
            const resolveCurrentDir = (): string | null =>
                currentDir
                || getRoots().find(r => r.kind === "file" && r.isDir)?.path
                || null;

            const newFileInCurrentDir = async (): Promise<void> => {
                const dir = resolveCurrentDir();
                if (!dir) {
                    showMessage("请先在树上点击一个文件夹(或挂载一个文件夹)", 2500, "info");
                    return;
                }
                const rootEl = findTreeRootEl(dir);
                await createNewFile(dir, rootEl, rootEl?.dataset.path || "");
                self._cache = new Map<string, DirEntry[] | BlockNode[]>();
                self._prefetchFailed!.clear();
                render();
            };

            const newFolderInCurrentDir = async (): Promise<void> => {
                const dir = resolveCurrentDir();
                if (!dir) {
                    showMessage("请先在树上点击一个文件夹(或挂载一个文件夹)", 2500, "info");
                    return;
                }
                const rootEl = findTreeRootEl(dir);
                await createNewFolder(dir, rootEl, rootEl?.dataset.path || "");
                self._cache = new Map<string, DirEntry[] | BlockNode[]>();
                self._prefetchFailed!.clear();
                render();
            };

            // 行首箭头:只管展开/收起;名称区点击是"打开"。
            // 文档/笔记本/块即使有子项,单击名称也要能打开(否则永远只展开、打不开)
            const toggleArrow = (expanded: boolean, interactive: boolean) => interactive
                ? `<span class="syfe-mtree__toggle syfe-mtree__toggle--arrow" data-arrow="1" title="展开/收起"><svg><use xlink:href="#${expanded ? "iconDown" : "iconRight"}"></use></svg></span>`
                : `<span class="syfe-mtree__toggle"></span>`;

            // 行末「查看引用」链接图标(hover 显示,加载中/空行不加;点击弹出反链对话框)。
            // 显示与否跟随设置 virtualTree.backlinkIcon(config.treeBacklinkIcon,默认开)
            const linkBtnHTML = () => plugin.config?.treeBacklinkIcon !== false
                ? `<span class="syfe-mtree__linkbtn" data-linkbtn="1" title="查看引用"><svg><use xlink:href="#iconLink"></use></svg></span>`
                : "";

            // 移动端行末「更多」按钮:手机上没有右键/长按菜单的习惯路径,
            // 给文件行一个显式入口,点开与右键同一套菜单(分享到其他应用等)。
            const moreBtnHTML = () => isMobileFrontend()
                ? `<span class="syfe-mtree__morebtn" data-morebtn="1" title="更多"><svg><use xlink:href="#iconMore"></use></svg></span>`
                : "";

            // 表格块行内预览:Lute 把 markdown 渲染成块 DOM(截掉尾部 protyle-attr 标记),
            // 等比缩放由 fitBlockPreviews 统一处理。结果必须含 <table>,否则视为失败(退回文字行)。
            const tablePreviewHTML = (md: string): string => {
                if (!md) return "";
                try {
                    const html = String(getLute()?.Md2BlockDOM?.(md) || "");
                    if (!html.includes("<table")) return "";
                    return `<span class="syfe-mtree__preview syfe-mtree__preview--fit">${html.replace(/<div class="protyle-attr"[\s\S]*$/, "")}</span>`;
                } catch {
                    return "";
                }
            };

            // 块行的图标/名称/预览/悬浮提示,统一由这里决定(块子行与挂载块根行共用):
            // - 单图段落(思源没有独立图片块,整段仅一图):图标用虚拟文档树的图片文件图标
            //   (与文件树里图片文件一致);右键可切「显示标题 / 显示缩放图」,只出一者:
            //   标题模式显示 标题→提示文本(都没有退块 id),缩放图模式只出等比缩略图,不图文并排;
            // - 表格:块标图标(iconTable),行内等比缩放预览,名称显示块命名(没有就不显示文字);
            // - 其余块:块标(gutter)图标 —— 标题按层级 iconH1-H6、列表按有序/无序/任务细分,
            //   挂载标题块与下面的子标题都各用对应层级的图标;名称显示文本标题。
            // 表格行的文字显示块命名(bname);名称与预览的显示模式由右键切换,按块记忆。
            const blockRowParts = (blockId: string, fallbackName: string, info: {btype?: string; bsubtype?: string; bmd?: string; bname?: string}) => {
                // blockGutterIcon 返回的是图标名(如 iconH4),这里包成 svg 才能当行图标渲染
                const gutter = `<svg><use xlink:href="#${blockGutterIcon(info.btype || "p", info.bsubtype || "")}"></use></svg>`;
                const img = info.btype === "p" && info.bmd ? soloImageInfo(info.bmd) : null;
                if (img) {
                    const tip = `思源块:${blockId}`
                        + (img.title ? ` · 标题:${img.title}` : "")
                        + (img.alt ? ` · 提示文本:${img.alt}` : "");
                    // 右键可切「显示标题 / 显示缩放图」:两种模式只出一者,不混排。
                    // 标题模式:用图片标题或提示文字,都没有就用块 id
                    if (blockDisplayMode(blockId) === "text") {
                        return {
                            icon: fileIconHTML(basename(img.src)),
                            name: img.title || img.alt || blockId,
                            sub: "", tip, preview: "",
                        };
                    }
                    // 缩放图模式:只出缩略图,行名留空(用户要求不图文并排)。
                    // 标题/提示文本/块 id 都在悬浮 tip 里;菜单标签走 blockMenuName,不受影响
                    return {
                        icon: fileIconHTML(basename(img.src)),
                        name: "",
                        sub: "", tip,
                        preview: `<span class="syfe-mtree__preview"><img loading="lazy" src="/${encodeURI(img.src)}" alt="${escapeHTML(img.title || img.alt || "")}"></span>`,
                    };
                }
                if (info.btype === "t") {
                    // 右键可切「显示标题 / 显示缩放表格」:两种模式只出一者。
                    // 标题模式:用块命名,没有就用块 id(不用单元格拼接文本);预览渲染失败同样回退
                    const preview = blockDisplayMode(blockId) === "preview" ? tablePreviewHTML(info.bmd || "") : "";
                    const name = preview ? "" : (info.bname || blockId);
                    const tip = `思源块:${blockId}` + (name ? ` · 命名:${name}` : "");
                    return {icon: gutter, name, sub: "", tip, preview};
                }
                return {icon: gutter, name: fallbackName, sub: "", tip: `思源块:${blockId}`, preview: ""};
            };

            // 菜单/挂载标签用的行名称:缩放预览模式行上不显示文字(name=""),但
            // 「挂载…到『』下」等菜单标签需要名称 —— 图片用标题或提示文字,表格用块命名,
            // 都没有(或为空)就用块 id
            const blockMenuName = (blockId: string, fallbackName: string, info: {btype?: string; bmd?: string; bname?: string}): string => {
                if (info.btype === "p") {
                    const img = soloImageInfo(info.bmd || "");
                    if (img) return img.title || img.alt || blockId;
                }
                if (info.btype === "t") return info.bname || blockId;
                return fallbackName || blockId;
            };

            // 块行 HTML:块子行与挂载块根行共用(挂载行多 open/flash 样式与拖拽属性,由调用方拼)
            const blockRowHTML = (parts: ReturnType<typeof blockRowParts>, liClass: string, attrs: string, pad: number, arrow: string, linkBtn: string): string => {
                const text = parts.name || parts.sub
                    ? `<span class="syfe-mtree__text">${parts.name ? `<span class="syfe-mtree__name">${escapeHTML(parts.name)}</span>` : ""}${parts.sub ? `<span class="syfe-mtree__sub">${escapeHTML(parts.sub)}</span>` : ""}</span>`
                    : "";
                return `
                <li class="syfe-mtree__row ${liClass}" ${attrs} style="padding-left:${pad}px"
                    title="${escapeHTML(parts.tip)}">
                    ${arrow}
                    <span class="syfe-mtree__icon">${parts.icon}</span>
                    ${parts.preview}
                    ${text}
                    ${linkBtn}
                </li>`;
            };

            // 表格预览的等比缩放:单元格 nowrap 保持文档内列宽比例,量自然宽度后整体 zoom。
            // 渲染后调一次;面板宽度变化(拖 dock 分隔线)时由 ResizeObserver 重跑 ——
            // 重跑必须先清掉上一轮的 zoom 再量,否则量到的是缩放后的宽度,
            // 表格永远停在窄面板时代的缩放比上(不会跟着面板变大)。宽度为 0(隐藏中)跳过。
            const fitBlockPreviews = (): void => {
                listEl.querySelectorAll<HTMLElement>(".syfe-mtree__preview--fit").forEach(box => {
                    const inner = box.firstElementChild as HTMLElement | null;
                    if (!inner) return;
                    const cw = box.clientWidth;
                    if (cw <= 0) return;
                    inner.style.zoom = "";
                    const sw = inner.scrollWidth;
                    if (sw > cw) inner.style.zoom = String(cw / sw);
                });
            };

            // 面板宽度变化(拖 dock 分隔线、折叠侧栏等)时重算表格缩放:rAF 合帧防拖动时狂算。
            // 图片缩略图的跟随放大由 CSS 容器查询(cqw,见 index.scss)自动完成,无需 JS。
            self._previewRO = new ResizeObserver(() => {
                if (!self._listEl) return; // 已销毁
                requestAnimationFrame(fitBlockPreviews);
            });
            self._previewRO.observe(listEl);

            // ===== 按类型浏览(只读平铺视图;真实文件路径,点击/右键/反链全部复用)=====
            const TYPE_CATEGORIES: {key: string; label: string; icon: string; match: (ext: string) => boolean}[] = [
                {key: "markdown", label: "Markdown", icon: "iconMarkdown", match: (e) => e === ".md" || e === ".markdown"},
                {key: "office", label: "文档", icon: "iconFile", match: (e) => [".doc", ".docx", ".xls", ".xlsx", ".ppt", ".pptx", ".odt", ".ods", ".odp"].includes(e)},
                {key: "pdf", label: "PDF", icon: "iconFile", match: (e) => e === ".pdf"},
                {key: "image", label: "图片", icon: "iconImage", match: (e) => IMAGE_EXTENSIONS.has(e)},
                {key: "video", label: "视频", icon: "iconVideo", match: (e) => getMediaKind("x" + e) === "video"},
                {key: "audio", label: "音频", icon: "iconRecord", match: (e) => getMediaKind("x" + e) === "audio"},
                {key: "code", label: "代码", icon: "iconCode", match: (e) => [".js", ".ts", ".jsx", ".tsx", ".py", ".java", ".c", ".h", ".cpp", ".hpp", ".cs", ".go", ".rs", ".rb", ".php", ".swift", ".kt", ".sql", ".sh", ".bat", ".ps1", ".html", ".htm", ".css", ".scss", ".less", ".xml", ".json", ".json5", ".yaml", ".yml", ".toml", ".vue", ".svelte", ".gql", ".graphql"].includes(e)},
                {key: "text", label: "文本", icon: "iconFile", match: (e) => [".txt", ".log", ".csv", ".tsv", ".ini", ".conf", ".cfg", ".env"].includes(e)},
            ];

            const collectTypeFiles = async (force = false): Promise<{path: string; name: string; size: number; updated: string}[]> => {
                if (!force && typeFilesCache && Date.now() - typeFilesCache.ts < 60_000) return typeFilesCache.files;
                const files: {path: string; name: string; size: number; updated: string}[] = [];
                const roots = getRoots().filter((r) => r.kind === "file" && r.isDir && r.path);
                for (const r of roots) {
                    // 每根配额与双链扫描一致(超大挂载不至于把收集拖死)
                    await walkFiles(r.path!, files, {maxFiles: 5000, maxDirs: 8000}, isDataRootPath(r.path!));
                }
                typeFilesCache = {ts: Date.now(), files};
                return files;
            };

            const renderTypeView = async () => {
                const LINK_BTN = linkBtnHTML();
                if (!self._listEl || typeViewLoading) return;
                typeViewLoading = true;
                refreshSyncBadges();
                listEl.innerHTML = `<li class="syfe-mtree__row syfe-mtree__row--loading">收集文件中…</li>`;
                try {
                    const files = await collectTypeFiles();
                    const groups = TYPE_CATEGORIES.map((cat) => ({cat, files: [] as {path: string; name: string; size: number; updated: string}[]}));
                    const other = {key: "other", label: "其他", icon: "iconFile", files: [] as {path: string; name: string; size: number; updated: string}[]};
                    for (const f of files) {
                        if (!f.name) continue;
                        const ext = extname(f.name);
                        const g = groups.find((x) => x.cat.match(ext));
                        (g ? g.files : other.files).push(f);
                    }
                    const visible = typeSel.size ? groups.filter((g) => typeSel.has(g.cat.key)) : groups;
                    const showOther = typeSel.size === 0 || typeSel.has("other");
                    const rows: Row[] = [];
                    let html = `<li class="syfe-mtree__typebar"><span class="syfe-mtree__typebar-label">类型:</span>` +
                        TYPE_CATEGORIES.map((c) => `<span class="syfe-mtree__typechip${typeSel.size === 0 || typeSel.has(c.key) ? " is-on" : ""}" data-type="${c.key}">${c.label}</span>`).join("") +
                        `<span class="syfe-mtree__typechip${typeSel.has("other") ? " is-on" : ""}" data-type="other">其他</span></li>`;
                    let idx = 0;
                    const fileRow = (f: {path: string; name: string}) => {
                        const i = idx++;
                        rows.push({kind: "file", path: f.path, name: f.name, isDir: false, depth: 0, expanded: false});
                        return `<li class="syfe-mtree__row" data-idx="${i}" style="padding-left:20px" title="${escapeHTML(f.path)}"><span class="syfe-mtree__icon">${fileIconHTML(f.name)}</span><span class="syfe-mtree__text"><span class="syfe-mtree__name">${escapeHTML(f.name)}</span></span>${LINK_BTN}${syncDotsFor(f.path)}</li>`;
                    };
                    for (const g of visible) {
                        if (g.files.length === 0) continue;
                        html += `<li class="syfe-mtree__typehead"><svg><use xlink:href="#${g.cat.icon}"></use></svg><span>${escapeHTML(g.cat.label)}</span><span class="syfe-mtree__typecount">${g.files.length}</span></li>`;
                        html += g.files.map(fileRow).join("");
                    }
                    if (showOther && other.files.length > 0) {
                        html += `<li class="syfe-mtree__typehead"><svg><use xlink:href="#iconFile"></use></svg><span>其他</span><span class="syfe-mtree__typecount">${other.files.length}</span></li>`;
                        html += other.files.map(fileRow).join("");
                    }
                    self._rows = rows;
                    listEl.innerHTML = html;
                } catch (e) {
                    const err = e as Error;
                    console.error("[syfe-typeview] render failed:", err?.stack || err?.message || e);
                    listEl.innerHTML = `<li class="syfe-mtree__row syfe-mtree__row--loading">类型收集失败: ${escapeHTML(String(err?.stack || err?.message || e))}</li>`;
                } finally {
                    typeViewLoading = false;
                }
            };

            const render = () => {
                const LINK_BTN = linkBtnHTML();
                const MORE_BTN = moreBtnHTML();
                if (!self._listEl) return; // 已销毁
                refreshSyncBadges();
                const focusBar = focusBarHTML();
                if (typeViewOn) {
                    void renderTypeView();
                    return;
                }
                const roots = getRoots();
                if (roots.length === 0) {
                    self._rows = [];
                    const placeholder = treeUiCfg().placeholder;
                    listEl.innerHTML = `<li class="syfe-mtree__empty">${placeholder ? escapeHTML(placeholder).replace(/\n/g, "<br>") : mountTreeEmptyHint()}</li>`;
                    return;
                }
                const rows = buildRows();
                // 标签筛选只作用于手动挂载的行;关系树是只读视图,始终显示
                const filtering = filterOn && (tagSel.length > 0 || tagAny);
                const manualRows = filtering ? applyTagFilter(rows) : rows;
                const shown = filtering
                    ? manualRows.filter((r) => r.kind === "auto" || r.kind === "loading" || r.depth === 0)
                    : manualRows;
                self._rows = shown;
                renderChips();
                const curFile = currentFilePath(); // 焦点页签打开的本地文件(file 行高亮用)
                listEl.innerHTML = focusBar + shown.map((r, i) => {
                    const pad = 6 + r.depth * 14;
                    if (r.kind === "loading") {
                        return `<li class="syfe-mtree__row syfe-mtree__row--loading" style="padding-left:${pad + 14}px">加载中…</li>`;
                    }
                    // 自动挂载行(引用子层级):与挂载行同款渲染,拖拽模式下可拖
                    if (r.kind === "auto") {
                        // 图标与思源文档树一致:自定义 icon 优先,否则按**真实子文档数**选
                        // folder/file。不能按"有没有引用者"选 —— 那是引用关系的父子,
                        // 与文档自身是否含子文档无关,会导致同一文档两处图标不一样。
                        const docIcon = docTreeIconHTML(cachedDocIcon(r.docId) || "", (r.subFileCount ?? 0) > 0 ? "folder" : "file");
                        const flashing = relationLocateFlash === r.docId ? " syfe-mtree__row--flash" : "";
                        const cur = currentDocRootId() === r.docId ? " syfe-mtree__row--current" : "";
                        const isPropRow = !!r.prop;
                        const propTip = isPropRow ? "\n属性挂载" : "";
                        return `
                        <li class="syfe-mtree__row syfe-mtree__row--auto${isPropRow ? " syfe-mtree__row--prop" : ""}${r.expanded ? " syfe-mtree__row--open" : ""}${flashing}${cur}"
                            data-idx="${i}" data-rel-doc="${escapeHTML(r.docId)}" data-auto-parent="${escapeHTML(r.parentDocId)}"${isPropRow ? ` data-prop-mount="1"` : ""}
                            draggable="${dragMode ? "true" : "false"}"
                            style="padding-left:${pad}px"
                            title="${escapeHTML(r.name)}&#10;ID: ${escapeHTML(r.docId)}${r.hpath ? "\n" + escapeHTML(r.hpath) : ""}${propTip}">
                            ${toggleArrow(r.expanded, r.hasChildren)}
                            <span class="syfe-mtree__icon">${docIcon}</span>
                            <span class="syfe-mtree__text">
                                <span class="syfe-mtree__name">${escapeHTML(r.name)}</span>${isPropRow ? `<span class="syfe-mtree__propbadge">属性</span>` : ""}
                            </span>
                            ${LINK_BTN}
                        </li>`;
                    }
                    if (r.kind === "empty") {
                        return `<li class="syfe-mtree__row syfe-mtree__row--loading" style="padding-left:${pad + 14}px">(空)</li>`;
                    }
                    // 空节点(空文件夹 / 无子文档 / 无子块)不显示折叠箭头
                    const hasKids = rowHasKids(r);
                    const arrow = toggleArrow(r.expanded, hasKids);
                    // 挂载的思源块根行:块元数据(类型/markdown/命名)后台补齐后,与块子行同款渲染
                    // (块标图标/预览/命名标题);未取到前先落到下面的通用挂载行(iconEdit),到位后重绘替换
                    if (r.kind === "mount" && r.item.kind === "block") {
                        const meta = self._blockMeta?.get(r.item.targetId || "");
                        if (meta) {
                            return blockRowHTML(
                                blockRowParts(r.item.targetId || "", r.item.name || "", {
                                    btype: meta.type, bsubtype: meta.subtype, bmd: meta.markdown, bname: meta.name,
                                }),
                                `syfe-mtree__row--mount${r.expanded ? " syfe-mtree__row--open" : ""}${mountLocateFlashUid === r.uid ? " syfe-mtree__row--flash" : ""}`,
                                `data-idx="${i}" data-mount-uid="${escapeHTML(r.uid)}" draggable="${dragMode ? "true" : "false"}"`,
                                pad, arrow, LINK_BTN);
                        }
                    }
                    if (r.kind === "mount") {
                        const it = r.item;
                        const name = it.name || (it.path ? basename(it.path) : it.targetId || "");
                        const merged = it.kind === "file" && Array.isArray(it.merge) && it.merge.length >= 2;
                        // 合并挂载不显示 merge://uid,直接说清有几个源;悬停看完整源清单。
                        // 思源文档/笔记本挂载显示其在思源里的 hpath(如 /笔记/子文档),
                        // 查不到时退回 sydoc:// 虚拟路径;文件/文件夹沿用父目录提示。
                        const sub = merged
                            ? `合并 ${it.merge!.length} 个源`
                            : it.kind === "file"
                                ? mountPathHint(it.path || "")
                                : (it.kind === "doc" || it.kind === "notebook")
                                    ? (it.targetId ? (mountDocPathCache.get(it.targetId) || mountDocPathFallback(it)) : "")
                                    : "";
                        // 图标与思源文档树一致:文档/笔记本显示其自定义图标(emoji),
                        // 未设置时用与思源相同的默认图标(子文档数>0 用"文件夹"形态,否则"文档"形态)
                        let icon: string;
                        if (it.kind === "file") {
                            const actSpec = isActionPath(it.path || "") ? actionSpecOf(it.path || "") : null;
                            if (actSpec) {
                                icon = actSpec.type === "shell"
                                    ? `<svg><use xlink:href="#iconTerminal"></use></svg>`
                                    : `<svg><use xlink:href="#iconCode"></use></svg>`;
                            } else if (isWeblinkPath(it.path || "") || isBmarksPath(it.path || "")) {
                                icon = `<svg><use xlink:href="#iconLink"></use></svg>`;
                            } else {
                                icon = it.isDir ? folderIconHTML(name, r.expanded) : fileIconHTML(name);
                            }
                        } else if (it.kind === "block") {
                            icon = `<svg><use xlink:href="#iconEdit"></use></svg>`;
                        } else if (it.kind === "notebook") {
                            icon = docTreeIconHTML(self._nbIcons!.get(it.targetId!) || "", "notebook");
                        } else {
                            icon = docTreeIconHTML(cachedDocIcon(it.targetId!) || "", r.hasChildren ? "folder" : "file");
                        }
                        const dots = it.kind === "file"
                            ? syncDotsFor(it.path || "", it.isDir === true)
                            : (it.kind === "notebook" && it.targetId ? syncDotsFor("/data/" + it.targetId, true) : "");
                        return `
                        <li class="syfe-mtree__row syfe-mtree__row--mount${r.expanded ? " syfe-mtree__row--open" : ""}${mountLocateFlashUid === r.uid ? " syfe-mtree__row--flash" : ""}"
                            data-idx="${i}" data-mount-uid="${escapeHTML(r.uid)}" draggable="${dragMode ? "true" : "false"}"
                            style="padding-left:${pad}px"
                            title="${escapeHTML(merged ? `合并挂载:${it.merge!.join(" + ")}` : (it.kind === "file" ? (it.path || name) : (sub || it.targetId || name)))}">
                            ${arrow}
                            <span class="syfe-mtree__icon">${icon}</span>
                            <span class="syfe-mtree__text">
                                <span class="syfe-mtree__name">${escapeHTML(name)}</span>
                                ${sub ? `<span class="syfe-mtree__sub">${escapeHTML(sub)}</span>` : ""}
                            </span>
                            ${LINK_BTN}${it.kind === "file" && !it.isDir ? MORE_BTN : ""}${dots}
                        </li>`;
                    }
                    if (r.kind === "file") {
                        const actSpecR = isActionPath(r.path) ? actionSpecOf(r.path) : null;
                        const icon = actSpecR
                            ? (actSpecR.type === "shell" ? `<svg><use xlink:href="#iconTerminal"></use></svg>` : `<svg><use xlink:href="#iconCode"></use></svg>`)
                            : isWeblinkPath(r.path) || isBmarksPath(r.path)
                            ? `<svg><use xlink:href="#iconLink"></use></svg>`
                            : r.isDir ? folderIconHTML(r.name, r.expanded) : fileIconHTML(r.name);
                        // 定位闪烁 + 当前打开文件高亮(与 doc 行的 --flash/--current 同款)
                        const flashing = fileLocateFlashPath && sameFsPath(fileLocateFlashPath, r.path) ? " syfe-mtree__row--flash" : "";
                        const cur = curFile && sameFsPath(curFile, r.path) ? " syfe-mtree__row--current" : "";
                        return `
                        <li class="syfe-mtree__row syfe-mtree__row--file${r.isDir ? " syfe-mtree__row--dir" : ""}${flashing}${cur}"
                            data-idx="${i}" style="padding-left:${pad}px" title="${escapeHTML(r.path)}">
                            ${arrow}
                            <span class="syfe-mtree__icon">${icon}</span>
                            <span class="syfe-mtree__name">${escapeHTML(r.name)}</span>
                            ${LINK_BTN}${r.isDir ? "" : MORE_BTN}${syncDotsFor(r.path, r.isDir)}
                        </li>`;
                    }
                    if (r.kind === "doc") {
                        const docIcon = docTreeIconHTML(r.icon || "", (r.subFileCount ?? 0) > 0 ? "folder" : "file");
                        return `
                        <li class="syfe-mtree__row syfe-mtree__row--doc${relationLocateFlash === r.docId ? " syfe-mtree__row--flash" : ""}" data-idx="${i}" data-doc-path="${escapeHTML(r.docId)}" style="padding-left:${pad}px"
                            title="思源文档:${escapeHTML(r.docId)}">
                            ${arrow}
                            <span class="syfe-mtree__icon">${docIcon}</span>
                            <span class="syfe-mtree__name">${escapeHTML(r.name)}</span>
                            ${LINK_BTN}
                        </li>`;
                    }
                    // 思源块行:图标/名称/预览统一走 blockRowParts(单图/表格有行内预览)
                    return blockRowHTML(blockRowParts(r.blockId, r.name, r), "syfe-mtree__row--block", `data-idx="${i}"`, pad, arrow, LINK_BTN);
                }).join("");
                fitBlockPreviews();

                // 后台预取当前可见行的子项,用于把空节点的折叠箭头去掉(取完统一重绘一次)
                const pending: {key: string; loader: () => Promise<DirEntry[] | BlockNode[]>}[] = [];
                for (const r of shown) {
                    if (r.kind === "loading" || r.kind === "empty") continue;
                    const src = rowChildSource(r);
                    if (src) pending.push(src);
                }
                prefetch(pending);

                // 思源文档/笔记本的自定义图标:先按缓存画,后台补齐后重绘一次
                // (ensureDocIcons 内部去重;挂载节点图标要查块属性,子文档图标已随 listDocsByPath 带回)
                const mountDocs = shown.filter((r): r is Extract<Row, {kind: "mount"}> =>
                    r.kind === "mount" && r.item.kind === "doc").map(r => r.item.targetId!);
                // 自动挂载行同理:自定义图标要先按缓存画,后台补齐后重绘,
                // 否则首屏拿不到 icon 会与原生文档树显示不一致
                const autoDocs = shown.filter((r): r is Extract<Row, {kind: "auto"}> =>
                    r.kind === "auto").map(r => r.docId);
                ensureDocIcons(mountDocs.concat(autoDocs), () => render());
                // 思源文档/笔记本挂载行的路径副标题:先按缓存画,后台查 hpath 后重绘一次
                const mountPathIds = shown.filter((r): r is Extract<Row, {kind: "mount"}> =>
                    r.kind === "mount" && (r.item.kind === "doc" || r.item.kind === "notebook"))
                    .map(r => r.item.targetId || "")
                    .filter(id => id);
                ensureMountDocPaths(mountPathIds, () => render());
                const nbIds = Array.from(new Set(shown.filter((r): r is Extract<Row, {kind: "mount"}> =>
                    r.kind === "mount" && r.item.kind === "notebook").map(r => r.item.targetId!)))
                    .filter(id => !self._nbIcons!.has(id));
                if (nbIds.length > 0) {
                    void (async () => {
                        for (const id of nbIds) {
                            if (!self._nbIcons!.has(id)) self._nbIcons!.set(id, await getNotebookIcon(id));
                        }
                        render();
                    })();
                }

                // 挂载的思源块根行:每次重绘都现查块元数据(类型/子类型/markdown/命名)并与缓存比对,
                // 块在文档里被转换类型(如标题转文档)/改名后,树上跟着按新类型展示 —— 只要块 id 没变。
                // 比对无变化不重绘(避免渲染循环);查询失败保留旧缓存;查不到视为块已删除(占位,
                // 行回退到挂载时的名称与通用图标)。
                const blkIds = Array.from(new Set(shown
                    .filter((r): r is Extract<Row, {kind: "mount"}> => r.kind === "mount" && r.item.kind === "block")
                    .map(r => r.item.targetId || "")
                    .filter(id => id)));
                if (blkIds.length > 0) {
                    void (async () => {
                        let changed = false;
                        for (let i = 0; i < blkIds.length; i += 50) {
                            const chunkIds = blkIds.slice(i, i + 50);
                            const chunk = chunkIds.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
                            const fresh = new Map<string, {type: string; subtype: string; markdown: string; name: string}>();
                            try {
                                const rs = await querySQL(`SELECT id, type, subtype, markdown, name FROM blocks WHERE id IN (${chunk})`);
                                for (const b of (Array.isArray(rs) ? rs : [])) {
                                    if (b && b.id) {
                                        fresh.set(String(b.id), {
                                            type: String(b.type || "p"),
                                            subtype: String(b.subtype || ""),
                                            markdown: String(b.markdown == null ? "" : b.markdown),
                                            name: String(b.name == null ? "" : b.name),
                                        });
                                    }
                                }
                                for (const id of chunkIds) {
                                    const next = fresh.get(id) || {type: "", subtype: "", markdown: "", name: ""};
                                    const prev = self._blockMeta!.get(id);
                                    if (prev && prev.type === next.type && prev.subtype === next.subtype
                                        && prev.markdown === next.markdown && prev.name === next.name) {
                                        continue;
                                    }
                                    if (prev && prev.type !== next.type) {
                                        // 类型变了(如标题转文档):该块的子块列表按新结构重取
                                        self._cache!.delete("b:" + id);
                                    }
                                    self._blockMeta!.set(id, next);
                                    changed = true;
                                }
                            } catch {
                                // 查询失败:保留旧缓存,下次重绘再试
                            }
                        }
                        if (changed) render();
                    })();
                }
            };
            render();

            const rowOf = (el: HTMLElement | null): Row | null => {
                if (!el) return null;
                const idx = Number(el.dataset.idx);
                return Number.isFinite(idx) ? (self._rows![idx] || null) : null;
            };

            // 右键行的**显示父链**(含点击行自身,链首=顶层挂载行):行列表是扁平数组,
            // 父链按 depth 回溯——从点击行向上,每遇到更浅 depth 的最近一行就是该层祖先。
            // 虚拟行不是挂载项(没有 uid),"挂到右键的文件夹里"必须沿这条链逐级落位,
            // 见 ensureFileMountItemInChain;链首不是挂载行(关系树视图等)返回空链。
            const chainOfRow = (el: HTMLElement | null): MountChainStep[] => {
                if (!el) return [];
                const idx = Number(el.dataset.idx);
                const rows = self._rows || [];
                const row = Number.isFinite(idx) ? rows[idx] : null;
                if (!row) return [];
                const chain: Row[] = [row];
                let depth = row.depth;
                for (let i = idx - 1; i >= 0 && depth > 0; i--) {
                    const r = rows[i];
                    if (!r || r.depth >= depth) continue;
                    chain.unshift(r);
                    depth = r.depth;
                    if (depth === 0) break;
                }
                const top = chain[0];
                if (top.kind !== "mount") return [];
                // 父链理论上只含 mount/file;其余行(doc/empty/loading…)直接跳过,
                // 避免在非 file 变体上取 path/name/isDir(原来会产出 undefined 字段)
                return chain.flatMap<MountChainStep>(r => r.kind === "mount"
                    ? [{kind: "mount" as const, uid: r.uid, name: r.item.name}]
                    : r.kind === "file"
                        ? [{kind: "file" as const, path: r.path, name: r.name, isDir: r.isDir}]
                        : []);
            };

            // .url/.sylink 快捷方式(右键「新建思源文档链接」生成):单击/单指点按直接打开
            // 它指向的思源文档,而不是把链接文件的 INI 文本当普通文件打开。
            // 内容里没有 siyuan://blocks/<id> 也没有 docId= 的仍按普通文件处理。
            const SIYUAN_URL_ID_RE = /siyuan:\/\/blocks\/([0-9a-zA-Z-]+)/i;
            const SYFE_DOC_ID_RE = /^docId\s*=\s*([0-9a-zA-Z-]+)/im;
            const openUrlShortcutFile = async (path: string): Promise<void> => {
                let text = "";
                try {
                    text = await readTextFile(path);
                } catch {
                    openFileTab(plugin as any, path);
                    return;
                }
                const src = text || "";
                const id = SIYUAN_URL_ID_RE.exec(src)?.[1] || SYFE_DOC_ID_RE.exec(src)?.[1] || "";
                if (!id) {
                    openFileTab(plugin as any, path);
                    return;
                }
                void openSiyuanDoc(id, plugin.app);
            };

            // 打开挂载项(文件→编辑器;笔记本→打开其中第一篇文档;文档/块→思源协议定位)
            // 必须传 plugin.app:openTab 在应用内直接打开;不传会走 siyuan:// 系统协议,
            // 协议未注册/唤起失败时静默失败(什么都不打开)。
            const openMount = (item: MountItem) => {
                if (item.kind === "file" && item.path) {
                    if (/\.(url|sylink|syfe)$/i.test(item.path)) void openUrlShortcutFile(item.path);
                    else openFileTab(plugin as any, item.path);
                } else if (item.kind === "notebook" && item.targetId) {
                    // 笔记本 id 用 openSiyuanDoc(openTab/协议)打不开,走打开其中第一篇文档
                    void openSiyuanNotebook(item.targetId, plugin.app);
                } else if (item.targetId) {
                    openSiyuanDoc(item.targetId, plugin.app);
                }
            };

            // 切换展开;同时保证子项已加载(load 内部对已缓存的键会直接返回),
            // 这样"已展开但预取被跳过(超过 MAX_PREFETCH)"的节点再点一次也能补上数据。
            // expandKey:挂载行传专属展开键(m*:<uid>),缓存仍记在 key 下;普通行两者同键。
            const toggle = (key: string, loader: (() => Promise<DirEntry[] | BlockNode[]>) | null, expandKey?: string) => {
                const ek = expandKey || key;
                if (self._expanded!.has(ek)) {
                    self._expanded!.delete(ek);
                } else {
                    self._expanded!.add(ek);
                }
                if (loader) void load(key, loader);
                render();
            };

            // 展开/收起某一行(首次展开时懒加载自动子项)
            const toggleRow = (row: Row): void => {
                if (row.kind === "mount") {
                    // 展开键(mountExpandKeyOf)与缓存键(autoKeyOf)解耦,见各自注释
                    toggle(autoKeyOf(row.item), autoLoader(row.item), mountExpandKeyOf(row.item));
                } else if (row.kind === "file" && row.isDir) {
                    toggle("f:" + row.path, () => readDir(row.path));
                } else if (row.kind === "doc") {
                    const vPath = "sydoc://" + row.docId;
                    toggle("d:" + vPath, () => virtualListDir(vPath));
                } else if (row.kind === "block") {
                    toggle("b:" + row.blockId, () => listChildBlocks(row.blockId));
                } else if (row.kind === "auto") {
                    // 自动挂载行:箭头展开/收起引用子层级(状态按 docId 共享)
                    toggleRelationNode(row.docId);
                }
            };

            // 点击:行首箭头 → 只展开/收起;名称区 → 文件夹展开,文件/文档/笔记本/块打开
            // 关系树的工具动作(工具栏按钮与行内按钮共用)
            const runRelationAction = (action: string) => {
                // 顶栏按钮始终显示;引用关系树关闭时给提示而不是静默无反应
                if (!relationEnabled()) {
                    showMessage("引用关系树未开启,可在设置 → 引用关系中打开", 3500, "info");
                    return;
                }
                if (action === "refresh") {
                    ensureRelationTree(true);
                } else if (action === "collapse-all") {
                    relExpanded = new Set();
                    void persistRelationConfig({
                        collapsed: flattenRelationForest(relationRoots).filter((n) => n.children.length > 0).map((n) => n.docId),
                    });
                } else if (action === "expand-all") {
                    relExpanded = new Set(flattenRelationForest(relationRoots).filter((n) => n.children.length > 0).map((n) => n.docId));
                    void persistRelationConfig({collapsed: []});
                } else if (action === "locate") {
                    locateCurrentDoc();
                    return;
                } else if (action === "focus") {
                    const cur = currentDocRootId();
                    if (!cur) {
                        showMessage("请先打开一个文档", 2500, "info");
                        return;
                    }
                    if (!findRelationNode(relationRoots, cur)) {
                        showMessage("当前文档不在引用关系树里(它的首块没有引用关系)", 3000, "info");
                        return;
                    }
                    relationFocusId = relationFocusId === cur ? null : cur;
                    if (relationFocusId) {
                        for (const id of pathToNode(relationRoots, cur)) relExpanded.add(id);
                    }
                }
                render();
            };

            // 行末「查看引用」链接图标:按行类型构造数据加载,弹出双链对话框
            const openBacklinkDialogForRow = (row: Row): void => {
                if (row.kind === "loading" || row.kind === "empty") return;
                let title = "";
                let subtitle = "";
                let load: () => Promise<BacklinkItem[]>;
                let loadOut: (() => Promise<BacklinkItem[]>) | undefined;
                if (row.kind === "mount") {
                    const it = row.item;
                    title = it.name || (it.path ? basename(it.path) : it.targetId || "");
                    if (it.kind === "file" && it.path) {
                        subtitle = it.path;
                        load = it.isDir
                            ? () => findDirBacklinks(it.path!)
                            : () => findBacklinks(it.path!);
                        // 真实文件才查出链(出链 = 该文件内容里的链接指向)
                        if (!it.isDir) loadOut = () => findOutlinks(it.path!);
                    } else if (it.kind === "notebook" && it.targetId) {
                        subtitle = `笔记本 ${it.targetId}`;
                        load = () => findSiyuanRefBacklinks(it.targetId!, it.targetId);
                    } else {
                        subtitle = it.targetId || "";
                        load = () => findSiyuanRefBacklinks(it.targetId!);
                    }
                } else if (row.kind === "file") {
                    title = row.name;
                    subtitle = row.path;
                    load = row.isDir
                        ? () => findDirBacklinks(row.path)
                        : () => findBacklinks(row.path);
                    if (!row.isDir) loadOut = () => findOutlinks(row.path);
                } else if (row.kind === "doc" || row.kind === "auto") {
                    title = row.name;
                    subtitle = `思源文档 ${row.docId}`;
                    // 思源原生反链 + 文件里的外部引用(siyuan://blocks)合并展示
                    const docId = row.docId;
                    load = async () => {
                        const [native, fromFiles] = await Promise.all([
                            findSiyuanRefBacklinks(docId),
                            findFileBlockRefs(docId, true),
                        ]);
                        return [...native, ...fromFiles];
                    };
                } else {
                    title = row.name;
                    subtitle = `思源块 ${row.blockId}`;
                    const blockId = row.blockId;
                    load = async () => {
                        const [native, fromFiles] = await Promise.all([
                            findSiyuanRefBacklinks(blockId),
                            findFileBlockRefs(blockId, false),
                        ]);
                        return [...native, ...fromFiles];
                    };
                }
                showBacklinkDialog(plugin as any, {
                    title: `引用 — ${title}`,
                    subtitle,
                    load,
                    loadOut,
                });
            };

            // 后台打开:记下当前焦点页签,新页签一旦抢到焦点就点回旧页签。
            // 不轮询新页签的创建过程,只观察 .item--focus 的变化,openTab 失败时不会误点。
            const captureActiveHead = (): HTMLElement | null => {
                if (!isModClickBackground()) return null;
                const activeWnd = document.querySelector(".layout__wnd--active");
                return (activeWnd?.querySelector(".layout-tab-bar .item--focus")
                    || document.querySelector(".layout-tab-bar .item--focus")) as HTMLElement | null;
            };
            const restoreActiveHead = (prev: HTMLElement | null): void => {
                if (!prev) return;
                const prevWnd = prev.closest('[data-type="wnd"]') as HTMLElement | null;
                const started = Date.now();
                const tick = () => {
                    if (!prev.isConnected) return;
                    const activeWnd = document.querySelector(".layout__wnd--active") as HTMLElement | null;
                    if (activeWnd && prevWnd && activeWnd !== prevWnd) {
                        prev.click();
                        return;
                    }
                    if (activeWnd && activeWnd === prevWnd) {
                        const focus = activeWnd.querySelector(".layout-tab-bar .item--focus") as HTMLElement | null;
                        if (focus && focus !== prev) {
                            prev.click();
                            return;
                        }
                    }
                    if (Date.now() - started < 2500) window.setTimeout(tick, 80);
                };
                window.setTimeout(tick, 80);
            };
            const openWithModBehavior = (path: string, behavior: string, preview: boolean): void => {
                if (behavior === "splitRight") {
                    openFileTab(plugin as any, path, {position: "right"});
                    return;
                }
                if (behavior === "currentTab") {
                    openFileTab(plugin as any, path, {forceSameTab: true, preview});
                    return;
                }
                if (behavior === "opposite") {
                    withNewTabTabGroupPlacementOverride("opposite", () => {
                        openFileTab(plugin as any, path, {forceNewTab: true, preview});
                    });
                    return;
                }
                if (behavior === "noPreview") {
                    openFileTab(plugin as any, path, {forceNewTab: true, preview: false});
                    return;
                }
                if (behavior === "placeAfterActive") {
                    withNewTabPlacementOverride("afterCurrent", () => {
                        openFileTab(plugin as any, path, {forceNewTab: true, preview});
                    });
                    return;
                }
                if (behavior === "placeAtEnd") {
                    withNewTabPlacementOverride("end", () => {
                        openFileTab(plugin as any, path, {forceNewTab: true, preview});
                    });
                    return;
                }
                if (behavior === "placeAtBeginning") {
                    withNewTabPlacementOverride("start", () => {
                        openFileTab(plugin as any, path, {forceNewTab: true, preview});
                    });
                    return;
                }
                openFileTab(plugin as any, path, {forceNewTab: true, preview});
            };
            const clickHandler = (e: MouseEvent) => {
                // 聚焦条「退出聚焦」
                if ((e.target as HTMLElement).closest("[data-focus-exit]")) {
                    focusTarget = null;
                    render();
                    return;
                }
                // 类型浏览的模式内 chip:切换显示的类型分组
                const typeChip = (e.target as HTMLElement).closest(".syfe-mtree__typechip") as HTMLElement | null;
                if (typeChip) {
                    const key = typeChip.dataset.type || "";
                    if (typeSel.has(key)) typeSel.delete(key);
                    else typeSel.add(key);
                    void renderTypeView();
                    return;
                }
                // 行末「更多」(移动端):用与右键完全相同的菜单,不让手机用户去长按猜
                const moreBtn = (e.target as HTMLElement).closest("[data-morebtn]") as HTMLElement | null;
                if (moreBtn) {
                    const rowEl = moreBtn.closest(".syfe-mtree__row") as HTMLElement | null;
                    if (rowEl) {
                        const rect = moreBtn.getBoundingClientRect();
                        // 等这一轮 click 冒泡结束再开菜单:否则菜单刚挂上就被
                        // Menu 的「点空白关闭」监听当同一次点击关掉
                        window.setTimeout(() => rowEl.dispatchEvent(new MouseEvent("contextmenu", {
                            bubbles: true,
                            cancelable: true,
                            clientX: Math.round(rect.left),
                            clientY: Math.round(rect.bottom),
                        })), 0);
                    }
                    return;
                }
                // 行末「查看引用」链接图标:弹反链对话框,不触发行自身的打开行为
                const linkBtn = (e.target as HTMLElement).closest("[data-linkbtn]") as HTMLElement | null;
                if (linkBtn) {
                    const row = rowOf(linkBtn.closest(".syfe-mtree__row") as HTMLElement | null);
                    if (row) openBacklinkDialogForRow(row);
                    return;
                }
                // 行首箭头:无论哪一行,箭头都只负责展开/收起
                const arrowEl = (e.target as HTMLElement).closest("[data-arrow]") as HTMLElement | null;
                if (arrowEl) {
                    const arrowRow = rowOf(arrowEl.closest(".syfe-mtree__row") as HTMLElement | null);
                    if (arrowRow) toggleRow(arrowRow);
                    return;
                }
                const el = (e.target as HTMLElement).closest(".syfe-mtree__row") as HTMLElement | null;
                const row = rowOf(el);
                if (!row) return;
                if (row.kind === "mount") {
                    // 只有文件夹挂载才是"目录行为";文档/笔记本/块单击直接打开
                    if (row.item.kind === "file" && row.item.isDir) {
                        currentDir = row.item.path!;
                        toggleRow(row);
                    } else {
                        openMount(row.item);
                    }
                    return;
                }
                if (row.kind === "file") {
                    if (row.isDir) {
                        currentDir = row.path;   // 记住最近点击的目录,供工具栏新建/搜索使用
                        toggleRow(row);
                    } else {
                        // 预览页签:单击先预览,双击交给 dblclick 转常驻
                        if (e.detail > 1) return;
                        // .url/.sylink 快捷方式:单击(移动端单指点按同一条路径)直达思源文档
                        if (/\.(url|sylink|syfe)$/i.test(row.path)) {
                            void openUrlShortcutFile(row.path);
                            return;
                        }
                        const mod = e.ctrlKey || e.metaKey;
                        if (mod) {
                            const behavior = getModClickBehavior();
                            if (behavior !== "default") {
                                const prevHead = captureActiveHead();
                                openWithModBehavior(row.path, behavior, isPreviewTabs());
                                restoreActiveHead(prevHead);
                                return;
                            }
                        }
                        openFileTab(plugin as any, row.path, {preview: isPreviewTabs()});
                    }
                    return;
                }
                if (row.kind === "doc") {
                    if (treeUiCfg().clickBehavior === "toggle" && rowHasKids(row)) {
                        toggleRow(row);
                        return;
                    }
                    openSiyuanDoc(row.docId, plugin.app);
                    return;
                }
                // 自动挂载行:点名称打开文档(箭头由上面统一分支处理展开/收起)
                if (row.kind === "auto") {
                    if (treeUiCfg().clickBehavior === "toggle" && row.hasChildren) {
                        toggleRelationNode(row.docId);
                        return;
                    }
                    openSiyuanDoc(row.docId, plugin.app);
                    return;
                }
                if (row.kind === "block") {
                    openSiyuanDoc(row.blockId, plugin.app);
                    return;
                }
            };
            self._clickHandler = clickHandler;
            scrollEl.addEventListener("click", clickHandler);
            // 双击文件行:把单击开出的预览页签转为常驻;若首次 openTab 还没
            // 返回,requestPermanentPreview 会在页签建好后立刻转常驻。
            const dblClickHandler = (e: MouseEvent) => {
                const row = rowOf((e.target as HTMLElement).closest(".syfe-mtree__row") as HTMLElement | null);
                // 单击行为=折叠/展开时,文档/引用关系行双击打开
                if (row && treeUiCfg().clickBehavior === "toggle") {
                    if (row.kind === "auto" || row.kind === "doc") {
                        openSiyuanDoc(row.docId, plugin.app);
                        return;
                    }
                    if (row.kind === "block") {
                        openSiyuanDoc(row.blockId, plugin.app);
                        return;
                    }
                    if (row.kind === "mount" && (row.item.kind === "doc" || row.item.kind === "notebook" || row.item.kind === "block")) {
                        openMount(row.item);
                        return;
                    }
                }
                if (!row || row.kind !== "file" || row.isDir) return;
                // .url/.sylink 已在单击时直接打开目标文档,双击不再开一个文本页签
                if (/\.(url|sylink|syfe)$/i.test(row.path)) return;
                requestPermanentPreview(row.path);
                openFileTab(plugin as any, row.path);
            };
            self._dblClickHandler = dblClickHandler;
            scrollEl.addEventListener("dblclick", dblClickHandler);

            // 悬停预览:悬停 .45s 后浮出插件自绘的统一卡片(标题 + 路径/ID + 正文摘要)
            // 行本身只显示这一张卡片,TreeTooltip 对行让位,避免同一行同时冒出两个框
            const previewCard = document.createElement("div");
            previewCard.className = "syfe-mtree-preview";
            previewCard.setAttribute("role", "tooltip");
            document.body.appendChild(previewCard);
            const previewCache = new Map<string, string>();
            let previewTimer: number | undefined;
            let previewRowEl: HTMLElement | null = null;
            let previewSeq = 0;
            const hidePreview = () => {
                if (previewTimer) { window.clearTimeout(previewTimer); previewTimer = undefined; }
                previewSeq++;
                previewCard.classList.remove("is-open", "is-loading", "is-left");
                previewRowEl = null;
            };
            const previewSubtitle = (rowEl: HTMLElement, title: string): string => {
                // TreeTooltip 捕获阶段会把行 title 暂存到 data-syfe-tip,两处都读
                const raw = (rowEl.getAttribute("title") || rowEl.getAttribute("data-syfe-tip") || "").replace(/\r\n/g, "\n").trim();
                if (!raw) return "";
                const lines = raw.split("\n").map(s => s.trim()).filter(Boolean);
                if (!lines.length) return "";
                if (lines[0] === title.trim()) lines.shift();
                return lines.join(" · ").trim();
            };
            const positionPreview = (rowEl: HTMLElement) => {
                const rect = rowEl.getBoundingClientRect();
                const cardW = previewCard.offsetWidth || 328;
                const cardH = previewCard.offsetHeight || 120;
                const gap = 10;
                const viewport = 8;
                let side: "right" | "left" = "right";
                let left = rect.right + gap;
                if (left + cardW > window.innerWidth - viewport) {
                    left = rect.left - cardW - gap;
                    side = "left";
                }
                if (left < viewport) left = viewport;
                if (left + cardW > window.innerWidth - viewport) {
                    left = Math.max(viewport, window.innerWidth - cardW - viewport);
                }
                const centerY = rect.top + rect.height / 2;
                const top = Math.max(viewport, Math.min(centerY - cardH / 2, window.innerHeight - cardH - viewport));
                previewCard.style.left = `${Math.round(left)}px`;
                previewCard.style.top = `${Math.round(top)}px`;
                previewCard.classList.toggle("is-left", side === "left");
                const arrowY = Math.max(18, Math.min(cardH - 18, centerY - top));
                previewCard.style.setProperty("--syfe-mtree-preview-arrow-y", `${Math.round(arrowY)}px`);
            };
            const renderPreview = (rowEl: HTMLElement, title: string, body: string) => {
                if (rowEl !== previewRowEl) return;
                const sub = previewSubtitle(rowEl, title);
                const hasBody = body !== "";
                const loading = body === "加载预览…";
                previewCard.innerHTML = `<div class="syfe-mtree-preview__head"><div class="syfe-mtree-preview__title">${escapeHTML(title)}</div>${sub ? `<div class="syfe-mtree-preview__sub">${escapeHTML(sub)}</div>` : ""}</div>${hasBody ? `<div class="syfe-mtree-preview__divider"></div><div class="syfe-mtree-preview__body">${escapeHTML(body)}</div>` : ""}`;
                previewCard.classList.add("is-open");
                previewCard.classList.toggle("is-loading", loading);
                positionPreview(rowEl);
                const bodyEl = previewCard.querySelector(".syfe-mtree-preview__body") as HTMLElement | null;
                if (bodyEl) bodyEl.classList.toggle("is-overflow", bodyEl.scrollHeight > bodyEl.clientHeight + 1);
            };
            const fetchPreview = async (row: Row): Promise<{title: string; body: string; key: string}> => {
                const sqlEsc = (s: string) => s.replace(/'/g, "''");
                if (row.kind === "file") {
                    const key = `file:${row.path}`;
                    const title = row.name;
                    if (row.isDir) return {title, body: "", key: `dir:${row.path}`};
                    const cached = previewCache.get(key);
                    if (cached !== undefined) return {title, body: cached, key};
                    let body = "";
                    if (/\.(md|markdown|txt|json|ya?ml|toml|ini|log|csv|tsv|js|mjs|cjs|jsx|ts|tsx|vue|css|scss|html?|xml|java|kt|py|go|rs|c|cpp|h|hpp|sh|ps1|sql|bat)$/i.test(row.path)) {
                        try {
                            const text = await readTextFile(row.path);
                            body = String(text || "").replace(/\r\n/g, "\n").replace(/[ \t]+\n/g, "\n").trim().slice(0, 600) || "（空文件）";
                        } catch (e) {
                            body = `（无法读取预览：${e instanceof Error ? e.message : String(e)}）`;
                        }
                    } else {
                        body = `（${extname(row.path) || "文件"}，非文本文件不显示正文预览）`;
                    }
                    previewCache.set(key, body);
                    return {title, body, key};
                }
                if (row.kind === "mount") {
                    const it = row.item;
                    if (it.kind === "file") {
                        const path = it.path || "";
                        const title = it.name || basename(path);
                        if (it.isDir) return {title, body: "", key: `dir:${path}`};
                        const key = `file:${path}`;
                        const cached = previewCache.get(key);
                        if (cached !== undefined) return {title, body: cached, key};
                        let body = "";
                        if (/\.(md|markdown|txt|json|ya?ml|toml|ini|log|csv|tsv|js|mjs|cjs|jsx|ts|tsx|vue|css|scss|html?|xml|java|kt|py|go|rs|c|cpp|h|hpp|sh|ps1|sql|bat)$/i.test(path)) {
                            try { body = String(await readTextFile(path)).replace(/\r\n/g, "\n").trim().slice(0, 600) || "（空文件）"; }
                            catch (e) { body = `（无法读取预览：${e instanceof Error ? e.message : String(e)}）`; }
                        } else {
                            body = `（${extname(path) || "文件"}，非文本文件不显示正文预览）`;
                        }
                        previewCache.set(key, body);
                        return {title: it.name || basename(path), body, key};
                    }
                    if (it.kind === "block" && it.targetId) {
                        const meta = self._blockMeta?.get(it.targetId);
                        return {title: it.name || "思源块", body: meta?.markdown || meta?.name || "（块预览加载中）", key: `block:${it.targetId}`};
                    }
                    if (it.kind === "doc" || it.kind === "notebook") {
                        const id = it.targetId || "";
                        const key = `doc:${id}`;
                        const cached = previewCache.get(key);
                        if (cached !== undefined) return {title: it.name, body: cached, key};
                        let body = "（没有正文内容）";
                        if (id) {
                            try {
                                let rows = await querySQL(`SELECT content FROM blocks WHERE root_id = '${sqlEsc(id)}' AND type = 'p' ORDER BY sort LIMIT 8`);
                                if (!rows?.length) rows = await querySQL(`SELECT content FROM blocks WHERE root_id = '${sqlEsc(id)}' AND type != 'd' ORDER BY sort LIMIT 10`);
                                const text = (rows || []).map((r: any) => String(r.content || "").trim()).filter(Boolean).join("\n").trim();
                                if (text) body = text.slice(0, 600);
                            } catch { /* 预览失败保留占位 */ }
                        }
                        previewCache.set(key, body);
                        return {title: it.name, body, key};
                    }
                    return {title: it.name || "", body: "（暂无预览）", key: `mount:${it.uid}`};
                }
                if (row.kind === "auto" || row.kind === "doc") {
                    const id = row.docId;
                    const key = `doc:${id}`;
                    const cached = previewCache.get(key);
                    if (cached !== undefined) return {title: row.name, body: cached, key};
                    let body = "（没有正文内容）";
                    try {
                        let rows = await querySQL(`SELECT content FROM blocks WHERE root_id = '${sqlEsc(id)}' AND type = 'p' ORDER BY sort LIMIT 8`);
                        if (!rows?.length) rows = await querySQL(`SELECT content FROM blocks WHERE root_id = '${sqlEsc(id)}' AND type != 'd' ORDER BY sort LIMIT 10`);
                        const text = (rows || []).map((r: any) => String(r.content || "").trim()).filter(Boolean).join("\n").trim();
                        if (text) body = text.slice(0, 600);
                    } catch { /* 预览失败保留占位 */ }
                    previewCache.set(key, body);
                    return {title: row.name, body, key};
                }
                if (row.kind === "block") {
                    return {title: row.name, body: row.name || "（块）", key: `block:${row.blockId}`};
                }
                return {title: "", body: "", key: ""};
            };
            const schedulePreview = (rowEl: HTMLElement, row: Row) => {
                const cfg = treeUiCfg();
                if (!cfg.customPopup || !cfg.hoverPreview) { hidePreview(); return; }
                if (row.kind === "loading" || row.kind === "empty") { if (previewRowEl) hidePreview(); return; }
                if (previewRowEl === rowEl && previewCard.classList.contains("is-open")) return;
                if (previewTimer) window.clearTimeout(previewTimer);
                previewRowEl = rowEl;
                previewTimer = window.setTimeout(() => {
                    previewTimer = undefined;
                    if (!rowEl.isConnected || previewRowEl !== rowEl) return;
                    const fallbackTitle = row.kind === "file" ? row.name
                        : row.kind === "auto" || row.kind === "doc" ? row.name
                            : row.kind === "mount" ? (row.item.name || "") : "";
                    // 「弹窗预览内容」关闭（默认）或文件夹：只展示标题与路径/ID，不读取/加载正文
                    if (!cfg.hoverPreviewContent) {
                        renderPreview(rowEl, fallbackTitle, "");
                        return;
                    }
                    const seq = ++previewSeq;
                    renderPreview(rowEl, fallbackTitle, "加载预览…");
                    void fetchPreview(row).then(res => {
                        if (seq !== previewSeq || previewRowEl !== rowEl || !rowEl.isConnected) return;
                        renderPreview(rowEl, res.title || fallbackTitle, res.body);
                    }).catch(() => {
                        if (seq !== previewSeq || previewRowEl !== rowEl) return;
                        renderPreview(rowEl, fallbackTitle, "（预览加载失败）");
                    });
                }, 450);
            };
            const hoverHandler = (e: MouseEvent) => {
                const cfg = treeUiCfg();
                if (!cfg.customPopup || !cfg.hoverPreview) { if (previewRowEl) hidePreview(); return; }
                const target = e.target as HTMLElement;
                const rowEl = target.closest(".syfe-mtree__row") as HTMLElement | null;
                if (!rowEl) { if (previewRowEl) hidePreview(); return; }
                // 行内自带提示的控件(查看引用/折叠按钮/更多按钮等)只显示小气泡,不拉出整行预览
                const controlEl = target.closest("[data-syfe-tip], .syfe-mtree__toggle, .syfe-mtree__linkbtn, .syfe-mtree__morebtn") as HTMLElement | null;
                if (controlEl && controlEl !== rowEl) { if (previewRowEl) hidePreview(); return; }
                const row = rowOf(rowEl);
                if (!row) { if (previewRowEl) hidePreview(); return; }
                schedulePreview(rowEl, row);
            };
            const previewHideOnLeave = () => hidePreview();
            scrollEl.addEventListener("mouseover", hoverHandler);
            scrollEl.addEventListener("mouseleave", previewHideOnLeave);
            scrollEl.addEventListener("scroll", previewHideOnLeave, {passive: true});
            self._previewCleanup = () => {
                if (previewTimer) { window.clearTimeout(previewTimer); previewTimer = undefined; }
                scrollEl.removeEventListener("mouseover", hoverHandler);
                scrollEl.removeEventListener("mouseleave", previewHideOnLeave);
                scrollEl.removeEventListener("scroll", previewHideOnLeave);
                previewCard.remove();
            };
            // 中键:Ctrl/Cmd 的另一种“显式新开”入口。默认新页签;设置可为右侧分栏、
// 允许重复页签或普通页签(非预览),并遵循后台打开设置。
            const auxClickHandler = (e: MouseEvent) => {
                if (e.button !== 1) return;
                const row = rowOf((e.target as HTMLElement).closest(".syfe-mtree__row") as HTMLElement | null);
                if (!row || row.kind !== "file" || row.isDir) return;
                if (/\.(url|sylink|syfe)$/i.test(row.path)) return;
                e.preventDefault();
                const behavior = getModClickBehavior();
                const prevHead = captureActiveHead();
                if (behavior === "default") {
                    openFileTab(plugin as any, row.path, {forceNewTab: true, preview: isPreviewTabs()});
                } else {
                    openWithModBehavior(row.path, behavior, isPreviewTabs());
                }
                restoreActiveHead(prevHead);
            };
            self._auxClickHandler = auxClickHandler;
            scrollEl.addEventListener("auxclick", auxClickHandler);

            // 文件/文件夹:直接复用**文件树的完整右键菜单**(一份实现两处用,功能自动同步)。
            // rootEl 传文件树里对应的根(找不到就传 null——refreshPath 对 null 直接返回,
            // 重命名/删除仍会执行,只是不刷新文件树);操作完通过 syfe:files-changed 自行重绘。
            // actions 统一由 buildFileTreeActions 构建(与编辑器页签的面包屑「更多」菜单共用)。
            const fileTreeActions = buildFileTreeActions(plugin as any, () => render());

            // 面板内挂载入口(挂到顶层,或挂到右键命中的那个挂载节点下)。
            // 返回一个「挂载」二级菜单:所有具体来源收进 submenu,避免右键菜单被
            // 十几个挂载项撑长。parentUid 可传解析函数:虚拟文档/块行不是挂载项
            // (没有 uid),点击时才解析出它对应的挂载项(复用或自动创建),见
            // ensureTargetMountItem。
            const mountMenuItems = (parentUid: string | null | (() => Promise<string | null>), where: string): any[] => {
                const uidOf = async (): Promise<string | null> =>
                    typeof parentUid === "function" ? await parentUid() : parentUid;
                const items: DocMenuItem[] = [
                    {
                        icon: "iconFile",
                        label: `挂载思源文档/笔记本${where}`,
                        click: () => {
                            pickMountTargetDialog(where ? `挂载到「${where}」` : "挂载思源文档/笔记本到虚拟文档树", (vPath, label) => {
                                // 「启用顶层笔记本文档」时笔记本自己就是一篇文档(id 相同)→
                                // 挂载它等价于挂载那篇文档;否则仍按笔记本容器挂载。
                                const isNb = isNotebookRoot(vPath);
                                const kind = isNb && !isBoxDocEnabled() ? "notebook" : "doc";
                                void uidOf().then(uid => mountPayload(plugin, {kind, name: label, targetId: virtualId(vPath)}, uid));
                            });
                        },
                    },
                    {
                        icon: "iconFolder",
                        label: `挂载文件/文件夹${where}`,
                        click: () => {
                            promptMountPathDialog(where ? `挂载到「${where}」` : "挂载文件/文件夹到虚拟文档树", (p, isDir, name) => {
                                void uidOf().then(uid => mountPayload(plugin, {kind: "file", name, path: p, isDir}, uid));
                            });
                        },
                    },
                    // 合并挂载:从已挂载的文件夹里选 2+ 个合成一个节点,物理目录不动
                    {
                        icon: "iconFolder",
                        label: `合并挂载${where}`,
                        click: () => {
                            openMergeMountDialog(where, (name, sources) => {
                                void uidOf().then(async uid => {
                                    const it = await addMergeMount(plugin as any, {name, sources}, uid);
                                    showMessage(it ? `已合并挂载:${it.name}` : "合并挂载失败:挂载位置已不存在", 3000, it ? "info" : "error");
                                });
                            });
                        },
                    },
                    // 百度网盘目录(readDir 原生支持 bdpan:// 路径,挂完可直接逐级列目录)
                    {
                        icon: "iconCloud",
                        label: `挂载百度网盘${where}`,
                        click: () => {
                            openBaiduPanDialog({
                                title: where ? `挂载百度网盘到「${where}」` : "挂载百度网盘到虚拟文档树",
                                onPicked: (vPath: string, label: string) => {
                                    void uidOf().then(uid => mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: true}, uid));
                                },
                            });
                        },
                    },
                    // OneDrive(readDir 原生支持 onedrive:// 路径,挂完可直接逐级列目录)
                    {
                        icon: "iconCloud",
                        label: `挂载 OneDrive${where}`,
                        click: () => {
                            openOneDriveDialog({
                                title: where ? `挂载 OneDrive 到「${where}」` : "挂载 OneDrive 到虚拟文档树",
                                onPicked: (vPath: string, label: string) => {
                                    void uidOf().then(uid => mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: true}, uid));
                                },
                            });
                        },
                    },
                    // Android 共享文件夹(shared://,经 JSAndroid 桥接读写):仅桥接可用时显示
                    ...(isSharedStorageBridgeAvailable() ? [{
                        icon: "iconFolder",
                        label: `挂载共享文件夹${where}`,
                        click: () => {
                            openSharedStorageDialog({
                                title: where ? `挂载共享文件夹到「${where}」` : "挂载共享文件夹到虚拟文档树",
                                onPicked: (vPath: string, label: string) => {
                                    void uidOf().then(uid => mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: true}, uid));
                                },
                            });
                        },
                    }] : []),
                    // Outlook 邮箱(readDir 原生支持 outlook:// 路径;只读源,邮件为 .md 只读文件)
                    {
                        icon: "iconEmail",
                        label: `挂载 Outlook 邮箱${where}`,
                        click: () => {
                            openOutlookMailDialog({
                                title: where ? `挂载 Outlook 邮箱到「${where}」` : "挂载 Outlook 邮箱到虚拟文档树",
                                onPicked: (vPath: string, label: string) => {
                                    void uidOf().then(uid => mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: true}, uid));
                                },
                            });
                        },
                    },
                    // 链接/网址(weblink:// 叶子:点击用思源浏览器插件打开,未装则系统浏览器)
                    {
                        icon: "iconLink",
                        label: `挂载链接/网址${where}`,
                        click: () => {
                            const dlg = new Dialog({
                                title: where ? `挂载链接到「${where}」` : "挂载链接/网址到虚拟文档树",
                                content: `<div class="b3-dialog__content">
                                    <label class="b3-form__label">名称</label>
                                    <input id="syfe-lk-name" class="b3-text-field fn__block" placeholder="显示名称,如:思源社区" />
                                    <label class="b3-form__label">链接(URL)</label>
                                    <input id="syfe-lk-url" class="b3-text-field fn__block" placeholder="https://… / siyuan://blocks/… / 任意协议链接" />
                                </div>`,
                                width: "480px",
                            });
                            const commit = () => {
                                const name = (dlg.element.querySelector("#syfe-lk-name") as HTMLInputElement).value.trim();
                                const url = (dlg.element.querySelector("#syfe-lk-url") as HTMLInputElement).value.trim();
                                if (!url) {
                                    showMessage("请填写链接(URL)", 3000, "error");
                                    return;
                                }
                                void uidOf().then(uid => {
                                    mountPayload(plugin, {kind: "file", name: name || url, path: makeWeblinkVPath(url), isDir: false}, uid);
                                    dlg.destroy();
                                });
                            };
                            dlg.element.addEventListener("keydown", (ke: KeyboardEvent) => {
                                if (ke.key === "Enter") commit();
                            });
                            // 确定按钮:content 下方补一个操作行
                            const bar = document.createElement("div");
                            bar.className = "b3-dialog__content";
                            bar.innerHTML = `<div class="b3-dialog__actions" style="padding-top:4px;"><button class="b3-button b3-button--text" id="syfe-lk-ok">挂载</button></div>`;
                            dlg.element.querySelector(".b3-dialog__content")!.insertAdjacentElement("afterend", bar);
                            bar.querySelector("#syfe-lk-ok")!.addEventListener("click", commit);
                        },
                    },
                    // 思源浏览器插件的收藏(只读虚拟目录:标签分组,书签点击即打开)
                    {
                        icon: "iconStar",
                        label: `挂载浏览器收藏${where}`,
                        click: () => {
                            void uidOf().then(uid => mountPayload(plugin, {kind: "file", name: "浏览器收藏", path: BMARKS_PREFIX + "/", isDir: true}, uid));
                        },
                    },
                                        // 脚本/命令/按钮(action:// 叶子:点击即执行,输出在结果对话框)
                    {
                        icon: "iconTerminal",
                        label: `挂载脚本/命令${where}`,
                        click: () => {
                            openActionMountDialog({
                                title: where ? `挂载脚本/命令到「」` : "挂载脚本/命令到虚拟文档树",
                                onPicked: (vPath: string, name: string) => {
                                    void uidOf().then(uid => mountPayload(plugin, {kind: "file", name, path: vPath, isDir: false}, uid));
                                },
                            });
                        },
                    },
                    // IMAP 邮箱(QQ/网易;桌面端专用,移动端点击提示)
                    {
                        icon: "iconEmail",
                        label: `挂载邮箱(QQ/网易)${where}`,
                        click: () => {
                            openImapMailDialog({
                                title: where ? `挂载邮箱到「」` : "挂载邮箱(QQ/网易)到虚拟文档树",
                                onPicked: (vPath: string, label: string) => {
                                    void uidOf().then(uid => mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: true}, uid));
                                },
                            });
                        },
                    },
// Git 仓库(readDir 原生支持 github:// 与 gitee:// 路径,挂完可直接逐级列目录)
                    {
                        icon: "iconGithub",
                        label: `挂载 GitHub 仓库${where}`,
                        click: () => {
                            openGitRepoDialog({
                                provider: "github",
                                title: where ? `挂载 GitHub 仓库到「${where}」` : "挂载 GitHub 仓库到虚拟文档树",
                                allowDestPick: true,
                                defaultParentUid: parentUid,
                                onPicked: (vPath: string, label: string, info) => {
                                    void mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: info.isDir}, info.parentUid);
                                },
                            });
                        },
                    },
                    {
                        icon: "iconCloud",
                        label: `挂载 Gitee 仓库${where}`,
                        click: () => {
                            openGitRepoDialog({
                                provider: "gitee",
                                title: where ? `挂载 Gitee 仓库到「${where}」` : "挂载 Gitee 仓库到虚拟文档树",
                                allowDestPick: true,
                                defaultParentUid: parentUid,
                                onPicked: (vPath: string, label: string, info) => {
                                    void mountPayload(plugin, {kind: "file", name: label, path: vPath, isDir: info.isDir}, info.parentUid);
                                },
                            });
                        },
                    },
                    // 思源块:关键词搜索或粘贴块 ID;挂载后按 parent_id 递归展开子块
                    {
                        icon: "iconList",
                        label: `挂载思源块${where}`,
                        click: () => {
                            pickBlockDialog(where ? `挂载思源块到「${where}」` : "挂载思源块到虚拟文档树", (blockId, label) => {
                                void uidOf().then(uid => mountPayload(plugin, {kind: "block", name: label, targetId: blockId}, uid));
                            });
                        },
                    },
                ];
                // 「「插件库」下」→「插件库」;二级菜单项去掉重复的“挂载”和位置后缀
                const whereLabel = where.replace(/下$/, "");
                const leafLabel = (label: string): string => {
                    let text = label.startsWith("挂载") ? label.slice(2) : label;
                    if (where) text = text.replace(where, "");
                    return text.trim();
                };
                return [{
                    icon: "iconAdd",
                    label: whereLabel ? `挂载到${whereLabel}` : "挂载",
                    type: "submenu",
                    submenu: items.map(it => ({...it, label: leafLabel(it.label)})),
                }];
            };

            // 把挂载入口项追加到**已有内容**的自建菜单(前置分隔线与上方菜单项隔开);
            // 空菜单(如空白处右键)直接 add,否则分隔线会顶在菜单最上面变成一条横线
            const appendMountItems = (menu: Menu, parentUid: string | null | (() => Promise<string | null>), where: string) => {
                menu.addSeparator();
                for (const it of mountMenuItems(parentUid, where)) menu.addItem(it as any);
            };

            // 文档类操作后的统一收尾:文档结构变了,清子项缓存重绘(getDocInfo 缓存由 doc-menu 内部清)
            const afterDocOp = () => {
                self._cache = new Map<string, DirEntry[] | BlockNode[]>();
                self._prefetchFailed!.clear();
                render();
            };

            // 引用关系树是**只读派生视图**(每次现查,不落盘),文档被改名/删除/加子文档后
            // 引用链会变,必须强制重建,否则树上显示的还是旧名字/旧结构
            const afterRelationDocOp = () => {
                self._cache = new Map<string, DirEntry[] | BlockNode[]>();
                self._prefetchFailed!.clear();
                ensurePropertyGraph(true);
                ensureRelationTree(true);
            };

            // 图片/表格块的右键显示项:行内显示模式二选一(打勾为当前模式,按块记忆)。
            // rowInfo 传块子行的行上数据;挂载根行传 null(从 _blockMeta 取)。
            const addBlockDisplayItems = (menu: Menu, blockId: string, rowInfo: {btype?: string; bmd?: string} | null) => {
                const meta = self._blockMeta?.get(blockId);
                const btype = rowInfo?.btype ?? meta?.type;
                const isImage = btype === "p" && soloImageInfo(rowInfo?.bmd ?? meta?.markdown ?? "");
                const isTable = btype === "t";
                if (!isImage && !isTable) return;
                const mode = blockDisplayMode(blockId);
                menu.addItem({
                    icon: "iconFont",
                    label: "显示标题",
                    current: mode === "text",
                    click: () => {
                        setBlockDisplayMode(blockId, "text");
                        render();
                    },
                } as any);
                menu.addItem({
                    icon: isImage ? "iconImage" : "iconTable",
                    label: isImage ? "显示缩放图" : "显示缩放表格",
                    current: mode === "preview",
                    click: () => {
                        setBlockDisplayMode(blockId, "preview");
                        render();
                    },
                } as any);
            };

            // 右键:文件/文件夹复用文件树完整菜单;思源文档/笔记本给「原生」文档菜单
            // (打开/新建子文档/复制/导出/重命名/删除/固定/收藏,对齐思源文档树),再追加面板特有项
            const contextHandler = (e: MouseEvent) => {
                const el = (e.target as HTMLElement).closest(".syfe-mtree__row") as HTMLElement | null;
                const row = rowOf(el);
                e.preventDefault();
                e.stopPropagation();
                const openMenu = (menu: Menu) => {
                    addScriptCommandMenu(plugin as any, menu, false);
                    openMenu(menu);
                };
                if (!row) {
                    // 点空白处：挂载入口 + 全库本地历史入口（逐个取消挂载即可，按用户要求不提供一键清空）
                    const menu = new Menu();
                    for (const it of mountMenuItems(null, "")) menu.addItem(it as any);
                    menu.addSeparator();
                    menu.addItem({
                        icon: "iconHistory",
                        label: "全部本地版本历史…",
                        click: () => openLocalVersionHistoryPanel(plugin, "", true, "preview"),
                    });
                    openMenu(menu);
                    return;
                }
                // 链接/动作挂载行(weblink:// 叶子 / bmarks:// 目录 / action:// 动作):专用菜单
                // (不走文件树菜单 —— 这些行不是文件:重命名只改挂载项显示名,由
                // renameMountItemName 落盘;动作的编辑经 updateMountItem 原地更新)
                if (row.kind === "file" || (row.kind === "mount" && row.item.kind === "file")) {
                    const lkPath = row.kind === "file" ? row.path : row.item.path!;
                    // 合并挂载:目录是多个源的联合视图,文件只是按源顺序解析到的真实文件。
                    // 不套用文件树菜单(新建/重命名/删除在联合视图里语义不成立),只给
                    // 复制路径与挂载行自己的改名/取消挂载。
                    if (isMergePath(lkPath)) {
                        const menu = new Menu();
                        menu.addItem({icon: "iconCopy", label: "复制路径", click: () => {
                            void copyText(lkPath).then(ok => showMessage(ok ? "路径已复制" : "复制失败", 2000, ok ? "info" : "error"));
                        }});
                        if (row.kind === "mount") {
                            const it = row.item;
                            menu.addSeparator();
                            menu.addItem({icon: "iconEdit", label: "重命名", click: () => {
                                const dlg = new Dialog({
                                    title: "重命名合并挂载",
                                    content: `<div class="b3-dialog__content"><input id="syfe-merge-rename" class="b3-text-field fn__block" value="${it.name.replace(/"/g, "&quot;")}" /></div>`,
                                    width: "420px",
                                });
                                const input = dlg.element.querySelector("#syfe-merge-rename") as HTMLInputElement;
                                input.focus();
                                input.select();
                                const commit = () => {
                                    const name = input.value.trim();
                                    if (name && name !== it.name) {
                                        void renameMountItemName(it.uid, name).then(ok => {
                                            if (ok) showMessage("已重命名", 1500, "info");
                                        });
                                    }
                                    dlg.destroy();
                                };
                                input.addEventListener("keydown", (ke: KeyboardEvent) => {
                                    if (ke.key === "Enter") commit();
                                });
                                dlg.element.querySelector(".b3-dialog__content")!.insertAdjacentHTML("afterend",
                                    `<div class="b3-dialog__content"><div class="b3-dialog__actions" style="padding-top:4px;"><button class="b3-button b3-button--text" id="syfe-merge-rename-ok">确定</button></div></div>`);
                                dlg.element.querySelector("#syfe-merge-rename-ok")!.addEventListener("click", commit);
                            }});
                            menu.addItem({icon: "iconTrashcan", label: "取消挂载", click: () => unmountMountRow(row as Extract<Row, {kind: "mount"}>)});
                        }
                        openMenu(menu);
                        return;
                    }
                    const lkIsAction = isActionPath(lkPath);
                    if (isWeblinkPath(lkPath) || isBmarksPath(lkPath) || lkIsAction) {
                        const isMountRow = row.kind === "mount";
                        const isLeaf = (isWeblinkPath(lkPath) || lkIsAction) && !(row.kind === "file" && row.isDir);
                        const menu = new Menu();
                        if (lkIsAction) {
                            const actName = row.kind === "mount" ? row.item.name : row.name;
                            menu.addItem({icon: "iconPlay", label: "执行", click: () => {
                                void executeActionMount(plugin as any, lkPath, actName);
                            }});
                            menu.addItem({icon: "iconEdit", label: "编辑…", click: () => {
                                const spec = actionSpecOf(lkPath);
                                if (!spec) {
                                    showMessage("动作配置无法解析,请取消挂载后重新添加", 4000, "error");
                                    return;
                                }
                                openActionMountDialog({
                                    title: "编辑动作挂载",
                                    initial: {name: actName, spec},
                                    onPicked: (vPath: string, name: string) => {
                                        const mountUid = row.kind === "mount" ? row.uid : "";
                                        void updateMountItem(mountUid, {name, path: vPath}).then(ok => {
                                            if (ok) showMessage("已更新", 1500, "info");
                                        });
                                    },
                                });
                            }});
                        } else if (isLeaf) {
                            menu.addItem({icon: "iconLink", label: "打开链接", click: () => openExternalUrl(weblinkUrlOf(lkPath))});
                            menu.addItem({icon: "iconCopy", label: "复制链接", click: () => {
                                void copyText(weblinkUrlOf(lkPath)).then(ok => showMessage(ok ? "链接已复制" : "复制失败", 2000, ok ? "info" : "error"));
                            }});
                        }
                        if (isMountRow) {
                            const it = row.item;
                            menu.addSeparator();
                            menu.addItem({icon: "iconEdit", label: "重命名", click: () => {
                                const dlg = new Dialog({
                                    title: "重命名",
                                    content: `<div class="b3-dialog__content"><input id="syfe-lk-rename" class="b3-text-field fn__block" value="${it.name.replace(/"/g, "&quot;")}" /></div>`,
                                    width: "420px",
                                });
                                const input = dlg.element.querySelector("#syfe-lk-rename") as HTMLInputElement;
                                input.focus();
                                input.select();
                                const commit = () => {
                                    const name = input.value.trim();
                                    if (name && name !== it.name) {
                                        void renameMountItemName(it.uid, name).then(ok => {
                                            if (ok) {
                                                showMessage("已重命名", 1500, "info");
                                                render();
                                            }
                                        });
                                    }
                                    dlg.destroy();
                                };
                                input.addEventListener("keydown", (ke: KeyboardEvent) => {
                                    if (ke.key === "Enter") commit();
                                });
                            }});
                            menu.addItem({icon: "iconTrashcan", label: "取消挂载", click: () => unmountMountRow(row as Extract<Row, {kind: "mount"}>)});
                        }
                        openMenu(menu);
                        return;
                    }
                }
                // 文件/文件夹(挂载行或子项行)→ 复用文件树的完整右键菜单
                if (row.kind === "file" || (row.kind === "mount" && row.item.kind === "file")) {
                    const fPath = row.kind === "file" ? row.path : row.item.path!;
                    const fIsDir = row.kind === "file" ? row.isDir : !!row.item.isDir;
                    const rootEl = findTreeRootEl(fPath);
                    // 追加挂载入口(挂载思源文档/笔记本、思源块、文件/网盘到它下面):
                    // 挂载行直接用自身 uid;虚拟行沿**显示父链**逐级落位(ensureFileMountItemInChain),
                    // 文档真正落到右键的那条链里,而不是别处的同名挂载行/最近祖先。
                    // 文件行按设置 fileMountTarget 决定落点:文件下(文件也成为挂载行)或所在文件夹下。
                    const mountUnder: DocMenuItem[] = [];
                    const ensureAlongChain = async (steps: MountChainStep[], isDirRow: boolean): Promise<string | null> => {
                        const r = steps.length ? await ensureFileMountItemInChain(plugin, steps) : null;
                        if (r) {
                            for (const it of r.createdItems) self._expanded!.add(mountExpandKeyOf(it)); // 新建的挂载行自动展开
                            return r.item.uid;
                        }
                        // 链解析失败(关系树视图等)才退回旧的"最近祖先"兜底;文件行不兜底
                        // (ensureFileMountItem 固定按 isDir:true 建,会把文件挂成目录)
                        if (!isDirRow) return null;
                        const legacy = await ensureFileMountItem(plugin, fPath, row.kind === "file" ? row.name : row.item.name);
                        if (legacy?.created) self._expanded!.add(mountExpandKeyOf(legacy.item));
                        return legacy ? legacy.item.uid : null;
                    };
                    // 链在**右键时刻**捕获:新建文档对话框存续期间树可能重绘,dataset.idx
                    // 会指错行;步进数据(路径/uid)是纯数据,捕获后与 DOM 解耦。
                    const stepsAt = chainOfRow(el);
                    // 统一落点解析(挂载菜单与「新建思源文档后自动挂载」共用):文件行按
                    // 设置 fileMountTarget 决定挂文件下还是所在文件夹下;目录行挂自身。
                    const ensureMountParentAt = async (isDirRow: boolean): Promise<string | null> => {
                        const steps = (!isDirRow && plugin.config?.fileMountTarget === "folder")
                            ? stepsAt.slice(0, -1)
                            : stepsAt;
                        return ensureAlongChain(steps, isDirRow);
                    };
                    // 新建文档成功后按同一落点挂载;挂到已有挂载行下时把它展开,让新文档可见
                    const mountParentForNewDoc = row.kind === "mount"
                        ? async () => row.uid
                        : () => ensureMountParentAt(fIsDir);
                    const onNewDocMounted = (parentUid: string) => {
                        const it = findMountItem(parentUid);
                        if (it) self._expanded!.add(mountExpandKeyOf(it));
                    };
                    const where = `「${row.kind === "file" ? row.name : row.item.name}」下`;
                    if (row.kind === "mount") {
                        mountUnder.push(...mountMenuItems(row.uid, where));
                    } else if (fIsDir) {
                        mountUnder.push(...mountMenuItems(async () => {
                            return ensureMountParentAt(true);
                        }, where));
                    } else {
                        mountUnder.push(...mountMenuItems(async () => {
                            return ensureMountParentAt(false);
                        }, where));
                    }
                    // 挂载行(而非子项行)要能取消挂载:行内 × 按钮已去掉,入口只留右键菜单
                    const fileExtra: DocMenuItem[] = row.kind === "mount"
                        ? [...mountUnder, {
                            icon: "iconTrashcan",
                            label: "取消挂载",
                            click: () => unmountMountRow(row),
                        }]
                        : mountUnder;
                    // 目录行:聚焦此文件夹(树只渲染该子树;定位事件自动退出聚焦)
                    if (fIsDir) {
                        fileExtra.push({
                            icon: "iconFocus",
                            label: "聚焦此文件夹",
                            click: () => {
                                focusTarget = row.kind === "mount" ? {kind: "mount", uid: row.uid} : {kind: "dir", path: fPath};
                                // 聚焦即展开:根行/目录行预置展开键并预载子项(否则只有 loading 行)
                                if (row.kind === "mount") self._expanded!.add(mountExpandKeyOf(row.item));
                                self._expanded!.add("f:" + fPath);
                                currentDir = fPath;
                                render();
                                void load("f:" + fPath, async () => await readDir(fPath));
                            },
                        });
                    }
                    // 文本类文件:导入为思源文档,并把它挂载到原文件**相邻位置**(同层)。
                    // 挂载行挂回其父层;虚拟文件行挂到所在文件夹对应的挂载项(沿显示父链逐级落位)
                    const IMPORTABLE_EXTS = new Set([".md", ".markdown", ".txt", ".log", ".csv", ".tsv", ".ini", ".conf", ".cfg", ".env"]);
                    if (!fIsDir && IMPORTABLE_EXTS.has(extname(fPath).toLowerCase())) {
                        const importAsDocAndMount = async (): Promise<void> => {
                            try {
                                const md = await readTextFile(fPath);
                                // 目标笔记本:设置里配置的(若仍打开)或第一个已打开笔记本
                                let notebook = plugin.config?.newDocNotebook || "";
                                try {
                                    const nbs = await lsNotebooks();
                                    const openNbs = (nbs || []).filter((n: any) => n && n.id && !n.closed);
                                    if (!openNbs.some((n: any) => n.id === notebook)) notebook = openNbs[0]?.id || "";
                                } catch { /* 枚举失败保留配置值,createDocWithMd 会给出错误 */ }
                                if (!notebook) {
                                    showMessage("没有已打开的笔记本,无法导入", 3500, "error");
                                    return;
                                }
                                const title = basename(fPath).replace(/\.[^.]+$/, "") || "导入文档";
                                const docId = await createDocWithMd(notebook, "/" + title, md);
                                if (!docId) {
                                    showMessage("导入失败: 未返回文档 ID", 4000, "error");
                                    return;
                                }
                                // 相邻落点:挂载行 → 其父层(顶层挂载行挂到顶层);
                                // 虚拟文件行 → 所在文件夹(stepsAt 去掉文件自身那一步,逐级落位)
                                let parentUid: string | null = null;
                                if (row.kind === "mount") {
                                    parentUid = getParentUid(row.uid);
                                } else {
                                    parentUid = await ensureAlongChain(stepsAt.slice(0, -1), true);
                                }
                                const item = await addMountItem(plugin as any, {kind: "doc", name: title, targetId: docId}, parentUid);
                                if (item) self._expanded!.add(mountExpandKeyOf(item));
                                showMessage(`已导入为思源文档「${title}」并挂载到原文件相邻位置`, 3500, "info");
                            } catch (err) {
                                showMessage(`导入失败: ${(err as Error)?.message || err}`, 4000, "error");
                            }
                        };
                        fileExtra.push({
                            icon: "iconFile",
                            label: "导入为思源文档并挂载",
                            click: () => void importAsDocAndMount(),
                        });
                    }
                    // 云端历史版本:OneDrive / 百度同步空间文件走统一弹窗;
                    // OneDrive 文件夹/根没有文件夹级版本接口,进入文件列表后再点单文件版本。
                    const cloudProv = cloudProviderOf(fPath);
                    if (!fIsDir && cloudProv) {
                        fileExtra.push({
                            icon: "iconHistory",
                            label: "云端历史版本…",
                            click: () => openCloudHistoryDialog(plugin, fPath),
                        });
                    }
                    if (fIsDir && cloudProv === "onedrive") {
                        const isDriveRoot = fPath.replace(/\/+$/, "") === "onedrive:";
                        fileExtra.push({
                            icon: "iconHistory",
                            label: isDriveRoot ? "OneDrive 总历史…" : "OneDrive 文件夹历史…",
                            click: () => openOneDriveHistoryBrowser(plugin, fPath, isDriveRoot),
                        });
                    }
                    // 所有文件/目录行:快速进入虚拟文档树查重（内容相同文件 + 引用 + 处理方案）
                    fileExtra.push({
                        icon: "iconFiles",
                        label: "查找重复文件与引用…",
                        click: () => openDuplicateFilesDialog(plugin as any),
                    });
                    showFileTreeMenu(e, fPath, fIsDir, rootEl, rootEl?.dataset.path || "", {
                        ...fileTreeActions,
                        createSiyuanDoc: (p, isDir) => {
                            void plugin.openNewSiyuanDocDialog(p, isDir, mountParentForNewDoc, onNewDocMounted);
                        },
                    }, undefined, fileExtra as any);
                    return;
                }
                // 挂载的思源文档/笔记本 → 原生文档/笔记本菜单 + 标签/取消挂载/挂载子菜单
                if (row.kind === "mount" && (row.item.kind === "doc" || row.item.kind === "notebook")) {
                    const it = row.item;
                    const where = `「${it.name}」下`;
                    if (it.kind === "doc") {
                        showDocMenu({
                            x: e.clientX,
                            y: e.clientY,
                            plugin,
                            docId: it.targetId!,
                            name: it.name,
                            onAfter: afterDocOp,
                            extra: [
                                {
                                    icon: "iconTags",
                                    label: "标签…",
                                    click: () => openSiyuanTagDialog(it.targetId!, it.name),
                                },
                                {
                                    icon: "iconTrashcan",
                                    label: "取消挂载",
                                    click: () => unmountMountRow(row as Extract<Row, {kind: "mount"}>),
                                },
                                ...mountMenuItems(row.uid, where),
                            ],
                        });
                    } else {
                        showNotebookMenu({
                            x: e.clientX,
                            y: e.clientY,
                            plugin,
                            notebookId: it.targetId!,
                            name: it.name,
                            onAfter: afterDocOp,
                            extra: [
                                {
                                    icon: "iconTrashcan",
                                    label: "取消挂载",
                                    click: () => unmountMountRow(row as Extract<Row, {kind: "mount"}>),
                                },
                                ...mountMenuItems(row.uid, where),
                            ],
                        });
                    }
                    return;
                }
                if (row.kind === "auto") {
                    // 自动挂载行(引用子层级):原生文档菜单 + 标签/刷新/聚焦 + 提升为手动挂载项
                    showDocMenu({
                        x: e.clientX,
                        y: e.clientY,
                        plugin,
                        docId: row.docId,
                        name: row.name,
                        onAfter: afterRelationDocOp,
                        extra: [
                            {
                                icon: "iconTags",
                                label: "标签…",
                                click: () => openSiyuanTagDialog(row.docId, row.name),
                            },
                            row.prop
                                ? {
                                    icon: "iconRefresh",
                                    label: "刷新属性挂载",
                                    click: () => ensurePropertyGraph(true),
                                }
                                : {
                                    icon: "iconRefresh",
                                    label: "刷新引用关系",
                                    click: () => ensureRelationTree(true),
                                },
                            ...(row.prop ? [] : [{
                                icon: "iconFocus",
                                label: relationFocusId === row.docId ? "退出聚焦" : "只看此文档子树",
                                click: () => {
                                    relationFocusId = relationFocusId === row.docId ? null : row.docId;
                                    render();
                                },
                            }]),
                            // 提升为手动挂载项:可选顶层或任意挂载节点下(手动挂载可在任意位置)
                            {
                                icon: "iconPin",
                                label: "固定为手动挂载项…",
                                click: () => showMountTargetMenu(e.clientX, e.clientY, plugin, {kind: "doc", name: row.name, targetId: row.docId}),
                            },
                        ],
                    });
                    return;
                }
                if (row.kind === "mount" && row.item.kind === "block") {
                    // 挂载的块:定位/复制块链接/文档标签 + 命名与显示切换(图片/表格) + 固定收藏 + 取消挂载/挂载入口
                    const it = row.item;
                    const menu = new Menu();
                    menu.addItem({icon: "iconOpen", label: "定位到块", click: () => openSiyuanDoc(it.targetId!, plugin.app)});
                    menu.addItem({
                        icon: "iconLink",
                        label: "复制块链接",
                        click: () => copyWithToast(`siyuan://blocks/${it.targetId}`, "块链接已复制", "复制失败"),
                    });
                    // 块标签作用在它所在的文档上
                    menu.addItem({
                        icon: "iconTags",
                        label: "文档标签…",
                        click: () => openSiyuanTagDialog(it.targetId!, it.name),
                    });
                    // 图片/表格块:命名 + 标题/缩放预览显示切换
                    addBlockDisplayItems(menu, it.targetId!, null);
                    addPinFavEntries(menu, plugin, it.targetId!, it.name, afterDocOp);
                    // 挂载标签:图片行在缩放图模式下行名为空,这里按 标题→提示文字→块 id 取
                    const meta = self._blockMeta?.get(it.targetId || "");
                    appendMountItems(menu, row.uid, `「${blockMenuName(it.targetId || "", it.name, meta ? {btype: meta.type, bmd: meta.markdown, bname: meta.name} : {})}」下`);
                    menu.addItem({
                        icon: "iconTrashcan",
                        label: "取消挂载",
                        click: () => unmountMountRow(row as Extract<Row, {kind: "mount"}>),
                    });
                    openMenu(menu);
                    return;
                }
                // 思源文档/块的子项行
                if (row.kind === "doc") {
                    showDocMenu({
                        x: e.clientX,
                        y: e.clientY,
                        plugin,
                        docId: row.docId,
                        name: row.name,
                        onAfter: afterDocOp,
                        extra: [
                            {
                                icon: "iconTags",
                                label: "标签…",
                                click: () => openSiyuanTagDialog(row.docId, row.name),
                            },
                            // 虚拟文档行不是挂载项:挂载入口先解析出它对应的挂载项
                            // (已有同目标挂载复用;否则自动挂到其所属挂载节点下并展开),再挂到它下面
                            ...mountMenuItems(async () => {
                                const r = await ensureTargetMountItem(plugin, "doc", row.docId, row.name, row.ownerUid ?? null);
                                if (r?.created) {
                                    self._expanded!.add(mountExpandKeyOf(r.item)); // 新建的挂载行自动展开,直接看到刚挂进去的内容
                                }
                                return r ? r.item.uid : null;
                            }, `「${row.name}」下`),
                        ],
                    });
                    return;
                }
                if (row.kind === "block") {
                    const menu = new Menu();
                    menu.addItem({icon: "iconOpen", label: "定位到块", click: () => openSiyuanDoc(row.blockId, plugin.app)});
                    menu.addItem({
                        icon: "iconTags",
                        label: "文档标签…",
                        click: () => openSiyuanTagDialog(row.blockId, row.name),
                    });
                    // 图片/表格块:显示模式切换(标题/缩放预览)
                    addBlockDisplayItems(menu, row.blockId, row);
                    // 虚拟块行同虚拟文档行:先解析出块对应的挂载项再嵌套挂载
                    // 存名与标签用 blockMenuName:图片行在缩放图模式下行名为空
                    const menuName = blockMenuName(row.blockId, row.name, row);
                    appendMountItems(menu, async () => {
                        const r = await ensureTargetMountItem(plugin, "block", row.blockId, menuName, row.ownerUid ?? null);
                        if (r?.created) {
                            self._expanded!.add(mountExpandKeyOf(r.item));
                        }
                        return r ? r.item.uid : null;
                    }, `「${menuName}」下`);
                    openMenu(menu);
                }
            };
            self._contextHandler = contextHandler;
            scrollEl.addEventListener("contextmenu", contextHandler);

            // 标签筛选:把"打过标签的目录"自动展开,便于直接看到它们的内容
            const expandTaggedDirs = (): void => {
                if (!filterOn) return;
                const ids = expandWithDescendants(tagSel);
                const hit = (p: string) => (tagAny ? pathHasAnyTag(p) : pathMatchesFilter(p, ids));
                // 普通目录子行:展开键即缓存键(f:路径)
                for (const key of Array.from(self._cache!.keys())) {
                    if (!key.startsWith("f:")) continue;
                    const p = key.slice(2);
                    if (hit(p)) self._expanded!.add(key);
                }
                // 挂载行:展开键是 m*:<uid>,按挂载项自身路径匹配(与子行互不联动)
                const walkMounts = (list: MountItem[]): void => {
                    for (const it of list) {
                        if (it.kind === "file" && it.isDir && it.path && hit(it.path)) {
                            self._expanded!.add(mountExpandKeyOf(it));
                        }
                        walkMounts(it.children || []);
                    }
                };
                walkMounts(getRoots());
            };

            // 标签 chip 点击:多选(与文件面板一致,多选=或关系;"全部"与具体标签互斥)
            chipsEl.addEventListener("click", (ev: MouseEvent) => {
                const chip = (ev.target as HTMLElement).closest(".syfe-mtree__chip") as HTMLElement | null;
                if (!chip) return;
                if (chip.dataset.all === "1") {
                    tagAny = !tagAny;
                    if (tagAny) tagSel = [];
                } else {
                    tagAny = false;
                    const id = chip.dataset.id!;
                    tagSel = tagSel.includes(id) ? tagSel.filter(x => x !== id) : [...tagSel, id];
                }
                expandTaggedDirs();
                render();
            });

            // 工具栏:标签筛选 / 搜索 / 新建 / 挂载 / 回收站 / 更多 / 刷新 / 全部收起 / 引用关系
            // 菜单锚定 + 同按钮切换:按注册表按钮的 data 属性找到工具栏上的对应图标,菜单弹在它下方;
            // 再次点击同一个触发按钮关闭菜单(思源 3.9+ 用 Menu.toggle,旧版本用触发按钮+可见性退化判断)。
            let activeToolbarMenu: {btn: HTMLElement | null; menu: Menu} | null = null;
            const toolbarMenuOpen = (menu: Menu) => {
                const el = (menu as any).element as HTMLElement | undefined;
                return !!el && el.isConnected && !el.classList.contains("fn__none");
            };
            const toggleMenuAtButton = (attr: "action" | "rel-action", value: string, build: (menu: Menu) => void) => {
                const btn = self.element.querySelector(`[data-${attr}="${value}"]`) as HTMLElement | null;
                const show = (menu: Menu) => {
                    const r = btn ? btn.getBoundingClientRect() : null;
                    menu.open({x: r ? r.left : innerWidth / 2, y: r ? r.bottom + 4 : 80});
                };
                const menuApi = Menu as unknown as {
                    toggle?: (opts: {target?: Element; build: (menu: Menu) => void; show: (menu: Menu) => void}) => void;
                };
                if (typeof menuApi.toggle === "function") {
                    menuApi.toggle({target: btn || undefined, build, show});
                    return;
                }
                if (activeToolbarMenu && activeToolbarMenu.btn === btn && toolbarMenuOpen(activeToolbarMenu.menu)) {
                    activeToolbarMenu.menu.close();
                    activeToolbarMenu = null;
                    return;
                }
                const menu = new Menu();
                build(menu);
                show(menu);
                activeToolbarMenu = {btn, menu};
            };
            // 一键把当前所有已打开的思源笔记本挂到虚拟树顶层。
            // 已挂载的跳过;closed=true 的笔记本无法列文档,不参与挂载。
            let mountingAllNotebooks = false;
            const mountAllNotebooks = async () => {
                if (mountingAllNotebooks) return;
                mountingAllNotebooks = true;
                try {
                    const allNotebooks = await lsNotebooks();
                    const notebooks = allNotebooks
                        .filter((n: any) => n && n.id && n.closed !== true);
                    const closed = allNotebooks.filter((n: any) => n && n.id && n.closed === true).length;
                    if (!notebooks.length) {
                        showMessage(closed
                            ? `没有已打开的思源笔记本（${closed} 个未打开）`
                            : "没有已打开的思源笔记本", 3000, "info");
                        return;
                    }
                    // 按笔记本挂载(即使“启用顶层笔记本文档”开启也能正常展开子文档)。
                    // 已存在的 doc/notebook 同目标都算已挂载,避免重复行。
                    const hasNotebookMounted = (id: string): boolean => {
                        const walk = (list: MountItem[]): boolean => list.some(it =>
                            (it.targetId === id && (it.kind === "notebook" || it.kind === "doc"))
                            || walk(it.children || []));
                        return walk(getRoots());
                    };
                    let added = 0;
                    let skipped = 0;
                    let failed = 0;
                    for (const nb of notebooks) {
                        if (hasNotebookMounted(String(nb.id))) {
                            skipped++;
                            continue;
                        }
                        try {
                            const item = await addMountItem(plugin as any, {
                                kind: "notebook",
                                name: String(nb.name || "未命名笔记本"),
                                targetId: String(nb.id),
                            }, null);
                            if (item) added++;
                        } catch {
                            failed++;
                        }
                    }
                    if (!added && skipped && !failed && !closed) {
                        showMessage(`所有思源笔记本都已在虚拟文档树中（共 ${skipped} 个）`, 3000, "info");
                        return;
                    }
                    const bits = [`已挂载 ${added} 个思源笔记本`];
                    if (skipped) bits.push(`跳过 ${skipped} 个已存在`);
                    if (closed) bits.push(`${closed} 个未打开`);
                    if (failed) bits.push(`${failed} 个失败`);
                    showMessage(bits.join("，"), failed ? 4000 : 3000, failed ? "error" : "info");
                } catch (e) {
                    showMessage(`挂载所有笔记本失败: ${e}`, 4000, "error");
                } finally {
                    mountingAllNotebooks = false;
                }
            };
            // 属性挂载快捷设置:开关 + 按哪些属性挂载（父级属性名/父级标识属性名/子级属性名）
            const openPropertyMountDialog = () => {
                const cfg = (plugin as any).config || {};
                const escAttr = (v: unknown) => String(v ?? "")
                    .replace(/&/g, "&amp;").replace(/"/g, "&quot;")
                    .replace(/</g, "&lt;").replace(/>/g, "&gt;");
                const enabled = cfg.mountTreePropertyMount !== false;
                const parentProps = cfg.abstractFolderParentProps ?? "parent,parents,up,父级";
                const childProps = cfg.abstractFolderChildProps ?? "children,child,子级";
                const keyProps = cfg.abstractFolderParentKeyProps ?? "tags";
                const dlg = new Dialog({
                    title: "属性挂载设置",
                    width: "580px",
                    content: `<div class="b3-dialog__content">
                        <label class="b3-form__label">属性挂载</label>
                        <div style="display:flex;align-items:center;gap:8px;margin-bottom:10px;">
                            <input type="checkbox" class="b3-switch" id="syfe-pm-enabled" ${enabled ? "checked" : ""}>
                            <span>开启属性挂载（在虚拟文档树中按属性关系把文档额外挂到父文档名下）</span>
                        </div>
                        <label class="b3-form__label" for="syfe-pm-parents">子文档父级属性名</label>
                        <input id="syfe-pm-parents" class="b3-text-field fn__block" value="${escAttr(parentProps)}" placeholder="parent,parents,up,父级" />
                        <div class="b3-form__help" style="margin-bottom:8px;">子文档这些属性的值指向父文档：支持块 ID、siyuan:// 链接、文档标题/路径，也可匹配父文档的「父级标识属性名」值。多个属性名用逗号分隔。</div>
                        <label class="b3-form__label" for="syfe-pm-keys">父级标识属性名（默认 tags）</label>
                        <input id="syfe-pm-keys" class="b3-text-field fn__block" value="${escAttr(keyProps)}" placeholder="tags" />
                        <div class="b3-form__help" style="margin-bottom:8px;">子文档父级属性值会匹配父文档这些属性的值来挂载。例如父文档 tags 为 项目A、子文档 parent 为 项目A → 自动挂到该父文档下；支持 tags、title、alias、name 或自定义属性名（逗号分隔），留空只按 ID/链接/标题/路径挂载。</div>
                        <label class="b3-form__label" for="syfe-pm-children">父文档子级属性名（反向关系）</label>
                        <input id="syfe-pm-children" class="b3-text-field fn__block" value="${escAttr(childProps)}" placeholder="children,child,子级" />
                        <div class="b3-form__help" style="margin-top:4px;">父文档这些属性的值指向子文档时反向建立挂载关系；多个属性名用逗号分隔。</div>
                    </div>`,
                });
                const bar = document.createElement("div");
                bar.className = "b3-dialog__content";
                bar.innerHTML = `<div class="b3-dialog__actions" style="padding-top:4px;"><button class="b3-button b3-button--cancel" id="syfe-pm-cancel">取消</button><button class="b3-button b3-button--text" id="syfe-pm-save">保存</button></div>`;
                dlg.element.querySelector(".b3-dialog__content")!.insertAdjacentElement("afterend", bar);
                const enabledEl = dlg.element.querySelector("#syfe-pm-enabled") as HTMLInputElement;
                const parentsEl = dlg.element.querySelector("#syfe-pm-parents") as HTMLInputElement;
                const keysEl = dlg.element.querySelector("#syfe-pm-keys") as HTMLInputElement;
                const childrenEl = dlg.element.querySelector("#syfe-pm-children") as HTMLInputElement;
                const commit = () => {
                    const nextEnabled = !!enabledEl?.checked;
                    const nextParents = (parentsEl?.value || "").trim() || "parent,parents,up,父级";
                    const nextChildren = (childrenEl?.value || "").trim() || "children,child,子级";
                    const nextKeys = (keysEl?.value || "").trim();
                    const nextCfg = {
                        ...((plugin as any).config || {}),
                        mountTreePropertyMount: nextEnabled,
                        abstractFolderParentProps: nextParents,
                        abstractFolderChildProps: nextChildren,
                        abstractFolderParentKeyProps: nextKeys,
                    };
                    (plugin as any).config = nextCfg;
                    renderToolbar();
                    void saveConfig(plugin as any, nextCfg).then(() => {
                        window.dispatchEvent(new CustomEvent(SYFE_RELATION_TREE_CHANGED_EVENT));
                        showMessage(nextEnabled ? "属性挂载设置已保存并启用" : "属性挂载设置已保存（当前关闭）", 2500, "info");
                        dlg.destroy();
                    }).catch((err: unknown) => {
                        showMessage(`保存属性挂载设置失败：${(err as Error)?.message || err}`, 4000, "error");
                    });
                };
                dlg.element.querySelector("#syfe-pm-save")?.addEventListener("click", commit);
                dlg.element.querySelector("#syfe-pm-cancel")?.addEventListener("click", () => dlg.destroy());
                dlg.element.addEventListener("keydown", (ke: KeyboardEvent) => {
                    if (ke.key === "Enter" && !(ke.target as HTMLElement | null)?.closest("button")) {
                        ke.preventDefault();
                        commit();
                    } else if (ke.key === "Escape") {
                        dlg.destroy();
                    }
                });
            };
            // 工具栏动作统一入口:顶栏按钮与「更多」菜单共用,避免两份实现漂移。
            // 「更多」= 收进去的按钮(hidden)的动态菜单 + 固定的「编辑工具栏」入口。
            const runToolbarAction = (action: string) => {
                if (action === "collapse") {
                    self._expanded = new Set<string>();
                    render();
                } else if (action === "tag-filter") {
                    filterOn = !filterOn;
                    if (!filterOn) {
                        tagSel = [];
                        tagAny = false;
                    }
                    expandTaggedDirs();
                    render();
                } else if (action === "drag-mode") {
                    dragMode = !dragMode;
                    const actionEl = self.element.querySelector('[data-action="drag-mode"]') as HTMLElement | null;
                    actionEl?.classList.toggle("syfe-mtree__icon--on", dragMode);
                    showMessage(dragMode ? "拖拽模式已开启:拖动挂载项/自动挂载项调整顺序(同层内),再点一次图标关闭" : "拖拽模式已关闭", 2500, "info");
                    render();
                } else if (action === "readonly") {
                    const next = !((plugin as any).config?.mobileDefaultReadOnly === true);
                    const cfg = {...((plugin as any).config || {}), mobileDefaultReadOnly: next};
                    (plugin as any).config = cfg;
                    void saveConfig(plugin as any, cfg);
                    const readonlyBtn = self.element.querySelector('[data-action="readonly"]') as HTMLElement | null;
                    const readonlyUse = readonlyBtn?.querySelector("use") as SVGUseElement | null;
                    readonlyBtn?.classList.toggle("syfe-mtree__icon--on", next);
                    readonlyUse?.setAttribute("xlink:href", next ? "#iconUnlock" : "#iconLock");
                    readonlyBtn?.setAttribute("aria-label", next ? "移动端编辑" : "移动端禁用编辑");
                    showMessage(next
                        ? "移动端已默认禁用编辑:打开文件先只读,可在编辑器顶部点「编辑」"
                        : "移动端已允许编辑:打开文件直接进入可编辑状态", 3000, "info");
                } else if (action === "search") {
                    // 在虚拟树已挂载的目录范围内搜索:优先最近点击的目录,否则第一个挂载文件夹
                    const target = currentDir
                        || getRoots().find(r => r.kind === "file" && r.isDir)?.path
                        || getRoots().find(r => r.kind === "file")?.path;
                    if (!target) {
                        showMessage("请先挂载一个文件夹,再使用搜索", 2500, "info");
                        return;
                    }
                    (plugin as any).openSearch(target);
                } else if (action === "dup-files") {
                    openDuplicateFilesDialog(plugin as any);
                } else if (action === "type-view") {
                    typeViewOn = !typeViewOn;
                    renderToolbar();
                    if (typeViewOn) void renderTypeView();
                    else render();
                } else if (action === "journals") {
                    openJournals(plugin as any);
                } else if (action === "locate-mount") {
                    void locateActiveInMountTree();
                } else if (action === "new-file") {
                    void newFileInCurrentDir();
                } else if (action === "new-folder") {
                    void newFolderInCurrentDir();
                } else if (action === "mount-menu") {
                    // 挂载入口子菜单(顶栏按钮或「更多」菜单项点开均可),锚在触发按钮下方;同按钮再点关闭
                    toggleMenuAtButton("action", "mount-menu", (m) => {
                        for (const it of mountMenuItems(null, "")) m.addItem(it as any);
                    });
                } else if (action === "mount-all-notebooks") {
                    void mountAllNotebooks();
                } else if (action === "trash") {
                    openTrashDialog(plugin as any);
                } else if (action === "reload-tags") {
                    renderChips();
                    render();
                } else if (action === "prop-mount") {
                    const next = !propMountEnabled();
                    const cfg = {...((plugin as any).config || {}), mountTreePropertyMount: next};
                    (plugin as any).config = cfg;
                    renderToolbar();
                    void saveConfig(plugin as any, cfg).then(() => {
                        window.dispatchEvent(new CustomEvent(SYFE_RELATION_TREE_CHANGED_EVENT));
                        showMessage(next ? "属性挂载已开启" : "属性挂载已关闭", 2500, "info");
                    }).catch((err: unknown) => {
                        showMessage(`保存属性挂载开关失败：${(err as Error)?.message || err}`, 4000, "error");
                    });
                } else if (action === "more") {
                    // 「更多」= 编辑工具栏里开关关掉的按钮(收进来的),按顶栏同序渲染;
                    // 末尾固定「编辑工具栏…」入口(它不能被配置走,否则没法再打开配置);同按钮再点关闭
                    toggleMenuAtButton("action", "more", (m) => {
                        const hidden = new Set(toolbarCfg.hidden.filter(k => k !== TOOLBAR_FIXED));
                        for (const k of resolvedOrder(toolbarCfg)) {
                            if (k === TOOLBAR_FIXED || !hidden.has(k)) continue;
                            if (k === "readonly" && !isMobileFrontend()) continue;
                            const b = byKey(k)!;
                            m.addItem({
                                icon: b.icon,
                                label: b.label,
                                click: () => {
                                    if (b.attr === "rel-action") runRelationAction(b.value);
                                    else runToolbarAction(b.value);
                                },
                            });
                        }
                        m.addSeparator();
                        m.addItem({
                            icon: "iconSettings",
                            label: "属性挂载设置…",
                            click: () => openPropertyMountDialog(),
                        });
                        m.addItem({
                            icon: "iconLayout",
                            label: "在标签页打开",
                            click: () => openMountTreeTab(plugin as any),
                        });
                        m.addSeparator();
                        m.addItem({
                            icon: "iconSettings",
                            label: "编辑工具栏…",
                            click: () => void openToolbarEditor(),
                        });
                    });
                } else if (action === "refresh") {
                    typeFilesCache = null;
                    self._cache = new Map<string, DirEntry[] | BlockNode[]>();
                    self._prefetchFailed!.clear();
                    // Git 仓库整树有 5 分钟 TTL,不清就还是旧树(别处推了新提交时看不到)
                    clearGitRepoCache();
                    // 属性挂载图 / 引用关系树也一并重建，避免属性改了还显示旧挂载
                    ensurePropertyGraph(true);
                    ensureRelationTree(true);
                    render();
                    // 顺带把"已在编辑器里打开、但外部被改过"的文件同步一次:
                    // 外部改动不会触发 syfe:files-changed(那是插件自己的操作才派发),
                    // 不处理的话刷新也只刷树,编辑器里还是旧内容。
                    void syncOpenEditors(plugin);
                }
                // 注:原工具栏「清空」按钮已移除(挂载项逐个取消挂载即可);空白处右键仍有挂载入口
            };
            const actionHandler = (e: MouseEvent) => {
                const actionEl = (e.target as HTMLElement).closest("[data-action]") as HTMLElement | null;
                if (!actionEl) return;
                // 「更多」/「挂载」分支会同步弹出菜单;若让 click 继续冒泡到 window,
                // 思源的全局点击处理器(globalClickHideMenu)会因为"点击目标不在菜单内"
                // 把刚弹出的菜单立刻关掉 —— 表现就是图标点不开。
                // 思源原生同类按钮(如大纲的展开级别菜单)也是弹出后 stopPropagation。
                const act = actionEl.dataset.action || "";
                if (act === "more" || act === "mount-menu") e.stopPropagation();
                runToolbarAction(act);
            };
            self._actionHandler = actionHandler;
            const toolbarEl = self.element.querySelector(".syfe-mtree__toolbar") as HTMLElement;
            // 结构/样式/行为走公共面板工具栏组件(横向滚动 + 右缘固定「更多」按钮阴影自适应);
            // 按钮渲染与配置仍是本面板自己的事
            const toolbar = mountPanelToolbar(toolbarEl);
            self._toolbar = toolbar;
            toolbarEl.addEventListener("click", actionHandler);
            // 属性挂载按钮：左键切换开关，右键打开属性挂载设置（配置按哪些属性挂载）
            toolbarEl.addEventListener("contextmenu", (e: MouseEvent) => {
                const actionEl = (e.target as HTMLElement).closest('[data-action="prop-mount"]') as HTMLElement | null;
                if (!actionEl) return;
                e.preventDefault();
                e.stopPropagation();
                openPropertyMountDialog();
            });

            // ===== 顶栏按钮渲染(配置驱动)=====
            // 同步先按默认顺序画一遍(面板打开立即可用),配置异步读回来再校正
            let toolbarCfg: TreeToolbarCfg = {order: [], hidden: [...MENU_ONLY_DEFAULTS], ver: TOOLBAR_CFG_VERSION};
            const renderToolbar = () => {
                const order = resolvedOrder(toolbarCfg);
                const hidden = new Set(toolbarCfg.hidden.filter(k => k !== TOOLBAR_FIXED));
                const mobile = isMobileFrontend();
                // 「移动端禁用编辑」只在移动端顶部显示;桌面不占一个图标位
                const visible = order.filter(k => !hidden.has(k) && (k !== "readonly" || mobile));
                // 首尾按钮打 auto-margin 标记:按钮组在放得下时居中,
                // 溢出时 auto margin 自动归零,横向滚动仍从左起(标准 flex 居中方案)
                const first = visible[0];
                const last = visible[visible.length - 1];
                toolbarEl.innerHTML = visible
                    .map(k => {
                        const b = byKey(k)!;
                        // 「更多」固定贴到工具栏最右侧（单独用 margin-left:auto 顶到右缘），不参与居中首尾边距
                        const edge = k === TOOLBAR_FIXED
                            ? " syfe-toolbar__pin-right"
                            : (k === first ? " syfe-toolbar__edge-start" : (k === last ? " syfe-toolbar__edge-end" : ""));
                        // 拖拽模式/类型视图/移动端只读的开启态要跟着画(重绘配置后不丢);
                        // 引用关系按钮始终显示,开关关闭时点击给提示(见 runRelationAction)
                        const ro = k === "readonly" && (plugin as any).config?.mobileDefaultReadOnly === true;
                        const pm = k === "prop-mount" && propMountEnabled();
                        const icon = k === "readonly" ? (ro ? "iconUnlock" : "iconLock") : b.icon;
                        const label = k === "readonly"
                            ? (ro ? "移动端编辑" : "移动端禁用编辑")
                            : (k === "prop-mount"
                                ? `属性挂载：${pm ? "已开启" : "已关闭"}（左键切换，右键设置属性）`
                                : b.label);
                        const on = ((k === "drag-mode" && dragMode) || (k === "type-view" && typeViewOn) || ro || pm)
                            ? " syfe-mtree__icon--on" : "";
                        // block__icon--show:思源 3.8.8 起顶栏图标默认 opacity:0、悬停容器才浮现,
                        // 加官方常显修饰类让按钮始终可见
                        return `<span class="block__icon block__icon--show ariaLabel${edge}${on}" data-${b.attr}="${b.value}" aria-label="${label}" data-position="north"><svg><use xlink:href="#${icon}"></use></svg></span>`;
                    })
                    .join("");
                toolbar.refresh();
            };
            renderToolbar();
            void loadBlockDisplayModes(plugin as any);
            void loadToolbarCfg(plugin as any).then((cfg) => {
                toolbarCfg = cfg;
                renderToolbar();
            });
            const persistToolbar = async () => {
                await saveToolbarCfg(plugin as any, toolbarCfg);
                renderToolbar();
            };

            // ===== 编辑工具栏面板:勾选显示 + ↑↓ 排序,改动即时生效并持久化 =====
            const openToolbarEditor = () => {
                const dlg = new Dialog({
                    title: "编辑工具栏",
                    width: "460px",
                    content: `<div class="syfe-tbedit">
                        <div class="syfe-tbedit__hint">开关开 = 显示在顶栏(不进「更多」);开关关 = 收进「更多」菜单(不占顶栏)。拖动行(或 ↑↓)调整顺序,「更多」菜单里的按钮同样按此配置;「更多」本身固定在顶栏最右侧。改动即时生效。</div>
                        <div class="syfe-tbedit__rows"></div>
                        <div class="syfe-tbedit__bar">
                            <button class="b3-button b3-button--text" data-act="reset">恢复默认</button>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--cancel" data-act="close">完成</button>
                        </div>
                    </div>`,
                });
                const rowsEl = dlg.element.querySelector(".syfe-tbedit__rows") as HTMLElement;
                const draw = () => {
                    const order = resolvedOrder(toolbarCfg).filter(k => k !== "readonly" || isMobileFrontend());
                    const hidden = new Set(toolbarCfg.hidden);
                    rowsEl.innerHTML = order.map((k, i) => {
                        const b = byKey(k)!;
                        const fixed = k === TOOLBAR_FIXED;
                        const check = fixed
                            ? `<input type="checkbox" class="b3-switch" disabled checked title="编辑入口,固定在顶栏">`
                            : `<input type="checkbox" class="b3-switch" data-act="toggle" title="开 = 顶栏;关 = 收进「更多」" ${hidden.has(k) ? "" : "checked"}>`;
                        return `<div class="syfe-tbedit__row" data-key="${k}" draggable="${fixed ? "false" : "true"}">
                            ${check}
                            <svg class="syfe-tbedit__icon"><use xlink:href="#${b.icon}"></use></svg>
                            <span class="syfe-tbedit__label">${b.label}${b.attr === "rel-action" ? ' <span class="syfe-tbedit__tag">引用关系</span>' : ""}</span>
                            <span class="fn__flex-1"></span>
                            <button class="b3-button b3-button--icon" data-act="up" ${fixed || i === 0 ? "disabled" : ""} title="上移"><svg><use xlink:href="#iconUp"></use></svg></button>
                            <button class="b3-button b3-button--icon" data-act="down" ${fixed || i === order.length - 1 ? "disabled" : ""} title="下移"><svg><use xlink:href="#iconDown"></use></svg></button>
                        </div>`;
                    }).join("");
                };
                const commit = () => {
                    toolbarCfg.order = resolvedOrder(toolbarCfg);
                    toolbarCfg.hidden = [...hiddenSet()];
                    void persistToolbar();
                    draw();
                };
                const hiddenSet = () => new Set(toolbarCfg.hidden.filter(k => k !== TOOLBAR_FIXED));

                // 拖动排序:HTML5 DnD。dragover 只做视觉指示不重绘(重绘会掐断拖拽源),
                // drop 时按落点前/后半行插入,commit + 重绘
                let dragKey: string | null = null;
                const clearDragover = () => {
                    rowsEl.querySelectorAll(".syfe-tbedit__row").forEach(r => {
                        r.classList.remove("syfe-tbedit__row--dragover-before", "syfe-tbedit__row--dragover-after");
                    });
                };
                rowsEl.addEventListener("dragstart", (e) => {
                    const row = (e.target as HTMLElement).closest(".syfe-tbedit__row") as HTMLElement | null;
                    if (!row) return;
                    dragKey = row.dataset.key || null;
                    if (dragKey === TOOLBAR_FIXED) {
                        dragKey = null;
                        e.preventDefault();
                        return;
                    }
                    row.classList.add("syfe-tbedit__row--dragging");
                    try {
                        e.dataTransfer!.effectAllowed = "move";
                        e.dataTransfer!.setData("text/plain", dragKey || "");
                    } catch {
                        // 合成事件可能没有 dataTransfer 内容,不影响本地排序
                    }
                });
                rowsEl.addEventListener("dragover", (e) => {
                    if (!dragKey) return;
                    const row = (e.target as HTMLElement).closest(".syfe-tbedit__row") as HTMLElement | null;
                    if (!row || row.dataset.key === dragKey) return;
                    e.preventDefault();
                    e.dataTransfer!.dropEffect = "move";
                    const r = row.getBoundingClientRect();
                    const before = e.clientY < r.top + r.height / 2;
                    clearDragover();
                    row.classList.add(before ? "syfe-tbedit__row--dragover-before" : "syfe-tbedit__row--dragover-after");
                });
                rowsEl.addEventListener("drop", (e) => {
                    if (!dragKey) return;
                    const row = (e.target as HTMLElement).closest(".syfe-tbedit__row") as HTMLElement | null;
                    if (!row) return;
                    e.preventDefault();
                    const targetKey = row.dataset.key || "";
                    clearDragover();
                    if (targetKey && targetKey !== dragKey) {
                        const r = row.getBoundingClientRect();
                        const before = e.clientY < r.top + r.height / 2;
                        const order = resolvedOrder(toolbarCfg);
                        order.splice(order.indexOf(dragKey), 1);
                        let to = order.indexOf(targetKey);
                        if (!before) to += 1;
                        order.splice(to, 0, dragKey);
                        toolbarCfg.order = order;
                        commit();
                    }
                    dragKey = null;
                });
                rowsEl.addEventListener("dragend", () => {
                    dragKey = null;
                    clearDragover();
                    rowsEl.querySelectorAll(".syfe-tbedit__row--dragging").forEach(r => r.classList.remove("syfe-tbedit__row--dragging"));
                });

                rowsEl.addEventListener("click", (e) => {
                    const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
                    const row = (e.target as HTMLElement).closest(".syfe-tbedit__row") as HTMLElement | null;
                    if (!btn || !row) return;
                    const act = btn.dataset.act;
                    const key = row.dataset.key || "";
                    const order = resolvedOrder(toolbarCfg);
                    const i = order.indexOf(key);
                    if (act === "up" && i > 0) {
                        order.splice(i, 1);
                        order.splice(i - 1, 0, key);
                        toolbarCfg.order = order;
                    } else if (act === "down" && i >= 0 && i < order.length - 1) {
                        order.splice(i, 1);
                        order.splice(i + 1, 0, key);
                        toolbarCfg.order = order;
                    } else {
                        return;
                    }
                    commit();
                });
                rowsEl.addEventListener("change", (e) => {
                    const input = e.target as HTMLInputElement;
                    if (!input || input.dataset.act !== "toggle") return;
                    const row = input.closest(".syfe-tbedit__row") as HTMLElement | null;
                    const key = row?.dataset.key || "";
                    if (!key || key === TOOLBAR_FIXED) return;
                    const hidden = hiddenSet();
                    if (input.checked) hidden.delete(key);
                    else hidden.add(key);
                    toolbarCfg.hidden = [...hidden];
                    commit();
                });
                dlg.element.addEventListener("click", (e) => {
                    const btn = (e.target as HTMLElement).closest("[data-act]") as HTMLElement | null;
                    if (!btn) return;
                    if (btn.dataset.act === "close") dlg.destroy();
                    else if (btn.dataset.act === "reset") {
                        toolbarCfg = {order: [], hidden: [...MENU_ONLY_DEFAULTS], ver: TOOLBAR_CFG_VERSION};
                        void persistToolbar();
                        draw();
                    }
                });
                draw();
            };
            // 关系树的 5 个按钮在**工具栏**里(与原虚拟树同一位置),而上面的 actionHandler
            // 绑在工具栏上、只处理 [data-action];这里补一个监听处理 [data-rel-action]。
            // 注意:不能只靠 scrollEl 的委托 —— 工具栏不在滚动容器内,事件到不了那里。
            const relActionHandler = (e: MouseEvent) => {
                const el = (e.target as HTMLElement).closest("[data-rel-action]") as HTMLElement | null;
                if (!el) return;
                e.stopPropagation();
                runRelationAction(el.dataset.relAction || "");
            };
            self._relActionHandler = relActionHandler;
            toolbarEl.addEventListener("click", relActionHandler);

            // 顶栏改为横向滚动后,原「窄面板折叠进更多」逻辑已移除(不再按宽度藏按钮)

            // 挂载结构变化(任意入口挂载/取消)时自动重绘。
            // 关系树的根就是挂载的思源文档,所以挂载一变,根集合也变了,必须重建(不只是重绘):
            // 挂载结构先画出来(不等 SQL),关系树随后静默重建、完成后补渲染一次
            const changedHandler = () => {
                render();
                if (relationEnabled()) ensureRelationTree(true);
            };
            self._changedHandler = changedHandler;
            window.addEventListener(MOUNT_TREE_CHANGED_EVENT, changedHandler);

            // 文件系统/文档结构变动(来自 refreshFileTrees;switch-protyle 切文档防抖后也会派发)
            // → 静默刷新已展开的子项列表:数据有变化才重绘;数据没变但"当前文档"高亮变了
            //   也补一次轻量重绘(内容不变、无加载帧,不闪)。
            // 不再清空全部缓存全量重绘 —— 否则每次切文档整棵树回退"加载中"再重载,
            // 看起来就是面板时不时闪烁。手动刷新按钮仍是全量清缓存重绘。
            let lastHighlightKey: string | null = null;
            const filesChangedHandler = () => {
                void silentRefreshExpanded().then((changed) => {
                    const hk = (currentDocRootId() || "") + "|" + (currentFilePath() || "");
                    const highlightMoved = lastHighlightKey !== null && hk !== lastHighlightKey;
                    lastHighlightKey = hk;
                    if (changed || highlightMoved) render();
                });
            };
            self._filesChangedHandler = filesChangedHandler;
            window.addEventListener("syfe:files-changed", filesChangedHandler);

            // 内核文档结构广播(外部 API 建的文档,如浏览器插件网页标注):上面的刷新链路
            // 只覆盖插件自身操作(syfe:files-changed)与 switch-protyle,外部 create/removeDoc
            // 不会到达 → 折叠的 sydoc 缓存永不失效、展开的也不重取,新文档要收起再展开才出现。
            // create 按父目录推导缓存键重取;removeDoc 扫描缓存命中含被删文档的目录键。
            const refreshDocCacheKey = (key: string): Promise<boolean> => {
                const loader = loaderForKey(key);
                if (!loader) return Promise.resolve(false);
                return loader().then((list) => {
                    const changed = JSON.stringify(self._cache!.get(key)) !== JSON.stringify(list);
                    self._cache!.set(key, list);
                    return changed;
                }).catch(() => false);
            };
            const kernelWsHandler = (e: any) => {
                const cmd = String(e?.detail?.cmd || "");
                if (cmd === "create") {
                    const data = e.detail?.data || {};
                    const p = String(data.path || "");
                    const boxId = String(data.box?.id || "");
                    if (!p.endsWith(".sy") || !boxId) return;
                    // 文档 .sy 路径每段都是文档 id:新建中间层目录时可见变化在**祖先层**
                    // (如标注流程 /网页标注/<域名>/<标题>,新域名出现在 网页标注 层),
                    // 只刷直接父层会漏 → 祖先各级 + 笔记本根都试一遍(无缓存的键零请求)
                    const segs = p.split("/").filter(Boolean);
                    const keys: string[] = [];
                    for (let i = 0; i < segs.length - 1; i++) {
                        keys.push("d:sydoc://" + segs[i].replace(/\.sy$/i, ""));
                    }
                    keys.push("d:sydoc://nb/" + boxId);
                    const jobs = keys
                        .filter(k => self._cache!.has(k) || self._expanded!.has(k))
                        .map(refreshDocCacheKey);
                    if (jobs.length) {
                        void Promise.all(jobs).then((results) => {
                            if (results.some(Boolean)) render();
                        });
                    }
                } else if (cmd === "removeDoc") {
                    const rawIds = e.detail?.data?.ids;
                    if (!Array.isArray(rawIds) || rawIds.length === 0) return;
                    const idSet = new Set(rawIds.map((v: any) => String(v)));
                    const jobs: Promise<boolean>[] = [];
                    for (const key of Array.from(self._cache!.keys())) {
                        if (!key.startsWith("d:sydoc://")) continue;
                        const list = self._cache!.get(key) as DirEntry[] | undefined;
                        if (!Array.isArray(list)) continue;
                        if (!list.some((en: DirEntry) => String(en.path || "").startsWith("sydoc://")
                            && idSet.has(String(en.path).slice(VIRTUAL_PREFIX.length)))) continue;
                        jobs.push(refreshDocCacheKey(key));
                    }
                    if (jobs.length) {
                        void Promise.all(jobs).then((results) => {
                            if (results.some(Boolean)) render();
                        });
                    }
                }
            };
            self._kernelWsHandler = kernelWsHandler;
            self._pluginRef = plugin;
            plugin.eventBus.on("ws-main", kernelWsHandler);

            // 标签数据变化(新建/删除标签、文件加标签)→ 刷新 chip 行与筛选结果
            const tagsChangedHandler = () => {
                renderChips();
                render();
            };
            self._tagsChangedHandler = tagsChangedHandler;
            window.addEventListener(TAGS_CHANGED_EVENT, tagsChangedHandler);

            // 同步任务增删/修改 → 重算覆盖范围,刷新行末圆点
            const syncTasksChangedHandler = () => render();
            self._syncTasksChangedHandler = syncTasksChangedHandler;
            window.addEventListener(SYNC_TASKS_CHANGED_EVENT, syncTasksChangedHandler);

            // 引用关系树 / 属性挂载:开关或属性配置变化(设置保存时派发)→ 重建或清空
            const relationToggleHandler = () => {
                ensurePropertyGraph(propMountEnabled());
                ensureRelationTree(relationEnabled());
                renderToolbar();
                render();
            };
            self._relationHandler = relationToggleHandler;
            window.addEventListener(SYFE_RELATION_TREE_CHANGED_EVENT, relationToggleHandler);

            // 引用关系树 / 属性挂载:内容变动后自动重建(防抖,避免连续操作时反复查 SQL)
            // 复用 refreshFileTrees() 派发的 syfe:files-changed —— 思源文档的
            // 新建/重命名/删除/移动都会走到那里(editor 目前没有独立的 docs-changed 事件)
            let relationTimer: number | undefined;
            const relationRebuildHandler = () => {
                if (!relationEnabled() && !propMountEnabled()) return;
                if (relationTimer) window.clearTimeout(relationTimer);
                relationTimer = window.setTimeout(() => {
                    // 不重置 relationLoaded:ensureRelationTree(true) 会保留旧树静默重建
                    // (置 false 会让重建期间整树回退"加载中"再重载,即闪烁)
                    if (propMountEnabled()) ensurePropertyGraph(true);
                    if (relationEnabled()) ensureRelationTree(true);
                    else render();
                }, 1500);
            };
            self._relationRebuildHandler = relationRebuildHandler;
            window.addEventListener("syfe:files-changed", relationRebuildHandler);

            // 首次渲染:开关开启时建关系树 / 属性挂载图(懒加载,只查一次)
            ensureRelationTree();
            ensurePropertyGraph();
            render();

            // ===== 拖拽排序事件:自动挂载行(挂在滚动容器上,与行点击委托同一套模式)=====
            const autoDragStart = (e: DragEvent) => {
                if (!dragMode) return;
                if (filterOn) return;
                const el = (e.target as HTMLElement).closest(".syfe-mtree__row--auto") as HTMLElement | null;
                const docId = el?.dataset.relDoc;
                const parent = el?.dataset.autoParent;
                if (!el || !docId || !parent) return;
                dragAutoParent = parent;
                dragAutoDocId = docId;
                el.classList.add("syfe-mtree__row--dragging");
                try {
                    e.dataTransfer?.setData("text/plain", docId);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                } catch {
                    // ignore
                }
            };
            const autoDragOver = (e: DragEvent) => {
                if (!dragAutoDocId) return;
                const el = (e.target as HTMLElement).closest(".syfe-mtree__row--auto") as HTMLElement | null;
                const docId = el?.dataset.relDoc;
                if (!el || !docId || docId === dragAutoDocId) return;
                // 只有同一父文档下的自动挂载行能排
                if (el.dataset.autoParent !== dragAutoParent) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                const rect = el.getBoundingClientRect();
                const pos: "before" | "after" = (e.clientY - rect.top) < rect.height / 2 ? "before" : "after";
                if (dragAutoOverDocId !== docId || dragAutoPos !== pos) {
                    dragAutoOverDocId = docId;
                    dragAutoPos = pos;
                    clearMountDragMarks();
                    el.classList.add(dragAutoPos === "before"
                        ? "syfe-mtree__row--dragover-before"
                        : "syfe-mtree__row--dragover-after");
                }
            };
            const autoDrop = (e: DragEvent) => {
                const parent = dragAutoParent;
                const src = dragAutoDocId;
                const dst = dragAutoOverDocId;
                const pos = dragAutoPos;
                dragAutoParent = null;
                dragAutoDocId = null;
                dragAutoOverDocId = null;
                clearMountDragMarks();
                if (!parent || !src || !dst || src === dst) return;
                e.preventDefault();
                // 兄弟顺序 = 当前展示顺序(从 DOM 收集,含已应用的 customOrder)
                const siblingIds = Array.from(
                    listEl.querySelectorAll(`.syfe-mtree__row--auto[data-auto-parent="${CSS.escape(parent)}"]`),
                ).map(el => (el as HTMLElement).dataset.relDoc || "").filter(Boolean);
                void reorderAutoChildren(parent, siblingIds, src, dst, pos).then(() => render());
            };
            const autoDragEnd = () => {
                dragAutoParent = null;
                dragAutoDocId = null;
                dragAutoOverDocId = null;
                clearMountDragMarks();
                listEl.querySelectorAll(".syfe-mtree__row--dragging").forEach((el) => {
                    el.classList.remove("syfe-mtree__row--dragging");
                });
            };

            // ===== 拖拽排序事件:挂载项 =====
            const mountDragStart = (e: DragEvent) => {
                // 未开启拖拽模式:一律不可拖(与 draggable 属性双保险)
                if (!dragMode) return;
                // 标签筛选时行与行之间夹着被过滤掉的兄弟,重排结果不直观 → 不允许拖
                if (filterOn) return;
                const el = (e.target as HTMLElement).closest(".syfe-mtree__row--mount") as HTMLElement | null;
                const uid = el?.dataset.mountUid;
                if (!el || !uid) return;
                dragMountUid = uid;
                el.classList.add("syfe-mtree__row--dragging");
                try {
                    e.dataTransfer?.setData("text/plain", uid);
                    if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
                } catch {
                    // ignore
                }
            };
            const mountDragOver = (e: DragEvent) => {
                if (!dragMountUid) return;
                const el = (e.target as HTMLElement).closest(".syfe-mtree__row--mount") as HTMLElement | null;
                const uid = el?.dataset.mountUid;
                if (!el || !uid || uid === dragMountUid) return;
                // 只有同一父节点下的兄弟能排;不同父直接放过(不改光标也不画指示线)
                if (getParentUid(dragMountUid) !== getParentUid(uid)) return;
                e.preventDefault();
                if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
                // 上半 → 插到它之前;下半 → 插到它之后
                const rect = el.getBoundingClientRect();
                const pos: "before" | "after" = (e.clientY - rect.top) < rect.height / 2 ? "before" : "after";
                if (dragOverMountUid !== uid || dragOverPos !== pos) {
                    dragOverMountUid = uid;
                    dragOverPos = pos;
                    renderMountDragOver();
                }
            };
            const mountDrop = (e: DragEvent) => {
                const src = dragMountUid;
                const dst = dragOverMountUid;
                const pos = dragOverPos;
                dragMountUid = null;
                dragOverMountUid = null;
                clearMountDragMarks();
                if (!src || !dst || src === dst) return;
                e.preventDefault();
                void reorderMountItem(src, dst, pos).then(() => render());
            };
            const mountDragEnd = () => {
                dragMountUid = null;
                dragOverMountUid = null;
                clearMountDragMarks();
                listEl.querySelectorAll(".syfe-mtree__row--dragging").forEach((el) => {
                    el.classList.remove("syfe-mtree__row--dragging");
                });
            };
            // destroy() 里按同样的表反注册,避免重复粘监听(手动挂载行 + 自动挂载行)
            self._mountDragHandlers = [
                ["dragstart", mountDragStart as (e: Event) => void],
                ["dragover", mountDragOver as (e: Event) => void],
                ["drop", mountDrop as (e: Event) => void],
                ["dragend", mountDragEnd as (e: Event) => void],
                ["dragstart", autoDragStart as (e: Event) => void],
                ["dragover", autoDragOver as (e: Event) => void],
                ["drop", autoDrop as (e: Event) => void],
                ["dragend", autoDragEnd as (e: Event) => void],
            ];
            for (const [evt, fn] of self._mountDragHandlers) {
                scrollEl.addEventListener(evt, fn);
            }
}

export function mountTreePanelDestroy(self: MountTreeDockInstance): void {
          if (self._treeTooltip) {
                self._treeTooltip.destroy();
                self._treeTooltip = undefined;
            }
          if (self._scrollEl && self._clickHandler) {
                self._scrollEl.removeEventListener("click", self._clickHandler);
            }
            if (self._scrollEl && self._dblClickHandler) {
                self._scrollEl.removeEventListener("dblclick", self._dblClickHandler);
            }
            if (self._scrollEl && self._auxClickHandler) {
                self._scrollEl.removeEventListener("auxclick", self._auxClickHandler);
            }
            if (self._scrollEl && self._contextHandler) {
                self._scrollEl.removeEventListener("contextmenu", self._contextHandler);
            }
            if (self._changedHandler) {
                window.removeEventListener(MOUNT_TREE_CHANGED_EVENT, self._changedHandler);
            }
            if (self._filesChangedHandler) {
                window.removeEventListener("syfe:files-changed", self._filesChangedHandler);
                self._filesChangedHandler = undefined;
            }
            if (self._kernelWsHandler) {
                try {
                    self._pluginRef?.eventBus.off("ws-main", self._kernelWsHandler);
                } catch {
                    // 宿主已卸载时忽略
                }
                self._kernelWsHandler = undefined;
                self._pluginRef = undefined;
            }
            if (self._tagsChangedHandler) {
                window.removeEventListener(TAGS_CHANGED_EVENT, self._tagsChangedHandler);
                self._tagsChangedHandler = undefined;
            }
            if (self._syncTasksChangedHandler) {
                window.removeEventListener(SYNC_TASKS_CHANGED_EVENT, self._syncTasksChangedHandler);
                self._syncTasksChangedHandler = undefined;
            }
            if (self._relationHandler) {
                window.removeEventListener(SYFE_RELATION_TREE_CHANGED_EVENT, self._relationHandler);
                self._relationHandler = undefined;
            }
            if (self._relationRebuildHandler) {
                window.removeEventListener("syfe:files-changed", self._relationRebuildHandler);
                self._relationRebuildHandler = undefined;
            }
            if (self._folderLocateHandler) {
                window.removeEventListener("syfe:mount-tree-locate-folder", self._folderLocateHandler);
                self._folderLocateHandler = undefined;
            }
            if (self._locateMountHandler) {
                window.removeEventListener("syfe:mount-tree-locate", self._locateMountHandler);
                self._locateMountHandler = undefined;
            }
            if (self._docLocateHandler) {
                window.removeEventListener("syfe:mount-tree-locate-doc", self._docLocateHandler);
                self._docLocateHandler = undefined;
            }
            if (self._scrollEl && self._mountDragHandlers) {
                for (const [evt, fn] of self._mountDragHandlers) {
                    self._scrollEl.removeEventListener(evt, fn);
                }
            }
            self._mountDragHandlers = undefined;
            if (self._previewRO) {
                self._previewRO.disconnect();
                self._previewRO = undefined;
            }
            if (self._previewCleanup) {
                try { self._previewCleanup(); } catch { /* 面板销毁时忽略清理异常 */ }
                self._previewCleanup = undefined;
            }
            self._listEl = undefined;
            self._scrollEl = undefined;
            self._clickHandler = undefined;
            self._dblClickHandler = undefined;
            self._auxClickHandler = undefined;
            self._contextHandler = undefined;
            if (self._toolbar) {
                self._toolbar.destroy();
                self._toolbar = undefined;
            }
            if (self._actionHandler) {
                const tb = self.element.querySelector('.syfe-mtree__toolbar') as HTMLElement | null;
                if (tb) tb.removeEventListener("click", self._actionHandler);
            }
            if (self._relActionHandler) {
                const tb = self.element.querySelector('.syfe-mtree__toolbar') as HTMLElement | null;
                if (tb) tb.removeEventListener("click", self._relActionHandler);
            }
            self._relActionHandler = undefined;
            self._actionHandler = undefined;
            self._changedHandler = undefined;
            self._rows = undefined;
            self._expanded = undefined;
            self._cache = undefined;
            self._loading = undefined;
            self._prefetchFailed = undefined;
            self._nbIcons = undefined;
}
