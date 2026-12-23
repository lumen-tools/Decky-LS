# Decky LS

*Formerly LS Deck.* Updating from LS Deck keeps everything: it is the same plugin under a new name.

Lossless Scaling frame generation (LSFG 4.0 and 3.1) and scaling on SteamOS devices (Steam Deck, Legion Go S, Steam Machine …), as a Decky plugin, with the
settings of Lossless Scaling's *Frame Generation* and *Scaling* panels and nothing else. Frame
generation and scaling work on their own or together.

You need your own copy of [Lossless Scaling](https://store.steampowered.com/app/993090/Lossless_Scaling/)
from Steam for LSFG and LS1. It only has to be installed, not started: the plugin uses the models in its
`Lossless.dll`. Nothing of Lossless Scaling ships with this plugin. FSR scaling works without it.

> **Not affiliated with or endorsed by Lossless Scaling (THS), AMD, Valve or the MAKO project.**
> "Lossless Scaling", "AMD", "FidelityFX", "FSR", "Steam" and "Steam Deck" are trademarks of their owners.

## Use

1. Install the plugin (Decky → Settings → Developer → *Install plugin from ZIP*).
2. Start a game, open the plugin and switch **Lossless Scaling** on.
3. Restart the game once. Turning a game on only prepares it: switch on *Frame Generation* and/or
   *Scaling* below, both start off. From then on the toggle,
   frame generation and most settings switch instantly while the game runs.

Or turn a game on before you start it: **Manually activate for game** opens a list of the installed
games (Steam and non-Steam, the most recently played first, with a search). Switch the game on there;
it then needs no restart and runs with your default profile. The settings appear as usual once the game runs.

**OpenGL games** are not supported: the frame generation layer works only with games that draw with
Vulkan (Proton turns DirectX 9 to 12 into Vulkan, so most Windows games work). For an OpenGL game,
switch its renderer in its graphics menu if it has one; Unity games often take `-force-d3d11` or
`-force-vulkan` after `%command%` in their launch options. Decky Mango Limiter can still limit OpenGL
games.

Under the toggle you see the game, whether frame generation and scaling are really active, the frame
rates and the resolutions.

## Default profile and game profiles

While no game runs, the panel shows the **default profile**. A game without its own profile takes a copy of it when it
starts, and from then on that copy is the game's own profile: changes made in the game stay there, and later changes to the
default profile do not touch it. LSFG 3.1 is the version in it until you
choose LSFG 4.0 there.

- **Turning a game off** keeps its profile.
- **Delete game profile** (in the running game, or in the list under *Manually activate for game*) deletes one game's
  settings and launch option and turns Decky LS off for it, at once also in a running game (scaling stays on until
  the game restarts). Turned on again,
  the game starts from the default profile.
- **Delete all game profiles** does this for every game. The default profile stays; *Reset default profile* sets it back.

## Settings

### Frame Generation

As in Lossless Scaling's *Frame Generation* panel:

| Setting | Default | |
|---|---|---|
| Type | Off | *Off*, *LSFG 4.0* or *LSFG 3.1*, see below. Off switches instantly while the game runs; another LSFG version needs a game restart. With Off the game runs untouched and without a frame limit. |
| Compare | off | A/B while the game runs: real frames only, still at the limit (Fixed) or up to the target (Adaptive). Off again at the next game start. |
| Mode | Fixed | *Fixed* multiplies the frame rate; *Adaptive* generates as many frames as needed to reach a target |
| Multiplier | ×2 | Fixed mode: ×2, ×3 or ×4 |
| Target | the display's highest refresh rate (e.g. 60 Deck LCD, 90 Deck OLED, 120 on a 120 Hz screen) | Adaptive mode: frames per second on screen |
| Flow Scale | 100 % | resolution of the motion estimation; full resolution |
| Performance | on | LSFG 3.1 only: the lighter model, recommended on handhelds |
| Frame Rate Limit | refresh rate ÷ multiplier (e.g. 30 Deck LCD, 45 Deck OLED, 60 at 120 Hz) | Fixed mode only, not in Lossless Scaling: limits the game's real frames, see below |

**LSFG 4.0 or LSFG 3.1:** LSFG 4.0 is Lossless Scaling's newest model. It needs Lossless Scaling 3.3 or newer
from Steam's normal version (no beta branch); if it cannot start, LSFG 3.1 runs and the status says so. It has no
Performance variant and needs more GPU time than LSFG 3.1 with *Performance*, so LSFG 3.1 stays the default and is the
better fit where the GPU is already busy. If LSFG 4.0 is uneven or costs too much, lower *Flow Scale* or the base frame
rate limit first. LSFG 4.0's support comes from MAKO's unofficial port.

With VRR, a generated image is shown the moment the GPU has finished it. The engine therefore checks with LSFG 4.0
whether the images are ready in time and, if they often are not, shows all frames slightly later (at most half the
time between two frames on screen), so the spacing stays even.

**Frame Rate Limit:** in *Fixed* mode the plugin holds the game's real frames: on a screen without VRR
real frames × multiplier should match the refresh rate (30 × 2 = 60 on the Deck LCD, 45 × 2 = 90 on the Deck OLED).
More real frames than that only pile up in front of the screen and add latency. *Adaptive* lets the game run
free below the target and fills in frames up to it, as Lossless Scaling does; a game that runs faster is held
at the target, so frames cannot pile up.

On/off, the frame rate and the **Method**. With MangoHud installed (SteamOS has it), **MangoHud's limiter**
holds the real frames in Fixed mode: *Early* (smoothest frame times) or *Late* (lowest latency). MAKO's
launcher loads MangoHud in front of MAKO (its `MAKO_MANGOHUD_REAL_FRAMES` mode), so MangoHud only ever sees
the real frames, and MAKO's own limit stays off. Changes apply while the game runs (MangoHud re-reads its
settings file). If `~/.config/mako-render/mangohud.conf` exists, MAKO's launcher uses that file instead, so
remove it. Without MangoHud, MAKO's own pacer holds the real frames: an absolute schedule with a precise
wake-up, lined up with the display's refreshes. Adaptive keeps MAKO's target as before.

