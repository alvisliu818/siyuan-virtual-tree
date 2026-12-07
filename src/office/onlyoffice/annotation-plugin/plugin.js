/*
 * 思源标注 · ONLYOFFICE 右侧标注栏
 *
 * 这个脚本运行在 ONLYOFFICE 的插件 iframe 里，不是思源主窗口。
 * 它只通过 Asc.plugin 插件 API 与文档交互：
 * - onSelectionChanged + GetSelectedText 读取当前选区；
 * - AddComment / GetAllComments / MoveToComment / RemoveComments 管理原生批注，
 *   这样标注锚点、显示和 docx 保存都由 ONLYOFFICE 负责；
 * - 面板负责浏览器式标注体验：选中文字、写想法、列表、定位、删除。
 */
(function () {
    "use strict";

    var plugin = window.Asc && window.Asc.plugin;
    if (!plugin) return;

    var GUID = plugin.guid || "asc.{6F1D7A64-6C1E-4E2B-9A7D-3C8B5E0F2A11}";
    var state = {
        initialized: false,
        readOnly: false,
        comments: [],
        selectedText: "",
        activeId: "",
        busy: false,
        toastTimer: 0
    };

    var ui = {};

    function $(id) {
        return document.getElementById(id);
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

    function pick(obj, names) {
        if (!obj) return "";
        for (var i = 0; i < names.length; i++) {
            var v = obj[names[i]];
            if (v !== undefined && v !== null && v !== "") return v;
        }
        return "";
    }

    function normalizeComment(raw) {
        var id = String(pick(raw, ["Id", "id", "CommentId", "commentId"]) || "");
        // Document API 返回 {Id, Data:{Text, QuoteText, UserName, Time, Replies}}；
        // 兼容部分版本把字段平铺在顶层。
        var data = (raw && (raw.Data || raw.data)) || raw || {};
        var text = String(pick(data, ["Text", "text", "CommentText", "commentText"]) || "");
        var quote = String(pick(data, ["QuoteText", "quoteText", "Quote", "quote"]) || "");
        var author = String(pick(data, ["UserName", "userName", "AuthorName", "authorName", "UserId", "userId"]) || "SiYuan");
        var time = pick(data, ["Time", "time", "TimeUTC", "timeUTC", "Date", "date"]);
        var replies = pick(data, ["Replies", "replies", "RepliesCount", "repliesCount"]);
        return {
            id: id,
            text: text,
            quote: quote,
            author: author,
            time: time,
            replies: Array.isArray(replies) ? replies.length : (Number(replies) || 0)
        };
    }

    function formatTime(value) {
        if (!value) return "";
        var date;
        if (typeof value === "number" || /^\d+$/.test(String(value))) {
            var numeric = Number(value);
            // ONLYOFFICE 的部分版本返回“服务器本地墙钟时间”的毫秒值，
            // 按 UTC 解析会整体偏移到未来；若明显超前，则按本地时区回正。
            if (numeric > Date.now() + 60 * 60 * 1000) {
                var offset = new Date(numeric).getTimezoneOffset() * 60000;
                if (Math.abs((numeric + offset) - Date.now()) < 12 * 60 * 60 * 1000) {
                    numeric += offset;
                }
            }
            date = new Date(numeric < 1e12 ? numeric * 1000 : numeric);
        } else {
            date = new Date(value);
        }
        if (isNaN(date.getTime())) return String(value);
        var now = new Date();
        var sameYear = date.getFullYear() === now.getFullYear();
        var pad = function (n) { return n < 10 ? "0" + n : String(n); };
        return (sameYear ? "" : date.getFullYear() + "/") + (date.getMonth() + 1) + "/" + date.getDate() +
            " " + pad(date.getHours()) + ":" + pad(date.getMinutes());
    }

    function truncate(value, max) {
        var s = String(value || "").replace(/\s+/g, " ").trim();
        if (s.length <= max) return s;
        return s.slice(0, max) + "…";
    }

    function create(tag, className, text) {
        var node = document.createElement(tag);
        if (className) node.className = className;
        if (text !== undefined && text !== null) node.textContent = text;
        return node;
    }

    function setSelectionText(text) {
        state.selectedText = String(text || "");
        if (ui.quote) {
            ui.quote.textContent = state.selectedText ? truncate(state.selectedText, 260) : "";
            ui.quote.hidden = !state.selectedText;
        }
        if (ui.selectionLabel) {
            ui.selectionLabel.textContent = state.selectedText
                ? "已选中 " + state.selectedText.length + " 个字符"
                : "在文档中选中文字";
        }
        syncComposer();
    }

    function syncComposer() {
        if (!ui.add) return;
        var hasText = !!state.selectedText;
        var hasNote = !!(ui.note && ui.note.value.trim());
        ui.add.disabled = state.readOnly || state.busy || !hasText || !hasNote;
        if (state.readOnly) {
            setHint("当前文档只读，可查看标注");
        } else if (state.busy) {
            setHint("正在写入…");
        } else if (!hasText) {
            setHint("选中文字后添加标注");
        } else if (!hasNote) {
            setHint("写一句标注，再点添加");
        } else {
            setHint("Ctrl/⌘ + Enter 保存");
        }
    }

    function renderReadOnly() {
        if (!state.readOnly || !ui.compose) return;
        var notice = create("div", "ann-readonly", "只读文档：可以查看和定位标注，不能新增。");
        ui.compose.parentNode.insertBefore(notice, ui.compose);
    }

    function renderCount() {
        var count = state.comments.length;
        if (ui.count) {
            ui.count.textContent = String(count);
            ui.count.hidden = count === 0;
        }
        if (ui.total) ui.total.textContent = count + " 条";
        if (ui.empty) ui.empty.hidden = count > 0;
    }

    function renderList() {
        if (!ui.list) return;
        ui.list.textContent = "";
        state.comments.forEach(function (comment) {
            var card = create("div", "ann-card");
            card.setAttribute("role", "button");
            card.setAttribute("tabindex", "0");
            if (comment.id && comment.id === state.activeId) card.classList.add("is-active");
            card.dataset.id = comment.id;

            var quote = create("div", "ann-card-quote",
                truncate(comment.quote || "（无引用文字）", 120));
            card.appendChild(quote);

            var body = create("div", "ann-card-text" + (comment.text ? "" : " is-empty"),
                comment.text || "（未填写标注内容）");
            card.appendChild(body);

            var meta = create("div", "ann-card-meta");
            var author = create("span", "ann-card-author", comment.author || "SiYuan");
            meta.appendChild(author);

            var tail = create("span", "ann-card-tail");
            if (comment.replies > 0) tail.appendChild(create("span", "", "回复 " + comment.replies + " · "));
            tail.appendChild(create("span", "", formatTime(comment.time)));
            meta.appendChild(tail);
            card.appendChild(meta);

            var del = create("button", "ann-card-del");
            del.type = "button";
            del.title = "删除这条标注";
            del.setAttribute("aria-label", "删除这条标注");
            del.innerHTML = '<svg viewBox="0 0 24 24" width="13" height="13"><path d="M6 7h12M9 7V5h6v2m-8 0 1 12h8l1-12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>';
            del.addEventListener("click", function (event) {
                event.stopPropagation();
                removeComment(comment);
            });
            card.appendChild(del);

            card.addEventListener("click", function () {
                jumpToComment(comment);
            });
            card.addEventListener("keydown", function (event) {
                if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    jumpToComment(comment);
                }
            });

            ui.list.appendChild(card);
        });
        renderCount();
    }

    var saveTimer = 0;
    var saveInFlight = false;
    var savePending = false;

    function requestDocumentSave() {
        if (state.readOnly) return;
        var saveUrl = document.body && document.body.getAttribute("data-save-url");
        if (!saveUrl) return;
        clearTimeout(saveTimer);
        saveTimer = setTimeout(function () {
            if (saveInFlight) {
                savePending = true;
                return;
            }
            saveInFlight = true;
            // 批注不会触发 Document Server 的 forcesave（error 4），
            // 先取一份包含批注的完整 docx，再交给本机保存端点写回。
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
                toast("标注已自动保存");
            }).catch(function (e) {
                setHint("标注已写入，但自动保存失败；请点“保存”重试", true);
                toast(String(e && e.message || e), true);
            }).then(function () {
                saveInFlight = false;
                if (savePending) {
                    savePending = false;
                    requestDocumentSave();
                }
            });
        }, 500);
    }

    function refreshComments(silent) {
        return call("GetAllComments").then(function (result) {
            var list = result;
            if (result && !Array.isArray(result) && Array.isArray(result.comments)) list = result.comments;
            if (!Array.isArray(list)) list = [];
            state.comments = list.map(normalizeComment).filter(function (item) {
                return !!item.id;
            });
            // 新的排在前面，符合浏览器标注侧栏的阅读习惯
            state.comments.reverse();
            renderList();
            if (!silent) setHint(state.comments.length ? "已刷新" : "还没有标注");
        }).catch(function (e) {
            if (!silent) {
                setHint("读取标注失败", true);
                toast(String(e && e.message || e), true);
            }
        });
    }

    function refreshSelection() {
        return call("GetSelectedText").then(function (text) {
            setSelectionText(text || "");
        }).catch(function () {
            setSelectionText("");
        });
    }

    function jumpToComment(comment) {
        if (!comment || !comment.id) return;
        state.activeId = comment.id;
        renderList();
        try {
            // MoveToComment 没有返回值，不包 Promise，避免部分版本不回调造成假超时。
            plugin.executeMethod("MoveToComment", [comment.id]);
            plugin.executeMethod("ShowComment", [comment.id]);
        } catch (e) {
            toast(String(e && e.message || e), true);
        }
    }

    function removeComment(comment) {
        if (!comment || !comment.id) return;
        if (!window.confirm("删除这条标注？删除后仍可用 Ctrl+Z 撤销。")) return;
        try {
            plugin.executeMethod("RemoveComments", [[comment.id]]);
            if (state.activeId === comment.id) state.activeId = "";
            toast("已删除标注");
            requestDocumentSave();
            setTimeout(function () { refreshComments(true); }, 220);
        } catch (e) {
            toast(String(e && e.message || e), true);
        }
    }

    function addComment() {
        if (state.readOnly || state.busy) return;
        var note = ui.note ? ui.note.value.trim() : "";
        if (!state.selectedText) {
            setHint("请先在文档中选中文字", true);
            refreshSelection();
            return;
        }
        if (!note) {
            setHint("先写一句标注", true);
            if (ui.note) ui.note.focus();
            return;
        }
        state.busy = true;
        syncComposer();
        call("AddComment", [{
            Text: note,
            UserName: "SiYuan"
        }]).then(function (result) {
            state.busy = false;
            if (result === null || result === false) {
                syncComposer();
                setHint("添加失败：请确认文档允许批注，并已选中文字", true);
                return;
            }
            if (ui.note) ui.note.value = "";
            syncComposer();
            toast("已添加标注");
            requestDocumentSave();
            // 原生批注写入和 GetAllComments 更新之间可能有极短延迟
            setTimeout(function () { refreshComments(true); }, 120);
        }).catch(function (e) {
            state.busy = false;
            syncComposer();
            setHint("添加失败：" + String(e && e.message || e), true);
            toast(String(e && e.message || e), true);
        });
    }

    function bindUi() {
        ui.app = $("app");
        ui.count = $("count");
        ui.total = $("total");
        ui.list = $("list");
        ui.empty = $("empty");
        ui.quote = $("quote");
        ui.selectionLabel = $("selectionLabel");
        ui.note = $("note");
        ui.add = $("add");
        ui.hint = $("hint");
        ui.toast = $("toast");
        ui.refresh = $("refresh");
        ui.compose = $("compose");

        if (ui.add) ui.add.addEventListener("click", addComment);
        if (ui.refresh) {
            ui.refresh.addEventListener("click", function () {
                refreshComments(false);
                refreshSelection();
            });
        }
        if (ui.note) {
            ui.note.addEventListener("input", syncComposer);
            ui.note.addEventListener("keydown", function (event) {
                if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
                    event.preventDefault();
                    addComment();
                }
            });
        }
    }

    function registerEditorEvents() {
        if (!plugin.attachEditorEvent) return;

        plugin.attachEditorEvent("onSelectionChanged", function () {
            refreshSelection();
        });

        plugin.attachEditorEvent("onAddComment", function () {
            refreshComments(true);
        });

        plugin.attachEditorEvent("onChangeCommentData", function () {
            refreshComments(true);
        });

        plugin.attachEditorEvent("onRemoveComment", function () {
            refreshComments(true);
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
                if (ui.note) {
                    ui.note.focus();
                    setHint("写一句标注，再点添加");
                }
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
        syncComposer();
        registerEditorEvents();
        refreshSelection();
        refreshComments(true);
        // onSelectionChanged 在部分 ONLYOFFICE 构建里只对真实鼠标选区触发，
        // 用低频轮询兜底，保证键盘选择、程序化选择后面板也能跟上。
        setInterval(function () {
            if (state.busy) return;
            var current = state.selectedText;
            call("GetSelectedText").then(function (text) {
                if (String(text || "") !== current) setSelectionText(text || "");
            }).catch(function () { /* ignore */ });
        }, 1200);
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

