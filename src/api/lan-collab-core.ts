// 局域网实时协作：无依赖的文本序列 CRDT。
//
// 对齐参考仓库 lan-vault-sync 上游「多人同时编辑同一篇 Markdown」的能力。
// 这里不引入 Yjs 依赖，而是用可离线合并的字符级 RGA：
//   - 每个字符有唯一身份证 (site, clock) 与左邻锚点 left；
//   - 插入：批量文本共享连续 clock，首字符挂 left，后续字符链式挂在同批前一字符后；
//   - 删除：只给目标字符打 tombstone（按同站点连续 clock 合并区间），
//     所以两端同时删改也不会让文本错位或丢字；
//   - 并发插入同一位置时按 (clock, site) 降序确定唯一顺序，所有副本看到同一结果；
//   - 操作按 opId 幂等，重复推送/断线重连不会重复插入。
//
// 该文件只包含纯逻辑，浏览器与思源桌面端都可用；服务端房间、客户端会话分别在
// api/lan-sync.ts 路由与 api/lan-sync-collab.ts 中接入。

export type LanCrdtCharId = [string, number];

export interface LanCrdtInsertOp {
    opId: string;
    site: string;
    kind: "ins";
    /** 首字符 clock；同一批字符依次占用 clock..clock+text.length-1 */
    clock: number;
    /** 首字符左邻锚点；null 表示插在文首（按 id 排序决定多个文首插入的顺序） */
    left: LanCrdtCharId | null;
    text: string;
}

export interface LanCrdtDeleteRange {
    site: string;
    from: number;
    to: number;
}

export interface LanCrdtDeleteOp {
    opId: string;
    site: string;
    kind: "del";
    ranges: LanCrdtDeleteRange[];
}

export type LanCrdtOp = LanCrdtInsertOp | LanCrdtDeleteOp;

export interface LanCrdtItem {
    site: string;
    clock: number;
    left: string | null;
    ch: string;
    deleted: boolean;
}

export interface LanCrdtLiveChar {
    id: LanCrdtCharId;
    key: string;
    ch: string;
}

export interface LanCrdtStoredOp {
    seq: number;
    op: LanCrdtOp;
}

const ROOT_KEY = "\u0000root";
const MAX_INSERT_CHARS = 2_000_000;
const MAX_DELETE_RANGES = 2000;

export function crdtCharKey(id: LanCrdtCharId): string {
    return `${encodeURIComponent(String(id[0]))}\u0001${Math.floor(Number(id[1]))}`;
}

function keyOf(site: string, clock: number): string {
    return `${encodeURIComponent(String(site))}\u0001${Math.floor(Number(clock))}`;
}

function idKey(id: LanCrdtCharId | null | undefined): string {
    return id ? crdtCharKey(id) : "";
}

