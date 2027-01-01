// Real Electron main-process decoder. No window, account, model or project I/O.
const { appendFileSync, writeFileSync, writeSync } = require('node:fs');
const trace = (stage) => {
  if (!process.env.CLOSURE_NATIVE_DECODE_TRACE) return;
  try {
    appendFileSync(process.env.CLOSURE_NATIVE_DECODE_TRACE, `${stage}\n`, 'utf8');
  } catch {
    // Best-effort diagnostics only.
  }
};
trace('entry');
const { nativeImage, app } = require('electron');
trace('electron-required');
process.on('uncaughtException', (error) => {
  trace(`uncaughtException:${error instanceof Error ? error.message : String(error)}`);
  try {
    writeSync(2, String(error));
  } catch {
    // Best-effort stderr reporting.
  }
  app.exit(1);
});
process.on('unhandledRejection', (error) => {
  trace(`unhandledRejection:${error instanceof Error ? error.message : String(error)}`);
  try {
    writeSync(2, String(error));
  } catch {
    // Best-effort stderr reporting.
  }
  app.exit(1);
});
if (process.env.CLOSURE_NATIVE_DECODE_PROFILE) {
  app.setPath('userData', process.env.CLOSURE_NATIVE_DECODE_PROFILE);
  app.setPath('sessionData', process.env.CLOSURE_NATIVE_DECODE_PROFILE);
}
if (process.platform !== 'win32') app.disableHardwareAcceleration();
trace('paths-set');
app.whenReady().then(() => {
  trace('ready');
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
    trace('done');
    app.exit(0);
  } catch (error) {
    trace(`error:${error instanceof Error ? error.message : String(error)}`);
    try {
      writeSync(2, String(error));
    } catch {
      // Best-effort stderr reporting.
    }
    app.exit(1);
  }
});
