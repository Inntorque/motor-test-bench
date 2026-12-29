import {useState} from 'react';
import {formatDuration} from './model.ts';

type Point = {t:number; [key:string]:unknown};
interface Props {
  points:Point[];
  metric:string;
  label:string;
  unit:string;
  color:string;
  left:number;
  top:number;
  width:number;
  height:number;
  duration:number;
  start:number;
  minimum:number;
  maximum:number;
}

function nearestIndex(points:Point[],time:number) {
  let lo=0,hi=points.length-1;
  while (lo<hi) {
    const mid=Math.floor((lo+hi)/2);
    if (points[mid].t<time) lo=mid+1;
    else hi=mid;
  }
  return lo>0 && time-points[lo-1].t<points[lo].t-time?lo-1:lo;
}

export default function PlotCursor({points,metric,label,unit,color,left,top,width,height,duration,start,minimum,maximum}:Props) {
  const [cursor,setCursor]=useState<{ratio:number}|{index:number}|null>(null);
  if (!points.length) return null;
  const last=points.length-1;
  const index=!cursor ? last : 'ratio' in cursor ? nearestIndex(points,start+duration*cursor.ratio) : Math.min(last,cursor.index);
  const sample=points[index],value=Number(sample[metric]);
  const x=left+(sample.t-start)/duration*width;
  const y=top+(maximum-value)/(maximum-minimum)*height;
  const millis=Math.round(sample.t*1000);
  const time=formatDuration(millis/1000)+'.'+String(millis%1000).padStart(3,'0');
  const text=time+'   '+Number(value.toFixed(unit==='kW'?5:3))+' '+unit;
  const boxWidth=Math.min(width,text.length*7.5+26);
  const boxX=Math.min(left+width-boxWidth,Math.max(left,x>left+width/2?x-boxWidth-10:x+10));
  const boxY=Math.max(top,Math.min(y-14,top+height-28));
  return <g className="plot-cursor">
    <rect x={left} y={top} width={width} height={height} fill="transparent" tabIndex={0}
      role="slider" aria-label={label+'读数，左右键切换采样点'} aria-valuemin={0} aria-valuemax={last}
      aria-valuenow={index} aria-valuetext={text} aria-orientation="horizontal"
      onPointerMove={event=>{
        const bounds=event.currentTarget.getBoundingClientRect();
        setCursor({ratio:(event.clientX-bounds.left)/bounds.width});
      }}
      onPointerLeave={()=>setCursor(null)}
      onFocus={()=>setCursor(previous=>previous??{index:last})}
      onBlur={()=>setCursor(null)}
      onKeyDown={event=>{
        if (event.key==='Escape') {setCursor(null);return;}
        const next={ArrowLeft:index-1,ArrowRight:index+1,Home:0,End:last}[event.key];
        if (next===undefined) return;
        event.preventDefault();
        setCursor({index:Math.max(0,Math.min(last,next))});
      }}/>
    {cursor && <g pointerEvents="none" aria-hidden="true">
      <line x1={x} x2={x} y1={top} y2={top+height} stroke="#7286a3" strokeDasharray="4 3"/>
      <circle cx={x} cy={y} r="4.5" fill={color} stroke="white" strokeWidth="2"/>
      <rect x={boxX} y={boxY} width={boxWidth} height="28" rx="5" fill="#1e344e"/>
      <text x={boxX+boxWidth/2} y={boxY+18} textAnchor="middle">{text}</text>
    </g>}
  </g>;
}
