'use strict';

const PROVIDER_ID = /^[a-z][a-z0-9-]{0,39}$/;
const MODEL_ID = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;

/**
 * Internal policy, not an authentication protocol.
 *
 * Only the trusted host composition root may access issue() and revoke().
 * Never expose those functions to HTTP, renderer, plugins or model tools.
 * The host must independently establish the identity and consent behind
 * every issuance. Serialized copies cannot recover object capabilities.
 */
function createApplicationPolicy() {
    const grants = new WeakMap();

    function issue({
        purpose,
        providerId,
        modelIds,
        catalogAllowed = false,
        inferenceAllowed = false
    } = {}) {
        if (purpose !== 'manual-direct-chat') return null;
        if (typeof providerId !== 'string' || !PROVIDER_ID.test(providerId)) {
            return null;
        }
        if (!Array.isArray(modelIds) || modelIds.length === 0 ||
            modelIds.length > 1000) {
            return null;
        }

        const allowedModels = new Set();
        for (const modelId of modelIds) {
            if (typeof modelId !== 'string' || !MODEL_ID.test(modelId)) {
                return null;
            }
            allowedModels.add(modelId);
        }

        if (catalogAllowed !== true) return null;
        if (inferenceAllowed !== true && inferenceAllowed !== false) return null;

        const context = Object.freeze(Object.create(null));
        grants.set(context, {
            providerId,
            allowedModels,
            inferenceAllowed
        });
        return context;
    }

    function revoke(context) {
        return grants.delete(context);
    }

    function authorizeCatalog(context) {
        return grants.has(context);
    }

    function canPublishProvider(context, providerId) {
        const grant = grants.get(context);
        return grant !== undefined && grant.providerId === providerId;
    }

    function authorize({ hostContext, purpose, providerId, modelId } = {}) {
        const grant = grants.get(hostContext);
        if (!grant || grant.providerId !== providerId) return false;
        if (purpose === 'catalog') return modelId === null;
        if (purpose !== 'inference') return false;
        return grant.inferenceAllowed === true &&
            typeof modelId === 'string' && grant.allowedModels.has(modelId);
    }

    function allowSelection(context, publicId) {
        const grant = grants.get(context);
        if (!grant || !grant.inferenceAllowed ||
            typeof publicId !== 'string') return false;
        const prefix = `vmp/${grant.providerId}/`;
        if (!publicId.startsWith(prefix)) return false;
        return grant.allowedModels.has(publicId.slice(prefix.length));
    }

    // Only this restricted surface belongs in the request-processing path.
    const checks = Object.freeze({
        authorizeCatalog,
        canPublishProvider,
        authorize,
        allowSelection
    });

    return Object.freeze({ issue, revoke, checks });
}

module.exports = Object.freeze({ createApplicationPolicy });