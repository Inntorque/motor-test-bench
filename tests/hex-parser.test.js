import test from 'node:test';
import assert from 'node:assert/strict';
import {concat,crc16,crc16Value} from '../browser/bytes.ts';
import {HexParser} from '../browser/rs485.ts';
const fromHex = value => Uint8Array.from(Buffer.from(value,'hex'));

test('browser HEX sensor preserves every signed sample and locks CRC only after a valid streak',() => {
  const parser = new HexParser('hex6');
  const data = fromHex('04d289c4'), frame = concat(data,crc16(data));
  const decoded = [];
  for (const byte of concat(fromHex('6e6f697365'),frame,frame,frame)) decoded.push(...parser.feed(Uint8Array.of(byte)));
  assert.deepEqual(decoded.map(row => row.slice(0,2)),[[-1234,2500],[-1234,2500],[-1234,2500]]);
  assert.equal(parser.profile,'modbus-ffff'); assert.equal(parser.order,'low-first');
  const zeros = new HexParser('hex6'); assert.deepEqual(zeros.feed(new Uint8Array(60)),[]);
  const bulk = new HexParser('hex6'); assert.equal(bulk.feed(concat(...Array.from({length:10000},() => frame))).length,10000);
});

test('8-byte high-first CRC, signed 24-bit torque and partial tails survive resynchronization',()=>{
  const parser=new HexParser('hex8');
  const payload=fromHex('ffff83001234'),crc=crc16Value(payload,0);
  const frame=concat(payload,Uint8Array.of(crc>>8,crc&255));
  const first=parser.feed(concat(frame,frame,frame,frame.subarray(0,4)));
  assert.equal(parser.profile,'ibm-0000');
  assert.equal(parser.order,'high-first');
  assert.equal(parser.buffer.length,4);
  const last=parser.feed(concat(frame.subarray(4),Uint8Array.of(123),frame));
  assert.equal(parser.skipped,1);
  assert.deepEqual([...first,...last],Array.from({length:5},()=>[-125,4660]));
});
