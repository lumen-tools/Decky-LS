// "Manually activate for game": a view inside the plugin's panel with the installed games, where a
// game can be turned on or off before it starts, so it needs no restart. Only on or off here: the settings appear as usual once
// the game runs. Turning it on in a running game stays as it was.
// Same file in all lumen-tools Decky plugins; each plugin passes what turning a game on means.
// Finding the games is adapted from Decky LSFG-VK by Kurt Himebauch (BSD-3-Clause,
// https://github.com/xXJSONDeruloXx/decky-lsfg-vk): Steam games from the backend (the libraries'
// appmanifest files), non-Steam games from Steam's shortcuts.
import { ConfirmModal, PanelSection, PanelSectionRow, TextField, ToggleField, showModal } from "@decky/ui";
import { ButtonItem } from "./menufocus";
import { toaster } from "@decky/api";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";

export interface ListedGame {
  appid: string;
  name: string;
  shortcut: boolean;
  lastPlayed: number; // seconds since 1970, 0 if never
}

export interface GamesPageProps {
  plugin: string; // shown in messages
  // the installed Steam games from the backend
  installed: () => Promise<{ appid: string; name: string }[]>;
  // the games the plugin is on in now
  enabledGames: () => Promise<string[]>;
  // turns the plugin on or off in a game; returns null if it worked, else why not
  setGame: (game: ListedGame, on: boolean) => Promise<string | null>;
  // the games that have their own profile now
  ownProfiles: () => Promise<string[]>;
  // what the question before deleting a game's profile says
  deleteText: (game: ListedGame) => Promise<string>;
  // deletes the game's profile and turns the plugin off for it; returns null if it worked, else why not
  deleteProfile: (game: ListedGame) => Promise<string | null>;
  // one line under the list: what happens when the game starts
  note: string;
  // back to the plugin's settings
  onBack: () => void;
  // "Turn on all" and "Turn off all" (every installed game, not only the ones the search shows)
  allButtons?: boolean;
}

const PAGE = 40; // games shown at once (more with "Show more")

function lastPlayed(appid: string): number {
  try {
    return Number(appStore.GetAppOverviewByAppID(Number(appid))?.rt_last_time_played) || 0;
  } catch {
    return 0;
  }
}

const SHORTCUT_APP_TYPE = 1073741824; // Steam's app type of a non-Steam game (shortcut)

// Non-Steam games (Steam's shortcuts, e.g. emulators or ROMs added by RetroDECK or Steam ROM Manager)
// from two sources, so the list does not depend on one of them: Steam's shortcut list and the apps
// in Steam's library (its app store and collections). Neither is documented by Valve.
async function nonSteamGames(): Promise<{ appid: string; name: string }[]> {
  const out = new Map<string, string>();
  const add = (appid: unknown, name: unknown) => {
    const id = Number(appid);
    if (!Number.isFinite(id) || id === 0 || typeof name !== "string" || !name) return;
    out.set(String(id >>> 0), name);
  };
  const apps = (window as any).SteamClient?.Apps;
  if (typeof apps?.GetAllShortcuts === "function") {
    try {
      // Steam has been seen not to answer: at most 3 s
      const list = await Promise.race([apps.GetAllShortcuts(), new Promise((r) => setTimeout(() => r(null), 3000))]);
      if (Array.isArray(list)) for (const s of list) add(s?.appid, s?.data?.strAppName ?? s?.strAppName ?? s?.display_name);
    } catch {
      /* the library below */
    }
  }
  const w = window as any;
  const sources = [
    () => w.collectionStore?.deckDesktopApps?.allApps,
    () => w.collectionStore?.allAppsCollection?.allApps,
    () => w.appStore?.allApps,
  ];
  for (const source of sources) {
    try {
      const list = source();
      const items: any[] = Array.isArray(list) ? list : list && typeof list.values === "function" ? [...list.values()] : [];
      for (const o of items)
        if (Number(o?.app_type) === SHORTCUT_APP_TYPE) add(o.appid, o.display_name ?? o.strDisplayName);
    } catch {
      /* the next source */
    }
  }
  return [...out].map(([appid, name]) => ({ appid, name }));
}

// Steam and non-Steam games, the most recently played first, then by name.
export async function listGames(installed: () => Promise<{ appid: string; name: string }[]>): Promise<ListedGame[]> {
  const [steam, shortcuts] = await Promise.all([installed().catch(() => []), nonSteamGames()]);
  const all = new Map<string, ListedGame>();
  for (const g of steam) all.set(g.appid, { ...g, shortcut: false, lastPlayed: lastPlayed(g.appid) });
  for (const g of shortcuts) all.set(g.appid, { ...g, shortcut: true, lastPlayed: lastPlayed(g.appid) });
  return [...all.values()].sort((a, b) => b.lastPlayed - a.lastPlayed || a.name.localeCompare(b.name));
}

