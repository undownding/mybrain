"""Import selected unmodified WebM assets into one private installation."""
import concurrent.futures, hashlib, io, os, pathlib, subprocess, sys, zipfile

URL = 'https://github.com/jingh12312-rgb/bailong-desktop-pet/releases/download/v0.5.1/bailong-desktop-pet-v0.5.1-windows-x64-webm.zip'
OFFSET = 236902969
CHECK = '8a8bcd627d42edb36aebd7a47bd2d38ed4e1b01488f59f8210d83eaeecf2f7bd'
DEST = pathlib.Path(os.getenv('MYBRAIN_HOME','.mybrain'))/'companion'

def partial(start, count):
    data = subprocess.check_output(['curl','-LfsS','--retry','3','--max-time','300','--max-filesize',str(count),'-r',f'{start}-{start+count-1}',URL])
    if len(data)!=count: raise RuntimeError('Release changed or server does not support ranges')
    return data

tail=partial(OFFSET,65536)
if hashlib.sha256(tail).hexdigest()!=CHECK: raise RuntimeError('Unexpected release index')
index=zipfile.ZipFile(io.BytesIO(tail))
def get(name):
    item=next(i for i in index.infolist() if i.filename.endswith('/'+name))
    start=OFFSET+item.header_offset
    block=partial(start,item.compress_size+256)
    # Read the original local header and payload. zipfile verifies each CRC.
    item.header_offset=0
    item._end_offset=len(block)
    with zipfile.ZipFile(io.BytesIO(tail)) as z:
        z.fp=io.BytesIO(block)
        return z.read(item)

if '--manifest' in sys.argv:
    print(get('素材清单.json').decode('utf-8-sig'))
    sys.exit()

# Idle, wave, inspiration, inspect a detail, celebrate, work.
motions={'idle':'idle','happy':'01','thinking':'04','concerned':'work05','celebrate':'18','working':'work02'}
DEST.mkdir(parents=True,exist_ok=True,mode=0o700)
def install(pair):
    mood,number=pair
    path=DEST/(mood+'.webm')
    if not path.exists():
        data=get(number+'.webm')
        tmp=path.with_suffix('.tmp')
        tmp.write_bytes(data)
        tmp.replace(path)
    print(mood, path.stat().st_size,flush=True)
with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool:
    list(pool.map(install,motions.items()))
# Preserve a transparent still for each expression on reduced motion / mobile WebKit.
for mood in motions:
    subprocess.run(['ffmpeg','-v','error','-y','-c:v','libvpx-vp9','-i',str(DEST/(mood+'.webm')),
                    '-ss','0' if mood=='idle' else '1.7','-frames:v','1',str(DEST/(mood+'.png'))],check=True)
