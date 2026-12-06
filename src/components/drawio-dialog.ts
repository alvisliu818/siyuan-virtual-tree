// Draw.io 集成(drawio 模块的最小可用版)
// 通过 embed.diagrams.net 的 postMessage 协议打开/回写 .drawio XML,不打包 drawio 本体。
// 保存仍写原文件;网络不可用时只显示加载失败提示,不影响文件。
import {Dialog, showMessage} from "siyuan";
import {readTextFile, writeFile} from "../api/file";
import {basename} from "../utils/path";

const EMBED_URL = "https://embed.diagrams.net/?embed=1&proto=json&spin=1&libraries=1&noSaveBtn=0&noExitBtn=1&lang=zh";
const ALLOWED_ORIGINS = new Set(["https://embed.diagrams.net", "https://www.drawio.com", "https://app.diagrams.net"]);

function emptyXml(): string {
    return `<mxfile host="siyuan-virtual-tree"><diagram id="page-1" name="Page-1"><mxGraphModel dx="800" dy="600" grid="1" gridSize="10" guides="1" tooltips="1" connect="1" arrows="1" fold="1" page="1" pageScale="1" pageWidth="827" pageHeight="1169" math="0" shadow="0"><root><mxCell id="0"/><mxCell id="1" parent="0"/></root></mxGraphModel></diagram></mxfile>`;
}

export function openDrawioDialog(path: string): void {
    const dialog = new Dialog({
        title: `Draw.io：${basename(path)}`,
        content: `<div class="b3-dialog__content syfe-drawio">
            <div class="syfe-orphan__actions">
                <span class="syfe-orphan__status" id="syfe-drawio-status">正在加载 Draw.io…</span>
                <button class="b3-button b3-button--text" id="syfe-drawio-save">保存</button>
                <button class="b3-button b3-button--text" id="syfe-drawio-close">关闭</button>
            </div>
            <iframe class="syfe-drawio__frame" id="syfe-drawio-frame" src="${EMBED_URL}" allow="clipboard-read; clipboard-write"></iframe>
        </div>`,
        width: "1100px",
        height: "760px",
        destroyCallback: () => window.removeEventListener("message", onMessage),
    });

    const frame = dialog.element.querySelector("#syfe-drawio-frame") as HTMLIFrameElement;
    const statusEl = dialog.element.querySelector("#syfe-drawio-status") as HTMLElement;
    let xml = emptyXml();
    let loaded = false;

    const post = (payload: unknown) => {
        try {
            frame.contentWindow?.postMessage(JSON.stringify(payload), "*");
        } catch {
            // 跨域失败时忽略
        }
    };

    const onMessage = async (event: MessageEvent) => {
        if (!ALLOWED_ORIGINS.has(event.origin)) return;
        let msg: any = event.data;
        if (typeof msg === "string") {
            try {
                msg = JSON.parse(msg);
            } catch {
                return;
            }
        }
        if (!msg || typeof msg !== "object") return;
        if (msg.event === "init") {
            await ready;
            loaded = true;
            post({action: "load", xml, autosave: 1, title: basename(path)});
            statusEl.textContent = "已加载 · 编辑后点保存";
        } else if (msg.event === "autosave" || msg.event === "save") {
            if (typeof msg.xml === "string" && msg.xml.trim()) {
                xml = msg.xml;
                statusEl.textContent = msg.event === "autosave" ? "有改动未保存" : "正在写回…";
                if (msg.event === "save") await persist();
            }
        } else if (msg.event === "exit") {
            dialog.destroy();
        }
    };

    const persist = async () => {
        try {
            await writeFile(path, xml);
            statusEl.textContent = `已保存 · ${new Date().toLocaleTimeString()}`;
            showMessage(`Draw.io 已保存：${path}`, 2500, "info");
        } catch (e) {
            statusEl.textContent = `保存失败：${(e as Error)?.message || e}`;
            showMessage(statusEl.textContent, 5000, "error");
        }
    };

    const ready = (async () => {
        try {
            xml = await readTextFile(path);
            if (!xml.trim()) xml = emptyXml();
        } catch {
            xml = emptyXml();
        }
    })();

    window.addEventListener("message", onMessage);
    dialog.element.querySelector("#syfe-drawio-close")?.addEventListener("click", () => dialog.destroy());
    dialog.element.querySelector("#syfe-drawio-save")?.addEventListener("click", () => {
        if (!loaded) {
            showMessage("Draw.io 还没加载完成", 2500, "info");
            return;
        }
        post({action: "save"});
    });
}
