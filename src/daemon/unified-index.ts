// 统一搜索的 SQLite FTS5 索引服务（运行在 daemon 里）。
//
// 索引文件放在外部存储目录：<外部根>/<工作空间名>/unified-index/index.sqlite
// 中文/英文/数字统一用相邻 2-gram 写入 FTS5（unicode61 按空格分词），查询用短语匹配，
// 单字符查询退回 SQL LIKE；metadata（size+mtime）变化才重提取正文，未变化文件直接复用。
// 增量：同步时只处理新增/修改/删除文件；提取正文按文件粒度更新 FTS，后台异步并发。
import * as fs from "fs";
import * as path from "path";
import {compileFilter, isPathIndexable, type IndexFilter} from "../utils/index-filter";
import {buildFtsQuery, escapeLike, tokenizeIndexText} from "../utils/search-tokenizer";
import {extractReadableTextFromBuffer, isPotentialTextFile} from "../utils/file-text";
import {workspaceRuntimeFolder} from "../utils/external-storage";
import {parseWeightRules, weightForPath} from "../utils/weight-rules";

export interface UnifiedIndexRoot {
    fs: string;
    virtual: string;
}

interface SyncConfig {
    roots: UnifiedIndexRoot[];
    filter: {white: string; black: string};
    maxBytes: number;
    maxFiles: number;
    signature: string;
}

interface WalkedFile {
    fsPath: string;
    virtual: string;
    name: string;
    ext: string;
    size: number;
    mtimeMs: number;
}

interface ContentJob {
    id: number;
    fsPath: string;
    path: string;
    name: string;
    size: number;
}

const INDEX_FOLDER = "unified-index";
const INDEX_SCHEMA_VERSION = 1;
const INDEX_TOKENIZER_VERSION = 1;
const MAX_TEXT_CHARS = 400_000;
const MAX_DEPTH = 12;
const MAX_DIRS = 15_000;
const WALK_CONCURRENCY = 8;
const EXTRACT_CONCURRENCY = 4;
const STALE_REFRESH_MS = 60_000;

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function loadSqlite(): any | null {
    try {
        const proc = (globalThis as any).process;
        if (typeof proc?.getBuiltinModule === "function") {
            const mod = proc.getBuiltinModule("node:sqlite");
            if (mod?.DatabaseSync) return mod;
        }
    } catch {
        // fall through
    }
    return null;
}

function joinVirtual(base: string, name: string): string {
    if (!base) return "/" + name;
    if (base.endsWith("/")) return base + name;
    return base + "/" + name;
}

function clampInt(value: any, fallback: number, min: number, max: number): number {
    const n = Number(value);
    if (!Number.isFinite(n)) return fallback;
    return Math.max(min, Math.min(max, Math.round(n)));
}

