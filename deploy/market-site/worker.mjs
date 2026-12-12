import film from "./film-size.json" with { type: "json" };

// The native media player requests one byte range at a time, including open-ended seeks.
export function byteRange(header, size) {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header.trim());
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start <= end ? { start, end } : { unsatisfied: true };
}

// Stream only the requested portion. Await each write so slow players cannot buffer an entire film.
async function transfer(body, destination, first, last) {
  const source = body.getReader();
  const target = destination.getWriter();
  let position = 0;
  try {
    while (position <= last) {
      const { done, value } = await source.read();
      if (done) throw new Error("Unexpected end of film asset");
      const next = position + value.byteLength;
      if (next > first) {
        await target.write(value.subarray(Math.max(0, first - position), last + 1 - position));
      }
      position = next;
    }
    await target.close();
  } catch (error) {
    await target.abort(error).catch(() => {});
  } finally {
    await source.cancel().catch(() => {});
  }
}

export default {
  async fetch(request, env) {
    const asset = await env.ASSETS.fetch(request);
    if (new URL(request.url).pathname !== "/film/personal-agent-market.mp4" ||
        asset.status !== 200 || !["GET", "HEAD"].includes(request.method)) return asset;
    const size = Number(asset.headers.get("Content-Length")) || film.bytes;
    const headers = new Headers(asset.headers);
    headers.set("Content-Length", String(size));
    headers.set("Accept-Ranges", "bytes");
    const tag = request.headers.get("If-Range");
    const canSeek = !tag || tag === headers.get("ETag") || tag === headers.get("Last-Modified");
    const interval = request.method === "GET" && canSeek && byteRange(request.headers.get("Range") || "", size);
    if (!interval) return new Response(asset.body, { headers });
    if (interval.unsatisfied) {
      await asset.body.cancel();
      return new Response(null, { status: 416, headers: {
        "Accept-Ranges": "bytes", "Content-Range": "bytes */" + size
      } });
    }
    const { start, end } = interval;
    const length = end - start + 1;
    headers.set("Content-Range", "bytes " + start + "-" + end + "/" + size);
    headers.set("Content-Length", String(length));
    const { readable, writable } = new FixedLengthStream(length);
    void transfer(asset.body, writable, start, end);
    return new Response(readable, { status: 206, headers });
  },
};
