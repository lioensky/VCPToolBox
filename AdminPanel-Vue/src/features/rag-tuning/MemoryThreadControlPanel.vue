<template>
  <details class="card thread" @toggle="toggle" @keydown.enter.stop>
    <summary>V脉络 · 深度调查 <small>{{ dirty ? '有未保存修改' : '独立配置 · 热更新' }}</small></summary>
    <p>单独保存到 memory_thread.json。新调查使用新策略，续取沿用旧策略。共享并发和新会话准入即时调整。</p>
    <div class="row">
      <UiButton type="button" variant="secondary" :disabled="busy" @click="refresh">重新读取</UiButton>
      <small v-if="state">生效版本 {{ state.version.slice(0, 10) }}</small>
      <span role="status">{{ message }}</span>
    </div>
    <template v-if="state">
      <p v-if="state.error || conflict" class="warn">{{ state.error || '服务器配置已更新，请重新读取后再修改' }} · 当前草稿未覆盖</p>
      <nav class="row">
        <button v-for="tab of groups" :key="tab" type="button" :aria-pressed="tab===active" @click="active=tab">{{ tab }}</button>
      </nav>
      <p>{{ hints[active] }}</p>
      <fieldset :disabled="busy">
        <label v-for="f in visible" :key="f.key">
          <span>{{ f.label }} <small>{{ f.key }}</small></span>
          <input type="number" form="thread-independent" :value="draft[f.key] ?? ''" :min="f.min" :max="f.max" step="any" :placeholder="f.value===null?'未启用':''" @keydown.enter.prevent @input="change(f.key,$event)">
          <input v-if="f.min>=0 && f.max<=1" type="range" :value="draft[f.key]" :min="f.min" :max="f.max" :step="f.step" :aria-label="f.label" @input="change(f.key,$event)">
          <small v-else>{{ f.min }} ～ {{ f.max }}</small>
        </label>
        <label v-if="active==='实验策略'">调查模式<select v-model="draft.experiment" @change="message=''"><option v-for="mode in state.experiments" :key="mode">{{ mode }}</option></select></label>
      </fieldset>
      <template v-if="active==='召回门控'">
        <p>本版本已观测的候选边 · 每 5 秒刷新。每格 0.05，首尾为 &lt;0 和 ≥1。按草稿阈值给桶下界着色，非实际评审量。</p>
        <div v-for="(bins,mode) in state.bins" :key="mode" class="hist">
          <small>{{ mode }} · {{ bins.reduce((a,b)=>a+b,0) }}</small>
          <div><i v-for="(n,i) in bins" :key="i" :title="`${i===0?'小于 0':`≥ ${((i-1)/20).toFixed(2)}`}：${n}`" :style="{height: n ? `${Math.max(5,100*n/Math.max(...bins))}%` : '1px',background:color(String(mode),i)}" /></div>
        </div>
      </template>
      <p v-if="invalid" class="warn">{{ invalid }}</p>
      <div class="row actions">
        <UiButton type="button" variant="secondary" :disabled="busy" @click="reset">恢复出厂值</UiButton>
        <UiButton type="button" variant="secondary" :disabled="busy || !dirty" @click="draft={...state.values}">撤销修改</UiButton>
        <UiButton type="button" :disabled="busy || !dirty || !!invalid || conflict || !!state.error" @click="request(true)">保存 V脉络参数</UiButton>
      </div>
    </template>
  </details>
