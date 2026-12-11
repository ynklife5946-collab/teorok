"""터록 자료 받기
- 처음: 지역 전체를 받는다 (시간이 모자라면 받은 쪽까지 저장하고 다음 날 이어서)
- 그 뒤: 최근 바뀐 기록만 받아 합친다
보관: cache/<지역코드>/<API이름>.json.gz  {"meta":{...}, "rows":{관리번호: 기록}}
사용: DATA_GO_KR_KEY=키 python tools/fetch.py   (MAX_MIN=분 제한, 기본 320)
"""
import gzip, json, os, sys, time, datetime, urllib.request, urllib.parse
from concurrent.futures import ThreadPoolExecutor

KEY = os.environ.get('DATA_GO_KR_KEY', '').strip()
if not KEY:
    sys.exit('DATA_GO_KR_KEY 가 없어요')
ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE = os.path.join(ROOT, 'cache')
EPS = ['general_restaurants', 'rest_cafes', 'instant_food_processors', 'beauty_salons', 'tobacco_retailers',
       'livestock_retail', 'pc_bangs', 'barber_shops', 'laundries', 'karaoke_rooms', 'bakeries', 'billiard_halls',
       'clinics', 'pharmacies', 'lodgings', 'fitness_centers', 'golf_practice_ranges', 'optical_shops',
       'animal_hospitals', 'animal_pharmacies', 'pet_grooming', 'film_screenings', 'swimming_pools',
       'medical_related_businesses']
KEEP = ['MNG_NO', 'BPLC_NM', 'BZSTAT_SE_NM', 'SNTTN_BZSTAT_NM', 'LCPMT_YMD', 'CLSBIZ_YMD', 'SALS_STTS_NM',
        'DTL_SALS_STTS_NM', 'LAST_MDFCN_PNT', 'DAT_UPDT_PNT', 'ROAD_NM_ADDR', 'LOTNO_ADDR', 'CRD_INFO_X', 'CRD_INFO_Y']
R = 100
T0 = time.time()
MAX_SEC = float(os.environ.get('MAX_MIN', '320')) * 60


def left():
    return MAX_SEC - (time.time() - T0)


def call(ep, page, cond):
    q = {'serviceKey': KEY, 'pageNo': page, 'numOfRows': R, 'returnType': 'json'}
    q.update(cond)
    url = f'http://apis.data.go.kr/1741000/{ep}/info?' + urllib.parse.urlencode(q)
    for t in range(6):
        try:
            raw = b''
            raw = urllib.request.urlopen(url, timeout=90).read()
            d = json.loads(raw)
            b = d['response']['body']
            it = b.get('items') or {}
            it = it.get('item', []) if isinstance(it, dict) else it
            if isinstance(it, dict):
                it = [it]
            return int(b.get('totalCount', 0)), it
        except Exception as e:
            global LAST_ERR
            try:
                LAST_ERR = (raw or getattr(e, 'read', lambda: b'')() or str(e).encode())[:160].decode('utf-8', 'replace')
            except Exception:
                LAST_ERR = str(e)[:160]
            time.sleep(3 + t * 3)
    return None, None


LAST_ERR = ''


def load(path):
    if not os.path.exists(path):
        return {'meta': {}, 'rows': {}}
    with gzip.open(path, 'rt', encoding='utf-8') as f:
        return json.load(f)


def save(path, obj):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = path + '.tmp'
    with gzip.open(tmp, 'wt', encoding='utf-8') as f:
        json.dump(obj, f, ensure_ascii=False, separators=(',', ':'))
    os.replace(tmp, path)


def slim(r):
    return {k: r.get(k) for k in KEEP if r.get(k) not in (None, '')}


def run(ep, cond, pages, store, done):
    """pages 목록을 받아 store 에 넣는다. 시간이 다 되면 멈춘다."""
    todo = [p for p in pages if p not in done]
    with ThreadPoolExecutor(8) as ex:
        for i in range(0, len(todo), 24):
            if left() < max(120, STOP):
                return False
            chunk = todo[i:i + 24]
            for p, (tot, items) in zip(chunk, ex.map(lambda p: call(ep, p, cond), chunk)):
                if items is None:
                    continue
                for r in items:
                    if r.get('MNG_NO'):
                        store[r['MNG_NO']] = slim(r)
                done.add(p)
    return len(done) >= len(pages)


