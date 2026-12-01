import * as vscode from 'vscode';

/**
 * Hover language resolution (IDE-I18N-002 user order 2026-11-06): the hover language is configurable,
 * default auto -- defaults to Chinese when a Chinese-language system is detected (VS Code UI language
 * or system locale is zh*) or the time zone is UTC+8, English otherwise; en / zh-cn can also be given
 * explicitly.
 *
 * Form research conclusion: not vscode.l10n -- it only follows the VS Code UI language and cannot express
 * the two acceptance items "explicit override to a language different from the UI" and "UTC+8 time zone
 * detection", hence a separate configuration item `kbengine.hover.language` (same section as batch 154
 * hover.serverConfig). manifest/quick-fix copy still belongs to the vscode.l10n system (IDE-I18N-001);
 * the two tracks run in parallel.
 */

export type HoverLanguageSetting = 'auto' | 'en' | 'zh-cn';
export type HoverLanguage = 'en' | 'zh-cn';

/** Language detection environment (pure injection face of resolveHoverLanguage; tests do not depend on the host time zone) */
export interface HoverLanguageEnv {
  /** VS Code UI language (vscode.env.language, e.g. 'zh-cn' / 'en'); test stand-ins may omit it */
  uiLocale?: string;
  /** System-level locale (Intl parsing, e.g. 'zh-CN'); default counts as unknown */
  systemLocale?: string;
  /** Host time zone offset in minutes (new Date().getTimezoneOffset(); UTC+8 is -480) */
  timezoneOffsetMinutes: number;
}

/** Pure resolution: explicit en/zh-cn land directly; auto detects a Chinese system or UTC+8 -> zh-cn, otherwise en */
export function resolveHoverLanguage(
  setting: HoverLanguageSetting,
  env: HoverLanguageEnv
): HoverLanguage {
  if (setting === 'en' || setting === 'zh-cn') {
    return setting;
  }
  const uiLocale = (env.uiLocale ?? '').toLowerCase();
  const systemLocale = (env.systemLocale ?? '').toLowerCase();
  const chineseDetected =
    uiLocale.startsWith('zh') ||
    systemLocale.startsWith('zh') ||
    env.timezoneOffsetMinutes === -480;
  return chineseDetected ? 'zh-cn' : 'en';
}

/** Read the configuration item `kbengine.hover.language` (unconfigured / invalid value falls back to auto) */
export function readHoverLanguageSetting(): HoverLanguageSetting {
  const value = vscode.workspace
    .getConfiguration('kbengine')
    .get<HoverLanguageSetting>('hover.language', 'auto');
  return value === 'en' || value === 'zh-cn' ? value : 'auto';
}

/** Collect the host detection environment (a separate function for easy test replacement; test stand-ins have no vscode.env) */
export function currentHoverLanguageEnv(): HoverLanguageEnv {
  const uiLocale: string | undefined = (vscode as unknown as {
    env?: { language?: string };
  }).env?.language;
  let systemLocale: string | undefined;
  try {
    systemLocale = Intl.DateTimeFormat().resolvedOptions().locale;
  } catch {
    systemLocale = undefined;
  }
  return {
    uiLocale,
    systemLocale,
    timezoneOffsetMinutes: new Date().getTimezoneOffset()
  };
}

/** The hover face takes the current copy language: configuration -> detection environment -> resolution */
export function getHoverLanguage(): HoverLanguage {
  return resolveHoverLanguage(readHoverLanguageSetting(), currentHoverLanguageEnv());
}
