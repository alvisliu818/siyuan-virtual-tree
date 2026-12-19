import JSZip from "jszip";
import {readBinaryFile, writeBinaryFile, writeFile} from "../api/file";
import {showMessage} from "siyuan";
import {OfficeEngine, OfficeToolbarAction} from "./types";
import {AnnTarget, OfficeAnnotations} from "./annotations";

// 演示文稿引擎:.pptx(ZIP + OOXML)预览 + 文本框/形状编辑 + 备注/切换/放映
// 0.6.205：新增文本框与基础形状、拖拽移动、页面复制/删除/排序、备注抽屉、
// 切换效果、全屏放映、Markdown 导出与页码深链。

const A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main";
const P_NS = "http://schemas.openxmlformats.org/presentationml/2006/main";
const R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const REL_NS = "http://schemas.openxmlformats.org/package/2006/relationships";
const CT_NS = "http://schemas.openxmlformats.org/package/2006/content-types";
// 1 px = 9525 EMU
const EMU_PER_PX = 9525;

function emuToPx(v: number): number {
    return v / EMU_PER_PX;
}

function pxToEmu(v: number): number {
    return Math.round(v * EMU_PER_PX);
}

function escapeHTML(s: string): string {
    return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function firstNS(el: Document | Element, name: string): Element | null {
    const list = el.getElementsByTagNameNS("*", name);
    return list.length ? list[0] : null;
}

function attrByLocalName(el: Element, localName: string): string | null {
    for (let i = 0; i < el.attributes.length; i++) {
        const a = el.attributes[i];
        if (a.localName === localName || a.name === localName) return a.value;
    }
    return null;
}

function solidColor(el: Element | null): string {
    if (!el) return "";
    const c = firstNS(el, "srgbClr");
    if (c) return c.getAttribute("val") || "";
    return "";
}

function resolveRelTarget(target: string, baseDir = "ppt/slides/"): string {
    const parts = (baseDir + target).split("/");
    const stack: string[] = [];
    for (const p of parts) {
        if (p === "" || p === ".") continue;
        if (p === "..") stack.pop();
        else stack.push(p);
    }
    return stack.join("/");
}

function serializeXml(doc: XMLDocument, text?: string): string {
    const ser = new XMLSerializer().serializeToString(doc);
    if (text && /^<\?xml/i.test(text)) {
        const decl = text.match(/^<\?xml[^>]*\?>/)?.[0] || '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>';
        return ser.startsWith("<?xml") ? ser : `${decl}\r\n${ser}`;
    }
    return ser.startsWith("<?xml") ? ser : `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\r\n${ser}`;
}

interface TextShapeView {
    sp: Element;
    el: HTMLElement;
    original: string;
}

interface SlideView {
    name: string;
    el: HTMLElement;
    texts: TextShapeView[];
    tools?: HTMLElement;
}

interface SlideMeta {
    notesPath: string;
    notesText: string;
    notesDoc: XMLDocument | null;
    notesDirty: boolean;
    transition: string;
}

const TRANSITIONS = [
    ["none", "无"], ["fade", "淡入"], ["push", "推入"], ["wipe", "擦除"],
    ["zoom", "缩放"], ["flip", "翻转"], ["split", "分割"], ["cover", "覆盖"],
] as const;

const SHAPE_PRESETS: Array<{id: string; label: string}> = [
    {id: "textbox", label: "文本框"},
    {id: "rect", label: "矩形"},
    {id: "roundRect", label: "圆角矩形"},
    {id: "ellipse", label: "椭圆"},
    {id: "diamond", label: "菱形"},
    {id: "triangle", label: "三角形"},
    {id: "rtArrow", label: "右箭头"},
    {id: "line", label: "直线"},
];

function shapeCSS(prst: string, fill: string, line: string): string {
    let css = "";
    if (fill) css += `background:#${fill};`;
    if (line) css += `border:1.5px solid #${line};box-sizing:border-box;`;
    switch (prst) {
        case "ellipse": css += "border-radius:50%;"; break;
        case "roundRect": css += "border-radius:10px;"; break;
        case "diamond": css += "clip-path:polygon(50% 0,100% 50%,50% 100%,0 50%);"; break;
        case "triangle": css += "clip-path:polygon(50% 0,100% 100%,0 100%);"; break;
        case "rtArrow": css += "clip-path:polygon(0 30%,62% 30%,62% 5%,100% 50%,62% 95%,62% 70%,0 70%);"; break;
        case "line": css += `background:transparent;border:0;border-top:2px solid #${line || "333333"};height:0;align-self:center;`; break;
        default: break;
    }
    return css;
}

export async function createPresentationEngine(
    path: string,
    onDirtyChange: (dirty: boolean) => void,
): Promise<OfficeEngine> {
    const buf = await readBinaryFile(path);
    const zip = await JSZip.loadAsync(buf);

    // ===== 演示包结构 =====
    let presDoc: XMLDocument | null = null;
    let presText = "";
    let slideW = emuToPx(9144000);
    let slideH = emuToPx(6858000);
    const presFile = zip.file("ppt/presentation.xml");
    if (presFile) {
        presText = await presFile.async("string");
        presDoc = new DOMParser().parseFromString(presText, "application/xml");
        const sldSz = firstNS(presDoc, "sldSz");
        if (sldSz) {
            const cx = Number(sldSz.getAttribute("cx"));
            const cy = Number(sldSz.getAttribute("cy"));
            if (cx > 0) slideW = emuToPx(cx);
            if (cy > 0) slideH = emuToPx(cy);
        }
    }
    let presRelsDoc: XMLDocument | null = null;
    const presRelsFile = zip.file("ppt/_rels/presentation.xml.rels");
    if (presRelsFile) presRelsDoc = new DOMParser().parseFromString(await presRelsFile.async("string"), "application/xml");
    let ctDoc: XMLDocument | null = null;
    const ctFile = zip.file("[Content_Types].xml");
    if (ctFile) ctDoc = new DOMParser().parseFromString(await ctFile.async("string"), "application/xml");

    const presRelMap = (): Map<string, {target: string; el: Element}> => {
        const map = new Map<string, {target: string; el: Element}>();
        if (!presRelsDoc) return map;
        Array.from(presRelsDoc.getElementsByTagNameNS("*", "Relationship")).forEach(rel => {
            const id = rel.getAttribute("Id") || "";
            const target = rel.getAttribute("Target") || "";
            if (id) map.set(id, {target, el: rel});
        });
        return map;
    };

    const slideOrderFromPresentation = (): string[] => {
        const out: string[] = [];
        if (presDoc) {
            const rels = presRelMap();
            const sldIds = Array.from(presDoc.getElementsByTagNameNS("*", "sldId"));
            for (const el of sldIds) {
                const rid = attrByLocalName(el, "id");
                const relId = Array.from(el.attributes).find(a => a.localName === "id" && a.namespaceURI === R_NS)?.value || rid || "";
                const rel = rels.get(relId);
                if (rel?.target) {
                    const target = rel.target.startsWith("/") ? rel.target.slice(1) : resolveRelTarget(rel.target, "ppt/");
                    if (zip.file(target)) out.push(target);
                }
            }
        }
        const all = zip.file(/^ppt\/slides\/slide\d+\.xml$/).map(f => f.name)
            .sort((a, b) => Number((a.match(/(\d+)\.xml$/) || [])[1] || 0) - Number((b.match(/(\d+)\.xml$/) || [])[1] || 0));
        for (const n of all) if (!out.includes(n)) out.push(n);
        return out;
    };

    let slideOrder = slideOrderFromPresentation();
    if (!slideOrder.length) throw new Error("未找到任何幻灯片(ppt/slides/slideN.xml)");

    // 媒体文件 → data URI
    const media: Record<string, string> = {};
    const MIME: Record<string, string> = {png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", bmp: "image/bmp", tif: "image/tiff", tiff: "image/tiff", svg: "image/svg+xml"};
    const mediaFiles = zip.file(/^ppt\/media\/.+/);
    await Promise.all(mediaFiles.map(async f => {
        const ext = (f.name.split(".").pop() || "").toLowerCase();
        const mime = MIME[ext];
        if (!mime) return;
        try { media[f.name] = `data:${mime};base64,${await f.async("base64")}`; } catch { /* 单个失败忽略 */ }
    }));

    // 缓存每个 slide 的 XML 文本与 DOM,保存时回写
    const slideDocs = new Map<string, {text: string; doc: XMLDocument}>();
    for (const name of slideOrder) {
        const f = zip.file(name);
        if (!f) continue;
        const text = await f.async("string");
        const doc = new DOMParser().parseFromString(text, "application/xml");
        slideDocs.set(name, {text, doc});
    }

    const slideMeta = new Map<string, SlideMeta>();
    const relsCache = new Map<string, Record<string, string>>();
    const relsDocCache = new Map<string, XMLDocument | null>();

    async function slideRelsDoc(slideName: string): Promise<XMLDocument | null> {
        const short = slideName.split("/").pop() || slideName;
        if (relsDocCache.has(short)) return relsDocCache.get(short)!;
        const relFile = zip.file(`ppt/slides/_rels/${short}.rels`);
        let doc: XMLDocument | null = null;
        if (relFile) {
            try { doc = new DOMParser().parseFromString(await relFile.async("string"), "application/xml"); } catch { doc = null; }
        }
        relsDocCache.set(short, doc);
        return doc;
    }

    async function relsOf(slideName: string): Promise<Record<string, string>> {
        const short = slideName.split("/").pop() || slideName;
        if (relsCache.has(short)) return relsCache.get(short)!;
        const out: Record<string, string> = {};
        const doc = await slideRelsDoc(slideName);
        if (doc) {
            Array.from(doc.getElementsByTagNameNS("*", "Relationship")).forEach(rel => {
                const id = rel.getAttribute("Id");
                const target = rel.getAttribute("Target");
                const type = rel.getAttribute("Type") || "";
                if (id && target && !/notesSlide/i.test(type)) out[id] = target;
            });
        }
        relsCache.set(short, out);
        return out;
    }

    async function loadSlideMeta(name: string): Promise<SlideMeta> {
        if (slideMeta.has(name)) return slideMeta.get(name)!;
        const rec = slideDocs.get(name)!;
        // 备注
        let notesPath = "";
        const rdoc = await slideRelsDoc(name);
        if (rdoc) {
            Array.from(rdoc.getElementsByTagNameNS("*", "Relationship")).forEach(rel => {
                if (/notesSlide/i.test(rel.getAttribute("Type") || "")) {
                    const target = rel.getAttribute("Target") || "";
                    if (target) notesPath = resolveRelTarget(target, "ppt/slides/");
                }
            });
        }
        let notesText = "";
        let notesDoc: XMLDocument | null = null;
        if (notesPath) {
            const nf = zip.file(notesPath);
            if (nf) {
                try {
                    const ntext = await nf.async("string");
                    notesDoc = new DOMParser().parseFromString(ntext, "application/xml");
                    const bodies = Array.from(notesDoc.getElementsByTagNameNS("*", "sp")).filter(sp => firstNS(sp, "txBody"));
                    const body = bodies.find(sp => !/(slide number|页码|slideimage)/i.test(attrByLocalName(sp, "name") || "")) || bodies[bodies.length - 1];
                    const tx = body ? firstNS(body, "txBody") : null;
                    if (tx) {
                        notesText = Array.from(tx.getElementsByTagNameNS("*", "p"))
                            .map(p => Array.from(p.getElementsByTagNameNS("*", "t")).map(t => t.textContent || "").join(""))
                            .join("\n");
                    }
                } catch { /* 忽略损坏备注 */ }
            }
        }
        // 切换
        let transition = "none";
        const tr = firstNS(rec.doc, "transition");
        if (tr) {
            const firstChild = Array.from(tr.children)[0];
            transition = firstChild?.localName || "fade";
            if (!TRANSITIONS.some(([id]) => id === transition)) transition = "fade";
        }
        const meta: SlideMeta = {notesPath, notesText, notesDoc, notesDirty: false, transition};
        slideMeta.set(name, meta);
        return meta;
    }
    for (const n of slideOrder) await loadSlideMeta(n);

    // ===== UI 结构 =====
    const root = document.createElement("div");
    root.className = "syfe-office syfe-office--ppt";

    const pptBar = document.createElement("div");
    pptBar.className = "syfe-office__ppt-bar";
    const zoomBar = document.createElement("div");
    zoomBar.className = "syfe-office__ppt-zoombar";
    const main = document.createElement("div");
    main.className = "syfe-office__main";
    const sorter = document.createElement("div");
    sorter.className = "syfe-ppt-sorter";
    const scroll = document.createElement("div");
    scroll.className = "syfe-office__ppt-scroll";
    const stage = document.createElement("div");
    stage.className = "syfe-office__ppt-stage";
    scroll.appendChild(stage);
    main.appendChild(sorter);
    main.appendChild(scroll);

    const notesPanel = document.createElement("div");
    notesPanel.className = "syfe-ppt-notes";
    notesPanel.style.display = "none";
    notesPanel.innerHTML = `<div class="syfe-ppt-notes__head"><span id="syfe-ppt-notes-title">第 1 页 · 演讲者备注</span><button type="button" class="b3-button b3-button--text" data-ppt-action="notes-close">收起</button></div>
        <textarea id="syfe-ppt-notes-text" class="b3-text-field" placeholder="写演讲者备注…"></textarea>`;

    root.appendChild(pptBar);
    root.appendChild(zoomBar);
    root.appendChild(main);
    root.appendChild(notesPanel);

    let zoom = 1;
    let currentSlideIndex = 0;
    let dirty = false;
    let annotationsRef: OfficeAnnotations | null = null;
    const slidesView: SlideView[] = [];
    const zoomLabel = document.createElement("span");
    zoomLabel.className = "syfe-office__zoom";
    zoomBar.innerHTML = `<span class="syfe-start__dash-time">${escapeHTML(path.split(/[\\/]/).pop() || "演示文稿")}</span>`;
    zoomBar.appendChild(zoomLabel);

    function markDirty() {
        if (!dirty) {
            dirty = true;
            onDirtyChange(true);
        }
    }

    function applyZoom() {
        stage.style.zoom = String(zoom);
        zoomLabel.textContent = `${Math.round(zoom * 100)}%`;
        annotationsRef?.refresh();
    }
    function fitWidth() {
        const avail = scroll.clientWidth - 32;
        if (avail > 0 && slideW > 0) zoom = Math.min(3, Math.max(0.1, avail / slideW));
        applyZoom();
    }
    applyZoom();

    function parasToHTML(txBody: Element): string {
        const paras = Array.from(txBody.getElementsByTagNameNS("*", "p"));
        return paras.map(p => {
            const pPr = firstNS(p, "pPr");
            const algn = pPr ? pPr.getAttribute("algn") || "" : "";
            let align = "left";
            if (algn === "ctr") align = "center";
            else if (algn === "r") align = "right";
            else if (algn === "j") align = "justify";
            const runs = Array.from(p.getElementsByTagNameNS("*", "r"));
            const inner = runs.map(r => {
                const t = firstNS(r, "t");
                const text = escapeHTML(t ? t.textContent || "" : "");
                if (!text) return "";
                const rPr = firstNS(r, "rPr");
                let style = "";
                if (rPr) {
                    if (rPr.getAttribute("b") === "1") style += "font-weight:700;";
                    if (rPr.getAttribute("i") === "1") style += "font-style:italic;";
                    const u = rPr.getAttribute("u");
                    if (u && u !== "none") style += "text-decoration:underline;";
                    const sz = Number(rPr.getAttribute("sz"));
                    if (sz > 0) style += `font-size:${(sz / 100).toFixed(1)}pt;`;
                    const color = solidColor(rPr);
                    if (color) style += `color:#${color};`;
                }
                return `<span style="${style}">${text}</span>`;
            }).join("");
            return `<div style="text-align:${align};min-height:1em;">${inner || "&nbsp;"}</div>`;
        }).join("");
    }

    function txBodyPlainText(txBody: Element): string {
        return Array.from(txBody.getElementsByTagNameNS("*", "p"))
            .map(p => Array.from(p.getElementsByTagNameNS("*", "t")).map(t => t.textContent || "").join(""))
            .join("\n");
    }

    function updateToolsMeta(view: SlideView) {
        const meta = slideMeta.get(view.name);
        if (!meta || !view.tools) return;
        const sel = view.tools.querySelector("select[data-ppt-transition]") as HTMLSelectElement | null;
        if (sel) sel.value = meta.transition;
    }

    async function buildSlideView(name: string): Promise<SlideView> {
        const rec = slideDocs.get(name)!;
        const doc = rec.doc;
        const slideEl = document.createElement("div");
        slideEl.className = "syfe-office__ppt-slide";
        slideEl.dataset.slideName = name;
        slideEl.style.width = `${slideW}px`;
        slideEl.style.height = `${slideH}px`;
        const texts: TextShapeView[] = [];

        const sps = Array.from(doc.getElementsByTagNameNS("*", "sp"));
        for (const sp of sps) {
            const txBody = firstNS(sp, "txBody");
            const xfrm = firstNS(sp, "xfrm");
            const off = xfrm ? firstNS(xfrm, "off") : null;
            const ext = xfrm ? firstNS(xfrm, "ext") : null;
            if (!off || !ext) continue;
            const x = emuToPx(Number(off.getAttribute("x") || 0));
            const y = emuToPx(Number(off.getAttribute("y") || 0));
            const w = emuToPx(Number(ext.getAttribute("cx") || 0));
            const h = emuToPx(Number(ext.getAttribute("cy") || 0));
            const prstEl = firstNS(sp, "prstGeom");
            const prst = prstEl?.getAttribute("prst") || (txBody ? "rect" : "rect");
            const spPr = firstNS(sp, "spPr");
            const fill = solidColor(spPr ? firstNS(spPr, "solidFill") : null);
            const ln = spPr ? firstNS(spPr, "ln") : null;
            const line = solidColor(ln ? firstNS(ln, "solidFill") : null);
            const rot = Number(attrByLocalName(sp, "rot") || firstNS(spPr || sp, "xfrm")?.getAttribute("rot") || 0);
            const hasVisibleShape = !!fill || !!line || ["ellipse", "roundRect", "diamond", "triangle", "rtArrow", "line"].includes(prst);

            const el = document.createElement("div");
            el.className = "syfe-office__ppt-shape";
            const baseCss = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;${hasVisibleShape ? shapeCSS(prst, fill, line) : ""}${rot ? `transform:rotate(${rot / 60000}deg);` : ""}`;
            el.style.cssText = baseCss;
            el.dataset.prst = prst;
            if (!hasVisibleShape) el.classList.add("is-textonly");

            let inner: HTMLElement | null = null;
            if (txBody) {
                inner = document.createElement("div");
                inner.className = "syfe-office__ppt-text";
                inner.contentEditable = "true";
                inner.spellcheck = false;
                inner.innerHTML = parasToHTML(txBody);
                el.appendChild(inner);
                const view: TextShapeView = {sp, el: inner, original: txBodyPlainText(txBody)};
                inner.addEventListener("input", () => {
                    if (!dirty) markDirty();
                });
                inner.addEventListener("pointerdown", ev => ev.stopPropagation());
                texts.push(view);
            }
            // 拖拽移动图形/文本框（按住外框/空白拖动，文本内部仍用于编辑）
            el.addEventListener("pointerdown", ev => {
                if (inner && inner.contains(ev.target as Node)) return;
                const startX = ev.clientX;
                const startY = ev.clientY;
                const startLeft = emuToPx(Number(off.getAttribute("x") || 0));
                const startTop = emuToPx(Number(off.getAttribute("y") || 0));
                let moved = false;
                const onMove = (e: PointerEvent) => {
                    const dx = (e.clientX - startX) / zoom;
                    const dy = (e.clientY - startY) / zoom;
                    if (Math.abs(dx) + Math.abs(dy) < 2 && !moved) return;
                    moved = true;
                    const nx = Math.max(0, Math.min(slideW - 20, startLeft + dx));
                    const ny = Math.max(0, Math.min(slideH - 20, startTop + dy));
                    el.style.left = `${nx}px`;
                    el.style.top = `${ny}px`;
                    off.setAttribute("x", String(pxToEmu(nx)));
                    off.setAttribute("y", String(pxToEmu(ny)));
                };
                const onUp = () => {
                    window.removeEventListener("pointermove", onMove);
                    window.removeEventListener("pointerup", onUp);
                    if (moved) markDirty();
                };
                window.addEventListener("pointermove", onMove);
                window.addEventListener("pointerup", onUp);
            });
            slideEl.appendChild(el);
        }

        const pics = Array.from(doc.getElementsByTagNameNS("*", "pic"));
        const rels = await relsOf(name);
        for (const pic of pics) {
            const spPr = firstNS(pic, "spPr");
            const xfrm = spPr ? firstNS(spPr, "xfrm") : null;
            const off = xfrm ? firstNS(xfrm, "off") : null;
            const ext = xfrm ? firstNS(xfrm, "ext") : null;
            const blip = firstNS(pic, "blip");
            if (!off || !ext || !blip) continue;
            const rid = attrByLocalName(blip, "embed");
            if (!rid || !rels[rid]) continue;
            const src = media[resolveRelTarget(rels[rid])];
            if (!src) continue;
            const x = emuToPx(Number(off.getAttribute("x") || 0));
            const y = emuToPx(Number(off.getAttribute("y") || 0));
            const w = emuToPx(Number(ext.getAttribute("cx") || 0));
            const h = emuToPx(Number(ext.getAttribute("cy") || 0));
            const img = document.createElement("img");
            img.className = "syfe-office__ppt-pic";
            img.style.cssText = `left:${x}px;top:${y}px;width:${w}px;height:${h}px;`;
            img.src = src;
            img.draggable = false;
            slideEl.appendChild(img);
        }

        const idx = document.createElement("div");
        idx.className = "syfe-office__ppt-index";
        idx.textContent = String(slidesView.length + 1);
        slideEl.appendChild(idx);

        // 每页右上角的切换效果小工具（不参与备注/放映）
        const meta = slideMeta.get(name)!;
        const tools = document.createElement("div");
        tools.className = "syfe-ppt-slide-tools";
        tools.innerHTML = `<select class="b3-select syfe-ppt-slide-tools__sel" data-ppt-transition title="幻灯片切换效果">${TRANSITIONS.map(([id, label]) => `<option value="${id}"${id === meta.transition ? " selected" : ""}>${label}</option>`).join("")}</select>`;
        tools.querySelector("select")?.addEventListener("change", ev => {
            const val = (ev.target as HTMLSelectElement).value;
            setSlideTransition(name, val);
            markDirty();
        });
        slideEl.appendChild(tools);

        return {name, el: slideEl, texts, tools};
    }

    function setSlideTransition(name: string, type: string) {
        const meta = slideMeta.get(name);
        const rec = slideDocs.get(name);
        if (!meta || !rec) return;
        meta.transition = type;
        const doc = rec.doc;
        const rootEl = doc.documentElement;
        const old = Array.from(rootEl.children).find(c => c.localName === "transition");
        if (old) rootEl.removeChild(old);
        if (type !== "none") {
            const tr = doc.createElementNS(P_NS, "p:transition");
            tr.setAttribute("spd", "med");
            const child = doc.createElementNS(P_NS, `p:${type}`);
            if (type === "push") child.setAttribute("dir", "l");
            tr.appendChild(child);
            const clrMapOvr = Array.from(rootEl.children).find(c => c.localName === "clrMapOvr");
            if (clrMapOvr) rootEl.insertBefore(tr, clrMapOvr);
            else rootEl.appendChild(tr);
        }
    }

    function inlineSlideHTML(slideEl: HTMLElement): string {
        const clone = slideEl.cloneNode(true) as HTMLElement;
        clone.querySelectorAll(".syfe-ppt-slide-tools, .syfe-office__ppt-index").forEach(n => n.remove());
        clone.querySelectorAll("[contenteditable]").forEach(n => n.setAttribute("contenteditable", "false"));
        return clone.outerHTML;
    }

    function buildTargets(): AnnTarget[] {
        const targets: AnnTarget[] = [];
        for (let si = 0; si < slidesView.length; si++) {
            const slide = slidesView[si];
            const toOverlayRect = (r: DOMRect) => {
                const sr = slide.el.getBoundingClientRect();
                return {x: (r.left - sr.left) / zoom, y: (r.top - sr.top) / zoom, w: r.width / zoom, h: r.height / zoom};
            };
            slide.texts.forEach((tv, ti) => {
                targets.push({key: `s${si}:t${ti}`, label: `第 ${si + 1} 页 · 文本框 ${ti + 1}`, root: tv.el, overlay: slide.el, toOverlayRect});
            });
            targets.push({key: `s${si}:slide`, label: `第 ${si + 1} 页`, root: slide.el, overlay: slide.el, toOverlayRect});
        }
        return targets;
    }

    const getSlideTarget = () => {
        if (!slidesView.length) return null;
        return {key: `s${currentSlideIndex}:slide`, quote: `第 ${currentSlideIndex + 1} 页`, label: `第 ${currentSlideIndex + 1} 页`};
    };

    async function initAnnotations() {
        if (annotationsRef) {
            try { annotationsRef.dispose(); } catch { /* ignore */ }
        }
        const annotations = new OfficeAnnotations({
            path,
            host: main,
            targets: buildTargets(),
            getSlideTarget,
            onPanelToggle: () => {
                requestAnimationFrame(() => {
                    fitWidth();
                    annotationsRef?.refresh();
                });
            },
        });
        annotationsRef = annotations;
        await annotations.load();
        annotations.refresh();
    }

    function buildSorter() {
        sorter.innerHTML = slidesView.map((s, i) =>
            `<button type="button" class="syfe-ppt-sorter__item${i === currentSlideIndex ? " is-active" : ""}" data-ppt-action="goto" data-index="${i}">
                <span class="syfe-ppt-sorter__num">${i + 1}</span>
                <span class="syfe-ppt-sorter__mini">${escapeHTML((s.texts.map(t => t.original).join(" ").trim() || "空白页").slice(0, 36))}</span>
            </button>`
        ).join("");
    }

    function renderNotesPanel() {
        if (notesPanel.style.display === "none") return;
        const view = slidesView[currentSlideIndex];
        if (!view) return;
        const meta = slideMeta.get(view.name);
        const title = notesPanel.querySelector("#syfe-ppt-notes-title");
        if (title) title.textContent = `第 ${currentSlideIndex + 1} 页 · 演讲者备注`;
        const ta = notesPanel.querySelector("#syfe-ppt-notes-text") as HTMLTextAreaElement | null;
        if (ta && document.activeElement !== ta) ta.value = meta?.notesText || "";
    }

    function updateCurrentSlide(index: number) {
        const next = Math.max(0, Math.min(slidesView.length - 1, index));
        if (next === currentSlideIndex) return;
        currentSlideIndex = next;
        sorter.querySelectorAll(".syfe-ppt-sorter__item").forEach((el, i) => el.classList.toggle("is-active", i === currentSlideIndex));
        renderNotesPanel();
    }

    async function rebuildAll(scrollTo = 0) {
        stage.innerHTML = "";
        slidesView.length = 0;
        scroll.querySelectorAll(".syfe-ppt-notes, .syfe-office__ppt-slide").forEach(n => { if (!stage.contains(n)) n.remove(); });
        for (let i = 0; i < slideOrder.length; i++) {
            const name = slideOrder[i];
            if (!slideDocs.has(name)) continue;
            const view = await buildSlideView(name);
            stage.appendChild(view.el);
            slidesView.push(view);
        }
        await initAnnotations();
        currentSlideIndex = Math.max(0, Math.min(slidesView.length - 1, scrollTo));
        buildSorter();
        renderNotesPanel();
        fitWidth();
        requestAnimationFrame(() => {
            slidesView[currentSlideIndex]?.el.scrollIntoView({block: "start", behavior: "auto"});
        });
    }

    // 监听滚动更新当前页
    let scrollTick = false;
    scroll.addEventListener("scroll", () => {
        if (scrollTick) return;
        scrollTick = true;
        requestAnimationFrame(() => {
            scrollTick = false;
            const sr = scroll.getBoundingClientRect();
            const center = sr.top + sr.height / 2;
            let best = 0, bestDist = Infinity;
            slidesView.forEach((s, i) => {
                const r = s.el.getBoundingClientRect();
                const d = Math.abs(r.top + r.height / 2 - center);
                if (d < bestDist) { best = i; bestDist = d; }
            });
            updateCurrentSlide(best);
        });
    });

    // ===== OOXML 包写回辅助 =====
    function syncPackage() {
        if (presDoc) zip.file("ppt/presentation.xml", serializeXml(presDoc, presText));
        if (presRelsDoc) zip.file("ppt/_rels/presentation.xml.rels", serializeXml(presRelsDoc));
        if (ctDoc) zip.file("[Content_Types].xml", serializeXml(ctDoc));
    }

    function nextSlideNumber(): number {
        let max = 0;
        Object.keys(zip.files).forEach(n => {
            const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(n);
            if (m) max = Math.max(max, Number(m[1]));
        });
        slideDocs.forEach((_v, n) => {
            const m = /^ppt\/slides\/slide(\d+)\.xml$/.exec(n);
            if (m) max = Math.max(max, Number(m[1]));
        });
        return max + 1;
    }

    async function copySlideRels(fromName: string, toName: string, dropNotes = true) {
        const fromShort = fromName.split("/").pop() || fromName;
        const toShort = toName.split("/").pop() || toName;
        const relFile = zip.file(`ppt/slides/_rels/${fromShort}.rels`);
        if (!relFile) return;
        let text = await relFile.async("string");
        if (dropNotes) {
            try {
                const d = new DOMParser().parseFromString(text, "application/xml");
                Array.from(d.getElementsByTagNameNS("*", "Relationship")).forEach(rel => {
                    if (/notesSlide/i.test(rel.getAttribute("Type") || "")) rel.parentNode?.removeChild(rel);
                });
                text = serializeXml(d);
            } catch { /* 保留原样 */ }
        }
        zip.file(`ppt/slides/_rels/${toShort}.rels`, text);
    }

    async function addSlideFromXml(xml: string, copyRelsFrom?: string): Promise<string> {
        const num = nextSlideNumber();
        const newName = `ppt/slides/slide${num}.xml`;
        const doc = new DOMParser().parseFromString(xml, "application/xml");
        slideDocs.set(newName, {text: xml, doc});
        zip.file(newName, xml);
        if (copyRelsFrom) await copySlideRels(copyRelsFrom, newName, true);

        // 关系 + presentation sldIdLst + Content_Types
        if (presRelsDoc) {
            const ids = new Set<string>();
            Array.from(presRelsDoc.getElementsByTagNameNS("*", "Relationship")).forEach(r => ids.add(r.getAttribute("Id") || ""));
            let n = ids.size + 1;
            let rid = `rId${n}`;
            while (ids.has(rid)) rid = `rId${++n}`;
            const rel = presRelsDoc.createElementNS(REL_NS, "Relationship");
            rel.setAttribute("Id", rid);
            rel.setAttribute("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/slide");
            rel.setAttribute("Target", `slides/slide${num}.xml`);
            presRelsDoc.documentElement.appendChild(rel);
            if (presDoc) {
                let lst = Array.from(presDoc.documentElement.children).find(c => c.localName === "sldIdLst");
                if (!lst) {
                    lst = presDoc.createElementNS(P_NS, "p:sldIdLst");
                    presDoc.documentElement.appendChild(lst);
                }
                const existing = Array.from(presDoc.getElementsByTagNameNS("*", "sldId"));
                const maxId = existing.reduce((m, el) => Math.max(m, Number(el.getAttribute("id") || 0)), 255);
                const sldId = presDoc.createElementNS(P_NS, "p:sldId");
                sldId.setAttribute("id", String(maxId + 1));
                sldId.setAttributeNS(R_NS, "r:id", rid);
                lst.appendChild(sldId);
            }
        }
        if (ctDoc) {
            const overrides = Array.from(ctDoc.getElementsByTagNameNS("*", "Override"));
            if (!overrides.some(o => o.getAttribute("PartName") === `/${newName}`)) {
                const ov = ctDoc.createElementNS(CT_NS, "Override");
                ov.setAttribute("PartName", `/${newName}`);
                ov.setAttribute("ContentType", "application/vnd.openxmlformats-officedocument.presentationml.slide+xml");
                ctDoc.documentElement.appendChild(ov);
            }
        }
        syncPackage();
        slideOrder.push(newName);
        await loadSlideMeta(newName);
        return newName;
    }

    function removeSlideRelation(name: string) {
        if (presDoc && presRelsDoc) {
            const short = name.split("/").pop() || name;
            const target = `slides/${short}`;
            const rel = Array.from(presRelsDoc.getElementsByTagNameNS("*", "Relationship")).find(r => (r.getAttribute("Target") || "").replace(/^\/+/, "") === target);
            const rid = rel?.getAttribute("Id") || "";
            if (rel?.parentNode) rel.parentNode.removeChild(rel);
            if (rid) {
                Array.from(presDoc.getElementsByTagNameNS("*", "sldId")).forEach(el => {
                    const id = Array.from(el.attributes).find(a => a.localName === "id" && a.namespaceURI === R_NS)?.value;
                    if (id === rid) el.parentNode?.removeChild(el);
                });
            }
        }
        if (ctDoc) {
            Array.from(ctDoc.getElementsByTagNameNS("*", "Override")).forEach(o => {
                if (o.getAttribute("PartName") === `/${name}`) o.parentNode?.removeChild(o);
            });
        }
    }

    function currentSlideName(): string {
        return slidesView[currentSlideIndex]?.name || slideOrder[Math.max(0, currentSlideIndex)] || slideOrder[0];
    }

    function blankSlideXml(): string {
        return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<p:sld xmlns:a="${A_NS}" xmlns:r="${R_NS}" xmlns:p="${P_NS}"><p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr><a:xfrm><a:off x="0" y="0"/><a:ext cx="0" cy="0"/><a:chOff x="0" y="0"/><a:chExt cx="0" cy="0"/></a:xfrm></p:grpSpPr></p:spTree></p:cSld><p:clrMapOvr><a:masterClrMapping/></p:clrMapOvr></p:sld>`;
    }

    function addShapeElement(slideName: string, kind: string): boolean {
        const rec = slideDocs.get(slideName);
        if (!rec) return false;
        const doc = rec.doc;
        const spTree = firstNS(rec.doc, "spTree");
        if (!spTree) return false;
        const count = spTree.getElementsByTagNameNS("*", "sp").length;
        const id = 100 + count;
        const isText = kind === "textbox";
        const prst = isText ? "rect" : kind;
        let x = 110, y = 120 + (count % 5) * 28;
        let w = isText ? 360 : 180;
        let h = isText ? 70 : (kind === "line" ? 2 : 130);
        if (kind === "line") { w = 260; h = 2; }
        const fill = isText ? "" : (kind === "line" ? "" : "4472C4");
        const line = isText ? "" : "1F3864";
        const text = isText ? "新文本框" : "";

        const sp = doc.createElementNS(P_NS, "p:sp");
        const nv = doc.createElementNS(P_NS, "p:nvSpPr");
        const cNvPr = doc.createElementNS(P_NS, "p:cNvPr");
        cNvPr.setAttribute("id", String(id));
        cNvPr.setAttribute("name", isText ? `TextBox ${count + 1}` : `Shape ${count + 1}`);
        nv.appendChild(cNvPr);
        nv.appendChild(doc.createElementNS(P_NS, "p:cNvSpPr"));
        nv.appendChild(doc.createElementNS(P_NS, "p:nvPr"));
        sp.appendChild(nv);

        const spPr = doc.createElementNS(P_NS, "p:spPr");
        const xfrm = doc.createElementNS(A_NS, "a:xfrm");
        const off = doc.createElementNS(A_NS, "a:off");
        off.setAttribute("x", String(pxToEmu(x)));
        off.setAttribute("y", String(pxToEmu(y)));
        const ext = doc.createElementNS(A_NS, "a:ext");
        ext.setAttribute("cx", String(pxToEmu(w)));
        ext.setAttribute("cy", String(pxToEmu(h)));
        xfrm.appendChild(off); xfrm.appendChild(ext); spPr.appendChild(xfrm);
        const geom = doc.createElementNS(A_NS, "a:prstGeom");
        geom.setAttribute("prst", prst);
        geom.appendChild(doc.createElementNS(A_NS, "a:avLst"));
        spPr.appendChild(geom);
        if (fill) {
            const sf = doc.createElementNS(A_NS, "a:solidFill");
            const clr = doc.createElementNS(A_NS, "a:srgbClr");
            clr.setAttribute("val", fill);
            sf.appendChild(clr); spPr.appendChild(sf);
        }
        if (!isText && kind !== "line") {
            const ln = doc.createElementNS(A_NS, "a:ln");
            const sf = doc.createElementNS(A_NS, "a:solidFill");
            const clr = doc.createElementNS(A_NS, "a:srgbClr");
            clr.setAttribute("val", line);
            sf.appendChild(clr); ln.appendChild(sf); spPr.appendChild(ln);
        }
        sp.appendChild(spPr);

        const txBody = doc.createElementNS(P_NS, "p:txBody");
        const bodyPr = doc.createElementNS(A_NS, "a:bodyPr");
        txBody.appendChild(bodyPr);
        txBody.appendChild(doc.createElementNS(A_NS, "a:lstStyle"));
        const p = doc.createElementNS(A_NS, "a:p");
        const r = doc.createElementNS(A_NS, "a:r");
        const rPr = doc.createElementNS(A_NS, "a:rPr");
        rPr.setAttribute("lang", "zh-CN");
        const t = doc.createElementNS(A_NS, "a:t");
        t.textContent = text;
        r.appendChild(rPr); r.appendChild(t); p.appendChild(r); txBody.appendChild(p);
        sp.appendChild(txBody);
        spTree.appendChild(sp);
        return true;
    }

    let slideshowEl: HTMLElement | null = null;
    function closeSlideshow() {
        if (slideshowEl) {
            slideshowEl.remove();
            slideshowEl = null;
            document.removeEventListener("keydown", onShowKey, true);
        }
    }
    let showIndex = 0;
    let showTimer: number | null = null;
    const onShowKey = (ev: KeyboardEvent) => {
        if (!slideshowEl) return;
        if (ev.key === "Escape") { ev.preventDefault(); closeSlideshow(); }
        else if (ev.key === "ArrowRight" || ev.key === "PageDown" || ev.key === " ") { ev.preventDefault(); showStep(1); }
        else if (ev.key === "ArrowLeft" || ev.key === "PageUp") { ev.preventDefault(); showStep(-1); }
    };
    function showStep(delta: number) {
        if (!slideshowEl || !slidesView.length) return;
        showIndex = (showIndex + delta + slidesView.length) % slidesView.length;
        renderShow();
    }
    function renderShow() {
        if (!slideshowEl) return;
        const view = slidesView[showIndex];
        if (!view) return;
        const meta = slideMeta.get(view.name);
        const trans = meta?.transition || "none";
        if (showTimer) { window.clearTimeout(showTimer); showTimer = null; }
        const body = slideshowEl.querySelector(".syfe-ppt-show__stage") as HTMLElement;
        body.innerHTML = `<div class="syfe-ppt-show__slide syfe-ppt-show__trans-${trans}">${inlineSlideHTML(view.el)}</div>`;
        const slideNode = body.querySelector(".syfe-office__ppt-slide") as HTMLElement | null;
        if (slideNode) {
            const scale = Math.min((window.innerWidth - 80) / slideW, (window.innerHeight - 120) / slideH, 2);
            slideNode.style.transform = `scale(${scale})`;
            slideNode.style.transformOrigin = "center center";
        }
        const counter = slideshowEl.querySelector(".syfe-ppt-show__counter");
        if (counter) counter.textContent = `${showIndex + 1} / ${slidesView.length}`;
        const progress = slideshowEl.querySelector(".syfe-ppt-show__progress") as HTMLElement | null;
        if (progress) progress.style.width = `${((showIndex + 1) / slidesView.length) * 100}%`;
        showTimer = window.setTimeout(() => {
            if (slideshowEl && showIndex < slidesView.length - 1) showStep(1);
        }, 30000);
    }
    function openSlideshow(startIndex = 0) {
        closeSlideshow();
        showIndex = Math.max(0, Math.min(slidesView.length - 1, startIndex));
        const el = document.createElement("div");
        el.className = "syfe-ppt-show";
        el.innerHTML = `<div class="syfe-ppt-show__stage"></div>
            <div class="syfe-ppt-show__progress"></div>
            <button type="button" class="syfe-ppt-show__close" title="退出放映 (Esc)">✕</button>
            <button type="button" class="syfe-ppt-show__nav syfe-ppt-show__prev" title="上一页 (←)">‹</button>
            <button type="button" class="syfe-ppt-show__nav syfe-ppt-show__next" title="下一页 (→ / 空格)">›</button>
            <div class="syfe-ppt-show__hud"><span class="syfe-ppt-show__counter"></span><span>空格/→ 下一页 · Esc 退出</span></div>`;
        document.body.appendChild(el);
        slideshowEl = el;
        el.addEventListener("click", ev => {
            const t = ev.target as HTMLElement;
            if (t.closest(".syfe-ppt-show__close")) closeSlideshow();
            else if (t.closest(".syfe-ppt-show__prev")) showStep(-1);
            else if (t.closest(".syfe-ppt-show__next")) showStep(1);
            else if (!t.closest(".syfe-ppt-show__nav")) showStep(1);
        });
        document.addEventListener("keydown", onShowKey, true);
        renderShow();
    }

    function buildPptBar() {
        pptBar.innerHTML = `
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="add-slide">＋ 空白页</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="dup-slide">复制本页</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="del-slide">删除本页</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="move-up">上移</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="move-down">下移</button>
            <select class="b3-select" data-ppt-add-shape title="插入文本框/形状">
                ${SHAPE_PRESETS.map(s => `<option value="${s.id}">＋ ${s.label}</option>`).join("")}
            </select>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="notes">备注</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="play">▶ 放映 (F5)</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="export-md">导出 Markdown</button>
            <button type="button" class="b3-button b3-button--outline" data-ppt-action="copy-link">复制当前页链接</button>`;
        pptBar.querySelector("[data-ppt-add-shape]")?.addEventListener("change", async ev => {
            const sel = ev.target as HTMLSelectElement;
            const kind = sel.value;
            sel.value = kind;
            const slideName = currentSlideName();
            if (!slideName || !addShapeElement(slideName, kind)) return;
            await syncSlideRecordToZip(slideName);
            markDirty();
            await rebuildAll(currentSlideIndex);
        });
        pptBar.addEventListener("click", async ev => {
            const btn = (ev.target as HTMLElement).closest("[data-ppt-action]") as HTMLElement | null;
            if (!btn) return;
            const action = btn.dataset.pptAction || "";
            const idx = currentSlideIndex;
            if (action === "add-slide") {
                const firstRelsFrom = slideOrder[0];
                await addSlideFromXml(blankSlideXml(), firstRelsFrom);
                markDirty();
                await rebuildAll(slideOrder.length - 1);
            } else if (action === "dup-slide") {
                const src = currentSlideName();
                const rec = slideDocs.get(src);
                if (!rec) return;
                await syncSlideRecordToZip(src);
                const xml = serializeXml(rec.doc);
                await addSlideFromXml(xml, src);
                markDirty();
                await rebuildAll(idx + 1);
            } else if (action === "del-slide") {
                if (slideOrder.length <= 1) { showMessage("至少保留一页幻灯片", 2000, "error"); return; }
                const name = currentSlideName();
                removeSlideRelation(name);
                slideOrder = slideOrder.filter(n => n !== name);
                slideDocs.delete(name);
                slideMeta.delete(name);
                zip.remove(name);
                zip.remove(`ppt/slides/_rels/${name.split("/").pop()}.rels`);
                syncPackage();
                markDirty();
                await rebuildAll(Math.max(0, idx - 1));
            } else if (action === "move-up" || action === "move-down") {
                const dir = action === "move-up" ? -1 : 1;
                const target = idx + dir;
                if (target < 0 || target >= slideOrder.length) return;
                [slideOrder[idx], slideOrder[target]] = [slideOrder[target], slideOrder[idx]];
                if (presDoc) {
                    const ids = Array.from(presDoc.getElementsByTagNameNS("*", "sldId"));
                    if (ids[idx] && ids[target] && ids[idx].parentNode) {
                        const parent = ids[idx].parentNode;
                        const ref = dir < 0 ? ids[target] : ids[target].nextSibling;
                        if (ref) parent.insertBefore(ids[idx], ref);
                        else parent.appendChild(ids[idx]);
                    }
                }
                syncPackage();
                markDirty();
                await rebuildAll(target);
            } else if (action === "notes") {
                const show = notesPanel.style.display === "none";
                notesPanel.style.display = show ? "" : "none";
                if (show) renderNotesPanel();
                requestAnimationFrame(() => fitWidth());
            } else if (action === "play") {
                openSlideshow(currentSlideIndex);
            } else if (action === "export-md") {
                const lines: string[] = [`# ${path.split(/[\\/]/).pop()?.replace(/\.pptx$/i, "") || "演示文稿"}`, ""];
                for (let i = 0; i < slidesView.length; i++) {
                    const view = slidesView[i];
                    const meta = slideMeta.get(view.name);
                    lines.push(`## 第 ${i + 1} 页`, "");
                    const text = view.texts.map(t => (t.el.innerText || "").trim()).filter(Boolean).join("\n\n");
                    lines.push(text || "_（无文本）_", "");
                    if (meta?.notesText?.trim()) lines.push(`> 备注：${meta.notesText.trim().replace(/\n/g, "\n> ")}`, "");
                }
                const mdPath = path.replace(/\.pptx$/i, ".md");
                await writeFile(mdPath, lines.join("\n"));
                showMessage(`已导出 Markdown：${mdPath}`, 3000, "info");
            } else if (action === "copy-link") {
                const link = `[[${path}#slide=${idx + 1}]]`;
                try {
                    await navigator.clipboard.writeText(link);
                    showMessage(`已复制幻灯片链接：${link}`, 2600, "info");
                } catch {
                    showMessage(link, 4000, "info");
                }
            }
        });
        pptBar.querySelector("[data-ppt-action='notes']")?.classList.add("syfe-ppt-notes-toggle");
    }
    buildPptBar();

    notesPanel.addEventListener("click", ev => {
        if ((ev.target as HTMLElement).closest("[data-ppt-action='notes-close']")) {
            notesPanel.style.display = "none";
            requestAnimationFrame(() => fitWidth());
        }
    });
    notesPanel.querySelector("#syfe-ppt-notes-text")?.addEventListener("input", ev => {
        const view = slidesView[currentSlideIndex];
        if (!view) return;
        const meta = slideMeta.get(view.name);
        if (!meta) return;
        meta.notesText = (ev.target as HTMLTextAreaElement).value;
        meta.notesDirty = true;
        markDirty();
    });

    sorter.addEventListener("click", ev => {
        const item = (ev.target as HTMLElement).closest(".syfe-ppt-sorter__item") as HTMLElement | null;
        if (!item) return;
        const idx = Number(item.dataset.index) || 0;
        currentSlideIndex = idx;
        slidesView[idx]?.el.scrollIntoView({block: "start", behavior: "smooth"});
        updateCurrentSlide(idx);
    });

    root.addEventListener("keydown", ev => {
        if (ev.key === "F5") { ev.preventDefault(); openSlideshow(currentSlideIndex); }
    });
    root.tabIndex = -1;

    // 初始渲染
    for (let i = 0; i < slideOrder.length; i++) {
        const name = slideOrder[i];
        if (!slideDocs.has(name)) continue;
        const view = await buildSlideView(name);
        stage.appendChild(view.el);
        slidesView.push(view);
    }
    await initAnnotations();
    currentSlideIndex = 0;
    buildSorter();
    fitWidth();

    // 写回文本
    function setParagraphText(p: Element, text: string, doc: XMLDocument, tmplRun: Element | null) {
        const runs = Array.from(p.getElementsByTagNameNS("*", "r"));
        let run: Element;
        if (runs.length) {
            run = runs[0];
            for (let i = 1; i < runs.length; i++) {
                const r = runs[i];
                if (r.parentNode) r.parentNode.removeChild(r);
            }
        } else if (tmplRun) {
            run = tmplRun.cloneNode(true) as Element;
            p.appendChild(run);
        } else {
            run = doc.createElementNS(A_NS, "a:r");
            const t = doc.createElementNS(A_NS, "a:t");
            run.appendChild(t);
            p.appendChild(run);
        }
        const ts = Array.from(run.getElementsByTagNameNS("*", "t"));
        let tEl: Element;
        if (ts.length) {
            tEl = ts[0];
            for (let i = 1; i < ts.length; i++) {
                const t = ts[i];
                if (t.parentNode) t.parentNode.removeChild(t);
            }
        } else {
            tEl = doc.createElementNS(A_NS, "a:t");
            run.appendChild(tEl);
        }
        tEl.textContent = text;
        Array.from(p.getElementsByTagNameNS("*", "br")).forEach(b => b.parentNode?.removeChild(b));
    }

    function writeTextToShape(sp: Element, text: string, doc: XMLDocument) {
        const txBody = firstNS(sp, "txBody");
        if (!txBody) return;
        const paras = Array.from(txBody.getElementsByTagNameNS("*", "p"));
        if (!paras.length) return;
        const tmplRun = firstNS(txBody, "r");
        const tmplP = paras[0];
        paras.forEach(p => p.parentNode?.removeChild(p));
        const lines = text.split("\n");
        lines.forEach((line, i) => {
            const pEl = (i === 0 ? tmplP : (tmplP.cloneNode(true) as Element));
            setParagraphText(pEl, line, doc, tmplRun);
            txBody.appendChild(pEl);
        });
    }

    async function syncSlideRecordToZip(name: string) {
        const rec = slideDocs.get(name);
        if (!rec) return;
        zip.file(name, serializeXml(rec.doc, rec.text));
    }

    function writeNotesToDoc(meta: SlideMeta) {
        if (!meta.notesDoc || !meta.notesPath) return;
        const bodies = Array.from(meta.notesDoc.getElementsByTagNameNS("*", "sp")).filter(sp => firstNS(sp, "txBody"));
        const body = bodies.find(sp => !/(slide number|页码|slideimage)/i.test(attrByLocalName(sp, "name") || "")) || bodies[bodies.length - 1];
        if (!body) return;
        const tx = firstNS(body, "txBody");
        if (!tx) return;
        const tmplP = firstNS(tx, "p");
        const tmplRun = firstNS(tx, "r");
        if (!tmplP) return;
        Array.from(tx.getElementsByTagNameNS("*", "p")).forEach(p => p.parentNode?.removeChild(p));
        meta.notesText.split("\n").forEach((line, i) => {
            const p = i === 0 ? tmplP : (tmplP.cloneNode(true) as Element);
            setParagraphText(p, line, meta.notesDoc!, tmplRun);
            tx.appendChild(p);
        });
        zip.file(meta.notesPath, serializeXml(meta.notesDoc));
        meta.notesDirty = false;
    }

    return {
        root,
        editable: true,
        isDirty: () => dirty,
        onDirtyChange: () => {},
        async save() {
            for (const slide of slidesView) {
                const rec = slideDocs.get(slide.name);
                if (!rec) continue;
                let changed = false;
                for (const tv of slide.texts) {
                    const text = (tv.el.innerText || "").replace(/\r/g, "");
                    if (text === tv.original) continue;
                    writeTextToShape(tv.sp, text, rec.doc);
                    tv.original = text;
                    changed = true;
                }
                if (changed) rec.text = serializeXml(rec.doc, rec.text);
                zip.file(slide.name, serializeXml(rec.doc, rec.text));
            }
            // 写回备注与顺序
            for (const meta of slideMeta.values()) {
                if (meta.notesDirty) writeNotesToDoc(meta);
            }
            syncPackage();
            const out = await zip.generateAsync({type: "arraybuffer"});
            await writeBinaryFile(path, out);
            dirty = false;
            onDirtyChange(false);
        },
        resize() {
            fitWidth();
            annotationsRef?.refresh();
        },
        dispose() {
            closeSlideshow();
            try { annotationsRef?.dispose(); } catch { /* ignore */ }
            stage.innerHTML = "";
            sorter.innerHTML = "";
        },
        toolbarActions: [
            {label: "标注", onClick: () => { annotationsRef?.getToolbarAction().onClick(); }},
            {label: "放映", onClick: () => openSlideshow(currentSlideIndex)},
            {label: "缩小", onClick: () => { zoom = Math.max(0.1, Number((zoom - 0.1).toFixed(2))); applyZoom(); }},
            {label: "放大", onClick: () => { zoom = Math.min(3, Number((zoom + 0.1).toFixed(2))); applyZoom(); }},
            {label: "适应宽度", onClick: () => fitWidth()},
        ],
    };
}