export function makeCrdtSiteId(): string {
    return "s" + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function makeCrdtOpId(site: string, counter: number): string {
    return `${site}-${Date.now().toString(36)}-${counter}`;
}

/** 服务端入口必须调用：拒绝畸形 / 超大操作，避免异常请求污染房间状态。 */
export function isValidLanCrdtOp(op: any): op is LanCrdtOp {
    if (!op || typeof op !== "object" || Array.isArray(op)) return false;
    if (typeof op.opId !== "string" || !op.opId || op.opId.length > 160) return false;
    if (typeof op.site !== "string" || !op.site || op.site.length > 96) return false;
    if (op.kind === "ins") {
        if (!Number.isFinite(Number(op.clock)) || Number(op.clock) < 0) return false;
        if (op.left !== null && op.left !== undefined) {
            if (!Array.isArray(op.left) || op.left.length !== 2) return false;
            if (typeof op.left[0] !== "string" || !op.left[0] || !Number.isFinite(Number(op.left[1]))) return false;
            if (Number(op.left[1]) < 0) return false;
        }
        if (typeof op.text !== "string" || op.text.length > MAX_INSERT_CHARS) return false;
        return op.text.length > 0;
    }
    if (op.kind === "del") {
        if (!Array.isArray(op.ranges) || op.ranges.length === 0 || op.ranges.length > MAX_DELETE_RANGES) return false;
        for (const r of op.ranges) {
            if (!r || typeof r !== "object") return false;
            if (typeof r.site !== "string" || !r.site || r.site.length > 96) return false;
            const from = Number(r.from);
            const to = Number(r.to);
            if (!Number.isFinite(from) || !Number.isFinite(to)) return false;
            if (from < 0 || to < from || to - from > MAX_INSERT_CHARS) return false;
        }
        return true;
    }
    return false;
}

function siblingOrder(a: LanCrdtItem, b: LanCrdtItem): number {
    // 同一锚点下：后写入（clock 更大）的字符排在前面，这样在文首/两字符之间
    // 连续插入总能落在旧内容之前；clock 相同则用 site 字典序兜底，保证全副本一致。
    if (b.clock !== a.clock) return b.clock - a.clock;
    if (a.site === b.site) return 0;
    return a.site > b.site ? -1 : 1;
}

export class LanTextDoc {
    private items = new Map<string, LanCrdtItem>();
    private seenOps = new Set<string>();
    private pendingDeletes = new Set<string>();
    private maxClock = 0;
    private opCounter = 0;

    get size(): number {
        return this.items.size;
    }

    hasOp(opId: string): boolean {
        return this.seenOps.has(String(opId || ""));
    }

    maxCharClock(): number {
        return this.maxClock;
    }

    /** 幂等应用一条操作；返回 false 表示重复或无效操作。 */
    applyOp(op: LanCrdtOp): boolean {
        if (!isValidLanCrdtOp(op)) return false;
        if (this.seenOps.has(op.opId)) return false;
        this.seenOps.add(op.opId);
        if (op.kind === "ins") {
            const baseClock = Math.floor(Number(op.clock));
            const left = op.left ? ([String(op.left[0]), Math.floor(Number(op.left[1]))] as LanCrdtCharId) : null;
            let prevKey = idKey(left);
            for (let i = 0; i < op.text.length; i++) {
                const clock = baseClock + i;
                const key = keyOf(op.site, clock);
                // 同一 site+clock 只能对应一个字符：重复的字符 id 忽略，防止不同 opId 伪造冲突。
                if (!this.items.has(key)) {
                    const deleted = this.pendingDeletes.delete(key);
                    this.items.set(key, {
                        site: op.site,
                        clock,
                        left: i === 0 ? (left ? idKey(left) : null) : prevKey,
                        ch: op.text[i],
                        deleted,
                    });
                    if (clock > this.maxClock) this.maxClock = clock;
                }
                prevKey = key;
            }
            return true;
        }
        for (const r of op.ranges) {
            const from = Math.floor(Number(r.from));
            const to = Math.floor(Number(r.to));
            for (let c = from; c <= to; c++) {
                const key = keyOf(r.site, c);
                const item = this.items.get(key);
                if (item) item.deleted = true;
                else this.pendingDeletes.add(key);
            }
        }
        return true;
    }

    applyOps(ops: LanCrdtOp[]): number {
        let applied = 0;
        for (const op of ops) {
            if (this.applyOp(op)) applied++;
        }
        return applied;
    }

    /** 按 CRDT 顺序展开字符（含被删除字符，供冲突定位/调试）。 */
    orderedItems(includeDeleted = false): LanCrdtLiveChar[] {
        const byKey = this.items;
        const children = new Map<string, LanCrdtItem[]>();
        const roots: LanCrdtItem[] = [];
        for (const item of byKey.values()) {
            if (item.left === null) {
                roots.push(item);
            } else if (byKey.has(item.left)) {
                let list = children.get(item.left);
                if (!list) {
                    list = [];
                    children.set(item.left, list);
                }
                list.push(item);
            }
        }
        roots.sort(siblingOrder);
        for (const list of children.values()) list.sort(siblingOrder);
        const out: LanCrdtLiveChar[] = [];
        // 前序遍历：先锚点字符本身，再依次访问它的所有后继子树。
        const stack: LanCrdtItem[] = [];
        for (let i = roots.length - 1; i >= 0; i--) stack.push(roots[i]);
        while (stack.length) {
            const item = stack.pop()!;
            const key = keyOf(item.site, item.clock);
            if (!item.deleted || includeDeleted) {
                out.push({id: [item.site, item.clock], key, ch: item.ch});
            }
            const kids = children.get(key);
            if (kids && kids.length) {
                for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
            }
        }
        return out;
    }

    text(): string {
        return this.orderedItems(false).map(c => c.ch).join("");
    }

    /**
     * 把本地编辑器里的一次文本变化转换成最小 CRDT 操作（公共前后缀裁剪）。
     * 调用方必须保证 newText 是当前副本 text() 变化后的结果。
     */
    createLocalOps(newText: string, site: string): LanCrdtOp[] {
        const nextText = String(newText ?? "");
        const oldText = this.text();
        if (oldText === nextText) return [];
        let prefix = 0;
        const maxPrefix = Math.min(oldText.length, nextText.length);
        while (prefix < maxPrefix && oldText.charCodeAt(prefix) === nextText.charCodeAt(prefix)) prefix++;
        let suffix = 0;
        const maxSuffix = Math.min(oldText.length - prefix, nextText.length - prefix);
        while (suffix < maxSuffix
            && oldText.charCodeAt(oldText.length - 1 - suffix) === nextText.charCodeAt(nextText.length - 1 - suffix)) suffix++;
        const delStart = prefix;
        const delEnd = oldText.length - suffix;
        const inserted = nextText.slice(prefix, nextText.length - suffix);
        const ops: LanCrdtOp[] = [];
        const live = this.orderedItems(false);
        if (delEnd > delStart) {
            const targets = live.slice(delStart, delEnd);
            const ranges: LanCrdtDeleteRange[] = [];
            for (const target of targets) {
                const [tsite, tclock] = target.id;
                const prev = ranges[ranges.length - 1];
                if (prev && prev.site === tsite && tclock >= prev.from && tclock <= prev.to + 1) {
                    prev.to = Math.max(prev.to, tclock);
                } else {
                    ranges.push({site: tsite, from: tclock, to: tclock});
                }
            }
            if (ranges.length) {
                const op: LanCrdtDeleteOp = {
                    opId: makeCrdtOpId(site, ++this.opCounter),
                    site,
                    kind: "del",
                    ranges,
                };
                if (this.applyOp(op)) ops.push(op);
            }
        }
        if (inserted.length) {
            const left = delStart > 0 ? live[delStart - 1]?.id ?? null : null;
            const clock = this.maxClock + 1;
            const op: LanCrdtInsertOp = {
                opId: makeCrdtOpId(site, ++this.opCounter),
                site,
                kind: "ins",
                clock,
                left,
                text: inserted,
            };
            if (this.applyOp(op)) ops.push(op);
        }
        return ops;
    }

    /** 当前文本与每个可见字符 id 的快照，供本地 diff 映射到字符 id。 */
    snapshot(): {text: string; chars: LanCrdtLiveChar[]} {
        const chars = this.orderedItems(false);
        return {text: chars.map(c => c.ch).join(""), chars};
    }
}

/** 服务端房间：按接收顺序给操作编号 seq，客户端按 since 增量拉取。 */
export class LanCollabRoom {
    readonly doc = new LanTextDoc();
    readonly ops: LanCrdtStoredOp[] = [];
    seq = 0;

    /** 按 seq 返回 since 之后的新操作。 */
    pull(since: number): LanCrdtStoredOp[] {
        const from = Math.max(0, Math.floor(Number(since) || 0));
        if (from >= this.seq) return [];
        const start = Math.max(0, this.ops.length - (this.seq - from));
        // ops 的 seq 严格递增且连续；二分找第一条 seq > from。
        let lo = 0, hi = this.ops.length;
        while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (this.ops[mid].seq <= from) lo = mid + 1;
            else hi = mid;
        }
        return this.ops.slice(Math.max(lo, start > 0 ? 0 : 0));
    }

    push(ops: LanCrdtOp[]): {accepted: number; latest: number} {
        let accepted = 0;
        for (const op of ops) {
            if (!this.doc.applyOp(op)) continue;
            this.ops.push({seq: ++this.seq, op});
            accepted++;
        }
        return {accepted, latest: this.seq};
    }

    serialize(): {seq: number; ops: LanCrdtStoredOp[]} {
        return {seq: this.seq, ops: this.ops.map(entry => ({seq: entry.seq, op: entry.op}))};
    }

    static hydrate(raw: any): LanCollabRoom {
        const room = new LanCollabRoom();
        const ops = Array.isArray(raw?.ops) ? raw.ops : [];
        for (const entry of ops) {
            const op = entry?.op;
            if (!isValidLanCrdtOp(op)) continue;
            if (!room.doc.applyOp(op)) continue;
            room.ops.push({seq: ++room.seq, op});
        }
        return room;
    }
}

