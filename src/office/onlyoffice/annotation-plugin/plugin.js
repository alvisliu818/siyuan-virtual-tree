/*
 * 思源标注 · ONLYOFFICE 右侧标注栏
 *
 * 运行在 ONLYOFFICE 的插件 iframe 里，不是思源主窗口。
 * 交互对齐 siyuan-plugin-browser 的网页标注：
 *   - 选中正文 → 思源页面上贴着选区浮出「颜色 + 标注」气泡；
 *   - 点「标注」先落一条只有位置/颜色的标注，批注正文留空；
 *   - 正文里写隐藏书签 + 彩色高亮，标注数据写入思源「Office标注」文档；
 *   - 右侧栏只负责列表、定位、就地编辑批注和打开思源标注文档。
 *
 * 插件 iframe 拿不到正文 DOM；选区坐标通过 ONLYOFFICE 内部
 * editor.asc_GetSelectionBounds() + editor.wa 的缩放/偏移换算成 iframe CSS 坐标，
 * 再交给思源顶层页面画气泡。没有坐标时降级为右键菜单「用思源标注」。
 */
(function () {
    "use strict";

    var plugin = window.Asc && window.Asc.plugin;
    if (!plugin) return;

    var GUID = plugin.guid || "asc.{6F1D7A64-6C1E-4E2B-9A7D-3C8B5E0F2A11}";
    var COLORS = ["yellow", "green", "blue", "pink", "purple"];
    var state = {
        initialized: false,
        readOnly: false,
        annotations: [],
        docId: "",
        selectedText: "",
        selectionRect: null,
        selectionStart: null,
        selectionEnd: null,
        activeId: "",
        popId: "",
        popColor: "yellow",
        color: "yellow",
        busy: false,
        refreshing: false,
        refreshPending: false,
        bubbleSuppressed: false,
        suppressUntil: 0,
        toastTimer: 0,
        port: null,
        portConnected: false,
        connectTimer: 0
    };

    var ui = {};

    function $(id) {
        return document.getElementById(id);
    }

    function bodyAttr(name) {
        return (document.body && document.body.getAttribute(name)) || "";
    }

    function ownOptions() {
        try {
            var options = plugin.info && plugin.info.options;
            if (!options) return {};
            if (options[GUID]) return options[GUID];
            // 部分版本把 options 直接展开成对象
            return options.readOnly === undefined ? {} : options;
        } catch (e) {
            return {};
        }
    }

    function call(method, params) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var timer = setTimeout(function () {
                if (!done) {
                    done = true;
                    reject(new Error("OnlyOffice 方法超时：" + method));
                }
            }, 15000);

            function finish(value) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                resolve(value);
            }

            try {
                plugin.executeMethod(method, params || [], function (result) {
                    finish(result);
                });
            } catch (e) {
                clearTimeout(timer);
                done = true;
                reject(e);
            }
        });
    }

    function callCommand(fn) {
        return new Promise(function (resolve, reject) {
            var done = false;
            var timer = setTimeout(function () {
                if (!done) {
                    done = true;
                    reject(new Error("OnlyOffice 文档命令超时"));
                }
            }, 20000);

            function finish(value) {
                if (done) return;
                done = true;
                clearTimeout(timer);
                if (typeof value === "string") {
                    try { value = JSON.parse(value); } catch (e) { /* keep string */ }
                }
                resolve(value);
            }

            try {
                Asc.plugin.callCommand(fn, false, false, function (result) {
                    finish(result);
                });
            } catch (e) {
                clearTimeout(timer);
                done = true;
                reject(e);
            }
        });
    }

    function toast(message, isError) {
        if (!ui.toast) return;
        ui.toast.textContent = message;
        ui.toast.classList.toggle("is-error", !!isError);
        ui.toast.classList.add("is-show");
        clearTimeout(state.toastTimer);
        state.toastTimer = setTimeout(function () {
            ui.toast.classList.remove("is-show");
        }, isError ? 3600 : 1800);
    }

    function setHint(message, isError) {
        if (!ui.hint) return;
        ui.hint.textContent = message;
        ui.hint.classList.toggle("is-error", !!isError);
    }

    function create(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function truncate(value, max) {
        var s = String(value || "").replace(/\s+/g, " ").trim();
        if (s.length <= max) return s;
        return s.slice(0, max) + "…";
    }

    function formatTime(value) {
        var date = new Date(Number(value));
        if (isNaN(date.getTime())) return "";
        var now = new Date();
        var sameYear = date.getFullYear() === now.getFullYear();
        var pad = function (n) { return n < 10 ? "0" + n : String(n); };
        return (sameYear ? "" : date.getFullYear() + "/") + (date.getMonth() + 1) + "/" + date.getDate() +
            " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
    }

    function highlightColor(color) {
        // ONLYOFFICE 的 ST_HighlightColor 里没有 pink/purple；用最接近的命名色。
        if (color === "blue") return "cyan";
        if (color === "pink") return "magenta";
        if (color === "purple") return "darkMagenta";
        if (color === "green") return "green";
        return "yellow";
    }

    function bookmarkName(id) {
        return "syfe_" + String(id || "").replace(/[^A-Za-z0-9_]/g, "_").slice(0, 32);
    }

    function request(action, payload) {
        var url = bodyAttr("data-api-url");
        if (!url) return Promise.reject(new Error("标注服务未配置"));
        var init = {method: "GET", cache: "no-store"};
        if (action) {
            init.method = "POST";
            init.headers = {"Content-Type": "application/json"};
            init.body = JSON.stringify(Object.assign({action: action}, payload || {}));
        }
        return fetch(url, init).then(function (response) {
            return response.json().catch(function () { return {}; }).then(function (data) {
                if (!response.ok || !data || data.ok !== true) {
                    throw new Error((data && data.error) || ("标注服务 HTTP " + response.status));
                }
                return data;
            });
        });
    }

    function requestDocumentSave() {
        if (state.readOnly) return;
        var saveUrl = bodyAttr("data-save-url");
        if (!saveUrl) return;
        // 高亮/书签属于正文格式变更，正常会触发 forcesave；这里再兜底写一次完整 docx，
        // 避免某些 Document Server 构建只把格式变更留在内存里。
        call("GetFileToDownload", ["docx"]).then(function (url) {
            if (!url) throw new Error("没有拿到文档下载地址");
            return fetch(saveUrl, {
                method: "POST",
                headers: {"Content-Type": "text/plain"},
                body: String(url)
            });
        }).then(function (response) {
            if (!response.ok) throw new Error("保存失败 HTTP " + response.status);
            return response.json();
        }).then(function (result) {
            if (!result || !result.ok) throw new Error((result && result.error) || "保存失败");
        }).catch(function (e) {
            setHint("标注已保存到思源，但文档保存失败；请点“保存”重试", true);
            toast(String(e && e.message || e), true);
        });
    }

    function renderReadOnly() {
        if (!state.readOnly || !ui.app) return;
        var notice = create("div", "ann-readonly", "只读文档：可以查看和定位标注，不能新增。");
        var anchor = ui.tip || ui.listWrap || ui.app.firstChild;
        if (anchor && anchor.parentNode) anchor.parentNode.insertBefore(notice, anchor);
    }

    function renderCount() {
        var count = state.annotations.length;
        if (ui.count) {
            ui.count.textContent = String(count);
            ui.count.hidden = count === 0;
        }
        if (ui.total) ui.total.textContent = count + " 条";
        if (ui.empty) ui.empty.hidden = count > 0;
        if (ui.doc) ui.doc.disabled = !state.docId;
    }

    function renderList() {
        if (!ui.list) return;
        ui.list.textContent = "";
        state.annotations.forEach(function (ann) {
            var card = create("div", "ann-card");
            card.setAttribute("role", "button");
            card.setAttribute("tabindex", "0");
            card.dataset.id = ann.id;
            card.dataset.color = ann.color || "yellow";
            if (ann.id && ann.id === state.activeId) card.classList.add("is-active");

            card.appendChild(create("div", "ann-card-quote",
                truncate(ann.quote || "（无引用文字）", 120)));
            card.appendChild(create("div", "ann-card-text" + (ann.note ? "" : " is-empty"),
                ann.note || "（未填写批注，点开可写）"));

            var meta = create("div", "ann-card-meta");
            meta.appendChild(create("span", "ann-card-author", "思源标注"));
            var tail = create("span", "ann-card-tail");
            tail.appendChild(create("span", "", formatTime(ann.createdAt)));
            meta.appendChild(tail);
            card.appendChild(meta);

            var del = create("button", "ann-card-del");
            del.type = "button";
            del.title = "删除这条标注";
            del.setAttribute("aria-label", "删除这条标注");
            del.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M6 7h12M9 7V5h6v2m-8 0 1 12h8l1-12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
            del.addEventListener("click", function (event) {
                event.stopPropagation();
                removeAnnotation(ann);
            });
            card.appendChild(del);

            card.addEventListener("click", function () {
                state.activeId = ann.id;
                state.bubbleSuppressed = true;
                state.suppressUntil = Date.now() + 1800;
                postSelection();
                renderList();
                locateAnnotation(ann);
                openPopover(ann);
            });
            card.addEventListener("keydown", function (event) {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    state.activeId = ann.id;
                    state.bubbleSuppressed = true;
                    state.suppressUntil = Date.now() + 1800;
                    postSelection();
                    renderList();
                    locateAnnotation(ann);
                    openPopover(ann);
                }
            });

            ui.list.appendChild(card);
        });
        renderCount();
    }

    function loadAnnotations(silent, keepOnEmpty) {
        return request("", null).then(function (result) {
            var list = Array.isArray(result.annotations) ? result.annotations : [];
            if (!list.length && keepOnEmpty && state.annotations.length) return;
            list.sort(function (a, b) { return Number(b.createdAt || 0) - Number(a.createdAt || 0); });
            state.annotations = list;
            state.docId = String(result.docId || (list.find(function (ann) { return ann.docId; }) || {}).docId || "");
            renderList();
            if (!silent) setHint(list.length ? "已刷新" : "还没有标注");
        }).catch(function (e) {
            if (!silent) {
                setHint("读取标注失败", true);
                toast(String(e && e.message || e), true);
            }
        });
    }

    // ===== 选区坐标：贴到正文选区旁的思源顶层气泡 =====

    function postSelection() {
        if (!window.top) return;
        var quote = state.bubbleSuppressed ? "" : state.selectedText;
        try {
            window.top.postMessage({
                source: "syfe-onlyoffice-plugin",
                type: "selection",
                quote: quote,
                rect: quote ? state.selectionRect : null
            }, "*");
        } catch (e) { /* ignore */ }
    }

    function sameRect(a, b) {
        if (!a || !b) return a === b;
        return Math.abs(a.x - b.x) < 0.5 && Math.abs(a.y - b.y) < 0.5 &&
            Math.abs(a.w - b.w) < 0.5 && Math.abs(a.h - b.h) < 0.5;
    }

    function setSelectionText(text, rect) {
        var next = String(text || "").trim();
        var nextRect = next && rect ? {x: rect.x, y: rect.y, w: rect.w, h: rect.h} : null;
        var changed = next !== state.selectedText || !sameRect(nextRect, state.selectionRect);
        state.selectedText = next;
        state.selectionRect = nextRect;
        state.selectionStart = next && rect && typeof rect.start === "number" ? rect.start : null;
        state.selectionEnd = next && rect && typeof rect.end === "number" ? rect.end : null;
        if (changed && Date.now() > state.suppressUntil) state.bubbleSuppressed = false;
        if (ui.selectionLabel) {
            ui.selectionLabel.textContent = next
                ? "已选中 " + next.length + " 个字符，点浮出的「标注」"
                : "选中正文文字，点浮出的「标注」";
        }
        // 轮询每 650ms 跑一次；选区和坐标都没变时不用重复 postMessage，
        // 否则滚动后无限重复的旧 quote 会把引擎里的气泡按旧坐标摆回去。
        if (changed) postSelection();
    }

    // 一次 callCommand 同时取「文本 + 坐标 + start/end」：
    // 原来 GetSelectedText 和 asc_GetSelectionBounds 是两次异步调用，
    // 在程序化选中/键盘选中时容易一前一后错位，甚至把刷新标志卡住。
    function selectionSnapshot() {
        return callCommand(function () {
            try {
                var text = "";
                var start = null, end = null;
                try {
                    var sel = Api.GetDocument().GetRangeBySelect();
                    if (sel) {
                        if (sel.GetText) text = String(sel.GetText() || "");
                        start = sel.GetStartPos();
                        end = sel.GetEndPos();
                    }
                } catch (e) { /* ignore */ }
                text = text.replace(/\r/g, "").trim();

                var bounds = editor.asc_GetSelectionBounds();
                if (!bounds || !bounds.length) return null;
                var xs = [], ys = [];
                for (var i = 0; i < bounds.length; i++) {
                    var p = bounds[i];
                    if (!p || p.length < 2) continue;
                    xs.push(Number(p[0]) || 0);
                    ys.push(Number(p[1]) || 0);
                }
                if (!xs.length || !ys.length) return null;

                var st = editor.wa || {};
                var dpr = Number(st.whf) || window.devicePixelRatio || 1;
                // asc_GetSelectionBounds() 返回的是「已经按当前缩放画好」的
                // 画布像素：100% 时 [648,252]，110% 时同一处变成 [738,197]。
                // 因此这里只按设备像素比折回 CSS 像素，绝不能再除一次 wa.rp，
                // 否则 110%/150% 缩放下气泡会整体往左上飘。
                var scale = 1 / dpr;
                var minX = Math.min.apply(Math, xs);
                var maxX = Math.max.apply(Math, xs);
                var minY = Math.min.apply(Math, ys);
                var maxY = Math.max.apply(Math, ys);

                // 多行选区只拿第一行的左右边界做锚点。用整体包围盒会把气泡
                // 顶到两行中间，甚至在跨越整页时跑到屏幕外。
                var topLeft = null, topRight = null;
                for (var j = 0; j < bounds.length; j++) {
                    var q = bounds[j];
                    if (!q || q.length < 2) continue;
                    if (Math.abs((Number(q[1]) || 0) - minY) > 0.75) continue;
                    var qx = Number(q[0]) || 0;
                    if (topLeft === null || qx < topLeft) topLeft = qx;
                    if (topRight === null || qx > topRight) topRight = qx;
                }
                if (topLeft === null) topLeft = minX;
                if (topRight === null) topRight = maxX;

                return {
                    text: text,
                    x: (Number(st.ma) || 0) + topLeft * scale,
                    y: (Number(st.ka) || 64) + minY * scale,
                    w: Math.max(1, (topRight - topLeft) * scale),
                    h: Math.max(1, (maxY - minY) * scale),
                    start: start,
                    end: end
                };
            } catch (e) {
                return null;
            }
        }).catch(function () {
            return null;
        });
    }

    function finishRefresh() {
        state.refreshing = false;
        if (state.refreshPending) {
            state.refreshPending = false;
            refreshSelection();
        }
    }

    function refreshSelection() {
        if (state.refreshing) {
            state.refreshPending = true;
            return Promise.resolve();
        }
        state.refreshing = true;
        return selectionSnapshot().then(function (snap) {
            finishRefresh();
            if (!snap || !snap.text) {
                setSelectionText("", null);
                return null;
            }
            setSelectionText(snap.text, snap);
            return snap;
        }).catch(function () {
            finishRefresh();
            setSelectionText("", null);
        });
    }

    function clearSelection() {
        return callCommand(function () {
            try { editor.asc_RemoveSelection(); } catch (e) { /* ignore */ }
            return true;
        }).catch(function () { return false; });
    }

    // ===== 标注的正文高亮与书签 =====

    function applyAnnotation(ann, selection) {
        var quote = String(ann.quote || "");
        var color = highlightColor(ann.color);
        var bookmark = bookmarkName(ann.id);
        // callCommand 里的函数会被序列化，参数通过 Asc.scope 传进去。
        Asc.scope.syfeAnn = {
            quote: quote,
            bookmark: bookmark,
            color: color,
            start: selection && typeof selection.start === "number" ? selection.start : null,
            end: selection && typeof selection.end === "number" ? selection.end : null
        };
        return callCommand(function () {
            var p = Asc.scope.syfeAnn || {};
            var quoteText = String(p.quote || "");
            var mark = String(p.bookmark || "");
            var fill = String(p.color || "yellow");
            var doc = Api.GetDocument();
            var range = null;
            var count = 0;
            try {
                var existing = doc.GetBookmarkRange(mark);
                if (existing) range = existing;
            } catch (e) { /* ignore */ }
            if (!range && quoteText) {
                var matches = doc.Search(quoteText);
                count = matches ? matches.length : 0;
                if (count) {
                    // 同一段文字出现多次时，优先用创建前的选区字符位置精确定位。
                    if (typeof p.start === "number" && typeof p.end === "number") {
                        for (var i = 0; i < matches.length; i++) {
                            try {
                                if (matches[i].GetStartPos() === p.start && matches[i].GetEndPos() === p.end) {
                                    range = matches[i];
                                    break;
                                }
                            } catch (e) { /* ignore */ }
                        }
                    }
                    // 书签/高亮写入后，Search 返回的位置可能整体偏移一个字符；
                    // 精确命中不到时选离原选区起点最近的一处，仍不会跑到第一处。
                    if (!range && typeof p.start === "number") {
                        var best = matches[0];
                        var bestDist = Infinity;
                        for (var j = 0; j < matches.length; j++) {
                            try {
                                var dist = Math.abs(Number(matches[j].GetStartPos()) - p.start);
                                if (dist < bestDist) {
                                    bestDist = dist;
                                    best = matches[j];
                                }
                            } catch (e) { /* ignore */ }
                        }
                        range = best;
                    }
                    if (!range) range = matches[0];
                }
            }
            if (!range) return {ok: false, reason: "not-found", count: count};

            // 书签范围可能把段末标记也算进去；尽量收窄到精确引述。
            try {
                var start = range.GetStartPos();
                var exact = doc.GetRange(start, start + quoteText.length);
                if (exact && String(exact.GetText()).indexOf(quoteText) === 0) range = exact;
            } catch (e) { /* ignore */ }

            try {
                range.AddBookmark(mark);
            } catch (e) { /* 书签已存在时忽略 */ }
            try {
                range.SetHighlight(fill);
            } catch (e) {
                return {ok: false, reason: "highlight-failed", message: String(e && e.message || e), count: count};
            }
            return {ok: true, start: range.GetStartPos(), end: range.GetEndPos(), count: count || 1};
        });
    }

    function locateAnnotation(ann) {
        if (!ann || !ann.id) return;
        var quote = String(ann.quote || "");
        var color = highlightColor(ann.color);
        var bookmark = bookmarkName(ann.id);
        Asc.scope.syfeAnn = {quote: quote, bookmark: bookmark, color: color};
        callCommand(function () {
            var p = Asc.scope.syfeAnn || {};
            var quoteText = String(p.quote || "");
            var mark = String(p.bookmark || "");
            var fill = String(p.color || "yellow");
            var doc = Api.GetDocument();
            var range = null;
            try {
                var existing = doc.GetBookmarkRange(mark);
                if (existing) range = existing;
            } catch (e) { /* ignore */ }
            if (!range && quoteText) {
                var matches = doc.Search(quoteText);
                if (matches && matches.length) range = matches[0];
            }
            if (!range) return {ok: false, reason: "not-found"};
            try { range.SetHighlight(fill); } catch (e) { /* ignore */ }
            try { range.Select(); } catch (e) { /* ignore */ }
            return {ok: true};
        }).then(function (result) {
            if (!result || !result.ok) {
                toast("正文中没找到这段文字；标注仍在思源文档里", true);
            }
        }).catch(function (e) {
            toast(String(e && e.message || e), true);
        });
    }

    function removeAnnotationVisual(ann) {
        var quote = String(ann.quote || "");
        var bookmark = bookmarkName(ann.id);
        Asc.scope.syfeAnn = {quote: quote, bookmark: bookmark, color: ""};
        return callCommand(function () {
            var p = Asc.scope.syfeAnn || {};
            var quoteText = String(p.quote || "");
            var mark = String(p.bookmark || "");
            var doc = Api.GetDocument();
            var range = null;
            try {
                var existing = doc.GetBookmarkRange(mark);
                if (existing) range = existing;
            } catch (e) { /* ignore */ }
            if (!range && quoteText) {
                var matches = doc.Search(quoteText);
                if (matches && matches.length) range = matches[0];
            }
            if (!range) return {ok: true, missing: true};
            try { range.SetHighlight("none"); } catch (e) { /* ignore */ }
            try { doc.DeleteBookmark(mark); } catch (e) { /* ignore */ }
            return {ok: true};
        });
    }

    // ===== 新建：气泡点「标注」直接落空批注（与浏览器插件一致） =====

    function createFromSelection(payload) {
        if (state.readOnly || state.busy) return;
        var quote = String((payload && payload.quote) || state.selectedText || "").trim();
        var color = (payload && payload.color) || state.color || "yellow";
        if (!quote) {
            setHint("请先在文档中选中文字", true);
            refreshSelection();
            return;
        }
        var selection = {start: state.selectionStart, end: state.selectionEnd};
        state.busy = true;
        state.bubbleSuppressed = true;
        postSelection();
        request("create", {quote: quote, note: "", color: color}).then(function (result) {
            var created = result.annotation;
            if (!created || !created.id) throw new Error("标注服务没有返回标注");
            // 新建标注文档后，思源 SQL 索引可能还没刷新；先用创建结果更新面板，
            // 避免列表短暂显示为空。
            state.annotations = [created].concat(state.annotations.filter(function (item) {
                return item.id !== created.id;
            }));
            state.docId = String(result.docId || created.docId || state.docId || "");
            renderList();
            return applyAnnotation(created, selection).catch(function (e) {
                return {ok: false, reason: "command-error", message: String(e && e.message || e)};
            }).then(function (applied) {
                state.busy = false;
                if (applied && applied.ok) {
                    setHint("已标注；点列表卡片可写批注");
                    requestDocumentSave();
                } else if (applied && applied.reason === "highlight-failed") {
                    toast("已写入思源标注文档，但正文高亮失败", true);
                } else {
                    toast("已写入思源标注文档，但正文中没找到选区", true);
                }
                clearSelection().then(function () {
                    setSelectionText("", null);
                });
                if (state.port) {
                    try {
                        state.port.postMessage({
                            type: "annotation-created",
                            ok: !!(applied && applied.ok),
                            id: created.id,
                            message: applied && applied.ok ? "已标注" : "已写入思源，正文高亮失败"
                        });
                    } catch (e) { /* ignore */ }
                }
            });
        }).catch(function (e) {
            state.busy = false;
            state.bubbleSuppressed = false;
            postSelection();
            setHint("添加失败：" + String(e && e.message || e), true);
            toast(String(e && e.message || e), true);
            if (state.port) {
                try {
                    state.port.postMessage({type: "annotation-created", ok: false, message: String(e && e.message || e)});
                } catch (err) { /* ignore */ }
            }
        });
    }

    function removeAnnotation(ann) {
        if (!ann || !ann.id || state.readOnly || state.busy) return;
        if (!window.confirm("删除这条标注？思源标注文档里的记录也会一起删除。")) return;
        state.busy = true;
        removeAnnotationVisual(ann).then(function () {
            return request("delete", {id: ann.id});
        }).then(function () {
            state.busy = false;
            state.annotations = state.annotations.filter(function (item) { return item.id !== ann.id; });
            if (state.activeId === ann.id) state.activeId = "";
            if (state.popId === ann.id) closePopover();
            renderList();
            toast("已删除标注");
            requestDocumentSave();
        }).catch(function (e) {
            state.busy = false;
            setHint("删除失败：" + String(e && e.message || e), true);
            toast(String(e && e.message || e), true);
        });
    }

    // ===== 右侧列表里的就地编辑浮层 =====

    function colorValue(color) {
        return COLORS.indexOf(color) >= 0 ? color : "yellow";
    }

    function setPopColor(color) {
        state.popColor = colorValue(color);
        if (!ui.pop) return;
        ui.pop.style.setProperty("--ann-pop-color", "var(--ann-color-" + state.popColor + ")");
        if (ui.popDot) ui.popDot.style.background = "";
        Array.prototype.forEach.call(ui.popColors.querySelectorAll(".ann-color"), function (btn) {
            var on = btn.getAttribute("data-color") === state.popColor;
            btn.classList.toggle("is-active", on);
            btn.setAttribute("aria-checked", on ? "true" : "false");
        });
    }

    function openPopover(ann) {
        if (!ui.pop || !ann) return;
        state.popId = ann.id;
        state.popColor = colorValue(ann.color);
        ui.pop.hidden = false;
        ui.popQuote.textContent = ann.quote || "（无引用文字）";
        ui.popNote.value = ann.note || "";
        setPopColor(state.popColor);
        ui.pop.style.setProperty("--ann-pop-color", "var(--ann-color-" + state.popColor + ")");
        ui.popNote.focus();
        try { ui.popNote.setSelectionRange(ui.popNote.value.length, ui.popNote.value.length); } catch (e) {}
    }

    function closePopover() {
        if (!ui.pop) return;
        state.popId = "";
        ui.pop.hidden = true;
    }

    function savePopover() {
        var ann = state.annotations.find(function (item) { return item.id === state.popId; });
        if (!ann || !ui.pop) return;
        var note = ui.popNote.value.replace(/\r/g, "").trim();
        var color = state.popColor;
        if (note === (ann.note || "") && color === (ann.color || "yellow")) {
            closePopover();
            return;
        }
        state.busy = true;
        request("update", {id: ann.id, note: note, color: color}).then(function (result) {
            var updated = (result && result.annotation) || Object.assign({}, ann, {note: note, color: color});
            state.annotations = state.annotations.map(function (item) {
                return item.id === ann.id ? Object.assign({}, item, updated) : item;
            });
            state.busy = false;
            renderList();
            closePopover();
            toast(note ? "批注已保存" : "已清空批注");
            if (color !== ann.color) {
                applyAnnotation(updated).then(function (applied) {
                    if (applied && applied.ok) requestDocumentSave();
                });
            }
        }).catch(function (e) {
            state.busy = false;
            toast("保存失败：" + String(e && e.message || e), true);
        });
    }

    function openAnnotationNote(ann) {
        if (ann && ann.noteId) {
            try {
                window.top.postMessage({
                    source: "syfe-onlyoffice-plugin",
                    type: "open-annotation-note",
                    noteId: String(ann.noteId)
                }, "*");
                toast("正在打开批注");
                return;
            } catch (e) { /* fall through */ }
        }
        openAnnotationDoc();
    }

    function openAnnotationDoc() {
        if (!state.docId) {
            toast("还没有标注文档；先添加一条标注", true);
            return;
        }
        try {
            // 插件 iframe 不能直接打开思源页签；交给顶层思源页面处理。
            window.top.postMessage({
                source: "syfe-onlyoffice-plugin",
                type: "open-annotation-doc",
                docId: state.docId
            }, "*");
            toast("正在打开标注文档");
        } catch (e) {
            toast("打开标注文档失败：" + String(e && e.message || e), true);
        }
    }

    // ===== 与思源顶层页面的命令通道 =====

    function connectTop() {
        if (!window.top || typeof MessageChannel === "undefined") return;
        if (state.portConnected) return;
        try {
            var channel = new MessageChannel();
            channel.port1.onmessage = function (event) {
                var data = event.data || {};
                if (data.type === "connected") {
                    state.portConnected = true;
                    clearTimeout(state.connectTimer);
                    return;
                }
                if (data.type === "create-annotation") {
                    createFromSelection(data);
                } else if (data.type === "hide-bubble") {
                    state.bubbleSuppressed = true;
                    postSelection();
                }
            };
            state.port = channel.port1;
            window.top.postMessage({
                source: "syfe-onlyoffice-plugin",
                type: "connect"
            }, "*", [channel.port2]);
        } catch (e) { /* ignore */ }
        clearTimeout(state.connectTimer);
        state.connectTimer = setTimeout(connectTop, 1200);
    }

    // ===== 绑定 UI =====

    function bindUi() {
        ui.app = $("app");
        ui.count = $("count");
        ui.total = $("total");
        ui.list = $("list");
        ui.empty = $("empty");
        ui.tip = $("tip");
        ui.selectionLabel = $("selectionLabel");
        ui.hint = $("hint");
        ui.toast = $("toast");
        ui.refresh = $("refresh");
        ui.doc = $("doc");
        ui.pop = $("pop");
        ui.popQuote = $("popQuote");
        ui.popNote = $("popNote");
        ui.popColors = $("popColors");
        ui.popDot = $("popDot");
        ui.popClose = $("popClose");
        ui.popDoc = $("popDoc");
        ui.popDelete = $("popDelete");
        ui.popSave = $("popSave");

        if (ui.refresh) {
            ui.refresh.addEventListener("click", function () {
                loadAnnotations(false);
                refreshSelection();
            });
        }
        if (ui.doc) ui.doc.addEventListener("click", openAnnotationDoc);
        if (ui.popClose) ui.popClose.addEventListener("click", closePopover);
        if (ui.popDoc) {
            ui.popDoc.addEventListener("click", function () {
                var ann = state.annotations.find(function (item) { return item.id === state.popId; });
                if (ann) openAnnotationNote(ann);
                else openAnnotationDoc();
            });
        }
        if (ui.popSave) ui.popSave.addEventListener("click", savePopover);
        if (ui.popDelete) {
            ui.popDelete.addEventListener("click", function () {
                var ann = state.annotations.find(function (item) { return item.id === state.popId; });
                if (ann) removeAnnotation(ann);
            });
        }
        if (ui.popColors) {
            ui.popColors.addEventListener("click", function (event) {
                var btn = event.target && event.target.closest && event.target.closest("[data-color]");
                if (btn) setPopColor(btn.getAttribute("data-color"));
            });
        }
        if (ui.popNote) {
            ui.popNote.addEventListener("keydown", function (event) {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                    event.preventDefault();
                    savePopover();
                } else if (event.key === "Escape") {
                    event.preventDefault();
                    closePopover();
                }
            });
        }
        // 点右侧栏（不是浮层）时收起贴着正文的气泡，避免选区还在气泡一直挂着。
        if (ui.app) {
            ui.app.addEventListener("pointerdown", function (event) {
                if (ui.pop && ui.pop.contains(event.target)) return;
                state.bubbleSuppressed = true;
                state.suppressUntil = Date.now() + 1800;
                postSelection();
            });
        }
    }

    function registerEditorEvents() {
        if (!plugin.attachEditorEvent) return;

        plugin.attachEditorEvent("onSelectionChanged", function () {
            state.bubbleSuppressed = false;
            refreshSelection();
        });

        plugin.attachEditorEvent("onContextMenuShow", function (options) {
            if (!options || options.type !== "Selection") return;
            try {
                plugin.executeMethod("AddContextMenuItem", [{
                    guid: GUID,
                    items: [{
                        id: "syfe-add-annotation",
                        text: "用思源标注"
                    }]
                }]);
            } catch (e) { /* ignore */ }
        });

        if (plugin.attachContextMenuClickEvent) {
            plugin.attachContextMenuClickEvent("syfe-add-annotation", function () {
                if (state.readOnly) {
                    toast("只读文档不能新增标注", true);
                    return;
                }
                createFromSelection({quote: state.selectedText, color: state.color});
            });
        }
    }

    function init() {
        if (state.initialized) return;
        state.initialized = true;
        bindUi();
        var options = ownOptions();
        state.readOnly = options.readOnly === true;
        if (state.readOnly && ui.app) ui.app.classList.add("is-readonly");
        renderReadOnly();
        registerEditorEvents();
        connectTop();
        refreshSelection();
        loadAnnotations(true);
        // onSelectionChanged 在部分 ONLYOFFICE 构建里只对真实鼠标选区触发，
        // 用低频轮询兜底，保证键盘选择、程序化选择、滚动和缩放后气泡都能跟上。
        setInterval(function () {
            if (state.refreshing || state.busy) return;
            // 正在浮层里写批注时不打扰编辑器焦点，也不重算选区。
            if (ui.pop && !ui.pop.hidden) return;
            refreshSelection();
        }, 650);
    }

    plugin.init = init;

    // 面板被重新打开时 init 可能不会再次触发，DOM 就绪后兜底一次。
    if (document.readyState === "loading") {
        document.addEventListener("DOMContentLoaded", function () {
            setTimeout(function () {
                if (!state.initialized) init();
            }, 300);
        });
    } else {
        setTimeout(function () {
            if (!state.initialized) init();
        }, 300);
    }
})();
