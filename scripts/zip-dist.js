/**
 * 将 dist/ 目录打包为 build/package.zip(思源集市上架包)。
 *
 * dist/ 保持"只有插件打包文件"的纯净状态,zip 作为二次产物单独输出到 build/。
 * 用法:node scripts/zip-dist.js
 */
const fs = require("fs");
const path = require("path");
const JSZip = require("jszip");

const ROOT = path.resolve(__dirname, "..");
const DIST_DIR = path.join(ROOT, "dist");
const OUT_DIR = path.join(ROOT, "build");
const OUT_FILE = path.join(OUT_DIR, "package.zip");

// 收集目录下所有文件(相对路径列表)
// 点开头的条目(文件或目录)一律跳过:思源的数据同步忽略点开头内容,它们进了
// package.zip 只会在别的设备上「消失」,并让集市索引检查判失败
// (bazaar#2604: pyright/.ready,来源是 Yarn unplug 的解包标记)。
function walk(dir, base = dir, out = [], skipped = []) {
    for (const entry of fs.readdirSync(dir, {withFileTypes: true})) {
        const full = path.join(dir, entry.name);
        if (entry.name.startsWith(".")) {
            skipped.push(path.relative(base, full).split(path.sep).join("/"));
            continue;
        }
        if (entry.isDirectory()) {
            walk(full, base, out, skipped);
        } else if (entry.isFile()) {
            out.push(path.relative(base, full).split(path.sep).join("/"));
        }
    }
    return out;
}

async function main() {
    if (!fs.existsSync(DIST_DIR)) {
        console.error("[zip-dist] dist/ 不存在,请先运行 yarn build");
        process.exit(1);
    }

    const skipped = [];
    const files = walk(DIST_DIR, DIST_DIR, [], skipped);
    if (files.length === 0) {
        console.error("[zip-dist] dist/ 为空,无内容可打包");
        process.exit(1);
    }
    if (skipped.length > 0) {
        console.warn(`[zip-dist] 已跳过 ${skipped.length} 个点开头条目(思源同步不传输,集市检查会判失败):`);
        for (const rel of skipped) console.warn(`  - ${rel}`);
    }

    // 兜底断言:package.zip 里绝不允许出现点开头条目
    const offenders = files.filter(rel => rel.split("/").some(seg => seg.startsWith(".")));
    if (offenders.length > 0) {
        console.error("[zip-dist] 打包中止,以下条目以点开头:", offenders);
        process.exit(1);
    }

    const zip = new JSZip();
    for (const rel of files) {
        zip.file(rel, fs.readFileSync(path.join(DIST_DIR, rel)));
    }

    fs.mkdirSync(OUT_DIR, {recursive: true});
    const buf = await zip.generateAsync({
        type: "nodebuffer",
        compression: "DEFLATE",
        compressionOptions: {level: 6},
    });
    fs.writeFileSync(OUT_FILE, buf);

    console.log(`[zip-dist] 已打包 ${files.length} 个文件 → ${path.relative(ROOT, OUT_FILE)} (${(buf.length / 1024 / 1024).toFixed(2)} MB)`);
}

main().catch(e => {
    console.error("[zip-dist] 打包失败:", e);
    process.exit(1);
});
