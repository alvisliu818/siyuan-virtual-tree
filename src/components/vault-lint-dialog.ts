// 库巡检面板(vault-lint):断链 / 重名 / 空笔记 / 陈旧 / 缺字段 / 标签变体 / 孤立附件。
// 扫描是显式动作,不在插件启动时读全库;所有规则只读,导出报告写到 /data/Diagnostics。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {mkdir, writeFile} from "../api/file";
import {openFileTab} from "../tabs/editor-tab";
import {applyLintFixes, undoLastLintFix, type FixKind} from "../utils/vault-lint-fix";
import {
    DEFAULT_LINT_OPTIONS,
    RULE_LABELS,
    RULE_ORDER,
    formatLintReport,
    scanVaultLint,
    type LintResult,
    type LintRule,
} from "../utils/vault-lint";

interface LintSettings {
    staleDays: number;
    requiredKeys: string[];
    maxNotes: number;
}

const DEFAULT_SETTINGS: LintSettings = {
    staleDays: DEFAULT_LINT_OPTIONS.staleDays,
    requiredKeys: [],
    maxNotes: 3000,
};

const STORAGE_KEY = "vault-lint.json";

function stamp(): string {
    return new Date().toISOString().replace(/[:.]/g, "-").slice(0, 23);
}

async function loadSettings(plugin: Plugin): Promise<LintSettings> {
    try {
        const raw = await plugin.loadData(STORAGE_KEY);
        const src = typeof raw === "string" ? JSON.parse(raw) : raw;
        return {
            staleDays: Number.isFinite(Number(src?.staleDays)) ? Math.max(1, Math.round(Number(src.staleDays))) : DEFAULT_SETTINGS.staleDays,
            requiredKeys: Array.isArray(src?.requiredKeys) ? src.requiredKeys.filter((k: unknown) => typeof k === "string" && !!k.trim()) : [],
            maxNotes: Number.isFinite(Number(src?.maxNotes)) ? Math.max(100, Math.round(Number(src.maxNotes))) : DEFAULT_SETTINGS.maxNotes,
        };
    } catch {
        return {...DEFAULT_SETTINGS};
    }
}

