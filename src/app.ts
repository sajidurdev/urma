import path from "node:path";
import { loadConfig, type UrmaConfig } from "./config.js";
import { EvidenceService } from "./evidence/service.js";
import { BlobStore } from "./store/blob-store.js";
import { SqliteStore } from "./store/sqlite-store.js";
import { pruneLocalVideoCopies } from "./sources/local.js";
import { LocalVideoAccess, type AskLocalAccess } from "./sources/local-access.js";
import { SafeProxy } from "./remote/egress.js";
import type { RemoteOperationContext } from "./remote/operation-context.js";

export async function openUrma(
  config: UrmaConfig = loadConfig(),
  askLocalAccess?: AskLocalAccess,
) {
  const store = await SqliteStore.open(path.join(config.dataDir, "urma.db"));
  const blobs = new BlobStore(path.join(config.dataDir, "blobs"));
  await blobs.initialize();
  await pruneLocalVideoCopies(store, blobs, config.limits.maxLocalCopyBytes);
  const safeProxy = new SafeProxy();
  const context: RemoteOperationContext = { safeProxy };
  const evidence = new EvidenceService(config, store, blobs, context, new LocalVideoAccess(config, askLocalAccess));
  let closed = false;
  return {
    config,
    store,
    blobs,
    evidence,
    remoteContext: context,
    close() {
      if (closed) return;
      closed = true;
      if ("close" in safeProxy && typeof safeProxy.close === "function") safeProxy.close();
      store.close();
    },
  };
}
