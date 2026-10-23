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
  if (area === 'commands') {
    process.stdout.write(JSON.stringify(registry.defs.map(d => ({ id: d.id, label: d.label, ...commandKinds[d.id] }))) + '\n');
  } else if (area === 'settings') {
    const migration = await openMediaWellSettings({ support, version, watch: false });
    await migration.close();
    process.exitCode = await runSettingsCli(args, { ...settingsOptions(support, version), version, appName: 'MediaWell' }, { stdout: text => process.stdout.write(text), stderr: text => process.stderr.write(text) });
  } else { throw new Error('Use mediawell settings list|get|set|reset|changes|export|import|undo-import|rebind|reset-shortcut, or mediawell commands.'); }
} catch { process.stderr.write('MediaWell settings could not be opened. Check the command and application support folder.\n'); process.exitCode = 1; }
