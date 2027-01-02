// 更新说明 / What's new（参考 audio-recorder release/releaseNotes.ts）。
// 内嵌最近版本的更新说明；新版本首次启动时只展示上次版本之后的变化，按版本倒序最多 10 个版本。
import pluginMeta from "../../plugin.json";

export interface ReleaseNote {
    version: string;
    title: string;
    body: string;
}

export const MAX_RELEASE_NOTES_VERSIONS = 10;

/** 当前插件版本（优先 manifest，测试环境下回退到 plugin.json 元信息）。 */
export function currentPluginVersion(plugin?: any): string {
    const manifest = plugin?.manifest || plugin?.app?.plugins?.find?.((item: any) => item?.name === (pluginMeta as any)?.name)?.manifest;
    const raw = manifest?.version || (pluginMeta as any)?.version || "";
    return String(raw || "").trim();
}

export function normalizeVersionText(raw: unknown): string {
    return String(raw || "").trim().replace(/^v/i, "");
}

/** 比较语义化版本号：返回 -1 / 0 / 1。非数字段按 0 处理。 */
export function compareReleaseNoteVersions(a: unknown, b: unknown): number {
    const parse = (raw: unknown): number[] => normalizeVersionText(raw)
        .split(/[.-]/)
        .map(part => {
            const match = /^\d+/.exec(part);
            return match ? parseInt(match[0], 10) : 0;
        });
    const left = parse(a);
    const right = parse(b);
    const len = Math.max(left.length, right.length);
    for (let i = 0; i < len; i++) {
        const l = left[i] || 0;
        const r = right[i] || 0;
        if (l > r) return 1;
        if (l < r) return -1;
    }
    return 0;
}

/** 按版本倒序排序并去掉重复版本号。 */
export function sortReleaseNotes(notes: ReleaseNote[]): ReleaseNote[] {
    const seen = new Set<string>();
    const out: ReleaseNote[] = [];
    for (const note of [...notes].sort((a, b) => compareReleaseNoteVersions(b.version, a.version))) {
        const version = normalizeVersionText(note.version);
        if (!version || seen.has(version)) continue;
        seen.add(version);
        out.push({version, title: String(note.title || "").trim(), body: String(note.body || "").trim()});
    }
    return out;
}

/**
 * 计算上次版本之后需要展示的更新说明：版本 > previous 且 <= current，倒序，最多 10 个版本。
 * previous 为空（首次安装/首次升级到本功能）返回空数组。
 */
export function collectReleaseNotesSince(
    previousVersion: unknown,
    currentVersion: unknown,
    notes: ReleaseNote[] = RELEASE_NOTES,
    maxVersions = MAX_RELEASE_NOTES_VERSIONS,
): ReleaseNote[] {
    const prev = normalizeVersionText(previousVersion);
    const cur = normalizeVersionText(currentVersion);
    if (!prev || !cur || compareReleaseNoteVersions(prev, cur) >= 0) return [];
    const limit = Number.isFinite(maxVersions) && maxVersions > 0 ? Math.floor(maxVersions) : MAX_RELEASE_NOTES_VERSIONS;
    return sortReleaseNotes(notes).filter(note =>
        compareReleaseNoteVersions(note.version, prev) > 0 && compareReleaseNoteVersions(note.version, cur) <= 0,
    ).slice(0, limit);
}

/** 命令/设置入口查看全部更新说明（最近 10 个版本）。 */
export function collectAllReleaseNotes(notes: ReleaseNote[] = RELEASE_NOTES, maxVersions = MAX_RELEASE_NOTES_VERSIONS): ReleaseNote[] {
    const limit = Number.isFinite(maxVersions) && maxVersions > 0 ? Math.floor(maxVersions) : MAX_RELEASE_NOTES_VERSIONS;
    return sortReleaseNotes(notes).slice(0, limit);
}

/** 版本升级时是否需要自动弹出：有上次版本且上次版本低于当前版本。 */
export function shouldAnnounceReleaseNotes(previousVersion: unknown, currentVersion: unknown): boolean {
    const prev = normalizeVersionText(previousVersion);
    const cur = normalizeVersionText(currentVersion);
    if (!prev || !cur) return false;
    return compareReleaseNoteVersions(prev, cur) < 0;
}

// ===== 更新后接收页横幅（参考 LocalSend e843158c：what's new 改为接收页横幅，不再额外打断） =====

export interface ReleaseNotesBannerState {
    /** 升级前版本 */
    from: string;
    /** 升级后版本 */
    to: string;
    /** 已关闭提示的版本号 */
    dismissed?: string;
}

export interface ActiveReleaseNotesBanner {
    state: ReleaseNotesBannerState;
    notes: ReleaseNote[];
}

const RELEASE_NOTES_BANNER_STORAGE_KEY = "syfe.releaseNotes.banner.v1";

function normalizeBannerState(raw: unknown): ReleaseNotesBannerState | null {
    try {
        const obj = raw && typeof raw === "object" ? raw as any : (typeof raw === "string" ? JSON.parse(raw) : null);
        if (!obj || typeof obj !== "object") return null;
        const from = normalizeVersionText(obj.from);
        const to = normalizeVersionText(obj.to);
        if (!from || !to) return null;
        const dismissed = normalizeVersionText(obj.dismissed);
        return dismissed ? {from, to, dismissed} : {from, to};
    } catch {
        return null;
    }
}

export function readReleaseNotesBannerState(): ReleaseNotesBannerState | null {
    try {
        return normalizeBannerState(localStorage.getItem(RELEASE_NOTES_BANNER_STORAGE_KEY));
    } catch {
        return null;
    }
}

/** 升级后登记待显示横幅；只有区间内确有更新说明时才登记。 */
export function markReleaseNotesBannerPending(previousVersion: unknown, currentVersion: unknown, notes?: ReleaseNote[]): boolean {
    const from = normalizeVersionText(previousVersion);
    const to = normalizeVersionText(currentVersion);
    if (!from || !to || compareReleaseNoteVersions(from, to) >= 0) return false;
    if (!collectReleaseNotesSince(from, to, notes || RELEASE_NOTES).length) return false;
    try {
        localStorage.setItem(RELEASE_NOTES_BANNER_STORAGE_KEY, JSON.stringify({from, to}));
        return true;
    } catch {
        return false;
    }
}

export function dismissReleaseNotesBanner(version?: unknown): void {
    const state = readReleaseNotesBannerState();
    if (!state) return;
    const dismissed = normalizeVersionText(version) || state.to;
    try {
        localStorage.setItem(RELEASE_NOTES_BANNER_STORAGE_KEY, JSON.stringify({from: state.from, to: state.to, dismissed}));
    } catch { /* 忽略 */ }
}

export function clearReleaseNotesBanner(): void {
    try { localStorage.removeItem(RELEASE_NOTES_BANNER_STORAGE_KEY); } catch { /* 忽略 */ }
}

/** 当前版本待展示的横幅：未关闭且确有更新说明；旧版本残留自动视为不显示。 */
export function activeReleaseNotesBanner(currentVersion: unknown, notes?: ReleaseNote[]): ActiveReleaseNotesBanner | null {
    const state = readReleaseNotesBannerState();
    if (!state) return null;
    const cur = normalizeVersionText(currentVersion);
    if (!cur || state.to !== cur) return null;
    if (state.dismissed === state.to) return null;
    const since = collectReleaseNotesSince(state.from, state.to, notes || RELEASE_NOTES);
    return since.length ? {state, notes: since} : null;
}

// ===== 轻量 Markdown 渲染（更新说明只包含标题/列表/加粗/代码/链接） =====

function escapeHtml(text: string): string {
    return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function renderInlineMarkdown(raw: string): string {
    let text = escapeHtml(raw);
    // 先提取行内代码，避免代码片段里的 `**`（例如忽略规则通配符）被当成加粗标记吞掉。
    const codeSpans: string[] = [];
    text = text.replace(/`([^`]+)`/g, (_match, content) => `\u0001${codeSpans.push(content) - 1}\u0002`);
    text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    text = text.replace(/\u0001(\d+)\u0002/g, (_match, index) => `<code>${codeSpans[Number(index)] ?? ""}</code>`);
    return text;
}

export function renderReleaseNotesHtml(markdown: string): string {
    const lines = String(markdown || "").replace(/\r\n?/g, "\n").split("\n");
    const html: string[] = [];
    let listType: "ul" | "ol" | null = null;
    let paragraph: string[] = [];

    const closeList = () => {
        if (listType) {
            html.push(`</${listType}>`);
            listType = null;
        }
    };
    const flushParagraph = () => {
        if (paragraph.length) {
            html.push(`<p>${paragraph.map(line => renderInlineMarkdown(line)).join("<br>")}</p>`);
            paragraph = [];
        }
    };
    const openList = (type: "ul" | "ol") => {
        flushParagraph();
        if (listType !== type) {
            closeList();
            listType = type;
            html.push(`<${type}>`);
        }
    };

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) {
            flushParagraph();
            closeList();
            continue;
        }
        const heading = /^(#{1,4})\s+(.+)$/.exec(line);
        if (heading) {
            flushParagraph();
            closeList();
            const level = Math.min(4, heading[1].length) + 1;
            html.push(`<h${level}>${renderInlineMarkdown(heading[2].trim())}</h${level}>`);
            continue;
        }
        if (/^[-*+]\s+/.test(line)) {
            openList("ul");
            html.push(`<li>${renderInlineMarkdown(line.replace(/^[-*+]\s+/, ""))}</li>`);
            continue;
        }
        const ordered = /^\d+[.)]\s+(.+)$/.exec(line);
        if (ordered) {
            openList("ol");
            html.push(`<li>${renderInlineMarkdown(ordered[1])}</li>`);
            continue;
        }
        flushParagraph();
        closeList();
        paragraph.push(line);
    }
    flushParagraph();
    closeList();
    return html.join("\n");
}

export function formatReleaseNotesPlainText(notes: ReleaseNote[]): string {
    if (!notes.length) return "暂无更新说明";
    return notes.map(note => {
        const title = note.title ? ` ${note.title}` : "";
        return `## v${note.version}${title}\n${note.body}`;
    }).join("\n\n");
}

/** 内嵌更新说明（按版本倒序；当前版本在最上面）。 */
export const RELEASE_NOTES: ReleaseNote[] = [
    {
        version: "0.6.1164",
        title: "系统错误缓冲共享运行时",
        body: [
            "自审问题：系统错误缓冲 systemErrors（服务监听/设备发现/同步失败等运行期错误与连续合并计数）仍是 bundle 私有数组；插件热更新或一键局域网更新后新 bundle 从空缓冲开始，诊断与支持包错误列表清空，旧 bundle 异步监听/同步失败回调仍写入旧缓冲，导致两套错误记录且丢失热度与合并次数",
            "实现：在 src/api/lan-sync-stats.ts 将系统错误缓冲提升到共享运行时 __syfeLanSystemErrorsSharedRuntime.errors，新增 LanSystemErrorsSharedPhase、LanSystemErrorsSharedPlan、lanSystemErrorsSharedPlan 与 lanSystemErrorsShared1164ForTest；记录连续相同错误按合并阶段门控，记录新错误按追加与超限淘汰最早记录阶段门控，读取错误列表与数量按读取阶段门控，手动清空与测试重置按清空阶段门控，测试恢复按清空后回填阶段门控",
            "行为：热更新后新旧 bundle 共享同一份错误缓冲，已收集的监听/发现/同步错误及连续合并计数继续展示，超限仍淘汰最早记录；仅在门控放行后写入事件日志，无效共享或未知阶段拒绝全部动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanSystemErrorsShared1164ForTest 与对应 Hook（8 项：已有共享复用/缺失拒绝、无共享创建/已有拒绝重复创建、连续相同错误仅合并末条、新错误仅追加并超限淘汰、读取列表与数量只读、手动清空与测试重置仅清空、测试恢复仅回填、无效共享与未知阶段全部拒绝），并保留既有系统错误相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1163",
        title: "传输统计与会话起点共享运行时",
        body: [
            "自审问题：传输统计（会话起点 startedAt、累计上下行字节、峰值速率、请求/失败计数与速率滑窗桶）仍是 bundle 私有状态；插件热更新或一键局域网更新后监控摘要与诊断面板流量突然归零、运行时长从零重算，旧 bundle 尚未完成的异步 HTTP 回调仍写入旧统计，导致双端流量与请求计数漂移",
            "实现：在 src/api/lan-sync-stats.ts 将传输统计与会话起点提升到共享运行时 __syfeLanTransferStatsSharedRuntime（含 upBuckets/downBuckets），新增 LanTransferStatsSharedPhase、LanTransferStatsSharedPlan、lanTransferStatsSharedPlan 与 lanTransferStatsShared1163ForTest；累计字节与速率桶记录按上行/下行阶段门控并同步更新活动时间与峰值，请求计数按成功/失败阶段门控、失败阶段额外累计错误，重置按清零计数与清空速率桶门控，统计快照读取按读取阶段门控；运行态快照继续沿用共享会话起点计算运行时长",
            "行为：热更新后新旧 bundle 共享同一份传输统计与速率桶，流量摘要、峰值、请求失败计数与运行时长连续不归零，异步回调写入同一统计；无效共享或未知阶段拒绝全部动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTransferStatsShared1163ForTest 与对应 Hook（8 项：已有共享复用/缺失拒绝、无共享创建/已有拒绝重复创建、上行与下行仅写对应方向字节速率桶并更新峰值、成功请求仅计数更新时间、失败请求计数并累计失败、重置仅清零计数清空速率桶、快照读取只读、无效共享与未知阶段全部拒绝），并保留既有流量统计与会话运行时长相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1162",
        title: "服务监听状态与最近连接尝试共享运行时",
        body: [
            "自审问题：服务监听状态（starting/running、配置与绑定地址端口、启动时间、最近错误与时间）以及最近连接尝试表 dialStatuses 仍是 bundle 私有状态；插件热更新或一键局域网更新后新 bundle 误报服务未运行、诊断面板丢失最近监听错误与直连/代理尝试记录，旧 bundle 异步监听回调仍写入旧状态，导致双端状态不一致",
            "实现：在 src/api/lan-sync-stats.ts 将服务监听状态与最近连接尝试表提升到共享运行时 __syfeLanServiceStatusSharedRuntime（含 dialStatuses Map），新增 LanServiceStatusSharedPhase、LanServiceStatusSharedPlan、lanServiceStatusSharedPlan 与 lanServiceStatusShared1162ForTest；启动中/监听成功按服务状态写入与清理旧错误门控，停止仅写服务状态，启动失败写服务状态与最近错误，运行期错误只写最近错误，测试恢复写完整状态与错误、测试重置写服务状态并清空错误；连接尝试写入/读取/清空各自按对应阶段门控",
            "行为：热更新后新旧 bundle 共享同一份服务监听状态与最近连接尝试表，诊断与停靠面板继续显示真实运行态、监听错误与最近直连/代理结果；无效共享或未知阶段拒绝全部动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanServiceStatusShared1162ForTest 与对应 Hook（8 项：已有共享复用/缺失拒绝、无共享创建/已有拒绝重复创建、启动与监听写状态清错误、停止仅写状态、失败写状态与错误/运行期错误只写错误、恢复与重置、连接尝试写入读取清空互不越权、无效共享与未知阶段全部拒绝），并保留既有服务状态与连接尝试相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1161",
        title: "设备发现记录表共享运行时",
        body: [
            "自审问题：设备发现记录表 discoveryRecords（每设备通道、HTTPS 验证状态、首次发现时间与诊断日志）仍是 bundle 私有 Map；插件热更新或一键局域网更新后新 bundle 从空表开始，已发现设备通道与验证/日志记录丢失，旧 bundle 异步探测回调仍写入旧表，新 bundle 读取诊断记录/通道状态出现空白或两套记录表漂移",
            "实现：在 src/api/lan-sync-discovery.ts 将发现记录表提升到共享运行时 __syfeLanDiscoveryRecordsSharedRuntime.records，新增 LanDiscoveryRecordsSharedPhase、LanDiscoveryRecordsSharedPlan、lanDiscoveryRecordsSharedPlan 与 lanDiscoveryRecordsShared1161ForTest；findDiscoveryRecord 查询按读取阶段门控，ensureDiscoveryRecord 登记新设备按写入阶段门控、超过容量上限淘汰最早设备按淘汰阶段门控，listLanDiscoveryRecords 读取、clearLanDeviceDiscoveryLogs 全量清空与 resetLanDiscoveryStoreForTest 测试清空均按对应阶段门控",
            "行为：热更新后新旧 bundle 共享同一份设备发现记录表，已确认通道、HTTPS 验证状态与诊断日志继续沿用，登记/淘汰/读取/清空只修改各自允许的字段操作；无效共享或未知阶段拒绝全部动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanDiscoveryRecordsShared1161ForTest 与对应 Hook（8 项：已有共享复用/缺失拒绝、无共享创建/已有拒绝重复创建、登记仅写入、超限仅淘汰最早记录、查询读取仅读取、手动与测试清空仅清空、无效共享全部拒绝、未知阶段拒绝），并保留既有 0846/1150 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1160",
        title: "互传 HTTPS 旁路监听端点状态共享运行时",
        body: [
            "自审问题：互传 HTTPS 旁路监听端口与错误状态 lsHttpsPort/lsHttpsError 仍是 bundle 私有变量，而 HTTPS 监听实例由共享运行时跨 bundle 托管；插件热更新或一键局域网更新后新 bundle 从端口 0 与空错误开始，getLocalSendHttpsEndpoint 误报未监听，互传组播公告退回 HTTP、发现调试状态误报 HTTPS 未启用、临时互传与服务端读写端点及错误丢失，旧 bundle 证书身份生成错误也无法被新 bundle 读到",
            "实现：在 src/api/lan-sync-discovery.ts 将互传 HTTPS 端点状态提升到共享运行时 __syfeLanLocalSendHttpsEndpointSharedRuntime（port/error），新增 LanLocalSendHttpsEndpointSharedPhase、LanLocalSendHttpsEndpointSharedPlan、lanLocalSendHttpsEndpointSharedPlan 与 lanLocalSendHttpsEndpointShared1160ForTest；setLocalSendHttpsEndpoint 按监听成功、监听停止/失败、清空三阶段门控写入，证书身份生成失败按仅覆盖错误阶段写入，getLocalSendHttpsEndpoint 按读取阶段读取，同步/异步互传公告构建与发现调试状态改为读取共享端点",
            "行为：热更新后新旧 bundle 共享同一份 HTTPS 端点端口与错误状态，新 bundle 能继续公告 HTTPS 端口并读取错误；监听成功、停止失败、清空与身份错误各自只修改对应字段，无效共享或未知阶段拒绝全部动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLocalSendHttpsEndpointShared1160ForTest 与对应 Hook（8 项：已有共享复用/缺失拒绝、无共享创建/已有拒绝重复创建、监听成功写入端口与错误、停止失败写入端口 0 与错误、清空写入端口 0 并清空错误、身份错误仅覆盖错误、读取仅读取、无效共享与未知阶段全部拒绝），并保留既有 0824/0825/1105 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1159",
        title: "设备发现同协议对端表共享运行时",
        body: [
            "自审问题：设备发现同协议对端表 peers 仍是 bundle 私有 Map，而互传对端表已纳入共享发现生命周期运行时；插件热更新或一键局域网更新后新 bundle 从空表开始，已发现同协议设备暂时消失、listLanPeers/诊断缓存与同网段通道查询缺项，旧 bundle 公告回调写入私有表而新 bundle 读取新表，存在两套对端表漂移",
            "实现：在 src/api/lan-sync-discovery.ts 把同协议设备发现在线对端表 peers 并入现有共享运行时 __syfeLanDiscoveryLifecycleSharedRuntime.peers，新增 LanDiscoveryPeersSharedPhase、LanDiscoveryPeersSharedPlan、lanDiscoveryPeersSharedPlan 与 lanDiscoveryPeersShared1159ForTest；复用旧版共享运行时缺少 peers 字段时就地补齐，新建运行时一并创建；收到同协议公告写入/刷新对端与转发代理对端、超时清理、启动/停止/手动清空及列出设备均按计划门控",
            "行为：热更新后新旧 bundle 共享同一份同协议发现在线表，公告写入、过期清理与清空同时作用于共享表，旧版本共享运行时无需重建即可补齐 peers 字段；未知阶段或无效共享拒绝全部动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanDiscoveryPeersShared1159ForTest 与对应 Hook（8 项：已有共享复用并确保对端表/缺失拒绝、无共享创建/已有拒绝重复创建、公告写入仅刷新、过期清理仅删过期项、列出仅读取、启动/停止/手动清空仅清空、无效共享全部拒绝、未知阶段拒绝），并保留既有 0846/1150 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1158",
        title: "设备隧道客户端套接字与重连定时器句柄共享门控",
        body: [
            "自审问题：设备隧道客户端除共享连接状态 __syfeLanAgentConn 外，仍保留 bundle 私有套接字与重连定时器镜像；插件热更新或一键局域网更新后新旧 bundle 各持一份镜像，旧 bundle 的延迟清理可能清到私有镜像而不影响新共享句柄，自动切网/停止只清理私有镜像时可能漏清共享句柄，重连定时器回调与布置判断存在两套状态漂移风险",
            "实现：在 src/api/lan-sync-agent.ts 移除 bundle 私有套接字与重连定时器镜像，新增 LanAgentConnHandleSharedPhase、LanAgentConnHandleSharedPlan、lanAgentConnHandleSharedPlan 与 lanAgentConnHandleShared1158ForTest；WebSocket 赋值、当前/旧连接清理、重连定时器布置、当前/旧定时器清理与停止隧道全部改按共享计划直接读写 __syfeLanAgentConn.ws / reconnectTimer；主动进度刷新与注册刷新直接读取共享连接，重连回调仅在仍为当前句柄时清空并继续、旧回调直接忽略",
            "行为：热更新后新旧 bundle 只共享同一份 WebSocket 与重连定时器句柄，不再存在私有镜像漂移；仅当前连接允许登记与清理、旧连接/旧定时器关闭不影响新句柄，重连定时器已有在途时不重复布置，停止隧道统一清空共享连接与定时器；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAgentConnHandleShared1158ForTest 与对应 Hook（8 项：有效共享登记/无效拒绝、当前连接清理/无效拒绝、旧连接清理忽略、重连定时器空闲布置/忙碌忽略、当前重连清理/无效拒绝、旧重连清理忽略、停止同时清空句柄、未知阶段与无效共享全部拒绝），并保留既有 1045/1099/1106/1152 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1157",
        title: "临时互传活跃产物、清理任务与预占计数共享运行时",
        body: [
            "自审问题：正在写入的临时产物路径引用计数表、第三方互传 v2 单会话槽预占计数、后台临时目录清理任务集合与临时互传序号都是单 bundle 私有状态；插件热更新或一键局域网更新后新 bundle 的过期清理看不到旧 bundle 正在写入的临时文件可能误删在途传输产物，旧 bundle 的 v2 预占计数也不可见导致新请求并发通过单槽检查，旧 bundle 的后台清理任务无法被新 bundle 等待、序号重置可能生成重复临时 id",
            "实现：在 src/api/lan-sync-temp.ts 新增 LanTempCleanupSharedPhase、LanTempCleanupSharedPlan、lanTempCleanupSharedPlan、lanTempCleanupShared1157ForTest 与共享运行时 __syfeLanTempCleanupSharedRuntime；把活跃临时产物路径引用计数表、v2 预占计数、后台临时目录清理任务集合与互传序号提升到全局运行时；活跃产物登记/释放按共享计划增减引用计数、查询按计划读取共享表、释放归零移除并向下取整；v2 会话忙碌检查读取共享预占计数，空闲按计划递增预占、释放按计划递减取整；后台清理任务登记/完成按计划增删共享集合；临时互传序号通过 nextLanTempSeq 按共享计划递增返回",
            "行为：热更新后新旧 bundle 共用同一份活跃产物引用计数、v2 预占计数、清理任务集合与序号，新 bundle 的过期清理会跳旧 bundle 正在写入的临时文件，新请求不会绕过旧 bundle 的 v2 单槽预占，等待清理可覆盖旧 bundle 后台任务且临时 id 不重复；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTempCleanupShared1157ForTest 与对应 Hook（8 项：有效共享运行时复用/缺失拒绝、无共享创建槽位/已有拒绝重复创建、活跃产物登记递增与查询、释放递减与无效共享拒绝、v2 空闲预占/忙碌拒绝/释放取整、清理任务登记与归属移除、序号共享递增、未知阶段与无效共享全部拒绝），并保留既有 0730/0751/1108 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1156",
        title: "设备发现与互传监听套接字及广播定时器共享运行时",
        body: [
            "自审问题：设备发现 IPv4 UDP 套接字、IPv6 组播套接字、互传 IPv4/IPv6 组播监听套接字与周期广播定时器都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 看不到旧 bundle 的监听句柄与广播定时器，可能重复绑定端口/组播组、旧监听无法被停止关闭，旧定时器继续在旧 bundle 中运行泄漏",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanDiscoverySocketsSharedPhase、LanDiscoverySocketsSharedPlan、lanDiscoverySocketsSharedPlan、lanDiscoverySocketsShared1156ForTest 与共享运行时 __syfeLanDiscoverySocketsSharedRuntime；把发现 IPv4 套接字、IPv6 组播套接字、互传 IPv4/IPv6 监听套接字与广播定时器提升到全局运行时；发现绑定 onSocket/onBound 按共享计划登记套接字、onError/catch 仅当前句柄按计划清空、停止发现清除共享广播定时器并关闭清空共享套接字；互传监听赋值按计划登记、监听关闭/启动异常仅当前句柄按计划清空、停止互传按计划同时关闭清空两个互传套接字；状态查询、广播发送、立即公告与刷新重播统一读取共享运行时",
            "行为：热更新后新旧 bundle 共用同一份发现/互传监听句柄与广播定时器，新 bundle 能识别旧监听仍在运行并复用、停止时能关闭旧监听与旧定时器，旧句柄延迟关闭或旧代回调不会清掉新句柄；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanDiscoverySocketsShared1156ForTest 与对应 Hook（8 项：有效共享运行时复用/缺失拒绝、无共享创建槽位/已有拒绝重复创建、发现 IPv4 套接字赋值/当前关闭/旧关闭忽略、发现 IPv6 组播套接字赋值/当前关闭、互传 IPv4 套接字赋值/当前关闭/旧关闭忽略、互传 IPv6 套接字赋值/当前关闭/旧关闭忽略、广播定时器布置/清理、停止互传同时清空两套接字并拒绝未知阶段与无效共享），并保留既有 1092/1093/1144 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1155",
        title: "局域网服务端监听实例、端点与根版本共享运行时",
        body: [
            "自审问题：局域网服务端主监听 server、IPv6 附加监听 serverV6、监听端口/监听地址、访问令牌与临时令牌、服务端实例 id 以及共享根版本表 rootRevisions 都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 看到服务未运行、端口为 0、令牌为空、根版本表为空，可能重复启动监听或让已运行旧服务的请求鉴权/版本比较失效，旧监听关闭回调也可能清掉新 bundle 登记的实例状态",
            "实现：在 src/api/lan-sync.ts 新增 LanServerRuntimeSharedPhase、LanServerRuntimeSharedPlan、lanServerRuntimeSharedPlan、lanServerRuntimeShared1155ForTest 与共享运行时 __syfeLanServerRuntimeSharedRuntime；把 IPv4/IPv6 监听实例、端口、监听地址、令牌、临时令牌、服务端实例 id 与根版本表提升到全局运行时；监听成功登记共享实例并写入端点，主监听关闭仅在仍是当前共享实例时清空实例并重置端点，已被替换的旧监听关闭忽略；IPv6 附加监听只清理当前共享实例；启动就绪时重置共享实例 id 并清空共享根版本表；停止服务关闭共享主监听与 IPv6 监听、重置端点并清空令牌；服务端健康探测、模拟监听失效、运行判断、端口/监听地址/实例 id/令牌/根版本读写统一使用共享运行时",
            "行为：热更新后新旧 bundle 共用同一份监听实例、端点、令牌、实例 id 与根版本表，新 bundle 能感知旧服务仍在运行并正确回复请求，停止服务能关闭旧监听，旧监听延迟关闭不会误清空新服务状态；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanServerRuntimeShared1155ForTest 与对应 Hook（8 项：有效共享运行时复用/缺失拒绝、无共享创建槽位/已有拒绝重复创建、监听成功登记实例与端点、当前主监听关闭清空实例/旧监听关闭忽略、IPv6 实例登记与仅当前关闭清空/旧关闭忽略、启动就绪重置实例 id 并清空根版本表、停止关闭主监听与 IPv6 监听并清空端点令牌、未知阶段与无效共享拒绝全部动作），并保留既有 825/830/1063/1154 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1154",
        title: "局域网服务端启动任务与生命周期代次共享运行时",
        body: [
            "自审问题：局域网服务端的在途启动 Promise（serverStartPromise）与启动/停止代次（serverLifecycleEpoch）是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 看不到旧 bundle 正在进行的服务端启动，可能并发发起第二次启动重复绑定同一端口，旧启动异步链路也可能继续清理新服务或写入监听状态；新 bundle 停止服务时递增的代次无法让旧 bundle 在途启动失效",
            "实现：在 src/api/lan-sync.ts 新增 LanServerStartSharedPhase、LanServerStartSharedPlan、lanServerStartSharedPlan、lanServerStartShared1154ForTest 与共享运行时 __syfeLanServerStartSharedRuntime；把在途启动 Promise 与启动/停止生命周期代次提升到全局运行时；并发启动已有共享启动任务时直接复用 Promise，空闲启动递增共享代次并登记新任务，任务收尾仅仍是当前共享任务才清空 Promise、旧任务收尾忽略；停止服务递增共享代次并清空共享启动 Promise；主服务启动、HTTPS 旁路启动与旁路重启的异步存活判定统一按共享代次门控，旧代启动在 await 返回后静默退出",
            "行为：热更新后新旧 bundle 共用同一份服务端启动任务与生命周期代次，重复启动被合并为同一 Promise，旧启动在停止/新启动后各 await 返回不再清理新监听或写状态；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanServerStartShared1154ForTest 与对应 Hook（8 项：有效共享运行时复用与缺失拒绝、无共享创建槽位与已有拒绝、空闲启动递增代次并登记任务、共享启动在途时并发启动复用 Promise、当前启动收尾清空共享 Promise 且旧任务忽略、停止递增共享代次并清空共享 Promise、各异步阶段按共享代次存活检查、未知阶段与无效共享拒绝全部动作），并保留既有 1063/1064/1105 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1153",
        title: "设备隧道入站同步活跃态与对端完成态共享运行时",
        body: [
            "自审问题：设备隧道客户端用于侧栏显示「同步中」的入站活跃表 agentIncomingActivity 与用于显示对端最近一次同步完成摘要的 agentRemoteFinal 都是单 bundle 私有 Map；插件热更新或一键局域网更新后新 bundle 看到空的入站活跃表与空完成表，正在同步的任务状态与「同步完成·推送/拉取…」摘要丢失，旧 bundle 延迟到达的连接清理还可能按旧归属清空新 bundle 正在显示的入站活跃状态",
            "实现：在 src/api/lan-sync-agent.ts 新增 LanAgentIncomingSharedPhase、LanAgentIncomingSharedPlan、lanAgentIncomingSharedPlan、lanAgentIncomingShared1153ForTest 与共享运行时 __syfeLanAgentIncomingSharedRuntime；把入站活跃表、对端完成表、活跃代次与当前连接归属令牌提升到全局运行时；每次连接登记共享归属令牌，入站操作/进度/完成状态按计划只写共享表并在首次开始时通知界面，文件类操作成功完成时递增文件数；按任务清理命中才删除并通知，当前归属连接清理才清空共享活跃表、释放归属、递增共享活跃代次并通知，旧连接清理直接忽略；对端完成摘要新内容写入共享表与本地存储并通知，重复摘要忽略；读取/剪枝只删除过期活跃项",
            "行为：热更新后新旧 bundle 共用同一份入站活跃态、对端完成态与连接归属，新 bundle 可继续显示旧连接期间的同步中进度与最近完成摘要，旧连接延迟清理不会误清空新 bundle 的活跃态；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAgentIncomingShared1153ForTest 与对应 Hook（8 项：共享运行时复用/创建与缺失拒绝、入站操作首次开始通知与后续静默更新、文件类操作完成递增文件数及首次通知、进度首次通知与后续静默更新、按任务清理命中通知与未命中忽略、当前连接清理清空共享表并递增代次通知且旧连接忽略、归属登记与仅当前释放清除归属递增代次、完成摘要首次持久化/重复忽略及读取过期删除/剪枝只删过期），并保留既有 1048/1106/1152 相关用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1152",
        title: "设备隧道客户端状态与自动切网共享运行时",
        body: [
            "自审问题：设备隧道客户端的状态、最后错误、候选地址列表与当前索引/尝试次数，以及自动切网的忙碌标志、切网代次与中止控制器都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 看到的是 off 状态与空候选表，旧 bundle 遗留的自动切网异步扫描仍可能继续并清理或覆盖新 bundle 的忙碌标志与状态，旧代扫描结果也可能被误判为当前代而切网重连",
            "实现：在 src/api/lan-sync-agent.ts 新增 LanAgentClientSharedPhase、LanAgentClientSharedPlan、lanAgentClientSharedPlan、lanAgentClientShared1152ForTest 与共享运行时 __syfeLanAgentClientSharedRuntime；把隧道状态、错误、候选地址列表/索引/尝试次数、自动切网忙碌标志、切网代次与中止控制器提升到全局运行时；共享切网忙碌时新任务跳过不重复扫描，无任务时登记共享忙碌标志、递增共享代次并记录中止控制器，当前切网收尾才清理共享标志与控制器，旧任务收尾忽略；停止隧道递增共享代次、重置共享状态并中止共享控制器",
            "行为：热更新后新旧 bundle 共用同一份隧道客户端状态、候选地址与自动切网生命周期状态，旧代自动切网结果不再生效或清理新任务，新 bundle 可感知在途切网并中止旧控制器；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAgentClientShared1152ForTest 与对应 Hook（8 项：复用已有共享设备隧道客户端运行时且缺失拒绝、无共享时创建客户端状态/候选地址/切网代次/中止控制器槽位且已有拒绝重复创建、共享切网忙碌时新任务跳过、无切网任务时登记共享忙碌标志并递增代次记录控制器、当前切网收尾清理共享标志与控制器且旧任务不清理、停止隧道递增代次重置忙碌并中止控制器、共享状态与候选地址热更新后延续且可被新 bundle 重置、未知阶段与无效共享拒绝全部动作），并保留既有 1045 自动切网代次与 1106 进度定时器用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1151",
        title: "自动连接服务端任务状态共享运行时及旧任务门控",
        body: [
            "自审问题：自动连接的运行代次、服务端启动/探测在途标志与所有权令牌都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 的在途标志复位为 false、运行代次从零开始，旧 bundle 遗留的启动/探测任务仍持旧令牌，可能被新 bundle 误判为未在途而重复启动或探测，旧任务收尾也可能清空新 bundle 任务标志或继续应用旧结果",
            "实现：在 src/api/lan-sync-autoconnect.ts 新增 LanAutoConnectLifecycleSharedPhase、LanAutoConnectLifecycleSharedPlan、lanAutoConnectLifecycleSharedPlan、lanAutoConnectLifecycleShared1151ForTest 与共享运行时 __syfeLanAutoConnectLifecycleSharedRuntime；把自动连接运行代次、启动/探测在途标志与所有权令牌提升到全局运行时；已有共享在途任务时新任务跳过不重复启动探测，无在途时登记共享标志与令牌，当前任务收尾才清理共享标志，旧任务收尾不清理新任务；停止自动连接递增共享代次、重置共享标志并作废旧令牌",
            "行为：热更新后新旧 bundle 共用同一份自动连接运行代次、在途标志与任务所有权令牌，旧代任务不再应用结果或清理新任务标志，新 bundle 可感知旧任务在途并避免重复启动/探测；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAutoConnectLifecycleShared1151ForTest 与对应 Hook（8 项：复用已有共享自动连接生命周期运行时且缺失拒绝、无共享时创建运行代次/在途标志/所有权令牌且已有拒绝重复创建、停止递增共享代次并重置标志作废令牌、共享在途时新任务跳过、登记共享探测在途标志且当前收尾清理旧收尾不清理、登记共享启动在途标志且当前收尾清理旧收尾不清理、旧 bundle 停止后共享代次延续递增旧代任务失效、未知阶段与无效共享拒绝全部动作），并保留既有 1065 服务端任务所有权与 1109 定时器代次用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1150",
        title: "设备发现代次与互传公告定时器共享运行时及旧回调门控",
        body: [
            "自审问题：设备发现的 IPv4 绑定代次、IPv6 组播监听代次、互传公告发送与 IPv4/IPv6 绑定代次、公告突发定时器集合、互传对端表、公告日志去重表与发送错误去重集合都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 代次从零开始，旧 bundle 遗留的异步发送回调、组播监听回调或公告定时器可能与新 bundle 代次相同而误判为当前代，继续清理新代错误标记、发送旧公告或写入旧对端；旧公告定时器集合也不再受新 bundle 控制",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanDiscoveryLifecycleSharedPhase、LanDiscoveryLifecycleSharedPlan、lanDiscoveryLifecycleSharedPlan、lanDiscoveryLifecycleShared1150ForTest 与共享运行时 __syfeLanDiscoveryLifecycleSharedRuntime；把发现与互传各代次、公告定时器集合、互传对端表、公告日志去重表与发送错误去重集合提升到全局运行时；停止发现递增共享发现与组播代次，停止互传监听递增共享公告与绑定代次并清理共享定时器与对端表；安排公告突发先清共享定时器再登记，定时器触发按共享集合归属移除并发送，旧定时器回调直接忽略",
            "行为：热更新后新旧 bundle 共用同一份发现与互传代次、公告定时器集合、互传对端表及错误去重集合，旧 bundle 异步回调与旧公告定时器不再命中新代状态，新 bundle 可清理旧公告定时器并延续对端发现表；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanDiscoveryLifecycleShared1150ForTest 与对应 Hook（8 项：复用已有共享发现生命周期运行时且缺失拒绝、无共享时创建代次/定时器集合/对端表且已有拒绝重复创建、停止发现递增共享发现与组播代次使旧回调失效、停止互传监听递增共享公告与绑定代次并清理共享定时器与对端表、安排公告突发先清理再登记、当前定时器触发移除并发送、旧公告定时器回调直接忽略、未知阶段与无效共享拒绝全部动作），并保留既有发现绑定/互传绑定/组播监听/发送回调代次用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1149",
        title: "同步忽略匹配器与内容哈希缓存共享运行时",
        body: [
            "自审问题：同步引擎的忽略规则编译匹配器缓存与内容哈希缓存是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 的缓存为空，同一忽略规则被重复编译、同一大文件被重复读取计算哈希；两套缓存各自按上限清理，旧 bundle 的缓存清理不影响新 bundle，缓存容量与命中收益无法跨 bundle 延续",
            "实现：在 src/api/lan-sync.ts 新增 LanSyncCacheSharedPhase、LanSyncCacheSharedPlan、lanSyncCacheSharedLifecyclePlan、lanSyncCacheSharedLifecycle1149ForTest 与共享运行时 __syfeLanSyncCacheSharedRuntime；把忽略规则编译匹配器缓存与内容哈希缓存提升到全局运行时；命中共享缓存直接复用，未命中编译/计算后写回共享表，缓存超上限时先清空共享表再写入，共享运行时无效或未知阶段拒绝操作共享表",
            "行为：热更新后新旧 bundle 共用同一份忽略匹配器缓存与内容哈希缓存，规则不重复编译、内容哈希不重复读取计算，缓存上限与清理保持全局统一；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanSyncCacheSharedLifecycle1149ForTest 与对应 Hook（8 项：复用已有共享同步缓存运行时且缺失拒绝、无共享时创建忽略匹配器缓存与内容哈希缓存且已有拒绝重复创建、忽略匹配器缓存命中直接复用不重复编译、忽略匹配器缓存未命中编译写入且超上限先清理、内容哈希缓存命中直接复用不重复读取、内容哈希缓存未命中计算写入且超上限先清理、共享运行时无效时忽略命中/编译/哈希写入与清理全部拒绝、未知阶段拒绝全部动作），并保留既有同步缓存与忽略规则用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1148",
        title: "互传探测与子网扫描共享运行时及旧收尾门控",
        body: [
            "自审问题：临时传送的互传公告应答探测在途去重表、有界探测池队列与统计、子网扫描在途网卡表与最近扫描状态都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 的去重表与在途网卡表为空，同一公告突发或同一网卡扫描会被旧 bundle 与新 bundle 各执行一次，产生重复 register 探测与重复 /24 子网扫描；两套有界探测池各自按 8 并发计数，突发公告时可同时发包超过共享上限，旧探测或旧扫描晚到收尾还可能清理新 bundle 同键的在途表项",
            "实现：在 src/api/lan-sync-temp.ts 新增 LanLocalSendProbeSharedPhase、LanLocalSendProbeSharedPlan、lanLocalSendProbeSharedLifecyclePlan、lanLocalSendProbeSharedLifecycle1148ForTest 与共享运行时 __syfeLanLocalSendProbeSharedRuntime；把公告探测在途 Promise 表、有界探测池队列与池统计、子网扫描在途网卡表与最近扫描状态提升到全局运行时；同设备同通道公告探测命中共享在途表直接复用，未命中登记共享在途探测并进入共享有界池排队，当前探测收尾才清理共享去重键；同网卡已有共享在途子网扫描时跳过不重复扫描，当前扫描收尾才清理共享在途网卡键，旧探测/旧扫描收尾不清理新表项",
            "行为：热更新后新旧 bundle 共用同一份互传公告探测去重表、有界探测池与子网扫描在途表，公告突发探测与网卡扫描不重复，池并发与排队上限保持全局统一；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLocalSendProbeSharedLifecycle1148ForTest 与对应 Hook（8 项：复用已有共享互传探测运行时且缺失拒绝、无共享时创建探测去重表/有界池与子网扫描槽位且已有拒绝重复创建、同设备同通道公告探测命中复用同一 Promise、未命中登记共享在途探测并进入共享有界池、当前公告探测收尾清理共享探测键且旧收尾不清理、同网卡已有在途扫描跳过不重复扫描、无在途时登记共享扫描且当前收尾清理旧收尾不清理、未知阶段与无效共享拒绝全部动作），并保留既有公告探测池与子网扫描用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1147",
        title: "临时传送安全状态共享运行时与网页会话门控",
        body: [
            "自审问题：临时传送的 PIN 失败计数表、网页互传会话 Cookie 表与一次性登录令牌表都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 的三张表为空，此前已累计的错误 PIN 来源计数被清零，同一来源可在热更新后重新获得完整尝试次数从而绕过 PIN 锁定；已登录网页互传的浏览器会话与刚签发的一次性登录令牌在新 bundle 中全部失效，旧 bundle 尚未处理的请求又仍按旧会话表鉴权，导致网页互传出现会话闪烁、登录令牌重放窗口分裂或旧会话残留",
            "实现：在 src/api/lan-sync-temp.ts 新增 LanTempWebAuthSharedPhase、LanTempWebAuthSharedPlan、lanTempWebAuthSharedLifecyclePlan、lanTempWebAuthSharedLifecycle1147ForTest 与共享运行时 __syfeLanTempWebAuthSharedRuntime；把 PIN 失败计数表、网页互传会话表与一次性登录令牌表提升到全局运行时，热更新后新旧 bundle 共用同一套安全状态；PIN 校验读取共享失败计数表并按计划门控，失败记录写入共享表，成功校验与重置按计划清理共享失败计数；网页互传会话签发、校验、续期、注销与登录令牌签发、一次性消费操作共享表；清空网页会话同时清空共享会话表与登录令牌表",
            "行为：热更新后 PIN 失败累计与锁定状态延续，不能通过重载绕过；现有网页互传会话与一次性登录令牌持续有效且只能被消费一次，清空操作跨 bundle 立即生效；未知阶段与无效共享拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTempWebAuthSharedLifecycle1147ForTest 与对应 Hook（8 项：复用已有共享临时传送安全状态且缺失拒绝、无共享时创建失败计数/会话/登录令牌槽位且已有拒绝重复创建、PIN 校验读取共享失败计数表并拒绝未知来源绕过锁定、PIN 失败记录写入共享表、PIN 成功或重置清理共享表、网页会话签发查询注销操作共享会话表、登录令牌签发兑换操作共享令牌表、清空全部网页会话与登录令牌并拒绝未知阶段和无效共享），并保留既有 PIN 失败计数容量与锁定用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1146",
        title: "共享根监听状态共享运行时与旧代次回调门控",
        body: [
            "自审问题：同步服务端共享根的文件监听句柄、事件聚合调度器、重试定时器、退避延迟、起始时间、内容基线、抑制时间与写盘挂起集合以及监听代次都是单 bundle 私有状态；插件热更新或一键局域网更新后新 bundle 启动共享根监听时只能清理自己的旧状态，旧 bundle 遗留的文件监听句柄与重试定时器仍在运行，同一共享根被重复监听并重复推进版本号或触发多轮同步；旧 bundle 延迟卸载调用停止监听还会递增自己的代次并只清理自己的句柄，无法关闭新 bundle 的监听，旧句柄关闭回调或重试回调仍可能继续活动",
            "实现：在 src/api/lan-sync.ts 新增 LanRootWatchSharedPhase、LanRootWatchSharedPlan、lanRootWatchSharedLifecyclePlan、lanRootWatchSharedLifecycle1146ForTest 与共享运行时 __syfeLanRootWatchSharedRuntime；把监听句柄、调度器、重试定时器、退避/起始/内容基线/抑制时间、写盘挂起集合、监听代次与归属令牌提升到全局运行时，新 bundle 启动共享根监听时接管归属并取消调度器、清理重试定时器、关闭旧文件监听句柄、清理旧状态并递增共享代次；监听事件回调与重试任务须仍为当前代次才允许推进版本或重连，旧代次回调忽略；停止监听仅当前归属才清理共享句柄/调度器/重试状态并递增代次，旧归属停止忽略不影响新监听",
            "行为：热更新后新旧 bundle 共用同一套共享根监听句柄、调度器与重试状态，新监听启动即关闭旧监听句柄并使旧回调失效；旧归属停止不关闭新监听、不清理新代次；写盘挂起集合共享后旧回调也不会误推进版本；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanRootWatchSharedLifecycle1146ForTest 与对应 Hook（8 项：复用已有共享根监听运行时且缺失拒绝、无共享时创建监听句柄与调度器重试状态槽位且已有拒绝重复创建、启动接管清除旧句柄与重试定时器并递增代次、当前代次回调允许执行、旧代次回调忽略、当前归属停止清空共享监听状态并递增代次、旧归属停止忽略不清理新句柄与代次、未知阶段与无效共享拒绝全部动作），并保留既有根监听调度与重启用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1145",
        title: "代理服务端注册表共享运行时与旧心跳转发门控",
        body: [
            "自审问题：设备隧道服务端的代理连接注册表、连接编号、心跳定时器、转发请求编号与等待表都是单 bundle 私有状态；插件热更新或一键局域网更新后新 bundle 的注册表与等待表为空，看不到旧 bundle 仍保持的代理隧道连接，旧连接收到的响应只会在旧 bundle 的等待表里查找而无法唤醒新 bundle 发起的转发请求，新 bundle 另起的心跳定时器也不会清理旧连接，导致跨设备同步转发请求超时并重置连接、心跳重复或僵尸代理连接残留",
            "实现：在 src/api/lan-sync-agent.ts 新增 LanAgentServerSharedPhase、LanAgentServerSharedPlan、lanAgentServerSharedLifecyclePlan、lanAgentServerSharedLifecycle1145ForTest 与共享运行时 __syfeLanAgentServerSharedRuntime；把代理连接注册表、全局连接编号、心跳定时器句柄/归属令牌/代次、转发请求编号与等待表提升到全局运行时，热更新后新旧 bundle 共用同一份代理注册表、同一心跳定时器与同一转发等待表；代理登记分配全局递增连接编号并写入共享注册表，心跳空闲时才布置新定时器，已有定时器不重复布置，仅当前归属且句柄未替换的心跳触发扫描共享注册表并发送心跳，旧心跳触发忽略，仅当前归属停止才清理共享心跳；转发请求分配全局递增编号并登记共享等待表，响应按共享等待表结算并清理，旧归属停止与旧心跳不影响新连接，连接关闭时清理共享注册表并失败共享等待表中该连接的挂起请求",
            "行为：热更新后旧代理隧道连接仍可被新 bundle 查询、转发、通知与心跳保活，新 bundle 发起的转发请求可由旧连接上的响应结算；旧 bundle 心跳定时器与停止不会影响新心跳，重复心跳不再出现；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAgentServerSharedLifecycle1145ForTest 与对应 Hook（8 项：复用已有共享代理服务端运行时且缺失拒绝、无共享时创建注册表与心跳转发状态槽位且已有拒绝重复创建、登记代理连接分配全局递增连接编号并写入共享注册表、心跳定时器空闲布置且已有不重复布置、当前归属心跳触发扫描共享注册表并发送心跳、旧心跳触发忽略、当前归属停止清空共享心跳而旧归属停止忽略、转发请求分配全局递增编号并登记共享等待表且当前响应结算清理而旧响应忽略与未知阶段无效共享拒绝），并保留既有代理配置/连接/进度用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1144",
        title: "互传组播监听重启定时器共享运行时与旧回调门控",
        body: [
            "自审问题：互传协议组播监听套接字异常关闭后的自动重启定时器、退避延迟与重启回调只属于单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 启动监听会再绑定组播并维护自己的退避延迟，旧 bundle 遗留重启定时器到期后仍会调用旧 bundle 的启动函数重新绑定旧监听套接字，新旧两个 bundle 同时持有组播监听并互相争抢事件，旧 bundle 延迟卸载取消定时器也只能取消自己的句柄而无法阻止已接管的旧重启流程",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanLocalSendRestartTimerSharedPhase、LanLocalSendRestartTimerSharedPlan、lanLocalSendRestartTimerSharedLifecyclePlan、lanLocalSendRestartTimerSharedLifecycle1144ForTest 与共享运行时 __syfeLanLocalSendRestartTimerSharedRuntime；把重启定时器句柄、退避延迟、代次与归属令牌提升到全局运行时，新 bundle 启动 IPv4/IPv6 互传监听时接管归属并取消旧定时器、重置退避延迟与递增代次；无在途定时器时才布置新定时器并递增共享退避延迟，已有定时器不重复布置；重启回调仅在仍为当前归属、当前句柄与当前代次时允许重新绑定，已被替换或清理的旧回调忽略；停止监听清理仅当前归属才取消定时器并重置退避延迟，旧归属停止不影响新定时器",
            "行为：热更新后新旧 bundle 共用同一套互传监听重启定时器与退避延迟，新监听启动即让旧定时器失效；旧重启回调不会重新绑定旧套接字，旧归属停止也不会取消新定时器；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLocalSendRestartTimerSharedLifecycle1144ForTest 与对应 Hook（8 项：复用已有共享重启定时器运行时且缺失拒绝、无共享时创建定时器槽位与退避延迟且已有拒绝重复创建、空闲时按退避延迟布置新定时器并递增退避、已有定时器不重复布置、当前归属句柄触发允许重新绑定、已被替换或清理的旧回调忽略、当前归属清理取消定时器并重置退避且旧归属清理忽略、未知阶段与无效共享拒绝全部动作），并保留既有互传监听关闭自动重启用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1143",
        title: "互传证书身份缓存共享运行时与旧生成结果门控",
        body: [
            "自审问题：局域网互传 HTTPS 证书身份的内存缓存、在途异步生成 Promise、身份代次、证书变更代次、自定义证书标记与错误以及最近一次应用回滚快照都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 身份缓存为空会重新解析或重新生成 RSA 证书，旧 bundle 的在途生成晚到仍会按其旧代次提交缓存并写回旧插件配置，且旧 bundle 的自定义证书应用/回滚代次与新 bundle 不共享，跨 bundle 同时修改或重置证书身份时可能互相覆盖缓存并导致两端指纹不一致",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanLocalSendIdentitySharedPhase、LanLocalSendIdentitySharedPlan、lanLocalSendIdentitySharedLifecyclePlan、lanLocalSendIdentitySharedLifecycle1143ForTest 与共享运行时 __syfeLanLocalSendIdentitySharedRuntime；把证书身份缓存、在途异步生成 Promise、身份代次、变更代次、自定义标记与错误及回滚快照提升到全局运行时，热更新后新旧 bundle 共用同一份身份缓存与同一在途生成；异步生成命中在途加入同一 Promise，无在途时登记共享在途，只有仍持有当前在途槽位且身份代次未变化的生成结果才提交共享身份缓存与配置，旧生成结果拒绝提交且收尾不清理新在途，当前在途收尾清空槽位；自定义证书应用、回滚、重置与过期缓存清理共享同一套身份缓存、代次与回滚状态",
            "行为：热更新后新旧 bundle 共用同一份互传证书身份与同一在途生成，不重复生成或重复解析证书；旧在途生成结果不覆盖新缓存、不写回旧配置，也不清理新在途；自定义证书变更代次与重置在多 bundle 间一致；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLocalSendIdentitySharedLifecycle1143ForTest 与对应 Hook（8 项：复用已有共享证书身份运行时且缺失拒绝、无共享时创建缓存与在途生成槽位且已有拒绝重复创建、同证书身份在途加入同一 Promise 与无在途时登记共享在途生成、当前生成完成提交共享身份缓存、旧生成结果拒绝提交缓存、当前在途收尾清空槽位、旧在途收尾不清理新在途、未知阶段与无效共享拒绝全部动作），并保留既有证书身份异步生成与重置用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1142",
        title: "内核分片缓存共享运行时与旧加载结果门控",
        body: [
            "自审问题：内核后端分片读取的 OPFS 临时文件缓存映射与同文件在途加载 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 的分片缓存为空，会重新向内核拉取同一大文件并创建新的 OPFS 临时文件，旧 bundle 仍在进行的流式写入与旧缓存句柄也不可见，清理过期临时文件时还会把旧 bundle 仍在使用的分片文件当成无主文件删除，导致分片读取重复拉取或读到被删文件",
            "实现：在 src/api/lan-sync.ts 新增 LanKernelRangeCacheSharedPhase、LanKernelRangeCacheSharedPlan、lanKernelRangeCacheSharedLifecyclePlan、lanKernelRangeCacheSharedLifecycle1142ForTest 与共享运行时 __syfeLanKernelRangeCacheSharedRuntime；把 OPFS 分片缓存映射与在途加载 Promise 提升到全局运行时，同文件已就绪缓存直接复用，已有在途加载加入同一 Promise，无在途时登记新的共享在途加载；仅仍持有当前在途槽位的加载才允许提交缓存条目，已被新加载替换的旧结果拒绝提交并清理自己的临时文件，当前在途收尾才清空槽位，旧在途收尾不清理新在途；删除缓存条目时仅当映射仍指向同一句柄才移除，过期临时文件清理使用共享缓存中的活动条目",
            "行为：热更新后新旧 bundle 共用同一份 OPFS 分片缓存与同一在途加载，同文件不重复拉取；旧在途结果不覆盖新缓存也不清理新在途；缓存条目清理带句柄归属校验；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanKernelRangeCacheSharedLifecycle1142ForTest 与对应 Hook（8 项：复用已有共享分片缓存运行时且缺失拒绝、无共享时创建缓存与在途槽位且已有拒绝重复创建、已就绪条目直接复用与未命中进入加载、同文件在途加入同一 Promise 与无在途时登记新加载、当前加载完成才提交共享条目、旧加载结果拒绝提交缓存、当前在途收尾清空槽位与旧在途收尾不清理新在途、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1141",
        title: "进度桥定时器共享运行时与旧归属轮询门控",
        body: [
            "自审问题：桌面端代理进度桥的轮询定时器、轮询占用标记、桥代次、取消控制器、进度去重/坐标/快照缓存与归属状态都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 启动进度桥会再建一个定时器，旧 bundle 遗留定时器仍按旧代次与旧缓存继续轮询 daemon 并推送进度，两个 bundle 重复轮询、互相覆盖进度快照；旧 bundle 延迟卸载时调用停止还会递增自己的代次并清掉自己的定时器，但无法停止新 bundle 已接管的轮询，手机上会出现进度闪烁或重复最终结果",
            "实现：在 src/api/lan-sync.ts 新增 LanAgentProgressBridgeSharedPhase、LanAgentProgressBridgeSharedPlan、lanAgentProgressBridgeSharedLifecyclePlan、lanAgentProgressBridgeSharedLifecycle1141ForTest 与共享运行时 __syfeLanAgentProgressBridgeSharedRuntime；把进度桥定时器、轮询标记、桥代次、轮询令牌与取消控制器、归属令牌以及进度去重/已推送/坐标/快照缓存提升到全局运行时，启动进度桥时按计划清除旧定时器、取消旧轮询、递增共享代次、清理旧缓存并布置新定时器并接管归属；定时器触发须仍为当前归属且句柄未被替换，旧定时器触发忽略；停止仅当前归属才清共享定时器、递增代次并清理共享状态，旧归属停止忽略；主动快照查询与轮询均读写共享缓存与代次",
            "行为：热更新后新旧 bundle 共用同一套进度桥定时器与进度缓存，新 bundle 启动时接管归属并让旧轮询与旧定时器失效；旧归属停止不会破坏新进度桥；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAgentProgressBridgeSharedLifecycle1141ForTest 与对应 Hook（8 项：复用已有共享进度桥运行时且缺失拒绝、无共享时创建共享定时器与轮询状态槽位且已有拒绝重复创建、启动清除旧定时器并递增代次清理状态后布置新定时器、当前归属定时器触发轮询且旧句柄忽略、当前归属停止清理共享定时器代次与状态、旧归属停止不清理新定时器与状态、启动接管递增代次使旧归属触发与停止失效、未知阶段与无效共享拒绝全部动作），并保留既有进度桥轮询代次门控用例；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1140",
        title: "同步基线缓存共享运行时与旧加载结果门控",
        body: [
            "自审问题：同步基线与其路由范围的内存缓存、异步加载中的 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 的基线缓存与范围缓存为空，会重新排队读盘并各自发起一次加载，旧 bundle 内存中尚未落盘的基线变更也看不到；旧 bundle 的在途加载若晚于新 bundle 的加载完成，仍会把当时读到的旧磁盘快照写回自己的缓存并在收尾清理新加载状态，跨 bundle 期间基线或范围可能返回较旧结果",
            "实现：在 src/api/lan-sync.ts 新增 LanBaselineStoreSharedPhase、LanBaselineStoreSharedPlan、lanBaselineStoreSharedLifecyclePlan、lanBaselineStoreSharedLifecycle1140ForTest 与共享运行时 __syfeLanBaselineStoreSharedRuntime；把同步基线缓存、范围缓存、基线在途加载 Promise 与范围在途加载 Promise 提升到全局运行时，已有共享缓存直接复用不读盘，缺失时进入加载并登记共享在途，并发调用加入同一加载 Promise，当前在途加载完成后才提交共享缓存，已被新加载替换的旧加载结果拒绝提交且收尾不清理新在途；基线与范围写盘改为序列化共享运行时中的当前缓存",
            "行为：热更新后新旧 bundle 共用同一份基线与范围缓存以及同一在途加载；缓存命中直接复用，未命中进入读盘；当前在途完成才提交缓存，旧在途结果不覆盖新缓存也不清理新在途；当前在途收尾清空引用；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanBaselineStoreSharedLifecycle1140ForTest 与对应 Hook（8 项：复用已有共享同步基线运行时且缺失拒绝、无共享时创建共享缓存与在途槽位且已有拒绝重复创建、已有缓存直接复用不读盘与缺失进入读盘、共享加载在途加入同一 Promise 与无在途时登记共享在途、当前加载完成才提交共享缓存、当前在途收尾清空共享在途与旧在途收尾不清理新在途、旧加载结果被替换后拒绝提交缓存且不清理当前在途、未知阶段与无效共享拒绝全部动作），并稳定 0.6.692 路径守卫异步用例在事件循环让出较少时的定时器计数断言；独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1139",
        title: "插件包缓存共享运行时与旧打包结果门控",
        body: [
            "自审问题：一键局域网更新插件包的 20 秒目录 zip 缓存对象与在途异步打包 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自持有并缓存一份插件包与在途构建，两个 bundle 同时响应插件包下载会重复读盘压缩整个插件目录，旧 bundle 的旧目录包缓存也不会被新 bundle 的构建替换，导致跨 bundle 返回旧目录或旧版本插件包",
            "实现：在 src/api/lan-sync.ts 新增 LanPluginPackageSharedPhase、LanPluginPackageSharedPlan、lanPluginPackageSharedLifecyclePlan、lanPluginPackageSharedLifecycle1139ForTest 与共享运行时 __syfeLanPluginPackageSharedRuntime；把插件包缓存与在途异步打包 Promise 提升到全局运行时，同目录且未过期直接复用共享包不重新读盘压缩，过期或目录不同才重新构建并在完成后提交共享缓存与目录时间键，同目录在途异步打包加入同一 Promise，无在途时登记共享在途构建，当前在途收尾才清引用，旧在途收尾不清理新在途，替代原私有 pluginPackageCache 与 pluginPackagePromise",
            "行为：热更新后新旧 bundle 共用同一份 20 秒插件包缓存与同一在途异步打包；命中共享缓存直接复用，未命中或过期进入构建并提交共享缓存；并发同目录打包加入同一 Promise，当前在途收尾才清引用，旧在途收尾忽略；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanPluginPackageSharedLifecycle1139ForTest 与对应 Hook（8 项：复用已有共享插件包缓存运行时且缺失拒绝、无共享时创建共享缓存与在途槽位且已有拒绝重复创建、同步打包命中共享缓存直接复用与未命中允许重建、异步打包命中共享缓存直接复用与未命中允许异步构建、同目录在途加入同一 Promise 与无在途时登记共享在途构建、异步打包完成提交共享缓存并记录目录时间键、当前在途收尾清空共享在途与旧在途收尾不清理新在途、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1138",
        title: "属主数据库缓存共享运行时与旧加载结果门控",
        body: [
            "自审问题：本机 passwd/group 属主数据库 60 秒缓存对象与异步加载 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自持有并缓存一份属主表与在途加载，两个 bundle 并发应用权限位/属主/属组时重复异步读取用户组表，旧 bundle 的过期属主表缓存也不会被新 bundle 的刷新替换，导致跨 bundle 用户组解析结果不一致",
            "实现：在 src/api/lan-sync.ts 新增 LanOwnershipDbSharedPhase、LanOwnershipDbSharedPlan、lanOwnershipDbSharedLifecyclePlan、lanOwnershipDbSharedLifecycle1138ForTest 与共享运行时 __syfeLanOwnershipDbSharedRuntime；把属主数据库缓存与异步加载 Promise 提升到全局运行时，有效期内命中直接复用共享数据库不重复读取用户组表，过期或缺失才重新读取 passwd/group 并在完成后提交共享缓存含空表，已有在途异步加载加入同一 Promise，无在途时登记共享在途加载，替代原私有 lanOwnershipDbCache 与 lanOwnershipDbLoadPromise",
            "行为：热更新后新旧 bundle 共用同一份 60 秒属主数据库缓存与同一在途加载；有效缓存命中直接复用，过期或缺失重新读取并提交共享缓存含空表，在途并发加入同一加载结果，有效期内拒绝重新读取，过期时拒绝命中旧缓存；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanOwnershipDbSharedLifecycle1138ForTest 与对应 Hook（8 项：复用已有共享属主数据库缓存运行时且缺失拒绝、无共享时创建共享缓存与在途槽位且已有拒绝重复创建、有效缓存命中直接复用不重复读取用户组表、过期或缺失进入重新读取流程、在途加入同一 Promise 与无在途时登记共享在途加载、异步加载完成提交共享缓存含空表并替换缓存对象、有效期内拒绝重新读取与过期拒绝命中旧缓存、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1137",
        title: "后台日志探测缓存共享运行时与旧令牌失效门控",
        body: [
            "自审问题：后台进程日志探测的 30 秒缓存对象与在途探测 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一份后台探测缓存与在途请求，两个 bundle 同时拉取详细日志或同步运行态时会重复探测后台进程，旧 bundle 缓存的旧端口令牌与异常清理也不会影响新 bundle，旧 token 缓存继续命中导致日志接口反复请求失败",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanLogDaemonCacheSharedPhase、LanLogDaemonCacheSharedPlan、lanLogDaemonCacheSharedLifecyclePlan、lanLogDaemonCacheSharedLifecycle1137ForTest 与共享运行时 __syfeLanLogDaemonSharedRuntime；把后台进程信息缓存与在途探测 Promise 提升到全局运行时，缓存有效期内且 daemon.json 端口令牌匹配直接复用共享信息，缓存过期或令牌不匹配先清理共享缓存再探测，已有在途探测加入同一 Promise，无在途时登记共享在途，探测完成提交共享缓存含空结果，请求异常清理共享缓存",
            "行为：热更新后新旧 bundle 共用同一份 30 秒后台探测缓存与同一在途探测；有效缓存命中直接复用，过期或令牌不匹配清理共享缓存并重新探测，在途并发加入同一结果，完成提交共享缓存含空结果，请求异常清理共享缓存；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLogDaemonCacheSharedLifecycle1137ForTest 与对应 Hook（8 项：复用已有共享后台日志探测缓存运行时且缺失拒绝、无共享时创建共享缓存与在途槽位且已有拒绝重复创建、有效缓存命中直接复用不重复探测、过期或令牌不匹配清理共享缓存并进入探测、在途加入同一 Promise 与无在途时登记共享在途、探测完成提交共享缓存含空结果、失败或请求异常清理共享缓存下一次重新探测、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1136",
        title: "本机网段缓存共享运行时与旧规则快照门控",
        body: [
            "自审问题：本机网卡网段规则 10 秒缓存对象是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自持有并缓存一份网段规则快照，切换网络或新增网卡子网后旧 bundle 仍按旧规则判断本机/局域网地址，导致网段判断、接口过滤与发现地址选择在新旧 bundle 间不一致，两个 bundle 还会重复枚举网卡",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanLocalNetsCacheSharedPhase、LanLocalNetsCacheSharedPlan、lanLocalNetsCacheSharedLifecyclePlan、lanLocalNetsCacheSharedLifecycle1136ForTest 与共享运行时 __syfeLanLocalNetsSharedRuntime；把本机网卡网段规则集合与时间戳提升到全局运行时，有效期内命中直接复用共享规则集合不重复枚举网卡，过期或缺失才重新枚举本机网卡并提交共享规则集合与时间戳，替代原私有 localNetsCache",
            "行为：热更新后新旧 bundle 共用同一份本机网段规则缓存与时间戳；有效期内读取直接复用共享规则集合不枚举网卡，过期或缺失时允许重新枚举并提交新的共享规则集合；有效期内拒绝重新探测，已过期或缺失时拒绝命中旧缓存；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLocalNetsCacheSharedLifecycle1136ForTest 与对应 Hook（8 项：复用已有共享本机网段缓存运行时且缺失拒绝、无共享时创建共享缓存槽位且已有拒绝重复创建、有效期内命中直接复用不枚举网卡、过期或缺失允许重新枚举生成最新网段规则、枚举完成提交共享规则集合并替换缓存对象、有效期内拒绝重新探测与过期拒绝命中旧缓存、无效共享拒绝命中与探测、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1135",
        title: "本机主机缓存共享运行时与旧网卡快照门控",
        body: [
            "自审问题：本机主机集合 10 秒缓存对象是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自持有并缓存一份网卡主机快照，切换网络或新增本机网卡地址后旧 bundle 仍按旧集合判断任务目标，可能把指向本机服务端的地址误判为远端而绕开内存转发，两个 bundle 还会重复枚举网卡",
            "实现：在 src/api/lan-sync.ts 新增 LanOwnHostCacheSharedPhase、LanOwnHostCacheSharedPlan、lanOwnHostCacheSharedLifecyclePlan、lanOwnHostCacheSharedLifecycle1135ForTest 与共享运行时 __syfeLanOwnHostSharedRuntime；把本机网卡主机集合与时间戳提升到全局运行时，有效期内命中直接复用共享主机集合不重复枚举网卡，过期或缺失才重新枚举本机网卡并提交共享主机集合与时间戳，替代原私有 ownHostCache",
            "行为：热更新后新旧 bundle 共用同一份本机主机缓存与时间戳；有效期内读取直接复用共享集合不枚举网卡，过期或缺失时允许重新枚举并提交新的共享主机集合；有效期内拒绝重新探测，已过期或缺失时拒绝命中旧缓存；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanOwnHostCacheSharedLifecycle1135ForTest 与对应 Hook（8 项：复用已有共享本机主机缓存运行时且缺失拒绝、无共享时创建共享缓存槽位且已有拒绝重复创建、有效期内命中直接复用不枚举网卡、过期或缺失允许重新枚举生成最新主机集合、枚举完成提交共享主机集合并替换缓存对象、有效期内拒绝重新探测与过期拒绝命中旧缓存、无效共享拒绝命中与探测、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1134",
        title: "无线探测缓存共享运行时与旧在途结果门控",
        body: [
            "自审问题：Wi‑Fi 探测的 10 秒缓存对象与在途探测 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一份探测缓存与在途请求，两个 bundle 同时判断运行条件时会重复启动系统无线命令，旧 bundle 迟到的探测结果还会覆盖新 bundle 已提交的新 SSID 或新网络状态，导致网络条件判断抖动与外部命令重复执行",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanWifiProbeCacheSharedPhase、LanWifiProbeCacheSharedPlan、lanWifiProbeCacheSharedLifecyclePlan、lanWifiProbeCacheSharedLifecycle1134ForTest 与共享运行时 __syfeLanWifiProbeSharedRuntime；把探测缓存对象与在途探测 Promise 提升到全局运行时，非强制刷新命中共享缓存直接复用，强制刷新跳过缓存并清理共享缓存后重新探测，在途期间新旧 bundle 与并发调用加入同一 Promise 不重复启动外部命令，探测完成提交共享缓存，仅当前在途归属收尾清共享引用，测试重置同时清共享缓存与在途引用",
            "行为：热更新后新旧 bundle 共用同一份 10 秒探测缓存与同一在途探测 Promise；缓存命中直接复用，强制刷新先清理共享缓存再重新探测，在途探测加入同一结果，完成提交共享缓存，旧探测完成不清新探测的在途引用；重置同时清共享缓存与在途引用，无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanWifiProbeCacheSharedLifecycle1134ForTest 与对应 Hook（8 项：复用已有共享无线探测缓存运行时且缺失拒绝、无共享时创建共享缓存与在途槽位且已有拒绝重复创建、非强制命中复用缓存与强制刷新跳过缓存读取、在途检查加入同一 Promise 与开始探测登记在途及强制刷新清缓存、完成提交共享缓存、仅当前在途归属收尾清引用与旧探测不清新引用、重置清共享缓存与在途引用及强制刷新清理仅清缓存、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1133",
        title: "运行状态共享运行时与旧进度写盘门控",
        body: [
            "自审问题：局域网同步运行状态映射、运行中任务集合、已加载标记与活动运行控制表是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 仍在执行的任务与新 bundle 的运行集合互不可见，新 bundle 可对同一任务重复启动同步，旧 bundle 收尾写回运行状态时整库覆盖新 bundle 刚写入的其他任务进度，用户暂停或取消请求也因新旧活动运行表分离而无法作用于旧 bundle 仍在运行的任务",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanRunStateStoreSharedPhase、LanRunStateStoreSharedPlan、lanRunStateStoreSharedLifecyclePlan、lanRunStateStoreSharedLifecycle1133ForTest 与共享运行时 __syfeLanRunStateSharedRuntime；把运行状态映射、运行中任务集合、已加载标记与活动运行控制表提升到全局运行时，已加载命中直接复用共享映射、未命中才读取本地存储并提交，发布状态更新共享映射并按需写盘派发事件，重载保留共享运行中任务实时进度，任务开始占用共享运行集合拒绝重复启动，结束按当前活动运行归属释放",
            "行为：热更新后新旧 bundle 共用同一份运行状态映射、运行中集合、已加载标记与活动运行控制表；任一 bundle 启动任务先在共享运行集合占用并登记活动运行，重复启动被拒绝；发布状态先更新共享映射再按需整库落盘；重载状态先保留共享运行中任务进度再重新加载其余记录；收尾仅当前活动运行归属可释放共享运行集合；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanRunStateStoreSharedLifecycle1133ForTest 与对应 Hook（8 项：复用已有共享运行状态运行时且缺失拒绝、无共享时创建共享状态映射运行中集合与活动运行表且已有拒绝重复创建、已加载命中直接复用共享映射不读存储、未加载读取本地存储并提交共享映射与已加载标记、发布更新共享映射并按需写盘且不持久化只更新内存态、重载保留共享运行中任务实时进度、开始占用共享运行集合拒绝重复启动与结束按当前活动运行归属释放、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1132",
        title: "定时运行窗口缓存共享运行时与旧快照写盘门控",
        body: [
            "自审问题：定时运行窗口本地存储的缓存对象是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自加载并缓存一份运行窗口记录，两 bundle 同时评估运行条件时各自修改自己缓存中的任务窗口时间并整库写回本地存储，后写者覆盖先写者，导致其他任务刚更新的窗口时间丢失、定时运行窗口被提前或推迟",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanTimeWindowCacheSharedPhase、LanTimeWindowCacheSharedPlan、lanTimeWindowCacheSharedLifecyclePlan、lanTimeWindowCacheSharedLifecycle1132ForTest 与共享运行时 __syfeLanTimeWindowSharedRuntime；把定时运行窗口缓存对象提升到全局运行时，读取命中直接复用共享缓存对象、未命中才从本地存储加载合法对象或退回空缓存并提交共享缓存，写入先替换共享缓存对象再整库落盘",
            "行为：热更新后新旧 bundle 共用同一份定时运行窗口缓存对象与同一写入路径，任一 bundle 评估并更新窗口时间都会先更新共享对象再整库落盘，另一 bundle 下一次读取命中直接看到最新窗口而不再用旧缓存覆盖其他任务记录；本地存储合法对象加载提交共享缓存，缺失或损坏退回空缓存并提交，写入先替换共享对象再写本地存储；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTimeWindowCacheSharedLifecycle1132ForTest 与对应 Hook（8 项：复用已有共享定时运行窗口缓存运行时且缺失拒绝、无共享时创建共享缓存槽位且已有拒绝重复创建、命中直接复用共享缓存对象不读存储、未命中读取本地存储合法对象并提交共享缓存、未命中且存储缺失损坏退回空缓存并提交、写入先替换共享缓存再写本地存储、写入后共享缓存供其他 bundle 命中保留最新窗口、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1131",
        title: "文件夹状态缓存共享运行时与旧快照写盘门控",
        body: [
            "自审问题：文件夹状态本地存储的缓存对象是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自持有并缓存一份文件夹状态快照，旧 bundle 尚未落盘的状态记录与新 bundle 读取本地存储后写入的记录交错，各自把整份旧缓存快照序列化写回本地存储，导致另一 bundle 刚记录的文件夹状态被覆盖、状态与差异统计回退",
            "实现：在 src/api/lan-sync-folder-status.ts 新增 LanFolderStatusCacheSharedPhase、LanFolderStatusCacheSharedPlan、lanFolderStatusCacheSharedLifecyclePlan、lanFolderStatusCacheSharedLifecycle1131ForTest 与共享运行时 __syfeLanFolderStatusSharedRuntime；把文件夹状态缓存对象提升到全局运行时，读取命中直接复用共享缓存对象、未命中才从本地存储读取并提交共享缓存，保存时更新共享缓存后整库落盘再派发事件携带最新快照副本，重置清空共享缓存并移除本地存储",
            "行为：热更新后新旧 bundle 共用同一份文件夹状态缓存对象与同一写入路径，任一 bundle 记录或清理状态都会更新共享对象后再整库落盘，另一 bundle 下一次读取命中直接看到最新状态而不再用旧缓存覆盖新记录；保存派发事件使用共享缓存的最新快照副本，重置清空共享缓存并移除本地存储；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanFolderStatusCacheSharedLifecycle1131ForTest 与对应 Hook（8 项：复用已有共享文件夹状态缓存运行时且缺失拒绝、无共享时创建共享缓存槽位且已有拒绝重复创建、命中直接复用共享缓存对象不读存储、未命中读取本地存储并提交共享缓存、保存更新共享缓存对象并写本地存储、保存后共享缓存保留最新快照供其他 bundle 读取、重置清空共享缓存并移除本地存储且无效共享拒绝、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1130",
        title: "完成度缓存共享运行时与旧快照写盘门控",
        body: [
            "自审问题：远程完成度本地存储的缓存对象是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自持有并缓存一份完成度记录，旧 bundle 尚未落盘的记录与新 bundle 读取本地存储后写入的记录交错，各自把整份旧缓存快照序列化写回本地存储，导致另一 bundle 刚记录的完成度被覆盖、完成度与总体进度回退",
            "实现：在 src/api/lan-sync-completion.ts 新增 LanCompletionCacheSharedPhase、LanCompletionCacheSharedPlan、lanCompletionCacheSharedLifecyclePlan、lanCompletionCacheSharedLifecycle1130ForTest 与共享运行时 __syfeLanCompletionSharedRuntime；把完成度缓存对象提升到全局运行时，读取命中直接复用共享缓存对象、未命中才从本地存储读取并提交共享缓存，写入按统一共享对象落本地存储再派发事件，缓存为空时跳过写盘派发，恢复覆盖共享缓存并写盘，重置清空共享缓存并移除本地存储",
            "行为：热更新后新旧 bundle 共用同一份完成度缓存对象与同一写入路径，任一 bundle 新增或更新完成度都会更新共享对象后再整库落盘，另一 bundle 下一次读取命中直接看到最新记录而不再用旧缓存覆盖新记录；空缓存跳过写盘与事件，重置清空共享缓存并移除本地存储，测试恢复覆盖共享缓存后写盘；无效共享运行时与未知阶段拒绝动作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanCompletionCacheSharedLifecycle1130ForTest 与对应 Hook（8 项：复用已有共享完成度缓存运行时且缺失拒绝、无共享时创建共享缓存槽位且已有拒绝重复创建、命中直接复用共享缓存对象不读存储、未命中读取本地存储并提交共享缓存、有缓存写盘写本地存储并保留共享对象、缓存为空跳过写盘与事件派发、重置清空共享缓存并移除本地存储且无效共享拒绝、未知阶段与无效共享拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1129",
        title: "文件夹标记写队列共享运行时与旧变更续链门控",
        body: [
            "自审问题：文件夹标记记录整库存储的串行变更队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一条标记记录变更队列，旧 bundle 尚未结束的首次同步标记写入或切换标记名与新 bundle 的并发首次同步、切换标记名、更新记录交错，各自读到旧磁盘快照后整库覆盖，导致其他任务的标记记录丢失、标记保护失效",
            "实现：在 src/api/lan-sync.ts 新增 LanFolderMarkerQueueSharedPhase、LanFolderMarkerQueueSharedPlan、lanFolderMarkerQueueSharedLifecyclePlan、lanFolderMarkerQueueSharedLifecycle1129ForTest 与共享运行时 __syfeLanFolderMarkerQueueRuntime；把文件夹标记记录整库存储串行变更队列尾 Promise 提升到全局运行时，并发首次同步、切换标记名与更新记录统一按共享队尾入队，轮到执行时重读最新磁盘存储再只更新本任务标记记录并按 dirty 决定整库落盘，成功保持队列存活，失败向调用方保留原始拒绝并由共享链吸收错误续链",
            "行为：热更新后新旧 bundle 共用同一条文件夹标记记录串行变更队列与共享队尾 Promise；任一 bundle 入队都等待共享队尾前序写入并链接新共享队尾，只有轮到当前操作且共享队尾归属有效时才允许重读磁盘、应用变更与落盘；成功后共享队列继续存活，失败时调用方仍收到原始拒绝，链侧错误被吸收以保持后续跨 bundle 变更存活；无效共享运行时、过期队尾与未知阶段拒绝执行；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanFolderMarkerQueueSharedLifecycle1129ForTest 与对应 Hook（8 项：复用已有共享文件夹标记写队列且缺失拒绝、无共享时创建共享队尾且已有拒绝重复创建、入队等待并链接共享队尾且无效共享拒绝、轮到且归属有效才允许重读应用落盘且过期队尾拒绝、成功保持共享存活、失败保留调用方原始拒绝、失败吸收链侧错误保持存活且无效共享拒绝结算、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1128",
        title: "启动版本清理计数写队列共享运行时与旧变更续链门控",
        body: [
            "自审问题：启动版本清理计数整库存储的串行变更队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一条计数变更队列，旧 bundle 尚未结束的启动计数递增与新 bundle 多窗口加载插件或重复触发启动清理并发交错，各自读到旧磁盘快照后整库覆盖，导致本次启动计数丢失、到期判定错乱而跳过清理轮次或重复清理",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionStartupQueueSharedPhase、LanVersionStartupQueueSharedPlan、lanVersionStartupQueueSharedLifecyclePlan、lanVersionStartupQueueSharedLifecycle1128ForTest 与共享运行时 __syfeLanVersionStartupQueueRuntime；把启动版本清理计数整库存储串行变更队列尾 Promise 提升到全局运行时，多窗口加载与重复触发启动清理统一按共享队尾入队，轮到执行时重读最新磁盘存储再递增计数并仅由真正到期的一次执行清理，按 dirty 决定整库落盘，成功保持队列存活，失败向调用方保留原始拒绝并由共享链吸收错误续链",
            "行为：热更新后新旧 bundle 共用同一条启动计数串行变更队列与共享队尾 Promise；任一 bundle 入队都等待共享队尾前序写入并链接新共享队尾，只有轮到当前操作且共享队尾归属有效时才允许重读磁盘、应用变更与落盘；成功后共享队列继续存活，失败时调用方仍收到原始拒绝，链侧错误被吸收以保持后续跨 bundle 变更存活；无效共享运行时、过期队尾与未知阶段拒绝执行；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanVersionStartupQueueSharedLifecycle1128ForTest 与对应 Hook（8 项：复用已有共享启动版本清理计数写队列且缺失拒绝、无共享时创建共享队尾且已有拒绝重复创建、入队等待并链接共享队尾且无效共享拒绝、轮到且归属有效才允许重读应用落盘且过期队尾拒绝、成功保持共享存活、失败保留调用方原始拒绝、失败吸收链侧错误保持存活且无效共享拒绝结算、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1127",
        title: "版本清理时间戳写队列共享运行时与旧变更续链门控",
        body: [
            "自审问题：版本清理时间戳整库存储的串行变更队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一条时间戳变更队列，旧 bundle 尚未结束的间隔清理、空闲清理或启动清理与新 bundle 的清理时间戳写回并发交错，双方各自读到旧磁盘快照后整库覆盖，导致其他任务刚记录的清理时间戳丢失而重复清理版本目录或跳过应清理任务",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionCleanupQueueSharedPhase、LanVersionCleanupQueueSharedPlan、lanVersionCleanupQueueSharedLifecyclePlan、lanVersionCleanupQueueSharedLifecycle1127ForTest 与共享运行时 __syfeLanVersionCleanupQueueRuntime；把版本清理时间戳整库存储串行变更队列尾 Promise 提升到全局运行时，间隔清理、空闲清理与启动清理统一按共享队尾入队，轮到执行时重读最新磁盘存储再应用本任务时间戳变更并按 dirty 决定整库落盘，成功保持队列存活，失败向调用方保留原始拒绝并由共享链吸收错误续链",
            "行为：热更新后新旧 bundle 共用同一条版本清理时间戳串行变更队列与共享队尾 Promise；任一 bundle 入队都等待共享队尾前序写入并链接新共享队尾，只有轮到当前操作且共享队尾归属有效时才允许重读磁盘、应用变更与落盘；成功后共享队列继续存活，失败时调用方仍收到原始拒绝，链侧错误被吸收以保持后续跨 bundle 变更存活；无效共享运行时、过期队尾与未知阶段拒绝执行；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanVersionCleanupQueueSharedLifecycle1127ForTest 与对应 Hook（8 项：复用已有共享版本清理时间戳写队列且缺失拒绝、无共享时创建共享队尾且已有拒绝重复创建、入队等待并链接共享队尾且无效共享拒绝、轮到且归属有效才允许重读应用落盘且过期队尾拒绝、成功保持共享存活、失败保留调用方原始拒绝、失败吸收链侧错误保持存活且无效共享拒绝结算、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1126",
        title: "挂起删除项写队列共享运行时与旧变更续链门控",
        body: [
            "自审问题：挂起删除项整库存储的串行变更队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一条挂起删除项变更队列，旧 bundle 尚未结束的保存挂起删除项或清除操作与新 bundle 的保存、确认执行清除、恢复正常清除并发交错，各自读到旧磁盘快照后整库覆盖，导致其他任务刚保存的待确认删除项被旧快照抹掉或已确认清除的挂起项又被写回复活",
            "实现：在 src/api/lan-sync.ts 新增 LanHeldDeletionQueueSharedPhase、LanHeldDeletionQueueSharedPlan、lanHeldDeletionQueueSharedLifecyclePlan、lanHeldDeletionQueueSharedLifecycle1126ForTest 与共享运行时 __syfeLanHeldDeletionQueueRuntime；把挂起删除项整库存储串行变更队列尾 Promise 提升到全局运行时，保存挂起删除项、确认执行清除与恢复正常清除统一按共享队尾入队，轮到执行时重读最新磁盘存储再应用变更并按 dirty 决定整库落盘，成功保持队列存活，失败向调用方保留原始拒绝并由共享链吸收错误续链",
            "行为：热更新后新旧 bundle 共用同一条挂起删除项串行变更队列与共享队尾 Promise；任一 bundle 入队都等待共享队尾前序写入并链接新共享队尾，只有轮到当前操作且共享队尾归属有效时才允许重读磁盘、应用变更与落盘；成功后共享队列继续存活，失败时调用方仍收到原始拒绝，链侧错误被吸收以保持后续跨 bundle 变更存活；无效共享运行时、过期队尾与未知阶段拒绝执行；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanHeldDeletionQueueSharedLifecycle1126ForTest 与对应 Hook（8 项：复用已有共享挂起删除项写队列且缺失拒绝、无共享时创建共享队尾且已有拒绝重复创建、入队等待并链接共享队尾且无效共享拒绝、轮到且归属有效才允许重读应用落盘且过期队尾拒绝、成功保持共享存活、失败保留调用方原始拒绝、失败吸收链侧错误保持存活且无效共享拒绝结算、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1125",
        title: "失败项写队列共享运行时与旧变更续链门控",
        body: [
            "自审问题：失败项整库存储的串行变更队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 与新 bundle 各自运营一条失败项变更队列，旧 bundle 尚未结束的失败项写回或分路径清理与新 bundle 的清空全部、同步收尾写回并发交错，双方各自读到旧磁盘快照后整库覆盖，导致刚清理的失败项被旧队列写回复活或新记录的失败项被旧快照抹掉",
            "实现：在 src/api/lan-sync.ts 新增 LanFailedItemsQueueSharedPhase、LanFailedItemsQueueSharedPlan、lanFailedItemsQueueSharedLifecyclePlan、lanFailedItemsQueueSharedLifecycle1125ForTest 与共享运行时 __syfeLanFailedItemsQueueRuntime；把失败项整库存储串行变更队列尾 Promise 提升到全局运行时，失败项写回、单任务清理与清空全部统一按共享队尾入队，轮到执行时重读最新磁盘存储再应用变更并按 dirty 决定整库落盘，成功保持队列存活，失败向调用方保留原始拒绝并由共享链吸收错误续链",
            "行为：热更新后新旧 bundle 共用同一条失败项串行变更队列与共享队尾 Promise；任一 bundle 入队都等待共享队尾前序写入并链接新共享队尾，只有轮到当前操作且共享队尾归属有效时才允许重读磁盘、应用变更与落盘；成功后共享队列继续存活，失败时调用方仍收到原始拒绝，链侧错误被吸收以保持后续跨 bundle 变更存活；无效共享运行时、过期队尾与未知阶段拒绝执行；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanFailedItemsQueueSharedLifecycle1125ForTest 与对应 Hook（8 项：复用已有共享失败项写队列且缺失拒绝、无共享时创建共享队尾且已有拒绝重复创建、入队等待并链接共享队尾且无效共享拒绝、轮到且归属有效才允许重读应用落盘且过期队尾拒绝、成功保持共享存活、失败保留调用方原始拒绝、失败吸收链侧错误保持存活且无效共享拒绝结算、未知阶段拒绝全部动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1124",
        title: "块索引共享运行时与旧构建代次门控",
        body: [
            "自审问题：块索引存储的缓存对象、首次加载单飞 Promise、写盘串行队列、全局构建代次与任务代次都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 与新 bundle 各自加载或缓存不同块索引对象、各走一条写盘链，后写者覆盖先写者；新 bundle 清理任务或重置全部基线只递增自己那份代次，旧 bundle 正在异步哈希的构建返回后仍判定为当前代并把已清理的块索引写回复活",
            "实现：在 src/api/lan-sync.ts 新增 LanBlockIndexSharedRuntimePhase、LanBlockIndexSharedRuntimePlan、lanBlockIndexSharedRuntimeLifecyclePlan、lanBlockIndexSharedRuntimeLifecycle1124ForTest 与共享运行时 __syfeLanBlockIndexSharedRuntime；把块索引缓存、加载单飞、写盘队列尾 Promise、全局代次与任务代次 Map 提升到全局运行时，加载复用共享缓存与共享加载 Promise 且仅当前归属可提交缓存或清空加载引用，写盘按共享队尾顺序快照共享缓存并在失败时记录日志吸收错误保持队列存活，构建开始捕获共享代次且哈希返回与提交前按共享当前代校验，清理单任务递增共享任务代次，全量重置递增共享全局代次",
            "行为：热更新后新旧 bundle 共用同一份块索引缓存、同一加载单飞、同一条写盘队列与同一组构建重置代次；旧 bundle 的异步构建在清理或重置后立即放弃且不会写回复活索引，旧加载不能覆盖新缓存或清掉新加载引用，写盘按共享顺序快照最新共享缓存；无效共享运行时与未知阶段全部拒绝；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanBlockIndexSharedRuntimeLifecycle1124ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建共享状态、共享缓存复用与共享加载加入、仅当前加载归属可提交缓存与清引用、写盘入队等待并链接共享队尾且轮到有效才执行及无效共享过期队尾拒绝、写成功保持共享存活与失败记录日志吸收错误保持存活、捕获共享代次且仅当前代允许继续提交、清理递增共享任务代次与重置递增共享全局代次且未知阶段无效共享拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1123",
        title: "版本清单写盘共享运行时与旧写回续链门控",
        body: [
            "自审问题：文件历史版本清单的写盘队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 尚未完成的版本落盘保存或直接删除/清空/恢复变更与新 bundle 的版本清单写入落在两条互不等待的队列上，双方各自重读磁盘清单再整库写回，后完成者会覆盖另一方刚写入或刚删除的其他任务版本条目",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionStoreWriteSharedPhase、LanVersionStoreWriteSharedPlan、lanVersionStoreWriteSharedLifecyclePlan、lanVersionStoreWriteSharedLifecycle1123ForTest 与共享运行时 __syfeLanVersionStoreWriteRuntime；把版本清单写盘队列尾 Promise 提升到全局运行时，版本运行时落盘保存与直接变更统一等待共享队尾并链接新共享队尾，轮到执行前重新确认共享运行时可用，成功后保持队列存活，失败保留调用方原始拒绝并吸收链侧错误保持共享写盘队列存活",
            "行为：热更新后新旧 bundle 共用同一条版本清单写盘队列，版本落盘保存与直接删除/清空/恢复变更按共享队列顺序在轮到后重读最新磁盘清单再合并或整库保存，不再因跨 bundle 并发读改写互相覆盖其他任务的版本条目；未知共享运行时阶段与无效共享全部拒绝；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanVersionStoreWriteSharedLifecycle1123ForTest 与对应 Hook（8 项：复用已有共享写盘队列、无共享时新建共享队尾、入队等待共享队尾并链接新队尾且无效共享拒绝、轮到执行且共享有效才允许读改写与落盘、写成功保持共享队列存活、写失败保留调用方原始拒绝、失败吸收链侧错误保持共享队列存活且无效共享拒绝结算、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1122",
        title: "配置导入队列共享运行时与旧导入续链门控",
        body: [
            "自审问题：局域网同步配置备份导入的串行队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 尚未完成的配置导入与新 bundle 的导入落在两条互不等待的队列上，双方各自读取配置、合并备份补丁并写盘，后完成者可能覆盖新导入的配置，旧导入还可能在新导入提交后清空会话或重置基线",
            "实现：在 src/api/lan-sync-diagnostics.ts 新增 LanBackupApplySharedRuntimePhase、LanBackupApplySharedRuntimePlan、lanBackupApplySharedRuntimeLifecyclePlan、lanBackupApplySharedRuntimeLifecycle1122ForTest 与共享运行时 __syfeLanBackupApplyQueueRuntime；把配置导入串行队列尾 Promise 提升到全局运行时，解密解析后的导入任务统一排队等待共享队尾并链接新共享队尾，轮到执行前重新确认共享运行时可用，导入成功与失败都保持共享队列存活，失败由任务原始 Promise 向调用方抛错且链侧吸收错误",
            "行为：热更新后新旧 bundle 共用同一条配置导入队列，配置合并、先写盘再提交内存与清空网页会话、提交后缺失目录/标记任务基线重置按共享入队顺序串行执行，不再并发写盘或旧导入迟到覆盖新配置；导入失败保持内存配置与网页会话原样并把错误返回调用方，同时共享队列继续存活；无效共享运行时与未知阶段全部拒绝；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanBackupApplySharedRuntimeLifecycle1122ForTest 与对应 Hook（8 项：复用已有共享导入队列、无共享时新建共享队尾、导入入队等待共享队尾并链接新队尾且无效共享拒绝、轮到执行且共享有效才允许合并与写盘、导入成功保持共享队列存活、导入失败保留调用方原始拒绝、失败吸收链侧错误保持共享队列存活且无效共享拒绝结算、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1121",
        title: "收发状态写盘共享运行时与旧快照写入续链门控",
        body: [
            "自审问题：局域网收发状态的写盘串行队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 尚未结算的周期保存、发送进度保存或来源新增/移除严格写入与新 bundle 的收发状态写入落在两条互不等待的写盘链上，双方各自冻结快照并发写同一份收发状态文件，较早的慢写盘可能在较新的写盘之后完成并把新状态覆盖回旧快照",
            "实现：在 src/api/lan-transfer-watch.ts 新增 LanTransferPersistSharedRuntimePhase、LanTransferPersistSharedRuntimePlan、lanTransferPersistSharedRuntimeLifecyclePlan、lanTransferPersistSharedRuntimeLifecycle1121ForTest 与共享运行时 __syfeLanTransferStateWriteRuntime；把收发状态写盘链尾 Promise 提升到全局运行时，所有周期保存、发送进度保存与严格写入统一排队等待共享队尾并链接新共享队尾，轮到执行前重新确认共享运行时可用，入队时冻结的快照按共享顺序写入，成功后保持队列存活，失败记录日志并由链吸收且严格写入仍保留调用方原始拒绝",
            "行为：热更新后新旧 bundle 共用同一条收发状态写盘链，来源新增/移除、发送进度与周期保存按共享入队顺序依次写盘，不再因跨 bundle 两条写盘链并发落盘而让旧快照覆盖新状态；普通保存失败仅告警不向调用方抛错，来源操作严格写入失败仍向上抛错供回滚，两类失败均保持共享写盘队列存活；无效共享运行时与未知阶段全部拒绝；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTransferPersistSharedRuntimeLifecycle1121ForTest 与对应 Hook（8 项：复用已有共享写盘队列、无共享时新建共享队尾、入队等待共享队尾并链接新队尾且无效共享拒绝、轮到执行且共享有效才允许写入冻结快照、写盘成功保持共享队列存活、严格写入失败保留调用方原始拒绝并记录日志吸收错误保持队列存活、普通保存失败仅记录日志保持共享队列存活且无效共享拒绝结算、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1120",
        title: "待处理清单写队列共享运行时与旧写入续链门控",
        body: [
            "自审问题：待处理清单读改写串行队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 尚未结算的记录或清空操作与新 bundle 的待处理清单写入落在两条互不等待的队列上，双方各自读盘再整份写回，后完成者会覆盖另一方刚记录或刚清除的待处理快照；测试恢复也只等待私有队列，无法等待旧 bundle 的在途写入",
            "实现：在 src/api/lan-sync-need.ts 新增 LanNeedMutationSharedRuntimePhase、LanNeedMutationSharedRuntimePlan、lanNeedMutationSharedRuntimeLifecyclePlan、lanNeedMutationSharedRuntimeLifecycle1120ForTest 与共享运行时 __syfeLanNeedQueueRuntime；把待处理清单写队列尾 Promise 提升到全局运行时，记录、单任务清空与全部清空统一等待共享队尾并链接新的共享队尾，轮到执行前重新确认共享运行时可用，成功后保持队列存活，失败时保留调用方原始拒绝并吸收链侧错误保持共享队列存活，测试恢复等待共享当前队尾排空",
            "行为：热更新后新旧 bundle 共用同一条待处理清单写队列，运行快照记录、单任务清空与全部清空按共享队列顺序在轮到后重新读取磁盘最新存储再写回，不再因跨 bundle 并发读改写互相覆盖；测试恢复等待共享队列排空后再写回原始存储；无效共享运行时与未知阶段全部拒绝；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanNeedMutationSharedRuntimeLifecycle1120ForTest 与对应 Hook（8 项：复用已有共享写队列、无共享时新建共享队尾、入队等待共享队尾并链接新队尾且无效共享拒绝、轮到执行且共享有效才允许读写、写成功保持共享队列存活、写失败保留调用方原始拒绝、失败吸收链侧错误保持队列存活且无效共享拒绝结算、测试恢复等待当前共享队尾且旧队尾与无效共享拒绝恢复及未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1119",
        title: "健康刷新共享运行时与旧代结果门控",
        body: [
            "自审问题：文件夹健康状态的缓存、25 秒节流时间、在途刷新 Promise 与刷新代次都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 尚未完成的文件夹检查与新 bundle 的刷新各开一条在途任务，旧检查完成后仍会把过期结果写入本地存储并派发事件，新 bundle 的清理也递增不了旧 bundle 的代次，无法作废旧代发布",
            "实现：在 src/api/lan-sync-health.ts 新增 LanHealthSharedRuntimePhase、LanHealthSharedRuntimePlan、lanHealthSharedRuntimeLifecyclePlan、lanHealthSharedRuntimeLifecycle1119ForTest 与共享运行时 __syfeLanHealthSharedRuntime；把健康缓存、节流时间、在途刷新 Promise 与刷新代次提升到全局运行时，非强制刷新复用共享节流判断并加入共享在途 Promise，强制刷新递增共享代次作废旧代，每项检查返回后按共享代次决定继续或放弃，仅当前代允许发布健康状态与更新共享节流时间，收尾仅当前共享在途持有者清空引用",
            "行为：热更新后新旧 bundle 共用同一健康缓存、同一节流时间、同一在途刷新与同一刷新代次；旧代检查返回后不再继续剩余任务、不能发布过期健康结果或覆盖共享节流时间，其收尾也不会清空新代在途引用；清理递增共享代次、分离共享在途引用并重置共享缓存与节流时间；无效共享运行时与未知阶段全部拒绝；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanHealthSharedRuntimeLifecycle1119ForTest 与对应 Hook（8 项：复用已有共享健康运行时、无共享时新建共享状态、空闲开启新代登记共享在途且无效共享拒绝、已有共享在途非强制刷新加入、强制刷新开启新共享代次并作废旧代、仅共享当前代允许继续循环、仅共享当前代允许发布并更新节流时间、收尾仅共享当前代清空引用且清理递增代次分离并重置及无效共享与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1118",
        title: "忽略删除标记写队列共享运行时与旧写入续链门控",
        body: [
            "自审问题：已忽略对端删除标记的串行写队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 尚未结算的标记提交与新 bundle 的标记提交或面板移除清空落在两条互不等待的写队列上，双方各自读盘再整份写回，后完成者会覆盖另一方刚写入或刚移除的标记",
            "实现：在 src/api/lan-sync-ignored-deletes.ts 新增 LanIgnoredDeleteQueueSharedRuntimePhase、LanIgnoredDeleteQueueSharedPlan、lanIgnoredDeleteQueueSharedRuntimeLifecyclePlan、lanIgnoredDeleteQueueSharedRuntimeLifecycle1118ForTest 与共享运行时 __syfeLanIgnoredDeleteQueueRuntime；把写队列尾 Promise 提升到全局运行时，入队统一等待共享队尾并链接新的共享队尾，轮到执行前重新确认共享运行时可用，成功后保持队列存活，失败时保留调用方原始拒绝并吸收链侧错误保持共享队列存活",
            "行为：热更新后新旧 bundle 共用同一条忽略删除标记写队列，标记增量合并、单条移除与清空操作按共享队列顺序执行，轮到后都重新读取磁盘最新存储再合并写回，不再因跨 bundle 并发读改写互相覆盖；未知共享运行时阶段全部拒绝，无效共享运行时拒绝入队与结算；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanIgnoredDeleteQueueSharedRuntimeLifecycle1118ForTest 与对应 Hook（8 项：复用已有共享写队列、无共享时新建共享队尾、入队等待共享队尾并链接新队尾且无效共享拒绝、轮到执行且共享有效才允许读写、写成功保持共享队列存活、写失败保留调用方原始拒绝、失败吸收链侧错误保持队列存活且无效共享拒绝结算、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1117",
        title: "同步记录历史缓存与写队列共享运行时及旧加载门控",
        body: [
            "自审问题：同步记录历史的缓存数组、缓存归属插件、加载单飞 Promise、加载归属插件与串行写队列都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 已排队的同步收尾写任务与新 bundle 的写任务落在两条互不等待的写队列上，双方各自读取旧历史后整份写回本地存储，后完成者会覆盖另一方的同步记录；新旧 bundle 也各自读盘与建立缓存，旧加载迟到提交会用过期数组覆盖新缓存",
            "实现：在 src/api/lan-diagnostics.ts 新增 LanRunStoreSharedRuntimePhase、LanRunStoreSharedRuntimePlan、lanRunStoreSharedRuntimeLifecyclePlan、lanRunStoreSharedRuntimeLifecycle1117ForTest 与共享运行时 __syfeLanRunStoreRuntime；把历史缓存、缓存归属插件、加载单飞、加载归属插件、串行写队列与共享加载代次提升到全局运行时，历史加载统一复用共享缓存与共享加载单飞，磁盘加载提交仅在捕获的共享加载代次未变且共享缓存尚未建立时生效，加载收尾仅仍持有共享加载 Promise 所有权时清空引用，记录与清空任务在同一条共享写队列上串行并按共享最新缓存快照写盘",
            "行为：热更新后新旧 bundle 共用同一历史缓存、同一加载单飞与同一条串行写队列，旧 bundle 已入队的同步记录与新 bundle 期间产生的记录按共享链顺序依次基于最新缓存前置插入，不再后写覆盖先写；旧加载因共享加载代次变化或缓存已建立不能提交过期数组，加载 finally 不会清新加载引用，写操作成功后共享队列继续存活，失败保留调用方原始拒绝且队列继续存活；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanRunStoreSharedRuntimeLifecycle1117ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建历史缓存加载单飞与写队列状态、加载入口允许复用共享缓存与加载单飞且无效共享拒绝、磁盘加载提交仅当前共享加载代次且旧代拒绝覆盖、加载收尾仅当前共享 Promise 所有权且旧加载不得清新加载、记录或清空入队等待共享链并快照最新缓存且无效共享拒绝、写成功队列存活与失败保留原始拒绝队列存活、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1116",
        title: "定时全量重扫调度表与回调共享运行时及旧调度门控",
        body: [
            "自审问题：定时全量重扫的调度表 Map 与调度代次都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 持有的重扫定时器继续按旧 plugin 闭包触发，新 bundle 的调度表却是空表，停止自动同步也只能清理新 bundle 的空表，旧定时器会继续重扫、读写旧宿主配置，甚至与新 bundle 重建的同任务定时器同时触发形成双重重扫",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanRescanSchedulesPhase、LanRescanSchedulesPlan、lanRescanSchedulesLifecyclePlan、lanRescanSchedulesLifecycle1116ForTest 与共享运行时 __syfeLanRescanSchedulesRuntime；把定时重扫调度表与调度代次提升到全局运行时，同步调度统一读写共享调度表并按 1059 计划清理旧定时器、重建新 plugin 闭包；每个定时器回调携带本次调度对象与代次，触发前校验共享调度表仍持有该对象且代次未变，异步重扫返回后的状态更新与续期同样校验，清空调度清理共享表全部定时器并推进代次",
            "行为：热更新后新旧 bundle 共用同一重扫调度表与调度代次，新 bundle 同步调度会替换旧 plugin 调度并清理旧定时器，旧调度回调与旧异步重扫链因调度对象或代次失配静默失效，不再用旧 plugin 读写配置或与新调度重复重扫；当前调度对象且代次匹配的定时回调清槽后正常重扫并按新配置续期，清空自动同步清理共享表并推进代次使所有旧调度失效；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanRescanSchedulesLifecycle1116ForTest 与对应 Hook（8 项：复用已有共享调度运行时、无共享时新建调度表与代次、同步调度允许操作共享表且无效共享拒绝、当前代允许安装调度定时器旧代拒绝、当前调度对象定时回调清槽触发重扫且旧调度旧代拒绝、异步返回仅当前调度对象与代次允许继续更新续期旧调度旧代拒绝、清空调度清理共享表并推进代次且无效共享拒绝、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1115",
        title: "自动同步双定时器与启动代次共享运行时及旧回调门控",
        body: [
            "自审问题：自动同步的 15 秒周期检查定时器、20 秒启动首轮检查定时器与启动代次都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 的周期定时器与启动首轮定时器仍继续触发，旧启动链的地址刷新、服务端启动与实时监听异步收尾也按旧代次继续执行，新 bundle 启动自动同步后会出现双周期定时器重复扫描、重复启动服务端与实时监听，旧闭包还会带着旧 plugin 实例写入配置",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanAutoSyncTimersPhase、LanAutoSyncTimersPlan、lanAutoSyncTimersLifecyclePlan、lanAutoSyncTimersLifecycle1115ForTest 与共享运行时 __syfeLanAutoSyncTimersRuntime；把周期检查定时器句柄、启动首轮检查定时器句柄与启动代次提升到全局运行时，两个定时回调均需同时通过共享句柄归属与共享代次校验，启动在共享运行时推进代次并安装周期检查定时器，启动首轮与周期检查安装均校验当前代次，停止清理共享启动定时器与共享周期定时器并推进代次",
            "行为：热更新后新旧 bundle 共用同一周期检查定时器、同一启动首轮定时器与同一代次，新 bundle 启动自动同步先停止旧共享定时器并推进代次，旧 bundle 已排队的定时回调与旧启动异步链因代次失配静默失效，不会重复扫描或重复启动服务端与实时监听；当前代且句柄匹配的启动首轮回调清槽并触发检查，周期回调按共享句柄与代次触发自动检查；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAutoSyncTimersLifecycle1115ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、启动推进代次并允许安装周期定时器、当前代安装启动首轮定时器且旧代拒绝、当前代安装周期定时器且旧代拒绝、启动首轮回调清槽触发且旧句柄旧代拒绝、周期回调触发且旧句柄旧代拒绝、停止清理两个共享定时器推进代次且无效共享与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1114",
        title: "删除墓碑状态缓存与保存链共享运行时及旧回调门控",
        body: [
            "自审问题：删除墓碑的存储缓存、加载单飞、存储代次、900ms 防抖保存定时器、归属插件与串行保存链都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 的保存定时器与旧保存链仍持有旧缓存与旧存储代次，新 bundle 重新加载并写入新墓碑后，旧定时回调或旧保存链会按过期缓存整份写回，覆盖新墓碑记录，旧在途加载也无法感知新 bundle 的清空代次",
            "实现：在 src/api/lan-sync-tombstones.ts 新增 LanTombstoneSharedRuntimePhase、LanTombstoneSharedRuntimePlan、lanTombstoneSharedRuntimeLifecyclePlan、lanTombstoneSharedRuntimeLifecycle1114ForTest 与共享运行时 __syfeLanTombstoneRuntime；把存储缓存、加载单飞、存储代次、保存定时器句柄、归属插件、串行保存链与共享代次提升到全局运行时，旧保存定时回调需同时通过共享句柄归属、共享代次与存储代次校验，清空取消共享定时器、推进存储代次与共享代次并重置共享缓存，排队任务执行时按共享当前缓存生成快照",
            "行为：热更新后新旧 bundle 共用同一墓碑缓存、同一加载单飞、同一防抖保存定时器与同一条串行保存链，旧句柄或旧代定时回调静默失效，不会用旧快照覆盖新墓碑，旧在途加载因共享存储代次变化不能提交过期结果；当前代定时器触发正常清槽并入链落盘，重复调度沿用已有定时器并更新归属插件，清空等待共享保存链后仅当前存储代次写盘；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTombstoneSharedRuntimeLifecycle1114ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、无定时器时允许调度并记录插件、已有定时器复用并更新插件、当前代句柄匹配回调清槽触发落盘、旧句柄旧代回调拒绝、清空取消定时器推进存储代次与共享代次并重置缓存、清空写盘等待共享链且仅当前代写盘与任务快照最新缓存失败续链及未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1113",
        title: "协作客户端状态与保存链共享运行时及旧写回门控",
        body: [
            "自审问题：实时协作客户端的内存状态缓存、状态加载单飞、450ms 防抖保存定时器、归属插件与串行保存链都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 已排队的保存定时器与旧保存链仍持有旧状态快照，新 bundle 从本地存储加载状态并写入新的待发操作后，旧保存链或迟到定时器会整份写回覆盖新状态文件，丢失新 bundle 期间产生的待发操作",
            "实现：在 src/api/lan-sync-collab.ts 新增 LanCollabClientSaveTimerPhase、LanCollabClientSaveTimerPlan、lanCollabClientSaveTimerLifecyclePlan、lanCollabClientSaveTimerLifecycle1113ForTest 与共享运行时 __syfeLanCollabClientStateRuntime；把客户端状态缓存、加载单飞、保存定时器句柄、归属插件、串行保存链与共享代次提升到全局运行时，旧 bundle 的保存定时回调需同时通过共享定时器句柄归属与共享代次校验，显式 flush 取消共享定时器并推进代次，排队任务执行时快照共享最新状态，失败吸收后保持共享保存链存活并保留调用方原始拒绝",
            "行为：热更新后新旧 bundle 共用同一份协作客户端状态、同一加载单飞、同一防抖保存定时器与同一条串行保存链，旧句柄或旧代定时回调静默失效，不会用旧快照覆盖新待发队列；当前代定时器触发正常清槽并入链落盘，重复调度沿用已有定时器并更新归属插件，显式 flush 立即落盘并等待共享链；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanCollabClientSaveTimerLifecycle1113ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、无定时器时允许调度并记录插件、已有定时器复用并更新插件、当前代句柄匹配回调清槽落盘、旧句柄旧代回调拒绝、显式 flush 清定时器推进代次等待共享链、排队任务快照最新状态且失败续链与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1112",
        title: "持久统计缓存与延迟落盘定时器共享运行时及旧写回门控",
        body: [
            "自审问题：持久统计的缓存对象、脏标记与延迟落盘定时器句柄都是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 已设置的延迟落盘定时器继续指向旧缓存，新 bundle 重新从本地存储加载并合并新统计，旧定时器触发后会把过期缓存整份写回本地存储，覆盖新 bundle 期间新增的设备与文件夹统计",
            "实现：在 src/api/lan-sync-peer-stats.ts 新增 LanPeerStatsFlushPhase、LanPeerStatsFlushPlan、lanPeerStatsFlushLifecyclePlan、lanPeerStatsFlushLifecycle1112ForTest 与共享运行时 __syfeLanPeerStatsRuntime；把统计缓存、脏标记、延迟落盘定时器句柄与共享代次提升到全局运行时，旧 bundle 已排队的回调需同时通过句柄归属与共享代次校验才会写入并通知，重复调度被共享槽位抑制，重置与恢复推进共享代次并作废旧回调",
            "行为：热更新后新旧 bundle 合并同一份统计缓存与同一延迟落盘定时器，旧 bundle 过期回调静默不写回不通知，不会用旧缓存覆盖新数据；当前代定时器触发正常清槽、写入并通知，立即 flush 清理定时器后同步写入，重置与恢复清理定时器、推进代次并清空脏标记；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanPeerStatsFlushLifecycle1112ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、无定时器时允许调度、已有定时器重复调度抑制、当前代句柄匹配回调清槽写入与通知、旧句柄旧代回调拒绝写入通知、立即 flush 清定时器不重建、重置推进代次清空缓存脏标记与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1111",
        title: "版本通知通道订阅与心跳共享运行时及旧连接门控",
        body: [
            "自审问题：版本通知通道的订阅连接集合与心跳定时器句柄都是单 bundle 私有变量；插件热更新或一键局域网更新后，新 bundle 调用停止通道只清空自己的集合与空句柄，旧 bundle 仍持有着已建立的 WebSocket 订阅连接和旧心跳定时器，客户端挂在旧实例上继续收到心跳而不能在服务端停止时被主动断开，旧心跳也会持续运行泄漏",
            "实现：在 src/api/lan-sync-revision.ts 新增 LanRevisionSocketsPhase、LanRevisionSocketsPlan、lanRevisionSocketsLifecyclePlan、lanRevisionSocketsLifecycle1111ForTest 与共享运行时 __syfeLanRevisionSocketsRuntime；把订阅连接集合、心跳定时器句柄与共享代次提升到全局运行时，停止通道推进共享代次并无条件关闭全部旧连接、清空订阅集合与心跳定时器",
            "行为：热更新后新 bundle 停止通道能关闭旧 bundle 仍持有的订阅连接并清除旧心跳；旧 bundle 的断开回调、广播与心跳回调因共享代次过期而静默，不会清理或覆盖新 bundle 订阅状态，当前代订阅、断开清理、广播与心跳按原语义工作；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanRevisionSocketsLifecycle1111ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、停止通道无条件关闭旧连接清心跳推进代次、当前代登记订阅、旧代登记断开广播拒绝、当前代心跳发送并清理过期连接与空订阅停心跳、旧句柄旧代心跳拒绝、当前代订阅断开清理日志与广播剪除失效订阅及未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1110",
        title: "审计日志异步写入队列共享运行时与跨 bundle 续链门控",
        body: [
            "自审问题：同步事件审计异步写入的串行队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新后，旧 bundle 已排队的审计写入仍在执行，新 bundle 的队列尾从已解决 Promise 重新开始，新旧 bundle 会并发向同一审计日志文件追加与轮转，可能打乱 JSONL 顺序或丢失轮转前的行",
            "实现：在 src/api/lan-sync-events.ts 新增 LanSyncAuditQueuePhase、LanSyncAuditQueuePlan、lanSyncAuditQueueLifecyclePlan 与 lanSyncAuditQueueLifecycle1110ForTest；把审计写入队列尾 Promise 提升到全局共享运行时 __syfeLanSyncAuditQueueRuntime；入队时等待共享队列尾的前序写入完成后再执行，无论前序成功或失败都继续执行后续写入，成功或失败都保持共享队列尾存活，flushLanSyncAudit 按共享队列尾轮询等待跨 bundle 入队完成",
            "行为：热更新后新旧 bundle 的审计写入共用同一条串行链，写入与轮转保持顺序不并发，前序失败不阻塞后续写入，调用方仍保留各自的原始结果或错误；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanSyncAuditQueueLifecycle1110ForTest 与对应 Hook（8 项：复用已有共享队列运行时、无共享时新建、直接入队替换队列尾、等待前序并替换队列尾、前序成功继续执行、前序失败仍继续执行、写入成功保留结果并保持队列存活、写入失败保留错误并保持队列存活与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1109",
        title: "自动连接四个定时器共享运行时与旧回调门控",
        body: [
            "自审问题：自动连接的周期检查、启动延时、隧道重试与代理补扫四个定时器句柄都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 调用停止/启动只清理自己的空句柄，旧 bundle 已设置的周期定时器与延时回调仍会触发并重复探测服务端、重启发现、重连隧道或调度重试",
            "实现：在 src/api/lan-sync-autoconnect.ts 新增 LanAutoConnectTimerPhase、LanAutoConnectTimerPlan、lanAutoConnectTimerLifecyclePlan、lanAutoConnectTimerLifecycle1109ForTest 与共享运行时 __syfeLanAutoConnectTimersRuntime；四个定时器句柄与共享代次统一放入全局运行时，启动/停止清空全部槽位并推进共享代次，各回调与重试续排用句柄匹配和共享代次双重门控",
            "行为：热更新后新 bundle 启动或停止会清掉旧 bundle 的定时器并使其在途异步与续排静默，旧回调即使已排队也不会执行、清理或覆盖新定时器；当前代回调正常执行并清理对应槽位并保留跨 bundle 共享队列语义；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAutoConnectTimerLifecycle1109ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、启动停止清槽并推进代次、启动延时回调执行、旧句柄旧代停止后拒绝、周期与重试及补扫回调执行、旧代续排拒绝、手动触发仅取消当前启动定时器与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1108",
        title: "过期临时清理串行队列共享运行时与失败续链门控",
        body: [
            "自审问题：过期临时清理的串行队列尾 Promise 是单 bundle 私有变量；插件热更新或一键局域网更新时旧 bundle 已排队的清理任务仍在执行，新 bundle 的队列尾从已解决 Promise 重新开始，新 bundle 触发的周期清理、接收面板清理或开机恢复清理会与旧任务并发扫描同一接收目录，可能重复删除或统计同一临时产物",
            "实现：在 src/api/lan-sync-temp.ts 新增 LanTempCleanupQueuePhase、LanTempCleanupQueuePlan、lanTempCleanupQueueLifecyclePlan 与 lanTempCleanupQueueLifecycle1108ForTest；把清理队列尾 Promise 提升到全局共享运行时 __syfeLanTempCleanupQueueRuntime；入队时等待共享队列尾的前序任务完成后再执行，无论前序成功或失败都继续执行后续任务，任务成功或失败都保持共享队列尾存活并把原始结果或错误返回调用方",
            "行为：同一或热更新后的 bundle 共享同一条清理串行链，新 bundle 的清理任务排在旧 bundle 在途清理之后，不会并发扫描与重复删除，前序失败不阻塞后续清理，调用方仍收到各自的原始结果或错误；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTempCleanupQueueLifecycle1108ForTest 与对应 Hook（8 项：复用已有共享队列运行时、无共享时新建、直接入队替换队列尾、等待前序并替换队列尾、前序成功继续执行、前序失败仍继续执行、任务成功返回结果并保持队列存活、任务失败保留错误并保持队列存活与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1107",
        title: "临时产物周期清理定时器共享运行时与旧回调门控",
        body: [
            "自审问题：运行期周期清理过期临时产物的小时级定时器与代次都是单 bundle 私有变量；插件热更新或一键局域网更新后新 bundle 重新启动服务会再建一个周期清理定时器，旧 bundle 的定时器仍按小时触发且无法被停止服务或监听关闭取消，两个清理任务可能并发扫描同一临时目录，旧清理完成回调还会继续记录结果与续排",
            "实现：在 src/api/lan-sync.ts 新增 LanTempPeriodicCleanupPhase、LanTempPeriodicCleanupPlan、lanTempPeriodicCleanupLifecyclePlan 与 lanTempPeriodicCleanupLifecycle1107ForTest；把周期清理定时器与代次提升到全局共享运行时 __syfeLanTempPeriodicCleanupRuntime；停止或重新启动周期清理时取消共享定时器并递增共享代次；定时器回调校验自身仍是当前共享定时器且代次存活才清引用并执行清理，清理完成仅当前代次记录结果并重新排下一次，旧回调与过期完成结果直接忽略；同步修正旧周期清理测试对单 bundle 定时器变量的直接引用并保留原有断言",
            "行为：同一或热更新后的 bundle 共享同一小时级清理定时器与代次，新 bundle 启动服务时替换旧定时器，停止服务或监听关闭可取消旧 bundle 遗留定时器，在途旧清理结果不再记录也不续排；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanTempPeriodicCleanupLifecycle1107ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、停止取消定时器并递增代次、启动登记定时器、当前回调清引用并清理、旧回调忽略、完成仅当前代次记录结果并续排与过期结果忽略、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1106",
        title: "隧道客户端进度查询定时器共享运行时与旧连接清理门控",
        body: [
            "自审问题：隧道客户端连接成功后的进度查询周期定时器是单 bundle 私有变量；插件热更新或一键局域网更新后旧 bundle 的 2 秒定时器不会被新 bundle 的重新初始化与停止隧道清掉，旧连接关闭清理还可能误清掉新连接刚启动的定时器，导致重复轮询进度或停止后仍有残留定时器继续执行",
            "实现：在 src/api/lan-sync-agent.ts 新增 LanAgentProgressQueryPhase、LanAgentProgressQueryPlan、lanAgentProgressQueryLifecyclePlan 与 lanAgentProgressQueryLifecycle1106ForTest；共用共享连接状态 __syfeLanAgentConn 增加进度定时器、归属令牌与代次字段并兼容旧对象补齐；连接打开时空闲才递增代次、立即查询一次并按 2 秒创建定时器，已有定时器不重复启动；定时器回调须同时满足仍是当前共享定时器、当前连接令牌与当前代次才查询；连接清理仅当前令牌可清定时器并递增代次，旧连接清理直接忽略；停止隧道无条件取消共享定时器并递增代次",
            "行为：同一或热更新后的 bundle 共享同一进度查询定时器，停止隧道或重新初始化可清掉旧 bundle 遗留定时器，旧连接迟到清理不会误清新连接定时器；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanAgentProgressQueryLifecycle1106ForTest 与对应 Hook（8 项：复用已有共享连接状态、无共享时新建、空闲启动定时器并立即查询、重复启动忽略、当前回调查询、旧回调忽略、当前连接清理取消并递增代次、旧连接清理忽略及停止清理与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1105",
        title: "互传 HTTPS 旁路共享运行时与停止回收门控",
        body: [
            "自审问题：互传 HTTPS/mTLS 旁路的服务实例、端口、属主插件、自动重启定时器与退避延迟、重启代次都是单 bundle 私有；插件热更新或一键局域网更新后新 bundle 看不到旧旁路服务，停止服务无法关闭旧监听与回收旧连接，再次启动会因端口被占用而失败，旧定时器也可能清掉新定时器并触发旧 bundle 重启链路",
            "实现：在 src/api/lan-sync.ts 新增 LanLocalSendHttpsRuntimePhase、LanLocalSendHttpsRuntimePlan、lanLocalSendHttpsRuntimeLifecyclePlan 与 lanLocalSendHttpsRuntimeLifecycle1105ForTest；把 HTTPS 旁路服务实例、端口、属主、自动重启定时器、退避延迟、定时器注入与重启代次提升到全局共享运行时 __syfeLocalSendHttpsRuntime；新 bundle 初始化复用既有共享运行时，停止服务按共享运行时代次取消旧定时器并关闭旧服务，自动重启定时器已有共享定时器时复用，回调校验自身仍是当前共享定时器才清理并触发重启，旧定时器回调与旧服务关闭事件直接忽略",
            "行为：同一或热更新后的 bundle 共享同一 HTTPS 旁路服务与重启代次，停服/重启能回收旧监听与旧定时器，不重复绑定端口，旧回调不干扰新定时器；同步修正旧测试对单 bundle 变量的直接引用并保留原有断言；复核三份只读参考仓库本地版本无新增可迁移提交",
            "测试与范围：新增 lanLocalSendHttpsRuntimeLifecycle1105ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、无定时器时启动、已有定时器复用、当前定时器回调清理并重启、旧定时器回调忽略、停止取消定时器并重置属主与延迟、旧服务关闭忽略与当前服务关闭继续及未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1104",
        title: "协作房间共享运行时与定时器归属门控",
        body: [
            "自审问题：实时协作服务端房间存储的实例、已加载标记、加载 Promise、防抖定时器与保存链都是单 bundle 私有；插件热更新或一键局域网更新后新 bundle 会重建空协作存储再次读盘，旧 bundle 中尚未落盘的操作与待保存修订丢失，旧定时器与新定时器可能同时保存不同保存链快照，定时器已被 flush 取消却被已排队的旧回调清掉新定时器引用",
            "实现：在 src/api/lan-sync.ts 新增 LanCollabVaultSharedPhase、LanCollabVaultSharedPlan、lanCollabVaultSharedLifecyclePlan 与 lanCollabVaultSharedLifecycle1104ForTest；把协作房间存储实例、加载状态、防抖定时器与保存链提升到全局共享状态 __syfeLanCollabVaultRuntime，新 bundle 求值时复用既有运行时并把旧存储对象原型升级到当前类方法，保留未落盘操作与修订号；加载改为已加载直接返回、有在途加载加入同一 Promise、否则开始读盘；调度发现共享定时器已存在时复用不重复启动；定时器回调校验自身仍是当前共享定时器才清理并入队，旧回调不清新定时器不入队；flush 取消共享待触发定时器后排队保存",
            "行为：同一或重载后的 bundle 共享同一协作存储与串行保存链，待保存修订不会被新 bundle 的空存储覆盖，加载只读盘一次；热更新期间定时器触发仍消费共享存储当前状态并只入队一次，flush 始终保存共享存储最新修订；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanCollabVaultSharedLifecycle1104ForTest 与对应 Hook（8 项：复用已有共享运行时、无共享时新建、已加载直接返回、加入在途加载、开始读盘、共享定时器复用与新建、定时器归属过滤旧回调、加载完成及 flush 取消定时器入队和未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1103",
        title: "基线路由范围存储跨 bundle 队列与所有权门控",
        body: [
            "自审问题：基线路由范围存储（记录任务对应的本机根与远端身份）的缓存、加载单飞与写队列仍局限在单个 bundle 内，没有与 0.6.1101 基线主存储一致的所有权和共享队列；插件热更新后旧 bundle 排队中的范围保存仍会执行并覆盖新范围，旧写入尚未完成时新 bundle 读取也可能拿到旧文件，随后导致任务根或远端身份不匹配而误重置基线",
            "实现：在 src/api/lan-sync.ts 新增 LanBaselineScopePersistPhase、LanBaselineScopePersistPlan、lanBaselineScopePersistLifecyclePlan 与 lanBaselineScopePersistLifecycle1103ForTest；把范围写队列与所属 bundle 所有权令牌提升到全局共享状态 __syfeLanBaselineScopePersistState，新 bundle 求值时立即接管所有权；范围加载前先等待共享写队列排空再读盘，仅当前所有者可把保存请求排入共享队列；写任务轮到执行时再次校验所有权，通过后才深拷当前范围缓存落盘，旧 bundle 已排队任务直接跳过；成功与失败均保持共享队列存活，失败记录日志",
            "行为：同一 bundle 内范围保存仍串行并携带执行时最新范围缓存，保存失败不阻断后续清理或保存；热更新后旧 bundle 尚未执行的范围写入不会覆盖新范围，已开始的写入完成后新 bundle 才读取磁盘，避免任务根/远端身份记录倒退；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanBaselineScopePersistLifecycle1103ForTest 与对应 Hook（8 项：加载等待共享写队列后读盘、当前所有者保存排队、旧 bundle 保存不入队、所有者执行时快照当前范围缓存、旧 bundle 排队任务执行跳过、成功保持队列、失败记录日志保持队列、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1102",
        title: "对端扫描进度轮询单飞与迟到响应门控",
        body: [
            "自审问题：同步扫描阶段对隧道对端 /scan-state 的进度轮询直接用 setInterval 启动无保护的异步请求，没有在途单飞与关闭/取消门控；隧道较慢时每 1.5 秒叠加一个状态查询，响应迟到会持续调 scanRemote 覆盖已完成的清单进度，任务结束或取消后旧响应仍写进度，查询失败还会产生未捕获异常；取消信号触发后定时器也要等 remote.list 返回才清理",
            "实现：在 src/api/lan-sync.ts 新增 LanRemoteScanPollPhase、LanRemoteScanPollPlan、lanRemoteScanPollLifecyclePlan 与 lanRemoteScanPollLifecycle1102ForTest；对端进度轮询改为局部 pollState 跟踪关闭标记、在途标记与定时器，每次触发先经计划校验当前轮询开放、无在途查询且未取消才发起请求并置在途；响应返回后再次校验开放、在途与取消状态，通过才清在途并按需应用扫描目录/文件数，关闭或取消后的迟到响应静默丢弃；异常统一捕获，活跃在途失败清在途供后续定时重试，不向外抛错；轮询关闭或 signal 中止时立即停定时器、清在途并移除监听",
            "行为：正常隧道对端扫描时仍每 1.5 秒最多一个 /scan-state 查询并节流刷新“扫描对端 N 个文件 · 目录”，慢请求期间不叠加堆积；清理完成后不再收到迟到的扫描进度覆盖，取消任务时轮询立即停止且失败请求无未处理拒绝；无 scanState 的普通对端保持原有每 2 秒等待提示并受同一关闭/取消门控约束；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanRemoteScanPollLifecycle1102ForTest 与对应 Hook（8 项：空闲开放触发发起并置在途、在途时拒绝叠加、关闭或取消不发起、有效响应应用进度并清在途、迟到响应不应用不改状态、活跃在途失败清在途吞错、非活跃失败不清理但吞错、关闭活跃轮询停定时器清在途并标记关闭及重复关闭未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1101",
        title: "同步基线持久化定时器与跨 bundle 写队列门控",
        body: [
            "自审问题：同步基线持久化的节流定时器、写入链和所有权都只在单个 bundle 内可见，队列在入队时就把 baselineCache 序列化成快照；插件热更新或一键局域网更新后，旧 bundle 的遗留定时器仍会触发并把旧内存基线写回磁盘，旧写入链尚未完成时新 bundle 也读不到最新基线，排队期间发生的基线更新还可能被较早快照覆盖，造成基线条目倒退并引发重复冲突或误判删除",
            "实现：在 src/api/lan-sync.ts 新增 LanBaselinePersistPhase、LanBaselinePersistPlan、lanBaselinePersistLifecyclePlan 与 lanBaselinePersistLifecycle1101ForTest；把基线写队列、节流定时器及所属 bundle 令牌提升到全局共享状态 __syfeLanBaselinePersistState，每个 bundle 求值时立即接管所有权并取消失效旧定时器；调度仅在当前所有者下布置，自身定时器保持防抖，其他 bundle 遗留定时器被取消重建；定时器触发与写任务执行前均复查所有权，执行时才序列化当前基线缓存；加载基线前先等待共享写队列排空再读盘，旧 bundle 排队任务因失去所有权直接跳过不落盘",
            "行为：同一 bundle 内连续变更仍按 800ms 节流合并并在轮到写盘时取得最新基线快照，保存失败记录日志且共享队列继续存活不阻断后续保存或清理；热更新后旧 bundle 定时器与排队写入不再覆盖新基线，新 bundle 首次读取可拿到前序写入完成后的最新数据；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanBaselinePersistLifecycle1101ForTest 与对应 Hook（8 项：无定时器布置新定时器、自身定时器保留防抖、新所有者取消旧 bundle 定时器重建、非所有者调度拒绝、当前所有者当前定时器触发入队、旧或已被替换定时器不入队不清理、仅所有者执行时快照当前缓存写盘、成功失败保持队列存活及未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1100",
        title: "进度桥轮询异步代次与所有权门控",
        body: [
            "自审问题：服务端 agent 进度桥轮询用单个布尔标记控制单飞并在 6 秒后允许接管，但没有代次与当前轮询所有权校验；服务停止、重启或新轮询接管后，旧轮询的 fetch 返回仍会继续读写进度缓存并推送过期进度，旧轮询 finally 还会把新轮询的占用标记清掉，导致多轮并发轮询、重复推送或完成态错乱；手机端主动查询在异步返回后同样可能把旧结果写回已清空或已重启的缓存",
            "实现：在 src/api/lan-sync.ts 新增 LanAgentProgressPollPhase、LanAgentProgressPollPlan、lanAgentProgressPollLifecyclePlan 与 lanAgentProgressPollLifecycle1100ForTest；进度桥新增 agentProgressBridgeEpoch 与每次轮询唯一 owning token/取消控制器，停止时递增代次并中止在途请求清空所有权，接管时先中止旧控制器再登记新 token；轮询启动、响应、读取响应体、应用缓存与推送、收尾均按代次、当前 token 与取消信号门控，旧轮询不再写状态不推送也不释放新轮询占用；主动快照查询在 fetch/json 返回后同样校验代次",
            "行为：当前轮询仍按原节奏每 1 秒拉取 daemon 进度、相同进度每 5 秒补发、完成时发送 final 摘要；停止/重启进度桥或超过 6 秒新轮询接管后，旧请求立即中止且其迟到响应静默丢弃，不再污染新进度状态，也不会出现旧轮询清掉新轮询占用导致并发轮询；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanAgentProgressPollLifecycle1100ForTest 与对应 Hook（8 项：启动允许请求不写状态、响应阶段允许读取、应用阶段允许写缓存推进度、旧代次响应与应用拒绝、新轮询接管后旧轮询拒绝、取消后不请求不应用、收尾当前所有权允许清理、停止或被接管收尾不清理新所有权且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1099",
        title: "设备隧道转发超时连接终止与关闭通知单次门控",
        body: [
            "自审问题：设备隧道转发请求超时后仅销毁底层 socket 并把连接 alive 直接置为 false，随后 socket close 触发的 destroy 因 alive 已为 false 直接返回，onClose 不会执行；注册表里的旧 agent 条目要等下一次心跳扫描才删除，同一 agent 上其余挂起转发请求也得不到断开拒绝而只能各自等超时，心跳清理对 alive=false 条目同样无法补触发 onClose",
            "实现：在 src/api/lan-sync-agent.ts 新增 LanAgentConnCloseTrigger、LanAgentConnClosePlan、lanAgentConnCloseLifecyclePlan 与 lanAgentConnCloseLifecycle1099ForTest；WsServerConn 增加按计划执行的 terminate 超时终止入口，close 与 socket close/error/end 统一经 destroy 按触发来源执行单次清理，已断开连接重复触发直接忽略；转发超时改调 conn.terminate()，同步标记断开、销毁套接字、触发一次 onClose 删除注册表条目并立即拒绝该 agent 其余挂起请求",
            "行为：设备隧道正常连接、转发、超时后断开重连流程与超时提示保持原样；超时后不再保留僵尸 agent 条目，同一连接上的并发挂起请求立即以断开错误失败，无残留连接心跳时及时停止；底层套接字缓冲区初始化在无 Node Buffer 的渲染环境也安全；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanAgentConnCloseLifecycle1099ForTest 与对应 Hook（8 项：存活连接超时终止计划、套接字 close/error/end 计划、协议关闭计划、已断连重复触发无操作、未知触发拒绝、实际 terminate 同步销毁并通知一次、重复 terminate 与后续事件不重复、实际 close/error/end 各自只通知一次），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1098",
        title: "本机互传身份配置持久化串行与最新配置写回门控",
        body: [
            "自审问题：本机互传 HTTPS 身份缓存修复、自动证书提交与自定义证书应用/回滚/重置各自通过动态导入调用保存配置，其中自动路径未等待且各自并发写盘；动态导入等待或旧写盘尚未返回期间用户修改其他设置，晚到的旧配置快照可能覆盖新设置，且缓存命中路径修复 TLS 指纹后只改内存未持久化",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanIdentityPersistPhase、LanIdentityPersistPlan、lanIdentityPersistLifecyclePlan 与 lanIdentityPersistLifecycle1098ForTest；新增跨 bundle 共享的单飞串行持久化队列 persistLocalSendIdentityConfigAsync，所有身份配置保存统一入队并在真正写入前重读当前插件最新配置，写入期间新到请求仅标记待写，成功后结清当前等待者并按需继续排空写最新配置，失败时拒绝当前等待者并按需继续或结束，缺少可用配置时结清等待者不写盘；缓存命中修复 TLS 指纹时同样触发持久化",
            "行为：当前代身份自动生成、配置修复、自定义证书应用、回滚与重置的配置文件内容与最终一致性保持不变；并发身份保存合并为按序写盘，不再出现旧快照晚到覆盖用户刚改的设置，写入返回后磁盘配置与本机内存身份一致；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanIdentityPersistLifecycle1098ForTest 与对应 Hook（8 项：空闲请求启动串行写入、写入中请求仅合并待写标记、有配置待写时按最新配置写盘、无待写时结束排空、缺配置结清等待者不写盘、成功且有新请求继续排空、成功且无新请求结束、失败拒绝等待者并按新请求决定继续或结束且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1097",
        title: "临时收发回拨探测定时器与请求生命周期门控",
        body: [
            "自审问题：临时收发模块收到对端 /register 登记后安排的回拨探测使用模块级在途集合与未受控 setTimeout；插件热更新或服务停止重置后，旧 bundle 或旧定时器仍会发起登记探测，轮询结果写回旧发现模块；同一通道被替换后的旧请求完成时还会删除新登记的占用标记，导致重复回拨或丢失去重",
            "实现：在 src/api/lan-sync-temp.ts 新增 LanLocalSendDialBackPhase、LanLocalSendDialBackPlan、lanLocalSendDialBackLifecyclePlan 与 lanLocalSendDialBackLifecycle1097ForTest；回拨登记表 localSendRegisterDialBacks 迁移到跨 bundle 共享运行时映射并维护共享代次，停止/重置临时收发状态时递增代次、取消全部待触发定时器并中止在途登记请求；定时器触发、请求开始与请求收尾均按代次、当前条目与取消信号门控，旧代或已被替换的条目不再发起探测、不再清理新登记，仅当前条目收尾清理自身",
            "行为：当前代通道 outbound 为 untested 且已有入站时仍按原策略延迟 20ms 回拨一次 register 探测，成功/失败结果仍由既有发现记录逻辑写入，避免两端循环；服务停止、端口关闭、插件热更新重置后不再有遗留回拨定时器或旧请求继续运行，也不会误删新回拨的去重标记；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanLocalSendDialBackLifecycle1097ForTest 与对应 Hook（8 项：当前代定时器触发允许探测且不清在途、旧代定时器拒绝且不清当前登记、已被替换条目旧定时器拒绝且不清新登记、取消后不启动并清理自身、请求开始允许继续、取消后拒绝发起并清理、完成仅清理自身不重复发起、旧代或替换完成不清理当前登记且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1096",
        title: "发现广播与互传公告发送回调代际与错误标记门控",
        body: [
            "自审问题：设备发现 IPv4 广播 broadcast 与第三方互传 IPv4/IPv6 公告发送 sendLocalSendAnnouncementV4/V6 的异步 send 回调及同步 catch 路径没有代次门控；停止发现、重启绑定或互传监听重建后，旧发送成功回调仍会删除共享 reportedErrors 里的错误去重标记，旧发送失败回调仍会向集合登记错误并打印日志，可能清掉新代错误状态或抑制新代真实错误提示；发送前读取的全局套接字在发送过程中也未固定为局部快照",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanDiscoverySendPhase、LanDiscoverySendPlan、lanDiscoverySendLifecyclePlan 与 lanDiscoverySendLifecycle1096ForTest；IPv4 广播发送捕获当前 discoveryBindEpoch 与 socket 局部快照，互传 IPv4/IPv6 公告发送分别捕获 localSendV4BindEpoch/localSendV6BindEpoch 与监听套接字快照；异步 send 回调与同步 catch 均按发送计划门控，过期代不清理不登记不记录日志，当前代成功仍按计划清理去重标记、失败仍登记并输出一次提示",
            "行为：当前代局域网发现广播、互传 IPv4/IPv6 组播公告发送、按网卡设置组播出口、每个地址或网卡只提示一次的错误去重策略、停止后清空去重集合与广播/互传公告既有内容保持不变；停止、重启或监听重建后旧代发送回调不再改动 reportedErrors 去重集合，也不产生过期错误日志；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanDiscoverySendLifecycle1096ForTest 与对应 Hook（8 项：当前代 IPv4 广播成功清标记、旧代广播成功不清标记、当前代广播失败登记并记录日志、旧代广播失败拒绝登记与日志、当前代互传 IPv4 公告成功清标记、当前代互传 IPv6 公告失败登记并记录日志、旧代互传 IPv4/IPv6 公告回调拒绝清理和登记、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1095",
        title: "IPv6 组播监听异步回调代际与发送错误标记门控",
        body: [
            "自审问题：设备发现 IPv6 组播监听 startLanMulticastSocket 只给 bind 回调加了 socket6 身份判断，套接字 error 与 message 事件没有代次或所有权门控；停止、重启发现或修改组播设置后，旧监听套接字迟到的错误仍会覆盖新代 multicastError 并记录系统错误，旧消息仍会进入 onMessage 污染附近设备表；组播发送 broadcastMulticast 的异步成功/失败回调也会在停止重启后写入共享 reportedErrors 去重集合，旧代失败可能抑制新代真实错误提示，旧代成功也可能清掉新代错误标记；启动同步异常路径未关闭并清空已创建套接字",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanMulticastListenPhase、LanMulticastListenPlan、lanMulticastListenLifecyclePlan 与 lanMulticastListenLifecycle1095ForTest；新增 multicastListenEpoch，每次 startLanMulticastSocket 发起绑定前递增并捕获，stopLanDiscovery 与启动异常路径递增代次；旧代 bound/message/error 回调只关闭遗留套接字，不更新 multicastReady/multicastJoined、不加入组播、不广播、不投递消息、不记录错误；旧代发送成功/失败回调不再清理或污染 reportedErrors 也不记录失败日志；当前代仍按原流程加入组播置就绪记录错误并广播，发送成功清标记失败记录去重；启动同步异常清理 socket6 并重置就绪与加入数",
            "行为：组播开启时的 IPv6 监听启动、IPv6 网卡逐项加组与默认网卡回退、就绪后广播与发送去重、组播禁用不创建套接字、服务停止清理与调试状态字段等既有行为保持不变；停止/重启或设置切换后旧监听的迟到绑定、消息、错误与发送回调不会污染新代状态或消息表，也不会残留未关闭套接字；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanMulticastListenLifecycle1095ForTest 与对应 Hook（8 项：当前代绑定成功更新就绪加入组播广播、旧代绑定拒绝并关闭、当前代消息投递与旧代忽略关闭、当前代套接字错误记录与旧代不记录关闭、当前代发送成功清标记、旧代发送成功不清标记、当前代发送失败记录与旧代不污染、停止阶段始终允许清理且未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1094",
        title: "自动连接周期检查异步代际与移动端隧道门控",
        body: [
            "自审问题：自动连接周期定时器 tick 在调用 ensureServer 等待服务端探测或启动后没有重新确认插件引用、自动连接启用状态与生命周期代次；停止自动连接或停止后同一插件对象重新启动时，旧 tick 的 await 返回仍会继续执行移动端隧道分支，可能调用 startLanSyncAgent 与 kickLanSyncAgentAutoSwitch 并写入 lastAgentReconnectAt 覆盖新代重连节流时间戳；同时 tick 调用 ensureServer 未传存活守卫，探测失败恢复、服务端启动及状态错误日志只依赖任务令牌而未在调用链入口限制在本轮，旧轮读取网络快照与判断服务端到期也缺少代次门控",
            "实现：在 src/api/lan-sync-autoconnect.ts 新增 LanAutoConnectTickPhase、LanAutoConnectTickPlan、lanAutoConnectTickPlan 与 lanAutoConnectTick1094ForTest；tick 入口在插件引用与启用检查后捕获当前 lifecycleEpoch 并构造本轮计划门控，读取网络阶段按计划更新快照，服务端阶段按计划进入 ensureServer 并把 after-server 存活判断作为 guard 传入，await 返回后重新按 after-server 计划确认插件引用、启用状态与代次，移动端隧道重连与候选扫描仅在 mobile-agent 计划允许时执行；停止或重启递增 lifecycleEpoch 后旧 tick 在任一阶段均被拒绝且不写 lastPeriodicCheckAt、快照或重连时间戳",
            "行为：当前代自动连接周期检查仍每 10 秒探测/启动局域网服务，网络变化触发自动连接、移动端每 12 秒隧道重连与候选扫描、非移动端只做服务端检查、停止与重启清理所有定时器的既有行为保持不变；停止或重启后旧周期的网络阶段、服务端探测启动、移动端隧道重连及候选扫描均不再继续；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanAutoConnectTick1094ForTest 与对应 Hook（8 项：当前存活代入口允许、插件引用或启用失效入口拒绝、当前代网络阶段允许更新快照、旧代网络阶段拒绝、当前代服务端阶段允许探测启动、服务端返回后仅当前代继续后续链路、移动端隧道与扫描仅当前代允许、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1093",
        title: "互传协议组播监听绑定代际与自动重启门控",
        body: [
            "自审问题：互传协议 IPv4/IPv6 组播监听 startLocalSendListener 与 startLocalSendV6Listener 通过异步绑定回调登记套接字、置就绪、加入组播并发送公告，但回调没有绑定代次或套接字所有权判断；监听尚未绑定完成时停止、重启发现或快速切换开关，旧 onSocket/onBound/onError 迟到后仍会写回 localSendSocket/localSendSocket6、置 localSendReady/localSendV6Ready、重复加入组播并触发公告，旧错误也会覆盖新一次启动状态；监听关闭后的自动重启定时器匿名回调捕获旧 dgram 且没有族代次归属校验，停止或手动重启后定时器仍可能启动过期监听",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanLocalSendBindPhase、LanLocalSendBindPlan、lanLocalSendBindLifecyclePlan 与 lanLocalSendBindLifecycle1093ForTest；为 IPv4/IPv6 分别新增 localSendV4BindEpoch 与 localSendV6BindEpoch，每次发起绑定前递增并捕获当次 epoch，stopLocalSendListener 同时递增两族代次且启动同步异常路径也递增对应代次；旧代 onSocket/onBound/onError 只关闭迟到或降级产生的遗留套接字，不写全局套接字、不更新就绪或组播加入数、不加入组播、不广播公告、不记录错误覆盖新代；当前代仍按原流程登记、置就绪、加入组播并公告/启动公告突发、记录错误；handleLocalSendListenerClosed 与 armLocalSendListenerRestart 增加族代次，关闭回调按 closed 计划仅当前代清理状态并登记重启，重启定时器触发时按 restart-fire 计划校验所属族当前代次后才重新绑定",
            "行为：监听已存在时的幂等返回、IPv4/IPv6 双栈启动顺序、SO_REUSEPORT 降级提示、组播加入与地址选择、公告突发调度、发现启停与配置切换原有效果保持不变；停止或重启后旧绑定的迟到成功/失败/关闭回调与旧重启定时器不会污染新代状态或重新拉起过期监听；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanLocalSendBindLifecycle1093ForTest 与对应 Hook（8 项：当前代套接字登记、过期代套接字不登记并关闭、当前代绑定成功更新就绪加入组播公告、过期代绑定成功全拒绝并关闭、当前代错误记录、过期代错误不记录并关闭、关闭回调仅当前代登记自动重启、重启定时器仅所属族当前代触发且未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1092",
        title: "设备发现绑定异步回调代际与遗留套接字门控",
        body: [
            "自审问题：设备发现 IPv4 UDP 绑定 bindLanDiscoveryIpv4Socket 的成功/失败/SO_REUSEPORT 降级回调均异步到达，startLanDiscovery 的回调没有代次或套接字所有权判断；绑定尚未完成时 stopLanDiscovery、重启发现或修改发现设置触发 restartLanDiscovery，旧套接字迟到的 onSocket/onBound 仍会写回全局 socket 并设置 started=true、重新创建广播定时器甚至立即广播，旧 onError 也会覆盖新一次启动的错误并清理新代起始状态；SO_REUSEPORT 失败后异步降级创建的新套接字在停止后也可能继续被登记造成后台泄漏",
            "实现：在 src/api/lan-sync-discovery.ts 新增 LanDiscoveryBindPhase、LanDiscoveryBindPlan、lanDiscoveryBindLifecyclePlan 与 lanDiscoveryBindLifecycle1092ForTest；新增 discoveryBindEpoch，每次真正发起绑定前递增并捕获 bindEpoch，stopLanDiscovery 与启动同步异常路径递增代次使旧回调失效；旧代 onSocket/onBound/onError 只关闭迟到或降级产生的遗留套接字，不写全局 socket、不更新 started/starting/错误字段、不创建广播定时器不广播；当前代仍按原流程登记套接字、绑定成功更新状态与 SO_REUSEPORT 元信息、重建广播定时器并立即广播，绑定错误仍记录错误并在未启动时关闭清理",
            "行为：发现服务已启动且配置未变时的幂等返回、关闭发现时的清理顺序、组播与第三方互传监听启动、设备发现广播/组播包与 LocalSend 公告逻辑保持不变；停止或重启后旧绑定的迟到成功/失败回调不会污染新代状态或遗留广播定时器与套接字；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanDiscoveryBindLifecycle1092ForTest 与对应 Hook（8 项：当前代套接字回调登记不启动定时器、过期代套接字回调不登记并关闭遗留套接字、当前代绑定成功更新状态登记并启动定时器立即广播、过期代绑定成功全拒绝并关闭套接字、当前代绑定错误记录错误不更新绑定成功状态、过期代错误不记录不影响新代并关闭过期套接字、停止阶段始终允许清理且不做绑定成功动作、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1091",
        title: "任务地址刷新串行队列与最新配置门控",
        body: [
            "自审问题：refreshLanSyncTaskAddresses 由自动同步启动、自动连接启动/前台重连与每 15 秒周期轮询共同调用且无串行化；多个调用同时读取连接方式与任务列表、先回写内存链路配置再异步保存任务或配置，异步落盘完成顺序不受调用顺序约束，旧刷新快照可能在新刷新之后完成并覆盖较新任务地址或链路配置，且并发读写同一 plugin.config 容易互相污染",
            "实现：在 src/api/lan-sync-runtime.ts 新增 LanTaskAddressRefreshPhase、LanTaskAddressRefreshPlan、lanTaskAddressRefreshLifecyclePlan 与 lanTaskAddressRefreshLifecycle1091ForTest；新增 taskAddressRefreshChains 按插件实例串联刷新任务，轮到执行时才解析最新连接方式与任务列表并回写；任务地址变化时保存任务并报告变更，仅有链路配置变化时保存配置并报告变更；地址与链路都无变化时直接返回 false 不保存；异常向调用方抛错且不伪报成功，队列吸收错误继续后续刷新，收尾仅清理仍属于当前链的引用",
            "行为：激活链路回写 lanLinks/lanSyncPort/lanSyncToken/lanSyncAgent 与任务地址解析规则不变，移动端 agent 链路、本机服务回环地址、设备隧道任务与强制切换规则保持原样；自动同步启动刷新、自动连接刷新和自动轮询刷新严格按调用顺序基于最新配置执行，无变更不重复落盘；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanTaskAddressRefreshLifecycle1091ForTest 与对应 Hook（8 项：排队轮到时才开始不提前回写保存、链路变化只回写内存、任务变化保存任务并报告变更且不重复保存链路、仅链路变化保存配置并报告变更、无变化直接报告未变更不保存、异常抛错不伪报变更且队列继续、队列推进不重复回写保存、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1090",
        title: "忽略规则保存串行队列与队列内回读门控",
        body: [
            "自审问题：根目录 .stignore 的 saveLanFolderIgnores 直接异步调用 fs.write/fs.remove，写完后立即 getLanFolderIgnores 回读；同一任务同一根目录连续保存（多窗口、重复提交或后续规则保存）并发重叠时，较慢的旧写入可能在新写入之后落盘覆盖新规则，每次保存的回读结果也可能读到另一轮尚未确认的中间内容而不是自己这轮写入后的稳定结果",
            "实现：在 src/api/lan-sync-ignores.ts 新增 LanIgnoreSavePhase、LanIgnoreSavePlan、lanIgnoreSaveLifecyclePlan 与 lanIgnoreSaveLifecycle1090ForTest；新增 ignoreSaveChains 按任务 id 与根目录串联保存任务，轮到执行时才写入或删除 .stignore；单轮成功后先在队列内记录日志、派发任务变化事件并立即回读自己的最终结果，再释放队列让下一轮开始；写入/删除失败向调用方抛错且不通知，但队列吸收错误继续后续保存；队列收尾仅在当前链仍是自己时清理引用，避免旧收尾删除新链",
            "行为：规则行规范化、NUL/行数/字节上限、空规则优先删除且删除能力缺失时写空内容兼容、ENOENT 视为已不存在、silent 静默日志与任务变化事件语义均保持原样；同一根目录连续保存严格按调用顺序落盘并各自回读本轮结果，失败不阻断后续保存；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanIgnoreSaveLifecycle1090ForTest 与对应 Hook（8 项：排队轮到才开始不提前写删回读通知、非空规则只允许写盘、空规则只允许删除、写盘完成后队列内回读并通知、删除完成后队列内回读并通知、写删失败向调用方抛错不通知且队列继续、队列推进不重复写删回读通知、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1089",
        title: "配置备份导入持久化原子提交与串行门控",
        body: [
            "自审问题：局域网同步配置备份导入 applyLanSyncConfigBackup 在等待 saveData 落盘之前就替换 plugin.config 并清空临时网页互传会话；磁盘保存失败时内存配置已变成导入内容而磁盘仍是旧配置，用户网页登录态也被误清。多次导入并发时各自合并配置并异步保存，较早的慢写盘可能后完成覆盖较新的导入结果，写盘失败也无法阻止后续队列继续执行",
            "实现：在 src/api/lan-sync-diagnostics.ts 新增 LanBackupApplyPhase、LanBackupApplyPlan、lanBackupApplyLifecyclePlan 与 lanBackupApplyLifecycle1089ForTest；新增 backupApplyChain 与 enqueueLanBackupApplyJob 将解密校验后的导入任务串行排队，轮到执行时才读取最新 plugin.config 合并并先写入磁盘，写盘成功后才提交 plugin.config 并清空临时网页会话；写盘失败保持内存配置与网页会话原样并向调用方抛错，队列吸收本轮错误但继续推进后续导入；基线重置仅在提交后按导入任务检查执行，失败仍仅记录警告不影响导入结果",
            "行为：导入字段计数、共享根计数、加密/明文备份解密校验、导入后缺失目录或标记任务基线重置与插件入口统一重启链路保持原样；连续并发导入按排队顺序依次落盘并基于最新配置合并，前一轮失败不会污染内存会话或阻断下一轮；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanBackupApplyLifecycle1089ForTest 与对应 Hook（8 项：准备阶段只合并不写盘不提交不清会话、保存阶段只写盘不提前提交、保存成功才提交内存并清会话、保存失败保持内存会话原样且抛错并继续队列、提交后才允许检查重置基线、基线检查后返回结果并续队、队列推进不重复写盘提交清会话或重置、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1088",
        title: "协作会话启动初始化单飞与重试定时器所有权门控",
        body: [
            "自审问题：局域网实时协作会话在 start 尚未完成前已放入活跃会话表，此时侧栏或定时同步调用 syncNow/tick 会再次进入 initialize，重复拉取远端操作并读取本地待发队列、重复写入初始操作；syncNow 还会在 start 的轮询定时器之外另建 interval，start 返回后再无条件新建并覆盖句柄导致旧 interval 泄漏。初始同步失败时 1.5 秒重试定时器使用匿名 setTimeout，句柄未保存，销毁或替换会话时无法清理，重试回调仍会持有旧会话",
            "实现：在 src/api/lan-sync-collab.ts 新增 LanCollabStartupPhase、LanCollabStartupPlan、lanCollabStartupLifecyclePlan 与 lanCollabStartupLifecycle1088ForTest；会话新增 initPromise 初始化单飞与 initRetryTimer 句柄，start/tick/syncNow 的初始化统一经 ensureInitialize 加入同一在途 Promise；轮询定时器经 ensurePollTimer 仅在已启动且未销毁时安装一次；初始失败经 scheduleInitRetry 只登记一个重试句柄，重试触发先按所有权清句柄并仅在会话存活且未初始化时继续，初始化成功或销毁时清理重试句柄，销毁时一并清理轮询/推送/落盘/重试全部定时器",
            "行为：单飞初始化保证远端拉取、本地待发队列合并、初始 CRDT 操作建立和远端文本落盘只执行一次；1056/1057/1058/1067 已有的迟到响应静默、启动代次替换与销毁等待最终推送/落盘语义保持不变；本地编辑、待发队列防抖保存与协作推送重试节奏不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanCollabStartupLifecycle1088ForTest 与对应 Hook（8 项：无在途时发起单一初始化、在途并发加入同一 Promise、未启动/已初始化/已销毁拒绝初始化、轮询定时器仅安装一次、初始失败仅登记单个重试、重试触发清句柄并在无在途时继续初始化或加入在途、初始化完成或销毁后迟到重试只清句柄不初始化且成功清理重试、销毁清理全部定时器与重试句柄且未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1087",
        title: "收发状态写盘串行化与入队快照门控",
        body: [
            "自审问题：局域网收发记录 lan-transfer-state.json 的 saveLanTransferState 周期/进度保存与 addLanTransferSource、removeLanTransferSource 的严格写入直接调用 plugin.saveData，没有串行队列；扫描刷新、发送记录更新、连接信息刷新与来源增删并发时多次异步写盘可乱序完成，较早的慢写盘可能在较新写盘之后落地，覆盖已保存的来源、发送历史或连接令牌；严格写入失败回滚内存时，其他并发保存也可能把未提交状态写入磁盘",
            "实现：在 src/api/lan-transfer-watch.ts 新增 LanTransferPersistPhase、LanTransferPersistPlan、lanTransferPersistLifecyclePlan 与 lanTransferPersistLifecycle1087ForTest；新增 transferStateWriteChain、enqueueLanTransferStatePersist 与 snapshotLanTransferState，所有保存统一入队并在入队瞬间冻结当前来源/发送历史/已见版本/修改标记/连接的浅深拷贝快照，轮到执行时才把该冻结快照写入磁盘；严格写入失败保留向调用方抛错供来源操作按原逻辑回滚，普通保存失败仅记录日志不抛错，两类失败均由队列吸收并续链",
            "行为：收发来源去重/异步 stat、来源移除清理发送记录、扫描版本状态机、1052 严格落盘失败回滚与错误传播语义保持原样；并发保存按入队顺序落盘，较早快照不会覆盖较新状态；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanTransferPersistLifecycle1087ForTest 与对应 Hook（8 项：入队冻结快照并等待前序、轮到执行才写冻结快照、严格写入失败保留拒绝并记录日志、严格失败后队列续存、普通保存失败仅记录日志不抛错、成功续存、失败被队列吸收不阻断后续、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1086",
        title: "删除墓碑清空与并发写入持久化门控",
        body: [
            "自审问题：删除墓碑存储 lan-sync-tombstones.json 的 flushLanTombstones 在入队时捕获 cache 引用，clearLanTombstones 在等待前序保存链期间允许并发 addLanTombstone 向清空后的新缓存写入新墓碑，但清空恢复执行后又把 cache 重新赋值为空存储并排队写入固定空快照，导致清空期间新增的墓碑从内存和磁盘同时丢失；另保存任务轮到执行时仍写旧捕获快照，可能把清空后的空状态覆盖回旧墓碑",
            "实现：在 src/api/lan-sync-tombstones.ts 新增 LanTombstonePersistPhase、LanTombstonePersistPlan、lanTombstonePersistLifecyclePlan 与 lanTombstonePersistLifecycle1086ForTest；新增 enqueueLanTombstonePersist，把 flushLanTombstones 与 clearLanTombstones 的写盘统一排入同一串行保存链，轮到执行时才读取当前 cache 生成快照，保存失败记录日志并由队列吸收续链；清空开始保留代次递增/取消防抖定时器/重置缓存，等待前序保存后仅在代次仍为当前时排队写盘，不再二次重置缓存或写固定空快照",
            "行为：墓碑加载单飞、保留期修剪、按路径新增/查询/撤销与清空代次门控语义保持原样；清空期间并发新增的墓碑属于清空后的新状态，会被保留并最终写盘；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanTombstonePersistLifecycle1086ForTest 与对应 Hook（8 项：保存与清空共用保存链、轮到执行才快照当前缓存、清空开始递增代次取消防抖重置缓存、清空仅在当前代次写盘、清空按当前缓存保留新增墓碑、保存成功续链、保存失败记录日志并吸收续链、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1085",
        title: "启动版本清理计数存储串行变更与重读合并",
        body: [
            "自审问题：每 N 次启动版本清理的启动计数存储 lan-sync-version-startup.json 在 runLanStartupVersionCleanup 中先读计数、加一后直接整库写回；多个窗口或插件实例同时加载同一工作空间、或旧实例卸载前的启动清理尚未结束时再次触发，并发调用读到相同旧计数并各自写回同一个新值，丢失启动次数，可能跳过或重复“每 10 次启动清理”的轮次，甚至同一次计数被两次判定为到期而重复扫描版本目录",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionStartupStorePhase、LanVersionStartupStorePlan、lanVersionStartupStoreLifecyclePlan 与 lanVersionStartupStoreLifecycle1085ForTest；新增 versionStartupMutationChain、enqueueLanVersionStartupMutation 与 mutateLanVersionStartupStore，runLanStartupVersionCleanup 的读取计数、递增、溢出回绕、“每 N 次运行”判定与写入全部放入同一串行链，轮到执行时重读最新磁盘存储再决定本次 count/ran 并写回，只有真正到期的那一次继续执行版本修剪",
            "行为：每 N 次启动清理的计数逻辑、MAX_SAFE_INTEGER 回绕、清理时间戳更新与版本修剪/空目录清理逻辑保持原样；并发触发按入队顺序逐个递增计数，不再丢失启动次数或重复执行同轮清理；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanVersionStartupStoreLifecycle1085ForTest 与对应 Hook（8 项：变更入队等待前序、轮到时重读最新、重读后递增并写入本次启动计数、有变更保存整库、无变更跳过写盘、成功后队列续存、失败被队列吸收并续存、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1084",
        title: "版本清理时间戳存储串行变更与重读合并",
        body: [
            "自审问题：版本清理时间戳存储 lan-sync-version-cleanup.json 以任务 id → 上次清理时间保存整库，同步收尾的间隔清理 finalizeVersioning、空闲清理与每 N 次启动清理 runLanStartupVersionCleanup 都先读取整库再写回；启动清理在遍历任务和执行异步归档/删除期间一直持有旧快照，结束时整库写回会覆盖期间其他任务同步收尾或空闲清理刚写入的时间戳，导致相关任务下一次同步被误判为到期而重复清理或重复记录",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionCleanupStorePhase、LanVersionCleanupStorePlan、lanVersionCleanupStoreLifecyclePlan 与 lanVersionCleanupStoreLifecycle1084ForTest；新增 versionCleanupMutationChain、enqueueLanVersionCleanupMutation 与 mutateLanVersionCleanupStore，finalizeVersioning 的间隔清理判定与时间戳更新、runLanStartupVersionCleanup 的批量时间戳写入全部排入同一串行链，轮到执行时重读最新磁盘存储再只更新本次涉及任务的时间戳，未到期或无涉及任务时不写盘，失败由队列吸收续链",
            "行为：版本清理间隔判定、启动每 N 次清理计数、过期版本修剪与归档删除逻辑保持原样；并发路径按入队顺序在最新存储上合并时间戳，不再整库互相覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanVersionCleanupStoreLifecycle1084ForTest 与对应 Hook（8 项：变更入队等待前序、轮到时重读最新、重读后写入或清除本任务时间戳、有变更保存整库、无变更跳过写盘、成功后队列续存、失败被队列吸收并续存、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1083",
        title: "挂起删除项存储串行变更与重读合并",
        body: [
            "自审问题：批量删除保护的挂起删除项存储 lan-sync-held-deletions.json 以任务 id → 挂起项记录保存整库，saveLanHeldDeletions 与 clearLanHeldDeletions 都先读取整库再写回；多个任务并发同步收尾保存挂起项，或用户确认执行/恢复正常清除某任务挂起项时，旧整库快照会覆盖其他任务的待确认删除项，导致其他任务重新同步时不再提示批量删除保护或已清除项被复活",
            "实现：在 src/api/lan-sync.ts 新增 LanHeldDeletionStorePhase、LanHeldDeletionStorePlan、lanHeldDeletionStoreLifecyclePlan 与 lanHeldDeletionStoreLifecycle1083ForTest；新增 heldDeletionMutationChain、enqueueLanHeldDeletionMutation 与 mutateLanHeldDeletionStore，saveLanHeldDeletions 与 clearLanHeldDeletions 全部排入同一串行链，轮到执行时重读最新磁盘存储再只更新或删除本任务条目，无变更不写盘，失败由队列吸收不影响后续任务",
            "行为：挂起删除项数据结构、批量删除保护触发/确认执行/恢复正常清理逻辑保持原样；多任务并发保存与清除按入队顺序在最新存储上合并，不再整库互相覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanHeldDeletionStoreLifecycle1083ForTest 与对应 Hook（8 项：变更入队等待前序、轮到时重读最新、重读后保存或清除本任务、有变更保存整库、清除不存在任务跳过写盘、成功后队列续存、失败被队列吸收并续存、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1082",
        title: "文件夹标记记录存储串行变更与重读合并",
        body: [
            "自审问题：文件夹标记记录存储 lan-sync-folder-markers.json 以任务 id → 标记记录保存整库，ensureLanFolderMarker 在首次同步创建 .stfolder 或切换 MarkerName 时先读取整库，await 创建标记目录后再把只含本任务记录的旧整库写回；两个任务并发首次同步或并发更新时，后写者会覆盖先写者登记的任务标记记录。该记录一旦丢失，之后对应任务目录的 .stfolder 被清空时健康检查会误判为尚未初始化而放行同步，失去防误删保护",
            "实现：在 src/api/lan-sync.ts 新增 LanFolderMarkerStorePhase、LanFolderMarkerStorePlan、lanFolderMarkerStoreLifecyclePlan 与 lanFolderMarkerStoreLifecycle1082ForTest；新增 folderMarkerMutationChain、enqueueLanFolderMarkerMutation 与 mutateLanFolderMarkerStore，ensureLanFolderMarker 两处记录写入以及测试登记/清理辅助函数全部排入同一串行链，轮到执行时才重读最新磁盘记录并只更新或删除本任务条目，无变更不写盘，失败由队列吸收不影响后续任务",
            "行为：.stfolder 目录创建与校验、MarkerName 切换、缺失标记阻断同步及健康检查逻辑保持原样；多任务并发登记或切换标记名时在最新存储上依次合并，不再因旧整库快照丢失其他任务的标记保护记录；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanFolderMarkerStoreLifecycle1082ForTest 与对应 Hook（8 项：变更入队等待前序、轮到时重读最新、重读后只应用本任务更新、有变更保存整库、无变更跳过写盘、成功后队列续存、失败被队列吸收并续存、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1081",
        title: "失败项整库存储串行变更与重读合并",
        body: [
            "自审问题：失败项存储是整库单文件（任务 id → 相对路径 → 失败项），recordLanSyncFailedItems 同步收尾与 clearLanFailedItems 清理单任务、clearAllLanFailedItems 清空全部都是先 loadLanFailedItemsStore 读取整库，再修改整库并写回；多个同步任务并发收尾或用户在收尾期间清理失败项时，后写者会用旧整库快照覆盖先写者的其他任务失败记录，造成失败项丢失或已清空的失败项复活",
            "实现：在 src/api/lan-sync.ts 新增 LanFailedItemsStorePhase、LanFailedItemsStorePlan、lanFailedItemsStoreLifecyclePlan 与 lanFailedItemsStoreLifecycle1081ForTest；新增 failedItemsMutationChain、enqueueLanFailedItemsMutation 与 mutateLanFailedItemsStore，recordLanSyncFailedItems、clearLanFailedItems、clearAllLanFailedItems 的整库读取-修改-保存全部排入同一串行链，轮到执行时才重读最新存储并应用本次变更，无实际变更不写盘，失败由队列吸收不影响后续任务",
            "行为：失败项格式、按任务/路径清理语义、成功项清除与无变更不写盘的节流保持原样；多任务并发收尾与清理操作按入队顺序在最新存储上依次合并，不再整库互相覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanFailedItemsStoreLifecycle1081ForTest 与对应 Hook（8 项：变更入队等待前序、轮到时重读最新、重读后应用变更、有变更保存整库、无变更跳过写盘、成功后队列续存、失败被队列吸收并续存、未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1080",
        title: "版本清单跨任务合并写入与直接变更串行",
        body: [
            "自审问题：版本清单是整库单文件（任务 id → 版本条目列表），运行时保存 flushVersionStoreSave 一直写 rt.store 的整库快照，该快照在同步开始时读取；若同步期间另一任务归档、删除或清空版本，两个任务并发收尾时后写者会用旧整库覆盖先写者的变更。deleteLanSyncVersion、clearLanSyncVersions、restoreLanSyncVersion 也在 await 删除归档或复制文件前读取整库，完成后直接写回旧快照，与同步定时保存或其他任务变更存在整库读改写覆盖",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionStoreMergePhase、LanVersionStoreMergePlan、lanVersionStoreMergeLifecyclePlan 与 lanVersionStoreMerge1080ForTest；运行时 flush 轮到执行时先重读最新磁盘清单，再只写入或删除本任务条目后保存整库；新增 enqueueLanVersionStoreMutation 与 mutateLanVersionStore 将版本删除/清空/恢复的整库修改排入同一 versionStoreSaveChain，轮到执行时重读最新磁盘清单再修改保存，直接变更失败由队列吸收不影响后续写入",
            "行为：版本归档文件、清单条目格式、定时 800ms 保存、脏标记与异常续链语义保持原样；多任务并发保存及直接删除/清空/恢复合并时保留彼此对其他任务的变更，不再以旧整库快照覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanVersionStoreMerge1080ForTest 与对应 Hook（8 项：运行时保存等待前序、先重读最新磁盘、非空任务写入本任务列表、空任务删除条目、合并后统一保存、直接变更排队等待前序、直接变更重读最新后保存、直接变更失败吸收续链且未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1079",
        title: "版本清单保存串行队列与脏标记续链",
        body: [
            "自审问题：版本清单保存 scheduleVersionStoreSave 的防抖定时器和同步收尾 finalizeVersioning 的显式 flush 各自调用 flushVersionStoreSave，没有共用保存链；flush 在写盘前就清掉 dirty 并直接引用 rt.store，写盘等待期间新增归档只会再排一个定时器，若定时器与收尾 flush 并发写盘，较早快照可能后完成覆盖较新的版本清单，写盘失败还会丢掉脏标记导致本次归档不再重试",
            "实现：在 src/api/lan-sync.ts 新增 LanVersionStoreSavePhase、LanVersionStoreSavePlan、lanVersionStoreSaveLifecyclePlan 与 lanVersionStoreSaveLifecycle1079ForTest；新增 versionStoreSaveChain，定时保存与显式 flush 全部排入同一串行链，轮到执行时才检查 rt.dirty 并快照 rt.list 更新清单；保存成功继续续链，失败恢复 rt.dirty 以便后续重试，定时保存记录日志不向调用方抛出，显式 flush 保留原始拒绝由调用方日志处理，链侧始终吸收异常不阻断后续写入",
            "行为：版本归档文件、清单格式、防抖 800ms、收尾 flush 与清理策略保持原样；同一任务的定时保存与收尾保存按入队顺序串行，写盘等待期间新增的归档由后续排队保存写入最新列表，写盘失败不丢脏标记；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanVersionStoreSaveLifecycle1079ForTest 与对应 Hook（8 项：无定时器调度创建防抖定时器、已有定时器复用、定时器触发清句柄、显式 flush 清定时器并等待前序、脏时轮到才快照并清脏、干净跳过与未知阶段全拒绝、保存成功续链、失败恢复脏标记且定时日志/flush 拒绝调用方并续链），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1078",
        title: "块索引提交代次与重置并发门控",
        body: [
            "自审问题：updateLanBlockIndexForTask 在分块哈希 await 期间没有代次校验，用户重置单任务基线、重置全部基线或关闭 BlockIndexing 清理块索引后，旧构建恢复执行仍把 next 写回 all[taskId] 并落盘，已清理的块索引被复活，下一轮同步或跨文件夹复用会误用旧索引",
            "实现：在 src/api/lan-sync.ts 新增 blockIndexGlobalEpoch、blockIndexTaskEpochs、bumpLanBlockIndexTaskEpoch、bumpLanBlockIndexGlobalEpoch、LanBlockIndexCommitPhase、LanBlockIndexCommitPlan、lanBlockIndexCommitLifecyclePlan 与 lanBlockIndexCommitLifecycle1078ForTest；块索引构建开始时捕获全局代次与任务代次，每个异步哈希完成后按 after-hash 计划校验，提交前按 commit 计划再次校验，过期构建直接放弃不分配也不落盘；clearLanBlockIndexForTask、关闭 BlockIndexing 丢弃与 seedLanBlockIndexForTest 递增任务代次，resetAllLanSyncBaselines 递增全局代次并按 reset-all 计划清空全部任务索引",
            "行为：块索引格式、正常路径索引结果与写盘队列保持不变；清理/重置与在途构建并发时以重置为准，旧构建不会复活已删除的任务索引；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanBlockIndexCommitLifecycle1078ForTest 与对应 Hook（8 项：构建开始只捕获代次、哈希后代次当前继续、哈希后过期放弃、提交代次当前分配并落盘、提交代次过期放弃、清理单任务递增任务代次并删除、重置全部递增全局代次并清空、关闭块索引丢弃递增代次且未知阶段全拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1077",
        title: "块索引存储加载单飞与写队列门控",
        body: [
            "自审问题：块索引存储 loadLanBlockIndex 首次加载没有单飞，多个同步任务、文件索引/重置基线流程并发首次读取时会各自读盘生成不同缓存对象，后完成者覆盖先加载对象，先拿到旧对象的任务更新块索引后 flush 写的是另一份对象导致索引丢失；flushLanBlockIndex 在调用时立即序列化快照再排队，较早调用但尚未轮到的快照不会包含队列等待期间的最新块索引",
            "实现：在 src/api/lan-sync.ts 新增 LanBlockIndexStorePhase、LanBlockIndexStorePlan、lanBlockIndexStoreLifecyclePlan 与 lanBlockIndexStoreLifecycle1077ForTest；loadLanBlockIndex 按加载单飞逻辑复用缓存、加入在途 Promise 或首次读盘，finally 仅在仍持有当前加载 Promise 所有权时清空引用；flushLanBlockIndex 改为队列轮到时才序列化当前块索引缓存并写盘，成功或失败均续链，失败记录日志并保持原函数不向调用方抛错",
            "行为：块索引格式、任务索引更新/清理/种子接口、块复用查询与重置基线流程保持原样；并发加载共享同一缓存对象，写盘始终使用轮到执行时的最新块索引；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanBlockIndexStoreLifecycle1077ForTest 与对应 Hook（8 项：已有缓存复用、在途加载并发加入、无缓存读盘、加载 finally 所有权清空引用、写盘入队等待前序且轮到时快照、成功续链、失败记录日志且续链、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1076",
        title: "同步基线范围存储加载单飞与写队列门控",
        body: [
            "自审问题：同步基线存储与基线路由范围存储首次加载都没有单飞，多个同步任务/自动同步/面板查询并发时会各自读盘并各自回写缓存，后完成者覆盖先加载的缓存对象，导致先拿到旧对象的写入在下次 flush 时丢失；范围存储 saveBaselineScopes 直接拷贝缓存后异步整文件写回没有队列，并发范围保存或清理与同步保存会乱序落盘互相覆盖",
            "实现：在 src/api/lan-sync.ts 新增 LanBaselineStorePhase、LanBaselineStorePlan、lanBaselineStoreLifecyclePlan 与 lanBaselineStoreLifecycle1076ForTest；loadBaseline 与 loadBaselineScopes 按加载单飞逻辑复用缓存、加入在途 Promise 或首次读盘，finally 仅在仍持有当前加载 Promise 所有权时清空引用；新增 baselineScopeWriteChain，saveBaselineScopes 排队等待前序写盘并轮到执行时才深拷当前范围缓存落盘，保存失败记录日志且队列续链并保持原函数不向调用方抛错",
            "行为：基线/范围存储格式、基线 flush 定时器与写链、清空/重置基线、测试种子接口及同步流程保持原样；并发加载共享同一缓存对象，并发范围保存按入队顺序且以最后执行时看到的最新范围为准；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanBaselineStoreLifecycle1076ForTest 与对应 Hook（8 项：已有缓存复用、在途加载并发加入、无缓存读盘、加载 finally 所有权清空引用、范围保存入队等待前序且轮到时快照、成功续链、失败记录日志且续链不阻断、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1075",
        title: "协作房间存储保存链与修订确认门控",
        body: [
            "自审问题：协作服务端房间存储的防抖保存与显式 flushLanCollabStore 都先 takeDirty 清脏再写盘，写盘失败时脏状态已丢失且不会重试；flush 取消定时器后只等待旧保存链便绕过链直接落盘，并发 flush 时后一个可能在前一个尚未写完就提前返回，与保存链或随后触发的定时器保存并发互相覆盖；保存期间新到的协作操作也可能被旧快照保存成功后的清脏一并抹掉",
            "实现：在 src/api/lan-collab-core.ts 将 LanCollabStore 布尔脏标记改为 revision/savedRevision 修订计数，新增 currentRevision、hasPendingChanges 与 markSaved，保存成功只确认对应修订，期间新增的更高修订保持待保存；在 src/api/lan-sync.ts 新增 LanCollabVaultSavePhase、LanCollabVaultSavePlan、lanCollabVaultSaveLifecyclePlan 与 lanCollabVaultSaveLifecycle1075ForTest；新增 enqueueLanCollabStoreSave，定时器保存与显式 flush 统一排入 lanCollabSaveChain，轮到本次任务时才检查待保存修订并快照序列化，无修订时跳过写盘但仍等待前序链；失败不确认修订，定时器失败记录日志并续链，flush 失败保留调用方原始拒绝且链侧吸收继续",
            "行为：协作房间加载、推送、序列化格式与 900ms 防抖保持原样；并发 flush 均在前序与本次保存完成后返回，定时器保存与 flush 按入队顺序串行，不再整文件覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanCollabVaultSaveLifecycle1075ForTest 与对应 Hook（8 项：首次调度启动定时器、已有定时器不重复启动、定时器触发清引用并入队、flush 取消定时器等待前序链、轮到执行才检查修订并快照、无修订跳过写盘且续链、保存成功仅确认对应修订并续链、定时器失败记录日志保留脏并续链与 flush 失败保留原始拒绝并续链及未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1074",
        title: "文件夹健康刷新代次与清理作废门控",
        body: [
            "自审问题：文件夹健康刷新在清理状态或强制刷新时不会作废已在途的旧轮次；旧轮次逐任务检查完仍会发布旧快照覆盖新代状态并更新节流时间，旧轮次收尾还可能清掉新轮次在途引用；多次强制刷新会各自启动并互相覆盖，清理后非强制调用还可能加入旧在途 Promise 返回陈旧结果",
            "实现：在 src/api/lan-sync-health.ts 新增 LanHealthRefreshPhase、LanHealthRefreshPlan、lanHealthRefreshLifecyclePlan 与 lanHealthRefreshLifecycle1074ForTest；新增 healthEpoch 代次，非强制刷新加入已有在途 Promise，强制刷新或清理后刷新立即递增代次并替换在途引用；每项检查 await 后校验代次决定继续或放弃，发布状态与更新 lastRefreshAt 仅在当前代执行，收尾仅当前代且仍持有在途引用时清空；clearLanFolderHealth 递增代次、分离在途引用并重置缓存与节流时间",
            "行为：健康检查结果结构、localStorage 存储格式、事件派发、25 秒节流与调用入口保持原样；强制刷新不再等待旧轮次，旧轮次结果不会复活已清理状态或覆盖更新一轮结果；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanHealthRefreshLifecycle1074ForTest 与对应 Hook（8 项：无在途开启新代次、有在途非强制加入、有在途强制作废旧代、每项检查后当前代继续旧代放弃、仅当前代发布与更新节流时间、收尾仅当前代清引用、清理递增代次分离引用重置缓存节流、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1073",
        title: "协作待发队列保存链与 flush 快照门控",
        body: [
            "自审问题：局域网协作会话待发队列的防抖保存直接排队写盘，但显式 flushLanCollabClientState 取消定时器后绕过保存链直接落盘并只等待旧链，与随后触发或已排队的定时器保存并发互相覆盖，旧快照可能覆盖 flush 写入的新状态；flush 并发调用也没有串行化，保存链恢复逻辑分散",
            "实现：在 src/api/lan-sync-collab.ts 新增 LanCollabStateSavePhase、LanCollabStateSavePlan、lanCollabStateSaveLifecyclePlan 与 lanCollabStateSaveLifecycle1073ForTest；新增 enqueueCollabStateSave，定时器保存与显式 flush 统一排入 stateSaveChain，轮到本次写入时才读取并深拷贝当前内存待发队列后落盘，后排队写入不再携带较早快照；定时器保存失败记录日志并继续链，flush 保存失败保留调用方原始拒绝且链侧吸收保证后续保存继续",
            "行为：协作初始化载入、待发队列变更、防抖保存、flush 立即落盘与销毁收尾流程保持原样；防抖与 flush 并发时按入队顺序串行保存，最终磁盘状态为最后一次入队时看到的最新待发队列；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanCollabStateSaveLifecycle1073ForTest 与对应 Hook（8 项：首次调度启动定时器、已有定时器不重复启动、定时器触发先清引用、flush 取消定时器并等待前序链、轮到执行时才快照、成功续链、定时器失败记录日志且续链、flush 失败保留原始拒绝且续链与空状态跳过及未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1072",
        title: "同步记录历史加载单飞与写队列门控",
        body: [
            "自审问题：同步记录历史首次加载没有单飞，多个同步任务/预览同时记录或面板同时查询会各自读盘并各自回写，后完成者覆盖先完成者的记录；记录前置插入与按任务清空/清空全部都是异步读改写后整文件写回，没有串行队列，并发收尾会丢失刚写入的同步记录或被清空的历史复活；加载 finally 也未校验自己是否仍是当前加载 Promise",
            "实现：在 src/api/lan-diagnostics.ts 新增 LanRunStorePhase、LanRunStorePlan、lanRunStoreLifecyclePlan 与 lanRunStoreLifecycle1072ForTest；loadRuns 按加载单飞逻辑复用当前插件缓存、加入在途加载 Promise 或首次读盘，finally 仅在 runsLoadPromise 仍是自己时清空引用；新增 runsMutationChain 与 queueLanRunMutation，recordLanSyncRun 非预览分支改为在队列内以新数组前置插入记录，clearLanSyncRuns 在队列内按任务或全部模式生成新数组写回，失败保留原始调用拒绝且队列续链",
            "行为：同步记录历史、清空单任务/全部历史、预览统计及其他落盘流程保持原样；并发记录与查询/清空时不再用旧数组互相整文件覆盖，列表查询返回副本不受缓存替换影响；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanRunStoreLifecycle1072ForTest 与对应 Hook（8 项：已有缓存复用、在途加载并发加入、无缓存读盘、加载 finally 所有权清空引用、入队等待前序并执行、成功续链、失败保留原始拒绝且续链、记录前置插入与按任务/全部清空区分且未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1071",
        title: "已忽略对端删除标记写队列与同步增量合并门控",
        body: [
            "自审问题：已忽略对端删除标记的移除/清空面板操作与同步运行收尾保存都是异步读盘改写后整文件写回，没有写队列；并发操作会互相覆盖导致标记丢失或已移除标记复活；同步运行持有开始时的整份快照，收尾整文件保存还会覆盖其他任务及用户在运行期间刚移除的标记",
            "实现：新增 lanIgnoredDeleteMutationPlan 与 lanIgnoredDeleteQueueLifecycle1071ForTest；新增模块级写队列，removeLanIgnoredDelete、clearLanIgnoredDeletesForTask、clearAllLanIgnoredDeletes 串行读盘改写，单个失败保留原始拒绝且队列续链；新增 commitLanIgnoredDeleteChanges，在队列轮到后重新读取最新存储只合并本轮标记/清除的路径增量并清理空任务；lan-sync.ts 同步运行改为记录本轮 ignoredRunChanges 路径增量并提交，不再整文件保存开始时的 ignoredStore 快照",
            "行为：同步标记、清除、面板强制同步移除标记与清空全部结果保持原样；不同任务、面板操作与同步收尾并发时不再互相整文件覆盖，同步只提交自己改动的路径；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanIgnoredDeleteQueueLifecycle1071ForTest 与对应 Hook（8 项：入队等待前序、轮到时执行、成功续链、失败保留原始拒绝、失败后续链、增量合并最新存储并删空任务禁整文件替换、清空全部替换空存储不按路径合并、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1070",
        title: "待处理清单读改写串行队列与异常续链门控",
        body: [
            "自审问题：待处理清单的 recordLanSyncNeedForRun、clearLanSyncNeedSnapshot 与 clearAllLanSyncNeedSnapshots 都是异步读盘后改内存再整文件写回，没有串行控制；两个任务或一轮同步与面板清空并发执行时会读同一份旧存储并互相整文件覆盖，导致刚记录的待处理清单丢失或已清空的任务复活；测试恢复如果在写入期间执行也可能被随后完成的保存覆盖",
            "实现：新增 lanNeedMutationLifecyclePlan 与 lanNeedMutationLifecycle1070ForTest，以及模块级 needMutationChain 串行队列；记录运行快照、清空单任务、清空全部改为依次排队，后一操作等前一保存结束后才重新读盘改写；单个操作失败时原始调用仍收到原拒绝，队列 settle-error 续链让后续操作继续；restoreLanSyncNeedStoreRawForTest 写回前等待队列排空",
            "行为：正常记录、查询、单任务清空与全部清空结果保持原样；并发记录不同任务、记录与清空交错时不再互相覆盖，失败操作不会卡死后续排队操作；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanNeedMutationLifecycle1070ForTest 与对应 Hook（8 项：入队等待前序保持顺序、轮到时才执行、成功续链、失败保留原始拒绝、失败后续链、恢复前等队列排空、恢复阶段不重跑不改调用语义、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1069",
        title: "删除墓碑异步加载单飞与清空代次门控",
        body: [
            "自审问题：删除墓碑缓存首次读取 local-state 时没有单飞控制，多个 add/get/clear 并发调用会各自 await 后构造独立存储并互相覆盖，后完成者丢失先完成者的墓碑修改；清空墓碑时也未作废在途磁盘加载，旧加载返回后会把旧墓碑重新写回缓存",
            "实现：新增 lanTombstoneAsyncPlan 与 lanTombstoneAsyncLifecycle1069ForTest，以及 loadPromise 与 storeEpoch；load 首次并发调用复用同一 Promise，磁盘结果只在存储代次未变且缓存尚未建立时提交，加载 finally 仅在仍持有 loadPromise 所有权时清空引用；clearLanTombstones 立即递增存储代次、取消已排队的防抖保存定时器并重置缓存，随后仅在代次仍匹配时通过保存链写入空墓碑存储",
            "行为：正常加载、增删查列表、单次防抖保存与清空流程保持原样；并发首次加载共享同一存储不再丢墓碑，清空后在途加载不会复活旧墓碑，旧清空不会覆盖后续新清空；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanTombstoneAsyncLifecycle1069ForTest 与对应 Hook（8 项：已有缓存直接复用、在途加载并发加入、无缓存读盘、加载提交代次与缓存门控、加载 finally 所有权清空、清空开始作废代次清定时器重置缓存、清空写入代次门控、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1068",
        title: "详细日志页签异步重载请求代次与在途加载所有权门控",
        body: [
            "自审问题：详细日志页签切换任务/级别触发 restart 时没有作废在途的增量日志加载与同步历史请求，旧的加载布尔占用还会让重置后的全量加载直接返回；旧增量响应可能在重置后把旧任务条目写回界面，旧历史请求可能写错分组，旧 OneDrive 日志请求返回后还会污染新任务的增量游标；旧加载 finally 无条件清 loading 也可能清掉新加载的占用",
            "实现：新增 lanDetailLogReloadPlan 与 lanDetailLogReloadLifecycle1068ForTest；重载开始立即作废日志加载代次、历史请求代次与加载占用并重置状态，全量加载强制递增代次；同步历史返回只在请求代次匹配且页签存活时写回 _runs，日志页返回只在请求代次匹配且存活时更新界面与 OneDrive 增量游标；加载 finally 仅在仍持有 loadingSeq 所有权时清占用，旧请求静默",
            "行为：正常首屏加载、每秒增量追加、每 5 秒同步历史刷新、任务/级别切换与暂停滚动保持原样；切换后旧响应不再覆盖新选择，不再因旧加载占用跳过全量重置，OneDrive 游标只随当前请求推进；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanDetailLogReloadLifecycle1068ForTest 与对应 Hook（8 项：存活重载开始作废并重置继续、已销毁重载开始拒绝、历史加载返回代次门控、历史记录返回代次门控、日志页返回门控界面与游标、销毁后日志页返回不写、finally 按加载所有权清占用、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1067",
        title: "实时协作会话销毁等待期间入口阻断与最终落盘门控",
        body: [
            "自审问题：实时协作会话 performDispose 在等待关闭前的待发操作推送与本地防抖落盘期间没有先置 disposed、disposing 或清空定时器；这段等待中轮询 tick、远端结果应用、本地编辑和防抖定时器仍可运行，可能把迟到的旧 lastKnownText 写盘覆盖新内容，且收尾无条件 activeSessions.delete(path) 可能误删已替换的新会话",
            "实现：新增 lanCollabDisposeLifecyclePlan 与 lanCollabDisposeLifecycle1067ForTest；destroy 入口依据 begin 计划先置 disposed/disposing 并立刻清空轮询、推送、落盘定时器，阻断新的 tick、远端应用和本地编辑；销毁专用 flushPendingForDispose 只在销毁态尝试推送当前待发操作并记录确认结果，最终本地落盘仅在 after-flush 阶段允许且写入销毁开始时捕获的文本，收尾仅按 finish 计划派发 closed 并在活跃表仍指向当前会话时删除",
            "行为：正常协作编辑、轮询合并、待发队列推送、防抖落盘和常规关闭前尽量推送保持原样；进入销毁后新轮询与编辑立即被阻断，关闭等待期间的最终推送/落盘按阶段门控，迟到响应静默，已替换的新会话不会被旧会话收尾删除；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanCollabDisposeLifecycle1067ForTest 与对应 Hook（8 项：首次销毁进入销毁态清定时器、重复或并发销毁不重复进入、最终推送返回后允许最终落盘、非销毁流程异步检查不获最终落盘许可、落盘返回后收尾检查不重复落盘、收尾仅 disposing 时派发 closed 并删活跃表、销毁结束后迟到收尾静默、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1066",
        title: "设备隧道配置异步落盘归属插件与连接代次门控",
        body: [
            "自审问题：设备隧道生成 deviceId、自动切换后记住可用服务端地址时，都会动态 import 配置模块后异步 saveConfig；这些异步落盘没有记录当前归属插件与共享连接代次，也没有捕获保存异常。停止/重启设备隧道或插件重载后旧落盘任务仍可能把旧插件对象与旧配置写回磁盘覆盖新实例，生成 deviceId 的保存异常还会成为未处理拒绝",
            "实现：新增 lanAgentConfigSavePlan 与 lanAgentConfigSaveLifecycle1066ForTest，以及当前归属插件 agentOwnerPlugin；startLanSyncAgent 先经过停止流程再登记归属插件并捕获共享连接代次，生成 deviceId 与记住可用地址统一走 persistAgentConfigAsync，动态导入返回执行保存前、保存失败记录错误前均校验归属插件与连接代次；stopLanSyncAgent 按 stop 计划递增共享连接代次并清空归属插件",
            "行为：正常设备隧道启动、生成并保存设备标识、自动切换记住地址与保存失败日志保持原样；停止/重启/插件重载后旧异步落盘任务静默跳过保存与错误日志，不再用旧插件配置覆盖新实例，保存异常不再未捕获；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanAgentConfigSaveLifecycle1066ForTest 与对应 Hook（8 项：生成设备标识后存活允许调度落盘、生成前已停止拒绝调度、记住地址后存活允许调度、记住前已停止拒绝调度、动态导入返回保存前存活继续保存旧任务跳过、保存失败仅存活记录错误旧任务静默、停止递增连接代次并清空归属插件不触发保存或错误日志、未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1065",
        title: "自动连接服务端启动探测任务所有权与停止重置门控",
        body: [
            "自审问题：局域网自动连接 stopLanSyncAutoConnect 未重置 serverStarting/serverProbeInFlight，也未作废旧代在途探测与启动任务的所有权；停止后立即重启自动连接时，新代 ensureServer 看到旧代残留的启动中/探测中标志会直接返回而不等待或不探测，旧任务返回后的 finally 还会无条件清空标志，可能误清后启动的新任务状态；旧代任务虽然运行代次守卫会阻止结果写回，但标志占用仍造成新代启动/恢复延迟或跳过",
            "实现：新增 lanAutoConnectServerPlan 与 lanAutoConnectServerLifecycle1065ForTest；ensureServer 为探测与服务端启动分别分配对象所有权令牌，probe-finally/start-finally 仅在令牌仍属于自己时清除在途标志和令牌，probe-return/start-success/start-error 同时校验当前运行代次守卫与令牌所有权后才写探测结果、状态和失败日志；stopLanSyncAutoConnect 按 stop 计划重置两个在途标志并作废令牌",
            "行为：正常自动连接探测、监听无响应恢复、首次启动服务端、失败提示与重启流程保持原样；停止/重启自动连接后旧代探测或启动任务不再阻塞新代启动、不再改写状态，其 finally 也不会清空新代任务标志；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanAutoConnectServerLifecycle1065ForTest 与对应 Hook（8 项：探测 finally 所有权清除标志、旧探测 finally 不清新标志、探测返回存活应用结果、探测返回前停止或新代接管不应用、启动成功存活写状态、启动失败存活写错误旧代不写、启动 finally 仅所有权清除、停止重置标志并作废令牌且未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1064",
        title: "HTTPS 旁路重启并发操作与主服务代次异步门控",
        body: [
            "自审问题：restartLocalSendHttpsServer 在等待旁路启动、期望指纹核验与失败回滚重启返回后未确认所属重启操作或主服务仍存活；主服务停止/重启或并发重启后，旧重启仍会读取或写入当前 HTTPS 端点错误、触发证书回滚并再次调用 startLocalSendHttpsServer，可能把旧身份旁路挂到新一代服务或覆盖新重启结果；并发调用时旧 startLocalSendHttpsServer 也可能在同代次内迟到赋值",
            "实现：新增 lanLocalSendHttpsRestartPlan 与 lanLocalSendHttpsRestartLifecycle1064ForTest；restartLocalSendHttpsServer 开始时递增并捕获 localSendHttpsRestartEpoch，同时记录 serverLifecycleEpoch，alive 同时校验两者；未运行分支指纹核验、首次重启返回、首次重启异常、期望指纹核验返回、回滚重启返回与回滚异常六处按计划门控，旧重启静默返回未监听结果且不写端点错误、不触发回滚；startLocalSendHttpsServer 的存活判定同时校验启动时捕获的重启操作代次，旧并发重启与自动重启定时器在证书身份或监听 await 返回后关闭自己的监听且不挂载服务",
            "行为：正常重启 HTTPS 旁路、主服务未运行时的证书指纹核验、自定义证书应用后核验与失败回滚、自动身份恢复及连接排障刷新流程保持原样；主服务停止/重启或并发重启发生后，旧重启不再改写端点状态、不触发回滚或重新启动旁路；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanLocalSendHttpsRestartLifecycle1064ForTest 与对应 Hook（8 项：重启开始递增操作代次、未运行分支核验返回存活继续、未运行分支旧调用静默退出、首次旁路启动返回存活继续、首次旁路启动返回前被取代旧重启退出、首次启动异常仅当前重启写端点错误、核验返回后仅存活重启允许回滚且旧重启不返回结果、回滚返回与异常及未知阶段门控），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1063",
        title: "局域网同步服务端启动停止异步链路代次门控",
        body: [
            "自审问题：局域网同步服务启动链路在 await 保存令牌、等待端口监听、绑定 IPv6 附加监听与启动 HTTPS 旁路返回后未确认所属启动代次仍存活；stopLanSyncServer 也不取消在途启动且不清空 serverStartPromise，停止或快速重启后旧启动仍可能登记端口、广播 mDNS、挂载根 watcher、记录启动/失败事件，或直接改写新一代服务状态并让重启复用旧 Promise；HTTPS 旁路启动在证书身份与监听 await 返回后同样可能挂上已停止的旧服务",
            "实现：新增 lanServerStartPlan 与 lanServerStartLifecycle1063ForTest；startLanSyncServer 发起时递增并捕获 serverLifecycleEpoch，serverStartPromise 的 finally 按 Promise 引用判定是否清空；stopLanSyncServer 递增代次、立即清空启动 Promise 并复用资源清理辅助；doStartLanSyncServer 在令牌保存、监听成功/失败、IPv6 绑定与 HTTPS 启动返回后按计划门控，旧启动只关闭自己创建的 local srv/v6 监听且按对象身份保护新一代服务，不再写端口、广播或记录事件；startLocalSendHttpsServer 在证书身份读取与监听返回后校验代次，旧启动关闭自己的监听且不挂载全局服务或写端点状态",
            "行为：正常启动、显式停止后重启、并发 startLanSyncServer 合并、监听失败提示、IPv6 附加监听与 HTTPS 旁路启动流程保持原样；停止/重启发生在任意异步步骤后，旧启动静默退出且不会覆盖新一代服务、端口、令牌、发现广播或失败状态；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252f、LocalSend c9c3e3fc 无新增可迁移提交",
            "测试与范围：新增 lanServerStartLifecycle1063ForTest 与对应 Hook（8 项：令牌保存返回存活继续、令牌保存前停止静默退出、监听返回存活继续、监听返回前停止关闭自己监听不记事件、IPv6 返回旧启动只清理自己 v6、HTTPS 返回旧启动只清理自己服务不广播不挂 watcher、监听失败仅当前启动清理并记录事件、停止递增代次清空 Promise 且未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1062",
        title: "自动同步 tick 异步轮次存活应用门控",
        body: [
            "自审问题：定时器或定时重扫发起的 lanAutoTick 在 await 地址刷新、文件夹健康检查、版本清理、运行条件评估、基线检查与 runLanSync 返回后未确认所属启动代次或重扫调度仍存活；停止/重启自动同步、插件重载或重扫调度被替换后，旧 tick 仍会继续安排同步、发布首轮状态、保存任务配置、写入自动退避与完成状态并记录清理/同步事件",
            "实现：新增 lanAutoTickApplyPlan 与 lanAutoTickApply1062ForTest；lanAutoTick 支持内部存活守卫，启动首轮定时器、周期定时器与定时重扫分别传入启动代次存活或重扫调度对象身份守卫；地址、健康、清理、条件、基线、同步结果、失败分支与 finally 八处按计划门控，旧 tick 静默退出且 finally 仍释放已持有的自动同步锁；手动立即触发不传守卫保持原行为",
            "行为：正常自动同步、启动首轮检查、定时重扫与手动触发立即同步流程保持原样；停止/重启或调度替换发生在任意异步步骤后，旧 tick 不再执行后续任务、不保存配置不写退避与事件；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanAutoTickApply1062ForTest 与对应 Hook（8 项：地址刷新返回存活继续、地址刷新返回前停止静默退出、健康检查返回存活继续停止不继续、版本清理返回旧 tick 不记事件、条件返回旧 tick 不写条件标记、基线返回旧 tick 不发布状态不继续、同步返回旧 tick 不保存不写退避事件、失败分支旧 tick 不写状态日志且 finally 仅释放锁并拒绝未知阶段），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1061",
        title: "自动同步启动首轮定时器与异步链代次门控",
        body: [
            "自审问题：startLanSyncAutoSync 在开启启动后自动同步时用匿名 setTimeout 安排 20 秒首轮检查，句柄未保存且 stopLanSyncAutoSync 不会清理，停止或重启插件后旧定时器仍会用旧 plugin 实例触发 lanAutoTick；refreshLanSyncTaskAddresses 的 finally 异步链也只检查全局 autoTimer 是否非空，停止后若新一次启动已建立 autoTimer，旧链会误判存活并用旧 plugin 启动服务端或实时监听",
            "实现：新增 lanAutoStartPlan 与 lanAutoStartLifecycle1061ForTest；记录 autoStartupTimer 与 autoStartEpoch，startLanSyncAutoSync 清理后分配新代次；启动首轮定时器到点与地址刷新完成、服务端启动返回、live 启动前四处均按代次和 autoTimer 存活门控；stopLanSyncAutoSync 按停止计划清理启动首轮定时器并递增代次，旧定时器回调仅清理自己的句柄，不覆盖新启动的定时器",
            "行为：正常启动时 20 秒首轮检查、地址刷新后按需启动服务端并启动实时监听保持原流程；启动后在首轮定时器到点前停止或重启时旧首轮不再触发；地址刷新或服务端启动异步返回时已停止/重启则旧链静默退出，不用旧 plugin 启动服务端后的实时监听；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanAutoStartLifecycle1061ForTest 与对应 Hook（8 项：启动首轮存活触发、旧首轮停止重启不触发、地址刷新存活继续服务端与实时监听、刷新完成前停止不再启动、服务端返回存活继续 live、服务端返回前停止不启动旧 live、停止清理首轮定时器并递增代次、live 前存活检查与未知阶段全部拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1060",
        title: "实时同步异步轮次 watcher 停止替换后应用门控",
        body: [
            "自审问题：实时同步 runLiveSync 在 await 运行条件评估、基线检查、runLanSync 同步执行、saveLanSyncTasks 保存上次成功时间等异步步骤返回后未重新确认 liveWatches 仍是本轮 watcher；监听停止/重建或任务切换后旧轮次仍会继续写旧 live 状态、安排条件重试、记录状态标记、保存任务配置、记录完成或失败事件，finally 还会无条件调用 resumePendingRemotePull 影响新 watcher 的待补拉取",
            "实现：新增 lanLiveRunApplyPlan 与 lanLiveRunApply1060ForTest；在运行条件评估、基线检查、同步返回、保存前、保存后、失败分支与 finally 七处按 liveWatches.get(taskId) === live 生成应用计划，旧 watcher 返回后静默退出不写状态不保存不记录事件不安排退避；finally 始终释放本轮已持有的自动同步锁，仅当前 watcher 恢复待补拉取，未知阶段默认全部拒绝",
            "行为：watcher 存活时实时同步流程保持原样，包括条件跳过重试、失败退避、上次成功时间保存与完成日志；同步途中停止/重建监听后旧轮次不再触碰旧 live 或新 watcher，也不污染任务配置与事件记录；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanLiveRunApply1060ForTest 与对应 Hook（8 项：条件返回存活继续与写状态重试、条件返回已停止不继续不写状态、基线返回存活继续且停止静默返回、同步返回旧 watcher 不写抑制窗口与事件、保存前停止不保存配置、保存返回旧 watcher 不记完成日志事件、失败分支旧 watcher 不累加失败不安排退避不记错误事件、finally 始终释放已持有锁且仅当前 watcher 恢复待补拉取并拒绝未知阶段），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1059",
        title: "定时全量重扫调度插件替换重建门控",
        body: [
            "自审问题：定时全量重扫调度 syncLanRescanSchedules 仅按间隔/根目录/忽略语法组成的 key 判断是否复用既有调度，未比较 plugin 实例；插件重载或宿主重建后同配置 key 相同会继续保留旧定时器闭包，旧闭包捕获旧 plugin 实例，到点仍用旧宿主调用 lanAutoTick 读写旧配置，新插件实例不会接管重扫；旧重扫在 await 返回后被替换或删除时，还会先写入旧调度时间戳并记录过期失败事件",
            "实现：新增 lanRescanScheduleReusePlan 与 lanRescanScheduleReuse1059ForTest；RescanSchedule 记录所属 plugin，复用条件改为 key 相同且 plugin 同一实例，插件实例替换或配置变化时清理旧定时器并按新 plugin 重建调度，同时保留旧调度最近运行时间；runLanScheduledRescan 在 await lanAutoTick 成功或失败返回后先校验 rescanSchedules.get(taskId) === st，旧调度被替换后静默不写时间戳也不记录过期失败事件",
            "行为：同插件同配置下重扫调度保持复用不复位倒计时；插件重载替换后新调度绑定当前 plugin 并按原间隔抖动续期；旧调度异步返回不再污染新调度或事件记录；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanRescanScheduleReuse1059ForTest 与对应 Hook（8 项：首次创建无旧定时器、同插件同配置复用且不清定时器、复用保留最近重扫时间、新插件实例清理旧定时器、新插件不得复用旧闭包并重建、配置变更重建、配置与插件同时变化重建、所有重建路径保留最近时间且不复用新建并存），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1058",
        title: "实时协作会话并发启动与替换门控",
        body: [
            "自审问题：同一文档路径并发启动实时协作会话时，startLanCollabSession 在 await 旧会话 dispose 与 await loadClientState 期间未登记启动代次，多次启动会各自创建并写入 activeSessions，后写入的覆盖先写入的，导致同路径两个会话并行轮询/推送且旧会话定时器泄漏；同一会话被并发调用 dispose（如多次关闭或并发替换）时因第一个 dispose 尚在 await 未设置 disposed，会重复执行推送、落盘与 emit closed 两次；stopAllLanCollabSessions 也无法阻止正在 await 的启动在停止后重新安装会话",
            "实现：新增 lanCollabStartLifecyclePlan 与 lanCollabStartLifecycle1058ForTest；startLanCollabSession 按路径登记递增启动代次，在旧会话关闭后与读取本地状态返回后校验仍为最新代次，过期启动静默返回不加载不安装；安装后若 start 期间被停止或新启动替换，收尾阶段关闭该会话并从 activeSessions 移除；dispose 改为复用同一 disposePromise 幂等执行，stopAllLanCollabSessions 清空启动代次并递增序号使在途启动失效",
            "行为：无并发时单会话启动、替换旧会话、读取本地状态与返回会话行为不变；并发启动同路径只保留最新一次启动的唯一会话，旧启动不覆盖活跃表也不泄漏定时器；并发 dispose 只执行一次关闭流程与一次 closed 事件；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanCollabStartLifecycle1058ForTest 与对应 Hook（8 项：最新代关闭旧会话后允许读状态、最新代读状态后允许安装、最新代 start 后允许保留、最新代三阶段动作互斥不误关闭、过期启动关闭后不读状态、过期启动读状态后不安装、被替换会话 start 后收尾关闭不保留、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1057",
        title: "实时协作初始同步关闭后迟到应用门控",
        body: [
            "自审问题：局域网实时协作会话的 initialize 初始同步包含初始拉取、读取本地待发队列与远端文本落盘等异步步骤，但 await 返回后未校验 disposed；会话在初始化在途时被关闭后，迟到的拉取响应仍会应用远端 CRDT 操作、调用 hooks.applyRemoteText 导入已关闭编辑器、写回待发队列并 emit live，start/tick 初始化失败分支也会在关闭后 emit connecting/offline",
            "实现：新增 lanCollabInitApplyPlan 与 lanCollabInitApply1057ForTest；initialize 在初始拉取返回、读取本地待发队列返回、远端文本落盘后三处按 this.disposed 门控，关闭后立即静默返回不再应用远端/本地合并状态或派发 live；start 与 tick 的初始化失败分支同样按会话是否关闭门控错误状态派发",
            "行为：会话存活时初始拉取合并、首次同步建立 CRDT 操作、远端落盘与 live 状态派发不变；会话在初始化在途时关闭后，迟到响应与错误全部静默，不触碰已关闭编辑器和宿主导入；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanCollabInitApply1057ForTest 与对应 Hook（8 项：存活初始拉取后可应用远端状态、存活读取待发队列后可合并初始化、存活远端落盘后可提交并派发 live、存活 start 失败记录错误、存活 tick 失败记录状态、关闭后拉取与队列返回静默、关闭后落盘后续与 start 错误静默、关闭后 tick 错误静默且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1056",
        title: "实时协作会话关闭后迟到响应门控",
        body: [
            "自审问题：局域网实时协作文档的推送 flushPending 与轮询 pollOnce 在 await 网络请求返回后未校验会话是否已 dispose；关闭会话时若已有推送在途，dispose 调用 flushPending 会因 flushing 直接返回并立即标记 disposed，随后旧推送成功仍会扣减待发队列、写本地状态、安排落盘并 emit live，旧轮询返回仍会把远端 CRDT 操作应用并调用 hooks.applyRemoteText 导入已关闭编辑器，失败路径也会 emit offline 污染已关闭会话状态",
            "实现：新增 lanCollabAsyncApplyPlan 与 lanCollabAsyncApply1056ForTest；flushPending 在推送成功、推送失败返回后，pollOnce 在拉取返回、远端文本落盘后和拉取失败返回后均按 this.disposed 门控，会话已关闭时静默返回不写队列、不应用远端操作、不调用宿主导入、不派发 live/offline 状态",
            "行为：会话存活时推送确认、远端 CRDT 应用、落盘通知与失败重试逻辑不变；会话在请求在途期间被关闭后，迟到成功或失败响应全部静默，finally 仍释放 flushing/polling 标记但不续排重试；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanCollabAsyncApply1056ForTest 与对应 Hook（8 项：存活推送成功确认队列并通知、存活推送失败记录离线、存活轮询应用远端操作、存活远端落盘后派发状态、存活轮询失败记录状态、关闭后丢弃推送成功/失败、关闭后丢弃轮询响应/落盘后续、关闭后丢弃轮询错误且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1055",
        title: "对端版本轮询迟到结果生命周期门控",
        body: [
            "自审问题：实时同步的 15 秒对端 revision 兜底轮询 tick 异步请求 /revision 返回后，直接调用 acceptRevision 或写入失败状态、记录错误事件，未校验监听是否仍是当前 watcher、是否已关闭，也未校验请求期间 WebSocket 是否已连上接管推送；监听停止/重建或 WS 接管后，迟到的旧轮询结果可能把旧 revision 回写为基线并误触发同步，或把过期错误写入全局事件记录",
            "实现：新增 lanRemotePollTickLifecyclePlan 与 lanRemotePollTickLifecycle1055ForTest；tick 在开始、请求成功返回、请求失败返回三处按 liveWatches.get(task.id) === live、!live.remoteWsClosed 且未处于 WS connected 状态门控，监听已停止/重建或 WS 已接管时静默丢弃轮询结果与错误，不调用 acceptRevision、不写基线、不记录故障事件",
            "行为：监听存活且未连上 WS 时兜底轮询照常；轮询期间 WS 连上则丢弃旧 HTTP 结果由 WS 推送维护基线；监听停止或重建后迟到结果与错误静默；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanRemotePollTickLifecycle1055ForTest 与对应 Hook（8 项：当前监听允许开始轮询、轮询成功应用 revision 基线、轮询失败记录错误、WS 已连上不再开始轮询、WS 接管后丢弃旧 revision、WS 接管后丢弃旧错误、监听停止后丢弃成功结果、监听关闭后丢弃错误且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1054",
        title: "本机监听错误回调旧 watcher 门控",
        body: [
            "自审问题：本机 fs.watch 的 error 回调在 watcher 停止或重启后才触发时，会先关闭句柄并调用 scheduleWatchRestart；该函数未校验当前 watcher 身份，会继续写入旧 watcher 的 watchError、向 liveErrors 写入过期的监听中断错误（可能覆盖新 watcher 的健康状态）、记录错误事件并挂上未跟踪的新重连定时器；旧重连定时器也只在回调内校验，触发前仍会执行清理写回",
            "实现：新增 lanWatchRestartLifecyclePlan 与 lanWatchRestartLifecycle1054ForTest；error 回调按当前 watcher 身份决定是否安排重连，旧 watcher 仍关闭句柄释放资源但不写错误、不记录事件、不挂定时器；scheduleWatchRestart 入口与重连定时器回调均按 liveWatches.get(task.id) === live 门控，旧定时器到点静默返回",
            "行为：当前 watcher 报错时关闭旧句柄并照常按 1 分钟起指数退避安排本机监听重连；监听停止或重建后旧 watcher 的迟到 error 只关闭旧句柄，不影响新 watcher 的 liveErrors、事件记录与重连节奏；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanWatchRestartLifecycle1054ForTest 与对应 Hook（8 项：当前 watcher 报错关闭句柄并安排重连、当前调度阶段允许写错误与定时器、当前重连到点允许重新挂载监听、三阶段动作互斥、旧 watcher 报错仍关闭句柄不安排重连、旧 watcher 调度静默、旧 watcher 定时器不重新挂载、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1053",
        title: "实时同步收尾刷新 watcher 生命周期门控",
        body: [
            "自审问题：实时同步每轮结束都会异步读取对端 revision 刷新基线，并在 finally 中通过 setTimeout 0 延迟补跑待处理通知；若刷新期间实时监听被停止、重启或重建（live watcher 对象被替换），旧刷新的 then 虽有 live 身份检查，但 finally 仍无条件安排并在到点时对同任务 id 的新监听调用 resumePendingRemotePull，旧轮次的收尾可能干扰新监听或在监听已停止后继续挂延迟任务",
            "实现：新增 lanLiveRunFinishLifecyclePlan 与 lanLiveRunFinishLifecycle1053ForTest；noteLiveSyncRunFinished 在开始异步刷新、revision 返回写回、finally 安排延迟补跑以及延迟回调到点触发四处均按 liveWatches.get(task.id) === live 校验当前 watcher 身份，只有仍是同一 watcher 且存活才写基线、安排补跑或恢复 pending 拉取",
            "行为：实时监听保持同一 watcher 时每轮结束刷新基线、抑制自身回显、聚合延迟补跑行为不变；实时监听被停止或重建后，旧轮次异步返回不再回写旧基线、finally 不再安排补跑定时器、到点也不会在新 watcher 上触发延迟补跑；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanLiveRunFinishLifecycle1053ForTest 与对应 Hook（8 项：当前 watcher 允许开始刷新、当前 watcher 允许写回 revision 基线、当前 watcher 允许安排延迟补跑、当前 watcher 允许到点恢复 pending 拉取、watcher 停止或重建后开始阶段静默、revision 返回不写旧基线、finally 不安排补跑定时器、延迟到点不触发且未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1052",
        title: "收发来源严格落盘失败回滚门控",
        body: [
            "自审问题：局域网收发来源新增与移除都声称在写盘失败时回滚内存状态，但内部调用的 saveLanTransferState 会吞掉 plugin.saveData 异常，导致休眠的回滚分支永远不执行；添加来源写盘失败后新来源仍留在内存，移除来源写盘失败后来源与发送历史被删且仍返回成功，界面不会提示失败，后续扫描会把失败状态当作已保存继续使用",
            "实现：拆出会抛错的 writeLanTransferStateStrict，普通 saveLanTransferState 继续捕获并仅告警；新增 lanTransferStateMutationFinishPlan 与 lanTransferStateMutationFinish1052ForTest；addLanTransferSource 写盘失败按操作回滚移除刚加入的来源并向上抛错，removeLanTransferSource 写盘失败按原位置恢复来源并恢复发送/已见/变更记录后向上抛错，写盘成功才保留新增/移除结果；移除时若来源已被并发恢复则不再重复插入",
            "行为：写盘正常时来源添加、重复判定、移除与发送历史清理行为不变；写盘失败时添加与移除均回滚内存状态并把原始错误交给现有界面错误提示，不再出现内存与磁盘不一致的假成功，周期保存仍保持仅告警不打断界面；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferStateMutationFinish1052ForTest 与对应 Hook（8 项：新增成功保留不回滚不抛错、移除成功保留不回滚不抛错、新增失败回滚并抛错、移除失败恢复并抛错、成功操作不触发回滚或抛错、失败操作不提交且均要求回滚抛错、提交与回滚互斥且未知操作成功拒绝、未知操作失败同样拒绝不误回滚），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1051",
        title: "局域网收发异步扫描来源移除提交门控",
        body: [
            "自审问题：局域网收发面板异步扫描来源时会多次 await 读取目录与文件元数据，若扫描期间用户移除了某个来源或取消了扫描，旧来源返回的文件列表和错误仍会写入共享状态 seen/sent 或进入最终文件列表，来源移除逻辑已清理的路径被扫描结果重新写回孤立记录，进度也会继续上报已移除来源",
            "实现：新增 lanTransferScanSourceApplyPlan、lanTransferScanSourceApply1051ForTest 与 lanTransferSourceStillListed；异步扫描每个来源完成或失败返回后按来源 id+path 是否仍存在及 AbortSignal 是否取消门控，来源已移除则丢弃结果与错误并跳过进度回调，仍存在才收集并上报；提交前再次过滤 perSource 与 errors，只把当前仍列出的来源交给 applyLanTransferScan",
            "行为：扫描期间未移除来源且未取消时扫描结果、错误归属、进度序列与状态机保持不变；扫描期间移除来源后旧来源的文件视图、错误与 seen 记录不再残留，取消扫描继续抛 AbortError 且不提交任何来源结果；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferScanSourceApply1051ForTest 与对应 Hook（8 项：来源完成存活保留并刷新进度、来源失败存活保留错误并刷新进度、提交阶段存活允许写状态不发进度、完成前移除丢弃结果与进度、失败返回前移除丢弃错误、提交前移除过滤孤立 seen 与文件视图、已取消成功或提交均不保留、未知阶段拒绝且取消时错误静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1050",
        title: "HTTPS 证书身份变更并发代次门控",
        body: [
            "自审问题：本机 HTTPS 证书身份的应用自定义、回滚与重置流程都会异步生成证书或保存配置；若期间又发起新的证书操作（如关闭旧弹窗后重新应用/重置/回滚），旧操作在异步返回后仍会写回证书缓存与配置字段、记录过期的回滚快照或清理新操作的回滚快照，旧保存失败还可能用旧快照覆盖新代已写入的证书",
            "实现：新增本机证书身份变更专用并发代次 lsIdentityMutationEpoch 及 lanIdentityMutationPlan / lanIdentityMutationLifecycle1050ForTest；applyCustomLocalSendIdentity、rollbackLocalSendIdentityApply、resetLocalSendIdentity 入口递增代次并捕获本次令牌，异步生成返回后、保存配置成功后与保存失败恢复前均按最新代次门控；旧代次静默退出返回已被新操作取代，不写状态、不覆盖回滚快照、不恢复旧值，测试缓存重置同步递增代次",
            "行为：无并发证书操作时自定义证书应用/核验回滚、手动回滚与重置证书身份的行为、证书文案与指纹保持不变；连续应用/重置/回滚重叠时只有最新代次可以落地内存与配置收尾，旧代次异步返回不再污染新身份或回滚快照；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanIdentityMutationLifecycle1050ForTest 与对应 Hook（8 项：变更入口当前代允许写状态并持久化、入口旧代拒绝、异步生成返回当前代允许写回并持久化、生成返回旧代静默不覆盖、保存成功当前代允许完成收尾、保存成功旧代不覆盖新代快照、保存失败当前代允许恢复旧值、保存失败旧代不恢复且非法代次与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1049",
        title: "自动连接隧道重试定时器代际门控",
        body: [
            "自审问题：自动连接监控的隧道重试定时器触发后会异步执行一轮同步并在成功/失败回调中续排下一轮，若期间自动连接停止、重启或关闭开关，旧代在途同步返回后仍会调用 scheduleTunnelRetry 重新挂上新定时器并可能清理新代定时器；定时器自身与续排入口也缺少统一生命周期门控",
            "实现：新增 lanAutoConnectRetryPlan 与 lanAutoConnectRetry1049ForTest；scheduleTunnelRetry 捕获调用时代际（自动连接初始调度绑定当前代），调度前、定时器触发前与同步成功/失败续排前均按插件引用、自动连接启用状态和代际一致门控；旧代调度直接静默返回且不清除新代已有定时器，达到重试上限仅按当前代清理旧定时器不再续排，定时器回调与续排递归均沿用绑定代际",
            "行为：自动连接持续启用且未重启时隧道重试延迟、次数上限、忙碌跳过与 3.5/4.5 秒退避保持不变；停止、重启或关闭自动连接后旧代已挂定时器不再触发同步，暂停或关闭期间的旧代在途同步返回也不再重新挂定时器或干扰新代重试定时器；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanAutoConnectRetry1049ForTest 与对应 Hook（8 项：当前代允许调度并设置定时器、达到上限允许清理不设新定时器、旧代调度静默且不清理新代定时器、当前代定时器触发允许立即重试、旧代定时器或达到上限触发不执行、同步成功当前代未达上限续排、同步失败当前代续排旧代静默、旧代成功不续排且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1048",
        title: "代理请求异步回复连接代次与套接字门控",
        body: [
            "自审问题：移动端或桌面端作为局域网隧道代理收到服务端 req 后异步执行本地读写，若执行期间隧道停止、重启、断开重连或被新套接字替换，旧请求完成或失败返回后仍会调用 noteAgentIncomingOp 写入本机同步活动状态、并向已关闭或旧代套接字发送 res；发送异常还会变成未处理的异步拒绝",
            "实现：新增 lanAgentRequestReplyLifecyclePlan 与 lanAgentRequestReplyLifecycle1048ForTest；在代理 onmessage 的异步请求处理中捕获当前连接代次与套接字引用，开始前、成功返回后、失败返回后均按连接代次一致、套接字仍是当前套接字且处于 OPEN 状态门控；仅在存活时更新请求开始/成功/失败活动状态并发送响应，发送响应包裹 try/catch 静默丢弃关闭连接错误",
            "行为：隧道保持当前连接时 req 执行、活动状态记录与响应发送行为保持不变；请求执行期间连接停止、重启、重连换新套接字或套接字关闭后，旧请求返回不再污染新连接本机活动状态、不再向旧连接发送响应、也不会因发送失败产生未处理拒绝；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanAgentRequestReplyLifecycle1048ForTest 与对应 Hook（8 项：开始前连接有效允许执行、成功返回存活时完成活动状态并发送响应、失败返回存活时记录失败并发送错误响应、旧代次返回静默、重连换套接字返回静默、套接字关闭返回静默、开始阶段连接变化拒绝且在途结果静默、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1047",
        title: "编辑器设置字体选择与恢复默认异步收尾门控",
        body: [
            "自审问题：编辑器设置页点字体选择「+」后异步枚举系统字体，若设置面板在枚举期间关闭、切换页面或再次点击，返回后仍会 showFontPanel 把浮动字体面板挂到 document.body 并定位到已隐藏/脱离的按钮；设置面板关闭或切到缓存时也不会关闭已打开的字体浮层；恢复默认在 flushUserSettings 返回后无条件提示成功，面板已关闭或切走时仍弹出提示",
            "实现：新增 editorFontPickerPlan、editorResetDefaultsPlan 与 editorSettingsAsyncLifecycle1047ForTest；新增 closeEditorFontPanel 并在设置面板 Dialog 销毁与 detach 时调用，closeFontPanel 递增字体选择序号并清理监听与浮层；字体选择开始与加载完成均按控件可见（isConnected 且存在布局盒，避免隐藏缓存壳仍算连接）与最新序号门控；恢复默认点击需可见，落盘后无论面板是否可见都应用编辑器选项并刷新运行样式与设置控件，但仅控件仍可见时提示成功",
            "行为：设置面板可见时字体枚举、浮层搜索选择与恢复默认行为保持不变；设置面板关闭、切到其他页或连续点击字体选择时旧枚举返回不再弹孤儿浮层，已打开的字体浮层随设置面板关闭/脱离一并关闭；恢复默认期间关闭设置面板仍会应用默认编辑器选项并刷新样式与缓存控件，但不再弹出恢复成功提示，重新打开设置页看到已恢复的默认值；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 editorSettingsAsyncLifecycle1047ForTest 与对应 Hook（8 项：字体选择可见且最新允许开始加载、隐藏时拒绝开始、加载完成可见且最新才显示浮层、隐藏或旧请求不显示浮层、恢复默认可见时允许移除用户值并落盘、隐藏时拒绝开始、落盘后无论可见与否都应用选项并刷新样式与控件、仅可见提示成功且隐藏不提示、未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1046",
        title: "同步主弹窗单次同步关闭后收尾落盘与确认门控",
        body: [
            "自审问题：同步主弹窗的 runSyncOnce 在 await runLanSync 返回后未检查弹窗是否已关闭，会继续修改旧任务对象 lastSyncTs 并用旧任务列表快照调用 saveLanSyncTasks，若用户关闭后重新打开并修改/删除任务，旧弹窗收尾可能用旧快照覆盖新编辑；同步完成带批量删除保护时，主弹窗关闭后仍会弹出批量删除确认框",
            "实现：新增 lanSyncMainRunCompletionPlan 与 lanSyncMainRunCompletion1046ForTest；runSyncOnce 在同步完成后按 sync-finished 阶段仅在存活时更新任务时间与保存任务列表，保存后按 after-save 阶段仅在存活时写完成状态或批量删除保护提示，取消分支按 cancelled 阶段仅在存活时写暂停或取消状态；主弹窗立即同步按钮在弹出批量删除确认前按 confirm-held 阶段门控，关闭即返回不再弹确认",
            "行为：弹窗打开时单次同步完成后的任务时间保存、状态写回、取消/暂停提示与批量删除确认均保持原行为；同步途中关闭主弹窗后仍完成底层同步并返回报告，但不再修改旧任务对象、不再用旧任务快照落盘任务列表、不再写完成或取消状态，即使有暂缓删除也不弹确认；重新打开的主弹窗可独立保存新编辑而不被旧同步收尾覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncMainRunCompletion1046ForTest 与对应 Hook（8 项：存活完成允许更新任务时间与落盘、关闭后完成不修改旧任务不保存旧快照、关闭后仍返回报告但无界面更新、存活保存后允许写完成或保护提示、保存期间关闭跳过状态写回、存活取消写状态关闭静默、存活有暂缓删除允许弹确认、关闭有暂缓删除不弹确认且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1045",
        title: "代理自动切换扫描停止重启后旧代取消与收尾",
        body: [
            "自审问题：代理连接失败后在后台启动的同网段自动切换扫描没有取消信号与代次保护，停止代理或停止后重新启动时旧扫描仍在继续，既占用并发与请求，旧扫描返回后还可能把新代连接切到旧扫描发现的地址并触发重连；旧扫描收尾还会重置新代扫描的忙碌标记",
            "实现：新增 lanAgentAutoSwitchLifecyclePlan 与 lanAgentAutoSwitchLifecycle1045ForTest；为 autoSwitchLanSyncAgent 增加可选 AbortSignal 并传入 scanLanSyncServer，取消信号预取消时直接返回且不占用扫描节流；代理模块为自动切换维护代次与 AbortController，tryAgentAutoSwitch 开始时捕获连接代与扫描代，扫描返回、异常与收尾均按连接代、扫描代和取消状态门控，stopLanSyncAgent 开头递增扫描代、取消当前扫描并复位忙碌标记，旧代收尾不再释放新代忙碌标记",
            "行为：代理正常运行时的自动切换扫描与地址应用重连保持原行为；停止代理、禁用或停止后重启时旧扫描立即收到取消信号并停止后续探测，返回后也不应用地址、不写地址、不记录切换事件、不重连、不干扰新代扫描的忙碌状态；新代自动切换可立即重新开始并在完成后正常释放忙碌标记；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanAgentAutoSwitchLifecycle1045ForTest 与对应 Hook（8 项：当前代未取消允许开始、停止或重启后旧代拒绝开始、旧代扫描返回不应用地址不重连、新代扫描返回允许应用地址并重连、已取消扫描返回不应用结果、错误阶段旧代不处理当前代仅结束处理、收尾仅当前代释放忙碌标记旧代不干扰新代、未知阶段一律拒绝且当前代收尾正常释放），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1044",
        title: "第三方互传公告停止重启后旧代异步发送门控",
        body: [
            "自审问题：第三方互传组播公告 sendLocalSendAnnouncementOnce 在异步读取/生成公告包期间若发现服务停止、互传兼容关闭或监听重启，旧调用返回后仍会读取当前全局套接字发送公告，可能向已重启的新监听代次重复发送或在停止瞬间使用新套接字发送陈旧公告",
            "实现：新增 localSendAnnounceLifecyclePlan 与 localSendAnnounceLifecycle1044ForTest；模块增加 localSendAnnounceEpoch，stopLocalSendListener 开头递增代次并清空待发定时器，scheduleLocalSendAnnouncementBurst 每个定时器捕获当前代次并传给 sendLocalSendAnnouncementOnce，sendLocalSendAnnouncementOnce 默认捕获调用时代次，在开始与异步取到公告包后分别按代次门控准备与 IPv4/IPv6 发送，错误收尾同样按代次静默",
            "行为：发现监听正常运行且代次未变时公告仍按原逻辑生成并同时发送 IPv4 与 IPv6 组播；停止发现服务、关闭互传兼容或重启监听后，已发出但尚未拿到公告包的旧调用在返回时直接放弃，不再发送 IPv4/IPv6 公告、不再记录发送异常；新代次公告正常发送；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 localSendAnnounceLifecycle1044ForTest 与对应 Hook（8 项：当前代允许准备公告包、旧代拒绝准备、当前代取到公告包后允许 IPv4/IPv6 发送、旧代取到公告包后拒绝发送、旧代错误路径不生成不发送、当前代错误路径静默、未知阶段一律拒绝、代次不匹配优先于阶段仅当前代放行），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1043",
        title: "失败项弹窗批量重试关闭后的数据继续与界面静默",
        body: [
            "自审问题：失败项弹窗的批量重试在弹窗关闭后仍会继续执行刷新列表与写回摘要状态，并在刷新后才无条件计算剩余失败数、写状态重绘与提示；移除与重试入口也未在启动时检查弹窗是否仍存活，弹窗关闭后异步刷新失败还可能进入外层异常提示",
            "实现：新增 lanFailedActionHostPlan 与 lanFailedActionHost1043ForTest；入口启动统一经 start 阶段门控，批量重试循环经 task 与 progress 阶段在关闭后继续剩余任务的同步与计数但不写界面，全部任务完成先通知外部变更，再经 after-tasks 判断关闭即跳过刷新与摘要，刷新后经 summary 阶段仅存活时写状态重绘并提示，外层异常经 error 阶段仅存活写状态重绘提示，收尾经 finally 始终复位忙碌标记且仅存活重绘，未知阶段一律拒绝",
            "行为：弹窗打开时重试/移除保持原有行为；重试途中关闭弹窗仍会完成剩余任务的同步、清理已恢复失败记录并通知父级变更，但不再刷新列表、不写摘要状态、不重绘、不提示；关闭瞬间刷新被跳过不会误报重试失败；收尾始终释放忙碌标记，重新打开的新弹窗不受旧动作影响；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanFailedActionHost1043ForTest 与对应 Hook（8 项：存活允许启动重试或移除、重试途中关闭继续剩余任务数据不再写界面、进度回调仅存活写回、任务全部完成后存活才刷新、存活摘要写状态重绘并提示、外层异常仅存活写状态重绘提示、关闭状态不渲染不提示且刷新为零、收尾始终复位忙碌标记仅存活重绘且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1042",
        title: "用户设置文件写入串行队列与收尾释放",
        body: [
            "自审问题：用户设置 settings.json 的 writeNow 直接并发调用 saveData 并读取可变 rawText，连续修改/防抖落盘/设置面板立即落盘在慢异步写入重叠时，返回顺序不同可能让旧内容后完成并覆盖新内容，且写入失败只打日志但无法保证后续排在队列之后",
            "实现：新增 userSettingsWritePlan 与 userSettingsWriteLifecycle1042ForTest；writeNow 每次按调用顺序递增修订号并携带当次 rawText 快照进入 Promise 串行链，轮到队列时才调用 saveData，成功记录已持久化修订号，失败仅记录日志不阻断后续写入，收尾释放队列计数并在队列清空时释放链引用",
            "行为：持久化器未就绪时直接跳过不写不标记不报错；就绪后连续多次修改与立即落盘严格按调用顺序依次写入各自快照，后一次写入一定等待前一次结束，旧写入不会在慢返回后覆盖新内容；flushUserSettings 等待本轮写入完成时已包含此前排队写入，异常后后续队列继续执行；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 userSettingsWriteLifecycle1042ForTest 与对应 Hook（8 项：持久化器就绪允许开始保持顺序、未就绪跳过开始不写不标记不记错、轮到队列按快照写入、持久化器缺失不执行写入、成功后记录持久化版本、缺失不标记且异常始终记录错误、收尾释放队列占用保持顺序、未知阶段拒绝且写入/标记/日志互斥），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1041",
        title: "未同步中心扫描关闭后停止后续任务与界面门控",
        body: [
            "自审问题：未同步中心的只读扫描循环在 previewLanSync 与 listOdSyncRuns 的多段 await 期间只对进度文字判断弹窗存活，关闭弹窗后仍继续对其余任务逐个执行预览与读取、收集结果并在结束时写入缓存/忙碌状态，浪费大量扫描 IO 且可能把已关闭弹窗的半途状态留在缓存",
            "实现：新增 lanUnsyncedScanHostPlan 与 lanUnsyncedScanHost1041ForTest；扫描启动、每个任务开始前、预览进度回调、预览/计划读取返回、完成落缓存与提示、异常收集与 finally 收尾统一按弹窗存活门控，关闭后立即停止后续任务、不收集结果、不写缓存、不复位可见界面，收尾始终复位忙碌标记",
            "行为：未同步中心存活时扫描保持原有局域网 previewLanSync 逐任务扫描、OneDrive 计划快照读取、进度提示、结果缓存、完成后渲染与提示；弹窗在任一异步等待期间关闭后，当前等待返回即停止继续扫描后续任务，不把结果写入 items/cacheByPlugin、不渲染不提示，只保留 finally 复位 busy；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanUnsyncedScanHost1041ForTest 与对应 Hook（8 项：存活启动扫描进入忙碌态、任务开始前关闭停止后续扫描、预览回调仅存活更新进度、预览返回关闭不收集结果、全部完成后存活才落缓存复位忙碌渲染提示、完成前关闭不落缓存不渲染不提示、异常时存活才收集错误关闭立即结束、收尾始终复位忙碌标记且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1040",
        title: "局域网自动连接在途异步停止重启代际门控",
        body: [
            "自审问题：局域网自动连接的 runAutoConnect 与 ensureServer 含有刷新地址、服务端探测/启动、触发同步等多段 await，停止或重启自动连接时只清定时器并把 running 置回 false，旧代在途异步返回后仍可能继续启动发现/隧道/实时监听、触发同步、写入连接或错误状态，甚至复位新代已置位的 running 标记并消费新代排队原因",
            "实现：新增 lanAutoConnectRunPlan 与 lanAutoConnectRun1040ForTest；stopLanSyncAutoConnect 递增运行代际，runAutoConnect 在启动、刷新地址后、服务端探测/启动后、基础设施动作、同步触发返回、状态写入、异常与 finally 收尾统一按当前插件存活且代际匹配门控，ensureServer 增加代际守卫并在探测与启动前后检查，旧代收尾不得复位新代运行标记",
            "行为：自动连接启用的正常路径保持原有刷新任务地址、探测/启动服务端、发现广播、隧道重连、实时监听、手动/网络变化同步与状态事件记录；停止、关闭开关或重启自动连接后旧代在途异步在下一个检查点立即中止，不再执行基础设施动作或写状态，仅记录异常日志，且只有在途运行仍属于当前代时才复位 running 并处理排队原因；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanAutoConnectRun1040ForTest 与对应 Hook（8 项：存活同代允许启动写状态、停止或代际失效拒绝启动、刷新地址与服务端探测后失效中止、基础设施动作仅当前代执行、同步返回后仅当前代调度收尾、状态写入仅当前存活代、异常始终记录仅当前代写错误状态、收尾仅当前代复位运行标记且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1039",
        title: "忽略删除弹窗强制同步关闭后循环与界面门控",
        body: [
            "自审问题：已忽略的对端删除弹窗在移除标记和强制同步的异步循环中只在启动或部分完成节点判断弹窗存活，多任务强制同步在首个任务返回后仍会继续写状态并重绘已关闭的弹窗，进度回调与收尾也未统一纳入宿主生命周期门控",
            "实现：新增 lanIgnoredDialogHostPlan 与 lanIgnoredDialogHost1039ForTest；移除标记与强制同步启动仅在弹窗存活时开始，强制同步多任务循环起点、进度回调、内部计数、刷新后续摘要、摘要/错误提示与 finally 收尾统一按弹窗存活门控，弹窗关闭后已开始的循环继续完成剩余任务但不再写状态、重绘或提示",
            "行为：弹窗存活时保持移除标记/强制同步的忙碌状态、进度、刷新、摘要和成功失败提示；弹窗关闭后启动操作被拒绝，已开始的强制同步仍依次完成剩余任务与内部计数，刷新完成后立即结束不写界面，移除标记继续完成服务端移除，收尾始终复位忙碌标记且仅存活时重绘；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanIgnoredDialogHost1039ForTest 与对应 Hook（8 项：存活启动移除与强制同步、关闭启动拒绝、循环关闭继续后续任务不写界面、进度仅存活写回、内部计数继续累计、刷新完成关闭立即结束、摘要与失败提示仅存活展示、收尾复位标记与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1038",
        title: "设置面板保存关闭重开与宿主脱离落盘门控",
        body: [
            "自审问题：设置面板底部保存按钮依次落盘已访问页独立配置和主配置期间，弹窗关闭会清空 visitedPages 导致后续页面被跳过；保存完成后无条件 dialog?.destroy() 可能误关关闭后重新打开的新弹窗，finally 对按钮状态的复位也未区分面板是否仍挂载",
            "实现：新增 settingsPanelSaveLifecyclePlan 与 settingsPanelSaveLifecycle1038ForTest；点击保存时固定本轮已访问页快照，保存启动、每页完成、页面校验失败、主保存完成、异常与收尾统一按面板存活及当前弹窗归属门控，仅当前存活弹窗在保存成功后销毁，关闭、重开或宿主脱离后继续完成固定目标页与主配置落盘，重开时同步保存按钮禁用态",
            "行为：面板存活时保持禁用按钮、按顺序落盘已访问页、任一页校验失败立即中止并保持面板打开、主保存成功后关闭；保存途中关闭重开或宿主脱离时本轮仍完成全部目标页与主保存回调，不销毁新弹窗、不回写已脱离界面、异常仍记录日志、内部保存标记始终复位，重开后按钮状态正确；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 settingsPanelSaveLifecycle1038ForTest 与对应 Hook（8 项：存活允许启动、关闭或脱离不启动、关闭重开继续写盘不销毁新弹窗、宿主挂载时写盘并区分当前弹窗销毁、校验失败立即中止、仅当前存活弹窗被销毁、异常始终记录且仅存活写界面、收尾复位标记与未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1037",
        title: "同步侧栏宿主脱离异步刷新与操作回写门控",
        body: [
            "自审问题：局域网同步侧栏的渲染、轮询拉取、失败项/待处理/历史回显与异步操作回写只判断 _destroyed，未判断面板宿主元素是否仍在文档中；面板脱离文档但尚未 destroy 时仍会轮询、写回缓存、安排重绘或提示操作结果",
            "实现：新增 lanSyncDockHostPresencePlan 与 lanSyncDockHostPresence1037ForTest；渲染与定时重绘、轮询启动与返回、失败项/待处理/历史回显及同步操作等待返回/循环/提示统一按未销毁且宿主已挂载门控，连接方式切换也纳入宿主脱离判断",
            "行为：面板已挂载且未销毁时保持原有渲染、3 秒轮询、失败项/待处理 8 秒刷新、历史回显、批量操作与提示行为；销毁或宿主脱离文档后停止轮询与批量循环、不写缓存不安排重绘不提示，连接方式保存成功仍应用配置但不再写界面；离屏自检实例未挂载过文档时保持可运行；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDockHostPresence1037ForTest 与对应 Hook（8 项：存活挂载渲染并可重绘、销毁后渲染静默、脱离后渲染静默、存活挂载轮询与拉取写回、销毁不轮询且脱离拉取静默中断、脱离后失败项与待处理静默、脱离或销毁后历史回显与操作返回静默、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1036",
        title: "收发侧栏异步初始化与接收目录解析宿主脱离门控",
        body: [
            "自审问题：局域网收发侧栏的初始状态加载与扫描完成后回填设备选择、接收目录异步解析回写只判断 disposed，未判断宿主是否仍在文档中；扫描与发送进度计划也只按 disposed 门控，面板脱离文档但尚未 destroy 时仍会写已脱离界面并继续扫描",
            "实现：新增 lanTransferHostLifecyclePlan 与 lanTransferHostLifecycle1036ForTest；初始加载后、扫描收尾后与设备选择回填统一按面板未销毁且宿主已连接门控，接收目录解析结果仅在存活且序号最新时写回，扫描与发送进度计划改以宿主存活状态门控",
            "行为：面板正常挂载时保持原有初始化加载、自动扫描、设备选择回填、接收目录异步解析与扫描/发送进度反馈；面板销毁或宿主脱离后初始化在读取完成后即停止、扫描进度与收尾不写界面、设备选择不回填、接收目录过期或脱离结果不写回；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferHostLifecycle1036ForTest 与对应 Hook（8 项：存活且最新接收目录可写回、过期序号不写回、销毁或脱离接收目录静默、存活允许初始化继续、脱离初始化读取后停止、扫描收尾存活才继续、设备选择仅存活回填、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1035",
        title: "设备面板异步扫描提示与收尾宿主脱离门控",
        body: [
            "自审问题：局域网设备侧栏的 HTTP 扫描完成/失败提示、扫描收尾重绘以及广播后的延迟重绘只检查 disposed，未检查宿主元素是否仍在文档中，面板脱离文档但尚未 destroy 时仍会弹提示并重绘已脱离界面",
            "实现：新增 lanDevicesHostLifecyclePlan 与 lanDevicesHostLifecycle1035ForTest；HTTP 扫描结果/失败分支按面板挂载状态决定是否提示，扫描收尾与延迟重绘按挂载状态决定是否重绘，扫描槽位与扫描中状态仍无条件清理，销毁后不写界面",
            "行为：面板正常挂载时保持原有扫描提示、成功/失败反馈、收尾重绘与 350/900/1600/2600ms 延迟重绘；面板销毁或宿主脱离后拒绝发起扫描、不提示结果与失败、不重绘、不安排延迟刷新；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanDevicesHostLifecycle1035ForTest 与对应 Hook（8 项：挂载扫描成功可提示、脱离成功静默、挂载扫描失败可提示、脱离失败静默、挂载收尾重绘、脱离收尾不重绘、挂载延迟定时器重绘、脱离定时器与未知阶段一律静默拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1034",
        title: "分享收件箱侧栏加载渲染宿主脱离门控",
        body: [
            "自审问题：分享收件箱侧栏面板虽然用 alive()（未销毁且宿主仍在文档中）做状态提示门控，但列表加载、笔记本读取、列表渲染与文件变更监听在 await 后只检查 disposed，宿主脱离文档但尚未 destroy 时仍会写已脱离界面的占位/下拉/列表并安排延迟刷新",
            "实现：新增 shareInboxLoadLifecyclePlan 与 shareInboxLoadLifecycle1034ForTest；列表加载启动、加载成功、加载失败、笔记本读取成功/失败、列表渲染与文件变更延迟刷新统一按 alive() 门控，加载中宿主脱离后丢弃在途结果且不写占位与状态，仍保证 loading 状态收尾",
            "行为：面板存活时保持原有刷新占位、读取 assets 列表、笔记本下拉回填、渲染与 60 秒轻量刷新及文件变更延迟刷新行为；面板销毁或宿主脱离后拒绝新加载、在途列表/笔记本结果不写界面不渲染、文件变更不安排延迟刷新；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 shareInboxLoadLifecycle1034ForTest 与对应 Hook（8 项：存活允许加载并写占位、销毁或脱离拒绝加载、加载成功仅存活写回并渲染、加载失败仅存活写错误占位、笔记本结果仅存活写回与失败占位、渲染仅存活执行、文件变更仅存活安排延迟刷新、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1033",
        title: "主临时传送弹窗扫描互传设备销毁与中止门控",
        body: [
            "自审问题：主临时传送弹窗点击「扫描互传设备」后，扫描中关闭弹窗，收尾仍恢复已脱离界面的扫描按钮文字与禁用状态；扫描成功/失败的刷新、提示与收尾恢复条件分散在多个判断中，关闭、切换页签、取消与中止组合下容易出现遗漏或写回已销毁界面",
            "实现：新增 lanTempScanLsLifecyclePlan 与 lanTempScanLsLifecycle1033ForTest；扫描启动、结果返回、失败提示与收尾恢复按钮统一经过生命周期计划，按弹窗关闭、是否仍在发送页、扫描是否中止或取消判定刷新设备列表、提示结果、提示失败与恢复按钮；仍保留扫描槽位 finish 清理语义，仅在计划允许时恢复按钮",
            "行为：弹窗存活且在发送页且未取消/中止时保持原有刷新列表与发现结果提示；切换页签、扫描取消或中止时不刷新设备列表也不提示结果；弹窗关闭后不启动扫描、不刷新列表、不提示成功或失败、不恢复按钮；未知阶段一律静默；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempScanLsLifecycle1033ForTest 与对应 Hook（8 项：存活允许启动、关闭拒绝启动、发送页正常结果刷新并提示、切页/取消/中止不写结果、关闭后结果静默、失败仅存活且发送页未中止提示、收尾仅存活恢复按钮、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1032",
        title: "局域网收发侧栏扫描收尾与发送进度销毁门控",
        body: [
            "自审问题：局域网收发侧栏面板在扫描发送来源期间关闭或销毁时，扫描收尾仍恢复取消按钮、改写已脱离文档的进度提示并重绘汇总；发送进行中面板销毁后，进度回调仍持续写入进度文本并刷新界面，发送收尾仍无门控地重绘并触发新一轮扫描",
            "实现：新增 lanTransferDockProgressLifecyclePlan 与 lanTransferDockProgressLifecycle1032ForTest；扫描启动、扫描进度、扫描结果返回、取消与失败收尾、扫描收尾统一按面板存活门控按钮恢复、进度提示、汇总重绘与状态写回，发送进度回调与发送收尾按面板存活门控进度重绘、重新扫描与选中态刷新",
            "行为：面板存活时保持原有扫描进度、取消扫描、扫描完成刷新与发送进度/完成收尾行为；面板销毁后在途进度不再写界面，扫描取消/失败/收尾不恢复按钮、不写进度提示、不重绘，发送进度与发送收尾不重绘、不再触发扫描、不刷新选中态，发送数据记录与落盘保持原有语义；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferDockProgressLifecycle1032ForTest 与对应 Hook（8 项：存活扫描启动允许并收起取消按钮、销毁后扫描启动拒绝、扫描进度与结果仅存活写回、销毁后取消与失败收尾不写不重绘、扫描收尾仅存活恢复按钮提示、发送进度仅存活写回、发送收尾仅存活重绘并刷新选中态、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1031",
        title: "同步侧栏切换连接方式保存销毁与竞态门控",
        body: [
            "自审问题：局域网同步侧栏顶部「连接方式」下拉切换后异步保存配置再应用新链路，保存返回时只门控了提示与重绘，面板销毁后仍可能调用运行态切换，保存失败时没有错误提示；连续快速切换多个连接方式时并发保存与回调可能乱序，较早的选择会重复应用链路、覆盖提示或盖过较新的选择",
            "实现：新增 lanSyncDockLinkSelectLifecyclePlan 与 lanSyncDockLinkSelectLifecycle1031ForTest；连接方式切换的保存串行排队并用选择序号判定最新选择，保存启动、保存成功/失败与链路应用按面板销毁状态和序号门控，保存或应用新链路异常统一转为错误提示",
            "行为：面板存活且选择最新时保持原有保存、立即应用新链路、提示并重绘；面板销毁后排队中的保存不再开始，已被新选择替代的旧保存直接跳过，不应用旧链路也不提示；已保存成功的最新连接方式即使面板随后销毁仍应用到运行态以保持配置与运行态一致，但不再提示或重绘；保存或应用失败仅存活且最新时提示错误；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDockLinkSelectLifecycle1031ForTest 与对应 Hook（8 项：存活最新允许保存、销毁后不再开始保存、被替代选择跳过保存、存活保存成功应用并提示重绘、销毁保存成功仍应用但不提示不重绘、被替代保存成功不应用不提示不重绘、保存失败仅存活最新提示错误、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1030",
        title: "共享存储目录选择弹窗异步销毁后门控",
        body: [
            "自审问题：共享存储目录选择弹窗在读取共享存储授权、列出目录以及点击「去授权」请求权限期间关闭弹窗或连续切换目录/刷新时，异步返回后仍写回已销毁弹窗的授权提示、目录列表、按钮状态并弹出提示；并发刷新时较早请求的旧结果还可能覆盖较新的当前目录",
            "实现：新增 sharedStorageDialogLifecyclePlan 与 sharedStorageDialogLifecycle1030ForTest；渲染启动、授权结果回写、目录列表成功/失败回写同时校验弹窗存活与渲染序号，授权点击、失败提示、收尾恢复按钮与重新渲染按弹窗存活门控，销毁包装为幂等并递增渲染序号使在途渲染失效",
            "行为：弹窗存活时保持原有授权状态、目录浏览、进入/返回/刷新与挂载选择行为；弹窗关闭或脱离文档后在途结果不写界面、不绑定授权按钮、不提示、不恢复按钮、不重新渲染，过期的旧渲染结果不覆盖新目录；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 sharedStorageDialogLifecycle1030ForTest 与对应 Hook（8 项：渲染启动仅存活且最新允许、授权结果仅存活且最新写回并绑定按钮、授权结果销毁不写不绑定、目录结果仅存活且最新写回且过期不写、授权点击仅存活禁用并请求、授权失败仅存活提示、授权收尾仅存活恢复按钮并重新渲染、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1029",
        title: "同步冲突合并弹窗异步处理销毁后门控",
        body: [
            "自审问题：同步冲突合并弹窗在读取本地/冲突副本、用副本覆盖或恢复原文件、保存合并结果期间关闭弹窗或取消后，在途读取与操作完成或失败仍写回已销毁弹窗的列表/详情/按钮、弹出提示并推进下一个冲突；确认框延后回调也可能在弹窗关闭后继续执行",
            "实现：新增 syncConflictMergeLifecyclePlan 与 syncConflictMergeLifecycle1029ForTest；选择读取启动/应用、二进制覆盖或恢复启动/完成/失败、合并保存启动/完成/失败与删除副本失败均按弹窗存活门控，销毁包装为幂等并递增 loadingToken 使在途读取失效",
            "行为：弹窗存活时保持原有逐块合并、二进制保留/覆盖/恢复、提示与自动跳到下一个冲突的行为；弹窗关闭或脱离文档后在途读取放弃且不写回，已完成的二进制/合并落盘仍提交 onResolved/onAllResolved 数据回调但不更新界面、不提示、不推进下一个，操作失败静默不提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 syncConflictMergeLifecycle1029ForTest 与对应 Hook（8 项：选择读取启动存活允许/销毁拒绝、读取完成存活提交并更新界面/销毁不提交、二进制操作启动仅存活允许、二进制完成存活提交界面提示推进/销毁仅提交数据、二进制失败仅存活更新提示、合并保存启动仅存活允许、合并保存完成存活提交界面提示推进/销毁仅提交数据、删除副本失败仅存活恢复按钮并提示且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1028",
        title: "附件导入弹窗上传期间销毁后门控",
        body: [
            "自审问题：附件导入弹窗逐个上传文件并生成侧车笔记期间，如果关闭弹窗或取消导入，在途上传完成或部分失败后仍更新已销毁弹窗的上传进度/失败状态、提示、恢复按钮，全部成功还会打开最后侧车笔记并再次销毁弹窗",
            "实现：新增 attachmentImportLifecyclePlan 与 attachmentImportLifecycle1028ForTest；导入启动、上传进度、上传收尾打开侧车、部分失败、全部成功与 finally 恢复按钮均按弹窗存活门控，销毁包装为幂等并记录关闭状态",
            "行为：弹窗存活时保持原有逐文件上传、部分失败提示、打开最后侧车并关闭弹窗的行为；弹窗关闭或脱离文档后在途上传与侧车生成仍完成，但不更新进度/状态、不提示、不打开侧车、不自动关闭、不恢复按钮；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 attachmentImportLifecycle1028ForTest 与对应 Hook（8 项：导入启动存活允许执行并更新界面、导入启动已销毁拒绝、上传进度仅存活更新、上传收尾仅存活打开最后侧车、部分失败仅存活写状态并提示、全部成功仅存活提示并关闭、收尾仅存活恢复按钮、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1027",
        title: "同步目录选择弹窗异步加载销毁后门控",
        body: [
            "自审问题：同步目录选择弹窗懒加载子目录时，如果在 readDir 请求完成前关闭弹窗，成功回调仍向已脱离文档的容器写入子目录列表，失败回调仍写入读取失败提示，销毁时也未阻止后续发起读取",
            "实现：新增 syncScopeTreeLoadLifecyclePlan 与 syncScopeTreeLoadLifecycle1027ForTest；懒加载启动、成功、失败三阶段均按弹窗存活门控，销毁包装为幂等并记录关闭状态，弹窗关闭后不再发起目录读取、不渲染子目录、不写回读取失败提示",
            "行为：弹窗存活时保持原有懒加载、展开/收起与规则预览逻辑；弹窗销毁或脱离文档后在途 readDir 仍可结束，但不再触碰已销毁容器；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 syncScopeTreeLoadLifecycle1027ForTest 与对应 Hook（8 项：读取启动存活允许且不提前渲染或报错、读取启动已销毁拒绝、读取成功存活允许渲染且不报错、读取成功已销毁拒绝渲染、读取失败存活写回提示且不渲染、读取失败已销毁拒绝提示、未知阶段一律拒绝、成功与失败收尾动作互斥且仅对应存活回调生效），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1026",
        title: "设备消息弹窗加载与操作销毁后门控",
        body: [
            "自审问题：发送消息到设备弹窗打开后异步读取设备列表，或在删除、保存、测试连接、发送消息期间关闭弹窗，完成/失败回调仍会操作已脱离文档的按钮与输入框、更新状态、恢复按钮或弹出提示",
            "实现：新增 devicePushLifecyclePlan 与 devicePushLifecycle1026ForTest；弹窗加载设备成功/失败、操作启动/异常/收尾、删除/保存/测试/发送成功均按弹窗存活门控，状态写入与选择框渲染增加存活保护，发送成功提示仅在存活时显示；加载失败不再产生未处理异常",
            "行为：弹窗存活时保持原有设备读取、保存、测试连接与发送交互；弹窗销毁或脱离文档后在途加载、保存与网络请求仍完成，但不写入设备列表、不渲染选择框、不写状态、不操作按钮、不提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 devicePushLifecycle1026ForTest 与对应 Hook（8 项：加载成功存活写回列表并渲染、加载成功销毁拒绝写回与渲染、加载失败存活写状态销毁静默、操作启动存活允许并更新按钮、操作异常存活写错误销毁静默、操作收尾存活恢复按钮、删除/保存/测试成功仅存活写回且发送成功仅存活提示、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1025",
        title: "分享收件箱面板导入与复制销毁后门控",
        body: [
            "自审问题：分享收件箱面板点击导入或复制资源路径后，如果在服务端请求或剪贴板写入期间关闭面板，完成或失败回调仍会调用提示条、更新状态或安排延迟刷新，恢复按钮时也未确认面板仍挂载",
            "实现：新增 shareInboxAsyncLifecyclePlan 与 shareInboxAsyncLifecycle1025ForTest；导入启动前校验面板仍存活，导入完成/失败/收尾仅在存活时提示、更新状态和恢复按钮，仅存活且成功时安排刷新定时器并在销毁时清理；复制启动前校验存活，在途剪贴板写入仍完成但成功或失败提示仅在面板存活时显示",
            "行为：面板存活时保持原有导入与复制交互；面板销毁或脱离文档后在途服务端导入与剪贴板写入仍完成，但不再触碰已销毁界面，也不留下未清理的延迟刷新；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 shareInboxAsyncLifecycle1025ForTest 与对应 Hook（8 项：导入启动存活允许执行并更新界面、导入启动已销毁拒绝执行、导入完成存活提示更新并安排刷新、导入完成已销毁不提示不更新不安排刷新、导入失败存活提示更新而销毁后静默、导入收尾仅存活恢复按钮、复制启动仅存活写入且完成提示仅存活显示、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1024",
        title: "设置页同步内容配置保存销毁后门控",
        body: [
            "自审问题：设置页新建、改名或删除同步内容配置后持久化进行中关闭设置页，持久化完成仍会重绘已脱离文档的配置下拉、范围勾选与摘要控件，启动时也未检查设置页配置入口是否仍挂载",
            "实现：新增 syncProfilePersistLifecyclePlan 与 syncProfilePersistLifecycle1024ForTest；设置页保存同步内容配置在启动前校验配置入口仍挂载，持久化完成后始终应用内存中的配置列表与默认配置，仅配置入口仍挂载时重绘同步内容配置控件",
            "行为：设置页存活时保持原有持久化与控件重绘逻辑；设置页关闭后在途持久化仍完成并更新内存配置，避免下次打开设置页或任务表单读到旧配置，但不操作已销毁控件；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 syncProfilePersistLifecycle1024ForTest 与对应 Hook（8 项：启动存活允许持久化、启动已关闭拒绝持久化、完成后存活应用内存配置并重绘控件、完成后已关闭仍应用内存配置但不重绘控件、完成后不再重复发起持久化、完成后设置页关闭不触碰已脱离文档控件、未知阶段一律拒绝、各阶段启动与完成互斥且仅完成后存活才重绘），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1023",
        title: "设置页复制连接串销毁后门控",
        body: [
            "自审问题：设置页连接信息中的「复制连接串」在剪贴板写入进行中关闭设置页后，写入完成仍会弹出成功或失败提示，启动时也未检查连接信息区域是否仍挂载",
            "实现：新增 lanSettingsCopyLifecyclePlan 与 lanSettingsCopyLifecycle1023ForTest；复制连接串入口在启动、成功、失败阶段均按连接信息区域是否仍挂载校验，设置页关闭后不再写入剪贴板，在途复制成功或失败提示静默",
            "行为：设置页存活时保持原有令牌缺失与生成失败校验、剪贴板写入以及成功/失败提示级别；设置页关闭后在途复制仍完成剪贴板写入但不提示，不再开始新的复制写入；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSettingsCopyLifecycle1023ForTest 与对应 Hook（8 项：启动存活允许写剪贴板、启动已关闭拒绝写剪贴板、成功存活提示成功、成功关闭静默、失败存活提示错误、失败关闭静默、成功失败提示互斥且仅存活提示、未知阶段一律静默不写剪贴板），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1022",
        title: "设置页导出结果销毁后门控",
        body: [
            "自审问题：设置页导出局域网同步配置与导出诊断支持包时，若导出请求进行中关闭设置页，任务完成后仍会向全局弹出成功或失败提示并修改已脱离文档的导出按钮禁用状态",
            "实现：新增 lanSettingsExportLifecyclePlan 与 lanSettingsExportLifecycle1022ForTest；导出配置与诊断支持包按钮在点击时校验按钮仍挂载，成功、失败、finally 恢复按钮均按生命周期计划校验按钮仍挂载，设置页关闭后不提示、不写按钮状态",
            "行为：设置页存活时保持原有成功/失败提示级别与按钮恢复逻辑；设置页关闭后在途导出仍完成下载、写入或加密，后台结果不弹提示、不操作已销毁按钮；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSettingsExportLifecycle1022ForTest 与对应 Hook（8 项：导出成功且设置页存活提示成功信息、导出成功但设置页已关闭静默且不恢复按钮、导出失败且设置页存活提示错误信息、导出失败但设置页已关闭静默且不恢复按钮、导出结束设置页存活仅恢复按钮不提示、导出结束但设置页已关闭不恢复不提示不写界面、成功失败提示互斥且关闭后一律不写界面、未知阶段一律静默不恢复按钮），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1021",
        title: "设备面板复制销毁后门控",
        body: [
            "自审问题：局域网设备面板复制本机连接码、设备地址或连接码时，剪贴板写入或降级复制在异步请求进行中面板销毁后仍会弹出成功或失败提示，启动时也未检查面板是否已销毁",
            "实现：新增 lanDevicesCopyLifecyclePlan 与 lanDevicesCopyLifecycle1021ForTest；设备面板复制入口统一传入面板存活判断，启动时按生命周期计划校验存活，面板已销毁不写剪贴板，复制成功或失败返回后仅在面板仍存活且已挂载时提示，成功与失败提示互斥",
            "行为：面板存活时保持原有剪贴板写入、降级复制、成功提示与失败提示逻辑；面板销毁后在途复制不弹提示且不再产生新的复制写入；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanDevicesCopyLifecycle1021ForTest 与对应 Hook（8 项：启动存活允许写入剪贴板、启动已销毁拒绝写入剪贴板、成功存活提示成功、成功销毁不提示、失败存活提示错误、失败销毁不提示、未知阶段一律拒绝、各阶段成功失败提示互斥且不并存启动状态），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1020",
        title: "同步主弹窗保存任务销毁后落盘门控",
        body: [
            "自审问题：同步主弹窗保存当前任务时，若在内容配置或任务落盘请求进行中关闭弹窗，保存完成仍会调用任务列表重绘与运行按钮刷新并操作已脱离文档的界面，启动时也未检查弹窗是否已关闭",
            "实现：新增 lanSyncMainSaveLifecyclePlan 与 lanSyncMainSaveLifecycle1020ForTest；保存启动时按生命周期计划校验弹窗存活，内容配置保存后弹窗关闭仍按时完成内容配置状态同步与任务落盘，任务保存完成后始终启动后台实时同步服务，仅在弹窗存活时重绘任务列表、刷新运行按钮并按非静默模式提示保存成功",
            "行为：弹窗存活时保持原有校验、保存、列表重绘、运行按钮刷新与提示逻辑；弹窗销毁后已开始的保存仍落盘并启动实时同步，避免丢失用户保存意图与后台服务状态不一致；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncMainSaveLifecycle1020ForTest 与对应 Hook（8 项：启动存活允许持久化配置与任务、启动已关闭拒绝保存、配置保存后存活继续保存任务、配置保存期间关闭仍完成任务落盘、保存完成存活启动实时同步并刷新界面提示、静默保存存活启动同步并刷新但不提示、保存完成关闭仍启动后台同步但不重绘不刷新不提示、未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1019",
        title: "同步回收站与版本弹窗异步销毁后门控",
        body: [
            "自审问题：同步回收站与版本弹窗（覆盖 OneDrive 与局域网版本条目）在读取、恢复或清空请求进行中销毁后，旧请求返回仍会修改列表状态、写回已脱离文档的列表与状态文本、弹出提示或操作已销毁按钮，finally 还会无条件复位忙碌标志",
            "实现：新增 odRecoveryLifecyclePlan 与 odRecoveryLifecycle1019ForTest；弹窗销毁时递增读取序号并记录关闭状态，读取在发起前与返回后按生命周期计划校验序号与存活，恢复成功/失败、清空完成、finally 复位均按计划门控，销毁后不写回列表与状态、不弹提示、不操作按钮、不复位忙碌标志",
            "行为：弹窗存活时保持原有读取可找回内容、从云端恢复、恢复到本机副本并移除版本记录、清空本设备记录及搜索/刷新逻辑，未知阶段一律拒绝且不中断循环，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 odRecoveryLifecycle1019ForTest 与对应 Hook（8 项：回收站弹窗存活读取完成允许写回列表与状态、回收站弹窗销毁后读取完成不写回列表与状态、回收站弹窗存活恢复成功允许写回列表并提示、回收站弹窗销毁后恢复成功不写回不提示、回收站弹窗存活恢复失败允许提示并恢复按钮、回收站弹窗销毁后恢复失败不提示不操作按钮、回收站弹窗存活清空完成允许清空列表并写回状态、回收站弹窗销毁后清空收尾静默且未知阶段拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1018",
        title: "状态栏同步刷新销毁后门控",
        body: [
            "自审问题：底部状态栏局域网同步在刷新请求进行中销毁或重建时，旧 refresh 在 daemon 运行态与同步历史返回后仍继续计算并写回界面/悬浮弹窗，finally 还会无条件复位 refreshing，可能干扰已重新初始化的新状态栏实例",
            "实现：新增刷新代次 refreshEpoch 与 lanSyncStatusRefreshLifecyclePlan、lanSyncStatusRefreshLifecycle1018ForTest；disposeLanSyncStatus 递增代次令在途刷新失效，refresh 在每个 await 返回后、无任务隐藏分支、应用界面之前及 finally 复位前按生命周期计划门控，销毁后不再处理结果、不写回界面弹窗、不复位新实例的刷新标志",
            "行为：状态栏存活时保持原有每 5 秒刷新、状态事件触发刷新、后台运行态/历史状态聚合与悬浮弹窗展示逻辑，未知阶段一律拒绝且不中断循环，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncStatusRefreshLifecycle1018ForTest 与对应 Hook（8 项：状态栏同步刷新存活时允许继续拉取历史、状态栏同步刷新销毁后拉取返回立即中止、状态栏同步刷新存活时允许应用界面与弹窗、状态栏同步刷新销毁后不应用界面不写回、状态栏同步刷新存活时允许处理无任务隐藏状态、状态栏同步刷新销毁后无任务分支不隐藏不渲染、状态栏同步刷新存活时才允许复位刷新中标志、状态栏同步刷新未知阶段一律拒绝且不中断循环），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1017",
        title: "同步侧栏异步操作销毁后门控",
        body: [
            "自审问题：侧栏局域网同步面板销毁后，在途的预览、手动同步、执行计划、强制同步、全部重扫/全部同步循环、全部暂停/继续、忽略路径、复制与切换连接保存回调仍可能写回面板状态、弹出提示或继续启动下一个任务",
            "实现：新增 lanSyncDockActionLifecyclePlan 与 lanSyncDockActionLifecycle1017ForTest；面板实例销毁后所有操作入口在启动前检查并直接返回，等待同步/预览/保存/剪贴板/连接切换返回后按生命周期计划决定是否写回面板状态、是否显示提示，批量重扫与全部同步在每项完成后检查并立即中断循环，连接切换与设置持久化等全局核心动作保持完成，复制与外部打开失败提示同步门控",
            "行为：面板存活时保持原有异步操作、进度刷新、批量循环、完成提示与持久化行为，未知阶段一律拒绝且不中断循环，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDockActionLifecycle1017ForTest 与对应 Hook（8 项：同步栏存活异步操作完成后允许写回界面与提示、同步栏销毁后异步操作完成后不写回不提示并中断、同步栏存活批量循环允许继续下一项、同步栏销毁后批量循环立即中断、同步栏存活提示阶段允许显示结果、同步栏销毁后提示阶段静默、同步栏销毁后新操作不再开始、同步栏未知操作阶段一律拒绝且不中断循环），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1016",
        title: "详细日志页签异步销毁后门控",
        body: [
            "自审问题：局域网同步详细日志页签销毁后，在途的同步历史加载仍会写回 _runs，重启/清空操作完成后仍会写回已脱离文档的日志列表并继续加载下一轮，复制按钮完成时也会更新已销毁页签的按钮文案",
            "实现：新增 lanDetailLogLifecyclePlan 与 lanDetailLogLifecycle1016ForTest；加载历史在发起前与返回后按生命周期计划门控，tick 历史变化重绘按计划门控，restart 写回列表与后续加载按计划门控，清空日志等待返回后按计划门控不再重启，复制完成按计划仅存活时更新按钮文案",
            "行为：页签存活时保持原有每秒增量加载、每 5 秒同步历史分组刷新、切换任务/级别重启、复制与清空日志逻辑，未知阶段一律拒绝且不中断循环，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanDetailLogLifecycle1016ForTest 与对应 Hook（8 项：详细日志页签存活加载历史后允许写回运行记录、详细日志页签销毁后加载历史返回不写回、详细日志页签存活重启允许写回界面并继续加载、详细日志页签销毁后清空完成不重启不写回、详细日志页签存活复制完成允许更新按钮文案、详细日志页签销毁后复制完成不更新界面、详细日志页签存活节拍历史变化允许重绘、详细日志页签未知阶段一律拒绝且不中断循环），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1015",
        title: "同步侧栏异步刷新销毁后门控",
        body: [
            "自审问题：侧栏局域网同步面板销毁后，在途的 daemon 运行态轮询、失败项计数、待处理摘要与历史回显请求仍会继续处理结果，可能修改面板状态、调用 markStaleLanRunning 改写全局运行态，或通过 scheduleRender 在销毁后重新安排渲染与写回已脱离文档的 DOM",
            "实现：新增 lanSyncDockAsyncLifecyclePlan 与 lanSyncDockAsyncLifecycle1015ForTest；面板实例记录销毁标志并在 destroy 时置位，render 与 scheduleRender 按生命周期计划门控，失败项与待处理摘要请求在发起前和返回后门控，历史回显在请求前与返回后门控，周期轮询在每次拉取返回后门控，销毁后不修改状态、不标记陈旧运行态、不重绘并立即中断任务循环",
            "行为：面板存活时保持原有 3 秒轮询、可见性跳过、运行态/失败项/待处理摘要/历史回显更新与渲染逻辑，未知阶段一律拒绝且不中断循环，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDockAsyncLifecycle1015ForTest 与对应 Hook（8 项：同步栏存活渲染允许写回并安排重绘、同步栏销毁后渲染与重绘全部跳过、同步栏存活允许启动轮询并写回拉取状态、同步栏销毁后不再启动轮询、同步栏销毁后拉取返回不修改状态不重绘并中断、同步栏销毁后失败项与待处理请求返回不写回、同步栏销毁后历史回显请求返回不写回、同步栏未知阶段一律拒绝且不中断循环），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1014",
        title: "批量添加来源销毁后门控",
        body: [
            "自审问题：侧栏局域网收发多选文件或手动路径进入 addPaths 后逐条 await 检查路径并写入来源保存，面板在单条路径的 stat 或保存等待期间销毁后仍会继续添加剩余路径、写入来源状态并保存",
            "实现：新增 lanTransferAddPathsLifecyclePlan 与 lanTransferAddPathsLifecycle1014ForTest；批量添加来源在每条路径添加前、路径检查完成后与单条添加完成后按面板销毁状态取计划，销毁后添加前立即停止、路径检查完成后不写入来源不保存并中断，单条完成后立即中断剩余循环且跳过扫描；addLanTransferSource 新增可选 isCancelled 回调在 stat 等待返回后、写入状态前检查取消",
            "行为：存活时保持逐条添加、重复来源与父目录来源去重、失败记录、添加数量提示、扫描刷新与状态保存逻辑，既有选择路径取消/失败/销毁静默与手动路径添加计划保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferAddPathsLifecycle1014ForTest 与对应 Hook（8 项：面板存活添加前允许添加当前路径不保存、面板存活路径检查完成后允许写入来源并保存、面板存活单路径添加完成后继续后续路径但不重复添加、面板销毁后添加前立即停止且不添加不保存、面板销毁后路径检查完成不写入不保存并中断、面板销毁后单路径添加完成立即中断批量循环、面板销毁后各阶段均不允许写入保存及继续、批量添加来源未知阶段一律拒绝且不中断循环），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1013",
        title: "一键更新插件保存后门控",
        body: [
            "自审问题：局域网同步主弹窗一键更新插件点击后先 await 保存当前任务，保存完成后未判断主弹窗是否已关闭，保存期间关闭弹窗后的迟到结果仍会继续从对端下载插件包并交由本机内核覆盖安装，失败与结束恢复按钮也依赖通用异步后续门控而非更新流程计划",
            "实现：新增 lanSyncPluginUpdatePlan 与 lanSyncPluginUpdate1013ForTest；一键更新插件按启动、保存完成后、更新成功后、更新失败后、finally 五阶段生成计划，启动前与保存完成后均须弹窗存活才继续下载安装，成功状态与提示、失败状态与错误提示、结束恢复按钮均仅在存活时执行，存活时保持保存当前任务、从对端下载安装、版本提示与错误处理逻辑",
            "行为：既有保存前校验、当前任务读取、对端插件下载覆盖安装、成功版本提示、失败提示与按钮禁用恢复逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncPluginUpdate1013ForTest 与对应 Hook（8 项：一键更新插件启动存活允许保存当前任务、一键更新插件启动主弹窗关闭时拒绝、保存完成后主弹窗存活允许下载并安装插件、保存完成后主弹窗关闭不再下载安装插件、插件更新成功后仅存活写状态并提示、插件更新失败后仅存活写失败状态并提示、插件更新结束仅存活恢复更新按钮、一键更新插件未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1012",
        title: "共享根保存校验后门控",
        body: [
            "自审问题：局域网独立共享根弹窗保存时逐个 await 读取目录后未再次检查弹窗是否关闭，读取期间关闭弹窗后仍会继续校验后续目录并持久化共享根配置，保存失败分支同样可能在弹窗关闭后操作按钮与提示",
            "实现：新增 lanRootsSaveLifecyclePlan 与 lanRootsSaveLifecycle1012ForTest；共享根保存按读取完成后、校验完成、保存成功、保存失败四阶段生成计划，读取完成后弹窗关闭立即停止校验不保存，校验完成且存活才持久化并禁用保存按钮，保存成功后始终刷新共享根监听且仅存活关闭弹窗并提示，失败仅存活恢复按钮与提示错误",
            "行为：既有目录可读性校验、空路径与不可读目录提示、共享根 ID 与名称回退、保存成功关闭提示、监听刷新及取消/删除/复制等逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanRootsSaveLifecycle1012ForTest 与对应 Hook（8 项：读取目录完成后弹窗存活允许继续校验、读取目录完成后弹窗关闭立即停止校验、校验完成且存活才持久化并禁用保存按钮、校验完成但弹窗关闭不保存共享根、保存成功后始终刷新共享根监听、保存成功后仅弹窗存活关闭并提示成功、保存失败仅弹窗存活恢复按钮并提示错误、共享根保存未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1011",
        title: "临时消息动作等待后门控",
        body: [
            "自审问题：主临时传送弹窗对待确认文本消息点复制时，先等待剪贴板写入完成再接收待确认请求，剪贴板写入期间弹窗关闭后迟到结果仍会接收并开始下载；打开待确认消息外部链接时，等待接收请求完成后再打开链接也未检查弹窗是否仍存活，关闭后迟到接受结果仍会调用系统打开外部链接",
            "实现：新增 lanTempMessageDeferredPlan 与 lanTempMessageDeferred1011ForTest；文本消息复制等待结束后按弹窗关闭状态与是否待确认决定是否接收待确认请求，打开外部链接在待确认请求接受完成后按弹窗关闭状态决定是否交由系统打开，弹窗关闭后动作静默结束不接收、不打开，存活时保持复制文本、记入接收历史、打开网页或外部链接及提示逻辑",
            "行为：既有文本消息复制、接收历史、外部协议二次确认、网页链接直接打开、同一请求处理中防重、待确认接受与错误提示逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempMessageDeferred1011ForTest 与对应 Hook（8 项：文本复制完成后存活允许接收待确认请求、文本复制完成后弹窗关闭不再接收待确认请求、非待确认文本复制完成后只结束动作不接收、外部链接待确认接受完成后存活允许打开链接、外部链接待确认接受完成后弹窗关闭不打开链接、外部链接无需接收确认时存活允许打开链接、弹窗关闭后两种延续动作均不接收也不打开、文本消息未知延续阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1010",
        title: "同步任务动作保存后门控",
        body: [
            "自审问题：局域网同步主弹窗的连接测试、差异预览、立即同步、还原本地更改与覆盖对端更改任务动作启动时先用 await saveCurrent 保存当前任务，保存完成后未检查主弹窗是否已关闭，弹窗关闭后的迟到保存结果仍会继续执行同步、预览或连接测试等数据与网络动作，结束清理也未按弹窗存活区分复位与刷新",
            "实现：新增 lanSyncMainWithTaskPlan 与 lanSyncMainWithTaskLifecycle1010ForTest；withTask 在启动前、保存完成后与 finally 三阶段按主弹窗关闭状态取得计划，启动前已关闭直接返回，保存完成后已关闭不再调用任务动作，finally 始终复位同步中标记且仅弹窗存活时刷新运行按钮，存活时保持连接测试、差异预览、立即同步、还原本地更改、覆盖对端更改及错误提示逻辑",
            "行为：既有任务动作保存当前编辑、连接测试回填共享根、差异预览、同步执行、还原本地更改与覆盖对端更改、批量删除保护与失败报告逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncMainWithTaskLifecycle1010ForTest 与对应 Hook（8 项：同步任务动作启动存活时允许保存当前任务、同步任务动作启动主弹窗关闭时拒绝、保存完成后主弹窗存活允许执行同步动作、保存完成后主弹窗关闭不再执行同步动作、任务动作结束始终复位同步中标记、任务动作结束时主弹窗存活才刷新运行按钮、任务动作结束主弹窗关闭时复位但不刷新界面、同步任务动作未知阶段一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1009",
        title: "同步内容配置输入返回门控",
        body: [
            "自审问题：同步内容配置的新建、重命名、新建互动与编辑互动在输入名称或勾选范围弹窗返回后未判断所属设置页或任务弹窗是否仍存活，界面关闭后的迟到返回值仍会修改并持久化配置，编辑互动还可能继续弹出下一层勾选弹窗",
            "实现：新增 syncProfilePromptResultPlan 与 syncProfilePromptResult1009ForTest；设置页新建与重命名先捕获设置页配置入口并在名称弹窗返回后按存活状态与确认结果取得计划，任务弹窗的 createSyncProfileInteractive、editSyncProfileInteractive 新增存活回调参数并在名称与范围弹窗每个等待点返回后校验，关闭或取消时直接返回原状态不修改列表不持久化不继续后续弹窗",
            "行为：任务弹窗的局域网同步对话框创建与编辑入口传入主弹窗关闭状态，关闭后不再落盘新配置或修改勾选；设置页配置新建、重命名、删除，任务配置切换与现有勾选、保存和提示逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 syncProfilePromptResult1009ForTest 与对应 Hook（8 项：新建配置名称已确认且存活允许继续创建并持久化、改名配置名称已确认且存活允许继续改名并持久化、任务表单新建配置名称存活允许继续后续步骤、任务表单编辑配置内容存活允许继续保存、设置页关闭后新建配置迟到名称不修改不保存、设置页关闭后改名配置迟到名称不修改不保存、任务表单关闭后新建或编辑配置迟到结果不修改不保存、未确认名称或未知动作一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1008",
        title: "同步设置维护确认执行门控",
        body: [
            "自审问题：设置页局域网同步维护操作的清空全部历史版本、重置全部同步基线、删除同步内容配置确认回调未判断设置页入口是否仍连接，设置页关闭后的陈旧确认仍会删除历史版本、清空基线或修改并保存同步内容配置，且按钮状态与提示可能写往已销毁界面",
            "实现：新增 lanSettingsMaintenanceConfirmExecutionPlan 与 lanSettingsMaintenanceConfirmExecution1008ForTest；三类确认回调先按设置页入口存活状态与操作类型取得执行计划，关闭后直接返回不执行删除、清空、保存、按钮禁用恢复、结果或失败提示；存活时保持原清空历史版本并显示数量及失败数、重置全部基线并显示任务与记录数、删除同步内容配置后回退默认并保存",
            "行为：既有三类确认文案、备份密码与导入导出、诊断支持包、共享根与任务管理、维护按钮与同步内容配置切换逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSettingsMaintenanceConfirmExecution1008ForTest 与对应 Hook（8 项：同步设置清空全部历史版本确认存活允许执行并禁用按钮、同步设置重置全部同步基线确认存活允许执行并禁用按钮、同步设置删除同步内容配置确认存活允许修改并保存、同步设置清空历史确认在设置页关闭后不执行、同步设置重置基线确认在设置页关闭后不执行、同步设置删除配置确认在设置页关闭后不执行、同步设置维护确认计划与设置存活门控一致、同步设置维护未知操作一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1007",
        title: "取消收藏确认执行门控",
        body: [
            "自审问题：设备发现弹窗、收藏编辑弹窗与局域网设备侧栏的取消收藏设备二次确认回调未判断所属弹窗或侧栏是否仍存活或连接，界面关闭后的陈旧确认仍会移除收藏、通知偏好变更、关闭编辑弹窗、渲染已销毁界面并提示",
            "实现：新增 lanFavoriteRemoveConfirmExecutionPlan 与 lanFavoriteRemoveConfirmExecution1007ForTest；三类来源的确认回调先按存活状态与目标取得执行计划，关闭后直接返回不修改收藏、不通知父界面、不关闭编辑弹窗、不渲染也不提示；存活时保持设备发现移除后通知并重绘、收藏编辑移除后关闭并通知、侧栏设备行与收藏列表移除并提示重绘，以及在线设备同时清理 tempSenderId 别名收藏",
            "行为：既有取消收藏确认标题、文案、确认与保留按钮、离线与预填收藏路径、收藏编辑弹窗探测与保存逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanFavoriteRemoveConfirmExecution1007ForTest 与对应 Hook（8 项：设备发现取消收藏确认存活允许移除并通知渲染、收藏编辑取消收藏确认存活允许移除并关闭通知、局域网设备栏取消收藏确认存活允许移除并提示渲染、设备发现弹窗关闭后取消收藏确认不修改收藏、收藏编辑弹窗关闭后取消收藏确认不修改收藏、局域网设备栏关闭后取消收藏确认不修改收藏、取消收藏确认计划存活与关闭门控一致、取消收藏未知目标一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1006",
        title: "临时传送主弹窗确认执行门控",
        body: [
            "自审问题：临时传送主弹窗的清空接收历史、取消接收、取消发送二次确认回调未判断主弹窗是否已关闭，关闭后的陈旧确认仍会清空历史、取消传输或中止发送并提示",
            "实现：新增 lanTempMainConfirmExecutionPlan 与 lanTempMainConfirmExecution1006ForTest；三类确认回调先按主弹窗关闭状态与确认类型取得执行计划，关闭后直接返回不修改数据、不刷新界面、不提示；存活时保持清空历史与刷新、取消接收并通知对端与提示、取消发送仅中止并提示原行为",
            "行为：既有三类确认文案、确认与取消按钮、清空历史提示、取消接收提示、取消发送提示与进行中发送中止逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempMainConfirmExecution1006ForTest 与对应 Hook（8 项：临时传送清空历史确认存活允许清空历史并刷新提示、临时传送取消接收确认存活允许取消接收并刷新提示、临时传送取消发送确认存活允许中止发送并提示、临时传送主弹窗关闭后清空历史确认不执行、临时传送主弹窗关闭后取消接收确认不执行、临时传送主弹窗关闭后取消发送确认不执行、临时传送确认计划存活三类确认均允许执行且与关闭门控一致、临时传送未知确认类型一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1005",
        title: "未同步中心批量处理确认执行门控",
        body: [
            "自审问题：未同步中心的批量处理未同步文件确认回调未判断弹窗是否仍存活，弹窗关闭后的陈旧确认仍会调用批量处理，启动同步、写回任务时间戳并触发完成后重扫",
            "实现：新增 lanUnsyncedBatchConfirmExecutionPlan 与 lanUnsyncedBatchConfirmExecution1005ForTest；确认回调先按弹窗存活与策略取得执行计划，关闭后直接返回不启动批量处理、不修改数据、不提示不重扫；存活时保持保留两者、本机覆盖、对端覆盖与跳过策略及结果提示和完成后重扫",
            "行为：既有批量处理确认文案、选中或全部项计算、策略下拉、跳过不改动任何内容提示、未同步中心扫描与缓存逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanUnsyncedBatchConfirmExecution1005ForTest 与对应 Hook（8 项：未同步中心保留两者确认存活允许同步并修改数据、未同步中心本机覆盖确认存活允许同步并修改数据、未同步中心对端覆盖确认存活允许同步并修改数据、未同步中心跳过策略确认存活只提示不修改数据、未同步中心弹窗关闭后四类策略确认均不执行、未同步中心确认存活允许提示并完成后重扫、未同步中心批量处理确认计划与存活门控一致、未同步中心未知策略一律拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1004",
        title: "同步主弹窗确认执行门控",
        body: [
            "自审问题：同步主弹窗的重置同步基线、批量删除保护、还原本地更改、覆盖对端更改四类确认回调未判断主弹窗是否已关闭，弹窗关闭后的陈旧确认仍会清空基线、启动同步并在完成后提示或写失败报告",
            "实现：新增 lanSyncMainConfirmExecutionPlan 与 lanSyncMainConfirmExecution1004ForTest；四类确认回调先按主弹窗存活与操作类型取得执行计划，关闭后不执行清空基线或同步、不提示不报错；存活时保持原重置基线、批量删除确认同步、还原本地更改、覆盖对端更改及结果提示行为",
            "行为：既有四类确认文案、批量删除保护阈值与二次确认、Receive Only 还原本地更改、Send Only 覆盖对端更改、主弹窗异步 UI 门控保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncMainConfirmExecution1004ForTest 与对应 Hook（8 项：同步主弹窗重置基线确认存活允许清空基线、同步主弹窗批量删除确认存活允许执行同步、同步主弹窗还原本地更改确认存活允许执行同步、同步主弹窗覆盖对端更改确认存活允许执行同步、同步主弹窗关闭后四类确认均不执行、同步主弹窗关闭后四类确认均不提示不报错、同步主弹窗存活确认允许提示并报告失败、同步主弹窗确认执行计划与主弹窗存活门控一致），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1003",
        title: "待确认访问清空与取消忽略确认执行门控",
        body: [
            "自审问题：待确认访问弹窗的清空待确认与全部取消忽略确认回调先修改持久数据，再由旧确认界面门控拦截渲染与提示，弹窗关闭后的陈旧确认仍会清空待确认项或取消忽略列表",
            "实现：新增 lanPendingConfirmExecutionPlan 与 lanPendingConfirmExecution1003ForTest；两类确认均先按弹窗存活与操作类型判断 mutateData，关闭后直接返回不修改不写界面不提示，存活时保持原清空待确认、全部取消忽略、重新渲染与结果提示行为",
            "行为：既有清空待确认文案与提示、全部取消忽略文案与提示、无待确认项与无已忽略项时的前置提示保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanPendingConfirmExecution1003ForTest 与对应 Hook（8 项：待确认清空存活允许清空待确认数据、待确认清空存活允许写回界面并提示、全部取消忽略存活允许恢复忽略数据、全部取消忽略存活允许写回界面并提示、待确认清空弹窗关闭后不执行清空数据、全部取消忽略弹窗关闭后不恢复忽略数据、待确认确认执行计划与界面门控保持一致、待确认弹窗关闭后两类确认均无数据副作用且静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1002",
        title: "同步记录清空确认执行门控与历史记录保护",
        body: [
            "自审问题：同步记录弹窗的清空确认回调先异步调用 clearLanSyncRuns，再由旧异步界面门控拦截刷新与提示，弹窗关闭后的陈旧确认仍会清空该任务的历史同步记录",
            "实现：新增 lanHistoryClearExecutionPlan 与 lanHistoryClearExecution1002ForTest；清空确认先按弹窗存活判断 clearData，关闭后直接返回不清空不刷新不提示，清空完成与重新加载后继续按存活门控写回界面与提示，存活时保持原清空、刷新与提示行为",
            "行为：既有清空确认文案、清空后重新加载同步记录并提示同步记录已清空、失败提示清空失败的交互保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanHistoryClearExecution1002ForTest 与对应 Hook（8 项：同步记录清空存活允许清空历史数据、同步记录清空存活允许写回界面、同步记录清空存活允许提示结果、同步记录弹窗关闭后不执行清空数据、同步记录弹窗关闭后不写回界面、同步记录弹窗关闭后不提示成功或失败、同步记录清空计划与异步界面门控保持一致、同步记录关闭后清空确认无数据副作用且静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1001",
        title: "实时事件与系统日志清空确认执行门控",
        body: [
            "自审问题：实时事件与系统日志弹窗的清空确认回调先执行 clearLanSyncEvents 或 clearLanSystemLogs，再由旧存活门控拦截界面写回，弹窗关闭后的陈旧确认仍会清空内存事件与日志",
            "实现：新增 lanEventsClearExecutionPlan 与 lanEventsClearExecution1001ForTest；系统日志与实时事件两个清空确认均先按弹窗存活与当前模式判断 clearData，关闭后直接返回不清空不写界面不提示，存活时保持原清空、刷新列表与状态文字并提示的行为",
            "行为：既有系统日志与实时事件两种模式的清空提示、清空后加载 0 条状态文字与列表刷新保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanEventsClearExecution1001ForTest 与对应 Hook（8 项：系统日志清空存活允许清空数据、系统日志清空存活允许写回界面并提示、实时事件清空存活允许清空数据、实时事件清空存活允许写回界面并提示、系统日志弹窗关闭后不执行清空数据、实时事件弹窗关闭后不执行清空数据、事件日志清空计划与界面写回门控保持一致、事件日志关闭后清空确认无数据副作用且静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.1000",
        title: "最近变更清空确认执行门控与持久记录保护",
        body: [
            "自审问题：最近变更弹窗的清空确认回调先无条件执行 clearLanRecentChanges，再由旧存活门控拦截界面写回，弹窗关闭或脱离文档后的陈旧确认仍会清空持久记录并向其他窗口广播",
            "实现：新增 lanRecentClearExecutionPlan 与 lanRecentClearExecution1000ForTest；清空确认先按弹窗存活且已挂载判断 clearData，关闭或脱离文档后直接返回不清空不写界面不提示，存活且挂载时保持清空记录、清空本地列表并提示已清空",
            "行为：既有清空确认文案、清空后刷新任务下拉与列表并提示最近变更已清空的行为保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanRecentClearExecution1000ForTest 与对应 Hook（8 项：最近变更清空存活且挂载允许清空数据、最近变更清空存活且挂载允许写回界面并提示、最近变更弹窗关闭后不执行清空数据、最近变更弹窗脱离文档后不执行清空数据、最近变更弹窗关闭且脱离后不执行清空数据、最近变更清空计划与界面写回门控保持一致、最近变更关闭后清空确认无数据副作用且静默、最近变更脱离后清空确认无数据副作用且静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.999",
        title: "历史版本确认操作存活门控与异步状态保护",
        body: [
            "自审问题：历史版本弹窗的批量恢复、删除单条与清空全部确认回调未判断弹窗是否仍存活，弹窗销毁后确认操作仍会继续执行并改写忙碌标志与选择状态",
            "实现：新增 lanVersionsMutationPlan 与 lanVersionsMutation0999ForTest；开始阶段、成功结果与异常结果均按弹窗存活门控，销毁后不执行不写状态不重载不渲染，存活成功按操作类型重置忙碌并提示与重载，存活失败提示错误并按需重置忙碌和重渲染",
            "行为：既有批量恢复后清理选择并展示失败清单、删除单条后清空错误并刷新、清空全部后清理选择与错误并刷新、以及各操作忙碌防重的交互保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanVersionsMutation0999ForTest 与对应 Hook（8 项：存活开始阶段允许恢复与清空执行、存活开始阶段允许删除执行且不重置忙碌、存活成功允许恢复与清空写状态重载并重置忙碌、存活成功允许删除写状态重载且不重置忙碌、存活失败恢复与清空提示状态并重渲染且重置忙碌、存活失败删除提示状态并重渲染且不重置忙碌、弹窗销毁后开始阶段静默不执行、弹窗销毁后成功与失败均不写状态不重载不渲染），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.998",
        title: "侧栏更改目录弹窗回调存活门控与列表刷新保护",
        body: [
            "自审问题：侧栏局域网收发面板待处理传输的更改目录弹窗保存回调直接刷新接收列表，面板销毁后仍会触发刷新并改写已卸载状态，且 renderTransfers 自身缺少销毁保护",
            "实现：新增 lanTransferDestDialogPlan 与 lanTransferDestDialog0998ForTest；打开阶段仅存活且传输仍为待处理时打开弹窗，保存回调仅在面板存活时刷新列表，renderTransfers 开头增加 disposed 提前返回，销毁后打开与保存回调均静默不写界面",
            "行为：既有仅对待处理传输显示并打开更改目录弹窗的条件、保存目录后强制刷新接收列表的行为保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferDestDialog0998ForTest 与对应 Hook（8 项：存活待处理打开更改目录弹窗、存活待处理打开弹窗时不刷新列表、存活非待处理不打开弹窗不刷新、面板销毁后打开阶段不弹窗不刷新不提示、存活保存回调刷新列表、存活保存回调不打开弹窗不提示、面板销毁后保存回调不刷新不弹窗、面板销毁后任意待处理状态均静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.997",
        title: "侧栏手动路径添加防重、异常兜底与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板手动输入路径添加入口异步排队无防重、无异常捕获与面板存活判断，重复点击会排队重复添加，面板销毁后仍会修改状态并清空已卸载的输入框",
            "实现：新增 lanTransferAddPathPlan 与 lanTransferAddPath0997ForTest；按 addingPath 防重，忙碌提示正在添加路径稍候，空路径只在存活时提示，确认允许后在存活时执行添加并按既有条件清空输入，异常仅存活提示添加路径失败，面板销毁后不执行不清空不提示",
            "行为：既有空路径提示、添加成功后清空输入框条件与由 addPaths 统一给出的添加结果提示保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferAddPath0997ForTest 与对应 Hook（8 项：存活忙碌阻止添加并提示稍候、存活空路径阻止添加并提示、存活允许添加且结果允许清空输入、存活结果允许应用界面且不重复提示、存活异常提示错误但不清空输入、面板销毁后忙碌与空路径不提示、面板销毁后成功结果不清空输入不应用界面、面板销毁后异常不提示不应用界面不清空输入），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.996",
        title: "侧栏复制连接码防重、异常兜底与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板的复制连接码按钮异步写入剪贴板后无防重与面板存活判断，面板销毁后仍会弹出已复制或连接码提示，外层生成连接码异常也无兜底",
            "实现：新增 lanTransferCopyCodePlan 与 lanTransferCopyCode0996ForTest；按 copyingCode 防重，复制中提示正在复制连接码且不重复执行，区分复制成功、剪贴板失败回退显示连接码、未开启临时接收无连接码与异常四种结果，仅存活时提示，面板销毁后静默且不重置忙碌",
            "行为：已有复制成功提示连接码已复制、剪贴板不可用回退显示连接码与未开启提示文案保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferCopyCode0996ForTest 与对应 Hook（8 项：存活复制成功允许执行提示已复制并重置忙碌、存活剪贴板失败允许执行提示连接码并重置忙碌、存活无连接码允许执行提示开启并重置忙碌、存活异常允许执行只提示错误不提示信息、忙碌时提示稍候且不重复执行、面板销毁后复制成功静默不应用界面、面板销毁后剪贴板失败与无码静默、面板销毁后异常静默且不重置忙碌），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.995",
        title: "侧栏发送临时文件结果门控与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板发送临时文件的 doSend 在异步发送完成或失败后直接写进度并弹提示，面板销毁后仍会更新已卸载节点与弹出成功或失败消息，收尾再次渲染进度",
            "实现：新增 lanTransferSendPlan 与 lanTransferSend0995ForTest；发送前忙碌、无路径、无目标门控仅在存活时提示信息，发送成功与失败仅在存活时写进度并分别只提示成功或错误，发送记录落盘与选中清理保持，面板销毁后结果静默且收尾不渲染",
            "行为：正常发送成功提示与完成进度、失败原因提示、发送中防重提示及发送完成后扫描刷新保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferSend0995ForTest 与对应 Hook（8 项：存活忙碌阻止发送并提示稍候、存活无路径阻止发送并提示、存活无目标阻止发送并提示、存活发送成功应用界面提示成功、存活发送失败应用界面只提示错误、面板销毁后成功结果不提示不应用界面、面板销毁后失败结果不提示不应用界面、面板销毁后阻止发送且不提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.994",
        title: "侧栏打开接收目录失败提示、防重与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板临时传输卡的打开接收目录按钮调用不返回结果的包装函数，目录不存在、系统打开失败或调用异常时没有错误提示，也无防重与异常捕获，面板销毁后仍可能弹出错误",
            "实现：新增 lanTransferOpenFolderPlan 与 lanTransferOpenFolder0994ForTest；入口改用 openLanTempReceiveFolderResult 按结果处理，按传输 ID 记录打开中集合防重，打开中提示稍候且不重复执行，成功不提示错误，失败或异常仅存活提示无法打开接收目录原因，面板销毁后静默",
            "行为：既有接收目录打开成功时由系统定位文件夹的行为保持不变，失败提示文案与主临时传送弹窗的无法打开接收目录提示语义一致，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferOpenFolder0994ForTest 与对应 Hook（8 项：存活打开成功允许执行不提示错误且重置忙碌、存活打开失败允许执行提示错误并重置忙碌、存活打开异常允许执行提示错误并重置忙碌、忙碌时提示稍候且不重复执行、忙碌时不提示错误不重置忙碌、面板销毁后打开成功静默、面板销毁后打开失败与异常静默、存活打开成功与失败均不提示提示信息），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.993",
        title: "侧栏接受临时传输防重、异常兜底与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板临时传输卡的接受按钮异步调用无防重、无异常捕获，同一会话连续点击会并发进入接受流程，接受过程中抛出异常会成为未处理拒绝，面板销毁后仍会刷新列表或提示错误",
            "实现：新增 lanTransferAcceptPlan 与 lanTransferAccept0993ForTest；按会话 ID 记录 acceptingIds 防重，忙碌时提示正在接收该传输且不重复执行，成果区分正常接受、失败视图和异常三种结果，失败与异常仅存活提示错误并刷新，正常接受仅存活刷新，面板销毁后静默不刷新不重置忙碌",
            "行为：既有接受成功后的列表刷新、失败视图提示接收目录创建失败原因和接收完成后打开提示行为保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferAccept0993ForTest 与对应 Hook（8 项：存活正常接受允许执行并刷新重置忙碌、存活失败结果允许执行提示错误并刷新、存活异常结果允许执行提示错误并刷新、忙碌时提示稍候且不重复执行、忙碌时提示不刷新不重置忙碌、面板销毁后正常接受静默、面板销毁后失败与异常静默、存活正常接受不提示提示或错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.992",
        title: "侧栏选择路径防重、降级异常兜底与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板的添加文件与添加文件夹入口异步选择原生路径时无防重、无异常捕获，通用文件选择对话框降级抛出会成为未处理拒绝，选择器返回前面板销毁后仍会继续添加来源并修改状态",
            "实现：新增 lanTransferPickPathsPlan 与 lanTransferPickPaths0992ForTest；add-files 与 add-dir 共用 pickingPaths 防重，选择阶段异常仅存活提示选择失败错误，添加阶段异常仅存活提示添加失败警告，取消选择不提示，面板销毁后不允许继续添加并静默，添加成功提示继续由 addPaths 统一给出不重复提示",
            "行为：正常选择文件或文件夹后添加、防重提示正在选择、取消不添加与既有拖拽和手动路径添加行为保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferPickPaths0992ForTest 与对应 Hook（8 项：存活选择成功且有路径允许添加、存活选择取消不允许添加不提示、存活选择失败提示错误不允许添加、存活添加阶段失败提示警告、面板销毁后选择成功不允许添加并静默、面板销毁后选择失败静默、存活添加阶段成功不重复提示且重置忙碌、销毁后不应用界面不提示不重置忙碌），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.991",
        title: "侧栏移除发送来源防重、保存失败回滚与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板移除发送来源的接口先改写内存中的来源与发送历史再保存，保存失败时不回滚导致内存与磁盘不一致；入口异步 IIFE 无异常捕获与防重，重复点击同一来源可能重复移除，面板销毁后仍会提示或刷新",
            "实现：新增 lanTransferRemoveSourcePlan 与 lanTransferRemoveSource0991ForTest；removeLanTransferSource 保存失败时恢复来源原位置与发送/已见/变更记录，入口按来源 ID 记录移除中集合防重，移除失败仅存活提示错误，移除后刷新失败仅存活提示警告，成功且确实移除时提示已移除，来源不存在和面板销毁后静默",
            "行为：来源移除后仍被上层文件夹覆盖的文件保留发送记录与版本，正常移除后的扫描刷新与提示保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferRemoveSource0991ForTest 与对应 Hook（8 项：存活移除成功提示已移除、存活来源不存在不提示、存活移除失败只提示错误、存活刷新失败提示警告不提示错误、面板销毁后移除成功静默、面板销毁后移除失败静默、存活结果允许应用界面、销毁后不应用界面且不提示任何类型），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.990",
        title: "侧栏保存接收目录防重、失败回滚与过期请求静默",
        body: [
            "自审问题：侧栏局域网收发面板「保存目录」直接修改内存目录并等待 saveConfig，保存失败没有捕获、不会回滚内存旧值并产生未处理拒绝；缺少防重，面板销毁后仍会刷新控件与提示，路径解析完成后也可能覆盖更新请求的界面状态",
            "实现：新增 lanTransferDirSavePlan 与 lanTransferDirSave0990ForTest；保存期间禁用按钮防重，保存前失败回滚旧目录并仅存活提示错误，保存后成功或失败均保留已保存值，返回路径前累加请求序号并按面板存活与最新序号决定是否刷新与提示，过期请求和销毁后全部静默",
            "行为：接收目录保存后的路径解析成功提示、解析失败退回通用保存成功提示、目录输入与接收控件刷新语义保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferDirSave0990ForTest 与对应 Hook（8 项：保存前成功保留新值并允许刷新界面、保存前失败需要回滚旧值、保存前失败仅存活提示错误、保存后失败不回滚且存活提示警告、保存后成功且仍是最新请求提示成功、保存后成功但已被更新请求取代不提示不刷新、面板销毁后保存前失败仍回滚但静默不刷新、面板销毁后保存后成功或失败均静默不刷新），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.989",
        title: "侧栏添加发送来源串行化、结果提示统一与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板的添加发送来源可被拖入、选文件、选文件夹、输入路径并发调用，后一次添加的扫描会因前一次扫描占用而被跳过；异步添加完成后不检查面板销毁状态仍提示，onDrop 的 then 分支存在重复提示且缺少异常兜底",
            "实现：新增 lanTransferAddResultPlan 与 lanTransferAddResult0989ForTest；addPaths 改为 Promise 链串行执行，内部完整捕获添加与扫描异常，统一按结果提示错误、合并跳过数量、已添加或已在发送清单，面板销毁后静默；拖入入口直接交给 addPaths 并传入跳过数量，移除重复 then 提示",
            "行为：拖入、选文件、选文件夹、输入路径的添加与扫描语义保留，自动扫描/取消扫描/发送后重扫保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferAddResult0989ForTest 与对应 Hook（8 项：存活添加成功提示已添加、存活部分失败只提示错误不提示已添加、存活存在跳过项时合并提示跳过数量、存活无新增时提示已在发送清单、面板销毁后添加成功静默、面板销毁后添加失败静默、面板销毁后跳过提示静默、各类结果提示严格互斥），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.988",
        title: "侧栏局域网收发设置开关保存一致性与销毁静默",
        body: [
            "自审问题：侧栏局域网收发面板的临时接收开关保存后刷新发现、注册或停止服务异常时，catch 会把已保存的内存配置回滚为旧值；自动接收与同名覆盖开关缺少异常捕获与防重，保存失败会产生未处理拒绝，面板销毁后异步收尾仍可能提示或改控件",
            "实现：新增 lanTransferSettingSavePlan 与 lanTransferSettingSave0988ForTest；三个开关保存前失败回滚内存旧值并仅在面板存活时提示错误，保存后成功或后续刷新失败均保留已保存值，后续失败仅在存活时提示警告，保存后各步骤分别兜底，面板销毁后全部静默且不恢复控件",
            "行为：临时接收、自动接收（与仅收藏互斥的规范化）、同名覆盖的既有成功文案与服务启停逻辑保持，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTransferSettingSave0988ForTest 与对应 Hook（8 项：保存前成功保留新值不回滚、保存前失败回滚旧值、保存前失败存活提示错误、保存后失败不回滚且存活提示警告、保存后成功保留已保存值且不提示异常、面板销毁后保存前失败仍回滚但静默、面板销毁后保存后失败不回滚且静默、存活允许恢复控件并刷新界面销毁后不刷新），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.987",
        title: "同步任务自动同步模式切换防重、失败回滚与关闭静默",
        body: [
            "自审问题：同步任务主弹窗的自动同步模式下拉框使用 void setLanSyncForceMode(...).then(...) 且无 catch，保存失败会产生未处理 Promise 拒绝、下拉不回滚也无错误提示；快速切换可能并发；底层 setLanSyncForceMode 在保存失败时未回滚内存模式，保存后触发同步的 Promise 拒绝也未隔离",
            "实现：新增 lanSyncForceModePlan 与 lanSyncForceMode0987ForTest；下拉切换期间禁用控件并防重，成功按返回值应用并提示，失败恢复为当前已提交模式并提示错误，关闭后静默且不重置忙碌；setLanSyncForceMode 保存失败回滚内存模式，保存后的自动同步触发增加 catch 隔离，停止/恢复条件标记异常不影响已保存模式",
            "行为：强制启动、强制停止与恢复按任务条件三种文案和触发逻辑保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncForceMode0987ForTest 与对应 Hook（8 项：存活空闲允许切换并禁用下拉、切换进行中拒绝重复切换、弹窗关闭后拒绝切换、存活成功应用界面并提示成功、存活成功重置忙碌并恢复下拉、存活失败应用界面并提示错误且恢复下拉、关闭后成功不应用界面不提示不重置忙碌、关闭后失败不应用界面不提示不重置忙碌），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.986",
        title: "临时接收开关保存前失败回滚、保存后失败保留已保存值",
        body: [
            "自审问题：临时收发主弹窗「允许临时接收」开关把 saveConfig 与保存后的发现刷新、同步代理注册、停止局域网服务放在同一个 try 中；配置已保存到磁盘后，如果后续步骤抛错，catch 会把内存开关回滚为旧值，界面与配置不一致",
            "实现：新增 lanTempRecvEnabledPlan 与 lanTempRecvEnabled0986ForTest；区分保存前失败与保存后失败，只有保存前失败才回滚内存配置，保存后失败保持已保存值并仅在存活时提示警告，刷新发现、代理注册与停止服务分别捕获以便其余步骤继续，关闭后全部静默且不更新界面",
            "行为：开启临时接收时启动局域网服务失败仍回滚并提示，关闭临时接收时的取消传输、取消共享扫描、停止共享与关闭提示保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempRecvEnabled0986ForTest 与对应 Hook（8 项：保存前成功保留已保存值不回滚、保存前失败需要回滚到旧值、保存前失败仅在存活时提示错误、关闭后保存前失败仍回滚但静默、保存后成功保留已保存值且不提示异常、保存后后续失败不回滚且存活时提示警告、关闭后保存后失败不回滚且静默不提示、存活刷新界面而关闭后不刷新），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.985",
        title: "发送清单条目打开防重、结果存活门控与异常兜底",
        body: [
            "自审问题：临时收发主弹窗发送清单中每个条目的「打开」按钮直接等待系统打开，没有纳入主弹窗打开动作防重，连续点击可重复唤起系统打开；结果处理没有异常兜底，系统打开抛错时不会给出提示",
            "实现：新增 lanTempPickedOpenPlan 与 lanTempPickedOpen0985ForTest；发送清单条目打开前按弹窗关闭与打开忙碌门控，打开期间占用忙碌防止重复点击，返回后仅在存活时按成功或失败应用界面，失败保留无法打开所选项目弹窗，异常仅在存活时提示错误，关闭后全部静默且不重置忙碌",
            "行为：发送清单条目打开文件、打开失败弹窗、移动端不处理、普通移除与清空路径保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempPickedOpen0985ForTest 与对应 Hook（8 项：存活空闲允许打开条目、打开进行中拒绝重复点击、弹窗关闭后拒绝打开、存活打开成功应用界面不弹无法打开提示、存活打开失败弹出无法打开提示并重置忙碌、存活打开异常提示错误并重置忙碌、关闭后打开成功不应用界面不重置忙碌、关闭后打开失败或异常均静默不弹窗不提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.984",
        title: "发送启动防重、自动选文件门控与下载占用提示",
        body: [
            "自审问题：临时收发主弹窗文件发送入口在等待自动选择文件期间没有进入发送忙碌状态，连续点击会重复进入并在选择器仍打开时误报未添加内容，也可与文本发送等入口并发；自动选文件阶段缺少异常兜底",
            "实现：新增 lanTempSendStartPlan 与 lanTempSendStart0984ForTest；发送启动按弹窗关闭、发送或启动中、共享下载中与是否已有发送内容决定允许、提示下载占用与是否需要先自动选文件；选完后仅在存活且有内容时继续，存活无内容提示缺失，关闭后静默；自动选文件异常捕获后仅存活提示；文本发送同步尊重发送启动状态",
            "行为：文件发送在已有内容时直接发送、无内容时先自动选文件、多设备模式转后台发送、单设备模式进入发送进度、共享下载期间提示等待、取消选择后的缺失提示保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempSendStart0984ForTest 与对应 Hook（8 项：存活空闲已有内容允许直接发送不选文件、存活空闲无内容允许并需要先自动选文件、发送中或启动中静默拒绝重复点击不提示下载占用、共享下载中存活空闲拒绝发送并提示等待、关闭后拒绝启动且不提示下载占用、存活选完已有内容继续发送、存活选完仍无内容提示缺失且不继续、关闭后选完不继续也不提示缺失），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.983",
        title: "共享下载启动防重、自动选文件异常兜底与结果存活门控",
        body: [
            "自审问题：临时收发主弹窗「共享下载」与「发送链接」启动流程在等待自动选择文件期间没有启动防重，连续点击会并发进入或误报未选择文件；自动选文件阶段缺少异常兜底；共享扫描成功后未检查弹窗存活即刷新发现状态并弹出成功提示，关闭弹窗后仍会显示开始共享提示",
            "实现：新增 lanTempShareStartPlan 与 lanTempShareStartUiPlan；启动前按关闭与启动中拒绝并决定是否先自动选文件，选完后仅在存活且有路径时继续，存活但无路径提示缺失，关闭后静默；自动选文件异常捕获后仅存活提示；启动结果按成功、取消与失败区分，关闭后不刷新发现列表不提示，取消仍按路径是否变化决定是否提示",
            "行为：共享下载与发送链接的启动校验、扫描进度、取消扫描、失败提示和启动后的按钮状态保持既有语义，启动状态清理在关闭后仍无条件执行，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempShareStart0983ForTest 与对应 Hook（8 项：存活空闲已有路径允许直接开始不选文件、存活空闲无路径允许并需要先自动选文件、启动中拒绝重复点击且不选文件不提示、弹窗关闭后拒绝启动、存活选完已有路径继续开始、存活选完仍无路径提示缺失且不继续、关闭后选完不继续也不提示缺失、结果提示存活按成功取消失败区分且关闭后全部静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.982",
        title: "共享文件下载收尾目录查询异常兜底、存活门控与忙碌延续",
        body: [
            "自审问题：临时收发弹窗共享文件下载收尾阶段会在 try/catch 之外直接 await 读取接收目录，读取失败会产生未处理拒绝；下载阶段结束后提前恢复空闲状态，读取目录期间可被第二次下载并发覆盖收尾状态；读取返回后也未检查弹窗是否已关闭即写入进度文字、弹出提示并刷新界面",
            "实现：新增 lanTempDownloadFinishPlan 与 lanTempDownloadFinish0982ForTest；收尾按弹窗关闭、任务取消、部分失败与是否已有保存目录决定是否查询目录、提示成功或失败及刷新界面；关闭后不查询目录不提示不刷新，存活取消只刷新，失败只提示失败，成功缺少目录时才查询并捕获读取异常，读取期间保持下载忙碌并在返回后再次校验弹窗存活",
            "行为：成功时仍显示下载数量与保存目录，目录读取失败时保留已下载数量并提示读取失败，部分文件失败时仍显示完成数量与首个失败原因，取消与关闭的静默语义不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempDownloadFinish0982ForTest 与对应 Hook（8 项：存活成功已有目录不查询目录并提示成功刷新、存活成功缺少目录需查询目录并提示成功刷新、存活失败已有目录不查询目录只提示失败、存活失败缺少目录也不查询目录、存活已取消不提示不查询但刷新界面、关闭后成功不查询目录不提示不刷新、关闭后失败不提示不刷新且不查询目录、关闭后取消静默不刷新），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.981",
        title: "主临时传送弹窗二维码识图防重、存活门控与异常兜底",
        body: [
            "自审问题：临时收发主弹窗「扫描二维码」入口在识图等待期间没有防重，重复点击会并发识图；识图返回后没有检查弹窗是否已关闭，迟到结果仍会写入连接码、令牌、PIN 输入框并弹出识别提示，识图异常也只会无条件提示",
            "实现：新增 lanTempQrScanActionPlan 与识图中门控；识图进行中忽略重复触发，返回后仅在弹窗存活时按无效二维码、设备 ID 未发现、识别成功填入、无内容与异常结果分别处理，关闭后所有迟到结果不写输入框不提示不重置界面，异常仅在存活时提示",
            "行为：存活时二维码识别的连接码/地址/令牌/PIN 回填、对端名称提示、设备 ID 未发现提示与异常提示保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempQrScan0981ForTest 与对应 Hook（8 项：存活空闲允许并可重置、识图成功填入提示重置、无效二维码仅提示、设备 ID 未发现仅提示、异常仅提示错误、无内容静默重置、识图中拒绝重复、关闭后所有结果不填入不提示不重置），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.980",
        title: "主临时传送弹窗发送模式切换保存失败回滚与并发防重",
        body: [
            "自审问题：临时收发主弹窗发送模式切换在保存配置前就清除后台任务并改写内存模式，保存失败时既不回滚模式与配置也不恢复下拉框，反而仍继续弹出已切换成功提示；保存进行中连续切换也没有防重",
            "实现：新增 lanTempSendModeSavePlan 与发送模式保存中门控；保存成功后采用新模式并在切到单设备时清除后台任务，保存失败时回滚内存模式、配置与下拉框且不弹成功提示，仅存活时刷新按钮与提示，关闭后保存结果仍按成功/失败处理数据但不写界面，保存进行中忽略重复切换并恢复下拉值",
            "行为：存活时单设备/多设备切换、清除后台发送任务与成功提示保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempSendModeSave0980ForTest 与对应 Hook（8 项：存活成功切多设备采用新模式刷新提示不清任务、存活成功切单设备清任务刷新提示、存活失败回滚原模式不清任务不提示成功、存活失败提示错误并重置忙碌、切单设备失败回滚多设备不清任务、关闭后成功不刷新提示、关闭后失败仍回滚且静默、关闭后切单设备按结果处理任务且不碰界面），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.979",
        title: "主临时传送弹窗路径选择防重、存活门控与异常兜底",
        body: [
            "自审问题：临时收发主弹窗的「选择文件」「选择文件夹」按钮在系统选择器等待期间没有防重，重复点击会并发打开多个选择器；选择器返回后也没有检查弹窗是否已关闭，迟到路径仍会写入已销毁弹窗的发送清单并触发渲染，选择器异常也没有提示兜底",
            "实现：新增 lanTempPickPathsPlan 与 pickPathsFromUi 统一处理文件/文件夹选择；选择进行中忽略重复触发，选择返回后仅在弹窗存活时应用路径，选择异常仅在存活时提示失败，忙碌状态仅在存活允许时重置，关闭后迟到结果静默忽略",
            "行为：存活时选择文件/文件夹后加入发送清单、路径去重与共享扫描停止等既有行为保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempPickPaths0979ForTest 与对应 Hook（8 项：存活空闲允许并可重置、存活选到路径应用不报错、存活异常仅提示错误、进行中拒绝重复不碰忙碌、关闭空闲忽略、关闭后迟到路径不写清单、关闭后异常静默、进行中失败也彻底忽略），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.978",
        title: "主临时传送弹窗剪贴板粘贴结果门控与接收快捷键统一防重",
        body: [
            "自审问题：临时收发主弹窗的剪贴板粘贴在等待读取返回期间关闭弹窗后仍会写入发送清单或弹出提示，finally 仍恢复已销毁按钮，读取异常也没有兜底；接收请求的键盘接受快捷键绕过按请求防重，可能与点击并发接受同一请求且异常未处理",
            "实现：新增 lanTempPasteUiPlan，剪贴板粘贴在读取返回后按弹窗存活状态与文本/图片/通知/错误结果门控是否写入发送清单、是否提示与是否恢复按钮，并补充异常提示；键盘接受快捷键改走 runReceiveAction 按请求防重与异常兜底，接受或拒绝后仅在存活时重绘列表",
            "行为：存活时剪贴板文本/图片加入发送清单、过长/权限/不支持/无内容提示与按钮恢复保持既有语义，关闭后不改清单不提示不碰按钮；键盘接收快捷键的接受、拒绝与列表刷新语义保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempPasteUi0978ForTest 与对应 Hook（8 项：存活文本/图片写清单并提示恢复、存活通知/错误仅提示恢复、关闭后文本/图片不写不提示不恢复、关闭后通知与错误静默、关闭后所有结果均不碰界面），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.977",
        title: "主临时传送弹窗接收请求动作防重与异常兜底",
        body: [
            "自审问题：临时收发主弹窗接收请求列表中，接受请求、复制待接收文本并记入历史、确认打开消息链接并记入历史等异步动作没有按请求防重与异常兜底，重复点击可能并发接受同一请求，异步抛错会产生未处理拒绝且失败后仍继续显示成功提示；打开接收目录也没有异常捕获",
            "实现：新增 lanTempReceiveActionPlan 与主弹窗内按请求 ID 的接收动作助手，接受请求、复制文本消息、确认打开外部链接统一走门控与 try/catch/finally，处理中忽略同一请求的重复动作，失败时仅在存活时提示并重绘列表，关闭后静默；打开接收目录接入既有打开动作门控与异常提示",
            "行为：接受后的失败与全跳过提示、文本复制并记入历史、确认打开链接后提示与列表/历史刷新、打开接收目录提示保持既有语义，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempReceiveAction0977ForTest 与对应 Hook（8 项：存活空闲成功仅重绘、存活失败提示并重绘、处理中拒绝重复、处理中成功也忽略、关闭后失败静默、关闭后成功不重绘、关闭且处理中失败彻底静默、所有被忽略动作均不提示不重绘），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.976",
        title: "主临时传送弹窗开关设置保存门控与失败回滚",
        body: [
            "自审问题：临时收发主弹窗的自动接收、仅自动接收收藏设备、同名覆盖、接收/发送校验和、保存历史、第三方互传兼容、网页互传及其自动接收、共享下载自动接受、传送完成后自动关闭等开关直接等待配置保存，缺少保存中防重、失败回滚与异常提示，关联双配置键的自动接收开关失败时还会遗留半更新状态",
            "实现：新增 lanTempMainToggleSaveDecision 与 lanTempMainToggleSaveApply，并在主弹窗内提供统一开关保存助手；每个开关保存期间按配置键防重，保存失败时回滚该开关涉及的一个或多个配置键、恢复控件并仅在存活时刷新相关面板与提示错误，关闭后失败仍回滚但界面静默",
            "行为：自动接收与仅自动接收收藏设备互斥关系、第三方互传兼容关闭时取消共享扫描/停止共享、网页互传及共享下载自动接受联动刷新、自动关闭倒计时取消等既有行为保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempMainToggleSave0976ForTest 与对应 Hook（8 项：存活空闲允许、保存中拒绝并恢复控件、关闭拒绝、成功不回滚不提示、失败回滚关联多键、失败不误改无关键、存活失败刷新并提示、关闭失败仍回滚但静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.975",
        title: "主临时传送弹窗发送完成提示与进度写回门控",
        body: [
            "自审问题：临时收发主弹窗发送过程中关闭弹窗后，发送完成仍会弹出成功提示，发送失败仍会弹出 PIN 错误并聚焦输入框，finally 分支仍会重绘已销毁的发送进度与传输列表",
            "实现：新增 lanTempSendCompletionUiAction，按弹窗存活状态与发送结果（成功/取消/失败）决定是否写回界面、提示成功或失败、聚焦 PIN 输入框与重绘进度；发送成功提示、PIN 错误反馈与 finally 重绘统一经过该门控，数据状态清理与确认对话框取消保持无条件执行",
            "行为：弹窗存活时发送成功、取消、失败及 PIN 错误提示与既有行为一致，关闭后所有迟到的成功提示、错误提示、PIN 聚焦与进度重绘静默忽略，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempSendCompletion0975ForTest 与对应 Hook（8 项：存活成功写回并仅提示成功且不聚焦 PIN、存活取消仅写回不提示、存活失败提示并聚焦 PIN、关闭后成功/取消/失败均静默且不写进度、关闭后失败不聚焦 PIN、关闭后所有结果均不写回），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.974",
        title: "主临时传送弹窗设置保存防重与失败回滚",
        body: [
            "自审问题：临时收发主弹窗的保存接收目录、保存接收 PIN、保存网页互传独立 PIN 三个按钮缺少并发保存防重、配置保存失败回滚与异常提示，保存抛错时没有界面兜底且内存配置可能已改写",
            "实现：新增 lanTempMainSettingSaveGate 与 lanTempMainSettingSaveResult；三个保存按钮增加进行中门控，保存期间拒绝重复触发，保存失败时回滚对应内存配置并仅在主弹窗存活时提示错误，保存成功仅在存活时刷新对应控件并提示，关闭后迟到结果静默忽略",
            "行为：主临时传送弹窗接收目录、接收 PIN、网页互传独立 PIN 的保存内容、保存后广播与同步代理刷新、接收/网页互传控件刷新行为保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempMainSettingSave0974ForTest 与对应 Hook（8 项：存活空闲允许保存、保存中拒绝重复、关闭拒绝保存、成功恢复并提示且不回滚、失败恢复提示并回滚、关闭失败静默仍回滚、关闭成功静默不回滚、关闭且保存中仍拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.973",
        title: "主临时传送弹窗打开类按钮防重与异常兜底",
        body: [
            "自审问题：临时收发主弹窗的网页模板目录、接收目录与历史记录打开按钮缺少异步动作进行中防重与异常兜底，连续点击会并发发起系统打开，打开调用抛错时没有界面提示",
            "实现：新增 lanTempMainOpenActionGate 与 lanTempMainOpenActionFailure；网页模板目录、打开接收目录、历史记录打开文件/打开目录按钮共享打开动作门控，动作进行中与主弹窗关闭后拒绝触发，异常时仅在主弹窗存活时恢复按钮并提示，结果返回后在存活时恢复可重试",
            "行为：主临时传送弹窗原有的网页模板目录、接收目录、历史记录打开与错误提示行为保持不变，移动端保存路径提示保持不变，关闭后迟到的异常与结果静默忽略，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempMainOpenAction0973ForTest 与对应 Hook（8 项：存活空闲允许打开、进行中拒绝重复、关闭拒绝打开、关闭且进行中拒绝、存活异常恢复按钮、存活异常显示错误、关闭异常静默、恢复后可再次触发且关闭后仍拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.972",
        title: "临时收发辅助弹窗异步按钮防重与异常兜底",
        body: [
            "自审问题：临时收发历史详情弹窗的打开文件/打开所在文件夹按钮，以及无法打开文件提示弹窗的打开所在文件夹按钮，缺少异步动作进行中防重与异常兜底，重复点击会并发发起系统打开，打开调用抛错时没有界面提示",
            "实现：新增 lanTempDialogAsyncGate 与 lanTempDialogAsyncFailure；三处打开按钮增加弹窗存活与动作进行中门控，异步调用期间拒绝重复触发，异常时仅在弹窗存活时恢复按钮并提示，结果返回后按弹窗存活状态恢复可重试，关闭后迟到的异常与结果静默忽略",
            "行为：临时收发历史详情与无法打开文件提示原有的打开文件、打开所在文件夹、无法打开提示、历史移除与刷新行为保持不变，移动端保存路径提示与无路径提示保持不变，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempDialogAsyncAction0972ForTest 与对应 Hook（8 项：空闲存活允许动作、进行中拒绝重复、关闭拒绝动作、进行中且关闭拒绝、存活异常恢复按钮、存活异常显示错误、关闭异常静默、恢复后可再次触发且关闭后仍拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.971",
        title: "打开文件提示销毁幂等与按钮异步动作门控",
        body: [
            "自审问题：临时收发自动打开提示弹窗没有显式销毁幂等包装，重复销毁会重复执行底层销毁；打开文件/所在文件夹按钮在异步结果返回前可被重复点击，且异步打开异常没有界面兜底",
            "实现：新增 lanTempOpenFileDestroyAction 与 lanTempOpenFileActionGate；打开文件提示弹窗增加首次销毁门控，仅当前提示释放全局状态并清理倒计时，被替换提示销毁不影响新提示；打开文件与所在文件夹按钮增加动作进行中与当前弹窗门控，并在结果返回后按当前弹窗归属写回提示，异常时恢复按钮可用并提示",
            "行为：临时收发自动打开提示的倒计时、关闭、打开文件、打开所在文件夹、无法打开提示与历史刷新行为保持不变；关闭或替换后迟到的打开/定位结果静默忽略，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempOpenFileLifecycle0971ForTest 与对应 Hook（8 项：首次销毁允许底层销毁、当前提示销毁释放状态并清计时、重复销毁拒绝且保留时间、被替换提示销毁不释放新状态、无倒计时销毁仍释放、空闲当前提示允许动作、动作进行中拒绝重复、替换或关闭后拒绝动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.970",
        title: "同步主弹窗异步入口提示与后续弹窗门控",
        body: [
            "自审问题：局域网同步主弹窗里标记管理、插件更新、二维码识图、设备发现扫描、强制模式切换、同步方案编辑、历史版本入口、连接测试与基线重置等异步入口，在弹窗关闭后仍会写状态、弹提示或打开后续弹窗",
            "实现：新增 lanSyncMainAsyncFollowupAction；保存后打开标记管理/历史版本、二维码识图结果与异常提示、插件更新成功/失败报告与提示及按钮恢复、设备发现定时刷新、强制模式切换提示、同步方案编辑回填、连接测试状态与基线重置提示均按主弹窗未关闭门控，后台保存、插件安装、配置写入与基线清理继续完成",
            "行为：同步主弹窗既有任务编辑、保存、预览、同步、更新插件、连接测试与设备发现行为保持不变；关闭后迟到的异步后续仅静默跳过界面与非必要弹窗，复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncMainAsyncFollowup0970ForTest 与对应 Hook（8 项：存活允许异步后续写回、关闭禁止写回、成功显示成功提示、成功允许打开后续弹窗、失败显示错误提示、失败不打开弹窗、关闭后成功与失败均静默、关闭后 UI 门控一致），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.969",
        title: "同步主弹窗销毁幂等与异步 UI 写回门控",
        body: [
            "自审问题：局域网同步主弹窗销毁包装没有幂等标记，重复销毁会重复移除监听与执行底层销毁；保存完成提示、任务操作失败报告、差异预览与同步进度/收尾状态在弹窗关闭后仍会写回界面或弹提示",
            "实现：新增 lanSyncMainUiApplies、lanSyncMainSaveToastAction、lanSyncMainAfterAction 与 lanSyncMainDestroyAction；主弹窗增加已关闭标记与销毁幂等，任务列表渲染、按钮刷新、对端列表、报告区、保存完成提示、任务操作异常报告、差异预览回调与同步进度/收尾状态均按未关闭门控，后台保存与同步数据操作继续完成",
            "行为：同步主弹窗任务切换、保存、差异预览、立即同步、批量删除确认、还原本地更改、覆盖对端更改、冲突合并、重启/暂停/取消、设备发现与关闭清理行为保持不变；关闭后迟到的异步回调仅静默跳过界面写回；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncMainDialogLifecycle0969ForTest 与对应 Hook（8 项：存活允许异步写回、关闭跳过异步写回、非静默保存显示提示、静默或关闭后不显示保存提示、任务成功存活写回、任务失败存活写错误报告、关闭后成功失败均不写回、销毁清理幂等仅首次销毁），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.968",
        title: "临时收发相关弹窗销毁幂等",
        body: [
            "自审问题：临时收发历史详情、无法打开、提示/确认、目标目录/待接收改名弹窗与证书身份弹窗的销毁包装仅 cleanup 幂等，主临时传送弹窗未包装销毁，重复调用 destroy 仍会再次执行底层销毁",
            "实现：新增 lanTempModalDestroyAction，历史详情、无法打开、提示、确认、目标目录、待接收改名、主临时传送与证书身份弹窗统一增加独立已关闭标记，首次销毁执行清理与底层 destroy，重复销毁静默跳过；主临时弹窗销毁时同步执行原有 cleanup，避免仅依赖 DOM 观察器延迟清理",
            "行为：临时收发界面、待接收改名、目标目录保存、历史详情/无法打开提示、主临时传送轮询与证书身份管理交互保持不变；重复关闭或销毁后不再重复底层销毁与清理；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempModalsLifecycle0968ForTest 与对应 Hook（8 项：首次销毁允许清理与底层销毁、重复销毁拒绝两者、历史详情与无法打开弹窗连续销毁仅一次、提示与确认弹窗连续销毁仅一次、目标目录与待接收改名弹窗连续销毁仅一次、主临时传送弹窗连续销毁仅一次、证书身份弹窗连续销毁仅一次、所有模拟保持已关闭且重复动作不再触发），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.967",
        title: "网络排障类弹窗销毁幂等",
        body: [
            "自审问题：网络接口弹窗、连接排障弹窗与局域网收发调试弹窗的销毁包装只让 cleanup 幂等，重复调用 destroy 时仍会再次执行底层销毁，存在重复销毁与重复回调风险",
            "实现：新增 lanNetModalDestroyAction，三个弹窗销毁包装增加独立已关闭标记，首次销毁执行 cleanup 与底层 destroy，重复销毁直接静默跳过；原活动弹窗释放、异步作废与界面存活门控保持不变",
            "行为：网络接口规则保存、连接排障报告刷新、收发调试 HTTP 日志/证书身份/设备发现交互保持不变；外部重复关闭、关闭后再次调用 destroy 或切换弹窗时不再重复底层销毁；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanNetworkModalsLifecycle0967ForTest 与对应 Hook（8 项：首次销毁允许清理与底层销毁、已关闭销毁动作拒绝两者、网络接口弹窗连续销毁清理与底层各一次、连接排障弹窗连续销毁清理与底层各一次、收发调试弹窗连续销毁清理与底层各一次），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.966",
        title: "配置导入弹窗生命周期与异步 UI 写回门控",
        body: [
            "自审问题：配置导入弹窗未包装销毁且无存活门控，读取备份目录最新备份、FileReader 读取文件与导入并应用均为异步回调，关闭后仍会写文本域/标签/状态、弹提示或重复关闭弹窗",
            "实现：新增 lanImportUiApplies、lanImportDirReadFeedbackAction、lanImportApplyFinishAction 与 lanImportDestroyAction；弹窗销毁幂等，备份目录读取成功/失败按存活写回数据与提示，FileReader 回调按存活门控，导入成功仅存活关闭并提示，导入失败仅存活恢复按钮并提示，关闭后后台导入仍完成但界面静默",
            "行为：弹窗存活时选择备份文件、读取备份目录最新、密码显隐、粘贴 JSON、取消与导入并应用交互保持不变；关闭后迟到的目录读取、文件读取与导入完成回调均静默；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanImportDialogLifecycle0966ForTest 与对应 Hook（8 项：存活挂载允许写回、目录读取成功写回、目录读取失败提示、目录读取关闭后静默、导入成功关闭并提示、导入失败恢复按钮并提示、导入完成关闭后静默、销毁清理幂等仅首次销毁），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.965",
        title: "历史版本弹窗生命周期、加载竞态与异步状态写回门控",
        body: [
            "自审问题：历史版本弹窗未包装销毁且无存活门控，加载历史版本、批量恢复、删除与清空包含异步等待，关闭后迟到的回调仍会重绘列表或写状态栏，加载也无请求序号保护",
            "实现：新增 lanVersionsUiApplies、lanVersionsLoadApplies、lanVersionsStatusAction 与 lanVersionsDestroyAction；弹窗销毁幂等并递增加载序号，render/applyFilters/状态栏按存活挂载门控，reload 成功与异常按存活及最新请求序号写回，恢复/删除/清空后台仍完成数据操作，关闭后仅跳过界面写回",
            "行为：弹窗存活时筛选、日期范围、批量选择、恢复所选、删除单版本、清空全部及刷新交互保持不变；关闭后迟到的加载结果与状态提示均静默；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanVersionsDialogLifecycle0965ForTest 与对应 Hook（8 项：存活挂载允许写回、关闭后渲染与状态写回跳过、旧加载不覆盖最新结果、关闭后加载结果不写回、状态提示存活保留正常样式、状态提示存活保留错误样式、状态提示关闭后静默、销毁清理幂等仅首次销毁），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.964",
        title: "临时收发快捷重命名弹窗生命周期与父弹窗完成回调门控",
        body: [
            "自审问题：临时收发的快捷重命名弹窗未包装销毁、没有存活门控，关闭后迟到事件仍可能重复应用或回调；完成回调未检查主临时传送弹窗是否已关闭，可能重绘分离的父列表并弹提示",
            "实现：新增 lanTempQuickRenameUiApplies、lanTempQuickRenameApplyAction、lanTempQuickRenameDestroyAction 与 lanTempQuickRenameParentDoneAction；快捷重命名弹窗销毁幂等，视图更新、Enter 与应用入口按存活挂载门控，成功存活才关闭并通知父界面，失败仅存活写错误，关闭后不通知；主弹窗关闭时完成回调不重绘不提示",
            "行为：弹窗存活时计数器/随机 UUID、前缀、零填充、排序、预览、错误显示、取消与应用交互保持不变；主弹窗存活时应用后仍刷新列表并提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempQuickRenameLifecycle0964ForTest 与对应 Hook（8 项：存活挂载允许界面写回、关闭后更新与错误提示跳过、成功存活关闭并通知父界面、失败存活只报错不关闭不通知、关闭后应用不关闭不通知、销毁清理幂等仅首次销毁、主弹窗存活完成重绘并提示、主弹窗关闭完成不重绘不提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.963",
        title: "连接方式弹窗生命周期与保存复制异步提示门控",
        body: [
            "自审问题：连接方式弹窗未包装销毁，点击/双击处理与复制连接串包含异步保存和剪贴板等待，关闭后迟到的回调仍会重绘或弹提示",
            "实现：新增 lanLinksUiApplies、lanLinksFeedbackAction、lanLinksCopyFeedbackAction 与 lanLinksDestroyAction；弹窗销毁幂等，渲染、点击/双击入口与保存后提示按存活挂载门控，复制连接串成功/失败提示仅存活时显示，关闭后异步保存仍完成但界面静默",
            "行为：弹窗存活时新增/导入/改名/分组/允许网络/忽略目录/自动接受/引入者/不受信任/暂停/限速/条件/删除/复制连接串/网页互传等交互保持不变；关闭后不再更新界面或弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanLinksDialogLifecycle0963ForTest 与对应 Hook（8 项：存活挂载允许界面写回、关闭后渲染跳过、保存后存活提示保留级别与文本、保存后关闭静默、复制成功存活提示信息、复制失败存活提示错误、复制关闭后成功失败均静默、销毁清理幂等且仅首次销毁），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.962",
        title: "未同步中心生命周期与批量同步完成后重扫修复",
        body: [
            "自审问题：未同步中心弹窗未包装销毁，关闭后扫描进度、同步进度、扫描完成提示与批量结果仍会写界面；批量同步结束时在 busy=true 内调用 scan() 被自身拦截，完成后不会重新扫描刷新列表",
            "实现：新增 lanUnsyncedUiApplies、lanUnsyncedProgressAction、lanUnsyncedScanCompletionAction、lanUnsyncedRunFeedbackAction、lanUnsyncedDestroyAction 与 lanUnsyncedPostRunRescanAction；弹窗销毁幂等，渲染/进度/同步回调/结果提示按存活挂载门控，扫描仍完整更新缓存；批量同步先释放 busy 并在弹窗存活时重新扫描",
            "行为：弹窗存活时扫描、筛选、搜索、勾选、批量处理与同步选中交互保持不变；关闭后后台继续完成扫描缓存与同步数据操作但不写界面不提示；批量同步完成后列表会按最新状态重新扫描刷新；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanUnsyncedDialogLifecycle0962ForTest 与对应 Hook（8 项：存活挂载允许异步写回、关闭后扫描完成不写界面不提示、扫描完成始终更新缓存且存活提示正确、进度回调仅存活更新、存活同步失败提示错误、存活跳过与完成分别提示、关闭后同步结果静默、销毁幂等且完成后仅存活重扫），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.961",
        title: "文件索引弹窗生命周期与加载复制异步门控",
        body: [
            "自审问题：文件索引弹窗未包装销毁、关闭后迟到的加载结果仍写入界面；复制详情的异步成功/失败回调也会在关闭后更新状态栏，销毁未做幂等清理",
            "实现：新增 lanFileIndexAsyncUiApplies、lanFileIndexLoadApplies、lanFileIndexCopyFeedbackAction 与 lanFileIndexDestroyAction；弹窗包装 dialog.destroy 标记关闭并递增加载序号，销毁清理幂等，渲染与状态栏按存活且挂载门控，加载成功/异常按存活及最新请求序号写回，复制回调关闭后静默",
            "行为：弹窗存活时任务切换、刷新、目录浏览、搜索、文件详情与复制详情交互保持不变；关闭后迟到的加载结果、错误提示与复制反馈不再写界面；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanFileIndexDialogLifecycle0961ForTest 与对应 Hook（8 项：存活挂载允许异步写回、关闭后加载结果不写回、旧加载不覆盖最新请求、销毁清理仅一次、重复销毁不再底层销毁、存活复制成功提示、存活复制失败提示、关闭后复制回调静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.960",
        title: "待确认访问弹窗销毁幂等与确认回调门控",
        body: [
            "自审问题：待确认访问弹窗销毁包装不幂等、未清空渲染定时器，防抖回调与事件重绘缺少存活及挂载门控；清空待确认与全部取消忽略的确认回调在弹窗关闭后仍会重绘并弹提示",
            "实现：新增 lanPendingUiApplies、lanPendingConfirmUiAction 与 lanPendingDestroyAction；销毁包装改为幂等并停止渲染定时器，渲染、防抖调度、事件重绘与点击处理按存活且挂载门控，确认回调始终完成清空或取消忽略数据操作，关闭后只跳过界面写回与提示",
            "行为：弹窗存活时刷新、忽略、移除、取消忽略、清空待确认与全部取消忽略交互保持不变；关闭后迟到的定时器与确认回调不再写界面或弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanPendingDialogLifecycle0960ForTest 与对应 Hook（8 项：存活挂载允许渲染、关闭或卸载跳过渲染、销毁清理仅一次、重复销毁不再底层销毁、清空存活保留界面与提示、清空关闭跳过界面与提示、全部取消忽略关闭跳过界面与提示、全部取消忽略存活保留界面与提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.959",
        title: "失败项弹窗生命周期与异步写回门控",
        body: [
            "自审问题：失败项弹窗缺少销毁包装与加载序号，刷新结果可能被旧请求覆盖；移除记录、重试所选及运行进度在关闭后仍会写状态、重绘并弹提示，搜索防抖定时器回调也未做存活检查",
            "实现：新增 lanFailedAsyncUiApplies、lanFailedLoadApplies、lanFailedRetryFeedbackAction 与 lanFailedRemoveUiAction；弹窗包装 dialog.destroy 标记关闭、递增序号并清理搜索定时器，renderList 与刷新按存活及最新序号门控，移除记录与重试在后台继续完成数据操作，关闭后仅跳过状态写回、重绘、按钮恢复与结果提示",
            "行为：弹窗存活时筛选、搜索、单选/全选、移除记录、重试所选及进度显示保持不变；关闭后迟到的刷新、移除结果、重试进度与结果提示均静默；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanFailedDialogLifecycle0959ForTest 与对应 Hook（8 项：存活且最新刷新写回、关闭后刷新不写回、旧刷新不覆盖、关闭后异步 UI 写回跳过、重试无问题提示 info、重试有问题提示 error、关闭后成功失败均静默、移除完成写回仅存活执行），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.958",
        title: "文件夹状态弹窗生命周期与冲突回调门控",
        body: [
            "自审问题：文件夹状态弹窗虽有 closed 标记但依赖 close 事件，未包装 dialog.destroy；render、任务选项与刷新入口缺少统一存活且已挂载门控，刷新在健康检查返回后仍继续改编任务状态，扫描冲突副本与合并进度回调也未统一检查连接状态",
            "实现：新增 lanFolderStatusUiApplies 与 lanFolderStatusLoadApplies；弹窗包装 dialog.destroy 标记关闭、递增序号且重复销毁幂等，渲染、任务选项与刷新入口按存活且已挂载门控，健康检查返回与刷新成功/异常/收尾仅允许存活弹窗最新序号写回，扫描冲突副本、合并进度回调与全部完成提示按存活门控",
            "行为：弹窗存活时任务切换、状态卡片展示、刷新健康检查、冲突副本扫描与合并进度渲染保持不变；关闭后迟到刷新、扫描结果与合并回调不再写 DOM 或弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanFolderStatusDialogLifecycle0958ForTest 与对应 Hook（8 项：存活挂载允许渲染、关闭或脱离跳过渲染、刷新存活最新序号写回、关闭或旧序号不写回、扫描冲突存活允许提示与渲染、关闭或脱离跳过提示与渲染、合并进度回调仅存活渲染、全部完成关闭后不写回不提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.957",
        title: "最近变更弹窗生命周期与事件清空门控",
        body: [
            "自审问题：最近变更弹窗虽解绑窗口事件并清理渲染定时器，但销毁包装不幂等；渲染、事件调度与旧定时回调缺少存活且已挂载门控，清空确认回调与打开本端文件的异步失败提示在弹窗关闭后仍会写界面或弹提示",
            "实现：新增 lanRecentUiApplies、lanRecentClearAfterAction、lanRecentOpenFailureApplies；弹窗包装 dialog.destroy 标记关闭、重复销毁幂等并清空定时器，任务选项与列表渲染、事件调度与定时回调按存活且已挂载门控，清空确认始终清空数据但关闭后不写界面不提示，打开本端文件的异步失败提示与刷新提示按存活门控",
            "行为：弹窗存活时任务筛选、搜索、相对/精确时间切换与持久化、刷新、清空确认、点击打开本端文件及跨窗口变更实时刷新保持不变；关闭后迟到回调不再写 DOM 或弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanRecentDialogLifecycle0957ForTest 与对应 Hook（8 项：存活挂载允许渲染、关闭跳过渲染、脱离跳过渲染、关闭且脱离跳过事件调度、刷新存活允许提示、打开失败仅存活提示、清空确认存活写回并提示、清空确认关闭或脱离不写回不提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.956",
        title: "待处理项弹窗生命周期与加载写回门控",
        body: [
            "自审问题：待处理项弹窗未包装销毁标记，关闭仅依赖 close 事件递增序号；读取清单异常写回、finally 恢复加载状态与按钮、任务选项与列表渲染缺少统一的存活且已挂载门控",
            "实现：新增 lanNeedUiApplies 与 lanNeedLoadApplies；弹窗包装 dialog.destroy 标记关闭、递增加载序号且重复销毁幂等，渲染、任务选项与错误写回按存活且已挂载门控，加载结果与成功/异常/收尾仅允许存活弹窗的最新序号写回，关闭后不再恢复按钮或重绘",
            "行为：弹窗存活时任务切换、待处理项/对端还需/仅拉取本机变更三个标签、路径筛选、刷新与自动加载流程保持不变；关闭后迟到加载不再写 DOM 或覆盖状态；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanNeedDialogLifecycle0956ForTest 与对应 Hook（8 项：存活且挂载允许渲染、关闭/脱离/两者渲染跳过、加载存活且最新序号写回、关闭后结果不写回、旧序号不覆盖、加载收尾仅存活且最新时恢复渲染），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.955",
        title: "忽略规则弹窗生命周期与加载保存门控",
        body: [
            "自审问题：忽略规则弹窗未包装销毁标记，关闭事件仅递增加载序号；保存 .stignore 的请求返回后仍可能写入编辑器、状态栏、按钮并弹提示，加载与保存缺少统一的存活门控",
            "实现：新增 lanIgnoresUiApplies、lanIgnoresLoadApplies、lanIgnoresSaveFeedbackAction；弹窗包装 dialog.destroy 标记关闭、递增序号且重复销毁幂等，状态写入与 renderInfo 按存活且已挂载门控，加载仅允许存活弹窗的最新序号写回，保存成功/失败仅在存活时分别提示 info/error，关闭后静默",
            "行为：弹窗存活时任务切换、忽略规则读取、路径测试、展开规则展示、保存与状态提示流程保持不变；关闭后迟到的加载/保存返回不再写 DOM 或弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanIgnoresDialogLifecycle0955ForTest 与对应 Hook（8 项：存活且挂载允许渲染、关闭或脱离跳过渲染、加载存活且最新序号写回、关闭或旧序号不覆盖、保存成功提示 info/关闭静默、保存失败提示 error/关闭静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.954",
        title: "共享根弹窗生命周期与异步 UI 门控",
        body: [
            "自审问题：局域网共享根管理弹窗未包装销毁标记，选择目录、删除确认、复制共享根 ID 提示、保存校验与保存请求等异步返回后仍可能继续渲染已销毁 DOM、弹提示或操作失效界面",
            "实现：新增 lanRootsUiApplies、lanRootsFeedbackAction、lanRootsSaveSuccessAction；弹窗包装 dialog.destroy 标记关闭且重复销毁幂等，render 与目录选择/添加/删除确认按存活且已挂载门控，复制结果与校验/保存失败提示按存活门控，保存完成仅存活时关闭弹窗并提示成功，外部已关闭时静默",
            "行为：弹窗存活时共享根增删、名称/路径编辑、目录选择、复制 ID、保存与校验流程保持不变；关闭后迟到的目录选择、确认回调、剪贴板结果与保存完成提示不再写 UI；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanRootsDialogLifecycle0954ForTest 与对应 Hook（8 项：存活且挂载允许写回、关闭或脱离跳过写回、复制成功/失败存活提示 info/error、关闭后静默、保存校验/失败仅存活提示、保存完成仅存活时关闭并提示成功），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.953",
        title: "发送文件弹窗生命周期与异步结果门控",
        body: [
            "自审问题：发送文件弹窗缺少销毁标记，用户通过 ESC、右上角或标签页关闭时虽会中止发送，但在途进度回调、发送成功/取消/失败结果写回、finally 按钮状态恢复仍会操作已销毁 DOM 并弹提示；测试连接与文件选择异步返回也缺少存活门控",
            "实现：新增 lanSendUiApplies、lanSendProgressApplies、lanSendResultFeedbackAction、lanSendPingApplyAction；弹窗包装 dialog.destroy 标记关闭且重复销毁幂等，发送进度、成功/取消/失败结果与按钮恢复按存活且已挂载门控，测试连接仅存活且请求仍适用时写入共享根并提示，文件选择结果仅存活时回填路径",
            "行为：弹窗存活时发送进度、取消发送、结果列表与提示、测试连接与文件/文件夹选择保持不变；关闭后后台发送仍按既有 teardown 中止，迟到回调不写 DOM、不弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSendDialogLifecycle0953ForTest 与对应 Hook（8 项：存活且挂载允许写回、关闭或脱离文档跳过写回、进度存活更新/关闭跳过、成功/取消提示 info 及关闭静默、失败提示 error 及关闭静默、测试连接仅存活且适用时写回），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.952",
        title: "二维码与设备验证弹窗生命周期门控",
        body: [
            "自审问题：二维码/配对弹窗、网页地址放大弹窗、设备 ID 弹窗与独立设备身份验证弹窗均未包装销毁标记；复制连接串、地址、设备 ID、文本指纹的异步结果在弹窗关闭后仍会弹出提示，放大/二维码待确认轮询也没有显式关闭终止条件",
            "实现：新增 lanPairPendingUiApplies 与 lanPairCopyFeedbackAction；四类弹窗包装 dialog.destroy 标记关闭并重复销毁幂等，二维码/放大弹窗关闭时立即停止待确认轮询，待确认刷新与渲染按存活且已挂载门控，复制成功/失败仅在弹窗存活时分别提示 info/error，关闭后静默",
            "行为：弹窗存活时二维码、PIN、待确认下载请求提示、复制反馈、设备 ID 与联合指纹展示/复制流程保持不变；关闭后迟到的剪贴板结果、轮询 tick 不再写 DOM 或弹提示；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanPairDialogLifecycle0952ForTest 与对应 Hook（8 项：存活且已连接允许刷新、关闭或脱离文档跳过刷新、复制成功/失败存活提示 info/error、关闭后成功/失败静默、设备ID与身份验证弹窗存活允许提示、关闭后静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.951",
        title: "忽略删除弹窗生命周期与异步写回门控",
        body: [
            "自审问题：已忽略的对端删除弹窗缺少销毁包装，搜索防抖定时器未在关闭时统一取消；刷新、移除标记、强制同步等异步操作在弹窗关闭后仍会更新状态、重绘或弹出提示，连续刷新时旧结果也可能覆盖新列表",
            "实现：新增 lanIgnoredAsyncUiApplies、lanIgnoredLoadApplies、lanIgnoredForceSummaryAction 与 lanIgnoredRemoveUiAction；弹窗包装 dialog.destroy 标记关闭、递增加载序号并清理搜索定时器，刷新仅允许存活弹窗最新一次写回，移除标记与强制同步在后台继续完成数据操作，关闭后仅跳过状态写回、重绘与结果提示",
            "行为：关闭弹窗后迟到的刷新、移除标记结果、强制同步进度与摘要提示均静默；旧刷新晚到不覆盖新列表；弹窗存活时原有筛选、分组展开、移除标记与强制同步流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanIgnoredDialogLifecycle0951ForTest 与对应 Hook（8 项：存活且最新刷新写回、关闭后刷新不写回、旧刷新不覆盖、关闭后异步 UI 写回跳过、强制同步成功提示 info、强制同步失败提示 error、关闭后摘要静默、移除标记写回仅存活执行），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.950",
        title: "实时事件弹窗生命周期与异步写回门控",
        body: [
            "自审问题：局域网实时事件与系统日志弹窗虽在销毁时取消订阅与渲染定时器，但缺少显式关闭标记，复制日志的异步结果、清空确认回调与延迟渲染在关闭后仍可能弹出提示或写入已移除界面",
            "实现：新增 lanEventsAsyncUiApplies、lanEventsCopyAction 与 lanEventsClearUiAction；弹窗包装 dialog.destroy 设置关闭标记并取消订阅/定时器，render 与延迟渲染先判断存活，复制日志/事件的成功失败提示与清空确认后的重绘、状态更新、提示仅在弹窗存活时执行",
            "行为：弹窗关闭后迟到的复制提示、清空确认提示与延迟重绘均静默；清空系统日志/实时事件的数据清理仍正常执行；弹窗存活时原有事件订阅、筛选、模式切换、复制与导出 log.txt 流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanEventsDialogLifecycle0950ForTest 与对应 Hook（8 项：存活允许异步 UI 写回、关闭后跳过异步 UI 写回、存活复制成功提示、存活复制失败提示、关闭后复制成功静默、关闭后复制失败静默、清空确认存活写回、清空确认关闭后不写回），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.949",
        title: "同步记录与差异快照弹窗生命周期门控",
        body: [
            "自审问题：同步记录弹窗的异步读取缺少关闭与加载序号门控，连续刷新/清空时旧请求晚到可能覆盖新记录；文件差异快照弹窗与同步记录弹窗在关闭后，复制路径/记录、VS Code 对比、文件快照加载、清空记录后的提示和按钮状态仍会写回已移除界面",
            "实现：新增 lanHistoryAsyncUiApplies、lanHistoryLoadApplies 与 lanHistoryCopyAction；同步记录弹窗与文件差异快照弹窗均包装 dialog.destroy 标记关闭并释放异步写回，同步记录加载按存活与最新序号门控，文件快照加载在 await 后校验弹窗与快照容器均存活，复制/VS Code/清空异步提示与控件恢复仅在存活时执行",
            "行为：关闭弹窗后迟到的记录加载、文件快照加载、复制提示、VS Code 对比提示与清空提示均静默；旧同步记录加载不会覆盖最新刷新结果；弹窗存活时原有同步记录查看、文件快照展开、差异对比、复制与清空流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanHistoryDialogLifecycle0949ForTest 与对应 Hook（8 项：存活且最新加载允许写回、关闭后加载不写回、旧加载晚到不覆盖最新结果、存活复制成功提示、存活复制失败提示、关闭后复制成功静默、关闭后复制失败静默、关闭后异步 UI 写回跳过），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.948",
        title: "设备发现弹窗生命周期与异步写回门控",
        body: [
            "自审问题：设备发现记录弹窗通过 X、ESC 或宿主销毁时未标记关闭，身份验证异步结果、复制观察日志与 128 位联合指纹的剪贴板回调、取消收藏确认回调在弹窗关闭后仍会弹出提示或写入已移除界面",
            "实现：新增 lanDiscoveryAsyncUiApplies、lanDiscoveryCopyAction 与 lanDiscoveryVerifyRenderAction；设备发现记录弹窗包装 dialog.destroy 标记关闭，render 先判断弹窗存活，身份验证 await 后仅在存活且生成联合指纹时写回验证视图，复制日志/指纹提示与取消收藏确认后的提示/重绘仅在存活时执行",
            "行为：弹窗关闭后迟到的身份验证、复制提示、取消收藏提示与重绘均静默；取消收藏本身与收藏变更回调仍正常执行；弹窗存活时原有设备通道状态、日志复制、收藏与联合身份验证流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanDiscoveryDialogLifecycle0948ForTest 与对应 Hook（8 项：存活复制成功提示、存活复制失败提示、关闭后复制成功静默、关闭后复制失败静默、存活且生成指纹写回视图、关闭后身份验证不写回、无联合指纹不写回、关闭后异步 UI 写回跳过），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.947",
        title: "同步诊断弹窗生命周期与加载竞态门控",
        body: [
            "自审问题：局域网同步诊断弹窗的异步报告加载未判断弹窗关闭与加载序号，连续刷新或清除系统错误时旧请求晚到会覆盖新报告；导出支持包、复制运行指标与复制全部报告在弹窗关闭后仍会弹提示并改写按钮状态",
            "实现：新增 lanDiagAsyncUiApplies、lanDiagLoadApplies 与 lanDiagToastAction；诊断弹窗包装 dialog.destroy 标记关闭并递增加载序号，报告加载在 await 后仅在弹窗存活且仍为最新序号时写回，关闭或过期结果静默；导出/复制成功失败提示与按钮恢复仅在弹窗存活时执行",
            "行为：关闭弹窗后迟到的诊断加载、支持包导出结果、运行指标/报告复制结果均不再提示或改写界面；连续刷新时旧加载结果不会覆盖最新报告；弹窗存活时原有诊断报告生成、导出、复制与日志/清除错误流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanDiagDialogLifecycle0947ForTest 与对应 Hook（8 项：存活且最新加载允许写回、关闭后加载不写回、旧加载晚到不覆盖最新结果、存活成功提示、存活失败提示、关闭后成功提示静默、关闭后失败提示静默、按钮状态写回仅存活执行），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.946",
        title: "主临时传送弹窗异步 UI 写回门控",
        body: [
            "自审问题：主临时传送弹窗的网页地址/连接码/历史条目复制、历史与接收目录打开、保存接收目录、接受请求、切换设置与发送模式等处理在 await 完成后未判断 closed，弹窗已经关闭或销毁后仍会弹出提示、打开提示弹窗或操作已移除的界面",
            "实现：新增 lanTempMainAsyncUiApplies、lanTempMainCopyAction 与 lanTempMainOpenErrorAction，在主弹窗各异步分支 await 后按 closed 门控 UI 写回；配置保存、接受请求、外部链接打开、后台服务启动等业务动作继续完成，仅跳过关闭后的提示、重绘、控件同步与后续提示弹窗",
            "行为：关闭主弹窗后迟到的复制成功/兜底、目录/文件打开错误、保存目录/连接码提示、设置切换与自动接收提示弹窗、接受请求后的错误提示与重绘、发送模式提示均不再出现；弹窗存活时原有提示文案、设置读写与接收流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempMainDialogLifecycle0946ForTest 与对应 Hook（8 项：未关闭允许异步 UI 写回、关闭后跳过异步 UI 写回、复制成功存活提示、复制失败存活兜底、复制成功关闭后静默、复制失败关闭后静默、打开失败仅存活提示错误、打开成功不提示错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.945",
        title: "临时接收弹窗销毁清理与异步错误门控",
        body: [
            "自审问题：待接收改名弹窗、风险提示弹窗与二次确认弹窗通过标题栏 X、ESC 或宿主销毁时只走显式关闭按钮清理逻辑，活动弹窗引用与类型会残留；改名弹窗 60ms 延迟聚焦定时器在销毁后仍会执行；接收历史详情弹窗关闭后，打开文件或打开所在文件夹的迟到异步失败仍会弹无法打开提示或错误提示",
            "实现：新增 lanTempFilenameDestroyPlan、lanTempFilenameFocusApplies、lanTempSimpleDialogDestroyPlan、lanHistoryOpenFileResultAction 与 lanHistoryOpenFolderResultAction；改名弹窗包装 modal.destroy 在销毁时释放活动引用并取消聚焦定时器，延迟聚焦先判断弹窗存活；风险提示与二次确认弹窗包装 modal.destroy 按当前实例释放活动引用与类型；历史详情打开文件/文件夹在 await 后仅在弹窗存活且失败时展示对应提示",
            "行为：经 X、ESC 或宿主直接销毁后不残留活动引用，旧弹窗销毁不会误清新弹窗引用，重新打开弹窗不复用已销毁实例；关闭后迟到的打开文件/文件夹失败提示静默，弹窗存活时原有提示与无法打开文件处理流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempDialogLifecycle0945ForTest 与对应 Hook（8 项：改名弹窗销毁释放引用并取消定时器、新实例接管不清引用仍取消自身定时器、无活动引用且无定时器不误清理、改名聚焦仅存活执行、提示与确认弹窗销毁清理引用和类型、新实例接管不清新引用与类型、历史详情打开文件失败仅存活提示、打开文件夹失败仅存活提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.944",
        title: "临时接收文本复制关闭后静默并清理历史详情弹窗引用",
        body: [
            "自审问题：公共文本复制函数 await 剪贴板后无条件弹成功或兜底提示，证书身份弹窗、接收历史详情弹窗或主临时接收弹窗关闭后仍会弹出复制提示；接收历史详情弹窗通过标题栏 X、ESC 或宿主直接销毁时未清空活动弹窗引用；主弹窗复制文本消息后若已关闭仍会继续重绘已移除界面",
            "实现：copyLanTempText 新增可选存活回调并复用 lanTempCopyResultAction，在剪贴板成功或失败返回后仅在触发弹窗存活时提示成功或显示兜底文本；历史详情弹窗新增 lanHistoryInfoDestroyPlan，包装 modal.destroy 在销毁时释放活动弹窗引用，复制按钮传存活判断；证书身份弹窗四个复制按钮与主弹窗文本消息复制均传入存活判断，主弹窗等待接收完成期间若已关闭则跳过重绘",
            "行为：关闭触发弹窗后迟到的剪贴板成功或失败提示不再弹出；弹窗存活时复制提示与兜底路径文案保持不变，剪贴板写入与待确认文本消息记入历史的后台流程继续完成；重新打开历史详情弹窗不复用已销毁实例引用；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempCopyLifecycle0944ForTest 与对应 Hook（8 项：当前历史详情弹窗销毁清理引用、新弹窗接管保留引用、无活动引用计划、复制成功存活提示、复制失败存活兜底、复制关闭后成功静默、复制关闭后失败静默、关闭后成功失败均不提示），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.943",
        title: "无法打开文件提示弹窗销毁时清理引用并忽略关闭后异步提示",
        body: [
            "自审问题：无法打开文件提示弹窗通过标题栏 X、ESC 或宿主直接销毁时未清空活动弹窗引用，下次打开仍会对已销毁实例再次 destroy；复制路径 await 剪贴板后关闭仍会弹「已复制文件路径」或路径兜底提示，打开所在文件夹 await 返回后即使弹窗已关闭仍会再次关闭并弹出成功或失败提示",
            "实现：新增 lanCannotOpenDestroyPlan、lanCannotOpenCopyAction 与 lanCannotOpenFolderAction；包装 modal.destroy 在销毁时释放活动弹窗引用；showErr 同类异步提示按存活状态门控，复制结果仅在存活时提示已复制或显示路径兜底，打开所在文件夹仅在存活时成功关闭弹窗并提示、失败提示错误，关闭后静默忽略但系统打开操作本身继续完成",
            "行为：关闭无法打开文件提示弹窗后迟到的复制或打开文件夹结果不再写已销毁界面或弹提示；正常点击复制路径、打开所在文件夹、从历史移除与显示路径详情保持原行为；重新打开不复用已销毁实例引用；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanCannotOpenLifecycle0943ForTest 与对应 Hook（8 项：当前弹窗销毁清理引用、新弹窗接管保留引用、无活动引用计划、复制成功存活提示、复制失败存活兜底、复制关闭后静默、打开文件夹存活成功关窗提示且失败仅报错、打开文件夹关闭后静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.942",
        title: "更改接收目录弹窗销毁时清理引用并忽略关闭后异步结果",
        body: [
            "自审问题：更改接收目录弹窗通过标题栏 X、ESC 或宿主直接销毁时未执行 close 清理，活动弹窗引用、初始默认目录异步解析、当前目录选择器回调与 60ms 聚焦定时器仍持有旧弹窗；保存/恢复默认期间关闭弹窗后，迟到的成功或失败结果仍会写已销毁界面、重复关闭并弹出提示",
            "实现：新增 lanTempDestAsyncApplies、lanTempDestDialogDestroyPlan 与 lanTempDestSaveResultAction；包装 modal.destroy 在销毁时标记关闭、递增默认目录异步票据、释放活动弹窗引用并清理聚焦定时器；默认目录解析、选择文件夹与 showErr 均按弹窗存活状态门控；保存结果按存活与成功状态决定关窗、通知父面板刷新、提示成功或展示错误，关闭后成功仍通知父面板刷新但不关窗不提示",
            "行为：关闭更改接收目录弹窗后迟到的默认目录解析、目录选择结果、聚焦回调与保存结果不再写已销毁界面或弹提示；已提交的目录更改成功时即使弹窗已关闭仍刷新待确认列表；正常保存/恢复默认目录仍关闭弹窗、通知并提示一次；弹窗重新打开不复用已销毁实例引用；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempDestDialogLifecycle0942ForTest 与对应 Hook（8 项：当前票据存活写回、过期票据拒绝、销毁后拒绝、非法票据拒绝、当前弹窗销毁清理引用并作废异步、新弹窗接管保留引用、无活动引用计划、保存结果存活关窗通知提示且关闭后仅通知父面板），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.941",
        title: "传输调试弹窗销毁时清理引用并忽略关闭后异步结果",
        body: [
            "自审问题：传输调试弹窗通过标题栏 X、ESC 或宿主直接销毁时未清空活动弹窗引用，下次打开仍会对已销毁实例再次 destroy；复制日志/缓存 await 剪贴板后关闭仍会弹成功提示或把失败写入已销毁错误区；安全页导入文件读取及自定义证书应用、回滚、恢复身份等异步返回在关闭后仍弹错误或成功提示，安全页异步渲染也未在销毁时作废在途令牌",
            "实现：新增 lanDebugAsyncApplies、lanDebugDialogDestroyPlan 与 lanDebugCopyResultAction；包装 modal.destroy 在销毁时释放活动弹窗引用并递增安全页渲染令牌；showErr 增加弹窗存活守卫；renderSecurity、文件读取与复制提示均按存活状态门控；自定义证书应用/恢复的失败、回滚与成功提示在弹窗关闭后静默忽略，但证书应用、恢复与 HTTPS 旁路重启后台流程继续完成",
            "行为：关闭传输调试弹窗后迟到的复制提示、文件读取结果、安全页渲染和证书应用/重置提示不再写已销毁界面或弹出；已保存的证书操作仍正常完成；重新打开调试弹窗不复用已销毁实例引用；HTTP 日志、发现日志缓存与证书身份面板正常行为保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanDebugDialogLifecycle0941ForTest 与对应 Hook（8 项：当前令牌存活写回、过期令牌拒绝、销毁后拒绝、非法令牌拒绝、当前弹窗销毁清理引用并作废异步、新弹窗接管保留引用、无活动引用计划、复制结果存活提示且关闭后静默），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.940",
        title: "本机网络接口弹窗销毁时清理引用并防止重复保存",
        body: [
            "自审问题：本机网络接口弹窗通过标题栏 X、ESC 或宿主直接销毁时未清空活动弹窗引用，下次打开仍会对已销毁实例再次 destroy；保存按钮未禁用也无重入保护，快速双击会并发多次保存并重复关闭、通知父面板与弹出成功提示；弹窗关闭后迟到的保存成功/失败结果仍会写已销毁错误区或弹提示",
            "实现：新增 lanNicDialogDestroyPlan、lanNicSaveAllowsStart 与 lanNicSaveResultAction；发起保存时置保存中并禁用保存按钮，防止重复点击；包装 modal.destroy 在销毁时释放活动弹窗引用；showErr 增加存活守卫；保存结果按弹窗存活与成功状态决定关闭弹窗、通知父面板刷新、弹成功提示或展示错误，关闭后成功仍通知父面板但不关窗不提示，finally 仅在存活时恢复按钮状态",
            "行为：网络接口规则保存期间按钮禁用且重复点击被忽略，保存成功后正常关闭、通知并提示一次；通过 X/ESC/宿主关闭后迟到结果不再写已销毁界面或弹提示，已保存成功仍会触发父排障面板刷新；弹窗重新打开不复用旧实例引用；网卡预览、规则校验与保存内容保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanNicDialogLifecycle0940ForTest 与对应 Hook（8 项：当前弹窗销毁清理、新弹窗接管保留引用、无活动引用计划、空闲存活允许保存、保存中或已销毁拒绝重复保存、存活成功关窗通知提示、关闭后成功通知父面板不提示、存活失败报错且关闭后失败不写界面），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.939",
        title: "连接排障弹窗销毁时清理活动引用并忽略过期异步报告",
        body: [
            "自审问题：连接排障弹窗的异步报告刷新没有请求序号，连续点击「重新检查」、初始异步目录解析或网络接口保存回调触发刷新时，较早发起但较晚返回的报告会覆盖最新报告；通过标题栏 X、ESC 或宿主直接销毁弹窗时活动弹窗引用未清理，在途报告与复制/防火墙按钮异步回调关闭后仍会写已销毁界面或弹提示",
            "实现：新增 lanTroubleshootReportApplies 结果门控与 lanTroubleshootDestroyPlan 销毁计划；每次刷新递增 refreshSeq，报告仅在序号最新且弹窗仍存活时写回，包装 modal.destroy 销毁时作废在途刷新并释放活动弹窗引用；showErr、剪贴板复制提示、防火墙放行与打开防火墙设置的异步写回均先检查弹窗存活，后台系统操作本身继续完成",
            "行为：快速连续刷新排障信息只展示最后一次请求的结果，关闭弹窗后迟到的报告与复制/防火墙提示不再写回或弹出；重新打开排障弹窗不会复用已销毁实例引用；排障检查项、防火墙命令、网卡规则与重新检查流程保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTroubleshootLifecycle0939ForTest 与对应 Hook（8 项：当前请求存活写回、过期请求拒绝、销毁后拒绝、非法序号拒绝、销毁计划释放活动引用并作废异步、新弹窗接管时保留活动引用、无活动引用计划、缺失弹窗对象与连续刷新仅最新写回），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.938",
        title: "证书身份弹窗销毁时清理二次确认定时器并忽略迟到异步结果",
        body: [
            "自审问题：局域网互传证书身份弹窗的 5 秒二次确认定时器只由再次点击或 disarm 清理，通过标题栏 X、ESC 或宿主销毁弹窗后定时器仍会触发并写已销毁按钮与状态；迟到的私钥读取/身份详情刷新仍会写已销毁弹窗或弹出读取失败提示，应用/恢复身份异步任务在弹窗关闭后也继续更新已移除的界面",
            "实现：新增 lanTempIdentityAsyncApplies 异步结果门控与 lanTempIdentityDestroyPlan 销毁计划，包装弹窗 destroy 在销毁时按计划清理二次确认定时器、递增私钥切换与身份渲染序号使旧请求失效、释放活动弹窗引用并清空已显示的私钥；disarm、setBusy、结果渲染、身份刷新与私钥显示写回均先检查弹窗存活，应用/恢复身份的后台 HTTPS 重启与发现刷新保持继续完成",
            "行为：关闭证书身份弹窗立即清除二次确认倒计时并丢弃迟到的私钥/身份结果，不再弹出已关闭弹窗的错误提示或清空输入框；已显示的私钥随弹窗销毁清除；证书应用/恢复、回滚、指纹校验与正常界面刷新保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempIdentityLifecycle0938ForTest 与对应 Hook（8 项：当前请求且存活写回、过期请求拒绝、销毁后拒绝、非法序号拒绝、销毁计划清理定时器并作废异步与活动引用、无定时器计划、已切换新弹窗保留活动引用、无活动弹窗计划），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.937",
        title: "同步对话框关闭时中止同网段自动搜索",
        body: [
            "自审问题：局域网同步对话框的「自动搜索同网段地址」未传取消信号，用户点击标题栏 X、ESC 或由宿主销毁对话框后，同网段与兜底网段的探测仍继续在途并继续扫后续主机，返回后还会更新已销毁表单或弹出未找到/已找到提示",
            "实现：LanScanOptions 新增 signal，同网段扫描从顶层入口到原生本地子网发现、原生子网主机探测、WebView 直连探测和桌面并发探测全链路检查并透传取消信号，localHttp 与 fetch 在途请求立即 abort；局域网同步对话框为每次自动搜索创建 AbortController，关闭对话框、重复启动或销毁时中止旧请求",
            "行为：关闭同步对话框立即中止正在进行的同网段自动搜索和后续探测，不再写回地址/共享根或弹出提示；重复点击搜索会先取消旧扫描；未取消时正常搜索、令牌与共享根校验及结果填回保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncAutoSwitchAbort0937ForTest 与对应 Hook（8 项：预取消顶层扫描不调用原生探测、预取消原生扫描不探测、预取消子网发现不探测、发现中途取消停止后续探测、子网探测中途取消停止后续批次、原生扫描中途取消立即停止、对话框接受当前已连接请求、对话框拒绝已取消/过期/断开/缺失请求），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.936",
        title: "二维码与放大地址弹窗销毁时立即停止待确认下载轮询",
        body: [
            "自审问题：网页互传二维码弹窗与放大地址弹窗在开启待确认下载请求轮询后，只有关闭按钮会清除定时器；点击标题栏 X、ESC 或由宿主标签页直接销毁时 pendingTimer 仍然保留，只能等下一秒回调发现弹窗 DOM 已断开才停止，两处弹窗还各自重复维护同一套定时器逻辑",
            "实现：新增导出 createLanPairPendingPoll 统一管理待确认下载轮询的启动、停止与活动状态，重复 start 保持幂等，停止后到达的旧 tick 不再刷新；二维码弹窗与放大地址弹窗均注册 Dialog destroyCallback 在销毁时立即停止轮询，关闭按钮复用同一停止器",
            "行为：标题栏 X、ESC、关闭按钮或宿主销毁时立即 clearInterval 并清理定时器状态，不再等待下一次轮询发现断连；显隐待确认下载数量的提示与刷新时机保持不变；未开启 watchPendingDownloads 时不创建定时器；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanPairPendingPollLifecycle0936ForTest 与对应 Hook（8 项：初始未启动、启动立即刷新、按 1000ms 创建定时器、重复启动幂等、活动 tick 触发刷新、停止清理定时器并复位、停止后旧 tick 忽略、停止后可重新创建新定时器），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.935",
        title: "打开文件提示关闭后停止倒计时并忽略迟到结果",
        body: [
            "自审问题：接收完成后的打开文件提示只给关闭按钮清理倒计时，点击标题栏 X 或 ESC 直接销毁弹窗时 activeOpenFileDialog 与 activeOpenFileTimer 仍保留，倒计时继续操作已销毁的界面直到归零；打开文件/所在文件夹的异步操作在弹窗关闭后返回时仍会关闭旧状态或弹出无法打开提示框",
            "实现：新增导出 lanTempOpenFileClosePlan 与 lanTempOpenFileResultApplies 统一判定提示归属；打开文件提示注册 Dialog destroyCallback，销毁时仅当仍为当前提示才清空活动弹窗状态并停止倒计时；打开文件与打开所在文件夹异步操作返回后先核对提示仍为当前弹窗，关闭或被新提示替换则忽略迟到结果",
            "行为：点击标题栏 X、ESC、关闭按钮或被新提示替换时立即停止倒计时并清理全局活动状态，不再对已销毁界面刷新；关闭提示后迟到的打开失败不会弹出无法打开文件对话框，替换后的旧提示结果不会影响新提示；正常打开成功/失败提示保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanTempOpenFileLifecycle0935ForTest 与对应 Hook（8 项：活动含倒计时释放并清理、活动无倒计时仍释放、过期弹窗不触碰活动状态、缺少活动弹窗不释放、缺少弹窗不释放、关闭后迟到打开结果忽略、替换后迟到文件夹结果忽略、当前弹窗接受异步结果），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.934",
        title: "收藏设备 HTTP 指纹校验随发送下载取消",
        body: [
            "自审问题：向已保存 HTTP 指纹的第三方互传设备发送或获取共享文件列表时，verifyLocalSendHttpSavedFingerprint 固定执行最长 8 秒的探测且未传入调用方 AbortSignal；用户取消发送或切换下载目标/关闭对话框后仍要等待指纹探测结束，取消还会被包装成普通校验错误而不是 AbortError",
            "实现：verifyLocalSendHttpSavedFingerprint 新增 signal 参数并透传给 lanTempLocalSendProbe，进入探测前、探测后均检查取消；新增导出 lanTempSavedFingerprintVerifyError 统一归类错误，取消信号或 AbortError 优先返回取消错误，再处理指纹不匹配与普通校验失败；发送路径与共享下载列表请求均传入各自取消信号并在校验前后检查取消",
            "行为：取消进行中的第三方互传发送或共享下载列表请求会立即中止指纹探测并得到取消错误，不再等待 8 秒超时；已保存指纹不匹配仍返回原提示；普通网络校验失败仍保持原提示前缀；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncSavedFingerprintAbort0934ForTest 与对应 Hook（8 项：取消信号映射取消错误、AbortError 映射取消错误、指纹不匹配保留原提示、普通错误保留校验前缀、取消信号优先于指纹不匹配、AbortError 优先于指纹不匹配、预取消指纹校验快速返回取消错误、预取消共享下载列表携带指纹快速返回取消错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.933",
        title: "收藏设备探测随对话框关闭取消",
        body: [
            "自审问题：添加收藏设备的手动探测只用 isDialogAlive 忽略迟到结果，没有传入 AbortSignal，也没有在对话框销毁时取消探测；关闭弹窗、按 ESC 或替换弹窗后 ping 仍持续到超时（临时接收 5 秒，第三方互传每种协议 4.2 秒、最多尝试两轮），并且探测期间取消按钮被禁用，只能等待或点标题栏关闭",
            "实现：新增导出 lanTempProbeOutcome 统一判定收藏探测收尾，对话框销毁、探测取消或已被替代时忽略结果；收藏对话框接入 createLanTempScanSlot 管理探测句柄，临时接收与第三方互传探测均传入 probeHandle.signal；Dialog destroyCallback 与关闭/失活路径统一标记 closed、清理活动弹窗并立即 abort，探测期间取消按钮保持可用来主动中止",
            "行为：关闭、ESC、取消或替换收藏对话框会立即中止进行中的探测，不再向已销毁界面写回错误或误添加收藏；正常探测成功添加与失败提示文案保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncFavoriteProbeLifecycle0933ForTest 与对应 Hook（8 项：存活当前成功应用、存活当前失败提示、关闭抑制成功/失败、取消抑制成功/失败、过期探测抑制、销毁中止活动探测并拒绝迟到收尾），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.932",
        title: "设备面板 HTTP 扫描随面板销毁取消",
        body: [
            "自审问题：侧栏「局域网设备」的「扫描互传设备」在面板销毁时未真正把 disposed 置位，也没有取消正在进行的分级 HTTP/子网扫描；关闭面板后旧扫描继续占用网络，完成后仍会提示并刷新已销毁面板，重开面板再次扫描时旧扫描也可能与新扫描并发",
            "实现：设备面板改用 createLanTempScanSlot/LanTempScanHandle 管理扫描句柄，把 AbortSignal 传给 startLanLocalSendStagedScan；destroy 通过 _dispose 置 disposed=true 并立即 abort 当前扫描；新增导出 lanDockScanOutcome 统一判定收尾，面板销毁、信号已取消或已被新扫描替代时忽略结果，仅当前未销毁扫描才提示成功/失败并刷新，finally 仅在句柄仍为当前扫描时清理状态",
            "行为：关闭侧栏面板会立即中止正在进行的 HTTP 公告/收藏探测与 /24 子网扫描，不再出现关闭后的完成/失败提示或渲染；重新打开面板后可干净发起新扫描；正常成功/失败提示文案保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDockScanLifecycle0932ForTest 与对应 Hook（8 项：当前成功生效、当前失败报错、销毁抑制成功/失败、取消抑制成功/失败、过期扫描抑制、新扫描替代旧扫描并拒绝旧收尾），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.931",
        title: "关闭临时接收或互传兼容时取消共享下载扫描",
        body: [
            "自审问题：关闭「允许附近设备临时发送文件到本机」或「第三方局域网互传客户端兼容」时只停止已经生效的共享下载，不取消正在进行的共享下载扫描；扫描若在关闭后完成仍会建立共享并发布下载，造成关闭功能后仍暴露共享文件",
            "实现：新增导出 lanTempShareFeatureDisable(scanActive, shareActive, feature) 统一计算关闭临时接收/关闭第三方互传兼容时对扫描与共享的处理计划及提示文案；临时收发对话框在关闭临时接收和关闭互传兼容的设置变更分支中对进行中的共享扫描立即 abort 并标记变更原因，已生效共享继续停止并刷新局域网发现",
            "行为：关闭功能时扫描进行中立即取消旧扫描且不发布共享、最终提示明确说明已取消扫描；已生效共享照常停止；空闲关闭无额外动作；成功路径保持原提示文案；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncShareFeatureDisable0931ForTest 与对应 Hook（8 项：关闭临时接收仅扫描计划、仅共享计划、两者并存计划、关闭互传兼容仅扫描计划、仅共享计划、两者并存计划、空闲无动作、非法输入无动作），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.930",
        title: "同步对话框销毁时作废任务测试连接",
        body: [
            "自审问题：局域网同步对话框的任务「测试连接」在任务切换、修改连接信息等操作时会作废并中止旧请求，但对话框销毁（右上角关闭、标签页关闭等）时未作废 taskPingState；关闭时若测试连接仍等待响应，响应返回后仍可能写入状态、替换共享根选项，甚至在只有一个匹配共享根时自动保存任务",
            "实现：局域网同步对话框销毁回调与 destroy 包装中均调用 invalidateTaskPing，立即中止在途测试连接并递增请求序号；测试连接响应仍通过既有 lanTaskEditPingStillApplies 按请求序号、任务 ID、地址、令牌判定归属，关闭后旧响应因序号不匹配被丢弃",
            "行为：关闭同步对话框时正在测试连接会立即中止底层请求，旧响应不再写回已销毁界面也不再自动保存共享根；空闲关闭与重复销毁幂等安全；关闭后再次打开新发起的测试连接不受影响；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncTaskEditDestroy0930ForTest 与对应 Hook（8 项：启动并绑定活动请求、销毁前响应归属成立、销毁作废活动请求、销毁中止控制器、销毁后旧响应被拒绝、销毁清空活动序号与控制器、重复销毁返回 false、销毁后新请求独立且旧请求仍被拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.929",
        title: "发送对话框销毁时中止发送并作废测试连接",
        body: [
            "自审问题：发送文件/文件夹到局域网设备对话框只用自定义「关闭」按钮拦截发送中的关闭，并在该按钮里作废测试连接；用户点击对话框右上角关闭图标或通过标签页关闭等其他路径销毁对话框时不会中止正在进行的发送与在途测试连接，后台可能继续发送或旧探测完成后继续弹提示",
            "实现：新增导出 lanSendDialogTeardown(sendAbort, pingState) 统一执行取消正在进行的发送与作废测试连接的幂等清理；发送对话框创建时注册 destroyCallback，覆盖右上角关闭、标签页关闭等任意销毁路径；自定义关闭按钮在发送中仍保留原提示与阻止关闭行为",
            "行为：对话框销毁时处于发送中立即触发取消信号让发送流程尽快结束并清理下层请求，测试连接在途时立即中止并恢复不向已销毁对话框写回；空闲销毁无额外动作；重复销毁清理保持幂等；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDialogDestroyAbort0929ForTest 与对应 Hook（8 项：中止活动发送并报告、已中止发送不重复报告、空发送参数安全、活动测试连接作废并中止控制器、空闲测试连接不报告、发送与测试连接同时活动时一并清理、重复清理幂等、发送 abort 抛出异常仍作废测试连接），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.928",
        title: "临时收发共享下载请求随目标切换与关闭中止",
        body: [
            "自审问题：临时收发发送页的第三方互传共享下载中，「查看共享文件」请求不支持取消也不校验目标/PIN 快照，切换设备或修改 PIN 后旧响应仍可能写回，且按钮被旧请求占用到超时；「下载」与「全部下载」没有传入取消信号，切换目标、修改 PIN 或关闭窗口时无法立即停止，旧流程还可能在新操作开始后把忙碌状态或提示重置",
            "实现：lanTempLocalSendPrepareDownload 已有的取消信号与列表请求快照校验接入对话框；新增导出 lanTempDownloadStillApplies 按目标地址、PIN、证书指纹判断请求归属；共享下载获取列表与下载共用扫描请求槽位，切换设备、修改 PIN（仅取消列表请求）与关闭窗口时立即中止旧请求，过期收尾不重置新状态",
            "行为：获取共享文件列表期间切换设备/修改 PIN/关闭窗口立即结束等待并恢复按钮，不再显示过期错误或覆盖当前目标；共享文件下载接入取消信号，取消后停止后续文件并通知下层销毁连接与清理暂存，已下载完成的文件保留并刷新历史；PIN 修改不影响正在进行的文件下载；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncDownloadCancel0928ForTest 与对应 Hook（8 项：同目标匹配、地址变化拒绝、末尾斜杠规范化匹配、PIN 变化拒绝、PIN 空白规范化匹配、指纹变化拒绝、空内容或空快照拒绝、预先取消获取列表返回取消错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.927",
        title: "临时收发共享下载扫描随文件清单变更取消",
        body: [
            "自审问题：临时收发发送页开始共享下载扫描后，如果用户在扫描完成前移除、增加或清空文件清单，旧扫描不会取消，扫描完成后仍会按旧清单启动共享，导致已移除的文件仍可被局域网设备下载；已有共享生效时清单变化虽会停止共享，但扫描中的状态没有统一处理",
            "实现：新增 lanTempShareSelectionChange(scanActive, shareActive) 统一给出取消扫描/停止共享动作与提示文案；临时收发对话框在文件清单变化时对进行中的共享扫描立即 abort 并标记变更原因，扫描期间清单变化不再弹出重复的取消提示，已有共享仍按原逻辑停止并刷新局域网发现",
            "行为：共享下载扫描期间添加文件、移除文件或清空清单会立即取消旧扫描，不发布旧快照；已生效的共享在清单变化时继续停止；空闲时清单变化无动作无提示；正常取消扫描与扫描成功保持不变；复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交",
            "测试与范围：新增 lanSyncShareSelectionAbort0927ForTest 与对应 Hook（8 项：仅扫描取消扫描、仅共享停止共享、两者并存同时处理、空闲无动作、非法输入无动作、仅扫描提示、仅共享提示、并存提示同时提及两项且顺序正确），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.926",
        title: "临时收发连接测试随输入修改与关闭中止",
        body: [
            "自审问题：临时收发发送页的连接测试不保存请求输入快照、也不接入取消信号，点击连接后修改连接码/令牌、选择其他设备、切到接收页或关闭窗口时，旧探测仍继续等待，返回后可能覆盖当前已选目标；局域网互传与哈希探测分支也无法被取消",
            "实现：lanTempPing 新增可选取消信号并在入口预取消时立即抛取消错误，按协议透传给临时 ping 与局域网互传探测；新增 lanTempConnectStillApplies 校验连接码与令牌快照；临时收发对话框复用扫描请求槽位管理连接测试句柄，输入修改、切换页签、选择发现设备、扫码和关闭窗口时立即中止在途探测",
            "行为：被中止的连接测试不再应用目标、不弹失败提示，也不会覆盖新选择的设备；输入修改/扫码/切页立即恢复连接按钮，新请求开始时会中止旧的请求且旧请求收尾不会重置新请求按钮；未修改目标时连接流程与提示保持不变",
            "测试与范围：新增 lanSyncTempConnectAbort0926ForTest 与对应 Hook（8 项：同目标匹配、连接码变化拒绝、令牌变化拒绝、空白规范化匹配、空内容拒绝、空快照拒绝、预先取消临时令牌 ping 返回取消错误、预先取消局域网互传 ping 返回取消错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.925",
        title: "同步任务编辑测试连接按任务校验并中止",
        body: [
            "自审问题：同步任务编辑对话框的测试连接没有请求序号、任务归属和取消控制，点击测试连接后切换到另一个任务并等旧响应返回，会把旧任务的共享根写入当前任务编辑器并保存；修改地址/令牌、使用发现设备或自动切换地址也不会中止旧请求",
            "实现：新增 lanTaskEditPingStillApplies 按任务 ID、请求序号、规范化地址与令牌共同判断响应归属；编辑对话框复用在途测试连接状态与取消控制器，切换任务、重新载入编辑器、修改地址/令牌、应用连接串、使用发现设备、自动切换地址时作废序号并中止底层 ping，响应到达或失败后再次核对归属",
            "行为：旧任务或旧目标请求立即以取消错误结束且不再更新共享根、状态与保存当前任务；当前任务连接信息修改时提示重新测试连接；沿用原有连接成功选择/切换共享根与保存行为，未修改目标时不受影响",
            "测试与范围：新增 lanSyncTaskEditPing0925ForTest 与对应 Hook（8 项：同任务同目标匹配、不同任务拒绝、地址令牌规范化匹配、地址变化拒绝、令牌变化拒绝、序号不匹配拒绝、空任务 ID 拒绝、作废中止请求并拒绝旧响应），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.924",
        title: "同步请求重试退避等待响应取消信号",
        body: [
            "自审问题：同步网络请求的瞬时错误重试只检查进入循环前是否已取消，退避等待期间取消仍会等满 400ms/1.2s/3s 才结束；同步启动时的首次与重试 ping 也未把取消信号传入底层请求，取消任务不能立即释放连接",
            "实现：新增 lanRetryAbortError 与 sleepMs(ms, signal)，退避等待监听外部取消信号并在触发时清除定时器立即以取消错误结束；withRetry 将取消信号透传给重试函数并在退避等待中传入信号，重试函数主动抛出取消错误不重试",
            "行为：取消发生在退避等待前或等待中均立即结束并清理监听，预先取消不调用请求函数；正常的瞬时错误重试与回退后成功语义保持不变，普通请求未传信号时行为不变",
            "测试与范围：新增 lanSyncRetryAbort0924ForTest 与对应 Hook（8 项：无信号睡眠正常、预先取消睡眠立即拒绝、睡眠中取消快速结束、信号透传给重试函数、预先取消不调用函数、退避等待取消立即结束、函数抛出取消错误不重试、瞬时错误重试后成功），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.923",
        title: "主动发送测试连接随目标切换立即中止",
        body: [
            "自审问题：主动发送对话框的测试连接请求不支持取消，切换目标设备只作废界面序号但旧请求仍在网络层等待；测试途中改选任务或关闭对话框不会释放请求，且选中任务时未作废在途测试，旧响应可能回写共享根",
            "实现：lanPing 新增可选取消信号并透传到底层请求；发送对话框为每次测试连接创建取消控制器并通过 lanSendPingBindAbort 绑定到在途状态，切换目标设备、修改地址或令牌、导入连接串、开始发送及关闭对话框时调用 lanSendPingInvalidate 立即中止底层请求并恢复按钮与共享根占位",
            "行为：被作废的测试连接立即以取消错误结束且不再弹出失败提示，旧请求结束不影响新发起的测试；正常完成时仅清理控制器不主动取消；在途测试被作废时共享根重置为需重新测试，避免沿用旧设备共享根",
            "测试与范围：新增 lanSyncSendPingAbort0923ForTest 与对应 Hook（8 项：绑定控制器、拒绝重复与过期绑定、作废触发中止、重启新序号、正常完成不中止、过期结束不清理新请求、空状态安全、预先取消的 ping 返回取消错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.922",
        title: "局域网同步代理与回退请求接入取消信号",
        body: [
            "自审问题：主动发送的外部取消信号此前只接入浏览器直连 fetch 通道，显式 HTTP 代理隧道、IPv6 链路本地作用域 Node 直连与内核代理回退仍然忽略取消信号，取消发送后这些通道仍要等待请求完成或超时，且取消后可能被记录为普通连接失败",
            "实现：新增导出 attachLanRequestAbort 统一绑定外部取消信号并返回解绑函数，已取消时同步触发一次；显式代理建立隧道时传入取消信号并在发送与读取响应阶段响应取消，作用域 IPv6 Node 直连请求响应取消并销毁请求，内核代理回退调用 localHttp 时传入取消信号",
            "行为：代理、作用域直连与内核回退通道在外部信号触发时立即以取消错误结束并清理定时器与取消监听，避免等待超时或被记为普通失败；原有超时、重定向拒绝、代理失败不回退直连等语义保持不变，请求正常结束后解绑监听避免泄漏",
            "测试与范围：新增 lanSyncRequestAbort0922ForTest 与对应 Hook（8 项：触发取消回调一次、预先取消同步触发、解绑后不回调、重复解绑安全、多监听器全部触发、仅解绑一个不影响其他监听、空信号安全、预先取消的同步请求返回取消错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.921",
        title: "后台发送完成按结果核对逐文件状态",
        body: [
            "自审问题：后台发送任务成功收尾时把所有仍处于待发送或发送中的逐文件条目一律改成完成并写入完整字节数，没有核对发送结果里的已发送与对端跳过清单，若跳过项或错位状态未及时反映，任务卡片会显示为全部完成且丢失已跳过数量，与发送结果不一致",
            "实现：新增导出 reconcileLanTempOutgoingJobFilesOnDone，按已发送清单和对端跳过清单兜底核对逐文件状态；匹配对端跳过清单的条目标为已跳过并把已发送字节归零，匹配已发送清单的条目标为完成并写入完整字节数，清除遗留错误信息；仅对两份清单都无法匹配的遗留待发送或发送中条目沿用完成兜底",
            "行为：跳过优先于已发送判定，结果清单可纠正此前错位的完成、跳过或失败状态；统一规范化斜杠、反斜杠、开头斜杠与点斜杠前缀；空清单或缺失清单时保留已完成、已跳过与失败等终态，仅兜底遗留待发送项，返回完成数、已跳过数与兜底完成数",
            "测试与范围：新增 lanSyncTempDoneReconcile0921ForTest 与对应 Hook（8 项：待发送跳过项标已跳过、发送中跳过项标已跳过、待发送发送项标完成、结果清单纠正错位状态、未匹配遗留项完成兜底、路径分隔符与前缀规范化、既有终态保留、空与缺失清单安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.920",
        title: "主动发送期间锁定目标与路径控件",
        body: [
            "自审问题：主动发送进行中只禁用了开始发送按钮并显示取消发送，目标设备、手动连接信息、本地路径、远端目录、文件与文件夹选择按钮及加密开关仍可编辑，测试连接或在途测试响应也可能在发送期间重新启用按钮，容易在发送途中改动目标或路径造成结果与界面不一致",
            "实现：新增导出 applyLanSendBusyState，统一控制可编辑控件禁用、开始发送按钮文案、取消按钮显示与恢复；发送对话框开始发送时锁定目标设备、地址、令牌、共享根、链路加密、本地路径、远端目录及测试连接、粘贴连接串、选择文件、选择文件夹按钮，并作废在途测试连接请求",
            "行为：发送进行中所有目标与路径相关控件保持禁用，期间到达的旧测试连接响应被忽略且不会提前解锁按钮；发送结束、失败或取消后统一恢复可编辑控件与开始发送按钮，并重置取消发送按钮的隐藏、禁用与文案状态",
            "测试与范围：新增 lanSyncSendBusyLock0920ForTest 与对应 Hook（8 项：锁定全部可编辑控件、跳过空控件、开始按钮发送中文案、取消按钮显示可点、重复锁定幂等、结束后恢复控件与开始按钮、重置正在取消失败后的取消按钮、空与缺失元素安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.919",
        title: "主动发送结果摘要补充实际发送体积",
        body: [
            "自审问题：主动发送接口已返回实际发送字节数 totalBytes，但发送对话框成功摘要与提示只显示文件数、文件夹数和跳过数量，用户无法确认本次发送的实际体积，与临时传送发送结果展示不一致",
            "实现：新增导出 formatLanSendResultSummary，按十进制体积格式化实际发送字节并拼接文件数、新建文件夹数与跳过数量；发送对话框成功结果和完成提示统一改用该摘要，提示文案去掉重复前缀",
            "行为：成功结果展示已发送 x 个文件（体积），存在新建文件夹时追加新建数量，存在跳过时追加跳过数量；体积换算、数量向下取整及异常值兜底统一处理，失败与取消提示保持不变",
            "测试与范围：新增 lanSyncSendResultSummary0919ForTest 与对应 Hook（8 项：文件体积、新建文件夹、跳过后缀、文件夹与跳过同时出现、零字节、非法值安全、小数 KB、小数数量向下取整与 MB 体积），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.918",
        title: "主动发送按实际读取大小修正进度总字节",
        body: [
            "自审问题：主动发送的进度总字节按扫描时文件大小累计，扫描完成后文件被追加、截断或替换导致实际读取大小变化时，进度总字节未同步修正，可能长期达不到 100% 或提前超过 100%",
            "实现：新增导出 lanSendAdjustTotalForActualSize，按实际读取大小替换原扫描大小并保证总字节不低于已完成字节加当前文件大小；读取文件后若大小与扫描记录不一致则修正进度总字节、回写当前文件大小并立即上报一次新进度，整文件与分片写入共用",
            "行为：源文件发送前发生变化时进度总字节随实际发送字节更新，已完成比例保持准确且不回退到小于已完成字节；实际大小超限或异常时保持原总字节并沿用现有跳过路径，未变化时行为完全不变",
            "测试与范围：新增 lanSyncSendActualTotal0918ForTest 与对应 Hook（8 项：大小未变不变、变大替换、变小替换、已有完成字节时变大、已有完成字节时变小保证下限、原扫描大小未计入时累加、实际大小超限保持、异常实际大小保持），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.917",
        title: "主动发送写入请求接入外部取消信号立即停止等待",
        body: [
            "自审问题：主动发送的写入请求此前只把取消信号用于重试等待与响应后的检查，点击取消发送时在途的整文件或分片写入仍会继续等待最长 300 秒超时，取消按钮长时间停留在正在取消，无法及时结束",
            "实现：直接连接通道的 fetch 接入外部 AbortSignal 并监听取消立即中止底层请求，外部取消优先于超时与网络错误并返回 AbortError，不把取消误判为直连失败回退代理；remoteJson、lanWrite 与 lanWriteRange 透传可选取消信号，主动发送整文件与分片写入统一传入取消信号，重试层识别取消后不再重试",
            "行为：直接连接通道写入请求在途时点击取消发送会立即以取消错误结束并恢复界面，不再等待请求超时；正常请求、请求超时与未取消场景保持原有行为，失败重试逻辑不变",
            "测试与范围：新增 lanSyncSendAbortSignal0917ForTest 与对应 Hook（8 项：预取消信号返回取消错误、取消消息与 final 标记、控制器预取消、自定义错误原因取消、字符串原因取消、未取消信号进入正常 fetch 错误、无信号进入正常 fetch 错误、新控制器不受历史取消影响），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.916",
        title: "后台发送任务逐文件汇总显示已取消数量",
        body: [
            "自审问题：0.6.915 取消后台发送任务后，逐文件条目已经标记为已取消，但文件汇总仍只展示完成、跳过与失败数量，取消后的任务只显示文件 x/y 完成，看不出其余文件已经取消，界面上缺少明确的已取消计数",
            "实现：新增导出 formatLanTempOutgoingFileSummary 统一生成逐文件汇总文案，统计完成、跳过、失败与已取消数量并按固定顺序拼接；任务卡片改用该函数并补充 data-job-files-cancelled 属性，保留原有完成、跳过与失败展示",
            "行为：取消后台任务后汇总显示文件 x/y 完成并追加已取消数量，没有取消项时文案保持原样，待发送、发送中与未知状态只计入总数不误报为其他结果",
            "测试与范围：新增 lanSyncTempFileSummary0916ForTest 与对应 Hook（8 项：空列表为空、空值安全、全部完成为文件 2/2 完成、已取消数量显示、混合状态顺序与计数、无取消不追加、未知状态只计总数、空条目安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.915",
        title: "取消后台临时发送任务时逐文件状态同步标记为已取消",
        body: [
            "自审问题：后台临时发送任务被取消时只更新了任务整体状态，逐文件列表中仍处于待发送或发送中的条目保持原状态，界面继续显示待发送或发送中进度，用户无法从逐文件结果确认哪些文件已取消",
            "实现：扩展任务逐文件状态增加 cancelled，新增导出 markLanTempOutgoingJobFilesCancelled 把 pending 与 sending 条目标记为 cancelled 并清理残留错误，取消入口与中止分支同步调用，已完成、已跳过、失败及已取消条目保持不变",
            "行为：取消发送后逐文件列表立即显示已取消，已发送部分字节时展示已发送体积与总大小，文件汇总继续只统计完成、跳过与失败数量，不发生误判失败或重复重试",
            "测试与范围：新增 lanSyncTempCancelFiles0915ForTest 与对应 Hook（8 项：待发送转已取消、发送中转已取消、已完成不变、已跳过不变、失败保留错误、已取消不变、空值与非数组安全、混合列表计数与清理错误），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.914",
        title: "设备间临时传送发送进度与结果排除对端跳过文件",
        body: [
            "自审问题：0.6.913 只修正了第三方互传发送链路；设备间临时传送自有协议在对端确认阶段跳过部分文件时，上传、空文件、校验重试与完成进度仍使用包含跳过文件的总字节，进度百分比凑不满 100%，最终进度还出现一次性跳变，而且完成事件上报的总字节与返回的实际发送体积不一致",
            "实现：新增导出 lanTempOfferAcceptedTotalBytes，按对端最终文件条目排除 skipped 项统计接受字节，条目缺大小时回退本地扫描大小并过滤负数与异常值；发送端在合并最终状态后计算 acceptedBytes，上传各阶段与最终完成事件统一使用 acceptedBytes，返回的 totalBytes 与实际送达字节一致，跳过清单与提示文案保持原样",
            "行为：对端跳过部分文件时，发送进度按剩余接受文件平滑计算并到达 100%，完成提示显示真实发送体积且继续标注对方跳过数量；全部文件被跳过时仍报错并通知对端取消会话",
            "测试与范围：新增 lanSyncTempOfferBytes0914ForTest 与对应 Hook（8 项：排除跳过项、全部跳过为零、缺条目大小回退扫描大小、负大小忽略、NaN 回退、缺本地项安全、null/undefined 安全、混合异常与零字节安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.913",
        title: "第三方互传发送进度与结果排除对端跳过文件",
        body: [
            "自审问题：兼容第三方互传协议发送多个文件时，对端在 prepare-upload 阶段跳过的文件仍计入上传进度总字节与最终返回的 totalBytes；上传期间进度百分比凑不满 100%，完成提示还把对端跳过的文件大小算进「已发送」体积，与实际送达不符",
            "实现：新增导出 lanTempAcceptedTotalBytes，只累加对端返回上传令牌的接受文件字节并过滤负数、NaN、缺失大小；发送端在解析令牌后计算 acceptedBytes，上传进度、跳过项进度、完成进度与返回的 totalBytes 统一改用 acceptedBytes，对端跳过数量仍保留在跳过清单与文案中",
            "行为：部分文件被对端跳过时，上传进度只按实际接受文件计算并正常到达 100%，完成提示显示真实发送体积并继续标注对方跳过数量；全部被跳过时仍按原逻辑报错并通知取消会话",
            "测试与范围：新增 lanSyncTempAcceptedBytes0913ForTest 与对应 Hook（8 项：仅计接受项、全部跳过为零、负大小忽略、NaN 与缺失忽略、缺少标志不计、多余标志忽略、null/undefined 安全、全部接受求和），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.912",
        title: "读取失败跳过的文件从发送总进度扣除",
        body: [
            "自审问题：0.6.911 只在发送前排除已知超限文件的大小；扫描后被跳过但原本计入总进度的文件（如临时消失、无法读取、读取后超过上限、路径非法或目标 Windows 文件名非法）仍留在总字节中，发送完成或其余文件全部成功时进度百分比仍凑不满 100%，且进度条停在旧百分比",
            "实现：新增导出 lanSendExcludeSkippedBytes（从总字节扣除被跳过文件大小、结果不低于已完成字节且不为负）；发送循环内统一用 dropSkipped 记录跳过原因，若该文件原本计入进度则扣减总字节并立即上报「跳过」进度，使分母与可发送文件保持一致",
            "行为：文件读取失败或中途被跳过时立即更新总进度并重新计算百分比；全部成功文件发完即可到达 100%；取消仍按取消处理，不把被取消文件当作跳过扣除",
            "测试与范围：新增 lanSyncSendSkipTotal0912ForTest 与对应 Hook（8 项：常规扣减、不低于已完成、已完成超过总数截断、零与负大小不扣、NaN 不扣、负总数归零、恰好扣到已完成、超大扣减夹紧），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.911",
        title: "发送进度总字节排除超限跳过文件",
        body: [
            "自审问题：主动发送文件夹时总进度字节此前累加扫描到的全部文件大小，包括超过 200MB 单文件上限、随后会被直接跳过并记入跳过清单的文件；存在一个超大文件时，其余正常文件发送完成进度条仍停在很低百分比甚至接近 0%，与「发送完成」结果明显矛盾",
            "实现：新增导出 lanSendProgressTotalBytes，只累加大小未超过单文件上限的合法文件，超过上限、负数、NaN、缺失大小与异常结构都不计入；lanSendLocalPath 的总进度字节改用该函数计算，超限文件仍按原逻辑跳过并出现在结果的跳过清单中",
            "行为：文件夹内混有超限文件时，进度百分比按实际可发送文件计算，正常文件全部发完即可达到 100%；全部文件都超限时总字节为 0，最终仍按失败判定并报告跳过原因",
            "测试与范围：新增 lanSyncSendTotalBytes0911ForTest 与对应 Hook（8 项：普通文件求和、排除超限、恰好等于上限保留、零字节保持、负数忽略、NaN 与缺失忽略、null/非数组安全、混合清单只计合法项），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.910",
        title: "大文件主动发送实时刷新分片进度",
        body: [
            "自审问题：主动发送大文件时按分片写入，但进度只在整文件开始和完成后各上报一次；几 MB 的分片逐块上传期间进度条百分比长时间停住，用户无法判断是否仍在传输，体验与临时传送的实时进度不一致",
            "实现：新增导出 lanSendChunkProgressBytes（已完成文件字节加当前文件分片进度，限制在文件总字节内并保证进度不回退，兼容 done 提前返回、resync 回退偏移、越界和异常数值）；分片循环每收到一块响应就刷新一次 progress 的 bytesDone/bytesTotal 与百分比",
            "行为：发送对话框进度条随分片推进平滑刷新；取消或失败时上报名义进度不回退，整文件完成后仍按原逻辑计入已发送字节；取消发生在最后一块响应期间仍由 0.6.909 的提交前确认按取消处理",
            "测试与范围：新增 lanSyncChunkProgress0910ForTest 与对应 Hook（8 项：基础累加、done 取满、偏移越界截断、负偏移保持、resync 回退不回退、负基数归零、零总字节保持、上溢截断与 NaN 安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.909",
        title: "分片写入期间取消不再误计为发送成功",
        body: [
            "自审问题：主动发送大文件分片时，分片写入循环在最后一次响应返回后没有再检查取消信号；若用户恰好在最后一块写入期间点击取消，仍会把文件记入已发送，甚至整个发送返回成功。整文件发送使用的统一重试已有响应后取消检查，分片路径却是独立实现导致行为不一致",
            "实现：分片写入改为复用统一重试函数 retryLanSendOp，保持同一分片失败重试三次、800ms/1600ms 退避、最后一次不空等且退避可取消，并在每次响应返回后检查取消信号；新增导出 lanSendCommitSentFile 在写入完成后先确认未取消，再把目标路径记入已存在集合和已发送清单",
            "行为：取消发生在分片响应返回期间时按取消处理，不把该文件计入已发送，也不会继续后续分片、目录创建或返回成功；已发送完成的文件与之前版本一致仍保留在对端",
            "测试与范围：新增 lanSyncSendCommitCancel0909ForTest 与对应 Hook（8 项：重试成功返回值、响应期间取消不重试且按取消处理、失败一次后重试成功、退避等待取消、正常记入已发送、已取消不记入且抛取消、无信号正常记入、分片完成响应期间取消按取消处理），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.908",
        title: "修改测试连接目标后立即恢复按钮可重新测试",
        body: [
            "自审问题：0.6.906 把过期测试连接响应忽略了，但测试连接按钮仍被在途计数锁住；旧地址不可达、超时较久时，用户改好新地址后必须等旧请求结束才能重新测试，无法立即验证新目标",
            "实现：新增导出 createLanSendPingState、lanSendPingStart、lanSendPingInvalidate、lanSendPingFinish 管理测试连接在途状态；已有当前请求在途时阻止重复发起，目标地址/令牌变化或导入连接串时作废请求并立即恢复按钮，过期请求结束不影响已失效状态或新发起的请求",
            "界面：发送对话框改用该状态机；地址/令牌输入或导入连接串后，若原本正在测试连接则立刻把按钮恢复为可点击的测试连接，用户可马上向新目标发起测试",
            "测试与范围：新增 lanSyncSendPingUnlock0908ForTest 与对应 Hook（8 项：首次发起序号、在途阻止重复、作废报告活动状态、空闲作废仍递增序号、作废后可重新发起、过期结束忽略、当前结束解锁、零序号与空状态安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.907",
        title: "共享下载扫描同步上报跳过的符号链接",
        body: [
            "自审问题：0.6.903/0.6.905 的符号链接跳过清单只接入临时发送链路，共享下载扫描调用磁盘扫描时未传入清单，选中仅含符号链接的文件夹仍误报空文件夹暂不支持，混合目录开始共享后也不了解有内容被跳过",
            "实现：startLanTempDownloadShare 扫描时传入 skippedSymlinks 收集清单；新增导出 lanTempShareSkippedField 统一构造可选快照字段，过滤空值并复制数组，内部共享状态与 LanTempDownloadShareSnapshot 均携带非空 skippedSymlinks；仅含符号链接时由 0.6.905 的明确错误提示接管",
            "界面：开始共享下载成功提示追加已跳过 N 个符号链接，共享状态栏在存在跳过项时显示已跳过数量",
            "测试与范围：新增 lanSyncShareSymlinkField0907ForTest 与对应 Hook（8 项：未定义/空数组不生字段、单条保留、数组复制隔离、非法项过滤、混合顺序保持、非数组安全、与完成文案后缀兼容），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.906",
        title: "测试连接未返回前修改地址时丢弃旧响应",
        body: [
            "自审问题：发送对话框测试连接请求尚未返回时，用户修改地址、令牌或粘贴连接串，旧请求随后返回仍会把旧设备的共享根写回下拉框，或把新目标的下拉框重置为连接失败；旧响应还会显示与实际输入不符的连接成功提示",
            "实现：新增导出 lanSendPingStillApplies，按请求序号、规范化后的地址与令牌判断响应是否仍适用于当前目标；测试连接发起时记录序号与目标，地址/令牌输入或导入连接串时递增序号使在途请求失效",
            "界面：旧成功响应不再写回共享根与提示，旧失败响应不再覆盖当前占位；测试连接按钮按在途计数统一恢复，不会被过期请求提前解除禁用",
            "测试与范围：新增 lanSyncSendPingRace0906ForTest 与对应 Hook（8 项：同请求适用、尾斜杠/令牌空白规范化、地址或令牌变化拒绝、旧序号拒绝、路径查询变化拒绝、空输入拒绝），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.905",
        title: "临时传送仅含符号链接时给出明确跳过原因",
        body: [
            "自审问题：临时传送扫描选中的文件夹只含符号链接时，扫描结果为空会统一抛出空文件夹暂不支持，用户看不出内容是因为符号链接被跳过，和 0.6.903 的跳过清单提示不一致",
            "实现：新增导出 lanTempScanEmptyMessage(fileCount, skippedSymlinkCount)，扫描文件数为 0 且确实跳过了符号链接时返回没有可发送的文件（已跳过 N 个符号链接），否则返回空串保持原有空文件夹错误；scanTempSendPaths 在返回前先检查该条件，本地临时传送、第三方互传 v2 与共享下载扫描共用这一明确错误",
            "测试与范围：新增 lanSyncTempSymlinkOnlyError0905ForTest 与对应 Hook（8 项：有文件不报、单个/多个符号链接计数、无跳过保持通用、负数/未定义/NaN 忽略、小数跳过向下取整、小数文件数按 0），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.904",
        title: "发送对话框连接失败或改动目标时清空旧共享根",
        body: [
            "自审问题：发送对话框测试连接失败、清空共享根或粘贴不含共享根的连接串后，共享根下拉框仍保留上一次连接成功设备的旧 rootId；用户改填另一台设备地址直接点开始发送时可能沿用旧共享根甚至发到错误位置",
            "实现：新增导出 lanSendRootPlaceholderText 与 resetLanSendRootSelect，把共享根下拉框重置为仅含空值占位项的状态；地址或令牌输入变化时提示需重新测试连接，测试连接开始时显示正在测试，失败时显示连接失败，导入不含共享根的连接串时提示先测试连接，成功时仍由对端返回的共享根列表重建选项",
            "界面：共享根下拉占位文案覆盖五种状态，旧 rootId 被清空后开始发送会按原有校验提示先选择共享根；取消发送提示改为已发送完成的文件与新建文件夹会保留在对端",
            "测试与范围：新增 lanSyncSendRootReset0904ForTest 与对应 Hook（8 项：初始/失败/改动/导入无根/测试中占位、未知类型回退、纯函数文案、空元素安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.903",
        title: "临时传送发送扫描跳过符号链接时上报清单",
        body: [
            "自审问题：临时传送桌面端扫描文件夹遇到符号链接时静默跳过，混合目录发送完成后用户不知道有内容被忽略；只含符号链接的目录还会被当成没有可发送文件报错而缺少原因",
            "实现：walkTempSendDir 在跳过符号链接时把相对路径与文件/文件夹类型计入 skippedSymlinks 清单，文案与主动发送跳过清单一致；scanTempSendPaths 新增可选跳过清单参数，本地临时传送与第三方互传 v2 两条发送链路均收集并在 LanTempSendResult.skippedSymlinks 中返回非空清单",
            "界面：临时传送发送完成文案追加「，已跳过 N 个符号链接」；新增导出 lanTempSymlinkSkipLabel、lanTempCollectSymlinkSkip、lanTempSendSymlinkSkipSuffix 供扫描与界面复用，未传清单的共享下载扫描保持原行为",
            "测试与范围：新增 lanSyncTempSendSymlinkReport0903ForTest 与对应 Hook（8 项：文件/文件夹文案、收集追加、缺清单安全忽略、顺序保持、空后缀、有效计数），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.902",
        title: "主动发送单文件复用入口目录项并消除二次读取竞态",
        body: [
            "自审问题：单文件发送在 localPathInfo 校验符号链接后又重新 readDir 父目录查找同名条目取元数据；文件在两次读取间被替换成符号链接会绕过校验，被删除时还会以 0 字节记录继续尝试上传，并多一次目录请求",
            "实现：localPathInfo 返回入口已解析的目录项与实际大小写路径；新增 lanSendSingleFileRecord(entry, rel, filePath) 直接复用该目录项构造发送记录，再次拒绝符号链接与缺失条目，大小规范化向下取整且非正/非法按 0，mtime 回退逻辑保持不变",
            "接入：lanSendLocalPath 单文件分支不再二次 readDir，文件夹分支也使用解析后的实际路径扫描",
            "测试与范围：新增 lanSyncSendEntryRecord0902ForTest 与 lanSyncSendEntryRecord0902ForTestHook（8 项：正常字段、浮点大小取整、非法大小归零、缺失条目报错、小写标记符号链接拒绝、大写标记拒绝、缺失 mtime 回退正值、合法 mtime 保留），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.901",
        title: "主动发送目录扫描定期让出事件循环",
        body: [
            "自审问题：临时传送扫描已按条目定期让出事件循环，但主动发送 walkLanSendFiles 在单个大目录内同步循环所有条目，扫描超大平铺目录时界面卡顿、取消按钮要等整目录扫完才响应",
            "实现：新增 LAN_SEND_SCAN_YIELD_EVERY = 64；walkLanSendFiles 每处理 64 个条目让出一次事件循环（setTimeout 0），让出后再次检查取消信号",
            "测试与范围：新增 lanSyncSendScanYield0901ForTest 与 lanSyncSendScanYield0901ForTestHook（8 项：小目录完整收集与无多余目录、大目录完整收集、顺序保持、扫描期间定时器能触发、让出常量范围、定时取消中止扫描、取消时只收集部分文件、嵌套目录正常递归），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.900",
        title: "主动发送读取文件前后复查取消信号",
        body: [
            "自审问题：lanSendLocalPath 读取每个文件前有取消检查，但 readBinaryFile 返回后到开始上传之间没有复查；读取大文件期间点取消仍会继续把该文件上传完",
            "实现：新增 readLanSendFileBytes(localPath, signal, reader) 读取前检查取消、读取后再次检查取消；读取抛错时若信号已中止按取消处理，读取原本的取消错误保持原样，其余读取错误原样抛出",
            "接入：lanSendLocalPath 文件发送改用 readLanSendFileBytes，取消期间读完的文件不会进入写入阶段",
            "测试与范围：新增 lanSyncSendReadCancel0900ForTest 与 lanSyncSendReadCancel0900ForTestHook（8 项：预中止不读文件、活动信号返回字节、读取中中止拒绝、读取错误透传、中止叠加读取错误按取消、无信号读取、字节内容保留、读取仅一次），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.899",
        title: "主动发送小文件写入与空目录创建支持重试",
        body: [
            "自审问题：大文件分片上传每片有三次重试，但小文件（<=4MB）整文件写入与空目录 mkdir 没有重试，网络抖动一次就直接失败或计入跳过",
            "实现：新增 retryLanSendOp(op, signal, delay) 统一重试三次，前两次失败按 800ms/1600ms 退避并响应取消；操作显式取消立即中止，操作成功或失败时若信号已中止按取消处理，三次都失败抛出最后一次原错误",
            "接入：lanSendLocalPath 小文件及 agent 整文件写入改用重试；空目录 mkdir 也走重试并在取消时向上抛出取消错误，不再记为跳过",
            "测试与范围：新增 lanSyncSendRetryOp0899ForTest 与 lanSyncSendRetryOp0899ForTestHook（8 项：首次成功、第二次成功、第三次成功、全失败返回最后错误、预中止不调用、操作取消不重试、退避中取消停止、成功操作期间中止按取消），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.898",
        title: "主动发送文件夹跳过符号链接时计入跳过清单",
        body: [
            "自审问题：主动发送文件夹时符号链接被静默跳过，发送结果与对话框中看不到跳过数量；只含符号链接的文件夹还会被当作纯空文件夹创建空目录并提示成功",
            "实现：walkLanSendFiles 新增可选 onSymlink(rel, isDir) 回调，跳过符号链接时报告给调用方且回调异常不影响扫描；lanSendLocalPath 收集符号链接跳过项（区分文件夹）并合入 skipped 清单，发送结果与对话框会显示跳过数量与明细",
            "界面与文档：发送对话框路径提示明确「文件夹内符号链接会跳过并计入跳过清单，直接选择的符号链接不支持发送」",
            "测试与范围：新增 lanSyncSendSymlinkReport0898ForTest 与 lanSyncSendSymlinkReport0898ForTestHook（8 项：普通文件收集、普通目录收集、根文件链接报告、根目录链接报告、嵌套链接报告、链接目录不递归、共报告三项、大写标记不收集），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.897",
        title: "临时传送发送扫描拒绝符号链接入口与子项",
        body: [
            "自审问题：临时传送桌面端发送扫描用 stat 跟随根路径，用户直接选中的符号链接/目录联接会按目标识别并发送链接目标或目录外内容；子项虽然因 Dirent 的 isFile/isDirectory 均为 false 被跳过，但缺少显式判定",
            "实现：lan-sync-temp 新增 lanTempEntryIsSymlink，兼容 isSymlink/IsSymlink 布尔字段、isSymbolicLink 布尔字段与 Dirent 的 isSymbolicLink() 方法；scanTempSendPaths 在 stat 后用 lstat 识别根路径符号链接并抛出「符号链接不支持发送」；walkTempSendDir 循环显式跳过符号链接子项",
            "测试与范围：新增 lanSyncTempSendSymlink0897ForTest 与 lanSyncTempSendSymlink0897ForTestHook（8 项：小写字段、大写字段、isSymbolicLink 字段、Dirent 方法 true、Dirent 方法 false、普通目录项、字符串不误判、空值与缺失字段安全），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.896",
        title: "局域网主动发送入口拒绝符号链接",
        body: [
            "自审问题：0.6.889 只在文件夹递归扫描时跳过子项符号链接；用户直接选中的路径若本身是符号链接或目录联接，localPathInfo 仍按链接目标识别为文件/目录并发送目录外内容",
            "实现：新增 lanSendEntryIsSymlink(entry) 严格判断 isSymlink/IsSymlink 布尔 true；localPathInfo 定位到本地条目后若为符号链接立即拒绝并提示「符号链接不支持主动发送」；walkLanSendFiles 复用同一判定保持行为一致",
            "测试与范围：新增 lanSyncSendSymlinkRoot0896ForTest 与 lanSyncSendSymlinkRoot0896ForTestHook（8 项：小写标记、大写标记、普通条目、字符串不误判、空值安全、文件与目录链接、普通条目保留、false 标记），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.895",
        title: "局域网主动发送分片重试退避支持取消",
        body: [
            "自审问题：主动发送分片失败后的退避使用不可取消的 setTimeout，取消发送最多还要空等 2.4 秒；且最后一次尝试失败后仍会再等一轮退避才退出重试循环",
            "实现：新增 delayLanSendAbort(ms, signal) 可取消退避等待：预中止立即拒绝 LAN_SEND_CANCELLED；等待中中止清除定时器并立刻拒绝；正常到点移除 abort 监听；非正或非法毫秒按 0 立即完成",
            "接入：lanSendLocalPath 分片重试 catch 中改用 delayLanSendAbort，并且仅在前两次尝试失败后等待退避，末次失败立即结束重试",
            "测试与范围：新增 lanSyncSendRetryBackoff0895ForTest 与 lanSyncSendRetryBackoff0895ForTestHook（8 项：未传信号正常完成、活动信号正常完成、预中止拒绝、等待中中止及时拒绝、取消错误码与文案、非正/NaN 不抛错、完成后中止不影响、预中止零延迟仍取消），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.894",
        title: "局域网主动发送路径规范化与 Windows 空目录去重",
        body: [
            "自审问题：cleanSendRel 仅去掉首尾斜杠、不折叠内部重复斜杠；远端目录填 a//b 时文件按 a//b/f 写入，而 planLanSendDirTargets 会规范成 a/b，两套路径可能不一致；Windows 目标下清理后的 A/a 或清理后同名目录仍会重复 mkdir",
            "实现：cleanSendRel 统一把连续斜杠折叠为单个斜杠后再去首尾，保留 . 与 .. 路径段供 lanSendRelHasTraversal 继续拦截；planLanSendDirTargets 使用 targetWindows 时按小写键去重，非 Windows 保持大小写敏感",
            "测试与范围：新增 lanSyncSendPathNorm0894ForTest 与 lanSyncSendPathNorm0894ForTestHook（8 项：内部斜杠折叠、反斜杠与首尾折叠、保留 .. 穿越检测、保留文件名内连续点、Windows 目标清理折叠斜杠、Windows 目录大小写去重、非 Windows 保留大小写变体、规范化后去重），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.893",
        title: "局域网主动发送只读请求取消时立即响应",
        body: [
            "自审问题：0.6.890 的发送取消只在扫描、文件与冲突探测循环检查点生效；lanSendLocalPath 的 /list、/ping、/stat 探测本身不可中断，网络缓慢或对端无响应时点「取消发送」仍要等到请求超时（/stat 最长 15 秒、/list 更长）",
            "实现：新增 raceLanSendAbort(promise, signal) 把只读请求与取消信号赛跑：未传信号原样返回；预中止立即抛 LAN_SEND_CANCELLED；等待中中止立即拒绝并清理监听；底层 Promise 之后完成或失败都被安全消费，不产生未处理拒绝",
            "接入：lanSendRemotePathExists 增加可选 signal 并赛跑 /stat 或 agent stat 请求，取消错误向上抛出不再被吞成未知；lanSendLocalPath 对 lanList 和 lanPing 赛跑取消信号并在 catch 中重抛取消错误；文件夹前缀与单文件目标探测均透传 signal",
            "测试与范围：新增 lanSyncSendReadCancel0893ForTest 与 lanSyncSendReadCancel0893ForTestHook（8 项：未传信号传值、未中止信号传值、未中止信号透传拒绝、预中止立即拒绝、等待中中止先于底层完成拒绝、中止后底层完成被忽略、中止后底层拒绝被消费、完成后中止保持结果），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.892",
        title: "局域网主动发送冲突探测循环支持取消",
        body: [
            "自审问题：0.6.890 增加发送取消后，文件夹重名避让与单文件目标探测 resolveLanSendFreeCandidate 最多循环 1000 次网络 /stat 探测，期间不检查取消信号，点「取消发送」在持续撞名场景下可能长时间无响应",
            "实现：resolveLanSendFreeCandidate 新增可选第 6 参数 signal；每轮探测前检查、探测返回后立即检查，重选候选后下一轮再检查，取消时抛 LAN_SEND_CANCELLED 错误且不再发起后续探测或重选；保留原有已存在加入 existing、无法确认且清单失败拒绝发送、清单成功沿用旧行为、最多 1000 次保护等语义",
            "调用点：lanSendLocalPath 的文件夹顶层前缀避让与单文件目标避让均把 AbortSignal 传入 resolveLanSendFreeCandidate",
            "测试与范围：新增 lanSyncSendProbeCancel0892ForTest 与 lanSyncSendProbeCancel0892ForTestHook（8 项：未传信号探测不存在直接返回、未中止信号返回、预中止不发起探测、探测中中止不再重选、重选阶段中止不再探测、撞名重试选第二候选并记录已存在、清单失败且未知时仍拒绝、清单成功且未知保持旧行为），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.891",
        title: "局域网 mkdir 接口接入入站请求预算并校验 Content-Length",
        body: [
            "自审问题：0.6.885 新增的 POST /api/lan-sync/mkdir 没有接入 acquireLanIncomingRequestBudget，大量空目录创建请求可绕过同步入站流量/并发预算；直接使用原始 Content-Length 也会受非法值、负数、小数或极大值影响",
            "实现：新增 resolveLanRequestBudgetBytes(raw, fallback=1024)：缺失/空串/0/负数/NaN/Infinity 回退 fallback，小数向上取整，极大 Content-Length 封顶 16MB；导出的默认值与上限为 LAN_MKDIR_BUDGET_FALLBACK_BYTES、LAN_REQUEST_BUDGET_MAX_BYTES；/api/lan-sync/mkdir 在 readJsonBody 前调用 acquireLanIncomingRequestBudget(plugin, res, resolveLanRequestBudgetBytes(req.headers['content-length']), incomingLinkPair)",
            "测试与范围：新增 lanSyncMkdirBudget0891ForTest 与 lanSyncMkdirBudget0891ForTestHook（8 项：缺失头默认、空串与 0 默认、负数默认、非法与 Infinity 默认、数字字符串解析、小数向上取整、自定义回退值、超大值封顶 16MB），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.890",
        title: "局域网主动发送支持取消并修正发送对话框提示",
        body: [
            "自审问题：主动发送大文件夹时无法中止，发送对话框「关闭」只提示等待当前文件完成；且提示文案仍写「空文件夹暂不创建」，与 0.6.885 已支持空文件夹/空子目录矛盾",
            "实现：lanSendLocalPath 新增可选 AbortSignal 参数，新增 LAN_SEND_CANCELLED_CODE、lanSendCancelledError、isLanSendCancelledError、throwIfLanSendAborted；walkLanSendFiles 增加可选 signal 并在进入每个目录与条目时检查，发送流程在扫描后、文件循环、读文件前、分片循环与重试前、空目录创建前及最终判定前检查；取消错误在文件级 catch 中直接抛出不被吞成跳过；已发送文件保留在对端",
            "界面：发送对话框新增「取消发送」按钮（发送中显示，点击后变为「正在取消…」并 abort），取消时结果为「已取消发送（已发送完成的文件会保留在对端）」；关闭按钮忙碌提示改为可点取消；路径提示改为「文件夹会保留目录结构与空文件夹；符号链接会跳过。单文件上限 200MB。」",
            "测试与范围：新增 lanSyncSendCancel0890ForTest 与 lanSyncSendCancel0890ForTestHook（8 项：未传信号、未中止信号、已中止信号抛取消码、取消消息、取消错误判定、普通错误非取消、预中止扫描零读取拒绝、扫描中途中止停止剩余条目），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.889",
        title: "局域网主动发送与同步扫描跳过符号链接",
        body: [
            "自审问题：主动发送扫描 walkLanSendFiles 只认 isDir，不跳过符号链接；nativeReadDir 用 stat 跟随链接且未标记 isSymlink，桌面端用户把带循环链接或指向目录外的符号链接文件夹作为发送源时，会无限递归或把目录外文件一起发出；同步扫描里已有的 isSymlink 跳过逻辑在桌面原生列目录下也拿不到标记",
            "实现：DirEntry 新增可选 isSymlink 字段；nativeReadDir 改用 readdir({withFileTypes:true}) 识别符号链接/目录联接并在条目上标记 isSymlink（仍用 stat 保留原 isDir/size/mtime 语义，stat 失败退化仍保留标记）；walkLanSendFiles 同时识别 isSymlink 与 IsSymlink 并跳过，文件与目录链接都不收集、不进入链接目录",
            "测试与范围：新增 lanSyncSendSymlinkSkip0889ForTest 与 lanSyncSendSymlinkSkip0889ForTestHook（8 项：小写 isSymlink 目录不读取、内核 IsSymlink 目录不读取、嵌套链接目录不读取、仅收集普通文件、链接文件不收集、普通目录照常收集、跳过链接不产生扫描错误、普通文件大小保持），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.888",
        title: "局域网主动发送空目录延后到文件发送成功后创建",
        body: [
            "自审问题：0.6.885/0.6.886 在发送含文件且含空子目录的文件夹时，先批量新建空目录再发送文件；若文件因权限/空间/网络全部发送失败，对端已留下新建的空目录（0.6.886 虽然正确报错，但残留空目录未避免）",
            "实现：新增 shouldCreateLanSendEmptyDirs 判定空目录创建时机——纯空源文件夹始终创建顶层与空子目录；含源文件时仅在至少一个文件发送成功后创建空目录；lanSendLocalPath 把目录创建段移到文件发送循环之后，文件全失败时不创建任何空目录，进度条字节数也带上已发送进度",
            "测试与范围：新增 lanSyncSendEmptyDirDefer0888ForTest 与 lanSyncSendEmptyDirDefer0888ForTestHook（8 项：空源文件夹始终建目录、有文件全失败跳过空目录、部分成功创建空目录、单文件成功创建空目录、非法计数安全归一、文件全失败无目录仍报错、文件全失败不会被已有目录掩盖、空文件夹与部分成功判定保持正确），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.887",
        title: "局域网 stat 仅对明确不存在返回 exists:false 避免探测异常绕过不覆盖",
        body: [
            "自审问题：0.6.884 的 /api/lan-sync/stat 在 catch 中把所有异常都返回 exists:false，权限不足、符号链接守卫触发、IO 错误等探测失败也被客户端当作「确认目标不存在」；当 /list 同时失败时，原本应拒绝发送的不覆盖保护会被绕过，可能直接写入并覆盖对端已有同名文件",
            "实现：新增 classifyLanStatMissingError，只把 ENOENT/ENOTDIR 归类为确认不存在（exists:false）；EACCES/EPERM/EIO、超时、无错误码等一律视为未知，响应仅返回 size:-1/mtimeMs:0 且不带 exists 字段；复用 0.6.884 客户端 parseLanSendPathExistsResponse，未知结果在清单失败时触发拒绝发送，清单成功时仍按旧逻辑跳过探测",
            "测试与范围：新增 lanSyncStatErrorClassification0887ForTest 与 lanSyncStatErrorClassification0887ForTestHook（8 项：ENOENT、ENOTDIR 确认不存在；EACCES 未知；EPERM/EIO 未知；超时/无错误码未知；确认不存在载荷解析 false；未知错误载荷解析 null；旧对端非负 size 存在与 -1 未知），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.886",
        title: "局域网主动发送仅显式创建空目录并修正文件全失败仍报成功",
        body: [
            "自审问题：0.6.885 发送文件夹时会对全部目录（包括含文件的父目录）显式调用 mkdir，向没有 /api/lan-sync/mkdir 的旧对端发送普通文件夹会为每个目录写入 skipped 噪音；同时文件全部发送失败但空目录已创建时，因最终判定只要 folders 非空就返回成功，会误报「已发送 0 个文件、新建 N 个文件夹」",
            "实现：新增 collectLanSendEmptyDirs 从目录列表里筛出真正不含文件的空目录子树（含文件的父目录交给写文件自动创建）；lanSendLocalPath 有源文件时仅对这些空目录调用 planLanSendDirTargets(..., includeRoot=false)，空源文件夹仍创建顶层目录及其空子目录；新增 lanSendResultVerdict 统一判定：有源文件时 sent 为 0 一律抛错（即使空目录创建成功），仅空文件夹发送且至少创建/确认一个目录才算成功",
            "测试与范围：新增 lanSyncSendEmptyDirFilter0886ForTest 与 lanSyncSendEmptyDirFilter0886ForTestHook（8 项：过滤只留无文件目录、全空目录树保留、嵌套文件祖先排除、不创建顶层根时保留空子目录、文件全失败即使建目录也报错、部分成功仍成功、空文件夹发送成功、无文件无目录失败默认原因），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.885",
        title: "局域网主动发送支持空文件夹与空子目录",
        body: [
            "自审问题：主动发送扫描只收集文件，空文件夹或只包含空子目录的文件夹会直接报「没有可发送的文件(空文件夹暂不支持)」；非空文件夹里的空子目录也会丢失，而参考 Syncthing 的文件树同步保留目录结构、LocalSend 也支持空文件夹发送",
            "实现：walkLanSendFiles 增加可选 outDirs 收集可读目录（读取失败的目录不进入目录清单），新增导出 planLanSendDirTargets 规划目标文件夹路径（清理重复斜杠与 .、跳过 ../ 穿越、按 Windows 目标清理非法文件夹名、去重并保持父目录在前）；服务端新增 /api/lan-sync/mkdir POST（复用原生路径父级防符号链接与根内校验、ensureParentDirsAsync、mkdir 幂等、已存在非目录报错），设备隧道新增 mkdir op（桌面原生/内核/共享存储后端分别落盘）；客户端 lanMkdir 统一走 HTTP 或隧道；lanSendLocalPath 在选定不重名的顶层文件夹前缀后先批量新建空目录（失败记入 skipped 不阻断其余目录），空文件夹发送不再报错，结果新增 folders 字段并在发送对话框展示新建文件夹数量与路径",
            "测试与范围：新增 lanSyncSendEmptyDirs0885ForTest 与 lanSyncSendEmptyDirs0885ForTestHook（8 项：收集空/嵌套目录、排除不可读目录、根不可读不产生目录、空源文件夹建顶层目录、嵌套目录父先子后、拒绝目录穿越、清理斜杠去重且无前缀、Windows 非法目录名清理），独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.884",
        title: "局域网主动发送探测对端路径存在性避免空目录撞名与清单失败覆盖",
        body: [
            "自审问题：主动发送只根据 /list 返回的文件键做重名避让，一是不包含空目录，向对端已有同名空目录（或只有空子目录的文件夹）发送同名文件/文件夹时误判不重名，写入文件会因目标是目录失败或混入既有目录；二是 /list 请求失败时被 catch 忽略并「退化为直接覆盖」，对端已有同名文件会被静默覆盖，与界面「同名文件自动改名为发送副本，不会静默覆盖」承诺相反",
            "实现：服务端 /api/lan-sync/stat 增加 exists/isDir 字段（存在返回 exists:true 与目录标记，缺失/不可访问返回 exists:false），设备隧道 stat 返回文件存在标记但目录探测未知保持 null；客户端新增 parseLanSendPathExistsResponse（兼容旧对端：非负 size 视为存在、-1 视为未知）与 resolveLanSendFreeCandidate，对已选文件夹前缀与单文件目标逐个探测，exists:true 时加入 existing 并用副本序号重新挑选，exists:false 直接通过，未知且清单成功沿用旧逻辑，清单失败且探测未知时拒绝发送以免静默覆盖；发送循环仍只对顶层前缀/单文件探测一次，不给每个文件增加请求",
            "测试与范围：新增异步 lanSyncSendPathExists0884ForTest 与 lanSyncSendPathExists0884ForTestHook（8 项：显式 exists:true 优先、显式 exists:false 优先、旧对端非负 size 视为存在、旧对端 -1/空/坏值视为未知、无清单但探测不存在可直发、已占用副本名按序号续选、空目录撞名即使无清单也生成副本、未知探测清单成功沿用而清单失败拒绝发送），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.883",
        title: "局域网主动发送跳过无法读取的子目录继续发送",
        body: [
            "自审问题：主动发送扫描文件夹时 walkSendFiles 对任一子目录 readDir 异常直接向上抛出，整个发送任务在扫描阶段就失败；例如文件夹里有权限不足的系统目录、云盘未下载目录或临时失效目录时，其余完全可读取的文件也无法发送，与同步扫描「记录单目录错误并继续其他目录」的行为不一致",
            "实现：walkLanSendFiles 对每个目录的 reader 调用做 try/catch，失败时通过 onError(相对路径, 原因) 上报并返回，继续遍历兄弟目录与其余文件；保留既有内部临时文件过滤、相对路径与源 mtime 收集、扫描进度回调；lanSendLocalPath 收集目录读取错误，作为 skipped 项随结果返回（不改成功发送列表），全部文件都不可读时错误信息附带首个目录失败原因，空目录无错误时保持原文案",
            "测试与范围：新增异步 lanSyncSendWalkErrors0883ForTest 与 lanSyncSendWalkErrors0883ForTestHook（8 项：嵌套文件相对路径收集、文件大小与源 mtime、内部临时文件过滤、不可读子目录记录错误且兄弟目录继续、空目录无错误无文件、扫描进度递增、不可读根目录记录错误且不抛异常、未知 mtime 回退当前时间），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.882",
        title: "局域网主动发送保留源文件修改时间",
        body: [
            "自审问题：主动发送 lanSendLocalPath 对所有文件都传 mtimeMs = Date.now()，即使 /api/lan-sync/write 与分片上传/设备隧道均支持并会在落盘后 utimes 写回修改时间，接收端文件时间也全变成发送时刻；与参考 LocalSend 保留 lastModified、Syncthing 保留文件 mtime 的行为不一致，备份/归档类传输会丢失源时间",
            "实现：新增并导出 lanSendFileMtimeMs(entry, fallbackNow)，复用 parseKernelDirEntryMeta 解析 readDir 的 updated（兼容桌面原生 ISO 字符串、移动端内核秒级时间戳与毫秒级值），解析不到才回退当前时间；walkSendFiles 与单文件发送都携带源文件 mtimeMs，lanSendLocalPath 写入/分片上传/设备隧道统一传该时间，由服务端在落盘后写回（远端写入逻辑本已支持 mtimeMs）",
            "测试与范围：新增 lanSyncSendMtime0882ForTest 与 lanSyncSendMtime0882ForTestHook（8 项：ISO 字符串、秒级字符串、毫秒字符串、数字秒/毫秒、0 与非法值回退、空条目回退当前参数、有合法 mtime 不被回退覆盖、零/NaN 回退不崩溃），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.881",
        title: "局域网主动发送到 Windows 目标时清理非法文件名",
        body: [
            "自审问题：主动发送只在临时接收链路上按目标平台清理文件名，直接向 Windows 根发送 Android/Linux 的 report?.md、2024:记录.txt、CON.txt、尾随点空格或含控制字符文件时，/api/lan-sync/write 会因 Windows 文件系统非法名称直接报错失败或落盘名称与源不一致，且可能清理后与已有文件重名而覆盖",
            "实现：新增并导出 sanitizeLanSendTargetRel(rel, targetWindows)，复用临时接收已有的 LocalSend 兼容规则 sanitizeLanTempRelPath(\"windows\")（逐段替换 <>:\"/\\|?* 与控制字符、保留设备名 CON/NUL/COM1 等加下划线、折叠尾随点与空格、NFC 归一、超长 UTF-8 截断）；lanSendLocalPath 在 ping 确认目标根为 Windows 后先清理 remoteDir/文件夹前缀再参与重名避让，文件目标路径清理后再调用 pickLanSendFilePath，清理后撞名（含大小写变体）自动生成发送副本；非 Windows 目标保持原路径不改写",
            "测试与范围：新增 lanSyncSendWindowsName0881ForTest 与 lanSyncSendWindowsName0881ForTestHook（8 项：非 Windows 保留冒号问号、Windows 逐段替换非法字符、保留设备名加前缀下划线、尾随点空格折叠、控制字符与 Unicode NFC、正常嵌套路径不变、路径穿越仍拒绝、清理后文件/文件夹撞名生成发送副本），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.880",
        title: "局域网主动发送本地源路径按实际大小写定位",
        body: [
            "自审问题：主动发送定位本地源路径的 localPathKind 直接按用户输入的名称与 readDir 目录项做大小写敏感相等比较，而 Windows/macOS 默认大小写不敏感；用户输入 c:\\dir\\Report.MD（磁盘实际 report.md）或 photos（实际 Photos）会被误报「本地路径不存在」；即使找到，发送时仍使用输入的大小写而不是磁盘真实名称，发往 Android/Linux 等大小写敏感对端时会生成与本地不一致的文件名",
            "实现：新增并导出 pickLanSendLocalEntry(entries, name, caseInsensitive)，先精确匹配，未命中且允许大小写不敏感时再按小写全名匹配，返回原目录项（保留磁盘真实名称与 isDir）；localPathKind 重构为 localPathInfo，在 Windows/macOS 使用该函数返回实际名称与类型；lanSendLocalPath 的发送根名称改用实际目录项名称，后续文件夹前缀与文件目标路径都基于真实大小写生成",
            "测试与范围：新增 lanSyncSendLocalEntry0880ForTest 与 lanSyncSendLocalEntry0880ForTestHook（8 项：精确命中、Windows 大小写变体回传真实名、精确命中优先于另一大小写共存项、关闭折叠拒绝错误大小写、缺失与前缀/后缀不误匹配、保留目录标记、Unicode 大小写变体、完整文件名段匹配），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.879",
        title: "局域网主动发送重名避让支持目标端大小写不敏感",
        body: [
            "自审问题：主动发送的重名避让 pickLanSendFilePath / pickLanSendFolderPrefix 始终按大小写敏感比较已有路径，而 Windows 对端文件系统大小写不敏感；向 Windows 发送 report.md 或 photos 文件夹时，若对端已有 Report.md / Photos/a.jpg，大小写差异会被判为不重名，直接覆盖同名文件或把文件混入既有目录，违背「同名默认保留发送副本、不静默覆盖」的设计",
            "实现：两个选择函数新增可选 caseInsensitive 参数（默认 false 保持旧行为与现有调用兼容），开启后把已有路径与候选路径统一小写比较（含同名文件与目录前缀占位、副本序号递增）；lanSendLocalPath 发送前通过既有 /api/lan-sync/ping 返回的 roots[].windows 判断目标根是否落盘在 Windows，仅对 Windows 目标开启大小写不敏感避让，Linux/Android 大小写敏感根保持原有精确匹配；ping 失败不阻断发送，退回大小写敏感判断",
            "测试与范围：新增 lanSyncSendCaseFold0879ForTest 与 lanSyncSendCaseFold0879ForTestHook（8 项：默认保持大小写敏感、文件大小写变体重名检测、同名仍生成副本、文件夹前缀大小写变体检测、文件占位检测、副本序号递增跳过大小写变体、保留父目录与多扩展名/点开头名称、不误伤相似前缀不同名），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.878",
        title: "局域网同步协议路径穿越校验按段判断",
        body: [
            "自审问题：局域网同步服务端多个接口（blocks、stat、read-bin、read、write-bin、metadata、write、upload-status、delete）、设备隧道执行器以及加密目录索引归一化都直接用 rel.includes(\\\"..\\\") 判断路径穿越，任何文件名含连续两个点的合法文件（如 report..md、notes..、a/version..1/file..txt）会被 400/协议错误拒绝或被加密索引丢弃，导致同步失败或文件不可见；同时单独的 . 路径段未被拦截",
            "实现：新增并导出 lanSyncRelHasTraversal(rel)，先把反斜杠规范为 / 再按段判断是否等于 . 或 ..；上述 12 处校验全部改为调用该函数，真实路径越界仍由既有 lanSyncGuardNative* 根路径守卫负责，合法连续点号文件名与点开头名称恢复正常通行",
            "测试与范围：新增 lanSyncRelTraversal0878ForTest 与 lanSyncRelTraversal0878ForTestHook（8 项：拒绝单独与嵌套 ..、拒绝 . 路径段、拒绝反斜杠穿越、允许合法双点/三点文件名、允许点开头名称与隐藏目录、允许普通与含空格路径、空路径与字面 %2e%2e 不视为穿越、URL 形式与相对形式判断一致），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.877",
        title: "局域网主动发送路径穿越检查按段判断",
        body: [
            "自审问题：主动发送 lanSendLocalPath 用 prefix.includes(\"..\") 和 targetRel.includes(\"..\") 判断路径穿越，任何文件名/目录名里出现连续两个点都会被当成非法——如 report..md、notes..、version..1/file..txt 会被跳过或直接报「远端目录不能包含 ..」；同时 . 路径段没有被拦截",
            "实现：新增并导出 lanSendRelHasTraversal(rel)，先规范反斜杠并去除首尾斜杠，再按 / 分段仅拒绝等于 . 或 .. 的路径段；lanSendLocalPath 的远端目录校验与目标路径校验改为调用该函数，保留合法连续点号文件名并拒绝 . / .. 穿越段",
            "测试与范围：新增 lanSendRelTraversal0877ForTest 与 lanSendRelTraversal0877ForTestHook（8 项：拒绝单独 . 与 ..、嵌套 .. 段、反斜杠 .. 段、. 段、允许 report..md/notes../a/.../b 等合法双点/三点文件名、允许点开头名称与隐藏目录、允许普通嵌套路径与空格、空路径与字面 %2e%2e 不视为穿越），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.876",
        title: "局域网主动发送单文件重名避让兼容目录占位",
        body: [
            "自审问题：主动发送使用 uniqueRemotePath 避让重名时只检查对端文件列表里是否存在完全同名文件；若对端同名位置其实是一个目录（如已有 docs/readme.txt 而单发一个名为 docs 的文件），文件列表里没有 docs 这个键，会直接以 docs 写入并撞上目录占位；候选副本名同样可能被已有目录占用而不继续递增序号",
            "实现：将 uniqueRemotePath 改为导出函数 pickLanSendFilePath(rel, existing, label, stamp)，判断目标是否被占用时同时检查完全同名文件与以「候选/」开头的目录内文件；重名时保持原有「原名 (发送副本 时间[序号]).原扩展名」命名，隐藏点文件、多扩展名与空标签回退规则不变；lanSendLocalPath 改为调用该函数",
            "测试与范围：新增 lanSyncSendFilePath0876ForTest 与 lanSyncSendFilePath0876ForTestHook（8 项：无冲突保持路径、同名文件生成单层后缀、同名目录占位避让、候选后缀目录占位递增序号、相似前缀不误判、.env.local 多扩展名拆分、.gitignore 保留完整名、嵌套路径/多扩展名/空标签与空路径回退），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.875",
        title: "局域网主动发送文件夹重名避让修正",
        body: [
            "自审问题：主动发送文件夹时若目标路径已有同名目录，原逻辑在循环里对已经加过「发送副本」的候选名再次调用 uniqueRemotePath，第二次撞名会生成「dir (发送副本 t) (发送副本 t)」这类嵌套后缀而非序号递增；且只检查以「前缀/」开头的文件，目标位置恰好是同名普通文件占位时不会避让，发送会落到冲突路径",
            "实现：新增 pickLanSendFolderPrefix(prefix, existing, label, stamp) 统一处理文件夹前缀避让：只要对端已有同名文件或该目录下有文件即改为「原名 (发送副本 时间)」并在重复时递增为「原名 (发送副本 时间-2)」；保留父目录、点目录全名与多扩展名拆分规则，并规范化反斜杠；lanSendLocalPath 改为调用该函数",
            "测试与范围：新增 lanSyncSendFolderPrefix0875ForTest 与 lanSyncSendFolderPrefix0875ForTestHook（8 项：无冲突保持原前缀、已有子文件生成单层后缀、同名普通文件占位避让、二次撞名使用序号而非嵌套、相似前缀不误判、嵌套远端目录保留父目录、隐藏点目录保留完整名称、多扩展名与反斜杠规范化），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.874",
        title: "局域网同步冲突合并缺失原文件恢复动作独立统计",
        body: [
            "自审问题：冲突合并对话框在「原文件缺失」状态下执行「用副本恢复原文件」时仍复用 take-copy 动作与「副本覆盖原文件」进度文案，失败提示也会误写为覆盖失败，文件夹状态窗口的进度明细无法区分覆盖已有原文件与恢复缺失原文件",
            "实现：ConflictResolutionAction 增加 restore-copy，ConflictResolutionProgress 增加 restored 计数并在 create/advance/format 中处理（旧进度对象缺少 restored 时按 0 兼容，仅 restored>0 时在文案追加「恢复原文件 N 个」）；对话框在 missing-original 下确认执行恢复时以 restore-copy 回调 onResolved，失败提示按是否缺失原文件分别显示「用冲突副本恢复原文件失败」或「用冲突副本覆盖原文件失败」",
            "测试与范围：新增 lanSyncConflictRestoreProgress0874ForTest 与 lanSyncConflictRestoreProgress0874ForTestHook（8 项：初始 restored 为 0、restore-copy 只增加 restored、旧状态不可变、连续恢复累加、达到文件副本上限停止、仅恢复次数大于 0 才展示恢复文案、take-copy 不影响 restored、旧进度缺少 restored 字段按 0 兼容），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.873",
        title: "局域网同步冲突合并文本白名单补充常见纯文本类型",
        body: [
            "自审问题：冲突合并文本白名单遗漏了若干常见纯文本类型——Jupyter Notebook（.ipynb 实为 JSON 文本）、JSON Lines（.jsonl/.ndjson）、Terraform/HCL/Nix、Astro/Prisma、Makefile 片段与 configure 模板、.NET/Xcode 工程与属性文件、go.mod/go.sum/Cabal/NuGet 清单，以及 .envrc/.gitconfig/.flake8/.pylintrc/.coveragerc 等工具点文件；这些文件发生冲突时被误判为非文本只能整文件覆盖，无法逐块合并",
            "实现：sync-conflict-merge.ts 扩展 MERGE_TEXT_EXT_RE、MERGE_TEXT_BASENAME_RE 与 MERGE_TEXT_DOTFILE_RE；原有按扩展名直接判断和 Syncthing 副本还原原文件名判断自动覆盖新增类型（含隐藏点文件的 .sync-conflict- 前缀副本）；二进制与未知扩展名仍拒绝逐块合并",
            "测试与范围：新增 lanSyncConflictTextPath0873ForTest 与 lanSyncConflictTextPath0873ForTestHook（8 项：Notebook/JSONL/GeoJSON、基础设施与组件文件、Make/configure 片段、工程与苹果工程文件、包清单与 go.mod、工具点文件、新增类型的 Syncthing 副本、二进制/未知路径仍拒绝），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.872",
        title: "局域网同步冲突副本计数改用严格命名解析",
        body: [
            "自审问题：文件夹摘要与同步报告里的冲突副本计数原先只按路径片段是否包含「（冲突副本 」或 .sync-conflict- 文本判断，普通文件如 draft.sync-conflict-notes.md、Makefile.sync-conflict-latest 会被永久计入冲突副本；空时间中文名（a（冲突副本 ）.md）也被统计，而发现逻辑并不会列出它们，导致摘要计数与「处理冲突副本」列表不一致且无法清掉",
            "实现：lanSyncCountConflictCopyEntries 改为调用 parseLanSyncConflictCopySegment 严格解析每个路径片段，只统计符合中文时间命名或 .sync-conflict-YYYYMMDD-HHMMSS-设备 命名的文件/目录副本，目录副本下的多个文件仍只计一项，行为与 lanSyncFindConflictCopyPairs 保持一致",
            "测试与范围：新增 lanSyncConflictCopyCount0872ForTest 与 lanSyncConflictCopyCount0872ForTestHook（8 项：中文文件与目录副本计数、目录副本嵌套文件去重、点文件前缀与夹心式命名计数、普通文件名含 .sync-conflict- 不计、畸形时间戳过滤、空时间中文名过滤、混合输入与发现结果一致、空/无效输入返回 0），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.871",
        title: "局域网同步冲突副本识别兼容隐藏点文件命名",
        body: [
            "自审问题：对隐藏点文件（如 .gitignore、.env.local 等最后一个点号位于开头的文件），参考同步工具会生成 .sync-conflict-时间-设备.ext 或 .env.sync-conflict-时间-设备.local 这类前缀/夹心命名；原有冲突副本发现要求 .sync-conflict- 前存在非空文件名，导致 .gitignore 的副本完全发现不了，.env.local 副本虽能发现但冲突合并文本判断只看副本扩展名 .local 而误判为非文本只能整文件覆盖",
            "实现：parseLanSyncConflictCopySegment 与 lanSyncIsConflictCopyForOrigin 兼容点文件前缀式 .sync-conflict- 命名；sync-conflict-merge.ts 的 looksLikeConflictCopyBasename 识别点文件前缀式副本，isConflictMergeTextPath 对 .sync-conflict- 夹心/前缀副本先还原原文件名再按文本白名单判断（.gitignore、.env.local 等均可逐块合并，.png/.bin 等仍拒绝）",
            "测试与范围：新增 lanSyncConflictSyncthingDotfile0871ForTest 与 lanSyncConflictSyncthingDotfile0871ForTestHook（8 项：发现 .gitignore 前缀式副本、发现 .env.local 夹心式副本、发现中文 .env.local 副本、文本路径还原点文件、普通文本与二进制副本区分、箭头记录解析点文件副本、判断候选是否为指定点文件副本、既有发现行为保持），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.870",
        title: "局域网同步冲突合并冲突副本缺失时可标记已处理",
        body: [
            "自审问题：冲突报告里的冲突副本若已被删除或移动，原文件仍可读取时对话框只显示「读取失败」且没有操作入口，陈旧条目无法在本次会话中标记处理",
            "实现：sync-conflict-merge.ts 新增 classifyConflictPairReadFailure 统一分类双方读取结果为 ok/missing-original/missing-copy/error，仅当另一侧可读且缺失错误明确时判定对应一侧缺失；对话框改用该分类，冲突副本缺失时列表显示「副本缺失」（missing-copy），详情说明副本已不存在且原文件未改动，提供经确认的「标记为已处理」（不做文件读写，按保留原文件计入进度并通知 onResolved/onAllResolved），不显示无法执行的覆盖动作",
            "测试与范围：新增 lanSyncConflictReadOutcome0870ForTest 与 lanSyncConflictReadOutcome0870ForTestHook（8 项：双方可读、原文件 ENOENT 缺失、副本 ENOENT 缺失、双方均缺失、原文件缺失但副本其他错误、副本权限错误、原文件权限错误但副本缺失、中文与仅 code=ENOENT 缺失错误分类），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.869",
        title: "局域网同步冲突合并按多数行尾判断换行风格",
        body: [
            "自审问题：detectConflictMergeEol 以固定优先级 CRLF > 孤立 CR > LF 判断换行符，LF 文件中只要出现一个孤立 CR（例如 Markdown 硬换行、字符串字面量），合并保存时就会把整份文件的换行符误判成 CR-only 并全部改写",
            "实现：新增 countConflictMergeEols 统计 CRLF、孤立 CR 与 LF 数量，detectConflictMergeEol 按多数行尾判断（并列优先级 CRLF > LF > CR），保留本地优先、无换行回退副本与空输入默认 LF 的既有行为；CR-only 与混合 CRLF 场景仍按原结果恢复",
            "测试与范围：新增 lanSyncConflictEolMajority0869ForTest 与 lanSyncConflictEolMajority0869ForTestHook（8 项：LF 含单个孤立 CR 保持 LF、CR 含单个 LF 保持 CR、CRLF 为主含孤立 CR/LF、CR 与 LF 平票选 LF、副本回退平票选 LF、纯 CR 仍识别、CRLF 与 LF 平票选 CRLF、BOM 与空文件默认行为不变），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.868",
        title: "局域网同步冲突合并原文件缺失时提供副本恢复",
        body: [
            "自审问题：冲突副本对应的原文件被移动或删除后，冲突合并对话框只显示「读取失败」且不提供操作；用户无法把仅剩的冲突副本恢复到原路径，容易手动复制时遗漏或误删唯一副本",
            "实现：sync-conflict-merge.ts 新增 isConflictMissingFileError 识别 ENOENT / no such file / 文件不存在等缺失错误；对话框读取两侧改用 Promise.allSettled 区分哪一侧失败，仅当原文件缺失且副本可读时将状态标为 missing-original（列表状态「原文件缺失」），详情显示缺失说明并提供「用副本恢复原文件」（写回原路径后删除副本，确认与成功提示改用恢复文案）；该状态下「保留原文件并删除副本」按钮保留但禁用并提示会丢失唯一副本，一般读取失败仍保持原有错误展示",
            "测试与范围：新增 lanSyncConflictMissingOriginal0868ForTest 与 lanSyncConflictMissingOriginal0868ForTestHook（8 项：ENOENT 错误对象、仅 code=ENOENT、no such file 文本、中文缺失提示、拒绝权限错误、拒绝目录与其他文件系统错误、拒绝普通 Not Found/失败文案、拒绝空值与非字符串），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.867",
        title: "局域网同步冲突合并补充锁文件、模板与构建文件文本识别",
        body: [
            "自审问题：冲突合并文本白名单仍漏掉常见工程文本——yarn.lock/Cargo.lock/Gemfile.lock 等锁文件、hbs/ejs/pug/twig/jinja/mustache/cshtml 等模板文件、Dockerfile.dev/Containerfile.prod/Makefile.am 等带后缀构建文件，以及 .eslintignore/.prettierignore/.browserslistrc/.stylelintrc.json 等忽略与 rc 配置，会被误判为非文本只能整文件覆盖",
            "实现：isConflictMergeTextPath 的扩展名白名单补充 mdx/lock/hbs/handlebars/ejs/pug/jade/haml/slim/twig/liquid/mustache/erb/jinja/jinja2/j2/njk/cshtml/razor/tpl/tmpl；无扩展名文件名规则允许带后缀（如 Dockerfile.dev、Makefile.am，同时保留 nginx.conf 精确匹配并去除重复 brewfile）；点文件规则补充 .eslintignore/.prettierignore/.npmignore/.yarnignore/.browserslistrc/.stylelintrc*/.gitkeep",
            "测试与范围：新增 lanSyncConflictTextPathExtra0867ForTest 与 lanSyncConflictTextPathExtra0867ForTestHook（8 项：锁文件、常见模板、更多模板扩展名、带后缀构建文件、更多忽略与 rc 点文件、既有文本路径保持、仍拒绝二进制扩展名、仍拒绝空名称与未知名称），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.866",
        title: "局域网同步冲突副本记录解析兼容路径内含箭头",
        body: [
            "自审问题：parseConflictCopyEntry 用正则取第一个箭头分隔原路径与副本路径，带「→」或「->」的原文件名会让记录被切错，导致冲突合并对话框匹配不到原文件/副本，失败项清理也取错原路径（report.conflictCopies 按 copy.indexOf(\" → \") 截取）",
            "实现：parseConflictCopyEntry 枚举记录中的全部箭头候选分隔点，对每个候选规范化引号与反斜杠后评分：左右路径满足冲突副本命名关系（中文「（冲突副本 …）」或 .sync-conflict- 前缀且同目录）加 100，同目录加 20，取最高分候选，平分时保留最靠前分隔点（保持普通 a → b → c 的旧行为）；新增 cleanConflictRel 与 looksLikeConflictCopyBasename 辅助函数；lan-sync.ts 失败项清理改用 parseConflictCopyEntry 提取原路径，不再依赖第一个 \" → \" 位置",
            "测试与范围：新增 lanSyncConflictEntryArrow0866ForTest 与 lanSyncConflictEntryArrow0866ForTestHook（8 项：普通中文箭头、ASCII 箭头、原文件名含中文箭头、副本名含 Syncthing 箭头、目录冲突名含箭头、反斜杠与引号规范化、无冲突命名关系时回退首个分隔点、空值/缺少一侧返回 null），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.865",
        title: "局域网同步冲突合并拒绝非 UTF-8 文本避免转码损坏",
        body: [
            "自审问题：桌面端 readTextFile 走 decodeAuto 会把非 UTF-8 文本（如 GBK）暂按 GBK 解码后交给冲突合并模型，保存时 writeFile 固定按 UTF-8 写入，导致原文件编码被静默转成 UTF-8；移动端同步引擎的 UTF-8 解码则会把非法字节替换为 U+FFFD 后写回，造成内容损坏",
            "实现：utils/sync-conflict-merge.ts 新增 isConflictMergeUtf8Compatible(bytes)，用 TextDecoder(\"utf-8\", {fatal:true}) 按原始字节严格校验，无字节信息/空字节视为兼容；冲突合并对话框 readSideWithBom 同时返回文本与原始字节 UTF-8 兼容性，本地或副本任一侧非 UTF-8 时改判为非文本（kind=binary、status=unsupported）并清空文本/模型，详情提示「不是 UTF-8 编码，逐块合并保存会改写文件编码，已停用」，复用「保留原文件并删除副本 / 用副本覆盖原文件」二进制动作，不提供逐块合并保存",
            "测试与范围：新增 lanSyncConflictUtf8Gate0865ForTest 与 lanSyncConflictUtf8Gate0865ForTestHook（8 项：null/空字节兼容、ASCII 与 UTF-8 中文及 Emoji 兼容、UTF-8 BOM 兼容、GBK 中文不兼容、截断 UTF-8 不兼容、非法字节/过长编码不兼容、四字节 Emoji UTF-8 兼容、ArrayBuffer 输入支持），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.864",
        title: "局域网同步冲突合并读取时补回被剥离的 UTF-8 BOM",
        body: [
            "自审问题：0.6.860 的 BOM 保留依赖读到的文本字符串带行首 \\uFEFF，但桌面端 readTextFile/nativeReadTextFile 走 decodeAuto 严格 UTF-8 解码时会按默认行为剥离 BOM，导致桌面端文件冲突合并模型 bom 恒为 false，保存后仍会丢失原文件 UTF-8 BOM",
            "实现：utils/sync-conflict-merge.ts 新增 withConflictUtf8Bom(bytes, text)，原始字节以 EF BB BF 开头且文本前端尚无 BOM 时补回单个 BOM，已有 BOM 不重复添加，null/空/短前缀/非 UTF-8 BOM 字节不改变文本；冲突合并对话框新增 readSideWithBom，在读取文本同时读取原始字节（桌面走 readBinaryFile，同步引擎走可选 io.readBytes 且失败降级为 null），把补回 BOM 后的文本交给 buildConflictMergeModel，使桌面端/移动端冲突合并与 0.6.860 模型 BOM 恢复链路一致",
            "测试与范围：新增 lanSyncConflictReadBom0864ForTest 与 lanSyncConflictReadBom0864ForTestHook（8 项：字节带 BOM 时补回、已有 BOM 不重复、无 BOM 保持不变、null/空字节不改变、BOM 前缀不足 3 字节忽略、ArrayBuffer 形式支持、仅 BOM 字节与空文本保留 BOM、UTF-16 BOM 与其他非 UTF-8 BOM 忽略），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.863",
        title: "局域网同步冲突文本合并保留 CR 换行符风格",
        body: [
            "自审问题：冲突合并的换行符风格只区分 CRLF 与 LF，经典 Mac 使用 CR-only 的文本在读写时被归一化为 LF 且模型 eol 记为 LF，保存后会把整文件行尾静默改成 LF",
            "实现：ConflictMergeEol 扩展为 \\r\\n / \\n / \\r；detectConflictMergeEol 按 CRLF 优先、其次单独 CR、最后 LF 的顺序识别（本地原文件优先，本地无换行时参考冲突副本）；归一化仍把 CRLF/CR/LF 统一成 LF 参与比较，mergeConflictModel 按模型 eol 恢复 CR-only 拼回结果并保留末尾换行/无末尾换行状态，截断模型保留 eol，旧/手工模型默认 LF",
            "测试与范围：新增 lanSyncConflictCrEol0863ForTest 与 lanSyncConflictCrEol0863ForTestHook（8 项：识别本地 CR-only 且行文本无 CR、本地 CR 优先于远端 LF、本地 LF 优先于远端 CR、本地无换行时回退远端 CR、混合输入中 CRLF 仍优先且输出无裸 LF、选择副本/本地保留 CR、无末尾换行的 CR 保持、截断模型保留 CR 且手工模型默认 LF），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.862",
        title: "局域网同步冲突合并按内容识别含 NUL 字节的伪文本",
        body: [
            "自审问题：冲突合并文本判定只看扩展名/文件名，若 .log、.txt 等白名单文件实际含 NUL 字节（二进制数据），对话框仍会按文本逐行比较并允许保存，写回 UTF-8 文本会静默破坏原文件字节",
            "实现：utils/sync-conflict-merge.ts 新增 isConflictMergeBinaryContent（检测 \\u0000）；sync-conflict-merge-dialog.ts 读取本地与副本文本后，只要任一侧含 NUL 字节即把该条目改判为非文本（kind=binary、status=unsupported），清空已读文本与合并模型，详情显示「包含二进制数据（NUL 字节）」提示，并复用现有「保留原文件并删除副本 / 用副本覆盖原文件」二进制动作，不提供逐块合并保存",
            "测试与范围：新增 lanSyncConflictBinaryContent0862ForTest 与 lanSyncConflictBinaryContent0862ForTestHook（8 项：普通文本非二进制、NUL 在中间/开头/结尾均判二进制、空文本与空值非二进制、带 BOM 与多行制表符文本非二进制、中文与 Emoji 文本非二进制、其他控制字符与替换字符不误触发而含 NUL 的 .log 判二进制），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.861",
        title: "局域网同步冲突合并识别无扩展名与常见文本文件",
        body: [
            "自审问题：冲突合并文本判定只按扩展名白名单匹配，Makefile、Dockerfile、LICENSE、README、.env、.gitignore 等无扩展名或点文件，以及 .vue/.svelte/.kt/.swift/.dart/.rb/.php 等常见源码与 .properties/.cfg/.gradle/.proto/.patch 等配置文本都会被误判为「非文本」，只能整文件覆盖或保留本地，无法逐块合并",
            "实现：isConflictMergeTextPath 改用「扩展名 + 无扩展名常见文件名 + 常见点文件」三类匹配并统一按路径基名判断（保留查询串/锚点剥离与反斜杠兼容）；扩展名白名单补充 vue/svelte/kt/kts/swift/dart/scala/rb/php/lua/pl/r/ex/exs/erl/hs/zig/nim/bash/zsh/fish/cmd/cfg/properties/env/gradle/cmake/proto/graphql/gql/diff/patch/rst/adoc/tex/srt/vtt 等；无扩展名文件名覆盖 Makefile/GNUmakefile/Dockerfile/Containerfile/Jenkinsfile/Vagrantfile/Procfile/Gemfile/Rakefile/Brewfile/Justfile/Taskfile/Caddyfile/nginx.conf/CODEOWNERS/LICENSE/LICENCE/README/CHANGELOG/CONTRIBUTING/AUTHORS/NOTICE/COPYING/TODO/VERSION；点文件覆盖 .env/.env.*/.gitignore/.gitattributes/.gitmodules/.editorconfig/.npmrc/.yarnrc/.nvmrc/.prettierrc*/.eslintrc*/.babelrc/.dockerignore/.htaccess",
            "测试与范围：新增 lanSyncConflictTextPath0861ForTest 与 lanSyncConflictTextPath0861ForTestHook（8 项：保留原有扩展名、识别点文件与 .env 变体、识别无扩展名构建与文档文件、保留查询串/锚点与反斜杠路径兼容、识别补充源码扩展名、识别补充配置与补丁扩展名、拒绝二进制扩展名、拒绝未知扩展名与空名称），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.860",
        title: "局域网同步冲突文本合并保留 UTF-8 BOM",
        body: [
            "自审问题：冲突文本合并按行归一化时会把行首的 UTF-8 BOM（\\uFEFF）当作普通字符处理，选择冲突副本覆盖首处差异时 BOM 会被静默丢弃，而本地带 BOM、副本不带 BOM 的冲突也可能产生看似相同却字节不一致的结果",
            "实现：ConflictMergeModel 新增 bom（boolean）；buildConflictMergeModel 在归一化时剥离行首 BOM，并按本地原文件优先记录 BOM 状态（本地为空文本时回退参考冲突副本），截断模型同样保留 bom；mergeConflictModel 按模型 bom 在合并结果最前端恢复单个 BOM，缺省或旧/手工模型不添加 BOM，避免重复写入",
            "测试与范围：新增 lanSyncConflictBom0860ForTest 与 lanSyncConflictBom0860ForTestHook（8 项：模型剥离 BOM 并记录标记、默认不启用 BOM、本地无 BOM 时不被副本 BOM 影响、本地空文本回退副本 BOM、选择副本仍保留 BOM、选择本地保留 BOM 与 CRLF、无 BOM 模型选择副本不添加 BOM、截断模型保留 BOM 且手工模型默认不加 BOM），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.859",
        title: "局域网同步冲突文本合并保留换行符风格",
        body: [
            "自审问题：冲突合并模型为逐行比较把 CRLF/LF 统一规范成 LF，mergeConflictModel 直接以 LF 拼回结果；在 Windows 上合并保存原本使用 CRLF 的文本冲突副本后，整个文件换行符会被静默改成 LF，造成无意义的整文件差异",
            "实现：ConflictMergeModel 新增 eol（CRLF/LF），buildConflictMergeModel 通过 detectConflictMergeEol 识别原文件换行符风格（优先本地原文件，本地无换行时参考冲突副本，均无换行默认 LF），截断模型也保留 eol；mergeConflictModel 按模型 eol 拼回合并结果，未携带 eol 的旧/手工模型仍默认 LF；比较 Hunk 内行文本保持去 CR 的规范化内容，保存结果完整恢复原换行符并保留末尾换行/无末尾换行",
            "测试与范围：新增 lanSyncConflictEol0859ForTest 与 lanSyncConflictEol0859ForTestHook（8 项：本地 CRLF 识别且行文本无 CR、本地 CRLF 优先于远端 LF、本地无换行时回退远端 CRLF、默认 LF、本地/副本选择均保留 CRLF、混合换行输入输出无裸 LF、LF 与无末尾换行保持、截断模型保留 eol 且手工模型默认 LF），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.858",
        title: "局域网同步冲突合并选择统计与差异块标记",
        body: [
            "自审问题：0.6.854-0.6.857 的冲突合并对话框只在顶部显示「共 N 处差异 · 本地 X 行 · 副本 Y 行」，不显示当前有多少差异块选了本地、多少选了副本；差异块本身也没有序号与当前选择标记，差异块较多时确认合并结果前难以核对每块的选择",
            "实现：sync-conflict-merge 新增 ConflictMergeChoiceStats、conflictMergeChoiceStats 与 formatConflictMergeChoiceStats（仅将精确的 remote 选择计为选副本，缺省、非法值与非 change 块选择均忽略并按本地处理）；冲突合并对话框顶部统计改为「共 N 处差异（已选本地 L 处 · 已选副本 R 处） · 本地 X 行 · 副本 Y 行」，每次点击选择块或「全部选本地/全部选副本」后即时更新；每个差异块上方新增「第 i/N 处差异 · 当前选择：本地版本/冲突副本」标记行与对应样式",
            "测试与范围：新增 lanSyncConflictChoiceStats0858ForTest 与 lanSyncConflictChoiceStats0858ForTestHook（8 项：默认全本地统计、混合选择统计、缺省/非法/空选择按本地处理、仅 same 块不计数、全本地摘要格式化、混合选择摘要格式化、空模型空选择兜底、same 块上的 remote 选择忽略），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.857",
        title: "局域网同步冲突合并列表导航与快捷键",
        body: [
            "自审问题：0.6.856 的冲突合并对话框新增筛选与搜索后，左侧列表仍只能逐项点击切换，没有上一个/下一个按钮或键盘导航，冲突副本较多时逐条查看与切换效率低；合并保存也没有 Ctrl/Cmd+S 快捷键",
            "实现：sync-conflict-merge 新增 findVisibleConflictIndices 与 findConflictNeighborIndex（按当前筛选与关键词计算可见项索引，在上/下一个之间循环跳转，当前项被筛选隐藏时下一个落到首个可见项、上一个落到末个可见项，单可见项保持自身、无可见项返回 -1）；冲突合并对话框工具栏新增「上一个」「下一个」按钮（可见项少于 2 个时禁用）及标题提示快捷键，支持 Alt+↑/Alt+↓ 在可见项间循环切换、Ctrl/Cmd+S 在非输入控件聚焦且保存按钮可用时触发保存合并结果",
            "测试与范围：新增 lanSyncConflictNav0857ForTest 与 lanSyncConflictNav0857ForTestHook（8 项：全部可见项顺序、待处理/已处理筛选、类型与关键词筛选、基本前后跳转、首尾循环、跳过被筛选隐藏项、从隐藏当前项落到首/末可见项、单可见项/空列表/空值兜底），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.856",
        title: "局域网同步冲突合并筛选与分类计数",
        body: [
            "自审问题：0.6.854/0.6.855 的冲突合并对话框左侧列表始终按原始顺序列出全部冲突副本，历史副本较多时文本、非文本、目录副本与已处理项混在一起，既看不到各类数量，也无法按状态或文件名快速定位待处理项",
            "实现：sync-conflict-merge 新增 ConflictListItemKind/ConflictListFilter/ConflictListCounts 类型与 conflictMergeListCounts、formatConflictListCounts、conflictListMatchesFilter（支持全部/待处理/可合并文本/非文本/目录副本/已处理六种筛选，以及按原文件/副本路径大小写不敏感、多关键词 AND 搜索）；冲突合并对话框为每个条目记录 text/binary/directory 类型，左侧新增筛选下拉（选项实时附带各类计数）、路径搜索框与「共 N 个 · 待处理 N 个 · 已处理 N 个 / 当前显示 N 个」计数行，筛选或搜索隐藏当前选中项时自动切到首个可见项，处理完成后优先跳到当前筛选下下一个待处理项；列表状态文案「已合并」统一为「已处理」，补齐筛选/搜索/空列表样式与移动端侧栏高度",
            "测试与范围：新增 lanSyncConflictList0856ForTest 与 lanSyncConflictList0856ForTestHook（8 项：混合条目分类计数、全部/待处理/已处理筛选、按类型筛选、关键词大小写不敏感匹配原文件或副本路径、多关键词 AND、筛选与关键词组合、空关键词与非法输入兜底、计数格式化与空列表），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.855",
        title: "局域网同步冲突处理进度与文件夹状态联动",
        body: [
            "自审问题：0.6.853/0.6.854 的「处理冲突副本…」会话处理完副本后只在控制台记录，文件夹状态窗口仍显示上次同步快照的冲突副本数，用户无法判断本次扫描发现了多少、本次已处理多少、还剩多少；冲突合并对话框的文本保存若删除副本失败却仍标记为已合并并回调，导致无法重试删除，文本与非文本结果状态不一致",
            "实现：sync-conflict-merge 新增 ConflictResolutionProgress、createConflictResolutionProgress、advanceConflictResolutionProgress、formatConflictResolutionProgress 与 conflictCopyStatusText（目录副本不可自动处理始终计入剩余，文件副本达到上限后不再累计动作）；冲突合并对话框 onResolved 增加 action（merged/keep-local/take-copy）参数，文本合并写入后删副本失败改为保持未解决并提示可重试，resolved 文案统一为「已处理并清理副本」；文件夹状态窗口按任务记录本次扫描与处理进度，本机文件卡片冲突副本行显示实时剩余、快照计数、扫描发现与已处理数量并用 tooltip 列出合并文本/保留原文件/覆盖原文件/目录副本明细，状态数据集新增 conflictCopies/conflictCopiesLive/conflictCopiesScanTotal/conflictResolvedThisSession/conflictResolutionProgress，全部可自动处理项完成时提示仍有目录副本需手动处理",
            "测试与范围：新增 lanSyncConflictProgress0855ForTest 与 lanSyncConflictProgress0855ForTestHook（8 项：文件/目录副本计数、合并/保留/覆盖动作累计、文件副本上限保护、进度与状态行格式化、无进度/空输入与非法计数），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.854",
        title: "局域网同步非文本冲突副本处理与二进制合并IO",
        body: [
            "自审问题：0.6.852/0.6.853 的冲突副本逐块合并只支持文本文件，非文本文件、超过 4000 行的文本与目录副本在对话框中仅提示「不支持」且没有处理动作，用户仍需手动定位副本；冲突合并 IO 也只有文本字符串读写，无法把二进制副本写回原文件",
            "实现：LanSyncConflictMergeIo 新增可选 readBytes/writeBytes，createLanSyncConflictMergeIoWithFs 统一以字节实现 read/write，writeBytes 优先走后端 writeBytes 并回退到 base64 write，readBytes 从 read 结果按 base64 解码；冲突合并对话框新增 directoryEntries 选项与 isDirectory/binaryBusy 状态，目录副本仅显示手动处理说明不提供目录递归删除，非文本文件与超长文本提供「保留原文件并删除副本」「用副本覆盖原文件」两个经二次确认的动作（覆盖时按字节写入原文件后删除副本，缺字节能力时只提示），删除失败或覆盖后删副本失败均保持未解决并显示明确错误；文件夹状态窗口扫描后传入 directoryEntries 并更新提示文案",
            "测试与范围：新增 lanSyncConflictBinaryIo0854ForTest 与 lanSyncConflictBinaryIo0854ForTestHook（3 项：字节读写/删除往返、无 writeBytes 时 base64 回退读写、文本经字节助手往返与缺失文件 ENOENT 传播），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，界面文案不出现第三方品牌，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.853",
        title: "局域网同步历史冲突副本扫描与处理入口",
        body: [
            "参考 Syncthing Android 冲突副本发现与既有「原路径 → 冲突副本路径」合并流程：0.6.852 只在单轮同步报告/文件夹状态快照中显示历史冲突副本数量，文件夹状态窗口没有直接扫描本机同步目录并打开冲突合并的入口；用户若重启或换轮次后仍遗留副本，只能手动定位文件",
            "实现：新增 lanSyncFindConflictCopyPairs 从本机扫描路径还原中文「（冲突副本 …）」与 .sync-conflict-YYYYMMDD-HHMMSS-设备 命名的文件/目录冲突副本（同目录副本下多个文件合并为一项目录副本、嵌套副本不重复、内部目录与默认/自定义版本归档目录跳过、按副本路径排序去重）；新增 lanSyncFormatConflictCopyEntries 与 discoverLanSyncConflictCopiesWithFs / discoverLanSyncConflictCopies（经 pickSyncFs 适配桌面原生、Android 内核与共享存储后端，扫描失败返回可展示错误）；文件夹状态窗口新增「处理冲突副本…」按钮，扫描当前任务本机目录并复用 openSyncConflictMergeDialog 与相对路径 io，提示可合并文本/目录/非文本数量，扫描期间按钮禁用、窗口关闭后不再弹窗",
            "测试与范围：新增 lanSyncConflictCopyDiscovery0853ForTest 与 lanSyncConflictCopyDiscovery0853ForTestHook（8 项：中文文件/目录副本、.sync-conflict 多扩展名与无扩展名、内部/版本目录跳过、自定义 versionDir 跳过、目录副本去重排序、条目格式化、假后端扫描装配、扫描错误传播），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.852",
        title: "局域网同步冲突副本统计与逐块合并入口",
        body: [
            "参考 Syncthing Android 0dc36a34 的文件夹状态冲突副本发现/缓存思路与既有冲突副本命名规则：此前局域网同步只在单轮报告/历史中显示新生成的冲突副本，文件夹状态快照没有历史冲突副本计数，且局域网同步面板没有入口把「原路径 → 冲突副本路径」逐块合并；用户只能手动打开两个文件处理",
            "实现：新增 lanSyncCountConflictCopyEntries 统计本机扫描中的中文「（冲突副本 …）」与 .sync-conflict- 副本（目录副本按 1 项计），并入 LanSyncSummaryStats.conflictCopies、formatLanSyncReport、文件夹状态快照（brief/详情卡片/报告行/汇总 withConflictCopies 与诊断 capStats）；新增「解决冲突…」入口（collectLanSyncConflictMergeEntries 去重过滤 + resolveLanSyncConflictMergeAction 控制可见/禁用状态），复用 openSyncConflictMergeDialog 并新增 io 相对路径读写适配，按任务通过 pickSyncFs 覆盖桌面原生、Android 内核与共享存储后端（writeBytes 优先、无 writeBytes 回退 base64，缺 remove 给出明确错误），合并成功后从报告列表/统计与按钮状态同步剔除",
            "测试与范围：新增 lanSyncConflictCopiesMerge0852ForTest 与 lanSyncConflictCopiesMerge0852ForTestHook（8 项：副本计数（含目录副本合并计数）、摘要与报告统计、冲突条目去重过滤、按钮状态、文件夹状态持久化与展示、IO 字节读写删除、无 writeBytes 回退、缺 remove/缺本端目录报错），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.851",
        title: "安卓非ext文件系统自动启用mtime容差",
        body: [
            "参考 Syncthing Android / FolderConfiguration.ModTimeWindow：Android 上未显式配置 mtime 容差时，仅 ext2/3/4 文件系统保持 0，共享存储、外部存储及无法判定的文件系统自动取 2 秒；此前插件仅按任务 modTimeWindowSec 显式值计算，Android 共享目录（shared://、/storage/emulated/0、/external 等）默认 0，容易因 FUSE/外部存储时间戳截断误判文件变更",
            "实现：新增 isLanSyncAndroidHost（process.platform、移动端形态 + Android UA 兜底）与 resolveLanModTimeWindowMs（显式 ≥1 秒强制生效；否则桌面为 0，Android 仅 /data 内部 ext 路径为 0，其余及无法判定统一 2 秒）；抽出 lanSyncMtimeDiffers 供同步引擎复用；任务运行处改由 resolveLanModTimeWindowMs 生成 modTimeWindowMs；任务编辑框提示补充 Android 自动 2 秒说明",
            "测试与范围：新增 lanSyncAndroidModTimeWindow0851ForTest 与 lanSyncAndroidModTimeWindow0851ForTestHook（8 项：桌面显式/自动、Android /data 零容差、共享/外部路径 2 秒、未知路径回退 2 秒、显式值覆盖、mtime 窗口边界、当前宿主平台判定、env 平台/UA 判定），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.850",
        title: "设备隧道支持仅更新元数据快捷推送",
        body: [
            "参考 Syncthing 的元数据快捷更新思路：此前设备隧道（agent 共享根）不支持元数据更新 op，lanApplyMetadata 遇到本机服务端 agent 任务直接返回 null，/api/lan-sync/metadata 也没有 tryAgentRoute 分支，导致仅修改权限/属主/扩展属性/时间戳时只能回退完整推送整份文件",
            "实现：新增 parseLanSyncAgentMetadataArgs 严格校验 mtime/权限位/属主/扩展属性参数；executeAgentOp 新增 metadata op，kernelSyncFs 与 sharedSyncFs 在 32MB 体积上限内按原字节重写同一文件应用 mtime（移动端不支持 POSIX 权限/属主/xattr，超过上限回退完整推送）；HTTP /api/lan-sync/metadata 在本机与 agent 根统一转发并推进根版本号，lanApplyMetadata 对 agent 任务走 forwardToAgent 并保留旧对端异常时回退完整推送",
            "测试与范围：新增 lanSyncAgentMetadata0850ForTest 与 lanSyncAgentMetadata0850ForTestHook（9 项：参数校验、内核后端仅改 mtime 且内容体积不变、路径穿越拒绝、配置与测试文件清理），并在独立测试库桌面端与 Android 模拟器 syfe-api37 实测；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.849",
        title: "局域网界面文案去除第三方品牌",
        body: [
            "自审界面文案合规缺口：局域网同步设置页、任务/连接方式/文件夹状态/文件索引/待处理/失败项/忽略规则/事件日志/待确认/最近变更/临时收发等对话框与侧栏提示中，仍有大量 title、placeholder、aria-label 和说明文字直接引用第三方同步或互传品牌名称，不符合界面文案不得出现第三方品牌的要求",
            "实现：对现有 src/components、src/dock、src/index.ts 设置页与 lan-sync-diagnostics/discovery/file-index/folder-status/runtime/temp/links 等显示与诊断文案统一改为「参考安卓端」「参考字段」「互传协议」等通用表述；保留协议端点路径、证书 CN 与内部字段名不变，避免影响对端兼容；同步冲突副本提示去掉品牌前缀",
            "测试与范围：新增 src/utils/lan-ui-copy-brand.ts 与 lanUiCopyBrandGuard0849ForTestHook（4 项：识别品牌词、忽略协议端点与内部标识、去重、清理样本）及桌面/Android 对话框与设置页 DOM 文案扫描（可见文本、title、placeholder、aria-label 无第三方品牌）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy，不打包不部署主库",
        ].join("\n"),
    },
    {
        version: "0.6.848",
        title: "实时协作轮询间隔任务设置",
        body: [
            "自审任务配置缺口：同步引擎支持任务级实时协作轮询间隔 collabPollMs（默认 800 毫秒，范围 200~10000 毫秒），但任务对话框此前没有该输入项，用户只能手工改配置，轮询间隔配置长期不可见",
            "实现：src/api/lan-sync-collab.ts 新增 normalizeLanCollabPollMs（空/缺省/0/非数字返回 undefined 走默认 800ms，其它数值四舍五入并钳制到 200~10000ms）与常量 LAN_COLLAB_POLL_DEFAULT_MS / MIN_MS / MAX_MS，会话 pollMs() 统一改走该规范化函数；src/components/lan-sync-dialog.ts 在实时协作下方新增「协作轮询」数字输入（min 200 / max 10000 / step 1，占位提示空=默认 800 毫秒），任务读取时显示已保存值、保存时写入规范化后的 collabPollMs 或清空回退默认；src/index.ts 新增 lanCollabPollMs0848ForTestHook",
            "测试与范围：新增 lanCollabPollMs0848ForTest（4 项：空/0/非法回退默认、数字与数字字符串接受、200~10000 边界钳制、小数毫秒四舍五入）及任务对话框 DOM 自检（输入框类型/范围/占位提示/可写值）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.847",
        title: "任务对话框扩展属性过滤规则编辑",
        body: [
            "参考 Syncthing 文件夹编辑弹窗的扩展属性过滤器（XattrFilter）与 Syncthing Android 配置模型 5eefac14：同步引擎已支持扩展属性过滤规则、单条/总计大小上限，但任务对话框此前只有「同步扩展属性 / 发送扩展属性」开关，无法配置过滤规则与上限，任务保存后也只能显示默认全允许",
            "实现：src/components/lan-sync-dialog.ts 在扩展属性开关下方新增按条件展开的过滤规则编辑区（规则允许/拒绝勾选、属性名模式输入、删除、添加规则、单条/总计上限输入与动态默认/提示）；规则按顺序展示、空匹配规则保存时丢弃、末尾为 * 时新规则插入其前、无规则默认允许全部、有规则时未命中默认拒绝、全部为拒绝规则时提示可在末尾添加允许 *；未勾选同步/发送扩展属性时保留已有隐藏配置；src/api/lan-sync.ts 新增 addLanSyncXattrFilterRule / buildLanSyncXattrFilterFromUi / describeLanSyncXattrFilterUi 以及 lanSyncXattrFilterUi0847ForTest；src/index.ts 新增 lanSyncXattrFilterUi0847ForTestHook",
            "测试与范围：新增 lanSyncXattrFilterUi0847ForTest（4 项：空行过滤与上限解析、非法/空上限回退默认 1024/4096、添加规则去重与末尾通配前插入、默认拒绝说明与全拒绝提示）及任务对话框 DOM 交互测试（勾选展开、增删规则、通配前插入、允许勾选、上限输入与动态提示）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.846",
        title: "设备发现在线表与公告签名有界清理",
        body: [
            "参考 Syncthing 7eee65afc 为入站状态设置合理上限并清理内存的思路；自审发现设备发现的在线 peer 表、第三方互传公告去重签名表均缺少容量上限，伪造的局域网组播公告可让签名表持续增长，单个发现包的共享根与转发代理条目也未限制数量",
            "实现：src/api/lan-sync-discovery.ts 新增 setLanDiscoveryPeerBounded（在线 peer 表含 SiYuan 设备、转发代理与第三方互传设备最多 512 项，新增键满时淘汰 lastSeen 最旧项，已存在键刷新不增容）、setLanDiscoveryAnnouncementSignatureBounded（公告签名表最多 512 项，按 LRU 刷新与淘汰）、boundLanDiscoveryPacketList（单包共享根最多 256 项、转发代理最多 64 项），并对 peer ID/名称、共享根 ID/名称、临时令牌、sender ID、代理 ID/名称做长度上限；正常设备发现与收发流程不变；src/index.ts 新增 lanDiscoveryBounds0846ForTestHook",
            "测试与范围：新增 lanDiscoveryBounds0846ForTest（6 项：在线表满额淘汰最旧、刷新已有键不增容、签名表 LRU 有界、单包列表限量、真实 UDP 发现入口洪泛与超大包限长、真实 LocalSend 公告洪泛签名表有界）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.845",
        title: "临时接收 PIN 失败计数表有界清理",
        body: [
            "参考 Syncthing 7eee65afc 为入站协议状态设置合理上限的思路；自审发现临时接收与网页互传 PIN 失败计数表此前只会在同一键再次访问时清理过期项，缺少全局过期清理与容量上限，LAN 内大量不同源地址的错误 PIN 尝试可能让 Map 持续占用内存",
            "实现：src/api/lan-sync-temp.ts 将失败写入统一收敛到 recordLanTempPinFailure，表内达到 4096 个键时先清理超过 5 分钟窗口的过期项，仍满则按插入顺序淘汰最早键；同一键失败仍累计次数并保留首次失败时间，校验成功清空该键，3 次失败锁定后返回 429 的既有语义不变；src/index.ts 新增汇总钩子 lanTempPinFailureLimit0845ForTestHook",
            "测试与范围：新增 lanTempPinFailureLimit0845ForTest（5 项：超过上限仍保持 4096、同键递增不重置窗口、容量满优先清过期项、全活跃时淘汰最早键、verifyLanTempPin 锁定与成功重置集成）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.844",
        title: "发送清单长文本悬停提示限长",
        body: [
            "参考 LocalSend 1f36be75 限制大文本预览避免界面冻结；审计发现发送清单文本消息虽然可见标签已截断到 256 字节，但行内 title 悬停提示仍写入完整原文，最多可把 200000 字符整段放进 DOM 属性，超长文本悬停时容易卡顿并占用大量内存",
            "实现：src/api/lan-sync-temp.ts 新增 buildLanTempMessageTooltip 与 LAN_TEMP_MESSAGE_TOOLTIP_MAX_BYTES=512，先折叠换行与连续空白，再按 UTF-8 边界截取前 512 字节并加省略号；src/components/lan-sync-temp-dialog.ts 发送清单文本项的 title 改用该助手；src/index.ts 新增汇总钩子 lanTempMessageTooltip0844ForTestHook",
            "测试与范围：新增 lanTempMessageTooltip0844ForTest（5 项：短文本原样、换行制表符折叠、200k ASCII 限长、300k 中文 UTF-8 边界无替换符、Emoji 4 字节边界不拆分）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.843",
        title: "无覆盖接收落盘原子占位",
        body: [
            "参考 LocalSend create_unique/create_new 语义，修复并发同名接收在非覆盖模式下的落盘竞态：目标选择与 finalize 之间存在异步间隔，多个上传可能选中同一尚未存在的目标，POSIX 上 rename 会静默覆盖先到文件。现在先以 link(part, dest) 原子创建硬链接占位，遇到 EEXIST 按 withCount 规则递增为 name (1).ext、name (2).ext 并重试，成功后移除暂存分片；不支持硬链接的文件系统退回 copyFile(COPYFILE_EXCL) 或检查后 rename；覆盖模式沿用原 rename/删除重试语义",
            "实现：src/api/lan-sync-temp.ts 新增 commitTempFileIntoPlaceAsync，临时接收分片落盘、第三方互传上传落盘与共享下载落盘三处统一改为调用该助手；落盘后会话 savedFiles/历史/保存目录记录使用最终防冲突路径；src/index.ts 新增汇总钩子 lanTempNoClobberCommit0843ForTestHook",
            "测试与范围：新增 lanTempNoClobberCommit0843ForTest（5 项：已有目标改名为 (1) 不覆盖、连续冲突递增 (2)、并发同一目标两路内容均保留且路径不同、覆盖模式仍替换原路径、无硬链接 copyFile(COPYFILE_EXCL) 与纯同步回退）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.842",
        title: "按目标平台清理文件名",
        body: [
            "参考 LocalSend filename.rs 的 Rules 与 file_saver.dart sanitizeRelativeName，补齐接收/改名文件名按目标文件系统规则清理：Windows 按 NTFS 规则（非法字符、保留设备名、尾部 . 与空格折叠）、Android 共享存储按 FAT 规则（Windows 非法字符但不改写保留名与尾部）、macOS/iOS 按 HFS 规则（/ 与 :）、其余桌面按 POSIX 规则（仅 / 与控制字符带）、未知浏览器环境按 Universal 跨平台并集；同时保留 . 与空路径段直接丢弃、空名回退 untitled、.. 与绝对/盘符/UNC 路径仍拒绝",
            "实现：src/api/lan-sync-temp.ts 新增 LanTempFilenameRules、lanTempFilenameRulesForEnv/currentLanTempFilenameRules、按规则替换非法字符与 Windows 风格尾部折叠/保留名校验（com/lpt 仅 1–9，修正 com0/lpt0 被误判为保留名），sanitizeLanTempRelSegment/sanitizeLanTempRelPath 支持规则参数，cleanTempRel 与接收落盘默认使用当前平台规则；validateLanTempSingleFileName 同步按当前规则校验；src/index.ts 新增汇总钩子 lanTempFilenameRules0842ForTestHook",
            "测试与范围：新增 lanTempFilenameRules0842ForTest（4 项：平台规则选择、各文件系统非法字符与保留名边界、Windows 尾部折叠与 UTF-8 截断边界、路径点段丢弃/空名回退/跨平台改名校验）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.841",
        title: "元数据推送快捷同步",
        body: [
            "参考 Syncthing 仅元数据变化不重传文件内容的索引语义，补齐推送侧对称快捷路径：两侧内容一致、仅本机权限/属主/扩展属性/mtime 变化时不再把整个文件重新上传到对端，而是请求对端在原文件上就地更新元数据",
            "实现：src/api/lan-sync.ts 的 RemoteFs 新增可选 applyMetadata，服务端新增 POST /api/lan-sync/metadata（复用 nativeSyncFs.applyMetadata 与任务级忽略权限/属主/扩展属性策略，严格校验根与路径）；推送分支先用整文件 SHA-256 一致或大文件本端块索引与远端块方案逐块哈希一致证明内容一致，再走 push:metadata-shortcut；对端旧版本、设备隧道或不支持/失败时自动回退正常完整推送；src/index.ts 新增汇总钩子 lanSyncMetadataPush0841ForTestHook",
            "测试与范围：新增 lanSyncMetadataPush0841ForTest（4 项：仅权限变化不传内容就地更新对端、仅扩展属性变化不传内容就地更新对端、大文件无整文件哈希时按块方案一致走快捷推送、对端不支持时回退完整推送）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.840",
        title: "元数据变化快捷同步",
        body: [
            "参考 Syncthing shortcutFile / BlocksEqual：当两侧内容一致、仅远端权限/属主/扩展属性/mtime 等元数据变化时，不再重新拉取整个文件内容，直接在本机就地更新元数据并推进基线",
            "实现：src/api/lan-sync.ts 的 SyncFs 新增可选 applyMetadata（原生桌面后端实现权限/属主/xattr/mtime 更新并回读真实 stat）；拉取分支在用户未跳过/干预时先用整文件 SHA-256 一致或大文件本端块索引与远端块方案逐块哈希一致证明内容相同，再走 pull:metadata-shortcut；快捷更新失败不推进基线，下一轮继续重试或回退完整拉取；src/index.ts 新增汇总钩子 lanSyncMetadataShortcut0840ForTestHook",
            "测试与范围：新增 lanSyncMetadataShortcut0840ForTest（4 项：仅权限变化不传内容就地更新、仅扩展属性变化不传内容就地更新、大文件无整文件哈希时按块方案一致走快捷路径、快捷更新失败不推进基线并在恢复后重试成功）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.839",
        title: "断点前缀分块哈希校验",
        body: [
            "参考 Syncthing puller.reuseBlocks 扫描旧临时文件语义：断点续传前不再只凭 .lansync-part 长度信任已写前缀，而是按当前块方案逐块复核已有内容；只有校验通过的块边界之前的前缀才保留，从最后一个已校验边界继续拉取剩余块",
            "实现：src/api/lan-sync.ts 的 SyncFs 新增可选 readPart（原生后端复用 readRange 根边界/符号链接校验读取断点，共享文件夹后端经 sharedReadRange 读取）；doPull 在块方案启用且断点非空时按 4MB 对齐窗口读取并逐块 verifyLanBlockHash：有效前缀直接复用、坏块回退到最后校验通过块边界、未满一块的尾部截断到块边界、读取失败从零重拉（后续 append 自动截断旧尾部），并写入 pull:part-verify-rollback 诊断日志；src/index.ts 新增汇总钩子 lanSyncBlockResume0839ForTestHook",
            "测试与范围：新增 lanSyncBlockResume0839ForTest（4 项：有效断点前缀校验后只拉剩余块、坏块回退到最后校验边界并重拉、未满块尾部截断到块边界后续传、断点读取失败从零重拉全部校验落地）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.838",
        title: "块拉取远端分块哈希校验",
        body: [
            "参考 Syncthing puller.verifyBuffer：大文件按块方案拉取时，对端 readRange 返回的字节必须先按块方案中的分块 SHA-256 验证，只有完整且校验通过的块才写入 .lansync-part；哈希缺失/格式错误/内容不符立即报「块校验失败 offset=…」并跳过本轮，坏块字节不会污染断点文件",
            "实现：src/api/lan-sync.ts 块拉取循环引入 pendingFetchedBytes 跨分片块缓冲：blockSize 大于 CHUNK_BYTES、服务端短读或零分片片段导致分片在块中间截断时先暂存未满一块的字节，凑齐整块并验证哈希后才落盘；校验通过的完整前缀保留在断点文件，下一轮从块边界续传；src/index.ts 新增汇总钩子 lanSyncBlockVerify0838ForTestHook",
            "测试与范围：新增 lanSyncBlockVerify0838ForTest（4 项：远端中间坏块拒写且保留已校验前缀、远端修复后从块边界续传完成、末尾不足整块的分块坏哈希同样拒绝且报正确 offset、短读跨分片拼接完整块校验后正常落盘）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.837",
        title: "同轮大文件块方案复用",
        body: [
            "参考 Syncthing BlockReuse 拉取块缓存语义：同一轮同步中多个大文件具有相同 blockSize 与全部分块哈希方案时，首个文件认领拉取并在提交成功后把各分块登记到本轮块复用索引，其余文件逐块读取该副本并复核实际 SHA-256，命中则零远端分片请求、不重复占接收限速；块方案不同的大文件也可复用本轮已提交文件中的相同分块，只向对端拉取变化块",
            "实现：src/api/lan-sync.ts 的 runThreeWaySync 新增 largePulledPlanClaims 整文件块方案认领表与 settleLargeRoundCopy；streamable 块拉取路径在取得远端块方案后认领/等待同方案 owner；提交成功后把非全零块登记进缓存 lookup，等待者逐块读取并校验哈希；owner 失败或取消时等待者重新认领拉取，副本分块哈希不符时只回退拉取该块；src/index.ts 新增汇总钩子 lanSyncLargeSameRound0837ForTestHook",
            "测试与范围：新增 lanSyncLargeSameRound0837ForTest（4 项：同轮并发相同块方案大文件只向对端拉取一次、不同块方案复用共同块只拉变化块、首个大文件写分片失败后等待者接管重拉、已提交副本坏块哈希拒绝并只重拉坏块）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.836",
        title: "同轮小文件内容复用",
        body: [
            "参考 Syncthing BlockReuse 与拉取块缓存的同轮复用语义：同一轮同步中多个远端小文件体积与 SHA-256 完全相同时，首个文件拉取写入后，其余文件直接读取本机刚写入的副本（读取后复核体积与 SHA-256），不再重复向对端请求整文件，也不重复消耗接收限速；不同内容或哈希不复用",
            "实现：src/api/lan-sync.ts 在 runThreeWaySync 内新增 smallPulledCopyClaims 认领表，doPull 小文件路径先认领/等待同轮同内容副本；首个文件成功落盘后交出相对路径，等待者读取并复核实际 SHA-256，命中则本地落盘，首个失败/取消或副本字节不符时等待者删除旧认领并重新拉取；src/index.ts 新增汇总钩子 lanSyncSmallSameRound0836ForTestHook",
            "测试与范围：新增 lanSyncSmallSameRound0836ForTest（4 项：同轮重复远端小文件只向对端读取一次、不同内容不复用、首个拉取失败后等待者重新拉取、同轮副本实际字节哈希不符时拒绝复用并回退远端）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.835",
        title: "小文件跨任务复用本机块副本",
        body: [
            "参考 Syncthing CrossFolderBlockReuse：开启块索引与跨任务块复用的任务之间，小文件拉取同样可以复用其它任务中体积与 SHA-256 匹配的单块文件副本（无需重新向对端请求整文件数据，也不消耗接收限速）；本任务内已有同内容副本仍优先复用，仅在本任务无匹配副本时才查询其它任务块索引",
            "实现：src/api/lan-sync.ts 拆出 findLanSmallFileLocalCopy / findLanSmallFileCrossFolderCopy；小文件拉取在 crossFolderBlockReuseEnabled 且本任务未命中时通过 ensureLanBlockReuseLookup 查询其它任务块索引，整文件读取并复核实际 SHA-256，陈旧副本拒绝后回退远端读取；遵守当前任务 crossFolderBlockReuse 与其它任务 blockIndexing / crossFolderBlockReuse 开关；src/index.ts 新增汇总钩子 lanSyncSmallCrossFolder0835ForTestHook",
            "测试与范围：新增 lanSyncSmallCrossFolder0835ForTest（4 项：跨任务索引副本匹配复用、实际字节陈旧拒绝、桌面原生临时目录集成零远端读取、关闭当前/其它任务跨任务复用或其它任务块索引后回退远端；移动端跳过原生临时目录集成项并保留纯匹配/校验项）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.834",
        title: "开启块拉取时复用本机小文件副本",
        body: [
            "参考 Syncthing BlockReuse：开启块拉取时，小文件（整文件拉取路径）同样优先复用本机相同内容副本；只要本机存在体积与 SHA-256 均匹配的文件（包括同轮等待跟随删除的旧路径），就直接本地读取落盘，不向对端请求整文件数据，也不消耗接收限速。远端小文件重命名（新路径 mtime 变化、旧路径待删）不再重新下载整文件",
            "实现：src/api/lan-sync.ts 将小文件本机副本搜索从仅关闭块拉取扩展到所有模式；开启块拉取时找不到匹配副本会正常回退 readRemoteWhole 拉取远端整文件，若元数据声称同哈希但本机实际字节陈旧则校验失败并回退远端；同轮删除预载条件放宽到非预览，配合 0.6.833 的延迟删除确保旧文件在拉取阶段可读；src/index.ts 新增汇总钩子 lanSyncSmallBlockReuse0834ForTestHook",
            "测试与范围：新增 lanSyncSmallBlockReuse0834ForTest（3 项：开启块拉取时远端重命名复用本机副本且零远端读取并删除旧路径、同内容本机副本复用零远端读取、元数据同哈希但实际陈旧时回退远端整文件读取）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.833",
        title: "同轮跟随删除推迟到拉取结束",
        body: [
            "参考 Syncthing 拉取阶段先复用本机块、再清理被删除旧路径的顺序：任务开启「跟随删除」时，同轮远端删除的本机文件物理删除推迟到所有并行推送/拉取收尾之后执行；因此大文件重命名（旧路径先删、新路径 mtime 变化）即使关闭块拉取，也能继续从旧路径复用全部本机块，不向对端请求数据，随后再删除旧路径",
            "实现：src/api/lan-sync.ts 新增 deferredLocalDeletes 队列，将 mirrorDeletes 分支的 archive/remove/墓碑/历史/基线提交整体推迟到 pullQueue 与 pushQueue 全部完成之后按序执行；任一删除失败仍按原语义记录「删除本机失败」、保留文件与基线，下一轮可重试；src/index.ts 新增汇总钩子 lanSyncDeferredLocalDelete0833ForTestHook",
            "测试与范围：新增 lanSyncDeferredLocalDelete0833ForTest（3 项：大文件重命名关闭块拉取仍全部复用旧块并最终删除旧路径、镜像删除失败保留文件与基线、失败重试后删除文件并清基线）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.832",
        title: "关闭块拉取时复用同轮删除的本机副本",
        body: [
            "参考 Syncthing BlockPulling 重命名场景（TestBlockPullingDisabled）：关闭拉取文件块时，若远端在同一轮把旧文件重命名/替换为同内容但 mtime 变化的新路径，旧路径先被删除后新路径仍可复用其本机内容，不向对端请求数据；需要远端数据的文件仍以 blockPulling=false 失败并保留，重新开启后仅补拉被阻断文件",
            "实现：src/api/lan-sync.ts 在 runThreeWaySync 主循环前按「体积+SHA-256」预载本轮将被远端删除且与本轮远端新增文件匹配的本机副本，小文件本地副本查找优先使用预载内容并再次校验哈希；不匹配的旧副本（同体积不同内容）不会被误复用；src/index.ts 新增汇总钩子 lanSyncBlockPullingRename0832ForTestHook",
            "测试与范围：新增 lanSyncBlockPullingRename0832ForTest（3 项：旧路径先删且新路径 mtime 变化仍本地复用零远端读取、重新开启仅补拉被阻断文件、同体积不同哈希旧副本拒绝复用）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.831",
        title: "任务级拉取文件块开关（BlockPulling）",
        body: [
            "参考 Syncthing 远端提交 522e01711（FolderConfiguration.BlockPulling / errBlockPullingDisabled）：任务新增 blockPulling 开关（默认开启），关闭后仍正常交换文件/分块索引、上传本机改动并执行删除，但不向对端请求任何文件块数据；空文件、本机已有相同内容副本（SHA-256 与体积校验通过）以及完整标准全零分块可直接本地落盘，需要下载对端数据的分块会以「已关闭拉取文件块（blockPulling=false）」失败并保留断点，重新开启后继续拉取",
            "实现：src/api/lan-sync.ts 新增 normalizeLanBlockPulling / lanSyncBlockPullingLabel / isLanSyncEmptyBlockHash / LAN_BLOCK_PULLING_DISABLED_MESSAGE，runThreeWaySync 统一守卫整文件/分片/探针/历史/冲突副本/自动合并等所有对端数据读取并保留元数据与块索引请求；src/components/lan-sync-dialog.ts 新增任务级「拉取文件块（BlockPulling，默认开启）」复选框与列表标记；src/api/lan-sync-diagnostics.ts 输出诊断状态；src/index.ts 新增汇总钩子 lanSyncBlockPulling0831ForTestHook",
            "测试与范围：新增 lanSyncBlockPulling0831ForTest（10 项：默认/关闭解析与全零标准块哈希、任务配置往返、空文件本地创建、本机副本复用、远端普通文件关闭时失败且零数据请求并重新开启恢复、本机推送不受影响、默认开启仍正常拉取、陈旧副本哈希拒绝、大文件本地块复用+全零块零请求、缺失块失败零请求与开启后续传）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.830",
        title: "同步服务通配监听同时附加仅 IPv6 端口",
        body: [
            "参考 LocalSend 服务端 mod.rs 默认同时绑定 IPv4 0.0.0.0 与仅 IPv6 的 [::]（IPV6_V6ONLY）：局域网同步 HTTP 服务（含本地互传 HTTP/网页互传入口）在通配监听 0.0.0.0 时额外绑定同端口 IPv6 通配监听，IPv6 客户端可直连同步与互传；显式监听特定 IPv4/IPv6 地址时保持单监听边界",
            "实现：src/api/lan-sync.ts 新增 shouldBindLanSyncIpv6Wildcard / bindLanSyncIpv6WildcardServer / isLanSyncIpv6WildcardListening，IPv4 主监听与 IPv6 附加监听共用请求处理器、升级处理器、超时/连接数与客户端错误防护；IPv6 绑定失败（系统禁用 IPv6、端口占用等）仅记录日志并继续 IPv4 服务；主动停服或主监听意外关闭时同步回收 IPv6 监听；src/index.ts 新增汇总钩子 lanSyncDualStack0830ForTestHook",
            "测试与范围：新增 lanSyncDualStack0830ForTest（9 项：通配门控、IPv6 绑定与配置回调、同端口 IPv4/IPv6 各自处理请求、重复绑定失败保留首监听、IPV6_V6ONLY 与 IPv4 共存、异步监听错误/同步抛错/缺少 createServer 降级、导出与状态；移动端以跳过占位保持钩子结构）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.829",
        title: "设备发现 UDP 广播监听启用 SO_REUSEPORT 并保留降级",
        body: [
            "参考 Syncthing 39229e22（beacon：UDP 广播监听套接字设置 SO_REUSEPORT，修复 #10955）：主设备发现 IPv4 UDP 广播监听套接字优先启用端口复用，让多个监听进程可共享同一发现端口；平台或内核不支持 SO_REUSEPORT 时沿用既有 7360699a 降级策略仅保留 SO_REUSEADDR，端口真实占用等错误仍原样上报",
            "实现：src/api/lan-sync-discovery.ts 新增 bindLanDiscoveryIpv4Socket，startLanDiscovery 的 IPv4 UDP 监听改经该封装复用统一绑定/降级逻辑，降级时关闭旧套接字并保持消息、绑定与错误回调指向最终套接字；发现调试快照新增 ipv4ReusePortAttempted / ipv4ReusePortUsed / ipv4ReusePortFallbackError 并在停止时重置；src/index.ts 新增汇总钩子 lanDiscoveryReusePort0829ForTestHook",
            "测试与范围：新增 lanDiscoveryReusePort0829ForTest（11 项：平台默认门控、成功请求 reusePort 与消息转发、绑定错误/同步抛错/绑定同步抛错降级、降级后新套接字接收消息、禁用时不带 reusePort、非降级错误与二次错误上报、绑定后错误不重试）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.828",
        title: "超限入站请求响应后关闭连接并清空缓存分块",
        body: [
            "参考 LocalSend d73532df（限制 JSON 请求体）与 Syncthing 5febc056a / 604b5e166（限制入站消息并清理请求缓冲区）：超限请求保留 413 回包，但响应必须携带 Connection: close 在 flush 后关闭连接，避免服务端无限排空对端流式上传，同时清零已缓存的请求分块",
            "实现：src/api/http.ts 新增一次性连接关闭标记与缓存清零工具，src/api/lan-sync.ts 的 json 响应在标记存在时统一加 Connection: close 并关闭 keep-alive，readBody 在 413 时标记请求、清零分块，成功读取也在 Buffer.concat 后清零原分块；src/api/lan-sync-temp.ts 的 readBoundedJsonBody 对 LocalSend/私有临时 JSON 请求体超限同样标记关闭连接并清零分块，普通请求与 400 非法 JSON 保持既有 keep-alive 语义",
            "测试与范围：新增 lanOversizeClose0828ForTest、lanTempOversizeClose0828ForTest 与汇总钩子 lanOversizeClose0828ForTestHook（11 项：关标记一次性消费、413 响应头 Connection: close、普通响应不关闭连接、同步声明/分块超限清零并标记、真实 HTTP 声明/分块 413 关闭且连接断开、真实正常请求 keep-alive 复用、临时声明/分块超限清零并标记、非法 JSON 400 不标记）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.827",
        title: "HTTP 与 OPFS 响应流完成后释放锁并取消失败源流",
        body: [
            "参考 LocalSend 2323dd94（fix: release completed and cancelled isolate streams）：读取响应流的完成、取消与失败路径都应释放 reader 锁，并在异常/取消时取消源流，避免文件流长期被占用或悬挂",
            "实现：src/api/http.ts 的 readBodyWithIdleTimeout 与 fetchStreamRequest 在流读取完成或出错时统一 releaseLock，异常时先 await reader.cancel()；src/api/lan-sync.ts 的 streamKernelFileToOpfs 在读取/写入失败时取消内核文件响应源流并释放 reader 锁，随后由既有逻辑中止 OPFS writer，成功后正常关闭并释放锁",
            "测试与范围：新增 lanHttpStreamCleanup0827ForTest、lanOpfsStreamCleanup0827ForTest 与汇总钩子 lanStreamCleanup0827ForTestHook（7 项：read_body_complete_releases_lock、read_body_error_cancels_and_releases、fetch_stream_complete_releases_lock、fetch_stream_error_cancels_and_releases、opfs_stream_complete_releases_lock、opfs_stream_write_error_cancels_and_aborts、opfs_stream_read_error_cancels_and_aborts）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.826",
        title: "设备身份持久化配置缺失时清除内存缓存并重新生成",
        body: [
            "参考 Syncthing Android 8d70d046（fix(syncthingservice): clear device id cache if sharedpreferences.dat is missing）：当持久化配置中的设备身份证书/私钥缺失（配置被清空、被替换为空配置等）时，需要清除内存中的设备身份缓存，避免继续沿用旧证书导致运行期与重启后的设备指纹/设备 ID 不一致",
            "实现：src/api/lan-sync-discovery.ts 的 resolveExistingLocalSendIdentity 在插件配置对象存在、既未持久化自定义证书也未持久化自动证书/私钥时，清空内存身份缓存并作废在途异步生成；随后按既有流程重新生成 RSA-2048 自签证书并写回配置持久化；无配置上下文时保持缓存不误清，配置中仍有自定义证书字段时按原有校验/回退流程处理",
            "测试与范围：新增 lanSyncIdentityStorage0826ForTest 与 lanSyncIdentityStorage0826ForTestHook（6 项：empty_config_clears_stale_cache、missing_storage_context_keeps_cache、persisted_custom_not_treated_as_missing、desktop_async_regenerates_and_persists、desktop_sync_regenerates_and_persists、desktop_persisted_identity_restored_after_cache_clear；移动端跳过密钥生成项）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.825",
        title: "第三方互传 HTTPS 旁路监听异常关闭后自动重启",
        body: [
            "参考 LocalSend 89303dcf（fix: auto restart dead http/multicast server）：LocalSend HTTPS/mTLS 旁路监听套接字异常关闭后需感知关闭并清理端点状态，按退避延迟自动重新绑定；否则服务引用残留导致启动入口幂等跳过，官方客户端 HTTPS 互传永久不可用",
            "实现：src/api/lan-sync.ts 的 startLocalSendHttpsServer 保存所属插件，并在监听成功后将 srv.on(\"close\") 绑定到关闭处理；关闭回调仅在事件来自当前实例时清空本地监听引用与端口、写入端点错误提示，并按 1s 起、每次翻倍、上限 30s 的单定时器退避调度重启（定时器 unref 不阻止进程退出）；重启回调再次校验主服务运行状态与 HTTPS 开关后重新绑定，重复关闭不会叠加定时器；stopLocalSendHttpsServer 取消定时器、重置退避延迟与 owner、先清空引用再关闭套接字，避免关闭事件误触发重启；主服务已停止或 HTTPS 开关关闭时不调度",
            "测试与范围：新增 nextLanLocalSendHttpsRestartDelayMs、lanLocalSendHttpsRestart0825ForTest 与 lanLocalSendHttpsRestart0825ForTestHook（11 项：initial_delay_1000、invalid_delay_falls_back_1000、delays_double_and_round、delay_caps_at_30s、stale_close_ignored、close_clears_and_schedules、duplicate_close_single_timer、callback_runs_restart_runner、stop_cancels_timer_resets_state、main_server_stopped_no_schedule、https_disabled_no_schedule）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.824",
        title: "第三方互传组播监听异常关闭后自动重启",
        body: [
            "参考 LocalSend 89303dcf（fix: auto restart dead http/multicast server）：组播监听套接字异常关闭后，公告收发会永久失效且原启动入口因套接字引用仍在而幂等跳过，需要由发现层感知关闭并自动重新绑定",
            "实现：src/api/lan-sync-discovery.ts 为 bindLanMulticastSocketWithReusePort 增加绑定成功后的 onClose 回调，startLocalSendListener / startLocalSendV6Listener 在 IPv4/IPv6 组播套接字异常关闭时清理就绪状态并按 1s 起、每次翻倍、上限 30s 的退避定时重新绑定；两个套接字同时关闭只保留一个重启定时器，任意套接字重新绑定成功后重置退避；显式停止、关闭第三方互传兼容或插件卸载时取消定时器且不误触发重启，定时器 unref 不阻止进程退出",
            "测试与范围：新增 nextLanLocalSendListenerRestartDelayMs、lanDiscoveryLocalSendRestart0824ForTest 与 lanDiscoveryLocalSendRestart0824ForTestHook（11 项：initial_delay_1000、invalid_delay_falls_back_1000、delays_double_and_round、delay_caps_at_30s、stale_close_ignored、v4_close_clears_and_schedules、second_close_reuses_pending_timer、timer_rebinds_both_sockets、bound_resets_backoff_to_base、stop_cancels_pending_timer 及 compat_disabled_no_restart 合计 11 项）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.823",
        title: "设备统计忽略本机自身连接",
        body: [
            "参考 Syncthing 9cdff0487（fix(connections): do not report connection metrics for self）：连接/设备统计不应该为本机自身登记指标，避免本机回环请求或本机设备 ID 写入形成「自己连接自己」的虚假设备记录与请求计数",
            "实现：src/api/lan-sync-peer-stats.ts 的 recordLanDeviceSeen 在写入存储前先按 lanLocalDeviceId() 过滤本机设备 ID（去首尾空白并大小写不敏感），命中本机直接返回 false 且不创建名称回退记录、不递增请求计数、不写 localStorage；其他设备、仅名称旧记录与空身份既有行为保持不变",
            "测试与范围：新增 lanSelfStatsSkip0823ForTest 与 lanSelfStatsSkip0823ForTestHook（10 项：self_device_id_rejected、self_not_persisted、self_name_fallback_not_created、other_device_accepted、other_listed、other_request_count、self_id_case_insensitive_rejected、uppercase_self_not_persisted、name_only_still_accepted、empty_identity_rejected），钩子保存并还原既有持久化统计；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.822",
        title: "互传 TLS 校验错误保留具体原因与指纹",
        body: [
            "参考 LocalSend 275b399e（fix: surface certificate verification and fingerprint errors instead of generic handshake failures）：互传 TLS 客户端校验对方证书失败时，不能只返回笼统的握手/不匹配错误，应保留证书无效的具体原因（过期、自签名无效、DER 解析失败等）以及指纹不匹配时的期望与实际指纹，方便用户定位对端设备或自定义证书问题",
            "实现：src/api/lan-sync-temp.ts 新增导出 formatLocalSendTlsInvalidCertMessage(reason) 统一生成「对方证书无效：具体原因」（空原因回退「未知原因」，去除首尾空白并限制 200 字符）与 formatLocalSendTlsFingerprintMismatchMessage(expected, actual) 统一生成「对方证书指纹不匹配（期望 X，实际 Y）」（两侧指纹去除非十六进制字符并转大写，缺失/非法显示「未知」）；openLocalSendTlsSocket 的 secureConnect 校验分支改用两者，保留原有「对方未提供 TLS 证书」与 verifyLocalSendSelfSignedCert 校验语义",
            "测试与范围：新增 lanTempTlsErrorDetail0822ForTest 与 lanTempTlsErrorDetail0822ForTestHook（10 项：mismatch_contains_expected、mismatch_contains_actual、mismatch_reason_phrase、mismatch_normalizes_separators_and_case、mismatch_missing_expected_unknown、mismatch_missing_actual_unknown、mismatch_both_missing_unknown、invalid_keeps_reason、invalid_blank_fallback、invalid_trims_reason）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.821",
        title: "JSON 响应去除 charset",
        body: [
            "参考 Syncthing 50fe0053e（chore(api): remove charset declaration from JSON content-type (fixes #10500) (#10508)）：JSON 按 RFC 8259 固定使用 UTF-8 编码，响应 Content-Type 应为 application/json，不应再附带 charset=utf-8；复核三个参考仓库本地/远端无其他新增可迁移代码提交",
            "实现：src/api/lan-sync.ts 新增导出 LAN_SYNC_JSON_CONTENT_TYPE = \"application/json\" 并用于服务端 json() 响应头；src/api/lan-sync-temp.ts 新增 LAN_TEMP_WEB_JSON_CONTENT_TYPE = \"application/json\"，抽出 buildLocalSendWebJsonHeaders(bodyLength, extraHeaders) 统一构造 Web 互传 JSON 响应头（保留 Content-Length、Cache-Control: no-store、X-Content-Type-Options: nosniff、额外响应头与安全头合并），writeLocalSendWebJson 改用该构造；Service Worker 离线 503 JSON 响应模板同步改为 Content-Type: application/json，HTML 离线响应仍保留 text/html; charset=utf-8",
            "测试与范围：新增 lanTempJsonContentType0821ForTest 与 lanJsonContentType0821ForTestHook（两端各 10 项：temp_json_constant_bare、temp_json_headers_bare、temp_json_headers_length、temp_json_headers_cache_and_nosniff、temp_json_headers_extra_merged、temp_json_headers_security_headers、service_worker_json_bare、service_worker_no_json_charset、service_worker_offline_html_keeps_utf8、sync_json_content_type_bare）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.820",
        title: "发现公告仅使用绑定监听地址",
        body: [
            "参考 Syncthing 632209146（fix(discover): only announce wildcard for TCP punching when listening on wildcard address (#10691)，lib/connections/tcp_listen.go + lib/discover/global.go）：只有确实在监听通配地址时才公告通配占位地址 0.0.0.0:0，绑定具体地址时不能公告未监听的地址；复核三个参考仓库本地/远端无其他新增可迁移代码提交",
            "审计与实现：src/api/lan-sync-discovery.ts 的 discoveryAdvertisedAddresses 原先无论服务端绑定 0.0.0.0 还是具体网卡地址，公告 addrs 总是列出全部本机 IPv4 与可路由 IPv6；当设置页监听地址填了某块网卡 IP（如 192.168.1.9）时，对端可能拿到未监听的 10.0.0.2 等地址导致连接失败。新增并导出 filterLanDiscoveryAdvertisedAddresses：空/default/*/any/0.0.0.0/:: 以及非法主机名（与 normalizeLanSyncListenHost 回退 0.0.0.0 一致）返回全部地址；指定具体 IPv4/IPv6 时只返回该规范化地址；IPv4-mapped 还原为 IPv4，IPv6 去 %zone 后参与绑定公告；127.*、::1 及其映射地址属于回环监听不对外公告",
            "链路：setLanDiscoveryAdvertise(port, listenHost) 记录当前绑定地址，服务端启动时由 src/api/lan-sync.ts 传入 listenHost，停止时清零恢复通配语义；packet() 生成的 addrs 经 filterLanDiscoveryAdvertisedAddresses 过滤；lanDiscoveryAnnounceAddresses=false 时仍直接返回空数组，不影响临时收发公告与第三方互传公告（它们不携带 addrs）",
            "测试与范围：新增 lanDiscoveryBindAdvertise0820ForTestHook（两端各 12 项：wildcard_empty_all、wildcard_v4_all、wildcard_v6_all、default_keyword_all、specific_ipv4_only、specific_ipv6_only、mapped_host_to_ipv4、zone_stripped_for_bind、loopback_v4_no_announce、loopback_v6_no_announce、loopback_mapped_no_announce、invalid_hostname_fallback_all）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.819",
        title: "发现主机规范化 IPv4-mapped 与 IPv6",
        body: [
            "参考 LocalSend 89aacaac（fix(server): group IPv4-mapped peers by IPv4 address in signaling rooms）：在按地址分组前先用 IpAddr::to_canonical() 把 IPv4-mapped IPv6 规整为 IPv4，否则 ::ffff:127.0.0.1 与 127.0.0.1 会被当成两个不同地址，破坏同地址归并与分房间逻辑；复核三个参考仓库本地/远端无其他新增可迁移代码提交",
            "审计与实现：src/api/lan-sync-discovery.ts 的 normalizeDiscoveryHost 原先只按字符串剥离 ^::ffff: 前缀，点分 ::ffff:192.168.1.5 可工作，但压缩/十六进制映射形式 ::ffff:c0a8:105 会被切成 c0a8:105、::ffff:7f00:1 会被切成 7f00:1 而不再是 IPv4；等价的展开 IPv6 与压缩 IPv6 也会产生不同通道键，导致同地址去重与地址优先级失真。新增并导出 canonicalizeLanDiscoveryHost：去方括号、复用 parseLanIp 解析，IPv4 统一为点分十进制，任意形式的 IPv4-mapped IPv6 统一还原为 IPv4，其它 IPv6 统一为小写压缩规范形式并保留 %zone，主机名保持原样；normalizeDiscoveryHost 改为直接委托该函数",
            "联动：src/api/lan-sync.ts 的 normalizeLanHttpPeerIp 改为复用 canonicalizeLanDiscoveryHost 后再去 zone，HTTP 连接限额的按 IP 计数也能把 ::ffff:c0a8:105 与 192.168.1.5 归为同一对端；发现通道键、基础 URL 解析、地址优先级、本地回环判断与连接限额对等价地址得到一致结果，同时保持 ::1 与 127.0.0.1 为不同回环地址、链路本地 IPv6 的 %zone 不丢失",
            "测试与范围：新增 lanDiscoveryHostCanonical0819ForTestHook（两端各 12 项：mapped_dotted_to_ipv4、mapped_hex_to_ipv4、mapped_hex_loopback_to_ipv4、mapped_uppercase_to_ipv4、ipv6_compressed_lowercase、ipv6_brackets_stripped、ipv6_zone_preserved、hostname_preserved、base_url_hex_mapped_host、mapped_channel_keys_dedupe、loopback_distinct_from_mapped、ipv6_equivalent_keys）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.818",
        title: "组播发现容忍缺失 SO_REUSEPORT",
        body: [
            "参考 LocalSend 7360699a（fix(multicast): tolerate missing SO_REUSEPORT on old kernels (#3784)，packages/core/src/multicast/socket.rs）：IPv4/IPv6 组播套接字绑定先设置 SO_REUSEADDR，在 Unix（除 Solaris/illumos）再尽力设置 SO_REUSEPORT；Linux 3.9 之前内核没有 SO_REUSEPORT，SO_REUSEADDR 已能共享 UDP 端口，设置失败只记调试日志并继续，不能因此禁用组播发现。复核三个参考仓库本地/远端无其他新增可迁移代码提交",
            "审计与实现：src/api/lan-sync-discovery.ts 的 LocalSend IPv4/IPv6 组播监听原先直接 dgram.createSocket({type, reuseAddr:true})，未尝试 SO_REUSEPORT；若直接附加 reusePort:true，在 Windows/旧内核会因 ENOTSUP 等错误绑定失败。新增 lanMulticastBindErrorAllowsReusePortFallback 分类不支持复用端口的错误（ENOTSUP/EOPNOTSUPP/ENOPROTOOPT/EINVAL/EACCES/EPERM 或明确不支持文案），新增 bindLanMulticastSocketWithReusePort 在非 Windows 的 Node 桌面端先尝试 reusePort:true，创建抛错、绑定异步报错或绑定同步抛错时关闭旧套接字并仅降级一次为 reuseAddr:true；EADDRINUSE 等其它错误照常上报，不重复降级",
            "行为保持：绑定成功后保持原有组播 TTL=1、回环、逐网卡 addMembership、无网卡兜底加入与公告突发；降级后 message 监听与回调切换到新套接字（onSocket 更新全局监听引用），并在详细日志记录 SO_REUSEPORT 不可用及降级原因；Windows 按 LocalSend cfg 语义不尝试 reusePort，移动端无 Node dgram 路径保持不变",
            "边界：仅预绑定阶段的不支持错误触发一次降级；降级后再次失败、首轮 EADDRINUSE、绑定成功后的 ECONNRESET 等运行期错误均原样交给现有错误处理；tryReusePort 关闭时完全不传 reusePort 选项；不修改私有协议组播、IPv4 广播套接字或公告格式",
            "测试与范围：新增 lanMulticastReusePort0818ForTestHook（两端各 10 项：fallback_error_codes_detected、reuseport_bind_success_uses_option、create_throw_enotsup_falls_back、bind_error_enotsup_falls_back、bind_error_codes_fall_back、bind_throw_enotsup_falls_back、try_reuseport_false_skips_option、nonfallback_bind_error_reported_no_retry、fallback_bind_error_reported_after_retry、post_bind_error_not_retried）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.817",
        title: "零字节待处理项完成度对齐 95%",
        body: [
            "参考 Syncthing c9236b1ad（chore: stop treating dirs as having size 128 (#10750)）对 GUI syncPercentage 的调整：先判断 needTotalItems === 0 返回 100%；只要 needBytes == 0 且 needTotalItems > 0（零字节文件、删除、目录/符号链接等无需传输字节的待处理项）就返回 95%；移除 globalBytes == 0 直接返回 100% 的旧捷径。复核 Syncthing 本地 3875bc416/远端 3660f2d62、Syncthing Android 本地 581a252f/远端 41437745、LocalSend 本地 c9c3e3fc/远端 0ec50e58 无其他新增可迁移代码提交",
            "修复前问题：src/api/lan-sync.ts 的 lanSyncCompletionPercent 先判断 global <= 0 就返回 100%，导致全局字节为 0 但仍有零字节文件或删除待处理时，computeLanSyncSummaryStats 的 completion/remoteCompletion、文件夹状态快照、对端/设备完成度、诊断文本与指标误报 100% 已完成；对端零字节待处理项还会被设备完成度汇总当作已完成项过滤",
            "实现：lanSyncCompletionPercent 先归一 needItems 且无待处理项返回 100%；有待处理项但 needBytes <= 0 时统一返回 95%（不再受 globalBytes=0 影响）；globalBytes <= 0 或 needBytes > globalBytes 返回 0；其余继续按 (globalBytes - needBytes) / globalBytes 向下取整。computeLanSyncSummaryStats 已透传 needFiles 与 remoteNeedFiles，零字节文件、删除和仅条目待处理及其对端完成度统一得到 95%；真正全部同步完成仍为 100%",
            "边界：有字节待处理保持原比例（global=100/need=25→75、need=100→0、need=1→99）；空目录/无可处理项保持 100%；负数或 NaN 待处理项数按 0 处理；有字节但 globalBytes 缺失或 need>global 时返回 0 不再误报 100%",
            "测试与范围：新增 lanSyncZeroByteCompletion0817ForTestHook（两端各 10 项：empty_no_need_is_100、zero_global_with_items_is_95、zero_need_with_items_is_95、needs_bytes_keeps_ratio、invalid_need_items_is_100、zero_byte_file_pending_summary_is_95、zero_byte_delete_pending_summary_is_95、zero_byte_synced_summary_is_100、remote_zero_byte_pending_completion_is_95、mixed_zero_and_data_only_data_ratio）；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.816",
        title: "移动端第三方互传大文件分片 Blob 上传（解除 64MB 限制）",
        body: [
            "参考 LocalSend 上传流式处理并实测思源内核 /api/network/proxy：移动端 localSendUploadEntry 对 shared:// 源文件仍通过 localSendReadEntryBytes 整文件读入 Uint8Array，受 LOCALSEND_MOBILE_SINGLE_FILE_MAX_BYTES=64MiB 限制；验证发现 Android WebView 经内核 HTTP/1.1 代理发送 ReadableStream 请求体会直接 TypeError: Failed to fetch，而 Blob 请求体可正常透传，因此改用 4MB 分片读取共享存储、逐片组装 Blob 后经内核代理上传；复核 Syncthing 本地 3875bc416 与远端 738262989、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移未覆盖提交",
            "实现：src/api/search-service.ts 的 LocalHttpRequestBody 支持 Blob（浏览器/移动端代理直接交由 fetch 透传，桌面 Node 仍走直连；旧版内核代理仍明确拒绝二进制上传）；localSendRawRequest 的 body 扩展 Blob；新增 lanTempCreateRangeBlob（4MB 分片顺序读取、每块精确长度校验、逐片独立 Blob 避免整文件同时驻留 JS ArrayBuffer、增量 onBytes、取消/中止检查，空文件不读取）；移动端 shared:// HTTP 源在 localSendUploadEntry 中改走该 Blob 上传，不再整读进内存，也不受 64MiB 限制；HTTPS 第三方互传、内存虚拟文件与其他非共享源保持原有路径与限制",
            "超时与进度：移动端大文件 Blob 上传超时改为 120s + 每 MiB 1s，避免大文件被固定 120s 截断，仍受上传取消/中止信号控制；分片读取进度按增量累计到上传字节统计与速率/进度显示；共享文件中途被截短或读取失败时按源文件读取错误中止上传，不发送错误长度数据",
            "测试：新增 lanTempMobileUpload0816ForTestHook 两端各 10 项（shared_blob_reads_sequential_chunks_exact_size、shared_blob_reports_delta_progress、shared_blob_short_read_reports_error、shared_blob_aborted_before_start_errors、shared_blob_aborted_midway_stops_reads、shared_blob_read_error_stops_further_reads、shared_blob_empty_file_skips_reads、mobile_large_shared_http_is_blob_eligible、mobile_blob_excludes_memory_native_tls_disk、mobile_blob_timeout_scales_with_size）",
            "端到端与交付：新增 lanTempLocalSendBlob0816E2EForTestHook 真实调用生产 localSendUploadEntry 上传 65MiB 到 mock LocalSend /upload——桌面端走 Node 流式直连，Android 模拟器走 shared://Download/syfe-0816-big.bin 4MB 分片读取 + Blob 经内核代理上传，接收端校验精确字节数与 SHA-256；全部改动并入现有 src/，未新增模块目录或独立插件，不编辑 .sy 文件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.815",
        title: "路径与忽略规则 Unicode 规范化对齐 Go 表",
        body: [
            "参考 Syncthing lib/fs/folding.go 的 normalize/NFC 路径与 golang.org/x/text/unicode/norm（Go 1.26.4 本地模块表）：当前 V8 的 Unicode 表较新，直接 String.prototype.normalize 与 Syncthing 在三类字符上不一致——20 个较新预组合字符（U+105C9/105E4、U+11383/11385/1138E/11391、U+113C5/113C7/113C8、U+16121–16128、U+16D68–16D6A）Go 保持原子不分解且不会由组件合成，JS 会分解/合成；57 个较新组合标记在 Go 中为未知 ccc=0 起始符而 JS 按新组合类重排；这些预组合字符的 6 个基字符（U+105D2/105DA、U+11382/11384/1138B/11390）在 Go 中没有合成关系；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "审计：逐个比对全部 1,112,064 个 Unicode 标量码点，单码点 NFC/NFD 有 20 处差异；用全部 2,543 个 JS 组合标记探测得到 57 个 ccc/重排差异；对 62,000 条多字符组合与 30,000 条含差异字符/基字符/PUA 的随机字符串对 Go norm.NFC/NFD oracle 差分，修复前在 105D2+0307 合成 105C9、105C9 被 NFD 分解、105D2+0316+0307 顺序错误、a+1AE3+0301 重排、113C2+113C2 合成 113C5 等场景均与 Go 不同",
            "实现：src/api/lan-sync.ts 新增 lanSyncGoUnicodeNormalize(text, form)：用私有区占位序列（ESC U+E000 输入转义加倍，占位码 U+E001+i）保护全部 20 个预组合字符、57 个组合标记与 6 个基字符后调用 JS normalize，NFC 下把 JS 由普通组件新合成的预组合字符拆回规范分解序列，再还原占位符；占位序列对用户输入的 U+E000/U+E001 等私有区字符完全可逆不冲突",
            "接入：lanSyncFoldPath 的两次 NFC、normalizeLanIgnoreUnicode 的平台原生 NFC/NFD、扫描自动规范化 autoNormalize 的条目名归一全部改用该 Go 兼容封装；原有 µ→μ 与 55 个较新大小写码点保持原样逻辑不变，常规字符/组合字符/Hangul/旧预组合字符行为不变，仅修正与 Go 表不一致的上述字符",
            "测试钩子与验证：新增 lanSyncGoUnicode0815ForTestHook（两端各 10 项：new_precomposed_char_stays_atomic、new_component_pair_not_composed、dotted_new_base_stays_decomposed_in_canonical_order、divergent_mark_treated_as_go_starter、multiple_new_precomposed_chars_stay_atomic、legacy_and_hangul_normalization_preserved、literal_pua_escape_and_placeholder_preserved、escaped_protected_chars_mix_roundtrip、path_fold_uses_go_normalization_tables、ignore_unicode_native_forms_use_go_tables）；实际源码提取实现对全部 1,112,064 单码点 NFC/NFD、62,000 多字符、30,000 随机字符串对 Go oracle 均 0 差异，lanSyncFoldPath 25,001 条随机字符串对 Go fs.UnicodeLowercaseNormalized 0 差异；全部改动并入现有 src/，未新增模块目录或独立插件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.814",
        title: "扩展属性过滤器非空条目默认拒绝语义对齐",
        body: [
            "参考 Syncthing lib/config/folderconfiguration.go 的 XattrFilter.Permit 与 config_test.go TestXattrFilter：len(Entries)==0 才默认放行；只要配置了任意条目（哪怕 match 为空串、含控制字符、超过 255 或 path.Match 语法非法）就进入默认拒绝，循环里 path.Match 的匹配错误被忽略、继续尝试后续条目；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "审计：normalizeLanSyncXattrFilter 此前会丢弃空 match、含 NUL/控制字符、超过 255 字符的条目，若过滤器仅含这类条目会被清成空列表并放行全部扩展属性（如 entries:[{match:\"\",permit:true}] 旧行为返回 true，而 Syncthing 为默认拒绝 false）；用 50,000 组随机 XattrFilter 条目×属性名对 Go oracle（path.Match + len==0 默认放行）差分覆盖空串、非法字符类、反向区间、尾随转义、NUL、300 字符长模式、emoji 与斜杠",
            "实现：src/api/lan-sync.ts 的 normalizeLanSyncXattrFilter 对所有对象形态且 match 为字符串、permit 为布尔值的条目原样保留（不再按空串/长度/控制字符过滤）；lanSyncXattrFilterPermit 继续只在真正空条目时放行，非空时按首条匹配决定并忽略非法 glob 错误继续向后匹配；默认单条/总大小限制不变",
            "行为：常规 user.*/security.* 白名单、黑名单优先与默认拒绝保持不变；仅含空 match 或非法 glob 的过滤器现在保持默认拒绝，不再误放行全部属性；仅含超长/控制字符条目时保留条目并参与首条匹配；非对象或缺字段的畸形配置仍宽松跳过，缺失/空数组配置仍放行全部",
            "测试钩子与范围：新增 lanSyncXattrFilterEntries0814ForTestHook（两端各 10 项：empty_match_entry_still_counts_for_default_deny、empty_match_deny_entry_still_counts、invalid_glob_counts_and_falls_through、nul_match_entry_preserved_and_denies、overlong_match_entry_preserved_not_truncated、overlong_deny_entry_still_matches_before_wildcard、normal_first_match_wins_preserved、normal_allowlist_default_deny_preserved、truly_empty_or_missing_entries_allow_all、malformed_entries_skipped_but_valid_false_entry_counts）；修复后 50,000 组差分 0 差异且规范化条目数与原条目数一致；全部改动并入现有 src/，未新增模块目录或独立插件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.813",
        title: "路径 Unicode 折叠精确对齐 Go 表（µ→μ 与较新码点保持原样）",
        body: [
            "参考 Syncthing lib/fs/folding.go UnicodeLowercaseNormalized / toLowerUnicode 与 folding_test.go：U+00B5 微符号不在 Latin-1 直接小写分支中，会经 To(UpperCase)→To(LowerCase) 折叠为希腊小写 μ（U+03BC），与 Μ/μ 归为同一路径键；Go 当前 unicode 表未收录的 55 个较新码点（U+1C89、U+A7CB/A7CC/A7CE/A7D2/A7D4/A7DA/A7DC、U+10D50–U+10D65、U+16EA0–U+16EB8）在 Syncthing 路径折叠中保持原码点不变；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "审计：用本机 Go 1.26.4 的 fs.UnicodeLowercaseNormalized 对全部 Unicode 标量码点差分，修复前有 56 处差异（U+00B5 折叠结果不同 + 55 个码点被当前 V8 过度小写）；另对 20,001 条含组合字符、NFD/NFC、希腊/土耳其/连字/辅助平面的随机字符串差分",
            "实现：src/api/lan-sync.ts 的 lanSyncFoldPath 在 Latin-1 分支把 U+00B5 映射为 \\u03bc，并在非 ASCII 分支对 goLowerKeptUnchangedInJs(cp) 的 55 个码点保持原样（复用忽略规则已有的 Go 表差异清单）；NFC/NFD 规范化、İ / I\\u0307 → i、ß 不展开、大小写冲突检测键与内部路径检查语义保持",
            "行为：µ.txt、Μ.txt、μ.txt 折叠为同一键 μ.txt（仍与 ASCII m 区分）；U+1C89/U+A7CB 等 55 个较新码点不再被 V8 新表改写为小写，从而不与未映射的小写码点混同；既有 İI / I\\u0307I → ii、A\\u0308 → ä、Reichwaldstraße、ὈΔΥΣΣΕΎΣ、开尔文符号 \\u212A → k 保持",
            "测试钩子与范围：新增 lanSyncFoldUnicode0813ForTestHook（两端各 10 项：micro_sign_folds_to_greek_mu、micro_sign_matches_capital_mu_path、micro_sign_remains_distinct_from_ascii_m、new_latin_cyrillic_uppercase_kept_unchanged、new_latin_cyrillic_lowercase_stays_distinct、garay_new_case_pairs_kept_unchanged、garay_lowercase_stays_distinct、bhaiksuki_new_case_pairs_kept_unchanged、bhaiksuki_lowercase_stays_distinct、existing_unicode_fold_cases_and_nfc_preserved）；修复后全码点与随机字符串对 Go oracle 均 0 差异；全部改动并入现有 src/，未新增模块目录或独立插件，局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.812",
        title: "忽略规则 #include 前导斜杠路径与循环/重复包含语义对齐",
        body: [
            "- 参考 Syncthing parseIgnoreFile / loadParseIncludeFile：filepath.Join(baseDir, includeRel) 会把前导斜杠 \`/sub/extra\` 清洗为当前目录下相对路径，而非直接判越界；循环守卫由 linesSeen 先按原始行去重（根 .stignore 不预先记入 cd.Remember，重复 #include 行静默跳过），只有不同写法的重复包含才报 multiple include；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 normalizeStignoreIncludePath 允许前导斜杠并拼到当前 .stignore 所在目录下（保留盘符与 .. 越界安全守卫）；loadStignoreInto 不再把根 .stignore 记入 state.files，只对 #include 文件做重复记录守卫，相同原始行仍由 state.lines 去重",
            "- 行为：根 \`#include /sub/extra\` 读取 sub/extra、嵌套 dir/extra 内 \`#include /x\` 读取 dir/x；\`#include sub\` 与 sub 内 \`#include .stignore\` 形成的循环按 linesSeen 静默结束并保留之前的 root_rule/sub_rule；不同写法 \`#include ./sub\` 仍按 multiple include 原子失败并清空全部规则；重复相同 #include 行只读一次；C:\\ 盘符与 ../ 越界守卫保持",
            "- 测试钩子：新增 lanSyncStignoreIncludeCycleAbsolute0812ForTestHook（两端各 10 项：normalize_leading_slash_root_join、normalize_leading_slash_nested_and_multiple、normalize_drive_guard_still_preserved、normalize_parent_escape_guard_still_preserved、inspect_leading_slash_include_root、inspect_leading_slash_include_nested、inspect_simple_include_cycle_dedupes_same_lines、inspect_include_cycle_keeps_patterns_before_cycle、inspect_reinclude_different_raw_path_errors_atomically、inspect_duplicate_include_same_raw_line_skips）；同步更新 0787 守卫断言不再要求前导斜杠被拒绝；以 Go ignore oracle（真实临时目录 .stignore Load）核对 include/escape 行为",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.811",
        title: "忽略规则全形态启用 calmh/glob 精确匹配（对齐 BTree 多字节路径偏移）",
        body: [
            "- 参考 Syncthing 使用的 calmh/glob（除空花括号 Nothing 特例外，BTree.offsetLimit 还会把 rune 长度直接当字节偏移，使含 Super(**) 的匹配树在中文/emoji 等非 ASCII 嵌套路径上对 `?`、字符类等产生与普通正则不同的结果）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 compileLanIgnoreRules 对所有 cmCompile 成功的规则形态统一写入 LanIgnoreRule.fallbackTests 并优先执行，正则仅在 cmCompile 异常时兜底；matchLanIgnoreRules 保持规则顺序首条命中、deletable 与 canSkipDir 语义",
            "- 行为与兼容：`?` / `[!a]` 在嵌套 `a b/é`、`a b/😀` 等路径上不再误命中（与 Go 行为一致），顶层单字符 `é`/`😀` 仍命中；`**/*.txt` 匹配 `测试/文件.txt`、`a/**/b` 匹配 `a/é/b`、多行规则首条命中与 `(?d)` 可删除标记保持；普通 ASCII、花括号、转义、`(?i)`、`#include`/`#escape` 与解析错误语义全部保持",
            "- 测试钩子：新增 lanSyncIgnoreExactGlob0811ForTestHook（两端各 10 项：question_after_super_rejects_multibyte_leaf、question_after_super_keeps_ascii_leaf、question_top_level_matches_multibyte、class_after_super_rejects_multibyte_leaf、class_after_super_keeps_ascii_leaf、class_top_level_matches_multibyte、globstar_prefix_suffix_matches_multibyte_path、globstar_middle_segment_matches_multibyte_dir、multiline_rules_first_match_with_multibyte_path、deletable_question_keeps_flag_and_exact_leaf）；另用本机 Go 1.26.4 + Syncthing ignore oracle 对 2106 组多行/前缀/转义/Unicode 模式×106 条 ASCII/中文/emoji 路径（224165 次匹配）差分核对 0 差异（修复前 70 组模式 376 处差异）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.810",
        title: "忽略规则 calmh/glob 空花括号与空匹配器精确语义对齐",
        body: [
            "- 参考 Syncthing 使用的 calmh/glob（空花括号 `{}` / `{,}` / 混合空备选 `{a,}` 与 minimizeTreeAnyOf 公共前后缀约简产生 Nothing；Row.matchAll 遇到零长 matcher 会吞掉剩余串、BTree.offsetLimit 把 rune 长度当字节偏移、Row.Index 需末尾定长后缀、Super/Any 与动态 AnyOf 组合存在最小长度约束）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "- 实现：在 src/api/lan-sync.ts 内部按 Go 源码逐函数移植 calmh/glob 的词法/语法/编译器与全部 matcher（Text/Any/Super/Single/List/Range/Nothing/AnyOf/EveryOf/Row/BTree/Min/Max/Contains/Prefix/Suffix/PrefixSuffix/PrefixAny/SuffixAny）；仅当编译结果包含 Nothing（含约简产生的空 AnyOf）时启用精确回退，普通模式仍走现有正则快路径；LanIgnoreRule 增加 fallbackTests 并在匹配阶段与 regexes 一起按规则顺序测试",
            "- 行为与兼容：`a{}` 仅匹配 basename 精确 `a`、不命中目录内容；`a**{}`、`**{}`、`a**{}b` 永不匹配；`a{}**` 仅匹配精确 `a` 及其目录子树（不命中 `aa`）；`{}**a` 要求非空前缀后接 `a`，`a{}**b` 精确匹配 `ab` 后缀，`a**{}**b` 要求 `a` 与 `b` 间有非空段；`a**{a,}`、`a**{,a}` 要求 `a` 后至少一个字符；`{}**` 匹配任意非空路径；普通通配、`?`、字符类、花括号、转义、`(?d)`、`(?i)`、`!` 取反、`#include`/`#escape`、平台 Unicode/大小写与解析错误语义全部保持",
            "- 测试钩子：新增 lanSyncIgnoreEmptyBrace0810ForTestHook（两端各 10 项：empty_brace_trailing_row_matches_exact_basename、empty_brace_after_globstar_never_matches、empty_brace_before_globstar_is_exact_row、leading_empty_brace_globstar_requires_nonempty_prefix、empty_brace_between_globstar_and_suffix_never_matches、empty_brace_row_exact_before_globstar_and_suffix、mixed_empty_alternative_after_globstar_requires_one_char、middle_empty_brace_between_globstars、empty_brace_after_globstar_with_trailing_globstar、empty_brace_combined_with_globstar_minimal_length）；另以本机 Go 1.26.4 + Syncthing ignore oracle 对 64 组空花括号模式×33 条规范化路径与 420 组随机模式×90 条路径差分核对无剩余语义差异",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.809",
        title: "忽略规则 calmh/glob 单备选花括号与 Row 粘合编译语义对齐",
        body: [
            "- 参考 Syncthing 使用的 calmh/glob（lexer 星号两两配对为 Super、奇数尾部 `*` 为 Any；compileTreeChildren 将单备选 AnyOf 还原为 Text；optimizeMatcher 仅在整侧为单个 Text matcher 时生成 PrefixSuffix 重叠检查；minimizeMatchers 中连续定长 matcher 的 Row 粘合 token 数超过 `Any+?` 时抢走 Single，留下 BTree(Super, nil, Any) 非空约束）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 stignoreGlobSimplePrefixSuffix 改为按两侧 matcher token 计数，仅接受独占整侧的单个纯字面/单备选纯字面花括号 token（`a**{a}`、`{a}**a`、`{a}**{a}`、`a****{a}` 走 PrefixSuffix 重叠），不再把相邻文本或两个花括号合并；新增 stignoreGlobDecodeSimpleBraceLiteral、stignoreGlobSplitAnyOf、stignoreGlobStaticRuneLength、stignoreGlobStaticMatcherTokensAfter、stignoreGlobRowStealsSingleAfterOddStars；globToRegExpSource 对奇数个（>=3）`*` 后接 `?` 时，仅当连续 k 个 `?` 之后还有 m>=2 个定长 token 才按 Row 抢粘输出 `[\\s\\S]+`，否则保持 `[\\s\\S]*`",
            "- 行为与兼容：`a**{a}` 命中 `a`/`aa`/`a/x/a`、不命中 `a/x/b`，`{a}**a`、`{a}**{a}`、`a****{a}` 命中 `a`；`a{a}**a`、`a**{a}a`、`a**{a}{a}` 不命中 `aa` 而命中 `aaa`；`***?[ab]/**`、`***?[a-z]/**`、`***?[!x]/**`、`***?{a}/**`、`***?{a,b}/**`、`***?a[bc]/**` 不误命中 `aa/a` 但命中 `xaa/a`；`***?a/**` 仍命中 `aa/a`，`***??/**` 连续 `?` 与 Any 粘合 token 数打平时仍命中 `aa/a`，`****?[ab]/**` 保持命中、`*****?[ab]/**` 走独立最小长度；普通通配、`?`、字符类、花括号、转义、`(?d)`、`(?i)`、`!` 取反、`#include`/`#escape`、平台 Unicode/大小写与解析错误语义全部保持",
            "- 测试钩子：新增 lanSyncIgnoreGlobstar0809ForTestHook（两端各 10 项：single_alt_brace_prefix_suffix_overlap、single_alt_brace_not_merged_with_adjacent_token、odd_star_question_class_row_steals_any、odd_star_question_brace_row_steals_any、odd_star_question_every_glue_tie、odd_star_question_nested_segment_row、odd_star_question_with_literal_prefix、single_alt_brace_escaped_and_other_forms、regression_normal_globstar_patterns、single_alt_brace_rule_metadata）；另以本机 Go 1.26.4 + Syncthing ignore oracle 对 4301/6036/450 组扩展模式与路径差分核对无剩余语义差异",
            "- 修复：更新说明内联 Markdown 渲染先提取行内代码再处理加粗，代码片段中的 `a**{a}` 等通配符不再被误当作加粗标记吞掉星号",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.808",
        title: "忽略规则 calmh/glob 通配编译语义对齐（Super 中间段与 PrefixSuffix 重叠）",
        body: [
            "- 参考 Syncthing 使用的 calmh/glob（lexer 任意位置连续 `**` 为 Super，后跟 `/` 是普通 Text；compiler.optimizeMatcher 将 Text+Super+Text 优化为 PrefixSuffix 独立前后缀匹配且允许重叠；glueMatchersAsEvery 合并连续 Super；Super+Any 无法 glue 时 BTree(Super, nil, Any) 要求至少一个任意字符）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 新增 `stignoreGlobSimplePrefixSuffix` 识别「字面文本 + 连续偶数个 `*`（合并为单个 Super）+ 字面文本」并输出允许前后缀重叠的正则；`globToRegExpSource` 删除原先把中间 `**/` 吞成 `(?:.*/)?` 的分支（任意 `**` 不再吞后随 `/`，修复 `a/**/b/**` 误命中 `a/b/c`、`**/a/**/b` 误命中 `x/a/b` 等过度忽略），按连续 `*` 数量输出：`[^/]*`（单个 `*`）、`[\\s\\S]*`（偶数个 `*` 合并 Super）、`[\\s\\S]+`（奇数个 `>=3` 为 Super+Any 至少一字符，后接 `?` 时由 Single 保证最小长度）",
            "- 行为与兼容：`a/**/b` 继续命中 `a/b`、`a/x/b`、`a/x/y/b`（PrefixSuffix 重叠）但不命中 `a/b/c`、`a/xb`、`x/a/b`；`a/**/b/**` 只命中真实中间段后的子路径；`**/a/**/b` 原始规则只命中 `x/a/x/b`，现有 parseIgnoreFile 开头 `**/` 补充规则语义保留；`a****b` 等同 `a**b` 命中 `ab` 并支持同字符前缀后缀重叠 `a****a` 命中 `a`；`a***b` 不命中 `ab`、`***b` 不命中 `a`/`b`；普通 `*`、`?`、字符类、花括号、转义、`(?d)`、`(?i)`、`!` 取反、`#include`/`#escape`、解析错误原子清空与平台 Unicode/大小写语义全部保持",
            "- 测试钩子：新增 `lanSyncIgnoreGlobstar0808ForTestHook`（两端各 10 项：mid_globstar_prefix_suffix_overlap、trailing_globstar_requires_real_segment、leading_globstar_not_zero_folder_for_mid、mid_globstar_prefix_suffix_long_suffix、mid_globstar_followed_by_single_star、double_super_glues_to_single_prefix_suffix、super_plus_any_requires_one_char、super_any_and_single_min_length、super_any_before_literal_slash、leading_suffix_and_trailing_prefix_standard）；另以本机 Go 1.26.4 + Syncthing ignore oracle 对 2798 个通配模式×345 条路径做差分核对无剩余语义差异",
            "- 修复：更新说明内联 Markdown 渲染先提取行内代码再处理加粗，代码片段中的 `a**{a}` 等通配符不再被误当作加粗标记吞掉星号",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.807",
        title: "忽略规则原生 Unicode 归一 iOS NFD 与平台透传语义对齐",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 nativeUnicodeNorm（build.IsDarwin || build.IsIOS 返回 norm.NFD，其它平台返回 norm.NFC）与 parseLine（剥离 !/(?i)/(?d) 前缀和大小写折叠前先对整行调用 nativeUnicodeNorm）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 normalizeLanIgnoreUnicode 将 ios 与 darwin 一并视为 NFD 平台（修复此前仅 darwin 分支为 NFD、iOS 误用 NFC 的缺口）；validateLanStignoreRuleLine 与 compileLanIgnoreRules 调用 normalizeLanIgnoreUnicode 时显式透传可选 platform 参数（此前规则归一总按宿主平台，显式 darwin/ios 在非 NFD 宿主上会按 NFC 编译规则而路径按 NFD 匹配）；匹配路径归一继续使用 platform，raw 仍保留输入原始规则文本；同步调整 0.6.589 钩子 expectedDefault 在 ios 宿主按 NFD 断言",
            "- 行为与兼容：Windows/Linux/Android 保持 NFC，macOS 与 iOS 统一 NFD；显式 platform 为 darwin/ios 时 NFC 的 café 与 NFD 的 cafe+组合重音相互匹配，iOS 下大写 CAFÉ.TXT 先 NFD 再 Go simple lower 仍匹配分解小写路径，! 取反与尾部斜杠目录规则同样按目标平台归一，校验按目标平台折叠大小写（[Z-a] 在 ios 报下降范围、[é-ê] 经 NFD 后仍合法）；既有普通匹配、首条命中、(?d)、CanSkipDir、临时/内部路径、解析错误原子清空与平台大小写折叠全部保持",
            "- 测试钩子：新增 lanSyncIgnoreNativeUnicode0807ForTestHook（两端各 10 项：ios_and_darwin_normalize_to_nfd、windows_linux_android_normalize_to_nfc、ios_rule_matches_both_decompositions、explicit_darwin_overrides_host_nfc_for_rules、ios_decomposed_rule_matches_composed_path、ios_casefold_applies_after_nfd_normalization、ios_negation_and_directory_rule_use_nfd、validation_accepts_platform_parameter_and_foldcase、summary_preserves_raw_and_cache_isolated_across_platforms、host_default_and_explicit_platform_normalization）",
            "- 修复：更新说明内联 Markdown 渲染先提取行内代码再处理加粗，代码片段中的 `a**{a}` 等通配符不再被误当作加粗标记吞掉星号",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.806",
        title: "忽略规则解析错误原子清空全部规则语义对齐",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseIgnoreFile/Matcher.parseLocked（任意模式、#include、#escape 解析错误均 return lines, nil, err，Matcher.parseLocked 写入 m.lines 后以 nil patterns 更新 curHash/m.patterns，Patterns() 为空且 Match 因 len(patterns)==0 返回 NotIgnored；Lines() 仍保留已扫描的裁剪行）；只读 Go overlay 探针实测合法规则后出现 [z-a]、空 !、缺失 #include 时均返回错误、patterns=[]、match_good=false，重新加载合法文件后 patterns 恢复；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 inspectLanStignore 在 loadStignoreInto 捕获任意解析/读取/include/#escape 错误时返回 patterns: []（原子丢弃已收集规则），raw 仍保留根目录 .stignore 原文；loadLanStignoreRules 告警改为「解析 .stignore 失败，整份忽略规则本次不生效」并返回空规则串，同步任务本轮不再应用该任务的 .stignore 规则；根文件不存在仍返回 exists=false/空规则无错误，修复非法规则后重新读取可恢复全部规则",
            "- 行为与兼容：模式语法错误、空 !/(?i)/(?d) 前缀、#escape 格式/顺序错误、缺失/越界/重复/循环 #include、被包含文件内错误都会丢弃外层与此前已展开的全部规则，不再保留坏 include 之前的半份规则；#include 引入的模式之后仍允许 #escape（对齐上游 len(patterns)-includedPatterns 计数）；同步调整 0.6.798 钩子 invalid_line_reports_line_number_and_discards_patterns 与 0.6.522 钩子坏 include 断言（expanded 为空）；普通合法 .stignore、#include 展开、glob 匹配、首条命中、临时/内部路径自动忽略全部保持",
            "- 测试钩子：新增 lanSyncIgnoreParseErrorAtomic0806ForTestHook（两端各 10 项：syntax_error_discards_all_patterns_and_keeps_raw、bad_first_line_discards_following_valid_rules、missing_pattern_error_discards_prior_patterns、missing_include_discards_prior_patterns、nested_include_error_discards_outer_and_earlier_include、duplicate_include_error_discards_collected_patterns、escape_after_pattern_discards_prior_patterns、escape_after_included_patterns_still_allowed、reload_invalid_clears_previous_then_recovers、load_rules_returns_empty_on_error_and_full_rules_on_success）",
            "- 修复：更新说明内联 Markdown 渲染先提取行内代码再处理加粗，代码片段中的 `a**{a}` 等通配符不再被误当作加粗标记吞掉星号",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.805",
        title: "忽略规则平台默认大小写折叠语义对齐",
        body: [
            "- 参考 Syncthing lib/ignore/ignoreresult/ignoreresult_foldcase.go（//go:build windows || darwin || ios 时 Ignored = ignoreBit | foldCaseBit）与 ignoreresult_nofoldcase.go（其它平台 Ignored = ignoreBit），以及 lib/ignore/ignore.go parseLine（result 以 Ignored 初始化、IsCaseFolded 时用 strings.ToLower 小写模式并保留 raw）与 Matcher.Match（按规则 IsCaseFolded 使用小写路径匹配）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 新增 stignoreHostPlatform 与 lanIgnorePlatformFoldsCaseByDefault（win32/darwin/ios 默认折叠），isStignoreWindowsHost 复用平台解析；compileLanIgnoreRules 在显式 (?i) 或平台默认折叠时对模式执行 goStringsToLower 并把 caseFolded 写入每条 LanIgnoreRule；validateLanStignoreRuleLine 同步按平台默认折叠校验（Windows 上 [Z-a] 先折叠为 [z-a] 再按下降范围报错）；matchLanIgnoreRules 复用规则 caseFolded 对路径 simple lower 后匹配；listLanIgnoreRuleSummaries 保留原始规则文本",
            "- 行为与兼容：Windows 桌面与 macOS/iOS 未写 (?i) 的 *.TXT、Foo、/Root/File、!KEEP.log、(?d)Cache 等均默认大小写不敏感，首条命中、deletable、CanSkipDir 语义保持；Linux/Android 保持大小写敏感，仅显式 (?i) 折叠；显式 (?i) 只影响本条规则不泄漏到其它规则；compileSyncthingIgnoreDetail/compileSyncthingIgnore/inspectLanIgnorePath/listLanIgnoreRuleSummaries 增加可选 platform 参数，匹配器缓存键包含平台，避免同一规则文本跨平台串用；既有忽略规则加载/扫描/匹配、XattrFilter、临时与内部路径自动忽略全部保持",
            "- 测试钩子：新增 lanSyncIgnoreAutoCaseFold0805ForTestHook（两端各 10 项：windows_default_case_insensitive、posix_default_case_sensitive、darwin_and_ios_default_case_insensitive、explicit_casefold_and_platform_cache_isolated、negated_rule_uses_platform_casefold、deletable_and_skipdir_with_default_casefold、unicode_simple_lower_automatic、anchored_and_nested_windows_default_casefold、validation_uses_platform_default_casefold、host_platform_default_and_raw_summary）；同步调整 lanSyncIgnoreCaseFold0792ForTest 的 casefold_does_not_leak_to_next_line 按宿主平台默认折叠断言（Windows 折叠 / Android 敏感）",
            "- 修复：更新说明内联 Markdown 渲染先提取行内代码再处理加粗，代码片段中的 `a**{a}` 等通配符不再被误当作加粗标记吞掉星号",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.804",
        title: "可删除忽略标记 (?d) 匹配语义对齐",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go parseLine（(?d) 前缀 Pattern.result.WithDeletable，与 ! / (?i) 可任意顺序且每种只解析一次）、Matcher.Match（首条命中返回 result，临时/内部返回 IgnoreAndSkip 不带 deletable）及 ignoreresult.R.IsDeletable（仅 Ignored 且 deletable bit 为 true）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 LanIgnoreRule 与 LanIgnorePathMatch 新增 deletable；compileLanIgnoreRules 解析 (?d) 前缀并记录 deletable（仅非取反规则置位）；matchLanIgnoreRules 在首条命中且忽略时返回 deletable=true，取反、未命中、临时/内部路径与根路径均返回 false；inspectLanIgnorePath 透出 deletable；src/api/lan-sync-ignores.ts 的路径测试结果与提示文案显示可随目录删除标记",
            "- 行为与兼容：(?d)foo、(?d)//(?i) 任意顺序前缀命中返回 ignored=true、deletable=true 且可剪枝；!(?d)keep 不忽略且 deletable=false；(?d) 规则排在被 ! 规则取反之前时首条命中仍返回 deletable=true；根锚定 (?d)/rootfile 只命中根路径；重复 (?d) 前缀仅解析一次，第二个按字面模式；临时路径与内部路径即使匹配 (?d)** 也保持 deletable=false；不含 (?d) 的忽略规则 deletable=false；既有首条命中、CanSkipDir、内部/临时路径分支全部保持",
            "- 测试钩子：新增 lanSyncIgnoreDeletable0804ForTestHook（两端各 10 项：deletable_ignored_rule_marks_result、deletable_plain_pattern_covers_name_and_subtree、deletable_and_case_prefix_any_order、negated_deletable_rule_is_not_deletable、first_match_determines_deletable_flag、anchored_deletable_rule_only_root_entry、ignored_without_deletable_prefix_is_not_deletable、duplicate_deletable_prefix_and_missing_pattern、internal_and_temporary_paths_never_deletable、deletable_matches_ignored_flags_only）",
            "- 测试稳定性：将 0.6.687 写路径异步让出测试的模拟 open 延迟由 15ms 提高到 80ms，将 0.6.689 共享下载可读性/打开异步让出测试的模拟 realpath/stat/open 延迟由 12/12/30ms 提高到 80ms，保持 ticks >= 3 断言不变，避免 Windows 计时器粒度导致抖动",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、XattrFilter、临时文件自动忽略、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.803",
        title: "尾部斜杠与开头双星斜杠忽略规则对齐",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go parseIgnoreFile（尾部斜杠展开）与 parseLine（根锚定、双星斜杠前缀模式生成）、Matcher.Match 及 gobwas/glob 词法语义；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 compileLanIgnoreRules 先按 parseIgnoreFile 把尾部斜杠展开为 /**，再判定根锚定并保留根斜杠与根否定斜杠规则；移除仅按目录匹配双星尾斜杠的特判，复刻 parseLine 对未锚定双星斜杠前缀的自身、去前缀剩余与 /** 子树 forms；globToRegExpSource 仅在模式开头让双星斜杠要求实际目录分隔符，中部双星斜杠仍允许零层目录",
            "- 行为与兼容：根斜杠规则忽略全部路径并允许剪枝，根否定斜杠取消忽略全部路径；双星尾斜杠与否定双星尾斜杠经双星双斜杠展开匹配全部路径；根锚定双星斜杠尾斜杠仅匹配含目录层级的路径；根锚定双星斜杠前缀只命中嵌套层级，未锚定双星斜杠前缀额外生成去前缀形式覆盖顶层；普通尾部斜杠规则、根锚定尾部斜杠、首条命中、CanSkipDir、内部路径与临时文件分支全部保持",
            "- 测试钩子：新增 lanSyncIgnoreTrailingSlash0803ForTestHook（两端各 10 项：root_slash_ignores_all_paths_and_skips、root_negated_slash_unignores_all_paths、double_globstar_trailing_expands_to_match_all、root_double_globstar_slash_only_matches_nested、unanchored_globstar_prefix_expands_plain_forms、anchored_globstar_prefix_requires_nested、trailing_slash_table_matches_syncthing、globstar_prefix_trailing_slash_matches_subtree_only、first_match_order_with_root_rules、mid_globstar_optional_and_edge_rules_validate）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、XattrFilter、临时文件自动忽略、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.802",
        title: "内部路径与临时文件分支对齐",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go Matcher.Match（fs.IsTemporary / fs.IsInternal 前置返回 IgnoreAndSkip）、lib/fs/tempname.go IsTemporary（filepath.Base）与 lib/fs/filesystem.go IsInternal（internals 列表与 IsParent）；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 matchLanIgnoreRules 在临时文件分支后新增内部路径自动忽略分支，根目录 .stignore/.stfolder/.stversions 及其后代与插件内部目录 .siyuan/.lansync-versions 始终 IgnoreAndSkip 且不受规则顺序或 ! 例外覆盖；isLanSyncSyncthingTemporaryRel 与 isLanSyncInternalRel 支持可选 platform 并按平台识别反斜杠，仅 Windows 把反斜杠视作目录分隔符；根 .stignore 的后代路径同样归入内部路径，子目录同名文件仍按普通路径处理",
            "- 行为与兼容：Windows 上 dir\\~syncthing~a.tmp 与 .stfolder\\marker 仍自动忽略；POSIX（macOS/Linux/Android）上反斜杠是普通文件名字符，dir\\~syncthing~a.tmp 与 .stfolder\\marker 不再误判为临时或内部路径；根路径 . 与空路径保持不忽略，内部路径不可被 ! 规则重新包含",
            "- 测试钩子：新增 lanSyncIgnoreInternalTemp0802ForTestHook（两端各 10 项：syncthing_internal_root_paths_ignored、syncthing_internal_descendants_ignored、internal_check_case_insensitive、internal_paths_respect_platform_separator、temporary_paths_respect_platform_separator、dot_and_empty_paths_not_treated_as_internal、internal_auto_ignore_cannot_be_negated、plugin_internal_dirs_ignored_by_matcher、internal_and_temp_helpers_platform_aware、non_internal_similar_names_not_ignored）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、XattrFilter、临时文件自动忽略、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.801",
        title: "忽略规则路径分隔符与根路径对齐",
        body: [
            "- 参考 Syncthing lib/ignore Matcher.Match（filepath.ToSlash 随平台转换反斜杠、根路径 \".\" 直接在规则匹配前返回 NotIgnored）与 lib/ignore/parseIgnoreFile / lib/fs：复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 matchLanIgnoreRules 新增可选 platform 参数：只有 Windows 平台先把反斜杠转成路径分隔符，POSIX（macOS/Linux/Android）保留反斜杠作为普通文件名字符；规范化后的相对路径为 \".\" 时在临时文件与规则匹配前直接返回 ignored=false、matched=null、canSkipDir=false；平台可选参数同时传给原生 Unicode 归一（NFC/NFD）；isStignoreWindowsHost 支持显式 platform 便于跨平台测试",
            "- 行为与兼容：规则 *、**/*、. 不再忽略根路径 .；POSIX 上文件 a\\b 不再被 a/b 规则命中、? 可匹配反斜杠字符，Windows 上 a\\b 仍按 a/b 匹配；docs 与 dir/ 子树规则在 Windows 命中 docs\\sub\\a.txt，在 POSIX 不把反斜杠拆层；既有首条命中、CanSkipDir、临时文件自动忽略、Unicode 归一、花括号备选与正常相对路径/取反规则保持",
            "- 测试钩子：新增 lanSyncIgnorePathPlatform0801ForTestHook（两端各 10 项：root_dot_never_ignored_by_rules、root_dot_inspect_and_can_skip_dir、posix_backslash_is_not_path_separator_for_match、windows_backslash_is_converted_to_slash_for_match、single_wildcard_treats_backslash_per_platform、darwin_uses_posix_separator_semantics、default_platform_uses_host_windows_detection、platform_override_keeps_native_unicode_normalization、subtree_and_trailing_slash_rules_follow_platform、relative_matches_and_negation_unaffected_by_dot_guard）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、XattrFilter、临时文件自动忽略、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.800",
        title: "对齐 gobwas/glob 花括号备选解析",
        body: [
            "- 参考 Syncthing lib/ignore 使用的 github.com/gobwas/glob（本地 calmh/glob 0.0.0-20220615080505-1d823af5017b）syntax/lexer、syntax/ast/parser 与 compiler：{a} 单个备选仍是 AnyOf 分组而非字面花括号，未闭合 {a,b 在 EOF 时按已收集备选结束，支持嵌套 {a,{b,c}}、转义分隔符与字符类备选，顶层 , 与 } 为字面文本，模式末尾孤立反斜杠在 fetchText EOF 前丢弃；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 globToRegExpSource 重写为与 gobwas lexer/parser 一致的分帧解析：{ 开启 AnyOf 备选帧，帧内未转义 , 切分同级备选、} 结束当前 AnyOf 并回到外层并在 EOF 自动收束未闭合帧；单个备选也编译为分组，空备选匹配空串，转义码点与反斜杠转义按码点读取；保留 *、**、?、字符类与 Unicode 码点语义",
            "- 行为与兼容：{a} 匹配 a 不匹配字面 {a}，{a,b 匹配 a/b，{a,{b,c}} 与 {{a,b},c} 匹配 a/b/c，{a\\,b,c} 匹配 a,b/c，{a\\{b,c} 匹配 a{b/c，{a,b\\}} 匹配 a/b}，顶层 a,b 与 a}b 按字面匹配，{a,b}} 匹配 a}/b}；{a,}/{,a}/{,} 可匹配空串，孤立的 a{ 与 { 按空备选处理；末尾孤立反斜杠（a\\、{a,b}\\）被丢弃而不匹配字面反斜杠；非法字符类报错、首条命中、CanSkipDir 与临时文件自动忽略保持",
            "- 测试钩子：新增 lanSyncBraceAlternatives0800ForTestHook（两端各 10 项：single_alternative_group_not_literal、unclosed_brace_multiple_alternatives、unclosed_and_empty_group_match_as_empty_alt、nested_braces_expand_all_paths、escaped_delimiters_inside_alternatives、escaped_brace_group_and_top_level_punctuation_literal、trailing_close_brace_after_group_is_literal、classes_and_wildcards_inside_alternatives、empty_alternatives_allow_empty_match、trailing_escape_dropped_like_gobwas_lexer）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、Unicode 码点通配、首条命中、CanSkipDir、XattrFilter、临时文件自动忽略、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.799",
        title: "对齐 Syncthing 临时文件自动忽略",
        body: [
            "- 参考 Syncthing lib/fs/tempname.go IsTemporary、lib/fs/filesystem.go IsInternal 与 lib/ignore/ignore.go Matcher.Match：basename 以 ~syncthing~ 或 .syncthing. 开头的临时文件始终被忽略且允许剪枝，不受忽略规则与 ! 例外覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 新增 isLanSyncSyncthingTemporaryRel（标准化斜杠后取 basename，按大小写敏感前后缀判断 ~syncthing~ 与 .syncthing.），并纳入 isLanSyncInternalRel，使本机扫描、服务端 /list、手机共享根扫描与实时监听过滤均跳过临时文件与临时目录",
            "- 行为：matchLanIgnoreRules 在规则匹配前先判定临时路径并返回 ignored=true、matched=null、canSkipDir=true，对齐 Matcher.Match 的 IgnoreAndSkip；即使规则文件写 !~syncthing~keep.tmp 或 !.syncthing.keep.tmp 也无法重新包含，inspectLanIgnorePath 同样报告自动忽略且无规则命中；x~syncthing~a.tmp、x.syncthing.tmp、syncthing.tmp、.syncthingx.tmp 等相似名以及大写前缀不受影响",
            "- 测试钩子：新增 lanSyncSyncthingTemp0799ForTestHook（两端各 10 项：windows_temp_prefix_root_ignored、unix_temp_prefix_root_ignored、temp_prefix_ignored_in_nested_dirs、temp_directories_ignored_with_skip、user_ignore_rules_do_not_override_temp、non_temp_similar_names_not_auto_ignored、temp_prefix_case_sensitive、internal_and_temp_helpers_consistent、inspect_path_reports_auto_ignored_without_rule、temp_auto_ignore_coexists_with_first_match_rules）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、Unicode 码点通配、首条命中、CanSkipDir、XattrFilter、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.798",
        title: "忽略规则非法模式校验对齐 parseLine 与 gobwas",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go parseLine 与 ignore_test.go TestEmptyPatterns，以及 github.com/gobwas/glob syntax/lexer、syntax/ast/parser：! / (?i) / (?d) 剥离后为空报 missing pattern，字符类按 gobwas 词法/语法报错；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 的 globToRegExpSource 字符类改为完整 gobwas 语法解析：首码点后紧跟未转义 - 时按范围解析且必须立即由 ] 收尾、hi >= lo，空字符类、未闭合字符类、下降范围、多段范围（如 [a-z0-9]）抛出对应错误；普通字符列表按 fetchText 解码转义；新增 validateLanStignoreRuleLine 在 loadStignoreInto 读取 .stignore/#include 时按 parseLine 语义校验（前缀剥离、大小写折叠、根锚定、**/ 前缀与尾部 / 展开）",
            "- 行为：inspectLanStignore 将非法规则写入 error 并保留出错前已解析规则及原始行号（第 N 行规则无效），loadLanStignoreRules 仍只记录告警不阻断同步；compileLanIgnoreRules / compileSyncthingIgnore 对非法规则继续宽松跳过，合法规则匹配不变；[^a-z]、[a\\-c]、[!a]、[😀-😇]、[\\-a] 等合法字符类照常加载",
            "- 测试钩子：新增 lanSyncIgnoreSyntaxErrors0798ForTestHook（两端各 10 项：`empty_bang_pattern_reports_missing`、`empty_prefix_combinations_report_missing`、`unclosed_class_reports_unexpected_end`、`empty_class_reports_could_not_parse_range`、`descending_range_reports_greater_lo`、`range_tail_must_close_immediately`、`valid_gobwas_classes_still_loaded`、`invalid_line_reports_line_number_and_preserves_prior`、`compile_skips_invalid_but_valid_rules_match`、`valid_ranges_and_prefixes_unaffected_after_validation`）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、Unicode 码点通配、首条命中、CanSkipDir、XattrFilter、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.797",
        title: "忽略规则字符类对齐 gobwas/glob 语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 使用的 github.com/gobwas/glob（本地 calmh/glob 0.0.0-20220615080505-1d823af5017b）syntax/lexer 与 syntax/ast/parser：字符类仅紧邻 [ 的 ! 表示否定，^ 是普通字符，整个主体为 单码点-单码点 时才按范围处理，类内反斜杠转义解码为字面字符；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：src/api/lan-sync.ts 的 globToRegExpSource 字符类分支此前把 [^a] 当作正则否定（误忽略 b.txt）、把 [!0-9] 以外的 ^ 类当取反，并把类内转义反斜杠保留成额外成员（[\\!a] 误匹配反斜杠文件名）；现按 gobwas/glob 词法解析：仅首字符 ! 取反，^ 开头不再取反，单码点-单码点才编译为范围，其余按字面字符列表并解码 \\!、\\^、\\] 与 \\- 反斜杠转义",
            "- 行为：[^a].txt 只匹配 ^.txt 与 a.txt，不匹配 b.txt；[^a-z].txt 按字面列表匹配 ^、a、-、z 而不匹配 b/m；[!a].txt、[!0-9].txt 取反保持；[a-z]、[0-9]、[😀-😇] 等单范围与 Unicode 码点匹配保持；大小写折叠 (?i)[^A] 仍按 ^ 字面量匹配；首条命中、CanSkipDir、尾部 / 目录子树与 inspect 原始文本保持",
            "- 测试钩子：新增 lanSyncIgnoreClassCaret0797ForTestHook（两端各 10 项：caret_not_negated_class_matches_caret_and_listed、caret_before_range_treated_as_literal_list、caret_multi_member_literal_list、casefold_caret_stays_literal_after_lowering、exclamation_prefix_still_negates_class、escaped_exclamation_is_literal_in_class、escaped_caret_is_literal_without_backslash_member、escaped_close_bracket_is_literal_member、escaped_hyphen_is_literal_not_range、inspect_and_anchored_paths_preserve_raw）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、Unicode 码点通配、首条命中、CanSkipDir、XattrFilter、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.796",
        title: "忽略规则尾斜杠只匹配目录子树",
        body: [
            "- 参考 Syncthing lib/ignore/ignore_test.go TestIssue3639 与 ignore.go parseIgnoreFile/parseLine：尾部 / 规则先展开为 /**，parseLine 只生成子树模式，不生成裸目录名；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：src/api/lan-sync.ts 的 compileLanIgnoreRules 在 dirPattern 分支只保留 目录/**（非锚定再加 **/目录/**），移除此前额外添加的裸目录名与 **/目录名 形式；此前 foo/ 会误忽略同名普通文件 foo、嵌套同名文件 a/foo、以及锚定 /foo/ 的根目录同名文件",
            "- 行为：foo/ 只匹配 foo/bar、foo/bar/baz.txt、a/foo/bar；不匹配文件 foo、foo.txt、a/foo；目录候选 foo/（isDir=true）仍由 foo/** 匹配空子树内容 foo/ 而忽略，CanSkipDir=true 保持目录剪枝；/foo/ 仅匹配根锚定子树，**/foo/ 仅匹配任意层 foo 目录下的内容；首条命中与 !cache/keep.txt 例外顺序保持",
            "- 测试钩子：新增 lanSyncIgnoreTrailingSlash0796ForTestHook（两端各 10 项：trailing_slash_does_not_match_same_name_file、trailing_slash_does_not_match_nested_same_name_file、trailing_slash_matches_directory_descendants、trailing_slash_keeps_directory_candidate_for_pruning、anchored_trailing_slash_only_matches_root_subtree、trailing_slash_globstar_prefix_keeps_file_unmatched、rel_path_allowed_trailing_slash_preserves_same_name_file、build_rule_allow_trailing_slash_preserves_same_name_file、trailing_slash_negation_order_preserved、trailing_slash_matches_go_test_issue3639_matrix）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、Unicode 码点通配、首条命中、CanSkipDir、XattrFilter、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.795",
        title: "忽略规则 glob 单字符通配按 Unicode 码点匹配",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 使用的 gobwas/glob 匹配器（rune 语义）：?、字符类 [abc] 与范围 [a-z] 都按 Unicode 码点匹配，一个 emoji 等增补平面字符视为一个 rune；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：src/api/lan-sync.ts 的编译忽略规则正则统一增加 JavaScript u 标志，? 对应 [^/]、字符类、取反字符类与范围均由 UTF-16 码元匹配改为 Unicode 码点匹配；此前 emoji 被拆成高低代理对，单个 ? 或 [😀😁] 无法匹配、[!😀] 误匹配半个代理对",
            "- 行为：?春 匹配 😀春 但不匹配 😀😁春；/? 只匹配单个 emoji；a?😀、[😀😁]、[!😀]、[😀-😇]、[0-9]?春、(?i)[a-z]?春 均按码点生效；ASCII/CJK 的 TestIntlWildcards、首条命中、CanSkipDir、.stignore 合并优先级与 XattrFilter 语义全部保持",
            "- 测试钩子：新增 lanSyncIgnoreRuneMatch0795ForTestHook（两端各 10 项：question_mark_matches_single_astral_rune、question_mark_rejects_two_astral_runes、anchored_question_mark_matches_astral、mixed_wildcards_with_astral_literals、astral_char_class_matches_single_rune、astral_negated_char_class、astral_class_range_matches_code_point、bmp_class_followed_by_question_rune、casefold_with_question_mark_and_char_class、ascii_cjk_and_dir_wildcards_unchanged）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有忽略规则加载/扫描/匹配、局域网同步、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.794",
        title: "忽略规则目录剪枝对齐 CanSkipDir",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 Pattern.allowsSkippingIgnoredDirs 与 Matcher.Match，以及 ignore_test.go 的 TestIssue5009、TestSkipIgnoredDirs：非 ! 忽略规则允许跳过目录；! 例外规则只有根锚定且单层路径（含尾部 /** 或尾部 ** 例外）才允许跳过，未锚定或多级路径的 ! 规则会让 canSkipDir 从该规则起永久变为 false；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 实现：src/api/lan-sync.ts 为每条忽略规则计算 allowsSkipDir，新增 matchLanIgnoreRules 与 compileSyncthingIgnoreDetail 返回 {ignored, matched, canSkipDir}；compileSyncthingIgnore 与 inspectLanIgnorePath 复用同一实现并保持原返回结构",
            "- 目录扫描：relPathAllowed、buildLanRuleAllow 与 walkFilesAsync 改为只有 ignored && canSkipDir 的被忽略目录才剪枝；被忽略但 CanSkipDir=false 的父目录继续遍历，其中的普通忽略文件仍被过滤，只有被 ! 规则重新包含的文件进入清单（如 !ign1/ex 写在 ign1 之前时的 ign1/ex）",
            "- 文案：忽略规则编辑器 banner、任务高级设置提示与诊断机制说明补充目录剪枝/CanSkipDir 说明；.stignore 首条命中、合并优先级与既有扫描规则全部保留",
            "- 测试钩子：新增 lanSyncIgnoreSkipDir0794ForTestHook（两端各 10 项：allows_skipping_matrix_matches_syncthing、can_skip_dir_true_without_excludes、can_skip_dir_false_with_unanchored_excludes、anchored_negations_keep_can_skip_dir_true、unanchored_negation_disables_skip_for_later_ignore、rel_path_allowed_traverses_unskippable_ignored_dir、rel_path_allowed_still_prunes_plain_ignored_dir、build_rule_allow_traverses_and_filters、walker_keeps_unskippable_ignored_dir_and_filters_files、walker_prunes_plain_ignored_dir）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、忽略规则加载/匹配、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.793",
        title: "忽略规则按顺序首条命中生效",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 Matcher.Match 与 ignore_test.go 的 TestExcludes：规则按顺序逐条匹配，命中首个规则立即返回该条结果（忽略或 ! 重新包含），后续规则不再覆盖；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：src/api/lan-sync.ts 的 inspectLanIgnorePath 与 compileSyncthingIgnore 命中首条规则后立即停止并采用该条取反结果；! 例外规则需写在对应忽略规则之前，忽略规则编辑器命中测试与提示文案同步改为首条命中语义",
            "- .stignore 合并：删除旧的任务黑名单在前拼接逻辑，新增 mergeLanStignoreRules，.stignore 展开规则非空时置于任务黑名单之前且不裁剪 stignore 原文/BOM；统一接入同步计划、服务端 /list 剪枝、规则查询与 agent 扫描",
            "- 测试钩子：新增 lanSyncIgnoreFirstMatch0793ForTestHook（两端各 10 项：ignore_before_negation_first_match、negation_before_ignore_first_match、first_match_with_unmatched_leading_rules、directory_rules_and_negation_order、casefold_first_match_order、inspect_and_matcher_agree_on_first_match、stignore_precedence_over_task_rules、stignore_merge_preserves_bom、lan_list_query_puts_stignore_first、summaries_and_inspect_reflect_first_hit）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、忽略规则加载/匹配、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.792",
        title: ".stignore 大小写折叠对齐 Go 简单小写语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseLine 与 Matcher.Match：带有 (?i) 的规则先对模式调用 strings.ToLower，匹配时再对文件路径调用 strings.ToLower，随后按大小写敏感 glob 匹配；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：src/api/lan-sync.ts 的忽略规则不再使用 JavaScript 正则 i 标志。规则记录 caseFolded，模式剥离前缀后与待匹配路径均经新增 goStringsToLower 处理；按 Unicode 码点做简单小写映射，与 Go 1.25 unicode 表逐码点比对并处理差异：U+0130（İ）映射为单码点 i 而非 i + U+0307，55 个 V8 会改写但 Go 表保持不变的码点（U+1C89、U+A7CB/A7CC/A7CE/A7D2/A7D4/A7DA/A7DC、U+10D50–U+10D65、U+16EA0–U+16EB8）保持原样",
            "- 消除差异：希腊 final sigma ς 不再被 JS i 标志与 σ/Σ 折叠等价；(?i)İ 可匹配 i 但不匹配 i + 组合点；(?i)Ƛ 不再误匹配 ƛ；(?i)𐵐 可正确匹配其 Go 小写形式 𐵰。ASCII、重音拉丁字母与西里尔字母正常折叠，锚定、字符类范围、取反与规则顺序语义（已由 0.6.793 按 Syncthing 首条命中修正）、inspect/摘要保留原始规则文本均保持不变",
            "- 测试钩子：新增 lanSyncIgnoreCaseFold0792ForTestHook（两端共用 10 项：greek_final_sigma_not_folded_for_casefold、dotted_capital_i_uses_go_simple_lower、js_extra_lower_mapping_a7dc_kept_unchanged、js_extra_lower_mapping_10d50_kept_unchanged、ascii_casefold_and_anchored_paths、casefold_class_range_and_extension、casefold_negation_first_match_order、casefold_does_not_leak_to_next_line、non_ascii_lowercase_cyrillic_and_accented、inspect_and_summaries_preserve_original_text）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、忽略规则加载/匹配、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.791",
        title: "XattrFilter 通配匹配对齐 Go path.Match 精确语义",
        body: [
            "- 参考 Syncthing lib/config/folderconfiguration.go 的 XattrFilter.Permit 与 Go 标准库 path/match.go：匹配使用 path.Match，模式非法时忽略错误按未匹配处理；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：src/api/lan-sync.ts 的 lanXattrGlobMatch 由自拼正则近似实现替换为完整移植 Go path.Match（goPathScanChunk / goPathMatchChunk / goPathGetEsc / goPathMatch），按 Unicode 码点而非 UTF-16 代码单元匹配，? 与字符类可正确匹配 emoji 等增补平面字符",
            "- 语义对齐：字符类仅支持 ^ 取反（! 为普通字符），支持 a-z/Unicode 码点范围与反斜杠转义，字符类可匹配 /；* 与 ? 不跨 /；空类、未闭合类、- 位于范围边界、反向范围、尾随反斜杠等均按 Go 语义返回不匹配且不抛异常，Permit 继续忽略失败并尝试后续条目",
            "- 测试钩子：新增 lanSyncXattrPathMatch0791ForTestHook（两端共用 10 项：wildcards_star_question_and_slash、question_matches_single_unicode_rune、bang_in_class_is_literal、caret_class_negation_can_match_slash、unicode_class_range_by_code_point、class_escaped_dash_and_close_bracket、escaped_metacharacters_match_literally、invalid_class_patterns_ignored_and_do_not_match、reverse_range_and_trailing_escape_ignored、first_match_wins_and_common_filter_behaviour）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、XattrFilter 过滤/限额、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.790",
        title: "忽略规则匹配器保留 BOM 与 Go 空白语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseIgnoreFile 与 parseLine：整行只调用 Go strings.TrimSpace（只裁剪 unicode.White_Space，不裁剪 UTF-8 BOM），! / (?i) / (?d) 前缀剥离后不再裁剪模式；复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 无新增可迁移代码提交",
            "- 修复：compileLanIgnoreRules 整行预处理由 JavaScript trim 改为 trimStignoreGoSpace，并移除前缀剥离后的 line.trim()；修复 0.6.789 在 inspectLanStignore 保留的 BOM 进入真实匹配器后再次被删除、导致 BOM 开头的首条规则/! 取反/(?i)/(?d)/注释/#include 被误当作普通指令或前缀的问题，同时保留 `! a.tmp` 前缀后的前导空格（上游模式为含前导空格的 ` a.tmp`）",
            "- 行为保持：NBSP（U+00A0）、全角空格（U+3000）等 Go 空白仍按 TrimSpace 裁剪；普通 ! 取反、(?i) 大小写折叠、(?d)、注释、#escape/#include 摘要跳过、glob/字符类/备选与忽略匹配等既有语义不变",
            "- 测试钩子：新增 lanSyncIgnoreMatcherText0790ForTestHook（两端共用 10 项：bom_literal_pattern_matches_only_with_marker、bom_negation_prefix_not_recognized、bom_case_fold_prefix_not_recognized、bom_comment_kept_as_literal_pattern、bom_include_directive_becomes_literal_rule、negation_space_after_prefix_preserved、go_space_nbsp_and_ideographic_trimmed、bom_leading_space_kept_trailing_trimmed、plain_negation_and_case_fold_still_work、plain_directives_still_skipped_in_summaries）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.789",
        title: "忽略规则逐行扫描边界与 BOM 语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseIgnoreFile 与 Go bufio.Scanner，新增 scanStignoreScannerLines 帮助函数对齐逐行扫描：`.stignore`/`#include` 单行按字节限制，含 LF/CRLF 换行的物理行总字节数不得超过 65536，EOF 无换行末行不得超过 65535，超长行报 bufio.Scanner: token too long 并丢弃整份文件已解析规则（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移代码提交）",
            "- 修复：TextDecoder 启用 ignoreBOM=true 保留 UTF-8 BOM，并新增 Go strings.TrimSpace 对齐裁剪（只裁剪 unicode.White_Space，不裁剪 U+FEFF）；修复旧实现剥离 BOM 及 JavaScript trim 把 BOM 当空白，导致 BOM 开头的首条规则、#include 或 #escape 指令与上游行为不一致的问题",
            "- 行为保持：普通 #include/#escape、Unicode 转义符、Windows/POSIX 路径分隔符、最终符号链接根内约束、坏 include 保留此前规则及忽略匹配等既有语义不变",
            "- 测试钩子：新增 lanSyncStignoreScannerBounds0789ForTestHook（两端共用 11 项：bom_first_pattern_preserves_marker、bom_leading_whitespace_and_directive_preserved、bom_include_directive_not_recognized、lf_line_65535_bytes_allowed、lf_line_65536_bytes_rejected、crlf_line_65536_bytes_total_allowed、crlf_line_65537_bytes_total_rejected、eof_line_65535_bytes_allowed、eof_line_65536_bytes_rejected、multibyte_utf8_limit_counts_bytes、overlong_line_discards_all_file_patterns）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.788",
        title: "忽略规则符号链接根内约束",
        body: [
            "- 参考 Syncthing lib/fs/basicfs.go 与 lib/fs/basicfs_root_unix.go（提交 738262989 的 os.Root OpenFile(OptFollow) 语义）：允许跟随 .stignore/#include 最终项符号链接，但链接真实目标必须仍位于同步根内（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移代码提交）",
            "- 修复：lanSyncGuardNativeFollowFinalPathAsync 在父级符号链接检查后增加 lanSyncAssertNativePathWithinRootAsync 真实路径边界复核，拒绝 .stignore 或 #include 通过根内最终符号链接读取根外文件，同时继续允许指向同步根内文件的符号链接",
            "- 竞态补强：lanSyncOpenReadHandleAsync 在 allowSymlinkFinal 打开后再次复核真实目标位于同步根内，失败即关闭句柄，覆盖检查与打开之间最终项被替换为根外链接的竞态",
            "- 行为保持：普通文件与不存在路径按原路径返回、默认读取仍不跟随并拒绝最终项符号链接、父级符号链接/相对路径越界/Windows junction 守卫、#escape Unicode 与 #include 解析等既有行为全部不变",
            "- 测试钩子：新增 lanSyncStignoreFollowSymlinkRoot0788ForTestHook（两端共用 10 项：follow_final_internal_symlink_allowed、follow_final_external_symlink_rejected、follow_final_internal_nested_symlink_allowed、follow_final_external_nested_symlink_rejected、follow_final_parent_symlink_rejected、follow_final_regular_and_missing_paths_allowed、follow_final_parent_traversal_rejected、open_follow_final_external_symlink_rejected_after_open、open_follow_final_internal_symlink_allowed、inspect_internal_symlink_loads_external_rejected）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },    {
        version: "0.6.787",
        title: "忽略规则 #include 路径平台分隔符语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseIgnoreFile 与 loadParseIncludeFile：仅在 Windows 上通过 filepath.ToSlash 将反斜杠转换为路径分隔符，之后以 filepath.Join 解析 #include 路径；Linux/macOS/Android 上反斜杠属于文件名本身（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）",
            "- 修复：normalizeStignoreIncludePath 只在 Windows 主机把 #include 路径中的反斜杠规范化为目录分隔符，POSIX 主机保留字面反斜杠；修复旧实现无条件替换反斜杠导致 POSIX 侧把 #include sub\\extra 错读为 sub/extra、找不到仅以字面反斜杠命名的包含文件",
            "- 行为保持：正斜杠嵌套包含、Windows 默认与自定义 #escape 转义后的路径、#escape Unicode 码点与 #include 分隔符语义、重复/循环引用报错、绝对路径/盘符/越出任务目录守卫及既有忽略匹配全部不变",
            "- 测试钩子：新增 lanSyncStignoreIncludePlatformSeparator0787ForTestHook（两端共用 10 项：normalize_platform_matches_expected、normalize_nested_platform_matches_expected、normalize_forward_slash_unchanged、normalize_parent_segment_platform_matches_expected、normalize_parent_escape_guard_preserved、normalize_absolute_and_drive_guard_preserved、inspect_reads_platform_expected_include、inspect_missing_platform_include_errors_without_cross_separator、inspect_custom_escape_reads_platform_expected、inspect_forward_slash_nested_include_unchanged）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },    {
        version: "0.6.786",
        title: "忽略规则 #include 分隔符语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseIgnoreFile：#include 行使用 strings.SplitN(line, \" \", 2) 取第二段并 TrimSpace 后作为包含路径（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）",
            "- 修复：新增 parseStignoreIncludeDirective 按整行首个 ASCII 空格切分并裁剪后段，仅用空格分隔且路径非空才有效；修复旧实现直接 slice #include 前缀再 trim 将 #include\\tfoo.txt 的 tab 分隔误当合法包含，以及非空格前缀后的首个空格路径误当带空格文件名",
            "- 行为保持：多空格/尾随空白路径、tab 位于首个 ASCII 空格前时取后段路径、#escape Unicode 码点语义、#include 独立转义符与重复/循环引用报错、部分规则保留及既有忽略匹配全部不变",
            "- 测试钩子：新增 lanSyncStignoreIncludeDelimiter0786ForTestHook（两端共用 10 项：include_single_space_accepted、include_repeated_spaces_trimmed、include_trailing_spaces_trimmed、include_missing_or_empty_path_rejected、include_tab_only_separator_rejected、include_tab_before_space_uses_after_space_path、include_prefix_without_delimiter_space_uses_first_space_cut、inspect_include_single_space_loads_rules、inspect_tab_separator_rejected_even_if_path_exists、inspect_prefix_without_space_uses_second_field）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.785",
        title: "忽略规则 #escape Unicode 码点语义",
        body: [
            "- 参考 Syncthing lib/ignore/ignore.go 的 parseIgnoreFile 与 utf8.RuneCountInString(esc) == 1 语义（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：#escape= 后按空白裁剪并接受任意单个 Unicode 码点作为转义符",
            "- 修复：新增 parseStignoreEscapeDirective 按码点计数解析 #escape=，支持 #escape=😀 等增补平面单字符与 #escape = X 空白；拒绝空值、两个字符、ZWJ 组合序列与带变体选择符的两码点字符；修复旧非 u 正则按 UTF-16 代码单元匹配导致 emoji 转义符被误判格式无效",
            "- 行为保持：转义符替换与双写还原、#include 递归文件各自独立的转义符、重复或位于模式之后的 #escape 报错以及 Windows 默认 | 转义符等原有行为不变",
            "- 测试钩子：新增 lanSyncStignoreUnicodeEscape0785ForTestHook（两端共用 10 项：parse_emoji_escape_accepted、parse_bmp_unicode_escape_accepted、parse_padded_unicode_escape_accepted、parse_two_codepoint_escape_rejected、parse_zwj_sequence_escape_rejected、parse_emoji_variation_selector_rejected、parse_empty_escape_rejected、inspect_emoji_escape_rewrites_and_restores_literal_escape、inspect_emoji_escape_pattern_match_semantics、inspect_include_has_independent_unicode_escape_and_multiple_rejected）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.784",
        title: "临时收发 JSON 嵌套深度上限语义",
        body: [
            "- 参考 LocalSend http/server/common/collect_to_json.rs 的 serde_json::from_slice 递归深度语义（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：serde_json 默认 remaining_depth 为 128，顶层结构体计 1 层，所有结构体/映射/数组逐层递减，第 128 层容器触发 RecursionLimitExceeded 并映射 400 Invalid JSON body",
            "- 修复：在 AST 阶段新增 localSendJsonExceedsDepthLimit，对已通过 JSON.parse 的原始文本按字符串/转义状态迭代统计所有对象与数组容器深度（忽略字符串内的括号），最大允许 127 层；第 128 层返回 400 Invalid JSON body，覆盖未知字段、files 文件 DTO 未知字段、重复 fileId 早期值、register v2/v3 与 nonce v3",
            "- 边界保持：127 层边界与字符串内括号保持接受；私有临时协议 /api/lan-sync/temp/ 保持原有 JSON.parse 宽松解析，不启用嵌套深度拒绝",
            "- 测试钩子：新增 lanTempLocalSendJsonDepth0784ForTestHook（两端共用 10 项：unknown_field_arrays_depth_127_allowed、unknown_field_arrays_depth_128_rejected、unknown_field_mixed_containers_depth_boundary、file_unknown_field_depth_boundary、duplicate_files_early_value_depth_overflow_rejected、register_v2_depth_boundary、register_v3_depth_overflow_rejected、nonce_v3_depth_boundary、brackets_inside_strings_not_counted、wire_depth_overflow_maps_400_and_private_temp_keeps_json_parse_leniency）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.783",
        title: "临时收发 JSON 数值范围语义",
        body: [
            "- 参考 LocalSend http/server/common/collect_to_json.rs 的 serde_json::from_slice 数值解析语义（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：serde_json 对请求体中的每个数值（包括未知字段、嵌套对象/数组中的数值）都按 f64 范围检查，溢出为正负无穷时返回 NumberOutOfRange，最终映射 400 Invalid JSON body",
            "- 修复：在 AST 阶段新增 localSendJsonAstHasOutOfRangeNumber 与 localSendJsonHasOutOfRangeNumber，对所有数值 token 使用 Number.isFinite(Number(raw)) 按 serde_json f64 范围校验；1e309、1e400、-1e400、400 位长整数溢出与嵌套/未知字段溢出均返回 400 Invalid JSON body；零有效数字巨大正指数（0e999999999、-0.0e999999999）与巨大负指数（1e-999999999）保持接受，有限边界 1.7976931348623157e308 接受而 1.7976931348623159e308 拒绝",
            "- 边界保持：数值字面量语法和未知字段/重复字段原有语义不变；私有临时协议 /api/lan-sync/temp/ 保持 JSON.parse 的宽松解析，不启用数值范围拒绝",
            "- 测试钩子：新增 lanTempLocalSendJsonNumberRange0783ForTestHook（两端共用 10 项：finite_numbers_and_zero_significand_huge_exponent_allowed、unknown_field_positive_overflow_rejected、unknown_field_negative_overflow_rejected、file_unknown_field_overflow_rejected、duplicate_files_early_value_overflow_rejected、nonzero_huge_negative_exponent_allowed、long_integer_overflow_rejected、boundary_finite_values_allowed、overflow_nested_and_register_v3_rejected、wire_overflow_maps_400_and_private_temp_keeps_json_parse_leniency）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.782",
        title: "临时收发重复 files 映射值校验语义",
        body: [
            "- 参考 LocalSend http/dto_v2.rs 的 PrepareUploadRequestDtoV2.files: HashMap<String, FileDto> 与 serde HashMap 反序列化语义（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：serde_json 会先完整反序列化每个映射值再插入，重复 fileId 的早期值即使被后续同名值覆盖，仍须通过 FileDto 类型与必填校验，失败统一映射 400 Invalid JSON body",
            "- 修复：在 AST 阶段新增 localSendAstFileDtoShapeIssue，对 files 映射中的每个值校验 FileDto 结构：id/fileName/fileType 必填字符串、size 必填数值且整数字面量合法、sha256/preview 为字符串或 null、metadata 为对象或 null 且 modified/accessed 为字符串或 null；重复 fileId 的早期无效值不再被 JSON.parse 后者覆盖漏检，合法重复映射仍由后者覆盖，未知字段与私有临时协议原有兼容行为保持不变",
            "- 测试钩子：新增 lanTempLocalSendJsonDuplicateMap0782ForTestHook（两端共用 10 项：duplicate_map_missing_required_first_with_valid_last_rejected、duplicate_map_non_object_first_with_valid_last_rejected、duplicate_map_wrong_optional_type_first_with_valid_last_rejected、duplicate_map_bad_metadata_shape_first_with_valid_last_rejected、duplicate_map_wrong_size_type_first_with_valid_last_rejected、duplicate_map_bad_size_token_first_with_valid_last_rejected、duplicate_map_valid_first_with_invalid_last_rejected、duplicate_map_both_valid_last_wins_and_nullables_allowed、duplicate_map_unknown_fields_ignored、wire_duplicate_map_invalid_first_maps_400_and_private_temp_keeps_last）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.781",
        title: "临时收发 JSON UTF-8 与代理项转义语义",
        body: [
            "- 参考 LocalSend common/collect_to_json.rs 与 serde_json 1.0.151 的 from_slice 解析语义（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：请求体必须是合法 UTF-8 字节序列，且 UTF-8 字符串中的 Unicode 代理项转义必须成对出现；非法 UTF-8、孤立代理项转义均在反序列化阶段统一映射 400 Invalid JSON body",
            "- 修复：新增 localSendJsonBytesValidUtf8 严格校验请求体 UTF-8 字节（拒绝非法续字节、过长编码、代理项码点字节、超范围码点与截断序列），新增 localSendJsonHasInvalidSurrogateEscape 扫描字符串原始转义（拒绝孤立低代理项、孤立高代理项、高代理项后未紧跟低代理项转义与反序代理项）；LocalSend v2/v3 JSON 请求体校验失败映射 400 Invalid JSON body；合法的成对代理项与转义反斜杠文本、私有临时协议原有兼容行为保持不变",
            "- 测试钩子：新增 lanTempLocalSendJsonUtf8Surrogate0781ForTestHook（两端共用 10 项：utf8_valid_ascii_and_multibyte_accepted、utf8_invalid_continuation_rejected、utf8_overlong_encoding_rejected、utf8_surrogate_codepoint_bytes_rejected、utf8_out_of_range_rejected、utf8_truncated_sequence_rejected、surrogate_escape_lone_low_rejected、surrogate_escape_lone_high_and_unpaired_rejected、surrogate_escape_valid_pair_and_escaped_backslash_allowed、wire_invalid_utf8_and_surrogate_map_400_and_private_temp_keeps_lenient）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.780",
        title: "临时收发 JSON 整数语法语义",
        body: [
            "- 参考 LocalSend http/dto_v2.rs、http/dto.rs、model/transfer.rs 与 serde_json 反序列化语义（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：DTO 的 port 为 u16、FileDto.size 为 u64，serde_json 只接受 JSON 整数字面量；1.0、1e2 等带小数/指数写法以及负数、超范围整数在反序列化阶段统一映射 400 Invalid JSON body",
            "- 修复：复用 0.6.779 轻量 JSON AST 扫描并记录数字原始 token，LocalSend v2/v3 register 的 port 按 u16、prepare-upload 文件 DTO 的 size 按 u64 校验 JSON 整数字面量；拒绝小数/指数写法、负数（-0 归零除外）与超范围值并映射 400 Invalid JSON body；未知字段、私有临时协议保持原有 JSON.parse 语义",
            "- 测试钩子：新增 lanTempLocalSendJsonIntegerSyntax0780ForTestHook（两端共用 10 项：register_v2_port_fraction_rejected、register_v2_port_exponent_rejected、register_v3_port_fraction_rejected、register_port_integer_boundaries_allowed、register_port_negative_and_overflow_rejected、prepare_upload_size_fraction_rejected、prepare_upload_size_exponent_rejected、prepare_upload_u64_boundary_and_negative、prepare_upload_nested_info_fractional_port_rejected、unknown_fraction_allowed_private_temp_last_and_wire_maps_400）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.779",
        title: "临时收发 JSON 重复字段语义",
        body: [
            "- 参考 LocalSend http/dto_v2.rs、http/dto.rs、model/transfer.rs 与 common/collect_to_json.rs（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：serde_json 派生结构体对已知字段重复出现返回 duplicate_field 错误，统一映射 400 Invalid JSON body；未知字段重复被忽略，HashMap files 中重复文件 ID 由后者覆盖",
            "- 修复：新增 localSendJsonDuplicateStructField 轻量 AST 扫描，LocalSend v2 register、v2 prepare-upload（含嵌套 info、FileDto 与 metadata 结构体）、v3 nonce/register 拒绝重复已知字段并映射 400 Invalid JSON body；转义键名（如 \\u0061lias）按解码后的字段名参与重复判定；私有临时协议保持 JSON.parse 后者覆盖语义",
            "- 测试钩子：新增 lanTempLocalSendJsonDuplicateFields0779ForTestHook（两端共用 10 项：register_v2_duplicate_known_field_rejected、register_v2_escaped_key_counts_duplicate、register_v2_duplicate_unknown_field_allowed、nonce_v3_duplicate_field_rejected、register_v3_duplicate_field_rejected、prepare_upload_duplicate_root_info_rejected、prepare_upload_nested_info_duplicate_field_rejected、prepare_upload_file_dto_and_metadata_duplicate_rejected、prepare_upload_map_duplicate_file_id_allowed、duplicate_read_maps_invalid_json_and_private_temp_last_wins）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.778",
        title: "临时收发 JSON 空体与 413 响应语义",
        body: [
            "- 参考 LocalSend common/collect_to_json 与 common/error.rs（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：入站 JSON 请求体空内容经 serde_json 解析失败统一返回 400 Invalid JSON body；超限返回 AppError::Status(413)，错误响应 message 为 Status code: 413 Payload Too Large",
            "- 修复：抽出 parseBoundedJsonBodyText，LocalSend v2 register/prepare-upload 与 v3 nonce/register 的 0 长度空请求体不再回退为 {}，统一在 JSON 解析阶段返回 400 Invalid JSON body（不再进入 DTO 校验；携带合法 info 且 files 为空的清单仍返回 No files provided）；超限 413 读取错误映射为 Status code: 413 Payload Too Large，私有临时协议保留空体回退 {} 与中文请求体过大提示",
            "- 测试钩子：新增 lanTempLocalSendJsonBody0778ForTestHook（两端共用 10 项：localsend_empty_text_rejected_400、temp_empty_text_keeps_empty_object、whitespace_text_rejected_both_modes、literal_empty_object_accepted_both_modes、localsend_400_maps_invalid_json_body、private_temp_over_limit_keeps_chinese_error、declared_over_limit_413_maps_status_code、handler_over_limit_413_wire_canonical、handler_empty_body_invalid_json、handler_valid_empty_files_keeps_no_files）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，并清理发送页设备身份按钮悬停提示中的第三方品牌字样，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.777",
        title: "v2 PIN 原始值精确校验",
        body: [
            "- 参考 LocalSend http/server/common/pin.rs check_pin（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：pin 查询值按原始字符串与所需 PIN 精确比较并由 check_pin 归属失败计数；空串属于已提供错误凭证且计入失败次数，缺失 pin 返回 PIN required 且不累计，错误累计 3 次后返回 429 Too many requests，成功清空失败计数",
            "- 修复：新增 authorizeLocalSendV2Pin，统一用于 v2 prepare-download 与 prepare-upload，替换先 normalizeLanTempPin 再校验的流程；带首尾空白的 PIN 不再通过、空 pin= 不再绕过失败计数、超长 PIN 不再按 32 字符截断匹配；保留 x-localsend-pin 请求头在 query 缺省时的回退（同样原样比较）与已有网页互传会话 Cookie 在未携带 pin 时复用",
            "- 测试钩子：新增 lanTempPinExact0777ForTestHook（两端共用 10 项：padded_leading_pin_rejected、padded_trailing_pin_rejected、exact_pin_accepted、empty_pin_query_rejected_invalid、empty_pin_counts_toward_limit、missing_pin_does_not_increment_limit、padded_pin_counts_toward_limit、overlong_pin_not_sliced、exact_pin_resets_failure_counter、header_pin_compared_verbatim）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.776",
        title: "prepare_download 仅复用已接受会话",
        body: [
            "- 参考 LocalSend http/server/web.rs prepare_download（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：上游仅已接受且同 IP 的有效会话可按 sessionId 直接复用并跳过 PIN 校验；sessionId 指向待确认请求、其他 IP 或过期会话时必须继续走 PIN 校验，随后清理并替换旧请求",
            "- 修复：删除 handleLocalSendPrepareDownload 对待确认 sessionId 直接复用旧请求并跳过 PIN 的分支；已接受会话复用统一改为调用 resolveLocalSendDownloadSession（仅命中 rt.sessions 中同 IP 的有效会话）；待确认或其他 IP 的 sessionId 携带正确 PIN 时清理旧待确认请求并新建已接受会话，错误 PIN 返回 401 且保留旧请求，自动接受模式行为不变",
            "- 测试钩子：新增 lanTempPrepareDownloadReuse0776ForTestHook（两端共用 8 项：pending_session_id_requires_pin、pending_session_id_wrong_pin_rejected、pending_session_id_with_pin_replaces_pending、pending_session_id_other_ip_requires_pin、accepted_session_reuse_skips_pin、accepted_session_wrong_ip_requires_pin、sessionless_request_with_pin_replaces_pending、auto_accept_no_pin_creates_session）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.775",
        title: "v2 sessionId 原样匹配对齐",
        body: [
            "- 参考 LocalSend http/server/v2.rs cancel 与 web.rs prepare_download/download（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：上游 query.get(\"sessionId\") 返回原始字符串并直接作为会话键，不做 trim",
            "- 修复三处过度 trim：resolveLocalSendDownloadSession、handleLocalSendPrepareDownload 复用已接受会话、handleLocalSendCancelNotification 取消通知均按原始 sessionId 原样匹配；带首尾空白的 sessionId 不再命中已有下载会话、不再复用已接受下载会话、不再取消任何入站或出站会话；无 sessionId 的待确认取消与精确 sessionId 取消/下载行为保持不变",
            "- 测试钩子：新增 lanTempSessionIdExact0775ForTestHook（两端共用 9 项：cancel_padded_active_not_matched、cancel_padded_pending_not_matched、cancel_exact_active_matches、cancel_empty_provided_keeps_pending、cancel_missing_sid_still_cancels_pending、download_session_padded_id_not_resolved、download_session_padded_trailing_not_resolved、download_session_exact_id_resolved、download_session_other_ip_not_resolved）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.774",
        title: "v2 取消通知入站优先对齐",
        body: [
            "- 参考 LocalSend http/server/v2.rs cancel（复核 Syncthing 本地 3875bc416、Syncthing Android 本地 581a252f、LocalSend 本地 c9c3e3fc0 均无新增可迁移提交）：cancel 命中本机待确认（仅同来源 IP 且 sessionId 缺省或等于该待确认会话）或活动入站会话时直接结束并返回 200；只有没有命中本机入站会话时，才把 sessionId 当作对端发来的取消，发出 CancelReceived 由应用校验 IP 后中止对应出站发送会话",
            "- 修复：handleLocalSendCancelNotification 在匹配并取消本机入站会话（pending/accepted/receiving 等非终态）后记录 matched，后续出站会话回查增加 !matched 条件，不再把同一 sessionId 误传给同远端 IP 的出站发送会话；无 sessionId 的待确认取消、未知 sessionId 取消出站、来源 IP 校验与空 sessionId 语义均保持不变",
            "- 测试钩子：新增 lanTempCancelPriority0774ForTestHook（两端共用 9 项：active_incoming_cancel_wins、active_incoming_keeps_outbound、pending_incoming_cancel_wins、pending_incoming_keeps_outbound、unknown_sid_outbound_cancelled、unknown_sid_other_ip_outbound_kept、sessionless_cancel_keeps_outbound、mismatched_ip_matches_neither、matched_incoming_leaves_other_outbound）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.773",
        title: "v2 显式空 sha256 校验语义对齐",
        body: [
            "- 参考 LocalSend model/transfer.rs FileDto.sha256（Option<String>）、http/server/v2.rs upload 与 common/save.rs（复核参考仓库无新增可迁移提交）：sha256 仅缺省或 null 表示不校验；显式空串属于 Some(\"\")，启用校验和时仍计算实际 SHA-256 并与期望值做不区分大小写比较，结果必然不匹配并进入 422 Checksum mismatch 重试流程，不会跳过校验",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendFileChecksumExpectation（区分缺省/null 与显式空串/空白串，非法格式仍保留原 400 校验和格式无效防护）、localSendFileHasChecksum（以 typeof string 判断是否存在期望校验和）与 localSendChecksumMatches（大小写不敏感比较）；prepare-upload 对空串保存空 sha256 期望标记，state.verifyChecksums、verifyHash 与比较逻辑改用上述 helper",
            "- 覆盖路径：桌面 LocalSend v2 upload 整文件/分片上传与移动端代理 tempUpload 均按期望存在性校验；空串或纯空白 sha256 在首次上传即按 Checksum mismatch 返回 422 并保留 3 次重试上限；缺省/null 依旧不启用校验；正常 64 位十六进制大写输入继续归一为小写",
            "- 测试钩子：新增 lanTempEmptyChecksum0773ForTestHook（纯函数 11 项，桌面与移动端共用：expectation_absent_returns_no_expected、expectation_null_returns_no_expected、expectation_empty_returns_empty_expected、expectation_whitespace_returns_empty_expected、expectation_valid_lowercases、expectation_invalid_returns_error、has_checksum_empty_string_true、has_checksum_absent_false、checksum_matches_case_insensitive、checksum_mismatch_false、checksum_empty_expected_never_matches，两端各 11 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.772",
        title: "v2 上传失败状态码与错误文案对齐",
        body: [
            "- 参考 LocalSend http/server/v2.rs upload 与 common/save.rs（复核参考仓库无新增可迁移提交）：SaveResult::Failed（请求体读取失败、写入失败、声明长度与实际收到的字节数不一致）统一映射为 500 Status code: 500；仅校验和不匹配返回 422 Checksum mismatch，成功返回 200 空响应",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendUploadFailureWire(chunkMode, detail, status = 400)：整文件上传（chunkMode=false，官方 LocalSend v2 客户端路径）失败统一返回 500，error 固定为 Status code: 500 并由既有 message 别名同步；网页互传分片扩展（携带 offset 的 chunkMode 路径）继续保留原有 400/自定义状态与中文详细原因",
            "- 覆盖分支：上传流读取/写入异常、最终长度与清单不一致、落盘保存失败及已完成文件幂等重传保存失败均改用该映射；409 Transfer cancelled 取消、422 Checksum mismatch 校验重试、507 磁盘空间不足预检、409 Offset mismatch 与分片续传 202 语义保持不变",
            "- 测试钩子：新增 lanTempUploadFailureWire0772ForTestHook（纯函数 8 项，桌面与移动端共用：chunk_mode_preserves_detail_400、chunk_mode_empty_detail_falls_back、chunk_mode_preserves_custom_status、whole_file_maps_failed_to_500、whole_file_uses_upstream_status_message、whole_file_ignores_detail、whole_file_empty_detail_still_500、returns_fresh_objects，两端各 8 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.771",
        title: "v2 重复查询参数取末值语义对齐",
        body: [
            "- 参考 LocalSend common/query.rs parse_query（复核参考仓库无新增可迁移提交）：查询串经 form_urlencoded::parse 收集到 HashMap，重复同名参数由后者覆盖前者，即取最后一个值；URLSearchParams.get 只取首值，会与上游协议语义不一致",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendQueryLast(query, name)（URLSearchParams 走 getAll 取末项，兼容仅实现 get 的测试桩）；v2 upload 的 sessionId/fileId/token、v2 download 的 sessionId/fileId、v2 cancel 的 sessionId、v2 prepare-download 复用 sessionId 及两个 v2 端点的 PIN 取值全部改用末值，localSendV2PinWireError 判断是否提供 PIN 同样按末值存在性处理",
            "- 兼容性：单值/缺失/空串查询参数语义保持不变，上游无重复参数场景不受影响；重复参数时与 form_urlencoded + HashMap 的末值覆盖保持一致，避免 pin=正确&pin=错误 或 sessionId 重复时插件误用首值",
            "- 测试钩子：新增 lanTempQueryLast0771ForTestHook（纯函数 7 项 + 路由级 3 项，桌面与移动端共用：query_last_missing_returns_null、query_last_single_returns_value、query_last_duplicate_returns_last、query_last_duplicate_empty_returns_empty、upload_params_duplicate_uses_last、download_session_duplicate_uses_last、download_file_duplicate_uses_last、cancel_route_duplicate_sid_cancels_last_target、download_prepare_duplicate_pin_uses_last_wrong、upload_duplicate_pin_uses_last_wrong，两端各 10 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.770",
        title: "v2 PIN 校验错误文案对齐",
        body: [
            "- 参考 LocalSend common/pin.rs check_pin 与 web.rs prepare-download / v2.rs prepare-upload（复核参考仓库无新增可迁移提交）：需要 PIN 时，缺失凭证返回 401 error PIN required，凭证错误（含 pin= 空串）返回 401 Invalid PIN，同一来源 IP 连续 3 次失败后返回 429 Too many requests",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendV2PinWireError(pinErr, query, req)，仅在 LocalSend v2 协议响应中把内部中文 PIN 错误映射为上游英文协议文案；query.pin 存在（含空串）或 x-localsend-pin 非空视为已提供凭证，/api/localsend/v2/prepare-upload 与 /api/localsend/v2/prepare-download 均改用该映射并保留 pinRequired 标记",
            "- 兼容性：网页互传页面、面板与私有临时协议继续使用原中文 PIN 原因；PIN 校验顺序（prepare-upload 先于请求体、prepare-download 先于会话建立）、3 次失败限流与来源 IP 隔离、PIN 会话 Cookie 与一次性登录令牌均保持不变",
            "- 测试钩子：新增 lanTempPinWire0770ForTestHook（纯函数 6 项 + 路由级 6 项，桌面与移动端共用：pin_missing_maps_to_required、pin_wrong_maps_to_invalid、pin_empty_query_counts_as_provided、pin_header_counts_as_provided、pin_limited_maps_to_too_many、pin_success_returns_null、upload_missing_pin_returns_required、upload_wrong_pin_returns_invalid、download_missing_pin_returns_required、download_wrong_pin_returns_invalid、download_limited_after_three_failures_returns_too_many、upload_limited_after_failures_returns_too_many，两端各 12 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.769",
        title: "v2 发送端取消 prepare-upload 错误文案对齐",
        body: [
            "- 参考 LocalSend http/server/v2.rs prepare-upload/cancel（复核参考仓库无新增可迁移提交）：发送端在用户确认前调用 /v2/cancel 取消待确认会话时，挂起的 prepare-upload 响应为 403 且 error 文案必须为 Cancelled by sender；用户拒绝为 403 Rejected",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendPrepareFailureError(status, error, cancelledBySender)：rejected 固定返回 Rejected，cancelled 且来自发送端取消返回 Cancelled by sender，其余（本机取消、过期等）保留原错误原因；handleLocalSendCancelNotification 将待确认/活动会话被发送端取消时标记 v2CancelledBySender = true，prepare-upload 等待循环使用该 helper 输出错误文案，避免此前返回中文“发送方已取消”与上游协议不一致",
            "- 兼容性：sessionId presence 取消语义、活动/出站会话取消、超时 Timed out、本机取消原因、失败 500 及文本/自动接收/并发槽等既有行为全部保留",
            "- 测试钩子：新增 lanTempCancelWire0769ForTestHook（纯函数 4 项 + 路由级 4 项，桌面与移动端共用：prepare_failure_rejected_message、prepare_failure_cancelled_by_sender_message、prepare_failure_local_cancel_keeps_reason、prepare_failure_expired_keeps_reason、cancel_absent_sid_marks_sender_cancelled、cancel_matching_sid_marks_sender_cancelled、cancel_empty_sid_does_not_mark、local_cancel_state_without_flag_not_rewritten，两端各 8 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.768",
        title: "v2 空 sessionId 取消语义对齐",
        body: [
            "- 参考 LocalSend http/server/v2.rs cancel（复核参考仓库无新增可迁移提交）：仅当查询串完全没有 sessionId 参数（None）时按来源 IP 取消待确认会话；带 sessionId 参数则必须与待确认会话或活动会话的 session_id 完全匹配才生效，空字符串同样作为已提供值处理，不会按 IP 误取消待确认会话",
            "- 修复：src/api/lan-sync-temp.ts handleLocalSendCancelNotification 新增 sessionIdProvided 参数，路由 /api/localsend/v2/cancel 以 query.get(\"sessionId\") !== null 传入 presence；此前 String(query.get(\"sessionId\") || \"\") 把 sessionId= 空串与无参数混为一谈，同 IP 请求携带空 sessionId 会误取消尚未确认的接收会话",
            "- 兼容性：旧调用方不传第 4 参数时沿用原语义（空 sessionId 视为未提供）；无参数取消待确认会话、精确 sessionId 取消待确认/活动/出站会话、未知/过期/空白 sessionId 不误取消、来源 IP 校验与 200 空响应均保持原有行为",
            "- 测试钩子：新增 lanTempCancelPresence0768ForTestHook（路由级 11 项，桌面与移动端共用：cancel_route_absent_sid_cancels_pending、cancel_route_empty_sid_keeps_pending、cancel_route_whitespace_sid_keeps_pending、cancel_route_unknown_sid_keeps_pending、cancel_route_matching_sid_cancels_pending、cancel_route_empty_sid_keeps_active、cancel_route_matching_sid_cancels_active、cancel_route_empty_sid_keeps_outbound、cancel_route_matching_sid_aborts_outbound、cancel_route_absent_sid_other_ip_keeps_pending、cancel_route_absent_sid_missing_remote_keeps_pending，共桌面 11 项、移动端 11 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.767",
        title: "v2 共享下载错误语义对齐",
        body: [
            "- 参考 LocalSend http/server/web.rs prepare_download/download（复核参考仓库无新增可迁移提交）：download 先检查 sessionId 参数名是否存在（缺失 400 Missing sessionId.），再校验会话是否有效（无效 403 Invalid sessionId.），会话有效后才检查 fileId 参数名（缺失 400 Missing fileId.），文件不存在返回 403 Invalid fileId.",
            "- 修复：src/api/lan-sync-temp.ts 新增 parseLocalSendDownloadSessionQuery 与 parseLocalSendDownloadFileQuery，/api/localsend/v2/download 此前把缺失 sessionId/fileId 都折叠为 403 Invalid or expired download session/404 File not found，且未区分参数缺失与会话无效；现按上游顺序和错误文案返回 400/403，并保持文件实际缺失/路径越界的安全校验",
            "- 兼容性：有效会话下载文件与 Content-Disposition/限速/取消/断连清理逻辑保持不变；空字符串参数按上游 presence 语义进入校验流程（空 sessionId 返回 403 Invalid sessionId.，空 fileId 返回 403 Invalid fileId.）",
            "- 测试钩子：新增 lanTempDownloadQuery0767ForTestHook（纯函数 7 项：download_query_missing_session_returns_missing_session_id、download_query_empty_session_id_passes_presence、download_query_valid_session_missing_file_returns_missing_file_id、download_query_empty_file_id_passes_presence、download_query_invalid_session_returns_invalid_session_id、download_query_invalid_session_checked_before_file_id、download_query_decodes_url_search_params；桌面追加 6 项真实 handler 校验：handler_download_no_share_not_initialized、handler_download_missing_session、handler_download_empty_session_invalid_session、handler_download_valid_session_missing_file_id、handler_download_valid_session_invalid_file_id、handler_download_invalid_session_missing_file_id，共桌面 13 项、移动端 7 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.766",
        title: "v2 上传参数与令牌错误对齐",
        body: [
            "- 参考 LocalSend http/server/v2.rs upload/parse_query（复核参考仓库无新增可迁移提交）：upload 从查询串读取 sessionId/fileId/token，任一参数名缺失返回 400 Missing parameters；参数名存在但值为空串时仍进入会话与令牌校验，会话不存在/来源 IP 不符/会话 ID 不符/文件 ID 不符/令牌不符/文件状态非待上传统一返回 403 Invalid token or IP address",
            "- 修复：src/api/lan-sync-temp.ts 新增 parseLocalSendV2UploadParams，v2 upload 此前用 falsy 判断把 sessionId=&fileId=&token= 等空值参数误判为 400 Missing parameters，且所有 403 令牌/来源 IP 错误文案为 Invalid token，与上游不一致；现改为仅参数名缺失返回 400 Missing parameters，空值进入令牌流程返回 403 Invalid token or IP address，并保留插件自定义超长参数 400 Invalid parameters 防护",
            "- 兼容性：正常 v2 客户端使用 encodeURIComponent 参数与来源 IP 校验逻辑保持原样；无参数请求仍 400 Missing parameters 且 error/message 别名一致；已完成文件幂等重传与分片上传扩展保持不变",
            "- 测试钩子：新增 lanTempUploadQuery0766ForTestHook（纯函数 7 项：upload_query_missing_session_returns_missing、upload_query_missing_file_or_token_returns_missing、upload_query_absent_all_returns_missing、upload_query_empty_values_pass_presence、upload_query_decodes_url_search_params、upload_query_overlong_values_returns_invalid_parameters、upload_query_accepts_boundary_lengths；桌面具备原生流时追加 4 项真实 handler 校验：handler_v2_upload_missing_params、handler_v2_upload_empty_params_invalid_token、handler_v2_upload_unknown_session_invalid_token、handler_v2_upload_overlong_params_invalid_parameters，共桌面 11 项、移动端 7 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.765",
        title: "v2 文件 DTO 校验",
        body: [
            "- 参考 LocalSend model/transfer.rs FileDto/FileMetadata 与 http/server/v2.rs prepare_upload、collect_to_json.rs（复核参考仓库无新增可迁移提交）：PrepareUploadRequestDtoV2.files 的每个值均按 FileDto 反序列化，必填 id/fileName/fileType 为字符串、size 为 u64 非负整数；sha256 与 preview 为可选字符串（允许 null）；metadata 为可选对象（允许 null），其中 modified/accessed 为可选字符串（允许 null）；未知字段忽略；任一类型不符、缺字段或蛇形 fileName 都会在 serde 阶段返回 400 Invalid JSON body",
            "- 修复：src/api/lan-sync-temp.ts 新增 validateLocalSendFileDtoEnvelope，prepare-upload 校验此前允许缺 fileName/id/file_type、接受 file_name 蛇形兼容字段、允许 metadata 为非对象或未校验 modified/accessed 类型、未校验 preview/sha256 类型，现将 FileDto 全部纳入严格 DTO 校验，类型不符统一返回 400 Invalid JSON body，同时保留文件编号控制字符/不安全键、文件名长度等插件自定义安全校验",
            "- 兼容性：真实 v2 客户端发送的完整 FileDto 均通过；空 files 对象仍返回 No files provided；文件 sha256 字符串格式仍由后续现有 normalizeLanTempSha256 校验并保留原中文提示；metadata 未知扩展字段与旧版 lastModified 解析保持兼容",
            "- 测试夹具与钩子：更新 0.6.664 文件编号控制字符检查的合法 FileDto 夹具；新增 lanTempFileDto0765ForTestHook（纯函数 12 项：file_dto_accepts_minimal_required、file_dto_accepts_optional_nulls_unknown_fields、file_dto_accepts_empty_strings_and_zero_size、file_dto_rejects_non_object、file_dto_rejects_missing_or_wrong_required、file_dto_rejects_snake_case_file_name_only、file_dto_rejects_invalid_size、file_dto_rejects_wrong_sha256_or_preview_types、file_dto_rejects_wrong_metadata_and_timestamp_types、prepare_upload_accepts_valid_file_dtos、prepare_upload_rejects_invalid_file_dto_types、prepare_upload_keeps_custom_file_id_check；桌面具备原生流与 Buffer 时追加 2 项真实 handler 校验：handler_v2_prepare_upload_rejects_missing_file_type、handler_v2_prepare_upload_rejects_wrong_metadata_timestamp，共桌面 14 项、移动端 12 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.764",
        title: "v2/v3 入站 DTO 校验",
        body: [
            "- 参考 LocalSend dto_v2.rs RegisterDtoV2、model/discovery.rs protocol_type_v2、dto.rs NonceRequest、http/server/v2.rs 与 v3.rs、collect_to_json.rs（复核参考仓库无新增可迁移提交）：v2 register 请求体与 prepare-upload 的顶层 info 在服务端按 RegisterDtoV2 反序列化，缺必填字段、类型不符、protocol 非精确小写 http/https、port 超出 u16、download 非布尔等均返回 400 Invalid JSON body；v3 NonceRequest 缺 nonce 或 nonce 非字符串同样返回 400 Invalid JSON body",
            "- 修复：src/api/lan-sync-temp.ts 新增 validateLocalSendV2RegisterEnvelope，严格校验 alias/version/fingerprint 为字符串、port 为 0~65535 整数、protocol 仅接受小写 http/https，deviceModel 与 deviceType 允许 string 或 null（deviceType 未知字符串按上游回退 Desktop 不报错），download 缺省 false 且存在时必须为 boolean，忽略未知字段；v2 /register 入站此前不校验任意 JSON 都返回 200，现对非法请求返回 400 Invalid JSON body",
            "- prepare-upload 入站：validateLocalSendPrepareUploadEnvelope 现强制顶层 files 必须为对象、info 必填并按 RegisterDtoV2 严格校验，files 为空对象仍返回 400 No files provided；移除此前宽松的发送端信息字段白名单与自定字符/字段数上限；register 与 prepare-upload 的 JSON 解析失败及 400 读取错误统一为 Invalid JSON body",
            "- v3 nonce 入站：新增 validateLocalSendV3NonceEnvelope 对齐 serde NonceRequest，要求对象且 nonce 为字符串，忽略未知字段；缺失或非字符串返回 400 Invalid JSON body，后续 base64 与长度校验仍返回 Invalid nonce format / Invalid nonce",
            "- 测试夹具：源码内 4 处 prepare-upload 自检请求 info 补齐 fingerprint，并更新 0.6.664 文件编号控制字符检查的合法 info 夹具；新增 lanTempV2V3Envelope0764ForTestHook（纯函数 14 项：v2_validate_accepts_minimal_required、v2_validate_accepts_full_and_unknown_fields、v2_validate_accepts_empty_strings_and_boundary_ports、v2_validate_accepts_unknown_device_type_strings、v2_validate_rejects_non_object、v2_validate_rejects_missing_or_wrong_required、v2_validate_rejects_uppercase_or_unknown_protocol、v2_validate_rejects_invalid_port、v2_validate_rejects_wrong_optional_types、v3_nonce_validate_accepts_string_nonce、v3_nonce_validate_rejects_missing_or_non_string、prepare_upload_requires_valid_info、prepare_upload_requires_files_map、prepare_upload_accepts_valid_info_and_files；桌面具备原生流与 Buffer 时追加 5 项真实 handler 校验：handler_v2_register_rejects_empty_object、handler_v2_register_rejects_uppercase_protocol、handler_v2_prepare_upload_rejects_missing_info、handler_v3_nonce_rejects_missing_nonce、handler_v3_nonce_accepts_valid_nonce，共桌面 19 项、移动端 14 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.763",
        title: "v3 注册枚举对齐",
        body: [
            "- 参考 LocalSend dto.rs RegisterDto/RegisterResponseDto、model/discovery.rs、http/server/v3.rs、http/client/v3.rs 与 collect_to_json.rs（复核参考仓库无新增可迁移提交）：v3 注册报文直接复用 SCREAMING_SNAKE_CASE 枚举，protocol 线上值必须为大写 HTTP/HTTPS，deviceType 必须为大写 MOBILE/DESKTOP/WEB/HEADLESS/SERVER；插件此前客户端发小写 protocol/deviceType，真实服务端 serde 反序列化直接返回 400 Invalid JSON body，服务端响应也回小写 deviceType，真实客户端解析响应失败",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendV3ProtocolValue、localSendV3DeviceTypeValue、normalizeLocalSendV3DeviceType 与 buildLocalSendV3RegisterRequestPayload、buildLocalSendV3RegisterResponsePayload，v3 注册客户端 lanTempLocalSendV3Register 与服务端 handleLocalSendV3Register 共用同一套大写线上值映射，客户端解析响应后再归一为内部小写设备类型；未知设备类型请求/响应均省略可选字段",
            "- 入站校验：新增 validateLocalSendV3RegisterEnvelope 对齐 serde RegisterDto，严格校验 alias/version/token 为字符串、port 为 0~65535 整数、protocol 仅接受 HTTP/HTTPS、deviceModel 为字符串或 null、deviceType 为五个大写枚举之一或 null、hasWebInterface 为布尔值，忽略未知字段；缺字段、大小写不符或 JSON 解析失败与上游 collect_to_json 一致返回 400 Invalid JSON body（v3 nonce 的 400 JSON 解析失败也统一为 Invalid JSON body）",
            "- 测试钩子：新增 lanTempV3RegisterWire0763ForTestHook（纯函数校验桌面与移动端共用 20 项：protocol_http_maps_to_HTTP、protocol_https_maps_to_HTTPS、protocol_mixed_and_default_inputs、device_type_all_five_map_uppercase、device_type_unknown_maps_empty、request_payload_maps_uppercase_wire_enums、request_payload_https_omits_unknown_optionals、response_payload_maps_uppercase_device_type、response_payload_omits_disabled_flags、client_device_type_normalizes_uppercase_to_lowercase、validate_accepts_canonical_v3_register、validate_accepts_https_nulls_optionals_and_unknown_fields、validate_accepts_empty_text_fields_and_all_device_types、validate_accepts_boundary_ports、validate_rejects_non_object_bodies、validate_rejects_missing_or_wrong_required_fields、validate_rejects_lowercase_or_unknown_protocol、validate_rejects_port_out_of_range_or_non_integer、validate_rejects_invalid_device_type、validate_rejects_wrong_optional_types；桌面具备原生流与 Buffer 时追加直接调用 handleLocalSendV3Register 的 4 项：handler_accepts_valid_v3_register_with_uppercase_response、handler_rejects_empty_object_with_400_invalid_json_body、handler_rejects_lowercase_protocol_with_400_invalid_json_body、handler_rejects_malformed_json_with_400_invalid_json_body，共桌面 24 项、移动端 20 项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.762",
        title: "错误响应兼容",
        body: [
            "- 参考 LocalSend dto.rs ErrorResponse 与 client/mod.rs into_error（复核参考仓库无新增可迁移提交）：上游 LocalSend 客户端与服务端错误响应字段均为 message，客户端解析失败时回退展示整段 JSON 原文；插件此前所有 LocalSend 兼容接口（v2/v3、共享下载、网页互传 JSON 接口）错误体只含 error 字段，真实客户端无法显示具体原因，只能展示 {\"error\":\"...\"} 原始文本",
            "- 修复：src/api/lan-sync-temp.ts 新增 withLocalSendErrorMessage(status, payload)，对 LocalSend 处理入口、网页互传 JSON 响应以及 lan-sync.ts 中 LocalSend 路径的兜底异常统一补充 message 字段并保留既有 error 字段与 pinRequired 等附加字段；状态码 < 400、非对象负载、空错误文本、已带显式 message 的负载保持原样且不修改调用方传入对象",
            "- 测试钩子：新增 lanTempErrorShape0762ForTestHook（桌面与移动端均为 12 项：adds_message_alias_for_400、adds_message_alias_for_500、preserves_explicit_message、fills_empty_message_from_error、skips_success_status、skips_non_object_payload、preserves_extra_fields、does_not_mutate_input、skips_empty_error、skips_missing_error、handler_404_error_includes_message、handler_405_v3_error_includes_message）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.761",
        title: "随机数编码对齐",
        body: [
            "- 参考 LocalSend util/base64.rs 的 URL_SAFE_NO_PAD 与 crypto/nonce.rs 长度校验（复核参考仓库无新增可迁移提交）：上游 v3 nonce 统一使用 URL 安全 base64url 字母表（A-Z a-z 0-9 - _）且不带 = 填充，32 字节随机数编码为 43 位字符串；插件此前按标准 base64 生成 44 位带 = 的值，解码也只接受 + / 与 = 填充，真实 LocalSend v3 客户端发来的 43 位无填充 nonce 会被拒绝为 Invalid nonce format，插件向真实客户端发出的 nonce 同样无法被解码",
            "- 修复：src/api/lan-sync-temp.ts 改用纯 Uint8Array 实现 URL_SAFE_NO_PAD 编解码（移动端无 Node Buffer 也可用），生成 32 字节 nonce 为 43 位无填充 URL 安全字符串；校验严格拒绝 + / =、首尾空白、长度模 4 余 1 与非规范尾随位，保留 16~128 字节边界与 Invalid nonce format / Invalid nonce 错误区分，服务端 /api/localsend/v3/nonce 与客户端 v3 nonce 交换共用同一实现",
            "- 测试钩子：新增 lanTempV3NonceUrlSafe0761ForTestHook（桌面与移动端均为 13 项：encode_rfc4648_url_safe_no_pad、encode_32_bytes_url_safe_43_chars、encode_lengths_without_padding、decode_url_safe_roundtrip、decode_accepts_16_and_128_bytes、decode_accepts_32_bytes_dash_underscore_nonce、decode_rejects_padded_standard_base64、decode_rejects_plus_or_slash、decode_rejects_whitespace、decode_rejects_bad_length_mod4_1、decode_rejects_noncanonical_trailing_bits、decode_rejects_out_of_range_lengths、generated_nonce_url_safe_32_bytes_unique）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.760",
        title: "定时清理临时产物",
        body: [
            "- 参考 Syncthing CleanupIntervalS=3600 定时清理与 KeepTemporariesH=24 临时文件生命周期语义（复核参考仓库无新增可迁移提交）：插件此前只在服务启动或面板/窗口打开时清理过期临时暂存目录与分片文件，服务长期运行时中断遗留的产物可能一直保留到重启",
            "- 修复：src/api/lan-sync.ts 在服务启动时开启 unref 运行期定时器，默认每 1 小时调用一次串行清理队列，单次清理完成后再排下一次避免任务堆积；停止服务、监听意外关闭或重启时以代数令牌取消旧定时器与旧清理回调的重排，避免后台残留任务；定时清理与启动清理统一输出已清理数量及扫描截断/错误数，removed 为 0 但存在截断或错误时也记录详细日志",
            "- 测试钩子：新增 lanTempPeriodicCleanup0760ForTestHook（桌面 7 项：hourly_interval_constant、periodic_timer_scheduled_unref、periodic_cleanup_removes_stale_artifact、fresh_artifact_preserved、stop_clears_timer_and_reschedules、stop_prevents_further_cleanup、restart_runs_cleanup_again；移动端无 Node 文件系统返回 no_native_fs_on_mobile 跳过项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.759",
        title: "上传流关闭收口",
        body: [
            "- 参考 LocalSend 上传保存对正文提前断开返回失败与断点续传偏移语义（复核参考仓库无新增可迁移提交）：0.6.758 已为有界 JSON 正文读取补齐 aborted/close 收口，但同步回退的整文件/分片上传流只监听 data/end/error/aborted，客户端在正文未完成时仅触发 close 而未触发 aborted/error 时 Promise 会悬挂且文件句柄不释放",
            "- 修复：src/api/lan-sync-temp.ts 的 streamLocalSendUploadSync 与 streamLocalSendUploadChunkSync 新增 close 监听，未 settled 即按上传连接已关闭拒绝；整文件关闭句柄并保留错误类型，分片上传保留已写偏移 received 以便浏览器按偏移续传，正常 end 后迟到的 close/aborted 由 settled 保护不覆盖原结果，超限自销毁触发的 close 不覆盖超限错误",
            "- 测试钩子：新增 lanTempUploadClose0759ForTestHook（桌面 6 项：fallback_full_close_before_end_rejects_and_closes_fd、fallback_chunk_close_reports_received_and_resumes、fallback_full_aborted_message_preserved、fallback_chunk_error_event_rejected_with_offset、fallback_full_late_close_after_end_ignored、fallback_full_oversize_not_overridden_by_close；移动端无 Node 文件系统返回 no_native_stream_on_mobile 跳过项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.758",
        title: "请求体中断收口",
        body: [
            "- 参考 LocalSend collect_limited 对中断正文返回失败与 Syncthing 入站请求边界校验语义（复核参考仓库无新增可迁移提交）：插件私有临时协议与 LocalSend 的 JSON 请求体读取只监听 data/end/error，客户端在正文未接收完成前断开（aborted/close）时，若运行时未补发 error，处理函数会永久等待不会到达的 end",
            "- 修复：src/api/lan-sync-temp.ts 抽取 readBoundedJsonBody 统一私有临时协议与 LocalSend 的有界 JSON 读取，保留声明长度与流式超限 413、非法 JSON 400，并新增 aborted/close 监听，未完成即立即以 400 拒绝；已正常结束或已判超限后到达的迟到事件由 settled 保护不覆盖原结果",
            "- 测试钩子：新增 lanTempBodyAbort0758ForTestHook（桌面 7 项：temp_aborted_rejects_400、temp_close_before_end_rejects_400、localsend_aborted_rejects_400、localsend_close_before_end_rejects_400、valid_json_resolves_and_late_close_ignored、declared_oversize_413_not_overridden、invalid_json_rejects_400；移动端无 Node 流返回 no_native_stream_on_mobile 跳过项）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.757",
        title: "共享临时目录递归兜底",
        body: [
            "- 参考 LocalSend 临时会话产物清理与 Syncthing 目录递归删除语义（复核参考仓库无新增可迁移提交）：移动端共享目录桥接 removeSharedEntry 对非空目录可能只允许删除空目录或直接报错，过期清理遇到残留文件的 .syfe-temp-* 暂存目录时单次删除失败会永久残留",
            "- 修复：src/api/lan-sync-temp.ts 在共享目录清理中新增 removeLanTempSharedArtifactTree，目录优先保持单次删除快路径，失败后逐项列出并叶到根递归删除文件与子目录再重试删除目录；递归限制深度 16 层、条目 5000 项，列表截断/超限/重试失败写入 errors 并在下一轮重试，不误删普通文件",
            "- 测试钩子：新增 lanTempSharedTreeRemoval0757ForTestHook（桌面与移动端均 7 项：recursive_fallback_removes_nested_tree、recursive_fallback_leaf_to_root_order、empty_dir_removed_without_extra_listing、truncated_list_reports_error_and_keeps_dir、retry_failure_reports_both_reasons、depth_limit_reports_error、file_artifact_removed_without_listing）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.756",
        title: "停服连接即时回收",
        body: [
            "- 参考 LocalSend server/mod.rs 停服语义（Hard-drop connections that are still being served, so that no client keeps talking to the stopped server；复核参考仓库无新增可迁移提交）：当前停止局域网同步服务或关闭 LocalSend HTTPS 旁路时只调用 server.close()，空闲 keep-alive 与正在传输的连接仍可继续发送请求，界面显示服务已停止/HTTPS 已关闭后旧连接仍能访问临时收发与同步接口",
            "- 修复：src/api/lan-sync-temp.ts 新增 closeLanHttpServerNow，先停止监听再关闭空闲连接并强制销毁所有存活连接（各步骤容错且兼容缺少新方法的旧 Node）；src/api/lan-sync.ts 的 stopLocalSendHttpsServer、stopLanSyncServer 以及主监听意外关闭分支统一改用该逻辑回收遗留连接",
            "- 测试钩子：新增 lanTempServerShutdown0756ForTestHook（桌面 5 项：shutdown_helper_noop_safe、shutdown_order_close_idle_all、shutdown_tolerates_errors_and_missing、listener_stopped_and_keepalive_destroyed、active_request_aborted；移动端 4 项：前 3 项纯逻辑检查 + no_native_http_on_mobile）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.755",
        title: "过期临时清理串行队列",
        body: [
            "- 参考 Syncthing 顺序清理循环与 LocalSend 清理互斥/收口语义（复核参考仓库无新增可迁移提交）：cleanupStaleLanTempArtifacts 会被服务启动、开机恢复与临时收发面板/窗口打开几乎同时触发，当前没有串行化；并发调用会同时扫描同一目录、重复计数 removed，安卓共享目录先删后另一路再删还会产生 ENOENT 错误",
            "- 修复：src/api/lan-sync-temp.ts 新增 enqueueLanTempCleanupTask 串行队列（尾部链保证前序成功或失败后才执行下一任务），cleanupStaleLanTempArtifacts 改为入队调用 cleanupStaleLanTempArtifactsSerial；单次清理拒绝只返回给该调用方且不阻塞后续清理，返回值/参数语义保持不变",
            "- 测试钩子：新增 lanTempCleanupSerial0755ForTestHook（桌面 7 项：enqueue_runs_tasks_in_order_without_overlap、enqueue_returns_task_results、enqueue_continues_after_failure、enqueue_rejection_only_to_owner、concurrent_cleanup_removes_once、concurrent_cleanup_scans_serial、concurrent_cleanup_preserves_fresh；移动端 5 项：前 4 项队列检查 + no_native_fs_on_mobile）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.754",
        title: "共享目录清理递归与截断标记",
        body: [
            "- 参考 Syncthing 过期临时文件清理与分页/截断目录读取语义（复核参考仓库无新增可迁移提交）：0.6.753 已为安卓共享目录加入子目录递归清理，但直接使用 sharedListDir 丢弃了桥接目录列表的 truncated 标记；共享目录条目超过桥接上限时只清理已返回部分，调用方无法得知清理不完整",
            "- 修复：src/api/lan-sync-temp.ts 抽取 walkLanTempSharedCleanupTree 共享目录有界递归清理 helper（可注入 listDetailed/remove/join 适配器），cleanupStaleLanTempArtifacts 共享分支改用 sharedListDirDetailed，列表 truncated=true 时置结果 truncated=true 并继续清理已返回条目；保留活动路径跳过、.git/.svn/.hg/node_modules 剪枝、深度 8/条目预算 5000、子目录列表错误不中止其它目录语义",
            "- 测试钩子：新增 lanTempSharedCleanupWalk0754ForTestHook（桌面与移动端均 9 项：shared_nested_old_removed、shared_active_kept、shared_fresh_and_regular_kept、shared_pruned_dirs_kept、shared_depth_limit_kept、shared_counts_consistent、shared_active_released_then_removed、shared_truncated_flag_on_list_truncation、shared_nested_list_error_continues）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.753",
        title: "递归清理子目录重传暂存",
        body: [
            "- 参考 Syncthing 过期临时文件清理与 LocalSend 重传临时产物可回收语义（复核参考仓库无新增可迁移提交）：0.6.744/0.6.751 已把 .syfe-retransmit-*.part 纳入过期清理并跳过活动路径，但 cleanupStaleLanTempArtifacts 只扫描接收目录顶层；已完成文件幂等重传的暂存位于已保存文件同目录，当接收文件保存到 sub/ 等子目录时，中断重传遗留的隐藏 .syfe-retransmit-*.part 位于子目录内，永远不会被清理",
            "- 修复：src/api/lan-sync-temp.ts 的 cleanupStaleLanTempArtifacts 对本地目录与安卓共享目录均改为有界递归扫描：子目录内候选 .syfe-retransmit-*.part（以及任意层插件临时产物）按同样 24 小时阈值清理，活动路径与活动会话暂存仍跳过；递归深度上限 LAN_TEMP_CLEANUP_MAX_DEPTH=8、条目预算 LAN_TEMP_CLEANUP_MAX_ENTRIES=5000，超预算置 truncated=true，剪枝 .git/.svn/.hg/node_modules，本地跳过符号链接，不可读子目录不中止其它目录清理",
            "- 测试钩子：新增 lanTempNestedRetransmitCleanup0753ForTestHook（桌面 8 项：constants_and_prune_rules、nested_old_removed、active_nested_kept、fresh_nested_kept、pruned_dirs_kept、depth_limit_kept、counts_consistent、active_released_then_removed；移动端 2 项：constants_and_prune_rules、no_native_fs_on_mobile）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.752",
        title: "共享下载错误响应写出异常保护",
        body: [
            "- 参考 LocalSend web.rs 下载错误响应与 Syncthing 连接收口语义（复核参考仓库无新增可迁移提交）：0.6.750 已捕获 prepare-download 正常清单 sendJson 异常，但 sendLocalSendDownloadError 与 prepare-download 三处 403 拒绝分支仍直接调用 json 写出；连接在可写检查后瞬间断开时 json 可能抛出，异常中断请求处理且拒绝响应未统一收口",
            "- 修复：src/api/lan-sync-temp.ts 的 sendLocalSendDownloadError 统一捕获 json 写出异常并返回 false（已销毁/已结束/空响应仍先跳过且不调用 json），prepare-download 等待拒绝、确认失败与共享/会话失效三处 403 分支全部改用 sendLocalSendDownloadError；共享下载全部错误响应均经可写检查与异常捕获",
            "- 测试钩子：新增 lanTempDownloadErrorThrow0752ForTestHook（桌面与移动端均 6 项：json_throw_returns_false、json_throw_status_preserved、dead_response_skips_json、ended_response_skips_json、null_response_skips_json、success_path_unchanged）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.751",
        title: "过期临时清理跳过活动下载与重传暂存",
        body: [
            "- 参考 Syncthing 过期临时文件清理与 LocalSend 在途临时文件隔离语义（复核参考仓库无新增可迁移提交）：0.6.744 已把 .syfe-ldl-*.part 与 .syfe-retransmit-*.part 纳入过期清理候选，但 cleanupStaleLanTempArtifacts 只跳过进行中会话的 .syfe-temp-* 暂存目录，不识别正在流式写入的下载暂存与重传暂存；慢速/大文件传输超过 24 小时后若触发启动/面板/手动清理，可能删除在途 .part 导致写入失败或落盘内容丢失",
            "- 修复：src/api/lan-sync-temp.ts 新增按规范化绝对路径（统一分隔符、折叠重复斜杠、忽略大小写）引用计数的活动临时产物登记 registerActiveLanTempArtifact/isActiveLanTempArtifactPath，抽出 shouldSkipLanTempCleanupCandidate 统一判定（非候选、活跃暂存目录、活动路径均跳过），桌面本地与安卓共享目录两条清理路径共用；客户端共享下载打开暂存后登记、失败清理 finally 与成功改名落盘后释放；幂等重传 .syfe-retransmit 暂存登记并在上传 finally 释放",
            "- 测试钩子：新增 lanTempActiveArtifactCleanup0751ForTestHook（桌面与移动端均 8 项：active_path_skipped_and_normalized、released_path_not_skipped、different_directory_not_skipped、active_staging_dir_skipped、inactive_staging_dir_not_skipped、refcount_release_order、double_release_idempotent、normal_file_always_skipped）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.750",
        title: "共享下载会话过期清理与发送异常收口",
        body: [
            "- 参考 LocalSend web.rs download 校验会话有效性与 Syncthing 连接/读写收口语义（复核参考仓库无新增可迁移提交）：已接受共享下载会话按 4 小时 TTL 清理此前只在 prepare-download 触发，download 路径直接读取 rt.sessions 而不清理，过期 sessionId 在无新 prepare-download 时仍可继续下载；prepare-download 在响应检查通过后若 json 写响应抛出（对端在检查与写头之间断开），异常向上抛出且新建会话未回收",
            "- 修复：src/api/lan-sync-temp.ts 新增 LOCALSEND_DOWNLOAD_SESSION_TTL_MS（4 小时），pruneLocalSendDownloadSessions 支持传入 now，新增 resolveLocalSendDownloadSession 在 download 路径先按同一 TTL 清理再校验来源 IP，handleLocalSendDownloadFile 改用该入口；sendPreparedDownloadPayload 捕获 sendJson 异常并调用 onAbort 回收新建会话、返回 false（payload 构造异常仍向上抛出）",
            "- 测试钩子：新增 lanTempDownloadSessionCleanup0750ForTestHook（桌面与移动端均 8 项：expired_session_rejected_on_download、fresh_session_resolves_same_ip、wrong_ip_rejected_and_session_kept、empty_session_id_safe、send_json_throw_returns_false、send_json_throw_calls_on_abort、send_json_throw_without_abort_safe、success_path_unchanged）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.749",
        title: "停止共享下载中止在途传输",
        body: [
            "- 参考 LocalSend web.rs/cli web_link.rs 共享结束语义（复核 Syncthing 本地 3875bc416、Syncthing Android 581a252fd、LocalSend c9c3e3fc0 均无新增可迁移提交）：停止共享时释放响应方并重启服务断开旧连接；当前 stopLanTempDownloadShare/startLanTempDownloadShare/resetLanTempDownloadShareForTest 仅调用 clearWebDownloadRequests 清理请求与会话，不中止仍在流式发送的 handleLocalSendDownloadFile，停止或替换共享后旧文件仍继续发送",
            "- 修复：src/api/lan-sync-temp.ts 在共享下载运行时新增 activeDownloads 集合（共享运行时初始化与旧状态兜底均补齐 Set），新增 abortActiveDownloadsForShare(rt, share?) 按共享筛选中止活动下载并逐项容错，clearWebDownloadRequests 末尾统一中止全部活动下载；handleLocalSendDownloadFile 登记流式发送条目，abort 时 closeAll() 销毁读取流/释放句柄并 res.destroy() 中断响应，流结束正常收口时注销条目",
            "- 测试钩子：新增 lanTempActiveDownloadAbort0749ForTestHook（桌面与移动端均 6 项：matching_share_returns_count、matching_share_aborted、nonmatching_share_kept、clear_aborts_remaining、throwing_abort_isolated、legacy_runtime_without_set_safe）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.748",
        title: "共享下载响应写入空闲超时",
        body: [
            "- 参考 Syncthing 连接/读写超时与 LocalSend 下载响应收口语义（复核参考仓库无新增可迁移提交）：0.6.747 已为客户端共享下载正文等待增加空闲超时，但服务端 handleLocalSendDownloadFile 在 res.write(buf) 返回 false 时仍无界等待 drain/close；客户端停止读取但保持 TCP 连接（接收窗口耗尽/浏览器卡死）时，读取流与文件句柄永久占用、限速队列无法释放",
            "- 修复：src/api/lan-sync-temp.ts 新增 LOCALSEND_DOWNLOAD_WRITE_IDLE_TIMEOUT_MS（120 秒）与 waitTempDownloadResponseDrain(res, timeoutMs)，返回 drain/closed/timeout；等待前/后检查响应已 destroyed/writableEnded 直接按 closed 处理，监听 drain/close 并清理另一监听与定时器；共享下载写响应块遇背压时改用该入口，timeout 时 closeAll() 关闭读取流/句柄并 res.destroy() 释放连接，closed 时仅收口读取流",
            "- 测试钩子：新增 lanTempDownloadDrainIdle0748ForTestHook（桌面与移动端均 8 项：timeout_default_120s、waits_until_drain、drain_resolves_drain、close_resolves_closed、timeout_resolves_timeout、already_destroyed_closed、already_ended_closed、drain_wins_and_cleans）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.747",
        title: "共享下载客户端正文空闲超时",
        body: [
            "- 参考 Syncthing 连接/读写超时与 LocalSend HTTP 客户端超时、上传空闲超时（复核参考仓库无新增可迁移提交）：上传已设 LOCALSEND_UPLOAD_IDLE_TIMEOUT_MS 空闲超时，但客户端 lanTempLocalSendDownloadFile 仅在等待响应头时设 headerTimer，收到 200 响应头后清除且未再计时；对端发出响应头后卡死或连接半开时，下载会永久停在等待正文 data/end，占用暂存文件与句柄，直到用户手动取消",
            "- 修复：src/api/lan-sync-temp.ts 新增 LOCALSEND_DOWNLOAD_IDLE_TIMEOUT_MS（120 秒）与 createTempDownloadBodyIdleGuard（arm/pause/stop），在响应头到达后启用正文空闲计时；收到数据块暂停计时，写盘/限流处理完恢复读取后重新计时；响应结束、失败、取消或成功时停止；空闲超时以 TimeoutError 失败收口，销毁连接并等待写入队列落定后清理 .part，非 200 错误响应正文读取同样受空闲超时约束",
            "- 测试钩子：新增 lanTempDownloadBodyIdle0747ForTestHook（桌面与移动端均 6 项：timeout_default_120s、idle_fires_after_timeout、pause_prevents_idle、arm_after_pause_fires、stop_prevents_idle_and_rearm、one_shot_without_rearm）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.746",
        title: "共享下载错误响应断连保护",
        body: [
            "- 参考 Syncthing 连接取消与 LocalSend 下载响应收口语义（复核参考仓库无新增可迁移提交）：0.6.734/0.6.742 已为共享下载写响应头与 prepare-download 复用分支补齐断连检查，但 handleLocalSendDownloadFile 在异步可读性校验与异步打开文件失败/非普通文件分支仍直接 json(res, ...)，prepare-download 初始未初始化与 PIN 拒绝分支同样未检查响应可写，客户端在 await 期间断开后会向已销毁/已结束响应补写错误包",
            "- 修复：src/api/lan-sync-temp.ts 新增 sendLocalSendDownloadError(res, json, status, payload)，统一在发送 403/404/500/507 错误响应前复用 localSendDownloadResponseAlive；共享下载文件校验失败、打开失败、非普通文件及 prepare-download 未初始化/PIN 拒绝分支全部改用该入口，断开时跳过无效响应写入",
            "- 测试钩子：新增 lanTempDownloadErrorAlive0746ForTestHook（桌面与移动端均 5 项：alive_sends_payload、destroyed_skips_send、ended_skips_send、null_skips_send、status_code_preserved）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.745",
        title: "移动端代理上传分片磁盘预检",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 接收前磁盘余量保护与取消优先语义（复核参考仓库无新增可迁移提交）：0.6.743 已为桌面私有临时协议分片上传与 LocalSend v2 整文件上传补齐写入前磁盘余量预检，但移动端代理临时上传 tempUpload 写入分片前仍未检查接收目录磁盘余量，可能写满设备存储",
            "- 修复：src/api/lan-sync-temp.ts 抽出 tempAgentUploadDiskCheckFailure(action, message)，移动端代理 tempUpload 在分片写入与限速前调用 lanTempCheckIncomingDiskSpace；复用 tempUploadDiskCheckAction 保证取消/过期优先，失效会话清理暂存并返回 409 Transfer cancelled（不改写终态），仅活动会话空间不足才异步标记 failed 并返回 507（共享存储不支持检查时内部跳过）",
            "- 测试钩子：新增 lanTempAgentUploadDiskGuard0745ForTestHook（桌面与移动端均 5 项：cancelled_returns_409、low_returns_507_with_message、low_falls_back_to_chinese_message、ok_returns_null、combination_table）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.744",
        title: "过期清理覆盖幂等重传暂存",
        body: [
            "- 参考 Syncthing 过期临时文件统一清理与 LocalSend 重传临时产物可回收语义（复核参考仓库无新增可迁移提交）：0.6.741 将已完成文件幂等重传暂存改为目标同目录的 .syfe-retransmit-<session>-<index>.part，但 cleanupStaleLanTempArtifacts 的候选判定只识别 .syfe-temp-* 目录与共享下载 .syfe-ldl-*.part，重传中断遗留的同目录隐藏 .part 不在过期清理范围内，会永久残留",
            "- 修复：src/api/lan-sync-temp.ts 抽出 isLanTempStaleArtifactName(name, isDir)：保留 .syfe-temp-* 仅目录判定与 .syfe-ldl-*.part 判定，新增识别 .syfe-retransmit-*.part（仅文件，目录同名不误删），cleanupStaleLanTempArtifacts 桌面本地与安卓共享目录两条清理路径共用该判定，并按既有时长阈值清理",
            "- 测试钩子：新增 lanTempStaleArtifactName0744ForTestHook（桌面与移动端均 6 项：temp_dir_candidate、temp_file_not_candidate、ldl_part_candidate、retransmit_part_candidate、retransmit_dir_not_candidate、normal_file_not_candidate）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.743",
        title: "上传磁盘预检取消优先收口",
        body: [
            "- 参考 LocalSend 接收端取消后不再写入失败状态或返回误导响应的终态优先语义（复核参考仓库无新增可迁移提交）：私有临时协议分片上传与 LocalSend v2 整文件上传在 await 异步磁盘空间检查返回后，先处理磁盘不足分支；若检查期间会话已被取消/过期/裁剪且磁盘结果不足，会先尝试 failTempState（已被终态保护忽略）再返回 507 空间不足，而不是 409 取消并清理暂存",
            "- 修复：src/api/lan-sync-temp.ts 新增 tempUploadDiskCheckAction(dead, diskOk) 统一返回 cancelled / low / ok，取消优先于磁盘不足；私有协议分片上传在 cancelled 时清理暂存并返回 409，仅活动会话 low 时标记失败并返回 507；LocalSend v2 整文件上传用 isLocalSendUploadSessionLive 判定存活，cancelled 时走 discardCancelledUpload 清理暂存并回 409，避免对已完成文件重传或活动会话误判",
            "- 测试钩子：新增 lanTempDiskCheckAction0743ForTestHook（桌面与移动端均 5 项：dead_low_cancelled、dead_ok_cancelled、alive_low_low、alive_ok_ok、combination_table）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.742",
        title: "共享下载复用响应断连防护",
        body: [
            "- 参考 LocalSend web 下载请求在响应连接断开后不再继续派发清单的语义（复核参考仓库无新增可迁移提交）：0.6.735 只对新建共享下载会话检查了响应连接；复用已有 sessionId 的已建立会话、复用同一 sessionId 的待确认请求在客户端断开后仍会异步构造文件清单并尝试写 200，可能抛写已销毁响应异常或做无用枚举；拒绝/未初始化分支也直接写 403",
            "- 修复：src/api/lan-sync-temp.ts 新增 sendPreparedDownloadPayload(res, sendJson, buildPayload, onAbort)，在异步构造 payload 前与构造后都调用 localSendDownloadResponseAlive 检查，不可写时跳过发送并触发 onAbort；新会话分支沿用 onAbort 回收孤立会话，复用已建立会话/复用待确认请求分支不回收已有会话；prepare-download 的 403/未初始化响应统一先检查响应可写",
            "- 测试钩子：新增 lanTempDownloadReuseAlive0742ForTestHook（桌面与移动端均 8 项：alive_returns_true、alive_sends_payload、pre_dead_skips_build、writable_ended_skips_build、dies_during_build_skips_json、dies_during_build_aborts、no_abort_callback_safe、builder_error_propagates）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.741",
        title: "已完成文件幂等重传暂存隔离",
        body: [
            "- 参考 LocalSend 收到已完成文件重复上传（响应丢失幂等重试）时按首次保存目标覆盖并自行处理临时文件的语义（复核参考仓库无新增可迁移提交）：v2 upload 对 alreadyDone 文件仍调用 tempDirReadyAsync 重建共享 .syfe-temp-* 暂存目录并写入 ${index}.part；首轮完成时该目录已被清理，重传成功后已完成分支不再清理暂存目录，留下空 .syfe-temp-* 目录；会话仍在接收其他文件时重传还会与共享暂存目录耦合",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendRetransmitPartPath(pathMod, destAbs, sessionId, index)，已完成文件幂等重传改用目标同目录的稳定隐藏暂存文件 .syfe-retransmit-<session>-<index>.part，与目标同盘以便原子覆盖且成功后随改名消失；跳过 tempDirReadyAsync 不再重建共享暂存目录，仅确保目标父目录存在并校验重传暂存文件位于接收根内；分片重传沿用同一路径可续传，不同文件下标互不冲突",
            "- 测试钩子：新增 lanTempRetransmitPart0741ForTestHook（桌面与移动端均 6 项：same_directory、expected_basename、not_in_staging_dir、stable_across_calls、different_index、sanitized_session）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.740",
        title: "共享下载失败清理等待写入队列",
        body: [
            "- 参考 Syncthing 接收端写入完成后再收尾清理的串行语义（复核参考仓库无新增可迁移提交）：Shared 下载失败/取消时 fail() 立即调用 cleanupPart() 关闭写入句柄并删除 .part，但数据队列中可能仍有在途 fs.promises 写入与哈希校验；在 Windows 上句柄尚未关闭时删除失败会被吞掉，留下残留 .part 文件",
            "- 修复：src/api/lan-sync-temp.ts 新增 tempDownloadFailureCleanupAfterQueue(queue, cleanup)，fail() 捕获当前写入队列并在队列成功或失败落定后再执行关闭句柄与删除暂存，再统一拒绝下载 Promise；数据块排队不再把 fail 串进 queue 链，改为独立 catch 触发，避免 fail 等待自身造成死锁；取消时队列内任务因 settled/AbortError 快速结束",
            "- 测试钩子：新增 lanTempDownloadAbortQueue0740ForTestHook（桌面与移动端均 5 项：cleanup_waits_for_queue、cleanup_runs_after_queue、rejected_queue_still_cleans、resolved_queue_cleans、cleanup_runs_once）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.739",
        title: "共享下载声明长度限流与截断核对",
        body: [
            "- 参考 Syncthing 发送端按声明大小读取/截断检测语义（复核参考仓库无新增可迁移提交）：共享下载服务端在打开文件后按 stat.size 写入 Content-Length，但 createReadStream 未限定 start/end；文件在共享打开后被追加增长时会发送超过 Content-Length 的字节破坏 HTTP 响应，源文件被截短时流提前 end 仍正常 res.end，无法明确标识截断；空文件也创建无意义的读取流",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendDownloadReadRange(declaredSize) 返回 start=0/end=size-1 并传给 handle.createReadStream 与回退 fs.createReadStream；声明长度为 0 时关闭句柄并直接正常结束响应；新增 localSendDownloadStreamComplete(declaredSize, sentBytes) 在流 end 收尾核对已发送字节数，不一致时销毁响应让客户端感知截断，不再静默结束",
            "- 测试钩子：新增 lanTempDownloadRange0739ForTestHook（桌面与移动端均 10 项：range_positive、range_single_byte、range_zero_null、range_negative_null、range_nan_null、complete_equal、complete_empty、complete_short_false、complete_over_false、complete_nan_false）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.738",
        title: "共享下载文件校验阶段取消响应",
        body: [
            "- 参考 LocalSend 用户取消后立即停止后续文件处理语义（复核参考仓库无新增可迁移提交）：共享下载 startLanTempDownloadShare 在解析真实共享根 await 之后未复查取消，扫描完成后逐文件调用 lanTempAssertShareFileReadableAsync 复核可读性期间也不检查取消信号；大型共享计划取消后仍会继续复核全部文件并把剩余文件逐个 stat/lstat，取消错误还可能被误映射为路径越界提示",
            "- 修复：src/api/lan-sync-temp.ts 解析共享根后立即 checkAbort；抽出 lanTempVerifyShareFilesReadableAsync(files, allowedRoots, signal, assertFn)，在每个文件复核前后检查取消，取消/AbortError 原样抛回已取消错误不再映射成 ENOENT 或路径越界；保留 missing/escape 原有中文错误文案",
            "- 测试钩子：新增 lanTempShareVerifyCancel0738ForTestHook（桌面与移动端均 7 项：no_roots_skips_assert、all_files_verified、pre_aborted_skips_first、abort_mid_loop_stops_next、abort_inside_assert_keeps_abort_error、missing_file_message、escape_file_message）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.737",
        title: "共享下载启动阶段取消防护",
        body: [
            "- 参考 LocalSend 用户取消即停止请求/写入语义（复核参考仓库无新增可迁移提交）：共享下载客户端 lanTempLocalSendDownloadFile 在入口、接收目录解析、建目录与磁盘预检、打开 .part 暂存文件、建立 TLS 连接等启动阶段 await 期间未复查取消信号，已取消任务仍可能继续建目录、创建暂存文件甚至发起 TLS 连接，直到进入下载 Promise 才注册 abort 监听",
            "- 修复：src/api/lan-sync-temp.ts 新增 tempDownloadStageAlive(signal)，并在入口、resolveLanTempReceiveDirAsync、ensureTempDirAsync、磁盘预检、openLanTempPartWriterAsync、openLocalSendTlsSocket 各 await 之后复查取消；入口已取消直接抛 AbortError，不创建目录或文件；打开暂存后取消关闭句柄并删除空暂存；TLS 建立后取消销毁连接并关闭/删除暂存",
            "- 测试钩子：新增 lanTempDownloadStartCancel0737ForTestHook（桌面与移动端均 8 项：idle_signal_proceeds、no_signal_proceeds、null_signal_proceeds、aborted_signal_stops、aborted_objects_stop、active_objects_proceed、abort_error_is_abort、matches_finalize_guard）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.736",
        title: "共享下载重复等待断连不误过期",
        body: [
            "- 参考 LocalSend web.rs prepare-download 会话等待与 web_download 并发请求语义（复核参考仓库无新增可迁移提交）：prepare-download 允许同一来源 IP 使用同一 sessionId 重复等待待确认请求，多个连接共享同一个 pending 记录；此前任意一路连接关闭都会把整个请求标记为 expired 并从 rt.requests 删除、通知所有 waiter 失败，导致仍在线的重复等待连接被误判过期",
            "- 修复：src/api/lan-sync-temp.ts 新增 pendingDownloadWaiterCloseExpiresRequest(record)，仅在 pending 请求的 waiters 只剩当前这一路时，连接关闭才过期整个请求；仍有其他存活等待连接时只移除断开的那一路（finish(false)），保留请求等待确认或自动接受；onClose 同时忽略已移除 waiter 的迟到 close 事件",
            "- 测试钩子：新增 lanTempDownloadWaiterClose0736ForTestHook（桌面与移动端均 13 项，覆盖重复等待第一路断开保活并由接受唤醒第二路、最后一路断开过期清理、非 pending/多 waiter 判定、writableEnded 响应 close 不误过期）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.735",
        title: "共享下载确认断连回收孤立会话",
        body: [
            "- 参考 LocalSend web.rs prepare-download 确认/会话生命周期语义（复核参考仓库无新增可迁移提交）：共享下载 prepare-download 在用户确认或自动接受后已经建立 rt.sessions/rt.requests 记录，再异步构造设备信息 payload 并返回 sessionId；若响应连接在这期间断开，发送端拿不到 sessionId，但刚建立的会话仍留在会话表直到 4 小时裁剪或 128 条容量淘汰，形成孤立会话并占用同 IP 新请求清理/会话表容量",
            "- 修复：src/api/lan-sync-temp.ts 新增 dropUnconfirmedDownloadSession(rt, sessionId) 同时删除刚建立的 sessions 与 requests 记录；prepare-download 在确认完成、异步构造 payload 之前以及 payload 返回之后分别检查响应连接存活，断开时回收该孤立会话并直接返回；res 仍可写时照常返回 sessionId 与文件清单",
            "- 测试钩子：新增 lanTempDownloadPrepareAbort0735ForTestHook（桌面与移动端均 5 项：matching_session_removed、matching_request_removed、other_session_kept、other_request_kept、empty_id_safe）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.734",
        title: "共享下载服务端断连防护",
        body: [
            "- 参考 LocalSend v2 共享下载与 Syncthing 文件句柄/断连清理语义（复核参考仓库无新增可迁移提交）：共享下载服务端在发送 200 响应前有异步根边界校验与异步打开文件（含 fstat）；若客户端在这期间断开，res.destroyed 已为 true，但处理器仍继续打开文件、writeHead 并创建读取流，读取流首轮写入因响应已销毁拿不到 drain/close 事件而停滞，文件句柄与读取流泄漏",
            "- 修复：src/api/lan-sync-temp.ts 新增 localSendDownloadResponseAlive(res)（连接存在且未 destroyed、未 writableEnded）；handleLocalSendDownloadFile 在异步打开文件前、打开文件后以及 writeHead 之后检查连接存活，断开时关闭已打开句柄并直接返回，不再写响应头或创建读取流；正常路径行为不变",
            "- 测试钩子：新增 lanTempDownloadServeAbort0734ForTestHook（桌面与移动端均 7 项：alive_response_can_stream、destroyed_response_rejected、writable_ended_response_rejected、both_flags_rejected、null_response_rejected、undefined_response_rejected、plain_response_allowed）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.733",
        title: "共享下载落盘收尾取消防护",
        body: [
            "- 参考 LocalSend v2 共享下载与取消后不得继续写入落盘语义（复核参考仓库无新增可迁移提交）：共享下载客户端下载流结束后 finalize 在关闭 writer、选择同名目标、创建目标父目录、路径校验、改名落盘、回写时间与写历史之间存在多个 await；期间用户取消会由 onAbort 置 settled 并清理 .part，但 finalize 只检查入口 settled，仍会继续创建父目录、尝试改名，甚至在取消后写入下载历史",
            "- 修复：src/api/lan-sync-temp.ts 新增 tempDownloadFinalizeCanProceed(settled, signal) 并在 finalize 每个 await（关闭 writer、pickDestinationAbsAsync、ensureTempDirAsync、两次根边界校验、moveIntoPlaceAsync、applyTempMtimeAsync）之后复查，取消/失败已 settled 或 signal.aborted 时立即停止，不再创建目标父目录、改名落盘或写历史；.part 清理仍由 cancel/fail 路径负责",
            "- 测试钩子：新增 lanTempDownloadFinalizeCancel0733ForTestHook（桌面与移动端均 6 项：active_proceeds、settled_stops、aborted_signal_stops、aborted_and_settled_stops、no_signal_active_proceeds、no_signal_settled_stops）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.732",
        title: "prepare-upload 断连收口与槽位释放",
        body: [
            "- 参考 LocalSend v2 单会话槽与 prepare-upload 响应语义（复核参考仓库无新增可迁移提交）：prepare-upload 等待响应循环在响应连接断开时仅取消 pending；若会话已被自动/人工接受（accepted）但 409/确认响应尚未送达发送端就断连，状态既没有 pending 到期计时器，也没有上传请求会触发收尾，会永久占用 LocalSend v2 单会话槽，后续发送端持续收到 409 Blocked by another session",
            "- 修复：src/api/lan-sync-temp.ts 新增 shouldCancelIncomingOnPrepareDisconnect（所有非终态 pending/accepted/receiving 均需收口，终态保持）；prepare-upload 等待循环检测到 res.destroyed/res.writableEnded 时对当前仍在表中的非终态会话取消并清理暂存（notifySender:false）；磁盘预检完成后、创建会话前复查连接状态，断连时只释放预占不创建幽灵会话、不派发 offer 事件",
            "- 测试钩子：新增 lanTempPrepareDisconnect0732ForTestHook（桌面与移动端均 8 项：pending_disconnect_cancels、accepted_disconnect_cancels、receiving_disconnect_cancels、completed_disconnect_keeps、rejected_disconnect_keeps、cancelled_disconnect_keeps、failed_disconnect_keeps、expired_disconnect_keeps）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.731",
        title: "空文件上传忙重试与退避一致性",
        body: [
            "- 参考 LocalSend v2 上传失败可重试到上限语义（复核参考仓库无新增可迁移提交）：0.6.729 已让非空分片统一使用 planTempChunkRetry，但私有临时协议空文件上传分支仍是独立的三次循环，只处理 422 校验不一致；服务端返回 409 inProgress 或遇到瞬时网络错误/5xx 时直接失败，与同协议非空文件的重试与退避行为不一致",
            "- 修复：src/api/lan-sync-temp.ts 空文件上传分支改为最多 4 次尝试并复用 planTempChunkRetry（传入 size=0、offset=0）：409 inProgress 与网络/5xx 按 700/1400/2100ms 退避重试，422 校验不一致按 attempt/maxAttempts 触发校验重传提示，其他 4xx 立即失败；取消信号在等待期间照常生效",
            "- 测试：复用 lanTempSendBusyRetry0729ForTestHook 的 16 项分片重试决策检查，空文件分支与非空分片共用同一 planTempChunkRetry；桌面与安卓均 87/87 通过",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.730",
        title: "v2 单会话槽并发预占与互斥",
        body: [
            "- 参考 LocalSend v2.rs 单会话槽语义（复核参考仓库无新增可迁移提交）：prepare-upload 先检查是否存在 pending/accepted/receiving 的 v2 会话，随后异步解析接收目录并做磁盘预检，最后才把新会话放入表；两个并发请求可在检查时都看到空闲，预检完成后同时创建会话，破坏同一时间只允许一个 v2 会话的约束",
            "- 修复：src/api/lan-sync-temp.ts 新增 lanTempV2PrepareReservations 同步预占计数与 hasBusyLanTempV2Session/tryReserveLanTempV2PrepareSlot/releaseLanTempV2PrepareSlot；prepare-upload 在异步解析接收目录/磁盘预检前同步预占槽位，预检失败、异常或建会话失败均释放，会话对象入表后由会话状态继续占槽并释放预占，并发请求在任一等待阶段都返回 409 Blocked by another session",
            "- 测试钩子：新增 lanTempV2SlotReserve0730ForTestHook（桌面与移动端均 12 项：no_session_slot_free、v2_pending_busy、v2_accepted_busy、v2_receiving_busy、v2_completed_not_busy、v2_failed_not_busy、private_pending_not_busy、first_reserve_ok、reservation_marks_busy、concurrent_second_reserve_blocked、release_allows_reserve、double_release_floored）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.729",
        title: "分片上传忙重试与重试决策",
        body: [
            "- 参考 LocalSend v2 上传失败可重试到上限语义（复核参考仓库无新增可迁移提交）：接收端对同一文件并发/重叠上传返回 409 inProgress 后，私有协议发送端把 409 且无 expectedOffset 一律当作致命客户端错误并立即失败，客户端超时重试但服务端仍在写入/校验同文件时会中断整次传送",
            "- 修复：src/api/lan-sync-temp.ts 抽出 planTempChunkRetry 统一分片上传重试决策：422 校验不一致未到最后一次按 expectedOffset 回退重传（非法偏移归零）；409 带有效且不同于当前偏移的 expectedOffset 时按对端进度对齐；409 inProgress 按 700/1400/2100ms 递增退避等待后重试，第 4 次尝试才失败；其他 4xx 立即失败，网络错误/5xx 在 4 次尝试内保持原有退避；发送循环改用该决策",
            "- 测试钩子：新增 lanTempSendBusyRetry0729ForTestHook（桌面与移动端均 16 项：busy_first_waits_700、busy_second_waits_1400、busy_third_waits_2100、busy_fourth_fatal、offset_resync_wins_over_busy、offset_conflict_resyncs_expected、offset_equal_is_fatal、offset_out_of_range_fatal、checksum_retry_resyncs_zero、checksum_retry_resyncs_expected、checksum_last_attempt_fatal、checksum_retry_bad_offset_zero、network_error_waits、network_fourth_fatal、server_error_waits、client_error_fatal）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.728",
        title: "接收目录准备与父目录创建取消防护",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 取消后不得继续写入落盘语义（复核参考仓库无新增可迁移提交）：0.6.727 已覆盖首片写前与落盘前复查，但三条上传路径在解析接收目录后仍先回写 savedDir，再经过创建接收目录、同名目标探测、创建嵌套相对路径父目录与补写空分片等异步步骤才复查；期间取消会在终态后改写目录字段、创建目标目录/父目录，移动端代理甚至在取消后补建暂存并写入空分片",
            "- 修复：src/api/lan-sync-temp.ts 新增 commitTempSavedDirIfLive（仅活动会话可提交解析出的接收目录，终态/裁剪/替换返回 false 且不改 savedDir）；桌面私有上传、移动端代理与 LocalSend v2 在接收目录解析后统一经该函数回写，并在创建接收目录、同名目标探测、创建目标父目录与补写空分片/空暂存前后增加取消复查，失效时清理暂存并返回 409，不再创建目标目录或写盘",
            "- 测试钩子：新增 lanTempDestPrepareCancelGuard0728ForTestHook（桌面与移动端均 10 项：live_accepted_commits_dir、live_receiving_commits_dir、commit_does_not_bump_updated、cancelled_commit_rejected、expired_commit_rejected、failed_commit_rejected、completed_commit_rejected、removed_commit_rejected、replaced_commit_rejected、late_resolve_after_cancel_rejected）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.727",
        title: "首片准备与写前取消复查",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 取消后不得继续写入与落盘语义（复核参考仓库无新增可迁移提交）：0.6.726 保护了收尾终态，但首个分片到达后准备暂存目录仍是异步等待：桌面私有上传与移动端代理在 await 后无条件把状态写回 receiving，期间取消会被复活并继续写首片；桌面私有上传在磁盘检查/限速/重建暂存与边界校验后、接收目录解析后仍会继续写入或落盘；LocalSend v2 在暂存准备、根校验/磁盘检查后没有写前复查，且在解析接收目录、同名探测与根边界校验后没有落盘前复查，取消后仍会移入目标目录",
            "- 修复：src/api/lan-sync-temp.ts 新增 beginTempIncomingReceiving（仅活动会话把 accepted 推进为 receiving，终态/裁剪/替换返回 false）与 isLocalSendUploadSessionLive（拆除 discardCancelledUpload 内的会话判定以复用测试）：桌面私有上传在 tempDirReady 后、磁盘检查/限速后、暂存重建与边界校验后、写入分片前及解析接收目录后复查，失效则清理暂存并返回 409；移动端代理在共享目录准备后、限速/共享暂存重建后写前复查并返回 409；LocalSend v2 在 tempDirReady 后、限速/磁盘检查后开始流式写入前与落盘改名之前统一走 discardCancelledUpload，取消后丢弃暂存并返回 409",
            "- 测试钩子：新增 lanTempPreWriteCancelGuard0727ForTestHook（桌面与移动端均 14 项：live_accepted_transitions_receiving、live_receiving_stays_receiving、cancelled_begin_rejected、expired_begin_rejected、failed_begin_rejected、removed_begin_rejected、replaced_begin_rejected、accepted_cancel_during_await_not_revived、localsend_accepted_live、localsend_receiving_live、localsend_completed_idempotent_retry_live、localsend_completed_not_live_for_new_upload、localsend_cancelled_dead、localsend_removed_dead）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.726",
        title: "临时接收收尾与异步接受终态保护",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 终态不可回退与取消后不得继续提交语义（复核参考仓库无新增可迁移提交）：0.6.725 只覆盖了落盘后提交前的存活复查，桌面私有上传提交最后文件后仍异步删除分片/清理暂存，期间取消会被随后覆盖为 completed；失败收尾 failTempState/failTempStateAsync 缺少活动会话判断，取消或裁剪后恢复的迟到失败会把 cancelled 改成 failed；异步接受 acceptLanTempTransferAsync 在解析目录、准备暂存或清理消息暂存期间被拒绝/取消/裁剪后仍会进入 finalize 或消息完成，覆盖为 accepted/completed",
            "- 修复：src/api/lan-sync-temp.ts 新增 isTempIncomingSessionActive 与 completeTempUploadIfAllDone，失败收尾（同步/异步）、逐文件选择收尾与消息完成统一只在活动待确认/接收会话提交，异步接受在每次 await 后复查并按需清理暂存；桌面私有上传最后文件保存后先同步置 completed 再异步清理，分片/分片校验删除 await 后取消则返回 409 并清理暂存，桌面与移动端代理 catch 不再把终态改写成 failed",
            "- 测试钩子：新增 lanTempTerminalFinalizeGuard0726ForTestHook（桌面与移动端均 18 项：pending_registered_is_active、receiving_registered_is_active、cancelled_is_not_active、removed_is_not_active、fail_sync_keeps_cancelled、fail_sync_marks_live_failed、fail_async_keeps_cancelled、fail_async_marks_live_failed、accept_finalize_skips_cancelled、accept_finalize_skips_rejected、accept_finalize_skips_removed、accept_finalize_runs_pending、message_acceptance_skips_cancelled、async_accept_cancel_during_await_keeps_cancelled、commit_helper_completes_live_last_file、commit_helper_blocks_cancelled、commit_helper_waits_remaining_files、completed_commit_ignores_late_cancel）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.725",
        title: "落盘后提交前取消竞态收口",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 取消后不得继续提交语义（复核参考仓库无新增可迁移提交）：0.6.724 补齐了改名落盘前的会话存活复查，但改名 moveIntoPlace 与时间回写 applyTempMtime 本身也是异步 await；若取消/过期/裁剪发生在落盘与时间回写期间，LocalSend v2、桌面私有上传与移动端代理上传恢复后仍会追加 savedFiles/doneFiles、写接收历史并把 cancelled 会话覆盖为 completed",
            "- 修复：src/api/lan-sync-temp.ts 在三条上传路径的 applyTempMtime 之后、追加 savedFiles/doneFiles 与接收历史之前再次复查：LocalSend v2 复用 discardCancelledUpload（失效清理并返回 409），桌面私有上传用 isTempUploadSessionDead（清理暂存并返回 409），移动端代理同样复查并返回 409 Transfer cancelled；被取消会话不再追加已保存文件、不改 doneFiles、不覆盖终态",
            "- 测试钩子：新增 lanTempPostMoveCancelGuard0725ForTestHook（桌面与移动端均 7 项：live_normal_commit_allowed、cancel_during_move_blocks_commit、expire_during_move_blocks_commit、fail_during_move_blocks_commit、prune_during_move_blocks_commit、replace_during_move_blocks_commit、terminal_before_commit_blocks_overwrite）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.724",
        title: "私有临时上传取消竞态防护",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 取消后不得继续写入语义（复核参考仓库无新增可迁移提交）：私有临时协议 /api/lan-sync/temp/upload 与移动端代理 tempUpload 在异步限速、磁盘检查、分片写入、哈希更新或目标目录解析期间若会话被取消/过期/裁剪，恢复后仍会提交 fileWritten/receivedBytes、重建已被移除的暂存目录，甚至把 cancelled 会话覆盖为 completed 或落盘文件",
            "- 修复：src/api/lan-sync-temp.ts 新增 isTempUploadSessionDead（活动会话表身份一致且非终态才存活），桌面私有上传在分片/哈希 await 后提交进度前、解析目标后改名落盘前两次复查；移动端代理 tempUpload 在共享写入/哈希 await 后与共享改名落盘前同样复查，失效则清理暂存并返回 409 Transfer cancelled（不再推进进度或覆盖取消状态）",
            "- 测试钩子：新增 lanTempUploadCancelRace0724ForTestHook（桌面与移动端均 10 项：live_accepted_not_dead、live_receiving_not_dead、cancelled_is_dead、expired_is_dead、failed_is_dead、rejected_is_dead、completed_is_dead、pruned_removed_is_dead、replaced_state_is_dead、after_cancel_status_midflight_dead）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.723",
        title: "移动端代理临时上传一致性",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 接收校验重试与跳过语义（复核参考仓库无新增可迁移提交）：移动端代理临时上传 tempUpload 与桌面私有协议不一致：接收方先跳过文件后仍未拒绝该文件上传，并发分片缺少上传槽互斥，且整文件 SHA-256 首次不匹配就直接失败，而桌面/参考 LocalSend 最多允许 3 次重试并从 0 重传",
            "- 修复：src/api/lan-sync-temp.ts 抽取 tempUploadSkippedError 供桌面私有协议与移动端代理共用（已跳过文件返回 409 带 skipped=true），代理 tempUpload 增加单文件上传槽 claimTempIncomingUploadSlot/finally release；抽取 noteTempUploadChecksumFailure 统一清空该文件暂存进度与哈希并重算 receivedBytes；代理校验失败前两次返回 422 Checksum mismatch（attempt/maxAttempts=3/expectedOffset=0），第三次才失败",
            "- 测试钩子：新增 lanTempAgentUploadConsistency0723ForTestHook（桌面与移动端均 16 项：skipped_file_error_present、skipped_file_error_marked_skipped、skipped_file_error_has_status、skipped_file_error_names_file、normal_file_not_rejected、missing_index_not_rejected_externally、agent_busy_slot_rejects_duplicate、agent_busy_slot_keeps_progress、agent_released_slot_allows_retry、checksum_first_attempt_counted、checksum_first_attempt_clears_written、checksum_first_attempt_clears_hash、checksum_first_attempt_recomputes_received、checksum_second_attempt_counted、checksum_third_attempt_reached_limit、checksum_third_attempt_resets_progress）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.722",
        title: "私有临时协议并发上传互斥",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 并发接收语义（复核参考仓库无新增可迁移提交）：0.6.721 已为 LocalSend v2 上传增加同文件互斥，插件私有临时协议 /api/lan-sync/temp/upload 仍未限制同一文件下标的并发分片请求；两个请求可同时读到相同 currentSize / fileWritten 并重复追加同一分片，导致暂存文件重复写入、接收字节数错乱及校验哈希重复更新",
            "- 修复：src/api/lan-sync-temp.ts 的私有临时上传处理器复用 claimTempIncomingUploadSlot 单文件上传槽，同一文件下标已有分片请求在处理时返回 409（该文件正在上传、inProgress=true），不修改 fileWritten/receivedBytes/hashes；不同文件下标仍可并行；所有成功/校验重试/异常路径都在 finally 幂等释放槽，后续分片可继续上传",
            "- 测试钩子：新增 lanTempPrivateUploadConcurrency0722ForTestHook（桌面与移动端均 7 项：private_first_chunk_slot_acquired、private_duplicate_chunk_rejected、rejected_duplicate_keeps_progress、private_other_file_parallel_allowed、private_release_clears_both、private_next_chunk_reclaims_slot、private_exception_finally_releases）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.721",
        title: "同文件并发上传互斥",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 并发接收语义（复核参考仓库无新增可迁移提交）：LocalSend 参考服务端在文件槽处于 InProgress 时拒绝同一 fileId 的第二个并发上传；插件 v2 upload 此前未限制同一 fileId 的并发请求，两个请求可同时写同一 \`${index}.part\`，导致互相截断/覆盖并可能把接收字节数算错",
            "- 修复：src/api/lan-sync-temp.ts 的 /api/localsend/v2/upload 在尝试次数自增与任何文件写入前占用单文件上传槽 claimTempIncomingUploadSlot；同一 fileId 已有活跃请求时返回 409 File upload already in progress 且不消耗重试次数，不同 fileId 仍可并行，分片上传串行响应后释放槽可正常续传，异常/中断也在最外层 finally 释放",
            "- 测试钩子：新增 lanTempUploadConcurrency0721ForTestHook（桌面与移动端均 11 项：slot_empty_before_first_claim、first_claim_accepted、slot_initialized_lazily、concurrent_same_file_rejected、other_file_parallel_allowed、slots_isolated、release_clears_only_target、reclaim_after_release、release_idempotent、invalid_index_rejected、invalid_release_safe）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.720",
        title: "过期待确认兜底清理一致性",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的取消与会话超时收尾语义（复核参考仓库无新增可迁移提交）：插件兜底清理 pruneTempIncoming 在独立待确认定时器到期前先发现过期待确认会话时，此前直接改写状态而未经过 expireIncomingPendingTransfer，跳过中止上传、释放屏幕常亮、清理暂存目录与派发过期界面事件，可能导致界面停留在旧的待确认状态；终态历史裁剪也未清理暂存目录",
            "- 收尾修复：src/api/lan-sync-temp.ts 的 pruneTempIncoming 对过期待确认会话统一复用 expireIncomingPendingTransfer 完整收尾路径（清除定时器、标记已过期、释放屏幕常亮、中止上传、异步清理暂存目录并派发 expired 事件）；终态历史裁剪补充 scheduleRemoveDirQuiet 清理残留暂存目录，保持待确认/终态清理一致",
            "- 测试钩子：新增 lanTempPruneExpiry0720ForTestHook（桌面与移动端均 9 项：old_pending_marked_expired、old_pending_error_text、old_pending_updated_at_advanced、old_pending_emits_expired_event、old_pending_aborts_uploads、old_pending_releases_awake_hold、fresh_pending_remains_pending、old_terminal_removed_from_history、fresh_terminal_retained）",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.719",
        title: "第三方互传取消通知路由防误取消",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的取消通知与来源匹配语义（复核参考仓库无新增可迁移提交）：第三方互传 v2 取消通知处理 handleLocalSendCancelNotification 在带未知或已过期的 sessionId 未命中时，会落入按来源 IP 清理待确认会话的分支，误取消同一 IP 上新建的待确认接收；无 sessionId 且缺失来源地址时也会取消所有待确认会话",
            "- 取消通知路由修复：src/api/lan-sync-temp.ts 仅在请求未携带 sessionId 且来源 IP 明确时，才按来源 IP 取消对应的第三方互传待确认会话；带 sessionId 的取消仅匹配该会话且核对来源 IP（兼容 IPv4 映射地址）；带未知或过期 sessionId 不再降级误取消其他待确认接收",
            "- 测试钩子：新增 lanTempCancelRouting0719ForTestHook（桌面与移动端均 9 项：stale_sid_keeps_new_pending、empty_sid_same_ip_cancels_pending、empty_sid_other_ip_ignored、empty_sid_missing_remote_ignored、sid_same_ip_cancels_pending、sid_other_ip_ignored、sid_ipv4_mapped_matches、outbound_sid_same_ip_aborts、outbound_sid_other_ip_ignored），覆盖过期 sessionId 不误取消、空 sessionId 仅同 IP 且有来源时生效、带 sessionId 的来源匹配与 IPv4 映射兼容、出站发送会话按匹配来源中止",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.718",
        title: "局域网互传插件入口与代理接收目录异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：局域网互传插件公开入口 lanTempAccept 仍同步调用 acceptLanTempTransfer 初始化接收目录，移动端接收代理 tempOffer/tempUpload 仍同步解析接收目录，文件校验失败与保存失败收尾仍在异步请求内调用同步封装",
            "- 异步插件入口：src/index.ts 的 lanTempAccept 改为 async/await 并改用 acceptLanTempTransferAsync（接收目录与暂存目录经 fs.promises 创建并异步校验根目录边界，文本消息暂存异步清理），同步底层 acceptLanTempTransfer 保留兼容既有调用与测试",
            "- 异步代理接收目录：src/api/lan-sync-temp.ts 新增 resolveAgentReceiveDirAsync（经 resolveLanTempReceiveDirAsync 解析并保持 shared:// 共享路径校验），handleLanAgentTempOp 的 tempOffer 与 tempUpload 改走异步解析；校验和失败与保存失败收尾改用 failTempStateAsync 等待暂存目录异步清理",
            "- 测试钩子：新增 lanSyncTempAgentAsync0718ForTestHook（桌面与移动端均 8 项：agent_shared_dir_normalized、agent_temp_offer_async、agent_offer_stored_pending、agent_offer_reject_cleanup、agent_non_shared_dir_rejected、plugin_temp_accept_returns_promise、plugin_temp_accept_message_completed、plugin_temp_accept_unknown_returns_null），验证代理共享目录规范化、异步 offer 与拒绝、非共享目录拒绝，以及插件接受入口返回 Promise、文本消息完成与未知请求返回 null",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.717",
        title: "局域网互传协议载荷与发现公告异步读取",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：LocalSend 设备信息 localSendDeviceInfo（/v2/info、/v2/register 响应与 v3 register）、共享下载清单 localSendDownloadListPayload、本机注册载荷 localSendOwnRegisterPayload（v2/v3 register 探测）与发现公告 localSendAnnouncementPacket 仍同步调用 getLocalSendIdentity，缓存冷且 HTTPS 服务未启动时会同步生成 RSA-2048 证书阻塞 HTTP 响应、发送流程与广播回调",
            "- 异步协议载荷：src/api/lan-sync-temp.ts 抽出 buildLocalSendDeviceInfo、buildLocalSendDownloadListPayload、buildLocalSendOwnRegisterPayload，新增 localSendDeviceInfoAsync、localSendDownloadListPayloadAsync、localSendOwnRegisterPayloadAsync（经 getLocalSendIdentityAsync 异步读取身份，异常回退 HTTP 设备 ID，无 HTTPS 端口时不调用身份加载器）；同步入口保留兼容",
            "- 异步发现公告：src/api/lan-sync-discovery.ts 抽出 buildLocalSendAnnouncementPayload，新增 localSendAnnouncementPacketAsync，公告回调 sendLocalSendAnnouncementOnce 改为异步并在失败时回退 HTTP 设备 ID 公告，不阻塞广播与发现流程；同步公告构建保留供测试兼容",
            "- 接入调用方：v3 register 处理、共享下载 prepare-download、主路由 /v2/info 与 /v2/register 响应、v2/v3 客户端 register 探测与发现公告发送全部改走异步身份读取",
            "- 测试钩子：新增 lanSyncProtocolIdentityAsync0717ForTestHook（桌面与移动端均 10 项：protocol_payload_async_api_ready、device_info_async_nonblocking、device_info_http_no_identity_load、device_info_async_error_fallback、register_payload_async_nonblocking、register_payload_http_fallback、plugin_protocol_async_snapshot、announcement_async_api_ready、announcement_async_nonblocking、announcement_async_null_identity_fallback），验证延迟加载期间计时器先触发、无 HTTPS 不调用加载器、异常回退 HTTP 设备 ID、插件快照可用",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.716",
        title: "局域网互传证书身份详情异步读取",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：证书身份详情 getLocalSendIdentityDetails、设备发现/配对验证弹窗、证书身份管理弹窗与排障安全页签仍同步调用 getLocalSendIdentity，缓存冷且 HTTPS 服务未启动时会同步生成 RSA-2048 证书阻塞界面；诊断报告与支持包虽为异步函数却仍同步读取身份详情",
            "- 身份详情异步 API：src/api/lan-sync-discovery.ts 抽出 buildLocalSendIdentityDetails，新增 getLocalSendIdentityDetailsAsync（经 getLocalSendIdentityAsync 在 libuv 线程池生成/复用身份，返回公开详情且不包含私钥字段，读取失败或异常返回 null），同步 getLocalSendIdentityDetails 保留兼容",
            "- 诊断与支持包接入：buildLanSyncDiagnosticsReport 与 buildLanSyncSupportBundle 改 await getLocalSendIdentityDetailsAsync，不再在报告/支持包生成时同步生成证书",
            "- 弹窗接入：证书身份管理弹窗的身份渲染与显示私钥改为异步读取并带请求序号防止过期回写；排障窗口安全页签异步加载身份详情，复制按钮复用当前详情；设备发现验证页与独立证书验证弹窗改用 getLocalSendIdentityAsync，等待期间不阻塞界面",
            "- 测试钩子：新增 lanSyncIdentityDetailsAsync0716ForTestHook（桌面与移动端均 5 项：identity_details_async_api_ready、details_async_nonblocking、details_async_config_and_no_private_key、details_async_error_returns_null、plugin_details_async_snapshot），验证异步延迟加载期间计时器先触发、配置字段与私钥隔离、异常回退 null、插件异步详情快照无泄漏",
            "- 范围：全部改动并入现有 src/，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.715",
        title: "局域网互传接收目录信息默认路径异步解析",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：客户端接收目录信息快照 lanTempInfoAsync() 在调用 lanTempInfoForReceiveDir 时仍同步调用 defaultLanTempReceiveDir() 执行 realpathSync，默认下载目录位于网络盘或慢磁盘时打开排障弹窗、刷新收发信息仍会阻塞界面线程",
            "- 默认目录异步解析：src/api/lan-sync-temp.ts 新增 defaultLanTempReceiveDirAsync，与同步 defaultLanTempReceiveDir 保持相同回退顺序（移动端 shared://Download、Electron downloads、os.homedir()/Downloads、工作空间 Downloads），优先 await fs.promises.realpath，缺失时同步回退",
            "- 接收目录信息异步解析：新增 resolveLanTempReceiveDirInfoAsync，目录留空时只解析一次默认目录并同时用于 receiveDir/defaultReceiveDir，配置自定义目录时与默认目录并行解析；resolveLanTempReceiveDirAsync 复用同一默认目录异步实现，保持既有语义",
            "- 接入界面快照：lanTempInfoForReceiveDir 新增可选 defaultReceiveDir 参数（同步调用方未传时仍走原同步逻辑兼容）；lanTempInfoAsync 改用 resolveLanTempReceiveDirInfoAsync 并同时传入 receiveDir 与 defaultReceiveDir，快照内不再同步 realpath；同步 lanTempInfo 保留兼容",
            "- 测试钩子：新增 lanSyncTempInfoAsync0715ForTestHook（桌面 5 项、移动端 5 项：receive_info_async_api_ready、default_dir_async_nonblocking、custom_dir_async_parallel_default、mobile_shared_default_no_fs、plugin_info_async_default_snapshot），验证默认目录异步解析期间计时器先触发、同步 realpath 零调用、留空只解析一次、自定义目录并行解析且字段独立、移动端共享路径不触盘、插件异步快照两项目录一致",
            "- 范围：全部改动并入现有 src/api/lan-sync-temp.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.714",
        title: "局域网互传 HTTPS 证书身份异步生成与重置",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：LocalSend HTTPS/mTLS 旁路首次启用、重置证书身份或首次 TLS 互传时，getLocalSendIdentity / resetLocalSendIdentity 仍同步调用 crypto.generateKeyPairSync(\"rsa\", 2048) 生成 RSA-2048 自签证书，生成密钥期间会阻塞界面线程",
            "- 异步生成证书：src/api/lan-sync-discovery.ts 新增 generateLocalSendIdentityAsync，桌面端优先使用 Node crypto.generateKeyPair 异步回调（libuv 线程池），再复用与同步版完全相同的 DER 自签证书构造逻辑（CN=LocalSend User、1975~4096、无扩展、SHA-256(DER) 大写指纹）；移动端保持“局域网互传 HTTPS 证书生成需要思源桌面端”的明确报错",
            "- 异步读取与并发复用：新增 getLocalSendIdentityAsync，与同步版共用已有身份解析与配置提交逻辑（自定义证书优先、损坏自动回退、配置指纹与异步保存语义不变）；并发调用复用同一个在途 Promise，测试重置或重置身份使旧在途生成失效，不会覆盖新身份",
            "- 接入异步链路：startLocalSendHttpsServer、restartLocalSendHttpsServer 自动身份核验、resetLocalSendIdentity、openLocalSendTlsSocket 与 LocalSend 发送 prepare-upload 的本机 HTTPS 身份读取改为 await 异步版；同步 getLocalSendIdentity 保留兼容",
            "- 测试钩子：新增 lanSyncIdentityAsync0714ForTestHook（桌面 3 项：identity_async_generate_and_validate、identity_async_nonblocking、identity_async_cache_dedupe；移动端 3 项：校验异步生成按平台拒绝且 getLocalSendIdentityAsync 返回 null，桌面专属用例按平台跳过），验证异步生成证书可被 validateCustomLocalSendIdentity 通过、RSA-2048 生成期间 1ms 计时器先触发、并发读取复用同一身份并写入配置",
            "- 范围：全部改动并入现有 src/api/lan-sync-discovery.ts、src/api/lan-sync.ts、src/api/lan-sync-temp.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.713",
        title: "远程内容 SHA-1 校验桌面端优先异步线程池",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：远程内容校验 verifyRemoteContentHash 支持 sha256:/sha1:/qx:，其中 sha1Hex 仍优先使用 Electron 渲染层 globalThis.crypto.subtle（AES-GCM 场景已验证会占用界面线程），大文件 SHA-1 校验会阻塞界面",
            "- SHA-1 异步优先：src/api/lan-sync.ts 的 sha1Hex 桌面端优先调用 Node WebCrypto subtle.digest SHA-1（libuv 线程池），移动端使用浏览器 WebCrypto，最后兜底 Node createHash；输出仍为 40 位小写十六进制，verifyRemoteContentHash 的 sha1:/sha256: 校验与拒绝语义不变",
            "- 测试钩子：新增 lanSyncSha1Async0713ForTestHook（桌面 3 项与移动端 3 项：sha1_async_vector_and_verify、sha1_async_nonblocking、sha1_fallback_ready），验证 hello world 固定向量与匹配/拒绝，以及桌面 24 MiB SHA-1 期间 1ms 计时器先触发",
            "- 范围：全部改动并入现有 src/api/lan-sync.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.712",
        title: "临时收发校验和细化分片更新与取消",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：临时收发校验和虽已异步分片读取并在 4 MiB 分片之间让出事件循环，但每个 4 MiB 分片仍一次性执行哈希 update；移动端纯 JS SHA-256 对 4 MiB 单次更新可能长时间占用 WebView 界面线程，桌面端大块摘要也可能造成卡顿，取消信号只能等整块哈希结束才生效",
            "- 校验和细化分片：src/api/lan-sync-temp.ts 新增 updateTempHashSlicedAsync，将任意大块按 256 KiB 小片依次 update，并在小片之间复用 tempHashYield 让出事件循环、复查 AbortSignal；SHA-256 累计结果与一次性更新完全一致",
            "- 接入全部异步收发路径：临时接收分片累积/网页互传上传/共享暂存/第三方共享下载/发送端内存、共享目录与本地文件哈希，以及 hashLocalFileAsync 均使用细化分片更新；同步回退路径与既有校验和不匹配重试逻辑保持不变",
            "- 测试钩子：新增 lanTempHashSliceAsync0712ForTestHook（桌面与移动端均 3 项：sliced_hash_vectors、sliced_hash_yields_nonblocking、sliced_hash_abort），验证 512 KiB 固定向量、纯 JS 哈希期间 1ms 计时器先触发，以及 1 MiB 纯 JS 哈希可在分片间被 AbortSignal 及时取消",
            "- 范围：全部改动并入现有 src/api/lan-sync-temp.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.711",
        title: "扫描内容哈希与分块哈希校验异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：同步扫描读入 ≤8 MiB 文件后在扫描哈希池回调中同步执行 crypto.createHash('sha256').update(buf).digest('hex')，并发哈希池实际仍在界面线程串行占满 CPU；分块哈希校验 sha256Hex 优先使用 Electron 渲染层 globalThis.crypto.subtle（AES-GCM 场景已验证会占用界面线程）",
            "- 扫描内容哈希异步化：src/api/lan-sync.ts 的 nativeSyncFs.scan 不再直接同步 createHash，统一调用异步 sha256Hex，并按原语义写入扫描结果与哈希缓存；哈希失败仍回退 size+mtime",
            "- sha256Hex 异步优先级：桌面端优先 Node WebCrypto subtle.digest（libuv 线程池，不占用渲染线程），移动端使用浏览器 WebCrypto subtle，最后兜底 Node createHash；返回值仍为 sha256:<hex>，内容寻址与分块哈希格式不变",
            "- 测试钩子：新增 lanSyncScanHashAsync0711ForTestHook（桌面 3 项：sha256_async_vector、sha256_async_nonblocking、scan_content_hash_async_integration；移动端 2 项 + 移动端 fs 跳过项），验证固定向量、24 MiB 摘要期间 1ms 计时器先触发，以及真实临时目录 3 MiB 扫描哈希与 Node 参考值一致",
            "- 范围：全部改动并入现有 src/api/lan-sync.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.710",
        title: "文件夹加密密钥派生与 AES-GCM 异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的非阻塞界面行为（复核参考仓库无新增可迁移提交）：接收端加密镜像的 PBKDF2 密钥派生仍用 crypto.pbkdf2Sync（100000 次迭代），AES-256-GCM 分块/索引加解密虽有 async 签名但仍走 Node 同步 createCipheriv / createDecipheriv，大文件、多块或大索引加解密时占用界面线程",
            "- 密钥派生异步化：src/api/lan-sync-crypto.ts 的 deriveLanFolderEncKey 在桌面端优先调用 crypto.pbkdf2 异步回调（libuv 线程池），移动端/无 Node 回调环境使用 WebCrypto deriveBits，极旧环境保留 pbkdf2Sync 同步回退；三种路径派生出的 32 字节密钥完全一致，密码为空仍报错",
            "- AES-GCM 异步优先：encryptLanFolderBytes / decryptLanFolderBytes 通过 subtle() 优先使用桌面端 Node WebCrypto（libuv 线程池异步；实测 Electron 渲染进程自带 WebCrypto 的 AES-GCM 仍会占用界面线程）与移动端浏览器 WebCrypto subtle 异步加解密，缺失时回退 Node createCipheriv / createDecipheriv；密文布局保持 iv || ciphertext || tag、12 字节随机 nonce、16 字节标签与 AAD 绑定，旧版 Node 加密的密文与索引可无缝解密，篡改/AAD 错误照旧拒绝",
            "- 测试钩子：新增 lanSyncCryptoAsync0710ForTestHook（桌面 6 项：crypto_async_api_ready、pbkdf2_async_vector_parity、pbkdf2_async_nonblocking、aes_cross_version_node_cipher_compat、aes_async_roundtrip_and_tamper、aes_async_nonblocking；移动端 4 项：就绪、PBKDF2 固定向量、旧密文互通、AES 往返与篡改/AAD 拒绝）：验证事件循环计时器在 PBKDF2 与 16 MiB 块加密期间先触发，异步结果与同步向量/旧密文完全一致",
            "- 范围：全部改动并入现有 src/api/lan-sync-crypto.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、文件夹加密镜像、临时收发与共享下载全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.709",
        title: "Wi‑Fi 探测异步化与设置页异步刷新",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步非阻塞行为（本期复核本地与远端参考仓库无新增可迁移提交）：同步条件评估与设置页「记录当前 Wi‑Fi」仍调用 probeLanWifiInfo 的 execFileSync（netsh / airport / iwgetid，超时 2.5 秒），无线命令慢或不可用时阻塞界面",
            "- 插件异步快照：src/api/lan-sync-runtime.ts 新增 probeLanWifiInfoAsync / probeLanWifiSsidAsync，使用 child_process.execFile 异步执行探测，保留 10 秒缓存、并发在途 Promise 合并、失败返回空结果与 SSID 采集回调；同步 probeLanWifiInfo / probeLanWifiSsid 保留兼容既有调用；Wi‑Fi 白名单或仅 Wi‑Fi 且网络类型未知时的条件评估改为 await 异步探测",
            "- 设置页异步刷新：src/index.ts 的 refreshLanKnownWifiList 改为异步，先显示「正在读取当前 Wi‑Fi…」并禁用按钮为「正在读取…」，用刷新序号丢弃过期结果，完成后恢复按钮并合并已知 Wi‑Fi 列表与保存配置；点击「记录当前 Wi‑Fi」与设置页初始化都不再同步阻塞",
            "- 测试钩子：新增 lanSyncWifiAsync0709ForTestHook（桌面 6 项：wifi_async_api_ready、win32_probe_nonblocking、cache_hit_and_fresh、inflight_coalesced、error_returns_empty、wifi_ui_async_refresh_ready；移动端跳过真实探测并返回 2 项就绪检查，skipped=true）：注入延迟 execFile 验证事件循环计时器先触发、缓存命中与 fresh 绕过、并发只探测一次、失败回退空结果",
            "- 范围：全部改动并入现有 src/api/lan-sync-runtime.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与连接排障全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.708",
        title: "连接排障弹窗接收目录异步解析",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的排障与异步目录解析行为（本期复核本地与远端参考仓库无新增可迁移提交）：打开或重新检查连接排障弹窗时，lanTempInfo() 仍同步调用 resolveLanTempReceiveDir 执行 realpath，默认接收目录位于网络盘或慢磁盘时会阻塞弹窗打开与刷新",
            "- 插件异步快照：src/index.ts 的 lanTempInfo 拆出 lanTempInfoForReceiveDir 并新增 lanTempInfoAsync，通过 resolveLanTempReceiveDirAsync 异步解析接收目录，失败时回退配置原值；同步 lanTempInfo 保留兼容既有调用",
            "- 排障报告与弹窗：src/components/lan-network-troubleshoot-dialog.ts 新增 buildLanTroubleshootReportAsync，优先等待插件 lanTempInfoAsync 后构建完整报告；openLanTroubleshootDialog 先用轻量占位信息（接收目录「正在解析…」）打开弹窗，再异步刷新检查项与命令，刷新按钮和接口保存后的回调也走异步报告并核对弹窗仍活动，未运行服务时也在临时接收检查中展示接收目录",
            "- 测试钩子：新增 lanTroubleshootAsync0708ForTestHook（桌面 4 项，移动端无 Node fs 跳过真实目录解析仅核对接口就绪）：troubleshoot_async_api_ready、info_async_resolves_receive_dir、report_async_uses_resolved_dir、dialog_pending_then_async_resolved；临时目录 junction 验证 lanTempInfoAsync 返回 realpath、异步报告使用解析结果、排障弹窗打开先显示「正在解析…」再更新为 realpath 目标",
            "- 范围：全部改动并入现有 src/components/lan-network-troubleshoot-dialog.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.707",
        title: "更改接收目录弹窗默认目录异步解析",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的行为与既有异步目录解析审计（本期复核本地与远端参考仓库无新增可迁移提交）：待确认请求打开「更改接收目录」弹窗时仍同步调用 resolveLanTempReceiveDir 执行 realpath，默认接收目录位于网络盘或慢磁盘时会阻塞弹窗打开",
            "- 异步默认目录：src/components/lan-sync-temp-dialog.ts 的 openLanTempDestinationDialog 在没有 savedDir/destDir 时先显示「正在解析默认目录…」，通过 resolveLanTempReceiveDirAsync 异步解析真实路径，再更新当前生效目录与输入框占位；已有 savedDir/destDir 时直接展示，不进入解析中状态",
            "- 过期与关闭保护：异步结果返回时核对弹窗是否仍为当前活动弹窗且未关闭，用户取消或重新打开弹窗后旧结果不会回写；解析失败时回退显示「默认接收目录」",
            "- 测试钩子：新增 lanTempDestDialogFallback0707ForTest 与 lanTempDestDialogFallback0707ForTestHook（桌面 4 项，移动端无 Node fs 跳过真实目录解析仅核对接口就绪）：dest_dialog_fallback_api_ready、dest_dialog_shows_pending_default、dest_dialog_async_resolves_default、dest_dialog_saved_dir_no_pending；离屏弹窗以临时目录 junction 验证先显示解析中、完成后展示 realpath 目标并更新占位，已有 savedDir 时直接展示不经过解析中",
            "- 范围：全部改动并入现有 src/components/lan-sync-temp-dialog.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.706",
        title: "收发面板接收目录异步解析",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的行为与既有异步目录解析审计（本期复核本地与远端参考仓库无新增可迁移提交）：局域网收发面板每次渲染接收区仍同步调用 resolveLanTempReceiveDir 执行 realpath，接收目录位于网络盘或慢磁盘时会卡住面板打开与刷新",
            "- 异步解析与缓存：src/dock/lan-transfer-dock.ts 的 renderReceiveControls 改为先用「实际接收目录：正在解析…」占位，再通过 resolveLanTempReceiveDirAsync 异步解析真实路径并更新显示；同一配置值命中缓存时不重复解析，解析结果返回时核对 disposed 与配置值，过期结果不覆盖新配置",
            "- 刷新与保存目录：点击工具栏刷新或保存接收目录时清空缓存并重新异步解析；保存目录后的提示改为等待异步解析结果再显示路径，失败时回退为「接收目录已保存」，不再在界面线程同步执行 realpath",
            "- 测试钩子：新增 lanTransferReceiveDirUi0706ForTest 与 lanTransferReceiveDirUi0706ForTestHook（桌面 4 项，移动端无 Node fs 跳过真实目录解析仅核对接口就绪）：receive_dir_async_api_ready、receive_dir_shows_pending_without_blocking、receive_dir_async_resolves_real_path、receive_dir_change_re_resolves；离屏 Dock 以临时目录 junction 验证打开面板先显示解析中、完成后展示 realpath 目标，修改配置并刷新后重新异步解析并更新",
            "- 范围：全部改动并入现有 src/dock/lan-transfer-dock.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.705",
        title: "收发扫描取消按钮与暂停恢复",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 行为（本期复核本地与远端参考仓库无新增可迁移提交，LocalSend 3b563427 在导入文件时展示进度并允许取消，0.6.704 已补扫描进度回调与 AbortSignal，本轮把取消能力接到面板界面）：扫描大目录期间界面只能等待无法中止，取消后周期扫描也会立刻重新开始",
            "- 面板取消按钮：src/dock/lan-transfer-dock.ts 的局域网收发面板扫描进行中显示「取消扫描」按钮；点击后通过 AbortController.abort 触发 AbortError，中止当前扫描并保留上次完整结果，不写入未完整扫描结果；显示「已取消扫描，点击工具栏刷新可重新扫描」并暂停 2500ms 周期扫描",
            "- 恢复与销毁：点击工具栏刷新、添加/移除来源或发送完成后重新允许扫描；面板销毁时标记 disposed、中止进行中的扫描并清理监听，避免异步结果回写已销毁面板",
            "- 测试钩子：新增 lanTransferScanCancel0705ForTest 与 lanTransferScanCancel0705ForTestHook（桌面 4 项、移动端跳过真实文件扫描仅核对接口就绪）：scan_cancel_ui_api_ready、scan_cancel_button_aborts_and_pauses、scan_cancel_pauses_periodic_scan、scan_cancel_refresh_resumes；离屏 Dock 加载含 4500 个文件的临时来源目录，验证取消按钮中止扫描、超过一个周期仍不自动重启、工具栏刷新恢复扫描",
            "- 范围：全部改动并入现有 src/api/lan-transfer-watch.ts、src/dock/lan-transfer-dock.ts、src/styles/lan-sync-extra.scss 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.704",
        title: "收发来源扫描进度回调与取消",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 行为（本期复核本地与远端参考仓库无新增可迁移提交，LocalSend 3b563427 在导入文件时展示进度，本轮为插件自身收发来源扫描补齐可观测性与取消）：批量发送前周期扫描发送来源，大目录只能在扫描结束后看到结果，界面无法得知进度也无法中止",
            "- 进度与取消：src/api/lan-transfer-watch.ts 的 scanLanTransferFilesAsync 新增 LanTransferScanProgress 进度回调（sourcesDone/sourcesTotal/entries/files）与 AbortSignal 取消信号；每次让出事件循环、每个来源完成或失败都会上报进度，回调异常不影响扫描；取消在目录读取/文件 stat/让出后生效并抛出 name=AbortError 的取消错误，不被来源错误吞掉；错误来源仍记录错误并继续后续来源",
            "- 侧栏面板：src/dock/lan-transfer-dock.ts 的局域网收发面板在扫描大目录时显示「正在扫描发送来源 x/y：已检查 N 项，发现 M 个文件」，发送进度优先显示、扫描结束自动收起，不改变既有发送/接收流程与按钮",
            "- 测试钩子：新增 lanTransferWatchProgress0704ForTest 与 lanTransferWatchProgress0704ForTestHook（桌面与移动端均 6 项）：transfer_progress_api_ready、transfer_progress_sequence、transfer_progress_listener_error_ignored、transfer_progress_pre_abort、transfer_progress_abort_mid_scan、transfer_progress_errors_keep_scanning",
            "- 范围：全部改动并入现有 src/api/lan-transfer-watch.ts、src/dock/lan-transfer-dock.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.703",
        title: "运行指标版本读取异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：运行指标采集 collectLanPrometheusMetrics 已是 async 函数，但插件实例未带版本时仍同步 fs.readFileSync 读取工作空间 plugin.json，磁盘或云盘变慢时会阻塞指标导出与界面交互",
            "- 版本读取异步化：src/api/lan-sync-metrics.ts 新增 readLanMetricsPluginVersionAsync，优先 await fs.promises.readFile 读取插件清单并按字符串 trim 返回版本；缺失 promises 时同步回退，工作空间为空、native:false、清单缺失/非法 JSON、异步读取失败或字段类型异常均静默返回空串；collectLanPrometheusMetrics 改用该 helper，并支持注入 workspace/fs/pathMod/native 便于测试",
            "- 测试钩子：新增 lanSyncMetricsAsync0703ForTest 与 lanSyncMetricsAsync0703ForTestHook（桌面与移动端均 7 项，无跳过）：metrics_version_async_api_ready、metrics_version_uses_promises_read、metrics_version_sync_fallback、metrics_version_invalid_and_missing、metrics_version_empty_and_native_guards、metrics_version_edge_shapes、metrics_collect_smoke",
            "- 范围：全部改动并入现有 src/api/lan-sync-metrics.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.702",
        title: "导入配置基线重置检查异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：导入配置备份后 resetLanSyncBaselinesForImportedTasks 已是 async 函数，但逐个任务检查本端同步目录与文件夹标记仍调用同步 fs.statSync，任务多且目录位于云盘/网络盘时会连续阻塞渲染进程",
            "- 检查异步化：src/api/lan-sync.ts 的 resetLanSyncBaselinesForImportedTasks 改为 await lanSyncStatAsync（优先 fs.promises.stat，缺失 promises 时同步回退），支持可选 opts 注入 native/fs/pathMod 便于测试；本端目录存在性、是否文件夹与文件夹标记目录检查全部异步，任务去重、缺失/无效原因、仅重置异常任务基线、共享存储路径跳过与不创建标记等语义保持不变",
            "- 测试钩子：新增 lanSyncImportResetAsync0702ForTest 与 lanSyncImportResetAsync0702ForTestHook（桌面 6 项、移动端 1 项且 skipped:true）：import_reset_async_api_ready、import_reset_async_yields_and_classifies、import_reset_async_sync_fallback、import_reset_async_errors_and_guards、import_reset_async_shared_and_default_fs、import_reset_async_noop_inputs；注入延迟 fs.promises.stat 验证异步让出且不调用同步 stat、缺失目录/缺失标记/非法标记/空目录/非目录分类与基线清理、缺失 promises 同步回退、异常 stat 不阻断、重复任务去重、native:false 与空输入守卫、共享路径零探测",
            "- 范围：全部改动并入现有 src/api/lan-sync.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.701",
        title: "局域网收发面板扫描异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：侧栏「局域网收发」面板添加文件来源时同步 fs.statSync 探测路径，周期扫描 scanLanTransferFiles 经 walkSourceDir/scanOneSource 同步 readdirSync/statSync 递归遍历最多 5000 个文件，文件夹或网络盘内容多时会长时间阻塞渲染线程导致侧栏卡顿",
            "- 来源添加异步化：src/api/lan-transfer-watch.ts 新增 statTransferPathAsync（优先 fs.promises.stat，缺失 promises 时同步回退），addLanTransferSource 改为 await 异步探测文件/目录存在性并支持可选 opts.fs 注入；文件夹来源下添加子文件不再同步 statSync 判断目录，错误文案与去重语义保持「路径不存在」与返回已有来源",
            "- 面板扫描异步化：新增 scanLanTransferFilesAsync(state, opts?)（优先 fs.promises.readdir/stat，缺失 promises 时同步回退，每 200 个目录项主动让出一次事件循环并支持注入 yieldEvery/yieldFn/maxFiles 便于测试）；提取 applyLanTransferScan 统一同步/异步扫描的 revisions、sent、changed 状态机与去重排序语义，保留同步 scanLanTransferFiles 兼容；src/dock/lan-transfer-dock.ts 的 scanAndRender 改用 await scanLanTransferFilesAsync，保留 scanning 防重入与 disposed 返回保护",
            "- 测试钩子：新增 lanTransferScanAsync0701ForTest 与 lanTransferScanAsync0701ForTestHook（桌面 5 项、移动端 1 项且 skipped:true）：transfer_scan_async_api_ready、add_source_async_yields_and_dedupes、scan_async_walk_yields_and_limits、scan_async_revisions_and_errors、scan_async_sync_fallback_and_guards；注入延迟 fs.promises 验证添加来源与目录遍历异步让出且不触碰同步 API、临时上传分片跳过、maxFiles 上限返回来源错误、修改/已发/缺失来源状态机与同步扫描一致、缺失 promises 同步回退与异常 fs 守卫",
            "- 范围：全部改动并入现有 src/api/lan-transfer-watch.ts、src/dock/lan-transfer-dock.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.700",
        title: "详细日志启动回填与清空异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：后台守护进程启动时同步 seedDetailLogFromFile 读取最多 16MB 的 lan-detail.log 会阻塞启动；清空详细日志 clearDetailLog 仍用同步 writeFileSync，且与已启动/进行中的异步 flushFile 存在竞态——已拼接待写批次可能在清空后追加回来，把刚清的日志写回",
            "- 启动回填异步化：src/utils/lan-detail-log.ts 新增 seedDetailLogFromFileAsync(workspaceDir, opts?)（优先 fs.promises.access/readFile，缺失 promises 时同步回退，保留同步 seedDetailLogFromFile 兼容），支持 mergeLive 在回填等待期间保留新进入内存环的日志并排在旧文件日志之后；src/daemon/main.ts 启动改为登记 detailLogSeed 不阻塞服务启动，/lan-sync/log GET 与 /lan-sync/log/clear POST 先 await detailLogSeed，避免回填与查询/清空竞态",
            "- 清空异步化与竞态保护：src/utils/lan-detail-log.ts 新增 clearDetailLogAsync(opts?)（优先 fs.promises.writeFile/truncate，缺失 promises 同步回退，失败静默），清空内存环与队列后等待在途 flush 结束再异步截断文件；新增 fileGeneration 代际号与 clearDepth 暂停定时落盘，旧代际 flush 在追加前后检查并终止，清空期间新日志暂存队列，截断完成后再调度落盘；保留同步 clearDetailLog 兼容并同样做旧批次二次截断；src/api/lan-sync-runtime.ts 的 clearLanDetailLog 改为 await clearDetailLogAsync",
            "- 测试钩子：新增 lanDetailLogAsync0700ForTest 与 lanDetailLogAsync0700ForTestHook（桌面 6 项、移动端 1 项且 skipped:true）：detail_log_async_api_ready、seed_async_yields_and_merges、seed_async_merge_live_entries、seed_async_sync_fallback_and_missing、clear_async_waits_flush_and_truncates、clear_async_sync_fallback_and_errors；注入延迟 fs.promises 验证异步让出、单次读取与坏行跳过、回填期间新日志合并保留、缺失 promises 同步回退、缺失/读取异常返回 0、清空等待在途 append 后截断且旧批次不回写、异步失败静默不抛错",
            "- 范围：全部改动并入现有 src/utils/lan-detail-log.ts、src/daemon/main.ts、src/api/lan-sync-runtime.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.699",
        title: "临时接收目标切换与并发保护异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.692 已为临时接收目录解析提供异步入口，但待确认请求的单次目标目录切换仍走同步 setLanTempPendingDestination——恢复默认目录时调用同步 resolveLanTempReceiveDir（内部 realpathSync），在网络盘/慢磁盘或下载目录失效时点击保存或恢复默认会阻塞界面；同时目录解析期间若请求被接受/拒绝或目录被其他操作更新，异步完成后存在覆盖新设置的风险",
            "- 目标目录切换异步化：src/api/lan-sync-temp.ts 新增 setLanTempPendingDestinationAsync(plugin, id, rawDir, deps?)（导出并复用 validateLanTempDestinationInput 校验与 applyLanTempPendingDestinationState 收尾），恢复默认目录时调用 resolveLanTempReceiveDirAsync(fs.promises.realpath 优先，缺失 promises 时同步回退，移动端 shared:// 路径直接返回)，自定义目录仍即时落内存不触碰磁盘；待确认状态新增 destRevision 版本号，异步解析完成后复核请求仍存在、仍为 pending 且版本号未变化，过期结果返回“接收请求已更新，本次目录修改未应用”而不覆盖新设置；同步 setLanTempPendingDestination 保留并同样递增版本号，兼容既有调用与测试",
            "- 弹窗异步保存：src/components/lan-sync-temp-dialog.ts 的目标目录弹窗保存/恢复默认/回车改用 await setLanTempPendingDestinationAsync，保存期间禁用保存与恢复按钮避免重复提交，捕获异常并在原错误区展示；成功关闭弹窗、通知刷新并提示新的生效目录",
            "- 测试钩子：新增 lanTempDestAsync0699ForTest 与 lanTempDestAsync0699ForTestHook（桌面 5 项、移动端 1 项且 skipped:true）：dest_async_api_ready、dest_async_reset_yields_and_clears、dest_async_custom_save_is_sync、dest_async_stale_result_guard、dest_async_sync_fallback_and_guards；注入延迟 fs.promises.realpath 验证恢复默认异步让出、清空单次 destDir、更新 savedDir/stagingDir 与版本号，自定义目录不触碰 fs，解析期间同步修改后过期异步结果被拦截，缺失 promises 时同步回退，缺失/已完成请求、非法目录与移动端 shared:// 路径边界均保持原语义",
            "- 范围：全部改动并入现有 src/api/lan-sync-temp.ts、src/components/lan-sync-temp-dialog.ts 与 src/index.ts，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.698",
        title: "后台同步日志异步写入与尾部裁剪",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.697 已异步化临时文本落盘与终态目录清理，但后台守护进程日志热路径仍逐行同步阻塞——`src/daemon/main.ts` 的 `log()` 每写一行都执行 `fs.existsSync/statSync/appendFileSync`，日志超过 2MB 时调用同步 `trimLogFileTailConstantMemory`（内部 `openSync/readSync/writeSync/renameSync` 分块裁剪），高频同步日志与慢盘会阻塞守护进程事件循环",
            "- 日志尾部裁剪异步化：`src/api/lan-sync-events.ts` 新增 `canUseAsyncFs` 与 `trimLogFileTailConstantMemoryAsync`，优先使用 `fs.promises.stat/open/rename/unlink` 和 FileHandle 分块读写（`read`/`write` 循环处理短读短写），保持与同步版一致的完整行保留、单条超长行保留尾部、临时文件原子替换和 `finally` 清理语义，失败时原文件不变；缺少 `fs.promises` 时同步回退到原 `trimLogFileTailConstantMemory`",
            "- 守护进程日志异步队列：同一模块新增 `createLanDaemonLogWriter`（`log`/`flush`/`pending`），以串行 Promise 队列保序写入并跟踪已写入字节数，超过阈值时异步尾部裁剪，裁剪失败时清空回退、写入/读取异常静默不影响主流程；`src/daemon/main.ts` 改用 writer，`shutdown` 的 `server.close` 回调与 3 秒兜底、重复实例退出均通过 `flushDaemonLogAndExit` 等待已排队日志落盘后再退出",
            "- 测试钩子：新增 `lanDaemonLogAsync0698ForTest` 与 `lanDaemonLogAsync0698ForTestHook`（桌面 5 项、移动端 1 项且 `skipped:true`）：`daemon_log_async_api_ready`、`log_tail_trim_async_matches_sync`、`log_tail_trim_async_edges_cleanup`、`daemon_log_writer_serializes_rotates_flushes`、`daemon_log_writer_sync_fallback_silences_errors`；注入延迟 `fs.promises` 验证异步裁剪结果与同步版逐项一致且事件循环让出、rename 失败保留原文件并清理临时文件、写入队列串行保序/阈值裁剪/flush 清空 pending、缺失 promises 同步回退与异常静默",
            "- 范围：全部改动并入现有 `src/api/lan-sync-events.ts`、`src/daemon/main.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.697",
        title: "临时文本落盘与终态清理异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.696 已异步化同步实时监听与事件审计，但临时收发仍有同步阻塞热点——`lanTempSendText` 桌面端发送快捷文本时用 `fs.mkdirSync/writeFileSync` 写暂存文件并在 `finally` 用 `fs.rmSync` 清理；临时接收终态（超时、失败、拒绝、取消、消息接受、自动清理、重置及移动端 agent 完成/取消）仍直接调用 `removeDirQuiet` 同步 `rmSync` 删除暂存目录，暂存大文件残留或慢盘时会阻塞渲染进程与网络回调",
            "- 快捷文本落盘异步化：`src/api/lan-sync-temp.ts` 新增 `writeLanTempTextFileAsync`（优先 `fs.promises.mkdir/writeFile`，缺失 promises 回退同步）与 `removeDirQuietPathAsync`（共享存储路径沿用 `sharedRemove`，桌面端优先 `fs.promises.rm`，缺失回退 `rmSync`，清理失败静默）；`lanTempSendText` 改用二者，移动端无 Node fs 的虚拟文件发送分支保持不变",
            "- 终态清理后台队列：新增 `scheduleRemoveDirQuiet` / `tempDirCleanupTasks` / `flushLanTempDirCleanupAsync`，`expireIncomingPendingTransfer`、`failTempState`、`acceptLanTempTransfer`、`rejectLanTempTransfer`、`cancelLanTempTransfer`、`cancelActiveLanTempTransfers`、`resetLanTempState` 与发送方取消通知等同步生命周期入口改为登记后台异步清理；HTTP 取消、agent 完成/取消等异步路径直接 `await removeDirQuietPathAsync`，避免同步 `rmSync`",
            "- 新增 `lanTempIoAsync0697ForTest` / `lanTempIoAsync0697ForTestHook` 自检（桌面 4 项、移动端 1 项且 `skipped:true`）：`temp_io_async_api_ready`、`temp_text_file_async_yields_and_cleans`、`temp_text_file_sync_fallback_and_errors`、`temp_cleanup_schedule_tracks_and_finishes`；注入延迟 promises 验证文本写入/目录清理让出事件循环与真实文件读写删除、同步回退与错误分支、后台清理队列跟踪/异常静默/收尾清空",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.696",
        title: "实时监听元数据判定与事件审计异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.695 已异步化同步权限/属主/扩展属性应用，但局域网同步本机实时监听仍有同步磁盘探测——`attachLocalWatcher` 每次挂载/重连用 `fs.statSync(root)` 探测根目录，`fs.watch` 的 change 回调每次用 `fs.statSync(full)` 判断云盘占位元数据噪声；事件审计 `appendLanSyncAudit` 在每次 `recordLanSyncEvent`（含本机 `fs.watch` 事件）中同步执行 `mkdirSync/statSync/renameSync/appendFileSync`，审计目录位于同步盘或慢盘时会阻塞渲染进程事件循环",
            "- 审计写入异步队列：`src/api/lan-sync-events.ts` 新增串行 Promise 队列 `auditQueue`、`resolveAuditWriteDeps`、`writeLanSyncAuditLineAsync`（优先 `fs.promises.mkdir/stat/rename/appendFile`，保留 16MB 轮转 `.1`、rename 失败继续 append 与失败静默，缺失 promises 回退同步，支持测试注入 `{fs, pathMod, maxBytes}`）、`enqueueLanSyncAudit`（入队时快照目标路径与 JSONL 行保证顺序）与 `flushLanSyncAudit`；`recordLanSyncEvent` 改用 `enqueueLanSyncAudit`，`configureLanSyncAudit` / `getLanSyncAuditFilePath` 语义不变",
            "- 实时监听异步判定：`src/api/lan-sync-runtime.ts` 保留同步 `isMetadataOnlyLocalWatchEvent` 作为回退，新增 `isMetadataOnlyLocalWatchEventAsync`（优先 `fs.promises.stat`，缺失回退同步 helper，保持仅 change + filename + 基线才判定、异常返回 false）与 `isLiveWatchRootDirectoryAsync`（优先 `fs.promises.stat(root).isDirectory()`，缺失回退 `statSync`）；`LiveWatch` 新增 `localEventChain` / `localAttachPending`，`attachLocalWatcher` 异步化并在 await 后校验监听实例身份防止旧监听复活，失败仍走 `scheduleWatchRestart`，`finally` 清理 pending；`schedule` 拆为同步快速守卫 + `applyWatchEvent` + 异步串行 `localEventChain`，仅在需要 stat 时异步让出，await 前后均复核 map 身份、`runningTasks` 与 `suppressUntil`；实时监听启动保活判据纳入 `localAttachPending`",
            "- 新增 `lanSyncAuditAsync0696ForTest` 与 `lanSyncWatchAsync0696ForTest`，由 `lanSyncWatchAuditAsync0696ForTestHook` 合并（桌面 8 项、移动端 2 项且 `skipped:true`）：`audit_async_api_ready`、`audit_async_write_rotates_and_yields`、`audit_async_error_branches_and_sync_fallback`、`audit_queue_roundtrip_and_disable`、`live_watch_async_api_ready`、`live_watch_metadata_async_filter`、`live_watch_metadata_sync_fallback`、`live_watch_root_directory_async_and_fallback`；覆盖审计队列轮转/让出/错误分支/同步回退/真实文件开关往返与实时监听延迟 promises、rename/空文件名/无基线不 stat、stat 异常与同步回退、根目录异步检查",
            "- 全部改动并入现有 `src/api/lan-sync-events.ts`、`src/api/lan-sync-runtime.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.695",
        title: "同步权限属主与扩展属性异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的同步元数据与异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.694 已把临时发送选路与配置备份目录 IO 异步化，但局域网同步扫描与写盘后的 POSIX 权限位（`chmodSync`）、属主/属组（`lstatSync/chownSync`、首次读取 `/etc/passwd`/`/etc/group` 的 `readFileSync`）以及扩展属性（`getfattr/setfattr/xattr` 每条均 `spawnSync`，单条超时 8 秒）仍在桌面端渲染进程事件循环同步执行；`/api/lan-sync/list` 异步遍历、`/api/lan-sync/stat`、`/api/lan-sync/read`/`write`/`write-bin`、协作文本落盘与 `nativeSyncFs.writeFile/stat/commitPart` 在慢盘或属性较多时会阻塞同步 HTTP 服务与界面",
            "- 权限位/属主异步接口：`src/api/lan-sync.ts` 新增 `lanSyncApplyPermissionsAsync`（优先 `fs.promises.chmod`，缺失回退 `chmodSync`，不支持平台/忽略权限/非法值保持 no-op）、`lanSyncOwnershipDbAsync`（优先 `fs.promises.readFile`，缺失回退同步并共享 60 秒缓存与在途合并）、`lanSyncResolveOwnershipIdsAsync`、`lanSyncOwnershipFromStatAsync`、`lanSyncApplyParentOwnershipAsync`、`lanSyncMkdirWithOwnershipAsync`（逐级异步建目录并沿用父目录属主，已有目录不改属主）、`lanSyncApplyOwnershipAsync` 与 `lanSyncApplyFileOwnershipAsync`（SyncOwnership 优先于 CopyOwnershipFromParent，best-effort）；原同步函数全部保留兼容",
            "- 扩展属性异步接口：新增 `LanSyncXattrAsyncBackend`、`createLanSyncXattrBackendAsync`（异步 `spawn` 执行 getfattr/setfattr/xattr，保留 8 秒超时与 8 MiB stdout 上限，Linux/macOS 参数映射与同步后端一致）、`lanSyncXattrsFromPathAsync`、`lanSyncApplyXattrsAsync` 与 `lanSyncApplyFileXattrsAsync`（按 XattrFilter 先清理旧属性再仅 set 变化项，相同值跳过、被过滤属性不动，单条失败不阻断内容落盘）",
            "- 同步写盘与扫描调用点接入：异步目录遍历 `walkFilesAsync`、`/api/lan-sync/stat`、`/api/lan-sync/read-bin`、`/api/lan-sync/write`（分片与整文件）、`/api/lan-sync/write-bin`、协作文本落盘 `collab/push`、`ensureParentDirsAsync`、`nativeSyncFs.writeFile/stat/commitPart` 全部改为 await 异步权限/属主/扩展属性 helper；Windows 与移动端保持原有 no-op 行为，界面文案不出现第三方品牌",
            "- 新增 `lanSyncMetadataAsync0695ForTest` / `lanSyncMetadataAsync0695ForTestHook` 自检（桌面 7 项、移动端 1 项）：`metadata_async_api_ready`、`permissions_async_yields_and_fallbacks`、`ownership_async_resolve_and_yield`、`parent_ownership_and_mkdir_async`、`xattr_backend_async_commands_and_yield`、`xattr_apply_read_async_and_filter`、`metadata_async_real_dir_and_noops`；注入 25ms 延迟 promises、同步 API 抛错与模拟 xattr spawner，验证事件循环让出、同步回退、属主逐级复制、扩展属性命令映射/过滤/增删改与真实 fs 异步建目录集成，移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留",
        ].join("\n"),
    },
    {
        version: "0.6.694",
        title: "临时发送选路与配置备份异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.693 已把网页模板快照与接收目录显示异步化，但临时发送窗口的已选路径元信息（`describePickedPath` 每次 `statSync`）与图片缩略图（`getPathThumbUrl` 首次 `statSync/readFileSync` 读取整图，上限 8 MiB）仍同步执行，`renderPaths`、`renderSendThumbs` 与 800ms 定时刷新会在慢盘/大图时阻塞界面；配置备份目录写入（`writeLanSyncBackupFileToDir`）与读取最新备份（`readLatestLanSyncBackupFromDir`）也仍全同步，导出配置/支持包与导入弹窗读取会阻塞界面",
            "- 临时发送选路元信息/缩略图异步接口：`src/api/lan-sync-temp.ts` 新增 `describeLanTempPickedPathAsync` 与 `readLanTempPickedThumbAsync`，优先 `fs.promises.stat/readFile`，缺失时同步回退；保留尾斜杠判目录、移动端跳过、缺失路径语义、8 MiB 上限、非普通文件/非图片拒绝与可注入 `fs/native/mime/maxBytes`；同步 `describePickedPath` 等旧逻辑保留兼容",
            "- 临时发送窗口异步缓存与占位刷新：`src/components/lan-sync-temp-dialog.ts` 为已选路径元信息增加 `pickedPathInfoCache` 与在途去重，未完成时显示「正在读取…」/「正在读取文件信息…」并在完成后重绘；图片缩略图改为异步读取后创建/缓存 Blob URL，在途去重、关闭窗口不再写 DOM，保留 24 张与 8 MiB 限制、发送进度缩略条异步刷新与旧 URL 回收，移除已选路径无同步 IO",
            "- 配置备份目录读写异步化：`src/api/lan-sync-diagnostics.ts` 新增 `writeLanSyncBackupFileToDirAsync` 与 `readLatestLanSyncBackupFromDirAsync`，优先 `fs.promises.mkdir/writeFile/rename/stat/chmod/unlink/readdir/readFile`，缺失时同步回退；保留文件名安全校验、临时文件替换、Windows 只读目标覆盖回退、按时间戳取最新备份、缺失/非目录/空目录等错误语义；原同步函数保留兼容",
            "- 插件包装与界面异步调用：`src/index.ts` 新增 `lanSyncSaveBackupFileAsync` / `lanSyncReadLatestConfigBackupAsync` 并保留旧同步方法，新增 `lanTempSeedPickUi0694ForTest` / `lanTempCleanupPickUi0694ForTest` 夹具；`src/components/lan-sync-dialog.ts` 的导出配置、加密导出、诊断支持包与导入弹窗「读取备份目录最新」改为 await 异步方法并保留旧同步回退，导出按钮增加禁用/恢复状态",
            "- 新增 `lanTempPickAsync0694ForTest` / `lanTempPickAsync0694ForTestHook`（桌面 5 项、移动端 1 项）与 `lanSyncBackupAsync0694ForTest` / `lanSyncBackupAsync0694ForTestHook`（桌面 6 项、移动端 1 项）自检：注入 20ms 延迟 `promises` 且同步 API 抛错验证事件循环让出、同步回退、大小/跳过/错误分支、临时文件替换与只读回退、插件包装方法异步往返；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/api/lan-sync-diagnostics.ts`、`src/components/lan-sync-temp-dialog.ts`、`src/components/lan-sync-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.693",
        title: "网页模板快照缓存与界面异步刷新",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.692 已把临时接收落盘与共享边界解析异步化，但临时传送窗口仍每 800ms 定时调用 `syncWebShareControls`，每次通过 `getLanTempWebSharePagesSnapshot` 同步 `statSync/readFileSync` 读取最多 3 个自定义模板（单页上限 2 MiB）；`dirInfoEl`、下载区与待确认接收行也每次同步调用 `resolveLanTempReceiveDir` 执行 `realpathSync`，慢盘/云盘接收目录与较大模板会反复阻塞 UI 事件循环",
            "- 模板快照与目录创建异步接口：`src/api/lan-sync-temp.ts` 新增 `getLanTempWebSharePagesSnapshotAsync`（复用 `loadLocalSendCustomWebPagesAsync`，优先 `fs.promises.stat/readFile`，缺失回退同步读取）与 `ensureLanTempWebSharePagesDirAsync`（优先 `fs.promises.mkdir`，缺失回退 `mkdirSync`，支持注入 `fs/dir/native`）；同步 `getLanTempWebSharePagesSnapshot`、`ensureLanTempWebSharePagesDir` 保留兼容",
            "- 临时传送窗口异步缓存刷新：`src/components/lan-sync-temp-dialog.ts` 将模板渲染与加载拆分，模板快照 5 秒 TTL 缓存并合并在途请求、按请求序号丢弃过期结果、窗口关闭后不再写 DOM；自定义网页目录按钮改用异步创建并强制刷新快照。接收目录显示改为异步缓存（打开窗口、保存接收目录、打开接收目录时刷新），800ms 定时刷新、下载区、待确认接收行与历史兜底均只读缓存，不再同步 `realpathSync`",
            "- 诊断报告与支持包异步读取：`src/api/lan-sync-diagnostics.ts` 的报告与支持包改为 `await getLanTempWebSharePagesSnapshotAsync`，插件清单版本改由 `fs.promises.readFile` 异步读取（缺失回退同步），避免导出诊断/支持包时同步读取模板与 `plugin.json`",
            "- 新增 `lanTempWebTemplateAsync0693ForTest` / `lanTempWebTemplateAsync0693ForTestHook`（桌面 5 项、移动端 1 项）自检：`web_template_async_api_ready`、`snapshot_async_yields_custom_pages`（注入 20ms 延迟 `promises.stat/readFile` 且同步 API 抛错，验证快照内容与事件循环让出）、`snapshot_async_fallback_and_errors`（仅同步 fs 回退、非普通文件/超限错误与移动端空快照）、`ensure_dir_async_yields_and_creates`（25ms 延迟 `promises.mkdir` 让出并创建嵌套目录）、`ensure_dir_sync_fallback_and_safe_empty`（同步回退、失败与移动端返回空串）；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/api/lan-sync-diagnostics.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.692",
        title: "临时接收目录与共享边界异步解析",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.691 已把插件更新包与网页互传模板异步化，但临时收发热路径仍残留同步路径守卫：`resolveLanTempReceiveDir` 在每次 offer/接受/上传完成/清理/共享下载时同步 `realpathSync` 解析接收目录；旧版分片上传与 Localsend v2 上传仍每个分片同步调用 `lanTempAssertNativePathWithinRoot`（逐级 `lstatSync/realpathSync`）；共享下载开始后仍同步构建允许根并逐文件同步可读性校验，慢盘/云盘接收目录下会阻塞请求、上传与 UI 事件循环",
            "- 接收目录异步解析：新增 `resolveLanTempActualPathWithFsAsync`、`resolveLanTempReceiveActualPathAsync` 与 `resolveLanTempReceiveDirAsync`（支持注入 `fs/pathMod/mobile/workspace/electron/os` 便于跨端验证）；保留相对路径按工作空间解析、`/data` 转换、移动端 `shared://` 直返、默认下载目录解析与失败回退原路径等语义；优先 `fs.promises.realpath`，缺失时回退 `realpathSync.native`/`realpathSync`；同步 `resolveLanTempReceiveDir` 保留兼容",
            "- 共享下载与临时接收热路径异步化：新增 `lanTempBuildShareAllowedRootsAsync`（`fs.promises.realpath` 解析共享允许根），`startLanTempDownloadShare` 改用异步允许根并逐文件/预览 `await lanTempAssertShareFileReadableAsync`；`lanTempCheckIncomingDiskSpace`、`acceptLanTempTransferAsync`、`cleanupStaleLanTempArtifacts`、临时接收 offer 处理、旧版分片上传/完成落盘、Localsend v2 offer/上传/完成落盘与 `lanTempLocalSendDownloadFile` 均改用 `await resolveLanTempReceiveDirAsync`，并把残留的同步 `lanTempAssertNativePathWithinRoot` 调用替换为 `await lanTempAssertNativePathWithinRootAsync`；同步接受/同步路径守卫/设置页调用保持兼容",
            "- 新增 `lanTempPathGuardsAsync0692ForTest` / `lanTempPathGuardsAsync0692ForTestHook`（桌面 4 项、移动端 1 项）自检：覆盖异步 API 形态、注入 12ms 延迟 `promises.realpath/stat` 且同步 API 抛错验证事件循环让出、共享允许根与文件可读边界（根外文件仍返回 `LAN_TEMP_SYMLINK_TRAVERSAL`）、缺失路径/`shared://` 原样返回、默认下载目录异步解析与同步回退分支；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.691",
        title: "插件更新包构建与网页互传模板加载异步化",
        body: [
            "- 参考 Syncthing / Syncthing Android / LocalSend 的异步 IO 行为（本次复核 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 本地 581a252fd / 远端 41437745c、LocalSend 本地 c9c3e3fc0 / 远端 0ec50e582，上游无新增可迁移提交，本轮为插件自身审计）：0.6.690 已把共享根监听、接收空间预检异步化，但局域网 HTTP 热路径仍有两处同步大 IO：`GET /api/lan-sync/plugin-package` 调用同步 `getPluginPackage` → `buildZipFromDir`，递归 `readdirSync/statSync/readFileSync` 并 `zlib.deflateRawSync` 打包整个插件目录（含约 25MB `index.js`），在“一键局域网更新”下载插件包时阻塞服务线程/渲染主线程；网页互传 `handleLocalSendWebRequest` 每次请求（含关闭网页互传时的 403 页面）同步调用 `loadLocalSendCustomWebPages` 用 `fs.statSync/readFileSync` 读取 `upload.html`/`download.html`/`error-403.html` 自定义模板，慢盘或云盘下阻塞请求处理",
            "- 插件更新包构建异步化：新增 `lanSyncReadFileAsync`（优先 `fs.promises.readFile`，缺失回退同步）；新增 `zipDeflateRawAsync`（优先异步 `zlib.deflateRaw`，缺失回退 `deflateRawSync`）、`buildZipFromDirAsync`（递归异步遍历、兼容 Dirent/字符串项、跳过点文件与符号链接、异步 stat/readFile/deflate，保持原 ZIP 本地头/中央目录/EOCD 与 `plugin.json` 排序语义，返回 `{buf,version,count}`）、`getPluginPackageAsync`（沿用 20 秒缓存并用 `pluginPackagePromise` 合并同目录并发构建，完成后写入缓存）；`/api/lan-sync/plugin-package` 端点改用 `await getPluginPackageAsync(plugin)`，保留同步 `buildZipFromDir`/`getPluginPackage` 兼容",
            "- 网页互传自定义模板异步加载：保留同步 `loadLocalSendCustomWebPages` 供网页互传页面快照/诊断使用；新增 `loadLocalSendCustomWebPagesAsync`，按 `LOCAL_SEND_WEB_CUSTOM_PAGE_FILES` 顺序用 `fs.promises.stat/readFile`（缺失回退同步）读取模板，保持 `desktop/dir/files/loaded/missing/errors` 快照、ENOENT 缺失、非普通文件与超过 2 MiB 上限等错误语义；`handleLocalSendWebRequest` 改为 `async`，关闭网页互传时的 403 自定义页与启用时的自定义模板均 `await` 异步加载，调用方 `handleLocalSendRequest` 同步 `await`",
            "- 新增 `lanSyncPluginPackageAsync0691ForTest` / `lanSyncPluginPackageAsync0691ForTestHook`（桌面 3 项、移动端 1 项）与 `lanTempWebPagesAsync0691ForTest` / `lanTempWebPagesAsync0691ForTestHook`（桌面 3 项、移动端 1 项）自检：覆盖异步 API 形态、注入慢速 promises fs 且同步 API 抛错验证事件循环让出、ZIP 条目顺序/内容/CRC/大小解析校验、并发构建合并与缓存命中、同步回退、模板缺失/非普通文件/超上限错误快照与移动端跳过分支；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync.ts`、`src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.690",
        title: "共享根监听与接收空间预检异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的文件监听与临时接收磁盘空间预检行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.689 已把目录健康、文件夹标记、完成脚本、未知目录自动接收与共享下载可读性/打开异步化，但共享根监听 `watchServerRoots` 在初始化/重试时仍用 `fs.statSync(root.abs)` 判断目录，`isMetadataOnlyRootWatchEvent` 在每个 change 事件上同步 `statSync` 过滤云盘占位元数据抖动；临时接收在建立待确认会话前、分片/整文件上传及共享下载前仍用 `existsSync` 向父级探测目录并用 `statfsSync` 读取磁盘容量，打开已接收/所选文件前用 `existsSync` 检查路径存在性，慢速云盘或网络盘下会阻塞服务与界面主线程",
            "- 共享根监听异步化：新增 `isMetadataOnlyRootWatchEventAsync`（优先 `lanSyncStatAsync` / `fs.promises.stat`，缺失时回退同步 `statSync`，保留 change 且 mtime 不晚于基线才视为元数据噪声、rename/删除/stat 失败仍按真实改动处理的语义）；`watchServerRoots` 内 `attachRoot` 改为 `async`，目录检查改用 `await lanSyncStatAsync(fs, root.abs)` 并在 await 后复核监听代际，重试定时器改用 `void attachRoot(root)`；change 事件通过异步元数据过滤后再复核代际/暂停/抑制并交给现有 watchaggregator 聚合，rename 等事件保持同步入队",
            "- 临时接收空间预检与文件存在性检查异步化：新增 `lanTempPathExistsAsync`（优先 `fs.promises.stat`，缺失回退 `existsSync`）、`lanTempDiskSpaceBytesAsync`（优先 `promises.stat/promises.statfs` 向上探测最近已存在祖先并读取容量，共享目录/移动端/缺少 statfs 时返回 null 跳过预检，`fs.promises` 不可用时回退同步路径）、`lanTempReceiveDiskSpaceCheckAsync`；`lanTempCheckIncomingDiskSpace` 改为 `async`，私有临时传送请求、LocalSend v2 prepare/upload、分片/整文件上传剩余空间校验与共享下载预检全部 `await` 异步版本，保留 507 响应、配置余量与共享目录跳过语义；`openLanTempReceiveFolderResult` 改用 `await lanTempPathExistsAsync`，保留缺失提示与 Electron `openPath`/`showItemInFolder` 分支",
            "- 新增 `lanSyncWatchAsync0690ForTest` / `lanSyncWatchAsync0690ForTestHook`（桌面 3 项、移动端 1 项）与 `lanTempReceiveAsync0690ForTest` / `lanTempReceiveAsync0690ForTestHook`（桌面 6 项、移动端 1 项）自检：覆盖异步 API 形态、注入慢速 promises fs 验证事件循环让出且不调用同步 API、元数据事件过滤（旧 mtime 过滤/新 mtime 保留/rename 与缺失文件保留）、同步回退、多级未创建目录向上探测、缺乏 statfs 跳过、空间不足判定、共享路径跳过、文件存在性异步检查与打开缺失文件提示；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync.ts`、`src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.689",
        title: "同步目录健康与共享下载异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的目录健康检查、文件夹标记、完成脚本与共享下载可读性校验/打开行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.688 已把局域网同步路径守卫、读写与冲突准备异步化，但同步目录健康检查 `checkLanFolderHealth`、文件夹标记 `ensureLanFolderMarker`、完成脚本扫描 `runLanSyncCompleteScripts` 仍使用同步 `fs.statSync/mkdirSync/writeFileSync/readdirSync`，传入未知目录时 `resolveIncomingUnknownFolder` 同步 `mkdirSync` 并阻塞请求处理；临时收发共享下载 `handleLocalSendDownloadFile` 在返回响应前同步 `realpathSync/statSync/openSync/fstatSync` 校验共享源文件并打开下载句柄，慢速云盘或网络盘下会阻塞同步服务与界面主线程",
            "- 新增同步目录异步辅助：`lanSyncStatAsync`、`lanSyncMkdirAsync`、`lanSyncWriteFileAsync`、`lanSyncReaddirAsync`（优先 `fs.promises`，缺失回退同步）、`lanSyncCreateFolderMarkerAsync`（异步建目录并写入插件标记文件）、`lanSyncListCompleteScriptsAsync`（异步扫描 `.sh` 完成脚本并排序校验）；`resolveIncomingUnknownFolderAsync` 替代同步目录创建并保留忽略/待确认/自动接受与根目录登记语义；同步服务端 `findRoot` 改为 `async` 并在全部路由 `await`，`checkLanFolderHealth`、`ensureLanFolderMarker` 的根/标记检查与标记创建、`runLanSyncCompleteScripts` 的脚本目录扫描全部切换为异步辅助",
            "- 新增共享下载异步校验与句柄打开：`lanTempAssertShareFileReadableAsync`（优先 `fs.promises.realpath/stat`，缺失回退同步，保留多允许根、单文件根与目录根符号链接/越界 `LAN_TEMP_SYMLINK_TRAVERSAL` 语义）、`lanTempOpenSharedDownloadFileAsync` / `lanTempCloseSharedDownloadOpenAsync`（优先 `fs.promises.open` 与句柄 `stat/fstat`，缺失回退 `openSync/fstatSync`，失败关闭句柄并保留 ENOENT 等错误）；`handleLocalSendDownloadFile` 改为 `async` 并用异步校验、异步打开及 `createReadStream({autoClose:true})` 流式发送，保留 403/404/500 分支与限速流式逻辑",
            "- 新增 `lanSyncDirectoryAsync0689ForTest` / `lanSyncDirectoryAsync0689ForTestHook`（桌面 4 项、移动端 1 项）与 `lanTempShareReadableAsync0689ForTest` / `lanTempShareReadableAsync0689ForTestHook`（桌面 5 项、移动端 1 项）自检：覆盖异步目录辅助 API、根缺失/根为文件/带标记目录健康状态、注入慢速 fs 让出事件循环且不调用同步 API、同步回退、共享源文件越界与符号链接拒绝、共享下载异步打开并真实读回内容、缺失文件 ENOENT 与同步回退；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync.ts`、`src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.688",
        title: "同步路径守卫与冲突准备异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的异步路径边界校验、文件↔目录冲突改名与只读目录恢复行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.687 已把局域网同步写入、fsync、替换与分片提交改为 `fs.promises` 异步，但同步路径守卫与冲突副本准备仍大量同步——`lanSyncGuardNativeReadPath`/`lanSyncGuardNativePathParents`/`lanSyncAssertNativePathWithinRoot`/`lanSyncPrepareNativeWritePath` 内部使用 `lstatSync`/`existsSync`/`realpathSync`/`renameSync`，`lanSyncBeginWritableParent` 同步 `statSync/chmodSync`；`nativeSyncFs`、同步服务端 `/blocks`、`/stat`、`/read-bin`、`/read`、`/write-bin`、`/write`、`/upload-status`、`/delete`、`/rename`、`/collab/pull`、`/collab/push`、拉取侧归档与扫描哈希任务都直接调用这些同步守卫，云盘或网络盘下会阻塞同步服务与界面主线程",
            "- 新增异步路径守卫与冲突准备 helper：`lanSyncLstatAsync`、`lanSyncPathExistsAsync`（优先 `fs.promises.access`）、`lanSyncCallRealpathAsync`、`lanSyncNativeSymlinkParentAsync`、`lanSyncAssertNativePathWithinRootAsync`（最近已存在祖先逐级异步 `realpath`，保留 `LAN_SYMLINK_TRAVERSAL` 边界语义）、`lanSyncGuardNativePathParentsAsync`、`lanSyncGuardNativeReadPathAsync`、`lanSyncGuardNativeFollowFinalPathAsync`、`lanSyncPrepareNativeWritePathAsync`（逐级异步 `lstat`，父级同名普通文件或目标目录冲突时通过异步 `lanSyncRenameReplace` 另存「名称（冲突副本 时间）」）、`lanSyncBeginWritableParentAsync`（异步 `stat/chmod` 放宽只读父目录，恢复函数异步 `chmod`）、`nextNativeConflictCopyPathAsync`；`fs.promises` 缺失时保留同步回退，原同步 helper 保留供兼容与既有自检使用",
            "- 同步热点全面迁移为 `await` 异步守卫：`nativeSyncFs` 的 `read/write/stat/remove/rename/readRange/partSize/appendPart/appendZeroPart/commitPart/dropPart`；`lanSyncOpenReadHandleAsync`、`lanSyncOpenWriteNoFollowAsync`、`lanSyncAppendChunkPartAsync`、`lanSyncExtendChunkPartAsync`、`lanSyncWriteNewTempAsync`、`lanSyncWriteFileNoFollowAsync`、`lanSyncRenameReplace`、`fsyncNativeFileAsync`；服务端 `/blocks`、`/stat`、`/read-bin`、`/read`、`/write-bin`、`/write` 分片与整文件分支、`/upload-status`、`/delete`、`/rename`、`/collab/pull`、`/collab/push`；扫描哈希任务、版本归档复制与版本恢复路径。只读父目录恢复统一 `await restoreWritable()`，`nativeSyncFs.dropPart` 改用 `fs.promises.unlink`；根边界复核、符号链接/junction 拒绝、路径非法/不存在/非普通文件错误码、冲突副本命名、只读目录恢复、权限/属主/xattrs、断点续传、稀疏零块与 fsync 语义全部保留",
            "- 新增 `lanSyncPathGuardAsync0688ForTest` / `lanSyncPathGuardAsync0688ForTestHook` 自检（桌面 7 项、移动端 1 项）：`path_guard_async_api_ready`、`read_guard_async_missing_and_symlink`（异步读取守卫缺失 ENOENT、越界 `LAN_INVALID_REL_PATH` 与符号链接 `LAN_SYMLINK_TRAVERSAL`）、`parent_guard_async_and_root_escape`（父级链接拒绝、根外真实路径拒绝、最终项跟随白名单）、`prepare_write_async_file_dir_conflict`（父级同名文件与目标同名目录另存冲突副本并保留内容）、`async_guard_does_not_call_sync_fs`（注入调用同步 fs API 即抛错的包装 fs 验证不回退同步调用）、`async_write_yields_event_loop`（注入 15ms 延迟 open 时事件循环仍让出）、`native_fs_async_read_write_rename`（真实桥接文件读写/改名/stat 与冲突替换）；移动端仅校验 API 形态并标记 `skipped:true`",
            "- 全部改动并入现有 `src/api/lan-sync.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.687",
        title: "同步写入与分片提交落盘异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的异步文件落盘、原子替换与根目录边界保护（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.676~0.6.686 已让临时收发、共享下载与同步读取扫描异步化，但局域网同步服务端写入仍大量同步——`/api/lan-sync/write` 整文件分支用 `lanSyncWriteNewTempSync`/`lanSyncWriteFileNoFollowSync`（`openSync/writeSync/fsyncSync/closeSync`）、`utimesSync`、`lanSyncRenameReplaceSync` 与 `lstatSync`，分片分支用同步 `lstatSync`/`fsyncNativeFileSync`/`utimesSync`；`/api/lan-sync/write-bin`、`/upload-status`、`collab/push` 与 `nativeSyncFs.appendPart/appendZeroPart/commitPart` 也同步检查分片、提交改名、回写 mtime 与清理旧断点；大文件或云盘/网络盘下会阻塞同步服务与界面主线程",
            "- 新增异步写入 helper：`lanSyncInspectChunkPartAsync`（`fs.promises.lstat`，缺失 ENOENT/ENOTDIR 返回 exists=false，符号链接/非普通文件保持 `LAN_SYMLINK_TRAVERSAL`/`LAN_NOT_REGULAR_FILE`）、`lanSyncWriteNewTempAsync`（`fs.promises.open(\"wx\")` 独占创建 + `FileHandle.write` 循环写满 + 可选 `sync`）、`lanSyncWriteFileNoFollowAsync`（Unix `O_NOFOLLOW`、其他平台异步 lstat 复核后打开/截断写入，拒绝最终项符号链接）、`fsyncNativeFileAsync`（异步打开、复核边界后 `FileHandle.sync`）、`lanSyncClearReadonlyBitAsync`；现有同步 helper 保留供兼容与既有自检使用",
            "- 局域网同步服务写入路径迁移：`/api/lan-sync/write` 整文件原子写改为 `await lanSyncWriteNewTempAsync` + `await lanSyncRenameReplace` + `await fs.promises.utimes/lstat`，Windows 占用回退改为异步 unlink/lstat/清只读/`await lanSyncWriteFileNoFollowAsync`；分片分支改用 `await lanSyncInspectChunkPartAsync`、`await fsyncNativeFileAsync`、`await lanSyncRenameReplace`、异步 utimes/lstat。`/api/lan-sync/write-bin`、`/api/lan-sync/upload-status` 与 `/api/lan-sync/collab/push` 的合并文本落盘同样改用异步分片检查/临时写入/替换/清理；`nativeSyncFs.partSize/appendPart/appendZeroPart/commitPart` 改用异步分片检查、`fsyncNativeFileAsync`、`await lanSyncRenameReplace`、异步 readdir/utimes/lstat 与 `await lanSyncUnlinkForce` 清理历史断点。`lanSyncAppendChunkPartAsync`/`lanSyncExtendChunkPartAsync` 也改用异步分片检查与异步 lstat。路径守卫、边界复核与权限/属主/扩展属性应用保持既有语义（后者为快速元数据操作）；既有分片断点、稀疏全零块、fsync 开关、权限/属主/xattrs、符号链接与根边界语义全部保留",
            "- 新增 `lanSyncWriteAsync0687ForTest` / `lanSyncWriteAsync0687ForTestHook` 自检（桌面 7 项、移动端 1 项）：覆盖异步 helper API 形态与分片检查语义、独占临时文件异步写入与重复创建拒绝、无跟随覆盖写截断与符号链接拒绝、注入慢速 `open` 时事件循环仍让出、异步 fsync 与符号链接目标拒绝、只读文件异步强制删除、`nativeSyncFs.appendPart/commitPart` 分片追加并异步提交落盘及 mtime 回写与无残留断点",
            "- 全部改动并入现有 `src/api/lan-sync.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有局域网同步、临时收发、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.686",
        title: "临时接收接受流程异步化与暂存边界前置拦截",
        body: [
            "- 参考 Syncthing / LocalSend 的异步接收初始化、根目录边界保护与逐文件确认语义（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.681~0.6.685 已让临时接收写入、收尾、目标解析、共享下载与过期残留清理异步化，但用户点击接受、键盘确认、消息链接确认、自动接收（私有 temp/offer、LocalSend v2 prepare-upload、移动端 agent tempOffer）仍调用同步 `acceptLanTempTransfer`——本地接收目录分支同步执行 `tempDirReady`（`mkdirSync` 建接收与暂存目录，同步 `lstatSync/realpathSync` 逐级校验根目录边界），失败收尾也同步 `removeDirQuiet`；慢速云盘/网络盘下接受请求仍会阻塞主线程，且 0.6.683 的 `tempDirReadyAsync` 仍在调用同步边界校验",
            "- 新增导出异步接受入口 `acceptLanTempTransferAsync(plugin, id, selection?)`：文本消息不落盘直接走 `completeLanTempMessageAcceptance` 记入历史并完成；共享存储继续走桥接在首个分片到达时建目录；本地目录 `await tempDirReadyAsync(state)`；失败改用 `await failTempStateAsync` 异步清理暂存目录并置 failed；逐文件跳过/重命名/去重/总大小统计/零保留完成语义与同步版共用 `finalizeLanTempTransferAcceptance`；原同步 `acceptLanTempTransfer` 保留并复用同一组收尾 helper，兼容既有调用方与 `lanTempAccept` 方法",
            "- 新增可注入 fs 的 `tempDirReadyWithFsAsync(fs, pathMod, state)`：目录创建改用 `ensureTempDirAsync`，根目录与暂存目录边界校验改用 `lanTempAssertNativePathWithinRootAsync`（`fs.promises.lstat/realpath` 异步逐级核对，缺失自动回退同步实现），并在创建暂存目录前先校验暂存路径，预置的符号链接/junction 或越界路径在 mkdir 前即被 `LAN_TEMP_SYMLINK_TRAVERSAL` 拦截；`tempDirReadyAsync` 委托该实现，上传路由同样受益",
            "- 异步调用方全面迁移到 `await acceptLanTempTransferAsync`：`src/api/lan-sync-temp.ts` 的 `/api/lan-sync/temp/offer` 自动接收、LocalSend v2 prepare-upload 自动接收与移动端 agent `tempOffer` 自动接收；`src/components/lan-sync-temp-dialog.ts` 的接受按钮、文本消息确认/消息内链接确认、键盘快捷键接受回调，以及 `src/dock/lan-transfer-dock.ts` 侧栏接受按钮，失败时均提示接收目录创建失败原因并刷新列表",
            "- 新增 `seedLanTempPendingTransferForTest` 的 `destDir` 选项（同时初始化 `savedDir`/`stagingDir`）与 `lanTempAcceptAsync0686ForTest` / `lanTempAcceptAsync0686ForTestHook` 自检（桌面 5 项、移动端 1 项）：覆盖异步接受 API 形态、可注入慢速 fs 的目录初始化不阻塞事件循环并创建目录、端到端异步接受应用 keep/rename 与 skipped 跳过、预置暂存目录 junction 越界被边界校验拦截、文本消息 `messagePreview` 不落盘直接完成且 UTF-8 字节统计正确",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts`、`src/dock/lan-transfer-dock.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有同步/异步接收、发送、共享下载与同步自检全部保留，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.685",
        title: "过期临时产物清理异步化与同步回退",
        body: [
            "- 参考 Syncthing / LocalSend 的过期临时文件清理与异步 IO 行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.681~0.6.684 已让临时接收写入、收尾、目标解析与共享下载落盘异步化，但 `cleanupStaleLanTempArtifacts` 本地接收目录分支虽声明为 async，仍在同步执行 `existsSync` / `readdirSync` / `statSync` / `rmSync` 扫描与删除 `.syfe-temp-*` 暂存目录和 `.syfe-ldl-*.part` 半成品；接收目录位于慢速云盘/网络盘或崩溃遗留大量临时目录时，启动清理或手动清理仍会阻塞事件循环",
            "- 新增异步清理辅助 `lanTempReaddirAsync`、`lanTempStatAsync`、`lanTempRemoveRecursiveAsync`：优先 `fs.promises.readdir({withFileTypes:true})` / `fs.promises.stat` / `fs.promises.rm({recursive:true,force:true})`，`fs.promises` 缺失时自动回退 `readdirSync` / `statSync` / `rmSync`；删除失败不再吞掉而是向调用方抛出，便于按条目记入清理错误列表",
            "- `cleanupStaleLanTempArtifacts` 本地分支改为异步：目录存在性检查改用异步 stat（缺失静默返回空结果）、目录项读取改用异步 readdir、逐个候选用异步 stat 读取 mtime、过期候选改用异步递归删除，过期阈值（默认 24 小时，支持 `maxAgeMs`/`receiveDir` 覆盖）、只清理 `.syfe-temp-*` 目录与 `.syfe-ldl-*.part` 文件、跳过进行中会话暂存目录、共享存储桥接分支与结果统计（removed/scanned/errors）保持原有语义",
            "- 新增 `lanTempStaleCleanupAsync0685ForTest` / `lanTempStaleCleanupAsync0685ForTestHook` 自检（桌面 5 项、移动端 1 项）：覆盖 API 形态、异步 readdir/stat/rm 不阻塞事件循环与实际效果、同步回退、过期产物清理端到端（旧暂存目录与旧半成品删除，新产物、普通文件与活跃会话暂存目录保留）、缺失接收目录静默无错误",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；既有目标解析、落盘、发送、接收、共享下载与同步自检全部保留",
        ].join("\n"),
    },
    {
        version: "0.6.684",
        title: "临时接收目标解析与共享下载时间回写异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的异步接收落盘、冲突改名与元数据回写行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.681~0.6.683 已让接收流式写入、收尾清理与时间回写异步化，但落盘目标解析仍在同步执行——`resolveParentRelAbs` / `uniqueDestinationAbs` / `pickDestinationAbs` 逐个 `lstatSync` 探测父级同名文件与同名递增候选，`lanTempAssertNativePathWithinRoot` 逐级 `lstatSync` / `realpathSync` 校验根目录边界，共享下载收尾也仍调用同步 `applyTempMtimeAbs`；接收目录位于慢速云盘/网络盘或存在大量同名冲突时仍会阻塞主线程",
            "- 新增异步路径辅助 `lanTempCallRealpathAsync`、`lanTempLstatAsync`、`lanTempLstatExistsAsync` 与 `lanTempAssertNativePathWithinRootAsync`：优先 `fs.promises.realpath/lstat`，与同步版保持同等边界语义（词法越界、逐级父链接/junction 真实路径核对、失效父链接拦截、最终符号链接按 allowFinalSymlink 处理、最近已存在祖先真实路径核对），`fs.promises` 缺失时自动回退同步实现，越界仍返回 `LAN_TEMP_SYMLINK_TRAVERSAL`",
            "- 新增 `resolveParentRelAbsAsync`、`uniqueDestinationAbsAsync`、`pickDestinationAbsAsync`：逻辑与既有同步函数一致——父级目录段被同名普通文件占用时改写为 `名称 (1)` 并复用已有目录、最终同名文件递增 `名称 (1).ext`、`overwrite=true` 仅覆盖普通文件而不覆盖目录/符号链接、同名上限 10 万仍报错；原同步函数与既有自检保留",
            "- 三条真实落盘路径统一接入异步目标解析：私有临时传送 `/api/lan-sync/temp/upload`、LocalSend v2 `/upload`、共享下载 `lanTempLocalSendDownloadFile` 改为 `await pickDestinationAbsAsync`，落盘后根目录边界复核改为 `await lanTempAssertNativePathWithinRootAsync`；共享下载时间回写由同步 `applyTempMtimeAbs` 改为 `await applyTempMtimeAsync`，纳秒级 mtime/atime、同名策略、历史记录与错误语义保持不变",
            "- 新增 `lanTempDestinationAsync0684ForTest` / `lanTempDestinationAsync0684ForTestHook` 自检（桌面 8 项、移动端 1 项）：覆盖 API 形态、异步 lstat 不阻塞事件循环与同步回退、父级同名冲突改写/已有目录复用/新目录链、覆盖策略（普通文件覆盖、关闭时递增、目录始终改名）、根目录边界异步校验拦截父级符号链接越界、私有临时传送真实上传路由同名递增落盘、LocalSend v2 上传真实路由同名递增与纳秒时间回写、共享下载真实流式落盘同名递增与纳秒时间异步回写",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.683",
        title: "临时接收落盘、时间回写与收尾清理异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的异步落盘、元数据回写与可取消清理行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.681 已让接收流式写入与校验异步化、0.6.682 已把共享下载客户端落盘异步化，但私有 `/api/lan-sync/temp/upload` 与 LocalSend v2 `/upload` 在接收完成后的收尾仍在同步执行——`fs.mkdirSync` 建目录、`fs.writeFileSync` 创建 0 字节文件、`moveIntoPlaceAbs`（`renameSync/statSync/chmodSync/rmSync`）落盘、`applyTempMtimeAbs`（`statSync/utimesSync`）回写时间、完成/取消/失败时 `removeDirQuiet`（`rmSync`）清暂存目录，大文件、慢速网络盘或大量小文件场景下会阻塞主线程",
            "- 新增 `writeLanTempEmptyFileAsync`：0 字节文件优先 `fs.promises.writeFile` 异步创建，不可用时回退 `writeFileSync` 或 `openSync/closeSync`，创建失败仍向调用方抛出真实错误",
            "- 新增 `applyTempMtimeAsync`：优先 `fs.promises.stat({bigint:true})` / `fs.promises.stat` / `fs.promises.utimes` 异步回写 mtime/atime，逻辑与 `applyTempMtimeAbs` 一致（纳秒优先、仅提供一侧时间时保留另一侧已有精度、缺失/非法/失败静默忽略），`fs.promises` 不可用时回退同步实现",
            "- 新增 `removeDirQuietAsync` 与 `tempDirReadyAsync`：本地暂存目录优先 `fs.promises.rm({recursive:true,force:true})`（共享存储走桥接、回退 `rmSync`、失败静默），接收目录与暂存目录改用 `ensureTempDirAsync` 异步创建并保留既有根目录/符号链接越界校验",
            "- 私有临时传送与 LocalSend v2 两条接收路由的收尾统一接入异步辅助：目录创建改用 `ensureTempDirAsync`，0 字节文件改用 `writeLanTempEmptyFileAsync`，落盘统一 `await moveIntoPlaceAsync`，时间回写改用 `await applyTempMtimeAsync`，校验失败/大小不一致/中断时异步删除 `.part`，完成与取消收尾 `await removeDirQuietAsync`；LocalSend `discardCancelledUpload` 改为异步并在完成句柄/暂存清理后再响应 409；大小/校验和/幂等重传/错误文案与历史记录语义保持不变",
            "- 新增 `lanTempFinalizeAsync0683ForTest` / `lanTempFinalizeAsync0683ForTestHook` 自检（桌面 7 项、移动端 1 项）：覆盖 API 形态、0 字节文件异步创建与同步回退及错误抛出、异步 mtime 回写（保留 atime 与纳秒精度）、时间回写同步回退与无效输入静默、暂存目录异步递归删除与同步回退、私有临时传送真实上传路由 0 字节文件异步落盘/时间回写/暂存清理、LocalSend v2 完整上传路由空文件异步落盘/纳秒时间回写/暂存清理",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.682",
        title: "共享下载接收流式写入与落盘异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的异步流式传输、原子落盘与可取消行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.681 已让 LocalSend 上传接收与私有临时传送分片异步化，但共享下载客户端 `lanTempLocalSendDownloadFile` 仍在每个 HTTP 响应分片用 `fs.writeSync(fd, buf)` 同步写盘，取消清理用 `closeSync/rmSync`，收尾用 `closeSync/mkdirSync/moveIntoPlaceAbs(renameSync)` 同步落盘，大文件或慢速链路会阻塞主线程",
            "- 新增共享下载临时文件写入辅助：`openLanTempPartWriterAsync`（优先 `fs.promises.open`，缺失回退 `openSync`）、`writeLanTempPartWriterAsync`（`FileHandle.write` 循环写满并显式偏移，回退 `writeSync`）、`closeLanTempPartWriterAsync`（异步关句柄/回退 `closeSync`）、`removeLanTempPartAsync`（`fs.promises.rm` 回退 `rmSync`）、`ensureTempDirAsync`（`fs.promises.mkdir` 回退 `mkdirSync`）",
            "- 新增 `moveIntoPlaceAsync`：优先 `fs.promises.rename`；覆盖写失败时异步 `stat`/必要时 `chmod`、`rm` 目标后再 `rename`，`fs.promises` 不可用时回退同步 `moveIntoPlaceAbs`；`lanTempLocalSendDownloadFile` 的接收目录创建、目标父目录创建、流式分片写入、收尾落盘与失败清理全部接入异步辅助",
            "- 取消与错误语义保持：下载中取消仍以 `AbortError` 拒绝，Promise 在关闭写入句柄并删除 `.part` 后才结束；大小不匹配/超限/SHA-256 不匹配错误不变，进度回调与完成历史保持；`applyTempMtimeAbs` 仍为一次性 best-effort 时间戳回写",
            "- 新增 `lanTempDownloadAsync0682ForTest` / `lanTempDownloadAsync0682ForTestHook` 自检（桌面 6 项、移动端 1 项）：覆盖 API 形态、异步临时文件写入/事件循环让出/关闭后改名/删除、`fs.promises` 缺失时写入/目录/删除/移动同步回退、覆盖落盘失败重试、真实 HTTP 共享下载 4MB+ 分片异步写入与 SHA-256/进度/无 `.part` 残留、下载中取消清理",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.681",
        title: "临时接收流式写入与校验异步化",
        body: [
            "- 参考 Syncthing / LocalSend 的异步流式传输与可取消行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.676~0.6.680 已让发送侧扫描/预检/读盘异步化，但接收侧磁盘写入与校验仍大量使用同步接口——LocalSend v2 整文件与分片上传通过 `openSync/writeSync/truncateSync/closeSync` 写盘，分片收满后同步 `readSync` 整文件计算 SHA-256；私有 `/api/lan-sync/temp/upload` 每个分片仍 `appendFileSync`，大文件或慢速链路会阻塞主线程",
            "- LocalSend v2 整文件上传 `streamLocalSendUpload` 改为异步函数：使用 `fs.promises.open` 与 `FileHandle.write` 循环写满（新增 `writeTempChunkAtAsync`），通过 `for await (const chunk of req)` 异步迭代接收请求体（天然背压且不阻塞事件循环），流式校验声明大小并更新 SHA-256；成功或失败均 `await handle.close()` 关闭句柄；`fs.promises` 不可用时回退同步实现 `streamLocalSendUploadSync`",
            "- LocalSend v2 分片/断点续传上传 `streamLocalSendUploadChunk` 改为异步：`fs.promises.stat/mkdir/open/truncate` 与按偏移写入，保留「Offset mismatch」(`offsetMismatch.received`)、超限「上传内容超过声明大小」与错误对象携带已写偏移 `received` 语义；收满需要校验时调用 `hashLocalFileAsync` 异步分片读取整文件计算 SHA-256，不再同步读盘；`fs.promises` 不可用时回退 `streamLocalSendUploadChunkSync`",
            "- 新增 `appendTempFileChunkAsync`：私有临时传送 `/api/lan-sync/temp/upload` 接收分片改用 `fs.promises.appendFile` 异步追加（失败包装为「无法写入临时文件」并带文件标签），`fs.promises` 不可用时回退 `appendFileSync`",
            "- 新增 `lanTempReceiveAsync0681ForTest` / `lanTempReceiveAsync0681ForTestHook` 自检（桌面 6 项、移动端 1 项）：覆盖 API 形态、整文件异步流式写入/事件循环让出/SHA-256 与句柄关闭、分片续传与未收满状态、偏移不一致与超限错误语义、私有临时传送异步追加/同步回退/错误标签、`fs.promises` 缺失时整文件与分片同步回退",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.680",
        title: "临时发送分片读取异步化与可取消",
        body: [
            "- 参考 Syncthing / LocalSend 的异步分片传输与可取消行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.676~0.6.679 已让临时发送/共享扫描、校验和计算与可读性预检异步化，但真正上传时的磁盘分片读取仍调用同步 `readFileChunk`（`openSync/readSync/closeSync`），LocalSend v2 流式上传、LocalSend 整块上传与设备间临时传送分片上传在大文件或慢速链路中每片仍阻塞主线程，取消也无法在单次读盘期间即时生效",
            "- 新增 `readFileChunkAsync`：优先使用 `fs.promises.open` 与 `FileHandle.read` 按请求偏移/长度循环读满分片（不阻塞事件循环），在打开前、打开后、每次读取前后与返回前复查 `AbortSignal`，无论成功、取消还是读错都在 `finally` 中 `await handle.close()` 关闭文件句柄；`fs.promises` 不可用时回退既有同步 `readFileChunk` 并复查取消信号",
            "- 0 字节分片直接返回空 `Buffer` 不打开文件；打开失败/读取不足保留「无法读取文件」与「读取文件分片不足（期望 N 字节，实际 M 字节）」真实错误语义；同时兼容 `FileHandle.read` 返回 `{bytesRead}` 对象或数字的 mock 形态",
            "- LocalSend v2 流式上传（`localSendUploadFile` 每 4MB 分片）、LocalSend 整块读取（`localSendReadEntryBytes` 桌面磁盘分片）与设备间临时传送 `/api/lan-sync/temp/upload` 分片 base64 构造三处同步读盘全部替换为 `await readFileChunkAsync(..., signal)` 并透传取消信号，慢速上传/取消可即时生效；校验和同步回退路径 `hashLocalFile` 仍保留 `readFileChunk` 作为回退",
            "- 新增 `lanTempChunkReadAsync0680ForTest` / `lanTempChunkReadAsync0680ForTestHook` 自检（桌面 6 项、移动端 1 项）：覆盖 API 形态、跨 4MB 边界两片异步读取与 0ms 定时器先触发/字节一致、预取消零打开、打开后取消抛 `AbortError` 且在 Windows 下可立即改名（句柄已关闭）、缺失文件/短读真实错误与 0 字节不打开、`fs.promises` 缺失时同步回退与预取消",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.679",
        title: "临时发送可读性预检异步化与可取消",
        body: [
            "- 参考 Syncthing / LocalSend 的异步扫描、预检与可取消行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：0.6.676~0.6.678 已让临时发送/共享扫描与校验和计算异步化，但扫描后、发起 prepare-upload / offer 前的源文件可读性预检仍逐项同步 `statSync` + `openSync` 且整段不让出事件循环、不检查取消信号，大量文件（尤其未开启校验和）发送前会卡住界面且无法取消",
            "- 新增 `assertTempDiskSourceReadableAsync`：优先使用 `fs.promises.stat` / `fs.promises.open` 校验源文件仍是大小未变的可读普通文件，不读取文件内容、不触发云盘下载；`fs.promises` 不可用时回退既有同步实现并复查取消信号，无论成功、取消还是打开失败都 `await handle.close()` 关闭句柄",
            "- `assertTempSendEntryReadable(entry, signal?)` 与 `assertTempSharedSourceReadable(entry, signal?)` 新增 `AbortSignal`：磁盘、移动端共享存储与内存虚拟文件三条发送源检查路径统一支持取消；`localSendUploadFile`、LocalSend v2 上传前复查、私有临时传送每文件上传前复查及 `lanTempCheckSourceReadableForTest` 全部切入异步预检并透传取消信号",
            "- 新增 `preflightTempSendEntries` 批量预检：LocalSend v2 与设备间临时传送在发起 prepare-upload / offer 前统一调用，每检查一个条目异步 `stat/open` 并复查 `AbortSignal`，每 64 个条目通过 `setTimeout(0)` 让出事件循环，按 1/N、每 128 项及最终项上报 scanning 阶段「正在检查文件可读性 N/M: 文件名」进度；预取消零检查、中途取消立即抛出 `AbortError` 且不建立对端会话",
            "- 新增 `formatLanTempPreflightProgress` 统一进度文案，新增 `lanTempPreflightAsync0679ForTest` / `lanTempPreflightAsync0679ForTestHook` 自检（桌面 6 项、移动端 1 项）：覆盖 API 形态、140 项批量预检事件循环让出与 1/140、128/140、140/140 进度、预取消零检查、进度回调内取消仅上报一次且 Windows 下可立即改名（句柄已关闭）、大小变化/文件缺失真实错误与虚拟文件跳过、`fs.promises` 缺失时同步回退与取消",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.678",
        title: "临时发送校验和异步计算与可取消",
        body: [
            "- 参考 Syncthing / LocalSend 的异步扫描、createChecksums 与可取消行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：临时发送开启「发送时生成 SHA-256 校验和」后，桌面大文件仍通过 `readSync` 同步逐片读取且整段哈希期间不让出事件循环、不检查取消信号，发送进度在哈希阶段卡住、取消无法及时生效",
            "- 新增 `hashLocalFileAsync`：优先使用 `fs.promises.open` / `FileHandle.read` 异步分片读取本地文件（`LAN_TEMP_CHUNK_BYTES` 4MB/片），`fs.promises` 不可用时回退既有同步实现并逐片复查取消信号；无论成功、取消还是读错都通过 `finally` 关闭文件句柄",
            "- `hashTempSendEntry` 新增第三个参数 `AbortSignal`：内存虚拟文件、移动端共享存储分片、桌面本地文件三条哈希路径统一在分片前后检查取消，并在分片之间通过 `setTimeout(0)` 让出事件循环，使发送进度可持续刷新、中途取消立即抛出 `AbortError` 且不建立传输会话",
            "- 本地文件与共享/虚拟文件哈希的进度回调仍按实际已哈希字节上报；哈希过程中取消或文件读取不足/读错分别保持 `AbortError` 与「无法读取文件」语义，取消后文件句柄已关闭不占用文件",
            "- 新增 `lanTempHashAsync0678ForTest` / `lanTempHashAsync0678ForTestHook` 自检（桌面 5 项、移动端 1 项）：覆盖 API 形态、5MB+ 文件异步分片让出事件循环且 SHA-256/字节进度与同步结果一致、预取消零读取、首片回调内取消仅上报一次并在 Windows 下可立即改名（句柄已关闭）、内存虚拟文件让出与空文件标准空 SHA-256",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.677",
        title: "共享下载扫描进度与取消、异步磁盘扫描",
        body: [
            "- 参考 Syncthing / LocalSend 的异步扫描与可取消行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：共享下载启动扫描此前没有进度与取消信号，且桌面目录扫描仍用同步 `readdirSync/statSync`，大文件夹在扫描阶段仍可能阻塞主线程",
            "- 磁盘扫描的目录列举与文件 stat 改为真正异步 `fs.promises.readdir` / `fs.promises.stat`（优先 bigint 纳秒时间，失败回退同步以兼容 mock/旧环境），配合既有每 128 条目让出事件循环与每 256 文件进度上报，扫描大目录期间界面可持续刷新",
            "- `startLanTempDownloadShare` 新增可选 `{onProgress, signal}`：共享下载启动扫描显示「已扫描 N 个文件…」，提供「取消扫描」按钮并在关闭窗口时自动取消；扫描前/扫描中/预览后取消都抛出 `AbortError`，不会改写或清空此前已经开始的共享下载状态；开始扫描期间临时禁用「开始共享下载」与「链接分享」避免并发扫描",
            "- 新增 `lanTempShareScanCancellable0677ForTest` / `lanTempShareScanCancellable0677ForTestHook` 自检（桌面 5 项、移动端 1 项）：覆盖异步 fs 辅助与纳秒时间一致、预取消保留旧共享、300 文件进度与事件循环让出、快照正确、中途取消只上报一次且保留旧共享",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件；完成类型检查、四套 production 构建及独立测试库桌面/安卓模拟器实测",
        ].join("\n"),
    },
    {
        version: "0.6.676",
        title: "临时发送目录扫描可取消与进度刷新",
        body: [
            "- 参考 Syncthing / LocalSend 的扫描可取消与异步进度行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交，本轮为插件自身审计）：修复临时传送（本地目录/移动端共享目录）选中大文件夹发送或共享下载时，同步递归 `readdirSync/statSync` 长时间阻塞主线程、进度只在顶层路径扫描结束时刷新、点击取消无法及时生效的问题",
            "- 扫描改为异步分片：每处理 128 个条目（文件/目录）让出一次事件循环并复查取消信号；每新增 256 个文件上报一次「已扫描 N 个文件…」进度，顶层路径结束时仍上报最终计数；磁盘目录与移动端共享存储目录扫描共用同一套进度/取消逻辑，扫描前已取消立即抛出 `AbortError`，扫描中取消会在下一时间片/条目终止且不会继续上传",
            "- 文件数上限（2000）改为在递归扫描过程中即时拦截，避免扫描完成后才发现超限；共享下载 `startLanTempDownloadShare` 与临时发送入口全部改为 await 异步扫描，扫描期间界面保持可响应",
            "- 新增 `lanTempScanCancellable0676ForTest` / `lanTempScanCancellable0676ForTestHook` 自检（桌面 7 项、移动端 3 项）：覆盖扫描常量、预取消立即拒绝、391 文件目录事件循环让出、256/总数周期进度、扫描中取消与让出点定时取消",
            "- 全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件；完成类型检查、四套 production 构建及独立测试库桌面/安卓模拟器实测",
        ].join("\n"),
    },
    {
        version: "0.6.675",
        title: "局域网 HTTP 长时上传超时修正与空闲连接回收",
        body: [
            "- 参考 Syncthing / LocalSend 的流式上传与连接保活行为（本次审计 Syncthing 本地 3875bc416 / 远端 3660f2d62、Syncthing Android 581a252fd / 41437745c、LocalSend c9c3e3fc0 / 0ec50e582，上游无新增可迁移功能提交）：修正 Node 默认 5 分钟整请求总时限 `requestTimeout=300000` 会误杀大文件/慢速流式上传的问题",
            "- 统一配置局域网同步 HTTP 服务与网页互传 HTTPS 旁路服务：关闭整请求总时限（`requestTimeout=0`），保留 30 秒请求头超时（`headersTimeout=30000`）与 120 秒连接空闲超时（`timeout=120000`），持续写入的流式上传、分片续传、长时下载与带心跳的 WebSocket 不会被中断，真正空闲的连接自动回收；保留既有 TCP noDelay 与 60 秒 keepalive",
            "- 新增 `configureLanHttpServerTimeouts`、`snapshotLanHttpServerTimeouts` 与 `lanSyncHttpTimeouts0675ForTest` / `lanSyncHttpTimeouts0675ForTestHook` 自检（桌面 9 项、移动端 3 项）：覆盖模拟服务配置、空值保护、部分属性不可写兜底、默认/修正后慢上传对照、空闲连接回收、WebSocket 心跳保活与同步 HTTP/HTTPS 实际服务超时快照",
            "- 全部改动并入现有 `src/api/lan-sync.ts` 与 `src/index.ts`，未新增模块目录或独立插件；完成类型检查、四套 production 构建及独立测试库桌面/安卓模拟器实测",
        ].join("\n"),
    },
    {
        version: "0.6.674",
        title: "临时收发纳秒级时间戳保真（参考 LocalSend ff2995c9）",
        body: [
            "- 参考 LocalSend 既有提交 ff2995c9（fix: read file metadata in nanosecs）：临时收发文件时间戳按 RFC3339 保留最多 9 位小数与原始纳秒精度，不再在扫描、metadata、收发协议或落盘时被截断为毫秒",
            "- 发送扫描（单文件与目录递归）、私有 temp/offer、LocalSend v2 prepare-upload / prepare-download、共享下载清单与移动端 agent 均透传 mtimeNs/atimeNs；metadata 优先输出纳秒级 modified/accessed，缺失或非法时回退既有毫秒逻辑，旧对端与旧毫秒字段保持兼容",
            "- 桌面端落盘回写优先按纳秒级 mtime/atime 设置（仅一侧提供时保留另一侧纳秒精度），接收与共享下载写盘后不丢失亚毫秒时间；新增 lanTempTimestampPrecision0674ForTest() / lanTempTimestampPrecision0674ForTestHook 自检（桌面 13 项、移动端 7 项），覆盖纳秒 RFC3339 解析/格式化、metadata 透传、NTFS 纳秒回写与扫描",
            "- 全部改动并入现有 src/api/lan-sync-temp.ts、src/components/lan-sync-temp-dialog.ts 与 src/index.ts，未新增模块目录或独立插件；四套 production 构建与独立测试库桌面/安卓模拟器验证通过",
        ].join("\n"),
    },
    {
        version: "0.6.673",
        title: "网页互传一次性免 PIN 登录令牌与 307 去 token 重定向",
        body: [
            "- 参考 Syncthing 提交 9da9c11ef（feat(api): magic token authentication from syncthing browse）：网页互传对话框「在浏览器打开」在需要 PIN 时先签发一次性免 PIN 登录令牌（32 字节随机十六进制，10 秒有效、同时最多 5 个，超出淘汰最早项，仅存进程内存、不写日志），把 token 拼到网页地址后交给系统浏览器；未设置 PIN、未开启网页互传或签发失败时回退原地址",
            "- 服务端收到带 ?token= 的请求时先消费令牌（一次性，重复/过期/改 PIN/关闭网页互传/清除会话均失效）：令牌有效且当前还没有有效会话 Cookie 时签发网页互传会话 Cookie（沿用 0.6.672 的路径、有效期、HttpOnly/SameSite=Lax、HTTPS Secure 与滑过期配置），已有有效会话则复用不重复下发；无论令牌是否有效均以 307 重定向到移除 token 后的同一路径并保留其余查询参数，避免 token 留在地址栏、历史记录或 Referer 中，随后按原流程进入页面或要求 PIN",
            "- 诊断报告与支持包 runtime.json 的 webSession 统计新增活跃一次性登录令牌数与上限、令牌有效期，设置页「清除全部网页互传会话」同时清除会话与未使用的登录令牌；改 PIN、关闭网页互传、导入配置、点击清除或重启插件都会使旧令牌失效",
            "- 新增 lanTempWebLoginToken0673ForTest() / lanTempWebLoginToken0673ForTestHook 自检（桌面端 6 项、移动端 5 项），覆盖令牌格式/10 秒有效期/最多 5 个淘汰最早项、一次性消费/过期/改 PIN/关闭/无 PIN、登录地址拼接与旧 token 替换、无效令牌不签发会话、有效令牌签发会话 Cookie 并复用已有会话、统计与清除，以及桌面端真实 HTTP 307 去 token 重定向、Location 保留查询参数、Set-Cookie 与 prepare-upload Cookie 鉴权链路",
            "- 全部改动并入现有 src/api/lan-sync-temp.ts、src/components/lan-sync-temp-dialog.ts、src/api/lan-sync-diagnostics.ts 与 src/index.ts，未新增模块目录或独立插件；四套 production 构建与独立测试库桌面/安卓模拟器验证通过",
        ].join("\n"),
    },
    {
        version: "0.6.672",
        title: "网页互传 PIN 会话 Cookie（路径与有效期可配置）",
        body: [
            "- 参考 Syncthing 提交 987e63117（feat(config): allow setting session cookie path/duration）：浏览器网页互传通过 PIN 校验后签发 HttpOnly; SameSite=Lax 会话 Cookie（HTTPS 自动附带 Secure），刷新页面或继续上传/下载无需重复输入 PIN；错误 PIN 不会因已有 Cookie 放行，未提供 PIN 时复用有效会话",
            "- 设置页「局域网同步」新增「网页互传会话 Cookie 路径」（默认 /，允许相对形式自动补前导斜杠，含空白/分号/问号/井号/反斜杠/非 ASCII 或超过 512 字符回退 /）与「网页互传会话有效期（秒）」（默认 604800 = 7 天，0/留空/非法回退默认，负数永不过期并以 Max-Age=2147483647 输出，每次有效请求滑过期，同时最多保留 25 个活跃会话，超出淘汰最早会话），并提供「清除网页互传会话」按钮",
            "- 修改网页互传 PIN/临时接收 PIN、关闭网页互传、导出恢复配置或重启插件都会使旧会话失效；会话仅存进程内存，Cookie 不暴露给脚本；配置备份校验/导入导出、诊断报告与支持包 runtime.json（webSession）同步收录路径、有效期与活跃会话统计，不输出 Cookie 值",
            "- 新增 lanTempWebSession0672ForTest() / lanTempWebSession0672ForTestHook 自检（桌面端 9 项、移动端 8 项），覆盖路径与有效期规范化、Cookie 属性与解析、PIN 签发/复用/错误 PIN 拒绝、滑过期与永不过期、25 会话上限淘汰、改 PIN/关闭失效、统计与清除、配置备份往返，以及桌面端真实 HTTP prepare-upload 的 401/400/Set-Cookie/Cookie 复用链路",
            "- 全部改动并入现有 src/api/lan-sync-temp.ts、src/api/lan-sync-diagnostics.ts、src/index.ts 与 src/types.ts，未新增模块目录或独立插件；四套 production 构建与独立测试库桌面/安卓模拟器验证通过",
        ].join("\n"),
    },
    {
        version: "0.6.671",
        title: "局域网同步出站 HTTP/HTTPS 代理（CONNECT）",
        body: [
            "- 参考 Syncthing 提交 84c6b3791（feat(dialer): add HTTP/HTTPS proxy support via CONNECT）：为局域网同步的主动出站请求增加可选 HTTP/HTTPS 代理（桌面端经既有 openProxyTunnel 建立 CONNECT 隧道，HTTPS 目标自动 TLS 包装，支持代理 URL 内嵌 Basic 账号密码与 https:// 代理）",
            "- 设置页新增「同步出站 HTTP/HTTPS 代理」与「代理排除主机」：代理 URL 留空直连，缺省协议补 http:// 并去掉路径；排除列表支持精确主机、.example.com 后缀与 *.example.com 通配，留空恢复默认 localhost, 127.0.0.1, ::1；保存后立即生效，配置备份/恢复包含两项字符串配置，诊断展示时隐藏代理账号密码",
            "- 代理仅作用于同步协议出站（清单、读取、写入、删除、健康检查等），不影响本机入站监听、局域网发现与临时收发；命中排除主机直接直连；代理连接失败/超时明确报错且绝不回退直连或内核代理，30x 重定向仍按局域网同步安全策略拒绝并标记 final",
            "- 移动端不支持 Node CONNECT 隧道：配置代理后请求直接给出「仅支持思源桌面端」错误且不绕过代理策略；新增 lanSyncProxy0671ForTestHook 自检覆盖规范化、CONNECT 转发、排除直连、代理失败不回退、重定向拒绝与移动端提示",
            "- 全部改动并入现有 src/api/lan-sync.ts、src/index.ts、src/types.ts 与 src/api/lan-sync-diagnostics.ts，未新增模块目录或独立插件；四套 production 构建与独立测试库桌面/安卓模拟器验证通过",
        ].join("\n"),
    },
    {
        version: "0.6.670",
        title: "后台发送逐文件状态与失败文件重试（ProgressPage）",
        body: [
            "- 参考 LocalSend app/lib/pages/progress_page.dart 与 app/lib/provider/network/send_provider.dart 的逐文件状态/失败文件重试（sendFile isRetry）：后台发送任务新增 files 逐文件列表（文件名、大小、状态 pending/sending/done/skipped/failed、已发送字节与失败原因）及 retryableFailedFiles 计数；扫描完成后回传实际扫描条目，发送中实时更新当前文件进度，失败时把未送达文件统一标为 failed 并记录原因，已完成/已跳过文件保持原状态",
            "- lanTempSendPaths / lanTempLocalSendSendPaths / 单条文本与混合清单（文本虚拟文件、剪贴板内存文件）均接入 onScanEntries / onFileProgress：第三方 v2 逐文件上传与私有临时协议分片上传都会报告 sending/进度/done/skipped/failed；失败文件重试通过 presetEntries 直接复用原扫描条目，保留目录相对路径、SHA-256 与内存文件内容，不需要重新扫描目录或续传已成功文件",
            "- 新增 retryLanTempOutgoingFailedFiles(plugin, id)：失败任务可点击「重试失败文件 (N)」仅把 failed 文件创建为新后台任务（沿用原目标、PIN、消息说明与文本/剪贴板内容），旧任务重试标记与整批「重试」入口保持，重试后旧任务 retryableFailedFiles 归零且不会重复触发；同时保留整批「重试」兼容",
            "- 临时传送窗口后台任务卡片新增逐文件状态列表（最多展开 50 行，超出显示剩余数量，窄屏独立滚动）、完成/跳过/失败汇总与「重试失败文件 (N)」按钮（data-job-retry-failed / data-job-file-index / data-job-file-status / data-job-files-total/done/skipped/failed），样式并入现有 src/styles/lan-sync-extra.scss；全部改动并入现有 src/、样式与入口，未新增模块目录或独立插件，界面文案不出现第三方品牌",
            "- 新增 setLanTempOutgoingJobTestModeForTest(\"partial\") 局部失败测试模式与 lanTempRetryOutgoingFailedFilesForTest 入口；CDP 覆盖逐文件状态、失败文件数量、仅重试失败文件、混合清单虚拟文件与失败重试防重复触发；四套 production 构建与独立测试库/安卓模拟器验证通过",
        ].join("\n"),
    },
    {
        version: "0.6.669",
        title: "自动接收完成打开文件倒计时弹窗（参考 LocalSend OpenFileDialog）",
        body: [
            "- 参考 LocalSend app/lib/widget/dialogs/open_file_dialog.dart 与 receive_controller.dart 的 onFileUploadResult：快速保存（自动接收所有设备）、仅自动接收收藏设备或网页互传自动接收在全部文件成功写入后，立即弹出「打开文件」提示；文本消息请求、手动确认接收、失败/未完成会话不弹出，取本次会话最后保存成功的文件（与对端事件 filePath 一致）",
            "- 新增公共弹窗 openLanTempOpenFileDialog（data-lan-open-file-dialog / data-open-file-id / data-open-file-path / data-open-file-name / data-open-file-total / data-open-file-remaining / data-open-file-mobile）：标题「打开文件」、提示「是否打开刚接收的文件？」并展示文件名/大小/保存路径；桌面端提供「打开文件」「打开所在文件夹」，移动端提供「查看保存路径」并隐藏打开所在文件夹；关闭按钮显示 5 秒倒计时「关闭 (5)」并逐秒递减后自动关闭，点击关闭立即关闭并清理计时器",
            "- 桌面端「打开文件」复用 0.6.668 的 openLanTempReceiveFolderResult 检测与 Electron openPath 结果：成功给出提示并关闭，失败自动关闭提示并转入「无法打开文件」弹窗（保留路径缺失原因与从历史移除）；「打开所在文件夹」失败提示原因；同一接收会话只提示一次，完成后再次打开临时传送窗口不会重复弹窗；插件卸载/重载时摘除全局 completed 监听并关闭残留倒计时弹窗",
            "- 新增 resolveLanTempAutoOpenPrompt / seedLanTempAutoCompleted0669ForTest / lanTempAutoOpen0669ForTest()（6 项纯逻辑自检，覆盖取最后文件、仅 completed 且 autoAccepted、排除文本消息与缺失保存路径、仅收藏/网页自动接收、历史命中与回退、种子会话解析）及 lanTempAutoOpen0669ForTestHook / lanTempSeedAutoCompleted0669ForTest；全部改动并入现有 src/、样式与入口，未新增模块目录或独立插件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.668",
        title: "无法打开已接收/所选文件提示弹窗（参考 LocalSend CannotOpenFileDialog）",
        body: [
            "- 参考 LocalSend app/lib/widget/dialogs/cannot_open_file_dialog.dart：此前接收历史「打开文件」/详情弹窗「打开文件」、发送清单「打开」与各类「打开目录」直接调用系统默认应用并丢弃 Electron openPath 返回的错误，文件被移动/删除或缺少默认应用时没有任何提示。本轮新增 openLanTempReceiveFolderResult 统一检查路径是否存在并返回 openPath 错误或 showItemInFolder 调用异常，原 openLanTempReceiveFolder 保留并复用该实现",
            "- 新增「无法打开文件」公共弹窗（openLanTempCannotOpenFileDialog，data-lan-cannot-open-dialog / data-cannot-open-path / data-cannot-open-reason / data-cannot-open-missing）：展示文件名、完整路径与系统原因，路径不存在时提示可能已被移动或删除；提供「复制路径」「打开所在文件夹」（失败提示原因）；从接收历史打开文件时可「从历史移除」（只删本机历史、不删除文件，并即时刷新历史列表/关闭详情弹窗），以及「关闭」",
            "- 接收历史行与详情弹窗的打开文件/打开文件夹、清空/打开接收目录、接收目录按钮、自定义网页模板目录、发送清单已选路径「打开」与接收完成项「打开目录」均改为按结果显示错误，不再静默失败；全部改动并入现有 src/ 与样式，未新增模块目录或独立插件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.667",
        title: "局域网互传证书身份管理弹窗（参考 LocalSend SecurityDebugPage / VerifyPage）",
        body: [
            "- 参考 LocalSend app/lib/pages/debug/security_debug_page.dart 的 Reset 按钮与 Certificate SHA-256 fingerprint / Certificate / Private Key / Public Key 展示，以及 verify_page.dart 的本机指纹展示：把此前仅提供 API/测试钩子的自定义 HTTPS 证书能力接入设置页「局域网互传证书身份（HTTPS 互传 / 指纹）」入口，桌面端点击「管理证书身份…」（#syfe-ls-settings-temp-identity-open）打开公共弹窗（注册 lanTempIdentity 分离窗口工厂）",
            "- 弹窗展示当前 HTTPS 身份来源（自动生成 / 自定义导入 / 自定义无效已回退）、证书 SHA-256 指纹（大写十六进制按字节冒号分隔）、证书主体、签发者、有效期、序列号、公钥算法、HTTPS 旁路监听端口与错误，查看/复制证书 PEM、公钥 PEM，按需显示并复制私钥 PEM；私钥默认隐藏且关闭弹窗不保留在页面",
            "- 自定义导入支持证书 PEM/Base64 DER 与未加密私钥（PKCS#8 / PKCS#1 / SEC1），先校验格式、配对、有效期与密钥类型并逐项展示结果；校验通过后需在 5 秒内二次点击确认应用（防止误换身份），应用后调用 restartLocalSendHttpsServer 校验实际生效指纹并在 HTTPS 旁路启动失败时回滚上一份证书身份，成功后刷新局域网发现与组播公告；恢复自动生成身份同样二次确认并重启、刷新公告",
            "- 所有改动并入现有 src/ 与样式文件，未新增模块目录或独立插件，界面文案不出现第三方品牌；桌面端支持证书身份弹窗，安卓端因不运行本地 HTTPS 服务端不显示该设置行",
        ].join("\n"),
    },
    {
        version: "0.6.666",
        title: "网页互传独立 PIN 会话开关（参考 LocalSend WebShareDownload.pin）",
        body: [
            "- 参考 LocalSend app/lib/pages/web_share_page.dart 的 require pin 复选框、server_provider.dart 的 setWebPin/restartServerWithWebDownload 与 packages/core/src/http/server/web.rs::prepare_download：新增可选配置 lanTempWebSharePin（默认空）；当「网页互传」开启且独立 PIN 非空时，网页互传与第三方 v2 的 prepare-upload / prepare-download 统一校验该独立 PIN；留空或网页互传关闭时回退临时接收 PIN，保持旧配置兼容",
            "- 标准协议同一 HTTP/HTTPS 端口无法安全区分浏览器网页与第三方 v2 客户端，因此不信任可伪造的请求头，网页与第三方 v2 上传/下载全部使用独立 PIN，避免省略请求头绕过；私有临时接收协议（offer/ping 与设备隧道 tempOffer）、连接码、发现公告的 pinRequired 仍只使用临时接收 PIN；两种作用域失败计数按 scope+IP 隔离（同一 IP 在网页范围连续 3 次错误后 429，不影响附近设备发送），错误文案区分为「需要网页互传 PIN / 网页互传 PIN 错误 / 网页互传 PIN 尝试次数过多」",
            "- 临时传送对话框网页互传区与设置页新增独立 PIN 密码框（显示/隐藏、随机生成、保存，留空沿用接收 PIN），二维码与放大显示自动内嵌当前生效的网页 PIN，共享下载快照 pinRequired 与启动提示同步反映独立 PIN；配置备份白名单收录 lanTempWebSharePin，诊断仅暴露 webSharePinRequired 布尔值不泄露 PIN 明文",
            "- 新增 lanTempWebSharePin / lanTempWebSharePinRequired / lanTempWebShareHasIndependentPin 与 lanTempWebSharePin0666ForTest() / lanTempWebSharePin0666ForTestHook() 8 项自检（独立 PIN 优先与 trim、空白/缺省回退接收 PIN、网页互传关闭回退、native/web 校验互不串用、无接收 PIN 时独立 PIN 仍生效、32 字符截断、失败计数按作用域隔离、错误文案与 reset 清理）；全部改动并入现有 src/，未新增模块目录或独立插件，界面文案不出现第三方品牌",
        ].join("\n"),
    },
    {
        version: "0.6.665",
        title: "文本消息旧版协议兼容与发送清单标签 256 字节安全截断",
        body: [
            "- 参考 LocalSend FileDtoMapper.decode 与 CLI message_of：v2 prepare-upload 除 MIME text/* 外同时识别旧版枚举值 fileType=\"text\"，单文本消息带 preview 时按消息请求人工确认，满足 ≤16 KiB、严格 UTF-8 且不含 NUL 时内联展示不落盘；同时改用移动端可用的纯 JS UTF-8 字节计数，避免无 Buffer 的 WebView 环境报错",
            "- 参考 LocalSend message_preview.dart createMessageLabel：发送清单文本消息单行标签改为按 UTF-8 前 256 字节截断并在多字节字符边界干净追加省略号，不再按 UTF-16 的 80 字符截断产生半个字符；新增 isLocalSendTextFileType / inspectLocalSendMessageRequest / buildLanTempMessageLabel 与 lanTempMessageText0665ForTest() / lanTempMessageText0665ForTestHook() 14 项自检；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.664",
        title: "接收文件与响应头控制字符补齐 Unicode Cc（含 C1）",
        body: [
            "- 参考 LocalSend util/filename.rs 的 char::is_control()（Unicode Cc：C0 U+0000–001F、DEL U+007F、C1 U+0080–009F）：接收路径分段清理、单文件改名校验、批量重命名前缀校验、共享下载 Content-Disposition、临时接收消息链接解析与 v2 prepare-upload 文件编号统一拒绝或替换 C1 控制字符",
            "- 新增 hasLanTempControlChar 公共判定与 lanTempUnicodeControl0664ForTest() / lanTempUnicodeControl0664ForTestHook() 共 7 项自检，覆盖 C0/C1/DEL 替换、完整路径分隔符保留、改名与前缀拒绝、下载响应头无控制字符、协议 fileId 拒绝、消息链接拒绝；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.663",
        title: "IPv6 链路本地作用域地址支持（scoped_host）",
        body: [
            "- 参考 LocalSend packages/core/src/http/client/scoped_host.rs 与 url.rs：新增 encodeLanScopedIpv6Host / decodeLanScopedIpv6Host，把带数字 scope 的 IPv6 链路本地地址（如 fe80::1%3）编码为 URL 可表示的合成主机名 fe80--1s3.scoped.localsend.internal，并在拨号前还原为 fe80::1%3；拒绝非 IPv6、非数字 scope、越界 scope 与 IPv4 映射写法",
            "- 发现阶段仅在优先尝试 IPv4 与可路由 IPv6 之后，纯 IPv6 链路本地网络回退保留带 scope 的链路本地地址；formatLanHostForUrl 输出合成主机，新增 formatLanHostForDisplay 在设备卡片/提示中显示 [fe80::1%3]；第三方互传桌面端 HTTP/HTTPS 上传下载统一用还原后的带 scope 主机拨号并发送合成 Host 头，移动端无原生直连时提示需桌面端；局域网同步对合成主机地址使用 Node HTTP 直连绕过内核代理；新增 lanScopedHost0663ForTest() 与 lanTempScopedHost0663ForTest() 共 11 项自检与 lanScopedHost0663ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.662",
        title: "网页互传中英双语 i18n 与语言协商",
        body: [
            "- 网页互传 /i18n.json 改为按当前协商语言返回简体中文或 English 字典（与上游 WebI18n 字段对齐：waiting/enterPin/invalidPin/tooManyAttempts/rejected/uploadRejected/busy/files/fileName/size/dropHint）；语言优先级为 ?lang > Cookie syfe_web_lang > Accept-Language（支持 q 权重并忽略未知语言）> 默认中文；显式 ?lang 写入一年期 SameSite=Lax Cookie",
            "- 上传页、下载页、403 页及全部动态状态（文件选择/拖拽/扫描、PIN 401/429 提示、提交清单与分片续传/校验重试/取消/完成统计、下载等待/拒绝/失败提示、文本预览复制）支持双语，英文页面可见文本不含中文；页脚提供简体中文/English 切换入口；页面响应带 Content-Language 与 Vary: Accept-Language, Cookie；Service Worker 离线提示页同步双语；新增 lanTempWebI18n0662ForTest() 8 项自检与 lanTempWebI18n0662ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.661",
        title: "网页互传 PWA 清单、图标与 Service Worker 离线壳",
        body: [
            "- 网页互传新增 /manifest.webmanifest（兼容 /manifest.json）PWA 清单、/sw.js Service Worker 与内嵌 192/512 PNG 图标（/icons/icon-192.png、/icons/icon-512.png），声明独立窗口显示、主题色与上传/下载快捷方式；上传、下载、403 页面统一接入 manifest、theme-color、apple-touch-icon 与 Service Worker 注册，响应 CSP 增加 manifest-src/worker-src 'self'；PWA 安装与 Service Worker 仅在 localhost 或受信任 HTTPS 等安全上下文生效，普通 HTTP 局域网仍可正常收发文件",
            "- Service Worker 安装时缓存清单/图标静态资源，激活时清理旧版本缓存；页面导航网络优先并在断网/接收方离线时回退已缓存页面壳或离线提示页，/i18n.json 网络优先回退缓存；所有 /api/ 上传下载接口与 Range 请求完全直连不拦截；网页互传关闭时 PWA 静态资源仍可访问以便离线壳展示关闭原因页；新增 lanTempWebPwa0661ForTest() 9 项自检与 lanTempWebPwa0661ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.660",
        title: "网页互传大文件分片与断点续传（参考 LocalSend Web Share 上传链路）",
        body: [
            "- 网页互传上传页对大文件按 8 MiB 分片上传：上传请求显式携带 offset 时服务端进入分片模式，按 offset 追加写入同一暂存文件；前序分片返回 202 与已收字节并实时刷新接收方进度，末片收齐后沿用原有大小检查、跨分片 SHA-256 校验、同名编号与幂等重传收口；传统整文件上传（不带 offset）保持原行为",
            "- 断点续传：服务端已收大于 offset 时截断重写，已收小于 offset 时返回 409 Offset mismatch 与已收偏移，浏览器自动按已收偏移重发；网络中断保留暂存并从已确认偏移重试（最多 3 次），分片不重复累计上传尝试次数；新增 lanTempChunkedUpload0660ForTest() 8 项自检与 lanTempChunkedUpload0660ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.659",
        title: "临时接收历史保留条数可配置（LocalSend c95a1893 历史上限思路）",
        body: [
            "- 参考 LocalSend 提交 c95a1893（reduce receive history size to 30 items）：临时接收历史此前硬编码最多 500 条改为设置页 lanSync 分组可配置「临时接收历史保留条数」，默认仍为 500（避免升级时静默截断既有历史），范围 1~5000，非法/空/0 保存时回退默认，超过 5000 自动收敛，可设为 30 对齐精简历史上限",
            "- 接收历史读取、写入、列表展示与单条移除立即按当前配置裁剪，调低上限仅限制展示与后续写入、不删除已接收文件；配置备份导出/导入保留 lanTempHistoryMax 并校验 1~5000，诊断报告显示当前保留上限；新增 lanTempHistoryMax0659ForTest() 6 项自检与 lanTempHistoryMax0659ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.658",
        title: "同步服务连接限额可配置（Syncthing ConnectionLimitEnough / ConnectionLimitMax 思路）",
        body: [
            "- 参考 Syncthing OptionsConfiguration 的 ConnectionLimitEnough / ConnectionLimitMax（提交 0b193b76c，0 = 不限）思路与第三方互传客户端 HTTP 连接限额：同步服务此前硬编码的总连接 64、单 IP 8 改为设置页 lanSync 分组可配置「同步服务最大连接数」「同步服务单 IP 最大连接数」，默认 64 / 8，范围 1~1024，0 = 不限，空/非法回退默认",
            "- 回环地址（127.0.0.1 / ::1）只计入总连接数、不受单 IP 上限限制，IPv4-mapped IPv6 归一后计数；保存设置或启动服务时立即应用到 HTTP 与 HTTPS/mTLS 旁路共用的连接限额器，无需重启；配置备份导出/导入保留 lanSyncMaxConnections / lanSyncMaxConnectionsPerIp 并校验 0~1024，诊断报告显示当前连接限额；新增 lanSyncConnectionLimits0658ForTest() 6 项自检与 lanSyncConnectionLimits0658ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.657",
        title: "删除墓碑保留期配置（Syncthing DBDeleteRetentionInterval）",
        body: [
            "- 参考 Syncthing 既有提交 7a76685d7（increase default delete retention to 15 months）与 DBDeleteRetentionInterval：删除墓碑保留期不再固定 30 天，设置页 lanSync 分组新增全局「删除墓碑保留期（天）」，默认 455 天（10920 小时 ≈ 15 个月）",
            "- 0 = 永久保留；正数最低按 1 天（24 小时）生效，支持小数天（如 1.5）；保留期同时作用于本地删除与对端删除墓碑，超过保留期的墓碑自动失效清理，与文件历史版本保留期互不影响",
            "- 配置备份导出/导入保留 lanSyncTombstoneRetentionDays 并在导入时按同一规则规范化，诊断报告显示当前保留期与每条任务的墓碑数量；新增 lanSyncTombstoneRetention0657ForTest() 6 项自检与 lanSyncTombstoneRetention0657ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.656",
        title: "发现公告本机地址开关（Syncthing AnnounceLANAddresses）",
        body: [
            "- 参考 Syncthing 既有提交 b19b5c95d（lib/connections: Announce LAN addresses by default (fixes #6928) (#6896)）与 Options.AnnounceLANAddresses：设置页新增全局开关「发现公告携带本机地址」（默认开启），开启时局域网发现公告的 addrs 字段附带本机参与发现的网卡地址",
            "- 关闭后发现公告不再携带 addrs 列表，其他设备仍可按 UDP 数据包来源地址发现本机，但不会从公告获知本机其他网卡地址；不影响手动填写的地址/连接串、服务监听地址与网页互传地址；保存设置后立即重启发现服务",
            "- 配置备份导出/导入保留 lanDiscoveryAnnounceAddresses 开关，局域网诊断报告显示当前状态；新增 lanDiscoveryAnnounceAddresses0656ForTest() 6 项自检与 lanDiscoveryAnnounceAddresses0656ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.655",
        title: "局域网同步基于上一版哈希改进冲突检测（Syncthing PreviousBlocksHash）",
        body: [
            "- 参考 Syncthing 既有提交 d037681fd（fix: improve conflict detection by tracking previous file hash (fixes #10349) (#10351)）：/list 返回文件上一版内容哈希 prevHash（仅当文件相对本机基线已变化时附带；校验 sha256: 前缀与 64 位十六进制格式），HTTP /api/lan-sync/list 缓存与实时扫描、agent 隧道 list 均附带",
            "- 双向同步两侧都改时，若对端 prevHash 与本机当前哈希一致（对端基于本机当前内容修改），直接拉取对端版本而不产生冲突副本或自动合并；prevHash 来自旧基线或缺失时仍按既有冲突/合并策略处理，逐项显式选择保持原语义，预览模式只报告拉取不改动本机",
            "- 新增 lanSyncConflictPrevHash0655ForTest() 7 项自检与 lanSyncConflictPrevHash0655ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.654",
        title: "网页上传 PIN 自动填入与 401 重试（LocalSend PIN on web receive）",
        body: [
            "- 参考 LocalSend 既有提交 a6772e7c（feat: PIN on web receive）：网页互传上传页启动时读取 URL ?pin= 并预填接收 PIN 输入框（最长 32 字符），与二维码内嵌 PIN 衔接，扫码打开上传页可自动填入；不改变展示/复制的明文地址",
            "- prepare-upload 返回 401 时弹出 PIN 输入提示（首次「请输入接收 PIN」，再次失败追加「PIN 错误，请重新输入」），确认后写回输入框并自动重试提交文件清单；取消/空输入保留原错误提示并聚焦输入框，429 仍提示尝试次数过多；取消上传与 AbortController 中断语义保持不变",
            "- 新增 lanTempWebPinUpload0654ForTest() 7 项自检与 lanTempWebPinUpload0654ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.653",
        title: "连接方式对端网页互传端口（Syncthing RemoteGUIPort）",
        body: [
            "- 参考 Syncthing DeviceConfiguration.RemoteGUIPort 与 Syncthing Android 5eefac14（Update Syncthing configuration models）的 Device.remoteGUIPort：连接方式新增「对端网页互传端口 remoteGuiPort」（1~65535，空/0=未设置），可在新增/限速设备设置表单中配置并展示",
            "- 列表在设置有效端口后出现「网页互传」按钮，点击用连接 URL 主机 + 该端口打开对端网页互传页（仅 http/https，支持 IPv6 与无协议裸地址；URL/端口无效时隐藏入口）；引入者导出/应用清单携带 remoteGuiPort，自动引入链路保留端口",
            "- 新增 lanSyncRemoteGui0653ForTest() 4 项自检与 lanSyncRemoteGui0653ForTestHook()；不改变既有同步协议与默认行为；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.652",
        title: "局域网同步每十次启动触发版本清理（Syncthing Android 66cfe60e）",
        body: [
            "- 参考 Syncthing Android 66cfe60e（feat(RestApi): Trigger versioning cleanup every 10th app start to save resources）：插件启动时持久化递增启动计数（超过 JS 安全整数时回卷为 1），仅第 10 次启动对启用内建版本器（simple/trashcan/staggered）的局域网同步任务强制清理过期版本、删除过期归档与空版本目录，并刷新空闲清理时间戳",
            "- 非第 10 次启动不扫描版本目录；none/external 任务不参与；手动清空历史版本、恢复历史版本与既有空闲版本清理行为保持不变；不新增或迁移界面入口",
            "- 新增 lanSyncStartupVersionCleanup0652ForTest() 4 项自检与 lanSyncStartupVersionCleanup0652ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.651",
        title: "局域网同步对端删除优先冲突选项（Syncthing 7c07610ab）",
        body: [
            "- 参考 Syncthing 7c07610ab（fix: allow deleted files to win conflict resolution）：双向局域网同步任务新增任务级「对端删除在冲突中获胜（本机修改另存副本）」开关（deleteConflictWins，默认关闭，保持既有「推送本机修改重建对端」安全边界）",
            "- 开启后，「对端已删除 + 本机已修改」按删除↔修改冲突处理：同步预览列为冲突；默认删除获胜，本机原路径删除但修改版本先另存为冲突副本（已是冲突副本不再套娃），并写入删除墓碑；逐项选择跳过/保留本机（重建对端）照常生效；仅推送方向不自动删本机",
            "- 任务对话框「文件夹行为」新增对应复选框（仅新增，不迁移既有入口）；新增 lanSyncDeleteConflictWins0651ForTest() 7 项自检与 lanSyncDeleteConflictWins0651ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.650",
        title: "局域网同步任务编辑保留未编辑字段（Syncthing e4d08b336）",
        body: [
            "- 参考 Syncthing e4d08b336（fix(config): remove extraneous defaults setting while unmarshalling folder options）：局域网同步任务对话框保存编辑时，以既有任务对象为基底再应用表单补丁，保留编辑器未展示或未覆盖的字段（如 collabPollMs、xattrFilter 及未来新增字段），仅覆盖表单负责的字段与用户显式清空项",
            "- 修复编辑既有任务名称、规则等表单字段后，任务中隐藏配置被重置为默认值或丢失的问题；新增任务与显式清空字段行为保持不变；合并函数不修改原任务与补丁对象",
            "- 新增 mergeLanSyncTaskEdits()、lanSyncTaskEdit0650ForTest() 4 项自检（保留未列字段、显式 undefined 清空、不修改入参、新任务仅用补丁）与 lanSyncTaskEdit0650ForTestHook()；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.649",
        title: "局域网同步属主相等判定放宽（Syncthing 0b0b2143e）",
        body: [
            "- 参考 Syncthing 0b0b2143e（slightly loosen/correct ownership comparison criteria）：属主/属组相等判定改为 uid 与 gid 同时相等，或 ownerName 与 groupName 同时相等且非空，即视为同一属主；解决两端 Name→UID 映射不同时扫描/Receive Only 因名称与数字 ID 无法同时匹配而反复判定文件变化、误报本地新增的问题",
            "- 写入/发送属主行为不变，仅统一既有本地/远端文件与基线的属主变化判定及依赖该判定的文件等价、冲突与同步收尾比较；空名称不作为相等依据；旧版或外部负载只携带部分字段时仍退回严格字段一致，保持兼容",
            "- 新增 lanSyncOwnership0649ForTest() 6 项自检（ID 匹配忽略名称差异、名称匹配忽略 ID 差异、缺失名称、仅完整名称、全不同与空负载、部分字段兼容），由 lanSyncOwnership0649ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.648",
        title: "局域网同步引入清单不暴露不受信任设备（Syncthing 932b4ce9b）",
        body: [
            "- 参考 Syncthing 932b4ce9b（don't announce untrusted devices to other devices）：引入者导出清单跳过 untrusted 链路，不携带其名称、地址、令牌、分组、忽略目录等任何字段，避免引入者功能把不受信任设备传播给其他设备",
            "- 合并引入清单时跳过旧版对端可能发来的 untrusted 条目并计入 skipped，不再自动新增不受信任链路；更新既有自动引入链路时保留本机手工标记的 untrusted 且不自动开启 autoAcceptFolders；旧版已自动引入且清单不再列出（且未开启保留引入设备）的不受信任链路按原有清理规则移除",
            "- 更新 lanSyncIntroducer0647ForTest 期望并新增 lanSyncIntroducerUntrusted0648ForTest() 4 项自检（导出隐藏、导入跳过、保留本地不受信任、清理旧版自动引入不受信任链路），由 lanSyncIntroducerUntrusted0648ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.647",
        title: "局域网同步设备级引入者与自动引入链路（DeviceConfiguration.Introducer / SkipIntroductionRemovals / IntroducedBy）",
        body: [
            "- 参考 Syncthing DeviceConfiguration.Introducer / SkipIntroductionRemovals / IntroducedBy 与 lib/model 的设备引入语义：连接方式新增 introducer、skipIntroductionRemovals、introducedBy、introducedFromId；不受信任设备自动关闭并禁止开启 introducer/skipIntroductionRemovals",
            "- 开启 introducer 且已认证对端命中时，/api/lan-sync/ping 响应附带 introductions 清单（本机其他电脑端链路，排除自身与手机端，不受信任项清 autoAcceptFolders）；同步任务 ping 后自动新增/更新/移除引入链路（role=server、port 留空、autoName=false、intro-<fnvHash> 稳定 id，同配对/同令牌/同端点或非法项跳过），引入清单缺失时按 skipIntroductionRemovals 保留或移除",
            "- 连接方式对话框新增「引入者设备」「保留引入设备」复选框与列表「引入者设备 / + 引入者」「保留引入设备 / + 保留引入」「由「…」引入」点击切换；诊断摘要与 JSON 导出展示引入者/保留引入/自动引入数量与字段；新增 lanSyncIntroducer0647ForTest() 5 项自检（字段往返、清单导出与入站匹配、新增/更新/移除、保留引入设备、非法/重复/不受信任拒绝），由 lanSyncIntroducer0647ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.646",
        title: "局域网同步设备级自动接受共享目录与忽略目录（DeviceConfiguration.AutoAcceptFolders / IgnoredFolders）",
        body: [
            "- 参考 Syncthing DeviceConfiguration.AutoAcceptFolders / DeviceConfiguration.IgnoredFolders 与 lib/model 的自动接受目录语义：连接方式新增 autoAcceptFolders 与 ignoredFolders（rootId 列表，逗号或空白分隔、去重保序、最多 128 条、拒绝路径分隔符/控制字符）",
            "- 已认证对端请求本机不存在的共享根时：命中 ignoredFolders 的目录不自动接受也不记待确认；命中 autoAcceptFolders（且非不受信任设备）的连接方式自动在默认接收目录建立共享根 data/storage/siyuan-virtual-tree/lan-auto-accept/<安全目录段> 并立即接受访问；不受信任设备与自动接受互斥（按 Syncthing prepare 语义自动关闭自动接受）",
            "- 连接方式对话框新增「忽略共享目录 rootId」输入、「自动接受共享目录」复选框与列表点击编辑/切换（非法忽略目录拒绝保存、留空清除）；诊断摘要与 JSON 导出展示自动接受/忽略目录数量与入站统计；新增 lanSyncAutoAcceptFolders0646ForTest() 4 项自检（字段往返、不受信任互斥、入站动作解析、安全目录段），由 lanSyncAutoAcceptFolders0646ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.645",
        title: "局域网同步设备级允许网络（DeviceConfiguration.AllowedNetworks）",
        body: [
            "- 参考 Syncthing DeviceConfiguration.AllowedNetworks / connections.IsAllowedNetwork：连接方式新增 allowedNetworks 规则列表（CIDR/IP，! 开头拒绝，逗号或空白分隔，按顺序首个命中生效，空表示不限制）",
            "- 出站同步/预演在联网前按连接方式允许网络与任务级 allowedRemoteNets 取交集校验对端地址，主机名解析逐地址匹配，IP 字面量不依赖 Node DNS；服务端入站按配对 id（无配对头时回退令牌）命中的连接方式规则校验来源 IP，未命中返回 403 并计入拒绝次数",
            "- 连接方式对话框新增表单「允许网络 CIDR」输入与列表「允许网络 N 条 / + 允许网络」点击编辑（非法规则拒绝保存、规范化网络与前缀）；诊断摘要与 JSON 导出展示设备级允许网络数量与规则；新增 lanSyncAllowedNetworks0645ForTest() 5 项自检（字段往返、首命中规则、任务/入站规则组、出站守卫、入站规则查找），由 lanSyncAllowedNetworks0645ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.644",
        title: "局域网同步不受信任设备链路（DeviceConfiguration.Untrusted）",
        body: [
            "- 参考 Syncthing DeviceConfiguration.Untrusted / ensureNoUntrustedTrustingSharing / ccCheckEncryption：连接方式新增 untrusted 标记；命中不受信任设备（含同 pairId 配对组）的任务必须为「接收端加密目录」，或填写加密密码并选择「仅推送」",
            "- 连接方式对话框新增「不受信任设备（仅允许加密发送或接收端加密目录）」复选框与列表「+ 不受信任 / 不受信任·仅加密」切换；设为不受信任前检查现有任务，存在未加密任务时拒绝并列出任务名；任务对话框保存前校验并提示冲突任务；同步/预演运行前守卫，自动/实时同步条件跳过冲突任务",
            "- 任务列表摘要、诊断摘要与 JSON 导出展示「不受信任设备」状态；新增 lanSyncUntrustedLink0644ForTest() 5 项自检（连接方式字段往返、任务允许规则、配对组匹配与冲突、批量校验、运行/预演守卫），由 lanSyncUntrustedLink0644ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.643",
        title: "局域网同步接收端加密镜像（FolderTypeReceiveEncrypted / EncryptionPassword）",
        body: [
            "- 参考 Syncthing FolderTypeReceiveEncrypted / EncryptionPassword：任务字段新增 folderEncryptionPassword（受信任端加密密码）与 receiveEncrypted（对端仅存密文的接收端加密目录标记）；接收端拒绝本机读取/主动同步，受信任端只能「仅推送」",
            "- 加密格式：PBKDF2-HMAC-SHA256（100000 次，任务 id 盐）派生 256-bit 密钥；文件按 4 MiB 明文块独立 AES-256-GCM 加密（每块 12 字节随机 nonce + 16 字节标签，AAD 绑定路径与块号）；相对路径经 HMAC-SHA256 映射为 32 位十六进制 id，远端仅保存 .lanenc/index.enc 加密索引与 .lanenc/files/<id>.bin 密文",
            "- RemoteFs 加密包装层支持整文件写入、4 MiB 对齐分片续传上传（uploadOffset / writeRange 明文↔密文偏移映射）、分片流式拉取与跨块 readRange、stat/remove 与加密索引更新；错误密码读取索引明确报错且不覆盖远端；任务对话框「文件夹行为」新增「接收端加密目录」复选框与加密密码输入框（互斥），任务摘要、诊断摘要与 JSON 导出展示状态（不导出密码）",
            "- 新增 lanSyncFolderEncrypt0643ForTest() 8 项自检（任务字段往返、PBKDF2/AES-GCM 加解密与篡改/AAD/错误密钥拒绝、接收端/方向守卫、密文镜像推送无明文、拉回逐字节一致含 8MiB+ 流式拉取、错误密码拒绝、跨块 readRange、stat/remove 与索引更新），由 lanSyncFolderEncrypt0643ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.642",
        title: "局域网同步块索引与跨文件夹块复用（BlockIndexing / CrossFolderBlockReuse）",
        body: [
            "- 参考 Syncthing FolderConfiguration.BlockIndexing / CrossFolderBlockReuse 与 protocol.BlockSize（128 KiB 起按 DesiredPerFileBlocks=2000 翻倍，上限 16 MiB）：任务级 blockIndexing、crossFolderBlockReuse 默认 true；关闭 blockIndexing 时丢弃/不建立块索引并回退现有分片拉取",
            "- 拉取超过 8 MiB 的大文件时经对端 /api/lan-sync/blocks 或 agent blocks 能力获取块规划，优先复用本机旧版本同路径块、同任务块索引，再按 id != 当前任务 && 另一任务 blockIndexing && 另一任务 crossFolderBlockReuse 复用其他任务块索引；命中块校验 SHA-256 后本地落盘，未命中块合并不超过 4 MiB 连续区间向对端拉取，旧对端无接口自动回退",
            "- 块索引存入本机 lan-sync-block-index.json（全量重置/清空基线同步清理，拉取完成写入远端块规划）；任务对话框「文件夹行为」新增「块索引」「跨文件夹块复用」复选框，任务摘要、诊断摘要与 JSON 导出展示，同步报告新增 blockReuse 统计（files/reusedBlocks/sameFileBlocks/sameFolderBlocks/crossFolderBlocks/reusedBytes/fetchedBytes）",
            "- 新增 lanSyncBlockIndex0642ForTest() 8 项自检（块大小与元数据规范化、任务配置往返、同文件块复用拉取、关闭 BlockIndexing 回退、关闭跨文件夹块复用仍同文件复用、跨文件夹来源优先级与过期过滤、桌面端跨文件夹块复用集成），由 lanSyncBlockIndex0642ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.641",
        title: "局域网同步拉取文件并发（Copiers）",
        body: [
            "- 参考 Syncthing FolderConfiguration.Copiers 与 folder_sendrecv.go 的 defaultCopiers=2、Copiers=min(Copiers, 2×NumCPU) 语义：任务级 copiers（空/0/负数/非法回退 0=自动，默认 2 路；正数向下取整，输入上限 256，运行时按 2×CPU 核数封顶）",
            "- 显式 copiers 覆盖拉取侧文件并发；未配置 copiers 时兼容旧任务 maxConcurrentWrites，否则按 Syncthing 默认 Copiers=2；推送并发仍由 maxConcurrentWrites 控制；拉取内存仍受 PullerMaxPendingKiB 预算约束",
            "- 任务对话框「最大并发写入」后新增「拉取文件并发」数字输入（空/0=自动 2 路，1~256）；任务列表摘要显示「复制 N 路」，诊断摘要与 JSON 导出展示 copiers 与 copiersLabel（Copiers）",
            "- 新增 lanSyncCopiers0641ForTest() 6 项自检（规范化与解析、并发优先级、任务配置往返、默认 2 路实际拉取并发峰值、显式 Copiers 覆盖 maxConcurrentWrites、旧 maxConcurrentWrites 兼容），由 lanSyncCopiers0641ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.640",
        title: "局域网同步扫描哈希并发（Hashers）",
        body: [
            "- 参考 Syncthing FolderConfiguration.Hashers / model.numHashers 语义：任务级 hashers（空/0/负数/非法回退 0=自动；正数向下取整，上限 64；实际协程数不超过本轮待哈希文件数）；自动值在 Windows/Android/移动端取 CPU 核数 1/4，其余平台取 1/2，均至少 1",
            "- 桌面原生、内核与共享存储三种扫描后端的哈希阶段统一改用哈希协程池 runLanScanHashPool 并发领取待哈希小文件；哈希结果仍按原遍历顺序写入清单，取消后不再领取新任务；内核/共享存储原有的固定 6/4 路上限改为遵循 Hashers 配置",
            "- 任务对话框「扫描进度间隔秒」后新增「扫描哈希并发」数字输入（空/0=自动，1~64）；任务列表摘要显示「哈希 N 路」，诊断摘要与 JSON 导出展示 hashers 与 hashersLabel（Hashers）",
            "- 新增 lanSyncHashers0640ForTest() 7 项自检（规范化与标签、指定/自动协程数解析、协程池并发上限与全部处理、取消后不再领取、任务配置往返、runThreeWaySync 透传扫描选项、桌面原生扫描指定与自动并发下 SHA-256 一致），由 lanSyncHashers0640ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.639",
        title: "局域网同步分片并行拉取连接数（NumConnections）",
        body: [
            "- 参考 Syncthing DeviceConfiguration.NumConnections 语义：任务级 numConnections（空/0/负数回退 1；1~8，超过 8 封顶），默认 1 保持既有单路顺序与旧任务兼容；大于 1 时按块拉取顺序并发请求分片，收齐整窗后仍按偏移升序写入 .lansync-part，保持断点续传、全零分片、短分片丢弃重试与文件变更校验语义",
            "- 流式拉取窗口扩大为 max(块拉取顺序窗口 1/4, numConnections)，最多 numConnections 个并发工作协程按重排顺序领取 remote.readRange 请求；任一请求失败立即停止领取新分片并等待在途请求结束后抛出错误；仍走接收限速器与重试包装，并行内存窗口最高约 32MB（8 路 × 4MB，与默认拉取待写入预算一致）",
            "- 任务对话框「块拉取顺序」后新增「分片并行连接」数字输入（1~8，留空为 1）；任务列表摘要显示「并行 N 路」，诊断摘要与 JSON 导出展示 numConnections 与 numConnectionsLabel（NumConnections）",
            "- 新增 lanSyncNumConnections0639ForTest() 6 项自检（规范化与标签、任务配置解析/序列化往返、并行 inOrder 并发数与顺序落盘、并行 standard 重排请求与并发上限、默认单路保持顺序、超限封顶 8 路），由 lanSyncNumConnections0639ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.638",
        title: "局域网同步块拉取顺序（BlockPullOrder）",
        body: [
            "- 参考 Syncthing FolderConfiguration.BlockPullOrder 与 blockpullreorderer.go 语义：任务级 blockPullOrder（inOrder 默认 / standard / random），inOrder 保持既有按偏移顺序拉取；standard 按设备数把待拉取分片分块、本机设备序号对应块优先、其余块整体随机（块内保持顺序）；random 做 Fisher-Yates 洗牌",
            "- 流式拉取按 4 个分片一窗构造待拉取分片，经 lanSyncReorderBlockPull 重排后按重排顺序请求 remote.readRange，收齐窗口后仍按偏移升序追加 .lansync-part（窗口最多约 16MB 内存），保持全零分片、短分片丢弃重试与断点续传语义",
            "- 任务对话框「传输顺序」后新增「块拉取顺序」下拉（按偏移顺序/标准/随机）；任务列表摘要显示「块顺序 标准/随机」，诊断摘要与 JSON 导出展示 blockPullOrder（BlockPullOrder）",
            "- 新增 lanSyncBlockPullOrder0638ForTest() 5 项自检（规范化与标签、重排规则与边界、任务配置解析/序列化往返、inOrder 顺序请求与落盘、standard 窗口请求重排但升序落盘），由 lanSyncBlockPullOrder0638ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.637",
        title: "局域网同步忽略权限位（IgnorePerms）",
        body: [
            "- 参考 Syncthing FolderConfiguration.IgnorePerms 与 protocol.FileInfo.NoPermissions 语义：任务级 ignorePermissions 开关（默认关闭）开启后扫描结果与对端清单都不携带 POSIX 权限位，权限位差异不参与三方比对与基线，推送/拉取/接收均不发送、不应用权限位，本机保持现有权限；权限位同步仅桌面原生 Linux/macOS 生效，Windows、移动端与不支持 chmod 的环境自动忽略",
            "- 服务端 /list、/stat、/write、/write-bin 与设备隧道 agent list/stat/write/writeFinish 按任务配置过滤或忽略权限位；SyncWriteOptions.ignorePermissions 使原生写盘跳过 chmod 且提交结果不返回权限位",
            "- 任务对话框「文件夹行为」新增「忽略权限位（不比较、不同步、不应用远端权限）」勾选；任务列表摘要显示「忽略权限」，诊断摘要与 JSON 导出展示 ignorePermissions（IgnorePerms）",
            "- 新增 lanSyncIgnorePerms0637ForTest() 5 项自检（有效权限与 chmod 空操作、任务配置解析/序列化往返、推送省略权限、拉取不应用权限且基线不记录、仅权限变化不触发同步），由 lanSyncIgnorePerms0637ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.636",
        title: "局域网同步全零分片零传输与稀疏落盘",
        body: [
            "- 参考 Syncthing FolderConfiguration.DisableSparseFiles、protocol.BlockInfo.IsEmpty 与 folder_sendrecv.go 全零块跳过写盘语义：分片读取新增显式协商（新版客户端 /read、/read-bin 与设备隧道 agent readRange 携带 zero=1 / zeroOk:true），服务端仅在协商且分片非空且全零时省略负载，保留逻辑 size/total/mtime/offset/eof；旧客户端不协商仍收到完整字节，新客户端兼容旧服务端无 zero 标记的响应，zero 标记必须为真、逻辑长度大于 0 且实际无负载才认作全零分片",
            "- 拉取全零分片不要求 dataBase64，不计入接收限速额度；原生桌面 appendZeroPart 默认扩展分片临时文件长度留空（POSIX 稀疏文件，Windows/不支持时自动回退写零），更长旧断点按 offset 截断后再扩展；共享/移动后端按 1MB 分块写零兼容；任务级 disableSparseFiles 开关（默认关闭）开启时强制写入零字节",
            "- 任务对话框「文件夹行为」新增「禁用稀疏文件（全零分片强制写零）」勾选；任务列表摘要显示「禁用稀疏文件」，诊断摘要与 JSON 导出展示 disableSparseFiles（DisableSparseFiles）；全零分片传输日志标注省略传输与数量",
            "- 新增 lanSyncSparseZero0636ForTest() 5 项自检（全零检测与协商、JSON/二进制零响应构造、客户端零响应校验、原生稀疏/强制写零/截断对齐实盘、runThreeWaySync 全零拉取传参与断点续传偏移），由 lanSyncSparseZero0636ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.635",
        title: "局域网同步扩展属性（xattr）同步",
        body: [
            "- 参考 Syncthing FolderConfiguration.SyncXattrs / SendXattrs / XattrFilter、ScanXattrs = SendXattrs || SyncXattrs、IgnoreXattrs = !SyncXattrs、xattrsEqual 与 basicfs_xattr_unix.go 的 GetXattr / SetXattr 语义：新增任务级开关 syncXattrs 与 sendXattrs（默认关闭），任务对话框新增「扩展属性」两项勾选，任务列表摘要与诊断导出同步展示",
            "- 扫描本机文件时在 sendXattrs 或 syncXattrs 开启下采集 POSIX 扩展属性（Linux getfattr / macOS xattr），按任务 xattrFilter 过滤并限制单条 1024 字节、总计 4096 字节；entries 为空默认允许全部，否则按顺序首次 glob 匹配决定允许/拒绝，未匹配默认拒绝；/list、/stat、/write、/write-finish、/write-bin 与设备隧道 agent 的 list/stat/write/writeFinish 全链路严格校验、透传并回读 xattrs（分片上传仅最后一片携带）",
            "- 接收端仅在 syncXattrs 开启时应用远端属性集合：移除受允许但不在新集合中的旧属性，仅对新增或值变化的属性写入，相同值跳过，空数组清空受允许属性，未允许的既有属性保持不变；未开启 SyncXattrs 时忽略对端扩展属性，不写入基线也不触发变更",
            "- 基线记录 localXattrs / remoteXattrs，两侧均已知且变化时纳入三方变更判定；Windows、移动端、缺少原生扩展属性命令或写入失败时自动忽略，不影响内容同步",
            "- 新增 lanSyncCrossXattrs0635ForTest() 9 项纯逻辑自检（规范化/严格解析、过滤器 glob 与大小限制、空值相等与变化判定、getfattr/macOS xattr 输出解析、后端增删改跳过与拒绝项保留、空集合清理与失败降级、扫描过滤与平台门控、/list 严格校验、隧道 writeFinish 与 query 解析），由 lanSyncCrossXattrs0635ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.634",
        title: "局域网同步跨设备属主/属组元数据同步",
        body: [
            "- 参考 Syncthing FolderConfiguration.SyncOwnership / SendOwnership、ScanOwnership = SendOwnership || SyncOwnership、IgnoreOwnership = !SyncOwnership && !SendOwnership 与 folder_sendrecv_unix.go 的 syncOwnership / copyOwnershipFromParent 优先级：新增任务级开关 syncOwnership 与 sendOwnership（默认关闭），任务对话框新增「跨设备属主」两项勾选，任务列表摘要与诊断导出同步展示",
            "- 扫描本机文件时在 sendOwnership 或 syncOwnership 开启下采集 POSIX uid/gid 并按 /etc/passwd、/etc/group（60 秒缓存）补齐用户名/组名（0 无名称时记为 root）；/list、/stat、/write、/write-bin 与设备隧道 agent 的 list/stat/write/writeBlock/writeFinish 全链路严格校验、透传并回读展示 ownership",
            "- 接收端仅在 syncOwnership 开启时按 OwnerName/GroupName 优先、数值 UID/GID 回退 best-effort chown；SyncOwnership 与 CopyOwnershipFromParent 同时开启时 SyncOwnership 优先并屏蔽父目录继承；未开启 SyncOwnership 时忽略对端属主，不写入基线也不触发变更",
            "- 基线记录 localOwnership / remoteOwnership，两侧均已知且变化时纳入三方变更判定；Windows、移动端、权限不足或 chown 失败时自动忽略，不影响内容同步",
            "- 新增 lanSyncCrossOwnership0634ForTest() 9 项纯逻辑自检（规范化、名称优先/数值回退、stat 采集、chown 应用、相同跳过与失败降级、变更判定、SyncOwnership 优先于父目录继承、/list 严格校验、隧道 writeFinish 与 query 解析），由 lanSyncCrossOwnership0634ForTestHook() 暴露；全部改动并入现有 src/，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.633",
        title: "局域网同步新建目录与文件继承父目录属主",
        body: [
            "- 参考 Syncthing FolderConfiguration.CopyOwnershipFromParent 与提交 ab9197487（mkdirAllWithOwnership / copyOwnershipFromParent）：新增任务级开关 copyOwnershipFromParent（默认关闭），任务对话框显示为「属主继承」勾选，任务列表摘要与诊断导出同步展示",
            "- 仅桌面原生 Linux/macOS 生效：开启后写入前创建缺失父目录时自顶向下逐级建目录，每建一级立即 chown 为当前父目录的 uid/gid 再建下一级；已存在目录不改属主，并发创建遇 EEXIST 保留已有目录属主",
            "- 落盘文件（整文件写入、分片续传、/api/lan-sync/write、/write-bin、协作合并写回与版本恢复）在落盘并应用权限位后 best-effort 对齐父目录属主；Windows、移动端、权限不足或 chown 失败时自动忽略，不影响内容同步",
            "- 新增 `lanSyncOwnership0633ForTest()` 9 项纯逻辑自检（平台门控、chown 调用、同属主跳过、失败降级、多层目录自顶向下继承、关闭开关递归创建不 chown、已有目录保留、并发 EEXIST 保留），由 `lanSyncOwnership0633ForTestHook()` 暴露",
            "- 跨设备所有权同步 Syncthing SyncOwnership / SendOwnership 仍不迁移；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.632",
        title: "局域网同步保留并同步 POSIX 文件权限位",
        body: [
            "- 参考 Syncthing 既有实现（FolderConfiguration.IgnorePerms、FileInfo.Permissions 与写盘 chmod）：桌面原生文件系统（Linux/macOS）扫描时采集文件 0o777 权限位，写入 /api/lan-sync/list、/stat 与隧道 list 清单",
            "- 远端清单解析严格校验权限位字段：缺省（旧对端/Windows/移动端）保持兼容，若携带则必须是 0..511 的整数；非法值给该路径记扫描错误并保留既有基线，不破坏其他条目",
            "- 推送与拉取均保留权限位：整文件写入、分片续传（JSON / 二进制直传）、agent 分块写入（/write-finish）都透传 permissions，落盘并校准 mtime 后 best-effort chmod；服务端写入响应回传实际权限位，拉取/推送成功后写入基线 localPermissions / remotePermissions",
            "- 基线两侧权限位都已知且发生变化时，按本机/远端变更参与三方比对（旧基线缺字段、Windows 与移动端不产生权限字段，不会触发误变更或整轮重传）；无 chmod 能力的文件系统/失败时仍按原逻辑完成内容同步",
            "- 新增 `lanSyncPermissions0632ForTest()` 9 项纯逻辑自检（权限规范化/区间/特殊位掩码/未知忽略/清单合法与非法值/隧道写完成透传），由 `lanSyncPermissions0632ForTestHook()` 暴露；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.631",
        title: "仅拉取本机改动与远端内容一致时自动并回基线",
        body: [
            "- 参考 Syncthing 既有提交 `d7df27a36`（fix(model): correctly handle receive-only changed directories，修复 #8004）：按本插件文件级同步引擎适配——仅拉取任务中，本机改动（如 mtime 变化或基线哈希不同）若校验后与远端/全局内容一致，不再永久计入「仅拉取本机变更」",
            "- 在 `src/api/lan-sync.ts` 的 `runThreeWaySync` 仅拉取保护分支前调用现有 `sameContentAcrossSides`：哈希一致走快路径，否则同大小且不超过 8 MiB 时读取两侧内容比较 sha256（每轮最多 120 项），并复核扫描后本机 stat 是否变化；一致时跳过并更新基线大小/本地与远端 mtime/可用哈希，不执行任何本地或远端文件写入/删除",
            "- 校验期间本机又发生变化（stale）本轮跳过并等待下一轮重扫；内容确实不同的本地修改仍按原逻辑保护并计入本机变更；本机单侧新增仍受保护；预览同步显示跳过原因但不持久化基线",
            "- 新增 `lanSyncReceiveOnlyReconcile0631ForTest()` 7 项自检，由 `lanSyncReceiveOnlyReconcile0631ForTestHook()` 汇总；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.630",
        title: "局域网同步与临时传送文件大小统一十进制单位",
        body: [
            "- 参考 LocalSend 既有提交 `fdec9196`（feat: change file size calculation to decimal）：文件大小展示改用十进制单位（1 KB = 1000 B、1 MB = 1000 KB、1 GB = 1000 MB），KB/MB/GB 固定一位小数，非法或负值按 0 B",
            "- 在 `src/utils/lan-links.ts` 新增共用 `formatLanFileSize`：同步完成度、文件索引与单文件详情、文件夹状态、待处理/对端还需/仅拉取本机变更、版本保留列表、运行历史、已忽略对端删除、未同步中心、侧栏摘要、收发监控，以及临时传送对话框/发送任务统一复用该实现，消除同一界面下临时传送十进制、同步面板二进制（1024）混用的问题",
            "- 配置上限与日志里的 MiB/MB 语义保持原样；原各 `format*Bytes` / `formatSize` 导出函数与界面入口保留并委托新共用实现",
            "- 新增 `lanFileSizeDecimal0630ForTest()` 11 项自检，由 `lanSyncFileSize0630ForTestHook()` 汇总；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.629",
        title: "待确认移除提示明确不忽略，令牌/连接串输入禁用自动填充",
        body: [
            "- 参考 Syncthing 既有提交 `3993f62be`（chore(gui): better describe when a pending folder/device notification will reappear）：Syncthing 待确认设备/共享目录通知上的「移除」说明此前较含糊，用户容易把它当成「忽略」；实际上移除只从当前待确认列表移出，对端再次连接/请求时通知会重新出现",
            "- 在 `src/components/lan-sync-pending-dialog.ts` 明确设备/共享目录「移除」按钮的 title 与 aria-label，底部说明与点击后的提示同步说明「仅移出当前待确认列表，不加入忽略列表，对端再次访问/请求时会重新出现」；「清空待确认」确认文案同步说明不修改已忽略列表、对端再次访问会重新进入待确认列表；保留原「移除」「忽略」「取消忽略」「全部取消忽略」「清空待确认」入口不变",
            "- 参考 Syncthing 既有提交 `ab9b11749`（fix(gui): disable autocomplete for folder password）：任务对话框「连接串」「对端令牌」输入框增加 `autocomplete=off`、`autocorrect=off`、`autocapitalize=off`、`spellcheck=false`，设置页「同步令牌」「隧道令牌」经 `hardenLanSecretInputAutofill` 设置同样属性，避免敏感令牌被浏览器自动填充、记入表单历史或交给拼写辅助",
            "- 新增 `lanPendingDismissUi0629ForTest()` 8 项与 `lanSecretAutofill0629ForTest()` 6 项自检，由 `lanSyncUi0629ForTestHook()` 汇总；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.628",
        title: "仅拉取还原本地更改按钮状态：忙碌或无本机保护改动时禁用并说明",
        body: [
            "- 参考 Syncthing 既有提交 `c8c38f735`（fix(gui): show revert buttons only when folder is idle (fixes #10191) (#10212)）：Syncthing 仅在 Receive Only 文件夹已存在本机改动且处于空闲可操作状态（outofsync/faileditems/localadditions）时显示 Revert Local Changes，避免同步进行中或无改动可还原时反复点击没有可见结果",
            "- 在 `src/components/lan-sync-dialog.ts` 新增 `resolveLanSyncRevertAction`：仅拉取任务的「还原本地更改」按钮仅在任务空闲（非同步中、无其他操作、非暂停）且最近一次同步/预览摘要中 `localChanges + localAdditions + localDeletions > 0` 时启用；同步中、其他任务操作中、已暂停或未检测到仅拉取保护改动时按既有习惯保留按钮入口但禁用，并通过动态 title、`data-revert-reason` 与 `aria-disabled` 说明原因；同步/预览完成后状态事件会即时刷新按钮，成功后摘要归零自动恢复禁用",
            "- 新增 `lanSyncRevertAction0628ForTestHook()` 10 项自检（空闲且有保护改动可还原、零改动/缺少摘要禁用、运行中/其他任务操作/暂停分别禁用、无任务禁用、双向与仅推送隐藏、负数/NaN/小数计数清洗、单项删除可还原）；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.627",
        title: "同步收尾完成态判定：失败项与断点不再显示已同步",
        body: [
            "- 参考 Syncthing 既有提交 `f57e92c20`（chore: tweak pull retry logic (#10491)）：Syncthing 只有在 `changed == 0 && pullErrNum == 0` 时才把本轮 pull 视为成功；本插件此前在收尾校验未通过、推送/拉取/删除失败项、断点未续完或时间片用尽时仍显示「同步完成」，自动/实时同步还会更新上次成功时间并通知对端已同步",
            "- 在 `src/api/lan-sync.ts` 新增 `countLanSyncReportFailures`、`isLanSyncReportCompleteSuccess` 与 `summarizeLanSyncReportCompletion` 统一完成态与文案：校验未通过→同步未完成：N 个文件校验未通过；推送/拉取/删除失败→同步未完成：N 个文件同步失败；断点未续完→同步未完成：部分文件保留断点，待续传；时间片用尽→本轮完成 N 个文件,自动续跑…；容量超限/云盘跳过等正常跳过仍算完成；进程中与后台守护进程任务行、侧栏状态、历史摘要、状态栏及对端回传消息统一按失败项/校验/断点/续跑显示警告，不再一律显示「已同步/同步完成」",
            "- 自动同步仅在本轮真正成功收尾时更新上次成功时间并清空失败退避，非取消且非时间片续跑的未完成轮次累计失败退避；实时同步在校验失败或断点时抛错进入失败重试且不更新上次成功时间；仅真正成功收尾时才向对端回传「已同步」。新增 `lanSyncCompletion0627ForTestHook()` 9 项自检（干净成功、校验失败/推送失败不算成功、容量跳过仍成功、时间片/断点/取消/预览不算成功、失败项按路径去重）；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.626",
        title: "守护进程日志超限常量内存保留尾部",
        body: [
            "- 参考 Syncthing Android 既有提交 `b29ca0e3`（SyncthingRunnable: Truncate log file in constant memory）：后台守护进程 `daemon.log` 超过 2MB 时不再用 `writeFileSync(..., \"\")` 整文件清空导致近期同步/后台日志全部丢失，改为只保留文件尾部约 1MB 的完整行",
            "- 新增公共函数 `trimLogFileTailConstantMemory(filePath, opts)`（位于 `src/api/lan-sync-events.ts`）：从尾部候选起点向后按 64 KiB 分块扫描换行，丢弃被截断的半行，保留其后完整行；再按 64 KiB 分块复制到同目录临时文件并关闭句柄后原子替换原文件，内存占用始终只有单个 chunk，不把整个日志读入内存；无换行超长单行回退为保留最后 keepBytes 字节避免裁成空文件；裁剪失败时 `src/daemon/main.ts` 仍退回原有清空兜底保证体积有界",
            "- 新增 `lanDaemonLogTail0626ForTestHook()` 8 项自检（`below_threshold_untouched`、`exactly_max_untouched`、`keeps_tail_full_lines`、`constant_memory_chunks`、`idempotent_second_call`、`giant_single_line_keeps_tail_bytes`、`missing_file_safe`、`no_temp_left`）；全部改动并入现有 `src/api/lan-sync-events.ts`、`src/daemon/main.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.625",
        title: "临时传送列表刷新保持滚动位置",
        body: [
            "- 参考 LocalSend 既有提交 `2733c962`（fix: receive tab jumps at the beginning）：临时传送对话框的待接收/接收中列表（`.syfe-lantemp__transfers`）、接收历史（`.syfe-lantemp__histlist`）与发送文件清单（`.syfe-lantemp__paths`）在轮询刷新、新请求插入、进度文字变化、状态切换或列表清空重绘时保留用户当前滚动位置，不再把正在查看列表的用户跳回顶部；列表为空的分支同样保持滚动状态",
            "- 新增公共函数 `replaceHtmlPreservingScroll(el, html)`：替换 `innerHTML` 前记录 `scrollTop` 与 `scrollLeft`，替换后恢复原位置；内容变短、滚动范围变小时自动夹取到新的最大值；原位置为 0 时继续停留在顶部；空元素安全忽略。输入框聚焦时跳过强制重绘的既有保护保持不变，已选清单缩略图回退绑定仍作用于替换后的节点",
            "- 新增 `lanTempScrollPreserve0625ForTestHook()` 6 项自检（`vertical_preserved`、`horizontal_preserved`、`html_replaced`、`clamped_when_shrunk`、`top_stays_top`、`null_safe`）；配合桌面与安卓模拟器 CDP 实测真实打开接收页、注入多条待接收请求后滚动列表并触发新请求重绘，校验滚动位置保持不变；全部改动并入现有 `src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.624",
        title: "点击收藏先预填编辑弹窗、取消收藏二次确认",
        body: [
            "- 参考 LocalSend 既有提交 `f39ee29b`（feat: confirm on favorite tap）：点击未收藏设备的收藏按钮不再直接写入收藏，而是打开已用发现的设备信息预填名称、地址与端口的收藏编辑弹窗（`openLanFavoriteEditDialog({prefill})`），保存后才加入收藏；取消关闭不改动收藏，也不重新探测网络",
            "- 预填保存可修改名称/地址/端口，设备 ID、协议、协议对应的临时令牌、PIN 要求、HTTPS 与证书指纹、版本、最近在线时间一并保留；连接码/临时令牌输入框不回显真实令牌，占位提示「已保留当前设备临时令牌（留空即沿用）」，留空沿用原令牌；改动名称时标记 `customAlias: true`，未改名继续保持自动别名刷新；未收藏设备在发现记录弹窗、在线设备行与离线最近设备行点击收藏均走同一预填路径",
            "- 点击已收藏设备（发现记录弹窗、在线/离线设备行、收藏列表行）先弹出 `openLanTempConfirmDialog(favoriteRemove)` 二次确认（标题「取消收藏设备」、确认「取消收藏」、取消「保留」），取消确认保持原收藏；确认后移除并刷新，在线设备同时清理 `tempSenderId` 对应别名收藏；编辑收藏弹窗内「取消收藏」删除按钮复用同一确认弹窗，取消时编辑弹窗保持打开，确认后关闭编辑弹窗并刷新",
            "- 新增 `buildLanDiscoveryFavoritePrefill`（发现记录优先取最佳通道 host/port，LocalSend 无端口回退 53317，保留证书指纹/版本/最近观察时间）、`buildLanFavoritePrefillFromPeer`（在线设备保留 `tempEnabled` 时的临时令牌、senderId、PIN 要求、协议、HTTPS/证书指纹与版本）及 `openLanDeviceDiscoveryDialogWithFavorites` 宿主包装；新增 `lanFavoritePrefillDialogOpenForTest`、`lanDiscoveryFavoritePrefillForTest`、`lanFavoritePeerPrefillForTest` 测试钩子，配合既有发现面板/收藏弹窗/确认弹窗快照覆盖完整链路；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-device-discovery-dialog.ts`、`src/components/lan-sync-temp-dialog.ts`、`src/dock/lan-devices-dock.ts`、`src/styles/lan-sync-extra.scss` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.623",
        title: "LocalSend v2 已完成文件幂等重传复用原保存路径",
        body: [
            "- 参考 LocalSend 既有提交 `c493a4fa`（reopen file instead of deleting and creating）：LocalSend v2 接收端为每个已完成文件记录首次保存目标（包含同名冲突自动改名生成的 `(1)` 等路径）；同一会话、同一 fileId 在文件完成后带合法令牌与来源再次上传（响应丢失或发送端幂等重试）时，重新写入该原目标并返回 200，不再返回 403 或生成 `(2)` 副本，`savedFiles`、接收历史、已接收字节与会话终态保持不变",
            "- 多文件会话中其他文件仍在上传时也允许对已完成文件幂等重传；重传遇到连接中断、长度不符或 SHA-256 不匹配时只清理本次暂存，不改写已完成状态、错误信息与首次已保存文件（校验不匹配固定返回终态 422 / attempt=3 / maxAttempts=3，避免发送端无限重试）；原保存目标被手工删除后重传会按原路径重新落盘；无效令牌、已跳过文件、已取消/失败会话仍按原规则拒绝",
            "- 新增 `lanTempDuplicateUpload0623ForTest` / `lanTempDuplicateUpload0623ForTestHook()` 9 项真实本地 HTTP 服务自检（直接挂接 `handleLocalSendRequest`）：`prepare_and_first_upload`、`completed_retry_reuses_numbered_target`、`invalid_token_still_rejected_after_complete`、`failed_retry_keeps_completed_file`、`completed_retry_remains_available_after_failed_attempt`、`done_file_retry_while_session_receiving`、`multi_file_final_retry_keeps_state_and_count`、`checksum_mismatch_retry_preserves_original`、`completed_retry_recreates_missing_target`；全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.622",
        title: "临时传送取消立即中断请求并通知对端清理会话",
        body: [
            "- 参考 LocalSend 既有提交 `e05d12a9`（stop a send session that was cancelled while prepare-upload was answering）、`84b17d4b`（let cancellation interrupt reading prepare-upload and upload responses）与 `0b4639ad`（remove the file of an upload that did not complete）：私有临时传送协议（插件间直传）的 HTTP 请求补齐取消信号支持，取消发送后不再等到 20 秒/120 秒请求超时或 600ms 轮询睡眠结束，而是立即中断在途状态查询、分片上传与退避等待",
            "- offer 请求在途时取消会先给已到达的响应 500ms 宽限期，拿到对端会话编号后立即 POST 通知对端取消，避免对端留下孤立待接收会话；取消发生在等待确认或分片上传阶段时，中断请求后统一 best-effort 通知对端清理会话与未完成暂存分片，并保留 AbortError 让界面按“已取消”收尾；普通上传失败仍保留原始错误并通知对端清理",
            "- 新增 `tempAbortError`、`tempWaitAbortable`、`tempRequest` 第 6 个 `signal` 参数与 `lanTempCancel0622ForTest` 6 项真实本地 HTTP 桩自检（`offer_abort_cancels_remote_session`、`upload_abort_interrupts_request_and_cancels`、`pending_wait_abort_cancels_and_stops_sleep`、`offer_hang_aborts_after_grace`、`pre_aborted_signal_rejects_immediately`、`upload_failure_preserves_error_and_cancels`）及 `src/index.ts` 的 `lanTempCancel0622ForTestHook`；全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.621",
        title: "临时传送发送与共享下载进度按 50 次/秒节流",
        body: [
            "- 参考 LocalSend 既有提交 `02e478ec`（throttle updates）与 `22d6f2b7`（50 updates per second）：临时传送发送进度（本地协议与第三方互传 v2 两路并发上传、文本/剪贴板虚拟文件）和共享下载分片进度，界面重绘限制为最多 50 次/秒（20ms 间隔），避免高速局域网传输时高频分片回调反复重建进度区与接收列表造成卡顿",
            "- 首个样本、非 uploading 阶段（扫描/校验/等待/完成）与整体字节达到总量的完成帧直通；间隔内的中间帧直接丢弃且不引入定时器兜底，回调异常隔离不打断传输；进度对象仍每次更新，完成提示、取消与失败后的最终渲染不丢最后状态",
            "- 新增 `LAN_TEMP_PROGRESS_INTERVAL_MS`、`isLanTempSendProgressKeyFrame`、`createLanTempProgressSampler` 与 `lanTempProgress0621ForTest` 9 项自检（`first_uploading_frame_emits`、`burst_coalesced_within_20ms`、`final_byte_frame_bypasses_interval`、`stage_change_keyframes_emit_immediately`、`unknown_total_uploading_not_final`、`zero_total_and_null_are_not_keyframes`、`emit_exception_isolated`、`custom_interval_and_clock_rollback`、`throughput_capped_at_50_per_second`）及 `src/index.ts` 的 `lanTempProgress0621ForTestHook`；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.620",
        title: "未选文件时选设备与链接分享自动弹文件选择器",
        body: [
            "- 参考 LocalSend 既有提交 `fba682ff`（选择设备时若无已选文件先弹出添加文件对话框）与 `6192d439`（地址/收藏/链接分享无文件时同样先弹文件选择器）：临时传送对话框在未选文件、文本消息或剪贴板图片时，点击附近设备、最近设备/收藏连接、手动连接成功、点击「链接分享」或「发送」，桌面端自动弹出文件选择器，选完加入发送清单并保留当前目标设备",
            "- 取消或选择器返回空结果时继续原有提示与流程，已选目标与既有入口行为不变；已有文件/文本/剪贴板图片、移动端（无桌面文件选择器）或文件选择器已打开时不重复弹出；新增 `shouldLanTempAutoPickBeforeAction0620` 统一判定，并给 `pickNativePaths` 增加仅测试可注入的选择器覆盖（`setLanTempPickerOverrideForTest`）",
            "- 新增 `lanTempAutoPick0620ForTest` 5 项自检（`desktop_empty_selection_opens_picker`、`existing_selection_skips_picker`、`mobile_skips_picker`、`busy_guard_skips_duplicate_picker`、`desktop_with_selection_and_idle_never_reopens`）与 `src/index.ts` 的 `lanTempAutoPick0620ForTestHook`、`lanTempSetPickerOverrideForTest`；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.619",
        title: "DNG 图片识别与快捷重命名示例扩展名一致",
        body: [
            "- 参考 LocalSend 既有提交 `8bd9a1d8`（detect DNG files as images）：在临时传送的 MIME/文件类别映射中补充 `dng → image/x-adobe-dng`，`.dng`（含大写扩展名与子目录路径）在发送文件清单中按「图片」类别识别与展示，既有 JPG/文本等类别保持不变",
            "- 补齐快捷重命名示例与 LocalSend `89881acb` 重命名语义的一致性：新增 `lanTempRenameExtSuffix`，示例扩展名保留原大小写（`Photo.JPG` 显示 `.JPG`），隐藏文件前导点不作为扩展名（`.bashrc` 无扩展名、`.config.json` 为 `.json`），无扩展名不追加尾点，并同步修正对话框提示文案为「扩展名大小写不变，隐藏文件前导点属于文件名」",
            "- 新增 `lanTempDngRenamePreview0619ForTest`（DNG 图片识别、既有类别不变、示例扩展名保留大小写/隐藏文件/无扩展名/嵌套路径、重命名结果与示例一致、零填充宽度共 10 项）及 `src/index.ts` 的 `lanTempDngRenamePreview0619ForTestHook`；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.618",
        title: "备份密码支持显示/隐藏切换",
        body: [
            "- 参考 Syncthing Android 既有提交 `9995624e`（Settings: Add eye toggle to show/hide the import/export password）：在设置页「配置备份与诊断」的备份密码输入框与「导入局域网同步配置」弹窗的备份密码输入框右侧新增「显示/隐藏」按钮；初始保持密文，点击在不改变已输入密码的前提下切换明文/密文显示，再次点击恢复密文",
            "- 新增公共辅助函数 `syncLanPasswordVisibilityToggle`、`toggleLanPasswordVisibility`、`bindLanPasswordVisibilityToggle`（并入现有 `src/components/lan-sync-dialog.ts`），统一同步按钮文案（显示/隐藏）、title、aria-label 与 aria-pressed，设置页与导入弹窗共用，不修改输入框已填内容",
            "- 新增 `lanBackupPasswordVisibility0618ForTest`（初始密文状态、点击显示明文、输入值保持、再次点击隐藏、多控件互不影响、切换返回值、文案与无障碍状态同步共 7 项）及 `src/index.ts` 的 `lanBackupPasswordVisibility0618ForTestHook`；全部改动并入现有 `src/components/lan-sync-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.617",
        title: "导入配置后缺失目录或标记自动重置基线",
        body: [
            "- 参考 Syncthing Android 既有提交 `b9618ac6`（feature: auto reset database after import for invalid path and missing marker errors）：导入局域网同步配置备份后，逐个检查配置任务的本端同步目录与文件夹标记；未配置本端目录、目录不存在或不是文件夹、标记名无效、标记目录缺失时，自动重置该任务的同步基线与范围记录，有效任务保持原基线不受影响",
            "- 新增 `resetLanSyncBaselinesForImportedTasks` 并接入 `applyLanSyncConfigBackup`，仅清理异常任务的基线/范围记录，不删除任何用户文件、不创建标记、不改写标记保护记录；仅检查桌面原生文件系统路径，共享存储路径跳过；备份导入结果新增 `resetBaselines` / `resetBaselineTasks`，导入成功提示追加「并重置 N 个目录/标记缺失任务的同步基线」",
            "- 新增 `lanSyncImportReset0617ForTest`（检查任务数、缺失目录/缺失标记/无效标记名/空本端目录重置、有效标记与自定义标记保留、仅异常任务清基线、仅异常任务清范围记录、不自动创建标记共 9 项）及 `src/index.ts` 的 `lanSyncImportReset0617ForTestHook`（追加备份导入集成校验）；全部改动并入现有 `src/api/lan-sync.ts`、`src/api/lan-sync-diagnostics.ts`、`src/components/lan-sync-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.616",
        title: "版本总大小上限支持小数 MiB",
        body: [
            "- 参考 Syncthing Android 既有提交 `394749ea`（feat(folder, ui): add max file size to trashcan and simple versioners）中 `VersioningMaxSize` 的 `0.######` 展示/解析与 `Math.round(mebibytes * MEBIBYTE)` 字节换算口径：任务高级设置「版本总大小上限 MiB」由仅整数改为支持最多 6 位小数（如 `0.5`、`1.25`），空串视为 0（不限），保存时按字节四舍五入",
            "- 新增 `parseLanSyncVersionMaxSizeMb` 与 `lanSyncVersionMaxSizeBytes`：负数、非数字、NaN/Infinity 与超过 JS 安全整数可表示字节数的值返回 `undefined`（保存时保留原值），小数按 6 位四舍五入，`pruneVersionList` 总大小上限按字节比较避免小数 MiB 截断误差；任务对话框输入框改为 `step='any'`，占位提示「版本总大小上限 MiB（0=不限，可填小数）」，悬停说明 6 位小数、字节四舍五入与非法输入保留原值",
            "- 新增 `lanSyncVersionMaxSize0616ForTest`（空串归零、小数/指数/数字解析、6 位小数四舍五入与极小值归零、负数拒绝、非法值拒绝、上下界、0.5/0.1/1.5 MiB 折算字节、0.5 MiB 上限按旧→新删除 `a.md` 保留 `b.md`、1 MiB 上限两份都保留）9 项自检并接入 `src/index.ts` 的 `lanSyncVersionMaxSize0616ForTestHook`；全部改动并入现有 `src/api/lan-sync.ts`、`src/components/lan-sync-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.615",
        title: "运行条件最低电量仅电池供电生效与说明修正",
        body: [
            "- 参考 Syncthing Android 既有提交 `095976dd`（feat(run-conditions): add a configurable minimum battery level #472）：`evaluateLanTaskConditions` 的最低电量门槛只在电池供电（非充电）时阻断；充电中即便电量低于阈值也放行，运行原因不再误报「电量 X%（≥Y%）」，改为「正在充电，电量 X% 低于 Y%（最低电量仅电池供电时生效）」，电量读数未知且低于阈值时同样标注「仅电池供电时生效」",
            "- 全局运行条件摘要改为「最低电量 Y%（仅电池供电生效）」；设置页「全局电源条件」选择「仅充电时自动同步」时禁用最低电量输入并给出说明（参考 Syncthing Android `enabled = powerSource != CHARGER`），新增 `isLanRunMinBatteryDisabledByPowerSource` 供界面与自检共用；任务对话框和设备链路表单的最低电量占位改为「最低电量 %（0=关闭）」并补充说明提示",
            "- 新增 `lanTempMinBattery0615ForTest`（充电低于门槛放行且不出现 `≥` 文案、充电高于门槛原因保持不变、电池低于门槛阻断、电池等于门槛放行、仅充电任务忽略最低电量、全局摘要含「仅电池供电生效」、全局仅充电来源放行低电量、电源来源控制最低电量输入禁用）8 项自检并接入 `src/index.ts` 的 `lanTempMinBattery0615ForTestHook`；全部改动并入现有 `src/api/lan-sync-runtime.ts`、`src/index.ts`、`src/components/lan-sync-dialog.ts` 与 `src/components/lan-links-dialog.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.614",
        title: "临时传送超长剩余时间按天展示",
        body: [
            "- 参考 LocalSend 既有提交 `07650f46`（feat: improve remaining time display during file transfer）：临时传送 `formatLanTempDuration` 在原有秒 / 分秒 / 时 分格式基础上新增按天展示；剩余时间达到 24 小时及以上时输出「`X 天 Y 小时 Z 分`」（如 `1 天 2 小时 1 分`、`2 天 3 小时 3 分`），不足一天的既有输出保持不变",
            "- 补充非有限数字保护：`NaN`、`Infinity`、`-Infinity` 统一回退为 `0 秒`，负数继续按 `0 秒` 处理；发送/接收进度 ETA 在超长耗时场景下不再显示成几十小时，而是换算为天/小时/分，网页互传、桌面与移动端共用该格式化函数",
            "- 新增 `lanTempDuration0614ForTest`（LocalSend 07650f46 参考值 `1 天 0 小时 0 分` / `1 天 1 小时 0 分` / `1 天 2 小时 1 分` / `2 天 0 小时 0 分` / `2 天 3 小时 3 分`、不足一天格式不变、非法数值保护、与 `computeLanTempProgressStats` 的 200 GiB 慢速接收 ETA 联动得到 `4 天 1 小时 5 分`）并接入 `src/index.ts` 的 `lanTempDuration0614ForTestHook`；全部改动并入现有 `src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.613",
        title: "临时传送本机互传识别码展示",
        body: [
            "- 参考 LocalSend 既有提交 `25b3019c`（feat: restore hashtags，`ip_helper.dart` 的 `visualId`）：新增 `buildLanTempVisualHashtags(localIps?)`，从本机各 IPv4 地址末位段生成去重、保持网卡顺序的 `#N` 识别码，忽略非法地址与越界段；临时传送顶栏 `#syfe-lantemp-local` 在设备名后展示本机全部识别码（如 `#23 #7`），并继续保留首个 IPv4 地址，悬停 `title` 列出全部本机地址与识别码用途",
            "- 顶栏元素写入 `data-lantemp-hashtags` 属性供自动化核对；地址输入框 `#syfe-lantemp-code` 占位改为「填对端地址/连接码，或互传识别码（如 #123 探测同网段 .123）」，与既有 `parseLanTempHashtagCode` 的 `#123` / `123` 末位数字探测输入保持一致",
            "- 新增 `lanTempVisualHashtags0613ForTest`（去重保持顺序、忽略非法地址、展示识别码可被连接输入解析、空列表与当前本机 IPv4 列表校验）并接入 `src/index.ts` 的 `lanTempVisualHashtags0613ForTestHook`；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.612",
        title: "版本清理空目录与容量上限口径",
        body: [
            "- 参考 Syncthing `lib/versioner/util.go` 的 `cleanByAgeAndSize`（`dirTracker.deleteEmptyDirs`）：新增 `pruneLanSyncVersionEmptyDirs(fs, localRoot, versionDir)`，版本清理移除归档文件后递归删除版本目录内已变空的子目录，保留版本目录本身、不跟随符号链接、限制递归深度 64，原生磁盘、内核路径与移动端 `shared://` 三种后端分别实现；同步收尾 `finalizeVersioning` 与手动清空历史版本 `clearLanSyncVersions` 均自动触发",
            "- `pruneVersionList` 的分路径与全局总大小清理统一使用稳定排序：同归档时间先按相对路径、再按归档路径字典序排序，对齐 Syncthing `cleanByAgeAndSize` 的同时间确定性顺序；总大小上限继续按 `1 MiB = 1024 × 1024 字节` 折算",
            "- 任务高级设置版本总大小上限输入框 `#syfe-ls-version-maxsize` 的占位与提示改为「版本总大小上限 MiB（0=不限）」并说明超限从旧到新删除、同时间稳定排序与清理后移除空目录，口径对齐 Syncthing Android 既有提交 `394749ea`（simple/trashcan 版本总大小上限 MiB）；未调整任何已有设置项布局或入口",
            "- 新增 `lanSyncVersionDirCleanup0612ForTest`（总大小上限同时间稳定排序：同时间 2 个 5 MiB 版本在 5 MiB 上限下按路径稳定删除 `a.md` 保留 `b.md`；桌面真实临时目录递归移除空版本子目录、保留非空目录与版本根、拒绝 `../` 越界版本目录）并接入 `src/index.ts` 的 `lanSyncVersionDirCleanup0612ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.611",
        title: "临时传送测速门槛与回车确认",
        body: [
            "- 参考 LocalSend 既有提交 `8e999736`（`fix: avoid division by zero on the progress page when a file fails in the millisecond the session starts`）：新增 `LAN_TEMP_SPEED_MIN_BYTES`（500 KiB）与 `measureLanTempSpeed(startTime, endTime, bytes)`，开始时间缺失、累计字节不足 500 KiB 或结束时间不晚于开始时间（同一毫秒内失败/结束）时返回 `null`，否则向下取整为 `bytes * 1000 / 耗时毫秒`",
            "- 临时传送发送进度改用 `measureLanTempSpeed` 计算速度与剩余时间（不足 500 KiB 不再展示首包速度）；接收进度统计 `computeLanTempProgressStats` 在累计接收不足 500 KiB 时统一返回 0 速度与空剩余时间，并保留同毫秒样本保护，发送/接收两端口径一致",
            "- 参考 LocalSend 既有提交 `39584ae2`（回车确认文件名修改）与 `c72d1b63`（接收页快捷键组合输入保护）：待接收文件列表行内改名输入框（`data-temp-rename-index`）按 Enter 直接失焦提交并沿用既有校验/重绘，中文输入法组合输入与 `keyCode 229` 期间不拦截确认键；单文件改名、更改目录、选择路径添加、文本清单编辑（Esc / Ctrl+Enter）与快捷重命名统一补齐 IME 组合输入保护",
            "- 新增 `lanTempSpeed0611ForTest`（7 项自检：参考速度值、500 KiB 精确阈值、缺失开始时间与同毫秒/倒序保护、进行中按当前时间测速、接收进度不足阈值等待、同毫秒样本保护、行内改名回车规则）并接入 `src/index.ts` 的 `lanTempSpeed0611ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.610",
        title: "离开发送页中止设备扫描",
        body: [
            "- 参考 LocalSend 既有提交 `1d0f5a1b`（`feat: abort network scan if user left send tab`，`app/lib/provider/network/scan_facade.dart` 在离开发送页后不再启动遗留子网扫描）：在现有 `src/api/lan-sync-temp.ts` 新增 `createLanTempScanSlot` 扫描控制器槽位，扫描句柄只暴露只读 `AbortSignal`，重复开始会先中止上一轮扫描，过期扫描收尾不能清掉后续新扫描状态",
            "- 临时传送对话框发送页点击「扫描互传设备」时把 `signal` 传入分级快速发现（主动公告 + 收藏通道探测 → 宽限等待 → 无确认才回退 /24 子网）；切换到「接收文件」页或关闭对话框/窗口会立即中止当前扫描并恢复扫描按钮，已取消或过期的扫描不再展示发现结果/错误提示，也不会在宽限期结束后继续回退扫描子网",
            "- 新增 `lanTempScanAbort0610ForTest`（4 项自检：空闲与重复中止、过期收尾隔离、中止后重新开始、宽限阶段中止后不再回退子网）并接入 `src/index.ts` 的 `lanTempScanAbort0610ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.609",
        title: "非加密连接不提供身份验证入口",
        body: [
            "- 参考 LocalSend 既有提交 `a075ce9f`（`feat: do not offer verify page if not encrypted`，`app/lib/pages/receive_page.dart` 与 `send_page.dart` 非 HTTPS 连接不提供身份验证页）：新增 `canVerifyLanPeerIdentity`、`canVerifyLanDiscoveryIdentity` 与 `canVerifyLanTempTargetIdentity` 统一身份验证门槛，必须同时具备有效 64 位 SHA-256 证书指纹且通道经过 HTTPS 证书校验",
            "- 临时传送发送目标仅在第三方互传协议、`tls=true` 或 `https://` 地址且带证书指纹时显示「验证目标身份」，收藏或最近设备在明文 HTTP 下即使缓存了历史指纹也不再提供验证入口；设备发现面板仅在发现记录 `verified=true`（HTTPS 证书已验证）时启用「验证身份」按钮，仅靠 HTTP 声称的指纹不再展示可验证入口并提示原因；接收端发送方指纹仍仅在 `tlsVerified && tlsPeerFp` 时写入，保持只有 HTTPS 已验证发送方可验证",
            "- 新增 `lanVerifyIdentity0609ForTest`（8 项跨端纯逻辑：HTTPS 已验证允许、HTTP 声称拒绝、无效指纹拒绝、发现记录 HTTP 声称拒绝、发现记录 HTTPS 已验证允许、发送目标 HTTP 带保存指纹拒绝、发送目标 HTTPS 允许、协议与指纹必填）并接入 `src/index.ts` 的 `lanVerifyIdentity0609ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.608",
        title: "自动接收双开关互斥归一",
        body: [
            "- 参考 LocalSend 既有提交 `afd76634`（Quick Save 与 Quick Save Favorites 互斥，`app/lib/pages/tabs/settings_tab.dart`）：新增 `normalizeLanTempAutoAcceptSettings` 统一归一 `lanTempAutoAccept` 与 `lanTempAutoAcceptFavoritesOnly` 两个开关，开启「自动接收所有设备」时清除「仅自动接收收藏设备」，开启「仅自动接收收藏设备」时清除「自动接收所有设备」，归一后二者不可能同时为 true",
            "- 兼容旧配置二者同时为 true：`lanTempAutoAcceptMode` 按收藏优先（保持既有实际生效行为）并归一为仅收藏模式；设置页保存时以当前实际生效模式保留总开关状态再与收藏复选框一起归一，避免旧配置取消收藏后意外恢复为自动接收所有设备；临时传送对话框与侧栏「局域网收发」面板的勾选状态严格对应实际生效模式，侧栏收藏模式下提示当前模式且勾选会切换为所有设备，切换自动接收时同步清除仅收藏标记",
            "- 新增 `lanTempAutoAccept0608ForTest`（4 项跨端纯逻辑：四种组合与空值/非布尔归一、模式优先级与旧配置 both=true、临时传送与侧栏切换互斥、设置页保存与显示一致）并接入 `src/index.ts` 的 `lanTempAutoAccept0608ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.607",
        title: "发送端上传文件名 NFC 归一",
        body: [
            "- 参考 LocalSend 既有提交 `58955fd5`（文件名 NFC 归一）与 `send_controller/dto_v2` 上传字典构造，新增 `buildLocalSendPrepareUploadPayload` 统一生成 `/api/localsend/v2/prepare-upload` 的 `fileIds`、`filesDto` 与 `messagePreview`；发送端每个文件的 `fileName` 在发出前经 `normalizeLanTempWireFileName` 做 NFC 归一并按 1024 字符截断，避免 macOS 等来源的分解韩文、重音字符文件名在 Windows 对端显示为拆开字母，本地扫描路径 `scan[].rel` 仍保持原样用于上传读取与进度展示",
            "- 保持上传 DTO 边界不变：仅单个文本文件且内容 ≤16 KiB、不含 NUL 时才附带内联 `preview`，多文件、非文本、超限或空预览均不写入 `preview`；`sha256` 与 `metadata.modified/accessed` 照旧传递，缺失或非法 `mtimeMs` 回退当前时间",
            "- 新增 `lanTempWireNames0607ForTest`（4 项跨端纯逻辑：DTO 文件名 NFC 归一且源路径不变、先 NFC 再按 1024 截断、内联预览仅限单个短文本、多个文件 ID 顺序与缺省元数据）并接入 `src/index.ts` 的 `lanTempWireNames0607ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.606",
        title: "接收快捷键聚焦边界与相对路径加固",
        body: [
            "- 参考 LocalSend 既有提交 `c72d1b63`（接收页快捷键：Enter 仅在无按钮聚焦时接受，Escape 拒绝），接收页待确认快捷键改由 `resolveLanTempReceiveShortcut` 统一判定：焦点在按钮、链接、摘要或 `role=button/link/tab` 等交互控件上按 Enter 继续激活该控件，不再误触接受；输入框、输入法组合输入、带修饰键、非接收页或确认弹窗打开时均不处理，Escape 仍拒绝待确认请求",
            "- 参考 LocalSend 既有提交 `adc7e51a`（接收文件名目录段安全处理），`sanitizeLanTempRelPath` 对绝对路径、前导分隔符、Windows 盘符与 UNC 路径直接拒绝，不再静默去掉前导斜杠；保留 `..` 段拒绝与逐段非法字符/保留设备名/尾点空格清理，避免对端构造越界或可疑路径",
            "- 参考 LocalSend 既有提交 `58955fd5`（文件名 NFC 归一），新增 `normalizeLanTempWireFileName` 并用于共享下载清单响应与客户端解析：对外文件名先 NFC 归一（修复 macOS 分解韩文/重音字符在 Windows 展示为拆开字母）再按 1024 字符截断",
            "- 新增 `lanTempReceiveShortcut0606ForTest`（8 项跨端纯逻辑：无焦点 Enter 接受/Escape 拒绝、按钮链接聚焦时 Enter 忽略、输入框与 IME 组合忽略、按钮聚焦 Escape 拒绝、修饰键/非接收页/确认弹窗/无待确认忽略、绝对路径与穿越拒绝、嵌套文件名段清理、文件名 NFC 归一与长度截断）并接入 `src/index.ts` 的 `lanTempReceiveShortcut0606ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.605",
        title: "远端设备名与发送方文本清理",
        body: [
            "- 参考 LocalSend 既有提交 `564389bd`（cli 展示远端字符串前清理控制字符），在设备发现、同步入站、临时收发注册/准备上传/代理入站、收藏别名同步与接收历史/文本消息预览中统一清理远端可控的设备名、发送方别名、版本型号、消息摘要中的控制字符，避免伪造日志换行、终端转义序列或破坏通知与界面展示",
            "- 在现有 `src/api/lan-sync-discovery.ts` 新增 `sanitizeLanRemoteSingleLineText`、`sanitizeLanRemoteMultiLineText` 与 `normalizeLanRemoteAlias`：单行文本把 `\t`/`\n`/`\r` 折为空格并移除其余 C0/DEL/C1 控制字符；多行文本把 `\r\n` 与孤立 `\r` 归一为 `\n`、保留 `\n` 与 `\t`、移除其余控制字符；别名清理后去首尾空白、截断 120 字符并在为空时使用调用方回退值，保留中日韩与 Emoji 等正常字符",
            "- 覆盖范围：设备发现记录的组播/可达/入站观察与收藏别名回调、LocalSend register 探测设备名与型号、`lan-sync.ts` 入站 `x-lansync-device-name` 及连接时远端设备名覆盖、临时收发 LocalSend `/register` 日志与登记、`prepare-upload` 发送方名称、`/api/lan-sync/temp/offer` 与移动端 agent 入站、`tempView`/接收历史读取中的发送方名称与消息摘要、多行文本消息预览；不改动本地用户命名、真实文件名与文本消息原始内容",
            "- 新增 `lanSyncRemoteText0605ForTest`（4 项跨端纯逻辑：单行控制字符折叠与移除、多行换行归一与保留制表符、别名去空白/截断/回退、清理幂等）并接入 `src/index.ts` 的 `lanSyncRemoteText0605ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.604",
        title: "监听时长归一与接收目录实际路径解析",
        body: [
            "- 参考 Syncthing 浮点等待时长转换修复 `9bb4747df` 与 LocalSend 实际保存位置解析 `1e15f5cd`，修正实时监听防抖秒值换算为浮点毫秒及超大值溢出定时器的问题，并让接收目录展示与保存记录使用解析符号链接后的真实落盘路径",
            "- 监听防抖与最长等待统一换算为整数毫秒：`resolveLanRootWatchDelayMs` 对 `watcherDelaySec` 乘以 1000 后四舍五入为整数，不再产生 `300.00000000000006` 这类浮点毫秒；新增 `LAN_ROOT_WATCH_MAX_DELAY_MS`（32 位定时器上限 `2147483647`），`resolveLanRootWatchDelayMs` 与 `resolveLanWatcherTimeoutMs` 对极大值/溢出值统一钳制，非法负数与空值仍回退默认 1.2 秒，避免 setTimeout 溢出后退化为 1ms 忙轮询",
            "- 接收目录实际路径解析：新增 `resolveLanTempReceiveActualPath`，桌面端通过 `fs.realpathSync.native`（回退 `fs.realpathSync`）解析系统下载目录、自定义接收目录与回退目录中的符号链接，路径不存在或无权限时保持原路径，移动端 `shared://` 共享目录保持原样；侧栏「实际接收目录」、待确认/接收历史、共享下载目标与保存文件记录均使用实际路径，避免 macOS 沙盒 Downloads 等链接目录展示成符号链接路径",
            "- 新增 `lanSyncDuration0604ForTest`（2 项纯逻辑：0.3/3.5/亚毫秒秒值换算整数毫秒、极大/溢出/负数/非法值回退与钳制）与 `lanTempReceivePath0604ForTest`（3 项跨端纯逻辑：native realpath 解析、legacy realpath 回退、路径不存在/空值/shared:// 保持原样，桌面另校验真实目录与目录符号链接/junction 解析），接入 `src/index.ts` 测试钩子；全部改动并入现有 `src/api/lan-sync.ts`、`src/api/lan-sync-temp.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.603",
        title: "同步根折叠路径解析与暂停链路拨号提示",
        body: [
            "- 参考 Syncthing 路径折叠长度变化修复 `8b76c4fae`（Windows 大小写、长 s、NFC/NFD 等价字符折叠后路径长度改变时 `path.relative` 会误判越界）与暂停设备隐藏拨号错误 `421505891`，修复同步根真实路径边界在等价折叠路径上的误拒绝，并让暂停连接的失败拨号不再作为最近连接异常展示",
            "- 同步根路径分段折叠解析：新增 `lanSyncPathRelUnderRoot`，将绝对路径拆为卷标与路径段后逐段折叠比较（Windows 折叠大小写、`ſ` 与 NFC/NFD 等价字符，POSIX 保持大小写敏感），保留目标原大小写/Unicode 形式返回相对路径；`lanSyncAssertNativePathWithinRoot` 的词法路径与真实路径包含校验均改用该函数，不再依赖 `path.relative` 的字符串长度切片，同时严格拒绝同前缀兄弟目录、跨盘符、`..` 与相对路径",
            "- 暂停链路失败拨号隐藏：新增 `filterPausedLanDialStatuses`，按暂停连接 URL 规范化后的 `protocol//host:port` 匹配失败拨号记录，侧栏「最近连接」与诊断报告/支持包中的 `lastDialStatus` 均过滤暂停连接的失败记录，其他连接失败与成功记录保留，无暂停连接或配置非法时原样返回",
            "- 新增 `lanSyncRootFoldRel0603ForTest`（3 项纯逻辑：Windows 折叠相对路径保留目标形式、根外路径严格拒绝、POSIX 大小写敏感相对路径）与 `lanSyncPausedDialFilter0603ForTest`（3 项纯逻辑：暂停失败隐藏、仅暂停失败隐藏且保留成功/其他连接、无暂停或非法配置保持原样），接入 `src/index.ts` 测试钩子；全部改动并入现有 `src/api/lan-sync.ts`、`src/utils/lan-links.ts`、`src/dock/lan-sync-dock.ts`、`src/api/lan-sync-diagnostics.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.602",
        title: "对端清单严格校验与状态栏差异提示",
        body: [
            "- 参考 Syncthing 协议消息严格一致性校验 `6606e6b4d`、LocalSend 请求边界加固实践，以及 Syncthing Android `5c156a91`（文件夹本机状态与全局状态不一致时显式提示）：此前解析对端 `/list` 清单时直接信任 `files` 字段，缺少字段、非法路径或畸形条目会被静默当成空目录或静默丢弃，极端情况下可能导致误删或原型污染；状态栏悬浮面板也尚未展示本机与对端文件数/字节差异，本轮补齐协议边界与入口提示",
            "- 对端 `/list` 清单严格解析：`parseLanRemoteListPayload` 在响应、`files` 缺失或非对象、清单包含绝对路径/盘符/反斜杠/`.`/`..`/空片段/`__proto__` 等非规范路径时，统一记根级扫描错误（`rel` 为空字符串），按既有 `scanErrors` 链路 fail-closed 保留远端目录状态未知、不触发误删；单条目对象、`size` 或 `mtimeMs` 非法时仅给该路径记扫描错误并保留基线，合法条目继续处理；兼容移动端未知体积 `size=-1` 哨兵、`mtimeMs=0` 与浮点毫秒时间；畸形条目超过 500 条时标记截断并补根级扫描错误",
            "- 状态栏悬浮面板差异提示：新增 `formatLanSyncStatusLocalDiff`，从后台报告 `stats`、同步历史 `details.stats` 或本机运行态 `summary.stats` 读取本机/对端文件数与字节数，仅在四项统计齐全且不一致时为非运行/非错误任务追加 `本机 X 个/大小 · 对端 Y 个/大小（本机与对端不一致）`；一致、缺失或非法统计不显示",
            "- 新增 `lanSyncRemoteListStrict0602ForTest`（6 项纯逻辑校验：合法空清单、非法负载/缺少 files、非规范及不安全路径与原型保护、畸形单条记扫描错误并保留合法条目、畸形条目溢出截断根级保护）与 `lanSyncStatusLocalDiff0602ForTest`（2 项纯格式化校验 + 状态栏悬浮面板渲染 1 项，桌面与安卓均执行），接入 `src/index.ts` 测试钩子；全部改动并入现有 `src/api/lan-sync.ts`、`src/components/lan-sync-status.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.601",
        title: "公告探测背压与服务端接收连接韧性",
        body: [
            "- 参考 LocalSend 既有提交 `bbb308ce`（事件积压时仍应答 register 并完成扫描收尾）与 `d1075458`（单次 accept/连接失败后继续接受新连接）：此前大量不同设备公告同时到达时会无上限并发发起 register 探测，可能积压连接并拖慢发现扫描收尾，且本机 HTTP 服务未显式处理畸形请求的 clientError；本轮补齐有界探测池与接收连接韧性",
            "- 公告应答探测有界池：`LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_CONCURRENCY = 8`、`LAN_LOCALSEND_ANNOUNCEMENT_PROBE_MAX_QUEUED = 64`；同一设备/通道的突发公告仍合并为一次 Promise（包含排队中的重复公告）；超过并发与排队上限的新公告立即返回 `{ok:false, unreachable:false, loggedUnreachable:false, skipped:\"queue-full\"}`，不触发网络请求、不写不可达诊断、不标失败通道、不进入在线设备表，等待下一次组播公告重试；`skipDedupe` 的手动/测试探测保持立即执行且不占用池",
            "- 服务端畸形请求保护：新增 `attachLanServerClientErrorGuard`，HTTP/HTTPS 监听收到解析失败的客户端连接时显式返回 `400 Bad Request` 并继续接受后续连接，`ECONNRESET` 或不可写 socket 直接销毁，维护 `count/badRequest/reset/lastCode/lastMessage` 诊断计数；主同步 HTTP 服务与 LocalSend HTTPS 旁路均接入，重复挂载幂等",
            "- 新增 `lanTempAnnouncementBackpressure0601ForTest`（4 项：并发上限与排空、100 公告洪峰溢出丢弃最新 28 条、排队中重复公告合并、skipDedupe 旁路）与 `lanSyncServerAcceptResilience0601ForTest`（桌面：畸形请求 400 后正常 GET 200、连续畸形仍可服务、运行中的真实同步监听畸形请求后仍能鉴权 ping；移动端跳过 Node HTTP 运行时并给出说明）及对应 `src/index.ts` 测试钩子；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/api/lan-sync.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.600",
        title: "临时收发时间戳保真（modified / accessed）",
        body: [
            "- 参考 LocalSend 既有提交 `b13bbeb3`（fix: timestamp handling on Android）：LocalSend 文件元数据同时携带 `modified` 与 `accessed` 两个 RFC3339 时间戳，接收端严格解析并忽略缺时区/非法日期，文件完全写完并落盘后再回写修改时间与访问时间，时间回写失败不影响已完成传输；此前本插件只发送 `modified`，接收端用宽松 `Date.parse`（缺时区会被按本地时间误解析），不处理 `accessed`，且只带修改时间时会把访问时间一并覆盖成修改时间",
            "- 新增严格时间戳工具：`parseLocalSendTimestamp`（要求 RFC3339 时区 Z 或 ±HH:MM、校验真实日历日期与时间/偏移范围、小数秒最多 9 位按毫秒截断、大小写 T/Z 兼容，非法或缺时区返回 null）、`formatLocalSendTimestamp`、`normalizeLocalSendFileTimestamps`（解析 modified / accessed 并保留旧字段 lastModified 回退，非法值与 0 值忽略）与 `buildLocalSendFileMetadata`（modified 始终给出，accessed 有效时一并携带）",
            "- 发送端：LocalSend v2 `prepare-upload` 文件清单与共享下载 `prepare-download` 清单的 metadata 统一由 `buildLocalSendFileMetadata` 生成；桌面端磁盘扫描采集文件访问时间并随 `accessed` 发送，移动端共享存储桥不提供访问时间时只发送 `modified`（与平台能力一致）",
            "- 接收端：v2 `prepare-upload` 与 `prepare-download` 响应均改用严格 RFC3339 解析，接收文件条目保存 `mtimeMs` 与可选 `atimeMs`；桌面端落盘与共享下载完成后分别回写 modified / accessed，只有 modified 时保留目标原有访问时间、只有 accessed 时保留原修改时间，两个时间均非法/缺省时不改动目标时间；移动端共享存储桥继续仅回写修改时间（桥接层不支持单独设置访问时间，按 best-effort 忽略 accessed）",
            "- 新增 `lanTempFileTimes0600ForTest` 自检与 `lanTempFileTimes0600ForTestHook`（桌面 14 项：8 项纯逻辑 + 6 项真实文件 stat/utimes 与扫描采集；移动端 9 项：8 项纯逻辑 + 原生文件系统跳过说明）；全部改动并入现有 `src/api/lan-sync-temp.ts`、`src/components/lan-sync-temp-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.599",
        title: "自定义 HTTPS 证书拒绝 Android 无法连接的密钥类型",
        body: [
            "- 参考 Syncthing Android 分支 `customHttpsCert` 新提交 `95c05aa5`（fix(customHttpsCert): refuse key types Android cannot connect to）：自定义 HTTPS 证书此前允许导入任意有效期内自签证书，Ed25519/Ed448 与 EC P-521 等密钥类型在支持生成/解析的环境能通过桌面端校验，但 Android 原生 TLS/WebView 无法连接该证书，应用后会导致手机端互传失败",
            "- 证书导入校验新增「公钥类型兼容」检查（`keyType`）：只允许 RSA 与 EC P-256（`prime256v1`/`secp256r1`）或 EC P-384（`secp384r1`）公钥；Ed25519、Ed448、EC P-521、secp256k1 与未知 EC 曲线等直接判 FAIL，并在导入前校验面板给出「Android 客户端无法连接该证书公钥类型…仅支持 RSA 与 EC P-256/P-384」，存在该失败项时禁用应用按钮；`applyCustomLocalSendIdentity`、`verifyLocalSendIdentityApplied` 与已保存自定义证书加载复用同一校验，旧配置中的不兼容证书会自动回退为自动生成 RSA-2048 证书并显示原因",
            "- 新增纯函数 `evaluateLocalSendHttpsKeyCompatibility` 与 `lanTempCustomCertKeyType0599ForTest` 自检 / `lanTempCustomCertKeyType0599ForTestHook`（桌面 17 项：9 项公钥类型纯判定 + 真实 RSA/EC P-256/P-384 证书通过、EC P-521/Ed25519 真实证书拒绝、Ed448 在当前桌面加密库不支持生成时回退纯判定并标注跳过、不兼容证书应用被拒且配置不变、已保存不兼容证书回退自动证书；移动端 10 项：9 项纯判定 + 原生加密跳过说明）；全部改动并入现有 `src/api/lan-sync-discovery.ts`、`src/components/lan-network-troubleshoot-dialog.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.598",
        title: "局域网发现跳过点对点/蜂窝与非组播网卡",
        body: [
            "- 参考 Syncthing 既有提交 `801ef0e22`（fix(beacon): don't join multicast groups on non-multicast interfaces）与 `b7b494b7c`（fix(beacon): skip point-to-point interfaces on Android）：局域网发现原先遍历所有非回环网卡加入 IPv4/IPv6 组播组并发送广播/组播公告，在 Android 蜂窝/点对点接口（rmnet/ccmni/pdp/wwan 等）与 tun/utun/tap/wg/ppp/p2p/WireGuard/OpenVPN 等隧道或点对点网卡上会反复加入失败或从不可用接口泄漏公告；网络接口预览也缺少对应的忽略原因",
            "- 新增 `describeLanInterfaceEligibility`：显式 `multicast`/`supportsMulticast` 为 false 的网卡判为「不支持组播」；蜂窝/点对点网卡（Android 标注「Android 蜂窝/点对点接口」）与点对点/隧道网卡（含 Windows 常见隧道适配器名称关键词）判为点对点忽略；IPv4/IPv6 枚举、本机地址/广播地址、组播加入与第三方互传 IPv4/IPv6 公告、IPv6 scope 对应 IPv4 解析、同网段局域网判定统一跳过被忽略网卡；`buildLanNetworkInterfacePreview` 新增可选平台参数并在预览中显示「Android 蜂窝/点对点接口」「点对点/隧道接口」「不支持组播」忽略原因，正常网卡（含 Windows「Local Area Connection」等名称）不受影响",
            "- 新增 `lanDiscoveryInterfaceGuard0598ForTest` 自检与 `lanDiscoveryInterfaceGuard0598ForTestHook`（桌面 21 项：13 项纯函数/预览 + 8 项临时替换 `os.networkInterfaces` 的原生枚举/广播/scope 解析；移动端 14 项：13 项纯函数/预览 + 1 项原生枚举跳过说明）；全部改动并入现有 `src/api/lan-sync-discovery.ts` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.597",
        title: "自定义 HTTPS 证书校验加固与回滚",
        body: [
            "- 参考 Syncthing Android 既有提交 `da8016d1`（enhancement(custom http cert): Improved custom http certificate and key validation）：自定义 HTTPS 证书导入此前没有文件大小上限，也不区分加密私钥；私钥仅按证书算法粗略匹配；应用后只重启 HTTPS 旁路而不核验实际生效证书，若自定义证书加载失败静默回退自动证书，新配置仍留在磁盘且自动证书可能被重新生成覆盖；诊断窗口也没有导入前的逐项校验反馈",
            "- 校验增强：证书与私钥原始输入上限 64 KB；直接拒绝 PKCS#8 `ENCRYPTED PRIVATE KEY` 与传统 PEM 的 `DEK-Info:` / `Proc-Type: 4,ENCRYPTED` 加密私钥并提示先解密；私钥独立解析（PKCS#8/RSA/EC）后与证书公钥算法比对，RSA/EC/Ed25519/Ed448 之外或算法不一致直接判失败；匹配校验优先 `x509.checkPrivateKey`，不可用或抛错时使用签名探针（Ed25519/Ed448 纯 EdDSA），无法校验降级为 WARN 而非误判；返回分项 PASS/WARN/FAIL 检查结果，证书身份页在选择证书与私钥后即时展示导入前校验面板，存在 FAIL 时禁用「应用自定义证书」",
            "- 应用后核验与失败回滚：`applyCustomLocalSendIdentity` 保存后记录上一份证书身份快照（自定义证书/私钥/指纹、TLS 指纹与原自动证书/私钥、内存缓存）；`restartLocalSendHttpsServer` 支持期望指纹，重启后由 `verifyLocalSendIdentityApplied` / `ensureLocalSendIdentityApplied` 核验配置与当前生效身份仍为刚导入证书，若加载失败回退自动证书、指纹不一致或 HTTPS 旁路启动失败则调用 `rollbackLocalSendIdentityApply` 恢复上一份证书身份并重新启动旁路，界面明确提示「自定义证书未生效，已恢复原证书身份」；修复自定义证书失效回退时误用自定义指纹校验自动证书、导致自动证书被覆盖的问题，回退现在保留原自动证书与私钥并同步恢复真实指纹",
            "- 新增 `lanTempCustomCert0597ForTest` 自检与 `lanTempCustomCert0597ForTestHook`（桌面 17 项：64 KB 限制、加密 PKCS#8/传统加密私钥拒绝、公钥冒充/不完整 PEM 拒绝、合法证书 8 项分项检查、RSA 密钥不匹配、EC 私钥与 RSA 证书算法不匹配、真实加密私钥拒绝、应用/核验/加载失败回退/重启失败回滚/成功后提交快照；移动端 7 项纯输入与无加密环境断言）；全部改动并入现有 `src/api/lan-sync-discovery.ts`、`src/api/lan-sync.ts`、`src/components/lan-network-troubleshoot-dialog.ts`、`src/styles/lan-sync-extra.scss` 与 `src/index.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.596",
        title: "出站 HTTP 连接收口与上传超时加固",
        body: [
            "- 参考 Syncthing `d71087490`（fix unclosed http connections）/ `05b6704ef`（global short lived HTTP client）与 LocalSend `541689d1` 的连接超时口径：局域网出站请求原先在若干分支只取状态码或直接抛错而不消费正文（守护进程探活/停止/清日志、状态查询失败、自适应轮询非 2xx、内核代理回退 404、同步拒绝重定向），响应流可能长期占用连接；第三方互传 v2 流式上传也没有 socket 空闲超时，对端接受连接后不响应会永久挂起，且对端提前返回 403/422 时发送循环仍会继续读盘写入",
            "- 新增 `sanitizeLocalHttpUrlForError` 去除错误信息中 URL 的 userinfo、查询串与片段（PIN/令牌不进提示或日志）；所有不读取正文的浏览器/守护进程响应改为显式 `body.cancel()`，正文读取中断不再回退旧代理重放请求，响应读取器出错时先 `cancel` 再释放锁；`proxyRequest` 改由 `createLocalHttpAbort` 统一组合外部取消信号与超时计时器（超时抛 `TimeoutError`），请求结束在 `finally` 移除监听并清掉定时器，Node 请求取消同时销毁响应流",
            "- 第三方互传 v2 桌面流式上传新增 `LOCALSEND_UPLOAD_IDLE_TIMEOUT_MS`（120 秒 socket 空闲超时），超时返回「上传请求超时（N 秒无响应）」并记录失败；响应提前返回时通过 `uploadStopped` 唤醒等待背压的写入立即停止继续读盘/上传并销毁请求；成功响应收尾后迟到 `error` 事件不再覆盖成功状态，取消信号可中止背压中的上传；新增 `lanTempHttpLifecycle0596ForTest` 自检（桌面 12 项：2 项 URL 脱敏 + 4 项代理桩 + 6 项真实本机 HTTP 上传/超时/取消/早响应/成功检查；移动端 6 项纯逻辑与代理桩断言）及 `lanTempHttpLifecycle0596ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.595",
        title: "临时收发根目录约束与符号链接防护",
        body: [
            "- 参考 Syncthing `738262989`（`fix: use os.Root to restrict filesystem access`）：临时接收落盘、暂存分片与共享下载读取原先把上传路径或选中路径直接交给文件系统，若接收目录内预置了指向根外的符号链接/junction（含失效的 dangling 链接），或共享文件在开始共享后被替换成指向根外的链接，分片写入或下载读取可能落到接收/共享根之外",
            "- 新增 `lanTempAssertNativePathWithinRoot`：按真实路径逐级检查祖先与最终目标，拒绝链接失效的父级、指向根外的父级链接和写入/覆盖最终符号链接；同名覆盖改为 `lstatSync` 判断，符号链接/失效链接按占用处理并自动递增改名（如 `file (1).txt`），不再跟随链接覆盖根外文件；暂存目录、分片 `*.part`、零字节落盘及移动后位置均接入校验，失败返回稳定错误码 `LAN_TEMP_SYMLINK_TRAVERSAL`",
            "- 共享下载开始时记录每个来源路径的真实根 `allowedRoots`，预览、HTTP 下载与分块读取前复核真实目标仍在根内（目录根允许内部文件、单文件根要求精确匹配，链接重指向或根外替换返回 403）；新增 `lanTempPathGuard0595ForTest` 自检（25 项真实路径/符号链接/共享根检查，移动端执行 6 项纯路径边界断言）及 `lanTempPathGuard0595ForTestHook`；全部改动并入现有 `src/api/lan-sync-temp.ts`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.594",
        title: "外部版本命令模板注入防护",
        body: [
            "- 参考 Syncthing `97cb72a60`（外部版本命令安全校验）与 `733f63592`（空命令处理）：external 版本归档命令支持 `%FOLDER_PATH%` / `%FILE_PATH%` / `%RELATIVE_PATH%` / `%FOLDER_FILESYSTEM%` 占位符，但原先未检查占位符所在参数是否混入 shell 特殊字符；`sh -c`、嵌套引号或拼接 `; | & $` 等写法下，带特殊字符的文件名可能被 shell 二次展开",
            "- 新增跨端纯函数 `validateLanExternalVersionCommand`：拆分参数后，凡包含占位符的参数都不得含反引号、单双引号、`< > ; ! # $ & * ?` 或空白等危险字符；外层整参数引号（如 `\"%FOLDER_PATH%/%FILE_PATH%\"`）在拆分时已去除，仍属安全写法；不含占位符的普通字面参数不受影响；空命令、空引号命令与未闭合引号均给出明确中文错误",
            "- 运行链路 `runExternalLanVersionCommand` 在创建 Node 子进程前强制校验并拒绝不安全命令；桌面端任务对话框保存 external 任务时同步校验并提示错误；新增 `lanSyncExternalVersionCommand0594ForTest` 自检（14 项纯逻辑/运行时检查）及 `lanSyncExternalVersionCommand0594ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.593",
        title: "共享根监听事件聚合与最长等待",
        body: [
            "- 参考 Syncthing `lib/watchaggregator` 的聚合模型：共享根服务端文件监听原先每次事件都重置 1.2 秒防抖且没有最长等待上限，大文件连续写入或持续高频变更时版本号可能一直不推进；同时缺少重复路径合并、目录事件覆盖子树与事件数量上限保护",
            "- 新增 `createLanRootWatchAggregator` / `createLanRootWatchScheduler`（跨端纯逻辑）：同一路径 change/remove 合并为 mixed，祖先目录事件覆盖子路径，单目录 128 条或整根 512 条上限折叠为整根刷新并输出聚合诊断；每批事件按 `watcherDelaySec`（未配置默认 1.2 秒）防抖，并受与客户端监听共用的 `resolveLanWatcherTimeoutMs` 最长等待约束，到点强制推进共享根版本；监听错误重连与停止监听时取消待触发定时器",
            "- 新增 `lanSyncRootWatchAggregator0593ForTest` 自检（13 项纯逻辑检查）及 `lanSyncRootWatchAggregator0593ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.592",
        title: "对端扫描失败路径保护与列表错误回传",
        body: [
            "- 参考 Syncthing `scanErrors` 失败项模型的对端版本：服务端 `/api/lan-sync/list`、设备隧道列表与内核/共享目录扫描原先未回传子目录或单文件读取失败，客户端拿到不完整清单后会把缺失文件误判成「对端已删除」并镜像删除本端文件；扫描根目录读取失败时也可能静默返回空清单",
            "- 服务端 `/list` 与设备隧道 `list` 新增 `scanErrors`（最多 500 条，路径归一并去重）与 `scanErrorsTruncated` 标记：根目录读取失败直接返回错误不返回空清单，存在扫描错误或截断时不写入列表缓存；kernel/shared 扫描根目录缺失但已有基线时上报根未知；旧对端纯 `{files}` 响应保持兼容，非法/超限扫描错误按根状态未知处理",
            "- `runThreeWaySync` 收集对端扫描失败路径（目录覆盖整棵子树、单文件覆盖自身、根未知覆盖全部）：命中路径跳过并保留基线，不删除本端、不推送、不拉取覆盖；重命名捷径、批量删除推断与防误扫安全阀同步排除这些路径，并记为失败项「对端扫描失败」；新增 `lanSyncRemoteScanErrorGuard0592ForTest` 自检（6 项逻辑 + 8 项集成，共 14 项）及 `lanSyncRemoteScanErrorGuard0592ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.591",
        title: "同步根全路径复核与分片读取边界加固",
        body: [
            "- 参考 Syncthing `738262989`（os.Root + O_NOFOLLOW 混合沙箱）：0.6.571 已补读取无跟随与分片符号链接拒绝，但 `nativeSyncFs.readRange`、`partSize`、`appendPart`、`commitPart`、`dropPart`、扫描哈希读取与只读父目录放宽前的写入路径仍未统一复核真实路径，根内父目录在检查后被替换为 junction/符号链接时仍存在越界读写风险",
            "- 新增 `lanSyncAssertNativePathWithinRoot`（缺失目标向上找最近已存在祖先做真实路径包含校验；写入目标允许最终项为待替换链接但父目录真实路径必须在根内），`lanSyncGuardNativeReadPath`、`lanSyncPrepareNativeWritePath` 与读句柄打开后均二次复核；只读父目录放宽（`lanSyncBeginWritableParent`）前先复核链接与根边界；版本恢复与协作落盘同步纳入",
            "- `nativeSyncFs.readRange` 与 `/api/lan-sync/read` 共用无跟随读句柄；分片 `appendPart`/`commitPart`/`partSize`/`dropPart` 及 `/write`、`/write-bin`、`/upload-status` 全部校验根边界并拒绝分片链接/目录；分片追加改为先校验再按需截断、以显式偏移写入，覆盖写先复核句柄再 truncate，避免竞态清空或写穿根外文件，`fsync` 改用无跟随打开",
            "- 新增 `lanSyncRootConfinement0591ForTest` 自检：10 项跨端逻辑（真实路径越界、缺失目标祖先、读句柄关闭、分片截断追加、覆盖写不截断根外文件、独占临时文件与正常读写）与桌面端 4 项真实文件系统集成（readRange junction/文件链接、appendPart 分片/父链接、commitPart 链接分片与正常分片提交、partSize/dropPart/remove 链接），及 `lanSyncRootConfinement0591ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.590",
        title: "扫描失败路径防误删与本地状态未知保护",
        body: [
            "- 参考 Syncthing `scanErrors` 失败项模型：本机扫描阶段已上报目录读取失败与单文件 stat 失败，但三方比对阶段原先未使用这些失败路径；一个瞬时不可读子目录会让其下文件被当作「本机已删除」而传播删除到对端，或被当作本地缺少而从对端拉取/覆盖",
            "- `runThreeWaySync` 现将本机扫描错误收集为失败路径前缀集合（目录错误覆盖整棵子树，单文件错误只覆盖自身）：主循环对本机缺失且命中失败前缀的路径记录跳过并保留基线，不删除远端、不拉取、不推送；重命名捷径与批量删除推断同样排除这些路径",
            "- 批量删除防误扫安全阀的分子/分母同步扣除扫描失败路径，避免一个不可读子目录误报「本地目录只扫描到 N 项」或触发批量删除挂起；新增 `lanSyncScanErrorGuard0590ForTest` 自检（8 项：目录/嵌套目录/单文件扫描错误阻止远端删除并保留基线、阻止向未知本地拉取、不计入批量删除保护、健康路径与真实删除不受影响、临时基线清理）及 `lanSyncScanErrorGuard0590ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.589",
        title: "忽略规则与路径 Unicode 归一匹配",
        body: [
            "- 参考 Syncthing `605fd6d72`（ignore 解析与扫描路径采用同一种 Unicode 规范化）：`.stignore` glob 规则与待匹配相对路径统一按当前系统原生形式归一（macOS NFD、Windows/Linux/Android NFC），解决手写 NFC 规则在 macOS 命中不了 NFD 文件名、或在其它平台命中不了分解形式文件名的假阴性",
            "- `compileLanIgnoreRules` 在编译前对规则行做原生归一，`inspectLanIgnorePath` 与 `compileSyncthingIgnore` 在匹配前对相对路径做同样归一；原始规则文本仍按文件原样保留用于规则列表与命中提示，不改写磁盘文件名，也不改变自动规范化开关语义",
            "- 规则归一覆盖通配符、目录规则、`!` 取反、`(?i)` 大小写不敏感与字符类，`.stignore` / `#include` 展开、任务黑名单 `relPathAllowed` 与服务端 `/list` 剪枝共用同一匹配器；新增 `normalizeLanIgnoreUnicode` 与 `lanSyncIgnoreUnicode0589ForTest` 自检（12 项：平台原生形式、组合/分解互配、通配符与嵌套路径、目录规则、取反规则、任务 glob 过滤、原始规则文本保留、大小写不敏感、字符类、`.stignore` 集成忽略分解文件名与临时基线清理）及 `lanSyncIgnoreUnicode0589ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.588",
        title: "同内容捷径快照核验与条目一致性",
        body: [
            "- 参考 Syncthing `f07853b51`（应用元数据快捷路径前必须核验本地变化）与 `d6d0181f7`（仅拉取核对条目一致性不能忽略内容证据）：首次同步和已有基线两侧都改后的「同内容仅补基线」捷径不再只凭扫描快照直接提交，先确认本机文件仍与扫描时一致",
            "- `lanSyncFirstSyncFastSameContent` 先判体积一致性：两侧体积都已知且不同直接判定不同（即使声明了相同哈希也不采信）；mtime ≤2s 快捷路径仅在两侧体积都已知且相等时生效，体积未知（如移动端内核扫描返回 -1）返回 null 继续探体积/读内容哈希比对",
            "- 新增 `lanSyncVerifyScannedLocalItem`：在提交同内容基线前用 `localFs.stat` 核对文件仍存在、大小与扫描快照一致、mtime 偏差不超过 2 秒；文件缺失、大小/mtime 变化或 stat 抛错时，`firstSyncSameContent` 与 `sameContentAcrossSides` 返回 stale，同步跳过该路径且不写文件、不覆盖旧基线，等待下一轮重新扫描，避免拿过期本机元数据误判已同步或覆盖新改动",
            "- 新增 `lanSyncShortcutVerify0588ForTest` 自检（11 项：体积一致性优先于哈希、mtime 捷径要求体积已知且相等、本地快照核验接受未变、拒绝缺失/大小变化/mtime 变化/缺 mtime/stat 异常、首次同步同内容提交基线、首次同步快照过期跳过且不写基线、无内容读写、已有基线同内容提交基线、已有基线快照过期不覆盖基线、无内容读写、临时基线清理）及 `lanSyncShortcutVerify0588ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.587",
        title: "隧道写入参数边界与协议错误回传",
        body: [
            "- 参考 Syncthing `ab8dcf844`（把坏数据触发的异常转为协议错误）与 `f1d631d66`（目录/文件条目一致性校验）：设备隧道分块写入对 `writeBegin` / `writeBlock` / `writeFinish` 的文件大小、偏移、mtime、路径、Base64 与块哈希做严格边界校验，坏参数返回 400 协议错误而不是被 `Number(x)||0` 静默当成 0 或转发后变成 502",
            "- 新增 `lanSyncProtocolError`（`code=LAN_PROTOCOL_ERROR`、`status=400`）与 `parseLanSyncWriteSize` / `parseLanSyncWriteOffset` / `parseLanSyncWriteMtime` / `isLanSyncStrictBase64` / `normalizeLanTunnelWriteRequest`：大小必须为正安全整数且不超隧道上限，偏移必须显式提供非负安全整数（不再缺省回退 0），mtime 须为非负有限毫秒数，块数据须为带填充的标准 Base64，路径须非空；`/api/lan-sync/write-begin|block|finish|abort` 在转发 agent 前统一规范化校验并返回 400",
            "- agent 执行层 `executeAgentOp` 使用同一组解析函数：`writeFinish` 必须携带与 `writeBegin` 一致的完成大小，`writeBlock` 在任何写盘前校验偏移/数据/长度/哈希，所有协议错误保留 `status`/`code`；agent WebSocket 失败响应回传 `status`/`code`，服务端 `forwardToAgent` 还原错误属性，HTTP 路由经 `lanSyncBodyErrorStatus` 统一映射 400；`writeAbort` 与路径参数同样走协议校验",
            "- 新增 `lanSyncWriteProtocol0587ForTest` 自检（14 项：协议错误结构/状态映射、写入大小/偏移/mtime 解析、严格 Base64 校验、HTTP writeBegin/writeBlock/writeFinish+writeAbort 规范化、真实执行器拒绝非法 begin、接受合法 begin、拒绝非法 block 参数、断点 resync 与有效块接收、完成大小不一致拒绝且正确 finish 落盘回读、配置恢复与清理）及插件钩子 `lanSyncWriteProtocol0587ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.586",
        title: "归档目录权限、拒绝重定向与连接加固",
        body: [
            "- 参考 Syncthing `5464970c5`（确保版本器归档目录可写并复制源目录权限）与 LocalSend `d99988eb`（局域网请求忽略系统代理与重定向）、`612aeef2`（按 IP 限制入站连接并设置 TCP keepalive/关闭 Nagle）：版本归档目录遵循源目录权限且始终可写，局域网请求不再跟随重定向，入站连接更快释放掉线连接",
            "- 版本归档目录（`copyLocalFileToArchive` 原生后端）：`lanSyncArchiveDirPlan` 将版本根/`versions`/`trashcan` 识别为结构目录，其后的父目录逐级映射源目录；新建归档子目录按 `lanSyncArchivedDirPerm` 复制源目录 group/other 权限并 `chmod` 覆盖 umask、始终补齐当前用户 `rwx`，已存在的归档目录（例如历史只读目录）只补齐 `u+rwx` 而不改动其他权限位；仍先执行父级符号链接校验，遇到符号链接或同名文件占用拒绝",
            "- 局域网请求拒绝重定向：浏览器直连 `lanFetchDirect` 显式使用 `redirect: \"manual\"`，遇到 `opaqueredirect` 或 301/302/303/307/308 抛出 `RedirectError` 并标记最终错误；`lanHttpRequest`、二进制分片读取 `lanReadRangeRaw` 与写入 `lanWriteRangeBytes` 不再回退内核代理或 JSON 链路；Node 与内核代理返回的 3xx 同样转为 `RedirectError`，避免认证令牌或文件内容被转发到重定向目标",
            "- 入站连接加固：`attachLanHttpConnectionLimit` 放行连接后调用 `tuneLanHttpAcceptedSocket`，设置 `setNoDelay(true)` 与 `setKeepAlive(true, 60000)`，降低小包延迟并让离开局域网但未正常断开的半开连接尽快释放连接名额；单个 socket 设置失败不影响其余防护",
            "- 新增 `lanSyncHardening0586ForTest` 自检（10 项：归档目录权限补齐、默认/自定义版本根与 trashcan 目录映射、根级文件映射、重定向状态精确集合、socket 选项容错、真实临时目录归档权限修复、正常 HTTP 直连与完整请求放行、重定向直连拒绝、重定向完整请求拒绝）及插件钩子 `lanSyncHardening0586ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.585",
        title: "零长度分片读取与边界校验",
        body: [
            "- 参考 Syncthing `6be1ff848`（fix(protocol): handle zero-size requests）：局域网同步分片读取显式传入 `length=0` 时保留为合法零字节请求，不再用 `Number(x) || CHUNK_BYTES` 回退成整块 `CHUNK_BYTES` 或强制至少 1 字节；仅缺省/空串时使用默认分块长度",
            "- 新增 `parseLanSyncReadOffset`、`parseLanSyncReadLength`、`planLanSyncReadRange` 与 `clampLanSyncRangeWindow`，统一 `/api/lan-sync/read`、`/api/lan-sync/read-bin`、设备隧道 `readRange` 转发与 `handleAgentOp` 的范围解析：负数、小数、非数字、超安全整数等非法 offset/length 返回 400「读取范围参数无效」，超大 length 钳制到 `CHUNK_BYTES`；零长度请求不占用入站请求预算、不读取文件内容并返回空 data/size=0 与真实 total/eof",
            "- 原生 `nativeSyncFs.readRange`、移动端内核 `kernelSyncFs.readRange` 与共享存储 `sharedSyncFs.readRange`（底层 `sharedReadRange`）统一按零长度窗口返回真实 total（共享存储不再在零字节循环里把 total 误报为 0）；旧版整文件读取与非法文件名/路径边界保持原语义",
            "- 新增 `lanSyncZeroSize0585ForTest` 自检（10 项：显式 0 与缺省/空串区分、非法值与上限钳制、offset 解析、文件中段零长度非 EOF、文件末尾零长度 EOF、小文件钳制 EOF、默认分块上限、整文件旧路径不变、非法范围拒绝、窗口边界钳制）及插件钩子 `lanSyncZeroSize0585ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.584",
        title: "重命名类型校验与忽略文件符号链接读取",
        body: [
            "- 参考 Syncthing `a5cbeeafe`（improve symlink resilience in file shortcut）与 `c1d8045d8`（allow loading ignore patterns behind symlink）：同步重命名捷径在改名前后都校验普通文件，忽略规则文件按 `OptFollow` 语义允许最终项为符号链接",
            "- 重命名捷径 `renameNativeFile`（本机同步与对端 `/rename` 入口共用）在改名前后执行 `lstat`：源为目录/符号链接时以 `LAN_NOT_REGULAR_FILE` 拒绝，目标为符号链接或已存在的普通文件时拒绝并保留原文件，不再把目录或链接项当文件搬走；被拒绝的配对仍回退为普通「删旧 + 同步新」流程",
            "- `SyncFs.read` 新增可选 `allowSymlinkFinal`，仅根目录 `.stignore` 与 `#include` 引用文件传 `true`；新增 `lanSyncGuardNativeFollowFinalPath` 仅放行最终项符号链接，父级目录仍禁止穿越符号链接/junction，打开后继续用 `fstat` 校验句柄必须是普通文件，其余读取保持 Unix `O_NOFOLLOW` + `lstat` 复查不变",
            "- 新增 `lanSyncFsGuards0584ForTest` 自检（9 项：.stignore/#include 放行标记、原生忽略文件允许最终项链接且默认读取仍无跟随并拒绝目录链接、重命名拒绝目录/链接源与链接目标/已存在目标、普通文件与仅大小写改名放行、改名后非普通目标拒绝）及插件钩子 `lanSyncFsGuards0584ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.583",
        title: "同步扫描取消与拉取前磁盘预检",
        body: [
            "- 参考 Syncthing `f7f2e7c70`（check if context canceled when scanning）与 `42db6280e`（earlier free-space check）：本端原生、内核与移动端共享存储扫描响应取消信号，遍历目录、文件与哈希阶段遇到中止立即抛 `AbortError`，同步引擎按「已取消」收尾、不记扫描错误或失败项；内核/共享扫描无论成功、取消或出错都在 `finally` 复位 agent 扫描状态，避免对端一直显示正在扫描",
            "- `SyncScanOptions` 新增 `signal?: AbortSignal`，`walkFilesAsync` 及 `nativeSyncFs` / `kernelSyncFs` / `sharedSyncFs` 三套扫描均接入 `throwIfLanScanAborted`；`runThreeWaySync` 将取消信号传入 `localFs.scan`，中途取消返回 `cancelled: true` 且不产生推送/拉取/跳过记录",
            "- `doPull` 在创建临时分片与发起 `remote.read` 前，按对端已知文件体积预检磁盘余量（`minDiskFreeBytes` + 最小磁盘余量），空间不足直接进入「拉取失败: 本地磁盘空间不足…」并跳过，不再先下载再失败；体积未知时保留下载后校验作为兜底",
            "- 新增 `diskFreeBytesForTestOverride` 与 `lanSyncScanAbort0583ForTest` 自检（8 项：walk 取消/正常遍历、原生与共享扫描预取消、真实内核扫描取消后状态复位与清理、三方同步传动取消信号、拉取磁盘预检阻断与充足放行）及插件钩子 `lanSyncScanAbort0583ForTestHook`；全部改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.582",
        title: "分块写入块哈希强制校验",
        body: [
            "- 参考 Syncthing `f6428af4c`（always expect & validate block hash in requests）与 `58d7abfae`（严格接收哈希）：设备隧道分块写入协议要求每个分块必须携带规范块哈希 `sha256:<64位小写十六进制>`，缺失、格式非法或与收到的分块字节 SHA-256 不一致时一律拒绝写盘并给出明确中文错误（缺少分块哈希 / 块哈希格式无效 / 块校验失败 offset=…）",
            "- 发送端在 `fs.writeStream` 分块前对实际发送字节计算一次 SHA-256 并随每个 `writeBlock` 请求传递，`lanWriteBlock` 发送前再次拒绝缺失或非法块哈希；`/api/lan-sync/write-block` 入站入口先严格校验声明格式（400），设备隧道 agent 写入前对解码后的分块内容做完整哈希比对，拒绝写入不消耗进度，正确分块仍可从断点继续",
            "- 新增 `normalizeLanBlockHash`、`computeLanBlockHash`、`verifyLanBlockHash`、`lanBlockHashErrorMessage`、`LAN_BLOCK_HASH_FORMAT_HINT` 与 `lanSyncBlockHash0582ForTest` 自检（覆盖标准向量、空分块向量、缺失/短哈希/大写/错误前缀/尾随字符、错误哈希拒绝及真实 `writeBegin`/`writeBlock`/`writeFinish` 落盘内容校验）和 `lanSyncBlockHash0582ForTestHook`；旧版未发送块哈希的对端需同步升级，所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.581",
        title: "收藏与最近设备指纹固定校验",
        body: [
            "- 参考 LocalSend `179ac170`：最近连接与收藏设备再次拨号/发送时固定使用已保存指纹——HTTPS 以证书指纹固定，HTTP 以保存或声明的指纹作为唯一依据，地址上应答设备指纹不一致时直接拒绝并提示「设备指纹不匹配：目标地址上的设备不是已保存的收藏或最近设备」",
            "- `lanTempLocalSendProbe` / `runLanLocalSendProbe` / `lanTempLocalSendPing` / v2 register / v3 nonce+register 全链路透传并核对期望指纹，v2 不可用回退 v2 info 与 v3 时继续固定同一指纹；指纹不匹配立即终止、不再回退，也不计为网络不可达；手动输入地址首次连接保持信任首次使用",
            "- 设备面板快照、临时传送对话框附近/离线收藏列表与收藏通道探测均保留 HTTP 收藏指纹供发送前核对，修复此前 HTTP 收藏在快照与列表中丢失指纹的问题；新增 `normalizeLanLocalSendFingerprint`、`resolveLanLocalSendPinnedFingerprint`、`assertLanLocalSendExpectedFingerprint`、`LAN_LOCALSEND_SAVED_FINGERPRINT_MISMATCH_MESSAGE`、`lanTempFavoritePin0581ForTest` 自检及 `lanTempFavoritePin0581ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
            "- 修复移动端经内核新版网络代理访问上游返回 404 的 LocalSend v3 探测时，被误判为代理端点不可用并永久回退旧代理导致后续请求响应为空的问题：现按 `siyuan-proxy-*` 响应头区分上游 404 与旧内核缺少代理端点，且仅在新端点真正不可用时回退旧代理",
            "- 修复移动端 WebView 无 Node `crypto`/`Buffer` 时第三方互传 v3 回退握手无法生成/校验 nonce 的问题：优先使用 Node `crypto.randomBytes`，缺失时回退 Web Crypto `crypto.getRandomValues`，base64 编解码与严格校验改用纯 `Uint8Array` 实现，安卓模拟器 v3 指纹固定匹配/不匹配用例通过",
        ].join("\n"),
    },
    {
        version: "0.6.580",
        title: "公告应答探测与不可达诊断",
        body: [
            "- 参考 LocalSend `discovery/mod.rs` `answer_announcement` / `dial` / `DEFAULT_DISCOVERY_TIMEOUT` 与 `discovery/store.rs` `DiscoveryEvent::Unreachable`、`nearby_devices_provider.dart` 日志：第三方互传组播公告本身未认证，不再直接加入在线设备表；收到公告后向公告声明的通道回发 `register` 探测（默认 500ms 超时，HTTPS 固定公告声称的证书指纹，v2 返回 404/405/501 时回退 v3 `nonce + register` 并继续固定同一指纹）",
            "- 探测成功后才以响应确认设备并写 `[DISCOVER] 名称 (地址, model: 型号)` 调试日志，同一公告突发的并发探测合并为一次请求；未确认设备探测不可达时只写 `[UNREACHABLE] 名称 (地址:端口): 原因` 并把该通道标记为失败，不进入在线设备表、不会被当作发送目标；对端已应答但 HTTP 状态错误或响应无效不按不可达处理",
            "- 已确认设备后续探测失败时保留原设备信息与别名、不误报 `[UNREACHABLE]`，仅记录对应通道失败；新增 `answerLanTempLocalSendAnnouncement`、`formatLanLocalSendDiscoveryDebugLine`、`formatLanLocalSendUnreachableDebugLine`、`isLanLocalSendUnreachableProbeError`、`lanTempAnnouncementProbe0580ForTest` 自检及 `lanTempAnnouncementProbe0580ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.579",
        title: "同名文件序号递增去重",
        body: [
            "- 参考 LocalSend `file_path_helper.dart` `FilePathStringExt.withCount` 与 `file_saver.dart`：同名文件自动改名遇到已带 ` (1)` 等序号的文件名时不再叠加为 `name (1) (1)`，而是替换式递增为 `name (2)`",
            "- 保持无扩展名文件不追加尾点、扩展名大小写不变、隐藏文件前导点属于文件名（`.bashrc` → `.bashrc (2)`、`.config.json` → `.config (2).json`）；统一用于临时接收批次去重、桌面端同名文件/父级目录冲突与移动端共享存储同名文件/父级目录冲突解析",
            "- 保留原有同名覆盖、自动改名与父级目录冲突防护策略；新增 `lanTempNameWithCount` 与 `lanTempNameCount0579ForTest` 自检及 `lanTempNameCount0579ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.578",
        title: "收藏设备别名自动刷新",
        body: [
            "- 参考 LocalSend `nearby_devices_provider.dart` `RegisterDeviceAction` 与 `favorites_provider.dart` `UpdateFavoriteAction`：发现并确认设备（出站/入站确认、注册探测等）时，若该设备已在收藏中且未自定义别名（`customAlias` 不为 true），自动用设备最新自报名刷新收藏名称",
            "- 自定义别名的收藏保持不变；优先按 `deviceId` 匹配，并兼容按设备/证书指纹匹配历史收藏；未收藏设备不会因发现被自动加入，空别名与同名别名不触发写入；桌面端与安卓移动端共用同一实现",
            "- 新增 `syncLanTempFavoriteAlias` 与 `lanTempFavoriteAlias0578ForTest` 自检及 `lanTempFavoriteAlias0578ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.577",
        title: "分级快速发现扫描",
        body: [
            "- 参考 LocalSend `StartSmartScan` / `StartStagedScan` / `discover_staged` / `discover_known_http_channels`：局域网互传扫描改为分级快速发现，先主动公告并探测收藏的已知 LocalSend 通道，等待 1 秒宽限期后仅当期间没有任何设备被确认（新设备或已知设备重新确认）才回退 /24 子网探测，且默认最多扫描前 3 个 IPv4 网卡",
            "- 新增发现确认累计计数器 `getLanDiscoveryConfirmationCount`（出站 register 成功与入站请求确认都会累加），收藏通道优先走 v2 register（HTTPS 使用保存指纹固定校验），404/405/501 回退 v3 nonce+register 握手；确认到设备即跳过昂贵的子网扫描，并在结果中合并收藏与子网发现的设备去重",
            "- 局域网收发面板与设备侧栏的「扫描」入口统一接入分级扫描并显示是否快捷跳过子网；保留原 `/24` 子网扫描与测试接口不删除",
            "- 新增 `buildLanLocalSendFavoriteChannels`、`startLanLocalSendStagedScan`、`lanTempStagedScan0577ForTest` 自检及 `lanTempStagedScan0577ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.576",
        title: "网页共享下载文本预览",
        body: [
            "- 参考 LocalSend `web_download_preview_test.dart`、`message_preview.dart` `createMessagePreview` 与 `send_controller.dart` `buildWebDownloadState`：仅当共享恰好 1 个文本文件时，在共享下载清单与网页下载页内联展示文本预览",
            "- 预览内容限制在 16 KiB 以内并采用严格 UTF-8 解码；多文件共享、非文本文件、超出大小限制、非法 UTF-8 或包含 NUL 字节时自动省略 `preview`，读取失败静默跳过不阻断共享与下载",
            "- 网页下载页新增「文本预览」框与「复制文本」按钮（优先 Clipboard API，失败时回退 `execCommand(\"copy\")`），切换为多文件、非文本或错误状态时自动清空预览；下载与共享功能保持不变",
            "- 新增 `buildLanTempDownloadTextPreview` / `shouldLanTempEmbedDownloadPreview` 与 `lanTempWebDownloadPreview0576ForTest` 自检及 `lanTempWebDownloadPreview0576ForTestHook`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.575",
        title: "局域网同步忽略对端删除",
        body: [
            "- 参考 Syncthing `FolderConfiguration.IgnoreDelete` 新增任务级「忽略对端删除」开关（`ignoreDeletes`）：对端发来的删除直接忽略，本端文件与基线保持原样、不写「对端已删除」忽略标记、不阻断后续回传；即使同时开启「跟随删除」也仍以忽略对端删除为准",
            "- 被忽略的删除不计入需处理项（摘要保持已同步/完成度 100%），同步报告与侧栏历史新增「忽略远端删除」计数与文件行，详细日志记录 `ignored-delete-skip`；本端修改后仍会重新推送并重建对端文件，本端删除也仍正常传播到对端",
            "- 新增 `lanSyncIgnoreDelete0575ForTest` 自检与 `lanSyncIgnoreDelete0575ForTestHook`（跨平台内存文件系统与内存远端）：覆盖远端删除后本端保留、摘要同步中、本端修改重推、本端删除传播与未开启时对照报告 `remoteDeleted`；所有改动并入现有 `src/`，未新增模块目录或独立插件",
        ].join("\n"),
    },
    {
        version: "0.6.574",
        title: "移动端第三方互传 HTTP 发送与探测",
        body: [
            "- 安卓等无 Node http/TLS 的移动端环境可直接向 HTTP 第三方互传（LocalSend v2/v3）设备发送文本与文件：`localSendRawRequest` 在桌面继续使用 Node 直连与 HTTPS 证书固定，移动端回退到思源内核网络代理（`/api/network/proxy`）；`localHttp` 支持二进制请求体与外部 `AbortSignal` 取消",
            "- 第三方互传发送端支持内存虚拟文件与移动端 `shared://` 共享目录源：`lanTempLocalSendSendPaths` 复用临时传送的扫描/校验/哈希逻辑，按文件选择流式 Node 上传或经内核代理二进制上传，保留 2 路并发、422 校验重试、PIN 与 `/v2/cancel` 取消会话；单文件移动端上限 64 MB，HTTPS 对端给出明确桌面端限制提示",
            "- 新增 `lanTempLocalSend0574ForTest` 自检与 `lanTempLocalSend0574ForTestHook`：覆盖 URL 解析、UTF-8 JSON/错误响应、HTTPS 限制及可选 mock 服务 ping/prepare-upload/upload 端到端验证；所有改动并入现有 `src/`，未新增模块目录或独立插件；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.573",
        title: "网页互传上传进度与取消上传",
        body: [
            "- 网页互传上传页（`GET /` / `?mode=upload`）改为通过 `XMLHttpRequest` 上传并通过 `upload.onprogress` 实时展示逐文件百分比与已发送/总大小（如「上传中 42%（4.2 MB / 10.0 MB）」），发送完成显示「已发送，等待接收方校验…」，保留原有校验不一致自动重试与进度列表",
            "- 上传过程中显示「取消上传」按钮：点击后立即中止等待接收方确认的清单请求（`AbortController`）和当前上传 XHR，向接收方回发 `/api/localsend/v2/cancel?sessionId=…` 清理暂存会话与半成品，尚未上传的后续文件标记「已取消」，随后恢复页面按钮与选择状态；取消不会把当前文件记为失败，也不会继续发送剩余文件",
            "- 新增 `lanWebUploadProgressInfo`（进度百分比与文案格式化）与 `lanWebUploadCancel0573ForTest` 自检（进度取整/钳制/未知总量、取消按钮、XHR 进度、取消通知、内嵌脚本语法），所有改动并入现有 `src/`，未新增模块目录或独立插件；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.572",
        title: "临时收发与共享下载磁盘余量保护",
        body: [
            "- 临时接收与共享下载增加写入前磁盘空间校验（参考 Syncthing MinDiskFree 思路，并沿用工作空间最小磁盘余量配置）：接收目录空间必须容纳本次剩余字节并额外保留至少 256 MB 兜底，配置了 `lanSyncMinHomeDiskFree`（MB 或百分比）时取更严格值；空间不足返回明确中文错误「接收目录磁盘空间不足：需要 X（其中需保留 Y），当前可用 Z」，不开始写盘",
            "- 三个接收入口统一保护：私有临时传送 offer/分片上传、第三方 v2 互传 prepare-upload/upload 与 v2 共享下载客户端；准备阶段提前以 507 拒绝整单空间不足，上传分片/整文件前按会话未完成文件剩余总量复查（目录变更后也生效），共享下载创建 `.part` 临时文件前校验声明大小；空间不足的失败会话按既有路径清理暂存目录与半成品，移动端与 `shared://` 共享目录无法读取 `statfsSync` 时安全跳过",
            "- 新增 `lanTempDiskSpace0572ForTest` 自检（默认 256MB 兜底、固定 MB/百分比配置取严格值、空间不足/未知容量、真实 `statfsSync` 目录与未创建目录父级探测、超大余量配置阻断、共享目录跳过）；所有改动并入现有 `src/`，未新增模块目录或独立插件；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.571",
        title: "共享根路径无跟随读取与分片临时文件加固",
        body: [
            "- 局域网同步服务端读取/stat 补齐路径边界：共享根 `/api/lan-sync/read`、`/read-bin`、`/stat` 与客户端本机同步读取/stat 统一拒绝任务根内父级或最终项符号链接与目录联接，拒绝非普通文件；Unix 使用 `O_NOFOLLOW` 打开并在打开后复查 `lstat`/`fstat`，降低检查后被替换的竞态；越界读取返回 403 且不泄露根外内容",
            "- 分片临时文件与原子写加固：新分片临时文件以独占方式创建，断点续传追加使用无跟随打开并校验为普通文件；原子写临时文件独占新建，覆盖目标时不再跟随最终项符号链接；`/write`、`/write-bin` 超长分片在落盘前即校验并拒绝，避免污染已有临时文件",
            "- 新增 `lanSyncPathSafety0571ForTest` 自检（普通文件读取、路径穿越拒绝、父级/最终项链接拒绝、链接越界读取不泄露、断点分片追加与目录临时文件拒绝、最终项链接覆盖不写穿目标）；所有改动并入现有 `src/`，未新增模块目录或独立插件；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.570",
        title: "同步服务端入站请求体边界与 413 回包",
        body: [
            "- 同步 HTTP 服务端入站请求体读取补齐声明长度预检、分块累计限流与连接中断收口（参考 LocalSend/Rust 入站边界与 Syncthing 既有提交 `7eee65afc` 的协议消息边界思路）：`Content-Length` 或 `Transfer-Encoding: chunked` 累计超过 96 MiB 时不再直接 `req.destroy()` 断开连接，而是保留连接把 413 JSON「请求体过大（上限 96 MiB）」回给对端并丢弃剩余请求体；读取途中连接断开/被中止时立即以「请求体读取中断」结束等待，不再悬挂泄漏，空 `Content-Length` 按未声明处理",
            "- 同步服务端全部入站 JSON 与二进制写接口统一映射请求体边界（`/api/lan-sync/list`、`/api/lan-sync/agent/temp/*`、`/api/lan-sync/write`、`/api/lan-sync/write-bin`、`/api/lan-sync/write-begin|block|finish|abort`、`/api/lan-sync/delete`、`/api/lan-sync/rename`、`/api/lan-sync/collab/push`）：413 原样返回上限错误，连接中断按 400 回包，其余业务错误保持原 500/502 状态码；`write-bin` 二进制分片与设备隧道写入同样受保护",
            "- 同步服务端新增 `Expect: 100-continue` 预检：声明 `Content-Length` 超过 96 MiB 时直接回 413 并关闭连接，不再先发送 `100 Continue` 诱导对端上传；未超限的 `Expect: 100-continue` 请求照常发送 `100 Continue` 后进入正常处理",
            "- 新增 `lanTempEnhancements0570ForTest` 自检（真实本地 HTTP 服务：正常请求体 200、声明超限 413、分块累计超限 413、客户端中途断开触发 400 中断收口、`Expect: 100-continue` 正常小请求继续与超限声明提前 413）；参考仓库本地 HEAD 未变化，所有改动并入现有 `src/`，未新增模块目录或独立插件；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.569",
        title: "局域网响应边界与版本命令环境过滤",
        body: [
            "- 本地 HTTP 客户端读取响应增加字节上限与截断检测（参考 Syncthing 既有提交 `604b5e166` / `2d2ffc160`）：通用 localHttp 默认响应上限 64 MiB，可调用方覆写；声明 Content-Length 超限立即拒绝，流式分块超限立即销毁连接并返回「响应体过大（上限 N KiB）」，Content-Length 与实际字节不符或连接中断返回「响应不完整 / 响应被截断或连接中断」；浏览器/移动端内核代理路径在读取前检查声明长度并对响应流累计限流，已拿到代理响应后超限/截断不再回退旧代理重发",
            "- 临时收发客户端响应边界对齐（参考 LocalSend 既有提交 `d73532df` 的服务端请求体限制）：插件私有临时接口 JSON 响应上限 8 MiB，第三方局域网互传 JSON 响应上限 4 MiB、上传响应上限 1 MiB；声明长度与分块超限、截断响应均快速失败并清理 TLS/请求连接，避免异常对端通过超大或截断响应拖垮内存或让发送任务卡住",
            "- 外部版本命令环境变量过滤（参考 Syncthing 既有提交 `97cb72a60`）：执行外部版本命令时不再把宿主环境里的鉴权令牌、密码、API Key、Cookie、Session、STGUIAUTH/STGUIAPIKEY 等凭证类变量传给子进程；保留 PATH、HOME、GIT_AUTHOR_NAME 等常规环境，任务里填写的自定义环境变量仍可覆盖，文件夹/文件上下文变量由插件注入",
            "- 新增 `lanTempEnhancements0569ForTest` 自检（环境过滤断言、真实本地 HTTP 服务端声明/分块超限与截断响应、LocalSend JSON 成功/超限/截断路径）；参考仓库本地 HEAD 未变化，所有改动并入现有 `src/`，未新增模块目录或独立插件；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.568",
        title: "WebSocket 入站边界与临时接口 413 加固",
        body: [
            "- 设备隧道与版本通知 WebSocket 增加入站帧/消息硬上限（参考 Syncthing 既有提交 `7eee65afc`）：设备隧道单帧与分片重组消息上限 64 MiB，版本通知通道上限 1 MiB；解析帧头时即校验 64 位长度、RSV 保留位、控制帧长度/分片与续帧顺序，超限或协议错误在分配负载前以关闭码 1009/1002 回包并断开，避免畸形超大帧拖垮渲染进程",
            "- 修复设备隧道心跳超时后的僵尸连接残留：心跳超时或重连替换统一走 close() 发送关闭帧并触发 onClose，从注册表移除连接，立即拒绝挂在该连接上的转发请求并停止空闲心跳；设备共享根列表与查找跳过已断开连接，移动端重新连接后可立即恢复正常同步",
            "- 插件私有临时传送接口（`/api/lan-sync/temp/offer|upload|cancel`）JSON 请求体超限改为返回 413 且不再强制销毁连接（参考 LocalSend 既有提交 `d73532df`），发送端能收到明确「请求体过大」响应；非法 JSON 仍返回 400，取消接口保持原有容错",
            "- 新增 `lanTempEnhancements0568ForTest` 自检（帧头边界矩阵、分片消息超限/合法拼接/孤立续帧/关闭清理、设备隧道与版本通道超限关闭、真实 HTTP 大请求体 413），完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.567",
        title: "网页互传异常复位、下载文件名编码与忽略规则边界",
        body: [
            "- 网页互传上传页异常复位（参考 LocalSend 既有提交 `b6225263`）：提交文件清单后若响应不是合法 JSON、缺少 sessionId 或 files 清单，界面给出明确错误并恢复「开始上传 / 选择文件夹」按钮与可选状态；上传阶段包裹异常兜底与 finally 收尾，任何未预期异常都不会让界面永久停在「正在上传…」；新增 startUploadSafe 包装事件入口并捕获未处理拒绝",
            "- 共享下载文件名按 RFC 5987 编码：Content-Disposition 同时输出 ASCII 回退 filename 与 filename*=UTF-8'' 编码（清理引号、CR/LF 控制字符与路径分隔符，空名回退 download.bin），浏览器下载中文/空格/特殊字符文件名时保持原名且响应头不注入",
            "- 忽略规则 globstar 目录模式边界（参考 Syncthing 既有提交 `b8a255cc9`）：模式恰好为 `**/` 时只匹配目录本身，不再按目录尾斜杠剥离后展开为无尾斜杠 `**`，因此 `!**/` 只取消目录忽略而不会误取消普通文件；补充 `lanTempEnhancements0567ForTest` 自检",
            "- 参考审计：复核 LocalSend `f9b0e361`（接收文件名与已有目录同名时自动改名，现有 existsSync 判断已覆盖并纳入桌面对照）、`8e999736`（毫秒级会话进度除零，现有 computeLanTempProgressStats 已保护 elapsed 下限）；复核 Syncthing / Syncthing Android 本地 HEAD 未变化；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.566",
        title: "第三方互传并发上传与校验和字节进度",
        body: [
            "- 第三方局域网互传 v2 发送端上传阶段启用 2 路并发（参考 LocalSend 既有提交 `61cf06be`）：各文件沿用各自 token 与 422 校验重试，任一路失败或取消时统一中止其余上传并保留首个真实错误，完成清单仍按原扫描顺序回填；进度按已完成字节与在传文件已发送字节汇总",
            "- 校验和按字节显示进度（参考 LocalSend 既有提交 `fe1bc539`）：开启 SHA-256 校验和后，本地文件与文本/剪贴板临时发送的进度消息显示当前文件序号、已处理/总字节与百分比；进度条继续沿用原有字节统计",
            "- 特殊字符 PIN 查询串统一编码（参考 LocalSend 既有提交 `82abda32`）：新增统一查询串拼接入口，确保含 `+ & # %`、空格与非 ASCII 字符的 PIN 在准备上传、共享下载与临时请求中编码往返；补充 `lanTempEnhancements0566ForTest` 自检",
            "- 参考审计：复核 LocalSend 文本链接判定、剩余时间显示，Syncthing 版本器体积上限与自身连接统计，Syncthing Android 定时窗口热生效与空备份路径处理均已有实现覆盖；完成独立测试库桌面与安卓模拟器验证",
        ].join("\n"),
    },
    {
        version: "0.6.565",
        title: "支持包私钥脱敏与表单回车确认",
        body: [
            "- 诊断支持包配置脱敏范围扩展至私钥字段（参考 Syncthing 既有提交 `9e262d84d`）：`config.redacted.json` 中自定义 HTTPS 证书私钥 `lanTempLocalSendTlsKey`、`lanTempLocalSendCustomKey` 及 TLS/签名/API 私钥类配置统一替换为「(已脱敏)」，不再随支持包导出；支持包 README 隐私说明与脱敏配置说明同步注明私钥已脱敏，`localsend-identity.json` 继续不包含 `privateKey`",
            "- 快捷重命名与收藏设备表单支持按 Enter 确认（参考 LocalSend 既有提交 `39584ae2`）：临时传送「快捷重命名」前缀输入框、收藏设备「添加/编辑收藏」的文本输入框按 Enter 与点击确认/保存等效，中文输入法组合输入（`isComposing`）期间不触发，勾选框与按钮不重复触发",
            "- 外部版本命令空白/空引号参数明确报错（参考 Syncthing 既有提交 `733f63592`）：命令仅含空白或 `\"\"`/`''` 时抛出「外部版本命令为空」，不再进入 spawn 返回系统 ENOENT 错误",
            "- 支持包脱敏自检与空白外部版本命令自检钩子补齐，完成独立测试库桌面与安卓模拟器验证，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.564",
        title: "发送源文件不可读真实报错",
        body: [
            "- 临时传送发送文件前与上传前重新校验源文件仍为可读普通文件且大小未变：源文件在扫描后、等待对方确认期间被删除、无权限读取或发生大小变化时，直接提示包含文件名与真实原因的「无法读取文件」错误并通知对端取消，不再把不可读的空文件当作空内容成功发送",
            "- 磁盘分片读取、移动端 shared:// 共享存储发送与发送端 SHA-256 校验读取补齐真实错误（含文件名、期望与实际字节数）；共享存储分片读取失败不再静默截断哈希",
            "- 第三方互传共享下载服务端在写 200 响应头前先打开源文件描述符：文件缺失返回 404、无法读取返回 500，下载流直接复用已打开句柄，避免 stat 后源文件消失时先返回成功头再给出空/截断内容",
            "- 新增发送源文件可读性测试钩子，完成独立测试库桌面与安卓模拟器验证，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.563",
        title: "互传校验失败自动重试",
        body: [
            "- 临时传送私有协议接收端在 SHA-256 校验不一致时不再直接判定失败：删除损坏分片并重置该文件进度，保留会话等待发送端从 0 重发，同一文件最多尝试 3 次，第 3 次仍不一致才失败并清理暂存",
            "- 临时传送私有协议发送端收到 422 校验不一致时自动重试当前文件（含空文件）并显示「校验不一致，重新发送（重试 n/3）」进度，不再直接中止整次发送",
            "- 网页互传上传页遇到 LocalSend v2 校验不一致响应（422 checksumMismatch）时自动重试最多 3 次，进度条显示「校验不一致，重试 n/3…」，减少浏览器上传偶发损坏导致的失败",
            "- 新增网页互传上传页 HTML 自检与校验失败自动重试实测，完成独立测试库桌面与安卓模拟器验证，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.562",
        title: "待确认接收独立超时与 HTTPS 协议徽章",
        body: [
            "- 临时接收待确认请求改为由独立超时定时器主动标记过期并通知界面，不再等待下一次请求进入时才惰性清理；超时后释放屏幕常亮、中止挂起上传并清理暂存目录，发送端等待确认的请求会立即收到超时拒绝",
            "- 局域网设备面板的附近设备与收藏设备、临时传送发送候选卡片新增第三方互传协议徽章：HTTPS 连接显示带锁图标「HTTPS」徽章，明文连接显示「HTTP」徽章，并移除原正文中的重复协议文字",
            "- 新增待确认接收定时器调试信息与立即到期触发实测，完成独立测试库桌面与安卓模拟器验证，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.561",
        title: "自定义 HTTPS 证书、扫描容错与待处理按钮换行",
        body: [
            "- 局域网收发调试「证书身份」新增「自定义 HTTPS 证书」：支持选择 PEM 或 DER 格式的自签证书与匹配的 PEM 私钥，校验自签与有效期、私钥匹配后应用并重启 HTTPS 互传旁路，展示当前证书来源与指纹；已配置证书损坏或不匹配时给出提示并回退自动生成证书，可一键恢复自动生成",
            "- 局域网同步扫描遍历时遇到文件或子目录瞬时消失（ENOENT/ENOTDIR）改为静默跳过，不再记为扫描错误；权限不足等其他错误仍照常上报到失败项",
            "- 临时接收待确认文本消息卡片的操作按钮行支持自动换行，窄屏下「复制文本 / 打开链接 / 验证发送方 / 接受 / 拒绝」不再横向溢出",
            "- 新增自定义证书校验/应用、扫描瞬时缺失容错与待处理操作行换行实测，完成独立测试库桌面与安卓模拟器验证，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.560",
        title: "局域网监听自愈、系统名称与系统时间格式",
        body: [
            "- 局域网同步服务监听自愈（参考 LocalSend 89303dcf / 63efbe6b）：监听 socket 意外关闭时清理运行状态并交给自动连接重启；回到前台、手动触发与后台周期会通过本机回环连接探测监听是否仍可接受连接，无响应时自动停止旧状态并重建监听，避免「状态显示运行中但实际已不可连接」",
            "- 回到前台时重新绑定设备发现（广播/组播）socket，移动端同时强制重连设备隧道，避免系统挂起后静默回收 socket（参考 LocalSend 63efbe6b）",
            "- 设备名称的「使用系统名称」按钮在移动端优先读取 User-Agent 中的设备型号（参考 LocalSend 7088cadd）：Android 解析设备段并去除 Build 后缀，iPhone/iPad 使用机型名，解析不到或占位型号时回退「SiYuan 移动端」",
            "- 临时传送接收历史、历史详情与收藏设备添加时间改为跟随运行环境的系统区域与 12/24 小时制格式，不再固定 zh-CN 与 24 小时制（参考 LocalSend 9529e915）",
            "- 新增监听探测/模拟失效、系统名称解析与系统时间格式测试钩子，完成独立测试库桌面与安卓模拟器实测，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.559",
        title: "局域网收发安全与自动关闭完善",
        body: [
            "- 首轮同步同内容快捷判定加固（参考 Syncthing 提交 f07853b51）：哈希算法一致时直接按哈希是否相同判定；两侧体积均已知且不同直接判为不同；仅当修改时间相差不超过 2 秒且无相反证据时才走快捷判定，否则回退原读取比对，避免把已修改文件误判为相同",
            "- 接收中取消改为二次确认（参考 LocalSend CancelSessionDialog）：确认框标题为「取消接收」，说明会通知对方且已收部分文件保留，按钮为「取消接收 / 继续接收」，确认后才取消并提示「已取消接收」",
            "- 临时传送完成 3 秒自动关闭倒计时（参考 LocalSend ProgressPage autoFinish）：发送/接收完成后显示「发送/接收完成，N 秒后自动关闭」，关闭按钮同步显示秒数，可点「取消倒计时」保持窗口打开；倒计时归零自动关闭并清理轮询",
            "- 新增首轮同步快捷判定与模拟接收完成测试钩子，完成独立测试库桌面与安卓模拟器实测，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.558",
        title: "临时收发缩略图、外部链接确认与冲突防护",
        body: [
            "- 临时传送发送清单与发送进度区为桌面端本机图片显示缩略图（参考 LocalSend SmartFileThumbnail）：单张上限 8 MB、最多 24 张，超限、非图片、读取失败或移动端自动回退原类型徽标，关闭窗口统一释放 Blob URL",
            "- 临时传送与网页互传的文件大小、速度统一改为十进制单位（1 KB = 1000 B，KB/MB/GB 固定一位小数，参考 LocalSend 1.18.0）",
            "- 接收文本消息支持任意安全 URI 链接（参考 LocalSend 1.15.4）：http/https 直接浏览器打开；obsidian://、mailto:、file:// 等外部协议先弹窗确认，取消时待确认请求不接收、不记入历史；拒绝 javascript:/data:/blob: 等主动协议与单字母协议",
            "- 接收落盘新增嵌套父目录冲突防护（参考 LocalSend 最终路径防覆盖思路）：父级目录段被已有同名普通文件占用时自动改写为「名称 (1)」等目录，已存在目录复用、原文件保留且不再因 mkdir 失败，覆盖桌面端与移动端共享存储",
            "- 新增消息链接解析、桌面接收目标解析测试钩子，更新局域网同步与收发说明文档",
        ].join("\n"),
    },
    {
        version: "0.6.557",
        title: "设备 ID 二维码与扫码识图",
        body: [
            "- 新增「设备 ID」二维码弹窗（参考 Syncthing Android DeviceIdDialogFragment）：局域网设备面板本机卡片新增「我的设备 ID」，在线/收藏/最近设备新增「设备 ID」入口，设备发现记录卡片新增「设备 ID」按钮；弹窗展示设备名称、当前设备徽标、设备 ID 二维码与只读设备 ID，可一键复制",
            "- 任务连接串与临时收发手动地址新增「识图 / 扫码识图」（参考 Syncthing Android QRScannerActivity 与 LocalSend 二维码）：选择本地二维码图片后离线解码（内置 jsQR，Apache-2.0），自动识别连接串、地址、令牌与 PIN 并填入表单，裸设备 ID 按局域网发现记录、在线设备与首选通道解析为可用地址",
            "- 设备面板与设备发现记录同时展示、复制设备 ID；新增识图解码、解析与设备 ID 弹窗测试钩子，桌面端与移动端窄屏样式对齐",
        ].join("\n"),
    },
    {
        version: "0.6.556",
        title: "全部重扫、全部取消忽略与收发页设备验证",
        body: [
            "- 局域网同步侧栏工具栏新增「全部重扫」（参考 Syncthing Android Rescan All）：逐任务重新扫描本地与对端并生成待处理计划，跳过正在运行的任务，完成后汇总生成计划数与失败任务，不修改任何文件",
            "- 待确认访问窗口新增「全部取消忽略」（参考 Syncthing Android Undo ignoring devices and folders）：一次清空已忽略设备与已忽略共享目录，之后这些访问重新进入待确认列表",
            "- 临时传送发送页选中带 HTTPS 证书指纹的第三方互传设备后显示「验证设备身份」，接收页对 HTTPS 已验证的发送方显示「验证发送方」，可直接查看两端按字典序拼接后的 16 个图标或 128 位文本指纹并复制（参考 LocalSend 发送/接收页验证按钮）",
            "- 设备发现记录与收发页共用同一套联合指纹算法与样式，桌面端与移动端窄屏均无横向溢出",
        ].join("\n"),
    },
    {
        version: "0.6.555",
        title: "网页互传文件夹递归上传与解压体积上限",
        body: [
            "- 网页互传上传页支持拖入或「选择文件夹」递归遍历文件夹：保留相对路径并按原目录结构保存到接收方，分批读取目录子项，统计并提示空文件夹、无法读取的文件与超过 2000 个文件上限，重复拖入自动去重，上传中与扫描中防止重入",
            "- 局域网同步 gzip+base64 解压在流式读取时限制解压后体积（默认与请求体上限一致 96 MiB），超限立即取消读取并报错，避免压缩炸弹占用内存；测试钩子可指定较小上限验证边界",
            "- 文件夹选择、相对路径预览与逐文件上传进度沿用现有界面，桌面端与移动端窄屏均无横向溢出",
        ].join("\n"),
    },
    {
        version: "0.6.554",
        title: "临时收发屏幕常亮、取消上传清理与请求边界校验",
        body: [
            "- 临时接收与发送进行中（等待接收免确认已接受或正在接收）保持移动端屏幕常亮，完成、取消、拒绝、失败、过期或清空后自动释放",
            "- 取消、关闭或拒绝正在接收的会话时立即中断在途上传并清理临时分片；已取消会话不会被迟到的数据流落盘或改写为失败状态",
            "- 第三方局域网互传 `prepare-upload` 请求体新增严格边界校验：文件数量、文件标识与名称长度、控制字符与保留键、类型、大小、协议、端口、下载布尔字段非法时返回 400/413，并避免令牌映射受到原型键污染",
        ].join("\n"),
    },
    {
        version: "0.6.553",
        title: "剪贴板粘贴发送、外发标识与 TLS 1.3 选项",
        body: [
            "- 局域网临时传送发送页新增「粘贴剪贴板」：剪贴板有文本时加入文本清单，否则读取剪贴板图片（PNG/JPEG/WebP/GIF/BMP）生成 `clipboard_日期_时间` 附件，可与文件、文本一起发送或移除，支持多设备后台发送与失败重试",
            "- 所有局域网同步、临时互传与自动切换探测的 Node 出站请求统一携带 `SiYuanVirtualTree/<版本>` User-Agent 并显式 `Connection: close`，避免复用失效连接",
            "- 设置页新增「第三方局域网互传 HTTPS 仅允许 TLS 1.3」开关（默认关闭保持 TLS 1.2 兼容），开启后 HTTPS 旁路服务端与内置发送端均要求 TLS 1.3",
            "- 网页互传页面与 JSON 响应补充 `X-Frame-Options: DENY`、`Cross-Origin-Resource-Policy: same-origin`、`Permissions-Policy`，CSP 增加 `frame-ancestors 'none'`",
        ].join("\n"),
    },
    {
        version: "0.6.552",
        title: "局域网重试、设备别名与本地状态差异",
        body: [
            "- 多设备后台发送失败任务新增「重试」按钮：沿用原发送目标与文件/文本清单重新创建后台任务，重试后旧任务不再重复触发",
            "- 设置页设备名称新增「随机别名」与「使用系统名称」按钮，生成后沿用保存设置生效；局域网发现与临时传送共用同一名称",
            "- 临时传送「接收文件」页新增更新说明横幅：升级后显示本次更新入口，可点击查看更新说明或关闭当前版本提示",
            "- 关闭网页互传时仍优先使用自定义 `web/error-403.html` 模板（缺失时回退内嵌 403 页面）",
            "- 文件夹状态新增「本机与全局不一致」提示与诊断行，文件夹状态窗口显示本机/全局差异标记",
        ].join("\n"),
    },
    {
        version: "0.6.551",
        title: "同步传输压缩与网页互传多网卡地址",
        body: [
            "- 任务与连接方式新增传输压缩 `never / metadata / always`，任务级优先于连接方式；兼容旧布尔值并显示压缩统计与诊断",
            "- 同步请求支持 gzip+base64 应用层压缩、自动回退与加密任务兼容，支持包导出压缩配置与统计",
            "- 网页互传枚举本机全部网卡 HTTP/HTTPS 地址，逐地址提供复制、二维码与放大显示",
        ].join("\n"),
    },
    {
        version: "0.6.550",
        title: "历史版本批量恢复与多设备后台发送",
        body: [
            "- 历史版本支持批量恢复与深合并，并保留恢复前快照",
            "- 临时传送新增多设备后台发送任务：可连续向多台设备并行发送，关闭窗口后继续运行，支持取消、移除与清空已结束任务",
        ].join("\n"),
    },
    {
        version: "0.6.549",
        title: "发现调试日志与发现缓存",
        body: [
            "- 发现调试中心新增最近发现记录、握手日志与缓存回退信息，便于排查同网段设备不可见问题",
            "- 更新发现通道探测与缓存记录，并在设置与诊断报告中展示",
        ].join("\n"),
    },
    {
        version: "0.6.548",
        title: "局域网收发调试中心与 v3 握手探测",
        body: [
            "- 新增局域网收发调试中心，集中展示发现、注册、连接与 HTTP 日志",
            "- 增加第三方互传 v3 nonce/register 握手探测，并在发现面板展示协议与 TLS 能力",
        ].join("\n"),
    },
    {
        version: "0.6.321",
        title: "更新说明、快速口述润色档案与 WAV 位深",
        body: [
            "### 更新说明（What's new）",
            "- 升级到新版本后自动弹出本次更新内容，也可随时从设置页或命令面板打开「更新说明」",
            "- 支持设置项关闭升级后自动弹出，并可一键复制当前更新说明",
            "",
            "### 快速口述润色档案",
            "- 快速口述支持管理多个 AI 润色档案（名称 + 整理要求），口述结束时按所选档案润色",
            "- 旧版「转写后用默认 AI 润色」开关会自动迁移为一个默认档案，润色失败仍插入原转写",
            "",
            "### WAV 位深与转码码率",
            "- WAV 转换、按段切分、多轨合并与音频清理支持 16 位整数 / 24 位整数 / 32 位浮点位深",
            "- 有损编码码率档位补充 24 kbps，并按编码格式保留最低码率保护",
        ].join("\n"),
    },
    {
        version: "0.6.320",
        title: "笔记内转写行编辑、音频文件信息与系统诊断",
        body: [
            "- 笔记内转写行支持按选区拆分为另一位说话人，或合并所选连续转写行；有同名无损 JSON 时同步重写转写文件与说话人名单",
            "- 新增音频文件信息对话框：WAV 优先读取 RIFF 头，展示时长、容器、编码、采样率、声道、位深与码率",
            "- 新增音频系统诊断报告：汇总音频能力、MediaRecorder MIME、WAV 编码支持、设备与系统声音标记、清理上限，并支持刷新与复制",
        ].join("\n"),
    },
    {
        version: "0.6.319",
        title: "音频清理平台上限与参与者名单",
        body: [
            "- 音频清理加入桌面/移动端字节、时长与解码样本上限保护，并按平台限制分段暖机处理",
            "- 设置面板新增清理默认阶段控件（高通、噪声门、响度电平）",
            "- 参与者名单支持重命名、删除重选、上下移动与 note-backed 来源读取/写回",
        ].join("\n"),
    },
    {
        version: "0.6.318",
        title: "音频清理全链路",
        body: [
            "- 三阶段音频清理（高通、噪声门、响度电平）、声道降混与处理后 WAV 副本",
            "- 清理后自动替换或插入当前笔记中的音频嵌入，可选删除源文件",
            "- 文件树与媒体工具栏新增清理入口",
        ].join("\n"),
    },
    {
        version: "0.6.317",
        title: "重转写复用说话人名称与参与者名单",
        body: [
            "- 重新转写时自动复用侧车中已保存的说话人名称，失败片段恢复后同样保留名称",
            "- 新增参与者名单管理与记忆，转写时带入激活名单",
        ].join("\n"),
    },
    {
        version: "0.6.316",
        title: "说话人重命名与合并全链路",
        body: [
            "- 支持说话人重命名、合并与冲突校验，并同步改写 JSON/SRT/VTT/TXT/Markdown 转写文件与笔记中的转写行",
            "- 侧车记录重命名历史，支持撤销上次重命名",
        ].join("\n"),
    },
    {
        version: "0.6.315",
        title: "转写输出去向与笔记模板",
        body: [
            "- 转写输出支持文件、笔记、两者或文件+笔记链接四种去向",
            "- 笔记内 Markdown 模板支持时间戳、链接、说话人与连续说话人合并，并记录 noteOutputs",
        ].join("\n"),
    },
    {
        version: "0.6.314",
        title: "转写 LLM 后处理与译文",
        body: [
            "- 转写后支持 cleanup / summary / custom / translate 四种 LLM 处理任务",
            "- 译文另存为语言标记文件，保留时间轴与说话人；新增后处理费用估算与输出记录",
        ].join("\n"),
    },
    {
        version: "0.6.313",
        title: "高级转写偏置与费用估算",
        body: [
            "- 支持自定义词典、Whisper 窗口偏置、Deepgram keyterm 与两遍上下文偏置",
            "- 新增转写费用估算、分步费用与会话累计，并在对话框中展示",
        ].join("\n"),
    },
    {
        version: "0.6.312",
        title: "首次分片转写与失败片段记录",
        body: [
            "- 超阈值音频自动解码为 16 kHz 单声道并等长分片上传，片内时间偏移正确",
            "- 失败片段保留其余结果并写入侧车，便于后续分段重试",
        ].join("\n"),
    },
];