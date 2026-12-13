'use strict';
const {isDeepStrictEqual: equal} = require('node:util');
const {ROLES, conflict} = require('./contextTypes');

function createStructure({protocol,raw,field,ticket,floors,bindings,view,isClosed}) {
  const gem = protocol === 'gemini', resp = protocol === 'responses';
  const wire = Array.isArray(raw[field]) ? Array.from(raw[field], (item,index)=>({item,index})) : [];
  for (const [i,b] of bindings.entries()) if (b.index !== null) wire[b.index].sig = floors[i].vcpSig;
  let dirty = false;
  function locate(sig) {
    if (isClosed()) conflict('LENS_CLOSED');
    const i = floors.findIndex(f => f.vcpSig === sig);
    if (i < 0 || floors.length !== view.messages.length || view.messages[i]?.vcpSig !== sig) conflict('LENS_FLOOR');
    const w = wire.findIndex(slot => slot.sig === sig);
    if (w < 0) conflict('LENS_REGION');
    return {i,w};
  }
  function makeFloor(role, content) {
    if (!ROLES.has(role) || (gem && role !== 'user' && role !== 'assistant') || !content.length) conflict('LENS_NEW_FLOOR');
    return {role,content:content.map(part => ({...part,vcpSig:ticket('p')})),vcpSig:ticket('f')};
  }
  function publish(i,w,count,newFloors,media = new Map(),source) {
    floors.splice(i,count,...newFloors);
    bindings.splice(i,count,...newFloors.map(() => ({generated:true})));
    view.messages.splice(i,count,...structuredClone(newFloors));
    wire.splice(w,count,...newFloors.map(f => ({sig:f.vcpSig,generated:true,media,source})));
    dirty = true;
  }
  function barrier(slot) {
    const m = slot?.item;
    if (!m) return false;
    if (gem) return m.parts?.some?.(p => p?.functionCall || p?.functionResponse || p?.thoughtSignature || p?.thought);
    if (resp) return (m.type && m.type !== 'message') || m.role === 'assistant';
    return m.role === 'tool' || m.role === 'function' || m.tool_calls || m.function_call;
  }
  function insert(sig,offset,floor) {
    const {i,w}=locate(sig);
    if (barrier(wire[w+offset-1]) && barrier(wire[w+offset])) conflict('LENS_PROTECTED_GAP');
    const content = typeof floor?.content === 'string' ? [{type:'text',text:floor.content}] : floor?.content;
    if (!Array.isArray(content) || content.some(p => p?.type !== 'text' || typeof p.text !== 'string' || Object.keys(p).some(k => k !== 'type' && k !== 'text'))) conflict('LENS_NEW_PART');
    publish(i+offset,w+offset,0,[makeFloor(floor.role,content)]);
    return view.messages[i+offset];
  }
  function split(sig, fragments) {
    const {i,w}=locate(sig);
    const base=floors[i], current=view.messages[i], binding=bindings[i], slot=wire[w];
    if (binding.locked || (!slot.generated && (!binding.complete || Object.keys(slot.item).some(k => !['type','role',gem?'parts':'content'].includes(k))))) conflict('LENS_PROTECTED_SPLIT');
    if (!Array.isArray(fragments) || !fragments.length || !Array.isArray(current.content) || current.content.length !== base.content.length || !equal({...current,content:null},{...base,content:null})) conflict('LENS_SPLIT');
    const media = new Map(), bySource = new Map();
    for (const [j,p] of base.content.entries()) {
      const live=current.content[j];
      if (!equal(p.type === 'text' && typeof live?.text === 'string' ? {...live,text:p.text} : live,p)) conflict('LENS_PART');
      bySource.set(p.vcpSig,j);
      if (p.type !== 'text') {
        media.set(p.ref,slot.generated ? slot.media.get(p.ref) : binding.slots[j].reduce((o,k)=>o[k],raw));
      } else if (!slot.generated && binding.slots[j]?.at(-1) === 'text') {
        const native = binding.slots[j].slice(0,-1).reduce((o,k)=>o[k],raw);
        if (Object.keys(native).some(k=>k !== 'type' && k !== 'text')) conflict('LENS_PROTECTED_SPLIT');
      }
    }
    const seenMedia=new Set();
    let last=-1;
    const next=fragments.map(fragment => {
      if (!Array.isArray(fragment?.content)) conflict('LENS_SPLIT');
      const content=fragment.content.map(ref => {
        const j=bySource.get(ref?.source);
        if (j===undefined || j<last) conflict('LENS_SPLIT_SOURCE');
        last=j;
        const p=base.content[j];
        if (p.type==='text') {
          if (typeof ref.text!=='string') conflict('LENS_SPLIT_SOURCE');
          return {type:'text',text:ref.text};
        }
        if (fragment.role!==base.role || seenMedia.has(p.ref) || Object.hasOwn(ref,'text')) conflict('LENS_SPLIT_MEDIA');
        seenMedia.add(p.ref);
        return p;
      });
      return makeFloor(fragment.role,content);
    });
    if (seenMedia.size!==media.size) conflict('LENS_SPLIT_MEDIA');
    publish(i,w,1,next,media,sig);
  }
  function encodeText(role,text) {
    if (gem) return {text};
    return {type:resp ? (role==='assistant'?'output_text':'input_text') : 'text',text, ...(resp && role==='assistant' ? {annotations:[]} : {})};
  }
  function encode(floor, slot) {
    const content = floor.content.map(p => p.type !== 'text' ? slot.media.get(p.ref) : encodeText(floor.role,p.text));
    if (gem) return {role:floor.role==='assistant'?'model':'user',parts:content};
    return resp ? {type:'message',role:floor.role,content} : {role:floor.role,content};
  }
  function render(out,messages) {
    if (!dirty) return;
    const bySig = new Map(messages.map(m => [m.vcpSig,m]));
    const native = out[field];
    out[field] = wire.map(slot => slot.generated ? encode(bySig.get(slot.sig),slot) : native[slot.index]);
  }
  function setInsertedRole(sig,role) {
    const {i,w}=locate(sig);
    if (!wire[w].generated || wire[w].source || !ROLES.has(role)) conflict('LENS_ROLE');
    if (gem && !['user','assistant'].includes(role)) return false;
    floors[i].role = view.messages[i].role = role;
    return true;
  }
  return {editor:{setInsertedRole,insertBefore:(sig,f)=>insert(sig,0,f),insertAfter:(sig,f)=>insert(sig,1,f),split},render,isDirty:()=>dirty,encodeText};
}
module.exports = {createStructure};
