"""Minimal KBEngine demo client wire (DEMO-GAME-042): loginapp login and
baseapp login, and exposed BaseMethod calls, from a real TCP client.

Frame and stream layout mirror the engine the demo runs on
($KBE_ROOT/kbe/src: MemoryStream/Bundle/Packet framing, loginapp.cpp,
baseapp.cpp):
  - TCP chunk = <msgID:uint16 LE><len:uint16 LE><body>, where `len` is the
    length of THIS chunk's body bytes (Bundle::finiMessage). One message may
    span several chunks: the receiver appends bodies to a per-message
    MemoryStream until `len` bytes are in, so on the wire a message is a
    <msgID><len><body> stream. A variable-length message whose body is at
    least NETWORK_MESSAGE_MAX_SIZE (65535) bytes carries that sentinel and a
    uint32 extended length after it;
  - string = NUL-terminated bytes (Bundle appends value + NUL; the unused
    high byte of the write buffer is zero, so no length prefix precedes it);
    blob = <length:uint32 LE><bytes>;
  - loginapp: hello(version, scriptVersion, key blob) -> onHelloCB |
    onVersionNotMatch | onScriptVersionNotMatch; login(clientType:int32,
    accountName, password, bindDatas blob, digest string) ->
    onLoginSuccessfully(accountName, ip, tcpPort:uint16, udpPort:uint16,
    blob) | onLoginFailed(code, blob);
  - baseapp: importClientMessages(207 -> 518, its own table); hello(id
    Baseapp_hello) -> onHelloCB; importClientEntityDef(208 -> 519);
    loginBaseapp(accountName, password) ->
    onCreatedProxies(rndUUID:uint64, eid:int32, entityType string). Base::
    onRemoteMethodCall(eid:int32, methodUID:uint16, args blob) is what a
    client sends to invoke an exposed BaseMethod of its Account proxy
    (BufferUnpacker::packBaseCallMessage); it is a FIXED frame, so its length
    already carries the argument count.
The login response carries no message table, so message ids come from the
server's onImportClientMessages, read over a throwaway channel (any message
on a channel gets it condemned on the next read, so discovery, login and the
baseapp each own their channel). Entity type / method uids follow the
engine's own assignment (entities.xml order, def xpath order). Pure stdlib.
"""

import socket
import struct
import time
import xml.etree.ElementTree as ET

# Message-argument type id -> blob size in importClientMessages (EntityDef
# type ids: 1 uint64, 2 int64, 3 uint8, 4 blob, 5 uint16, 6 int32, 7 string;
# the demo interfaces declare no other message argument types).
# Upper bound of the sweep in DemoClient.loginapp_session: the loginapp's
# client table of the demo (ClientInterface 87 + exposed LoginappInterface
# ~30 entries) numbers up to 521 (onHelloCB) on the vendored binary; the
# login request itself is fixed at 3 and is never asked (the table id is
# below it, so the sweep only probes past TABLE_PROBE_FIRST_ID).
MAX_CLIENT_MESSAGE_ID = 600
# The demo's versions (kbengine.xml: <version> 2.5.10, <script_version>
# 0.1.0): a hello carrying anything else is answered with
# onVersionNotMatch/onScriptVersionNotMatch, never with onHelloCB.
DEFAULT_CLIENT_VERSION = "2.5.10"
DEFAULT_SCRIPT_VERSION = "0.1.0"
# The client table id is found by sweeping, then fixed for the session: the
# ids 1..5 are fixed (2 reqCreateAccount, 3 login, 4 hello, 5
# importClientMessages), and every id past them is assigned in interface order
# and no compile-time formula survives the vendored binary (the table request
# itself answered on 49.. no earlier build, the demo build answers only 5).
# Below the floor sit ids whose answers are destructive for a probe (a login
# or an account create), so the sweep starts past them and falls back to the
# fixed import id.
TABLE_PROBE_FIRST_ID = 49
# Baseapp_importClientMessages: fixed on the baseapp in
# messages_fixed_defaults.xml (the JS SDK sends it as 207).
BASEAPP_TABLE_REQUEST_ID = 207
# importClientMessages, fixed in messages_fixed_defaults.xml.
TABLE_REQUEST_ID = 5
# ServerApp::hello, fixed in messages_fixed_defaults.xml (answered on the
# baseapp; the loginapp has no such entry).
HELLO_REQUEST_ID = 4
# CLIENT_CTYPE for a real client (loginapp.cpp maps it to CLIENT_TYPE;
# CLIENT_TYPE_WEB == 2 in common.h): every other value is a bot/internal
# lane with different script paths.
CLIENT_TYPE_WEB = 2

