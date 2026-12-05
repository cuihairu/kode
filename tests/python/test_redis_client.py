# -*- coding: utf-8 -*-
"""Wire-format pins for the corpus RESP2 client (DEMO-GAME-041).

Runs against templates/assets/scripts/common/redis_client.py via the
shared pytest conftest path setup. Offline only: a scripted fake socket
stands in for the network, so every byte the client emits and every
reply shape it parses is pinned without a live redis (the real-machine
leg exercises the same face against redis-server).
"""
import os
import sys

sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "..", "..",
    "templates", "assets", "scripts", "common"))

import redis_client  # noqa: E402
from redis_client import (  # noqa: E402
    RedisClient,
    RedisError,
    ReplyParser,
    encode_command,
)


class FakeSocket(object):
    """Scripted socket: sends are recorded, receives replay a byte stream."""

    def __init__(self, script=b""):
        self.sent = []
        self._stream = script
        self.closed = False

    def sendall(self, data):
        self.sent.append(data)

    def recv(self, _size):
        chunk, self._stream = self._stream, b""
        return chunk

    def settimeout(self, _t):
        pass

    def close(self):
        self.closed = True


def _client(script, password=None, db=0):
    sock = FakeSocket(script)
    client = RedisClient(socket_factory=lambda: sock, password=password, db=db)
    return client, sock


def test_encode_command_builds_bulk_array():
    assert encode_command("PING") == b"*1\r\n$4\r\nPING\r\n"
    assert encode_command("ZADD", "key", 5, "1001:aaa") == (
        b"*4\r\n$4\r\nZADD\r\n$3\r\nkey\r\n$1\r\n5\r\n$8\r\n1001:aaa\r\n")
    # Scores must round-trip as integers, never "5.0".
    assert b"$1\r\n5\r\n$1\r\nm\r\n" in encode_command(
        "ZADD", "key", redis_client.format_score(5.0), "m")


def test_format_score_prefers_integer_form():
    assert redis_client.format_score(7) == "7"
    assert redis_client.format_score(7.0) == "7"
    assert float(redis_client.format_score(7.5)) == 7.5


def test_parser_simple_integer_bulk_and_array():
    parser = ReplyParser()
    parser.feed(b"+PONG\r\n:42\r\n$5\r\nhello\r\n*2\r\n:1\r\n$2\r\nhi\r\n")
    assert parser.next_reply() == "PONG"
    assert parser.next_reply() == 42
    assert parser.next_reply() == b"hello"
    assert parser.next_reply() == [1, b"hi"]
    assert parser.next_reply() is None


def test_parser_nil_bulk_and_nil_array():
    parser = ReplyParser()
    parser.feed(b"$-1\r\n*-1\r\n")
    assert parser.next_reply() is None  # nil bulk
    assert parser.next_reply() is None  # nil array


def test_parser_error_raises_redis_error():
    parser = ReplyParser()
    parser.feed(b"-ERR unknown command\r\n")
    try:
        parser.next_reply()
        raise AssertionError("error reply must raise RedisError")
    except RedisError as ex:
        assert "unknown command" in str(ex)


def test_parser_holds_partial_replies_until_complete():
    parser = ReplyParser()
    parser.feed(b"*2\r\n$3\r\nab")
    assert parser.next_reply() is None  # bulk payload + CRLF missing
    parser.feed(b"c\r\n:7\r\n")
    assert parser.next_reply() == [b"abc", 7]


def test_parser_replays_partial_nested_array():
    parser = ReplyParser()
    parser.feed(b"*2\r\n*2\r\n:1\r\n:2\r\n")
    assert parser.next_reply() is None  # inner array incomplete
    parser.feed(b":3\r\n")
    assert parser.next_reply() == [[1, 2], 3]


def test_client_handshake_auth_then_select():
    # kbe/src/lib/db_redis convention: AUTH before SELECT when a
    # password is configured; PING returns +PONG.
    script = b"+OK\r\n+OK\r\n+PONG\r\n"
    client, sock = _client(script, password="pw", db=3)
    assert client.ping() is True
    assert sock.sent == [
        b"*2\r\n$4\r\nAUTH\r\n$2\r\npw\r\n",
        b"*2\r\n$6\r\nSELECT\r\n$1\r\n3\r\n",
        b"*1\r\n$4\r\nPING\r\n",
    ]
    client.close()
    assert sock.closed


def test_client_zadd_zscore_zrevrank_zrevrange_zcard():
    script = (b"+OK\r\n"              # SELECT handshake
              b":1\r\n"                # ZADD fresh
              b"$3\r\n9.5\r\n"         # ZSCORE
              b":2\r\n"                # ZREVRANK
              b"*4\r\n$6\r\n1002:b\r\n$2\r\n20\r\n$6\r\n1001:a\r\n$2\r\n10\r\n"
              b":2\r\n")               # ZCARD
    client, sock = _client(script)
    assert client.zadd("kode:demo:rank:level", 10, "1001:a") == 1
    assert client.zscore("kode:demo:rank:level", "1001:a") == 9.5
    assert client.zrevrank("kode:demo:rank:level", "1001:a") == 2
    rows = client.zrevrange("kode:demo:rank:level", 0, 1)
    assert rows == [("1002:b", 20.0), ("1001:a", 10.0)]
    assert client.zcard("kode:demo:rank:level") == 2
    assert len(sock.sent) == 6  # handshake + five commands


def test_client_missing_member_reads_none():
    script = b"+OK\r\n$-1\r\n*-1\r\n"
    client, _sock = _client(script)
    assert client.zscore("board", "ghost") is None
    assert client.zrevrank("board", "ghost") is None


def test_client_reconnects_once_on_dropped_connection():
    first = FakeSocket(b"+OK\r\n+PONG\r\n")
    second = FakeSocket(b"+OK\r\n+PONG\r\n")
    socks = [first, second]
    client = RedisClient(socket_factory=lambda: socks.pop(0))
    assert client.ping() is True           # handshake + PING on first
    # Simulate a broken pipe: sendall raises on the live socket.
    first.sendall = lambda _data: (_ for _ in ()).throw(OSError("broken"))
    assert client.ping() is True           # retried on the fresh socket
    assert second.sent[-1] == b"*1\r\n$4\r\nPING\r\n"


def test_client_error_reply_surfaces_as_redis_error():
    # Both attempts see the same -ERR (first try + one reconnect retry).
    script = (b"+OK\r\n-ERR operation not permitted\r\n"
              b"+OK\r\n-ERR operation not permitted\r\n")
    client, _sock = _client(script)
    try:
        client.execute("FLUSHALL")
        raise AssertionError("error reply must surface as RedisError")
    except RedisError:
        pass
