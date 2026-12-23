import { PanelSection, PanelSectionRow, Router, SliderField, ToggleField, staticClasses } from "@decky/ui";
import { ButtonItem, DropdownItem } from "./menufocus";
import { callable, definePlugin, toaster } from "@decky/api";
import { useCallback, useEffect, useRef, useState } from "react";
import { MdAutoAwesomeMotion } from "react-icons/md";
import {
  SteamPart,
  getSteamAuto,
  screenRates,
  setSteamAuto,
  snapToFit,
  startSteamSync,
  stopSteamSync,
  syncSteam,
  useSteamNote,
} from "./steam";
import { askDelete, gameCountText, GamesPage, ListedGame, OpenGamesButton, useGameCount } from "./games";
import { MangoFlatpakSection } from "./flatpak";

// ---------------------------------------------------------------------------------------------
// backend
// ---------------------------------------------------------------------------------------------

// Lossless Scaling's "Frame Generation" panel (Type: fg and lsfg_model together)
interface Profile {
  fg: "off" | "lsfg"; // switches live
  lsfg_model: "3.1" | "4.0"; // fixed when the game starts
  mode: "fixed" | "adaptive";
  multiplier: number;
  target: number;
  flow_scale: number;
  performance: boolean;
  // Fixed mode: real frame limit (0 = off)
  limit: number;
  // how MangoHud's limiter holds the real frames: early = smoothest, late = lowest latency
  limit_method: "early" | "late";
  // Lossless Scaling's Scaling panel
  scaling: "off" | "ls1" | "ls1-performance" | "fsr";
  scale_mode: "auto" | "custom";
  scale_factor: number; // hundredths, 100-200 = 1.00-2.00
  sharpness: number; // percent
}

interface Status {
  installed: boolean;
  engine_version: string | null;
  wrapper: string;
  deck_model: "lcd" | "oled" | null;
  // the display that shows the game, checked when the panel opens (rates: an external display's is the one it runs at)
  display?: { external: boolean; rates: number[]; max_hz: number; builtin_rates: number[] };
  mangohud?: boolean; // MangoHud's Vulkan layer is installed: it holds the real frames (Fixed)
  refresh: number;
  dll: string | null;
  lsfg40?: boolean | null; // this Lossless Scaling brings LSFG 4.0 (null: could not be read)
  error: string | null;
}

interface GameState {
  appid: string;
  enabled: boolean;
  own: boolean; // the game has its own profile (else it takes the default profile when it starts)
  profile: Profile;
  // Compare (A/B) is on for the running session
  compare: boolean;
}

interface GameEntry {
  appid: string;
  name: string;
  enabled: boolean;
  own: boolean;
}

type LiveState =
  | "no_session"
  | "off"
  | "starting"
  | "not_loaded"
  | "preparing"
  | "active"
  | "live_off"
  | "compare"
  | "unavailable"
  | "wrong_model"
  | "failed"
  | "stale"
  | "at_target"
  | "scaling_only"
  | "settling"
  | "error";

interface Live {
  state: LiveState;
  age?: number;
  external?: boolean; // an external display is connected (its refresh rates are left alone)
  anti_cheat?: boolean; // the game's folder holds anti-cheat files
  shader?: string; // Decky Glass' shader in this game
  // Compare: the base frame rate limit in force
  limit?: number;
  mangohud?: boolean; // this session's real frames are held by MangoHud
  problem?: string | null;
  adaptive?: boolean;
  multiplier?: number;
  target?: number;
  restart_needed?: boolean;
  lsfg_model?: string | null; // the model that runs
  lsfg_fallback?: boolean; // LSFG 4.0 could not start: 3.1 runs
  real_fps?: number;
  output_fps?: number;
  fps_missing?: "menu" | "starting" | "log"; // why there is no frame rate to show
  menu_pause?: boolean;
  scaling?: {
    active: boolean;
    pending?: boolean;
    reason?: string | null;
    method?: string;
    requested?: string;
    source?: number[];
    output?: number[];
    fallback?: string | null;
  };
}

const getStatus = callable<[], Status>("get_status");
const repairEngine = callable<[], { ok: boolean; error?: string }>("repair_engine");
const getGame = callable<[string], GameState>("get_game");
const setGameEnabled = callable<[appid: string, name: string, on: boolean, running: boolean], GameState>("set_game_enabled");
const setGameProfile = callable<[string, Profile], GameState>("set_game_profile");
const getDefaultProfile = callable<[], Profile>("get_default_profile");
const setDefaultProfile = callable<[Profile | null], Profile>("set_default_profile");
const setCompare = callable<[string, boolean], GameState>("set_compare");
const deleteGame = callable<[string], GameState>("delete_game");
const listGames = callable<[], GameEntry[]>("list_games");
const getLiveStatus = callable<[string], Live>("get_live_status");
const installedGames = callable<[], { appid: string; name: string }[]>("installed_games");
const gameCheck = callable<[string], { anti_cheat: boolean }>("game_check");

// ---------------------------------------------------------------------------------------------
// Steam launch options
// ---------------------------------------------------------------------------------------------

const SHORTCUT_APP_TYPE = 1073741824;

interface RunningApp {
  appid: string;
  name: string;
  shortcut: boolean;
}


// Steam reports no running game for a moment now and then (since its client update of 16.12.2026,
// e.g. while one of its menus is open). The panel keeps the game until Steam has reported none, or
// another one, for 4 s: dropping and rebuilding the game's settings took away the control that had
// the focus, and the press went on to another one ("Delete all game profiles").
let appMissingSince = 0;
function followApp<T extends { appid: string }>(prev: T | null, now: T | null): T | null {
  if (prev && now?.appid !== prev.appid) {
    if (!appMissingSince) appMissingSince = Date.now();
    if (Date.now() - appMissingSince < 4000) return prev;
  }
  appMissingSince = 0;
  return prev?.appid === now?.appid ? prev : now;
}
function currentApp(): RunningApp | null {
  const app = Router.MainRunningApp;
  if (!app || !app.appid) return null;
  return {
    appid: String(app.appid),
    name: app.display_name || `App ${app.appid}`,
    shortcut: Number(app.app_type) === SHORTCUT_APP_TYPE,
  };
}

function isShortcut(appid: string): boolean {
  try {
    const ov = appStore.GetAppOverviewByAppID(Number(appid));
    return Number(ov?.app_type) === SHORTCUT_APP_TYPE;
  } catch {
    return false;
  }
}

const launchLog = callable<[message: string], void>("log");
const log = (message: string) => {
  console.log(`[Decky LS] ${message}`);
  launchLog(message).catch(() => {});
};

