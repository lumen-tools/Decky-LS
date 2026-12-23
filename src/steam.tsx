// Steam's frame limit and refresh rate while frames are generated: taken over 1:1 from Decky Mango
// Limiter 1.0.3 (same author, confirmed on the Deck), with the refresh rate fitted to the frames on
// screen instead of the limit. Same file in Decky Smooth Frames and Decky LS.
import { Router, findModuleExport, findVar } from "@decky/ui";
import { callable } from "@decky/api";
import { useEffect, useState } from "react";

export const getSteamAuto = callable<[], boolean>("get_steam_auto");
export const setSteamAuto = callable<[on: boolean], boolean>("set_steam_auto");
const backendLog = callable<[message: string], void>("log");
const log = (message: string) => {
  console.log(`[Decky LS] ${message}`);
  backendLog(message).catch(() => {});
};
const gamescopeState = callable<[], { refresh: number | null; fps_limit: number | null; output: number | null }>("gamescope_state");
const enforceGamescope = callable<[hz: number], string[]>("enforce_gamescope");
// limit: frames per second on screen in the running game (0: no frame generation running or no limit)
const steamTarget = callable<[appid: string], { limit: number; auto: boolean; external: boolean }>("steam_target");
function currentApp(): { appid: string; name: string } | null {
  const app = Router.MainRunningApp;
  if (!app || !app.appid) return null;
  return { appid: String(app.appid), name: app.display_name || `App ${app.appid}` };
}

// ---------------------------------------------------------------------------------------------
// which frame rates fit which refresh rates
// ---------------------------------------------------------------------------------------------

export function fits(fps: number, hz: number): boolean {
  if (fps <= 0 || hz <= 0 || fps > hz * 1.005) return false;
  const n = hz / fps;
  const r = Math.round(n);
  return r >= 1 && r <= 12 && Math.abs(n - r) / r < 0.005;
}

// The refresh rate for these frames on screen without VRR (0: none fits). The one equal to them when
// the screen has it (owner's decision, 15.12.: e.g. 60 Hz for 60 FPS, not 120): MangoHud's limiter
// keeps its own clock, and only at the same rate can the real frames be locked onto the screen's
// refreshes (at twice the rate they drift against them now and then: an uneven graph). Else the
// highest rate the frames fit (each frame waits least for the next refresh).
export function fittingRefresh(fps: number, rates: number[]): number {
  const same = rates.find((hz) => Math.abs(hz - fps) < 0.5);
  if (same) return same;
  return rates.filter((hz) => fits(fps, hz)).reduce((a, b) => Math.max(a, b), 0);
}

// ---------------------------------------------------------------------------------------------
// Steam's Performance settings (… → Performance): frame limit and refresh rate
// ---------------------------------------------------------------------------------------------
// While the plugin generates frames in the running game, it turns Steam's own frame limit off
// ("Disable Frame Limit": Steam's limit counts generated frames too) and sets the refresh rate the
// frames on screen fit (real frames x multiplier, the target with Adaptive, real frames only in Compare), in the profile Steam uses right now.
// Only on the Deck's own screen. SteamClient.System.Perf is not documented by Valve: the messages
// are built and read with Steam's own protobuf classes (CMsgSystemPerfUpdateSettings,
// CMsgSystemPerfSettings, CMsgSystemPerfSettingsPerApp, CMsgSystemPerfState), found in its code by
// their field accessors. Without them the plugin changes nothing in Steam. Every step is logged
// to the plugin's log, so a failure on a Deck can be found.

// Steam's internals. Since Steam's client update of 16.12.2026 its UI is built with Vite: many of its
// classes and stores (the performance settings messages, the client settings store) are no longer
// module exports but variables inside a module, which findModuleExport does not see. Decky Loader 4
// (@decky/ui 5) finds those with findVar; an older loader has no findVar and only needs the exports.
function findSteam(filter: (e: any) => any): any {
  try {
    const e = findModuleExport(filter);
    if (e) return e;
  } catch {
    /* next */
  }
  try {
    if (typeof findVar === "function") return findVar(filter) ?? undefined;
  } catch {
    /* not there */
  }
  return undefined;
}

type MessageClass = (new () => any) & { deserializeBinary?: (data: Uint8Array) => any };

const hasMethods = (e: any, names: string[]) => {
  try {
    return typeof e === "function" && !!e.prototype && names.every((n) => typeof e.prototype[n] === "function");
  } catch {
    return false;
  }
};

let classesAt = 0;
let classesLine = "";
let classes: { update?: MessageClass; settings?: MessageClass; perApp?: MessageClass; state?: MessageClass } | null = null;

function steamClasses() {
  if (classes && (Object.values(classes).every(Boolean) || Date.now() - classesAt < 10000)) return classes;
  classesAt = Date.now();
  const find = (names: string[]): MessageClass | undefined => {
    try {
      return findSteam((e: any) => hasMethods(e, names)) ?? undefined;
    } catch {
      return undefined;
    }
  };
  classes = {
    update: find(["set_reset_to_default", "set_settings_delta", "set_gameid"]),
    settings: find(["set_per_app", "per_app", "set_global"]),
    perApp: find(["set_fps_limit", "set_is_fps_limit_enabled", "set_display_refresh_manual_hz"]),
    state: find(["active_profile_game_id", "current_game_id", "limits", "settings"]),
  };
  const line = `Steam message classes: ${Object.entries(classes).map(([k, v]) => `${k}=${v ? "found" : "missing"}`).join(", ")}`;
  if (line !== classesLine) log((classesLine = line));
  return classes;
}

