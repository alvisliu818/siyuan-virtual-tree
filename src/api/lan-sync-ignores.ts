// 根目录 `.stignore` 忽略规则读取/保存与路径测试（参考 Syncthing `/rest/db/ignores` 与
// Syncthing Android `FolderIgnoreList`：GET 返回 `{ignore, expanded, error}`，POST 写入 `.stignore`，
// 空规则删除文件）。
//
// 与同步引擎共用 `lan-sync.ts` 中同一套 `loadStignoreInto` / `compileLanIgnoreRules` 语义：
// 任务忽略语法为 glob（.stignore 风格）时根目录 `.stignore` + 任务黑名单共同生效（.stignore 规则按首条命中
// 优先匹配，其 `!规则` 可覆盖任务黑名单；? / 字符类 / 范围按 Unicode 码点匹配（正则 u 标志，对齐 gobwas/glob rune 语义）；尾部 / 仅匹配目录子树（不匹配同名普通文件）；字符类仅紧邻 [ 的 ! 为否定、^ 为字面字符，单码点-单码点才按范围，类内反斜杠转义解码为字面字符（对齐 gobwas/glob）；非法规则（前缀剥离后为空、空/未闭合字符类、下降范围、范围后未立即闭合等）在读取 .stignore 时写入 error 并保留出错前已解析规则与出错行号，匹配器仍宽松跳过；目录扫描遵循 Syncthing CanSkipDir：未锚定或多级 ! 规则时被忽略目录仍继续遍历；对齐 Syncthing Matcher.Match 的 IsTemporary 规则，任意层级下 basename 以 ~syncthing~ 或 .syncthing. 开头（大小写敏感）的临时文件/目录始终自动忽略并允许剪枝，! 例外无法重新包含；花括号备选对齐 gobwas/glob：单备选仍是分组（{a} 匹配 a 而非字面花括号）、未闭合 {a,b 按已收集备选结束、支持嵌套/转义/字符类备选，顶层 , 与 } 为字面量，模式末尾孤立反斜杠丢弃；匹配路径 "." 不参与规则匹配（始终不忽略），反斜杠仅在 Windows 视作目录分隔符、POSIX（macOS/Linux/Android）文件名中的反斜杠按普通字符匹配）；
// 正则/路径前缀模式不读取 `.stignore`，界面会明确提示未生效。
import {
    bytesToBase64,
    inspectLanIgnorePath,
    inspectLanStignore,
    listLanIgnoreRuleSummaries,
    pickSyncFs,
    type LanIgnorePathMatch,
    type LanIgnoreRuleSummary,
    type LanSyncTask,
} from "./lan-sync";
import {recordLanSystemLog} from "./lan-sync-events";
import {SYNC_TASKS_CHANGED_EVENT} from "../constants";

/** `.stignore` 最大字节数（保护编辑器/读盘，避免误粘贴超大文件拖垮界面） */
export const LAN_IGNORES_MAX_BYTES = 512 * 1024;
/** `.stignore` 最大行数 */
export const LAN_IGNORES_MAX_LINES = 5000;

export interface LanFolderIgnores {
    taskId: string;
    taskName: string;
    root: string;
    /** 根目录 `.stignore` 是否存在 */
    exists: boolean;
    /** 原始 `.stignore` 行（对应 Syncthing GET /rest/db/ignores 的 ignore；保留注释/空行/指令，去掉末尾空行） */
    ignore: string[];
    /** 展开 #include/#escape 后可参与匹配的规则（对应 Syncthing GET 的 expanded） */
    expanded: string[];
    /** 读取或解析错误（对应 Syncthing GET 的 error；无错误为空串） */
    error: string;
    /** 原始 `.stignore` 文本（编辑器回填用） */
    raw: string;
    /** 任务忽略规则语法：regex 默认，glob 为 .stignore 风格 */
    ruleSyntax: "regex" | "glob";
    /** 根目录 `.stignore` 当前是否参与同步忽略判断（仅 glob 模式生效） */
    stignoreEffective: boolean;
    /** 任务黑名单当前生效条数 */
    taskRulesCount: number;
    updatedAt: number;
}

export interface LanIgnoreTestResult {
    supported: boolean;
    ignored: boolean;
    matched: LanIgnoreRuleSummary | null;
    /** 对齐 Syncthing ignoreresult.R.IsDeletable：命中的首条忽略规则带 (?d) 且结果为被忽略时为 true。 */
    deletable?: boolean;
    /** 测试时实际参与匹配的组合规则文本（展开后的 .stignore + 任务黑名单，按首条命中生效） */
    raw: string;
    reason: string;
}

function errorMessage(e: unknown): string {
    return String((e as any)?.message || e || "未知错误");
}