// Steam's launch options of a game. A non-Steam game (shortcut) keeps its whole start command there
// (e.g. RetroDECK: run net.retrodeck.retrodeck "<rom>"), so they are read with care: only an answer
// from Steam that really holds them counts. An answer without them is not taken for empty launch
// options (written back, that would overwrite the start command); the next answer is waited for.
function readLaunchOptions(appid: string, shortcut: boolean): Promise<string> {
  return new Promise((resolve, reject) => {
    let done = false;
    let reg: { unregister: () => void } | null = null;
    const finish = (value: string | null, err?: string) => {
      if (done) return;
      done = true;
      // the callback may fire synchronously, before `reg` is assigned
      setTimeout(() => reg?.unregister(), 0);
      if (value === null) reject(new Error(err ?? "Could not read launch options"));
      else resolve(value);
    };
    reg = SteamClient.Apps.RegisterForAppDetails(Number(appid), (details) => {
      const opts = shortcut ? details?.strShortcutLaunchOptions : details?.strLaunchOptions;
      if (typeof opts === "string") finish(opts);
      else if (!shortcut && details) finish(""); // a Steam game without launch options
    });
    setTimeout(() => finish(null, "Timed out reading launch options"), 4000);
  });
}

// Changes a game's launch options from `before` to `next`, only when it is safe, and logs every
// change (before and after). `rest` strips the plugin's own part: everything else (a shortcut's
// start command, the user's own options) must stay exactly as it was. Steam's launch options are
// read once more right before writing and must still be `before`. False: nothing was written.
async function writeLaunchOptions(
  appid: string,
  shortcut: boolean,
  before: string,
  next: string,
  rest: (opts: string) => string,
): Promise<boolean> {
  if (next === before) return true;
  const kind = shortcut ? "non-Steam game" : "game";
  const others = (opts: string) => rest(opts).replace(/%command%/g, " ").replace(/\s+/g, " ").trim();
  if (others(next) !== others(before)) {
    log(`Launch options of ${kind} ${appid} NOT changed: the change would touch more than the plugin's part ("${before}" -> "${next}")`);
    return false;
  }
  let again: string;
  try {
    again = await readLaunchOptions(appid, shortcut);
  } catch (e) {
    log(`Launch options of ${kind} ${appid} NOT changed: Steam did not return them again (${e})`);
    return false;
  }
  if (again !== before) {
    log(`Launch options of ${kind} ${appid} NOT changed: Steam returned different ones on a second read ("${before}", then "${again}")`);
    return false;
  }
  if (shortcut) SteamClient.Apps.SetShortcutLaunchOptions(Number(appid), next);
  else SteamClient.Apps.SetAppLaunchOptions(Number(appid), next);
  log(`Launch options of ${kind} ${appid}: "${before}" -> "${next}"`);
  return true;
}

function escapeRe(s: string) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripWrapper(opts: string, wrapper: string): string {
  // "<wrapper> <appid> " directly in front of %command%, wherever the user put it
  const re = new RegExp(`\\s*${escapeRe(wrapper)}\\s+\\d+(?=\\s+%command%)`, "g");
  let out = opts.replace(re, " ").replace(/\s{2,}/g, " ").trim();
  if (out === "%command%") out = "";
  return out;
}

function addWrapper(opts: string, wrapper: string, appid: string): string {
  const clean = stripWrapper(opts, wrapper);
  const part = `${wrapper} ${appid} %command%`;
  if (clean.includes("%command%")) return clean.replace("%command%", part);
  return clean ? `${part} ${clean}` : part;
}

function hasWrapper(opts: string, wrapper: string): boolean {
  return opts.includes(wrapper);
}

// another frame generator's launcher in the same game
// Other tools that put frame generation or a MAKO layer into a game: only one per game.
const OTHER_TOOLS: { match: string; name: string }[] = [
  { match: "smooth-frames-run", name: "Smooth Frames" },
  { match: "mako-run", name: "MAKO" },
  { match: "mako-launch", name: "MAKO" },
  { match: "lsfg-vk", name: "lsfg-vk" },
  { match: "~/lsfg", name: "lsfg-vk" },
];

function otherTool(opts: string): string | null {
  return OTHER_TOOLS.find((t) => opts.includes(t.match))?.name ?? null;
}

// The Mango Limiter counts only while it limits the game (its shared status): its launch option
// stays when its limit is turned off in the running game.
const mangoLimits = callable<[string], boolean>("mango_limits");
async function conflictFor(appid: string, opts: string): Promise<string | null> {
  return otherTool(opts) ?? ((await mangoLimits(appid).catch(() => false)) ? "Mango Limiter" : null);
}


async function applyLaunchOptions(appid: string, wrapper: string, enable: boolean): Promise<boolean> {
  const shortcut = isShortcut(appid);
  const before = await readLaunchOptions(appid, shortcut);
  const next = enable ? addWrapper(before, wrapper, appid) : stripWrapper(before, wrapper);
  if (!(await writeLaunchOptions(appid, shortcut, before, next, (o) => stripWrapper(o, wrapper)))) return false;
  await new Promise((r) => setTimeout(r, 400));
  const after = await readLaunchOptions(appid, shortcut);
  return hasWrapper(after, wrapper) === enable;
}

// ---------------------------------------------------------------------------------------------
// live status
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// The Deck's refresh rates and anti-cheat (same code in Decky Smooth Frames and Decky LS). Steam's
// frame limit and refresh rate are set in steam.tsx. Games with anti-cheat get a notice, nothing
// is blocked.
// ---------------------------------------------------------------------------------------------

// A box the user must not miss.
function Warning({ tone, title, children }: { tone: "red" | "yellow"; title: string; children?: React.ReactNode }) {
  const color = tone === "red" ? "#d9453a" : "#d6a01d";
  return (
    <div
      style={{
        border: `2px solid ${color}`,
        background: tone === "red" ? "rgba(217, 69, 58, 0.18)" : "rgba(214, 160, 29, 0.18)",
        borderRadius: "6px",
        padding: "8px 10px",
        margin: "4px 0",
      }}
    >
      <div style={{ fontSize: "14px", fontWeight: 700, color: "#ffffff", marginBottom: "4px" }}>⚠ {title}</div>
      <div style={{ fontSize: "12px", lineHeight: "16px", color: "#e6e8ea" }}>{children}</div>
    </div>
  );
}

// A game with anti-cheat: only a notice, nothing is blocked.
function AntiCheatNotice({ plugin }: { plugin: string }) {
  return (
    <PanelSectionRow>
      <Warning tone="yellow" title="This game uses anti-cheat">
        {plugin} runs in it at your own risk: frame generation and the frame limit run inside the game, and an anti-cheat
        could take that for a cheat, above all in online games.
      </Warning>
    </PanelSectionRow>
  );
}

type Tone = "green" | "yellow" | "red" | "grey" | "blue";
const TONE_COLOR: Record<Tone, string> = {
  green: "#5ba32b",
  yellow: "#d6a01d",
  red: "#d9453a",
  grey: "#8b929a",
  blue: "#1a9fff",
};

function modeText(live: Live): string {
  const mode = live.adaptive ? `Adaptive, target ${live.target}` : `Fixed ×${live.multiplier}`;
  const model = `LSFG ${live.lsfg_model ?? "3.1"}`;
  return `${model} · ${mode}`;
}

// The frame rate belongs in the title: real frames → frames on screen
function activeTitle(live: Live): string {
  if (live.real_fps === undefined) return "Active – frame rate unknown";
  return live.output_fps !== undefined
    ? `Active – ${live.real_fps} → ${live.output_fps} FPS`
    : `Active – ${live.real_fps} real FPS`;
}

