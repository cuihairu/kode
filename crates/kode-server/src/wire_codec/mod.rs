//! The def-driven wire-format codec (KBEngine byte-for-byte compatible, C-15).
//!
//! message_table.rs only provides the message/property/method numbering table
//! (utype / alias id / component slots); this module adds the byte-level
//! codec: the full Datatype set, the property-update stream, method-call args,
//! and message frames — all little-endian (not network order, memorystream_converter.h:43-48), byte-for-byte compatible with the KBEngine
//! wire format. The golden samples (tests/golden/wire-parity.json) are normatively derived and carry `kbengine` source file:line provenance; `dump_wire_golden` has a built-in round-trip self-check.
//!
//! Layers:
//! - The pure positional codec layer [`encode_value`]/[`decode_value`] + [`WireCursor`]: zero def coupling,
//!   walks bytes purely by [`WireLayout`]. Scalar fixed-width, no varint (memorystream.h L221-333);
//!   STRING is NUL-terminated with no length prefix (L224-229/L319-330; decoding stops at NUL or a non-ASCII byte);
//!   UNICODE/BLOB/PYTHON* = uint32 LE length + bytes (appendBlob memorystream.h:551).
//! - The def-name resolution layer [`WireSchema`]: re-parses `types.xml`/`alias.xml` to recover
//!   FIXED_DICT field names and declaration order (the model `TypeNode::FixedDict.field_refs` drops names and flattens;
//!   <of> is unusable); [`WireSchema::resolve`] fetches a layout by name + a cycle guard.
//! - High-level entries: property-update stream, method-call args, message frames (see each function's header comment).
//!
//! PYTHON/PY_DICT/PY_TUPLE/PY_LIST are opaque byte passthrough: a u32-length frame whose payload is
//! the `script::Pickler::pickle` product (datatype.cpp:1225/1288/1288; PyDict/Tuple/List
//! inherit PythonType::addToStream, the same pickle path). kode is not a Python runtime, and the
//! pickle protocol version varies with the embedded Python build (a real cross-language caveat) — this module is
//! byte-for-byte responsible for the u32-length frame only; the pickle bytes themselves pass through opaque.
//!
//! All little-endian. The `.def` schema never goes on the wire (only utype/alias references travel; entitydef.cpp assembles);
//! malformed streams always `Err` (never panic); ARRAY decoding tolerates the stream ending early (datatype.cpp:1876-1884).

mod bytes;
mod cursor;
mod errors;
mod golden;
mod hex;
mod message_frame;
mod method_args;
mod property_stream;
mod schema;
mod types;
mod values;

pub use cursor::WireCursor;
pub use errors::WireError;
pub use golden::{dump_wire_golden, GOLDEN_REL_PATH, SCHEMA_FIXTURE_XML};
pub use hex::{from_hex, to_hex};
pub use message_frame::{decode_message_frame, encode_message_frame};
pub use method_args::{decode_method_args, encode_method_args, MethodCall, MethodRef};
pub use property_stream::{
    decode_property_stream, encode_property_stream, BasePropUtype, EntityRef, EntityRefKind,
    PropKind, PropertyEntry, PropertyMode,
};
pub use schema::{WireSchema, MAX_EXPANDED_NODES, MAX_TYPE_DEPTH};
pub use types::{EntityCallValue, WireField, WireLayout, WireValue};
pub use values::{decode_value, encode_value};
