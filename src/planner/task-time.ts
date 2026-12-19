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

/** 把分钟数吸附到最近的 step（默认 15 分钟，用于日历拖拽/缩放） */
export function snapSlotMinute(mins: number, step = 15): number {
    const s = Math.max(1, Math.round(step) || 15);
    return Math.round(mins / s) * s;
}

export interface TaskDropOptions {
    dayStartMin: number;
    dayEndMin: number;
    /** 拖动开始时保留的时长；缺省从任务的 scheduledTime/endTime/estimatedMinutes 计算 */
    durationMin?: number;
    /** 指针落在时间块内部的位置偏移（分钟），保持拖动时不跳动 */
    grabOffsetMin?: number;
    step?: number;
}

/** 计算把任务拖到某分钟位置后的吸附时段（限制在日历可见时段内，保持原时长） */
export function taskDropSlot(
    t: Pick<Task, "scheduledTime" | "endTime" | "estimatedMinutes">,
    rawMinute: number,
    opts: TaskDropOptions,
): {startMin: number; endMin: number; durationMin: number} {
    const step = Math.max(1, Math.round(opts.step || 15));
    const start0 = taskSlotStart(t);
    const end0 = taskSlotEnd(t);
    const fallbackDur = t.estimatedMinutes && t.estimatedMinutes > 0 ? t.estimatedMinutes : 60;
    const wantedDur = opts.durationMin && opts.durationMin > 0
        ? opts.durationMin
        : (start0 !== null && end0 !== null && end0 > start0 ? end0 - start0 : fallbackDur);
    const dayStart = Math.min(opts.dayStartMin, opts.dayEndMin - step);
    const dayEnd = Math.max(opts.dayEndMin, dayStart + step);
    const durationMin = Math.max(step, Math.min(Math.round(wantedDur), dayEnd - dayStart));
    const adjusted = rawMinute - (opts.grabOffsetMin || 0);
    let startMin = snapSlotMinute(adjusted, step);
    const maxStart = dayEnd - durationMin;
    if (startMin < dayStart) startMin = dayStart;
    if (startMin > maxStart) startMin = maxStart;
    // 边界时段可能不与 step 对齐（dayEnd 为整点、duration 为 15 的倍数时通常对齐）
    startMin = Math.max(dayStart, Math.min(maxStart, snapSlotMinute(startMin, step)));
    return {startMin, endMin: startMin + durationMin, durationMin};
}

/** 生成拖拽改期写回任务的 patch；原先 dueTime 与 scheduledTime 相同的任务同步 dueTime */
export function buildTaskReschedulePatch(
    t: Pick<Task, "scheduledTime" | "dueTime">,
    targetDay: string,
    startMin: number,
    endMin: number,
): Partial<Task> {
    const scheduledTime = fmtHHMM(startMin);
    const patch: Partial<Task> = {
        due: targetDay,
        scheduledTime,
        endTime: fmtHHMM(endMin),
    };
    if (t.scheduledTime && t.dueTime === t.scheduledTime) patch.dueTime = scheduledTime;
    return patch;
}

/** 生成拖动时间块底边调整时长后的 patch（至少 15 分钟，estimatedMinutes 同步并限制在 720 内） */
export function buildTaskResizePatch(startMin: number, endMin: number, step = 15): Partial<Task> | null {
    const s = Math.max(1, Math.round(step) || 15);
    const start = Math.max(0, Math.round(startMin));
    let end = snapSlotMinute(endMin, s);
    if (end < start + s) end = start + s;
    if (end > 24 * 60) end = 24 * 60;
    if (end <= start) return null;
    const durationMin = end - start;
    return {
        endTime: fmtHHMM(end),
        estimatedMinutes: Math.max(5, Math.min(720, durationMin)),
    };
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
        lines.push("X-PLANNER-TASK:TRUE");
        lines.push(`X-PLANNER-STATUS:${t.status === "done" ? "done" : "todo"}`);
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
        lines.push(`X-PLANNER-COUNTDOWN:${c.kind === "since" ? "since" : "until"}`);
        if (c.repeatYearly) lines.push("RRULE:FREQ=YEARLY");
        lines.push("END:VEVENT");
    }
    lines.push("END:VCALENDAR", "");
    return lines.join("\r\n");
}

