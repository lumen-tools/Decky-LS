# Third-party components

## MAKO Renderer 5.0.0 (bundled in `bin/engine`, modified)

- Project: https://github.com/eugeniosegala/MAKO
- License: GPL-3.0-or-later, with the third-party notices of the MAKO project
  (`bin/engine/licenses/MAKO-LICENSE.md`, `bin/engine/licenses/MAKO-THIRD_PARTY_NOTICES.md`)
- Modified by lumen-tools, 2026: MAKO Scaler's reconstruction is replaced by AMD FidelityFX Super
  Resolution 1 in two passes (EASU, then RCAS); Steam's frame limit (a longer refresh cycle or a
  lowered display refresh) is held for the game while MAKO keeps it off Gamescope's WSI layer, and
  reported in the log when `MAKO_REPORT_REFRESH_CYCLE=1` is set; and a `frame_generation_compare` setting keeps the base frame
  rate limit while frame generation is off. Since Decky LS 1.7.3 the frame generation backend
  (`engine/mako-backend`) and the helpers it needs come from MAKO Renderer 5.9.0 (tag `render-v5.9.0`, commit
  `45ce953900bf34aab588b996b9c43ec20eeb3799`), which adds LSFG 4.0. The complete change is
  `patches/mako-5.0.0-fsr1.patch` (also shipped as `bin/engine/licenses/mako-5.0.0-fsr1.patch`).
- Files: `libmako-render.so` (64- and 32-bit), built from source by `scripts/build-engine.sh`;
  `mako-launch` and the Vulkan layer manifests unmodified from the release archive
  `MAKO-Renderer-v5.0.0-linux.tar.xz`
  (SHA-256 `c59eda9681aab614474fc74a99194fe6445190fcea500eed89367e09b299fb9f`).
- MAKO Renderer descends from PancakeTAS's lsfg-vk version 2 (GPL-3.0-or-later,
  https://github.com/PancakeTAS/lsfg-vk); the copyright in those parts remains with the lsfg-vk
  authors. MAKO's notices list all incorporated work (lsfg-vk, toml++, a UTF-8 decoder by Bjoern
  Hoehrmann, Steam Deck Homebrew components) in `bin/engine/licenses/MAKO-LICENSE.md`.
- Corresponding source: MAKO's tag `render-v5.0.0` (commit
  `61f9dc4dca37bdd46bf3c7d0c833ee5301bc8e9b`) plus the patch above.

## SPIRV-Tools and SPIRV-Headers (linked into the layer)

The layer converts Lossless Scaling's shaders at runtime with the Khronos Group's SPIRV-Tools
(https://github.com/KhronosGroup/SPIRV-Tools, commit `33e02568181e3312f49a3cf33df470bf96ef293a`, Apache License 2.0)
and SPIRV-Headers (https://github.com/KhronosGroup/SPIRV-Headers, commit
`2a611a970fdbc41ac2e3e328802aed9985352dca`), both unmodified. Licence texts:
`bin/engine/licenses/SPIRV-Tools-LICENSE.txt` and `SPIRV-Headers-LICENSE.txt`.

## MangoHud (used, not bundled)

The real frames are held by [MangoHud](https://github.com/flightlessmango/MangoHud)'s frame limiter
(MIT License) when MangoHud is installed on the system (SteamOS ships it). The plugin only writes
MangoHud's settings (`fps_limit`, `fps_limit_method`, `no_display`) and sets `MANGOHUD=1`; MangoHud
itself is not part of the plugin.

## lumen-tools' frame pacer (in the bundled layer)

The real frames are paced by lumen-tools' own frame pacer (`pacer.hpp` and `vblank.hpp`, copied into the patch as
`engine/mako-render/src/steadyframe/`; the same pacer in Decky Smooth Frames and Decky LS). It may be used under the MIT
License; the licence text is in the patch (`src/steadyframe/LICENSE-MIT`).

- Frame pacer: MIT License, Copyright (c) 2026 lumen-tools

## AMD FidelityFX Super Resolution 1

`ffx_a.h` and `ffx_fsr1.h` (FSR 1 v1.20210629) are included in the patch above: MIT License,
Copyright (c) 2021 Advanced Micro Devices, Inc. (`bin/engine/licenses/AMD-FSR1-LICENSE.txt`).
AMD, FidelityFX and FSR are trademarks of Advanced Micro Devices, Inc.; this plugin is not affiliated
with or endorsed by AMD.

## Lossless Scaling

Not included. The LSFG and LS1 models are loaded at runtime from the user's own installation of
Lossless Scaling (THS) from Steam. Users are responsible for complying with the terms of their copy.

## Decky plugin template

The plugin started from Steam Deck Homebrew's decky-plugin-template
(https://github.com/SteamDeckHomebrew/decky-plugin-template; `decky.pyi`, the build setup):
BSD 3-Clause License, Copyright (c) 2022-2024, Steam Deck Homebrew. The notice is kept in `LICENSE`.

## Frontend (`dist/index.js`)

Built with the Decky plugin tooling. Parts of two libraries are bundled into the unminified
`dist/index.js`; their licence texts ship in `licenses/`:

- **@decky/api** (Steam Deck Homebrew), the small loader interface: GNU Lesser General Public
  License 2.1 (`licenses/LGPL-2.1.txt`). Source: https://github.com/SteamDeckHomebrew/loader-api.
  It is bundled unmodified and can be replaced in the readable bundle.
- **React Icons** (Copyright 2018 kamijin_fanta), MIT License (`licenses/react-icons-LICENSE.txt`).
  Source: https://github.com/react-icons/react-icons.
- The icon **`MdAutoAwesomeMotion`** is from Google's **Material Design icons**, Copyright Google LLC, Apache
  License 2.0 (`licenses/Apache-2.0.txt`). Source: https://github.com/google/material-design-icons.

**@decky/ui** is not bundled: Decky Loader provides it at runtime.

## Decky LSFG-VK (approach adapted)

How *Manually activate for game* finds the installed games (Steam games from the appmanifest files
of every Steam library, without Proton, the Steam Linux Runtimes and other tools; non-Steam games from
Steam's shortcuts) is adapted from Decky LSFG-VK
(https://github.com/xXJSONDeruloXx/decky-lsfg-vk), in `main.py` ("lumen-tools installed games") and
`src/games.tsx`: BSD 3-Clause License, Copyright (c) 2025, Kurt Himebauch (JSON Derulo). The licence
text is in `licenses/decky-lsfg-vk-LICENSE.txt`.