**Steam's frame limit and refresh rate are set for you** (*Set Steam's refresh rate*, on by default). Steam's
frame limit counts the frames on screen, generated ones included, so it would cut frame generation and work
against the plugin's limit. While frames are generated, the plugin turns on *Disable Frame Limit* (… →
Performance) and sets the refresh rate that fits the frames on screen: real frames × multiplier in Fixed
(e.g. 60 Hz for 30 × 2 = 60 FPS), the target in Adaptive, the real frames in Compare. It works on the built-in
screen of the device; when the game ends, Steam's settings go back to what they were.
The Base FPS and Target sliders only offer values that fit the screen, like Steam's own slider. With *Set Steam's refresh rate* off, the plugin still keeps Steam's frame limit off, only the refresh rate is then yours to set.
With VRR on in Steam the switch is greyed out: the screen follows the frame rate by itself, Steam's frame limit is
turned off and a built-in screen stays at its highest refresh rate. External displays without VRR are left alone (a
box names the rates that fit). Same code as Decky Mango Limiter.

| You use | Limit with | Steam's frame limit |
|---|---|---|
| Frame generation, with or without scaling | the plugin's limit (*Frame Rate Limit*; Adaptive: *Target*) | off |
| A/B: real frames against frame generation | *Compare* | off |
| Scaling only (or nothing) | Steam's frame limit | as you like |

