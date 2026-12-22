// 搜索提示对话框（Hearth Search tips 按功能并入起始页顶部搜索行）。
// 集中说明顶部搜索栏支持的过滤语法与即时答案示例。
import {Dialog} from "siyuan";

interface TipRow {
    syntax: string;
    desc: string;
    example: string;
}

const FILTER_TIPS: TipRow[] = [
    {syntax: "文件名 / 路径", desc: "直接输入关键词模糊匹配文件名与路径；Quick switcher 模式支持下方 Omnisearch 语法。↑↓ 选择，回车打开。", example: "daily 2026"},
    {syntax: "\"短语\" / '短语'", desc: "用双引号或单引号包住多个词，文件名、路径或别名必须连续包含该短语（Quick switcher）。", example: "\"project plan\""},
    {syntax: "排除 -词 / -\"短语\"", desc: "在词或短语前加 -，排除名称、路径或别名包含它的文件（Quick switcher）。", example: "report -draft -\"old copy\""},
    {syntax: "ext: / .扩展名", desc: "按扩展名过滤，可逗号分隔多个；直接写 .md / .jpg 等价于 ext:md / ext:jpg（Quick switcher）。", example: "ext:md,jpg path:notes"},
    {syntax: "path: / -path:", desc: "按文件夹或路径片段过滤，可与 -path: 组合排除目录（Quick switcher）。", example: "path:2026 -path:archive"},
    {syntax: "#标签", desc: "输入 # 开头按标签筛选，回车打开思源原生标签页。", example: "#project"},
    {syntax: "属性:值", desc: "按文档属性名与值筛选；只写属性名可列出所有含该属性的文档。", example: "status:done"},
    {syntax: ">命令", desc: "输入 > 开头搜索并执行插件与思源命令。", example: ">刷新"},
    {syntax: "网页搜索", desc: "普通查询可在列表末尾回车用当前网页搜索引擎搜索；也可点顶部搜索引擎下拉或箭头临时切换。", example: "siyuan plugin"},
];

const INSTANT_TIPS: TipRow[] = [
    {syntax: "数学表达式", desc: "加减乘除、括号、幂、开方、三角函数、对数、四舍五入等。", example: "(12+8)*3/4"},
    {syntax: "单位换算", desc: "长度、重量、温度、面积、体积、速度、数据、时间等常见单位。", example: "10 km to mi"},
    {syntax: "进制换算", desc: "二 / 八 / 十 / 十六进制互转，支持 0x 前缀与中英文写法。", example: "FF hex to decimal"},
    {syntax: "汇率换算", desc: "常见货币互转，使用免费汇率接口并缓存结果。", example: "100 usd to cny"},
    {syntax: "日期 / 天数差", desc: "计算某天距今还有多少天、星期几，或两个日期相差的天数。", example: "days until 2026-12-31"},
    {syntax: "世界时间 / 掷骰", desc: "查询城市当前时间；掷骰子、抛硬币、随机数。", example: "time in Tokyo / roll 2d6"},
];

function renderTipRows(rows: TipRow[]): string {
    return rows.map(row => `<div class="syfe-search-tips__row">
        <div class="syfe-search-tips__head"><code>${row.syntax}</code><span>${row.desc}</span></div>
        <div class="syfe-search-tips__example">示例：<code>${row.example}</code></div>
    </div>`).join("");
}

export function openSearchTipsDialog(): void {
    const dlg = new Dialog({
        title: "搜索提示",
        width: "600px",
        content: `<div class="b3-dialog__content syfe-search-tips">
            <div class="syfe-search-tips__lead">顶部搜索栏支持下面的语法、筛选与即时答案。输入后会按类型给出建议，↑↓ 选择、回车执行。</div>
            <div class="syfe-search-tips__section">搜索语法</div>
            ${renderTipRows(FILTER_TIPS)}
            <div class="syfe-search-tips__section">即时答案</div>
            ${renderTipRows(INSTANT_TIPS)}
            <div class="syfe-search-tips__actions">
                <button type="button" class="b3-button b3-button--text" data-search-tips-close>知道了</button>
            </div>
        </div>`,
    });
    dlg.element.querySelector("[data-search-tips-close]")?.addEventListener("click", () => dlg.destroy());
}