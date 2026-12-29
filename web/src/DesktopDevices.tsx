import React, {useEffect, useRef} from 'react';

export default function DesktopDevices({open, target, onClose, overview, range, children}: {
  open: boolean; target: string; onClose: () => void;
  overview: React.ReactNode; range: React.ReactNode; children: React.ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const interfaces = useRef<HTMLDivElement>(null);
  const visibleContent = useRef(children);
  if (open) visibleContent.current = children;
  useEffect(() => {
    const bar = document.getElementById('inntorque-browser-access');
    if (!bar || !interfaces.current) return;
    interfaces.current.append(bar);
    return () => { document.body.prepend(bar); };
  }, []);
  useEffect(() => {
    const element=dialog.current;
    if (!element) return;
    if (!open) { element.close(); return; }
    element.showModal();
    const section = target && document.getElementById('device-'+target);
    if (!section) {
      element.querySelector('.desktop-device-body')?.scrollTo({top:0});
      return;
    }
    const details=section.querySelector('details.hw-sensor-details');
    if (details instanceof HTMLDetailsElement) details.open=true;
    section.querySelector<HTMLButtonElement>('.hw-collapse-toggle[aria-expanded=false]')?.click();
    section.focus({preventScroll:true});
    const frame = requestAnimationFrame(()=>section.scrollIntoView({block:'start'}));
    return ()=>cancelAnimationFrame(frame);
  }, [open,target]);
  return <dialog ref={dialog} className="desktop-devices" aria-labelledby="desktop-devices-title"
    onCancel={onClose} onClick={event => {if (event.target === event.currentTarget) onClose();}}>
    <header className="desktop-device-heading">
      <div><h2 id="desktop-devices-title">设备设置</h2><p>接口连接、电源输出与传感器参数</p></div>
      <button className="button" onClick={onClose} aria-label="关闭设备设置">完成</button>
    </header>
    <div className="desktop-device-body">
      {overview}
      <div className="device-options">
        <div className="desktop-interfaces" ref={interfaces} />
        {range}
      </div>
      {visibleContent.current}
    </div>
  </dialog>;
}
