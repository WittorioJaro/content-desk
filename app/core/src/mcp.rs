//! MCP (Model Context Protocol) server over stdio: newline-delimited JSON-RPC 2.0. Talks to the running
//! app through its bridge, or reads and writes the data folder directly when the app is closed.

use crate::bridge::{dispatch_resource, dispatch_tool};
use crate::tools;
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::Path;

const SUPPORTED: [&str; 4] = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

fn send(out: &mut impl Write, msg: Value) {
    let _ = writeln!(out, "{msg}");
    let _ = out.flush();
}

pub fn handle(root: &Path, msg: &Value, out: &mut impl Write) {
    let result = |out: &mut dyn FnMut(Value), id: &Value, r: Value| out(json!({ "jsonrpc": "2.0", "id": id, "result": r }));
    let mut emit = |v: Value| send(out, v);
    let err = |emit: &mut dyn FnMut(Value), id: &Value, code: i64, m: String| emit(json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": m } }));
    let method = msg.get("method").and_then(|m| m.as_str());
    if msg.get("jsonrpc") != Some(&json!("2.0")) || method.is_none() {
        if let Some(id) = msg.get("id") {
            err(&mut emit, id, -32600, "Invalid Request".into());
        }
        return;
    }
    let method = method.unwrap();
    let id = msg.get("id").cloned().unwrap_or(Value::Null);
    let note = id.is_null();
    let empty = json!({});
    let params = msg.get("params").unwrap_or(&empty);
    if method.starts_with("notifications/") {
        return;
    }
    match method {
        "initialize" => {
            let req = params.get("protocolVersion").and_then(|v| v.as_str()).unwrap_or("");
            let v = if SUPPORTED.contains(&req) { req } else { "2025-03-26" };
            if !note {
                result(&mut emit, &id, json!({
                    "protocolVersion": v,
                    "capabilities": { "tools": { "listChanged": false }, "resources": { "subscribe": false, "listChanged": false } },
                    "serverInfo": { "name": "writing-desk", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": tools::SERVER_INSTRUCTIONS,
                }));
            }
        }
        "ping" => {
            if !note {
                result(&mut emit, &id, json!({}));
            }
        }
        "tools/list" => {
            if !note {
                result(&mut emit, &id, json!({ "tools": tools::list_tools() }));
            }
        }
        "tools/call" => {
            let Some(name) = params.get("name").and_then(|n| n.as_str()).filter(|n| !n.is_empty()) else {
                if !note {
                    err(&mut emit, &id, -32602, "Invalid params: missing tool \"name\"".into());
                }
                return;
            };
            let args = params.get("arguments").cloned().unwrap_or(json!({}));
            let r = dispatch_tool(root, name, &args);
            if !note {
                match r {
                    Ok(v) => result(&mut emit, &id, json!({ "content": [{ "type": "text", "text": serde_json::to_string_pretty(&v).unwrap() }], "structuredContent": v })),
                    Err(e) => result(&mut emit, &id, json!({ "isError": true, "content": [{ "type": "text", "text": e.to_string() }] })),
                }
            }
        }
        "resources/list" => {
            if !note {
                result(&mut emit, &id, json!({ "resources": tools::list_resources() }));
            }
        }
        "resources/read" => {
            let Some(uri) = params.get("uri").and_then(|n| n.as_str()).filter(|n| !n.is_empty()) else {
                if !note {
                    err(&mut emit, &id, -32602, "Invalid params: missing resource \"uri\"".into());
                }
                return;
            };
            let r = dispatch_resource(root, uri);
            if !note {
                match r {
                    Ok(v) => result(&mut emit, &id, json!({ "contents": [{ "uri": uri, "mimeType": "application/json", "text": serde_json::to_string_pretty(&v).unwrap() }] })),
                    Err(e) => err(&mut emit, &id, -32602, e.to_string()),
                }
            }
        }
        _ => {
            if !note {
                err(&mut emit, &id, -32601, format!("Method not found: {method}"));
            }
        }
    }
}

/// Serves MCP on stdin/stdout until stdin closes. Requests are handled one at a time.
pub fn serve(root: &Path) {
    let stdin = std::io::stdin();
    let mut out = std::io::stdout().lock();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        let line = line.trim();
        if line.is_empty() {
            continue;
        }
        match serde_json::from_str::<Value>(line) {
            Ok(msg) => handle(root, &msg, &mut out),
            Err(_) => send(&mut out, json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": "Parse error" } })),
        }
    }
}
