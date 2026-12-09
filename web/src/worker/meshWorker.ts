/// <reference lib="webworker" />
/** Web Worker entry: CRC32 → Zstd → VMAP decode → GPU-ready vertex buffers (transferred zero-copy). */
import { MeshHandler, type WorkerRequest } from './handler';

const handler = new MeshHandler();
const scope = self as unknown as DedicatedWorkerGlobalScope;

scope.onmessage = (e: MessageEvent<WorkerRequest>) => {
  const out = handler.handle(e.data);
  if (out) scope.postMessage(out.response, out.transfer);
};
