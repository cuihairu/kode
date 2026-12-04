//! RUST-378 (HR-UI-005) settings-UI batch: the hot-reload settings form panel (single-column webview, reusing
//! HR-UI-004's existing createWebviewPanel pattern; no new framework).
//!
//! - **The form face**: edits the workspace settings key family (enable/listen mode/debounce/syntax check/send
//!   via the provider/single-layer fallback under the root/wave overshoot/batch preview threshold/write stability window). The channel face
//!   (root/target/network timeout) is covered by the existing kbengine.hotReload.configureChannel;
//!   this panel does not duplicate it; "sensitive operation warning" has no matching settings key — the workspace trust gate
//!   (HR-HTTP-005/RUST-422) is the existing safety gate; no new key.
//! - **Validation**: the host side's validateHotReloadSettingsValues fully validates the values the webview sends back
//!   (booleans truly boolean/numbers finite and non-negative/enums in the table); invalid values report the field name honestly and never touch disk —
//!   never trusting the webview; same source as hotReloadSectionReader's tolerant read but stricter (the form
//!   is the write entry; bad writes must be called out on the spot).
//! - **Disk writes**: dotted keys update one key at a time, update('hotReload.<key>', value, target), where target =
//!   workspace (with a folder) or global (without), the same write criteria as the existing materializeGlobs —
//!   sibling keys in the same section are never overwritten.
//! - **Rendering as pure functions** (render/validate independently assertable); the vscode face keeps only a thin shell.
//! - **i18n (RUST-384 batch B)**: all panel copy (validation errors/buttons/JS state strings included) goes through
//!   the existing webviewStrings table (strings(locale).hotReloadSettings); the pure rendering
//!   functions get t/lang injected by the assembly face, no vscode dependency — like the other 9 webview panels
//!   the same mechanism; no new wheel.

import * as vscode from 'vscode';
import type { HotReloadSettings } from './hotReload';
import { htmlLang, resolvePanelLocale, strings, type WebviewStrings } from './webviewStrings';

/** The RUST-378 settings panel command */
export const HOT_RELOAD_SETTINGS_PANEL_COMMAND = 'kbengine.hotReload.settingsPanel';

/** The settings keys the form can edit (one-to-one with the render form fields; globs/actionName live
 *  on the VS Code settings face and are not duplicated; the channel face goes through configureChannel) */
export const HOT_RELOAD_SETTINGS_FORM_KEYS = [
  'enabled',
  'triggerMode',
  'debounceMs',
  'syntaxGate',
  'sendViaProviders',
  'allowRootLevelStem',
  'batchFlushMs',
  'batchPreviewThreshold',
  'stabilityWindowMs',
  'notify'
] as const;

export type HotReloadSettingsFormKey = (typeof HOT_RELOAD_SETTINGS_FORM_KEYS)[number];

/** The panel copy type (webviewStrings.hotReloadSettings; injected by the assembly face, pure rendering) */
export type HotReloadSettingsPanelStrings = WebviewStrings['hotReloadSettings'];

/** The form's saved values (the shape after host validation; what the webview sends back is unknown and must pass validation) */
export interface HotReloadSettingsSaveValues {
  readonly enabled: boolean;
  readonly triggerMode: string;
  readonly debounceMs: number;
  readonly syntaxGate: boolean;
  readonly sendViaProviders: boolean;
  readonly allowRootLevelStem: boolean;
  readonly batchFlushMs: number;
  readonly batchPreviewThreshold: number;
  readonly stabilityWindowMs: number;
  readonly notify: string;
}

/** The validation result: ok=true carries validated values; ok=false carries honest field errors */
export type HotReloadSettingsValidation =
  | { readonly ok: true; readonly values: HotReloadSettingsSaveValues }
  | { readonly ok: false; readonly error: string };

const isFiniteNonNegative = (value: unknown): value is number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0;

/** The RUST-378 host-side validation (never trusts the webview): booleans truly boolean, numbers finite
 *  non-negative integers, enums in the table; invalid values report the field name honestly, never
 *  guessing a default. Error copy goes through t (injected, bilingual). */
