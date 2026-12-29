import {hex,view} from './bytes.ts';
import type {FocAddress} from './foc-modes.ts';

export const focRunning = (state:number) => state!==0 && state!==8 && state!==10;
export function focRequest(seq:number,action:number,value:number,address?:FocAddress) {
  if (!Number.isInteger(value) || value< -32768 || value>32767) throw new Error('FOC 参数超出 i16 范围');
  if (!address && action!==0 && action!==1 && action!==5) throw new Error('尚未识别驱动板');
  const data=Uint8Array.of(address?0xc4:0xd0,address?.board??4,seq,action,0,0,0,0);
  view(data).setInt16(4,value,true);
  view(data).setUint16(6,address?.model??0,true);
  return data;
}

export function decodeFocSnapshot(packets:Map<number,Uint8Array>, expected?:FocAddress, extended=false) {
  const identity=packets.get(0xda);
  if (!identity) return;
  const board=identity[5], model=view(identity).getUint16(2,true), gearbox=identity[6], zeroFlags=identity[7];
  if (expected && (board!==expected.board || model!==expected.model || gearbox!==expected.gearbox))
    throw new Error('驱动板、电机或减速档发生变化，请重新连接');
  for (let code=0xd2;code<=0xda;code++) if (!packets.has(code)) return;
  if (identity[4] && (!packets.has(0xdc) || !packets.has(0xdd))) return;
  if (extended && ![0xde,0xdf,0xe0].every(code=>packets.has(code))) return;
  const get=(code:number)=>view(packets.get(code)!);
  const h=packets.get(0xd2)!, state=h[2], flags=h[4];
  if (!(h[7]&128)) throw new Error('驱动快照格式与 FOC v4 不符');
  const motion=get(0xd3), thermal=get(0xd6), position=get(0xd7), power=get(0xd8);
  const temperature=thermal.getInt16(2,true), boardRaw=power.getInt16(2,true), bus=power.getUint16(4,true);
  const signed=(code:number,offset:number)=>{
    const n=get(code).getInt16(offset,true);
    return n===-32768?null:n;
  };
  const phases=(code:number)=>extended?[2,4,6].map(offset=>signed(code,offset)):null;
  return {
    board,model,gearbox,zeroFlags,state,sequence:h[1],fault:h[3],calibrated:!!(flags&1),encoder_ok:!!(flags&2),
    calibration_saved:!!(flags&8),calibration_pending:!!(flags&16),mit_holding:!!(flags&32),
    rpm:motion.getInt16(2,true)/10,id:motion.getInt16(4,true)/1000,iq:motion.getInt16(6,true)/1000,
    position_deg:![10,18,19].includes(state) && !h[3] && (flags&1) && (zeroFlags&0x81)===0x81?position.getInt32(2,true)/100:null,
    cycleTargetDeg:state===21?position.getInt16(6,true)/10:null,
    encoder_raw:get(0xd2).getUint16(5,true),electrical_deg:get(0xd5).getUint16(6,true)%16384*360/16384,
    temperature:temperature!==-32768 && (flags&4)?temperature/100:null,temperature_limit:thermal.getInt16(4,true)/100,
    board_temperature:boardRaw!==-32768 && (flags&64)?boardRaw/100:null,
    vbus_v:bus!==65535 && (flags&128)?bus/1000:null,phaseCurrentMa:phases(0xde),phaseVoltageMv:phases(0xdf),
    estimatedBusCurrentMa:extended?signed(0xe0,2):null,electricalSampleTimeLowUs:extended?get(0xe0).getUint32(4,true)||null:null,
  };
}
export type FocSnapshot=NonNullable<ReturnType<typeof decodeFocSnapshot>>;

export function decodeMetadata(packet:Uint8Array) {
  const meta=view(packet);
  const version=meta.getUint32(0,true), clockHz=meta.getUint32(12,true);
  return {
    version,uid:hex(packet.subarray(128,140)),boot:meta.getUint32(20,true),
    confirmed:packet[28]===1 && packet[24]===packet[25] && packet[26]===255,
    switching:{imageCrc:'0x'+meta.getUint32(4,true).toString(16).padStart(8,'0'),
      pwmHz:meta.getUint32(16,true)||null,deadTimeNs:clockHz===144000000?250:null,
      deadTimeSource:'drive_profile_36_ticks'},
  };
}

