// Tine iframe 与思源宿主之间的 RPC 桥。
//
// Tine 自己的图（页面解析、反链、查询、搜索）全部在 iframe 内的 WASM 里跑；
// 宿主只负责三件事：给它一份 Markdown 快照、把页面写回磁盘、处理文件/链接打开。
// 因此这里没有 Obsidian 的 vault/workspace 依赖，只保留与 Tine 协议同名的方法。
import * as fs from "node:fs";
import * as path from "node:path";
import {deleteToTrash} from "../utils/trash";
import {mergeProperties, pageTextForTine, splitFrontmatter} from "./properties";
import {
    invalidateLinkIndex,
    invalidateSnapshot,
    matchSnapshotPath,
    readLinkIndex,
    readSnapshot,
    resolveLinkTarget,
    toAbsolutePath,
    toModelPath,
    type TineLinkIndex,
    type TineSnapshot,
} from "./paths";

export interface TineBridgeOptions {
    rootAbs: string;
    origin: string;
    session: string;
    token: string;
    frame: HTMLIFrameElement;
    syncProperties: () => boolean;
    onError?: (message: string) => void;
    /** relPath → 打开目标文件；返回是否成功。 */
    onOpenPath: (relPath: string, newTab: boolean) => Promise<boolean>;
    /** Tine 写回后刷新已打开的插件页签。 */
    onAfterWrite: (modelPath: string) => void;
}

interface RpcRequest {
    __tineOutline: "request";
    session: string;
    token: string;
    id: number;
    method: string;
    payload?: unknown;
}

const MAX_ASSET_BYTES = 64 * 1024 * 1024;

function toBase64(bytes: Uint8Array): string {
    let binary = "";
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
}

function fromBase64(value: string): Uint8Array {
    const binary = atob(value);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}

function validRel(value: unknown): string | null {
    if (typeof value !== "string" || !value || value.includes("\0")) return null;
    const rel = value.replace(/\\/g, "/").replace(/^\/+/, "");
    if (!rel || rel.split("/").includes("..")) return null;
    return rel;
}

export class TineBridge {
    private readonly rootAbs: string;
    private readonly origin: string;
    private readonly session: string;
    private readonly token: string;
    private readonly frame: HTMLIFrameElement;
    private readonly hostWindow: Window;
    private readonly syncProperties: () => boolean;
    private readonly onError?: (message: string) => void;
    private readonly onOpenPath: (relPath: string, newTab: boolean) => Promise<boolean>;
    private readonly onAfterWrite: (modelPath: string) => void;
    private readonly frontmatter = new Map<string, string>();
    private readonly times = new Map<string, number>();
    private readonly lastOwnWrite = new Map<string, number>();
    private snapshotPromise: Promise<TineSnapshot> | null = null;
    private linkIndexPromise: Promise<TineLinkIndex> | null = null;
    private ready = false;
    private readyWaiters = new Set<(ready: boolean) => void>();
    private pongWaiter: {nonce: number; settle: () => void} | null = null;
    private pingSeq = 0;
    private disposed = false;

    constructor(options: TineBridgeOptions) {
        this.rootAbs = options.rootAbs;
        this.origin = options.origin;
        this.session = options.session;
        this.token = options.token;
        this.frame = options.frame;
        this.hostWindow = options.frame.ownerDocument.defaultView ?? window;
        this.syncProperties = options.syncProperties;
        this.onError = options.onError;
        this.onOpenPath = options.onOpenPath;
        this.onAfterWrite = options.onAfterWrite;
        this.hostWindow.addEventListener("message", this.onMessage);
    }

    get pageReady(): boolean {
        return this.ready;
    }

    waitReady(timeoutMs = 20_000): Promise<boolean> {
        if (this.ready) return Promise.resolve(true);
        if (this.disposed) return Promise.resolve(false);
        return new Promise((resolve) => {
            const timer = window.setTimeout(() => {
                this.readyWaiters.delete(settle);
                resolve(false);
            }, timeoutMs);
            const settle = (ready: boolean) => {
                window.clearTimeout(timer);
                this.readyWaiters.delete(settle);
                resolve(ready);
            };
            this.readyWaiters.add(settle);
        });
    }

