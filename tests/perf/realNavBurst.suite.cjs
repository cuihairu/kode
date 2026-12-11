/**
 * NAV-REAL-001 host-side probe (runs INSIDE the real VS Code extension host).
 *
 * Exact user scenario ("连续按多次就会卡"):
 *   on the CALLER page (Avatar.py, cursor on equipInfo.getItemID()):
 *     1. F12  (editor.action.revealDefinition)  -> jumps to item_base.py
 *     2. CLOSE the jumped-to page (workbench.action.closeActiveEditor)
 *     3. F12 again ... repeated rapidly.
 *
 * Every F12 press happens on the caller page. The jumped-to page is CLOSED
 * (not navigateBack), then F12 is pressed again, fast -- this is the loop the
 * user describes, and it is what the old repro never did.
 *
 * Phases:
 *   1. coldCycles  - right after the workspace opens (initial scan still
 *                    converging), 20ms between cycles.
 *   2. warmCycles  - same loop after the index settles.
 *   3. pressStorm  - impatient hammering: F12 every 30ms, closing whatever
 *                    page the jump opened, all presses from the caller page.
 *
 * Results go to KODE_NAV_OUT (JSON) for the node-side runner.
 */
const vscode = require('vscode');
const fs = require('fs');
const path = require('path');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => performance.now();

