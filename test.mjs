import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { parseYouTubeId, formatTime, randomRoomCode, thumbUrl } = require("./app.js");

// parseYouTubeId cases
assert.equal(parseYouTubeId("https://www.youtube.com/watch?v=dQw4w9WgXcQ"), "dQw4w9WgXcQ");
assert.equal(parseYouTubeId("https://youtu.be/dQw4w9WgXcQ?t=42"), "dQw4w9WgXcQ");
assert.equal(parseYouTubeId("https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RD"), "dQw4w9WgXcQ");
assert.equal(parseYouTubeId("https://www.youtube.com/shorts/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
assert.equal(parseYouTubeId("https://www.youtube.com/live/dQw4w9WgXcQ"), "dQw4w9WgXcQ");
assert.equal(parseYouTubeId("dQw4w9WgXcQ"), "dQw4w9WgXcQ");
assert.equal(parseYouTubeId("https://example.com/watch?v=dQw4w9WgXcQ"), null);
assert.equal(parseYouTubeId("not-a-link"), null);
assert.equal(parseYouTubeId(""), null);

// formatTime cases
assert.equal(formatTime(0), "0:00");
assert.equal(formatTime(65), "1:05");
assert.equal(formatTime(600.9), "10:00");
assert.equal(formatTime(-5), "0:00");
assert.equal(formatTime(NaN), "0:00");

// randomRoomCode & thumbUrl
const code = randomRoomCode();
assert.match(code, /^[A-Z2-9]{4}$/);
assert.equal(thumbUrl("dQw4w9WgXcQ"), "https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg");

console.log("All SoundDeck unit checks passed.");
