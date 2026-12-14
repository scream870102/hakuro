/**
 * The settings window. It edits a draft of the stored settings and saves the
 * whole draft at once. The main window reads the stored settings again when
 * this window closes, so Save, Cancel and closing it any other way all leave
 * the main window showing what is actually stored. The opacity and size dials
 * preview on the main window as they move, since judging them from a number
 * alone is guesswork.
 */

import { getVersion } from "@tauri-apps/api/app";
import { invoke } from "@tauri-apps/api/core";
import { emitTo, listen } from "@tauri-apps/api/event";
import {
  applyTheme, SETTINGS_PREVIEW, WHATS_NEW_OPEN,
  type ClickThrough, type Config, type PlayerKind, type Settings, type WindowStylePreview,
} from "./config";
import { closePanel, element, reveal, wireClosing } from "./panel";
import { DEFAULT_SHORTCUTS, SHORTCUT_ACTIONS, shortcutConflict, shortcutFromEvent, shortcutLabel, type ShortcutAction } from "./shortcuts";

const settingsError = element("settings-error");
let config: Config | undefined;
let draft: Settings | undefined;
let recording: ShortcutAction | undefined;

const shakeAction = element<HTMLSelectElement>("settings-shake-action");
shakeAction.add(new Option("None / 不綁定", ""));
let shakeGroup: HTMLOptGroupElement | undefined;
for (const [action, name, hint, group] of SHORTCUT_ACTIONS) {
  if (shakeGroup?.label !== group) {
    shakeGroup = document.createElement("optgroup");
    shakeGroup.label = group;
    shakeAction.append(shakeGroup);
  }
  shakeGroup.append(new Option(`${name} / ${hint}`, action));
}

function renderShortcuts() {
  if (!draft) return;
  const list = element("shortcut-list");
  list.replaceChildren();
  const bound = draft.shortcuts.filter((item) => item.accelerator).length;
  element("shortcut-count").textContent = `${bound} bound`;
  let group = "";
  for (const [action, name, hint, heading] of SHORTCUT_ACTIONS) {
    if (heading !== group) {
      group = heading;
      const title = document.createElement("div");
      title.className = "shortcut-group";
      title.textContent = heading;
      list.append(title);
    }
    const binding = draft.shortcuts.find((item) => item.action === action)!;
    const row = document.createElement("div");
    row.className = "shortcut-row";
    const label = document.createElement("span");
    label.textContent = name;
    const detail = document.createElement("small");
    detail.textContent = hint;
    label.append(detail);
    const button = document.createElement("button");
    button.type = "button";
    button.className = "ghost-button";
    button.id = `shortcut-${action}`;
    button.textContent = recording === action ? "Press keys…" : shortcutLabel(binding.accelerator) || "Not bound";
    button.setAttribute("aria-label", `Bind ${name}: ${button.textContent}`);
    button.setAttribute("aria-pressed", String(recording === action));
    button.addEventListener("click", () => {
      recording = recording === action ? undefined : action;
      element("shortcut-status").textContent = recording ? `Recording ${name}. Press Esc to cancel.` : "";
      renderShortcuts();
      element(button.id).focus();
    });
    const scope = document.createElement("label");
    const global = document.createElement("input");
    global.type = "checkbox";
    global.checked = binding.global;
    global.setAttribute("aria-label", `Global ${name}`);
    global.addEventListener("change", () => { binding.global = global.checked; });
    scope.append(global, "Global");
    const clear = document.createElement("button");
    clear.type = "button";
    clear.className = "ghost-button";
    clear.textContent = "Clear";
    clear.setAttribute("aria-label", `Clear ${name}`);
    clear.addEventListener("click", () => {
      binding.accelerator = "";
      recording = undefined;
      renderShortcuts();
      element(button.id).focus();
      element("shortcut-status").textContent = `${name} cleared. Save to apply.`;
    });
    row.append(label, button, scope, clear);
    list.append(row);
  }
}

function recordShortcut(accelerator: string) {
  if (!recording || !draft) return;
  const action = recording;
  const conflict = shortcutConflict(draft.shortcuts.map((item) => item.action === action ? { ...item, accelerator } : item));
  if (conflict) { element("shortcut-status").textContent = conflict; return; }
  draft.shortcuts.find((item) => item.action === action)!.accelerator = accelerator;
  recording = undefined;
  element("shortcut-status").textContent = `${shortcutLabel(accelerator)} recorded. Save to apply.`;
  renderShortcuts();
  element(`shortcut-${action}`).focus();
}

// Windows may deliver an already-registered chord to the native handler only.
const captureReady = listen<string>("shortcut:capture", ({ payload }) => recordShortcut(payload));

