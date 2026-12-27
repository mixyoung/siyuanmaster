import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { assertPngSignature, validatePackageImages } from "../scripts/check-package-images.mjs";

const png = Buffer.from("89504e470d0a1a0a", "hex");
const jpeg = Buffer.from("ffd8ffe000104a464946", "hex");
const dirs: string[] = [];
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });

async function fixture() {
  const dir = await mkdtemp(path.join(tmpdir(), "siyuan-images-"));
  dirs.push(dir);
  for (const name of ["icon.png", "preview.png"]) await writeFile(path.join(dir, name), png);
  await writeFile(path.join(dir, "fundev-community-qr.jpg"), jpeg);
  return dir;
}

describe("package image format gate", () => {
  it("accepts the PNG signature", () => expect(() => assertPngSignature(png, "preview.png")).not.toThrow());
  it.each([Buffer.alloc(0), png.subarray(0, 7), jpeg, Buffer.from("not a png image")])("rejects empty, truncated, JPEG or unknown signatures", (bytes) => expect(() => assertPngSignature(bytes, "preview.png")).toThrow(/preview.png.*expected PNG/));
  it("accepts the PNG artwork and JPEG community codes", async () => { await expect(validatePackageImages(await fixture())).resolves.toBeUndefined(); });
  it.each(["icon.png", "preview.png"])("rejects JPEG bytes renamed to %s", async (name) => {
    const dir = await fixture(); await writeFile(path.join(dir, name), jpeg);
    await expect(validatePackageImages(dir)).rejects.toThrow(new RegExp(`${name}.*expected PNG`));
  });
  it.each([png, jpeg.subarray(0, 2), Buffer.alloc(0)])("rejects an invalid community JPEG", async (bytes) => {
    const dir = await fixture();
    await writeFile(path.join(dir, "fundev-community-qr.jpg"), bytes);
    await expect(validatePackageImages(dir)).rejects.toThrow(/fundev-community-qr.jpg.*expected JPEG/);
  });
  it("rejects a missing preview", async () => {
    const dir = await fixture(); await rm(path.join(dir, "preview.png"));
    await expect(validatePackageImages(dir)).rejects.toThrow(/ENOENT/);
  });
  it("validates the actual repository images", async () => {
    await expect(validatePackageImages(root)).resolves.toBeUndefined();
  });
});

describe("marketplace pages in the built plugin", () => {
  it.each([["default", ".md"], ["zh-CN", ".zh-CN.md"]])("ships the %s page and its local QR image", async (locale, suffix) => {
    const dist = path.join(root, "dist");
    const manifest = JSON.parse(await readFile(path.join(dist, "plugin.json"), "utf8"));
    const page = await readFile(path.join(dist, manifest.readme[locale]), "utf8");
    expect(page).toBe(await readFile(path.join(root, "BAZAAR" + suffix), "utf8"));
    const image = "fundev-community-qr.jpg";
    expect(page).toContain(`](./${image})`);
    expect((await readFile(path.join(dist, image))).equals(await readFile(path.join(root, image)))).toBe(true);
  });
});
