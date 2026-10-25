'use strict';

module.exports = {
  appId: 'uk.org.archive-search.desktop',
  productName: 'Archive Search',
  electronVersion: '44.7.2',
  electronDist: 'node_modules/electron/dist',
  asar: true,
  npmRebuild: false,
  nodeGypRebuild: false,
  directories: { output: 'desktop/release', buildResources: 'desktop/packaging' },
  artifactName: 'Archive-Search-${version}-${arch}.${ext}',
  files: [
    'package.json', 'shared/mediawell-shell.mjs',
    'node_modules/@app-patterns/{commands,settings,settings-electron,settings-react}/**/*',
    'desktop/mediawell-cli.mjs', 'desktop/mediawell-credentials.mjs', 'desktop/mediawell-settings.mjs',
    'desktop/mediawell-settings-broker.mjs', 'desktop/mediawell-shell.mjs',
    'desktop/mediawell-content.mjs', 'desktop/mediawell-content-cli.mjs', 'desktop/mediawell-research.cjs',
    'desktop/mediawell-teaching.mjs', 'desktop/mediawell-teaching-files.mjs',
    'desktop/dist/settings.html', 'desktop/dist/mediawell-settings-preload.cjs',
    'desktop/dist/mediawell-settings-window.js', 'desktop/dist/mediawell-settings-window.css',
    'desktop/archive-main.cjs', 'desktop/archive-preload.cjs',
    'desktop/archive-runtime.cjs', 'desktop/archive-security.cjs', 'desktop/archive-smoke.cjs',
    'desktop/archive-preferences.cjs', 'desktop/archive-renderer.cjs', 'desktop/archive-media.cjs',
    'desktop/archive-bootstrap.html', 'desktop/archive-bootstrap.css', 'desktop/archive-bootstrap.js',
  ],
  extraResources: [
    { from: 'vendor/app-patterns/manifest-mediawell-app-patterns.json', to: 'archive-licences/manifest-mediawell-app-patterns.json' },
    { from: 'desktop/resources/runtime', to: 'runtime', filter: ['**/*', '!**/__pycache__/**', '!**/*.pyc', '!**/.DS_Store'] },
    { from: 'desktop/resources/engine', to: 'engine', filter: ['rag_worker/**/*.py', 'web/dist/**/*', 'requirements-desktop.txt', 'release-archive-search.json', 'LICENSE*', 'licences/**/*', 'licenses/**/*'] },
    // Synthetic, self-authored CC0 teaching seed: explicit names only, never private media.
    { from: 'desktop/teaching-example', to: 'teaching-example', filter: ['manifest-teaching-example.json', 'README.md', 'synthetic-harbour-briefing.m4a', 'synthetic-lighthouse-walkthrough.mp4', 'synthetic-harbour-map.png'] },
    { from: 'desktop/packaging', to: 'archive-licences', filter: ['notice-archive-desktop.md', 'electron-LICENSE', 'electron-LICENSES.chromium.html', 'report-archive-dependencies.json'] },
  ],
  beforePack: require('./tools/check-archive-package.cjs').beforePack,
  mac: {
    category: 'public.app-category.productivity',
    identity: '-',
    hardenedRuntime: false,
    notarize: false,
    minimumSystemVersion: '14.0',
    target: [{ target: 'zip', arch: ['arm64'] }, { target: 'dmg', arch: ['arm64'] }],
    extendInfo: {
      NSHumanReadableCopyright: 'Archive Search preview. Ad-hoc signed; not notarised.',
      NSHighResolutionCapable: true,
    },
  },
  dmg: { title: 'Archive Search 0.2.0 Preview', sign: false },
};
