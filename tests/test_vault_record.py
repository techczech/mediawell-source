"""The record module: format, atomic writes, containment, proposals, rebuild.

Every test works in a fresh temporary directory; none touches real user data.
"""
import builtins
import os
from pathlib import Path
import shutil
import sys
import tempfile
import threading
import unicodedata
import unittest
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from rag_worker import vault_record as vr  # noqa: E402


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='vr-')).resolve()
        self.addCleanup(shutil.rmtree, self.tmp, True)
        self.vault = self.tmp / 'vault'
        self.vault.mkdir()
        self.store = vr.RecordStore.in_folder(self.tmp / 'records', self.vault)

    def original(self, rel, data=b'audio-bytes'):
        p = self.vault / rel
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_bytes(data)
        return p

    def new_record(self, rel='talks/a.mp3', data=b'audio-bytes', store=None):
        store = store or self.store
        self.original(rel, data)
        rec = store.create(store.identify(rel))
        store.save(rec)
        return store.load(rel)

    def rec_file(self, rel):
        return self.tmp / 'records' / (rel + '.md')

    def prop(self, **kw):
        base = dict(model='m1', instruction_version='v1', input_digest=vr.digest_of('x'))
        base.update(kw)
        return base


class FormatTests(Base):
    def test_round_trip_is_identical_and_readable_without_the_app(self):
        rec = self.new_record()
        rec.set_tags(['a', 'b']); rec.set_notes('note'); rec.set_body('Body text\n'); rec.set_work_id('w1')
        self.store.save(rec)
        first = self.rec_file('talks/a.mp3').read_bytes()
        again = self.store.load('talks/a.mp3')
        self.assertEqual((again.meta, again.body), (rec.meta, rec.body))
        self.store.save(again)
        self.assertEqual(first, self.rec_file('talks/a.mp3').read_bytes())
        text = first.decode()
        self.assertTrue(text.startswith('---\nschema_version: 1\n'))
        self.assertIn('\n---\nBody text\n', text)

    def test_hand_edits_unknown_keys_and_body_survive_a_rewrite(self):
        rec = self.new_record()
        f = self.rec_file('talks/a.mp3')
        text = f.read_text()
        text = text.replace('kind: audio\n', 'kind: audio\nmy_custom: {x: 1}\nperson:\n  tags: [hand]\n  notes: mine\n  extra: kept\n')
        f.write_text(text + 'Hand written body\nsecond line\n')
        loaded = self.store.load('talks/a.mp3')
        self.assertEqual(loaded.tags, ['hand'])
        loaded.add_tag('more')
        loaded.add_machine_revision('description', 'machine text', model='m', instruction_version='v1',
                                    input_digest='d')
        self.store.save(loaded)
        final = self.store.load('talks/a.mp3')
        self.assertEqual(final.meta['my_custom'], {'x': 1})
        self.assertEqual(final.meta['person']['extra'], 'kept')
        self.assertEqual(final.notes, 'mine')
        self.assertEqual(final.tags, ['hand', 'more'])
        self.assertEqual(final.body, 'Hand written body\nsecond line\n')

    def test_future_schema_refused_and_left_unchanged(self):
        rec = self.new_record()
        f = self.rec_file('talks/a.mp3')
        f.write_text(f.read_text().replace('schema_version: 1', 'schema_version: 99'))
        before = f.read_bytes()
        with self.assertRaises(vr.FutureSchema):
            self.store.load('talks/a.mp3')
        with self.assertRaises(vr.FutureSchema):
            self.store.save(rec)  # stale in-memory copy must not overwrite it either
        self.assertEqual(before, f.read_bytes())
        rows, problems = self.store.rebuild_all()
        self.assertEqual(rows, [])
        self.assertIn('future schema', problems[0].reason)
        self.assertEqual(before, f.read_bytes())

    def test_unsafe_yaml_tags_are_not_executed(self):
        self.new_record()
        f = self.rec_file('talks/a.mp3')
        f.write_text('---\nschema_version: 1\nx: !!python/object/apply:os.system ["true"]\n---\n')
        with self.assertRaises(vr.CorruptRecord):
            self.store.load('talks/a.mp3')

    def test_vault_files_round_trip_and_refuse_future_schema(self):
        w = self.store.load_vault_file('works')
        w.meta['entries'].append({'id': 'w1', 'title': 'Interview', 'members': [{'path': 'a.mp3'}]})
        self.store.save(w)
        again = self.store.load_vault_file('works')
        self.assertEqual(again.meta['entries'][0]['id'], 'w1')
        f = self.tmp / 'records' / '_multiwell' / 'works.md'
        f.write_text(f.read_text().replace('schema_version: 1', 'schema_version: 2'))
        before = f.read_bytes()
        future = self.store.load_vault_file('works')
        self.assertTrue(future.read_only)
        with self.assertRaises(vr.FutureSchema):
            future.set_notes('x')
        with self.assertRaises(vr.FutureSchema):
            self.store.save(future)
        self.assertEqual(before, f.read_bytes())
        with self.assertRaises(vr.RecordError):
            self.store.load_vault_file('other')


