// Real Electron main-process decoder. No window, account, model or project I/O.
const { nativeImage, app } = require('electron');
const { writeFileSync, writeSync } = require('node:fs');
if (process.env.CLOSURE_NATIVE_DECODE_PROFILE)
  app.setPath('userData', process.env.CLOSURE_NATIVE_DECODE_PROFILE);
if (process.platform !== 'win32') app.disableHardwareAcceleration();
app.whenReady().then(() => {
  try {
    const image = nativeImage.createFromBuffer(
      Buffer.from(process.env.CLOSURE_NATIVE_DECODE_BYTES, 'base64'),
    );
    const payload = JSON.stringify({ empty: image.isEmpty(), size: image.getSize() });
    if (process.env.CLOSURE_NATIVE_DECODE_OUT) {
      writeFileSync(process.env.CLOSURE_NATIVE_DECODE_OUT, payload, 'utf8');
    }
    try {
      writeSync(1, `native-image:${payload}\n`);
    } catch {
      // Windows GUI subsystem may detach fd 1 when output file is used.
    }
    app.exit(0);
  } catch (error) {
    try {
      writeSync(2, String(error));
    } catch {
      // Best-effort stderr reporting.
    }
    app.exit(1);
  }
});
