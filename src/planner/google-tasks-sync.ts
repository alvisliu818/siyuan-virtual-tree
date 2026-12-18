// Google Tasks 双向同步（参考 Momentum googletasks.ts / gtSync.ts 按功能并入规划器）
//
// 设计要点（与上游一致）：
//  - 清单映射：本地清单 ↔ Google Tasks 清单按当前映射 / 同名匹配；内置 Inbox（待办）固定对应
//    Google 默认清单（@default），Google 新建的清单会反向发现为本地清单。
//  - 稳定同步键：Task.googleId + Task.googleList；重命名不会变成删除+新建。
//  - 三方合并：每个任务保存上次同步基线 {title,status,due,notes}，只把「相对基线发生变化」的一侧
//    写回另一侧；冲突时本地优先；首次接触采用远端基线。
//  - 删除墓碑：本地删除已关联任务时记录 pendingDeletes，下次同步优先删除远端（404 视为成功），
//    避免远端任务被重新拉回。
//  - 批量保护：单次超过 MAX_WRITES_PER_RUN 个写操作时，非手动确认自动同步会被拦下（关联操作仍执行）。
//  - 删除核对：仅手动确认同步会清理「本地已无对应任务但远端仍存在」的残留远端项，并有数量保护。
//  - 鉴权：支持直接粘贴 Access Token，或 Refresh Token + Client ID/Secret 自动续期；API/Token 地址
//    可在高级设置覆盖（测试用本地假服务）。
import {httpRequest} from "../api/http";
import {
    addTask,
    addTaskList,
    getGoogleTasksSyncState,
    getLists,
    getSettings,
    getTasks,
    INBOX_LIST_ID,
    replaceGoogleTasksSyncState,
    setTaskGoogleLink,
    updatePlannerSettings,
    updateTask,
    type IPlannerPlugin,
} from "./store";
import type {
    GoogleTasksBaseline,
    GoogleTasksSyncState,
    PlannerSettings,
    Task,
    TaskList,
} from "./types";

export const DEFAULT_GOOGLE_TASKS_API = "https://tasks.googleapis.com/tasks/v1";
export const DEFAULT_GOOGLE_TASKS_TOKEN_URL = "https://oauth2.googleapis.com/token";
const MAX_WRITES_PER_RUN = 50;

export interface GoogleTask {
    id?: string;
    title?: string;
    notes?: string;
    status?: "needsAction" | "completed";
    due?: string;
    completed?: string;
    deleted?: boolean;
    updated?: string;
}

export interface GoogleTaskList {
    id: string;
    title: string;
    updated?: string;
}

export interface GoogleTasksSyncResult {
    pushed: number;
    pulled: number;
    linked: number;
    deleted: number;
    orphaned: number;
    blocked: number;
    errors: string[];
    notes: string[];
}

export interface GoogleTasksSyncOptions {
    /** 手动同步传 true：允许写操作超过保护阈值与删除核对 */
    confirmed?: boolean;
    onProgress?: (p: {phase: string; done: number; total: number}) => void;
}

function cloneState(src: GoogleTasksSyncState): GoogleTasksSyncState {
    return {
        baselines: Object.fromEntries(Object.entries(src.baselines || {}).map(([k, v]) => [k, {...v}])),
        pendingDeletes: (src.pendingDeletes || []).map(x => ({...x})),
        listMap: {...(src.listMap || {})},
        ignoredLists: [...(src.ignoredLists || [])],
        lastSyncAt: src.lastSyncAt,
        lastSummary: src.lastSummary,
    };
}

function normalizeYmd(v?: string): string {
    const s = String(v || "").trim();
    if (!s) return "";
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
    const dmy = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
    if (dmy) return `${dmy[3]}-${dmy[2].padStart(2, "0")}-${dmy[1].padStart(2, "0")}`;
    const iso = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (iso) return `${iso[1]}-${iso[2].padStart(2, "0")}-${iso[3].padStart(2, "0")}`;
    return "";
}

