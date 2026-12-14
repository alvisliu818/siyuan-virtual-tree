/**
 * 在思源的渲染进程里触发「正常退出」。
 *
 * 为什么不用 WM_CLOSE: 思源默认把窗口关闭解释成「最小化到托盘」, 主进程不会退出,
 * 退出同步也不会发生。这里通过 Electron 的远程调试端口(CDP)把 closeButtonBehavior
 * 临时改成 0, 再 window.close(), 走的就是思源自己的退出流程: 保存窗口 -> 退出同步
 * -> siyuan-quit -> kernel 执行 sync before exit -> 整个 Electron 进程退出。
 *
 * 用法: node scripts/siyuan-cdp-close.js <debugPort> <kernelPort>
 * 成功时输出一行 JSON: {"ok":true,...}
 */
async function main() {
    const debugPort = String(process.argv[2] || "").trim();
    const kernelPort = String(process.argv[3] || "6806").trim();
    if (!debugPort) {
        throw new Error("没有拿到思源的远程调试端口");
    }

    const response = await fetch(`http://127.0.0.1:${debugPort}/json/list`, {
        signal: AbortSignal.timeout(3000),
    });
    if (!response.ok) {
        throw new Error(`读取思源调试页面失败: HTTP ${response.status}`);
    }
    const pages = await response.json();
    const candidates = (Array.isArray(pages) ? pages : []).filter(
        page => page && page.type === "page" && page.webSocketDebuggerUrl,
    );
    const page = candidates.find(item => {
        const url = String(item.url || "");
        return url.includes(`:${kernelPort}/`) || url.includes(`127.0.0.1:${kernelPort}`);
    }) || candidates.find(item => String(item.url || "").includes("/stage/build/app/"));
    if (!page) {
        throw new Error("没有找到思源主页面,无法触发正常退出");
    }

    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("连接思源调试端口超时")), 5000);
        ws.addEventListener("open", () => {
            clearTimeout(timer);
            resolve();
        }, {once: true});
        ws.addEventListener("error", () => {
            clearTimeout(timer);
            reject(new Error("连接思源调试端口失败"));
        }, {once: true});
    });

    // 先让 Runtime.evaluate 把结果返回, 50ms 后再关窗, 避免 websocket 先断掉。
    const expression = `(() => {
        try {
            const appearance = window.siyuan && window.siyuan.config && window.siyuan.config.appearance;
            if (appearance) appearance.closeButtonBehavior = 0;
            setTimeout(() => window.close(), 50);
            return {ok: true, url: location.href, closeButtonBehavior: appearance ? appearance.closeButtonBehavior : null};
        } catch (error) {
            return {ok: false, error: String(error)};
        }
    })()`;
    const reply = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("等待思源执行退出命令超时")), 5000);
        ws.addEventListener("message", event => {
            let message;
            try {
                message = JSON.parse(event.data);
            } catch {
                return;
            }
            if (message.id !== 1) return;
            clearTimeout(timer);
            resolve(message);
        });
        ws.send(JSON.stringify({
            id: 1,
            method: "Runtime.evaluate",
            params: {
                expression,
                awaitPromise: true,
                returnByValue: true,
            },
        }));
    });
    ws.close();

    const exception = reply?.result?.exceptionDetails;
    if (exception) {
        throw new Error(`思源执行退出命令时报错: ${exception.text || "unknown"}`);
    }
    const value = reply?.result?.result?.value;
    if (!value || value.ok !== true) {
        throw new Error(`思源拒绝退出: ${value?.error || "unknown"}`);
    }
    console.log(JSON.stringify({ok: true, page: page.url, value}));
}

main().catch(error => {
    console.error(JSON.stringify({ok: false, error: String(error?.message || error)}));
    process.exit(1);
});
