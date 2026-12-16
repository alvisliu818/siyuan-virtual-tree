// 思源文档链接文件（.sylink）的落点登记。
//
// 链路：.sylink 双击 → syfe-open.exe 把「文件完整路径 + 所在目录」追加到
//   %LOCALAPPDATA%\SyfeDocLink\placements.jsonl
// 本模块把记录合并进对应块的自定义属性：
//   custom-syfe-link-paths    每行一个绝对路径，最近的在前，最多 20 条
//   custom-syfe-link-updated  最近一次登记时间，本地可读格式 2026-12-14 00:41:07
// 文档 id 本身就是块 id，所以文档写的是文档属性、块写的是块属性，一套逻辑。
//
// 为什么先落 jsonl 而不是启动器直接调内核：启动器跑在思源之外，没有 token，
// 也不保证内核已就绪；插件这边有 setBlockAttrs，写失败还能下一轮重试。
import {getBlockAttrs, setBlockAttrs, querySQL} from "./file";
import {getNativeRequire} from "../utils/native-require";

export const DOC_LINK_ATTR_PATHS = "custom-syfe-link-paths";
export const DOC_LINK_ATTR_UPDATED = "custom-syfe-link-updated";
const MAX_PATHS = 20;
const RECORD_FILE = "placements.jsonl";

interface RawPlacement {
    docId?: string;
    path?: string;
    dir?: string;
    title?: string;
    ts?: number;
}

export interface DocLinkImportResult {
    read: number;
    written: number;
    skipped: number;
    errors: string[];
}

function nodeApi(): {fs: any; path: any} | null {
    const req = getNativeRequire();
    if (!req) return null;
    try {
        return {fs: req("fs"), path: req("path")};
    } catch {
        return null;
    }
}

function recordPath(): string | null {
    const n = nodeApi();
    const base = String((typeof process !== "undefined" && process.env && process.env.LOCALAPPDATA) || "");
    if (!n || !base) return null;
    return n.path.join(base, "SyfeDocLink", RECORD_FILE);
}

// 块是否还在（文档被删/块被删时不要盲写属性，内核会直接报错）
async function existingBlockIds(ids: string[]): Promise<Set<string>> {
    const out = new Set<string>();
    if (!ids.length) return out;
    const quoted = ids.map(id => `'${id.replace(/'/g, "''")}'`).join(",");
    const rows = await querySQL(`SELECT id FROM blocks WHERE id IN (${quoted})`);
    for (const row of (rows || []) as any[]) {
        if (row && row.id) out.add(String(row.id));
    }
    return out;
}

// 新路径排前面，旧的顺延；同值去重，超过上限丢掉最旧的
function mergePaths(prev: string, incoming: string[]): string {
    const list: string[] = [];
    const push = (value: string): void => {
        const text = String(value || "").trim();
        if (!text || list.includes(text)) return;
        list.push(text);
    };
    for (const p of incoming) push(p);
    for (const p of String(prev || "").split(/\r?\n/)) push(p);
    return list.slice(0, MAX_PATHS).join("\n");
}

// 时间戳写成属性时用本地可读格式（2026-12-14 00:41:07），比 13 位毫秒好认
function formatStamp(ms: number): string {
    const date = new Date(Number(ms) || Date.now());
    if (Number.isNaN(date.getTime())) return "";
    const pad = (n: number): string => String(n).padStart(2, "0");
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} `
        + `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

let running = false;
let watchTimer: ReturnType<typeof setInterval> | null = null;

