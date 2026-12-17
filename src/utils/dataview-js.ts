// DataviewJS 轻量运行时：把属性扫描结果包装成 dv API（pages/table/list/taskList/...），
// 用 AsyncFunction 执行用户脚本并渲染结果。脚本仅在本机运行，不发送到网络。
import {readTextFile} from "../api/file";
import {basename, dirname, normalizePath} from "./path";
import type {PropertyNote, PropertyTask} from "./property-parse";
import type {PropertyScanResult} from "./property-browser";
import {runPropertyQuery} from "./property-query";
import {buildLinkResolver, type LinkResolver} from "./note-links";
import {evalExpression, type ExprValue} from "./query-expr";

export interface DataviewJsOptions {
    currentPath?: string;
    timeoutMs?: number;
}

export interface DataviewJsResult {
    html: string;
    logs: string[];
}

function esc(s: unknown): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;")
        .replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function escAttr(s: unknown): string {
    return esc(s).replace(/'/g, "&#39;");
}

// Dataview 的笔记路径相对 vault 根；本插件的 vault 根是思源工作空间 /data。
// 内核绝对路径（/data、/conf…）与系统绝对路径保持原样。
function resolveIoPath(path: string): string {
    const s = String(path || "").replace(/\\/g, "/").trim();
    if (!s) return "";
    if (s.startsWith("/") || /^[A-Za-z]:\//.test(s) || s.startsWith("//")) return s;
    return `/data/${s.replace(/^\.\/+/, "")}`;
}

function parseCsvText(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let cell = "";
    let quoted = false;
    const src = String(text || "").replace(/^\uFEFF/, "");
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quoted) {
            if (ch === "\"") {
                if (src[i + 1] === "\"") {
                    cell += "\"";
                    i++;
                } else {
                    quoted = false;
                }
            } else {
                cell += ch;
            }
            continue;
        }
        if (ch === "\"") {
            quoted = true;
        } else if (ch === ",") {
            row.push(cell);
            cell = "";
        } else if (ch === "\n" || ch === "\r") {
            if (ch === "\r" && src[i + 1] === "\n") i++;
            row.push(cell);
            cell = "";
            if (row.some(v => v !== "")) rows.push(row);
            row = [];
        } else {
            cell += ch;
        }
    }
    if (cell !== "" || row.length) {
        row.push(cell);
        if (row.some(v => v !== "")) rows.push(row);
    }
    return rows;
}

function compareVals(a: any, b: any): number {
    if (a == null && b == null) return 0;
    if (a == null) return -1;
    if (b == null) return 1;
    if (typeof a === "number" && typeof b === "number") return a - b;
    const na = Number(a);
    const nb = Number(b);
    if (!Number.isNaN(na) && !Number.isNaN(nb) && String(a).trim() !== "" && String(b).trim() !== "") return na - nb;
    return String(a).localeCompare(String(b), "zh-CN");
}

function getPathValue(obj: any, path: string): any {
    if (obj == null) return undefined;
    if (path in obj) return obj[path];
    let cur = obj;
    for (const part of path.split(".")) {
        if (cur == null) return undefined;
        cur = cur[part];
    }
    return cur;
}

function toList(v: any): any[] {
    if (Array.isArray(v)) return v;
    if (v && typeof v === "object" && typeof v[Symbol.iterator] === "function") return Array.from(v as Iterable<any>);
    if (v == null) return [];
    return [v];
}

class DvArray<T = any> {
    private items: T[];
    [index: number]: T;

    constructor(items: T[] = []) {
        this.items = Array.isArray(items) ? items.slice() : [];
        return new Proxy(this, {
            get: (target, prop, receiver) => {
                if (typeof prop === "string" && /^\d+$/.test(prop)) return target.items[Number(prop)];
                return Reflect.get(target, prop, receiver);
            },
        });
    }

    static from<S>(arr: Iterable<S> | ArrayLike<S> | any): DvArray<S> {
        if (arr == null) return new DvArray<S>([]);
        try {
            return new DvArray<S>(Array.from(arr as any));
        } catch {
            return new DvArray<S>([arr as S]);
        }
    }

    get length(): number {
        return this.items.length;
    }

    [Symbol.iterator](): Iterator<T> {
        return this.items[Symbol.iterator]();
    }

    push(...items: T[]): number {
        return this.items.push(...items);
    }

    forEach(fn: (item: T, index: number) => void): void {
        this.items.forEach((item, i) => fn(item, i));
    }

    slice(start?: number, end?: number): DvArray<T> {
        return new DvArray<T>(this.items.slice(start, end));
    }

    where(fn: (item: T, index: number) => any): DvArray<T> {
        return new DvArray<T>(this.items.filter((item, i) => !!fn(item, i)));
    }

    filter(fn: (item: T, index: number) => any): DvArray<T> {
        return new DvArray<T>(this.items.filter((item, i) => !!fn(item, i)));
    }

    map<R>(fn: (item: T, index: number) => R): DvArray<R> {
        return new DvArray<R>(this.items.map((item, i) => fn(item, i)));
    }

    flatMap<R>(fn: (item: T, index: number) => R | R[]): DvArray<R> {
        const out: R[] = [];
        this.items.forEach((item, i) => {
            const value = fn(item, i);
            if (Array.isArray(value)) out.push(...value);
            else out.push(value);
        });
        return new DvArray<R>(out);
    }

    find(fn: (item: T, index: number) => any): T | undefined {
        return this.items.find((item, i) => !!fn(item, i));
    }

    findIndex(fn: (item: T, index: number) => any): number {
        return this.items.findIndex((item, i) => !!fn(item, i));
    }

    some(fn: (item: T, index: number) => any): boolean {
        return this.items.some((item, i) => !!fn(item, i));
    }

    every(fn: (item: T, index: number) => any): boolean {
        return this.items.every((item, i) => !!fn(item, i));
    }

    reduce<R>(fn: (acc: R, item: T, index: number) => R, initial: R): R;
    reduce(fn: (acc: T, item: T, index: number) => T): T;
    reduce(fn: any, initial?: any): any {
        return arguments.length >= 2 ? this.items.reduce(fn, initial) : this.items.reduce(fn);
    }

    includes(value: T): boolean {
        return this.items.includes(value);
    }

    distinct(): DvArray<T> {
        const out: T[] = [];
        const seen = new Set<string>();
        for (const item of this.items) {
            const key = typeof item === "object" && item !== null ? JSON.stringify(item) : String(item);
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(item);
        }
        return new DvArray<T>(out);
    }