</template>
<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from 'vue';
import {onBeforeRouteLeave} from 'vue-router';
import UiButton from '@/components/ui/UiButton.vue';
import {ragApi,type ThreadSettings} from '@/api/rag';
const state=ref<ThreadSettings>();
const draft=ref<ThreadSettings['values']>({});
const active=ref('召回门控'), busy=ref(false), message=ref(''), conflict=ref(false);
const hints:Record<string,string>={
  召回门控:'低于弱阈值淘汰；灰区与强候选再做局部证据筛选。ANN 未校准时请成对留空，不套用 River 分数。',
  局部证据:'提高 MAD 倍数或覆盖率，会收紧语义离群或词频证据判定。',
  语义裁决:'降低纳入概率可保留更多证据，降低扩展概率会增加后续探索。',
  几何去重:'余弦阈值越高，越不容易合并。Direct 由 Rust 批量比较。',
  探索预算:'灰区席位受剩余额度限制。续取不重置评审预算。调用方可覆盖原文预算。',
  执行与续取:'共享并发覆盖两入口；软预算、会话上限、TTL 和内存用于 Direct 调查。',
  实验策略:'仅 Direct：off 稳定 / observe 观测 / gain 增益排序 / window 滑动窗口 / all 两者。'
};
const groups=computed(()=>[...new Set(state.value?.fields.map(f=>f.group))]);
const visible=computed(()=>state.value?.fields.filter(f=>f.group===active.value));
const dirty=computed(()=>!!state.value && Object.keys(state.value.values).some(k=>draft.value[k]!==state.value?.values[k]));
const invalid=computed(()=>{
  const v=draft.value;
  for(const f of state.value?.fields??[]){
    const n=v[f.key];if(n===null&&f.value===null)continue;
    if(typeof n!=='number'||!Number.isFinite(n)||n<f.min||n>f.max||(f.step===1&&!Number.isInteger(n)))return `${f.label}：请输入 ${f.min} ～ ${f.max} ${f.step===1?'的整数':''}`;
  }
  for(const m of Object.keys(state.value?.bins??{})){
    const a=v[m+'.weak'],b=v[m+'.strong'];if(a===null&&b===null)continue;
    if(a===null||b===null||a>=b)return m+' 需要弱阈值 < 强阈值';
  }
  if(Number(v.waveBudget)>Number(v.reviewBudget))return '单轮评审超过全局预算';
  if(Number(v.probeK)>Number(v.maxCandidates))return '单路召回超过候选上限';
  if(Number(v.jobMiB)>Number(v.totalMiB))return '单场内存超过全局上限';
  return '';
});
function color(m:string,i:number){const v=draft.value,a=v[m+'.weak'],b=v[m+'.strong'];return !i||a==null||b==null?'#8394a7':(i-1)/20<Number(a)?'#c97478':(i-1)/20<Number(b)?'#d3a44f':'#44ad8e';}
function change(key:string,event:Event){const el=event.target as HTMLInputElement;draft.value[key]=el.value===''?null:el.valueAsNumber;message.value='';}
function reset(){for(const f of state.value?.fields??[])draft.value[f.key]=f.value;draft.value.experiment='off';}
let timer:number|undefined,seq=0;
async function request(save=false,poll=false){
  if(busy.value)return;
  const id=++seq;
  if(!poll)busy.value=true;
  try{
    const data=await ragApi.threadSettings(save&&state.value?{version:state.value.version,values:{...draft.value}}:undefined);
    if(id!==seq)return;
    if(poll&&state.value){
      conflict.value=data.version!==state.value.version;
      state.value.error=data.error;
      if(!conflict.value)state.value.bins=data.bins;
      return;
    }
    state.value=data;draft.value={...data.values};conflict.value=false;message.value=save?'已保存，新调查生效':'';
  }catch(e){if(id===seq)message.value=e instanceof Error?e.message:'读取或保存失败';}
  finally{if(!poll)busy.value=false;}
}
function refresh(){if(!dirty.value||window.confirm('重新读取将放弃当前修改，继续？'))void request();}
function toggle(e:Event){window.clearInterval(timer);if(!(e.target as HTMLDetailsElement).open)return;
  void request(false,!!state.value);timer=window.setInterval(()=>{if(active.value==='召回门控'&&state.value&&!document.hidden)void request(false,true);},5000);
}
onBeforeUnmount(()=>window.clearInterval(timer));
onBeforeRouteLeave(()=>!dirty.value||window.confirm('V脉络参数未保存，放弃修改？'));
</script>
<style scoped>
.thread{padding:1rem;min-width:0}.thread summary{cursor:pointer;font-weight:650}.thread small,.thread p{opacity:.78}.thread p{line-height:1.6}.row{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}.thread nav{margin-top:1rem}.thread button,.thread input,.thread select{background:transparent;color:inherit;border:1px solid var(--border-color,#8885);border-radius:6px;padding:.4rem}.thread nav button{cursor:pointer}.thread button[aria-pressed=true]{background:#48ba9822;border-color:#48ba98}.thread fieldset{border:0;margin:0;padding:0;display:grid;gap:.75rem;grid-template-columns:repeat(auto-fit,minmax(min(100%,240px),1fr))}.thread label{display:grid;grid-template-columns:1fr 6rem;gap:.4rem;align-items:center}.thread label small{display:block;overflow-wrap:anywhere}.thread input[type=range]{grid-column:1/-1;accent-color:#48ba98}.thread .warn{color:#ce7143}.actions{margin-top:1rem;justify-content:flex-end}.hist{display:grid;grid-template-columns:10rem 1fr;align-items:center;margin:.5rem 0}.hist div{height:38px;display:flex;align-items:flex-end;gap:2px}.hist i{flex:1;border-radius:2px}
</style>
