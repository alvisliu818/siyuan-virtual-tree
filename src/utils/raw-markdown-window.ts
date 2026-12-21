// 属性画廊：把原始 Markdown 文件内容在独立 Electron 窗口中只读打开。
// 对应参考仓库 vault-explorer 的「在新窗口打开原始 Markdown」。
import {readTextFile} from "../api/file";

interface RawWindowHandle {
    isDestroyed?: () => boolean;
    show?: () => void;
    focus?: () => void;
    close?: () => void;
    loadURL?: (url: string) => Promise<void> | void;
}

const rawWindows = new Map<string, RawWindowHandle>();

function escapeHtml(text: string): string {
    return String(text ?? "")
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

/** 生成只读原文窗口 HTML（与 Electron 解耦，便于测试） */
export function buildRawMarkdownHtml(path: string, title: string, content: string): string {
    const safeTitle = escapeHtml(title || path);
    const safePath = escapeHtml(path);
    const body = escapeHtml(content);
    const lineCount = content ? content.split(/\r?\n/).length : 0;
    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${safeTitle} — 原始 Markdown</title>
<style>
  :root { color-scheme: light dark; }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif; background: #ffffff; color: #1f2328; }
  @media (prefers-color-scheme: dark) { body { background: #1b1d22; color: #e6e6e6; } .bar { background: #23262d; border-color: #343943; } button { background: #2f3440; color: #e6e6e6; border-color: #454c59; } pre { background: #15171b; } }
  .bar { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; gap: 12px; padding: 10px 14px; border-bottom: 1px solid #d7dbe0; background: #f6f8fa; }
  .meta { min-width: 0; flex: 1; }
  .title { font-weight: 600; font-size: 14px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .path { margin-top: 2px; font-size: 12px; opacity: .7; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .count { font-size: 12px; opacity: .65; white-space: nowrap; }
  button { cursor: pointer; padding: 5px 10px; font-size: 12px; border: 1px solid #c9ced6; border-radius: 6px; background: #fff; color: #1f2328; }
  button:hover { filter: brightness(.96); }
  pre { margin: 0; padding: 16px 18px; min-height: calc(100vh - 54px); white-space: pre-wrap; word-break: break-word; font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace; font-size: 13px; line-height: 1.6; tab-size: 4; }
</style>
</head>
<body data-syfe-raw-markdown-window="1" data-path="${safePath}">
  <div class="bar">
    <div class="meta">
      <div class="title" id="syfe-raw-title">${safeTitle}</div>
      <div class="path" id="syfe-raw-path">${safePath}</div>
    </div>
    <span class="count">${lineCount} 行 · ${content.length} 字符 · 只读</span>
    <button id="syfe-raw-copy" type="button">复制原文</button>
  </div>
  <pre id="syfe-raw-content">${body}</pre>
  <script>
    (function () {
      var btn = document.getElementById("syfe-raw-copy");
      var pre = document.getElementById("syfe-raw-content");
      if (!btn || !pre) return;
      btn.addEventListener("click", function () {
        var text = pre.textContent || "";
        var done = function () { btn.textContent = "已复制"; setTimeout(function () { btn.textContent = "复制原文"; }, 1400); };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(text).then(done).catch(function () {});
          } else {
            var range = document.createRange();
            range.selectNodeContents(pre);
            var sel = window.getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
            if (document.execCommand("copy")) done();
          }
        } catch (e) {}
      });
    })();
  </script>
</body>
</html>`;
}

export interface OpenRawMarkdownResult {
    ok: boolean;
    reused?: boolean;
    error?: string;
}

/**
 * 在独立 Electron 窗口中打开原始 Markdown（只读）。
 * 非桌面端/拿不到 @electron/remote 时返回 ok=false，由调用方回退到新标签页。
 */
export async function openRawMarkdownWindow(path: string, title = ""): Promise<OpenRawMarkdownResult> {
    const kernelPath = String(path || "").trim();
    if (!kernelPath) return {ok: false, error: "缺少文件路径"};
    try {
        const remote = (window as any).require?.("@electron/remote");
        if (!remote?.BrowserWindow) return {ok: false, error: "当前环境不支持打开独立窗口（仅桌面端）"};
        const exist = rawWindows.get(kernelPath);
        if (exist && !exist.isDestroyed?.()) {
            exist.show?.();
            exist.focus?.();
            return {ok: true, reused: true};
        }
        const content = await readTextFile(kernelPath);
        const text = typeof content === "string" ? content : "";
        const safeTitle = title || kernelPath.split("/").filter(Boolean).pop() || kernelPath;
        const html = buildRawMarkdownHtml(kernelPath, safeTitle, text);
        const win: any = new remote.BrowserWindow({
            width: 980,
            height: 760,
            minWidth: 520,
            minHeight: 360,
            title: `${safeTitle} — 原始 Markdown`,
            webPreferences: {nodeIntegration: false, contextIsolation: true, sandbox: true},
        });
        win.__syfeRawPath = kernelPath;
        rawWindows.set(kernelPath, win);
        win.on?.("closed", () => {
            if (rawWindows.get(kernelPath) === win) rawWindows.delete(kernelPath);
        });
        await win.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`);
        return {ok: true};
    } catch (e: any) {
        return {ok: false, error: e?.message || String(e)};
    }
}

export function closeRawMarkdownWindows(): void {
    for (const win of Array.from(rawWindows.values())) {
        try {
            if (!win.isDestroyed?.()) win.close?.();
        } catch {
            // ignore
        }
    }
    rawWindows.clear();
}

export function listRawMarkdownWindows(): string[] {
    return Array.from(rawWindows.keys());
}