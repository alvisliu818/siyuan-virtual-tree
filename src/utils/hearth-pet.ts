// Hearth 宠物：16×16 像素精灵（6 种物种 × 5 种心情）与按文档活跃度派生的心情阶梯。
// 参考 my-obsidian 的 pet 卡按功能并入今日概览；纯函数，不依赖宿主 UI。

export type PetSpecies = "cat" | "dog" | "bird" | "fox" | "frog" | "blob";
export type PetMood = "sleepy" | "bored" | "content" | "happy" | "excited";

export const PET_SPECIES: PetSpecies[] = ["cat", "dog", "bird", "fox", "frog", "blob"];
export const PET_SPECIES_LABELS: Record<PetSpecies, string> = {
    cat: "小猫", dog: "小狗", bird: "小鸟", fox: "小狐狸", frog: "小青蛙", blob: "史莱姆",
};
export const PET_MOOD_LABELS: Record<PetMood, string> = {
    sleepy: "犯困", bored: "有点无聊", content: "满足", happy: "开心", excited: "超兴奋",
};
export const PET_DEFAULT_NAME = "豆豆";
export const PET_CONTENT_TODAY = 1;
export const PET_HAPPY_TODAY = 2;
export const PET_EXCITED_TODAY = 3;
export const PET_SLEEPY_AFTER_MS = 6 * 60 * 60 * 1000;
export const PET_PETTED_MS = 30 * 60 * 1000;

export interface PetMoodPulse {
    today: number;
    sinceLastMs: number | null;
    pettedMsAgo: number | null;
    /** 处于自定义夜间时段时宠物会犯困睡觉 */
    night?: boolean;
}

/** 活动决定档位；长时间没有文档改动会睡着；夜间时段犯困；刚摸过至少是开心。 */
export function petMood(pulse: PetMoodPulse): PetMood {
    let mood: PetMood;
    if (pulse.today >= PET_EXCITED_TODAY) mood = "excited";
    else if (pulse.today >= PET_HAPPY_TODAY) mood = "happy";
    else if (pulse.today >= PET_CONTENT_TODAY) mood = "content";
    else mood = "bored";
    if (pulse.night) mood = "sleepy";
    if (pulse.sinceLastMs == null || pulse.sinceLastMs >= PET_SLEEPY_AFTER_MS) mood = "sleepy";
    if (pulse.pettedMsAgo != null && pulse.pettedMsAgo >= 0 && pulse.pettedMsAgo < PET_PETTED_MS && mood !== "excited") {
        mood = "happy";
    }
    return mood;
}

export interface PetColors {
    body: string;
    accent: string;
}

export interface PetColorOverride {
    body?: string;
    accent?: string;
}

/** 是否处于 [start,end) 夜间时段，跨午夜也支持；格式 HH:mm。 */
export function isPetNight(cfg: {nightStart?: string; nightEnd?: string; nightEnabled?: boolean}, now = new Date()): boolean {
    if (cfg.nightEnabled === false) return false;
    const re = /^(\d{1,2}):(\d{2})$/;
    const sm = re.exec(String(cfg.nightStart || "22:00"));
    const em = re.exec(String(cfg.nightEnd || "07:00"));
    if (!sm || !em) return false;
    const mins = now.getHours() * 60 + now.getMinutes();
    const start = Number(sm[1]) * 60 + Number(sm[2]);
    const end = Number(em[1]) * 60 + Number(em[2]);
    if (start === end) return false;
    return start < end ? mins >= start && mins < end : mins >= start || mins < end;
}

const SPECIES_COLORS: Record<PetSpecies, PetColors> = {
    cat: { body: "#e8a33d", accent: "#f7d9b8" },
    dog: { body: "#c08552", accent: "#f2ded0" },
    bird: { body: "#4fa3d9", accent: "#f2c14e" },
    fox: { body: "#e2703a", accent: "#f7efe6" },
    frog: { body: "#6fbf5a", accent: "#f4b8c4" },
    blob: { body: "#9b7bd4", accent: "#ffe08a" },
};

export function petDefaultColors(species: PetSpecies): PetColors {
    return {...(SPECIES_COLORS[species] ?? SPECIES_COLORS.cat)};
}

export function petResolvedColors(species: PetSpecies, override?: PetColorOverride | null): PetColors {
    const base = petDefaultColors(species);
    const valid = (v: unknown): v is string => typeof v === "string" && /^#[0-9a-fA-F]{6}$/.test(v);
    return {
        body: valid(override?.body) ? override!.body! : base.body,
        accent: valid(override?.accent) ? override!.accent! : base.accent,
    };
}

