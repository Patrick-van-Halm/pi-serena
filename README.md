# Serena extension for pi

Global pi extension. Auto-discovers from `~/.pi/agent/extensions/serena/`.

What it does:
- starts Serena MCP server for current Pi session cwd via `serena start-mcp-server --context claude-code --project-from-cwd`
- registers Serena MCP tools directly inside pi
- adds light steering: prefer Serena symbolic tools over repeated raw `read` / grep-style `bash`
- adds commands:
  - `/serena-status`
  - `/serena-reconnect`

Requirements:
- `serena` CLI installed and on PATH
- `uv` / Serena runtime already working

Reload pi after changes:
- `/reload`
