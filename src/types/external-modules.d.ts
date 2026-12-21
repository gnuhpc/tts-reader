/**
 * Runtime-only external Electron modules. These resolve exclusively inside
 * the Obsidian desktop runtime; imports are dynamic and failure-tolerant.
 */
declare module "electron" {
  export const remote: unknown;
}

declare module "@electron/remote" {
  export const BrowserWindow: unknown;
  export const getCurrentWindow: unknown;
  export const process: unknown;
}