class AtomicTests(Base):
    def test_failure_at_every_step_leaves_old_or_complete_new(self):
        rec = self.new_record()
        f = self.rec_file('talks/a.mp3')
        for step in ('tmp_created', 'tmp_written', 'fsynced', 'renamed', 'dir_synced'):
            with self.subTest(step=step):
                old = f.read_bytes()
                cur = self.store.load('talks/a.mp3')
                cur.add_tag(f't-{step}')

                def boom(name, step=step):
                    if name == step:
                        raise OSError('injected crash')
                with mock.patch.object(vr, '_step', boom):
                    with self.assertRaises(OSError):
                        self.store.save(cur)
                now = f.read_bytes()
                self.assertIn(now, (old, vr._dump(cur.meta, cur.body)))
                self.store.load('talks/a.mp3')  # parses either way
                if step in ('tmp_created', 'tmp_written', 'fsynced'):
                    self.assertEqual(now, old)
                    self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])
                else:
                    self.assertNotEqual(now, old)

    def test_resumed_write_does_not_duplicate_revisions(self):
        rec = self.new_record()
        args = dict(model='m', instruction_version='v1', input_digest='d1')
        rec.add_machine_revision('description', 'one', **args)

        def boom(name):
            if name == 'fsynced':
                raise OSError('crash')
        with mock.patch.object(vr, '_step', boom):
            with self.assertRaises(OSError):
                self.store.save(rec)
        again = self.store.load('talks/a.mp3')
        self.assertIsNone(again.machine_entry('description'))
        self.assertTrue(again.add_machine_revision('description', 'one', **args))
        self.store.save(again)
        third = self.store.load('talks/a.mp3')
        self.assertFalse(third.add_machine_revision('description', 'one', **args))
        self.assertEqual(third.machine_entry('description')['earlier'], [])

    def test_stale_writer_is_refused_not_merged(self):
        self.new_record()
        a = self.store.load('talks/a.mp3'); b = self.store.load('talks/a.mp3')
        a.add_tag('from-a'); self.store.save(a)
        b.add_tag('from-b')
        with self.assertRaises(vr.ConflictError):
            self.store.save(b)
        self.assertEqual(self.store.load('talks/a.mp3').tags, ['from-a'])

    def test_hand_edit_after_load_is_not_overwritten(self):
        rec = self.new_record()
        f = self.rec_file('talks/a.mp3')
        f.write_text(f.read_text() + 'person typed this\n')
        rec.add_tag('x')
        with self.assertRaises(vr.ConflictError):
            self.store.save(rec)
        self.assertIn('person typed this', f.read_text())

    def test_concurrent_writers_lose_no_update(self):
        self.new_record()
        n = 8

        def work(i):
            while True:
                r = self.store.load('talks/a.mp3')
                r.add_tag(f'tag{i}')
                try:
                    self.store.save(r)
                    return
                except vr.ConflictError:
                    continue
        threads = [threading.Thread(target=work, args=(i,)) for i in range(n)]
        [t.start() for t in threads]; [t.join() for t in threads]
        self.assertEqual(set(self.store.load('talks/a.mp3').tags), {f'tag{i}' for i in range(n)})


class ContainmentTests(Base):
    def test_bad_relative_paths_refused(self):
        for rel in ('../x.mp3', 'a/../../x.mp3', '/abs/x.mp3', '', 'a//b.mp3', './a.mp3', '_multiwell/x.mp3'):
            with self.subTest(rel=rel):
                with self.assertRaises(vr.ContainmentError):
                    self.store.load(rel)

    def test_symlinked_folder_in_record_path_refused(self):
        outside = self.tmp / 'outside'; outside.mkdir()
        (self.tmp / 'records' / 'talks').symlink_to(outside)
        self.original('talks/a.mp3')
        ident = vr.ItemIdentity(vr.digest_of('x'), 'talks/a.mp3', 'audio', 1)
        with self.assertRaises(vr.ContainmentError):
            self.store.create(ident)
        self.assertEqual(list(outside.iterdir()), [])

    def test_symlinked_record_file_and_symlinked_original_refused(self):
        rec = self.new_record()
        f = self.rec_file('talks/a.mp3'); target = self.tmp / 'elsewhere.md'
        target.write_bytes(f.read_bytes()); f.unlink(); f.symlink_to(target)
        with self.assertRaises(vr.ContainmentError):
            self.store.load('talks/a.mp3')
        with self.assertRaises(vr.ContainmentError):
            self.store.save(rec)
        (self.vault / 'link.mp3').symlink_to(self.vault / 'talks' / 'a.mp3')
        with self.assertRaises(vr.ContainmentError):
            self.store.identify('link.mp3')

    def test_record_folder_and_vault_must_not_nest(self):
        with self.assertRaises(vr.ContainmentError):
            vr.RecordStore.in_folder(self.vault / 'records', self.vault)
        with self.assertRaises(vr.ContainmentError):
            vr.RecordStore.in_folder(self.vault, self.vault)
        with self.assertRaises(vr.ContainmentError):
            vr.RecordStore.in_folder(self.tmp, self.vault)
        self.assertFalse((self.vault / 'records').exists())

    def test_beside_needs_explicit_confirmation_and_default_never_writes_to_source(self):
        with self.assertRaises(vr.ContainmentError):
            vr.RecordStore.beside(self.vault)
        with self.assertRaises(vr.ContainmentError):
            vr.RecordStore.beside(self.vault, confirm_write_beside_original=1)
        self.new_record()
        self.assertEqual(sorted(p.name for p in (self.vault / 'talks').iterdir()), ['a.mp3'])

    def test_beside_never_writes_over_an_original(self):
        beside = vr.RecordStore.beside(self.vault, confirm_write_beside_original=True)
        self.original('notes.txt', b'plain'); self.original('notes.txt.md', b'# an original markdown item\n')
        with self.assertRaises(vr.ConflictError):
            beside.create(beside.identify('notes.txt'))
        self.assertEqual((self.vault / 'notes.txt.md').read_bytes(), b'# an original markdown item\n')

    def test_originals_are_not_changed_and_read_only_ones_work(self):
        p = self.original('ro.mp3', b'x' * 3_000_000)
        os.chmod(p, 0o444)
        st = p.stat()
        ident = self.store.identify('ro.mp3')
        self.assertEqual(ident.fingerprint, vr.digest_of(b'x' * 3_000_000))
        rec = self.store.create(ident); self.store.save(rec)
        st2 = p.stat()
        self.assertEqual((st.st_mtime_ns, st.st_size, st.st_mode), (st2.st_mtime_ns, st2.st_size, st2.st_mode))
        self.assertEqual(p.read_bytes(), b'x' * 3_000_000)


