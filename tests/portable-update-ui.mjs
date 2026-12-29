import {readRecordZip} from './fixtures/read-record-zip.mjs';
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:net';
import {cp,lstat,mkdir,mkdtemp,readFile,realpath,writeFile,readdir,rm,stat} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import {generateKeyPairSync,createHash,sign} from 'node:crypto';
import {chromium} from 'playwright';
import {build} from 'vite';

const project=resolve(import.meta.dirname,'..');
const go=process.env.GO_BINARY||'go';
const version=JSON.parse(await readFile(join(project,'package.json'),'utf8')).version;
const parts=version.split('.').map(Number),nextVersion=[parts[0],parts[1],parts[2]+1].join('.'),badVersion=[parts[0],parts[1],parts[2]+2].join('.');
const source=resolve(process.env.PORTABLE_SOURCE||join(project,'artifacts/releases',`v${version}`,`InntorqueBench-${process.platform}-x64-${version}-portable.zip`));
const output=join(project,'.runtime/portable-validation');await mkdir(output,{recursive:true});
const fixture=await mkdtemp(join(output,'run-')),root=join(fixture,'app');
await build({configFile:false,root:project,publicDir:false,build:{outDir:join(fixture,'serial'),minify:true,
  lib:{entry:join(project,'tests/fixtures/browser-serial.js'),name:'BrowserSerialFixture',formats:['iife'],fileName:()=>'fixture.js'}}});
