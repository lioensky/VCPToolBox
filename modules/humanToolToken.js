'use strict';

// No token alphabet or strength policy: only the minimum length and what
// can round-trip through browser/Node HTTP headers without trimming.
function isHumanToolToken(value) {
    return typeof value === 'string' && value.length >= 6 &&
        value === value.trim() && !/[^\x20-\x7e\xa0-\xff]/.test(value);
}

module.exports = { isHumanToolToken };
