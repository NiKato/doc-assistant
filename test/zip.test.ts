import { describe, expect, it } from "vitest";
import { zip, type ZipEntry } from "../src/storage/zip";
import { unzip } from "./unzip";

const make = async (entries: ZipEntry[]) => {
  const chunks: Buffer[] = [];
  for await (const c of zip(entries)) chunks.push(c);
  return Buffer.concat(chunks);
};

describe("the zip writer", () => {
  it("gives back every file, packed or not, with names in any language", async () => {
    const noise = Buffer.from(Array.from({ length: 5000 }, (_, i) => (i * 7919 + (i >> 3) * 104729) & 255));
    const files = { "README.txt": "Hello\n".repeat(500), "čaj/ugovor žene.md": "# Čaj", "empty.txt": "", "noise.bin": noise };
    const made = await make(Object.entries(files).map(([name, content]) => ({ name, content })));
    const read = unzip(made);
    expect([...read.keys()]).toEqual(Object.keys(files));
    for (const [name, content] of Object.entries(files)) expect(read.get(name)!.equals(Buffer.from(content as string)), name).toBe(true);
    expect(made.length).toBeLessThan(6500);
  });
  it("never has two files that are one on a Mac or in Windows", async () => {
    const read = unzip(await make(["a/Plan.pdf", "a/plan.pdf", "a/plan (2).pdf", "a/PLAN.pdf", "a.b/c", "a.b/C", "a/caf\u00e9", "a/cafe\u0301"].map((name) => ({ name, content: name }))));
    const names = [...read.keys()];
    expect(new Set(names.map((n) => n.normalize("NFC").toLowerCase())).size).toBe(8);
    expect(names.slice(0, 2)).toEqual(["a/Plan.pdf", "a/plan (2).pdf"]);
    expect(names[5]).toBe("a.b/C (2)");
  });
  it("is a zip without files too", async () => {
    expect(unzip(await make([])).size).toBe(0);
  });
});
