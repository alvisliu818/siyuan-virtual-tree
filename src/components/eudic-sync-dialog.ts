// 欧路词典生词本同步弹窗(并入自 FleurDict 的欧路子集)。
//
// 四个动作:测试连接 / 上传本地新增 / 拉取欧路新增 / 双向同步。
// 只使用欧路官方 OpenAPI 的生词本接口;Token 存在插件数据 eudic.json。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {
    DEFAULT_EUDIC_CONFIG,
    fetchEudicWords,
    planEudicSync,
    pushEudicWords,
    sanitizeEudicConfig,
    testEudicConnection,
    type EudicConfig,
} from "../utils/eudic";
import {addWordbookEntry, getWordbookEntries} from "../utils/wordbook";

const STORAGE_KEY = "eudic.json";
const MAX_PULL = 500;

function escapeHTML(s: string): string {
    return String(s || "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;");
}

export async function openEudicSyncDialog(plugin: Plugin): Promise<void> {
    let cfg: EudicConfig = {...DEFAULT_EUDIC_CONFIG};
    try {
        cfg = sanitizeEudicConfig(await plugin.loadData(STORAGE_KEY));
    } catch {
        cfg = {...DEFAULT_EUDIC_CONFIG};
    }

    const dlg = new Dialog({
        title: "欧路词典 · 生词本同步",
        width: "560px",
        content: `<div class="b3-dialog__content syfe-eudic">
    <div class="syfe-eudic__hint">
        用欧路官方 OpenAPI 双向同步生词本：本地新增 → 欧路，欧路新增 → 本地（释义取欧路返回的 exp）。
        Token 在「欧路开放平台 · 我的 · OpenAPI」申请，只保存在本机插件数据里，不会写进笔记。
    </div>
    <label class="syfe-eudic__field">
        <span>API Token</span>
        <input class="b3-text-field" id="syfe-eudic-token" type="password" autocomplete="off"
            placeholder="粘贴 NIS token" value="${escapeHTML(cfg.token)}" />
    </label>
    <div class="syfe-eudic__row">
        <label class="syfe-eudic__field">
            <span>语言</span>
            <input class="b3-text-field" id="syfe-eudic-lang" value="${escapeHTML(cfg.language)}" placeholder="en" />
        </label>
        <label class="syfe-eudic__field">
            <span>分类 ID</span>
            <input class="b3-text-field" id="syfe-eudic-category" value="${escapeHTML(cfg.categoryId)}" placeholder="0 = 默认生词本" />
        </label>
    </div>
    <div class="syfe-eudic__actions">
        <button class="b3-button b3-button--text" id="syfe-eudic-test">测试连接</button>
        <button class="b3-button b3-button--outline" id="syfe-eudic-push">上传本地新增</button>
        <button class="b3-button b3-button--outline" id="syfe-eudic-pull">拉取欧路新增</button>
        <button class="b3-button" id="syfe-eudic-sync">双向同步</button>
    </div>
    <div class="syfe-eudic__status" id="syfe-eudic-status"></div>
</div>`,
    });

    const root = dlg.element;
    const tokenEl = root.querySelector("#syfe-eudic-token") as HTMLInputElement;
    const langEl = root.querySelector("#syfe-eudic-lang") as HTMLInputElement;
    const categoryEl = root.querySelector("#syfe-eudic-category") as HTMLInputElement;
    const statusEl = root.querySelector("#syfe-eudic-status") as HTMLElement;
    const buttons = ["test", "push", "pull", "sync"].map(id =>
        root.querySelector(`#syfe-eudic-${id}`) as HTMLButtonElement);

    let busy = false;

    const readConfig = (): EudicConfig => sanitizeEudicConfig({
        token: tokenEl.value,
        language: langEl.value,
        categoryId: categoryEl.value,
    });

    const persist = async (next: EudicConfig): Promise<void> => {
        cfg = next;
        try {
            await plugin.saveData(STORAGE_KEY, next);
        } catch (e) {
            showMessage(`保存欧路配置失败：${(e as Error)?.message || e}`, 4000, "error");
        }
    };

    const setBusy = (value: boolean, text: string): void => {
        busy = value;
        for (const btn of buttons) btn.disabled = value;
        statusEl.textContent = text;
    };

    const run = async (action: "test" | "push" | "pull" | "sync"): Promise<void> => {
        if (busy) return;
        const next = readConfig();
        if (!next.token) {
            showMessage("先填欧路 API Token", 3000, "error");
            tokenEl.focus();
            return;
        }
        await persist(next);
        setBusy(true, "连接欧路…");
        try {
            if (action === "test") {
                const count = await testEudicConnection(next);
                statusEl.textContent = `连接正常，欧路有 ${count} 个生词分类。`;
                return;
            }
            setBusy(true, "拉取欧路生词本…");
            const remote = await fetchEudicWords(next);
            const local = getWordbookEntries();
            const plan = planEudicSync(local, remote);
            statusEl.textContent = `欧路 ${plan.remoteCount} 条，本地新增 ${plan.toRemote.length} 条，欧路新增 ${plan.toLocal.length} 条。`;

            let uploaded = 0;
            let failed = 0;
            if (action !== "pull" && plan.toRemote.length) {
                setBusy(true, `上传 ${plan.toRemote.length} 条到欧路…`);
                const res = await pushEudicWords(next, plan.toRemote, (done, total) => {
                    statusEl.textContent = `上传到欧路 ${done}/${total}…`;
                });
                uploaded = res.added;
                failed = res.failed;
            }

            let pulled = 0;
            if (action !== "push" && plan.toLocal.length) {
                for (const item of plan.toLocal.slice(0, MAX_PULL)) {
                    addWordbookEntry({
                        word: item.word,
                        definition: item.exp || "（来自欧路词典，暂无释义）",
                    });
                    pulled++;
                }
            }

            const parts = [
                uploaded ? `上传 ${uploaded} 条` : "",
                failed ? `失败 ${failed} 条` : "",
                pulled ? `拉取 ${pulled} 条` : "",
            ].filter(Boolean);
            statusEl.textContent = parts.length ? `同步完成：${parts.join("，")}。` : "两边已经一致，没有需要同步的词。";
            if (action === "sync" || uploaded || pulled) {
                showMessage(statusEl.textContent, 3000, "info");
            }
        } catch (e) {
            statusEl.textContent = `同步失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            setBusy(false, statusEl.textContent || "");
        }
    };

    root.querySelector("#syfe-eudic-test")?.addEventListener("click", () => void run("test"));
    root.querySelector("#syfe-eudic-push")?.addEventListener("click", () => void run("push"));
    root.querySelector("#syfe-eudic-pull")?.addEventListener("click", () => void run("pull"));
    root.querySelector("#syfe-eudic-sync")?.addEventListener("click", () => void run("sync"));

    statusEl.textContent = cfg.token ? "Token 已保存，可直接同步。" : "还没有配置 Token。";
}
