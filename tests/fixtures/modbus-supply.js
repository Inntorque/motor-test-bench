import {concat,crc16,view} from '../../browser/bytes.ts';

export class SupplyFixture {
  cc = false; trips = [false,false,false]; measuredCurrent = 0;
  writes = []; coils = new Map([[133,false],[136,true],[137,true]]); settings = [2400,2000];
  constructor(protocol = 'ru') {this.protocol = protocol;this.listeners = new Set();}
  subscribe(_,callback) {this.listeners.add(callback);return () => this.listeners.delete(callback);}
  async call(method,args) {
    if (method === 'serial-open') {this.options = args;return;}
    if (method === 'serial-close') return;
    const request = args.data, source = view(request), func = request[1], register = source.getUint16(2,false), count = source.getUint16(4,false);
    let body;
    if (func === 5) {this.writes.push({func,register,value:count});this.coils.set(register,count === 0xff00);body = request.slice(0,6);}
    else if (func === 16) {const words = Array.from({length:count},(_,i) => source.getUint16(7 + i * 2,false));this.writes.push({func,register,words});if ([149,2001].includes(register)) this.settings = words;if (register === 2016) this.coils.set(133,!!words[0]);body = request.slice(0,6);}
    else if (func === 1 || func === 2) {
      const bits = func === 1 ? Array.from({length:count},(_,i) => this.coils.get(register + i) || false) : register === 116 ? [this.cc,!this.cc] : register === 120 ? this.trips : Array(count).fill(false);
      const data = new Uint8Array(Math.ceil(count / 8));bits.forEach((bit,i) => {if (bit) data[i >> 3] |= 1 << i % 8;});body = concat(Uint8Array.of(1,func,data.length),data);
    } else {
      const mapping = this.protocol === 'ru' ? {106:[2,2],103:[3600,6000],100:[this.coils.get(133) ? 2400 : 0,this.measuredCurrent],149:this.settings,157:[3600,6000]}
        : {1000:[this.coils.get(133) ? 2400 : 0,0,0],1007:[this.coils.get(133) ? 128 : 0],2000:[1,...this.settings,3600,2300,0],2001:this.settings};
      const words = mapping[register];if (!words || words.length < count) throw new Error(`fixture register not supported: ${register}/${count}`);
      body = Uint8Array.of(1,func,count * 2,...words.slice(0,count).flatMap(word => [word >> 8,word & 255]));
      if (this.block && register === 100) {this.block = false;this.entered();await this.release;}
    }
    const reply = concat(body,crc16(body));
    this.editReply?.(reply,func,register);
    queueMicrotask(() => {for (const callback of this.listeners) callback(reply);});
  }
}
