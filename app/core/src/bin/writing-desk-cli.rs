//! Writing Desk CLI & MCP server. Installed as `writing-desk` (scripts/install-cli.sh); ships inside the app
//! bundle as `writing-desk-cli`.
//!
//!   writing-desk mcp                         Start the MCP stdio server
//!   writing-desk tools    [--json]           List tools (with JSON Schemas)
//!   writing-desk call    <tool> [json-args]  Call a tool ("-" or piped stdin for args)
//!   writing-desk status                      Shortcut for `call get_status`
//!   writing-desk setup                       Print MCP setup snippets

use serde_json::{json, Value};
use std::io::{IsTerminal, Read};
use wd_core::{bridge, mcp, store, tools};

fn help() {
    print!(
        "Writing Desk — agent CLI & MCP server

Usage:
  writing-desk mcp                         Start the MCP server over stdio
  writing-desk tools    [--json]           List all tools (add --json for full JSON Schemas)
  writing-desk call    <tool> [json-args]  Call a tool directly (pass JSON arg, \"-\" for stdin, or omit for {{}})
  writing-desk status                      Show workspace status, streak, counts, and live-app state
  writing-desk setup                       Show copy-paste MCP setup snippets for popular agent clients

Environment:
  WRITING_DESK_HOME                        Override data folder (default: ~/Library/Application Support/WritingDesk)
"
    );
}

fn setup() {
    let exe = std::env::current_exe().map(|p| p.display().to_string()).unwrap_or_else(|_| "writing-desk".into());
    let cfg = json!({ "mcpServers": { "writing-desk": { "command": exe, "args": ["mcp"] } } });
    print!(
        "Writing Desk MCP setup
======================

1. Claude Code:
   claude mcp add writing-desk -- \"{exe}\" mcp

2. Codex CLI:
   codex mcp add writing-desk -- \"{exe}\" mcp

3. Generic MCP JSON config:
{}

Tip: Keep Writing Desk open while your agent works — drafts, covers, and prompts appear live in the window and sync automatically. If the app is closed, tools read and write your local workspace directly.
",
        serde_json::to_string_pretty(&cfg).unwrap()
    );
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let invoked = args.first().map(|a| a.rsplit('/').next().unwrap_or("").to_string()).unwrap_or_default();
    let cmd = args.get(1).cloned().unwrap_or_else(|| if invoked.contains("mcp") { "mcp".into() } else { "help".into() });
    let root = store::default_root();
    let out = |r: anyhow::Result<Value>| match r {
        Ok(v) => println!("{}", serde_json::to_string_pretty(&v).unwrap()),
        Err(e) => {
            eprintln!("Error: {e}");
            std::process::exit(1);
        }
    };
    match cmd.as_str() {
        "mcp" => mcp::serve(&root),
        "help" | "--help" | "-h" => help(),
        "setup" => setup(),
        "tools" => {
            let list = tools::list_tools();
            if args.iter().any(|a| a == "--json") {
                println!("{}", serde_json::to_string_pretty(&json!({ "instructions": tools::SERVER_INSTRUCTIONS, "tools": list })).unwrap());
            } else {
                for t in list.as_array().unwrap() {
                    let req = t["inputSchema"]["required"].as_array().filter(|r| !r.is_empty()).map(|r| format!(" (required: {})", r.iter().filter_map(|x| x.as_str()).collect::<Vec<_>>().join(", "))).unwrap_or_default();
                    println!("{}{req}\n  {}\n", t["name"].as_str().unwrap(), t["description"].as_str().unwrap());
                }
            }
        }
        "status" => out(bridge::dispatch_tool(&root, "get_status", &json!({}))),
        "call" => {
            let Some(name) = args.get(2) else {
                eprintln!("Usage: writing-desk call    <tool-name> [json-args]");
                std::process::exit(2);
            };
            let mut raw = args.get(3).cloned();
            if raw.as_deref() == Some("-") || (raw.is_none() && !std::io::stdin().is_terminal()) {
                let mut s = String::new();
                let _ = std::io::stdin().read_to_string(&mut s);
                raw = Some(s.trim().to_string());
            }
            let parsed = match raw.filter(|r| !r.is_empty()) {
                Some(r) => match serde_json::from_str(&r) {
                    Ok(v) => v,
                    Err(e) => {
                        eprintln!("Invalid JSON arguments: {e}");
                        std::process::exit(2);
                    }
                },
                None => json!({}),
            };
            out(bridge::dispatch_tool(&root, name, &parsed))
        }
        other => {
            eprintln!("Unknown command: {other}\nRun \"writing-desk --help\" for usage.");
            std::process::exit(2);
        }
    }
}
