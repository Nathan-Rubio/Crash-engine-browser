// Texture pages (TPAG): a 64 KB chunk is 256 x 128 halfwords of VRAM, 512 bytes per row.

export const PAGE_WIDTH = 1024;
export const PAGE_HEIGHT = 128;

/** Raw view of a page as 4-bit texels in grey. Palettes are chosen per polygon, so a page alone has no colours. */
export function pagePreview(page: Uint8Array): ImageData {
  const image = new ImageData(PAGE_WIDTH, PAGE_HEIGHT);
  const px = new Uint32Array(image.data.buffer);
  for (let i = 0; i < page.length; i++) {
    px[2 * i] = 0xff000000 | ((page[i] & 15) * 0x111111);
    px[2 * i + 1] = 0xff000000 | ((page[i] >> 4) * 0x111111);
  }
  return image;
}
