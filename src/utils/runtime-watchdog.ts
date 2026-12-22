// 运行看门狗（参考 obsidian-my-obsidian modules/maintenance initWatchdog / watchdogSnapshot）。
// 记录长任务、未捕获错误/重复错误、JS 堆采样与插件启动耗时；只读提示，不自动禁用功能。

export interface RuntimeWatchdogSnapshot {
    startedAt: number;
    longTasks: number;
    maxLongTask: number;
    errors: number;
    repeatedErrors: number;
    lastError: string;
    lastErrorAt: number;
    heapLast: number;
    heapFirst: number;
    heapPeak: number;
    heapGrowth: number;
    bootMs?: number;
    slowModules: Array<{id: string; name: string; initMs: number}>;
}

interface WatchdogState {
    startedAt: number;
    bootMs?: number;
    longTasks: number;
    maxLongTask: number;
    errors: number;
    repeatedErrors: number;
    lastError: string;
    lastErrorAt: number;
    heapLast: number;
    heapFirst: number;
    heapPeak: number;
}

const state: WatchdogState = {
    startedAt: 0,
    bootMs: undefined,
    longTasks: 0,
    maxLongTask: 0,
    errors: 0,
    repeatedErrors: 0,
    lastError: "",
    lastErrorAt: 0,
    heapLast: 0,
    heapFirst: 0,
    heapPeak: 0,
};

let disposers: Array<() => void> = [];
let heapTimer: number | null = null;
let active = false;

function sampleHeap(): void {
    try {
        const mem = (performance as unknown as {memory?: {usedJSHeapSize?: number}})?.memory;
        const bytes = Number(mem?.usedJSHeapSize) || 0;
        if (!bytes) return;
        if (!state.heapFirst) state.heapFirst = bytes;
        state.heapLast = bytes;
        if (bytes > state.heapPeak) state.heapPeak = bytes;
    } catch {
        /* 浏览器不提供 performance.memory 时保留其它指标 */
    }
}

function disposeAll(): void {
    for (const fn of disposers) {
        try { fn(); } catch { /* ignore */ }
    }
    disposers = [];
    if (heapTimer !== null) {
        try { window.clearInterval(heapTimer); } catch { /* ignore */ }
        heapTimer = null;
    }
}

export function startRuntimeWatchdog(plugin?: any, opts: {bootMs?: number} = {}): void {
    if (active) return;
    active = true;
    state.startedAt = Date.now();
    state.bootMs = typeof opts.bootMs === "number" ? opts.bootMs : undefined;
    state.longTasks = 0;
    state.maxLongTask = 0;
    state.errors = 0;
    state.repeatedErrors = 0;
    state.lastError = "";
    state.lastErrorAt = 0;
    state.heapLast = 0;
    state.heapFirst = 0;
    state.heapPeak = 0;

    const markActivity = (): void => { /* 活动标记目前仅用于保持与参考看门狗事件绑定一致 */ };
    for (const evt of ["pointerdown", "keydown", "wheel"] as const) {
        try {
            window.addEventListener(evt, markActivity, {capture: true, passive: true});
            disposers.push(() => window.removeEventListener(evt, markActivity, {capture: true}));
        } catch { /* ignore */ }
    }

    try {
        const supported = (PerformanceObserver as any)?.supportedEntryTypes || [];
        if (Array.isArray(supported) && supported.includes("longtask")) {
            const obs = new PerformanceObserver((list) => {
                for (const entry of list.getEntries()) {
                    const ms = Math.round(Number(entry.duration) || 0);
                    state.longTasks++;
                    if (ms > state.maxLongTask) state.maxLongTask = ms;
                }
            });
            obs.observe({entryTypes: ["longtask"]});
            disposers.push(() => obs.disconnect());
        }
    } catch {
        /* 当前 Electron 版本不支持 longtask 时保留其它指标 */
    }

    const noteError = (message: string): void => {
        const now = Date.now();
        if (message && message === state.lastError && now - state.lastErrorAt < 60_000) {
            state.repeatedErrors++;
        }
        state.errors++;
        state.lastError = message;
        state.lastErrorAt = now;
    };
    const onError = (event: ErrorEvent): void => {
        noteError(
            `${event.message || "脚本错误"}${event.filename ? ` @ ${event.filename}:${event.lineno}` : ""}`,
        );
    };
    const onRejection = (event: PromiseRejectionEvent): void => {
        const reason = (event as any)?.reason as {message?: string} | string | undefined;
        noteError(typeof reason === "string" ? reason : reason?.message ?? "未处理的 Promise 拒绝");
    };
    try {
        window.addEventListener("error", onError);
        window.addEventListener("unhandledrejection", onRejection);
        disposers.push(() => window.removeEventListener("error", onError));
        disposers.push(() => window.removeEventListener("unhandledrejection", onRejection));
    } catch { /* ignore */ }

    sampleHeap();
    try {
        heapTimer = window.setInterval(sampleHeap, 30_000);
    } catch {
        heapTimer = null;
    }
    // 插件卸载时若宿主没调用 stop，旧监听仍应被清理；保留插件引用避免被误判未使用。
    void plugin;
}

export function setRuntimeWatchdogBootMs(ms: number): void {
    if (Number.isFinite(ms) && ms >= 0) state.bootMs = Math.round(ms);
}

export function stopRuntimeWatchdog(): void {
    active = false;
    disposeAll();
}

export function getRuntimeWatchdogSnapshot(plugin?: any): RuntimeWatchdogSnapshot {
    sampleHeap();
    let slowModules: Array<{id: string; name: string; initMs: number}> = [];
    let bootMs = state.bootMs;
    try {
        const diag = (plugin as any)?.diagnosticsSnapshot?.();
        if (diag) {
            bootMs = typeof diag.hostOnloadMs === "number" ? diag.hostOnloadMs : bootMs;
            const rows = Array.isArray(diag.rows) ? diag.rows : [];
            slowModules = rows
                .filter((r: any) => (Number(r?.initMs) || 0) >= 150)
                .map((r: any) => ({id: String(r.id || ""), name: String(r.name || r.id || ""), initMs: Number(r.initMs) || 0}))
                .sort((a: any, b: any) => b.initMs - a.initMs);
        }
    } catch {
        /* 诊断接口不可用时仅返回基础指标 */
    }
    return {
        startedAt: state.startedAt,
        longTasks: state.longTasks,
        maxLongTask: state.maxLongTask,
        errors: state.errors,
        repeatedErrors: state.repeatedErrors,
        lastError: state.lastError,
        lastErrorAt: state.lastErrorAt,
        heapLast: state.heapLast,
        heapFirst: state.heapFirst,
        heapPeak: state.heapPeak,
        heapGrowth: state.heapLast - state.heapFirst,
        bootMs,
        slowModules,
    };
}