// 虚拟文档树/文件树右键「新建思源文档」:
// 在设置指定的笔记本(可带子路径)下创建思源文档。名字默认值:
//   - 右键的是文件且「与文件同名」开启 → 预填文件主名(去扩展名);
//   - 其余(文件夹 / 同名开关关闭)→ 留空由用户填。
// 目标位置在设置里配置(「文件与打开」页:目标笔记本 + 子路径),对话框里只展示与填名。
import {Dialog, openTab, showMessage} from "siyuan";
import {createDocWithMd, lsNotebooks, querySQL, getBlockAttrs, setBlockAttrs, getBlockInfo, getHPathByID, readDir, writeFile} from "../api/file";
import {buildSyfeContent, ensureSyfeAssociation} from "../api/syfe-link";
import {isMobileFrontend} from "../utils/platform";
import {addMountItem} from "../mount-tree";
import {joinPath, isSyFilePath, isSiyuanSyFilePath, syDocIdFromPath} from "../utils/path";

// 文件主名:去最后一个扩展名(".lock" 这类点开头隐藏文件整名保留)
export function fileBaseName(p: string): string {
    const b = p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;
    const i = b.lastIndexOf(".");
    return i > 0 ? b.slice(0, i) : b;
}

export interface NewDocTarget {
    notebook: string;
    notebookName: string;
    subPath: string;
    /** 父文档 ID:有值时就建在它下面,忽略 subPath */
    parentId?: string;
    /** 父文档的 HPath(以 / 开头),用于展示与拼路径 */
    parentHPath?: string;
}

// 解析设置里的目标位置:父文档优先;否则指定笔记本(不存在/已关时回退第一个未关闭笔记本)。
// 返回 null = 没有任何可用笔记本。
export async function resolveNewDocTarget(config: any): Promise<NewDocTarget | null> {
    let list: any[] = [];
    try {
        list = (await lsNotebooks()) || [];
    } catch {
        list = [];
    }
    const open = list.filter((n: any) => n && n.id && !n.closed);
    if (open.length === 0) return null;
    const conf = config || {};
    // 父文档模式:取它的所属笔记本与 HPath;取不到(已删/ID 写错)就静默退回笔记本模式
    const parentRaw = String(conf.newDocParentId || "").trim();
    if (parentRaw) {
        try {
            const info = await getBlockInfo(parentRaw);
            const box = String(info?.box || "");
            const hpath = String((await getHPathByID(parentRaw)) || "");
            if (box && hpath) {
                const nb = open.find((n: any) => n.id === box);
                return {
                    notebook: box,
                    notebookName: String(nb?.name || box),
                    subPath: "",
                    parentId: parentRaw,
                    parentHPath: hpath,
                };
            }
        } catch {
            // 父文档不可用:退回下面的笔记本模式
        }
    }
    const picked = open.find((n: any) => n.id === conf.newDocNotebook) || open[0];
    // 子路径:剥两端斜杠,保留用户写的 "a/b" 形态(内核 hpath 按段拼接)
    const sub = String(conf.newDocSubPath || "").replace(/^[\\/]+/, "").replace(/[\\/]+$/, "");
    return {notebook: picked.id, notebookName: String(picked.name || picked.id), subPath: sub};
}

// 目标路径的人类可读形态:父文档模式 = 父 HPath/名字;笔记本模式 = /子路径/名字
function targetHPath(target: NewDocTarget, name: string): string {
    if (target.parentId) return `${target.parentHPath || ""}/${name}`;
    return joinHPath(target.subPath, name);
}

// 在解析出的位置上建文档,返回新文档 id
async function createDocInTarget(target: NewDocTarget, name: string): Promise<string> {
    if (target.parentId) return await createDocWithMd(target.notebook, "/" + name, "", target.parentId);
    // 先逐级确保父级存在(见 ensureParentChain 注释),再以 parentID 挂到最深父级下
    const parentID = await ensureParentChain(target.notebook, target.subPath);
    return await createDocWithMd(target.notebook, "/" + name, "", parentID || undefined);
}

// hpath = 笔记本内人类可读路径,如 "/journal/读书笔记";subPath 为空时直接 "/名字"
function joinHPath(subPath: string, name: string): string {
    return "/" + (subPath ? subPath + "/" : "") + name;
}