/** 把 placements.jsonl 合并进块属性；幂等，重复路径不会重复写。 */
export async function importDocLinkPlacements(): Promise<DocLinkImportResult> {
    const result: DocLinkImportResult = {read: 0, written: 0, skipped: 0, errors: []};
    const n = nodeApi();
    const file = recordPath();
    if (!n || !file) return result;
    let text = "";
    try {
        if (!n.fs.existsSync(file)) return result;
        text = String(n.fs.readFileSync(file, "utf8") || "");
    } catch (e) {
        result.errors.push(`读取记录失败: ${(e as Error)?.message || e}`);
        return result;
    }
    // 先改名归档：处理期间新双击的记录会写进新的 jsonl，不会被这轮吞掉
    const archive = file.replace(/\.jsonl$/, `.${Date.now()}.jsonl`);
    try {
        n.fs.renameSync(file, archive);
        text = String(n.fs.readFileSync(archive, "utf8") || "");
    } catch {
        // 改名失败就按已读到的内容处理
    }

    const groups = new Map<string, {paths: string[]; ts: number}>();
    for (const line of text.split(/\r?\n/)) {
        const rawLine = line.trim();
        if (!rawLine) continue;
        result.read += 1;
        let raw: RawPlacement;
        try {
            raw = JSON.parse(rawLine) as RawPlacement;
        } catch {
            continue;
        }
        const docId = String(raw.docId || "").trim();
        const path = String(raw.path || raw.dir || "").trim();
        if (!docId || !path) continue;
        const group = groups.get(docId) || {paths: [], ts: 0};
        if (!group.paths.includes(path)) group.paths.push(path);
        group.ts = Math.max(group.ts, Number(raw.ts) || 0);
        groups.set(docId, group);
    }

    const ids = Array.from(groups.keys());
    let alive: Set<string>;
    try {
        alive = await existingBlockIds(ids);
    } catch (e) {
        // 查询失败（内核重启中）时整批留在文件里，下轮再试
        result.errors.push(`校验块失败: ${(e as Error)?.message || e}`);
        if (n && archive) {
            try {
                n.fs.appendFileSync(file, text);
                n.fs.rmSync(archive, {force: true});
            } catch {
                // ignore
            }
        }
        return result;
    }

    for (const id of ids) {
        const group = groups.get(id);
        if (!group || !alive.has(id)) {
            result.skipped += 1;
            continue;
        }
        try {
            const attrs = await getBlockAttrs(id) || {};
            const prev = String((attrs as any)[DOC_LINK_ATTR_PATHS] || "");
            const merged = mergePaths(prev, group.paths);
            const prevStamp = String((attrs as any)[DOC_LINK_ATTR_UPDATED] || "");
            const stamp = formatStamp(group.ts) || formatStamp(Date.now());
            // 只要有新落点记录就整条重写：重复双击同一路径也算"最近一次登记"，时间要跟着变
            if (merged === prev.trim() && stamp === prevStamp && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(prevStamp)) {
                result.skipped += 1;
                continue;
            }
            await setBlockAttrs(id, {
                [DOC_LINK_ATTR_PATHS]: merged,
                [DOC_LINK_ATTR_UPDATED]: stamp,
            });
            result.written += 1;
        } catch (e) {
            result.skipped += 1;
            result.errors.push(`${id}: ${(e as Error)?.message || e}`);
        }
    }

    // 有失败就把原文追加回去下轮重试（属性合并去重，不会重复写）
    try {
        if (result.errors.length) n.fs.appendFileSync(file, text);
        if (archive) n.fs.rmSync(archive, {force: true});
    } catch {
        // ignore
    }
    return result;
}

/** 把老数据里的 13 位毫秒时间戳一次性换成可读格式；返回修了几条。 */
export async function migrateDocLinkStamps(): Promise<number> {
    let rows: any[] = [];
    try {
        rows = await querySQL(`SELECT id FROM blocks WHERE ial LIKE '%${DOC_LINK_ATTR_UPDATED}%'`) || [];
    } catch {
        return 0;
    }
    let fixed = 0;
    for (const row of rows) {
        const id = String(row?.id || "");
        if (!id) continue;
        try {
            const attrs: any = await getBlockAttrs(id) || {};
            const value = String(attrs[DOC_LINK_ATTR_UPDATED] || "").trim();
            if (!/^\d{12,}$/.test(value)) continue;
            await setBlockAttrs(id, {[DOC_LINK_ATTR_UPDATED]: formatStamp(Number(value))});
            fixed += 1;
        } catch {
            // 单块失败跳过，下次启动再试
        }
    }
    return fixed;
}

/** 定时导入（首次立即跑一轮）。返回停止函数。 */
export function startDocLinkPlacementWatcher(intervalMs = 20000): () => void {
    stopDocLinkPlacementWatcher();
    void migrateDocLinkStamps().catch(() => 0);
    const tick = async (): Promise<void> => {
        if (running) return;
        running = true;
        try {
            await importDocLinkPlacements();
        } catch (e) {
            console.warn("[siyuan-virtual-tree] 导入文档链接位置失败:", e);
        } finally {
            running = false;
        }
    };
    void tick();
    watchTimer = setInterval(() => {
        void tick();
    }, Math.max(5000, intervalMs));
    return () => stopDocLinkPlacementWatcher();
}

export function stopDocLinkPlacementWatcher(): void {
    if (watchTimer) {
        clearInterval(watchTimer);
        watchTimer = null;
    }
}
