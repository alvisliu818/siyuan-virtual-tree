// LLM Hub 工作流（按功能并入现有 AI 能力）。
//
// 工作流写在 Markdown 的 ```hub-workflow 代码块里（YAML），与参考仓库保持一致。
// 引擎支持变量/控制流/AI 命令与决策/笔记读写搜索/对话框/HTTP/脚本/子工作流等核心节点；
// 写文件节点默认弹确认，脚本和 shell 仅运行用户自己编写的工作流。
import {parse as parseYaml} from "yaml";
import {mkdir, readDir, readTextFile, removeFile, renameFile, writeFile} from "../api/file";
import {httpRequest} from "../api/http";
import {chatCompletion, chatCompletionStreamDetailed, type AiConfig, type AiMessage, type AiToolDef} from "../api/ai";
import {allModels, loadModelHub, parseRefKey, resolveModel, toAiConfig, type ModelHubState} from "../api/model-hub";
import {collectActiveSelection, collectActiveTabContext} from "./ai-context";
import {buildRagContext, clearRagCache, listMarkdownFiles, searchNotes} from "./ai-rag";
import {isAllowedVaultPath, normalizeVaultPath} from "./ai-vault-tools";
import {getNativeRequire} from "./native-require";
import {
    createMcpToolset,
    executeMcpToolDirect,
    loadMcpServers,
    type McpAppInfo,
    type McpApprovalHandler,
    type McpServerConfig,
} from "./mcp-client";

export interface WorkflowNode {
    id: string;
    type: string;
    [key: string]: any;
}

export interface WorkflowDef {
    name: string;
    description?: string;
    nodes: WorkflowNode[];
}

export interface WorkflowConfirmRequest {
    title: string;
    detail: string;
    path?: string;
}

export interface WorkflowRunOptions {
    plugin: any;
    inputs?: Record<string, any>;
    onLog?: (line: string, level?: "info" | "ok" | "error") => void;
    confirm?: (req: WorkflowConfirmRequest) => Promise<boolean>;
    promptText?: (req: {title: string; message?: string; defaultValue?: string}) => Promise<string | null>;
    activeFile?: () => string;
    activeSelection?: () => string;
    openPath?: (path: string) => Promise<void> | void;
    /** MCP 工具审批回调（运行面板注入；未提供时按服务器 allowedTools/autoApprove 决定） */
    mcpApproval?: McpApprovalHandler;
    /** mcp 节点返回 MCP App 界面时的展示回调 */
    onMcpApp?: (app: McpAppInfo) => Promise<void> | void;
    signal?: AbortSignal;
    maxSteps?: number;
    /** 内部使用：子工作流嵌套深度 */
    depth?: number;
}

export interface WorkflowRunResult {
    ok: boolean;
    vars: Record<string, any>;
    logs: string[];
    error?: string;
}

export const WORKFLOW_FOLDER = "/data/ai-workflows";

export function extractWorkflowSource(markdown: string): string {
    const text = String(markdown || "");
    const m = /```hub-workflow[^\n]*\n([\s\S]*?)```/i.exec(text);
    if (m) return m[1].trim();
    // 容错：用户只写了 YAML 或以 ```yaml 包裹
    const y = /```ya?ml[^\n]*\n([\s\S]*?)```/i.exec(text);
    if (y && /(^|\n)\s*nodes\s*:/m.test(y[1])) return y[1].trim();
    if (/(^|\n)\s*nodes\s*:/m.test(text)) return text.trim();
    return "";
}

export function parseWorkflow(markdown: string): WorkflowDef {
    const src = extractWorkflowSource(markdown);
    if (!src) throw new Error("没有找到 ```hub-workflow 代码块");
    let raw: any;
    try {
        raw = parseYaml(src);
    } catch (e) {
        throw new Error(`工作流 YAML 解析失败：${(e as Error)?.message || e}`);
    }
    if (!raw || typeof raw !== "object" || !Array.isArray(raw.nodes)) {
        throw new Error("工作流需要 nodes 列表");
    }
    const nodes: WorkflowNode[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < raw.nodes.length; i++) {
        const item = raw.nodes[i];
        if (!item || typeof item !== "object") throw new Error(`第 ${i + 1} 个节点格式无效`);
        const id = String(item.id || "").trim();
        const type = String(item.type || "").trim();
        if (!id) throw new Error(`第 ${i + 1} 个节点缺少 id`);
        if (!type) throw new Error(`节点 ${id} 缺少 type`);
        if (seen.has(id)) throw new Error(`节点 id 重复：${id}`);
        seen.add(id);
        nodes.push({...item, id, type} as WorkflowNode);
    }
    if (!nodes.length) throw new Error("工作流至少需要一个节点");
    const heading = /^#\s+(.+)$/m.exec(String(markdown || ""));
    const name = String(raw.name || heading?.[1] || "未命名工作流").trim();
    return {
        name,
        ...(raw.description ? {description: String(raw.description)} : {}),
        nodes,
    };
}

/** 汇总 variable 节点，供运行面板生成输入框。 */
export function workflowVariableSpecs(def: WorkflowDef): Array<{name: string; defaultValue: string; label: string}> {
    const out: Array<{name: string; defaultValue: string; label: string}> = [];
    const seen = new Set<string>();
    for (const node of def.nodes) {
        if (node.type !== "variable") continue;
        const name = String(node.name || node.id || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const defVal = node.default ?? node.defaultValue ?? node.value ?? "";
        out.push({
            name,
            defaultValue: defVal && typeof defVal === "object" ? JSON.stringify(defVal) : String(defVal),
            label: String(node.label || node.description || name),
        });
    }
    return out;
}

export function interpolate(template: string, vars: Record<string, any>): string {
    return String(template ?? "").replace(/\{\{\s*([\w.\-$]+)\s*\}\}/g, (_m, key) => {
        const v = lookupVar(vars, key);
        if (v === undefined || v === null) return "";
        if (typeof v === "object") {
            try { return JSON.stringify(v); } catch { return String(v); }
        }
        return String(v);
    });
}

export function lookupVar(vars: Record<string, any>, key: string): any {
    if (!key) return undefined;
    if (Object.prototype.hasOwnProperty.call(vars, key)) return vars[key];
    const parts = key.split(".");
    let cur: any = vars;
    for (const p of parts) {
        if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
        cur = cur[p];
    }
    return cur;
}

function truthy(value: any): boolean {
    if (typeof value === "boolean") return value;
    if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
    if (value === null || value === undefined) return false;
    const s = String(value).trim().toLowerCase();
    if (!s || s === "false" || s === "0" || s === "null" || s === "undefined") return false;
    if (s === "true" || s === "1") return true;
    if (Array.isArray(value)) return value.length > 0;
    return true;
}

function parseOperand(token: string, vars: Record<string, any>): any {
    const t = token.trim();
    if (!t) return "";
    if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
    if (t === "true") return true;
    if (t === "false") return false;
    if (t === "null") return null;
    if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t);
    const v = lookupVar(vars, t);
    if (v !== undefined) return v;
    return t;
}

