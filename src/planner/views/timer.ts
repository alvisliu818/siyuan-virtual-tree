// 「计时」视图:番茄钟 / 正计时 / 倒计时 / 时钟四种模式的控制台。
//
// 刷新策略是这个视图唯一 tricky 的地方:tick 每 500ms 一次,如果每次都整屏重建 innerHTML,
// 「倒计时分钟数」输入框会在打字途中被掀掉。所以拆成两步 —— render 全量画骨架,
// patch 只改时间数字与环的 dasharray,DOM 节点不重建。
// 时钟标签页每秒独立刷新,不依赖计时引擎是否运行。
import {showMessage} from "siyuan";
import {ViewCtx} from "../context";
import {
    bindTimerTarget,
    pauseTimer,
    phaseLabel,
    resetTimer,
    setCountdownMinutes,
    setTimerMode,
    skipPhase,
    startCountdownDuration,
    startTimer,
    stopAndRecord,
    timerSnapshot,
} from "../timer";
import {getHabits, getSettings, getTasks, getTask, getData, updatePlannerSettings} from "../store";
import {formatDuration, todayKey} from "../dates";
import {escapeHTML, ringHTML} from "../ui-common";
import {TimerMode} from "../types";
import {
    cityClockTime,
    groupClockCities,
    localClockSnapshot,
    parseDurationInput,
} from "../clock";
import {openTimerPresetsDialog, openWorldClockDialog} from "../dialogs";

type TimerTab = TimerMode | "clock";

let timerTab: TimerTab = "pomodoro";
let timerTabInitialized = false;
let clockTicker: number | null = null;
let clockContainer: HTMLElement | null = null;

interface StopwatchLap {
    index: number;
    totalSec: number;
    splitSec: number;
}
let stopwatchLaps: StopwatchLap[] = [];
let stopwatchLapBaseSec = 0;

function clearStopwatchLaps(): void {
    stopwatchLaps = [];
    stopwatchLapBaseSec = 0;
}

function stopClockTicker(): void {
    if (clockTicker !== null) {
        clearInterval(clockTicker);
        clockTicker = null;
    }
    clockContainer = null;
}

function startClockTicker(container: HTMLElement): void {
    stopClockTicker();
    clockContainer = container;
    updateClockView(container);
    clockTicker = window.setInterval(() => {
        if (!clockContainer || !clockContainer.isConnected || !clockContainer.querySelector("[data-role='clockview']")) {
            stopClockTicker();
            return;
        }
        updateClockView(clockContainer);
    }, 1000);
}