const FPS_MISSING: Record<NonNullable<Live["fps_missing"]>, string> = {
  menu: "Not measured yet: return to the game for a few seconds, then open this panel again.",
  starting: "Not measured yet: the game has just started.",
  log: "Frames are generated, but no frame rate from this game reaches the plugin.",
};

function describe(live: Live | null, enabled: boolean, launchOk: boolean): { tone: Tone; title: string; detail?: string } {
  if (!live) return { tone: "grey", title: "Loading status…" };
  if (live.state === "live_off" || (!enabled && live.state !== "no_session" && live.state !== "off"))
    return {
      tone: "grey",
      title: enabled ? "Frame generation off" : "Off",
      detail: "Real frames only, no frame limit. Frame generation switches instantly while the game runs.",
    };
  switch (live.state) {
    case "no_session":
      if (enabled && !launchOk) return { tone: "red", title: "Launch option missing", detail: "Turn the toggle off and on again." };
      return enabled
        ? { tone: "yellow", title: "On – restart the game", detail: "Lossless Scaling loads when the game starts." }
        : { tone: "grey", title: "Off" };
    case "off":
      return enabled
        ? { tone: "yellow", title: "On – restart the game", detail: "This session was started without Lossless Scaling." }
        : { tone: "grey", title: "Off" };
    case "starting":
      return { tone: "grey", title: "Game starting…" };
    case "not_loaded":
      return {
        tone: "red",
        title: "Not loaded",
        detail: live.problem ?? "The game did not open a Vulkan swapchain with Lossless Scaling. OpenGL games and some launchers are not supported.",
      };
    case "preparing":
      return { tone: "yellow", title: "Preparing frame generation…", detail: live.problem ?? undefined };
    case "active":
      return {
        tone: "green",
        title: activeTitle(live),
        detail: modeText(live) + (live.mangohud && !live.adaptive ? " · real frames held by MangoHud" : ""),
      };
    case "unavailable":
    case "wrong_model":
      return {
        tone: "red",
        title: "Lossless Scaling could not be loaded",
        detail: live.problem ?? "Check that Lossless Scaling is installed (it does not need to run) and restart the game.",
      };
    case "failed":
      return { tone: "red", title: "Frame generation failed", detail: live.problem ?? undefined };
    case "stale":
      return { tone: "grey", title: "No new frames", detail: "Game paused, in a menu or in the background." };
    case "compare":
      return {
        tone: "blue",
        title: "Compare: real frames only",
        detail:
          (live.real_fps !== undefined ? `${live.real_fps} real FPS, ` : "") +
          (live.adaptive
            ? `still up to ${live.limit ?? live.target} FPS. `
            : `still limited to ${live.limit} FPS. `) +
          "Switch Compare off to see frame generation again.",
      };
    case "scaling_only":
      return { tone: "green", title: "Scaling active – frame generation off", detail: "Frame generation switches instantly while the game runs." };
    case "at_target":
      return {
        tone: "grey",
        title: "Game at target – no frames needed",
        detail: `${live.real_fps} real FPS. Frames are generated as soon as the game drops below ${live.target} FPS.`,
      };
    case "settling":
      return {
        tone: "yellow",
        title: "Waiting – frame generation is settling",
        detail: `${live.real_fps} real FPS → ${live.output_fps} FPS. Adaptive is measuring the new frame rate and generates nothing yet.`,
      };
    default:
      return { tone: "red", title: "Could not read status", detail: live.problem ?? undefined };
  }
}

const SCALER_NAME: Record<string, string> = {
  ls1: "LS1",
  "ls1-performance": "LS1 Performance",
  mako: "FSR",
  native: "Native",
};

// MAKO's reasons for not scaling, in plain words
const SCALING_REASON: Record<string, string> = {
  "gamescope-presentation-target-no-headroom":
    "the game outputs at the screen's resolution. Lower it in the game's settings; if it already is, try windowed or exclusive fullscreen.",
  "variable-surface-no-headroom":
    "the game outputs at the screen's resolution. Lower it in the game's settings; if it already is, try windowed or exclusive fullscreen.",
  "variable-surface-memory-budget": "not enough graphics memory for the larger image.",
  "gamescope-presentation-target-unavailable": "the screen size could not be read from Gamescope. Restart the game.",
  "gamescope-wsi-surface-unproven": "the screen size could not be read from Gamescope. Restart the game.",
  "application-extent-mismatch": "the game picked its own window size. Try another display mode in the game.",
  "application-extent-override-no-source-presentation-split":
    "the game picked its own window size. Try another display mode in the game.",
  "factor-not-upscaling": "a factor of 1.0 does not scale.",
  "swapchain-shape-unsupported": "the game's output format is not supported.",
  "swapchain-format-unsupported": "the game's output format is not supported.",
  "queue-presentation-unsupported": "the game's output format is not supported.",
  "queue-commands-unsupported": "the game's output format is not supported.",
  "process-unsupported": "not supported for this program.",
};

function scalingReason(reason?: string | null): string {
  if (!reason) return " – the game may not render with Vulkan.";
  return `: ${SCALING_REASON[reason] ?? reason}`;
}

function ScalingLine({ scaling }: { scaling: NonNullable<Live["scaling"]> }) {
  if (!scaling.active) {
    if (scaling.pending) return <div style={{ opacity: 0.8 }}>Scaling: starting…</div>;
    return <div style={{ color: TONE_COLOR.yellow }}>Scaling not active{scalingReason(scaling.reason)}</div>;
  }
  const method = scaling.method ?? "";
  const requested = scaling.requested ?? method;
  const name = SCALER_NAME[method] ?? method;
  const size =
    scaling.source?.[0] && scaling.output?.[0]
      ? ` · ${scaling.source![0]}×${scaling.source![1]} → ${scaling.output![0]}×${scaling.output![1]}`
      : "";
  if (method !== requested)
    return (
      <div style={{ color: TONE_COLOR.yellow }}>
        {SCALER_NAME[requested] ?? requested} could not be loaded, {name} scales instead{size}.{scaling.fallback ? ` ${scaling.fallback}` : ""}
      </div>
    );
  return <div style={{ opacity: 0.8 }}>Scaling: {name}{size}</div>;
}