// toObject() of Steam's classes uses snake_case; camelCase is accepted too.
const pick = (o: any, snake: string) => o?.[snake] ?? o?.[snake.replace(/_([a-z])/g, (_, c) => c.toUpperCase())];

interface PerfState {
  currentGameId: string;
  profileGameId: string; // the profile Steam uses now ("0" or "": the global one)
  fpsLimitEnabled: boolean;
  hz: number; // the refresh rate Steam sets for the built-in screen (0: not reported)
  fpsLimit: number; // Steam's frame limit value (kept even while its limit is off)
  hzMin: number;
  hzMax: number;
  vrr: boolean; // VRR is on in Steam (only with a display that supports it)
}

function readState(buffer: ArrayBuffer | Uint8Array): PerfState | null {
  const State = steamClasses().state;
  if (!State?.deserializeBinary) return null;
  const obj = State.deserializeBinary(buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer)).toObject(false);
  const perApp = pick(pick(obj, "settings"), "per_app") ?? {};
  const limits = pick(obj, "limits") ?? {};
  return {
    currentGameId: String(pick(obj, "current_game_id") ?? ""),
    profileGameId: String(pick(obj, "active_profile_game_id") ?? ""),
    fpsLimitEnabled: !!pick(perApp, "is_fps_limit_enabled"),
    hz: Number(pick(perApp, "display_refresh_manual_hz") ?? 0),
    fpsLimit: Number(pick(perApp, "fps_limit") ?? 0),
    hzMin: Number(pick(limits, "display_refresh_manual_hz_min") ?? 0),
    hzMax: Number(pick(limits, "display_refresh_manual_hz_max") ?? 0),
    vrr: !!pick(perApp, "is_vrr_enabled") && pick(limits, "is_vrr_supported") !== false,
  };
}

// Steam's own store of these settings (made by Steam's Performance menu) also holds the state:
// used until Steam reports a change, since it only reports its settings when they change.
function perfStore(): any {
  const w = window as any;
  if (w.SystemPerfStore) return w.SystemPerfStore;
  try {
    return findSteam((e: any) => e?.prototype?.SetSplitScalingScaler && e?.Get)?.Get();
  } catch {
    return null;
  }
}

function stateFromStore(): PerfState | null {
  try {
    let o = perfStore()?.msgState;
    if (!o) return null;
    if (typeof o.toObject === "function") o = o.toObject(false);
    const perApp = pick(pick(o, "settings"), "per_app") ?? {};
    const limits = pick(o, "limits") ?? {};
    return {
      currentGameId: String(pick(o, "current_game_id") ?? ""),
      profileGameId: String(pick(o, "active_profile_game_id") ?? ""),
      fpsLimitEnabled: !!pick(perApp, "is_fps_limit_enabled"),
      hz: Number(pick(perApp, "display_refresh_manual_hz") ?? 0),
      fpsLimit: Number(pick(perApp, "fps_limit") ?? 0),
      hzMin: Number(pick(limits, "display_refresh_manual_hz_min") ?? 0),
      hzMax: Number(pick(limits, "display_refresh_manual_hz_max") ?? 0),
      vrr: !!pick(perApp, "is_vrr_enabled") && pick(limits, "is_vrr_supported") !== false,
    };
  } catch {
    return null;
  }
}

// Names of the methods an object offers (for the log: Steam renames things between versions).
function methodNames(o: any, re: RegExp): string {
  const out = new Set<string>();
  for (let p = o; p && p !== Object.prototype; p = Object.getPrototypeOf(p))
    for (const n of Object.getOwnPropertyNames(p)) {
      try {
        if (re.test(n) && typeof o[n] === "function") out.add(n);
      } catch {
        /* getter that throws */
      }
    }
  return [...out].sort().join(",") || "none";
}

let loggedSteamApi = false;
let lastTarget = "";
let lastSent = 0;
let pendingLimit = 0;
let waitLogged = "";

// Steam's game id of a running app: the app id for Steam games, a 64-bit id for non-Steam shortcuts.
function isRunningGame(gameId: string, appid: string): boolean {
  if (!gameId || gameId === "0") return false;
  if (gameId === appid) return true;
  try {
    return BigInt(gameId) === ((BigInt(appid) << 32n) | 0x02000000n);
  } catch {
    return false;
  }
}
let pendingSince = 0;
let zeroApp = ""; // the game the plugin reports no limit for, since zeroSince
let zeroSince = 0;

// Fills per_app of an update: Steam's frame limit off and the refresh rate. False if a setter is missing.
function fillPerApp(perApp: any, hz: number): boolean {
  if (typeof perApp?.set_is_fps_limit_enabled !== "function") return false;
  perApp.set_is_fps_limit_enabled(false);
  if (hz > 0) {
    if (typeof perApp.set_display_refresh_manual_hz !== "function") return false;
    perApp.set_display_refresh_manual_hz(hz);
  }
  return true;
}