class SqlTests(Base):
    def test_sql_is_never_opened_indexed_or_given_content(self):
        sql = self.original('dump.sql', b'INSERT INTO t VALUES (1);\n')
        seen = []
        real_open = os.open

        def spy(path, *a, **k):
            seen.append(str(path))
            return real_open(path, *a, **k)
        with mock.patch.object(os, 'open', spy), mock.patch.object(builtins, 'open', side_effect=AssertionError):
            with self.assertRaises(vr.UnsupportedKind):
                self.store.identify('dump.sql')
            with self.assertRaises(vr.UnsupportedKind):
                self.store.load('dump.sql')
            with self.assertRaises(vr.UnsupportedKind):
                self.store.create(vr.ItemIdentity(vr.digest_of('x'), 'dump.sql', 'text', 1))
        self.assertNotIn('dump.sql', seen)
        # even a hand-made record for a .sql file is not indexed
        d = self.tmp / 'records'
        (d / 'dump.sql.md').write_text(f'---\nschema_version: 1\nfingerprint: {"a" * 64}\npath: dump.sql\nkind: text\n---\nINSERT\n')
        self.assertEqual(self.store.rebuild_all(), ([], []))
        self.assertEqual(sql.read_bytes(), b'INSERT INTO t VALUES (1);\n')
        self.assertIsNone(vr.kind_for('x.SQL'))


class MachineTests(Base):
    def test_machine_blocks_are_separate_and_never_touch_person_content(self):
        rec = self.new_record()
        rec.set_tags(['mine']); rec.set_notes('my note'); rec.set_body('my body')
        person = dict(rec.meta['person'])
        rec.add_machine_revision('description', 'v1 text', **self.prop())
        rec.add_machine_revision('description', 'v2 text', **self.prop(instruction_version='v2'))
        rec.propose('tags', 'x, y', **self.prop(input_digest='other'))
        self.store.save(rec)
        got = self.store.load('talks/a.mp3')
        self.assertEqual(got.meta['person'], person)
        self.assertEqual((got.notes, got.body), ('my note', 'my body'))
        entry = got.machine_entry('description')
        self.assertEqual(entry['active']['text'], 'v2 text')
        self.assertEqual([e['text'] for e in entry['earlier']], ['v1 text'])
        for key in ('model', 'instruction_version', 'input_digest', 'generated_at'):
            self.assertIn(key, entry['active'])
        self.assertNotIn('provider', entry['active'])  # local model: no provider

    def test_external_model_records_provider(self):
        rec = self.new_record()
        rec.add_machine_revision('description', 't', provider='OpenAI', **self.prop())
        self.assertEqual(rec.machine_entry('description')['active']['provider'], 'OpenAI')
        with self.assertRaises(vr.ProposalError):
            rec.add_machine_revision('description', 't2', provider='  ', **self.prop(input_digest='z'))
        pid = rec.propose('description', 'p', provider='Anthropic', **self.prop(input_digest='q'))
        rec.accept_proposal(pid)
        self.assertEqual(rec.machine_entry('description')['active']['provider'], 'Anthropic')

    def test_proposal_lifecycle_survives_reload(self):
        rec = self.new_record()
        a = rec.propose('description', 'text A', **self.prop())
        b = rec.propose('tags', 'tag list', **self.prop(input_digest='d2'))
        c = rec.propose('transcript', 'draft', **self.prop(input_digest='d3'))
        self.assertIsNone(rec.propose('description', 'text A', **self.prop()))  # duplicate
        rec.reject_proposal(b)
        rec.edit_proposal(c, 'draft, corrected')
        self.store.save(rec)
        got = self.store.load('talks/a.mp3')
        self.assertEqual({p['id']: p['state'] for p in got.proposals}, {a: 'pending', b: 'rejected', c: 'edited'})
        # rejected: not offered again for the same input and instruction, even from another model
        self.assertIsNone(got.propose('tags', 'other', **self.prop(input_digest='d2', model='m2')))
        # but a new instruction version or new input is offered
        self.assertIsNotNone(got.propose('tags', 'other', **self.prop(input_digest='d2', instruction_version='v2')))
        got.accept_proposal(a)
        got.accept_proposal(c)
        with self.assertRaises(vr.ProposalError):
            got.accept_proposal(b)
        self.assertEqual(got.machine_entry('description')['active']['text'], 'text A')
        t = got.machine_entry('transcript')['active']
        self.assertEqual((t['text'], t['proposed_text'], t['edited_by_person']), ('draft, corrected', 'draft', True))
        self.assertNotIn(a, [p['id'] for p in got.proposals])
        self.assertEqual(got.tags, [])
        # an accepted input is not proposed again
        self.assertIsNone(got.propose('description', 'again', **self.prop()))
        self.store.save(got)
        self.assertEqual([p['state'] for p in self.store.load('talks/a.mp3').proposals], ['rejected', 'pending'])


