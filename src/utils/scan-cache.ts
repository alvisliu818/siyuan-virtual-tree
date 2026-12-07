// 扫描缓存的失效计数（零依赖，避免 utils/property-browser 与 api/file 互相 import）。
//
// 属性扫描把 frontmatter 结果缓存 5 分钟；任何写文件 / 删除 / 改名的成功操作
// 都 bump 一次，下一次扫描发现版本号变了就重扫，避免读到旧属性。
let version = 0;

export function bumpScanVersion(): void {
    version++;
}

export function currentScanVersion(): number {
    return version;
}
