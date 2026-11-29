import type { CandidateKey, SourceRef } from "../core/ids.js";
import type { SnapshotRef } from "../core/model.js";

/**
 * Delivery URLs may contain short-lived credentials. Keep leases in process memory;
 * do not persist or expose them in logs, MCP responses, or snapshot descriptors
 */
export type RemoteAcquisitionLease = Readonly<{
  snapshotRef: SnapshotRef;
  candidateKey: CandidateKey;
  sourceRef: SourceRef;
  formatId: string;
  deliveryUrl: string;
  /**
   * Segments are authorized only by the playlist's own query string (yt-dlp's
   * extra_param_to_segment_url), which yt-dlp cannot apply to a partial download
   */
  segmentQuery?: boolean;
  expiresAtMs: number;
}>;