function compareValues(left: any, op: string, right: any): boolean {
    if (op === "contains") {
        if (Array.isArray(left)) return left.some(x => String(x) === String(right));
        return String(left ?? "").includes(String(right ?? ""));
    }
    const bothNum = typeof left === "number" && typeof right === "number";
    if (op === "==") return bothNum ? left === right : String(left) === String(right);
    if (op === "!=") return bothNum ? left !== right : String(left) !== String(right);
    const a = bothNum ? left : (Number.isFinite(Number(left)) && Number.isFinite(Number(right)) ? Number(left) : String(left));
    const b = bothNum ? right : (Number.isFinite(Number(left)) && Number.isFinite(Number(right)) ? Number(right) : String(right));
    if (op === ">=") return a >= b;
    if (op === "<=") return a <= b;
    if (op === ">") return a > b;
    if (op === "<") return a < b;
    return false;
}

function splitLogical(expr: string, op: "||" | "&&"): string[] {
    const parts: string[] = [];
    let depth = 0;
    let quote = "";
    let last = 0;
    for (let i = 0; i < expr.length; i++) {
        const ch = expr[i];
        if (quote) {
            if (ch === quote) quote = "";
            continue;
        }
        if (ch === '"' || ch === "'") { quote = ch; continue; }
        if (ch === "(") depth++;
        else if (ch === ")") depth = Math.max(0, depth - 1);
        if (depth === 0 && expr.slice(i, i + op.length) === op) {
            parts.push(expr.slice(last, i));
            last = i + op.length;
            i += op.length - 1;
        }
    }
    parts.push(expr.slice(last));
    return parts;
}

export function evalCondition(expression: string, vars: Record<string, any>): boolean {
    const expr = interpolate(String(expression ?? ""), vars).trim();
    if (!expr) return false;
    if (/\(.+\)/.test(expr) && /^[\d\s.+\-*/()<>=!&|]+$/.test(expr)) {
        // 纯数值算术比较：如 (1 + 2) > 2
        try {
            // eslint-disable-next-line no-new-func
            const result = new Function(`"use strict"; return (${expr});`)();
            return truthy(result);
        } catch {
            // 走下面的通用比较
        }
    }
    const orParts = splitLogical(expr, "||");
    if (orParts.length > 1) return orParts.some(p => evalCondition(p, vars));
    const andParts = splitLogical(expr, "&&");
    if (andParts.length > 1) return andParts.every(p => evalCondition(p, vars));
    const cmp = /^(.+?)\s*(==|!=|>=|<=|>|<|contains)\s*(.+)$/.exec(expr);
    if (cmp) return compareValues(parseOperand(cmp[1], vars), cmp[2], parseOperand(cmp[3], vars));
    const value = lookupVar(vars, expr);
    if (value !== undefined) return truthy(value);
    return truthy(parseOperand(expr, vars));
}

function extractJsonObject(text: string): any {
    const s = String(text || "");
    const start = s.indexOf("{");
    const end = s.lastIndexOf("}");
    if (start >= 0 && end > start) {
        try {
            return JSON.parse(s.slice(start, end + 1));
        } catch {
            // 继续尝试兜底解析
        }
    }
    return null;
}

async function resolveCfg(plugin: any, modelSpec: unknown): Promise<AiConfig> {
    const hub: ModelHubState = await loadModelHub(plugin);
    const spec = typeof modelSpec === "string" ? modelSpec.trim() : "";
    let resolved = null;
    if (spec) {
        if (spec.includes("::")) resolved = resolveModel(hub, parseRefKey(spec));
        if (!resolved) {
            const model = spec.replace(/^.*?::/, "");
            const found = allModels(hub).find(m => m.model === model || `${m.provider.id}::${m.model}` === spec);
            if (found) resolved = found;
        }
        if (!resolved) throw new Error(`找不到工作流指定模型：${spec}`);
    } else {
        resolved = resolveModel(hub, hub.chat) || allModels(hub)[0] || null;
    }
    if (!resolved) throw new Error("没有可用的 AI 模型：请先在「模型管理」配置并勾选模型");
    return toAiConfig(resolved);
}

function abortCheck(signal?: AbortSignal): void {
    if (signal?.aborted) {
        const err = new Error("工作流已取消");
        err.name = "AbortError";
        throw err;
    }
}

async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    const wait = Math.max(0, Math.min(120000, Number(ms) || 0));
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, wait);
        const onAbort = () => {
            clearTimeout(timer);
            reject(new Error("工作流已取消"));
        };
        if (signal?.aborted) {
            clearTimeout(timer);
            reject(new Error("工作流已取消"));
            return;
        }
        signal?.addEventListener("abort", onAbort, {once: true});
    });
}

function yesNo(value: any, fallback: boolean): boolean {
    if (value === undefined || value === null || value === "") return fallback;
    if (typeof value === "boolean") return value;
    return !/^(false|no|0|off)$/i.test(String(value).trim());
}

async function writeNoteContent(plugin: any, path: string, content: string, mode: string): Promise<void> {
    const dir = path.slice(0, path.lastIndexOf("/")) || "/data";
    await mkdir(dir).catch(() => undefined);
    if (mode === "create") {
        let exists = false;
        try { await readTextFile(path); exists = true; } catch { exists = false; }
        if (exists) throw new Error(`文件已存在：${path}`);
        await writeFile(path, content);
    } else if (mode === "append") {
        let old = "";
        try { old = await readTextFile(path); } catch { old = ""; }
        await writeFile(path, old ? `${old.replace(/\s+$/, "")}\n\n${content}` : content);
    } else {
        await writeFile(path, content);
    }
}