function toGTDue(ymd?: string): string | undefined {
    const d = normalizeYmd(ymd);
    return d ? `${d}T00:00:00.000Z` : undefined;
}

function fromGTDue(due?: string): string {
    return normalizeYmd(due);
}

function localStatus(t: Pick<Task, "status">): GoogleTasksBaseline["status"] {
    return t.status === "done" ? "completed" : "needsAction";
}

function isBlankTitle(title?: string): boolean {
    const s = String(title || "").trim().toLowerCase();
    return !s || s === "untitled";
}

function sameBase(a: GoogleTasksBaseline, b: GoogleTasksBaseline): boolean {
    return a.title === b.title
        && a.status === b.status
        && normalizeYmd(a.due) === normalizeYmd(b.due)
        && String(a.notes || "") === String(b.notes || "");
}

function taskBase(t: Task): GoogleTasksBaseline {
    return {
        title: t.title,
        status: localStatus(t),
        due: normalizeYmd(t.due),
        notes: t.note || "",
    };
}

function googleBase(gt: GoogleTask): GoogleTasksBaseline {
    return {
        title: gt.title || "",
        status: gt.status === "completed" ? "completed" : "needsAction",
        due: fromGTDue(gt.due),
        notes: gt.notes || "",
    };
}

function decodeText(bytes: ArrayBuffer): string {
    try {
        return new TextDecoder().decode(new Uint8Array(bytes));
    } catch {
        return "";
    }
}

function parseJson(text: string): any {
    try {
        return text ? JSON.parse(text) : {};
    } catch {
        return {};
    }
}

function formEncode(obj: Record<string, string>): string {
    return Object.entries(obj).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&");
}

function googleErrorText(json: any, text: string): string {
    if (json && typeof json === "object") {
        const err = typeof json.error === "string" ? json.error : json.error?.message;
        const desc = json.error_description;
        const parts = [err, desc].filter(Boolean);
        if (parts.length) return parts.join(": ");
        const msg = json.error?.message || json.message;
        if (msg) return String(msg);
    }
    return String(text || "").slice(0, 220);
}

function apiBase(): string {
    const raw = String(getSettings().googleTasksApiBase || "").trim().replace(/\/+$/, "");
    return raw || DEFAULT_GOOGLE_TASKS_API;
}

function tokenUrl(): string {
    const raw = String(getSettings().googleTasksTokenUrl || "").trim();
    return raw || DEFAULT_GOOGLE_TASKS_TOKEN_URL;
}

async function refreshAccessToken(plugin: IPlannerPlugin): Promise<string> {
    const s: PlannerSettings = getSettings();
    const refresh = String(s.googleTasksRefreshToken || "").trim();
    if (!refresh) throw new Error("Google Tasks 未配置 Refresh Token");
    const body: Record<string, string> = {
        grant_type: "refresh_token",
        refresh_token: refresh,
    };
    const clientId = String(s.googleTasksClientId || "").trim();
    const clientSecret = String(s.googleTasksClientSecret || "").trim();
    if (clientId) body.client_id = clientId;
    if (clientSecret) body.client_secret = clientSecret;
    const res = await httpRequest(tokenUrl(), {
        method: "POST",
        headers: {"Content-Type": "application/x-www-form-urlencoded"},
        body: formEncode(body),
        timeoutMs: 25000,
    });
    const text = decodeText(res.bytes);
    const json = parseJson(text);
    if (res.status >= 400 || !json.access_token) {
        throw new Error(`Google Tasks 刷新令牌失败（HTTP ${res.status}）：${googleErrorText(json, text) || "无响应内容"}`);
    }
    const ttl = Number(json.expires_in) || 0;
    const expiresAt = ttl > 0 ? Date.now() + ttl * 1000 : 0;
    updatePlannerSettings(plugin, {
        googleTasksAccessToken: String(json.access_token),
        googleTasksTokenExpiresAt: expiresAt,
    });
    return String(json.access_token);
}