export function renderTimerView(ctx: ViewCtx): void {
    const {container} = ctx;
    const snap = timerSnapshot();
    const cfg = getSettings();
    if (!timerTabInitialized) {
        timerTab = snap.mode;
        timerTabInitialized = true;
    } else if (timerTab !== "clock" && timerTab !== snap.mode) {
        timerTab = snap.mode;
    }
    stopClockTicker();

    // 所有监听都绑在这个一次性 root 上,而不是 ctx.container ——
    // container 是 Tab 的常驻节点,每渲染一次挂一遍就会导致切走再切回来时监听器叠加
    // (点「开始」会触发多次 toggle)。其它视图挂的是自己新建的子节点,不受影响。
    container.innerHTML = "";
    const root = document.createElement("div");
    root.className = "syfe-pl__viewroot";
    const segTabs: Array<{id: TimerTab; label: string}> = [
        {id: "pomodoro", label: "番茄钟"},
        {id: "stopwatch", label: "正计时"},
        {id: "countdown", label: "倒计时"},
        {id: "clock", label: "时钟"},
    ];
    const modeSeg = `<div class="syfe-pl__seg syfe-pl__modeseg">
        ${segTabs.map(t =>
            `<span class="syfe-pl__segitem${timerTab === t.id ? " is-active" : ""}" data-mode="${t.id}">${t.label}</span>`).join("")}
    </div>`;

    if (timerTab === "clock") {
        root.innerHTML = `
            <div class="syfe-pl__timerwrap syfe-pl__clockwrap">
                ${modeSeg}
                <div class="syfe-pl__clockview" data-role="clockview">${renderClockHTML()}</div>
            </div>`;
    } else {
        const presets = cfg.timerCountdownPresets.map(min =>
            `<button type="button" class="syfe-pl__chipbtn" data-act="preset" data-min="${min}">${min} 分钟</button>`).join("");
        root.innerHTML = `
            <div class="syfe-pl__timerwrap">
                ${modeSeg}

                <div class="syfe-pl__timerphase" data-role="phase"></div>
                <div class="syfe-pl__timerclock" data-role="clock"></div>
                <div class="syfe-pl__timerring" data-role="ring"></div>
                <div class="syfe-pl__timersub" data-role="sub"></div>

                <div class="syfe-pl__timerctrl">
                    <button class="b3-button b3-button--text" data-act="toggle" data-role="toggle"></button>
                    <button class="b3-button b3-button--outline" data-act="reset">重置</button>
                    <button class="b3-button b3-button--outline" data-act="lap" data-role="lapbtn">计圈</button>
                    <button class="b3-button b3-button--outline" data-act="stop">结束并记录</button>
                    <button class="b3-button b3-button--outline" data-act="skip">跳过本段</button>
                </div>

                <div class="syfe-pl__cdbox" data-role="cdrow">
                    <div class="syfe-pl__cdpresets">
                        ${presets}
                        <span class="syfe-pl__linkish" data-act="editpresets" title="自定义快捷预设">编辑预设</span>
                    </div>
                    <div class="syfe-pl__cdcustom">
                        <input type="text" class="b3-text-field" data-role="cdcustom"
                            placeholder="自定义时长：25 / 25:30 / 1:05:00" autocomplete="off">
                        <button type="button" class="b3-button b3-button--outline" data-act="startcustom">开始</button>
                    </div>
                    <div class="syfe-pl__formrow">
                        <div class="syfe-pl__formlabel">默认时长</div>
                        <div class="syfe-pl__formctrl syfe-pl__inline">
                            <input type="number" class="b3-text-field" data-role="cdmin" min="1" max="600"
                                value="${cfg.defaultCountdownMin}" style="width:96px">
                            <span class="syfe-pl__formhint syfe-pl__inlinehint">分钟</span>
                        </div>
                    </div>
                </div>

                <div class="syfe-pl__laps" data-role="laps"></div>

                <div class="syfe-pl__formrow">
                    <div class="syfe-pl__formlabel">计入习惯</div>
                    <div class="syfe-pl__formctrl">
                        <select class="b3-select fn__block" data-role="habit">
                            <option value="">（不计入）</option>
                            ${getHabits(false).map(h => `<option value="${escapeHTML(h.id)}"${snap.habitId === h.id ? " selected" : ""}>${escapeHTML(h.icon)} ${escapeHTML(h.name)}</option>`).join("")}
                        </select>
                    </div>
                </div>
                <div class="syfe-pl__formrow">
                    <div class="syfe-pl__formlabel">计入任务</div>
                    <div class="syfe-pl__formctrl">
                        <select class="b3-select fn__block" data-role="task">
                            <option value="">（不计入）</option>
                            ${getTasks().filter(t => t.status !== "done").map(t =>
            `<option value="${escapeHTML(t.id)}"${snap.taskId === t.id ? " selected" : ""}>${escapeHTML(t.title)}</option>`).join("")}
                        </select>
                    </div>
                </div>

                <div class="syfe-pl__timertip">
                    番茄专注 ${cfg.pomodoro.focus} 分钟 · 短休 ${cfg.pomodoro.short} · 长休 ${cfg.pomodoro.long}(每 ${cfg.pomodoro.longEvery} 轮)
                </div>

                <div class="syfe-pl__todaylog" data-role="log"></div>
            </div>`;
    }
    container.appendChild(root);

    // —— 事件绑定(只绑一次,不随 tick 重建) ——
    root.addEventListener("click", (ev) => {
        const target = (ev.target as HTMLElement).closest("[data-mode],[data-act]") as HTMLElement | null;
        if (!target) return;
        const mode = target.dataset.mode;
        if (mode) {
            if (mode === "clock") {
                timerTab = "clock";
                renderTimerView(ctx);
                return;
            }
            const next = mode as TimerMode;
            timerTab = next;
            if (next === "stopwatch") clearStopwatchLaps();
            setTimerMode(next);
            renderTimerView(ctx);
            return;
        }
        const act = target.dataset.act;
        if (!act) return;
        if (act === "toggle") {
            if (timerSnapshot().running) pauseTimer();
            else startTimer();
            patchTimerView(container);
        } else if (act === "reset") {
            if (timerSnapshot().mode === "stopwatch") clearStopwatchLaps();
            resetTimer();
            patchTimerView(container);
        } else if (act === "stop") {
            if (timerSnapshot().mode === "stopwatch") clearStopwatchLaps();
            stopAndRecord();
            renderTimerView(ctx);
        } else if (act === "skip") {
            skipPhase();
            renderTimerView(ctx);
        } else if (act === "lap") {
            const snapNow = timerSnapshot();
            if (snapNow.mode !== "stopwatch") return;
            const totalSec = Math.max(0, snapNow.elapsed);
            const splitSec = Math.max(0, totalSec - stopwatchLapBaseSec);
            stopwatchLaps.unshift({
                index: stopwatchLaps.length + 1,
                totalSec,
                splitSec,
            });
            stopwatchLapBaseSec = totalSec;
            patchTimerView(container);
        } else if (act === "preset") {
            const min = Number(target.dataset.min) || cfg.defaultCountdownMin;
            timerTab = "countdown";
            startCountdownDuration(min * 60 * 1000, `${min} 分钟`);
            patchTimerView(container);
        } else if (act === "editpresets") {
            openTimerPresetsDialog(ctx.plugin, () => renderTimerView(ctx));
        } else if (act === "startcustom") {
            const input = root.querySelector("[data-role='cdcustom']") as HTMLInputElement | null;
            const raw = input?.value || "";
            const ms = parseDurationInput(raw);
            if (!ms) {
                showMessage("时长格式无效：请输入 25、25:30 或 1:05:00");
                return;
            }
            timerTab = "countdown";
            startCountdownDuration(ms, raw.trim());
            patchTimerView(container);
        } else if (act === "addcity") {
            openWorldClockDialog(ctx.plugin, () => renderTimerView(ctx));
        } else if (act === "delcity") {
            const id = target.dataset.id || "";
            updatePlannerSettings(ctx.plugin, {
                clockCities: getSettings().clockCities.filter(c => c.id !== id),
            });
            renderTimerView(ctx);
        }
    });
    root.querySelector("[data-role='cdmin']")?.addEventListener("change", (ev) => {
        const min = Math.max(1, Number((ev.target as HTMLInputElement).value) || 1);
        setCountdownMinutes(min);
        patchTimerView(container);
    });
    root.querySelector("[data-role='cdcustom']")?.addEventListener("keydown", (ev) => {
        if ((ev as KeyboardEvent).key === "Enter") {
            ev.preventDefault();
            (root.querySelector("[data-act='startcustom']") as HTMLElement | null)?.click();
        }
    });
    const rebind = () => {
        const habitSel = root.querySelector("[data-role='habit']") as HTMLSelectElement | null;
        const taskSel = root.querySelector("[data-role='task']") as HTMLSelectElement | null;
        bindTimerTarget({habitId: habitSel?.value || undefined, taskId: taskSel?.value || undefined});
        patchTimerView(container);
    };
    root.querySelector("[data-role='habit']")?.addEventListener("change", rebind);
    root.querySelector("[data-role='task']")?.addEventListener("change", rebind);

    if (timerTab === "clock") {
        startClockTicker(container);
    } else {
        patchTimerView(container);
    }
}

