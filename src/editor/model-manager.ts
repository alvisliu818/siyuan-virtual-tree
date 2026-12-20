import * as monaco from "monaco-editor";
import {showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {nativeStat} from "../api/native-fs";
import {getLanguageByPath} from "./monaco";
import {isKernelPath, isSydocPath, docIdOfSydoc, isSyFilePath} from "../utils/path";
import {exportDocMarkdown} from "../api/block-io";
import {isVersionOnWriteEnabled, shouldSnapshotOnClose, recordVersion} from "../version-control/file-versions";
import {captureWriteBaseline} from "../version-control/version-on-write";

// 活动编辑面内容提供者:live 模式(CM6 / 结构化 / Vditor)的可编辑内容可能尚未同步到
// Monaco model,定时快照与关闭页签快照需读取当前编辑面而不是旧的 model 内容。
const liveContentProviders = new Map<string, () => string>();

export function setLiveContentProvider(path: string, provider: (() => string) | null): void {
    if (!path) return;
    if (provider) liveContentProviders.set(path, provider);
    else liveContentProviders.delete(path);
}

// 取文件当前内容:优先活动编辑面提供者,回退 Monaco model;都不存在返回 null
export function getCurrentContent(path: string): string | null {
    const provider = liveContentProviders.get(path);
    if (provider) {
        try {
            const value = provider();
            if (typeof value === "string") return value;
        } catch {
            // 编辑面已销毁或尚未就绪:回退 model
        }
    }
    const model = models.get(path);
    return model ? model.getValue() : null;
}

// 所有有未保存改动的文本模型(定时自动版本快照使用)
export function getDirtyModelValues(): Array<{path: string; content: string}> {
    const out: Array<{path: string; content: string}> = [];
    for (const [path, dirty] of dirtyMap) {
        if (!dirty) continue;
        const content = getCurrentContent(path);
        if (content !== null) out.push({path, content});
    }
    return out;
}

// path → Monaco 文本模型(同一文件多 Tab 共享)
const models = new Map<string, monaco.editor.ITextModel>();
// path → 正在加载中的 getModel(并发去重):快速双击/接管与点击委托叠加时,
// 两个页签会几乎同时调 getModel,而 readTextFile 是异步的 —— 第一个还没
// models.set,第二个就 models.get 未命中也跟着 createModel,monaco 抛
// "Cannot add model because it already exists"(实测:文档内链接接管打开即中招)
const inflight = new Map<string, Promise<monaco.editor.ITextModel>>();
// path → 是否有未保存修改
const dirtyMap = new Map<string, boolean>();
// path → 待跳转行号(搜索结果点击后,编辑器创建时消费)
const pendingReveals = new Map<string, number>();
// path → 上次落盘内容(相同则跳过写盘:data 下文件每次写入都会触发思源自动同步)
const lastSavedMap = new Map<string, string>();
// path → 文件在"我们认知里"的状态(首次加载/保存/重载时的 mtime+size)。
// 用来判断文件是否被思源之外的程序改过 —— 见 isChangedExternally。
const statMap = new Map<string, {mtimeMs: number; size: number}>();
// 保存完成监听器:settings.json 这类"配置文件型"文件要靠它做到"保存即生效"。
// 放在这里而不是各个页签里,是因为保存入口有多处(Ctrl+S、关闭确认、命令面板),
// 逐个埋点一定会漏。
const saveListeners = new Set<(path: string) => void>();
// 未保存状态变化监听器:底部保存状态指示器与未保存文件列表据此实时刷新
const dirtyListeners = new Set<() => void>();

/** 注册"某个文件已保存"回调(所有走 saveModel 的保存都会触发) */
export function onDidSaveModel(cb: (path: string) => void): () => void {
    saveListeners.add(cb);
    return () => saveListeners.delete(cb);
}

/** 注册"未保存文件集合发生变化"回调,返回注销函数 */
export function onDidChangeDirty(cb: () => void): () => void {
    dirtyListeners.add(cb);
    return () => dirtyListeners.delete(cb);
}

function notifyDirtyChanged(): void {
    dirtyListeners.forEach(cb => {
        try {
            cb();
        } catch (e) {
            console.warn("[syfe-model] 未保存状态回调出错:", e);
        }
    });
}

function uriForPath(path: string): monaco.Uri {
    // 内核路径(/data/...、/conf/... 等)走专用 scheme;工作空间外的系统绝对路径
    // (如 E:\HOME\BaiduSyncdisk)必须用 file:// 才能让 Monaco 正确解析盘符与反斜杠路径
    if (isKernelPath(path)) {
        return monaco.Uri.parse("siyuan://file" + path);
    }
    return monaco.Uri.file(path.replace(/\\/g, "/"));
}

// 获取或创建模型;不存在则从文件加载内容
export function getModel(path: string): Promise<monaco.editor.ITextModel> {
    // .sy 是思源原生文档(JSON 块树),绝不能由本插件的文本编辑器直接打开/改写
    if (isSyFilePath(path)) {
        return Promise.reject(new Error(".sy 是思源原生文档，请使用思源自己的编辑器打开；插件内编辑请改用 .md 文件"));
    }
    const existing = models.get(path);
    if (existing) return Promise.resolve(existing);
    // 同一路径正在加载:直接复用同一个 promise,避免并发 createModel 撞车
    const pending = inflight.get(path);
    if (pending) return pending;
    const p = (async () => {
        let content = "";
        try {
            try {
                // sydoc://<docId> 没有磁盘实体:只读导出 Markdown 占位(真正的
                // 文档视图在 md-tab 里走内核 blockDOM,不进三引擎、不落盘)
                if (isSydocPath(path)) {
                    content = (await exportDocMarkdown(docIdOfSydoc(path))).content;
                } else {
                    content = await readTextFile(path);
                }
            } catch (e) {
                console.error("[syfe-model] readTextFile failed:", (e as Error)?.stack || (e as Error)?.message || e);
                throw e;
            }
        } catch {
            // 读取失败(文件不存在等),使用空内容,允许新建后保存。
            // 只在「文件确实不在磁盘上」时标记:文件后来在外部被创建时,
            // syncExternalChange 借 missingFileModels 让模型重载(否则空模型
            // 缓存永不失效)。权限错误等文件仍在的失败不标记,避免误判成外部变更。
            if (!nativeStat(path)) missingFileModels.add(path);
            content = "";
        }
        // 兜底:await 期间别的路径可能已按同一 URI 建好 model(Map key 不同,
        // 如正/反斜杠两种形式),直接复用,不重复 createModel
        const uri = uriForPath(path);
        const byUri = monaco.editor.getModel(uri);
        if (byUri) {
            models.set(path, byUri);
            return byUri;
        }
        const model = monaco.editor.createModel(content, getLanguageByPath(path), uri);
        models.set(path, model);
        dirtyMap.set(path, false);
        lastSavedMap.set(path, content);
        recordStat(path);
        return model;
    })();
    inflight.set(path, p);
    p.finally(() => inflight.delete(path)).catch(() => {
        // 失败清理交给调用方;这里只保证不留死 promise
    });
    return p;
}

// 已存在的模型(不创建、不读盘):版本比较要拿"编辑器里的当前内容",
// 但文件没打开时不应该为此凭空建一个模型(会把 lastSavedMap/脏标记一起带出来)
export function peekModel(path: string): monaco.editor.ITextModel | null {
    return models.get(path) || null;
}

// 记下当前文件的 mtime+size 作为"已同步"基线
function recordStat(path: string): void {
    const st = nativeStat(path);
    if (st) statMap.set(path, st);
}

// 打开时文件不存在(getModel 静默空模型)的路径标记:文件后来在外部被创建时,
// 借"外部变更"通道让空模型重载,否则空模型缓存永不失效 —— 重开永远空编辑器
// (实测:探针 writeFileSync 后 openFile 的竞态即中招;用户侧对应"路径抄错后
// 补建文件"的场景)。
const missingFileModels = new Set<string>();

// 模型重载完成监听器:reloadModel 只改 Monaco 文本模型,挂载中的编辑面
// (CM6/Vditor/结构化内核都是创建时的 value 快照,Monaco 源码态的脏点也是
// 独立 UI)必须各自刷新。放在 model-manager 是因为触发入口有多处(再次点开
// 文件、文件树「刷新」),逐个埋点一定会漏。
const reloadListeners = new Set<(path: string) => void>();

/** 注册「某个文件的模型已从磁盘重载」回调,返回注销函数 */
export function onDidReloadModel(cb: (path: string) => void): () => void {
    reloadListeners.add(cb);
    return () => reloadListeners.delete(cb);
}

// 文件是否被思源之外的程序改过(外部编辑器、git 切换分支、脚本生成…)。
// 拿不到 stat(环境不支持/文件已删)时返回 false —— 宁可不刷新,也不能凭空覆盖用户内容。
export function isChangedExternally(path: string): boolean {
    // 曾因文件不存在挂了空模型:文件现在出现了 → 视为外部变更,触发重载
    if (missingFileModels.has(path) && nativeStat(path)) return true;
    const base = statMap.get(path);
    if (!base) return false;
    const now = nativeStat(path);
    if (!now) return false;
    return now.mtimeMs !== base.mtimeMs || now.size !== base.size;
}

export function isDirty(path: string): boolean {
    return dirtyMap.get(path) ?? false;
}

export function markDirty(path: string, dirty: boolean): void {
    const prev = dirtyMap.get(path) ?? false;
    if (prev === dirty && dirtyMap.has(path)) return;
    dirtyMap.set(path, dirty);
    notifyDirtyChanged();
}

/** 当前所有有未保存修改的文本模型路径(按首次标脏顺序) */
export function listDirtyModelPaths(): string[] {
    const out: string[] = [];
    for (const [path, dirty] of dirtyMap) {
        if (dirty && models.has(path)) out.push(path);
    }
    return out;
}

// 保存模型内容到文件(内容与上次落盘相同则跳过,避免无谓触发思源同步)
export async function saveModel(path: string): Promise<void> {
    // sydoc:// 是只读视图:内容只是内核块树的投影,写回文件既无意义也会损坏文档
    if (isSydocPath(path)) {
        markDirty(path, false);
        return;
    }
    if (isSyFilePath(path)) {
        markDirty(path, false);
        showMessage(".sy 是思源原生文档，不能由本插件直接保存；请使用思源自己的编辑器，或改用 .md 文件", 4000, "error");
        return;
    }
    const model = models.get(path);
    if (!model) return;
    const value = model.getValue();
    if (lastSavedMap.get(path) === value) {
        markDirty(path, false);
        return;
    }
    // 版本控制:写盘自动版本开启时由 writeFile 成功钩子记录「写盘前/写盘」,
    // 这里只把修改前的磁盘内容登记为基线;关闭时保留旧的「保存前」记录逻辑。
    const prevContent = lastSavedMap.get(path);
    if (typeof prevContent === "string") {
        if (isVersionOnWriteEnabled()) captureWriteBaseline(path, prevContent);
        else recordVersion(path, prevContent);
    }
    await writeFile(path, value);
    missingFileModels.delete(path);
    lastSavedMap.set(path, value);
    markDirty(path, false);
    recordStat(path);
    saveListeners.forEach(cb => {
        try {
            cb(path);
        } catch (e) {
            console.warn("[siyuan-file-editor] 保存回调出错:", e);
        }
    });
}

// 重新加载文件内容到已有模型(外部修改后刷新)。
// 返回是否真的重载成功:读盘失败时保持原样(并保留 missingFileModels 标记,
// 下次再打开仍能重试),调用方据此决定要不要提示「已重新加载」。
export async function reloadModel(path: string): Promise<boolean> {
    if (isSyFilePath(path)) return false;
    const model = models.get(path);
    if (!model) return false;
    let content = "";
    try {
        content = await readTextFile(path);
    } catch {
        return false;
    }
    // 内容没变就不 applyEdits —— 否则 Monaco 的 onDidChangeContent 会把页签
    // 误标脏(文件刚被外部创建、内容恰好为空时尤其容易撞上)。
    if (model.getValue() !== content) {
        model.applyEdits([{
            range: model.getFullModelRange(),
            text: content,
        }]);
    }
    missingFileModels.delete(path);
    markDirty(path, false);
    lastSavedMap.set(path, content);
    recordStat(path);
    reloadListeners.forEach(cb => {
        try {
            cb(path);
        } catch (e) {
            console.warn("[syfe-model] 重载回调出错:", e);
        }
    });
    return true;
}

// 放弃某个文件的未保存修改:还原为上次落盘内容并广播重载事件,
// 让 Markdown / 代码页签刷新编辑面、清掉脏点与页签标题前缀。
export function discardModelChanges(path: string): boolean {
    const model = models.get(path);
    if (!model || !isDirty(path)) return false;
    if (isSyFilePath(path) || isSydocPath(path)) return false;
    const saved = lastSavedMap.get(path) ?? "";
    if (model.getValue() !== saved) {
        model.applyEdits([{
            range: model.getFullModelRange(),
            text: saved,
        }]);
    }
    markDirty(path, false);
    reloadListeners.forEach(cb => {
        try {
            cb(path);
        } catch (e) {
            console.warn("[syfe-model] 放弃更改后的重载回调出错:", e);
        }
    });
    return true;
}

export function disposeModel(path: string, opts?: {silent?: boolean}): void {
    missingFileModels.delete(path);
    const model = models.get(path);
    if (model) {
        const wasDirty = isDirty(path);
        // 关闭页签快照:把关闭时的当前内容留作一条历史版本(与上一条相同会自动跳过)
        if (!opts?.silent && shouldSnapshotOnClose(path) && !isSydocPath(path) && !isSyFilePath(path)) {
            try {
                const value = getCurrentContent(path);
                if (value && value.length > 0) recordVersion(path, value, {kind: "auto", label: "关闭页签时快照"});
            } catch { /* 快照失败不影响关闭 */ }
        }
        model.dispose();
        models.delete(path);
        dirtyMap.delete(path);
        lastSavedMap.delete(path);
        statMap.delete(path);
        if (wasDirty) notifyDirtyChanged();
    }
}

export function disposeAll(): void {
    [...models.keys()].forEach(p => disposeModel(p, {silent: true}));
    models.forEach(m => m.dispose());
    models.clear();
    const hadDirty = dirtyMap.size > 0;
    dirtyMap.clear();
    pendingReveals.clear();
    lastSavedMap.clear();
    statMap.clear();
    missingFileModels.clear();
    if (hadDirty) notifyDirtyChanged();
    reloadListeners.clear();
    dirtyListeners.clear();
}

// 搜索结果跳转:设置待跳转行号
export function setPendingReveal(path: string, lineNo: number): void {
    pendingReveals.set(path, lineNo);
}

// 编辑器创建时消费待跳转行号
export function consumePendingReveal(path: string): number | null {
    const line = pendingReveals.get(path);
    if (line !== undefined) {
        pendingReveals.delete(path);
        return line;
    }
    return null;
}