async function getAccessToken(plugin: IPlannerPlugin, forceRefresh = false): Promise<string> {
    const s = getSettings();
    const access = String(s.googleTasksAccessToken || "").trim();
    const expiresAt = Number(s.googleTasksTokenExpiresAt) || 0;
    const fresh = access && (!expiresAt || expiresAt - Date.now() > 60_000);
    if (!forceRefresh && fresh) return access;
    if (String(s.googleTasksRefreshToken || "").trim()) return await refreshAccessToken(plugin);
    if (access) return access;
    throw new Error("请先在规划器设置里填写 Google Tasks Access Token 或 Refresh Token");
}

interface ApiResponse {
    status: number;
    json: any;
    text: string;
}

async function apiRequest(
    plugin: IPlannerPlugin,
    path: string,
    method = "GET",
    body?: unknown,
    retry = true,
): Promise<ApiResponse> {
    const token = await getAccessToken(plugin);
    const headers: Record<string, string> = {Authorization: `Bearer ${token}`};
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const res = await httpRequest(`${apiBase()}${path}`, {
        method,
        headers,
        body: body !== undefined ? JSON.stringify(body) : undefined,
        timeoutMs: 30000,
    });
    const text = decodeText(res.bytes);
    const json = parseJson(text);
    if (res.status === 401 && retry && String(getSettings().googleTasksRefreshToken || "").trim()) {
        await refreshAccessToken(plugin);
        return await apiRequest(plugin, path, method, body, false);
    }
    return {status: res.status, json, text};
}

function throwIfError(res: ApiResponse, label: string): any {
    if (res.status >= 400) {
        const detail = googleErrorText(res.json, res.text);
        throw new Error(`${label}失败（HTTP ${res.status}）${detail ? `：${detail}` : ""}`);
    }
    return res.json;
}

async function listTaskLists(plugin: IPlannerPlugin): Promise<GoogleTaskList[]> {
    const out: GoogleTaskList[] = [];
    let pageToken = "";
    for (let page = 0; page < 50; page++) {
        const qs = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
        const json = throwIfError(
            await apiRequest(plugin, `/users/@me/lists?maxResults=100${qs}`),
            "获取 Google Tasks 清单",
        );
        for (const item of (json?.items || []) as GoogleTaskList[]) {
            if (item && item.id) out.push({id: String(item.id), title: String(item.title || "").trim() || "未命名清单"});
        }
        pageToken = String(json?.nextPageToken || "");
        if (!pageToken) break;
    }
    return out;
}

async function getDefaultTaskList(plugin: IPlannerPlugin): Promise<GoogleTaskList | null> {
    try {
        const res = await apiRequest(plugin, "/users/@me/lists/@default");
        if (res.status >= 400) return null;
        const json = res.json || {};
        if (!json.id) return null;
        return {id: String(json.id), title: String(json.title || "My Tasks")};
    } catch {
        return null;
    }
}

async function createTaskListRemote(plugin: IPlannerPlugin, title: string): Promise<GoogleTaskList> {
    const json = throwIfError(
        await apiRequest(plugin, "/users/@me/lists", "POST", {title}),
        `新建 Google 清单「${title}」`,
    );
    return {id: String(json.id), title: String(json.title || title)};
}

async function listTasksRemote(plugin: IPlannerPlugin, listId: string): Promise<GoogleTask[]> {
    const out: GoogleTask[] = [];
    let pageToken = "";
    for (let page = 0; page < 100; page++) {
        const qs = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : "";
        const json = throwIfError(
            await apiRequest(
                plugin,
                `/lists/${encodeURIComponent(listId)}/tasks?maxResults=100&showCompleted=true&showHidden=true${qs}`,
            ),
            `读取 Google 清单任务（${listId}）`,
        );
        for (const item of (json?.items || []) as GoogleTask[]) {
            if (item && item.id) out.push(item);
        }
        pageToken = String(json?.nextPageToken || "");
        if (!pageToken) break;
    }
    return out;
}

