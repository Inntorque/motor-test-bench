import test from 'node:test';
import assert from 'node:assert/strict';
import {concat,crc16,hex,pack,view} from '../browser/bytes.ts';
import {zqwlFrame,zqwlConfig,ZqwlDecoder,ModbusRtu} from '../browser/transports.ts';
import {supplyConfig} from '../browser/rs485.ts';
import {gsBitTiming} from '../browser/hardware.ts';
const fromHex = value => Uint8Array.from(Buffer.from(value.replaceAll(' ',''),'hex'));

test('ZQWL uses vendor configuration and single-shot standard CAN framing; receive handles fragmented streams',() => {
  assert.equal(hex(zqwlConfig(0x42,[0,0,0x25])),'493b425700002500000000000000000000000000452e');
  assert.equal(hex(zqwlFrame(0x401,fromHex('010203'))),'5a034000000401010203a5');
  const received = [], decoder = new ZqwlDecoder((id,data) => received.push([id,hex(data)]));
  const heartbeat = new Uint8Array(17); heartbeat.set([0x5a,0xff]);
  const stream = concat(fromHex('9988'),heartbeat,zqwlFrame(0x441,fromHex('0102030405060708')));
  for (const byte of stream) decoder.push(Uint8Array.of(byte));
  assert.deepEqual(received,[[0x441,'0102030405060708']]); assert.equal(decoder.heartbeats,1); assert.equal(decoder.dropped,2);
});

test('RTU checks CRC, address and exact write acknowledgement; OFF remains a coil OFF',async () => {
  let receive,request,badCrc = false;
  const io = {subscribe:(_,callback) => {receive = callback; return () => {};},call:async(method,args) => {
    if (method !== 'serial-write') return;
    request = args.data;
    const response = request[1] === 3 ? fromHex('01030400010002') : request.slice(0,6);
    const data = concat(response,crc16(response));
    if (badCrc) data[data.length - 1] ^= 1;
    queueMicrotask(() => receive(data));
  }};
  const transport = new ModbusRtu(io); await transport.open({device:'test',address:1,baud:9600,stopbits:1});
  assert.deepEqual(await transport.exchange(3,100,2),[1,2]);
  await transport.exchange(5,133,1,[false]); assert.equal(hex(request),'010500850000dc23');
  badCrc = true; await assert.rejects(transport.exchange(3,100,2),/CRC/);
});

test('RU motor and SSJ brake scaling retain their existing independent settings',() => {
  assert.equal(supplyConfig('motor-supply',{device:'test'}).maxCurrent,20);
  assert.equal(supplyConfig('brake-supply',{device:'test'}).currentDecimals,3);
  assert.throws(() => supplyConfig('motor-supply',{device:'test',protocol:'ssj'}),/万瑞达/);
});

test('gs_usb selects exact 500 kbit/s using the actual adapter clock and timing bounds',() => {
  const capabilities = pack('IIIIIIIIII',0,48000000,1,16,1,8,4,1,1024,1);
  const timing = view(gsBitTiming(capabilities,500000));
  const total = 1 + timing.getUint32(0,true) + timing.getUint32(4,true) + timing.getUint32(8,true);
  assert.equal(48000000 / timing.getUint32(16,true) / total,500000);
});
