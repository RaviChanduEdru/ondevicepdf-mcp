// The website encodes JPEGs with canvas. Node has no canvas, so every caller in
// this package passes the jpeg-js codec from src/node/image-codec.js instead.
// Reaching this file means a codec was not passed, which is a bug here.
export const browserImageCodec = {
  async decodeJpeg() {
    throw new Error('No image codec passed. Use nodeImageCodec from src/node/image-codec.js.');
  },
  async encodeJpeg() {
    throw new Error('No image codec passed. Use nodeImageCodec from src/node/image-codec.js.');
  },
};