# TCPPacket::maxBufferSize() = PACKET_MAX_SIZE_TCP, NETWORK_MESSAGE_MAX_SIZE.
PACKET_SIZE = 1460
NETWORK_MESSAGE_MAX_SIZE = 65535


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
    # Bundle::operator<<(std::string): the bytes and their NUL, no length.
    return value.encode("utf-8") + b"\x00"


def pack_blob(value):
    return struct.pack("<I", len(value)) + value


# Empty key blob of a hello / empty bind data of a login.
EMPTY_BLOB = b"\x00\x00\x00\x00"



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

    def int16(self):
        value = struct.unpack_from("<h", self.data, self.pos)[0]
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
        end = self.data.index(b"\x00", self.pos)
        raw = self.data[self.pos:end]
        self.pos = end + 1
        return raw.decode("utf-8", "replace")

    def blob(self):
        size = struct.unpack_from("<I", self.data, self.pos)[0]
        self.pos += 4
        raw = self.data[self.pos:self.pos + size]
        self.pos += size
        return raw


def parse_client_messages(stream, request_id=None):
    """onImportClientMessages -> {name: {"id", "msgLen", "args", "argType"}}.

    Row = <u16 id><i16 len><name bytes + NUL><u8 argType><u8 argc><u8...
    types>. The server writes the rows with `bundle << name` but the len is
    a bare int16 (0xff0000 = variable), and an int16 write shifts a string
    that follows one exactly two bytes late in the frame. The two paths
    disagree on where the name starts: a row whose len is 0xff0000 has its
    name start 2 bytes late (the name's NUL then sits 3 bytes past its
    start), while a non-negative len keeps the name at the plain offset.
    `request_id` drops that row: the server tells a client to drop the
    import request from its table. The loginapp builds its table in two
    legs (its own exposed messages, then the client interface), and ids are
    the very ids to use."""
    count = stream.uint16()
    table = {}
    for _ in range(count):
        msg_id = stream.uint16()
        msg_len = stream.int16()
        if msg_len < 0:
            end = stream.data.index(b"\x00", stream.pos + 3)
            name = stream.data[stream.pos + 2:end].decode("utf-8", "replace")
            stream.pos = end + 1
        else:
            name = stream.string()
        arg_type = stream.uint8()
        argc = stream.uint8()
        args = [stream.uint8() for _ in range(argc)]
        table[name] = {"id": msg_id, "msgLen": msg_len, "args": args, "argType": arg_type}
    if not table or not all(info["id"] >= 1 for info in table.values()):
        raise WireError("message table has an empty or zero id")
    if request_id is not None:
        for name in [n for n, info in table.items() if info["id"] == request_id]:
            del table[name]
    return table


