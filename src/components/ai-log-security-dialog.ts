// AI 日志安全对话框：设置/解锁/修改/移除日志加密密码，并分别控制 AI 对话历史与工作流执行日志的加密开关。
import {Dialog, showMessage} from "siyuan";
import {loadLocalStateText, saveLocalStateText} from "../utils/local-state";
import {AI_CHAT_HISTORY_FILE} from "../utils/ai-chat-history";
import {AI_WORKFLOW_HISTORY_FILE} from "../utils/ai-workflow-history";
import {isAiLogEncrypted} from "../utils/ai-log-crypto";
import {
    changeAiLogPassword,
    decryptAiLogFileTextWith,
    encryptAiLogFileTextWith,
    isAiLogUnlocked,
    loadAiLogSecurityConfig,
    lockAiLogSecurity,
    peekAiLogSessionPassword,
    removeAiLogSecurityConfig,
    setAiLogEncryptionOptions,
    setupAiLogPassword,
    unlockAiLogSecurity,
    type AiLogSecurityConfig,
} from "../utils/ai-log-security";

async function rewrapLogFile(file: string, password: string, salt: string, enabled: boolean): Promise<"encrypted" | "plain" | "skipped" | "missing"> {
    const raw = await loadLocalStateText(file).catch(() => null);
    if (!raw) return "missing";
    const encrypted = isAiLogEncrypted(raw);
    let plain = raw;
    if (encrypted) {
        try {
            plain = await decryptAiLogFileTextWith(password, raw);
        } catch {
            return "skipped";
        }
    }
    if (enabled) {
        const next = await encryptAiLogFileTextWith(password, salt, plain);
        await saveLocalStateText(file, next);
        return "encrypted";
    }
    if (encrypted) {
        await saveLocalStateText(file, plain);
        return "plain";
    }
    return "skipped";
}

