'use strict';
function createTavernRoles() {
  const pending = new Map();
  function register(message, override) {
    if (!Array.isArray(override?.modelIncludes) || !['user','assistant','system'].includes(override.role)) return;
    const keys = override.modelIncludes.filter(k => typeof k === 'string').map(k => k.trim().toLowerCase()).filter(Boolean);
    if (keys.length) pending.set(message, {keys, role:override.role});
  }
  function resolve(messages, model, editor) {
    const name = typeof model === 'string' ? model.toLowerCase() : '';
    if (pending.size) for (const m of messages) {
      const rule = pending.get(m);
      if (!rule || !rule.keys.some(k => name.includes(k)) || m.role === rule.role) continue;
      if (editor) editor.setInsertedRole(m.vcpSig, rule.role);
      else m.role = rule.role;
    }
    pending.clear();
  }
  return {register, resolve};
}
module.exports = {createTavernRoles};
