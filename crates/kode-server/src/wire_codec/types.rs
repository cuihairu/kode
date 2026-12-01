// ---------------------------------------------------------------------------
// wire model types
// ---------------------------------------------------------------------------

use serde::{Deserialize, Serialize};

// ---------------------------------------------------------------------------
// types
// ---------------------------------------------------------------------------

/// Pure positional layout (zero def coupling, for byte-by-byte encoding). FixedDict key order = types.xml declaration order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub enum WireLayout {
    U8,
    U16,
    U32,
    U64,
    I8,
    I16,
    I32,
    I64,
    F32,
    F64,
    Bool,
    Str,
    Unicode,
    Blob,
    /// PYTHON (payload = pickle bytes, passed through).
    Py,
    /// PY_DICT (pickle bytes, passed through).
    PyDict,
    /// PY_TUPLE (pickle bytes, passed through).
    PyTuple,
    /// PY_LIST (pickle bytes, passed through).
    PyList,
    /// ENTITYCALL: 16-byte fixed structure (id i32 + component_id u64 + call_type u16 + script_uid u16).
    EntityCall,
    Vec2,
    Vec3,
    Vec4,
    Array(Box<WireLayout>),
    FixedDict(Vec<WireField>),
}

/// FIXED_DICT field (name + layout), in types.xml declaration order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WireField {
    pub name: String,
    pub layout: WireLayout,
}

/// Tagged value (lossless round trip; container position order guarantees byte-exactness). The PYTHON family = opaque pickle bytes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum WireValue {
    U8(u8),
    U16(u16),
    U32(u32),
    U64(u64),
    I8(i8),
    I16(i16),
    I32(i32),
    I64(i64),
    F32(f32),
    F64(f64),
    Bool(bool),
    /// STRING (ASCII subset, NUL terminated; decoding stops at non-ASCII).
    Str(String),
    /// UNICODE (u32 length + UTF-8 bytes).
    Unicode(Vec<u8>),
    /// BLOB (u32 length + bytes).
    Blob(Vec<u8>),
    /// PYTHON (u32 length + pickle bytes).
    Py(Vec<u8>),
    /// PY_DICT (u32 length + pickle bytes).
    PyDict(Vec<u8>),
    /// PY_TUPLE (u32 length + pickle bytes).
    PyTuple(Vec<u8>),
    /// PY_LIST (u32 length + pickle bytes).
    PyList(Vec<u8>),
    /// ENTITYCALL (id, component_id, call_type, script_uid) -- 16 bytes fixed.
    EntityCall(EntityCallValue),
    Vec2([f32; 2]),
    Vec3([f32; 3]),
    Vec4([f32; 4]),
    Array(Vec<WireValue>),
    FixedDict(Vec<WireValue>),
}

/// ENTITYCALL value (id i32 + component_id u64 + call_type u16 + script_uid u16).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct EntityCallValue {
    pub id: i32,
    pub component_id: u64,
    pub call_type: u16,
    pub script_uid: u16,
}
