# CPSC eFiling Lab Scope Check & Multi-Region CAS Compliance MCP — AI Agent Installation Guide (`llms-install.md`)

This guide allows Cline, Claude Desktop, Cursor, and other MCP clients to install and verify `industrial-compliance-lab-cas-mcp` cleanly.

## Prerequisites

- **Node.js 20+** (zero third-party runtime dependencies required for local stdio mode).
- No API keys are required for local stdio mode (`check_cpsc_lab_scope`, `lookup_cas_multireg`). For hosted Apify remote MCP mode, supply your `APIFY_API_TOKEN`.

## Option 1: Local Stdio MCP Server (Zero Keys, Free)

1. Clone the repository to a local directory (for example `~/mcp-servers/industrial-compliance-lab-cas-mcp`):
   ```bash
   git clone https://github.com/ldc861117/industrial-compliance-lab-cas-mcp.git ~/mcp-servers/industrial-compliance-lab-cas-mcp
   cd ~/mcp-servers/industrial-compliance-lab-cas-mcp
   ```
2. Verify the server passes tests and responds to MCP `initialize` / `tools/list`:
   ```bash
   node --test tests/parser.test.js
   printf '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"verify","version":"1.0"}}}\n{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n' | node src/mcp_stdio.js
   ```
3. Add the server to your MCP client settings (`cline_mcp_settings.json` / `claude_desktop_config.json`):
   ```json
   {
     "mcpServers": {
       "industrial-compliance-lab-cas-mcp": {
         "command": "node",
         "args": ["/ABSOLUTE/PATH/TO/industrial-compliance-lab-cas-mcp/src/mcp_stdio.js"]
       }
     }
   }
   ```

## Option 2: Hosted Remote MCP via Apify

No local clone required. Point your MCP client to:
```json
{
  "mcpServers": {
    "industrial-compliance-lab-cas-mcp": {
      "url": "https://mcp.apify.com?tools=6y6BITgggZjCfXxIc",
      "headers": {
        "Authorization": "Bearer <YOUR_APIFY_API_TOKEN>"
      }
    }
  }
}
```

- Apify Store: https://apify.com/andy_lyu/cpsc-efiling-labscope-cas-multireg-mcp
- Documentation & Web Tool: https://apify.com/andy_lyu/cpsc-efiling-labscope-cas-multireg-mcp
- Glama Listing & Online Inspector: https://glama.ai/mcp/servers/ldc861117/industrial-compliance-lab-cas-mcp
