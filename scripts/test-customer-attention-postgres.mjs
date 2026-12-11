// Read-only projection exercised against disposable localhost PostgreSQL only.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync,spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const pg=await import(process.env.WPP_TEST_PG_MODULE ? pathToFileURL(process.env.WPP_TEST_PG_MODULE).href : 'pg');
const Client=pg.Client??pg.default.Client;
const bin=process.env.WPP_TEST_POSTGRES_BIN;
assert.ok(bin,'Set WPP_TEST_POSTGRES_BIN to a disposable local PostgreSQL bin directory');
const root=await fs.mkdtemp(path.join(os.tmpdir(),'customer-attention-pg-'));
const port=55435;
const connect=async()=>{const c=new Client({host:'127.0.0.1',port,user:'postgres',database:'postgres'});await c.connect();return c;};
const id=n=>`87000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [org,store]=[1,2].map(id);
let server,db;
try{
  execFileSync(path.join(bin,'initdb'),['-D',root,'-U','postgres','-A','trust','--locale=C','--encoding=UTF8'],{stdio:'pipe'});
  server=spawn(path.join(bin,'postgres'),['-D',root,'-h','127.0.0.1','-p',String(port),'-c','unix_socket_directories='],{stdio:'ignore'});
  for(let i=0;i<100;i++){try{db=await connect();break;}catch{await new Promise(r=>setTimeout(r,30));}}
  assert.ok(db,'local PostgreSQL must start');
  await db.query(`create role anon;create role authenticated;create role service_role bypassrls;
    create table conversations(id uuid primary key,organization_id uuid,store_id uuid,status text default 'waiting_agent',assigned_user_id uuid,human_attention_requested_at timestamptz,human_attention_reason_code text);
    create table messages(id uuid default gen_random_uuid(),organization_id uuid,store_id uuid,conversation_id uuid,direction text,sender_type text,content_type text default 'text',body text,created_at timestamptz,delivery_status text,metadata jsonb default '{}');
    grant select on all tables in schema public to service_role;`);
  const sql=await fs.readFile('supabase/sql/239_customer_attention_unanswered_requests.sql','utf8');
  await db.query(sql);await db.query(sql);
  const seed=async(n,{reason='explicit_handoff',requested=true,status='waiting_agent',o=org,s=store,reply=null,replyStatus='sent',body='3',old=false}={})=>{
    await db.query("insert into conversations values($1,$2,$3,$4,null,case when $5 then now()-interval '1 hour'-case when $6 then interval '30 days' else interval '0 days' end else null end,$7)",[id(n),o,s,status,requested,old,reason]);
    await db.query("insert into messages(organization_id,store_id,conversation_id,direction,sender_type,body,created_at,delivery_status) select $1,$2,id,'inbound','contact',$4,coalesce(human_attention_requested_at,now())-interval '1 second','received' from conversations where id=$3",[o,s,id(n),body]);
    if(reply)await db.query("insert into messages(organization_id,store_id,conversation_id,direction,sender_type,body,created_at,delivery_status,metadata) values($1,$2,$3,'outbound',$4,'reply',now(),$5,$6)",[o,s,id(n),reply==='business'?'system':reply,replyStatus,JSON.stringify(reply==='business'?{source:'whatsapp_business_app'}:{})]);
  };
  await seed(10); // unanswered request
  await seed(11,{requested:false,reason:null}); // technical/manual queue
  await seed(12,{reply:'business'}); // answered from phone
  await seed(13,{reply:'agent'}); // answered from panel
  await seed(14,{reply:'bot'}); // bot does not fulfill a person request
  await seed(15,{reply:'system'}); // notification does not fulfill it
  await seed(16,{reply:'agent',replyStatus:'failed'}); // failed reply still needs action
  await seed(17,{reply:'business',replyStatus:'pending'}); // not yet sent
  await seed(18,{status:'human'});await seed(19,{status:'closed'});
  await seed(20,{s:id(3)});await seed(21,{o:id(4)});
  await seed(22,{reason:'benefit_handoff'}); // no explicit person request
  await seed(23,{old:true}); // genuinely unanswered old requests are not silently discarded
  await seed(24,{requested:false,reason:null,body:'Quero falar com uma pessoa'});
  // A later ordinary inbound must not resurrect an already answered human request.
  await db.query("insert into messages(organization_id,store_id,conversation_id,direction,sender_type,body,created_at,delivery_status) values($1,$2,$3,'inbound','contact','obrigado',now()+interval '1 second','received')",[org,store,id(12)]);
  // A NEW explicit request after the previous answer must be visible again.
  await seed(25,{reply:'business'});
  await db.query("insert into messages(organization_id,store_id,conversation_id,direction,sender_type,body,created_at,delivery_status) values($1,$2,$3,'inbound','contact','Quero falar com um atendente',now()+interval '2 seconds','received')",[org,store,id(25)]);
  await db.query('set role service_role');
  const snapshot=async(o=org,s=store)=>(await db.query('select public.conversation_customer_attention_candidates_internal($1,$2) result',[o,s])).rows[0].result;
  const result=await snapshot();
  assert.deepEqual(result.map(x=>x.id),[23,10,14,15,16,17,24,25].map(id));
  assert.deepEqual(await snapshot(org,id(99)),[]);
  assert.deepEqual((await snapshot(org,id(3))).map(x=>x.id),[id(20)]);
  for(const role of ['anon','authenticated']){
    await db.query(`reset role;set role ${role}`);
    await assert.rejects(()=>snapshot(),/permission denied/);
  }
  await db.query('reset role');
  const security=(await db.query("select prosecdef,provolatile from pg_proc where oid='public.conversation_customer_attention_candidates_internal(uuid,uuid)'::regprocedure")).rows[0];
  assert.equal(security.prosecdef,false);assert.equal(security.provolatile,'s');
  assert.equal((await db.query('select count(*)::int n from conversations')).rows[0].n,16,'projection does not mutate conversation history');
  console.log('PASS: 16 conversation scenarios, new requests after a reply, missing legacy flags, failed/pending sends, history, tenant isolation, grants and read-only projection.');
}finally{
  if(db)await db.end();if(server){server.kill('SIGTERM');await new Promise(r=>server.once('exit',r));}
  await fs.rm(root,{recursive:true,force:true});
}