    /** iframe 被浏览器冻结时先 ping 一下，避免一直等 ack。 */
    async probe(timeoutMs = 2500): Promise<boolean> {
        if (this.disposed || !this.frame?.contentWindow) return false;
        const nonce = ++this.pingSeq;
        const answer = new Promise<boolean>((resolve) => {
            const timer = window.setTimeout(() => {
                if (this.pongWaiter?.nonce === nonce) this.pongWaiter = null;
                resolve(false);
            }, timeoutMs);
            this.pongWaiter = {
                nonce,
                settle: () => {
                    window.clearTimeout(timer);
                    resolve(true);
                },
            };
        });
        this.notify("page.ping", {nonce});
        return answer;
    }

    dispose(): void {
        this.disposed = true;
        for (const settle of [...this.readyWaiters]) settle(false);
        this.readyWaiters.clear();
        this.hostWindow.removeEventListener("message", this.onMessage);
    }

    private readonly onMessage = (event: MessageEvent): void => {
        if (this.disposed) return;
        if (event.source !== this.frame.contentWindow) return;
        if (event.origin !== this.origin) return;
        const data = event.data as RpcRequest | null;
        if (!data || data.__tineOutline !== "request") return;
        if (data.session !== this.session || data.token !== this.token) return;
        if (typeof data.id !== "number") return;
        void this.dispatch(data);
    };

    private reply(id: number, ok: boolean, value: unknown): void {
        if (this.disposed) return;
        this.frame.contentWindow?.postMessage(
            {
                __tineOutline: "reply",
                session: this.session,
                id,
                ok,
                ...(ok ? {result: value} : {error: value}),
            },
            this.origin,
        );
    }

    private notify(name: string, payload?: unknown): void {
        if (this.disposed) return;
        this.frame.contentWindow?.postMessage(
            {__tineOutline: "event", session: this.session, name, payload},
            this.origin,
        );
    }

    private async dispatch(request: RpcRequest): Promise<void> {
        try {
            this.reply(request.id, true, await this.run(request.method, request.payload));
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            const code = (error as {code?: string})?.code ?? "host-error";
            if (this.onError && code !== "conflict" && code !== "stale") this.onError(message);
            this.reply(request.id, false, {code, message});
        }
    }

    private async run(method: string, payload: unknown): Promise<unknown> {
        switch (method) {
            case "graph.snapshot":
                return this.snapshot();
            case "graph.page":
            case "graph.unlinked":
            case "graph.inventory":
            case "graph.backlinks":
                // 默认路线是 iframe 内 WASM 建图；这些方法只在 Obsidian 的常驻内核路线用到。
                return method === "graph.inventory"
                    ? {rev: "0", entries: [], unreadable: []}
                    : method === "graph.page"
                        ? null
                        : [];
            case "file.write":
                return this.writeFile(payload as {path: string; text: string | null});
            case "file.delete":
                return this.deleteFile(payload as {path: string});
            case "asset.read":
                return this.readAsset(payload as {path: string});
            case "asset.write":
                return this.writeAsset(payload as {path: string; base64: string});
            case "open.external":
                return this.openExternal(payload as {url: string});
            case "open.link":
                return this.openLink(payload as {linktext: string});
            case "links.index":
                return this.linkIndex();
            case "links.open":
                return this.openTreeLink(payload as {name: string; newTab?: boolean});
            case "page.openTab": {
                const name = String((payload as {name?: string})?.name ?? "");
                if (!name) return {opened: false, reason: "empty"};
                const rel = await this.resolveName(name);
                if (!rel) return {opened: false, reason: "not-found"};
                const opened = await this.onOpenPath(rel, true);
                return {opened};
            }
            case "page.diag": {
                const line = String((payload as {line?: unknown})?.line ?? "");
                if (line) console.log("[tine-outline]", line);
                return true;
            }
            case "page.opened":
                return true;
            case "page.pong": {
                const waiter = this.pongWaiter;
                const nonce = (payload as {nonce?: number})?.nonce;
                if (waiter && waiter.nonce === nonce) {
                    this.pongWaiter = null;
                    waiter.settle();
                }
                return true;
            }
            case "page.ready":
                this.ready = true;
                for (const settle of [...this.readyWaiters]) settle(true);
                return true;
            case "ping":
                return "pong";
            default:
                throw Object.assign(new Error(`Unknown host method ${method}`), {code: "unknown-method"});
        }
    }

