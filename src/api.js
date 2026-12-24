import { evaluateCpscLabScope, parseCpscLabSearchHtml } from './parser.js';

export const PUBCHEM_BASE_URL = 'https://pubchem.ncbi.nlm.nih.gov/rest/pug/compound/name';
export const CPSC_LAB_DIRECTORY_URL = 'https://www.cpsc.gov/cgi-bin/labsearch/ViewLab.aspx';
const DEFAULT_TIMEOUT_MS = 10000;

/**
 * Resolve PubChem CID and top synonyms for a CAS RN or chemical name.
 * Uses AbortSignal.timeout(10000) and supports offline/dryRun bypass.
 */
export async function resolvePubChemIdentity(query, { dryRun = false, fetchFn = fetch } = {}) {
    const cleanQuery = String(query ?? '').trim();
    if (!cleanQuery) {
        return { action_succeed: false, cid: null, synonyms: [], reason: 'EMPTY_QUERY' };
    }
    if (dryRun) {
        return { action_succeed: false, cid: null, synonyms: [], reason: 'DRY_RUN_BYPASS' };
    }

    const encoded = encodeURIComponent(cleanQuery);
    const url = `${PUBCHEM_BASE_URL}/${encoded}/JSON`;
    try {
        const res = await fetchFn(url, {
            headers: {
                Accept: 'application/json',
                'User-Agent': 'cpsc-efiling-labscope-cas-multireg-mcp/1.0',
            },
            signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        });
        if (!res.ok) {
            return { action_succeed: false, cid: null, synonyms: [], reason: `HTTP_${res.status}` };
        }
        const json = await res.json();
        const compound = json?.PC_Compounds?.[0];
        const cid = compound?.id?.id?.cid ?? null;
        let synonyms = [];
        const synUrl = `${PUBCHEM_BASE_URL}/${encoded}/synonyms/JSON`;
        try {
            const synRes = await fetchFn(synUrl, {
                headers: { Accept: 'application/json', 'User-Agent': 'cpsc-efiling-labscope-cas-multireg-mcp/1.0' },
                signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
            });
            if (synRes.ok) {
                const synJson = await synRes.json();
                const rawSyns = synJson?.InformationList?.Information?.[0]?.Synonym;
                if (Array.isArray(rawSyns)) {
                    synonyms = rawSyns.slice(0, 8);
                }
            }
        } catch {
            // Synonym enrichment is optional; keep CID if present.
        }
        return {
            action_succeed: cid !== null,
            cid,
            synonyms,
            sourceUrl: cid ? `https://pubchem.ncbi.nlm.nih.gov/compound/${cid}` : url,
            reason: cid !== null ? 'OK' : 'NO_CID_FOUND',
        };
    } catch (err) {
        return {
            action_succeed: false,
            cid: null,
            synonyms: [],
            reason: err?.name === 'TimeoutError' ? 'TIMEOUT' : `NETWORK_ERROR: ${err.message}`,
        };
    }
}

/**
 * Fetch and parse the CPSC-accepted laboratory directory HTML.
 * Never fakes success on block/HTTP/parse errors.
 */
export async function fetchCpscLabScopeChecks({
    query = '',
    country = '',
    requiredScopes = [],
    maxItems = 10,
    dryRun = false,
    fetchFn = fetch,
} = {}) {
    const cleanQuery = String(query ?? '').trim();
    const params = new URLSearchParams();
    if (cleanQuery) params.set('SearchLab', cleanQuery);
    if (country) params.set('Country', String(country).trim());
    const url = params.toString() ? `${CPSC_LAB_DIRECTORY_URL}?${params.toString()}` : CPSC_LAB_DIRECTORY_URL;

    if (dryRun) {
        return [{
            record_type: 'cpsc_lab_scope_check',
            action_succeed: false,
            reference_id: cleanQuery || 'UNKNOWN',
            name_or_substance: cleanQuery || 'CPSC Directory Check',
            country: country || null,
            required_scopes: requiredScopes,
            matched_scopes: [],
            missing_scopes: requiredScopes,
            full_match: false,
            risk_flags: ['DRY_RUN_BYPASS'],
            recommendation: 'Dry-run mode skipped live CPSC directory request; re-run with dryRun=false for verification.',
            source_url: url,
        }];
    }

    try {
        const res = await fetchFn(url, {
            headers: {
                Accept: 'text/html,application/xhtml+xml',
                'User-Agent': 'cpsc-efiling-labscope-cas-multireg-mcp/1.0',
            },
            signal: AbortSignal.timeout(DEFAULT_TIMEOUT_MS),
        });
        if (!res.ok) {
            return [{
                record_type: 'cpsc_lab_scope_check',
                action_succeed: false,
                reference_id: cleanQuery || 'UNKNOWN',
                name_or_substance: cleanQuery || 'CPSC Directory Check',
                country: country || null,
                required_scopes: requiredScopes,
                matched_scopes: [],
                missing_scopes: requiredScopes,
                full_match: false,
                risk_flags: [`UPSTREAM_HTTP_${res.status}`],
                recommendation: `CPSC directory returned HTTP ${res.status}; verify directly in browser at CPSC portal.`,
                source_url: url,
            }];
        }
        const html = await res.text();
        const parsed = parseCpscLabSearchHtml(html);
        if (!parsed.action_succeed) {
            return [{
                record_type: 'cpsc_lab_scope_check',
                action_succeed: false,
                reference_id: cleanQuery || 'UNKNOWN',
                name_or_substance: cleanQuery || 'CPSC Directory Check',
                country: country || null,
                required_scopes: requiredScopes,
                matched_scopes: [],
                missing_scopes: requiredScopes,
                full_match: false,
                risk_flags: [parsed.reason],
                recommendation: `Unable to parse CPSC directory response (${parsed.reason}); verify manually.`,
                source_url: url,
            }];
        }
        return parsed.labs.slice(0, maxItems).map((lab) => {
            const evalRes = evaluateCpscLabScope({ lab, requiredScopes, country });
            return {
                record_type: 'cpsc_lab_scope_check',
                action_succeed: evalRes.action_succeed,
                reference_id: lab.labId || lab.name,
                name_or_substance: lab.name,
                city_country: lab.cityCountry,
                lab_status: lab.status,
                accredited_scopes: lab.scopes,
                required_scopes: requiredScopes,
                matched_scopes: evalRes.matchedScopes,
                missing_scopes: evalRes.missingScopes,
                full_match: evalRes.fullMatch,
                risk_flags: evalRes.riskFlags,
                recommendation: evalRes.recommendation,
                source_url: url,
            };
        });
    } catch (err) {
        const reason = err?.name === 'TimeoutError' ? 'UPSTREAM_TIMEOUT' : `NETWORK_ERROR: ${err.message}`;
        return [{
            record_type: 'cpsc_lab_scope_check',
            action_succeed: false,
            reference_id: cleanQuery || 'UNKNOWN',
            name_or_substance: cleanQuery || 'CPSC Directory Check',
            country: country || null,
            required_scopes: requiredScopes,
            matched_scopes: [],
            missing_scopes: requiredScopes,
            full_match: false,
            risk_flags: [reason],
            recommendation: `CPSC directory request failed (${reason}); no charge applied.`,
            source_url: url,
        }];
    }
}
