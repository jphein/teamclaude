#!/usr/bin/env python3
"""compose-diff BASE HEAD: is a compose change free of dependency changes?

Prints "nodep" when the two files parse as one YAML mapping each and every difference sits under an
allowlisted key, or the environment values, of a service present in both; otherwise "dep <reason>". Fails
closed: an unreadable or non-UTF-8 file, a parse error, a duplicate key, an anchor or alias, a non-string
mapping key, a tag outside str/int/float/bool/null/seq/map (no !!set, !!binary, !!timestamp, !!omap, !!pairs,
merge or custom), more than one document, a top-level change outside services (x-*, networks, volumes,
configs ...), an added or removed service, or any change to a non-allowlisted service key (image, build,
volumes, env_file, command ...) is dep. An environment change is nodep only while both sides are plain values:
a mapping of string names to scalars (or null), or a list of strings (Flow 18a563f1: an environment-only change
is not a dependency). Values are compared with their types (1, 1.0 and true differ). Used by security-scan.sh
(Sen 2026-12-01, round 2 ruling on PR 118: parse and compare structures, never classify lines).
"""
import sys

import yaml

ALLOW = frozenset({'ports', 'expose', 'healthcheck', 'labels', 'networks', 'depends_on', 'restart', 'logging'})


class Strict(yaml.SafeLoader):
    """SafeLoader that refuses duplicate and unhashable mapping keys."""


def _mapping(loader, node, deep=False):
    seen = set()
    for key_node, _ in node.value:
        key = loader.construct_object(key_node, deep=True)
        try:
            hash(key)
        except TypeError as e:
            raise yaml.constructor.ConstructorError(None, None, 'unhashable key', key_node.start_mark) from e
        if key in seen:
            raise yaml.constructor.ConstructorError(None, None, f'duplicate key {key!r}', key_node.start_mark)
        seen.add(key)
    return yaml.SafeLoader.construct_mapping(loader, node, deep)


Strict.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, _mapping)


class Dep(Exception):
    pass


# Narrow what is accepted rather than patch equality (Sen, round 3 ruling on PR 118): Python treats 1, 1.0 and
# True as one mapping key, and !!set and friends compare natively. Every node must carry a plain tag, and every
# mapping key must be a string.
PLAIN = frozenset(f'tag:yaml.org,2002:{t}' for t in ('str', 'int', 'float', 'bool', 'null', 'seq', 'map'))
STR = 'tag:yaml.org,2002:str'


def plain_only(root):
    stack = [root]
    while stack:
        n = stack.pop()
        if n.tag not in PLAIN:
            raise Dep('tag outside the plain set')
        if isinstance(n, yaml.MappingNode):
            for k, v in n.value:
                if k.tag != STR:
                    raise Dep('non-string mapping key')
                stack += [k, v]
        elif isinstance(n, yaml.SequenceNode):
            stack += n.value


def canon(x):
    """A type-carrying form of a parsed value, so that 1, 1.0, True and '1' never compare equal."""
    if isinstance(x, dict):
        return ('map', tuple(sorted(((canon(k), canon(v)) for k, v in x.items()), key=repr)))
    if isinstance(x, list):
        return ('seq', tuple(canon(v) for v in x))
    return (type(x).__name__, x)


def load(path):
    try:
        with open(path, 'rb') as f:
            text = f.read().decode('utf-8')
    except (OSError, UnicodeDecodeError) as e:
        raise Dep(f'unreadable: {type(e).__name__}') from e
    try:
        for ev in yaml.parse(text, Loader=Strict):
            if isinstance(ev, yaml.AliasEvent) or getattr(ev, 'anchor', None):
                raise Dep('anchor or alias')
        for root in yaml.compose_all(text, Loader=Strict):
            plain_only(root)
        docs = list(yaml.load_all(text, Loader=Strict))
    except yaml.YAMLError as e:
        raise Dep(f'parse error: {type(e).__name__}') from e
    if len(docs) != 1 or not isinstance(docs[0], dict):
        raise Dep('not one mapping document')
    return docs[0]


MISSING = ('missing',)


def plain_env(v):
    """An environment block of values only: absent, a mapping of string names to scalars or null, or a list of
    strings."""
    if v is MISSING:
        return True
    if isinstance(v, dict):
        return all(isinstance(k, str) and (x is None or isinstance(x, (str, int, float, bool))) for k, x in v.items())
    if isinstance(v, list):
        return all(isinstance(x, str) for x in v)
    return False


def compare(base, head):
    for k in set(base) | set(head):
        if k == 'services':
            continue
        if canon(base.get(k, MISSING)) != canon(head.get(k, MISSING)):
            raise Dep(f'top-level {k!s:.40} changed')
    bs, hs = base.get('services'), head.get('services')
    if canon(bs) == canon(hs):
        return
    if not isinstance(bs, dict) or not isinstance(hs, dict):
        raise Dep('services is not a mapping')
    if set(bs) != set(hs):
        raise Dep('a service added or removed')
    for name in bs:
        b, h = bs[name], hs[name]
        if not isinstance(b, dict) or not isinstance(h, dict):
            if canon(b) != canon(h):
                raise Dep(f'service {name!s:.40} is not a mapping')
            continue
        for k in set(b) | set(h):
            if k in ALLOW:
                continue
            if k == 'environment' and canon(b.get(k, MISSING)) != canon(h.get(k, MISSING)):
                if not (plain_env(b.get(k, MISSING)) and plain_env(h.get(k, MISSING))):
                    raise Dep(f'service {name!s:.40} key environment is not plain values')
                continue
            if canon(b.get(k, MISSING)) != canon(h.get(k, MISSING)):
                raise Dep(f'service {name!s:.40} key {k!s:.40} changed')


def main(argv):
    if len(argv) != 3:
        print('usage: compose-diff BASE HEAD', file=sys.stderr)
        return 2
    try:
        compare(load(argv[1]), load(argv[2]))
    except Dep as e:
        print(f'dep {e}')
        return 0
    except Exception as e:  # anything unforeseen fails closed
        print(f'dep error: {type(e).__name__}')
        return 0
    print('nodep')
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv))