class RebuildTests(Base):
    def test_rebuild_skips_corrupt_without_touching_it_and_is_repeatable(self):
        a = self.new_record('talks/a.mp3', b'A'); a.set_work_id('w'); a.set_tags(['t']); self.store.save(a)
        b = self.new_record('talks/b.txt', b'B'); b.set_work_id('w'); self.store.save(b)
        self.new_record('c.pdf', b'C')
        bad = self.rec_file('talks/bad.mp3'); bad.write_text('---\n: : not yaml [\n---\n')
        bad2 = self.rec_file('nofront.wav'); bad2.write_text('just text, no front matter')
        before = (bad.read_bytes(), bad2.read_bytes())
        rows, problems = self.store.rebuild_all()
        self.assertEqual(sorted(r.path for r in rows), ['c.pdf', 'talks/a.mp3', 'talks/b.txt'])
        self.assertEqual(sorted(p.record for p in problems), ['nofront.wav.md', 'talks/bad.mp3.md'])
        self.assertEqual(before, (bad.read_bytes(), bad2.read_bytes()))
        self.assertEqual(self.store.rebuild_all(), (rows, problems))
        self.assertEqual([r.path for r in self.store.work('w')], ['talks/a.mp3', 'talks/b.txt'])

    def test_path_must_match_location(self):
        self.new_record('talks/a.mp3')
        shutil.copy(self.rec_file('talks/a.mp3'), self.rec_file('talks/z.mp3'))
        rows, problems = self.store.rebuild_all()
        self.assertEqual(len(rows), 1)
        self.assertIn('does not match', problems[0].reason)

    def test_same_file_works_in_record_folder_and_beside_the_original(self):
        rec = self.new_record('talks/a.mp3')
        rec.set_tags(['x']); rec.set_body('body'); self.store.save(rec)
        rec = self.store.load('talks/a.mp3')
        pid = rec.propose('description', 'p', **self.prop()); self.store.save(rec)
        want, _ = self.store.rebuild_all()
        beside = vr.RecordStore.beside(self.vault, confirm_write_beside_original=True)
        shutil.copy(self.rec_file('talks/a.mp3'), self.vault / 'talks' / 'a.mp3.md')  # a move, no conversion
        got, problems = beside.rebuild_all()
        self.assertEqual(problems, [])
        self.assertEqual([(r.fingerprint, r.path, r.tags, r.pending_proposals) for r in got],
                         [(r.fingerprint, r.path, r.tags, r.pending_proposals) for r in want])
        loaded = beside.load('talks/a.mp3'); loaded.accept_proposal(pid); beside.save(loaded)
        self.assertEqual(loaded.body, 'body')
        # the originals alongside are untouched
        self.assertEqual((self.vault / 'talks' / 'a.mp3').read_bytes(), b'audio-bytes')

    def test_matching_by_fingerprint(self):
        self.new_record('talks/a.mp3', b'AAA')
        self.assertEqual(self.store.match(self.store.identify('talks/a.mp3')).status, 'same')
        self.original('new.mp3', b'NNN')
        self.assertEqual(self.store.match(self.store.identify('new.mp3')).status, 'new')
        shutil.copy(self.vault / 'talks' / 'a.mp3', self.vault / 'copy.mp3')
        self.assertEqual(self.store.match(self.store.identify('copy.mp3')).status, 'duplicate')
        (self.vault / 'moved').mkdir()
        os.rename(self.vault / 'talks' / 'a.mp3', self.vault / 'moved' / 'a.mp3')
        os.unlink(self.vault / 'copy.mp3')
        m = self.store.match(self.store.identify('moved/a.mp3'))
        self.assertEqual((m.status, [r.path for r in m.rows]), ('moved', ['talks/a.mp3']))
        self.original('talks/a.mp3', b'CHANGED')
        c = self.store.match(self.store.identify('talks/a.mp3'))
        self.assertEqual(c.status, 'changed')
        self.assertEqual(self.store.load('talks/a.mp3').meta['fingerprint'], vr.digest_of(b'AAA'))  # not re-keyed


