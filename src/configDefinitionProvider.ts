/**
 * KSEM-CFG-06 config source jump provider (vscode adapter layer).
 *
 * The pure core is src/backend/configSourceFace.ts (path resolution / line
 * location); this shell jumps a config key in a config XML document to one of
 * two places:
 *  - schema/default declaration: the first opening-tag line of that path in
 *    kbengine_defaults.xml;
 *  - effective value: the line of that path in the final config virtual
 *    document (kbengine-config:/kbengine-final.xml, synthesized from defaults
 *    and the component kbengine.xml).
 *
 * The selector shares its source with config completion/hover (kbengine*.xml,
 * including the virtual document); read-only, no switch (it follows the
 * document-side semantics of kbengine.hover.serverConfig, no new setting).
 * When the current document is the target, its own position is not offered
 * again.
 */
import * as fs from 'fs';
import * as vscode from 'vscode';
import { CONFIG_COMPLETION_SELECTORS } from './configCompletionProvider';
import { configPathAtText, configDeclarationLine } from './backend/configSourceFace';
import { buildConfigTreePair, buildFinalServerConfig, KBE_CONFIG_SCHEME, KBE_CONFIG_VIRTUAL_PATH } from './serverConfigMerge';

const FINAL_CONFIG_URI = vscode.Uri.parse(`${KBE_CONFIG_SCHEME}:${KBE_CONFIG_VIRTUAL_PATH}`);

export class ConfigDefinitionProvider implements vscode.DefinitionProvider {
  provideDefinition(
    document: vscode.TextDocument,
    position: vscode.Position
  ): vscode.ProviderResult<vscode.Definition> {
    const path = configPathAtText(document.getText(), document.offsetAt(position));
    if (path === null) {
      return null;
    }
    const locations: vscode.Location[] = [];
    const pair = buildConfigTreePair();

    // schema/default declaration: the verbatim line in defaults (not offered when not found/unreadable, no guessing)
    if (pair.defaultsPath !== null) {
      try {
        const defaultsText = fs.readFileSync(pair.defaultsPath, 'utf8');
        const line = configDeclarationLine(defaultsText, path);
        if (line !== null) {
          const target = vscode.Uri.file(pair.defaultsPath);
          if (target.fsPath !== document.uri.fsPath) {
            locations.push(new vscode.Location(target, new vscode.Range(line - 1, 0, line - 1, 0)));
          }
        }
      } catch {
        // defaults unreadable: skip that target
      }
    }

    // effective value: the line in the final config virtual document (the synthesized rendered document)
    const finalText = buildFinalServerConfig().text;
    if (finalText.length > 0 && document.uri.toString() !== FINAL_CONFIG_URI.toString()) {
      const line = configDeclarationLine(finalText, path);
      if (line !== null) {
        locations.push(new vscode.Location(FINAL_CONFIG_URI, new vscode.Range(line - 1, 0, line - 1, 0)));
      }
    }

    return locations.length > 0 ? locations : null;
  }
}

/** Registration selector (the config XML document side, same source as completion) */
export const CONFIG_DEFINITION_SELECTORS = CONFIG_COMPLETION_SELECTORS;
