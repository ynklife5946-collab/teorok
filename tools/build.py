import json,re,glob,os,datetime,math
from pyproj import Transformer
TR=Transformer.from_crs('EPSG:5174','EPSG:4326',always_xy=True)
CN=['한식','중식','일식','양식·외국','분식','치킨·호프','주점','패스트푸드','카페','빵집','미용실','이발소','노래방','헬스장','빨래방','스크린골프','당구장','기타','약국','병원·의원','안경점','PC방','숙박','동물병원','편의점·담배','반찬·떡집','애견미용','영화관','정육점','안마원']
CI={n:i for i,n in enumerate(CN)}
FIX={'bakeries':'빵집','beauty_salons':'미용실','barber_shops':'이발소','karaoke_rooms':'노래방','fitness_centers':'헬스장','laundries':'빨래방','golf_practice_ranges':'스크린골프','billiard_halls':'당구장','pharmacies':'약국','clinics':'병원·의원','optical_shops':'안경점','pc_bangs':'PC방','lodgings':'숙박','animal_hospitals':'동물병원','animal_pharmacies':'동물병원','tobacco_retailers':'편의점·담배','swimming_pools':'헬스장','instant_food_processors':'반찬·떡집','pet_grooming':'애견미용','film_screenings':'영화관','livestock_retail':'정육점','medical_related_businesses':'안마원'}
def byname(n):
  for k,c in [('치킨','치킨·호프'),('통닭','치킨·호프'),('호프','치킨·호프'),('커피','카페'),('카페','카페'),('까페','카페'),('김밥','분식'),('떡볶','분식'),('분식','분식'),('마라','중식'),('반점','중식'),('중화','중식'),('짬뽕','중식'),('스시','일식'),('초밥','일식'),('라멘','일식'),('돈카츠','일식'),('돈까스','일식'),('이자카야','주점'),('포차','주점'),('국밥','한식'),('찌개','한식'),('갈비','한식'),('삼겹','한식'),('피자','양식·외국'),('버거','패스트푸드'),('쌀국수','양식·외국')]:
    if k in n: return c
  return None
def cat(ep,bz,n):
  if ep in FIX: return FIX[ep]
  bz=bz or ''
  if ep=='general_restaurants':
    for k,c in [('한식','한식'),('중국','중식'),('일식','일식'),('회집','일식'),('경양식','양식·외국'),('외국','양식·외국'),('뷔페','양식·외국'),('패밀리','양식·외국'),('분식','분식'),('김밥','분식'),('호프','치킨·호프'),('통닭','치킨·호프'),('정종','주점'),('소주','주점'),('감성주점','주점'),('라이브','주점'),('패스트','패스트푸드'),('까페','카페'),('커피','카페')]:
      if k in bz: return c
    return byname(n) or '기타'
  # rest_cafes
  if '패스트' in bz: return byname(n) or '패스트푸드'
  if '분식' in bz or '김밥' in bz: return '분식'
  return byname(n) or '카페'
def yf(s):
  s=(s or '').strip()[:10]
  if not re.match(r'\d{4}-\d{2}-\d{2}',s): return None
  d=datetime.date(int(s[:4]),int(s[5:7]),int(s[8:10]))
  return round(d.year+(d.timetuple().tm_yday-1)/365.25,4)
import gzip,hashlib,sys
from collections import defaultdict
ROOT=os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CACHE=os.path.join(ROOT,'cache');OUT=os.path.join(ROOT,'site','data')
TODAY=datetime.date.today();NOWG=round(TODAY.year+(TODAY.timetuple().tm_yday-1)/365.25,4)

def region_rows(code):
  d=os.path.join(CACHE,code);out={};ok=True
  if not os.path.isdir(d):return None
  for fn in sorted(glob.glob(d+'/*.json.gz')):
    ep=os.path.basename(fn)[:-8]
    with gzip.open(fn,'rt',encoding='utf-8') as f:c=json.load(f)
    if not c['meta'].get('complete'):ok=False
    out[ep]=list(c['rows'].values())
  if 'general_restaurants' not in out or not ok:return None
  return out