// CMsgSystemPerfUpdateSettings { gameid, settings_delta { per_app { is_fps_limit_enabled = false,
// display_refresh_manual_hz = hz } } }, as base64 like Steam's own menu sends it. null: not possible.
// First through Steam's own store (as its Performance menu does), else with its message classes.
function buildUpdate(gameId: string, hz: number): string | null {
  const store = perfStore();
  if (!loggedSteamApi) {
    loggedSteamApi = true;
    log(`Perf store: ${store ? methodNames(store, /^[A-Z]/) : "missing"}`);
  }
  if (typeof store?.CreateSettingsUpdateRequest === "function") {
    const req = store.CreateSettingsUpdateRequest(gameId);
    const delta = typeof req?.settings_delta === "function" ? req.settings_delta(true) : null;
    const perApp = typeof delta?.per_app === "function" ? delta.per_app(true) : null;
    log(`Store request: ${methodNames(req, /^set_/)} | per_app: ${perApp ? methodNames(perApp, /^set_/) : "missing"}`);
    if (perApp && fillPerApp(perApp, hz) && typeof req.serializeBase64String === "function")
      return req.serializeBase64String();
  }
  const { settings: Settings } = steamClasses();
  const Update = findSteam((e: any) => hasMethods(e, ["set_gameid", "settings_delta"]));
  if (!Update || !Settings) {
    log(`No way to build the message (update class ${Update ? "found" : "missing"})`);
    return null;
  }
  const msg = new Update();
  msg.set_gameid(gameId);
  const delta = msg.settings_delta(true) ?? (() => {
    const st = new Settings();
    msg.set_settings_delta(st);
    return st;
  })();
  const perApp = delta.per_app(true);
  log(`Class request: ${methodNames(msg, /^set_/)} | per_app: ${methodNames(perApp, /^set_/)}`);
  if (!fillPerApp(perApp, hz)) return null;
  if (typeof msg.serializeBase64String === "function") return msg.serializeBase64String();
  const bin: Uint8Array = msg.serializeBinary();
  return btoa(String.fromCharCode(...bin));
}

// The rates gamescope really sets when asked for them. Steam's refresh rate and gamescopectl
// debug_set_fps_limit both hand gamescope an "app refresh cycle", and gamescope then takes the
// highest rate of the panel that is a multiple of it (_update_app_target_refresh_cycle in
// steamcompmgr.cpp). Asked for 60 Hz, a screen that also has 120 Hz runs at 120 (seen on the
// Legion Go S: 60 asked, gamescope reported 120). So a rate with a multiple in the list can't be set.
function settableRates(rates: number[]): number[] {
  return rates.filter((r) => !rates.some((x) => x > r && x % r === 0));
}

// The built-in screen's refresh rates: the ones gamescope can really switch it to (the backend reads
// gamescope's list for the panel), within the range Steam reports, without the ones gamescope
// turns into a multiple (settableRates). Steam's report is only a range, the screen may have gaps:
// the Legion Go S has 52-70 and 102-120 Hz. A rate in a gap (80 Hz) left the screen at its lowest one
// (52 Hz).
function builtinRates(s: { hzMin: number; hzMax: number } | null | undefined, listed: number[]): number[] {
  const lo = s?.hzMin || 0;
  const hi = s?.hzMax || 0;
  const steam = lo > 0 && hi >= lo ? Array.from({ length: hi - lo + 1 }, (_, i) => lo + i) : [];
  if (listed.length === 0) return settableRates(steam);
  if (steam.length === 0) return settableRates(listed);
  const inside = listed.filter((r) => r >= lo && r <= hi);
  return settableRates(inside.length > 0 ? inside : listed);
}

let perfState: PerfState | null = null;
const perfListeners = new Set<() => void>();
let perfReg: { unregister?: () => void } | null = null;
let steamTimer: number | null = null;
let lastApplied = ""; // what was last sent to Steam (game, profile, limit, refresh rate)
let steamNote = ""; // what Steam holds after the plugin's change, for the panel
let steamProblem = ""; // why the plugin could not set it
let fallbackRates: number[] = [];

function perfApi(): any {
  return (window as any).SteamClient?.System?.Perf;
}

function notifyPerf() {
  perfListeners.forEach((f) => f());
}

// The plugin changes Steam's performance settings only in the running game's own profile, never
// in Steam's global one (owner's decision, 1.1.3). Steam's setters write to the profile Steam reports
// as active, and right after a game starts that is still the global one: the game's own profile
// takes a few seconds to load. Before, the plugin wrote then and changed the global profile, and
// putting the global one back afterwards went wrong (values read too late, the wrong profile).
// Now the plugin turns on the game's own profile ("Use per-game profile", as Steam's menu does) and
// writes nothing until Steam reports that profile as active. Steam switches its quick menu settings
// with the profile as well, so when the game ends Steam is back on its global profile, untouched.
let session: { appid: string } | null = null;

// Games whose own profile the plugin changed (kept in Steam's browser storage): when such a game
// runs without the plugin, Steam's frame limit is turned back on in that profile.
const TOUCHED_KEY = "ls-deck-steam-touched";

function touchedGames(): string[] {
  try {
    const v = JSON.parse(window.localStorage.getItem(TOUCHED_KEY) || "[]");
    return Array.isArray(v) ? v.map(String) : [];
  } catch {
    return [];
  }
}

function setTouched(appid: string, on: boolean) {
  const games = new Set(touchedGames());
  if (on === games.has(appid)) return;
  if (on) games.add(appid);
  else games.delete(appid);
  try {
    window.localStorage.setItem(TOUCHED_KEY, JSON.stringify([...games]));
  } catch {
    /* without storage Steam's limit is not turned back on by itself */
  }
}

