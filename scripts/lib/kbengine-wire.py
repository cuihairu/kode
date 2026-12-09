"""Minimal KBEngine demo client wire (DEMO-GAME-042): loginapp and baseapp
handshakes, account login, and exposed BaseMethod calls from a real TCP
client.

Frame and stream layout mirror the engine the demo runs on
($KBE_ROOT/kbe/src: MemoryStream/Bundle framing, loginapp.cpp, baseapp.cpp,
lib/client_lib/entity.cpp):
  - TCP frame = <msgID:uint16 LE><len:uint16 LE><body>; `len` counts the body
    bytes only (Bundle::finiMessage subtracts the 16-bit id and length);
  - string = <length:uint32 LE including the NUL><utf8 bytes + NUL>;
    blob = <length:uint32 LE><bytes>;
  - loginapp: hello(version, scriptVersion, key blob) -> onHelloCB(...);
    login(clientType:int32, bindDatas blob, accountName, password, digest,
          forceInternalLogin:uint8) -> onLoginSuccessfully(accountName, ip,
          tcpPort:uint16, udpPort:uint16, blob) | onLoginFailed(code, blob);
  - baseapp: importClientMessages() -> onImportClientMessages(table) -- the
    table from which the client learns every id; hello(version,
    scriptVersion, key blob) -> onHelloCB; loginBaseapp(accountName,
    password) -> onCreatedProxies(rndUUID:uint64, eid:int32, entityType
    string). Base::onRemoteMethodCall(eid:int32, methodUID:uint16, args
    blob) is what a client sends to invoke an exposed BaseMethod of its
    Account proxy (BufferUnpacker::packBaseCallMessage); it is a FIXED frame,
    so its length already carries the argument count.
Message ids are never hardcoded: they come from the server table. Entity
type / method uids follow the engine's own assignment (entities.xml order,
def xpath order). Pure stdlib.
"""

import socket
import struct
import time
import xml.etree.ElementTree as ET

# Message-argument type id -> blob size in importClientMessages (EntityDef
# type ids: 1 uint64, 2 int64, 3 uint8, 4 blob, 5 uint16, 6 int32, 7 string;
# the demo interfaces declare no other message argument types).
# Upper bound of the sweep in DemoClient.loginapp_session: the highest
# client id of the demo interfaces (ClientInterface 87 + LoginappInterface
# ~30) plus headroom for future entries.
MAX_CLIENT_MESSAGE_ID = 200

MESSAGE_ARG_SIZE = {1: 8, 2: 8, 3: 1, 4: 4, 5: 2, 6: 4, 7: 4}


class WireError(RuntimeError):
    pass


def _xml_name(tag):
    return tag.rsplit("}", 1)[-1]


def entity_modules(entities_xml):
    """[(name, hasBase, hasCell, hasClient)] in entities.xml document order."""
    root = ET.parse(entities_xml).getroot()
    out = []
    for node in root:
        if not isinstance(node.tag, str):
            continue
        flag = lambda key: node.get(key, "").strip().lower() == "true"
        out.append((node.tag, flag("hasBase"), flag("hasCell"), flag("hasClient")))
    return out


def _method_entries(def_path):
    """[(section, name, utype-or-0)] in xpath order (XML_FOR_BEGIN)."""
    root = ET.parse(def_path).getroot()
    out = []
    for section in ("CellMethods", "BaseMethods", "ClientMethods"):
        node = root.find(section)
        if node is None:
            continue
        for method in node:
            utype = 0
            for arg in method:
                if not isinstance(arg.tag, str):
                    continue
                if _xml_name(arg.tag) == "Utype":
                    utype = int((arg.text or "0").strip())
            out.append((section, method.tag, utype))
    return out


def _loads_defs(has_base, has_cell, has_client):
    # isLoadScriptModule (entitydef.cpp): a module's defs load when any
    # component of the entity loads, so its methods take global uids. Account
    # is declared <Account hasClient="true"> and still owns reqCreateAvatar.
    return bool(has_base or has_cell or has_client)


def entity_utype(module_name, entities_xml):
    """Entity type id = index + 1 among modules whose defs load (cleared
    modules keep their g_scriptUtype slot), in entities.xml order: the uid is
    the type id the server sends in onCreatedProxies."""
    index = 0
    for name, has_base, has_cell, has_client in entity_modules(entities_xml):
        if _loads_defs(has_base, has_cell, has_client):
            index += 1
            if name == module_name:
                return index
    raise WireError(f"{module_name} is not declared in {entities_xml}")


