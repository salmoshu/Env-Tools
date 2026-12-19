export type UnlistenFn = () => void;
export function listen<T = unknown>(name: string, callback: (event: { payload: T }) => void): Promise<UnlistenFn>;
export function invoke<T = unknown>(command: string, args?: Record<string, unknown>): Promise<T>;
export function invokeWithPreview<T>(command: string, eventName: string, onPreview: (preview: T) => void): Promise<T>;
export function getCurrentWindow(): { startDragging(): Promise<void> };
export function setHistoryVisible(visible: boolean): void;