    private async snapshot(): Promise<{
        paths: string[];
        texts: string[];
        times: Record<string, number>;
        root: string;
    }> {
        this.snapshotPromise ??= readSnapshot(this.rootAbs);
        const snapshot = await this.snapshotPromise;
        const paths: string[] = [];
        const texts: string[] = [];
        const times: Record<string, number> = {};
        for (let i = 0; i < snapshot.paths.length; i++) {
            const rel = snapshot.paths[i];
            const raw = snapshot.texts[i] ?? "";
            const parts = splitFrontmatter(raw);
            if (parts.raw) this.frontmatter.set(rel, parts.raw);
            paths.push(rel);
            texts.push(this.syncProperties() ? pageTextForTine(parts.raw, parts.body) : parts.body);
            times[rel] = snapshot.times[rel] ?? 0;
            this.times.set(rel, times[rel]);
        }
        this.snapshotPromise = null;
        return {paths, texts, times, root: this.rootAbs};
    }

    private async currentMtime(abs: string): Promise<number | null> {
        try {
            const stat = await fs.promises.stat(abs);
            return Math.floor(stat.mtimeMs / 1000);
        } catch {
            return null;
        }
    }

    private async writeFile(payload: {path: string; text: string | null}): Promise<{path: string; time: number} | null> {
        const rel = validRel(payload?.path);
        if (!rel) throw Object.assign(new Error("Invalid vault path"), {code: "invalid-path"});
        if (payload.text === null) return this.deleteFile({path: rel});
        if (typeof payload.text !== "string") {
            throw Object.assign(new Error("Invalid page text"), {code: "invalid-text"});
        }
        const abs = toAbsolutePath(this.rootAbs, rel);
        if (!abs) throw Object.assign(new Error("Invalid vault path"), {code: "invalid-path"});

        let original = this.frontmatter.get(rel);
        if (original === undefined) {
            try {
                original = splitFrontmatter(await fs.promises.readFile(abs, "utf8")).raw;
            } catch {
                original = "";
            }
            this.frontmatter.set(rel, original);
        }
        const merged = this.syncProperties()
            ? mergeProperties(original, payload.text)
            : {header: original, body: payload.text};
        const text = merged.header ? `${merged.header}\n${merged.body}` : merged.body;
        if (this.syncProperties()) this.frontmatter.set(rel, merged.header);

        const known = this.times.get(rel);
        const current = await this.currentMtime(abs);
        const recentlyWritten = Date.now() - (this.lastOwnWrite.get(rel) ?? 0) < 3000;
        if (known !== undefined && current !== null && Math.abs(current - known) > 1 && !recentlyWritten) {
            throw Object.assign(new Error(`${rel} changed outside Tine`), {code: "conflict"});
        }

        await fs.promises.mkdir(path.dirname(abs), {recursive: true});
        await fs.promises.writeFile(abs, text, "utf8");
        this.lastOwnWrite.set(rel, Date.now());
        const time = (await this.currentMtime(abs)) ?? Math.floor(Date.now() / 1000);
        this.times.set(rel, time);
        invalidateSnapshot(this.rootAbs, rel);
        this.snapshotPromise = null;
        invalidateLinkIndex(this.rootAbs);
        this.linkIndexPromise = null;
        const modelPath = toModelPath(this.rootAbs, rel);
        this.onAfterWrite(modelPath);
        this.notify("links.changed");
        return {path: rel, time};
    }

    private async deleteFile(payload: {path: string}): Promise<{path: string; time: number}> {
        const rel = validRel(payload?.path);
        if (!rel) throw Object.assign(new Error("Invalid vault path"), {code: "invalid-path"});
        const abs = toAbsolutePath(this.rootAbs, rel);
        if (!abs) throw Object.assign(new Error("Invalid vault path"), {code: "invalid-path"});
        try {
            await deleteToTrash(abs, false);
        } catch {
            // 文件可能已经被外部删除；Tine 的删除以「不存在」为成功。
            try {
                await fs.promises.unlink(abs);
            } catch {
                // 忽略
            }
        }
        this.times.delete(rel);
        this.frontmatter.delete(rel);
        this.lastOwnWrite.set(rel, Date.now());
        invalidateSnapshot(this.rootAbs, rel);
        this.snapshotPromise = null;
        invalidateLinkIndex(this.rootAbs);
        this.linkIndexPromise = null;
        const modelPath = toModelPath(this.rootAbs, rel);
        this.onAfterWrite(modelPath);
        this.notify("links.changed");
        return {path: rel, time: Math.floor(Date.now() / 1000)};
    }