// ==== ICS 导入（参考仓库 life ical.ts / calendar importIcs 按功能并入） ====
// 宽容解析第三方 .ics：只取 VEVENT 的 UID / SUMMARY / DTSTART / DTEND /
// DESCRIPTION / RRULE / STATUS 与自定义倒数日标记；支持折行、UTC 转本地、
// 全天与定时事件；无法识别的属性直接忽略。

export interface ParsedPlannerIcsEvent {
    uid: string;
    summary: string;
    /** YYYY-MM-DD */
    date: string;
    /** HH:MM；空字符串表示全天 */
    time: string;
    /** HH:MM；空字符串表示未提供结束时间 */
    endTime: string;
    description: string;
    yearly: boolean;
    countdown: boolean;
    countdownKind: "until" | "since";
    done: boolean;
    estimatedMinutes?: number;
}

export interface ParsedPlannerIcs {
    events: ParsedPlannerIcsEvent[];
    skippedNoDate: number;
    skippedCancelled: number;
}

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

/** 展开 RFC 5545 折行：以空格/制表符开头的行接到上一行。 */
export function unfoldIcsLines(text: string): string[] {
    const raw = String(text || "").replace(/^\uFEFF/, "").split(/\r?\n/);
    const out: string[] = [];
    for (const line of raw) {
        if ((line.startsWith(" ") || line.startsWith("\t")) && out.length) {
            out[out.length - 1] += line.slice(1);
        } else {
            out.push(line);
        }
    }
    return out;
}

export function unescapeIcsText(text: string): string {
    return String(text || "")
        .replace(/\\n/gi, "\n")
        .replace(/\\,/g, ",")
        .replace(/\\;/g, ";")
        .replace(/\\\\/g, "\\");
}

function validIcsDate(y: number, m: number, d: number): boolean {
    if (y < 1900 || y > 2200 || m < 1 || m > 12 || d < 1 || d > 31) return false;
    const dt = new Date(y, m - 1, d);
    return dt.getFullYear() === y && dt.getMonth() === m - 1 && dt.getDate() === d;
}

/** DTSTART/DTEND 值 → { date, time }；支持 20261204 / 20261204T090000 / 带 Z 的 UTC（转本地）。 */
export function parseIcsDateValue(raw: string): { date: string; time: string } | null {
    const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?)?(Z)?$/.exec(String(raw || "").trim());
    if (!m) return null;
    const y = Number(m[1]);
    const mo = Number(m[2]);
    const d = Number(m[3]);
    if (!validIcsDate(y, mo, d)) return null;
    if (!m[4]) return {date: `${m[1]}-${m[2]}-${m[3]}`, time: ""};
    const hh = Number(m[4]);
    const mm = Number(m[5]);
    if (hh > 23 || mm > 59) return null;
    if (m[7] === "Z") {
        const dt = new Date(Date.UTC(y, mo - 1, d, hh, mm));
        return {
            date: `${dt.getFullYear()}-${pad2(dt.getMonth() + 1)}-${pad2(dt.getDate())}`,
            time: `${pad2(dt.getHours())}:${pad2(dt.getMinutes())}`,
        };
    }
    return {date: `${m[1]}-${m[2]}-${m[3]}`, time: `${pad2(hh)}:${pad2(mm)}`};
}

interface IcsRawEvent {
    uid: string;
    summary: string;
    start?: {date: string; time: string};
    end?: {date: string; time: string};
    description: string;
    yearly: boolean;
    plannerCountdown: string;
    lifeDday: boolean;
    plannerStatus: string;
    status: string;
}