async function listFolders(parent: string, recursive: boolean, limit: number): Promise<string[]> {
    const out: string[] = [];
    const walk = async (dir: string, depth: number): Promise<void> => {
        if (out.length >= limit || depth > 6) return;
        let entries: Awaited<ReturnType<typeof readDir>>;
        try { entries = await readDir(dir); } catch { return; }
        for (const ent of entries) {
            if (out.length >= limit) break;
            if (!ent.isDir) continue;
            const full = `${dir.replace(/\/$/, "")}/${ent.name}`;
            if (ent.name.startsWith(".") || /^\d{14}-[a-z0-9]{7}$/.test(ent.name)) continue;
            out.push(full);
            if (recursive) await walk(full, depth + 1);
        }
    };
    await walk(parent, 0);
    return out;
}

async function runShellNode(node: WorkflowNode, vars: Record<string, any>, options: WorkflowRunOptions): Promise<string> {
    const req = getNativeRequire();
    if (!req) throw new Error("shell 节点仅支持桌面端（未检测到 Node 集成）");
    const cp = req("child_process");
    const cmd = interpolate(String(node.command || ""), vars).trim();
    if (!cmd) throw new Error("shell 节点缺少 command");
    let args: string[] = [];
    if (Array.isArray(node.args)) args = node.args.map((a: any) => interpolate(String(a), vars));
    else if (typeof node.args === "string" && node.args.trim()) {
        try {
            const parsed = JSON.parse(interpolate(node.args, vars));
            if (Array.isArray(parsed)) args = parsed.map(String);
        } catch {
            args = [];
        }
    }
    const cwd = node.cwd ? interpolate(String(node.cwd), vars) : undefined;
    const timeout = Math.max(1000, Math.min(300000, Number(node.timeout) || 30000));
    const env = {...process.env, ...(node.env && typeof node.env === "object" ? node.env : {})};
    for (const [k, v] of Object.entries({...(node.env && typeof node.env === "object" ? node.env : {})})) {
        env[k] = interpolate(String(v), vars);
    }
    return await new Promise<string>((resolve, reject) => {
        cp.execFile(cmd, args, {cwd, timeout, env, maxBuffer: 8 * 1024 * 1024}, (err: any, stdout: string, stderr: string) => {
            const out = String(stdout || "");
            const errText = String(stderr || "");
            const exitCode = err ? (typeof err.code === "number" ? err.code : 1) : 0;
            if (node.saveStderrTo) vars[String(node.saveStderrTo)] = errText;
            if (node.saveExitCodeTo) vars[String(node.saveExitCodeTo)] = exitCode;
            if (err && node.throwOnError !== false && node.throwOnError !== "false") {
                reject(new Error(`shell 执行失败：${errText.trim() || err.message || "exit " + exitCode}`));
                return;
            }
            if (node.saveTo) vars[String(node.saveTo)] = out;
            resolve(out);
        });
    });
}

function interpolateDeep(value: any, vars: Record<string, any>): any {
    if (typeof value === "string") return interpolate(value, vars);
    if (Array.isArray(value)) return value.map(v => interpolateDeep(v, vars));
    if (value && typeof value === "object") {
        const out: Record<string, any> = {};
        for (const [k, v] of Object.entries(value)) out[k] = interpolateDeep(v, vars);
        return out;
    }
    return value;
}

function parseMcpServerRefs(raw: any): string[] {
    if (Array.isArray(raw)) return raw.map(v => String(v || "").trim()).filter(Boolean);
    if (typeof raw === "string") return raw.split(/[\n,，]+/).map(v => v.trim()).filter(Boolean);
    return [];
}

function parseMcpNodeArgs(raw: any, vars: Record<string, any>): Record<string, any> {
    if (raw === undefined || raw === null || raw === "") return {};
    if (typeof raw === "string") {
        const text = interpolate(raw, vars).trim();
        if (!text) return {};
        try {
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("args 必须是 JSON 对象");
            return parsed;
        } catch (e: any) {
            throw new Error(`mcp 节点参数不是合法 JSON 对象：${e?.message || e}`);
        }
    }
    if (typeof raw === "object" && !Array.isArray(raw)) return interpolateDeep(raw, vars);
    throw new Error("mcp 节点 args 必须是对象或 JSON 字符串");
}

