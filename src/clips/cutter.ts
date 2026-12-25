import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export interface Track {
  audio: Uint8Array;
  // when this track starts, in seconds from the start of the session
  offsetSeconds: number;
}

export interface ClipCutter {
  // mixes every speaker's track into one Ogg/Opus file covering [start, end) of the session
  cut(tracks: Track[], startSeconds: number, endSeconds: number): Promise<Uint8Array>;
}

// Each person's audio is its own file that starts when they joined, so every track is delayed
// by its offset, the tracks are mixed, and the window is trimmed out of the mix.
export class FfmpegClipCutter implements ClipCutter {
  async cut(tracks: Track[], startSeconds: number, endSeconds: number): Promise<Uint8Array> {
    if (tracks.length === 0) throw new Error("no audio tracks to cut");
    const dir = await mkdtemp(path.join(tmpdir(), "clip-"));
    try {
      const inputs: string[] = [];
      for (const [i, t] of tracks.entries()) {
        const file = path.join(dir, `in-${i}.ogg`);
        await writeFile(file, t.audio);
        inputs.push("-i", file);
      }
      const delayed = tracks.map((t, i) => {
        const ms = Math.max(0, Math.round(t.offsetSeconds * 1000));
        return `[${i}:a]adelay=${ms}:all=1[d${i}]`;
      });
      const mix = `${tracks.map((_, i) => `[d${i}]`).join("")}amix=inputs=${tracks.length}:normalize=0,atrim=start=${startSeconds}:end=${endSeconds},asetpts=PTS-STARTPTS[out]`;
      const output = path.join(dir, "clip.ogg");
      await run("ffmpeg", [
        "-loglevel", "error", ...inputs,
        "-filter_complex", [...delayed, mix].join(";"),
        "-map", "[out]", "-c:a", "libopus", "-b:a", "48k", output,
      ]);
      return await readFile(output);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
