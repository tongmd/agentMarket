import { statSync, writeFileSync } from "node:fs";

// The static asset binding can omit Content-Length even for an uncompressed MP4.
const film = new URL("../../site/film/personal-agent-market.mp4", import.meta.url);
const bytes = statSync(film).size;
writeFileSync(new URL("./film-size.json", import.meta.url), JSON.stringify({ bytes }) + "\n");
