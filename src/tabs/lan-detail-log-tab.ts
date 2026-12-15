// 局域网同步「详细日志」页签。
//
// 目标:不用再去翻 external/lan-detail.log —— 每个文件的计划、开始、逐块进度、
// 完成、跳过原因、冲突、服务端收到的对端请求,都在这里实时滚出来。
//
// 数据来源有两条:引擎跑在 daemon 里时向 daemon 的 /lan-sync/log 增量拉,
// 否则读本进程的环形缓冲(见 utils/lan-detail-log)。两条通道都支持 since 增量。
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {LAN_DETAIL_LOG_TAB_TYPE} from "../constants";
import {clearLanDetailLog, fetchLanDetailLog} from "../api/lan-sync-runtime";
import {detailAsText, subscribeDetailLog, type LanDetailEntry} from "../utils/lan-detail-log";

export interface IPluginForLanLogTab {
    app: any;
    name: string;
    config?: any;
    getOpenedTab?: () => {[key: string]: any[]};
}

interface LanLogTabInstance {
    element: HTMLElement;
    data?: {taskId?: string};
    _timer?: number;
    _unsub?: () => void;
    _destroyed?: boolean;
    _entries?: LanDetailEntry[];
    _seq?: number;
    _host?: string;
}

const MAX_ROWS = 4000;

const LEVEL_LABEL: Record<string, string> = {
    info: "过程",
    warn: "跳过",
    error: "错误",
    block: "分块",
    net: "对端",
};

