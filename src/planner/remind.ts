// 任务/习惯提醒调度:到点发系统通知(Electron 渲染进程的 Web Notification API)。
//
// 触发规则:
//  - 任务:设了 due 只在截止当天到点提醒;没设 due 则每天到点提醒,直到完成/删除。
//    完成的任务不提醒(openTasks)。
//  - 习惯:当天被排程(isHabitScheduled)且当天计数未达标时,到点提醒。
// 去重:每个 remindKey(实体+日期)一天只发一次,状态记在 planner.json 的 notified
// 段 —— 重启后也不会对同一天的同一实体重发。
import {getCheckin, getCountdowns, getData, getFinance, getHabits, getSettings, markNotified, maybeCarryOverOverdue, openTasks, recordNotificationHistory, PLANNER_CHANGED_EVENT} from "./store";
import {habitPeriod, habitWeekDoneCount, habitWeekMet, habitWeekStartKey, habitWeekTarget, habitWeeklyTarget, isHabitScheduled} from "./stats";
import {diffDays, todayKey} from "./dates";
import {isTaskSlotOverdue, parseHHMM} from "./task-time";
import {openPlannerTab} from "./tab";
import {requestTextSmart} from "./web-search";

/** Momentum checkIntervalMs：提醒轮询间隔（默认 60s，界面上可调 5–600s） */
const DEFAULT_CHECK_INTERVAL = 60 * 1000;

let tickerId: ReturnType<typeof setInterval> | null = null;
let tickerIntervalMs = 0;
let hostRef: any = null;
let listenPlannerChanged = false;
let ntfyScheduling = false;
let ntfyNextAttemptAt = 0;
let localDigestTimer: ReturnType<typeof setTimeout> | null = null;
const NTFY_SCHEDULE_KEY = "planner-ntfy-schedule";

function reminderCheckInterval(): number {
    const ms = Number(getSettings().reminderCheckIntervalMs);
    if (!Number.isFinite(ms)) return DEFAULT_CHECK_INTERVAL;
    return Math.min(600000, Math.max(5000, Math.round(ms)));
}

function armTicker(): void {
    if (tickerId) clearInterval(tickerId);
    tickerIntervalMs = reminderCheckInterval();
    tickerId = setInterval(tick, tickerIntervalMs);
}

function onPlannerChanged(): void {
    if (!hostRef) return;
    if (reminderCheckInterval() !== tickerIntervalMs) armTicker();
}

export function initReminders(host: any): void {
    hostRef = host;
    if (!tickerId) armTicker();
    if (!listenPlannerChanged) {
        listenPlannerChanged = true;
        window.addEventListener(PLANNER_CHANGED_EVENT, onPlannerChanged);
    }
    void refreshNtfySchedules(host, true);
}

export function disposeReminders(): void {
    if (tickerId) {
        clearInterval(tickerId);
        tickerId = null;
    }
    tickerIntervalMs = 0;
    if (listenPlannerChanged) {
        listenPlannerChanged = false;
        window.removeEventListener(PLANNER_CHANGED_EVENT, onPlannerChanged);
    }
    if (localDigestTimer) {
        clearTimeout(localDigestTimer);
        localDigestTimer = null;
    }
}

function nowHM(): string {
    const d = new Date();
    return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
}

function notifiedOn(key: string, day: string): boolean {
    return getData().notified?.[key] === day;
}