    private async readAsset(payload: {path: string}): Promise<{path: string; base64: string}> {
        const requested = validRel(payload?.path);
        if (!requested) throw Object.assign(new Error("Invalid asset path"), {code: "invalid-path"});
        const candidates = requested.startsWith("assets/") ? [requested] : [`assets/${requested}`, requested];
        for (const rel of candidates) {
            const abs = toAbsolutePath(this.rootAbs, rel);
            if (!abs) continue;
            try {
                const stat = await fs.promises.stat(abs);
                if (!stat.isFile()) continue;
                if (stat.size > MAX_ASSET_BYTES) {
                    throw Object.assign(new Error("Asset is too large"), {code: "asset-too-large"});
                }
                const bytes = new Uint8Array(await fs.promises.readFile(abs));
                return {path: rel, base64: toBase64(bytes)};
            } catch {
                // 继续找下一个候选
            }
        }
        throw Object.assign(new Error(`Asset not found: ${requested}`), {code: "asset-missing"});
    }

    private async writeAsset(payload: {path: string; base64: string}): Promise<{path: string}> {
        let rel = validRel(payload?.path);
        if (!rel) throw Object.assign(new Error("Invalid asset path"), {code: "invalid-path"});
        if (!rel.startsWith("assets/")) rel = `assets/${rel}`;
        const abs = toAbsolutePath(this.rootAbs, rel);
        if (!abs) throw Object.assign(new Error("Invalid asset path"), {code: "invalid-path"});
        const bytes = fromBase64(String(payload.base64 || ""));
        if (bytes.byteLength > MAX_ASSET_BYTES) {
            throw Object.assign(new Error("Asset is too large"), {code: "asset-too-large"});
        }
        await fs.promises.mkdir(path.dirname(abs), {recursive: true});
        await fs.promises.writeFile(abs, bytes);
        invalidateLinkIndex(this.rootAbs);
        this.linkIndexPromise = null;
        this.notify("links.changed");
        return {path: rel};
    }

    private async openExternal(payload: {url: string}): Promise<void> {
        const url = String(payload?.url ?? "");
        if (!/^(https?|mailto):/i.test(url)) {
            throw Object.assign(new Error("Refused non-web URL"), {code: "refused-url"});
        }
        this.hostWindow.open(url, "_blank", "noopener,noreferrer");
    }

    /**
     * Tine 的 `links.index`：补上 Tine 图不认识的非 Markdown 文件。
     * 只把名字/来源/扩展名交给 iframe，绝对路径留在宿主。
     */
    private async linkIndex(): Promise<{entries: Array<{name: string; source: string; origin: string; ext: string; alias?: boolean}>; truncated: boolean}> {
        const index = await (this.linkIndexPromise ??= readLinkIndex(this.rootAbs));
        const seen = new Set<string>();
        const entries: Array<{name: string; source: string; origin: string; ext: string; alias?: boolean}> = [];
        for (const target of index.targets) {
            const key = target.name.normalize("NFC").replace(/\\/g, "/").trim().toLowerCase();
            if (!key || seen.has(key)) continue;
            seen.add(key);
            entries.push({
                name: target.name,
                source: target.source,
                origin: target.origin,
                ext: target.ext,
                ...(target.alias ? {alias: true} : {}),
            });
        }
        return {entries, truncated: index.truncated};
    }

    private async resolveName(name: string): Promise<string | null> {
        let query = String(name || "").trim();
        if (query.startsWith("[[") && query.endsWith("]]")) query = query.slice(2, -2);
        query = query.split("|")[0].split("#")[0].trim();
        if (!query) return null;
        const snapshot = await (this.snapshotPromise ??= readSnapshot(this.rootAbs));
        const hit = matchSnapshotPath(snapshot, query);
        if (hit) return hit;
        // 裸文件名：快照里唯一匹配才打开，避免猜错同名页。
        const base = path.basename(query);
        const matches = snapshot.paths.filter(p => path.basename(p) === base);
        if (matches.length === 1) return matches[0];
        // Tine 图只有 Markdown；附件/PDF/源码走宿主索引。
        const index = await (this.linkIndexPromise ??= readLinkIndex(this.rootAbs));
        return resolveLinkTarget(index, query);
    }

    private async openLink(payload: {linktext: string}): Promise<void> {
        const rel = await this.resolveName(String(payload?.linktext ?? ""));
        if (rel) await this.onOpenPath(rel, true);
    }

    private async openTreeLink(payload: {name: string; newTab?: boolean}): Promise<unknown> {
        const rel = await this.resolveName(String(payload?.name ?? ""));
        if (!rel) return {opened: false, reason: "not-found"};
        const opened = await this.onOpenPath(rel, payload?.newTab !== false);
        return {opened};
    }
}