exports.run = async function run() {
  const ROOT = process.env.KODE_NAV_ROOT;
  const OUT = process.env.KODE_NAV_OUT;
  const BURST = Number(process.env.KODE_NAV_BURST || '10');
  const result = {
    ok: false, error: null, activationMs: null,
    coldCycles: [], warmCycles: [], pressStorm: [], navEvents: []
  };
  const say = (s) => { console.log('[NAV-REAL] ' + s); };

  // Track real navigation: which file becomes active and when.
  const events = [];
  const sub = vscode.window.onDidChangeActiveTextEditor((e) => {
    events.push({ t: Math.round(now()), who: e && e.document.uri.fsPath ? path.basename(e.document.uri.fsPath) : '(none)' });
  });

  try {
    if (!ROOT) { throw new Error('KODE_NAV_ROOT missing'); }
    // Jump log follows the runner's switch (KODE_NAV_JUMPLOG=0 keeps it off to
    // separate OutputChannel logging I/O from core stall cost).
    const jumpLogOn = process.env.KODE_NAV_JUMPLOG !== '0';
    await vscode.workspace.getConfiguration('kbengine').update(
      'jumpLog', jumpLogOn, vscode.ConfigurationTarget.Workspace);

    // IDXRECON-19: pin the serving track BEFORE activation. runTests writes
    // .vscode/settings.json but launches with an explicit folder, which does not
    // apply workspace settings on its own; the user-level write under the
    // isolated --user-data-dir reaches every workspace folder.
    const wantedBackend = process.env.KODE_NAV_BACKEND;
    if (wantedBackend) {
      await vscode.workspace.getConfiguration('kbengine').update(
        'core.backend', wantedBackend, vscode.ConfigurationTarget.Global);
    }

    const ext = vscode.extensions.getExtension('cuihairu.kode-kbengine');
    const a0 = Date.now();
    if (ext) { await ext.activate(); }
    result.activationMs = Date.now() - a0;
    const api = ext ? ext.exports : null;
    // Record what the EXTENSION sees (config read back + gate serving mode), not
    // what the env asked for: a rust leg that silently fell back to ts must be
    // visible in the evidence instead of passing as the Rust track.
    const track = api && api.getCoreTrack ? api.getCoreTrack() : null;
    result.track = track;
    say('CORE track ' + JSON.stringify(track));
    if (wantedBackend === 'rust' && (!track || track.servingMode !== 'rust')) {
      throw new Error('KODE_NAV_BACKEND=rust but the extension serves ' +
        JSON.stringify(track) + ' (missing kode-server binary or serverPath?)');
    }
    // IDXRECON-15: sub-ms boot marks inside definition requests (cold-start
    // segmentation: framework gap vs in-chain span). Off unless asked.
    if (process.env.KODE_NAV_TRACE === '1' && api && api.setBootTrace) {
      api.setBootTrace(true);
      if (api.setBootTraceDetailed) { api.setBootTraceDetailed(process.env.KODE_NAV_TRACE_DETAILED === '1'); }
    }
    // IDXRECON-14: an index-filled clone cannot answer "first press under a
    // backlog" -- it serves from the resumed checkpoint (adopted, not scanned).
    const scanResumeNow = () => {
      try { return api && api.getScanResumeStatsForTests ? api.getScanResumeStatsForTests() : null; } catch { return null; }
    };
    result.scanResume = scanResumeNow();
    // IDXRECON-14 backlog leg: KODE_NAV_RESCANS=N (with KODE_NAV_BACKLOG_OFF=1 on
    // the no-backlog control run) resets the index and settles a full re-scan;
    // the rescans array carries each round's duration and resume stats.
    const rescans = [];
    for (let round = 0; round < Number(process.env.KODE_NAV_RESCANS || '0'); round += 1) {
      const t0 = now();
      if (!api || !api.rescanForTests) {
        // A pre-IDXRECON-14 build has no reset hook: record the absence (the
        // control leg of an A/B) instead of aborting the run.
        rescans.push({ round, ms: 0, resume: null, health: '', missing: true });
        say(`RESCAN ${round} missing (activate exports lack rescanForTests)`);
        break;
      }
      await api.rescanForTests();
      // waitForInitialScan resolves together with the last chunk's commit, but
      // the terminal pump (slot release, drained settle) runs on a later
      // microtask; settle it here so the phase boundary is not the next F12.
      await new Promise(resolve => setTimeout(resolve, 200));
      rescans.push({
        round, ms: Math.round(now() - t0),
        resume: api.getScanResumeStatsForTests ? api.getScanResumeStatsForTests() : null,
        health: api.getIndexHealth ? api.getIndexHealth() : ''
      });
      say(`RESCAN ${round} ${rescans[round].ms}ms resume=${JSON.stringify(rescans[round].resume)} ${rescans[round].health}`);
    }
    result.rescans = rescans;
    const gauge = () => {
      try { return api && api.pendingWork ? api.pendingWork() : null; } catch { return null; }
    };

    const callerPath = path.join(ROOT, 'scripts', 'base', 'Avatar.py');
    const callerText = fs.readFileSync(callerPath, 'utf8');
    const rows = callerText.split('\n');
    const lineNo = rows.findIndex((l) => l.includes('equipInfo.getItemID()'));
    if (lineNo < 0) { throw new Error('fixture: equipInfo.getItemID() not found'); }
    const col = rows[lineNo].indexOf('getItemID') + 4;
    const uri = vscode.Uri.file(callerPath);
    const pos = new vscode.Position(lineNo, col);
    const CALLER = 'Avatar.py';

    const activeBase = () => {
      const a = vscode.window.activeTextEditor;
      return a && a.document.uri.fsPath ? path.basename(a.document.uri.fsPath) : '(none)';
    };

    // Put the caret back on the call site of the CALLER page (close leftover
    // pages first if a previous cycle did not land back on it).
    const focusCaller = async () => {
      for (let i = 0; i < 8 && activeBase() !== CALLER; i++) {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor');
        await sleep(20);
      }
      const doc = await vscode.workspace.openTextDocument(uri);
      const ed = await vscode.window.showTextDocument(doc, vscode.ViewColumn.One);
      ed.selection = new vscode.Selection(pos, pos);
    };

    const pressF12 = () => vscode.commands.executeCommand('editor.action.revealDefinition');
    const pressClose = () => vscode.commands.executeCommand('workbench.action.closeActiveEditor');

    // One user cycle: F12 (on caller) -> CLOSE the page it jumped to.
    // Paired measurement: the python-only chain (probeDefinitionTimed) runs
    // immediately after the full F12 command at the same cache state -- if the
    // full command is slow while the python chain is fast, the stall is in the
    // other registered definition providers (.def / aliasXml / event), not in
    // the Python definition chain.
    const cycle = async (tag, k) => {
      await focusCaller();
      const seen = api && api.getRecentJumpLogs ? (api.getRecentJumpLogs() || []).length : 0;
      const invMro0 = api && api.getInvalidateMroCallCount ? api.getInvalidateMroCallCount() : -1;
      const pw0 = gauge();
      const t0 = now();
      await pressF12();
      const f12 = Math.round(now() - t0);
      const invMro = (api && api.getInvalidateMroCallCount ? api.getInvalidateMroCallCount() : -1) - invMro0;
      const afterF = activeBase();
      let pyOnly = -1;
      if (api && api.probeDefinitionTimed) {
        const p0 = now();
        await api.probeDefinitionTimed({ file: callerPath, line: lineNo, character: col });
        pyOnly = Math.round(now() - p0);
      }
      const t1 = now();
      await pressClose();
      const close = Math.round(now() - t1);
      const afterC = activeBase();
      const pw1 = gauge();
      const logs = api && api.getRecentJumpLogs ? (api.getRecentJumpLogs() || []).slice(seen) : [];
      say(`${tag} ${k} f12=${f12}ms pyOnly=${pyOnly}ms ->${afterF} close=${close}ms ->${afterC}` +
        ` invMro=${invMro}` +
        ` pw[in=${pw1 && pw1.indexTasksQueued},q=${pw1 && pw1.diagnosticsQueued}]`);
      if (f12 > 400 || close > 400) {
        for (const line of logs) { say(`  ${tag}${k} log ${line}`); }
      }
      return { k, f12, pyOnly, afterF, close, afterC, invMro, pw0, pw1, logs };
    };

    const doc = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(doc);
    say(`workspace ready root=${ROOT} line=${lineNo} col=${col}`);

    // ---- Phase 0: COLD python-chain probe (before any F12 command) -------
    // The paired timing below runs the full F12 command first, which absorbs
    // all cold cost and leaves pyOnly only the warm cache. This isolated probe
    // answers the real question: how slow is the python definition chain alone
    // on a cold index? If this is fast while the first F12 command is ~1.7s,
    // the stall is in the command/framework layer, not the python chain.
    if (process.env.KODE_NAV_SKIP_PYCOLD === '1') {
      say('PYCOLD skipped (KODE_NAV_SKIP_PYCOLD=1: keep the backlog for the first press)');
    } else if (api && api.probeDefinitionTimed) {
      const seen0 = (api.getRecentJumpLogs() || []).length;
      const t0 = now();
      const r0 = await api.probeDefinitionTimed({ file: callerPath, line: lineNo, character: col });
      result.pyColdMs = Math.round(now() - t0);
      result.pyColdLogs = (api.getRecentJumpLogs() || []).slice(seen0);
      say(`PYCOLD python-chain=${result.pyColdMs}ms loc=${r0.location ? path.basename(r0.location) : 'null'}`);
    }

    // ---- Phase 1: COLD cycles, index still converging --------------------
    for (let k = 0; k < BURST; k++) {
      result.coldCycles.push(await cycle('COLD', k));
      await sleep(20);
    }

    // ---- Phase 1b: REQUEST-LEVEL TRACE -----------------------------------
    // Same F12 -> close loop, but every definition request goes through the
    // exact provider chain (pythonDefinitionImpl.provideDefinition) and each
    // call dumps its decision-path log delta + index health snapshot, so the
    // slow layer is visible instead of guessed.
    result.trace = [];
    if (api && api.probeDefinitionTimed && api.getRecentJumpLogs) {
      for (let k = 0; k < 5; k++) {
        await focusCaller();
        const seen = (api.getRecentJumpLogs() || []).length;
        const invMro0 = api.getInvalidateMroCallCount ? api.getInvalidateMroCallCount() : -1;
        const health0 = api.getIndexHealth ? api.getIndexHealth() : '';
        const t0 = now();
        const r = await api.probeDefinitionTimed({ file: callerPath, line: lineNo, character: col });
        const wall = Math.round(now() - t0);
        const invMro = (api.getInvalidateMroCallCount ? api.getInvalidateMroCallCount() : -1) - invMro0;
        const health1 = api.getIndexHealth ? api.getIndexHealth() : '';
        await pressClose();
        const logs = (api.getRecentJumpLogs() || []).slice(seen);
        result.trace.push({ k, wall, elapsedMs: r.elapsedMs, location: r.location, invMro, health0, health1, logs });
        say(`TRACE ${k} wall=${wall}ms chain=${r.elapsedMs}ms invMro=${invMro} loc=${r.location ? path.basename(r.location) : 'null'}`);
        for (const line of logs) { say('  log ' + line); }
        say(`  health ${health1}`);
        await sleep(20);
      }
    }

    // ---- Phase 2: WARM cycles after the index settles --------------------
    await sleep(4000);
    for (let k = 0; k < BURST; k++) {
      result.warmCycles.push(await cycle('WARM', k));
      await sleep(20);
    }
    // IDXRECON-14: the backlog state right after COLD (the first phase that
    // presses under a still-converging scan) -- the queue number to compare.
    result.afterColdQueue = api && api.pendingWork ? api.pendingWork() : null;
    result.scanResumeAfterCold = scanResumeNow();

    // ---- Phase 3: impatient hammering, all presses from the caller ------
    // F12 every 30ms; whenever the jump opens another page, close it and keep
    // pressing -- "连续按多次就会卡".
    for (let round = 0; round < 3; round++) {
      await focusCaller();
      const marks = [];
      for (let k = 0; k < BURST; k++) {
        if (activeBase() !== CALLER) {
          await pressClose();
          if (activeBase() !== CALLER) { await focusCaller(); }
        }
        const t0 = now();
        marks.push(pressF12().then(() => Math.round(now() - t0)).catch(() => -1));
        await sleep(30);
      }
      const done = await Promise.all(marks);
      // Same gauge every other phase reads (without it STORM has no queue face).
      const pw = gauge();
      result.pressStorm.push({ round, f12s: done, after: activeBase(), queued: pw ? pw.indexTasksQueued : null });
      say(`STORM ${round} f12s=[${done.join(',')}] after=${activeBase()} in=${pw && pw.indexTasksQueued}`);
      await focusCaller();
      await sleep(50);
    }

    // IDXRECON-19: the nav-burst jump lands on item_base.py inside the TS
    // definition chain, ahead of every serve face (serveDefinitionFromRust only
    // answers corpus .def / XML), so the track cannot move the numbers above.
    // Probe the server directly instead: answered / landed / no landing / error,
    // so a Rust track that never answers is visible, not silently read as ts.
    // (types.xml: a declaration word and a `<Type>` value word; Avatar.def has
    // no <Parent>, so its probe records the honest no landing.)
    if (result.track && result.track.servingMode === 'rust' && api && api.probeCoreServer) {
      const probes = [];
      const entities = path.join(ROOT, 'scripts', 'entities.xml');
      const types = path.join(ROOT, 'scripts', 'entity_defs', 'types.xml');
      const avatarDef = path.join(ROOT, 'scripts', 'entity_defs', 'Avatar.def');
      // At most one corpus file per kind: a second entities.xml makes the Rust
      // entity landing ambiguous (same-name candidates > 1 -> null).
      const texts = new Map();
      const readRows = (file) => {
        if (!texts.has(file)) { texts.set(file, fs.readFileSync(file, 'utf8').split('\n')); }
        return texts.get(file);
      };
      if (fs.existsSync(entities)) {
        probes.push(['entities.xml Avatar (lands in Avatar.def)', 'textDocument/definition', entities,
          '<root><Avatar/></root>', 0, 7]);
      }
      if (fs.existsSync(types)) {
        // Registry declaration word: the declaration line, or the corpus `Type`
        // consumer site (observed: Avatar.def, the only item type consumer).
        const rows = readRows(types);
        const line = rows.findIndex((l) => l.trim() === '<ITEMINFO_LIST>');
        probes.push(['types.xml declaration ITEMINFO_LIST', 'textDocument/definition', types, rows.join('\n'),
          Math.max(0, line), 4]);
      }
      if (fs.existsSync(avatarDef)) {
        const rows = readRows(avatarDef);
        const parent = rows.findIndex((l) => /<\s*Parent\s*>/.test(l));
        probes.push(['Avatar.def <Parent> word', 'textDocument/definition', avatarDef, rows.join('\n'),
          Math.max(0, parent), parent >= 0 ? rows[parent].indexOf('>', rows[parent].indexOf('Parent')) + 2 : 0]);
      }
      result.serveFaces = [];
      for (const [name, method, uri, text, line, character] of probes) {
        let row;
        try {
          row = { name, ...(await api.probeCoreServer(method, uri, text, line, character)) };
        } catch (e) {
          row = { name, answered: false, error: String((e && e.message) || e) };
        }
        result.serveFaces.push(row);
        say(`SERVE-FACE ${name} ${JSON.stringify(row)}`);
      }
    }

    result.navEvents = events.slice(-60);
    // Evidence bundles: budget timeouts (layer + elapsed, the designed
    // "guilty layer" record) and the full decision-path log of the session.
    try { result.hoverTimeouts = api && api.getRecentHoverTimeouts ? api.getRecentHoverTimeouts() : []; } catch { result.hoverTimeouts = []; }
    try { result.allLogs = api && api.getRecentJumpLogs ? api.getRecentJumpLogs() : []; } catch { result.allLogs = []; }
    result.ok = true;
  } catch (e) {
    result.error = String((e && e.stack) || e);
    say('ERROR ' + result.error);
  } finally {
    sub.dispose();
  }

  if (OUT) {
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2), 'utf8');
  }
  say('DONE ok=' + result.ok);
  if (!result.ok) { throw new Error(result.error || 'nav burst probe failed'); }
};