function tick(): void {
    try {
        // 跨天后自动顺延逾期待办（不受系统通知开关影响）
        if (hostRef) {
            maybeCarryOverOverdue(hostRef);
            void refreshNtfySchedules(hostRef);
        }
        const settings = getSettings();
        if (!settings.remindersEnabled) return;
        const day = todayKey();
        const hm = nowHM();
        const now = Date.now();
        const activeTimer = getData().activeTaskTimer;
        const remindersOn = settings.notifyReminders !== false;
        for (const t of openTasks()) {
            if (remindersOn && t.remindAt && hm >= t.remindAt) {
                // 设了截止日 → 只在截止当天提醒;没设 → 每天提醒直到完成
                if (!t.due || t.due === day) {
                    fireOnce(`task:${t.id}:${t.due ?? day}`, "任务提醒", `⏰ ${t.title}${t.due ? "(今天截止)" : ""}`);
                }
            }

            // Operon 提醒偏移：提前 remindBefore 分钟，相对 due (+dueTime，缺省 09:00) 触发一次
            if (remindersOn && t.remindBefore && t.remindBefore > 0 && t.due) {
                const hhmm = t.dueTime || "09:00";
                const at = parseHHMM(hhmm);
                if (at !== null) {
                    const dueMs = new Date(`${t.due}T00:00:00`).getTime() + at * 60_000;
                    const fireMs = dueMs - t.remindBefore * 60_000;
                    if (now >= fireMs && now < dueMs) {
                        const mins = Math.round(t.remindBefore);
                        const lead = mins >= 1440 ? `${Math.round(mins / 1440 * 10) / 10} 天` : mins >= 60 ? `${Math.round(mins / 60 * 10) / 10} 小时` : `${mins} 分钟`;
                        fireOnce(`task-before:${t.id}:${t.due}:${hhmm}:${mins}`, "任务提醒",
                            `⏰ ${t.title} 将在 ${t.due} ${hhmm} 到期（提前 ${lead}）`);
                    }
                }
            }

            // 计划时段开始前提醒（Momentum NotificationService remindBefore）
            const lead = Math.max(0, Number(settings.reminderLeadMinutes) || 0);
            if (remindersOn && lead > 0 && t.due && t.scheduledTime) {
                const startMin = parseHHMM(t.scheduledTime);
                if (startMin !== null) {
                    const startMs = new Date(`${t.due}T00:00:00`).getTime() + startMin * 60_000;
                    if (now >= startMs - lead * 60_000 && now < startMs) {
                        fireOnce(`task-lead:${t.id}:${t.due}:${t.scheduledTime}`, "任务提醒",
                            `⏰ ${t.title} 将于 ${t.scheduledTime} 开始（提前 ${lead} 分钟）`);
                    }
                }
            }

            // 计划时段结束仍未完成（Momentum NotificationService overdue）
            if (settings.notifyOverdue && isTaskSlotOverdue(t, now)) {
                const slot = `${t.due || day}:${t.scheduledTime || ""}`;
                fireOnce(`task-overdue:${t.id}:${slot}`, "任务已超时",
                    `⚠️ ${t.title} 已超过计划时段${t.scheduledTime ? `（${t.scheduledTime}${t.endTime ? `–${t.endTime}` : ""}）` : ""}`);
            }

            // 累计计时超过预计时长（Momentum NotificationService estimate-exceeded）
            if (settings.notifyEstimateExceeded && t.estimatedMinutes && t.estimatedMinutes > 0) {
                let spentSec = Math.max(0, Number(t.spentSec) || 0);
                if (activeTimer?.taskId === t.id && activeTimer.startedAt) {
                    spentSec += Math.max(0, (now - activeTimer.startedAt) / 1000);
                }
                if (spentSec > t.estimatedMinutes * 60) {
                    const actualMin = Math.round(spentSec / 60);
                    fireOnce(`task-est:${t.id}:${t.estimatedMinutes}`, "任务超出预计时长",
                        `⏱ ${t.title} 已投入 ${actualMin} 分钟，超过预计 ${t.estimatedMinutes} 分钟`);
                }
            }
        }

        // 倒数日 / 截止日提醒（Momentum NotificationService deadlines）
        if (settings.notifyDeadlines) {
            for (const c of getCountdowns()) {
                if (c.kind !== "until" || !c.date) continue;
                const diff = diffDays(day, c.date);
                const timeStr = c.time ? ` ${c.time}` : "";
                if (diff === 1) {
                    fireOnce(`countdown-tomorrow:${c.id}:${c.date}`, "倒数日提醒",
                        `📅 明天是「${c.title}」${timeStr}`);
                } else if (diff === 0) {
                    if (new Date().getHours() >= 9) {
                        fireOnce(`countdown-today:${c.id}:${c.date}`, "倒数日提醒",
                            `📅 今天就是「${c.title}」${timeStr}`);
                    }
                    if (c.time) {
                        const at = parseHHMM(c.time);
                        const nowMin = new Date().getHours() * 60 + new Date().getMinutes();
                        if (at !== null && nowMin >= at) {
                            fireOnce(`countdown-expired:${c.id}:${c.date}:${c.time}`, "倒数日已过",
                                `⌛「${c.title}」已到时间${timeStr}`);
                        }
                    }
                }
            }
            // 任务最晚截止 DDL（Momentum TaskModal deadline / deadlineTime）
            for (const t of openTasks()) {
                if (!t.deadline) continue;
                const diff = diffDays(day, t.deadline);
                const timeStr = t.deadlineTime ? ` ${t.deadlineTime}` : "";
                if (diff === 1) {
                    fireOnce(`task-ddl-tomorrow:${t.id}:${t.deadline}`, "任务截止提醒",
                        `⏰「${t.title}」明天最晚截止${timeStr}`);
                } else if (diff === 0) {
                    fireOnce(`task-ddl-today:${t.id}:${t.deadline}:${t.deadlineTime || ""}`, "任务截止提醒",
                        `⏰「${t.title}」今天最晚截止${timeStr}`);
                } else if (diff < 0) {
                    fireOnce(`task-ddl-overdue:${t.id}:${t.deadline}`, "任务已过 DDL",
                        `⚠️「${t.title}」已超过最晚截止日 ${t.deadline}${timeStr}`);
                }
            }
        }

        if (remindersOn) {
            for (const h of getHabits()) {
                if (h.archived || h.kind === "quit" || !h.remindAt || hm < h.remindAt) continue;
                if (!isHabitScheduled(h, day)) continue;
                if (habitWeekMet(h, day)) continue;   // 每周 N 次本周已达标：剩余天数不再催打卡
                if ((getCheckin(h.id, day)?.count ?? 0) >= h.target) continue;
                fireOnce(`habit:${h.id}:${day}`, "习惯提醒", `${h.icon || "⭐"} ${h.name} 今天还没完成`);
            }
        }
    } catch {
        // 提醒失败不影响主流程
    }
}

