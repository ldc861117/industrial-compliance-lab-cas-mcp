import { Actor, log } from 'apify';
import { fetchCpscLabScopeChecks, resolvePubChemIdentity } from './api.js';
import {
    FREE_TIER_MAX_ITEMS,
    lookupCasMultiReg,
    normalizeCasList,
    resolveEffectiveItemCap,
    resolveExecutionPlan,
} from './parser.js';

export const PPE_EVENT_CPSC_LAB_SCOPE = 'cpsc-lab-scope-check';
export const PPE_EVENT_CAS_MULTIREG = 'cas-multireg-lookup';

/**
 * Push rows and charge Actor.charge({ eventName, count: 1 }) strictly when action_succeed !== false.
 */
async function chargeAndPushRows(rows, eventName, { isFreeTierCapped = false, chargeFn = null } = {}) {
    if (!Array.isArray(rows) || rows.length === 0) {
        return { pushed: 0, charged: 0, budgetExhausted: false };
    }
    const scrapedAt = new Date().toISOString();
    const toPush = [];
    let charged = 0;
    let budgetExhausted = false;

    for (const row of rows) {
        const stamped = {
            ...row,
            scraped_at: scrapedAt,
            truncatedForFreeTier: isFreeTierCapped,
            freeTierLimit: FREE_TIER_MAX_ITEMS,
        };
        if (stamped.action_succeed === false) {
            toPush.push(stamped);
            continue;
        }
        if (budgetExhausted) continue;

        if (typeof chargeFn === 'function') {
            const chargeRes = await chargeFn({ eventName, count: 1 });
            if (typeof chargeRes?.chargedCount === 'number' && chargeRes.chargedCount < 1) {
                budgetExhausted = true;
                continue;
            }
            charged += 1;
            if (chargeRes?.eventChargeLimitReached) {
                budgetExhausted = true;
            }
        }
        toPush.push(stamped);
    }

    if (toPush.length > 0) {
        await Actor.pushData(toPush);
    }
    return { pushed: toPush.length, charged, budgetExhausted };
}

function formatCasDatasetRow(lookup, pubchem = null) {
    return {
        record_type: 'cas_multireg_lookup',
        action_succeed: lookup.action_succeed,
        reference_id: lookup.cas,
        name_or_substance: lookup.name || pubchem?.synonyms?.[0] || 'Unknown / Not in Baseline',
        category: lookup.category,
        valid_checksum: lookup.validChecksum,
        found_in_baseline: lookup.foundInBaseline,
        overall_risk: lookup.overallRisk,
        eu_reach_svhc: lookup.eu_reach_svhc?.status || null,
        eu_reach_svhc_detail: lookup.eu_reach_svhc,
        ca_prop65: lookup.ca_prop65?.status || null,
        ca_prop65_detail: lookup.ca_prop65,
        us_epa_tsca_6h_pbt: lookup.us_epa_tsca_6h_pbt?.status || null,
        us_epa_tsca_6h_pbt_detail: lookup.us_epa_tsca_6h_pbt,
        pubchem_cid: pubchem?.cid ?? null,
        pubchem_synonyms: pubchem?.synonyms ?? [],
        reference_db_version: lookup.referenceDbVersion,
        dataFreshnessNote: lookup.dataFreshnessNote,
    };
}

await Actor.init();

try {
    const input = (await Actor.getInput()) ?? {};
    const {
        mode = 'all',
        labQuery = 'SGS',
        labCountry = '',
        requiredScopes = ['16 CFR Part 1303', '16 CFR Part 1307'],
        casNumbers = ['117-81-7', '335-67-1', '68937-41-7', '7439-92-1'],
        enrichWithPubChem = false,
        dryRun = false,
        maxItems = 25,
    } = input;

    const plan = resolveExecutionPlan({ mode });
    const { effectiveMaxItems, isFreeTierCapped } = resolveEffectiveItemCap(
        maxItems,
        process.env.APIFY_USER_IS_PAYING,
    );
    const chargeFn = typeof Actor.charge === 'function'
        ? (opts) => (opts.eventName === 'cpsc-lab-scope-check'
            ? Actor.charge({ eventName: 'cpsc-lab-scope-check', count: opts.count })
            : Actor.charge({ eventName: 'cas-multireg-lookup', count: opts.count }))
        : null;

    if (isFreeTierCapped) {
        log.info(`Free-plan run detected: capping each source at ${FREE_TIER_MAX_ITEMS} items.`);
    }

    const counts = { labs: 0, cas: 0, charged: 0 };
    let budgetExhausted = false;

    if (plan.runCpscLabScope && !budgetExhausted) {
        const labRows = await fetchCpscLabScopeChecks({
            query: labQuery,
            country: labCountry,
            requiredScopes: Array.isArray(requiredScopes) ? requiredScopes : [],
            maxItems: effectiveMaxItems,
            dryRun: Boolean(dryRun),
        });
        const res = await chargeAndPushRows(labRows, PPE_EVENT_CPSC_LAB_SCOPE, {
            isFreeTierCapped,
            chargeFn,
        });
        counts.labs = res.pushed;
        counts.charged += res.charged;
        budgetExhausted = res.budgetExhausted;
    }

    if (plan.runCasMultireg && !budgetExhausted) {
        const { valid, invalid } = normalizeCasList(casNumbers);
        const combined = [...valid, ...invalid];
        const casTruncated = isFreeTierCapped && combined.length > FREE_TIER_MAX_ITEMS;
        const targets = combined.slice(0, effectiveMaxItems);
        const casRows = [];

        for (const cas of targets) {
            const lookup = lookupCasMultiReg(cas);
            let pubchem = null;
            if (enrichWithPubChem && lookup.validChecksum) {
                pubchem = await resolvePubChemIdentity(cas, { dryRun: Boolean(dryRun) });
            }
            casRows.push(formatCasDatasetRow(lookup, pubchem));
        }

        const res = await chargeAndPushRows(casRows, PPE_EVENT_CAS_MULTIREG, {
            isFreeTierCapped: casTruncated || isFreeTierCapped,
            chargeFn,
        });
        counts.cas = res.pushed;
        counts.charged += res.charged;
        budgetExhausted = res.budgetExhausted;
    }

    let statusMessage = `Completed: ${counts.labs} CPSC lab checks, ${counts.cas} CAS lookups (${counts.charged} billable events).`;
    if (budgetExhausted) statusMessage += ' Stopped cleanly at user max charge limit.';
    if (isFreeTierCapped) statusMessage += ` (freeTierLimit: ${FREE_TIER_MAX_ITEMS}).`;

    await Actor.exit({ statusMessage });
} catch (error) {
    log.error('Industrial Compliance Actor execution failed', { message: error.message });
    await Actor.fail(error.message);
}
