import {Icon} from './BenchPlots.tsx';
import {subjectText} from './testSubjects.ts';

export function recordFilter(search:string) {
  const query=search.trim().toLocaleLowerCase();
  return (row:{name?:string;testSubject?:unknown;config?:{testSubject?:unknown}}) =>
    !query || row.name?.toLocaleLowerCase().includes(query) ||
      subjectText(row.testSubject ?? row.config?.testSubject).toLocaleLowerCase().includes(query);
}

export default function RecordSearch({value,onChange}:{value:string;onChange:(value:string)=>void}) {
  return <label className="record-search">
    <Icon name="search" size={16}/>
    <input type="search" aria-label="搜索试验记录" placeholder="试验名称、电机或驱动板"
      value={value} onChange={event=>onChange(event.target.value)}/>
  </label>;
}