def method_utype(module_name, method, entities_xml):
    """Entity method uid = position among the def methods (without an explicit
    Utype) of loading modules, handed out by g_methodUtypeAuto in module
    registration order (CellMethods, BaseMethods, ClientMethods)."""
    counter = 0
    def_dir = entities_xml.rsplit("/", 1)[0] + "/"
    for name, has_base, has_cell, has_client in entity_modules(entities_xml):
        if not _loads_defs(has_base, has_cell, has_client):
            continue
        for _section, mname, utype in _method_entries(f"{def_dir}entity_defs/{name}.def"):
            if utype == 0:
                counter += 1
            if name == module_name and mname == method:
                return utype or counter
    raise WireError(f"{module_name}.{method} is not a declared def method under {entities_xml}")


def pack_string(value):
    raw = value.encode("utf-8") + b"\x00"
    return struct.pack("<I", len(raw)) + raw


def pack_blob(value):
    return struct.pack("<I", len(value)) + value


class Stream:
    def __init__(self, data):
        self.data = data
        self.pos = 0

    def uint8(self):
        value = self.data[self.pos]
        self.pos += 1
        return value

    def uint16(self):
        value = struct.unpack_from("<H", self.data, self.pos)[0]
        self.pos += 2
        return value

    def int32(self):
        value = struct.unpack_from("<i", self.data, self.pos)[0]
        self.pos += 4
        return value

    def uint64(self):
        value = struct.unpack_from("<Q", self.data, self.pos)[0]
        self.pos += 8
        return value

    def string(self):
        size = struct.unpack_from("<I", self.data, self.pos)[0]
        self.pos += 4
        raw = self.data[self.pos:self.pos + size]
        self.pos += size
        return raw.rstrip(b"\x00").decode("utf-8", "replace")

    def blob(self):
        size = struct.unpack_from("<I", self.data, self.pos)[0]
        self.pos += 4
        raw = self.data[self.pos:self.pos + size]
        self.pos += size
        return raw


def parse_client_messages(stream):
    """onImportClientMessages -> {name: {"id", "msgLen", "args", "argType"}}.

    Row = <u16 id><i32 len><string name><u8 argType><u8 argc><u8... types>,
    with the string's NUL counted inside an aligned uint32. The decode is
    proven before it is trusted: walk exactly `count` rows and land on the
    end of the body, and every fixed row (type 0) must satisfy
    msgLen == 12 + sum(argument blobs)."""
    count = stream.uint16()
    table = {}
    for _ in range(count):
        msg_id = stream.uint16()
        msg_len = stream.int32()
        name = stream.string()
        arg_type = stream.uint8()
        argc = stream.uint8()
        args = [stream.uint8() for _ in range(argc)]
        table[name] = {"id": msg_id, "msgLen": msg_len, "args": args, "argType": arg_type}
    if stream.pos != len(stream.data):
        raise WireError(f"message table walk ended at {stream.pos} of {len(stream.data)}")
    for name, info in table.items():
        if info["argType"] != 0:
            continue
        expected = 12 + sum(MESSAGE_ARG_SIZE[t] for t in info["args"])
        if info["msgLen"] != expected:
            raise WireError(f"{name}: fixed msgLen {info['msgLen']} != {expected} from its args")
    return table


class Channel:
    def __init__(self, host, port, name):
        self.name = name
        self.sock = socket.create_connection((host, port), timeout=10)
        self.sock.settimeout(0.5)
        self.buffer = b""
        self.pending = []

    def send(self, msg_id, body):
        self.sock.sendall(struct.pack("<HH", msg_id, len(body)) + body)

    def recv_frame(self):
        while True:
            if len(self.buffer) >= 4:
                msg_id, length = struct.unpack_from("<HH", self.buffer, 0)
                if len(self.buffer) >= 4 + length:
                    body = self.buffer[4:4 + length]
                    self.buffer = self.buffer[4 + length:]
                    return msg_id, body
            chunk = self.sock.recv(65536)
            if not chunk:
                raise WireError(f"{self.name}: connection closed")
            self.buffer += chunk

    def wait(self, ids, timeout=10.0):
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                msg_id, body = self.recv_frame()
            except socket.timeout:
                continue
            if msg_id in ids:
                return msg_id, Stream(body)
            self.pending.append((msg_id, body))
        raise WireError(f"{self.name}: timed out waiting for ids {sorted(ids)}")

    def close(self):
        try:
            self.sock.close()
        except OSError:
            pass