export function validateHotReloadSettingsValues(
  values: unknown,
  t: HotReloadSettingsPanelStrings
): HotReloadSettingsValidation {
  if (typeof values !== 'object' || values === null) {
    return { ok: false, error: t.errNotObject };
  }
  const v = values as Record<string, unknown>;
  const labels: Record<HotReloadSettingsFormKey, string> = {
    enabled: t.enabled,
    triggerMode: t.triggerMode,
    debounceMs: t.debounceMs,
    syntaxGate: t.syntaxGate,
    sendViaProviders: t.sendViaProviders,
    allowRootLevelStem: t.allowRootLevelStem,
    batchFlushMs: t.batchFlushMs,
    batchPreviewThreshold: t.batchPreviewThreshold,
    stabilityWindowMs: t.stabilityWindowMs,
    notify: t.notify
  };
  for (const key of ['enabled', 'syntaxGate', 'sendViaProviders', 'allowRootLevelStem'] as const) {
    if (typeof v[key] !== 'boolean') {
      return { ok: false, error: t.errMustBeSwitch(labels[key]) };
    }
  }
  for (const key of ['debounceMs', 'batchFlushMs', 'batchPreviewThreshold', 'stabilityWindowMs'] as const) {
    if (!isFiniteNonNegative(v[key]) || !Number.isInteger(v[key])) {
      return { ok: false, error: t.errMustBeNonNegativeInt(labels[key]) };
    }
  }
  if (v.triggerMode !== 'onSave' && v.triggerMode !== 'onDiskChange') {
    return { ok: false, error: t.errTriggerMode(labels.triggerMode) };
  }
  if (v.notify !== 'silent' && v.notify !== 'errors' && v.notify !== 'summary') {
    return { ok: false, error: t.errNotify(labels.notify) };
  }
  return {
    ok: true,
    values: {
      enabled: v.enabled as boolean,
      triggerMode: v.triggerMode as string,
      debounceMs: v.debounceMs as number,
      syntaxGate: v.syntaxGate as boolean,
      sendViaProviders: v.sendViaProviders as boolean,
      allowRootLevelStem: v.allowRootLevelStem as boolean,
      batchFlushMs: v.batchFlushMs as number,
      batchPreviewThreshold: v.batchPreviewThreshold as number,
      stabilityWindowMs: v.stabilityWindowMs as number,
      notify: v.notify as string
    }
  };
}