/** 同一天同一键只发一次;点击通知打开习惯与目标面板 */
function fireOnce(key: string, title: string, body: string): void {
    const day = todayKey();
    const settings = getSettings();
    if (!settings.remindersEnabled) return;
    if (notifiedOn(key, day)) return;
    markNotified(key, day);
    systemNotify(title, body, settings.sound, "提醒");
}

/**
 * 发系统通知(桌面端由 Electron 接管,Windows 走系统托盘通知)。
 * 每次调用都会写入「通知历史」(设置页可查看成功/失败与原因)，便于诊断
 * 权限被拒 / 环境不支持等问题；返回是否成功发出。
 */
export function systemNotify(title: string, body: string, sound = true, source = "系统通知"): boolean {
    let ok = false;
    let detail = "";
    try {
        if (typeof Notification === "undefined") {
            detail = "当前环境不支持 Notification";
        } else {
            const perm = typeof Notification.permission === "string" ? Notification.permission : "granted";
            if (perm === "denied") {
                detail = "系统通知权限已被拒绝";
            } else {
                const n = new Notification(title, {body, silent: !sound});
                ok = true;
                if (perm === "default") detail = "通知权限尚未明确授权，可能被系统静默";
                n.onclick = () => {
                    try {
                        window.focus();
                    } catch {
                        // ignore
                    }
                    if (hostRef) openPlannerTab(hostRef);
                };
            }
        }
    } catch (e) {
        detail = String((e as Error)?.message || e || "发送失败").slice(0, 120);
    }
    try {
        recordNotificationHistory({title, body, ok, source, detail: detail || undefined});
    } catch {
        // 记录失败不影响通知本身
    }
    return ok;
}

// ==== ntfy.sh 推送通知（Momentum NotificationService 按功能并入） ====
// 通过 ntfy JSON 发布接口 POST /：中文标题/正文放 JSON，避免 HTTP Header 编码问题；
// X-Delay 由 ntfy 服务端预排（关闭思源也能送达），X-Sequence-ID 用于替换同一预排消息。

export interface NtfyOverride {
    topic?: string;
    server?: string;
    digestTime?: string;
}
export interface NtfyResult {
    ok: boolean;
    error?: string;
    chars?: number;
}

