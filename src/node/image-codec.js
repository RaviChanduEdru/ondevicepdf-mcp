/**
 * JPEG codec for Node checks of src/utils/compressImages.js.
 *
 * The browser uses canvas (src/utils/imageCodecBrowser.js); Node has no
 * canvas, so this implements the same two-method contract with jpeg-js, a
 * small pure-JavaScript codec. Everything else, including resampling, lives in
 * the shared engine, so both environments run the same pixel math.
 *
 * Contract:
 *   decodeJpeg(bytes, channels) -> { data: Uint8Array (channels per pixel), width, height }
 *   encodeJpeg({ data, width, height, channels }, quality 0..1) -> Uint8Array
 */

import jpeg from 'jpeg-js';

export const nodeImageCodec = {
  async decodeJpeg(bytes, channels) {
    const img = jpeg.decode(Buffer.from(bytes), { useTArray: true, formatAsRGBA: true, maxMemoryUsageInMB: 2048, maxResolutionInMP: 400 });
    const pixels = img.width * img.height;
    const out = new Uint8Array(pixels * channels);
    for (let i = 0, j = 0; i < pixels; i += 1, j += 4) {
      if (channels === 1) {
        out[i] = img.data[j]; // a gray JPEG decodes to R = G = B
      } else {
        out[i * 3] = img.data[j];
        out[i * 3 + 1] = img.data[j + 1];
        out[i * 3 + 2] = img.data[j + 2];
      }
    }
    return { data: out, width: img.width, height: img.height };
  },

  async encodeJpeg({ data, width, height, channels }, quality) {
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; j < rgba.length; i += 1, j += 4) {
      if (channels === 1) {
        rgba[j] = rgba[j + 1] = rgba[j + 2] = data[i];
      } else {
        rgba[j] = data[i * 3];
        rgba[j + 1] = data[i * 3 + 1];
        rgba[j + 2] = data[i * 3 + 2];
      }
      rgba[j + 3] = 255;
    }
    return new Uint8Array(jpeg.encode({ data: rgba, width, height }, Math.round(quality * 100)).data);
  },
};
