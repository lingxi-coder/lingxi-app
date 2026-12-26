#!/usr/bin/env python3
"""Record the working-tree sources referenced by handbook pages (not API scope)."""
from __future__ import annotations
import argparse
import hashlib
import json
from pathlib import Path
import re
import subprocess
import sys
import tomllib
from functools import cache
from urllib.parse import quote

from docs_git import blob_reader

REPOSITORIES = ('lingxi-app', 'harness-runtime', 'llm-client', 'mobile-linux-runtime')


def git(repo: Path, *args: str) -> bytes:
    return subprocess.check_output(['git', '-C', str(repo), *args], stderr=subprocess.DEVNULL)


def repository_url(repo: Path) -> str:
    remote = git(repo, 'remote', 'get-url', 'origin').decode().strip()
    match = re.search(r'github\.com[^/:]*[:/]([^/]+/[^/]+?)(?:\.git)?$', remote)
    if not match:
        raise ValueError(f'{repo.name}: GitHub origin required')
    return 'https://github.com/' + match.group(1)


def source_revision(repo: Path, head: str, paths: list[str]) -> str:
    if not paths:
        return head
    revision = git(repo, 'log', '-1', '--format=%H', head, '--', *paths).decode().strip()
    return revision or head


@cache
def revision_published(repo: Path, revision: str) -> bool:
    """Use locally known origin branches without fetching or guessing from HEAD."""
    refs = git(repo, 'for-each-ref', '--format=%(refname)', '--contains=' + revision, 'refs/remotes/origin/').decode().splitlines()
    return any(ref != 'refs/remotes/origin/HEAD' for ref in refs)


def published_file_revision(repo: Path, revision: str, path: str, read_blob) -> str | None:
    """A local documentation branch may reference product code already on origin."""
    changed = git(repo, 'log', '-1', '--format=%H', revision, '--', path).decode().strip()
    if changed and revision_published(repo, changed):
        content = read_blob(changed, path)
        if content is not None and content == read_blob(revision, path):
            return changed
    return None


def product_pins(workspace: Path) -> dict[str, str]:
    manifest = tomllib.loads((workspace / 'lingxi-app/Cargo.toml').read_text())
    result = {}
    for dependency in manifest['workspace']['dependencies'].values():
        if not isinstance(dependency, dict):
            continue
        for repo in REPOSITORIES[1:]:
            if dependency.get('git', '').removesuffix('.git').endswith('/' + repo):
                revision = dependency.get('rev')
                if not revision or not re.fullmatch(r'[0-9a-f]{40}', revision):
                    raise ValueError(f'{repo}: product pin must be a full SHA')
                if repo in result and result[repo] != revision:
                    raise ValueError(f'{repo}: conflicting product dependency revisions')
                result[repo] = revision
    return result


def build(workspace: Path, pages: list[dict]) -> dict:
    pins = product_pins(workspace)
    metadata = {}
    inputs: dict[str, dict[str, bytes]] = {repo: {} for repo in REPOSITORIES}
    page_sources = {}
    for repo in REPOSITORIES:
        root = workspace / repo
        metadata[repo] = {'repo': repo, 'revision': git(root, 'rev-parse', 'HEAD').decode().strip(), 'sourceUrl': repository_url(root)}
        if repo in pins:
            metadata[repo]['productPinnedRevision'] = pins[repo]
    for page in pages:
        refs = []
        if not page.get('sources'):
            raise ValueError(f'{page["id"]}: missing authoritative sources')
        for source in page['sources']:
            repo, path = source['repo'], source['path']
            if repo not in metadata or Path(path).is_absolute() or '..' in Path(path).parts:
                raise ValueError(f'{page["id"]}: invalid source reference {repo}/{path}')
            root = workspace / repo
            file = root / path
            if not file.resolve().is_relative_to(root.resolve()) or not file.is_file():
                raise ValueError(f'{page["id"]}: source is missing or outside repository: {repo}/{path}')
            if '/docs/technical/' in '/' + path or path in ('apps/web/src/data/docs/baseline.json', 'apps/web/public/api-index.json'):
                raise ValueError(f'{page["id"]}: generated output cannot be a source')
            if path not in inputs[repo]:
                inputs[repo][path] = file.read_bytes()
            refs.append(dict(source))
        page_sources[page['id']] = refs

    # Compare each source once against the captured HEAD. The product's link
    # revision can be older because commits to the handbook itself are ignored.
    states = {}
    for repo, files in inputs.items():
        root = workspace / repo
        record = metadata[repo]
        head = record['revision']
        if repo == REPOSITORIES[0]:
            record['revision'] = source_revision(root, head, sorted(files))
        record['published'] = revision_published(root, record['revision'])
        digest = hashlib.sha256()
        dirty = False
        with blob_reader(root) as read_blob:
            for path, content in sorted(files.items()):
                digest.update(path.encode() + b'\0' + hashlib.sha256(content).digest())
                revision = record['revision']
                state = 'committed'
                if content != read_blob(head, path):
                    dirty = True
                    state = 'working-tree'
                elif not record['published']:
                    public_revision = published_file_revision(root, revision, path, read_blob)
                    if public_revision:
                        revision = public_revision
                    else:
                        state = 'unpublished'
                states[repo, path] = state, revision
        record.update(dirty=dirty, treeFingerprint='sha256:' + digest.hexdigest())

    for refs in page_sources.values():
        for ref in refs:
            repo = ref['repo']
            ref['sourceState'], ref['revision'] = states[repo, ref['path']]
            if ref['sourceState'] == 'committed':
                ref['url'] = f'{metadata[repo]["sourceUrl"]}/blob/{ref["revision"]}/{quote(ref["path"], safe="/")}'
    return {'schemaVersion': 1, 'sourceMode': 'working-tree', 'repositories': list(metadata.values()), 'pages': page_sources}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--workspace', type=Path, required=True)
    parser.add_argument('--check', action='store_true')
    parser.add_argument('--output', type=Path, default=Path(__file__).resolve().parents[1] / 'src/data/docs/baseline.json')
    args = parser.parse_args()
    value = build(args.workspace.resolve(), json.load(sys.stdin))
    text = json.dumps(value, ensure_ascii=False, indent=2) + '\n'
    if args.check:
        if not args.output.exists() or args.output.read_text() != text:
            raise SystemExit('Handbook source baseline is stale; run npm run docs:sync')
    else:
        args.output.write_text(text)
    print(f'Handbook baseline: {len(value["pages"])} pages, {sum(len(p) for p in value["pages"].values())} source references')


if __name__ == '__main__':
    main()