async function executeAiCommand(node: WorkflowNode, vars: Record<string, any>, options: WorkflowRunOptions, log: (m: string, l?: "info" | "ok" | "error") => void): Promise<string> {
    const prompt = interpolate(String(node.prompt || node.message || ""), vars).trim();
    if (!prompt) throw new Error(`command 节点 ${node.id} 缺少 prompt`);
    const cfg = await resolveCfg(options.plugin, interpolate(String(node.model || ""), vars));
    let system = cfg.systemPrompt || "";
    if (typeof node.system === "string" && node.system.trim()) {
        const extra = interpolate(node.system, vars);
        system = system ? `${system}\n\n${extra}` : extra;
    }
    const ragSetting = node.ragSetting;
    if (ragSetting && !["__none__", "none", "off", false].includes(ragSetting)) {
        try {
            const hits = await searchNotes(prompt, {limit: Math.max(1, Math.min(8, Number(node.topK) || 3))});
            if (hits.length) {
                const ctx = buildRagContext(hits);
                system = system ? `${system}\n\n${ctx}` : ctx;
                log(`  RAG 注入 ${hits.length} 篇笔记`, "info");
            }
        } catch {
            // 检索失败不阻断 AI 调用
        }
    }
    const messages: AiMessage[] = [];
    if (system) messages.push({role: "system", content: system});
    messages.push({role: "user", content: prompt});
    let answer = "";
    const mcpRefs = parseMcpServerRefs(node.mcpServers);
    let usedMcp = false;
    if (mcpRefs.length) {
        const allServers = await loadMcpServers();
        const selected: McpServerConfig[] = [];
        for (const ref of mcpRefs) {
            const found = allServers.find(s => s.id === ref || s.name === ref || s.name.toLowerCase() === ref.toLowerCase());
            if (!found) throw new Error(`command 节点找不到 MCP 服务器：${ref}`);
            selected.push({...found, enabled: true});
        }
        const toolset = await createMcpToolset(selected, {
            skipApproval: !yesNo(node.confirm, true),
            approvalHandler: options.mcpApproval,
        });
        if (toolset) {
            usedMcp = true;
            const tools: AiToolDef[] = toolset.tools.map(t => ({
                type: "function",
                function: {name: t.name, description: t.description, parameters: t.inputSchema},
            }));
            log(`  已连接 ${selected.length} 个 MCP 服务器，可用工具 ${toolset.tools.length} 个`, "info");
            try {
                const maxRounds = Math.max(1, Math.min(8, Number(node.maxToolRounds) || 6));
                for (let round = 0; round < maxRounds; round++) {
                    abortCheck(options.signal);
                    const res = await chatCompletionStreamDetailed(cfg, messages, {
                        temperature: typeof node.temperature === "number" ? node.temperature : undefined,
                        signal: options.signal,
                        tools,
                        toolChoice: "auto",
                    });
                    const content = res.content || "";
                    if (!res.toolCalls.length) {
                        answer = content;
                        break;
                    }
                    messages.push({role: "assistant", content: content || null, tool_calls: res.toolCalls});
                    for (const call of res.toolCalls) {
                        let parsedArgs: Record<string, any> = {};
                        try {
                            const parsed = JSON.parse(call.function.arguments || "{}");
                            if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) parsedArgs = parsed;
                        } catch { parsedArgs = {}; }
                        log(`  调用 MCP 工具 ${call.function.name}…`, "info");
                        const exec = await toolset.execute(call.function.name, parsedArgs);
                        if (exec.mcpApp) {
                            try { await options.onMcpApp?.(exec.mcpApp); } catch { /* 界面展示失败不阻断 */ }
                        }
                        const outText = exec.error ? `错误：${exec.error}` : (exec.result || "");
                        messages.push({role: "tool", tool_call_id: call.id, name: call.function.name, content: outText.slice(0, 20000)});
                        log(`  MCP 工具 ${call.function.name} ${exec.error ? "失败" : "完成"}`, exec.error ? "error" : "ok");
                    }
                    answer = content;
                }
                if (!answer) throw new Error("MCP 工具调用轮次已用尽，模型没有返回最终回答");
            } finally {
                await toolset.cleanup().catch(() => undefined);
            }
        }
    }
    if (!usedMcp) {
        answer = await chatCompletion(cfg, messages, {temperature: typeof node.temperature === "number" ? node.temperature : undefined});
    }
    const saveTo = String(node.saveTo || "").trim();
    if (saveTo) {
        vars[saveTo] = answer;
    } else if (node.appendTo) {
        const key = String(node.appendTo);
        vars[key] = [vars[key] || "", answer].filter(Boolean).join("\n\n");
    }
    log(`  模型 ${cfg.model} 返回 ${answer.length} 字`, "info");
    return answer;
}

async function executeDecision(node: WorkflowNode, vars: Record<string, any>, options: WorkflowRunOptions, log: (m: string, l?: "info" | "ok" | "error") => void): Promise<{value: any; decisionType: string}> {
    const decisionType = String(node.decisionType || "boolean").toLowerCase();
    const input = interpolate(String(node.input || ""), vars);
    const prompt = interpolate(String(node.prompt || ""), vars);
    const cfg = await resolveCfg(options.plugin, interpolate(String(node.model || ""), vars));
    let instruction = "";
    if (decisionType === "boolean") {
        instruction = `请判断下面的内容是否满足条件，只输出 JSON，格式为 {"answer": true} 或 {"answer": false}。\n\n条件：${prompt}\n\n内容：\n${input}`;
    } else if (decisionType === "noul") {
        instruction = `请评估下面的内容满足条件的概率（0 到 1 之间的小数），只输出 JSON，格式为 {"answer": 0.85}。\n\n条件：${prompt}\n\n内容：\n${input}`;
    } else if (decisionType === "score") {
        const criteria = Array.isArray(node.criteria) ? node.criteria.map(String) : [];
        if (criteria.length < 2) throw new Error("score 决策至少需要两个 criteria");
        instruction = `请按以下评分标准打分，分数范围 0 到 ${criteria.length - 1}（可含小数），只输出 JSON，格式为 {"answer": 1.5}。\n${criteria.map((c, i) => `${i}: ${c}`).join("\n")}\n\n评分说明：${prompt}\n\n内容：\n${input}`;
    } else if (decisionType === "choice") {
        const criteria = node.criteria && typeof node.criteria === "object" ? Object.keys(node.criteria) : [];
        if (criteria.length < 2) throw new Error("choice 决策至少需要两个 criteria 选项");
        instruction = `请从以下选项中选择一项，只输出 JSON，格式为 {"answer": "选项名"}。\n${criteria.map(k => `- ${k}: ${node.criteria[k]}`).join("\n")}\n\n${prompt}\n\n内容：\n${input}`;
    } else if (decisionType === "batch") {
        const questions = node.questions && typeof node.questions === "object" ? node.questions : {};
        const names = Object.keys(questions);
        if (!names.length) throw new Error("batch 决策缺少 questions");
        const lines = names.map(name => {
            const q = questions[name] || {};
            const qt = String(q.type || "boolean").toLowerCase();
            const crit = Array.isArray(q.criteria) ? `，评分标准（0..${q.criteria.length - 1}）：${q.criteria.join(" / ")}` : (q.criteria ? `，可选项：${Object.keys(q.criteria).join(" / ")}` : "");
            const shape = qt === "score" || qt === "noul" ? "0 到 1/分值的数字" : qt === "choice" ? "选项名" : "true 或 false";
            return `- ${name}（${shape}）：${q.instructions || q.prompt || ""}${crit}`;
        });
        instruction = `请回答以下问题，只输出一个 JSON 对象，键为问题名。\n${lines.join("\n")}\n\n共同输入：\n${input}`;
    } else {
        throw new Error(`不支持的 decisionType：${decisionType}`);
    }
    const answerText = await chatCompletion(cfg, [{role: "user", content: instruction}]);
    const obj = extractJsonObject(answerText);
    let value = obj && Object.prototype.hasOwnProperty.call(obj, "answer") ? obj.answer : (obj || null);
    if (value === null || value === undefined) {
        const s = answerText.trim();
        if (decisionType === "boolean") value = /^(true|yes|是)/i.test(s);
        else if (decisionType === "noul" || decisionType === "score") {
            const m = /-?\d+(\.\d+)?/.exec(s);
            if (!m) throw new Error(`决策节点 ${node.id} 没有返回有效数字：${s.slice(0, 120)}`);
            value = Number(m[0]);
        } else if (decisionType === "choice") {
            const names = node.criteria && typeof node.criteria === "object" ? Object.keys(node.criteria) : [];
            const found = names.find(n => s.includes(n));
            if (!found) throw new Error(`决策节点 ${node.id} 没有返回有效选项：${s.slice(0, 120)}`);
            value = found;
        } else if (decisionType === "batch") {
            throw new Error(`决策节点 ${node.id} 没有返回有效 JSON 对象`);
        }
    }
    if (decisionType === "boolean") {
        if (typeof value !== "boolean") value = truthy(value);
        value = value ? "true" : "false";
    } else if (decisionType === "noul" || decisionType === "score") {
        value = Number(value);
        if (!Number.isFinite(value)) throw new Error(`决策节点 ${node.id} 返回的不是数字：${value}`);
    } else if (decisionType === "choice") {
        const names = node.criteria && typeof node.criteria === "object" ? Object.keys(node.criteria) : [];
        if (!names.includes(String(value))) throw new Error(`决策节点 ${node.id} 返回了未定义的选项：${value}`);
        value = String(value);
    }
    if (node.saveTo) vars[String(node.saveTo)] = value;
    log(`  决策结果：${typeof value === "object" ? JSON.stringify(value) : value}`, "info");
    return {value, decisionType};
}