// Steam's global profile (no game, or a game without its own profile; without a game Steam reports
// itself, game 769) or the running game's own profile.
const isGlobalProfile = (profile: string) => !profile || profile === "0" || profile === "769";
const isOwnProfile = (s: PerfState | null) => !!s && !isGlobalProfile(s.profileGameId) && s.profileGameId === s.currentGameId;

let profileAskedFor = "";
let profileAskedAt = 0;

// Turns on the running game's own profile, like the switch in Steam's menu. At most every 5 s.
function askOwnProfile(appid: string) {
  if (profileAskedFor === appid && Date.now() - profileAskedAt < 5000) return;
  const first = profileAskedFor !== appid;
  profileAskedFor = appid;
  profileAskedAt = Date.now();
  const store = perfStore();
  try {
    if (store) feedStore(store);
    if (typeof store?.SetGameSpecificProfileEnabled === "function" && isRunningGame(storeGame(store).game, appid)) {
      store.SetGameSpecificProfileEnabled(true);
      log(`Game ${appid}: ${first ? "turning on" : "still waiting for"} its own Steam profile (Steam uses profile ${perfState?.profileGameId || "global"})`);
      return;
    }
    // without the store's setter: the same message, with the running game's id
    const req = store?.CreateSettingsUpdateRequest?.(perfState?.currentGameId);
    const perApp = req?.settings_delta?.(true)?.per_app?.(true);
    if (perApp && typeof perApp.set_is_game_perf_profile_enabled === "function") {
      perApp.set_is_game_perf_profile_enabled(true);
      perfApi()?.UpdateSettings?.(req.serializeBase64String());
      log(`Game ${appid}: own Steam profile turned on by message`);
    } else if (first) {
      log(`Game ${appid}: Steam's switch for an own profile was not found; Steam is left as it is`);
    }
  } catch (e) {
    log(`Turning on the game's own profile failed: ${e}`);
  }
}

// The plugin no longer sets Steam for the game. Steam's global profile was never changed: nothing
// to put back there.
function restoreSteam() {
  session = null;
}

// A game whose own profile the plugin changed runs without the plugin: Steam's own frame
// limit is turned back on in that profile, at the screen's highest rate ("Disable Frame Limit" off,
// highest refresh rate), as Steam has it by default. Only in the game's own profile.
function steamDefaultsInGame(appid: string, external: boolean) {
  if (!touchedGames().includes(appid) || external) return;
  if (!perfState || !isRunningGame(perfState.currentGameId, appid)) perfState = stateFromStore() ?? perfState;
  const s = perfState;
  if (!s || !isRunningGame(s.currentGameId, appid) || !isOwnProfile(s)) return;
  const all = builtinRates(s, fallbackRates);
  const max = all.length > 0 ? all[all.length - 1] : s.hzMax;
  if (max <= 0) return;
  const store = perfStore();
  if (!store || typeof store.SetFPSLimitEnabled !== "function") return;
  feedStore(store);
  const st = storeGame(store);
  if (!isRunningGame(st.game, appid) || st.profile !== s.profileGameId) return;
  const done: string[] = [];
  const c = clientSettings();
  if (c) {
    const fit = (name: string, value: boolean | number) => {
      if (c[name] !== undefined && c[name] !== value && writeClientSetting(name, value)) done.push(`${name} ${c[name]} -> ${value}`);
    };
    fit("gamescope_disable_framelimit", false);
    fit("gamescope_app_target_framerate", max);
    fit("gamescope_display_refresh_rate", max); // also with VRR: the highest
  }
  try {
    if (typeof store.SetFPSLimit === "function" && s.fpsLimit !== max) {
      store.SetFPSLimit(false, max);
      done.push(`frame limit ${s.fpsLimit} -> ${max}`);
    }
    if (typeof store.SetDisplayRefreshRateManualHz === "function" && s.hz > 0 && s.hz !== max) {
      store.SetDisplayRefreshRateManualHz(false, max);
      done.push(`refresh rate ${s.hz} -> ${max} Hz`);
    }
    if (!s.fpsLimitEnabled) {
      store.SetFPSLimitEnabled(true);
      done.push("Steam's frame limit on");
    }
  } catch (e) {
    log(`Steam's defaults in the game's profile failed: ${e}`);
    return;
  }
  enforceGamescope(max).catch(() => {});
  setTouched(appid, false);
  log(`Game ${appid} runs without the plugin: Steam's defaults in its own profile (${max} Hz): ${done.join(", ") || "already set"}`);
}

function clearSteam(appid = "", external = false) {
  restoreSteam();
  if (appid) steamDefaultsInGame(appid, external);
  lastApplied = "";
  if (steamNote || steamProblem) {
    steamNote = "";
    steamProblem = "";
    notifyPerf();
  }
}

