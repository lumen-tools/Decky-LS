"""
Decky LS backend.

Lossless Scaling frame generation (LSFG 4.0 and 3.1) on the Steam Deck, with the settings of Lossless
Scaling's "Frame Generation" panel. The frames are made by the LSFG model in the user's own copy of
Lossless Scaling (Lossless.dll from the Steam library); nothing of Lossless Scaling ships here.

The Vulkan side is the MAKO Renderer layer (https://github.com/eugeniosegala/MAKO, GPL-3.0-or-later),
built from source with one change: its own scaler is replaced by AMD FidelityFX Super Resolution 1
(patches/mako-5.0.0-fsr1.patch, scripts/build-engine.sh). It is installed into a private folder
and only loaded through its own launcher with a private layer path, so it never clashes with a
full MAKO installation.

Layout:
  ~/.local/share/ls-deck/engine/      bin/mako-launch, lib/, lib32/, layer manifests
  ~/.local/share/ls-deck/conf.toml    MAKO profile per game (re-read live by the layer)
  ~/.local/share/ls-deck/runtime-state/  live records the layer writes
  ~/.local/share/ls-deck/ls-deck-run  wrapper used in Steam launch options
  ~/.local/share/ls-deck/games/<appid> "1" or "0": does the wrapper start the layer
  DECKY_PLUGIN_SETTINGS_DIR/settings.json            UI state, single source of truth
"""

import asyncio
import copy
import fcntl
import hashlib
import json
import os
import re
import shutil
import struct
import stat
import subprocess
import tempfile
import time

import decky

# --- lumen-tools shared status (begin) ---
# The Decky plugins by lumen-tools (Decky Mango Limiter, Decky Smooth Frames,
# Decky LS, Decky Glass) tell each other what they do in which game, so that nothing runs twice.
# Every plugin writes ~/.local/share/lumen-tools/deck/<plugin>.json and reads the files of the others:
#   {"plugin": "ls-deck", "name": "Decky LS", "time": <seconds since 1970>,
#    "games": {"<appid>": {"frame_generation": true, "limit": 30, "output": 60, "scaling": false}}, ...}
# "limit": the plugin holds this game's real frames at that rate (0: it does not limit them);
# "output": frames per second on screen. A file older than SHARED_MAX_AGE seconds belongs to a
# plugin that is not running and is ignored. This block is the same in every plugin.
import json as _json

SHARED_DIR = os.path.join(decky.DECKY_USER_HOME, ".local", "share", "lumen-tools", "deck")
SHARED_MAX_AGE = 30  # seconds; every plugin rewrites its file at least every 10 seconds


def shared_write(plugin, name, games, **extra):
    data = {"plugin": plugin, "name": name, "time": int(time.time()), "games": games, **extra}
    path = os.path.join(SHARED_DIR, plugin + ".json")
    os.makedirs(SHARED_DIR, exist_ok=True)
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        _json.dump(data, fh)
    _shared_own(os.path.dirname(SHARED_DIR), SHARED_DIR, tmp)
    os.replace(tmp, path)


def _shared_own(*paths):
    """Decky may run the backend as root: the shared files belong to the user."""
    if os.geteuid() != 0:
        return
    st = os.stat(decky.DECKY_USER_HOME)
    for p in paths:
        try:
            os.chown(p, st.st_uid, st.st_gid)
        except OSError:
            pass


def shared_read(own):
    """The files of the other plugins that are running now."""
    out = []
    try:
        names = os.listdir(SHARED_DIR)
    except OSError:
        return out
    for f in names:
        if not f.endswith(".json") or f == own + ".json":
            continue
        try:
            with open(os.path.join(SHARED_DIR, f), encoding="utf-8") as fh:
                data = _json.load(fh)
            if time.time() - float(data.get("time", 0)) < SHARED_MAX_AGE and isinstance(data.get("games"), dict):
                out.append(data)
        except (OSError, ValueError, TypeError, AttributeError):
            pass
    return out


def shared_game(own, appid):
    """What the other running plugins do in this game: [{"plugin", "name", "frame_generation", "limit", ...}]."""
    out = []
    for data in shared_read(own):
        g = data["games"].get(str(appid))
        if isinstance(g, dict):
            out.append({"plugin": data.get("plugin", ""), "name": data.get("name", ""), **g})
    return out


def shared_remove(plugin):
    try:
        os.remove(os.path.join(SHARED_DIR, plugin + ".json"))
    except OSError:
        pass

# Anti-cheat: a game whose folder holds EasyAntiCheat, BattlEye or similar files gets a notice in the
# plugins (Vulkan layers like these are common on Linux, but no anti-cheat promises to allow them).
# Nothing is blocked: the user decides.
ANTI_CHEAT_MARKERS = ("easyanticheat", "battleye", "beservice.exe", "beservice_x64.exe", "start_protected_game.exe",
                      "eaanticheat.gameservicelauncher.exe", "anticheat", "nprotect", "xigncode", "gameguard", "vgk.sys",
                      "mhypbase.dll")
_STEAM_ROOTS = (os.path.join(decky.DECKY_USER_HOME, ".local", "share", "Steam"),
                os.path.join(decky.DECKY_USER_HOME, ".steam", "steam"))
_anti_cheat_cache = {}