// How many of these games are installed, as the list shows them. A profile stays when its game is
// uninstalled (it is back after installing it again; on an SD card that is not in the device it looks
// the same), but the plugin does not mention those games. null until Steam's games are known; if none
// can be found at all, every game counts.
export function useGameCount(appids: string[], installed: () => Promise<{ appid: string; name: string }[]>): number | null {
  const [known, setKnown] = useState<Set<string> | null>(null);
  useEffect(() => {
    let stop = false;
    listGames(installed)
      .then((list) => !stop && setKnown(new Set(list.map((g) => g.appid))))
      .catch(() => !stop && setKnown(new Set()));
    return () => {
      stop = true;
    };
  }, []);
  return known && countGames(appids, known);
}

export function countGames(appids: string[], known: Set<string>): number {
  const ids = [...new Set(appids)];
  return known.size === 0 ? ids.length : ids.filter((id) => known.has(id)).length;
}

export function gameCountText(n: number): string {
  return `${n} game${n === 1 ? "" : "s"}`;
}

// The question before a profile is deleted (one game's or all).
export function askDelete(title: string, text: string, onDelete: () => void) {
  showModal(
    <ConfirmModal strTitle={title} strDescription={text} strOKButtonText="Delete" strCancelButtonText="Cancel" onOK={onDelete} />,
  );
}