// Whether Steam holds what the plugin set, for the note in the panel. Steam's quick menu settings count
// first (what its Performance menu shows). A refresh rate Steam does not report (0) is no mismatch: seen on
// a Legion Go S after turning VRR off in a running game, where Steam had taken everything (limit off,
// 120 Hz in its menu) and the panel still said "Steam did not take it".
let lastHolds = "";
function readSteam(hz: number) {
  const s = perfState;
  const c = clientSettings();
  const menuHz = Number(c?.gamescope_display_refresh_rate ?? 0);
  const limitOn = c?.gamescope_disable_framelimit === false || !!s?.fpsLimitEnabled;
  const reported = [menuHz, s?.hz ?? 0].filter((v) => v > 0);
  const hzWrong = hz > 0 && reported.length > 0 && !reported.includes(hz);
  const was = steamNote + steamProblem;
  if (limitOn || hzWrong) {
    steamNote = "";
    steamProblem = `Steam did not take it (frame limit ${limitOn ? "on" : "off"}${reported.length > 0 ? `, ${reported[0]} Hz` : ""}).`;
  } else {
    const shown = hz || reported[0] || 0;
    steamNote = `Steam: frame limit off${shown > 0 ? `, ${shown} Hz` : ""}`;
    steamProblem = "";
  }
  const line = `${limitOn || hzWrong ? "Steam kept" : "Steam holds"}: limit ${limitOn ? "on" : "off"}, menu ${menuHz || "?"} Hz, state ${s?.hz || "?"} Hz, wanted ${hz || "-"} Hz (profile ${s?.profileGameId ?? "?"}, VRR ${s?.vrr ? "on" : "off"})`;
  if (line !== lastHolds) log((lastHolds = line));
  if (steamNote + steamProblem !== was) notifyPerf();
}

// After a change (Steam's state arrives through RegisterForStateChanges).
function checkSteam(hz: number) {
  window.setTimeout(() => {
    gamescopeState()
      .then((g) => log(`gamescope: asked ${g.refresh ?? "not set"} Hz, screen runs at ${g.output ?? "?"} Hz, frame limit ${g.fps_limit ?? "not set"}`))
      .catch(() => {});
    if (session) readSteam(hz);
  }, 1500);
}

