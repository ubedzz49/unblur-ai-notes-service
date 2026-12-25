import { describe, expect, it } from "vitest";
import { Fallback, PRIMARY_COOLDOWN_MS } from "./with-fallback.js";

describe("Fallback", () => {
  it("stays on the primary while it works", async () => {
    const f = new Fallback("p", "f");
    expect(await f.run(async (x) => x)).toBe("p");
  });

  it("switches to the fallback on failure and retries the primary after the cooldown", async () => {
    let t = 0;
    const seen: string[] = [];
    const errors: unknown[] = [];
    const f = new Fallback("p", "f", (e) => errors.push(e), () => t);
    const call = async (x: string) => {
      seen.push(x);
      if (x === "p") throw new Error("429");
      return x;
    };
    expect(await f.run(call)).toBe("f");
    expect(await f.run(call)).toBe("f");
    expect(seen).toEqual(["p", "f", "f"]);
    expect(errors).toHaveLength(1);
    t += PRIMARY_COOLDOWN_MS;
    await f.run(call);
    expect(seen.slice(3)).toEqual(["p", "f"]);
  });

  it("throws the fallback's error when both fail", async () => {
    const f = new Fallback("p", "f");
    await expect(f.run(async (x) => { throw new Error(`${x} down`); })).rejects.toThrow("f down");
  });
});