export function GamesPage(props: GamesPageProps) {
  const [games, setGames] = useState<ListedGame[] | null>(null);
  const [on, setOn] = useState<Set<string>>(new Set());
  const [own, setOwn] = useState<Set<string>>(new Set());
  // a "Delete game profile" button stays where it is after its press: a button that goes away loses
  // the focus, and Steam then gives the press to another control
  const [deletable, setDeletable] = useState<Set<string>>(new Set());
  const [problem, setProblem] = useState<Record<string, string>>({});
  const [search, setSearch] = useState("");
  const [shown, setShown] = useState(PAGE);
  const [progress, setProgress] = useState("");
  // Nothing here is disabled or drawn anew while it works: a control that is disabled or replaced
  // loses the focus, and Steam then gives the press to another one. A press during the work does
  // nothing instead. A toggle shows the new state at once; a refused change sets it back, and that
  // change of its state is what Steam's toggle follows.
  const working = useRef(false);

  useEffect(() => {
    listGames(props.installed).then(setGames);
    props
      .enabledGames()
      .then((ids) => setOn(new Set(ids)))
      .catch(() => {});
    refreshOwn();
  }, []);

  const refreshOwn = async () => {
    try {
      const ids = await props.ownProfiles();
      setOwn(new Set(ids));
      setDeletable((cur) => new Set([...cur, ...ids]));
    } catch {
      /* keep the last state */
    }
  };

  const remove = async (g: ListedGame) => {
    if (working.current || !own.has(g.appid)) return;
    const text = await props.deleteText(g).catch(() => `The settings of ${g.name} are deleted.`);
    askDelete("Delete game profile?", text, async () => {
      if (working.current) return;
      working.current = true;
      try {
        const why = await props.deleteProfile(g);
        if (why) toaster.toast({ title: props.plugin, body: `${g.name}: ${why}` });
        setOn(new Set(await props.enabledGames()));
        await refreshOwn();
      } catch (e) {
        toaster.toast({ title: props.plugin, body: String(e) });
      } finally {
        working.current = false;
      }
    });
  };

  const stateText = (g: ListedGame): string | undefined => {
    if (own.has(g.appid)) return on.has(g.appid) ? "On. Has its own profile." : "Off. Its profile is kept.";
    if (on.has(g.appid)) return "On from the next start. Then takes the default profile.";
    return g.shortcut ? "Non-Steam game" : undefined;
  };

  const matching = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (games ?? []).filter((g) => !q || g.name.toLowerCase().includes(q));
  }, [games, search]);

  const toggle = async (g: ListedGame, value: boolean) => {
    if (working.current) {
      setOn((cur) => new Set(cur)); // the press is not taken: the toggle shows the state again
      return;
    }
    working.current = true;
    setOn((cur) => {
      const next = new Set(cur);
      if (value) next.add(g.appid);
      else next.delete(g.appid);
      return next;
    });
    try {
      const why = await props.setGame(g, value);
      setProblem((p) => {
        const next = { ...p };
        if (why) next[g.appid] = why;
        else delete next[g.appid];
        return next;
      });
      if (why) toaster.toast({ title: props.plugin, body: `${g.name}: ${why}` });
      setOn(new Set(await props.enabledGames())); // refused: the toggle goes back
      await refreshOwn();
    } catch (e) {
      toaster.toast({ title: props.plugin, body: String(e) });
      setOn(new Set(await props.enabledGames().catch(() => [] as string[])));
    } finally {
      working.current = false;
    }
  };

  const setAll = async (value: boolean) => {
    if (!games || working.current) return;
    const targets = games.filter((g) => (value ? !on.has(g.appid) : on.has(g.appid)));
    if (!targets.length) return;
    working.current = true;
    const probs = { ...problem };
    let skipped = 0;
    try {
      for (let i = 0; i < targets.length; i++) {
        const g = targets[i];
        setProgress(`${value ? "Turning on" : "Turning off"} ${i + 1} of ${targets.length}…`);
        try {
          const why = await props.setGame(g, value);
          if (why) {
            probs[g.appid] = why;
            skipped++;
          } else delete probs[g.appid];
        } catch {
          skipped++;
        }
      }
      setProblem(probs);
      setOn(new Set(await props.enabledGames()));
      await refreshOwn();
      toaster.toast({
        title: props.plugin,
        body:
          `${value ? "Turned on" : "Turned off"}: ${targets.length - skipped} game${targets.length - skipped === 1 ? "" : "s"}` +
          (skipped ? `, ${skipped} skipped (the reason is shown under each game).` : "."),
      });
    } finally {
      working.current = false;
      setProgress("");
    }
  };

  return (
    <>
      <PanelSection>
        <PanelSectionRow>
          <ButtonItem layout="below" onClick={props.onBack}>
            ← Back
          </ButtonItem>
        </PanelSectionRow>
      </PanelSection>
      <PanelSection title="Manually activate for game">
        <PanelSectionRow>
          <div style={{ fontSize: "12px", color: "#8b929a" }}>{props.note}</div>
        </PanelSectionRow>
        {props.allButtons && games !== null && games.length > 0 && (
          <>
            <PanelSectionRow>
              <ButtonItem layout="below" onClick={() => setAll(true)}>
                Turn on all
              </ButtonItem>
            </PanelSectionRow>
            <PanelSectionRow>
              <ButtonItem layout="below" onClick={() => setAll(false)}>
                Turn off all
              </ButtonItem>
            </PanelSectionRow>
            {progress && (
              <PanelSectionRow>
                <div style={{ fontSize: "12px" }}>{progress}</div>
              </PanelSectionRow>
            )}
          </>
        )}
        <PanelSectionRow>
          <TextField
            label="Search"
            value={search}
            onChange={(e: any) => {
              setSearch(e?.target?.value ?? "");
              setShown(PAGE);
            }}
          />
        </PanelSectionRow>
        {games === null && (
          <PanelSectionRow>
            <div>Loading games…</div>
          </PanelSectionRow>
        )}
        {games !== null && matching.length === 0 && (
          <PanelSectionRow>
            <div>{search ? "No game matches." : "No installed games found."}</div>
          </PanelSectionRow>
        )}
        {matching.slice(0, shown).map((g) => (
          <Fragment key={g.appid}>
          <PanelSectionRow>
            <ToggleField
              label={g.name}
              description={
                problem[g.appid] ? <span style={{ color: "#d6a01d" }}>{problem[g.appid]}</span> : stateText(g)
              }
              checked={on.has(g.appid)}
              onChange={(v: boolean) => toggle(g, v)}
            />
          </PanelSectionRow>
          {deletable.has(g.appid) && (
            <PanelSectionRow>
              <ButtonItem layout="below" onClick={() => remove(g)}>
                {own.has(g.appid) ? "Delete game profile" : "Profile deleted"}
              </ButtonItem>
            </PanelSectionRow>
          )}
          </Fragment>
        ))}
        {matching.length > shown && (
          <PanelSectionRow>
            <ButtonItem layout="below" onClick={() => setShown((n) => n + PAGE)}>
              Show more ({matching.length - shown} left)
            </ButtonItem>
          </PanelSectionRow>
        )}
      </PanelSection>
    </>
  );
}

// The button in the plugin's panel that opens the list (in the same panel).
export function OpenGamesButton({ onOpen, description }: { onOpen: () => void; description: string }) {
  return (
    <PanelSection>
      <PanelSectionRow>
        <ButtonItem
          layout="below"
          description={description}
          onClick={onOpen}
        >
          Manually activate for game
        </ButtonItem>
      </PanelSectionRow>
    </PanelSection>
  );
}
