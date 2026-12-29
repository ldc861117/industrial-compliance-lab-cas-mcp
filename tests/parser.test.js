import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { CAS_REFERENCE_DB, DATA_FRESHNESS_NOTE } from '../src/reference_db.js';
import {
    FREE_TIER_MAX_ITEMS,
    evaluateCpscLabScope,
    lookupCasMultiReg,
    normalizeCasList,
    parseCpscLabSearchHtml,
    resolveEffectiveItemCap,
    resolveExecutionPlan,
    validateCasChecksum,
} from '../src/parser.js';
import { fetchCpscLabScopeChecks, resolvePubChemIdentity } from '../src/api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ACTOR_ROOT = path.resolve(__dirname, '..');

test('validateCasChecksum accepts valid CAS RNs and rejects malformed or bad check digits', () => {
    assert.equal(validateCasChecksum('117-81-7'), true);
    assert.equal(validateCasChecksum('335-67-1'), true);
    assert.equal(validateCasChecksum('68937-41-7'), true);
    assert.equal(validateCasChecksum('7439-92-1'), true);
    assert.equal(validateCasChecksum('50-00-0'), true);

    assert.equal(validateCasChecksum('117-81-8'), false);
    assert.equal(validateCasChecksum('00-00-0'), false);
    assert.equal(validateCasChecksum('12345678-12-3'), false);
    assert.equal(validateCasChecksum('not-a-cas'), false);
    assert.equal(validateCasChecksum(''), false);
});

test('every entry in CAS_REFERENCE_DB passes validateCasChecksum and has complete metadata', () => {
    const keys = Object.keys(CAS_REFERENCE_DB);
    assert.ok(keys.length >= 25, `Expected >= 25 baseline CAS entries, got ${keys.length}`);
    for (const cas of keys) {
        assert.equal(validateCasChecksum(cas), true, `Invalid CAS checksum in reference_db: ${cas}`);
        const entry = CAS_REFERENCE_DB[cas];
        assert.ok(entry.name, `Missing name for ${cas}`);
        assert.ok(entry.eu_reach_svhc && typeof entry.eu_reach_svhc.listed === 'boolean', `Bad eu_reach_svhc for ${cas}`);
        assert.ok(entry.ca_prop65 && typeof entry.ca_prop65.listed === 'boolean', `Bad ca_prop65 for ${cas}`);
        assert.ok(entry.us_epa_tsca_6h_pbt && typeof entry.us_epa_tsca_6h_pbt.listed === 'boolean', `Bad tsca for ${cas}`);
    }
});

test('normalizeCasList trims, deduplicates, and separates valid vs invalid CAS inputs', () => {
    const res = normalizeCasList([' 117-81-7 ', '117-81-7', '117-81-9', 'bad', '', '68937-41-7']);
    assert.deepEqual(res.valid, ['117-81-7', '68937-41-7']);
    assert.deepEqual(res.invalid, ['117-81-9', 'bad']);
});

test('lookupCasMultiReg handles multi-region hits, TSCA PBT, unknown valid CAS, and invalid CAS', () => {
    const dehp = lookupCasMultiReg('117-81-7');
    assert.equal(dehp.action_succeed, true);
    assert.equal(dehp.foundInBaseline, true);
    assert.equal(dehp.eu_reach_svhc.listed, true);
    assert.equal(dehp.ca_prop65.listed, true);
    assert.equal(dehp.us_epa_tsca_6h_pbt.listed, false);
    assert.equal(dehp.overallRisk, 'HIGH');
    assert.equal(dehp.dataFreshnessNote, DATA_FRESHNESS_NOTE);

    const pip = lookupCasMultiReg('68937-41-7');
    assert.equal(pip.us_epa_tsca_6h_pbt.listed, true);
    assert.equal(pip.overallRisk, 'HIGH');

    const styrene = lookupCasMultiReg('100-42-5');
    assert.equal(styrene.overallRisk, 'MEDIUM');

    const unknownValid = lookupCasMultiReg('7732-18-5'); // water
    assert.equal(unknownValid.action_succeed, true);
    assert.equal(unknownValid.validChecksum, true);
    assert.equal(unknownValid.foundInBaseline, false);
    assert.equal(unknownValid.overallRisk, 'UNKNOWN_NOT_IN_BASELINE');

    const invalid = lookupCasMultiReg('117-81-0');
    assert.equal(invalid.action_succeed, false);
    assert.equal(invalid.validChecksum, false);
});

