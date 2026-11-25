'use strict';
// Release builds: the development config, signed with Developer ID under the hardened
// runtime so the package can be notarised. electron-builder's default entitlements apply
// (JIT, unsigned executable memory, library validation off: the bundled Python loads
// wheels prepared on the user's Mac). Notarisation and stapling run after packaging.
//   electron-builder --config desktop/archive-builder-release.cjs --mac dir --arm64 --publish never
const base = require('./archive-builder.cjs');

module.exports = {
  ...base,
  // Fail rather than ship unsigned when the Developer ID certificate is missing.
  forceCodeSigning: true,
  mac: {
    ...base.mac,
    identity: process.env.MULTIWELL_SIGNING_IDENTITY || undefined,
    type: 'distribution',
    hardenedRuntime: true,
    gatekeeperAssess: false,
    notarize: false,
    extendInfo: { ...base.mac.extendInfo, NSHumanReadableCopyright: 'MultiWell preview. Developer ID signed.' },
  },
};
