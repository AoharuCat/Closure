// Real Electron main-process decoder. No window, account, model or project I/O.
const { nativeImage, app } = require('electron');
const { writeSync } = require('node:fs');
if (process.env.CLOSURE_NATIVE_DECODE_PROFILE)
  app.setPath('userData', process.env.CLOSURE_NATIVE_DECODE_PROFILE);
app.disableHardwareAcceleration();
app.whenReady().then(() => {
  try {
    const image = nativeImage.createFromBuffer(
      Buffer.from(process.env.CLOSURE_NATIVE_DECODE_BYTES, 'base64'),
    );
    writeSync(
      1,
      `native-image:${JSON.stringify({ empty: image.isEmpty(), size: image.getSize() })}\n`,
    );
    app.exit(0);
  } catch (error) {
    writeSync(2, String(error));
    app.exit(1);
  }
});