function modeLabel(m: TimerMode): string {
    return m === "pomodoro" ? "番茄钟" : m === "stopwatch" ? "正计时" : "倒计时";
}

/** 只更新时间相关的部分:数字、环、按钮文案、计圈、今日记录 */
export function patchTimerView(container: HTMLElement): void {
    if (timerTab === "clock" || !container.querySelector("[data-role='clock']")) return;
    const snap = timerSnapshot();
    const clockEl = container.querySelector("[data-role='clock']") as HTMLElement;
    const ringEl = container.querySelector("[data-role='ring']") as HTMLElement;
    const phaseEl = container.querySelector("[data-role='phase']") as HTMLElement;
    const subEl = container.querySelector("[data-role='sub']") as HTMLElement;
    const toggleEl = container.querySelector("[data-role='toggle']") as HTMLElement;
    const lapBtn = container.querySelector("[data-role='lapbtn']") as HTMLElement | null;
    const cdRow = container.querySelector("[data-role='cdrow']") as HTMLElement | null;
    const lapsEl = container.querySelector("[data-role='laps']") as HTMLElement | null;
    const logEl = container.querySelector("[data-role='log']") as HTMLElement | null;

    const shown = snap.mode === "stopwatch" ? snap.elapsed : Math.max(0, snap.remaining);
    clockEl.textContent = formatDuration(shown);
    clockEl.classList.toggle("is-running", snap.running);

    if (snap.mode === "stopwatch") {
        ringEl.innerHTML = "";
    } else {
        ringEl.innerHTML = ringHTML({
            ratio: snap.targetSec ? snap.elapsed / snap.targetSec : 0,
            size: 180,
            stroke: 10,
            color: snap.mode === "pomodoro"
                ? (snap.phase === "focus" ? "var(--b3-theme-primary, #4285f4)" : "#5aa84f")
                : "#8257c9",
        });
    }

    if (snap.mode === "pomodoro") {
        phaseEl.innerHTML = `<span class="syfe-pl__phasechip syfe-pl__phasechip--${snap.phase}">
            ${escapeHTML(phaseLabel(snap.phase))}</span>
            <span class="syfe-pl__small">本轮第 ${snap.round} 个专注${snap.running ? " · 进行中" : ""}</span>`;
    } else {
        const extra = snap.mode === "countdown" && snap.countdownLabel
            ? `<span class="syfe-pl__small">${escapeHTML(snap.countdownLabel)}</span>`
            : "";
        phaseEl.innerHTML = `<span class="syfe-pl__phasechip">${escapeHTML(modeLabel(snap.mode))}</span>${extra}`;
    }

    const target = targetLabel(snap.habitId, snap.taskId);
    subEl.textContent = target ? `正在计入:${target}` : (snap.running ? "未绑定对象" : "");

    toggleEl.textContent = snap.running ? "暂停" : "开始";
    if (lapBtn) lapBtn.style.display = snap.mode === "stopwatch" ? "" : "none";
    if (cdRow) cdRow.style.display = snap.mode === "countdown" ? "" : "none";
    if (lapsEl) {
        lapsEl.style.display = snap.mode === "stopwatch" ? "" : "none";
        if (snap.mode === "stopwatch") lapsEl.innerHTML = renderLapsHTML(snap.elapsed);
    }

    if (logEl) logEl.innerHTML = renderTodayLog();
}