function countTaskIgnoreRules(task: Pick<LanSyncTask, "excludeRules" | "ignoreSyntax">): number {
    if (task.ignoreSyntax === "glob") return listLanIgnoreRuleSummaries(String(task.excludeRules || "")).length;
    return String(task.excludeRules || "")
        .split(/\r?\n/)
        .map(line => line.trim())
        .filter(line => line && !line.startsWith("//")).length;
}

function buildFolderIgnores(
    task: Pick<LanSyncTask, "id" | "name" | "excludeRules" | "ignoreSyntax">,
    root: string,
    input: {exists: boolean; raw: string; patterns: string[]; error: string},
): LanFolderIgnores {
    const rawLines = String(input.raw || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    while (rawLines.length && rawLines[rawLines.length - 1] === "") rawLines.pop();
    return {
        taskId: String(task.id || ""),
        taskName: String(task.name || task.id || ""),
        root,
        exists: input.exists,
        ignore: input.exists ? rawLines : [],
        expanded: input.exists ? input.patterns.slice() : [],
        error: String(input.error || ""),
        raw: input.exists ? String(input.raw || "") : "",
        ruleSyntax: task.ignoreSyntax === "glob" ? "glob" : "regex",
        stignoreEffective: task.ignoreSyntax === "glob",
        taskRulesCount: countTaskIgnoreRules(task),
        updatedAt: Date.now(),
    };
}

/** 规范化待保存的 `.stignore` 行：接受字符串或行数组，去掉 CR/BOM 与末尾空行，限制总大小与行数。 */
export function normalizeLanFolderIgnoreLines(input: string[] | string): string[] {
    const lines = Array.isArray(input)
        ? input.map(line => String(line ?? "").replace(/\r$/, ""))
        : String(input ?? "").replace(/^\uFEFF/, "").split(/\r?\n/);
    if (lines.length && lines[0].startsWith("\uFEFF")) lines[0] = lines[0].slice(1);
    while (lines.length && lines[lines.length - 1] === "") lines.pop();
    if (lines.some(line => line.includes("\u0000"))) {
        throw new Error("忽略规则不能包含 NUL 字符");
    }
    if (lines.length > LAN_IGNORES_MAX_LINES) {
        throw new Error(`忽略规则最多 ${LAN_IGNORES_MAX_LINES} 行（当前 ${lines.length} 行）`);
    }
    const text = lines.length ? `${lines.join("\n")}\n` : "";
    const bytes = new TextEncoder().encode(text).length;
    if (bytes > LAN_IGNORES_MAX_BYTES) {
        throw new Error(`忽略规则过大（${bytes} 字节，上限 ${LAN_IGNORES_MAX_BYTES} 字节）`);
    }
    return lines;
}

/** 读取任务根目录 `.stignore` 与展开结果（错误写入 error 而不是抛出，便于界面完整展示）。 */
export async function getLanFolderIgnores(task: LanSyncTask): Promise<LanFolderIgnores> {
    let root = "";
    try {
        const picked = pickSyncFs(task);
        root = picked.root;
        const inspected = await inspectLanStignore(picked.fs, picked.root);
        return buildFolderIgnores(task, root, inspected);
    } catch (e) {
        return buildFolderIgnores(task, root, {exists: false, raw: "", patterns: [], error: `读取根目录 .stignore 失败: ${errorMessage(e)}`});
    }
}

/** 保存根目录 `.stignore`（空规则删除文件；参考 Syncthing WriteIgnores / POST /rest/db/ignores）。 */
export async function saveLanFolderIgnores(
    task: LanSyncTask,
    input: string[] | string,
    opts: {silent?: boolean} = {},
): Promise<LanFolderIgnores> {
    const lines = normalizeLanFolderIgnoreLines(input);
    const {fs, root} = pickSyncFs(task);
    const now = Date.now();
    const writeOpts = {disableFsync: task.disableFsync === true};
    if (!lines.length) {
        if (fs.remove) {
            try {
                await fs.remove(root, ".stignore");
            } catch (e) {
                if (String((e as any)?.code || "").toUpperCase() !== "ENOENT") {
                    throw new Error(`删除根目录 .stignore 失败: ${errorMessage(e)}`);
                }
            }
        } else {
            await fs.write(root, ".stignore", bytesToBase64(new TextEncoder().encode("")), now, writeOpts);
        }
    } else {
        const content = `${lines.join("\n")}\n`;
        await fs.write(root, ".stignore", bytesToBase64(new TextEncoder().encode(content)), now, writeOpts);
    }
    if (!opts.silent) {
        recordLanSystemLog("info", "忽略规则", `任务「${task.name || task.id}」已保存根目录 .stignore（${lines.length} 行）`, {
            taskId: task.id,
            root,
            lines: lines.length,
        });
    }
    try {
        window.dispatchEvent(new CustomEvent(SYNC_TASKS_CHANGED_EVENT, {detail: {taskId: task.id, reason: "ignores", lines: lines.length}}));
    } catch { /* 非浏览器环境忽略 */ }
    return getLanFolderIgnores(task);
}

/** 用与同步引擎相同的规则（展开后的 .stignore 在前、任务黑名单在后，首条命中生效）测试单个相对路径。 */
export function testLanFolderIgnorePath(
    task: Pick<LanSyncTask, "excludeRules" | "ignoreSyntax">,
    rel: string,
    stignorePatterns: string[] | string = [],
    isDir = false,
): LanIgnoreTestResult {
    if (task.ignoreSyntax !== "glob") {
        return {
            supported: false,
            ignored: false,
            matched: null,
            raw: "",
            reason: "当前任务忽略规则语法不是 glob（.stignore 风格），根目录 .stignore 不参与匹配；任务黑名单按正则/路径前缀规则处理",
        };
    }
    const cleanRel = String(rel || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (!cleanRel) {
        return {supported: true, ignored: false, matched: null, raw: "", reason: "请输入要测试的相对路径"};
    }
    const taskRaw = String(task.excludeRules || "");
    const stRaw = Array.isArray(stignorePatterns) ? stignorePatterns.join("\n") : String(stignorePatterns || "");
    // 与运行时 mergeLanStignoreRules 一致：.stignore 规则排在任务黑名单之前；不裁剪首尾空白/BOM。
    const raw = [stRaw, taskRaw].filter(Boolean).join("\n");
    const match: LanIgnorePathMatch = inspectLanIgnorePath(raw, cleanRel, isDir);
    return {
        supported: true,
        ignored: match.ignored,
        matched: match.matched,
        deletable: match.deletable === true,
        raw,
        reason: "",
    };
}

/** 简短摘要：N 行 · 展开 M 条 · 生效状态 · 任务黑名单条数 · 错误提示 */
export function formatLanFolderIgnoresBrief(info: LanFolderIgnores): string {
    const parts = [
        `${info.ignore.length} 行`,
        `展开 ${info.expanded.length} 条`,
        info.stignoreEffective ? "已启用（glob）" : "未生效（任务忽略语法不是 glob）",
    ];
    if (info.taskRulesCount > 0) parts.push(`任务黑名单 ${info.taskRulesCount} 条`);
    if (info.error) parts.push("有错误");
    return parts.join(" · ");
}

export function formatLanIgnoreTestResult(result: LanIgnoreTestResult): string {
    if (!result.supported) return result.reason || "当前任务不支持 .stignore 测试";
    if (!result.raw && result.matched === null) return result.reason || "没有可参与匹配的忽略规则";
    if (!result.matched) return `不会被忽略（${result.raw ? "未命中任何忽略规则" : "没有忽略规则"}）`;
    if (result.ignored) return `已忽略 · 命中规则：${result.matched.raw}${result.deletable ? "（标记可随目录删除）" : ""}`;
    return `不会被忽略 · 被规则 ${result.matched.raw} 取反重新包含`;
}

/** 诊断报告章节行（逐任务展示 .stignore 状态与错误） */
export function formatLanFolderIgnoresReportLines(records: LanFolderIgnores[]): string[] {
    if (!records.length) return ["- 暂无同步任务。"];
    return records.map(rec => {
        const preview = rec.expanded.slice(0, 12).join(" | ") + (rec.expanded.length > 12 ? ` | …（共 ${rec.expanded.length} 条）` : "");
        const expandedPart = rec.exists && rec.expanded.length ? ` · 展开规则: ${preview}` : "";
        return `- ${rec.taskName || rec.taskId}（${rec.root || "未配置本端目录"}）: ${formatLanFolderIgnoresBrief(rec)}${expandedPart}${rec.error ? ` · 错误: ${rec.error}` : ""}`;
    });
}

/** 支持包 runtime.json 用的忽略规则摘要（不含完整原文，原文与展开规则见 ignores.json） */
export function summarizeLanFolderIgnores(records: LanFolderIgnores[]): Array<Record<string, unknown>> {
    return records.map(rec => ({
        taskId: rec.taskId,
        taskName: rec.taskName,
        root: rec.root,
        exists: rec.exists,
        ruleSyntax: rec.ruleSyntax,
        stignoreEffective: rec.stignoreEffective,
        taskRulesCount: rec.taskRulesCount,
        ignoreCount: rec.ignore.length,
        expandedCount: rec.expanded.length,
        error: rec.error,
    }));
}

/** 批量读取各任务 `.stignore`（诊断/支持包用；单个任务失败不影响其它任务） */
export async function collectLanFolderIgnores(tasks: LanSyncTask[]): Promise<LanFolderIgnores[]> {
    const out: LanFolderIgnores[] = [];
    for (const task of tasks) {
        out.push(await getLanFolderIgnores(task));
    }
    return out;
}