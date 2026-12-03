//! Subcommand implementations (schema validate/build/diff/inspect, decode --hex, capture analyze).

use std::collections::BTreeMap;
use std::io::Read;
use std::path::Path;

use kode_kbengine_schema::compat;
use kode_kbengine_schema::{build_schema_from_project, BuildOptions, Schema};

use crate::cli::Command;
use crate::records::{hex_decode, message_table, role_of, DecodeDriver};
use crate::tshark;

/// Subcommand outcome: stdout text + exit code.
#[derive(Debug)]
pub struct CmdOutcome {
    pub stdout: String,
    pub code: i32,
}

impl CmdOutcome {
    pub fn ok(stdout: String) -> Self {
        CmdOutcome { stdout, code: 0 }
    }
    pub fn fail(code: i32, stdout: String) -> Self {
        CmdOutcome { stdout, code }
    }
}

type CmdResult = Result<CmdOutcome, String>;

pub fn dispatch(cmd: Command) -> CmdResult {
    match cmd {
        Command::SchemaValidate { project, defaults } => {
            schema_validate(&project, defaults.as_deref())
        }
        Command::SchemaBuild {
            project,
            defaults,
            out,
        } => schema_build(&project, defaults.as_deref(), out.as_deref()),
        Command::SchemaDiff { old, new } => schema_diff(&old, &new),
        Command::SchemaDiffClassified { old, new } => schema_diff_classified(&old, &new),
        Command::SchemaInspect {
            schema,
            message,
            message_id,
            entity,
        } => schema_inspect(&schema, message.as_deref(), message_id, entity.as_deref()),
        Command::Decode {
            hex,
            defaults,
            flow,
            direction,
        } => decode_hex(&hex, defaults.as_deref(), &flow, &direction),
        Command::CaptureAnalyze {
            pcap,
            tshark,
            flow_map,
            raw_flows,
            defaults,
            records_out,
        } => capture_analyze(
            pcap.as_deref(),
            &tshark,
            &flow_map,
            &raw_flows,
            defaults.as_deref(),
            records_out.as_deref(),
        ),
        Command::Analyze { records } => analyze_records(&records),
    }
}

// ---------------------------------------------------------------------------
// schema face
// ---------------------------------------------------------------------------

fn read_defaults(defaults: Option<&str>) -> Result<Option<String>, String> {
    match defaults {
        Some(p) => Ok(Some(
            std::fs::read_to_string(p).map_err(|e| format!("read defaults {p}: {e}"))?,
        )),
        None => Ok(None),
    }
}

fn build_schema(project: &str, defaults: Option<&str>) -> Result<Schema, String> {
    let engine_defaults = read_defaults(defaults)?;
    build_schema_from_project(
        Path::new(project),
        engine_defaults.as_deref(),
        &BuildOptions::default(),
    )
    .map_err(|e| e.to_string())
}

fn schema_validate(project: &str, defaults: Option<&str>) -> CmdResult {
    let schema = build_schema(project, defaults)?;
    let out = serde_json::json!({
        "valid": true,
        "project": project,
        "sha256": schema.hash_hex(),
        "schema_version": schema.schema_version,
        "messages": schema.messages.entries.len(),
        "entities": schema.entities.len(),
        // Missing/broken optional assets are build diagnostics (same rule as SYNTAX-005) and do
        // not invalidate validate; structural failures go through Err -> exit 1.
        "diagnostics": schema.diagnostics,
    });
    Ok(CmdOutcome {
        stdout: serde_json::to_string_pretty(&out).expect("json"),
        code: 0,
    })
}

fn schema_build(project: &str, defaults: Option<&str>, out: Option<&str>) -> CmdResult {
    let schema = build_schema(project, defaults)?;
    let json = schema.to_canonical_json();
    if let Some(path) = out {
        std::fs::write(path, &json).map_err(|e| format!("write {path}: {e}"))?;
    }
    Ok(CmdOutcome::ok(json))
}

fn load_schema(path: &str) -> Result<Schema, String> {
    let text = std::fs::read_to_string(path).map_err(|e| format!("read {path}: {e}"))?;
    serde_json::from_str(&text).map_err(|e| format!("parse schema {path}: {e}"))
}