test('parseCpscLabSearchHtml parses table rows and card blocks and rejects empty/blocked HTML', () => {
    const empty = parseCpscLabSearchHtml('   ');
    assert.equal(empty.action_succeed, false);
    assert.equal(empty.reason, 'EMPTY_HTML');

    const blocked = parseCpscLabSearchHtml('<html><title>Just a moment...</title><div>cf-chl-bypass</div></html>');
    assert.equal(blocked.action_succeed, false);
    assert.equal(blocked.reason, 'BLOCKED_OR_CHALLENGE_HTML');

    const tableHtml = `
      <table>
        <tr><th>Lab ID</th><th>Name</th><th>Location</th><th>Scopes</th><th>Status</th></tr>
        <tr>
          <td>1042</td>
          <td>Acme Testing Lab</td>
          <td>Shenzhen, China</td>
          <td>16 CFR Part 1303, 16 CFR Part 1307, ASTM F963-23</td>
          <td>Accepted</td>
        </tr>
      </table>`;
    const parsedTable = parseCpscLabSearchHtml(tableHtml);
    assert.equal(parsedTable.action_succeed, true);
    assert.equal(parsedTable.labs.length, 1);
    assert.equal(parsedTable.labs[0].labId, '1042');
    assert.equal(parsedTable.labs[0].name, 'Acme Testing Lab');
    assert.ok(parsedTable.labs[0].scopes.includes('16 CFR Part 1303'));
    assert.ok(parsedTable.labs[0].scopes.includes('ASTM F963-23'));

    const cardHtml = `
      <div class="lab-card">
        <h3>Delta Compliance Lab</h3>
        <p>Lab ID: 2088 | Location: Ho Chi Minh City, Vietnam | Status: Suspended</p>
        <p>Scopes: 16 CFR 1303</p>
      </div>`;
    const parsedCard = parseCpscLabSearchHtml(cardHtml);
    assert.equal(parsedCard.action_succeed, true);
    assert.equal(parsedCard.labs[0].labId, '2088');
    assert.equal(parsedCard.labs[0].status, 'Suspended');
});

test('evaluateCpscLabScope checks exact scopes, country filter, and active status', () => {
    const lab = {
        labId: '1042',
        name: 'Acme Testing Lab',
        cityCountry: 'Shenzhen, China',
        scopes: ['16 CFR Part 1303', '16 CFR 1307'],
        status: 'Accepted',
    };
    const full = evaluateCpscLabScope({
        lab,
        requiredScopes: ['16 CFR 1303', '16 CFR Part 1307'],
        country: 'China',
    });
    assert.equal(full.action_succeed, true);
    assert.equal(full.fullMatch, true);
    assert.deepEqual(full.missingScopes, []);
    assert.deepEqual(full.riskFlags, []);

    const partial = evaluateCpscLabScope({
        lab: { ...lab, status: 'Suspended' },
        requiredScopes: ['16 CFR Part 1303', 'ASTM F963'],
        country: 'Vietnam',
    });
    assert.equal(partial.fullMatch, false);
    assert.deepEqual(partial.missingScopes, ['ASTM F963']);
    assert.ok(partial.riskFlags.includes('LAB_NOT_ACTIVE'));
    assert.ok(partial.riskFlags.includes('MISSING_REQUIRED_SCOPES'));
    assert.ok(partial.riskFlags.includes('COUNTRY_MISMATCH'));
});

test('resolveEffectiveItemCap and resolveExecutionPlan enforce FREE_TIER_MAX_ITEMS = 5', () => {
    assert.equal(FREE_TIER_MAX_ITEMS, 5);
    assert.deepEqual(resolveEffectiveItemCap(25, '0'), {
        effectiveMaxItems: 5,
        isFreeTierCapped: true,
    });
    assert.deepEqual(resolveEffectiveItemCap(4, '0'), {
        effectiveMaxItems: 4,
        isFreeTierCapped: false,
    });
    assert.deepEqual(resolveEffectiveItemCap(50, '1'), {
        effectiveMaxItems: 50,
        isFreeTierCapped: false,
    });
    assert.deepEqual(resolveExecutionPlan({ mode: 'cas_multireg' }), {
        mode: 'cas_multireg',
        runCpscLabScope: false,
        runCasMultireg: true,
    });
    assert.throws(() => resolveExecutionPlan({ mode: 'invalid' }), /Invalid mode/);
});