const serialFixture=await readFile(join(fixture,'serial/fixture.js'),'utf8');
const launcher=process.platform==='win32'?'测功机.exe':'测功机';
const {privateKey,publicKey}=generateKeyPairSync('ed25519');
let child,browser,exit,inspectorPort,debugPort,passed=false;
const wait=ms=>new Promise(done=>setTimeout(done,ms));
function waitForExit(message){
 let timer;
 return Promise.race([exit,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error(message)),15000);})])
   .finally(()=>clearTimeout(timer));
}
async function until(check,message,timeout=30000){const end=Date.now()+timeout;while(Date.now()<end){if(await check())return;await wait(100);}throw new Error(message);}
async function freePort(){
 const server=createServer();await new Promise(done=>server.listen(0,'127.0.0.1',done));const port=server.address().port;await new Promise(done=>server.close(done));return port;
}
async function open(){
 debugPort=await freePort();inspectorPort=await freePort();
 child=spawn(join(root,launcher),[`--remote-debugging-port=${debugPort}`,`--inspect=${inspectorPort}`,...(process.platform==='linux'?['--ozone-platform=x11']:[])],{env:{...process.env,INNTORQUE_TEST_PROFILE:join(root,'config')},stdio:['ignore','pipe','pipe']});
 exit=new Promise(done=>child.once('exit',(code,signal)=>done({code,signal})));let diagnostic='';child.stderr.on('data',d=>diagnostic+=d);
 await until(async()=>{
   if(child.exitCode!==null){
     const log=await readFile(join(root,'logs/application.log'),'utf8').catch(()=>'');
     const fatal=log.split('\n').filter(line=>line.includes('FATAL:')).at(-1);
     throw new Error(`launcher exited ${child.exitCode}: ${diagnostic}\n${fatal||''}`);
   }
   try{const r=await fetch(`http://127.0.0.1:${debugPort}/json/version`);return r.ok;}catch{return false;}
 },'portable app did not open');
 browser=await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
 const context=browser.contexts()[0];await until(()=>context.pages().some(p=>p.url().includes('bench.inntorque.local')),'missing desktop page');
 const page=context.pages().find(p=>p.url().includes('bench.inntorque.local'));
 await page.getByText('应用已就绪 · 本机设备直连',{exact:true}).waitFor({state:'attached'});
 await page.getByRole('button',{name:'打开数据目录',exact:true}).waitFor();
 await until(async()=>!(JSON.parse(await readFile(join(root,'active.json'),'utf8'))).pending,'new version did not commit');
 return page;
}
async function evaluateMain(expression){
 const targets=await(await fetch(`http://127.0.0.1:${inspectorPort}/json/list`)).json();
 const socket=new WebSocket(targets[0].webSocketDebuggerUrl);
 await new Promise((done,fail)=>{socket.onopen=done;socket.onerror=fail;});
 const response=new Promise((done,fail)=>{socket.onmessage=e=>{const message=JSON.parse(e.data);if(message.id===1){if(message.error||message.result?.exceptionDetails)fail(new Error(JSON.stringify(message)));else done();}};socket.onerror=fail;});
 socket.send(JSON.stringify({id:1,method:'Runtime.evaluate',params:{expression}}));
 await response;socket.close();
}
const electron="process.getBuiltinModule('module').createRequire(process.cwd()+'/main.cjs')('electron')";
async function close(page){
 // Recording now starts with a motor run. Only connect to the injected virtual board.
 await page.addInitScript({content:serialFixture+'\nwindow.__serialFixture.granted=true;'});
 await page.reload();
 await page.getByText('应用已就绪 · 本机设备直连',{exact:true}).waitFor({state:'attached'});
 await page.evaluate(async()=>{
   const {board}=window.__serialFixture;
   const health=await(await fetch('/api/v1/health')).json();
   const result=await fetch('/api/v1/motor-current/connect',{method:'POST',headers:{'Content-Type':'application/json',
     'X-Motorbench-Token':health.token,'X-Workbench-Client':'portable-test-client-0001','X-Control-Epoch':String(health.safety.epoch)},body:'{}'});
   if(!result.ok)throw Error(await result.text());
   board.state=11;
 });
 const recorded=running=>page.evaluate(async expected=>{
   const state=await (await fetch('/api/desktop/parameters')).json();
   return state.running===expected && !state.saving && !state.error && state.rows>0;
 },running);
 await until(()=>recorded(true),'virtual run did not start recording');
 const current=await page.evaluate(async()=>(await fetch('/api/desktop/autosave')).json());
 await page.evaluate(()=>{window.__serialFixture.board.state=8;});
 await until(()=>recorded(false),'virtual run did not finish recording');
 await evaluateMain(electron+'.BrowserWindow.getAllWindows()[0].close()');
 const result=await waitForExit('launcher did not close after data save');
 assert.equal(result.code,0);child=null;browser=null;
 for(const port of [debugPort,inspectorPort])
   await assert.rejects(fetch(`http://127.0.0.1:${port}/json/version`),error=>error.cause?.code==='ECONNREFUSED');
 const name=(await readdir(join(root,'测功数据'))).find(name=>name.endsWith(current.id+'.zip'));
 const report=JSON.parse((await readRecordZip(join(root,'测功数据',name))).get('report.json'));
 console.log('closed recording',report.id,report.state);
 assert.equal(report.state,'complete');
}
async function stage(targetVersion,{broken=false}={}){
 const packageRoot=join(fixture,targetVersion);await cp(join(root,'versions',version),packageRoot,{recursive:true});
 const app=join(packageRoot,'resources/app');const pkg=JSON.parse(await readFile(join(app,'package.json'),'utf8'));pkg.version=targetVersion;await writeFile(join(app,'package.json'),JSON.stringify(pkg));
 if(broken)await writeFile(join(app,'main.mjs'),"import {app} from 'electron';app.exit(7);\n");
 const zip=join(fixture,`${targetVersion}.zip`);execFileSync(go,['run','./cmd/pack',packageRoot,zip],{cwd:join(project,'desktop/launcher')});
 const bytes=await readFile(zip),sha256=createHash('sha256').update(bytes).digest('hex');
 const payload=Buffer.from(JSON.stringify({schema:1,version:targetVersion,platform:process.platform,arch:'x64',minLauncher:1,protocolMajor:1,dataSchema:3,size:bytes.length,sha256,url:'https://example.invalid/test-only.zip'}));
 const envelope=JSON.stringify({payload:payload.toString('base64'),signature:sign(null,payload,privateKey).toString('base64')});
 await rm(packageRoot,{recursive:true});
 if(broken){
   await cp(zip,join(root,'updates',sha256+'.zip'));
   await writeFile(join(root,'updates/pending.json'),envelope);
   await rm(zip);
 }else{
   await writeFile(join(fixture,'manifest.json'),envelope);
   return zip;
 }
}
try {
 const sourcePath=await realpath(source);
 if((await stat(sourcePath)).isDirectory())await cp(sourcePath,root,{recursive:true});
 else{
   const requireDesktop=createRequire(join(project,'desktop/package.json'));
   const {extract}=await import(pathToFileURL(requireDesktop.resolve('@electron-internal/extract-zip')).href);
   await mkdir(root);
   await extract(sourcePath,{dir:root});
 }
 if(process.platform==='linux'){
   await assert.rejects(lstat(join(root,'versions',version,'chrome-sandbox')),{code:'ENOENT'},
     'a per-version sandbox helper would shadow the configured system helper');
 }
 await writeFile(join(root,'release-public-key.pem'),publicKey.export({type:'spki',format:'pem'}));
 await mkdir(join(root,'测功数据'),{recursive:true});await writeFile(join(root,'测功数据/preserve.txt'),'measurements must survive');
 const zip=await stage(nextVersion);
 let page=await open();
 assert.equal(await page.evaluate(()=>window.inntorqueDesktop.dataDirectory()),join(root,'测功数据'));
 await page.evaluate(()=>localStorage.setItem('portable-update-check','saved'));
 // Replace only the remote distribution and operator choices in this isolated Electron process.
 await evaluateMain(`(()=>{
   const app=${electron},fs=process.getBuiltinModule('fs'),stream=process.getBuiltinModule('stream');
   globalThis.fetch=async url=>{
     const name='update-${process.platform}-x64.json';
     if(url==='https://api.github.com/repos/Inntorque/motor-test-bench/releases/latest'){
       const result=Response.json({tag_name:'v${nextVersion}',assets:[{name,state:'uploaded'}]});
       Object.defineProperty(result,'url',{value:url});return result;
     }
     const manifest=url==='https://github.com/Inntorque/motor-test-bench/releases/download/v${nextVersion}/'+name;
     if(!manifest && url!=='https://example.invalid/test-only.zip')throw Error('unexpected fixture request');
     const path=manifest?${JSON.stringify(join(fixture,'manifest.json'))}:${JSON.stringify(zip)};
     const result=new Response(stream.Readable.toWeb(fs.createReadStream(path)));
     Object.defineProperty(result,'url',{value:url});return result;
   };
   app.dialog.showMessageBox=async(win,options)=>({response:options.buttons?.[0]==='下载更新'?0:1});
   app.Menu.getApplicationMenu().getMenuItemById('check-update').click();
 })()`);
 await until(async()=>{try{return !!JSON.parse(await readFile(join(root,'updates/downloaded.json'),'utf8')).signature;}catch{return false;}},'menu did not stage the signed release');
 await close(page);
 page=await open();
 await evaluateMain(`(()=>{
   const app=${electron};
   globalThis.fetch=async()=>{throw Error('offline')};
   app.dialog.showMessageBox=async(win,options)=>({response:options.buttons?.[0]==='保存并重启更新'?0:1});
   app.Menu.getApplicationMenu().getMenuItemById('check-update').click();
 })()`);
 await until(async()=>{const state=JSON.parse(await readFile(join(root,'active.json'),'utf8'));return state.version===nextVersion && !state.pending;},'menu did not restart and commit downloaded release',60000);
 browser=await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`);
 page=browser.contexts()[0].pages().find(p=>p.url().includes('bench.inntorque.local'));
 await page.getByRole('button',{name:'打开数据目录',exact:true}).waitFor();
 assert.equal(JSON.parse(await readFile(join(root,'active.json'),'utf8')).version,nextVersion);
 assert.equal(await page.evaluate(()=>localStorage.getItem('portable-update-check')),'saved');
 await page.screenshot({path:join(output,'updated.png')});await close(page);
 // An unconfirmed version must restore config and actually reopen the previous app.
 await stage(badVersion,{broken:true});page=await open();
 assert.equal(JSON.parse(await readFile(join(root,'active.json'),'utf8')).version,nextVersion);
 assert.equal(await page.evaluate(()=>localStorage.getItem('portable-update-check')),'saved');
 await page.screenshot({path:join(output,'rolled-back.png')});await close(page);
 assert.equal(await readFile(join(root,'测功数据/preserve.txt'),'utf8'),'measurements must survive');
 const folders=(await readdir(join(root,'测功数据'),{withFileTypes:true})).filter(e=>e.isFile() && e.name.endsWith('.zip'));
 assert.ok(folders.length>=3);
 for(const folder of folders){const report=JSON.parse((await readRecordZip(join(root,'测功数据',folder.name))).get('report.json'));console.log('archive',folder.name,report.state);assert.equal(report.state,'complete');}
 const appDir=join(root,'versions',nextVersion,'resources/app');
 const pkg=JSON.parse(await readFile(join(appDir,'package.json'),'utf8'));
 await cp(join(project,'tests/fixtures/desktop-exit.cjs'),join(appDir,'desktop-exit.cjs'));
 await writeFile(join(appDir,'package.json'),JSON.stringify({...pkg,main:'desktop-exit.cjs'}));
 const probeFile=join(root,'config/exit-pids.json'),exitChecks=[];
 for(const scenario of ['unconfirmed','timeout','beforeunload']){
   await rm(probeFile,{force:true});
   child=spawn(join(root,launcher),process.platform==='linux'?['--ozone-platform=x11']:[],{
     env:{...process.env,INNTORQUE_TEST_PROFILE:join(root,'config'),INNTORQUE_EXIT_SCENARIO:scenario},
     stdio:'ignore',
   });
   exit=new Promise((done,fail)=>{child.once('error',fail);child.once('exit',(code,signal)=>done({code,signal}));});
   let probe;
   await until(async()=>{try{probe=JSON.parse(await readFile(probeFile,'utf8'));return probe.scenario===scenario;}catch{return false;}},
     'close fixture did not reach '+scenario);
   try{
     const result=await waitForExit('process did not exit: '+scenario);
     assert.equal(result.code,0,scenario);
     exitChecks.push({scenario,elapsedMs:Date.now()-probe.requestedAt,processes:probe.pids.length});
   } finally{
     if(child.exitCode===null && child.signalCode===null){
       try {process.kill(probe.mainPid,'SIGKILL');}catch(error){if(error.code!=='ESRCH')throw error;}
     }
   }
   child=null;
   assert.ok(probe.pids.length>=2);
   await until(()=>probe.pids.every(pid=>{
     try {process.kill(pid,0);return false;}
     catch(error){if(error.code==='ESRCH')return true;throw error;}
   }),'application process still running after '+scenario,5000);
   if(process.platform==='linux'){
     await until(()=>!execFileSync('ps',['-eo','stat=,args='],{encoding:'utf8'}).split('\n')
       .some(line=>!line.trimStart().startsWith('Z') && line.includes(root+'/')),
       'portable helper still running after '+scenario,5000);
   }
   console.log('Closed portable launcher and Electron processes:',scenario,probe.pids);
 }
 const result={platform:process.platform,launch:true,exitChecks,menuDownload:true,offlineInstall:true,update:`${version} -> ${nextVersion}`,rollback:`failed ${badVersion} -> ${nextVersion}`,configPreserved:true,dataPreserved:true,completeRecordings:folders.length,hardwareOutputsEnabled:false};
 await writeFile(join(output,'results.json'),JSON.stringify(result,null,2));console.log(JSON.stringify(result));passed=true;
} finally {
 if(browser)await browser.close().catch(()=>{});
 if(child&&child.exitCode===null){child.kill('SIGTERM');await exit;}
 if(passed)await rm(fixture,{recursive:true,force:true});
 else{
   if(process.env.PORTABLE_KEEP_FIXTURE!=='1'){
     for(const path of [join(root,'versions'),join(fixture,nextVersion),join(fixture,badVersion),join(fixture,`${nextVersion}.zip`),join(fixture,`${badVersion}.zip`)]){
       await rm(path,{recursive:true,force:true});
     }
     const updates=join(root,'updates');
     const info=await lstat(updates).catch(error=>{if(error.code!=='ENOENT')throw error;});
     if(info?.isDirectory()){
       for(const name of await readdir(updates)){
         if(/^[a-f0-9]{64}\.zip(?:\.part)?$/.test(name))await rm(join(updates,name),{force:true});
       }
     }
   }
   console.error(`Retained failed fixture: ${fixture}`);
 }
}