function parseHex(hex: string): [number, number, number] | null {
    const text = hex.trim().replace(/^#/, "");
    const full = text.length === 3 ? text.replace(/./g, c => c + c) : text;
    if (!/^[0-9a-fA-F]{6}$/.test(full)) return null;
    return [parseInt(full.slice(0, 2), 16), parseInt(full.slice(2, 4), 16), parseInt(full.slice(4, 6), 16)];
}

function shadeHex(hex: string, amount: number): string {
    const rgb = parseHex(hex);
    if (!rgb) return hex;
    const target = amount < 0 ? 0 : 255;
    const f = Math.min(1, Math.abs(amount));
    const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
    return `#${rgb.map(c => clamp(c + (target - c) * f).toString(16).padStart(2, "0")).join("")}`;
}

const PET_SPRITE_SIZE = 16;
const PET_BODY: string[] = [
    "..obbbbbbbbbbo..",
    ".obbllllllllbbo.",
    ".obbllllllllbbo.",
    ".obbllllllllbbo.",
    ".obbbllllllbbbo.",
    ".obaaobbbboaabo.",
    "..oooooooooooo..",
];

interface SpeciesArt {
    head: string[];
    eyeRow: number;
    eyeCols: [number, number];
    mouthRow: number;
    mouthCol: number;
    mouthWidth: number;
    nose: boolean;
    mouth: boolean;
}

const SPECIES_ART: Record<PetSpecies, SpeciesArt> = {
    cat: {
        head: [
            "...o........o...",
            "..oao......oao..",
            "..obao....oabo..",
            "..obbo....obbo..",
            "..obbboooobbbo..",
            "..obbbbbbbbbbo..",
            "..obbbbbbbbbbo..",
            "..obbbbbbbbbbo..",
            "...obbbbbbbbo...",
        ],
        eyeRow: 5, eyeCols: [4, 9], mouthRow: 8, mouthCol: 7, mouthWidth: 2, nose: true, mouth: true,
    },
    dog: {
        head: [
            "....oooooooo....",
            "...obbbbbbbbo...",
            "...obbbbbbbbo...",
            "obaobbbbbbbboabo",
            "obaobbbbbbbboabo",
            "obaobbbbbbbboabo",
            ".obobbbbbbbbobo.",
            "...obbbbbbbbo...",
            "....obbbbbbo....",
        ],
        eyeRow: 4, eyeCols: [5, 9], mouthRow: 7, mouthCol: 7, mouthWidth: 2, nose: true, mouth: true,
    },
    bird: {
        head: [
            ".....oooooo.....",
            "....obbbbbbo....",
            "...obbbbbbbbo...",
            "..obbbbbbbbbbo..",
            "..obbbbbbbbbbo..",
            "..obbbbbbbbbbo..",
            "..obbbbaabbbbo..",
            "...obbbaabbbo...",
            "....obbbbbbo....",
        ],
        eyeRow: 3, eyeCols: [4, 9], mouthRow: 6, mouthCol: 7, mouthWidth: 2, nose: false, mouth: false,
    },
    fox: {
        head: [
            "..oo........oo..",
            "..oao......oao..",
            "..oabo....obao..",
            "..obbboooobbbo..",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obllbbbbbbllbo.",
            "..obbllllllbbo..",
            "...obllllllbo...",
        ],
        eyeRow: 4, eyeCols: [4, 10], mouthRow: 7, mouthCol: 7, mouthWidth: 2, nose: true, mouth: true,
    },
    frog: {
        head: [
            "..oooo....oooo..",
            ".obbbbo..obbbbo.",
            ".obbbbboobbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            "..obbbbbbbbbbo..",
            "...obbbbbbbbo...",
        ],
        eyeRow: 1, eyeCols: [3, 11], mouthRow: 6, mouthCol: 5, mouthWidth: 6, nose: false, mouth: true,
    },
    blob: {
        head: [
            "....oooooooo....",
            "..oobbbbbbbboo..",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            ".obbbbbbbbbbbbo.",
            "..obbbbbbbbbbo..",
            "...obbbbbbbbo...",
        ],
        eyeRow: 4, eyeCols: [4, 10], mouthRow: 7, mouthCol: 7, mouthWidth: 2, nose: false, mouth: true,
    },
};

function put(grid: string[][], row: number, col: number, ch: string): void {
    const line = grid[row];
    if (!line || col < 0 || col >= line.length) return;
    line[col] = ch;
}

function paintEye(grid: string[][], row: number, col: number, mood: PetMood): void {
    if (mood === "happy" || mood === "excited") {
        put(grid, row + 1, col, "e");
        put(grid, row, col + 1, "e");
        put(grid, row + 1, col + 2, "e");
        return;
    }
    if (mood === "sleepy") {
        for (let i = 0; i < 3; i++) put(grid, row + 1, col + i, "e");
        return;
    }
    if (mood === "bored") {
        put(grid, row + 1, col, "e");
        put(grid, row + 1, col + 1, "e");
        return;
    }
    put(grid, row, col, "e");
    put(grid, row, col + 1, "e");
    put(grid, row + 1, col, "e");
    put(grid, row + 1, col + 1, "e");
    put(grid, row, col, "w");
}

function paintMouth(grid: string[][], art: SpeciesArt, mood: PetMood): void {
    if (mood === "sleepy") return;
    const {mouthRow: row, mouthCol: col, mouthWidth: width} = art;
    if (!art.mouth) {
        if (mood === "excited") for (let i = 0; i < width; i++) put(grid, row + 1, col + i, "o");
        return;
    }
    for (let i = 0; i < width; i++) put(grid, row, col + i, "o");
    if (mood === "happy" || mood === "excited") {
        put(grid, row - 1, col - 1, "o");
        put(grid, row - 1, col + width, "o");
    }
    if (mood === "excited") for (let i = 0; i < width; i++) put(grid, row + 1, col + i, "o");
}

const HEAD_ROWS = 9;

function moveBlock(grid: string[][], from: number, to: number, dy: number, dx: number): void {
    const block = grid.slice(from, to + 1).map(row => [...row]);
    for (let r = from; r <= to; r++) grid[r] = new Array<string>(PET_SPRITE_SIZE).fill(".");
    block.forEach((row, i) => {
        const target = grid[from + i + dy];
        if (!target) return;
        row.forEach((ch, c) => {
            const col = c + dx;
            if (ch !== "." && col >= 0 && col < PET_SPRITE_SIZE) target[col] = ch;
        });
    });
}

function squash(grid: string[][]): void {
    moveBlock(grid, 0, PET_SPRITE_SIZE - 4, 1, 0);
}

function buildSprite(
    species: PetSpecies,
    face: PetMood,
    opts: {slouch?: number; lean?: number; squash?: boolean} = {},
): string[] {
    const art = SPECIES_ART[species] ?? SPECIES_ART.cat;
    const grid = [...art.head, ...PET_BODY].map(row => row.split(""));
    for (const col of art.eyeCols) paintEye(grid, art.eyeRow, col, face);
    if (art.nose && face !== "sleepy") {
        put(grid, art.mouthRow - 1, art.mouthCol, "a");
        put(grid, art.mouthRow - 1, art.mouthCol + 1, "a");
    }
    paintMouth(grid, art, face);
    const slouch = opts.slouch ?? 0;
    const lean = opts.lean ?? 0;
    if (slouch || lean) moveBlock(grid, 0, HEAD_ROWS - 1, slouch, lean);
    if (opts.squash) squash(grid);
    return grid.map(row => row.join(""));
}

export function petSpriteFrames(species: PetSpecies, mood: PetMood): string[][] {
    switch (mood) {
        case "excited":
            return [
                buildSprite(species, "excited"),
                buildSprite(species, "excited", {slouch: -1}),
                buildSprite(species, "excited", {squash: true}),
            ];
        case "happy":
            return [
                buildSprite(species, "happy"),
                buildSprite(species, "happy", {lean: -1}),
                buildSprite(species, "happy", {lean: 1}),
            ];
        case "content":
            return [
                buildSprite(species, "content"),
                buildSprite(species, "sleepy"),
                buildSprite(species, "content", {lean: 1}),
            ];
        case "bored":
            return [
                buildSprite(species, "bored", {slouch: 1}),
                buildSprite(species, "sleepy", {slouch: 1}),
                buildSprite(species, "bored", {slouch: 1, lean: -1}),
            ];
        default:
            return [
                buildSprite(species, "sleepy", {slouch: 2}),
                buildSprite(species, "sleepy", {slouch: 2, squash: true}),
                buildSprite(species, "sleepy", {slouch: 2, lean: 1}),
            ];
    }
}

interface SpriteRun { row: number; col: number; len: number; ch: string; }

function spriteRuns(rows: string[]): SpriteRun[] {
    const runs: SpriteRun[] = [];
    rows.forEach((row, y) => {
        let start = -1;
        let ch = "";
        const flush = (end: number) => {
            if (start >= 0) runs.push({row: y, col: start, len: end - start, ch});
            start = -1;
            ch = "";
        };
        for (let x = 0; x < row.length; x++) {
            const c = row[x];
            if (c === ".") { flush(x); continue; }
            if (c !== ch) { flush(x); start = x; ch = c; }
        }
        flush(row.length);
    });
    return runs;
}

/** 3 帧像素精灵 SVG，CSS 负责按心情轮播帧。 */
export function petSpriteHTML(species: PetSpecies, mood: PetMood, colorsOverride?: PetColorOverride | null): string {
    const colors = petResolvedColors(species, colorsOverride);
    const fills: Record<string, string> = {
        o: shadeHex(colors.body, -0.55),
        b: colors.body,
        l: colors.accent,
        a: colors.accent,
        e: "#2b2b33",
        w: "#ffffff",
    };
    const frames = petSpriteFrames(species, mood);
    const groups = frames.map((frame, index) => {
        const rects = spriteRuns(frame).map(run =>
            `<rect x="${run.col}" y="${run.row}" width="${run.len}" height="1" fill="${fills[run.ch] ?? fills.b}" />`).join("");
        return `<g class="syfe-extra-pet-frame" style="animation-delay:${index * 0.9}s">${rects}</g>`;
    }).join("");
    return `<svg class="syfe-extra-pet-sprite" data-mood="${mood}" data-species="${species}" viewBox="0 0 16 16" shape-rendering="crispEdges" aria-label="${PET_SPECIES_LABELS[species]}">${groups}</svg>`;
}