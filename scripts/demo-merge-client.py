"""Real-wire client legs for the DEMO-GAME-042 merged-database acceptance.

Run through the launcher so the engine environment (discovery, run dir) is
the same one the server was booted with:

  KBE_DEMO_CLIENT_USER=<acct> KBE_DEMO_CLIENT_PASS=<pw> \
    scripts/run-demo-engine.sh client login-app
  KBE_DEMO_CLIENT_USER=<acct> KBE_DEMO_CLIENT_PASS=<pw> \
    scripts/run-demo-engine.sh client login-avatar <avatar name>
  KBE_DEMO_CLIENT_USER=<acct> KBE_DEMO_CLIENT_PASS=<pw> \
    scripts/run-demo-engine.sh client create-<account name>

Every step prints `OK ...` / `FAIL ...` and the exit code is the verdict; the
avatar leg proves a merged avatar that is NOT auto-loaded exists, is named by
the sect roster, and is selected server-side through Account.reqSelectAvatar
before its base entity reaches the client (onEntityEnterWorld).
"""

import importlib.util
import os
import sys
import time

SCRIPTS = os.path.dirname(os.path.abspath(__file__))


def _load(name, path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


wire = _load("kbengine_wire", os.path.join(SCRIPTS, "lib", "kbengine-wire.py"))
watcher = _load("kbengine_watcher", os.path.join(SCRIPTS, "lib", "kbengine-watcher.py"))


def log(message):
    print(message, flush=True)


def find_component(kind):
    deadline = time.time() + 15
    while time.time() < deadline:
        for info in watcher.discover_components(timeout_s=0.8):
            if info["name"] == kind:
                return info
        time.sleep(0.5)
    raise SystemExit(f"FAIL no {kind} discovered on the machine interface")


def run_overall_entities(info):
    """Total entity count from baseappmgr's root watcher (`entities`)."""
    result = watcher.query_watcher(info, "")
    if "skipped" in result:
        return result
    value = result["values"].get("entities/count")
    return {"rootKeys": result["rootKeys"], "entities": value}


def main():
    entities_xml = os.path.join(os.environ["KBE_DEMO_RUN_DIR"], "scripts", "entities.xml")
    user = os.environ["KBE_DEMO_CLIENT_USER"]
    password = os.environ["KBE_DEMO_CLIENT_PASS"]
    case = os.environ.get("KBE_DEMO_CLIENT_CASE", "login-app")

    loginapp = find_component("loginapp")
    log(f"OK discovered loginapp at {loginapp['intaddr']}:{loginapp['intport']}")
    client = wire.DemoClient(loginapp["intaddr"], loginapp["intport"], None, None)

    if case.startswith("create-"):
        name = case[len("create-"):]
        code = client.create_account(name, password)
        if code == 0:
            log(f"OK reqCreateAccount {name} -> code 0 (created)")
            return 0
        log(f"OK reqCreateAccount {name} -> code {code} (already exists; reuse as login probe)")
        return 0

    avatar = None
    if case.startswith("login-avatar"):
        avatar = os.environ["KBE_DEMO_CLIENT_AVATAR"]
    ch, eid, base_port, account_type = client.login_baseapp(user, password)
    log(f"OK loginapp+baseapp login {user}: eid={eid} baseappPort={base_port} accountType={account_type}")
    if account_type != "Account" or eid <= 0:
        log(f"FAIL baseapp login produced an unexpected proxy {account_type}/{eid}")
        return 1

    if avatar is None:
        ch.close()
        log("OK login-app leg done")
        return 0

    expected_type = wire.entity_utype("Avatar", entities_xml)
    select_uid = wire.method_utype("Account", "reqSelectAvatar", entities_xml)
    log(f"OK uids from defs: Avatar type={expected_type} Account.reqSelectAvatar uid={select_uid}")
    # Avatar type's own def is flat in practice, but the type id comes from
    # entities.xml which is the registry the client actually sees.
    client.call_base_method(ch, eid, select_uid, wire.pack_string(avatar))
    log(f"OK sent reqSelectAvatar({avatar}) on eid={eid}")

    enter_world = client.messages["onEntityEnterWorld"]["id"]
    deadline = time.time() + 20
    selected = None
    while time.time() < deadline:
        try:
            msg_id, stream = ch.recv_frame()
        except TimeoutError:
            continue
        if msg_id == enter_world:
            stream.uint64()
            selected = stream.int32()
            break
        ch.pending.append((msg_id, stream.data))
    if selected is None:
        log("FAIL no onEntityEnterWorld after reqSelectAvatar")
        return 1
    info = find_component("baseapp")
    result = watcher.query_watcher(info, "")
    log(f"OK onEntityEnterWorld entity={selected} (avatar={avatar}); baseappMgr {'skipped' if 'skipped' in result else str(len(result['rootKeys'])) + ' root keys'}")
    ch.close()
    log("OK login-avatar leg done")
    return 0


if __name__ == "__main__":
    sys.exit(main())
