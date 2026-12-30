// 同步冲突副本的行级合并模型（参考 easy-sync conflict-merge-model 按功能并入）。
// 输入「本端版本」与「冲突副本」文本，输出可逐块选择的中文合并块；
// 保存动作由同步冲突合并对话框负责，模型本身不写盘。
import {diffLines} from "../diff/text-diff";

export type ConflictMergeChoice = "local" | "remote";

export interface ConflictMergeHunk {
    type: "same" | "change";
    left: string[];
    right: string[];
}

export type ConflictMergeEol = "\r\n" | "\n" | "\r";

export interface ConflictMergeModel {
    hunks: ConflictMergeHunk[];
    truncated: boolean;
    changeCount: number;
    localTotalLines: number;
    remoteTotalLines: number;
    /** 原文件换行符风格；合并保存时按此恢复，缺省按 LF 处理。 */
    eol?: ConflictMergeEol;
    /** 原文件是否带 UTF-8 BOM（\uFEFF）；合并保存时按此恢复，缺省不加 BOM。 */
    bom?: boolean;
}

export interface ConflictCopyPair {
    originalRel: string;
    copyRel: string;
    raw: string;
}

const MERGE_TEXT_EXT_RE = /\.(md|markdown|mdx|txt|json|jsonc|json5|jsonl|ndjson|geojson|topojson|ipynb|csv|tsv|yaml|yml|xml|html|htm|css|scss|sass|less|js|mjs|cjs|jsx|ts|tsx|vue|svelte|astro|py|java|kt|kts|go|rs|c|h|cpp|hpp|cc|hh|cs|swift|dart|scala|rb|php|lua|pl|r|ex|exs|erl|hs|zig|nim|sh|bash|zsh|fish|bat|cmd|ps1|sql|toml|ini|cfg|conf|properties|env|lock|mod|sum|gradle|cmake|proto|graphql|gql|prisma|tf|tfvars|hcl|nix|mk|mak|am|ac|in|csproj|sln|props|targets|pbxproj|xcconfig|plist|webmanifest|cabal|nuspec|diff|patch|log|rst|adoc|tex|srt|vtt|hbs|handlebars|ejs|pug|jade|haml|slim|twig|liquid|mustache|erb|jinja|jinja2|j2|njk|cshtml|razor|tpl|tmpl)$/i;
const MERGE_TEXT_BASENAME_RE = /^(?:makefile|gnumakefile|dockerfile|containerfile|jenkinsfile|vagrantfile|procfile|gemfile|rakefile|brewfile|justfile|taskfile|podfile|fastfile|appfile|dangerfile|caddyfile|berksfile|codeowners|license|licence|readme|changelog|contributing|authors|notice|copying|todo|version)(?:\.[^/\\]+)?$|^nginx\.conf$/i;
const MERGE_TEXT_DOTFILE_RE = /^\.(?:env(?:\.[^/\\]+)?|envrc|gitignore|gitattributes|gitmodules|gitkeep|gitconfig|git-blame-ignore-revs|mailmap|editorconfig|npmrc|yarnrc|nvmrc|npmignore|yarnignore|eslintignore|prettierignore|browserslistrc|prettierrc(?:\.[^/\\]+)?|eslintrc(?:\.[^/\\]+)?|stylelintrc(?:\.[^/\\]+)?|babelrc|dockerignore|htaccess|flake8|pylintrc|coveragerc|watchmanconfig|bowerrc)$/i;

function normalizeText(text: string): string {
    return String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
}

function hasUtf8BomText(text: string): boolean {
    return String(text ?? "").charCodeAt(0) === 0xFEFF;
}

function countConflictMergeEols(text: string): {crlf: number; cr: number; lf: number} {
    const s = String(text ?? "");
    let crlf = 0;
    let cr = 0;
    let lf = 0;
    for (let i = 0; i < s.length; i++) {
        const code = s.charCodeAt(i);
        if (code === 13) {
            if (s.charCodeAt(i + 1) === 10) {
                crlf++;
                i++;
            } else {
                cr++;
            }
        } else if (code === 10) {
            lf++;
        }
    }
    return {crlf, cr, lf};
}

