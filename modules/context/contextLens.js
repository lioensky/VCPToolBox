'use strict';
const { randomUUID } = require('node:crypto');
const { isDeepStrictEqual } = require('node:util');
const {ROLES: roles, conflict} = require('./contextTypes');
const {createStructure} = require('./contextStructure');
const media = new Map(Object.entries({image_url:'image',input_image:'image',input_audio:'audio',input_file:'file',file:'file',video_url:'video'}));

// Caller owns the immutable native JSON snapshot. No native object is shared with plugins.
function openLens(protocol, raw, model = raw.model) {
  const gem = protocol === 'gemini', resp = protocol === 'responses';
  if (!gem && !resp && protocol !== 'chat') throw new TypeError('Unknown protocol');
  if (typeof model !== 'string' || !model) throw new TypeError('Missing model');
  const domain = randomUUID();
  let seq = 0, closed = false;
  const ticket = kind => `${domain}:${kind}${++seq}`;
  const floors = [], bindings = [];
  const field = gem ? 'contents' : resp ? 'input' : 'messages';
  function project(role, value, path, locked = false) {
    if (!roles.has(role)) return;
    const content = [], slots = [];
    const parts = Array.isArray(value) ? value : [value];
    if (parts.some(p => p?.thoughtSignature != null || p?.thought === true)) locked = true;
    for (const [i,p] of parts.entries()) {
      const at = Array.isArray(value) ? [...path,i] : path;
      if (typeof p === 'string' && !Array.isArray(value)) {
        content.push({type:'text',text:p,vcpSig:ticket('p')}); slots.push(at); continue;
      }
      if (!p || typeof p !== 'object' || p.thought || p.functionCall || p.functionResponse) continue;
      const text = gem ? !p.type : resp ? ['input_text','output_text'].includes(p.type) : p.type === 'text';
      if (text && typeof p.text === 'string') {
        content.push({type:'text',text:p.text,vcpSig:ticket('p')});
        slots.push([...at,'text']);
        if (p.annotations?.length) locked = true;
        continue;
      }
      const file = gem && (p.fileData || p.inlineData);
      const mime = typeof file?.mimeType === 'string' ? file.mimeType : undefined;
      const family = mime?.split('/')[0];
      const type = gem ? file && (['image','audio','video'].includes(family) ? family : 'file') : media.get(p.type);
      if (type) {
        content.push({type,vcpSig:ticket('p'),ref:ticket('r'),...(mime ? {mime} : {})});
        slots.push(at);
      }
    }
    if (!content.length) return;
    floors.push({role,content,vcpSig:ticket('f')});
    const index = path[0] === field && Number.isInteger(path[1]) ? path[1] : null;
    bindings.push({slots,locked,index,complete:content.length === parts.length,arrayPath:Array.isArray(value)?path:null,nativeLength:parts.length,added:new Map()});
  }
  if (gem) project('system',raw.systemInstruction?.parts,['systemInstruction','parts']);
  if (resp && typeof raw.instructions === 'string') project('system',raw.instructions,['instructions']);
  if (resp && typeof raw.input === 'string') project('user',raw.input,['input']);
  else if (Array.isArray(raw[field])) raw[field].forEach((m,i) => {
    if (!m || typeof m !== 'object') return;
    if (gem) {
      if (['model','user'].includes(m.role)) project(m.role === 'model' ? 'assistant' : 'user',m.parts,[field,i,'parts']);
    } else if (!resp || m.type == null || m.type === 'message') {
      project(m.role,m.content,[field,i,'content'],Boolean(m.tool_calls || m.function_call || m.thoughtSignature || (resp && m.id)));
    }
  });
  const view = {model,messages:structuredClone(floors)};
  const structure = createStructure({protocol,raw,field,ticket,floors,bindings,view,isClosed:()=>closed});
  function appendText(sig,text) {
    if (closed) conflict('LENS_CLOSED');
    const i=floors.findIndex(f=>f.vcpSig===sig), b=bindings[i], live=view.messages[i];
    if (!b || live?.vcpSig!==sig || live.content.length!==floors[i].content.length || typeof text!=='string') conflict('LENS_PART');
    if (b.locked || (!b.generated && !b.arrayPath)) conflict('LENS_PROTECTED_APPEND');
    const part={type:'text',text,vcpSig:ticket('p')};
    if (!b.generated) b.added.set(floors[i].content.length,[...b.arrayPath,b.nativeLength++]);
    floors[i].content.push(part);
    live.content.push({...part});
  }
  function validate(messages = view.messages) {
    if (!Array.isArray(messages) || messages.length !== floors.length) conflict('LENS_STRUCTURE');
    const edits = [];
    for (const [i,base] of floors.entries()) {
      const next = messages[i];
      if (!Array.isArray(next?.content) || next.content.length !== base.content.length ||
          !isDeepStrictEqual({...next,content:null},{...base,content:null})) conflict('LENS_FLOOR');
      for (const [j,part] of base.content.entries()) {
        const delta = next.content[j];
        const added = bindings[i].added?.get(j);
        if (!added && isDeepStrictEqual(delta,part)) continue;
        if (part.type !== 'text' || typeof delta?.text !== 'string' || !isDeepStrictEqual({...delta,text:part.text},part)) conflict('LENS_PART');
        if (bindings[i].locked) conflict('LENS_PROTECTED');
        if (added) edits.push([added,structure.encodeText(base.role,delta.text)]);
        else if (!bindings[i].generated) edits.push([bindings[i].slots[j],delta.text]);
      }
    }
    return edits;
  }
  function adopt(messages) {
    if (closed) conflict('LENS_CLOSED');
    validate(messages);
    view.messages = messages;
  }
  function commit(messages = view.messages) {
    if (closed) conflict('LENS_CLOSED');
    closed = true;
    const edits=validate(messages);
    // Copy changed branches once, even for long multi-part conversations.
    if (!edits.length && !structure.isDirty()) return raw;
    const out = {...raw};
    for (const [path,text] of edits) {
      let src = raw, dst = out;
      for (const key of path.slice(0,-1)) {
        src = src[key];
        if (dst[key] === src) dst[key] = Array.isArray(src) ? src.slice() : {...src};
        dst = dst[key];
      }
      dst[path.at(-1)] = text;
    }
    structure.render(out,messages);
    return out;
  }
  return {view,commit,adopt,editor:{...structure.editor,appendText}};
}
module.exports = {openLens};