    join(sep = ", "): string {
        return this.items.map(v => (v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v))).join(sep);
    }

    concat(...others: any[]): DvArray<any> {
        const extra: any[] = [];
        for (const o of others) {
            if (o instanceof DvArray) extra.push(...o.array());
            else if (Array.isArray(o)) extra.push(...o);
            else extra.push(o);
        }
        return new DvArray<any>([...this.items, ...extra]);
    }

    sort(cmpOrKey?: any, direction?: "asc" | "desc" | "ASC" | "DESC"): DvArray<T> {
        const arr = this.items.slice();
        if (typeof cmpOrKey === "function" && direction === undefined && cmpOrKey.length >= 2) {
            arr.sort(cmpOrKey);
        } else if (typeof cmpOrKey === "function") {
            const desc = String(direction || "asc").toLowerCase() === "desc";
            arr.sort((a, b) => compareVals(cmpOrKey(a), cmpOrKey(b)) * (desc ? -1 : 1));
        } else if (cmpOrKey === undefined) {
            arr.sort((a, b) => compareVals(a, b));
        } else {
            const desc = String(direction || "asc").toLowerCase() === "desc";
            const key = String(cmpOrKey);
            arr.sort((a, b) => compareVals(getPathValue(a, key), getPathValue(b, key)) * (desc ? -1 : 1));
        }
        return new DvArray<T>(arr);
    }

    sortBy(key: any, direction: "asc" | "desc" = "asc"): DvArray<T> {
        return this.sort(key, direction);
    }

    limit(n: number): DvArray<T> {
        return new DvArray<T>(this.items.slice(0, Math.max(0, Number(n) || 0)));
    }

    first(): T | undefined {
        return this.items[0];
    }

    last(): T | undefined {
        return this.items[this.items.length - 1];
    }

    array(): T[] {
        return this.items.slice();
    }

    toArray(): T[] {
        return this.items.slice();
    }

    groupBy(fn: any): Record<string, DvArray<T>> {
        const out: Record<string, DvArray<T>> = {};
        const keyFn = typeof fn === "function" ? fn : (x: any) => getPathValue(x, String(fn));
        for (const item of this.items) {
            const k = String(keyFn(item) ?? "");
            if (!out[k]) out[k] = new DvArray<T>();
            out[k].push(item);
        }
        return out;
    }

    indexOf(value: T): number {
        return this.items.indexOf(value);
    }

    reverse(): DvArray<T> {
        return new DvArray<T>(this.items.slice().reverse());
    }

    shuffle(): DvArray<T> {
        const out = this.items.slice();
        for (let i = out.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            [out[i], out[j]] = [out[j], out[i]];
        }
        return new DvArray<T>(out);
    }

    unique(): DvArray<T> {
        return this.distinct();
    }

    pluck<R = any>(key: any): DvArray<R> {
        const keyFn = typeof key === "function" ? key : (x: any) => getPathValue(x, String(key));
        return new DvArray<R>(this.items.map(item => keyFn(item)));
    }

    expand(fn?: any): DvArray<any> {
        const out: any[] = [];
        for (const item of this.items) {
            const value = fn === undefined ? item : (typeof fn === "function" ? fn(item) : getPathValue(item, String(fn)));
            if (value instanceof DvArray) out.push(...value.array());
            else if (Array.isArray(value)) out.push(...value);
            else out.push(value);
        }
        return new DvArray<any>(out);
    }

    extend(...items: T[]): DvArray<T> {
        this.items.push(...items);
        return this;
    }

    count(fn?: (item: T, index: number) => any): number {
        return fn ? this.items.filter((item, i) => !!fn(item, i)).length : this.items.length;
    }

    private numericValues(): number[] {
        return this.items.map(v => Number(v)).filter(n => Number.isFinite(n));
    }

    sum(): number {
        return this.numericValues().reduce((a, b) => a + b, 0);
    }

    mean(): number {
        const nums = this.numericValues();
        return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : NaN;
    }

    avg(): number {
        return this.mean();
    }

    median(): number {
        const nums = this.numericValues().sort((a, b) => a - b);
        if (!nums.length) return NaN;
        const mid = Math.floor(nums.length / 2);
        return nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2;
    }

    min(): number {
        const nums = this.numericValues();
        return nums.length ? Math.min(...nums) : Infinity;
    }

    max(): number {
        const nums = this.numericValues();
        return nums.length ? Math.max(...nums) : -Infinity;
    }

    stddev(): number {
        const nums = this.numericValues();
        if (!nums.length) return NaN;
        const avg = nums.reduce((a, b) => a + b, 0) / nums.length;
        return Math.sqrt(nums.reduce((a, b) => a + (b - avg) * (b - avg), 0) / nums.length);
    }

    toString(): string {
        return this.join();
    }
}

interface DvLink {
    __dvLink: true;
    path: string;
    display: string;
    line?: number;
}

function linkHTML(path: string, display: string, line = 0): string {
    const attrs = line > 0 ? ` data-dv-line="${line}"` : "";
    return `<a class="syfe-dvjs-link" data-dv-open="${escAttr(path)}"${attrs}>${esc(display || basename(path))}</a>`;
}

function makeTask(task: PropertyTask, path: string) {
    return {
        text: task.text,
        done: task.done,
        completed: task.done,
        due: task.due,
        scheduled: task.scheduled,
        start: task.start,
        priority: task.priority,
        tags: task.tags,
        path,
        line: task.line,
    };
}

function makePage(note: PropertyNote, currentPath?: string) {
    const name = basename(note.path);
    const fileLink: DvLink = {
        __dvLink: true,
        path: note.path,
        display: note.title || name,
    };
    const pageTasks = (note.tasks || []).map(t => makeTask(t, note.path));
    const aliasesRaw = String(note.fields?.aliases ?? note.fields?.alias ?? "");
    const aliases = aliasesRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const file = {
        path: note.path,
        name,
        basename: name.replace(/\.[^.]+$/, ""),
        ext: (name.match(/\.([^.]+)$/)?.[1] || "").toLowerCase(),
        folder: dirname(note.path),
        link: fileLink,
        mtime: new Date(note.updatedMs || 0),
        ctime: new Date(note.updatedMs || 0),
        tags: note.tags || [],
        etags: (note.tags || []).map(t => String(t).startsWith("#") ? String(t) : `#${t}`),
        aliases,
        frontmatter: {...(note.fields || {})},
        outlinks: (note.links || []).map(link => ({__dvLink: true, path: link, display: basename(link)}) as DvLink),
        links: note.links || [],
        tasks: pageTasks,
    };
    const tasks = file.tasks;
    const page: any = {
        ...(note.lists || {}),
        ...(note.fields || {}),
        file,
        title: note.title,
        tags: note.tags || [],
        path: note.path,
        links: note.links || [],
        updated: note.updated,
        excerpt: note.excerpt,
        tasks,
        note: {path: note.path, title: note.title, fields: note.fields, lists: note.lists, tags: note.tags, links: note.links || [], tasks: note.tasks},
        current: currentPath ? note.path === currentPath : false,
    };
    Object.defineProperty(page, "toString", {value: () => note.title || name, enumerable: false});
    return page;
}

function renderDvInline(text: string): string {
    return esc(text)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>")
        .replace(/\*([^*]+)\*/g, "<em>$1</em>")
        .replace(/\[\[([^\[\]|]+)(?:\|([^\[\]]+))?\]\]/g, (_m, target: string, display?: string) => linkHTML(String(target).trim(), String(display || target).trim()));
}

