// F1 DEV 样板 renderer 专用构建配置（task-local，产物只进 F1 evidence）。
// 裸 vite build 缺 @desktop-ui alias（electron.vite.config.ts renderer 段专属），
// 2026-09-29 closeout 重建样板用；用法（shell/ 下）：
//   npx vite build --config vite.sample.config.mts --mode development
import react from '@vitejs/plugin-react';
import path from 'node:path';

const desktopUiSrc = path.resolve(__dirname, '../ui/src');

export default {
  root: path.resolve(__dirname, 'renderer'),
  plugins: [react()],
  build: {
    outDir:
      process.env.CLOSURE_SAMPLE_RENDERER_OUT_DIR ||
      path.resolve(__dirname, '../../../../tmp-profiles/local-sample-renderer'),
    emptyOutDir: true,
    rollupOptions: {
      input: path.resolve(__dirname, 'renderer/index.html'),
    },
  },
  resolve: {
    alias: {
      '@desktop-ui': desktopUiSrc,
    },
  },
};