function detectConflictMergeEol(text: string): ConflictMergeEol | "" {
    const {crlf, cr, lf} = countConflictMergeEols(text);
    const max = Math.max(crlf, cr, lf);
    if (max === 0) return "";
    if (crlf === max) return "\r\n";
    if (lf === max) return "\n";
    return "\r";
}

function cleanConflictRel(raw: string): string {
    return String(raw ?? "").trim().replace(/^["'`]|["'`]$/g, "").replace(/\\/g, "/");
}

function looksLikeConflictCopyBasename(origRel: string, copyRel: string): boolean {
    const oi = origRel.lastIndexOf("/");
    const ci = copyRel.lastIndexOf("/");
    const oDir = oi >= 0 ? origRel.slice(0, oi + 1) : "";
    const cDir = ci >= 0 ? copyRel.slice(0, ci + 1) : "";
    if (oDir !== cDir) return false;
    const oBase = oi >= 0 ? origRel.slice(oi + 1) : origRel;
    const cBase = ci >= 0 ? copyRel.slice(ci + 1) : copyRel;
    const dot = oBase.lastIndexOf(".");
    const stem = dot > 0 ? oBase.slice(0, dot) : oBase;
    const ext = dot > 0 ? oBase.slice(dot) : "";
    return (cBase.startsWith(`${stem}（冲突副本 `) && cBase.endsWith(`）${ext}`))
        || (cBase.startsWith(`${stem}.sync-conflict-`) && cBase.endsWith(ext))
        || (dot === 0 && cBase.startsWith(".sync-conflict-") && cBase.endsWith(oBase));
}

/** 冲突报告里的一条记录通常是 `原路径 → 冲突副本路径`（兼容 `->`）。
 *  若原路径或副本文件名本身含箭头，优先选择左右两侧满足冲突副本命名关系的分隔点。 */
export function parseConflictCopyEntry(entry: string): ConflictCopyPair | null {
    const raw = String(entry ?? "").trim();
    if (!raw) return null;
    const sepRe = /(?:→|->)/g;
    let best: {originalRel: string; copyRel: string; score: number} | null = null;
    let m: RegExpExecArray | null;
    while ((m = sepRe.exec(raw)) !== null) {
        const originalRel = cleanConflictRel(raw.slice(0, m.index));
        const copyRel = cleanConflictRel(raw.slice(sepRe.lastIndex));
        if (!originalRel || !copyRel) continue;
        const oi = originalRel.lastIndexOf("/");
        const ci = copyRel.lastIndexOf("/");
        const sameDir = (oi >= 0 ? originalRel.slice(0, oi + 1) : "") === (ci >= 0 ? copyRel.slice(0, ci + 1) : "");
        const score = (looksLikeConflictCopyBasename(originalRel, copyRel) ? 100 : 0) + (sameDir ? 20 : 0);
        if (!best || score > best.score) best = {originalRel, copyRel, score};
    }
    if (!best) return null;
    return {originalRel: best.originalRel, copyRel: best.copyRel, raw};
}

function isConflictMergeTextBase(base: string): boolean {
    return MERGE_TEXT_EXT_RE.test(base)
        || MERGE_TEXT_BASENAME_RE.test(base)
        || MERGE_TEXT_DOTFILE_RE.test(base);
}

/** 只对文本文件提供逐块合并；二进制冲突保留原文件，由用户手动处理。 */
export function isConflictMergeTextPath(path: string): boolean {
    const clean = String(path ?? "").split(/[?#]/)[0].replace(/\\/g, "/").replace(/\/+$/, "");
    if (!clean) return false;
    const base = clean.slice(clean.lastIndexOf("/") + 1);
    if (!base) return false;
    if (isConflictMergeTextBase(base)) return true;
    // Syncthing 对无点号/隐藏点文件（如 .gitignore、.env.local）会生成 .sync-conflict-... 作为前缀或夹在中间，
    // 还原原文件名后再按文本白名单判断，避免副本被误判成非文本。
    const m = /^(.*)\.sync-conflict-\d{8}-\d{6}-[A-Za-z0-9-]+(\.[^.]*)?$/.exec(base);
    if (!m) return false;
    const original = `${m[1] || ""}${m[2] || ""}`;
    return !!original && original !== base && isConflictMergeTextBase(original);
}

/** 内容是否含 NUL 字节（\u0000）；即便扩展名在白名单里，也应按二进制冲突处理以免逐块合并破坏字节。 */
export function isConflictMergeBinaryContent(text: string): boolean {
    return String(text ?? "").indexOf("\u0000") >= 0;
}

function toConflictBytes(bytes: Uint8Array | ArrayBuffer | null | undefined): Uint8Array | null {
    if (bytes instanceof Uint8Array) return bytes;
    if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes);
    return null;
}

/** 原始字节是否为合法 UTF-8（无字节信息视为兼容，避免缺 io.readBytes 时阻断合并）。 */
export function isConflictMergeUtf8Compatible(bytes: Uint8Array | ArrayBuffer | null | undefined): boolean {
    const arr = toConflictBytes(bytes);
    if (!arr || arr.length === 0) return true;
    try {
        new TextDecoder("utf-8", {fatal: true}).decode(arr);
        return true;
    } catch {
        return false;
    }
}

/** 判断文件读取异常是否为「原文件不存在」，用于区分缺失原文件与一般读取失败。 */
export function isConflictMissingFileError(err: unknown): boolean {
    if (!err) return false;
    const obj = typeof err === "object" ? err as {code?: unknown; errno?: unknown; message?: unknown} : null;
    const code = obj ? String(obj.code ?? obj.errno ?? "") : "";
    if (/^ENOENT$/i.test(code)) return true;
    const msg = typeof err === "string" ? err : String(obj?.message ?? err ?? "");
    return /\bENOENT\b|no such file|does not exist|文件不存在|找不到(?:该)?文件|未找到(?:该)?文件/i.test(msg);
}

/** 根据冲突双方读取结果分类：双方可读、原文件缺失、冲突副本缺失或一般读取失败。 */
export type ConflictPairReadOutcome = "ok" | "missing-original" | "missing-copy" | "error";

export function classifyConflictPairReadFailure(
    local: {ok: boolean; error?: unknown},
    copy: {ok: boolean; error?: unknown},
): ConflictPairReadOutcome {
    if (local.ok && copy.ok) return "ok";
    if (!local.ok && copy.ok && isConflictMissingFileError(local.error)) return "missing-original";
    if (local.ok && !copy.ok && isConflictMissingFileError(copy.error)) return "missing-copy";
    return "error";
}

/** 文件读取解码可能剥离 UTF-8 BOM；原始字节带 EF BB BF 且文本前端无 BOM 时补回，已有则不重复添加。 */
export function withConflictUtf8Bom(bytes: Uint8Array | ArrayBuffer | null | undefined, text: string): string {
    const s = String(text ?? "");
    if (s.charCodeAt(0) === 0xFEFF) return s;
    const arr = toConflictBytes(bytes);
    if (arr && arr.length >= 3 && arr[0] === 0xEF && arr[1] === 0xBB && arr[2] === 0xBF) {
        return `\uFEFF${s}`;
    }
    return s;
}

/** 冲突处理动作：逐块合并文本、保留原文件并删除副本、用副本覆盖原文件、用副本恢复缺失的原文件。 */
export type ConflictResolutionAction = "merged" | "keep-local" | "take-copy" | "restore-copy";

/** 一次「处理冲突副本」会话的进度：目录副本不可自动处理，始终计为剩余。 */
export interface ConflictResolutionProgress {
    totalPairs: number;
    filePairs: number;
    directoryPairs: number;
    resolvedPairs: number;
    remainingPairs: number;
    remainingDirectories: number;
    merged: number;
    keptLocal: number;
    tookCopy: number;
    /** 原文件缺失时用冲突副本写回原路径的次数（与覆盖已有原文件分开统计）。 */
    restored: number;
}

export function createConflictResolutionProgress(pairs?: Array<{kind?: string}> | null): ConflictResolutionProgress {
    const list = Array.isArray(pairs) ? pairs : [];
    const totalPairs = list.length;
    const directoryPairs = list.filter(p => p && p.kind === "directory").length;
    const filePairs = Math.max(0, totalPairs - directoryPairs);
    return {
        totalPairs,
        filePairs,
        directoryPairs,
        resolvedPairs: 0,
        remainingPairs: totalPairs,
        remainingDirectories: directoryPairs,
        merged: 0,
        keptLocal: 0,
        tookCopy: 0,
        restored: 0,
    };
}

export function advanceConflictResolutionProgress(
    progress: ConflictResolutionProgress | null | undefined,
    action: ConflictResolutionAction,
): ConflictResolutionProgress {
    if (!progress) return createConflictResolutionProgress([]);
    if (progress.resolvedPairs >= progress.filePairs) return {...progress};
    const next: ConflictResolutionProgress = {...progress, resolvedPairs: progress.resolvedPairs + 1};
    next.remainingPairs = Math.max(0, next.totalPairs - next.resolvedPairs);
    if (action === "keep-local") next.keptLocal += 1;
    else if (action === "take-copy") next.tookCopy += 1;
    else if (action === "restore-copy") next.restored = (next.restored || 0) + 1;
    else next.merged += 1;
    return next;
}

export function formatConflictResolutionProgress(progress: ConflictResolutionProgress | null | undefined): string {
    if (!progress) return "";
    const parts = [`冲突副本剩余 ${progress.remainingPairs}/${progress.totalPairs} 个`];
    if (progress.resolvedPairs > 0) {
        const restored = Math.max(0, Number(progress.restored) || 0);
        parts.push(`本次已处理 ${progress.resolvedPairs} 个：合并文本 ${progress.merged} 个、保留原文件 ${progress.keptLocal} 个、副本覆盖原文件 ${progress.tookCopy} 个${restored > 0 ? `、恢复原文件 ${restored} 个` : ""}`);
    }
    if (progress.remainingDirectories > 0) {
        parts.push(`目录副本 ${progress.remainingDirectories} 个需手动处理`);
    }
    return parts.join("；");
}

/** 文件夹状态「冲突副本」一行的显示文本：无会话进度时显示快照计数，有进度时显示实时剩余与快照/扫描对比。 */
export function conflictCopyStatusText(snapshotCount: number, progress?: ConflictResolutionProgress | null): string {
    const snap = Math.max(0, Math.floor(Number(snapshotCount) || 0));
    if (!progress) return `${snap} 个`;
    const remain = Math.max(0, progress.remainingPairs);
    return `${remain} 个（快照 ${snap} 个，本次扫描发现 ${progress.totalPairs} 个，已处理 ${progress.resolvedPairs} 个）`;
}

/** 冲突合并左侧列表的条目类型。 */
export type ConflictListItemKind = "text" | "binary" | "directory";

/** 冲突合并左侧列表筛选维度。 */
export type ConflictListFilter = "all" | "unresolved" | "text" | "binary" | "directory" | "resolved";

export interface ConflictListItemMeta {
    kind: ConflictListItemKind;
    resolved?: boolean;
    originalRel?: string;
    copyRel?: string;
}

export interface ConflictListCounts {
    all: number;
    unresolved: number;
    text: number;
    binary: number;
    directory: number;
    resolved: number;
}

export function conflictMergeListCounts(items?: ConflictListItemMeta[] | null): ConflictListCounts {
    const counts: ConflictListCounts = {all: 0, unresolved: 0, text: 0, binary: 0, directory: 0, resolved: 0};
    for (const item of Array.isArray(items) ? items : []) {
        if (!item) continue;
        counts.all += 1;
        if (item.resolved === true) counts.resolved += 1;
        else counts.unresolved += 1;
        if (item.kind === "text") counts.text += 1;
        else if (item.kind === "binary") counts.binary += 1;
        else if (item.kind === "directory") counts.directory += 1;
    }
    return counts;
}

export function formatConflictListCounts(counts?: ConflictListCounts | null): string {
    const c = counts || {all: 0, unresolved: 0, text: 0, binary: 0, directory: 0, resolved: 0};
    return `共 ${c.all} 个 · 待处理 ${c.unresolved} 个 · 已处理 ${c.resolved} 个`;
}

export function conflictListMatchesFilter(
    item: ConflictListItemMeta | null | undefined,
    filter: ConflictListFilter | string = "all",
    keyword = "",
): boolean {
    if (!item) return false;
    const resolved = item.resolved === true;
    const f = String(filter || "all");
    if (f === "unresolved" && resolved) return false;
    if (f === "resolved" && !resolved) return false;
    if ((f === "text" || f === "binary" || f === "directory") && item.kind !== f) return false;
    const tokens = String(keyword || "").toLowerCase().split(/\s+/).filter(Boolean);
    if (!tokens.length) return true;
    const haystack = `${item.originalRel || ""}\n${item.copyRel || ""}`.toLowerCase();
    return tokens.every(token => haystack.includes(token));
}

export function findVisibleConflictIndices(
    items?: ConflictListItemMeta[] | null,
    filter: ConflictListFilter | string = "all",
    keyword = "",
): number[] {
    const out: number[] = [];
    const list = Array.isArray(items) ? items : [];
    for (let i = 0; i < list.length; i++) {
        if (conflictListMatchesFilter(list[i], filter, keyword)) out.push(i);
    }
    return out;
}

/** 在筛选后的可见项之间循环定位上/下一个（direction < 0 为上一个）；无可见项返回 -1。 */
export function findConflictNeighborIndex(
    items?: ConflictListItemMeta[] | null,
    from = -1,
    direction: 1 | -1 | number = 1,
    filter: ConflictListFilter | string = "all",
    keyword = "",
): number {
    const visible = findVisibleConflictIndices(items, filter, keyword);
    if (!visible.length) return -1;
    const pos = visible.indexOf(from);
    const step = Number(direction) < 0 ? -1 : 1;
    if (pos < 0) return step < 0 ? visible[visible.length - 1] : visible[0];
    return visible[(pos + step + visible.length) % visible.length];
}

/** 把两段文本拆成「相同上下文 / 可选择的变更块」；行数超过上限时保守返回 truncated。 */
export function buildConflictMergeModel(
    localText: string,
    remoteText: string,
    maxTotalLines = 4000,
): ConflictMergeModel {
    const localRaw = String(localText ?? "");
    const remoteRaw = String(remoteText ?? "");
    const local = normalizeText(localRaw);
    const remote = normalizeText(remoteRaw);
    const eol = detectConflictMergeEol(localRaw) || detectConflictMergeEol(remoteRaw) || "\n";
    const bom = hasUtf8BomText(localRaw) || (localRaw.length === 0 && hasUtf8BomText(remoteRaw));
    const localLines = local.split("\n");
    const remoteLines = remote.split("\n");
    if (localLines.length + remoteLines.length > maxTotalLines) {
        return {
            hunks: [],
            truncated: true,
            changeCount: 0,
            localTotalLines: localLines.length,
            remoteTotalLines: remoteLines.length,
            eol,
            bom,
        };
    }
    const ops = diffLines(localLines, remoteLines);
    const hunks: ConflictMergeHunk[] = [];
    let left: string[] = [];
    let right: string[] = [];
    const flushChange = (): void => {
        if (left.length === 0 && right.length === 0) return;
        hunks.push({type: "change", left, right});
        left = [];
        right = [];
    };
    for (const op of ops) {
        if (op.type === "equal") {
            flushChange();
            const last = hunks[hunks.length - 1];
            if (last?.type === "same") {
                last.left.push(op.text);
                last.right.push(op.text);
            } else {
                hunks.push({type: "same", left: [op.text], right: [op.text]});
            }
        } else if (op.type === "del") {
            left.push(op.text);
        } else {
            right.push(op.text);
        }
    }
    flushChange();
    let changeCount = 0;
    for (const hunk of hunks) {
        if (hunk.type === "change") changeCount++;
    }
    return {
        hunks,
        truncated: false,
        changeCount,
        localTotalLines: localLines.length,
        remoteTotalLines: remoteLines.length,
        eol,
        bom,
    };
}

/** 默认每块选本地版本，与对话框初始状态一致；缺失选择按本地处理。 */
export function defaultConflictMergeChoices(model: ConflictMergeModel): ConflictMergeChoice[] {
    return model.hunks.map(hunk => hunk.type === "change" ? "local" : "local");
}

/** 按每块选择拼出最终文本；same 块始终保留双方共享行。 */
export function mergeConflictModel(
    model: ConflictMergeModel,
    choices: readonly ConflictMergeChoice[],
): string {
    const out: string[] = [];
    for (let i = 0; i < model.hunks.length; i++) {
        const hunk = model.hunks[i];
        if (hunk.type === "same" || choices[i] !== "remote") {
            out.push(...hunk.left);
        } else {
            out.push(...hunk.right);
        }
    }
    const eol = model.eol === "\r\n" ? "\r\n" : model.eol === "\r" ? "\r" : "\n";
    const merged = out.join(eol);
    return model.bom === true ? `\uFEFF${merged.replace(/^\uFEFF/, "")}` : merged;
}

/** 冲突块当前选择统计：仅 "remote" 视为选副本，其余（含缺省/非法值）按本地处理。 */
export interface ConflictMergeChoiceStats {
    changes: number;
    localSelected: number;
    remoteSelected: number;
}

export function conflictMergeChoiceStats(
    model?: Pick<ConflictMergeModel, "hunks" | "changeCount"> | null,
    choices?: readonly ConflictMergeChoice[] | null,
): ConflictMergeChoiceStats {
    if (!model || !Array.isArray(model.hunks)) return {changes: 0, localSelected: 0, remoteSelected: 0};
    let changes = 0;
    let remoteSelected = 0;
    const list = Array.isArray(choices) ? choices : [];
    for (let i = 0; i < model.hunks.length; i++) {
        if (model.hunks[i]?.type !== "change") continue;
        changes += 1;
        if (list[i] === "remote") remoteSelected += 1;
    }
    return {changes, localSelected: changes - remoteSelected, remoteSelected};
}

export function formatConflictMergeChoiceStats(
    model?: Pick<ConflictMergeModel, "hunks" | "changeCount" | "localTotalLines" | "remoteTotalLines"> | null,
    choices?: readonly ConflictMergeChoice[] | null,
): string {
    const st = conflictMergeChoiceStats(model, choices);
    const localLines = Math.max(0, Number(model?.localTotalLines) || 0);
    const remoteLines = Math.max(0, Number(model?.remoteTotalLines) || 0);
    return `共 ${st.changes} 处差异（已选本地 ${st.localSelected} 处 · 已选副本 ${st.remoteSelected} 处） · 本地 ${localLines} 行 · 副本 ${remoteLines} 行`;
}

/** 预览/测试用的合并摘要。 */
export function conflictMergeStats(model: ConflictMergeModel): {changes: number; localOnly: number; remoteOnly: number} {
    let localOnly = 0;
    let remoteOnly = 0;
    for (const hunk of model.hunks) {
        if (hunk.type !== "change") continue;
        const left = hunk.left.join("\n");
        const right = hunk.right.join("\n");
        if (left && !right) localOnly++;
        else if (right && !left) remoteOnly++;
    }
    return {changes: model.changeCount, localOnly, remoteOnly};
}