/** 把 dv.markdownTable / markdownList / markdownTaskList / markdownCode 的输出渲染为 HTML。 */
function renderDvMarkdown(md: string): string {
    const lines = String(md ?? "").replace(/\r\n?/g, "\n").split("\n");
    const out: string[] = [];
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        if (!line.trim()) {
            i++;
            continue;
        }
        const fence = /^(`{3,}|~{3,})(.*)$/.exec(line);
        if (fence) {
            const marker = fence[1];
            const lang = fence[2].trim();
            const body: string[] = [];
            i++;
            while (i < lines.length && !lines[i].startsWith(marker)) {
                body.push(lines[i]);
                i++;
            }
            if (i < lines.length) i++;
            out.push(`<pre class="syfe-dvjs-code"><code${lang ? ` data-lang="${escAttr(lang)}"` : ""}>${esc(body.join("\n"))}</code></pre>`);
            continue;
        }
        // Markdown 表格
        if (line.trim().startsWith("|") && i + 1 < lines.length && /^\s*\|?\s*:?-{3,}/.test(lines[i + 1])) {
            const cells = (row: string) => row.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map(c => c.replace(/\\\|/g, "|").trim());
            const head = cells(line);
            i += 2;
            const bodyRows: string[][] = [];
            while (i < lines.length && lines[i].trim().startsWith("|")) {
                bodyRows.push(cells(lines[i]));
                i++;
            }
            out.push(`<table class="syfe-dvjs-table"><thead><tr>${head.map(h => `<th>${renderDvInline(h)}</th>`).join("")}</tr></thead><tbody>${bodyRows.map(r => `<tr>${r.map(c => `<td>${renderDvInline(c)}</td>`).join("")}</tr>`).join("")}</tbody></table>`);
            continue;
        }
        // 任务列表
        if (/^\s*-\s+\[[ xX]\]\s+/.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*-\s+\[[ xX]\]\s+/.test(lines[i])) {
                const m = /^\s*-\s+\[([ xX])\]\s+(.*)$/.exec(lines[i])!;
                const done = m[1].toLowerCase() === "x";
                items.push(`<li class="syfe-dvjs-task${done ? " is-done" : ""}"><span class="syfe-dvjs-check">${done ? "☑" : "☐"}</span>${renderDvInline(m[2])}</li>`);
                i++;
            }
            out.push(`<ul class="syfe-dvjs-tasks">${items.join("")}</ul>`);
            continue;
        }
        // 普通列表
        if (/^\s*-\s+/.test(line)) {
            const items: string[] = [];
            while (i < lines.length && /^\s*-\s+/.test(lines[i]) && !/^\s*-\s+\[[ xX]\]\s+/.test(lines[i])) {
                items.push(`<li>${renderDvInline(lines[i].replace(/^\s*-\s+/, ""))}</li>`);
                i++;
            }
            out.push(`<ul class="syfe-dvjs-list">${items.join("")}</ul>`);
            continue;
        }
        const para: string[] = [];
        while (i < lines.length && lines[i].trim() && !/^\s*-\s+/.test(lines[i]) && !/^(`{3,}|~{3,})/.test(lines[i]) && !lines[i].trim().startsWith("|")) {
            para.push(lines[i]);
            i++;
        }
        out.push(`<div class="syfe-dvjs-p">${para.map(renderDvInline).join("<br>")}</div>`);
    }
    return out.join("\n");
}

function renderValue(val: any): string {
    if (val === null || val === undefined) return "";
    if (typeof val === "string") return esc(val);
    if (typeof val === "number" || typeof val === "boolean") return esc(String(val));
    if (val instanceof Date) {
        if (Number.isNaN(val.getTime())) return "";
        return esc(`${val.getFullYear()}-${String(val.getMonth() + 1).padStart(2, "0")}-${String(val.getDate()).padStart(2, "0")}`);
    }
    if (Array.isArray(val)) return val.map(renderValue).filter(Boolean).join(", ");
    if (val && val.__dvLink) return linkHTML(String(val.path || ""), String(val.display || ""), Number(val.line) || 0);
    if (val && val.__dvMarkdown) return renderDvMarkdown(String(val.value ?? ""));
    if (val && val.file && val.file.path) return linkHTML(String(val.file.path), String(val.title || val.file.name || ""), 0);
    if (val && typeof val === "object" && typeof val.path === "string") return linkHTML(val.path, String(val.title || basename(val.path)), Number(val.line) || 0);
    if (typeof val === "object") {
        try {
            return esc(JSON.stringify(val));
        } catch {
            return esc(String(val));
        }
    }
    return esc(String(val));
}