export class FocReplyTimeout extends Error {}
interface Bus {
  interface:string;
  send(id:number,data:Uint8Array,singleShot?:boolean):Promise<unknown>;
}

const probeFrame=focRequest(255,0,0);

export class FocLink {
  readonly node:number;
  readonly bus:Bus;
  address?:FocAddress;
  private sequence=crypto.getRandomValues(new Uint8Array(1))[0]%254;
  private receive?: (id:number,data:Uint8Array)=>void;
  private reject?: (error:Error)=>void;
  constructor(bus:Bus,node:number) {
    if (!Number.isInteger(node) || node<0 || node>15) throw new Error('CAN 节点范围为 0～15');
    this.node=node;
    this.bus=bus;
  }
  receiveFrame(id:number,data:Uint8Array) { this.receive?.(id,data); }
  fail(error:Error) { this.reject?.(error); }

  private exchange<T>(action:number,value:number,decode:(data:Uint8Array)=>T|undefined,timeout:number):Promise<T> {
    if (this.receive) throw new Error('FOC 操作尚未完成');
    const seq=this.sequence=this.sequence%254+1,id=0x610+this.node;
    const payload=focRequest(seq,action,value,this.address);
    return new Promise((resolve,reject)=>{
      let settled=false;
      const finish=(error?:Error,result?:T)=>{
        if (settled) return;
        settled=true;
        clearTimeout(timer);
        clearInterval(probe);
        this.receive=this.reject=undefined;
        if (error) reject(error); else resolve(result!);
      };
      const timer=setTimeout(()=>finish(new FocReplyTimeout(`节点 ${this.node} 操作 ${action} 无完整应答`)),timeout);
      // ZQWL may buffer short replies. Only the reserved read-only probe may be repeated.
      let probing=false;
      const probe=this.bus.interface==='zqwl'?setInterval(()=>{
        if (probing) return;
        probing=true;
        void this.bus.send(id,probeFrame).catch(error=>finish(error)).finally(()=>{probing=false;});
      },3):undefined;
      this.reject=finish;
      this.receive=(reply,data)=>{
        if (reply!==0x590+this.node || data.length!==8 || data[data[0]===0xd1?2:1]!==seq) return;
        try {
          const result=decode(data);
          if (result!==undefined) finish(undefined,result);
        } catch (error) {finish(error instanceof Error?error:new Error(String(error)));}
      };
      void this.bus.send(id,payload).catch(error=>finish(error));
    });
  }

  command(action:number,value=0,timeout=250) {
    return this.exchange(action,value,data=>{
      if (data[0]!==0xd1 || data[1]!==4) return;
      const model=String.fromCharCode(...data.subarray(4));
      if (this.address && model!==String(this.address.model).padStart(4,'0')) throw new Error('应答电机型号不匹配');
      if (data[3]) throw new Error(`驱动板拒绝操作 ${action}，状态码 ${data[3]}`);
      return model;
    },timeout);
  }
  snapshot(extended=false,timeout=250) {
    const packets=new Map<number,Uint8Array>();
    return this.exchange(1,extended?3:0,data=>{
      const code=data[0];
      if (code<0xd2 || code>0xe0 || code===0xdb) return;
      const previous=packets.get(code);
      if (previous && previous.some((v,i)=>v!==data[i])) throw new Error('同序号快照分帧冲突');
      packets.set(code,data);
      return decodeFocSnapshot(packets,this.address,extended);
    },timeout);
  }
  metadata() {
    const bytes=new Uint8Array(140), received=new Set<number>();
    return this.exchange(23,1,data=>{
      if (data[0]!==0xdb || data[2]>=28) return;
      const offset=data[2]*5,fragment=data.subarray(3);
      if (received.has(data[2]) && fragment.some((v,i)=>v!==bytes[offset+i])) throw new Error('驱动身份分帧冲突');
      bytes.set(fragment,offset);
      received.add(data[2]);
      if (received.size===28) return decodeMetadata(bytes);
    },1000);
  }
}
