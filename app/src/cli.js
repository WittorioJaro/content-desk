#!/usr/bin/env node
'use strict';
// Writing Desk CLI & MCP launcher.
//
// Usage:
//   writing-desk mcp                      Start the MCP stdio server (for Claude, Codex, Cursor, etc.)
//   writing-desk tools [--json]           List all available agent tools and their schemas
//   writing-desk call <tool> [json-args]  Invoke a tool directly (reads JSON args from arg or stdin)
//   writing-desk status                   Shortcut for `writing-desk call get_status`
//   writing-desk setup                    Print ready-to-use MCP config commands/snippets

const path = require('node:path');
const { defaultRoot } = require('./core/store');
const Tools = require('./core/tools');
const { dispatchTool } = require('./core/bridge');
const { createMcpServer } = require('./mcp/server');

function readStdin() {
  return new Promise((resolve, reject) => {
    const chunks = [];
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => chunks.push(c));
    process.stdin.on('end', () => resolve(chunks.join('')));
    process.stdin.on('error', reject);
  });
}

function printHelp() {
  process.stdout.write(`Writing Desk — agent CLI & MCP server

Usage:
  writing-desk mcp                      Start the MCP server over stdio
  writing-desk tools [--json]           List all tools (add --json for full JSON Schemas)
  writing-desk call <tool> [json-args]  Call a tool directly (pass JSON arg, "-" for stdin, or omit for {})
  writing-desk status                   Show workspace status, streak, counts, and live-app state
  writing-desk setup                    Show copy-paste MCP setup snippets for popular agent clients

Environment:
  WRITING_DESK_HOME                     Override data folder (default: ~/Library/Application Support/WritingDesk)
`);
}

function printSetup() {
  const cliPath = path.resolve(__filename);
  const nodeBin = process.execPath;
  const mcpJson = JSON.stringify({
    mcpServers: {
      'writing-desk': {
        command: nodeBin,
        args: [cliPath, 'mcp'],
      },
    },
  }, null, 2);

  process.stdout.write(`Writing Desk MCP setup
======================

1. Claude Code:
   claude mcp add writing-desk -- "${nodeBin}" "${cliPath}" mcp

2. Codex CLI:
   codex mcp add writing-desk -- "${nodeBin}" "${cliPath}" mcp

3. Generic MCP JSON config (Claude Desktop, Cursor, Windsurf, Antigravity, etc.):
${mcpJson}

4. Or install \`writing-desk\` & \`writing-desk-mcp\` onto your PATH:
   make install-cli

Tip: Keep Writing Desk open while your agent works — drafts, covers, and prompts appear live in the window and sync automatically. If the app is closed, tools read and write your local workspace directly.
`);
}

async function main() {
  const invokedAs = path.basename(process.argv[1] || '');
  const args = process.argv.slice(2);

  // If invoked via the `writing-desk-mcp` symlink/launcher with no subcommand, start MCP directly.
  const cmd = args[0] || (invokedAs.includes('mcp') ? 'mcp' : 'help');

  if (cmd === 'mcp') {
    await createMcpServer({ root: defaultRoot() }).done;
    return;
  }

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    return;
  }

  if (cmd === 'setup') {
    printSetup();
    return;
  }

  if (cmd === 'tools') {
    const tools = Tools.listTools();
    if (args.includes('--json')) {
      process.stdout.write(`${JSON.stringify({ instructions: Tools.SERVER_INSTRUCTIONS, tools }, null, 2)}\n`);
    } else {
      for (const t of tools) {
        const req = t.inputSchema?.required?.length ? ` (required: ${t.inputSchema.required.join(', ')})` : '';
        process.stdout.write(`${t.name}${req}\n  ${t.description}\n\n`);
      }
    }
    return;
  }

  if (cmd === 'status') {
    const res = await dispatchTool(defaultRoot(), 'get_status', {});
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  if (cmd === 'call') {
    const toolName = args[1];
    if (!toolName) {
      process.stderr.write('Usage: writing-desk call <tool-name> [json-args]\n');
      process.exit(2);
    }
    let rawArgs = args[2];
    if (rawArgs === '-' || (rawArgs === undefined && !process.stdin.isTTY)) {
      rawArgs = (await readStdin()).trim();
    }
    let parsed = {};
    if (rawArgs) {
      try { parsed = JSON.parse(rawArgs); } catch (e) {
        process.stderr.write(`Invalid JSON arguments: ${e.message}\n`);
        process.exit(2);
      }
    }
    const res = await dispatchTool(defaultRoot(), toolName, parsed);
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
    return;
  }

  process.stderr.write(`Unknown command: ${cmd}\nRun "writing-desk --help" for usage.\n`);
  process.exit(2);
}

main().catch((e) => {
  process.stderr.write(`Error: ${e?.message || e}\n`);
  process.exit(1);
});