// 逐级确保 subPath 的父级文档存在,返回最深父级 id(空串 = 直接建在笔记本根)。
// 为什么不用内核 createDocWithMd 的嵌套 hpath 自动建父级:3.8.9 内核该路径会撞上
// "document metadata is not ready"(上游 regression,父级不存在时才触发;单段创建
// 与 parentID 链式创建都正常)。逐级查存在→缺了才建,顺带避免内核生成 "xxx-1" 重名父级。
async function ensureParentChain(notebook: string, subPath: string): Promise<string> {
    let parentID = "";
    let hpath = "";
    for (const seg of subPath.split("/").map(s => s.trim()).filter(Boolean)) {
        hpath += "/" + seg;
        const esc = hpath.replace(/'/g, "''");
        let rows: any[] = [];
        try {
            rows = (await querySQL(`SELECT id FROM blocks WHERE type='d' AND box='${notebook.replace(/'/g, "''")}' AND hpath='${esc}'`)) || [];
        } catch {
            rows = [];
        }
        const hit = Array.isArray(rows) ? rows.find(r => r && r.id) : null;
        if (hit) {
            parentID = String(hit.id);
            continue;
        }
        const created = await createDocWithMd(notebook, hpath, "", parentID || undefined);
        if (!created) throw new Error(`无法创建父级文档 ${hpath}`);
        parentID = created;
    }
    return parentID;
}

// 来源路径 → 绝对路径:内核路径(/data/...、/conf 等)以工作空间根补全成真实文件系统
// 绝对路径(Windows 反斜杠形态);盘符原生路径原样返回。取不到 workspaceDir 时退回原值。
function toAbsoluteSourcePath(p: string): string {
    const raw = String(p || "").trim();
    if (!raw) return "";
    if (/^[A-Za-z]:[\\/]/.test(raw)) return raw;
    if (!raw.startsWith("/")) return raw;
    const ws = String((window as any).siyuan?.config?.system?.workspaceDir || "").trim();
    if (!ws) return raw;
    const norm = (s: string) => s.replace(/[\\/]+$/, "");
    return (norm(ws) + "/" + raw.replace(/^\/+/, "")).replace(/\//g, "\\");
}

// 把来源绝对路径追加为文档别名(alias 逗号分隔多值;已存在则不重复)。失败不抛:
// 别名是附加信息,创建本身已成功,静默降级并返回是否写上。
async function appendSourceAlias(docId: string, absPath: string): Promise<boolean> {
    try {
        const attrs = await getBlockAttrs(docId) || {};
        const existing = String(attrs["alias"] || "");
        const parts = existing.split(",").map(s => s.trim()).filter(Boolean);
        if (parts.includes(absPath)) return true;
        const merged = parts.concat(absPath).join(",");
        await setBlockAttrs(docId, {alias: merged});
        return true;
    } catch {
        return false;
    }
}

export async function openCreateSiyuanDocDialog(
    plugin: any,
    defaultName: string,
    sourcePath?: string,
    // 提供时,创建成功后把新文档挂载到该解析器给出的挂载项下(虚拟文档树右键场景,
    // 落点语义与挂载菜单一致:目录行=该文件夹下,文件行=fileMountTarget 设置决定)。
    // 解析失败/返回 null 时不挂载,创建本身不受影响。
    mountParent?: () => Promise<string | null>,
    // 挂载成功后回调(展开父挂载行让新文档可见;由面板注入)
    onMounted?: (parentUid: string) => void,
): Promise<void> {
    const target = await resolveNewDocTarget(plugin.config);
    if (!target) {
        showMessage("没有已打开的笔记本,无法新建思源文档", 3500, "error");
        return;
    }
    const locText = targetHPath(target, defaultName || "未命名文档");
    const absPath = toAbsoluteSourcePath(sourcePath || "");
    // 别名 = 绝对路径\文档名:文档名按路径段接在来源路径后(形如文档是它下面的文件),
    // 路径前缀稳定可 LIKE 反查;尾部文档名区分同源多文档
    const aliasHint = absPath ? `${absPath}\\${defaultName || "文档名"}` : "";
    const dialog = new Dialog({
        title: "新建思源文档",
        content: `
            <div class="b3-dialog__content">
                <div style="margin-bottom:6px;">文档名称</div>
                <input class="b3-text-field fn__block" id="syfe-newdoc-name" placeholder="未命名文档" value="${defaultName.replace(/"/g, "&quot;")}" />
                <div style="margin-top:8px;font-size:12px;opacity:.7;">创建到:${target.notebookName} ${target.parentId ? (target.parentHPath || "") : (target.subPath ? "/ " + target.subPath : "")}(目标位置可在设置 →「文件与打开」→「新建思源文档」中修改)</div>
                <div class="syfe-newdoc__preview" style="margin-top:4px;font-size:12px;opacity:.55;">${locText}</div>
                ${aliasHint ? `<div class="syfe-newdoc__alias" style="margin-top:4px;font-size:12px;opacity:.55;">创建后设置别名:${aliasHint.replace(/"/g, "&quot;")}</div>` : ""}
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-newdoc-cancel">取消</button>
                <button class="b3-button b3-button--text" id="syfe-newdoc-ok">创建</button>
            </div>`,
        width: "480px",
    });
    const inputEl = dialog.element.querySelector("#syfe-newdoc-name") as HTMLInputElement;
    const previewEl = dialog.element.querySelector(".syfe-newdoc__preview") as HTMLElement;
    const close = () => dialog.destroy();

    const submit = async () => {
        const name = inputEl.value.trim();
        if (!name) {
            showMessage("请填写文档名称", 2000, "error");
            return;
        }
        const hpath = targetHPath(target, name);
        try {
            const id = await createDocInTarget(target, name);
            close();
            if (!id) {
                showMessage(`创建失败:内核未返回文档 id(${hpath})`, 3500, "error");
                return;
            }
            // 别名 = 绝对路径\文档名(文件/文件夹与思源文档的双向映射);写失败不影响创建结果
            let aliasNote = "";
            if (absPath) {
                const aliasValue = absPath.replace(/[\\/]+$/, "") + "\\" + name;
                aliasNote = (await appendSourceAlias(String(id), aliasValue)) ? ",别名=路径\\文档名" : "(别名写入失败)";
            }
            // 自动挂载到虚拟文档树(落点由右键行的显示父链 + 落点设置决定);失败不影响创建
            let mountNote = "";
            if (mountParent) {
                try {
                    const uid = await mountParent();
                    if (uid) {
                        const added = await addMountItem(plugin, {kind: "doc", name, targetId: String(id)}, uid);
                        if (added) {
                            mountNote = ",已挂载到虚拟文档树";
                            onMounted?.(uid);
                        }
                    }
                } catch {}
            }
            showMessage(`已创建思源文档:${hpath}${aliasNote}${mountNote}`, 3000, "info");
        } catch (e) {
            showMessage(`创建思源文档失败: ${e}`, 3500, "error");
        }
    };

    // 名字变化时同步预览路径
    inputEl.addEventListener("input", () => {
        const name = inputEl.value.trim() || "未命名文档";
        previewEl.textContent = targetHPath(target, name);
    });
    inputEl.addEventListener("keydown", (e: KeyboardEvent) => {
        if (e.key === "Enter") {
            e.preventDefault();
            void submit();
        }
    });
    dialog.element.querySelector("#syfe-newdoc-ok")!.addEventListener("click", () => void submit());
    dialog.element.querySelector("#syfe-newdoc-cancel")!.addEventListener("click", close);
    inputEl.focus();
    // 有默认名时全选,直接输入即覆盖
    if (defaultName) inputEl.select();
}

// ===== 新建思源文档链接(.sylink) =====
// 右键文件夹:先在设置指定的位置(父文档优先,否则笔记本 + 子路径)建一篇思源文档,
// 再在那个文件夹里生成一个 .sylink 指向它。双击 .sylink 由托盘编译的无窗启动器接手:
// 记下文件被粘贴到的位置(回写块属性),再用 siyuan://blocks/<id> 打开文档。
// 文件名取文档名(Windows 非法字符替换为 _),重名自动加 " (2)"。

// 思源 3.9 内核的 putFile 路径校验会拒绝大量标点(3.9.0 的 #14658):
// 括号、方括号、花括号、# ! $ % & ; ' ~ = 等都会直接返回 invalid file path。
// 这里按“只保留字母/数字/中文/点/短横/下划线/空格”的思路，把危险标点统一换成 _。
const INVALID_FILE_NAME_CHARS = /[\\/:*?"<>|()\[\]{}#!$%&;'~=,^@+`]/g;

/** 文档名 → 安全的链接文件名(不含扩展名) */
export function toUrlFileName(name: string): string {
    let s = String(name || "")
        .replace(INVALID_FILE_NAME_CHARS, "_")
        .replace(/[\u0000-\u001f\u007f]+/g, " ")
        .trim();
    s = s.replace(/[. ]+$/g, ""); // Windows 不允许文件名以点或空格结尾
    if (!s) s = "思源文档";
    if (s.length > 80) s = s.slice(0, 80).trim();
    return s;
}

// .sylink 是 INI 风格文本,换行必须是 CRLF。图标由 Shell 关联决定(指向思源 exe),
// 文件里不写 IconFile —— 那会让启动器把它当成网络快捷方式处理。
function buildSyfeLink(docId: string, title: string): string {
    return buildSyfeContent(docId, title);
}

function openDocByProtocol(id: string): void {
    const a = document.createElement("a");
    a.href = `siyuan://blocks/${id}`;
    document.body.appendChild(a);
    a.click();
    a.remove();
}

/**
 * 新建文档链接后直接打开目标文档。
 * 桌面端优先应用内 openTab（能定位到已打开页签，也不依赖 siyuan:// 协议注册）；
 * 失败再退回协议。移动端 openTab 是空实现，走思源自己的 URL 入口。
 */
export function openSiyuanDocById(id: string, app?: any): void {
    if (!id) return;
    if (isMobileFrontend()) {
        const openByURL = (window as any).openFileByURL;
        if (typeof openByURL === "function") {
            openByURL(`siyuan://blocks/${id}`);
            return;
        }
        openDocByProtocol(id);
        return;
    }
    if (app) {
        try {
            const result: any = openTab({app, doc: {id}});
            if (result && typeof result.then === "function") {
                result.then(() => undefined, () => openDocByProtocol(id));
            }
            return;
        } catch {
            // openTab 不可用时退回协议
        }
    }
    openDocByProtocol(id);
}

/**
 * .sy 是思源原生文档格式(JSON 块树),只能由思源自己的编辑器读写;
 * 本插件的 Monaco / Markdown / CM6 编辑栈一律不直接打开或改写它。
 * 命中时若是当前工作空间的原生文档，按文档 id 交给思源原生编辑器打开；
 * 否则提示用户改用思源编辑器，或改用 .md 文件进行插件内编辑。
 * 返回 true 表示已拦截该路径(调用方不要再继续打开文本编辑器)。
 */
export function openNativeSiyuanForSyPath(plugin: any, rawPath: string): boolean {
    if (!isSyFilePath(rawPath)) return false;
    const docId = syDocIdFromPath(rawPath);
    if (docId && isSiyuanSyFilePath(rawPath)) {
        openSiyuanDocById(docId, plugin?.app);
        return true;
    }
    showMessage(".sy 是思源原生文档，请用思源自己的编辑器打开；如需在本插件中直接编辑，请使用 .md 文件", 4500, "info");
    return true;
}

export interface CreatedDocLink {
    id: string;
    title: string;
    /** 写成功的文件名;写失败时为空串 */
    fileName: string;
    filePath: string;
    /** new=本次新建了文档;existing=链接到已有文档(不新建) */
    mode: "new" | "existing";
}

/** 在 dirPath 里生成一个指向思源文档的 .sylink;取消返回 null,仅建了文档但写文件失败时 fileName 为空 */
export async function createSiyuanDocLinkFile(plugin: any, dirPath: string): Promise<CreatedDocLink | null> {
    const target = await resolveNewDocTarget(plugin?.config);
    if (!target) {
        showMessage("没有已打开的笔记本,无法新建思源文档", 3500, "error");
        return null;
    }
    const choice = await promptDocLinkChoice(target);
    if (!choice) return null;
    const title = choice.kind === "new" ? choice.name : choice.doc.title;
    // 先把文件名定下来(可能要用户选:覆盖 / 加序号),再建文档 —— 用户取消时不留孤儿文档
    const plan = await planUrlFileName(dirPath, toUrlFileName(title), plugin?.config);
    if (!plan) return null;
    let id = "";
    if (choice.kind === "new") {
        try {
            id = await createDocInTarget(target, choice.name);
        } catch (e) {
            showMessage(`创建思源文档失败: ${(e as Error)?.message || e}`, 4000, "error");
            return null;
        }
        if (!id) {
            showMessage(`创建失败:内核未返回文档 id(${targetHPath(target, choice.name)})`, 4000, "error");
            return null;
        }
    } else {
        id = choice.doc.id;
    }
    const filePath = joinPath(dirPath, plan.fileName);
    // 先把 .sylink 的系统关联准备好(编译启动器 + 写 HKCU),失败也照写文件:
    // 关联通常由托盘早已注册过,这里只是兜底,不阻塞创建流程。
    const assocOk = await ensureSyfeAssociation();
    try {
        await writeFile(filePath, buildSyfeLink(id, title));
    } catch (e) {
        const where = choice.kind === "new" ? `思源文档已创建(${targetHPath(target, choice.name)})` : `目标思源文档:${choice.doc.title}`;
        showMessage(`${where},但链接文件写入失败: ${(e as Error)?.message || e}`, 6000, "error");
        return {id, title, fileName: "", filePath: "", mode: choice.kind};
    }
    if (!assocOk) {
        showMessage(`链接文件已生成,但 .sylink 系统关联未注册,双击可能无法打开(可先用托盘创建一次链接来修复)`, 6000, "error");
    }
    return {id, title, fileName: plan.fileName, filePath, mode: choice.kind};
}

// 目录里已存在的文件名(小写);列不出来时返回 null(远端抖动等,按"无冲突"处理)
async function existingFileNames(dirPath: string): Promise<Set<string> | null> {
    try {
        const entries = (await readDir(dirPath)) || [];
        return new Set(entries.map((x: any) => String(x?.name || "").toLowerCase()));
    } catch {
        return null;
    }
}

function nextFreeUrlName(base: string, used: Set<string>): string {
    let n = 2;
    let fileName = `${base}.sylink`;
    while (used.has(fileName.toLowerCase())) fileName = `${base} (${n++}).sylink`;
    return fileName;
}

/**
 * 决定 .sylink 的文件名。重名时按设置:
 *   auto(默认) → 直接加 " (2)" 序号;ask → 弹窗让用户选 覆盖 / 加序号(取消 = 整个操作放弃)
 * 返回 null 表示用户取消。
 */
async function planUrlFileName(
    dirPath: string,
    base: string,
    config: any,
): Promise<{fileName: string; overwrite: boolean} | null> {
    const used = await existingFileNames(dirPath);
    const plain = base + ".sylink";
    if (!used) return {fileName: plain, overwrite: true};
    if (!used.has(plain.toLowerCase())) return {fileName: plain, overwrite: false};
    if (String(config?.docLinkSameName || "auto") !== "ask") {
        return {fileName: nextFreeUrlName(base, used), overwrite: false};
    }
    const autoName = nextFreeUrlName(base, used);
    const action = await askSameUrlName(plain, autoName);
    if (!action) return null;
    if (action === "overwrite") return {fileName: plain, overwrite: true};
    return {fileName: autoName, overwrite: false};
}

function askSameUrlName(fileName: string, autoName: string): Promise<"overwrite" | "auto" | null> {
    return new Promise(resolve => {
        let done = false;
        const dialog: Dialog = new Dialog({
            title: "同名文件已存在",
            width: "460px",
            content: `
                <div class="b3-dialog__content">
                    <div>文件夹里已有 <b>${escapeHTML(fileName)}</b>。</div>
                    <div style="margin-top:8px;font-size:12px;opacity:.7;">覆盖:用新文档的链接替换它(旧链接失效)</div>
                    <div style="font-size:12px;opacity:.7;">加序号:保存为 <b>${escapeHTML(autoName)}</b></div>
                    <div style="margin-top:6px;font-size:12px;opacity:.55;">默认行为可在 设置 →「文件与打开」→「新建思源文档链接:同名 .sylink」里改为自动加序号。</div>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" id="syfe-sameurl-cancel">取消</button>
                    <button class="b3-button b3-button--outline" id="syfe-sameurl-auto">加序号</button>
                    <button class="b3-button b3-button--text" id="syfe-sameurl-overwrite">覆盖</button>
                </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(null);
            },
        });
        const finish = (value: "overwrite" | "auto" | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };
        dialog.element.querySelector("#syfe-sameurl-overwrite")!.addEventListener("click", () => finish("overwrite"));
        dialog.element.querySelector("#syfe-sameurl-auto")!.addEventListener("click", () => finish("auto"));
        dialog.element.querySelector("#syfe-sameurl-cancel")!.addEventListener("click", () => finish(null));
    });
}

function escapeHTML(s: string): string {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

interface ExistingSiyuanDoc {
    id: string;
    title: string;
    hpath: string;
    notebookName: string;
}

type DocLinkChoice =
    | {kind: "new"; name: string}
    | {kind: "existing"; doc: ExistingSiyuanDoc};

/**
 * 搜索可链接的已有思源文档。只取未关闭笔记本里的文档，避免选中后打不开。
 * 关键词同时匹配文档标题与人类可读路径；空关键词返回最近更新的文档。
 */
async function listSiyuanDocsForPicker(keyword: string): Promise<ExistingSiyuanDoc[]> {
    let notebooks: any[] = [];
    try {
        notebooks = (await lsNotebooks()) || [];
    } catch {
        notebooks = [];
    }
    const open = new Map<string, string>();
    for (const nb of notebooks) {
        if (nb?.id && !nb.closed) open.set(String(nb.id), String(nb.name || nb.id));
    }
    if (open.size === 0) return [];
    const q = String(keyword || "").trim().replace(/'/g, "''");
    const boxCond = Array.from(open.keys())
        .map(id => `'${id.replace(/'/g, "''")}'`)
        .join(",");
    const cond = q ? ` AND (instr(content, '${q}') > 0 OR instr(hpath, '${q}') > 0)` : "";
    const rows = (await querySQL(
        `SELECT id, content, hpath, box FROM blocks WHERE type='d' AND box IN (${boxCond})${cond} ORDER BY updated DESC LIMIT 200`,
    )) || [];
    const out: ExistingSiyuanDoc[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
        const id = String(row?.id || "");
        const box = String(row?.box || "");
        if (!id || seen.has(id) || !open.has(box)) continue;
        const hpath = String(row?.hpath || "");
        const title = String(row?.content || "").trim()
            || hpath.split("/").filter(Boolean).pop()
            || "未命名文档";
        seen.add(id);
        out.push({
            id,
            title,
            hpath: hpath || "/" + title,
            notebookName: open.get(box) || box,
        });
    }
    return out;
}

/** 选择已有思源文档：搜索标题/路径，单击选中，双击或点「选择」确认。 */
function pickExistingSiyuanDoc(): Promise<ExistingSiyuanDoc | null> {
    return new Promise(resolve => {
        const mobile = isMobileFrontend();
        let docs: ExistingSiyuanDoc[] = [];
        let selected: ExistingSiyuanDoc | null = null;
        let loading = false;
        let done = false;
        let seq = 0;
        let timer = 0;
        const dialog = new Dialog({
            title: "选择已有思源文档",
            width: mobile ? "92vw" : "560px",
            content: `
                <div class="b3-dialog__content syfe-doclink-picker">
                    <input class="b3-text-field fn__block syfe-doclink-search" id="syfe-docpick-search" placeholder="搜索文档标题或路径…" />
                    <div class="syfe-doclink-list" id="syfe-docpick-list"><div class="syfe-doclink-empty">正在读取文档…</div></div>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" id="syfe-docpick-cancel">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-docpick-ok" disabled>选择</button>
                </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(null);
            },
        });
        const searchEl = dialog.element.querySelector("#syfe-docpick-search") as HTMLInputElement;
        const listEl = dialog.element.querySelector("#syfe-docpick-list") as HTMLElement;
        const okEl = dialog.element.querySelector("#syfe-docpick-ok") as HTMLButtonElement;

        const finish = (doc: ExistingSiyuanDoc | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(doc);
        };

        const render = (): void => {
            if (loading) {
                listEl.innerHTML = `<div class="syfe-doclink-empty">正在读取文档…</div>`;
                okEl.disabled = true;
                return;
            }
            if (docs.length === 0) {
                listEl.innerHTML = `<div class="syfe-doclink-empty">${searchEl.value.trim() ? "没有匹配的文档。" : "当前没有可链接的思源文档。"}</div>`;
                okEl.disabled = true;
                return;
            }
            listEl.innerHTML = docs.map(doc => `<div class="syfe-doclink-row${selected?.id === doc.id ? " is-selected" : ""}" data-id="${escapeHTML(doc.id)}">
                <div class="syfe-doclink-row__title">${escapeHTML(doc.title)}</div>
                <div class="syfe-doclink-row__path">${escapeHTML(doc.notebookName)} · ${escapeHTML(doc.hpath)}</div>
            </div>`).join("");
            okEl.disabled = !selected;
        };

        const load = async (): Promise<void> => {
            const mySeq = ++seq;
            loading = true;
            render();
            try {
                const got = await listSiyuanDocsForPicker(searchEl.value);
                if (done || mySeq !== seq) return;
                docs = got;
                if (selected && !got.some(doc => doc.id === selected!.id)) selected = null;
            } catch {
                if (done || mySeq !== seq) return;
                docs = [];
                selected = null;
            } finally {
                if (!done && mySeq === seq) {
                    loading = false;
                    render();
                }
            }
        };

        const selectFromEvent = (target: EventTarget | null): ExistingSiyuanDoc | null => {
            const row = (target as HTMLElement | null)?.closest?.(".syfe-doclink-row") as HTMLElement | null;
            const id = row?.dataset.id || "";
            return docs.find(doc => doc.id === id) || null;
        };

        searchEl.addEventListener("input", () => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => void load(), 180);
        });
        searchEl.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key !== "Enter") return;
            e.preventDefault();
            const doc = selected || (docs.length === 1 ? docs[0] : null);
            if (doc) finish(doc);
        });
        listEl.addEventListener("click", (e: Event) => {
            const doc = selectFromEvent(e.target);
            if (!doc) return;
            selected = doc;
            // 只切选中态，不重建列表：否则第二次点击落在新 DOM 上，双击选不中
            listEl.querySelectorAll<HTMLElement>(".syfe-doclink-row").forEach(row => {
                row.classList.toggle("is-selected", row.dataset.id === doc.id);
            });
            okEl.disabled = false;
        });
        listEl.addEventListener("dblclick", (e: Event) => {
            const doc = selectFromEvent(e.target);
            if (doc) finish(doc);
        });
        okEl.addEventListener("click", () => {
            if (selected) finish(selected);
            else showMessage("请先选择一篇文档", 2000, "info");
        });
        dialog.element.querySelector("#syfe-docpick-cancel")!.addEventListener("click", () => finish(null));
        void load();
        searchEl.focus();
    });
}

/** 文档链接对话框：新建一篇文档，或选择一篇已有文档；两种模式都只生成一个 .sylink。 */
function promptDocLinkChoice(target: NewDocTarget): Promise<DocLinkChoice | null> {
    return new Promise(resolve => {
        const mobile = isMobileFrontend();
        const where = target.parentId
            ? `${target.notebookName}${target.parentHPath || ""}`
            : `${target.notebookName}${target.subPath ? " / " + target.subPath : ""}`;
        let done = false;
        let mode: "new" | "existing" = "new";
        let chosen: ExistingSiyuanDoc | null = null;
        const dialog: Dialog = new Dialog({
            title: "新建思源文档链接",
            width: mobile ? "92vw" : "520px",
            content: `
                <div class="b3-dialog__content">
                    <div class="syfe-doclink-tabs">
                        <button type="button" class="syfe-doclink-tab is-active" id="syfe-doclink-tab-new">新建文档</button>
                        <button type="button" class="syfe-doclink-tab" id="syfe-doclink-tab-existing">选择已有文档</button>
                    </div>
                    <div id="syfe-doclink-new-pane">
                        <div style="margin-bottom:6px;">文档名称</div>
                        <input class="b3-text-field fn__block" id="syfe-doclink-name" placeholder="未命名文档" />
                        <div style="margin-top:8px;font-size:12px;opacity:.7;">创建到:${escapeHTML(where)}</div>
                        <div style="margin-top:6px;font-size:12px;opacity:.55;">落点可在 设置 →「文件与打开」→「新建思源文档」里改;父文档优先于笔记本 + 子路径。</div>
                    </div>
                    <div id="syfe-doclink-existing-pane" style="display:none">
                        <div class="syfe-doclink-picked">
                            <div class="syfe-doclink-picked__title" id="syfe-doclink-picked-title">尚未选择文档</div>
                            <div class="syfe-doclink-picked__path" id="syfe-doclink-picked-path">点击下方按钮，搜索并选择一篇已有思源文档</div>
                        </div>
                        <button type="button" class="b3-button b3-button--outline" id="syfe-doclink-pick" style="margin-top:8px">选择已有文档…</button>
                        <div style="margin-top:6px;font-size:12px;opacity:.55;">只生成 .sylink 链接文件，不会新建或修改这篇文档。</div>
                    </div>
                    <div class="syfe-doclink-file" id="syfe-doclink-file" style="margin-top:10px;font-size:12px;opacity:.55;">将生成:未命名文档.sylink</div>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" id="syfe-doclink-cancel">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-doclink-ok">创建链接</button>
                </div>`,
            destroyCallback: () => {
                if (done) return;
                done = true;
                resolve(null);
            },
        });
        const nameEl = dialog.element.querySelector("#syfe-doclink-name") as HTMLInputElement;
        const fileEl = dialog.element.querySelector("#syfe-doclink-file") as HTMLElement;
        const newPane = dialog.element.querySelector("#syfe-doclink-new-pane") as HTMLElement;
        const existingPane = dialog.element.querySelector("#syfe-doclink-existing-pane") as HTMLElement;
        const tabNew = dialog.element.querySelector("#syfe-doclink-tab-new") as HTMLButtonElement;
        const tabExisting = dialog.element.querySelector("#syfe-doclink-tab-existing") as HTMLButtonElement;
        const pickedTitle = dialog.element.querySelector("#syfe-doclink-picked-title") as HTMLElement;
        const pickedPath = dialog.element.querySelector("#syfe-doclink-picked-path") as HTMLElement;
        const pickBtn = dialog.element.querySelector("#syfe-doclink-pick") as HTMLButtonElement;

        const syncPreview = (): void => {
            const title = mode === "new"
                ? (nameEl.value.trim() || "未命名文档")
                : (chosen?.title || "未命名文档");
            fileEl.textContent = `将生成:${toUrlFileName(title)}.sylink`;
        };

        const renderExisting = (): void => {
            if (chosen) {
                pickedTitle.textContent = chosen.title;
                pickedPath.textContent = `${chosen.notebookName} · ${chosen.hpath}`;
                pickBtn.textContent = "重新选择…";
            } else {
                pickedTitle.textContent = "尚未选择文档";
                pickedPath.textContent = "点击下方按钮，搜索并选择一篇已有思源文档";
                pickBtn.textContent = "选择已有文档…";
            }
            syncPreview();
        };

        const setMode = (next: "new" | "existing"): void => {
            mode = next;
            const isNew = mode === "new";
            tabNew.classList.toggle("is-active", isNew);
            tabExisting.classList.toggle("is-active", !isNew);
            newPane.style.display = isNew ? "" : "none";
            existingPane.style.display = isNew ? "none" : "";
            syncPreview();
            if (isNew) nameEl.focus();
        };

        const finish = (value: DocLinkChoice | null) => {
            if (done) return;
            done = true;
            dialog.destroy();
            resolve(value);
        };

        const submit = (): void => {
            if (mode === "new") {
                const name = nameEl.value.trim();
                if (!name) {
                    showMessage("请填写文档名称", 2000, "error");
                    return;
                }
                finish({kind: "new", name});
                return;
            }
            if (!chosen) {
                showMessage("请先选择一篇已有文档", 2000, "info");
                return;
            }
            finish({kind: "existing", doc: chosen});
        };

        tabNew.addEventListener("click", () => setMode("new"));
        tabExisting.addEventListener("click", () => setMode("existing"));
        pickBtn.addEventListener("click", () => {
            void (async () => {
                const doc = await pickExistingSiyuanDoc();
                if (!doc || done) return;
                chosen = doc;
                renderExisting();
            })();
        });
        nameEl.addEventListener("input", syncPreview);
        nameEl.addEventListener("keydown", (e: KeyboardEvent) => {
            if (e.key === "Enter") {
                e.preventDefault();
                submit();
            }
        });
        dialog.element.querySelector("#syfe-doclink-ok")!.addEventListener("click", submit);
        dialog.element.querySelector("#syfe-doclink-cancel")!.addEventListener("click", () => finish(null));
        renderExisting();
        setMode("new");
    });
}