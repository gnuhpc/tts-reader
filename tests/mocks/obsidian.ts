// Vitest stub for the types-only "obsidian" package. The real module only
// exists inside the Obsidian runtime; tests exercise the Node fallbacks.
export const requestUrl = undefined;
export const Notice = class Notice {
  constructor(_message: string, _timeout?: number) {}
};
export const Setting = class Setting {
  setName(_name: string): this {
    return this;
  }
  setDesc(_desc: unknown): this {
    return this;
  }
  addText(_cb: (t: unknown) => unknown): this {
    return this;
  }
};
