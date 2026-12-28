'use strict';
const { randomUUID, createHash } = require('node:crypto');
const { estimateBodyTokens } = require('../../modules/contextBudget');
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const valid = n => Number.isSafeInteger(n) && n >= 0 ? n : null;
function counts(u) {
  const input = valid(u?.prompt_tokens);
  const cached = valid(u?.prompt_tokens_details?.cached_tokens);
  return { input, cached: input && cached <= input ? cached : null, output: valid(u?.completion_tokens) };
}
// RoleDivider can project historical tool results as user messages. Only the
// envelope identifies a boundary; quoted protocol samples are ordinary history.
const receiptHeader = /^(?:<<<\[VCP_TOOL_BATCH_START:|\[\[VCP调用结果信息汇总[：:]|<!--\s*VCP_TOOL_PAYLOAD\s*-->)/;
const dynamicHeader = /^(?:\[系统提示:\]\r?\n|<!--\s*VCP_RAG_BLOCK_START\b)/;
function inspect(body,b=JSON.parse(body)) {
  const m=b.messages;
  if (!Array.isArray(m) || m[0]?.role !== 'system' || typeof m[0].content !== 'string' ||
      typeof b.model !== 'string' || !b.model.trim() || /^vmp\//i.test(b.model.trim()) || b.stream !== true ||
      (b.n != null && b.n !== 1) || b.previous_response_id || b.store || b.functions || b.function_call ||
      (b.tool_choice && !['auto','none'].includes(b.tool_choice)) || m.at(-1)?.role !== 'user') return;
  // Locate one marked tray in the final layout; never infer depth from model defaults.
  const tray = x => ['user','system'].includes(x.role) && typeof x.content === 'string' && /^\[系统提示:\]\r?\n/.test(x.content) && x.content.includes('<!-- VCP_RAG_BLOCK_START ') && x.content.includes('<!-- VCP_RAG_BLOCK_END -->');
  const boundary=m.findIndex((x,i)=>i>0 && tray(x));
  if(boundary<2 || boundary>=m.length-1 || m.slice(boundary+1).some(tray)) return;
  // Follow the host-approved request; stop only at a complete prefix boundary.
  let cut = 0;
  for (let i=0; i<boundary; i++) {
    const x = m[i];
    if (Array.isArray(x.content) && x.content.some(p=>p?.cache_control)) break;
    if (i && !['assistant','user','tool'].includes(x.role)) return;
    if(x.role==='user') {
      const parts=Array.isArray(x.content)?x.content.map(part=>part?.text):[x.content];
      if(parts.some(text=>typeof text==='string' && dynamicHeader.test(text.trimStart()))) break;
    }
    if (Array.isArray(x.content) && x.content.some(p=>p.type !== 'text' && !(p.type === 'image_url' && /^data:image\/(png|jpeg|webp|gif);base64,/.test(p.image_url?.url)))) return;
    if (x.role === 'user' && typeof x.content === 'string') {
      const text=x.content.trimStart();
      if (text && !receiptHeader.test(text) && !/^\[系统|VCP系统广播通知栏/.test(text)) cut=i+1;
    }
  }
  if (!cut) return;
  const messages = m.slice(0,cut);
  const size = estimateBodyTokens({...b,messages}), total = estimateBodyTokens(b);
  if (!(size > 0 && total >= size)) return;
  const fingerprint = n => digest([b.model,b.tools,m.slice(0,n)]);
  const key = fingerprint(cut);
  const last = messages.at(-1);
  messages[cut-1] = {...last,content:last.content+' Instead, reply only OK.'};
  const seed = {...b,messages,max_completion_tokens:16,requestId:randomUUID()};
  delete seed.max_tokens;
  return { model:b.model, cut, size, total, key, matches:a=>a.cut<=cut && fingerprint(a.cut)===a.key, payload:JSON.stringify(seed) };
}
async function drain(res) {
  if (res.status!==200 || !/^text\/event-stream/i.test(res.headers.get('content-type')||'')) throw Error('response');
  let tail='', bytes=0, visible=0, usage;
  res.body.setEncoding('utf8');
  for await (const chunk of res.body) {
    bytes+=Buffer.byteLength(chunk);
    if (bytes>65536) throw Error('size');
    const lines=(tail+chunk).split('\n'); tail=lines.pop();
    for (const line of lines) {
      if (!line.startsWith('data:')) continue;
      const data=line.slice(5).trim();
      if (data==='[DONE]') return counts(usage);
      const frame=JSON.parse(data);
      if (frame.error) throw Error('upstream');
      if (frame.usage) usage=frame.usage;
      for (const {delta={}} of frame.choices||[]) {
        visible+=(delta.content||'').length+(delta.reasoning_content||'').length;
        if (delta.tool_calls || delta.function_call || visible>128) throw Error('output');
      }
    }
  }
  throw Error('incomplete');
}
module.exports={inspect,counts,drain,digest};