**Games with anti-cheat get a notice** (EasyAntiCheat, BattlEye and others, found by their files in the
game's folder): a yellow box under the toggle, and a message when you turn such a game on in the list.
Nothing is blocked: Decky LS runs in them at your own risk, as an anti-cheat could take frame generation for a
cheat, above all in online games.

**With the other lumen-tools plugins:** Decky Smooth Frames and Decky Glass tell each other what they do in which
game (`~/.local/share/lumen-tools/deck`). Decky LS and Smooth Frames are never on in the same game; with a
Decky Glass shader in the game, both plugins point out that the shader also runs on the generated frames.

### Scaling

As in Lossless Scaling's *Scaling* panel:

| Setting | Default | |
|---|---|---|
| Type | Off | *LS1* or *LS1 Performance* (Lossless Scaling's scaler) or *FSR* (AMD FidelityFX Super Resolution 1, both passes: EASU and RCAS). Lower the resolution in the game's settings; the scaler brings it up, before frame generation. |
| Scaling mode | Auto | *Auto* scales up to the screen size (at most 2×, aspect ratio kept) and follows resolution changes in the game; *Custom* uses the factor |
| Factor | 1.5 | *Custom* only: 1.0–2.0 in 0.05 steps, the game's resolution × factor, at most the screen size |
| Sharpness | 90 % | |

Turning scaling on or off and changing the mode or factor need a game restart; type and sharpness apply
live. Set Steam's *Game Resolution* (game properties) to the screen's maximum. If LS1 cannot be loaded, FSR
scales instead and the status says so.

Everything else Lossless Scaling offers (capture, cursor, cropping, render and GPU options) has no meaning
on SteamOS or is set automatically.

## Recommended settings

It depends on your screen:

| Your screen | What to set |
|---|---|
| **No VRR** (e.g. Steam Deck) | Nothing else. The plugin sets the refresh rate that fits (e.g. 60 Hz for 30 → 60 FPS), and the sliders only offer frame rates that fit the screen. |
| **VRR on** (e.g. ROG Ally, Legion Go, an external VRR monitor) | Turn on VRR in Steam (… → Performance). Any limit works; keep the frames on screen below the screen's highest refresh rate. |
| **VRR off on purpose** (V-Sync instead) | As on the Deck: the frames on screen must fit the refresh rate exactly (e.g. 60 FPS at 120 Hz, 120 FPS at 240 Hz). On the built-in screen the plugin sets the refresh rate; on an external display set it yourself in Steam, the plugin shows which ones fit. |

In every case:

- **In-game V-Sync off.** On SteamOS, Gamescope already shows every frame without tearing; V-Sync in the game only adds latency.
- **In-game frame limit off.** The plugin (or MangoHud) holds the real frames; two limiters work against each other.
- **"Allow Tearing" off** in Steam (… → Performance).
- **Steam's frame limit:** off while frames are generated (the plugin turns it off for you). With frame generation off (scaling only, or nothing), use Steam's frame limit.

## How it works

The Vulkan part is the [MAKO Renderer](https://github.com/eugeniosegala/MAKO) layer (GPL-3.0-or-later),
which loads LSFG and LS1 from your Lossless Scaling installation. The plugin builds it from source with five
changes: LSFG 4.0 support is taken from MAKO Renderer 5.9.0 (only the model part, not its frame scheduler), MAKO's own scaler is replaced by AMD FidelityFX Super Resolution 1, Steam's frame limit works
while scaling, *Compare* keeps the limit while frame generation is off, and the real frames are paced by
lumen-tools' frame pacer (MIT, `src/steadyframe/` in the patch)
(`patches/mako-5.0.0-fsr1.patch`, `scripts/build-engine.sh`). MAKO's own frame generation model and its
UI are not included. It is installed into `~/.local/share/ls-deck` and only loaded for games where you
switch it on, through the launch option the plugin sets:

```
~/.local/share/ls-deck/ls-deck-run <appid> %command%
```

Use only one frame generation tool per game (not together with Decky Smooth Frames, MAKO or lsfg-vk on
the same game).

## Flatpak apps (e.g. RetroDECK)

Games that run inside a Flatpak app (RetroDECK, Heroic, …) only get MangoHud from Flathub's MangoHud extension, one
version per Flatpak runtime (24.08, 25.08, …), and Flatpak does not install it with the apps. The plugin takes care
of it automatically: when it starts, it installs or updates MangoHud for every runtime version your Flatpak apps use and
removes versions nothing uses any more. If no Flatpak app needs MangoHud, the newest version stays installed
for apps installed later and the others are removed. All of this happens in your own Flatpak installation (`--user`), which the plugin may change without a password; Flatpak apps installed system-wide use it too. MangoHud versions installed system-wide are left as they are. Nothing else is touched. **Check now** (in the panel, under *MangoHud for Flatpak
apps*) does the same at once and shows below what it did. Decky Mango Limiter, Decky LS and Decky Smooth Frames all do
this; one check is enough for all of them.

By hand, in the desktop mode's terminal:

```
need=$(flatpak list --runtime --columns=application,branch | awk '$1=="org.freedesktop.Platform.GL.default"{sub(/-?extra$/,"",$2); print $2}' | sort -u)
have=$(flatpak list --user --runtime --columns=application,branch | awk '$1=="org.freedesktop.Platform.VulkanLayer.MangoHud"{print $2}' | sort -u)
flatpak remote-add --user --if-not-exists flathub https://dl.flathub.org/repo/flathub.flatpakrepo
for v in $need; do flatpak remote-info --user flathub org.freedesktop.Platform.VulkanLayer.MangoHud//$v >/dev/null 2>&1 && flatpak install --user -y --or-update flathub org.freedesktop.Platform.VulkanLayer.MangoHud//$v; done
for v in $have; do echo "$need" | grep -qx "$v" || flatpak uninstall --user -y org.freedesktop.Platform.VulkanLayer.MangoHud//$v; done
```

In Flatpak apps this covers MangoHud's limit of the real frames; whether frame generation reaches into a Flatpak has not been tested.

## Uninstalling

Press **Delete all game profiles** first: it removes the launch options. Then uninstall the plugin in Decky.

## Building

```
./scripts/release.sh   # builds the engine and the frontend → release/Decky-LS.zip
```

Needs git, curl, xz, Python 3, glslangValidator, CMake, Ninja, a C++20 compiler with 32-bit support
(e.g. `g++-multilib`), X11/XCB headers, Node.js and pnpm.

## Credits

- [MAKO Renderer](https://github.com/eugeniosegala/MAKO) by Eugenio Segala and contributors, built on
  PancakeTAS's [lsfg-vk](https://github.com/PancakeTAS/lsfg-vk) – the engine (GPL-3.0-or-later)
- [Lossless Scaling](https://store.steampowered.com/app/993090/Lossless_Scaling/) by THS – LSFG and LS1
  (not included; your own copy is used)
- [SPIRV-Tools](https://github.com/KhronosGroup/SPIRV-Tools) and SPIRV-Headers – The Khronos Group (Apache-2.0, MIT)
- AMD FidelityFX Super Resolution 1 – Advanced Micro Devices, Inc. (MIT)
- Frame pacer – lumen-tools (MIT)
- [Decky Loader](https://github.com/SteamDeckHomebrew/decky-loader), its plugin template and
  `@decky/api` – Steam Deck Homebrew
- [Decky LSFG-VK](https://github.com/xXJSONDeruloXx/decky-lsfg-vk) by Kurt Himebauch – how the list of
  installed games is found (BSD-3-Clause)
- [React Icons](https://github.com/react-icons/react-icons) with Google's Material Design icons

## License

The plugin's own code is BSD-3-Clause, see [LICENSE](LICENSE). The bundled engine (`bin/engine`) is a
modified MAKO Renderer and stays under **GPL-3.0-or-later**; its source is MAKO's `render-v5.0.0` tag (LSFG 4.0 parts from `render-v5.9.0`) plus
`patches/mako-5.0.0-fsr1.patch` in this repository. Third-party notices in [THIRD_PARTY.md](THIRD_PARTY.md), licence texts in `licenses/`.