function GameLine({ app, live, enabled, launchOk }: { app: RunningApp; live: Live | null; enabled: boolean; launchOk: boolean }) {
  const d = describe(live, enabled, launchOk);
  const restart = enabled && live?.restart_needed;
  return (
    <div>
      <div style={{ fontWeight: "bold", color: "#dcdedf" }}>
        {app.name}
        {app.shortcut && <span style={{ opacity: 0.6, fontWeight: "normal" }}> (Non-Steam)</span>}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: "6px", marginTop: "2px" }}>
        <span
          style={{
            width: "8px",
            height: "8px",
            borderRadius: "50%",
            background: TONE_COLOR[d.tone],
            boxShadow: d.tone === "green" ? `0 0 6px ${TONE_COLOR.green}` : undefined,
            flexShrink: 0,
          }}
        />
        <span>{d.title}</span>
      </div>
      {d.detail && <div style={{ opacity: 0.8 }}>{d.detail}</div>}
      {live?.scaling && (enabled || live.scaling.active) && <ScalingLine scaling={live.scaling} />}
      {!enabled && live?.scaling?.active && (
        <div style={{ color: TONE_COLOR.yellow }}>Scaling stays active until the game restarts.</div>
      )}
      {live?.state === "active" && enabled && live.fps_missing && (
        <div style={{ color: TONE_COLOR.yellow }}>{FPS_MISSING[live.fps_missing]}</div>
      )}
      {live?.menu_pause && ["active", "at_target", "settling"].includes(live.state) && (
        <div style={{ opacity: 0.6 }}>
          Frame generation pauses while Steam's menu is open. The numbers are from the
          game just before; generation resumes when you return.
        </div>
      )}
      {enabled && live?.lsfg_fallback && (
        <div style={{ color: TONE_COLOR.yellow }}>
          LSFG 4.0 could not start, so LSFG 3.1 runs. LSFG 4.0 needs the current Lossless Scaling from Steam (3.3 or newer,
          no beta branch).
        </div>
      )}
      {restart && <div style={{ color: TONE_COLOR.yellow }}>Restart the game to apply your changes.</div>}
    </div>
  );
}

// ---------------------------------------------------------------------------------------------
// settings: Lossless Scaling's Frame Generation panel
// ---------------------------------------------------------------------------------------------

// Factor as in Lossless Scaling: 1.0, 1.25, 1.5 …
function formatFactor(hundredths: number): string {
  return (hundredths / 100).toFixed(hundredths % 10 === 0 ? 1 : 2);
}

// Local copy of the profile for one section. Dropdowns and toggles save at once, sliders after
// a short pause; a pending save is sent when the section closes, and the game's saved profile
// never overwrites a change that is still on its way.
function useProfileEditor(profile: Profile, onChange: (p: Profile) => void) {
  const [p, setP] = useState<Profile>(profile);
  const cur = useRef<Profile>(profile);
  const pending = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const latest = useRef(onChange);
  latest.current = onChange;
  useEffect(() => {
    if (pending.current) return;
    cur.current = profile;
    setP(profile);
  }, [profile]);
  const flush = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    if (!pending.current) return;
    pending.current = false;
    latest.current(cur.current);
  }, []);
  useEffect(() => flush, [flush]);
  const patch = useCallback(
    (changes: Partial<Profile>, slider = false) => {
      cur.current = { ...cur.current, ...changes };
      setP(cur.current);
      pending.current = true;
      if (timer.current) clearTimeout(timer.current);
      if (slider) timer.current = setTimeout(flush, 350);
      else flush();
    },
    [flush],
  );
  const set = <K extends keyof Profile>(k: K, v: Profile[K], slider = false) =>
    patch({ [k]: v } as Partial<Profile>, slider);
  return [p, set, patch] as const;
}

// A/B: real frames only at the same limit, for the running session (off again at the next start)
function CompareToggle({
  limit,
  adaptive,
  multiplier,
  compare,
  running,
  onCompare,
}: {
  limit: number;
  adaptive: boolean;
  multiplier: number;
  compare: boolean;
  running: boolean;
  onCompare: (on: boolean) => void;
}) {
  const fg = adaptive ? `frame generation up to ${limit} FPS` : `frame generation: ${limit} → ${limit * multiplier} FPS`;
  return (
    <PanelSectionRow>
      <ToggleField
        label="Compare"
        description={
          limit <= 0
            ? "Needs a frame rate limit, so real frames and frame generation run at the same base frame rate."
            : !running
              ? `A/B while the game runs: real frames only, still ${adaptive ? "up to" : "limited to"} ${limit} FPS.`
              : compare
                ? `Real frames only, ${adaptive ? "up to" : "at"} ${limit} FPS. Switch off for ${fg}.`
                : `Real frames only, still ${adaptive ? "up to" : "limited to"} ${limit} FPS. Off again at the next game start.`
        }
        checked={compare && limit > 0}
        disabled={limit <= 0 || (!running && !compare)}
        onChange={onCompare}
      />
    </PanelSectionRow>
  );
}

