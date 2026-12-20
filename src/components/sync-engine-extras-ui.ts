// 四个云同步弹窗共用的 Sync Engine 增强字段（0.6.275）。
import {
    normalizeSyncExtras,
    parseCustomHeaders,
    parseSyncRules,
    type SyncConflictStrategy,
    type SyncEngineExtras,
} from "../api/sync-engine-extras";

export interface SyncExtrasUiConfig {
    prefix: string;
    includeConflict?: boolean;
}

function escAttr(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function renderSyncEngineExtrasFields(config: SyncExtrasUiConfig): string {
    const p = config.prefix;
    const conflictRow = config.includeConflict === false ? "" : `
            <div class="syfe-gitrepo__field">
                <span>冲突策略</span>
                <select class="b3-select" id="${p}-conflict">
                    <option value="keep-both">保留两者（冲突留副本）</option>
                    <option value="smart-merge">智能合并（文本三方合并 / 重叠加冲突标记）</option>
                    <option value="local-wins">本机优先（远端旧版留副本）</option>
                    <option value="remote-wins">云端优先（本机旧版留副本）</option>
                    <option value="newer-wins">较新者优先（按修改时间）</option>
                    <option value="skip">跳过冲突（下轮再试）</option>
                </select>
            </div>`;
    return `
        <div class="syfe-gitrepo__sec syfe-sync-extras" id="${p}-extras">
            <div class="syfe-sync-extras__title">Sync Engine 增强</div>
            ${conflictRow}
            <div class="syfe-gitrepo__field">
                <span>Glob 规则</span>
                <textarea class="b3-text-field" id="${p}-rules" rows="3" style="flex:1" placeholder="每行一条：pattern = both|mirror-remote|mirror-local|none&#10;notes/** = both&#10;archive/ = mirror-local&#10;drafts/** = none"></textarea>
            </div>
            <div class="syfe-sync-extras__hint">
                Glob 规则按顺序首条命中：both 双向；mirror-local 以本机为准覆盖/删除远端；mirror-remote 以远端为准覆盖/删除本机；none 不同步。
            </div>
            <div class="syfe-gitrepo__field">
                <span>自定义请求头</span>
                <textarea class="b3-text-field" id="${p}-headers" rows="2" style="flex:1" placeholder="每行一条：Name: Value（例如 X-Custom-Auth: xxx）"></textarea>
            </div>
            <div class="syfe-gitrepo__field">
                <span>客户端加密</span>
                <label class="syfe-lansync__check"><input type="checkbox" id="${p}-enc" /> 启用端到端加密（AES-256-GCM；远端只存密文与加密文件名）</label>
            </div>
            <div class="syfe-gitrepo__field">
                <span>加密口令</span>
                <input class="b3-text-field" id="${p}-encpass" type="password" autocomplete="new-password" placeholder="口令只保存在本机，遗失无法恢复远端数据" />
            </div>
            <div class="syfe-sync-extras__grid">
                <label class="syfe-sync-extras__check"><input type="checkbox" id="${p}-startup" /> 启动时同步</label>
                <span class="syfe-sync-extras__num">延迟 <input class="b3-text-field" id="${p}-startup-delay" type="number" min="0" max="3600" step="1" placeholder="5" /> 秒</span>
                <label class="syfe-sync-extras__check"><input type="checkbox" id="${p}-focus" /> 窗口聚焦时同步</label>
                <span class="syfe-sync-extras__num">最小间隔 <input class="b3-text-field" id="${p}-focus-min" type="number" min="0" max="86400" step="1" placeholder="60" /> 秒</span>
                <label class="syfe-sync-extras__check"><input type="checkbox" id="${p}-watch" /> 本机变化时同步</label>
                <span class="syfe-sync-extras__num">防抖 <input class="b3-text-field" id="${p}-save-debounce" type="number" min="1" max="3600" step="1" placeholder="3" /> 秒</span>
                <span class="syfe-sync-extras__num">并发 <input class="b3-text-field" id="${p}-conc" type="number" min="1" max="16" step="1" placeholder="3" /></span>
                <span class="syfe-sync-extras__num">最小请求间隔 <input class="b3-text-field" id="${p}-mininterval" type="number" min="0" max="60000" step="10" placeholder="0" /> ms</span>
                <span class="syfe-sync-extras__num">内存上限 <input class="b3-text-field" id="${p}-maxmem" type="number" min="0" max="4096" step="1" placeholder="0" /> MB</span>
            </div>
            <div class="syfe-sync-extras__hint">
                启动/聚焦/本机变化（桌面端 fs.watch 防抖）与原有按分钟自动同步互补；并发/请求间隔/内存上限限制同时传输，遇到 429 自动降速退避。
            </div>
        </div>`;
}

export function fillSyncEngineExtrasFields(root: HTMLElement, config: SyncExtrasUiConfig, task?: SyncEngineExtras): void {
    const p = config.prefix;
    const q = (id: string) => root.querySelector(`#${id}`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    const setVal = (id: string, value: string): void => {
        const el = q(id);
        if (el) el.value = value;
    };
    const setChecked = (id: string, checked: boolean): void => {
        const el = q(id) as HTMLInputElement | null;
        if (el) el.checked = checked;
    };
    const cfg = normalizeSyncExtras(task);
    if (config.includeConflict !== false) setVal(`${p}-conflict`, task?.conflictStrategy || "keep-both");
    setVal(`${p}-rules`, task?.syncRules || "");
    setVal(`${p}-headers`, task?.customHeaders || "");
    setChecked(`${p}-enc`, cfg.encryptionEnabled);
    setVal(`${p}-encpass`, task?.encryptionPassword || "");
    setChecked(`${p}-startup`, cfg.syncOnStartup);
    setVal(`${p}-startup-delay`, String(cfg.startupDelaySec));
    setChecked(`${p}-focus`, cfg.syncOnFocus);
    setVal(`${p}-focus-min`, String(cfg.focusMinIntervalSec));
    setChecked(`${p}-watch`, cfg.syncOnSave);
    setVal(`${p}-save-debounce`, String(cfg.saveDebounceSec));
    setVal(`${p}-conc`, String(cfg.maxConcurrency));
    setVal(`${p}-mininterval`, String(cfg.minIntervalMs));
    setVal(`${p}-maxmem`, String(cfg.maxMemoryMb));
}

export function collectSyncEngineExtrasFields(root: HTMLElement, config: SyncExtrasUiConfig): SyncEngineExtras {
    const p = config.prefix;
    const q = (id: string) => root.querySelector(`#${id}`) as HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement | null;
    const str = (id: string): string => String(q(id)?.value ?? "").trim();
    const bool = (id: string): boolean => !!(q(id) as HTMLInputElement | null)?.checked;
    const numStr = (id: string, fallback: number): number => {
        const raw = str(id);
        if (!raw) return fallback;
        const n = Number(raw);
        return Number.isFinite(n) ? n : fallback;
    };
    const normalized = normalizeSyncExtras({
        encryptionEnabled: bool(`${p}-enc`),
        syncOnStartup: bool(`${p}-startup`),
        syncOnFocus: bool(`${p}-focus`),
        syncOnSave: bool(`${p}-watch`),
        startupDelaySec: numStr(`${p}-startup-delay`, 5),
        focusMinIntervalSec: numStr(`${p}-focus-min`, 60),
        saveDebounceSec: numStr(`${p}-save-debounce`, 3),
        maxConcurrency: numStr(`${p}-conc`, 3),
        minIntervalMs: numStr(`${p}-mininterval`, 0),
        maxMemoryMb: numStr(`${p}-maxmem`, 0),
    });
    const conflict = config.includeConflict === false
        ? undefined
        : (str(`${p}-conflict`) || "keep-both") as SyncConflictStrategy;
    return {
        ...(conflict ? {conflictStrategy: conflict} : {}),
        syncRules: str(`${p}-rules`),
        customHeaders: str(`${p}-headers`),
        encryptionEnabled: normalized.encryptionEnabled,
        encryptionPassword: str(`${p}-encpass`),
        syncOnStartup: normalized.syncOnStartup,
        startupDelaySec: normalized.startupDelaySec,
        syncOnFocus: normalized.syncOnFocus,
        focusMinIntervalSec: normalized.focusMinIntervalSec,
        syncOnSave: normalized.syncOnSave,
        saveDebounceSec: normalized.saveDebounceSec,
        maxConcurrency: normalized.maxConcurrency,
        minIntervalMs: normalized.minIntervalMs,
        maxMemoryMb: normalized.maxMemoryMb,
    };
}

export function validateSyncEngineExtrasFields(extras: SyncEngineExtras): string | null {
    try {
        parseSyncRules(extras.syncRules);
    } catch (e) {
        return (e as Error)?.message || String(e);
    }
    try {
        parseCustomHeaders(extras.customHeaders);
    } catch (e) {
        return (e as Error)?.message || String(e);
    }
    if (extras.encryptionEnabled && !String(extras.encryptionPassword || "").trim()) {
        return "已开启客户端加密，请填写加密口令";
    }
    return null;
}

export function escSyncExtrasAttr(s: string): string {
    return escAttr(s);
}