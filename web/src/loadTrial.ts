// A bounded display trace for the whole trial. Full raw data remains in the
// existing user-controlled recorder. Keep per-20ms torque/speed extrema.
export class LoadTrial {
  declare bucket;
  declare lastWall: number;
  declare points: any[];
  declare lastSequence: number | undefined;
  declare walls: WeakMap<object, number>;
  declare run;

  constructor(run) { this.run=run; this.points=[]; this.bucket=null; this.lastWall=-Infinity; this.lastSequence=undefined; this.walls=new WeakMap(); }
  wall(p) { const wall=this.walls.get(p); return wall===undefined?Date.parse(p.receivedAt)/1000:wall; }
  update(run) {
    if (run.startedAt && run.startedAt!==this.run.startedAt) { this.points=[]; this.bucket=null; this.lastWall=-Infinity; this.lastSequence=undefined; this.walls=new WeakMap(); }
    this.run=run;
    if(run.measurementEndedAt && this.lastWall>run.measurementEndedAt) {
      this.flush();
      const endedAt=run.measurementEndedAt;
      this.points=this.points.filter(p=>this.wall(p)<=endedAt);
      this.lastWall=this.points.length?this.wall(this.points.at(-1)):-Infinity;
      this.lastSequence=this.points.at(-1)?.sequence;
    }
  }
  append(incoming) {
    // Accept delayed sensor batches only up to the fixed measurement cutoff.
    if ((!this.run.running && !this.run.measurementEndedAt) || !this.run.startedAt) return false;
    let changed=false;
    for (const p of incoming) {
      const wall=Date.parse(p.receivedAt)/1000;
      if (!Number.isFinite(wall) || (wall<this.lastWall || wall===this.lastWall && (!Number.isFinite(p.sequence) || !Number.isFinite(this.lastSequence) || p.sequence<=this.lastSequence)) || wall<(this.run.curveStartedAt||this.run.startedAt) || (this.run.measurementEndedAt && wall>this.run.measurementEndedAt)) continue;
      this.lastWall=wall; this.lastSequence=p.sequence;
      this.walls.set(p,wall);
      changed=true;
      const key=Math.floor((wall-this.run.startedAt)*50);
      if (this.bucket?.key!==key) {
        this.flush(); this.bucket={key,first:p,last:p,min:p,max:p,slow:p,fast:p};
      } else {
        const b=this.bucket;b.last=p;
        if(p.torque<b.min.torque)b.min=p;
        if(p.torque>b.max.torque)b.max=p;
        if(p.speed<b.slow.speed)b.slow=p;
        if(p.speed>b.fast.speed)b.fast=p;
      }
    }
    return changed;
  }
  flush() {
    if (!this.bucket)return;
    const b=this.bucket;
    this.points.push(...[...new Set([b.first,b.min,b.max,b.slow,b.fast,b.last])].sort((a,c)=>a.t-c.t));
    this.bucket=null;
  }
  snapshot() {
    this.flush();
    const from=this.run.curveStartedAt||this.run.startedAt, to=this.run.measurementEndedAt;
    return this.points.filter(p=>this.wall(p)>=from && (!to || this.wall(p)<=to));
  }
}

// This is transmitted shaft torque, not a current-to-rated-brake-capacity map.
export function measuredBrakeLoad(samples) {
  const last=samples.at(-1);
  if (!last)return null;
  const valid=samples.filter(p=>p.t>=last.t-1 && p.loadEnabled===true && Number.isFinite(p.torque));
  if (!valid.length)return null;
  const speed=valid.filter(p=>Number.isFinite(p.speed)).map(p=>p.speed);
  const mean=values=>values.reduce((a,b)=>a+b,0)/values.length;
  const moving=speed.length===valid.length && Math.min(...speed)>.1;
  const steady=moving && valid.at(-1).t-valid[0].t>=.8 && Math.max(...speed)-Math.min(...speed)<=Math.max(.2,mean(speed)*.05);
  const fresh=Number.isFinite(last.brakeSupplyReceivedAt) && Math.abs(Date.parse(last.receivedAt)/1000-last.brakeSupplyReceivedAt)<=2;
  return {torque:mean(valid.map(p=>Math.abs(p.torque))),steady,moving,
    current:fresh?last.brakeSupplyCurrent:null,voltage:fresh?last.brakeSupplyVoltage:null};
}