async function createTaskRemote(plugin: IPlannerPlugin, listId: string, task: Partial<GoogleTask>): Promise<GoogleTask> {
    return throwIfError(
        await apiRequest(plugin, `/lists/${encodeURIComponent(listId)}/tasks`, "POST", task),
        "创建 Google 任务",
    ) as GoogleTask;
}

async function patchTaskRemote(
    plugin: IPlannerPlugin,
    listId: string,
    taskId: string,
    body: Record<string, unknown>,
): Promise<GoogleTask> {
    return throwIfError(
        await apiRequest(
            plugin,
            `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
            "PATCH",
            body,
        ),
        "更新 Google 任务",
    ) as GoogleTask;
}

class GoneError extends Error {}

async function getTaskRemote(plugin: IPlannerPlugin, listId: string, taskId: string): Promise<GoogleTask> {
    const res = await apiRequest(
        plugin,
        `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
    );
    if (res.status === 404 || res.status === 410) throw new GoneError("已从 Google 删除");
    if (res.status >= 400) {
        throw new Error(`读取 Google 任务失败（HTTP ${res.status}）：${googleErrorText(res.json, res.text)}`);
    }
    return (res.json || {}) as GoogleTask;
}

async function deleteTaskRemote(plugin: IPlannerPlugin, listId: string, taskId: string): Promise<void> {
    const res = await apiRequest(
        plugin,
        `/lists/${encodeURIComponent(listId)}/tasks/${encodeURIComponent(taskId)}`,
        "DELETE",
    );
    if (res.status >= 400 && res.status !== 404 && res.status !== 410) {
        throw new Error(`删除 Google 任务失败（HTTP ${res.status}）：${googleErrorText(res.json, res.text)}`);
    }
}

type SyncOp =
    | {kind: "link"; task: Task; gtId: string; listId: string; base: GoogleTasksBaseline}
    | {kind: "create"; task: Task; listId: string; base: GoogleTasksBaseline}
    | {kind: "patch"; task: Task; gtId: string; listId: string; body: Record<string, unknown>; base: GoogleTasksBaseline}
    | {kind: "pullUpdate"; task: Task; gtId: string; changes: Partial<Task>; base: GoogleTasksBaseline}
    | {kind: "pullCreate"; gtId: string; listId: string; localListId: string; gt: GoogleTask; base: GoogleTasksBaseline}
    | {kind: "orphan"; task: Task; gtId: string};

function pushGroup<T>(map: Map<string, T[]>, key: string, item: T): void {
    const arr = map.get(key);
    if (arr) arr.push(item);
    else map.set(key, [item]);
}

function makePullChanges(task: Task, remote: GoogleTasksBaseline): Partial<Task> {
    const changes: Partial<Task> = {};
    if (remote.title && remote.title !== task.title) changes.title = remote.title;
    if (normalizeYmd(remote.due) !== normalizeYmd(task.due)) changes.due = (remote.due || undefined) as Task["due"];
    if (remote.status === "completed" && task.status !== "done") {
        changes.status = "done";
        changes.doneAt = Date.now();
    } else if (remote.status === "needsAction" && task.status === "done") {
        changes.status = "todo";
        changes.doneAt = undefined;
    }
    if (String(remote.notes || "") !== String(task.note || "")) changes.note = remote.notes || "";
    return changes;
}

export function formatGoogleTasksSyncResult(result: GoogleTasksSyncResult): string {
    const parts = [`推送 ${result.pushed}`, `拉取 ${result.pulled}`, `关联 ${result.linked}`];
    if (result.deleted) parts.push(`删除 ${result.deleted}`);
    if (result.orphaned) parts.push(`归档 ${result.orphaned}`);
    if (result.blocked) parts.push(`已拦截 ${result.blocked}（需手动确认）`);
    if (result.errors.length) parts.push(`错误 ${result.errors.length}`);
    return parts.join(" · ");
}

/**
 * 执行一次双向同步。手动触发传 {confirmed: true}；启动自动同步用默认值（只做安全写入，
 * 不做删除核对与大批量写操作）。
 */
export async function syncGoogleTasks(
    plugin: IPlannerPlugin,
    opts: GoogleTasksSyncOptions = {},
): Promise<GoogleTasksSyncResult> {
    const s = getSettings();
    if (!s.googleTasksEnabled) throw new Error("请先在规划器设置中开启 Google Tasks 同步");
    if (!String(s.googleTasksAccessToken || "").trim() && !String(s.googleTasksRefreshToken || "").trim()) {
        throw new Error("请先在设置里填写 Google Tasks Access Token 或 Refresh Token");
    }
    const result: GoogleTasksSyncResult = {
        pushed: 0, pulled: 0, linked: 0, deleted: 0, orphaned: 0, blocked: 0, errors: [], notes: [],
    };
    const report = opts.onProgress || (() => {});
    report({phase: "auth", done: 0, total: 0});

    // 触发一次 token 检查/续期；后续 API 401 也会自动刷新重试
    await getAccessToken(plugin);

    let gtLists: GoogleTaskList[] = [];
    try {
        gtLists = await listTaskLists(plugin);
    } catch (e) {
        throw new Error(`获取 Google Tasks 清单失败：${(e as Error)?.message || e}`);
    }
    const defaultList = await getDefaultTaskList(plugin);
    const defaultListId = defaultList?.id
        || gtLists.find(l => /^(my tasks|我的任务|我的人物)$/i.test(l.title))?.id
        || "";

    const state = cloneState(getGoogleTasksSyncState());

    // 1) 先处理本地删除墓碑（无条件执行，避免后续计划把已删任务重新拉回）
    if (state.pendingDeletes.length) {
        const remaining: typeof state.pendingDeletes = [];
        for (const del of state.pendingDeletes) {
            const listId = del.list || defaultListId;
            if (!listId) {
                remaining.push(del);
                result.errors.push(`待删除任务 ${del.id} 缺少 Google 清单 id`);
                continue;
            }
            try {
                await deleteTaskRemote(plugin, listId, del.id);
                delete state.baselines[del.id];
                result.deleted++;
                result.notes.push(`已删除 Google 任务 ${del.id}`);
            } catch (e) {
                remaining.push(del);
                result.errors.push(`删除 Google 任务 ${del.id} 失败：${(e as Error)?.message || e}`);
            }
        }
        state.pendingDeletes = remaining;
    }

    // 2) 本地清单 ↔ Google 清单映射 + 远端清单发现
    const lists: TaskList[] = getLists().slice();
    const listIdToGoogle = new Map<string, string>();
    const googleToLocal = new Map<string, string>();
    const gtById = new Map<string, GoogleTaskList>(gtLists.map(l => [l.id, l]));
    for (const list of lists) {
        const mapped = state.listMap[list.id];
        if (mapped && gtById.has(mapped) && !googleToLocal.has(mapped)) {
            listIdToGoogle.set(list.id, mapped);
            googleToLocal.set(mapped, list.id);
        }
    }
    const inbox = lists.find(l => l.id === INBOX_LIST_ID);
    if (inbox && defaultListId) {
        const prev = listIdToGoogle.get(inbox.id);
        if (prev && prev !== defaultListId) googleToLocal.delete(prev);
        listIdToGoogle.set(inbox.id, defaultListId);
        googleToLocal.set(defaultListId, inbox.id);
        state.listMap[inbox.id] = defaultListId;
        if (!gtById.has(defaultListId)) {
            const dl = defaultList || {id: defaultListId, title: "My Tasks"};
            gtLists.push(dl);
            gtById.set(dl.id, dl);
        }
    }
    for (const list of lists) {
        if (listIdToGoogle.has(list.id)) continue;
        const desiredName = list.name.trim() || "未命名清单";
        let target = gtLists.find(g =>
            g.id !== defaultListId
            && !googleToLocal.has(g.id)
            && g.title.trim().toLowerCase() === desiredName.toLowerCase());
        if (!target) {
            try {
                target = await createTaskListRemote(plugin, desiredName);
                gtLists.push(target);
                gtById.set(target.id, target);
                result.linked++;
                result.notes.push(`新建 Google 清单「${desiredName}」`);
            } catch (e) {
                result.errors.push(`新建 Google 清单「${desiredName}」失败：${(e as Error)?.message || e}`);
                continue;
            }
        }
        listIdToGoogle.set(list.id, target.id);
        googleToLocal.set(target.id, list.id);
        state.listMap[list.id] = target.id;
    }
    const ignored = new Set(state.ignoredLists.map(x => x.trim().toLowerCase()));
    for (const gl of gtLists) {
        if (googleToLocal.has(gl.id)) continue;
        const title = gl.title.trim();
        if (!title || ignored.has(title.toLowerCase())) continue;
        const created = addTaskList(plugin, title);
        state.listMap[created.id] = gl.id;
        listIdToGoogle.set(created.id, gl.id);
        googleToLocal.set(gl.id, created.id);
        result.linked++;
        result.notes.push(`发现 Google 清单「${title}」`);
    }
    replaceGoogleTasksSyncState(plugin, state);

    // 3) 拉取每个相关清单的远端任务
    const allTasks = getTasks().filter(t => !t.googleOrphaned && !isBlankTitle(t.title));
    const linkedByList = new Map<string, Task[]>();
    const unlinkedByList = new Map<string, Task[]>();
    const googleIdsToFetch = new Set<string>(Array.from(googleToLocal.keys()));
    const linkedGoogleIds = new Set<string>();
    for (const t of allTasks) {
        if (t.googleId) {
            linkedGoogleIds.add(t.googleId);
            let gid = t.googleList || "";
            if (!gid) {
                const mapped = listIdToGoogle.get(t.listId) || (inbox ? listIdToGoogle.get(inbox.id) : "") || defaultListId;
                gid = mapped || "";
            }
            if (gid) {
                googleIdsToFetch.add(gid);
                pushGroup(linkedByList, gid, t);
            } else {
                result.errors.push(`任务「${t.title}」已关联 Google 但缺少清单映射`);
            }
        } else {
            const gid = listIdToGoogle.get(t.listId) || (inbox ? listIdToGoogle.get(inbox.id) : "") || defaultListId || "";
            if (gid) pushGroup(unlinkedByList, gid, t);
        }
    }
    report({phase: "fetching", done: 0, total: googleIdsToFetch.size});
    const gtByList = new Map<string, GoogleTask[]>();
    const gtIndexByList = new Map<string, Map<string, GoogleTask>>();
    let fetched = 0;
    for (const listId of googleIdsToFetch) {
        try {
            const tasks = await listTasksRemote(plugin, listId);
            gtByList.set(listId, tasks);
            const index = new Map<string, GoogleTask>();
            for (const gt of tasks) if (gt.id) index.set(gt.id, gt);
            gtIndexByList.set(listId, index);
        } catch (e) {
            result.errors.push(`读取 Google 清单 ${listId} 失败：${(e as Error)?.message || e}`);
        }
        report({phase: "fetching", done: ++fetched, total: googleIdsToFetch.size});
    }

    const pendingDeleteIds = new Set(state.pendingDeletes.map(d => d.id));
    const ops: SyncOp[] = [];
    const usedGtIds = new Set<string>();

    const mergeLinked = (task: Task, listId: string, gt: GoogleTask): void => {
        if (!gt.id) return;
        const gtId = gt.id;
        usedGtIds.add(gtId);
        const remote = googleBase(gt);
        const base = state.baselines[gtId] || remote;
        const local = taskBase(task);
        if (!sameBase(local, base)) {
            ops.push({
                kind: "patch",
                task,
                gtId,
                listId,
                base: local,
                body: {
                    title: local.title,
                    status: local.status,
                    due: local.due ? toGTDue(local.due) : null,
                    notes: local.notes || "",
                },
            });
        } else if (!sameBase(remote, base)) {
            const changes = makePullChanges(task, remote);
            if (Object.keys(changes).length) {
                ops.push({kind: "pullUpdate", task, gtId, changes, base: remote});
            } else {
                state.baselines[gtId] = remote;
            }
        } else {
            state.baselines[gtId] = base;
        }
    };

    // 3a) 已关联任务：三方合并；远端缺失时手动同步才做孤儿归档确认
    for (const [listId, tasks] of linkedByList) {
        const index = gtIndexByList.get(listId);
        for (const task of tasks) {
            if (!task.googleId) continue;
            const gt = index?.get(task.googleId);
            if (gt && !gt.deleted) {
                mergeLinked(task, listId, gt);
                continue;
            }
            if (!opts.confirmed) continue;
            try {
                const remote = await getTaskRemote(plugin, listId, task.googleId);
                if (remote.deleted) {
                    ops.push({kind: "orphan", task, gtId: task.googleId});
                } else {
                    mergeLinked(task, listId, remote);
                }
            } catch (e) {
                if (e instanceof GoneError || (e as any)?.name === "GoneError") {
                    ops.push({kind: "orphan", task, gtId: task.googleId});
                } else {
                    result.errors.push(`核对 Google 任务「${task.title}」失败：${(e as Error)?.message || e}`);
                }
            }
        }
    }

    // 3b) 未关联本地任务：同清单按标题匹配则关联，否则创建
    for (const [listId, tasks] of unlinkedByList) {
        const remoteTasks = gtByList.get(listId);
        if (!remoteTasks) continue;
        const unlinkedByTitle = new Map<string, GoogleTask>();
        for (const gt of remoteTasks) {
            if (!gt.id || gt.deleted || usedGtIds.has(gt.id) || linkedGoogleIds.has(gt.id) || pendingDeleteIds.has(gt.id)) continue;
            const key = (gt.title || "").trim();
            if (key && !unlinkedByTitle.has(key)) unlinkedByTitle.set(key, gt);
        }
        for (const task of tasks) {
            const match = unlinkedByTitle.get((task.title || "").trim());
            if (match && match.id && !usedGtIds.has(match.id)) {
                usedGtIds.add(match.id);
                ops.push({kind: "link", task, gtId: match.id, listId, base: googleBase(match)});
            } else {
                ops.push({kind: "create", task, listId, base: taskBase(task)});
            }
        }
    }

    // 3c) 远端未关联任务：拉取为本地任务（跳过已完成/空标题/墓碑）
    for (const [listId, remoteTasks] of gtByList) {
        const localListId = googleToLocal.get(listId) || (inbox ? inbox.id : INBOX_LIST_ID);
        for (const gt of remoteTasks) {
            if (!gt.id || gt.deleted || usedGtIds.has(gt.id) || linkedGoogleIds.has(gt.id) || pendingDeleteIds.has(gt.id)) continue;
            if (gt.status === "completed" || isBlankTitle(gt.title)) continue;
            ops.push({
                kind: "pullCreate",
                gtId: gt.id,
                listId,
                localListId,
                gt,
                base: googleBase(gt),
            });
            usedGtIds.add(gt.id);
        }
    }

    // 4) 批量写操作保护：未确认（自动）同步时只执行安全的关联操作
    const writeOps = ops.filter(o => o.kind !== "link").length;
    if (!opts.confirmed && writeOps > MAX_WRITES_PER_RUN) {
        result.blocked = writeOps;
        result.errors.push(`批量变更保护：本次有 ${writeOps} 个写操作（上限 ${MAX_WRITES_PER_RUN}），请手动点击「立即同步」确认`);
        for (const op of ops) {
            if (op.kind !== "link") continue;
            setTaskGoogleLink(plugin, op.task.id, op.gtId, op.listId);
            state.baselines[op.gtId] = op.base;
            result.linked++;
        }
        state.lastSyncAt = Date.now();
        state.lastSummary = formatGoogleTasksSyncResult(result);
        replaceGoogleTasksSyncState(plugin, state);
        return result;
    }

    // 5) 应用计划
    report({phase: "applying", done: 0, total: ops.length});
    let applied = 0;
    for (const op of ops) {
        try {
            if (op.kind === "link") {
                setTaskGoogleLink(plugin, op.task.id, op.gtId, op.listId);
                state.baselines[op.gtId] = op.base;
                result.linked++;
            } else if (op.kind === "create") {
                const created = await createTaskRemote(plugin, op.listId, {
                    title: op.base.title,
                    notes: op.base.notes || "",
                    status: op.base.status,
                    ...(op.base.due ? {due: toGTDue(op.base.due)} : {}),
                });
                if (created?.id) {
                    setTaskGoogleLink(plugin, op.task.id, String(created.id), op.listId);
                    state.baselines[String(created.id)] = {
                        ...op.base,
                        title: String(created.title || op.base.title),
                        status: created.status === "completed" ? "completed" : op.base.status,
                        due: created.due ? fromGTDue(created.due) : op.base.due,
                        notes: created.notes !== undefined ? String(created.notes || "") : (op.base.notes || ""),
                    };
                }
                result.pushed++;
            } else if (op.kind === "patch") {
                await patchTaskRemote(plugin, op.listId, op.gtId, op.body);
                state.baselines[op.gtId] = op.base;
                result.pushed++;
            } else if (op.kind === "pullUpdate") {
                updateTask(plugin, op.task.id, op.changes);
                state.baselines[op.gtId] = op.base;
                result.pulled++;
            } else if (op.kind === "pullCreate") {
                addTask(plugin, {
                    title: String(op.gt.title || "").trim(),
                    note: String(op.gt.notes || ""),
                    status: op.gt.status === "completed" ? "done" : "todo",
                    due: fromGTDue(op.gt.due) || undefined,
                    listId: op.localListId,
                    googleId: op.gtId,
                    googleList: op.listId,
                    priority: 0,
                });
                state.baselines[op.gtId] = op.base;
                result.pulled++;
            } else if (op.kind === "orphan") {
                updateTask(plugin, op.task.id, {googleId: undefined, googleList: undefined, googleOrphaned: true});
                delete state.baselines[op.gtId];
                result.orphaned++;
                result.notes.push(`远端已删除，「${op.task.title}」已取消关联并归档`);
            }
        } catch (e) {
            result.errors.push(`${op.kind} 失败：${(e as Error)?.message || e}`);
        }
        report({phase: "applying", done: ++applied, total: ops.length});
    }

    // 6) 删除核对（仅手动确认同步）：本地已无对应任务但远端仍存在的残留项
    if (opts.confirmed) {
        const currentLinks = new Set(
            getTasks().filter(t => t.googleId && !t.googleOrphaned).map(t => t.googleId as string),
        );
        const leftovers: Array<{gtId: string; listId: string}> = [];
        for (const gtId of Object.keys(state.baselines)) {
            if (currentLinks.has(gtId) || pendingDeleteIds.has(gtId)) continue;
            for (const [listId, index] of gtIndexByList) {
                const gt = index.get(gtId);
                if (gt && !gt.deleted) {
                    leftovers.push({gtId, listId});
                    break;
                }
            }
        }
        const guard = Math.max(15, Math.ceil(currentLinks.size * 0.25));
        if (leftovers.length > guard) {
            result.blocked += leftovers.length;
            result.errors.push(`删除保护：发现 ${leftovers.length} 个本地已不存在的远端任务（上限 ${guard}），已跳过删除；请确认后重试`);
        } else {
            for (const item of leftovers) {
                try {
                    await deleteTaskRemote(plugin, item.listId, item.gtId);
                    delete state.baselines[item.gtId];
                    result.deleted++;
                    result.notes.push(`清理残留 Google 任务 ${item.gtId}`);
                } catch (e) {
                    result.errors.push(`清理残留 Google 任务 ${item.gtId} 失败：${(e as Error)?.message || e}`);
                }
            }
        }
    }

    state.lastSyncAt = Date.now();
    state.lastSummary = formatGoogleTasksSyncResult(result);
    replaceGoogleTasksSyncState(plugin, state);
    report({phase: "done", done: ops.length, total: ops.length});
    return result;
}