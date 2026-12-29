// Launch ONLY the isolated Code integration test and observe the picker in its renderer.
const fs = require("node:fs"), path = require("node:path"), { spawn } = require("node:child_process");
const [extArg, extDir, prior] = process.argv.slice(2);
if (!extArg || !extDir)
    throw Error("Expected extension build and isolated extensions directory");
const ext = path.resolve(extArg);
const dir = prior ? path.resolve(prior) : fs.mkdtempSync(path.join(require("node:os").tmpdir(), "kode-r2-"));
const marker = path.join(dir, '.r2-demo');
if (!prior) {
    fs.cpSync(path.resolve(__dirname, "../../templates/assets"), path.join(dir, "demo"), { recursive: true });
    fs.mkdirSync(path.join(dir, "user/User"), { recursive: true });
    fs.writeFileSync(marker, "demo");
    fs.writeFileSync(path.join(dir, "user/User/settings.json"), JSON.stringify({
        "security.workspace.trust.enabled": false, "extensions.autoUpdate": false, "extensions.autoCheckUpdates": false,
        "update.mode": "none", "workbench.startupEditor": "none", "workbench.tips.enabled": false,
        "telemetry.telemetryLevel": "off", "kbengine.infer.pyreflyPath": process.env.KODE_TEST_PYREFLY,
        "editor.accessibilitySupport": "on", "python.terminal.activateEnvironment": false
    }));
}
else if (!fs.existsSync(marker) || !process.env.KODE_BENCH_QUERY_ONLY)
    throw Error("Only replay a private demo in query-only mode");
process.env.KODE_BENCH_R2 = "1";
process.env.KODE_BENCH_LOG = Date.now() + ".jsonl";
console.log(path.join(dir, process.env.KODE_BENCH_LOG));
const child = spawn(process.env.VSCODE_EXECUTABLE_PATH || path.join(process.env.USERPROFILE, "AppData/Local/Programs/Microsoft VS Code/Code.exe"), [
    "--user-data-dir=" + dir + "/user", "--extensions-dir=" + path.resolve(extDir), "--extensionDevelopmentPath=" + ext,
    "--extensionTestsPath=" + __dirname + "/bench.cjs", "--remote-debugging-pipe", "--disable-workspace-trust", "--disable-updates", "--skip-welcome", "--skip-release-notes", "--new-window", dir + "/demo"
], { windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
let id = 0, pending = new Map(), buf = "";
const rpc = (method, params = {}, sessionId) => new Promise((ok, err) => {
    const n = ++id;
    pending.set(n, { ok, err });
    child.stdio[3].write(JSON.stringify({ id: n, method, params, sessionId }) + "\0");
});
child.stdio[4].on('data', data => {
    buf += data.toString();
    while (buf.includes('\0')) {
        const end = buf.indexOf('\0');
        let part = buf.slice(0, end);
        buf = buf.slice(end + 1);
        if (!part)
            continue;
        const r = JSON.parse(part);
        if (!r.id || !pending.has(r.id))
            continue;
        const { ok, err } = pending.get(r.id);
        pending.delete(r.id);
        if (r.error)
            err(Error(r.error.message));
        else
            ok(r.result);
    }
});
const sleep = n => new Promise(ok => setTimeout(ok, n));
(async () => {
    let session;
    while (child.exitCode === null) {
        try {
            if (!session) {
                const targets = await rpc('Target.getTargets');
                const win = targets.targetInfos.find(t => t.type === 'page' && t.url.includes('workbench'));
                if (win)
                    session = (await rpc('Target.attachToTarget', { targetId: win.targetId, flatten: true })).sessionId;
            }
            else if (fs.existsSync(dir + '/request') && !fs.existsSync(dir + '/visible')) {
                // Inspect only visible row count and bounds, never read labels or process arguments.
                const { result } = await rpc('Runtime.evaluate', { expression: "Array.from(document.querySelectorAll('.quick-input-widget .monaco-list-row')).filter(r=>r.getBoundingClientRect().height>0).length", returnByValue: true }, session);
                if (result.value > 1) {
                    fs.writeFileSync(dir + '/visible', String(Date.now()));
                }
            }
        }
        catch (e) {
            fs.appendFileSync(dir + '/probe', e.name + '\n');
            session = null;
        }
        await sleep(12);
    }
})();
child.on('exit', code => { console.log({ code }); process.exitCode = code || 0; });
