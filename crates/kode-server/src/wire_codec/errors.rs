// ---------------------------------------------------------------------------
// Errors (hand-written Display + std::error::Error; no thiserror dependency)
// ---------------------------------------------------------------------------

use std::fmt;

use super::schema::{MAX_EXPANDED_NODES, MAX_TYPE_DEPTH};

// ---------------------------------------------------------------------------
// Errors (hand-written Display + std::error::Error; no thiserror dependency)
// ---------------------------------------------------------------------------

/// Encode/decode error (malformed streams always return this type, never panic).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WireError {
    /// Type name not registered in the schema/builtin table.
    UnknownType(String),
    /// Type cycle at parse time.
    Cycle(String),
    /// Type resolution descended past `MAX_TYPE_DEPTH` (alias chain or
    /// ARRAY/FIXED_DICT nesting); `name` is the type refused (empty for an
    /// anonymous inline container), `depth` the level stopped at.
    TypeTooDeep { name: String, depth: usize },
    /// One resolution materialized more than `MAX_EXPANDED_NODES` layout
    /// nodes (fan-out FIXED_DICT expansion).
    ExpansionTooLarge { nodes: usize },
    /// Value variant does not match the layout.
    TypeMismatch {
        expected: &'static str,
        found: &'static str,
    },
    /// Stream truncated (needs `need` bytes, only `have` available).
    Truncated { need: usize, have: usize },
    /// Length prefix exceeds the remaining bytes (same as readBlob memorystream.h:425-440).
    LengthOverflow { length: u32, remaining: usize },
    /// ARRAY declared/read element count exceeds the upper bound.
    ArraySizeTooLarge { size: u32 },
    /// Alias mode requires an id <= 255, overflow.
    AliasIdOverflow(u16),
    /// Method argument count does not match its schema.
    ArgumentCountMismatch { expected: usize, actual: usize },
    /// A method identifier belongs to a different encoding mode.
    MethodModeMismatch,
    /// STRING value contains a non-ASCII byte (the wire STRING stops at non-ASCII).
    NonAsciiString,
    /// STRING value contains an embedded NUL (NUL is the wire terminator; written into the stream it truncates on decode, silent corruption -> reject).
    EmbeddedNulString,
    /// Invalid hex string.
    InvalidHex(String),
    /// Message frame extended length exceeds u32.
    MessageTooLarge { size: usize },
}

impl fmt::Display for WireError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            WireError::UnknownType(n) => write!(f, "unknown wire type: {n}"),
            WireError::Cycle(n) => write!(f, "type cycle: {n}"),
            WireError::TypeTooDeep { name, depth } if name.is_empty() => write!(
                f,
                "type nesting exceeds depth cap {MAX_TYPE_DEPTH} (stopped at depth {depth})"
            ),
            WireError::TypeTooDeep { name, depth } => write!(
                f,
                "type nesting of {name} exceeds depth cap {MAX_TYPE_DEPTH} (stopped at depth {depth})"
            ),
            WireError::ExpansionTooLarge { nodes } => write!(
                f,
                "type expansion exceeds {MAX_EXPANDED_NODES} layout nodes (stopped at {nodes})"
            ),
            WireError::TypeMismatch { expected, found } => {
                write!(f, "type mismatch: expected {expected}, found {found}")
            }
            WireError::Truncated { need, have } => {
                write!(f, "truncated stream: need {need} bytes, have {have}")
            }
            WireError::LengthOverflow { length, remaining } => write!(
                f,
                "length prefix {length} exceeds remaining {remaining} bytes"
            ),
            WireError::ArraySizeTooLarge { size } => {
                write!(f, "array element count {size} exceeds bound")
            }
            WireError::AliasIdOverflow(id) => {
                write!(f, "alias id {id} exceeds uint8 bound (use utype mode)")
            }
            WireError::ArgumentCountMismatch { expected, actual } => {
                write!(f, "expected {expected} arguments, got {actual}")
            }
            WireError::MethodModeMismatch => {
                write!(f, "method identifier does not match encoding mode")
            }
            WireError::NonAsciiString => write!(f, "STRING value contains non-ASCII bytes"),
            WireError::EmbeddedNulString => write!(f, "STRING value contains embedded NUL byte"),
            WireError::InvalidHex(s) => write!(f, "invalid hex string: {s}"),
            WireError::MessageTooLarge { size } => {
                write!(f, "message size {size} exceeds u32 extended length")
            }
        }
    }
}

impl std::error::Error for WireError {}