// ==== 时钟标签 ====

function renderClockHTML(): string {
    const cfg = getSettings();
    const cities = cfg.clockCities || [];
    const groups = groupClockCities(cities);
    // 同一 IANA 时区的多个城市并列在同一行（城市名 + 各自移除按钮），共用该时区时间
    const rows = groups.map(g => `
        <div class="syfe-pl__worldrow" data-tz="${escapeHTML(g.tz)}" data-city-count="${g.cities.length}">
            <div class="syfe-pl__worldinfo">
                <div class="syfe-pl__worldcities">${g.cities.map(c => `
                    <span class="syfe-pl__worldcity" data-city-id="${escapeHTML(c.id)}">
                        <span class="syfe-pl__worldname">${escapeHTML(c.name)}</span>
                        <button type="button" class="syfe-pl__citydel syfe-pl__danger" data-act="delcity" data-id="${escapeHTML(c.id)}" title="移除 ${escapeHTML(c.name)}">×</button>
                    </span>`).join("")}
                </div>
                <div class="syfe-pl__small" data-part="meta">${escapeHTML(g.tz)}</div>
            </div>
            <div class="syfe-pl__worldright">
                <div class="syfe-pl__worldtime" data-part="time">--:--:--</div>
            </div>
        </div>`).join("");
    const ticks = Array.from({length: 12}).map((_, i) =>
        `<line x1="60" y1="8" x2="60" y2="${i % 3 === 0 ? 15 : 12}" transform="rotate(${i * 30} 60 60)"></line>`).join("");
    return `
        <div class="syfe-pl__clockhero">
            <div class="syfe-pl__clockfacewrap">
                <svg class="syfe-pl__clockanalog" viewBox="0 0 120 120" aria-hidden="true">
                    <circle class="syfe-pl__clockdial" cx="60" cy="60" r="56"></circle>
                    <g class="syfe-pl__clockticks">${ticks}</g>
                    <line class="syfe-pl__clockhand syfe-pl__clockhand--hour" data-hand="hour" x1="60" y1="60" x2="60" y2="32" transform="rotate(0 60 60)"></line>
                    <line class="syfe-pl__clockhand syfe-pl__clockhand--min" data-hand="min" x1="60" y1="60" x2="60" y2="19" transform="rotate(0 60 60)"></line>
                    <circle class="syfe-pl__clockpin" cx="60" cy="60" r="3.2"></circle>
                </svg>
            </div>
            <div class="syfe-pl__clockreadout">
                <div class="syfe-pl__clocktime" data-role="clocktime">--:--</div>
                <div class="syfe-pl__clockdate" data-role="clockdate"></div>
                <div class="syfe-pl__clocksec" data-role="clocksec"></div>
            </div>
        </div>
        <div class="syfe-pl__worldhead">
            <div><b>世界时钟</b><span class="syfe-pl__small"> · 跨时区实时对照，同一时区的多个城市并列显示，并随本地日期标出昨天/今天/明天</span></div>
            <button type="button" class="b3-button b3-button--outline" data-act="addcity">＋ 添加城市</button>
        </div>
        ${cities.length
            ? `<div class="syfe-pl__worldlist" data-role="worldlist">${rows}</div>`
            : `<div class="syfe-pl__hintline" data-role="worldlist">还没有添加城市，点右上角「添加城市」把常用时区放在这里。</div>`}`;
}