def main():
    seed = os.path.join(ROOT, 'seed')
    if os.path.isdir(seed):
        for rg in os.listdir(seed):
            for fn in os.listdir(os.path.join(seed, rg)):
                dst = os.path.join(CACHE, rg, fn)
                if not os.path.exists(dst):
                    os.makedirs(os.path.dirname(dst), exist_ok=True)
                    with open(os.path.join(seed, rg, fn), 'rb') as a, open(dst, 'wb') as b:
                        b.write(a.read())
    regions = json.load(open(os.path.join(ROOT, 'tools', 'regions.json'), encoding='utf-8'))
    today = datetime.date.today().isoformat()

    def state(rg):
        # (다 받았는지, 가장 오래된 갱신 날짜)
        full, old = True, '9999'
        for ep in EPS:
            m = load_meta(os.path.join(CACHE, rg['code'], ep + '.json.gz'))
            if not m.get('complete'):
                full = False
            old = min(old, m.get('synced') or '0000')
        return full, old

    st = {rg['code']: state(rg) for rg in regions}
    new = [rg for rg in regions if not st[rg['code']][0]]
    upd = sorted([rg for rg in regions if st[rg['code']][0]], key=lambda rg: st[rg['code']][1])
    print('다 받은 지역', len(upd), '/ 새로 받는 지역', len(new), flush=True)
    # 1) 새 지역 채우기: 시간의 40%까지  2) 오래된 지역부터 갱신  3) 남은 시간은 다시 새 지역
    shard = os.environ.get('SHARD', '')
    if shard:
        # 여러 일꾼이 새 지역을 나눠 받음(i/N 중 내 몫만), 갱신은 안 함
        i, n = map(int, shard.split('/'))
        mine = [rg for k, rg in enumerate(new) if k % n == i]
        print('내 몫', [rg['name'] for rg in mine], flush=True)
        # 실패한 곳은 다시 시도하며, 시간이 남는 동안 몇 바퀴든 돎
        for k in range(30):
            todo = [rg for rg in mine if not state(rg)[0]]
            print('바퀴', k + 1, '남은 지역', len(todo), flush=True)
            if not todo or left() < 900:
                break
            work(todo, today, 600)
            if k:
                time.sleep(30)
        open(os.path.join(ROOT, 'shard_codes.txt'), 'w').write('\n'.join(rg['code'] for rg in mine))
        print('이번 회차 끝', flush=True)
        return
    if os.environ.get('ONLY_UPDATE'):
        work(upd, today, 180)
        print('이번 회차 끝', flush=True)
        return
    work(new, today, MAX_SEC * float(os.environ.get('KEEP_FOR_UPDATE', '0.6')))
    work(upd, today, 180)
    work(new, today, 180)
    print('이번 회차 끝', flush=True)


def load_meta(path):
    if not os.path.exists(path):
        return {}
    try:
        return load(path)['meta']
    except Exception:
        return {}


STOP = 0


def work(regions, today, stop_left):
    global STOP
    STOP = stop_left - 60
    for rg in regions:
        for ep in EPS:
            if left() < stop_left:
                if stop_left <= 180:
                    print('시간이 다 돼서 여기까지 받았어요', flush=True)
                return
            path = os.path.join(CACHE, rg['code'], ep + '.json.gz')
            c = load(path)
            m = c['meta']
            if m.get('complete') and m.get('synced') == today:
                continue
            base = {'cond[LOTNO_ADDR::LIKE]': rg['prefix']}
            if m.get('complete'):
                since = (datetime.date.fromisoformat(m['synced']) - datetime.timedelta(days=3)).isoformat()
                cond = dict(base, **{'cond[LAST_MDFCN_PNT::GTE]': since})
                tot, first = call(ep, 1, cond)
                if tot is None:
                    print(rg['name'], ep, '받기 실패', LAST_ERR.replace('\n', ' '), flush=True)
                    continue
                for r in first:
                    if r.get('MNG_NO'):
                        c['rows'][r['MNG_NO']] = slim(r)
                pages = list(range(2, (tot + R - 1) // R + 1))
                ok = run(ep, cond, pages, c['rows'], set())
                if ok:
                    m['synced'] = today
                save(path, c)
                print(rg['name'], ep, '바뀐 기록', tot, flush=True)
            else:
                tot = m.get('total')
                if tot is None:
                    tot, first = call(ep, 1, base)
                    if tot is None:
                        print(rg['name'], ep, '받기 실패', LAST_ERR.replace('\n', ' '), flush=True)
                        continue
                    for r in first:
                        if r.get('MNG_NO'):
                            c['rows'][r['MNG_NO']] = slim(r)
                    m['total'] = tot
                    m['done'] = [1]
                    m['started'] = today
                done = set(m.get('done', []))
                pages = list(range(1, (tot + R - 1) // R + 1))
                ok = run(ep, base, pages, c['rows'], done)
                m['done'] = sorted(done)
                if ok:
                    m['complete'] = True
                    m['synced'] = m.get('started', today)
                    m.pop('done', None)
                save(path, c)
                print(rg['name'], ep, '처음 받기', len(c['rows']), '/', tot, '끝' if ok else '이어서', flush=True)


if __name__ == '__main__':
    main()
