// KODE-CFG-007: telnet target list enabled by configuration (the two halves of design section 4 line 24).
//
// The Rust core derivation half (section switch + per-component derived port, `derive.telnet`) is the single source of truth;
// TS keeps the settings half (host/password/command whitelist overrides). The old path
// readTelnetTargetsFromSettings is the fallback when derivation is unavailable -- both paths read the same
// configuration file (the same loading criteria as buildConfigTreePair), derived ports agree with the old path.
//
// A separate module rather than merged into telnetService: serverConfigMerge (-> telnetService) and
// configDerive already have a dependency edge; telnetService importing configDerive would close a cycle.
import * as vscode from 'vscode';

import { ensureConfigDerivedScanRoot, getConfigDerivedScanRootState } from './configDerive';
import {
  readTelnetSettings,
  readTelnetTargetsFromSettings,
  TelnetSettingsInput,
  TelnetTarget
} from './telnetService';

/** derive.telnet endpoint (mirror of the Rust serialisation) */
export interface DerivedTelnetEndpoint {
  component: string;
  host: string;
  port: number;
  passwordSet: boolean;
}

export interface DerivedTelnetCapabilities {
  enabled: boolean;
  endpoints: DerivedTelnetEndpoint[];
}

/**
 * Derivation half + settings half joined: enabled=false (telnet section not enabled in config) -> empty targets
 * (the batch 111 "a defaults section is not a switch" criteria was migrated verbatim by Rust derive_telnet);
 * when enabled, component names/ports come from the derivation endpoint (derived ports included), host/password/command whitelist
 * come from the settings overrides (the settings half of design line 24).
 */
export function buildDerivedTelnetTargets(
  derived: DerivedTelnetCapabilities,
  settings: TelnetSettingsInput
): TelnetTarget[] {
  if (!derived.enabled) {
    return [];
  }
  const enableCommands = [...settings.enableCommands];
  return derived.endpoints.map(endpoint => {
    const host = settings.host.trim() || endpoint.host || '127.0.0.1';
    return {
      key: `${host}:${endpoint.port}`,
      label: endpoint.component,
      component: endpoint.component,
      host,
      port: endpoint.port,
      password: settings.password,
      enableCommands
    };
  });
}

/**
 * telnet target read (consumer port, at the extension wiring): the derivation half when derivation is available; an explicit port
 * "custom target" is the settings half (the old path is its implementation), an explicit telnet.configXmlPath
 * (the old path prefers reading that file, the derivation half does not read this setting, see the audit note inside the function) and
 * password-protected + password not overridden in settings fall back to the old path -- the old path reads the same configuration file,
 * ports agree with the derivation, only the password source differs (keeping the "settings || component xml || defaults" chain, the
 * telnet panel's existing behaviour); derivation unavailable/failed also falls back to the old path, never claiming derivation, never a silent empty list.
 */
export function readDerivedTelnetTargets(): TelnetTarget[] {
  // derivation cached per generation; the consumer reads the cache without blocking the host. The first fetch not ready (after activation,
  // before the first scan) triggers one derivation on the way (idempotent, shared single flight), the next probing round uses the derived result.
  void ensureConfigDerivedScanRoot().catch(() => {
    // derivation failed / gate not wired: the consumer has already fallen back to the old path by status, triggering does not crash it.
  });
  const state = getConfigDerivedScanRootState();
  if (!state || !state.ok) {
    return readTelnetTargetsFromSettings();
  }
  const settings = readTelnetSettings();
  const derived = state.telnet;
  // audit finding: with an explicit telnet.configXmlPath the old path prefers reading **that file**, while the derivation half
  // goes through assetsRoot/the discovery chain and ignores this setting -- the two halves would fork on ports/passwords. Fall back to the old path when configured.
  const explicitConfigXml = vscode.workspace
    .getConfiguration('kbengine')
    .get<string>('telnet.configXmlPath', '')
    .trim();
  if (
    settings.port > 0 ||
    explicitConfigXml.length > 0 ||
    (settings.password === '' && derived.endpoints.some(ep => ep.passwordSet))
  ) {
    // explicit port "custom target" (settings half) + password protected and not overridden: the old path keeps the
    // xml/defaults plaintext password (the derivation endpoint carries only the passwordSet boolean, no plaintext echo).
    return readTelnetTargetsFromSettings();
  }
  return buildDerivedTelnetTargets(derived, settings);
}
