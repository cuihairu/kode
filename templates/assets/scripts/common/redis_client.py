# -*- coding: utf-8 -*-
"""Minimal RESP2 redis client (DEMO-GAME-041).

The ranking boards live in redis sorted sets; this module is the
script-side connection face (stdlib socket only, so the pytest corpus
can pin the wire format offline and the engine needs no third-party
dependency -- the ioredis ruling of KODE-REDIS-LIB-001 is about the
kode TS backend face, not this corpus face).

Wire facts pinned here:
- commands are RESP2 arrays of bulk strings ("*N\\r\\n" + "$len\\r\\n<data>\\r\\n");
- replies are the five RESP2 types (+simple, -error, :int, $bulk, *array);
- the handshake follows the engine's kbe/src/lib/db_redis convention:
  AUTH (only when a password is configured) before SELECT of the db
  index; PING afterwards must return PONG.
"""


class RedisError(Exception):
    """Raised for protocol errors and redis error replies (-...)."""


# Sentinel returned by ReplyParser._parse_one while the buffer holds an
# incomplete reply. Nil replies parse as plain None -- the two states
# must never blur, or a nil bulk would look like "wait for more bytes"
# and stall the client (that stall is exactly what a naive None-is-
# incomplete parser does on $-1 / *-1 replies).
_INCOMPLETE = object()


def encode_command(*args):
    """Encode a command as a RESP2 array of bulk strings."""
    parts = [b"*%d\r\n" % len(args)]
    for arg in args:
        data = arg if isinstance(arg, bytes) else str(arg).encode("utf-8")
        parts.append(b"$%d\r\n" % len(data))
        parts.append(data)
        parts.append(b"\r\n")
    return b"".join(parts)


class ReplyParser(object):
    """Incremental RESP2 reply parser (one reply per next_reply call).

    Feed raw socket bytes with feed(); next_reply() returns None while
    the buffer holds an incomplete reply, otherwise a parsed value:
    simple -> str, error -> raises RedisError, integer -> int,
    bulk -> bytes or None (nil), array -> list.
    """

    def __init__(self):
        self._buf = b""

    def feed(self, data):
        self._buf += data

    def _read_line(self):
        pos = self._buf.find(b"\r\n")
        if pos < 0:
            return None
        line = self._buf[:pos]
        self._buf = self._buf[pos + 2:]
        return line

    def _read_bulk(self, length):
        if length < 0:
            return None  # RESP2 nil bulk
        need = length + 2  # payload + trailing CRLF
        if len(self._buf) < need:
            return _INCOMPLETE
        data = self._buf[:length]
        self._buf = self._buf[length:]
        if not self._buf.startswith(b"\r\n"):
            raise RedisError("bulk reply missing CRLF terminator")
        self._buf = self._buf[2:]
        return data

    def _parse_one(self):
        """Parse one reply from the buffer. Returns _INCOMPLETE while
        bytes are missing, otherwise the value (None = RESP2 nil)."""
        if not self._buf:
            return _INCOMPLETE
        snapshot = self._buf
        marker = self._buf[:1]
        line = self._read_line()
        if line is None:
            return _INCOMPLETE
        body = line[1:]
        if marker == b"+":
            return body.decode("utf-8")
        if marker == b"-":
            raise RedisError(body.decode("utf-8"))
        if marker == b":":
            return int(body)
        if marker == b"$":
            return self._read_bulk(int(body))
        if marker == b"*":
            count = int(body)
            if count < 0:
                return None  # RESP2 nil array
            items = []
            for _ in range(count):
                item = self._parse_one()
                if item is _INCOMPLETE:
                    # Partial nested reply: replay the whole array once
                    # the rest of the bytes arrive (snapshot rollback).
                    self._buf = snapshot
                    return _INCOMPLETE
                items.append(item)
            return items
        raise RedisError("unknown reply marker %r" % marker)

    def next_reply(self):
        """Two-state test face: incomplete replies also read as None
        (the client rides _parse_one, which keeps the three states)."""
        reply = self._parse_one()
        return None if reply is _INCOMPLETE else reply


def format_score(score):
    """Format a sorted-set score the way redis accepts it back."""
    if float(score) == int(score):
        return "%d" % int(score)
    return repr(float(score))


class RedisClient(object):
    """Synchronous one-connection-at-a-time redis client.

    The engine script thread tolerates short blocking socket calls
    against a local redis (same assumption the raw database command
    face makes). A dropped connection is re-established once per
    execute; protocol errors surface as RedisError.
    """

    def __init__(self, host="127.0.0.1", port=6379, password=None, db=0,
                 timeout=2.0, socket_factory=None):
        self._host = host
        self._port = port
        self._password = password
        self._db = db
        self._timeout = timeout
        self._socket_factory = socket_factory
        self._sock = None
        self._parser = ReplyParser()

    # -- connection ---------------------------------------------------
    def _connect(self):
        if self._socket_factory is not None:
            self._sock = self._socket_factory()
        else:
            import socket
            self._sock = socket.create_connection(
                (self._host, self._port), self._timeout)
            self._sock.settimeout(self._timeout)
        self._parser = ReplyParser()
        if self._password:
            self._raw("AUTH", self._password)
        self._raw("SELECT", self._db)

    def close(self):
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
            self._sock = None

    def _send(self, data):
        self._sock.sendall(data)

    def _recv_reply(self):
        while True:
            reply = self._parser._parse_one()
            if reply is not _INCOMPLETE:
                return reply
            chunk = self._sock.recv(4096)
            if not chunk:
                raise RedisError("connection closed mid-reply")
            self._parser.feed(chunk)

    def _raw(self, *args):
        """One command exchange with no reconnect logic (the handshake
        and the single reconnect retry both ride this; nesting the
        handshake inside execute() would recurse on handshake failure)."""
        self._send(encode_command(*args))
        return self._recv_reply()

    def execute(self, *args):
        """Run one command; reconnect once on a broken connection."""
        if self._sock is None:
            self._connect()  # handshake failures propagate, no retry
        try:
            return self._raw(*args)
        except (OSError, RedisError):
            # A stale connection (server restart, idle timeout) retries
            # once on a fresh socket; a real protocol error fails the
            # fresh handshake the same way, so one retry is the cap.
            self.close()
            self._connect()
            return self._raw(*args)

    # -- command faces -------------------------------------------------
    def ping(self):
        return self.execute("PING") == "PONG"

    def zadd(self, key, score, member):
        return int(self.execute("ZADD", key, format_score(score), member))

    def zscore(self, key, member):
        got = self.execute("ZSCORE", key, member)
        if got is None:
            return None
        return float(got)

    def zrevrank(self, key, member):
        got = self.execute("ZREVRANK", key, member)
        if got is None:
            return None
        return int(got)

    def zrevrange(self, key, start, stop):
        got = self.execute("ZREVRANGE", key, start, stop, "WITHSCORES")
        rows = []
        for i in range(0, len(got), 2):
            rows.append((got[i].decode("utf-8"), float(got[i + 1])))
        return rows

    def zcard(self, key):
        return int(self.execute("ZCARD", key))