/** 密码输入框（type=password），用于解锁加密日志。 */
export function promptAiLogPassword(title: string, message: string): Promise<string | null> {
    return new Promise(resolve => {
        let settled = false;
        const done = (value: string | null) => {
            if (settled) return;
            settled = true;
            try { dlg.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const dlg = new Dialog({
            title,
            width: "460px",
            content: `<div class="b3-dialog__content syfe-sec-prompt">
                <div class="syfe-sec__tip">${message.replace(/[&<>"]/g, ch => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[ch] as string))}</div>
                <input class="b3-text-field" id="syfe-sec-prompt-input" type="password" placeholder="日志加密密码" autocomplete="current-password" />
            </div>
            <div class="b3-dialog__action">
                <button class="b3-button b3-button--cancel" id="syfe-sec-prompt-cancel" type="button">取消</button>
                <button class="b3-button b3-button--text" id="syfe-sec-prompt-ok" type="button">解锁</button>
            </div>`,
        });
        const input = dlg.element.querySelector("#syfe-sec-prompt-input") as HTMLInputElement;
        const ok = () => done(input.value);
        dlg.element.querySelector("#syfe-sec-prompt-ok")?.addEventListener("click", ok);
        dlg.element.querySelector("#syfe-sec-prompt-cancel")?.addEventListener("click", () => done(null));
        dlg.element.querySelector(".b3-dialog__close")?.addEventListener("click", () => done(null));
        input.addEventListener("keydown", e => {
            if (e.key === "Enter") {
                e.preventDefault();
                ok();
            } else if (e.key === "Escape") {
                e.preventDefault();
                done(null);
            }
        });
        setTimeout(() => { try { input.focus(); } catch { /* ignore */ } }, 0);
    });
}

export function openAiLogSecurityDialog(onChanged?: () => void): void {
    const dialog = new Dialog({
        title: "AI 日志安全",
        width: "620px",
        content: `<div class="b3-dialog__content syfe-sec">
            <div class="syfe-sec__status" id="syfe-sec-status">读取中…</div>
            <section class="syfe-sec__section" id="syfe-sec-setup" hidden>
                <h4>设置日志加密密码</h4>
                <p class="syfe-sec__tip">设置后默认同时加密 AI 对话历史与工作流执行日志；密码只会在本会话内存中缓存，不写入磁盘。</p>
                <div class="syfe-sec__fields">
                    <input class="b3-text-field" id="syfe-sec-setup-pass" type="password" placeholder="新密码（至少 4 位）" autocomplete="new-password" />
                    <input class="b3-text-field" id="syfe-sec-setup-confirm" type="password" placeholder="确认密码" autocomplete="new-password" />
                </div>
                <button class="b3-button b3-button--text" id="syfe-sec-setup-btn" type="button">设置密码并启用加密</button>
            </section>
            <section class="syfe-sec__section" id="syfe-sec-unlock" hidden>
                <h4>解锁当前会话</h4>
                <div class="syfe-sec__fields syfe-sec__fields--row">
                    <input class="b3-text-field" id="syfe-sec-unlock-pass" type="password" placeholder="输入日志加密密码" autocomplete="current-password" />
                    <button class="b3-button b3-button--text" id="syfe-sec-unlock-btn" type="button">解锁</button>
                    <button class="b3-button b3-button--text" id="syfe-sec-lock-btn" type="button">锁定本会话</button>
                </div>
                <p class="syfe-sec__tip">重新打开应用后需要再次解锁才能读取和写入加密日志。</p>
            </section>
            <section class="syfe-sec__section" id="syfe-sec-manage" hidden>
                <h4>加密范围</h4>
                <label class="syfe-sec__check"><input type="checkbox" id="syfe-sec-enc-chat" /> 加密 AI 对话历史（ai-chat-history.json）</label>
                <label class="syfe-sec__check"><input type="checkbox" id="syfe-sec-enc-workflow" /> 加密工作流执行日志（ai-workflow-history.json）</label>
                <div class="syfe-sec__actions">
                    <button class="b3-button b3-button--text" id="syfe-sec-save-opts" type="button">保存加密范围</button>
                    <span class="syfe-sec__hint" id="syfe-sec-opts-hint"></span>
                </div>
                <p class="syfe-sec__tip">保存时会按新的开关立即加密/解密已有日志文件；需要当前会话已解锁。</p>
            </section>
            <section class="syfe-sec__section" id="syfe-sec-changepwd" hidden>
                <h4>修改密码</h4>
                <div class="syfe-sec__fields">
                    <input class="b3-text-field" id="syfe-sec-old-pass" type="password" placeholder="旧密码" autocomplete="current-password" />
                    <input class="b3-text-field" id="syfe-sec-new-pass" type="password" placeholder="新密码（至少 4 位）" autocomplete="new-password" />
                    <input class="b3-text-field" id="syfe-sec-new-confirm" type="password" placeholder="确认新密码" autocomplete="new-password" />
                </div>
                <button class="b3-button b3-button--text" id="syfe-sec-change-btn" type="button">修改密码并重加密日志</button>
            </section>
            <section class="syfe-sec__section" id="syfe-sec-remove" hidden>
                <h4>关闭日志加密</h4>
                <div class="syfe-sec__fields syfe-sec__fields--row">
                    <input class="b3-text-field" id="syfe-sec-remove-pass" type="password" placeholder="输入密码以验证" autocomplete="current-password" />
                    <button class="b3-button b3-button--danger" id="syfe-sec-remove-btn" type="button">解密日志并移除密码</button>
                </div>
            </section>
        </div>`,
    });

    const $ = <T extends HTMLElement = HTMLElement>(sel: string) => dialog.element.querySelector(sel) as T;
    const statusEl = $("#syfe-sec-status");
    const setupSec = $("#syfe-sec-setup");
    const unlockSec = $("#syfe-sec-unlock");
    const manageSec = $("#syfe-sec-manage");
    const changeSec = $("#syfe-sec-changepwd");
    const removeSec = $("#syfe-sec-remove");
    const encChatEl = $("#syfe-sec-enc-chat") as HTMLInputElement;
    const encWorkflowEl = $("#syfe-sec-enc-workflow") as HTMLInputElement;
    const optsHintEl = $("#syfe-sec-opts-hint");
    let config: AiLogSecurityConfig | null = null;

    const notify = () => {
        try { onChanged?.(); } catch { /* ignore */ }
    };

    const refresh = async () => {
        config = await loadAiLogSecurityConfig(true);
        const unlocked = isAiLogUnlocked();
        setupSec.hidden = !!config;
        unlockSec.hidden = !config;
        manageSec.hidden = !config;
        changeSec.hidden = !config;
        removeSec.hidden = !config;
        const lockBtn = $("#syfe-sec-lock-btn") as HTMLButtonElement;
        lockBtn.disabled = !unlocked;
        const unlockPass = $("#syfe-sec-unlock-pass") as HTMLInputElement;
        unlockPass.disabled = unlocked;
        ($("#syfe-sec-unlock-btn") as HTMLButtonElement).disabled = unlocked;
        if (!config) {
            statusEl.textContent = "未设置日志加密密码：AI 对话历史与工作流执行日志以明文保存在本机库外运行态目录。";
            statusEl.dataset.state = "off";
            optsHintEl.textContent = "";
            return;
        }
        encChatEl.checked = config.encryptChat;
        encWorkflowEl.checked = config.encryptWorkflow;
        encChatEl.disabled = !unlocked;
        encWorkflowEl.disabled = !unlocked;
        ($("#syfe-sec-save-opts") as HTMLButtonElement).disabled = !unlocked;
        statusEl.dataset.state = unlocked ? "unlocked" : "locked";
        statusEl.textContent = unlocked
            ? `已设置日志加密密码 · 本会话已解锁 · 对话历史：${config.encryptChat ? "加密" : "明文"} · 工作流日志：${config.encryptWorkflow ? "加密" : "明文"}`
            : "日志已加密但当前会话未解锁：请先输入密码解锁，才能读取/写入加密日志。";
        optsHintEl.textContent = unlocked ? "" : "请先解锁后再修改加密范围";
    };

    const migrateRewrap = async (password: string, currentConfig: AiLogSecurityConfig, chat: boolean, workflow: boolean, sourcePassword = "") => {
        const srcPass = sourcePassword || password;
        const results: string[] = [];
        for (const [kind, file, enabled] of [
            ["chat", AI_CHAT_HISTORY_FILE, chat],
            ["workflow", AI_WORKFLOW_HISTORY_FILE, workflow],
        ] as const) {
            try {
                const raw = await loadLocalStateText(file);
                if (!raw) continue;
                const wasEncrypted = isAiLogEncrypted(raw);
                const plain = wasEncrypted ? await decryptAiLogFileTextWith(srcPass, raw) : raw;
                if (enabled) {
                    await saveLocalStateText(file, await encryptAiLogFileTextWith(password, currentConfig.salt, plain));
                    results.push(`${kind === "chat" ? "对话历史" : "工作流日志"}已加密`);
                } else if (wasEncrypted) {
                    await saveLocalStateText(file, plain);
                    results.push(`${kind === "chat" ? "对话历史" : "工作流日志"}已解密`);
                }
            } catch (e) {
                results.push(`${kind === "chat" ? "对话历史" : "工作流日志"}处理失败：${(e as Error)?.message || e}`);
            }
        }
        return results;
    };

    $("#syfe-sec-setup-btn")?.addEventListener("click", () => {
        void (async () => {
            const pass = ($("#syfe-sec-setup-pass") as HTMLInputElement).value;
            const confirm = ($("#syfe-sec-setup-confirm") as HTMLInputElement).value;
            if (pass.length < 4) {
                showMessage("密码至少 4 位", 3000, "info");
                return;
            }
            if (pass !== confirm) {
                showMessage("两次输入的密码不一致", 3000, "info");
                return;
            }
            try {
                const cfg = await setupAiLogPassword(pass);
                const results = await migrateRewrap(pass, cfg, cfg.encryptChat, cfg.encryptWorkflow);
                showMessage(results.length ? `已设置密码并启用加密：${results.join("，")}` : "已设置日志加密密码", 4000, "info");
                ($("#syfe-sec-setup-pass") as HTMLInputElement).value = "";
                ($("#syfe-sec-setup-confirm") as HTMLInputElement).value = "";
                await refresh();
                notify();
            } catch (e) {
                showMessage(`设置失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        })();
    });

    $("#syfe-sec-unlock-btn")?.addEventListener("click", () => {
        void (async () => {
            const pass = ($("#syfe-sec-unlock-pass") as HTMLInputElement).value;
            if (!pass) return;
            const ok = await unlockAiLogSecurity(pass);
            if (!ok) {
                showMessage("密码错误", 3000, "error");
                return;
            }
            ($("#syfe-sec-unlock-pass") as HTMLInputElement).value = "";
            showMessage("已解锁日志加密", 2500, "info");
            await refresh();
            notify();
        })();
    });

    $("#syfe-sec-lock-btn")?.addEventListener("click", () => {
        lockAiLogSecurity();
        showMessage("已锁定本会话，日志密码缓存已清除", 2500, "info");
        void refresh();
        notify();
    });

    $("#syfe-sec-save-opts")?.addEventListener("click", () => {
        void (async () => {
            try {
                const chat = encChatEl.checked;
                const workflow = encWorkflowEl.checked;
                const cfg = await setAiLogEncryptionOptions({encryptChat: chat, encryptWorkflow: workflow});
                const pass = peekAiLogSessionPassword();
                const results = await migrateRewrap(pass, cfg, chat, workflow);
                showMessage(results.length ? `加密范围已保存：${results.join("，")}` : "加密范围已保存", 3500, "info");
                await refresh();
                notify();
            } catch (e) {
                showMessage(`保存失败：${(e as Error)?.message || e}`, 3500, "error");
            }
        })();
    });

    $("#syfe-sec-change-btn")?.addEventListener("click", () => {
        void (async () => {
            const oldPass = ($("#syfe-sec-old-pass") as HTMLInputElement).value;
            const newPass = ($("#syfe-sec-new-pass") as HTMLInputElement).value;
            const confirm = ($("#syfe-sec-new-confirm") as HTMLInputElement).value;
            if (newPass.length < 4) {
                showMessage("新密码至少 4 位", 3000, "info");
                return;
            }
            if (newPass !== confirm) {
                showMessage("两次输入的新密码不一致", 3000, "info");
                return;
            }
            try {
                const cfg = await changeAiLogPassword(oldPass, newPass);
                const results = await migrateRewrap(newPass, cfg, cfg.encryptChat, cfg.encryptWorkflow, oldPass);
                showMessage(results.length ? `密码已修改：${results.join("，")}` : "密码已修改", 4000, "info");
                ($("#syfe-sec-old-pass") as HTMLInputElement).value = "";
                ($("#syfe-sec-new-pass") as HTMLInputElement).value = "";
                ($("#syfe-sec-new-confirm") as HTMLInputElement).value = "";
                await refresh();
                notify();
            } catch (e) {
                showMessage(`修改失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        })();
    });

    $("#syfe-sec-remove-btn")?.addEventListener("click", () => {
        void (async () => {
            const pass = ($("#syfe-sec-remove-pass") as HTMLInputElement).value;
            if (!pass) return;
            const ok = await unlockAiLogSecurity(pass);
            if (!ok) {
                showMessage("密码错误，未移除加密", 3500, "error");
                return;
            }
            try {
                const results: string[] = [];
                for (const [label, file] of [["对话历史", AI_CHAT_HISTORY_FILE], ["工作流日志", AI_WORKFLOW_HISTORY_FILE]] as const) {
                    const raw = await loadLocalStateText(file);
                    if (!raw) continue;
                    if (isAiLogEncrypted(raw)) {
                        const plain = await decryptAiLogFileTextWith(pass, raw);
                        await saveLocalStateText(file, plain);
                        results.push(`${label}已解密为明文`);
                    }
                }
                await removeAiLogSecurityConfig();
                showMessage(results.length ? `已移除密码：${results.join("，")}` : "已移除日志加密密码", 4000, "info");
                ($("#syfe-sec-remove-pass") as HTMLInputElement).value = "";
                await refresh();
                notify();
            } catch (e) {
                showMessage(`移除失败：${(e as Error)?.message || e}`, 4000, "error");
            }
        })();
    });

    void refresh();
}