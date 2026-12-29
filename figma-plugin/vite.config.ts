import { defineConfig } from 'vite';
import { resolve } from 'path';

export default defineConfig({
  root: resolve(__dirname, 'src'),
  build: {
    outDir: resolve(__dirname, 'dist'),
    emptyOutDir: true,
    rollupOptions: {
      input: {
        code: resolve(__dirname, 'src/code.ts'),
        ui: resolve(__dirname, 'src/ui.html'),
      },
      output: {
        entryFileNames: ({ name }) => name === 'code' ? 'code.js' : `${name}.js`,
        assetFileNames: '[name].[ext]',
      },
    },
  },
});
