import test from 'node:test';
import assert from 'node:assert/strict';
import {Bench} from '../browser/bench.ts';

test('legacy routes and removed modes are rejected before a journal write or output request',async()=>{
 const env=new Bench({},{put:()=>assert.fail('unexpected journal write')},()=>{});
 env.motor.start=()=>assert.fail('unexpected startup');
 const post=(path,body)=>env.request('/api/'+path,'POST',body,{'x-motorbench-token':env.token});
 for (const mode of ['current_loop','dyno','maximum_output','position','torque','step',undefined]) {
   await assert.rejects(post('motor-current/start',{mode}),/不支持/);
   await assert.rejects(post('coupled-current/start',{mode}),/不支持/);
 }
 for (const action of ['prepare','start','target']) await assert.rejects(post('motor/'+action,{}),/旧电机接口/);
});
test('update preparation locks new commands, preserves STOP, and normal exit remains independent',async()=>{
 const store={get:async()=>null,put:async()=>{},latest:async()=>[]};
 const env=new Bench({call:async()=>[]},store,()=>{},true);
 env.desktopBusy=()=>true;assert.equal((await env.request('/api/desktop/update-ready','GET',{})).ready,false);
 env.desktopBusy=()=>false;assert.equal((await env.request('/api/desktop/update-ready','GET',{})).ready,true);
 await assert.rejects(env.request('/api/coupled-current/start','POST',{}),/准备更新/);
 await env.request('/api/desktop/update-cancel','GET',{});assert.equal(env.updating,false);
});

test('update waits for a write pending before a run becomes visible',async()=>{
 let resume;
 const env=new Bench({call:async()=>[]},{},()=>{});
 env.claim=()=>new Promise(done=>{resume=done;});
 const write=env.request('/api/control/claim','POST',{}, {'x-motorbench-token':env.token});
 assert.equal((await env.request('/api/desktop/update-ready','GET',{})).ready,false);
 resume();await write;
 assert.equal((await env.request('/api/desktop/update-ready','GET',{})).ready,true);
});
