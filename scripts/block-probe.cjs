// 端到端验证块协议:直接打 write-begin / write-block / write-finish
const fs = require("fs");
const crypto = require("crypto");

const TOKEN = "lstc797775ac8764fb09598ca33";
const BASE = "http://127.0.0.1:39199";
const ROOT = "agent:d-phone-1e26ce3f:phone-260817";
const REL = "00/_block_test.bin";
const BLOCK = 1024 * 1024;

const size = Number(process.argv[2] || (2 * 1024 * 1024 + 12345));
const data = crypto.randomBytes(size);
const sha = b => "sha256:" + crypto.createHash("sha256").update(b).digest("hex");

async function post(path, body, timeout = 120000) {
    const r = await fetch(BASE + path, {
        method: "POST",
        headers: {"x-lansync-token": TOKEN, "Content-Type": "application/json"},
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
    });
    const t = await r.text();
    if (!r.ok) throw new Error(`${path} -> ${r.status} ${t}`);
    return JSON.parse(t);
}

(async () => {
    const t0 = Date.now();
    const begin = await post("/api/lan-sync/write-begin", {rootId: ROOT, path: REL, size, mtimeMs: 1734000000000});
    console.log("begin", begin, `${Date.now() - t0}ms`);
    let offset = Number(begin.have) || 0;
    while (offset < size) {
        const chunk = data.subarray(offset, Math.min(offset + BLOCK, size));
        const res = await post("/api/lan-sync/write-block", {
            rootId: ROOT, path: REL, offset, data: chunk.toString("base64"), hash: sha(chunk),
        });
        if (res.resync) { offset = res.size; console.log("resync", offset); continue; }
        offset = res.size;
        process.stdout.write(`\r${Math.round(offset / size * 100)}% ${Date.now() - t0}ms   `);
    }
    const fin = await post("/api/lan-sync/write-finish", {rootId: ROOT, path: REL, size, mtimeMs: 1734000000000});
    console.log("\nfinish", fin, `total ${Date.now() - t0}ms`);
    console.log("expected sha", sha(data));
})().catch(e => { console.error("ERR", e.message); process.exit(1); });