class ReviewFixTests(Base):
    # finding 1
    def test_save_refuses_forged_or_foreign_destinations(self):
        rec = self.new_record('talks/a.mp3')
        ident = vr.ItemIdentity(vr.digest_of('x'), '../outside.mp3', 'audio', 1)
        forged = vr.Record(('..', 'outside.mp3.md'), {'schema_version': 1, 'fingerprint': ident.fingerprint,
                                                     'path': '../outside.mp3', 'kind': 'audio'}, '', None, False)
        with self.assertRaises(vr.ContainmentError):
            self.store.save(forged)
        self.assertFalse((self.tmp / 'outside.mp3.md').exists())
        with self.assertRaises(AttributeError):
            rec.parts = ('x.mp3.md',)
        rec._parts = ('..', 'outside.mp3.md')            # tampering with the private tuple
        with self.assertRaises(vr.ContainmentError):
            self.store.save(rec)
        self.assertFalse((self.tmp / 'outside.mp3.md').exists())

    def test_vault_file_cannot_be_redirected_or_borrowed(self):
        orig = self.store.load_vault_file('works')
        orig.meta['entries'].append({'id': 'w'}); self.store.save(orig)
        before = (self.tmp / 'records' / '_multiwell' / 'works.md').read_bytes()
        forged = vr.Record(('_multiwell', '..', 'original.md'), {'schema_version': 1, 'vault_file': 'works',
                                                                 'entries': []}, '', None, False)
        with self.assertRaises(vr.ContainmentError):
            self.store.save(forged)
        owned = self.store.load_vault_file('works')
        owned._parts = ('_multiwell', '..', 'original.md')
        with self.assertRaises(vr.ContainmentError):
            self.store.save(owned)
        other = vr.RecordStore.in_folder(self.tmp / 'records2', self.vault)
        with self.assertRaises(vr.ContainmentError):
            other.save(self.store.load_vault_file('works'))   # made by a different store
        self.assertEqual(before, (self.tmp / 'records' / '_multiwell' / 'works.md').read_bytes())

    # finding 2
    def test_replaced_ancestor_of_the_root_does_not_redirect_writes(self):
        (self.tmp / 'x').mkdir()
        store = vr.RecordStore.in_folder(self.tmp / 'x' / 'records', self.vault)
        outside = self.tmp / 'outside'; (outside / 'records').mkdir(parents=True)
        os.rename(self.tmp / 'x', self.tmp / 'x-moved')
        (self.tmp / 'x').symlink_to(outside)
        self.original('talks/a.mp3')
        store.save(store.create(store.identify('talks/a.mp3')))
        self.assertEqual(list((outside / 'records').iterdir()), [])
        self.assertTrue((self.tmp / 'x-moved' / 'records' / 'talks' / 'a.mp3.md').exists())

    # finding 3
    def _editor_save_at(self, step, f, text):
        def hook(name):
            if name == step:
                f.write_text(text)
        return mock.patch.object(vr, '_step', hook)

    def test_editor_save_before_the_final_reread_is_kept(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        rec.add_tag('mine')
        with self._editor_save_at('fsynced', f, 'editor wrote this'):
            with self.assertRaises(vr.ConflictError):
                self.store.save(rec)
        self.assertEqual(f.read_text(), 'editor wrote this')
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_editor_save_during_the_swap_window_is_restored(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        rec.add_tag('mine')
        with self._editor_save_at('before_swap', f, 'editor wrote this'):
            with self.assertRaises(vr.ConflictError):
                self.store.save(rec)
        self.assertEqual(f.read_text(), 'editor wrote this')
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_new_file_created_by_someone_else_in_the_window_is_kept(self):
        self.original('talks/a.mp3')
        rec = self.store.create(self.store.identify('talks/a.mp3'))
        f = self.rec_file('talks/a.mp3')
        f.parent.mkdir(parents=True, exist_ok=True)
        with self._editor_save_at('before_swap', f, 'someone else'):
            with self.assertRaises(vr.ConflictError):
                self.store.save(rec)
        self.assertEqual(f.read_text(), 'someone else')

    # second fix round: bytes this module did not write are never deleted
    def _conflict_files(self, f):
        return sorted(p for p in f.parent.iterdir() if p.name.startswith('.mw-conflict-') and p.name.endswith('.md'))

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_failed_restoring_swap_keeps_the_editors_only_copy(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        rec.add_tag('mine')
        real = vr._renameatx
        calls = []

        def flaky(dir_fd, src, dst, flags):
            calls.append(flags)
            if len(calls) == 2 and flags == vr._RENAME_SWAP:
                raise OSError(5, 'injected failure on the restoring swap')
            return real(dir_fd, src, dst, flags)
        with self._editor_save_at('before_swap', f, 'editor wrote this'), \
                mock.patch.object(vr, '_renameatx', flaky):
            with self.assertRaises(vr.ConflictError) as ctx:
                self.store.save(rec)
        kept = self._conflict_files(f)
        self.assertEqual(len(kept), 1)
        self.assertEqual(kept[0].read_text(), 'editor wrote this')
        self.assertIn(kept[0].name, str(ctx.exception))
        self.assertIn('MultiWell', str(ctx.exception))
        self.assertIn(b'mine', f.read_bytes())            # the record holds our version
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_failed_sync_on_a_conflict_keep_is_said_in_the_error(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        rec.add_tag('mine')
        restoring, real = [], vr._fsync

        def hook(name):
            if name == 'before_swap':
                f.write_text('editor first')
            elif name == 'before_restore':
                f.write_text('editor second')
                restoring.append(1)

        def failing(fd):
            if restoring:
                raise OSError(5, 'injected')
            real(fd)
        with mock.patch.object(vr, '_step', hook), mock.patch.object(vr, '_fsync', failing):
            with self.assertRaises(vr.ConflictError) as ctx:
                self.store.save(rec)
        (kept,) = self._conflict_files(f)
        self.assertIn(kept.name, str(ctx.exception))
        self.assertIn('may not have reached the disk', str(ctx.exception))

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_second_editor_save_before_the_restoring_swap_is_kept(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        rec.add_tag('mine')

        def hook(name):
            if name == 'before_swap':
                f.write_text('editor first')
            elif name == 'before_restore':
                f.write_text('editor second')     # lands on our version, before the restore
        with mock.patch.object(vr, '_step', hook):
            with self.assertRaises(vr.ConflictError) as ctx:
                self.store.save(rec)
        self.assertEqual(f.read_text(), 'editor first')
        kept = self._conflict_files(f)
        self.assertEqual([p.read_text() for p in kept], ['editor second'])
        self.assertIn(kept[0].name, str(ctx.exception))
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])

    def test_no_exclusive_primitive_refuses_the_save_and_changes_nothing(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        before = f.read_bytes()
        rec.add_tag('mine')

        def refuse(dir_fd, src, dst, flags):
            raise OSError(vr.errno.ENOTSUP, 'not supported')
        for label, prim in (('missing', None), ('refused', refuse)):
            with self.subTest(primitive=label, file='existing'):
                with mock.patch.object(vr, '_renameatx', prim):
                    with self.assertRaises(vr.UnsafeDisk):
                        self.store.save(rec)
                self.assertEqual(f.read_bytes(), before)
                self.assertEqual([p.name for p in f.parent.iterdir() if p.name.startswith('.mw-')], [])
        self.original('talks/b.mp3')
        new = self.store.create(self.store.identify('talks/b.mp3'))
        for label, prim in (('missing', None), ('refused', refuse)):
            with self.subTest(primitive=label, file='new'):
                with mock.patch.object(vr, '_renameatx', prim):
                    with self.assertRaises(vr.UnsafeDisk):
                        self.store.save(new)
                self.assertFalse(self.rec_file('talks/b.mp3').exists())
                self.assertEqual([p.name for p in f.parent.iterdir() if p.name.startswith('.mw-')], [])

    # third fix round: nothing is deleted at save time
    def _previous_files(self, f):
        return sorted(p for p in f.parent.iterdir() if p.name.startswith('.mw-previous-'))

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_write_through_old_descriptor_after_save_survives_in_previous_file(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        old = f.read_bytes()
        rec = self.store.load('talks/a.mp3'); rec.add_tag('new')
        with open(f, 'r+b') as editor:            # the editor still holds the old record open
            self.store.save(rec)
            editor.seek(0, 2); editor.write(b'late edit'); editor.flush()
        kept = self._previous_files(f)
        self.assertEqual(len(kept), 1)
        self.assertTrue(kept[0].name.startswith('.mw-previous-a.mp3.md-') and kept[0].name.endswith('.md'))
        self.assertEqual(kept[0].read_bytes(), old + b'late edit')
        self.assertIn(b'new', f.read_bytes())
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])
        self.assertEqual([p.record for p in self.store.rebuild_all()[1]], [])   # dot-files not indexed

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_failed_save_keeps_every_version(self):
        rec = self.new_record(); f = self.rec_file('talks/a.mp3')
        rec.add_tag('mine'); mine = vr._dump(rec.meta, rec.body)
        with self._editor_save_at('before_swap', f, 'editor wrote this'):
            with self.assertRaises(vr.ConflictError):
                self.store.save(rec)
        self.assertEqual(f.read_text(), 'editor wrote this')
        self.assertEqual([p.read_bytes() for p in self._previous_files(f)], [mine])   # our bytes kept, not unlinked
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_failed_keep_of_previous_leaves_tmp_and_warns_but_save_succeeds(self):
        self.new_record(); f = self.rec_file('talks/a.mp3')
        rec = self.store.load('talks/a.mp3'); rec.add_tag('new')
        with mock.patch.object(vr, '_keep_previous', side_effect=OSError(5, 'injected')):
            with self.assertWarns(vr.PreviousVersionNotKept):
                self.store.save(rec)
        self.assertIn(b'new', f.read_bytes())
        self.assertEqual(len([p for p in f.parent.iterdir() if p.name.endswith('.tmp')]), 1)

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_kept_files_are_fsynced_themselves(self):
        self.new_record(); f = self.rec_file('talks/a.mp3')
        synced = []
        real = vr._fsync

        def spy(fd):
            st = os.fstat(fd); synced.append((st.st_dev, st.st_ino)); real(fd)
        rec = self.store.load('talks/a.mp3'); rec.add_tag('new')
        with mock.patch.object(vr, '_fsync', spy):
            self.store.save(rec)
        (prev,) = self._previous_files(f)
        st = prev.stat()
        self.assertIn((st.st_dev, st.st_ino), synced)
        synced.clear()
        rec = self.store.load('talks/a.mp3'); rec.add_tag('again')

        def hook(name):
            if name == 'before_swap':
                f.write_text('editor first')
            elif name == 'before_restore':
                f.write_text('editor second')
        with mock.patch.object(vr, '_step', hook), mock.patch.object(vr, '_fsync', spy):
            with self.assertRaises(vr.ConflictError):
                self.store.save(rec)
        (conflict,) = self._conflict_files(f)
        st = conflict.stat()
        self.assertIn((st.st_dev, st.st_ino), synced)

    @unittest.skipIf(vr._renameatx is None, 'no renameatx_np on this platform')
    def test_fsync_failure_after_rename_names_the_kept_file(self):
        self.new_record(); f = self.rec_file('talks/a.mp3')
        rec = self.store.load('talks/a.mp3'); rec.add_tag('new')
        swapped, failed = [], []
        real = vr._fsync

        def failing(fd):
            if swapped and not failed:
                failed.append(1)
                raise OSError(5, 'injected')   # the first fsync after the swap: the keep step's
            real(fd)
        with mock.patch.object(vr, '_step', lambda name: swapped.append(1) if name == 'before_swap' else None), \
                mock.patch.object(vr, '_fsync', failing):
            with self.assertWarns(vr.PreviousVersionNotKept) as w:
                self.store.save(rec)
        (prev,) = self._previous_files(f)
        self.assertIn(prev.name, str(w.warning))
        self.assertEqual([p for p in f.parent.iterdir() if p.name.endswith('.tmp')], [])

    # finding 4
    def test_edited_correction_is_recorded_and_proposal_kept_until_then(self):
        rec = self.new_record()
        pid = rec.propose('description', 'machine text', **self.prop())
        rec.add_machine_revision('description', 'machine text', **self.prop())   # same identity already recorded
        rec.edit_proposal(pid, 'the correction')
        rec.accept_proposal(pid)
        entry = rec.machine_entry('description')
        self.assertEqual(entry['active']['text'], 'the correction')
        self.assertEqual([e['text'] for e in entry['earlier']], ['machine text'])
        self.assertNotEqual(entry['active']['id'], entry['earlier'][0]['id'])
        self.assertEqual(rec.proposals, [])
        # a failure while recording keeps the proposal
        pid2 = rec.propose('tags', 'x', **self.prop(input_digest='o'))
        with mock.patch.object(vr.Record, 'add_machine_revision', side_effect=RuntimeError):
            with self.assertRaises(RuntimeError):
                rec.accept_proposal(pid2)
        self.assertEqual([p['id'] for p in rec.proposals], [pid2])

    # finding 5
    def test_any_sql_component_is_unsupported(self):
        for name in ('dump.SQL.txt', 'dump.sql.md', 'a.Sql.mp3', '.sql', 'x.sql.md.md'):
            self.assertIsNone(vr.kind_for(name), name)
        self.assertEqual(vr.kind_for('sqlnotes.txt'), 'text')
        self.original('dump.SQL.txt', b'INSERT')
        with self.assertRaises(vr.UnsupportedKind):
            self.store.identify('dump.SQL.txt')
        with self.assertRaises(vr.UnsupportedKind):
            self.store.load('dump.SQL.txt')
        (self.tmp / 'records' / 'dump.sql.md.md').write_text(
            f'---\nschema_version: 1\nfingerprint: {"a" * 64}\npath: dump.sql.md\nkind: text\n---\n')
        self.assertEqual(self.store.rebuild_all(), ([], []))

    # finding 6
    def test_reserved_name_matches_case_and_unicode_aliases(self):
        for rel in ('_MultiWell/x.mp3', _nfd('_multiwell') + '/x.mp3', '_MULTIWELL/a/b.mp3'):
            with self.assertRaises(vr.ContainmentError):
                self.store.load(rel)
        self.assertEqual(vr.check_rel('multiwell/x.mp3'), ('multiwell', 'x.mp3'))
        self.new_record('talks/a.mp3')
        (self.tmp / 'records' / '_MultiWell').mkdir()
        (self.tmp / 'records' / '_MultiWell' / 'x.mp3.md').write_text('junk')
        self.assertEqual([p.record for p in self.store.rebuild_all()[1]], [])  # skipped like _multiwell

    def test_nesting_is_judged_by_identity_not_spelling(self):
        inside = self.vault / 'sub'; inside.mkdir()
        alias = self.tmp / 'alias'; alias.symlink_to(self.vault)
        for rec in (alias / 'sub', alias, inside):
            with self.assertRaises(vr.ContainmentError):
                vr.RecordStore.in_folder(rec / 'records', self.vault)
        if os.path.exists(str(self.vault).swapcase()):      # case-insensitive filesystem
            with self.assertRaises(vr.ContainmentError):
                vr.RecordStore.in_folder(Path(str(self.vault).swapcase()) / 'records', self.vault)
            with self.assertRaises(vr.ContainmentError):
                vr.RecordStore.in_folder(Path(str(self.tmp).swapcase()), self.vault)
        self.assertFalse((self.vault / 'sub' / 'records').exists())

    # finding 7
    def test_yaml_aliases_and_anchors_are_refused(self):
        self.new_record(); f = self.rec_file('talks/a.mp3')
        good = f.read_text()
        f.write_text(good.replace('kind: audio\n', 'kind: audio\nperson:\n  tags: &shared []\nproposals: *shared\n'))
        with self.assertRaises(vr.CorruptRecord):
            self.store.load('talks/a.mp3')
        f.write_text(good.replace('kind: audio\n', 'kind: audio\nextra: &a 1\n'))
        with self.assertRaises(vr.CorruptRecord):
            self.store.load('talks/a.mp3')
        rows, problems = self.store.rebuild_all()
        self.assertEqual((rows, len(problems)), ([], 1))
        # the writer never emits aliases for objects it shares
        f.write_text(good)
        rec = self.store.load('talks/a.mp3'); shared = ['t']
        rec.meta['person'] = {'tags': shared, 'notes': ''}; rec.meta['other'] = shared
        self.store.save(rec)
        self.assertNotIn('&', f.read_text())
        self.store.load('talks/a.mp3')

    # finding 8
    def test_malformed_shapes_are_corrupt_and_never_stop_a_rebuild(self):
        self.new_record('talks/a.mp3'); self.new_record('talks/b.mp3')
        f = self.rec_file('talks/a.mp3'); good = f.read_text()
        for extra in ('person: null\n', 'machine: null\n', 'proposals: null\n',
                      'machine:\n  entries:\n    d:\n      active: {text: 5}\n',
                      'machine:\n  entries:\n    d:\n      active: {text: x}\n      earlier: [1]\n'):
            with self.subTest(extra=extra):
                f.write_text(good.replace('kind: audio\n', 'kind: audio\n' + extra))
                with self.assertRaises(vr.CorruptRecord):
                    self.store.load('talks/a.mp3')
                rows, problems = self.store.rebuild_all()
                self.assertEqual(([r.path for r in rows], [p.record for p in problems]),
                                 (['talks/b.mp3'], ['talks/a.mp3.md']))
        f.write_text(good)
        with mock.patch.object(vr.Record, 'row', side_effect=KeyError('boom')):
            rows, problems = self.store.rebuild_all()
        self.assertEqual((rows, len(problems)), ([], 2))

    # finding 9
    def test_parent_of_each_new_directory_is_fsynced(self):
        synced = []
        real = vr._fsync

        def spy(fd):
            st = os.fstat(fd); synced.append((st.st_dev, st.st_ino)); real(fd)
        self.original('a/b/c.mp3')
        with mock.patch.object(vr, '_fsync', spy):
            self.store.save(self.store.create(self.store.identify('a/b/c.mp3')))
        root = self.tmp / 'records'
        for d in (root, root / 'a'):
            st = d.stat()
            self.assertIn((st.st_dev, st.st_ino), synced, str(d))
        synced.clear()
        with mock.patch.object(vr, '_fsync', spy):
            vr.RecordStore.in_folder(self.tmp / 'n1' / 'n2' / 'recs', self.vault)
        for d in (self.tmp, self.tmp / 'n1', self.tmp / 'n1' / 'n2'):
            st = d.stat()
            self.assertIn((st.st_dev, st.st_ino), synced, str(d))

    # finding 10
    def test_moved_then_different_file_at_old_path_is_still_a_move(self):
        self.new_record('a.mp3', b'AAA')
        os.rename(self.vault / 'a.mp3', self.vault / 'b.mp3')
        self.original('a.mp3', b'something else entirely')
        m = self.store.match(self.store.identify('b.mp3'))
        self.assertEqual((m.status, [r.path for r in m.rows]), ('moved', ['a.mp3']))

    def test_unreadable_old_path_is_unverified_not_absent(self):
        self.new_record('a.mp3', b'AAA')
        shutil.copy(self.vault / 'a.mp3', self.vault / 'b.mp3')
        os.chmod(self.vault / 'a.mp3', 0)
        self.addCleanup(os.chmod, self.vault / 'a.mp3', 0o644)
        if os.access(self.vault / 'a.mp3', os.R_OK):
            self.skipTest('running with privileges that ignore file modes')
        m = self.store.match(self.store.identify('b.mp3'))
        self.assertEqual((m.status, [r.path for r in m.rows]), ('unverified', ['a.mp3']))


def _nfd(text):
    return unicodedata.normalize('NFD', text)


class DuplicateKeyTests(Base):
    """A YAML mapping that names a key twice is ambiguous: a loader keeps the last one and silently drops the rest.
    Every record and vault file refuses it as corrupt, and a write never replaces it."""


    def test_a_merge_cannot_hide_a_repeated_key(self):
        from rag_worker.vault_record import CorruptRecord, _load_yaml
        for text in ('extra:\n  <<: {left: one, left: two}\n',
                     'extra:\n  <<: [{left: one, left: two}, {right: three}]\n',
                     'extra:\n  <<: {left: one}\n  <<: {left: two}\n'):
            with self.subTest(text=text), self.assertRaises(CorruptRecord):
                _load_yaml(text)
        self.assertEqual(_load_yaml('extra:\n  <<: [{left: one}, {right: three}]\n')['extra'], {'left': 'one', 'right': 'three'})

    def test_inline_merges_and_their_overrides_still_load(self):
        from rag_worker.vault_record import _load_yaml
        self.assertEqual(_load_yaml('extra:\n  <<: {left: one}\n  right: two\n')['extra'], {'left': 'one', 'right': 'two'})
        self.assertEqual(_load_yaml('extra:\n  <<: {left: one}\n  left: two\n')['extra'], {'left': 'two'})
        from rag_worker.vault_record import CorruptRecord
        with self.assertRaises(CorruptRecord):
            _load_yaml('extra:\n  <<: {left: one}\n  right: two\n  right: three\n')
    def test_duplicate_keys_at_any_depth_make_an_item_record_corrupt_and_left_alone(self):
        self.new_record('talks/a.mp3'); self.new_record('talks/b.mp3')
        rec = self.store.load('talks/a.mp3'); rec.set_tags(['mine']); self.store.save(rec)
        f = self.rec_file('talks/a.mp3'); good = f.read_text()
        for damaged in (good.replace('kind: audio\n', 'kind: audio\nkind: audio\n'),
                        good.replace('  tags:\n  - mine\n', '  tags:\n  - mine\n  tags: []\n'),
                        good.replace('kind: audio\n', 'kind: audio\nmachine:\n  entries:\n    d:\n      active: {text: a, text: b}\n')):
            with self.subTest(damaged=damaged):
                self.assertNotEqual(damaged, good)
                f.write_text(damaged)
                before = f.read_bytes()
                with self.assertRaises(vr.CorruptRecord):
                    self.store.load('talks/a.mp3')
                rows, problems = self.store.rebuild_all()
                self.assertEqual(([r.path for r in rows], [p.record for p in problems]), (['talks/b.mp3'], ['talks/a.mp3.md']))
                with self.assertRaises(vr.ConflictError):   # the copy read before the damage cannot replace it
                    self.store.save(rec)
                self.assertEqual(f.read_bytes(), before)

    def test_duplicate_keys_make_a_vault_file_corrupt_and_left_alone(self):
        for name in ('tasks', 'selections', 'works'):
            with self.subTest(name=name):
                file = self.store.load_vault_file(name)
                file.meta['entries'].append({'id': 'kept'})
                self.store.save(file)
                f = self.tmp / 'records' / '_multiwell' / f'{name}.md'
                text = f.read_text()
                f.write_text(text.replace('\n---\n', '\nentries: []\n---\n', 1))   # a second, empty `entries` after the real one
                before = f.read_bytes()
                self.assertIn(b'entries: []', before)
                with self.assertRaises(vr.CorruptRecord):
                    self.store.load_vault_file(name)
                with self.assertRaises(vr.ConflictError):
                    self.store.save(file)
                self.assertEqual(f.read_bytes(), before)

    def test_distinct_keys_and_the_writer_round_trip(self):
        rec = self.new_record()
        rec.meta['person'] = {'tags': ['a', 'b'], 'notes': 'n'}
        rec.meta['unknown'] = {'x': 1, 'y': {'x': 2}}   # the same key in different mappings is fine
        self.store.save(rec)
        self.assertEqual(self.store.load('talks/a.mp3').meta['unknown'], {'x': 1, 'y': {'x': 2}})


if __name__ == '__main__':
    unittest.main()
