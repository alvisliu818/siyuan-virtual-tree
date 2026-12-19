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
    if (/^(?:\/data\/|\/conf\/|\/temp\/|\/storage\/|\/backup\/|\/history\/)/.test(s) || /^[A-Za-z]:\//.test(s) || s.startsWith("//")) return s;
    if (s.startsWith("/")) return `/data${s}`;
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
    if (typeof obj !== "object" && typeof obj !== "function") return undefined;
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

const DV_RESERVED_PROPS = new Set([
    "then", "toJSON", "inspect", "asymmetricMatch", "nodeType", "$$typeof", "constructor",
    "__proto__", "prototype", "toLocaleString", "hasOwnProperty", "isPrototypeOf", "propertyIsEnumerable",
]);

class DvArray<T = any> {
    private items: T[];
    [index: number]: T;

    constructor(items: T[] = []) {
        this.items = Array.isArray(items) ? items.slice() : [];
        return new Proxy(this, {
            get: (target, prop, receiver) => {
                if (typeof prop === "symbol") return Reflect.get(target, prop, receiver);
                if (typeof prop === "string" && /^\d+$/.test(prop)) return target.items[Number(prop)];
                if (prop === "constructor") return Array;
                if (prop in target) return Reflect.get(target, prop, receiver);
                if (DV_RESERVED_PROPS.has(prop)) return undefined;
                // DataArray 的字段代理：arr.file.name 等价于 arr.to("file.name")
                return target.to(prop);
            },
        });
    }

    get values(): T[] {
        return this.items;
    }

    static from<S>(arr: Iterable<S> | ArrayLike<S> | any): DvArray<S> {
        if (arr == null) return new DvArray<S>([]);
        try {
            return new DvArray<S>(Array.from(arr as any));
        } catch {
            return new DvArray<S>([arr as S]);
        }
    }

    static wrap<S>(arr: Iterable<S> | ArrayLike<S> | any): DvArray<S> {
        return DvArray.from(arr);
    }

    static isDataArray(v: any): boolean {
        return v instanceof DvArray;
    }

    toJSON(): T[] {
        return this.items.slice();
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

    findIndex(fn: (item: T, index: number) => any, fromIndex = 0): number {
        return this.items.findIndex((item, i) => i >= fromIndex && !!fn(item, i));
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

    distinct<U = T>(key?: (item: T, index: number) => U, comparator?: (a: U, b: U) => number): DvArray<T> {
        const out: T[] = [];
        const seen: U[] = [];
        const cmp = comparator || ((a: U, b: U) => compareVals(a, b));
        const keyFn = key || ((item: T) => item as unknown as U);
        this.items.forEach((item, i) => {
            const k = keyFn(item, i);
            if (!seen.some(v => cmp(v, k) === 0)) {
                seen.push(k);
                out.push(item);
            }
        });
        return new DvArray<T>(out);
    }

    join(sep = ", "): string {
        return this.items.map(v => (v == null ? "" : typeof v === "object" ? String((v as any).toString ? (v as any).toString() : JSON.stringify(v)) : String(v))).join(sep);
    }

    concat(...others: any[]): DvArray<any> {
        const extra: any[] = [];
        for (const o of others) {
            if (o instanceof DvArray) extra.push(...o.array());
            else if (Array.isArray(o)) extra.push(...o);
            else if (o && typeof o[Symbol.iterator] === "function" && typeof o !== "string") extra.push(...Array.from(o as Iterable<any>));
            else extra.push(o);
        }
        return new DvArray<any>([...this.items, ...extra]);
    }

    sort(cmpOrKey?: any, direction?: "asc" | "desc" | "ASC" | "DESC", comparator?: (a: any, b: any) => number): DvArray<T> {
        const arr = this.items.slice();
        const desc = String(direction || "asc").toLowerCase() === "desc";
        const cmp = comparator || compareVals;
        if (typeof cmpOrKey === "function" && direction === undefined && comparator === undefined && cmpOrKey.length >= 2) {
            arr.sort(cmpOrKey);
        } else if (typeof cmpOrKey === "function") {
            arr.sort((a, b) => cmp(cmpOrKey(a), cmpOrKey(b)) * (desc ? -1 : 1));
        } else if (cmpOrKey === undefined) {
            arr.sort((a, b) => cmp(a, b) * (desc ? -1 : 1));
        } else {
            const key = String(cmpOrKey);
            arr.sort((a, b) => cmp(getPathValue(a, key), getPathValue(b, key)) * (desc ? -1 : 1));
        }
        return new DvArray<T>(arr);
    }

    sortBy(key: any, direction: "asc" | "desc" = "asc"): DvArray<T> {
        return this.sort(key, direction);
    }

    sortInPlace(key?: any, direction?: "asc" | "desc", comparator?: (a: any, b: any) => number): DvArray<T> {
        const sorted = this.sort(key, direction, comparator).array();
        this.items.length = 0;
        this.items.push(...sorted);
        return this;
    }

    sortByInPlace(key: any, direction: "asc" | "desc" = "asc"): DvArray<T> {
        return this.sortInPlace(key, direction);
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

    /** 把每个元素按字段展开并合并一层，等价于 Dataview 的 arr.field。 */
    to(key: any): DvArray<any> {
        const keyFn = typeof key === "function" ? key : (x: any) => getPathValue(x, String(key));
        const out: any[] = [];
        for (const item of this.items) {
            const v = keyFn(item);
            if (v instanceof DvArray) out.push(...v.array());
            else if (Array.isArray(v)) out.push(...v);
            else if (v !== undefined) out.push(v);
        }
        return new DvArray<any>(out);
    }

    /** 取字段但不展开。 */
    into(key: any): DvArray<any> {
        const keyFn = typeof key === "function" ? key : (x: any) => getPathValue(x, String(key));
        return new DvArray<any>(this.items.map(item => keyFn(item)));
    }

    lwrap<U>(items: U[]): DvArray<U> {
        return new DvArray<U>(items);
    }

    mutate(fn: (item: T, index: number, arr: T[]) => void): DvArray<T> {
        this.items.forEach((item, i) => fn(item, i, this.items));
        return this;
    }

    none(fn: (item: T, index: number) => any): boolean {
        return !this.items.some((item, i) => !!fn(item, i));
    }

    supergroup(fn: any): DvArray<{key: any; rows: DvArray<T>}> {
        return this.groupBy(fn);
    }

    groupBy<U = any>(fn: any, comparator?: (a: U, b: U) => number): DvArray<{key: U; rows: DvArray<T>}> {
        if (!this.items.length) return new DvArray<{key: U; rows: DvArray<T>}>([]);
        const keyFn = typeof fn === "function" ? fn : (x: any) => getPathValue(x, String(fn));
        const cmp = comparator || compareVals;
        const sorted = this.items.slice().sort((a, b) => cmp(keyFn(a) as U, keyFn(b) as U));
        const result: Array<{key: U; rows: DvArray<T>}> = [];
        let currentKey = keyFn(sorted[0]) as U;
        let currentRows: T[] = [sorted[0]];
        for (let i = 1; i < sorted.length; i++) {
            const nextKey = keyFn(sorted[i]) as U;
            if (cmp(currentKey, nextKey) !== 0) {
                result.push({key: currentKey, rows: new DvArray<T>(currentRows)});
                currentKey = nextKey;
                currentRows = [sorted[i]];
            } else {
                currentRows.push(sorted[i]);
            }
        }
        result.push({key: currentKey, rows: new DvArray<T>(currentRows)});
        return new DvArray<{key: U; rows: DvArray<T>}>(result);
    }

    groupIn<U = any>(fn: any, comparator?: (a: U, b: U) => number): DvArray<any> {
        const keyFn = typeof fn === "function" ? fn : (x: any) => getPathValue(x, String(fn));
        const first = this.items[0];
        if (first && typeof first === "object" && !Array.isArray(first) && "key" in (first as any) && "rows" in (first as any)) {
            return this.map((group: any) => ({
                key: group.key,
                rows: (group.rows instanceof DvArray ? group.rows : DvArray.from(group.rows)).groupIn(keyFn, comparator),
            }));
        }
        return this.groupBy(keyFn, comparator) as any;
    }

    indexOf(value: T, fromIndex = 0): number {
        return this.findIndex((item) => compareVals(item, value) === 0, fromIndex);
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

    /** 递归展开嵌套（如 task.subtasks），返回所有有子节点的元素。 */
    expand(key: any): DvArray<any> {
        const out: any[] = [];
        const queue: any[] = this.items.slice();
        const keyFn = typeof key === "function" ? key : (x: any) => getPathValue(x, String(key));
        while (queue.length) {
            const next = queue.pop();
            if (next === null || next === undefined) continue;
            const children = keyFn(next);
            if (children === null || children === undefined) continue;
            if (children instanceof DvArray) children.array().forEach(v => queue.push(v));
            else if (Array.isArray(children)) children.forEach(v => queue.push(v));
            else queue.push(children);
            out.push(next);
        }
        return new DvArray<any>(out);
    }

    distinctValues<U = T>(key?: (item: T, index: number) => U, comparator?: (a: U, b: U) => number): U[] {
        const out: U[] = [];
        const seen: U[] = [];
        const cmp = comparator || compareVals;
        const keyFn = key || ((item: T) => item as unknown as U);
        this.items.forEach((item, i) => {
            const k = keyFn(item, i);
            if (!seen.some(v => cmp(v, k) === 0)) {
                seen.push(k);
                out.push(k);
            }
        });
        return out;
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
        return this.items.map(v => (v == null ? "" : typeof v === "object" ? String((v as any).toString ? (v as any).toString() : JSON.stringify(v)) : String(v))).join(", ");
    }
}

interface DvLink {
    __dvLink: true;
    path: string;
    display: string;
    embed: boolean;
    type: "file" | "header" | "block";
    subpath?: string;
    line?: number;
    markdown: () => string;
    withDisplay: (display: string) => DvLink;
    toEmbed: () => DvLink;
    fromEmbed: () => DvLink;
    toString: () => string;
}

function makeDvLink(path: string, display?: string, opts: {embed?: boolean; subpath?: string; line?: number; type?: "file" | "header" | "block"} = {}): DvLink {
    let base = String(path ?? "").replace(/\\/g, "/").trim();
    let subpath = opts.subpath || "";
    if (!subpath && base.includes("#")) {
        const idx = base.indexOf("#");
        subpath = base.slice(idx);
        base = base.slice(0, idx);
    }
    const type: "file" | "header" | "block" = opts.type || (subpath ? (subpath.startsWith("#^") ? "block" : "header") : "file");
    const show = display !== undefined && display !== null ? String(display) : basename(base) || base;
    const link: DvLink = {
        __dvLink: true,
        path: base,
        display: show,
        embed: !!opts.embed,
        type,
        subpath: subpath || undefined,
        line: opts.line,
        markdown: () => {
            const target = `${base}${subpath || ""}`;
            const shown = show && show !== basename(base) ? `|${show}` : "";
            return `${link.embed ? "!" : ""}[[${target}${shown}]]`;
        },
        withDisplay: (d: string) => makeDvLink(base, d, {embed: link.embed, subpath, line: opts.line, type}),
        toEmbed: () => makeDvLink(base, show, {embed: true, subpath, line: opts.line, type}),
        fromEmbed: () => makeDvLink(base, show, {embed: false, subpath, line: opts.line, type}),
        toString: () => (show && show !== basename(base) ? `${base}${subpath || ""}|${show}` : `${base}${subpath || ""}`),
    };
    return link;
}

function linkifyFieldValue(value: any): any {
    if (typeof value === "string") {
        const m = /^!?\[\[([^\[\]]+?)\]\]$/.exec(value.trim());
        if (m) {
            const [target, display] = m[1].split("|");
            return makeDvLink(target.trim(), display?.trim(), {embed: value.trim().startsWith("!")});
        }
        return value;
    }
    if (Array.isArray(value)) return value.map(linkifyFieldValue);
    return value;
}

function linkHTML(path: string, display: string, line = 0, subpath = ""): string {
    const attrs = line > 0 ? ` data-dv-line="${line}"` : "";
    const sub = subpath ? ` data-dv-sub="${escAttr(subpath)}"` : "";
    return `<a class="syfe-dvjs-link" data-dv-open="${escAttr(path)}"${attrs}${sub}>${esc(display || basename(path))}</a>`;
}

function makeTask(task: PropertyTask, path: string) {
    const tags = DvArray.from((task.tags || []).map(t => String(t).replace(/^#/, "")));
    return {
        text: task.text,
        status: task.done ? "x" : " ",
        checked: task.done,
        done: task.done,
        completed: task.done,
        completion: task.done ? new Date() : null,
        due: task.due,
        scheduled: task.scheduled,
        start: task.start,
        priority: task.priority,
        tags,
        etags: DvArray.from((task.tags || []).map(t => String(t).startsWith("#") ? String(t) : `#${t}`)),
        path,
        line: task.line,
        link: makeDvLink(path, task.text, {line: task.line}),
        children: DvArray.from([]),
        subtasks: DvArray.from([]),
        parent: undefined,
    };
}

function makePage(note: PropertyNote, currentPath?: string) {
    const name = basename(note.path);
    const fileLink: DvLink = makeDvLink(note.path, note.title || name);
    const pageTasks = DvArray.from((note.tasks || []).map(t => makeTask(t, note.path)));
    const aliasesRaw = String(note.fields?.aliases ?? note.fields?.alias ?? "");
    const aliases = aliasesRaw.split(/[,，]/).map(s => s.trim()).filter(Boolean);
    const outlinks = DvArray.from((note.links || []).map(link => makeDvLink(String(link))));
    const fieldValues: Record<string, any> = {};
    for (const [k, v] of Object.entries(note.fields || {})) fieldValues[k] = linkifyFieldValue(v);
    const tags = DvArray.from(note.tags || []);
    const etags = DvArray.from((note.tags || []).map(t => String(t).startsWith("#") ? String(t) : `#${t}`));
    const dayMatch = /\b(\d{4}-\d{2}-\d{2})\b/.exec(note.path);
    const file = {
        path: note.path,
        name,
        basename: name.replace(/\.[^.]+$/, ""),
        ext: (name.match(/\.([^.]+)$/)?.[1] || "").toLowerCase(),
        folder: dirname(note.path),
        link: fileLink,
        mtime: new Date(note.updatedMs || 0),
        ctime: new Date(note.updatedMs || 0),
        size: Number(note.fields?.size) || 0,
        day: dayMatch ? makeDvDate(dayMatch[1]) : null,
        tags,
        etags,
        aliases: DvArray.from(aliases),
        frontmatter: {...fieldValues},
        outlinks,
        links: outlinks,
        inlinks: DvArray.from([]),
        tasks: pageTasks,
        lists: DvArray.from([]),
        children: DvArray.from([]),
        parent: null,
        nameWithoutExt: name.replace(/\.[^.]+$/, ""),
    };
    const tasks = file.tasks;
    const page: any = {
        ...(note.lists || {}),
        ...fieldValues,
        file,
        title: note.title,
        tags,
        etags,
        path: note.path,
        links: outlinks,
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
    if (isDvDateLike(val)) return esc(val.isValid === false ? "" : val.toFormat("yyyy-MM-dd"));
    if (isDvDurationLike(val)) return esc(val.toHuman ? val.toHuman() : String(val));
    if (val instanceof DvArray) return val.array().map(renderValue).filter(Boolean).join(", ");
    if (Array.isArray(val)) return val.map(renderValue).filter(Boolean).join(", ");
    if (val && val.__dvExternalLink) return `<a class="syfe-dvjs-link" href="${escAttr(val.url || val.href || "")}" target="_blank" rel="noopener noreferrer">${esc(val.display || val.url || val.href || "")}</a>`;
    if (val && val.__dvListPair) return `<span class="syfe-dvjs-listpair"><b>${renderValue(val.key)}</b>: ${renderValue(val.value)}</span>`;
    if (val && val.__dvHtml) return String(val.value ?? "");
    if (val && val.__dvLink) return linkHTML(String(val.path || ""), String(val.display || ""), Number(val.line) || 0, String(val.subpath || ""));
    if (val && val.__dvMarkdown) return renderDvMarkdown(String(val.value ?? ""));
    if (val && val.file && val.file.path) return linkHTML(String(val.file.path), String(val.title || val.file.name || ""), 0);
    if (val && typeof val.toFormat === "function") return esc(val.toFormat("yyyy-MM-dd"));
    if (val && typeof val.path === "string") return linkHTML(val.path, String(val.title || basename(val.path)), Number(val.line) || 0);
    if (typeof val === "object") {
        try {
            return esc(JSON.stringify(val));
        } catch {
            return esc(String(val));
        }
    }
    return esc(String(val));
}

function isDvDateLike(v: any): boolean {
    return !!(v && typeof v === "object" && typeof v.toISODate === "function" && typeof v.toFormat === "function");
}

function isDvDurationLike(v: any): boolean {
    return !!(v && typeof v === "object" && v.__dvDuration);
}

function parseDateInput(input: any): Date {
    if (input === null || input === undefined || input === "") return new Date(NaN);
    if (input instanceof Date) return new Date(input.getTime());
    if (typeof input === "number") return new Date(input);
    if (isDvDateLike(input)) return new Date(Number(input.toMillis()));
    if (typeof input === "string") {
        const s = input.trim();
        let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(s);
        if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
        m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(?:\.(\d{1,3}))?)?$/.exec(s);
        if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] || 0), Number((m[7] || "0").padEnd(3, "0")));
        return new Date(Date.parse(s.replace(" ", "T")));
    }
    const d = new Date(input);
    return new Date(d.getTime());
}

function isoWeekInfo(d: Date): {weekYear: number; weekNumber: number; weekday: number} {
    const t = new Date(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()));
    const dayNum = t.getUTCDay() || 7;
    t.setUTCDate(t.getUTCDate() + 4 - dayNum);
    const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
    const weekNo = Math.ceil((((t.getTime() - yearStart.getTime()) / 86400000) + 1) / 7);
    return {weekYear: t.getUTCFullYear(), weekNumber: weekNo, weekday: dayNum};
}

function addMonthsClamped(d: Date, months: number): Date {
    const nd = new Date(d.getTime());
    const day = nd.getDate();
    nd.setDate(1);
    nd.setMonth(nd.getMonth() + months);
    const maxDay = new Date(nd.getFullYear(), nd.getMonth() + 1, 0).getDate();
    nd.setDate(Math.min(day, maxDay));
    return nd;
}

function formatLuxonDateTime(d: Date, fmt: string, locale = "zh-CN"): string {
    if (Number.isNaN(d.getTime())) return "Invalid DateTime";
    const pad = (n: number, len = 2) => String(Math.abs(n)).padStart(len, "0");
    const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const MONTHS_S = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const DAYS_S = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    const wk = isoWeekInfo(d);
    const q = Math.floor(d.getMonth() / 3) + 1;
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? "+" : "-";
    const ah = pad(Math.floor(Math.abs(off) / 60));
    const am = pad(Math.abs(off) % 60);
    const ord = Math.ceil((d.getTime() - new Date(d.getFullYear(), 0, 1).getTime()) / 86400000) + 1;
    const tokens: Record<string, string> = {
        yyyy: String(d.getFullYear()), yy: pad(d.getFullYear() % 100),
        y: String(d.getFullYear()), yyy: pad(d.getFullYear() % 1000, 3),
        MMMM: MONTHS[d.getMonth()], MMM: MONTHS_S[d.getMonth()], MM: pad(d.getMonth() + 1), M: String(d.getMonth() + 1),
        LLLL: MONTHS[d.getMonth()], LLL: MONTHS_S[d.getMonth()], LL: pad(d.getMonth() + 1), L: String(d.getMonth() + 1),
        dd: pad(d.getDate()), d: String(d.getDate()),
        EEEE: DAYS[d.getDay()], EEE: DAYS_S[d.getDay()], E: String(d.getDay() || 7), c: String(d.getDay() || 7), ccc: DAYS_S[d.getDay()], cccc: DAYS[d.getDay()],
        HH: pad(d.getHours()), H: String(d.getHours()), hh: pad(d.getHours() % 12 || 12), h: String(d.getHours() % 12 || 12),
        mm: pad(d.getMinutes()), m: String(d.getMinutes()), ss: pad(d.getSeconds()), s: String(d.getSeconds()),
        SSS: pad(d.getMilliseconds(), 3), SS: pad(Math.floor(d.getMilliseconds() / 10)), S: String(Math.floor(d.getMilliseconds() / 100)),
        a: d.getHours() < 12 ? "AM" : "PM", aaa: d.getHours() < 12 ? "AM" : "PM",
        ZZZZ: `GMT${sign}${pad(Math.floor(Math.abs(off) / 60))}:${am}`, ZZZ: `UTC${sign}${pad(Math.floor(Math.abs(off) / 60))}:${am}`,
        ZZ: `${sign}${ah}:${am}`, Z: `${sign}${ah}${am}`, z: Intl.DateTimeFormat().resolvedOptions().timeZone || "local",
        W: String(wk.weekNumber), WW: pad(wk.weekNumber), q: String(q), qq: pad(q),
        n: String(d.getMonth() + 1), nn: pad(d.getMonth() + 1), N: String(d.getMonth() + 1), NN: pad(d.getMonth() + 1),
        o: String(ord), oo: pad(ord, 3),
        x: String(d.getTime()), X: String(Math.floor(d.getTime() / 1000)),
        k: String(d.getHours() || 24), kk: pad(d.getHours() || 24),
        u: String(d.getFullYear() % 10000), uu: String(d.getFullYear()).slice(-2),
    };
    let out = "";
    const src = String(fmt || "yyyy-MM-dd");
    for (let i = 0; i < src.length;) {
        if (src[i] === "'") {
            const end = src.indexOf("'", i + 1);
            if (end > i + 1) { out += src.slice(i + 1, end); i = end + 1; continue; }
        }
        const rest = src.slice(i);
        const m = /^(yyyy|yyy|yy|y|MMMM|MMM|MM|M|LLLL|LLL|LL|L|dd|d|EEEE|EEE|EE|E|cccc|ccc|c|HH|H|hh|h|mm|m|ss|s|SSS|SS|S|aaa|aa|a|ZZZZ|ZZZ|ZZ|Z|WW|W|qq|q|nn|n|NN|N|ooo|oo|o|xxx|xx|x|X|kk|k|uuuu|uu|u)/.exec(rest);
        if (m && tokens[m[1]] !== undefined) { out += tokens[m[1]]; i += m[1].length; }
        else { out += src[i]; i++; }
    }
    return out;
}

function makeDvDate(input?: any, opts: {zone?: string} = {}): any {
    const d = parseDateInput(input);
    const valid = !Number.isNaN(d.getTime());
    const pad = (n: number) => String(n).padStart(2, "0");
    const wrap = (date: Date) => makeDvDate(date, opts);
    const invalid = () => makeDvDate("invalid", opts);
    const startOf = (unit: string, o?: {weekStartsOn?: number}) => {
        if (!valid) return invalid();
        const u = String(unit || "").toLowerCase().replace(/s$/, "");
        const nd = new Date(d.getTime());
        if (u === "year") { nd.setMonth(0, 1); nd.setHours(0, 0, 0, 0); }
        else if (u === "quarter") { nd.setMonth(Math.floor(nd.getMonth() / 3) * 3, 1); nd.setHours(0, 0, 0, 0); }
        else if (u === "month") { nd.setDate(1); nd.setHours(0, 0, 0, 0); }
        else if (u === "week") {
            const startDay = o?.weekStartsOn ?? 1;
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
    const endOf = (unit: string, o?: {weekStartsOn?: number}) => {
        if (!valid) return invalid();
        const u = String(unit || "").toLowerCase().replace(/s$/, "");
        const nd = startOf(u, o).date as Date;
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
    const addDuration = (obj: any, sign = 1) => {
        if (!valid) return invalid();
        if (typeof obj === "number") return wrap(new Date(d.getTime() + obj * sign));
        if (obj && obj.__dvDuration) return wrap(new Date(d.getTime() + Number(obj.toMillis()) * sign));
        if (obj && typeof obj.toMillis === "function") return wrap(new Date(d.getTime() + Number(obj.toMillis()) * sign));
        const o = obj && typeof obj.toObject === "function" ? obj.toObject() : (obj || {});
        let nd = new Date(d.getTime());
        const years = Number(o.years ?? o.year ?? 0) * sign;
        const quarters = Number(o.quarters ?? o.quarter ?? 0) * sign;
        const months = Number(o.months ?? o.month ?? 0) * sign;
        const weeks = Number(o.weeks ?? o.week ?? 0) * sign;
        const days = Number(o.days ?? o.day ?? 0) * sign;
        const totalMonths = years * 12 + quarters * 3 + months;
        if (totalMonths) nd = addMonthsClamped(nd, totalMonths);
        if (weeks || days) nd.setDate(nd.getDate() + weeks * 7 + days);
        const ms = (Number(o.hours ?? o.hour ?? 0) * 3600000 + Number(o.minutes ?? o.minute ?? 0) * 60000 + Number(o.seconds ?? o.second ?? 0) * 1000 + Number(o.milliseconds ?? o.millisecond ?? 0)) * sign;
        if (ms) nd = new Date(nd.getTime() + ms);
        return wrap(nd);
    };
    const toISO = (o?: {includeOffset?: boolean; suppressMilliseconds?: boolean}) => {
        if (!valid) return null as any;
        const inc = o?.includeOffset !== false;
        const base = `${pad(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${o?.suppressMilliseconds ? "" : "." + String(d.getMilliseconds()).padStart(3, "0")}`;
        if (!inc) return base;
        const off = -d.getTimezoneOffset();
        const sign = off >= 0 ? "+" : "-";
        return `${base}${sign}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
    };
    const diff = (other: any, unitOrUnits?: string | string[], _opts?: any) => {
        const od = parseDateInput(other);
        return makeDvDuration(valid && !Number.isNaN(od.getTime()) ? d.getTime() - od.getTime() : NaN, {requestedUnits: unitOrUnits});
    };
    const api: any = {
        date: d,
        get isValid() { return valid; },
        get invalidReason() { return valid ? null : "invalid input"; },
        get year() { return d.getFullYear(); },
        get month() { return d.getMonth() + 1; },
        get day() { return d.getDate(); },
        get hour() { return d.getHours(); },
        get minute() { return d.getMinutes(); },
        get second() { return d.getSeconds(); },
        get millisecond() { return d.getMilliseconds(); },
        get weekday() { return d.getDay() === 0 ? 7 : d.getDay(); },
        get localWeekday() { return d.getDay() === 0 ? 7 : d.getDay(); },
        get weekdayShort() { return ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][(d.getDay() || 7) - 1]; },
        get weekdayLong() { return ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday"][(d.getDay() || 7) - 1]; },
        get weekNumber() { return valid ? isoWeekInfo(d).weekNumber : NaN; },
        get localWeekNumber() { return valid ? isoWeekInfo(d).weekNumber : NaN; },
        get weekYear() { return valid ? isoWeekInfo(d).weekYear : NaN; },
        get localWeekYear() { return valid ? isoWeekInfo(d).weekYear : NaN; },
        get quarter() { return Math.floor(d.getMonth() / 3) + 1; },
        get ordinal() { return valid ? Math.ceil((d.getTime() - new Date(d.getFullYear(), 0, 1).getTime()) / 86400000) + 1 : NaN; },
        get daysInMonth() { return valid ? new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate() : NaN; },
        get daysInYear() { return valid ? ((d.getFullYear() % 4 === 0 && d.getFullYear() % 100 !== 0) || d.getFullYear() % 400 === 0 ? 366 : 365) : NaN; },
        get offset() { return valid ? -d.getTimezoneOffset() : NaN; },
        get zoneName() { return (opts as any).zone || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"; },
        get zone() { return {zoneName: api.zoneName, offset: api.offset, isValid: valid}; },
        get monthShort() { return ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getMonth()]; },
        get monthLong() { return ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"][d.getMonth()]; },
        get isInDST() {
            if (!valid) return false;
            const jan = new Date(d.getFullYear(), 0, 1).getTimezoneOffset();
            const jul = new Date(d.getFullYear(), 6, 1).getTimezoneOffset();
            return d.getTimezoneOffset() < Math.max(jan, jul);
        },
        toISODate: () => valid ? `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` : null,
        toISOTime: (o?: {includeOffset?: boolean; suppressMilliseconds?: boolean}) => {
            if (!valid) return null;
            const base = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}${o?.suppressMilliseconds ? "" : "." + String(d.getMilliseconds()).padStart(3, "0")}`;
            if (o?.includeOffset === false) return base;
            const off = -d.getTimezoneOffset();
            return `${base}${off >= 0 ? "+" : "-"}${pad(Math.floor(Math.abs(off) / 60))}:${pad(Math.abs(off) % 60)}`;
        },
        toISO,
        toJSON: () => toISO(),
        toSQL: () => valid ? `${api.toISODate()} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}.${String(d.getMilliseconds()).padStart(3, "0")}` : null,
        toSQLDate: () => api.toISODate(),
        toSQLTime: () => valid ? `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` : null,
        toMillis: () => d.getTime(),
        toSeconds: () => Math.floor(d.getTime() / 1000),
        toFormat: (fmt: string, o?: any) => valid ? formatLuxonDateTime(d, fmt, o?.locale || "zh-CN") : "Invalid DateTime",
        toString: () => valid ? toISO() : "Invalid DateTime",
        valueOf: () => d.getTime(),
        toObject: () => valid ? {year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), second: d.getSeconds(), millisecond: d.getMilliseconds()} : {},
        startOf,
        endOf,
        plus: (o: any) => addDuration(o, 1),
        minus: (o: any) => addDuration(o, -1),
        set: (values: {year?: number; month?: number; day?: number; hour?: number; minute?: number; second?: number; millisecond?: number} = {}) => {
            if (!valid) return invalid();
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
        diff,
        until: (other: any, unitOrUnits?: string | string[], o?: any) => makeDvInterval(api, makeDvDate(other), unitOrUnits, o),
        hasSame: (other: any, unit: string) => {
            const od = parseDateInput(other);
            const u = String(unit || "day").toLowerCase().replace(/s$/, "");
            return valid && !Number.isNaN(od.getTime()) && startOf(u).toMillis() === makeDvDate(od).startOf(u).toMillis();
        },
        equals: (other: any) => valid && parseDateInput(other).getTime() === d.getTime(),
        toLocal: () => wrap(new Date(d.getTime())),
        toUTC: () => makeDvDate(new Date(d.getTime()), {zone: "UTC"}),
        setZone: (_zone: string) => wrap(new Date(d.getTime())),
        setLocale: (_locale: string) => api,
        reconfigure: () => api,
        toLocaleString: (fmtOrOpts?: any, o?: any) => {
            if (!valid) return "Invalid DateTime";
            if (typeof fmtOrOpts === "string") return formatLuxonDateTime(d, fmtOrOpts, o?.locale || "zh-CN");
            const options = fmtOrOpts && typeof fmtOrOpts === "object" ? fmtOrOpts : {};
            try { return d.toLocaleString(o?.locale || "zh-CN", options); } catch { return d.toLocaleString(); }
        },
        toLocaleParts: (fmtOrOpts?: any, o?: any) => {
            if (!valid) return [];
            const options = fmtOrOpts && typeof fmtOrOpts === "object" ? fmtOrOpts : {year: "numeric", month: "2-digit", day: "2-digit"};
            try { return new Intl.DateTimeFormat(o?.locale || "zh-CN", options).formatToParts(d); } catch { return []; }
        },
        toRelative: (o?: {base?: any; locale?: string; style?: string; unit?: string; numeric?: string}) => {
            if (!valid) return null;
            const base = o?.base ? parseDateInput(o.base) : new Date();
            const diffMs = d.getTime() - base.getTime();
            const abs = Math.abs(diffMs);
            const rtf = (() => { try { return new Intl.RelativeTimeFormat(o?.locale || "zh-CN", {numeric: (o?.numeric as any) || "auto", style: (o?.style as any) || "long"}); } catch { return null; } })();
            const pick = (value: number, unit: Intl.RelativeTimeFormatUnit) => rtf ? rtf.format(value, unit) : `${Math.round(Math.abs(value))} ${unit}${value >= 0 ? " 后" : " 前"}`;
            let unit = o?.unit;
            if (!unit) {
                if (abs < 60000) unit = "second";
                else if (abs < 3600000) unit = "minute";
                else if (abs < 86400000) unit = "hour";
                else if (abs < 30 * 86400000) unit = "day";
                else if (abs < 365 * 86400000) unit = "month";
                else unit = "year";
            }
            const div: Record<string, number> = {millisecond: 1, second: 1000, minute: 60000, hour: 3600000, day: 86400000, week: 604800000, month: 30 * 86400000, year: 365 * 86400000};
            const key = String(unit).replace(/s$/, "");
            return pick(Math.round(diffMs / (div[key] || 1000)), key as Intl.RelativeTimeFormatUnit);
        },
        toRelativeCalendar: (o?: {base?: any; locale?: string}) => {
            if (!valid) return null;
            const base = o?.base ? parseDateInput(o.base) : new Date();
            const days = Math.round((startOf("day").toMillis() - makeDvDate(base).startOf("day").toMillis()) / 86400000);
            const locale = o?.locale || "zh-CN";
            try {
                const rtf = new Intl.RelativeTimeFormat(locale, {numeric: "auto"});
                if (days === 0) return rtf.format(0, "day");
                if (Math.abs(days) < 7) return rtf.format(days, "day");
                return rtf.format(Math.round(days / 7), "week");
            } catch { return days === 0 ? "今天" : days > 0 ? `${days} 天后` : `${-days} 天前`; }
        },
    };
    return api;
}

function makeDvInterval(start: any, end: any, _unit?: string | string[], _opts?: any): any {
    const s = isDvDateLike(start) ? start : makeDvDate(start);
    const e = isDvDateLike(end) ? end : makeDvDate(end);
    const ms = () => Number(e.toMillis()) - Number(s.toMillis());
    return {
        __dvInterval: true,
        start: s,
        end: e,
        isValid: s.isValid && e.isValid,
        toDuration: (unit?: string | string[]) => makeDvDuration(ms(), {requestedUnits: unit}),
        length: (unit: string) => makeDvDuration(ms()).as(unit),
        count: (unit: string) => Math.floor(makeDvDuration(ms()).as(unit)),
        isEmpty: () => ms() === 0,
        hasSame: (unit: string) => s.hasSame(e, unit),
        contains: (dt: any) => {
            const t = makeDvDate(dt).toMillis();
            return t >= s.toMillis() && t <= e.toMillis();
        },
        toISO: () => `${s.toISO()}/${e.toISO()}`,
        toString: () => `${s.toISO()} – ${e.toISO()}`,
    };
}

function makeDvDuration(input?: any, opts: {requestedUnits?: string | string[]} = {}): any {
    let ms = 0;
    if (typeof input === "number") ms = input;
    else if (typeof input === "string" && input.trim()) {
        const s = input.trim();
        const iso = /^([+-])?P(?:(\d+(?:\.\d+)?)Y)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)W)?(?:(\d+(?:\.\d+)?)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(s);
        if (iso) {
            const sign = iso[1] === "-" ? -1 : 1;
            ms = sign * ((Number(iso[2] || 0) * 31536000000) + (Number(iso[3] || 0) * 2592000000) + (Number(iso[4] || 0) * 604800000) + (Number(iso[5] || 0) * 86400000) + (Number(iso[6] || 0) * 3600000) + (Number(iso[7] || 0) * 60000) + (Number(iso[8] || 0) * 1000));
        } else {
            const unitMs: Record<string, number> = {
                y: 31536000000, year: 31536000000, years: 31536000000,
                q: 7776000000, quarter: 7776000000, quarters: 7776000000,
                mo: 2592000000, month: 2592000000, months: 2592000000, mth: 2592000000,
                w: 604800000, week: 604800000, weeks: 604800000,
                d: 86400000, day: 86400000, days: 86400000,
                h: 3600000, hour: 3600000, hours: 3600000,
                m: 60000, min: 60000, minute: 60000, minutes: 60000,
                s: 1000, sec: 1000, second: 1000, seconds: 1000, ms: 1,
            };
            let matched = false;
            for (const part of s.toLowerCase().split(/[\s,]+/).filter(Boolean)) {
                const m = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+))([a-z]+)$/.exec(part);
                if (m && unitMs[m[2]] !== undefined) {
                    ms += Number(m[1]) * unitMs[m[2]];
                    matched = true;
                }
            }
            if (!matched) ms = Number(s) || 0;
        }
    } else if (input && typeof input === "object") {
        if (typeof input.toMillis === "function") ms = Number(input.toMillis()) || 0;
        else {
            const units: Record<string, number> = {
                years: 31536000000, year: 31536000000, quarters: 7776000000, quarter: 7776000000,
                months: 2592000000, month: 2592000000, weeks: 604800000, week: 604800000,
                days: 86400000, day: 86400000, hours: 3600000, hour: 3600000,
                minutes: 60000, minute: 60000, seconds: 1000, second: 1000,
                milliseconds: 1, millisecond: 1,
            };
            for (const [k, v] of Object.entries(units)) ms += (Number((input as any)[k]) || 0) * v;
        }
    }
    const valid = !Number.isNaN(ms);
    const unitMap: Record<string, number> = {
        millisecond: 1, milliseconds: 1, ms: 1,
        second: 1000, seconds: 1000, s: 1000,
        minute: 60000, minutes: 60000, m: 60000,
        hour: 3600000, hours: 3600000, h: 3600000,
        day: 86400000, days: 86400000, d: 86400000,
        week: 604800000, weeks: 604800000, w: 604800000,
        month: 2592000000, months: 2592000000, mo: 2592000000,
        quarter: 7776000000, quarters: 7776000000,
        year: 31536000000, years: 31536000000, y: 31536000000,
    };
    const as = (unit: string): number => {
        const u = String(unit || "milliseconds").toLowerCase();
        return ms / (unitMap[u] || unitMap[u.replace(/s$/, "")] || 1);
    };
    const canonical = () => {
        const sign = ms < 0 ? -1 : 1;
        let rem = Math.abs(ms);
        const days = Math.floor(rem / 86400000); rem -= days * 86400000;
        const hours = Math.floor(rem / 3600000); rem -= hours * 3600000;
        const minutes = Math.floor(rem / 60000); rem -= minutes * 60000;
        const seconds = Math.floor(rem / 1000); rem -= seconds * 1000;
        const milliseconds = Math.round(rem);
        return {years: 0, quarters: 0, months: 0, weeks: 0, days: sign * days, hours: sign * hours, minutes: sign * minutes, seconds: sign * seconds, milliseconds: sign * milliseconds};
    };
    const sourceObj = input && typeof input === "object" && !(input instanceof Date) && !input.__dvDuration && typeof input.toMillis !== "function" ? (input as any) : null;
    const obj = () => {
        if (sourceObj) {
            const get = (...keys: string[]) => {
                for (const k of keys) if (sourceObj[k] !== undefined) return Number(sourceObj[k]) || 0;
                return 0;
            };
            return {
                years: get("years", "year"), quarters: get("quarters", "quarter"), months: get("months", "month"),
                weeks: get("weeks", "week"), days: get("days", "day"), hours: get("hours", "hour"),
                minutes: get("minutes", "minute"), seconds: get("seconds", "second"), milliseconds: get("milliseconds", "millisecond"),
            };
        }
        const c = canonical();
        return {
            years: 0, quarters: 0, months: 0, weeks: 0,
            days: c.days, hours: c.hours, minutes: c.minutes, seconds: c.seconds, milliseconds: c.milliseconds,
        };
    };
    const api: any = {
        __dvDuration: true,
        get isValid() { return valid; },
        get years() { return as("years"); },
        get quarters() { return as("quarters"); },
        get months() { return as("months"); },
        get weeks() { return as("weeks"); },
        get days() { return as("days"); },
        get hours() { return as("hours"); },
        get minutes() { return as("minutes"); },
        get seconds() { return as("seconds"); },
        get milliseconds() { return as("milliseconds"); },
        toMillis: () => ms,
        toSeconds: () => ms / 1000,
        toMinutes: () => ms / 60000,
        toHours: () => ms / 3600000,
        toDays: () => ms / 86400000,
        toWeeks: () => ms / 604800000,
        toMonths: () => ms / 2592000000,
        toYears: () => ms / 31536000000,
        as,
        get: (unit: string) => as(unit),
        toObject: obj,
        toJSON: () => obj(),
        toFormat: (fmt: string) => {
            const c = canonical();
            const pad = (n: number) => String(Math.abs(n)).padStart(2, "0");
            const map: Record<string, string> = {
                y: String(c.years), M: pad(c.months), w: String(c.weeks), d: String(c.days),
                h: pad(c.hours), m: pad(c.minutes), s: pad(c.seconds),
                S: String(Math.abs(c.milliseconds)).padStart(3, "0"),
            };
            return String(fmt || "d").replace(/(y+|M+|w+|d+|h+|m+|s+|S)/g, (tok) => {
                const key = tok[0] === "S" ? "S" : tok[0];
                const val = map[key] || "0";
                return tok.length > 1 && key !== "S" ? val.padStart(tok.length, "0") : val;
            });
        },
        toHuman: (o?: any) => {
            const c = canonical();
            const parts: string[] = [];
            const push = (n: number, label: string) => { if (n) parts.push(`${n} ${label}${Math.abs(n) === 1 ? "" : "s"}`); };
            push(c.days, "day"); push(c.hours, "hour"); push(c.minutes, "minute"); push(c.seconds, "second");
            if (!parts.length) parts.push(`${c.milliseconds} millisecond${Math.abs(c.milliseconds) === 1 ? "" : "s"}`);
            const out = parts.join(o?.separator || ", ");
            return o?.listStyle === "short" ? out.replace(/ days?/, "d").replace(/ hours?/, "h").replace(/ minutes?/, "m").replace(/ seconds?/, "s") : out;
        },
        toString: () => api.toHuman(),
        valueOf: () => ms,
        plus: (other: any) => makeDvDuration(ms + (typeof other === "number" ? other : makeDvDuration(other).toMillis())),
        minus: (other: any) => makeDvDuration(ms - (typeof other === "number" ? other : makeDvDuration(other).toMillis())),
        normalize: () => makeDvDuration(ms),
        shiftTo: (..._units: any[]) => makeDvDuration(ms),
        mapUnits: (_fn: any) => makeDvDuration(ms),
        reconfigure: () => api,
        toISO: () => {
            const c = canonical();
            const sign = ms < 0 ? "-" : "";
            const date = `${c.days ? `${Math.abs(c.days)}D` : ""}`;
            const time = `${c.hours || c.minutes || c.seconds || c.milliseconds ? "T" : ""}${c.hours ? `${Math.abs(c.hours)}H` : ""}${c.minutes ? `${Math.abs(c.minutes)}M` : ""}${c.seconds ? `${Math.abs(c.seconds)}S` : ""}`;
            return `${sign}P${date || (!time ? "T0S" : "")}${time}`;
        },
    };
    return api;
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

export function queryResultHTML(res: any): string {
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
    const wiki = /^\[\[([^\]|]+)(?:\|([^\]]+))?\]\]$/.exec(s);
    if (wiki) return makeDvLink(wiki[1].trim(), wiki[2]?.trim());
    if (/^\[[\s\S]*\]$|^\{[\s\S]*\}$/.test(s)) {
        try { return JSON.parse(s); } catch { /* 继续按普通字符串处理 */ }
    }
    if (/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2})?)?/.test(s)) return makeDvDate(s);
    if (/^[+-]?\d+(?:\.\d+)?\s*(?:y|mo|w|d|h|m|s|ms)(?:\s*[+-]?\d+(?:\.\d+)?\s*(?:y|mo|w|d|h|m|s|ms))*$/i.test(s)) return makeDvDuration(s);
    return s;
}

