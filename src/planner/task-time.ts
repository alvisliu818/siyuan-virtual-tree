// 任务时间管理纯函数：时段解析、空闲时段查找、超时判断、ICS 导出。
import {Countdown, Task} from "./types";

export function parseHHMM(t?: string | null): number | null {
    if (!t) return null;
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(t).trim());
    if (!m) return null;
    const h = Number(m[1]);
    const min = Number(m[2]);
    if (h > 23 || min > 59) return null;
    return h * 60 + min;
}

export function fmtHHMM(mins: number): string {
    const norm = ((Math.round(mins) % 1440) + 1440) % 1440;
    const h = Math.floor(norm / 60);
    const m = norm % 60;
    return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

export function taskSlotStart(t: Pick<Task, "scheduledTime">): number | null {
    return parseHHMM(t.scheduledTime);
}

/** 任务计划时段结束（分钟，可能超过 1440 表示跨天） */
export function taskSlotEnd(t: Pick<Task, "scheduledTime" | "endTime" | "estimatedMinutes">, defaultSlot = 60): number | null {
    const start = parseHHMM(t.scheduledTime);
    if (start === null) return null;
    const end = parseHHMM(t.endTime);
    if (end !== null) return end > start ? end : end + 1440;
    const dur = t.estimatedMinutes && t.estimatedMinutes > 0 ? t.estimatedMinutes : defaultSlot;
    return start + dur;
}

export interface BusySlot {
    scheduledTime?: string;
    endTime?: string;
    estimatedMinutes?: number;
}

export function slotOverlaps(busy: BusySlot[], scheduledTime: string, endTime?: string | null, durationMin = 60): boolean {
    const start = parseHHMM(scheduledTime);
    if (start === null) return true;
    const dur = Math.max(15, durationMin || 60);
    const endParam = parseHHMM(endTime);
    const end = endParam !== null ? endParam : start + dur;
    for (const t of busy) {
        const s = parseHHMM(t.scheduledTime);
        if (s === null) continue;
        const e = parseHHMM(t.endTime);
        const te = e !== null && e > s ? e : s + (t.estimatedMinutes && t.estimatedMinutes > 0 ? t.estimatedMinutes : 60);
        if (start < te && s < end) return true;
    }
    return false;
}

/** 在 busy 时段之间找第一个空闲窗口（默认 09:00–21:00） */
export function findFreeSlot(
    busy: BusySlot[],
    durationMin = 60,
    dayStart = 9 * 60,
    dayEnd = 21 * 60,
): {scheduledTime: string; endTime: string} | null {
    const dur = Math.max(15, Math.min(8 * 60, Math.round(durationMin) || 60));
    const blocks: Array<[number, number]> = [];
    for (const t of busy) {
        const s = parseHHMM(t.scheduledTime);
        if (s === null) continue;
        const e = parseHHMM(t.endTime);
        const te = e !== null ? (e > s ? e : e + 1440) : s + (t.estimatedMinutes && t.estimatedMinutes > 0 ? t.estimatedMinutes : 60);
        blocks.push([s, Math.max(te, s + 15)]);
    }
    blocks.sort((a, b) => a[0] - b[0]);
    let cursor = dayStart;
    for (const [s, e] of blocks) {
        if (s - cursor >= dur) break;
        if (e > cursor) cursor = e;
    }
    const snapped = Math.ceil(cursor / 30) * 30;
    const start = Math.max(snapped, dayStart);
    if (start + dur > dayEnd) return null;
    return {scheduledTime: fmtHHMM(start), endTime: fmtHHMM(start + dur)};
}

/** 计划时段已结束且任务仍未完成（进行中不算超时） */
export function isTaskSlotOverdue(t: Task, nowMs: number = Date.now()): boolean {
    if (t.status === "done") return false;
    if (!t.due) return false;
    const endMin = taskSlotEnd(t);
    let endMs: number;
    if (endMin === null) {
        // 无计划时间：当天 23:59 之后算超时
        endMs = new Date(`${t.due}T23:59:00`).getTime() + 60_000;
    } else {
        const d = new Date(`${t.due}T00:00:00`);
        d.setMinutes(endMin);
        endMs = d.getTime();
    }
    return Number.isFinite(endMs) && nowMs > endMs && t.status !== "doing";
}

export function fmtDuration(sec: number): string {
    const s = Math.max(0, Math.round(sec));
    if (s < 60) return `${s}秒`;
    const min = Math.floor(s / 60);
    if (min < 60) return `${min}分`;
    const h = Math.floor(min / 60);
    const m = min % 60;
    return m ? `${h}小时${m}分` : `${h}小时`;
}

function icsEscape(text: string): string {
    return String(text || "")
        .replace(/\\/g, "\\\\")
        .replace(/;/g, "\\;")
        .replace(/,/g, "\\,")
        .replace(/\n/g, "\\n");
}

function icsStamp(d: Date): string {
    const p = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}T${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function icsDate(key: string): string {
    return key.replace(/-/g, "");
}

/** 将任务（含计划时段/截止日）与倒数日导出为 RFC 5545 .ics */
export function buildPlannerIcs(tasks: Task[], countdowns: Countdown[]): string {
    const now = icsStamp(new Date());
    const lines: string[] = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//siyuan-virtual-tree//Planner//CN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
        "X-WR-CALNAME:习惯与目标",
    ];
    for (const t of tasks) {
        if (!t.due) continue;
        lines.push("BEGIN:VEVENT");
        lines.push(`UID:task-${icsEscape(t.id)}@siyuan-virtual-tree`);
        lines.push(`DTSTAMP:${now}`);
        lines.push(`LAST-MODIFIED:${now}`);
        const startMin = parseHHMM(t.scheduledTime) ?? parseHHMM(t.dueTime);
        const endMin = taskSlotEnd(t);
        if (startMin !== null && endMin !== null) {
            const d = new Date(`${t.due}T00:00:00`);
            d.setMinutes(startMin);
            const e = new Date(`${t.due}T00:00:00`);
            e.setMinutes(endMin);
            lines.push(`DTSTART:${icsStamp(d)}`);
            lines.push(`DTEND:${icsStamp(e)}`);
        } else {
            const d = new Date(`${t.due}T00:00:00`);
            const next = new Date(d.getTime() + 24 * 3600 * 1000);
            lines.push(`DTSTART;VALUE=DATE:${icsDate(t.due)}`);
            lines.push(`DTEND;VALUE=DATE:${icsDate(`${next.getFullYear()}-${String(next.getMonth() + 1).padStart(2, "0")}-${String(next.getDate()).padStart(2, "0")}`)}`);
        }
        lines.push(`SUMMARY:${icsEscape(t.title)}`);
        if (t.note) lines.push(`DESCRIPTION:${icsEscape(t.note)}`);
        if (t.projectId) lines.push(`CATEGORIES:${icsEscape(t.projectId)}`);
        lines.push(`STATUS:${t.status === "done" ? "CONFIRMED" : "TENTATIVE"}`);
        lines.push("END:VEVENT");
    }
    for (const c of countdowns) {
        lines.push("BEGIN:VEVENT");
        lines.push(`UID:countdown-${icsEscape(c.id)}@siyuan-virtual-tree`);
        lines.push(`DTSTAMP:${now}`);
        lines.push(`LAST-MODIFIED:${now}`);
        lines.push(`DTSTART;VALUE=DATE:${icsDate(c.date)}`);
        const d = new Date(`${c.date}T00:00:00`);
        d.setDate(d.getDate() + 1);
        lines.push(`DTEND;VALUE=DATE:${icsDate(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`)}`);
        lines.push(`SUMMARY:${icsEscape(`${c.kind === "until" ? "倒数日" : "纪念日"} · ${c.title}`)}`);
        if (c.note) lines.push(`DESCRIPTION:${icsEscape(c.note)}`);
        lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR", "");
    return lines.join("\r\n");
}