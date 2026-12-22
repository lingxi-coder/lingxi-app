#!/usr/bin/env python3
"""Generate public model catalog seed from the SDK's provider definitions."""
import argparse
import hashlib
import json
import re
import subprocess
import tomllib
from pathlib import Path

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--source', type=Path, default=Path(__file__).resolve().parents[4] / 'llm-client')
parser.add_argument('--check', action='store_true')
args = parser.parse_args()
source = args.source.resolve()
providers, models = [], []
policy = json.loads((Path(__file__).resolve().parents[1] / 'catalog-policy.json').read_text())
# Keep historical selections routable without offering them for new sessions.
deprecated = {('gemini', 'gemini-4-argon')}
digest = hashlib.sha256()
for provider_id in policy:
    path = source / 'data/providers' / f'{provider_id}.toml'
    # SDK filenames are not provider identities (xai's primary preset is grok.toml).
    # Alternate wires must stay connections of that provider, not duplicate entries.
    if not path.exists():
        candidates = []
        for preset in sorted((source / 'data/providers').glob('*.toml')):
            metadata = tomllib.loads(preset.read_text())
            connection = metadata.get('connection', {})
            if (metadata.get('provider_id') == provider_id
                    and connection.get('group', provider_id) == provider_id
                    and connection.get('order', 0) == 0):
                candidates.append(preset)
        if len(candidates) != 1:
            raise SystemExit(f'{provider_id}: expected one primary SDK preset, found {len(candidates)}')
        path = candidates[0]
    identity = provider_id
    full_source = path.read_text()
    parts = re.split(r'(?m)^\[\[model\]\]\s*$', full_source)
    rows = {tomllib.loads('[[model]]' + part)['model'][0]['id']: part for part in parts[1:]}
    missing = set(policy[identity]) - rows.keys()
    if missing:
        raise SystemExit(f'{identity}: unknown curated models {missing}')
    raw = (parts[0] + ''.join('[[model]]' + rows[id] for id in policy[identity])).encode()
    source_text = raw.decode('utf-8')
    digest.update(path.name.encode() + b'\0' + raw + b'\0')
    data = tomllib.loads(source_text)
    url = data.get('base_url', '')
    if not url.startswith('https://'):
        continue
    providers.append(dict(id=identity, name=data.get('display_name', identity).strip(),
        description=data.get('description', '')[:4000], baseUrl=url, protocol=data.get('protocol', 'open_ai_chat'),
        enabled=True, order=len(providers), regions=data.get('regions', []),
        defaultModelId=policy[identity][0], requiredCapabilities=["catalog.execution_definition.v1", "protocol." + data.get("protocol", "open_ai_chat")],
        executionDefinition=dict(format='llm-client-preset-toml', source=source_text,
            sha256=hashlib.sha256(raw).hexdigest())))
    for entry in data.get('model', []):
        original = entry.get('pricing', {})
        price = None
        if 'input_per_million' in original and 'output_per_million' in original:
            price = dict(currency=original.get('currency', 'USD'), inputPerMillion=original['input_per_million'], outputPerMillion=original['output_per_million'])
            for old, new in [('cache_read_per_million', 'cacheReadPerMillion'), ('cache_write_per_million', 'cacheWritePerMillion')]:
                if old in original:
                    price[new] = original[old]
        context = entry.get('context_window', 128000)
        models.append(dict(providerId=identity, id=entry['id'].strip(), name=entry.get('name', entry['id']).strip(),
            description=entry.get('description', '')[:8000], status='deprecated' if (identity, entry['id']) in deprecated else 'active', requiredCapabilities=[],
            order=len(models), platforms=['desktop', 'android', 'ios', 'cli'], minAppVersion='0.0.0', maxAppVersion=None,
            contextWindow=context, maxOutputTokens=min(entry.get('max_output', 8192), context),
            capabilities=dict(tools=entry.get('tool_call', False), vision='image' in entry.get('input_modalities', []),
                reasoning=entry.get('reasoning', False), audio='audio' in entry.get('input_modalities', []) or 'audio' in entry.get('output_modalities', [])),
            inputModalities=entry.get('input_modalities', ['text']), outputModalities=entry.get('output_modalities', ['text']), pricing=price))

output = Path(__file__).resolve().parents[1] / 'src'
content = json.dumps(dict(schemaVersion=2, providers=providers, models=models), ensure_ascii=False, indent=2) + '\n'
revision = subprocess.check_output(['git', '-C', str(source), 'rev-parse', 'HEAD'], text=True).strip()
dirty = bool(subprocess.check_output(['git', '-C', str(source), 'status', '--porcelain', '--', 'data/providers'], text=True))
provenance = json.dumps(dict(source='llm-client/data/providers', revision=revision, workingTreeChanges=dirty,
    sourceSha256=digest.hexdigest(), seedSha256=hashlib.sha256(content.encode()).hexdigest(), providers=len(providers), models=len(models)), indent=2) + '\n'
# Keep the vault's curated provider allowlist, hosts and auth settings intact.
# Desktop and Web both read this projection independently of the full catalog.
vault = json.loads((output / 'llm-presets.json').read_text())
for preset in vault['presets']:
    provider = next(p for p in providers if p['id'] == preset['id'])
    preset['defaultModel'] = provider['defaultModelId']
    preset['models'] = [dict(id=m['id'], name=m['name']) for m in models
                        if m['providerId'] == preset['id'] and m['status'] == 'active']
presets = json.dumps(vault, ensure_ascii=False, indent=2) + '\n'
for name, value in [('seed.json', content), ('seed-provenance.json', provenance), ('llm-presets.json', presets)]:
    path = output / name
    if args.check:
        if not path.exists() or path.read_text() != value:
            raise SystemExit(f'{name} is stale; regenerate from the intended SDK checkout')
    else:
        path.write_text(value)
# The shared Rust service uses exactly the same publication as its offline baseline.
embedded = Path(__file__).resolve().parents[4] / 'harness-runtime/crates/provider-config/data/official-catalog.json'
embedded_content = json.dumps(dict(releaseId='embedded', publishedAt=0, **json.loads(content)), ensure_ascii=False, indent=2) + '\n'
if not args.check:
    embedded.parent.mkdir(parents=True, exist_ok=True)
    embedded.write_text(embedded_content)
elif not embedded.exists() or embedded.read_text() != embedded_content:
    raise SystemExit('embedded official catalog is stale')
print(f'Catalog seed: {len(providers)} providers, {len(models)} models; source {revision[:12]}')
