//! Cross-language TypeFact and symbol-key wire format (KTYPE-34).

use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum TypeExpression {
    Named {
        name: String,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        args: Vec<TypeExpression>,
    },
    Union {
        options: Vec<TypeExpression>,
    },
    Literal {
        value: LiteralValue,
    },
    Any {
        explicit: bool,
    },
    Unknown {
        reason: String,
    },
    Conflict {
        candidates: Vec<TypeExpression>,
    },
    None,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(untagged)]
pub enum LiteralValue {
    String(String),
    Number(serde_json::Number),
    Boolean(bool),
    Null(()),
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub enum TypeEvidenceSource {
    Annotation,
    Pyrefly,
    Config,
    Inference,
    Engine,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TypeEvidence {
    pub source: TypeEvidenceSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub uri: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub line: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub column: Option<u32>,
    pub version: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct TypeFact {
    #[serde(rename = "type")]
    pub expression: TypeExpression,
    pub evidence: Vec<TypeEvidence>,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "lowercase")]
pub enum PythonProcess {
    Base,
    Cell,
    Bots,
    Client,
    Dbmgr,
    Interfaces,
    Logger,
    Loginapp,
}

/// Full symbol identity; roots, module, and process role are all key material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct TypeQueryKey {
    pub workspace_root: String,
    pub assets_root: String,
    pub process: PythonProcess,
    pub module_name: String,
    pub qualified_symbol: String,
}

#[cfg(test)]
mod tests {
    use super::{TypeFact, TypeQueryKey};
    use serde_json::Value;

    const SAMPLE: &str = include_str!("../tests/golden/type-query.json");

    #[test]
    fn type_fact_shapes_round_trip_recursion_and_unknown_states() {
        let sample: Value = serde_json::from_str(SAMPLE).expect("sample JSON");
        for raw in sample["facts"].as_array().expect("facts") {
            let fact: TypeFact = serde_json::from_value(raw.clone()).expect("TypeFact DTO");
            let round_trip = serde_json::to_value(fact).expect("serialize TypeFact");
            assert_eq!(round_trip, *raw);
        }
        assert_eq!(
            sample["facts"][0]["type"]["args"][0]["args"][1]["kind"],
            "named"
        );
        assert_eq!(sample["facts"][1]["type"]["kind"], "any");
        assert_eq!(sample["facts"][2]["type"]["kind"], "unknown");
        assert_eq!(sample["facts"][3]["type"]["kind"], "conflict");
    }

    #[test]
    fn role_qualified_keys_round_trip_without_role_collisions() {
        let sample: Value = serde_json::from_str(SAMPLE).expect("sample JSON");
        let keys = sample["keys"].as_array().expect("keys");
        let mut roles = std::collections::BTreeSet::new();
        for raw in keys {
            let key: TypeQueryKey = serde_json::from_value(raw.clone()).expect("key DTO");
            roles.insert(key.process);
            assert_eq!(serde_json::to_value(key).expect("serialize key"), *raw);
        }
        assert_eq!(roles.len(), 8);
    }
}
