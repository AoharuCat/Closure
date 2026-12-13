"""Reproduce managed Pi tarballs from pinned official stock and exact unified patches.

Use an empty task-owned output directory. Does not install, execute packages, or
write into stock inputs, dependencies, profiles or the source checkout.
"""
import pathlib
import json
import hashlib
import base64
import tarfile
import gzip
import io
import re
import argparse

root = pathlib.Path(__file__).resolve().parent
parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('output', type=pathlib.Path)
parser.add_argument('--package', help='Reproduce only this declared package; omitted means all managed packages.')
args = parser.parse_args()
output = args.output.resolve()
output.mkdir(parents=True, exist_ok=False)
manifest = json.loads((root/'artifacts.json').read_bytes())
records = manifest['packages'] + manifest.get('transitivePatches',[])
if args.package is not None:
    records = [record for record in records if record['package'] == args.package]
    if not records:
        parser.error('package is not declared in artifacts.json')

def pack(source):
    result=io.BytesIO()
    with gzip.GzipFile(fileobj=result,mode='wb',filename='',mtime=0,compresslevel=9) as gz:
        with tarfile.open(fileobj=gz,mode='w',format=tarfile.GNU_FORMAT) as tar:
            for p in sorted(source.rglob('*')):
                if not p.is_file(): continue
                data=p.read_bytes(); info=tarfile.TarInfo('package/'+p.relative_to(source).as_posix())
                info.size=len(data); info.mode=0o644; info.mtime=0
                tar.addfile(info,io.BytesIO(data))
    return result.getvalue()

def apply(source, patch):
    lines=patch.splitlines(True); i=0
    while i<len(lines):
        if not lines[i].startswith('--- '): raise RuntimeError('invalid patch file header')
        before=lines[i][4:].strip(); after=lines[i+1][4:].strip(); i+=2
        rel=after[2:] if after.startswith('b/') else before[2:]
        target=(source/rel).resolve()
        if not target.is_relative_to(source.resolve()): raise RuntimeError('patch path escaped package')
        old=target.read_bytes().decode('utf-8').splitlines(True) if target.exists() else []
        result=[]; cursor=0
        while i<len(lines) and lines[i].startswith('@@ '):
            h=re.match(r'@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@',lines[i])
            if not h: raise RuntimeError('invalid hunk header')
            pos=max(0,int(h[1])-1); old_count=int(h[2] or 1); new_count=int(h[4] or 1); i+=1
            result.extend(old[cursor:pos]); cursor=pos; body=[]
            consumed=produced=0
            while consumed<old_count or produced<new_count:
                line=lines[i]; i+=1
                if line[0] not in ' +-': raise RuntimeError('invalid hunk body')
                body.append([line[0],line[1:]])
                consumed+=line[0] in ' -'; produced+=line[0] in ' +'
                if i<len(lines) and lines[i].startswith('\\ No newline at end of file'):
                    body[-1][1]=body[-1][1].removesuffix('\n'); i+=1
            if consumed!=old_count or produced!=new_count: raise RuntimeError('hunk count mismatch')
            for op,text in body:
                if op in ' -':
                    if cursor>=len(old) or old[cursor]!=text: raise RuntimeError(f'patch context mismatch: {rel}:{cursor+1}')
                    cursor+=1
                if op in ' +': result.append(text)
        result.extend(old[cursor:]); target.parent.mkdir(parents=True,exist_ok=True)
        target.write_text(''.join(result),encoding='utf-8',newline='')

for record in records:
    name=record['package'].split('/')[1]
    stock=root/'tarballs'/record.get('stockArtifact',f"{name}-{record['version']}.tgz"); data=stock.read_bytes()
    if 'sha512-'+base64.b64encode(hashlib.sha512(data).digest()).decode()!=record['stockIntegrity']:
        raise RuntimeError('stock integrity mismatch: '+name)
    if 'patch' not in record: continue
    source=output/name; source.mkdir()
    with tarfile.open(fileobj=io.BytesIO(data),mode='r:gz') as tar: tar.extractall(source,filter='data')
    patch=(root/record['patch']).read_bytes()
    if hashlib.sha256(patch).hexdigest()!=record['patchSha256']: raise RuntimeError('patch pin mismatch')
    apply(source/'package',patch.decode('utf-8'))
    rebuilt=pack(source/'package')
    if hashlib.sha256(rebuilt).hexdigest()!=record['sha256'] or rebuilt!=(root/'tarballs'/record['artifact']).read_bytes():
        raise RuntimeError('reproduction mismatch: '+name)
    (output/record['artifact']).write_bytes(rebuilt)
    print(name+': exact patch replay and deterministic tarball byte equality passed')
