// One-off read-only probe. Credentials remain inside the deployed container.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {customerAttentionSnapshot} from './pr1373-policy.mjs';
const base=process.env.NEXT_PUBLIC_SUPABASE_URL;
const key=process.env.SUPABASE_SERVICE_ROLE_KEY;
assert.ok(base&&key,'Missing runtime configuration');
const headers={apikey:key,Authorization:`Bearer ${key}`,'Content-Type':'application/json'};
const read=async(route,options={})=>{
  const response=await fetch(new URL(route,base),{...options,headers:{...headers,...options.headers},signal:AbortSignal.timeout(15000)});
  assert.ok(response.ok,`Read-only API probe failed: HTTP ${response.status}`);
  return response;
};
const stores=await(await read('/rest/v1/stores?slug=eq.jack-cones&select=id,organization_id&limit=2')).json();
assert.equal(stores.length,1,'Expected one store');
const store=stores[0];
const candidates=await(await read('/rest/v1/rpc/conversation_customer_attention_candidates_internal',{method:'POST',body:JSON.stringify({p_organization_id:store.organization_id,p_store_id:store.id})})).json();
assert.ok(Array.isArray(candidates),'Invalid RPC result');
const snapshot=customerAttentionSnapshot(candidates);
const query=new URLSearchParams({select:'id',organization_id:`eq.${store.organization_id}`,store_id:`eq.${store.id}`,status:'eq.waiting_agent'});
const queue=await read(`/rest/v1/conversations?${query}`,{method:'HEAD',headers:{Prefer:'count=exact'}});
const paused=Number(queue.headers.get('content-range')?.split('/').at(-1));
assert.ok(Number.isInteger(paused)&&paused>=snapshot.count,'Invalid queue count');
const contains=async(directory,needle)=>{
  const entries=await fs.readdir(directory,{withFileTypes:true,recursive:true});
  for(const entry of entries){if(entry.isFile()&&entry.name.endsWith('.js')){
    const file=path.join(entry.parentPath??entry.path,entry.name);
    if((await fs.readFile(file,'utf8')).includes(needle))return true;
  }}return false;
};
const bannerCopyPublished=await contains('/app/.next/static/chunks','atendimento pendentes');
const serverRpcPublished=await contains('/app/.next/server','conversation_customer_attention_candidates_internal');
assert.ok(bannerCopyPublished&&serverRpcPublished,'Expected deployed banner and server projection');
const health=await fetch('http://127.0.0.1:3000/api/health',{signal:AbortSignal.timeout(10000)});
assert.equal(health.status,200,'Application health failed');
console.log(JSON.stringify({rpcStatus:200,pendingCustomerRequests:snapshot.count,pausedConversations:paused,hasValidTarget:Boolean(snapshot.firstConversationId),bannerCopyPublished,serverRpcPublished,healthStatus:health.status,readOnly:true}));
