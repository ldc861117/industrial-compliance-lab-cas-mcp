# CPSC eFiling Lab Scope Check & Multi-Region CAS Compliance MCP

[![Indexed on TensorBlock MCP Index](https://mcp-index.tensorblock.co/v1/servers/github-ldc861117-industrial-compliance-lab-cas-mcp-32a881a3/badge.svg)](https://www.tensorblock.co/mcp/servers/github-ldc861117-industrial-compliance-lab-cas-mcp-32a881a3)

Apify Actor (`cpsc-efiling-labscope-cas-multireg-mcp`) and standalone stdio MCP server for two product-compliance workflows:

1. **CPSC eFiling Lab Scope Check (`cpsc-lab-scope-check`, `$0.025`/event)**: Queries the CPSC-accepted laboratory directory HTML, parses lab ID, location, status, and accreditation scope codes, and flags missing scopes, inactive labs, or country mismatches.
2. **Multi-Region CAS Compliance Lookup (`cas-multireg-lookup`, `$0.005`/event)**: Validates CAS Registry Number check digits (weighted mod-10), screens substances against a curated offline baseline covering **EU REACH SVHC**, **California Prop 65**, and **US EPA TSCA 6(h) PBT**, and optionally enriches records via PubChem PUG REST.

## Data Freshness & Limitations

- The bundled CAS database (`src/reference_db.js`) is a **baseline offline snapshot** (`2026-Q4-baseline`, 30 high-frequency industrial/consumer substances). Every lookup record includes a `dataFreshnessNote` reminding users to confirm live status against official agency registries (**ECHA**, **OEHHA**, **US EPA**) prior to legal filings, SDS authoring, or customs certification.
- Live CPSC lab directory checks use a 10-second timeout and return `action_succeed: false` when blocked, rate-limited, offline, or unparseable. **Failed checks are never charged.**

## Pay-Per-Event Pricing & Free-Tier Cap

| Event Name | Price (USD) | Charged When |
| --- | --- | --- |
| `cpsc-lab-scope-check` | `$0.025` | `action_succeed !== false` |
| `cas-multireg-lookup` | `$0.005` | `action_succeed !== false` |

Non-paying Apify runs (`APIFY_USER_IS_PAYING=0`) are capped at `FREE_TIER_MAX_ITEMS = 5` records per source and emit `truncatedForFreeTier` and `freeTierLimit: 5`.

## MCP Server Usage

```bash
npm run mcp
```

Exposed stdio MCP tools:
- `check_cpsc_lab_scope`: Search CPSC-accepted labs and check required CFR/ASTM scope codes.
- `lookup_cas_multireg`: Validate CAS RNs and return multi-region baseline status with optional PubChem CID/synonyms.

## Local Testing

```bash
npm test
```

License: MIT

---

## Try Online & Inspect on Glama

You can view this server on the [Glama MCP Server Directory](https://glama.ai/mcp/servers/ldc861117/industrial-compliance-lab-cas-mcp) to:

- Browse all exposed MCP tools, input schemas, and quality scores
- Test the server online before installing using [Glama MCP Inspector](https://glama.ai/mcp/inspector)

[![CPSC eFiling Lab Scope Check & Multi-Region CAS Compliance MCP MCP server](https://glama.ai/mcp/servers/ldc861117/industrial-compliance-lab-cas-mcp/badges/card.svg)](https://glama.ai/mcp/servers/ldc861117/industrial-compliance-lab-cas-mcp)