function FrameGeneration({
  profile,
  refresh,
  onChange,
  compare,
  running,
  onCompare,
  disabled,
  mangohud,
  rates,
  free,
  lsfg40,
  runningModel,
  forNew,
}: {
  forNew?: boolean; // the default profile: no game runs with it
  lsfg40?: boolean | null;
  runningModel?: string | null; // the LSFG model of the running game
  rates: number[];
  free: boolean; // external display or VRR: every frame rate allowed
  disabled?: boolean;
  mangohud: boolean;
  profile: Profile;
  refresh: number;
  onChange: (p: Profile) => void;
  compare: boolean;
  running: boolean;
  onCompare: (on: boolean) => void;
}) {
  const [p, set, patch] = useProfileEditor(profile, onChange);
  const adaptive = p.mode === "adaptive";
  const typeRow = (
    <PanelSectionRow>
      <DropdownItem
        label="Type"
          disabled={disabled}
        description={
          forNew
            ? p.fg === "lsfg" && p.lsfg_model === "4.0" && lsfg40 === false
              ? "Your Lossless Scaling has no LSFG 4.0, so LSFG 3.1 runs. Update it in Steam (3.3 or newer, no beta branch)."
              : "The LSFG version new games start with."
            : p.fg !== "lsfg"
            ? "Off – real frames only. Switches instantly while the game runs."
            : p.lsfg_model === "4.0" && lsfg40 === false
              ? "Your Lossless Scaling has no LSFG 4.0, so LSFG 3.1 runs. Update it in Steam (3.3 or newer, no beta branch)."
              : runningModel && runningModel !== p.lsfg_model
                ? `The game runs with LSFG ${runningModel}. Restart it to change to LSFG ${p.lsfg_model}.`
                : p.lsfg_model === "4.0"
                  ? "The newest model. Needs more GPU time than LSFG 3.1 with Performance. Off switches instantly, another version needs a game restart."
                  : "Off switches instantly while the game runs, another version needs a game restart."
        }
        rgOptions={[
          { data: "off", label: "Off" },
          { data: "4.0", label: "LSFG 4.0" },
          { data: "3.1", label: "LSFG 3.1" },
        ]}
        selectedOption={p.fg === "off" ? "off" : (p.lsfg_model ?? "3.1")}
        onChange={(o) => (o.data === "off" ? set("fg", "off") : patch({ fg: "lsfg", lsfg_model: o.data }))}
      />
    </PanelSectionRow>
  );
  // the method of MangoHud's limiter, or the note that MAKO's own limiter holds the frames
  const limitMethod = p.limit > 0 && (mangohud ? (
    <PanelSectionRow>
      <DropdownItem
        label="Method"
        description={p.fg === "off" ? "MangoHud holds the game's frames, in front of scaling." : "MangoHud holds the real frames, in front of frame generation."}
        disabled={disabled}
        rgOptions={[
          { data: "early" as const, label: "Early – smoothest" },
          { data: "late" as const, label: "Late – lowest latency" },
        ]}
        selectedOption={p.limit_method ?? "early"}
        onChange={(o: { data: "early" | "late" }) => set("limit_method", o.data)}
      />
    </PanelSectionRow>
  ) : (
    <PanelSectionRow>
      <div style={{ fontSize: "12px", color: "#b8bcbf" }}>
        MangoHud is not installed, so MAKO's own limiter holds the {p.fg === "off" ? "game's" : "real"} frames (like Early).
      </div>
    </PanelSectionRow>
  ));
  if (p.fg === "off") {
    if (p.scaling === "off") return typeRow;
    // scaling only: the same limit holds the game's frames (frame generation off)
    return (
      <>
        {typeRow}
        <PanelSectionRow>
          <ToggleField
            label="Frame Rate Limit"
            disabled={disabled}
            description={
              p.limit > 0
                ? `Scaling only: limits the game to ${p.limit} FPS.`
                : "Off – the game's frames are not limited."
            }
            checked={p.limit > 0}
            onChange={(on) => set("limit", on ? Math.round(refresh / p.multiplier) : 0)}
          />
        </PanelSectionRow>
        {p.limit > 0 && (
          <PanelSectionRow>
            <SliderField
              label="FPS"
              disabled={disabled}
              value={p.limit}
              min={10}
              max={Math.max(120, refresh)}
              step={1}
              showValue={true}
              editableValue={true}
              valueSuffix=" FPS"
              // like Steam's slider: only frame rates that fit a refresh rate
              onChange={(n) => set("limit", snapToFit(n, p.limit, 10, Math.max(120, refresh), rates, (f) => f, free), true)}
            />
          </PanelSectionRow>
        )}
        {limitMethod}
      </>
    );
  }

  return (
    <>
      {typeRow}
      <PanelSectionRow>
        <DropdownItem
          label="Mode"
          disabled={disabled}
          description={
            adaptive
              ? "Generates as many frames as needed to reach the target, from any base frame rate."
              : "Multiplies the game's frame rate by a fixed factor."
          }
          rgOptions={[
            { data: "fixed", label: "Fixed" },
            { data: "adaptive", label: "Adaptive" },
          ]}
          selectedOption={p.mode}
          onChange={(o) => set("mode", o.data)}
        />
      </PanelSectionRow>
      {adaptive ? (
        <PanelSectionRow>
          <SliderField
            label="Target"
          disabled={disabled}
            description={`Frames per second on screen. ${refresh} matches this screen.`}
            value={p.target}
            min={30}
            max={Math.max(144, refresh)}
            step={1}
            showValue={true}
            editableValue={true}
            valueSuffix=" FPS"
            // like Steam's slider: only targets that fit a refresh rate
            onChange={(n) => set("target", snapToFit(n, p.target, 30, Math.max(144, refresh), rates, (f) => f, free), true)}
          />
        </PanelSectionRow>
      ) : (
        <>
          <PanelSectionRow>
            <DropdownItem
              label="Multiplier"
          disabled={disabled}
              description={`Real frames × ${p.multiplier} on screen.`}
              rgOptions={[2, 3, 4].map((m) => ({ data: m, label: `×${m}` }))}
              selectedOption={p.multiplier}
              onChange={(o) => {
                // a limit at the old "refresh ÷ multiplier" follows the new multiplier
                const followed = p.limit === Math.round(refresh / p.multiplier);
                patch({ multiplier: o.data, limit: followed ? Math.round(refresh / o.data) : p.limit });
              }}
            />
          </PanelSectionRow>
          <PanelSectionRow>
            <ToggleField
              label="Frame Rate Limit"
          disabled={disabled}
              description={
                p.limit > 0
                  ? `Limits the game's real frames to ${p.limit} FPS: ${p.limit} × ${p.multiplier} = ${p.limit * p.multiplier} FPS on screen.`
                  : `Off – the game's real frames are not limited. On this ${refresh} Hz screen, more than ${Math.round(refresh / p.multiplier)} real FPS add latency.`
              }
              checked={p.limit > 0}
              onChange={(on) => set("limit", on ? Math.round(refresh / p.multiplier) : 0)}
            />
          </PanelSectionRow>
          {p.limit > 0 && (
            <PanelSectionRow>
              <SliderField
                label="Base FPS"
          disabled={disabled}
                value={p.limit}
                min={10}
                max={120}
                step={1}
                showValue={true}
                editableValue={true}
                valueSuffix=" FPS"
                // like Steam's slider: only base frame rates whose frames on screen fit a refresh rate
                onChange={(n) => set("limit", snapToFit(n, p.limit, 10, 120, rates, (f) => f * p.multiplier, free), true)}
              />
            </PanelSectionRow>
          )}
          {limitMethod}
        </>
      )}
      {!forNew && (
      <CompareToggle
        limit={adaptive ? p.target : p.limit}
        adaptive={adaptive}
        multiplier={p.multiplier}
        compare={compare}
        running={running}
        onCompare={onCompare}
      />
      )}
      <PanelSectionRow>
        <SliderField
          label="Flow Scale"
          description="Resolution of the motion estimation. Lower is faster, higher is more accurate."
          value={p.flow_scale}
          min={25}
          max={100}
          step={5}
          showValue={true}
          valueSuffix=" %"
          onChange={(n) => set("flow_scale", n, true)}
        />
      </PanelSectionRow>
      {/* LSFG 4.0 has no lighter variant */}
      {p.lsfg_model !== "4.0" && (
        <PanelSectionRow>
          <ToggleField
            label="Performance"
            description="Lighter LSFG 3.1 model: much less GPU load, slightly lower quality. Recommended on the Steam Deck and other handhelds."
            checked={p.performance}
            onChange={(v) => set("performance", v)}
          />
        </PanelSectionRow>
      )}
    </>
  );
}