// Called every 2 s and after each change: makes Steam's settings fit the running game's limit.
export async function syncSteam() {
  const app = currentApp();
  const api = perfApi();
  if (!app || !api?.UpdateSettings) return clearSteam();
  let t: { limit: number; auto: boolean; external: boolean };
  try {
    t = await steamTarget(app.appid);
  } catch {
    return;
  }
  const tk = `${app.appid}|${t.limit}|${t.auto}|${t.external}`;
  if (tk !== lastTarget) {
    lastTarget = tk;
    log(`Game ${app.appid}: ${t.limit} FPS on screen (0: no frame generation running or no limit), auto ${t.auto}, external ${t.external}`);
  }
  if (!perfState) perfState = stateFromStore();
  // Right after a game start the plugin does not see the game yet (0 for a few seconds): Steam's
  // defaults (its frame limit on) only once it stays without the plugin's limit for 10 s.
  if (t.limit > 0) zeroApp = "";
  else if (zeroApp !== app.appid) {
    zeroApp = app.appid;
    zeroSince = Date.now();
  }
  // The switch "Set Steam's refresh rate" (t.auto) is only about the refresh rate: Steam's frame limit
  // is kept off while the plugin limits, also with the switch off. Before, switching it off even turned
  // Steam's limit back on.
  if ((t.external && !perfState?.vrr) || t.limit <= 0)
    return clearSteam(t.limit > 0 || Date.now() - zeroSince >= 10000 ? app.appid : "", t.external);
  // while the slider moves, wait until the frame rate stays the same for 1.5 s
  if (t.limit !== pendingLimit) {
    pendingLimit = t.limit;
    pendingSince = Date.now();
  }
  if (Date.now() - pendingSince < 1500) {
    window.setTimeout(() => syncSteam().catch(() => {}), 1600);
    return;
  }
  if (!perfState) perfState = stateFromStore();
  const rates = builtinRates(perfState, fallbackRates);
  // Without VRR: the highest refresh rate the frames on screen fit (even pacing). With VRR the screen
  // follows the frame rate up to its refresh rate, so it stays at the highest one (built-in screen).
  // Left alone, Steam kept its last value there, also its lowest (seen on a Legion Go S: 48 Hz with
  // VRR on); Steam also hands gamescope its frame limit value as the refresh cycle while its limit
  // is off. An external display's refresh rate is never changed.
  // Frames that fit no refresh rate (e.g. more than the screen shows): the highest one too. Before,
  // the plugin then set nothing and Steam kept its last value, also its lowest (Legion Go S, 48 Hz).
  const maxHz = rates.length > 0 ? rates[rates.length - 1] : 0;
  // With the switch off and no VRR the refresh rate is the user's (0: left alone). With VRR the switch
  // has no say (it is greyed out): there is nothing to fit.
  const hz = t.external ? 0 : perfState?.vrr ? maxHz : t.auto ? fittingRefresh(t.limit, rates) || maxHz : 0;
  // A game started (or another one)
  if (session && session.appid !== app.appid) restoreSteam();
  session ??= { appid: app.appid };
  // Steam's state must be the running game's (right after a start it can still be Steam's own,
  // game 769). Steam reports it within seconds.
  if (!perfState || !isRunningGame(perfState.currentGameId, app.appid)) {
    const fresh = stateFromStore(); // Steam's own copy, in case its last report was missed
    if (fresh) perfState = fresh;
  }
  if (!perfState || !isRunningGame(perfState.currentGameId, app.appid)) {
    if (waitLogged !== app.appid) {
      waitLogged = app.appid;
      log(`Waiting for Steam's state of game ${app.appid} (it reports game ${perfState?.currentGameId || "none"})`);
    }
    return;
  }
  // Only the game's own profile is changed, never Steam's global one: until Steam reports the game's
  // own profile as active (it loads a few seconds after the start), the plugin turns it on and
  // writes nothing.
  if (!isOwnProfile(perfState)) {
    askOwnProfile(app.appid);
    lastApplied = "";
    return;
  }
  setTouched(app.appid, true);
  // Steam's quick menu settings (Steam switches them with the profile) and gamescope (what really
  // reaches the screen): checked on every round, set only where they differ
  {
    const changed = fitClientSettings(hz);
    if (changed.length) log(`Steam's quick menu settings (profile of game ${app.appid}): ${changed.join(", ")}`);
    enforceGamescope(hz).catch(() => {});
  }
  const profile = perfState.profileGameId;
  const key = `${app.appid}|${profile}|${t.limit}|${hz}`;
  // Sent once per game, profile, limit and refresh rate, and again whenever Steam's frame limit is
  // turned on or the refresh rate changed in Steam (at most every 5 s, in case Steam refuses).
  const drift =
    !!perfState &&
    (perfState.fpsLimitEnabled || (hz > 0 && perfState.hz > 0 && perfState.hz !== hz) || (hz > 0 && perfState.fpsLimit > 0 && perfState.fpsLimit !== hz));
  const back = key === lastApplied && drift && Date.now() - lastSent > 5000;
  if (key === lastApplied && !back) {
    // checked again on every round, so a note never stays after Steam's settings changed (e.g. VRR off)
    if (Date.now() - lastSent > 2000) readSteam(hz);
    return;
  }
  const sendHz = hz;
  if (back) log(`Steam changed (frame limit ${perfState!.fpsLimitEnabled ? "on" : "off"}, ${perfState!.hz} Hz): setting it again`);
  lastApplied = key;
  lastSent = Date.now();
  log(`State: ${perfState ? JSON.stringify(perfState) : "none yet"} -> profile ${profile}, ${t.limit} FPS, ${hz} Hz`);
  // Like Steam's own Performance menu: through its store's setters. They pick the profile Steam
  // uses (here always the game's own one) and make Steam apply the change (the screen switches modes), which a
  // settings message alone did not (Steam reported it, but the screen and the menu stayed). The
  // store must know the running game first: it is fed Steam's latest report.
  const store = perfStore();
  if (typeof store?.SetFPSLimitEnabled === "function" && typeof store?.SetDisplayRefreshRateManualHz === "function") {
    feedStore(store);
    const st = storeGame(store);
    log(`Store knows game ${st.game} profile ${st.profile}`);
    // the store's setters write to the profile the store knows as active: it must be the game's own
    if (isRunningGame(st.game, app.appid) && st.profile === profile) {
      try {
        // exactly as Steam's menu: one change per message; the refresh rate setter takes
        // (external display?, Hz), and the plugin only sets the Deck's own screen
        if (perfState.fpsLimitEnabled) store.SetFPSLimitEnabled(false);
        if (sendHz > 0 && perfState.hz !== sendHz) store.SetDisplayRefreshRateManualHz(false, sendHz);
        // Steam hands gamescope its frame limit value as the game's refresh cycle even while its
        // limit is off (seen on the Deck: 40 stayed, the screen and Steam's quick menu showed 40 Hz).
        // At the refresh rate it never limits below the frames on screen, and the menu shows the right rate.
        if (sendHz > 0 && perfState.fpsLimit !== sendHz && typeof store.SetFPSLimit === "function")
          store.SetFPSLimit(false, sendHz);
        log(`Store (frame limit value ${perfState.fpsLimit} -> ${sendHz || "unchanged"}): ${perfState.fpsLimitEnabled ? "SetFPSLimitEnabled(false) " : ""}${sendHz > 0 && perfState.hz !== sendHz ? `SetDisplayRefreshRateManualHz(false, ${sendHz})` : "nothing to change"}`);
        checkSteam(sendHz);
        return;
      } catch (e) {
        log(`Store setters failed: ${e}; sending a settings message instead`);
      }
    } else {
      lastApplied = ""; // try again when the store knows the game
      return;
    }
  }
  let msg: string | null = null;
  try {
    msg = buildUpdate(profile, sendHz);
  } catch (e) {
    log(`Building Steam's message failed: ${e}`);
  }
  if (!msg) {
    log("Nothing sent: the message could not be built");
    steamNote = "";
    steamProblem = "This Steam version does not let the plugin set it: set it by hand.";
    notifyPerf();
    return;
  }
  log(`UpdateSettings profile ${profile} (game ${app.appid}): limit off, ${hz} Hz -> ${msg}`);
  try {
    await api.UpdateSettings(msg);
  } catch (e) {
    log(`UpdateSettings failed: ${e}`);
    steamProblem = "Steam refused the change: set it by hand.";
    notifyPerf();
    return;
  }
  checkSteam(sendHz);
}

let lastStateRaw: ArrayBuffer | null = null;
let lastStateLine = "";

// Steam's quick menu (… → Performance) on current SteamOS works from Steam client settings, not
// from the performance settings above: "Disable Frame Limit" is gamescope_disable_framelimit and,
// with it on, "Refresh Rate" is gamescope_display_refresh_rate (Steam passes both on to gamescope).
// Source: Steam's settings store (CMsgClientSettings, written through SteamClient.Settings.SetSetting).
let settingsStoreCache: any = null;
const settingsClassCache = new Map<string, any>();

