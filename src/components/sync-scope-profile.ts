// 同步内容配置（多份）：
// - 设置页与 OneDrive / 局域网任务表单共用；
// - 任务只存 profile id，实际勾选内容集中在 syncContentProfiles；
// - 旧版单份 syncContentScope 会在加载配置时迁移成 id=default 的一份配置。
import {Dialog, showMessage} from "siyuan";
import {saveConfig} from "../utils/config";
import {
    DEFAULT_SYNC_PROFILE_ID,
    DEFAULT_SYNC_PROFILE,
    SYNC_SCOPE_ITEMS,
    SyncContentProfile,
    type SyncScope,
    newSyncProfileId,
    normalizeSyncProfiles,
    normalizeSyncScope,
    resolveSyncProfile,
} from "../utils/sync-scope";

export interface SyncProfileState {
    profiles: SyncContentProfile[];
    defaultId: string;
}

/** 读取当前配置里的全部同步内容配置；没有时按旧版单份范围生成“默认” */
export function loadSyncProfiles(plugin: any): SyncProfileState {
    const profiles = normalizeSyncProfiles(plugin?.config?.syncContentProfiles, plugin?.config?.syncContentScope);
    const defaultId = resolveSyncProfile(profiles, plugin?.config?.syncContentDefaultId || DEFAULT_SYNC_PROFILE_ID).id;
    return {profiles, defaultId};
}

/** 保存全部同步内容配置（任务表单/设置页新建、改名、删除时立即落盘） */
export async function persistSyncProfiles(plugin: any, profiles: SyncContentProfile[], defaultId: string): Promise<SyncProfileState> {
    const normalized = normalizeSyncProfiles(profiles, plugin?.config?.syncContentScope);
    const nextDefaultId = resolveSyncProfile(normalized, defaultId).id;
    plugin.config.syncContentProfiles = normalized;
    plugin.config.syncContentDefaultId = nextDefaultId;
    // 兼容旧版/旧任务：同步内容主字段仍指向默认配置，回退到旧版插件时也能读到一份完整范围
    plugin.config.syncContentScope = resolveSyncProfile(normalized, nextDefaultId).scope;
    await saveConfig(plugin, plugin.config);
    return {profiles: normalized, defaultId: nextDefaultId};
}

/** 把旧任务自带的 scope 变成一份可复用的命名配置；返回是否有改动 */
export function attachLegacyTaskProfiles(
    profiles: SyncContentProfile[],
    tasks: Array<{id: string; name?: string; scopeId?: string; scope?: any}>,
): boolean {
    let changed = false;
    for (const task of tasks) {
        if (task.scopeId || !task.scope) continue;
        const id = `legacy-${task.id}`;
        let profile = profiles.find(item => item.id === id);
        if (!profile) {
            profile = createSyncProfile(profiles, `${task.name || "旧任务"} 的范围`);
            profile.id = id;
            profile.scope = normalizeSyncScope(task.scope);
            profiles.push(profile);
        }
        task.scopeId = profile.id;
        changed = true;
    }
    return changed;
}

/** 生成一份新配置（空范围 = 仅笔记与附件） */
export function createSyncProfile(profiles: SyncContentProfile[], name: string): SyncContentProfile {
    const base = (name || "").trim() || "同步内容配置";
    let finalName = base;
    for (let i = 2; i < 100 && profiles.some(p => p.name === finalName); i++) {
        finalName = `${base} ${i}`;
    }
    return {
        id: newSyncProfileId(),
        name: finalName,
        scope: {...DEFAULT_SYNC_PROFILE.scope},
    };
}

/** 把配置列表填进 select；任务表单末尾追加“新建…”入口 */
export function fillSyncProfileSelect(
    select: HTMLSelectElement,
    profiles: SyncContentProfile[],
    selectedId: string,
    includeCreateOption = true,
): void {
    select.innerHTML = "";
    for (const profile of profiles) {
        const option = document.createElement("option");
        option.value = profile.id;
        option.textContent = profile.name;
        select.appendChild(option);
    }
    if (includeCreateOption) {
        const create = document.createElement("option");
        create.value = "__new__";
        create.textContent = "＋ 新建同步内容配置…";
        select.appendChild(create);
    }
    select.value = profiles.some(p => p.id === selectedId) ? selectedId : (profiles[0]?.id || "");
}

/** 勾选摘要，用于任务表单/设置页标题旁的说明 */
export function syncProfileSummary(profile: SyncContentProfile | undefined): string {
    if (!profile) return "仅笔记与附件";
    const labels = SYNC_SCOPE_ITEMS
        .filter(item => profile.scope[item.key] === true)
        .map(item => item.label.replace(/\(.*\)$/, ""));
    return labels.length ? labels.join(" / ") : "仅笔记与附件";
}