const esc = (text: string): string =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** The RUST-378 settings form render (pure; field values match the current settings; note = the status
 *  bar (empty = none; noteState = semantic coloring, never guessed from a zh prefix). t/lang are
 *  injected by the assembly face (bilingual). */
export function renderHotReloadSettingsPanelHtml(opts: {
  settings: HotReloadSettings;
  note?: string;
  noteState?: 'ok' | 'error';
  t: HotReloadSettingsPanelStrings;
  lang: string;
}): string {
  const s = opts.settings;
  const t = opts.t;
  const note = opts.note ?? '';
  const noteClass = opts.noteState === 'ok' ? 'ok' : opts.noteState === 'error' ? 'error' : '';
  const checkbox = (key: HotReloadSettingsFormKey, value: boolean, label: string): string =>
    `<label class="field"><input type="checkbox" id="f-${key}" ${value ? 'checked' : ''}> ${esc(label)}</label>`;
  const numberInput = (key: HotReloadSettingsFormKey, value: number, label: string): string =>
    `<label class="field"><span>${esc(label)}</span><input type="number" id="f-${key}" value="${value}" min="0" step="1"></label>`;
  const selectOption = (value: string, label: string, selected: boolean): string =>
    `<option value="${value}"${selected ? ' selected' : ''}>${label}</option>`;
  return `<!DOCTYPE html>
<html lang="${opts.lang}">
<head>
<meta charset="utf-8">
<style>
body { font-family: var(--vscode-font-family); padding: 12px; color: var(--vscode-foreground); }
h2 { font-size: 1.1em; margin: 0 0 8px; }
.field { display: block; margin: 6px 0; }
.field input[type="number"] { width: 120px; }
select { padding: 2px 4px; }
.actions { margin-top: 12px; display: flex; gap: 8px; align-items: center; }
button { padding: 4px 12px; }
#status { margin-left: 8px; }
#status.error { color: var(--vscode-errorForeground, #f14c4c); }
#status.ok { color: var(--vscode-charts-green, #2e7d32); }
</style>
</head>
<body>
<h2>${esc(t.title)}</h2>
<form id="cfg">
${checkbox('enabled', s.enabled, t.enabled)}
<label class="field"><span>${esc(t.triggerMode)}</span>
<select id="f-triggerMode">
  ${selectOption('onSave', t.triggerOnSave, s.triggerMode === 'onSave')}
  ${selectOption('onDiskChange', t.triggerOnDiskChange, s.triggerMode === 'onDiskChange')}
</select></label>
${numberInput('debounceMs', s.debounceMs, t.debounceMs)}
${checkbox('syntaxGate', s.syntaxGate, t.syntaxGate)}
${checkbox('sendViaProviders', s.sendViaProviders, t.sendViaProviders)}
${checkbox('allowRootLevelStem', s.allowRootLevelStem, t.allowRootLevelStem)}
${numberInput('batchFlushMs', s.batchFlushMs, t.batchFlushMs)}
${numberInput('batchPreviewThreshold', s.batchPreviewThreshold, t.batchPreviewThreshold)}
${numberInput('stabilityWindowMs', s.stabilityWindowMs, t.stabilityWindowMs)}
<label class="field"><span>${esc(t.notify)}</span>
<select id="f-notify">
  ${selectOption('silent', t.notifySilent, s.notify === 'silent')}
  ${selectOption('errors', t.notifyErrors, s.notify === 'errors')}
  ${selectOption('summary', t.notifySummary, s.notify === 'summary')}
</select></label>
<div class="actions">
  <button type="button" id="btn-save">${esc(t.save)}</button>
  <button type="button" id="btn-cancel">${esc(t.cancel)}</button>
  <span id="status" role="status" aria-live="polite" class="${noteClass}">${esc(note)}</span>
</div>
</form>
<script>
(function() {
  const vscode = acquireVsCodeApi();
  const send = () => {
    const values = {
      enabled: document.getElementById('f-enabled').checked,
      triggerMode: document.getElementById('f-triggerMode').value,
      debounceMs: Number(document.getElementById('f-debounceMs').value),
      syntaxGate: document.getElementById('f-syntaxGate').checked,
      sendViaProviders: document.getElementById('f-sendViaProviders').checked,
      allowRootLevelStem: document.getElementById('f-allowRootLevelStem').checked,
      batchFlushMs: Number(document.getElementById('f-batchFlushMs').value),
      batchPreviewThreshold: Number(document.getElementById('f-batchPreviewThreshold').value),
      stabilityWindowMs: Number(document.getElementById('f-stabilityWindowMs').value),
      notify: document.getElementById('f-notify').value
    };
    vscode.postMessage({ type: 'save', values });
  };
  document.getElementById('btn-save').addEventListener('click', send);
  document.getElementById('btn-cancel').addEventListener('click', () => vscode.postMessage({ type: 'cancel' }));
  window.addEventListener('message', event => {
    const msg = event.data;
    const status = document.getElementById('status');
    if (msg && msg.type === 'saved') {
      status.textContent = ${JSON.stringify(t.saved)};
      status.className = 'ok';
    } else if (msg && msg.type === 'error') {
      status.textContent = msg.message || ${JSON.stringify(t.saveFailed)};
      status.className = 'error';
    }
  });
})();
</script>
</body>
</html>`;
}

/** The RUST-378 panel assembly: open() builds the webview form (rendered from the current settings);
 *  the save message is host-validated then written key by key (dotted update, sibling keys untouched);
 *  cancel closes the panel. */
export function setupHotReloadSettingsPanel(
  context: vscode.ExtensionContext,
  deps: {
    readSettings(): HotReloadSettings;
    save(
      key: HotReloadSettingsFormKey,
      value: boolean | number | string
    ): Promise<void> | void | PromiseLike<void>;
  }
): { open(): void } {
  let panel: vscode.WebviewPanel | null = null;
  const render = (note?: string, noteState?: 'ok' | 'error'): void => {
    if (panel === null) {
      return;
    }
    const locale = resolvePanelLocale();
    panel.webview.html = renderHotReloadSettingsPanelHtml({
      settings: deps.readSettings(),
      note,
      noteState,
      t: strings(locale).hotReloadSettings,
      lang: htmlLang(locale)
    });
  };
  const open = (): void => {
    if (panel !== null) {
      panel.reveal();
      render();
      return;
    }
    panel = vscode.window.createWebviewPanel(
      'kbengineHotReloadSettings',
      strings(resolvePanelLocale()).hotReloadSettings.title,
      vscode.ViewColumn.Beside,
      {
        enableScripts: true
      }
    );
    panel.webview.onDidReceiveMessage(
      message => {
        if (panel === null) {
          return;
        }
        if (message?.type === 'save') {
          const t = strings(resolvePanelLocale()).hotReloadSettings;
          const verdict = validateHotReloadSettingsValues(message.values, t);
          if (!verdict.ok) {
            void panel.webview.postMessage({ type: 'error', message: verdict.error });
            return;
          }
          void Promise.all(
            HOT_RELOAD_SETTINGS_FORM_KEYS.map(async key => {
              await deps.save(key, verdict.values[key]);
            })
          ).then(() => {
            void panel?.webview.postMessage({ type: 'saved' });
          });
          return;
        }
        if (message?.type === 'cancel') {
          panel.dispose();
        }
      },
      undefined,
      context.subscriptions
    );
    panel.onDidDispose(() => {
      panel = null;
    }, undefined, context.subscriptions);
    render();
  };
  context.subscriptions.push(vscode.commands.registerCommand(HOT_RELOAD_SETTINGS_PANEL_COMMAND, open));
  return { open };
}
