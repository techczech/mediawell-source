#!/usr/bin/env node
import path from 'node:path';
import os from 'node:os';
import { runSettingsCli } from '@app-patterns/settings/node';
import { openMediaWellSettings, settingsOptions } from './mediawell-settings.mjs';
import { commandKinds, registry } from '../shared/mediawell-shell.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const version = require('../package.json').version;
const support = process.env.MEDIAWELL_SUPPORT || path.join(os.homedir(), 'Library/Application Support/Archive Search');
const [area, ...args] = process.argv.slice(2);
try {
  if (!path.isAbsolute(support)) throw new Error('MEDIAWELL_SUPPORT must be an absolute app support path.');
  if (area === '--help' || area === 'help' || area === 'content' && (!args.length || args.includes('--help'))) {
    process.stdout.write('MediaWell headless content (requires the running app):\n  content search|ask --query TEXT [--source ID] [--agent NAME] --json\n  content summarise-source --source ID [--instructions TEXT] --json\n  content summarise-selected --source ID --source ID --json\n  content results|result ID|evidence RESULT_ID EVIDENCE_ID --json\n  content cancel|resume|export RESULT_ID [--agent NAME] --json\nExports create research-exports/RESULT_ID.md in application support; existing files are refused.\nContent access uses an owner-only socket the running app opens in application support; the app keeps working without it if that cannot start safely.\nSettings: settings list|get|set|reset|changes|export|import|undo-import|rebind|reset-shortcut.\nDiscovery: commands.\n');
  } else if (area === 'content') {
    const { requestContent } = await import('./mediawell-content.mjs');
    const { parseContentArgs } = await import('./mediawell-content-cli.mjs');
    const result = await requestContent(support, parseContentArgs(args));
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (area === 'commands') {
    process.stdout.write(JSON.stringify(registry.defs.map(d => ({ id: d.id, label: d.label, ...commandKinds[d.id] }))) + '\n');
  } else if (area === 'settings') {
    const migration = await openMediaWellSettings({ support, version, watch: false });
    await migration.close();
    process.exitCode = await runSettingsCli(args, { ...settingsOptions(support, version), version, appName: 'MediaWell' }, { stdout: text => process.stdout.write(text), stderr: text => process.stderr.write(text) });
  } else { throw new Error('Use mediawell settings list|get|set|reset|changes|export|import|undo-import|rebind|reset-shortcut, or mediawell commands.'); }
} catch (error) {
  process.stderr.write(error?.code === 'MEDIAWELL_CONTENT_UNAVAILABLE'
    ? 'MediaWell content access is unavailable. Start MediaWell; if it is running, its private content endpoint could not start safely and the app reports content access as unavailable.\n'
    : 'MediaWell could not complete this command. Check --help, start the app for content access, and use a new filename for research export.\n');
  process.exitCode = 1;
}