function extractTagsFromText(text: string): string[] {
    const out: string[] = [];
    const fm = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---/.exec(text);
    if (fm) {
        const tagLine = /(?:^|\n)tags?:\s*(.+)/i.exec(fm[1]);
        if (tagLine) {
            for (const part of tagLine[1].replace(/[\[\]'"#]/g, "").split(/[,\s]+/)) {
                if (part.trim()) out.push(part.trim().toLowerCase());
            }
        }
        const list = /(?:^|\n)tags?:\s*\n((?:[ \t]+-[ \t]+.+\n?)+)/i.exec(fm[1]);
        if (list) {
            for (const m of list[1].matchAll(/-\s+(.+)/g)) {
                const tag = m[1].replace(/["'#\s]/g, "").toLowerCase();
                if (tag) out.push(tag);
            }
        }
    }
    const body = text.replace(/^---[\s\S]*?---/, "").replace(/```[\s\S]*?```/g, "");
    for (const m of body.matchAll(/(^|\s)#([\p{L}\p{N}_/-]+)/gu)) {
        if (m[2]) out.push(m[2].toLowerCase());
    }
    return Array.from(new Set(out));
}

function snippetOf(content: string, query: string): string {
    const lower = content.toLowerCase();
    const idx = query ? lower.indexOf(query.toLowerCase()) : -1;
    if (idx < 0) return content.slice(0, 140).replace(/\s+/g, " ").trim();
    const start = Math.max(0, idx - 60);
    return `${start > 0 ? "…" : ""}${content.slice(start, start + 180).replace(/\s+/g, " ").trim()}…`;
}

function normalizeRoots(raw: any): UnifiedIndexRoot[] {
    const list: UnifiedIndexRoot[] = Array.isArray(raw)
        ? raw.filter((r: any) => r && typeof r.fs === "string" && typeof r.virtual === "string" && r.fs && r.virtual)
            .map((r: any) => ({fs: String(r.fs), virtual: String(r.virtual)}))
        : [];
    const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    const ordered = [...list].sort((a, b) => norm(a.fs).length - norm(b.fs).length);
    const roots: UnifiedIndexRoot[] = [];
    for (const root of ordered) {
        const n = norm(root.fs);
        if (roots.some(k => n === norm(k.fs) || n.startsWith(norm(k.fs) + "/"))) continue;
        roots.push({
            fs: root.fs,
            virtual: root.virtual.replace(/\\/g, "/").replace(/\/+$/, "") || "/",
        });
    }
    return roots;
}

function foldIndexText(text: string, ignoreDiacritics = true): string {
    let s = String(text ?? "");
    if (ignoreDiacritics) {
        try {
            s = s.normalize("NFD").replace(/\p{M}+/gu, "");
        } catch { /* 保留原文 */ }
    }
    return s.toLowerCase();
}

function levenshteinWithin(a: string, b: string, max: number): boolean {
    if (Math.abs(a.length - b.length) > max) return false;
    let prev = Array.from({length: b.length + 1}, (_, i) => i);
    for (let i = 1; i <= a.length; i++) {
        const cur = [i];
        let rowMin = i;
        for (let j = 1; j <= b.length; j++) {
            const cost = a[i - 1] === b[j - 1] ? 0 : 1;
            const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
            cur[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > max) return false;
        prev = cur;
    }
    return prev[b.length] <= max;
}

function fuzzyNameMatchIndex(name: string, term: string, fuzziness: "0" | "1" | "2", ignoreDiacritics = true): boolean {
    if (fuzziness === "0") return false;
    const t = foldIndexText(term, ignoreDiacritics).trim();
    if (t.length < 3 || !/^[a-z0-9._-]+$/.test(t)) return false;
    const n = foldIndexText(name, ignoreDiacritics);
    const max = fuzziness === "2" && t.length >= 6 ? 2 : 1;
    const stem = n.replace(/\.[a-z0-9]{1,12}$/i, "");
    const tokens = n.split(/[^a-z0-9]+/).filter(Boolean);
    for (const cand of [...tokens, stem, n]) {
        if (cand && cand !== t && Math.abs(cand.length - t.length) <= max && levenshteinWithin(cand, t, max)) return true;
    }
    return false;
}

export class UnifiedIndexService {
    private readonly log: (msg: string) => void;
    private readonly workspace: string;
    private readonly sqlite: any | null;
    private db: any | null = null;
    private dbPath = "";
    private closed = false;
    private building = false;
    private phase = "idle";
    private indexed = 0;
    private total = 0;
    private lastSync = 0;
    private lastError = "";
    private truncated = false;
    private storedSignature = "";
    private activeConfig: SyncConfig | null = null;
    private pendingSync = false;
    private pendingRebuild = false;
    private pendingConfig: SyncConfig | null = null;
    private syncPromise: Promise<void> | null = null;
    private watchers: fs.FSWatcher[] = [];
    private watchTimer: any = null;
    private periodicTimer: any = null;

    constructor(workspace: string, log: (msg: string) => void) {
        this.workspace = workspace;
        this.log = log;
        this.sqlite = loadSqlite();
        if (!this.sqlite) this.log("[unified-index] node:sqlite unavailable, fallback to renderer");
        this.periodicTimer = setInterval(() => {
            if (this.closed || this.building || !this.activeConfig) return;
            if (Date.now() - this.lastSync > 5 * 60_000) void this.startSync(false, this.activeConfig);
        }, 5 * 60_000);
        this.periodicTimer?.unref?.();
    }

    public supported(): boolean {
        return !!this.sqlite;
    }

    public status(): any {
        let filesCount = 0;
        let docsCount = 0;
        let tagsCount = 0;
        let readableCount = 0;
        if (this.db) {
            try {
                filesCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM files").get() as any)?.n) || 0;
                docsCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM docs").get() as any)?.n) || 0;
                tagsCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM file_tags").get() as any)?.n) || 0;
                readableCount = Number((this.db.prepare("SELECT COUNT(*) AS n FROM files WHERE readable = 1").get() as any)?.n) || 0;
            } catch {
                // 统计失败不影响状态返回
            }
        }
        return {
            ok: true,
            supported: this.supported(),
            building: this.building,
            phase: this.phase,
            indexed: this.indexed,
            total: this.total,
            lastSync: this.lastSync,
            dbPath: this.dbPath,
            truncated: this.truncated,
            filesCount,
            docsCount,
            tagsCount,
            readableCount,
            error: this.lastError || undefined,
        };
    }

    /** 索引管理面板：按当前配置打开数据库并触发增量对账，返回完整状态与计数。 */
    public async inspect(req: any): Promise<any> {
        if (!this.sqlite) return {ok: false, supported: false, ...this.status(), error: "当前运行环境不支持 node:sqlite"};
        if (!this.ensureOpen(req)) return {ok: false, supported: false, ...this.status(), error: "索引数据库打开失败"};
        const cfg = this.buildConfig(req);
        if (cfg) {
            this.ensureConfig(cfg, false);
            if (this.building) await Promise.race([this.syncPromise || Promise.resolve(), sleep(500)]);
        }
        return {
            ...this.status(),
            configured: !!cfg,
            roots: cfg?.roots.map(r => r.virtual) || [],
            maxFiles: cfg?.maxFiles,
        };
    }

    /** 增量补索引：保留已有索引，按当前配置重新扫描并补齐缺失/过期的文件与正文。 */
    public async syncAll(req: any): Promise<any> {
        if (!this.sqlite) return {ok: false, supported: false, error: "当前运行环境不支持 node:sqlite"};
        if (!this.ensureOpen(req)) return {ok: false, supported: false, error: "索引数据库打开失败"};
        const cfg = this.buildConfig(req);
        if (!cfg) return {ok: false, error: "没有可扫描的根目录"};
        this.activeConfig = cfg;
        if (this.building) {
            this.pendingSync = true;
            this.pendingConfig = cfg;
        } else {
            this.startSync(false, cfg);
        }
        return {ok: true, ...this.status()};
    }

    /** 把给定路径（文件或文件夹）补进统一索引，不影响索引中其他文件。 */
    public async indexPaths(req: any): Promise<any> {
        if (!this.sqlite) return {ok: false, supported: false, error: "当前运行环境不支持 node:sqlite"};
        if (!this.ensureOpen(req)) return {ok: false, supported: false, error: "索引数据库打开失败"};
        const db = this.db!;
        const cfg = this.buildConfig(req);
        if (!cfg) return {ok: false, error: "没有可扫描的根目录"};
        if (this.building) {
            await Promise.race([this.syncPromise || Promise.resolve(), sleep(1500)]);
            if (this.building) return {ok: false, error: "索引正在构建中，请稍后再补索引", ...this.status()};
        }
        const rawTargets: any[] = Array.isArray(req?.targets) ? req.targets : [];
        if (!rawTargets.length) return {ok: false, error: "没有要补索引的路径"};
        const filter = compileFilter(cfg.filter.white, cfg.filter.black);
        const files: WalkedFile[] = [];
        const seen = new Set<string>();
        let skipped = 0;
        for (const raw of rawTargets) {
            const input = String(typeof raw === "string" ? raw : raw?.path || "").replace(/\\/g, "/").replace(/\/+$/, "");
            if (!input) { skipped++; continue; }
            const mapped = this.resolveTargetPath(input, cfg.roots);
            if (!mapped) { skipped++; continue; }
            let st: fs.Stats;
            try {
                st = await fs.promises.stat(mapped.fsPath);
            } catch {
                skipped++;
                continue;
            }
            if (st.isFile()) {
                if (!isPathIndexable(mapped.virtual, false, filter)) { skipped++; continue; }
                if (files.length >= cfg.maxFiles || seen.has(mapped.virtual)) continue;
                seen.add(mapped.virtual);
                files.push({
                    fsPath: mapped.fsPath,
                    virtual: mapped.virtual,
                    name: path.basename(mapped.fsPath),
                    ext: path.posix.extname(mapped.fsPath).toLowerCase(),
                    size: st.size,
                    mtimeMs: Math.round(st.mtimeMs),
                });
            } else if (st.isDirectory()) {
                if (!isPathIndexable(mapped.virtual, true, filter)) { skipped++; continue; }
                const limit = Math.max(1, cfg.maxFiles - files.length);
                const walk = await this.walkRoots([{fs: mapped.fsPath, virtual: mapped.virtual}], filter, limit);
                for (const file of walk.files) {
                    if (seen.has(file.virtual)) continue;
                    seen.add(file.virtual);
                    files.push(file);
                }
            } else {
                skipped++;
            }
            if (files.length >= cfg.maxFiles) break;
        }
        if (!files.length) {
            return {ok: true, indexed: 0, filesIndexed: 0, skipped, total: rawTargets.length, ...this.status()};
        }
        this.lastError = "";
        this.phase = "补索引";
        this.total = files.length;
        this.indexed = 0;
        const contentJobs: ContentJob[] = [];
        let filesIndexed = 0;
        try {
            this.withTransaction(db, () => {
                const getRow = db.prepare("SELECT id, size, mtime_ms, content_indexed FROM files WHERE path = ?");
                const delFts = db.prepare("DELETE FROM search_fts WHERE rowid = ?");
                const delDoc = db.prepare("DELETE FROM docs WHERE path = ?");
                const delTags = db.prepare("DELETE FROM file_tags WHERE path = ?");
                const insFile = db.prepare("INSERT INTO files(path, name, ext, size, mtime_ms, readable, content_indexed) VALUES (?,?,?,?,?,0,0)");
                const updMeta = db.prepare("UPDATE files SET name = ?, ext = ?, size = ?, mtime_ms = ?, readable = 0, content_indexed = 0 WHERE id = ?");
                const updContentFlag = db.prepare("UPDATE files SET content_indexed = ?, readable = ? WHERE id = ?");
                const insFts = db.prepare("INSERT INTO search_fts(rowid, path, name_tokens, path_tokens, content_tokens) VALUES (?,?,?,?,?)");
                const updFts = db.prepare("UPDATE search_fts SET path = ?, name_tokens = ?, path_tokens = ?, content_tokens = '' WHERE rowid = ?");
                for (const file of files) {
                    const prev = getRow.get(file.virtual) as any;
                    const nameTokens = tokenizeIndexText(file.name);
                    const pathTokens = tokenizeIndexText(file.virtual);
                    const needContent = isPotentialTextFile(file.virtual) && file.size <= cfg.maxBytes;
                    if (!prev) {
                        const info = insFile.run(file.virtual, file.name, file.ext, file.size, Math.round(file.mtimeMs));
                        const id = Number(info.lastInsertRowid);
                        insFts.run(id, file.virtual, nameTokens, pathTokens, "");
                        if (needContent) contentJobs.push({id, fsPath: file.fsPath, path: file.virtual, name: file.name, size: file.size});
                        else updContentFlag.run(1, 0, id);
                        filesIndexed++;
                    } else if (Number(prev.size) !== file.size || Number(prev.mtime_ms) !== Math.round(file.mtimeMs) || !Number(prev.content_indexed)) {
                        const id = Number(prev.id);
                        delDoc.run(file.virtual);
                        delTags.run(file.virtual);
                        updMeta.run(file.name, file.ext, file.size, Math.round(file.mtimeMs), id);
                        updFts.run(file.virtual, nameTokens, pathTokens, id);
                        if (needContent) contentJobs.push({id, fsPath: file.fsPath, path: file.virtual, name: file.name, size: file.size});
                        else updContentFlag.run(1, 0, id);
                        filesIndexed++;
                    } else if (!needContent) {
                        updContentFlag.run(1, 0, Number(prev.id));
                    }
                }
            });
            this.indexed = Math.max(0, filesIndexed - contentJobs.length);
            if (contentJobs.length) {
                let cursor = 0;
                let done = 0;
                const worker = async (): Promise<void> => {
                    for (;;) {
                        if (this.closed) return;
                        const idx = cursor++;
                        if (idx >= contentJobs.length) return;
                        await this.indexFile(contentJobs[idx], cfg.maxBytes);
                        done++;
                        this.indexed = Math.min(this.total, Math.max(0, filesIndexed - contentJobs.length) + done);
                        if (done % 25 === 0) await sleep(0);
                    }
                };
                await Promise.all(Array.from({length: Math.min(EXTRACT_CONCURRENCY, contentJobs.length)}, () => worker()));
            }
            this.indexed = filesIndexed;
            this.phase = this.building ? this.phase : "done";
            this.lastSync = Date.now();
            try {
                db.prepare("INSERT INTO meta(key, value) VALUES('last_sync', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(String(this.lastSync));
            } catch { /* ignore */ }
            if (this.storedSignature === cfg.signature && !this.building) this.activeConfig = cfg;
            return {ok: true, indexed: filesIndexed, filesIndexed, skipped, total: rawTargets.length, ...this.status()};
        } catch (e) {
            this.lastError = String((e as Error)?.message || e);
            this.phase = this.building ? this.phase : "error";
            return {ok: false, error: this.lastError, ...this.status()};
        }
    }

    private resolveTargetPath(virtual: string, roots: UnifiedIndexRoot[]): {fsPath: string; virtual: string} | null {
        const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
        const v = norm(virtual);
        const lower = v.toLowerCase();
        let best: {root: UnifiedIndexRoot; len: number} | null = null;
        for (const root of roots) {
            const rv = norm(root.virtual);
            const rl = rv.toLowerCase();
            if (lower === rl || lower.startsWith(rl + "/")) {
                if (!best || rv.length > best.len) best = {root, len: rv.length};
            }
        }
        if (!best) return null;
        const rv = norm(best.root.virtual);
        const rel = v.length > rv.length ? v.slice(rv.length) : "";
        const base = norm(best.root.fs);
        const fsPath = rel ? path.join(base, ...rel.replace(/^\/+/, "").split("/")) : base;
        return {fsPath, virtual: v};
    }

    public async rebuild(req: any): Promise<any> {
        if (!this.sqlite) return {ok: false, supported: false, error: "当前运行环境不支持 node:sqlite"};
        if (!this.ensureOpen(req)) return {ok: false, supported: false, error: "索引数据库打开失败"};
        const cfg = this.buildConfig(req);
        if (!cfg) return {ok: false, error: "没有可扫描的根目录"};
        this.activeConfig = cfg;
        this.startSync(true, cfg);
        return {ok: true, ...this.status()};
    }

    public async query(req: any): Promise<any> {
        if (!this.sqlite) return {ok: false, supported: false, error: "当前运行环境不支持 node:sqlite"};
        if (!this.ensureOpen(req)) return {ok: false, supported: false, error: "索引数据库打开失败"};
        const cfg = this.buildConfig(req);
        if (!cfg) return {ok: true, supported: true, hits: [], ...this.status()};

        this.ensureConfig(cfg, !!req?.forceRebuild);
        if (this.building) {
            // 小幅等待，让空库/小改动尽快完成；大索引由前端轮询状态后重试
            await Promise.race([this.syncPromise || Promise.resolve(), sleep(800)]);
        }

        const q = req?.query || {};
        const fuzziness: "0" | "1" | "2" = req?.fuzziness === "0" || req?.fuzziness === "2" ? req.fuzziness : "1";
        const ignoreDiacritics = req?.ignoreDiacritics !== false;
        const qText = String(q.text || "").trim();
        const textTerms: string[] = (Array.isArray(q.textTerms) ? this.stringList(q.textTerms) : (qText ? [qText] : []))
            .map(s => s.toLowerCase()).filter(Boolean);
        const phrases: string[] = this.stringList(q.phrases).map(s => s.toLowerCase()).filter(Boolean);
        const fileTerms: string[] = this.stringList(q.file).map(s => s.toLowerCase());
        const pathTerms: string[] = this.stringList(q.path).map(s => s.toLowerCase());
        const extTerms: string[] = this.stringList(q.ext).map(s => {
            const clean = s.toLowerCase();
            return clean.startsWith(".") ? clean : `.${clean}`;
        });
        const tagTerms: string[] = this.stringList(q.tag).map(s => s.toLowerCase());
        const contentTerms: string[] = this.stringList(q.content);
        const backlinkTerms: string[] = this.stringList(q.backlink).map(s => s.toLowerCase());
        const notTextTerms: string[] = this.stringList(q.notText).map(s => s.toLowerCase());
        const notPhrases: string[] = this.stringList(q.notPhrases).map(s => s.toLowerCase());
        const notFileTerms: string[] = this.stringList(q.notFile).map(s => s.toLowerCase());
        const notPathTerms: string[] = this.stringList(q.notPath).map(s => s.toLowerCase());
        const notExtTerms: string[] = this.stringList(q.notExt).map(s => {
            const clean = s.toLowerCase();
            return clean.startsWith(".") ? clean : `.${clean}`;
        });
        const notTagTerms: string[] = this.stringList(q.notTag).map(s => s.toLowerCase());
        const notContentTerms: string[] = this.stringList(q.notContent).map(s => s.toLowerCase());
        const notBacklinkTerms: string[] = this.stringList(q.notBacklink).map(s => s.toLowerCase());
        const hasAnyFilter = textTerms.length > 0 || phrases.length > 0 || fileTerms.length > 0 || pathTerms.length > 0
            || extTerms.length > 0 || tagTerms.length > 0 || contentTerms.length > 0 || backlinkTerms.length > 0;

        if (!hasAnyFilter || !this.db) {
            return {ok: true, supported: true, hits: [], ...this.status()};
        }

        const ftsTerms: Array<{text: string; col?: "content_tokens"}> = [];
        for (const t of textTerms) ftsTerms.push({text: t});
        for (const t of phrases) ftsTerms.push({text: t});
        for (const t of contentTerms) ftsTerms.push({text: t, col: "content_tokens"});
        const built = buildFtsQuery(ftsTerms);
        const useFts = !!built.match;

        const where: string[] = [];
        const params: any[] = [];
        if (useFts) {
            where.push("search_fts MATCH ?");
            params.push(built.match);
        }
        for (const term of fileTerms) {
            where.push("LOWER(f.name) LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(term)}%`);
        }
        for (const term of pathTerms) {
            where.push("LOWER(f.path) LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(term)}%`);
        }
        for (const clean of extTerms) {
            where.push("f.ext = ?");
            params.push(clean);
        }
        for (const term of tagTerms) {
            where.push("EXISTS (SELECT 1 FROM file_tags ft WHERE ft.path = f.path AND (ft.tag = ? OR ft.tag LIKE ? ESCAPE '\\'))");
            params.push(term, `${escapeLike(term)}/%`);
        }
        const appendBacklinkCondition = (term: string, negate: boolean) => {
            const clean = term.toLowerCase().replace(/^#+/, "").replace(/\.md$/i, "").replace(/^\/+/, "");
            if (!clean) return;
            const e = escapeLike(clean);
            const patterns = [
                `%[[${e}]]%`, `%[[${e}|%`, `%[[${e}#%`,
                `%/${e}]]%`, `%/${e}|%`, `%/${e}#%`,
                `%](${e})%`, `%](${e}.md%`,
            ];
            const ors = patterns.map(() => "LOWER(COALESCE(d.raw_text, '')) LIKE ? ESCAPE '\\'");
            where.push(`${negate ? "NOT " : ""}(${ors.join(" OR ")})`);
            params.push(...patterns);
        };
        for (const phrase of phrases) {
            where.push("LOWER(COALESCE(d.raw_text, '')) LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(phrase)}%`);
        }
        for (const term of backlinkTerms) appendBacklinkCondition(term, false);
        for (const term of notTextTerms) {
            const like = `%${escapeLike(term)}%`;
            where.push("NOT (LOWER(f.name) LIKE ? ESCAPE '\\' OR LOWER(f.path) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(d.raw_text, '')) LIKE ? ESCAPE '\\')");
            params.push(like, like, like);
        }
        for (const phrase of notPhrases) {
            where.push("LOWER(COALESCE(d.raw_text, '')) NOT LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(phrase)}%`);
        }
        for (const term of notFileTerms) {
            where.push("LOWER(f.name) NOT LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(term)}%`);
        }
        for (const term of notPathTerms) {
            where.push("LOWER(f.path) NOT LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(term)}%`);
        }
        for (const clean of notExtTerms) {
            where.push("f.ext != ?");
            params.push(clean);
        }
        for (const term of notTagTerms) {
            where.push("NOT EXISTS (SELECT 1 FROM file_tags ft WHERE ft.path = f.path AND (ft.tag = ? OR ft.tag LIKE ? ESCAPE '\\'))");
            params.push(term, `${escapeLike(term)}/%`);
        }
        for (const term of notContentTerms) {
            where.push("LOWER(COALESCE(d.raw_text, '')) NOT LIKE ? ESCAPE '\\'");
            params.push(`%${escapeLike(term)}%`);
        }
        for (const term of notBacklinkTerms) appendBacklinkCondition(term, true);
        for (const single of built.singles) {
            const like = `%${escapeLike(single.text)}%`;
            if (single.col === "content_tokens") {
                where.push("LOWER(COALESCE(d.raw_text, '')) LIKE ? ESCAPE '\\'");
                params.push(like);
            } else {
                where.push("(LOWER(f.name) LIKE ? ESCAPE '\\' OR LOWER(f.path) LIKE ? ESCAPE '\\' OR LOWER(COALESCE(d.raw_text, '')) LIKE ? ESCAPE '\\')");
                params.push(like, like, like);
            }
        }

        const from = useFts
            ? "search_fts JOIN files f ON f.id = search_fts.rowid LEFT JOIN docs d ON d.path = f.path"
            : "files f LEFT JOIN docs d ON d.path = f.path";
        if (!where.length) {
            // 只有标点/空白等无法构成检索条件的查询（不能把全库文件都返回）
            return {ok: true, supported: true, hits: [], ...this.status()};
        }
        const rankExpr = useFts ? "bm25(search_fts, 0.0, 10.0, 4.0, 1.0)" : "0";
        const order = useFts ? "rank ASC, f.path ASC" : "f.path ASC";
        const sql = `SELECT f.path AS path, f.name AS name, f.ext AS ext, f.mtime_ms AS mtimeMs, ${rankExpr} AS rank
            FROM ${from}
            WHERE ${where.length ? where.join(" AND ") : "1=1"}
            ORDER BY ${order}
            LIMIT ?`;
        params.push(300);

        let rows: any[] = [];
        try {
            rows = this.db.prepare(sql).all(...params) as any[];
        } catch (e) {
            this.log(`[unified-index] query failed: ${(e as Error)?.message || e} match=${built.match}`);
            return {ok: true, supported: true, hits: [], ...this.status(), error: `索引查询失败：${(e as Error)?.message || e}`};
        }

        const rules = parseWeightRules(this.stringList(req?.weightRules));
        const baseScore = Math.max(0.1, useFts ? 1 : (textTerms.length ? 30 : 0) + (phrases.length ? 30 : 0) + (fileTerms.length ? 30 : 0) + (contentTerms.length ? 30 : 0) + (tagTerms.length ? 25 : 0) + (backlinkTerms.length ? 25 : 1));
        const ranked = rows.map(row => {
            const rank = Number(row.rank) || 0;
            const bm25Score = useFts ? Math.max(0.1, -rank * 10) : baseScore;
            return {
                path: String(row.path),
                name: String(row.name),
                mtimeMs: Number(row.mtimeMs) || 0,
                score: bm25Score + weightForPath(String(row.path), rules),
            };
        });
        ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
        const limit = clampInt(req?.limit, 80, 1, 200);

        // SQLite FTS 只做精确词；精确零命中时按文件名做一次拼写模糊补充（不读正文）。
        if (!ranked.length && fuzziness !== "0" && textTerms.length > 0
            && textTerms.every(t => /^[a-z0-9._-]{3,}$/.test(foldIndexText(t, ignoreDiacritics)))
            && !phrases.length && !contentTerms.length && !backlinkTerms.length
            && !notTextTerms.length && !notPhrases.length && !notFileTerms.length && !notPathTerms.length
            && !notExtTerms.length && !notTagTerms.length && !notContentTerms.length && !notBacklinkTerms.length) {
            const fw: string[] = [];
            const fp: any[] = [];
            for (const term of fileTerms) {
                fw.push("LOWER(f.name) LIKE ? ESCAPE '\\'");
                fp.push(`%${escapeLike(term)}%`);
            }
            for (const term of pathTerms) {
                fw.push("LOWER(f.path) LIKE ? ESCAPE '\\'");
                fp.push(`%${escapeLike(term)}%`);
            }
            for (const clean of extTerms) {
                fw.push("f.ext = ?");
                fp.push(clean);
            }
            for (const term of tagTerms) {
                fw.push("EXISTS (SELECT 1 FROM file_tags ft WHERE ft.path = f.path AND (ft.tag = ? OR ft.tag LIKE ? ESCAPE '\\'))");
                fp.push(term, `${escapeLike(term)}/%`);
            }
            try {
                const fsql = `SELECT f.path AS path, f.name AS name, f.mtime_ms AS mtimeMs FROM files f
                    WHERE ${fw.length ? fw.join(" AND ") : "1=1"} LIMIT 20000`;
                const frows = this.db.prepare(fsql).all(...fp) as any[];
                for (const row of frows) {
                    const nm = String(row.name || "");
                    const folded = foldIndexText(nm, ignoreDiacritics);
                    if (!textTerms.every(term => folded.includes(foldIndexText(term, ignoreDiacritics))
                        || fuzzyNameMatchIndex(nm, term, fuzziness, ignoreDiacritics))) continue;
                    ranked.push({
                        path: String(row.path),
                        name: nm,
                        mtimeMs: Number(row.mtimeMs) || 0,
                        score: 60 + 25 * textTerms.length + weightForPath(String(row.path), rules),
                    });
                }
                ranked.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
            } catch { /* 模糊补充失败时按无结果返回 */ }
        }
        const top = ranked.slice(0, limit);

        const snippetQuery = String(req?.snippetQuery || qText || textTerms[0] || phrases[0] || contentTerms[0] || tagTerms[0] || backlinkTerms[0] || "");
        const getDoc = this.db.prepare("SELECT raw_text FROM docs WHERE path = ?");
        const hits = top.map(hit => {
            let snippet = "";
            if (snippetQuery) {
                try {
                    const doc = getDoc.get(hit.path) as any;
                    const raw = String(doc?.raw_text || "");
                    if (raw) snippet = snippetOf(raw, snippetQuery);
                } catch {
                    // ignore snippet error
                }
            }
            return {
                path: hit.path,
                name: hit.name,
                source: "本地" as const,
                score: hit.score,
                mtimeMs: hit.mtimeMs,
                snippet,
            };
        });
        return {ok: true, supported: true, hits, ...this.status()};
    }

    public shutdown(): void {
        this.closed = true;
        this.closeWatchers();
        if (this.periodicTimer) {
            clearInterval(this.periodicTimer);
            this.periodicTimer = null;
        }
        try {
            this.db?.close();
        } catch {
            // ignore
        }
        this.db = null;
    }

    // ===== 配置 / 打开数据库 =====

    private stringList(raw: any): string[] {
        if (Array.isArray(raw)) return raw.map(v => String(v ?? "").trim()).filter(Boolean);
        const s = String(raw ?? "").trim();
        return s ? [s] : [];
    }

    private buildConfig(req: any): SyncConfig | null {
        const roots = normalizeRoots(req?.roots);
        if (!roots.length) return null;
        const filter = {
            white: String(req?.filter?.white || ""),
            black: String(req?.filter?.black || ""),
        };
        const maxBytes = clampInt(req?.maxBytes, 1024 * 1024, 1024, 64 * 1024 * 1024);
        const maxFiles = clampInt(req?.maxFiles, 12000, 100, 100_000);
        const signature = JSON.stringify({
            schema: INDEX_SCHEMA_VERSION,
            tokenizer: INDEX_TOKENIZER_VERSION,
            roots: roots.map(r => ({fs: r.fs.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase(), virtual: r.virtual.toLowerCase()})),
            white: filter.white,
            black: filter.black,
            maxBytes,
            maxFiles,
        });
        return {roots, filter, maxBytes, maxFiles, signature};
    }

    private ensureOpen(req: any): boolean {
        if (!this.sqlite || this.closed) return false;
        const dir = workspaceRuntimeFolder(INDEX_FOLDER, String(req?.storageRoot || ""), this.workspace);
        const dbPath = path.join(dir, "index.sqlite");
        if (this.db && this.dbPath === dbPath) return true;
        try {
            this.closeWatchers();
            try {
                this.db?.close();
            } catch {
                // ignore
            }
            this.db = null;
            fs.mkdirSync(dir, {recursive: true});
            const db = new this.sqlite.DatabaseSync(dbPath);
            db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = 3000;");
            db.exec(`
                CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
                CREATE TABLE IF NOT EXISTS files(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    path TEXT NOT NULL UNIQUE,
                    name TEXT NOT NULL,
                    ext TEXT NOT NULL,
                    size INTEGER NOT NULL DEFAULT 0,
                    mtime_ms INTEGER NOT NULL DEFAULT 0,
                    readable INTEGER NOT NULL DEFAULT 0,
                    content_indexed INTEGER NOT NULL DEFAULT 0
                );
                CREATE INDEX IF NOT EXISTS idx_files_ext ON files(ext);
                CREATE TABLE IF NOT EXISTS docs(path TEXT PRIMARY KEY, raw_text TEXT NOT NULL DEFAULT '');
                CREATE TABLE IF NOT EXISTS file_tags(path TEXT NOT NULL, tag TEXT NOT NULL, PRIMARY KEY(path, tag));
                CREATE INDEX IF NOT EXISTS idx_file_tags_tag ON file_tags(tag);
                CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
                    path UNINDEXED, name_tokens, path_tokens, content_tokens, tokenize='unicode61'
                );
            `);
            const schemaRow = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get() as any;
            if (String(schemaRow?.value || "") !== String(INDEX_SCHEMA_VERSION)) {
                // 旧 schema（或首次建库残留）整表重建
                db.exec("BEGIN; DELETE FROM search_fts; DELETE FROM files; DELETE FROM docs; DELETE FROM file_tags; DELETE FROM meta; COMMIT;");
                db.prepare("INSERT INTO meta(key, value) VALUES('schema_version', ?)").run(String(INDEX_SCHEMA_VERSION));
            }
            this.db = db;
            this.dbPath = dbPath;
            const sigRow = db.prepare("SELECT value FROM meta WHERE key = 'config_signature'").get() as any;
            const lastRow = db.prepare("SELECT value FROM meta WHERE key = 'last_sync'").get() as any;
            this.storedSignature = String(sigRow?.value || "");
            this.lastSync = Number(lastRow?.value) || 0;
            this.activeConfig = null;
            this.phase = "idle";
            this.indexed = 0;
            this.total = 0;
            this.truncated = false;
            return true;
        } catch (e) {
            this.lastError = String((e as Error)?.message || e);
            this.log(`[unified-index] open failed ${dbPath}: ${this.lastError}`);
            try {
                this.db?.close();
            } catch {
                // ignore
            }
            this.db = null;
            this.dbPath = "";
            return false;
        }
    }

    private ensureConfig(cfg: SyncConfig, forceRebuild: boolean): void {
        this.activeConfig = cfg;
        if (forceRebuild || cfg.signature !== this.storedSignature) {
            this.closeWatchers();
            this.startSync(forceRebuild, cfg);
            return;
        }
        if (Date.now() - this.lastSync > STALE_REFRESH_MS && !this.building) {
            this.startSync(false, cfg);
            return;
        }
        if (!this.building) this.attachWatchers(cfg);
        this.phase = this.phase === "idle" ? "done" : this.phase;
    }

    // ===== 同步 =====

    private startSync(rebuild: boolean, cfg: SyncConfig): void {
        if (this.closed) return;
        if (this.building) {
            this.pendingSync = true;
            this.pendingRebuild = this.pendingRebuild || rebuild;
            this.pendingConfig = cfg;
            return;
        }
        this.building = true;
        this.pendingSync = false;
        this.pendingRebuild = false;
        this.pendingConfig = null;
        this.syncPromise = (async () => {
            let curRebuild = rebuild;
            let curCfg = cfg;
            for (;;) {
                this.pendingSync = false;
                this.pendingRebuild = false;
                this.pendingConfig = null;
                await this.runSync(curRebuild, curCfg);
                if (!this.pendingSync || this.closed) break;
                curRebuild = this.pendingRebuild;
                curCfg = this.pendingConfig || curCfg;
            }
        })().catch(e => {
            this.lastError = String((e as Error)?.message || e);
            this.phase = "error";
            this.log(`[unified-index] sync crashed: ${(e as Error)?.stack || e}`);
        }).finally(() => {
            this.building = false;
            this.syncPromise = null;
        });
    }

    private wipeIndex(): void {
        const db = this.db!;
        db.exec("BEGIN");
        try {
            db.exec("DELETE FROM search_fts; DELETE FROM files; DELETE FROM docs; DELETE FROM file_tags;");
            db.exec("DELETE FROM sqlite_sequence WHERE name = 'files'");
            db.exec("COMMIT");
        } catch (e) {
            try { db.exec("ROLLBACK"); } catch { /* ignore */ }
            throw e;
        }
    }

    private async runSync(rebuild: boolean, cfg: SyncConfig): Promise<void> {
        const db = this.db;
        if (!db || this.closed) return;
        this.lastError = "";
        try {
            if (rebuild) this.wipeIndex();
            this.phase = "扫描文件";
            this.indexed = 0;
            this.total = 0;
            this.truncated = false;
            const filter = compileFilter(cfg.filter.white, cfg.filter.black);
            const walk = await this.walkRoots(cfg.roots, filter, cfg.maxFiles);
            if (this.closed) return;
            const files = walk.files;
            this.total = files.length;
            this.truncated = walk.truncated;

            const existingRows = db.prepare("SELECT id, path, size, mtime_ms, content_indexed FROM files").all() as any[];
            const existing = new Map<string, {id: number; size: number; mtimeMs: number; contentIndexed: number}>();
            for (const row of existingRows) {
                existing.set(String(row.path), {
                    id: Number(row.id),
                    size: Number(row.size) || 0,
                    mtimeMs: Number(row.mtime_ms) || 0,
                    contentIndexed: Number(row.content_indexed) || 0,
                });
            }
            const alive = new Set(files.map(f => f.virtual));
            const deletedPaths: Array<{path: string; id: number}> = [];
            if (!walk.truncated) {
                for (const [p, info] of existing) {
                    if (!alive.has(p)) deletedPaths.push({path: p, id: info.id});
                }
            }

            const stmt = {
                delFts: db.prepare("DELETE FROM search_fts WHERE rowid = ?"),
                delDoc: db.prepare("DELETE FROM docs WHERE path = ?"),
                delTags: db.prepare("DELETE FROM file_tags WHERE path = ?"),
                delFile: db.prepare("DELETE FROM files WHERE path = ?"),
                insFile: db.prepare("INSERT INTO files(path, name, ext, size, mtime_ms, readable, content_indexed) VALUES (?,?,?,?,?,0,0)"),
                updMeta: db.prepare("UPDATE files SET name = ?, ext = ?, size = ?, mtime_ms = ?, readable = 0, content_indexed = 0 WHERE id = ?"),
                updContentFlag: db.prepare("UPDATE files SET content_indexed = ?, readable = ? WHERE id = ?"),
                insFts: db.prepare("INSERT INTO search_fts(rowid, path, name_tokens, path_tokens, content_tokens) VALUES (?,?,?,?,?)"),
                updFts: db.prepare("UPDATE search_fts SET path = ?, name_tokens = ?, path_tokens = ?, content_tokens = '' WHERE rowid = ?"),
            };

            if (deletedPaths.length) {
                this.withTransaction(db, () => {
                    for (const item of deletedPaths) {
                        stmt.delFts.run(item.id);
                        stmt.delDoc.run(item.path);
                        stmt.delTags.run(item.path);
                        stmt.delFile.run(item.path);
                    }
                });
            }

            const contentJobs: ContentJob[] = [];
            const seenNew = new Set<string>();
            let batch: WalkedFile[] = [];
            const flushMeta = () => {
                if (!batch.length) return;
                this.withTransaction(db, () => {
                    for (const file of batch) {
                        const prev = existing.get(file.virtual);
                        const nameTokens = tokenizeIndexText(file.name);
                        const pathTokens = tokenizeIndexText(file.virtual);
                        const needContent = isPotentialTextFile(file.virtual) && file.size <= cfg.maxBytes;
                        if (!prev) {
                            const info = stmt.insFile.run(file.virtual, file.name, file.ext, file.size, Math.round(file.mtimeMs));
                            const id = Number(info.lastInsertRowid);
                            stmt.insFts.run(id, file.virtual, nameTokens, pathTokens, "");
                            if (needContent) contentJobs.push({id, fsPath: file.fsPath, path: file.virtual, name: file.name, size: file.size});
                            else stmt.updContentFlag.run(1, 0, id);
                        } else if (prev.size !== file.size || prev.mtimeMs !== Math.round(file.mtimeMs)) {
                            const id = prev.id;
                            stmt.delDoc.run(file.virtual);
                            stmt.delTags.run(file.virtual);
                            stmt.updMeta.run(file.name, file.ext, file.size, Math.round(file.mtimeMs), id);
                            stmt.updFts.run(file.virtual, nameTokens, pathTokens, id);
                            if (needContent) contentJobs.push({id, fsPath: file.fsPath, path: file.virtual, name: file.name, size: file.size});
                            else stmt.updContentFlag.run(1, 0, id);
                        } else {
                            // metadata 没变：之前没提取成功/未提取的（content_indexed=0）重试
                            if (!prev.contentIndexed && needContent && !seenNew.has(file.virtual)) {
                                contentJobs.push({id: prev.id, fsPath: file.fsPath, path: file.virtual, name: file.name, size: file.size});
                            }
                            if (!prev.contentIndexed && !needContent) stmt.updContentFlag.run(1, 0, prev.id);
                        }
                        seenNew.add(file.virtual);
                    }
                });
                batch = [];
            };

            for (let i = 0; i < files.length; i++) {
                if (this.closed) return;
                batch.push(files[i]);
                if (batch.length >= 120) {
                    flushMeta();
                    await sleep(0);
                }
            }
            flushMeta();
            if (this.closed) return;

            this.phase = "提取正文";
            this.indexed = Math.max(0, files.length - contentJobs.length);
            if (contentJobs.length) {
                let cursor = 0;
                let done = 0;
                const worker = async (): Promise<void> => {
                    for (;;) {
                        if (this.closed) return;
                        const idx = cursor++;
                        if (idx >= contentJobs.length) return;
                        const job = contentJobs[idx];
                        await this.indexFile(job, cfg.maxBytes);
                        done++;
                        this.indexed = Math.min(this.total, Math.max(0, files.length - contentJobs.length) + done);
                        if (done % 25 === 0) await sleep(0);
                    }
                };
                await Promise.all(Array.from({length: Math.min(EXTRACT_CONCURRENCY, contentJobs.length)}, () => worker()));
            }
            if (this.closed) return;

            this.withTransaction(db, () => {
                const upsert = db.prepare("INSERT INTO meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
                upsert.run("config_signature", cfg.signature);
                upsert.run("last_sync", String(Date.now()));
                upsert.run("roots_json", JSON.stringify(cfg.roots));
                upsert.run("max_bytes", String(cfg.maxBytes));
                upsert.run("max_files", String(cfg.maxFiles));
            });
            this.storedSignature = cfg.signature;
            this.activeConfig = cfg;
            this.lastSync = Date.now();
            this.indexed = this.total;
            this.phase = "done";
            this.attachWatchers(cfg);
            this.log(`[unified-index] sync done files=${files.length} contentJobs=${contentJobs.length} truncated=${walk.truncated} db=${this.dbPath}`);
        } catch (e) {
            this.lastError = String((e as Error)?.message || e);
            this.phase = "error";
            this.log(`[unified-index] sync failed: ${(e as Error)?.stack || e}`);
        }
    }

    private withTransaction<T>(db: any, fn: () => T): T {
        db.exec("BEGIN");
        try {
            const result = fn();
            db.exec("COMMIT");
            return result;
        } catch (e) {
            try { db.exec("ROLLBACK"); } catch { /* ignore */ }
            throw e;
        }
    }

    private async indexFile(job: ContentJob, maxBytes: number): Promise<void> {
        const db = this.db;
        if (!db) return;
        try {
            const buf = await fs.promises.readFile(job.fsPath);
            if (buf.byteLength > maxBytes) return; // 之后 maxBytes 变大时 config 变化会重试
            const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer;
            const extracted = await extractReadableTextFromBuffer(job.path, ab, maxBytes);
            const text = extracted.readable ? extracted.text.slice(0, MAX_TEXT_CHARS) : "";
            const tags = extracted.readable ? extractTagsFromText(text) : [];
            const contentTokens = text ? tokenizeIndexText(text) : "";
            const markIndexed = extracted.skipped === "too-large" ? 0 : 1;
            const readable = extracted.readable ? 1 : 0;
            this.withTransaction(db, () => {
                db.prepare("UPDATE files SET readable = ?, content_indexed = ? WHERE id = ?").run(readable, markIndexed, job.id);
                db.prepare("DELETE FROM docs WHERE path = ?").run(job.path);
                if (text) db.prepare("INSERT INTO docs(path, raw_text) VALUES (?, ?)").run(job.path, text);
                db.prepare("DELETE FROM file_tags WHERE path = ?").run(job.path);
                if (tags.length) {
                    const insTag = db.prepare("INSERT OR IGNORE INTO file_tags(path, tag) VALUES (?, ?)");
                    for (const tag of tags) insTag.run(job.path, tag);
                }
                db.prepare("UPDATE search_fts SET content_tokens = ? WHERE rowid = ?").run(contentTokens, job.id);
            });
        } catch {
            // 单个文件失败不影响整次索引；content_indexed 保持 0，下次同步重试
        }
    }

    private async walkRoots(roots: UnifiedIndexRoot[], filter: IndexFilter, maxFiles: number): Promise<{files: WalkedFile[]; truncated: boolean}> {
        const files: WalkedFile[] = [];
        const seen = new Set<string>();
        const queue: {fs: string; virtual: string; depth: number}[] = roots.map(r => ({fs: r.fs, virtual: r.virtual, depth: 0}));
        let dirs = 0;
        let active = 0;
        let truncated = false;

        const worker = async (): Promise<void> => {
            for (;;) {
                if (truncated) return;
                const job = queue.shift();
                if (!job) {
                    if (active === 0) return;
                    await sleep(10);
                    continue;
                }
                if (job.depth > MAX_DEPTH) continue;
                if (dirs >= MAX_DIRS) {
                    truncated = true;
                    return;
                }
                if (!isPathIndexable(job.virtual, true, filter)) continue;
                active++;
                dirs++;
                let entries: fs.Dirent[] = [];
                try {
                    entries = await fs.promises.readdir(job.fs, {withFileTypes: true});
                } catch {
                    active--;
                    continue;
                }
                for (const entry of entries) {
                    if (entry.name.startsWith(".")) continue;
                    if (entry.isSymbolicLink()) continue;
                    const full = path.join(job.fs, entry.name);
                    const virt = joinVirtual(job.virtual, entry.name);
                    if (entry.isDirectory()) {
                        queue.push({fs: full, virtual: virt, depth: job.depth + 1});
                        continue;
                    }
                    if (!entry.isFile()) continue;
                    if (files.length >= maxFiles) {
                        truncated = true;
                        break;
                    }
                    if (!isPathIndexable(virt, false, filter)) continue;
                    if (seen.has(virt)) continue;
                    let st: fs.Stats;
                    try {
                        st = await fs.promises.stat(full);
                    } catch {
                        continue;
                    }
                    seen.add(virt);
                    files.push({
                        fsPath: full,
                        virtual: virt,
                        name: entry.name,
                        ext: path.posix.extname(entry.name).toLowerCase(),
                        size: st.size,
                        mtimeMs: Math.round(st.mtimeMs),
                    });
                }
                active--;
            }
        };
        await Promise.all(Array.from({length: WALK_CONCURRENCY}, () => worker()));
        return {files, truncated};
    }

    // ===== 文件监听 =====

    private closeWatchers(): void {
        if (this.watchTimer) {
            clearTimeout(this.watchTimer);
            this.watchTimer = null;
        }
        for (const watcher of this.watchers) {
            try { watcher.close(); } catch { /* ignore */ }
        }
        this.watchers = [];
    }

    private attachWatchers(cfg: SyncConfig): void {
        if (this.closed || !cfg.roots.length) return;
        if (this.watchers.length && this.activeConfig?.signature === cfg.signature) return;
        this.closeWatchers();
        for (const root of cfg.roots) {
            try {
                const watcher = fs.watch(root.fs, {recursive: true}, () => {
                    if (this.closed) return;
                    if (this.watchTimer) clearTimeout(this.watchTimer);
                    this.watchTimer = setTimeout(() => {
                        this.watchTimer = null;
                        if (!this.closed && !this.building && this.activeConfig) {
                            void this.startSync(false, this.activeConfig);
                        }
                    }, 1200);
                    this.watchTimer?.unref?.();
                });
                watcher.on("error", () => { /* 目录被移除等，下次查询/定时对账处理 */ });
                this.watchers.push(watcher);
            } catch {
                // Linux 等不支持 recursive 的平台：退回查询时 60s 对账
            }
        }
    }
}