function makeDvDate(input?: any) {
    let d: Date;
    if (input instanceof Date) d = new Date(input.getTime());
    else if (input && typeof input === "object" && input.date instanceof Date) d = new Date(input.date.getTime());
    else if (input && typeof input === "object" && typeof input.toISODate === "function") d = new Date(String(input.toISO()));
    else d = input ? new Date(input) : new Date();
    if (Number.isNaN(d.getTime())) d = new Date();
    const wrap = (date: Date) => makeDvDate(date);
    const pad = (n: number) => String(n).padStart(2, "0");
    const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const MONTHS_S = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const DAYS_S = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const startOf = (unit: string, opts?: {weekStartsOn?: number}) => {
        const u = String(unit || "").toLowerCase().replace(/s$/, "");
        const nd = new Date(d.getTime());
        if (u === "year") { nd.setMonth(0, 1); nd.setHours(0, 0, 0, 0); }
        else if (u === "quarter") { nd.setMonth(Math.floor(nd.getMonth() / 3) * 3, 1); nd.setHours(0, 0, 0, 0); }
        else if (u === "month") { nd.setDate(1); nd.setHours(0, 0, 0, 0); }
        else if (u === "week") {
            const startDay = opts?.weekStartsOn ?? 1;
            const diff = (nd.getDay() - startDay + 7) % 7;
            nd.setDate(nd.getDate() - diff);
            nd.setHours(0, 0, 0, 0);
        }
        else if (u === "day") nd.setHours(0, 0, 0, 0);
        else if (u === "hour") nd.setMinutes(0, 0, 0);
        else if (u === "minute") nd.setSeconds(0, 0);
        else if (u === "second") nd.setMilliseconds(0);
        return wrap(nd);
    };
    const endOf = (unit: string, opts?: {weekStartsOn?: number}) => {
        const u = String(unit || "").toLowerCase().replace(/s$/, "");
        const nd = startOf(u, opts).date;
        const next = new Date(nd.getTime());
        if (u === "year") next.setFullYear(next.getFullYear() + 1);
        else if (u === "quarter") next.setMonth(next.getMonth() + 3);
        else if (u === "month") next.setMonth(next.getMonth() + 1);
        else if (u === "week") next.setDate(next.getDate() + 7);
        else if (u === "day") next.setDate(next.getDate() + 1);
        else if (u === "hour") next.setHours(next.getHours() + 1);
        else if (u === "minute") next.setMinutes(next.getMinutes() + 1);
        else if (u === "second") next.setSeconds(next.getSeconds() + 1);
        return wrap(new Date(next.getTime() - 1));
    };
    const api: any = {
        date: d,
        get year() { return d.getFullYear(); },
        get month() { return d.getMonth() + 1; },
        get day() { return d.getDate(); },
        get hour() { return d.getHours(); },
        get minute() { return d.getMinutes(); },
        get second() { return d.getSeconds(); },
        get millisecond() { return d.getMilliseconds(); },
        get weekday() { return d.getDay() === 0 ? 7 : d.getDay(); },
        get weekNumber() {
            const first = new Date(d.getFullYear(), 0, 1);
            return Math.ceil((((d.getTime() - first.getTime()) / 86400000) + first.getDay() + 1) / 7);
        },
        isValid: true,
        toISODate: () => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
        toISOTime: () => `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}`,
        toISO: () => d.toISOString(),
        toMillis: () => d.getTime(),
        toSeconds: () => Math.floor(d.getTime() / 1000),
        toFormat: (fmt: string) => String(fmt || "yyyy-MM-dd")
            .replace(/yyyy|yy|MMMM|MMM|MM|M|dd|d|EEEE|EEE|HH|H|mm|m|ss|s|a|ZZ|Z/g, token => {
                switch (token) {
                    case "yyyy": return String(d.getFullYear());
                    case "yy": return pad(d.getFullYear() % 100);
                    case "MMMM": return MONTHS[d.getMonth()];
                    case "MMM": return MONTHS_S[d.getMonth()];
                    case "MM": return pad(d.getMonth() + 1);
                    case "M": return String(d.getMonth() + 1);
                    case "dd": return pad(d.getDate());
                    case "d": return String(d.getDate());
                    case "EEEE": return DAYS[d.getDay()];
                    case "EEE": return DAYS_S[d.getDay()];
                    case "HH": return pad(d.getHours());
                    case "H": return String(d.getHours());
                    case "mm": return pad(d.getMinutes());
                    case "m": return String(d.getMinutes());
                    case "ss": return pad(d.getSeconds());
                    case "s": return String(d.getSeconds());
                    case "a": return d.getHours() < 12 ? "AM" : "PM";
                    case "ZZ": return (d.getTimezoneOffset() <= 0 ? "+" : "-") + pad(Math.floor(Math.abs(d.getTimezoneOffset()) / 60)) + ":" + pad(Math.abs(d.getTimezoneOffset()) % 60);
                    case "Z": return (d.getTimezoneOffset() <= 0 ? "+" : "-") + pad(Math.floor(Math.abs(d.getTimezoneOffset()) / 60)) + pad(Math.abs(d.getTimezoneOffset()) % 60);
                    default: return token;
                }
            }),
        toString: () => d.toISOString(),
        valueOf: () => d.getTime(),
        startOf: (unit: string, opts?: any) => startOf(unit, opts),
        endOf: (unit: string, opts?: any) => endOf(unit, opts),
        plus: (opts: {years?: number; quarters?: number; months?: number; weeks?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number} = {}) => {
            const nd = new Date(d.getTime());
            if (opts.years) nd.setFullYear(nd.getFullYear() + opts.years);
            if (opts.quarters) nd.setMonth(nd.getMonth() + opts.quarters * 3);
            if (opts.months) nd.setMonth(nd.getMonth() + opts.months);
            if (opts.weeks) nd.setDate(nd.getDate() + opts.weeks * 7);
            if (opts.days) nd.setDate(nd.getDate() + opts.days);
            const ms = (opts.hours || 0) * 3600000 + (opts.minutes || 0) * 60000 + (opts.seconds || 0) * 1000 + (opts.milliseconds || 0);
            return wrap(ms ? new Date(nd.getTime() + ms) : nd);
        },
        minus: (opts: {years?: number; quarters?: number; months?: number; weeks?: number; days?: number; hours?: number; minutes?: number; seconds?: number; milliseconds?: number} = {}) => api.plus({
            years: -(opts.years || 0),
            quarters: -(opts.quarters || 0),
            months: -(opts.months || 0),
            weeks: -(opts.weeks || 0),
            days: -(opts.days || 0),
            hours: -(opts.hours || 0),
            minutes: -(opts.minutes || 0),
            seconds: -(opts.seconds || 0),
            milliseconds: -(opts.milliseconds || 0),
        }),
        set: (values: {year?: number; month?: number; day?: number; hour?: number; minute?: number; second?: number; millisecond?: number} = {}) => {
            const nd = new Date(d.getTime());
            if (values.year !== undefined) nd.setFullYear(values.year);
            if (values.month !== undefined) nd.setMonth(values.month - 1);
            if (values.day !== undefined) nd.setDate(values.day);
            if (values.hour !== undefined) nd.setHours(values.hour);
            if (values.minute !== undefined) nd.setMinutes(values.minute);
            if (values.second !== undefined) nd.setSeconds(values.second);
            if (values.millisecond !== undefined) nd.setMilliseconds(values.millisecond);
            return wrap(nd);
        },
        diff: (other: any, _unit?: string) => {
            const od = other instanceof Date ? other : other?.date instanceof Date ? other.date : new Date(other);
            return makeDvDuration(d.getTime() - od.getTime());
        },
        until: (other: any, unit?: string) => {
            const od = other instanceof Date ? other : other?.date instanceof Date ? other.date : new Date(other);
            return wrap(od).diff(api, unit);
        },
        hasSame: (other: any, unit: string) => {
            const od = other instanceof Date ? other : other?.date instanceof Date ? other.date : new Date(other);
            const u = String(unit || "day").toLowerCase().replace(/s$/, "");
            return startOf(u).toMillis() === makeDvDate(od).startOf(u).toMillis();
        },
        toLocal: () => wrap(d),
        toUTC: () => wrap(d),
        toRelative: () => {
            const diffMs = d.getTime() - Date.now();
            const abs = Math.abs(diffMs);
            const suffix = diffMs >= 0 ? "后" : "前";
            if (abs < 60000) return "刚刚";
            if (abs < 3600000) return `${Math.round(abs / 60000)} 分钟${suffix}`;
            if (abs < 86400000) return `${Math.round(abs / 3600000)} 小时${suffix}`;
            return `${Math.round(abs / 86400000)} 天${suffix}`;
        },
    };
    return api;
}

function makeDvDuration(input?: any): any {
    let ms = 0;
    if (typeof input === "number") ms = input;
    else if (input && typeof input === "object") {
        if (typeof input.toMillis === "function") ms = Number(input.toMillis()) || 0;
        else {
            const units: Record<string, number> = {
                years: 365 * 86400000, months: 30 * 86400000, weeks: 7 * 86400000,
                days: 86400000, hours: 3600000, minutes: 60000, seconds: 1000, milliseconds: 1,
            };
            for (const [k, v] of Object.entries(units)) ms += (Number((input as any)[k]) || 0) * v;
        }
    } else if (typeof input === "string" && input.trim()) {
        const s = input.trim().toLowerCase();
        const unitMs: Record<string, number> = {
            y: 365 * 86400000, year: 365 * 86400000, years: 365 * 86400000,
            mo: 30 * 86400000, month: 30 * 86400000, months: 30 * 86400000,
            w: 604800000, week: 604800000, weeks: 604800000,
            d: 86400000, day: 86400000, days: 86400000,
            h: 3600000, hour: 3600000, hours: 3600000,
            m: 60000, min: 60000, minute: 60000, minutes: 60000,
            s: 1000, sec: 1000, second: 1000, seconds: 1000,
        };
        let matched = false;
        for (const part of s.split(/[\s,]+/).filter(Boolean)) {
            const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))([a-z]+)$/.exec(part);
            if (m && unitMs[m[2]]) {
                ms += Number(m[1]) * unitMs[m[2]];
                matched = true;
            }
        }
        if (!matched) ms = Number(s) || 0;
    }
    const as = (unit: string): number => {
        const u = String(unit || "").toLowerCase().replace(/s$/, "");
        const map: Record<string, number> = {
            millisecond: 1, second: 1000, minute: 60000, hour: 3600000, day: 86400000,
            week: 604800000, month: 30 * 86400000, year: 365 * 86400000,
        };
        return ms / (map[u] || 1);
    };
    return {
        __dvDuration: true,
        toMillis: () => ms,
        toSeconds: () => ms / 1000,
        toMinutes: () => ms / 60000,
        toHours: () => ms / 3600000,
        toDays: () => ms / 86400000,
        as,
        toString: () => `${ms}ms`,
        valueOf: () => ms,
    };
}

