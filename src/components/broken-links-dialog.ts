// 失效双链：扫描 Markdown 里无法在文件名索引中解析的 [[wikilink]]，
// 并给出「唯一候选」修复建议；写回前保存版本历史。
import {confirm, Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";
import {basename} from "../utils/path";
import {openFileTab} from "../tabs/editor-tab";
import {
    applyBrokenLinkRepair,
    scanBrokenLinkRepairs,
    type BrokenLinkRepair,
} from "../utils/broken-link-repair";

function escapeHTML(s: string): string {
    return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

export function openBrokenLinksDialog(plugin: Plugin): void {
    let broken: BrokenLinkRepair[] = [];
    let suggestions: BrokenLinkRepair[] = [];
    let scanning = false;

    const dialog = new Dialog({
        title: "失效双链与修复建议",
        content: `<div class="b3-dialog__content syfe-broken">
            <div class="syfe-broken__hint">检查 Markdown 里的裸名 [[链接]]；带路径的链接不在此检查。修复建议只采用「去掉扩展名、空格、连字符、下划线后唯一匹配」的候选，歧义时不猜。</div>
            <div class="syfe-broken__actions">
                <button class="b3-button b3-button--text" id="syfe-broken-scan">重新扫描</button>
                <button class="b3-button b3-button--outline" id="syfe-broken-fixall" disabled>修复全部唯一建议</button>
                <span class="syfe-broken__status" id="syfe-broken-status"></span>
            </div>
            <div class="syfe-broken__list" id="syfe-broken-list"></div>
        </div>`,
        width: "840px",
        height: "600px",
    });
    const listEl = dialog.element.querySelector("#syfe-broken-list") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-broken-status") as HTMLElement;
    const scanBtn = dialog.element.querySelector("#syfe-broken-scan") as HTMLButtonElement;
    const fixAllBtn = dialog.element.querySelector("#syfe-broken-fixall") as HTMLButtonElement;

    const render = () => {
        const map = new Map(suggestions.map(s => [`${s.sourcePath}:${s.lineNo}:${s.link}`, s]));
        listEl.innerHTML = "";
        if (!broken.length) {
            listEl.innerHTML = `<div class="syfe-broken__empty">没有失效的裸名双链</div>`;
            return;
        }
        for (const item of broken) {
            const fix = map.get(`${item.sourcePath}:${item.lineNo}:${item.link}`);
            const row = document.createElement("div");
            row.className = "syfe-broken__item";
            const main = document.createElement("div");
            main.className = "syfe-broken__main";
            const link = document.createElement("div");
            link.className = "syfe-broken__link";
            link.textContent = `[[${item.link}]]`;
            const meta = document.createElement("div");
            meta.className = "syfe-broken__meta";
            meta.textContent = `${basename(item.sourcePath)}:${item.lineNo}  ${item.line}`;
            main.append(link, meta);
            if (fix) {
                const sug = document.createElement("div");
                sug.className = "syfe-broken__suggest";
                sug.innerHTML = `→ <b>[[${escapeHTML(fix.newLink)}]]</b> <span class="syfe-broken__candidate">${escapeHTML(fix.candidatePath)}</span>`;
                main.appendChild(sug);
            } else {
                const sug = document.createElement("div");
                sug.className = "syfe-broken__suggest is-none";
                sug.textContent = "暂无唯一候选，需手动处理";
                main.appendChild(sug);
            }
            const ops = document.createElement("div");
            ops.className = "syfe-broken__ops";
            if (fix) {
                const fixBtn = document.createElement("button");
                fixBtn.className = "b3-button b3-button--text";
                fixBtn.textContent = "修复";
                fixBtn.addEventListener("click", async () => {
                    fixBtn.disabled = true;
                    try {
                        if (await applyBrokenLinkRepair(fix)) {
                            showMessage(`已修复：[[${item.link}]] → [[${fix.newLink}]]`, 3000, "info");
                            broken = broken.filter(b => !(b.sourcePath === item.sourcePath && b.lineNo === item.lineNo && b.link === item.link));
                            suggestions = suggestions.filter(s => s !== fix);
                            render();
                        } else {
                            showMessage("修复失败：来源行里已找不到原链接", 4000, "error");
                            fixBtn.disabled = false;
                        }
                    } catch (e) {
                        showMessage(`修复失败：${(e as Error)?.message || e}`, 5000, "error");
                        fixBtn.disabled = false;
                    }
                });
                ops.appendChild(fixBtn);
            }
            const open = document.createElement("button");
            open.className = "b3-button b3-button--text";
            open.textContent = "打开来源";
            open.addEventListener("click", () => {
                openFileTab(plugin as any, item.sourcePath);
                dialog.destroy();
            });
            ops.appendChild(open);
            row.append(main, ops);
            listEl.appendChild(row);
        }
    };

    const updateStatus = () => {
        statusEl.textContent = `共 ${broken.length} 条失效双链，${suggestions.length} 条有唯一修复建议`;
        fixAllBtn.disabled = scanning || suggestions.length === 0;
    };

    const scan = async () => {
        if (scanning) return;
        scanning = true;
        scanBtn.disabled = true;
        fixAllBtn.disabled = true;
        statusEl.textContent = "扫描中…";
        listEl.innerHTML = `<div class="syfe-broken__empty">正在扫描挂载根并匹配文件名…</div>`;
        try {
            const result = await scanBrokenLinkRepairs();
            const map = new Map(result.items.map(s => [`${s.sourcePath}:${s.lineNo}:${s.link}`, s]));
            broken = result.all.map(i => map.get(`${i.sourcePath}:${i.lineNo}:${i.link}`) || {
                ...i, candidatePath: "", candidateName: "", newLink: "", sameDir: false,
            });
            suggestions = result.items;
            updateStatus();
            render();
        } catch (e) {
            statusEl.textContent = `扫描失败：${(e as Error)?.message || e}`;
            listEl.innerHTML = "";
            showMessage(statusEl.textContent, 4000, "error");
        } finally {
            scanning = false;
            scanBtn.disabled = false;
            fixAllBtn.disabled = suggestions.length === 0;
        }
    };

    fixAllBtn.addEventListener("click", async () => {
        if (!suggestions.length) return;
        const n = suggestions.length;
        const okToFix = await new Promise<boolean>(resolve => {
            confirm("批量修复失效双链", `将修复 ${n} 处失效双链，写回前自动保存版本历史。继续？`, () => resolve(true), () => resolve(false));
        });
        if (!okToFix) return;
        fixAllBtn.disabled = true;
        scanBtn.disabled = true;
        let ok = 0;
        const failures: string[] = [];
        for (const item of [...suggestions]) {
            try {
                if (await applyBrokenLinkRepair(item)) ok++;
                else failures.push(`${basename(item.sourcePath)}:${item.lineNo}`);
            } catch (e) {
                failures.push(`${basename(item.sourcePath)}:${item.lineNo} ${(e as Error)?.message || e}`);
            }
        }
        showMessage(`已修复 ${ok}/${n} 处${failures.length ? `；失败 ${failures.length} 处` : ""}`, failures.length ? 6000 : 3500, failures.length ? "error" : "info");
        scanBtn.disabled = false;
        await scan();
    });
    scanBtn.addEventListener("click", () => void scan());
    void scan();
}
