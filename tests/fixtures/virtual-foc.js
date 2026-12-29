import {view} from '../../browser/bytes.ts';
import {zqwlFrame} from '../../browser/transports.ts';

// Test-only replacement for the old MBP serial fixture.
export class VirtualBoard {
  listeners=new Set();
  commands=[];
  speedRpm=120;
  state=8;
  fault=0;
  iq=0;
  position=0;
  flags=0x83;
  uid=1;
  ignore=new Set();
  reject=new Set();
  subscribe(_,listener) {this.listeners.add(listener);return ()=>this.listeners.delete(listener);}
  toHost(id,data) {
    const frame=zqwlFrame(id,data);
    queueMicrotask(()=>{for(const listener of this.listeners) listener(frame);});
  }
  async call(method,{data:frame}) {
    if (method==='serial-open' || method==='serial-close') return;
    if (method!=='serial-write') throw Error('Unexpected test transport');
    if (frame[0]===0x49) {
      if (frame[2]===0x44) {
        const beat=new Uint8Array(17);
        beat.set([0x5a,0xff]);
        for(const listener of this.listeners) {listener(beat);listener(beat);}
      }
      return;
    }
    const id=frame[5]<<8|frame[6],data=frame.subarray(7,-1);
    if(id>=0x81 && id<=0x90) {
      if(this.ignore.has('backup'))return;
      this.state=8;
      this.toHost(id+0x100,Uint8Array.of(0,0,0,0,...data.subarray(4)));
      return;
    }
    if(id<0x610 || id>0x61f) throw Error('Unexpected CAN identifier');
    const seq=data[2],action=data[3],value=view(data).getInt16(4,true);
    const reply=bytes=>this.toHost(id-0x80,bytes);
    this.commands.push({id,seq,action,value,data});
    if(this.ignore.has(action))return;
    if(action===23) {
      const meta=new Uint8Array(140);
      view(meta).setUint32(0,0x09b7,true);
      meta[26]=255;meta[28]=1;meta[128]=this.uid;
      for(let i=0;i<28;i++) reply(Uint8Array.of(0xdb,seq,i,...meta.subarray(i*5,i*5+5)));
      return;
    }
    if(action===1) {
      for(const code of [0xd2,0xd3,0xd4,0xd5,0xd6,0xd7,0xd8,0xd9,0xda,...(value===3?[0xde,0xdf,0xe0]:[])]) {
        const bytes=Uint8Array.of(code,seq,0,0,0,0,0,0),fields=view(bytes);
        if(code===0xd2)bytes.set([this.state,this.fault,0xcf,0,0,128],2);
        if(code===0xd3){fields.setInt16(2,this.speedRpm*10,true);fields.setInt16(6,this.iq,true);}
        if(code===0xd6){fields.setInt16(2,2500,true);fields.setInt16(4,8000,true);}
        if(code===0xd7)fields.setInt32(2,this.position*100,true);
        if(code===0xd8){fields.setInt16(2,2600,true);fields.setUint16(4,24000,true);}
        if(code===0xda)bytes.set([0xfe,0x1a,0,13,1,this.flags],2);
        reply(bytes);
      }
      return;
    }
    if(!this.reject.has(action)){
      if(action===5 || action===25){this.state=8;this.fault=0;}
      if(action===32){this.flags=0x8f;this.position=0;}
      if(action===8 || action===3)this.flags=0x81;
      if(action===8 || action===9){this.iq=value;this.state=11;}
      if(action===3 || action===4)this.state=9;
      if(action===17 || action===18){this.state=16;this.position=value/10;}
      if(action===45 || action===46)this.state=21;
    }
    reply(Uint8Array.of(0xd1,4,seq,Number(this.reject.has(action)),54,57,49,48));
  }
}
