'use strict';
const ROLES = new Set(['system','developer','assistant','user']);
function conflict(code) { throw Object.assign(new Error(code), {code}); }
module.exports = {ROLES, conflict};