function updateClockView(container: HTMLElement): void {
    const view = container.querySelector("[data-role='clockview']") as HTMLElement | null;
    if (!view) return;
    const now = new Date();
    const local = localClockSnapshot(now);
    const t = view.querySelector("[data-role='clocktime']") as HTMLElement | null;
    const d = view.querySelector("[data-role='clockdate']") as HTMLElement | null;
    const sec = view.querySelector("[data-role='clocksec']") as HTMLElement | null;
    if (t) t.textContent = local.time;
    if (d) d.textContent = local.date;
    if (sec) sec.textContent = local.seconds;
    const hourDeg = (local.hour % 12) * 30 + local.minute * 0.5;
    const minDeg = local.minute * 6 + local.second * 0.1;
    const hourHand = view.querySelector("[data-hand='hour']") as SVGElement | null;
    const minHand = view.querySelector("[data-hand='min']") as SVGElement | null;
    if (hourHand) hourHand.setAttribute("transform", `rotate(${hourDeg.toFixed(2)} 60 60)`);
    if (minHand) minHand.setAttribute("transform", `rotate(${minDeg.toFixed(2)} 60 60)`);

    view.querySelectorAll<HTMLElement>(".syfe-pl__worldrow").forEach(row => {
        const tz = row.dataset.tz || "";
        const info = cityClockTime(now, tz);
        const timeEl = row.querySelector("[data-part='time']") as HTMLElement | null;
        const metaEl = row.querySelector("[data-part='meta']") as HTMLElement | null;
        if (!info) {
            if (timeEl) timeEl.textContent = "--:--:--";
            if (metaEl) metaEl.textContent = `无效时区 ${tz}`;
            return;
        }
        const dayLabel = info.dayDiff === 0
            ? "今天"
            : info.dayDiff === 1
                ? "明天"
                : info.dayDiff === -1
                    ? "昨天"
                    : info.dayDiff > 0 ? `${info.dayDiff} 天后` : `${Math.abs(info.dayDiff)} 天前`;
        if (timeEl) timeEl.textContent = info.time;
        if (metaEl) metaEl.textContent = `${info.weekday} · ${dayLabel} · ${info.date} · ${info.offset}`;
    });
}