export class LanCollabStore {
    private rooms = new Map<string, Map<string, LanCollabRoom>>();
    private revision = 0;
    private savedRevision = 0;

    private roomMap(rootId: string, create = true): Map<string, LanCollabRoom> | undefined {
        const key = String(rootId || "");
        if (!key) return undefined;
        let map = this.rooms.get(key);
        if (!map && create) {
            map = new Map();
            this.rooms.set(key, map);
        }
        return map;
    }

    private room(rootId: string, path: string, create = true): LanCollabRoom | undefined {
        const map = this.roomMap(rootId, create);
        if (!map) return undefined;
        const rel = normalizeCollabPath(path);
        if (!rel) return undefined;
        let r = map.get(rel);
        if (!r && create) {
            r = new LanCollabRoom();
            map.set(rel, r);
        }
        return r;
    }

    pull(rootId: string, path: string, since: number): {exists: boolean; latest: number; ops: LanCrdtStoredOp[]} {
        const room = this.room(rootId, path, false);
        if (!room) return {exists: false, latest: 0, ops: []};
        return {exists: true, latest: room.seq, ops: room.pull(since)};
    }

    push(rootId: string, path: string, ops: LanCrdtOp[]): {accepted: number; latest: number; text: string} {
        const room = this.room(rootId, path, true)!;
        const res = room.push(ops);
        if (res.accepted) this.revision++;
        return {...res, text: room.doc.text()};
    }

