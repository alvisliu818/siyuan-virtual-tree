// Momentum readable notes（readablenotes.ts）与月度 Hub（syncMonthHub）按功能并入规划器。
// 纯函数负责生成可读、跨平台安全的文件名和月度 Hub Markdown；导出时写入思源
// 「可读笔记/<Module>/...」文档树，重复运行按 hpath 覆盖更新同名文档。
import {createDocWithMd, lsNotebooks, postJSON, querySQL} from "../api/file";
import {getFinance, getFitness, getNutrition} from "./store";
import type {FinanceData, FinanceKind, FitnessData, NutritionData} from "./types";
import {financeCurrencySymbol} from "./finance-format";

/** Characters that are illegal in Obsidian/OS filenames (mirrors safeName's set). */
export const INVALID_FILENAME_CHARS = /[\\/:*?"<>|#^[\]]/g;

const MONTH_NAMES = [
    "January", "February", "March", "April", "May", "June",
    "July", "August", "September", "October", "November", "December",
];

/** Sanitize one path segment for use in a readable filename. */
export function sanitizeSegment(raw: string): string {
    return (raw ?? "")
        .replace(INVALID_FILENAME_CHARS, " ")
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "")
        .trim();
}

/** Format money for a filename: point decimal separator, exactly 2 decimals, no grouping. */
export function formatAmount(n: number): string {
    const safe = Number.isFinite(n) ? Math.abs(n) : 0;
    return safe.toFixed(2);
}

/** "2026-06" from a YYYY-MM-DD date. */
export function monthKeyOf(date: string): string {
    return (date ?? "").slice(0, 7);
}

/** English month name for a "YYYY-MM" key: "2026-06" -> "June". */
export function monthName(monthKey: string): string {
    const m = Number((monthKey ?? "").slice(5, 7));
    return MONTH_NAMES[m - 1] ?? "";
}

/** Module-prefixed hub basename: "<Module> <YYYY-MM MonthName>". */
export function monthHubTitle(module: string, monthKey: string): string {
    return `${module} ${monthKey} ${monthName(monthKey)}`;
}

/** Readable transaction title: <category>-<note>-<amount>-<YYYY-MM-DD>. */
export function financeTxTitle(tx: {
    category: string; note?: string; amount: number; date: string;
}): string {
    const category = sanitizeSegment(tx.category) || "Other";
    const note = sanitizeSegment(tx.note ?? "");
    const amount = formatAmount(tx.amount);
    const date = (tx.date ?? "").slice(0, 10);
    const segments = note ? [category, note, amount, date] : [category, amount, date];
    return segments.join("-");
}

/** Readable meal-log title: <Meal>-<kcal>cal-<YYYY-MM-DD>. */
export function mealLogTitle(log: {
    mealName: string; kcal: number; date: string;
}): string {
    const meal = sanitizeSegment(log.mealName) || "Meal";
    const kcal = Number.isFinite(log.kcal) ? Math.max(0, Math.round(log.kcal)) : 0;
    const date = (log.date ?? "").slice(0, 10);
    return `${meal}-${kcal}cal-${date}`;
}

/** Readable workout title: <Split>-<duration>min-<YYYY-MM-DD>. */
export function workoutTitle(w: {
    splitName: string; minutes: number; date: string;
}): string {
    const split = sanitizeSegment(w.splitName) || "Workout";
    const minutes = Number.isFinite(w.minutes) ? Math.max(0, Math.round(w.minutes)) : 0;
    const date = (w.date ?? "").slice(0, 10);
    return `${split}-${minutes}min-${date}`;
}

/** Ensure a note body links its month hub while preserving every existing line. */
export function mergeBody(body: string, hubLink: string): string {
    const link = (hubLink ?? "").trim();
    const src = body ?? "";
    if (!link) return src;
    const lines = src.split("\n");
    if (lines.some((l) => l.trim() === link)) return src;
    const kept = [...lines];
    if (kept.length && kept[kept.length - 1].trim() !== "") kept.push("");
    kept.push(link);
    return kept.join("\n");
}

export type ReadableModule = "Finance" | "Nutrition" | "Fitness";
export type ReadableFolder = "Transactions" | "Logs" | "Workouts";

export interface ReadableNote {
    module: ReadableModule;
    folder: ReadableFolder;
    monthKey: string;
    date: string;
    title: string;
    body: string;
}

export interface ReadableMonthHub {
    module: ReadableModule;
    monthKey: string;
    title: string;
    body: string;
}

