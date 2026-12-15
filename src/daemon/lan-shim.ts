// 在 daemon(纯 Node 进程)里垫出同步引擎依赖的浏览器全局。
//
// 目的:让 `api/lan-sync.ts` 这套「按渲染进程写」的引擎代码原样跑在独立进程里,
// 不再和编辑器抢同一条主线程 —— 渲染层一次长阻塞就会连带停掉局域网 HTTP 服务,
// 这也是之前「跑到几十个文件整页假死」的根因。
//
// 这个模块必须在 main.ts 的**第一条 import**,靠 ESM 求值顺序保证垫片先于
// 其它模块的模块级代码生效。
type LanHost = {
    /** 内核 HTTP 基址,如 http://127.0.0.1:6806 */
    kernelBase: string;
    /** 内核 API token:相对路径的 /api/* 请求都要带 */
    token: string;
    /** 工作空间绝对路径 */
    workspaceDir: string;
};

const host: LanHost = {kernelBase: "", token: "", workspaceDir: ""};

export function setLanHost(next: Partial<LanHost>): void {
    Object.assign(host, next);
    const g: any = globalThis;
    const cfg = g.window?.siyuan?.config;
    if (cfg) {
        cfg.system = {...(cfg.system || {}), workspaceDir: host.workspaceDir, container: "std"};
        cfg.api = {...(cfg.api || {}), token: host.token};
    }
}

function install(): void {
    const g: any = globalThis;
    if (!g.window) g.window = g;
    const w = g.window;
    w.siyuan = {
        config: {
            system: {workspaceDir: host.workspaceDir, container: "std", appDir: "", confDir: ""},
            api: {token: host.token},
        },
        ws: {send() { /* daemon 没有内核 WS */ }},
        languages: {},
    };
    w.location = {href: host.kernelBase || "http://127.0.0.1:6806", port: "", protocol: "http:"};
    // localStorage:同步引擎用它存调试开关与暂停/取消控制键
    const store = new Map<string, string>();
    g.localStorage = {
        getItem: (k: string) => (store.has(String(k)) ? String(store.get(k)) : null),
        setItem: (k: string, v: any) => { store.set(String(k), String(v)); },
        removeItem: (k: string) => { store.delete(String(k)); },
        clear: () => store.clear(),
        key: (i: number) => Array.from(store.keys())[i] ?? null,
        get length() { return store.size; },
    };
    // 事件:storage / CustomEvent 之类,daemon 里只需保证调用不炸
    if (typeof w.addEventListener !== "function") {
        w.addEventListener = () => undefined;
        w.removeEventListener = () => undefined;
        w.dispatchEvent = () => true;
    }
    if (typeof g.CustomEvent !== "function") {
        g.CustomEvent = class CustomEvent<T = any> {
            type: string;
            detail: T;
            constructor(type: string, init?: {detail?: T}) {
                this.type = type;
                this.detail = (init?.detail as T);
            }
        };
    }
    // document:只有移动端常亮之类的分支会碰,给个最小桩
    if (!g.document) {
        const stubEl: any = {
            style: {}, dataset: {}, classList: {add() {}, remove() {}, toggle() {}},
            appendChild() {}, removeChild() {}, remove() {}, setAttribute() {}, removeAttribute() {},
            addEventListener() {}, removeEventListener() {}, querySelector() { return null; },
            querySelectorAll() { return []; }, getContext() { return null; },
        };
        g.document = {
            createElement: () => ({...stubEl}),
            body: {...stubEl},
            head: {...stubEl},
            documentElement: {...stubEl},
            visibilityState: "visible",
            addEventListener() {}, removeEventListener() {},
            querySelector() { return null; }, querySelectorAll() { return []; },
            getElementById() { return null; },
        };
    }
    // Node 原生模块探测:utils/native-require.ts 用 `new Function` 在全局作用域里找
    // require,而 CJS 的 require 只是模块作用域变量 —— 不显式挂上去,daemon 里会被判成
    // 「无 Node 集成」,同步引擎就退回内核 /api/file/* 后端,读不了 E:\ 这类盘符路径。
    if (typeof g.require !== "function") {
        try {
            const req = eval("typeof require === 'function' ? require : null");
            if (typeof req === "function") g.require = req;
        } catch {
            // 忽略:拿不到就退回内核后端
        }
    }
    // fetch:相对路径按内核基址解析并带上 token;绝对 URL 原样走
    const realFetch = g.fetch?.bind(g);
    if (realFetch) {
        g.fetch = (input: any, init?: any) => {
            const raw = typeof input === "string" ? input : String(input?.url || "");
            if (raw.startsWith("/")) {
                const headers = new Headers(init?.headers || (input?.headers ?? undefined));
                if (host.token && !headers.has("Authorization")) headers.set("Authorization", "Token " + host.token);
                const target = (host.kernelBase || "http://127.0.0.1:6806").replace(/\/+$/, "") + raw;
                return realFetch(target, {...(init || {}), headers});
            }
            return realFetch(input, init);
        };
    }
}

install();