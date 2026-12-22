// MangoHud for Flatpak apps (e.g. RetroDECK): the plugin keeps Flathub's MangoHud extension
// installed and up to date for every runtime version the installed Flatpaks use (backend:
// "lumen-tools mangohud flatpak" block), always automatically when it starts. "Check now" runs
// the same at once; the result is shown below it. Same file in all lumen-tools Decky plugins.
import { PanelSection, PanelSectionRow } from "@decky/ui";
import { ButtonItem } from "./menufocus";
import { callable } from "@decky/api";
import { useEffect, useRef, useState } from "react";

interface FlatpakState {
  time: number; // seconds since 1970 of the last check, 0 if none yet
  state: string; // ok, changed, offline, error
  text: string; // the result, in words
}

const getFlatpakState = callable<[], FlatpakState>("mangohud_flatpak_state");
const checkFlatpak = callable<[], FlatpakState>("check_mangohud_flatpak");

const COLOR: Record<string, string> = { error: "#d6a01d", offline: "#d6a01d", changed: "#59bf40" };

function ago(t: number): string {
  if (!t) return "";
  const min = Math.round((Date.now() / 1000 - t) / 60);
  return min < 1 ? " (just now)" : min < 60 ? ` (${min} min ago)` : min < 1440 ? ` (${Math.round(min / 60)} h ago)` : "";
}

export function MangoFlatpakSection() {
  const [st, setSt] = useState<FlatpakState | null>(null);
  const [busy, setBusy] = useState(false);
  // not disabled while it checks: a disabled button loses the focus, and Steam then gives the
  // press to the next one ("Delete all game profiles"); a press during the check does nothing
  const checking = useRef(false);

  useEffect(() => {
    getFlatpakState().then(setSt).catch(() => {});
  }, []);

  const checkNow = async () => {
    if (checking.current) return;
    checking.current = true;
    setBusy(true);
    try {
      setSt(await checkFlatpak());
    } catch (e) {
      setSt({ time: 0, state: "error", text: `The check failed: ${e}` });
    } finally {
      checking.current = false;
      setBusy(false);
    }
  };

  return (
    <PanelSection title="MangoHud for Flatpak apps">
      <PanelSectionRow>
        <ButtonItem
          layout="below"
          onClick={checkNow}
          description="For Flatpak apps such as RetroDECK. Checked automatically when the plugin starts."
        >
          {busy ? "Checking…" : "Check now"}
        </ButtonItem>
      </PanelSectionRow>
      {(busy || st?.text) && (
        <PanelSectionRow>
          <div style={{ fontSize: "12px", color: busy ? undefined : COLOR[st?.state ?? ""] }}>
            {busy ? "Checking… (a download can take a minute)" : `${st!.text}${ago(st!.time)}`}
          </div>
        </PanelSectionRow>
      )}
    </PanelSection>
  );
}