/** 递归把字符串解析成 Dataview 字面量（数组 / 对象逐层处理）。 */
function deepDvLiteral(value: any): any {
    if (typeof value === "string") return parseDvLiteral(value);
    if (value && typeof value === "object" && !isDvDateLike(value) && !isDvDurationLike(value) && !value.__dvLink) {
        if (Array.isArray(value)) return value.map(v => deepDvLiteral(v));
        if (value.constructor === Object) {
            const out: Record<string, any> = {};
            for (const [k, v] of Object.entries(value)) out[k] = deepDvLiteral(v);
            return out;
        }
    }
    return value;
}

function makeDvFuncsLegacy(): Record<string, (...args: any[]) => any> {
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
        let isEmbed = false;
        if (show === undefined && typeof embed === "string") show = embed;
        else if (typeof embed === "boolean") isEmbed = embed;
        return makeDvLink(str(path), str(show) || undefined, {embed: isEmbed});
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

function makeDvFuncs(): Record<string, (...args: any[]) => any> {
    const funcs = makeDvFuncsLegacy();
    const listOf = (value: any): any[] => value instanceof DvArray ? value.array() : Array.isArray(value) ? value.slice() : (value && typeof value[Symbol.iterator] === "function" && typeof value !== "string") ? Array.from(value) : value == null ? [] : [value];
    const str = (value: any): string => {
        if (value === null || value === undefined) return "";
        if (typeof value === "string") return value;
        if (isDvDateLike(value)) return value.isValid === false ? "" : value.toISODate();
        if (isDvDurationLike(value)) return value.toHuman();
        if (value && value.__dvLink) return value.display || basename(value.path);
        if (Array.isArray(value) || value instanceof DvArray) return listOf(value).map(str).join(", ");
        return String(value);
    };
    const truthy = (value: any): boolean => {
        if (value === null || value === undefined || value === false) return false;
        if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
        if (typeof value === "string") return value.length > 0;
        if (Array.isArray(value) || value instanceof DvArray) return listOf(value).length > 0;
        return true;
    };
    const keyFnOf = (fn: any) => typeof fn === "function" ? fn : (x: any) => getPathValue(x, String(fn));
    const normalizeText = (s: string): string => String(s ?? "").replace(/!?\[\[([^\]|]+)\|([^\]]+)\]\]/g, "$2").replace(/!?\[\[([^\]]+)\]\]/g, "$1").replace(/\*\*([^*]+)\*\*/g, "$1").replace(/[*_`]/g, "");
    const parseDate = (value: any): any => {
        if (isDvDateLike(value)) return value;
        if (value instanceof Date) return makeDvDate(value);
        return makeDvDate(value);
    };
    const cyrb53 = (text: string, seed = 0): number => {
        let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
        for (let i = 0; i < text.length; i++) {
            const ch = text.charCodeAt(i);
            h1 = Math.imul(h1 ^ ch, 2654435761);
            h2 = Math.imul(h2 ^ ch, 1597334677);
        }
        h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
        h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
        return 4294967296 * (2097151 & h2) + (h1 >>> 0);
    };
    Object.assign(funcs, {
        object: (...pairs: any[]) => {
            if (pairs.length % 2 !== 0) throw new Error("object() requires an even number of arguments");
            const out: Record<string, any> = {};
            for (let i = 0; i + 1 < pairs.length; i += 2) out[String(pairs[i])] = pairs[i + 1];
            return out;
        },
        list: (...items: any[]) => DvArray.from(items.length === 1 && (items[0] instanceof DvArray || Array.isArray(items[0]) || (items[0] && typeof items[0][Symbol.iterator] === "function" && typeof items[0] !== "string")) ? listOf(items[0]) : items),
        array: (...items: any[]) => funcs.list(...items),
        date: (value: any) => {
            if (value === null || value === undefined || value === "") return null;
            if (isDvDateLike(value)) return value;
            const d = makeDvDate(value);
            return d.isValid ? d : null;
        },
        dur: (value: any) => makeDvDuration(value),
        duration: (value: any) => makeDvDuration(value),
        number: (value: any) => {
            if (value === null || value === undefined) return null;
            if (typeof value === "number") return Number.isFinite(value) ? value : null;
            const m = /-?[0-9]+(?:\.[0-9]+)?/.exec(String(value));
            return m ? Number.parseFloat(m[0]) : null;
        },
        string: (value: any) => str(value),
        link: (path: any, displayOrEmbed?: any, embedOrUndefined?: any) => {
            if (path === null || path === undefined) return null;
            if (path && path.__dvLink) {
                if (typeof displayOrEmbed === "string") return path.withDisplay(displayOrEmbed);
                if (typeof displayOrEmbed === "boolean") return displayOrEmbed ? path.toEmbed() : path.fromEmbed();
                return path;
            }
            let display: string | undefined;
            let embed = false;
            if (typeof displayOrEmbed === "string") display = displayOrEmbed;
            else if (typeof displayOrEmbed === "boolean") embed = displayOrEmbed;
            if (typeof embedOrUndefined === "boolean") embed = embedOrUndefined;
            return makeDvLink(str(path), display, {embed});
        },
        embed: (path: any, displayOrEmbed?: any) => {
            if (path === null || path === undefined) return null;
            if (path && path.__dvLink) return typeof displayOrEmbed === "boolean" ? (displayOrEmbed ? path.toEmbed() : path.fromEmbed()) : path.toEmbed();
            return makeDvLink(str(path), typeof displayOrEmbed === "string" ? displayOrEmbed : undefined, {embed: true});
        },
        elink: (url: any, display?: any) => {
            if (url === null || url === undefined) return null;
            const u = str(url);
            return {__dvExternalLink: true, url: u, display: display === undefined || display === null ? u : str(display), toString: () => str(display ?? u)};
        },
        typeof: (value: any) => {
            if (value === null || value === undefined) return "null";
            if (value instanceof DvArray || Array.isArray(value)) return "array";
            if (isDvDateLike(value)) return "date";
            if (isDvDurationLike(value)) return "duration";
            if (value.__dvLink) return "link";
            if (value.__dvExternalLink || value.__dvHtml || value.__dvMarkdown) return "widget";
            return typeof value;
        },
        round: (value: any, digits: any = 0) => {
            const n = Number(value);
            if (!Number.isFinite(n)) return null;
            const mul = Math.pow(10, Math.max(0, Math.min(10, Number(digits) || 0)));
            return Math.round(n * mul) / mul;
        },
        trunc: (value: any) => Math.trunc(Number(value)),
        floor: (value: any) => Math.floor(Number(value)),
        ceil: (value: any) => Math.ceil(Number(value)),
        min: (...values: any[]) => {
            const arr = values.length === 1 && (values[0] instanceof DvArray || Array.isArray(values[0])) ? listOf(values[0]) : values;
            if (!arr.length) return null;
            return arr.slice(1).reduce((a, b) => compareVals(a, b) <= 0 ? a : b, arr[0]);
        },
        max: (...values: any[]) => {
            const arr = values.length === 1 && (values[0] instanceof DvArray || Array.isArray(values[0])) ? listOf(values[0]) : values;
            if (!arr.length) return null;
            return arr.slice(1).reduce((a, b) => compareVals(a, b) > 0 ? a : b, arr[0]);
        },
        minby: (arr: any, fn: any) => {
            const list = listOf(arr);
            if (!list.length) return null;
            const key = keyFnOf(fn);
            const filtered = list.filter(v => key(v) !== null && key(v) !== undefined);
            const src = filtered.length ? filtered : list;
            return src.reduce((a, b) => compareVals(key(a), key(b)) <= 0 ? a : b);
        },
        maxby: (arr: any, fn: any) => {
            const list = listOf(arr);
            if (!list.length) return null;
            const key = keyFnOf(fn);
            const filtered = list.filter(v => key(v) !== null && key(v) !== undefined);
            const src = filtered.length ? filtered : list;
            return src.reduce((a, b) => compareVals(key(a), key(b)) > 0 ? a : b);
        },
        sum: (values: any) => {
            if (values === null || values === undefined) return 0;
            if (!(values instanceof DvArray) && !Array.isArray(values)) return values;
            return listOf(values).reduce((a, b) => b === null || b === undefined ? a : (typeof a === "number" && typeof b === "number" ? a + b : a + b), 0);
        },
        product: (values: any) => {
            if (values === null || values === undefined) return 1;
            if (!(values instanceof DvArray) && !Array.isArray(values)) return values;
            return listOf(values).reduce((a, b) => b === null || b === undefined ? a : a * Number(b), 1);
        },
        average: (values: any) => {
            if (!(values instanceof DvArray) && !Array.isArray(values)) return values;
            const list = listOf(values);
            return list.length ? funcs.sum(list) / list.length : null;
        },
        mean: (values: any) => funcs.average(values),
        length: (value: any) => {
            if (value === null || value === undefined) return 0;
            if (value instanceof DvArray || Array.isArray(value) || typeof value === "string") return value.length;
            if (isDvDateLike(value) || isDvDurationLike(value)) return 0;
            if (typeof value === "object") return Object.keys(value).length;
            return 0;
        },
        contains: (haystack: any, needle: any): boolean => {
            if (haystack instanceof DvArray || Array.isArray(haystack)) return listOf(haystack).some(v => funcs.contains(v, needle));
            if (haystack && typeof haystack === "object" && !haystack.__dvLink) return Object.prototype.hasOwnProperty.call(haystack, String(needle)) || Object.values(haystack).some(v => funcs.contains(v, needle));
            if (typeof haystack === "string") return haystack.includes(str(needle));
            return compareVals(haystack, needle) === 0;
        },
        icontains: (haystack: any, needle: any): boolean => {
            const want = str(needle).toLocaleLowerCase();
            if (haystack instanceof DvArray || Array.isArray(haystack)) return listOf(haystack).some(v => funcs.icontains(v, needle));
            if (haystack && typeof haystack === "object") return Object.keys(haystack).some(k => k.toLocaleLowerCase().includes(want));
            return str(haystack).toLocaleLowerCase().includes(want);
        },
        econtains: (haystack: any, needle: any): boolean => {
            if (haystack instanceof DvArray || Array.isArray(haystack)) return listOf(haystack).some(v => compareVals(v, needle) === 0);
            if (typeof haystack === "string") return haystack.includes(str(needle));
            if (haystack && typeof haystack === "object") return Object.prototype.hasOwnProperty.call(haystack, String(needle));
            return compareVals(haystack, needle) === 0;
        },
        containsword: (hay: any, needle: any) => {
            if (hay === null || hay === undefined || needle === null || needle === undefined) return null;
            const n = str(needle).trim();
            if (!n) return true;
            const escaped = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            try { return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}($|[^\\p{L}\\p{N}_])`, "iu").test(str(hay)); } catch { return str(hay).toLocaleLowerCase().includes(n.toLocaleLowerCase()); }
        },
        extract: (object: any, ...keys: any[]) => {
            if (object === null || object === undefined) return null;
            if (object instanceof DvArray || Array.isArray(object)) return listOf(object).map(v => funcs.extract(v, ...keys));
            const out: Record<string, any> = {};
            for (const key of keys) out[String(key)] = getPathValue(object, String(key));
            return out;
        },
        sort: (list: any, fn?: any) => {
            if (list === null || list === undefined) return list;
            if (!(list instanceof DvArray) && !Array.isArray(list)) return list;
            const arr = listOf(list);
            if (typeof fn === "function") arr.sort((a, b) => compareVals(fn(a), fn(b)));
            else arr.sort(compareVals);
            return DvArray.from(arr);
        },
        reverse: (value: any) => {
            if (value === null || value === undefined) return value;
            if (typeof value === "string") return DvArray.from(value.split("").reverse());
            if (value instanceof DvArray || Array.isArray(value)) return DvArray.from(listOf(value).reverse());
            return value;
        },
        nonnull: (...args: any[]) => DvArray.from((args.length === 1 && (args[0] instanceof DvArray || Array.isArray(args[0])) ? listOf(args[0]) : args).filter(v => v !== null && v !== undefined)),
        firstvalue: (arr: any) => {
            const list = listOf(arr);
            return list.find(v => v !== null && v !== undefined) ?? null;
        },
        all: (...args: any[]) => {
            if (args.length === 1 && (args[0] instanceof DvArray || Array.isArray(args[0]))) return listOf(args[0]).every(truthy);
            if (args.length === 2 && (args[0] instanceof DvArray || Array.isArray(args[0])) && typeof args[1] === "function") return listOf(args[0]).every(v => truthy(args[1](v)));
            return args.every(truthy);
        },
        any: (...args: any[]) => {
            if (args.length === 1 && (args[0] instanceof DvArray || Array.isArray(args[0]))) return listOf(args[0]).some(truthy);
            if (args.length === 2 && (args[0] instanceof DvArray || Array.isArray(args[0])) && typeof args[1] === "function") return listOf(args[0]).some(v => truthy(args[1](v)));
            return args.some(truthy);
        },
        none: (...args: any[]) => !funcs.any(...args),
        join: (arr: any, sep?: any) => {
            if (arr instanceof DvArray || Array.isArray(arr)) return listOf(arr).map(str).join(sep === undefined || sep === null ? ", " : String(sep));
            return str(arr);
        },
        filter: (arr: any, fn: any) => {
            if (arr === null || arr === undefined) return null;
            const key = keyFnOf(fn);
            return DvArray.from(listOf(arr).filter(v => truthy(key(v))));
        },
        map: (arr: any, fn: any) => {
            if (arr === null || arr === undefined) return null;
            const key = keyFnOf(fn);
            return DvArray.from(listOf(arr).map((v, i) => key(v, i)));
        },
        flat: (arr: any, depth?: any) => {
            if (arr === null || arr === undefined) return null;
            const d = depth === undefined ? 1 : Number(depth);
            const flatten = (items: any[], n: number): any[] => {
                const out: any[] = [];
                for (const it of items) {
                    const inner = it instanceof DvArray ? it.array() : it;
                    if ((Array.isArray(it) || it instanceof DvArray) && n > 0) out.push(...flatten(listOf(inner), n - 1));
                    else out.push(it);
                }
                return out;
            };
            return DvArray.from(flatten(listOf(arr), d));
        },
        slice: (arr: any, start?: any, end?: any) => arr === null || arr === undefined ? null : (arr instanceof DvArray ? arr.slice(start, end) : DvArray.from(listOf(arr).slice(start, end))),
        unique: (arr: any) => arr === null || arr === undefined ? null : (arr instanceof DvArray ? arr.distinct() : DvArray.from(listOf(arr)).distinct()),
        reduce: (arr: any, fnOrOp: any, initial?: any) => {
            if (arr === null || arr === undefined) return null;
            const list = listOf(arr);
            if (!list.length) return null;
            if (typeof fnOrOp === "function") {
                return initial !== undefined ? list.reduce((a, b, i) => fnOrOp(a, b, i), initial) : list.reduce((a, b, i) => fnOrOp(a, b, i));
            }
            const op = String(fnOrOp);
            let value = initial !== undefined ? initial : list[0];
            const start = initial !== undefined ? 0 : 1;
            for (let i = start; i < list.length; i++) {
                if (list[i] === null || list[i] === undefined) continue;
                if (op === "+") value = value + list[i];
                else if (op === "-") value = value - list[i];
                else if (op === "*") value = value * list[i];
                else if (op === "/") value = value / list[i];
                else if (op === "&") value = String(value) + String(list[i]);
                else if (op === "|") value = String(value) + String(list[i]);
                else throw new Error("reduce supports '+', '-', '*', '/', '&', '|'");
            }
            return value;
        },
        regextest: (pattern: any, field: any) => {
            if (pattern === null || pattern === undefined || field === null || field === undefined) return false;
            try { return new RegExp(str(pattern)).test(str(field)); } catch { return false; }
        },
        regexmatch: (pattern: any, field: any) => {
            if (pattern === null || pattern === undefined || field === null || field === undefined) return false;
            try {
                let p = str(pattern);
                if (!p.startsWith("^") && !p.endsWith("$")) p = `^${p}$`;
                return !!str(field).match(new RegExp(p, "u"));
            } catch { return false; }
        },
        regexreplace: (field: any, pat: any, rep: any) => {
            if (field === null || field === undefined || pat === null || pat === undefined || rep === null || rep === undefined) return null;
            try { return str(field).replace(new RegExp(str(pat), "g"), str(rep)); } catch { return str(field); }
        },
        replace: (text: any, pattern: any, replacement: any) => {
            if (text === null || text === undefined || pattern === null || pattern === undefined || replacement === null || replacement === undefined) return null;
            return str(text).split(str(pattern)).join(str(replacement));
        },
        lower: (text: any) => text === null || text === undefined ? null : str(text).toLocaleLowerCase(),
        upper: (text: any) => text === null || text === undefined ? null : str(text).toLocaleUpperCase(),
        split: (text: any, delim: any, limit?: any) => {
            if (text === null || text === undefined || delim === null || delim === undefined) return null;
            let parts: string[];
            try { parts = str(text).split(new RegExp(str(delim)), limit === undefined ? undefined : Number(limit)); }
            catch { parts = str(text).split(str(delim), limit === undefined ? undefined : Number(limit)); }
            return DvArray.from(parts.map(p => p || ""));
        },
        startswith: (text: any, prefix: any) => text === null || text === undefined || prefix === null || prefix === undefined ? null : str(text).startsWith(str(prefix)),
        endswith: (text: any, suffix: any) => text === null || text === undefined || suffix === null || suffix === undefined ? null : str(text).endsWith(str(suffix)),
        padleft: (text: any, width: any, pad: any = " ") => text === null || text === undefined ? null : str(text).padStart(Math.max(0, Number(width) || 0), str(pad) || " "),
        padright: (text: any, width: any, pad: any = " ") => text === null || text === undefined ? null : str(text).padEnd(Math.max(0, Number(width) || 0), str(pad) || " "),
        substring: (text: any, start: any, end?: any) => text === null || text === undefined ? null : end === undefined ? str(text).substring(Number(start)) : str(text).substring(Number(start), Number(end)),
        truncate: (text: any, length: any, suffix: any = "...") => {
            if (text === null || text === undefined) return null;
            const s = str(text), n = Number(length) || 0, suf = suffix === null || suffix === undefined ? "" : str(suffix);
            return s.length > n - suf.length ? s.substring(0, Math.max(0, n - suf.length)) + suf : s;
        },
        default: (value: any, fallback: any) => value === null || value === undefined || value === "" ? fallback : value,
        ldefault: (value: any, fallback: any) => value === null || value === undefined ? fallback : value,
        choice: (condition: any, whenTrue: any, whenFalse: any) => truthy(condition) ? whenTrue : whenFalse,
        display: (value: any) => {
            if (value === null || value === undefined) return "";
            if (value instanceof DvArray || Array.isArray(value)) return listOf(value).map(v => funcs.display(v)).join(", ");
            if (typeof value === "string") return normalizeText(value);
            if (value.__dvLink) return value.display ? funcs.display(value.display) : basename(value.path);
            if (value.file) return value.title || value.file.name;
            if (isDvDateLike(value)) return value.isValid === false ? "" : value.toISODate();
            if (isDvDurationLike(value)) return value.toHuman();
            return str(value);
        },
        striptime: (date: any) => {
            if (date === null || date === undefined) return null;
            const d = parseDate(date);
            return d.isValid === false ? null : d.startOf("day");
        },
        dateformat: (date: any, fmt: any) => {
            if (date === null || date === undefined) return null;
            const d = parseDate(date);
            return d.isValid === false ? null : d.toFormat(str(fmt || "yyyy-MM-dd"));
        },
        durationformat: (duration: any, fmt: any) => duration === null || duration === undefined ? null : makeDvDuration(duration).toFormat(str(fmt || "d")),
        currencyformat: (num: any, currency: any = "USD") => {
            if (num === null || num === undefined) return null;
            try { return new Intl.NumberFormat("zh-CN", {style: "currency", currency: str(currency || "USD")}).format(Number(num)); }
            catch { return `${str(currency)} ${Number(num)}`; }
        },
        localtime: (date: any) => date === null || date === undefined ? null : parseDate(date).toLocal(),
        format: (value: any, fmt?: any) => fmt === undefined ? str(value) : str(fmt).replace(/\{\s*\d*\s*\}/g, () => str(value)),
        hash: (seed: any, textOrVariant?: any, variant?: any) => {
            const s = str(seed);
            if (typeof textOrVariant === "number") return cyrb53(s, textOrVariant);
            if (typeof textOrVariant === "string") return cyrb53(s + textOrVariant, variant === undefined ? 0 : Number(variant));
            return cyrb53(s);
        },
        meta: (value: any) => value && value.__dvLink ? ({display: value.display ?? null, embed: value.embed, path: value.path, subpath: value.subpath ?? null, type: value.type}) : value,
    });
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
        page.file.inlinks = DvArray.from(incoming);
    }
    const logs: string[] = [];
    const container = document.createElement("div");
    container.className = "syfe-dvjs-root";
    let activeTarget: HTMLElement = container;
    const push = (html: string) => {
        if (html) activeTarget.insertAdjacentHTML("beforeend", html);
    };
    const renderInto = (target: any, fn: () => any) => {
        if (!(target instanceof HTMLElement)) return fn();
        const prev = activeTarget;
        activeTarget = target;
        try { return fn(); } finally { activeTarget = prev; }
    };
    const components: any[] = [];
    const makeComponent = () => {
        const c: any = {
            loaded: false,
            register: (fn: () => any) => { fn(); return {}; },
            registerEvent: () => ({}),
            addChild: (child: any) => child,
            removeChild: (child: any) => child,
            load: () => { c.loaded = true; },
            unload: () => { c.loaded = false; },
            onload: () => {},
            onunload: () => {},
        };
        components.push(c);
        return c;
    };
    const dv: any = {
        container,
        component: makeComponent(),
        currentFilePath: options.currentPath || "",
        settings: {defaultDateFormat: "yyyy-MM-dd", defaultDateTimeFormat: "yyyy-MM-dd HH:mm"},
        pages: (source?: string) => DvArray.from(filterPages(pages, source)),
        page: (target: any, originFile?: string) => {
            if (target && target.__dvLink) return resolvePage(pages, String(target.path || ""));
            if (target && target.file?.path) return target;
            const found = resolvePage(pages, target == null ? "" : String(target));
            if (found || !originFile || target == null) return found;
            // 相对路径按来源文件目录再试一次（上游 dv.page(path, originFile) 语义）。
            const raw = String(target).replace(/\\/g, "/");
            if (!raw.startsWith("/") && !raw.startsWith(".")) {
                const rel = `${dirname(String(originFile).replace(/\\/g, "/"))}/${raw}`.replace(/^\/+/, "");
                return resolvePage(pages, rel);
            }
            return undefined;
        },
        current: () => (options.currentPath ? resolvePage(pages, options.currentPath) : undefined),
        pagePaths: (source?: string) => DvArray.from(filterPages(pages, source).map(p => String(p.file?.path || p.path || ""))),
        array: (arr: any) => DvArray.from(arr instanceof DvArray ? arr.array() : Array.isArray(arr) ? arr : (arr && typeof arr[Symbol.iterator] === "function" && typeof arr !== "string") ? Array.from(arr) : arr == null ? [] : [arr]),
        isArray: (raw: any) => Array.isArray(raw) || raw instanceof DvArray,
        isDataArray: (raw: any) => raw instanceof DvArray,
        compare: (a: any, b: any) => compareVals(a, b),
        equal: (a: any, b: any) => {
            if (a === b) return true;
            if (isDvDateLike(a) && isDvDateLike(b)) return a.toMillis() === b.toMillis();
            if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
            if (a instanceof DvArray) a = a.array();
            if (b instanceof DvArray) b = b.array();
            if (a && b && typeof a === "object" && typeof b === "object") {
                try { return JSON.stringify(a) === JSON.stringify(b); } catch { return false; }
            }
            return compareVals(a, b) === 0;
        },
        clone: (value: any) => cloneDvValue(value),
        parse: (value: string) => parseDvLiteral(value),
        literal: (value: any) => deepDvLiteral(value),
        load: (path: any, originFile?: string) => dv.io.load(path && path.__dvLink ? path.path : path, originFile),
        csv: (path: any, originFile?: string) => dv.io.csv(path && path.__dvLink ? path.path : path, originFile),
        normalize: (path: any, originFile?: string) => dv.io.normalize(path && path.__dvLink ? path.path : path, originFile),
        version: (() => {
            // 与上游 dataview 对齐的版本号（0.5.70）+ compare/satisfies（对应 compare-versions 包）。
            const current = "0.5.70";
            const currentParts = current.split(".").map(n => parseInt(n, 10) || 0);
            const parse = (v: string) => String(v || "").trim().replace(/^v/i, "").split(/[-+]/)[0]
                .split(".").map(n => parseInt(n, 10) || 0);
            const cmp = (a: number[], b: number[]) => {
                for (let i = 0; i < Math.max(a.length, b.length); i++) {
                    const d = (a[i] || 0) - (b[i] || 0);
                    if (d !== 0) return d > 0 ? 1 : -1;
                }
                return 0;
            };
            const compare = (op: string, ver: string) => {
                const c = cmp(currentParts, parse(ver));
                switch (String(op || "").trim()) {
                    case "<": return c < 0;
                    case "<=": return c <= 0;
                    case ">": return c > 0;
                    case ">=": return c >= 0;
                    case "=": case "==": case "===": return c === 0;
                    case "!=": case "!==": return c !== 0;
                    default: return false;
                }
            };
            const satisfiesClause = (clause: string) => {
                const tokens = clause.trim().replace(/\s+/g, " ").split(" ").filter(Boolean);
                for (const raw of tokens) {
                    const tok = raw.trim();
                    if (!tok || tok === "*" || tok.toLowerCase() === "x") continue;
                    const m = /^(\^|~|>=|<=|>|<|=)?\s*(.+)$/.exec(tok);
                    if (!m) continue;
                    const op = m[1] || "=";
                    const ver = parse(m[2]);
                    if (op === "^" || op === "~") {
                        if (cmp(currentParts, ver) < 0) return false;
                        const upper = ver.slice();
                        upper[op === "^" ? 0 : 1] = (upper[op === "^" ? 0 : 1] || 0) + 1;
                        for (let i = (op === "^" ? 1 : 2); i < upper.length; i++) upper[i] = 0;
                        if (cmp(currentParts, upper) >= 0) return false;
                    } else if (!compare(op, m[2])) {
                        return false;
                    }
                }
                return true;
            };
            const satisfies = (range: string) => String(range || "").split("||").some(part => satisfiesClause(part));
            return {current, major: currentParts[0], minor: currentParts[1], patch: currentParts[2], compare, satisfies};
        })(),
        func: makeDvFuncs(),
        evaluate: (expression: string, context?: any, originFile?: string) => {
            const expr = String(expression || "");
            const curPath = originFile || options.currentPath || "";
            const curPage = curPath ? resolvePage(pages, curPath) || {} : {};
            const ctx = Object.assign({}, curPage, context || {});
            try {
                const value = evalExpression(expr, {
                    field: (name: string): ExprValue => {
                        const v = getPathValue(ctx, name);
                        if (v === null || v === undefined) return null;
                        if (Array.isArray(v)) return v.map(x => String(x));
                        if (v instanceof DvArray) return v.array().map(x => String(x));
                        if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return v;
                        if (typeof v === "object" && typeof v.toISODate === "function") return v.toISODate();
                        if (v instanceof Date) return v.toISOString().slice(0, 10);
                        return String(v);
                    },
                });
                return {successful: true, value};
            } catch (err) {
                try {
                    const keys = new Set<string>(["dv"]);
                    for (const k of Object.keys(ctx || {})) if (/^[A-Za-z_$][\w$]*$/.test(k)) keys.add(k);
                    for (const k of Object.keys(dv.func || {})) if (/^[A-Za-z_$][\w$]*$/.test(k)) keys.add(k);
                    const vals = Array.from(keys).map(k => k === "dv" ? dv : (k in (dv.func || {}) ? dv.func[k] : ctx[k]));
                    const compiled = new Function(...Array.from(keys), `"use strict"; return (${expr});`);
                    return {successful: true, value: compiled.call(ctx, ...vals)};
                } catch (err2) {
                    return {successful: false, error: String((err2 as Error)?.message || (err as Error)?.message || err)};
                }
            }
        },
        tryEvaluate: (expression: string, context?: any, originFile?: string) => {
            const res = dv.evaluate(expression, context, originFile);
            return res.successful ? res.value : undefined;
        },
        evaluateInline: (expression: string, origin: string) => {
            const page = resolvePage(pages, origin);
            return dv.evaluate(expression, page || {}, origin);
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
        list: (items: any[], opts?: {cls?: string}) => {
            const rs = toList(items);
            push(`<ul class="syfe-dvjs-list${opts?.cls ? ` ${escAttr(opts.cls)}` : ""}">${rs.map(item => `<li>${renderValue(item)}</li>`).join("")}</ul>`);
        },
        // 上游默认 groupByFile=true；显式传 false 才平铺。
        taskList: (tasks: any[], groupByFile: boolean | string = true) => {
            const list: any[] = [];
            const flatten = (v: any) => {
                if (v == null || typeof v === "string") {
                    if (v != null) list.push(v);
                    return;
                }
                if (v instanceof DvArray || Array.isArray(v) || (typeof v === "object" && typeof v[Symbol.iterator] === "function")) {
                    toList(v).forEach(flatten);
                } else if (typeof v === "object" && v.tasks) flatten(v.tasks);
                else list.push(v);
            };
            flatten(tasks);
            if (!list.length) {
                push(`<div class="syfe-dvjs-empty">没有任务</div>`);
                return;
            }
            const taskHTML = (t: any) => {
                const done = t.done === true || t.completed === true || t.checked === true || t.status === "done" || t.status === "x" || t.status === "X";
                const text = t.text ?? t.title ?? String(t);
                const path = String(t.path || t.file?.path || t.link?.path || "");
                const line = Number(t.line) || 0;
                const label = path ? linkHTML(path, String(text), line) : esc(text);
                return `<li class="syfe-dvjs-task${done ? " is-done" : ""}"><span class="syfe-dvjs-check">${done ? "☑" : "☐"}</span>${label}</li>`;
            };
            if (groupByFile !== false) {
                const groups = new Map<string, any[]>();
                for (const t of list) {
                    const path = String(t?.path || t?.file?.path || t?.link?.path || "");
                    if (!groups.has(path)) groups.set(path, []);
                    groups.get(path)!.push(t);
                }
                const html = Array.from(groups.entries()).map(([path, items]) => {
                    const heading = path ? `<div class="syfe-dvjs-taskgroup">${linkHTML(path, basename(path))}</div>` : "";
                    return `${heading}<ul class="syfe-dvjs-tasks">${items.map(taskHTML).join("")}</ul>`;
                }).join("");
                push(html);
            } else {
                push(`<ul class="syfe-dvjs-tasks">${list.map(taskHTML).join("")}</ul>`);
            }
        },
        header: (level: number, text: any, _opts?: any) => {
            const lv = Math.min(6, Math.max(1, Number(level) || 2));
            push(`<h${lv} class="syfe-dvjs-h">${renderValue(text)}</h${lv}>`);
        },
        paragraph: (text: any, opts?: any) => {
            const cls = opts?.cls ? ` ${escAttr(opts.cls)}` : "";
            push(`<div class="syfe-dvjs-p${cls}">${renderValue(text).replace(/\n/g, "<br>")}</div>`);
        },
        span: (text: any, opts?: any) => {
            const cls = opts?.cls ? ` ${escAttr(opts.cls)}` : "";
            push(`<span class="syfe-dvjs-span${cls}">${renderValue(text)}</span>`);
        },
        el: (tag: string, text?: any, opts?: any) => {
            const safeTag = /^[a-z][a-z0-9-]*$/i.test(String(tag || "")) ? String(tag).toLowerCase() : "div";
            let el: HTMLElement;
            try { el = document.createElement(safeTag); } catch { el = document.createElement("div"); }
            const target: HTMLElement = opts && opts.container instanceof HTMLElement ? opts.container : container;
            const cls = opts?.cls ?? opts?.class;
            if (cls) el.className = Array.isArray(cls) ? cls.join(" ") : String(cls);
            if (opts?.attr && typeof opts.attr === "object") {
                for (const [k, v] of Object.entries(opts.attr)) {
                    if (v !== null && v !== undefined) el.setAttribute(k, String(v));
                }
            }
            if (opts?.href) el.setAttribute("href", String(opts.href));
            if (opts?.target) el.setAttribute("target", String(opts.target));
            if (opts?.title) el.setAttribute("title", String(opts.title));
            if (opts?.style) {
                if (typeof opts.style === "string") el.setAttribute("style", opts.style);
                else if (typeof opts.style === "object") {
                    for (const [k, v] of Object.entries(opts.style)) {
                        try { (el.style as any)[k] = String(v); } catch { el.style.setProperty(k, String(v)); }
                    }
                }
            }
            if (text !== undefined && text !== null) {
                if (String(tag).toLowerCase() === "a" && text && text.__dvLink) {
                    el.setAttribute("data-dv-open", String(text.path || ""));
                    if (text.line) el.setAttribute("data-dv-line", String(text.line));
                    if (text.subpath) el.setAttribute("data-dv-sub", String(text.subpath));
                    el.className = `syfe-dvjs-link${cls ? ` ${String(cls)}` : ""}`;
                    el.textContent = String(text.display || basename(String(text.path || "")));
                } else {
                    el.innerHTML = renderValue(text);
                }
            }
            target.appendChild(el);
            return el;
        },
        date: (input?: any) => {
            if (input === null || input === undefined) return makeDvDate(new Date());
            const d = makeDvDate(input);
            return d.isValid ? d : null;
        },
        duration: (input?: any) => {
            const d = makeDvDuration(input);
            return d && typeof d.isValid !== "undefined" ? (d.isValid ? d : null) : d;
        },
        renderValue: (value: any, target?: HTMLElement | string, _component?: any, _filePath?: string, inline?: boolean) => {
            const html = renderValue(value);
            if (target instanceof HTMLElement) {
                if (inline) target.insertAdjacentHTML("beforeend", html);
                else target.insertAdjacentHTML("beforeend", `<div class="syfe-dvjs-p">${html}</div>`);
                return {__dvHtml: true, value: html, toString: () => html};
            }
            return html;
        },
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
            // 上游 dv.markdownTable / markdownList / markdownTaskList 返回纯 Markdown 字符串。
            return lines.join("\n");
        },
        markdownList: (items: any[]) => {
            return toList(items).map(item => `- ${String(item == null ? "" : item).replace(/\r?\n/g, " ")}`).join("\n");
        },
        markdownTaskList: (tasks: any[]) => {
            return toList(tasks).map((task: any) => {
                const done = typeof task === "string" ? /^\[[xX]\]/.test(task) : !!task?.done;
                const text = typeof task === "string" ? task.replace(/^\[[ xX]\]\s*/, "") : String(task?.text ?? task ?? "");
                return `- [${done ? "x" : " "}] ${text.replace(/\r?\n/g, " ")}`;
            }).join("\n");
        },
        markdownCode: (lang: string, code: any) => {
            const fence = String(code ?? "").includes("```") ? "````" : "```";
            const value = `${fence}${String(lang || "")}\n${String(code ?? "")}\n${fence}`;
            return {__dvMarkdown: true, value, toString: () => value};
        },
        query: async (source: string, _origin?: string) => {
            try {
                const res = runPropertyQuery(String(source || ""), scan as any);
                const kind = String(res.query?.kind || "table");
                if (kind === "task") {
                    const tasks = res.rows.map(row => {
                        const n: any = row.note || {};
                        const f = n.fields || {};
                        const text = String(f.text || n.title || row.cells?.[0] || "");
                        const lineNo = Number(row.line || f.__line) || 0;
                        return makeTask({
                            text,
                            done: String(f.completed || f.done || "").toLowerCase() === "true" || row.cells?.[0] === "true",
                            due: String(f.due || ""),
                            scheduled: String(f.scheduled || ""),
                            start: String(f.start || ""),
                            priority: String(f.priority || ""),
                            line: lineNo,
                            tags: [],
                        } as any, String(n.path || ""));
                    });
                    return {successful: true, value: {type: kind, headers: res.headers, values: DvArray.from(tasks)}};
                }
                return {successful: true, value: {type: kind, headers: res.headers, values: DvArray.from(res.rows.map(row => (kind === "list") ? row.cells.join(" · ") : row.cells))}};
            } catch (e) {
                return {successful: false, error: String((e as Error)?.message || e)};
            }
        },
        tryQuery: async (source: string, origin?: string) => {
            const res = await dv.query(source, origin);
            return res.successful ? res.value : null;
        },
        queryMarkdown: async (source: string, origin?: string) => {
            try {
                const res = runPropertyQuery(String(source || ""), scan as any);
                const kind = String(res.query?.kind || "table");
                if (kind === "list") {
                    const lines = res.rows.map(row => `- ${row.cells.join(" · ")}`);
                    return {successful: true, value: lines.join("\n")};
                }
                if (kind === "task") {
                    const lines = res.rows.map(row => {
                        const f: any = (row.note as any)?.fields || {};
                        const done = String(f.completed || f.done || "").toLowerCase() === "true";
                        return `- [${done ? "x" : " "}] ${String(f.text || row.cells?.join(" · ") || "")}`;
                    });
                    return {successful: true, value: lines.join("\n")};
                }
                const cellOf = (v: any) => String(v ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
                const head = res.headers.length ? [`| ${res.headers.map(cellOf).join(" | ")} |`, `| ${res.headers.map(() => "---").join(" | ")} |`] : [];
                const body = res.rows.map(row => `| ${row.cells.map(cellOf).join(" | ")} |`);
                return {successful: true, value: [...head, ...body].join("\n")};
            } catch (e) {
                return {successful: false, error: String((e as Error)?.message || e)};
            }
        },
        tryQueryMarkdown: async (source: string, origin?: string) => {
            const res = await dv.queryMarkdown(source, origin);
            return res.successful ? res.value : null;
        },
        execute: async (source: string, _origin?: string) => {
            try {
                const res = runPropertyQuery(String(source || ""), scan as any);
                push(queryResultHTML(res));
                return true;
            } catch (e) {
                push(`<div class="syfe-dvjs-empty">查询失败：${esc((e as Error)?.message || e)}</div>`);
                return false;
            }
        },
        executeJs: async (code: string, origin?: string) => {
            try {
                const nested = await runDataviewJs(String(code || ""), scan, {currentPath: origin || options.currentPath, timeoutMs: options.timeoutMs});
                if (nested.html) push(nested.html);
                if (nested.logs?.length) logs.push(...nested.logs.map(l => `[js] ${l}`));
            } catch (e) {
                push(`<div class="syfe-dvjs-empty">JS 执行失败：${esc((e as Error)?.message || e)}</div>`);
            }
        },
        executeJsMarkdown: async (code: string, origin?: string) => {
            try {
                const nested = await runDataviewJs(String(code || ""), scan, {currentPath: origin || options.currentPath, timeoutMs: options.timeoutMs});
                return {__dvMarkdown: true, value: nested.html || "", toString: () => nested.html || ""};
            } catch (e) {
                return {__dvMarkdown: true, value: `JS 执行失败：${esc((e as Error)?.message || e)}`, toString: () => ""};
            }
        },
        // 上游签名: sectionLink(path, section, embed=false, display?)，兼容旧的第三参为 display 的写法。
        sectionLink: (path: string, section: string, embedOrDisplay?: boolean | string, display2?: string) => {
            const embed = typeof embedOrDisplay === "boolean" ? embedOrDisplay : false;
            const display = typeof embedOrDisplay === "string" ? embedOrDisplay : display2;
            return makeDvLink(String(path || ""), String(display || section || basename(String(path || ""))), {subpath: `#${String(section || "").replace(/^#/, "")}`, type: "header", embed});
        },
        blockLink: (path: string, block: string, embedOrDisplay?: boolean | string, display2?: string) => {
            const embed = typeof embedOrDisplay === "boolean" ? embedOrDisplay : false;
            const display = typeof embedOrDisplay === "string" ? embedOrDisplay : display2;
            return makeDvLink(String(path || ""), String(display || block || basename(String(path || ""))), {subpath: `#^${String(block || "").replace(/^#?\^?/, "")}`, type: "block", embed});
        },
        value: {
            isNull: (v: any) => v === null || v === undefined,
            isNumber: (v: any) => typeof v === "number" && Number.isFinite(v),
            isString: (v: any) => typeof v === "string",
            isBoolean: (v: any) => typeof v === "boolean",
            isArray: (v: any) => Array.isArray(v) || v instanceof DvArray,
            isObject: (v: any) => !!v && typeof v === "object" && !Array.isArray(v) && !(v instanceof DvArray) && !isDvDateLike(v) && !isDvDurationLike(v) && !v.__dvLink,
            isDate: (v: any) => isDvDateLike(v) || v instanceof Date,
            isDuration: (v: any) => isDvDurationLike(v),
            isLink: (v: any) => !!(v && v.__dvLink),
            isHtml: (v: any) => !!(v && (v.__dvHtml || (typeof HTMLElement !== "undefined" && v instanceof HTMLElement))),
            isWidget: (v: any) => !!(v && (v.__dvExternalLink || v.__dvListPair || v.__dvHtml || v.__dvMarkdown || v.$widget || (typeof HTMLElement !== "undefined" && v instanceof HTMLElement))),
            isFunction: (v: any) => typeof v === "function",
            isTruthy: (v: any) => {
                if (v === null || v === undefined || v === false) return false;
                if (typeof v === "number") return v !== 0 && !Number.isNaN(v);
                if (typeof v === "string") return v.length > 0;
                if (v instanceof DvArray || Array.isArray(v)) return toList(v).length > 0;
                return true;
            },
            typeOf: (v: any) => dv.func.typeof(v),
            toString: (v: any) => dv.func.display(v),
            compareValue: (a: any, b: any) => compareVals(a, b),
            deepCopy: (v: any) => cloneDvValue(v),
            wrapValue: (v: any) => ({type: dv.value.typeOf(v), value: v}),
            mapLeaves: (value: any, fn: (v: any) => any): any => {
                if (value instanceof DvArray) return DvArray.from(value.array().map(v => dv.value.mapLeaves(v, fn)));
                if (Array.isArray(value)) return value.map(v => dv.value.mapLeaves(v, fn));
                if (value && typeof value === "object" && !isDvDateLike(value) && !isDvDurationLike(value) && !value.__dvLink) {
                    const out: Record<string, any> = {};
                    for (const [k, v] of Object.entries(value)) out[k] = dv.value.mapLeaves(v, fn);
                    return out;
                }
                return fn(value);
            },
        },
        widget: {
            listPair: (key: any, value: any) => ({__dvListPair: true, $widget: "dataview:list-pair", key, value, toString: () => `${dv.func.display(key)}: ${dv.func.display(value)}`}),
            externalLink: (url: string, display?: string) => ({__dvExternalLink: true, $widget: "dataview:external-link", url: String(url || ""), display: String(display ?? url ?? ""), toString: () => String(display ?? url ?? "")}),
            isListPair: (w: any) => !!(w && w.$widget === "dataview:list-pair" || w && w.__dvListPair),
            isExternalLink: (w: any) => !!(w && w.$widget === "dataview:external-link" || w && w.__dvExternalLink),
            isBuiltin: (w: any) => !!(w && (w.$widget || w.__dvListPair || w.__dvExternalLink)),
        },
        luxon: (() => {
            const parseWithFormat = (text: string, fmt: string) => {
                const tokenMap: Array<[RegExp, string, (m: any, i: any) => void]> = [];
                const tokenRegex = /yyyy|yy|MMMM|MMM|MM|M|dd|d|HH|H|hh|h|mm|m|ss|s|SSS|a|EEEE|EEE|EE|E|ZZZ|ZZ|Z/g;
                let pattern = "";
                let last = 0;
                const groups: Array<{token: string; index: number}> = [];
                const source = String(fmt || "yyyy-MM-dd");
                let m: RegExpExecArray | null;
                tokenRegex.lastIndex = 0;
                while ((m = tokenRegex.exec(source))) {
                    pattern += source.slice(last, m.index).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                    const tok = m[0];
                    groups.push({token: tok, index: groups.length + 1});
                    if (tok === "yyyy" || tok === "yy") pattern += "(\\d{2,4})";
                    else if (tok === "MMMM") pattern += "([A-Za-z]+)";
                    else if (tok === "MMM") pattern += "([A-Za-z]+)";
                    else if (tok === "MM" || tok === "dd" || tok === "HH" || tok === "hh" || tok === "mm" || tok === "ss") pattern += "(\\d{1,2})";
                    else if (tok === "M" || tok === "d" || tok === "H" || tok === "h" || tok === "m" || tok === "s") pattern += "(\\d{1,2})";
                    else if (tok === "SSS") pattern += "(\\d{1,3})";
                    else if (tok === "a") pattern += "([AaPp][Mm])";
                    else if (tok === "EEEE" || tok === "EEE" || tok === "EE" || tok === "E") pattern += "([A-Za-z]+)";
                    else pattern += "([+-]\\d{2}:?\\d{2}|Z)";
                    last = m.index + tok.length;
                }
                pattern += source.slice(last).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
                let matched: RegExpExecArray | null = null;
                try { matched = new RegExp(`^${pattern}$`).exec(String(text || "")); } catch { return makeDvDate("invalid"); }
                if (!matched) return makeDvDate("invalid");
                const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
                const fields: any = {year: 1970, month: 1, day: 1, hour: 0, minute: 0, second: 0, millisecond: 0};
                groups.forEach((g, idx) => {
                    const val = matched![idx + 1];
                    if (!val) return;
                    if (g.token === "yyyy") fields.year = Number(val);
                    else if (g.token === "yy") fields.year = Number(val) < 70 ? 2000 + Number(val) : 1900 + Number(val);
                    else if (g.token === "MMMM") fields.month = Math.max(1, MONTH_NAMES.indexOf(val.toLowerCase()) + 1);
                    else if (g.token === "MMM") fields.month = Math.max(1, MONTH_NAMES.findIndex(n => n.startsWith(val.toLowerCase().slice(0, 3))) + 1);
                    else if (g.token === "MM" || g.token === "M") fields.month = Number(val);
                    else if (g.token === "dd" || g.token === "d") fields.day = Number(val);
                    else if (g.token === "HH" || g.token === "H" || g.token === "hh" || g.token === "h") fields.hour = Number(val) % 24;
                    else if (g.token === "mm" || g.token === "m") fields.minute = Number(val);
                    else if (g.token === "ss" || g.token === "s") fields.second = Number(val);
                    else if (g.token === "SSS") fields.millisecond = Number(val.padEnd(3, "0"));
                    else if (g.token === "a") { if (val.toLowerCase() === "pm" && fields.hour < 12) fields.hour += 12; if (val.toLowerCase() === "am" && fields.hour === 12) fields.hour = 0; }
                });
                return makeDvDate(new Date(fields.year, fields.month - 1, fields.day, fields.hour, fields.minute, fields.second, fields.millisecond));
            };
            const dateFromParts = (args: any[], utc = false) => {
                let parts: any[] = [];
                if (args.length === 1 && args[0] && typeof args[0] === "object" && !Array.isArray(args[0])) {
                    const o = args[0];
                    parts = [o.year ?? 1970, o.month ?? 1, o.day ?? 1, o.hour ?? 0, o.minute ?? 0, o.second ?? 0, o.millisecond ?? 0];
                } else if (args.length === 1 && Array.isArray(args[0])) parts = args[0];
                else parts = args;
                const [y, mo = 1, d = 1, h = 0, mi = 0, s = 0, ms = 0] = parts.map(Number);
                if (utc) return makeDvDate(new Date(Date.UTC(y, mo - 1, d, h, mi, s, ms)), {zone: "UTC"});
                return makeDvDate(new Date(y, mo - 1, d, h, mi, s, ms));
            };
            const DateTime: any = {
                DATE_SHORT: {year: "numeric", month: "numeric", day: "numeric"},
                DATE_MED: {year: "numeric", month: "short", day: "numeric"},
                DATE_MED_WITH_WEEKDAY: {year: "numeric", month: "short", day: "numeric", weekday: "short"},
                DATE_FULL: {year: "numeric", month: "long", day: "numeric"},
                DATE_HUGE: {year: "numeric", month: "long", day: "numeric", weekday: "long"},
                TIME_SIMPLE: {hour: "numeric", minute: "2-digit"},
                TIME_WITH_SECONDS: {hour: "numeric", minute: "2-digit", second: "2-digit"},
                TIME_WITH_SHORT_OFFSET: {hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "short"},
                TIME_WITH_LONG_OFFSET: {hour: "numeric", minute: "2-digit", second: "2-digit", timeZoneName: "long"},
                TIME_24_SIMPLE: {hour: "2-digit", minute: "2-digit", hourCycle: "h23"},
                TIME_24_WITH_SECONDS: {hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"},
                DATETIME_SHORT: {year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit"},
                DATETIME_MED: {year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit"},
                DATETIME_FULL: {year: "numeric", month: "long", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short"},
                DATETIME_HUGE: {year: "numeric", month: "long", day: "numeric", weekday: "long", hour: "numeric", minute: "2-digit"},
                fromISO: (s: string) => makeDvDate(s),
                fromSQL: (s: string) => makeDvDate(s),
                fromHTTP: (s: string) => makeDvDate(s),
                fromRFC2822: (s: string) => makeDvDate(s),
                fromFormat: (s: string, fmt: string) => parseWithFormat(s, fmt),
                fromMillis: (ms: number) => makeDvDate(new Date(ms)),
                fromSeconds: (s: number) => makeDvDate(new Date(Number(s) * 1000)),
                fromJSDate: (d: Date, o?: any) => makeDvDate(d, o),
                fromObject: (o: any) => dateFromParts([o]),
                local: (...args: any[]) => args.length ? dateFromParts(args) : makeDvDate(new Date()),
                utc: (...args: any[]) => args.length ? dateFromParts(args, true) : makeDvDate(new Date()),
                now: () => makeDvDate(new Date()),
                invalid: (_reason?: string) => makeDvDate("invalid"),
                isDateTime: (v: any) => isDvDateLike(v),
                isLuxonDateTime: (v: any) => isDvDateLike(v),
                fromFormatExplain: (s: string, fmt: string) => ({raw: String(s || ""), format: String(fmt || ""), regex: /.*/}),
                min: (...dates: any[]) => {
                    const list = dates.map(d => isDvDateLike(d) ? d : makeDvDate(d)).filter(d => d.isValid);
                    return list.length ? list.reduce((a, b) => a.toMillis() <= b.toMillis() ? a : b) : makeDvDate("invalid");
                },
                max: (...dates: any[]) => {
                    const list = dates.map(d => isDvDateLike(d) ? d : makeDvDate(d)).filter(d => d.isValid);
                    return list.length ? list.reduce((a, b) => a.toMillis() >= b.toMillis() ? a : b) : makeDvDate("invalid");
                },
            };
            const Duration: any = {
                fromMillis: (ms: number) => makeDvDuration(Number(ms)),
                fromObject: (obj: any) => makeDvDuration(obj),
                fromISO: (s: string) => makeDvDuration(s),
                fromISOTime: (s: string) => {
                    const m = /^([+-])?(\d{1,2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?$/.exec(String(s || "").trim());
                    if (!m) return makeDvDuration("invalid");
                    const sign = m[1] === "-" ? -1 : 1;
                    return makeDvDuration(sign * (Number(m[2]) * 3600000 + Number(m[3]) * 60000 + Number(m[4] || 0) * 1000));
                },
                invalid: () => makeDvDuration(NaN),
                isDuration: (v: any) => isDvDurationLike(v),
                fromISODate: (s: string) => makeDvDuration(s),
                fromISODateTime: (s: string) => makeDvDuration(s),
            };
            const Interval: any = {
                fromDateTimes: (s: any, e: any) => makeDvInterval(s, e),
                after: (dt: any, dur: any) => makeDvInterval(dt, makeDvDate(dt).plus(dur)),
                before: (dt: any, dur: any) => makeDvInterval(makeDvDate(dt).minus(dur), dt),
                fromISO: (s: string) => {
                    const parts = String(s || "").split("/");
                    return makeDvInterval(parts[0], parts[1] || parts[0]);
                },
                fromObject: (o: any) => makeDvInterval(o?.start, o?.end),
                invalid: (_reason?: string) => makeDvInterval(makeDvDate("invalid"), makeDvDate("invalid")),
                isInterval: (v: any) => !!(v && typeof v.start === "object" && typeof v.end === "object" && typeof v.length === "function"),
            };
            class Zone {
                static get type(): string { return "zone"; }
                isValid = true;
                offsetName() { return ""; }
                formatOffset(_ts: number, _fmt?: string): string { return "+00:00"; }
                offset(_ts: number): number { return 0; }
                equals(other: any): boolean { return other === this; }
            }
            class FixedOffsetZone extends Zone {
                static utcInstance = new FixedOffsetZone(0);
                static instance(offset: number) { return offset === 0 ? FixedOffsetZone.utcInstance : new FixedOffsetZone(offset); }
                private fixed: number;
                constructor(offset: number) { super(); this.fixed = Number(offset) || 0; }
                get name() { return this.fixed === 0 ? "UTC" : `UTC${this.fixed >= 0 ? "+" : ""}${this.fixed}`; }
                offset(_ts: number) { return this.fixed; }
                formatOffset() { const m = Math.abs(this.fixed); return `${this.fixed >= 0 ? "+" : "-"}${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`; }
            }
            class IANAZone extends Zone {
                static isValidZone(zone: string): boolean { try { new Intl.DateTimeFormat("en-US", {timeZone: zone}); return true; } catch { return false; } }
                static resetCache() {}
                private zoneName: string;
                constructor(zone: string) { super(); this.zoneName = String(zone || "UTC"); }
                get name() { return this.zoneName; }
                hasDST() { return false; }
                offset(_ts: number) { return -new Date().getTimezoneOffset(); }
                formatOffset() { const off = -new Date().getTimezoneOffset(); return `${off >= 0 ? "+" : "-"}${String(Math.floor(Math.abs(off) / 60)).padStart(2, "0")}:${String(Math.abs(off) % 60).padStart(2, "0")}`; }
            }
            class SystemZone extends Zone {
                static instance = new SystemZone();
                get name() { return Intl.DateTimeFormat().resolvedOptions().timeZone || "local"; }
                offset(ts: number) { return -new Date(ts).getTimezoneOffset(); }
            }
            const Settings = {
                now: () => Date.now(),
                defaultZone: SystemZone.instance,
                defaultLocale: "zh-CN",
                defaultNumberingSystem: "latn",
                defaultOutputCalendar: "gregory",
                defaultWeekSettings: null,
                throwOnInvalid: false,
                resetCaches() {},
                setNow(fn: () => number) { this.now = fn; },
                setDefaultZone(zone: any) { this.defaultZone = zone; },
                setDefaultLocale(locale: string) { this.defaultLocale = String(locale || "zh-CN"); },
            };
            const Info = {
                hasDST: (_zone?: string) => false,
                isFormatToken: (_fmt: string, _token: string) => true,
                normalizeUnit: (unit: string) => String(unit || "").toLowerCase().replace(/s$/, ""),
                months: (length = "short", locale = "en-US") => Array.from({length: 12}, (_, i) => new Intl.DateTimeFormat(locale, {month: length as any}).format(new Date(2020, i, 1))),
                weekdays: (length = "short", locale = "en-US") => Array.from({length: 7}, (_, i) => new Intl.DateTimeFormat(locale, {weekday: length as any}).format(new Date(2020, 5, 7 + i))),
                getStartOfWeek: () => 1,
                getMinimumDaysInFirstWeek: () => 4,
                getWeekendDays: () => [5, 6],
                getWeekdays: () => [0, 1, 2, 3, 4],
            };
            return {
                DateTime, Duration, Interval, Settings, Info,
                Zone, FixedOffsetZone, IANAZone, SystemZone,
                InvalidZone: class InvalidZone extends Zone {
                    get name() { return "Invalid Zone"; }
                    isValid = false;
                },
                normalizeUnit: (unit: string, _defaultUnit?: string) => Info.normalizeUnit(unit),
            };
        })(),
        fileLink: (path: string, embed?: boolean, display?: string) => makeDvLink(String(path || ""), display, {embed: !!embed}),
        io: {
            load: async (path: string, originFile?: string) => {
                try {
                    return await readTextFile(resolveIoPath(dv.io.normalize(path, originFile)));
                } catch {
                    return undefined;
                }
            },
            exists: async (path: string, originFile?: string) => {
                try {
                    await readTextFile(resolveIoPath(dv.io.normalize(path, originFile)));
                    return true;
                } catch {
                    return false;
                }
            },
            normalize: (path: string, originFile?: string) => {
                let raw = String(path || "").replace(/\\/g, "/").trim();
                if (!raw) return "";
                if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) return raw;
                // 相对路径按来源文件所在目录解析（上游 normalizePath(path, originFile) 语义）。
                if (originFile && !raw.startsWith("/") && !/^[A-Za-z]:\//.test(raw)) {
                    const base = dirname(String(originFile).replace(/\\/g, "/")).replace(/\/+$/, "");
                    raw = base ? `${base}/${raw}` : raw;
                }
                const out: string[] = [];
                for (const part of raw.split("/")) {
                    if (!part || part === ".") continue;
                    if (part === "..") out.pop();
                    else out.push(part);
                }
                return (raw.startsWith("/") ? "/" : "") + out.join("/");
            },
            csv: async (path: string, originFile?: string) => {
                const text = await readTextFile(resolveIoPath(dv.io.normalize(path, originFile)));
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
            },
            json: async (path: string, originFile?: string) => {
                try {
                    return JSON.parse(await readTextFile(resolveIoPath(dv.io.normalize(path, originFile))));
                } catch {
                    return null;
                }
            },
        },
        app: (() => {
            const fileObj = (p: any) => {
                const page = p?.file ? p : resolvePage(pages, String(p?.path || p || ""));
                if (!page) return null;
                return {
                    path: page.file.path,
                    name: page.file.name,
                    basename: page.file.basename,
                    extension: page.file.ext,
                    stat: {mtime: page.file.mtime.getTime(), ctime: page.file.ctime.getTime(), size: page.file.size || 0},
                    parent: {path: page.file.folder, name: basename(page.file.folder)},
                };
            };
            const markdownFiles = () => pages.filter(p => p.file.ext === "md" || p.file.ext === "markdown").map(p => fileObj(p));
            return {
                workspace: {
                    getActiveFile: () => options.currentPath ? fileObj(options.currentPath) : null,
                    getLastOpenFiles: () => Array.from(new Set(pages.map(p => p.file.path))),
                    getMostRecentLeaf: () => null,
                    getLeaf: () => ({openFile: async () => {}, setViewState: async () => {}}),
                    openLinkText: async () => {},
                },
                vault: {
                    getMarkdownFiles: markdownFiles,
                    getFiles: () => pages.map(p => fileObj(p)),
                    getAbstractFileByPath: (p: string) => fileObj(p),
                    read: async (file: any) => {
                        const p = typeof file === "string" ? file : file?.path || "";
                        try { return await readTextFile(resolveIoPath(p)); } catch { return ""; }
                    },
                    cachedRead: async (file: any) => {
                        const p = typeof file === "string" ? file : file?.path || "";
                        try { return await readTextFile(resolveIoPath(p)); } catch { return ""; }
                    },
                    adapter: {
                        exists: async (p: string) => { try { await readTextFile(resolveIoPath(p)); return true; } catch { return false; } },
                        read: async (p: string) => { try { return await readTextFile(resolveIoPath(p)); } catch { return null; } },
                        readBinary: async () => new ArrayBuffer(0),
                        write: async () => { throw new Error("DataviewJS 在当前环境只读"); },
                        mkdir: async () => {},
                    },
                },
                metadataCache: {
                    getFileCache: (file: any) => {
                        const p = String(file?.path || file || "");
                        const page = resolvePage(pages, p);
                        if (!page) return null;
                        return {
                            frontmatter: page.file.frontmatter,
                            tags: page.file.tags.array ? page.file.tags.array().map((t: any) => ({tag: String(t).startsWith("#") ? String(t) : `#${t}`})) : [],
                            headings: [],
                            links: page.file.links.array ? page.file.links.array().map((l: any) => ({link: l.path, displayText: l.display, original: l.markdown ? l.markdown() : l.path})) : [],
                            embeds: [],
                            lists: [],
                            sections: [],
                        };
                    },
                    getFirstLinkpathDest: (link: string, _sourcePath: string) => {
                        const page = resolvePage(pages, String(link || ""));
                        return page ? fileObj(page) : null;
                    },
                    resolvedLinks: {},
                    unresolvedLinks: {},
                },
                fileManager: {
                    processFrontMatter: async () => {},
                    renameFile: async () => {},
                },
            };
        })(),
        index: {pages: new Map(pages.map(p => [p.file.path, p])), tags: new Map()},
    };
    const appShim = dv.app;
    class DvNotice {
        constructor(message: any, _timeout?: number) {
            logs.push(`[notice] ${typeof message === "string" ? message : renderValue(message).replace(/<[^>]+>/g, "")}`);
        }
        hide() {}
    }

    // dv.view("views/foo") / dv.view("views/foo.js", input)：执行 vault 内的 JS 视图文件
    dv.view = async (viewPath: string, input?: any): Promise<boolean> => {
        const raw = String(viewPath || "").replace(/\\/g, "/").trim();
        if (!raw) return false;
        const withView = (p: string) => /\.js$/i.test(p) ? [p] : [`${p}.js`, `${p}/view.js`];
        const candidates: string[] = [];
        if (raw.startsWith("/") || /^[A-Za-z]:\//.test(raw)) {
            candidates.push(...withView(raw));
        } else {
            const clean = raw.replace(/^\.\/+/, "");
            // 与上游一致：先按当前笔记所在目录解析，再回退到库根。
            if (options.currentPath) {
                const base = String(options.currentPath).replace(/\\/g, "/").replace(/\/[^/]*$/, "");
                candidates.push(...withView(`${base}/${clean}`));
            }
            candidates.push(...withView(`/data/${clean}`));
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
            // 目录式视图（foo/view.js）允许同目录 view.css；只在复杂视图命中时加载。
            if (/\/view\.js$/i.test(used)) {
                const cssPath = used.replace(/view\.js$/i, "view.css");
                try {
                    const css = await readTextFile(cssPath);
                    if (css && String(css).trim()) {
                        const style = document.createElement("style");
                        style.className = "syfe-dvjs-view-css";
                        style.textContent = String(css) + `\n/*# sourceURL=${cssPath} */`;
                        container.appendChild(style);
                    }
                } catch {
                    // view.css 可选
                }
            }
            const AsyncViewFn = (new Function("return (async function(){}).constructor")()) as FunctionConstructor;
            const ret = await new AsyncViewFn("dv", "dataview", "input", "console", "app", "Notice", String(code).replace(/^\s*```(?:js|javascript)?\s*\n?|\n?```\s*$/g, "")).call(dv, dv, dv, input, consoleProxy, appShim, DvNotice);
            // 视图可以直接渲染；有返回值时按 renderValue 语义补渲染。
            if (ret !== undefined && ret !== null) {
                if (typeof ret === "string") {
                    push(`<div class="syfe-dvjs-p">${esc(ret).replace(/\n/g, "<br>")}</div>`);
                } else if (Array.isArray(ret)) {
                    dv.list(ret);
                } else {
                    push(`<div class="syfe-dvjs-p">${renderValue(ret)}</div>`);
                }
            }
            return true;
        } catch (e) {
            push(`<div class="syfe-dvjs-empty">视图执行失败：${esc((e as Error)?.message || e)}</div>`);
            return false;
        }
    };

    // 上游 DataviewInlineApi.api（插件级 API）与 evaluationContext 的最小完整实现，
    // 让调用 dv.api.page(...)、dv.api.execute(..., container)、dv.evaluationContext 的脚本可直接运行。
    dv.api = {
        app: dv.app,
        settings: dv.settings,
        index: dv.index,
        value: dv.value,
        widget: dv.widget,
        luxon: dv.luxon,
        func: dv.func,
        io: dv.io,
        load: (path: any, originFile?: string) => dv.io.load(path && path.__dvLink ? path.path : path, originFile),
        csv: (path: any, originFile?: string) => dv.io.csv(path && path.__dvLink ? path.path : path, originFile),
        normalize: (path: any, originFile?: string) => dv.io.normalize(path && path.__dvLink ? path.path : path, originFile),
        version: dv.version,
        array: (raw: any) => dv.array(raw),
        isArray: (raw: any) => dv.isArray(raw),
        isDataArray: (raw: any) => dv.isDataArray(raw),
        fileLink: (path: string, embed?: boolean, display?: string) => dv.fileLink(path, embed, display),
        sectionLink: (path: string, section: string, embed?: boolean, display?: string) => dv.sectionLink(path, section, embed, display),
        blockLink: (path: string, blockId: string, embed?: boolean, display?: string) => dv.blockLink(path, blockId, embed, display),
        date: (input?: any) => dv.date(input),
        duration: (input?: any) => dv.duration(input),
        parse: (value: string) => dv.parse(value),
        literal: (value: any) => dv.literal(value),
        clone: (value: any) => dv.clone(value),
        compare: (a: any, b: any) => dv.compare(a, b),
        equal: (a: any, b: any) => dv.equal(a, b),
        page: (path: any, originFile?: string) => dv.page(path, originFile),
        pages: (query?: string, _originFile?: string) => dv.pages(query),
        pagePaths: (query?: string, _originFile?: string) => dv.pagePaths(query),
        query: (source: string, origin?: string, settings?: any) => dv.query(source, origin, settings),
        tryQuery: (source: string, origin?: string, settings?: any) => dv.tryQuery(source, origin, settings),
        queryMarkdown: (source: string, origin?: string, settings?: any) => dv.queryMarkdown(source, origin, settings),
        tryQueryMarkdown: (source: string, origin?: string, settings?: any) => dv.tryQueryMarkdown(source, origin, settings),
        evaluate: (expression: string, context?: any, originFile?: string) => dv.evaluate(expression, context, originFile),
        tryEvaluate: (expression: string, context?: any, originFile?: string) => dv.tryEvaluate(expression, context, originFile),
        evaluateInline: (expression: string, origin: string) => dv.evaluateInline(expression, origin),
        execute: (source: string, target?: HTMLElement, _component?: any, filePath?: string) =>
            renderInto(target, () => dv.execute(source, filePath)),
        executeJs: (code: string, target?: HTMLElement, _component?: any, filePath?: string) =>
            renderInto(target, () => dv.executeJs(code, filePath)),
        list: (values: any[], target?: HTMLElement) => renderInto(target, () => dv.list(values)),
        table: (headers: any[], values?: any[], target?: HTMLElement) => renderInto(target, () => dv.table(headers, values as any[]) || []),
        taskList: (tasks: any, groupByFile: boolean = true, target?: HTMLElement) =>
            renderInto(target, () => dv.taskList(tasks, groupByFile)),
        renderValue: (value: any, target?: HTMLElement, _component?: any, _filePath?: string, inline?: boolean) =>
            dv.renderValue(value, target, _component, _filePath, inline),
        markdownTable: (headers: any[], values?: any[], settings?: any) => dv.markdownTable(headers, values as any[], settings),
        markdownList: (values?: any[], settings?: any) => dv.markdownList(values || [], settings),
        markdownTaskList: (values?: any[], settings?: any) => dv.markdownTaskList(values || [], settings),
    };
    dv.evaluationContext = {
        settings: dv.settings,
        linkHandler: {
            resolve: (link: any) => dv.page(link),
            normalize: (link: any, origin?: string) => dv.io.normalize(typeof link === "string" ? link : String(link?.path || ""), origin || dv.currentFilePath),
        },
        evaluate: (expr: string, ctx?: any) => dv.evaluate(expr, ctx),
        data: () => dv.current(),
    };
    dv.api.evaluationContext = dv.evaluationContext;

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
        const fn = new AsyncFunction("dv", "dataview", "console", "app", "Notice", String(script || "").replace(/^\s*```(?:js|javascript)?\s*\n?|\n?```\s*$/g, ""));
        // 上游 preamble: const dataview = this; const dv = this; —— 这里同时提供 dataview 别名并绑定 this = dv。
        const ret = await Promise.race([
            fn.call(dv, dv, dv, consoleProxy, appShim, DvNotice),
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
    if (!container.innerHTML) {
        push(`<div class="syfe-dvjs-empty">脚本执行完成，没有输出。</div>`);
    }
    // 返回 outerHTML 保留脚本对 dv.container 添加的 class/style，视图 CSS 才能正常作用。
    return {html: container.outerHTML, logs};
}