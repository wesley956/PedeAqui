// Real React configurator in an isolated browser; only the sale transport is stubbed.
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,symlink,rm,mkdir,copyFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'vite';
import {chromium} from 'playwright';
const repo=process.cwd(),directory=await mkdtemp(path.join(tmpdir(),'pdv-repeat-browser-'));
const evidence=path.join(repo,'artifacts/pdv-1370');await mkdir(evidence,{recursive:true});
let server,browser;
const results=[];
try{
 await symlink(path.join(repo,'node_modules'),path.join(directory,'node_modules'),'dir');
 await copyFile('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',path.join(directory,'qa-font.ttf'));
 await writeFile(path.join(directory,'index.html'),'<style>@font-face{font-family:Inter;src:url(/qa-font.ttf);font-weight:100 900}</style><div id="root"></div><script type="module" src="/main.jsx"></script>');
 await writeFile(path.join(directory,'main.jsx'),`import React from 'react';import {createRoot} from 'react-dom/client';import {PosShell} from '@/features/pdv/pos-shell';import '@/app/globals.css';window.sales=[];const event=new URLSearchParams(location.search).has('event')?{id:'86000000-0000-4000-8000-000000000099',name:'Feira QA',startsAt:new Date().toISOString(),endsAt:new Date(Date.now()+3600000).toISOString(),available:{'86000000-0000-4000-8000-000000000004':20}}:undefined;createRoot(document.getElementById('root')).render(<div style={{height:'100dvh'}}><PosShell categories={[]} products={[{id:'86000000-0000-4000-8000-000000000004',categoryId:null,name:'Combo QA',description:null,sku:null,barcode:null,priceCents:2000,modifierGroups:[{id:'flavors',name:'Sabores',selectionMode:'quantity_per_option',minSelection:2,maxSelection:2,required:true,sortOrder:0,modifiers:[{id:'86000000-0000-4000-8000-000000000042',name:'Frango',priceCents:150},{id:'86000000-0000-4000-8000-000000000043',name:'Calabresa',priceCents:0}]},{id:'distinct',name:'Extras',selectionMode:'distinct_choices',minSelection:0,maxSelection:2,required:false,sortOrder:1,modifiers:[{id:'86000000-0000-4000-8000-000000000044',name:'Queijo',priceCents:50}]}]}]} customerSearchEnabled={false} paymentMethods={[{method:'pix',label:'Pix'}]} coupons={[]} growthSettings={{cashbackEnabled:false,loyaltyEnabled:false,loyaltyRedeemCentsPerPoint:1}} sessionNonce="qa-repeat" event={event}/></div>);`);
 const mocks={
 '/src/features/pdv/actions.ts':`export async function searchPdvCustomersAction(){return {customers:[],error:null}};export async function createPdvSaleAction(input,key){window.sales.push({input,key});return {ok:true,sale:{orderId:'86000000-0000-4000-8000-000000000098',displayNumber:42,totalCents:input.payments.reduce((n,p)=>n+p.amountCents,0),changeDueCents:0,created:true}}}`,
 'next/link':`import React from 'react';export default function Link({children,...props}){return React.createElement('a',props,children)}`,
 'next/image':`import React from 'react';export default function Image({unoptimized,...props}){return React.createElement('img',props)}`,
 };
 server=await createServer({configFile:false,root:directory,esbuild:{jsx:'automatic'},resolve:{alias:{'@':path.join(repo,'src'),react:path.join(repo,'node_modules/react'),'react-dom':path.join(repo,'node_modules/react-dom')}},server:{host:'127.0.0.1',port:4178,strictPort:true,fs:{allow:[repo,directory]}},plugins:[{name:'isolated-repeat',enforce:'pre',resolveId(id){for(const key of Object.keys(mocks))if(id===key||id.endsWith(key)||id.endsWith(key.replace(/\.ts$/,'')))return '\0fixture'+key;},load(id){if(id.startsWith('\0fixture'))return mocks[id.slice(8)]}}]});
 await server.listen();browser=await chromium.launch({headless:true});
 for(const width of [390,1366])for(const event of [false,true])for(const mixed of [false,true]){
  const page=await browser.newPage({viewport:{width,height:900}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.route('**/*',route=>new URL(route.request().url()).origin==='http://127.0.0.1:4178'?route.continue():route.abort());
  await page.goto('http://127.0.0.1:4178/'+(event?'?event=1':''));await page.evaluate(()=>document.fonts.ready);
  await page.getByRole('button',{name:/Combo QA/}).first().click();
  const dialog=page.getByRole('dialog');
  await dialog.getByRole('button',{name:'Adicionar Frango',exact:true}).click();
  await dialog.getByRole('button',{name:mixed?'Adicionar Calabresa':'Adicionar Frango',exact:true}).click();
  assert.equal(await dialog.getByRole('button',{name:'Adicionar Frango',exact:true}).isDisabled(),true);
  await dialog.getByRole('button',{name:'Remover Frango',exact:true}).click();
  await dialog.getByRole('button',{name:'Adicionar Frango',exact:true}).click();
  await dialog.getByRole('checkbox',{name:'Queijo'}).check();
  await dialog.getByRole('checkbox',{name:'Queijo'}).uncheck();
  assert.equal(await dialog.getByRole('button',{name:'Adicionar Queijo',exact:true}).count(),0);
  await dialog.getByRole('button',{name:'+',exact:true}).click();
  const total=mixed?4300:4600;
  await page.screenshot({path:path.join(evidence,`config-${width}-${event?'event':'pos'}-${mixed?'mixed':'repeat'}.png`),fullPage:true});
  await dialog.getByRole('button',{name:/Adicionar ·/}).click();
  if(width<820)await page.getByRole('button',{name:/Venda ·/}).click();
  if(!mixed)await page.getByText('2x Frango',{exact:false}).first().waitFor();
  await page.locator('form').first().evaluate(form=>{form.requestSubmit();form.requestSubmit()});
  await page.getByText('finalizada em',{exact:false}).waitFor();
  const sales=await page.evaluate(()=>window.sales);assert.equal(sales.length,1);
  assert.equal(sales[0].input.items[0].quantity,2);
  assert.equal(sales[0].input.items[0].modifierIds.length,2);
  assert.equal(new Set(sales[0].input.items[0].modifierIds).size,mixed?2:1);
  assert.equal(sales[0].input.payments[0].amountCents,total);
  assert.equal(Boolean(sales[0].input.eventId),event);
  assert.deepEqual(errors,[]);
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth>innerWidth+1),false);
  results.push({width,event,mixed,total,quantity:2,duplicateSubmissionBlocked:true,distinctCheckboxPreserved:true,errors});await page.close();
 }
 await writeFile(path.join(evidence,'browser-results.json'),JSON.stringify(results,null,2));console.log(JSON.stringify(results,null,2));
}finally{await browser?.close();await server?.close();await rm(directory,{recursive:true,force:true});}
