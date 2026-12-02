/// <reference types="vite/client" />
interface Window {
  INNTORQUE_BROWSER_DIRECT: boolean;
  inntorqueSelectRs485?: () => Promise<string>;
  inntorqueDesktop?: {ready?: () => Promise<void>; activity: (active: boolean) => void; saveData: (packet: unknown) => Promise<unknown>; openDataFolder: () => Promise<void>; dataDirectory: () => Promise<string>;
    writeParameterCsv: (packet: unknown) => Promise<unknown>; chooseDataDirectory: () => Promise<boolean>; onChooseDataDirectory: (callback: () => void) => () => void};
  inntorqueCanClose?: (finish?: boolean) => Promise<boolean | {ready:true; saveError?:string; stopError?:string}>;
}
declare var INNTORQUE_BROWSER_DIRECT: boolean;