def build(rg,rows):
  P=re.escape(rg['prefix'])
  recs=[];upd=''
  for ep,L in rows.items():
    for r in L:
      try: x=float(r.get('CRD_INFO_X') or 0);y=float(r.get('CRD_INFO_Y') or 0)
      except: continue
      if x<1000 or y<1000: continue
      s=yf(r.get('LCPMT_YMD'))
      if not s: continue
      st=(r.get('SALS_STTS_NM') or '')+(r.get('DTL_SALS_STTS_NM') or '')
      closed=any(k in st for k in ['폐업','취소','말소','만료','폐쇄','정지','제외','삭제','전출'])
      e=yf(r.get('CLSBIZ_YMD'))
      if closed and not e: e=yf(r.get('LAST_MDFCN_PNT')) or s+.5
      if not closed: e=None
      if e is not None and e<s: e=s+.05
      if s>NOWG: s=NOWG
      u=r.get('DAT_UPDT_PNT') or ''
      if u>upd: upd=u
      road=(r.get('ROAD_NM_ADDR') or '').strip();lot=(r.get('LOTNO_ADDR') or '').strip()
      addr=road or lot
      m=re.match(P+r' \S+ [\d-]+,?\s*(.*)$',road)
      if m: rest=m.group(1)
      else:
        m=re.match(P+r' \S+동\d*가? [\d-]+\s*(.*)$',lot); rest=m.group(1) if m else ''
      rest=re.sub(r'\([^)]*동[^)]*\)','',rest).strip()
      fm=re.search(r'(지하\s*\d+|B\d+|\d+)\s*층',rest)
      fl=fm.group(1).replace(' ','') if fm else ''
      hm=re.search(r'(\d+)\s*(?:,\s*\d+)*\s*(?:일부)?\s*호',rest)
      ho=hm.group(1) if hm else ''
      # 묶음(uk)은 예전 그대로, 보여 주는 층·호(fl2)만 지번 주소에서도 찾아 채움
      ho2,fl2=ho,fl
      if not ho2:
        hm=re.search(r'(\d+)\s*호',lot) or re.search(r'(\d+)\s*호',road)
        ho2=hm.group(1) if hm else ''
      if not fl2:
        fm2=re.search(r'(지하\s*\d+|B\d+|\d+)\s*층',lot)
        fl2=fm2.group(1).replace(' ','') if fm2 else ''
      lm=re.match(P+r' (\S+ [\d-]+)',lot)
      lng,lat=TR.transform(x,y)
      if not (33<lat<39 and 124<lng<132): continue
      rd=re.match(P+r' (\S+?(?:로|길))\s',road)
      recs.append(dict(n=(r.get('BPLC_NM') or '').strip(),c=CI[cat(ep,r.get('BZSTAT_SE_NM') or r.get('SNTTN_BZSTAT_NM'),r.get('BPLC_NM') or '')],s=s,e=e,addr=re.sub(r'\s*\([^)]*동[^)]*\)','',addr),rest=rest,
        bk=(round(x/3),round(y/3)),uk=fl+'|'+ho,lot=lm.group(1) if lm else '',nh=not ho2,fl=((fl2+'층 ') if fl2 else '')+((ho2+'호') if ho2 else ''),lat=lat,lng=lng,road=rd.group(1) if rd else None))
  if not recs: return None
  G=defaultdict(list)
  for r in recs: G[(r['bk'],r['uk'])].append(r)
  bidx=defaultdict(int);spots=[];seenk=set()
  for (bk,uk),L in sorted(G.items()):
    L.sort(key=lambda r:(r['s'],r['n']));lanes=[]
    for r in L:
      for ln in lanes:
        le=ln[-1]['e']
        if le is not None and le<=r['s']+0.09: ln.append(r);break
      else: lanes.append([r])
    for k,ln in enumerate(lanes):
      m=[]
      for t in ln:
        nm=re.sub(r'\s+','',t['n']).lower()
        if m and re.sub(r'\s+','',m[-1]['n']).lower()==nm and m[-1]['e'] is not None and t['s']-m[-1]['e']<0.2:
          m[-1]=dict(m[-1],e=t['e'])
        else: m.append(dict(t))
      lanes[k]=m
    for ln in lanes:
      i=bidx[bk];bidx[bk]+=1
      ang=i*2.4;rad=0 if i==0 else 2.2*math.sqrt(i)
      lat=ln[0]['lat']+rad*math.sin(ang)/110540;lng=ln[0]['lng']+rad*math.cos(ang)/(111320*math.cos(math.radians(lat)))
      last=ln[-1]
      key=hashlib.md5(f"{bk}|{uk}|{ln[0]['s']}|{ln[0]['n']}".encode()).hexdigest()[:9]
      k0=key;j=2
      while key in seenk: key=k0+'-'+str(j);j+=1
      seenk.add(key)
      spots.append([key,round(lat,6),round(lng,6),last['addr'],last['rest'][:60],last['fl'],[[t['n'],t['c'],t['s'],t['e']]+([1] if t.get('nh') else []) for t in ln],f'{bk[0]}_{bk[1]}',next((t['lot'] for t in ln if t['lot']),'')])
  rs=defaultdict(list)
  for r in recs:
    if r['road']: rs[r['road']].append((r['lat'],r['lng']))
  labels=[[k,round(sum(a for a,b in v)/len(v),6),round(sum(b for a,b in v)/len(v),6),len(v)] for k,v in rs.items() if len(v)>=3]
  la=sorted(s[1] for s in spots);lo=sorted(s[2] for s in spots);q=lambda a,p:a[min(len(a)-1,int(len(a)*p))]
  bbox=[q(la,.002),q(lo,.002),q(la,.998),q(lo,.998)]
  dg=[(s[1],s[2]) for s in spots if rg.get('focusRoad') and rg['focusRoad'] in s[3]]
  if len(dg)>50:
    fa=sorted(a for a,b in dg);fo=sorted(b for a,b in dg);focus=[q(fa,.04),q(fo,.04),q(fa,.96),q(fo,.96)]
  else:
    focus=[q(la,.25),q(lo,.25),q(la,.75),q(lo,.75)]
  c=[sum(s[1] for s in spots)/len(spots),sum(s[2] for s in spots)/len(spots)]
  return dict(now=NOWG,upd=upd,c=c,focus=focus,bbox=bbox,labels=labels,spots=spots,region=rg['name'],code=rg['code']),len(recs)

