// Disposable localhost PostgreSQL; no hosted credentials or restaurant data.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {execFileSync, spawn} from 'node:child_process';
import {pathToFileURL} from 'node:url';
const pg = await import(process.env.WPP_TEST_PG_MODULE ? pathToFileURL(process.env.WPP_TEST_PG_MODULE).href : 'pg');
const Client = pg.Client ?? pg.default.Client;
const bin = process.env.WPP_TEST_POSTGRES_BIN;
assert.ok(bin, 'Set WPP_TEST_POSTGRES_BIN to a disposable local PostgreSQL bin directory');
const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wpp-pause-pg-'));
const port = 55434;
const connect = async () => {const c = new Client({host:'127.0.0.1',port,user:'postgres',database:'postgres'}); await c.connect(); return c;};
const id = n => `86000000-0000-4000-8000-${String(n).padStart(12,'0')}`;
const [org,store,contact,conversation,inbound,transition] = [1,2,3,4,5,6].map(id);
let server, db;
let count = 0;
try {
  execFileSync(path.join(bin,'initdb'), ['-D',root,'-U','postgres','-A','trust','--locale=C','--encoding=UTF8'], {stdio:'pipe'});
  server = spawn(path.join(bin,'postgres'), ['-D',root,'-h','127.0.0.1','-p',String(port),'-c','unix_socket_directories='], {stdio:'ignore'});
  for(let i=0;i<100;i++){try{db=await connect();break;}catch{await new Promise(r=>setTimeout(r,30));}}
  assert.ok(db, 'local PostgreSQL must start');
  await db.query(`
    create role anon; create role authenticated; create role service_role bypassrls;
    create table conversations(id uuid primary key,organization_id uuid,store_id uuid,contact_id uuid,status text,assigned_user_id uuid,human_attention_requested_at timestamptz,human_attention_reason_code text);
    create table messages(id uuid primary key,organization_id uuid,store_id uuid,conversation_id uuid,direction text,sender_type text,content_type text,body text,created_at timestamptz,provider_timestamp timestamptz,delivery_status text,metadata jsonb default '{}');
    create table conversation_state_history(id uuid default gen_random_uuid(),conversation_id uuid,from_state text,to_state text,source text,reason text,created_at timestamptz);
    create table contacts(id uuid primary key,organization_id uuid,store_id uuid,customer_id uuid,phone_normalized text);
    create table store_conversation_settings(organization_id uuid,store_id uuid,whatsapp_enabled boolean,default_bot_enabled boolean,conversation_auto_close_enabled boolean,human_auto_close_minutes int);
    create table automation_sessions(conversation_id uuid,state text,expires_at timestamptz,context jsonb);
    create table orders(store_id uuid,organization_id uuid,order_status text,customer_id uuid,customer_phone_snapshot text);
    create function conversation_transition_internal(uuid,text,uuid,text,uuid,text) returns void language plpgsql as $$begin
      update public.conversations set status=$2 where id=$1;
      insert into public.conversation_state_history(conversation_id,from_state,to_state,reason,source,created_at) values($1,'waiting_agent',$2,$4,$6,now());
    end$$;
    grant select,insert,update,delete on all tables in schema public to service_role;
  `);
  const sql = await fs.readFile('supabase/sql/237_whatsapp_stale_business_pause_recovery.sql','utf8');
  await db.query(sql); await db.query(sql);
  const seed = async ({text='Boa noite!',age=120,reason='Resposta enviada pelo WhatsApp Business',source='webhook',from='bot',echoAge=age,echo=true}={}) => {
    await db.query('reset role');
    await db.query('truncate conversations,messages,contacts,conversation_state_history,store_conversation_settings,automation_sessions,orders');
    await db.query("insert into contacts values($1,$2,$3,$4,'5511999999999')",[contact,org,store,id(7)]);
    await db.query("insert into conversations values($1,$2,$3,$4,'waiting_agent',null,null,null)",[conversation,org,store,contact]);
    await db.query('insert into store_conversation_settings values($1,$2,true,true,true,60)',[org,store]);
    await db.query("insert into conversation_state_history values($1,$2,$3,'waiting_agent',$4,$5,now()-make_interval(mins=>$6))",[transition,conversation,from,source,reason,age]);
    if(echo) await db.query("insert into messages(id,organization_id,store_id,conversation_id,direction,sender_type,created_at,delivery_status,metadata) values($1,$2,$3,$4,'outbound','system',(select created_at from conversation_state_history limit 1)+make_interval(mins=>$5),'sent','{\"source\":\"whatsapp_business_app\"}')",[id(8),org,store,conversation,age-echoAge]);
    await db.query("insert into messages(id,organization_id,store_id,conversation_id,direction,sender_type,content_type,body,created_at,provider_timestamp,delivery_status) values($1,$2,$3,$4,'inbound','contact','text',$5,now(),now(),'received')",[inbound,org,store,conversation,text]);
  };
  const recover = async (c=db,message=inbound) => (await c.query('select conversation_recover_unanswered_bot_internal($1,$2) value',[conversation,message])).rows[0].value;
  const check = async (label,expected,opts={},edit=null) => {
    await seed(opts); if(edit) await edit();
    const before=(await db.query('select status from conversations where id=$1',[conversation])).rows[0].status;
    await db.query('set role service_role');
    assert.equal(await recover(),expected,label); count++;
    assert.equal((await db.query('select status from conversations where id=$1',[conversation])).rows[0].status,expected?'bot':before,label+' state');
    if(expected) assert.equal(await recover(),false,label+' duplicate is inert');
  };
  await check('expired Business pause and fresh greeting',true);
  await check('natural accented menu request',true,{text:'Olá! Quero pedir pizza cone pronta. Pode me enviar o cardápio?'});
  await check('legacy conversation created by Business echo',true,{from:null,reason:null});
  await check('recent human activity',false,{echoAge:5});
  await check('pause younger than inactivity threshold',false,{age:30});
  await check('configured longer inactivity threshold',false,{},()=>db.query('update store_conversation_settings set human_auto_close_minutes=180'));
  await check('merchant disabled inactivity closure',false,{},()=>db.query('update store_conversation_settings set conversation_auto_close_enabled=false'));
  await check('assigned human',false,{},()=>db.query("update conversations set status='human',assigned_user_id=$1",[id(9)]));
  await check('explicit human request',false,{},()=>db.query("update conversations set human_attention_requested_at=now(),human_attention_reason_code='explicit_handoff'"));
  await check('manual panel queue',false,{source:'panel',reason:'Colocar na fila'});
  await check('unknown initial queue without echo',false,{from:null,reason:null,echo:false});
  await check('active order by customer',false,{},()=>db.query("insert into orders values($1,$2,'preparing',$3,null)",[store,org,id(7)]));
  await check('active order by normalized phone',false,{},()=>db.query("insert into orders values($1,$2,'preparing',null,'+55 (11) 99999-9999')",[store,org]));
  await check('completed order allows fresh contact',true,{},()=>db.query("insert into orders values($1,$2,'completed',$3,null)",[store,org,id(7)]));
  await check('another store order cannot block this store',true,{},()=>db.query("insert into orders values($1,$2,'preparing',$3,null)",[id(20),org,id(7)]));
  await check('pending send blocks recovery',false,{},()=>db.query("update messages set delivery_status='pending' where direction='outbound'"));
  await check('active order draft blocks recovery',false,{},()=>db.query("insert into automation_sessions values($1,'active',now()+interval '1 hour','{\"channel\":\"whatsapp_order\"}')",[conversation]));
  await check('disabled robot blocks recovery',false,{},()=>db.query('update store_conversation_settings set default_bot_enabled=false'));
  await check('wrong store message rejected',false,{},()=>db.query('update messages set store_id=$1 where id=$2',[id(20),inbound]));
  await check('stale webhook rejected',false,{},()=>db.query("update messages set provider_timestamp=now()-interval '1 hour' where id=$1",[inbound]));
  await check('superseded inbound rejected',false,{},()=>db.query("insert into messages(id,conversation_id,direction,created_at) values($1,$2,'inbound',now()+interval '1 second')",[id(21),conversation]));
  await check('order tracking is not a new session',false,{text:'Onde está meu pedido?'});
  await check('human request with menu is not a new session',false,{text:'Quero atendente para problema com cardápio'});
  await check('technical no-reply recovery preserved',true,{source:'system',reason:'Inbound sem resposta automática; encaminhado para atendimento',echo:false,age:15});
  await check('technical recovery cannot steal a team reply',false,{source:'system',reason:'Inbound sem resposta automática; encaminhado para atendimento',echoAge:5,age:15});
  // Row lock rechecks ownership after a concurrent operator takes over.
  await seed(); await db.query('begin');
  await db.query("update conversations set status='human',assigned_user_id=$1 where id=$2",[id(9),conversation]);
  const other = await connect();
  try {
    await other.query('set role service_role'); const pending = recover(other);
    await db.query('commit'); assert.equal(await pending,false,'concurrent human assignment wins'); count++;
  } finally {await other.end();}
  await seed();
  for(const role of ['anon','authenticated']){
    await db.query(`set role ${role}`);
    await assert.rejects(()=>recover(),/permission denied/); count++;
    await db.query('reset role');
  }
  const security=(await db.query("select prosecdef,proconfig from pg_proc where oid='conversation_recover_unanswered_bot_internal(uuid,uuid)'::regprocedure")).rows[0];
  assert.equal(security.prosecdef,false); assert.ok(security.proconfig.includes('search_path=""')); count++;
  console.log(`PASS: ${count} PostgreSQL pause-recovery cases, including concurrency, idempotency, tenant isolation and grants.`);
} finally {
  if(db) await db.end();
  if(server){server.kill('SIGTERM'); await new Promise(r=>server.once('exit',r));}
  await fs.rm(root,{recursive:true,force:true});
}