function Scaling({ profile, onChange }: { profile: Profile; onChange: (p: Profile) => void }) {
  const [p, set] = useProfileEditor(profile, onChange);
  const on = p.scaling !== "off";
  return (
    <>
      <PanelSectionRow>
        <DropdownItem
          label="Type"
          description={
            on
              ? `Lower the resolution in the game's settings: ${p.scaling === "fsr" ? "FSR 1" : "LS1"} scales it up. Restart the game after turning it on or off.`
              : "Off – the game is shown at its own resolution. Restart the game after turning it on."
          }
          rgOptions={[
            { data: "off", label: "Off" },
            { data: "ls1", label: "LS1" },
            { data: "ls1-performance", label: "LS1 Performance" },
            { data: "fsr", label: "FSR" },
          ]}
          selectedOption={p.scaling}
          onChange={(o) => set("scaling", o.data)}
        />
      </PanelSectionRow>
      {on && (
        <>
          <PanelSectionRow>
            <DropdownItem
              label="Scaling mode"
              description={
                p.scale_mode === "custom"
                  ? "The game's resolution × the factor, at most the screen size. Restart the game after changing it."
                  : "Scales the game's resolution up to the screen size (at most 2×), keeping its aspect ratio."
              }
              rgOptions={[
                { data: "auto", label: "Auto" },
                { data: "custom", label: "Custom" },
              ]}
              selectedOption={p.scale_mode}
              onChange={(o) => set("scale_mode", o.data)}
            />
          </PanelSectionRow>
          {p.scale_mode === "custom" && (
            <PanelSectionRow>
              <SliderField
                label={`Factor  ${formatFactor(p.scale_factor)}`}
                value={p.scale_factor}
                min={100}
                max={200}
                step={5}
                notchCount={5}
                notchLabels={[
                  { notchIndex: 0, label: "1.0", value: 100 },
                  { notchIndex: 1, label: "1.25", value: 125 },
                  { notchIndex: 2, label: "1.5", value: 150 },
                  { notchIndex: 3, label: "1.75", value: 175 },
                  { notchIndex: 4, label: "2.0", value: 200 },
                ]}
                onChange={(n) => set("scale_factor", n, true)}
              />
            </PanelSectionRow>
          )}
          <PanelSectionRow>
            <SliderField
              label="Sharpness"
              value={p.sharpness}
              min={0}
              max={100}
              step={5}
              showValue={true}
              valueSuffix=" %"
              onChange={(n) => set("sharpness", n, true)}
            />
          </PanelSectionRow>
        </>
      )}
    </>
  );
}

// ---------------------------------------------------------------------------------------------
// main panel
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// "Manually activate for game": turn Decky LS on in a game before it starts (no restart needed)
// ---------------------------------------------------------------------------------------------


// Turns Decky LS on or off in a game that does not need to run: the same as the toggle in a running
// game (launch option and the game's settings), with the same checks first.
async function setGameFromList(g: ListedGame, on: boolean): Promise<string | null> {
  const status = await getStatus();
  if (on) {
    if (!status.installed) return "the frame generation layer is missing (open Decky LS and press Repair).";
    const tool = await conflictFor(g.appid, await readLaunchOptions(g.appid, g.shortcut));
    if (tool) return `${tool} is on for this game. Turn it off there first – only one per game.`;
    const check = await gameCheck(g.appid);
    if (check.anti_cheat)
      toaster.toast({ title: "Decky LS", body: `${g.name} uses anti-cheat. Decky LS runs in it at your own risk; an anti-cheat could take it for a cheat, above all online.` });
  }
  const ok = await applyLaunchOptions(g.appid, status.wrapper, on);
  if (!ok) return "could not change the launch options.";
  await setGameEnabled(g.appid, g.name, on, currentApp()?.appid === g.appid);
  return null;
}

// Scaling cannot leave a running game: said when the plugin is turned off or a profile is deleted.
const SCALING_STAYS = "Scaling stays on until you restart the game.";
const scalingRuns = (live: Live | null) => !!live?.scaling?.active;

async function deleteTextFor(appid: string, name: string): Promise<string> {
  const live = await getLiveStatus(appid).catch(() => null);
  const running = !!live && !["no_session", "error"].includes(live.state);
  return (
    `The settings of ${name} are deleted and Decky LS is turned off for it` +
    (running ? " now. The game keeps running. " : ". ") +
    (scalingRuns(live) ? `${SCALING_STAYS} ` : "") +
    "Turned on again, it starts from your default profile."
  );
}

// Deletes one game's profile: its settings and launch option go, the plugin is off for it.
async function deleteProfileOf(appid: string, shortcut: boolean): Promise<string | null> {
  const status = await getStatus();
  const opts = await readLaunchOptions(appid, shortcut);
  if (hasWrapper(opts, status.wrapper) && !(await applyLaunchOptions(appid, status.wrapper, false)))
    return "could not change the launch options.";
  await deleteGame(appid);
  return null;
}

function GamesView({ onBack }: { onBack: () => void }) {
  return (
    <GamesPage
      onBack={onBack}
      plugin="Decky LS"
      installed={() => installedGames()}
      enabledGames={async () => (await listGames()).filter((g) => g.enabled).map((g) => g.appid)}
      setGame={setGameFromList}
      ownProfiles={async () => (await listGames()).filter((g) => g.own).map((g) => g.appid)}
      deleteText={(g) => deleteTextFor(g.appid, g.name)}
      deleteProfile={(g) => deleteProfileOf(g.appid, g.shortcut)}
      note="Turned on here, a game runs with Decky LS from its next start, with your default profile. That copy is then its own profile."
    />
  );
}

const FG_KEYS: (keyof Profile)[] = ["fg", "lsfg_model", "mode", "multiplier", "target", "flow_scale", "performance", "limit", "limit_method"];
const SCALING_KEYS: (keyof Profile)[] = ["scaling", "scale_mode", "scale_factor", "sharpness"];

// The default profile, edited while no game runs: a game without its own profile takes it when it
// starts, and that copy is the game's own from then on.
function DefaultProfile({ status, rates, free }: { status: Status | null; rates: number[]; free: boolean }) {
  const [profile, setProfile] = useState<Profile | null>(null);
  // the two sections save independently: each sends only its own keys on top of the latest profile
  const latest = useRef<Profile | null>(null);
  const seq = useRef(0);
  const show = (p: Profile) => {
    latest.current = p;
    setProfile(p);
  };
  useEffect(() => {
    getDefaultProfile().then(show).catch(() => {});
  }, []);
  const save = (keys: (keyof Profile)[]) => async (p: Profile) => {
    if (!latest.current) return;
    const merged = { ...latest.current } as Record<string, unknown>;
    for (const k of keys) merged[k] = p[k];
    latest.current = merged as unknown as Profile;
    const mine = ++seq.current;
    const saved = await setDefaultProfile(latest.current);
    if (mine === seq.current) show(saved); // else a newer save is on its way: its answer counts
  };
  if (!profile) return null;
  return (
    <>
      <PanelSection title="Default profile">
        <PanelSectionRow>
          <div style={{ fontSize: "12px", color: "#b8bcbf" }}>
            A game without its own profile takes these settings when it starts. From then on they are that game's own profile
            and are changed in the game. Changes here do not touch games that already have a profile.
          </div>
        </PanelSectionRow>
        <FrameGeneration
          forNew
          mangohud={!!status?.mangohud}
          profile={profile}
          refresh={rates[rates.length - 1] ?? status?.refresh ?? 60}
          lsfg40={status?.lsfg40}
          rates={rates}
          free={free}
          onChange={save(FG_KEYS)}
          compare={false}
          running={false}
          onCompare={() => {}}
        />
      </PanelSection>
      <PanelSection title="Default profile: Scaling">
        <Scaling profile={profile} onChange={save(SCALING_KEYS)} />
        <PanelSectionRow>
          <ButtonItem
            layout="below"
            onClick={async () => {
              ++seq.current;
              show(await setDefaultProfile(null));
            }}
          >
            Reset default profile
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
    </>
  );
}

