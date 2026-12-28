'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { createEngine,scopeId } = require('./engine');
const { digest } = require('./prefix');
const file=path.join(__dirname,'../../config/spa-local/settings.json');
let engine, config;
function settings(value) {
  if (typeof value?.auto!=='boolean' || !Number.isInteger(value.target) || value.target<30 || value.target>90) return null;
  return {auto:value.auto,target:value.target};
}
async function send(body,route,signal) {
  const {default:fetch}=await import('node-fetch');
  const {apiUrl,apiKey}=require('../../modules/trustRuntime').upstream();
  const url=`${apiUrl}/v1/chat/completions`;
  if (!apiUrl || !apiKey || digest([url,JSON.parse(body).model])!==route) throw Error('route changed');
  return fetch(url,{method:'POST',redirect:'error',signal,body,headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json',Accept:'text/event-stream'}});
}
function shutdown(){engine?.shutdown();engine=null;}
function initialize(){
  shutdown();
  config={auto:false,target:60};
  try {config=settings(JSON.parse(fs.readFileSync(file,'utf8'))) || config;} catch { /* manual only */ }
  const store=require('./preferences').openPreferences(path.join(path.dirname(file),'preferences.json'));
  engine=createEngine({settings:()=>config,send,store});
}
function registerApiRoutes(router){
  router.post('/topic',async(req,res)=>{
    res.set('Cache-Control','no-store');
    const current=engine;
    if (!current) return res.sendStatus(503);
    const id=scopeId(req.ip?.replace(/^::ffff:/,''),req.body);
    if (!id) return res.sendStatus(400);
    const {action,paused,ticket}=req.body;
    if (['mode','target','pause'].includes(action) && req.body.preferenceScope!=='agent') return res.sendStatus(409);
    if (action==='mode') {
      if (!current.setMode(id,req.body.mode)) return res.sendStatus(409);
    } else if (action==='target') {
      if (!current.setTarget(id,req.body.target)) return res.sendStatus(409);
    } else if (action==='pause') {
      if (typeof paused!=='boolean' || !current.pause(id,paused)) return res.sendStatus(409);
    } else if (action==='run') {
      if (!ticket || !(await current.manual(id,ticket))) return res.sendStatus(409);
    } else if (action!=='status') return res.sendStatus(400);
    if (engine!==current) return res.sendStatus(503);
    res.json(current.status(id));
  });
}
function registerRoutes(app,admin,pluginConfig,root){
  // PluginManager dispatches by function.length >= 4.
  void pluginConfig; void root;
  admin.get('/cache-prefill',(_req,res)=>engine ? res.json({...config,totals:engine.totals}) : res.sendStatus(503));
  admin.post('/cache-prefill',(req,res)=>{
    if (!engine) return res.sendStatus(503);
    const next=settings(req.body);
    if (!next) return res.sendStatus(400);
    try {
      fs.mkdirSync(path.dirname(file),{recursive:true});
      fs.writeFileSync(file+'.tmp',JSON.stringify(next),{mode:0o600});
      fs.renameSync(file+'.tmp',file);
      config=next;
      res.json({...config,totals:engine.totals});
    } catch {res.sendStatus(500);}
  });
}
module.exports={initialize,shutdown,registerApiRoutes,registerRoutes,beforeInitial:args=>engine?.before(args)};
