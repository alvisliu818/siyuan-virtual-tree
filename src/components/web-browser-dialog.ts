// 内置网页浏览器(browser 模块的最小可用版)
// 用 iframe 承载网页,地址栏 + 收藏;部分站点 X-Frame-Options/CSP 禁止嵌入,
// 此时提示用系统浏览器打开。收藏存 web-browser.json。
import {Dialog, showMessage} from "siyuan";
import type {Plugin} from "siyuan";

interface Bookmark {
    name: string;
    url: string;
}

const STORAGE_KEY = "web-browser.json";

function normalizeUrl(raw: string): string | null {
    let url = raw.trim();
    if (!url) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(url)) url = `https://${url}`;
    try {
        const u = new URL(url);
        if (u.protocol !== "http:" && u.protocol !== "https:") return null;
        return u.toString();
    } catch {
        return null;
    }
}

function hostOf(url: string): string {
    try {
        return new URL(url).hostname.replace(/^www\./, "") || url;
    } catch {
        return url;
    }
}

export function openWebBrowserDialog(plugin: Plugin, startUrl = ""): void {
    const dialog = new Dialog({
        title: "网页浏览器",
        content: `<div class="b3-dialog__content syfe-browser">
            <div class="syfe-browser__bar">
                <input class="b3-text-field" id="syfe-browser-url" type="text" placeholder="输入网址，例如 example.com" spellcheck="false">
                <button class="b3-button b3-button--outline" id="syfe-browser-go">打开</button>
                <button class="b3-button b3-button--text" id="syfe-browser-reload" title="刷新">刷新</button>
                <button class="b3-button b3-button--text" id="syfe-browser-external" title="用系统浏览器打开">外部打开</button>
                <button class="b3-button b3-button--text" id="syfe-browser-bookmark">收藏</button>
            </div>
            <div class="syfe-browser__marks" id="syfe-browser-marks"></div>
            <div class="syfe-browser__stage">
                <iframe id="syfe-browser-frame" class="syfe-browser__frame" referrerpolicy="no-referrer"></iframe>
                <div class="syfe-browser__empty" id="syfe-browser-empty">
                    <b>输入网址开始</b>
                    <span>部分站点禁止被 iframe 嵌入，会显示空白或报错；可点「外部打开」。</span>
                </div>
            </div>
            <div class="syfe-orphan__status" id="syfe-browser-status"></div>
        </div>`,
        width: "1100px",
        height: "760px",
    });

    const urlInput = dialog.element.querySelector("#syfe-browser-url") as HTMLInputElement;
    const frame = dialog.element.querySelector("#syfe-browser-frame") as HTMLIFrameElement;
    const emptyEl = dialog.element.querySelector("#syfe-browser-empty") as HTMLElement;
    const statusEl = dialog.element.querySelector("#syfe-browser-status") as HTMLElement;
    const marksEl = dialog.element.querySelector("#syfe-browser-marks") as HTMLElement;

    let bookmarks: Bookmark[] = [];
    let current = "";

    const save = async () => {
        try {
            await plugin.saveData(STORAGE_KEY, {bookmarks});
        } catch {
            // 收藏保存失败不阻塞浏览
        }
    };

    const renderMarks = () => {
        marksEl.innerHTML = "";
        if (!bookmarks.length) {
            marksEl.innerHTML = `<span class="syfe-orphan__status">还没有收藏</span>`;
            return;
        }
        for (const bm of bookmarks) {
            const chip = document.createElement("span");
            chip.className = "syfe-browser__mark";
            const open = document.createElement("button");
            open.className = "syfe-browser__mark-open";
            open.textContent = bm.name;
            open.title = bm.url;
            open.addEventListener("click", () => setUrl(bm.url));
            const del = document.createElement("button");
            del.className = "syfe-browser__mark-del";
            del.textContent = "×";
            del.title = "删除收藏";
            del.addEventListener("click", () => {
                bookmarks = bookmarks.filter(x => x.url !== bm.url);
                void save();
                renderMarks();
            });
            chip.append(open, del);
            marksEl.appendChild(chip);
        }
    };

    const setUrl = (raw: string) => {
        const url = normalizeUrl(raw);
        if (!url) {
            showMessage("请输入 http/https 网址", 3000, "error");
            return;
        }
        current = url;
        urlInput.value = url;
        frame.src = url;
        emptyEl.style.display = "none";
        statusEl.textContent = `正在打开 ${url}`;
    };

    frame.addEventListener("load", () => {
        statusEl.textContent = `已打开 ${current}`;
    });
    frame.addEventListener("error", () => {
        statusEl.textContent = "加载失败：站点可能禁止 iframe 嵌入，试试「外部打开」";
    });

    dialog.element.querySelector("#syfe-browser-go")?.addEventListener("click", () => setUrl(urlInput.value));
    urlInput.addEventListener("keydown", e => {
        if (e.key === "Enter") {
            e.preventDefault();
            setUrl(urlInput.value);
        }
    });
    dialog.element.querySelector("#syfe-browser-reload")?.addEventListener("click", () => {
        if (!current) return;
        frame.src = "about:blank";
        setTimeout(() => {
            frame.src = current;
        }, 30);
    });
    dialog.element.querySelector("#syfe-browser-external")?.addEventListener("click", () => {
        if (!current) return;
        window.open(current, "_blank");
    });
    dialog.element.querySelector("#syfe-browser-bookmark")?.addEventListener("click", () => {
        if (!current) {
            showMessage("先打开一个网页再收藏", 2500, "info");
            return;
        }
        if (bookmarks.some(b => b.url === current)) {
            showMessage("已经收藏过了", 2000, "info");
            return;
        }
        const name = window.prompt("收藏名称", hostOf(current));
        if (!name?.trim()) return;
        bookmarks.unshift({name: name.trim(), url: current});
        bookmarks = bookmarks.slice(0, 40);
        void save();
        renderMarks();
    });

    void (async () => {
        try {
            const raw = await plugin.loadData(STORAGE_KEY);
            const src = typeof raw === "string" ? JSON.parse(raw) : raw;
            bookmarks = Array.isArray(src?.bookmarks)
                ? src.bookmarks.filter((b: any) => b && typeof b.url === "string" && normalizeUrl(b.url))
                    .map((b: any) => ({name: String(b.name || hostOf(b.url)), url: normalizeUrl(b.url)!}))
                : [];
        } catch {
            bookmarks = [];
        }
        renderMarks();
        if (startUrl) setUrl(startUrl);
    })();
}