function clientSettings(): any {
  try {
    settingsStoreCache ??= findSteam((e: any) => e?.clientSettings !== undefined && typeof e?.IsDeferred === "function");
    return settingsStoreCache?.clientSettings ?? null;
  } catch {
    return null;
  }
}

function writeClientSetting(name: string, value: boolean | number): boolean {
  try {
    if (!settingsClassCache.get(name))
      settingsClassCache.set(
        name,
        findSteam((e: any) => typeof e?.fromObject === "function" && typeof e?.prototype?.[`set_${name}`] === "function"),
      );
    const Cls = settingsClassCache.get(name);
    if (!Cls) {
      log(`Steam's settings message has no ${name}`);
      return false;
    }
    const msg = Cls.fromObject({ [name]: value });
    const b64 =
      typeof msg.serializeBase64String === "function"
        ? msg.serializeBase64String()
        : btoa(String.fromCharCode(...(msg.serializeBinary() as Uint8Array)));
    (window as any).SteamClient?.Settings?.SetSetting?.(b64);
    return true;
  } catch (e) {
    log(`Setting ${name} failed: ${e}`);
    return false;
  }
}

// Makes Steam's quick menu settings fit: its frame limit off and the refresh rate (0: leave it).
// Returns what was changed.
function fitClientSettings(hz: number): string[] {
  const c = clientSettings();
  if (!c) return [];
  const done: string[] = [];
  const write = (name: string, value: boolean | number): boolean => {
    return writeClientSetting(name, value);
  };
  if (c.gamescope_disable_framelimit !== true && write("gamescope_disable_framelimit", true))
    done.push("Disable Frame Limit on");
  if (hz > 0 && c.gamescope_display_refresh_rate !== hz && write("gamescope_display_refresh_rate", hz))
    done.push(`Refresh Rate ${c.gamescope_display_refresh_rate} -> ${hz}`);
  // Steam also hands this one to gamescope; a low value left there pulled the screen down
  if (hz > 0 && c.gamescope_app_target_framerate !== undefined && c.gamescope_app_target_framerate !== hz &&
      write("gamescope_app_target_framerate", hz))
    done.push(`Frame rate target ${c.gamescope_app_target_framerate} -> ${hz}`);
  return done;
}


// The game and profile Steam's store knows (its menu works from them).
function storeGame(store: any): { game: string; profile: string } {
  try {
    let o = store?.msgState;
    if (o && typeof o.toObject === "function") o = o.toObject(false);
    return { game: String(pick(o, "current_game_id") ?? ""), profile: String(pick(o, "active_profile_game_id") ?? "") };
  } catch {
    return { game: "", profile: "" };
  }
}

// Steam creates its store lazily, and it may have missed Steam's reports: hand it the latest one
// through its own handler, so its setters work on the running game's profile.
function feedStore(store: any) {
  if (!lastStateRaw || typeof store?.OnStateChanged !== "function" || !perfState) return;
  if (storeGame(store).game === perfState.currentGameId) return;
  try {
    store.OnStateChanged(lastStateRaw);
    log(`Store updated with Steam's report (game ${perfState.currentGameId})`);
  } catch (e) {
    log(`Updating the store failed: ${e}`);
  }
}

export function startSteamSync(rates: number[]) {
  try {
    window.localStorage.removeItem("ls-deck-steam-session"); // up to now: values to put back
  } catch {
    /* nothing */
  }
  fallbackRates = rates;
  perfStore(); // let Steam create its store now, so it follows Steam's reports from the start
  const api = perfApi();
  try {
    perfReg =
      api?.RegisterForStateChanges?.((data: ArrayBuffer) => {
        try {
          // Steam's quick menu shows the refresh rate from its store, and Steam may hand its reports
          // to only one listener: the plugin's registration can take them away from the store
          // (seen on the Deck: the menu stayed at 40 Hz while Steam reported 45, 60, 57 Hz).
          // So every report is passed on to the store.
          try {
            perfStore()?.OnStateChanged?.(data);
          } catch {
            /* the store reads the next one */
          }
          const s = readState(data);
          if (s) {
            lastStateRaw = data;
            const line = `game ${s.currentGameId} profile ${s.profileGameId} limit ${s.fpsLimitEnabled ? "on" : "off"} (value ${s.fpsLimit}) ${s.hz} Hz`;
            if (line !== lastStateLine) {
              lastStateLine = line;
              log(`Steam reports: ${line}`);
            }
            perfState = s;
            notifyPerf();
            syncSteam().catch(() => {});
          }
        } catch (e) {
          log(`Reading Steam's state failed: ${e}`);
        }
      }) ?? null;
  } catch {
    perfReg = null;
  }
  steamTimer = window.setInterval(() => syncSteam().catch(() => {}), 2000);
}

export function stopSteamSync() {
  restoreSteam();
  perfReg?.unregister?.();
  perfReg = null;
  // give Steam's store its own registration back
  try {
    const store = perfStore();
    if (store?.OnStateChanged) perfApi()?.RegisterForStateChanges?.(store.OnStateChanged);
  } catch {
    /* Steam's menu re-reads its state on the next change */
  }
  if (steamTimer) window.clearInterval(steamTimer);
  steamTimer = null;
}

