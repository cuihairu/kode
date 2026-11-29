extends RefCounted
# Bootstrap message ids — the only ids usable before the 518 message-table
# import lands (mirrors the JS SDK static table in kbengine.js).
#
# Every other message is resolved BY NAME from the table carried by
# Client_onImportClientMessages (518), so the skeleton hardcodes nothing the
# server can move. Send-side names carry the server prefix ("Loginapp_hello",
# "Baseapp_loginBaseapp", ...); receive-side handlers dispatch on "Client_*"
# names; ids stay untouched.

# Fixed, argument-less import requests the client sends right after connect.
const LOGINAPP_IMPORT_CLIENT_MESSAGES := 5
const BASEAPP_IMPORT_CLIENT_MESSAGES := 207
const BASEAPP_IMPORT_CLIENT_ENTITY_DEF := 208

# First variable-length message the server pushes (arrives before any table).
const CLIENT_ON_IMPORT_CLIENT_MESSAGES := 518

# Variable-length messages write a u16 payload length after the msg id; when
# the payload is >= 65535 bytes the u16 carries 65535 and a real u32 length
# follows (KBEngine Bundle framing escape).
const LEN_ESCAPE := 65535

# KBEngine builtin datatype names the alias section can reference.
const BUILTIN_TYPES := [
	"INT8", "INT16", "INT32", "INT64",
	"UINT8", "UINT16", "UINT32", "UINT64",
	"FLOAT", "DOUBLE",
	"STRING", "UNICODE_STRING",
	"PYTHON", "PY_DICT", "PY_LIST", "PY_TUPLE",
	"FIXED_DICT", "ARRAY", "BLOB",
	"VECTOR2", "VECTOR3", "VECTOR4",
]
