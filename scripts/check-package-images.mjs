import { readFile } from "node:fs/promises";
import path from "node:path";

export const PACKAGE_IMAGES = ["icon.png", "preview.png", "fundev-community-qr.jpg"];
const JPEG_SIGNATURE = Buffer.from([0xff, 0xd8, 0xff]);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

// Content-type gate, not a full image decoder. A .png suffix alone is insufficient.
export function assertPngSignature(bytes, name) {
  if (bytes.length < PNG_SIGNATURE.length || !bytes.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error(`${name}: expected PNG bytes matching the .png extension; convert the image instead of renaming it`);
  }
}

export async function validatePackageImages(rootDir) {
  await Promise.all(PACKAGE_IMAGES.map(async (name) => {
    const bytes = await readFile(path.join(rootDir, name));
    if (name.endsWith(".jpg")) {
      if (!bytes.subarray(0, JPEG_SIGNATURE.length).equals(JPEG_SIGNATURE)) {
        throw new Error(`${name}: expected JPEG bytes matching the .jpg extension`);
      }
    } else {
      assertPngSignature(bytes, name);
    }
  }));
}