export interface ReadableNotesPlan {
    notes: ReadableNote[];
    hubs: ReadableMonthHub[];
}

interface DraftNote extends ReadableNote {
    baseTitle: string;
    finance?: {kind: FinanceKind; amount: number};
    nutrition?: {totalCal: number; totalProtein: number; totalCarbs: number};
    fitness?: {splitId: string; splitName: string; duration: number; distance: number};
}

function assignUniqueTitles(raw: DraftNote[]): DraftNote[] {
    const sorted = [...raw].sort((a, b) =>
        a.date.localeCompare(b.date) || a.baseTitle.localeCompare(b.baseTitle));
    const used = new Set<string>();
    return sorted.map((item) => {
        let title = item.baseTitle;
        if (used.has(title)) {
            let n = 2;
            while (used.has(`${item.baseTitle} ${n}`)) n++;
            title = `${item.baseTitle} ${n}`;
        }
        used.add(title);
        return {...item, title};
    });
}

function financeHubBody(notes: DraftNote[], monthKey: string): string {
    const items = notes.filter((n) => n.module === "Finance" && n.monthKey === monthKey);
    const money = (n: number) =>
        `${financeCurrencySymbol()}${(Math.round(n * 100) / 100).toLocaleString("zh-CN", {minimumFractionDigits: 2, maximumFractionDigits: 2})}`;
    const income = items.reduce((s, n) => s + (n.finance?.kind === "income" ? n.finance.amount : 0), 0);
    const expense = items.reduce((s, n) => s + (n.finance?.kind === "expense" ? n.finance.amount : 0), 0);
    const year = monthKey.slice(0, 4);
    const sorted = [...items].sort((a, b) =>
        a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
    let body = `# ${monthName(monthKey)} ${year}\n\n`;
    body += `**Income:** ${money(income)}\n`;
    body += `**Expenses:** ${money(expense)}\n`;
    body += `**Balance:** ${money(income - expense)}\n\n`;
    body += `## Transactions\n\n`;
    for (const n of sorted) {
        const sign = n.finance?.kind === "income" ? "+" : "-";
        body += `- [[${n.title}]] — ${sign}${money(n.finance?.amount || 0)}\n`;
    }
    return body;
}

function nutritionHubBody(notes: DraftNote[], monthKey: string): string {
    const items = notes.filter((n) => n.module === "Nutrition" && n.monthKey === monthKey);
    const sorted = [...items].sort((a, b) =>
        a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
    const totalCal = sorted.reduce((s, n) => s + (n.nutrition?.totalCal || 0), 0);
    const totalProtein = sorted.reduce((s, n) => s + (n.nutrition?.totalProtein || 0), 0);
    const totalCarbs = sorted.reduce((s, n) => s + (n.nutrition?.totalCarbs || 0), 0);
    const daysLogged = new Set(sorted.map((n) => n.date)).size;
    const avgPerDay = daysLogged ? totalCal / daysLogged : 0;
    const int = (n: number) => Math.round(n).toString();
    const grams = (n: number) => `${(Math.round(n * 10) / 10).toFixed(1)}g`;
    const year = monthKey.slice(0, 4);
    let body = `# Nutrition — ${monthName(monthKey)} ${year}\n\n`;
    body += `**Total calories:** ${int(totalCal)} cal\n`;
    body += `**Avg per day:** ${int(avgPerDay)} cal\n`;
    body += `**Days logged:** ${daysLogged}\n`;
    body += `**Total protein:** ${grams(totalProtein)}\n`;
    body += `**Total carbs:** ${grams(totalCarbs)}\n\n`;
    body += `## Logs\n\n`;
    for (const n of sorted) body += `- [[${n.title}]]\n`;
    return body;
}

function fitnessHubBody(notes: DraftNote[], monthKey: string): string {
    const items = notes.filter((n) => n.module === "Fitness" && n.monthKey === monthKey);
    const sorted = [...items].sort((a, b) =>
        a.date.localeCompare(b.date) || a.title.localeCompare(b.title));
    const workoutCount = sorted.length;
    const totalMinutes = sorted.reduce((s, n) => s + (n.fitness?.duration || 0), 0);
    const totalDistance = sorted.reduce((s, n) => s + (n.fitness?.distance || 0), 0);
    const bySplit = new Map<string, {name: string; count: number; minutes: number}>();
    for (const n of sorted) {
        const splitId = n.fitness?.splitId || "";
        const name = n.fitness?.splitName || splitId;
        const agg = bySplit.get(splitId) || {name, count: 0, minutes: 0};
        agg.count += 1;
        agg.minutes += n.fitness?.duration || 0;
        bySplit.set(splitId, agg);
    }
    const splitRows = [...bySplit.entries()]
        .map(([splitId, agg]) => ({splitId, ...agg}))
        .sort((a, b) => a.name.localeCompare(b.name) || a.splitId.localeCompare(b.splitId));
    const int = (n: number) => Math.round(n).toString();
    const year = monthKey.slice(0, 4);
    let body = `# Fitness — ${monthName(monthKey)} ${year}\n\n`;
    body += `**Workouts:** ${workoutCount}\n`;
    body += `**Total minutes:** ${int(totalMinutes)} min\n`;
    if (totalDistance > 0) body += `**Total distance:** ${totalDistance.toFixed(2)} km\n`;
    body += `\n## By split\n\n`;
    for (const r of splitRows) {
        body += `- ${r.name}: ${r.count} workout${r.count === 1 ? "" : "s"}, ${int(r.minutes)} min\n`;
    }
    body += `\n## Sessions\n\n`;
    for (const n of sorted) body += `- [[${n.title}]]\n`;
    return body;
}

/** Build all readable notes and monthly hubs from the planner's structured data. */
export function buildReadableNotesPlan(
    finance: FinanceData = getFinance(),
    nutrition: NutritionData = getNutrition(),
    fitness: FitnessData = getFitness(),
): ReadableNotesPlan {
    const raw: DraftNote[] = [];

    for (const e of finance.entries || []) {
        const date = String(e.date || "").slice(0, 10);
        if (!date) continue;
        const category = (e.category || "").trim() || (e.kind === "income" ? "Income" : "Other");
        const monthKey = monthKeyOf(date);
        const baseTitle = financeTxTitle({category, note: e.note, amount: e.amount, date});
        const sign = e.kind === "income" ? "+" : "-";
        const baseBody = `# ${category} ${sign}${formatAmount(e.amount)}\n\n${e.note || ""}\n`;
        raw.push({
            module: "Finance",
            folder: "Transactions",
            monthKey,
            date,
            baseTitle,
            title: baseTitle,
            body: mergeBody(baseBody, `[[${monthHubTitle("Finance", monthKey)}]]`),
            finance: {kind: e.kind, amount: Number(e.amount) || 0},
        });
    }

    for (const log of nutrition.logs || []) {
        const date = String(log.date || "").slice(0, 10);
        if (!date) continue;
        const mealName = nutrition.plans.find((p) => p.id === log.mealId)?.name || log.mealId || "Meal";
        const totalCal = log.items.reduce((s, it) => s + (Number(it.cal) || 0), 0);
        const totalProtein = log.items.reduce((s, it) => s + (Number(it.protein) || 0), 0);
        const totalCarbs = log.items.reduce((s, it) => s + (Number(it.carbs) || 0), 0);
        const monthKey = monthKeyOf(date);
        const baseTitle = mealLogTitle({mealName, kcal: totalCal, date});
        let baseBody = `# ${mealName} - ${date}\n\n`;
        for (const it of log.items) {
            baseBody += `- ${it.name}: ${it.qty}g (${Number(it.cal) || 0} kcal)\n`;
        }
        baseBody += `\nTotal: ${Math.round(totalCal)} cal\n`;
        raw.push({
            module: "Nutrition",
            folder: "Logs",
            monthKey,
            date,
            baseTitle,
            title: baseTitle,
            body: mergeBody(baseBody, `[[${monthHubTitle("Nutrition", monthKey)}]]`),
            nutrition: {totalCal, totalProtein, totalCarbs},
        });
    }

    for (const w of fitness.workouts || []) {
        const date = String(w.date || "").slice(0, 10);
        if (!date) continue;
        const splitName = fitness.splits.find((s) => s.id === w.split)?.name || w.split || "Workout";
        const monthKey = monthKeyOf(date);
        const baseTitle = workoutTitle({splitName, minutes: w.duration, date});
        let distance = 0;
        let baseBody = `# ${splitName} - ${date}\n\n`;
        for (const ex of w.exercises || []) {
            let detail = "";
            if (ex.kind === "cardio") {
                distance += Number(ex.distance) || 0;
                detail = [
                    ex.distance ? `${ex.distance} km` : "",
                    ex.duration ? `${ex.duration} min` : "",
                ].filter(Boolean).join(" / ");
            } else {
                detail = [
                    ex.sets || "",
                    ex.weight ? `${ex.weight} kg` : "",
                ].filter(Boolean).join(" @ ");
            }
            const feel = ex.feel ? ` · ${ex.feel}` : "";
            baseBody += `- ${ex.exercise}${detail ? `: ${detail}` : ""}${feel}\n`;
        }
        if (w.note) baseBody += `\n${w.note}\n`;
        baseBody += `\nTotal: ${Math.round(Number(w.duration) || 0)} min\n`;
        raw.push({
            module: "Fitness",
            folder: "Workouts",
            monthKey,
            date,
            baseTitle,
            title: baseTitle,
            body: mergeBody(baseBody, `[[${monthHubTitle("Fitness", monthKey)}]]`),
            fitness: {
                splitId: w.split || "",
                splitName,
                duration: Number(w.duration) || 0,
                distance,
            },
        });
    }

    const drafts = assignUniqueTitles(raw);
    const notes: ReadableNote[] = drafts.map((d) => ({
        module: d.module,
        folder: d.folder,
        monthKey: d.monthKey,
        date: d.date,
        title: d.title,
        body: d.body,
    }));

    const hubs: ReadableMonthHub[] = [];
    const modules: Array<{module: ReadableModule; make: (items: DraftNote[], monthKey: string) => string}> = [
        {module: "Finance", make: financeHubBody},
        {module: "Nutrition", make: nutritionHubBody},
        {module: "Fitness", make: fitnessHubBody},
    ];
    for (const {module, make} of modules) {
        const months = [...new Set(drafts.filter((n) => n.module === module).map((n) => n.monthKey))]
            .filter(Boolean)
            .sort();
        for (const monthKey of months) {
            hubs.push({
                module,
                monthKey,
                title: monthHubTitle(module, monthKey),
                body: make(drafts, monthKey),
            });
        }
    }

    return {notes, hubs};
}

export interface ReadableExportResult {
    notebookId: string;
    notebookName: string;
    notes: number;
    hubs: number;
    created: number;
    updated: number;
    firstHubId: string;
}

async function upsertDoc(notebookId: string, hpath: string, markdown: string): Promise<{id: string; created: boolean}> {
    const safePath = hpath.replace(/'/g, "''");
    let docId = "";
    try {
        const rows = await querySQL(
            `select id from blocks where type='d' and box='${notebookId}' and hpath='${safePath}' limit 1`,
        );
        docId = rows?.[0]?.id || "";
    } catch {
        docId = "";
    }
    if (docId) {
        await postJSON("/api/block/updateBlock", {id: docId, dataType: "markdown", data: markdown});
        return {id: docId, created: false};
    }
    const id = await createDocWithMd(notebookId, hpath, markdown);
    return {id, created: true};
}

/** Export the readable notes and monthly hubs into SiYuan docs under /可读笔记. */
export async function exportReadableNotesToSiYuan(): Promise<ReadableExportResult> {
    const plan = buildReadableNotesPlan();
    if (!plan.notes.length && !plan.hubs.length) {
        throw new Error("还没有财务 / 营养 / 健身记录可导出");
    }
    const notebooks = await lsNotebooks();
    const notebook = (notebooks || []).find((n) => n && !n.closed) || (notebooks || [])[0];
    if (!notebook) throw new Error("没有可用笔记本，无法导出可读笔记");
    let created = 0;
    let updated = 0;
    let firstHubId = "";
    for (const hub of plan.hubs) {
        const hpath = `/可读笔记/${hub.module}/Months/${hub.title}`;
        const res = await upsertDoc(notebook.id, hpath, hub.body);
        if (res.created) created++;
        else updated++;
        if (!firstHubId) firstHubId = res.id;
    }
    for (const note of plan.notes) {
        const hpath = `/可读笔记/${note.module}/${note.folder}/${note.title}`;
        const res = await upsertDoc(notebook.id, hpath, note.body);
        if (res.created) created++;
        else updated++;
    }
    return {
        notebookId: notebook.id,
        notebookName: notebook.name || "",
        notes: plan.notes.length,
        hubs: plan.hubs.length,
        created,
        updated,
        firstHubId,
    };
}

export function formatReadableNotesSummary(res: ReadableExportResult): string {
    return `可读笔记已同步：${res.notes} 条记录、${res.hubs} 个月度 Hub（新建 ${res.created}、更新 ${res.updated}）`;
}