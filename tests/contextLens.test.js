'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const {openLens} = require('../modules/context/contextLens');
const cases = {
  chat:{messages:[{role:'assistant',content:null,tool_calls:[{id:'hidden'}]},{role:'tool',content:'hidden'},{role:'user',content:[{type:'image_url',image_url:{url:'hidden'}},{type:'text',text:'old',extra:1}]}]},
  gemini:{systemInstruction:{parts:[{text:'head'}]},contents:[{role:'model',parts:[{thought:true,text:'hidden'},{text:'answer',thoughtSignature:'hidden'}]},{role:'user',parts:[{fileData:{fileUri:'hidden',mimeType:'video/mp4'}},{text:'old'}]}]},
  responses:{instructions:'head',input:[{type:'reasoning',encrypted_content:'hidden'},{type:'message',role:'user',content:[{type:'input_text',text:'old'}]}],previous_response_id:'hidden'}
};
for (const [protocol,raw] of Object.entries(cases)) {
  test(protocol+' round trip and targeted write',()=>{
    const open = () => openLens(protocol,raw,'target');
    assert.equal(open().commit(),raw);
    const {view,commit} = open();
    assert.ok(!JSON.stringify(view).includes('hidden'));
    const copy = structuredClone(view.messages);
    copy.at(-1).content.at(-1).text = 'new';
    const expected = JSON.parse(JSON.stringify(raw).replace('"old"','"new"'));
    assert.deepEqual(commit(copy),expected);
    assert.throws(()=>commit(),/CLOSED/);
    assert.ok(JSON.stringify(raw).includes('"old"'));
    assert.throws(()=>open().commit(open().view.messages),/FLOOR/);
  });
}
test('protected edits, duplicate tickets and untracked insertion fail closed',()=>{
  const open = () => openLens('gemini',cases.gemini,'target');
  const a=open(), b=open(), c=open();
  a.view.messages[1].content[0].text='bad';
  assert.throws(()=>a.commit(),/PROTECTED/);
  b.view.messages[2].content[1].vcpSig=b.view.messages[0].content[0].vcpSig;
  assert.throws(()=>b.commit(),/PART/);
  c.view.messages.push(c.view.messages[0]);
  assert.throws(()=>c.commit(),/STRUCTURE/);
});
test('scalar forms stay scalar',()=>{
  const lens=openLens('responses',{model:'target',instructions:'a',input:'b'});
  for(const m of lens.view.messages) m.content[0].text+='!';
  assert.deepEqual(lens.commit(),{model:'target',instructions:'a!',input:'b!'});
});