function MainContent({ openGames }: { openGames: () => void }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [app, setApp] = useState<RunningApp | null>(currentApp());
  const [game, setGame] = useState<GameState | null>(null);
  const [launchOk, setLaunchOk] = useState(true);
  const [conflict, setConflict] = useState<string | null>(null);
  // Nothing in the panel is disabled or drawn anew because of its own press: a control that is
  // disabled or replaced loses the focus, and Steam then gives the press to another one ("Remove …
  // from all games"). The toggle shows the wanted state while the change runs; a refused change
  // sets it back, and that change of its state is what Steam's toggle follows.
  const [wanted, setWanted] = useState<boolean | null>(null);
  const busy = useRef(false);
  const [live, setLive] = useState<Live | null>(null);
  const [games, setGames] = useState<GameEntry[]>([]);
  const [cleaning, setCleaning] = useState(false);
  const steamNote = useSteamNote();
  const [auto, setAuto] = useState(true);
  useEffect(() => {
    getSteamAuto().then(setAuto).catch(() => {});
  }, []);
  const enabledIds = games.filter((g) => g.enabled).map((g) => g.appid);
  const gameCount = useGameCount(enabledIds, installedGames);
  // the button stays where it is after its press (see above), until another game runs
  const [hadProfile, setHadProfile] = useState(false);
  useEffect(() => setHadProfile(false), [app?.appid]);
  useEffect(() => {
    if (game?.own) setHadProfile(true);
  }, [game?.own]);
  // the two sections save independently: each sends only its own keys on top of the latest profile
  const gameRef = useRef<GameState | null>(null);
  gameRef.current = game;
  // the newest profile, including saves still on their way (two sections can save at once)
  const sentProfile = useRef<Profile | null>(null);
  const saveSeq = useRef(0);
  const saveKeys = (keys: (keyof Profile)[]) => async (p: Profile) => {
    const cur = gameRef.current;
    if (!app || !cur) return;
    const merged = { ...(sentProfile.current ?? cur.profile) } as Record<string, unknown>;
    for (const k of keys) merged[k] = p[k];
    sentProfile.current = merged as unknown as Profile;
    const seq = ++saveSeq.current;
    try {
      const g = await setGameProfile(app.appid, merged as unknown as Profile);
      if (seq === saveSeq.current) setGame(g); // else a newer save is on its way: its answer counts
    } finally {
      if (seq === saveSeq.current) sentProfile.current = null;
    }
  };

  const refreshStatus = useCallback(async () => setStatus(await getStatus()), []);
  const refreshGames = useCallback(async () => setGames(await listGames()), []);

  useEffect(() => {
    refreshStatus();
    refreshGames();
  }, []);

  // follow the running game
  useEffect(() => {
    const id = setInterval(() => {
      const a = currentApp();
      setApp((prev) => followApp(prev, a));
    }, 1500);
    return () => clearInterval(id);
  }, []);

  // the running game's settings and launch option
  useEffect(() => {
    setGame(null);
    setLive(null);
    setConflict(null);
    if (!app) return;
    let cancelled = false;
    (async () => {
      const g = await getGame(app.appid);
      if (cancelled) return;
      setGame(g);
      if (status) {
        try {
          const opts = await readLaunchOptions(app.appid, app.shortcut);
          if (cancelled) return;
          if (g.enabled) setLaunchOk(hasWrapper(opts, status.wrapper));
          setConflict(await conflictFor(app.appid, opts));
        } catch {
          /* keep the last value */
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [app?.appid, status?.wrapper]);

  // live status every 2 s while the panel is open
  useEffect(() => {
    if (!app) return;
    let stop = false;
    const tick = async () => {
      try {
        const l = await getLiveStatus(app.appid);
        if (!stop) setLive(l);
      } catch {
        /* ignore */
      }
    };
    tick();
    const id = setInterval(tick, 2000);
    return () => {
      stop = true;
      clearInterval(id);
    };
  }, [app?.appid]);

  const toggleGame = async (on: boolean) => {
    if (!app || !status || busy.current) {
      setWanted(null);
      return;
    }
    busy.current = true;
    setWanted(on);
    try {
      // only one per game: checked again here (another plugin may have been turned on meanwhile)
      const tool = on ? await conflictFor(app.appid, await readLaunchOptions(app.appid, app.shortcut)) : null;
      if (tool) {
        setConflict(tool);
        toaster.toast({ title: "Decky LS", body: `${tool} is on for this game. Turn it off there first – only one per game.` });
        return;
      }
      const ok = await applyLaunchOptions(app.appid, status.wrapper, on);
      setGame(await setGameEnabled(app.appid, app.name, on, true));
      if (!on && scalingRuns(live)) toaster.toast({ title: "Decky LS", body: SCALING_STAYS });
      setTimeout(async () => setLive(await getLiveStatus(app.appid)), 800);
      setLaunchOk(on ? ok : true);
      if (on && !ok) toaster.toast({ title: "Decky LS", body: "Could not set the launch option." });
      refreshGames();
    } catch (e) {
      toaster.toast({ title: "Decky LS", body: String(e) });
    } finally {
      busy.current = false;
      setWanted(null); // the game's state from here on (also when the change was refused)
    }
  };

  // the running game's profile
  const deleteThis = async () => {
    if (!app || busy.current || !game?.own) return;
    askDelete("Delete game profile?", await deleteTextFor(app.appid, app.name), async () => {
      if (busy.current) return;
      busy.current = true;
      try {
        const why = await deleteProfileOf(app.appid, app.shortcut);
        if (why) toaster.toast({ title: "Decky LS", body: why });
        setGame(await getGame(app.appid));
        setLaunchOk(true);
        setTimeout(async () => setLive(await getLiveStatus(app.appid)), 800);
        refreshGames();
      } catch (e) {
        toaster.toast({ title: "Decky LS", body: String(e) });
      } finally {
        busy.current = false;
      }
    });
  };

  // every game, also uninstalled ones: settings and launch options go
  const deleteAll = () => {
    if (!status || busy.current || games.length === 0) return;
    askDelete(
      "Delete all game profiles?",
      `The settings of all games are deleted and Decky LS is turned off for them. Your default profile stays.${scalingRuns(live) ? ` ${SCALING_STAYS}` : ""}`,
      async () => {
        if (busy.current) return;
        busy.current = true;
        setCleaning(true);
        for (const g of games) {
          try {
            await applyLaunchOptions(g.appid, status.wrapper, false);
          } catch {
            /* the game may be uninstalled: delete its profile anyway */
          }
          await deleteGame(g.appid).catch(() => {});
        }
        busy.current = false;
        setCleaning(false);
        if (app) setGame(await getGame(app.appid));
        refreshGames();
        toaster.toast({ title: "Decky LS", body: "All game profiles deleted." });
      },
    );
  };

  const doRepair = async () => {
    const r = await repairEngine();
    toaster.toast({ title: "Decky LS", body: r.ok ? "Reinstalled." : `Failed: ${r.error}` });
    await refreshStatus();
  };

  const ready = !!status?.installed;
  const haveDll = !!status?.dll;
  const enabled = !!game?.enabled;
  const prof = game?.profile;
  const fgOn = enabled && !!prof && prof.fg === "lsfg";
  const adaptive = prof?.mode === "adaptive";
  // frames per second on screen: Adaptive its target, Fixed the limit × multiplier, Compare real frames only
  // scaling only (frame generation off) with a limit: the plugin holds the game, Steam's limit goes off
  const scalingOnly = enabled && !!prof && prof.fg === "off" && prof.scaling !== "off" && prof.limit > 0;
  const output = scalingOnly && prof ? prof.limit : fgOn && prof ? (adaptive ? prof.target : prof.limit > 0 ? (game?.compare ? prof.limit : prof.limit * prof.multiplier) : 0) : 0;
  const rates = screenRates(status?.display?.rates ?? [], !!status?.display?.external);
  // the game runs with Decky LS now: what the plugin set in Steam is shown
  const screenLive = !!live && !["no_session", "off", "error"].includes(live.state);

  return (
    <>
      <PanelSection>
        {status && !ready && (
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              label="Frame generation layer missing"
              description={status.error ?? "The plugin could not set up its layer."}
              onClick={doRepair}
            >
              Repair
            </ButtonItem>
          </PanelSectionRow>
        )}
        {status && ready && !haveDll && (
          <PanelSectionRow>
            <div style={{ color: TONE_COLOR.red }}>
              Lossless Scaling not found. LSFG and LS1 need it installed from your Steam library (it does not need
              to run); FSR scaling works without it.
            </div>
          </PanelSectionRow>
        )}
        <PanelSectionRow>
          <ToggleField
            label="Lossless Scaling"
            description={
              app ? (
                <GameLine app={app} live={ready ? live : null} enabled={enabled} launchOk={launchOk} />
              ) : (
                "Start a game to turn Lossless Scaling on for it, or turn it on before the start with Manually activate for game below."
              )
            }
            checked={wanted ?? enabled}
            disabled={!app || !ready || !game}
            onChange={toggleGame}
          />
        </PanelSectionRow>
        {app && live?.anti_cheat && <AntiCheatNotice plugin="Decky LS" />}
        {app && enabled && (fgOn || scalingOnly) && (
          <PanelSectionRow>
            <SteamPart
              output={output}
              rates={rates}
              auto={auto}
              external={!!live?.external}
              note={screenLive ? steamNote.note : ""}
              problem={screenLive ? steamNote.problem : ""}
              vrr={steamNote.vrr}
            />
          </PanelSectionRow>
        )}
        {app && enabled && (fgOn || scalingOnly) && (
          <PanelSectionRow>
            <ToggleField
              label="Set Steam's refresh rate"
              description={
                steamNote.vrr
                  ? "Greyed out because VRR is on: the screen follows the frame rate by itself, so there is no refresh rate to fit. Steam's frame limit still stays off."
                  : "Built-in screen, while the plugin limits the game: sets the refresh rate that fits the frames on screen. Turned off, you set it yourself; Steam's frame limit stays off either way."
              }
              disabled={steamNote.vrr}
              checked={auto}
              onChange={async (on: boolean) => {
                setAuto(await setSteamAuto(on));
                syncSteam().catch(() => {});
              }}
            />
          </PanelSectionRow>
        )}
        {app && enabled && fgOn && !!live?.shader && (
          <PanelSectionRow>
            <div style={{ fontSize: "12px", color: TONE_COLOR.yellow }}>
              Decky Glass also shows a shader in this game ({live.shader}). Both work together, but the shader then runs on every
              generated frame too and costs extra GPU time. If the game stutters, turn one of them off.
            </div>
          </PanelSectionRow>
        )}
        {app && conflict && (
          <PanelSectionRow>
            <div style={{ color: TONE_COLOR.yellow }}>
              {enabled
                ? `${conflict} is also in this game's launch options. Use only one per game.`
                : `${conflict} is on for this game. Turn it off there first – only one per game.`}
            </div>
          </PanelSectionRow>
        )}
      </PanelSection>

      {app && game?.enabled && (
        <PanelSection title="Frame Generation">
          <FrameGeneration
            mangohud={!!status?.mangohud}
            profile={game.profile}
            refresh={rates[rates.length - 1] ?? status?.refresh ?? 60}
            rates={rates}
            free={!!live?.external || steamNote.vrr}
            lsfg40={status?.lsfg40}
            runningModel={live?.lsfg_fallback ? null : live?.lsfg_model}
            onChange={saveKeys(FG_KEYS)}
            compare={game.compare}
            running={!!live && !["no_session", "off", "error"].includes(live.state)}
            onCompare={async (on) => {
              try {
                setGame(await setCompare(app.appid, on));
                setTimeout(async () => setLive(await getLiveStatus(app.appid)), 800);
              } catch (e) {
                toaster.toast({ title: "Decky LS", body: String(e) });
              }
            }}
          />
        </PanelSection>
      )}

      {app && game?.enabled && (
        <PanelSection title="Scaling">
          <Scaling profile={game.profile} onChange={saveKeys(SCALING_KEYS)} />
          {game.profile.fg === "off" && game.profile.scaling === "off" && (
            <PanelSectionRow>
              <div style={{ color: TONE_COLOR.yellow }}>Nothing is active yet: turn on Frame Generation or Scaling.</div>
            </PanelSectionRow>
          )}
        </PanelSection>
      )}

      {app && game && (game.own || hadProfile) && (
        <PanelSection>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              description={game.own && !game.enabled ? "Off. This game's profile is kept." : undefined}
              onClick={deleteThis}
            >
              {game.own ? "Delete game profile" : "Profile deleted"}
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
      )}

      {!app && ready && <DefaultProfile status={status} rates={rates} free={!!status?.display?.external || steamNote.vrr} />}

      <OpenGamesButton
        onOpen={openGames}
        description={`Turn Decky LS on for a game before it starts, or delete its profile.${gameCount ? ` On in ${gameCountText(gameCount)}.` : ""}`}
      />
      <MangoFlatpakSection />

        <PanelSection>
          <PanelSectionRow>
            <ButtonItem
              layout="below"
              description="Deletes every game's settings and launch options. Your default profile stays. Do this before uninstalling the plugin."
              onClick={deleteAll}
            >
              {cleaning ? "Deleting…" : games.length === 0 ? "No game profiles" : "Delete all game profiles"}
            </ButtonItem>
          </PanelSectionRow>
        </PanelSection>
    </>
  );
}

// The plugin's panel: its settings, or the list of "Manually activate for game" in the same panel.
function Content() {
  const [games, setGames] = useState(false);
  return games ? <GamesView onBack={() => setGames(false)} /> : <MainContent openGames={() => setGames(true)} />;
}

export default definePlugin(() => {
  getStatus()
    .then((s) => startSteamSync(s.display?.builtin_rates ?? []))
    .catch(() => startSteamSync([]));
  return {
    name: "Decky LS",
    titleView: <div className={staticClasses.Title}>Decky LS</div>,
    content: <Content />,
    icon: <MdAutoAwesomeMotion />,
    onDismount() {
      stopSteamSync();
    },
  };
});