fn schema_diff(old: &str, new: &str) -> CmdResult {
    let old_schema = load_schema(old)?;
    let new_schema = load_schema(new)?;
    let report = compat::check(&old_schema, &new_schema);
    let code = if report.compatible { 0 } else { 1 };
    Ok(CmdOutcome {
        stdout: serde_json::to_string_pretty(&report).expect("json"),
        code,
    })
}

/// SER-13 classified face: same inputs as `schema diff`, but every change
/// carries its engine-gate classification and wire detail (LayoutCompatReport).
/// Exit code 0 = wire_compatible (full-redeploy decode face), matching the
/// `schema diff` convention; the handshake verdict is data inside the report
/// (`handshake_safe`), not the exit code.
fn schema_diff_classified(old: &str, new: &str) -> CmdResult {
    let old_schema = load_schema(old)?;
    let new_schema = load_schema(new)?;
    let report = compat::check_classified(&old_schema, &new_schema);
    let code = if report.wire_compatible { 0 } else { 1 };
    Ok(CmdOutcome {
        stdout: serde_json::to_string_pretty(&report).expect("json"),
        code,
    })
}

fn schema_inspect(
    schema_path: &str,
    message: Option<&str>,
    message_id: Option<u16>,
    entity: Option<&str>,
) -> CmdResult {
    let schema = load_schema(schema_path)?;
    let not_found = |what: String| -> CmdResult { Err(format!("not found in schema: {what}")) };
    if let Some(name) = message {
        return match schema.messages.find(name) {
            Some(e) => Ok(CmdOutcome::ok(
                serde_json::to_string_pretty(e).expect("json"),
            )),
            None => not_found(format!("message {name}")),
        };
    }
    if let Some(id) = message_id {
        return match schema.messages.by_id(id) {
            Some(e) => Ok(CmdOutcome::ok(
                serde_json::to_string_pretty(e).expect("json"),
            )),
            None => not_found(format!("message id {id}")),
        };
    }
    if let Some(name) = entity {
        return match schema.entities.get(name) {
            Some(e) => Ok(CmdOutcome::ok(
                serde_json::to_string_pretty(e).expect("json"),
            )),
            None => not_found(format!("entity {name}")),
        };
    }
    let out = serde_json::json!({
        "sha256": schema.hash_hex(),
        "schema_version": schema.schema_version,
        "engine_baseline": schema.engine_baseline,
        "packet_always_contain_length": schema.packet_always_contain_length,
        "messages": schema.messages.entries.len(),
        "entities": schema.entities.len(),
        "aliases": schema.aliases.len(),
        "missing_entities": schema.missing_entities,
        "diagnostics": schema.diagnostics,
    });
    Ok(CmdOutcome::ok(
        serde_json::to_string_pretty(&out).expect("json"),
    ))
}

// ---------------------------------------------------------------------------
// decode --hex
// ---------------------------------------------------------------------------

fn decode_hex(hex: &str, defaults: Option<&str>, flow: &str, direction: &str) -> CmdResult {
    let table = message_table(defaults)?;
    let role = role_of(flow).ok_or_else(|| format!("unknown flow '{flow}' (loginapp|baseapp)"))?;
    let dir = parse_direction(direction)?;
    let bytes = hex_decode(hex)?;
    let mut driver = DecodeDriver::new(table);
    driver.feed(role, dir, &bytes, None);
    Ok(CmdOutcome::ok(driver_report(&driver)))
}

fn parse_direction(s: &str) -> Result<kode_kbengine_protocol::Direction, String> {
    match s {
        "c2s" | "up" => Ok(kode_kbengine_protocol::Direction::ClientToServer),
        "s2c" | "down" => Ok(kode_kbengine_protocol::Direction::ServerToClient),
        _ => Err(format!("unknown direction '{s}' (c2s|s2c)")),
    }
}

fn driver_report(driver: &DecodeDriver) -> String {
    let out = serde_json::json!({
        "records": driver.records,
        "anomalies": driver.anomalies,
    });
    serde_json::to_string_pretty(&out).expect("json")
}

// ---------------------------------------------------------------------------
// capture analyze
// ---------------------------------------------------------------------------

