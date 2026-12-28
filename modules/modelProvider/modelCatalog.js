'use strict';

const { parseModelId, projectReasoningLevels } = require('./providerRegistry');

/**
 * Merge already-authorized, host-projected model catalogs.
 *
 * This is a pure operation. It never discovers providers, performs network
 * requests, grants access, or mutates the supplied upstream catalog.
 *
 * Ordinary model IDs take precedence. Namespace collisions must also be
 * blocked by the host at inference admission; listing is not authorization.
 */
function mergeModelCatalog(baseCatalog, contributions = []) {
    if (!baseCatalog || typeof baseCatalog !== 'object' ||
        Array.isArray(baseCatalog) || !Array.isArray(baseCatalog.data)) {
        throw new TypeError('Expected a valid base model catalog.');
    }
    if (!Array.isArray(contributions)) {
        throw new TypeError('Expected an array of provider contributions.');
    }

    const ordinaryIds = new Set();
    for (const item of baseCatalog.data) {
        if (typeof item?.id === 'string') ordinaryIds.add(item.id);
    }

    const appended = [];
    const seen = new Set();
    const conflicts = new Set();
    const diagnostics = [];

    for (const contribution of contributions) {
        const providerId = contribution?.providerId;
        const models = contribution?.models;

        if (typeof providerId !== 'string' ||
            !/^[a-z][a-z0-9-]{0,39}$/.test(providerId) ||
            !Array.isArray(models) || models.length > 1000) {
            diagnostics.push(Object.freeze({
                code: 'INVALID_PROVIDER_CONTRIBUTION'
            }));
            continue;
        }

        for (const model of models) {
            let identity;
            try {
                identity = parseModelId(model?.id);
            } catch {
                identity = null;
            }

            if (!identity || identity.providerId !== providerId) {
                diagnostics.push(Object.freeze({
                    code: 'INVALID_PROVIDER_MODEL',
                    providerId
                }));
                continue;
            }

            const id = identity.publicId;
            if (ordinaryIds.has(id)) {
                if (!conflicts.has(id)) {
                    conflicts.add(id);
                    diagnostics.push(Object.freeze({
                        code: 'MODEL_ID_CONFLICT',
                        providerId,
                        id
                    }));
                }
                continue;
            }

            if (seen.has(id)) continue;
            seen.add(id);

            // No arbitrary provider metadata or account data is exposed.
            // reasoning_levels is a capability hint only, re-validated here.
            const reasoningLevels = projectReasoningLevels(model.reasoning_levels);
            appended.push(Object.freeze({
                id,
                object: 'model',
                owned_by: `vmp-${providerId}`,
                ...(reasoningLevels ? { reasoning_levels: reasoningLevels } : {})
            }));
        }
    }

    const catalog = appended.length === 0
        ? baseCatalog
        : {
            ...baseCatalog,
            data: [...baseCatalog.data, ...appended]
        };

    return Object.freeze({
        catalog,
        addedCount: appended.length,
        // Internal provenance only. Never infer ownership from catalog rows.
        extensionIds: Object.freeze(appended.map(entry => entry.id)),
        conflicts: Object.freeze([...conflicts]),
        diagnostics: Object.freeze(diagnostics)
    });
}

module.exports = { mergeModelCatalog };