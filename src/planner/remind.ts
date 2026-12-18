// 任务/习惯提醒调度:到点发系统通知(Electron 渲染进程的 Web Notification API)。
//
// 触发规则:
//  - 任务:设了 due 只在截止当天到点提醒;没设 due 则每天到点提醒,直到完成/删除。
//    完成的任务不提醒(openTasks)。
//  - 习惯:当天被排程(isHabitScheduled)且当天计数未达标时,到点提醒。
// 去重:每个 remindKey(实体+日期)一天只发一次,状态记在 planner.json 的 notified
// 段 —— 重启后也不会对同一天的同一实体重发。
import {getCheckin, getCountdowns, getData, getHabits, getSettings, markNotified, maybeCarryOverOverdue, openTasks, recordNotificationHistory} from "./store";
import {isHabitScheduled} from "./stats";
import {diffDays, todayKey} from "./dates";
import {isTaskSlotOverdue, parseHHMM} from "./task-time";
import {openPlannerTab} from "./tab";

/** 轮询间隔:分钟级提醒精度下 30s 足够,且几乎无开销 */
const CHECK_INTERVAL = 30 * 1000;

let tickerId: ReturnType<typeof setInterval> | null = null;
let hostRef: any = null;

export function initReminders(host: any): void {
    hostRef = host;
    if (!tickerId) {
        tickerId = setInterval(tick, CHECK_INTERVAL);
    }
}

export function disposeReminders(): void {
    if (tickerId) {
        clearInterval(tickerId);
        tickerId = null;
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
        if (hostRef) maybeCarryOverOverdue(hostRef);
        const settings = getSettings();
        if (!settings.remindersEnabled) return;
        const day = todayKey();
        const hm = nowHM();
        const now = Date.now();
        const activeTimer = getData().activeTaskTimer;
        for (const t of openTasks()) {
            if (t.remindAt && hm >= t.remindAt) {
                // 设了截止日 → 只在截止当天提醒;没设 → 每天提醒直到完成
                if (!t.due || t.due === day) {
                    fireOnce(`task:${t.id}:${t.due ?? day}`, "任务提醒", `⏰ ${t.title}${t.due ? "(今天截止)" : ""}`);
                }
            }

            // Operon 提醒偏移：提前 remindBefore 分钟，相对 due (+dueTime，缺省 09:00) 触发一次
            if (t.remindBefore && t.remindBefore > 0 && t.due) {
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
            if (lead > 0 && t.due && t.scheduledTime) {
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
        }

        for (const h of getHabits()) {
            if (h.archived || h.kind === "quit" || !h.remindAt || hm < h.remindAt) continue;
            if (!isHabitScheduled(h, day)) continue;
            if ((getCheckin(h.id, day)?.count ?? 0) >= h.target) continue;
            fireOnce(`habit:${h.id}:${day}`, "习惯提醒", `${h.icon || "⭐"} ${h.name} 今天还没完成`);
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
