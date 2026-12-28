'use strict';
const fs=require('node:fs');
const path=require('node:path');
function openPreferences(file){
  const entries=new Map();
  try {
    const data=JSON.parse(fs.readFileSync(file,'utf8'));
    if(data.version!==1 || !data.agents || typeof data.agents!=='object' || Array.isArray(data.agents)) throw Error('schema');
    for(const [key,value] of Object.entries(data.agents)){
      const {mode='inherit',target=null}=value;
      if(!/^[a-f0-9]{64}$/.test(key) || typeof value!=='object' || Array.isArray(value) ||
        !['inherit','manual','auto'].includes(mode) || (target!==null && (!Number.isInteger(target)||target<30||target>90))) throw Error('invalid preference');
      entries.set(key,{mode,target});
    }
  } catch(error){
    if(error.code!=='ENOENT'){
      console.error('[StablePrefixAnchor] Cannot load preferences; automatic requests and preference writes disabled until reload.');
      return {entries:new Map(),unavailable:true};
    }
  }
  return {entries,save(next){
    fs.mkdirSync(path.dirname(file),{recursive:true});
    const tmp=file+'.tmp';
    try {
      fs.writeFileSync(tmp,JSON.stringify({version:1,agents:Object.fromEntries(next)}),{mode:0o600,flush:true});
      fs.renameSync(tmp,file);
    } catch(error){ try {fs.unlinkSync(tmp);} catch { /* preserve original error */ } throw error; }
  }};
}
module.exports={openPreferences};
