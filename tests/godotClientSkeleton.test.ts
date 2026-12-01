/**
 * DEMO-GAME-027 Godot client skeleton — repo-side contract pins.
 *
 * The wire truth lives on the real machine (the godot acceptance runner
 * writes docs/acceptance-evidence/evidence/DEMO-GAME-027-godot.log against
 * the live demo engine); CI cannot run the engine, so this suite pins the
 * contract from source instead: bootstrap ids, framing constants, the
 * login-chain order, and the not-in-VSIX exclusion. Assertions are coarse
 * (ids/keywords, not byte layouts) so GDScript reflowing does not cause
 * false reds.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { describe, expect, it } from 'vitest';

const ROOT = join(__dirname, '..');
const CLIENT = join(ROOT, 'templates', 'godot-client');

function read(rel: string): string {
  return readFileSync(join(CLIENT, rel), 'utf8');
}

describe('godot client skeleton (DEMO-GAME-027)', () => {
  it('project files exist and pin Godot 4.3 with a main scene', () => {
    const project = read('project.godot');
    expect(project).toContain('config_version=5');
    expect(project).toContain('"4.3"');
    expect(project).toContain('run/main_scene="res://scenes/Main.tscn"');
    expect(read('scenes/Main.tscn')).toContain('res://scripts/main.gd');
  });

  it('bootstrap message ids match the JS SDK static table', () => {
    const ids = read(join('scripts', 'kb', 'message_ids.gd'));
    expect(ids).toContain('LOGINAPP_IMPORT_CLIENT_MESSAGES := 5');
    expect(ids).toContain('BASEAPP_IMPORT_CLIENT_MESSAGES := 207');
    expect(ids).toContain('BASEAPP_IMPORT_CLIENT_ENTITY_DEF := 208');
    expect(ids).toContain('CLIENT_ON_IMPORT_CLIENT_MESSAGES := 518');
    expect(ids).toContain('LEN_ESCAPE := 65535');
  });

  it('socket framing branches fixed vs variable with the length escape', () => {
    const socket = read(join('scripts', 'kb', 'kb_socket.gd'));
    expect(socket).toContain('fixed_size >= 0');
    expect(socket).toContain('LEN_ESCAPE');
    expect(socket).toContain('out.append(msg_id & 0xFF)');
  });

  it('client app walks the login chain in the JS SDK order', () => {
    const app = read(join('scripts', 'kb', 'client_app.gd'));
    // loginapp leg call order inside _on_import_messages:
    // import(5) handled -> hello -> errors descr -> login
    const fnStart = app.indexOf('func _on_import_messages');
    const fnEnd = app.indexOf('\nfunc ', fnStart);
    const legBody = app.slice(fnStart, fnEnd);
    const helloCall = legBody.indexOf('_send_hello()');
    const errorsCall = legBody.indexOf('importServerErrorsDescr');
    const loginCall = legBody.indexOf('_send_login()');
    expect(fnStart).toBeGreaterThan(0);
    expect(helloCall).toBeGreaterThan(0);
    expect(errorsCall).toBeGreaterThan(helloCall);
    expect(loginCall).toBeGreaterThan(errorsCall);
    // baseapp leg: 518 handled -> hello -> 208 -> 519 parse -> loginBaseapp
    const baseImport = app.indexOf('BASEAPP_IMPORT_CLIENT_MESSAGES)');
    const defsImport = app.indexOf('BASEAPP_IMPORT_CLIENT_ENTITY_DEF)');
    const defsParse = app.indexOf('parse_entity_defs');
    const loginBase = app.indexOf('"Baseapp_loginBaseapp"');
    expect(baseImport).toBeGreaterThan(0);
    expect(defsImport).toBeGreaterThan(baseImport);
    expect(defsParse).toBeGreaterThan(0);
    expect(loginBase).toBeGreaterThan(defsParse);
    // onLoginOK (server-pushed client method) triggers reqSelectAvatar
    const onLoginOk = app.indexOf('"onLoginOK"');
    const selectAvatar = app.indexOf('func _send_req_select_avatar');
    const selectSend = app.indexOf('"reqSelectAvatar"');
    expect(onLoginOk).toBeGreaterThan(0);
    expect(selectAvatar).toBeGreaterThan(0);
    expect(selectSend).toBeGreaterThan(selectAvatar);
    // base method call rides Entity_onRemoteMethodCall (302 name lookup)
    expect(app).toContain('"Entity_onRemoteMethodCall"');
  });

  it('protocol import mirrors alias-only key indexing', () => {
    const proto = read(join('scripts', 'kb', 'protocol_import.gd'));
    expect(proto).toContain('use_property_alias');
    expect(proto).toContain('use_method_alias');
    expect(proto).toContain('props_by_utype[alias_id] = prop');
    expect(proto).toContain('client_by_utype[m["alias_id"]] = m');
  });

  it('datatypes reject the PYTHON family loudly', () => {
    const datatypes = read(join('scripts', 'kb', 'datatypes.gd'));
    expect(datatypes).toContain('push_error');
    expect(datatypes).toContain('"FIXED_DICT"');
    expect(datatypes).toContain('"ARRAY"');
  });

  it('acceptance runner asserts the bots-loop anchors', () => {
    const runner = read(join('scripts', 'acceptance_runner.gd'));
    for (const anchor of [
      'loginapp_connected',
      'hello_cb',
      'login_ok',
      'baseapp_connected',
      'entity_defs_imported',
      'proxies_created',
      'on_login_ok',
      'req_select_avatar_sent',
      'avatar_enter_world',
      'avatar_props',
    ]) {
      expect(runner, `anchor ${anchor}`).toContain(anchor);
    }
  });

  it('acceptance runner pre-registers the world anchors so a miss is a FAIL', () => {
    // 2026-12-01 review fix: avatar_enter_world / avatar_props used to be
    // created only when the world leg fired, so a run that timed out before
    // entering the world finalized with every REGISTERED anchor true (false
    // PASS). Both now sit in WORLD_ANCHORS and are registered false in
    // _initialize like the stage anchors.
    const runner = read(join('scripts', 'acceptance_runner.gd'));
    expect(runner).toContain('const WORLD_ANCHORS := ["avatar_enter_world", "avatar_props"]');
    const initStart = runner.indexOf('func _initialize');
    const initEnd = runner.indexOf('\nfunc ', initStart);
    const initBody = runner.slice(initStart, initEnd);
    const loop = initBody.indexOf('for key in WORLD_ANCHORS:');
    expect(loop).toBeGreaterThan(0);
    expect(initBody.slice(loop)).toMatch(/for key in WORLD_ANCHORS:\s*\n\s*anchors\[key\] = false/);
    // both registration loops run before the client app starts the chain
    expect(initBody.indexOf('app.start(')).toBeGreaterThan(loop);
    // finalize still fails on any anchor left false
    const finalizeStart = runner.indexOf('func _finalize');
    const finalizeBody = runner.slice(finalizeStart, runner.indexOf('\nfunc ', finalizeStart));
    expect(finalizeBody).toContain('if not anchors[key]:');
    expect(finalizeBody).toContain('passed = false');
  });

  it('socket close drops the half-received frame buffer', () => {
    // 2026-12-01 review fix: the loginapp->baseapp handoff closes and
    // reconnects in the same frame, so a stale _rxbuf would be decoded as
    // the start of the baseapp stream.
    const socket = read(join('scripts', 'kb', 'kb_socket.gd'));
    const closeStart = socket.indexOf('func close(');
    const closeBody = socket.slice(closeStart, socket.indexOf('\nfunc ', closeStart));
    expect(closeBody).toContain('_rxbuf.clear()');
    expect(closeBody.indexOf('_rxbuf.clear()')).toBeLessThan(closeBody.indexOf('disconnected.emit(reason)'));
    // the poll-side link-loss branch clears it too
    const pollStart = socket.indexOf('func poll()');
    const pollBody = socket.slice(pollStart, socket.indexOf('\nfunc ', pollStart));
    expect(pollBody).toContain('STATUS_ERROR or status == StreamPeerTCP.STATUS_NONE');
    expect(pollBody).toContain('_rxbuf.clear()');
  });

  it('datatypes bound the ARRAY count by the bytes left in the frame', () => {
    // 2026-12-01 review fix: a corrupt/hostile u32 count used to spin
    // range(count) through billions of reads returning 0 past the end.
    const datatypes = read(join('scripts', 'kb', 'datatypes.gd'));
    const arrayStart = datatypes.indexOf('"ARRAY":');
    const arrayBody = datatypes.slice(arrayStart, datatypes.indexOf('"FIXED_DICT":', arrayStart));
    expect(arrayBody).toContain('var count: int = r.u32()');
    expect(arrayBody).toContain('r.remaining()');
    expect(arrayBody).toContain('if count > left:');
    expect(arrayBody).toMatch(/if count > left:\s*\n\s*push_error\(/);
    expect(arrayBody).toMatch(/push_error\([^\n]*\n\s*return null/);
    // the bound sits before the item loop
    expect(arrayBody.indexOf('if count > left:')).toBeLessThan(arrayBody.indexOf('for _i in range(count)'));
  });

  it('is excluded from the VSIX', () => {
    const ignore = readFileSync(join(ROOT, '.vscodeignore'), 'utf8');
    expect(ignore).toContain('templates/godot-client/');
  });
});
