'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {preprocessContext}=require('../modules/context/contextPipeline');
const {openLens}=require('../modules/context/contextLens');
const {streamVcpInfo}=require('../vcpInfoHandler');
const tag=(role,text)=>`<<<[ROLE_DIVIDE_${role}]>>>${text}<<<[END_ROLE_DIVIDE_${role}]>>>`;
const chat=(role,content)=>({role,content});
const gem=(role,text)=>({role,parts:[{text}]});
const resp=(role,text)=>({type:'message',role,content:[{type:'input_text',text}]});

for(const [protocol,field,make,hidden] of [
  ['chat','messages',chat,{role:'tool',content:'opaque',tool_call_id:'t'}],
  ['gemini','contents',gem,{role:'model',parts:[{thought:true,text:'opaque',thoughtSignature:'private'}]}],
  ['responses','input',resp,{type:'reasoning',encrypted_content:'opaque'}]
]) {
  test(`${protocol}: equal projection, distinct wire gaps, and split inherits insertion slot`,async()=>{
    const raw={[field]:[make('user','same'),hidden,make('user','same')]};
    const run=after=>preprocessContext({protocol,raw,model:'initial',
      tavern:({messages},_signal,editor)=>{
        const floor=chat('user','placeholder');
        if(after) editor.insertAfter(messages[0].vcpSig,floor);
        else editor.insertBefore(messages[1].vcpSig,floor);
      },selectModel:()=> 'selected', stages:[({model,messages})=>{
        assert.equal(model,'selected');
        const copy=structuredClone(messages);
        copy[1].content[0].text=`left${tag('ASSISTANT','middle')}right`;
        return copy;
      }],divider:{}});
    const before=(await run(false)).body[field];
    const after=(await run(true)).body[field];
    assert.equal(before.length,6);
    assert.equal(before[1],hidden);
    assert.equal(after[4],hidden);
    assert.equal(before[0],raw[field][0]);
    assert.equal(before.at(-1),raw[field].at(-1));
    assert.deepEqual(before.slice(2,5).map(x=>x.role),['user',protocol==='gemini'?'model':'assistant','user']);
    assert.ok(!JSON.stringify(before).includes('vcpSig'));
    assert.equal(raw[field].length,3);
  });
}

test('real Tavern preset records relative inserts and Divider retains a persisted tool envelope', async()=>{
  const tavern=require('../Plugin/VCPTavern/VCPTavern');
  await tavern.initialize({});
  const envelope=streamVcpInfo(null,'test','Fixture','success',tag('SYSTEM','literal'));
  const raw={model:'target',messages:[chat('system','{{VCPTavern::example::blacklist:前置系统提示,深度注入}}'),chat('user','question'),chat('assistant',`A${tag('USER',envelope)}B`)]};
  const {body}=await preprocessContext({protocol:'chat',raw,
    tavern:({messages},_signal,editor)=>tavern.processMessages(messages,{},editor),divider:{skipCount:1}});
  assert.deepEqual(body.messages.map(m=>m.role),['system','user','user','assistant','user','assistant']);
  assert.match(body.messages[2].content[0].text,/最后一个用户消息/);
  assert.equal(body.messages[4].content[0].text,envelope);
  assert.ok(!JSON.stringify(body).includes('VCPTavern::'));
});

test('registered native append preserves media; unregistered writes abort before later stages',async()=>{
  const media={fileData:{mimeType:'video/mp4',fileUri:'files/A'}};
  const raw={contents:[{role:'user',parts:[media]}]};
  const options={protocol:'gemini',raw,model:'target'};
  const {body}=await preprocessContext({...options,tavern:({messages},_,editor)=>editor.appendText(messages[0].vcpSig,'caption')});
  assert.deepEqual(body.contents[0].parts,[media,{text:'caption'}]);
  assert.equal(body.contents[0].parts[0],media);
  let called=false;
  await assert.rejects(preprocessContext({...options, stages:[({messages})=>{messages.push(messages[0]);},()=>{called=true;}]}),{code:'LENS_STRUCTURE'});
  assert.equal(called,false);
  assert.deepEqual(raw.contents[0].parts,[media]);
});

test('mixed call turn cannot be split or separated from its native tool output',()=>{
  const raw={model:'target',messages:[{role:'assistant',content:'call',tool_calls:[{id:'T'}]}, {role:'tool',tool_call_id:'T',content:'result'},chat('user','next')]};
  const lens=openLens('chat',raw);
  const {vcpSig,content}=lens.view.messages[0];
  assert.throws(()=>lens.editor.insertAfter(vcpSig,chat('user','not between')),{code:'LENS_PROTECTED_GAP'});
  assert.throws(()=>lens.editor.split(vcpSig,[{role:'user',content:[{source:content[0].vcpSig,text:'not a split'}]}]),{code:'LENS_PROTECTED_SPLIT'});
  assert.equal(lens.commit(),raw);
});

test('abort after an asynchronous stage never commits native changes',async()=>{
  const a=new AbortController();
  const raw={model:'target',messages:[chat('user','old')]};
  await assert.rejects(preprocessContext({protocol:'chat',raw,signal:a.signal,stages:[async({messages})=>{
    messages[0].content[0].text='new';
    a.abort();
  }]}),{name:'AbortError'});
  assert.equal(raw.messages[0].content,'old');
});


test('consecutive after inserts follow splice order and receive independent tickets',()=>{
  const raw={model:'target',messages:[chat('user','A'),chat('user','B')]};
  const lens=openLens('chat',raw), anchor=lens.view.messages[0].vcpSig;
  const x=lens.editor.insertAfter(anchor,chat('user','X'));
  const y=lens.editor.insertAfter(anchor,chat('user','Y'));
  assert.notEqual(x.vcpSig,y.vcpSig);
  assert.deepEqual(lens.commit().messages.map(m=>typeof m.content==='string'?m.content:m.content[0].text),['A','Y','X','B']);
});

test('multi-modal tail remains on the base role after a split',async()=>{
  const image={fileData:{mimeType:'image/png',fileUri:'files/I'}};
  const audio={fileData:{mimeType:'audio/wav',fileUri:'files/A'}};
  const raw={contents:[{role:'user',parts:[image,{text:`same${tag('ASSISTANT','same')}`},audio]}]};
  const {body}=await preprocessContext({protocol:'gemini',raw,model:'target',divider:{}});
  assert.deepEqual(body.contents,[{role:'user',parts:[image,{text:'same'}]},{role:'model',parts:[{text:'same'}]},{role:'user',parts:[audio]}]);
  assert.equal(body.contents[0].parts[0],image);
  assert.equal(body.contents[2].parts[0],audio);
});
test('conditional Tavern role settles after routing without touching source messages',async()=>{
  const raw={model:'auto',input:[{role:'user',content:'Q'}]};
  for(const model of ['vendor/GPT-6-X','Gemini-4','other']) {
    const expected=model==='other'?'user':'system';
    const {body}=await preprocessContext({protocol:'responses',raw,
      tavern:({messages},_,editor)=>{
        const added=editor.insertBefore(messages[0].vcpSig,{role:'user',content:'notice'});
        editor.registerRole(added,{modelIncludes:[' ',' gpt-6 ','gemini-4'],role:'system'});
      },selectModel:({messages})=>{assert.equal(messages[0].role,'user');return model;},
      stages:[({messages})=>{assert.equal(messages[0].role,expected);} ]});
    assert.equal(body.input[0].role,expected);
    assert.equal(body.input[1],raw.input[0]);
  }
});