/** 新建/改名共用的轻量输入弹窗 */
export function promptSyncProfileName(title: string, initial = ""): Promise<string | null> {
    return new Promise(resolve => {
        let settled = false;
        let finish: (value: string | null) => void;
        const dialog = new Dialog({
            title,
            width: "420px",
            content: `
                <div class="b3-dialog__content">
                    <input class="b3-text-field fn__block" id="syfe-scope-profile-name" placeholder="例如：完整同步 / 仅笔记" />
                    <div style="margin-top:8px;font-size:12px;opacity:.65;">
                        名称只用于区分多份同步内容配置，可随时在设置页改名。
                    </div>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" id="syfe-scope-profile-cancel">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-scope-profile-ok">确定</button>
                </div>`,
            destroyCallback: () => {
                if (!settled) {
                    settled = true;
                    resolve(null);
                }
            },
        });
        const input = dialog.element.querySelector("#syfe-scope-profile-name") as HTMLInputElement;
        finish = (value: string | null): void => {
            if (settled) return;
            settled = true;
            resolve(value);
            dialog.destroy();
        };
        const submit = (): void => {
            const value = (input.value || "").trim();
            if (!value) {
                showMessage("请输入配置名称", 2500, "error");
                input.focus();
                return;
            }
            finish(value);
        };
        input.value = initial;
        dialog.element.querySelector("#syfe-scope-profile-cancel")?.addEventListener("click", () => finish(null));
        dialog.element.querySelector("#syfe-scope-profile-ok")?.addEventListener("click", submit);
        input.addEventListener("keydown", event => {
            if (event.key === "Enter") {
                event.preventDefault();
                submit();
            } else if (event.key === "Escape") {
                event.preventDefault();
                finish(null);
            }
        });
        setTimeout(() => {
            input.focus();
            input.select();
        }, 50);
    });
}

/** 新建/编辑配置时勾选具体同步内容 */
export function promptSyncProfileScope(name: string, initialScope?: SyncScope): Promise<SyncScope | null> {
    return new Promise(resolve => {
        let settled = false;
        const finish = (value: SyncScope | null): void => {
            if (settled) return;
            settled = true;
            resolve(value);
            dialog.destroy();
        };
        const checks = SYNC_SCOPE_ITEMS.map(item => `
            <label style="display:flex;align-items:center;gap:6px;white-space:nowrap;">
                <input type="checkbox" data-key="${item.key}"${initialScope?.[item.key] === true ? " checked" : ""} />
                <span>${item.label}</span>
            </label>`).join("");
        const dialog = new Dialog({
            title: "同步内容配置",
            width: "520px",
            content: `
                <div class="b3-dialog__content">
                    <div style="margin-bottom:10px;">配置：<b id="syfe-scope-profile-title"></b></div>
                    <div id="syfe-scope-profile-checks" style="display:flex;flex-wrap:wrap;gap:8px 18px;">${checks}</div>
                    <div style="margin-top:10px;font-size:12px;opacity:.65;">
                        不勾选 = 仅同步笔记与附件；只有本端根覆盖整个工作空间或 data 根时这些选项才生效。
                    </div>
                </div>
                <div class="b3-dialog__action">
                    <button class="b3-button b3-button--cancel" id="syfe-scope-profile-cancel">取消</button>
                    <button class="b3-button b3-button--text" id="syfe-scope-profile-ok">确定</button>
                </div>`,
            destroyCallback: () => {
                if (!settled) {
                    settled = true;
                    resolve(null);
                }
            },
        });
        const title = dialog.element.querySelector("#syfe-scope-profile-title");
        if (title) title.textContent = name;
        dialog.element.querySelector("#syfe-scope-profile-cancel")?.addEventListener("click", () => finish(null));
        dialog.element.querySelector("#syfe-scope-profile-ok")?.addEventListener("click", () => {
            const scope: SyncScope = {};
            dialog.element.querySelectorAll<HTMLInputElement>("#syfe-scope-profile-checks input[data-key]").forEach(input => {
                scope[input.dataset.key as keyof SyncScope] = input.checked;
            });
            finish(scope);
        });
    });
}

/** 任务表单里的“新建…”：输入名称、勾选内容、落盘并返回新配置 */
export async function createSyncProfileInteractive(
    plugin: any,
    profiles: SyncContentProfile[],
    defaultId: string,
): Promise<SyncProfileState & {created?: SyncContentProfile}> {
    const name = await promptSyncProfileName("新建同步内容配置");
    if (name === null) return {profiles, defaultId};
    const scope = await promptSyncProfileScope(name);
    if (scope === null) return {profiles, defaultId};
    const created = createSyncProfile(profiles, name);
    created.scope = scope;
    const next = [...profiles, created];
    const saved = await persistSyncProfiles(plugin, next, defaultId || created.id);
    return {...saved, created};
}

/** 任务表单里的“编辑…”：改选中配置的勾选内容并落盘 */
export async function editSyncProfileInteractive(
    plugin: any,
    profiles: SyncContentProfile[],
    defaultId: string,
    profile: SyncContentProfile,
): Promise<SyncProfileState> {
    const scope = await promptSyncProfileScope(profile.name, profile.scope);
    if (scope === null) return {profiles, defaultId};
    const next = profiles.map(item => item.id === profile.id ? {...item, scope} : item);
    return persistSyncProfiles(plugin, next, defaultId);
}
