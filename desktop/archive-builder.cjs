'use strict';

module.exports = {
  appId: 'uk.org.mediawell.desktop',
  productName: 'MultiWell',
  electronVersion: '44.9.1',
  electronDist: 'node_modules/electron/dist',
  asar: true,
  npmRebuild: false,
  nodeGypRebuild: false,
  directories: { output: 'desktop/release', buildResources: 'desktop/packaging' },
  artifactName: 'MediaWell-${version}-${arch}.${ext}',
  files: [
    'package.json', 'shared/mediawell-shell.mjs', 'shared/mediawell-registration.mjs', 'shared/mediawell-tasks.mjs', 'shared/document-read.mjs', 'shared/document-html.mjs',
    'node_modules/@app-patterns/{commands,settings,settings-electron,settings-react}/**/*',
    // The CLI's document verbs; the window's copy of PDF.js is inside web/dist. Its optional native canvas is not used.
    'node_modules/pdfjs-dist/{package.json,LICENSE,legacy/build/pdf.mjs,legacy/build/pdf.worker.mjs,cmaps/*,wasm/*,iccs/*}', '!node_modules/@napi-rs/**',
    // The one HTML sanitiser (sanitize-html 2.18.1) and everything it loads, for the CLI's reading of HTML and Word text.
    'node_modules/{sanitize-html,htmlparser2,domelementtype,domhandler,domutils,dom-serializer,entities,escape-string-regexp,is-plain-object,launder,dayjs,parse-srcset,postcss,nanoid,picocolors,source-map-js}/**/*',
    'desktop/mediawell-cli.mjs', 'desktop/document-cli.mjs', 'desktop/mediawell-credentials.mjs', 'desktop/mediawell-settings.mjs',
    'desktop/mediawell-settings-broker.mjs', 'desktop/mediawell-shell.mjs',
    'desktop/mediawell-content.mjs', 'desktop/mediawell-content-cli.mjs', 'desktop/mediawell-research.cjs', 'desktop/mediawell-browse.mjs', 'desktop/mediawell-vaults.mjs', 'desktop/mediawell-kept-copies.mjs', 'desktop/mediawell-tasks.mjs', 'desktop/mediawell-page-xml.mjs', 'desktop/mediawell-model-keys.mjs', 'desktop/mediawell-vault-lock.mjs', 'desktop/mediawell-workspaces.mjs',
    'desktop/mediawell-teaching.mjs', 'desktop/mediawell-teaching-files.mjs',
    'desktop/mediawell-migration.mjs', 'desktop/mediawell-migration-files.mjs', 'desktop/mediawell-support.cjs', 'desktop/mediawell-lease.cjs',
    'desktop/mediawell-runtime-environments.cjs', 'desktop/mediawell-native-identity.cjs', 'desktop/mediawell-runtime-preparation.cjs', 'desktop/mediawell-runtime-owned-files.cjs', 'desktop/mediawell-runtime-host.cjs',
    'desktop/mediawell-runtime-planner.cjs', 'desktop/mediawell-runtime-inventory.cjs', 'desktop/mediawell-runtime-setup.mjs',
    'desktop/archive-polyscriptor.cjs', 'desktop/mediawell-transkribus.mjs',
    'desktop/dist/settings.html', 'desktop/dist/mediawell-settings-preload.cjs',
    'desktop/dist/mediawell-settings-window.js', 'desktop/dist/mediawell-settings-window.css',
    'desktop/archive-main.cjs', 'desktop/archive-preload.cjs', 'desktop/archive-atomic-file.cjs',
    'desktop/archive-runtime.cjs', 'desktop/archive-security.cjs', 'desktop/archive-smoke.cjs',
    'desktop/mediawell-task-bridge-contract.json',
    'desktop/archive-preferences.cjs', 'desktop/archive-renderer.cjs', 'desktop/archive-media.cjs',
    'desktop/mediawell-smoke-journeys.cjs', 'desktop/mediawell-smoke-models.cjs', 'desktop/mediawell-smoke-runtime-setup.cjs',
    'desktop/archive-bootstrap.html', 'desktop/archive-bootstrap.css', 'desktop/archive-bootstrap.js', 'desktop/mediawell-mark.png',
  ],
  extraResources: [
    { from: 'vendor/app-patterns/manifest-mediawell-app-patterns.json', to: 'archive-licences/manifest-mediawell-app-patterns.json' },
    { from: 'desktop/resources/runtime', to: 'runtime', filter: ['**/*', '!**/__pycache__/**', '!**/*.pyc', '!**/.DS_Store'] },
    { from: 'desktop/resources/engine', to: 'engine', filter: ['rag_worker/**/*.py', 'web/dist/**/*', 'requirements-desktop.txt', 'runtime-catalogue-mediawell.json', 'release-mediawell.json', 'LICENSE*', 'licences/**/*', 'licenses/**/*'] },
    // Synthetic, self-authored CC0 teaching seed: explicit names only, never private media.
    { from: 'desktop/teaching-example', to: 'teaching-example', filter: ['manifest-teaching-example.json', 'README.md', 'synthetic-harbour-briefing.m4a', 'synthetic-lighthouse-walkthrough.mp4', 'synthetic-harbour-map.png'] },
    // Public-domain newspaper photographs (Europeana Newspapers, Public Domain Mark 1.0): the second example vault. Only its manifest, README and pictures.
    { from: 'desktop/newspaper-example', to: 'newspaper-example', filter: ['manifest-newspaper-example.json', 'README.md', '*.jpg', '*.png'] },
    { from: 'desktop/packaging', to: 'archive-licences', filter: ['notice-archive-desktop.md', 'electron-LICENSE', 'electron-LICENSES.chromium.html', 'report-archive-dependencies.json', 'provenance-mediawell-icon.json'] },
  ],
  beforePack: require('./tools/check-archive-package.cjs').beforePack,
  mac: {
    category: 'public.app-category.productivity',
    identity: '-',
    hardenedRuntime: false,
    notarize: false,
    minimumSystemVersion: '14.0',
    icon: 'desktop/packaging/icon.icns',
    target: [{ target: 'zip', arch: ['arm64'] }, { target: 'dmg', arch: ['arm64'] }],
    extendInfo: {
      NSHumanReadableCopyright: 'MultiWell private preview. Ad-hoc signed; not notarised.',
      NSHighResolutionCapable: true,
    },
  },
  dmg: { title: 'MultiWell ${version} Preview', sign: false },
};