class DemoClient:
    def __init__(self, host, loginapp_port, version, script_version):
        self.host = host
        self.loginapp_port = loginapp_port
        self.version = version
        self.script_version = script_version
        self.messages = {}

    def loginapp_session(self):
        """A loginapp channel holding a learned message table.

        importClientMessages' own id cannot be read from itself, so it is
        discovered by sweeping: every client id lies inside one small
        numbered range (ClientInterface is 87 entries; fixed ids interleave
        with it), and the loginapp closes any channel that talks before a
        successful hello. Sweep ids from 1 and keep the table the first
        accepted frame carries -- it lists every id, including its own."""
        last_error = None
        for msg_id in range(1, MAX_CLIENT_MESSAGE_ID + 1):
            ch = Channel(self.host, self.loginapp_port, "loginapp")
            try:
                ch.send(msg_id, b"")
                frame_id, body = ch.recv_frame()
            except (WireError, socket.timeout, OSError) as error:
                ch.close()
                last_error = error
                if isinstance(error, socket.timeout):
                    break
                continue
            table = parse_client_messages(Stream(body))
            if "Hello" not in table or "onHelloCB" not in table or "importClientMessages" not in table:
                ch.close()
                last_error = WireError(f"frame {frame_id} is not a client message table")
                continue
            self.messages = table
            return ch
        raise WireError(f"could not learn the client message table: {last_error}")

    def _hello(self, ch):
        ch.send(self.messages["Hello"]["id"], pack_string(self.version) + pack_string(self.script_version)
                + pack_blob(b""))
        _, stream = ch.wait({self.messages["onHelloCB"]["id"]}, timeout=20)
        stream.string()
        stream.string()

    def create_account(self, name, password):
        """0 = created; any other engine code (e.g. already exists) is
        returned as-is, not raised."""
        ch = self.loginapp_session()
        try:
            self._hello(ch)
            ch.send(self.messages["reqCreateAccount"]["id"],
                    pack_string(name) + pack_string(password) + pack_blob(b""))
            _, stream = ch.wait({self.messages["onCreateAccountResult"]["id"]})
            return stream.int32()
        finally:
            ch.close()

    def login_baseapp(self, name, password, digest=""):
        """loginapp login + baseapp login: returns (channel, eid, baseapp
        tcp port, account entity type)."""
        ch = self.loginapp_session()
        try:
            self._hello(ch)
            ch.send(self.messages["login"]["id"],
                    struct.pack("<i", 2) + pack_blob(b"") + pack_string(name) + pack_string(password)
                    + pack_string(digest) + struct.pack("<B", 0))
            msg_id, stream = ch.wait({self.messages["onLoginSuccessfully"]["id"],
                                      self.messages["onLoginFailed"]["id"]}, timeout=20)
            if msg_id == self.messages["onLoginFailed"]["id"]:
                raise WireError(f"loginapp login failed for {name}: code={stream.int32()}")
            stream.string()
            address = stream.string()
            tcp_port = stream.uint16()
        finally:
            ch.close()
        host = address if address not in ("0.0.0.0", "") else self.host
        ch = Channel(host, tcp_port, "baseapp")
        try:
            self._hello(ch)
            ch.send(self.messages["loginBaseapp"]["id"], pack_string(name) + pack_string(password))
            msg_id, stream = ch.wait({self.messages["onCreatedProxies"]["id"],
                                      self.messages["onLoginBaseappFailed"]["id"]}, timeout=20)
            if msg_id == self.messages["onLoginBaseappFailed"]["id"]:
                raise WireError(f"baseapp login failed for {name}: code={stream.int32()}")
            stream.uint64()
            eid = stream.int32()
            return ch, eid, tcp_port, stream.string()
        except (WireError, OSError):
            ch.close()
            raise

    def call_base_method(self, ch, eid, method_uid, args_blob):
        """BufferUnpacker::packBaseCallMessage (onRemoteMethodCall, fixed)."""
        ch.send(self.messages["onRemoteMethodCall"]["id"],
                struct.pack("<iH", eid, method_uid) + args_blob)
