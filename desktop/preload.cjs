const {contextBridge, ipcRenderer} = require('electron');
contextBridge.exposeInMainWorld('inntorqueDesktop', {
  ready: () => ipcRenderer.invoke('desktop:ready'),
  saveData: packet => ipcRenderer.invoke('desktop:save-data', packet),
  writeParameterCsv: packet => ipcRenderer.invoke('desktop:parameter-write',packet),
  chooseDataDirectory: () => ipcRenderer.invoke('desktop:choose-data-directory'),
  onChooseDataDirectory: callback => {
    const listener = () => callback();
    ipcRenderer.on('desktop:choose-data-directory', listener);
    return () => ipcRenderer.removeListener('desktop:choose-data-directory', listener);
  },
  openDataFolder: () => ipcRenderer.invoke('desktop:open-data'),
  dataDirectory: () => ipcRenderer.invoke('desktop:data-directory'),
  activity: active => ipcRenderer.send('desktop:activity', active),
});
window.addEventListener('wheel', event => {
  if (event.ctrlKey || event.metaKey) event.preventDefault();
}, {passive: false});
