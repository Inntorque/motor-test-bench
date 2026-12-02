import test from 'node:test';
import assert from 'node:assert/strict';
import {Bench} from '../browser/bench.ts';

function fixture() {
  const writes = [];
  const bench = new Bench({call:async () => { throw new Error('Close check must not access hardware'); }},
    {put:async (key, value) => writes.push([key, value])}, () => {});
  return {bench, writes};
}

test('desktop close accepts active acquisition, unconfirmed outputs and stopping', async () => {
  const {bench} = fixture();
  assert.equal((await bench.request('/api/desktop/close-ready', 'GET', {})).ready, true);
  bench.recordings.live = {running:true};
  assert.equal((await bench.request('/api/desktop/close-ready', 'GET', {})).ready, true);
  bench.recordings.live = null;
  bench.channels['brake-supply'].outputUncertain = true;
  assert.equal((await bench.request('/api/desktop/close-ready', 'GET', {})).ready, true);
  bench.channels['brake-supply'].outputUncertain = false;
  bench.stopping = true;
  assert.equal((await bench.request('/api/desktop/close-ready', 'GET', {})).ready, true);
  bench.stopping = false; bench.blocked = true;
  assert.equal((await bench.request('/api/desktop/close-ready', 'GET', {})).ready, true);
});

test('desktop close flushes rows without waiting for a running device task', {timeout:1000}, async () => {
  const {bench, writes} = fixture();
  bench.coupled.task = new Promise(() => {});
  bench.coupled.run.running = true;
  bench.recordings.live = {id:'test',running:false,state:'complete'};
  bench.recordings.buffer = [{source:'sensor',sensor_speed_rpm:0}];
  assert.equal((await bench.request('/api/desktop/close-ready?finish=1', 'GET', {})).ready, true);
  assert.equal(writes[0][1].rows[0].sensor_speed_rpm, 0);
  assert.equal(bench.recordings.buffer.length, 0);
});

test('desktop close reports a final disk write failure instead of discarding the buffer', async () => {
  const {bench} = fixture();
  bench.recordings.live = {id:'test',running:false};
  bench.recordings.buffer = [{source:'sensor'}];
  bench.recordings.store.put = async () => { throw new Error('disk full'); };
  await assert.rejects(bench.request('/api/desktop/close-ready', 'GET', {}), /disk full/);
  assert.equal(bench.recordings.buffer.length, 1);
});

test('continuous saving does not lock configuration or closing; final close flushes it', async () => {
  const {bench} = fixture();
  let flushed=0, stopped=0;
  bench.autoRecording={live:{running:true},flush:async()=>{flushed++;},stop:async()=>{stopped++;}};
  assert.equal(bench.busy(),false);
  assert.equal((await bench.request('/api/desktop/close-ready','GET',{})).ready,true);
  assert.equal(flushed,1); assert.equal(stopped,0);
  assert.equal((await bench.request('/api/desktop/close-ready?finish=1','GET',{})).ready,true);
  assert.equal(stopped,1);
});

test('final close completes a manual recording even when device state remains blocked', async () => {
  const {bench, writes} = fixture();
  bench.blocked = true;
  bench.recordings.live = {id:'manual',running:true,state:'recording',counts:{}};
  bench.recordings.source = () => ({});
  bench.recordings.buffer = [{source:'sensor',sensor_speed_rpm:0}];
  assert.equal((await bench.request('/api/desktop/close-ready?finish=1','GET',{})).ready,true);
  assert.equal(bench.recordings.live.running,false);
  assert.equal(writes.at(-1)[1].state,'complete');
  assert.equal(writes[0][1].rows[0].sensor_speed_rpm,0);
});

test('a save failure during exit still attempts owned shutdown and flushes the other recording', async () => {
  const {bench} = fixture();
  bench.owner='desktop-owner';
  let stops=0, automaticSaves=0, automaticStarts=0;
  bench.beginStop=()=>{
    stops++;
    bench.stopTask=Promise.resolve();
  };
  bench.recordings.flush=async()=>{throw new Error('磁盘写入失败');};
  bench.autoRecording={
    live:{running:true},
    async stop(){automaticSaves++;this.live.running=false;},
    async start(){automaticStarts++;this.live.running=true;},
  };
  const finish=()=>bench.request('/api/desktop/close-ready?finish=1','GET',{});
  const checks=await Promise.all([finish(),finish()]);
  for (const result of checks) { assert.equal(result.ready,true); assert.match(result.saveError,/磁盘写入失败/); }
  assert.equal(stops,1);
  assert.equal(automaticSaves,1);
  await bench.request('/api/desktop/update-cancel','GET',{});
  assert.equal(automaticStarts,0);
});

test('unconfirmed output is reported after other recordings are finalized',async()=>{
  const {bench} = fixture();
  bench.stopTask=Promise.resolve();
  bench.blocked=true;
  bench.errors=['电机：没有停止应答'];
  let saved=false;
  bench.recordings.flush=async()=>{saved=true;};
  const result = await bench.request('/api/desktop/close-ready?finish=1','GET',{});
  assert.equal(result.ready,true);
  assert.match(result.stopError,/没有停止应答/);
  assert.equal(saved,true);
  assert.equal(bench.blocked,true);
});

test('closing saves the last samples and returns when the stop task never replies', {timeout:1000}, async t=>{
  t.mock.timers.enable({apis:['setTimeout']});
  const {bench} = fixture();
  const {promise:saved,resolve:confirmSaved} = Promise.withResolvers();
  bench.stopTask = Promise.withResolvers().promise;
  bench.recordings.flush=async()=>{confirmSaved();};
  const finish=bench.request('/api/desktop/close-ready?finish=1','GET',{});
  t.mock.timers.tick(6000);
  await saved;
  const result = await finish;
  assert.equal(result.ready,true);
  assert.match(result.stopError,/设备输出关闭未确认/);
});

test('window close finishes when the disk write never replies', {timeout:4500}, async()=>{
  const {bench}=fixture();
  bench.recordings.flush=()=>new Promise(()=>{});
  const result=await bench.request('/api/desktop/close-ready?finish=1','GET',{});
  assert.equal(result.ready,true);
  assert.match(result.saveError,/超时/);
});