function esc(s: string): string {
    return String(s ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function timeOf(at: number): string {
    const d = new Date(at);
    const p = (n: number): string => String(n).padStart(2, "0");
    return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`;
}

function taskOptions(plugin: IPluginForLanLogTab): Array<{id: string; name: string}> {
    try {
        const raw = plugin?.config?.lanSyncTasks;
        const list = typeof raw === "string" ? JSON.parse(raw || "[]") : (raw || []);
        return (Array.isArray(list) ? list : []).map((t: any) => ({id: String(t.id || ""), name: String(t.name || t.id || "")}));
    } catch {
        return [];
    }
}

export function openLanDetailLogTab(plugin: IPluginForLanLogTab, taskId = ""): void {
    const opened = plugin.getOpenedTab?.()?.[LAN_DETAIL_LOG_TAB_TYPE] || [];
    const existing = opened[0] as any;
    if (existing) {
        const tab = existing.parent;
        if (tab?.headElement) (tab.headElement as HTMLElement).click();
        if (taskId) existing.data = {...(existing.data || {}), taskId};
        return;
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + LAN_DETAIL_LOG_TAB_TYPE,
            icon: "iconList",
            title: "同步详细日志",
            data: {taskId},
        },
    } as any);
}

// 布局恢复时插件模型还没注册,思源会把「同步详细日志」页签渲染成
// 「此页签的插件暂不可用或无法确定归属」并保留 data-initdata。
// 插件 onload/onLayoutReady 之后调用这里自动重建,用户不必手动点「重试」。
// 只处理仍带 data-initdata 的页签 —— 已经正常初始化的页签思源会移除该属性。
export function repairOrphanLanLogTabs(plugin: IPluginForLanLogTab): number {
    const want = plugin.name + LAN_DETAIL_LOG_TAB_TYPE;
    let fixed = 0;
    try {
        const heads = Array.from(document.querySelectorAll<HTMLElement>(".layout-tab-bar .item[data-initdata]"));
        for (const head of heads) {
            let init: any;
            try {
                init = JSON.parse(head.getAttribute("data-initdata") || "{}");
            } catch {
                continue;
            }
            if (init?.instance !== "Custom" || init?.customModelType !== want) continue;
            const taskId = String(init?.customModelData?.taskId || "");
            const bar = head.parentElement;
            const others = bar
                ? Array.from(bar.querySelectorAll<HTMLElement>(".item[data-id]")).filter((it) => it !== head)
                : [];
            if (others.length > 0) {
                // 先切到相邻页签再切回来:思源 switchTab 见到 data-initdata 会用已注册的工厂重建
                others[0].dispatchEvent(new MouseEvent("click", {bubbles: true}));
                window.setTimeout(() => head.dispatchEvent(new MouseEvent("click", {bubbles: true})), 60);
            } else {
                // 这一栏只有它一个页签:关掉再开一个新的
                head.querySelector<HTMLElement>(".item__close")?.click();
                window.setTimeout(() => openLanDetailLogTab(plugin, taskId), 120);
            }
            fixed++;
        }
    } catch (e) {
        console.warn("[syfe-lanlog] 修复孤立日志页签失败:", e);
    }
    return fixed;
}

export function createLanDetailLogTabConfig(plugin: IPluginForLanLogTab) {
    return {
        type: LAN_DETAIL_LOG_TAB_TYPE,
        init(this: LanLogTabInstance) {
            this._entries = [];
            this._seq = 0;
            this.element.classList.add("syfe-lanlog", "fn__flex-column");
            const tasks = taskOptions(plugin);
            const currentTask = String(this.data?.taskId || "");

            this.element.innerHTML = `
<div class="syfe-lanlog__head">
    <div class="syfe-lanlog__row">
        <span class="syfe-lanlog__title">同步详细日志</span>
        <select class="b3-select syfe-lanlog__task">
            <option value="">全部任务</option>
            ${tasks.map(t => `<option value="${esc(t.id)}"${t.id === currentTask ? " selected" : ""}>${esc(t.name)}</option>`).join("")}
        </select>
        <input class="b3-text-field syfe-lanlog__search" placeholder="过滤路径/关键词…" />
        <span class="syfe-lanlog__host"></span>
        <span class="fn__flex-1"></span>
        <button class="b3-button b3-button--outline" data-action="pause">暂停滚动</button>
        <button class="b3-button b3-button--outline" data-action="copy">复制全部</button>
        <button class="b3-button b3-button--outline" data-action="clear">清空</button>
    </div>
    <div class="syfe-lanlog__row syfe-lanlog__levels">
        <span class="syfe-lanlog__chip" data-level="">全部</span>
        <span class="syfe-lanlog__chip is-on" data-level="info">过程</span>
        <span class="syfe-lanlog__chip" data-level="block">分块</span>
        <span class="syfe-lanlog__chip" data-level="warn">跳过/冲突</span>
        <span class="syfe-lanlog__chip" data-level="error">错误</span>
        <span class="syfe-lanlog__chip" data-level="net">对端请求</span>
        <span class="syfe-lanlog__stat"></span>
    </div>
</div>
<div class="syfe-lanlog__list"></div>`;

            const listEl = this.element.querySelector(".syfe-lanlog__list") as HTMLElement;
            const taskSel = this.element.querySelector(".syfe-lanlog__task") as HTMLSelectElement;
            const searchEl = this.element.querySelector(".syfe-lanlog__search") as HTMLInputElement;
            const hostEl = this.element.querySelector(".syfe-lanlog__host") as HTMLElement;
            const statEl = this.element.querySelector(".syfe-lanlog__stat") as HTMLElement;
            const pauseBtn = this.element.querySelector('[data-action="pause"]') as HTMLButtonElement;
            const chips = Array.from(this.element.querySelectorAll(".syfe-lanlog__chip")) as HTMLElement[];

            let paused = false;
            // 默认只看文件级过程(plan/push:start/push:done/skip/conflict):
            // 分块日志一轮同步就上万条,默认全量会把「每个文件」淹掉,想看逐块再点「分块」。
            let level = "info";
            let keyword = "";
            let loadSeq = 0;

            const render = (): void => {
                const all = this._entries || [];
                const kw = keyword.trim().toLowerCase();
                const shown = all.filter(e => {
                    if (level && e.level !== level) return false;
                    if (!kw) return true;
                    return `${e.rel || ""} ${e.message} ${e.event}`.toLowerCase().includes(kw);
                });
                // 倒序显示:最新的在最上面。用户没上翻时一直跟随顶部,
                // 上翻看旧记录时保持原位、不被新日志强行拉回。
                const prevTop = listEl.scrollTop;
                const stickTop = prevTop <= 8;
                const slice = shown.slice(-MAX_ROWS).reverse();
                statEl.textContent = `${shown.length} 条${shown.length > slice.length ? `(只显示最近 ${MAX_ROWS} 条)` : ""}`;
                if (!slice.length) {
                    listEl.innerHTML = `<div class="syfe-lanlog__empty">还没有日志。跑一轮局域网同步,这里会逐文件、逐块出现记录。</div>`;
                    return;
                }
                const html = slice.map(e => {
                    const data = e.data ? Object.entries(e.data).map(([k, v]) => `${k}=${v}`).join(" ") : "";
                    return `<div class="syfe-lanlog__item" data-seq="${e.seq}">
    <span class="syfe-lanlog__time">${timeOf(e.at)}</span>
    <span class="syfe-lanlog__badge is-${e.level}">${LEVEL_LABEL[e.level] || e.level}</span>
    <span class="syfe-lanlog__event">${esc(e.event)}</span>
    <span class="syfe-lanlog__path">${esc(e.rel || "")}</span>
    <span class="syfe-lanlog__msg">${esc(e.message)}</span>
    <span class="syfe-lanlog__data">${esc(data)}</span>
</div>`;
                }).join("");
                listEl.innerHTML = html;
                if (!paused) listEl.scrollTop = stickTop ? 0 : prevTop;
            };

            // 首屏全量(最近 limit 条),之后按 seq 增量追加
            const load = async (initial: boolean): Promise<void> => {
                if (this._destroyed) return;
                const my = ++loadSeq;
                try {
                    const page = await fetchLanDetailLog(plugin as any, {
                        taskId: taskSel.value || undefined,
                        since: initial ? 0 : (this._seq || 0),
                        limit: initial ? MAX_ROWS : 3000,
                        levels: level ? [level] : undefined,
                    });
                    if (this._destroyed || my !== loadSeq) return;
                    hostEl.textContent = page.host === "daemon" ? "来源:后台进程" : "来源:当前进程";
                    if (initial) {
                        this._entries = page.entries || [];
                        this._seq = page.lastSeq || 0;
                    } else if (page.entries?.length) {
                        const before = listEl.scrollTop;
                        this._entries = [...(this._entries || []), ...page.entries].slice(-MAX_ROWS * 2);
                        this._seq = page.lastSeq || this._seq;
                        if (paused) {
                            render();
                            listEl.scrollTop = before;
                            return;
                        }
                    }
                    render();
                } catch {
                    // 读失败就别刷屏,下一秒继续
                }
            };

            const tick = (): void => {
                if (this._destroyed) return;
                void load(false);
            };

            const restart = (): void => {
                this._entries = [];
                this._seq = 0;
                listEl.innerHTML = `<div class="syfe-lanlog__empty">加载中…</div>`;
                void load(true);
            };

            taskSel.addEventListener("change", restart);
            searchEl.addEventListener("input", () => {
                keyword = searchEl.value;
                render();
            });
            chips.forEach(chip => chip.addEventListener("click", () => {
                chips.forEach(c => c.classList.remove("is-on"));
                chip.classList.add("is-on");
                level = chip.dataset.level || "";
                // 级别变了要重新按级别拉历史(环形缓冲里已经有的也能本地过滤,但重新拉更完整)
                restart();
            }));
            pauseBtn.addEventListener("click", () => {
                paused = !paused;
                pauseBtn.textContent = paused ? "继续滚动" : "暂停滚动";
                pauseBtn.classList.toggle("b3-button--text", paused);
                if (!paused) listEl.scrollTop = 0;
            });
            this.element.querySelector('[data-action="copy"]')?.addEventListener("click", () => {
                const text = detailAsText((this._entries || []).slice(-MAX_ROWS));
                void navigator.clipboard.writeText(text)
                    .then(() => {
                        pauseBtn.textContent = paused ? "继续滚动" : "暂停滚动";
                    })
                    .catch(() => undefined);
            });
            this.element.querySelector('[data-action="clear"]')?.addEventListener("click", async () => {
                await clearLanDetailLog(plugin as any);
                restart();
            });

            this._timer = window.setInterval(tick, 1000);
            // 本进程直接记录时(引擎没进 daemon),订阅内存变化可以更快刷新
            this._unsub = subscribeDetailLog(() => {
                if (this._destroyed) return;
            });
            restart();
        },
        destroy(this: LanLogTabInstance) {
            this._destroyed = true;
            if (this._timer) window.clearInterval(this._timer);
            this._timer = undefined;
            this._unsub?.();
            this._unsub = undefined;
        },
    };
}