function renderLapsHTML(elapsed: number): string {
    if (!stopwatchLaps.length) {
        return `<div class="syfe-pl__hintline">点击「计圈」记录每一段用时（当前累计 ${formatDuration(elapsed)}）</div>`;
    }
    const rows = stopwatchLaps.map(lap => `<div class="syfe-pl__laprow">
        <span class="syfe-pl__lapindex">圈 ${lap.index}</span>
        <span class="syfe-pl__lapsplit">+${formatDuration(lap.splitSec)}</span>
        <span class="fn__flex-1"></span>
        <span class="syfe-pl__laptotal">${formatDuration(lap.totalSec)}</span>
    </div>`).join("");
    return `<div class="syfe-pl__laphead"><span>计圈记录</span><span class="syfe-pl__small">${stopwatchLaps.length} 圈 · 最新在前</span></div>${rows}`;
}

function targetLabel(habitId?: string, taskId?: string): string {
    const parts: string[] = [];
    const h = habitId ? getHabits(true).find(x => x.id === habitId) : undefined;
    if (h) parts.push(`${h.icon} ${h.name}`);
    const t = taskId ? getTask(taskId) : undefined;
    if (t) parts.push(t.title);
    return parts.join(" · ");
}

function renderTodayLog(): string {
    const today = todayKey();
    const list = getData().sessions.filter(s => s.dateKey === today).slice().reverse();
    if (list.length === 0) return `<div class="syfe-pl__hintline">今天还没有计时记录</div>`;
    const total = list.reduce((s, x) => s + x.seconds, 0);
    return `<div class="syfe-pl__logtitle">今日记录 ${list.length} 条 · 合计 ${formatDuration(total)}</div>
        <div class="syfe-pl__loglist">${list.slice(0, 12).map(s => {
        const target = targetLabel(s.habitId, s.taskId);
        return `<div class="syfe-pl__logrow">
                <span class="syfe-pl__logdot syfe-pl__logdot--${s.mode}${s.phase === "focus" ? "" : " is-rest"}"></span>
                <span class="syfe-pl__logname">${escapeHTML(modeLabel(s.mode))}${s.phase ? " · " + escapeHTML(phaseLabel(s.phase)) : ""}</span>
                ${target ? `<span class="syfe-pl__metaitem">${escapeHTML(target)}</span>` : ""}
                <span class="fn__flex-1"></span>
                <span class="syfe-pl__logtime">${formatDuration(s.seconds)}</span>
            </div>`;
    }).join("")}</div>`;
}