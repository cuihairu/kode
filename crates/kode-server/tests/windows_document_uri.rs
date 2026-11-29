//! A Windows fsPath must survive document ingress and a real LSP query on every host.
use kode_protocol::{IncomingMessage, Notification, Request, RequestId};
use kode_server::{handle_message, Outgoing, ServerState};
use serde_json::json;

#[test]
fn windows_document_path_is_opened_and_served() {
    let mut state = ServerState::new();
    let request = |id, method: &str, params| {
        IncomingMessage::Request(Request {
            jsonrpc: "2.0".into(),
            id: RequestId::Number(id),
            method: method.into(),
            params: Some(params),
        })
    };
    handle_message(
        &mut state,
        request(1, "initialize", json!({"capabilities": {}})),
    );
    // The manifest anchors defs_root resolution (entities_dirs is fed by
    // entities.xml opens only), so it must be ingested under a drive path too.
    let manifest =
        include_str!("../../../tests/fixtures/kbengine-demo-assets/scripts/entities.xml");
    handle_message(
        &mut state,
        IncomingMessage::Notification(Notification {
            jsonrpc: "2.0".into(),
            method: "textDocument/didOpen".into(),
            params: Some(
                json!({"textDocument": {"uri": r"D:\project\scripts\entities.xml", "languageId":"kbengine-def", "version":1, "text":manifest}}),
            ),
        }),
    );
    let avatar_uri = r"D:\project\scripts\entity_defs\Avatar.def";
    let avatar =
        include_str!("../../../tests/fixtures/kbengine-demo-assets/scripts/entity_defs/Avatar.def");
    let combat_uri = r"D:\project\scripts\entity_defs\interfaces\Combat.def";
    let combat = include_str!(
        "../../../tests/fixtures/kbengine-demo-assets/scripts/entity_defs/interfaces/Combat.def"
    );
    for (uri, text) in [(avatar_uri, avatar), (combat_uri, combat)] {
        handle_message(
            &mut state,
            IncomingMessage::Notification(Notification {
                jsonrpc: "2.0".into(),
                method: "textDocument/didOpen".into(),
                params: Some(
                    json!({"textDocument": {"uri":uri, "languageId":"kbengine-def", "version":1, "text":text}}),
                ),
            }),
        );
    }
    // After the interfaces split Avatar.def has no in-file DetailLevel usage
    // left (sight moved to interfaces/Combat.def), so the query lands on the
    // Combat interface ref inside Avatar.def's <Interfaces> section
    // (line 17 1-based, word starts at character 14) and resolves to the
    // opened interface def.
    let output = handle_message(
        &mut state,
        request(
            2,
            "textDocument/definition",
            json!({
                "textDocument":{"uri":avatar_uri}, "position":{"line":16, "character":14}
            }),
        ),
    );
    let Outgoing::Response(response) = &output[0] else {
        panic!("expected definition response")
    };
    assert!(response.error.is_none());
    let location = response.result.as_ref().unwrap();
    assert_eq!(
        location["uri"],
        "/D:/project/scripts/entity_defs/interfaces/Combat.def"
    );
    assert_eq!(location["range"]["start"]["line"], 0);
}