// Capture before the panel's Escape handler so cancelling a recording stays here.
window.addEventListener("keydown", (event) => {
  if (!recording || !draft) return;
  event.preventDefault();
  event.stopImmediatePropagation();
  if (event.isComposing) return;
  const action = recording;
  if (event.key === "Escape") {
    recording = undefined;
    element("shortcut-status").textContent = "Recording cancelled.";
  } else {
    const accelerator = shortcutFromEvent(event);
    if (!accelerator) {
      element("shortcut-status").textContent = "Use Ctrl, Alt or Win with a key, or F1–F24. Esc cancels.";
      return;
    }
    recordShortcut(accelerator);
    return;
  }
  renderShortcuts();
  element(`shortcut-${action}`).focus();
}, true);

// Folding the list away mid-recording would leave keys captured by a hidden row.
element("shortcuts").addEventListener("toggle", () => {
  if (element<HTMLDetailsElement>("shortcuts").open || !recording) return;
  recording = undefined;
  element("shortcut-status").textContent = "Recording cancelled.";
  renderShortcuts();
});

element("shortcuts-reset").addEventListener("click", () => {
  if (!draft) return;
  draft.shortcuts = SHORTCUT_ACTIONS.map(([action]) => ({ action, accelerator: "", global: false, ...DEFAULT_SHORTCUTS.find((item) => item.action === action) }));
  recording = undefined;
  renderShortcuts();
  element("shortcut-status").textContent = "Defaults restored. Save to apply.";
});

/** The per-mode dials and the floor's strength, each with its own readout. */
const DIALS = [
  { input: "settings-opacity", output: "opacity-value", unit: "%", key: "opacity" },
  { input: "settings-compact-opacity", output: "compact-opacity-value", unit: "%", key: "compactOpacity" },
  { input: "settings-lyric-size", output: "lyric-size-value", unit: "px", key: "lyricSize" },
  { input: "settings-compact-lyric-size", output: "compact-lyric-size-value", unit: "px", key: "compactLyricSize" },
  { input: "settings-wave-strength", output: "wave-strength-value", unit: "%", key: "waveStrength" },
] as const;

const dialValue = (id: string) => Number(element<HTMLInputElement>(id).value);

/** The slider track fills up to the thumb; CSS cannot read a range's value. */
function paintRange(input: HTMLInputElement) {
  const min = Number(input.min);
  const max = Number(input.max);
  input.style.setProperty("--p", `${((Number(input.value) - min) / (max - min)) * 100}%`);
}

/** Every dial; the main window picks the pair for the mode it is in. */
function previewWindowStyle() {
  const preview: WindowStylePreview = {
    opacity: dialValue("settings-opacity"),
    compactOpacity: dialValue("settings-compact-opacity"),
    lyricSize: dialValue("settings-lyric-size"),
    compactLyricSize: dialValue("settings-compact-lyric-size"),
    waveStrength: dialValue("settings-wave-strength"),
  };
  void emitTo("main", SETTINGS_PREVIEW, preview);
}

for (const dial of DIALS) {
  const input = element<HTMLInputElement>(dial.input);
  input.addEventListener("input", () => {
    element(dial.output).textContent = `${input.value}${dial.unit}`;
    paintRange(input);
    previewWindowStyle();
  });
}

function renderSourceOrder() {
  if (!draft) return;
  const sources = draft.sources;
  const list = element("source-order");
  list.replaceChildren();
  sources.forEach((source, index) => {
    const row = document.createElement("li");
    const label = document.createElement("label");
    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = source.enabled;
    checkbox.addEventListener("change", () => { source.enabled = checkbox.checked; });
    const name = config?.providers.find((provider) => provider.id === source.id)?.label ?? source.id;
    label.append(checkbox, document.createTextNode(name));
    row.append(label);
    for (const [direction, text] of [[-1, "↑"], [1, "↓"]] as const) {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "ghost-button";
      button.textContent = text;
      button.setAttribute("aria-label", `Move ${name} ${direction < 0 ? "up" : "down"}`);
      const target = index + direction;
      button.disabled = target < 0 || target >= sources.length;
      button.addEventListener("click", () => {
        [sources[index], sources[target]] = [sources[target], sources[index]];
        renderSourceOrder();
        (list.children[target]?.querySelectorAll("button")[direction < 0 ? 0 : 1] as HTMLButtonElement)?.focus();
      });
      row.append(button);
    }
    list.append(row);
  });
}

/** Each player shows only its own setup. */
function showPlayerSettings(player: PlayerKind) {
  element("spotify-settings").hidden = player !== "spotify";
  element("ytmd-settings").hidden = player !== "ytmdesktop2";
  element("ytmdesktop-settings").hidden = player !== "ytmdesktop";
}

/** The typed port, or undefined when ytmdesktop2 would not accept it. */
function ytmdPort(): number | undefined {
  const text = element<HTMLInputElement>("ytmd-port").value.trim();
  const port = Number(text);
  return /^\d+$/.test(text) && port >= 9999 && port <= 39999 ? port : undefined;
}

element<HTMLSelectElement>("settings-player").addEventListener("change", (event) => {
  showPlayerSettings((event.target as HTMLSelectElement).value as PlayerKind);
});

