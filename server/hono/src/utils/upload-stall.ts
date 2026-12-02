// Backup uploads run without a request timeout. A client that vanished
// without closing its connection would leave the route waiting for ever, and
// as a counted write that is never released (session.ts checkActiveSession,
// replacesData) it would hold every page boot back. watchUploadStall cuts such
// an upload off once the client has sent nothing for stallMs.
//
// Only the time spent waiting on the client counts: the returned stream pulls
// on demand (highWaterMark 0), so while the server works through a part of
// the backup no read is pending and no timer runs. Bytes the client sent
// meanwhile wait in the socket buffer and arrive at once on the next read.

export const BACKUP_UPLOAD_STALL_MS =
  Number(process.env.POCKETRISU_BACKUP_UPLOAD_STALL_MS) || 2 * 60 * 1000;

export function watchUploadStall(
  body: ReadableStream<Uint8Array>,
  stallMs = BACKUP_UPLOAD_STALL_MS,
): ReadableStream<Uint8Array> {
  const reader = body.getReader();
  return new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stalled = new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("Backup upload stalled")), stallMs);
        });
        try {
          const { done, value } = await Promise.race([reader.read(), stalled]);
          if (done) controller.close();
          else controller.enqueue(value);
        } catch (error) {
          reader.cancel(error).catch(() => {});
          controller.error(error);
        } finally {
          clearTimeout(timer);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    },
    { highWaterMark: 0 },
  );
}
