import { AsyncLocalStorage } from 'node:async_hooks';

const traceStore = new AsyncLocalStorage<string>();

export const getRequestId = (): string | undefined => traceStore.getStore();

export const runWithRequestId = <T>(requestId: string, fn: () => T): T =>
  traceStore.run(requestId, fn);