export function openVaultLintDialog(plugin: Plugin, opts: {autoReport?: boolean} = {}): void {
    const dialog = new Dialog({
        title: "库巡检",
        content: `<div class="b3-dialog__content syfe-orphan syfe-lint">
            <div class="syfe-orphan__hint">扫描 /data 与当前挂载根下的 Markdown 和附件，检查断链、重名、空笔记、陈旧笔记、缺字段、标签写法、孤立附件。只读扫描；报告写到 /data/Diagnostics。</div>
            <div class="syfe-orphan__actions">
                <button class="b3-button b3-button--text" id="syfe-lint-scan">开始扫描</button>
                <button class="b3-button b3-button--text" id="syfe-lint-report">导出报告</button>
                <button class="b3-button b3-button--text" id="syfe-lint-fix">修复…</button>
                <button class="b3-button b3-button--text" id="syfe-lint-undo">撤销上次修复</button>
                <button class="b3-button b3-button--text" id="syfe-lint-settings">设置</button>
                <span class="syfe-orphan__status" id="syfe-lint-status"></span>
            </div>
            <div class="syfe-lint__settings" id="syfe-lint-settings-panel" style="display:none">
                <label>陈旧阈值（天）<input class="b3-text-field" id="syfe-lint-days" type="number" min="1" style="width:100px"></label>
                <label>必需 frontmatter 字段（逗号分隔）<input class="b3-text-field" id="syfe-lint-keys" type="text" placeholder="title, date" style="width:260px"></label>
                <label>最多扫描笔记数<input class="b3-text-field" id="syfe-lint-max" type="number" min="100" style="width:120px"></label>
            </div>
            <div class="syfe-lint__chips" id="syfe-lint-chips"></div>
            <div class="syfe-orphan__list" id="syfe-lint-list"></div>
        </div>`,
        width: "820px",
        height: "600px",
    });

    const listEl = dialog.element.querySelector("#syfe-lint-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-lint-status") as HTMLElement;
    const chipsEl = dialog.element.querySelector("#syfe-lint-chips") as HTMLElement;
    const settingsEl = dialog.element.querySelector("#syfe-lint-settings-panel") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-lint-scan") as HTMLButtonElement;
    const reportBtn = dialog.element.querySelector("#syfe-lint-report") as HTMLButtonElement;
    const fixBtn = dialog.element.querySelector("#syfe-lint-fix") as HTMLButtonElement;
    const undoBtn = dialog.element.querySelector("#syfe-lint-undo") as HTMLButtonElement;
    const settingsBtn = dialog.element.querySelector("#syfe-lint-settings") as HTMLButtonElement;
    const daysInput = dialog.element.querySelector("#syfe-lint-days") as HTMLInputElement;
    const keysInput = dialog.element.querySelector("#syfe-lint-keys") as HTMLInputElement;
    const maxInput = dialog.element.querySelector("#syfe-lint-max") as HTMLInputElement;

    let settings: LintSettings = {...DEFAULT_SETTINGS};
    let result: LintResult | null = null;
    let ruleFilter: LintRule | null = null;
    let scanning = false;

    const saveSettings = async () => {
        daysInput.value = String(settings.staleDays);
        keysInput.value = settings.requiredKeys.join(", ");
        maxInput.value = String(settings.maxNotes);
        try {
            await plugin.saveData(STORAGE_KEY, settings);
        } catch {
            // 保存失败不阻塞扫描,使用内存值
        }
    };

    const renderChips = () => {
        chipsEl.innerHTML = "";
        if (!result) return;
        const chip = (label: string, count: number, value: LintRule | null) => {
            const b = document.createElement("button");
            b.className = "b3-button b3-button--text syfe-lint__chip" + (ruleFilter === value ? " is-active" : "");
            b.textContent = `${label} ${count}`;
            b.addEventListener("click", () => {
                ruleFilter = ruleFilter === value ? null : value;
                renderChips();
                renderList();
            });
            chipsEl.appendChild(b);
        };
        chip("全部", result.issues.length, null);
        for (const rule of RULE_ORDER) chip(RULE_LABELS[rule], result.counts[rule], rule);
    };

    const renderList = () => {
        listEl.innerHTML = "";
        if (!result) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">点「开始扫描」跑一遍规则。</div>`;
            return;
        }
        const issues = ruleFilter ? result.issues.filter(i => i.rule === ruleFilter) : result.issues;
        if (!issues.length) {
            listEl.innerHTML = `<div class="syfe-orphan__empty">这一类没有问题。</div>`;
            return;
        }
        for (const issue of issues.slice(0, 500)) {
            const row = document.createElement("div");
            row.className = "syfe-orphan__item syfe-lint__row";
            const tag = document.createElement("span");
            tag.className = "syfe-lint__tag";
            tag.dataset.rule = issue.rule;
            tag.textContent = RULE_LABELS[issue.rule];
            const path = document.createElement("span");
            path.className = "syfe-orphan__path syfe-lint__path";
            path.textContent = issue.path;
            path.title = "点击打开";
            path.addEventListener("click", () => openFileTab(plugin as any, issue.path));
            const detail = document.createElement("span");
            detail.className = "syfe-lint__detail";
            detail.textContent = issue.detail;
            row.append(tag, path, detail);
            listEl.appendChild(row);
        }
        if (issues.length > 500) {
            const more = document.createElement("div");
            more.className = "syfe-orphan__empty";
            more.textContent = `只显示前 500 条（共 ${issues.length} 条），完整清单见「导出报告」`;
            listEl.appendChild(more);
        }
    };

    const scan = async () => {
        if (scanning) return;
        scanning = true;
        scanBtn.disabled = true;
        reportBtn.disabled = true;
        fixBtn.disabled = true;
        undoBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-orphan__empty">正在读取笔记…</div>`;
        chipsEl.innerHTML = "";
        try {
            result = await scanVaultLint({
                staleDays: settings.staleDays,
                requiredKeys: settings.requiredKeys,
                emptyThreshold: DEFAULT_LINT_OPTIONS.emptyThreshold,
                maxNotes: settings.maxNotes,
            });
            (plugin as any).lastVaultLint = result;
            const suffix = result.truncated ? "（已达扫描上限，结果可能不完整）" : "";
            statusEl.textContent = `笔记 ${result.scannedNotes} · 附件 ${result.scannedAttachments} · 问题 ${result.issues.length}${suffix}`;
            renderChips();
            renderList();
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = "";
            showMessage(statusEl.textContent, 5000, "error");
        } finally {
            scanning = false;
            scanBtn.disabled = false;
            reportBtn.disabled = false;
            fixBtn.disabled = false;
            undoBtn.disabled = false;
        }
    };

    const exportReport = async () => {
        if (!result) {
            showMessage("请先扫描一次", 2500, "info");
            return;
        }
        const dir = "/data/Diagnostics";
        const path = `${dir}/库巡检-${stamp()}.md`;
        try {
            try {
                await mkdir(dir);
            } catch {
                // 已存在
            }
            await writeFile(path, formatLintReport(result));
            showMessage(`已生成库巡检报告：${path}`, 3500, "info");
            openFileTab(plugin as any, path);
        } catch (e) {
            showMessage(`写报告失败：${(e as Error)?.message || e}`, 5000, "error");
        }
    };

    const openFixDialog = () => {
        if (!result) {
            showMessage("请先扫描一次", 2500, "info");
            return;
        }
        const count = (kind: FixKind) => result!.issues.filter(i => i.rule === kind).length;
        const options: Array<{kind: FixKind; label: string; hint: string; checked: boolean}> = [
            {kind: "empty-note", label: "空笔记移入回收目录", hint: "移动到 /data/trash/vault-lint/<时间>/files，可撤销", checked: true},
            {kind: "orphan-attachment", label: "孤立附件移入回收目录", hint: "没有任何笔记引用的附件；先确认不需要再执行", checked: true},
            {kind: "broken-link", label: "补建断链目标", hint: "在来源笔记同目录创建同名空笔记；带扩展名的目标跳过", checked: false},
        ];
        const dlg = new Dialog({
            title: "修复库问题",
            content: `<div class="b3-dialog__content syfe-lint__fix">
                <div class="syfe-orphan__hint">只处理能安全自动修的三类；重名、陈旧、缺字段、标签写法仍需人工判断。执行后可在巡检面板点「撤销上次修复」还原。</div>
                <div class="syfe-lint__fix-list"></div>
                <div class="syfe-lint__fix-actions">
                    <button class="b3-button b3-button--text" id="syfe-lint-fix-cancel">取消</button>
                    <button class="b3-button b3-button--outline" id="syfe-lint-fix-apply">执行修复</button>
                </div>
            </div>`,
            width: "560px",
            height: "360px",
        });
        const list = dlg.element.querySelector(".syfe-lint__fix-list") as HTMLElement;
        const picked = new Set<FixKind>();
        for (const opt of options) {
            const n = count(opt.kind);
            if (!n) continue;
            const row = document.createElement("label");
            row.className = "syfe-lint__fix-row";
            const cb = document.createElement("input");
            cb.type = "checkbox";
            cb.checked = opt.checked;
            if (opt.checked) picked.add(opt.kind);
            cb.addEventListener("change", () => {
                if (cb.checked) picked.add(opt.kind);
                else picked.delete(opt.kind);
            });
            const text = document.createElement("span");
            text.innerHTML = `<b>${opt.label}（${n}）</b><br><span class="syfe-orphan__status">${opt.hint}</span>`;
            row.append(cb, text);
            list.appendChild(row);
        }
        if (!list.children.length) {
            list.innerHTML = `<div class="syfe-orphan__empty">没有可自动修复的问题。</div>`;
        }
        dlg.element.querySelector("#syfe-lint-fix-cancel")?.addEventListener("click", () => dlg.destroy());
        (dlg.element.querySelector("#syfe-lint-fix-apply") as HTMLButtonElement)?.addEventListener("click", async () => {
            if (!picked.size) {
                showMessage("没有选中任何修复项", 2500, "info");
                return;
            }
            dlg.destroy();
            const r = await applyLintFixes(result!, [...picked]);
            showMessage(r.done > 0 ? `修复完成：处理 ${r.done} 项，可撤销` : "没有可修复的条目", 3500, "info");
            await scan();
        });
    };

    settingsBtn.addEventListener("click", () => {
        const open = settingsEl.style.display !== "none";
        settingsEl.style.display = open ? "none" : "flex";
    });
    daysInput.addEventListener("change", () => {
        const n = Number(daysInput.value);
        if (Number.isFinite(n) && n > 0) settings.staleDays = Math.round(n);
        void saveSettings();
    });
    keysInput.addEventListener("change", () => {
        settings.requiredKeys = keysInput.value.split(",").map(k => k.trim()).filter(Boolean);
        void saveSettings();
    });
    maxInput.addEventListener("change", () => {
        const n = Number(maxInput.value);
        if (Number.isFinite(n) && n >= 100) settings.maxNotes = Math.round(n);
        void saveSettings();
    });
    scanBtn.addEventListener("click", () => void scan());
    reportBtn.addEventListener("click", () => void exportReport());
    fixBtn.addEventListener("click", () => openFixDialog());
    undoBtn.addEventListener("click", async () => {
        const r = await undoLastLintFix();
        if (!r) {
            showMessage("没有可撤销的修复记录", 2500, "info");
            return;
        }
        showMessage(`已撤销：放回 ${r.restored} 个文件，删除 ${r.removed} 个补建笔记`, 3500, "info");
        await scan();
    });

    void loadSettings(plugin).then(s => {
        settings = s;
        void saveSettings();
    });
    renderList();
    if (opts.autoReport) {
        setTimeout(() => {
            void (async () => {
                await scan();
                if (result) await exportReport();
            })();
        }, 60);
    }
}
