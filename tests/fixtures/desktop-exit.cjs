const {app, Menu, dialog} = require('electron');
const {join} = require('node:path');
const {writeFileSync} = require('node:fs');
const {pathToFileURL} = require('node:url');

const scenario = process.env.INNTORQUE_EXIT_SCENARIO;
const report = join(process.env.INNTORQUE_TEST_PROFILE, 'exit-pids.json');
dialog.showMessageBox = () => new Promise(() => {});
app.once('browser-window-created', (_event, win) => {
  win.webContents.once('did-finish-load', async () => {
    await win.webContents.executeJavaScript("fetch('/api/desktop/autosave').then(r=>r.json())");
    if (scenario === 'unconfirmed') {
      await win.webContents.executeJavaScript("window.inntorqueCanClose=async()=>{throw new Error('设备输出关闭未确认')}; void 0");
    } else if (scenario === 'timeout') {
      await win.webContents.executeJavaScript("window.inntorqueCanClose=()=>new Promise(()=>{}); void 0");
    } else {
      await win.webContents.executeJavaScript("window.onbeforeunload=()=>false; void 0");
    }
    writeFileSync(report,JSON.stringify({scenario,requestedAt:Date.now(),mainPid:process.pid,pids:app.getAppMetrics().map(p=>p.pid)}));
    if (scenario === 'timeout') Menu.getApplicationMenu().items[0].submenu.items.find(item=>item.label==='退出').click();
    else win.close();
  });
});
import(pathToFileURL(join(__dirname, 'main.mjs')).href);
