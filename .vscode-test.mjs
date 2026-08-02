import { defineConfig } from '@vscode/test-cli';

export default defineConfig({
  files: 'out/test/**/*.test.js',
  mocha: {
    timeout: 30_000,
    ui: 'tdd'
  },
  launchArgs: ['--disable-extensions']
});