def steam_install_dir(appid):
    """The folder a Steam game is installed in (from the Steam libraries' appmanifest files), or None."""
    libraries = []
    for root in _STEAM_ROOTS:
        try:
            with open(os.path.join(root, "steamapps", "libraryfolders.vdf"), encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    parts = line.strip().split('"')
                    if len(parts) >= 4 and parts[1].lower() == "path":
                        libraries.append(parts[3].replace("\\\\", "\\"))
        except OSError:
            pass
        libraries.append(root)
    seen = set()
    for lib in libraries:
        real = os.path.realpath(lib)
        if real in seen:
            continue
        seen.add(real)
        try:
            with open(os.path.join(lib, "steamapps", f"appmanifest_{int(appid)}.acf"), encoding="utf-8", errors="replace") as fh:
                for line in fh:
                    parts = line.strip().split('"')
                    if len(parts) >= 4 and parts[1].lower() == "installdir":
                        path = os.path.join(lib, "steamapps", "common", parts[3])
                        return path if os.path.isdir(path) else None
        except (OSError, ValueError):
            pass
    return None


# A game's own frame generation, shipped as DLLs next to the game: under Proton it shows real and
# generated frames itself, so a limiter outside the game (e.g. Steam's) holds the frames on
# screen, not the real ones. The plugins then point to the game's own frame limit.
FRAME_GENERATION_FILES = {
    "amd_fidelityfx_dx12.dll": "fsr", "amd_fidelityfx_loader_dx12.dll": "fsr",
    "amd_fidelityfx_framegeneration_dx12.dll": "fsr", "ffx_frameinterpolation_x64.dll": "fsr",
    "ffx_fsr3_x64.dll": "fsr", "amd_fidelityfx_vk.dll": "fsr", "libxess_fg.dll": "xess",
}


def _scan_game(appid):
    """Anti-cheat and frame generation files in the game's folder (up to 3 levels deep), once a minute."""
    appid = str(appid)
    hit = _anti_cheat_cache.get(appid)
    if hit and time.time() - hit[1] < 60:
        return hit[0]
    found = {"anti_cheat": False, "frame_generation": ""}
    top = steam_install_dir(appid)
    if top:
        base = top.rstrip(os.sep).count(os.sep)
        for root, dirs, files in os.walk(top):
            if root.count(os.sep) - base >= 3:
                dirs[:] = []
            for n in dirs + files:
                low = n.lower()
                if low in ANTI_CHEAT_MARKERS:
                    found["anti_cheat"] = True
                if low in FRAME_GENERATION_FILES and not found["frame_generation"]:
                    found["frame_generation"] = FRAME_GENERATION_FILES[low]
    _anti_cheat_cache[appid] = (found, time.time())
    return found


def has_anti_cheat(appid):
    """True if the game's folder (up to 3 levels deep) holds files of a known anti-cheat."""
    return _scan_game(appid)["anti_cheat"]


def game_frame_generation(appid):
    """"fsr" or "xess" if the game ships its own frame generation as DLLs, else ""."""
    return _scan_game(appid)["frame_generation"]

# Steam's launch options of every game, from localconfig.vdf of every Steam account on the Deck:
# lets a plugin find the games that still carry its launch option, whatever its own settings say
# (Steam writes the file with some delay; shortcuts are not in it).
def _lt_vdf_tokens(text):
    i, n = 0, len(text)
    while i < n:
        c = text[i]
        if c in "{}":
            yield c == "{"  # True: open, False: close
            i += 1
        elif c == '"':
            j, out = i + 1, []
            while j < n and text[j] != '"':
                if text[j] == "\\" and j + 1 < n:
                    j += 1
                out.append(text[j])
                j += 1
            yield "".join(out)
            i = j + 1
        elif c == "/" and text.startswith("//", i):
            i = text.find("\n", i)
            i = n if i < 0 else i
        else:
            i += 1


def steam_launch_options():
    """{appid: launch options} of every Steam game that has some."""
    found, seen = {}, set()
    for root in _STEAM_ROOTS:
        userdata = os.path.join(root, "userdata")
        try:
            users = os.listdir(userdata)
        except OSError:
            continue
        for user in users:
            path = os.path.join(userdata, user, "config", "localconfig.vdf")
            real = os.path.realpath(path)
            if real in seen or not os.path.isfile(path):
                continue
            seen.add(real)
            try:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    tokens = list(_lt_vdf_tokens(fh.read()))
            except OSError:
                continue
            stack, i = [], 0
            while i < len(tokens):
                t = tokens[i]
                nxt = tokens[i + 1] if i + 1 < len(tokens) else None
                if t is False:
                    if stack:
                        stack.pop()
                    i += 1
                elif isinstance(t, str) and nxt is True:
                    stack.append(t)
                    i += 2
                elif isinstance(t, str) and isinstance(nxt, str):
                    if t.lower() == "launchoptions" and nxt and stack and stack[-1].isdigit():
                        found[stack[-1]] = nxt
                    i += 2
                else:
                    i += 1
    return found


def games_with_launch_option_part(marker):
    """App ids whose launch options contain marker (e.g. a plugin's wrapper name)."""
    return sorted((a for a, o in steam_launch_options().items() if marker in o), key=int)


def plugin_running(plugin):
    """Whether another lumen-tools plugin wrote its shared status in the last 30 s."""
    return any(d.get("plugin") == plugin for d in shared_read(""))

# --- lumen-tools shared status (end) ---


# --- lumen-tools installed games (begin) ---
# The installed Steam games for "Manually activate for game" (same block in all lumen-tools Decky
# plugins). The approach is adapted from Decky LSFG-VK by Kurt Himebauch (BSD-3-Clause,
# https://github.com/xXJSONDeruloXx/decky-lsfg-vk): the games come from the appmanifest files of
# every Steam library, and Proton, the Steam Linux Runtimes and other tools are left out. Non-Steam
# games are added by the frontend (Steam's shortcuts).
NOT_GAMES = {
    "858280", "961940", "1054830", "1113280", "1245040", "1420170", "1493710", "1580130", "1887720",
    "2180100", "2348590", "2805730", "3658110", "4628710", "4628740", "4427310",  # Proton
    "1070560", "1391110", "1628350", "4183110", "4185400", "4690330",  # Steam Linux Runtime
    "228980",  # Steamworks Common Redistributables
    "3029110", "3127680",  # Lepton, FEX
    "993090",  # Lossless Scaling (a tool here, not a game)
}


def steam_libraries():
    """Every Steam library folder (Steam's own and the ones in libraryfolders.vdf), each once."""
    found = []
    for root in _STEAM_ROOTS:
        found.append(root)
        for vdf in (os.path.join(root, "steamapps", "libraryfolders.vdf"),
                    os.path.join(root, "config", "libraryfolders.vdf")):
            try:
                with open(vdf, encoding="utf-8", errors="replace") as fh:
                    for m in re.finditer(r'(?m)^\s*"path"\s+"((?:\\.|[^"])*)"', fh.read()):
                        found.append(m.group(1).replace('\\"', '"').replace("\\\\", "\\"))
            except OSError:
                pass
    seen, out = set(), []
    for path in found:
        real = os.path.realpath(path)
        if real not in seen and os.path.isdir(os.path.join(path, "steamapps")):
            seen.add(real)
            out.append(path)
    return out


def installed_games():
    """The installed Steam games: [{"appid", "name"}], tools left out."""
    games = {}
    for lib in steam_libraries():
        folder = os.path.join(lib, "steamapps")
        try:
            names = os.listdir(folder)
        except OSError:
            continue
        for n in names:
            m = re.fullmatch(r"appmanifest_(\d+)\.acf", n)
            if not m or m.group(1) in NOT_GAMES or m.group(1) in games:
                continue
            name = ""
            try:
                with open(os.path.join(folder, n), encoding="utf-8", errors="replace") as fh:
                    for line in fh:
                        parts = line.strip().split('"')
                        if len(parts) >= 4 and parts[1].lower() == "name":
                            name = parts[3]
                            break
            except OSError:
                continue
            games[m.group(1)] = {"appid": m.group(1), "name": name or f"App {m.group(1)}"}
    return sorted(games.values(), key=lambda g: g["name"].lower())
# --- lumen-tools installed games (end) ---

# --- lumen-tools mangohud flatpak (begin) ---
# MangoHud for Flatpak apps (e.g. RetroDECK, Heroic). The system's Vulkan layers do not reach into a
# Flatpak: there MangoHud comes from Flathub's extension org.freedesktop.Platform.VulkanLayer.MangoHud,
# one per runtime version (24.08, 25.08 ...), and Flatpak does not install it with the apps. Kept up
# to date automatically when the plugin starts ("Check now" in the panel runs it at once): for every runtime
# version the installed Flatpaks use (the versions of their graphics drivers,
# org.freedesktop.Platform.GL.default, "-extra" variants included) MangoHud is installed or updated;
# MangoHud versions no Flatpak uses any more are removed. Without any Flatpak app needing it, the newest
# version on Flathub is kept installed and all others are removed. Everything happens in the user's own
# Flatpak installation (~/.local/share/flatpak, "--user"): the plugin may change that without a password,
# a system-wide installation needs one (in Game Mode nobody can give it: "Deploy not allowed for user").
# Flatpak apps installed system-wide (RetroDECK ...) load extensions from the user's installation too.
# MangoHud versions installed system-wide are left as they are. Nothing else is touched.
# Same block in all lumen-tools Decky plugins (Mango Limiter, Decky LS, Smooth Frames).
import fcntl as _fp_fcntl

FLATPAK_MANGOHUD = "org.freedesktop.Platform.VulkanLayer.MangoHud"
FLATPAK_STATE_FILE = os.path.join(SHARED_DIR, "mangohud-flatpak.json")
FLATPAK_LOCK_FILE = os.path.join(SHARED_DIR, "mangohud-flatpak.lock")
FLATPAK_RECENT = 30 * 60  # seconds: another plugin's automatic check this recent is not repeated
FLATPAK_FLATHUB = "https://dl.flathub.org/repo/flathub.flatpakrepo"  # added to the user's installation if missing


def _flatpak_exe():
    return shutil.which("flatpak") or ("/usr/bin/flatpak" if os.path.exists("/usr/bin/flatpak") else None)


def _flatpak(*args, timeout=900):
    """(exit code, output) of a flatpak command. Decky's own libraries are kept out of it. Always as the
    user (also when Decky runs the backend as root), so "--user" means the user's own installation."""
    env = dict(os.environ, LC_ALL="C", LANG="C", LD_LIBRARY_PATH="")
    as_user = {}
    if os.geteuid() == 0:
        st = os.stat(decky.DECKY_USER_HOME)
        as_user = {"user": st.st_uid, "group": st.st_gid}
        env["HOME"] = decky.DECKY_USER_HOME
        env.pop("XDG_DATA_HOME", None)
    try:
        r = subprocess.run([_flatpak_exe(), *args], capture_output=True, text=True, timeout=timeout, env=env,
                           **as_user)
        return r.returncode, (r.stdout + "\n" + r.stderr).strip()
    except (OSError, subprocess.TimeoutExpired) as err:
        return -1, str(err)


def flatpak_mangohud_load():
    try:
        with open(FLATPAK_STATE_FILE, encoding="utf-8") as fh:
            data = _json.load(fh)
        return data if isinstance(data, dict) else {}
    except (OSError, ValueError):
        return {}


def _flatpak_mangohud_save(data):
    os.makedirs(SHARED_DIR, exist_ok=True)
    tmp = FLATPAK_STATE_FILE + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        _json.dump(data, fh)
    _shared_own(os.path.dirname(SHARED_DIR), SHARED_DIR, tmp)
    os.replace(tmp, FLATPAK_STATE_FILE)


def flatpak_mangohud_state():
    """{"time", "state", "text"}: the last result."""
    data = flatpak_mangohud_load()
    return {"time": int(data.get("time") or 0), "state": str(data.get("state") or ""), "text": str(data.get("text") or "")}


def _offline(out):
    low = out.lower()
    return any(w in low for w in ("resolve", "connect", "network", "timed out", "timeout", "unable to load summary",
                                  "could not load summary", "temporary failure"))


def _flatpak_commit(ref):
    rc, out = _flatpak("info", "--user", "--show-commit", ref, timeout=60)
    return out.strip() if rc == 0 else ""


def _flatpak_user_flathub():
    """Makes sure the user's installation knows Flathub. None when it does, else the error output."""
    rc, out = _flatpak("remotes", "--user", "--columns=name", timeout=60)
    if rc == 0 and "flathub" in out.split():
        return None
    rc, out = _flatpak("remote-add", "--user", "--if-not-exists", "flathub", FLATPAK_FLATHUB, timeout=300)
    return None if rc == 0 else (out or str(rc))


def _flatpak_mangohud_run():
    """Installs, updates and removes MangoHud for Flatpak apps. {"state", "text"} for the panel."""
    if not _flatpak_exe():
        return {"state": "ok", "text": "Flatpak is not installed on this device: nothing to do."}
    rc, out = _flatpak("list", "--runtime", "--columns=application,branch,installation", timeout=120)
    if rc != 0:
        return {"state": "error", "text": f"Flatpak could not list what is installed: {out.splitlines()[-1] if out else rc}"}
    need, have = set(), set()  # have: MangoHud versions in the user's installation (the only ones changed)
    for line in out.splitlines():
        parts = line.split()
        if len(parts) < 2:
            continue
        if parts[0] == "org.freedesktop.Platform.GL.default":
            need.add(re.sub(r"-?extra$", "", parts[1]))  # apps of either installation
        elif parts[0] == FLATPAK_MANGOHUD and len(parts) >= 3 and parts[2] == "user":
            have.add(parts[1])
    need.discard("")
    err = _flatpak_user_flathub()
    if err:
        return {"state": "offline" if _offline(err) else "error",
                "text": "Flathub could not be set up for the user: nothing changed. "
                        + ("Try again later." if _offline(err) else err.splitlines()[-1])}
    newest_only = False
    if not need:
        # No Flatpak app needs MangoHud right now: the newest version on Flathub is kept installed
        # (ready for a Flatpak app installed later, also after this plugin is removed), all others go.
        rc, out = _flatpak("remote-ls", "--user", "flathub", "--runtime", "--columns=application,branch", timeout=300)
        if rc != 0:
            return {"state": "offline" if _offline(out) else "error",
                    "text": "Flathub could not be reached: nothing changed. Try again later."}
        branches = [p[1] for p in (line.split() for line in out.splitlines()) if len(p) >= 2 and p[0] == FLATPAK_MANGOHUD]
        if not branches:
            return {"state": "error", "text": "Flathub lists no MangoHud for Flatpak apps: nothing changed."}
        need = {max(branches, key=lambda b: [int(x) if x.isdigit() else 0 for x in re.split(r"[.-]", b)])}
        newest_only = True
    installed, updated, current, none, removed, failed = [], [], [], [], [], []
    offline = False
    for v in sorted(need):
        ref = f"{FLATPAK_MANGOHUD}//{v}"
        rc, out = _flatpak("remote-info", "--user", "flathub", ref, timeout=120)
        if rc != 0:
            if _offline(out):
                offline = True
            else:
                none.append(v)  # Flathub has no MangoHud for this runtime version
            continue
        before = _flatpak_commit(ref) if v in have else ""
        rc, out = _flatpak("install", "--user", "-y", "--noninteractive", "--or-update", "flathub", ref)
        if rc != 0:
            if _offline(out):
                offline = True
            else:
                failed.append(f"{v} ({out.splitlines()[-1] if out else rc})")
            continue
        if v not in have:
            installed.append(v)
        elif _flatpak_commit(ref) != before:
            updated.append(v)
        else:
            current.append(v)
    for v in sorted(have - need):
        rc, out = _flatpak("uninstall", "--user", "-y", "--noninteractive", f"{FLATPAK_MANGOHUD}//{v}")
        if rc == 0:
            removed.append(v)
        else:
            failed.append(f"removing {v} ({out.splitlines()[-1] if out else rc})")
    parts = []
    if installed:
        parts.append("Installed MangoHud " + ", ".join(installed) + ".")
    if updated:
        parts.append("Updated MangoHud " + ", ".join(updated) + ".")
    if removed:
        parts.append("Removed MangoHud " + ", ".join(removed) + " (no Flatpak app uses it any more).")
    if newest_only:
        parts.insert(0, "No Flatpak app needs MangoHud right now: the newest version is kept ready for later.")
    if current and not (installed or updated or removed):
        parts.append("All versions fit: MangoHud " + ", ".join(current) + " is installed and up to date. Nothing had to be done.")
    elif current:
        parts.append("Already up to date: " + ", ".join(current) + ".")
    if none:
        parts.append("Flathub has no MangoHud for " + ", ".join(none) + " (skipped).")
    if offline:
        parts.append("Flathub could not be reached: try again later.")
    if failed:
        parts.append("Could not change: " + "; ".join(failed) + ".")
    state = "error" if failed else "offline" if offline else "changed" if (installed or updated or removed) else "ok"
    return {"state": state, "text": " ".join(parts) or "Nothing had to be done."}


def flatpak_mangohud_check(force=False):
    """Runs the check once at a time across all lumen-tools plugins. Automatic (not forced): skipped
    when another plugin checked within FLATPAK_RECENT (the last result is returned)."""
    os.makedirs(SHARED_DIR, exist_ok=True)
    with open(FLATPAK_LOCK_FILE, "a", encoding="utf-8") as lock:
        _shared_own(FLATPAK_LOCK_FILE)
        _fp_fcntl.flock(lock, _fp_fcntl.LOCK_EX)
        try:
            data = flatpak_mangohud_load()
            if not force and time.time() - float(data.get("time") or 0) < FLATPAK_RECENT:
                return flatpak_mangohud_state()
            result = _flatpak_mangohud_run()
            _flatpak_mangohud_save({"time": int(time.time()), **result})
            return flatpak_mangohud_state()
        finally:
            _fp_fcntl.flock(lock, _fp_fcntl.LOCK_UN)
# --- lumen-tools mangohud flatpak (end) ---


# Proton's and Wine's helper programs (explorer.exe, xalia.exe and others) run with the game's
# environment and load Vulkan on the side, so MAKO joins them too (seen with Grand Mountain
# Adventure). They do not draw the game: their frame generation records do not count for it.
_HELPER_NAMES = {"reaper", "wineserver", "python", "python3", "steam.exe", "explorer.exe", "services.exe",
                 "winedevice.exe", "plugplay.exe", "svchost.exe", "rpcss.exe", "tabtip.exe", "xalia.exe",
                 "conhost.exe", "start.exe", "rundll32.exe", "winemenubuilder", "wine", "wine64",
                 "wine-preloader", "wine64-preloader", "sh", "bash", "gamemoderun", "mangohud", "env"}
_HELPER_PREFIXES = ("srt-", "pv-", "steam-runtime", "pressure-vessel", "steamwebhelper", "gamescope")


def _is_helper_process(pid):
    try:
        with open(f"/proc/{pid}/comm", "r", errors="replace") as fh:
            comm = fh.read().strip().lower()
        with open(f"/proc/{pid}/cmdline", "rb") as fh:
            cmd = fh.read().replace(b"\0", b" ").decode(errors="replace").lower()
    except OSError:
        return False
    return (comm in _HELPER_NAMES or comm.startswith(_HELPER_PREFIXES) or "\\windows\\system32\\" in cmd
            or "xalia" in cmd)


PLUGIN_NAME = "Decky LS"
BUNDLE_DIR = os.path.join(decky.DECKY_PLUGIN_DIR, "bin", "engine")  # shipped inside the plugin ZIP

HOME = decky.DECKY_USER_HOME
# Steam splits launch options at spaces: everything the launch option touches has a path without any.
DATA_DIR = os.path.join(HOME, ".local", "share", "ls-deck")
ENGINE_DIR = os.path.join(DATA_DIR, "engine")
LAUNCHER = os.path.join(ENGINE_DIR, "bin", "mako-launch")
CONF_PATH = os.path.join(DATA_DIR, "conf.toml")
RUNTIME_STATE_DIR = os.path.join(DATA_DIR, "runtime-state")  # MAKO: next to the configuration file
GAMES_DIR = os.path.join(DATA_DIR, "games")
WRAPPER_PATH = os.path.join(DATA_DIR, "ls-deck-run")

SETTINGS_DIR = decky.DECKY_PLUGIN_SETTINGS_DIR
SETTINGS_PATH = os.path.join(SETTINGS_DIR, "settings.json")
LOG_DIR = decky.DECKY_PLUGIN_LOG_DIR
STATUS_DIR = os.path.join(LOG_DIR, "games")  # <appid>.session and <appid>.log per launch
STATUS_LOG_MAX = 4 * 1024 * 1024
APPID_VAR = "LS_DECK_APPID"
LS_APPID = "993090"  # Lossless Scaling on Steam


def _deck_model():
    """'lcd', 'oled' or None, from the DMI product name (Jupiter / Galileo)."""
    try:
        with open("/sys/devices/virtual/dmi/id/board_vendor", "r") as fh:
            vendor = fh.read().strip()
        with open("/sys/devices/virtual/dmi/id/product_name", "r") as fh:
            product = fh.read().strip()
    except OSError:
        return None
    if vendor != "Valve":
        return None
    return {"Jupiter": "lcd", "Galileo": "oled"}.get(product)


DECK_MODEL = _deck_model()
# The Steam Deck's own refresh range (LCD 40-60 Hz, OLED 45-90 Hz).
DECK_RATES = {"lcd": (40, 60), "oled": (45, 90)}.get(DECK_MODEL or "")

# ---------------------------------------------------------------------------------------------
# lumen-tools display (same block in Decky LS, Smooth Frames and Mango Limiter)
# The display that shows the game is checked whenever it matters (nothing is learned or stored),
# on any SteamOS device: a handheld's built-in screen, a dock, a TV or a Steam Machine.
#   built-in screen: the refresh rates from its EDID (the Deck: its known range)
#   external display: the refresh rate gamescope runs it at now (the mode the user chose; the
#                     plugins never change an external display's refresh rate), else its EDID
# Steam's own report of the built-in screen's range still wins in the frontend once it is there.
# ---------------------------------------------------------------------------------------------

DRM_DIR = "/sys/class/drm"


def _edid_rates(edid: bytes):
    """(lowest, highest) refresh rate in an EDID, or None. Highest: the fastest detailed timing or
    the range limits' top (VRR); lowest: the range limits' bottom, else the highest."""
    if len(edid) < 128 or edid[:8] != b"\x00\xff\xff\xff\xff\xff\xff\x00":
        return None
    rates, lo, hi = [], 0, 0

    def descriptor(d):
        nonlocal lo, hi
        clock = (d[0] | d[1] << 8) * 10000
        if clock:
            h = (d[2] | (d[4] & 0xF0) << 4) + (d[3] | (d[4] & 0x0F) << 8)
            v = (d[5] | (d[7] & 0xF0) << 4) + (d[6] | (d[7] & 0x0F) << 8)
            if h and v and not d[17] & 0x80:  # interlaced modes left out
                rates.append(round(clock / (h * v)))
        elif d[3] == 0xFD:  # display range limits
            lo = d[5] + (255 if d[4] & 0x03 == 0x03 else 0)
            hi = d[6] + (255 if d[4] & 0x02 else 0)

    for off in (54, 72, 90, 108):
        descriptor(edid[off:off + 18])
    for i in range(1, min(edid[126], len(edid) // 128 - 1) + 1):
        block = edid[128 * i:128 * (i + 1)]
        if block[0] == 0x02 and block[2] >= 4:  # CTA extension: its detailed timings
            for off in range(block[2], 110, 18):
                if not (block[off] or block[off + 1]):
                    break
                descriptor(block[off:off + 18])
    top = max(rates + [hi]) if rates or hi else 0
    if not 10 <= top <= 1000:
        return None
    bottom = lo if 10 <= lo <= top else top
    return bottom, top


def _connectors():
    """(name, external) of every connected display, e.g. ("card1-eDP-1", False)."""
    out = []
    try:
        names = sorted(os.listdir(DRM_DIR))
    except OSError:
        return out
    for name in names:
        if "-" not in name or "Writeback" in name:
            continue
        try:
            with open(os.path.join(DRM_DIR, name, "status"), encoding="utf-8") as fh:
                if fh.read().strip() != "connected":
                    continue
        except OSError:
            continue
        out.append((name, "eDP" not in name and "LVDS" not in name and "DSI" not in name))
    return out


def _connector_rates(name):
    try:
        with open(os.path.join(DRM_DIR, name, "edid"), "rb") as fh:
            return _edid_rates(fh.read())
    except OSError:
        return None


# The refresh rates gamescope can really switch the built-in screen to (without VRR). gamescope's own
# display configs list them per panel, and Steam's refresh rate slider gets the same list from
# gamescope. They need not be a range: the Legion Go S LCD has 52-70 and 102-120 Hz, nothing in
# between (gamescope scripts/00-gamescope/displays/lenovo.legiongos.lcd.lua). A rate outside the list
# (e.g. 80 Hz) left gamescope at the lowest one (52 Hz). Read from the same files gamescope reads,
# matched to the panel by its EDID like gamescope does (vendor, model, product, data string).
GAMESCOPE_SCRIPT_DIRS = ("/usr/share/gamescope", "/etc/gamescope",
                         os.path.join(decky.DECKY_USER_HOME, ".config", "gamescope"))


def _edid_identity(edid: bytes) -> dict:
    v = edid[8] << 8 | edid[9]
    ident = {"vendor": "".join(chr(((v >> s) & 0x1F) + 64) for s in (10, 5, 0)),
             "product": edid[10] | edid[11] << 8, "model": "", "data_string": ""}
    for off in (54, 72, 90, 108):
        d = edid[off:off + 18]
        if len(d) == 18 and d[0] == 0 and d[1] == 0 and d[3] in (0xFC, 0xFE):
            text = d[5:18].split(b"\n")[0].decode("ascii", "replace").strip()
            ident["model" if d[3] == 0xFC else "data_string"] = text
    return ident


def _lua_fields(text: str, key: str) -> dict:
    out = {}
    for m in re.finditer(key + r'\s*(?:==|=)\s*(?:"([^"]*)"|(0[xX][0-9A-Fa-f]+|\d+))', text):
        out[m.group(1)] = m.group(2) if m.group(2) is not None else int(m.group(3), 0)
    return out


def _lua_displays(text: str):
    """(refresh rates, [panel match fields]) of each known display in a gamescope config file."""
    text = re.sub(r"--[^\n]*", "", text)  # comments
    tables = {m.group(1): [int(x) for x in re.findall(r"\d+", m.group(2))]
              for m in re.finditer(r"local\s+(\w+)\s*=\s*\{([\d\s,]*)\}", text)}
    for block in re.split(r"known_displays\.\w+\s*=", text)[1:]:
        m = re.search(r"dynamic_refresh_rates\s*=\s*(?:\{([\d\s,]*)\}|(\w+))", block)
        if not m:
            continue
        rates = [int(x) for x in re.findall(r"\d+", m.group(1))] if m.group(1) is not None else tables.get(m.group(2))
        if not rates:
            continue
        matches = [_lua_fields(e.group(1), r"\b(vendor|model|product|data_string)")
                   for e in re.finditer(r"\{([^{}]*\bvendor\s*=[^{}]*)\}", block)]
        matches += [_lua_fields(e.group(0), r"display\.(vendor|model|product|data_string)")
                    for e in re.finditer(r"display\.vendor\s*==[^\n]*", block)]
        yield sorted(set(rates)), [f for f in matches if f]


def gamescope_rates(edid: bytes) -> list:
    """The refresh rates gamescope lists for this panel ([]: none listed). Later files win, as in
    gamescope (alphabetical order, /etc and the user's config after /usr/share)."""
    if len(edid) < 128:
        return []
    ident = _edid_identity(edid)
    found = []
    for base in GAMESCOPE_SCRIPT_DIRS:
        files = []
        for root, _dirs, names in os.walk(base):
            files += [os.path.join(root, n) for n in names if n.endswith(".lua")]
        for path in sorted(files):
            try:
                with open(path, encoding="utf-8", errors="replace") as fh:
                    text = fh.read()
            except OSError:
                continue
            for rates, matches in _lua_displays(text):
                if any(all(ident.get(k) == v for k, v in m.items()) for m in matches):
                    found = [r for r in rates if 10 <= r <= 1000]
    return found


def builtin_rates() -> list:
    """The built-in screen's refresh rates ([] without one, e.g. a Steam Machine, or unreadable):
    the ones gamescope lists for the panel, else the range in its EDID (the Deck: its known range)."""
    if DECK_RATES:
        lo, hi = DECK_RATES
        return list(range(lo, hi + 1))
    for name, external in _connectors():
        if external:
            continue
        try:
            with open(os.path.join(DRM_DIR, name, "edid"), "rb") as fh:
                edid = fh.read()
        except OSError:
            continue
        listed = gamescope_rates(edid)
        if listed:
            return listed
        r = _edid_rates(edid)
        if r:
            return list(range(r[0], r[1] + 1))
    return []


_display_cache = {"at": 0.0, "info": None}


def display_info() -> dict:
    """The display that shows the game, checked now (at most every 2 s: it is asked often).
    external: not the built-in screen (also a Steam Machine's TV); rates: its refresh rates (an
    external display: the one it runs at); max_hz: the highest (0: unknown); builtin_rates: the
    built-in screen's, for Steam's settings."""
    if _display_cache["info"] is None or time.time() - _display_cache["at"] > 2:
        _display_cache["info"] = _display_info()
        _display_cache["at"] = time.time()
    return copy.deepcopy(_display_cache["info"])


def _display_info() -> dict:
    builtin = builtin_rates()
    ext = [name for name, external in _connectors() if external]
    if not ext:
        return {"external": False, "rates": builtin, "max_hz": builtin[-1] if builtin else 0,
                "builtin_rates": builtin}
    hz = _xprop_root("GAMESCOPE_DISPLAY_REFRESH_RATE_FEEDBACK") or 0
    if not 10 <= hz <= 1000:
        hz = max((r[1] for r in map(_connector_rates, ext) if r), default=0)
    return {"external": True, "rates": [hz] if hz else [], "max_hz": hz, "builtin_rates": builtin}


# Lossless Scaling's "Frame Generation" panel. Type (Off / LSFG 4.0 / LSFG 3.1) is stored as two
# values: fg switches live, lsfg_model needs a game restart.
DEFAULT_PROFILE = {
    # turning a game on only prepares it: frame generation and scaling are switched on by hand
    "fg": "off",              # Frame Generation: off / on
    # 3.1 stays the default: with Performance on it needs the least GPU time on handhelds
    "lsfg_model": "3.1",      # 3.1 / 4.0 (Lossless Scaling 3.3 or newer)
    "mode": "fixed",          # Mode: Fixed / Adaptive
    "multiplier": 2,          # Multiplier (Fixed)
    "target": 60,             # Target (Adaptive): the screen's refresh rate (default_profile())
    "flow_scale": 100,        # Flow Scale in percent: full at the Deck's 800p
    "performance": True,      # Performance: the lighter LSFG 3.1 model, recommended on the Deck's GPU
    # Fixed mode: limit for the game's real frames (0 = off). Steam's limit acts after frame
    # generation, so on a screen without VRR this keeps base x multiplier at the refresh rate.
    "limit": 30,              # refresh rate / multiplier (default_profile())
    # how MangoHud's limiter, in front of MAKO, holds the real frames:
    # early = waits before a frame is shown (smoothest), late = after it (lowest latency)
    "limit_method": "early",
    # Lossless Scaling's "Scaling" panel (restart to turn on/off or change the mode or factor)
    "scaling": "off",         # Type: Off / LS1 / LS1 Performance / FSR
    "scale_mode": "auto",     # Scaling mode: Auto (up to the screen size) / Custom (the factor)
    "scale_factor": 150,      # hundredths: 1.00-10.00 in 0.05 steps
    "sharpness": 90,          # percent; 90 % = FSR's RCAS at 0.2 stops, Gamescope's default
}


def default_profile() -> dict:
    """DEFAULT_PROFILE for this screen: Target at its highest refresh rate and the limit at that
    rate / the multiplier (60 Hz while the screen's refresh rates are not known)."""
    p = copy.deepcopy(DEFAULT_PROFILE)
    p["target"] = display_info()["max_hz"] or 60
    p["limit"] = p["target"] // p["multiplier"]
    return p

# need a game restart: they change the layer set, the resources MAKO sets up or the swapchain size
# (Frame Generation is set up whenever Lossless.dll is there, so it switches on and off live; for
# another LSFG model the engine itself reports whether the running game needs a restart)
RESTART_KEYS = ("scaling", "scale_mode", "scale_factor")
# MAKO's highest factor. With Auto, MAKO caps it at Gamescope's output size (aspect ratio kept),
# recomputed whenever the game creates its swapchain, so in-game resolution changes follow.
AUTO_SCALE_FACTOR = 1000
CHOICES = {
    "fg": ("off", "lsfg"),
    "lsfg_model": ("3.1", "4.0"),
    "mode": ("fixed", "adaptive"),
    "scaling": ("off", "ls1", "ls1-performance", "fsr"),
    "scale_mode": ("auto", "custom"),
    "limit_method": ("early", "late"),
}
# FSR fills MAKO Scaler's slot in this plugin's MAKO build (patches/mako-5.0.0-fsr1.patch)
SCALING_METHOD = {"ls1": "ls1", "ls1-performance": "ls1-performance", "fsr": "mako"}
INTS = {
    "multiplier": (2, 4),
    "target": (30, 240),
    "flow_scale": (25, 100),
    "limit": (0, 240),
    "scale_factor": (100, 1000),
    "sharpness": (0, 100),
}
BOOLS = ("performance",)


# ---------------------------------------------------------------------------------------------
# helpers
# ---------------------------------------------------------------------------------------------

def _atomic_write(path: str, data: bytes, mode: int = 0o644):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=os.path.dirname(path), prefix=".tmp-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
        os.chmod(tmp, mode)
        os.replace(tmp, path)  # new inode: a running game keeps what it has mapped
    except BaseException:
        try:
            os.unlink(tmp)
        except FileNotFoundError:
            pass
        raise


def _write_if_changed(path: str, data: bytes, mode: int = 0o644):
    try:
        with open(path, "rb") as fh:
            if fh.read() == data:
                return
    except OSError:
        pass
    _atomic_write(path, data, mode)


def sanitize_profile(raw) -> dict:
    """Whitelist every key and value: they end up in the layer's configuration."""
    out = copy.deepcopy(DEFAULT_PROFILE)  # stored profiles carry every key; new ones: default_profile()
    if not isinstance(raw, dict):
        return out
    for key, allowed in CHOICES.items():
        if raw.get(key) in allowed:
            out[key] = raw[key]
    for key, (lo, hi) in INTS.items():
        val = raw.get(key)
        if isinstance(val, (int, float)) and not isinstance(val, bool):
            val = int(round(val))
            if key == "scale_factor":
                if val <= 20:  # 1.2.0 test builds stored tenths
                    val *= 10
                val = int(round(val / 5)) * 5
            out[key] = 0 if key == "limit" and val <= 0 else max(lo if key != "limit" else 10, min(hi, val))
    for key in BOOLS:
        if isinstance(raw.get(key), bool):
            out[key] = raw[key]
    return out


def valid_appid(appid) -> str:
    s = str(appid).strip()
    if not s.isdigit() or len(s) > 20:
        raise ValueError(f"invalid app id: {appid!r}")
    return s


def _toml_str(s: str) -> str:
    return json.dumps(s)  # a JSON string is a valid TOML basic string


# ---------------------------------------------------------------------------------------------
# Lossless Scaling (the user's own copy)
# ---------------------------------------------------------------------------------------------

def _steam_roots():
    roots = []
    for p in (os.path.join(HOME, ".local", "share", "Steam"), os.path.join(HOME, ".steam", "steam")):
        if os.path.isdir(p) and os.path.realpath(p) not in [os.path.realpath(r) for r in roots]:
            roots.append(p)
    return roots


def _library_paths():
    paths = []
    for root in _steam_roots():
        paths.append(root)
        vdf = os.path.join(root, "steamapps", "libraryfolders.vdf")
        try:
            with open(vdf, "r", encoding="utf-8", errors="replace") as fh:
                for m in re.finditer(r'"path"\s+"([^"]+)"', fh.read()):
                    paths.append(m.group(1).replace("\\\\", "\\"))
        except OSError:
            pass
    seen, out = set(), []
    for p in paths:
        r = os.path.realpath(p)
        if r not in seen:
            seen.add(r)
            out.append(p)
    return out


def find_lossless_dll():
    for lib in _library_paths():
        path = os.path.join(lib, "steamapps", "common", "Lossless Scaling", "Lossless.dll")
        if os.path.isfile(path):
            return path
    return None


# Lossless.dll holds each LSFG 4.0 shader as a raw data resource with one of these numbers
LSFG40_RESOURCES = range(401, 433)
_lsfg40_cache = {}


def _pe_raw_data_ids(path: str) -> set:
    """The numbers of a DLL's raw data resources (RT_RCDATA). Only its headers are read."""
    with open(path, "rb") as fh:
        def read(offset: int, size: int) -> bytes:
            fh.seek(offset)
            data = fh.read(size)
            if len(data) != size:
                raise ValueError("truncated DLL")
            return data

        if read(0, 2) != b"MZ":
            raise ValueError("not a DLL")
        pe = struct.unpack("<I", read(0x3C, 4))[0]
        head = read(pe, 24)
        if head[:4] != b"PE\0\0":
            raise ValueError("not a DLL")
        sections, optional_size = struct.unpack("<H", head[6:8])[0], struct.unpack("<H", head[20:22])[0]
        magic = struct.unpack("<H", read(pe + 24, 2))[0]
        # data directory 2 is the resource table
        rva = struct.unpack("<I", read(pe + 24 + (112 if magic == 0x20B else 96) + 16, 4))[0]
        root = None
        for i in range(sections):
            size, start, raw_size, raw = struct.unpack("<IIII", read(pe + 24 + optional_size + 40 * i + 8, 16))
            if start <= rva < start + max(size, raw_size):
                root = raw + rva - start
        if not rva or root is None:
            return set()

        def entries(offset: int):
            named, numbered = struct.unpack("<HH", read(offset + 12, 4))
            data = read(offset + 16 + 8 * named, 8 * numbered)
            return struct.iter_unpack("<II", data)

        for kind, sub in entries(root):
            if kind == 10 and sub & 0x80000000:
                return {number for number, _ in entries(root + (sub & 0x7FFFFFFF))}
        return set()


def has_lsfg40(dll):
    """Whether this Lossless Scaling brings LSFG 4.0 (3.3 or newer); None: could not be read."""
    if not dll:
        return None
    try:
        st = os.stat(dll)
        key = (dll, st.st_mtime_ns, st.st_size)
        if key not in _lsfg40_cache:
            found = _pe_raw_data_ids(dll).issuperset(LSFG40_RESOURCES)
            _lsfg40_cache.clear()
            _lsfg40_cache[key] = found
        return _lsfg40_cache[key]
    except (OSError, ValueError, struct.error) as err:
        decky.logger.warning(f"Lossless.dll could not be read: {err}")
        return None


# ---------------------------------------------------------------------------------------------
# settings -> MAKO configuration
# ---------------------------------------------------------------------------------------------

def compare_possible(game: dict) -> bool:
    """Compare needs frame generation on and a limit for the real frames (Adaptive: its target)."""
    p = game["profile"]
    return bool(game["enabled"] and p["fg"] == "lsfg" and (p["mode"] == "adaptive" or p["limit"] > 0))


# MangoHud (installed on the system, not bundled) holds the real frames in Fixed mode when it is
# there: MAKO's launcher puts it in front of MAKO (MAKO_MANGOHUD_REAL_FRAMES=1), MAKO's own limit
# (base_fps_cap) stays 0, and MangoHud reads one settings file per game while the game runs.
# Without MangoHud, MAKO's own pacer holds them, as before. Adaptive keeps MAKO's target.
MANGOHUD_DIR = os.path.join(HOME, ".local", "share", "ls-deck", "mangohud")
# without MangoHud's limit when frame generation starts (see Plugin._realign). MangoHud looks at its
# settings file every 100 ms and reads it 100 ms after a change: up to 0.2 s go by before each write
# takes effect, so 0.8 s leave the game at least 0.6 s without the limit.
REALIGN_SECONDS = 0.8
# after a start of frame generation: realign once more after 2 s, when MAKO has warmed up again
# and gamescope has settled
REALIGN_AGAIN = (2.0,)
MANGOHUD_LAYER_DIRS = [
    "/usr/share/vulkan/implicit_layer.d",
    "/etc/vulkan/implicit_layer.d",
    "/usr/local/share/vulkan/implicit_layer.d",
    os.path.join(HOME, ".local/share/vulkan/implicit_layer.d"),
]


def mangohud_layer():
    """The manifest of an installed MangoHud Vulkan layer, or None."""
    for d in MANGOHUD_LAYER_DIRS:
        try:
            for f in sorted(os.listdir(d)):
                if "mangohud" in f.lower() and f.endswith(".json"):
                    return os.path.join(d, f)
        except OSError:
            continue
    return None


def mangohud_conf_path(appid: str) -> str:
    return os.path.join(MANGOHUD_DIR, f"{appid}.conf")


def mangohud_conf_text(limit: int, method: str) -> str:
    return (
        "# Decky LS: MangoHud's limiter for the real frames. Written by the plugin.\n"
        "no_display\n"
        f"fps_limit={int(limit)}\n"
        f"fps_limit_method={method}\n"
    )


def write_in_place(path: str, text: str) -> bool:
    """Writes the file in place (not by replacing it): MangoHud watches it for changes."""
    try:
        with open(path, "r", encoding="utf-8") as fh:
            if fh.read() == text:
                return False
    except OSError:
        pass
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w", encoding="utf-8") as fh:
        fh.write(text)
    return True


def limit_applies(game: dict) -> bool:
    """The plugin's limit holds the real frames: in Fixed mode while frame generation is on, and
    while the game is only scaled (frame generation off, scaling on)."""
    p = sanitize_profile(game["profile"])
    if not game["enabled"]:
        return False
    if p["fg"] == "lsfg":
        return p["mode"] == "fixed"
    return p["scaling"] != "off"


def mangohud_limit(game: dict) -> int:
    """MangoHud's limit for this game (see limit_applies)."""
    return sanitize_profile(game["profile"])["limit"] if limit_applies(game) else 0


def profile_to_toml(appid: str, game: dict, dll_found: bool = True, compare: bool = False,
                    mangohud: bool = False) -> str:
    p = sanitize_profile(game["profile"])
    adaptive = p["mode"] == "adaptive"
    fg = game["enabled"] and p["fg"] == "lsfg"
    compare = compare and fg
    lines = [
        "[[profile]]",
        f"name = {_toml_str(appid)}",
        # only LSFG: never MAKO's own model
        'frame_generation_model = "lossless-scaling"',
        # fixed when the game starts; without LSFG 4.0 in the DLL the engine runs 3.1
        f'lsfg_model = "lsfg-{p["lsfg_model"]}"',
        # set up whenever LSFG can run, so Frame Generation's Type switches on and off live;
        # without Lossless.dll none at all (scaling only, FSR needs no DLL)
        f"frame_generation_provisioned = {'true' if dll_found or fg else 'false'}",
        # Type, live: Off keeps the layer loaded but passes the game's frames through.
        # Compare (A/B): no generated frames, the limit stays; marked so that the wrapper can undo
        # it at the next launch (a new session never starts in Compare).
        (f"frame_generation_enabled = false # ls-deck-compare {appid}" if compare
         else f"frame_generation_enabled = {'true' if fg else 'false'}"),
        f"adaptive = {'true' if adaptive else 'false'}",
        f"multiplier = {p['multiplier']}",
        f"target_fps = {p['target']}",
        # Lossless Scaling's Adaptive has no ceiling to set; MAKO's default
        "adaptive_max_multiplier = 3",
        # as in Lossless Scaling, Adaptive leaves the game's frame rate alone (MAKO's Steady Base Cap off)
        "adaptive_auto_base_fps_cap = false",
        f"flow_scale = {p['flow_scale'] / 100:.2f}",
        f"performance_mode = {'true' if p['performance'] else 'false'}",
        # Fixed: the plugin's limit. Adaptive: the target. Below it the game runs free, as in Lossless
        # Scaling; above it, where Lossless Scaling's capture skips the extra frames on Windows, the
        # layer sits in the game's own presents, so the game is held at the target instead of queuing.
        # With frame generation off the limit still holds the game while it is only scaled;
        # otherwise the game runs at its own frame rate.
        # With MangoHud in front, it holds the real frames (Fixed, scaling only) and MAKO's cap stays 0.
        f"base_fps_cap = {p['target'] if fg and adaptive else (0 if mangohud or not limit_applies(game) else p['limit'])}",
        *([f"frame_generation_compare = true # ls-deck-compare {appid}"] if compare else []),
        f"scaling_enabled = {'false' if p['scaling'] == 'off' else 'true'}",
        f"scaling_method = {_toml_str(SCALING_METHOD.get(p['scaling'], 'ls1'))}",
        f"scaling_factor = {(AUTO_SCALE_FACTOR if p['scale_mode'] == 'auto' else p['scale_factor']) / 100:.2f}",
        # never render above the screen: Auto means "up to the screen size"
        "scaling_supersampling = false",
        f"scaling_sharpness = {p['sharpness'] / 100:.2f}",
    ]
    return "\n".join(lines) + "\n"


class Store:
    def __init__(self):
        # games: {appid: {name, enabled, profile, changed, own, since}}. Every game has its own profile:
        # a game turned on for the first time takes the default profile when it starts, and that copy is
        # its own from then on. Until then own is False and profile follows the default profile.
        # default_profile: what the user changed in it; the rest are the plugin's own defaults, which
        # follow the screen.
        self.data = {"games": {}, "steam_auto": True, "default_profile": {}}
        # deleted while the game runs: written as off until it ends, so it stops at once
        self.leaving = {}
        # Compare (A/B): real frames only at the same limit, for the running session only
        self.compare = {}  # appid -> session start

    def compare_active(self, appid: str) -> bool:
        start = self.compare.get(appid)
        g = self.data["games"].get(appid)
        if not start or not g or not compare_possible(g):
            return False
        sess = _read_session(appid)
        return bool(sess and sess["start"] == start and _game_running(appid, sess))

    def load(self):
        try:
            with open(SETTINGS_PATH, "r", encoding="utf-8") as fh:
                raw = json.load(fh)
        except FileNotFoundError:
            return
        except Exception as err:  # noqa: BLE001
            decky.logger.error(f"settings.json unreadable, using defaults: {err}")
            return
        games = {}
        for appid, g in (raw.get("games") or {}).items():
            if not str(appid).isdigit() or not isinstance(g, dict):
                continue
            raw_profile = g.get("profile")
            if isinstance(raw_profile, dict) and "fg" not in raw_profile:
                # up to 1.1.0 turning a game on meant frame generation on: keep it that way
                raw_profile = {**raw_profile, "fg": "lsfg"}
            if isinstance(raw_profile, dict) and "limit" not in raw_profile and raw_profile.get("flow_scale") == 80:
                # the test build before 1.0.0 started Flow Scale at 80 %: move untouched profiles to 100 %
                raw_profile = {**raw_profile, "flow_scale": DEFAULT_PROFILE["flow_scale"]}
            changed = g.get("changed", 0)
            since = g.get("since", 0)
            games[str(appid)] = {
                "name": str(g.get("name") or "")[:200],
                "enabled": bool(g.get("enabled", True)),
                "profile": sanitize_profile(raw_profile),
                "changed": changed if isinstance(changed, (int, float)) else 0,
                # up to 1.7.4 every game had its own settings from the moment it was turned on
                "own": g.get("own", True) is not False,
                "since": since if isinstance(since, (int, float)) else 0,
            }
        self.data["games"] = games
        stored = raw.get("default_profile")
        if isinstance(stored, dict):
            clean = sanitize_profile({**default_profile(), **stored})
            self.data["default_profile"] = {k: clean[k] for k in stored if k in clean}
        # the plugin sets Steam's frame limit and refresh rate while frames are generated
        self.data["steam_auto"] = raw.get("steam_auto", True) is not False

    def save(self):
        _atomic_write(SETTINGS_PATH, json.dumps(self.data, indent=2, ensure_ascii=False).encode("utf-8"))
        self.write_config()

    def effective_profile(self, appid: str) -> dict:
        g = self.data["games"].get(appid)
        return g["profile"] if g else self.default_profile()

    def default_profile(self) -> dict:
        return sanitize_profile({**default_profile(), **self.data["default_profile"]})

    def set_default_profile(self, profile):
        """profile: the whole edited profile; None: back to the plugin's own defaults."""
        self.settle()  # games started meanwhile keep the default profile they started with
        base = default_profile()
        new = sanitize_profile(profile) if profile is not None else base
        self.data["default_profile"] = {k: v for k, v in new.items() if v != base[k]}
        self.settle()

    def settle(self) -> bool:
        """A game without its own profile that was started since it was turned on now has one: the
        default profile as it was then. The others follow the default profile."""
        changed = False
        for appid, g in self.data["games"].items():
            if g["own"]:
                continue
            sess = _read_session(appid)
            if g["enabled"] and sess and sess["on"] and sess["start"] >= int(g["since"]):
                g["own"] = changed = True
            elif g["profile"] != self.default_profile():
                g["profile"] = self.default_profile()
                changed = True
        return changed

    def turn_on(self, appid: str, name: str, enabled: bool, running: bool):
        """running: turned on in the running game, which takes the default profile at once."""
        games = self.data["games"]
        g = games.get(appid)
        if g is None:
            if not enabled:
                return
            g = games[appid] = {"name": "", "enabled": False, "profile": self.default_profile(), "changed": 0,
                                "own": False, "since": 0}
            old = self.leaving.pop(appid, None)
            if old:
                # deleted and turned on again in the same session: a restart only if the default
                # profile differs in something that is read at the game's start
                differs = any(old["profile"][k] != g["profile"][k] for k in RESTART_KEYS)
                g["changed"] = time.time() if differs else old["changed"]
        g["name"] = str(name or g["name"])[:200]
        if enabled and not g["enabled"]:
            g["since"] = int(time.time())
        g["enabled"] = bool(enabled)
        if enabled and running:
            g["own"] = True
        if not enabled:
            self.compare.pop(appid, None)
            if not g["own"]:
                del games[appid]  # never started: there is no profile to keep

    def delete(self, appid: str):
        """The game's profile is gone and the plugin is off for it."""
        g = self.data["games"].pop(appid, None)
        self.compare.pop(appid, None)
        if g and self._runs(appid):
            self.leaving[appid] = {**g, "enabled": False}

    @staticmethod
    def _runs(appid: str) -> bool:
        sess = _read_session(appid)
        return bool(sess and _game_running(appid, sess))

    def written_games(self) -> dict:
        """The games the configuration files are written for."""
        self.leaving = {a: g for a, g in self.leaving.items() if a not in self.data["games"] and self._runs(a)}
        return {**self.leaving, **self.data["games"]}

    def write_config(self):
        games = self.written_games()
        dll = find_lossless_dll()
        parts = [
            f"# Generated by {PLUGIN_NAME}. Edits are overwritten; use the plugin instead.",
            "version = 2",
            "",
            "[global]",
            "allow_fp16 = true",
        ]
        if dll:
            parts.append(f"dll = {_toml_str(dll)}")
        mango = mangohud_layer() is not None
        for appid, g in sorted(games.items()):
            parts += ["", profile_to_toml(appid, g, bool(dll), self.compare_active(appid), mango).rstrip("\n")]
            if mango:
                write_in_place(mangohud_conf_path(appid),
                               mangohud_conf_text(mangohud_limit(g), sanitize_profile(g["profile"])["limit_method"]))
        _write_if_changed(CONF_PATH, ("\n".join(parts) + "\n").encode("utf-8"))
        os.makedirs(GAMES_DIR, exist_ok=True)
        for appid, g in games.items():
            on = g["enabled"]
            _write_if_changed(os.path.join(GAMES_DIR, appid), b"1\n" if on else b"0\n")
            # the wrapper loads MangoHud in front of MAKO when this file names its settings
            marker = os.path.join(GAMES_DIR, appid + ".mangohud")
            if mango and on:
                _write_if_changed(marker, (mangohud_conf_path(appid) + "\n").encode("utf-8"))
            else:
                try:
                    os.remove(marker)
                except OSError:
                    pass
        for name in os.listdir(GAMES_DIR):
            if name.isdigit() and name not in games:
                _write_if_changed(os.path.join(GAMES_DIR, name), b"0\n")
        self.tell_others()

    def tell_others(self):
        """Decky LS's part of the shared status: where it generates frames and holds the real ones."""
        games = {}
        for appid, g in self.data["games"].items():
            if not g["enabled"]:
                continue
            p = g["profile"]
            fg = p["fg"] == "lsfg"
            compare = fg and self.compare_active(appid)
            adaptive = p["mode"] == "adaptive"
            limit = p["target"] if fg and adaptive else (p["limit"] if limit_applies(g) else 0)
            output = limit if compare or adaptive or not fg else limit * p["multiplier"]
            games[appid] = {"frame_generation": fg and not compare, "limit": limit, "output": output,
                            "scaling": p["scaling"] != "off"}
        try:
            shared_write("ls-deck", "Decky LS", games)
        except OSError as err:
            decky.logger.error(f"shared status: {err}")


WRAPPER_TEMPLATE = r"""#!/bin/sh
# ls-deck-run - generated by the __PLUGIN__ plugin.
# Steam launch option:  __WRAPPER__ <appid> %command%
# Starts the game through MAKO's launcher with this plugin's configuration, or unchanged.
GAMES_DIR='__GAMES_DIR__'
CONF='__CONF__'
LAUNCHER='__LAUNCHER__'
STATUS_DIR='__STATUS_DIR__'

appid="$1"
case "$appid" in
  ''|*[!0-9]*) appid=0 ;;   # called without an app id: keep every argument
  *) shift ;;
esac

if [ "$#" -eq 0 ]; then
  echo "ls-deck-run: no command given (the launch option must end in %command%)" >&2
  exit 1
fi

on=0
[ "$(cat "$GAMES_DIR/$appid" 2>/dev/null)" = 1 ] && [ -x "$LAUNCHER" ] && on=1

export __APPID_VAR__="$appid"
if mkdir -p "$STATUS_DIR" 2>/dev/null; then
  {
    echo "pid=$$"
    echo "start=$(date +%s)"
    echo "on=$on"
  } > "$STATUS_DIR/$appid.session" 2>/dev/null
fi

if [ "$on" != 1 ]; then
  exec "$@"
fi

# MangoHud's limiter holds the real frames: MAKO's launcher puts it in front of MAKO.
mango=0
mangoconf="$(cat "$GAMES_DIR/$appid.mangohud" 2>/dev/null)"
if [ -n "$mangoconf" ]; then
  mango=1
  export MANGOHUD=1 MAKO_MANGOHUD_REAL_FRAMES=1 MANGOHUD_CONFIGFILE="$mangoconf"
  unset DISABLE_MANGOHUD MANGOHUD_CONFIG
  echo "mangohud=1" >> "$STATUS_DIR/$appid.session" 2>/dev/null
elif [ "${MANGOHUD:-0}" = 1 ]; then
  # MangoHud requested from outside (e.g. Decky Mango Limiter): MAKO's launcher keeps it, in front
  export MAKO_MANGOHUD_REAL_FRAMES=1
fi

# a new session starts from the saved settings, never in Compare
if grep -q "# ls-deck-compare $appid\$" "$CONF" 2>/dev/null; then
  sed -i -e "s/^frame_generation_enabled = false # ls-deck-compare $appid\$/frame_generation_enabled = true/" \
    -e "/^frame_generation_compare = true # ls-deck-compare $appid\$/d" "$CONF" 2>/dev/null
fi

export MAKO_CONFIG="$CONF"
export MAKO_PROFILE_FALLBACK="$appid"
export MAKO_PRESENT_ACQUIRE_TIMEOUT_MS="${MAKO_PRESENT_ACQUIRE_TIMEOUT_MS:-50}"
# never two frame generators in one game: Decky Smooth Frames' layer (and afmf-linux) stay out
export SMOOTH_FRAMES_DISABLE=1 DISABLE_AFMF=1
# MAKO's per-second frame statistics for the live status; only slow presents above 250 ms are logged
export MAKO_PRESENT_DIAGNOSTICS="${MAKO_PRESENT_DIAGNOSTICS:-1}"
export MAKO_PRESENT_DIAGNOSTICS_THRESHOLD_MS="${MAKO_PRESENT_DIAGNOSTICS_THRESHOLD_MS:-250}"
# MAKO logs to stderr; a plain file (no pipe) cannot stall the game. The last three sessions' logs
# are kept (<appid>.prev.log, .prev2.log, .prev3.log).
[ -s "$STATUS_DIR/$appid.prev2.log" ] && mv -f "$STATUS_DIR/$appid.prev2.log" "$STATUS_DIR/$appid.prev3.log" 2>/dev/null
[ -s "$STATUS_DIR/$appid.prev.log" ] && mv -f "$STATUS_DIR/$appid.prev.log" "$STATUS_DIR/$appid.prev2.log" 2>/dev/null
[ -s "$STATUS_DIR/$appid.log" ] && mv -f "$STATUS_DIR/$appid.log" "$STATUS_DIR/$appid.prev.log" 2>/dev/null
: > "$STATUS_DIR/$appid.log" 2>/dev/null && exec 2>>"$STATUS_DIR/$appid.log"
exec "$LAUNCHER" "$@"
"""


def write_wrapper():
    script = (
        WRAPPER_TEMPLATE.replace("__PLUGIN__", PLUGIN_NAME)
        .replace("__WRAPPER__", WRAPPER_PATH)
        .replace("__GAMES_DIR__", GAMES_DIR)
        .replace("__CONF__", CONF_PATH)
        .replace("__LAUNCHER__", LAUNCHER)
        .replace("__STATUS_DIR__", STATUS_DIR)
        .replace("__APPID_VAR__", APPID_VAR)
    )
    _write_if_changed(WRAPPER_PATH, script.encode("utf-8"), mode=0o755)


# ---------------------------------------------------------------------------------------------
# engine install
# ---------------------------------------------------------------------------------------------

def _sha256_file(path: str):
    try:
        h = hashlib.sha256()
        with open(path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1 << 20), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def _bundle_files():
    for root, _dirs, files in os.walk(BUNDLE_DIR):
        for name in files:
            src = os.path.join(root, name)
            yield src, os.path.relpath(src, BUNDLE_DIR)


def install_engine() -> str:
    if not os.path.isfile(os.path.join(BUNDLE_DIR, "bin", "mako-launch")):
        raise RuntimeError(f"bundled engine missing: {BUNDLE_DIR}")
    for src, rel in _bundle_files():
        dst = os.path.join(ENGINE_DIR, rel)
        if _sha256_file(dst) == _sha256_file(src):
            continue
        with open(src, "rb") as fh:
            blob = fh.read()
        executable = rel.startswith("bin" + os.sep)
        _atomic_write(dst, blob, mode=0o755 if executable else 0o644)
    with open(os.path.join(BUNDLE_DIR, "VERSION"), "r") as fh:
        version = fh.read().strip()
    decky.logger.info(f"engine ready: MAKO Renderer {version} in {ENGINE_DIR}")
    return version


def engine_version():
    try:
        with open(os.path.join(ENGINE_DIR, "VERSION"), "r") as fh:
            return fh.read().strip()
    except OSError:
        return None


def remove_engine():
    shutil.rmtree(ENGINE_DIR, ignore_errors=True)


# ---------------------------------------------------------------------------------------------
# live status: the records MAKO's layer publishes for each running swapchain
# ---------------------------------------------------------------------------------------------

def _read_session(appid: str):
    try:
        with open(os.path.join(STATUS_DIR, appid + ".session"), "r", encoding="utf-8", errors="replace") as fh:
            data = dict(line.strip().split("=", 1) for line in fh if "=" in line)
        return {"pid": int(data.get("pid", "0")), "start": int(data.get("start", "0")), "on": data.get("on") == "1",
                "mangohud": data.get("mangohud") == "1"}
    except (OSError, ValueError):
        return None


def _env_has(pid: int, appid: str) -> bool:
    try:
        with open(f"/proc/{pid}/environ", "rb") as fh:
            return f"{APPID_VAR}={appid}".encode() in fh.read().split(b"\0")
    except OSError:
        return False


def _game_running(appid: str, sess) -> bool:
    """The wrapper's process (exec'd into the launcher, then Proton) or any of its descendants."""
    if sess and sess["pid"] > 1 and _env_has(sess["pid"], appid):
        return True
    try:
        pids = [int(p) for p in os.listdir("/proc") if p.isdigit()]
    except OSError:
        return False
    return any(_env_has(p, appid) for p in pids)


def _lock_held(path: str) -> bool:
    """MAKO holds an exclusive lock on <record>.lock for as long as the swapchain context lives."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_CLOEXEC)
    except OSError:
        return False
    try:
        fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
        fcntl.flock(fd, fcntl.LOCK_UN)
        return False
    except OSError:
        return True
    finally:
        os.close(fd)


def _runtime_records(appid: str, since: int):
    mine, unattributed = [], []
    try:
        names = os.listdir(RUNTIME_STATE_DIR)
    except OSError:
        return mine
    for name in names:
        if not name.endswith(".json"):
            continue
        path = os.path.join(RUNTIME_STATE_DIR, name)
        try:
            with open(path, "r", encoding="utf-8") as fh:
                rec = json.load(fh)
        except (OSError, ValueError):
            continue
        pid = rec.get("pid")
        if rec.get("role", "frame-generation") != "frame-generation" or not isinstance(pid, int):
            continue
        if not _lock_held(path + ".lock"):
            continue  # left over from a game that has ended
        if _env_has(pid, appid):
            if _is_helper_process(pid):
                continue  # Proton's helpers (explorer.exe, xalia.exe) do not draw the game
            mine.append(rec)
        elif not os.path.exists(f"/proc/{pid}") and rec.get("updated_unix_ms", 0) >= since * 1000:
            # the game may see other process ids (container): live and newer than this session
            unattributed.append(rec)
    return mine or unattributed


APP_PRESENT_RE = re.compile(
    r"operation=application-queue-present .*?pid=(\d+) .*?sample_end_monotonic_ms=(\d+) .*?calls=(\d+) "
    r".*?entry_interval_mean_ms=([\d.]+)"
)
PLAN_RE = re.compile(
    r"operation=adaptive-plan .*?base_fps=([\d.]+) target_fps=([\d.]+) generated=(\d+) max_generated=(\d+)"
    r".*?requested_interval_mean_ms=([\d.]+)"
)


FOCUS_RE = re.compile(r"operation=gamescope-focus .*?state=(\S+) .*?generation_suspended=(\d)")
# MAKO (this plugin's build) counts every start and stop of frame generation, whatever the reason;
# the count only grows, so a start between two looks is never missed (Plugin._align)
GENERATION_RE = re.compile(r"operation=generation-state active=(\d) sequence=(\d+) pid=(\d+)")
PROBLEM_RE = re.compile(r"MAKO.*\b(error|failed|unavailable)\b", re.I)
TAIL_BYTES = 128 * 1024


def _log_path(appid: str) -> str:
    return os.path.join(STATUS_DIR, appid + ".log")


def trim_log(appid: str):
    """The wrapper opened the log with O_APPEND: truncating lets the game write on at the new start."""
    try:
        if os.path.getsize(_log_path(appid)) > STATUS_LOG_MAX:
            os.truncate(_log_path(appid), 0)
    except OSError:
        pass


def _tail(path: str, seen: set) -> str:
    """The end of a log file; empty for anything else (pipe, terminal) and for a file already read."""
    try:
        st = os.stat(path)
        if not stat.S_ISREG(st.st_mode) or (st.st_dev, st.st_ino) in seen:
            return ""
        with open(path, "rb") as fh:
            fh.seek(max(0, st.st_size - TAIL_BYTES))
            text = fh.read(TAIL_BYTES).decode("utf-8", errors="replace")
    except OSError:
        return ""
    seen.add((st.st_dev, st.st_ino))
    return text


def _log_text(appid: str) -> str:
    """MAKO writes to the game's stderr, which the wrapper points at this plugin's log. Some games
    point it elsewhere once they run: native Unity games (Easy Red 2) at their own Player.log. So
    also the file that the drawing process has as its stderr now; that one is only read, never trimmed."""
    seen = set()
    texts = [_tail(_log_path(appid), seen)]
    sess = _read_session(appid)
    for rec in _runtime_records(appid, sess["start"]) if sess else []:
        if _env_has(rec["pid"], appid):
            texts.append(_tail(f"/proc/{rec['pid']}/fd/2", seen))
    return "\n".join(t for t in texts if t)


def _read_log(appid: str) -> dict:
    """Last problem line, the game's own present rate and the last adaptive plan from MAKO's log."""
    trim_log(appid)
    text = _log_text(appid)
    if not text:
        return {}
    out, presents, last_end = {}, {}, 0
    suspended = False  # MAKO pauses generation while the Steam menu (this panel too) has focus
    for line in text.splitlines():
        m = APP_PRESENT_RE.search(line)
        if m:
            last_end = max(last_end, int(m.group(2)))
            # one line per second and swapchain; the game's swapchain is the busiest one. While the
            # menu is open the numbers describe the paused state: keep the last ones from the game.
            if not suspended:
                presents[m.group(1)] = (int(m.group(2)), int(m.group(3)), float(m.group(4)))
            continue
        m = PLAN_RE.search(line)
        if m:
            # one per second: the real frame rate it plans for, the most generated frames it allows
            # per real frame right now, and the measured interval of the frames sent to the screen
            interval = float(m.group(5))
            if not suspended:
                out["plan"] = {
                    "base": float(m.group(1)),
                    "target": float(m.group(2)),
                    "max_generated": int(m.group(4)),
                    "output": 1000.0 / interval if interval > 0 else 0.0,
                }
            continue
        m = GENERATION_RE.search(line)
        if m:
            out["generation"] = (m.group(1) == "1", (int(m.group(3)), int(m.group(2))))
            continue
        m = FOCUS_RE.search(line)
        if m:
            suspended = m.group(2) == "1"
            continue
        if PROBLEM_RE.search(line) and "present diagnostics" not in line:
            out["problem"] = line.strip()[:240]
    out["suspended"] = suspended
    if presents:
        _end_ms, calls, interval = max(presents.values(), key=lambda v: (v[1], v[0]))
        out["real_fps"] = round(1000.0 / interval) if interval > 0 else 0
    if last_end:
        out["stats_age"] = time.monotonic() - last_end / 1000.0
    return out


def live_status(appid: str, changed: float = 0, compare: bool = False) -> dict:
    sess = _read_session(appid)
    if not sess or not _game_running(appid, sess):
        return {"state": "no_session"}
    age = max(0, int(time.time() - sess["start"]))
    # mangohud: MangoHud holds this session's real frames (in front of MAKO)
    base = {"age": age, "start": sess["start"], "mangohud": sess.get("mangohud", False)}
    if not sess["on"]:
        return {**base, "state": "off"}
    records = _runtime_records(appid, sess["start"])
    if not records:
        if age < 30:
            return {**base, "state": "starting"}
        return {**base, "state": "not_loaded", "problem": _read_log(appid).get("problem")}
    # the swapchain that generates frames, else the most recent one
    records.sort(key=lambda r: (bool(r.get("frame_generation_active")), r.get("updated_unix_ms", 0)))
    rec = records[-1]
    applied = rec.get("applied") if isinstance(rec.get("applied"), dict) else {}
    requested = rec.get("requested") if isinstance(rec.get("requested"), dict) else {}
    pending = rec.get("pending") if isinstance(rec.get("pending"), dict) else {}
    profile = applied or requested
    out = {
        **base,
        "model": profile.get("frame_generation_model"),
        "lsfg_model": str(applied.get("lsfg_model") or "").replace("lsfg-", "") or None,
        # LSFG 4.0 was chosen, but the engine could not start it and runs 3.1
        "lsfg_fallback": bool(applied.get("lsfg_model") == "lsfg-3.1" and requested.get("lsfg_model") == "lsfg-4.0"
                              and not pending.get("process_restart")),
        "adaptive": bool(profile.get("adaptive")),
        "multiplier": profile.get("multiplier"),
        "target": profile.get("target_fps"),
        "restart_needed": bool(pending.get("process_restart")) or changed > sess["start"] + 1,
        "phase": rec.get("phase"),
    }
    spatial = rec.get("spatial_scaling") if isinstance(rec.get("spatial_scaling"), dict) else {}
    if spatial.get("active"):
        out["scaling"] = {
            "active": True,
            "method": spatial.get("active_method"),
            "requested": spatial.get("requested_method"),
            "source": [spatial.get("source_width"), spatial.get("source_height")],
            "output": [spatial.get("presentation_width"), spatial.get("presentation_height")],
            "fallback": spatial.get("fallback_reason"),
        }
    elif profile.get("scaling_enabled"):
        # started with scaling, but MAKO keeps the game at its own size: say why
        out["scaling"] = {
            "active": False,
            "pending": age < 30 and not spatial.get("inactive_reason"),
            "reason": spatial.get("inactive_reason") or spatial.get("fallback_reason"),
        }
    if profile.get("frame_generation_provisioned") is False:
        # Frame Generation: Off for this session, scaling only
        return {**out, "state": "scaling_only" if (out.get("scaling") or {}).get("active") else "live_off"}
    unavailable = rec.get("frame_generation_unavailable")
    if unavailable:
        reason = unavailable.get("reason") if isinstance(unavailable, dict) else str(unavailable)
        return {**out, "state": "unavailable", "problem": reason}
    if out["model"] and out["model"] != "lossless-scaling":
        return {**out, "state": "wrong_model"}
    if rec.get("phase") == "failed":
        return {**out, "state": "failed", "problem": rec.get("reason")}
    if not requested.get("frame_generation_enabled", profile.get("frame_generation_enabled", True)):
        if compare:
            # Compare: real frames only, at the limit (Adaptive: up to its target)
            log = _read_log(appid)
            real = log.get("real_fps")
            out["limit"] = requested.get("base_fps_cap", profile.get("base_fps_cap"))
            if real is not None:
                out["real_fps"] = out["output_fps"] = real
                out["menu_pause"] = bool(log.get("suspended"))
            return {**out, "state": "compare"}
        return {**out, "state": "scaling_only" if (out.get("scaling") or {}).get("active") else "live_off"}
    if rec.get("frame_generation_active"):
        log = _read_log(appid)
        real = log.get("real_fps")
        if real is not None:
            if log.get("stats_age", 0) > 5:
                return {**out, "state": "stale"}
            out["real_fps"] = real
            out["menu_pause"] = bool(log.get("suspended"))
            plan = log.get("plan")
            if out["adaptive"] and plan:
                target = plan["target"] or out["target"] or 60
                out["output_fps"] = round(plan["output"])
                if plan["max_generated"] == 0:
                    # Adaptive generates nothing right now: either not needed or still settling
                    if real >= target * 0.95:
                        return {**out, "state": "at_target"}
                    return {**out, "state": "settling"}
                if plan["output"] < real + 1:
                    return {**out, "state": "at_target"}
            elif not out["adaptive"] and isinstance(out["multiplier"], int):
                out["output_fps"] = real * out["multiplier"]
        else:
            # no frame rate to show: the panel says why instead of leaving it out
            out["fps_missing"] = "menu" if log.get("suspended") else "starting" if age < 30 else "log"
        return {**out, "state": "active"}
    return {**out, "state": "preparing", "problem": rec.get("reason")}


# ---------------------------------------------------------------------------------------------
# plugin API (called from the frontend)
# ---------------------------------------------------------------------------------------------


# ---------------------------------------------------------------------------------------------
# Steam's frame limit and refresh rate while frames are generated: taken over 1:1 from Decky
# Mango Limiter 1.0.3 (same author, confirmed on the Deck). The frontend (src/steam.tsx) sets
# Steam's settings; the backend reads gamescope and sets the screen's refresh rate directly.
# ---------------------------------------------------------------------------------------------

def external_display():
    """True while an external display is connected (the Deck then shows games there)."""
    try:
        for name in os.listdir("/sys/class/drm"):
            if "-" not in name or "eDP" in name or "Writeback" in name:
                continue
            with open(os.path.join("/sys/class/drm", name, "status"), encoding="utf-8") as fh:
                if fh.read().strip() == "connected":
                    return True
    except OSError:
        pass
    return False


_x_env_cache = {"at": 0.0, "env": None}


def _x_env():
    """Cached for a minute (it scans /proc)."""
    if _x_env_cache["env"] is None or time.time() - _x_env_cache["at"] > 60:
        _x_env_cache["env"] = _x_env_scan()
        _x_env_cache["at"] = time.time()
    return _x_env_cache["env"]


def _x_env_scan():
    """DISPLAY and XAUTHORITY of the running Steam client: gamescope's X server lets only clients
    with its key reach the root window, and Decky's backend does not have them in its environment."""
    env = dict(os.environ, DISPLAY=":0", LD_LIBRARY_PATH="")
    try:
        pids = [p for p in os.listdir("/proc") if p.isdigit()]
    except OSError:
        return env
    for pid in pids:
        try:
            with open(f"/proc/{pid}/comm", encoding="utf-8") as fh:
                if fh.read().strip() != "steam":
                    continue
            with open(f"/proc/{pid}/environ", "rb") as fh:
                pairs = [kv.split(b"=", 1) for kv in fh.read().split(b"\0") if b"=" in kv]
        except OSError:
            continue
        found = {k.decode(errors="replace"): v.decode(errors="replace") for k, v in pairs}
        if found.get("DISPLAY"):
            # also gamescope's Wayland socket, for gamescopectl
            for key in ("DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "GAMESCOPE_WAYLAND_DISPLAY"):
                if found.get(key):
                    env[key] = found[key]
            break
    return env


def _xprop_root(atom):
    """A number from a property of gamescope's root window (None if not set or not readable)."""
    try:
        r = subprocess.run(["xprop", "-root", atom], capture_output=True, text=True, env=_x_env(), timeout=5)
    except (OSError, subprocess.TimeoutExpired):
        return None
    m = re.search(r"=\s*(\d+)", r.stdout)
    return int(m.group(1)) if r.returncode == 0 and m else None


_gs_last = {"hz": 0, "at": 0.0}


def enforce_gamescope(hz):
    """Makes the screen run at hz. Seen on the Deck: Steam took the refresh rate (its menu, its
    state), but gamescope kept the screen at the rate of Steam's last frame limit. gamescope does
    not take the screen's refresh rate from Steam's settings but from the "app refresh cycle" Steam
    hands it (gamescope's set_app_target_refresh_cycle: the highest refresh rate that is a multiple
    of it), and Steam did not hand it a new one. gamescope's own command for exactly that,
    debug_set_fps_limit, sets it directly (through gamescopectl, which comes with gamescope). Its
    frame cap then equals the refresh rate, at or above the frames on screen, so it never limits.
    Only when the screen runs at another rate; at most every 5 s for the same rate."""
    if not hz:
        return []
    output = _xprop_root("GAMESCOPE_DISPLAY_REFRESH_RATE_FEEDBACK")
    if output == hz:
        _gs_last["hz"] = hz
        return []
    if _gs_last["hz"] == hz and time.time() - _gs_last["at"] < 5:
        return []
    _gs_last.update(hz=hz, at=time.time())
    try:
        r = subprocess.run(["gamescopectl", "debug_set_fps_limit", str(int(hz))], capture_output=True, text=True,
                           env=_x_env(), timeout=5)
        out = (r.stdout + r.stderr).strip().replace("\n", " ")[:300]
        return [f"screen {output} Hz -> gamescopectl debug_set_fps_limit {hz} (exit {r.returncode}{': ' + out if out else ''})"]
    except (OSError, subprocess.TimeoutExpired) as e:
        return [f"gamescopectl failed: {e}"]


def gamescope_state():
    """What gamescope really does: the refresh rate Steam asked it for and its frame limit."""
    return {"refresh": _xprop_root("GAMESCOPE_DYNAMIC_REFRESH"), "fps_limit": _xprop_root("GAMESCOPE_FPS_LIMIT"),
            # the refresh rate the screen really runs at now (gamescope publishes it after a switch)
            "output": _xprop_root("GAMESCOPE_DISPLAY_REFRESH_RATE_FEEDBACK")}


class Plugin:
    store: Store

    async def _main(self):
        asyncio.get_running_loop().create_task(self._mangohud_flatpak_auto())
        self.store = Store()
        self.store.load()
        self.store.settle()
        self._lock = asyncio.Lock()
        self.engine_error = None
        try:
            install_engine()
        except Exception as err:  # noqa: BLE001
            self.engine_error = str(err)
            decky.logger.error(f"engine install failed: {err}")
        try:
            write_wrapper()
            self.store.save()
        except Exception as err:  # noqa: BLE001
            decky.logger.error(f"startup write failed: {err}")
        self._trimmer = asyncio.get_running_loop().create_task(self._trim_logs())
        self._telling = asyncio.get_running_loop().create_task(self._tell())
        self._aligning = asyncio.get_running_loop().create_task(self._align())
        decky.logger.info(f"{PLUGIN_NAME} ready")

    def _generating(self) -> dict:
        """{appid: (frame generation runs, (pid, MAKO's count of its starts and stops))} for every
        running game whose real frames MangoHud holds (Fixed mode with a limit), from the last such
        line in MAKO's log; None while there is none yet."""
        out = {}
        for appid, g in list(self.store.data["games"].items()):
            if mangohud_limit(g) <= 0 or g["profile"]["fg"] != "lsfg":
                continue
            sess = _read_session(appid)
            if not sess or not sess.get("mangohud") or not _game_running(appid, sess):
                continue
            out[appid] = _read_log(appid).get("generation")
        return out

    def _realign(self, appid: str, why: str = "frame generation started"):
        """The real frames lock onto the screen's refresh once more. MangoHud's limiter keeps its own
        clock, the screen its own; both drift apart slowly, and a real frame close to a refresh
        boundary lands now on one refresh, now on the next (an uneven graph for up to a minute,
        seen after the start and after a Steam menu). For a moment without MangoHud's limit only the
        presentation queue holds the game, which waits for the screen; MangoHud then reads its limit
        again and counts from a frame that was in step with the screen (its limiter starts anew on
        every reload)."""
        g = self.store.data["games"].get(appid)
        if not g:
            return
        limit = mangohud_limit(g)
        method = sanitize_profile(g["profile"])["limit_method"]
        # Only where the screen can hold the game: without VRR and with the screen running at exactly
        # the frames on screen (the Deck: 30 x 2 at 60 Hz). With VRR there is no refresh to lock
        # onto, and a screen running faster (Legion Go S: 30 x 2 at 120 Hz) lets the game run free
        # for that moment: seen in MAKO's log as 38-47 real frames instead of 30 and an uneven graph
        # for about 4 s after every start and every Steam menu.
        screen_fps = self._screen_fps(appid)
        if _xprop_root("GAMESCOPE_VRR_FEEDBACK") == 1:
            decky.logger.info(f"game {appid}: real frames not realigned, {why}: VRR in use")
            return
        hz = _xprop_root("GAMESCOPE_DISPLAY_REFRESH_RATE_FEEDBACK") or 0
        if not hz or not screen_fps or abs(hz - screen_fps) > 1:
            decky.logger.info(f"game {appid}: real frames not realigned, {why}: screen {hz or '?'} Hz, "
                              f"{screen_fps} FPS on screen (only when they are equal)")
            return
        path = mangohud_conf_path(appid)
        write_in_place(path, mangohud_conf_text(0, method))
        time.sleep(REALIGN_SECONDS)
        g = self.store.data["games"].get(appid) or g  # the limit may have changed meanwhile
        write_in_place(path, mangohud_conf_text(mangohud_limit(g), sanitize_profile(g["profile"])["limit_method"]))
        decky.logger.info(f"game {appid}: real frames realigned to the screen, {why} (limit {limit}, {method})")

    async def _align(self):
        """Every half second: whenever frame generation started, the real frames are realigned to
        the screen (see _realign), and once more 2 s later (REALIGN_AGAIN), when MAKO has warmed up
        again and gamescope has settled. MAKO counts every start and stop of frame generation (game
        start, a new swapchain, Frame Generation or Compare switched on, back from a Steam menu)
        and the count only grows: a higher count with generation running means it started since
        the last look, also when it was off for a moment only. Only then: never in the middle of
        playing (owner's decision)."""
        seen = {}  # appid -> (pid, count) last seen
        due = {}  # appid -> monotonic time of the second realign
        while True:
            await asyncio.sleep(0.5)
            try:
                now = await self._run(self._generating)
                t = time.monotonic()
                for appid in list(seen):
                    if appid not in now:  # game ended or no longer limited by MangoHud
                        del seen[appid]
                        due.pop(appid, None)
                for appid, state in now.items():
                    if state is None:  # no line yet, or the log was just trimmed: nothing changed
                        on, started = appid in due, False
                    else:
                        on, count = state
                        started = on and seen.get(appid) != count
                        seen[appid] = count
                    if started:
                        await self._run(self._realign, appid, "frame generation started")
                        due[appid] = t + REALIGN_AGAIN[0]
                    elif not on:
                        due.pop(appid, None)
                    elif appid in due and t >= due[appid]:
                        del due[appid]
                        await self._run(self._realign, appid, f"{REALIGN_AGAIN[0]:g} s after the start of frame generation")
            except Exception as err:  # noqa: BLE001
                decky.logger.error(f"realign: {err}")

    async def _trim_logs(self):
        # MAKO's statistics keep a running game's log growing, also while the panel is closed
        while True:
            await asyncio.sleep(30)
            for appid in list(self.store.data["games"]):
                await self._run(trim_log, appid)

    async def _tell(self):
        """Every 10 s: the shared status (the other plugins see Decky LS runs) and the files that decide
        what runs in which game."""
        while True:
            await asyncio.sleep(10)
            try:
                await self._run(self.store.write_config)
            except Exception as err:  # noqa: BLE001
                decky.logger.error(f"shared status: {err}")

    async def _unload(self):
        for name in ("_trimmer", "_telling", "_aligning"):
            task = getattr(self, name, None)
            if task:
                task.cancel()
        shared_remove("ls-deck")

    async def _uninstall(self):
        # Decky also calls this on updates (the old version is uninstalled before the new one
        # starts), so the settings stay. Only the engine goes; the new version installs it again.
        # Games that still have the launch option start normally: the wrapper then finds no launcher.
        shared_remove("ls-deck")
        try:
            remove_engine()
        except Exception as err:  # noqa: BLE001
            decky.logger.error(f"uninstall cleanup failed: {err}")

    # --- MangoHud for Flatpak apps (lumen-tools mangohud flatpak block)
    async def _mangohud_flatpak_auto(self):
        """Once after the plugin starts (when the network is likely up): the automatic check."""
        await asyncio.sleep(90)
        try:
            r = await asyncio.get_running_loop().run_in_executor(None, flatpak_mangohud_check)
            decky.logger.info("MangoHud for Flatpak apps: %s", r.get("text"))
        except Exception as err:  # noqa: BLE001
            decky.logger.error(f"MangoHud for Flatpak apps: {err}")

    async def mangohud_flatpak_state(self) -> dict:
        return flatpak_mangohud_state()

    async def check_mangohud_flatpak(self) -> dict:
        """The "Check now" button: checks at once."""
        r = await asyncio.get_running_loop().run_in_executor(None, lambda: flatpak_mangohud_check(force=True))
        decky.logger.info("MangoHud for Flatpak apps (checked by hand): %s", r.get("text"))
        return r

    async def _run(self, fn, *args):
        return await asyncio.get_running_loop().run_in_executor(None, fn, *args)

    async def get_status(self) -> dict:
        def status():
            dll = find_lossless_dll()
            return {
                "installed": os.access(LAUNCHER, os.X_OK) and engine_version() is not None,
                "engine_version": engine_version(),
                "wrapper": WRAPPER_PATH,
                "deck_model": DECK_MODEL,
                "display": display_info(),  # checked now: the display that shows the game
                "mangohud": mangohud_layer() is not None,
                "refresh": display_info()["max_hz"] or 60,
                "dll": dll,
                "lsfg40": has_lsfg40(dll),
            }
        st = await self._run(status)
        st["error"] = self.engine_error
        if st["dll"]:
            # the library may have moved since the last save (e.g. installed in the meantime)
            await self._run(self.store.write_config)
        return st

    async def repair_engine(self) -> dict:
        async with self._lock:
            try:
                await self._run(install_engine)
                self.engine_error = None
                return {"ok": True}
            except Exception as err:  # noqa: BLE001
                self.engine_error = str(err)
                return {"ok": False, "error": str(err)}

    def _game_view(self, appid: str) -> dict:
        g = self.store.data["games"].get(appid)
        return {"appid": appid, "enabled": bool(g and g["enabled"]), "own": bool(g and g["own"]),
                "profile": self.store.effective_profile(appid),
                "compare": self.store.compare_active(appid)}

    async def set_compare(self, appid, on: bool) -> dict:
        """Compare (A/B): real frames only at the frame rate limit, for the running session."""
        appid = valid_appid(appid)
        if on:
            g = self.store.data["games"].get(appid)
            sess = _read_session(appid)
            if not g or not compare_possible(g):
                raise ValueError("Compare needs frame generation and a frame rate limit")
            if not sess or not sess["on"] or not _game_running(appid, sess):
                raise ValueError("start the game with Decky LS first")
            self.store.compare[appid] = sess["start"]
        else:
            self.store.compare.pop(appid, None)
        await self._run(self.store.write_config)
        return self._game_view(appid)

    async def installed_games(self) -> list:
        """The installed Steam games, for "Manually activate for game"."""
        return await self._run(installed_games)

    async def game_check(self, appid) -> dict:
        """Before a game is turned on from the list: whether it uses anti-cheat (for a notice)."""
        appid = valid_appid(appid)
        return {"anti_cheat": await self._run(has_anti_cheat, appid)}

    async def mango_limits(self, appid) -> bool:
        """Whether Decky Mango Limiter limits this game now (its shared status). Its launch option
        alone does not say so: it stays when the limit is turned off in the running game."""
        appid = valid_appid(appid)
        return any(e.get("plugin") == "mango-limiter" and (e.get("limit") or 0) > 0
                   for e in await self._run(shared_game, "ls-deck", appid))

    async def get_game(self, appid) -> dict:
        if self.store.settle():
            await self._run(self.store.save)
        return self._game_view(valid_appid(appid))

    async def set_game_enabled(self, appid, name: str, enabled: bool, running: bool = False) -> dict:
        """running: switched in the running game (its panel), not in the list before its start."""
        appid = valid_appid(appid)
        self.store.settle()
        self.store.turn_on(appid, name, bool(enabled), bool(running))
        await self._run(self.store.save)
        return self._game_view(appid)

    async def get_default_profile(self) -> dict:
        return self.store.default_profile()

    async def set_default_profile(self, profile) -> dict:
        """The profile a game without its own takes when it starts. None: the plugin's defaults."""
        self.store.set_default_profile(profile)
        await self._run(self.store.save)
        return self.store.default_profile()

    async def set_game_profile(self, appid, profile: dict) -> dict:
        appid = valid_appid(appid)
        g = self.store.data["games"].get(appid)
        if g is None:
            raise ValueError("game is not enabled")
        new = sanitize_profile(profile)
        if new != g["profile"]:
            if any(new[k] != g["profile"][k] for k in RESTART_KEYS):
                g["changed"] = time.time()
            g["profile"] = new
            g["own"] = True
            if not compare_possible(g):
                self.store.compare.pop(appid, None)  # nothing left to compare against
            await self._run(self.store.save)
        return self._game_view(appid)

    async def delete_game(self, appid) -> dict:
        """Deletes the game's profile and turns the plugin off for it."""
        appid = valid_appid(appid)
        self.store.delete(appid)
        await self._run(self.store.save)
        return self._game_view(appid)

    async def list_games(self) -> list:
        if self.store.settle():
            await self._run(self.store.save)
        games = [
            {"appid": a, "name": g["name"], "enabled": g["enabled"], "own": g["own"]}
            for a, g in sorted(self.store.data["games"].items(), key=lambda kv: kv[1]["name"].lower())
        ]
        # games whose launch options in Steam still call the wrapper, also if the plugin's list
        # lost them: "Delete all game profiles" cleans them up too
        known = {g["appid"] for g in games}
        for appid in await self._run(games_with_launch_option_part, "ls-deck-run"):
            if appid not in known:
                games.append({"appid": appid, "name": "", "enabled": True, "own": False})
        return games

    # --- Steam's frame limit and refresh rate, set by the frontend to fit the frames on screen
    async def log(self, message: str) -> None:
        """A line from the frontend in the plugin's log."""
        decky.logger.info("frontend: %s", str(message)[:2000])

    async def get_steam_auto(self) -> bool:
        return self.store.data.get("steam_auto", True)

    async def set_steam_auto(self, on: bool) -> bool:
        self.store.data["steam_auto"] = bool(on)
        await self._run(self.store.save)
        return self.store.data["steam_auto"]

    async def steam_target(self, appid: str) -> dict:
        """What Steam's Performance settings should do for the running game: the frames per second
        on screen there (0: no frame generation running, or no limit), whether the frontend may set
        them, and whether an external display is in use (its refresh rates are left alone)."""
        appid = valid_appid(appid)
        return {"limit": await self._run(self._screen_fps, appid), "auto": self.store.data.get("steam_auto", True),
                "external": await self._run(external_display)}

    async def gamescope_state(self) -> dict:
        return await self._run(gamescope_state)

    async def enforce_gamescope(self, hz: int) -> list:
        done = await self._run(enforce_gamescope, int(hz or 0))
        if done:
            decky.logger.info("gamescope set: %s", ", ".join(done))
        return done

    def _screen_fps(self, appid: str) -> int:
        """Frames per second on screen while Decky LS limits the running game: the limit x
        multiplier (Fixed), the target (Adaptive), the limit alone in Compare and with scaling only
        (as in the shared status). 0 without a limit."""
        g = self.store.data["games"].get(appid)
        if not g or not g["enabled"]:
            return 0
        p = g["profile"]
        if p["fg"] != "lsfg":
            # scaling only: the plugin's limit holds the game, so Steam's limit goes off as well
            limit = mangohud_limit(g)
            if limit <= 0:
                return 0
            sess = _read_session(appid)
            if not sess or not sess["on"] or not _game_running(appid, sess):
                return 0
            return limit
        adaptive = p["mode"] == "adaptive"
        limit = p["target"] if adaptive else p["limit"]
        if limit <= 0:
            return 0
        sess = _read_session(appid)
        if not sess or not sess["on"] or not _game_running(appid, sess):
            return 0
        return limit if adaptive or self.store.compare_active(appid) else limit * p["multiplier"]

    async def get_live_status(self, appid) -> dict:
        appid = valid_appid(appid)
        try:
            g = self.store.data["games"].get(appid) or {}
            st = await self._run(live_status, appid, g.get("changed", 0), self.store.compare_active(appid))
            st["anti_cheat"] = await self._run(has_anti_cheat, appid)
            st["external"] = await self._run(external_display)
            # Decky Glass' shader in this game (it also runs on every generated frame)
            st["shader"] = next((g.get("shader") for g in await self._run(shared_game, "ls-deck", appid)
                                 if g.get("plugin") == "deckglass" and g.get("shader")), "")
            return st
        except Exception as err:  # noqa: BLE001
            decky.logger.error(f"live status failed: {err}")
            return {"state": "error", "problem": str(err)}