    text(rootId: string, path: string): string {
        return this.room(rootId, path, false)?.doc.text() ?? "";
    }

    hasRoom(rootId: string, path: string): boolean {
        return !!this.room(rootId, path, false);
    }

    list(rootId?: string): Array<{rootId: string; path: string; seq: number; chars: number}> {
        const out: Array<{rootId: string; path: string; seq: number; chars: number}> = [];
        const roots = rootId ? [String(rootId)] : [...this.rooms.keys()];
        for (const rid of roots) {
            const map = this.rooms.get(rid);
            if (!map) continue;
            for (const [path, room] of map) {
                out.push({rootId: rid, path, seq: room.seq, chars: room.doc.size});
            }
        }
        return out;
    }

    serialize(): {version: number; roots: Record<string, Record<string, {seq: number; ops: LanCrdtStoredOp[]}>>} {
        const roots: Record<string, Record<string, {seq: number; ops: LanCrdtStoredOp[]}>> = {};
        for (const [rootId, map] of this.rooms) {
            const docs: Record<string, {seq: number; ops: LanCrdtStoredOp[]}> = {};
            for (const [path, room] of map) docs[path] = room.serialize();
            roots[rootId] = docs;
        }
        return {version: 1, roots};
    }

    hydrate(raw: any): void {
        if (!raw || typeof raw !== "object" || Number(raw.version) !== 1) return;
        const roots = raw.roots && typeof raw.roots === "object" ? raw.roots : {};
        for (const [rootId, docs] of Object.entries(roots)) {
            if (!rootId || !docs || typeof docs !== "object") continue;
            const map = this.roomMap(rootId, true)!;
            for (const [path, data] of Object.entries(docs as Record<string, any>)) {
                const rel = normalizeCollabPath(path);
                if (!rel || !data) continue;
                const room = LanCollabRoom.hydrate(data);
                if (room.seq > 0) map.set(rel, room);
            }
        }
        this.revision = 0;
        this.savedRevision = 0;
    }

    /** 当前内存修订号：每次有操作写入递增，用于保存成功时只确认对应修订。 */
    currentRevision(): number {
        return this.revision;
    }

    /** 是否存在尚未成功落盘的修订。 */
    hasPendingChanges(): boolean {
        return this.revision > this.savedRevision;
    }

    /** 某修订快照成功落盘后确认它；期间新增的更高修订仍保持待保存。 */
    markSaved(revision: number): void {
        if (!Number.isFinite(revision)) return;
        if (revision > this.savedRevision) this.savedRevision = Math.min(Math.floor(revision), this.revision);
    }

    takeDirty(): boolean {
        const was = this.revision > this.savedRevision;
        this.savedRevision = this.revision;
        return was;
    }
}

/** 统一同步根内的相对路径：禁止绝对路径与 .. 穿越；保留原大小写（调用方自行统一 /）。 */
export function normalizeCollabPath(path: string): string {
    let s = String(path || "").replace(/\\/g, "/").trim();
    s = s.replace(/^\/+/, "");
    if (!s || s.includes("\u0000")) return "";
    const parts = s.split("/").filter(p => p && p !== ".");
    if (!parts.length || parts.some(p => p === "..")) return "";
    return parts.join("/");
}