function routeTarget(node: WorkflowNode, targets: Array<string | undefined>, vars: Record<string, any>): string | null | undefined {
    for (const t of targets) {
        if (t === undefined || t === null || t === "") continue;
        const val = interpolate(String(t), vars).trim();
        if (!val) continue;
        if (val === "end" || val === "END" || val === "__end__") return null;
        return val;
    }
    return undefined;
}

async function runDefinition(def: WorkflowDef, options: WorkflowRunOptions, log: (m: string, l?: "info" | "ok" | "error") => void, logs: string[]): Promise<Record<string, any>> {
    const depth = options.depth || 0;
    if (depth > 4) throw new Error("子工作流嵌套层数过深（最多 4 层）");
    const vars: Record<string, any> = {...(options.inputs || {})};
    const byId = new Map<string, WorkflowNode>();
    def.nodes.forEach(n => { byId.set(n.id, n); });
    let currentId: string = def.nodes[0].id;
    const maxSteps = Math.max(1, Number(options.maxSteps) || 500);
    let steps = 0;

    while (currentId) {
        abortCheck(options.signal);
        if (++steps > maxSteps) throw new Error(`工作流执行步数超过上限 ${maxSteps}，可能存在死循环`);
        const node = byId.get(currentId);
        if (!node) throw new Error(`找不到节点：${currentId}`);
        log(`[${node.id}] ${node.type}`, "info");
        let nextId: string | null | undefined;

        switch (node.type) {
            case "variable": {
                const name = String(node.name || node.id);
                const provided = options.inputs && Object.prototype.hasOwnProperty.call(options.inputs, name)
                    ? options.inputs[name] : undefined;
                const hasProvided = provided !== undefined && provided !== "";
                vars[name] = hasProvided ? provided : interpolate(String(node.default ?? node.defaultValue ?? node.value ?? ""), vars);
                log(`  变量 ${name} = ${String(vars[name]).slice(0, 120)}`, "info");
                break;
            }
            case "set": {
                const name = String(node.name || "");
                if (!name) throw new Error(`set 节点 ${node.id} 缺少 name`);
                const rawVal = node.value;
                vars[name] = typeof rawVal === "string" ? interpolate(rawVal, vars) : rawVal;
                log(`  设置 ${name} = ${String(vars[name]).slice(0, 120)}`, "info");
                break;
            }
            case "if": {
                const cond = evalCondition(String(node.condition || ""), vars);
                nextId = cond
                    ? routeTarget(node, [node.trueNext, node.next], vars)
                    : routeTarget(node, [node.falseNext, node.next], vars);
                log(`  条件${cond ? "成立" : "不成立"}：${interpolate(String(node.condition || ""), vars)}`, "info");
                break;
            }
            case "while": {
                const cond = evalCondition(String(node.condition || ""), vars);
                if (cond) {
                    nextId = routeTarget(node, [node.trueNext, node.next], vars);
                } else {
                    nextId = routeTarget(node, [node.falseNext, node.next], vars);
                    if (nextId === undefined) nextId = null;
                }
                log(`  循环条件${cond ? "成立" : "不成立"}`, "info");
                break;
            }
            case "decision": {
                const {value, decisionType} = await executeDecision(node, vars, options, log);
                if (decisionType === "choice") {
                    const branches = node.branches && typeof node.branches === "object" ? node.branches : {};
                    nextId = routeTarget(node, [branches[String(value)], node.next], vars);
                } else if (decisionType === "batch") {
                    nextId = routeTarget(node, [node.next], vars);
                } else {
                    const rawThreshold = node.threshold;
                    const threshold = rawThreshold !== undefined && rawThreshold !== null && rawThreshold !== ""
                        ? Number(interpolate(String(rawThreshold), vars))
                        : 0.5;
                    const passed = decisionType === "boolean" ? value === "true" : Number(value) >= threshold;
                    nextId = passed
                        ? routeTarget(node, [node.trueNext, node.next], vars)
                        : routeTarget(node, [node.falseNext, node.next], vars);
                }
                break;
            }
            case "command": {
                const answer = await executeAiCommand(node, vars, options, log);
                log(`  输出：${answer.slice(0, 200).replace(/\n/g, " ")}${answer.length > 200 ? "…" : ""}`, "ok");
                break;
            }
            case "note":
            case "file-save": {
                const path = normalizeVaultPath(interpolate(String(node.path || ""), vars));
                if (!path || !isAllowedVaultPath(path, "write")) throw new Error(`${node.type} 节点路径不允许写入：${node.path}`);
                const content = interpolate(String(node.content ?? ""), vars);
                const mode = String(node.mode || "overwrite").toLowerCase();
                if (!["overwrite", "append", "create"].includes(mode)) throw new Error(`不支持的写入模式：${mode}`);
                const ask = yesNo(node.confirm, true);
                if (ask) {
                    if (!options.confirm) throw new Error("此节点需要确认，但当前运行环境没有确认对话框");
                    const ok = await options.confirm({
                        title: `工作流请求写入 ${path}`,
                        path,
                        detail: `模式：${mode}\n\n${content.slice(0, 1200)}${content.length > 1200 ? "\n…" : ""}`,
                    });
                    if (!ok) throw new Error("用户取消了工作流写入");
                }
                await writeNoteContent(options.plugin, path, content, mode);
                log(`  已写入 ${path}（${mode}，${content.length} 字）`, "ok");
                break;
            }
            case "note-read": {
                const path = normalizeVaultPath(interpolate(String(node.path || ""), vars));
                if (!path || !isAllowedVaultPath(path, "read")) throw new Error(`note-read 节点路径不允许读取：${node.path}`);
                let text = String(await readTextFile(path) ?? "").replace(/\r/g, "");
                const lines = text.split("\n");
                const start = Number.isFinite(Number(node.startLine)) ? Math.max(1, Number(node.startLine)) : 1;
                const end = Number.isFinite(Number(node.endLine)) ? Math.min(lines.length, Number(node.endLine)) : lines.length;
                if (start > 1 || end < lines.length) text = lines.slice(start - 1, end).join("\n");
                if (text.length > 30000) text = `${text.slice(0, 30000)}\n…（已截断）`;
                if (node.saveTo) vars[String(node.saveTo)] = text;
                log(`  读取 ${path}（${text.length} 字）`, "info");
                break;
            }
            case "note-search": {
                const query = interpolate(String(node.query || ""), vars).trim();
                if (!query) throw new Error(`note-search 节点 ${node.id} 缺少 query`);
                const limit = Math.max(1, Math.min(30, Number(node.limit) || 8));
                const hits = await searchNotes(query, {limit, minScore: 2});
                const results = hits.map(h => ({path: h.path, snippet: h.snippet, score: h.score}));
                if (node.saveTo) vars[String(node.saveTo)] = results;
                log(`  搜索「${query}」命中 ${results.length} 篇`, "info");
                break;
            }
            case "note-list": {
                const folder = normalizeVaultPath(interpolate(String(node.folder || "/data"), vars)) || "/data";
                const limit = Math.max(1, Math.min(300, Number(node.limit) || 100));
                const files = (await listMarkdownFiles(600)).filter(p => p === folder || p.startsWith(`${folder.replace(/\/$/, "")}/`));
                const result = files.slice(0, limit);
                if (node.saveTo) vars[String(node.saveTo)] = result;
                log(`  列出 ${result.length} 篇笔记`, "info");
                break;
            }
            case "folder-list": {
                const parent = normalizeVaultPath(interpolate(String(node.parent || node.folder || "/data"), vars)) || "/data";
                const recursive = yesNo(node.recursive, false);
                const limit = Math.max(1, Math.min(300, Number(node.limit) || 100));
                const folders = await listFolders(parent, recursive, limit);
                if (node.saveTo) vars[String(node.saveTo)] = folders;
                log(`  列出 ${folders.length} 个文件夹`, "info");
                break;
            }
            case "open": {
                const path = normalizeVaultPath(interpolate(String(node.path || ""), vars));
                if (!path) throw new Error("open 节点缺少 path");
                if (options.openPath) await options.openPath(path);
                else if (options.plugin?.openMarkdown) await options.plugin.openMarkdown(path);
                else if (options.plugin?.openFile) await options.plugin.openFile(path);
                else throw new Error("当前环境不支持打开文件");
                log(`  已打开 ${path}`, "ok");
                break;
            }
            case "dialog": {
                const title = interpolate(String(node.title || "工作流"), vars);
                const message = interpolate(String(node.message || node.prompt || ""), vars);
                if (node.options && Array.isArray(node.options)) {
                    // 简化交互：把选项作为文本提示，输入选项名
                    const answer = options.promptText
                        ? await options.promptText({title, message: `${message}\n\n可选：${node.options.join(" / ")}`, defaultValue: String(node.default ?? node.options[0] ?? "")})
                        : String(node.default ?? node.options[0] ?? "");
                    const val = answer === null ? "" : answer.trim();
                    if (node.saveTo) vars[String(node.saveTo)] = val;
                    if (val) nextId = routeTarget(node, [node.branches?.[val], node.next], vars);
                    log(`  选择：${val || "（取消）"}`, "info");
                } else if (node.saveTo || node.input) {
                    const answer = options.promptText
                        ? await options.promptText({title, message, defaultValue: String(node.default ?? "")})
                        : String(node.default ?? "");
                    if (answer === null) throw new Error("用户取消了对话框");
                    if (node.saveTo) vars[String(node.saveTo)] = answer;
                    log(`  输入：${answer.slice(0, 120)}`, "info");
                } else {
                    if (options.confirm) {
                        const ok = await options.confirm({title, detail: message || "（无内容）"});
                        if (!ok) throw new Error("用户取消了对话框");
                    }
                    log(`  提示：${message.slice(0, 160)}`, "info");
                }
                break;
            }
            case "prompt-file": {
                let path = options.activeFile?.() || "";
                if (!path && options.promptText) {
                    path = (await options.promptText({title: "工作流：选择文件", message: String(node.message || "输入文件路径"), defaultValue: String(node.default || "")})) || "";
                }
                path = path.trim();
                if (!path) throw new Error("没有可用的活动文件");
                if (node.saveTo) vars[String(node.saveTo)] = path;
                log(`  文件：${path}`, "info");
                break;
            }
            case "prompt-selection": {
                let text = options.activeSelection?.() || "";
                if (!text) {
                    const ctx = collectActiveTabContext(options.plugin);
                    text = ctx?.text || "";
                }
                if (!text && options.promptText) {
                    text = (await options.promptText({title: "工作流：输入内容", message: String(node.message || "当前没有选中文本，请手动输入"), defaultValue: ""})) || "";
                }
                if (!text.trim()) throw new Error("没有可用的选中文本");
                if (node.saveTo) vars[String(node.saveTo)] = text;
                log(`  内容 ${text.length} 字`, "info");
                break;
            }
            case "sleep": {
                const ms = node.seconds !== undefined ? Number(node.seconds) * 1000 : Number(node.ms ?? node.duration ?? 1000);
                await sleep(ms, options.signal);
                log(`  等待 ${ms}ms`, "info");
                break;
            }
            case "json": {
                const source = String(node.source || "").trim();
                if (!source) throw new Error("json 节点缺少 source");
                const rawVal = lookupVar(vars, source);
                let parsed: any;
                if (typeof rawVal === "string") {
                    try { parsed = JSON.parse(rawVal); } catch (e) { throw new Error(`json 节点解析失败：${(e as Error)?.message || e}`); }
                } else if (rawVal !== undefined) {
                    parsed = rawVal;
                } else {
                    throw new Error(`json 节点找不到变量：${source}`);
                }
                if (node.path) {
                    let cur = parsed;
                    for (const seg of String(node.path).split(".")) {
                        if (cur === null || cur === undefined) break;
                        cur = cur[seg];
                    }
                    parsed = cur;
                }
                const target = String(node.saveTo || source);
                vars[target] = parsed;
                log(`  解析 ${source} -> ${target}`, "info");
                break;
            }
            case "http": {
                const url = interpolate(String(node.url || ""), vars).trim();
                if (!url) throw new Error("http 节点缺少 url");
                const method = String(interpolate(String(node.method || "GET"), vars)).toUpperCase();
                const headers: Record<string, string> = {};
                if (node.headers && typeof node.headers === "object") {
                    for (const [k, v] of Object.entries(node.headers)) headers[k] = interpolate(String(v), vars);
                }
                let body: string | undefined;
                if (node.body !== undefined && node.body !== null && method !== "GET" && method !== "HEAD") {
                    body = typeof node.body === "string" ? interpolate(node.body, vars) : JSON.stringify(node.body);
                }
                const resp = await httpRequest(url, {method, headers, body, signal: options.signal});
                const text = new TextDecoder().decode(resp.bytes);
                let parsed: any = text;
                const ct = (resp.headers["content-type"] || "").toLowerCase();
                if (ct.includes("json") || /^\s*[\[{]/.test(text)) {
                    try { parsed = JSON.parse(text); } catch { parsed = text; }
                }
                if (node.saveTo) vars[String(node.saveTo)] = parsed;
                if (node.saveStatusTo) vars[String(node.saveStatusTo)] = resp.status;
                log(`  HTTP ${resp.status} ${url}`, "info");
                if (yesNo(node.throwOnError, true) && (resp.status < 200 || resp.status >= 300)) {
                    throw new Error(`HTTP 请求失败 ${resp.status}`);
                }
                break;
            }
            case "script": {
                const code = String(node.script ?? node.code ?? "").trim();
                if (!code) throw new Error("script 节点缺少 script/code");
                const ctx = {
                    vars,
                    log,
                    readNote: (p: string) => readTextFile(p),
                    interpolate: (t: string) => interpolate(t, vars),
                };
                const identifiers = Object.keys(vars).filter(k => /^[A-Za-z_$][\w$]*$/.test(k));
                // eslint-disable-next-line no-new-func
                const fn = new Function("vars", "ctx", ...identifiers, `"use strict";\n${code}`);
                const result = await fn(vars, ctx, ...identifiers.map(k => vars[k]));
                if (node.saveTo) {
                    vars[String(node.saveTo)] = result;
                } else if (result !== undefined && result !== null) {
                    if (typeof result === "object" && !Array.isArray(result)) Object.assign(vars, result);
                    else log(`  返回：${String(result).slice(0, 160)}`, "info");
                }
                log(`  脚本执行完成`, "ok");
                break;
            }
            case "shell": {
                const out = await runShellNode(node, vars, options);
                log(`  命令输出：${out.slice(0, 200).replace(/\n/g, " ")}`, "info");
                break;
            }
            case "workflow": {
                const ref = interpolate(String(node.workflow || node.name || node.path || ""), vars).trim();
                if (!ref) throw new Error("workflow 节点缺少 workflow 名称或路径");
                const path = ref.startsWith("/") || /\.md$/i.test(ref)
                    ? normalizeVaultPath(ref)
                    : normalizeVaultPath(`${WORKFLOW_FOLDER}/${ref}.md`);
                if (!isAllowedVaultPath(path, "read")) throw new Error(`子工作流路径不允许读取：${path}`);
                const text = await readTextFile(path);
                const childDef = parseWorkflow(text);
                const childInputs = node.inputs && typeof node.inputs === "object"
                    ? Object.fromEntries(Object.entries(node.inputs).map(([k, v]) => [k, interpolate(String(v), vars)]))
                    : {};
                const childVars = await runDefinition(childDef, {
                    ...options,
                    depth: depth + 1,
                    inputs: {...vars, ...childInputs},
                }, log, logs);
                if (node.saveTo) vars[String(node.saveTo)] = childVars;
                else Object.assign(vars, childVars);
                log(`  子工作流 ${childDef.name} 完成`, "ok");
                break;
            }
            case "obsidian-command": {
                const commandId = String(node.commandId || node.command || node.id || "").trim();
                const commands: any[] = Array.isArray(options.plugin?.commands) ? options.plugin.commands : [];
                const cmd = commands.find(c => c && (c.langKey === commandId || c.id === commandId || c.langKeyText === commandId));
                if (!cmd || typeof cmd.callback !== "function") throw new Error(`找不到插件命令：${commandId}`);
                const result = cmd.callback();
                if (result && typeof result.then === "function") await result;
                log(`  已执行命令 ${commandId}`, "ok");
                break;
            }
            case "rag-sync": {
                clearRagCache();
                const files = await listMarkdownFiles(600, true);
                if (node.saveTo) vars[String(node.saveTo)] = files.length;
                log(`  本地检索索引已重建：${files.length} 篇 Markdown`, "ok");
                break;
            }
            case "file-explorer":
                throw new Error("file-explorer 节点未接入工作流运行器，请改用 prompt-file 或 note-read");
            case "mcp": {
                const toolName = interpolate(String(node.tool || node.toolName || ""), vars).trim();
                if (!toolName) throw new Error(`mcp 节点 ${node.id} 缺少 tool`);
                let server: McpServerConfig | undefined;
                let storedServer = false;
                if (node.server) {
                    const ref = interpolate(String(node.server), vars).trim();
                    const allServers = await loadMcpServers();
                    server = allServers.find(s => s.id === ref || s.name === ref || s.name.toLowerCase() === ref.toLowerCase());
                    if (!server) throw new Error(`mcp 节点找不到已配置的服务器：${ref}`);
                    storedServer = true;
                } else {
                    const url = interpolate(String(node.url || ""), vars).trim();
                    if (!url) throw new Error(`mcp 节点 ${node.id} 缺少 url 或 server`);
                    const headers: Record<string, string> = {};
                    if (node.headers && typeof node.headers === "object") {
                        for (const [k, v] of Object.entries(node.headers)) headers[k] = interpolate(String(v), vars);
                    }
                    server = {
                        id: `workflow-${node.id}`,
                        name: interpolate(String(node.name || "workflow-mcp"), vars),
                        transport: "http",
                        url,
                        headers,
                        enabled: true,
                        autoApprove: false,
                        allowedTools: [],
                    };
                }
                const args = parseMcpNodeArgs(node.args ?? node.arguments ?? {}, vars);
                const skipApproval = !yesNo(node.confirm, true);
                const approvalHandler: McpApprovalHandler | undefined = options.mcpApproval
                    ? {
                        request: req => options.mcpApproval!.request(storedServer ? req : {...req, canRemember: false}),
                        remember: storedServer
                            ? (srv, tool) => options.mcpApproval!.remember?.(srv, tool)
                            : undefined,
                    }
                    : undefined;
                log(`  调用 MCP ${server.name}/${toolName}…`, "info");
                const result = await executeMcpToolDirect(server, toolName, args, {
                    skipApproval,
                    approvalHandler,
                }, typeof node.appResourceUri === "string" ? node.appResourceUri : undefined);
                if (result.error) throw new Error(result.error);
                const text = result.result || "";
                if (node.saveTo) vars[String(node.saveTo)] = text;
                else vars.mcpResult = text;
                if (node.saveTo && node.appendTo) {
                    const key = String(node.appendTo);
                    vars[key] = [vars[key] || "", text].filter(Boolean).join("\n\n");
                }
                if (result.mcpApp) {
                    if (options.onMcpApp) await options.onMcpApp(result.mcpApp);
                    else log("  已返回 MCP App 界面（当前运行环境未提供查看器）", "info");
                }
                log(`  MCP ${server.name}/${toolName} 返回 ${text.length} 字`, "ok");
                break;
            }
            default:
                throw new Error(`不支持的节点类型：${node.type}`);
        }

        if (nextId === undefined && node.next !== undefined && node.next !== null && node.next !== "") {
            nextId = routeTarget(node, [String(node.next)], vars);
        }
        if (nextId === null) break;
        if (nextId === undefined) {
            // 与 LLM Hub 上游语义一致：节点通过 next/trueNext/falseNext/branches 显式连边，
            // 未指定后续节点即结束；不再按列表顺序隐式串行，避免分支尾节点误落入另一分支。
            break;
        }
        currentId = nextId;
    }
    return vars;
}

/** 运行一份 Markdown 工作流文本。 */
export async function runWorkflowMarkdown(markdown: string, options: WorkflowRunOptions): Promise<WorkflowRunResult> {
    const logs: string[] = [];
    const log = (line: string, level: "info" | "ok" | "error" = "info") => {
        logs.push(line);
        options.onLog?.(line, level);
    };
    let def: WorkflowDef;
    try {
        def = parseWorkflow(markdown);
    } catch (e) {
        const error = (e as Error)?.message || String(e);
        logs.push(`错误：${error}`);
        options.onLog?.(`错误：${error}`, "error");
        return {ok: false, vars: {}, logs, error};
    }
    try {
        const vars = await runDefinition(def, {
            ...options,
            activeFile: options.activeFile || (() => collectActiveTabContext(options.plugin)?.path || ""),
            activeSelection: options.activeSelection || (() => {
                const selected = collectActiveSelection(options.plugin);
                if (selected) return selected;
                return collectActiveTabContext(options.plugin)?.text || "";
            }),
        }, log, logs);
        log(`工作流「${def.name}」执行完成`, "ok");
        return {ok: true, vars, logs};
    } catch (e) {
        const error = (e as Error)?.message || String(e);
        log(`错误：${error}`, "error");
        return {ok: false, vars: {}, logs, error};
    }
}

export async function listWorkflowFiles(): Promise<string[]> {
    try {
        const entries = await readDir(WORKFLOW_FOLDER);
        return entries.filter(e => !e.isDir && /\.(md|markdown)$/i.test(e.name)).map(e => `${WORKFLOW_FOLDER}/${e.name}`);
    } catch {
        return [];
    }
}

export async function deleteWorkflowFile(path: string): Promise<void> {
    const p = normalizeVaultPath(path);
    if (!p.startsWith(`${WORKFLOW_FOLDER}/`) || !/\.(md|markdown)$/i.test(p)) throw new Error("只能删除工作流目录下的 Markdown 文件");
    await removeFile(p);
}

export async function renameWorkflowFile(oldPath: string, newName: string): Promise<string> {
    const p = normalizeVaultPath(oldPath);
    let clean = String(newName || "").trim().replace(/[\\/:*?"<>|]/g, "-").replace(/\s+/g, " ").slice(0, 80);
    if (!/\.(md|markdown)$/i.test(clean)) clean = `${clean}.md`;
    if (!clean || clean === ".md") throw new Error("文件名不能为空");
    const target = `${WORKFLOW_FOLDER}/${clean}`;
    if (!p.startsWith(`${WORKFLOW_FOLDER}/`) || p === target) return p;
    await mkdir(WORKFLOW_FOLDER).catch(() => undefined);
    await renameFile(p, target);
    return target;
}

export const DEFAULT_WORKFLOW_TEMPLATE = `# 总结当前笔记

\`\`\`hub-workflow
name: 总结当前笔记
description: 读取当前编辑页签正文，让 AI 生成摘要并显示在对话框里
nodes:
  - id: text
    type: prompt-selection
    saveTo: content
    next: summary
  - id: summary
    type: command
    prompt: |
      请用简洁的中文总结下面的笔记，列出 3-5 个要点：
      {{content}}
    saveTo: summary
    next: show
  - id: show
    type: dialog
    title: 摘要结果
    message: "{{summary}}"
    next: end
\`\`\`
`;

export function emptyWorkflowMarkdown(name: string): string {
    const clean = String(name || "新工作流").trim() || "新工作流";
    return `# ${clean}\n\n\`\`\`hub-workflow\nname: ${clean}\nnodes:\n  - id: input\n    type: variable\n    name: text\n    default: ""\n    next: reply\n  - id: reply\n    type: command\n    prompt: "{{text}}"\n    saveTo: answer\n    next: show\n  - id: show\n    type: dialog\n    title: 结果\n    message: "{{answer}}"\n    next: end\n\`\`\`\n`;
}