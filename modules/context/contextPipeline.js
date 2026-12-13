'use strict';
const {openLens} = require('./contextLens');
const {processProjected} = require('../roleDivider');

// First request envelope only. No route fallback, upstream I/O, or ToolLoop re-entry.
async function preprocessContext({protocol,raw,model,signal,tavern,selectModel,stages=[],divider}) {
  const lens=openLens(protocol,raw,model);
  const {view,editor}=lens;
  const checkpoint = () => signal?.throwIfAborted();
  async function run(stage, structuralEditor) {
    checkpoint();
    const output = await stage({model:view.model,messages:view.messages},signal,structuralEditor);
    checkpoint();
    lens.adopt(output === undefined ? view.messages : output);
  }
  checkpoint();
  const roles=require('./tavernRoles').createTavernRoles();
  if (tavern) await run(tavern,{...editor,registerRole:roles.register});
  if (selectModel) {
    const selected=await selectModel({model:view.model,messages:structuredClone(view.messages)},signal);
    checkpoint();
    if (typeof selected !== 'string' || !selected) throw new TypeError('Missing selected model');
    view.model=selected;
  }
  roles.resolve(view.messages,view.model,editor);
  for (const stage of stages) await run(stage);
  if (divider) processProjected(view,editor,divider);
  checkpoint();
  // Route metadata is deliberately separate: Gemini carries model in the path.
  return {body:lens.commit(),model:view.model};
}
module.exports = {preprocessContext};
