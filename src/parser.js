import { CAS_REFERENCE_DB, DATA_FRESHNESS_NOTE, REFERENCE_DB_VERSION } from './reference_db.js';

export const FREE_TIER_MAX_ITEMS = 5;
export const CAS_RN_RE = /^[1-9]\d{1,6}-\d{2}-\d$/;

function decodeHtmlEntities(raw) {
    return String(raw || '')
        .replace(/&amp;/g, '&')
        .replace(/&lt;/g, '<')
        .replace(/&gt;/g, '>')
        .replace(/&quot;/g, '"')
        .replace(/&#39;/g, "'")
        .replace(/&nbsp;/g, ' ');
}

function stripHtmlTags(raw) {
    if (typeof raw !== 'string' || !raw) return '';
    return decodeHtmlEntities(
        raw
            .replace(/<(?:br|p|div|li|tr|td|th)\b[^>]*>/gi, ' ')
            .replace(/<[^>]+>/g, ''),
    )
        .replace(/\s+/g, ' ')
        .trim();
}

export function resolveExecutionPlan({ mode = 'all' } = {}) {
    const normalized = String(mode || 'all').trim().toLowerCase();
    const validModes = ['all', 'cpsc_lab_scope', 'cas_multireg'];
    if (!validModes.includes(normalized)) {
        throw new Error(`Invalid mode "${mode}". Expected one of: ${validModes.join(', ')}.`);
    }
    return {
        mode: normalized,
        runCpscLabScope: normalized === 'all' || normalized === 'cpsc_lab_scope',
        runCasMultireg: normalized === 'all' || normalized === 'cas_multireg',
    };
}

export function resolveEffectiveItemCap(maxItems = 25, apifyUserIsPaying = undefined) {
    const parsed = Number.isFinite(Number(maxItems))
        ? Math.max(1, Math.min(500, Math.trunc(Number(maxItems))))
        : 25;

    if (apifyUserIsPaying === '0') {
        return {
            effectiveMaxItems: Math.min(parsed, FREE_TIER_MAX_ITEMS),
            isFreeTierCapped: parsed > FREE_TIER_MAX_ITEMS,
        };
    }

    return { effectiveMaxItems: parsed, isFreeTierCapped: false };
}

/**
 * Validate a CAS Registry Number using strict format regex and weighted mod-10 check digit.
 */
export function validateCasChecksum(cas) {
    const normalized = String(cas ?? '').trim();
    if (!CAS_RN_RE.test(normalized)) {
        return false;
    }
    const digits = normalized.replace(/-/g, '');
    const checkDigit = Number(digits[digits.length - 1]);
    let sum = 0;
    let weight = 1;
    for (let i = digits.length - 2; i >= 0; i -= 1) {
        sum += Number(digits[i]) * weight;
        weight += 1;
    }
    return sum % 10 === checkDigit;
}

/**
 * Trim, deduplicate, and partition raw CAS inputs into valid and invalid lists.
 */
export function normalizeCasList(input) {
    const rawItems = Array.isArray(input)
        ? input
        : typeof input === 'string'
            ? input.split(/[\s,;]+/)
            : [];
    const seen = new Set();
    const valid = [];
    const invalid = [];

    for (const item of rawItems) {
        const trimmed = String(item ?? '').trim();
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        if (validateCasChecksum(trimmed)) {
            valid.push(trimmed);
        } else {
            invalid.push(trimmed);
        }
    }
    return { valid, invalid };
}

function extractScopeCodes(text) {
    const found = new Set();
    const source = String(text || '');
    const patterns = [
        /\b\d+\s*CFR\s*(?:Part\s*)?\d+(?:\.\d+)?/gi,
        /\bASTM\s*[A-Z]\d+(?:-\d+)?/gi,
        /\bCPSIA\s*(?:Sec\.?\s*)?\d+/gi,
    ];
    for (const re of patterns) {
        let match;
        while ((match = re.exec(source)) !== null) {
            found.add(match[0].replace(/\s+/g, ' ').trim());
        }
    }
    return Array.from(found);
}

function isBlockedHtml(html) {
    const lower = String(html || '').toLowerCase();
    if (!lower.trim()) return true;
    const markers = [
        'cf-chl-',
        'just a moment...',
        'captcha',
        'access denied',
        'request blocked',
        'verify you are human',
    ];
    return markers.some((m) => lower.includes(m));
}

function parseLabRowCells(cells) {
    if (cells.length < 2) return null;
    const first = cells[0];
    const second = cells[1];
    const third = cells[2] || '';
    const fourth = cells[3] || '';
    const fifth = cells[4] || '';
    const combined = cells.join(' ');
    const idMatch = first.match(/\b(\d{3,6})\b/) || combined.match(/lab\s*(?:id|#)?\s*[:#]?\s*(\d{3,6})/i);
    const labId = idMatch ? idMatch[1] : null;
    const name = labId && /^\d{3,6}$/.test(first) ? second : first;
    if (!name || /^(lab\s*id|laboratory|name)$/i.test(name.trim())) return null;
    const location = third || '';
    const scopeText = fourth || combined;
    const statusText = fifth || (/inactive|suspended|revoked|withdrawn/i.test(combined) ? 'Inactive' : 'Accepted');
    return {
        labId,
        name: name.trim(),
        cityCountry: location.trim(),
        scopes: extractScopeCodes(scopeText),
        status: statusText.trim(),
    };
}

/**
 * Parse CPSC-accepted laboratory directory HTML (table rows or card blocks).
 * Gracefully returns action_succeed: false for empty, blocked, or unparseable HTML.
 */
export function parseCpscLabSearchHtml(html) {
    if (typeof html !== 'string' || !html.trim()) {
        return { action_succeed: false, reason: 'EMPTY_HTML', labs: [] };
    }
    if (isBlockedHtml(html)) {
        return { action_succeed: false, reason: 'BLOCKED_OR_CHALLENGE_HTML', labs: [] };
    }

    const labs = [];
    const rowRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi;
    let rowMatch;
    while ((rowMatch = rowRe.exec(html)) !== null) {
        const cellMatches = rowMatch[1].match(/<t[dh]\b[^>]*>([\s\S]*?)<\/t[dh]>/gi) || [];
        const isHeaderOnly = cellMatches.length > 0 && cellMatches.every((c) => /^<th\b/i.test(c));
        if (isHeaderOnly) continue;
        const cells = cellMatches.map((c) => stripHtmlTags(c)).filter((c) => c.length > 0);
        const parsed = parseLabRowCells(cells);
        if (parsed) labs.push(parsed);
    }

    if (labs.length === 0) {
        const cardRe = /<(?:div|article|li)\b[^>]*class=["'][^"']*(?:lab-card|lab-item|result-card)[^"']*["'][^>]*>([\s\S]*?)<\/(?:div|article|li)>/gi;
        let cardMatch;
        while ((cardMatch = cardRe.exec(html)) !== null) {
            const text = stripHtmlTags(cardMatch[1]);
            const idMatch = text.match(/Lab\s*ID\s*[:#]?\s*(\d{3,6})/i) || text.match(/\b(\d{4,6})\b/);
            const nameMatch = cardMatch[1].match(/<h[2-5]\b[^>]*>([\s\S]*?)<\/h[2-5]>/i);
            const locMatch = text.match(/(?:Location|City|Country)\s*:\s*([^|;]+)/i);
            const statusMatch = text.match(/(?:Status)\s*:\s*(Accepted|Active|Inactive|Suspended|Revoked|Withdrawn)/i);
            const name = nameMatch ? stripHtmlTags(nameMatch[1]) : text.slice(0, 80);
            if (!name) continue;
            labs.push({
                labId: idMatch ? idMatch[1] : null,
                name,
                cityCountry: locMatch ? locMatch[1].trim() : '',
                scopes: extractScopeCodes(text),
                status: statusMatch ? statusMatch[1] : 'Accepted',
            });
        }
    }

    if (labs.length === 0) {
        return { action_succeed: false, reason: 'NO_LAB_RECORDS_PARSED', labs: [] };
    }
    return { action_succeed: true, reason: 'OK', labs };
}

function normalizeScopeToken(scope) {
    return String(scope || '')
        .toUpperCase()
        .replace(/\bPART\s+/g, '')
        .replace(/\bSEC\.?\s*/g, '')
        .replace(/\s+/g, ' ')
        .trim();
}

/**
 * Evaluate whether a parsed CPSC lab record satisfies required eFiling scopes and optional country filter.
 */
export function evaluateCpscLabScope({ lab, requiredScopes = [], country = '' } = {}) {
    if (!lab || typeof lab !== 'object' || !lab.name) {
        return {
            action_succeed: false,
            matchedScopes: [],
            missingScopes: Array.isArray(requiredScopes) ? requiredScopes : [],
            fullMatch: false,
            riskFlags: ['INVALID_LAB_RECORD'],
            recommendation: 'Provide a valid parsed CPSC lab record before evaluating eFiling scope coverage.',
        };
    }

    const labScopes = Array.isArray(lab.scopes) ? lab.scopes : [];
    const labScopeNorm = new Set(labScopes.map(normalizeScopeToken));
    const reqList = (Array.isArray(requiredScopes) ? requiredScopes : [])
        .map((s) => String(s || '').trim())
        .filter(Boolean);

    const matchedScopes = [];
    const missingScopes = [];
    for (const req of reqList) {
        if (labScopeNorm.has(normalizeScopeToken(req))) {
            matchedScopes.push(req);
        } else {
            missingScopes.push(req);
        }
    }
    const riskFlags = [];
    const statusNorm = String(lab.status || '').toLowerCase();
    if (/inactive|suspended|revoked|withdrawn/.test(statusNorm)) {
        riskFlags.push('LAB_NOT_ACTIVE');
    }
    if (missingScopes.length > 0) {
        riskFlags.push('MISSING_REQUIRED_SCOPES');
    }
    const countryFilter = String(country || '').trim().toLowerCase();
    if (countryFilter && !String(lab.cityCountry || '').toLowerCase().includes(countryFilter)) {
        riskFlags.push('COUNTRY_MISMATCH');
    }

    const fullMatch = missingScopes.length === 0 && !riskFlags.includes('LAB_NOT_ACTIVE');
    let recommendation = 'Lab covers all requested scopes in parsed record; verify latest acceptance letter on CPSC portal before filing.';
    if (riskFlags.includes('LAB_NOT_ACTIVE')) {
        recommendation = 'Do not use this lab for eFiling until active CPSC acceptance status is restored.';
    } else if (missingScopes.length > 0) {
        recommendation = `Lab is missing scope(s): ${missingScopes.join(', ')}. Select an alternate CPSC-accepted lab or split testing.`;
    } else if (riskFlags.includes('COUNTRY_MISMATCH')) {
        recommendation = `Scopes match, but location "${lab.cityCountry}" does not match country filter "${country}".`;
    }

    return {
        action_succeed: true,
        matchedScopes,
        missingScopes,
        fullMatch,
        riskFlags,
        recommendation,
    };
}

/**
 * Deterministic multi-region CAS lookup across EU REACH SVHC, CA Prop 65, and US EPA TSCA 6(h) PBT.
 */
export function lookupCasMultiReg(cas, referenceDb = CAS_REFERENCE_DB) {
    const normalizedCas = String(cas ?? '').trim();
    if (!validateCasChecksum(normalizedCas)) {
        return {
            action_succeed: false,
            cas: normalizedCas,
            validChecksum: false,
            foundInBaseline: false,
            name: null,
            category: null,
            eu_reach_svhc: { listed: null, status: 'INVALID_CAS_CHECKSUM', note: 'Failed CAS RN format or check-digit validation.' },
            ca_prop65: { listed: null, status: 'INVALID_CAS_CHECKSUM', note: 'Failed CAS RN format or check-digit validation.' },
            us_epa_tsca_6h_pbt: { listed: null, status: 'INVALID_CAS_CHECKSUM', note: 'Failed CAS RN format or check-digit validation.' },
            overallRisk: 'UNKNOWN_NOT_IN_BASELINE',
            referenceDbVersion: REFERENCE_DB_VERSION,
            dataFreshnessNote: DATA_FRESHNESS_NOTE,
        };
    }

    const entry = referenceDb && Object.prototype.hasOwnProperty.call(referenceDb, normalizedCas)
        ? referenceDb[normalizedCas]
        : null;

    if (!entry) {
        return {
            action_succeed: true,
            cas: normalizedCas,
            validChecksum: true,
            foundInBaseline: false,
            name: null,
            category: null,
            eu_reach_svhc: { listed: null, status: 'NOT_IN_BASELINE', note: 'Not present in baseline snapshot; verify on ECHA Candidate List.' },
            ca_prop65: { listed: null, status: 'NOT_IN_BASELINE', note: 'Not present in baseline snapshot; verify on OEHHA Prop 65 list.' },
            us_epa_tsca_6h_pbt: { listed: null, status: 'NOT_IN_BASELINE', note: 'Not one of the 5 TSCA Section 6(h) PBT rules in baseline; verify on EPA registry.' },
            overallRisk: 'UNKNOWN_NOT_IN_BASELINE',
            referenceDbVersion: REFERENCE_DB_VERSION,
            dataFreshnessNote: DATA_FRESHNESS_NOTE,
        };
    }

    const hitCount = [
        Boolean(entry.eu_reach_svhc?.listed),
        Boolean(entry.ca_prop65?.listed),
        Boolean(entry.us_epa_tsca_6h_pbt?.listed),
    ].filter(Boolean).length;

    let overallRisk = 'LOW';
    if (entry.us_epa_tsca_6h_pbt?.listed || hitCount >= 2) {
        overallRisk = 'HIGH';
    } else if (hitCount === 1) {
        overallRisk = 'MEDIUM';
    }

    return {
        action_succeed: true,
        cas: normalizedCas,
        validChecksum: true,
        foundInBaseline: true,
        name: entry.name,
        category: entry.category,
        eu_reach_svhc: entry.eu_reach_svhc,
        ca_prop65: entry.ca_prop65,
        us_epa_tsca_6h_pbt: entry.us_epa_tsca_6h_pbt,
        overallRisk,
        referenceDbVersion: REFERENCE_DB_VERSION,
        dataFreshnessNote: DATA_FRESHNESS_NOTE,
    };
}
