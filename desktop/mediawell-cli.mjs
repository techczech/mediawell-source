#!/usr/bin/env node
import os from 'node:os';
import { runSettingsCli } from '@app-patterns/settings/node';
import { openMediaWellSettings, settingsOptions } from './mediawell-settings.mjs';
import { commandKinds, registry } from '../shared/mediawell-shell.mjs';
import { cliSupport } from './mediawell-migration.mjs';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const version = require('../package.json').version;
const [area, ...args] = process.argv.slice(2);
// The app's own folder (or an explicit absolute MEDIAWELL_SUPPORT); never Archive Search's.
// Resolved only by commands that use it, so help and discovery read no app data.
const supportFolder = () => cliSupport(process.env, os.homedir());
try {
  if (area === '--help' || area === 'help' || area === 'content' && (!args.length || args.includes('--help'))) {
    process.stdout.write('MultiWell headless content (requires the running app):\n  content search|ask --query TEXT [--source ID] [--agent NAME] --json\n  content summarise-source --source ID [--instructions TEXT] --json\n  content summarise-selected --source ID --source ID --json\n  content results|result ID|evidence RESULT_ID EVIDENCE_ID --json\n  content cancel|resume|export RESULT_ID [--agent NAME] --json\nExports create research-exports/RESULT_ID.md in application support (research-exports/example/ for the teaching example); existing files are refused.\nLibrary and processing (same operations as the app window; every verb accepts --agent NAME and --json):\n  content library [--media-kind audio|video|image]\n  content coverage [--mode text|frame|combined] [--media-kind KIND] [--source ID]\n  content source ID | content passages ID   (catalogue metadata only; no media playback)\n  content import-analyse --path ABSOLUTE_PATH [--path ...]   (read-only metadata and destination space)\n  content import-preview --path ABSOLUTE_PATH [--path ...]   (up to 32 files, folders or ZIPs; review only)\n  content import-confirm CONFIRMATION_ID | content import-cancel CONFIRMATION_ID\n    Adding to the library needs the confirmation from that preview, in the same running library.\n  content process start|pause|resume|reindex | content processing-state\n  content model-download embedding|transcription|generation --accept-licence LICENCE | content model-cancel MODEL_ID\nProcessing setup (local packages beside the open library; models still need their licence in Models):\n  content runtime-setup state | inspect --role embedding|transcription|generation [--role ...]\n  content runtime-setup recheck PLAN | begin PLAN --review REVIEW [--acknowledge CODE ...]\n  content runtime-setup pause|resume|cancel|discard|activate JOB   (activate waits for an idle engine)\nFolder browsing (read-only; originals are never copied, renamed or imported):\n  content browse open --path ABSOLUTE_FOLDER   (grants this running app read-only browsing of one real folder)\n  content browse state|stop|resume|close LOCATION | content browse list LOCATION [--cursor CURSOR] [--limit 1-250]\n  content browse inspect|preview|text LOCATION ITEM --revision REVISION   (preview: JPEG up to 512 KiB; text: UTF-8 up to 512 KiB)\n  content browse read LOCATION ITEM --revision REVISION --offset N --length N   (supported media, PDFs, text, Markdown and HTML, at most 1 MiB per request)\n    Identifiers come from browse open and list; restarting MultiWell or switching its library revokes them.\n  content browse associate-text LOCATION ITEM --revision R --text-location L --text-item I --text-revision R --confirm yes\n    Links one plain-text file (.txt, .md, .vtt, .srt) you choose to that source for this session; nothing is matched by name and the link is not remembered.\n  content browse association|associated-text|unlink-text LOCATION ITEM --revision REVISION\n  content browse remember LOCATION [--workspace WORKSPACE] [--view JSON]\n    Repeat with --workspace until inventoryNextOffset is null; a partial save is retained.\n  content browse workspaces [--offset N] [--limit 1-100]\n  content browse workspace WORKSPACE [--offset N] [--limit 1-250] [--generation GENERATION]\n  content browse save-view WORKSPACE --view JSON\n  content browse workspace-preview WORKSPACE ITEM [--location LOCATION]\n    Without --location, returns only an integrity-checked saved JPEG. With a fresh granted location, explicitly prepares this one preview.\n  content browse relink WORKSPACE --path ABSOLUTE_FOLDER\n  content browse recover WORKSPACE --location LOCATION [--offset N] [--limit 1-250]\n    Relink grants one newly chosen root. Page its discovery before recovering all saved rows. Unmatched sources remain offline.\nDocuments (PDF, plain text, Markdown, HTML, RTF, DOC, DOCX and ODT in a browsed folder; read-only and local):\n  content document page|text LOCATION ITEM --revision REVISION [--page N] [--password-stdin]\n    page: size, whether it has words, whether the file is a scan (PDFs); text and the other formats are one page. text: the words of that page; for an old text encoding the answer says it was guessed. A PDF password is read from stdin, never from an argument, and is not saved.\nGet started and the synthetic teaching example:\n  content teaching state|open|remove|hide|show | content teaching tried import|models|process|retrieve|research|commands\nContent access uses an owner-only socket the running app opens in application support; the app keeps working without it if that cannot start safely.\nSettings: settings list|get|set|reset|changes|export|import|undo-import|rebind|reset-shortcut.\nDiscovery: commands.\nVaults:\n  vault lock-local-only VAULT_ID --app-is-closed\n    Holds this vault Local only for good: nothing from it can be sent to an external model. There is no undo. Quit MultiWell first.\n');
  } else if (area === 'content' && args[0] === 'document') {
    const { requestContent } = await import('./mediawell-content.mjs');
    const { runDocument } = await import('./document-cli.mjs');
    const support = await supportFolder();
    process.stdout.write(JSON.stringify(await runDocument(args.slice(1), { request: input => requestContent(support, input) })) + '\n');
  } else if (area === 'content') {
    const { requestContent } = await import('./mediawell-content.mjs');
    const { parseContentArgs } = await import('./mediawell-content-cli.mjs');
    const result = await requestContent(await supportFolder(), parseContentArgs(args));
    process.stdout.write(JSON.stringify(result) + '\n');
  } else if (area === 'commands') {
    process.stdout.write(JSON.stringify(registry.defs.map(d => ({ id: d.id, label: d.label, ...commandKinds[d.id] }))) + '\n');
  } else if (area === 'settings') {
    const support = await supportFolder();
    const migration = await openMediaWellSettings({ support, version, watch: false });
    await migration.close();
    process.exitCode = await runSettingsCli(args, { ...settingsOptions(support, version), version, appName: 'MultiWell' }, { stdout: text => process.stdout.write(text), stderr: text => process.stderr.write(text) });
  } else if (area === 'vault' && args[0] === 'lock-local-only') {
    const { lockVault } = await import('./mediawell-vault-lock.mjs');
    process.stdout.write(JSON.stringify(await lockVault(await supportFolder(), args.slice(1))) + '\n');
  } else { throw new Error('Use mediawell settings list|get|set|reset|changes|export|import|undo-import|rebind|reset-shortcut, or mediawell commands.'); }
} catch (error) {
  process.stderr.write(error?.code === 'MEDIAWELL_MIGRATION_PENDING' ? error.message + '\n'
    : /^MEDIAWELL_SUPPORT must/.test(error?.message) ? error.message + '\n'
    : error?.code === 'MEDIAWELL_VAULT_LOCK' ? error.message + '\n'
    : error?.code === 'MEDIAWELL_CONTENT_UNAVAILABLE'
    ? 'MultiWell content access is unavailable. Start MultiWell; if it is running, its private content endpoint could not start safely and the app reports content access as unavailable.\n'
    : error?.code === 'MEDIAWELL_CONTENT_REFUSED' ? 'MultiWell refused this command: ' + error.message + '\n'
    : error?.code === 'MEDIAWELL_CONTENT_TIMEOUT' ? 'MultiWell did not answer in time. ' + error.message + '\n'
    : 'MultiWell could not complete this command. Check --help, start the app for content access, and use a new filename for research export.\n');
  process.exitCode = 1;
}
