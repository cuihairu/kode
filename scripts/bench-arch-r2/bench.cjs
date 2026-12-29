const vscode = require("vscode"), fs = require("fs"), path = require("path");
const sleep = ms => new Promise(r => setTimeout(r, ms));
exports.run = async () => {
    const folder = vscode.workspace.workspaceFolders.find(f => path.basename(f.uri.fsPath) === 'demo');
    const root = folder.uri.fsPath;
    if (!fs.existsSync(path.join(root, '..', '.r2-demo')))
        throw Error('Expected a private demo copy');
    const dir = path.dirname(root);
    const log = o => fs.appendFileSync(path.join(dir, process.env.KODE_BENCH_LOG || "metrics.jsonl"), JSON.stringify(o) + "\n");
    let delays = [], timer, gap = 0, tick = Date.now();
    timer = setInterval(() => { const now = Date.now(); delays.push(Math.max(0, now - tick - 10)); gap = Math.max(gap, now - tick); tick = now; }, 10);
    try {
        const ext = vscode.extensions.getExtension('cuihairu.kode-kbengine');
        log({ rss: process.memoryUsage().rss, version: vscode.version, extension: !!ext, debugpy: !!vscode.extensions.getExtension('ms-python.debugpy') });
        const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'scripts/base/Avatar.py')));
        const editor = await vscode.window.showTextDocument(doc);
        await ext.activate();
        const anchor = doc.getText().indexOf('self.regTime');
        const p = doc.positionAt(anchor + 6);
        editor.selection = new vscode.Selection(p, p);
        if (process.env.KODE_BENCH_REFERENCES) {
            const measure = async (symbol, stage, target = doc) => {
                const offset = target.getText().indexOf(symbol);
                if (offset < 0) throw Error('Missing anchor ' + symbol);
                const pos = target.positionAt(offset + (symbol.startsWith('class ') ? 7 : symbol.lastIndexOf('.') + 2));
                const start = Date.now();
                const refs = await vscode.commands.executeCommand('vscode.executeReferenceProvider', target.uri, pos);
                const paths = (refs || []).map(r => [path.relative(root, r.uri.fsPath), r.range.start.line, r.range.start.character]).sort();
                const hash = require('crypto').createHash('sha256').update(JSON.stringify(paths)).digest('hex').slice(0, 12);
                log({ symbol, stage, ms: Date.now() - start, count: paths.length, hash });
            };
            const property = 'self.regTime';
            await measure(property, 'startup');
            await sleep(9000);
            const def = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'scripts/entity_defs/Avatar.def')));
            const iface = await vscode.workspace.openTextDocument(vscode.Uri.file(path.join(root, 'scripts/entity_defs/interfaces/Cultivation.def')));
            for (const [symbol, target] of [['class Avatar', doc], [property, doc], ['self.client.onRealmUp', doc], ['<regTime>', def], ['<reqPractice>', iface], ['<onRealmUp>', iface]]) {
                for (let i = 0; i < 4; i++) await measure(symbol, i ? 'repeat' : 'first', target);
            }
            const anchorLine = doc.positionAt(doc.getText().indexOf(property)).line;
            const indent = doc.lineAt(anchorLine).text.match(/^\s*/)[0];
            await editor.edit(e => e.insert(new vscode.Position(anchorLine, 0), indent + 'stamp = self.regTime\n'));
            await measure('<regTime>', 'unsaved', def);
            await measure(property, 'unsaved');
            await doc.save();
            await measure('<regTime>', 'save', def);
            await measure(property, 'save');
            await sleep(1500);
            await measure(property, 'settled');
            return;
        }
        const debug = async (stage) => {
            const started = Date.now();
            fs.writeFileSync(path.join(dir, 'request'), String(started));
            let done = false, err;
            const request = vscode.debug.startDebugging(folder, { name: 'KBEngine: Python attach to baseapp', type: 'debugpy', request: 'attach', processId: '${command:pickProcess}' }).catch(e => err = e.name).finally(() => done = true);
            for (let i = 0; i < 125 && !done && !fs.existsSync(path.join(dir, 'visible')); i++)
                await sleep(25);
            const elapsed = fs.existsSync(path.join(dir, 'visible')) ? Number(fs.readFileSync(path.join(dir, 'visible'), 'utf8').trim()) - started : null;
            log({ stage, elapsed, done, err, gap, rss: process.memoryUsage().rss, processes: Number((await require('util').promisify(require('child_process').execFile)(path.join(process.env.SystemRoot, 'System32', 'tasklist.exe'), ['/fo', 'csv', '/nh'], { windowsHide: true })).stdout.toString().trim().split(/\r?\n/).length) });
            fs.unlinkSync(path.join(dir, 'request'));
            await vscode.commands.executeCommand('workbench.action.closeQuickOpen');
            await Promise.race([request, sleep(1200)]);
            await sleep(300);
            if (fs.existsSync(path.join(dir, 'visible')))
                fs.unlinkSync(path.join(dir, 'visible'));
            gap = 0;
        };
        if (process.env.KODE_BENCH_QUERY_ONLY) {
            await sleep(12000);
        }
        else {
            await debug('startup');
            await sleep(6500);
            for (let i = 0; i < 3; i++)
                await debug('idle');
            for (let i = 0; i < 3; i++) {
                await editor.edit(e => e.insert(doc.positionAt(doc.getText().length), '\n# isolated edit ' + i + '\n'));
                const before = Date.now();
                let fired = false;
                const subscription = vscode.languages.onDidChangeDiagnostics(e => { if (!fired && e.uris.some(u => u.toString() === doc.uri.toString())) {
                    fired = true;
                    log({ diagnostics: Date.now() - before });
                    subscription.dispose();
                } });
                await doc.save();
                await debug('save');
                subscription.dispose();
                if (!fired)
                    log({ diagnostics: null });
            }
        }
        const diag = () => vscode.languages.getDiagnostics(doc.uri).map(d => [d.range.start.line, String(d.code?.value ?? d.code ?? ''), d.severity]).sort();
        const snapshot = async () => {
            const symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', doc.uri);
            const defs = await vscode.commands.executeCommand('vscode.executeDefinitionProvider', doc.uri, p);
            const hash = items => require('crypto').createHash('sha256').update(JSON.stringify(items)).digest('hex').slice(0, 16);
            const declarations = (items) => items.map(s => [s.name, s.kind, s.range.start.line, declarations(s.children || [])]);
            log({ places: defs.map(d => [path.basename((d.targetUri ?? d.uri).fsPath), (d.targetRange ?? d.range).start.line]), syms: symbols.length, symbols: hash(declarations(symbols)), diagnosticHash: hash(diag()), nd: diag().length, defs: hash(defs.map(d => [path.basename((d.targetUri ?? d.uri).fsPath), (d.targetRange ?? d.range).start.line])) });
        };
        for (let i = 0; i < (process.env.KODE_BENCH_QUERY_ONLY ? 3 : 12); i++)
            for (const [name, cmd] of [['definition', 'DefinitionProvider'], ['hover', 'HoverProvider'], ['completion', 'CompletionItemProvider'], ['inlay', 'InlayHintProvider']]) {
                const start = Date.now();
                try {
                    const r = await vscode.commands.executeCommand('vscode.execute' + cmd, doc.uri, name === 'inlay' ? new vscode.Range(p.translate(-5, 0), p.translate(8, 0)) : p);
                    log({ name, ms: Date.now() - start, count: r?.items?.length ?? r?.length ?? 0, gap });
                }
                catch (e) {
                    log({ name, error: e.name });
                }
                gap = 0;
            }
        for (let i = 0; i < 100 && !fs.existsSync(path.join(root, '.kbengine/stubs/generated/base/Avatar.pyi')); i++)
            await sleep(300);
        await sleep(4000);
        await snapshot();
    }
    catch (e) {
        log({ error: e.message?.slice(0, 130) });
        throw e;
    }
    finally {
        clearInterval(timer);
        log({ plain: fs.existsSync(path.join(dir, 'plain/.kbengine')), generated: fs.existsSync(path.join(root, '.kbengine/stubs/generated/base/Avatar.pyi')) });
        log({ delays });
        log({ finished: true, rss: process.memoryUsage().rss });
    }
};
