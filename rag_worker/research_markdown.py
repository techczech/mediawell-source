"""Plain Markdown rendering from saved interpretation records; no active links from model text."""
import json
import re


def literal(text):
    # Escape Markdown/HTML syntax. Model content cannot create an image/network link.
    text = str(text).replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;')
    text = re.sub(r'(?:file://[^\s]+|/(?:Users|home|private|tmp|var)/[^\s]+)', '[private location omitted]', text)
    return re.sub(r'([\\`*_{}\[\]()#!|])', r'\\\1', text)


def safe_json(value, indent=2):
    def redact(item):
        if isinstance(item, str):
            return re.sub(r'(?:file://[^\s]+|/(?:Users|home|private|tmp|var)/[^\s]+)', '[private location omitted]', item)
        if isinstance(item, dict):
            return {key: redact(v) for key, v in item.items()}
        if isinstance(item, list):
            return [redact(v) for v in item]
        return item
    return json.dumps(redact(value), ensure_ascii=False, indent=indent).replace('`', '\\u0060')


def render_markdown(result, images=None):
    images = images or {}
    labels = {'ask': 'Retrieved-source answer', 'summarise-source': 'Whole-source summary', 'summarise-selected': 'Selected-library summary'}
    req = result['request']
    from datetime import datetime, timezone
    created = datetime.fromtimestamp(result['created'], timezone.utc).isoformat()
    metadata = dict(title=labels[req['operation']], kind='generated-research', created=created,
                    project='MediaWell', by=req['agent'], result_id=result['id'],
                    operation=req['operation'], sources=req['source_ids'])
    frontmatter = ['---'] + [key + ': ' + safe_json(value, indent=None) for key, value in metadata.items()] + ['---', '']
    lines = frontmatter + [f"# {labels[req['operation']]}", '', f"Research result: {result['id']}",
             f"State: {result['state']}", f"Created: {result['created']}",
             f"Caller: {literal(req['agent'])}", '', '## Question and instructions', '',
             literal(req['question']), '', literal(req['instructions']), '', '## Interpretation', '']
    evidence = {e['id']: e for e in result['evidence']}
    for claim in result['claims']:
        refs = ' '.join(f"[{eid}](#{eid})" for eid in claim['evidence_ids'] if eid in evidence)
        lines += [literal(claim['text']) + ' ' + refs, '',
                  f"Confidence: {claim['confidence']}. Uncertainty: {literal(claim['uncertainty'])}", '']
    lines += [literal(result.get('abstention') or result.get('message', '')), '', '## Coverage and omissions', '',
              '```json', safe_json(result['coverage']), '```', '', '## Source evidence', '']
    for e in result['evidence']:
        when = 'Still image; no time interval.' if e['media_kind'] == 'image' else f"{e['start']}–{e['end']} seconds."
        lines += [f"### {e['id']}", '', f"{literal(e['title'])} — {when}",
                  f"Source: {e['source_id']}. Passage: {e['passage_id']}. Characters: {e['char_start']}–{e['char_end']}.",
                  f"source_hash: {e['source_hash']}", f"frame_hash: {e['frame_hash'] or 'none'}",
                  f"MediaWell evidence reference: `mediawell://evidence/{result['id']}/{e['id']}`", '', literal(e['text']), '']
        if e['frame_hash'] in images:
            lines += [f"![Source evidence]({result['id']}.assets/{images[e['frame_hash']]})", '']
    lines += ['## Provisional reading records', '', 'These records retain completed span readings and reconciliation, including abstentions. They are not an independently verified final answer.', '']
    for judgement in result['judgements']:
        lines += [f"### Reading record: {judgement['id']}", '',
                  f"Stage: {judgement['stage']}. Created: {judgement['created']}.", '']
        for claim in judgement['claims']:
            refs = ' '.join(f"[{eid}](#{eid})" for eid in claim['evidence_ids'] if eid in evidence)
            lines += [literal(claim['text']) + ' ' + refs, '', f"Confidence: {claim['confidence']}. Uncertainty: {literal(claim['uncertainty'])}", '']
        if judgement['abstention']:
            lines += [literal(judgement['abstention']), '']
    if result.get('events'):
        lines += ['## Operation history', '']
        lines += [literal(event['action']) + ': ' + literal(event['agent']) for event in result['events']]
        lines += ['']
    lines += ['## Provenance', '', '```json', safe_json(result['provenance']), '```', '',
              'Interpretation is generated separately from original media and transcripts. Reference membership is checked structurally; meaning and support remain provisional model judgements.', '']
    return '\n'.join(lines)


def build_export(result, snapshot):
    """Export checked prepared images by content hash, never arbitrary paths."""
    import base64
    from .research_evidence import snapshot_current
    from .inference_http import packed_image
    from .desktop_config import DesktopError
    images, assets = {}, []
    has_images = any(e['frame_hash'] for e in result['evidence'])
    current = bool(snapshot) and snapshot_current(snapshot)
    if current:
        size = 0
        for chunk in snapshot['chunks']:
            sha = chunk['public']['frame_hash']
            if not chunk['frame'] or sha in images:
                continue
            encoded = packed_image(chunk['frame'])
            raw = base64.b64decode(encoded)
            import hashlib
            if hashlib.sha256(raw).hexdigest() != sha:
                raise DesktopError('Image evidence changed during export. Refresh the saved result and retry.')
            suffix = '.png' if raw.startswith(b'\x89PNG\r\n\x1a\n') else '.jpg'
            name = sha + suffix
            size += len(encoded)
            if size > 48 * 1024 * 1024:
                raise DesktopError('Research images exceed the export limit. Export smaller research scopes.')
            assets.append(dict(name=name, data=encoded))
            images[sha] = name
        if not snapshot_current(snapshot):
            raise DesktopError('Research evidence changed during export. Refresh the saved result and retry.')
    markdown = render_markdown(result, images)
    if has_images and not current:
        markdown += '\nImage previews omitted: sources or index changed. Saved citations and hashes describe the original snapshot.\n'
    if len(markdown.encode()) + sum(len(a['data']) for a in assets) > 60 * 1024 * 1024:
        raise DesktopError('Research exceeds the Markdown export limit. Export smaller research scopes.')
    return dict(markdown=markdown, filename=result['id'] + '.md', assets=assets)
