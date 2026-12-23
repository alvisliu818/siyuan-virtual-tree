// 消息中心页签(并入自 obsidian-messages)。
//
// 展示 utils/message-center 记录下来的思源 snackbar:按日期分组、未读标记、
// 全部已读 / 单条删除 / 清空。新消息到达时若页签打开会即时重绘。
import {confirm} from "siyuan";
import {openTabWithPlacement} from "../utils/open-tab-placement";
import {MESSAGES_TAB_TYPE} from "../constants";
import {
    clearMessages,
    getMessageSettings,
    getMessages,
    groupMessagesByDay,
    markAllMessagesRead,
    markMessageRead,
    removeMessage,
    subscribeMessageCenter,
    unreadMessageCount,
    type MessageEntry,
} from "../utils/message-center";

export interface IPluginForMessagesTab {
    app: any;
    name: string;
    getOpenedTab?: () => {[key: string]: any[]};
}

interface MessagesTabInstance {
    element: HTMLElement;
    data?: unknown;
    _unsub?: () => void;
    _render?: () => void;
}

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

function dayKey(d: Date): string {
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

function timeLabel(at: number): string {
    const d = new Date(at);
    return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function dateLabel(key: string, today: string, yesterday: string): string {
    if (key === today) return "今天";
    if (key === yesterday) return "昨天";
    const [y, m, d] = key.split("-");
    return `${Number(y)} 年 ${Number(m)} 月 ${Number(d)} 日`;
}

export function openMessagesTab(plugin: IPluginForMessagesTab): void {
    const opened = plugin.getOpenedTab?.()?.[MESSAGES_TAB_TYPE] || [];
    const existing = opened[0] as any;
    if (existing) {
        const tab = existing.parent;
        if (tab?.headElement) (tab.headElement as HTMLElement).click();
        return;
    }
    openTabWithPlacement({
        app: plugin.app,
        custom: {
            id: plugin.name + MESSAGES_TAB_TYPE,
            icon: "iconInbox",
            title: "消息中心",
            data: {},
        },
    } as any);
}

export function createMessagesTabConfig(plugin: IPluginForMessagesTab) {
    return {
        type: MESSAGES_TAB_TYPE,
        init(this: MessagesTabInstance) {
            this.element.classList.add("syfe-messages", "fn__flex-column");
            this.element.innerHTML = `<div class="syfe-messages__head">
    <div class="syfe-messages__title">消息中心<span id="syfe-messages-count"></span></div>
    <div class="syfe-messages__actions">
        <button class="b3-button b3-button--outline" data-action="read-all">全部已读</button>
        <button class="b3-button b3-button--outline" data-action="clear">清空</button>
    </div>
</div>
<div class="syfe-messages__list" id="syfe-messages-list"></div>
<div class="syfe-messages__foot" id="syfe-messages-foot"></div>`;

            const list = this.element.querySelector("#syfe-messages-list") as HTMLElement;
            const count = this.element.querySelector("#syfe-messages-count") as HTMLElement;
            const foot = this.element.querySelector("#syfe-messages-foot") as HTMLElement;
            const clearBtn = this.element.querySelector('[data-action="clear"]') as HTMLButtonElement;
            const readAllBtn = this.element.querySelector('[data-action="read-all"]') as HTMLButtonElement;

            const render = () => {
                const all = getMessages();
                const unread = unreadMessageCount();
                const settings = getMessageSettings();
                count.textContent = all.length ? `${all.length} 条${unread ? ` · ${unread} 条未读` : ""}` : "0 条";
                clearBtn.disabled = all.length === 0;
                readAllBtn.disabled = unread === 0;
                foot.textContent = settings.record
                    ? `记录范围为思源右下角的 snackbar 提示(含插件与第三方提示);最多保留 ${settings.maxEntries} 条;${settings.defaultRead ? "新消息默认已读" : "新消息默认未读"}。`
                    : "消息记录已在设置中关闭;已有记录仍可查看。";

                if (!all.length) {
                    list.innerHTML = `<div class="syfe-messages__empty">还没有记录到消息。思源弹出的提示会自动出现在这里。</div>`;
                } else {
                    const now = new Date();
                    const today = dayKey(now);
                    const yesterday = dayKey(new Date(now.getTime() - 86400000));
                    list.innerHTML = groupMessagesByDay(all).map(group => {
                        const rows = group.entries.map(entry => rowHTML(entry)).join("");
                        return `<div class="syfe-messages__day">${dateLabel(group.key, today, yesterday)}</div>${rows}`;
                    }).join("");
                }
            };

            const rowHTML = (entry: MessageEntry): string => `<div class="syfe-messages__row${entry.read ? "" : " is-unread"}" data-id="${escapeHTML(entry.id)}">
    <span class="syfe-messages__dot" aria-hidden="true"></span>
    <div class="syfe-messages__main">
        <div class="syfe-messages__top">
            <span class="syfe-messages__time">${timeLabel(entry.at)}</span>
            <span class="syfe-messages__state">${entry.read ? "已读" : "未读"}</span>
        </div>
        <div class="syfe-messages__text">${escapeHTML(entry.text)}</div>
    </div>
    <button class="b3-button b3-button--text syfe-messages__del" data-del="${escapeHTML(entry.id)}" title="删除这条消息">×</button>
</div>`;

            list.addEventListener("click", (ev: MouseEvent) => {
                const target = ev.target as HTMLElement | null;
                const del = target?.closest?.("[data-del]") as HTMLElement | null;
                if (del) {
                    ev.stopPropagation();
                    removeMessage(del.dataset.del || "");
                    return;
                }
                const row = target?.closest?.("[data-id]") as HTMLElement | null;
                if (row?.dataset.id) markMessageRead(row.dataset.id);
            });

            readAllBtn.addEventListener("click", () => {
                if (unreadMessageCount() === 0) return;
                markAllMessagesRead();
            });

            clearBtn.addEventListener("click", () => {
                if (!getMessages().length) return;
                confirm("清空消息记录", `清空 ${getMessages().length} 条消息记录？此操作不可恢复。`, () => {
                    clearMessages();
                    render();
                }, () => {});
            });

            this._render = render;
            render();
            this._unsub = subscribeMessageCenter(() => {
                if (!this.element?.isConnected) return;
                const before = list.scrollTop;
                render();
                list.scrollTop = before;
            });
        },
        destroy(this: MessagesTabInstance) {
            this._unsub?.();
            this._unsub = undefined;
            this._render = undefined;
        },
    };
}