/// `--raw-flow loginapp=<hex>` (uplink) / `loginapp.down=<hex>` (downlink).
fn raw_flow_spec(spec: &str) -> Result<(String, bool, Vec<u8>), String> {
    let (flow_key, hex) = spec
        .split_once('=')
        .ok_or_else(|| format!("bad --raw-flow: {spec}"))?;
    let (flow, down) = match flow_key.split_once('.') {
        Some((f, "down")) => (f, true),
        Some((f, "up")) => (f, false),
        Some((_, other)) => {
            return Err(format!(
                "bad --raw-flow direction '{other}' in {spec} (up|down)"
            ))
        }
        None => (flow_key, false),
    };
    role_of(flow)
        .ok_or_else(|| format!("unknown flow '{flow}' in --raw-flow (loginapp|baseapp)"))?;
    Ok((flow.to_string(), down, hex_decode(hex)?))
}

fn capture_analyze(
    pcap: Option<&str>,
    tshark_bin: &str,
    flow_map: &[(String, u16)],
    raw_flows: &[(String, String)],
    defaults: Option<&str>,
    records_out: Option<&str>,
) -> CmdResult {
    let table = message_table(defaults)?;
    let mut driver = DecodeDriver::new(table);

    // 1. raw-flow: feed TCP flow bytes straight in (byte-level framing parity comparison /
    // environments without tshark).
    for (key, hex) in raw_flows {
        let (flow, down, bytes) = raw_flow_spec(&format!("{key}={hex}"))?;
        let role = role_of(&flow).expect("validated above");
        let dir = if down {
            kode_kbengine_protocol::Direction::ServerToClient
        } else {
            kode_kbengine_protocol::Direction::ClientToServer
        };
        driver.feed(role, dir, &bytes, None);
    }

    // 2. pcap: the TShark input layer (stdin `-` goes streaming).
    if let Some(pcap_path) = pcap {
        let mut ports: BTreeMap<u16, String> = BTreeMap::new();
        for (flow, port) in flow_map {
            role_of(flow).ok_or_else(|| format!("unknown flow '{flow}' in --flow-map"))?;
            ports.insert(*port, flow.clone());
        }
        let mut tshark_proc = if pcap_path == "-" {
            let stdin_src: Box<dyn Read + Send> = Box::new(std::io::stdin());
            tshark::spawn_tshark(tshark_bin, "-", Some(stdin_src))?
        } else {
            tshark::spawn_tshark(tshark_bin, pcap_path, None)?
        };
        let mut packet_err: Option<String> = None;
        tshark_proc.for_each_packet(|line_res| {
            let packet = match line_res {
                Ok(p) => p,
                Err(e) => {
                    if packet_err.is_none() {
                        packet_err = Some(e);
                    }
                    return;
                }
            };
            let flow = ports
                .get(&packet.srcport)
                .or_else(|| ports.get(&packet.dstport));
            let Some(flow) = flow else {
                driver.anomalies.push(crate::records::Anomaly {
                    kind: "unmapped_stream".into(),
                    flow: format!("{}->{}", packet.srcport, packet.dstport),
                    offset: 0,
                    message: "tcp ports not in --flow-map; packet skipped".into(),
                });
                return;
            };
            let role = role_of(flow).expect("validated");
            let dir = if ports.contains_key(&packet.srcport) {
                kode_kbengine_protocol::Direction::ServerToClient
            } else {
                kode_kbengine_protocol::Direction::ClientToServer
            };
            driver.feed(role, dir, &packet.payload, packet.timestamp);
        })?;
        if let Some(e) = packet_err {
            return Err(e);
        }
    }

    if let Some(path) = records_out {
        let json = serde_json::to_string_pretty(&driver.records).expect("json");
        std::fs::write(path, json).map_err(|e| format!("write {path}: {e}"))?;
    }
    Ok(CmdOutcome::ok(driver_report(&driver)))
}

// ---------------------------------------------------------------------------
// analyze (PA-005 analysis engine)
// ---------------------------------------------------------------------------

