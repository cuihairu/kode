// IDE-MET-001: active extension identity report. Acceptance criteria: the report distinguishes "install directory exists" from
// "activated in the current window", two orthogonal facts (installed but not activated, activated but the directory is gone -- both honestly
// listed in separate columns), and lists the remote/local host location and the extension host side (workspace/ui). This module is a
// pure rendering face; collection (vscode.extensions.all, fs.existsSync) is wired in
// extension.ts; tests lock the contract with zero stubs.

export interface ExtensionIdentityEntry {
  /** Full extension ID (publisher.name) */
  id: string;
  version: string;
  /** Install directory (for display; existence is expressed separately by installExists) */
  extensionPath: string;
  /** Whether the install directory currently exists on the file system */
  installExists: boolean;
  /** Whether it is activated in the current extension host window */
  isActive: boolean;
  /** Host side: ui = local renderer end, workspace = remote workspace end */
  extensionKind: string;
}

export interface ExtensionHostContext {
  /** vscode.env.remoteName (undefined = local window) */
  remoteName: string | undefined;
  appName: string;
}

/** Host location: remote window remote (name), local window local */
export function hostLabel(host: ExtensionHostContext): string {
  return host.remoteName ? `remote(${host.remoteName})` : 'local';
}

export function sideLabel(extensionKind: string): string {
  if (extensionKind === 'workspace') { return 'workspace host'; }
  if (extensionKind === 'ui') { return 'ui host'; }
  return extensionKind;
}

/** Render the identity report: four lines per matching install (ID/installed/active/side); the report header lists
 *  the build commit (IDE-MET-002, honestly shown as unknown when unreadable) so the reader can reconcile the source SHA
 *  and the package version separately. */
export function renderExtensionIdentityReport(
  entries: ExtensionIdentityEntry[],
  host: ExtensionHostContext,
  buildCommit: string
): string {
  const lines: string[] = [
    'Kode extension identity report',
    `host: ${hostLabel(host)} in ${host.appName}`,
    `build commit: ${buildCommit}`
  ];
  if (entries.length === 0) {
    lines.push('no matching extension installs found');
    return `${lines.join('\n')}\n`;
  }
  for (const entry of entries) {
    lines.push(
      `${entry.id} v${entry.version}`,
      `  installed=${entry.installExists ? 'yes' : 'no'} (${entry.extensionPath})`,
      `  active=${entry.isActive ? 'yes' : 'no'}`,
      `  side=${sideLabel(entry.extensionKind)}`
    );
  }
  return `${lines.join('\n')}\n`;
}