def main():
  seed=os.path.join(ROOT,'seed')
  if os.path.isdir(seed):
    import shutil
    for rg in os.listdir(seed):
      for fn in os.listdir(os.path.join(seed,rg)):
        dst=os.path.join(CACHE,rg,fn)
        if not os.path.exists(dst):
          os.makedirs(os.path.dirname(dst),exist_ok=True);shutil.copy(os.path.join(seed,rg,fn),dst)
  regions=json.load(open(os.path.join(ROOT,'tools','regions.json'),encoding='utf-8'))
  os.makedirs(OUT,exist_ok=True);idx=[];upd=''
  for rg in regions:
    rows=region_rows(rg['code'])
    if not rows: print(rg['name'],'아직 다 못 받음');continue
    res=build(rg,rows)
    if not res: continue
    d,n=res
    fn=os.path.join(OUT,rg['code']+'.json')
    json.dump(d,open(fn,'w'),ensure_ascii=False,separators=(',',':'))
    upd=max(upd,d['upd'])
    idx.append(dict(code=rg['code'],name=rg['name'],sido=rg['prefix'].split()[0],prefix=rg['prefix'],bbox=[round(v,5) for v in d['bbox']],focus=[round(v,5) for v in d['focus']],c=[round(v,5) for v in d['c']],n=len(d['spots']),open=sum(1 for s in d['spots'] if s[6][-1][3] is None)))
    print(rg['name'],'기록',n,'자리',len(d['spots']),'크기',os.path.getsize(fn))
  if not idx: sys.exit('만들 지역이 없어요')
  built={x['code'] for x in idx}
  pending=[dict(code=rg['code'],name=rg['name'],sido=rg['prefix'].split()[0],prefix=rg['prefix']) for rg in regions if rg['code'] not in built]
  json.dump(dict(now=NOWG,upd=upd,start=idx[0]['code'],regions=idx,pending=pending),open(os.path.join(OUT,'index.json'),'w'),ensure_ascii=False,separators=(',',':'))

if __name__=='__main__': main()