function resolvePage(pages: any[], target: string): any | undefined {
    const t = String(target || "").trim().replace(/^\[\[|\]\]$/g, "").replace(/^\[|\]$/g, "").split("|")[0].trim();
    if (!t) return undefined;
    const normalized = t.replace(/^\/+/, "");
    return pages.find(p => p.file.path === normalized)
        || pages.find(p => p.file.path.toLowerCase() === normalized.toLowerCase())
        || pages.find(p => p.file.path.endsWith(`/${normalized}`) || p.file.name === normalized)
        || pages.find(p => p.title === t || p.file.basename === t.replace(/\.md$/i, ""));
}

function splitSourceExpr(src: string, sep: RegExp): string[] {
    const out: string[] = [];
    let cur = "";
    let quote = "";
    let depth = 0;
    let bracket = 0;
    for (let i = 0; i < src.length; i++) {
        const ch = src[i];
        if (quote) {
            cur += ch;
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === "\"" || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        else if (ch === "[") bracket++;
        else if (ch === "]") bracket = Math.max(0, bracket - 1);
        if (!depth && !bracket) {
            const rest = src.slice(i);
            const m = sep.exec(rest);
            if (m && m.index === 0) {
                if (cur.trim()) out.push(cur.trim());
                cur = "";
                i += m[0].length - 1;
                continue;
            }
        }
        cur += ch;
    }
    if (cur.trim()) out.push(cur.trim());
    return out;
}

function isWrappedParens(s: string): boolean {
    if (!s.startsWith("(") || !s.endsWith(")")) return false;
    let depth = 0;
    for (let i = 0; i < s.length; i++) {
        if (s[i] === "(") depth++;
        else if (s[i] === ")") {
            depth--;
            if (depth === 0 && i < s.length - 1) return false;
        }
    }
    return depth === 0;
}

function matchSourceTerm(p: any, term: string, pages: any[], resolver?: LinkResolver): boolean {
    const neg = term.startsWith("-") && term.length > 1;
    const body = (neg ? term.slice(1) : term).trim();
    if (!body) return true;
    let hit: boolean;
    const path = normalizePath(String(p.file?.path || p.path || ""));
    const linkFn = /^(outgoing|incoming)\s*\(\s*([\s\S]*?)\s*\)$/i.exec(body);
    if (linkFn) {
        if (!resolver) return false;
        const set = linkFn[1].toLowerCase() === "outgoing" ? resolver.outgoing(linkFn[2].trim()) : resolver.incoming(linkFn[2].trim());
        hit = set.has(path.toLowerCase()) || set.has(path.toLowerCase().replace(/^\/data\//, "")) || set.has("/" + path.toLowerCase().replace(/^\/data\//, ""));
    } else {
        const wiki = /^\[\[([\s\S]+)\]\]$/.exec(body);
        if (wiki) {
            const target = wiki[1].split("|")[0].split("#")[0].trim().toLowerCase();
            hit = !target || String(p.title || "").toLowerCase() === target
                || String(p.file?.name || "").toLowerCase() === target
                || String(p.file?.basename || "").toLowerCase() === target
                || path.toLowerCase().replace(/^\/data\//, "") === target
                || path.toLowerCase().replace(/^\/data\//, "") === target + ".md";
        } else {
            const t = body.replace(/^["']|["']$/g, "");
            if (t.startsWith("#")) {
                const tag = t.slice(1).toLowerCase();
                hit = (p.tags || []).some((x: string) => String(x).toLowerCase() === tag || String(x).toLowerCase().startsWith(`${tag}/`));
            } else if (/^(path|file|name|folder):/i.test(t)) {
                const idx = t.indexOf(":");
                const kind = t.slice(0, idx).toLowerCase();
                const value = t.slice(idx + 1).toLowerCase();
                if (kind === "path") hit = String(p.file.path || "").toLowerCase().includes(value);
                else if (kind === "folder") hit = String(p.file.folder || "").toLowerCase().includes(value);
                else if (kind === "name") hit = String(p.file.name || p.file.basename || "").toLowerCase().includes(value);
                else hit = String(p.file.name || p.file.path || "").toLowerCase().includes(value);
            } else if (!t.includes(" ")) {
                const fm = /^([^:]+):(.*)$/.exec(t);
                if (fm) {
                    const field = fm[1];
                    const want = fm[2].replace(/^#/, "").toLowerCase();
                    const actual = getPathValue(p, field);
                    const list = Array.isArray(actual) ? actual : [actual];
                    hit = list.some(v => String(v ?? "").toLowerCase().includes(want));
                } else {
                    const folder = t.replace(/\/+$/, "");
                    hit = p.file.path.startsWith(`${folder}/`) || p.file.path.includes(`/${folder}/`) || p.file.folder === folder || p.file.folder.endsWith(`/${folder}`);
                }
            } else {
                const folder = t.replace(/\/+$/, "");
                hit = p.file.path.startsWith(`${folder}/`) || p.file.path.includes(`/${folder}/`) || p.file.folder === folder || p.file.folder.endsWith(`/${folder}`);
            }
        }
    }
    return neg ? !hit : hit;
}

function matchSourceExpr(p: any, expr: string, pages: any[], resolver?: LinkResolver): boolean {
    const f = expr.trim();
    if (!f) return true;
    const ors = splitSourceExpr(f, /\s+OR\s+/i);
    if (ors.length > 1) return ors.some(part => matchSourceExpr(p, part, pages, resolver));
    const ands = splitSourceExpr(f, /\s+AND\s+/i);
    if (ands.length > 1) return ands.every(part => matchSourceExpr(p, part, pages, resolver));
    const terms = splitSourceExpr(f, /\s+/);
    if (terms.length > 1) return terms.every(part => matchSourceExpr(p, part, pages, resolver));
    if (isWrappedParens(f)) return matchSourceExpr(p, f.slice(1, -1), pages, resolver);
    return matchSourceTerm(p, f, pages, resolver);
}

function filterPages(pages: any[], source?: string): any[] {
    const raw = String(source || "").trim();
    if (!raw) return pages;
    // 支持 AND / OR / - 排除 / 括号 / 引号目录 / [[笔记]] / outgoing([[note]]) / incoming([[note]])
    const resolver = /\b(outgoing|incoming)\s*\(/i.test(raw)
        ? buildLinkResolver(pages.map((p: any) => ({
            path: String(p.file?.path || p.path || ""),
            title: String(p.title || ""),
            links: Array.isArray(p.links) ? p.links : (Array.isArray(p.note?.links) ? p.note.links : []),
        })))
        : undefined;
    return pages.filter(p => matchSourceExpr(p, raw, pages, resolver));
}

function queryResultHTML(res: any): string {
    const kind = String(res?.query?.kind || "table");
    const headers: string[] = Array.isArray(res?.headers) ? res.headers : [];
    const rows: any[] = Array.isArray(res?.rows) ? res.rows : [];
    if (!rows.length) return `<div class="syfe-dvjs-empty">查询没有命中</div>`;
    if (kind === "list" || kind === "task") {
        const items = rows.map(row => {
            const cells = Array.isArray(row.cells) ? row.cells : [];
            const text = cells.join(" · ");
            const path = row?.note?.path || row?.note?.file?.path || "";
            return `<li>${path ? linkHTML(String(path), text || basename(String(path)), Number(row?.line) || 0) : esc(text)}</li>`;
        }).join("");
        return `<ul class="syfe-dvjs-list">${items}</ul>`;
    }
    const head = headers.map(h => `<th>${esc(h)}</th>`).join("");
    const body = rows.map(row => {
        const cells = Array.isArray(row.cells) ? row.cells : [];
        return `<tr>${cells.map((c: any) => `<td>${esc(c)}</td>`).join("")}</tr>`;
    }).join("");
    return `<table class="syfe-dvjs-table">${head ? `<thead><tr>${head}</tr></thead>` : ""}<tbody>${body}</tbody></table>`;
}

function cloneDvValue(value: any): any {
    if (value instanceof DvArray) return DvArray.from(value.array().map(cloneDvValue));
    if (Array.isArray(value)) return value.map(cloneDvValue);
    if (value instanceof Date) return new Date(value.getTime());
    if (value && typeof value === "object") {
        if (value.__dvLink || value.__dvDuration || value.__dvMarkdown || typeof value.toISODate === "function") return value;
        const out: Record<string, any> = {};
        for (const key of Object.keys(value)) out[key] = cloneDvValue(value[key]);
        return out;
    }
    return value;
}

function parseDvLiteral(text: string): any {
    const s = String(text ?? "").trim();
    if (!s) return "";
    if ((s.startsWith("\"") && s.endsWith("\"")) || (s.startsWith("'") && s.endsWith("'"))) return s.slice(1, -1);
    if (s === "true") return true;
    if (s === "false") return false;
    if (s === "null" || s === "undefined") return null;
    if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
    if (/^\[[\s\S]*\]$|^\{[\s\S]*\}$/.test(s)) {
        try { return JSON.parse(s); } catch { /* 继续按普通字符串处理 */ }
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?/.test(s)) return makeDvDate(s);
    return s;
}

function makeDvFuncs(): Record<string, (...args: any[]) => any> {
    const arr = (value: any): any[] => value instanceof DvArray ? value.array() : Array.isArray(value) ? value.slice() : value == null ? [] : [value];
    const num = (value: any): number => {
        const n = Number(value);
        return Number.isFinite(n) ? n : 0;
    };
    const str = (value: any): string => {
        if (value == null) return "";
        if (typeof value === "string") return value;
        if (Array.isArray(value)) return value.map(str).join(", ");
        return String(value);
    };
    const link = (path: any, embed?: any, display?: any): DvLink => {
        let show = display;
        if (show === undefined && typeof embed === "string") show = embed;
        return {__dvLink: true, path: str(path), display: str(show) || basename(str(path))};
    };
    const funcs: Record<string, (...args: any[]) => any> = {
        object: (...pairs: any[]) => {
            const out: Record<string, any> = {};
            for (let i = 0; i + 1 < pairs.length; i += 2) out[String(pairs[i])] = pairs[i + 1];
            return out;
        },
        list: (...items: any[]) => DvArray.from(items.length === 1 && (Array.isArray(items[0]) || items[0] instanceof DvArray) ? toList(items[0]) : items),
        array: (...items: any[]) => funcs.list(...items),
        date: (value: any) => makeDvDate(value),
        dur: (value: any) => makeDvDuration(value),
        number: (value: any) => {
            const n = Number(value);
            return Number.isFinite(n) ? n : null;
        },
        string: (value: any) => str(value),
        link,
        embed: (path: any, display?: any) => link(path, true, display),
        elink: (path: any, display?: any) => link(path, true, display),
        typeof: (value: any) => {
            if (value === null) return "null";
            if (value === undefined) return "undefined";
            if (value instanceof DvArray || Array.isArray(value)) return "array";
            if (typeof value === "object" && typeof value.toISODate === "function") return "date";
            return typeof value;
        },
        round: (value: any, digits: any = 0) => {
            const mul = Math.pow(10, Math.max(0, Math.min(6, Number(digits) || 0)));
            return Math.round(num(value) * mul) / mul;
        },
        trunc: (value: any) => Math.trunc(num(value)),
        floor: (value: any) => Math.floor(num(value)),
        ceil: (value: any) => Math.ceil(num(value)),
        min: (...values: any[]) => Math.min(...(values.length === 1 ? arr(values[0]) : values).map(num)),
        max: (...values: any[]) => Math.max(...(values.length === 1 ? arr(values[0]) : values).map(num)),
        sum: (values: any) => arr(values).map(num).reduce((a, b) => a + b, 0),
        product: (values: any) => arr(values).map(num).reduce((a, b) => a * b, 1),
        average: (values: any) => {
            const nums = arr(values).map(num);
            return nums.length ? nums.reduce((a, b) => a + b, 0) / nums.length : 0;
        },
        mean: (values: any) => funcs.average(values),
        length: (value: any) => {
            if (value == null) return 0;
            if (value instanceof DvArray || Array.isArray(value) || typeof value === "string") return value.length;
            if (typeof value === "object") return Object.keys(value).length;
            return 0;
        },
        contains: (haystack: any, needle: any) => {
            if (haystack instanceof DvArray || Array.isArray(haystack)) return toList(haystack).some(v => String(v) === String(needle));
            if (haystack && typeof haystack === "object") return Object.prototype.hasOwnProperty.call(haystack, String(needle));
            return str(haystack).includes(str(needle));
        },
        icontains: (haystack: any, needle: any) => {
            const want = str(needle).toLowerCase();
            if (haystack instanceof DvArray || Array.isArray(haystack)) return toList(haystack).some(v => str(v).toLowerCase().includes(want));
            return str(haystack).toLowerCase().includes(want);
        },
        startswith: (text: any, prefix: any) => str(text).startsWith(str(prefix)),
        endswith: (text: any, suffix: any) => str(text).endsWith(str(suffix)),
        lower: (text: any) => str(text).toLowerCase(),
        upper: (text: any) => str(text).toUpperCase(),
        split: (text: any, sep: any, limit?: any) => {
            const parts = str(text).split(str(sep));
            return limit === undefined ? parts : parts.slice(0, Math.max(0, Number(limit) || 0));
        },
        replace: (text: any, pattern: any, replacement: any) => str(text).split(str(pattern)).join(str(replacement)),
        default: (value: any, fallback: any) => value === null || value === undefined || value === "" ? fallback : value,
        choice: (condition: any, whenTrue: any, whenFalse: any) => condition ? whenTrue : whenFalse,
        format: (value: any, fmt: any) => makeDvDate(value).toFormat(str(fmt)),
        padleft: (text: any, width: any, pad: any = " ") => str(text).padStart(Math.max(0, Number(width) || 0), str(pad) || " "),
        padright: (text: any, width: any, pad: any = " ") => str(text).padEnd(Math.max(0, Number(width) || 0), str(pad) || " "),
    };
    return funcs;
}

/**
 * 执行一段 DataviewJS。返回渲染好的 HTML 与 console 日志。
 */
export async function runDataviewJs(
    script: string,
    scan: PropertyScanResult,
    options: DataviewJsOptions = {},
): Promise<DataviewJsResult> {
    const pages = scan.notes.map(note => makePage(note, options.currentPath));
    // 反链：按页面标题/文件名/路径粗匹配其他页面的 outlinks，供 file.inlinks 使用
    for (const page of pages) {
        const incoming: any[] = [];
        const myName = page.file.basename;
        const myPath = page.file.path;
        for (const other of pages) {
            if (other === page) continue;
            const hit = (other.file.outlinks || []).some((link: any) => {
                const target = String(link?.path || "").replace(/\\/g, "/");
                if (!target) return false;
                return target === myPath || target === myName || target.endsWith(`/${myName}`)
                    || basename(target) === myName || target === page.title;
            });
            if (hit) incoming.push(other.file.link);
        }
        page.file.inlinks = incoming;
    }
    const outputs: string[] = [];
    const logs: string[] = [];
    const push = (html: string) => {
        if (html) outputs.push(html);
    };
    const dv: any = {
        pages: (source?: string) => DvArray.from(filterPages(pages, source)),
        page: (target: string) => resolvePage(pages, target),
        current: () => (options.currentPath ? resolvePage(pages, options.currentPath) : undefined),
        pagePaths: (source?: string) => DvArray.from(filterPages(pages, source).map(p => String(p.file?.path || p.path || ""))),
        array: (arr: any) => DvArray.from(Array.isArray(arr) || arr instanceof DvArray ? toList(arr) : arr == null ? [] : [arr]),
        isArray: (raw: any) => Array.isArray(raw) || raw instanceof DvArray,
        isDataArray: (raw: any) => raw instanceof DvArray,
        compare: (a: any, b: any) => compareVals(a, b),
        equal: (a: any, b: any) => {
            if (a === b) return true;
            if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
            if (a && b && typeof a === "object" && typeof b === "object") {
                try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
            }
            return compareVals(a, b) === 0;
        },
        clone: (value: any) => cloneDvValue(value),
        parse: (value: string) => parseDvLiteral(value),
        literal: (value: any) => value,
        version: {current: "0.6.121", major: 0, minor: 6, patch: 121},
        func: makeDvFuncs(),
        evaluate: (expression: string, context?: any) => {
            try {
                const value = evalExpression(String(expression || ""), {
                    field: (name: string): ExprValue => {
                        const v = context ? getPathValue(context, name) : undefined;
                        if (v === null || v === undefined) return null;
                        if (Array.isArray(v)) return v.map(x => String(x));
                        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
                        if (typeof v === "object" && typeof v.toISODate === "function") return v.toISODate();
                        if (v instanceof Date) return v.toISOString().slice(0, 10);
                        return String(v);
                    },
                });
                return {successful: true, value};
            } catch (e) {
                return {successful: false, error: String((e as Error)?.message || e)};
            }
        },
        tryEvaluate: (expression: string, context?: any) => {
            const res = dv.evaluate(expression, context);
            return res.successful ? res.value : undefined;
        },
        evaluateInline: (expression: string, origin: string) => {
            const page = resolvePage(pages, origin);
            return dv.evaluate(expression, page || {});
        },
        table: (headers: any[], rows: any[]) => {
            const hs = toList(headers);
            const rs = toList(rows);
            const head = hs.map(h => `<th>${renderValue(h)}</th>`).join("");
            const body = rs.map(row => {
                const cells = Array.isArray(row) || (row && typeof row === "object" && typeof row[Symbol.iterator] === "function")
                    ? toList(row)
                    : (row && typeof row === "object" ? hs.map(h => getPathValue(row, String(h))) : [row]);
                return `<tr>${cells.map(c => `<td>${renderValue(c)}</td>`).join("")}</tr>`;
            }).join("");
            push(`<table class="syfe-dvjs-table">${head ? `<thead><tr>${head}</tr></thead>` : ""}<tbody>${body}</tbody></table>`);
        },
        list: (items: any[]) => {
            const rs = toList(items);
            push(`<ul class="syfe-dvjs-list">${rs.map(item => `<li>${renderValue(item)}</li>`).join("")}</ul>`);
        },
        taskList: (tasks: any[]) => {
            const list: any[] = [];
            const flatten = (v: any) => {
                if (v == null || typeof v === "string") {
                    if (v != null) list.push(v);
                    return;
                }
                if (Array.isArray(v) || (typeof v === "object" && typeof v[Symbol.iterator] === "function")) {
                    toList(v).forEach(flatten);
                } else if (typeof v === "object" && v.tasks) flatten(v.tasks);
                else list.push(v);
            };
            flatten(tasks);
            if (!list.length) {
                push(`<div class="syfe-dvjs-empty">没有任务</div>`);
                return;
            }
            push(`<ul class="syfe-dvjs-tasks">${list.map(t => {
                const done = t.done === true || t.completed === true || t.status === "done";
                const text = t.text ?? t.title ?? String(t);
                const path = String(t.path || t.file?.path || "");
                const line = Number(t.line) || 0;
                const label = path ? linkHTML(path, String(text), line) : esc(text);
                return `<li class="syfe-dvjs-task${done ? " is-done" : ""}"><span class="syfe-dvjs-check">${done ? "☑" : "☐"}</span>${label}</li>`;
            }).join("")}</ul>`);
        },
        header: (level: number, text: any) => {
            const lv = Math.min(6, Math.max(1, Number(level) || 2));
            push(`<h${lv} class="syfe-dvjs-h">${renderValue(text)}</h${lv}>`);
        },
        paragraph: (text: any) => {
            push(`<div class="syfe-dvjs-p">${renderValue(text).replace(/\n/g, "<br>")}</div>`);
        },
        span: (text: any) => {
            push(`<span class="syfe-dvjs-span">${renderValue(text)}</span>`);
        },
        el: (tag: string, text?: any, opts?: any) => {
            const safeTag = /^[a-z][a-z0-9-]*$/i.test(String(tag || "")) ? String(tag).toLowerCase() : "div";
            const cls = opts?.cls ? ` class="${escAttr(opts.cls)}"` : "";
            push(`<${safeTag}${cls}>${renderValue(text)}</${safeTag}>`);
        },
        date: (input?: any) => makeDvDate(input),
        duration: (input?: any) => makeDvDuration(input),
        markdownTable: (headers: any[], rows: any[][]) => {
            const cell = (v: any) => String(v == null ? "" : typeof v === "object" && v.__dvLink ? `[[${v.path}|${v.display || basename(v.path)}]]` : Array.isArray(v) ? v.join(", ") : v)
                .replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
            const head = toList(headers).map(cell);
            const lines = [
                `| ${head.join(" | ")} |`,
                `| ${head.map(() => "---").join(" | ")} |`,
            ];
            for (const row of toList(rows)) {
                const rowList = typeof row === "string" || typeof row === "number" || typeof row === "boolean"
                    ? [row]
                    : toList(row);
                lines.push(`| ${rowList.map(cell).join(" | ")} |`);
            }
            return {__dvMarkdown: true, value: lines.join("\n"), toString: () => lines.join("\n")};
        },
        markdownList: (items: any[]) => {
            const value = toList(items).map(item => `- ${String(item == null ? "" : item).replace(/\r?\n/g, " ")}`).join("\n");
            return {__dvMarkdown: true, value, toString: () => value};
        },
        markdownTaskList: (tasks: any[]) => {
            const value = toList(tasks).map((task: any) => {
                const done = typeof task === "string" ? /^\[[xX]\]/.test(task) : !!task?.done;
                const text = typeof task === "string" ? task.replace(/^\[[ xX]\]\s*/, "") : String(task?.text ?? task ?? "");
                return `- [${done ? "x" : " "}] ${text.replace(/\r?\n/g, " ")}`;
            }).join("\n");
            return {__dvMarkdown: true, value, toString: () => value};
        },
        markdownCode: (lang: string, code: any) => {
            const fence = String(code ?? "").includes("```") ? "````" : "```";
            const value = `${fence}${String(lang || "")}\n${String(code ?? "")}\n${fence}`;
            return {__dvMarkdown: true, value, toString: () => value};
        },
        query: (source: string, _origin?: string) => {
            try {
                const res = runPropertyQuery(String(source || ""), scan as any);
                return {headers: res.headers, values: res.rows.map(row => row.cells), successful: true, type: res.query.kind};
            } catch (e) {
                return {headers: [], values: [], successful: false, error: String((e as Error)?.message || e)};
            }
        },
        execute: (source: string) => {
            try {
                const res = runPropertyQuery(String(source || ""), scan as any);
                push(queryResultHTML(res));
                return true;
            } catch (e) {
                push(`<div class="syfe-dvjs-empty">查询失败：${esc((e as Error)?.message || e)}</div>`);
                return false;
            }
        },
        sectionLink: (path: string, section: string, display?: string) => ({
            __dvLink: true,
            path: String(path || ""),
            display: String(display || section || basename(String(path || ""))),
        }) as DvLink,
        blockLink: (path: string, block: string, display?: string) => ({
            __dvLink: true,
            path: String(path || ""),
            display: String(display || block || basename(String(path || ""))),
        }) as DvLink,
        luxon: {
            DateTime: {
                fromISO: (s: string) => makeDvDate(s),
                fromFormat: (s: string) => makeDvDate(s),
                fromMillis: (ms: number) => makeDvDate(new Date(ms)),
                local: () => makeDvDate(new Date()),
                utc: () => makeDvDate(new Date()),
                now: () => makeDvDate(new Date()),
            },
            Duration: {
                fromMillis: (ms: number) => makeDvDuration(ms),
                fromObject: (obj: any) => makeDvDuration(obj),
            },
        },
        fileLink: (path: string, _embed?: boolean, display?: string) => ({
            __dvLink: true,
            path: String(path || ""),
            display: String(display || basename(String(path || ""))),
        }) as DvLink,
        io: {
            load: async (path: string) => {
                try {
                    return await readTextFile(resolveIoPath(path));
                } catch {
                    return "";
                }
            },
            exists: async (path: string) => {
                try {
                    await readTextFile(resolveIoPath(path));
                    return true;
                } catch {
                    return false;
                }
            },
            normalize: (path: string) => String(path || "").replace(/^\/+/, "").replace(/\\/g, "/"),
            csv: async (path: string) => {
                try {
                    const text = await readTextFile(resolveIoPath(path));
                    const rows = parseCsvText(text);
                    if (!rows.length) return DvArray.from([]);
                    const headers = rows[0].map(h => h.trim());
                    const objs = rows.slice(1).map(cols => {
                        const obj: Record<string, string> = {};
                        headers.forEach((h, idx) => {
                            if (h) obj[h] = cols[idx] ?? "";
                        });
                        return obj;
                    });
                    return DvArray.from(objs);
                } catch {
                    return DvArray.from([]);
                }
            },
            json: async (path: string) => {
                try {
                    return JSON.parse(await readTextFile(resolveIoPath(path)));
                } catch {
                    return null;
                }
            },
        },
    };

    // dv.view("views/foo") / dv.view("views/foo.js", input)：执行 vault 内的 JS 视图文件
    dv.view = async (viewPath: string, input?: any): Promise<boolean> => {
        const raw = String(viewPath || "").replace(/\\/g, "/").trim();
        if (!raw) return false;
        const withView = (p: string) => /\.js$/i.test(p) ? [p] : [`${p}/view.js`, `${p}.js`];
        const candidates: string[] = [];
        if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
            candidates.push(...withView(raw));
        } else {
            const clean = raw.replace(/^\.\/+/, "");
            candidates.push(...withView(`/data/${clean}`));
            if (options.currentPath) {
                const base = String(options.currentPath).replace(/\\/g, "/").replace(/\/[^/]*$/, "");
                candidates.push(...withView(`${base}/${clean}`));
            }
        }
        let code = "";
        let used = "";
        for (const cand of candidates) {
            try {
                code = await readTextFile(cand);
                if (code !== undefined && code !== null) {
                    used = cand;
                    break;
                }
            } catch {
                // 尝试下一个候选路径
            }
        }
        if (!used) {
            push(`<div class="syfe-dvjs-empty">找不到视图文件：${esc(raw)}</div>`);
            return false;
        }
        try {
            const AsyncViewFn = (new Function("return (async function(){}).constructor")()) as FunctionConstructor;
            await new AsyncViewFn("dv", "input", "console", String(code).replace(/^\s*```(?:js|javascript)?\s*\n?|\n?```\s*$/g, ""))(dv, input, consoleProxy);
            return true;
        } catch (e) {
            push(`<div class="syfe-dvjs-empty">视图执行失败：${esc((e as Error)?.message || e)}</div>`);
            return false;
        }
    };

    const consoleProxy = {
        log: (...args: any[]) => logs.push(args.map(a => typeof a === "string" ? a : renderValue(a).replace(/<[^>]+>/g, "")).join(" ")),
        info: (...args: any[]) => logs.push(args.map(a => typeof a === "string" ? a : String(a)).join(" ")),
        warn: (...args: any[]) => logs.push(`[warn] ${args.map(a => String(a)).join(" ")}`),
        error: (...args: any[]) => logs.push(`[error] ${args.map(a => String(a)).join(" ")}`),
    };

    // 注意：TS 会把 async 函数降级成普通函数，直接取 async function(){} 的 constructor 会拿到
// 同步 Function，导致脚本里的顶层 await 报错。用 new Function 在运行时取真正的 AsyncFunction。
    const AsyncFunction = (new Function("return (async function(){}).constructor")()) as FunctionConstructor;
    const timeoutMs = Math.max(1000, Number(options.timeoutMs) || 8000);
    let timer: number | undefined;
    try {
        const fn = new AsyncFunction("dv", "console", String(script || "").replace(/^\s*```(?:js|javascript)?\s*\n?|\n?```\s*$/g, ""));
        const ret = await Promise.race([
            fn(dv, consoleProxy),
            new Promise((_, reject) => {
                timer = window.setTimeout(() => reject(new Error(`脚本执行超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
            }),
        ]);
        if (ret !== undefined && ret !== null) {
            if (typeof ret === "string") {
                push(`<div class="syfe-dvjs-p">${esc(ret).replace(/\n/g, "<br>")}</div>`);
            } else if (Array.isArray(ret)) {
                dv.list(ret);
            } else {
                push(`<div class="syfe-dvjs-p">${renderValue(ret)}</div>`);
            }
        }
    } finally {
        if (timer) window.clearTimeout(timer);
    }
    return {html: outputs.join("\n") || `<div class="syfe-dvjs-empty">脚本执行完成，没有输出。</div>`, logs};
}