test('API helpers support dryRun bypass and never fake success on HTTP errors', async () => {
    const dryPub = await resolvePubChemIdentity('117-81-7', { dryRun: true });
    assert.equal(dryPub.action_succeed, false);
    assert.equal(dryPub.reason, 'DRY_RUN_BYPASS');

    const dryLab = await fetchCpscLabScopeChecks({ query: 'SGS', dryRun: true });
    assert.equal(dryLab.length, 1);
    assert.equal(dryLab[0].action_succeed, false);

    const failLab = await fetchCpscLabScopeChecks({
        query: 'SGS',
        fetchFn: async () => ({ ok: false, status: 403, text: async () => '' }),
    });
    assert.equal(failLab[0].action_succeed, false);
    assert.ok(failLab[0].risk_flags.includes('UPSTREAM_HTTP_403'));

    const okPub = await resolvePubChemIdentity('117-81-7', {
        fetchFn: async (url) => ({
            ok: true,
            status: 200,
            json: async () => (url.includes('/synonyms/')
                ? { InformationList: { Information: [{ Synonym: ['DEHP', 'DOP'] }] } }
                : { PC_Compounds: [{ id: { id: { cid: 8343 } } }] }),
        }),
    });
    assert.equal(okPub.action_succeed, true);
    assert.equal(okPub.cid, 8343);
    assert.deepEqual(okPub.synonyms, ['DEHP', 'DOP']);
});

test('JSON configs, PPE event names, and hygiene constraints are valid', () => {
    const actor = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, '.actor/actor.json'), 'utf8'));
    const inputSchema = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, '.actor/input_schema.json'), 'utf8'));
    const ppe = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, '.actor/pay_per_event.json'), 'utf8'));
    const pkg = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, 'package.json'), 'utf8'));
    const glama = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, 'glama.json'), 'utf8'));
    const server = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, 'server.json'), 'utf8'));

    assert.equal(actor.name, 'cpsc-efiling-labscope-cas-multireg-mcp');
    assert.equal(actor.maxMemoryMbytes, 256);
    assert.ok(inputSchema.properties.casNumbers);
    assert.equal(ppe['cpsc-lab-scope-check'].eventPriceUsd, 0.025);
    assert.equal(ppe['cas-multireg-lookup'].eventPriceUsd, 0.005);
    assert.equal(pkg.type, 'module');
    assert.equal(glama.$schema, 'https://glama.ai/mcp/schemas/server.json');
    assert.ok(Array.isArray(glama.maintainers) && glama.maintainers.includes('ldc861117'));

    assert.equal(server.$schema, 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json');
    assert.equal(server.name, 'io.github.ldc861117/industrial-compliance-lab-cas-mcp');
    assert.equal(server.version, pkg.version);
    assert.ok(typeof server.description === 'string' && server.description.length > 0 && server.description.length <= 100);
    assert.equal(server.repository?.url, 'https://github.com/ldc861117/industrial-compliance-lab-cas-mcp');

    const mcpStdioJs = fs.readFileSync(path.join(ACTOR_ROOT, 'src/mcp_stdio.js'), 'utf8');
    const toolsMatch = mcpStdioJs.match(/const TOOLS = (\[[\s\S]*?\n\]);/);
    assert.ok(toolsMatch, 'TOOLS definition missing in src/mcp_stdio.js');
    const mcpTools = new Function('return ' + toolsMatch[1] + ';')();
    assert.deepEqual(mcpTools.map((t) => t.name), ['check_cpsc_lab_scope', 'lookup_cas_multireg']);
    for (const tool of mcpTools) {
        assert.ok(typeof tool.title === 'string' && tool.title.length > 0, `Missing title for tool ${tool.name}`);
        assert.ok(tool.annotations && typeof tool.annotations === 'object', `Missing annotations for tool ${tool.name}`);
        assert.equal(tool.annotations.title, tool.title);
        assert.equal(tool.annotations.readOnlyHint, true);
        assert.equal(tool.annotations.destructiveHint, false);
        assert.equal(tool.annotations.idempotentHint, true);
        assert.equal(tool.annotations.openWorldHint, true);
    }

    const smitheryYaml = fs.readFileSync(path.join(ACTOR_ROOT, 'smithery.yaml'), 'utf8');
    assert.match(smitheryYaml, /startCommand:/);
    assert.match(smitheryYaml, /type:\s*stdio/);
    assert.match(smitheryYaml, /src\/mcp_stdio\.js/);
    const licenseTxt = fs.readFileSync(path.join(ACTOR_ROOT, 'LICENSE'), 'utf8');
    assert.match(licenseTxt, /MIT License/);

    const mainJs = fs.readFileSync(path.join(ACTOR_ROOT, 'src/main.js'), 'utf8');
    for (const eventName of Object.keys(ppe)) {
        assert.ok(mainJs.includes(`'${eventName}'`), `PPE event "${eventName}" missing in src/main.js`);
    }
});