class Channel:
    def __init__(self, host, port, name):
        self.name = name
        self.sock = socket.create_connection((host, port), timeout=10)
        self.sock.settimeout(0.5)
        self.buffer = b""
        self.pending = []

    def send(self, msg_id, body=b""):
        # One message is one TCP packet: <msgID u16><len u16><body>, len =
        # the body's own length. The receiver reads exactly `len` bytes and
        # hands them to the handler; it does not join chunks across packets,
        # and the channel's receive window (2048 bytes) condemns a sender
        # that outpaces its reads.
        if 0 < len(body) < PACKET_SIZE:
            self.sock.sendall(struct.pack("<HH", msg_id, len(body)) + body)
        elif body:
            # NN (NETWORK_MESSAGE_MAX_SIZE) then a u32 length announces a
            # body longer than one packet.
            self.sock.sendall(struct.pack("<HHI", msg_id, NETWORK_MESSAGE_MAX_SIZE,
                                          len(body)) + body)
        else:
            # A body of 0 stays <id><0>, which the receiver treats as the
            # whole message; it clears the size escape, so it reaches the
            # handler whatever that handler's argument types are.
            self.sock.sendall(struct.pack("<HH", msg_id, 0))

    def _recv_chunk(self):
        while True:
            if len(self.buffer) < 4:
                self._fill()
                continue
            msg_id, length = struct.unpack_from("<HH", self.buffer, 0)
            if len(self.buffer) < 4 + length:
                self._fill()
                continue
            chunk = self.buffer[4:4 + length]
            self.buffer = self.buffer[4 + length:]
            return msg_id, chunk

    def recv_message(self):
        """The next complete message body: chunks are joined until the
        message declares (sentinel head) or reaches (chunk count x packet
        size) its length."""
        msg_id, body = self._recv_chunk()
        if len(body) >= 4 and struct.unpack_from("<H", body, 0)[0] == NETWORK_MESSAGE_MAX_SIZE:
            expected = struct.unpack_from("<I", body, 0)[0]
            body = body[4:]
        else:
            expected = None
        while (expected is not None and len(body) < expected) or \
                (expected is None and len(body) % PACKET_SIZE == 0):
            chunk_id, chunk = self._recv_chunk()
            if chunk_id != msg_id:
                raise WireError(f"{self.name}: message {msg_id} interrupted by {chunk_id}")
            body += chunk
        return msg_id, body

    def _fill(self):
        data = self.sock.recv(65536)
        if not data:
            raise WireError(f"{self.name}: connection closed")
        self.buffer += data

    def recv_message_within(self, timeout=2.0):
        """The next message, or None when the server stays silent for
        `timeout` (probes reading the loginapp's short answers)."""
        previous = self.sock.gettimeout()
        self.sock.settimeout(timeout)
        try:
            return self.recv_message()
        except socket.timeout:
            return None
        finally:
            self.sock.settimeout(previous)

    def wait(self, ids, timeout=10.0):
        for msg_id, body in self.pending:
            if msg_id in ids:
                self.pending.remove((msg_id, body))
                return msg_id, Stream(body)
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            try:
                msg_id, body = self.recv_message()
            except socket.timeout:
                continue
            if msg_id in ids:
                return msg_id, Stream(body)
            self.pending.append((msg_id, body))
        raise WireError(f"{self.name}: timed out waiting for ids {list(ids)}")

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
        """Learn the client message table (self.messages) and return a fresh
        channel that has completed the hello handshake (login is sent on it).

        importClientMessages' own id cannot be read from itself, so it is
        found by sweeping: every probe is a fresh channel, so an id the
        loginapp does not know is only logged and condemned, and the table
        id answers once with msgID 518."""
        hello = (pack_string(self.version or DEFAULT_CLIENT_VERSION)
                 + pack_string(self.script_version or DEFAULT_SCRIPT_VERSION)
                 + EMPTY_BLOB)
        last_error = None
        # Id 5 (fixed importClientMessages) is the id of this engine build;
        # ids 49.. first so a future build that numbers it later is found
        # without ever tripping the id-5 answer.
        for msg_id in list(range(TABLE_PROBE_FIRST_ID, MAX_CLIENT_MESSAGE_ID + 1)) + [TABLE_REQUEST_ID]:
            ch = Channel(self.host, self.loginapp_port, "loginapp")
            table = self._table(ch, msg_id, hello)
            ch.close()
            if table is None:
                last_error = WireError(f"probe {msg_id}: no client message table")
                continue
            self.messages = table
            # The loginapp answers the table and then condemns (closes) the
            # probe channel, so the session is a new channel: hello, then
            # login.
            ch = Channel(self.host, self.loginapp_port, "loginapp")
            try:
                self._hello(ch)
            except WireError:
                ch.close()
                raise
            return ch
        raise WireError(f"could not learn the client message table: {last_error}")

    def _table(self, ch, msg_id, hello):
        """Ask `msg_id` for the table; the parsed table or None (an unknown
        id is logged and the channel condemned; the table request right
        after start can also stay silent while initProgress < 1)."""
        try:
            ch.send(msg_id, hello)
            # The baseapp answers the first table request after a short
            # keepalive (~1 s); client ids answer within milliseconds. The
            # loginapp probe sweep uses one short read per id (0.3 s).
            frame = ch.recv_message_within(timeout=2.0)
        except (WireError, socket.timeout, OSError):
            return None
        if frame is None:
            return None
        try:
            # The server telling a client to drop its own request row: an
            # import row passes its request id as the id to drop.
            return parse_client_messages(Stream(frame[1]), msg_id)
        except (WireError, struct.error, IndexError):
            return None

    def message_id(self, name):
        """The table's id for `name` (exact row, else its unique suffix).
        Rows that follow the 0xff0000-len marker in the frame lose their
        first two name bytes, so the suffix is what a row is matched on
        ("seapp_hello" carries "Baseapp_hello", whose last byte is kept)."""
        info = self.messages.get(name)
        if info is None:
            matches = [i for key, i in self.messages.items() if key.endswith(name)]
            if len(matches) != 1:
                raise WireError(f"{name}: {len(matches)} table entries match")
            info = matches[0]
        return info["id"]

    def _hello(self, ch):
        # ServerApp::hello on the loginapp: its answer is either onHelloCB
        # (versions accepted; the channel then carries the login) or one of
        # the version-mismatch replies.
        ch.send(HELLO_REQUEST_ID, pack_string(self.version or DEFAULT_CLIENT_VERSION)
                + pack_string(self.script_version or DEFAULT_SCRIPT_VERSION) + EMPTY_BLOB)
        _, _stream = ch.wait({self.message_id("onHelloCB")}, timeout=20)

    def _baseapp_hello(self, ch):
        # Baseapp::hello is exposed in the baseapp table (Baseapp_hello, id
        # 200); its fixed id 4 is not a baseapp entry, and a message it does
        # not know is dropped silently. The baseapp registers an external
        # channel with the ClientInterface table once its baseapp table has
        # been sent (its first request answers after a short keepalive), so
        # hello and the rest of the leg follow on the same channel.
        hello = (pack_string(self.version or DEFAULT_CLIENT_VERSION)
                 + pack_string(self.script_version or DEFAULT_SCRIPT_VERSION)
                 + EMPTY_BLOB)
        ch.send(self.message_id("Baseapp_hello"), hello)
        _, stream = ch.wait({self.message_id("onHelloCB")}, timeout=20)
        stream.string()
        stream.string()

    def create_account(self, name, password):
        """0 = created; any other engine code (e.g. already exists) is
        returned as-is, not raised."""
        ch = self.loginapp_session()
        try:
            # Loginapp::reqCreateAccount reads `s >> accountName >> password`
            # and then `readBlob(datas)`: the last four bytes are the blob
            # length, so the trailing EMPTY_BLOB is the bind-datas blob.
            ch.send(self.message_id("reqCreateAccount"),
                    pack_string(name) + pack_string(password) + EMPTY_BLOB)
            _, stream = ch.wait({self.message_id("onCreateAccountResult")})
            return stream.int32()
        finally:
            ch.close()

    def _login_send(self, ch, name, password, digest=""):
        # Loginapp::login:: reads tctype:int32, `s >> loginName`,
        # `s >> password`, then a bind-datas `readBlob`, then (when the
        # digest is enforced) a client digest string. The logout request the
        # same handler serves reads the name only, which is why its short
        # frame works; for `login` the name must be followed by a password
        # NUL and by a 4-byte blob length, and a stream shorter than that
        # parses as an empty name (SERVER_ERR_NAME, 5). `readBlob` accepts a
        # length shorter than what follows, so the blob is the empty one
        # and the digest string is the trailing field.
        body = struct.pack("<i", CLIENT_TYPE_WEB) + pack_string(name) + pack_string(password) \
            + EMPTY_BLOB + pack_string(digest)
        ch.send(self.message_id("login"), body)

    def login_baseapp(self, name, password, digest=""):
        """loginapp login + baseapp login: returns (channel, eid, baseapp
        tcp port, account entity type).

        The loginapp handshake ends at hello; `login` is a second request on
        the same channel and its answer names the address of the baseapp to
        continue on."""
        ch = self.loginapp_session()
        try:
            self._login_send(ch, name, password, digest)
            msg_id, stream = ch.wait({self.message_id("onLoginSuccessfully"),
                                      self.message_id("onLoginFailed")}, timeout=20)
            if msg_id == self.message_id("onLoginFailed"):
                raise WireError(f"loginapp login failed for {name}: code={stream.int32()}")
            stream.string()
            address = stream.string()
            tcp_port = stream.uint16()
        finally:
            ch.close()
        host = address if address not in ("0.0.0.0", "") else self.host
        # The baseapp leg repeats the loginapp leg's bootstrap on the same
        # channel: its table (importClientMessages 207 -> 518) names
        # hello/loginBaseapp, and loginBaseapp needs the entity def import
        # (208 -> 519) first. `loginBaseapp` is Baseapp_loginBaseapp (202,
        # not the fixed 3).
        hello = (pack_string(self.version or DEFAULT_CLIENT_VERSION)
                 + pack_string(self.script_version or DEFAULT_SCRIPT_VERSION)
                 + EMPTY_BLOB)
        ch = Channel(host, tcp_port, "baseapp")
        try:
            for _ in range(3):
                table = self._table(ch, BASEAPP_TABLE_REQUEST_ID, hello)
                # The baseapp's request row may come back under a shifted
                # name; rows already known keep their full name.
                for table_name, info in (table or {}).items():
                    self.messages.setdefault(table_name, info)
                if table and any(name.endswith("hello") for name in table):
                    break
            else:
                raise WireError("baseapp: no client message table")
            self._baseapp_hello(ch)
            ch.send(self.message_id("Baseapp_importClientEntityDef"), hello)
            ch.wait({self.message_id("onImportClientEntityDef")}, timeout=30)
            ch.send(self.message_id("Baseapp_loginBaseapp"),
                    pack_string(name) + pack_string(password))
            msg_id, stream = ch.wait({self.message_id("onCreatedProxies"),
                                      self.message_id("onLoginBaseappFailed")}, timeout=20)
            if msg_id == self.message_id("onLoginBaseappFailed"):
                raise WireError(f"baseapp login failed for {name}: code={stream.int32()}")
            stream.uint64()
            eid = stream.int32()
            return ch, eid, tcp_port, stream.string()
        except (WireError, OSError):
            ch.close()
            raise

    def call_base_method(self, ch, eid, method_uid, args_blob):
        """BufferUnpacker::packBaseCallMessage (onRemoteMethodCall, fixed)."""
        ch.send(self.message_id("onRemoteMethodCall"),
                struct.pack("<iH", eid, method_uid) + args_blob)