function normalizeNtfyServer(raw?: string): string {
    const s = String(raw || "https://ntfy.sh").trim().replace(/\/+$/, "") || "https://ntfy.sh";
    let u: URL;
    try {
        u = new URL(s);
    } catch {
        throw new Error("ntfy 服务地址格式无效，需以 http:// 或 https:// 开头");
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("ntfy 服务地址仅支持 http/https");
    return s;
}

function readNtfySchedule(): Record<string, number> {
    try {
        const raw = window.localStorage.getItem(NTFY_SCHEDULE_KEY);
        const parsed = raw ? JSON.parse(raw) : {};
        if (!parsed || typeof parsed !== "object") return {};
        const out: Record<string, number> = {};
        for (const [k, v] of Object.entries(parsed)) {
            const n = Number(v);
            if (Number.isFinite(n) && n > 0) out[k] = Math.floor(n);
        }
        return out;
    } catch {
        return {};
    }
}

function writeNtfySchedule(map: Record<string, number>): void {
    try {
        window.localStorage.setItem(NTFY_SCHEDULE_KEY, JSON.stringify(map));
    } catch {
        // localStorage 不可用时忽略（仅影响去重）
    }
}

function ntfySeqId(raw: string): string {
    return raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
}

async function publishNtfy(payload: {
    title: string;
    body: string;
    topic?: string;
    server?: string;
    delaySec?: number;
    sequenceId?: string;
    source?: string;
    tags?: string[];
}): Promise<NtfyResult> {
    const settings = getSettings();
    let server: string;
    try {
        server = normalizeNtfyServer(payload.server ?? settings.ntfyServer);
    } catch (e) {
        return {ok: false, error: String((e as Error)?.message || e)};
    }
    const topic = String(payload.topic ?? settings.ntfyTopic ?? "").trim();
    if (!topic) return {ok: false, error: "未配置 ntfy 主题"};
    const json: Record<string, any> = {
        topic,
        title: payload.title,
        message: payload.body,
        tags: payload.tags && payload.tags.length ? payload.tags : ["worklife"],
    };
    if (payload.delaySec && payload.delaySec > 0) json.delay = `${Math.max(1, Math.round(payload.delaySec))}s`;
    const headers: Record<string, string> = {
        "Content-Type": "application/json",
        "Accept": "application/json",
        "User-Agent": "siyuan-virtual-tree/planner-ntfy",
    };
    if (payload.sequenceId) headers["X-Sequence-ID"] = ntfySeqId(payload.sequenceId);
    const source = payload.source || "ntfy";
    try {
        const resp = await requestTextSmart(`${server}/`, {
            method: "POST",
            headers,
            body: JSON.stringify(json),
            timeoutMs: 12000,
        });
        const ok = resp.status >= 200 && resp.status < 300;
        if (ok) {
            try {
                recordNotificationHistory({
                    title: payload.title,
                    body: payload.body,
                    ok: true,
                    source,
                    detail: payload.delaySec && payload.delaySec > 0
                        ? `已预排 ${Math.round(payload.delaySec)} 秒后推送（${server}/${topic}）`
                        : `已推送到 ${server}/${topic}`,
                });
            } catch {}
            return {ok: true};
        }
        const detail = `HTTP ${resp.status}${resp.text ? "：" + resp.text.slice(0, 120) : ""}`;
        try {
            recordNotificationHistory({title: payload.title, body: payload.body, ok: false, source, detail: `ntfy 发送失败：${detail}`});
        } catch {}
        return {ok: false, error: detail};
    } catch (e) {
        const detail = String((e as Error)?.message || e || "网络错误");
        try {
            recordNotificationHistory({title: payload.title, body: payload.body, ok: false, source, detail: `ntfy 发送失败：${detail}`});
        } catch {}
        return {ok: false, error: detail};
    }
}

/** 发送一条即时 ntfy 测试推送（设置页可先测试未保存的主题/地址） */
export async function testNtfyImmediate(_plugin?: any, override: NtfyOverride = {}): Promise<NtfyResult> {
    const d = new Date();
    const p2 = (n: number) => String(n).padStart(2, "0");
    const stamp = `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())} ${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
    return publishNtfy({
        title: "思源规划器 · 测试推送",
        body: `✅ ntfy 推送已连通\n时间：${stamp}\n收到这条消息说明规划器通知配置成功。`,
        topic: override.topic,
        server: override.server,
        source: "测试",
        tags: ["white_check_mark"],
    });
}

function formatDurationCN(min: number): string {
    const h = Math.floor(min / 60);
    const m = Math.round(min % 60);
    if (h > 0 && m > 0) return `${h}小时${m}分`;
    if (h > 0) return `${h}小时`;
    return `${m}分钟`;
}

/** 构造今日摘要正文（任务 / DDL / 逾期 / 习惯 / 本月收支），供每日推送与立即发送复用 */
export function buildNtfyDigestBody(dateKey: string = todayKey()): string {
    const d = new Date(`${dateKey}T00:00:00`);
    const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const label = `${dateKey} ${Number.isFinite(d.getTime()) ? weekdays[d.getDay()] : ""}`.trim();
    const tasks = openTasks();
    const todayTasks = tasks.filter(t => t.due === dateKey || t.deadline === dateKey)
        .sort((a, b) => (a.scheduledTime || "99:99").localeCompare(b.scheduledTime || "99:99") || a.title.localeCompare(b.title));
    const overdue = tasks.filter(t => !!t.due && t.due < dateKey).length;
    const lines: string[] = [`📋 ${label} 今日摘要`];
    if (!todayTasks.length) {
        lines.push("", "📌 今日待办：无安排");
    } else {
        lines.push("", `📌 今日待办（${todayTasks.length} 项）`);
        for (const t of todayTasks.slice(0, 20)) {
            const bits: string[] = [];
            if (t.scheduledTime) bits.push(`${t.scheduledTime}${t.endTime ? `–${t.endTime}` : ""}`);
            bits.push(t.title);
            if (t.estimatedMinutes) bits.push(`⏱${formatDurationCN(t.estimatedMinutes)}`);
            if (t.priority === 3) bits.push("!高");
            else if (t.priority === 2) bits.push("·中");
            if (t.deadline === dateKey) bits.push(`DDL${t.deadlineTime ? " " + t.deadlineTime : ""}`);
            lines.push(bits.join(" "));
        }
        if (todayTasks.length > 20) lines.push(`…以及另外 ${todayTasks.length - 20} 项`);
    }
    // DDL 单独一行（若任务仅靠 deadline 进入今日列表也包含）
    const ddlList = tasks.filter(t => t.deadline === dateKey).map(t => `${t.title}${t.deadlineTime ? `（${t.deadlineTime}）` : ""}`);
    if (ddlList.length) lines.push("", `⏰ 今日 DDL：${ddlList.slice(0, 12).join("、")}`);
    if (overdue > 0) lines.push("", `⚠️ 已逾期未完成：${overdue} 项`);
    const habits = getHabits().filter(h => !h.archived && h.kind !== "quit" && isHabitScheduled(h, dateKey));
    if (habits.length) {
        const items = habits.slice(0, 12).map(h => {
            if (habitPeriod(h) === "week") {
                const ws = habitWeekStartKey(dateKey);
                const target = habitWeekTarget(h, ws) || habitWeeklyTarget(h);
                return `${h.icon || "⭐"}${h.name} 本周 ${habitWeekDoneCount(h, ws)}/${target}`;
            }
            const done = getCheckin(h.id, dateKey)?.count ?? 0;
            return `${h.icon || "⭐"}${h.name} ${done}/${h.target}`;
        });
        lines.push("", `✅ 今日习惯（${habits.length} 项）：`, items.join("  "));
    }
    try {
        const month = dateKey.slice(0, 7);
        const entries = getFinance().entries.filter(e => String(e.date || "").startsWith(month));
        const income = entries.filter(e => e.kind === "income").reduce((s, e) => s + Number(e.amount || 0), 0);
        const expense = entries.filter(e => e.kind === "expense").reduce((s, e) => s + Number(e.amount || 0), 0);
        lines.push("", `📈 本月收支：收入 ${income.toFixed(2)} · 支出 ${expense.toFixed(2)} · 结余 ${(income - expense).toFixed(2)}`);
    } catch {
        // ignore
    }
    return lines.join("\n");
}

/** 立即发送今日摘要到 ntfy（设置页按钮 / 本地摘要定时器复用） */
export async function sendNtfyDigestNow(_plugin?: any, override: NtfyOverride = {}, dateKey: string = todayKey()): Promise<NtfyResult> {
    const body = buildNtfyDigestBody(dateKey);
    const res = await publishNtfy({
        title: "思源规划器 · 今日摘要",
        body,
        topic: override.topic,
        server: override.server,
        source: "每日摘要",
        tags: ["clipboard"],
    });
    return {...res, chars: body.length};
}

function nextDigestDelivery(digestTime: string): Date {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(digestTime || "06:00"));
    const hh = m ? Math.min(23, Math.max(0, Number(m[1]))) : 6;
    const mm = m ? Math.min(59, Math.max(0, Number(m[2]))) : 0;
    const now = new Date();
    const delivery = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hh, mm, 0, 0);
    if (delivery.getTime() <= now.getTime()) delivery.setDate(delivery.getDate() + 1);
    return delivery;
}

function dateKeyOf(d: Date): string {
    const p2 = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

/**
 * 重新计算 ntfy 预排：计划任务提前提醒（未来 3 天）+ 每日摘要。
 * 60 秒内只成功检查一次；发送失败后 5 分钟内不重试，避免离线时刷请求。
 */
export async function refreshNtfySchedules(_plugin?: any, force = false): Promise<void> {
    if (ntfyScheduling) return;
    const now = Date.now();
    if (!force && now < ntfyNextAttemptAt) return;
    const settings = getSettings();
    if (!settings.ntfyEnabled || !String(settings.ntfyTopic || "").trim()) return;
    let server: string;
    try {
        server = normalizeNtfyServer(settings.ntfyServer);
    } catch {
        return;
    }
    ntfyScheduling = true;
    let failed = false;
    try {
        const schedule = readNtfySchedule();
        const nowSec = Math.floor(now / 1000);
        for (const k of Object.keys(schedule)) {
            if (schedule[k] < nowSec - 86400 * 2) delete schedule[k];
        }
        let changed = false;
        if (settings.ntfyScheduledEnabled) {
            const horizonMs = now + 3 * 86400_000;
            const lead = Math.max(0, Number(settings.reminderLeadMinutes) || 0);
            for (const t of openTasks()) {
                if (!t.due || !t.scheduledTime || !/^\d{2}:\d{2}$/.test(t.scheduledTime)) continue;
                const startMs = new Date(`${t.due}T${t.scheduledTime}:00`).getTime();
                if (!Number.isFinite(startMs)) continue;
                const fireMs = startMs - lead * 60_000;
                if (fireMs <= now + 1000 || fireMs > horizonMs) continue;
                const fireSec = Math.floor(fireMs / 1000);
                const key = `task:${t.id}:${t.due}:${t.scheduledTime}`;
                if (schedule[key] === fireSec) continue;
                const res = await publishNtfy({
                    title: "任务提醒",
                    body: `⏰ ${t.title} 计划于 ${t.due} ${t.scheduledTime} 开始${lead > 0 ? `（提前 ${lead} 分钟提醒）` : ""}`,
                    server,
                    topic: settings.ntfyTopic,
                    delaySec: (fireMs - now) / 1000,
                    sequenceId: key,
                    source: "ntfy 任务预排",
                    tags: ["bell"],
                });
                if (res.ok) {
                    schedule[key] = fireSec;
                    changed = true;
                } else {
                    failed = true;
                }
            }
        }
        if (settings.ntfyDailyDigestEnabled) {
            const delivery = nextDigestDelivery(settings.ntfyDigestTime || "06:00");
            const fireMs = delivery.getTime();
            const fireSec = Math.floor(fireMs / 1000);
            const key = "daily-digest";
            if (schedule[key] !== fireSec) {
                if (settings.ntfyDigestDelayed !== false) {
                    const body = buildNtfyDigestBody(dateKeyOf(delivery));
                    const res = await publishNtfy({
                        title: "思源规划器 · 每日摘要",
                        body,
                        server,
                        topic: settings.ntfyTopic,
                        delaySec: (fireMs - now) / 1000,
                        sequenceId: key,
                        source: "ntfy 摘要预排",
                        tags: ["clipboard"],
                    });
                    if (res.ok) {
                        schedule[key] = fireSec;
                        changed = true;
                    } else {
                        failed = true;
                    }
                } else {
                    if (localDigestTimer) clearTimeout(localDigestTimer);
                    const delayMs = Math.max(0, fireMs - now);
                    const dayKey = dateKeyOf(delivery);
                    const wait = Math.min(delayMs, 2 ** 31 - 1);
                    localDigestTimer = setTimeout(() => {
                        localDigestTimer = null;
                        const s = getSettings();
                        if (!s.ntfyEnabled || !s.ntfyDailyDigestEnabled || !s.ntfyTopic) return;
                        void sendNtfyDigestNow(undefined, {topic: s.ntfyTopic, server: s.ntfyServer}, dayKey);
                    }, wait);
                    schedule[key] = fireSec;
                    changed = true;
                }
            }
        }
        if (changed) writeNtfySchedule(schedule);
    } catch {
        failed = true;
    } finally {
        ntfyScheduling = false;
        ntfyNextAttemptAt = Date.now() + (failed ? 5 * 60_000 : 60_000);
    }
}