// The refresh rates of the built-in screen as Steam reports them (any SteamOS device, e.g. a
// 120 Hz handheld), else `fallback`: the backend's, read from the display itself. On an external
// display (dock, TV, Steam Machine) always the backend's: the refresh rate it runs at now.
export function screenRates(fallback: number[], external = false): number[] {
  if (external && fallback.length > 0) return fallback;
  return builtinRates(perfState ?? stateFromStore(), fallback);
}

export function useSteamNote(): { note: string; problem: string; vrr: boolean } {
  const [, set] = useState(0);
  useEffect(() => {
    const f = () => set((n) => n + 1);
    perfListeners.add(f);
    return () => {
      perfListeners.delete(f);
    };
  }, []);
  return { note: steamNote, problem: steamProblem, vrr: !!(perfState ?? stateFromStore())?.vrr };
}

const TONE = { green: "#5ba32b", yellow: "#d6a01d", red: "#d9453a", grey: "#8b929a" };

function Note({ children, color }: { children: React.ReactNode; color?: string }) {
  return <div style={{ fontSize: "12px", lineHeight: "16px", color: color ?? "#b8bcbf", padding: "2px 0" }}>{children}</div>;
}

// A box the user must not miss.
function Warning({ tone, title, children }: { tone: "red" | "yellow"; title: string; children?: React.ReactNode }) {
  return (
    <div
      style={{
        border: `2px solid ${TONE[tone]}`,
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

// Steam's own frame limit must be off; Steam sets only the refresh rate (the box names the ones that fit).
function SteamLimitHint({ output, rates }: { output: number; rates: number[] }) {
  const fitting = output > 0 ? rates.filter((r) => fits(output, r)).sort((a, b) => b - a).slice(0, 2) : [];
  return (
    <Warning tone="yellow" title="Turn off Steam's frame limit">
      Open … → Performance and turn on <b>Disable Frame Limit</b>: Steam's limit counts generated frames too and works
      against this plugin's limit. Turn off the game's own frame limit as well.{" "}
      {output > 0 &&
        (fitting.length > 0
          ? `In Steam's Performance menu set only the Refresh Rate: ${fitting.join(" or ")} Hz for ${output} FPS on screen.`
          : `${output} FPS on screen fit none of the screen's refresh rates, so frames can't look even: choose another limit.`)}
    </Warning>
  );
}

// Steam's frame limit and refresh rate: set by the plugin (auto), or a hint to set them by hand.
// `output`: frames per second on screen (0: the plugin does not limit).
export function SteamPart({ output, rates, auto, external, note, problem, vrr }: { output: number; rates: number[]; auto: boolean; external: boolean; note: string; problem: string; vrr?: boolean }) {
  const hz = fittingRefresh(output, rates);
  if (vrr)
    return (
      <Note color={TONE.green}>
        VRR is on: the screen follows the frame rate, so any frame rate looks even.{" "}
        {`The plugin keeps Steam's frame limit off${external ? "" : " and the refresh rate at its highest"}.`}
      </Note>
    );
  if (external || output <= 0) return <SteamLimitHint output={output} rates={rates} />;
  if (problem)
    return (
      <>
        <Note color={TONE.yellow}>{problem}</Note>
        <SteamLimitHint output={output} rates={rates} />
      </>
    );
  // the switch is off: the plugin only keeps Steam's frame limit off, the refresh rate is set by hand
  if (!auto) {
    const fitting = rates.filter((r) => fits(output, r)).sort((a, b) => b - a).slice(0, 2);
    return (
      <Note color={TONE.green}>
        The plugin keeps Steam's frame limit off. You set the refresh rate yourself (… → Performance)
        {fitting.length > 0 ? `: ${fitting.join(" or ")} Hz fit ${output} FPS on screen.` : "."}
      </Note>
    );
  }
  if (rates.length === 0)
    return <Note>The screen's refresh rates could not be read yet.</Note>;
  if (hz === 0)
    return (
      <Warning tone="yellow" title={`${output} FPS on screen fit none of the refresh rates`}>
        Without VRR, frames only look even when the refresh rate is a multiple of the frame rate. Choose another
        limit. Steam's frame limit is turned off and the screen stays at its highest refresh rate.
      </Warning>
    );
  return (
    <Note color={TONE.green}>
      {note
        ? `${note}, kept by the plugin while it limits the game.`
        : `While the plugin limits the game, it turns Steam's frame limit off and sets ${hz} Hz for ${output} FPS on screen.`}
    </Note>
  );
}

// Like Steam's own slider: only values whose frames on screen fit a refresh rate of the built-in
// screen (without VRR, e.g. the Deck). Not with an external display or with VRR on in Steam.
// `screen(v)`: frames on screen for slider value v.
export function snapToFit(v: number, prev: number, min: number, max: number, rates: number[], screen: (v: number) => number, free: boolean): number {
  if (free || v <= 0) return v;
  const allowed = Array.from({ length: max - min + 1 }, (_, i) => min + i).filter((f) => fittingRefresh(screen(f), rates) > 0);
  if (allowed.length === 0 || allowed.includes(v)) return v;
  const up = allowed.find((f) => f > v);
  const down = [...allowed].reverse().find((f) => f < v);
  if (up === undefined) return down ?? v;
  if (down === undefined) return up;
  return v > prev ? up : down; // jump over the gap in the direction the slider moves
}
