#!/usr/bin/env node
import readline from 'node:readline';
import { fetchCpscLabScopeChecks, resolvePubChemIdentity } from './api.js';
import {
    FREE_TIER_MAX_ITEMS,
    lookupCasMultiReg,
    normalizeCasList,
    resolveEffectiveItemCap,
} from './parser.js';

const SERVER_INFO = {
    name: 'cpsc-efiling-labscope-cas-multireg-mcp',
    version: '1.0.0',
};

const TOOLS = [
    {
        name: 'check_cpsc_lab_scope',
        title: 'Check CPSC Lab Accreditation Scope',
        description: 'Search CPSC-accepted testing laboratories and verify required eFiling accreditation scope coverage.',
        annotations: {
            title: 'Check CPSC Lab Accreditation Scope',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        inputSchema: {
            type: 'object',
            properties: {
                query: { type: 'string', description: 'Lab name, city, or ID keyword (e.g., SGS, Intertek).' },
                country: { type: 'string', description: 'Optional country filter (e.g., China, United States).' },
                requiredScopes: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'Required CPSC/ASTM scope codes (e.g., ["16 CFR Part 1303", "16 CFR Part 1307"]).',
                },
                maxItems: { type: 'integer', description: 'Maximum lab results to return (1-50).', default: 10 },
                dryRun: { type: 'boolean', description: 'Skip outbound HTTP call if true.', default: false },
            },
            required: ['query'],
        },
    },
    {
        name: 'lookup_cas_multireg',
        title: 'Lookup Multi-Region CAS Compliance',
        description: 'Validate CAS RN check digits and look up baseline compliance status across EU REACH SVHC, CA Prop 65, and US EPA TSCA 6(h) PBT.',
        annotations: {
            title: 'Lookup Multi-Region CAS Compliance',
            readOnlyHint: true,
            destructiveHint: false,
            idempotentHint: true,
            openWorldHint: true,
        },
        inputSchema: {
            type: 'object',
            properties: {
                casNumbers: {
                    type: 'array',
                    items: { type: 'string' },
                    description: 'One or more CAS Registry Numbers (e.g., ["117-81-7", "68937-41-7"]).',
                },
                enrichWithPubChem: {
                    type: 'boolean',
                    description: 'Optionally query PubChem PUG REST for CID and synonyms.',
                    default: false,
                },
                dryRun: { type: 'boolean', description: 'Skip outbound PubChem requests if true.', default: false },
                maxItems: { type: 'integer', description: 'Maximum CAS items to process (1-100).', default: 25 },
            },
            required: ['casNumbers'],
        },
    },
];

function writeMessage(payload) {
    process.stdout.write(`${JSON.stringify(payload)}\n`);
}
function sendResult(id, result) {
    writeMessage({ jsonrpc: '2.0', id, result });
}
function sendError(id, code, message) {
    writeMessage({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

async function handleToolCall(name, args = {}) {
    if (name === 'check_cpsc_lab_scope') {
        if (!args.query) throw new Error('Missing required argument: query');
        const { effectiveMaxItems, isFreeTierCapped } = resolveEffectiveItemCap(
            args.maxItems ?? 10,
            process.env.APIFY_USER_IS_PAYING,
        );
        const items = await fetchCpscLabScopeChecks({
            query: args.query,
            country: args.country || '',
            requiredScopes: Array.isArray(args.requiredScopes) ? args.requiredScopes : [],
            maxItems: Math.min(50, effectiveMaxItems),
            dryRun: Boolean(args.dryRun),
        });
        return {
            count: items.length,
            truncatedForFreeTier: isFreeTierCapped,
            freeTierLimit: FREE_TIER_MAX_ITEMS,
            items,
        };
    }

    if (name === 'lookup_cas_multireg') {
        const { effectiveMaxItems, isFreeTierCapped } = resolveEffectiveItemCap(
            args.maxItems ?? 25,
            process.env.APIFY_USER_IS_PAYING,
        );
        const { valid, invalid } = normalizeCasList(args.casNumbers);
        const all = [...valid, ...invalid];
        const targets = all.slice(0, Math.min(100, effectiveMaxItems));
        const items = [];
        for (const cas of targets) {
            const record = lookupCasMultiReg(cas);
            if (args.enrichWithPubChem && record.validChecksum) {
                record.pubchem = await resolvePubChemIdentity(cas, { dryRun: Boolean(args.dryRun) });
            }
            items.push(record);
        }
        return {
            count: items.length,
            validCount: valid.length,
            invalidCount: invalid.length,
            truncatedForFreeTier: isFreeTierCapped || all.length > targets.length,
            freeTierLimit: FREE_TIER_MAX_ITEMS,
            items,
        };
    }
    return null;
}

async function handleRequest(msg) {
    if (!msg || typeof msg !== 'object') {
        sendError(null, -32600, 'Invalid Request');
        return;
    }
    const { id, method, params } = msg;
    if (id === undefined && typeof method === 'string' && method.startsWith('notifications/')) return;
    if (method === 'initialize') {
        sendResult(id, {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
        });
        return;
    }
    if (method === 'ping') { sendResult(id, {}); return; }
    if (method === 'tools/list') { sendResult(id, { tools: TOOLS }); return; }
    if (method === 'tools/call') {
        const toolName = params?.name;
        if (!TOOLS.some((t) => t.name === toolName)) {
            sendError(id, -32602, `Unknown tool: ${toolName}`);
            return;
        }
        try {
            const output = await handleToolCall(toolName, params?.arguments ?? {});
            sendResult(id, { content: [{ type: 'text', text: JSON.stringify(output, null, 2) }], isError: false });
        } catch (err) {
            sendResult(id, { content: [{ type: 'text', text: `Tool error (${toolName}): ${err.message}` }], isError: true });
        }
        return;
    }
    if (id !== undefined) sendError(id, -32601, `Method not found: ${method}`);
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
        parsed = JSON.parse(trimmed);
    } catch {
        sendError(null, -32700, 'Parse error');
        return;
    }
    Promise.resolve(handleRequest(parsed)).catch((err) => {
        sendError(parsed?.id ?? null, -32603, err?.message || 'Internal error');
    });
});