function fill(value: Config) {
  config = value;
  draft = structuredClone(value.settings);
  draft.waveStrength ??= 100;
  draft.checkUpdates ??= true;
  draft.convertToTraditional ??= false;
  if (draft.shakeAction === undefined) draft.shakeAction = "randomQueue";
  draft.shakeRightButton ??= false;
  draft.lastSeenVersion ??= "";
  draft.shortcuts = SHORTCUT_ACTIONS.map(([action]) => ({ action, accelerator: "", global: false, ...(value.settings.shortcuts ?? DEFAULT_SHORTCUTS).find((item) => item.action === action) }));
  renderShortcuts();
  applyTheme(draft.theme);
  element<HTMLSelectElement>("settings-player").value = draft.player;
  showPlayerSettings(draft.player);
  element<HTMLInputElement>("client-id").value = draft.clientId;
  element<HTMLInputElement>("ytmd-port").value = String(draft.ytmdPort ?? 13091);
  element<HTMLInputElement>("color-accent").value = draft.theme.accent;
  element<HTMLInputElement>("color-active").value = draft.theme.activeLine;
  element<HTMLInputElement>("color-past").value = draft.theme.pastLine;
  element<HTMLInputElement>("settings-follow").checked = draft.followLyrics;
  element<HTMLInputElement>("settings-check-updates").checked = draft.checkUpdates;
  element<HTMLInputElement>("settings-traditional").checked = draft.convertToTraditional;
  shakeAction.value = draft.shakeAction ?? "";
  element<HTMLInputElement>("settings-shake-right").checked = draft.shakeRightButton;
  element<HTMLInputElement>("settings-wave-full").checked = draft.waveFull;
  element<HTMLInputElement>("settings-wave-compact").checked = draft.waveCompact;
  for (const dial of DIALS) {
    element<HTMLInputElement>(dial.input).value = String(draft[dial.key]);
    element(dial.output).textContent = `${draft[dial.key]}${dial.unit}`;
    paintRange(element<HTMLInputElement>(dial.input));
  }
  element<HTMLSelectElement>("settings-click-through").value = draft.clickThrough;
  element("storage-info").textContent = `Data folder: ${value.dataDir} · Cached songs: ${value.storedTracks}`;
  settingsError.textContent = value.storageWarning;
  renderSourceOrder();
}

// Closing never saves; the main window puts back whatever a dial previewed.
wireClosing();
element("settings-cancel").addEventListener("click", closePanel);
element("whats-new-open").addEventListener("click", () => {
  void emitTo("main", WHATS_NEW_OPEN).catch((error) => { settingsError.textContent = String(error); });
});

element("settings-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!draft) return;
  const button = element<HTMLButtonElement>("settings-save");
  if (recording) { settingsError.textContent = "Finish or cancel shortcut recording before saving."; return; }
  const conflict = shortcutConflict(draft.shortcuts);
  if (conflict) { settingsError.textContent = conflict; return; }
  const player = element<HTMLSelectElement>("settings-player").value as PlayerKind;
  const port = ytmdPort();
  // A port typed for a player not in use is not worth refusing the save over.
  if (player === "ytmdesktop2" && port === undefined) {
    settingsError.textContent = "Enter the API port ytmdesktop2 shows, from 9999 to 39999.";
    return;
  }
  button.disabled = true;
  settingsError.textContent = "";
  draft.player = player;
  draft.clientId = element<HTMLInputElement>("client-id").value.trim();
  if (port !== undefined) draft.ytmdPort = port;
  draft.theme = {
    accent: element<HTMLInputElement>("color-accent").value,
    activeLine: element<HTMLInputElement>("color-active").value,
    pastLine: element<HTMLInputElement>("color-past").value,
  };
  draft.followLyrics = element<HTMLInputElement>("settings-follow").checked;
  draft.checkUpdates = element<HTMLInputElement>("settings-check-updates").checked;
  draft.convertToTraditional = element<HTMLInputElement>("settings-traditional").checked;
  draft.shakeAction = shakeAction.value as ShortcutAction || null;
  draft.shakeRightButton = element<HTMLInputElement>("settings-shake-right").checked;
  draft.waveFull = element<HTMLInputElement>("settings-wave-full").checked;
  draft.waveCompact = element<HTMLInputElement>("settings-wave-compact").checked;
  for (const dial of DIALS) draft[dial.key] = dialValue(dial.input);
  draft.clickThrough = element<HTMLSelectElement>("settings-click-through").value as ClickThrough;
  try {
    await invoke<Config>("save_settings", { incoming: draft });
    closePanel();
  } catch (error) { settingsError.textContent = String(error); }
  finally { button.disabled = false; }
});

async function start() {
  try {
    await captureReady;
    fill(await invoke<Config>("get_config"));
  } catch (error) { settingsError.textContent = String(error); }
  getVersion().then(
    (version) => { element("app-version").textContent = `v${version}`; },
    () => { /* outside Tauri there is no bundle to ask; the dash stays */ },
  );
  await reveal();
}

void start();