/** 解析 .ics 文本中的 VEVENT（不处理 VTODO/VALARM）。 */
export function parsePlannerIcs(text: string): ParsedPlannerIcs {
    const lines = unfoldIcsLines(text);
    const raws: IcsRawEvent[] = [];
    let current: IcsRawEvent | null = null;
    for (const line of lines) {
        const trimmed = line.trim();
        if (/^BEGIN:VEVENT$/i.test(trimmed)) {
            current = {
                uid: "",
                summary: "",
                description: "",
                yearly: false,
                plannerCountdown: "",
                lifeDday: false,
                plannerStatus: "",
                status: "",
            };
            continue;
        }
        if (/^END:VEVENT$/i.test(trimmed)) {
            if (current) raws.push(current);
            current = null;
            continue;
        }
        if (!current) continue;
        const idx = line.indexOf(":");
        if (idx < 0) continue;
        const rawName = line.slice(0, idx);
        const name = rawName.split(";")[0].toUpperCase();
        const value = line.slice(idx + 1);
        if (name === "UID") current.uid = value.trim();
        else if (name === "SUMMARY") current.summary = unescapeIcsText(value);
        else if (name === "DESCRIPTION") current.description = unescapeIcsText(value);
        else if (name === "DTSTART") {
            const parsed = parseIcsDateValue(value);
            if (parsed) current.start = parsed;
        } else if (name === "DTEND") {
            const parsed = parseIcsDateValue(value);
            if (parsed) current.end = parsed;
        } else if (name === "RRULE") {
            if (/FREQ=YEARLY/i.test(value)) current.yearly = true;
        } else if (name === "X-PLANNER-COUNTDOWN") current.plannerCountdown = value.trim().toLowerCase();
        else if (name === "X-PLANNER-STATUS") current.plannerStatus = value.trim().toLowerCase();
        else if (name === "X-LIFE-DDAY" && /TRUE/i.test(value)) current.lifeDday = true;
        else if (name === "STATUS") current.status = value.trim().toUpperCase();
    }

    const events: ParsedPlannerIcsEvent[] = [];
    let skippedNoDate = 0;
    let skippedCancelled = 0;
    for (let i = 0; i < raws.length; i++) {
        const r = raws[i];
        if (r.status === "CANCELLED") {
            skippedCancelled++;
            continue;
        }
        if (!r.start?.date) {
            skippedNoDate++;
            continue;
        }
        let summary = (r.summary || "").trim();
        let countdown = r.lifeDday || !!r.plannerCountdown || /^countdown-/i.test(r.uid);
        let countdownKind: "until" | "since" = r.plannerCountdown === "since" ? "since" : "until";
        const untilPrefix = /^倒数日\s*·\s*/;
        const sincePrefix = /^纪念日\s*·\s*/;
        if (untilPrefix.test(summary)) {
            countdown = true;
            countdownKind = "until";
            summary = summary.replace(untilPrefix, "");
        } else if (sincePrefix.test(summary)) {
            countdown = true;
            countdownKind = "since";
            summary = summary.replace(sincePrefix, "");
        }
        if (!summary) summary = "（无标题）";
        const time = r.start.time || "";
        let endTime = "";
        let estimatedMinutes: number | undefined;
        if (time && r.end?.time && r.end.date === r.start.date) {
            endTime = r.end.time;
            if (endTime <= time) endTime = "";
        }
        if (time && endTime) {
            const [sh, sm] = time.split(":").map(Number);
            const [eh, em] = endTime.split(":").map(Number);
            const mins = (eh * 60 + em) - (sh * 60 + sm);
            if (mins > 0) estimatedMinutes = Math.min(24 * 60, mins);
        }
        const done = r.plannerStatus === "done" || r.status === "COMPLETED";
        // 倒数日即便带时间也不占用日程时段；title/date 足够表达
        events.push({
            uid: r.uid || `imported-${i}`,
            summary,
            date: r.start.date,
            time: countdown ? "" : time,
            endTime: countdown ? "" : endTime,
            description: r.description || "",
            yearly: r.yearly,
            countdown,
            countdownKind,
            done,
            estimatedMinutes,
        });
    }
    events.sort((a, b) => a.date.localeCompare(b.date) || a.time.localeCompare(b.time) || a.summary.localeCompare(b.summary));
    return {events, skippedNoDate, skippedCancelled};
}