/// `analyze --records <file|->`: records JSON (a bare array or {"records": [...]}) ->
/// report JSON.
fn analyze_records(source: &str) -> CmdResult {
    let text = if source == "-" {
        let mut buf = String::new();
        std::io::stdin()
            .read_to_string(&mut buf)
            .map_err(|e| format!("read stdin: {e}"))?;
        buf
    } else {
        std::fs::read_to_string(source).map_err(|e| format!("read {source}: {e}"))?
    };
    let parsed: serde_json::Value =
        serde_json::from_str(&text).map_err(|e| format!("parse records: {e}"))?;
    let records_json = if parsed.is_array() {
        parsed
    } else {
        parsed
            .get("records")
            .cloned()
            .ok_or_else(|| "records JSON must be an array or {\"records\":[...]}".to_string())?
    };
    let records: Vec<kode_kbengine_analyzer::Record> =
        serde_json::from_value(records_json).map_err(|e| format!("parse records: {e}"))?;
    let report = kode_kbengine_analyzer::analyze(
        &records,
        &kode_kbengine_analyzer::AnalysisOptions::default(),
    );
    Ok(CmdOutcome::ok(
        serde_json::to_string_pretty(&report).expect("json"),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn repo_root() -> std::path::PathBuf {
        std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .canonicalize()
            .unwrap()
    }

    fn demo_assets() -> std::path::PathBuf {
        repo_root().join("tests/fixtures/kbengine-demo-assets")
    }

    fn defaults_xml() -> String {
        format!(
            "{}/tests/fixtures/messages_fixed_defaults.xml",
            env!("CARGO_MANIFEST_DIR")
        )
    }

    fn temp_dir(tag: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("kode-kbengine-{tag}-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    /// Write a hermetic fake tshark: swallow stdin, print the prepared lines file, exit 0.
    #[cfg(unix)]
    fn write_fake_tshark(
        dir: &std::path::Path,
        lines_file: &std::path::Path,
    ) -> std::path::PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let script = dir.join("fake-tshark.sh");
        let lines = lines_file.to_str().unwrap();
        std::fs::write(
            &script,
            format!("#!/bin/sh\ncat > /dev/null\ncat '{lines}'\n"),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&script).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&script, perms).unwrap();
        script
    }

    // The three fixture helpers only serve the unix-only cases (sh scripts); gated together with
    // those cases so the Windows nightly build produces no dead_code warnings.
    #[cfg(unix)]
    fn tshark_line(ts: &str, sport: u16, dport: u16, payload: &[u8]) -> String {
        let hex: Vec<String> = payload.iter().map(|b| format!("{b:02x}")).collect();
        format!("{ts}\t{sport}\t{dport}\t{}\n", hex.join(":"))
    }

    #[test]
    fn cmd_outcome_ok_and_fail_carry_code_and_text() {
        let ok = CmdOutcome::ok("hello".into());
        assert_eq!(ok.code, 0);
        assert_eq!(ok.stdout, "hello");
        let fail = CmdOutcome::fail(2, "usage".into());
        assert_eq!(fail.code, 2);
        assert_eq!(fail.stdout, "usage");
    }

    #[test]
    fn parse_direction_accepts_both_spellings_and_rejects_rest() {
        use kode_kbengine_protocol::Direction;
        assert_eq!(parse_direction("c2s").unwrap(), Direction::ClientToServer);
        assert_eq!(parse_direction("up").unwrap(), Direction::ClientToServer);
        assert_eq!(parse_direction("s2c").unwrap(), Direction::ServerToClient);
        assert_eq!(parse_direction("down").unwrap(), Direction::ServerToClient);
        let err = parse_direction("sideways").unwrap_err();
        assert!(err.contains("unknown direction 'sideways'"), "{err}");
    }

    #[test]
    fn raw_flow_spec_supports_up_down_and_rejects_bad_direction() {
        // No direction suffix = uplink; `.up`/`.down` are explicit.
        let (flow, down, bytes) = raw_flow_spec("loginapp=de:ad").unwrap();
        assert_eq!((flow.as_str(), down), ("loginapp", false));
        assert_eq!(bytes, vec![0xde, 0xad]);
        let (flow, down, _) = raw_flow_spec("baseapp.up=00").unwrap();
        assert_eq!((flow.as_str(), down), ("baseapp", false));
        let (flow, down, _) = raw_flow_spec("loginapp.down=ff").unwrap();
        assert_eq!((flow.as_str(), down), ("loginapp", true));
        // Unknown direction suffix.
        let err = raw_flow_spec("loginapp.side=00").unwrap_err();
        assert!(err.contains("bad --raw-flow direction 'side'"), "{err}");
        // Missing `=`.
        let err = raw_flow_spec("loginapp").unwrap_err();
        assert!(err.contains("bad --raw-flow: loginapp"), "{err}");
        // Unknown flow.
        let err = raw_flow_spec("cellapp=00").unwrap_err();
        assert!(err.contains("unknown flow 'cellapp'"), "{err}");
    }

    #[test]
    fn schema_inspect_misses_are_explicit_errors() {
        let dir = temp_dir("inspect");
        let out = dir.join("schema.json");
        let proj = demo_assets();
        // Build a schema from the real demo assets, then assert the error text for missed
        // id/entity.
        let built = schema_build(
            proj.to_str().unwrap(),
            Some(&defaults_xml()),
            Some(out.to_str().unwrap()),
        );
        assert!(built.is_ok(), "{:?}", built);
        let schema = out.to_str().unwrap();

        // Missed message-id -> Err, no panic.
        let r = schema_inspect(schema, None, Some(65535), None);
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("message id 65535"));
        // Missed entity -> Err.
        let r = schema_inspect(schema, None, None, Some("NopeEntity"));
        assert!(r.is_err());
        assert!(r.unwrap_err().contains("entity NopeEntity"));
        // Missed message name -> Err (the existing acceptance face covers Some, here we add the
        // None side).
        let r = schema_inspect(schema, Some("Nope::missing"), None, None);
        assert!(r.is_err());
        // File does not exist: the read failure is reported faithfully.
        let r = schema_inspect("/nonexistent/schema.json", None, None, None);
        assert!(r.unwrap_err().contains("read"));
        // File exists but the JSON is invalid: the parse fails.
        let bad = dir.join("bad.json");
        std::fs::write(&bad, "{not json").unwrap();
        let r = schema_inspect(bad.to_str().unwrap(), None, None, None);
        assert!(r.unwrap_err().contains("parse schema"));
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn schema_inspect_by_id_and_entity_hit_produce_ok() {
        let dir = temp_dir("inspect-ok");
        let out = dir.join("schema.json");
        let built = schema_build(
            demo_assets().to_str().unwrap(),
            Some(&defaults_xml()),
            Some(out.to_str().unwrap()),
        );
        assert!(built.is_ok());
        let schema = out.to_str().unwrap();
        // by_id hit.
        let r = schema_inspect(schema, None, Some(502), None).unwrap();
        assert!(
            r.stdout.contains("Client::onLoginSuccessfully"),
            "{}",
            r.stdout
        );
        assert_eq!(r.code, 0);
        // entity hit.
        let r = schema_inspect(schema, None, None, Some("Avatar")).unwrap();
        assert!(r.stdout.contains("\"properties\""), "{}", r.stdout);
        // Full-overview hit.
        let r = schema_inspect(schema, None, None, None).unwrap();
        assert!(r.stdout.contains("\"aliases\""), "{}", r.stdout);
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn capture_analyze_file_pcap_and_unmapped_stream() {
        let dir = temp_dir("cap-file");
        let lines = dir.join("lines.txt");
        let pcap = dir.join("capture.pcap");
        std::fs::write(&pcap, b"not-real-pcap-bytes").unwrap();
        // One valid packet + one packet on an unmapped port (ports 9/10 are not in the flow-map).
        let up = var_frame(3, &login_payload());
        std::fs::write(
            &lines,
            format!(
                "{}{}",
                tshark_line("1759000000.100000", 51023, 20013, &up),
                tshark_line("1759000001.000000", 50000, 50001, &[0x01]),
            ),
        )
        .unwrap();
        let fake = write_fake_tshark(&dir, &lines);

        // The file-pcap branch (spawn_tshark bin, path, None) + the unmapped_stream anomaly.
        let result = capture_analyze(
            Some(pcap.to_str().unwrap()),
            fake.to_str().unwrap(),
            &[("loginapp".to_string(), 20013u16)],
            &[],
            Some(&defaults_xml()),
            None,
        );
        let outcome = result.expect("file pcap path must succeed");
        assert_eq!(outcome.code, 0);
        assert!(
            outcome.stdout.contains("Loginapp::login"),
            "{}",
            outcome.stdout
        );
        assert!(
            outcome.stdout.contains("unmapped_stream"),
            "unmapped packet must be an anomaly, not a crash: {}",
            outcome.stdout
        );
        assert!(
            outcome.stdout.contains("50000->50001"),
            "{}",
            outcome.stdout
        );
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn capture_analyze_surfaces_malformed_tshark_line_as_error() {
        let dir = temp_dir("cap-bad");
        let lines = dir.join("lines.txt");
        // Too few fields (tshark only gave 3 columns) -> parse_tshark_line Err.
        std::fs::write(&lines, "1759000000.1\t51023\t20013\n").unwrap();
        let fake = write_fake_tshark(&dir, &lines);
        let pcap = dir.join("capture.pcap");
        std::fs::write(&pcap, b"x").unwrap();

        let result = capture_analyze(
            Some(pcap.to_str().unwrap()),
            fake.to_str().unwrap(),
            &[("loginapp".to_string(), 20013u16)],
            &[],
            None,
            None,
        );
        let err = result.expect_err("malformed tshark line must fail the command");
        assert!(err.contains("unexpected tshark field line"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn capture_analyze_keeps_first_packet_error_when_lines_repeat() {
        // Both lines are bad: the first error is kept (packet_err only records the first; later
        // ones do not overwrite it); the fake tshark exits 0, so the error must surface from the
        // packet_err face (not from the tshark exit-code face).
        let dir = temp_dir("cap-bad2");
        let lines = dir.join("lines.txt");
        std::fs::write(&lines, "bad1\nbad2\n").unwrap();
        let fake = write_fake_tshark(&dir, &lines);
        let pcap = dir.join("capture.pcap");
        std::fs::write(&pcap, b"x").unwrap();

        let result = capture_analyze(
            Some(pcap.to_str().unwrap()),
            fake.to_str().unwrap(),
            &[("loginapp".to_string(), 20013u16)],
            &[],
            None,
            None,
        );
        let err = result.expect_err("malformed packet lines must fail");
        assert!(err.contains("unexpected tshark field line"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[cfg(unix)]
    #[test]
    fn capture_analyze_reports_tshark_nonzero_exit() {
        // tshark prints one line then exits non-zero -> for_each_packet reports "tshark exited with".
        let dir = temp_dir("cap-exit");
        let lines = dir.join("lines.txt");
        std::fs::write(&lines, "1759000000.1\t51023\t20013\t00\n").unwrap();
        let fake = dir.join("exit-1.sh");
        let lines_s = lines.to_str().unwrap();
        use std::os::unix::fs::PermissionsExt;
        std::fs::write(
            &fake,
            format!("#!/bin/sh\ncat > /dev/null\ncat '{lines_s}'\nexit 1\n"),
        )
        .unwrap();
        let mut perms = std::fs::metadata(&fake).unwrap().permissions();
        perms.set_mode(0o755);
        std::fs::set_permissions(&fake, perms).unwrap();
        let pcap = dir.join("capture.pcap");
        std::fs::write(&pcap, b"x").unwrap();

        let result = capture_analyze(
            Some(pcap.to_str().unwrap()),
            fake.to_str().unwrap(),
            &[("loginapp".to_string(), 20013u16)],
            &[],
            None,
            None,
        );
        let err = result.expect_err("non-zero tshark exit must fail");
        assert!(err.contains("tshark exited with"), "{err}");
        std::fs::remove_dir_all(&dir).ok();
    }

    /// Variable-length frame wire form: `u16 id (LE) + u16 payload length (LE) + payload`.
    #[cfg(unix)]
    fn var_frame(id: u16, payload: &[u8]) -> Vec<u8> {
        let mut v = Vec::with_capacity(4 + payload.len());
        v.extend_from_slice(&id.to_le_bytes());
        v.extend_from_slice(&(payload.len() as u16).to_le_bytes());
        v.extend_from_slice(payload);
        v
    }

    /// Loginapp::login (id 3) payload: STRING UINT8_ARRAY STRING STRING.
    #[cfg(unix)]
    fn login_payload() -> Vec<u8> {
        let mut v = Vec::new();
        v.extend_from_slice(b"1\0");
        v.extend_from_slice(&4u32.to_le_bytes());
        v.extend_from_slice(b"ABCD");
        v.extend_from_slice(b"alice\0");
        v.extend_from_slice(b"pw\0");
        v
    }
}
