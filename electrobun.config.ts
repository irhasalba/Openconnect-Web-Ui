import type { ElectrobunConfig } from 'electrobun';

export default {
  app: {
    name: 'GP Connect',
    identifier: 'id.gpconnect.desktop',
    version: '2.0.0',
  },
  build: {
    bun: {
      entrypoint: 'src/bun/index.ts',
    },
    views: {
      mainview: {
        entrypoint: 'src/mainview/app.ts',
      },
    },
    copy: {
      'src/mainview/index.html': 'views/mainview/index.html',
      'src/mainview/style.css': 'views/mainview/style.css',
      'assets/': 'views/assets',
    },
    linux: {
      bundleCEF: false,
      icon: 'assets/icon.png',
    },
  },
  runtime: {
    exitOnLastWindowClosed: false,
    rpcTransport: 'native',
  },
} satisfies ElectrobunConfig;
