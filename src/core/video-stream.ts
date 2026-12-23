/** Cover art and thumbnails are listed as video streams too; they are not the video. */
export function isMovingPicture(stream: Record<string, unknown>): boolean {
  if (stream.codec_type !== "video") return false;
  const disposition = stream.disposition as Record<string, unknown> | undefined;
  return disposition?.attached_pic !== 1;
}

export function primaryVideoStream(
  streams: readonly Record<string, unknown>[],
): Record<string, unknown> | undefined {
  return streams.find(isMovingPicture);
}
